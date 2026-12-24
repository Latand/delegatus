import { describe, expect, test } from "bun:test";

import { needsYouAnswer, type NeedsYouRow } from "@/lib/attention/needsYouRead";
import type { Pipeline } from "@/lib/pipelines/types";
import { seatRoundNotice } from "@/lib/prototypeReview/model";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { patchTask } from "@/lib/tasks/commands";
import type { BoardTask, TaskAssignment, TaskHold } from "@/lib/tasks/types";

import { operatorRequestAgeing } from "./operatorRequests";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ASKED = Date.parse("2026-10-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ID = "1a2b3c4d-fixture-task";

function task(over: Partial<BoardTask> = {}): BoardTask {
  return {
    id: ID, project: "viewer", status: "inbox", text: "Add the export button", placement: "unplaced", assignments: [],
    createdAt: iso(ASKED), updatedAt: iso(ASKED),
    operatorRequest: { askedAt: iso(ASKED), via: "legatus", quote: "Add the button", markedBy: { kind: "operator" }, markedAt: iso(ASKED) },
    ...over,
  };
}

function lane(over: Record<string, unknown> = {}): Pipeline {
  return { id: "lane-one", taskIds: [ID], createdAt: iso(ASKED), runs: [], ...over } as unknown as Pipeline;
}

function round(over: Partial<PrototypeReviewRound> = {}): PrototypeReviewRound {
  return { id: `pr_${"a".repeat(32)}`, title: "Which first", taskId: ID, project: "viewer", createdAt: iso(ASKED + HOUR),
    source: { conversationId: null }, publicationKey: "k", inputDigest: "d", variants: [], ...over };
}

const answer = (at: number, decidedBy?: NonNullable<PrototypeReviewRound["decision"]>["decidedBy"]): NonNullable<PrototypeReviewRound["decision"]> => ({
  chosen: [1], comment: "", at: iso(at), ...(decidedBy ? { decidedBy } : {}),
  delivery: { state: "sent", clientMessageId: "answer", conversationId: null, text: "answer" },
});

const hold = (over: Partial<TaskHold> = {}): TaskHold => ({ kind: "postponed", note: "after the next window", since: iso(ASKED), by: "agent", ...over });

const assignment = (state: TaskAssignment["state"], at: number, over: Partial<TaskAssignment> = {}): TaskAssignment =>
  ({ path: null, panePid: null, state, error: null, at: iso(at), ...over });

const movedAt = (row: BoardTask, lanes: Pipeline[] = [], now = ASKED + 10 * DAY) => operatorRequestAgeing(row, lanes, null, now)!.movedAt;

describe("movement", () => {
  const later = ASKED + 5 * DAY;

  test("each source of work advances the clock", () => {
    expect(movedAt(task())).toBe(iso(ASKED));
    const sources: Array<[BoardTask, Pipeline[]]> = [
      [task(), [lane({ createdAt: iso(later) })]],
      [task(), [lane({ runs: [{ stageId: "build", attempts: [{ n: 1, startedAt: iso(later), completedAt: null }] }] })]],
      [task(), [lane({ runs: [{ stageId: "build", attempts: [{ n: 1, startedAt: iso(ASKED), completedAt: iso(later) }] }] })]],
      [task(), [lane({ merge: { mergedAt: iso(later) } })]],
      [task({ assignments: [assignment("delivered", later)] }), []],
      [task({ assignments: [assignment("linked", ASKED, { launchId: "launch-one", startedAt: iso(later) })] }), []],
      [task({ assignments: [assignment("failed", ASKED, { launchId: "launch-one", startedAt: iso(later) })] }), []],
      [task({ prototypeReviews: [round({ decision: answer(later, { kind: "operator" }) })] }), []],
      [task({ prototypeReviews: [round({ decision: answer(later, { kind: "legatus", conversationId: "conversation_legatus" }) })] }), []],
      [task({ prototypeReviews: [round({ decision: answer(later) })] }), []],
      [task({ prototypeReviews: [round({ decision: { ...answer(later, { kind: "member", memberId: "member-owner" }), byOwner: true } })] }), []],
    ];
    for (const [row, lanes] of sources) expect(movedAt(row, lanes)).toBe(iso(later));
  });

  test("edits, dates, holds, stamps and a repeated ask move nothing", () => {
    const stalledLane = lane({ pausedAt: iso(later), resumedAt: iso(later), runs: [{ stageId: "build", attempts: [{ n: 1, startedAt: iso(ASKED), completedAt: null,
      controllerWait: { startedAt: iso(later) }, verdictRecovery: { startedAt: iso(later), lastCheckedAt: iso(later) } }] }] });
    const edits: BoardTask[] = [
      task({ updatedAt: iso(later), note: { text: "Still on it", author: { kind: "operator" }, updatedAt: iso(later) } }),
      task({ updatedAt: iso(later), text: "Renamed", details: "More context" }),
      task({ dueAt: iso(later), dueTz: "UTC", dueHistory: { firstAt: iso(ASKED), slips: 1, last: { at: iso(later), from: iso(ASKED), to: iso(later), by: "agent" } } }),
      task({ hold: hold({ kind: "worker", since: iso(later) }) }),
      task({ progress: { value: 80, setAt: iso(later), by: { kind: "operator" } } }),
      task({ operatorRequest: { ...task().operatorRequest!, lastAskedAt: iso(later) } }),
      task({ assignments: [assignment("failed", later), assignment("linked", later)] }),
      task({ assignments: [assignment("linked", later, { launchId: "launch-one" }), assignment("spawning", later), assignment("handoff", later)] }),
      task({ prototypeReviews: [round({ decision: answer(later, { kind: "agent", conversationId: "conversation_seat" }) })] }),
      task({ prototypeReviews: [round({ decision: answer(later, { kind: "member", memberId: "member-colleague" }) })] }),
    ];
    for (const row of edits) expect(movedAt(row, [stalledLane])).toBe(iso(ASKED));
    const moved = patchTask([task()], ID, { status: "assigned" }, iso(later));
    expect(moved.ok && movedAt(moved.task)).toBe(iso(ASKED));
  });

  test("an earlier owner's answer stands under a colleague's amendment, and an older owner record is proved by the member's role", () => {
    const colleague = { kind: "member", memberId: "member-colleague" } as const;
    const amended = task({ prototypeReviews: [round({ decision: { ...answer(later + DAY, colleague), ownerAnsweredAt: iso(later) } })] });
    expect(movedAt(amended)).toBe(iso(later));
    const older = task({ prototypeReviews: [round({ decision: answer(later, { kind: "member", memberId: "member-owner" }) })] });
    const ownerOf = (memberId: string) => memberId === "member-owner";
    expect(operatorRequestAgeing(older, [], null, ASKED + 10 * DAY, ownerOf)!.movedAt).toBe(iso(later));
    expect(movedAt(older)).toBe(iso(ASKED));
  });

  test("a lane of another task and a lane not loaded contribute nothing", () => {
    expect(movedAt(task(), [lane({ taskIds: ["another-task"], createdAt: iso(later) })])).toBe(iso(ASKED));
    expect(movedAt(task(), [])).toBe(iso(ASKED));
  });
});

describe("states", () => {
  test("48 hours exactly is moving, just past it is aged", () => {
    expect(operatorRequestAgeing(task(), [], null, ASKED + 48 * HOUR)).toMatchObject({ state: "moving", choice: null });
    expect(operatorRequestAgeing(task(), [], null, ASKED + 48 * HOUR + 1)).toMatchObject({ state: "aged", choice: null });
  });

  test("a dated postponed or limit hold queues until its date, and the lapse ages it", () => {
    for (const kind of ["postponed", "limit"] as const) {
      const row = task({ hold: hold({ kind, until: iso(ASKED + 4 * DAY) }) });
      expect(operatorRequestAgeing(row, [lane()], null, ASKED + 3 * DAY)).toMatchObject({ state: "queued", choice: { kind: "queued", until: iso(ASKED + 4 * DAY) } });
      expect(operatorRequestAgeing(row, [lane()], null, ASKED + 4 * DAY)).toMatchObject({ state: "aged", choice: null });
    }
  });

  test("a date beyond seven days counts as seven from the hold's start", () => {
    const row = task({ hold: hold({ since: iso(ASKED + DAY), until: iso(ASKED + 60 * DAY) }) });
    expect(operatorRequestAgeing(row, [lane()], null, ASKED + 8 * DAY - 1)).toMatchObject({ state: "queued", choice: { until: iso(ASKED + 8 * DAY) } });
    expect(operatorRequestAgeing(row, [lane()], null, ASKED + 8 * DAY)!.state).toBe("aged");
  });

  test("a hold of any kind without a date is no choice", () => {
    for (const kind of ["operator", "task", "pr", "issue", "worker", "resource", "limit", "postponed", "external", "unstated"] as const) {
      expect(operatorRequestAgeing(task({ hold: hold({ kind }) }), [], null, ASKED + 3 * DAY)!.state).toBe("aged");
    }
  });

  test("a waiting round on the task counts until it is answered, and the answer moves", () => {
    const now = ASKED + 20 * DAY;
    expect(operatorRequestAgeing(task({ prototypeReviews: [round()] }), [], null, now))
      .toMatchObject({ state: "asked", choice: { kind: "asked", since: iso(ASKED + HOUR) } });
    const answered = task({ prototypeReviews: [round({ decision: answer(now - HOUR, { kind: "operator" }) })] });
    expect(operatorRequestAgeing(answered, [], null, now)!.state).toBe("moving");
    expect(operatorRequestAgeing(answered, [], null, now + 3 * DAY)!.state).toBe("aged");
  });

  test("a week after the ask with no lane, a date no longer counts; a form still does", () => {
    const held = task({ hold: hold({ since: iso(ASKED + 6 * DAY), until: iso(ASKED + 9 * DAY) }) });
    expect(operatorRequestAgeing(held, [], null, ASKED + 7 * DAY - 1)!.state).toBe("queued");
    expect(operatorRequestAgeing(held, [], null, ASKED + 7 * DAY)).toMatchObject({ state: "aged", escalated: true });
    expect(operatorRequestAgeing(held, [lane()], null, ASKED + 7 * DAY)!.state).toBe("queued");
    expect(operatorRequestAgeing({ ...held, prototypeReviews: [round()] }, [], null, ASKED + 7 * DAY)!.state).toBe("asked");
    expect(operatorRequestAgeing({ ...held, status: "done" }, [], null, ASKED + 7 * DAY)).toBeNull();
  });

  test("a done task is out; reopening is no movement, so an old request is aged at once", () => {
    const now = ASKED + 10 * DAY;
    const closed = patchTask([task()], ID, { status: "done", note: "Dropped." }, iso(now - HOUR), { closeNeedsNote: true });
    if (!closed.ok) throw new Error(closed.error);
    expect(operatorRequestAgeing(closed.task, [], null, now)).toBeNull();
    const reopened = patchTask(closed.tasks, ID, { status: "inbox" }, iso(now));
    expect(reopened.ok && operatorRequestAgeing(reopened.task, [], null, now)).toMatchObject({ state: "aged", movedAt: iso(ASKED) });
  });

  test("an unmarked or cleared task has no ageing", () => {
    expect(operatorRequestAgeing(task({ operatorRequest: undefined }), [], null, ASKED + 3 * DAY)).toBeNull();
    const cleared = { ...task().operatorRequest!, cleared: { at: iso(ASKED), by: { kind: "operator" as const }, reason: "" } };
    expect(operatorRequestAgeing(task({ operatorRequest: cleared }), [], null, ASKED + 3 * DAY)).toBeNull();
  });
});

describe("a decision form that asks about the task", () => {
  const now = ASKED + 3 * DAY;
  /* A seat's question as production hands it to the tick: its notice, then the panel's row. */
  const seatForm = (over: Partial<PrototypeReviewRound> = {}): NeedsYouRow => needsYouAnswer(
    { files: [], pipelines: [], tasks: [], seatDecisions: [seatRoundNotice(round({ taskId: null, createdAt: iso(ASKED + DAY), ...over }))] },
    null, now / 1000, "viewer", { tasks: [], pipelines: [], dismissals: [], reports: null, admissions: [], unavailable: [] },
    { kinds: ["prototype"], full: true }).rows[0]!;
  const question = (text: string, label = "Yes") => [{ id: "go", text, options: [{ label }] }];

  test("counts as asked when the form source was read, wherever the form names the task", () => {
    for (const named of [
      seatForm({ title: "Start 1a2b3c4d now?" }),
      seatForm({ questions: question(`Task ${ID}: start now?`) }),
      seatForm({ questions: question("Start it now?", "Keep 1a2b3c4d waiting") }),
      seatForm({ variants: [{ number: 1, name: "Now", description: "Starts 1A2B3C4D today", frames: [], videos: [] }] }),
    ]) expect(operatorRequestAgeing(task(), [], [named], now)).toMatchObject({ state: "asked", choice: { since: iso(ASKED + DAY) } });
  });

  test("a form that writes more than a hundred ids still names its last one", () => {
    const others = Array.from({ length: 150 }, (_, index) => (0xa0000000 + index).toString(16)).join(" ");
    const named = seatForm({ variants: [{ number: 1, name: "All", description: `${others} 1a2b3c4d`, frames: [], videos: [] }] });
    expect(operatorRequestAgeing(task(), [], [named], now)!.state).toBe("asked");
  });

  test("an undecided round counts only while the read form source lists it as waiting", () => {
    const waiting: NeedsYouRow = { id: "prototype:task", kind: "prototype", title: "Which first", line: "Choose one", since: iso(ASKED + HOUR),
      taskId: ID, subject: { reviewId: "pr_task" }, target: null, stale: false, evidence: [] };
    const row = task({ prototypeReviews: [round()] });
    expect(operatorRequestAgeing(row, [], [waiting], now)).toMatchObject({ state: "asked", choice: { since: iso(ASKED + HOUR) } });
    expect(operatorRequestAgeing(row, [], [], now)).toMatchObject({ state: "aged", choice: null });
    expect(operatorRequestAgeing(row, [], null, now)!.state).toBe("asked");
    const held = { ...row, hold: hold({ until: iso(ASKED + 5 * DAY) }) };
    expect(operatorRequestAgeing(held, [lane()], [], now)).toMatchObject({ state: "queued", choice: { until: iso(ASKED + 5 * DAY) } });
  });

  test("counts for nothing when unread, answered, of another kind or naming another task", () => {
    expect(operatorRequestAgeing(task(), [], null, now)!.state).toBe("aged");
    const naming = seatForm({ title: "Start 1a2b3c4d now?" });
    for (const other of [
      seatForm({ title: "Start 11112222 now?" }),
      seatForm({ title: "Start a1a2b3c4d now?" }),
      { ...naming, kind: "ask" as const },
      { ...naming, evidence: [{ code: "undelivered", stale: false, at: null, detail: "answered", source: "delivery" }] },
    ]) expect(operatorRequestAgeing(task(), [], [other], now)!.state).toBe("aged");
  });
});
