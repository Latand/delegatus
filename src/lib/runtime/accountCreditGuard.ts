import { checkpointControlFacts, hostControlFactsFromHealth } from "@/lib/agentState/control";
import { yieldToRuntime } from "@/lib/cooperative";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { turboCreditExemptFor } from "@/lib/accounts/turboCreditExemption";
import { queueUsageLimit, usageLimitDetail } from "@/lib/monitor/usageLimit";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { listClaudeAccountsAsync } from "@/lib/accounts/claude";
import { accountQuotaVerdict } from "@/lib/accounts/headlessSelection";
import { durableStageTurnEvidence, stageTurnEvidenceCurrent } from "@/lib/pipelines/durableEvidence";
import { classifyProviderCondition } from "@/lib/pipelines/providerConditions";
import type { AgentRegistry, RegistryConversation } from "@/lib/agent/registry";
import { sessionKeyId, type SessionKey } from "@/lib/agent/sessionKey";
import { findPipelineRecord, loadPipelinesForRetirement, pipelineRequiresNewerReader, PIPELINES_SCHEMA_VERSION } from "@/lib/pipelines/store";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { openRuntimeSwitch } from "@/lib/pipelines/runtimeSwitch";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { StructuredSendRefusedError, StructuredDispatchDeferredError, type EngineHost } from "./engineHost";
import { interruptionObligationDirectory, accountGuardObligationRevision, accountGuardObligationStore, submittedContinuationOutcome, STAGE_CUT_RESOLUTION, REVIEWER_CUT_RESOLUTION } from "./interruptionObligations";

function pipelineOwner(conversationId: string, registry?: AgentRegistry) {
  const conversation = registry?.conversation(conversationId as ViewerConversationId);
  const pipelines = conversation ? registry!.conversationMemberships(conversation.id)
    .filter(membership => membership.kind === "pipeline").flatMap(membership => {
      const pipeline = findPipelineRecord(membership.containerId);
      return pipeline ? [pipeline] : [];
    }) : loadPipelinesForRetirement();
  for (const pipeline of pipelines) {
    for (const run of pipeline.runs) {
      for (const attempt of run.attempts) {
        if (attempt.conversationId === conversationId || attempt.conversationId && conversation
          && registry!.canonicalConversationId(attempt.conversationId as ViewerConversationId) === conversation.id) return { pipeline, attempt,
          stage: pipeline.stages.find(stage => stage.id === run.stageId) };
      }
    }
  }
  return null;
}

/** A rollback reader retains queued work whose pipeline semantics it cannot
 * execute. Read the raw keyed owner because ordinary projections quarantine it. */
export function pipelineRequiresReaderUpgrade(conversationId: string, registry: AgentRegistry): boolean {
  if (PIPELINES_SCHEMA_VERSION >= 6) return false;
  try {
    return registry.conversationMemberships(conversationId as ViewerConversationId).some(member => {
      if (member.kind !== "pipeline") return false;
      if (pipelineRequiresNewerReader(member.containerId)) return true;
      return ["integration-resolve", "integration-review", "integration-fix"].includes(member.stageId ?? "")
        && !findPipelineRecord(member.containerId);
    });
  } catch {
    throw new StructuredDispatchDeferredError("pipeline format authority is temporarily unreadable");
  }
}

/** A stopped attempt retains its checkout until its controller replaces it.
 * Late sends and on-demand recovery cannot take that checkout back. */
export function assertPipelineTurnAllowed(conversationId: string, registry?: AgentRegistry): void {
  if (registry && pipelineRequiresReaderUpgrade(conversationId, registry)) {
    throw new StructuredDispatchDeferredError("pipeline requires a newer reader; queued input is retained");
  }
  if (pipelineOwner(conversationId, registry)?.attempt.suspension) {
    throw new StructuredSendRefusedError("pipeline attempt is suspended; its controller owns recovery");
  }
}

async function notifyLimitedConversation(registry: AgentRegistry, conversation: RegistryConversation, incident: string, reset?: number | null) {
  const generation = conversation.generations.at(-1);
  const engine = conversation.engine;
  if (!generation?.accountId || (engine !== "claude" && engine !== "codex")) return;
  const project = conversationProjectKey(conversation.projectOwnership, generation.launchProfile);
  if (!project) return;
  const accounts = engine === "claude" ? await listClaudeAccountsAsync() : listCodexAccounts();
  const label = accounts.find(item => item.id === generation.accountId)?.label ?? engine + " account";
  if (registry.conversation(conversation.id)?.generations.at(-1)?.id !== generation.id) return;
  const at = reset ?? accountQuotaVerdict(registry.quotaObservations(engine), generation.accountId, Date.now(), generation.launchProfile.model).resetsAt;
  const title = generation.launchProfile.title?.slice(0, 140) || "Conversation " + conversation.id.slice(-8);
  await queueUsageLimit(project, incident, usageLimitDetail(title, label, at));
}

