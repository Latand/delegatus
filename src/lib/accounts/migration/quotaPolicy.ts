import { providerThrottleAdmission } from "@/lib/limitsThrottle";
import { claudeSpawnTier } from "@/lib/agent/models";
import { LIMITS_RATE_LIMITED_REASON, modelTierWindows, tierWindowKey, type EngineLimits, type LimitWindow, type LimitsProvenance, type QuotaWindowKey } from "@/lib/types";

import type { AutoBalancePolicy, DurableQuotaObservation, MigrationEvidence, MigrationEngine } from "./contracts";

export const AUTO_BALANCE_THRESHOLD = 25;
export const AUTO_BALANCE_COOLDOWN_MS = 15 * 60 * 1000;
export const AUTO_BALANCE_RETURN_WINDOW_MS = 60 * 60 * 1000;
export const AUTO_BALANCE_RETURN_ERC = 35;
export const AUTO_BALANCE_SAMPLE_GAP_MS = 60 * 1000;
export const AUTO_BALANCE_FRESH_MS = 5 * 60 * 1000;

export const MAX_RATE_LIMIT_BACKOFF_MS = 15 * 60_000;
export const QUOTA_RETRY_MS = 3 * 60_000;
export const RECENT_LAUNCH_MS = 10 * 60_000;

export function quotaPollMinutes(limits: EngineLimits | null, busy: boolean): 3 | 10 | 30 {
  if ((limits?.session?.usedPercent ?? 0) >= 90 || (limits?.weekly?.usedPercent ?? 0) >= 90) return 3;
  return busy ? 10 : 30;
}

/** One poll tick of grace for dispatch, jitter and probe completion. Only a
 * scheduled live reading can establish a different horizon from the legacy one. */
export function quotaFreshMs(provenance?: LimitsProvenance): number {
  const minutes = provenance?.source === "live" ? provenance.pollMinutes : undefined;
  if (minutes !== 3 && minutes !== 10 && minutes !== 30) return AUTO_BALANCE_FRESH_MS;
  const wait = provenance?.reason === LIMITS_RATE_LIMITED_REASON
    ? Date.parse(provenance.retryAt ?? "") - Date.parse(provenance.throttleAt ?? "") : 0;
  // Bound evidence even when the provider postpones its next read for longer.
  const retry = Number.isFinite(wait) ? Math.min(MAX_RATE_LIMIT_BACKOFF_MS, Math.max(QUOTA_RETRY_MS, wait)) : QUOTA_RETRY_MS;
  return (minutes + 1) * 60_000 + retry;
}

/** The first miss describes only the failed attempt. A second miss
 * ends eligibility immediately, even during the dispatch grace minute. */
export function failedQuotaReading(previous: DurableQuotaObservation, now: number, reason: string,
  attempt?: LimitsProvenance): DurableQuotaObservation {
  const prior = previous.provenance;
  if (attempt?.throttleAt && prior.throttleAt === attempt.throttleAt && prior.reason === reason) return previous;
  const stale = prior.source === "live" && (previous.failedPollAt != null && previous.failedPollAt < now
    || now - Date.parse(previous.observedAt) > quotaFreshMs(prior));
  const wait = providerThrottleAdmission(prior, now);
  const retryAt = wait && !(Date.parse(attempt?.retryAt ?? "") > Date.parse(wait.retryAt))
    ? wait.retryAt : attempt?.retryAt;
  return { ...previous, failedPollAt: now, provenance: {
    ...prior, reason, retryAt: retryAt ?? null,
    providerRetryAt: attempt?.providerRetryAt ?? wait?.retryAt ?? null,
    throttleAt: retryAt ? attempt?.throttleAt ?? new Date(now).toISOString() : null,
    ...(stale ? { source: "cache" as const, staleSince: previous.observedAt } : {}),
  } };
}

/** Engines with durable quota observations. Migration remains two-engine. */
export type QuotaEngine = "claude" | "codex" | "copilot" | "antigravity";

/** Usage-limit reset credits an account holds (issue #1373), as the Codex
    app-server reports them beside the rate limits. `expiresAt` is the soonest
    expiry among the available credits, Unix seconds, or null when none expires. */
