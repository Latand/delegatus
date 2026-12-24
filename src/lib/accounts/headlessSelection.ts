import { AUTO_BALANCE_FRESH_MS, AUTO_BALANCE_THRESHOLD, codexSignOutConfirmed, codexWindowsAreLive, gatingWindows, quotaWindowTime } from "./migration/quotaPolicy";
import type { DurableQuotaObservation } from "./migration/contracts";
import type { LimitWindow } from "@/lib/types";
import { accountHasSpendableCredits, accountCreditGuardBlock } from "./creditPolicy";
import { currentObservation, liveFreshObservation } from "./accountProjection";

const FRESH_QUOTA_MS = AUTO_BALANCE_FRESH_MS;
export const SEAT_QUOTA_ROTATION_PERCENT = 95;
export type AccountCapacityRanking = "seat" | "seat-recovery";

export type HeadlessAccountSelection =
  | { kind: "available"; accountId: string }
  | { kind: "exhausted"; resetsAt: number | null }
  | { kind: "unavailable" };

type SelectableAccount = { id: string; authPresent: boolean };

/** The weekly ceiling an account answers to, when the caller enforces one. */
export type CeilingOf = (accountId: string) => number;

type Capacity =
  /** `room` is the headroom under the weekly ceiling (and under 100 on the
      session); it equals `remaining` when no ceiling is enforced. */
  | { kind: "available"; remaining: number; room: number; resetsAt: number | null }
  /** `passedResetsAt`: every exhausted window named a reset and the latest
      has already passed, though the reading is still fresh. */
  | { kind: "exhausted"; resetsAt: number | null; passedResetsAt?: number; observedAt?: number }
  | { kind: "unavailable" }
  | { kind: "unknown" };

function validWindow(window: LimitWindow): boolean {
  return Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100
    && validReset(window);
}

function validReset(window: LimitWindow): boolean {
  return window.resetsAt === null || (Number.isSafeInteger(window.resetsAt) && window.resetsAt >= 0 && window.resetsAt <= 8.64e12);
}

/** A successor needs a verified weekly window. The provider leaves the session
 * window out while no session runs, so an absent one is no gap; every window it
 * did report, the model-specific one included, must be live, fresh and valid. */
export function seatQuotaUsedPercent(sample: DurableQuotaObservation | undefined, now: number, model?: string | null): number | null {
  if (!sample?.limits?.weekly || !liveFreshObservation(sample, now)) return null;
  const observedAt = Date.parse(sample.observedAt);
  const windows = gatingWindows(sample.engine, sample.limits, model).flatMap(({ value }) => value ? [value] : []);
  if (!windows.length || windows.some(window => {
    const age = now - quotaWindowTime(window, observedAt);
    return !validWindow(window) || (window.source ?? "live") !== "live" || !(age >= 0 && age <= FRESH_QUOTA_MS);
  })) return null;
  return Math.max(...windows.map(window => window.usedPercent));
}

/** Thresholding the incumbent is an OR across independently timestamped live
 * windows. A partial refresh may leave its companion window stale; that stale
 * value cannot veto a fresh crossing. Target ranking keeps using the stricter
 * all-windows freshness check above. */
export function seatQuotaFreshWindows(sample: DurableQuotaObservation | undefined, now: number, model?: string | null) {
  if (!sample || sample.authenticated !== true || !currentObservation(sample, now)) return [];
  return gatingWindows(sample.engine, sample.limits, model).flatMap(({ window, value }) => {
    if (!value) return [];
    const observedAt = quotaWindowTime(value, Date.parse(sample.observedAt));
    const age = now - observedAt;
    return validWindow(value) && (value.source ?? sample.provenance.source) === "live"
      && age >= 0 && age <= FRESH_QUOTA_MS ? [{ window, observedAt, usedPercent: value.usedPercent }] : [];
  });
}

export function seatQuotaTriggerUsedPercent(sample: DurableQuotaObservation | undefined, now: number, model?: string | null): number | null {
  const fresh = seatQuotaFreshWindows(sample, now, model);
  return fresh.length ? Math.max(...fresh.map(window => window.usedPercent)) : null;
}

