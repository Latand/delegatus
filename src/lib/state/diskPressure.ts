import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readDockerDiskConsumers } from "./dockerDiskConsumers";
import { createHash } from "node:crypto";

import { stateDir, statePath } from "@/lib/configDir";
// eslint-disable-next-line no-restricted-imports -- The leased disk-pressure helper scans processes; injected ports keep direct test reads available.
import { attemptTempInterruption, isOwnedTempConsumerName, ownTempRoots, discoverSweepRoots, type TempSweepRoot } from "@/lib/tempSweep";
import { readPassState, type PassState } from "@/lib/maintenance/passLedger";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionSync } from "@/lib/state/fileTransaction";
import { attemptTempConfigParent } from "@/lib/runtime/attemptTempPaths";
import { agentConfigSandboxRoot } from "@/lib/runtime/agentConfigSandbox";
import { cachedSystemBootEpoch, systemBootEpoch } from "@/lib/processIdentity";
import { enterStageHost, includeIdleHostViews, openHostTempRoots, stageHostNamespace, tempViewAvailable } from "@/lib/state/hostTempViews";
import { readStateCollectionRevision, sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import { sweepMemoryPressured, SweepWalkDeferred } from "@/lib/pipelines/sweepWalkAdmission";
import { sweepMonotonicNow } from "@/lib/runtime/attemptTempDeadline";

/**
 * Free space on the volumes Delegatus writes to: its state directory, the
 * pipeline worktrees and the temp roots. A server once filled its disk and
 * every agent on it died mid-run; this sees it coming.
 *
 * Warnings use diskWarningBytes(): 10% of capacity up to 100 GiB on
 * large disks, with a 20% recovery margin. Small temp volumes keep their
 * proportional limits. The environment setting can select another threshold
 * or explicitly restore the legacy 10/12 GiB rule. Below DISK_CRITICAL_BYTES
 * (scaled on small volumes), new worktrees wait and retry automatically.
 * Existing agents keep running.
 */
export const DISK_WARNING_BYTES = 10 * 1024 ** 3;
export const DISK_RECOVERY_BYTES = 12 * 1024 ** 3;
export const DISK_CRITICAL_BYTES = 2 * 1024 ** 3;
export const DISK_SPACE_RETRY_MS = 60_000;
export const DISK_SPACE_WAIT_PREFIX = "waiting for disk space:";
/** The volumes are read at most this often; every resources poll asks. */
const OBSERVATION_TTL_MS = 30_000;
/** Consumer sizes walk every checkout; one walk per this long, and only in an episode. */
const CONSUMER_CACHE_MS = 30 * 60_000;
const CONSUMER_WALK_MS = 30_000;
/** The wake waits this long for the consumer sizes before it goes without them. */
const CONSUMER_WAKE_WAIT_MS = 15 * 60_000;

export type DiskVolume = { volume?: string; views?: string[]; roles: string[]; freeBytes: number | null; totalBytes?: number; provisioning?: boolean; level: "ok" | "warning" | "critical" | "unknown" };
export type DiskConsumer = { kind: "state" | "worktrees" | "temp" | "dockerCache" | "dockerImages"; bytes: number; measuredAt: string };
export type DiskCategory = { name: string; bytes: number };
export type DiskPressure = { categories?: DiskCategory[]; at: string; episode: string | null; kernelBoot?: string | null; volumes: DiskVolume[]; consumers: DiskConsumer[]; warningBytes: number; criticalBytes: number };
export type DiskRoot = { role: string; directory: string; provisioning?: boolean; view?: TempSweepRoot };
export type DiskProbe = (directory: string) => { volume: string; freeBytes: number; totalBytes?: number } | null;

/** Small volumes use 10%, 12% and 2% of their capacity respectively. */
function threshold(bytes: number, totalBytes?: number): number {
  return totalBytes === undefined ? bytes : Math.min(bytes, totalBytes * bytes / (100 * 1024 ** 3));
}

/** Large disks warn at 10% (capped at 100 GiB); small temp volumes keep
 * their proportional threshold. Zero explicitly selects the legacy rule. */
export function diskWarningBytes(totalBytes?: number, env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.LLV_DISK_PRESSURE_FREE_GIB;
  const configured = raw?.trim() ? Number(raw) : NaN;
  if (Number.isFinite(configured) && configured >= 0) return configured === 0
    ? threshold(DISK_WARNING_BYTES, totalBytes) : Math.max(DISK_WARNING_BYTES, configured * 1024 ** 3);
  return totalBytes === undefined ? DISK_WARNING_BYTES
    : totalBytes < 100 * 1024 ** 3 ? totalBytes * 0.1
      : Math.max(DISK_WARNING_BYTES, Math.min(totalBytes * 0.1, 100 * 1024 ** 3));
}

/** Provisioning may name a checkout that does not exist yet. */
export const probeDisk: DiskProbe = (directory) => {
  let current = path.resolve(directory);
  // A dead namespace anchor must never fall back onto procfs.
  const namespaceRoot = current.match(/^(\/proc\/\d+\/root)(?:\/|$)/)?.[1];
  for (;;) {
    try {
      const stat = fs.statSync(current);
      const disk = fs.statfsSync(current);
      return { volume: String(stat.dev), freeBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize };
    } catch {
      if (current === namespaceRoot) return namespaceRoot === "/proc/1/root"
        ? probeStageHost(path.resolve(directory).slice(namespaceRoot.length) || "/") : null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
};

/** An idle host still has PID 1. If procfs refuses its root to this user,
    read the same filesystem through the image's credential-restoring shim. */
function probeStageHost(directory: string): ReturnType<DiskProbe> {
  const namespace = stageHostNamespace();
  if (!namespace) return null;
  try {
    const result = enterStageHost(path.join(os.homedir(), ".bun/bin/bun"), ["-e", `
      const fs = require("node:fs"), path = require("node:path");
      let directory = path.resolve(process.argv[1]);
      for (;;) {
        try {
          const stat = fs.statSync(directory), disk = fs.statfsSync(directory);
          console.log(JSON.stringify({ namespace: fs.readlinkSync("/proc/self/ns/mnt"), volume: String(stat.dev),
            freeBytes: disk.bavail * disk.bsize, totalBytes: disk.blocks * disk.bsize }));
          break;
        } catch {
          const parent = path.dirname(directory);
          if (parent === directory) process.exit(1);
          directory = parent;
        }
      }`, directory]);
    if (result.status !== 0) return null;
    const observed = JSON.parse(String(result.stdout)) as ReturnType<DiskProbe> & { namespace?: string };
    if (!observed || observed.namespace !== namespace || stageHostNamespace() !== namespace
      || typeof observed.volume !== "string" || !Number.isFinite(observed.freeBytes) || observed.freeBytes < 0
      || !Number.isFinite(observed.totalBytes) || observed.totalBytes! <= 0) return null;
    return { volume: observed.volume, freeBytes: observed.freeBytes, totalBytes: observed.totalBytes };
  } catch { return null; }
}

function tempViewFor(directory: string, roots: readonly TempSweepRoot[]): TempSweepRoot | undefined {
  const matches = roots.filter(root => root.via && root.anchor
    && (directory === root.path || directory.startsWith(root.path + path.sep)));
  return matches.find(tempViewAvailable) ?? matches[0];
}

type ProvisioningPaths = { worktrees: string[]; usesClaude: boolean };
type ProvisioningRow = { directory: string | null; claude: boolean };
/** The two fields of every pipeline the probe needs, kept current from the
 * collection's change journal. */
type ProvisioningIndex = { identity: string; revision: number; rows: Map<string, ProvisioningRow>;
  /** How many rows name each checkout. */
  directories: Map<string, number>; claude: number; paths?: ProvisioningPaths };
let provisioning: ProvisioningIndex | undefined;
/** Rows the last probe read from the registry: a whole read, or the changed ones. */
export const provisioningReads = { full: 0, rows: 0 };

const PROVISIONING_COLUMNS = `CASE WHEN json_valid(r.value_json) THEN json_extract(r.value_json, '$.worktreeDir') END AS directory,
  CASE WHEN json_valid(r.value_json) THEN EXISTS(SELECT 1 FROM json_each(r.value_json, '$.stages') stage
    WHERE CASE WHEN stage.type = 'object' THEN json_extract(stage.value, '$.effectiveRole.engine') = 'claude' END) END AS claude`;
type ProvisioningRead = { row_key: string; directory: string | null; claude: number | null };

function placeProvisioningRow(index: ProvisioningIndex, key: string, next: ProvisioningRow | null) {
  const prior = index.rows.get(key);
  if (prior) {
    if (prior.claude) index.claude--;
    if (prior.directory) {
      const left = index.directories.get(prior.directory)! - 1;
      if (left) index.directories.set(prior.directory, left); else index.directories.delete(prior.directory);
    }
    index.rows.delete(key);
  }
  if (!next) return;
  index.rows.set(key, next);
  if (next.claude) index.claude++;
  if (next.directory) index.directories.set(next.directory, (index.directories.get(next.directory) ?? 0) + 1);
}

/** Avoids decoding and retaining run histories in the dedicated reader. A poll
 * after writes reads the changed rows alone; a pruned journal or another
 * database file reads the collection once. Legacy stores still use their reader. */
async function diskProvisioningPaths(): Promise<ProvisioningPaths> {
  const file = statePath("state.sqlite");
  if (readStateCollectionRevision(file, "pipelines") !== null) {
    const stat = fs.statSync(file, { bigint: true });
    const identity = `${file}:${stat.dev}:${stat.ino}`;
    const db = sharedStateReadonlyDatabase(file);
    // One read transaction binds the revision to the rows read under it.
    return db.transaction(() => {
      const meta = db.query<{ revision: number; change_floor: number }, []>(
        "SELECT revision, change_floor FROM state_collections WHERE collection = 'pipelines'").get()!;
      let index = provisioning;
      const read = (row: ProvisioningRead) => {
        provisioningReads.rows++;
        placeProvisioningRow(index!, row.row_key, { directory: typeof row.directory === "string" && row.directory ? row.directory : null,
          claude: !!row.claude });
      };
      if (index?.identity !== identity || index.revision > meta.revision || index.revision < meta.change_floor) {
        provisioningReads.full++;
        index = { identity, revision: meta.revision, rows: new Map(), directories: new Map(), claude: 0 };
        for (const row of db.query<ProvisioningRead, []>(`
          SELECT r.row_key, ${PROVISIONING_COLUMNS} FROM state_rows r WHERE r.collection = 'pipelines'`).iterate()) read(row);
      } else if (index.revision !== meta.revision) {
        for (const row of db.query<ProvisioningRead & { present: number }, [number]>(`
          SELECT c.row_key, r.row_key IS NOT NULL AS present, ${PROVISIONING_COLUMNS}
          FROM (SELECT DISTINCT row_key FROM state_changes WHERE collection = 'pipelines' AND revision > ?) c
          LEFT JOIN state_rows r ON r.collection = 'pipelines' AND r.row_key = c.row_key`).iterate(index.revision)) {
          if (row.present) read(row);
          else { provisioningReads.rows++; placeProvisioningRow(index, row.row_key, null); }
        }
        index.revision = meta.revision;
        delete index.paths;
      }
      provisioning = index;
      return index.paths ??= { worktrees: [...index.directories.keys()], usesClaude: index.claude > 0 };
    })();
  }
  const { loadPipelinesForList } = await import("@/lib/pipelines/store");
  const pipelines = loadPipelinesForList();
  return {
    worktrees: pipelines.map(row => row.worktreeDir).filter(Boolean),
    usesClaude: pipelines.some(row => row.stages.some(stage => stage.effectiveRole.engine === "claude")),
  };
}

/** Which volume each checkout lies on, so a poll reads one checkout per volume.
 * The mount table and the age of the placement bound its trust. */
export type VolumePlacement = { stamp: string; at: number; volumes: Map<string, string> };
const PLACEMENT_TTL_MS = 15 * 60_000;

function mountStamp(views: readonly TempSweepRoot[], read: (file: string) => string = file => fs.readFileSync(file, "utf8")): string {
  const hash = createHash("sha256");
  for (const table of ["/proc/self/mountinfo", ...new Set(views.filter(view => view.anchor && view.via)
    .map(view => `/proc/${view.anchor!.pid}/mountinfo`))]) {
    try { hash.update(read(table)); } catch { hash.update(`unreadable:${table}`); }
  }
  return hash.digest("hex");
}

/** One root per distinct volume (and host view) among `roots`: the probe's work
 * grows with the volumes. A root placed before is not read again here. */
export function oneRootPerVolume(roots: readonly DiskRoot[], placement: VolumePlacement, probe: DiskProbe = probeDisk): DiskRoot[] {
  const representatives = new Map<string, DiskRoot>();
  const seen = new Set<string>();
  for (const root of roots) {
    seen.add(root.directory);
    let volume = placement.volumes.get(root.directory);
    if (volume === undefined) {
      const observed = !root.view || tempViewAvailable(root.view) ? probe(root.directory) : null;
      // An unreadable root stays unplaced and is asked again next poll.
      if (observed) placement.volumes.set(root.directory, volume = observed.volume);
    }
    const key = `${volume ?? "unknown"}\0${root.view?.path ?? ""}\0${root.view?.via ?? ""}`;
    if (!representatives.has(key)) representatives.set(key, root);
  }
  for (const directory of placement.volumes.keys()) if (!seen.has(directory)) placement.volumes.delete(directory);
  return [...representatives.values()];
}

function placedVolumeReader(roots: { fixed: DiskRoot[]; checkouts: DiskRoot[]; temp: DiskRoot[] },
  placement: VolumePlacement, probe: DiskProbe = probeDisk) {
  let representatives: DiskRoot[] | undefined;
  return () => {
    const sampled = new Map<string, ReturnType<DiskProbe>>();
    const read: DiskProbe = directory => {
      if (!sampled.has(directory)) sampled.set(directory, probe(directory));
      return sampled.get(directory)!;
    };
    representatives ??= oneRootPerVolume(roots.checkouts, placement, read);
    if (representatives.some(root => placement.volumes.get(root.directory)
      !== ((!root.view || tempViewAvailable(root.view)) ? read(root.directory)?.volume : undefined))) {
      // Checkout paths can be replaced without a change to mountinfo.
      // Rebuild the grouping before publishing a reading that lost a volume.
      placement.volumes.clear();
      representatives = oneRootPerVolume(roots.checkouts, placement, read);
    }
    return diskVolumes([...roots.fixed, ...representatives, ...roots.temp], read);
  };
}

let keptPaths: { file: string; stamp: string; worktrees: string[] } | undefined;
async function diskKeptPaths() {
  const file = statePath("worktree-sweep-report.json");
  try {
    const stat = fs.statSync(file, { bigint: true });
    const stamp = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    if (keptPaths?.file === file && keptPaths.stamp === stamp) return keptPaths.worktrees;
    const { readWorktreeSweepReport } = await import("@/lib/pipelines/worktreeSweep");
    const worktrees = (readWorktreeSweepReport()?.kept ?? []).map(row => row.path).filter(Boolean);
    if (worktrees.length <= 8192) keptPaths = { file, stamp, worktrees };
    return worktrees;
  } catch { return []; }
}

export function diskConsumerMeasurementDue(pressure: DiskPressure, now = Date.now()) {
  return !!pressure.episode && !pressure.consumers.some(row => {
    const age = now - Date.parse(row.measuredAt);
    return age >= 0 && age < CONSUMER_CACHE_MS;
  });
}

/** One row per volume; available bytes are those this user can allocate. */
export function diskVolumes(roots: readonly DiskRoot[], probe: DiskProbe = probeDisk): DiskVolume[] {
  const volumes = new Map<string, DiskVolume>();
  for (const root of roots) {
    let observation = !root.view || tempViewAvailable(root.view) ? probe(root.directory) : null;
    if (root.view && !tempViewAvailable(root.view)) observation = null;
    const key = observation?.volume ?? `unknown:${root.role}`;
    const free = observation?.freeBytes ?? null;
    // A view identifies one monitored host temp root without exposing paths.
    const view = root.view?.via && root.view.anchor ? `${root.view.anchor.namespace}:${createHash("sha256").update(root.view.path).digest("hex").slice(0, 16)}` : null;
    const row = volumes.get(key);
    if (row) {
      if (!row.roles.includes(root.role)) row.roles.push(root.role);
      if (view && !row.views?.includes(view)) (row.views ??= []).push(view);
      if (root.provisioning) row.provisioning = true;
      if (free !== null) row.freeBytes = Math.min(row.freeBytes ?? free, free);
    } else volumes.set(key, { ...(observation ? { volume: observation.volume } : {}), ...(view ? { views: [view] } : {}), roles: [root.role], freeBytes: free,
      ...(root.provisioning ? { provisioning: true } : {}),
      ...(observation?.totalBytes === undefined ? {} : { totalBytes: observation.totalBytes }), level: "unknown" });
  }
  return [...volumes.values()].map(row => ({ ...row, level: row.freeBytes === null ? "unknown"
    : row.freeBytes < threshold(DISK_CRITICAL_BYTES, row.totalBytes) ? "critical" : row.freeBytes < diskWarningBytes(row.totalBytes) ? "warning" : "ok" }));
}

/** Every stage writes scratch and agent config. Full-access Claude also
    keeps background-task output on its pre-stage temp destination. Resolve
    config with the same scratch environment the spawn boundary hands it. */
function stageDiskRoots(source: NodeJS.ProcessEnv, tempRoots: readonly TempSweepRoot[] = [], usesClaude = true): DiskRoot[] {
  const scratch = statePath("scratch");
  const roots: DiskRoot[] = [{ role: "state", directory: scratch, provisioning: true },
    { role: "state", directory: attemptTempConfigParent(source), provisioning: true },
    { role: "state", directory: agentConfigSandboxRoot({ ...source, TMPDIR: path.join(scratch, "tmp") }), provisioning: true }];
  if (usesClaude) roots.push({ role: "temp", directory: source.CLAUDE_CODE_TMPDIR || source.TMPDIR || os.tmpdir(), provisioning: true });
  // The image's CLI shims enter the host namespace. Their canonical temp
  // paths can name another volume there; use the same validated views as
  // cleanup, and include only actual stage destinations in admission.
  const namespaces = new Set<string>();
  const hostNamespace = source.LLV_DOCKER_NSENTER_SHIMS === "1" ? stageHostNamespace() : null;
  const views = [...tempRoots];
  if (hostNamespace) views.push({ path: "/", via: "/proc/1/root", anchor: { pid: 1, namespace: hostNamespace } });
  if (source.LLV_DOCKER_NSENTER_SHIMS === "1") for (const temp of views) {
    if (!temp.via || !temp.anchor) continue;
    if (temp.anchor.namespace !== hostNamespace) continue;
    if (namespaces.has(temp.anchor.namespace)) continue;
    if (!tempViewAvailable(temp)) continue;
    namespaces.add(temp.anchor.namespace);
    for (const root of roots.slice()) roots.push({ ...root, directory: temp.via + root.directory, view: temp });
  }
  return roots;
}

function rootsForProvision(repoDir: string, worktreeDir: string, source: NodeJS.ProcessEnv, tempRoots: readonly TempSweepRoot[] | undefined, usesClaude: boolean): DiskRoot[] {
  const views = tempRoots ?? (source.LLV_DOCKER_NSENTER_SHIMS === "1" ? includeIdleHostViews(ownTempRoots(source).map(path => ({ path, via: "" })), source) : []);
  return [{ role: "state", directory: stateDir() }, { role: "worktrees", directory: worktreeDir },
    { role: "repository", directory: repoDir }, ...stageDiskRoots(source, views, usesClaude)];
}

/** Admission only. A low volume never changes an existing agent's lifecycle. */
export function worktreeDiskWait(repoDir: string, worktreeDir: string, probe: DiskProbe = probeDisk, source: NodeJS.ProcessEnv = process.env, tempRoots?: readonly TempSweepRoot[], usesClaude = true): string | null {
  const low = diskVolumes(rootsForProvision(repoDir, worktreeDir, source, tempRoots, usesClaude), probe).filter(row => row.level === "critical");
  return low.length ? `${DISK_SPACE_WAIT_PREFIX} ${low.map(row => `${row.roles.join("/")} has ${formatDiskBytes(row.freeBytes!)} free (needs ${formatDiskBytes(threshold(DISK_CRITICAL_BYTES, row.totalBytes))})`).join("; ")}; retries automatically` : null;
}

export function formatDiskBytes(bytes: number): string { return `${(bytes / 1024 ** 3).toFixed(2)} GiB`; }
export function attemptRetentionCategory(retention?: { periodDays: number; dueBytes: number; upcomingBytes: number; until: number | null;
  scratchPeriodDays?: number; evidencePeriodDays?: number }): string {
  if (!retention) return "Тимчасові дані агентів";
  const until = retention.until === null ? "—" : new Date(retention.until).toISOString().slice(0, 10);
  return `Тимчасові дані агентів. Звільнений scratch етапу підлягає прибиранню після завершення спроби. Строк для незвільненого scratch — понад ${(retention.scratchPeriodDays ?? 1) * 24} год, для доказів — ${retention.evidencePeriodDays ?? retention.periodDays} днів. ${retention.scratchPeriodDays === undefined ? "Облік строків оновлюється. " : ""}До прибирання загалом ${formatDiskBytes(retention.dueBytes)} найближчими проходами, ще ${formatDiskBytes(retention.upcomingBytes)} — до ${until}`;
}
/** Splits measured scratch into the ledger's allocation and the rest. The
 * ledger's size belongs to the ledger: an interrupted or killed cleanup tick
 * leaves its last measurement standing, named with its time, and a ledger
 * never measured is shown as unknown instead of as untracked scratch. */
export function attemptScratchCategories(report: unknown, lastPass: PassState | null, scratchBytes: number): DiskCategory[] {
  const attempt = report && typeof report === "object" ? report as Record<string, unknown> : {};
  const bytes = attempt.bytes;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0)
    return [{ name: "Scratch (обсяг обліку спроб ще не виміряно)", bytes: scratchBytes }];
  const measuredAt = typeof attempt.bytesMeasuredAt === "string" ? attempt.bytesMeasuredAt : attempt.at;
  // Only an interrupted tick writes a report without stage-scratch counts. A
  // completed tick with errors is "failed" too, but it measured the ledger.
  const interrupted = (lastPass ? attemptTempInterruption(attempt.at, lastPass) : null)
    ?? (!attempt.stageScratch && (attempt.status === "blocked" || attempt.status === "failed")
      ? { at: typeof attempt.at === "string" ? attempt.at : "", status: String(attempt.reason ?? attempt.status) } : null);
  const name = attemptRetentionCategory(attempt.retention as Parameters<typeof attemptRetentionCategory>[0])
    + (interrupted ? `. Обсяг за останнім виміром ${typeof measuredAt === "string" ? measuredAt : "—"}; прохід ${interrupted.at} перервано (${interrupted.status})` : "");
  return [{ name, bytes }, { name: "Scratch поза обліком розміру", bytes: Math.max(0, scratchBytes - bytes) }];
}

export function diskPressureLabel(pressure: DiskPressure): string {
  const low = pressure.volumes.filter(row => row.level === "warning" || row.level === "critical");
  const consumers = [...pressure.consumers].sort((a, b) => b.bytes - a.bytes);
  const shown = low.length ? low : pressure.volumes;
  return `${low.length ? "Disk space low" : "Disk space warning"}: ${shown.map(row => `${row.roles.join("/")} ${row.freeBytes === null ? "free space unavailable" : `${formatDiskBytes(row.freeBytes)} free`}`).join("; ")}`
    + (consumers.length ? `; largest Delegatus consumers (allocated lower bounds): ${consumers.map(row => `${row.kind} ${formatDiskBytes(row.bytes)}`).join(", ")}` : "; consumer measurement pending");
}

/** A stable episode makes a changing free-space value one warning. Recovery
    creates a new episode on the next crossing, including across restarts. */
export function observeDiskPressure(volumes: DiskVolume[], prior: DiskPressure | null, at: string,
  // Docker succession changes the PID namespace while the kernel boot stays.
  kernelBoot = systemBootEpoch()?.split(":pidns:")[0] ?? null): DiskPressure {
  // Losing a namespace view cannot prove its pressured volume recovered.
  // Persist physical volume identities so a restart keeps that uncertainty.
  const observed = new Set(volumes.map(row => row.volume).filter(Boolean));
  const observedViews = new Set(volumes.filter(row => row.level !== "unknown").flatMap(row => row.views ?? []));
  const missing = prior?.episode && prior.kernelBoot === kernelBoot ? prior.volumes.filter(row => row.volume && row.views?.length
    && !observed.has(row.volume) && !row.views.every(view => observedViews.has(view))
    && (row.level === "unknown" || (row.freeBytes !== null && row.freeBytes < diskWarningBytes(row.totalBytes) * 1.2))) : [];
  volumes = [...volumes, ...missing.map(row => ({ ...row, freeBytes: null, level: "unknown" as const }))];
  const low = volumes.some(row => row.level === "warning" || row.level === "critical");
  const unknown = volumes.some(row => row.level === "unknown");
  const recovering = volumes.some(row => row.freeBytes !== null && row.freeBytes < diskWarningBytes(row.totalBytes) * 1.2);
  const episode = low ? prior?.episode ?? at : unknown || recovering ? prior?.episode ?? null : null;
  return { at, kernelBoot, volumes, ...(episode && episode === prior?.episode && prior.categories ? { categories: prior.categories } : {}), consumers: episode && episode === prior?.episode ? prior.consumers : [], warningBytes: Math.max(0, ...volumes.map(row => diskWarningBytes(row.totalBytes))), criticalBytes: DISK_CRITICAL_BYTES, episode };
}

/** The wake item, once the consumer sizes measured in this episode are in,
    or once they have been pending too long to wait for. */
export function diskPressureWakeReady(pressure: DiskPressure, now = Date.now()): boolean {
  if (!pressure.episode) return false;
  return pressure.consumers.length > 0 || now - Date.parse(pressure.episode) >= CONSUMER_WAKE_WAIT_MS;
}

type PressureCache = { pressure: DiskPressure; observedAt: number; measuring?: Promise<void>; unwrittenAgainst?: string;
  /** Reads the last poll's inputs again in the middle of a walk. */
  readVolumes?: () => DiskVolume[]; placement?: VolumePlacement };
const caches = new Map<string, PressureCache>();

function readReport(file: string): DiskPressure | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as DiskPressure; }
  catch { return null; }
}

