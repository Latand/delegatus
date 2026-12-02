import { describe, expect, test } from "bun:test";

import { cardAnswers, cardState, cardStateText, formAnswerTarget } from "@/components/kanban/cardState";
import type { KanbanCard } from "@/components/kanban/kanbanModel";
import { translate, type TFunction } from "@/lib/i18n";
import type { PrototypeReviewNotice, PrototypeReviewSummary } from "@/lib/prototypeReview/types";

import { taskMotion } from "./motion";
import { operatorHoldForm } from "./operatorHoldForm";
import type { BoardTask, TaskHold } from "./types";

/*
 * #4599: an operator hold leads the card to the form it waits on, and a hold
 * whose form is closed stops asking the operator.
 */

const NOW = Date.parse("2026-12-02T12:00:00Z");
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const en: TFunction = ((key: string, params?: Record<string, unknown>) => translate("en", key as never, params as never)) as TFunction;
const uk: TFunction = ((key: string, params?: Record<string, unknown>) => translate("uk", key as never, params as never)) as TFunction;
const SEAT_FORM = `pr_${"d".repeat(32)}`;
const OTHER_FORM = `pr_${"c".repeat(32)}`;
const OWN_FORM = `pr_${"a".repeat(32)}`;

const hold = (extra: Partial<TaskHold> = {}): TaskHold => ({ kind: "operator", note: "Answer «Release plan for the reports page»", since: iso(30), by: "agent", ...extra });
const task = (extra: Partial<BoardTask> = {}): BoardTask => ({
  id: "t-held", project: "project-a", text: "Choose the release plan", status: "blocked", placement: "unplaced", assignments: [],
  createdAt: iso(120), updatedAt: iso(30), hold: hold(), ...extra,
}) as BoardTask;
const seatNotice = (extra: Partial<PrototypeReviewNotice> = {}): PrototypeReviewNotice => ({
  id: `prototype:${SEAT_FORM}`, project: "project-a", taskId: null, reviewId: SEAT_FORM, title: "Release plan for the reports page",
  asks: "questions", createdAt: iso(40), target: { kind: "seat-decision", project: "project-a", reviewId: SEAT_FORM }, ...extra,
});
const taskNotice = (extra: Partial<PrototypeReviewNotice> = {}): PrototypeReviewNotice => ({
  id: `prototype:${OTHER_FORM}`, project: "project-a", taskId: "t-other", reviewId: OTHER_FORM, title: "Update the confirmation window",
  roundTitle: "Confirmation window layout", createdAt: iso(50), target: { kind: "prototype-review", taskId: "t-other", reviewId: OTHER_FORM }, ...extra,
});
const ownSummary = (extra: Partial<PrototypeReviewSummary> = {}): PrototypeReviewSummary => ({
  latestReviewId: OWN_FORM, waitingReviewId: OWN_FORM, title: "Own round", rounds: 1, createdAt: iso(60), ...extra,
});
const answered = (minutesAgo: number): PrototypeReviewSummary["decision"] => ({ chosen: [], comment: "", at: iso(minutesAgo), delivery: "sent" });

