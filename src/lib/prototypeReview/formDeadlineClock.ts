import { FileTransactionAdmissionError, FileTransactionBusyError, withFileTransactionAttempt } from "@/lib/state/fileTransaction";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { decidePrototype } from "./decision";
import { pruneLegatusDecisionLog } from "./legatusDecisionMarks";
import { deliverPrototypeDecision } from "./deliveryWorker";
import { PrototypeError } from "./input";
import { decisionLock, findPrototypeRound, withPrototypeState } from "./store";
import { legatusTimerSwitchOn, localLegatusSeat, withLegatusTimerSwitch } from "./legatusSwitch";
import { closeFormDeadline, ensureFormDeadlineStore, expiredFormDeadlines, FORM_TIMER_ENVIRONMENT_REFUSALS, formTimerEligibility, localTimerForm,
  nearestFormDeadline, onFormDeadlineChange, readFormDeadline, type FormDeadline } from "./formDeadlines";
import type { PrototypeReviewRound } from "./types";
import { prototypeWorld, type PrototypeWorld } from "./world";

/*
 * One clock for the nearest armed deadline (build plan, slice 5). It is armed
 * at Viewer start beside the decision delivery worker, and again after every
 * change to a deadline and after every fire. A fire reads only the expired
 * running deadlines through their partial index, never the rounds or tasks
 * that carry no timer, and decides each one through `decidePrototype` as
 * Legatus, taking the recommended answers.
 */

/** While nothing is armed, the switch is off, Legatus is absent or the store
    is busy, look again this often. Legatus sets deadlines from the MCP server
    process, whose writes this process does not observe, so the clock re-reads
    the nearest deadline (one indexed seek) at least this often. */
export const FORM_DEADLINE_IDLE_POLL_MS = 60_000;
export const FORM_DEADLINE_MAX_WAIT_MS = FORM_DEADLINE_IDLE_POLL_MS;
const FIRE_PAGE = 16;
const BUSY_ROUND_RETRY_MS = 1_000;
/** The Legatus decision log drops rows past 90 days at most this often, decisions or not. */
export const LEGATUS_LOG_PRUNE_INTERVAL_MS = 60 * 60_000;

