import { modelTierWindows } from "@/lib/types";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { quotaFreshMs, codexSignOutConfirmed, codexWindowsAreLive, effectiveRemaining, quotaWindowExpired } from "@/lib/accounts/migration/quotaPolicy";

/**
 * The per-account block `GET /api/accounts` sends for one durable quota
 * observation: auth state, the quota windows, and (issue #1373) the reset
 * credits the account held when it was last read. The per-account re-read
 * (#1418) and the reset-credit redemption (#1373) answer with the same block,
 * so the panel merges one card from any of the three without a second parse.
 */

export function currentObservation(observation: DurableQuotaObservation | undefined, now: number): boolean {
  if (!observation) return false;
  const observedAge = now - Date.parse(observation.observedAt);
  const authAge = now - Date.parse(observation.authCheckedAt ?? "");
  return Number.isFinite(observedAge) && Number.isFinite(authAge)
    && observedAge >= 0 && authAge >= 0
    && observedAge <= quotaFreshMs(observation.provenance) && authAge <= quotaFreshMs(observation.provenance);
}

export function currentLiveObservation(observation: DurableQuotaObservation | undefined, now: number): boolean {
  return (observation?.provenance.source === "live"
    || ((observation?.engine === "copilot" || observation?.engine === "antigravity") && observation.provenance.source === "transcript"))
    && currentObservation(observation, now)
    && (observation.engine !== "codex" || codexWindowsAreLive(observation.limits, Date.parse(observation.observedAt), now, quotaFreshMs(observation.provenance)));
}

export function liveFreshObservation(observation: DurableQuotaObservation | undefined, now: number): boolean {
  return observation?.authenticated === true && currentLiveObservation(observation, now);
}

export function freshQuotaObservation(observation: DurableQuotaObservation | undefined, now: number): boolean {
  if (!observation || !liveFreshObservation(observation, now)) return false;
  const { limits } = observation;
  return ![limits?.session, limits?.weekly, ...modelTierWindows(limits)]
    .some(window => quotaWindowExpired(window, now, Date.parse(observation.observedAt), quotaFreshMs(observation.provenance)));
}

export type AccountAuthState = "authenticated" | "signed_out" | "unknown" | "error";

export interface AccountObservationProjection {
  paidCredits?: { balance: string | null; checkedAt: string | null };
  auth: { state: AccountAuthState; method: null; email: null; plan: string | null; checkedAt: string | null };
  limits: {
    freshMs?: number;
    state: "fresh" | "stale" | "unavailable";
    session: NonNullable<DurableQuotaObservation["limits"]>["session"];
    weekly: NonNullable<DurableQuotaObservation["limits"]>["weekly"];
    /** Every model-tier weekly the account reports (#1358, #1796). */
    tiers: NonNullable<NonNullable<DurableQuotaObservation["limits"]>["tiers"]>;
    checkedAt: string | null;
  };
  /** Usage-limit reset credits at the last read (#1373); null until a read
      that carried the summary has happened. */
  resetCredits: { availableCount: number; expiresAt: number | null } | null;
  effective: { percent: number; window: string; freshness: "fresh" | "stale" } | null;
}

export function accountProjection(observation: DurableQuotaObservation | undefined, authPresent: boolean, now: number): AccountObservationProjection {
  const eligible = liveFreshObservation(observation, now);
  const limitsFresh = freshQuotaObservation(observation, now);
  const authCurrent = currentObservation(observation, now);
  const reauthenticationRequired = authCurrent && observation?.provenance.reason === "oauth-reauthentication-required";
  let authState: AccountAuthState = "unknown";
  if (observation?.engine === "codex") {
    const authAge = now - Date.parse(observation.authCheckedAt ?? "");
    if (!authPresent) authState = "signed_out";
    else if (authAge >= 0 && authAge <= quotaFreshMs(observation.provenance) && observation.authenticated !== null) {
      if (observation.authenticated) authState = "authenticated";
      else if (codexSignOutConfirmed(observation)) authState = "signed_out";
      else if (authCurrent) authState = "error";
    }
  } else if (eligible) authState = "authenticated";
  else if (!authPresent || reauthenticationRequired) authState = "signed_out";
  else if (authCurrent && observation?.authenticated === false) {
    authState = observation.provenance.source === "live" ? "signed_out" : "error";
  }
  const effective = observation ? effectiveRemaining({
    engine: observation.engine,
    accountId: observation.accountId,
    authenticated: observation.authenticated,
    limitReached: observation.limitReached,
    limits: observation.limits,
    provenance: observation.provenance,
    observedAt: Date.parse(observation.observedAt),
    authCheckedAt: Date.parse(observation.authCheckedAt ?? ""),
  }, now) : null;
  const creditTime = observation?.limits?.credits?.observedAt;
  return {
    ...(observation?.engine === "codex" ? { paidCredits: {
      balance: observation.limits?.credits?.balance ?? null,
      checkedAt: typeof creditTime === "number" && Number.isFinite(creditTime) && creditTime >= 0 && creditTime < 8.64e12
        ? new Date(creditTime * 1000).toISOString() : null,
    } } : {}),
    auth: {
      state: authState,
      method: null,
      email: null,
      plan: observation?.limits?.plan ?? null,
      checkedAt: observation?.authCheckedAt ?? null,
    },
    limits: {
      ...(observation?.provenance.pollMinutes ? { freshMs: quotaFreshMs(observation.provenance) } : {}),
      state: limitsFresh ? "fresh" : observation?.limits ? "stale" : "unavailable",
      session: observation?.limits?.session ?? null,
      weekly: observation?.limits?.weekly ?? null,
      tiers: modelTierWindows(observation?.limits),
      checkedAt: observation?.observedAt ?? null,
    },
    resetCredits: observation?.resetCredits ?? null,
    // No client parses this block any more — every capacity chip is reconciled
    // from the window rows above. Dropping it from the wire is a route change
    // this lane is scoped away from (issue #1018 follow-up).
    effective: effective ? { ...effective, freshness: limitsFresh ? "fresh" : "stale" } : null,
  };
}
