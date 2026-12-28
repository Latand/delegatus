import { accountProbeIdentity, AccountAdmissionChangedError, claudeProbeCredentialIdentityAsync } from "@/lib/accounts/accountMutation";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";
import { subscriptionApiConsent } from "@/lib/accounts/subscriptionApiConsent";
import { runHeadlessClaudeOnce } from "@/lib/agent/claudeHeadless";
import { readClaudeCredentialsAsync } from "@/lib/accounts/claudeCredentials";
import { failedQuotaReading, MAX_RATE_LIMIT_BACKOFF_MS, QUOTA_RETRY_MS } from "@/lib/accounts/migration/quotaPolicy";
import { providerThrottleAdmission } from "./limitsThrottle";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { freshQuotaObservation } from "@/lib/accounts/accountProjection";
import { paidCredits } from "@/lib/accounts/creditGuard";
import { claudeTierDisplayName, normalizeClaudeLaunchModel } from "@/lib/agent/models";
import fs from "node:fs";
import path from "node:path";

import { accountForSpawn, activeCodexAccountId, UnknownAccountError, type CodexAccount } from "@/lib/accounts/codex";
import { activeClaudeAccountId, claudeAccountForSpawn, listClaudeAccounts, UnknownClaudeAccountError, type ClaudeAccount } from "@/lib/accounts/claude";
import { managedCodexRuntime } from "@/lib/accounts/codexRuntime";
import { agentRegistry } from "@/lib/agent/registry";
import { activeCopilotAccountId, listCopilotAccounts } from "@/lib/accounts/copilot";
import { activeAntigravityAccountId, listAntigravityAccounts } from "@/lib/accounts/antigravity";
import { readCopilotTranscriptLimits } from "@/lib/limits/copilotTranscriptLimits";
import { antigravityObservationEventSec, isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";
import { readAntigravityTranscriptLimits, type AntigravityTranscriptLimitRead } from "@/lib/limits/antigravityTranscriptLimits";
import type { AppServerRateLimits } from "@/lib/accounts/codexAppServer";
import { redactAppServerDetail } from "@/lib/accounts/codexAppServerProtocol";
import { statePath } from "@/lib/configDir";
import { readJsonCache, writeJsonDurably } from "@/lib/state/durableJson";
import { WINDOW_SECONDS, buildSeries, fiveHourGrid, mergeSamples, storedSample, type WindowKey } from "@/lib/burndown";
import { relabelCachedWindows, routeWindowsByHorizon, SESSION_WINDOW_MINUTES, WEEKLY_WINDOW_MINUTES } from "@/lib/limitWindows";
import { historySamples, historySince, recordLimitSample, RETENTION_S } from "@/lib/limitsHistoryStore";
import { startupDiagnostic } from "@/lib/startupDiagnostics";
import { quotaAsEngineLimits, quotaUsesSource, reconcileQuotaReadings } from "@/lib/rateLimit";
import { modelTierWindows, LIMITS_RATE_LIMITED_REASON, LIMITS_REAUTH_REQUIRED_REASON, type BurndownPayload, type BurndownSeries, type EngineBurndown, type EngineLimits, type LimitSample, type LimitsPayload, type LimitsProvenance, type LimitWindow, type StoredLimitSample, type TierLimitWindow } from "./types";

/** Resolved at call time (not module load) so LLV_STATE_DIR set after this
    module is first evaluated — e.g. in tests importing it statically — still
    points reads and writes at the right state dir. */
function limitsCacheFile(): string {
  return statePath("limits-cache.json");
}
const OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

/** How far back into a session file to look for the last rate-limit event. */
const TAIL_BYTES = 192 * 1024;
/** Newest session files to try before giving up (fresh ones may lack limits). */
const MAX_FILES = 12;
/** Date buckets inspected for newly created sessions. Recent history supplies
    active long-running sessions whose start bucket has aged past this bound. */
const MAX_RECENT_SESSION_DAYS = 8;
const CACHE_MS = 30_000;
/** One Claude usage read per account per window, whichever path asks first —
    the footer's fallback or the quota controller (issue #1849). */
const CLAUDE_REFRESH_WINDOW_MS = 50_000;
const FAILURE_COOLDOWN_MS = 60_000;
const CODEX_INITIALIZE_TIMEOUT_REASON = "app-server-initialize-timeout";

export { providerThrottleRetryAt, PROVIDER_THROTTLE_GRACE_MS } from "./limitsThrottle";

type EngineName = "claude" | "codex";
type EngineCacheEntry = {
  at: number;
  data: EngineLimits | null;
  /** The last reading not derived from a provider rejection. Projections are
      served from `data`, so polls stay stable, while this keeps the number the
      projection was computed from recoverable once it expires. */
  baseData?: EngineLimits | null;
  provenance: LimitsProvenance;
  retryAt?: number | null;
  consecutive429s?: number;
  consecutiveInitializeTimeouts?: number;
  /** The parser generation that produced `data`; absent on older entries. */
  parser?: number;
  /** When the provider answered with `data` (ms). `at` moves at every failed
      retry, so it cannot order two snapshots of one account; this can. Absent
      on entries written before issue #1849. */
  observedAt?: number;
};
type LimitsCache = { version: 2; engines: Record<EngineName, Record<string, EngineCacheEntry>> };

/** Bumped whenever the Claude usage parser can read a window out of a payload
    that an earlier parser read nothing out of (issue #1839). A cached entry
    carries the version that produced it; an entry from an older parser keeps
    its numbers — they are still true — but loses the provider backoff that
    would otherwise let it rest, so the very next read goes to the provider
    instead of resting on a snapshot whose tier list an old parser emptied.
    The cache must never be the thing that hides a tier. */
const CLAUDE_PARSER_VERSION = 3;
/** Earlier Codex cache entries could contain another account's transcript. */
const CODEX_ATTRIBUTION_VERSION = 1;
export type LimitRead = {
  data: EngineLimits | null;
  /** A reconciled Codex balance can come from a different reader than the windows. */
  creditsSource?: "live" | "transcript";
  /** The reading `data` would have been without a rejection projected onto it,
      so what the cache keeps is never itself rejection-derived. */
  baseData?: EngineLimits | null;
  reason: string | null;
  source: "live" | "transcript" | "unavailable";
  /** Newest provider rejection even when the readable tail has no quota event. */
  rejectedAt?: number | null;
  retryAt?: number;
  backoffReason?: typeof CODEX_INITIALIZE_TIMEOUT_REASON;
};
export type CodexLiveLimitsReader = (account: Pick<CodexAccount, "id" | "kind" | "home" | "sessionsDir">) => Promise<AppServerRateLimits>;

const globalStore = globalThis as unknown as {
  __llvLimitsCache?: LimitsCache | null;
  /** The disk file's mtime when `of` was loaded from it or written to it. */
  __llvLimitsCacheDisk?: { of: LimitsCache; mtimeMs: number };
  __llvLimitsInflight?: Map<string, Promise<ResolvedRead>>;
};

function emptyCache(): LimitsCache {
  return { version: 2, engines: { claude: {}, codex: {} } };
}

function safeCacheEntry(value: unknown): EngineCacheEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<EngineCacheEntry>;
  if (typeof entry.at !== "number" || entry.data === undefined || !entry.provenance) return null;
  const provenance = entry.provenance as Partial<LimitsProvenance>;
  if ((provenance.source !== "live" && provenance.source !== "transcript" && provenance.source !== "cache" && provenance.source !== "unavailable") ||
      (typeof provenance.reason !== "string" && provenance.reason !== null) ||
      (typeof provenance.staleSince !== "string" && provenance.staleSince !== null) ||
      (provenance.retryAt !== undefined && typeof provenance.retryAt !== "string" && provenance.retryAt !== null) ||
      (provenance.providerRetryAt !== undefined && typeof provenance.providerRetryAt !== "string" && provenance.providerRetryAt !== null) ||
      (provenance.throttleAt !== undefined && typeof provenance.throttleAt !== "string" && provenance.throttleAt !== null) ||
      (entry.baseData !== undefined && entry.baseData !== null && typeof entry.baseData !== "object") ||
      (entry.retryAt !== undefined && entry.retryAt !== null && typeof entry.retryAt !== "number") ||
      (entry.consecutive429s !== undefined && (!Number.isInteger(entry.consecutive429s) || entry.consecutive429s < 0)) ||
      (entry.consecutiveInitializeTimeouts !== undefined && (!Number.isInteger(entry.consecutiveInitializeTimeouts) || entry.consecutiveInitializeTimeouts < 0)) ||
      (entry.parser !== undefined && !Number.isInteger(entry.parser))) return null;
  const normalize = (data: EngineLimits | null | undefined) => data ? { ...data, tiers: modelTierWindows(data) } : data;
  return { ...entry, data: normalize(entry.data), ...(entry.baseData === undefined ? {} : { baseData: normalize(entry.baseData) }) } as EngineCacheEntry;
}

/** A Claude entry an earlier parser generation wrote keeps its numbers — a
    session and a weekly percentage are true whoever parsed them — but loses the
    provider backoff and the cache age that would let it rest (issue #1839).
    That entry's tier list was produced by a parser that could not see the
    account's codenamed bucket, so resting on it is how a tier stays hidden for
    as long as the provider keeps answering 429. The next read goes live. */
function withCurrentParser(entry: EngineCacheEntry): EngineCacheEntry {
  if (entry.parser === CLAUDE_PARSER_VERSION) return entry;
  return { ...entry, at: 0, retryAt: null, consecutive429s: 0, parser: CLAUDE_PARSER_VERSION };
}

function readDiskCache(): LimitsCache {
  // A refused consent migration must not become an empty cache that another
  // engine could persist over the prior-use evidence.
  subscriptionApiConsent();
  try {
    const raw = (readJsonCache(limitsCacheFile()) ?? {}) as Partial<LimitsCache> & { at?: unknown; accountId?: unknown; data?: LimitsPayload };
    if (raw.version === 2 && raw.engines && typeof raw.engines === "object") {
      const cache = emptyCache();
      for (const engine of ["claude", "codex"] as const) {
        const entries = raw.engines[engine];
        if (!entries || typeof entries !== "object") continue;
        for (const [id, entry] of Object.entries(entries)) {
          const valid = safeCacheEntry(entry);
          // Snapshots written before the horizon fix can carry a weekly window
          // under `session`; relabel on read so a degraded account still shows
          // its number under the horizon that number actually has.
          if (engine === "codex" && (valid?.data || valid?.baseData) && valid.parser !== CODEX_ATTRIBUTION_VERSION) continue;
          if (valid) cache.engines[engine][id] = engine === "codex"
            ? { ...valid, data: relabelCachedWindows(valid.data), ...(valid.baseData === undefined ? {} : { baseData: relabelCachedWindows(valid.baseData) }) }
            : withCurrentParser(valid);
        }
      }
      return cache;
    }
    // Pre-v2 Codex snapshots have no recoverable attribution proof.
  } catch {
    // An unreadable cache is a cache miss; the source accounts remain usable.
  }
  return emptyCache();
}

