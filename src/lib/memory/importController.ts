import { importMemoryRevision } from "./importCuration";
import { stateDir } from "@/lib/configDir";
import { activeProjectMemoryTrials, projectMemoryTrial, readMemorySourceFile, type MemorySourceFile } from "./source";
import { readImportRecord } from "./importStore";
import { runMemoryImport } from "./importJob";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { memorySyncDue } from "./importSync";

const owner = globalThis as typeof globalThis & { __delegatusImportSchedule?: { done: Promise<void> } };
async function advance(source: MemorySourceFile | null, project?: string) {
  if (source?.source !== "delegatus" || !source.importId) return;
  const record = readImportRecord(source.importId);
  if (source.phase === "active" && (!record || !record.curationDirty && record.observedMemoryRevision === importMemoryRevision())) return;
  await withViewerOperation("memory.import.advance", () => runMemoryImport({ importId: source.importId!, project, previous: record?.previous ?? null, advance: true }));
}
const reportFailure = () => { console.error("[memory import] background advance failed; the next scan retries from the private record"); };
/** One deferred job at a time across Next bundles. The scanner retries work
 * left pending when the slot is occupied or the process restarts. */
function scheduleImport(work: (root: string) => Promise<void>): Promise<void> {
  const root = stateDir();
  const active = owner.__delegatusImportSchedule;
  if (active) return active.done;
  const done = new Promise<void>(resolve => setImmediate(resolve))
    .then(() => { if (stateDir() === root) return work(root); })
    .catch(reportFailure)
    .finally(() => { if (owner.__delegatusImportSchedule?.done === done) owner.__delegatusImportSchedule = undefined; });
  owner.__delegatusImportSchedule = { done };
  return done;
}

/** Settings advances only the chosen trial. Re-read it after deferral so an
 * intervening undo cannot start a job using the installation source. */
export function scheduleProjectMemoryImport(project: string): Promise<void> {
  return scheduleImport(async () => {
    const trial = projectMemoryTrial(project);
    if (trial && !trial.undo && !trial.failed) await advance(trial.source, project);
  });
}

/** The scanner advances open trials and runs the installation's periodic sync. */
export function scheduleMemoryImport(now: () => number = Date.now): Promise<void> {
  return scheduleImport(async (root) => {
    const source = readMemorySourceFile();
    // The engines position: a due periodic sync extends the ready import (§4.9).
    if (source?.source === "engines" && source.importId) {
      const record = readImportRecord(source.importId);
      const at = now();
      if (memorySyncDue(record, at)) {
        await withViewerOperation("memory.import.sync", () => runMemoryImport({ importId: source.importId!, previous: record!.previous, sync: true, at: new Date(at).toISOString() })).catch(reportFailure);
      }
    } else {
      await advance(source).catch(reportFailure);
    }
    for await (const trial of activeProjectMemoryTrials(root)) {
      if (stateDir() !== root) return;
      await advance(trial.source, trial.project).catch(reportFailure);
    }
  });
}