export interface QuotaResetCredits {
  availableCount: number;
  expiresAt: number | null;
}

export interface QuotaObservation {
  engine: QuotaEngine;
  accountId: string;
  /** Null when this reading carries no confirmed authentication check. */
  authenticated: boolean | null;
  limits: EngineLimits | null;
  /** Source of the paid balance when a probe reconciled multiple readings. */
  creditsSource?: "live" | "transcript";
  provenance: LimitsProvenance;
  observedAt: number;
  authCheckedAt?: number;
  envelope?: "headerless" | "jsonrpc-2.0" | null;
  /** Codex only; null when the probe carried no reset-credit summary. */
  resetCredits?: QuotaResetCredits | null;
  /** Codex only: the provider's `rateLimitReachedType` said the account is out,
      which it can say while every window still has room (a workspace member's
      limit, spent credits). The windows keep the percentages it read. Absent
      when the reading did not say either way. */
  limitReached?: boolean;
  /** Unix-second watermark of the newest actual quota exhaustion event ever
      recorded for this account (Antigravity). */
  lastQuotaEventAt?: number;
}

/** Legacy live results and the completed probe's sign-out code establish auth. */
export function codexSignOutConfirmed(observation: DurableQuotaObservation): boolean {
  return observation.authenticated === false && (observation.confirmedSignOut
    ?? (observation.provenance.source === "live" || observation.provenance.reason === "unsupported-account-type"));
}

export interface EffectiveRemaining {
  percent: number;
  window: QuotaWindowKey;
}

export interface EffectiveRemainingOptions {
  /** The model the next spawn would use. A model-tier weekly (issues #1358,
      #1796) gates the minimum only when that model draws on it; an unstated
      model resolves to the launch default. */
  model?: string | null;
}

/** The windows that gate the account's next spawn: the session and general
    weekly always, plus the model's OWN tier weekly when the provider reports a
    bucket for it (issues #1796, #1431). A model whose tier is unreported is
    gated by the general week alone — the tightest window of some other tier is
    not evidence about this spawn, and treating it as one refused Sonnet and
    Haiku launches the provider would have accepted. */
export function gatingWindows(
  engine: QuotaEngine,
  limits: EngineLimits | null | undefined,
  model?: string | null,
): { window: QuotaWindowKey; value: LimitWindow | null | undefined }[] {
  const windows: { window: QuotaWindowKey; value: LimitWindow | null | undefined }[] = [
    { window: "session", value: limits?.session },
    { window: "weekly", value: limits?.weekly },
  ];
  if (engine !== "claude") return windows;
  const tier = claudeSpawnTier(model);
  const reported = modelTierWindows(limits).find((window) => window.tier === tier);
  return reported ? [...windows, { window: tierWindowKey(reported.tier), value: reported }] : windows;
}

export function quotaWindowTime(window: LimitWindow, observedAt: number): number {
  return window.observedAt == null ? observedAt : Math.round(window.observedAt * 1_000);
}

/** Whether a window's reading no longer describes it: the reading is past its
    freshness horizon, or its named reset passed since it was taken. A reading taken
    after that reset is current, whatever reset it still names. */
export function quotaWindowExpired(window: LimitWindow | null | undefined, now: number, observedAt: number, freshMs = AUTO_BALANCE_FRESH_MS): boolean {
  if (!window) return false;
  const readAt = quotaWindowTime(window, observedAt);
  // An omitted window retained from another reading has no new cadence.
  return now - readAt > (readAt === observedAt ? freshMs : Math.min(freshMs, AUTO_BALANCE_FRESH_MS))
    || (window.resetsAt != null && window.resetsAt * 1_000 <= now && readAt <= window.resetsAt * 1_000);
}

/** A retained Codex window keeps its age and source even after another window updates. */
export function codexWindowsAreLive(limits: EngineLimits | null, observedAt: number, now: number, freshMs = AUTO_BALANCE_FRESH_MS): boolean {
  return [limits?.session, limits?.weekly].every(window => {
    if (!window) return true;
    const at = quotaWindowTime(window, observedAt);
    const age = now - at;
    return (window.source ?? "live") === "live" && age >= 0 && age <= (at === observedAt ? freshMs : Math.min(freshMs, AUTO_BALANCE_FRESH_MS));
  });
}

