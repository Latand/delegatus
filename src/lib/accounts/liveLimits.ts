import crypto from "node:crypto";
import { accountProbeIdentity } from "./accountMutation";
import { accountsCollectionRevision } from "./accountsStore";
import { currentObservation } from "./accountProjection";
import { creditGuardUsedPercent } from "./creditGuard";
import { accountCreditGuardBlock } from "./creditPolicy";

import type { ClaudeAccount } from "@/lib/accounts/claude";
import type { CodexAccount } from "@/lib/accounts/codex";
import { redactAppServerDetail } from "@/lib/accounts/codexAppServerProtocol";
import type { DurableQuotaObservation, MigrationEngine } from "@/lib/accounts/migration/contracts";
import { durableQuotaObservation, liveQuotaProbe, PROBE_TIMEOUT_MS, probeTimeout, reconcileClaudeQuota, reconcileCodexQuota, scheduledQuota, type QuotaProbePort } from "@/lib/accounts/migration/quotaController";
import { codexSignOutConfirmed, gatingWindows, type QuotaObservation } from "@/lib/accounts/migration/quotaPolicy";
import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { logQuotaEvent } from "@/lib/events";
import { claudeProbeDeferred, forgetCachedLimits } from "@/lib/limits";
import { kickStructuredDeliveryQueue } from "@/lib/runtime/structuredDeliverySignal";

/**
 * A live re-read of one account's limits, including after login (issue #1418).
 *
 * The background controller schedules probes per account. This runs the same probe for
 * one named account right now and records the result where the controller
 * records its own — the registry's durable quota observation — so the accounts
 * dialog, the capacity gate every spawn consults, and the limits footer all
 * see the reading taken at that moment. A Claude read goes through the
 * snapshot `/api/limits` answers from (issue #1849), so the footer already
 * holds it. Dropping the short-lived Codex entry lets the footer use the
 * newly recorded reading on its next poll.
 */

/** Which reader took the observation, for the quota telemetry line. */
/** `transfer-verify`: an account an install transfer brought, read once it is signed in here. */
export type LiveReadPhase = "operator-refresh" | "reset-credit-redeem" | "spawn-admission" | "login-complete" | "transfer-verify";

export interface LiveLimitsDeps {
  registry?: Pick<AgentRegistry, "recordQuotaObservation"> & Partial<Pick<AgentRegistry, "quotaObservations" | "deliveryWriteOrBusy">>;
  probe?: QuotaProbePort;
  now?: number;
  timeoutMs?: number;
  phase?: LiveReadPhase;
}

export type LimitsRefreshResult =
  /** `observation` is what the registry retains for scheduling, which can be
      a newer reading than this one; `probed` is this read's own answer. */
  | { kind: "refreshed"; account: ClaudeAccount | CodexAccount; observation: DurableQuotaObservation; probed: QuotaObservation }
  | { kind: "unknown_account" }
  | { kind: "probe_failed"; detail: string };

/* One boot id per Viewer process for observations recorded outside the
   controller's cycle; the controller keeps its own. */
const LIVE_READ_BOOT_ID = crypto.randomUUID();

/** Records a live observation durably and, for Codex, drops the account's
    limits cache. Dropping a Claude entry would discard the very read this
    observation came from, and send the footer back to the provider. */
export function recordLiveObservation(
  observation: QuotaObservation,
  accountKind: "legacy" | "managed",
  deps: LiveLimitsDeps = {},
): DurableQuotaObservation {
  const registry = deps.registry ?? agentRegistry();
  const previous = registry.quotaObservations?.(observation.engine).find(item => item.accountId === observation.accountId);
  const merged = observation.engine === "codex"
    ? reconcileCodexQuota(observation, previous, LIVE_READ_BOOT_ID)
    : observation.engine === "claude" ? reconcileClaudeQuota(observation, previous, LIVE_READ_BOOT_ID, deps.now)
      : durableQuotaObservation(observation, LIVE_READ_BOOT_ID);
  if (merged === previous) return merged;
  const durable = observation.engine === "claude" || observation.engine === "codex"
    ? scheduledQuota(merged, deps.now ?? observation.observedAt, previous?.provenance.pollMinutes === 10)
    : merged;
  registry.recordQuotaObservation(durable);
  if (observation.engine === "codex") void Promise.resolve(kickStructuredDeliveryQueue()).catch(error => {
    console.error("[account limits] paid-credit guard reconciliation deferred", error);
  });
  if (observation.engine === "codex") forgetCachedLimits(observation.engine, observation.accountId);
  if (observation.engine !== "copilot" && observation.engine !== "antigravity") logQuotaEvent({
    engine: observation.engine,
    accountId: observation.accountId,
    accountKind,
    envelope: observation.envelope ?? null,
    probePhase: deps.phase ?? "operator-refresh",
    provenance: observation.provenance.source,
    reasonCode: observation.provenance.reason,
  });
  return durable;
}

