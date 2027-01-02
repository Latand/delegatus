import { claudeTierDisplayName } from "@/lib/agent/models";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { effectiveRemaining, gatingWindows, quotaFreshMs, AUTO_BALANCE_FRESH_MS } from "@/lib/accounts/migration/quotaPolicy";
import type { Flow, FlowBlock } from "@/lib/flows/types";
import { SESSION_WINDOW_MINUTES, WEEKLY_WINDOW_MINUTES, windowKeyForMinutes } from "@/lib/limitWindows";
import { hostProviderRetryAt, type ProviderThrottleState } from "@/lib/limitsThrottle";
import { modelTierWindows, tierWindowKey, type Engine, type EngineLimits, type FileEntry, type LimitsProvenance, type LimitWindow, type LimitWindowSource, type QuotaWindowKey, type RateLimitState, type TierLimitWindow } from "@/lib/types";

type HostedEngine = Extract<Engine, "claude" | "codex">;

export type ProviderThrottleFileEntry = FileEntry & {
  /** Scheduled request-frequency wait. Deliberately separate from quota
      exhaustion so flow admission and account reseating remain unchanged. */
  providerThrottle?: ProviderThrottleState | null;
};

export const LIMITS_FRESHNESS_S = 20 * 60;

export type QuotaReadingSource = LimitWindowSource;

export interface QuotaReading {
  freshMs?: number;
  limits: EngineLimits | null;
  observedAt: number | null;
  stale: boolean;
  source: QuotaReadingSource;
}

export interface ReconciledQuotaWindow {
  value: LimitWindow;
  observedAt: number | null;
  stale: boolean;
  source: QuotaReadingSource;
}

/** A model tier's weekly window after reconciliation (issues #1358, #1796): a
    weekly-horizon window that also names the tier it meters. */
export interface ReconciledTierWindow extends ReconciledQuotaWindow {
  value: TierLimitWindow;
}

export interface ReconciledQuota {
  session: ReconciledQuotaWindow | null;
  weekly: ReconciledQuotaWindow | null;
  /** One entry per model tier either reading carries, by tier name. Empty when
      the provider meters no distinct tier for this account. */
  tiers: ReconciledTierWindow[];
  plan: string | null;
  planTier?: string;
}

export interface AccountQuotaLimits {
  freshMs?: number;
  freshness: "fresh" | "stale";
  session: LimitWindow | null;
  weekly: LimitWindow | null;
  tiers?: TierLimitWindow[];
  checkedAt?: string | null;
}

export function quotaReadingFromAccountLimits(limits: AccountQuotaLimits | null | undefined): QuotaReading | null {
  if (!limits) return null;
  const parsed = limits.checkedAt ? Date.parse(limits.checkedAt) / 1000 : NaN;
  const observedAt = Number.isFinite(parsed) ? parsed : null;
  return {
    limits: { session: limits.session, weekly: limits.weekly, tiers: modelTierWindows(limits), plan: null, capturedAt: observedAt },
    observedAt,
    stale: limits.freshness === "stale",
    freshMs: limits.freshMs ?? AUTO_BALANCE_FRESH_MS,
    source: "account",
  };
}

export function quotaReadingFromEngineLimits(
  limits: EngineLimits | null | undefined,
  provenance: LimitsProvenance,
  receivedAt: number,
): QuotaReading | null {
  if (!limits) return null;
  const parsedStaleSince = provenance.staleSince ? Date.parse(provenance.staleSince) / 1000 : NaN;
  const staleSince = Number.isFinite(parsedStaleSince) ? parsedStaleSince : null;
  return {
    limits,
    observedAt: limits.capturedAt ?? staleSince ?? receivedAt,
    ...(provenance.source === "live" ? { freshMs: quotaFreshMs(provenance) } : {}),
    stale: provenance.source === "cache" || provenance.source === "unavailable",
    source: provenance.source,
  };
}

function reconciledWindow(reading: QuotaReading, key: "session" | "weekly", now: number): ReconciledQuotaWindow | null {
  return reconciledValue(reading, reading.limits?.[key] ?? null, now);
}

