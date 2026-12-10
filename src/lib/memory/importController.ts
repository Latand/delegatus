import { importMemoryRevision } from "./importCuration";
import { stateDir } from "@/lib/configDir";
import { activeProjectMemoryTrials, readMemorySourceFile, type MemorySourceFile } from "./source";
import { readImportRecord } from "./importStore";
import { runMemoryImport } from "./importJob";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { memorySyncDue } from "./importSync";

const owner = globalThis as typeof globalThis & { __delegatusImportSchedule?: { root: string; done: Promise<void> } };
async function advance(source: MemorySourceFile | null, project?: string) {
  if (source?.source !== "delegatus" || !source.importId) return;
  const record = readImportRecord(source.importId);
  if (source.phase === "active" && (!record || !record.curationDirty && record.observedMemoryRevision === importMemoryRevision())) return;
  await withViewerOperation("memory.import.advance", () => runMemoryImport({ importId: source.importId!, project, previous: record?.previous ?? null, advance: true }));
}
const reportFailure = () => { console.error("[memory import] background advance failed; the next scan retries from the private record"); };
/** One deferred job at a time across Next bundles. The scanner retries after
 * restart or refusal; no timer, source traversal or hashing runs on a request.
 * The same cadence runs the periodic sync while the engines' memory is on. */
export function scheduleMemoryImport(now: () => number = Date.now): Promise<void> {
  const root = stateDir();
  const active = owner.__delegatusImportSchedule;
  if (active) return active.done;
  const done = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
    if (stateDir() !== root) return;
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
  }).catch(reportFailure)
    .finally(() => { if (owner.__delegatusImportSchedule?.done === done) owner.__delegatusImportSchedule = undefined; });
  owner.__delegatusImportSchedule = { root, done };
  return done;
}