export interface FormDeadlineClockPorts {
  now: () => number;
  setTimer: (fire: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  deliver: (taskId: string | null, reviewId: string) => Promise<void>;
  ownsTraffic: () => boolean;
  /** Who receives a decided form: the project's seat. */
  world: PrototypeWorld;
}
export type FormDeadlineOutcome = "decided" | "answered" | "ineligible" | "held" | "busy" | "skipped";

const productionPorts = (): FormDeadlineClockPorts => ({
  now: Date.now,
  setTimer: (fire, ms) => { const timer = setTimeout(fire, ms); timer.unref?.(); return timer; },
  clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  deliver: (taskId, reviewId) => deliverPrototypeDecision(taskId, reviewId),
  ownsTraffic: () => viewerReleaseOwnsTraffic(),
  world: prototypeWorld,
});

interface ClockState { after?: ReturnType<typeof expiredFormDeadlines>[number]; ports?: FormDeadlineClockPorts; handle?: unknown; firing?: Promise<Array<{ reviewId: string; outcome: FormDeadlineOutcome }>>; prunedAt?: number }
const KEY = Symbol.for("delegatus.formDeadlineClock");
function clock(): ClockState {
  const holder = globalThis as typeof globalThis & { [KEY]?: ClockState };
  return (holder[KEY] ??= {});
}

/** At Viewer start: read the nearest deadline back from the store and arm for it. */
export function startFormDeadlineClock(ports: FormDeadlineClockPorts = productionPorts()): void {
  const state = clock();
  if (state.ports) return;
  state.ports = ports;
  try { ensureFormDeadlineStore(); }
  catch (error) { console.error("[form deadline] store unavailable at start", error instanceof Error ? error.message : String(error)); }
  onFormDeadlineChange(() => rearmFormDeadlineClock());
  rearmFormDeadlineClock();
}

/** Replace the one timer with one for the nearest running deadline, or the idle poll. */
export function rearmFormDeadlineClock(delay?: number): void {
  const state = clock();
  const ports = state.ports;
  if (!ports) return;
  if (state.handle !== undefined) ports.clearTimer(state.handle);
  state.handle = undefined;
  let wait = delay;
  if (wait === undefined) {
    let next: string | null;
    try { next = nearestFormDeadline(); }
    catch (error) {
      console.error("[form deadline] nearest deadline unreadable", error instanceof Error ? error.message : String(error));
      next = null; wait = FORM_DEADLINE_IDLE_POLL_MS;
    }
    if (wait === undefined) {
      wait = next !== null && legatusTimerSwitchOn() && localLegatusSeat()
        ? Math.min(FORM_DEADLINE_MAX_WAIT_MS, Math.max(0, Date.parse(next) - ports.now()))
        : FORM_DEADLINE_IDLE_POLL_MS;
    }
  }
  state.handle = ports.setTimer(() => { state.handle = undefined; void runFormDeadlineClock(); }, wait);
}

/** One pass: fire every expired deadline (a page at a time), then re-arm.
    Each fire saves its decision and hands the message to the delivery worker
    without waiting for it. Concurrent calls join the pass in flight. */
export function runFormDeadlineClock(): Promise<Array<{ reviewId: string; outcome: FormDeadlineOutcome }>> {
  const state = clock();
  const ports = state.ports;
  if (!ports) return Promise.resolve([]);
  if (state.firing) return state.firing;
  const pass = (async () => {
    // Start after `state.firing` holds this pass, so its `finally` can never run first.
    await null;
    const results: Array<{ reviewId: string; outcome: FormDeadlineOutcome }> = [];
    let retry: number | undefined;
    try {
      // A predecessor release left running beside its successor decides nothing.
      if (!ports.ownsTraffic()) { retry = FORM_DEADLINE_IDLE_POLL_MS; return results; }
      if (state.prunedAt === undefined || ports.now() - state.prunedAt >= LEGATUS_LOG_PRUNE_INTERVAL_MS) {
        state.prunedAt = ports.now();
        await pruneLegatusDecisionLog(ports.now()).catch(error => console.error("[legatus log] prune failed", error instanceof Error ? error.message : String(error)));
      }
      if (!legatusTimerSwitchOn() || !localLegatusSeat()) return results;
      const now = ports.now();
      const head = expiredFormDeadlines(now, FIRE_PAGE);
      const firePage = async (rows: typeof head) => {
        for (const row of rows) {
          try { results.push({ reviewId: row.reviewId, outcome: await fireFormDeadline(row.reviewId, ports) }); }
          catch (error) {
            retry = FORM_DEADLINE_IDLE_POLL_MS;
            if (!(error instanceof FileTransactionBusyError)) console.error("[form deadline] fire failed", row.reviewId, error instanceof Error ? error.message : String(error));
          }
        }
      };
      await firePage(head);
      if (results.some(row => row.outcome === "busy")) {
        retry = BUSY_ROUND_RETRY_MS;
        // Retry the earliest locks every pass, and spend one more page on later deadlines.
        // The implicit rowid suffix of the due index distinguishes equal deadlines.
        if (head.length === FIRE_PAGE) {
          const last = head[FIRE_PAGE - 1]!;
          const after = state.after && (state.after.due > last.due || (state.after.due === last.due && state.after.position > last.position))
            ? state.after : last;
          const later = expiredFormDeadlines(now, FIRE_PAGE, after);
          await firePage(later);
          state.after = later.length === FIRE_PAGE ? later.at(-1) : undefined;
          retry = state.after ? 0 : BUSY_ROUND_RETRY_MS;
        } else state.after = undefined;
      } else state.after = undefined;
    } catch (error) {
      retry = FORM_DEADLINE_IDLE_POLL_MS;
      console.error("[form deadline] pass failed", error instanceof Error ? error.message : String(error));
    } finally {
      state.firing = undefined;
      rearmFormDeadlineClock(retry);
    }
    return results;
  })();
  state.firing = pass;
  return pass;
}

const firedAtDeadline = (round: PrototypeReviewRound | undefined) => round?.decision?.decidedBy?.kind === "legatus" && round.decision.decidedBy.via === "deadline";

/** Leave a busy round armed. Nested store and switch admission still use the
    normal state retry, reacquiring the round and reading it again each time. */
function tryDeadlineDecision(reviewId: string, decide: () => FormDeadlineOutcome): FormDeadlineOutcome {
  const site = "form deadline decision";
  try { return withFileTransactionAttempt(decisionLock(reviewId), site, decide); }
  catch (error) {
    if (error instanceof FileTransactionAdmissionError && error.callSite === site) return "busy";
    throw error;
  }
}

/**
 * Decide one expired form as Legatus, under the round's decision lock. The
 * record is re-read there: a cancel, an extension or an answer that won the
 * lock first changes what happens. A decision already on the round (the
 * operator's a moment earlier, or this fire's own before a crash) closes the
 * record and decides nothing. While the switch is off or Legatus is absent the
 * record waits untouched.
 */
export async function fireFormDeadline(reviewId: string, ports: Pick<FormDeadlineClockPorts, "now" | "deliver" | "world">): Promise<FormDeadlineOutcome> {
  let owed: { taskId: string | null } | null = null;
  const outcome = await withPrototypeState(() => tryDeadlineDecision(reviewId, () => withLegatusTimerSwitch((): FormDeadlineOutcome => {
    const now = ports.now();
    const record: FormDeadline | null = readFormDeadline(reviewId);
    if (!record || record.state !== "running" || Date.parse(record.at) > now) return "skipped";
    const form = localTimerForm(reviewId);
    if (!form) { closeFormDeadline(record, "ineligible", now); return "ineligible"; }
    if (form.round.decision) {
      const reason = firedAtDeadline(form.round) ? "decided" : "answered";
      closeFormDeadline(record, reason, now);
      return reason;
    }
    const eligibility = formTimerEligibility(form.round, form.task);
    if (!eligibility.ok) {
      if (FORM_TIMER_ENVIRONMENT_REFUSALS.has(eligibility.reason)) return "held";
      closeFormDeadline(record, "ineligible", now);
      return "ineligible";
    }
    const conversationId = localLegatusSeat()!.conversationId;
    const project = form.task?.project ?? form.round.project;
    try {
      decidePrototype({ kind: "legatus", conversationId, via: "deadline", authorize: () => {
        const seat = currentLegatusSeat(conversationId);
        if (!seat || !legatusSeatProjectAccess(seat)(project)) throw new PrototypeError("the Legatus seat changed or lost this project", 403);
      } }, form.taskId, { reviewId, chosen: [], comment: "", skip: true }, ports.world);
    } catch (error) {
      if (!(error instanceof PrototypeError)) throw error;
      const after = findPrototypeRound(form.taskId, reviewId);
      const reason = after?.decision ? (firedAtDeadline(after) ? "decided" : "answered") : "ineligible";
      if (reason === "ineligible") console.warn("[form deadline] decision refused", reviewId, error.message);
      closeFormDeadline(record, reason, now);
      return reason;
    }
    closeFormDeadline(record, "decided", now);
    owed = { taskId: form.taskId };
    return "decided";
  })));
  const delivery = owed as { taskId: string | null } | null;
  // The decision is saved; its message is the delivery worker's to send. The
  // pass never waits for it, so a slow seat holds back no other deadline.
  if (delivery) void Promise.resolve().then(() => ports.deliver(delivery.taskId, reviewId)).catch(error => {
    console.error("[form deadline] delivery deferred to the background worker", error instanceof Error ? error.message : String(error));
  });
  return outcome;
}

/** Tests only: stop the clock and forget its ports. */
export async function resetFormDeadlineClockForTests(): Promise<void> {
  const state = clock();
  await state.firing;
  state.firing = undefined;
  if (state.handle !== undefined) state.ports?.clearTimer(state.handle);
  state.handle = undefined;
  state.ports = undefined;
  state.prunedAt = undefined;
  state.after = undefined;
  onFormDeadlineChange(() => {});
}
