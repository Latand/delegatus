import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import type { BoardTask } from "./types";

/** A stored round that waits for a person, as `publishPrototype` writes one. */
export function operatorRound(digit = "a", patch: Partial<PrototypeReviewRound> = {}): PrototypeReviewRound {
  return { id: `pr_${digit.repeat(32)}`, taskId: "task-waiting", project: "project-a", title: "Before work", createdAt: "2026-12-01T10:00:00.000Z",
    publicationKey: `key-${digit}`, inputDigest: `digest-${digit}`, source: { conversationId: "conversation_seat" }, variants: [],
    questions: [{ id: "scope", text: "Did I understand this right?", options: [{ label: "Yes", recommended: true }, { label: "No" }] }],
    operatorOnly: true, ...patch };
}

/** A task held on that round, the way a seat leaves it. */
export function waitingTask(patch: Partial<BoardTask> = {}): BoardTask {
  const round = operatorRound();
  return { id: "task-waiting", project: "project-a", status: "blocked", text: "Calmer export screen", placement: "unplaced", assignments: [],
    hold: { kind: "operator", ref: round.id, note: "answer the two questions", by: "agent", conversationId: "conversation_seat", since: "2026-12-01T10:00:00.000Z" },
    createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", prototypeReviews: [round], ...patch };
}
