import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { runCleanerSweep } from "@/lib/cleaner/diskSweep";
import { createCleanerJournal, diskCleanerStateFile } from "@/lib/cleaner/diskJournal";
import { savePipelines } from "@/lib/pipelines/store";
import { writeJsonDurably } from "@/lib/state/durableJson";
import type { ProcessScan } from "@/lib/tempSweep";
import { removeKeepMarkers } from "./keepMarker.testSupport";
import { attemptReferencesClear } from "./attemptTempFilesystem";
import { darwinAttemptScan } from "./attemptDarwinScan";
import { attemptScratchAuthority, recordingAttemptTempState } from "./attemptTempProduction";
import { AttemptTempStore, sweepAttemptTemps, type AttemptTempSweepOptions } from "./attemptTempRetention";
import { finishedLane } from "./attemptTempRetention.testSupport";

export const mac = process.platform === "darwin";
const now = () => Date.UTC(2032, 1, 1);
export const cleanup: Array<() => void> = [];
export function cleanDarwinFixtures() { removeKeepMarkers(); for (const end of cleanup.splice(0).reverse()) end(); }

/** One finished lane with an expired 8 KiB scratch root, and both cleanup
 * routes over it. Loads no bun:test, so a plain Bun process can use it. */
export function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "scratch-owners-"));
  const cwd = process.cwd();
  const env = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CLEANER: process.env.LLV_CLEANER, PORT: process.env.PORT };
  cleanup.push(() => {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { force: true, recursive: true });
  });
  const state = process.env.LLV_STATE_DIR = path.join(root, "state");
  // Authority checks open a process-wide registry bound to this state root.
  cleanup.push(closeAgentRegistryForTests);
  delete process.env.PORT;
  process.env.LLV_CLEANER = "on";
  const lane = finishedLane(root, new Date(now() - 3 * 86400_000).toISOString());
  lane.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole: lane.stages[0]!.effectiveRole,
    launchId: "scratch-launch", conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: lane.closedAt!, completedAt: lane.closedAt!, input: null, activatedBy: null, output: null, verdict: null, error: null });
  savePipelines([lane]);
  const store = new AttemptTempStore();
  cleanup.push(() => store.close());
  const directory = path.join(state, "scratch", "llv-stage-mac001");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const payload = path.join(directory, "payload");
  fs.writeFileSync(payload, Buffer.alloc(8192, 3));
  store.register({ directory, pipelineId: lane.id, launchId: "scratch-launch", retainUntilClose: false, createdAt: now() - 4 * 86400_000 });
  store.release(directory);
  store.measure(directory, 8192, now());
  store.retainRoot(directory, now() - 86400_000);
  const authority: NonNullable<AttemptTempSweepOptions["authority"]> = (owner, inventory) => attemptScratchAuthority(owner, inventory, now);
  const ordinary = (scan: AttemptTempSweepOptions["scan"]) => sweepAttemptTemps(store, {
    ...(!mac ? { references: (original: string, current: string, observed: ProcessScan) =>
      attemptReferencesClear(original, current, observed, async () => true) } : {}),
    scan, now, scheduledOnly: true, requireExpired: true, authority, state: recordingAttemptTempState(store, authority),
    availableBytes: () => 1e12, totalBytes: () => 2e12, mode: "on",
  });
  const id = "a".repeat(36);
  const cleaner = (scan: AttemptTempSweepOptions["scan"]) => {
    createCleanerJournal(id);
    writeJsonDurably(diskCleanerStateFile(), { id, startedAt: now(), project: lane.project, mode: "on", episode: null, before: [] });
    return runCleanerSweep({ id, class: "attempt-temp", after: "" }, { now, scan, ...(!mac ? { containerReferences: async () => true } : {}) });
  };
  return { root, directory, payload, ordinary, cleaner };
}

export function nativeScan(root: string, pids: number[] = []) {
  process.chdir(root);
  return (directories: readonly string[]) => darwinAttemptScan(directories, pids);
}
