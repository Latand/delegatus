import { redactMonitorText } from "./redact";
import type { AutoRotationAttempt, SeatAutoRotationState } from "./seatAutoRotation";

function normalizeAttempt(a: AutoRotationAttempt | undefined): AutoRotationAttempt | undefined {
  // Context rotations always carry both figures; compaction and age rotations may lack them.
  const figures = a && (a.reason === "compaction" || a.reason === "age"
    ? (a.tokens === null || (Number.isFinite(a.tokens) && a.tokens! >= 0)) && (a.windowTokens === null || (Number.isFinite(a.windowTokens) && a.windowTokens! > 0))
    : (a.reason === undefined || a.reason === "context") && Number.isFinite(a.tokens) && a.tokens! >= 0 && Number.isFinite(a.windowTokens) && a.windowTokens! > 0);
  return a && figures && typeof a.id === "string" && a.id.length <= 600 && typeof a.conversationId === "string"
    && Number.isSafeInteger(a.seatEpoch) && typeof a.startedAt === "string" && Number.isFinite(Date.parse(a.startedAt))
    && Number.isInteger(a.thresholdPercent) && a.thresholdPercent >= 50 && a.thresholdPercent <= 90
    && ["pending", "rotated", "failed", "superseded"].includes(a.state)
    ? { id: a.id, seatEpoch: a.seatEpoch, conversationId: a.conversationId, startedAt: a.startedAt,
      ...(typeof a.cooldownAt === "string" && Number.isFinite(Date.parse(a.cooldownAt)) ? { cooldownAt: a.cooldownAt } : {}),
      tokens: a.tokens ?? null, windowTokens: a.windowTokens ?? null, thresholdPercent: a.thresholdPercent,
      ...(a.reason ? { reason: a.reason } : {}),
      ...(a.reason === "age" && Number.isInteger(a.maxAgeHours) && a.maxAgeHours! > 0 ? { maxAgeHours: a.maxAgeHours } : {}),
      state: a.state,
      ...(typeof a.successorConversationId === "string" ? { successorConversationId: a.successorConversationId } : {}),
      ...(typeof a.error === "string" ? { error: redactMonitorText(a.error).slice(0, 500) } : {}),
      told: { report: a.told?.report === true, card: a.told?.card === true,
        ...(a.told?.boardRefused === true ? { boardRefused: true } : {}),
        ...(a.told?.reportRefused === true ? { reportRefused: true } : {}),
        ...(a.told?.opened === true ? { opened: true } : {}) } } : undefined;
}

/** Old rows have no field. Refuse malformed attempts rather than invent a clock. */
export function normalizeSeatAutoRotation(value: unknown): SeatAutoRotationState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Partial<SeatAutoRotationState>;
  const epochTime = (v: SeatAutoRotationState["overSince"]) => v && Number.isSafeInteger(v.seatEpoch)
    && typeof v.at === "string" && Number.isFinite(Date.parse(v.at)) ? { seatEpoch: v.seatEpoch, at: v.at } : undefined;
  const lastAttempt = normalizeAttempt(raw.lastAttempt);
  const pendingNotices = Array.isArray(raw.pendingNotices) ? raw.pendingNotices.map(normalizeAttempt)
    .filter((a): a is AutoRotationAttempt => a?.state === "rotated" || a?.state === "failed") : [];
  const f = raw.failureTold;
  const c = raw.compactionPoint;
  return { overSince: epochTime(raw.overSince), nudged: epochTime(raw.nudged), lastAttempt,
    ...(pendingNotices.length ? { pendingNotices } : {}),
    ...(raw.noticeRefusal ? { noticeRefusal: {
      ...(typeof raw.noticeRefusal.board === "string" ? { board: raw.noticeRefusal.board } : {}),
      ...(typeof raw.noticeRefusal.report === "string" ? { report: raw.noticeRefusal.report } : {}),
    } } : {}),
    ...(typeof raw.wakeRefusal === "string" ? { wakeRefusal: raw.wakeRefusal } : {}),
    ...(c && (c.model === null || typeof c.model === "string") && Number.isFinite(c.tokens) && c.tokens > 0
      && typeof c.at === "string" && Number.isFinite(Date.parse(c.at)) ? { compactionPoint: { model: c.model, tokens: c.tokens, at: c.at } } : {}),
    ...(f && Number.isSafeInteger(f.seatEpoch) && typeof f.id === "string" && typeof f.resolved === "boolean"
      ? { failureTold: { seatEpoch: f.seatEpoch, id: f.id, resolved: f.resolved } } : {}) };
}