function reconciledValue(reading: QuotaReading, value: LimitWindow | null, now: number): ReconciledQuotaWindow | null {
  if (!value) return null;
  const observedAt = value.observedAt ?? reading.observedAt;
  const maxAge = reading.freshMs == null ? LIMITS_FRESHNESS_S
    : (observedAt === reading.observedAt ? reading.freshMs : Math.min(reading.freshMs, AUTO_BALANCE_FRESH_MS)) / 1000;
  const aged = observedAt !== null && (now - observedAt > maxAge
    || reading.freshMs != null && value.resetsAt != null && observedAt <= value.resetsAt && value.resetsAt <= now);
  return { value, observedAt, stale: reading.stale || aged, source: value.source ?? reading.source };
}

/** A window that declares its own cycle start is direct evidence about which
    cycle is open: one that opened after an observation belongs to a later cycle
    than that observation does. */
function cycleOpenedAfter(window: ReconciledQuotaWindow | null, observedAt: number): boolean {
  const value = window?.value;
  if (!value || value.resetsAt === null || typeof value.windowMinutes !== "number") return false;
  return value.resetsAt - value.windowMinutes * 60 > observedAt;
}

/** An exhaustion with a known reset governs until it. One whose reset the
    provider never named can only speak for the cycle it was observed in, so it
    expires a window length after that observation — the horizon of the key it
    is filed under when the window declares no length of its own. Either kind
    loses sooner to a rival whose own cycle opened after it, which is proof that
    cycle has rolled; with a known reset the rival must also reset later, since
    one sharing the reset is the same cycle. A redeemed reset credit opens a new
    cycle before the old reset arrives, and a transcript's last 100% must not
    outrank the live 0% that follows it until that old reset (task 8feee404). */
function activeExhaustion(window: ReconciledQuotaWindow, rival: ReconciledQuotaWindow | null, key: "session" | "weekly", now: number): boolean {
  if (window.value.usedPercent < 100) return false;
  const resetsAt = window.value.resetsAt;
  if (resetsAt !== null && resetsAt <= now) return false;
  if (window.observedAt === null) return true;
  if (resetsAt !== null) {
    const rivalReset = rival?.value.resetsAt ?? null;
    return !(rivalReset !== null && rivalReset > resetsAt && cycleOpenedAfter(rival, window.observedAt));
  }
  const windowMinutes = typeof window.value.windowMinutes === "number"
    ? window.value.windowMinutes
    : key === "weekly" ? WEEKLY_WINDOW_MINUTES : SESSION_WINDOW_MINUTES;
  if (now - window.observedAt >= windowMinutes * 60) return false;
  return !cycleOpenedAfter(rival, window.observedAt);
}

function newerWindow(left: ReconciledQuotaWindow | null, right: ReconciledQuotaWindow | null, key: "session" | "weekly", now: number): ReconciledQuotaWindow | null {
  if (!left) return right;
  if (!right) return left;
  const leftExhausted = activeExhaustion(left, right, key, now);
  const rightExhausted = activeExhaustion(right, left, key, now);
  if (leftExhausted !== rightExhausted) return leftExhausted ? left : right;
  if (left.observedAt === null) return right.observedAt === null ? left : right;
  if (right.observedAt === null) return left;
  return right.observedAt > left.observedAt ? right : left;
}

/** Reconciles two observations of one account. Each quota window selects its
    own newest observation so a caller cannot combine a chip from one snapshot
    with rows from another. */