function diskMtime(): number {
  try { return fs.statSync(limitsCacheFile()).mtimeMs; } catch { return -1; }
}

/** The quota controller's periodic pass runs in its own worker, a
    separate OS process from the Viewer that serves `/api/limits`. Both read and
    write this one file, so a copy loaded from disk is reloaded once the other
    process has written it (issue #1849). A cache seeded in memory, never loaded
    from disk, stays as it is. */
function cache(): LimitsCache {
  const current = globalStore.__llvLimitsCache;
  const disk = globalStore.__llvLimitsCacheDisk;
  if (current && (disk?.of !== current || disk.mtimeMs === diskMtime())) return current;
  const loaded = readDiskCache();
  globalStore.__llvLimitsCache = loaded;
  globalStore.__llvLimitsCacheDisk = { of: loaded, mtimeMs: diskMtime() };
  return loaded;
}

function writeDiskCache(value: LimitsCache): void {
  try {
    fs.mkdirSync(path.dirname(limitsCacheFile()), { recursive: true });
    const latest = (engine: EngineName): [string, EngineCacheEntry] | null => Object.entries(value.engines[engine]).sort(([, a], [, b]) => b.at - a.at)[0] ?? null;
    const claude = latest("claude"); const codex = latest("codex");
    // Keep a read-only v1 projection during the cache migration so a rolling
    // deployment can continue to serve the previous process generation.
    const projection = codex ? {
      at: codex[1].at,
      accountId: codex[0],
      data: {
        claude: claude?.[1].data ?? null,
        codex: codex[1].data,
        claudeAccountId: claude?.[0] ?? null,
        codexAccountId: codex[0],
        provenance: {
          claude: claude?.[1].provenance ?? { source: "unavailable" as const, reason: "no cached Claude limits", staleSince: null },
          codex: codex[1].provenance,
        },
        staleSince: claude?.[1].provenance.staleSince ?? codex[1].provenance.staleSince,
      },
    } : {};
    // Written whole and renamed into place: the other process may read it at
    // any moment, and a torn read would be a cache miss for every account.
    writeJsonDurably(limitsCacheFile(), { ...value, ...projection });
    if (globalStore.__llvLimitsCacheDisk?.of === value || globalStore.__llvLimitsCache === value) {
      globalStore.__llvLimitsCacheDisk = { of: value, mtimeMs: diskMtime() };
    }
  } catch (err) {
    console.warn("[limits] failed to persist cache", err);
  }
}

function lastCache(engine: EngineName, accountId: string): EngineCacheEntry | null {
  return cache().engines[engine][accountId] ?? null;
}

/** Drop one account's short-lived cache entry so the next `/api/limits` read
    goes to the provider. A redeemed Codex reset credit (issue #1373) has just
    produced a newer truth than the 30-second cache holds; serving the cache
    would show the old window. A Claude re-read needs none of this: it goes
    through the same snapshot the footer answers from (issue #1849). */
export function forgetCachedLimits(engine: EngineName, accountId: string, through = Infinity): void {
  const entries = cache().engines[engine];
  if (!(accountId in entries) || entries[accountId].at > through) return;
  delete entries[accountId];
  writeDiskCache(cache());
}

/** Read-only account provenance for lifecycle/card projections. This never
    refreshes limits or changes which account is active. */
export function cachedLimitsProvenance(
  engine: "claude" | "codex",
  accountId: string,
): LimitsProvenance | null {
  const provenance = lastCache(engine, accountId)?.provenance;
  return provenance ? { ...provenance } : null;
}

type ResolvedRead = {
  data: EngineLimits | null;
  /** When the provider answered with `data` (ms), or null when unknown. */
  observedAt: number | null;
  /** What the cache should keep when it differs from what this read serves. */
  baseData?: EngineLimits | null;
  meta: LimitsProvenance;
  retryAt: number | null;
  consecutive429s: number;
  consecutiveInitializeTimeouts: number;
};

function remember(engine: EngineName, accountId: string, resolved: ResolvedRead, now: number): void {
  cache().engines[engine][accountId] = {
    at: now,
    data: resolved.data,
    baseData: resolved.baseData !== undefined ? resolved.baseData : resolved.data,
    provenance: resolved.meta,
    retryAt: resolved.retryAt,
    consecutive429s: resolved.consecutive429s,
    consecutiveInitializeTimeouts: resolved.consecutiveInitializeTimeouts,
    parser: engine === "claude" ? CLAUDE_PARSER_VERSION : CODEX_ATTRIBUTION_VERSION,
    ...(resolved.observedAt !== null ? { observedAt: resolved.observedAt } : {}),
  };
  writeDiskCache(cache());
  if (!resolved.data || (resolved.meta.source !== "live" && resolved.meta.source !== "transcript")) return;
  // A fresh read is also a burndown sample; the store keeps only live Codex
  // windows. The browser's 60s poll drives this, so forward history accrues
  // without a separate sampler.
  try {
    recordLimitSample(engine, accountId, resolved.data, resolved.meta.source, now);
  } catch (err) {
    console.warn("[limits] failed to record burndown sample", err);
  }
}

function safeReason(reason: string): string {
  return redactAppServerDetail(reason);
}

function resolveRead(read: LimitRead, cached: EngineCacheEntry | null, staleSince: string, now: number): ResolvedRead {
  const initializeTimedOut = read.backoffReason === CODEX_INITIALIZE_TIMEOUT_REASON || read.reason === CODEX_INITIALIZE_TIMEOUT_REASON;
  const consecutiveInitializeTimeouts = initializeTimedOut ? (cached?.consecutiveInitializeTimeouts ?? 0) + 1 : 0;
  const initializeBackoffMs = Math.min(
    FAILURE_COOLDOWN_MS * (2 ** Math.max(0, consecutiveInitializeTimeouts - 1)),
    MAX_RATE_LIMIT_BACKOFF_MS,
  );
  if (read.data) {
    const retryAt = initializeTimedOut ? now + initializeBackoffMs : null;
    return {
      data: read.data,
      observedAt: now,
      ...(read.baseData ? { baseData: read.baseData } : {}),
      meta: { source: read.source, reason: read.reason, staleSince: read.reason ? staleSince : null, retryAt: retryAt ? new Date(retryAt).toISOString() : null },
      retryAt,
      consecutive429s: 0,
      consecutiveInitializeTimeouts,
    };
  }
  const refused = read.reason === LIMITS_RATE_LIMITED_REASON;
  const wait = providerThrottleAdmission(cached?.provenance, now);
  const consecutive429s = refused ? (cached?.consecutive429s ?? 0) + 1 : wait ? cached?.consecutive429s ?? 0 : 0;
  const exponentialMs = consecutiveInitializeTimeouts > 0
    ? initializeBackoffMs
    : refused
    ? Math.min(FAILURE_COOLDOWN_MS * (2 ** (consecutive429s - 1)), MAX_RATE_LIMIT_BACKOFF_MS)
    : FAILURE_COOLDOWN_MS;
  const retryAt = Math.max(now + exponentialMs, read.retryAt ?? 0,
    refused || wait ? cached?.retryAt ?? 0 : 0);
  // Project from — and fall back to — the last reading that was not itself
  // derived from a rejection, so a projection never becomes the evidence the
  // next poll projects from or the number that outlives it.
  const base = cached?.baseData !== undefined ? cached.baseData : cached?.data ?? null;
  const cachedRejection = base ? rejectionReading(base, read.rejectedAt) : null;
  // A rejection projected onto cache does not make the failed probe succeed:
  // the read keeps the backoff it earned, and the projection is presented only
  // while the exhaustion it describes is still running.
  if (cachedRejection && exhaustionRunning(cachedRejection, now / 1000)) {
    return {
      data: cachedRejection,
      observedAt: cached ? snapshotObservedAt(cached) : null,
      meta: { source: "transcript", reason: read.reason, staleSince: null, retryAt: new Date(retryAt).toISOString(), throttleAt: new Date(now).toISOString() },
      retryAt,
      consecutive429s,
      consecutiveInitializeTimeouts,
      baseData: base,
    };
  }
  const meta: LimitsProvenance = {
    source: base ? "cache" : "unavailable",
    reason: read.reason,
    staleSince: cached?.provenance.staleSince ?? staleSince,
    retryAt: new Date(retryAt).toISOString(),
    throttleAt: new Date(now).toISOString(),
    ...(!refused && wait ? { providerRetryAt: wait.retryAt } : {}),
  };
  return { data: base, observedAt: base && cached ? snapshotObservedAt(cached) : null, meta, retryAt, consecutive429s, consecutiveInitializeTimeouts };
}

/** When the provider answered with the entry's numbers. An entry written
    before issue #1849 has no such field: a live one was written when it was
    read, and a carried one went stale no earlier than it was read. */
function snapshotObservedAt(entry: EngineCacheEntry): number | null {
  if (!entry.data) return null;
  if (entry.observedAt !== undefined) return entry.observedAt;
  const staleSince = entry.provenance.staleSince ? Date.parse(entry.provenance.staleSince) : NaN;
  return entry.provenance.source === "cache" && Number.isFinite(staleSince) ? staleSince : entry.at;
}

function cachedRead(entry: EngineCacheEntry): ResolvedRead {
  return {
    data: entry.data,
    observedAt: snapshotObservedAt(entry),
    meta: entry.provenance,
    retryAt: entry.retryAt ?? null,
    consecutive429s: entry.consecutive429s ?? 0,
    consecutiveInitializeTimeouts: entry.consecutiveInitializeTimeouts ?? 0,
  };
}

function cacheIsFresh(entry: EngineCacheEntry | null, now: number, windowMs: number): boolean {
  if (!entry) return false;
  if (entry.retryAt) return now < entry.retryAt;
  return now - entry.at < windowMs;
}

function inflightReads(): Map<string, Promise<ResolvedRead>> {
  if (!globalStore.__llvLimitsInflight) globalStore.__llvLimitsInflight = new Map();
  return globalStore.__llvLimitsInflight;
}

function logFallbackReasons(entries: ReadonlyArray<readonly [EngineName, LimitsProvenance]>): void {
  for (const [engine, meta] of entries) {
    if (meta.reason) startupDiagnostic("warn", `[limits] ${engine} fallback: ${safeReason(meta.reason)}`);
  }
}

type EngineReadOptions = {
  windowMs?: number;
  /** Skip the fresh-cache and backoff rests: an operator asked for a read now. */
  force?: boolean;
  responseClock?: () => number;
  stageSnapshot?: (publish: () => void) => void;
};