function exhaustedCapacity(windows: LimitWindow[], nowSeconds: number): Extract<Capacity, { kind: "exhausted" }> {
  if (!windows.length || windows.some(window => window.resetsAt === null)) return { kind: "exhausted", resetsAt: null };
  const latestReset = Math.max(...windows.map(window => window.resetsAt!));
  return windows.some(window => window.resetsAt! <= nowSeconds)
    ? { kind: "exhausted", resetsAt: null, passedResetsAt: latestReset }
    : { kind: "exhausted", resetsAt: latestReset };
}

function capacity(observation: DurableQuotaObservation | undefined, now: number, model?: string | null,
  paidCredits = false, ranking?: AccountCapacityRanking, ceiling?: number): Capacity {
  if (!observation) return { kind: "unknown" };
  const observedAt = Date.parse(observation.observedAt);
  const authCheckedAt = Date.parse(observation.authCheckedAt ?? "");
  const authAge = now - authCheckedAt;
  const authFresh = authAge >= 0 && authAge <= FRESH_QUOTA_MS;
  const codex = observation.engine === "codex";
  if (codex && authFresh && codexSignOutConfirmed(observation)) return { kind: "unavailable" };
  paidCredits = paidCredits || accountHasSpendableCredits(observation.engine, observation.accountId, observation.limits);
  const guarded = accountCreditGuardBlock(observation.engine, observation.accountId, observation.limits);
  if (guarded && !paidCredits) return { kind: "exhausted", ...guarded };
  const observationFresh = now >= observedAt && now - observedAt <= FRESH_QUOTA_MS;
  const nowSeconds = Math.floor(now / 1_000);
  /* A retained live provider-wide hold survives a newer partial transcript,
     even when that transcript cannot confirm authentication. */
  const reachedAt = Date.parse(observation.limitReachedObservedAt ?? observation.observedAt);
  const reachedSource = observation.limitReachedSource ?? observation.provenance.source;
  const reached = observation.engine === "codex" && observation.limitReached === true
    ? now >= reachedAt && now - reachedAt <= FRESH_QUOTA_MS && reachedSource === "live"
    : observationFresh && observation.provenance.source === "live" && observation.limitReached === true;
  if (codex && reached) return { kind: "exhausted", resetsAt: null };
  if (authFresh && observationFresh && observation.authenticated === false) return { kind: "unavailable" };
  if ((codex || observation.engine === "claude") && (!paidCredits || ranking)) {
    // A terminal window has its own clock. It can hold while auth is unknown
    // or another window's reading is stale.
    const spent = gatingWindows(observation.engine, observation.limits, model).flatMap(({ value }) => {
      if (!value || !Number.isFinite(value.usedPercent) || value.usedPercent < 100) return [];
      const source = value.source ?? observation.provenance.source;
      const age = now - quotaWindowTime(value, observedAt);
      const recent = (source === "live" || source === "transcript") && age >= 0 && age <= FRESH_QUOTA_MS;
      const window = validReset(value) ? value : { ...value, resetsAt: null };
      if (codex) return recent ? [window] : [];
      // A passed reset expires evidence captured before the reset. A fresh
      // provider reading taken after it can still report the window as spent.
      const sampleAt = quotaWindowTime(value, observedAt);
      if (window.resetsAt !== null && window.resetsAt > 0 && window.resetsAt <= nowSeconds
        && sampleAt <= window.resetsAt * 1_000) return [];
      const carried = observation.authenticated === true && age >= 0 && window.resetsAt !== null
        && window.resetsAt > nowSeconds && (source === "live" || source === "cache" || source === "transcript");
      return recent || carried ? [window] : [];
    });
    if (spent.length) return {
      ...exhaustedCapacity(spent, nowSeconds),
      observedAt: Math.max(...spent.map(window => quotaWindowTime(window, observedAt))),
    };
  }
  if (!Number.isFinite(observedAt) || !Number.isFinite(authCheckedAt) || now < observedAt || now < authCheckedAt) {
    return { kind: "unknown" };
  }
  const copilotTranscript = observation.engine === "copilot" && observation.provenance.source === "transcript";
  /* Freshness is decided before auth: an old negative auth probe says unknown,
     preserving the account as a fallback while its next probe is pending. */
  if (!authFresh || (!observationFresh && !copilotTranscript)) return { kind: "unknown" };
  if (observation.authenticated !== true) return { kind: "unknown" };
  if (paidCredits && !ranking) return { kind: "available", remaining: 0, room: 0, resetsAt: null };
  /* The provider's own word that the limit is reached holds without a window
     to read beside it (a workspace member's reading can carry none); it names
     no reset, and holds only while the live reading is fresh. */
  if (!observation.limits) return reached ? { kind: "exhausted", resetsAt: null } : { kind: "unknown" };
  if (codex && !codexWindowsAreLive(observation.limits, observedAt, now)) {
    return reached ? { kind: "exhausted", resetsAt: null } : { kind: "unknown" };
  }
  /* A tier weekly (issues #1358, #1796) gates an unattended spawn like the
     general week does, but only the tier the spawn's own model draws on
     (issue #1431); an unstated model resolves to the launch default. */
  const gated = gatingWindows(observation.engine, observation.limits, model)
    .filter((entry) => entry.value !== null && entry.value !== undefined);
  const windows = gated.map((entry) => entry.value!);
  if (!windows.length || windows.some(window => !validWindow(window))) {
    return reached ? { kind: "exhausted", resetsAt: null } : { kind: "unknown" };
  }
  if (observation.engine === "claude" && !reached && windows.some(window => {
    const age = now - quotaWindowTime(window, observedAt);
    return (window.source ?? observation.provenance.source) !== "live" || !(age >= 0 && age <= FRESH_QUOTA_MS)
      || (window.usedPercent >= 100 && window.resetsAt !== null && window.resetsAt > 0
        && window.resetsAt <= nowSeconds && quotaWindowTime(window, observedAt) <= window.resetsAt * 1_000);
  })) return { kind: "unknown" };
  const remaining = Math.min(...windows.map((window) => 100 - window.usedPercent));
  /* Headroom measured under the weekly ceiling; the session keeps 100. */
  const rooms = gated.map((entry) => (ceiling !== undefined && entry.window !== "session" ? ceiling : 100) - entry.value!.usedPercent);
  const room = Math.min(...rooms);
  const exhaustedWindows = windows.filter((window) => window.usedPercent >= 100);
  /* Copilot writes a new monthly snapshot after model calls. Stale partial
     balances become unknown; a stale 100% window with a future reset remains a
     stop signal until that reset. A missing or passed reset is unknown. */
  const staleCopilotExhaustion = copilotTranscript && !observationFresh && remaining <= 0
    && exhaustedWindows.length > 0
    && exhaustedWindows.every((window) => window.resetsAt !== null && window.resetsAt > nowSeconds)
    && now - authCheckedAt <= FRESH_QUOTA_MS;
  if (!observationFresh && !staleCopilotExhaustion) {
    return { kind: "unknown" };
  }
  /* Ordinary transcript percentages remain unknown except for Copilot. */
  if (observation.provenance.source !== "live"
    && !(copilotTranscript && (observationFresh || staleCopilotExhaustion))
    && !(!codex && observation.provenance.source === "transcript" && observationFresh && remaining <= 0)) return { kind: "unknown" };
  /* The provider's own word that the limit is reached outranks windows that
     still show room; it holds only while the reading is fresh, like they do. */
  if (remaining > 0 && !reached) {
    const binding = windows.filter((_window, index) => rooms[index] === room);
    return { kind: "available", remaining, room, resetsAt: binding.every((window) => window.resetsAt !== null && window.resetsAt > nowSeconds)
      ? Math.max(...binding.map((window) => window.resetsAt!)) : null };
  }
  if (copilotTranscript && exhaustedWindows.some((window) => window.resetsAt === null || window.resetsAt <= nowSeconds)) return { kind: "unknown" };
  return exhaustedCapacity(exhaustedWindows, nowSeconds);
}