/** A terminal provider error has already ended this turn. Never enqueue a continuation. */
export async function observeUsageLimit(registry: AgentRegistry, conversationId: string, key: SessionKey, turn: string) {
  if (key.engine !== "codex" && key.engine !== "claude") return;
  const conversation = registry.conversation(conversationId as ViewerConversationId);
  const generation = conversation?.generations.at(-1);
  if (!conversation || !generation || generation.id !== key.sessionId
    || registry.conversationMemberships(conversation.id).some(item => item.kind === "pipeline" || item.kind === "orchestrator")) return;
  const evidence = await durableStageTurnEvidence(key.engine, generation.path);
  const message = evidence?.turn === "terminal" && evidence.terminalProviderMessage;
  if (!message || !stageTurnEvidenceCurrent(evidence) || registry.conversation(conversation.id)?.generations.at(-1)?.id !== key.sessionId) return;
  if (message.usageLimit || classifyProviderCondition(key.engine, message.errorClass, message.text).kind === "usage_limit") {
    await notifyLimitedConversation(registry, conversation, JSON.stringify([conversation.id, key.sessionId, turn]), message.usageLimit?.resetsAt);
  }
}

interface GuardPassState {
  registryRevision: number;
  obligationRevision: number;
  hosts: unknown;
  fallbackAt: number;
  cursor: string;
  store: ReturnType<typeof accountGuardObligationStore>;
  running?: Promise<void>;
}
const shared = process as typeof process & { __llvAccountGuardPasses?: WeakMap<AgentRegistry, GuardPassState> };
const passes = shared.__llvAccountGuardPasses ??= new WeakMap<AgentRegistry, GuardPassState>();
export const ACCOUNT_GUARD_FALLBACK_MS = 30_000;

export type GuardSamples = Record<"codex" | "claude", ReturnType<AgentRegistry["quotaObservations"]>>;
type GuardHosts = readonly { key: SessionKey; host: EngineHost }[];

async function runAccountCreditGuard(registry: AgentRegistry,
  readHosts: GuardHosts | ((samples: GuardSamples) => GuardHosts),
  stop: (key: SessionKey, host: EngineHost) => Promise<boolean>,
  operatorStopped: (conversationId: string, since: string) => Promise<boolean>): Promise<void> {
  const state = passes.get(registry)!;
  const store = state.store;
  const samples = { codex: registry.quotaObservations("codex"), claude: registry.quotaObservations("claude") };
  const hosts = typeof readHosts === "function" ? readHosts(samples) : readHosts;
  const stops = await Promise.allSettled(hosts.map(async item => {
    const engine = item.key.engine;
    if (engine !== "codex" && engine !== "claude") return;
    const entry = registry.hostEntry(item.key);
    if (!entry?.artifactPath) return;
    const conversation = registry.conversationForPath(entry.artifactPath);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation || generation.id !== item.key.sessionId) return;
    const accountId = generation.accountId;
    if (!accountId) return;
    const blocked = (readings: typeof samples.codex) =>
      accountQuotaVerdict(readings, accountId, Date.now(), generation.launchProfile.model).capacity === "exhausted"
      && !(engine === "codex" && turboCreditExemptFor(conversationProjectKey(conversation.projectOwnership, generation.launchProfile), accountId));
    if (!blocked(samples[engine])) return;
    const owner = pipelineOwner(conversation.id, registry);
    if (owner && openRuntimeSwitch(owner.attempt)) return;
    const reviewer = registry.conversationMemberships(conversation.id).some(membership => membership.kind === "flow" && membership.role === "reviewer");
    const seat = activeOrchestratorSeats().find(item => item.conversationId?.startsWith("conversation_")
      && registry.canonicalConversationId(item.conversationId as ViewerConversationId) === conversation.id);
    const health = await item.host.health().catch(() => null);
    const stillBlocked = () => {
      const current = registry.conversation(conversation.id)?.generations.at(-1);
      return current?.id === generation.id && current.accountId === accountId
        && registry.hostEntry(item.key)?.claimEpoch === entry.claimEpoch && blocked(registry.quotaObservations(engine));
    };
    if (!stillBlocked()) return;
    const facts = item.host.agentControlState?.() ?? (health && hostControlFactsFromHealth(health));
    const turnRef = facts ? facts.turnId : checkpointControlFacts(entry.structuredHost).turnId;
    if (!turnRef && (facts ? facts.status !== "active" && facts.status !== "attention" : entry.status !== "live")) return;
    const { obligation: currentCut } = await store.record({ conversationId: conversation.id, engine, hostKey: sessionKeyId(item.key), path: generation.path,
      owner: health?.pid ? { pid: health.pid, startIdentity: health.processStartIdentity } : entry.structuredHost?.process ?? null,
      claimEpoch: entry.claimEpoch, turnRef, boundary: "usage-limit", reason: "account-guard",
      checkpoint: { lastEventKind: null, lastEventAt: Date.now() }, seat: seat ? { project: seat.project, seatEpoch: seat.seatEpoch } : null,
      ...(owner?.stage?.kind === "run" ? { answeredBy: STAGE_CUT_RESOLUTION } : reviewer ? { answeredBy: REVIEWER_CUT_RESOLUTION } : {}) });
    // A native directory cursor can move while older pointers are removed.
    // Verify an empty cleanup pass before stopping; each read still admits
    // at most 64 records, and each discharge keeps its ordinary durable row.
    for (;;) {
      let discharged = false;
      for await (const page of store.conversationPages(conversation.id)) for (const older of page) {
        if (older.id !== currentCut.id && older.reason === "account-guard" && older.state === "owed" && older.conversationId === conversation.id) {
          await store.update(older.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "a newer active turn owns recovery" });
          discharged = true;
          await yieldToRuntime();
        }
      }
      if (!discharged) break;
    }
    if (!stillBlocked()) return;
    if (!await stop(item.key, item.host)) throw new Error("usage guard could not confirm host termination");
  }));
  const failures = stops.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), "usage guard termination remains pending");
  const { obligations: page, nextCursor, acknowledge } = await store.scanPage();
  for (const obligation of page) {
    if (obligation.reason !== "account-guard") continue;
    if (obligation.state === "submitted") {
      const outcome = submittedContinuationOutcome(obligation, registry.readOnlySnapshot(), id => registry.canonicalConversationId(id));
      if (outcome) {
        await store.update(obligation.id, { state: outcome.state, resolvedAt: outcome.at ?? new Date().toISOString(), resolution: outcome.resolution });
        continue;
      }
    }
    if (obligation.state !== "owed" && obligation.state !== "submitted") continue;
    const conversation = registry.conversation(obligation.conversationId);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation || conversation.supersededBy) continue;
    if (obligation.seat && !activeOrchestratorSeats().some(seat => seat.project === obligation.seat!.project
      && seat.seatEpoch === obligation.seat!.seatEpoch && seat.conversationId?.startsWith("conversation_")
      && registry.canonicalConversationId(seat.conversationId as ViewerConversationId) === conversation.id)) {
      await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "the orchestrator seat was rotated" });
      continue;
    }
    const source = conversation.generations.find(item => sessionKeyId({ engine: conversation.engine, sessionId: item.id }) === obligation.hostKey);
    if (!source || generation.id !== source.id) {
      await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "conversation moved explicitly" });
      continue;
    }
    if (await operatorStopped(conversation.id, obligation.recordedAt)) {
      await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(), resolution: "operator stopped the conversation after the guard" });
      continue;
    }
    const entry = registry.hostEntry(obligation.hostKey);
    if (entry && entry.status !== "dead" && entry.status !== "unhosted") continue;
    if (!pipelineOwner(conversation.id, registry) && !obligation.seat) {
      const key = obligation.turnRef ? JSON.stringify([conversation.id, generation.id, obligation.turnRef]) : obligation.id;
      await notifyLimitedConversation(registry, conversation, key);
    }
    await store.update(obligation.id, { state: "discharged", resolvedAt: new Date().toISOString(),
      resolution: "usage limit reached, explicit continuation required" });
  }
  acknowledge();
  state.cursor = nextCursor ?? "";
}