function resolveEngineRead(engine: EngineName, accountId: string, now: number, clock: () => number, reader: () => Promise<LimitRead>, options: EngineReadOptions = {}): Promise<ResolvedRead> {
  const windowMs = options.windowMs ?? CACHE_MS;
  const cached = lastCache(engine, accountId);
  if (!options.force && cacheIsFresh(cached, now, windowMs)) return Promise.resolve(cachedRead(cached!));

  const key = `${engine}:${accountId}`;
  const reads = inflightReads();
  // An unvalidated forced request cannot serve another credential generation.
  const existing = options.stageSnapshot ? undefined : reads.get(key);
  if (existing) return existing;

  const pending = (async () => {
    const latest = lastCache(engine, accountId);
    if (!options.force && cacheIsFresh(latest, now, windowMs)) return cachedRead(latest!);
    const read = await reader();
    const resolvedAt = read.reason === LIMITS_RATE_LIMITED_REASON && options.responseClock ? options.responseClock() : clock();
    const resolved = resolveRead(read, latest, new Date(resolvedAt).toISOString(), resolvedAt);
    logFallbackReasons([[engine, resolved.meta]]);
    const publish = () => {
      if ((lastCache(engine, accountId)?.at ?? 0) <= now) remember(engine, accountId, resolved, now);
    };
    if (options.stageSnapshot) options.stageSnapshot(publish);
    else publish();
    return resolved;
  })();
  if (!options.stageSnapshot) reads.set(key, pending);
  const clear = () => {
    if (reads.get(key) === pending) reads.delete(key);
  };
  void pending.then(clear, clear);
  return pending;
}

/** The engine's account to read, or null when none is listed: with Main
    removed and no other account left (task d7759de2) the engine has nothing
    to read, which is an answer for the footer rather than a failure. */
function listedAccount<T>(resolve: () => T): T | null {
  try {
    return resolve();
  } catch (error) {
    if (error instanceof UnknownAccountError || error instanceof UnknownClaudeAccountError) return null;
    throw error;
  }
}

function noAccountRead(engine: string): Pick<ResolvedRead, "data" | "meta"> {
  return { data: null, meta: { source: "unavailable", reason: `no ${engine} account`, staleSince: null } };
}

/** A reset or automatic launch can skip the ordinary cache window. Only
 * an operator can skip a provider wait, including one another process saw. */
export function claudeProbeDeferred(accountId: string, now: number, row?: DurableQuotaObservation): boolean {
  return !!(providerThrottleAdmission(row?.provenance, now)
    || providerThrottleAdmission(lastCache("claude", accountId)?.provenance, now));
}

/** An admission or footer read can encounter the refusal before the worker.
 * Attach that wait once to the same admitted sample, even across a restart. */
async function recordClaudeThrottle(accountId: string, meta: LimitsProvenance, started: number) {
  const at = Date.parse(meta.throttleAt ?? "");
  if (meta.reason !== LIMITS_RATE_LIMITED_REASON || !Number.isFinite(at) || at < started) return;
  const registry = agentRegistry();
  await registry.deliveryWriteOrBusy({ label: "quota.provider-wait" }, () => {
    const row = registry.quotaObservations("claude").find(item => item.accountId === accountId);
    if (!row || Date.parse(row.observedAt) > started || Date.parse(row.authCheckedAt ?? "") > started
      || (row.failedPollAt ?? 0) >= started || row.provenance.throttleAt === meta.throttleAt) return;
    registry.recordQuotaObservation(failedQuotaReading(row, at, LIMITS_RATE_LIMITED_REASON, meta));
  });
}

/** The health selector supplies its own catalog and Keychain fence. A direct
 * pinned launch checks the home and credentials around the same read. */
export async function claudeAdmissionRead(accountId: string, reader: () => Promise<LimitRead>,
  account?: Pick<ClaudeAccount, "home" | "kind">, afterValidation?: (commit: () => Promise<void>) => void): Promise<LimitRead> {
  const now = Date.now();
  const registry = agentRegistry();
  const current = () => registry.quotaObservations("claude").find(item => item.accountId === accountId);
  const fallback = (row: DurableQuotaObservation | undefined): LimitRead => {
    if (row?.authenticated === false) return { data: null, reason: LIMITS_REAUTH_REQUIRED_REASON, source: "unavailable" };
    if (row && freshQuotaObservation(row, Date.now())) return { data: row.limits, reason: null, source: "live" };
    // A named future reset still holds a spent window after live headroom expires.
    const limits = row?.limits;
    const spent = (window: LimitWindow | null | undefined) => !!window && window.usedPercent >= 100
      && window.resetsAt != null && window.resetsAt * 1000 > Date.now();
    const data = limits ? { ...limits, session: spent(limits.session) ? limits.session : null,
      weekly: spent(limits.weekly) ? limits.weekly : null, tiers: modelTierWindows(limits).filter(spent), flagship: null } : null;
    return { data, reason: LIMITS_RATE_LIMITED_REASON, source: "unavailable" };
  };
  const row = current();
  if (claudeProbeDeferred(accountId, now, row)) return fallback(row);
  const revision = accountsCollectionRevision();
  const identity = account && accountProbeIdentity({ home: account.home });
  const credential = account && !afterValidation ? await claudeProbeCredentialIdentityAsync(account.home) : undefined;
  if (credential === null) throw new AccountAdmissionChangedError();
  if (claudeProbeDeferred(accountId, Date.now(), current())) return fallback(current());
  const read = await reader();
  const at = Date.now();
  const commit = async () => {
    const { recordLiveObservation } = await import("./accounts/liveLimits");
    if (account && !afterValidation && credential !== await claudeProbeCredentialIdentityAsync(account.home)) throw new AccountAdmissionChangedError();
    await registry.deliveryWriteOrBusy({ label: "quota.spawn-admission" }, () => {
      if (account && (revision !== accountsCollectionRevision() || identity !== accountProbeIdentity({ home: account.home }))) {
        throw new AccountAdmissionChangedError();
      }
      const latest = current();
      const cached = lastCache("claude", accountId);
      if ((cached?.at ?? 0) > now || latest && (Date.parse(latest.observedAt) > now
        || Date.parse(latest.authCheckedAt ?? "") > now || (latest.failedPollAt ?? 0) > now)) return;
      const resolved = resolveRead(read, cached, new Date(at).toISOString(), at);
      recordLiveObservation({ engine: "claude", accountId, authenticated: read.source === "live" ? true : null,
        observedAt: at, limits: read.data, provenance: resolved.meta }, account?.kind ?? "managed",
        { registry, now: at, phase: "spawn-admission" });
      remember("claude", accountId, resolved, at);
    });
  };
  if (afterValidation) afterValidation(commit);
  else await commit();
  return read.reason === LIMITS_RATE_LIMITED_REASON ? fallback(current()) : read;
}

/** An open footer must not start another CLI on each browser poll. Prefer a
 * newer local answer and respect existing provider backoff. With no scheduled
 * reading (including older installations), retain the ordinary cache path. */
function scheduledLimits(engine: EngineName, accountId: string, now: number) {
  const row = agentRegistry().quotaObservations(engine).find(item => item.accountId === accountId);
  if (!row) return null;
  const resting = !!providerThrottleAdmission(row.provenance, now)
    || row.failedPollAt != null && now >= row.failedPollAt && now - row.failedPollAt < QUOTA_RETRY_MS;
  const at = Date.parse(row.observedAt);
  const minutes = row.provenance.pollMinutes;
  const scheduled = minutes === 3 || minutes === 10 || minutes === 30;
  const fresh = scheduled && freshQuotaObservation(row, now);
  if (!resting && !fresh && !(scheduled && now >= at && now - at < minutes * 60_000)) return null;
  const cached = lastCache(engine, accountId);
  if (cached && (snapshotObservedAt(cached) ?? 0) > at) return cachedRead(cached);
  const data = row.limits && row.limits.capturedAt == null && Number.isFinite(at)
    ? { ...row.limits, capturedAt: at / 1000 } : row.limits;
  return { data, meta: fresh ? row.provenance
    : { ...row.provenance, source: "cache" as const, staleSince: row.provenance.staleSince ?? row.observedAt } };
}

/** Claude Code + Codex plan limits, cached briefly so UI polling stays cheap. */
export async function readLimits(options: { codexLiveReader?: CodexLiveLimitsReader; now?: () => number } = {}): Promise<LimitsPayload> {
  const clock = options.now ?? Date.now;
  const now = clock();
  const claudeAccount = listedAccount(() => claudeAccountForSpawn());
  const codexAccount = listedAccount(() => accountForSpawn());
  const copilotAccountId = activeCopilotAccountId();
  const copilotAccount = listCopilotAccounts().find((account) => account.id === copilotAccountId) ?? null;
  const copilotRead = copilotAccount ? readCopilotTranscriptLimits(copilotAccount.sessionStateDir) : null;
  const antigravityAccountId = activeAntigravityAccountId();
  const antigravityAccount = listAntigravityAccounts().find((account) => account.id === antigravityAccountId) ?? null;
  const antigravityTranscriptRead: AntigravityTranscriptLimitRead | null = (() => {
    if (!antigravityAccount) return null;
    try {
      return readAntigravityTranscriptLimits(antigravityAccount.sessionsDir, now, { tierName: antigravityAccount.tierName });
    } catch {
      return { data: null, reason: "antigravity transcript read error", source: "unavailable" };
    }
  })();
  const antigravityRawObs = (() => {
    if (!antigravityAccount) return null;
    try {
      return agentRegistry().quotaObservations("antigravity").find((row) => row.accountId === antigravityAccount.id) ?? null;
    } catch {
      return null;
    }
  })();
  const antigravityRead = (() => {
    const nowSec = Math.floor(now / 1000);
    const transcriptData = antigravityTranscriptRead?.data ?? null;
    const transcriptEventSec = typeof antigravityTranscriptRead?.lastQuotaEventAt === "number"
      && Number.isFinite(antigravityTranscriptRead.lastQuotaEventAt)
      && antigravityTranscriptRead.lastQuotaEventAt > 0
      ? Math.floor(antigravityTranscriptRead.lastQuotaEventAt)
      : transcriptData
        ? (transcriptData.capturedAt ?? transcriptData.session?.observedAt ?? null)
        : null;
    // Compare by the durable quota-event watermark (`lastQuotaEventAt` / `capturedAt`)
    // BEFORE checking whether either window is still active, independently of
    // `provenance.reason`, so empty polls never erase a stored active window while
    // a strictly newer confirmed reset overrides any older stored active window.
    const obsWatermarkSec = antigravityObservationEventSec(antigravityRawObs);
    const obsActive = Boolean(
      antigravityRawObs?.limits
      && isAntigravitySessionWindowActive(antigravityRawObs.limits.session, nowSec),
    );
    const observedData = obsActive ? antigravityRawObs!.limits! : null;

    if (transcriptData) {
      const transcriptAt = transcriptEventSec ?? 0;
      if (obsWatermarkSec !== null && obsWatermarkSec > transcriptAt) {
        if (observedData) {
          return { data: observedData, source: antigravityRawObs!.provenance.source, reason: antigravityRawObs!.provenance.reason };
        }
        return { data: null, source: "unavailable" as const, reason: "antigravity quota reset window elapsed" };
      }
      return antigravityTranscriptRead!;
    }
    if (transcriptEventSec !== null && (obsWatermarkSec === null || transcriptEventSec > obsWatermarkSec)) {
      return antigravityTranscriptRead!;
    }
    if (observedData) {
      return { data: observedData, source: antigravityRawObs!.provenance.source, reason: antigravityRawObs!.provenance.reason };
    }
    return antigravityTranscriptRead;
  })();
  const [resolvedClaude, resolvedCodex] = await Promise.all([
    !claudeAccount
      ? Promise.resolve(noAccountRead("Claude"))
      : claudeAccount.provider
      ? Promise.resolve({ data: null, meta: { source: "unavailable" as const, reason: "provider limits unknown", staleSince: null } })
      : scheduledLimits("claude", claudeAccount.id, now) ?? resolveClaudeRead(claudeAccount, now, clock).then(async read => {
        await recordClaudeThrottle(claudeAccount.id, read.meta, now);
        return read;
      }),
    codexAccount
      ? scheduledLimits("codex", codexAccount.id, now) ?? resolveEngineRead("codex", codexAccount.id, now, clock, () => readCodexLimits({ account: codexAccount, liveReader: options.codexLiveReader, now: clock }))
      : Promise.resolve(noAccountRead("Codex")),
  ]);
  return {
    claude: resolvedClaude.data,
    codex: resolvedCodex.data,
    claudeAccountId: claudeAccount?.id ?? null,
    codexAccountId: codexAccount?.id ?? null,
    copilot: copilotRead?.data ?? null,
    copilotAccountId: copilotAccount?.id ?? null,
    antigravity: antigravityRead?.data ?? null,
    antigravityAccountId: antigravityAccount?.id ?? null,
    provenance: {
      claude: resolvedClaude.meta,
      codex: resolvedCodex.meta,
      copilot: copilotRead
        ? { source: copilotRead.source, reason: copilotRead.reason, staleSince: null }
        : { source: "unavailable", reason: "no active Copilot account", staleSince: null },
      antigravity: antigravityRead
        ? { source: antigravityRead.source, reason: antigravityRead.reason, staleSince: null }
        : { source: "unavailable", reason: "no active Antigravity account", staleSince: null },
    },
    staleSince: resolvedClaude.meta.staleSince ?? resolvedCodex.meta.staleSince,
  };
}

