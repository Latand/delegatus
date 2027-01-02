import { ReconciliationPass, type SubjectStep } from "./pass";
import { cacheAgentObservation, clearAgentObservations } from "./projectionCache";
import { listenForAgentStateInvalidation } from "./invalidation";
import { statePath } from "@/lib/configDir";
import { hotStateWriterRevision } from "@/lib/state/hotStateAuthority";
import { hostTurnRecordIdentity, readCodexRetirementTurnLedger } from "@/lib/runtime/eventStore";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import { observeAgentProcess } from "./process";
import fs from "node:fs";
import { dirname } from "node:path";
import crypto from "node:crypto";
import { agentRegistry, structuredClaimIdentity, type AgentRegistry, type AgentRegistryEntry, type RegistryFile } from "@/lib/agent/registry";
import { registryCollectionPage, registryConversationsForEntryKey, registryKeysMatchingBounded } from "@/lib/agent/sqliteRegistryStore";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { yieldToRuntime } from "@/lib/cooperative";
import { verifiedBackgroundWork } from "@/lib/pipelines/backgroundTasks";
import { AGENT_STATE_POLICY, evaluateAgentState, fact, hostMemoryTurn, unknown, type AgentFacts, type AgentProjection, type AgentStateMetrics, type Evidence, type NativeTurn } from "./model";
import { recoverClaudeTurnEnd, type TurnJournalClient } from "./recoveredTurnEnd";
import { AgentTranscriptCache, fileSignature, transcriptVersionMatches } from "./transcript";
import { acknowledgeAgentProjection, artifactRevision, commitAgentObservation, conversationRevision, entryRevision,
  readAgentProjection, readAgentStateMetrics, recordPassTiming, readAgentStatesPage, subjectId, copyAgentStateRow, recordAgentProcessEnded, pruneTerminalAgentProjection } from "./store";

const digest = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v)).digest("hex");
// Metrics accept 128 characters. An engine prefix plus a maximum-length
// Antigravity session id can exceed that even though each part is valid.
function scanKey(entry: AgentRegistryEntry): string {
  const key = sessionKeyId(entry.key);
  return key.length <= 128 ? key : "~" + digest(key);
}
export const AGENT_STATE_INTERVAL_MS = AGENT_STATE_POLICY.reconcileMs;
type Memory = { terminalPending?: boolean; activeTurnRef: string | null; pendingAttention: string[]; eventCursor: number; nativeTurnId?: string | null; promptOrdinal?: number | null; startedAt?: number | null; attentionUnverified?: boolean };
export interface AgentStatePorts {
  registry: AgentRegistry;
  now: () => number;
  owns: () => boolean;
  process: (identity: ProcessIdentity) => "alive" | "dead" | "unverified";
  memory: (entry: AgentRegistryEntry, conversationId: string | null) => Memory | null;
  publish: (projection: AgentProjection, current: () => boolean, step?: SubjectStep) => Promise<boolean>;
  monotonic?: () => number;
  subjectMs?: number;
  release: string;
  backgroundWork?: typeof verifiedBackgroundWork;
  settleMemory?: (entry: AgentRegistryEntry, conversationId: string | null, turn: NativeTurn) => boolean;
  runtimeClient?: () => TurnJournalClient | null;
}
function nativeBoundaryId(turn: NativeTurn | null): string | null {
  return turn?.nativeId ?? (turn?.promptOrdinal != null ? `ordinal:${turn.promptOrdinal}` : null);
}
function snapshotFacts(file: RegistryFile, entry: AgentRegistryEntry) {
  const conversations = registryConversationsForEntryKey(file, sessionKeyId(entry.key));
  const conversation = conversations.find(row => row.generations.at(-1)?.id === entry.key.sessionId) ?? conversations[0];
  const ids = conversations.map(row => row.id);
  const receiptKeys = registryKeysMatchingBounded(file, "receipts", [
    { field: "key.sessionId", value: entry.key.sessionId },
    { field: "state", value: ["starting", "path-pending", "pane-bound", "host-verified", "prompt-delivered"] },
  ], 33);
  const receipts = receiptKeys.map(key => file.receipts[key]!).filter(row => row.key?.engine === entry.key.engine);
  const deliveryKeys = ids.length ? registryKeysMatchingBounded(file, "heldDeliveries", [
    { field: "conversationId", value: ids }, { field: "state", value: ["held", "assigned", "delivery-uncertain"] },
  ], 33) : [];
  const deliveries = deliveryKeys.map(key => file.heldDeliveries[key]!);
  const ownerKeys = ids.length ? registryKeysMatchingBounded(file, "deliveryOperationOwners", [
    { field: "conversationId", value: ids }, { field: "custodyState", value: "pending" },
  ], 33) : [];
  const owners = ownerKeys.map(key => file.deliveryOperationOwners[key]!);
  const obligations = [
    ...(entry.pendingAction ? [`pending-${entry.pendingAction}`] : []),
    ...receipts.filter(row => !["completed", "failed", "conflicted"].includes(row.state)).map(row => `launch:${row.state}`),
    ...deliveries.filter(row => row.state !== "delivered").map(row => `delivery:${row.state}`),
    ...owners.filter(row => !row.terminalState).map(() => "delivery-owner"),
    ...((entry.structuredTerminationSurvivors?.length ?? 0) ? ["retained-descendants"] : []),
  ];
  return { conversationId: conversation?.id ?? null, conversationRevision: conversationRevision(file, entry),
    conversationCurrent: conversation?.generations.at(-1)?.id === entry.key.sessionId, conversationTurnState: conversation?.turn.state ?? null,
    obligationsComplete: Math.max(receiptKeys.length, deliveryKeys.length, ownerKeys.length) < 33,
    obligations, obligationsRevision: digest([receipts, deliveries, owners]),
    artifactBound: Boolean(conversations.some(row => row.generations.some(g => g.id === entry.key.sessionId && g.path === entry.artifactPath))) };
}
export class AgentStateService {
  readonly cache = new AgentTranscriptCache();
  private running: Promise<void> | null = null;
  private refreshing = false;
  private readonly rssSamples = new Map<string, { bytes: number; at: number }>();
  private generation = 0;
  private readonly invalidated = new Set<string>();
  private invalidationTimer: ReturnType<typeof setTimeout> | null = null;
  private unlisten: (() => void) | null = null;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private dueTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly due = new Map<string, number>();
  private readonly writer = captureProcessIdentity(process.pid);
  constructor(readonly ports: AgentStatePorts) {}
  start(schedule: typeof setInterval = setInterval): void {
    if (this.timer) return;
    this.stopped = false;
    this.unlisten = listenForAgentStateInvalidation((filename, key) => {
      if (filename === this.ports.registry.filename) this.invalidate(sessionKeyId(key));
    });
    this.timer = schedule(() => { void this.request().catch(error => console.error("[agent state] reconciliation failed", error)); }, AGENT_STATE_INTERVAL_MS);
    this.timer.unref?.();
    void this.request().catch(error => console.error("[agent state] startup failed", error));
  }
  stop(): void {
    this.stopped = true; this.generation++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unlisten?.(); this.unlisten = null;
    if (this.invalidationTimer) clearTimeout(this.invalidationTimer);
    this.invalidationTimer = null; this.invalidated.clear();
    if (this.dueTimer) clearTimeout(this.dueTimer);
    this.dueTimer = null; this.due.clear(); this.cache.clear(); clearAgentObservations();
  }
  invalidate(entryKey: string): void {
    if (this.stopped || !this.ports.owns()) return;
    if (this.invalidated.size < 4096) this.invalidated.add(entryKey);
    if (this.invalidationTimer) return;
    this.invalidationTimer = setTimeout(() => {
      this.invalidationTimer = null;
      if (this.running) { this.invalidate(entryKey); return; }
      const generation = this.generation;
      const allowed = () => !this.stopped && this.generation === generation && this.ports.owns();
      const keys = [...this.invalidated].slice(0, 32);
      this.refreshing = true;
      const pending = withViewerOperation("agents.reconcile", async () => {
        const pass = this.newPass();
        for (const key of keys) {
          if (!allowed() || pass.expired) break;
          this.invalidated.delete(key);
          const entry = this.ports.registry.agentStateRead(file =>
            file.entries[key]?.structuredHost?.process ? copyAgentStateRow(file.entries[key]!) : null);
          if (entry) await this.observe(entry, allowed, pass, true);
          await yieldToRuntime();
        }
      });
      this.running = pending;
      void pending.finally(() => {
        this.refreshing = false;
        if (this.running === pending) this.running = null;
        this.armDueWake();
        const next = this.invalidated.values().next().value;
        if (next) this.invalidate(next);
      }).catch(error => console.error("[agent state] changed refresh failed", error));
    }, 100);
    this.invalidationTimer.unref?.();
  }
  observeResourceSample(rows: readonly { agentState?: { subject: string }; rssBytes: number }[], at: number): void {
    if (!Number.isFinite(at)) return;
    for (const row of rows) {
      if (!row.agentState || !Number.isFinite(row.rssBytes) || row.rssBytes < 0) continue;
      this.rssSamples.delete(row.agentState.subject);
      this.rssSamples.set(row.agentState.subject, { bytes: row.rssBytes, at });
    }
    while (this.rssSamples.size > 4096) this.rssSamples.delete(this.rssSamples.keys().next().value!);
  }
  request(): Promise<void> {
    // A continuous stream of keyed changes must still let the census run.
    if (this.running) return this.refreshing ? this.running.then(() => this.request()) : this.running;
    const pending = new Promise<void>(resolve => setImmediate(resolve)).then(() => withViewerOperation("agents.reconcile", () => this.cycle()));
    this.running = pending;
    void pending.finally(() => { if (this.running === pending) { this.running = null; this.armDueWake(); } }).catch(() => undefined);
    return pending;
  }
  private newPass() {
    return new ReconciliationPass(this.ports.monotonic ?? (() => performance.now()), this.ports.subjectMs);
  }