/**
 * One account's quota verdict with the reading it rests on. A stage guard
 * hold compares `observedAt` with the reading that confirmed the hold, so an
 * aged copy of that reading never counts as new evidence of capacity. An
 * exhausted reading whose named reset has passed while it is still fresh keeps
 * that reset here, so a hold built from it ends at once.
 */
export function accountQuotaVerdict(observations: DurableQuotaObservation[], accountId: string, now = Date.now(),
  model?: string | null): { capacity: Capacity["kind"]; resetsAt: number | null; observedAt: string | null } {
  const observation = observations.find((item) => item.accountId === accountId);
  const verdict = capacity(observation, now, model);
  return { capacity: verdict.kind, resetsAt: verdict.kind === "exhausted" ? verdict.resetsAt ?? verdict.passedResetsAt ?? null : null,
    observedAt: verdict.kind === "exhausted" && verdict.observedAt !== undefined
      ? new Date(verdict.observedAt).toISOString() : observation?.observedAt ?? null };
}

/**
 * Selects an authenticated account for an unattended spawn. Confirmed fresh
 * headroom wins, then an account whose quota is unknown. Exhaustion is only
 * reported when every authenticated account has a fresh zero-capacity sample,
 * a Claude spent window before its reset, or a paid-credit guard hold.
 *
 * Within each retry tier, accounts above the existing balance threshold (25%
 * remaining in EVERY governing window) spend their soonest binding reset first.
 * The binding window has the least headroom; tied binding windows use their
 * latest reset. If any adequately provisioned candidate lacks a future binding
 * reset, that whole group uses headroom order. This is a total order even with
 * three accounts and partial reset data. Equal resets, or no adequate account,
 * use most headroom, then the routing preference, then account id. No capacity
 * is refused by this ranking; smaller balances remain available fallbacks.
 */