/* ------------------------------- Claude ------------------------------- */

function resolveClaudeRead(account: Pick<ClaudeAccount, "id" | "home">, now: number, clock: () => number,
  options: EngineReadOptions & { reset?: boolean } = {}): Promise<ResolvedRead> {
  return resolveEngineRead("claude", account.id, now, clock,
    () => fetchClaudeLimits(path.join(account.home, ".credentials.json"), options.responseClock ?? clock),
    { windowMs: options.reset ? 0 : CLAUDE_REFRESH_WINDOW_MS, force: options.force, responseClock: options.responseClock, stageSnapshot: options.stageSnapshot });
}

export type ClaudeAccountLimits = {
  data: EngineLimits | null;
  provenance: LimitsProvenance;
  /** When the provider answered with `data` (ms), or null when unknown. */
  observedAt: number | null;
};

/**
 * One account's Claude usage through the snapshot `/api/limits` answers from
 * (issue #1849). The quota controller and the operator's re-read call this
 * rather than the provider, so every path shares one read per account per
 * window, one in-flight request, and one backoff after a 429 — and whichever
 * path reads, the footer shows the result.
 */
export async function readClaudeAccountLimits(
  account: Pick<ClaudeAccount, "id" | "home" | "provider">,
  options: EngineReadOptions & { now?: () => number; reset?: boolean } = {},
): Promise<ClaudeAccountLimits> {
  if (account.provider) return { data: null, provenance: { source: "unavailable", reason: "provider limits unknown", staleSince: null }, observedAt: null };
  const clock = options.now ?? Date.now;
  const now = clock();
  const resolved = await resolveClaudeRead(account, now, clock, options);
  return { data: resolved.data, provenance: resolved.meta, observedAt: resolved.observedAt };
}

/**
 * Offers a snapshot another path holds — the registry's durable observation —
 * to the shared one. It lands only when the provider answered it later than
 * the shared snapshot's own numbers, so an older snapshot, and in particular
 * an older one with no tiers, never replaces a newer one (issue #1849). The
 * shared backoff is kept: adopting numbers is not a provider read.
 */
export function adoptClaudeLimitsSnapshot(accountId: string, data: EngineLimits, observedAt: number, now: number = Date.now()): boolean {
  const entry = lastCache("claude", accountId);
  const held = entry ? snapshotObservedAt(entry) : null;
  if (!Number.isFinite(observedAt) || (held !== null && held >= observedAt)) return false;
  const throttled = Boolean(entry?.retryAt && now < entry.retryAt);
  cache().engines.claude[accountId] = {
    at: observedAt,
    data,
    baseData: data,
    provenance: throttled
      ? { ...entry!.provenance, source: "cache", staleSince: new Date(observedAt).toISOString() }
      : { source: "live", reason: null, staleSince: null, retryAt: null },
    retryAt: throttled ? entry!.retryAt : null,
    consecutive429s: throttled ? entry!.consecutive429s ?? 0 : 0,
    consecutiveInitializeTimeouts: 0,
    parser: CLAUDE_PARSER_VERSION,
    observedAt,
  };
  writeDiskCache(cache());
  return true;
}

interface OauthWindow {
  utilization?: unknown;
  resets_at?: unknown;
}

/**
 * Read Claude Code usage first. Only an installation with direct subscription
 * API consent may fall back to the OAuth endpoint. Token handling on that
 * fallback stays server-side; callers see validated percentages.
 */
