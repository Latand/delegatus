import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { cloudTurnEnd } from "./cloudStage";
import { cloudAttemptKey, cloudAttemptOf, cloudTranscriptAccess, CloudTranscriptRefusal, type CloudTranscriptAccess, type TranscriptPosition } from "./cloudTranscript";
import type { Pipeline, PipelineStageAttempt } from "./types";

/* A cloud turn that has ended is read once from its newest step back to its
 * start, whether or not anybody had it open, so it opens later without the
 * provider (docs/design/cloud-stage-conversation.md, "What is kept"). It starts
 * after the engine is done with the attempt and shares only the account's rest
 * with it: no pipeline record is written and no failure of the stage is counted. */

const MINUTE = 60_000, HOUR = 60 * MINUTE;
export const COLLECT = {
  /** The provider lists the last steps of a turn a little after it ended. */
  afterMs: MINUTE,
  withinMs: 7 * 24 * HOUR,
  /** A Claude page, or one Codex connection. */
  steps: 500,
  spacingMs: 5_000,
  readsPerWalk: 40,
  readsPerAttempt: 60,
  retryMs: [MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR],
  givesUpMs: 24 * HOUR,
} as const;
/** How often a walk looks again while a window reads, and for how long before it leaves the attempt for a later cycle. */
const WINDOW_LOOK_MS = 1_000, WINDOW_LOOKS = 60;
/** Attempts whose spent reads, or whose end, are remembered: far more than a week holds. */
const SPENT_REMEMBERED = 10_000;

export type CloudTranscriptCollectorPorts = {
  loadPipelines: () => readonly Pipeline[];
  access: CloudTranscriptAccess;
  owns: () => boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  spacingMs: number;
};
type Candidate = { pipelineId: string; stageId: string; attempt: number;
  /** The attempt's own cloud record, as far as collecting it goes: only another one starts over. */
  record: string;
  notBefore: number; failures: number; failingSince: number | null };
type State = {
  /** Lane records already looked through. A changed lane is another object; an unchanged one costs nothing. */
  seen: WeakSet<Pipeline>; rows: readonly Pipeline[] | null;
  candidates: Map<string, Candidate>;
  /** Attempts there is nothing left to do for, by the record that was so. */
  done: Map<string, string>;
  /** Reads each attempt has had in this process, however often its record changed. */
  spent: Map<string, number>; running: Promise<void> | null; lastReadAt: number };
export const freshCollectorState = (): State => ({ seen: new WeakSet(), rows: null, candidates: new Map(), done: new Map(), spent: new Map(), running: null, lastReadAt: -Infinity });

/** When the engine was done with the attempt; null while it is not. */
function doneAt(pipeline: Pipeline, attempt: PipelineStageAttempt): number | null {
  const cloud = attempt.cloud!;
  if (cloud.phase !== "completed" && cloud.phase !== "failed" && !pipeline.closedAt) return null;
  const at = Date.parse(attempt.completedAt ?? pipeline.closedAt ?? cloud.observed?.at ?? cloud.nextPollAt);
  return Number.isFinite(at) ? at : null;
}