export function selectHeadlessAccount(
  accounts: SelectableAccount[],
  observations: DurableQuotaObservation[],
  preferredId: string | null | undefined,
  excludedIds: string[],
  now = Date.now(),
  /** The model this launch names, so capacity is judged on its own window. */
  model?: string | null,
  /** Project-scoped approval, supplied only by the project account selector. */
  paidCredits?: (accountId: string) => boolean,
  ranking?: AccountCapacityRanking,
  fallbackIds: ReadonlySet<string> = new Set(),
  /** Weekly ceilings: room is measured under them for the 25 % tier, the reset
      order and the headroom ranking. Accounts already over theirs are removed by
      the caller before the pool arrives; omitted leaves every measure at 100. */
  ceilingOf?: CeilingOf,
): HeadlessAccountSelection {
  const byAccount = new Map(observations.map((observation) => [observation.accountId, observation]));
  const excluded = new Set(excludedIds);
  const candidates = accounts
    .filter((account) => account.authPresent)
    .map((account) => ({ account, capacity: capacity(byAccount.get(account.id), now, model, paidCredits?.(account.id), ranking, ceilingOf?.(account.id)) }))
    .filter((candidate) => candidate.capacity.kind !== "unavailable");
  if (!candidates.length) return { kind: "unavailable" };
  if (ranking === "seat") {
    const ranked = candidates.flatMap(({ account, capacity: verdict }) => {
      const sample = byAccount.get(account.id);
      if (verdict.kind !== "available" || sample?.limitReached) return [];
      const used = seatQuotaUsedPercent(sample, now, model);
      return used !== null && used < SEAT_QUOTA_ROTATION_PERCENT ? [{ account, used }] : [];
    }).sort((left, right) => Number(fallbackIds.has(left.account.id)) - Number(fallbackIds.has(right.account.id))
      || Number(excluded.has(left.account.id)) - Number(excluded.has(right.account.id))
      || left.used - right.used
      || Number(right.account.id === preferredId) - Number(left.account.id === preferredId)
      || left.account.id.localeCompare(right.account.id));
    if (ranked[0]) return { kind: "available", accountId: ranked[0].account.id };
    if (candidates.some(candidate => candidate.capacity.kind !== "exhausted")) return { kind: "unavailable" };
  } else {
    const primary = candidates.filter(candidate => !fallbackIds.has(candidate.account.id));
    const pick = (pool: typeof candidates) => {
      for (const attempted of [false, true]) {
        const tier = pool.filter(candidate => excluded.has(candidate.account.id) === attempted);
        const available = tier.flatMap(candidate => candidate.capacity.kind === "available" ? [{ ...candidate.capacity, account: candidate.account }] : []);
        const adequate = available.filter(candidate => candidate.room > AUTO_BALANCE_THRESHOLD);
        const resetOrder = adequate.length > 0 && adequate.every(candidate => candidate.resetsAt !== null);
        available.sort((left, right) => {
          const leftAdequate = left.room > AUTO_BALANCE_THRESHOLD;
          const rightAdequate = right.room > AUTO_BALANCE_THRESHOLD;
          return Number(rightAdequate) - Number(leftAdequate)
            || (resetOrder && leftAdequate && rightAdequate ? left.resetsAt! - right.resetsAt! : 0)
            || right.room - left.room
            || Number(right.account.id === preferredId) - Number(left.account.id === preferredId)
            || left.account.id.localeCompare(right.account.id);
        });
        if (available[0]) return available[0].account;
        const unknown = tier.filter(candidate => candidate.capacity.kind === "unknown")
          .sort((left, right) => Number(right.account.id === preferredId) - Number(left.account.id === preferredId) || left.account.id.localeCompare(right.account.id));
        if (unknown[0]) return unknown[0].account;
      }
      return null;
    };
    const preferredPrimary = pick(primary);
    const primaryCapacity = primary.find(candidate => candidate.account === preferredPrimary)?.capacity;
    // Unknown quota and paid-only capacity cannot shield a primary from a
    // fallback with confirmed subscription headroom.
    const fallbackWithHeadroom = primaryCapacity?.kind === "available" && primaryCapacity.remaining > 0 ? null
      : pick(candidates.filter(({ account, capacity }) => fallbackIds.has(account.id) && capacity.kind === "available" && capacity.remaining > 0));
    const selected = fallbackWithHeadroom ?? preferredPrimary ?? pick(candidates);
    if (selected) return { kind: "available", accountId: selected.id };
  }
  const resets = candidates.flatMap((candidate) => candidate.capacity.kind === "exhausted" && candidate.capacity.resetsAt !== null ? [candidate.capacity.resetsAt] : []);
  return { kind: "exhausted", resetsAt: resets.length ? Math.min(...resets) : null };
}