export async function fetchClaudeLimits(
  credentialsPath: string,
  clock: () => number = Date.now,
  timeoutMs = 8_000,
  ports: { run?: typeof runHeadlessClaudeOnce } = {},
): Promise<LimitRead> {
  // Freeze migration before a CLI result can create the first new cache entry.
  subscriptionApiConsent();
  try {
    const home = path.dirname(credentialsPath);
    const cli = await (ports.run ?? runHeadlessClaudeOnce)({ account: { engine: "claude", accountId: "usage", kind: "managed", home,
      transcriptRoot: path.join(home, "projects"), env: process.env }, prompt: "/usage", timeoutMs });
    const terminal = cli.records.filter(row => row.type === "result").at(-1);
    if (cli.status === "done" && terminal?.subtype === "success" && terminal.is_error !== true && terminal.local_command === "usage" && terminal.num_turns === 0) {
      const data = claudeCliWindows(cli.records, clock());
      if (data) {
        const metadata = await readClaudeCredentialsAsync(home);
        const oauth = metadata.state === "present" ? metadata.document.claudeAiOauth : undefined;
        return { data: { ...data, ...claudePlan(oauth) }, reason: null, source: "live" };
      }
    }
  } catch { /* Unavailable CLI data can use only the explicitly enabled fallback. */ }
  if (!subscriptionApiConsent().enabled) return { data: null, reason: "Claude CLI limits unavailable; direct subscription API calls are off", source: "unavailable" };
  // Read after the CLI wait: it may have refreshed or rotated credentials.
  // These values remain in this server closure and never reach a child argv.
  const credentials = await readClaudeCredentialsAsync(path.dirname(credentialsPath));
  if (credentials.state !== "present") {
    return { data: null, reason: credentials.state === "absent" ? "credentials absent" : "credential store unavailable", source: "unavailable" };
  }
  const oauth = credentials.document.claudeAiOauth;
  if (typeof oauth?.accessToken !== "string" || !oauth.accessToken) return { data: null, reason: "credentials missing access token", source: "unavailable" };

  // Keep this local named for its role: a credential assignment reads as a
  // secret to the publication gate.
  const oauthToken = oauth.accessToken;
  try {
    if (!subscriptionApiConsent().enabled) return { data: null, reason: "direct subscription API calls are off", source: "unavailable" };
    const res = await fetch(OAUTH_USAGE_URL, {
      redirect: "error",
      headers: {
        authorization: "Bearer " + oauthToken,
        "anthropic-beta": "oauth-2025-04-20",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) return { data: null, reason: LIMITS_RATE_LIMITED_REASON, source: "unavailable", retryAt: retryAfterAt(res.headers.get("retry-after"), clock()) };
    if (res.status === 401) return { data: null, reason: LIMITS_REAUTH_REQUIRED_REASON, source: "unavailable" };
    if (!res.ok) return { data: null, reason: `oauth usage status ${res.status}`, source: "unavailable" };
    const json = (await res.json()) as { five_hour?: OauthWindow; seven_day?: OauthWindow } & Record<string, unknown>;
    const data: EngineLimits = {
      session: oauthWindow(json.five_hour, SESSION_WINDOW_MINUTES),
      weekly: oauthWindow(json.seven_day, WEEKLY_WINDOW_MINUTES),
      tiers: oauthTierWindows(json),
      ...claudePlan(oauth),
      capturedAt: null,
    };
    if (!data.session && !data.weekly) return { data: null, reason: "oauth usage response had no windows", source: "unavailable" };
    return { data, reason: null, source: "live" };
  } catch {
    return { data: null, reason: "oauth usage fetch failed", source: "unavailable" };
  }
}

/** The CLI validates usage_report; still validate every numeric field at this
 * boundary. Meter kinds decide the general windows; labels never do. */
function claudePlan(oauth: Record<string, unknown> | undefined): Pick<EngineLimits, "plan" | "planTier"> {
  const plan = typeof oauth?.subscriptionType === "string" ? oauth.subscriptionType : null;
  const planTier = oauth?.rateLimitTier;
  return { plan, ...(typeof planTier === "string" && planTier.trim() ? { planTier } : {}) };
}

function claudeCliWindows(records: Record<string, unknown>[], now: number): EngineLimits | null {
  for (const record of [...records].reverse()) {
    const report = record.usage_report ?? record.usageReport;
    if (!report || typeof report !== "object") continue;
    const rateLimits = (report as { rate_limits?: { limits?: unknown } }).rate_limits;
    if (!Array.isArray(rateLimits?.limits)) continue;
    const rows = rateLimits.limits.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object" && !Array.isArray(row)));
    const general = (kind: string, minutes: number): LimitWindow | null => {
      const row = rows.find(row => row.kind === kind && typeof row.percent === "number" && Number.isFinite(row.percent) && row.percent >= 0);
      return row ? oauthWindow({ utilization: row.percent, resets_at: row.resets_at }, minutes) : null;
    };
    const session = general("session", SESSION_WINDOW_MINUTES);
    const weekly = general("weekly_all", WEEKLY_WINDOW_MINUTES);
    if (!session && !weekly) continue;
    return { session, weekly, tiers: oauthTierWindows({ limits: rows }), plan: null, capturedAt: Math.floor(now / 1000) };
  }
  return null;
}

function retryAfterAt(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return now + seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return undefined;
  return Math.max(now, date);
}

/** The OAuth usage endpoint names its two windows (`five_hour`, `seven_day`)
    rather than numbering slots, so each one's horizon is known from the field it
    arrived in and is stamped here for the labels. */
function oauthWindow(w: OauthWindow | undefined, windowMinutes: number): LimitWindow | null {
  if (!w || typeof w.utilization !== "number") return null;
  const resets = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
  return { usedPercent: w.utilization, resetsAt: Number.isFinite(resets) ? Math.round(resets / 1000) : null, windowMinutes };
}

const OAUTH_TIER_PREFIX = "seven_day_";
const OAUTH_GENERAL_WINDOWS: ReadonlySet<string> = new Set(["five_hour", "seven_day"]);

/** Metered buckets that are NOT model tiers: overage and spend accounting, the
    OAuth-app pool, the product pools that ride the same window shape, and the
    per-model breakdown inside the week. Matched on the bucket key's words, so
    `seven_day_omelette` and `omelette_promotional` are both the omelette pool
    however the provider spells the key. */
const OAUTH_NON_TIER_POOLS: readonly string[] = ["overage", "oauth_apps", "cowork", "omelette", "extra_usage", "spend", "breakdown"];

function isAccountingPool(key: string): boolean {
  return OAUTH_NON_TIER_POOLS.some((pool) => key.includes(pool));
}

/** The tier name a top-level bucket key spells: `seven_day_opus` meters the
    `opus` tier, and a bucket the provider files under a codename (`nimbus_quill`)
    is its own tier key until something names it. */
function tierOfBucketKey(key: string): string {
  return key.startsWith(OAUTH_TIER_PREFIX) ? key.slice(OAUTH_TIER_PREFIX.length) : key;
}

/** One model-scoped entry of the payload's `limits` array (issue #1839).
 *
 * Captured live on two accounts (key names and label strings only), every
 * entry has the shape
 * `{ kind, group, percent, severity, resets_at, scope, is_active }`: `kind` is
 * `session`, `weekly_all` or `weekly_scoped`, and only a scoped entry carries
 * `scope: { model: { id, display_name }, surface }`. The Fable window is the
 * `weekly_scoped` entry whose `scope.model.display_name` is "Fable" and whose
 * `id` is null. The codenamed `nimbus_quill` bucket matched neither that
 * entry's percent nor its reset on either account, so it is a separate pool
 * and never the source of Fable's line while this list names one.
 *
 * The reader stays tolerant of other spellings the provider may send
 * (`utilization` for `percent`, a top-level `model`, a `name` label, an entry
 * naming the bucket its window lives in), because nothing pins this shape.
 */
interface OauthScopedLimit {
  /** Bucket keys this entry names, matched against the payload's own keys. */
  buckets: string[];
  /** The model family this entry attributes the window to, when it names one. */
  family: string | null;
  /** The provider's human label for the window, when the entry carries one. */
  label: string | null;
  /** The entry's own window, when it carries one inline. */
  window: LimitWindow | null;
}

/** Fields a human label arrives under, most explicit first: `display_name` is
    what the provider fills for the operator, while `name` can carry a machine
    identifier (issue #1839 review). */
const OAUTH_LABEL_FIELDS: readonly string[] = ["display_name", "displayName", "label", "title", "name"];

/** A string spelled as a machine identifier (`weekly_scoped`, `nimbus_quill`,
    `claude-fable-5-1`, `fable`) rather than as words for a person to read. */
const MACHINE_IDENTIFIER = /^[a-z0-9_.:-]+$/;

function stringValues(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (depth >= 3 || !value || typeof value !== "object") return [];
  const entries = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  return entries.flatMap((item) => stringValues(item, depth + 1));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The first human label among `records`' label fields; codenames and bucket
    keys are skipped so a machine `name` never outranks a `display_name`. */
function humanLabel(records: readonly (Record<string, unknown> | null)[], bucketKeys: ReadonlySet<string>): string | null {
  for (const record of records) {
    if (!record) continue;
    for (const field of OAUTH_LABEL_FIELDS) {
      const value = record[field];
      if (typeof value !== "string") continue;
      const text = value.trim();
      if (text && !bucketKeys.has(text) && !MACHINE_IDENTIFIER.test(text)) return text;
    }
  }
  return null;
}

function scopedWindow(record: Record<string, unknown>): LimitWindow | null {
  const used = typeof record.percent === "number" ? record.percent : typeof record.utilization === "number" ? record.utilization : null;
  if (used === null || !Number.isFinite(used)) return null;
  const resets = typeof record.resets_at === "string" ? Date.parse(record.resets_at) : NaN;
  const session = [record.group, record.kind].some((value) => typeof value === "string" && value.startsWith("session"));
  return {
    usedPercent: used,
    resetsAt: Number.isFinite(resets) ? Math.round(resets / 1000) : null,
    windowMinutes: session ? SESSION_WINDOW_MINUTES : WEEKLY_WINDOW_MINUTES,
  };
}

function readScopedLimit(entry: unknown, bucketKeys: ReadonlySet<string>): OauthScopedLimit | null {
  const record = asRecord(entry);
  if (!record) return null;
  const identifiers = stringValues(record).map((value) => value.trim()).filter((value) => MACHINE_IDENTIFIER.test(value));
  /* An entry that spells a general window or an accounting pool anywhere in
     its identifiers is neither a model tier nor a pointer to one: adopting it
     would file the 5-hour window, or the OAuth-app pool, under whatever model
     it names and gate that model's spawns on it. Checked before the entry can
     contribute an inline window or a bucket attribution. */
  if (identifiers.some((value) => OAUTH_GENERAL_WINDOWS.has(value) || isAccountingPool(value))) return null;
  const buckets = [...new Set(identifiers.filter((value) => bucketKeys.has(value)))];
  const scope = asRecord(record.scope);
  const scopeModel = asRecord(scope?.model);
  const label = humanLabel([scopeModel, record], bucketKeys);
  /* The family comes from the model the entry is scoped to, and only then
     from the words of its human label ("Fable", "Fable weekly limit"). */
  const modelNames = [scopeModel?.id, scopeModel?.display_name, scope?.model, record.model, record.model_id]
    .filter((value): value is string => typeof value === "string");
  const family = [...modelNames, ...(label ? label.split(/[\s,/|()\[\]]+/) : [])]
    .map((value) => normalizeClaudeLaunchModel(value))
    .find((value) => value !== null) ?? null;
  if (!buckets.length && !family) return null;
  return { buckets, family, label, window: scopedWindow(record) };
}

/** Every model-tier window the provider meters beside `five_hour`/`seven_day`
 * (issues #1358, #1796, #1839).
 *
 * The provider sends no `seven_day_<tier>` key for the tier it meters:
 * `seven_day_opus` and `seven_day_sonnet` arrive null and there is no
 * `seven_day_fable` at all. It names the window in `limits[]` instead, as a
 * `weekly_scoped` entry scoped to a model. So `limits[]` is the source whenever
 * one of its entries names a model window: its label is the name the operator
 * reads, and the model it names is the tier key a spawn of that model is gated
 * on. Only when it names none does the bucket scan stand in: every non-null
 * top-level bucket carrying a window that is not one of the two general windows
 * and not an accounting pool.
 *
 * Rows are ordered by the name they display, so they never reshuffle between
 * reads.
 */
function oauthTierWindows(json: Record<string, unknown>): TierLimitWindow[] {
  const byBucket = new Map<string, TierLimitWindow>();
  const tierOfBucket = new Map<string, string>();
  for (const key of Object.keys(json)) {
    if (OAUTH_GENERAL_WINDOWS.has(key) || isAccountingPool(key)) continue;
    const value = json[key];
    const window = oauthWindow(value && typeof value === "object" ? value as OauthWindow : undefined, WEEKLY_WINDOW_MINUTES);
    if (!window) continue;
    const tier = tierOfBucketKey(key);
    if (!tier) continue;
    byBucket.set(tier, { ...window, tier });
    tierOfBucket.set(key, tier);
  }
  const bucketKeys = new Set([...tierOfBucket.keys(), ...tierOfBucket.values()]);
  const listed = new Map<string, TierLimitWindow>();
  const entries = Array.isArray(json.limits) ? json.limits : [];
  for (const raw of entries) {
    const entry = readScopedLimit(raw, bucketKeys);
    if (!entry) continue;
    const bucketTier = entry.buckets.map((key) => tierOfBucket.get(key) ?? key).find((tier) => byBucket.has(tier)) ?? null;
    const source = entry.window ?? (bucketTier ? byBucket.get(bucketTier)! : null);
    const tier = entry.family ?? bucketTier;
    if (!source || !tier) continue;
    const window: TierLimitWindow = {
      usedPercent: source.usedPercent,
      resetsAt: source.resetsAt,
      windowMinutes: source.windowMinutes,
      tier,
      ...(entry.label ? { label: entry.label } : {}),
    };
    // Two entries for one model: the more exhausted one is what binds a spawn.
    const prior = listed.get(tier);
    if (!prior || window.usedPercent > prior.usedPercent) listed.set(tier, window);
  }
  const tiers = listed.size ? [...listed.values()] : [...byBucket.values()];
  return tiers.sort((left, right) => claudeTierDisplayName(left.tier, left.label).localeCompare(claudeTierDisplayName(right.tier, right.label)));
}

/* -------------------------------- Codex -------------------------------- */

interface CodexWindow {
  used_percent?: unknown;
  resets_at?: unknown;
  resets_in_seconds?: unknown;
  window_minutes?: unknown;
}

interface CodexRateLimits {
  credits?: unknown;
  primary?: CodexWindow;
  secondary?: CodexWindow;
  plan_type?: unknown;
}

/** The app-server's two slots carry whichever windows the plan has, each with
    its own `windowDurationMins`; a plan with no 5-hour limit sends its weekly
    window as `primary`. Filing them by declared length (issue #606) keeps a
    weekly number off the 5h label and leaves the weekly window populated. */
export function mapAppServerRateLimits(rateLimits: AppServerRateLimits, capturedAt = Math.round(Date.now() / 1000)): EngineLimits {
  const toLimitWindow = (w: AppServerRateLimits["primary"]): LimitWindow | null =>
    w ? { usedPercent: w.usedPercent, resetsAt: w.resetsAt, windowMinutes: w.windowDurationMins } : null;
  const routed = routeWindowsByHorizon(toLimitWindow(rateLimits.primary), toLimitWindow(rateLimits.secondary), capturedAt);
  return {
    session: routed.session,
    weekly: routed.weekly,
    plan: rateLimits.planType,
    ...(rateLimits.credits ? { credits: { ...rateLimits.credits, observedAt: rateLimits.credits.observedAt ?? capturedAt } } : {}),
    capturedAt,
  };
}

/**
 * Every Codex home receives a structured app-server snapshot and a transcript
 * observation. The two are reconciled per window; an active provider exhaustion
 * remains authoritative through its reset, while ordinary conflicts use time.
 */
export async function readCodexLimits(options: {
  account?: Pick<CodexAccount, "id" | "kind" | "home" | "sessionsDir">;
  liveReader?: CodexLiveLimitsReader;
  now?: () => number;
} = {}): Promise<LimitRead> {
  const account = options.account ?? accountForSpawn();
  const clock = options.now ?? Date.now;
  const transcript = readCodexTranscriptLimits(account.sessionsDir, account.id);
  try {
    const rateLimits = await (options.liveReader ?? ((candidate) => managedCodexRuntime().readRateLimits(candidate as CodexAccount)))(account);
    const observedAt = clock() / 1000;
    const live = mapAppServerRateLimits(rateLimits, observedAt);
    // One validated projection, onto the candidate the rejection is about: the
    // transcript snapshot when it covers the rejection, otherwise the live
    // window a newer rejection belongs to.
    const transcriptProjection = transcript.data ? rejectionReading(transcript.data, transcript.rejectedAt) : null;
    const transcriptReset = transcriptProjection && transcript.data
      ? governingWindow(transcript.data)?.value.resetsAt
      : null;
    const liveReset = governingWindow(live)?.value.resetsAt;
    // When the rejection predates its transcript reset, a strictly later live
    // reset proves the provider opened a successor cycle and retired it.
    const projected = typeof transcript.rejectedAt === "number"
      && typeof transcriptReset === "number"
      && transcript.rejectedAt < transcriptReset
      && typeof liveReset === "number"
      && liveReset > transcriptReset
      ? null
      : transcriptProjection ?? rejectionReading(live, transcript.rejectedAt);
    const transcriptLimits = projected ?? transcript.data;
    const credits = live.credits ?? transcript.data?.credits;
    const retainCredits = (data: EngineLimits | null): EngineLimits | null => data && credits ? { ...data, credits } : data;
    if (!transcriptLimits) return { data: live, reason: null, source: "live" };
    const reconcile = (limits: EngineLimits) => reconcileQuotaReadings(
      { limits: live, observedAt: live.capturedAt, stale: false, source: "live" },
      { limits, observedAt: limits.capturedAt, stale: false, source: "transcript" },
      observedAt,
    );
    const reconciled = reconcile(transcriptLimits);
    const transcriptWon = quotaUsesSource(reconciled, "transcript");
    // What this read would have been without the rejection, so the cache keeps
    // a reading no projection shaped and the number an expired exhaustion
    // overrode comes back when it expires.
    const unprojected = projected ? retainCredits(transcript.data ? quotaAsEngineLimits(reconcile(transcript.data)) : live) : null;
    return {
      data: retainCredits(quotaAsEngineLimits(reconciled)),
      ...(credits ? { creditsSource: live.credits ? "live" as const : "transcript" as const } : {}),
      ...(unprojected ? { baseData: unprojected } : {}),
      reason: transcriptWon ? "transcript-reconciled" : null,
      source: transcriptWon ? "transcript" : "live",
    };
  } catch (error) {
    const detail = redactAppServerDetail(error instanceof Error ? error.message : String(error));
    const initializeTimedOut = /request timed out:\s*initialize\b/i.test(detail);
    startupDiagnostic("warn", `[limits] Codex app-server probe for ${account.id} failed: ${detail}`);
    if (transcript.data) {
      // With no probe to reconcile against, nothing downstream would retire the
      // projection, so it is served only while the exhaustion it describes is
      // still running; past that the transcript's own reading is the truth.
      const projection = rejectionReading(transcript.data, transcript.rejectedAt);
      const data = projection && exhaustionRunning(projection, clock() / 1000) ? projection : transcript.data;
      return {
        data,
        ...(data === projection ? { baseData: transcript.data } : {}),
        reason: "transcript-fallback",
        source: "transcript",
        ...(initializeTimedOut ? { backoffReason: CODEX_INITIALIZE_TIMEOUT_REASON } : {}),
      };
    }
    if (transcript.rejectedAt !== null && transcript.rejectedAt !== undefined) return {
      ...transcript,
      ...(initializeTimedOut ? { backoffReason: CODEX_INITIALIZE_TIMEOUT_REASON } : {}),
    };
    return { data: null, reason: initializeTimedOut ? CODEX_INITIALIZE_TIMEOUT_REASON : "app-server-unavailable", source: "unavailable" };
  }
}

/** Compatibility reader for legacy homes and unavailable app-server children. */
export function readCodexTranscriptLimits(sessionsDir = accountForSpawn().sessionsDir, accountId = accountForSpawn().id): LimitRead {
  let scanned = 0;
  let latest: EngineLimits | null = null;
  let rejectedAt: number | null = null;
  for (const file of latestSessionFiles(sessionsDir)) {
    scanned += 1;
    const scan = lastRateLimits(file, codexReadingOwner(file, accountId));
    if (scan.rejectedAt !== null && (rejectedAt === null || scan.rejectedAt > rejectedAt)) rejectedAt = scan.rejectedAt;
    if (scan.data && (!latest || latest.capturedAt === null || (scan.data.capturedAt !== null && scan.data.capturedAt > latest.capturedAt))) latest = scan.data;
  }
  if (latest) {
    // The rejection travels to whichever consumer projects it, so the snapshot
    // leaves here exactly as the transcript recorded it. A quota event captured
    // after the rejection is the provider's later word on the same account, so
    // the rejection stops travelling at that point.
    const newest = rejectedAt !== null && (latest.capturedAt === null || rejectedAt >= latest.capturedAt) ? rejectedAt : null;
    return { data: latest, reason: null, source: "transcript", rejectedAt: newest };
  }
  if (rejectedAt !== null) return { data: null, reason: "usage-limit-exceeded", source: "transcript", rejectedAt };
  return { data: null, reason: scanned === 0 ? "no codex session files" : `no rate_limits event in newest ${scanned} session files`, source: "unavailable" };
}

function listDesc(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort().reverse();
  } catch {
    return [];
  }
}

/** Session transcripts for one Codex account home, newest first, each with its
    mtime so callers can stop once files fall outside their window. */
function* sessionFiles(sessionsDir: string, max: number): Generator<{ p: string; m: number }> {
  let yielded = 0;
  for (const year of listDesc(sessionsDir)) {
    for (const month of listDesc(path.join(sessionsDir, year))) {
      for (const day of listDesc(path.join(sessionsDir, year, month))) {
        const dir = path.join(sessionsDir, year, month, day);
        const entries: { p: string; m: number }[] = [];
        for (const name of listDesc(dir)) {
          if (!name.endsWith(".jsonl")) continue;
          const p = path.join(dir, name);
          try {
            entries.push({ p, m: fs.statSync(p).mtimeMs });
          } catch {
            /* vanished mid-scan */
          }
        }
        entries.sort((a, b) => b.m - a.m);
        for (const entry of entries) {
          yield entry;
          if (++yielded >= max) return;
        }
      }
    }
  }
}

function latestDayDirs(sessionsDir: string, max: number): string[] {
  const dirs: string[] = [];
  for (const year of listDesc(sessionsDir)) {
    for (const month of listDesc(path.join(sessionsDir, year))) {
      for (const day of listDesc(path.join(sessionsDir, year, month))) {
        dirs.push(path.join(sessionsDir, year, month, day));
        if (dirs.length >= max) return dirs;
      }
    }
  }
  return dirs;
}

function dayDirFromSessionId(sessionsDir: string, sessionId: string): string | null {
  const match = /^([0-9a-f]{8})-([0-9a-f]{4})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(sessionId);
  if (!match) return null;
  const startedAt = Number.parseInt(match[1] + match[2], 16);
  if (!Number.isFinite(startedAt)) return null;
  const date = new Date(startedAt);
  if (Number.isNaN(date.getTime())) return null;
  return path.join(
    sessionsDir,
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  );
}

/** Recent prompt history is a bounded index of active session ids. It keeps a
    long-running transcript discoverable after newer start-date buckets exist. */
function recentHistorySessionFiles(sessionsDir: string): string[] {
  const text = readTail(path.join(path.dirname(sessionsDir), "history.jsonl"), TAIL_BYTES);
  if (!text) return [];
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"session_id"')) continue;
    try {
      const row = JSON.parse(line) as { session_id?: unknown };
      if (typeof row.session_id !== "string" || seen.has(row.session_id)) continue;
      seen.add(row.session_id);
      const dir = dayDirFromSessionId(sessionsDir, row.session_id);
      if (!dir) continue;
      const name = listDesc(dir).find((candidate) => candidate.endsWith(`${row.session_id}.jsonl`));
      if (name) files.push(path.join(dir, name));
      if (seen.size >= MAX_FILES) break;
    } catch {
      /* the first history line can be a partial tail record */
    }
  }
  return files;
}

function latestSessionFiles(sessionsDir: string): string[] {
  const candidates = new Set(recentHistorySessionFiles(sessionsDir));
  for (const dir of latestDayDirs(sessionsDir, MAX_RECENT_SESSION_DAYS)) {
    for (const name of listDesc(dir).filter((file) => file.endsWith(".jsonl")).slice(0, MAX_FILES)) candidates.add(path.join(dir, name));
  }
  const entries: { p: string; m: number }[] = [];
  for (const p of candidates) {
    try {
      entries.push({ p, m: fs.statSync(p).mtimeMs });
    } catch {
      /* vanished mid-scan */
    }
  }
  return entries
    .sort((a, b) => b.m - a.m || b.p.localeCompare(a.p))
    .slice(0, MAX_FILES)
    .map((entry) => entry.p);
}

function readTail(file: string, bytes: number): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function isCodexUsageLimitInfo(value: unknown): boolean {
  return value === "usage_limit" || value === "usage_limit_exceeded";
}

/** A directory, plan label or continuity copy cannot prove who paid for a
 * reading. Only an exact generation path with verified host custody, within
 * the immutable account/artifact binding recorded when its verified host was
 * committed, within that generation's lifetime, can attribute a transcript
 * event. An unverified rebind quarantines that entire custody interval: its
 * endedAt records discovery, which cannot prove when the account changed.
 * Inventory's current path/account cannot restore that proof. */
function codexReadingOwner(file: string, accountId: string): (at: number) => boolean {
  try {
    const conversation = agentRegistry().conversationForPath(file);
    if (conversation?.engine !== "codex") return () => false;
    const generations = conversation.generations;
    return at => {
      if (!Number.isFinite(at)) return false;
      const owners = generations.filter(g => g.path === file && g.host?.kind === "codex-app-server"
        && g.quotaCustody?.artifactPath === file
        && g.accountId === g.quotaCustody.accountId && g.quotaCustody.endedAt === undefined
        && Date.parse(g.createdAt) <= at && Date.parse(g.host.verifiedAt) <= at
        && (g.archivedAt === null || Date.parse(g.archivedAt) > at));
      return owners.length === 1 && owners[0]?.quotaCustody?.accountId === accountId;
    };
  } catch {
    return () => false;
  }
}

function lastRateLimits(file: string, owns: (at: number) => boolean): { data: EngineLimits | null; rejectedAt: number | null } {
  const text = readTail(file, TAIL_BYTES);
  if (!text) return { data: null, rejectedAt: null };
  const lines = text.split("\n");
  let data: EngineLimits | null = null;
  let rejectedAt: number | null = null;
  let credits: ReturnType<typeof paidCredits>;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"rate_limits"') && !line.includes('"usage_limit')) continue;
    try {
      const row = JSON.parse(line) as {
        timestamp?: unknown;
        payload?: { rate_limits?: CodexRateLimits; codex_error_info?: unknown; error?: { codex_error_info?: unknown } };
      };
      const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
      const capturedAt = Number.isFinite(ts) ? ts / 1000 : null;
      if (!owns(ts)) continue;
      if (isCodexUsageLimitInfo(row.payload?.codex_error_info) || isCodexUsageLimitInfo(row.payload?.error?.codex_error_info)) {
        if (capturedAt !== null && (rejectedAt === null || capturedAt > rejectedAt)) rejectedAt = capturedAt;
        continue;
      }
      const rl = row.payload?.rate_limits;
      if (!rl) continue;
      credits ??= paidCredits(rl.credits, capturedAt);
      const routed = routeWindowsByHorizon(codexWindow(rl.primary, capturedAt), codexWindow(rl.secondary, capturedAt), capturedAt);
      // Codex also emits `rate_limits` events carrying no windows at all (other
      // limit families, e.g. credit balances). They say nothing about the
      // account's quota, so keep looking back for one that does.
      if (!routed.session && !routed.weekly) continue;
      if (!data || data.capturedAt === null || (capturedAt !== null && capturedAt > data.capturedAt)) {
        data = {
          session: routed.session,
          weekly: routed.weekly,
          plan: typeof rl.plan_type === "string" ? rl.plan_type : null,
          ...(paidCredits(rl.credits) ? { credits: paidCredits(rl.credits) } : {}),
          capturedAt,
        };
      }
    } catch {
      /* first line of the tail chunk is usually cut mid-JSON */
    }
  }
  return { data: data && credits ? { ...data, credits } : data, rejectedAt };
}