/** All readers join the same episode under the shared state-file lock. The
    caller's in-memory observation cannot overwrite another process's episode.
    Probe inside the lock so a delayed observation cannot close a newer one. */
export function observeDiskPressureReport(file: string, probe: () => DiskVolume[], at: string, cache?: PressureCache): DiskPressure {
  const observe = () => {
    const persisted = readReport(file);
    const baseline = JSON.stringify(persisted);
    // Reuse an unwritten observation only while its durable baseline is
    // unchanged. Another writer's recovery or episode takes precedence.
    const prior = cache?.unwrittenAgainst === baseline ? cache.pressure : persisted;
    return { pressure: observeDiskPressure(probe(), prior, at), baseline };
  };
  try {
    return withFileTransactionSync(file, "disk pressure report is busy", () => {
      const { pressure, baseline } = observe();
      try {
        writeJsonDurably(file, pressure);
        if (cache) delete cache.unwrittenAgainst;
      } catch {
        // A full disk still needs a stable, visible warning and a wake that
        // can become ready even while consumer measurement remains pending.
        if (cache) cache.unwrittenAgainst = baseline;
      }
      return pressure;
    });
  } catch {
    // A full disk can also prevent acquiring the lock. Keep this observation
    // locally until the shared report changes or publication succeeds.
    const { pressure, baseline } = observe();
    if (cache) cache.unwrittenAgainst = baseline;
    return pressure;
  }
}
/** The current pressure, read from the volumes at most every 30 s. The
    consumer sizes are walked in the background and arrive on a later read. */