  // A closed generation needs no more transcript parsing or journal writes.
  // Check for new work even across a restart. Invalidation always forces a
  // fresh observation, as does a change to any volatile source below.
  private settled(entry: AgentRegistryEntry): AgentProjection | null {
    const { registry, now } = this.ports;
    const row = readAgentProjection(registry, subjectId(entry));
    if (!row || row.facts.revision !== entryRevision(entry) || row.divergence || row.verdict.missing.length) return null;
    const facts = row.facts;
    if (!facts.turn.determined || facts.turn.value.state !== "closed"
      || !facts.obligations.determined || facts.obligations.value.length
      || !facts.attention.determined || facts.attention.value.length
      || !facts.transcript.determined || !facts.owner.determined || !facts.process.determined) return null;
    const at = now();
    const rss = this.rssSamples.get(row.subject);
    if ((rss && at >= rss.at && at - rss.at < AGENT_STATE_INTERVAL_MS ? rss.bytes : null) !== row.rssBytes) return null;
    const source = registry.agentStateRead(file => {
      const current = file.entries[row.entryKey];
      return current && entryRevision(current) === facts.revision ? snapshotFacts(file, current) : null;
    });
    if (!source?.artifactBound || source.conversationId !== row.conversationId
      || !source.obligationsComplete || source.obligations.length
      || source.conversationCurrent && source.conversationTurnState === "busy" && row.busyConversationRevision !== source.conversationRevision
      || source.conversationCurrent !== row.publishable) return null;
    const memory = source.conversationCurrent ? this.ports.memory(entry, row.conversationId) : null;
    const owner = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    if (facts.owner.value === "held") {
      if (!owner || this.ports.process(owner) !== "alive" || !memory || memory.terminalPending
        || memory.activeTurnRef !== null || memory.attentionUnverified || memory.pendingAttention.length
        || memory.eventCursor !== row.observedEventCursor
        || memory.nativeTurnId != null && memory.nativeTurnId !== facts.turn.value.nativeId) return null;
    } else if (memory || facts.owner.value !== "absent"
      || entry.claimOwner !== null && (!owner || this.ports.process(owner) !== "dead")) return null;
    if (this.ports.process(facts.process.value.identity) !== facts.process.value.status) return null;
    if (facts.turn.evidence.source === "operation-ledger"
      && hostTurnRecordIdentity(entry.key.sessionId) !== facts.turn.evidence.ref) return null;
    try {
      if (fileSignature(fs.statSync(entry.artifactPath!, { bigint: true })) !== facts.transcript.value.signature) return null;
    } catch { return null; }
    // Refresh only the evidence just verified, on the detached copy.
    for (const { evidence } of [facts.process, facts.owner, facts.attention]) {
      if (evidence.validUntil !== undefined) {
        evidence.observedAt = at;
        evidence.validUntil = at + AGENT_STATE_POLICY.observationMs;
      }
    }
    cacheAgentObservation(row);
    this.due.delete(row.subject);
    return row;
  }

