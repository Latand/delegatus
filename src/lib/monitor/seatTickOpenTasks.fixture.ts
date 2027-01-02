import type { BoardTask, TaskHold } from "@/lib/tasks/types";

/** A board where nine of ten tasks are closed, with every kind of closed task
 * a seat check still has an interest in. `at` is the check's clock. */
export function closedHeavyBoard(options: { project: string; seat: string; at: number; open: number; closed: number; details?: string }): BoardTask[] {
  const { project, seat, at } = options;
  const ago = (minutes: number) => new Date(at - minutes * 60_000).toISOString();
  const row = (id: string, over: Partial<BoardTask>): BoardTask => ({ id, project, status: "inbox", text: `Work on ${id}`, details: options.details ?? "Context",
    placement: "unplaced", assignments: [], createdAt: ago(600), updatedAt: ago(300), ...over });
  const closed = (id: string, over: Partial<BoardTask> = {}) => row(id, { status: "done", board: "hidden", doneAt: ago(200), ...over });
  const waits = (ref: string): TaskHold => ({ kind: "task", ref, note: "Wait for the prerequisite.", since: ago(400), by: "agent", conversationId: seat });
  const answered = (id: string, taskId: string) => ({ id, taskId, project, title: "Choose delivery", createdAt: ago(500), source: { conversationId: seat },
    publicationKey: id, inputDigest: "fixture", variants: [], questions: [{ id: "where", text: "Where?", options: [{ label: "Here" }, { label: "Later" }] }],
    decision: { chosen: [], comment: "Keep it.", at: ago(450), revision: 1, decidedBy: { kind: "operator" as const },
      delivery: { state: "failed" as const, conversationId: seat, clientMessageId: `prototype-decision:${id}`, text: `Saved answer ${id}`, dispatchedAt: ago(440), operationId: `operation-${id}` } } });
  const elsewhere = (index: number) => index % 3 ? project : "another-project";
  const filler = (index: number, over: Partial<BoardTask>) => ({ project: elsewhere(index), createdAt: ago(700 + index), updatedAt: ago(300 + index), ...over });
  return [
    closed("closed-prerequisite"),
    row("open-wait-cleared", { status: "blocked", hold: waits("closed-prerequisite") }),
    row("open-prerequisite", { status: "assigned" }),
    row("open-wait-standing", { status: "blocked", hold: waits("open-prerequisite") }),
    closed("closed-named", { doneAt: ago(20) }),
    row("open-overdue", { priority: "high", dueAt: ago(60), dueTz: "UTC" }),
    closed("closed-answer", { prototypeReviews: [answered(`pr_${"a".repeat(32)}`, "closed-answer")] }),
    row("open-answer", { prototypeReviews: [answered(`pr_${"b".repeat(32)}`, "open-answer")] }),
    // Same failed answer on a closed card of another project: not this seat's.
    closed("closed-answer-elsewhere", { project: "another-project",
      prototypeReviews: [{ ...answered(`pr_${"c".repeat(32)}`, "closed-answer-elsewhere"), project: "another-project" }] }),
    closed("closed-notice", { text: "Checks paused\nmonitor-ref: seat-tick-settings" }),
    closed("closed-notice-details", { text: "Seat rotated", details: "Automatic\nmonitor-ref: seat-auto-rotation" }),
    ...Array.from({ length: options.open - 5 }, (_, index) => row(`open-${index}`, filler(index, { status: (["inbox", "assigned", "blocked"] as const)[index % 3]! }))),
    ...Array.from({ length: options.closed - 6 }, (_, index) => closed(`closed-${index}`, filler(index, {}))),
  ];
}
