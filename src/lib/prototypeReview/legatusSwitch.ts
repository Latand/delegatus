import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";

/*
 * The one place the answer timer asks whether Legatus may decide on this
 * installation (operator decision of 2026-12-01: one installation switch,
 * off by default, no per-project switch whose absence means on).
 *
 * The switch is written by the installation settings lane as
 * `operator-settings.json` → `legatus: { enabled, changedAt, changedBy }`.
 * Until that lane is on main nothing here can turn it on, so every timer stays
 * off. When it lands, `legatusTimerSwitchOn` becomes `legatusDecisionsEnabled()`
 * and `withLegatusTimerSwitch` becomes `withLegatusDecisionSetting(commit)`
 * from `@/lib/operator/settings`; nothing else changes.
 */

/** True only for an explicit `enabled: true`. Absent, unreadable or any other value is off. */
export function legatusTimerSwitchOn(): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath("operator-settings.json"), "utf8")) as { schemaVersion?: unknown; legatus?: { enabled?: unknown } } | null;
    return parsed?.schemaVersion === 1 && parsed.legatus?.enabled === true;
  } catch { return false; }
}

/** The final switch check and the write it admits, serialized with switch writes once the setting lands. */
export function withLegatusTimerSwitch<T>(commit: () => T): T {
  return commit();
}

/** The current Legatus seat of this installation, or null. */
export function localLegatusSeat(): { conversationId: string; project: string; seatEpoch: number } | null {
  const project = localLegatusProject();
  const seat = project ? orchestratorSeatFor(project).active : null;
  return project && seat?.conversationId ? { conversationId: seat.conversationId, project, seatEpoch: seat.seatEpoch } : null;
}