  private async observe(entry: AgentRegistryEntry, allowed: () => boolean, pass: ReconciliationPass, changed = false) {
    try {
      return await pass.run(scanKey(entry), "registry", async step => {
        const current = () => allowed() && step.current();
        if (!changed && entry.structuredHost?.activeTurnRef === null) {
          const settled = this.settled(entry);
          if (settled) {
            if (settled.pendingPublication && current() && step.canPublish()) await this.publish(entry, settled, current, step);
            return settled;
          }
        }
        return this.reconcile(entry, current, step);
      });
    } catch (error) {
      console.error("[agent state] subject deferred", error);
      return null;
    }
  }

  private async cycle(): Promise<void> {
    const generation = this.generation;
    const allowed = () => !this.stopped && this.generation === generation && this.ports.owns();
    if (!allowed()) return;
    const { registry, now } = this.ports;
    const pass = this.newPass();
    const cursor = readAgentStateMetrics(registry).afterKey;
    // After an outage, give the next session the first transport probe.
    // Freeze the rotation for a partial census, even if another probe fails.
    const pivot = registry.agentStateRead(file =>
      file.agentStateMetrics[cursor === null ? "publication" : "scanPivot"]?.afterKey ?? null);
    const compare = (a: string, b: string) =>
      (pivot === null ? 0 : Number(a <= pivot) - Number(b <= pivot)) || (a < b ? -1 : a > b ? 1 : 0);
    const entries = registry.agentStateProcessEntries()
      .map(entry => ({ entry, key: scanKey(entry) }))
      .sort((a, b) => compare(a.key, b.key));
    if (entries.length) pass.note("discovery");
    const start = cursor === null ? 0 : entries.findIndex(row => compare(row.key, cursor) > 0);
    let next = start < 0 ? entries.length : start;
    let failures = cursor === null ? 0 : registry.agentStateRead(file => file.agentStateMetrics.scanProgress?.subjectsDeferred ?? 1);
    const checkpoint = (file: RegistryFile, readMetrics: () => AgentStateMetrics) => {
      const metrics = readMetrics();
      metrics.afterKey = entries[next - 1]?.key ?? cursor;
      metrics.subjectsDeferred = entries.length - next + failures;
      file.agentStateMetrics.current = metrics;
      file.agentStateMetrics.scanProgress = { ...metrics, subjectsDeferred: failures };
      if (pass.publicationFailure) file.agentStateMetrics.publication = { ...metrics, afterKey: pass.publicationFailure };
      if (pivot && next < entries.length) file.agentStateMetrics.scanPivot = { ...metrics, afterKey: pivot };
      else if (pivot && file.agentStateMetrics.scanPivot) delete file.agentStateMetrics.scanPivot;
      return metrics;
    };
    while (next < entries.length && allowed() && (next === start || !pass.expired)) {
      const row = await this.observe(entries[next]!.entry, allowed, pass);
      if (!row || row.verdict.missing.length) failures++;
      next++;
      if (pass.expired) break;
      if ((next - start) % 32 === 0 && next < entries.length) {
        const since = pass.clock();
        await registry.deliveryWriteOrBusy({ label: "agent-state.cursor", waitDeadlineAt: pass.writeDeadlineAt }, () => {
          if (allowed()) registry.agentStateWrite(checkpoint);
        });
        pass.note("checkpoint", since);
      }
      await yieldToRuntime();
    }
    if (!allowed()) return;
    const maintenanceAfter = registry.agentStateRead(file => file.agentStateMetrics.maintenance?.afterKey ?? "");
    const maintenance = pass.expired ? [] : readAgentStatesPage(registry, maintenanceAfter, 32);
    let maintenanceCursor: string | null = maintenanceAfter || null;
    for (const row of maintenance) {
      if (pass.expired) break;
      if (!allowed()) return;
      const since = pass.clock();
      const identity = row.facts.process.determined ? row.facts.process.value.identity : null;
      if (identity && row.verdict.state !== "dead" && this.ports.process(identity) === "dead") {
        await registry.deliveryWriteOrBusy({ label: "agent-state.ended", waitDeadlineAt: pass.writeDeadlineAt }, () => recordAgentProcessEnded(registry, row, {
          version: 1, id: `${String(now()).padStart(14, "0")}:${digest([row.subject, "process-ended"]).slice(0, 40)}`,
          subject: row.subject, at: now(), from: row.verdict.state, to: "dead", reason: "recorded process ended; retained obligations preserved",
          divergence: null, writer: this.writer, release: this.ports.release, evidence: [row.facts.process.evidence],
        }, () => allowed() && this.ports.process(identity) === "dead"));
      }
      if (row.verdict.state === "dead") await registry.deliveryWriteOrBusy({ label: "agent-state.prune", waitDeadlineAt: pass.writeDeadlineAt }, () => {
        if (allowed()) pruneTerminalAgentProjection(registry, row.subject, now(), allowed);
      });
      pass.note("maintenance", since);
      maintenanceCursor = row.subject;
      await yieldToRuntime();
    }
    if (!allowed()) return;
    if (!pass.expired && maintenance.length < 32) maintenanceCursor = null;
    const complete = next === entries.length;
    const checkpointStarted = pass.clock();
    await registry.deliveryWriteOrBusy({ label: "agent-state.cycle", waitDeadlineAt: pass.writeDeadlineAt }, () => {
      if (!allowed()) return;
      registry.agentStateWrite((file, readMetrics) => {
        const metrics = checkpoint(file, readMetrics);
        metrics.at = now();
        if (complete) { metrics.afterKey = null; if (!failures) metrics.lastCompleteReconciliationAt = now(); metrics.subjectsDeferred = failures; }
        file.agentStateMetrics.current = metrics;
        file.agentStateMetrics.scanProgress = { ...metrics, subjectsDeferred: complete ? 0 : failures };
        file.agentStateMetrics.maintenance = { ...metrics, afterKey: maintenanceCursor };
        const sampleKey = `series:${String(Math.floor(now() / 60_000)).padStart(14, "0")}`;
        file.agentStateMetrics[sampleKey] = { ...metrics };
        // Prune a bounded page per cycle. Totals outlive journal/series rows.
        const journalPage = registryCollectionPage(file, "agentStateJournal", file.agentStateMetrics.journalMaintenance?.afterKey ?? "", 256);
        for (const key of journalPage) {
          if (file.agentStateJournal[key]!.at < now() - 7 * 86400_000 || metrics.journalRows > 16384) {
            delete file.agentStateJournal[key]; metrics.journalRows = Math.max(0, metrics.journalRows - 1);
          }
        }
        file.agentStateMetrics.journalMaintenance = { ...metrics, afterKey: journalPage.length === 256 ? journalPage.at(-1)! : null };
        for (const key of registryCollectionPage(file, "agentStateMetrics", "series:", 256)) {
          if (key.startsWith("series:") && file.agentStateMetrics[key]!.at < now() - 86400_000) {
            delete file.agentStateMetrics[key];
            delete file.agentStateMetrics[`latency:${key}`];
          }
        }
        pass.note("checkpoint", checkpointStarted);
        recordPassTiming(file, sampleKey, metrics, pass.slowestStep);
      });
    });
  }
  private armDueWake(): void {
    if (this.dueTimer) clearTimeout(this.dueTimer);
    this.dueTimer = null;
    if (!this.timer || !this.due.size || this.stopped) return;
    const next = Math.min(...this.due.values());
    this.dueTimer = setTimeout(() => { this.dueTimer = null; void this.request().catch(error => console.error("[agent state] due refresh failed", error)); }, Math.max(1, next - this.ports.now()));
    this.dueTimer.unref?.();
  }
  async reconcile(entry: AgentRegistryEntry, allowed = () => !this.stopped && this.ports.owns(), step?: SubjectStep): Promise<AgentProjection | null> {
    const { registry, now } = this.ports;
    const process = entry.structuredHost?.process;
    if (!process || !allowed()) return null;
    const revision = entryRevision(entry);
    const source = registry.agentStateRead(file => snapshotFacts(file, entry));
    const previous = readAgentProjection(registry, subjectId(entry));
    if (previous?.facts.revision === revision) this.cache.seed({ engine: entry.key.engine, path: entry.artifactPath ?? "", revision: artifactRevision(entry), anchor: entry.structuredHost!.agentStateNativePromptAnchor },
      { turn: previous.facts.turn, transcript: previous.facts.transcript });
    const input = { engine: entry.key.engine, path: entry.artifactPath ?? "", revision: artifactRevision(entry),
      localRef: entry.structuredHost!.activeTurnRef, observedAt: now(), anchor: entry.structuredHost!.agentStateNativePromptAnchor };
    const legacyConflictSignature = previous?.divergence === "native-open-memory-idle" && previous.nativeConflicts === undefined
      && previous.facts.transcript.determined ? previous.facts.transcript.value.signature : undefined;
    const legacyOpen = legacyConflictSignature ? this.cache.cachedOpen(input, legacyConflictSignature) : null;
    step?.mark("transcript");
    const native = await this.cache.acquire(input);
    if (!allowed()) return null;
    const tailTerminal = native.tailTerminal;
    step?.mark("codex-ledger");
    const codexLedger = entry.key.engine === "codex" && entry.status === "idle" && entry.structuredHost!.activeTurnRef === null
      && source.conversationCurrent && source.artifactBound && tailTerminal?.id
      ? await readCodexRetirementTurnLedger(entry.key.sessionId, tailTerminal.id, entry.structuredHost!.eventCursor) : null;
    if (!allowed()) return null;
    const codexTranscriptCurrent = Boolean(codexLedger && native.transcript.determined
      && await transcriptVersionMatches(entry.artifactPath!, native.transcript.value.signature));
    if (!allowed()) return null;
    step?.mark("background");
    const priorBackground = previous?.retainedBackground === null ? null : previous?.retainedBackground
      ?? (previous?.facts.obligations.determined ? previous.facts.obligations.value.filter(value => value.startsWith("background:"))
        .map(value => value.slice("background:".length)) : []);
    const background = entry.key.engine === "claude" && native.transcript.determined && source.artifactBound
      ? await (this.ports.backgroundWork ?? verifiedBackgroundWork)(entry.artifactPath!, now(),
        previous && priorBackground?.length ? { names: priorBackground, observedAt: previous.facts.obligations.evidence.observedAt } : undefined) : null;
    if (!allowed()) return null;
    if (entry.key.engine === "claude" && native.transcript.determined) {
      try {
        if (fileSignature(fs.statSync(entry.artifactPath!, { bigint: true })) !== native.transcript.value.signature) return null;
      } catch { return null; }
    }
    step?.mark("claude-ledger");
    const ledgerPath = entry.key.engine === "claude" && entry.structuredHost!.activeTurnRef && (!native.turn.determined || native.turn.value.nativeId !== entry.structuredHost!.agentStateNativeTurnId)
      ? statePath("structured-host-events", `${encodeURIComponent(entry.key.sessionId)}.jsonl`) : null;
    const ledger = ledgerPath ? await this.cache.acquire({ engine: "claude-ledger", path: ledgerPath, revision: artifactRevision(entry),
      localRef: entry.structuredHost!.activeTurnRef, observedAt: now() }) : null;
    if (!allowed()) return null;
    step?.mark("facts");
    const current = registry.hostEntry(entry.key);
    if (!current || entryRevision(current) !== revision) return null;
    const observedAt = now();
    const ev = (source: Evidence["source"], ref: string, volatile = false): Evidence => ({ source, observedAt, subjectRevision: revision, ref,
      ...(volatile ? { validUntil: observedAt + AGENT_STATE_POLICY.observationMs } : {}) });
    const processStatus = this.ports.process(process);
    const processFact: AgentFacts["process"] = processStatus === "unverified" ? unknown("process identity unavailable", ev("proc", "process", true))
      : fact({ status: processStatus, identity: process }, ev("proc", "process", true));
    const claimIdentity = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    const claimStatus = claimIdentity ? this.ports.process(claimIdentity) : "unverified";
    const candidateMemory = source.conversationCurrent ? this.ports.memory(entry, source.conversationId) : null;
    if (candidateMemory?.terminalPending) return null;
    const memory = claimIdentity && claimStatus === "alive" && entry.structuredHost!.writerClaimEpoch === entry.claimEpoch
      && candidateMemory && candidateMemory.eventCursor >= entry.structuredHost!.eventCursor ? candidateMemory : null;
    let owner: AgentFacts["owner"];
    if (memory && entry.structuredHost!.writerClaimEpoch === entry.claimEpoch) owner = fact("held", ev("host-memory", "writer", true));
    else if (entry.claimOwner === null) owner = fact("absent", ev("registry-cache", "released", true));
    else {
      const identity = structuredClaimIdentity(entry.claimOwner);
      const status = identity ? this.ports.process(identity) : "unverified";
      owner = status === "dead" ? fact("absent", ev("proc", "writer-ended", true)) : unknown("holder binding cannot be verified", ev("proc", "writer", true));
    }
    let turn = native.turn;
    if (!source.artifactBound) turn = unknown("artifact-generation binding unverified", ev("registry-cache", "binding"));
    if (owner.determined && owner.value === "absent" && codexLedger && tailTerminal && codexTranscriptCurrent) {
      turn = fact({ state: "closed", nativeId: tailTerminal.id, localRef: null, opening: null,
        closing: tailTerminal.type, at: tailTerminal.at, tools: 0, outcome: codexLedger.status },
      { ...ev("operation-ledger", codexLedger.identity), ...(tailTerminal.at === null ? {} : { eventAt: tailTerminal.at }) });
    }
    if (memory) {
      // Host memory wins over a delayed native page. Incompatible current
      // memory remains an explicit divergence and cannot grant an effect.
      const startedAt = memory.startedAt ?? entry.structuredHost!.agentStateTurnStartedAt
        ?? (previous?.facts.turn.determined && previous.facts.turn.value.localRef === memory.activeTurnRef ? previous.facts.turn.value.at : null)
        ?? Date.parse(entry.updatedAt);
      const nativeOpening = native.turn.determined && native.turn.value.state === "open" && (entry.key.engine === "claude"
        ? native.turn.value.nativeId === memory.nativeTurnId
        : (entry.key.engine === "copilot" || entry.key.engine === "antigravity") ? native.turn.value.promptOrdinal === memory.promptOrdinal : true);
      const provisional = memory.activeTurnRef !== null && entry.key.engine !== "codex" && !nativeOpening;
      turn = fact({ ...hostMemoryTurn(memory.activeTurnRef), nativeId: entry.key.engine === "codex" ? memory.activeTurnRef : memory.nativeTurnId ?? null, opening: provisional ? "accepted" : nativeOpening && native.turn.determined ? native.turn.value.opening : null,
        closing: memory.activeTurnRef ? null : "host-terminal", at: memory.activeTurnRef ? startedAt : native.turn.determined ? native.turn.value.at : null, tools: 0 },
        { ...ev("host-memory", `seq:${memory.eventCursor}`), ...(provisional ? { validUntil: startedAt + AGENT_STATE_POLICY.startupGraceMs } : {}) });
    }
    const localRef = memory?.activeTurnRef ?? entry.structuredHost!.activeTurnRef;
    const idleMemoryNativeOpen = Boolean(memory && memory.activeTurnRef === null && source.artifactBound
      && native.turn.determined && native.turn.value.state === "open");
    const idleConflictDeadline = idleMemoryNativeOpen && entry.key.engine === "claude" && native.transcript.determined
      ? native.transcript.value.mtimeMs + AGENT_STATE_POLICY.startupGraceMs : null;
    const idleConflictExpired = idleConflictDeadline !== null && observedAt >= idleConflictDeadline;
    if (idleMemoryNativeOpen) {
      // Give delayed native writes one startup grace. An unchanged transcript
      // cannot leave an idle Claude host undetermined forever, including after
      // restart: the deadline comes from the file version's durable mtime.
      // Expiry preserves native open work; it never manufactures a terminal.
      turn = idleConflictExpired && native.turn.determined
        ? fact({ ...native.turn.value, localRef: null }, ev("native-transcript", "native-open-after-idle-conflict-grace"))
        : unknown("host-memory-idle-conflicts-with-native-open-turn", ev("native-transcript", "open-turn"));
    }
    const nativeClosed = native.turn.determined && native.turn.value.state === "closed";
    const correlation = nativeClosed && source.artifactBound && (entry.key.engine === "codex"
      ? native.turn.determined && native.turn.value.nativeId === localRef
      : entry.key.engine === "claude"
        ? native.turn.determined && (entry.structuredHost!.agentStateNativeTurnId != null || ledger?.turn.determined)
          && (native.turn.value.nativeId === entry.structuredHost!.agentStateNativeTurnId || ledger?.turn.determined && native.turn.value.nativeId === ledger.turn.value.nativeId)
        : native.turn.determined && entry.structuredHost!.agentStateNativePromptOrdinal != null && entry.structuredHost!.agentStateNativePromptAnchor != null
          && native.turn.value.promptOrdinal === entry.structuredHost!.agentStateNativePromptOrdinal);
    const currentMemoryBoundary = !memory || entry.key.engine === "codex"
      || entry.key.engine === "claude" && (memory.nativeTurnId != null && native.turn.determined && native.turn.value.nativeId === memory.nativeTurnId)
      || (entry.key.engine === "copilot" || entry.key.engine === "antigravity") && (memory.promptOrdinal != null && native.turn.determined && native.turn.value.promptOrdinal === memory.promptOrdinal);
    // An idle Claude broker clears both turn references. Keep its held-owner
    // evidence alongside the generation-bound native terminal, so retirement
    // can distinguish completion from a memory-only idle observation. Any
    // retained native id must still agree; a later accepted turn stays ahead.
    if (entry.key.engine === "claude" && memory?.activeTurnRef === null && localRef === null
      && source.artifactBound && nativeClosed
      && (entry.structuredHost!.agentStateNativeTurnId == null || correlation)
      && (memory.nativeTurnId == null || currentMemoryBoundary)) turn = native.turn;
    if (localRef !== null && nativeClosed && !correlation && !memory) turn = unknown("boundary-unresolved", ev("native-transcript", "correlation"));
    const superseded = entry.key.engine === "codex" && source.artifactBound && native.turn.determined && native.turn.value.state === "open"
      && native.turn.value.nativeId !== null && native.turn.value.nativeId !== localRef && native.turn.value.opening !== null;
    const repair = Boolean(localRef !== null && owner.determined && (owner.value === "absent" && (correlation || superseded)
      || owner.value === "held" && correlation && currentMemoryBoundary && memory?.pendingAttention.length === 0
        && !memory.attentionUnverified && Boolean(this.ports.settleMemory)));
    let divergence = idleMemoryNativeOpen ? "native-open-memory-idle"
      : localRef !== null && (nativeClosed && correlation || superseded)
        ? (repair ? superseded ? "native-start-superseded-cache" : "native-terminal-cache-open" : "boundary-unresolved") : null;
    const attention = memory?.pendingAttention ?? entry.structuredHost!.agentStateAttention?.pending ?? entry.structuredHost!.pendingAttention;
    const attentionUnverified = memory?.attentionUnverified ?? entry.structuredHost!.agentStateAttention?.unverified ?? false;
    const cachedBackground = background?.state === "unreadable"
      && native.transcript.determined && previous?.facts.transcript.determined && previous.facts.transcript.value.signature === native.transcript.value.signature
      && previous.facts.obligations.determined
      && previous.facts.obligations.evidence.ref === `background-ledger:${native.transcript.value.signature}`
      ? previous.facts.obligations.value.filter(value => value.startsWith("background:")) : null;
    const backgroundKnown = entry.key.engine !== "claude" || (priorBackground !== null && (background?.state === "read" || cachedBackground !== null));
    const backgroundObligations = background?.state === "read" ? background.names.map(name => `background:${name}`) : cachedBackground ?? [];
    const activityTurn = turn.evidence.source === "operation-ledger" ? turn : native.turn;
    const transcript = source.artifactBound ? native.transcript : unknown("artifact-generation binding unverified", ev("registry-cache", "binding"));
    const facts: AgentFacts = { subject: subjectId(entry), engine: entry.key.engine, revision, process: processFact, owner, turn,
      attention: attentionUnverified || entry.structuredHost!.attentionVerified === false || attention.length > 16 || attention.some(ref => ref.length > 128) ? unknown("attention evidence missing", ev("registry-cache", "attention"))
        : fact(attention.slice(0, 32), ev(memory ? "host-memory" : "registry-cache", "attention", Boolean(memory))),
      activity: activityTurn.determined ? fact({ tools: activityTurn.value.tools,
        flags: blockingHostActivityFlags(entry.structuredHost!.activeFlags).slice(0, 16).map(flag => flag.slice(0, 64)),
        providerRetry: activityTurn.value.state === "open" && Boolean(entry.structuredHost!.providerRetry) }, ev(memory ? "host-memory" : "registry-cache", "activity"))
      : unknown("native activity boundary unavailable", ev("native-transcript", "activity")),
      transcript, obligations: !backgroundKnown
        ? unknown("background work coverage unavailable", ev("operation-ledger", "background-work"))
        : !source.obligationsComplete || source.obligations.length + backgroundObligations.length > 32 ? unknown("obligation coverage truncated", ev("operation-ledger", "obligations"))
        : fact([...source.obligations, ...backgroundObligations], ev("operation-ledger",
          entry.key.engine === "claude" && native.transcript.determined ? `background-ledger:${native.transcript.value.signature}` : "obligations")) };
    if (repair && native.turn.determined) facts.turn = fact({ ...native.turn.value, localRef: null }, native.turn.evidence);
    const repairConversation = source.conversationCurrent && owner.determined && owner.value === "absent" && facts.turn.determined
      && facts.turn.evidence.source === "native-transcript" && (facts.turn.value.state === "open" ? source.conversationTurnState !== "busy"
        : !["terminal", "idle"].includes(source.conversationTurnState ?? "unknown"));
    if (repairConversation && !divergence) divergence = "native-turn-conversation-cache";
    const rss = this.rssSamples.get(facts.subject);
    const measuredRss = rss && observedAt >= rss.at && observedAt - rss.at < AGENT_STATE_INTERVAL_MS ? rss : null;
    const projection: AgentProjection = { version: 1, subject: facts.subject, entryKey: sessionKeyId(entry.key), conversationId: source.conversationId,
      ...(!repair && !repairConversation && source.conversationCurrent && source.conversationTurnState === "busy"
        && facts.turn.determined && facts.turn.value.state === "closed" && { busyConversationRevision: source.conversationRevision }),
      ...(memory && { observedEventCursor: memory.eventCursor }),
      facts, verdict: evaluateAgentState(facts, observedAt), revision: 0, pendingPublication: false, publishable: source.conversationCurrent && facts.process.determined && facts.owner.determined && facts.turn.determined, divergence,
      divergenceKey: divergence ? digest([facts.subject, revision, source.conversationRevision, native.transcript.determined ? native.transcript.value.signature : "unknown"]) : previous?.divergenceKey ?? null, rssBytes: measuredRss?.bytes ?? null, ...(measuredRss ? { rssCapturedAt: measuredRss.at } : {}) };
    if (previous?.nativeConflicts === null) projection.nativeConflicts = null;
    else if (legacyConflictSignature || idleMemoryNativeOpen || previous?.nativeConflicts?.length) {
      const conflicts = new Set(previous?.nativeConflicts);
      const boundary = native.turn.determined ? native.turn.value : null;
      const id = nativeBoundaryId(boundary);
      // A legacy conflict did not store the open id. Recover it only from
      // the same transcript version, even if a newer version is now closed.
      const sameVersion = native.transcript.determined && native.transcript.value.signature === legacyConflictSignature;
      const previousId = nativeBoundaryId(legacyOpen ?? (sameVersion && boundary?.state === "open" ? boundary : null));
      if (previousId) conflicts.add(previousId);
      if (source.artifactBound && boundary?.state === "closed" && id) conflicts.delete(id);
      if (idleMemoryNativeOpen && id) conflicts.add(id);
      if ((legacyConflictSignature && !previousId) || (idleMemoryNativeOpen && !id)
        || Buffer.byteLength(JSON.stringify([...conflicts])) > 1024) projection.nativeConflicts = null;
      else if (conflicts.size) projection.nativeConflicts = [...conflicts];
    }
    if (entry.key.engine === "claude" && !facts.obligations.determined) {
      const names = priorBackground === null ? null : background?.state === "read" ? background.names : priorBackground;
      if (names === null || names.length > 32 || names.some(name => name.length > 245)
        || Buffer.byteLength(JSON.stringify(names)) > 2048) projection.retainedBackground = null;
      else if (names.length) projection.retainedBackground = names;
    }
    const eventId = `${String(observedAt).padStart(14, "0")}:${digest([facts.subject, revision, native.transcript.determined ? native.transcript.value.signature : "unknown", projection.verdict.state, divergence]).slice(0, 40)}`;
    const guard = (checkSourceLedger = true) => {
      if (!allowed() || this.ports.process(process) !== processStatus) return false;
      if (claimIdentity && this.ports.process(claimIdentity) !== claimStatus) return false;
      const latest = registry.hostEntry(entry.key);
      if (!latest || entryRevision(latest) !== revision) return false;
      const latestSource = registry.agentStateRead(file => snapshotFacts(file, latest));
      if (latestSource.obligationsRevision !== source.obligationsRevision
        || latestSource.conversationRevision !== source.conversationRevision) return false;
      if (digest(source.conversationCurrent ? this.ports.memory(latest, source.conversationId) : null) !== digest(candidateMemory)) return false;
      if (entry.claimOwner) {
        const identity = structuredClaimIdentity(entry.claimOwner);
        if (owner.determined && owner.value === "absent" && (!identity || this.ports.process(identity) !== "dead")) return false;
      }
      if (checkSourceLedger && ledgerPath && ledger?.transcript.determined) {
        try { if (fileSignature(fs.statSync(ledgerPath, { bigint: true })) !== ledger.transcript.value.signature) return false; }
        catch { return false; }
      }
      if (turn.evidence.source === "operation-ledger" && hostTurnRecordIdentity(entry.key.sessionId) !== turn.evidence.ref) return false;
      if (native.transcript.determined) {
        try { if (fileSignature(fs.statSync(entry.artifactPath!, { bigint: true })) !== native.transcript.value.signature) return false; }
        catch { return false; }
      }
      return true;
    };
    let commitCurrent = guard;
    if (entry.key.engine === "claude" && repair && owner.determined && owner.value === "absent"
      && source.conversationCurrent && source.conversationId && localRef && native.turn.determined
      && native.turn.value.outcome === "completed" && native.turn.value.at !== null
      && (native.turn.value.closing === "assistant" || native.turn.value.closing === "result")
      && this.ports.runtimeClient) {
      step?.mark("recover-turn");
      const recovered = await recoverClaudeTurnEnd(registry, entry, source.conversationId, localRef, native.turn.value.at,
        this.writer, this.ports.runtimeClient(), guard);
      if (!recovered) return null;
      commitCurrent = recovered;
    }
    step?.mark("commit");
    const committed = await registry.deliveryWriteOrBusy({ label: "agent-state.reconcile" }, () => {
      const committed = commitAgentObservation(registry,
      { entry, conversationRevision: source.conversationRevision, previousRevision: previous?.revision, projection, repair, repairConversation,
        journal: { version: 1, id: eventId, subject: facts.subject, at: observedAt, from: null, to: projection.verdict.state,
          reason: divergence ?? projection.verdict.reason, divergence, writer: this.writer, release: this.ports.release,
          evidence: [facts.process.evidence, facts.owner.evidence, facts.turn.evidence,
            ...(idleMemoryNativeOpen ? [ev("host-memory", `seq:${memory!.eventCursor}`)] : []),
            ...(ledger?.turn.determined ? [ledger.turn.evidence] : [])] } }, commitCurrent);
      // No await separates the committed repair from its host-memory adapter.
      // A journal insertion refusal therefore has no native-memory effects.
      if (committed && repair && owner.determined && owner.value === "held" && native.turn.determined) {
        this.ports.settleMemory?.(entry, source.conversationId, { ...native.turn.value, localRef });
      }
      return committed;
    });
    if (committed) {
      // Persist only semantic changes; renew volatile observations in this
      // bounded cache so no-op passes can still authorize a fresh idle check.
      if (entryRevision(registry.hostEntry(entry.key) ?? entry) === committed.facts.revision) cacheAgentObservation({
        ...committed, facts: { ...facts, revision: committed.facts.revision },
        verdict: { ...projection.verdict, projectionRevision: committed.revision },
      });
      const due = idleConflictDeadline !== null && !idleConflictExpired ? idleConflictDeadline
        : committed.facts.turn.determined && committed.facts.turn.value.state === "open" && committed.facts.transcript.determined
          ? committed.facts.transcript.value.mtimeMs + AGENT_STATE_POLICY.stuckMs : null;
      this.due.delete(committed.subject);
      if (due !== null && due > now()) this.due.set(committed.subject, due);
      while (this.due.size > 4096) this.due.delete(this.due.keys().next().value!);
    }
    if (committed && allowed() && committed.pendingPublication && step?.canPublish() !== false) {
      await this.publish(entry, committed, allowed, step);
    }
    return committed;
  }

