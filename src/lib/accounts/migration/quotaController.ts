import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { retainCreditGuardEvidence } from "@/lib/accounts/creditGuard";
import fs from "node:fs";
import path from "node:path";
import { accountsCollectionRevision } from "@/lib/accounts/accountsStore";

import { activeClaudeAccountId, listClaudeAccounts, listSavedClaudeProviderModels, readClaudeProviderToken, UnsafeClaudeHomeError, type ClaudeAccount } from "@/lib/accounts/claude";
import { realClaudeLoginPorts } from "@/lib/accounts/claudeLogin";
import { readProviderMessageHealth } from "@/lib/accounts/claudeProviderHealth";
import { accountProbeIdentity, claudeProbeCredentialIdentity, withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { activeCodexAccountId, listCodexAccounts, type CodexAccount } from "@/lib/accounts/codex";
import { activeCopilotAccountId, copilotSignedInUser, listCopilotAccounts, type CopilotAccount } from "@/lib/accounts/copilot";
import { activeAntigravityAccountId, listAntigravityAccounts, type AntigravityAccount } from "@/lib/accounts/antigravity";
import { managedCodexRuntime, type CodexQuotaProbe } from "@/lib/accounts/codexRuntime";
import type { AppServerResetCredits } from "@/lib/accounts/codexAppServer";
import { agentRegistry, RegistryWriterBusyError, type AgentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { logQuotaEvent } from "@/lib/events";
import { adoptClaudeLimitsSnapshot, readClaudeAccountLimits, readCodexLimits } from "@/lib/limits";
import { readCopilotTranscriptLimits } from "@/lib/limits/copilotTranscriptLimits";
import { antigravityObservationEventSec, isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";
import { readAntigravityTranscriptLimits } from "@/lib/limits/antigravityTranscriptLimits";
import { recordLimitSamples } from "@/lib/limitsHistoryStore";
import type { LimitWindow } from "@/lib/types";

import type { DurableQuotaObservation } from "./contracts";
import { codexSignOutConfirmed, quotaWindowTime, type QuotaEngine, type QuotaObservation, type QuotaResetCredits } from "./quotaPolicy";

type QuotaAccount = ClaudeAccount | CodexAccount | CopilotAccount | AntigravityAccount;

export interface QuotaProbePort {
  list(engine: QuotaEngine): QuotaAccount[];
  active(engine: QuotaEngine): string;
  /** Optional backend-aware credential fingerprint; evaluated outside the lease. */
  credentialIdentity?(engine: QuotaEngine, account: QuotaAccount): string | null;
  probe(engine: QuotaEngine, account: QuotaAccount, now: number, options?: QuotaProbeOptions): Promise<QuotaObservation>;
}

export interface QuotaProbeOptions {
  /** An operator asked for this read (#1418): skip the shared snapshot's
      fresh-read and backoff rests. */
  force?: boolean;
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
    next.limits = retainCreditGuardEvidence(prior, next.limits,
      observation.authenticated === true && observation.provenance.source === "live");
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
  const limits = await readClaudeAccountLimits(account, { now: () => now, force: options.force });
  return {
    engine: "claude",
    accountId: account.id,
    authenticated: true,
    authCheckedAt: now,
    limits: limits.data,
    provenance: { source: limits.provenance.source, reason: limits.provenance.reason, staleSince: limits.provenance.staleSince },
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
  active: (engine) => engine === "claude"
    ? activeClaudeAccountId()
    : engine === "codex"
      ? activeCodexAccountId()
      : engine === "copilot"
        ? activeCopilotAccountId() ?? ""
        : activeAntigravityAccountId(),
  credentialIdentity: (engine, account) => engine === "claude"
    ? (account as ClaudeAccount).provider ? accountProbeIdentity(account) : claudeProbeCredentialIdentity(account.home)
    : engine === "copilot"
      ? copilotProbeIdentity(account as CopilotAccount)
      : engine === "antigravity"
        ? antigravityProbeIdentity(account as AntigravityAccount)
        : accountProbeIdentity(account),
  async probe(engine, account, now, options) {
    if (engine === "claude") return await claudeQuotaObservation(account as ClaudeAccount, now, options);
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
        engine,
        accountId: candidate.id,
        authenticated: null,
        limits: data,
        provenance: { source, reason, staleSince: null },
        observedAt: Math.max(capturedAt, ...windowTimes),
        envelope: null,
      };
    }
  },
};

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

export class QuotaController {
  /** A timed-out provider retains only its own account's probe slot until
   * it settles, so a held account cannot starve the next readings for spares. */
  private readonly pendingProbes = new Map<string, Promise<QuotaObservation>>();

  constructor(
    private readonly registry: AgentRegistry = agentRegistry(),
    private readonly probe: QuotaProbePort = productionProbe,
    private readonly bootId: string = crypto.randomUUID(),
    private readonly now: () => number = () => Date.now(),
    private readonly probeTimeoutMs: number = PROBE_TIMEOUT_MS,
  ) {}

  /* A failed probe must not erase the last successful reading — the panel
     always shows the most recent known limits plus when they were observed.
     The carried observation keeps the previous limits and timestamps and is
     marked as cache provenance, which keeps it ineligible for auto-balance
     decisions (those require a fresh live observation). */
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

  async tick(engine: QuotaEngine, remainingMs = () => Infinity): Promise<"done" | "deferred"> {
    if (remainingMs() <= 0) return "deferred";
    // Catalog listing may run recovery or query Keychain. Read it before
    // the lease, then validate the revision it came from inside the lease.
    const revision = accountsCollectionRevision();
    const accountsBefore = this.probe.list(engine).map((account) => ({ account, identity: accountProbeIdentity(account) }));
    const activeBefore = this.probe.active(engine);
    const snapshot = await withAccountMutationLockAsync(() => {
      if (revision !== accountsCollectionRevision()) return null;
      return { accounts: accountsBefore, revision,
        routing: this.registry.engineRouting(engine).revision, active: activeBefore };
    }, { holder: "quota snapshot" });
    if (!snapshot || remainingMs() <= 0) return "deferred";
    const now = this.now();
    const results = await Promise.all(snapshot.accounts.map(async ({ account }) => {
      const owner = JSON.stringify([engine, account.id]);
      if (this.pendingProbes.has(owner) || remainingMs() <= 0) return null;
      const credentialIdentity = this.probe.credentialIdentity?.(engine, account);
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Leave time in the cycle for catalog revalidation and the commit.
      const probeMs = Math.min(this.probeTimeoutMs, remainingMs() - Math.min(250, remainingMs() / 2));
      if (probeMs <= 0) return null;
      const probing = Promise.resolve().then(() => this.probe.probe(engine, account, now))
        .finally(() => { this.pendingProbes.delete(owner); });
      this.pendingProbes.set(owner, probing);
      try {
        const observation = await Promise.race([
          probing,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("quota-probe-timeout")), probeMs);
            timer.unref?.();
          }),
        ]);
        return { account, observation, reason: null, credentialIdentity };
      } catch (error) {
        return { account, observation: null, credentialIdentity, reason: error instanceof Error && error.message === "quota-probe-timeout" ? "quota-probe-timeout" : "quota-probe-failed" };
      } finally {
        clearTimeout(timer);
      }
    }));
    if (remainingMs() <= 0 || !results.some(result => result !== null)) return "deferred";
    // Keychain reads may start a child; do them before admission. A Viewer
    // login during admission is also fenced by the collection revision below.
    const credentialsUnchanged = results.map(result => result !== null && result.credentialIdentity !== null
      && result.credentialIdentity === this.probe.credentialIdentity?.(engine, result.account));
    const currentRevision = accountsCollectionRevision();
    const current = new Map(this.probe.list(engine).map((account) => [account.id, account]));
    const active = this.probe.active(engine);
    const accepted = await withViewerOperation("registry.write", () => this.registry.accountMutationWrite("quota.commit", () => {
      // A switch (including switch-away-and-back), removal or login mutation
      // invalidates the read. Never let an old probe restore retired state.
      if (remainingMs() <= 0 || currentRevision !== accountsCollectionRevision() || snapshot.revision !== currentRevision
        || snapshot.routing !== this.registry.engineRouting(engine).revision
        || snapshot.active !== active) return null;
      const readings: { probe: QuotaObservation; durable: DurableQuotaObservation }[] = [];
      const record = (probe: QuotaObservation, durable = durableQuotaObservation({ ...probe, engine }, this.bootId)) => {
        readings.push({ probe, durable });
      };
      const previousByAccount = new Map(this.registry.quotaObservations(engine).map(row => [row.accountId, row]));
      for (const [index, result] of results.entries()) {
        if (!result) continue;
        const account = current.get(result.account.id);
        if (!credentialsUnchanged[index] || !account || snapshot.accounts[index]!.identity !== accountProbeIdentity(account)) continue;
        const previous = previousByAccount.get(account.id);
        const observation = result.observation;
        if (engine === "codex") {
          if (observation) record(observation, reconcileCodexQuota(observation, previous, this.bootId));
          else {
            // Report this attempt separately and retain the admitted reading as it stood.
            const failed = this.carryForward(engine, account.id, result.reason ?? "quota-probe-failed", now, undefined);
            record(failed, previous ?? durableQuotaObservation(failed, this.bootId));
          }
          continue;
        }
        // Another read may have committed while this one waited for its provider.
        if (Date.parse(previous?.authCheckedAt ?? "") > now) continue;
        const providerWithUnknownLimits = engine === "claude" && "provider" in account && Boolean(account.provider);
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
          || (observation.authenticated && !observation.limits && (engine !== "copilot" && engine !== "antigravity" && !providerWithUnknownLimits
            || (engine === "antigravity" && previousAntigravityActive && !incomingNewerAntigravityReset)))) {
          record(this.carryForward(engine, account.id, result.reason ?? observation?.provenance.reason ?? (observation?.limits ? "quota-probe-older" : "quota-probe-empty"), now, previous));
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
      }
      if (remainingMs() <= 0) return null;
      if (readings.length) {
        const durable = readings.map(reading => reading.durable);
        const changed = durable.filter(observation => !isDeepStrictEqual(previousByAccount.get(observation.accountId), observation));
        if (engine === "copilot" || engine === "antigravity") {
          this.registry.recordQuotaObservations(changed);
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
    }));
    if (!accepted.acquired) throw new RegistryWriterBusyError("quota.commit");
    if (accepted.value === null || remainingMs() <= 0) return "deferred";
    const readings = accepted.value;
    if (engine === "codex") {
      recordLimitSamples("codex", readings.flatMap(({ probe, durable }) => probe.authenticated && probe.limits
        && probe.observedAt === Date.parse(durable.observedAt)
        && probe.provenance.reason !== "transcript-fallback"
        && (probe.provenance.source === "live" || probe.provenance.source === "transcript")
        ? [{ accountId: probe.accountId, limits: probe.limits, source: probe.provenance.source }] : []), now);
    }
    const accounts = new Map(snapshot.accounts.map(({ account }) => [account.id, account]));
    readings.forEach(({ probe: observation }) => {
      const account = accounts.get(observation.accountId)!;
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
        if (observation.limits) adoptClaudeLimitsSnapshot(observation.accountId, observation.limits, observation.observedAt, now);
      }
    }
    return "done";
  }
}