function governingWindow(limits: EngineLimits): { key: "session" | "weekly"; value: LimitWindow } | null {
  return (["session", "weekly"] as const)
    .flatMap((key) => limits[key] ? [{ key, value: limits[key]! }] : [])
    .sort((left, right) => right.value.usedPercent - left.value.usedPercent || left.key.localeCompare(right.key))[0] ?? null;
}

/** A rejection is evidence about the quota window that was open when the
    provider issued it, whose interval is `[resetsAt - windowMinutes, resetsAt]`.
    Projecting one onto a candidate window it predates would synthesize an
    exhaustion from a cycle that has since reset and override a truthful live
    reading, so an out-of-interval rejection is stale evidence. A rejection
    issued after the candidate's reset belongs to the cycle that opened there —
    the candidate is simply the older word — and stays usable through that
    successor's length, with its reset unknown. Each bound the window does not
    declare — an unknown reset, or a length absent from a snapshot cached before
    issue #606 — is one the rejection is not tested against, leaving the
    existing behavior for that side. */
function rejectionWithinWindow(limits: EngineLimits, rejectedAt: number): boolean {
  const window = governingWindow(limits)?.value;
  if (!window) return false;
  if (window.resetsAt === null) return true;
  if (typeof window.windowMinutes !== "number") return rejectedAt <= window.resetsAt;
  const windowSeconds = window.windowMinutes * 60;
  return rejectedAt >= window.resetsAt - windowSeconds && rejectedAt < window.resetsAt + windowSeconds;
}