export function reconcileQuotaReadings(left: QuotaReading | null, right: QuotaReading | null, now: number): ReconciledQuota {
  const session = newerWindow(left ? reconciledWindow(left, "session", now) : null, right ? reconciledWindow(right, "session", now) : null, "session", now);
  const weekly = newerWindow(left ? reconciledWindow(left, "weekly", now) : null, right ? reconciledWindow(right, "weekly", now) : null, "weekly", now);
  /* A tier bucket is a weekly-horizon window with a tier name on it, so each
     one reconciles by the weekly rule against the SAME tier in the other
     reading; the winner keeps its own tier. A tier only one reading carries
     stands on that reading alone. */
  const tierNames = [...new Set([left, right].flatMap((reading) => modelTierWindows(reading?.limits).map((window) => window.tier)))].sort();
  const tiers = tierNames.flatMap((tier) => {
    const pick = (reading: QuotaReading | null) => {
      const value = modelTierWindows(reading?.limits).find((window) => window.tier === tier) ?? null;
      return reading && value ? reconciledValue(reading, value, now) : null;
    };
    const winner = newerWindow(pick(left), pick(right), "weekly", now) as ReconciledTierWindow | null;
    return winner && typeof winner.value.tier === "string" ? [winner] : [];
  })
    /* Ordered by the name the row displays, which is the provider's label when
       it sent one (#1839) — so the rows read in the order the operator sees
       them and never reshuffle between reads. */
    .sort((left, right) => claudeTierDisplayName(left.value.tier, left.value.label).localeCompare(claudeTierDisplayName(right.value.tier, right.value.label)));
  const readings = [left, right]
    .filter((reading): reading is QuotaReading => Boolean(reading?.limits?.plan))
    .sort((a, b) => (b.observedAt ?? Number.NEGATIVE_INFINITY) - (a.observedAt ?? Number.NEGATIVE_INFINITY));
  const selected = readings[0]?.limits;
  return { session, weekly, tiers, plan: selected?.plan ?? null, ...(selected?.planTier ? { planTier: selected.planTier } : {}) };
}

/** The window with the least headroom in the account summary.
    Every tier weekly counts here (issues #1358, #1796): the chip summarises the
    account rather than one spawn, so the tightest window the provider reports
    is the one it names. Ties resolve by key name so the chip is deterministic. */
export function effectiveQuota(quota: ReconciledQuota): (ReconciledQuotaWindow & { window: QuotaWindowKey; percent: number }) | null {
  const headroom = (window: QuotaWindowKey, value: ReconciledQuotaWindow) =>
    ({ ...value, window, percent: Math.max(0, Math.min(100, 100 - value.value.usedPercent)) });
  const windows = [
    ...(["session", "weekly"] as const).flatMap((window) => quota[window] ? [headroom(window, quota[window]!)] : []),
    ...quota.tiers.map((tier) => headroom(tierWindowKey(tier.value.tier), tier)),
  ];
  return windows.sort((a, b) => a.percent - b.percent || a.window.localeCompare(b.window))[0] ?? null;
}

/** What is left of the account's general weekly window, the number the sidebar
    footer and the account pickers name. A window filed under `session` that
    declares a weekly horizon is that weekly window (#606). Null without a
    weekly reading: a 5-hour or tier window never stands in for it. */
export function weeklyQuota(quota: ReconciledQuota): (ReconciledQuotaWindow & { percent: number }) | null {
  const weekly = quota.weekly ?? (quota.session && windowKeyForMinutes(quota.session.value.windowMinutes) === "weekly" ? quota.session : null);
  if (!weekly) return null;
  return { ...weekly, percent: Math.max(0, Math.min(100, 100 - weekly.value.usedPercent)) };
}

export function quotaAsEngineLimits(quota: ReconciledQuota): EngineLimits | null {
  if (!quota.session && !quota.weekly && !quota.tiers.length) return null;
  const observed = [quota.session?.observedAt, quota.weekly?.observedAt, ...quota.tiers.map((tier) => tier.observedAt)]
    .filter((value): value is number => value !== null && value !== undefined);
  return {
    session: quota.session ? { ...quota.session.value, observedAt: quota.session.observedAt, source: quota.session.source } : null,
    weekly: quota.weekly ? { ...quota.weekly.value, observedAt: quota.weekly.observedAt, source: quota.weekly.source } : null,
    tiers: quota.tiers.map((tier) => ({ ...tier.value, observedAt: tier.observedAt, source: tier.source })),
    plan: quota.plan,
    ...(quota.planTier ? { planTier: quota.planTier } : {}),
    capturedAt: observed.length ? Math.min(...observed) : null,
  };
}

export function quotaUsesSource(quota: ReconciledQuota, source: QuotaReadingSource): boolean {
  return quota.session?.source === source || quota.weekly?.source === source || quota.tiers.some((tier) => tier.source === source);
}

