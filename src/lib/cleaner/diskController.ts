import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { attemptTempConfigParent } from "@/lib/runtime/attemptTempPaths";
import { assertRetentionTestPath } from "@/lib/retentionTestSafety";
import { diskVolumes, type DiskPressure, type DiskRoot } from "@/lib/state/diskPressure";
import { ownTempRoots } from "@/lib/tempSweep";
import { includeIdleHostViews, tempViewAvailable } from "@/lib/state/hostTempViews";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { FileTransactionBusyError, withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { STATE_LOCK_WAIT_MS } from "@/lib/state/lockWait";
import {
  appendCleanerErrors, cleanerErrorReason, cleanerJournalDiagnostics, createCleanerJournal, diskCleanerStateFile, readCleanerJournal,
  type CleanerErrorDetail, type CleanerHold, type CleanerSlice,
} from "./diskJournal";
import { readDiskCleanerPass, type CleanerSpace, type DiskCleanerPass } from "./diskState";
import { recordDiskCleanerReport, retryDiskCleanerReport } from "./diskReport";
import type { CleanerSweepRequest, CleanerSweepResult } from "./diskSweep";
import { SweepMemoryCapExceeded, SweepTimeCapExceeded, SweepWalkDeferred } from "@/lib/pipelines/sweepWalkAdmission";
import { backoffUntil, passWaitHeld, recordPass, recordWaiting, type PassOutcome, type PassWaiting } from "@/lib/maintenance/passLedger";
import { diskBaseline, diskWorsened } from "@/lib/maintenance/diskWorsening";
import { diskCleanerMode } from "./mode";
import { SKIPPED_PROTECTED } from "@/lib/maintenance/protectedPaths";

const DEFAULT_FREE_GB = 150;
/** The early tier: a pass starts while a volume still has this share free,
 * well before the warning level (10% capped at 100 GiB) that stays the
 * emergency tier. On a 1.8 TB disk the absolute 150 GB alone waited until
 * free space was down to about 8%. */
const DEFAULT_FREE_PERCENT = 20;
export const DISK_CLEANER_COOLDOWN_MS = 15 * 60_000;
const UNCHANGED_RETRY_MS = 60 * 60_000;
const PASS_BUDGET_MS = 20 * 60_000;
const EVIDENCE_SLICES = 16;
const EVIDENCE_BUDGET_MS = PASS_BUDGET_MS / 3;
const DEFERRED_RETRY_MS = 30_000;
/** Scratch pages in a row that removed nothing before the walk pauses. Most
 * roots on a busy machine are held, and proving that costs the same as proving
 * a removal: a pass used to walk its whole time cap to remove nothing. */
export const SCRATCH_IDLE_PAGES = 4;
/** How long a paused walk rests before the same pass goes on at its cursor. */
export const SCRATCH_YIELD_MS = DISK_CLEANER_COOLDOWN_MS;
/** How long one pass may stay open across its pauses. Then it reports and hands
 * its cursor to the next pass, which asks releases and evidence again. */
const SCRATCH_WALK_OPEN_MS = 60 * 60_000;

export function diskCleanerThreshold(env: Readonly<Record<string, string | undefined>> = process.env) {
  const raw = env.LLV_CLEANER_FREE_GB?.trim();
  const value = raw ? Number(raw) : DEFAULT_FREE_GB;
  return Number.isFinite(value * 1e9) && value >= 0 ? value * 1e9 : DEFAULT_FREE_GB * 1e9;
}

/** The share of a volume the cleaner keeps free, from `LLV_CLEANER_FREE_PERCENT`
 * (0 turns the tier off). */
export function diskCleanerFreeShare(env: Readonly<Record<string, string | undefined>> = process.env) {
  const raw = env.LLV_CLEANER_FREE_PERCENT?.trim();
  const value = raw ? Number(raw) : DEFAULT_FREE_PERCENT;
  return Number.isFinite(value) && value >= 0 && value < 100 ? value / 100 : DEFAULT_FREE_PERCENT / 100;
}

/** Whether a volume is below the cleaner's absolute or relative free-space floor. */
export function needsCleaning(pressure: DiskPressure, threshold: number, readings: CleanerSpace[], share = DEFAULT_FREE_PERCENT / 100) {
  const key = (row: { volume?: string; roles: string[] }) => row.volume ?? `unknown:${row.roles.join("/")}`;
  const totals = new Map(pressure.volumes.filter(row => row.totalBytes).map(row => [key(row), row.totalBytes!]));
  const below = (free: number | null, total: number | undefined) => free !== null
    && (free < threshold || share > 0 && total !== undefined && free < share * total);
  return pressure.volumes.some(row => row.level === "warning" || row.level === "critical")
    || pressure.volumes.some(row => below(row.freeBytes, row.totalBytes))
    || readings.some(row => below(row.freeBytes, totals.get(row.volume)));
}

function pressureWorsened(pressure: DiskPressure, levels: Record<string, "ok" | "warning" | "critical" | "unknown"> | undefined,
  previousSpace: readonly CleanerSpace[], elapsedMs: number) {
  const previousByVolume = new Map(previousSpace.map(row => [row.volume, row.freeBytes]));
  const rank = { unknown: 0, ok: 0, warning: 1, critical: 2 };
  return pressure.volumes.some(row => {
    const key = row.volume ?? `unknown:${row.roles.join("/")}`;
    return rank[row.level] > rank[levels?.[key] ?? "ok"]
      || row.freeBytes !== null && (previousByVolume.get(key) === undefined || previousByVolume.get(key) === null
        || (previousByVolume.get(key) as number) - row.freeBytes >= 1024 ** 3);
  }) || diskWorsened({ episode: pressure.episode, volumes: previousSpace.map(row => ({
    volume: row.volume, critical: levels?.[row.volume] === "critical", freeBytes: row.freeBytes,
  })) }, diskBaseline(pressure), elapsedMs);
}

/** A critical volume needs every page now, whatever the walk costs. */
const critical = (pressure: DiskPressure, space: readonly CleanerSpace[]) => diskBaseline(pressure, space).volumes.some(row => row.critical);

/** A bounded hint for scheduling only. Descendant-only changes that cannot
 * reach these timestamps still get a full audit on the next retry. */
function retainedStamp(kept: CleanerHold[]): string {
  const hash = createHash("sha256");
  for (const file of [statePath("scratch"), attemptTempConfigParent(), statePath("evidence"),
    statePath("self-update", "releases"), ...kept.slice(0, 5).map(row => row.path)]) {
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      hash.update(`${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}\n`);
    } catch (error) { hash.update(`${(error as NodeJS.ErrnoException).code ?? "unreadable"}\n`); }
  }
  return hash.digest("hex");
}