/**
 * The least used account by its weekly reading, for the step after every
 * allowed account is over its weekly ceiling: ceilings are then ignored, and
 * the account with the most weekly room left takes the work. Spent, guarded
 * and signed-out accounts never qualify; an unknown reading counts as 0 used.
 */
export function selectLeastUsedAccount(
  accounts: SelectableAccount[],
  observations: DurableQuotaObservation[],
  preferredId: string | null | undefined,
  excludedIds: string[],
  now = Date.now(),
  model?: string | null,
  paidCredits?: (accountId: string) => boolean,
): string | null {
  const byAccount = new Map(observations.map((observation) => [observation.accountId, observation]));
  const excluded = new Set(excludedIds);
  const ranked = accounts
    .filter((account) => account.authPresent)
    .flatMap((account) => {
      const sample = byAccount.get(account.id);
      const verdict = capacity(sample, now, model, paidCredits?.(account.id));
      if (verdict.kind === "exhausted" || verdict.kind === "unavailable") return [];
      const windows = sample ? gatingWindows(sample.engine, sample.limits, model) : [];
      /* Usage only rises until a window's reset, so a reading at 100 % with its
         reset ahead is spent however old it is: never the least used. */
      const nowSeconds = Math.floor(now / 1_000);
      if (windows.some(({ value }) => value && value.usedPercent >= 100 && Number.isSafeInteger(value.resetsAt) && value.resetsAt! > nowSeconds)) return [];
      const weekly = windows.flatMap(({ window, value }) => window !== "session" && value && Number.isFinite(value.usedPercent) ? [value.usedPercent] : []);
      const session = windows.find(({ window }) => window === "session")?.value;
      return [{
        account,
        used: weekly.length ? Math.max(...weekly) : 0,
        sessionRoom: session && Number.isFinite(session.usedPercent) ? 100 - session.usedPercent : 100,
      }];
    })
    .sort((left, right) => Number(excluded.has(left.account.id)) - Number(excluded.has(right.account.id))
      || left.used - right.used
      || right.sessionRoom - left.sessionRoom
      || Number(right.account.id === preferredId) - Number(left.account.id === preferredId)
      || left.account.id.localeCompare(right.account.id));
  return ranked[0]?.account.id ?? null;
}