export function effectiveRemaining(observation: QuotaObservation, now = Date.now(), options: EffectiveRemainingOptions = {}): EffectiveRemaining | null {
  if (!Number.isFinite(now) || !Number.isFinite(observation.observedAt) ||
    (observation.authCheckedAt !== undefined && !Number.isFinite(observation.authCheckedAt))) return null;
  const freshMs = quotaFreshMs(observation.provenance);
  const age = now - observation.observedAt;
  const authAge = now - (observation.authCheckedAt ?? observation.observedAt);
  if (!observation.authenticated || observation.provenance.source !== "live" || age < 0 || authAge < 0 || age > freshMs || authAge > freshMs) return null;
  // A provider that says the limit is reached leaves no headroom, whatever the windows show or whether it sent any.
  const reached = observation.limitReached === true;
  if (!observation.limits) return reached ? { window: "session", percent: 0 } : null;
  if (!reached && observation.engine === "codex" && !codexWindowsAreLive(observation.limits, observation.observedAt, now, freshMs)) return null;
  const reportedWindows = gatingWindows(observation.engine, observation.limits, options.model)
    .filter((entry): entry is { window: QuotaWindowKey; value: LimitWindow } => entry.value !== null && entry.value !== undefined);
  if (reportedWindows.some(({ value }) => !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100 ||
    (value.resetsAt !== null && (!Number.isSafeInteger(value.resetsAt) || value.resetsAt < 0)))) return reached ? { window: "session", percent: 0 } : null;
  if ((observation.engine === "codex" || observation.engine === "claude")
    && reportedWindows.some(({ value }) => quotaWindowExpired(value, now, observation.observedAt, freshMs))) return reached ? { window: "session", percent: 0 } : null;
  const windows = reportedWindows;
  if (!windows.length) return reached ? { window: "session", percent: 0 } : null;
  return windows.map(({ window, value }) => ({ window, percent: reached ? 0 : 100 - value.usedPercent }))
    .sort((a, b) => a.percent - b.percent || a.window.localeCompare(b.window))[0] ?? null;
}

export interface BalanceDecision { targetId: string; evidence: MigrationEvidence; }

export function chooseAutoBalance(
  engine: MigrationEngine,
  activeId: string,
  observations: QuotaObservation[],
  policy: AutoBalancePolicy,
  now = Date.now(),
  options: EffectiveRemainingOptions = {},
): BalanceDecision | null {
  if (!policy.enabled || (policy.cooldownUntil && Date.parse(policy.cooldownUntil) > now)) return null;
  const active = observations.find((item) => item.engine === engine && item.accountId === activeId);
  const activeRemaining = active && effectiveRemaining(active, now, options);
  if (!active || !activeRemaining || activeRemaining.percent >= AUTO_BALANCE_THRESHOLD) return null;
  const candidates = observations.flatMap((item) => {
    if (item.engine !== engine || item.accountId === activeId) return [];
    const remaining = effectiveRemaining(item, now, options);
    const departedAt = policy.departed[item.accountId] ? Date.parse(policy.departed[item.accountId]) : 0;
    const returnBlocked = departedAt > 0 && now - departedAt < AUTO_BALANCE_RETURN_WINDOW_MS && (remaining?.percent ?? 0) <= AUTO_BALANCE_RETURN_ERC;
    return remaining && remaining.percent > AUTO_BALANCE_THRESHOLD && !returnBlocked ? [{ item, remaining }] : [];
  }).sort((a, b) => b.remaining.percent - a.remaining.percent || a.item.accountId.localeCompare(b.item.accountId));
  const winner = candidates[0];
  if (!winner) return null;
  return { targetId: winner.item.accountId, evidence: { sourceId: activeId, sourcePercent: activeRemaining.percent, sourceWindow: activeRemaining.window, targetId: winner.item.accountId, targetPercent: winner.remaining.percent, targetWindow: winner.remaining.window, observedAt: new Date(now).toISOString() } };
}
