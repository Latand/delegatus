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

import type { DurableQuotaObservation } from "./contracts";
import type { QuotaEngine, QuotaObservation, QuotaResetCredits } from "./quotaPolicy";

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
    authCheckedAt: new Date(observation.authCheckedAt ?? observation.observedAt).toISOString(),
    limits: observation.limits,
    provenance: observation.provenance,
    observedAt: new Date(observation.observedAt).toISOString(),
    bootId,
    resetCredits: observation.resetCredits ?? null,
    ...(observation.limitReached === undefined ? {} : { limitReached: observation.limitReached }),
    ...(observation.lastQuotaEventAt === undefined ? {} : { lastQuotaEventAt: observation.lastQuotaEventAt }),
  };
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
      const limits = await readCodexLimits({ account: candidate, liveReader: async () => Promise.reject(error) });
      /* An empty transcript fallback after a failed live probe observed
         nothing — rethrow so the controller keeps the last known reading. */
      if (!limits.data) throw error;
      return {
        engine,
        accountId: candidate.id,
        authenticated: false,
        authCheckedAt: now,
        limits: limits.data,
        provenance: { source: limits.source, reason: limits.reason, staleSince: null },
        observedAt: now,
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

export interface QuotaRefreshResult { committed: boolean; failedAccounts: number }

export class QuotaController {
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
  private carryForward(engine: QuotaEngine, accountId: string, reason: string, now: number): QuotaObservation {
    const previous = this.registry.quotaObservations(engine).find(row => row.accountId === accountId);
    const carriedWatermark = engine === "antigravity" ? antigravityObservationEventSec(previous) : null;
    if (previous?.limits) {
      return {
        engine,
        accountId,
        authenticated: previous.authenticated,
        authCheckedAt: Date.parse(previous.authCheckedAt) || now,
        limits: previous.limits,
        provenance: {
          source: "cache",
          reason,
          staleSince: previous.provenance.staleSince ?? previous.observedAt,
        },
        observedAt: Date.parse(previous.observedAt) || now,
        envelope: null,
        resetCredits: previous.resetCredits ?? null,
        ...(previous.limitReached === undefined ? {} : { limitReached: previous.limitReached }),
        ...(carriedWatermark === null ? {} : { lastQuotaEventAt: carriedWatermark }),
      };
    }
    if (previous) {
      return {
        engine,
        accountId,
        authenticated: previous.authenticated,
        authCheckedAt: Date.parse(previous.authCheckedAt) || now,
        limits: null,
        provenance: { source: "unavailable", reason, staleSince: previous.provenance.staleSince ?? null },
        observedAt: Date.parse(previous.observedAt) || now,
        envelope: null,
        resetCredits: previous.resetCredits ?? null,
        ...(previous.limitReached === undefined ? {} : { limitReached: previous.limitReached }),
        ...(carriedWatermark === null ? {} : { lastQuotaEventAt: carriedWatermark }),
      };
    }
    return {
      engine,
      accountId,
      authenticated: false,
      authCheckedAt: now,
      limits: null,
      provenance: { source: "unavailable", reason, staleSince: null },
      observedAt: now,
      envelope: null,
    };
  }

  async tick(engine: QuotaEngine): Promise<void> {
    await this.refresh(engine);
  }

  /** One engine's pass. `committed` says the pass reached the registry write
      and it accepted the read; `failedAccounts` counts the accounts whose own
      reading was not current, which stalls neither the pass nor the others. */
  async refresh(engine: QuotaEngine, ownsRelease: () => boolean = () => true): Promise<QuotaRefreshResult> {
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
    // The next tick reads the catalog that won.
    if (!snapshot || !ownsRelease()) return { committed: false, failedAccounts: 0 };
    const now = this.now();
    const results = await Promise.all(snapshot.accounts.map(async ({ account }) => {
      let credentialIdentity: string | null | undefined = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        credentialIdentity = this.probe.credentialIdentity?.(engine, account);
        const observation = await Promise.race([
          this.probe.probe(engine, account, now),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("quota-probe-timeout")), this.probeTimeoutMs);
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
    // Keychain reads may start a child; do them before admission. A Viewer
    // login during admission is also fenced by the collection revision below.
    const credentialsUnchanged = results.map(({ account, credentialIdentity }) => {
      try { return credentialIdentity !== null && credentialIdentity === this.probe.credentialIdentity?.(engine, account); }
      catch { return false; }
    });
    const currentRevision = accountsCollectionRevision();
    const current = new Map(this.probe.list(engine).map((account) => [account.id, account]));
    const active = this.probe.active(engine);
    const accepted = await withViewerOperation("registry.write", () => this.registry.accountMutationWrite("quota.commit", () => {
      // A switch (including switch-away-and-back), removal or login mutation
      // invalidates the read. Never let an old probe restore retired state.
      if (!ownsRelease() || currentRevision !== accountsCollectionRevision() || snapshot.revision !== currentRevision
        || snapshot.routing !== this.registry.engineRouting(engine).revision
        || snapshot.active !== active) return null;
      const observations: QuotaObservation[] = [];
      const previousByAccount = new Map(this.registry.quotaObservations(engine).map(row => [row.accountId, row]));
      for (const [index, result] of results.entries()) {
        const account = current.get(result.account.id);
        if (!credentialsUnchanged[index] || !account || snapshot.accounts[index]!.identity !== accountProbeIdentity(account)) continue;
        const previous = previousByAccount.get(account.id);
        // Another read may have committed while this one waited for its provider.
        if (previous && Date.parse(previous.authCheckedAt) > now) continue;
        const observation = result.observation;
        if (engine === "codex" && observation) {
          observation.limits = retainCreditGuardEvidence(previous?.limits, observation.limits,
            observation.authenticated && observation.provenance.source === "live");
        }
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
            observations.push(this.carryForward(engine, account.id, "quota-probe-older", now));
          } else {
            observations.push({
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
        } else if (!observation || (observation.authenticated && (!observation.limits && engine !== "copilot" && engine !== "antigravity" && !providerWithUnknownLimits
          || (previous?.limits && engine !== "antigravity" && Date.parse(previous.observedAt) > observation.observedAt)
          || (engine === "antigravity" && !observation.limits && previousAntigravityActive && !incomingNewerAntigravityReset)))) {
          observations.push(this.carryForward(engine, account.id, result.reason ?? observation?.provenance.reason ?? (observation?.limits ? "quota-probe-older" : "quota-probe-empty"), now));
        } else if (engine === "antigravity") {
          const nextWatermark = incomingEventSec !== null
            ? Math.max(previousWatermarkSec ?? 0, incomingEventSec)
            : previousWatermarkSec;
          observations.push({
            ...observation,
            ...(nextWatermark === null ? {} : { lastQuotaEventAt: nextWatermark }),
          });
        } else {
          observations.push(observation);
        }
      }
      if (observations.length) {
        const durable = observations.map(observation => durableQuotaObservation({ ...observation, engine }, this.bootId));
        const changed = durable.filter(observation => !isDeepStrictEqual(previousByAccount.get(observation.accountId), observation));
        if (engine === "copilot" || engine === "antigravity") {
          this.registry.recordQuotaObservations(changed);
          return observations;
        }
        // A cached provider answer carries its original timestamps. Rewriting
        // it only advances the policy revision and invalidates every reader.
        // An active sustain window still needs its time-based evaluation.
        if (!changed.length && !this.registry.autoBalancePolicy(engine).sustain) return observations;
        this.registry.recordQuotaEvaluation({
          engine,
          observations: durable,
          signature: null, evidence: null, bootId: this.bootId,
          now: new Date(now).toISOString(), minimumGapMs: 60_000,
        });
      }
      return observations;
    }));
    if (!accepted.acquired) throw new RegistryWriterBusyError("quota.commit");
    if (accepted.value === null) return { committed: false, failedAccounts: 0 };
    const observations = accepted.value;
    if (engine === "codex") {
      recordLimitSamples("codex", observations.flatMap(observation => observation.authenticated && observation.limits
        && (observation.provenance.source === "live" || observation.provenance.source === "transcript")
        ? [{ accountId: observation.accountId, limits: observation.limits, source: observation.provenance.source }] : []), now);
    }
    const accounts = new Map(snapshot.accounts.map(({ account }) => [account.id, account]));
    observations.forEach((observation) => {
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
      for (const observation of observations) {
        if (observation.limits) adoptClaudeLimitsSnapshot(observation.accountId, observation.limits, observation.observedAt, now);
      }
    }
    const committedRows = new Map(observations.map(row => [row.accountId, row]));
    const failedAccounts = results.filter(({ account, reason }) => {
      const row = committedRows.get(account.id);
      if (reason !== null || !row || row.provenance.staleSince || row.provenance.source === "cache") return true;
      const listed = current.get(account.id);
      return engine === "codex" && !!listed && "authPresent" in listed && listed.authPresent && row.provenance.source !== "live";
    }).length;
    return { committed: true, failedAccounts };
  }
}