/** The one place a provider rejection becomes a quota reading. Every consumer
    projects through here, so a rejection is validated against the window it is
    about exactly once; `null` means this rejection says nothing about the
    candidate and the candidate stands as read. */
function rejectionReading(limits: EngineLimits, rejectedAt: number | null | undefined): EngineLimits | null {
  if (rejectedAt === null || rejectedAt === undefined) return null;
  if (!rejectionWithinWindow(limits, rejectedAt)) return null;
  return applyTranscriptRejection(limits, rejectedAt);
}

/** Whether a projection still describes a running exhaustion at `nowSeconds`:
    through a reset the provider named, or for one window length when the
    rejection erased it. A projection past that is history, not the account's
    current state, and must not be presented as a live transcript reading. */
function exhaustionRunning(limits: EngineLimits, nowSeconds: number): boolean {
  const governing = governingWindow(limits);
  if (!governing || governing.value.usedPercent < 100) return false;
  const window = governing.value;
  if (window.resetsAt !== null) return window.resetsAt > nowSeconds;
  if (window.observedAt === null || window.observedAt === undefined) return true;
  // A window that declares no length still has the horizon of the key it is
  // filed under, which is the longest an exhaustion observed in it can run.
  const windowMinutes = typeof window.windowMinutes === "number"
    ? window.windowMinutes
    : governing.key === "weekly" ? WEEKLY_WINDOW_MINUTES : SESSION_WINDOW_MINUTES;
  return nowSeconds - window.observedAt < windowMinutes * 60;
}

function applyTranscriptRejection(limits: EngineLimits, rejectedAt: number): EngineLimits {
  const governing = governingWindow(limits);
  if (!governing) return limits;
  const resetsAt = governing.value.resetsAt !== null && governing.value.resetsAt <= rejectedAt
    ? null
    : governing.value.resetsAt;
  const data: EngineLimits = {
    ...limits,
    [governing.key]: { ...governing.value, usedPercent: 100, resetsAt, observedAt: rejectedAt, source: "transcript" },
  };
  const observed = [data.session?.observedAt, data.weekly?.observedAt]
    .filter((value): value is number => value !== null && value !== undefined);
  return { ...data, capturedAt: observed.length ? Math.min(...observed) : rejectedAt };
}

function codexWindow(w: CodexWindow | undefined, capturedAt: number | null): LimitWindow | null {
  if (!w || typeof w.used_percent !== "number") return null;
  let resetsAt: number | null = null;
  if (typeof w.resets_at === "number") resetsAt = w.resets_at;
  else if (typeof w.resets_in_seconds === "number" && capturedAt !== null) resetsAt = capturedAt + w.resets_in_seconds;
  return {
    usedPercent: w.used_percent,
    resetsAt,
    windowMinutes: typeof w.window_minutes === "number" ? w.window_minutes : null,
    observedAt: capturedAt,
  };
}

/* ----------------------------- Burndown series ----------------------------- */

/** Newest files to scan for the weekly series — a backstop far above a normal
    week's worth of Codex sessions. */
const SERIES_MAX_FILES = 400;
/** Whole-file read cap; larger transcripts fall back to a tail read. */
const SERIES_MAX_BYTES = 8 * 1024 * 1024;

function windowSecondsOf(w: LimitWindow | null): number | null {
  if (w && typeof w.windowMinutes === "number" && w.windowMinutes > 0) return Math.round(w.windowMinutes * 60);
  return null;
}

function readAll(file: string): string | null {
  try {
    if (fs.statSync(file).size > SERIES_MAX_BYTES) return readTail(file, SERIES_MAX_BYTES);
    return fs.readFileSync(file, "utf8");
  } catch {
    return readTail(file, SERIES_MAX_BYTES);
  }
}

export interface CodexTranscriptSeries {
  /** Each sample carries the reset moment its event named, when it named one. */
  session: StoredLimitSample[];
  weekly: StoredLimitSample[];
  /** Times of the owned `usage_limit` refusals, oldest first. */
  limitEvents: number[];
  /** Window definition from the newest event, for the ideal diagonal. */
  sessionWindowSeconds: number | null;
  weeklyWindowSeconds: number | null;
  sessionResetsAt: number | null;
  weeklyResetsAt: number | null;
}

/** All `rate_limits` events across the Codex session transcripts touched since
    `sinceUnix`, reconstructing the weekly/5h remaining-quota curves retroactively
    so the chart is populated on first open. Files whose mtime predates the
    window are skipped unread; the newest event fixes each window's diagonal. */
export function collectCodexRateLimitSeries(sessionsDir: string, sinceUnix: number, accountId: string): CodexTranscriptSeries {
  const session: StoredLimitSample[] = [];
  const weekly: StoredLimitSample[] = [];
  const limitEvents = new Set<number>();
  const seen = new Set<number>();
  let latestT = -Infinity;
  let sessionWindowSeconds: number | null = null;
  let weeklyWindowSeconds: number | null = null;
  let sessionResetsAt: number | null = null;
  let weeklyResetsAt: number | null = null;
  for (const { p, m } of sessionFiles(sessionsDir, SERIES_MAX_FILES)) {
    if (m / 1000 < sinceUnix) continue;
    const owns = codexReadingOwner(p, accountId);
    const text = readAll(p);
    if (!text) continue;
    for (const line of text.split("\n")) {
      if (!line.includes('"rate_limits"') && !line.includes('"usage_limit')) continue;
      try {
        const row = JSON.parse(line) as {
          timestamp?: unknown;
          payload?: { rate_limits?: CodexRateLimits; codex_error_info?: unknown; error?: { codex_error_info?: unknown } };
        };
        const ts = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
        // A refusal is the provider saying a limit was hit. It passes the same
        // custody check as a reading, so a foreign account's refusal never marks this one.
        if (isCodexUsageLimitInfo(row.payload?.codex_error_info) || isCodexUsageLimitInfo(row.payload?.error?.codex_error_info)) {
          if (Number.isFinite(ts) && owns(ts) && Math.round(ts / 1000) >= sinceUnix) limitEvents.add(Math.round(ts / 1000));
          continue;
        }
        const rl = row.payload?.rate_limits;
        if (!rl) continue;
        if (!Number.isFinite(ts) || !owns(ts)) continue;
        const t = Math.round(ts / 1000);
        if (t < sinceUnix || seen.has(t)) continue;
        // Each event's windows go to the horizon their own `window_minutes`
        // names, so a plan that reports only a weekly window backfills the
        // weekly curve instead of the 5h one (issue #606).
        const routed = routeWindowsByHorizon(codexWindow(rl.primary, t), codexWindow(rl.secondary, t), t);
        // A windowless event (another limit family) contributes no sample, and
        // must not become the newest event that fixes the window definitions.
        if (!routed.session && !routed.weekly) continue;
        seen.add(t);
        if (routed.session) session.push(storedSample(t, routed.session));
        if (routed.weekly) weekly.push(storedSample(t, routed.weekly));
        if (t > latestT) {
          latestT = t;
          if (routed.session) { sessionResetsAt = routed.session.resetsAt; sessionWindowSeconds = windowSecondsOf(routed.session); }
          if (routed.weekly) { weeklyResetsAt = routed.weekly.resetsAt; weeklyWindowSeconds = windowSecondsOf(routed.weekly); }
        }
      } catch {
        /* partial or non-JSON line */
      }
    }
  }
  session.sort((a, b) => a.t - b.t);
  weekly.sort((a, b) => a.t - b.t);
  return {
    session, weekly, limitEvents: [...limitEvents].sort((a, b) => a - b),
    sessionWindowSeconds, weeklyWindowSeconds, sessionResetsAt, weeklyResetsAt,
  };
}