export function measureCleanerSpace(pressure?: DiskPressure, preserveTrigger = false): CleanerSpace[] {
  const roots: DiskRoot[] = [{ role: "root", directory: "/" }, { role: "state", directory: statePath() },
    { role: "attempt config", directory: attemptTempConfigParent() }, { role: "checkout", directory: process.cwd() }];
  if (pressure?.volumes.some(row => row.views?.length)) {
    const views = includeIdleHostViews(ownTempRoots().map(path => ({ path, via: "" })));
    for (const observed of pressure.volumes) for (const view of views) {
      if (!observed.volume || !view.via || !view.anchor || !tempViewAvailable(view)) continue;
      const key = `${view.anchor.namespace}:${createHash("sha256").update(view.path).digest("hex").slice(0, 16)}`;
      if (observed.views?.includes(key)) roots.push({ role: observed.roles.join("/"), directory: view.via + view.path, view });
    }
  }
  if (pressure?.volumes.length && process.platform === "linux") {
    const wanted = new Map(pressure.volumes.filter(row => row.volume).map(row => [row.volume!, row.roles.join("/")]));
    const present = new Set(diskVolumes(roots).map(row => row.volume).filter((volume): volume is string => !!volume));
    try {
      for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
        const fields = line.split(" ");
        const mount = fields[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
        if (!mount) continue;
        let volume: string;
        try { volume = String(fs.statSync(mount).dev); } catch { continue; }
        const role = wanted.get(volume);
        if (role && !present.has(volume)) {
          roots.push({ role, directory: mount }); present.add(volume);
        }
      }
    } catch { /* Fixed path readings remain useful when mount inventory is unavailable. */ }
  }
  const measured = diskVolumes(roots)
    .map(row => ({ volume: row.volume ?? `unknown:${row.roles.join("/")}`, roles: row.roles, freeBytes: row.freeBytes }));
  if (pressure) for (const observed of pressure.volumes) {
    const volume = observed.volume ?? `unknown:${observed.roles.join("/")}`;
    if (!measured.some(row => row.volume === volume)) measured.push({ volume, roles: observed.roles,
      // The trigger was sampled through disk-pressure's validated host view.
      // Use that reading for admission; if it cannot be sampled after cleanup,
      // retain the volume as explicitly unknown.
      freeBytes: preserveTrigger ? observed.freeBytes : null });
  }
  return measured;
}