describe("operatorHoldForm: the form an operator hold names", () => {
  test("a ref to the seat's open question opens that question", () => {
    expect(operatorHoldForm(task({ hold: hold({ ref: SEAT_FORM }) }), [seatNotice()]))
      .toEqual({ state: "form", taskId: null, reviewId: SEAT_FORM, title: "Release plan for the reports page" });
  });

  test("a ref to another task's waiting round opens that round under its own title", () => {
    expect(operatorHoldForm(task({ hold: hold({ ref: OTHER_FORM }) }), [taskNotice()]))
      .toEqual({ state: "form", taskId: "t-other", reviewId: OTHER_FORM, title: "Confirmation window layout" });
  });

  test("a ref to the task's own waiting round opens it, whatever the notices say", () => {
    expect(operatorHoldForm(task({ hold: hold({ ref: OWN_FORM }), prototypeReview: ownSummary() }), []))
      .toEqual({ state: "form", taskId: "t-held", reviewId: OWN_FORM, title: "Own round" });
  });

  test("an answered round whose message is still in flight is closed", () => {
    expect(operatorHoldForm(task({ hold: hold({ ref: SEAT_FORM }) }), [seatNotice({ undelivered: true })])).toEqual({ state: "closed" });
  });

  test("a ref no open form carries any more (answered, withdrawn or superseded) is closed", () => {
    expect(operatorHoldForm(task({ hold: hold({ ref: SEAT_FORM }) }), [])).toEqual({ state: "closed" });
    expect(operatorHoldForm(task({ hold: hold({ ref: "pr_gone" }) }), [seatNotice()])).toEqual({ state: "closed" });
  });

  test("a ref to the task's own latest round that no longer waits is closed", () => {
    const decided = ownSummary({ waitingReviewId: null, decision: answered(5) });
    expect(operatorHoldForm(task({ hold: hold({ ref: OWN_FORM }), prototypeReview: decided }), null)).toEqual({ state: "closed" });
    const withdrawn = ownSummary({ waitingDismissal: { at: iso(5), by: { kind: "operator", surface: "desktop" } } });
    expect(operatorHoldForm(task({ hold: hold({ ref: OWN_FORM }), prototypeReview: withdrawn }), null)).toEqual({ state: "closed" });
  });

  test("before the page read its forms, an unknown ref keeps the hold asking", () => {
    expect(operatorHoldForm(task({ hold: hold({ ref: SEAT_FORM }) }), null)).toEqual({ state: "action" });
  });

  test("a ref to an open step is an action with no form; a done step is closed", () => {
    const steps: BoardTask["steps"] = [{ id: "keys", text: "Add the keys", state: "open" }, { id: "dns", text: "Point the DNS", state: "done" }];
    expect(operatorHoldForm(task({ hold: hold({ ref: "keys" }), steps }), [])).toEqual({ state: "action" });
    expect(operatorHoldForm(task({ hold: hold({ ref: "dns" }), steps }), [])).toEqual({ state: "closed" });
  });

  test("with no ref, the task's own waiting round opens", () => {
    expect(operatorHoldForm(task({ prototypeReview: ownSummary() }), [])).toEqual({ state: "form", taskId: "t-held", reviewId: OWN_FORM, title: "Own round" });
  });

  test("with no ref, an answer to the task's own round after the hold was set closes it; one before it does not", () => {
    const after = ownSummary({ waitingReviewId: null, decision: answered(10) });
    expect(operatorHoldForm(task({ hold: hold({ note: "Add the provider key in Settings" }), prototypeReview: after }), [])).toEqual({ state: "closed" });
    const before = ownSummary({ waitingReviewId: null, decision: answered(45) });
    expect(operatorHoldForm(task({ hold: hold({ note: "Add the provider key in Settings" }), prototypeReview: before }), [])).toEqual({ state: "action" });
  });

  test("with no ref, a note naming exactly one open form of the project by its title opens it", () => {
    expect(operatorHoldForm(task(), [seatNotice(), taskNotice()])).toEqual({ state: "form", taskId: null, reviewId: SEAT_FORM, title: "Release plan for the reports page" });
    expect(operatorHoldForm(task({ hold: hold({ note: "answer «release plan for the reports page» today" }) }), [seatNotice()])?.state).toBe("form");
  });

  test("a title match in another project, of an undelivered round, of two forms, or of a short title opens nothing", () => {
    expect(operatorHoldForm(task(), [seatNotice({ project: "project-b" })])).toEqual({ state: "action" });
    expect(operatorHoldForm(task(), [seatNotice({ undelivered: true })])).toEqual({ state: "action" });
    const twin = seatNotice({ id: "prototype:pr_twin", reviewId: "pr_twin", title: "reports page" });
    expect(operatorHoldForm(task(), [seatNotice(), twin])).toEqual({ state: "action" });
    expect(operatorHoldForm(task({ hold: hold({ note: "Так, so do it" }) }), [seatNotice({ title: "Так" })])).toEqual({ state: "action" });
  });

  test("an operator hold with no note and no ref names nothing: closed", () => {
    expect(operatorHoldForm(task({ hold: hold({ note: "" }) }), [seatNotice()])).toEqual({ state: "closed" });
  });

  test("other hold kinds and done tasks are not resolved", () => {
    expect(operatorHoldForm(task({ hold: hold({ kind: "worker" }) }), [seatNotice()])).toBeNull();
    expect(operatorHoldForm(task({ hold: undefined }), [seatNotice()])).toBeNull();
    expect(operatorHoldForm(task({ status: "done", hold: hold({ ref: SEAT_FORM }) }), [seatNotice()])).toBeNull();
  });
});