export interface RateLimitProjectionSnapshot {
  entries?: Record<string, {
    artifactPath: string;
    accountId: string | null;
    status: string;
    /** The host's own report that the running turn retries the provider, and
        whether it holds a permission request open (#2215). */
    structuredHost?: {
      providerRetry?: { retryAt: string } | null;
      pendingPermissions?: readonly unknown[] | null;
    } | null;
  }>;
  conversations: Record<string, {
    id: string;
    engine: HostedEngine | "copilot" | "antigravity";
    generations: Array<{ path: string; accountId: string | null }>;
  }>;
  quotaObservations: Record<HostedEngine, Record<string, DurableQuotaObservation>>;
}

export function rateLimitFromQuotaObservation(
  observation: DurableQuotaObservation | undefined,
  now = Date.now(),
  model?: string | null,
): RateLimitState | null {
  if (!observation) return null;
  const observedAt = Date.parse(observation.observedAt);
  const authCheckedAt = Date.parse(observation.authCheckedAt ?? "");
  const remaining = effectiveRemaining({
    engine: observation.engine,
    accountId: observation.accountId,
    authenticated: observation.authenticated,
    limits: observation.limits,
    provenance: observation.provenance,
    observedAt,
    authCheckedAt,
  }, now, { model });
  if (remaining?.percent !== 0 || !observation.limits) return null;

  /* A tier weekly (issues #1358, #1796) walls a spawn of that tier exactly like
     the general week does; the read model's window vocabulary stays two-valued,
     so it reports under `weekly`, the horizon it has. */
  const exhausted = gatingWindows(observation.engine, observation.limits, model)
    .flatMap(({ window, value }) => value && value.usedPercent >= 100
      ? [{ window: window === "session" ? "session" as const : "weekly" as const, resetAt: value.resetsAt }]
      : []);
  if (!exhausted.length) return null;
  const activeExhausted = exhausted.filter((item) => item.resetAt === null || item.resetAt * 1000 > now);
  if (!activeExhausted.length) return null;
  const governing = activeExhausted.find((item) => item.resetAt === null)
    ?? activeExhausted.sort((left, right) => right.resetAt! - left.resetAt!)[0]!;
  return {
    source: "account",
    accountId: observation.accountId,
    window: governing.window,
    resetAt: governing.resetAt !== null && governing.resetAt * 1000 > now ? governing.resetAt : null,
  };
}

function mergeRateLimits(
  pane: RateLimitState | null | undefined,
  structured: RateLimitState | null,
  accountId: string | null,
): RateLimitState | null {
  if (!pane) return structured;
  return {
    source: "pane",
    accountId: accountId ?? pane.accountId,
    window: structured?.window ?? pane.window,
    resetAt: structured?.resetAt ?? pane.resetAt,
  };
}

/** Pure projection over the scanner and registry snapshots. The returned
    flow block carries the stable conversation seam for successor reseating. */
