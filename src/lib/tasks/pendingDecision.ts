import type { PrototypeRelease, PrototypeReviewRound } from "@/lib/prototypeReview/types";
import type { BoardTask } from "./types";

/**
 * The wait only a person ends (docs/design/urgent-and-nonurgent-tasks.md §2.2).
 *
 * A task form published with `operatorOnly` holds its task until a person
 * answers it, withdraws it, or sets the task to High. The wait is read from the
 * task's own row and from nothing else, so a restart, a new seat or a change in
 * another store moves nothing about it. The act that ends it writes `release`
 * on the round, and nothing removes that mark.
 */
export const OPERATOR_DECISION_PENDING = "OPERATOR_DECISION_PENDING";
/** An agent tried to answer a form reserved for a person. */
export const OPERATOR_ONLY_FORM = "OPERATOR_ONLY_FORM";

type DecisionTask = Pick<BoardTask, "prototypeReviews">;

/** Whether an operator hold waits for one of this task's own forms. A form
    published in place of another leaves the hold on the one it replaced, and
    the history budget can drop that one, so every form counts. */
export function holdNamesTaskForm(task: Pick<BoardTask, "prototypeReviews" | "prototypeReviewEvictions">, hold: BoardTask["hold"]): boolean {
  return hold?.kind === "operator" && !!hold.ref
    && [...task.prototypeReviews ?? [], ...task.prototypeReviewEvictions ?? []].some(form => form.id === hold.ref);
}

/** The round this task still waits on a person for. Only the newest round of a
    task waits; an earlier one was replaced by it. */
export function pendingOperatorRound(task: DecisionTask | null | undefined): PrototypeReviewRound | undefined {
  const round = task?.prototypeReviews?.at(-1);
  return round?.operatorOnly && !round.decision && !round.release ? round : undefined;
}

export function operatorDecisionPending(task: DecisionTask | null | undefined): boolean {
  return pendingOperatorRound(task) !== undefined;
}

/** Mark the person's act on the round itself. The first one stands. */
export function releaseRound(round: PrototypeReviewRound, cause: PrototypeRelease["cause"], at: string): void {
  if (round.operatorOnly) round.release ??= { at, cause };
}

/** Whether a peer's deletion of the task, made at `atMs`, meets a question this
    installation put to a person: the form still waits, or the person ended its
    wait after the deletion, so their word is the later one. */
export function deletionMeetsOperatorForm(task: DecisionTask, atMs: number): boolean {
  return operatorDecisionPending(task) || !!task.prototypeReviews?.some(round => round.release && Date.parse(round.release.at) >= atMs);
}

/** The task's rounds with the pending one released, for a pure task patch. */
export function releasedRounds(task: DecisionTask, cause: PrototypeRelease["cause"], at: string): PrototypeReviewRound[] | undefined {
  const pending = pendingOperatorRound(task);
  return pending && task.prototypeReviews!.map(round => {
    if (round !== pending) return round;
    const next = { ...round };
    releaseRound(next, cause, at);
    return next;
  });
}

export function operatorDecisionPendingMessage(taskId: string, reviewId: string, refused: string): string {
  return `${OPERATOR_DECISION_PENDING}: task ${taskId} waits for a person to answer form ${reviewId}, so an agent cannot ${refused}. The wait ends with the person's answer, their withdrawal of the form, or High set by the operator on the card.`;
}

export class OperatorDecisionPendingError extends Error {
  readonly status = 409;
  readonly code = OPERATOR_DECISION_PENDING;
  constructor(message: string) { super(message); this.name = "OperatorDecisionPendingError"; }
}