export async function collectCloudTranscripts(ports: Omit<CloudTranscriptCollectorPorts, "loadPipelines">, state: State): Promise<void> {
  const { access, owns, now, sleep, spacingMs } = ports, { store } = access;
  /** The attempt as it is now, while it is still one to collect. */
  const due = async (candidate: Candidate) => {
    const asked = await access.askedFor(candidate.pipelineId, candidate.stageId, candidate.attempt);
    return asked && doneAt(asked.pipeline, asked.attempt) !== null ? asked : null;
  };
  /** True when there is nothing left to do for the attempt. */
  async function collect(name: string, candidate: Candidate): Promise<boolean> {
    let asked = await due(candidate);
    if (!asked) return true;
    const { polls } = asked.cloud, end = cloudTurnEnd(asked.cloud) === "unknown" ? "open" as const : "known" as const, { key } = asked;
    const mark = await store.mark(key);
    if (mark?.polls === polls && (mark.end === "known" || end === "open")) return true;
    let position: TranscriptPosition | null = null, empty = true, cut = false, from: string | undefined;
    for (let reads = 0; ; reads++) {
      const spent = state.spent.get(name) ?? 0;
      if (spent >= COLLECT.readsPerAttempt && !reads) return true;
      if (reads >= COLLECT.readsPerWalk || spent >= COLLECT.readsPerAttempt) { cut = true; break; }
      await sleep(Math.max(0, state.lastReadAt + spacingMs - now()));
      for (let looks = 0; access.windowsReading(); looks++) {
        if (looks >= WINDOW_LOOKS) { candidate.notBefore = now() + MINUTE / 2; return false; }
        await sleep(WINDOW_LOOK_MS);
      }
      // The lane may have been resumed, or another Viewer may have taken over, while this waited.
      asked = await due(candidate);
      if (!owns() || !asked) return !asked;
      if (asked.cloud.polls !== polls || cloudTurnEnd(asked.cloud) === "unknown" !== (end === "open")) return false;
      state.spent.delete(name); state.spent.set(name, spent + 1); state.lastReadAt = now();
      if (state.spent.size > SPENT_REMEMBERED) state.spent.delete(state.spent.keys().next().value!);
      const page = await access.page(asked, position, empty, COLLECT.steps, new AbortController().signal);
      if (page.kept === "full") { cut = true; break; }
      if (page.kept !== "stored") throw new Error("a page was not kept");
      empty &&= !page.steps.length;
      from = page.steps[0]?.id ?? from;
      if (page.position === null) {
        if (!page.start) throw new Error("the provider ended the way back before the session's start");
        break;
      }
      position = page.position;
    }
    // Without one step there is no file to mark; the attempt is only left alone until its record changes.
    if (!empty && !await store.collected(key, { at: now(), polls, end, ...(cut ? { cut, from } : {}) })) throw new Error("the end was not written");
    return true;
  }

  for (;;) {
    const next = [...state.candidates].find(([, candidate]) => candidate.notBefore <= now());
    if (!next || !owns()) return;
    const [name, candidate] = next;
    let done: boolean;
    try { done = await collect(name, candidate); }
    catch (error) {
      const at = now(), code = error instanceof CloudTranscriptRefusal ? error.code : "failed";
      candidate.failingSince ??= at;
      const wait = COLLECT.retryMs[Math.min(candidate.failures++, COLLECT.retryMs.length - 1)]!;
      candidate.notBefore = at + Math.max(wait, error instanceof CloudTranscriptRefusal ? error.retryAfterMs ?? 0 : 0);
      done = code === "session_gone" || code === "not_found" || at - candidate.failingSince >= COLLECT.givesUpMs;
    }
    // An attempt whose own record changed meanwhile has a new candidate in this one's place.
    if (done && state.candidates.get(name) === candidate) {
      state.candidates.delete(name); state.done.set(name, candidate.record);
      if (state.done.size > SPENT_REMEMBERED) state.done.delete(state.done.keys().next().value!);
    }
    else if (!done && candidate.notBefore <= now()) candidate.notBefore = now() + MINUTE / 2;
  }
}

/** Looks through the lanes that changed since the last look. */
export function noteCloudTranscripts(rows: readonly Pipeline[], state: State, now: number): void {
  if (rows === state.rows) return;
  state.rows = rows;
  for (const pipeline of rows) {
    if (state.seen.has(pipeline)) continue;
    state.seen.add(pipeline);
    for (const run of pipeline.runs) for (const attempt of run.attempts) {
      if (!attempt.cloud?.taskId || !attempt.cloud.thread) continue;
      const found = cloudAttemptOf(pipeline, run.stageId, attempt.n), at = found && doneAt(pipeline, attempt);
      if (!found) continue;
      const name = JSON.stringify(cloudAttemptKey(pipeline, found)), known = state.candidates.get(name);
      if (at === null || now - at > COLLECT.withinMs) { state.candidates.delete(name); state.done.delete(name); continue; }
      // The lane changes whenever another of its stages does; what is known of this attempt stands.
      const record = JSON.stringify([attempt.cloud.phase, attempt.cloud.polls, cloudTurnEnd(attempt.cloud), at]);
      if (known?.record === record || state.done.get(name) === record) continue;
      state.done.delete(name);
      state.candidates.set(name, { pipelineId: pipeline.id, stageId: run.stageId, attempt: attempt.n, record, failures: 0, failingSince: null, notBefore: at + COLLECT.afterMs });
    }
  }
}

const shared = globalThis as typeof globalThis & { __llvCloudTranscriptCollector?: State };

/** The controller's entry, on every cycle. One walk at a time in the process; it never holds a cycle up. */
export function scheduleCloudTranscriptCollection({ loadPipelines, ...overrides }: Partial<CloudTranscriptCollectorPorts> & Pick<CloudTranscriptCollectorPorts, "loadPipelines">,
  state: State = shared.__llvCloudTranscriptCollector ??= freshCollectorState()): void {
  const ports = { access: cloudTranscriptAccess, owns: () => viewerReleaseOwnsTraffic(), now: () => Date.now(), spacingMs: COLLECT.spacingMs as number,
    sleep: (ms: number) => ms > 0 ? new Promise<void>(resolve => { setTimeout(resolve, ms).unref?.(); }) : Promise.resolve(), ...overrides };
  if (!ports.owns()) return;
  noteCloudTranscripts(loadPipelines(), state, ports.now());
  if (state.running || ![...state.candidates.values()].some(candidate => candidate.notBefore <= ports.now())) return;
  state.running = collectCloudTranscripts(ports, state)
    .catch(error => console.error("[cloud conversations] collection failed", error instanceof Error ? error.message : "unknown"))
    .finally(() => { state.running = null; });
}
export const cloudTranscriptCollectionSettled = (state: State | undefined = shared.__llvCloudTranscriptCollector): Promise<void> => state?.running ?? Promise.resolve();
