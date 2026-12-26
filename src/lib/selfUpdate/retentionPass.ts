import { createInterface } from "node:readline";
import type { ChildProcess } from "node:child_process";
import { leasedHelperInput, endLeasedHelper } from "@/lib/helperLease";
import { endedByKernel } from "@/lib/maintenance/backgroundPriority";
import { recordPass, recordPassOpened, recordWaiting, type PassOutcome } from "@/lib/maintenance/passLedger";
import { SweepWalkDeferred, sweepPressureCheckpoint, withSweepWalk } from "@/lib/pipelines/sweepWalkAdmission";
import { sweepMonotonicNow } from "@/lib/runtime/attemptTempDeadline";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { retentionWorkerLaunch, spawnRetentionHelper, type RetentionInspection } from "./retentionWorker";
import type { LauncherRecord } from "./launcher";
import type { RetentionCurrent, RetentionInputs, RetentionReport } from "./retention";
import { cleanerJournal } from "@/lib/cleaner/diskJournal";
import { diskCleanerAllowed, readDiskCleanerPass } from "@/lib/cleaner/diskState";

type Current = RetentionCurrent;
const validReport = (report: RetentionReport | undefined): report is RetentionReport => !!report
  && typeof report.at === "string" && Number.isFinite(Date.parse(report.at))
  && Number.isFinite(report.reclaimedCacheBytes) && report.reclaimedCacheBytes >= 0
  && Array.isArray(report.removed) && report.removed.every(row => typeof row.dir === "string" && typeof row.sha === "string" && Number.isFinite(row.bytes) && row.bytes >= 0)
  && Array.isArray(report.kept) && report.kept.every(row => typeof row.dir === "string" && typeof row.reason === "string" && Number.isFinite(row.bytes) && row.bytes >= 0)
  && Array.isArray(report.errors) && report.errors.every(error => typeof error === "string");
const scheduleDeadline = (expire: () => void, ms: number) => { const timer = setTimeout(expire, ms); return () => clearTimeout(timer); };

const RETENTION_PASS_MS = 120_000;

/** The whole filesystem pass is off the Viewer loop, including Git status,
 * generated-tree inspection and trash snapshots. It takes its turn like every
 * other cleanup walk: it defers with `SweepWalkDeferred` while another walk
 * holds the machine or memory is short. Each guard asks the owner
 * for its current safety inputs instead of replaying the initial snapshot.
 * The final read before a removal claims its release: `fence` must answer
 * true only while the owner refuses every new hold on it, and runs before
 * `current`, so a hold either precedes that read or is refused. */
export async function runRetentionPass(launcherRecord: LauncherRecord, inputs: RetentionInputs, options: {
  reportFile: string; env: Readonly<Record<string, string | undefined>>;
  current: () => Current | Promise<Current>;
  fence?: (claim: string) => boolean;
  launch?: ReturnType<typeof retentionWorkerLaunch>; timeoutMs?: number; now?: number; signal?: AbortSignal;
  schedule?: typeof scheduleDeadline;
  cleanerId?: string;
}): Promise<RetentionReport> {
  return withViewerOperation("self-update.retention", async () => {
    options.signal?.throwIfAborted();
    const launch = options.launch ?? retentionWorkerLaunch();
    const startedAt = Date.now();
    recordPassOpened("release-retention", new Date(startedAt).toISOString());
    let overMemory = false;
    let reportFailure: (error: Error) => void = () => {};
    const child: ChildProcess = spawnRetentionHelper(launch, ["--retention-pass"], () => {
      overMemory = true;
      reportFailure(new Error("retention pass exceeded its memory cap"));
    });
    const record = (outcome: PassOutcome, removed: number, errors: number, reason?: string) => recordPass("release-retention",
      { at: new Date().toISOString(), outcome, removed, errors, durationMs: Date.now() - startedAt, ...(reason ? { reason: reason.slice(0, 300) } : {}) }, { backoff: false });
    const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
    let cancelDeadline: (() => void) | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<RetentionReport>((resolve, reject) => {
        let output = ""; let settled = false;
        const fail = (error: Error) => { if (settled) return; settled = true; reject(error); endLeasedHelper(child); };
        reportFailure = fail;
        abort = () => fail(new Error("retention owner stopped"));
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) { abort(); return; }
        const timeoutMs = options.timeoutMs ?? RETENTION_PASS_MS;
        cancelDeadline = (options.schedule ?? scheduleDeadline)(() => fail(new Error("retention pass deadline")), timeoutMs);
        child.once("error", fail);
        child.once("close", (code, signal) => {
          overMemory ||= !settled && endedByKernel(code, signal);
          fail(new Error(`retention pass exited before its report (${signal ?? code})`));
        });
        const input = leasedHelperInput(child);
        input.on("error", fail);
        child.stdout!.setEncoding("utf8");
        child.stdout!.on("data", (chunk: string) => {
          if (settled) return;
          output += chunk;
          if (Buffer.byteLength(output) > 1024 * 1024) { fail(new Error("retention pass reply exceeded its bound")); return; }
          for (let end; (end = output.indexOf("\n")) !== -1;) {
            const line = output.slice(0, end); output = output.slice(end + 1);
            try {
              const message = JSON.parse(line);
              if (message.kind === "current" && Number.isSafeInteger(message.id)) {
                const claim = typeof message.claim === "string" ? message.claim : undefined;
                let fenced: boolean | undefined;
                try { fenced = claim === undefined ? undefined : options.fence?.(claim) === true; } catch { fenced = false; }
                void Promise.resolve().then(options.current).then(current => {
                  if (!settled) input.write(JSON.stringify({ id: message.id, current: { record: current.record, inputs: current.inputs,
                    ...(current.pipelineClaims ? { pipelineClaims: current.pipelineClaims } : {}), fenced } }) + "\n");
                }, () => { if (!settled) input.write(JSON.stringify({ id: message.id, error: "retention owner unavailable" }) + "\n"); });
              } else if (message.kind === "report" && validReport(message.report)) {
                settled = true; resolve(message.report);
                record("done", message.report.removed.length, message.report.errors.length);
              } else if (message.kind === "deferred" && (message.reason === "busy" || message.reason === "memory")) {
                fail(new SweepWalkDeferred(message.reason));
              } else throw new Error("invalid retention pass reply");
            } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
          }
        });
        input.write(JSON.stringify({ kind: "retain", record: launcherRecord, inputs, reportFile: options.reportFile, now: options.now, cleanerId: options.cleanerId,
          deadlineAt: Date.now() + timeoutMs,
          env: { LLV_SELF_UPDATE_KEEP_RELEASES: options.env.LLV_SELF_UPDATE_KEEP_RELEASES,
            LLV_RETENTION_RUN_ID: options.env.LLV_RETENTION_RUN_ID } }) + "\n");
      });
    } catch (error) {
      if (error instanceof SweepWalkDeferred && error.reason !== "backoff") recordWaiting("release-retention", error.reason, new Date().toISOString());
      else if (!options.signal?.aborted) record(overMemory ? "memory-cap" : "failed", 0, 1, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      cancelDeadline?.();
      if (abort) options.signal?.removeEventListener("abort", abort);
      endLeasedHelper(child);
      await closed;
    }
  });
}