  private async publish(entry: AgentRegistryEntry, committed: AgentProjection, allowed: () => boolean, step?: SubjectStep) {
    step?.mark("publish");
    const { registry, now } = this.ports;
    const process = entry.structuredHost!.process!;
    const processStatus = committed.facts.process.determined ? committed.facts.process.value.status : "unverified";
    const claimIdentity = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    const claimStatus = committed.facts.owner.determined && committed.facts.owner.value === "held" ? "alive" : "dead";
    const publicationEntry = registry.hostEntry(entry.key);
    const publicationSource = publicationEntry ? registry.agentStateRead(file => snapshotFacts(file, publicationEntry)) : null;
    const publicationMemory = digest(publicationEntry ? this.ports.memory(publicationEntry, committed.conversationId) : null);
    const stillCurrent = () => {
      if (!allowed() || !publicationSource) return false;
      // Check all registry facts against a single read transaction. A second
      // connection can write between publication checks and must be seen.
      const row = registry.agentStateRead((file, antigravityStates) => {
        const current = file.entries[committed.entryKey];
        const stored = file.agentStates[committed.subject] ?? antigravityStates.get(committed.subject);
        if (stored?.revision !== committed.revision || !current
          || entryRevision(current) !== committed.facts.revision || this.ports.process(process) !== processStatus) return null;
        if (claimIdentity && this.ports.process(claimIdentity) !== claimStatus) return null;
        const source = snapshotFacts(file, current);
        if (!source.conversationCurrent || source.conversationId !== committed.conversationId
          || source.conversationRevision !== publicationSource.conversationRevision
          || source.obligationsRevision !== publicationSource.obligationsRevision) return null;
        return copyAgentStateRow(current);
      });
      if (!row) return false;
      const held = this.ports.memory(row, committed.conversationId);
      if (digest(held) !== publicationMemory) return false;
      if (held && committed.facts.turn.determined && held.activeTurnRef !== committed.facts.turn.value.localRef) return false;
      const turnEvidence = committed.facts.turn.evidence;
      if (turnEvidence.source === "operation-ledger" && hostTurnRecordIdentity(row.key.sessionId) !== turnEvidence.ref) return false;
      if (committed.facts.transcript.determined) {
        try { return fileSignature(fs.statSync(row.artifactPath!, { bigint: true })) === committed.facts.transcript.value.signature; }
        catch { return false; }
      }
      return true;
    };
    if (await this.ports.publish(committed, stillCurrent, step) && stillCurrent()) {
      step?.mark("publish-ack");
      await registry.deliveryWriteOrBusy({ label: "agent-state.publish-ack" }, () => {
        if (stillCurrent()) acknowledgeAgentProjection(registry, committed.subject, committed.revision, now());
      });
    }
  }
}

