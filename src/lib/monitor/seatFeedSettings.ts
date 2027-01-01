import { changedFieldEdits, fieldHash, readFieldEdits } from "@/lib/tasks/fieldEdits";
import type { SeatTickSettings, SeatTickSettingsActor } from "./seatTickSettings";

export function settingFields(row: SeatTickSettings) {
  return { enabled: row.enabled, wakeIntervalMinutes: row.wakeIntervalMinutes, until: row.until,
    monitorPrompt: row.monitorPrompt ? fieldHash(row.monitorPrompt) : null };
}

export function recordSettingEdits(previous: SeatTickSettings, next: SeatTickSettings, actor: SeatTickSettingsActor, at: string) {
  const author = actor.kind === "gateway" ? "operator" : actor.kind === "unidentified" ? "unknown" : "agent";
  const conversationId = actor.via?.deputy ?? actor.conversationId;
  const edits = changedFieldEdits(settingFields(previous), settingFields(next), previous.fieldEdits, {
    by: author, at, ...(conversationId ? { conversationId } : {}),
    ...(actor.kind === "manager" && !actor.via && actor.seatEpoch !== null ? { seatEpoch: actor.seatEpoch } : {}),
  });
  return edits ? { ...next, fieldEdits: edits } : next;
}

export function readSettingEdits(raw: unknown) {
  return readFieldEdits(raw, ["enabled", "wakeIntervalMinutes", "until", "monitorPrompt"]);
}

export function recordScheduleExpiry(previous: SeatTickSettings, next: SeatTickSettings, at: string) {
  const edits = changedFieldEdits(settingFields(previous), settingFields(next), previous.fieldEdits, { by: "system", at });
  return edits ? { ...next, fieldEdits: edits } : next;
}