type Ports = {
  active: () => boolean;
  project: () => Promise<string | null>;
  card: (pass: DiskCleanerPass) => Promise<boolean>;
  sweep: (request: CleanerSweepRequest) => Promise<CleanerSweepResult>;
  releases: (id: string) => Promise<CleanerSlice>;
  now?: () => number;
  measure?: (pressure: DiskPressure) => CleanerSpace[];
  env?: Readonly<NodeJS.ProcessEnv>;
};

/** One host-wide pass. The async file lease covers Viewers that overlap
 * during succession, and the durable finish time owns the cooldown. */
export async function reconcileAutomaticDiskCleaner(pressure: DiskPressure, ports: Ports) {
  const env = ports.env ?? process.env, now = ports.now ?? Date.now;
  const mode = diskCleanerMode(env);
  // Read live: the operator can switch the cleaner off while a pass runs.
  const active = () => diskCleanerMode(env) === mode && ports.active();
  if (!mode || !ports.active()) return;
  const file = diskCleanerStateFile();
  assertRetentionTestPath(file);
  await retryDiskCleanerReport(now(), active).catch(error => {
    console.warn("[disk cleaner] report retry failed", cleanerErrorReason(error));
  });
  if (!active()) return;
  const readSpace = (after = false) => {
    if (ports.measure) return ports.measure(pressure);
    return measureCleanerSpace(pressure, !after);
  };
  const threshold = diskCleanerThreshold(env), share = diskCleanerFreeShare(env);
  const cooling = (pass: DiskCleanerPass | null, project: string) => {
    if (!pass?.finished || pass.mode !== mode || pass.project !== project) return false;
    const { finished } = pass;
    // A pass that removed nothing and failed waits out its back-off, across
    // pressure episodes. Only a disk that got worse since that pass ends the
    // wait early, judged on the free space as it reads now.
    const scope = `${project}:${mode}`;
    if (passWaitHeld("disk-cleaner", now(), scope)) {
      return backoffUntil("disk-cleaner", now(), scope, diskBaseline(pressure, readSpace())) !== null;
    }
    if (pass.episode !== pressure.episode) return false;
    const worsened = pressureWorsened(pressure, finished.pressureLevels, finished.after, now() - finished.at);
    if (now() < finished.at + DISK_CLEANER_COOLDOWN_MS) return !worsened;
    const retained = finished.retained;
    return !worsened && retained && now() < retained.retryAt
      && retained.retryAt <= finished.at + UNCHANGED_RETRY_MS && retained.stamp === retainedStamp(finished.kept);
  };
  const existing = readDiskCleanerPass();
  const before = readSpace();
  if ((!existing || existing.finished && existing.card) && !needsCleaning(pressure, threshold, before, share)) return;
  try {
    await withFileTransactionAsync(file, "automatic disk cleaner", async () => {
      if (!active()) return;
      let pass = readDiskCleanerPass();
      const finish = async (run: DiskCleanerPass, kept: CleanerHold[], incomplete: boolean, fingerprint?: string, ownersUnreadable?: boolean) => {
        const journal = await readCleanerJournal(run.id, !run.journalUnavailable);
        const diagnostics = cleanerJournalDiagnostics(journal, run.errors ?? 0, run.errorFallback);
        const { removed, removedCount, uncertain } = journal;
        const at = now();
        const unchanged = !!pass && pass.project === run.project && pass.mode === run.mode && pass.episode === run.episode
          && pass.finished?.retained?.fingerprint === fingerprint;
        const retained = fingerprint && uncertain === 0 && journal.journalIssues.length === 0 && removedCount === 0
          ? { fingerprint, stamp: retainedStamp(kept), retryAt: at + (unchanged ? UNCHANGED_RETRY_MS : DISK_CLEANER_COOLDOWN_MS) }
          : undefined;
        const budgetStops = (run.activeMs ?? 0) >= PASS_BUDGET_MS ? (run.budgetStops ?? 0) + 1 : 0;
        const result = { ...run, budgetStops, incomplete, finished: { removed, removedCount, uncertain, ...diagnostics, incomplete, kept, at, after: readSpace(true), retained,
          ...(ownersUnreadable ? { ownersUnreadable: true as const } : {}),
          pressureLevels: Object.fromEntries(pressure.volumes.map(row => [row.volume ?? `unknown:${row.roles.join("/")}`, row.level])) } };
        writeJsonDurably(file, result);
        return result;
      };
      const currentProject = await ports.project();
      if (!active() || !currentProject) return;
      if (pass && !pass.finished) {
        if (pass.mode !== mode || pass.project !== currentProject || pass.episode !== pressure.episode) {
          pass = await finish(pass, pass.kept ?? [], true);
        } else if (pass.deferredAt !== undefined && now() < pass.deferredAt + DEFERRED_RETRY_MS
          && !pressureWorsened(pressure, pass.pressureLevels, pass.before, now() - pass.deferredAt)) return;
        else if (pass.yieldedAt !== undefined) {
          const current = readSpace();
          // Enough free space came back while the walk rested: report what the
          // pass did. The next one takes its cursor over.
          if (!needsCleaning(pressure, threshold, current, share)) pass = await finish({ ...pass, yieldedAt: undefined }, pass.kept ?? [], true);
          // Ordinary writes move free space all the time and give the held
          // roots no reason to be proven again; only a critical disk does.
          else if (now() < pass.yieldedAt + SCRATCH_YIELD_MS && !critical(pressure, current)) return;
        } else if (pass.deferredAt === undefined) pass = await finish(pass, pass.kept ?? [], true);
      }
      if (pass?.finished && !pass.card && active()) {
        pass = await recordDiskCleanerReport(pass);
        if (await ports.card(pass)) {
          pass = { ...pass, card: true };
          writeJsonDurably(file, pass);
        }
      }
      if (!active() || pass?.finished && (!pass.card || cooling(pass, currentProject))) return;
      const before = readSpace();
      if (!needsCleaning(pressure, threshold, before, share)) return;
      const project = currentProject;
      const run: DiskCleanerPass = pass && !pass.finished
        ? { ...pass, deferredAt: undefined, yieldedAt: undefined, before, pressureLevels: Object.fromEntries(pressure.volumes.map(row => [row.volume ?? `unknown:${row.roles.join("/")}`, row.level])) }
        : { id: randomUUID(), project, mode: mode!, episode: pressure.episode, startedAt: now(), before,
          scratchScope: "installation",
          budgetStops: pass?.project === project && pass.mode === mode ? pass.budgetStops ?? 0 : 0,
          // A pass that ended before the last scratch page hands its place on,
          // so every page gets its turn across capped passes.
          scratchCursor: pass?.project === project && pass.mode === mode ? pass.scratchCursor ?? "" : "",
          evidenceSlices: 0, phase: "owners", activeMs: 0, kept: [], errors: 0, incomplete: false,
          retainedFingerprint: createHash("sha256").update("").digest("hex"),
          pressureLevels: Object.fromEntries(pressure.volumes.map(row => [row.volume ?? `unknown:${row.roles.join("/")}`, row.level])) };
      run.phase ??= "releases";
      run.kept ??= [];
      run.errors ??= 0;
      run.incomplete ??= false;
      run.retainedFingerprint ??= createHash("sha256").update("").digest("hex");
      let failure: PassOutcome | null = null;
      if (!pass || pass.finished) {
        try { createCleanerJournal(run.id); }
        catch (error) {
          const reason = cleanerErrorReason(error);
          run.errors = 1;
          run.errorFallback = [{ number: 1, operation: "create pass journal", reason, writeError: reason }];
          run.journalUnavailable = true;
          failure = "failed";
        }
      }
      writeJsonDurably(file, run);
      let kept: CleanerHold[] = pass && !pass.finished ? [...(pass.kept ?? [])] : [];
      let incomplete = pass && !pass.finished ? pass.incomplete ?? false : false;
      let deferred: PassWaiting | null = null;
      let ownersUnreadable = false;
      let retainedFingerprint = pass && !pass.finished ? pass.retainedFingerprint ?? createHash("sha256").update("").digest("hex")
        : createHash("sha256").update("").digest("hex");
      const recordErrors = async (operation: string, count: number, details: CleanerErrorDetail[]) => {
        if (!count) return;
        const previous = run.errors ?? 0;
        const records = details.slice(0, count).map((detail, index) => ({
          ...detail, reason: cleanerErrorReason(detail.reason), number: previous + index + 1, operation,
        }));
        run.errors = previous + count;
        if (!records.length) return;
        try { await appendCleanerErrors(run.id, records, now()); }
        catch (error) {
          const writeError = cleanerErrorReason(error);
          (run.errorFallback ??= []).push(...records.map(record => ({ ...record, writeError })));
        }
      };
      const next = (slice: CleanerSlice & Partial<CleanerSweepResult>, kind: "release" | "evidence" | "attempt-temp") => {
        const skipped = slice.kept.filter(row => row.reason.startsWith(SKIPPED_PROTECTED)).length;
        if (skipped) run.skippedProtected = { ...run.skippedProtected, [kind]: (run.skippedProtected?.[kind] ?? 0) + skipped };
        if (slice.kept.length || slice.more) {
          const page = createHash("sha256").update(JSON.stringify([run.phase, slice.more, slice.next, slice.progress]));
          for (const row of slice.kept) page.update(JSON.stringify([row.path, row.reason, row.bytes]) + "\n");
          retainedFingerprint = createHash("sha256").update(retainedFingerprint).update(page.digest()).digest("hex");
        }
        kept = [...kept, ...slice.kept].sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)).slice(0, 5);
        run.kept = kept; run.retainedFingerprint = retainedFingerprint;
      };
      // The pass's walking time, kept across its deferred invocations. Waiting
      // for the shared sweep worker's turn is not walking.
      let walkedMs = run.activeMs ?? 0;
      const attempt = async <T extends CleanerSlice>(name: string, operation: () => Promise<T>, kind: "release" | "evidence" | "attempt-temp" = "attempt-temp") => {
        const started = performance.now();
        const walked = (reported?: number) => { walkedMs += reported ?? performance.now() - started; };
        try {
          const slice = await operation();
          walked((slice as Partial<CleanerSweepResult>).walkMs);
          await recordErrors(name, slice.errors, slice.errorDetails ?? []);
          next(slice, kind);
          if ((slice as Partial<CleanerSweepResult>).ownersUnreadable) ownersUnreadable = true;
          return slice;
        }
        catch (error) {
          if (error instanceof SweepWalkDeferred) {
            // A busy worker walked nothing; a memory deferral stopped a walk.
            if (error.reason === "memory") walked(error.walkMs);
            deferred = error.reason === "memory" ? "memory" : "busy"; return null;
          }
          walked();
          const reason = cleanerErrorReason(error);
          await recordErrors(name, 1, [{ reason }]);
          incomplete = true;
          failure = error instanceof SweepMemoryCapExceeded && error.termination === "rss" ? "memory-cap"
            : error instanceof SweepTimeCapExceeded ? "time-cap" : "failed";
          console.error("[disk cleaner] sweep failed", reason);
          return null;
        }
      };
      const mayContinue = () => !deferred && !ownersUnreadable && active() && walkedMs < PASS_BUDGET_MS;
      if (run.phase === "owners" && !failure && mayContinue()) {
        const slice = await attempt("read process owners", () => ports.sweep({ id: run.id, class: "owners" }));
        if (slice && !ownersUnreadable) { run.phase = "releases"; writeJsonDurably(file, run); }
      }
      if (run.phase === "releases" && mayContinue()) {
        const slice = await attempt("release retention", () => ports.releases(run.id), "release");
        if (slice) { run.phase = "evidence"; writeJsonDurably(file, run); }
      }
      let evidenceMore = run.phase === "evidence";
      // Keep a bounded turn for scratch. A productive evidence walk can
      // span many discovery pages, especially while deleting its own entries.
      let evidenceLimit = Math.max(run.evidenceSlices ?? 0, EVIDENCE_SLICES);
      for (let page = run.evidenceSlices ?? 0; page < evidenceLimit && evidenceMore && mayContinue(); page++) {
        const slice = await attempt("evidence retention", () => ports.sweep({ id: run.id, class: "evidence" }), "evidence");
        if (slice) {
          run.evidenceSlices = page + 1;
          if (slice.advanced && walkedMs < EVIDENCE_BUDGET_MS && page < 512) evidenceLimit = Math.max(evidenceLimit, page + 2);
          if (slice.deferred) incomplete = true;
          if (!slice.more) { run.phase = "scratch"; evidenceMore = false; }
          writeJsonDurably(file, run);
        }
        evidenceMore = !!slice?.more;
      }
      // Scratch takes its turn when evidence is backlogged or refused; the pass
      // stays incomplete for it.
      if (run.phase === "evidence" && mayContinue()) {
        incomplete = true;
        run.phase = "scratch";
        writeJsonDurably(file, run);
      }
      let yielded = false;
      while (run.phase === "scratch" && mayContinue()) {
        const cursor = run.scratchCursor!;
        const slice = await attempt("attempt-temp retirement", () => ports.sweep({ id: run.id, class: "attempt-temp", after: cursor }));
        if (!slice) break;
        if (slice.more && (!slice.next || slice.next <= cursor)) { incomplete = true; break; }
        run.scratchCursor = slice.next ?? "";
        if (!slice.more) break;
        run.scratchIdlePages = slice.removed ? 0 : (run.scratchIdlePages ?? 0) + 1;
        yielded = run.scratchIdlePages >= SCRATCH_IDLE_PAGES && !critical(pressure, before) && mayContinue();
        if (yielded) break;
        writeJsonDurably(file, run);
      }
      run.activeMs = walkedMs;
      run.incomplete = incomplete;
      if (deferred) {
        run.deferredAt = now();
        writeJsonDurably(file, run);
        recordWaiting("disk-cleaner", deferred, new Date(now()).toISOString());
        return;
      }
      if (yielded && now() < run.startedAt + SCRATCH_WALK_OPEN_MS) {
        // The pass stays open, so its owners, releases and evidence are not
        // walked again at every pause and the seat gets one report for them all.
        run.scratchIdlePages = 0;
        run.yieldedAt = now();
        writeJsonDurably(file, run);
        return;
      }
      pass = await finish(run, kept, incomplete || !!failure || ownersUnreadable || evidenceMore || !mayContinue() || !!run.scratchCursor,
        !failure && !ownersUnreadable && active() ? retainedFingerprint : undefined, ownersUnreadable);
      if (active()) {
        recordPass("disk-cleaner", { at: new Date(pass.finished!.at).toISOString(), durationMs: Math.round(run.activeMs),
          outcome: ownersUnreadable ? "owners-unreadable" : failure ?? (run.activeMs >= PASS_BUDGET_MS ? "time-cap" : "done"),
          removed: pass.finished!.removedCount ?? 0, errors: pass.finished!.errors },
          // A pass only starts below the free-space trigger, so its failure
          // wait never outlasts the retry of an unchanged disk: on 2026-12-18
          // one pass with 54 errors held the cleaner off for a day at 17.8%
          // free against a 20% trigger.
          { scope: `${run.project}:${run.mode}`, disk: diskBaseline(pressure, pass.finished!.after), maxWaitMs: UNCHANGED_RETRY_MS });
        await recordDiskCleanerReport(pass);
        if (await ports.card(pass)) writeJsonDurably(file, { ...pass, card: true });
      }
    }, { waitMs: STATE_LOCK_WAIT_MS });
  } catch (error) {
    if (!(error instanceof FileTransactionBusyError)) throw error;
  }
}
