import { AGENT_IDLE_AFTER_MS } from "@/lib/lifecycle/agentActivity";
import { latestOperationalStageAttempt } from "@/lib/pipelines/attemptSelection";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

/** Recovery evidence for this event only. An old tool can finish after a
 * kill, even with an error. Its result alone says nothing about the caller. */
export function memoryProgress(file: FileEntry, now: number, pipeline: (id: string) => Pipeline | null | undefined) {
  const event = Date.parse(file.memoryKill?.at ?? "");
  const nowMs = now * 1000;
  if (!Number.isFinite(event) || event > nowMs || file.migratedTo || file.supersededBy) return null;
  if (file.proc !== "running" || file.activity !== "live"
    || file.authoritativeTurn?.state === "terminal" || file.authoritativeTurn?.state === "idle") return null;
  const member = file.durableLineage?.memberships.findLast(row => row.kind === "pipeline");
  if (member) {
    const lane = pipeline(member.containerId);
    if (!member.stageId || lane?.state !== "running" || lane.cursor?.stageId !== member.stageId) return null;
    const attempt = latestOperationalStageAttempt(lane, member.stageId);
    if (attempt?.state !== "running") return null;
    // Native launches encode the attempt twice. Adoption uses a digest
    // and older memberships can omit both numbers.
    const prefix = member.stageId + ":";
    const slotNumber = member.slot?.startsWith(prefix) ? member.slot.slice(prefix.length) : "";
    if ((member.round != null && member.round !== attempt.n)
      || (/^\d+$/.test(slotNumber) && Number(slotNumber) !== attempt.n)) return null;
    if (attempt.completedAt || attempt.error || attempt.verdict || attempt.report
      || !(Date.parse(attempt.startedAt ?? "") <= event)
      || !file.conversationId || attempt.conversationId !== file.conversationId
      || attempt.agentPathRedirected || attempt.agentPath !== file.path) return null;
  }
  const turn = file.lastTurn;
  if (turn && (turn.endedAt !== null || turn.startedAt > nowMs)) return null;
  if (turn && turn.startedAt > event && nowMs - turn.startedAt < AGENT_IDLE_AFTER_MS) return "turn";
  // An exit may promote the original event after a call but keep its
  // timestamp. Only a new turn can establish recovery from a fatal event.
  if (file.memoryKill?.fatal) return null;
  // A long turn can outgrow the tail. A matching current attempt still
  // bounds the work, even when the initiating prompt has scrolled out.
  if (!member && file.agentActivity?.turnBoundaryVerified === false) return null;
  const work = Math.max(file.lastAssistantMessageAt ?? 0, file.agentActivity?.lastToolCallAt ?? 0);
  return work > event && work <= nowMs && nowMs - work < AGENT_IDLE_AFTER_MS ? "work" : null;
}

/** An explicit Undo keeps the same wait visible until the seat handles it. */
export function memoryAskSettled(file: FileEntry, reasonId: string, now: number, pipelines: readonly Pipeline[]): boolean {
  const mark = file.attentionDismissal;
  if (mark?.restoredAt && (mark.reasonId === reasonId || Date.parse(file.memoryKill?.at ?? "") <= Date.parse(mark.restoredAt))) return false;
  return !!memoryProgress(file, now, id => pipelines.find(lane => lane.id === id));
}