export async function readDiskPressureInHelper(ports: {
  /** Independent reader state and observation seams for sandbox checks. */
  caches?: Map<string, PressureCache>;
  roots?: DiskRoot[];
  worktrees?: string[];
  tempRoots?: TempSweepRoot[];
  probe?: DiskProbe;
  now?: () => number;
  dockerUsage?: typeof readDockerDiskConsumers;
  readOnly?: boolean;
  probeOnly?: boolean;
  measureOnly?: boolean;
  deadline?: number;
} = {}): Promise<DiskPressure> {
  const now = ports.now ?? Date.now;
  const readers = ports.caches ?? caches;
  const directory = stateDir();
  const file = statePath("disk-pressure-report.json");
  // MCP may run in the host namespace while the Viewer runs in Docker. Its
  // narrower volume view cannot close the Viewer's episode or repeat its
  // consumer walks. Every resources read gets the authoritative report.
  if (ports.readOnly ?? process.env.LLV_STATE_OWNER === "mcp") {
    // An empty report has no episode to fence. A cold Darwin response can
    // serve it while resource discovery reads the boot identity.
    const kernelBoot = process.platform === "darwin" ? cachedSystemBootEpoch() : undefined;
    return readReport(file) ?? observeDiskPressure([], null, new Date(now()).toISOString(), kernelBoot);
  }
  let cached = readers.get(directory);
  if (!cached) {
    const prior = readReport(file);
    cached = { pressure: prior ?? observeDiskPressure([], null, new Date(now()).toISOString()), observedAt: 0 };
    readers.set(directory, cached);
  }
  if (ports.measureOnly) {
    const latest = readReport(file);
    if (!latest || !diskConsumerMeasurementDue(latest, now())) return latest ?? cached.pressure;
    cached.pressure = latest;
  } else if (now() - cached.observedAt < OBSERVATION_TTL_MS) return structuredClone(cached.pressure);
  const inputs = ports.roots || ports.worktrees ? { worktrees: [], usesClaude: false } : await diskProvisioningPaths();
  const worktrees = ports.worktrees ?? (ports.roots ? [] : [...new Set([...inputs.worktrees, ...await diskKeptPaths()])]);
  const tempRoots = includeIdleHostViews(ports.tempRoots ?? (ports.roots ? [] : discoverSweepRoots([...ownTempRoots(), statePath("scratch")])));
  const worktreeView = (directory: string) => tempViewFor(directory, tempRoots);
  const accessible = (directory: string) => (worktreeView(directory)?.via ?? "") + directory;
  if (!ports.measureOnly) {
    if (ports.roots) {
      const roots = ports.roots;
      cached.readVolumes = () => diskVolumes(roots, ports.probe);
    } else {
      const stamp = mountStamp(tempRoots);
      if (cached.placement?.stamp !== stamp || now() - cached.placement.at >= PLACEMENT_TTL_MS || now() < cached.placement.at)
        cached.placement = { stamp, at: now(), volumes: new Map() };
      const fixed = [{ role: "state", directory }, ...stageDiskRoots(process.env, tempRoots, inputs.usesClaude)];
      const checkouts = worktrees.map(directory => ({ role: "worktrees", directory: accessible(directory), view: worktreeView(directory) }));
      const temp = tempRoots.map(root => ({ role: "temp", directory: root.via + root.path, view: root }));
      cached.readVolumes = placedVolumeReader({ fixed, checkouts, temp }, cached.placement, ports.probe);
    }
    cached.pressure = observeDiskPressureReport(file, cached.readVolumes, new Date(now()).toISOString(), cached);
    cached.observedAt = now();
  }
  if (!ports.probeOnly && diskConsumerMeasurementDue(cached.pressure, now()) && !cached.measuring) {
    const target = cached;
    const episode = cached.pressure.episode;
    target.measuring = (async () => {
      const { diskConsumerBytes, readWorktreeSweepReport } = await import("@/lib/pipelines/worktreeSweep");
      const until = Math.min(ports.deadline ?? Infinity, sweepMonotonicNow() + CONSUMER_WALK_MS);
      let checkAfter = 0;
      const budget: { entries: number; check: () => void } | undefined = ports.measureOnly ? { entries: 250_000, check: () => {
        const at = sweepMonotonicNow();
        if (at < checkAfter) return;
        checkAfter = at + 250;
        if (sweepMemoryPressured()) throw new SweepWalkDeferred("memory");
        if (budget && at >= until - 1000) budget.entries = 0;
      } } : undefined;
      const reader = await openHostTempRoots(tempRoots);
      const consumerRoots = reader.roots;
      const consumerView = (directory: string) => tempViewFor(directory, consumerRoots);
      const consumerPath = (directory: string) => (consumerView(directory)?.via ?? "") + directory;
      try {
        const measuredAt = new Date(now()).toISOString();
        const worktreePaths = worktrees.map(consumerPath);
        const seenAllocations = new Set<string>();
        const scratch = statePath("scratch");
        const stateBytes = await diskConsumerBytes(directory, [scratch, ...worktreePaths], seenAllocations, budget);
        const scratchBytes = await diskConsumerBytes(scratch, worktreePaths, seenAllocations, budget);
        let worktreeBytes = 0;
        // Nested linked checkouts must be measured once, through the outer one.
        for (const worktree of worktrees.filter(candidate => !worktrees.some(other => other !== candidate && candidate.startsWith(other + path.sep)))) {
          const view = consumerView(worktree);
          if (view && !tempViewAvailable(view)) continue;
          const bytes = await diskConsumerBytes(consumerPath(worktree), [directory], seenAllocations, budget);
          if (!view || tempViewAvailable(view)) worktreeBytes += bytes;
        }
        let tempBytes = scratchBytes, unmanagedTempBytes = 0;
        for (const root of consumerRoots) {
          if (!tempViewAvailable(root)) continue;
          const base = root.via + root.path;
          try {
            for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
              if (!entry.isDirectory()) continue;
              const child = path.join(base, entry.name);
              const canonicalChild = path.join(root.path, entry.name);
              // Scratch was measured separately. Other owned roots can contain both a
              // checkout and independent role files; exclude only the checkout.
              if (canonicalChild === directory || canonicalChild.startsWith(directory + path.sep)) continue;
              if (!tempViewAvailable(root)) break;
              const bytes = await diskConsumerBytes(child, [directory, ...worktreePaths], seenAllocations, budget);
              if (tempViewAvailable(root)) {
                if (isOwnedTempConsumerName(entry.name)) tempBytes += bytes; else unmanagedTempBytes += bytes;
              }
            }
          } catch (error) {
            if (error instanceof SweepWalkDeferred) throw error;
            // An inaccessible root has no attributable consumer count.
          }
        }
        if (target.pressure.episode !== episode) return;
        const dockerRows = await (ports.dockerUsage ?? readDockerDiskConsumers)(directory);
        if (target.pressure.episode !== episode) return;
        const evidenceBytes = await diskConsumerBytes(statePath("evidence"), [], undefined, budget);
        if (target.pressure.episode !== episode) return;
        let attempt: unknown = null, lastPass: PassState | null = null;
        try { lastPass = await readPassState("attempt-temp"); } catch { /* No pass record yet. */ }
        try { attempt = JSON.parse(fs.readFileSync(statePath("attempt-temp-report.json"), "utf8")); } catch { /* No measured ledger yet. */ }
        const scratchRows = attemptScratchCategories(attempt, lastPass, scratchBytes);
        if (target.pressure.episode !== episode) return;
        const kept = readWorktreeSweepReport()?.kept ?? [];
        const worktreeKinds = new Map<string, number>();
        for (const row of kept) worktreeKinds.set(row.reason, (worktreeKinds.get(row.reason) ?? 0) + (row.bytes ?? 0));
        let releaseBytes = 0;
        try { releaseBytes = JSON.parse(fs.readFileSync(statePath("self-update/retention.json"), "utf8")).kept.reduce((total: number, row: { bytes?: number }) => total + (row.bytes ?? 0), 0); } catch { /* No release measurement yet. */ }
        const used = target.pressure.volumes.reduce((total, row) => total + (row.totalBytes !== undefined && row.freeBytes !== null ? Math.max(0, row.totalBytes - row.freeBytes) : 0), 0);
        target.pressure.consumers = [{ kind: "state", bytes: stateBytes, measuredAt }, { kind: "worktrees", bytes: worktreeBytes, measuredAt }, { kind: "temp", bytes: tempBytes, measuredAt },
          ...dockerRows.map(row => ({ ...row, measuredAt }))];
        target.pressure.categories = [
          ...scratchRows,
          { name: "Збережені зображення та звіти", bytes: evidenceBytes },
          ...[...worktreeKinds].map(([reason, bytes]) => ({ name: `Робочі дерева (${reason})`, bytes })),
          { name: "Обліковані тимчасові дані поза scratch", bytes: tempBytes - scratchBytes },
          { name: "Необліковані тимчасові дані", bytes: unmanagedTempBytes },
          { name: "Збережені релізи", bytes: releaseBytes },
          { name: "Інші дані стану", bytes: Math.max(0, stateBytes - evidenceBytes) },
          ...dockerRows.map(row => ({ name: row.kind === "dockerCache" ? "Кеш збірок Docker" : "Образи Docker", bytes: row.bytes })),
          { name: "Поза обліком Delegatus", bytes: Math.max(0, used - stateBytes - worktreeBytes - tempBytes - unmanagedTempBytes - releaseBytes - dockerRows.reduce((sum, row) => sum + row.bytes, 0)) },
        ];
        withFileTransactionSync(file, "disk pressure report is busy", () => {
          const latest = readReport(file);
          if (latest?.episode !== episode) return;
          writeJsonDurably(file, { ...latest, consumers: target.pressure.consumers, categories: target.pressure.categories });
        });
      } finally { await reader.close(); }
    })().catch((error) => {
      if (error instanceof SweepWalkDeferred) return;
      console.warn("[disk pressure] consumer measurement failed", error instanceof Error ? error.message : String(error));
    })
      .finally(() => { delete target.measuring; });
  }
  if (ports.measureOnly) await cached.measuring;
  return structuredClone(cached.pressure);
}

