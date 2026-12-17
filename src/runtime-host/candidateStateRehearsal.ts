import { existsSync, mkdirSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import path from "node:path";
import {
  assessCandidateLoad, candidateMissingLoadDetail, startCandidateLoadSampler,
  type CandidateLoadSummary, type MissingLoadSensor,
} from "./candidateLoadSampler";
import {
  CANDIDATE_CONFIRMATION_PAIRS, MAX_REHEARSAL_ATTEMPTS, candidateTimingComparison, candidateTimingVector,
  type CandidateTiming, type CandidateTimingChange, type CandidateTimingPair,
} from "./candidatePerformanceMetrics";

export const CANDIDATE_REHEARSAL_ENTRY = "src/runtime-host/candidateStateRehearsal.ts";
export const CANDIDATE_REHEARSAL_PREFIX = "[candidate real state] report ";
export interface CandidateLocalCheck { ok: boolean; detail?: string }
export interface CandidateRehearsalReport {
  storage: CandidateLocalCheck;
  board: CandidateLocalCheck | null;
  rows: { registry: number; snapshot: number; board: number } | null;
  timings: { registryOpenMs: number; stateOpenMs: number; snapshotMs: number; coldBoardMs: number; warmBoardMs: number; loopMaxMs: number };
  load: CandidateLoadSummary;
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ").slice(0, 300);
}

async function rehearse(): Promise<CandidateRehearsalReport> {
  // The caller explicitly mounts a disposable state copy. A missing marker
  // stops the entry before it loads any module that can resolve a store.
  const directory = process.env.LLV_STATE_DIR;
  if (!directory || !path.isAbsolute(directory) || !existsSync(path.join(directory, ".candidate-rehearsal"))) {
    throw new Error("candidate rehearsal requires a marked state copy");
  }
  const home = process.env.HOME;
  if (!home || !path.isAbsolute(home)) throw new Error("candidate rehearsal requires a private HOME");
  mkdirSync(home, { mode: 0o700, recursive: true });
  const finishLoad = await startCandidateLoadSampler();
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const timings = { registryOpenMs: 0, stateOpenMs: 0, snapshotMs: 0, coldBoardMs: 0, warmBoardMs: 0, loopMaxMs: 0 };
  let storage: CandidateLocalCheck = { ok: false };
  let board: CandidateLocalCheck | null = null;
  let rows: CandidateRehearsalReport["rows"] = null;
  let store = "agent registry";
  const elapsed = (start: number) => Math.round(performance.now() - start);
  delay.enable();
  await Bun.sleep(20);
  try {
    const registryModule = await import("@/lib/agent/registry");
    let start = performance.now();
    const registry = await registryModule.prepareAgentRegistry();
    timings.registryOpenMs = elapsed(start);
    start = performance.now();
    const registryRows = Object.keys((await registry.prepareReadOnlySnapshot()).entries).length;
    timings.snapshotMs = elapsed(start);

    store = "state database";
    const { initializeHotStateStoresAtStartup } = await import("@/lib/viewerInstrumentation");
    const { ensureLegacyCollectionsImported } = await import("@/lib/state/legacyCollections");
    start = performance.now();
    await initializeHotStateStoresAtStartup();
    await ensureLegacyCollectionsImported();
    timings.stateOpenMs = elapsed(start);
    storage = { ok: true };

    const { persistedFileScanSnapshot } = await import("@/lib/scanner/scanCache");
    const snapshot = persistedFileScanSnapshot();
    // The production scanner deliberately discards snapshots from older cache
    // schemas. The board handler then rebuilds from the copied stores.
    const snapshotRows = snapshot?.files.length ?? 0;
    const { GET } = await import("@/app/api/files/operatorProjection");
    const readBoard = async () => {
      const response = await GET(new Request("http://localhost/api/files?view=summary"));
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const body = await response.json() as { files?: unknown };
      if (!Array.isArray(body.files)) throw new Error("the answer carried no file list");
      if (snapshotRows > 0 && body.files.length === 0) throw new Error(`answered no rows while the snapshot holds ${snapshotRows} entries`);
      return body.files.length;
    };
    start = performance.now();
    const boardRows = await readBoard();
    timings.coldBoardMs = elapsed(start);
    start = performance.now();
    await readBoard();
    timings.warmBoardMs = elapsed(start);
    rows = { registry: registryRows, snapshot: snapshotRows, board: boardRows };
    board = { ok: true };
  } catch (error) {
    if (storage.ok) board = { ok: false, detail: `board read over this install's history failed: ${errorMessage(error)}` };
    else storage = { ok: false, detail: `storage incompatible: ${store}: ${errorMessage(error)}` };
  }
  await Bun.sleep(20);
  delay.disable();
  timings.loopMaxMs = Math.round(delay.max / 1e6);
  return { storage, board, rows, timings, load: finishLoad() };
}

function rehearsalTimings(timings: CandidateRehearsalReport["timings"]): CandidateTiming[] {
  return [
    { label: "registry open", step: "transition", value: timings.registryOpenMs, line: 2_000 },
    { label: "state stores open", step: "transition", value: timings.stateOpenMs, line: 5_000 },
    { label: "registry snapshot", step: "wait", value: timings.snapshotMs, line: 2_000 },
    { label: "cold board read", step: "wait", value: timings.coldBoardMs, line: 10_000 },
    { label: "warm board read", step: "wait", value: timings.warmBoardMs, line: 2_000 },
    { label: "boot event loop", step: "wait", value: timings.loopMaxMs, line: 1_000 },
  ];
}

export type CandidateRehearsalRun = { report: CandidateRehearsalReport } | { failed: CandidateLocalCheck; retryable: boolean };
type Pair = {
  candidate: CandidateRehearsalReport;
  base: CandidateRehearsalReport | null;
  spoiled: boolean;
  signals: string[];
  missingSensors?: MissingLoadSensor[];
  baseFailure?: string;
};
export interface CandidateRehearsalOutcome {
  storage: CandidateLocalCheck;
  board: CandidateLocalCheck | null;
  timing: (CandidateLocalCheck & { notes?: CandidateTimingChange[] }) | null;
  retryable: boolean;
  attempts: Pair[];
}

const REHEARSAL_MS = 420_000;
const REPEAT_RESERVE_MS = 5_000;

export function candidateRehearsalBudget(paired: boolean, ceiling: number, now = () => performance.now()) {
  const started = now();
  const ordinaryDeadline = Math.min(started + REHEARSAL_MS, ceiling);
  // Preserve the first pair's full ordinary window. Confirmation is admitted
  // afterward from the measured duration, so a healthy pair is never cut off
  // merely to reserve time for a repeat it may not need.
  let deadline = ordinaryDeadline;
  return {
    deadline: () => deadline,
    repeatFits(durationMs: number, purpose: "retry" | "confirmation") {
      const needed = now() + durationMs + REPEAT_RESERVE_MS;
      if (needed > (purpose === "confirmation" ? ceiling : ordinaryDeadline)) return false;
      deadline = Math.max(ordinaryDeadline, needed);
      return true;
    },
  };
}

export async function compareCandidateRehearsal(
  paired: boolean,
  run: (order: readonly ("base" | "candidate")[]) => Promise<{ candidate: CandidateRehearsalRun; base: CandidateRehearsalRun | null }>,
  repeatFits: (durationMs: number, purpose: "retry" | "confirmation") => boolean,
  now = () => performance.now(),
): Promise<CandidateRehearsalOutcome> {
  const attempts: Pair[] = [];
  const unavailable = (detail: string): CandidateRehearsalOutcome => ({
    attempts, storage: attempts.at(-1)?.candidate.storage ?? { ok: false, detail },
    board: attempts.at(-1)?.candidate.board ?? null, timing: { ok: false, detail }, retryable: true,
  });
  const cleanPairs: CandidateTimingPair[] = [];
  let firstMetrics: CandidateTiming[] | undefined;
  let retried = false;
  for (let index = 0; index < MAX_REHEARSAL_ATTEMPTS; index++) {
    const started = now();
    const runs = await run(paired ? index % 2 ? ["candidate", "base"] : ["base", "candidate"] : ["candidate"]);
    if ("failed" in runs.candidate) {
      if (runs.candidate.retryable && !retried && repeatFits(now() - started, "retry")) {
        retried = true;
        continue;
      }
      if (runs.candidate.retryable && cleanPairs.length) return unavailable(runs.candidate.failed.detail ?? "local rehearsal confirmation did not report");
      return { attempts, storage: runs.candidate.failed, board: null, timing: null, retryable: runs.candidate.retryable };
    }
    const candidate = runs.candidate.report;
    const base = runs.base && "report" in runs.base ? runs.base.report : null;
    const pair: Pair = { candidate, base, spoiled: false, signals: [] };
    attempts.push(pair);
    const result = {
      attempts, storage: candidate.storage, board: candidate.board,
      timing: null, retryable: false,
    } satisfies CandidateRehearsalOutcome;
    if (!candidate.storage.ok || !candidate.board?.ok) return result;
    const candidateLoad = assessCandidateLoad(candidate.load, "local", base?.load);
    const baseLoad = base && assessCandidateLoad(base.load, "local", candidate.load);
    const missingSensors = [...new Set([...candidateLoad.missingSensors, ...(baseLoad?.missingSensors ?? [])])];
    pair.signals = [...new Set([...candidateLoad.signals, ...(baseLoad?.signals ?? [])])];
    pair.spoiled = pair.signals.length > 0;
    if (missingSensors.length) pair.missingSensors = missingSensors;
    if (runs.base && "failed" in runs.base) pair.baseFailure = runs.base.failed.detail ?? "serving rehearsal did not report";
    if (pair.spoiled || pair.missingSensors || pair.baseFailure !== undefined) {
      if (!retried && repeatFits(now() - started, "retry")) {
        retried = true;
        continue;
      }
      const causes = [
        ...(pair.missingSensors ? [candidateMissingLoadDetail(pair.missingSensors)] : []),
        ...pair.signals,
        ...(pair.baseFailure !== undefined ? [pair.baseFailure] : []),
      ];
      return unavailable(`local rehearsal inconclusive: ${causes.join(", ")}`);
    }
    if (!base?.storage.ok || !base.board?.ok) {
      if (firstMetrics) return unavailable("local rehearsal inconclusive: confirmation lacks a usable serving baseline");
      return { ...result, timing: { ok: true, detail: "local timing recorded without a usable serving baseline" } };
    }
    const metrics = rehearsalTimings(candidate.timings);
    firstMetrics ??= metrics;
    cleanPairs.push({ base: candidateTimingVector(rehearsalTimings(base.timings)), candidate: candidateTimingVector(metrics) });
    const comparison = candidateTimingComparison(firstMetrics, cleanPairs[0]!.base, cleanPairs);
    if (!comparison.flags.length) return { ...result, timing: { ok: true, notes: comparison.notes } };
    if (cleanPairs.length === CANDIDATE_CONFIRMATION_PAIRS) {
      const repeated = comparison.regressions[0];
      return repeated
        ? { ...result, timing: { ok: false, detail: `small-machine degradation: ${repeated.metric} ${repeated.candidate} ms against ${repeated.base} ms for the serving release` } }
        : { ...result, timing: { ok: true, detail: "the timing flag cleared on repeat", notes: comparison.notes } };
    }
    if (!repeatFits(now() - started, "confirmation")) {
      return unavailable("local rehearsal inconclusive: the remaining budget could not cover a paired confirmation");
    }
  }
  return unavailable("local rehearsal inconclusive after retry");
}

if (import.meta.main) {
  const report = await rehearse();
  console.log(CANDIDATE_REHEARSAL_PREFIX + JSON.stringify(report));
  process.exit(report.storage.ok && report.board?.ok ? 0 : 1);
}