/** Only the leased retention entry calls this. No root observer reaches it.
 * The pass runs under the install's one walk lease, admitted as every cleanup
 * walk is. */
export async function serveRetentionPass(inspection?: RetentionInspection, ports: { pressured?: () => boolean } = {}): Promise<void> {
  const lines = createInterface({ input: process.stdin });
  const pending = new Map<number, { resolve: (value: Current) => void; reject: (error: Error) => void }>();
  let sequence = 0; let started = false;
  const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
  await new Promise<void>((resolve, reject) => {
    lines.on("line", line => {
      try {
        if (Buffer.byteLength(line) > 1024 * 1024) throw new Error("retention input exceeded its bound");
        const message = JSON.parse(line);
        if (message.kind === "retain" && !started) {
          started = true;
          // Retention's completion log belongs on stderr beside helper logs.
          console.log = console.error;
          const cleaner = typeof message.cleanerId === "string" ? {
            id: message.cleanerId,
            allowed: () => diskCleanerAllowed(message.cleanerId),
            journal: cleanerJournal(message.cleanerId, "release"),
            dryRun: readDiskCleanerPass()?.mode !== "on",
          } : undefined;
          const deadline = sweepMonotonicNow() + (Number.isFinite(message.deadlineAt) ? message.deadlineAt - Date.now() : RETENTION_PASS_MS);
          const pause = sweepPressureCheckpoint(true);
          const pressured = ports.pressured ?? (() => pause(sweepMonotonicNow()));
          void withSweepWalk(deadline, async () => {
            const { retainReleases } = await import("./retention");
            return retainReleases(message.record, message.inputs, {
              reportFile: message.reportFile, env: message.env, inspection, cleaner, pressured,
              now: message.now === undefined ? Date.now : () => message.now,
              current: claim => new Promise<Current>((resolve, reject) => {
                const id = ++sequence; pending.set(id, { resolve, reject }); send({ kind: "current", id, ...(claim === undefined ? {} : { claim }) });
              }),
            });
          }, pressured).then(report => {
            send({ kind: "report", report });
            if (typeof report.runId === "string") console.error(`[self-update] retention pass ${report.runId} complete; ${report.errors.length} error(s)`);
            resolve();
          }, error => {
            if (!(error instanceof SweepWalkDeferred)) { reject(error); return; }
            send({ kind: "deferred", reason: error.reason });
            resolve();
          });
        } else {
          const request = pending.get(message.id);
          if (!request) throw new Error("unknown retention safety reply");
          pending.delete(message.id);
          if (message.error) request.reject(new Error(message.error));
          else if (message.current?.record && message.current?.inputs && [undefined, true, false].includes(message.current.fenced)) request.resolve(message.current);
          else request.reject(new Error("invalid retention safety reply"));
        }
      } catch (error) { reject(error); }
    });
    lines.once("close", () => { for (const request of pending.values()) request.reject(new Error("retention owner disconnected")); reject(new Error("retention owner disconnected")); });
  });
  lines.close();
}