/** Re-reads the volumes of the helper's last observation, for a walk that
 * holds the helper: synchronous, because a walk may not yield, and cheap, one
 * volume reading per root. Null while the last reading is still fresh or none
 * was taken. */
export function refreshDiskPressureInHelper(ports: { now?: () => number; caches?: Map<string, PressureCache> } = {}): DiskPressure | null {
  const now = ports.now ?? Date.now;
  const cached = (ports.caches ?? caches).get(stateDir());
  if (!cached?.readVolumes || now() - cached.observedAt < OBSERVATION_TTL_MS) return null;
  cached.pressure = observeDiskPressureReport(statePath("disk-pressure-report.json"),
    cached.readVolumes, new Date(now()).toISOString(), cached);
  cached.observedAt = now();
  return structuredClone(cached.pressure);
}

/** The pressure helper owns the 30 s observation cache and volume probes.
 * Consumer accounting publishes separately through the durable report. */
export async function readDiskPressure(ports: Parameters<typeof readDiskPressureInHelper>[0] = {}): Promise<DiskPressure> {
  if (Object.keys(ports).length || process.env.LLV_STATE_OWNER === "mcp") return readDiskPressureInHelper(ports);
  if (process.env.LLV_STATE_OWNER === "viewer" && !viewerReleaseOwnsTraffic()) return readDiskPressureInHelper({ readOnly: true });
  const { readDiskPressureOffThread } = await import("@/lib/pipelines/worktreeSweepWorker");
  return readDiskPressureOffThread();
}
