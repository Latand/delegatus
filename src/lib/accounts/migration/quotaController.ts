import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { setTimeout as delay } from "node:timers/promises";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { retainCreditGuardEvidence } from "@/lib/accounts/creditGuard";
import fs from "node:fs";
import path from "node:path";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";

import { activeClaudeAccountId, listClaudeAccounts, listClaudeAccountsAsync, listSavedClaudeProviderModels, readClaudeProviderToken, UnsafeClaudeHomeError, type ClaudeAccount } from "@/lib/accounts/claude";
import { realClaudeLoginPorts } from "@/lib/accounts/claudeLogin";
import { readProviderMessageHealth } from "@/lib/accounts/claudeProviderHealth";
import { accountProbeIdentity, claudeProbeCredentialIdentityAsync, withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { activeCodexAccountId, listCodexAccounts, type CodexAccount } from "@/lib/accounts/codex";
import { activeCopilotAccountId, copilotSignedInUser, listCopilotAccounts, type CopilotAccount } from "@/lib/accounts/copilot";
import { activeAntigravityAccountId, listAntigravityAccounts, type AntigravityAccount } from "@/lib/accounts/antigravity";
import { managedCodexRuntime, type CodexQuotaProbe } from "@/lib/accounts/codexRuntime";
import type { AppServerResetCredits } from "@/lib/accounts/codexAppServer";
import { agentRegistry, RegistryWriterBusyError, type AgentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { logQuotaEvent } from "@/lib/events";
import { providerThrottleAdmission } from "@/lib/limitsThrottle";
import { claudeProbeDeferred, adoptClaudeLimitsSnapshot, readClaudeAccountLimits, readCodexLimits } from "@/lib/limits";
import { readCopilotTranscriptLimits } from "@/lib/limits/copilotTranscriptLimits";
import { antigravityObservationEventSec, isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";
import { readAntigravityTranscriptLimits } from "@/lib/limits/antigravityTranscriptLimits";
import { recordLimitSamples } from "@/lib/limitsHistoryStore";
import { LIMITS_REAUTH_REQUIRED_REASON, modelTierWindows, type LimitWindow } from "@/lib/types";

import type { DurableQuotaObservation } from "./contracts";
import { codexSignOutConfirmed, QUOTA_RETRY_MS, RECENT_LAUNCH_MS, failedQuotaReading, quotaPollMinutes, quotaWindowTime, type QuotaEngine, type QuotaObservation, type QuotaResetCredits } from "./quotaPolicy";

type QuotaAccount = ClaudeAccount | CodexAccount | CopilotAccount | AntigravityAccount;

export interface QuotaProbePort {
  list(engine: QuotaEngine): QuotaAccount[];
  listAsync?(engine: QuotaEngine, only?: ReadonlySet<string>): Promise<QuotaAccount[]> | undefined;
  active(engine: QuotaEngine): string;
  /** Optional backend-aware credential fingerprint; evaluated outside the lease. */
  credentialIdentity?(engine: QuotaEngine, account: QuotaAccount): string | null | Promise<string | null>;
  probe(engine: QuotaEngine, account: QuotaAccount, now: number, options?: QuotaProbeOptions): Promise<QuotaObservation>;
}

export interface QuotaProbeOptions {
  /** An operator asked for this read (#1418): skip the shared snapshot's
      fresh-read and backoff rests. */
  force?: boolean;
  /** A passed reset skips positive cache entries only. */
  reset?: boolean;
  /** Live requests measure provider waits from the response. */
  responseClock?: () => number;
  /** Publish the shared cache only after the account passes revalidation. */
  stageSnapshot?: (publish: () => void) => void;
}

/** The durable projection of a reset-credit summary (issue #1373): the count
    and the soonest expiry among the available credits. Opaque credit ids stop
    here. */
export function quotaResetCreditsFrom(summary: AppServerResetCredits | null): QuotaResetCredits | null {
  if (!summary) return null;
  const expiries = (summary.credits ?? [])
    .filter((credit) => credit.status === "available" && credit.expiresAt !== null)
    .map((credit) => credit.expiresAt as number);
  return { availableCount: summary.availableCount, expiresAt: expiries.length ? Math.min(...expiries) : null };
}

/** One Codex app-server probe reconciled into the observation the registry
    keeps. Shared by the periodic controller tick, the operator's per-account
    re-read (#1418) and the post-redemption re-read (#1373), so every path
    records a reading of the same shape and provenance. */
export async function codexObservationFromProbe(account: CodexAccount, probe: CodexQuotaProbe, now: number): Promise<QuotaObservation> {
  const limits = await readCodexLimits({
    account,
    liveReader: async () => probe.rateLimits,
    now: () => now,
  });
  return {
    engine: "codex",
    accountId: account.id,
    authenticated: probe.authenticated,
    authCheckedAt: now,
    limits: limits.data,
    creditsSource: limits.creditsSource,
    provenance: {
      source: limits.source,
      reason: probe.authenticated ? limits.reason : "unsupported-account-type",
      staleSince: null,
    },
    observedAt: now,
    envelope: probe.envelope,
    resetCredits: quotaResetCreditsFrom(probe.resetCredits),
    ...(probe.limitReached === undefined ? {} : { limitReached: probe.limitReached }),
  };
}

/** The registry's record of one observation. */
export function durableQuotaObservation(observation: QuotaObservation, bootId: string): DurableQuotaObservation {
  return {
    engine: observation.engine,
    accountId: observation.accountId,
    authenticated: observation.authenticated,
    authCheckedAt: observation.authenticated === null
      ? null
      : new Date(observation.authCheckedAt ?? observation.observedAt).toISOString(),
    ...(observation.engine === "codex" && observation.authenticated === false ? { confirmedSignOut: true } : {}),
    limits: observation.limits,
    provenance: observation.provenance,
    observedAt: new Date(observation.observedAt).toISOString(),
    bootId,
    resetCredits: observation.resetCredits ?? null,
    ...(observation.limitReached === undefined ? {} : { limitReached: observation.limitReached }),
    ...(observation.limitReached === undefined ? {} : {
      limitReachedObservedAt: new Date(observation.observedAt).toISOString(),
      limitReachedSource: observation.provenance.source,
    }),
    ...(observation.lastQuotaEventAt === undefined ? {} : { lastQuotaEventAt: observation.lastQuotaEventAt }),
  };
}

/** An omitted Claude window keeps its own observation time and provenance. */
export function reconcileClaudeQuota(observation: QuotaObservation, previous: DurableQuotaObservation | undefined,
  bootId: string, now = observation.authCheckedAt ?? observation.observedAt): DurableQuotaObservation {
  const incoming = durableQuotaObservation(observation, bootId);
  const previousAt = Date.parse(previous?.observedAt ?? "");
  if (previous && (previousAt > now || Date.parse(previous.authCheckedAt ?? "") > now || (previous.failedPollAt ?? 0) > now)) return previous;
  const reason = incoming.provenance.reason;
  const wait = providerThrottleAdmission(previous?.provenance, now);
  const outstanding = wait ? { providerRetryAt: wait.retryAt, retryAt: wait.retryAt, throttleAt: previous?.provenance.throttleAt } : {};
  // A 401 can arrive with the last cached windows and a successful CLI status.
  if (reason === LIMITS_REAUTH_REQUIRED_REASON || reason === "credential-identity-changed"
    || reason === "credentials absent" || reason === "credentials missing access token") {
    const at = new Date(now).toISOString();
    return { ...incoming, authenticated: false, limits: null, observedAt: at, authCheckedAt: at,
      provenance: { source: "unavailable", reason, staleSince: null, ...outstanding } };
  }
  if (incoming.authenticated === false) return { ...incoming, provenance: { ...incoming.provenance, ...outstanding } };
  if (incoming.limitReached || reason === "provider limits unknown") return incoming;
  if (!previous) return incoming;
  const older = observation.observedAt < previousAt;
  if (older || observation.authenticated !== true || observation.provenance.source !== "live"
    || !incoming.limits || !(incoming.limits.session || incoming.limits.weekly || modelTierWindows(incoming.limits).length)) {
    return failedQuotaReading(previous, now, reason ?? (older ? "quota-probe-older" : "quota-probe-empty"), observation.provenance);
  }
  if (observation.observedAt === previousAt && now > previousAt) return previous;
  if (!previous.limits) return incoming;
  const windows = { ...incoming.limits };
  for (const key of ["session", "weekly"] as const) {
    const retained = previous.limits[key];
    if (!windows[key] && retained) windows[key] = { ...retained,
      observedAt: quotaWindowTime(retained, previousAt) / 1000, source: retained.source ?? previous.provenance.source };
  }
  return { ...incoming, limits: windows };
}

type ObservedCodexWindow = LimitWindow & { observedAt: number };

function codexWindow(row: DurableQuotaObservation, key: "session" | "weekly"): ObservedCodexWindow | null {
  const value = row.limits?.[key];
  return value ? { ...value, observedAt: quotaWindowTime(value, Date.parse(row.observedAt)) / 1_000,
    source: value.source ?? row.provenance.source } : null;
}

function newerCodexWindow(preferred: ObservedCodexWindow | null, alternate: ObservedCodexWindow | null): ObservedCodexWindow | null {
  if (!preferred || !alternate) return preferred ?? alternate;
  if (alternate.observedAt > preferred.observedAt
    || (alternate.observedAt === preferred.observedAt && alternate.source === "live" && preferred.source !== "live")) return alternate;
  return preferred;
}

/** Reconcile under writer admission, where both refresh paths can see the latest row. */
export function reconcileCodexQuota(
  observation: QuotaObservation,
  previous: DurableQuotaObservation | undefined,
  bootId: string,
): DurableQuotaObservation {
  const incoming = durableQuotaObservation(observation, bootId);
  if (!previous) return incoming;

  const hasPreviousQuota = previous.limits || previous.provenance.source === "live" || previous.limitReached === true;
  const previousQuotaAt = Date.parse(previous.observedAt);
  const keepQuota = hasPreviousQuota && (observation.observedAt < previousQuotaAt
    || (observation.observedAt === previousQuotaAt && observation.provenance.source === "transcript"
      && observation.authenticated === null));
  const previousAuthAt = Date.parse(previous.authCheckedAt ?? "");
  const keepAuth = Number.isFinite(previousAuthAt) && typeof previous.authenticated === "boolean"
    && (incoming.authenticated === null || Date.parse(incoming.authCheckedAt ?? "") < previousAuthAt);

  const auth = keepAuth ? previous : incoming;
  const quota = keepQuota ? previous : incoming;
  const alternate = keepQuota ? incoming : previous;
  const next = {
    ...quota,
    authenticated: auth.authenticated,
    authCheckedAt: auth.authCheckedAt,
  };
  if (auth.authenticated === false) next.confirmedSignOut = codexSignOutConfirmed(auth);
  else delete next.confirmedSignOut;

  // A partial reading can update either window without re-dating its peer.
  if (quota.limits && (incoming.provenance.source === "live" || incoming.provenance.source === "transcript")) {
    const session = codexWindow(quota, "session");
    const weekly = codexWindow(quota, "weekly");
    const mergedSession = newerCodexWindow(session, codexWindow(alternate, "session"));
    const mergedWeekly = newerCodexWindow(weekly, codexWindow(alternate, "weekly"));
    if (mergedSession !== session || mergedWeekly !== weekly) {
      next.limits = { ...quota.limits, session: mergedSession, weekly: mergedWeekly };
    }
  }
  if (!keepQuota) {
    const prior = previous.limits && { ...previous.limits,
      session: codexWindow(previous, "session"), weekly: codexWindow(previous, "weekly") };
    const authenticated = observation.authenticated === true;
    next.limits = retainCreditGuardEvidence(prior, next.limits, {
      windows: authenticated && observation.provenance.source === "live",
      credits: authenticated && (observation.creditsSource ?? observation.provenance.source) === "live",
    });
  }
  if (!keepQuota && observation.provenance.source === "live") {
    if (incoming.limitReached === undefined) {
      delete next.limitReached;
      delete next.limitReachedObservedAt;
      delete next.limitReachedSource;
    }
  } else if (previous.limitReached === true && incoming.limitReached === undefined) {
    next.limitReached = true;
    next.limitReachedObservedAt = previous.limitReachedObservedAt ?? previous.observedAt;
    next.limitReachedSource = previous.limitReachedSource ?? previous.provenance.source;
  }
  if (next.limits && (next.limits.session?.observedAt != null || next.limits.weekly?.observedAt != null)) {
    const times = [next.limits.session, next.limits.weekly].flatMap(window =>
      window ? [quotaWindowTime(window, Date.parse(next.observedAt)) / 1_000] : []);
    const capturedAt = Math.min(...times);
    if (capturedAt !== next.limits.capturedAt) next.limits = { ...next.limits, capturedAt };
  }
  return isDeepStrictEqual(next, previous) ? previous : { ...next, bootId };
}

function carriedQuotaAuth(previous: DurableQuotaObservation | undefined): Pick<QuotaObservation, "authenticated" | "authCheckedAt"> {
  const checkedAt = Date.parse(previous?.authCheckedAt ?? "");
  return typeof previous?.authenticated === "boolean" && Number.isFinite(checkedAt)
    ? { authenticated: previous.authenticated, authCheckedAt: checkedAt }
    : { authenticated: null };
}

/**
 * One Claude account's observation. The usage numbers come from the snapshot
 * `/api/limits` answers from, never straight from the provider (issue #1849):
 * a read the footer took inside the window serves this one, a 429 either path
 * met holds both back, and the read this takes is what the footer shows next.
 * `observedAt` is when the provider answered, which a served snapshot can
 * predate.
 */
export async function claudeQuotaObservation(
  account: Pick<ClaudeAccount, "id" | "home" | "provider" | "authPresent">,
  now: number,
  options: QuotaProbeOptions & { authStatus?: (home: string) => Promise<{ loggedIn: boolean; indeterminate?: boolean }> } = {},
): Promise<QuotaObservation> {
  if (account.provider) {
    const token = readClaudeProviderToken(account.home);
    let authenticated = false;
    let indeterminate = false;
    let reason = token ? "provider limits unknown" : "provider credential unavailable";
    if (token) {
      try {
        const models = await listSavedClaudeProviderModels(account);
        if (models === null) indeterminate = true;
        else authenticated = true;
      }
      catch (error) {
        if (error instanceof UnsafeClaudeHomeError) { authenticated = false; reason = "provider credentials require repair"; }
        else if (error instanceof Error && error.message === "Provider authentication failed") { authenticated = false; reason = "provider authentication failed"; }
        else indeterminate = true;
      }
    }
    const messages = readProviderMessageHealth(account.home);
    if (messages?.state === "error") { authenticated = false; reason = "provider Messages authentication failed"; }
    else if (messages?.state === "authenticated") { authenticated = true; reason = "provider limits unknown"; }
    else if (indeterminate) throw new Error("quota-auth-indeterminate");
    return {
      engine: "claude", accountId: account.id, authenticated, authCheckedAt: now, limits: null,
      provenance: { source: "unavailable", reason, staleSince: null }, observedAt: now,
    };
  }
  const status = options.authStatus ?? realClaudeLoginPorts.status;
  const auth = await status(account.home).catch(() => ({ loggedIn: false, indeterminate: true }));
  /* An indeterminate status read observed nothing about the account —
     throwing routes it to the carry-forward path instead of recording a
     sign-out that never happened. */
  if (auth.indeterminate) throw new Error("quota-auth-indeterminate");
  if (!auth.loggedIn) {
    return {
      engine: "claude",
      accountId: account.id,
      authenticated: false,
      authCheckedAt: now,
      limits: null,
      provenance: { source: "unavailable", reason: "live authentication check failed", staleSince: null },
      observedAt: now,
    };
  }
  const limits = await readClaudeAccountLimits(account, { ...options, now: () => now });
  return {
    engine: "claude",
    accountId: account.id,
    authenticated: true,
    authCheckedAt: now,
    limits: limits.data,
    provenance: limits.provenance,
    observedAt: limits.observedAt ?? now,
  };
}

const productionProbe: QuotaProbePort = {
  list: (engine) => engine === "claude"
    ? listClaudeAccounts()
    : engine === "codex"
      ? listCodexAccounts()
      : engine === "copilot"
        ? listCopilotAccounts()
        : listAntigravityAccounts(),
  listAsync: (engine, only) => engine === "claude" ? listClaudeAccountsAsync(only) : undefined,
  active: (engine) => engine === "claude"
    ? activeClaudeAccountId()
    : engine === "codex"
      ? activeCodexAccountId()
      : engine === "copilot"
        ? activeCopilotAccountId() ?? ""
        : activeAntigravityAccountId(),
  credentialIdentity: (engine, account) => engine === "claude"
    ? (account as ClaudeAccount).provider ? accountProbeIdentity(account) : claudeProbeCredentialIdentityAsync(account.home)
    : engine === "copilot"
      ? copilotProbeIdentity(account as CopilotAccount)
      : engine === "antigravity"
        ? antigravityProbeIdentity(account as AntigravityAccount)
        : accountProbeIdentity(account),
  async probe(engine, account, now, options) {
    if (engine === "claude") return await claudeQuotaObservation(account as ClaudeAccount, now, { ...options, responseClock: Date.now });
    if (engine === "copilot") {
      const candidate = account as CopilotAccount;
      const authenticated = copilotSignedInUser(candidate.home) !== null;
      const limits = authenticated ? readCopilotTranscriptLimits(candidate.sessionStateDir) : { data: null, reason: "Copilot CLI is signed out", source: "unavailable" as const };
      return {
        engine: "copilot",
        accountId: candidate.id,
        authenticated,
        authCheckedAt: now,
        limits: limits.data,
        provenance: { source: limits.source, reason: limits.reason, staleSince: null },
        observedAt: limits.data?.capturedAt === null || limits.data?.capturedAt === undefined
          ? now
          : limits.data.capturedAt * 1000,
      };
    }
    if (engine === "antigravity") {
      const candidate = account as AntigravityAccount;
      const limits = candidate.auth === "signed_out"
        ? { data: null, reason: "Antigravity CLI is signed out", source: "unavailable" as const }
        : readAntigravityTranscriptLimits(candidate.sessionsDir, now, { tierName: candidate.tierName });
      const authenticated = candidate.auth === "signed_in" || limits.data !== null;
      const eventSec = "lastQuotaEventAt" in limits ? limits.lastQuotaEventAt : undefined;
      return {
        engine: "antigravity",
        accountId: candidate.id,
        authenticated,
        authCheckedAt: now,
        limits: limits.data,
        provenance: { source: limits.source, reason: limits.reason, staleSince: null },
        observedAt: limits.data?.capturedAt === null || limits.data?.capturedAt === undefined
          ? now
          : limits.data.capturedAt * 1000,
        limitReached: limits.data !== null,
        ...(eventSec === undefined ? {} : { lastQuotaEventAt: eventSec }),
      };
    }
    const candidate = account as CodexAccount;
    try {
      const probe = await managedCodexRuntime().probeQuota(candidate);
      return await codexObservationFromProbe(candidate, probe, now);
    } catch (error) {
      return codexTranscriptFallback(candidate, now, error);
    }
  },
};

async function codexTranscriptFallback(candidate: CodexAccount, now: number, error: unknown): Promise<QuotaObservation> {
  // The reader owns redacted server-local detail and returns a closed code
  // suitable for the durable quota registry.
  const { data, source, reason } = await readCodexLimits({ account: candidate, liveReader: async () => { throw error; }, now: () => now });
  /* An empty transcript fallback after a failed live probe observed
     nothing — rethrow so the controller keeps the last known reading. */
  if (!data || data.capturedAt === null) throw error;
  const capturedAt = Math.round(data.capturedAt * 1_000);
  // A rejection can update one window while capturedAt still names the older one.
  const windowTimes = [data.session, data.weekly].flatMap(window => window ? [quotaWindowTime(window, capturedAt)] : []);
  // Future transcript evidence cannot supersede a current observation.
  if (capturedAt > now || windowTimes.some(at => at > now)) throw error;
  return {
    engine: "codex",
    accountId: candidate.id,
    authenticated: null,
    limits: data,
    provenance: { source, reason, staleSince: null },
    observedAt: Math.max(capturedAt, ...windowTimes),
    envelope: null,
  };
}

function copilotProbeIdentity(account: CopilotAccount): string {
  try {
    const stat = fs.statSync(path.join(account.home, "config.json"), { bigint: true });
    return [accountProbeIdentity(account), stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return `${accountProbeIdentity(account)}:${code === "ENOENT" ? "missing" : "unreadable"}`;
  }
}

function antigravityProbeIdentity(account: AntigravityAccount): string {
  try {
    const stat = fs.statSync(statePath("antigravity-auth-state.json"), { bigint: true });
    return [accountProbeIdentity(account), stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return `${accountProbeIdentity(account)}:${code === "ENOENT" ? "missing" : "unreadable"}`;
  }
}

/** The live provider probe, exported so an operator-triggered re-read
    (issue #1418) goes through exactly the reader the controller uses. */
export const liveQuotaProbe: QuotaProbePort = productionProbe;

/* One hung provider (e.g. a wedged Codex app-server) must not delay or blank
   the other accounts' readings: every account is probed concurrently and a
   probe that outlives this deadline is treated as failed for this tick. */
export const PROBE_TIMEOUT_MS = 15_000;

export function probeTimeout(timeoutMs: number): Promise<never> {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("quota-probe-timeout")), timeoutMs);
    timer.unref?.();
  });
}

/** Schedule from durable timestamps. A failure delays retries without renewing
 * evidence. A reset that occurred since the last attempt takes precedence. */
function periodicProbe(previous: DurableQuotaObservation | undefined, busy: boolean, now: number) {
  if (!previous) return "due";
  const observed = Date.parse(previous.observedAt);
  const failed = previous.failedPollAt ?? 0;
  const limits = previous.limits;
  const windows = [limits?.session, limits?.weekly, ...modelTierWindows(limits)];
  if (windows.some(window => window?.resetsAt != null && window.resetsAt * 1000 <= now
    && window.resetsAt * 1000 > Math.max(observed, failed))) return "reset";
  if (failed > 0 && failed <= now) return now - failed >= QUOTA_RETRY_MS ? "due" : "rest";
  const minutes = previous.provenance.pollMinutes;
  if (!Number.isFinite(observed) || observed > now || (minutes !== 3 && minutes !== 10 && minutes !== 30)) return "due";
  if (quotaPollMinutes(limits, busy) < minutes) return "due";
  // Small variations in catalog lookup time must not cost a whole extra tick.
  return now - observed >= minutes * 60_000 - 2_500 ? "due" : "rest";
}

/** Run after merging partial windows. A retained window can still require
 * the short interval. Never extend the lifetime of a fallback or cached read. */
export function scheduledQuota(row: DurableQuotaObservation, now: number, busy: boolean): DurableQuotaObservation {
  const pollMinutes = quotaPollMinutes(row.limits, busy);
  const completed = row.provenance.source === "live" || row.provenance.reason === "transcript-reconciled";
  if (row.failedPollAt === now || !completed || Date.parse(row.observedAt) !== now || row.authenticated !== true) {
    // A failed first busy read cannot leave a retained idle result eligible for half an hour.
    const provenance = row.provenance.pollMinutes && row.provenance.pollMinutes > pollMinutes
      ? { ...row.provenance, pollMinutes } : row.provenance;
    return { ...row, provenance, failedPollAt: now };
  }
  return { ...row, provenance: { ...row.provenance, pollMinutes } };
}

export class QuotaController {
  /** A timed-out provider retains only its own account's probe slot until
   * it settles, so a held account cannot starve the next readings for spares. */
  private readonly pendingProbes = new Set<string>();
  /** When each engine read and account probe still under way began. */
  private readonly unsettled = new Map<string | symbol, number>();

  constructor(
    private readonly registry: AgentRegistry = agentRegistry(),
    private readonly probe: QuotaProbePort = productionProbe,
    private readonly bootId: string = crypto.randomUUID(),
    private readonly now: () => number = () => Date.now(),
    private readonly probeTimeoutMs: number = PROBE_TIMEOUT_MS,
    private readonly stagger: (ms: number) => Promise<void> = delay,
  ) {}

  /** Fallback for engines without a live sample to retain. */
  private carryForward(engine: QuotaEngine, accountId: string, reason: string, now: number, previous: DurableQuotaObservation | undefined): QuotaObservation {
    const carriedWatermark = engine === "antigravity" ? antigravityObservationEventSec(previous) : null;
    const observedAt = Date.parse(previous?.observedAt ?? "");
    return {
      engine,
      accountId,
      ...(engine === "codex" ? { authenticated: null }
        : previous ? carriedQuotaAuth(previous) : { authenticated: false, authCheckedAt: now }),
      limits: previous?.limits ?? null,
      provenance: {
        source: previous?.limits ? "cache" : "unavailable",
        reason,
        staleSince: previous?.provenance.staleSince ?? (previous?.limits ? previous.observedAt : null),
      },
      observedAt: Number.isFinite(observedAt) ? observedAt : now,
      envelope: null,
      resetCredits: previous?.resetCredits ?? null,
      ...(previous?.limitReached === undefined ? {} : { limitReached: previous.limitReached }),
      ...(carriedWatermark === null ? {} : { lastQuotaEventAt: carriedWatermark }),
    };
  }

  /** How long the oldest read that has not settled has been under way. A read
   * that never settles keeps its engine or account from being read again. */
  unsettledForMs(): number {
    const now = performance.now();
    return Math.max(0, ...[...this.unsettled.values()].map(startedAt => now - startedAt));
  }

  async tick(engine: QuotaEngine, remainingMs = () => Infinity, options?: { periodic: boolean }): Promise<"done" | "deferred"> {
    const read = Symbol(engine);
    this.unsettled.set(read, performance.now());
    try { return await this.readEngine(engine, remainingMs, options?.periodic === true); }
    finally { this.unsettled.delete(read); }
  }

  private async readEngine(engine: QuotaEngine, remainingMs: () => number, periodic: boolean): Promise<"done" | "deferred"> {
    if (remainingMs() <= 0) return "deferred";
    // Catalog listing may run recovery or query Keychain. Read it before
    // the lease, then validate the revision it came from inside the lease.
    const revision = accountsCollectionRevision();
    const accountsBefore = (await (this.probe.listAsync?.(engine) ?? this.probe.list(engine)))
      .map((account) => ({ account, identity: accountProbeIdentity(account) }));
    const activeBefore = this.probe.active(engine);
    const snapshot = await withAccountMutationLockAsync(() => {
      if (revision !== accountsCollectionRevision()) return null;
      return { accounts: accountsBefore, revision,
        routing: this.registry.engineRouting(engine), active: activeBefore };
    }, { holder: "quota snapshot" });
    if (!snapshot || remainingMs() <= 0) return "deferred";
    const now = this.now();
    const scheduled = periodic && (engine === "claude" || engine === "codex") && snapshot.accounts.length > 0;
    const busy = new Set(scheduled ? this.registry.busyAccountCarriers()
      .filter(row => row.engine === engine).map(row => row.accountId) : []);
    for (const [id, at] of Object.entries(snapshot.routing.recentLaunches ?? {})) {
      if (at <= now && now - at < RECENT_LAUNCH_MS) busy.add(id);
    }
    const previous = new Map(scheduled ? this.registry.quotaObservations(engine).map(row => [row.accountId, row]) : []);
    let evaluated = false;
    let catalogAfter: QuotaAccount[] | undefined;
    const results = await Promise.allSettled(snapshot.accounts.map(async ({ account, identity }) => {
      const automatic = scheduled && !("provider" in account && account.provider);
      const action = automatic ? periodicProbe(previous.get(account.id), busy.has(account.id), now) : "due";
      if (action === "rest") return true;
      if (automatic && engine === "claude" && claudeProbeDeferred(account.id, now, previous.get(account.id))) return true;
      const owner = JSON.stringify([engine, account.id]);
      if (this.pendingProbes.has(owner) || remainingMs() <= 0) return false;
      this.pendingProbes.add(owner);
      this.unsettled.set(owner, performance.now());
      // Stable offsets keep successive starts the same distance apart. Delay
      // outside the writer lease and within the existing per-account deadline.
      const credential = Promise.resolve().then(async () => {
        if (automatic && action !== "reset" && !previous.get(account.id)?.failedPollAt) {
          const offset = crypto.createHash("sha256").update(engine + account.id).digest().readUInt16BE() % 2500;
          await this.stagger(offset);
        }
        return this.probe.credentialIdentity?.(engine, account);
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const probeMs = Math.min(this.probeTimeoutMs, remainingMs());
      const probing = credential.then(() => {
        if (remainingMs() <= 0) throw new Error("quota-probe-timeout");
        if (automatic && engine === "claude" && claudeProbeDeferred(account.id, now,
          this.registry.quotaObservations(engine).find(row => row.accountId === account.id))) return null;
        return this.probe.probe(engine, account, now, action === "reset" ? { reset: true } : undefined);
      });
      const commit = async () => {
        let observation: QuotaObservation | null = null;
        let reason: string | null = null;
        try {
          observation = await Promise.race([
            probing,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("quota-probe-timeout")), probeMs);
              timer.unref?.();
            }),
          ]);
        } catch (error) {
          reason = error instanceof Error && error.message === "quota-probe-timeout" ? "quota-probe-timeout" : "quota-probe-failed";
        } finally {
          clearTimeout(timer);
        }
        if (!observation && !reason) return true;
        if (remainingMs() <= 0) return false;
        // A hung app-server never reaches the provider's error handler.
        // Apply the same custody and timestamp checks before writer admission.
        if (engine === "codex" && reason === "quota-probe-timeout") {
          observation = await codexTranscriptFallback(account as CodexAccount, now, new Error(reason)).catch(() => null);
        }
        const credentialIdentity = await credential;
        const currentRevision = accountsCollectionRevision();
        const [catalog, checkedIdentity] = await Promise.all([
          this.probe.listAsync?.(engine, new Set([account.id])) ?? (catalogAfter ??= this.probe.list(engine)),
          this.probe.credentialIdentity?.(engine, account),
        ]);
        const current = catalog.find(candidate => candidate.id === account.id);
        if (!current || credentialIdentity === null || checkedIdentity === null) return false;
        if (identity !== accountProbeIdentity(current) || credentialIdentity !== checkedIdentity) {
          if (engine !== "claude" || !previous.get(account.id)) return false;
          // Discard the answer and invalidate the preceding identity's evidence.
          observation = { engine, accountId: account.id, observedAt: now, authenticated: false, limits: null,
            provenance: { source: "unavailable", reason: "credential-identity-changed", staleSince: null } };
        }
        const active = this.probe.active(engine);
        if (remainingMs() <= 0) return false;
        return this.commitReading(engine, account, observation, reason, now, remainingMs, () =>
          currentRevision === accountsCollectionRevision() && snapshot.revision === currentRevision
          && snapshot.routing.revision === this.registry.engineRouting(engine).revision && snapshot.active === active,
        () => {
          if (evaluated) return false;
          evaluated = true;
          return true;
        }, automatic ? busy.has(account.id) : undefined);
      };
      try {
        return await commit();
      } finally {
        const release = () => { this.pendingProbes.delete(owner); this.unsettled.delete(owner); };
        void probing.then(release, release);
      }
    }));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    return results.some(result => result.status === "fulfilled" && result.value) ? "done" : "deferred";
  }

  private async commitReading(engine: QuotaEngine, account: QuotaAccount, observation: QuotaObservation | null,
    reason: string | null, now: number, remainingMs: () => number, current: () => boolean, evaluate: () => boolean, busy?: boolean): Promise<boolean> {
    const accepted = await withViewerOperation("registry.write", () => this.registry.accountMutationWrite("quota.commit", () => {
      // A switch (including switch-away-and-back), removal or login mutation
      // invalidates the read. Never let an old probe restore retired state.
      if (remainingMs() <= 0 || !current()) return null;
      const readings: { probe: QuotaObservation; durable: DurableQuotaObservation }[] = [];
      const record = (probe: QuotaObservation, durable = durableQuotaObservation({ ...probe, engine }, this.bootId)) => {
        readings.push({ probe, durable });
      };
      const previous = this.registry.quotaObservations(engine).find(row => row.accountId === account.id);
      if (busy !== undefined && previous && (Date.parse(previous.observedAt) > now
        || Date.parse(previous.authCheckedAt ?? "") > now || (previous.failedPollAt ?? 0) > now)) return [];
      const reconcile = () => {
        if (engine === "codex") {
          if (observation) {
            const merged = reconcileCodexQuota(observation, previous, this.bootId);
            // An older tail can fill a missing window, but cannot confirm the
            // live sample or cancel a failed attempt.
            const missed = busy !== undefined && previous && observation.authenticated === null
              && observation.provenance.source === "transcript" && observation.observedAt <= Date.parse(previous.observedAt);
            record(observation, missed
              ? failedQuotaReading(merged, now, reason ?? observation.provenance.reason ?? "quota-probe-older")
              : merged);
          } else {
            // Report this attempt separately and retain the admitted reading as it stood.
            const failed = this.carryForward(engine, account.id, reason ?? "quota-probe-failed", now, undefined);
            record(failed, previous && busy !== undefined
              ? failedQuotaReading(previous, now, reason ?? "quota-probe-failed")
              : previous ?? durableQuotaObservation(failed, this.bootId));
          }
          return;
        }
        // Another read may have committed while this one waited for its provider.
        if (Date.parse(previous?.authCheckedAt ?? "") > now) return;
        const providerWithUnknownLimits = engine === "claude" && "provider" in account && Boolean(account.provider);
        if (engine === "claude" && !providerWithUnknownLimits) {
          const attempt = observation ?? this.carryForward(engine, account.id, reason ?? "quota-probe-failed", now, previous);
          const durable = reconcileClaudeQuota(attempt, previous, this.bootId, now);
          if (durable === previous) return;
          record(durable.failedPollAt === now
            ? { ...attempt, limits: null, provenance: { ...durable.provenance, source: "unavailable" } }
            : attempt, durable);
          return;
        }
        const previousObservedMs = previous ? Date.parse(previous.observedAt) : Number.NaN;
        const previousWatermarkSec = engine === "antigravity" ? antigravityObservationEventSec(previous) : null;
        const incomingEventSec = engine === "antigravity" && observation
          ? (typeof observation.lastQuotaEventAt === "number" && Number.isFinite(observation.lastQuotaEventAt) && observation.lastQuotaEventAt > 0
            ? Math.floor(observation.lastQuotaEventAt)
            : observation.limits
              ? antigravityObservationEventSec(observation)
              : null)
          : null;
        const previousAntigravityActive = engine === "antigravity"
          && isAntigravitySessionWindowActive(previous?.limits?.session, Math.floor(now / 1000));
        // A strictly newer Antigravity event whose reset window has already elapsed
        // (`!observation.limits` with `incomingEventSec > previousWatermarkSec`)
        // overrides any older active stored window: the newest event decides.
        const incomingNewerAntigravityReset = engine === "antigravity"
          && Boolean(observation?.authenticated)
          && !observation?.limits
          && incomingEventSec !== null
          && (previousWatermarkSec === null || incomingEventSec > previousWatermarkSec);
        // An older Antigravity transcript observation (`incomingEventSec < previousWatermarkSec`)
        // must never override a newer observation or move `observedAt` backwards — even after
        // the newer window has expired AND after intervening empty polls.
        if (engine === "antigravity" && observation?.authenticated && observation.limits
          && previousWatermarkSec !== null && incomingEventSec !== null && previousWatermarkSec > incomingEventSec) {
          if (previousAntigravityActive) {
            record(this.carryForward(engine, account.id, "quota-probe-older", now, previous));
          } else {
            record({
              engine,
              accountId: account.id,
              authenticated: observation.authenticated,
              authCheckedAt: now,
              limits: null,
              provenance: { source: "unavailable", reason: "antigravity quota reset window elapsed", staleSince: null },
              observedAt: Math.max(Number.isFinite(previousObservedMs) ? previousObservedMs : 0, previousWatermarkSec * 1000),
              envelope: null,
              resetCredits: previous?.resetCredits ?? null,
              limitReached: false,
              lastQuotaEventAt: previousWatermarkSec,
            });
          }
        } else if (!observation
          || (observation.authenticated !== false && previous?.limits && engine !== "antigravity" && previousObservedMs > observation.observedAt)
          || (observation.authenticated && !observation.limits && engine === "antigravity" && previousAntigravityActive && !incomingNewerAntigravityReset)) {
          record(this.carryForward(engine, account.id, reason ?? observation?.provenance.reason ?? (observation?.limits ? "quota-probe-older" : "quota-probe-empty"), now, previous));
        } else if (engine === "antigravity") {
          const nextWatermark = incomingEventSec !== null
            ? Math.max(previousWatermarkSec ?? 0, incomingEventSec)
            : previousWatermarkSec;
          record({
            ...observation,
            ...(nextWatermark === null ? {} : { lastQuotaEventAt: nextWatermark }),
          });
        } else {
          record(observation.authenticated === null ? { ...observation, ...carriedQuotaAuth(previous) } : observation);
        }
      };
      reconcile();
      if (remainingMs() <= 0) return null;
      if (readings.length) {
        const durable = readings.map(reading => busy === undefined ? reading.durable : scheduledQuota(reading.durable, now, busy));
        const changed = durable.filter(observation => !isDeepStrictEqual(previous, observation));
        if (engine === "copilot" || engine === "antigravity" || !evaluate()) {
          if (changed.length) this.registry.recordQuotaObservations(changed);
          return readings;
        }
        // A cached provider answer carries its original timestamps. Rewriting
        // it only advances the policy revision and invalidates every reader.
        // An active sustain window still needs its time-based evaluation.
        if (!changed.length && !this.registry.autoBalancePolicy(engine).sustain) return readings;
        this.registry.recordQuotaEvaluation({
          engine,
          observations: durable,
          signature: null, evidence: null, bootId: this.bootId,
          now: new Date(now).toISOString(), minimumGapMs: 60_000,
        });
      }
      return readings;
    }, undefined, { waitMs: Math.min(2_000, remainingMs()) }));
    if (!accepted.acquired && remainingMs() > 0) throw new RegistryWriterBusyError("quota.commit");
    if (!accepted.acquired || accepted.value === null) return false;
    if (remainingMs() <= 0) return true;
    const readings = accepted.value;
    if (engine === "codex") {
      recordLimitSamples("codex", readings.flatMap(({ probe, durable }) => probe.authenticated && probe.limits
        && probe.observedAt === Date.parse(durable.observedAt)
        && probe.provenance.reason !== "transcript-fallback"
        && (probe.provenance.source === "live" || probe.provenance.source === "transcript")
        ? [{ accountId: probe.accountId, limits: probe.limits, source: probe.provenance.source }] : []), now);
    }
    readings.forEach(({ probe: observation }) => {
      if (engine === "copilot" || engine === "antigravity") return;
      logQuotaEvent({
        engine,
        accountId: observation.accountId,
        accountKind: account.kind,
        envelope: observation.envelope ?? null,
        probePhase: "account-rate-limits",
        provenance: observation.provenance.source,
        reasonCode: observation.provenance.reason,
      });
    });
    /* Whatever the registry now holds for a Claude account is offered to the
       snapshot `/api/limits` answers from; it lands only where it is newer, so
       the footer never shows an older reading than the accounts dialog. */
    if (engine === "claude") {
      for (const { probe: observation } of readings) {
        if (observation.authenticated && observation.provenance.source === "live" && observation.limits) adoptClaudeLimitsSnapshot(observation.accountId, observation.limits, observation.observedAt, now);
      }
    }
    return true;
  }
}