/** Re-read the prior observation only after asynchronous writer admission. */
export async function recordLiveObservationOffLoop(
  observation: QuotaObservation,
  accountKind: "legacy" | "managed",
  deps: LiveLimitsDeps = {},
): Promise<DurableQuotaObservation> {
  const registry = deps.registry ?? agentRegistry();
  const write = () => recordLiveObservation(observation, accountKind, { ...deps, registry });
  return registry.deliveryWriteOrBusy
    ? registry.deliveryWriteOrBusy({ label: "quota.live-observation" }, write)
    : write();
}

/** The catalog and the credential backend have separate identities. A
 * presence hint (for example an inconclusive Keychain lookup) identifies
 * neither. Check the actual credential through the probe port. */
function claudeOwner({ id, kind, home, projectsDir, createdAt, provider }: ClaudeAccount) {
  const owner = { id, kind, home, projectsDir, createdAt, provider };
  return accountProbeIdentity(owner);
}

export async function refreshAccountLimits(engine: MigrationEngine, accountId: string, deps: LiveLimitsDeps = {}): Promise<LimitsRefreshResult> {
  const probe = deps.probe ?? liveQuotaProbe;
  const now = deps.now ?? Date.now();
  if (engine === "claude" && deps.phase === "spawn-admission") {
    const row = (deps.registry ?? agentRegistry()).quotaObservations?.(engine).find(item => item.accountId === accountId);
    if (claudeProbeDeferred(accountId, now, row)) return { kind: "probe_failed", detail: "oauth-rate-limited" };
  }
  const revision = accountsCollectionRevision();
  const found = probe.list(engine).find((candidate) => candidate.id === accountId);
  if (!found) return { kind: "unknown_account" };
  const account = found as ClaudeAccount | CodexAccount;
  const registry = deps.registry ?? agentRegistry();
  const failed = (error: unknown): LimitsRefreshResult => ({
    kind: "probe_failed", detail: redactAppServerDetail(error instanceof Error ? error.message : String(error)),
  });
  const claude = engine === "claude";
  const identity = claude ? claudeOwner(account as ClaudeAccount) : undefined;
  let publish: (() => void) | undefined;
  try {
    const credential = claude ? await probe.credentialIdentity?.(engine, account) : undefined;
    if (credential === null || claude && revision !== accountsCollectionRevision()) return failed("credential-identity-changed");
    let observation: QuotaObservation;
    let failure: LimitsRefreshResult | undefined;
    try {
      observation = await Promise.race([
        probe.probe(engine, account, now, claude ? {
          ...(deps.phase === "spawn-admission" ? { reset: true } : { force: true }),
          stageSnapshot: commit => { publish = commit; },
        } : { force: true }),
        probeTimeout(deps.timeoutMs ?? PROBE_TIMEOUT_MS),
      ]);
    } catch (error) {
      failure = failed(error);
      const reason = error instanceof Error && error.message === "quota-probe-timeout" ? "quota-probe-timeout" : "quota-probe-failed";
      if (!claude) {
        logQuotaEvent({ engine, accountId, accountKind: account.kind, envelope: null,
          probePhase: deps.phase ?? "operator-refresh", provenance: "unavailable", reasonCode: reason });
        return failure;
      }
      observation = { engine, accountId, observedAt: now, authenticated: null, limits: null,
        provenance: { source: "unavailable", reason, staleSince: null } };
    }
    if (!claude) return { kind: "refreshed", account,
      observation: await recordLiveObservationOffLoop(observation, account.kind, { ...deps, now }), probed: observation };

    const catalog = await (probe.listAsync?.(engine, new Set([accountId])) ?? probe.list(engine));
    const current = catalog.find(candidate => candidate.id === accountId);
    const checked = await probe.credentialIdentity?.(engine, account);
    const write = (): LimitsRefreshResult => {
      if (!current || revision !== accountsCollectionRevision()) return failed("account-changed");
      const changed = identity !== claudeOwner(current as ClaudeAccount) || checked !== credential
        || observation.accountId !== accountId || observation.engine !== engine;
      const attempt = changed ? { engine, accountId, observedAt: now, authenticated: false, limits: null,
        provenance: { source: "unavailable" as const, reason: "credential-identity-changed", staleSince: null } } : observation;
      const durable = recordLiveObservation(attempt, account.kind, { ...deps, registry, now });
      if (changed) {
        forgetCachedLimits(engine, accountId, now);
        return failed("credential-identity-changed");
      }
      if (!failure && Date.parse(durable.observedAt) <= now && (durable.failedPollAt ?? 0) <= now) publish?.();
      return failure ?? { kind: "refreshed", account, observation: durable, probed: observation };
    };
    return registry.deliveryWriteOrBusy
      ? await registry.deliveryWriteOrBusy({ label: "quota.live-observation" }, write) : write();
  } catch (error) {
    // Writer or catalog failures are not additional provider attempts.
    return failed(error);
  }
}