export function projectRateLimitReadModel(
  files: FileEntry[],
  flows: Flow[],
  snapshot: RateLimitProjectionSnapshot,
  now = Date.now(),
  hostIsLive: (entry: NonNullable<RateLimitProjectionSnapshot["entries"]>[string]) => boolean = () => false,
): { files: ProviderThrottleFileEntry[]; flows: Flow[] } {
  const hosts = new Map<string, { conversationId: string; engine: HostedEngine; accountId: string | null }>();
  for (const conversation of Object.values(snapshot.conversations)) {
    /* Copilot reports no quota observation (design 3.11); Antigravity quota lands in Slice 4. */
    if (conversation.engine === "copilot" || conversation.engine === "antigravity") continue;
    const engine = conversation.engine;
    for (const generation of conversation.generations) {
      hosts.set(generation.path, {
        conversationId: conversation.id,
        engine,
        accountId: generation.accountId,
      });
    }
  }
  const activeEntries = new Map<string, {
    engine: HostedEngine;
    accountId: string;
    structuredHost: NonNullable<RateLimitProjectionSnapshot["entries"]>[string]["structuredHost"];
  }>();
  for (const entry of Object.values(snapshot.entries ?? {})) {
    const host = hosts.get(entry.artifactPath);
    if (!host || !entry.accountId || !["starting", "live", "idle", "handoff"].includes(entry.status) || !hostIsLive(entry)) continue;
    activeEntries.set(entry.artifactPath, { engine: host.engine, accountId: entry.accountId, structuredHost: entry.structuredHost });
  }
  /* Provider throttle is a fact about ONE turn, and only the engine running it
     can report it (#2215). It used to be read off the account: the usage
     poller's own 429 from the usage endpoint, stamped on every busy turn of
     that account, so a turn held by a permission request read as throttled
     with a retry time that moved each time the poller backed off. */
  const providerThrottleFor = (
    structuredHost: NonNullable<RateLimitProjectionSnapshot["entries"]>[string]["structuredHost"],
  ): ProviderThrottleState | null => {
    if (structuredHost?.pendingPermissions?.length) return null;
    const retryAt = hostProviderRetryAt(structuredHost?.providerRetry, now);
    return retryAt ? { reason: "provider_throttled", retryAt } : null;
  };

  const projectedFiles = files.map((file) => {
    const host = hosts.get(file.path);
    const activeEntry = activeEntries.get(file.path);
    const accountId = activeEntry?.accountId ?? host?.accountId ?? null;
    const engine = activeEntry?.engine ?? host?.engine;
    const observation = engine && accountId
      ? snapshot.quotaObservations[engine][accountId]
      : undefined;
    const providerThrottle = activeEntry && file.authoritativeTurn?.state === "busy"
      ? providerThrottleFor(activeEntry.structuredHost)
      : null;
    /* The scanner's process signal still supports the legacy quota display,
       whose only claim is which account window to show. Provider throttle
       changes lifecycle presentation, so it requires the identity-live entry. */
    const structured = activeEntry || file.proc === "running"
      ? rateLimitFromQuotaObservation(observation, now, file.model)
      : null;
    const rateLimit = mergeRateLimits(file.rateLimit, structured, accountId);
    const projectedFile = { ...file } as ProviderThrottleFileEntry;
    delete projectedFile.providerThrottle;
    return {
      ...projectedFile,
      conversationId: file.conversationId ?? host?.conversationId,
      rateLimit,
      ...(providerThrottle ? { providerThrottle } : {}),
    };
  });
  const filesByPath = new Map(projectedFiles.map((file) => [file.path, file]));
  const implementerStates = new Set<Flow["state"]>(["waiting_ready", "relaying", "fixing"]);
  const projectedFlows = flows.map((flow) => {
    const implementer = filesByPath.get(flow.implementerPath);
    const conversationId = implementer?.conversationId ?? flow.implementerConversationId ?? null;
    /* A relay the engine withheld because the provider parked the implementer's
       account (#611). It is projected FIRST and from the flow's own durable
       hold: the wait is a fact about the account, not about whether this
       scanner pass happened to attribute a quota reading to the implementer's
       transcript, and a held relay that showed nothing is what let three of
       these pass unnoticed. */
    const held = flow.state === "relaying" ? flow.rounds.at(-1)?.relayHold : null;
    if (held) {
      const until = Date.parse(held.until);
      const seconds = Number.isFinite(until) ? Math.floor(until / 1_000) : null;
      /* A hold the provider gave no reset for carries a recheck rather than a
         reset, and is projected as one: the strip then says the reset is
         unknown instead of showing the recheck as the time the account comes
         back. */
      const resetKnown = held.resetKnown !== false;
      return {
        ...flow,
        block: {
          reason: "rate_limited" as const,
          conversationId,
          accountId: held.accountId,
          resetAt: resetKnown ? seconds : null,
          ...(resetKnown ? {} : { recheckAt: seconds }),
        } satisfies FlowBlock,
      };
    }
    const rateLimit = implementer?.rateLimit;
    if (!rateLimit || !implementerStates.has(flow.state)) {
      return flow.block ? { ...flow, block: null } : flow;
    }
    return {
      ...flow,
      block: {
        reason: "rate_limited" as const,
        conversationId,
        accountId: rateLimit.accountId,
        resetAt: rateLimit.resetAt,
      },
    };
  });
  return { files: projectedFiles, flows: projectedFlows };
}