const global = process as typeof process & { __llvAgentStateService?: AgentStateService; __llvAgentStateGeneration?: number };
export function servingAgentStateService(): AgentStateService | null { return global.__llvAgentStateService ?? null; }
export async function startAgentStateService(): Promise<void> {
  if (global.__llvAgentStateService) return;
  const generation = global.__llvAgentStateGeneration ?? 0;
  const controller = await import("@/lib/runtime/structuredDeliveryController");
  const { publishAgentProjection } = await import("./publication");
  const { runtimeHostClient } = await import("@/lib/runtime/client");
  const registry = agentRegistry();
  const owns = () => viewerReleaseOwnsTraffic() && controller.structuredDeliveryPublicationState() === "ready";
  const service = new AgentStateService({ registry, now: Date.now, owns, process: observeAgentProcess,
    release: hotStateWriterRevision(dirname(registry.filename)) ?? "unknown",
    runtimeClient: runtimeHostClient,
    memory: (entry, conversationId) => {
      if (!conversationId) return null;
      const held = controller.structuredDeliveryHostForConversation(conversationId, registry);
      const owner = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
      return held && owner?.pid === process.pid && processIdentityStatus(owner) === "alive"
        && entry.structuredHost?.writerClaimEpoch === entry.claimEpoch ? held.agentStateMemory?.() ?? null : null;
    },
    settleMemory: (entry, conversationId, turn) => {
      if (!conversationId || !turn.localRef || turn.at === null) return false;
      const held = controller.structuredDeliveryHostForConversation(conversationId, registry);
      return held?.reconcileAgentStateTerminal?.(turn.localRef, turn.nativeId, turn.at, turn.outcome) ?? false;
    },
    publish: (projection, current, step) => publishAgentProjection(registry, runtimeHostClient(), projection, current, step),
  });
  // Publication may still be rebinding when startup installs controllers.
  // Keep the scheduler armed; each cycle refuses work until serving custody
  // is ready. A demotion during the imports revokes this pending installation.
  if ((global.__llvAgentStateGeneration ?? 0) !== generation) return;
  global.__llvAgentStateService = service;
  service.start();
}
export function stopAgentStateService(): void {
  global.__llvAgentStateGeneration = (global.__llvAgentStateGeneration ?? 0) + 1;
  global.__llvAgentStateService?.stop();
  delete global.__llvAgentStateService;
}