/**
 * Spawn admission's one live re-read (task 8feee404).
 *
 * A spawn refused because every allowed account is exhausted was refused on a
 * recorded observation, and a recorded 100% only changes when something reads
 * the provider again. When that 100% is not the provider's own current word —
 * a transcript-reconciled reading rather than a live one, or a live one whose
 * reset has already passed — the refusal may be answering history, so the
 * account is read once more before the launch is turned away. A live 100%
 * with a reset still ahead is the provider's answer and is refused as it is.
 */
export const ADMISSION_READ_INTERVAL_MS = 60_000;

export function exhaustionNeedsLiveRead(
  observation: DurableQuotaObservation | undefined,
  now: number,
  model?: string | null,
): boolean {
  if (!observation || !observation.limits || observation.authenticated === false && codexSignOutConfirmed(observation)) return false;
  const threshold = accountCreditGuardBlock(observation.engine, observation.accountId, observation.limits) ? creditGuardUsedPercent() : 100;
  const exhausted = gatingWindows(observation.engine, observation.limits, model)
    .flatMap((entry) => entry.value && entry.value.usedPercent >= threshold ? [entry.value] : []);
  if (!exhausted.length) return false;
  if (!currentObservation(observation, now)) return true;
  const nowSeconds = Math.floor(now / 1_000);
  return exhausted.some(window => {
    const source = observation.engine === "codex" ? window.source ?? observation.provenance.source : observation.provenance.source;
    return source !== "live" || window.resetsAt === null || window.resetsAt <= nowSeconds;
  });
}

type AdmissionRead = { at: number; read: Promise<void> };

/* Shared through globalThis so every server bundle that admits a spawn draws
   on the same per-account budget. */
const ADMISSION_READS = Symbol.for("llv.accounts.admissionReads");

function admissionReads(): Map<string, AdmissionRead> {
  const holder = globalThis as typeof globalThis & { [ADMISSION_READS]?: Map<string, AdmissionRead> };
  return holder[ADMISSION_READS] ??= new Map();
}

export function resetAdmissionReadsForTests(): void {
  admissionReads().clear();
}

/**
 * Reads each named account live, at most once per account per
 * {@link ADMISSION_READ_INTERVAL_MS}, when its recorded exhaustion
 * {@link exhaustionNeedsLiveRead | may be history}. A launch arriving while
 * another launch's read of the same account is in flight waits for that read
 * instead of starting its own. Answers whether any read ran or was waited on,
 * which is when the caller's selection is worth running again.
 */
export async function refreshStaleExhaustion(
  engine: MigrationEngine,
  accountIds: readonly string[],
  options: LiveLimitsDeps & { model?: string | null; observations?: readonly DurableQuotaObservation[] } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now();
  const observations = options.observations ?? agentRegistry().quotaObservations(engine);
  const reads = admissionReads();
  const pending: Promise<void>[] = [];
  for (const accountId of new Set(accountIds)) {
    const observation = observations.find((candidate) => candidate.accountId === accountId);
    if (engine === "claude" && claudeProbeDeferred(accountId, now, observation)) continue;
    if (!exhaustionNeedsLiveRead(observation, now, options.model)) continue;
    const key = `${engine}:${accountId}`;
    const previous = reads.get(key);
    if (previous && now - previous.at < ADMISSION_READ_INTERVAL_MS) {
      pending.push(previous.read);
      continue;
    }
    const read = refreshAccountLimits(engine, accountId, { ...options, now, phase: "spawn-admission" }).then(() => undefined, () => undefined);
    reads.set(key, { at: now, read });
    pending.push(read);
  }
  await Promise.all(pending);
  return pending.length > 0;
}
