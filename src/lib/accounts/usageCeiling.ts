import { liveFreshObservation } from "./accountProjection";
import type { DurableQuotaObservation } from "./migration/contracts";
import { gatingWindows } from "./migration/quotaPolicy";
import { bindingKey, type AccountProjectBinding, type BindingEngine } from "./projectBindings";
import { DEFAULT_USAGE_CEILING, validUsageCeiling } from "./usageCeilingValue";
import type { QuotaWindowKey } from "@/lib/types";

export { DEFAULT_USAGE_CEILING, validUsageCeiling };

/**
 * Per-project weekly usage ceilings.
 *
 * The ceiling governs the weekly windows only: the general week, plus on
 * Claude the weekly of the model being launched. The 5-hour session has no
 * ceiling and keeps its 100 % rule. A ceiling only orders and filters what the
 * machine picks by itself. It never refuses a launch (when every allowed
 * account is over, selection ignores ceilings and takes the least used one),
 * never touches a named choice and never moves running work.
 */

/** The project's ceiling for one account: the row's value, else the default. */
export function effectiveCeiling(
  bindings: readonly AccountProjectBinding[],
  project: string | null | undefined,
  engine: BindingEngine | "copilot" | "antigravity",
  accountId: string,
): number {
  const key = typeof project === "string" && project.trim() ? bindingKey(project) : "";
  if (!key || (engine !== "claude" && engine !== "codex")) return DEFAULT_USAGE_CEILING;
  const stored = bindings
    .filter((binding) => binding.engine === engine && binding.project === key && binding.accountId === accountId
      && validUsageCeiling(binding.ceiling))
    .map((binding) => binding.ceiling!);
  return stored.length ? Math.min(...stored) : DEFAULT_USAGE_CEILING;
}

export interface CeilingBreach {
  window: QuotaWindowKey;
  usedPercent: number;
  ceiling: number;
  /** Unix seconds, or null when the reading names no reset. */
  resetsAt: number | null;
}

/**
 * Whether the account's latest signed-in reading puts it over `ceiling`.
 *
 * Within a window usage only rises until its `resetsAt`, so a reading at or
 * over the ceiling stays a lower bound until that reset, however old the
 * reading is. A reading with no reset, or one already passed, proves nothing
 * once it is old: it counts only while it is fresh and live. A ceiling of 100
 * never breaches, since 100 % is exhaustion and the capacity rules own it.
 */
export function ceilingBreach(
  observation: DurableQuotaObservation | undefined,
  ceiling: number,
  now: number,
  model?: string | null,
): CeilingBreach | null {
  if (!observation || !observation.authenticated || ceiling >= 100) return null;
  const nowSeconds = Math.floor(now / 1_000);
  const fresh = liveFreshObservation(observation, now);
  let worst: CeilingBreach | null = null;
  for (const { window, value } of gatingWindows(observation.engine, observation.limits, model)) {
    if (window === "session" || !value || !Number.isFinite(value.usedPercent) || value.usedPercent < ceiling) continue;
    const resetsAt = Number.isSafeInteger(value.resetsAt) && value.resetsAt! > 0 ? value.resetsAt! : null;
    const future = resetsAt !== null && resetsAt > nowSeconds;
    if (!future && !fresh) continue;
    if (!worst || value.usedPercent > worst.usedPercent) {
      worst = { window, usedPercent: value.usedPercent, ceiling, resetsAt };
    }
  }
  return worst;
}