export function enforceAccountCreditGuard(registry: AgentRegistry, hosts: Parameters<typeof runAccountCreditGuard>[1],
  stop: Parameters<typeof runAccountCreditGuard>[2], operatorStopped: Parameters<typeof runAccountCreditGuard>[3],
  options: { onlyIfChanged?: boolean; now?: number } = {}): Promise<void> {
  let state = passes.get(registry);
  const directory = interruptionObligationDirectory(registry.filename);
  if (!state) {
    state = { registryRevision: -1, obligationRevision: -1, hosts: null, fallbackAt: 0, cursor: "",
      store: accountGuardObligationStore(directory) };
    passes.set(registry, state);
  }
  if (state.running) return state.running;
  const registryRevision = registry.accountCreditGuardRevision();
  const obligationRevision = accountGuardObligationRevision(directory);
  const hostToken = Array.isArray(hosts) && hosts.length === 0 ? null : hosts;
  const now = options.now ?? performance.now();
  if (options.onlyIfChanged && !state.cursor && state.registryRevision === registryRevision && state.obligationRevision === obligationRevision
    && state.hosts === hostToken && now < state.fallbackAt) return Promise.resolve();
  const current = state;
  const work = withViewerOperation("controller.account-credit-guard", () =>
    runAccountCreditGuard(registry, hosts, stop, operatorStopped));
  current.running = work.then(() => {
    // Remember the revision that was actually inspected. Changes during any
    // await stay dirty, including a cut or receipt this pass wrote itself.
    current.registryRevision = registryRevision;
    current.obligationRevision = obligationRevision;
    current.hosts = hostToken;
    current.fallbackAt = now + ACCOUNT_GUARD_FALLBACK_MS;
  }).catch(error => {
    // Even a fallback pass can fail at an unchanged revision. Keep it dirty
    // until its retained page has been reconciled and acknowledged.
    current.cursor = "pending";
    throw error;
  }).finally(() => { current.running = undefined; });
  return current.running;
}
