import { redactMonitorText } from "./redact";
import type { SeatAutoRotationState } from "./seatAutoRotation";

/** Old rows have no field. Refuse malformed attempts rather than invent a clock. */
export function normalizeSeatAutoRotation(value: unknown): SeatAutoRotationState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Partial<SeatAutoRotationState>;
  const epochTime = (v: SeatAutoRotationState["overSince"]) => v && Number.isSafeInteger(v.seatEpoch)
    && typeof v.at === "string" && Number.isFinite(Date.parse(v.at)) ? { seatEpoch: v.seatEpoch, at: v.at } : undefined;
  const a = raw.lastAttempt;
  // Context rotations always carry both figures; compaction and age rotations may lack them.
  const figures = a && (a.reason === "compaction" || a.reason === "age"
    ? (a.tokens === null || (Number.isFinite(a.tokens) && a.tokens! >= 0)) && (a.windowTokens === null || (Number.isFinite(a.windowTokens) && a.windowTokens! > 0))
    : (a.reason === undefined || a.reason === "context") && Number.isFinite(a.tokens) && a.tokens! >= 0 && Number.isFinite(a.windowTokens) && a.windowTokens! > 0);
  const lastAttempt = a && figures && typeof a.id === "string" && a.id.length <= 600 && typeof a.conversationId === "string"
    && Number.isSafeInteger(a.seatEpoch) && typeof a.startedAt === "string" && Number.isFinite(Date.parse(a.startedAt))
    && Number.isInteger(a.thresholdPercent) && a.thresholdPercent >= 50 && a.thresholdPercent <= 90
    && ["pending", "rotated", "failed", "superseded"].includes(a.state)
    ? { id: a.id, seatEpoch: a.seatEpoch, conversationId: a.conversationId, startedAt: a.startedAt,
      ...(typeof a.cooldownAt === "string" && Number.isFinite(Date.parse(a.cooldownAt)) ? { cooldownAt: a.cooldownAt } : {}),
      tokens: a.tokens ?? null, windowTokens: a.windowTokens ?? null, thresholdPercent: a.thresholdPercent,
      ...(a.reason ? { reason: a.reason } : {}),
      ...(a.reason === "age" && Number.isInteger(a.maxAgeHours) && a.maxAgeHours! > 0 ? { maxAgeHours: a.maxAgeHours } : {}),
      ...(a.lowered && Number.isFinite(a.lowered.triggerTokens) && a.lowered.triggerTokens >= 0 && Number.isFinite(a.lowered.compactAtTokens) && a.lowered.compactAtTokens > 0
        ? { lowered: { triggerTokens: a.lowered.triggerTokens, compactAtTokens: a.lowered.compactAtTokens } } : {}),
      state: a.state,
      ...(typeof a.successorConversationId === "string" ? { successorConversationId: a.successorConversationId } : {}),
      ...(typeof a.error === "string" ? { error: redactMonitorText(a.error).slice(0, 500) } : {}),
      told: { report: a.told?.report === true, card: a.told?.card === true } } : undefined;
  const f = raw.failureTold;
  const c = raw.compactionPoint;
  return { overSince: epochTime(raw.overSince), nudged: epochTime(raw.nudged), lastAttempt,
    ...(c && (c.model === null || typeof c.model === "string") && Number.isFinite(c.tokens) && c.tokens > 0
      && typeof c.at === "string" && Number.isFinite(Date.parse(c.at)) ? { compactionPoint: { model: c.model, tokens: c.tokens, at: c.at } } : {}),
    ...(f && Number.isSafeInteger(f.seatEpoch) && typeof f.id === "string" && typeof f.resolved === "boolean"
      ? { failureTold: { seatEpoch: f.seatEpoch, id: f.id, resolved: f.resolved } } : {}) };
}