/** Transcript backfills are synchronous, so an account's panel rows share one
    scan for a minute. Keep the cache small because it lives in the Viewer. */
const CODEX_SERIES_CACHE_MS = 60_000;
const CODEX_SERIES_CACHE_MAX = 32;
const codexSeriesCache = new Map<string, { at: number; series: CodexTranscriptSeries }>();

export function resetCodexSeriesCacheForTests(): void {
  codexSeriesCache.clear();
}

function cachedCodexRateLimitSeries(sessionsDir: string, sinceUnix: number, accountId: string, now = Date.now()): CodexTranscriptSeries {
  const key = `${accountId}\0${sessionsDir}`;
  const cached = codexSeriesCache.get(key);
  if (cached && now - cached.at < CODEX_SERIES_CACHE_MS) {
    // Refresh insertion order so the bounded map evicts the least recently used account.
    codexSeriesCache.delete(key);
    codexSeriesCache.set(key, cached);
    return cached.series;
  }
  const series = collectCodexRateLimitSeries(sessionsDir, sinceUnix, accountId);
  codexSeriesCache.delete(key);
  codexSeriesCache.set(key, { at: now, series });
  while (codexSeriesCache.size > CODEX_SERIES_CACHE_MAX) {
    const oldest = codexSeriesCache.keys().next().value;
    if (oldest === undefined) break;
    codexSeriesCache.delete(oldest);
  }
  return series;
}

export { buildSeries };

export function buildEngineBurndown(
  engine: EngineName,
  accountId: string,
  limits: EngineLimits | null,
  now: number,
  backfill: CodexTranscriptSeries | null,
  options: {
    fiveHourGrid?: boolean;
    /** The reading the 5-hour grid and its hits may use, when it differs from
        `limits`: the read before a provider refusal was projected onto it. */
    gridEvidence?: EngineLimits | null;
  } = {},
): EngineBurndown {
  const liveAt = limits?.capturedAt ?? null;
  const forwardRead = new Map<WindowKey, StoredLimitSample[]>();
  const forward = (window: WindowKey) => {
    let samples = forwardRead.get(window);
    if (!samples) { samples = historySamples(engine, accountId, window, now); forwardRead.set(window, samples); }
    return samples;
  };
  // Only a snapshot that reports some window is evidence about horizons: it
  // shows what the plan has, so a horizon missing from it is one the plan does
  // not report. A snapshot with no windows at all (a failed read, or a
  // transcript event from another limit family) says nothing, and its windows
  // fall through to the ordinary series so existing history still charts.
  const snapshotNamesAWindow = Boolean(limits?.session || limits?.weekly);
  const seriesFor = (
    key: WindowKey,
    backfillSamples: LimitSample[],
    backfillWindowSeconds: number | null,
    backfillResetsAt: number | null,
  ): BurndownSeries => {
    const live = limits?.[key] ?? null;
    const windowSeconds = windowSecondsOf(live) ?? backfillWindowSeconds ?? WINDOW_SECONDS[key];
    // A plan that reports no window of this horizon has nothing to chart: the
    // forward history under this key predates the horizon fix (issue #606) and
    // belongs to the other window, so it is not drawn here. The panel names
    // that reason rather than claiming there is no history at all.
    if (snapshotNamesAWindow && !live && backfillSamples.length === 0) {
      return { windowStart: null, resetsAt: null, windowSeconds, samples: [], windowUnreported: true };
    }
    return buildSeries(forward(key), backfillSamples, live, now, windowSeconds, backfillResetsAt, liveAt);
  };
  const session = seriesFor("session", backfill?.session ?? [], backfill?.sessionWindowSeconds ?? null, backfill?.sessionResetsAt ?? null);
  const weekly = seriesFor("weekly", backfill?.weekly ?? [], backfill?.weeklyWindowSeconds ?? null, backfill?.weeklyResetsAt ?? null);
  // The 5-hour grid is for the chart panel only: a sparkline read never pays for it.
  if (!options.fiveHourGrid || weekly.windowUnreported || weekly.windowStart === null || weekly.resetsAt === null) return { session, weekly };
  /* The grid and its hits stand on observations only. A provider refusal
     projected onto the reading (a governing window set to 100% at the refusal)
     is no reading: it would add a «reading 100%» source to the refusal the
     backfill already names. The curve above keeps drawing what the footer
     shows; the grid takes the read from before the projection and, for Codex,
     no window the transcript supplied, because the backfill holds every
     transcript reading at its own moment and a projection carries that source. */
  const evidence = options.gridEvidence !== undefined ? options.gridEvidence : limits;
  const evidenceAt = evidence?.capturedAt ?? liveAt;
  const observedPoint = (key: WindowKey): StoredLimitSample[] => {
    const window = evidence?.[key] ?? null;
    if (!window || typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) return [];
    if (engine === "codex" && window.source === "transcript") return [];
    return [storedSample(Math.min(Math.round(window.observedAt ?? evidenceAt ?? now), now), window)];
  };
  const liveSessionSample = observedPoint("session");
  const grid = fiveHourGrid({
    session: [...forward("session"), ...(backfill?.session ?? []), ...liveSessionSample],
    weekly: mergeSamples(forward("weekly"), backfill?.weekly ?? [], observedPoint("weekly")),
    limitEvents: backfill?.limitEvents ?? [],
    from: weekly.windowStart,
    to: weekly.resetsAt,
    windowSeconds: session.windowSeconds,
    now,
    sessionReported: liveSessionSample.length > 0 || Boolean(limits?.session),
  });
  return { session, weekly: { ...weekly, fiveHour: grid.fiveHour, hits: grid.hits } };
}

/** The read the cache keeps beside `served` when `served` is the cached read:
    for a reading a provider refusal was projected onto, the reading from
    before the projection. Undefined when the cache holds another read. */
function unprojectedRead(engine: EngineName, accountId: string, served: EngineLimits | null): EngineLimits | null | undefined {
  const entry = lastCache(engine, accountId);
  if (!served || !entry || entry.data !== served || entry.baseData === undefined) return undefined;
  return entry.baseData;
}

/** Burndown history for both engines. Reads the current live snapshot (which
    also records a forward sample), merges the persisted poll history, and
    backfills the Codex curve from transcripts so it is never empty. */
export async function readBurndown(options: { codexLiveReader?: CodexLiveLimitsReader; transcriptBackfill?: boolean; cacheNow?: number; fiveHourGrid?: boolean } = {}): Promise<BurndownPayload> {
  const payload = await readLimits(options);
  const now = Math.round(Date.now() / 1000);
  const since = now - RETENTION_S;
  const claude = payload.claudeAccountId
    ? buildEngineBurndown("claude", payload.claudeAccountId, payload.claude, now, null, { fiveHourGrid: options.fiveHourGrid, gridEvidence: unprojectedRead("claude", payload.claudeAccountId, payload.claude) })
    : null;
  let codex: EngineBurndown | null = null;
  const codexAccount = payload.codexAccountId ? listedAccount(() => accountForSpawn(payload.codexAccountId)) : null;
  if (payload.codexAccountId && codexAccount) {
    const backfill = options.transcriptBackfill === false ? null : cachedCodexRateLimitSeries(codexAccount.sessionsDir, since, codexAccount.id, options.cacheNow);
    codex = buildEngineBurndown("codex", payload.codexAccountId, payload.codex, now, backfill, {
      fiveHourGrid: options.fiveHourGrid && backfill !== null,
      gridEvidence: unprojectedRead("codex", payload.codexAccountId, payload.codex),
    });
  }
  return {
    claude,
    codex,
    claudeAccountId: payload.claudeAccountId,
    codexAccountId: payload.codexAccountId,
    historySince: historySince(),
  };
}

/** Burndown history for one named account of an engine, or null when the engine
    lists no such account. Full chart reads use {@link readBurndown} for the
    active account and add Codex transcript backfill. Stored-only reads, used by
    row sparklines, use persisted history plus the registry's latest observation
    for every account and do not read transcripts. The id is only a lookup key,
    never part of a path. */
export async function readAccountBurndown(engine: "claude" | "codex", accountId: string, options: { transcriptBackfill?: boolean; cacheNow?: number } = {}): Promise<BurndownPayload | null> {
  const codexAccount = engine === "codex" ? listedAccount(() => accountForSpawn(accountId)) : null;
  if (engine === "codex" ? !codexAccount || codexAccount.id !== accountId : !listClaudeAccounts().some((account) => account.id === accountId)) return null;
  const activeId = engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId();
  if (activeId === accountId && options.transcriptBackfill !== false) {
    const payload = await readBurndown({ ...options, fiveHourGrid: true });
    return (engine === "claude" ? payload.claudeAccountId : payload.codexAccountId) === accountId ? payload : null;
  }
  const now = Math.round(Date.now() / 1000);
  const observation = agentRegistry().quotaObservations(engine).find((row) => row.accountId === accountId) ?? null;
  const observedAt = observation ? Date.parse(observation.observedAt) / 1000 : NaN;
  const live: EngineLimits | null = observation?.limits
    ? { ...observation.limits, capturedAt: observation.limits.capturedAt ?? (Number.isFinite(observedAt) ? Math.round(observedAt) : null) }
    : null;
  const backfill = codexAccount && options.transcriptBackfill !== false
    ? cachedCodexRateLimitSeries(codexAccount.sessionsDir, now - RETENTION_S, codexAccount.id, options.cacheNow)
    : null;
  // A full read is the chart panel's, so it carries the 5-hour grid; a stored-only read feeds a sparkline and does not.
  const series = buildEngineBurndown(engine, accountId, live, now, backfill, { fiveHourGrid: options.transcriptBackfill !== false });
  return {
    claude: engine === "claude" ? series : null,
    codex: engine === "codex" ? series : null,
    claudeAccountId: engine === "claude" ? accountId : null,
    codexAccountId: engine === "codex" ? accountId : null,
    historySince: historySince(),
  };
}