describe("taskMotion with a resolved operator hold", () => {
  const facts = (operatorHold: "form" | "closed" | "action" | undefined, needsYou = false) => ({
    status: "blocked" as const, hold: hold({ ref: SEAT_FORM }), needsYou, working: 0, inFlight: false, pipelines: [], ...(operatorHold ? { operatorHold } : {}),
  });

  test("a closed form's hold waits and no longer needs the operator", () => {
    const motion = taskMotion(facts("closed"), NOW);
    expect(motion.key).toBe("waiting");
    expect(motion.reason).toEqual(hold({ ref: SEAT_FORM }));
    expect(motion.operatorHold).toBe("closed");
  });

  test("an open form or an action keeps needing the operator and says which", () => {
    expect(taskMotion(facts("form", true), NOW)).toMatchObject({ key: "needs-you", operatorHold: "form" });
    expect(taskMotion(facts("action"), NOW)).toMatchObject({ key: "needs-you", operatorHold: "action" });
  });

  test("an unresolved hold reads as before", () => {
    const motion = taskMotion(facts(undefined), NOW);
    expect(motion.key).toBe("needs-you");
    expect(motion.operatorHold).toBeUndefined();
  });

  test("a closed hold under live work is still the work", () => {
    expect(taskMotion({ ...facts("closed"), working: 1 }, NOW).key).toBe("working");
  });
});

describe("cardState: «Answer» on a card whose hold names a form", () => {
  const card = (resolved: ReturnType<typeof operatorHoldForm>, held: BoardTask): KanbanCard => ({
    needsYou: resolved?.state === "form", reasons: [], members: [], pipelines: [], task: held,
    motion: taskMotion({ status: "blocked", hold: held.hold, needsYou: resolved?.state === "form", working: 0, inFlight: false, pipelines: [], ...(resolved ? { operatorHold: resolved.state } : {}) }, NOW),
    ...(resolved ? { holdForm: resolved } : {}),
  }) as unknown as KanbanCard;

  test("the seat's question a hold names is the card's form, answered in the seat's decisions", () => {
    const held = task({ hold: hold({ ref: SEAT_FORM }) });
    const state = cardState(card(operatorHoldForm(held, [seatNotice()]), held), NOW / 1000)!;
    expect(state.owner).toBe("you");
    expect(state.subject).toEqual({ kind: "form", taskId: null, reviewId: SEAT_FORM, title: "Release plan for the reports page" });
    expect(state.sinceMs).toBe(NOW - 30 * 60_000);
    expect(cardAnswers(state)).toBe(true);
    expect(cardStateText(en, state, () => "")).toBe("Needs your answer: Release plan for the reports page");
    expect(cardStateText(uk, state, () => "")).toBe("Потрібна ваша відповідь: Release plan for the reports page");
    if (state.subject.kind !== "form") throw new Error("form subject expected");
    expect(formAnswerTarget(state.subject, "project-a")).toEqual({ kind: "seat-decision", project: "project-a", reviewId: SEAT_FORM, from: "card" });
  });

  test("another task's round a hold names opens that task's review", () => {
    const held = task({ hold: hold({ ref: OTHER_FORM }) });
    const state = cardState(card(operatorHoldForm(held, [taskNotice()]), held), NOW / 1000)!;
    if (state.subject.kind !== "form") throw new Error("form subject expected");
    expect(formAnswerTarget(state.subject, "project-a")).toEqual({ kind: "prototype-review", taskId: "t-other", reviewId: OTHER_FORM, from: "card" });
  });

  test("a closed form's card does not wait on the operator and offers no «Answer»", () => {
    const held = task({ hold: hold({ ref: SEAT_FORM }) });
    const state = cardState(card(operatorHoldForm(held, []), held), NOW / 1000)!;
    expect(state.owner).toBe("waiting");
    expect(state.subject.kind).toBe("motion");
    expect(cardAnswers(state)).toBe(false);
  });

  test("an action with no form still asks the operator, with nothing to answer on the card", () => {
    const held = task({ hold: hold({ note: "Add the provider key in Settings" }) });
    const state = cardState(card(operatorHoldForm(held, [seatNotice()]), held), NOW / 1000)!;
    expect(state.owner).toBe("you");
    expect(state.subject.kind).toBe("motion");
    expect(cardAnswers(state)).toBe(false);
  });
});
