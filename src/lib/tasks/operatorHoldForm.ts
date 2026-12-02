import { prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import type { BoardTask } from "./types";

/*
 * Where a task's operator hold sends the operator (#4599). A hold of kind
 * operator says the task waits on the operator; what the card can do about it
 * depends on whether a decision form is still open for it:
 *
 *  - `form`: a form waits, and the card opens it. The hold's ref names it (the
 *    task's own round, another task's round or the seat's own question), or,
 *    with no ref, the task's own round waits, or the hold's note names exactly
 *    one open form of the project by its title.
 *  - `closed`: the form the hold named was answered, withdrawn or superseded,
 *    or the ref names nothing open any more. The hold is out of date and the
 *    card no longer asks the operator; the seat's waiting route
 *    (`waitingRoute`, rules `form-answered` and `unowned`) takes it back.
 *  - `action`: the hold names an action with no form (its note, or an open
 *    step of the task). The card still asks, and says there is no form.
 *
 * The open forms are the page's waiting notices: the same rows the
 * Waiting-for-you panel draws, task rounds and the seat's own questions. An
 * undelivered notice is an answered round whose message is still in flight.
 * `notices === null` means the page has not read them yet; a ref then reads as
 * `action`, as the card read it before the forms arrived. Pure.
 */
export type OperatorHoldForm =
  | { state: "form"; taskId: string | null; reviewId: string; title: string | null }
  | { state: "closed" }
  | { state: "action" };

type HoldTask = Pick<BoardTask, "id" | "project" | "status" | "hold" | "steps" | "prototypeReview" | "doneAt" | "updatedAt">;

/** A title shorter than this never matches a note: «Так» is in too many sentences. */
const MIN_TITLE_MATCH = 6;

function noticeForm(notice: PrototypeReviewNotice): OperatorHoldForm {
  /* A task notice's `title` is the task's first line; its round's own title rides in `roundTitle`. */
  return { state: "form", taskId: notice.taskId, reviewId: notice.reviewId, title: notice.taskId ? notice.roundTitle ?? null : notice.title };
}

export function operatorHoldForm(task: HoldTask, notices: readonly PrototypeReviewNotice[] | null, stepOpen: (stepId: string) => boolean = () => true): OperatorHoldForm | null {
  const hold = task.hold;
  if (hold?.kind !== "operator" || task.status === "done") return null;
  const summary = task.prototypeReview;
  const own = summary && prototypeWaitsOnOperator(summary, task) && summary.waitingReviewId ? summary : null;
  const ownForm = (): OperatorHoldForm => ({ state: "form", taskId: task.id, reviewId: own!.waitingReviewId!,
    title: own!.waitingReviewId === own!.latestReviewId ? own!.title : null });
  const ref = hold.ref?.trim() ?? "";
  if (ref) {
    if (own && ref === own.waitingReviewId) return ownForm();
    const notice = notices?.find((candidate) => candidate.reviewId === ref);
    if (notice) return notice.undelivered ? { state: "closed" } : noticeForm(notice);
    /* The task's own latest round, no longer waiting: answered or withdrawn. */
    if (summary && ref === summary.latestReviewId) return { state: "closed" };
    const step = task.steps?.find((candidate) => candidate.id === ref);
    if (step) return step.state === "open" && stepOpen(step.id) ? { state: "action" } : { state: "closed" };
    return notices === null ? { state: "action" } : { state: "closed" };
  }
  if (own) return ownForm();
  /* The task's own round was answered after the hold was set: the hold is what that answer cleared. */
  const decided = summary?.decision ? Date.parse(summary.decision.at) : Number.NaN;
  if (Number.isFinite(decided) && decided > Date.parse(hold.since)) return { state: "closed" };
  const note = hold.note.trim().toLocaleLowerCase();
  if (!note) return { state: "closed" };
  const named = (notices ?? []).filter((notice) => {
    if (notice.undelivered || notice.project !== task.project) return false;
    const title = (notice.taskId ? notice.roundTitle : notice.title)?.trim().toLocaleLowerCase() ?? "";
    return title.length >= MIN_TITLE_MATCH && note.includes(title);
  });
  return named.length === 1 ? noticeForm(named[0]!) : { state: "action" };
}
