import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import path from "node:path";
import { candidateLoadSignals, startCandidateLoadSampler, type CandidateLoadSummary } from "./candidateLoadSampler";
import { candidateTimingComparison, candidateTimingVector, type CandidateTiming } from "./candidatePerformanceMetrics";

export const CANDIDATE_REHEARSAL_ENTRY = "src/runtime-host/candidateStateRehearsal.ts";
export const CANDIDATE_REHEARSAL_PREFIX = "[candidate real state] report ";
export interface CandidateLocalCheck { ok: boolean; detail?: string }
export interface CandidateRehearsalReport {
  storage: CandidateLocalCheck;
  board: CandidateLocalCheck | null;
  rows: { registry: number; snapshot: number; board: number } | null;
  /** The cold board summary's size and parse time (docs/design/board-cold-load-summary.md):
      decoded bytes, the bytes `gzipBody` sends, and one `JSON.parse` of the body.
      Absent when the board read failed. */
  summary?: { bodyBytes: number; gzipBytes: number; parseMs: number; tasks: number; pipelines: number };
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
  let summary: CandidateRehearsalReport["summary"];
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
      const text = await response.text();
      const parseStart = performance.now();
      const body = JSON.parse(text) as { files?: unknown; tasks?: unknown; pipelines?: unknown };
      const parseMs = performance.now() - parseStart;
      if (!Array.isArray(body.files)) throw new Error("the answer carried no file list");
      if (snapshotRows > 0 && body.files.length === 0) throw new Error(`answered no rows while the snapshot holds ${snapshotRows} entries`);
      return { rows: body.files.length, text, parseMs, tasks: Array.isArray(body.tasks) ? body.tasks.length : 0,
        pipelines: Array.isArray(body.pipelines) ? body.pipelines.length : 0 };
    };
    start = performance.now();
    const cold = await readBoard();
    timings.coldBoardMs = elapsed(start);
    const boardRows = cold.rows;
    const bytes = Buffer.from(cold.text);
    const { gzipBody } = await import("@/lib/http/gzipBody");
    summary = { bodyBytes: bytes.length, gzipBytes: (await gzipBody(bytes)).length, parseMs: Math.round(cold.parseMs * 10) / 10,
      tasks: cold.tasks, pipelines: cold.pipelines };
    writeRehearsalBody(cold.text);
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
  return { storage, board, rows, ...(summary ? { summary } : {}), timings, load: finishLoad() };
}

/** The measured body holds private text, so it is written only into the
    caller's evidence directory, and only when the caller names a file there. */
function writeRehearsalBody(text: string): void {
  const target = process.env.LLV_REHEARSAL_BODY_OUT;
  const evidence = process.env.LLV_EVIDENCE_DIR;
  if (!target) return;
  const resolved = path.resolve(target);
  if (!evidence || !path.isAbsolute(evidence) || path.relative(path.resolve(evidence), resolved).startsWith("..") || path.relative(path.resolve(evidence), resolved) === "") {
    throw new Error("LLV_REHEARSAL_BODY_OUT must name a file inside LLV_EVIDENCE_DIR");
  }
  writeFileSync(resolved, text, { mode: 0o600 });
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
type Pair = { candidate: CandidateRehearsalReport; base: CandidateRehearsalReport | null; spoiled: boolean; signals: string[] };
export interface CandidateRehearsalOutcome {
  storage: CandidateLocalCheck;
  board: CandidateLocalCheck | null;
  timing: CandidateLocalCheck | null;
  retryable: boolean;
  attempts: Pair[];
}

export async function compareCandidateRehearsal(
  paired: boolean,
  run: (order: readonly ("base" | "candidate")[]) => Promise<{ candidate: CandidateRehearsalRun; base: CandidateRehearsalRun | null }>,
  repeatFits: (durationMs: number) => boolean,
  now = () => performance.now(),
): Promise<CandidateRehearsalOutcome> {
  const attempts: Pair[] = [];
  const unavailable = (detail: string): CandidateRehearsalOutcome => ({
    attempts, storage: attempts.at(-1)?.candidate.storage ?? { ok: false, detail },
    board: attempts.at(-1)?.candidate.board ?? null, timing: { ok: false, detail }, retryable: true,
  });
  let firstClean: Pair | null = null;
  for (let index = 0; index < 2; index++) {
    const started = now();
    const runs = await run(paired ? index ? ["candidate", "base"] : ["base", "candidate"] : ["candidate"]);
    if ("failed" in runs.candidate) {
      if (runs.candidate.retryable && index === 0 && repeatFits(now() - started)) continue;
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
    const signals = [
      ...candidateLoadSignals(candidate.load, "local", base?.load),
      ...(base ? candidateLoadSignals(base.load, "local", candidate.load) : []),
    ];
    if (runs.base && "failed" in runs.base) signals.push(runs.base.failed.detail ?? "serving rehearsal did not report");
    if (signals.length) {
      pair.spoiled = true;
      pair.signals = [...new Set(signals)];
      if (index === 0 && repeatFits(now() - started)) continue;
      return unavailable(`local rehearsal inconclusive: ${pair.signals.join(", ")}`);
    }
    if (!base?.storage.ok || !base.board?.ok) return {
      ...result, timing: { ok: true, detail: "local timing recorded without a usable serving baseline" },
    };
    const metrics = rehearsalTimings(candidate.timings);
    const baseline = candidateTimingVector(rehearsalTimings(base.timings));
    if (firstClean?.base) {
      const initial = rehearsalTimings(firstClean.candidate.timings);
      const initialBase = candidateTimingVector(rehearsalTimings(firstClean.base.timings));
      const { regressions } = candidateTimingComparison(initial, initialBase, { base: baseline, candidate: candidateTimingVector(metrics) });
      const repeated = regressions[0];
      return repeated
        ? { ...result, timing: { ok: false, detail: `small-machine degradation: ${repeated.metric} ${repeated.candidate} ms against ${repeated.base} ms for the serving release` } }
        : { ...result, timing: { ok: true, detail: "the timing flag cleared on repeat" } };
    }
    if (!candidateTimingComparison(metrics, baseline).flags.length) return { ...result, timing: { ok: true } };
    if (index === 1 || !repeatFits(now() - started)) return unavailable("local rehearsal inconclusive: a paired confirmation did not fit the budget");
    firstClean = pair;
  }
  return unavailable("local rehearsal inconclusive after two attempts");
}

if (import.meta.main) {
  const report = await rehearse();
  console.log(CANDIDATE_REHEARSAL_PREFIX + JSON.stringify(report));
  process.exit(report.storage.ok && report.board?.ok ? 0 : 1);
}
