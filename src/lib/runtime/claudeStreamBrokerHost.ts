import { defaultDeliveryDatabase, deliveryIO, deliverySnapshot, onCurrentRevision } from "./claudeDeliveryStore";
import { claudeSettingSourceArgs } from "@/lib/agent/spawnPolicy";
import { StructuredAnswerError } from "./engineHost";
import { hostControlFacts } from "@/lib/agentState/control";
import { TurnSilence, TURN_SILENCE_REASON, type TurnSilenceOptions } from "./turnSilence";
import { CLAUDE_NATIVE_RESULT_LIMIT, supportsClaudeNativeDelivery, nativeBoundary, nativeTurnBoundary, nativeTurnBoundaryMember, nativeConsumed, nativeInput, nativeResult, nativeResultMembers, nativeMergedContent, nativeMergedMembers, nativeTerminal, nativeTranscriptMembers, sameNativeWriter,
  deliveryRecord, parseDeliveryRecords, replayClaudeDeliveries, sameEntryPayload, sameNormalizedEntry, type ClaudeNativeTurnBoundary, type ClaudeNativeConsumed, type ClaudeNativeInput, type ClaudeNativeResult, type ClaudeNativeTerminal, type ClaudeNativeWriter } from "./claudeNativeDelivery";
import { clearEngineHostText, createEngineHostLedgerProjection } from "./engineHostEvents";
import { releaseIdleHostEventWindow } from "./idleHostEventWindow";
import { heapAttribution } from "@/lib/heapAttribution";
import { repositoryPublicationSource } from "@/lib/git/repositoryCommitIdentity";
import { hostExitProcess, observeHostExit, readHostExit, recordHostStop, withHostStopOrigin } from "./hostExit";
import { nativeProcessId, signalDomain, signalAgentDomain, signalBoundaryOff, spawnManagedEngine } from "./agentSignalSandbox";
import { memoryField, memoryKillText } from "./agentMemoryState";
import { CLAUDE_CHILD_EXITED, claudeHostEndText, HOST_END_REASON_MAX_CHARS, type HostEndCause } from "./hostEndCause";
import type { AgentMemoryCell } from "./agentMemory";
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import { statePath } from "@/lib/configDir";
import { isClaudePrompt } from "@/lib/claudeProtocolUser";
import { effectiveClaudePermissionMode, resolveBinary } from "@/lib/agent/cli";
import { CLAUDE_READ_ONLY_ROLE_ENV, claudeReadOnlyRoleArgs } from "@/lib/agent/readOnlyRole";
import { readClaudePermissionMode } from "@/lib/agent/claudePermissionMode";
import type { ProcessIdentity } from "@/lib/agent/registry";
import { applyClaudeSpawnPolicy, NATIVE_MULTI_AGENT_TOOLS, viewerMcpTransportForLaunch } from "@/lib/agent/spawnPolicy";
import { MCP_INITIALIZE_DEADLINE_ENV } from "@/lib/mcp/initializeDeadline";
import { agentPublicationIdentityEnv } from "@/lib/git/agentPublicationIdentity";
import { engineMemoryOff } from "@/lib/memory/source";
import { claudeTranscriptPath } from "@/lib/agent/transcript";
import { procBackend } from "@/lib/proc";
import { processIdentityStatus } from "@/lib/processIdentity";
import { claudeArrivalMembers, readClaudeArrivals, type ClaudeArrival, type ClaudeTranscriptMark } from "./claudeTranscriptArrival";
import { readStableTailRecords, type StableTailRead } from "@/lib/scanner/activity";
import { globalCache } from "@/lib/scanner/caches";
import { openClaudeApiRequest } from "./claudeApiRequest";
import { captureProcessTree, signalDetachedProcessGroup, type ProcessSignal, type ProcessTreeCapture } from "@/lib/processGroup";
import { STRUCTURED_HOST_STAMP_ENV, structuredHostStamp } from "@/lib/scanner/process";
import { hardenedRedact } from "@/lib/view/compactText";
import { claudeProviderForHome, readClaudeProviderRuntime, UnsafeClaudeHomeError } from "@/lib/accounts/claude";
import { startClaudeProviderRelay } from "./claudeProviderRelay";
import { providerCredentialRevision } from "@/lib/accounts/claudeProviderHealth";

import type {
  DeliveryReceipt,
  DeliveryTimingMark,
  DeliveryTimingObserver,
  EngineHost,
  HostState,
  NormalizedQueueEntry,
  ProviderRetryEvidence,
  QueueEntry,
  RuntimeCompactOutcome,
  RuntimeCompactRequest,
  RuntimeEvent,
} from "./engineHost";
import {
  normalizeQueueEntry,
  StructuredCompactError,
  StructuredDispatchDeferredError,
  StructuredHostAdoptionCleanupError,
} from "./engineHost";
import { attachRuntimeEvents, HostEventSync, HostEventWindow, refillBeforeSend, type RuntimeEventSubscriber } from "./hostEventWindow";
import {
  FileRuntimeEventStore,
  nextRuntimeEventSequence,
  reconcileRuntimeEventCursor,
  type RuntimeEventCursorRecoveryReporter,
  type RuntimeEventStore,
} from "./eventStore";
import { withAgentConfigSandbox } from "./agentConfigSandbox";
import { assertViewerMcpTools } from "./viewerMcpLaunch";
import { pendingPermissionFrom, pendingQuestionFrom, pendingToolUseFrom, type PendingPermissionRequest, type PendingQuestionRequest } from "./permissionRequests";
import { NATIVE_MULTI_AGENT_DENY_FLAG } from "./hostActivityFlags";
import { MAX_STRUCTURED_IMAGE_ENCODED_BYTES, runtimeImageStore } from "./runtimeImageStore";
import { resolveTelegramLaunchGrant, TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE, type TelegramGrantCheck, type TelegramLaunchGrant } from "./telegramConnectorEnv";
import {
  STRUCTURED_IMAGE_CAPABILITY,
  structuredContent,
  type StructuredImageRef,
} from "./structuredContent";

import {
  CLAUDE_NATIVE_INPUT_LIMIT,
  claudeMessageContent,
  claudeNativeUuid,
  claudeTextContent,
  claudeTranscriptUserFromRecord,
  claudeUserRecord,
  claudeUserRecordText,
  type ClaudeTranscriptUser,
} from "./transcriptUserRecords";

export type { ClaudeTranscriptUser } from "./transcriptUserRecords";

type JsonObject = Record<string, unknown>;
type Subscriber = RuntimeEventSubscriber;
type UnsequencedEvent = RuntimeEvent extends infer Event
  ? Event extends RuntimeEvent ? Omit<Event, "seq"> : never
  : never;
class NativeReducerDeadlineError extends Error {}
type PendingControl = {
  resolve(value?: JsonObject): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  interruptTurnId: string | null;
};
type PendingDelivery = {
  promise: Promise<DeliveryReceipt>;
  resolve(receipt: DeliveryReceipt): void;
  reject(error: Error): void;
  /** Null while the input waits behind another turn in the CLI's own queue. */
  timer: ReturnType<typeof setTimeout> | null;
  /** A native input written during a turn: when it was written, and that turn until it ends. */
  queued?: { since: number; behind: string | null; expired?: boolean };
};
type PendingAnswer = {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
type PendingCompaction = {
  promise: Promise<RuntimeCompactOutcome>;
  resolve(outcome: RuntimeCompactOutcome): void;
  reject(error: StructuredCompactError): void;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

export interface ClaudeDeliveryState {
  entry: NormalizedQueueEntry;
  disposition: "turn-started" | "queued-next-turn";
  delivered: boolean;
  queuedAt?: string;
  legacyDispatch?: true;
  engineMessageId?: string | null;
  confirmation?: "operation-bound" | "inferred" | "unverified";
  native?: ClaudeNativeInput;
  nativeUnverified?: boolean;
  /** The writer process is proven dead; the input still fences its own id. */
  nativeInterrupted?: boolean;
  nativeNoWrite?: boolean;
  nativeResult?: ClaudeNativeResult;
  nativeTerminal?: ClaudeNativeTerminal;
  nativeTurnBoundary?: ClaudeNativeTurnBoundary;
  nativeConsumed?: ClaudeNativeConsumed;
  /** Volatile admission from a validated owned echo; never delivery proof. */
  nativeEchoAdmission?: boolean;
  /** Volatile answer to a repeated send: the transcript already proved this
   * input was read. Its result still decides which batch consumed it. */
  nativeArrival?: DeliveryReceipt;
  /** Scalar replay checks survive releasing a closed/zero-byte payload. */
  nativeReplayShape?: { textDigest: string; imageCount: number };
}

export type ClaudeDeliveryConfirmation = "accepted" | "already-confirmed" | "refused";

export interface ClaudeDeliveryLedger {
  load(sessionId: string): ClaudeDeliveryState[];
  loadDurable?(sessionId: string, seedNativeCache?: boolean): Promise<ClaudeDeliveryState[]>;
  recordNativeIntent?(sessionId: string, entry: QueueEntry, disposition: ClaudeDeliveryState["disposition"], input: ClaudeNativeInput, absorbed?: ReadonlySet<string>): Promise<void>;
  recordNativeTurnBoundary?(sessionId: string, evidence: ClaudeNativeTurnBoundary): Promise<ClaudeDeliveryConfirmation>;
  recordNativeTerminal?(sessionId: string, evidence: ClaudeNativeTerminal): Promise<ClaudeDeliveryConfirmation>;
  /** Invoke beforePublish synchronously after validation, before exposing bytes,
   * including identical evidence. Refused evidence must never invoke it. */
  recordNativeConsumed?(sessionId: string, evidence: ClaudeNativeConsumed, beforePublish?: () => void): Promise<ClaudeDeliveryConfirmation>;
  confirmNativeResult?(sessionId: string, proof: ClaudeNativeResult): Promise<ClaudeDeliveryConfirmation>;
  recordNativeNoWrite?(sessionId: string, entryId: string, inputUuid: string): Promise<void>;
  recordQueued(sessionId: string, entry: QueueEntry, disposition: ClaudeDeliveryState["disposition"]): void;
  confirmDelivered(sessionId: string, entryId: string, engineMessageId: string | null, confirmation?: "operation-bound" | "inferred"): ClaudeDeliveryConfirmation;
}

export type ClaudeDeliveryRecord =
  | { kind: "native-turn-boundary"; evidence: ClaudeNativeTurnBoundary }
  | { kind: "native-terminal"; evidence: ClaudeNativeTerminal }
  | { kind: "native-consumed"; evidence: ClaudeNativeConsumed }
  | { kind: "native-admission-restored"; entryId: string; inputUuid: string }
  | { kind: "native-result"; proof: ClaudeNativeResult }
  | { kind: "native-no-write"; entryId: string; inputUuid: string }
  | { kind: "queued"; entry: NormalizedQueueEntry; disposition: ClaudeDeliveryState["disposition"]; queuedAt: string; native?: unknown; legacyDispatch?: true }
  | { kind: "delivered"; entryId: string; engineMessageId: string | null; deliveredAt: string; confirmation?: "operation-bound" | "inferred" | "unverified" };

/** A definite refusal before append has no unknown external effect. */
class ClaudeLegacyDispatchConflict extends Error {}

class ClaudeNativeCapacityRefusal extends Error {
  constructor(readonly current: number, readonly previous: number) {
    super("Claude native active input capacity is exhausted");
  }
}

export class FileClaudeDeliveryLedger implements ClaudeDeliveryLedger {
  constructor(private readonly directory = statePath("claude-delivery-ledger"), private readonly reconciliation = false,
    private readonly database = defaultDeliveryDatabase(directory)) {}

  // Legacy directories injected by tools and older standalone hosts stay
  // readable. Once this broker has seen the activated journal it fails closed.
  private sqlite = false;
  private readonly nativeRevisions = new Map<string, number>();
  private latestRead?: { session: string; states: ClaudeDeliveryState[]; revision: number };
  get usesSQLite(): boolean { return this.sqlite; }
  get checksJournal(): boolean { return Boolean(this.database); }

  private async snapshot(session: string) {
    if (!this.database) return null;
    const result = await deliveryIO({ filename: this.database, session, action: "read" });
    if (result) this.sqlite = true;
    else if (this.sqlite) throw new Error("Claude delivery journal disappeared");
    return result;
  }

  // Only a reconciliation page shares immutable replays. Revalidate at every
  // allocation check, including the ones before and after the durable append.
  private replay?: { revision: string; states: ClaudeDeliveryState[] };

  load(sessionId: string): ClaudeDeliveryState[] {
    return this.checkedSession(sessionId).states;
  }

  private checkedSession(sessionId: string): { states: ClaudeDeliveryState[]; revision?: number } {
    const snapshot = this.database ? deliverySnapshot({ filename: this.database, session: sessionId, action: "read" }) : null;
    if (snapshot) {
      this.sqlite = true;
      return { states: replayClaudeDeliveries(parseDeliveryRecords(snapshot.contents), sessionId), revision: snapshot.revision };
    }
    if (this.sqlite) throw new Error("Claude delivery journal disappeared");
    return { states: this.fileSession(sessionId) };
  }

  private fileSession(sessionId: string): ClaudeDeliveryState[] {
    if (!this.reconciliation) return replayClaudeDeliveries(this.readRecords(sessionId), sessionId);
    const filename = this.filename(sessionId);
    const revision = () => {
      const stat = fs.statSync(filename, { bigint: true, throwIfNoEntry: false });
      return stat && `${filename}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    };
    const before = revision();
    if (!before) return [];
    if (this.replay?.revision === before) return this.replay.states;
    const states = replayClaudeDeliveries(this.readRecords(sessionId), sessionId);
    if (revision() !== before) throw new Error("Claude ledger changed during reconciliation");
    this.replay = { revision: before, states };
    return states;
  }

  /** Older installations recheck file identity around the reconciliation
   * read. Only native proof needs an additional sync on that path. */
  async loadForConfirmation(sessionId: string): Promise<ClaudeDeliveryState[]> {
    return this.readSession(sessionId, false, true);
  }

  async loadDurable(sessionId: string, seedNativeCache = false): Promise<ClaudeDeliveryState[]> {
    return this.readSession(sessionId, seedNativeCache, false);
  }

  private async readSession(sessionId: string, seedNativeCache: boolean, confirmation: boolean): Promise<ClaudeDeliveryState[]> {
    const cached = this.latestRead;
    if (!seedNativeCache && this.reconciliation && cached?.session === sessionId && this.database) {
      const current = await deliveryIO({ filename: this.database, session: sessionId, action: "revision" });
      if (current?.revision === cached.revision) return cached.states;
    }
    const snapshot = await this.snapshot(sessionId);
    if (snapshot) {
      const states = replayClaudeDeliveries(parseDeliveryRecords(snapshot.contents), sessionId);
      if (!seedNativeCache) this.latestRead = { session: sessionId, states, revision: snapshot.revision };
      if (seedNativeCache) {
        this.rememberNativeStates(sessionId, states);
        this.nativeRevisions.set(sessionId, snapshot.revision);
      }
      return states;
    }
    if (confirmation) return this.load(sessionId);
    // A concurrently visible legacy line can precede fsync. Positive readers
    // establish durability on the same descriptor they read.
    const file = await fs.promises.open(this.filename(sessionId), "r").catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    const seedFile = (states: ClaudeDeliveryState[]) => {
      if (!seedNativeCache) return;
      this.nativeRevisions.delete(sessionId);
      this.rememberNativeStates(sessionId, states);
    };
    if (!file) { seedFile([]); return []; }
    try {
      const states = replayClaudeDeliveries(parseDeliveryRecords(await file.readFile("utf8")), sessionId);
      if (states.some(state => state.nativeResult || state.nativeTerminal || state.nativeTurnBoundary || state.nativeConsumed?.turnId)) await file.sync();
      seedFile(states);
      return states;
    } finally { await file.close(); }
  }

  async revision(sessionId: string): Promise<string | null> {
    if (this.database) {
      const result = await deliveryIO({ filename: this.database, session: sessionId, action: "revision" });
      if (result) return result.revision ? JSON.stringify([this.database, sessionId, result.revision]) : null;
      if (this.sqlite) throw new Error("Claude delivery journal disappeared");
    }
    const filename = this.filename(sessionId);
    try {
      const stat = await fs.promises.stat(filename, { bigint: true });
      return `${filename}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private readonly nativeSessions = new Map<string, ClaudeDeliveryState[]>();
  // Fixed-size negative lookup filter. A possible historical hit is always
  // resolved from the durable ledger; collisions grant no authority.
  private readonly nativeHistory = new Map<string, Uint8Array>();
  private nativeWriting: Promise<unknown> = Promise.resolve();

  private serializeNative<T>(action: () => Promise<T>): Promise<T> {
    const next = this.nativeWriting.then(() => onCurrentRevision(action));
    this.nativeWriting = next.catch(() => {});
    return next;
  }

  private nativeKeys(state: ClaudeDeliveryState): string[] {
    return [state.entry.id, state.native?.inputUuid, state.engineMessageId,
      state.nativeResult?.resultUuid, state.nativeTerminal?.resultUuid, state.nativeTurnBoundary?.resultUuid]
      .filter((key): key is string => Boolean(key));
  }

  private historyBits(key: string): number[] {
    const hash = crypto.createHash("sha256").update(key).digest();
    return [0, 4, 8].map(offset => hash.readUInt32LE(offset) % (8192 * 8));
  }

  private async nativeStates(sessionId: string, lookup: readonly string[] = []): Promise<ClaudeDeliveryState[]> {
    // A file replay carries no SQLite revision. Recheck the backend even
    // for a negative cache hit, then bind the append to that exact replay.
    if (!this.nativeSessions.has(sessionId) || (this.database && !this.nativeRevisions.has(sessionId))) {
      await this.loadDurable(sessionId, true);
    }
    const cached = this.nativeSessions.get(sessionId)!;
    const history = this.nativeHistory.get(sessionId)!;
    const historical = lookup.some(key => !cached.some(state => this.nativeKeys(state).includes(key))
      && this.historyBits(key).every(bit => (history[bit >> 3]! & 1 << (bit & 7)) !== 0));
    return historical ? this.loadDurable(sessionId) : cached;
  }

  private rememberNativeStates(sessionId: string, states: ClaudeDeliveryState[]): void {
    if (!this.nativeSessions.has(sessionId) && this.nativeSessions.size >= 8) {
      const oldest = this.nativeSessions.keys().next().value!;
      this.nativeSessions.delete(oldest); this.nativeHistory.delete(oldest); this.nativeRevisions.delete(oldest);
    }
    const history = this.nativeHistory.get(sessionId) ?? new Uint8Array(8192);
    for (const state of states) for (const key of this.nativeKeys(state)) for (const bit of this.historyBits(key)) {
      history[bit >> 3] = history[bit >> 3]! | 1 << (bit & 7);
    }
    this.nativeHistory.set(sessionId, history);
    // Previous lineages stay in the durable ledger and negative-lookup filter.
    // Only the latest writer's bounded active window retains payloads here.
    const writer = states.findLast(state => state.native)?.native;
    this.nativeSessions.set(sessionId, states.filter(state => state.native && writer && sameNativeWriter(state.native, writer)
      && !state.nativeResult && !state.nativeTerminal && !state.nativeTurnBoundary && !state.nativeNoWrite)
      // Keep payloads for the inputs still eligible for a merged replay.
      // Combined replay validation must not reread retained session history.
      .map(state => ({ ...state })));
  }

  async recordNativeIntent(sessionId: string, entry: QueueEntry, disposition: ClaudeDeliveryState["disposition"], input: ClaudeNativeInput, absorbed?: ReadonlySet<string>): Promise<void> {
    return this.serializeNative(async () => {
      const normalized = normalizeQueueEntry(entry);
      const parsed = nativeInput(input);
      if (!parsed || parsed.sessionId !== sessionId) throw new Error("Claude native input binding is invalid");
      const states = await this.nativeStates(sessionId, [entry.id, parsed.inputUuid]);
      const existing = states.find(row => row.entry.id === entry.id);
      if (existing) {
        if (!sameNormalizedEntry(existing.entry, normalized) || !existing.native || existing.native.inputUuid !== parsed.inputUuid
          || !existing.nativeNoWrite && JSON.stringify(existing.native) !== JSON.stringify(parsed)) throw new Error("Claude native input allocation conflicts");
        if (!existing.nativeNoWrite) return;
      }
      if (states.some(row => row.entry.id !== entry.id && (row.native?.inputUuid === parsed.inputUuid || row.delivered && row.engineMessageId === parsed.inputUuid))) {
        throw new Error("Claude native input identity is already allocated");
      }
      // Admission belongs to one verified writer. Retained previous-writer
      // evidence still fences its own key; it grants no replay or success.
      const active = states.filter(state => state.native && !state.nativeResult && !state.nativeTerminal && !state.nativeTurnBoundary && !state.nativeNoWrite);
      const owned = active.filter(state => sameNativeWriter(state.native!, parsed));
      // Only a live writer can supply its transcript-proven absorptions.
      // A reopened ledger keeps the conservative default for every intent.
      let current = 0;
      for (const state of owned) {
        if (absorbed?.has(state.native!.inputUuid)) state.entry = settledDeliveryEntry(state.entry);
        else current++;
      }
      if (current >= CLAUDE_NATIVE_INPUT_LIMIT || owned.length >= CLAUDE_NATIVE_RESULT_LIMIT) {
        throw new ClaudeNativeCapacityRefusal(current, active.length - owned.length);
      }
      const row: ClaudeDeliveryRecord = { kind: "queued", entry: normalized, disposition, queuedAt: new Date().toISOString(), native: parsed };
      await this.appendNative(sessionId, row);
      if (existing) {
        existing.native = parsed; existing.nativeNoWrite = false; existing.disposition = disposition;
        states.splice(states.indexOf(existing), 1); states.push(existing);
      }
      else states.push({ entry: normalized, disposition, queuedAt: row.queuedAt, delivered: false, native: parsed });
      this.rememberNativeStates(sessionId, states);
    });
  }

  async recordNativeTurnBoundary(sessionId: string, value: ClaudeNativeTurnBoundary): Promise<ClaudeDeliveryConfirmation> {
    return this.serializeNative(async () => {
      const proof = nativeTurnBoundary(value);
      if (!proof || proof.sessionId !== sessionId) return "refused";
      const states = await this.nativeStates(sessionId, [proof.resultUuid]);
      const prior = states.find(state => state.nativeTurnBoundary?.resultUuid === proof.resultUuid)?.nativeTurnBoundary;
      if (prior) return JSON.stringify(prior) === JSON.stringify(proof) ? "already-confirmed" : "refused";
      if (states.some(state => state.nativeResult?.resultUuid === proof.resultUuid || state.nativeTerminal?.resultUuid === proof.resultUuid)) return "refused";
      const state = nativeTurnBoundaryMember(states, proof);
      if (!state || state.nativeTurnBoundary) return "refused";
      await this.appendNative(sessionId, { kind: "native-turn-boundary", evidence: proof });
      state.nativeTurnBoundary = proof;
      this.rememberNativeStates(sessionId, states);
      return "accepted";
    });
  }

  async recordNativeTerminal(sessionId: string, value: ClaudeNativeTerminal): Promise<ClaudeDeliveryConfirmation> {
    return this.serializeNative(async () => {
      const evidence = nativeTerminal(value);
      if (!evidence || evidence.sessionId !== sessionId) return "refused";
      const states = await this.nativeStates(sessionId, [evidence.resultUuid, ...evidence.inputUuids]);
      const prior = states.find(state => state.nativeTerminal?.resultUuid === evidence.resultUuid)?.nativeTerminal;
      if (prior) return JSON.stringify(prior) === JSON.stringify(evidence) ? "already-confirmed" : "refused";
      if (states.some(state => state.nativeResult?.resultUuid === evidence.resultUuid || state.nativeTurnBoundary?.resultUuid === evidence.resultUuid)) return "refused";
      const attempted = nativeResultMembers(states, { ...evidence, status: "completed" });
      if (!attempted || attempted.some(row => row.nativeNoWrite)) return "refused";
      await this.appendNative(sessionId, { kind: "native-terminal", evidence });
      await this.retireNativeImageRefs(sessionId, attempted.filter(state => state.delivered));
      for (const state of attempted) { state.nativeTerminal = evidence; state.entry = settledDeliveryEntry(state.entry); }
      this.rememberNativeStates(sessionId, states);
      return "accepted";
    });
  }

  async recordNativeConsumed(sessionId: string, value: ClaudeNativeConsumed, beforePublish?: () => void): Promise<ClaudeDeliveryConfirmation> {
    return this.serializeNative(async () => {
      const evidence = nativeConsumed(value);
      if (!evidence || evidence.sessionId !== sessionId) return "refused";
      const states = await this.nativeStates(sessionId, [evidence.entryId, ...(evidence.mergedInputUuids ?? [])]);
      const state = states.find(row => row.entry.id === evidence.entryId);
      if (!state?.native || !sameNativeWriter(state.native, evidence) || state.native.inputUuid !== evidence.inputUuid
        || state.entry.contentDigest !== evidence.contentDigest || state.nativeNoWrite
        || evidence.turnId !== null && state.disposition !== "turn-started") return "refused";
      if (evidence.mergedInputUuids && !nativeMergedMembers(states, evidence)) return "refused";
      if (state.nativeConsumed) {
        if (JSON.stringify(state.nativeConsumed) !== JSON.stringify(evidence)) return "refused";
        beforePublish?.();
        return "already-confirmed";
      }
      beforePublish?.();
      await this.appendNative(sessionId, { kind: "native-consumed", evidence });
      state.nativeConsumed = evidence;
      state.engineMessageId = evidence.canonicalUuid;
      if (evidence.turnId) { state.delivered = true; state.confirmation = "operation-bound"; }
      this.rememberNativeStates(sessionId, states);
      return "accepted";
    });
  }

  async confirmNativeResult(sessionId: string, value: ClaudeNativeResult): Promise<ClaudeDeliveryConfirmation> {
    return this.serializeNative(async () => {
      const proof = nativeResult(value);
      if (!proof || proof.sessionId !== sessionId) return "refused";
      const states = await this.nativeStates(sessionId, [proof.resultUuid, ...proof.inputUuids]);
      const prior = states.find(state => state.nativeResult?.resultUuid === proof.resultUuid)?.nativeResult;
      if (prior) return JSON.stringify(prior) === JSON.stringify(proof) ? "already-confirmed" : "refused";
      if (states.some(state => state.nativeTerminal?.resultUuid === proof.resultUuid || state.nativeTurnBoundary?.resultUuid === proof.resultUuid)) return "refused";
      const members = nativeResultMembers(states, proof);
      if (!members || members.some(row => row.nativeNoWrite)) return "refused";
      // One fsynced record carries the entire batch. A cut cannot confirm only
      // some members and forget the others on replay.
      await this.appendNative(sessionId, { kind: "native-result", proof });
      await this.retireNativeImageRefs(sessionId, members);
      for (const state of members) {
        state.nativeResult = proof;
        state.delivered = true;
        state.confirmation = "operation-bound";
        state.entry = settledDeliveryEntry(state.entry);
      }
      this.rememberNativeStates(sessionId, states);
      return "accepted";
    });
  }

  async recordNativeNoWrite(sessionId: string, entryId: string, inputUuid: string): Promise<void> {
    return this.serializeNative(async () => {
      const states = await this.nativeStates(sessionId, [entryId]);
      const state = states.find(row => row.entry.id === entryId);
      if (!state?.native || state.native.inputUuid !== inputUuid || state.nativeResult || state.nativeTerminal || state.nativeTurnBoundary || state.nativeConsumed) throw new Error("Claude native no-write binding conflicts");
      await this.appendNative(sessionId, { kind: "native-no-write", entryId, inputUuid });
      state.nativeNoWrite = true;
      state.entry = settledDeliveryEntry(state.entry);
      this.rememberNativeStates(sessionId, states);
    });
  }

  private async retireNativeImageRefs(sessionId: string, members: readonly ClaudeDeliveryState[]): Promise<void> {
    // Existing image reachability reads queued/delivered pairs. Only a closed,
    // proven input receives its normal retirement timestamp. A failed optional
    // marker retains the image; the fsynced native proof keeps its authority.
    for (const state of members) {
      try { await this.appendNative(sessionId, { kind: "delivered", entryId: state.entry.id,
        engineMessageId: state.engineMessageId ?? null, deliveredAt: new Date().toISOString(), confirmation: "operation-bound" }); }
      catch { return; }
    }
  }

  private forgetNative(sessionId: string): void {
    this.nativeSessions.delete(sessionId);
    this.nativeHistory.delete(sessionId);
    this.nativeRevisions.delete(sessionId);
  }

  private async appendNative(sessionId: string, record: ClaudeDeliveryRecord, expected?: number): Promise<void> {
    if (this.database) {
      try {
        const saved = await deliveryIO({ filename: this.database, session: sessionId, action: "append",
          expected: expected ?? this.nativeRevisions.get(sessionId), line: JSON.stringify(record) + "\n" });
        if (saved) {
          this.sqlite = true;
          if (expected === undefined) this.nativeRevisions.set(sessionId, saved.revision);
          else this.forgetNative(sessionId);
          return;
        }
      } catch (error) {
        this.forgetNative(sessionId);
        throw error;
      }
      if (this.sqlite) throw new Error("Claude delivery journal disappeared");
    }
    await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const file = await fs.promises.open(this.filename(sessionId), "a+", 0o600);
    try {
      await file.chmod(0o600);
      const size = (await file.stat()).size;
      if (size) {
        const tail = Buffer.alloc(1);
        await file.read(tail, 0, 1, size - 1);
        // A torn append is uncertain. Do not put a new intent behind it.
        if (tail[0] !== 10) throw new Error("Claude native ledger has an unresolved partial record");
      }
      await file.writeFile(JSON.stringify(record) + "\n");
      await file.sync();
    } finally { await file.close(); }
  }

  private queueRecord(states: ClaudeDeliveryState[], entry: QueueEntry, disposition: ClaudeDeliveryState["disposition"],
    claim = false, unwritten = false): ClaudeDeliveryRecord | undefined {
    const normalized = normalizeQueueEntry(entry);
    const existing = states.find(state => state.entry.id === normalized.id);
    // A retry after the turn changed carries another fence. Only proof that
    // stdin never got the input lets it replace the stored one.
    let renews = false;
    if (existing) {
      const same = sameNormalizedEntry(existing.entry, normalized);
      if (!same && !(unwritten && sameEntryPayload(existing.entry, normalized))) {
        throw new ClaudeLegacyDispatchConflict("Claude delivery ledger entry id belongs to a different payload");
      }
      renews = unwritten && (!same || existing.disposition !== disposition);
      if (!claim && !renews) return;
      if (existing.delivered || existing.native || existing.nativeUnverified) throw new ClaudeLegacyDispatchConflict("Claude delivery outcome changed before dispatch");
      if (existing.legacyDispatch && !unwritten) throw new ClaudeLegacyDispatchConflict("Claude delivery outcome is uncertain; input remains fenced");
      if (existing.legacyDispatch && !renews) return;
    }
    return { kind: "queued", entry: normalized, disposition, queuedAt: existing?.queuedAt ?? new Date().toISOString(),
      ...(claim || renews ? { legacyDispatch: true } : {}) };
  }

  recordQueued(sessionId: string, entry: QueueEntry, disposition: ClaudeDeliveryState["disposition"], unwritten = false): void {
    const { states, revision } = this.checkedSession(sessionId);
    const record = this.queueRecord(states, entry, disposition, false, unwritten);
    if (record) this.append(sessionId, record, revision);
  }

  /** `unwritten` is the caller's own proof that the stored claim is its claim
   * and that stdin never received the input. */
  async queueDurable(sessionId: string, entry: QueueEntry, disposition: ClaudeDeliveryState["disposition"], unwritten = false): Promise<void> {
    return onCurrentRevision(async () => {
      const snapshot = await this.snapshot(sessionId);
      if (!snapshot) {
        // Stay on the file path for this attempt. If activation overtook the
        // read, the path fence must refuse it rather than queue without a claim.
        this.forgetNative(sessionId);
        return new FileClaudeDeliveryLedger(this.directory, false, "").recordQueued(sessionId, entry, disposition, unwritten);
      }
      const states = replayClaudeDeliveries(parseDeliveryRecords(snapshot.contents), sessionId);
      // Claim even a queued file-era retry with the replay revision before stdin.
      const record = this.queueRecord(states, entry, disposition, true, unwritten);
      if (record) await this.appendNative(sessionId, record, snapshot.revision);
    });
  }

  private confirmationRecord(states: ClaudeDeliveryState[], entryId: string, engineMessageId: string | null,
    confirmation: "operation-bound" | "inferred"): ClaudeDeliveryConfirmation | ClaudeDeliveryRecord {
    const state = states.find((candidate) => candidate.entry.id === entryId);
    if (!state || state.native || state.nativeUnverified
      || confirmation === "inferred" && states.some(candidate => candidate.nativeUnverified)
      || engineMessageId && states.some(candidate => candidate.native?.inputUuid === engineMessageId)) return "refused";
    if (state.delivered && state.confirmation !== "unverified") {
      return state.engineMessageId === engineMessageId ? "already-confirmed" : "refused";
    }
    if (state.delivered && state.engineMessageId !== engineMessageId) return "refused";
    if (engineMessageId && states.some((candidate) => candidate.delivered
      && candidate.engineMessageId === engineMessageId && candidate.entry.id !== entryId)) return "refused";
    return { kind: "delivered", entryId, engineMessageId, deliveredAt: new Date().toISOString(), confirmation };
  }

  async confirmDurable(sessionId: string, entryId: string, engineMessageId: string | null,
    checked?: ClaudeDeliveryState[], assertActive?: () => void): Promise<ClaudeDeliveryConfirmation> {
    // Bind transcript uniqueness to the same revision the caller examined.
    const prior = this.latestRead;
    if (checked && this.sqlite) {
      if (!prior || prior.session !== sessionId || prior.states !== checked) return "refused";
      const record = this.confirmationRecord(checked, entryId, engineMessageId, "inferred");
      if (typeof record === "string") return record;
      assertActive?.();
      await this.appendNative(sessionId, record, prior.revision);
      return "accepted";
    }
    return onCurrentRevision(async () => {
      const snapshot = await this.snapshot(sessionId);
      assertActive?.();
      if (!snapshot) return this.confirmDelivered(sessionId, entryId, engineMessageId, "inferred");
      const states = replayClaudeDeliveries(parseDeliveryRecords(snapshot.contents), sessionId);
      const record = this.confirmationRecord(states, entryId, engineMessageId, "inferred");
      if (typeof record === "string") return record;
      await this.appendNative(sessionId, record, snapshot.revision);
      return "accepted";
    });
  }

  confirmDelivered(sessionId: string, entryId: string, engineMessageId: string | null, confirmation: "operation-bound" | "inferred" = "operation-bound"): ClaudeDeliveryConfirmation {
    const { states, revision } = this.checkedSession(sessionId);
    const record = this.confirmationRecord(states, entryId, engineMessageId, confirmation);
    if (typeof record === "string") return record;
    if (engineMessageId && this.load(sessionId).some(candidate => candidate.delivered
      && candidate.engineMessageId === engineMessageId && candidate.entry.id !== entryId)) return "refused";
    this.append(sessionId, record, revision);
    const allocation = this.load(sessionId).find((candidate) => candidate.entry.id === entryId);
    if (!allocation?.delivered || allocation.engineMessageId !== engineMessageId
      || allocation.confirmation === "unverified") return "refused";
    return "accepted";
  }

  private readRecords(sessionId: string): ClaudeDeliveryRecord[] {
    let contents: string;
    try { contents = fs.readFileSync(this.filename(sessionId), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return parseDeliveryRecords(contents);
  }

  private append(sessionId: string, record: ClaudeDeliveryRecord, expected?: number): void {
    if (this.database && deliverySnapshot({ filename: this.database, session: sessionId, action: "append", expected, line: JSON.stringify(record) + "\n" })) {
      this.forgetNative(sessionId);
      return;
    }
    if (this.sqlite) throw new Error("Claude delivery journal disappeared");
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const filename = this.filename(sessionId);
    const fd = fs.openSync(filename, "a+", 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      repairJsonlTail(fd, filename, deliveryRecord);
      writeAllSync(fd, Buffer.from(`${JSON.stringify(record)}\n`));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
      this.forgetNative(sessionId);
    }
  }

  private filename(sessionId: string): string {
    return path.join(this.directory, `${encodeURIComponent(sessionId)}.jsonl`);
  }
}

export interface ClaudeAuthStatus {
  loggedIn: boolean;
  authMethod: string | null;
  subscriptionType: string | null;
  version?: string | null;
}

export interface ClaudeSessionIdentity { sessionId: string }

export interface ClaudeStreamBrokerHostOptions {
  turnSilence?: TurnSilenceOptions;
  memoryQueuePath?: string;
  /** Disable native admission while retaining native proof and write fences. */
  nativeQueuedSend?: boolean;
  cwd: string;
  sessionId?: string;
  claudeConfigDir?: string;
  claudeProjectsDir?: string;
  spawnPolicyBaseSettingsPath?: string | null;
  allowSubagents?: boolean;
  /** Seats ask operator decisions through Delegatus forms. Workers keep native tools. */
  operatorDecisionForms?: boolean;
  /** No automatic memory: no shared-memory hook and Claude's auto memory off. */
  cleanMemory?: boolean;
  startContext?: import("@/lib/agent/startContext").StartContext;
  appendSystemPrompt?: string;
  mcpServers?: string[];
  validateTelegramGrant?: TelegramGrantCheck;
  mcpStatePath?: string;
  readOnly?: boolean;
  /** Confine tools and network to Claude's engine-owned restricted boundary. */
  restricted?: boolean;
  binary?: string;
  model?: string;
  effort?: string;
  systemPrompt?: string;
  permissionMode?: string;
  tools?: string[];
  /** Durable guest owner grant. Viewer rechecks live authority on every send. */
  ownerRelayHandoffOnly?: boolean;
  /** A read-only role held by Claude's permission rules, and where it may write. */
  readOnlyRole?: { writable: string[] };
  env?: NodeJS.ProcessEnv;
  /** Only the resolved provider account may forward its Anthropic endpoint. */
  providerAccount?: boolean;
  forwardGitHubConfig?: boolean;
  releaseCleanup?: () => void;
  requestTimeoutMs?: number;
  /** How long startup waits for the CLI's own retries once it reports the Viewer failed. */
  viewerMcpRetryMs?: number;
  shutdownGraceMs?: number;
  /** How long an unattributed startup stream waits for the assistant frame that names its input. */
  heldStreamMs?: number;
  /** How often the transcript is checked while an input written during a turn waits to be read. */
  arrivalCheckMs?: number;
  /** One settlement window for such an input; renewed while its turn runs. */
  queuedConfirmationMs?: number;
  initialEventCursor?: number;
  onEventCursorRecovery?: RuntimeEventCursorRecoveryReporter;
  memoryCell?: AgentMemoryCell | null;
  /** Rechecked at native exec admission and after asynchronous preparation. */
  assertCurrent?: () => void;
  spawnProcess?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  signalProcess?: ProcessSignal;
  processIdentity?: (pid: number) => string | null;
  /** Reads the processes the child started, before its first stop signal. */
  captureProcessTree?: (root: number) => ProcessTreeCapture;
  /** How long a failed host waits before it reads its child's tree again
      when the last read could not be recorded whole. */
  terminationCaptureRetryMs?: number;
  readAuthStatus?: () => ClaudeAuthStatus | Promise<ClaudeAuthStatus>;
  readTranscript?: (cwd: string, sessionId: string) => ClaudeTranscriptUser[];
  compactEvidenceTimeoutMs?: number;
  eventStore?: RuntimeEventStore;
  deliveryLedger?: ClaudeDeliveryLedger;
  readImage?: (ref: StructuredImageRef) => Buffer;
}

const CHILD_ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG",
  "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "NO_COLOR", "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  /* Explicit opt-in for Claude's bypass-permissions mode under container root. */
  "IS_SANDBOX",
  "LLV_SPAWN_CAPABILITY",
  MCP_INITIALIZE_DEADLINE_ENV,
  "LLV_EVIDENCE_DIR",
  "LLV_GATE_CPU_PRIORITY_SOURCE",
  /* Where Claude Code writes background-task output. A pipeline stage runs
     with TMPDIR in its scratch directory and this pinned to the temp root the
     Viewer scans for those tasks (#1957). */
  "CLAUDE_CODE_TMPDIR",
  /* The re-hosted Viewer MCP launcher resolves the current release and the
     runtime host's stable listener from these non-secret inputs. */
  "LLV_STATE_DIR", "LLV_VIEWER_DEPLOY_TARGET", "LLV_VIEWER_PORT",
] as const;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Claude Code 2.1.354 reports an MCP server as `failed` between its own
    connection attempts, which start 0.5, 2 and 6 s after the first refusal.
    The window leaves the last one 4 s to answer. The status names no end of
    the retries, so a permanent refusal waits it out too. */
const DEFAULT_VIEWER_MCP_RETRY_MS = 10_000;
// A native input written during a turn is read at a tool boundary, and one tool
// call can outlast any fixed budget. It gets the delivery settlement window
// instead of the short budget for an idle-origin input's replay echo. The
// window renews while that turn runs, exactly as the queue renews the send's
// `turn-boundary` deadline, and once more when the turn ends.
const NATIVE_QUEUED_CONFIRMATION_MS = 10 * 60_000;
/** An unchanged transcript costs one stat per check. */
const ARRIVAL_CHECK_MS = 2_000;
/** The CLI flushes its transcript about 100 ms after the replay echo. */
const ARRIVAL_AFTER_ECHO_MS = 150;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
const DEFAULT_TERMINATION_CAPTURE_RETRY_MS = 1_000;

/** Records the tree a stop read, and true only once it is durable (#2790). */
export type TerminationCaptureListener = (root: number, tree: readonly ProcessIdentity[]) => boolean | Promise<boolean>;
type ReleaseGuard = () => Promise<{ status: 403 | 409 | 500; error: string } | null>;

export { claudeHostEndText };

/** What pending work is told when a release cannot prove its child ended:
    the process may still be running, so nothing says it was released (#2790). */
export const CLAUDE_RELEASE_UNCONFIRMED =
  "Claude stream host is stopping and could not confirm that the Claude process stopped";

/** Why a stop sent nothing: the processes the child started could not all be
    named and recorded, and a signal then could leave one nothing can find. */
export const CLAUDE_TREE_UNCAPTURED =
  "Claude child's process tree could not be recorded, so nothing was signalled";

/** The command this control types into the conversation (#1214). */
export const CLAUDE_COMPACT_COMMAND = "/compact";

/**
 * The durable receipt reason for a compaction that was sent and never
 * witnessed. It is a machine token like every other receipt reason
 * (`busy-turn`, `stale-generation`, …) so the strip can say it in both
 * languages: "sent — completion could not be confirmed". It is an outcome, not
 * a failure to act: the operator asked for the command and the command went.
 */
export const CLAUDE_COMPACT_UNOBSERVED_REASON = "compact-sent-unobserved";

/**
 * The durable receipt reason for a `/compact` the engine handled and declined.
 * The CLI answers the command with a `result` frame once it is done with it,
 * and that frame belongs to no turn — the compaction takes no turn slot. A
 * boundary always precedes it when there was one to emit, so a `result` with
 * no boundary behind it is the engine saying it compacted nothing ("Error: No
 * messages to compact" is the everyday case). Waiting out the evidence budget
 * for a boundary the engine already declined to write would be a silent wait,
 * so this terminalizes at once.
 */
export const CLAUDE_COMPACT_DECLINED_REASON = "compact-declined";

/** How long a compaction may run before its outcome counts as unobservable.
    Compaction re-reads the whole thread through the model — a manual one
    observed locally took ~2.5 minutes — so the budget is generous. */
const DEFAULT_COMPACT_EVIDENCE_TIMEOUT_MS = 5 * 60_000;

/* The flag itself lives beside the classifier that has to recognise it as an
   advertisement rather than as activity (#747); re-exported here because this
   is the host that raises it. */
export { NATIVE_MULTI_AGENT_DENY_FLAG };
const MAX_REPLAY_ENVELOPE_BYTES = 256 * 1024;
const MAX_LINE_BYTES = MAX_STRUCTURED_IMAGE_ENCODED_BYTES + MAX_REPLAY_ENVELOPE_BYTES;

/** Bounded tail kept only long enough to match a terminal exit signature. */
const TERMINAL_EXIT_MATCH_BYTES = 512;

/** CLI exits that mean this launch can never start, whatever retries it gets.
    A resume of a session the CLI never created is the incident case (#1071):
    the child prints this and exits before the broker delivers anything. */
const TERMINAL_CLI_EXIT_SIGNATURES: readonly { pattern: RegExp; reason: string }[] = [
  {
    pattern: /no conversation found with session id/i,
    reason: "the Claude CLI found no conversation with this session id",
  },
  {
    pattern: /--dangerously-skip-permissions cannot be used with root\/sudo privileges/i,
    reason: "the Claude CLI refused bypass permissions under root; set IS_SANDBOX=1 in the container environment or run as a non-root user",
  },
];

/** The canonical phrase for a terminal CLI exit, or null when the diagnostic
    is not one. The caller's text never reaches a durable receipt. */
export function terminalClaudeExitReason(diagnostic: string): string | null {
  return TERMINAL_CLI_EXIT_SIGNATURES.find((signature) => signature.pattern.test(diagnostic))?.reason ?? null;
}

function record(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringField(value: unknown, key: string): string | null {
  const object = record(value);
  return object && typeof object[key] === "string" ? object[key] as string : null;
}

/** A delivery the engine has confirmed keeps only what a resend is compared
    by and what its echo reports. Its message stays in the delivery ledger on
    disk; the host kept every message body it had ever sent. */
function settledDeliveryEntry(entry: NormalizedQueueEntry): NormalizedQueueEntry {
  return {
    id: entry.id,
    content: { text: "", images: [] },
    contentDigest: entry.contentDigest,
    ...(entry.expectedTurnId !== undefined ? { expectedTurnId: entry.expectedTurnId } : {}),
    ...(entry.parts ? { parts: entry.parts } : {}),
  };
}

function nativeReplayShape(entry: NormalizedQueueEntry): ClaudeDeliveryState["nativeReplayShape"] {
  return entry.content.images.length ? { imageCount: entry.content.images.length,
    textDigest: crypto.createHash("sha256").update(entry.content.text).digest("hex") } : undefined;
}

function repairJsonlTail<T>(fd: number, filename: string, validate: (value: unknown) => T | null): void {
  const size = fs.fstatSync(fd).size;
  if (size === 0) return;
  const contents = fs.readFileSync(filename, "utf8");
  if (contents.endsWith("\n")) return;
  const boundary = contents.lastIndexOf("\n") + 1;
  const tail = contents.slice(boundary);
  let parsed: unknown;
  try { parsed = JSON.parse(tail); } catch { parsed = null; }
  if (validate(parsed)) fs.writeSync(fd, "\n");
  else fs.ftruncateSync(fd, Buffer.byteLength(contents.slice(0, boundary)));
}

function writeAllSync(fd: number, buffer: Uint8Array): void {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const written = fs.writeSync(fd, buffer, offset, buffer.byteLength - offset);
    if (!Number.isSafeInteger(written) || written <= 0) {
      throw new Error("Claude delivery ledger write made no progress");
    }
    offset += written;
  }
}

export function redactClaudeHostDiagnostic(value: unknown): string {
  return hardenedRedact(value instanceof Error ? value.message : String(value))
    .replace(/(["']?(?:cookie|set-cookie)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, "$1[redacted]")
    .slice(0, 500);
}

const safeError = redactClaudeHostDiagnostic;

/**
 * Startup could not read the event ledger earlier generations left. Every
 * later start reads the same file, so the refusal names the session and the
 * file: the sender's receipt and the seat then say which conversation cannot
 * come back and why, instead of a bare ledger error. The file is left as it
 * is; nothing here rewrites history.
 */
function priorLedgerRefusal(sessionId: string, ledgerPath: string | undefined, error: unknown): Error {
  const file = ledgerPath ? ` (${path.basename(path.dirname(ledgerPath))}/${path.basename(ledgerPath)})` : "";
  return new Error(`Claude session ${sessionId} cannot start: its runtime event ledger${file} is unreadable and was left unchanged: ${safeError(error)}`,
    { cause: error });
}

function subscriptionEnv(
  source: NodeJS.ProcessEnv,
  claudeConfigDir?: string,
  forwardGitHubConfig = false,
  providerAccount = false,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: source.NODE_ENV };
  for (const name of CHILD_ENV_ALLOWLIST) if (source[name] !== undefined) env[name] = source[name];
  if (forwardGitHubConfig && source.GH_CONFIG_DIR !== undefined) env.GH_CONFIG_DIR = source.GH_CONFIG_DIR;
  if (claudeConfigDir) env.CLAUDE_CONFIG_DIR = claudeConfigDir;
  if (providerAccount) {
    for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"] as const) {
      if (source[name] !== undefined) env[name] = source[name];
    }
    if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_AUTH_TOKEN || !env.ANTHROPIC_MODEL) throw new Error("Claude provider account is incomplete");
  }
  /* The commands this agent runs resolve their own config and state root, not
     the operator's (#1905). The account home above and the Viewer MCP server's
     own environment are what keep pointing at the real installation. */
  withAgentConfigSandbox(env, source, claudeConfigDir);
  /* Provenance the resources rail can verify later: a process wearing this
     command line is only ever treated as the viewer's host — and only ever
     killable from the rail — when it carries this viewer's stamp (#1199). */
  env[STRUCTURED_HOST_STAMP_ENV] = structuredHostStamp();
  return env;
}

const MAX_AUTH_PROBE_STDOUT_BYTES = 1024 * 1024;

/* The auth probe runs on the Viewer request loop while other structured
   launches, runtime-socket calls, and broker stdout pumps share it. It must
   never block the event loop: production #367 saw four simultaneous Claude
   launches starve each other's 3s runtime-host calls into "runtime host
   request timed out" behind synchronous CLI probes. */
function claudeCliProbe(
  binary: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_AUTH_PROBE_STDOUT_BYTES) stdout += chunk;
    });
    child.stderr.on("data", () => { /* Provider diagnostics may contain credentials. */ });
    child.on("error", (error) => reject(new Error(`Claude subscription authentication probe failed: ${safeError(error)}`)));
    child.on("close", (code) => resolve({ status: code, stdout }));
  });
}

export async function claudeCliAuthStatus(binary: string, env: NodeJS.ProcessEnv, cwd: string): Promise<ClaudeAuthStatus> {
  const result = await claudeCliProbe(binary, ["auth", "status"], cwd, env);
  if (result.status !== 0) throw new Error("Claude subscription authentication check failed");
  let value: JsonObject | null = null;
  try { value = record(JSON.parse(result.stdout)); } catch { /* handled below */ }
  if (!value) throw new Error("Claude subscription authentication status was invalid");
  const versionResult = await claudeCliProbe(binary, ["--version"], cwd, env);
  const version = versionResult.status === 0 ? versionResult.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null : null;
  return {
    loggedIn: value.loggedIn === true,
    authMethod: typeof value.authMethod === "string" ? value.authMethod : null,
    subscriptionType: typeof value.subscriptionType === "string" ? value.subscriptionType : null,
    version,
  };
}

function matchesClaudeUserContent(
  entry: NormalizedQueueEntry,
  observed: { contentDigest: string; text: string; imageCount: number },
): boolean {
  if (entry.contentDigest === observed.contentDigest) return true;
  return entry.content.images.length > 0
    && observed.imageCount === entry.content.images.length
    && observed.text === entry.content.text;
}

function sanitizedUserReplay(
  message: JsonObject,
  content: ReturnType<typeof structuredContent> | null,
): JsonObject {
  const providerMessage = record(message.message) ?? {};
  const sanitizedBlocks: JsonObject[] = content
    ? content.content.images.map((image) => ({
        type: "image",
        source: {
          type: "runtime_ref",
          sha256: image.sha256,
          media_type: image.mime,
          bytes: image.bytes,
        },
      }))
    : [];
  const text = content?.content.text ?? claudeUserRecordText(message);
  if (text) sanitizedBlocks.push({ type: "text", text });
  /* Tool results keep only their identity and outcome (issue #1100): the live
     turn marks the matching `tool_use` row finished/failed from this, while the
     result body itself stays in the transcript. */
  const blocks = record(message.message)?.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      const result = record(block);
      const toolUseId = stringField(result, "tool_use_id");
      if (result?.type !== "tool_result" || !toolUseId) continue;
      sanitizedBlocks.push({
        type: "tool_result",
        tool_use_id: toolUseId,
        ...(result.is_error === true ? { is_error: true } : {}),
      });
    }
  }
  return {
    ...message,
    ...(content ? { contentDigest: content.contentDigest } : {}),
    message: { ...providerMessage, content: sanitizedBlocks },
  };
}

function defaultTranscriptUsers(cwd: string, sessionId: string, projectsRoot?: string): ClaudeTranscriptUser[] {
  return readClaudeTranscriptUsers(claudeTranscriptPath(cwd, sessionId, projectsRoot));
}

function claudeApiRequestPrompt(tail: StableTailRead, request: NonNullable<ReturnType<typeof openClaudeApiRequest>>) {
  const users = tail.records.slice(0, request.index).map(claudeUserRecord);
  const prompt = users.findLast(user => user?.prompt);
  const at = Date.parse(prompt?.timestamp ?? "");
  return prompt && Number.isFinite(at) && at <= request.at && users.filter(user => user?.uuid === prompt.uuid).length === 1
    ? { prompt, at } : null;
}

const API_REQUEST_RECEIPT_CACHE_CAP = 1_024;
const apiRequestReceiptCache = globalCache<Promise<boolean>>("claude-api-request-terminal-receipt-v1");

/** The transcript can lag the broker's fsynced terminal proof for the same input. */
export async function claudeApiRequestHasTerminalReceipt(sessionId: string, process: ProcessIdentity | null,
  activeTurnRef: string | null, tail: StableTailRead, request: NonNullable<ReturnType<typeof openClaudeApiRequest>>): Promise<boolean> {
  const input = claudeApiRequestPrompt(tail, request);
  if (!process?.startIdentity || !input || input.prompt.sessionId !== sessionId || !claudeNativeUuid(input.prompt.uuid)) return false;
  const ledger = new FileClaudeDeliveryLedger();
  const revision = await ledger.revision(sessionId);
  if (revision === null) return false;
  const cacheKey = JSON.stringify([revision, process.pid, process.startIdentity, activeTurnRef, input.at,
    input.prompt.uuid, input.prompt.mergedSendUuids, input.prompt.nativeIdentityInvalid, input.prompt.contentDigest]);
  const cached = apiRequestReceiptCache.get(cacheKey);
  if (cached) {
    apiRequestReceiptCache.delete(cacheKey);
    apiRequestReceiptCache.set(cacheKey, cached);
    return cached;
  }
  const matched = ledger.loadDurable(sessionId).then(async states => {
    const members = nativeTranscriptMembers(states, input.prompt, sessionId);
    const first = members?.[0];
    const terminal = first?.nativeResult ?? first?.nativeTerminal ?? first?.nativeTurnBoundary;
    if (!first || !members || !terminal || terminal.process.pid !== process.pid || terminal.process.startIdentity !== process.startIdentity
      || activeTurnRef !== null && terminal.turnId !== activeTurnRef) return false;
    const contentDigest = members.length === 1 ? first.entry.contentDigest : nativeMergedContent(members).contentDigest;
    return contentDigest === input.prompt.contentDigest && members.every(state => Date.parse(state.queuedAt ?? "") <= input.at
      && (state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary)?.resultUuid === terminal.resultUuid)
      && revision === await ledger.revision(sessionId);
  }).catch(error => {
    apiRequestReceiptCache.delete(cacheKey);
    throw error;
  });
  if (apiRequestReceiptCache.size >= API_REQUEST_RECEIPT_CACHE_CAP) {
    apiRequestReceiptCache.delete(apiRequestReceiptCache.keys().next().value!);
  }
  apiRequestReceiptCache.set(cacheKey, matched);
  return matched;
}

/** Canonical user records shared by adoption and delivery settlement. */
export function readClaudeTranscriptUsers(filename: string): ClaudeTranscriptUser[] {
  let contents: string;
  try { contents = fs.readFileSync(filename, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const scan = transcriptUserScan();
  for (const line of contents.split("\n")) scan.add(line);
  return scan.users;
}

/** A reconciliation page shares one stable scan. A replacement or append
 * during the scan cannot establish a unique canonical turn. */
export async function scanClaudeTranscriptUsers(filename: string): Promise<ClaudeTranscriptUser[] | null> {
  const before = await fs.promises.stat(filename).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  // Only an initially absent path is a candidate for an independent open
  // check. An empty file is readable, disappearance mid-scan is retryable.
  if (!before) return null;
  if (!before.size) return [];
  const scan = transcriptUserScan();
  let remainder = "";
  for await (const chunk of fs.createReadStream(filename, { encoding: "utf8", end: before.size - 1 })) {
    const lines = (chunk as string).split("\n");
    lines[0] = remainder + lines[0];
    remainder = lines.pop()!;
    for (const line of lines) scan.add(line);
  }
  scan.add(remainder);
  const after = await fs.promises.stat(filename);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error("Claude transcript changed during reconciliation");
  }
  return scan.users;
}

function transcriptUserScan() {
  const users: ClaudeTranscriptUser[] = [];
  const seen = new Set<string>();
  const add = (line: string) => {
    if (!line) return;
    let value: JsonObject | null = null;
    try { value = record(JSON.parse(line)); } catch { return; }
    const user = value && claudeTranscriptUserFromRecord(value);
    if (!user) return;
    // One input can have both an attachment and a user record. Allocate its
    // engine UUID once, retaining the first observation. Content matching
    // already accepts equal text and image counts across image transcoding.
    const identity = user.uuid ? JSON.stringify([user.uuid, user.text, user.imageCount]) : null;
    if (identity && seen.has(identity)) return;
    if (identity) seen.add(identity);
    users.push(user);
  };
  return { users, add };
}

/** A writer process proven dead can read nothing more from its stdin. Its
 * unresolved inputs keep their own fence, whatever the transcript shows, while
 * new inputs may go to the successor. Their receipts can still settle from
 * records that name them. A process that is
 * alive or cannot be identified keeps the session closed. */
function isolateDeadWriterInputs(states: ClaudeDeliveryState[]): void {
  for (const state of states) {
    if (state.native && !state.delivered && !state.nativeNoWrite && !state.nativeTerminal && !state.nativeTurnBoundary
      && processIdentityStatus(state.native.process) === "dead") state.nativeInterrupted = true;
  }
}

/** Identify the idle-origin turn owed by a dead writer and recover its
 * arrival if the stream echo never became durable. The canonical prompt
 * proves this input only. */
async function recoverStalledClaudeInput(sessionId: string, states: ClaudeDeliveryState[],
  options: ClaudeStreamBrokerHostOptions, tail: StableTailRead): Promise<{ turnId: string; reload: boolean } | null> {
  const ledger = options.deliveryLedger;
  if (!ledger?.recordNativeConsumed || states.some(state => state.nativeUnverified)
    || !states.some(owesClaudeTurn)) return null;
  const request = openClaudeApiRequest(tail);
  if (!request) return null;
  const input = claudeApiRequestPrompt(tail, request);
  if (!input || input.prompt.mergedSendUuids) return null;
  const { prompt, at: promptAt } = input;
  const [state] = nativeTranscriptMembers(states, prompt, sessionId) ?? [];
  const queuedAt = Date.parse(state?.queuedAt ?? "");
  if (!state?.native || !owesClaudeTurn(state)
    || state.entry.contentDigest !== prompt.contentDigest
    || !(queuedAt <= promptAt)
    || processIdentityStatus(state.native.process) !== "dead") return null;
  if (state.nativeConsumed?.turnId === state.entry.id) return { turnId: state.entry.id, reload: false };
  options.assertCurrent?.();
  const recorded = await ledger.recordNativeConsumed(sessionId, {
    ...state.native, canonicalUuid: state.native.inputUuid,
    entryId: state.entry.id, contentDigest: state.entry.contentDigest, turnId: state.entry.id,
  }, options.assertCurrent);
  return recorded === "refused" ? null : { turnId: state.entry.id, reload: true };
}

function owesClaudeTurn(state: ClaudeDeliveryState): boolean {
  return !!state.native && state.disposition === "turn-started" && !state.nativeNoWrite
    && !state.nativeResult && !state.nativeTerminal && !state.nativeTurnBoundary;
}

const CLAUDE_BACKGROUND_TURN_PREFIX = "claude-background:";
const STALLED_TURN_HELD = "claude-stalled-turn-held";

/**
 * What startup keeps of the ledger earlier generations left while Viewer tool
 * discovery is pending: a summary of its turns and requests, never its records.
 */
type PriorLedger = {
  tailSeq: number;
  /** Records before discovery; the only evidence for a store that cannot pin. */
  count: number;
  /** Turns started and never ended, oldest start first. */
  openTurns: string[];
  /** The result UUID of the newest turn in turn order, which no late repair can erase. */
  lastResultUuid: string | null;
  /** The turn that owns `lastResultUuid`; a replay of its assistant message names it again. */
  lastResultTurnId: string | null;
  /** Requests still open when the previous generation ended. */
  attentions: Set<string>;
  /** Turns whose recovery was held and no later turn has ended since, with where each one started. */
  heldTurns: Map<string, number>;
  /** Recorded turn ends that a stored delivery proof names, as its owning turn and result together. */
  projected: Set<string>;
};

/** A stored proof is projected only by the turn end of the turn that owns it. */
const projectedProofKey = (turnId: string, resultUuid: string) => JSON.stringify([turnId, resultUuid]);

/** Reads the whole prior ledger once, in ledger order, and keeps only the summary. */
function summarizePriorLedger(events: readonly RuntimeEvent[], proofUuids: ReadonlySet<string>): PriorLedger {
  const open = new Map<string, number>();
  const attentions = new Set<string>();
  const heldTurns = new Map<string, number>();
  const projected = new Set<string>();
  let lastResultUuid: string | null = null;
  let lastResultTurnId: string | null = null;
  let lastResultStart = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    if (event.kind === "item" && event.turnId && event.phase === "completed" && record(event.item)?.reason === STALLED_TURN_HELD) {
      heldTurns.set(event.turnId, open.get(event.turnId) ?? Number.NEGATIVE_INFINITY);
    }
    if (event.kind === "turn-started") {
      open.delete(event.turnId);
      open.set(event.turnId, event.seq);
    }
    if (event.kind === "turn-ended") {
      // The newest result is the one of the turn that started last. A repair
      // appended late for an earlier turn, whatever it carries, does not reset it,
      // and a turn end whose start the ledger never recorded is such a repair: it
      // ranks before every turn that did start.
      const startedAt = open.get(event.turnId) ?? Number.NEGATIVE_INFINITY;
      open.delete(event.turnId);
      // A turn that started after a held one proves the conversation advanced
      // past the recovered request. An older turn, a repair appended late for
      // it included, proves nothing about the newer request.
      if (!heldTurns.has(event.turnId)) {
        for (const [held, heldStart] of heldTurns) if (startedAt > heldStart) heldTurns.delete(held);
      }
      if (startedAt >= lastResultStart) {
        lastResultUuid = event.claudeResultUuid ?? null;
        lastResultTurnId = event.turnId;
        lastResultStart = startedAt;
      }
      if (event.claudeResultUuid && proofUuids.has(event.claudeResultUuid)) projected.add(projectedProofKey(event.turnId, event.claudeResultUuid));
    }
    if (event.kind === "attention") attentions.add(event.id);
    if (event.kind === "attention-resolved") attentions.delete(event.id);
    // A host status is not a terminal outcome for its last started turn.
    if (event.kind === "session-status" && (event.status === "dead" || event.status === "unhosted")) attentions.clear();
  }
  return { tailSeq: events.at(-1)?.seq ?? 0, count: events.length, openTurns: [...open.keys()], lastResultUuid, lastResultTurnId, attentions, heldTurns, projected };
}

/** What the current child did while discovery was pending, as it touches the prior ledger. */
type StartupObservation = {
  prior: PriorLedger;
  /** Records this host appended since the prior ledger was read. */
  writes: number;
  /** Unpublished text and notifications following the first durable event. */
  pending: RuntimeEvent[];
  pendingBytes: number;
  /** Prior open turns and requests the current child has already ended or resolved. */
  endedTurns: Set<string>;
  resolvedAttentions: Set<string>;
  /** The current child has already ended a turn of its own. */
  ownTerminal: boolean;
};

const STARTUP_BATCH_BYTES = 1024 * 1024;
const STARTUP_BATCH_EVENTS = 256;
/** An unattributed stream that began during discovery is held at most this long, this large. */
const HELD_STREAM_MS = 2_000;
const HELD_STREAM_BYTES = 256 * 1024;
const HELD_STREAM_FRAMES = 1024;
/** Message and input identities already decided to be replays of earlier work. */
const REPLAYED_IDENTITY_LIMIT = 256;

/**
 * One frame of the held sequence in wire order. An `owned` frame is the held
 * stream's own text. Other frames keep their place under either verdict.
 * A proven historical echo retains the time and classification of its arrival.
 */
type HeldFrame = { line: string; owned: boolean; historicalEchoAt?: string };
/**
 * Where a held sequence stands. `open`: nothing has attributed it. `live` and
 * `replay`: a frame decided it while the stop was being admitted; the decision
 * is applied, once, when the release is settled, and every later frame waits
 * behind it in wire order.
 */
type HeldVerdict = "open" | "live" | "replay";
/**
 * The ordered frames of a stream whose first frame named no input while stored work could still be replayed.
 * `bytes` counts UTF-8 bytes. `deadline` is absolute: the first held frame fixes it and nothing postpones it.
 * `replayMark` is how many replay identities had been decided when the stream began; an identity decided
 * before that cannot be the stream's own attribution. `tail` is the main stream the newest held frame leaves
 * unfinished, if any: what a discard must keep dropping when the child writes the rest of it. `queuedReplay` is
 * set while the newest queued stream is a replay that interrupted `tail`: it owns the frames up to its stop, and
 * the stream it interrupted resumes afterwards, under any verdict. `awaiting` is the input a held assistant
 * message names while no stored proof says whose it is: the sequence keeps the message until the result that
 * answers that input (a replay of an earlier turn's, or a fresh one) or its deadline decides it.
 */
type HeldStream = { messageId: string | null; frames: HeldFrame[]; bytes: number; stopped: boolean; verdict: HeldVerdict; deadline: number; replayMark: number;
  tail: { messageId: string | null } | null; queuedReplay: boolean; awaiting: { userUuid: string } | null; timer: ReturnType<typeof setTimeout> | null };

/** One durable writer around a long-lived Claude stream-json process. */
export class ClaudeStreamBrokerHost implements EngineHost {
  readonly supportsSteer = false;
  private readonly nativeAdmission: boolean;
  private nativeReservations = 0;

  private nativeWindowFull(reservations: number): boolean {
    return this.turnQueue.length + reservations >= (this.supportsQueuedSend ? CLAUDE_NATIVE_INPUT_LIMIT : 2)
      || this.nativeOutstanding.size + reservations >= CLAUDE_NATIVE_RESULT_LIMIT;
  }

  get inputWindowFull(): boolean {
    // An opening write must establish its turn before followers bind to it.
    return !!this.nativeWriter && ((!this.activeTurnId && this.nativeReservations > 0)
      || this.nativeWindowFull(this.nativeReservations));
  }

  get supportsQueuedSend(): boolean { return this.nativeAdmission && !this.nativeUncertain; }
  get resumeDeliveryUnresolved(): boolean {
    return this.stalledTurnHeld || (this.activeTurnId === null && this.nativeUncertain && !this.nativeIdleSafe());
  }
  get usesNativeInputIdentity(): boolean { return this.nativeWriter !== null; }
  readonly coalescesQueuedInput = true;
  // Claude Code answers an interrupt during a tool call by rejecting that tool
  // use ("The user doesn't want to proceed with this tool use. ... STOP what
  // you are doing"), so an ordinary message that interrupted would reach the
  // model as a refusal. It waits for the turn; the Stop control still interrupts.
  readonly sendWaitsForRunningTurn = true;
  // The CLI reads an input written during a turn at the next tool boundary and
  // echoes it before that turn's result. The existing one-pending join remains
  // bounded; native queued echoes retain unresolved terminal ownership.
  get acceptsInputDuringTurn(): boolean { return !this.nativeUncertain; }
  /* Native admission is exact-version scoped (docs/verification/
     claude-native-delivery-evidence.md). On any other version an agent's send
     waits for the turn to end, and a stage's first turn can run for hours. */
  get midTurnInputUnavailable(): string | null {
    if (this.supportsQueuedSend) return null;
    if (this.nativeUncertain) return "the evidence of an earlier input is unresolved";
    if (!supportsClaudeNativeDelivery(this.protocolVersion)) {
      return `Claude Code ${this.protocolVersion ?? "of an unknown version"} is not verified to take a message during a turn`;
    }
    return "taking a message during a turn is turned off for this host";
  }
  readonly identity: ClaudeSessionIdentity;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly memoryQueuePath?: string;
  private readonly eventTranscriptPath: string;
  private readonly eventStore: RuntimeEventStore;
  private readonly eventSync = new HostEventSync(
    seq => this.eventStore.pendingSync?.(this.identity.sessionId, seq),
    error => {
      this.ledgerFailed = true;
      this.ledgerFailure = error;
      this.failWithoutLedger(error);
    },
    paused => {
      if (paused) this.child.stdout.pause();
      else if (!this.stdoutPaused && !this.heldStdoutPaused) this.child.stdout.resume();
    },
  );
  private readonly projectLedgerEvent = createEngineHostLedgerProjection();
  private readonly turnSilence: TurnSilence;
  private readonly deliveryLedger: ClaudeDeliveryLedger;
  private nativeWriter: ClaudeNativeWriter | null;
  private nativeWork: Promise<unknown> = Promise.resolve();
  private nativeWorkCount = 0;
  /** The newest legacy claims this broker stored and then refused before stdin.
   * Only this memory proves the absence of a write. An entry it forgets, or
   * one a successor broker replays, stays fenced. */
  private readonly unwrittenClaims = new Set<string>();
  /** One call at a time claims an entry, so one alone can use that proof. */
  private readonly claiming = new Map<string, Promise<void>>();
  private nativeQueuedBytes = 0;
  /** Frames accepted from stdout whose reducer has not yet run, and their bytes: a held sequence will receive them. */
  private unreducedFrames = 0;
  private unreducedBytes = 0;
  private nativeBoundaryPending = 0;
  private nativeControlPending = 0;
  private stdoutPaused = false;
  private nativeUncertain = false;
  private stalledTurnHeld = false;
  private stalledTurnId: string | null = null;
  /** The prior open turns, oldest start first, while restore projects their endings. */
  private holdOrder: readonly string[] | null = null;
  /** Startup text and its continuations share the ledger's lookbehind until the turn ends. */
  private readonly durableWindowTurns = new Set<string>();
  private nativePersistenceUncertain = false;
  // At most nativeWorkCount entries (the bounded in-flight reducer lane).
  private readonly nativeReducerDeadlines = new Set<Error>();
  private nativeProtocolUncertain = false;
  private nativeDeadlineEpoch = 0;
  private nativeFailureReported = false;
  private readonly readImage: (ref: StructuredImageRef) => Buffer;
  private readonly compactEvidenceTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly viewerMcpRetryMs: number;
  private readonly shutdownGraceMs: number;
  private readonly heldStreamMs: number;
  private readonly arrivalCheckMs: number;
  private readonly queuedConfirmationMs: number;
  private arrivalTimer: { handle: ReturnType<typeof setTimeout>; at: number } | null = null;
  private arrivalChecking = false;
  private arrivalSoon = false;
  private arrivalMark: { end: ClaudeTranscriptMark; version: string } | undefined;
  private readonly onEventCursorRecovery: RuntimeEventCursorRecoveryReporter | undefined;
  private readonly signalProcess: ProcessSignal;
  private readonly processIdentity: (pid: number) => string | null;
  private readonly captureProcessTree: (root: number) => ProcessTreeCapture;
  private readonly terminationCaptureRetryMs: number;
  private terminationCapture: TerminationCaptureListener | null = null;
  private releaseGuard: ReleaseGuard | null = null;
  private treeCaptured = false;
  private captureRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly childStartIdentity: string | null;
  private readonly exitProcess: import("@/lib/processIdentity").ProcessIdentity | null;

  /** Scalar reads only; independent of event-window retention policy. */
  heapAttribution() {
    let queuedEvents = 0;
    for (const subscriber of this.subscribers) queuedEvents += subscriber.queue.length;
    return { engine: "claude", events: this.events.length, ...this.eventWindow.heapAttribution(), eventSubscribers: this.subscribers.size,
      stateSubscribers: this.stateListeners.size, queuedEvents };
  }

  private readonly subscribers = new Set<Subscriber>();
  private readonly eventWindow = new HostEventWindow();
  private readonly events = this.eventWindow.events;
  private eventWindowReleased = false;
  private eventWindowRevision = 0;

  releaseIdleEventWindow(canRelease: () => boolean): Promise<boolean> {
    const transcriptPath = this.eventTranscriptPath;
    return releaseIdleHostEventWindow({
      events: this.events,
      revision: () => this.eventWindowRevision,
      transcriptPath,
      eligible: () => this.eventTranscriptPath === transcriptPath && !this.dead && !this.releasing && !this.released
        && !(this.activeTurnId !== null || this.manualCompaction !== null) && canRelease(),
      onRelease: () => { this.eventWindow.release(); this.eventWindowReleased = true; },
    });
  }

  private eventWindowRefill: Promise<void> | undefined;

  private refillEventWindow(): Promise<void> | undefined {
    if (!this.eventWindowReleased) return;
    return this.eventWindowRefill ??= this.eventWindow.refill(this.eventStore, this.identity.sessionId).then(() => {
      this.eventWindowReleased = false;
    }).finally(() => { this.eventWindowRefill = undefined; });
  }

  private readonly deliveries: ClaudeDeliveryState[] = [];
  /** At most the incumbent and two pending native writes. Proof application
      removes each member; historical receipts remain in the existing ledger. */
  private readonly nativeOutstanding = new Map<string, ClaudeDeliveryState>();
  /** At most three live inputs. Restart loses positive writer custody and
      fences every unresolved intent independently of this observation set. */
  private readonly nativeObservationUncertain = new Set<string>();
  private readonly turnQueue: string[] = [];
  /** Engine ids of the inputs the running turn read at a tool boundary. */
  private readonly joinedUserUuids = new Set<string>();
  private readonly attentions = new Map<string, JsonObject>();
  /** When each open attention arrived, for the permission requests the state
      reports (#2215). Pruned against `attentions` on every state read. */
  private readonly attentionSince = new Map<string, string>();
  /** The provider retry the CLI announced for the running turn (#2215). */
  private providerRetry: ProviderRetryEvidence | null = null;
  private readonly pendingControls = new Map<string, PendingControl>();
  private readonly pendingAnswers = new Map<string, PendingAnswer>();
  /** Compactions this host issued, keyed by durable operation and kept after
      they settle: a retry replays the outcome instead of typing `/compact` a
      second time into the conversation (#1214). */
  private readonly compactions = new Map<string, PendingCompaction>();
  private readonly interruptedTurns = new Set<string>();
  private readonly partialTurns = new Set<string>();
  private readonly pendingDeliveries = new Map<string, PendingDelivery>();
  private readonly stateListeners = new Set<(state: HostState) => void>();
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private stdoutBuffer = "";
  private stderrTail = "";
  private terminalExit: string | null = null;
  private cursor: number;
  private activeTurnId: string | null = null;
  /** The turn that owns `lastResultUuid`. */
  private lastResultTurnId: string | null = null;
  /** A replay can interrupt a stream before its first text. Its unlabelled frames
   * belong to the replay through message_stop, even if the interrupted start is
   * written in the meantime. Only incoming stream events change this flag. */
  private replayOnWire = false;
  /** The underlying stream resumes after an interrupting replay. A discarded
   * start still owns its unwritten tail during a replay verdict or shutdown. */
  private assistantCandidate: { id: string | null; userUuid: string | null } | "discard" | null = null;
  /** The main assistant message whose content blocks are streaming: the prefix of each text delta's part key. */
  private streamedMessageId: string | null = null;
  private activeUserUuid: string | null = null;
  /** A discovery-time stream that cannot yet be told from a replay; nothing of it is written until it can. */
  private heldStream: HeldStream | null = null;
  /** True while a held stream's frames are written: they began during discovery and keep that origin after it. */
  private flushingHeldStream = false;
  /** Set while a held sequence is written because its host is ending. */
  private endingHeldStream = false;
  /** The stream a written held sequence left unfinished. Stored proof keeps applying to history that interrupts it, until its stop or a fresh result. */
  private startupStream: { messageId: string | null } | null = null;
  /** Stdout is paused because a pinned held sequence is full; only a refused release resumes it. */
  private heldStdoutPaused = false;
  /** Identities decided to be replays, kept for the life of the host so a later frame of the same message agrees. */
  private readonly replayedIdentities = new Map<string, number>();
  /** The message a replay named an input with; a later close of that input that omits its message id is that message's. */
  private readonly replayedInputOwners = new Map<string, string>();
  /** Distinct replay identities decided so far; each identity keeps the number it was first decided under. */
  private replayDecisions = 0;
  /** The command still owns the stream after its evidence promise settles. */
  private manualCompaction: PendingCompaction | null = null;
  private lastResultUuid: string | null = null;
  private protocolVersion: string | null;
  private account: HostState["account"];
  private readonly memoryCell: AgentMemoryCell | null;
  private releasing = false;
  private released = false;
  private dead = false;
  private reaped = false;
  private ledgerFailed = false;
  /** The first refused ledger write, so startup can refuse with its cause. */
  private ledgerFailure: Error | null = null;
  /** The prior ledger's summary and what the current child did to it, until startup settles. */
  private startup: StartupObservation | null = null;
  private writerFence: (() => boolean) | null = null;
  private releasePromise: Promise<void> | null = null;
  private releaseCleanup: (() => void) | null;
  private terminationTimer: ReturnType<typeof setTimeout> | null = null;
  private terminationStarted = false;
  /** Why this host ended; the first cause recorded wins (#2790). */
  private endCause: HostEndCause | null = null;
  private exitNoted = false;
  private releaseFence: Readonly<ProcessIdentity> | null = null;
  private readonly reapedPromise: Promise<void>;
  private resolveReaped!: () => void;
  private readonly launchFlags: readonly string[];

  telegramConnector = false;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    identity: ClaudeSessionIdentity,
    auth: ClaudeAuthStatus,
    options: ClaudeStreamBrokerHostOptions,
  ) {
    heapAttribution.hosts.add(this, null);
    this.child = child;
    this.memoryQueuePath = options.memoryQueuePath;
    this.eventTranscriptPath = claudeTranscriptPath(options.cwd, identity.sessionId, options.claudeProjectsDir);
    this.memoryCell = options.memoryCell ?? null;
    this.memoryCell?.onChange(() => this.notifyStateListeners());
    this.identity = identity;
    this.eventStore = options.eventStore ?? new FileRuntimeEventStore();
    this.turnSilence = new TurnSilence({
      engine: "claude",
      artifactPath: () => this.eventTranscriptPath,
      state: () => this.currentState(),
      current: () => !this.dead && !this.releasing && !this.released && this.writerFence?.() !== false,
      expire: turnId => {
        this.emit({ kind: "item", turnId, phase: "completed", item: { type: "system", reason: TURN_SILENCE_REASON,
          text: "The turn ended after 15 minutes without model output or tool activity. Owned process cleanup uses the existing host termination fence." } });
        this.fail(new Error(TURN_SILENCE_REASON));
      },
      hold: (turnId, reason) => this.emit({ kind: "item", turnId, phase: "completed", item: { type: "system", reason: "turn-silence-held", wait: reason, text: `Turn silence recovery is held: ${reason}.`, nextCheckAt: new Date(Date.now() + 30_000).toISOString() } }),
    }, options.turnSilence);
    this.deliveryLedger = options.deliveryLedger ?? new FileClaudeDeliveryLedger();
    this.readImage = options.readImage ?? ((ref) => runtimeImageStore().read(ref));
    this.compactEvidenceTimeoutMs = options.compactEvidenceTimeoutMs ?? DEFAULT_COMPACT_EVIDENCE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.viewerMcpRetryMs = options.viewerMcpRetryMs ?? DEFAULT_VIEWER_MCP_RETRY_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.heldStreamMs = options.heldStreamMs ?? HELD_STREAM_MS;
    this.arrivalCheckMs = options.arrivalCheckMs ?? ARRIVAL_CHECK_MS;
    this.queuedConfirmationMs = options.queuedConfirmationMs ?? NATIVE_QUEUED_CONFIRMATION_MS;
    this.onEventCursorRecovery = options.onEventCursorRecovery;
    this.signalProcess = options.signalProcess ?? process.kill;
    this.processIdentity = options.processIdentity ?? ((pid) => procBackend.processIdentity(pid));
    this.captureProcessTree = options.captureProcessTree ?? ((root) => captureProcessTree(root));
    this.terminationCaptureRetryMs = Math.max(0, options.terminationCaptureRetryMs ?? DEFAULT_TERMINATION_CAPTURE_RETRY_MS);
    this.childStartIdentity = nativeProcessId(child) ? this.processIdentity(nativeProcessId(child)!) : null;
    this.exitProcess = signalDomain(child)?.native ?? hostExitProcess(nativeProcessId(child), this.childStartIdentity);
    this.memoryCell?.setExitProcess(this.exitProcess);
    if (!signalDomain(child)) observeHostExit(child, this.exitProcess);
    this.releaseCleanup = options.releaseCleanup ?? null;
    this.cursor = options.initialEventCursor ?? 0;
    this.protocolVersion = auth.version ?? null;
    // Batch admission is exact-version scoped. A contained zero-byte retry
    // can bind its writer later without enabling sends during a running turn.
    this.nativeWriter = supportsClaudeNativeDelivery(auth.version) ? this.bindNativeWriter() : null;
    const nativeSetting = (options.env ?? process.env).LLV_CLAUDE_NATIVE_QUEUED_SEND;
    this.nativeAdmission = !!this.nativeWriter && !!this.deliveryLedger.recordNativeTerminal && !!this.deliveryLedger.recordNativeTurnBoundary
      && options.nativeQueuedSend !== false
      && (nativeSetting === undefined || nativeSetting === "1");
    this.account = { type: auth.authMethod, planType: auth.subscriptionType };
    this.launchFlags = options.allowSubagents
      ? [STRUCTURED_IMAGE_CAPABILITY]
      : [STRUCTURED_IMAGE_CAPABILITY, NATIVE_MULTI_AGENT_DENY_FLAG];
    this.reapedPromise = new Promise((resolve) => { this.resolveReaped = resolve; });
    child.stdout.on("data", (chunk: Buffer | string) => {
      this.acceptStdout(typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk));
    });
    child.stdout.on("end", () => {
      const tail = this.stdoutDecoder.end();
      if (tail) this.acceptStdout(tail);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      /* Provider diagnostics may contain credentials, so none of this text is
         retained: a bounded tail is matched against the terminal launch exits
         (#1071) and only the canonical phrase survives the match. */
      this.stderrTail = (this.stderrTail + (typeof chunk === "string" ? chunk : chunk.toString("utf8")))
        .slice(-TERMINAL_EXIT_MATCH_BYTES);
      this.terminalExit ??= terminalClaudeExitReason(this.stderrTail);
      if (this.terminalExit) this.stderrTail = "";
    });
    child.stdin.on("error", (error) => {
      if (!this.releasing && !this.released) this.fail(new Error(`Claude stream stdin failed: ${safeError(error)}`));
    });
    child.on("error", (error) => this.fail(new Error(`Claude child failed: ${safeError(error)}`)));
    // Exit arrives before inherited pipes close; reap OOM survivors immediately.
    child.on("exit", (code, signal) => {
      if (signalDomain(child)) {
        const native = readHostExit(this.exitProcess)?.exit;
        code = native?.code ?? null;
        signal = (native?.signal ?? null) as NodeJS.Signals | null;
      }
      const kill = this.memoryCell?.settleExit({ expected: this.releasing || this.released });
      if (kill?.fatal && !this.releasing && !this.released) {
        const reason = memoryKillText(kill);
        this.recordEnd("memory-kill", reason, code, signal);
        this.noteChildExit(code, signal);
        this.fail(new Error(reason));
        return;
      }
      this.noteChildExit(code, signal);
    });
    child.on("close", (code, signal) => {
      if (signalDomain(child)) {
        const native = readHostExit(this.exitProcess)?.exit;
        code = native?.code ?? null;
        signal = (native?.signal ?? null) as NodeJS.Signals | null;
      }
      this.memoryCell?.settleExit({ expected: this.releasing || this.released });
      this.noteChildExit(code, signal);
      this.reaped = true;
      this.clearCaptureRetry();
      if (this.terminationTimer) {
        clearTimeout(this.terminationTimer);
        this.terminationTimer = null;
      }
      this.resolveReaped();
      const finish = () => {
        if (this.releasing) this.finishRelease();
        else if (this.dead) this.notifyStateListeners();
        else if (!this.releasing && !this.released) {
          // Pipes may deliver the diagnostic after exit, before close.
          const launchFailure = this.terminalExit ?? this.memoryCell?.launchFailure() ?? null;
          if (launchFailure && this.endCause?.kind === "child-exit" && this.endCause.reason === CLAUDE_CHILD_EXITED) {
            this.endCause = { ...this.endCause, reason: boundedEndReason(launchFailure) };
          }
          this.fail(new Error(this.endCause ? claudeHostEndText(this.endCause) : CLAUDE_CHILD_EXITED));
        }
      };
      // The pipe is closed, while a captured result can still be waiting for
      // its durable append. Retain its owner through that bounded drain.
      if ((this.nativeWriter || this.sqlLedger) && this.nativeWorkCount) {
        void this.joinNativePersistence().catch(error => this.noteNativeFailure("reducer", error))
          .then(finish).catch(error => this.noteNativeFailure("reducer", error));
      } else finish();
    });
  }

  static async start(options: ClaudeStreamBrokerHostOptions): Promise<ClaudeStreamBrokerHost> {
    return this.open(options.sessionId ?? crypto.randomUUID(), false, {
      ...options, permissionMode: options.permissionMode ?? (options.readOnly ? "plan" : "bypassPermissions"),
    });
  }

  static async adopt(sessionId: string, options: ClaudeStreamBrokerHostOptions): Promise<ClaudeStreamBrokerHost> {
    if (!sessionId) throw new Error("Claude session id is required for adoption");
    const permissionMode = options.permissionMode ?? (options.readOnly ? "plan"
      : /^[0-9a-f-]{36}$/.test(sessionId)
        ? await readClaudePermissionMode(claudeTranscriptPath(options.cwd, sessionId, options.claudeProjectsDir))
        : null);
    return this.open(sessionId, true, { ...options, permissionMode: permissionMode ?? undefined });
  }

  private static async open(
    sessionId: string,
    resume: boolean,
    options: ClaudeStreamBrokerHostOptions,
  ): Promise<ClaudeStreamBrokerHost> {
    if (options.claudeConfigDir && (options.env ?? process.env).LLV_SPAWN_CAPABILITY) {
      const queueRoot = path.join(options.claudeConfigDir, ".llv", "memory-queues");
      try {
        fs.mkdirSync(queueRoot, { recursive: true, mode: 0o700 });
        const memoryQueuePath = path.join(queueRoot, `${crypto.randomUUID()}.jsonl`);
        fs.writeFileSync(memoryQueuePath, "", { mode: 0o600 });
        options = { ...options, memoryQueuePath };
      } catch { /* hook installation remains optional */ }
    }
    const binary = options.binary ?? process.env.LLV_CLAUDE_BINARY ?? resolveBinary("claude");
    let env: NodeJS.ProcessEnv;
    let auth: ClaudeAuthStatus;
    try {
      options = { ...options, env: await repositoryPublicationSource(options.cwd, options.env ?? process.env) };
      env = subscriptionEnv(
        options.env ?? process.env,
        options.claudeConfigDir,
        options.forwardGitHubConfig === true,
        options.providerAccount === true,
      );
      if (options.readOnlyRole) Object.assign(env, CLAUDE_READ_ONLY_ROLE_ENV);
      auth = options.providerAccount
        ? { loggedIn: true, authMethod: "provider", subscriptionType: null }
        : await (options.readAuthStatus?.() ?? claudeCliAuthStatus(binary, env, options.cwd));
    } catch (error) {
      options.releaseCleanup?.();
      throw error;
    }
    if (!auth.loggedIn || (!options.providerAccount && (auth.authMethod !== "claude.ai" || !auth.subscriptionType))) {
      options.releaseCleanup?.();
      throw new Error("Claude stream hosting requires a claude.ai subscription login");
    }
    let relay: Awaited<ReturnType<typeof startClaudeProviderRelay>> | null = null;
    if (options.providerAccount) {
      try {
        let headers: Record<string, string> = {};
        if (options.claudeConfigDir) {
          try {
            const runtime = readClaudeProviderRuntime(options.claudeConfigDir,
              claudeProviderForHome(options.claudeConfigDir) ?? undefined);
            if (runtime.config.baseUrl !== env.ANTHROPIC_BASE_URL || runtime.token !== env.ANTHROPIC_AUTH_TOKEN
              || runtime.config.model !== env.ANTHROPIC_MODEL
              || (runtime.config.smallFastModel ?? undefined) !== env.ANTHROPIC_SMALL_FAST_MODEL)
              throw new UnsafeClaudeHomeError();
            headers = runtime.headers;
          } catch (error) { if (!options.spawnProcess) throw error; }
        }
        relay = await startClaudeProviderRelay({
          baseUrl: env.ANTHROPIC_BASE_URL!, token: env.ANTHROPIC_AUTH_TOKEN!, sessionId,
          headers,
          ...(options.claudeConfigDir ? { healthHome: options.claudeConfigDir,
            credentialRevision: providerCredentialRevision(options.claudeConfigDir) } : {}),
        });
        env.ANTHROPIC_BASE_URL = relay.baseUrl;
        env.ANTHROPIC_AUTH_TOKEN = relay.alias;
      } catch (error) { options.releaseCleanup?.(); throw error; }
    }
    let telegram: TelegramLaunchGrant;
    try {
      telegram = await resolveTelegramLaunchGrant(env, options.mcpServers, {
        validateGrant: options.validateTelegramGrant,
      });
    } catch (error) { relay?.close(); options.releaseCleanup?.(); throw error; }
    const args = [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--include-partial-messages", "--replay-user-messages",
      "--permission-prompt-tool", "stdio",
      ...(options.readOnlyRole
        ? claudeReadOnlyRoleArgs({ cwd: options.cwd, writable: options.readOnlyRole.writable, mcpServers: telegram.mcpServers ?? ["viewer"],
            // Without a named account the CLI uses the default home.
            accountHome: options.claudeConfigDir ?? path.join(env.HOME || os.homedir(), ".claude") })
        : ["--permission-mode", options.ownerRelayHandoffOnly ? "dontAsk" : effectiveClaudePermissionMode(options)]),
      ...(options.restricted ? ["--restricted"] : []),
    ];
    const disallowedTools = [
      ...(!options.allowSubagents ? NATIVE_MULTI_AGENT_TOOLS : []),
      ...(options.readOnly && !options.readOnlyRole ? ["Edit", "Write", "NotebookEdit"] : []),
      ...(options.operatorDecisionForms ? ["AskUserQuestion", "ExitPlanMode"] : []),
    ];
    if (disallowedTools.length > 0) args.push("--disallowedTools", disallowedTools.join(","));
    const cleanRepository = options.startContext?.clean ? options.startContext.repository : undefined;
    if (cleanRepository !== undefined && !options.claudeConfigDir) {
      relay?.close();
      options.releaseCleanup?.();
      throw Error("A clean Claude launch requires the account settings directory");
    }
    if (options.claudeConfigDir) {
      const profileId = `structured-${crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 24)}`;
      let settings: ReturnType<typeof applyClaudeSpawnPolicy>;
      try {
        settings = applyClaudeSpawnPolicy(options.claudeConfigDir, {
          allowSubagents: options.allowSubagents,
          cleanMemory: options.cleanMemory,
          cleanRepository,
          baseSettingsPath: options.spawnPolicyBaseSettingsPath,
          providerAccount: options.providerAccount,
          publicationEnv: options.env ?? process.env,
          memoryQueuePath: options.memoryQueuePath,
          profileId,
          cwd: options.cwd,
          mcpServers: telegram.mcpServers,
          mcpStatePath: options.mcpStatePath,
          viewerTransport: viewerMcpTransportForLaunch(env),
          readOnlyRole: options.readOnlyRole,
        });
      } catch (error) { relay?.close(); options.releaseCleanup?.(); throw error; }
      args.push(
        "--settings", settings.settingsPath,
        "--strict-mcp-config", "--mcp-config", settings.mcpConfigPath,
      );
    } else args.push("--settings", JSON.stringify({
      ...(engineMemoryOff(options) ? { autoMemoryEnabled: false } : {}),
      env: { ...agentPublicationIdentityEnv(options.env ?? process.env), ...(engineMemoryOff(options) ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}) },
    }), "--strict-mcp-config");
    if (!options.readOnlyRole) args.push(...claudeSettingSourceArgs(cleanRepository, options.providerAccount));
    if (resume) args.push("--resume", sessionId);
    else args.push("--session-id", sessionId);
    if (options.model) args.push("--model", options.model);
    if (options.effort) args.push("--effort", options.effort);
    if (options.systemPrompt) args.push("--system-prompt", options.systemPrompt);
    const appended = [options.cleanMemory && !options.startContext ? "" : options.appendSystemPrompt, telegram.unavailable && !options.startContext?.clean ? TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE : ""].filter(Boolean).join("\n\n");
    if (appended) args.push("--append-system-prompt", appended);
    if (options.ownerRelayHandoffOnly) {
      args.push("--tools", "Read", "--allowedTools", "Read(./**),mcp__viewer__send_message_to_orchestrator");
    } else if (options.tools && !options.readOnlyRole) args.push("--tools", options.tools.join(","));
    let child: ChildProcessWithoutNullStreams;
    let initialDeliveries: ClaudeDeliveryState[];
    let stalledTurn: string | undefined;
    options = { ...options, deliveryLedger: options.deliveryLedger ?? new FileClaudeDeliveryLedger() };
    try {
      const loadDeliveries = async () => options.deliveryLedger!.loadDurable
        ? await options.deliveryLedger!.loadDurable(sessionId, supportsClaudeNativeDelivery(auth.version))
        : options.deliveryLedger!.load(sessionId);
      initialDeliveries = await loadDeliveries();
      if (resume && initialDeliveries.some(owesClaudeTurn)) {
        const tail = await readStableTailRecords(claudeTranscriptPath(options.cwd, sessionId, options.claudeProjectsDir));
        const recovery = await recoverStalledClaudeInput(sessionId, initialDeliveries, options, tail);
        if (recovery?.reload) initialDeliveries = await loadDeliveries();
        stalledTurn = recovery?.turnId;
      }
      if (resume) isolateDeadWriterInputs(initialDeliveries);
      options.assertCurrent?.();
      child = await spawnManagedEngine(binary, args, {
        cwd: options.cwd,
        env: telegram.env,
        detached: true,
      }, options.memoryCell, options.spawnProcess, options.env ?? process.env, undefined, options.assertCurrent);
    } catch (error) {
      relay?.close();
      options.releaseCleanup?.();
      throw error;
    }
    child.once("close", () => relay?.close());
    const host = new ClaudeStreamBrokerHost(child, { sessionId }, auth, {
      ...options, releaseCleanup: () => { relay?.close(); options.releaseCleanup?.(); },
    });
    host.telegramConnector = telegram.mcpServers?.includes("telegram") === true;
    try {
      // The CLI can report background work while discovery is pending. Read the
      // earlier generations' ledger and the stored deliveries first, so the
      // cursor, the turn name an ID-less turn takes from it, and the ownership of
      // every earlier result are known before the child can speak. Only a summary
      // of the ledger crosses the wait.
      host.openPriorLedger(initialDeliveries);
      if (options.claudeConfigDir) await host.verifyViewerMcp();
      // The reply to a control request is answered ahead of the native frames the
      // CLI wrote before it. Their reducers finish first, so the ledger the next
      // steps verify and extend already holds every event discovery caused.
      await host.joinNativePersistence("Claude native startup events could not be persisted before discovery ended");
      host.assertLedgerWritable();
      if (stalledTurn) options.assertCurrent?.();
      if (host.startup) host.flushStartupEvents(host.startup);
      await host.eventSync.through();
      options.assertCurrent?.();
      host.restore(stalledTurn);
      await host.reconcileTranscript(options.readTranscript
        ? options.readTranscript(options.cwd, sessionId)
        : defaultTranscriptUsers(options.cwd, sessionId, options.claudeProjectsDir));
      // A turn the current child started during discovery is still running.
      host.emit({ kind: "session-status", status: host.activeTurnId ? "active" : "idle" });
      host.assertLedgerWritable();
      await host.eventSync.through();
      options.assertCurrent?.();
      return host;
    } catch (error) {
      try {
        await withHostStopOrigin({ path: "claude-startup-cleanup", operationId: host.identity.sessionId }, () => host.release());
      } catch (cleanupError) {
        throw new StructuredHostAdoptionCleanupError(safeError(error), host, { cause: cleanupError });
      }
      throw new Error(safeError(error));
    } finally {
      host.eventStore.unpin?.(sessionId);
    }
  }

  /** A write the ledger refused while startup was in flight refuses the startup. */
  private assertLedgerWritable(): void {
    if (this.ledgerFailed) throw this.ledgerFailure ?? new Error("runtime event ledger failed");
  }

  private async verifyViewerMcp(): Promise<void> {
    const deadline = Date.now() + this.requestTimeoutMs;
    let refused: { error: Error; until: number } | null = null;
    const request = (subtype: string) => new Promise<JsonObject>((resolve, reject) => {
      if (this.unavailable()) return reject(new Error("Viewer MCP launch failed: Claude closed during startup"));
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingControls.delete(requestId);
        reject(refused?.error ?? new Error("Viewer MCP launch failed: Claude tool discovery timed out"));
      }, Math.max(1, deadline - Date.now()));
      this.pendingControls.set(requestId, { resolve: value => resolve(value ?? {}), reject, timer, interruptTurnId: null });
      this.write({ type: "control_request", request_id: requestId, request: { subtype } });
    });
    try {
      await request("initialize");
      // The CLI acknowledges initialize before its MCP connections settle.
      // Wait for its own catalog under the same launch deadline.
      for (;;) {
        const status = await request("mcp_status");
        const viewer = Array.isArray(status.mcpServers)
          ? status.mcpServers.find(entry => stringField(entry, "name") === "viewer") : null;
        const viewerStatus = stringField(viewer, "status");
        let until = deadline;
        try {
          if (viewerStatus !== "pending") {
            assertViewerMcpTools(status.mcpServers, structuredHostStamp());
            return;
          }
        } catch (error) {
          // The CLI may still be retrying a failed server. Nothing else recovers.
          if (viewerStatus !== "failed") throw error;
          until = refused?.until ?? Math.min(deadline, Date.now() + this.viewerMcpRetryMs);
          refused = { error: error as Error, until };
        }
        const remaining = until - Date.now();
        if (remaining <= 0) throw refused?.error ?? new Error("Claude Viewer tool discovery timed out while pending");
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(250, remaining)));
      }
    } catch (error) {
      const reason = safeError(error);
      throw new Error(reason.startsWith("Viewer MCP launch failed") ? reason : `Viewer MCP launch failed: ${reason}`);
    }
  }

  attach(afterSeq: number): AsyncIterable<RuntimeEvent> {
    this.eventWindowRevision += 1;
    return attachRuntimeEvents(afterSeq, {
      window: () => this.events,
      ledger: () => this.eventStore.load(this.identity.sessionId),
      sync: this.eventSync,
      subscribers: this.subscribers,
    }, () => this.refillEventWindow());
  }

  async send(entry: QueueEntry, _firstDispatch?: import("./engineHost").FirstDispatchEvidence, authorizeDispatch?: () => void,
    observeTiming?: DeliveryTimingObserver): Promise<DeliveryReceipt> {
    const receipt = await this.sendInput(entry, authorizeDispatch, observeTiming);
    return this.eventSync.acknowledge(receipt);
  }

  private get sqlLedger(): FileClaudeDeliveryLedger | undefined {
    return this.deliveryLedger instanceof FileClaudeDeliveryLedger && this.deliveryLedger.usesSQLite ? this.deliveryLedger : undefined;
  }

  private async sendInput(entry: QueueEntry, authorizeDispatch?: () => void,
    observeTiming?: DeliveryTimingObserver): Promise<DeliveryReceipt> {
    const refill = this.dead || this.releasing || this.released ? undefined : this.refillEventWindow();
    if (refill) await refillBeforeSend(refill, "claude");
    const restored = this.deliveries.find(state => state.entry.id === entry.id);
    if (restored?.native || restored?.nativeUnverified || this.nativeWriter && !restored) {
      return this.sendNative(entry, authorizeDispatch, observeTiming);
    }
    if (this.nativeUncertain && !this.nativeIdleSafe()) return { outcome: "rejected", reason: "stale-turn",
      refusal: "claude-native-broker/admission: native-evidence-uncertain" };
    if (this.unavailable()) return { outcome: "rejected", reason: "dead-host" };
    if (!entry.id) throw new Error("queue entry id is required");
    const normalized = normalizeQueueEntry(entry);
    const duplicate = this.deliveries.find((state) => state.entry.id === entry.id);
    const keepsLegacyIdleFence = this.nativeWriter !== null && duplicate?.entry.expectedTurnId === null
      && normalized.expectedTurnId === undefined;
    if (keepsLegacyIdleFence) normalized.expectedTurnId = null;
    const unwritten = this.unwrittenClaims.has(entry.id);
    const renewed = duplicate !== undefined && !sameNormalizedEntry(duplicate.entry, normalized);
    if (renewed && !(unwritten && !duplicate.delivered && sameEntryPayload(duplicate.entry, normalized))) {
      throw new Error("Claude queue entry id belongs to a different payload");
    }
    if ((!duplicate || renewed) && normalized.expectedTurnId !== undefined && normalized.expectedTurnId !== this.activeTurnId) {
      return { outcome: "rejected", reason: "stale-turn" };
    }
    if (duplicate?.delivered) {
      if (duplicate.confirmation === "unverified") {
        throw new Error("Claude delivery outcome is uncertain; recipient evidence is ambiguous");
      }
      return { outcome: duplicate.disposition, turnId: duplicate.entry.id };
    }
    const existingPending = this.pendingDeliveries.get(entry.id);
    if (existingPending) return existingPending.promise;
    const claiming = this.claiming.get(entry.id);
    if (claiming) {
      // The other call either writes the input or proves it did not. Decide after it.
      await claiming.catch(() => {});
      return this.sendInput(entry, authorizeDispatch, observeTiming);
    }
    if (this.streamHoldsTurn()) return { outcome: "rejected", reason: "stale-turn" };
    if (keepsLegacyIdleFence && this.activeTurnId !== null
      || entry.attemptTurnId !== undefined && entry.attemptTurnId !== this.activeTurnId) {
      return { outcome: "rejected", reason: "stale-turn" };
    }
    /* One input waits behind the running turn at a time. A second one could be
       joined with it into one echo, which would confirm neither. */
    if (this.activeTurnId && this.turnQueue.some((id) => id !== this.activeTurnId && id !== entry.id)) {
      return { outcome: "rejected", reason: "stale-turn" };
    }
    /* A turn the CLI began on its own carries no input of ours to tell its
       result from the next one's, so a write aimed into it waits for its end. */
    if ((!duplicate || renewed) && typeof normalized.expectedTurnId === "string" && this.backgroundTurn(this.activeTurnId)) {
      return { outcome: "rejected", reason: "stale-turn" };
    }
    const markTiming = (mark: DeliveryTimingMark) => {
      try { observeTiming?.(mark); } catch { /* Timing observers cannot affect delivery. */ }
    };
    markTiming("claude-prepare-start");
    const blocks = this.prepareUserBlocks(normalized);
    markTiming("claude-prepare-end");
    authorizeDispatch?.();
    if (keepsLegacyIdleFence && this.activeTurnId !== null || this.streamHoldsTurn()
      || entry.attemptTurnId !== undefined && entry.attemptTurnId !== this.activeTurnId
      || this.nativeWriter && (this.nativeBoundaryPending || this.nativeControlPending || this.stdoutPaused)) {
      return { outcome: "rejected", reason: "stale-turn" };
    }
    const disposition: ClaudeDeliveryState["disposition"] = duplicate && !renewed ? duplicate.disposition
      : this.activeTurnId ? "queued-next-turn" : "turn-started";
    try {
      if (this.deliveryLedger instanceof FileClaudeDeliveryLedger && this.deliveryLedger.checksJournal) {
        const turn = this.activeTurnId;
        const claim = this.deliveryLedger.queueDurable(this.identity.sessionId, normalized, disposition, unwritten);
        this.claiming.set(entry.id, claim);
        try { await claim; } finally { this.claiming.delete(entry.id); }
        if (this.unavailable()) return { outcome: "rejected", reason: "dead-host" };
        // Nothing below awaits before the write takes this back.
        if (!unwritten && this.unwrittenClaims.size >= 64) this.unwrittenClaims.delete(this.unwrittenClaims.values().next().value!);
        this.unwrittenClaims.add(entry.id);
        if (turn !== this.activeTurnId || this.streamHoldsTurn() || this.deliveries.find(row => row.entry.id === entry.id) !== duplicate
          || duplicate?.delivered || this.nativeBoundaryPending || this.nativeControlPending || this.stdoutPaused
          || turn && this.turnQueue.some(id => id !== turn && id !== entry.id)) return { outcome: "rejected", reason: "stale-turn" };
      } else this.deliveryLedger.recordQueued(this.identity.sessionId, normalized, disposition);
    } catch (error) {
      // The ledger refused this one send and stored nothing. It still works.
      if (error instanceof ClaudeLegacyDispatchConflict) throw error;
      this.failWithoutLedger(new Error(`Claude delivery ledger failed: ${safeError(error)}`));
      throw new Error(`Claude delivery ledger failed: ${safeError(error)}`);
    }
    if (this.sqlLedger) {
      authorizeDispatch?.();
      if (this.unavailable()) return { outcome: "rejected", reason: "dead-host" };
    }
    const delivery: ClaudeDeliveryState = duplicate
      ?? { entry: structuredClone(normalized), disposition, delivered: false };
    if (!duplicate) this.deliveries.push(delivery);
    else if (renewed) Object.assign(duplicate, { entry: structuredClone(normalized), disposition });
    let resolveDelivery!: PendingDelivery["resolve"];
    let rejectDelivery!: PendingDelivery["reject"];
    const promise = new Promise<DeliveryReceipt>((resolve, reject) => {
      resolveDelivery = resolve;
      rejectDelivery = reject;
    });
    const pending: PendingDelivery = {
      promise,
      resolve: (receipt) => resolveDelivery(receipt),
      reject: (error) => rejectDelivery(error),
      timer: null,
    };
    this.pendingDeliveries.set(entry.id, pending);
    if (this.memoryQueuePath) {
      try { fs.appendFileSync(this.memoryQueuePath, JSON.stringify({ id: entry.id, digest: crypto.createHash("sha256").update(normalized.content.text).digest("hex") }) + "\n"); }
      catch { /* no matching receipt means the hook abstains */ }
    }
    markTiming("claude-write-start");
    this.unwrittenClaims.delete(entry.id);
    this.write({
      type: "user",
      session_id: this.identity.sessionId,
      message: { role: "user", content: blocks },
    });
    markTiming("claude-write-end");
    this.turnQueue.push(entry.id);
    if (!this.activeTurnId) {
      this.agentStateTurnStartedAt = Date.now();
      this.activeTurnId = entry.id;
      this.armDeliveryConfirmation(entry.id);
      this.emit({ kind: "turn-started", turnId: entry.id, accountingAt: new Date().toISOString() });
    } else {
      this.notifyStateListeners();
    }
    return pending.promise;
  }

  private prepareUserBlocks(normalized: NormalizedQueueEntry): JsonObject[] {
    const imageBlock = (image: StructuredImageRef): JsonObject => ({ type: "image", source: {
      type: "base64", media_type: image.mime, data: this.readImage(image).toString("base64"),
    } });
    const blocks: JsonObject[] = [];
    if (normalized.parts?.length) {
      let end = 0;
      for (const [index, part] of normalized.parts.entries()) {
        if (part.textStart > end) blocks.push({ type: "text", text: normalized.content.text.slice(end, part.textStart) });
        blocks.push(...normalized.content.images.slice(part.imageStart, part.imageEnd).map(imageBlock));
        end = normalized.parts[index + 1]?.headerStart ?? normalized.content.text.length;
        blocks.push({ type: "text", text: normalized.content.text.slice(part.textStart, end) });
      }
    } else {
      blocks.push(...normalized.content.images.map(imageBlock));
      if (normalized.content.text) blocks.push({ type: "text", text: normalized.content.text });
    }
    return blocks;
  }

  private bindNativeWriter(): ClaudeNativeWriter | null {
    return claudeNativeUuid(this.identity.sessionId) && this.childStartIdentity
      && this.deliveryLedger.recordNativeIntent && this.deliveryLedger.recordNativeConsumed
      && this.deliveryLedger.confirmNativeResult && this.deliveryLedger.recordNativeNoWrite
      ? { sessionId: this.identity.sessionId, writerId: crypto.randomUUID(),
        process: { pid: nativeProcessId(this.child)!, startIdentity: this.childStartIdentity } } : null;
  }

  private nativeCurrent(capturedStream = false): boolean {
    const writer = this.nativeWriter;
    if (!writer || this.dead || this.released || !capturedStream && (this.releasing || this.reaped || this.exitNoted)) return false;
    try { if (this.writerFence?.() === false) return false; } catch { return false; }
    // Captured frames retain the original pipe/process binding through exit.
    // Dispatch requires a live kernel identity; both retain the writer claim.
    return capturedStream || this.processIdentity(writer.process.pid) === writer.process.startIdentity;
  }

  private containNativeObservation(observation?: ClaudeDeliveryState, reducerDeadline = false): void {
    for (const id of this.nativeOutstanding.keys()) this.nativeObservationUncertain.add(id);
    // Only the reducer for this input's echo can recover from its observation
    // deadline. Intent/write failures and unresolved unrelated reducers stay contained.
    if (!observation && !reducerDeadline) this.nativePersistenceUncertain = true;
    this.refreshNativeUncertainty();
  }

  private noteNativeFailure(phase: "intent" | "no-write" | "reducer", error: unknown, observation?: ClaudeDeliveryState): void {
    this.containNativeObservation(phase === "reducer" ? observation : undefined,
      phase === "reducer" && error instanceof NativeReducerDeadlineError);
    if (this.nativeFailureReported) return;
    this.nativeFailureReported = true;
    const cause = error instanceof Error && ["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "AggregateError"].includes(error.name) ? error.name : "Error";
    const code = record(error)?.code;
    const errno = typeof code === "string" && ["EACCES", "EBADF", "EIO", "EINVAL", "EMFILE", "ENFILE", "ENOSPC", "EPERM"].includes(code) ? code : null;
    console.error("[claude-native] evidence processing failed", { errorClass: "ClaudeNativeEvidenceError", phase, cause, errno,
      writerEpoch: this.nativeWriter?.writerId ?? null, outstanding: this.nativeOutstanding.size,
      currentInputs: this.deliveries.filter(state => state.native && this.nativeWriter && sameNativeWriter(state.native, this.nativeWriter)
        && !state.nativeResult && !state.nativeTerminal && !state.nativeTurnBoundary && !state.nativeNoWrite).length,
      previousInputs: this.deliveries.filter(state => state.native && this.nativeWriter && !sameNativeWriter(state.native, this.nativeWriter)
        && !state.nativeResult && !state.nativeTerminal && !state.nativeTurnBoundary && !state.nativeNoWrite).length });
  }

  /** Input writes and proof appends share one asynchronous, bounded lane.
   * Receipt promises wait outside it, leaving permission controls serviceable. */
  private enqueueNative<T>(action: () => Promise<T>, discardUnstarted = false, observation?: ClaudeDeliveryState): Promise<T> {
    // Stream producers pause before removing a frame at capacity. Only a new,
    // unactuated dispatch can be refused here; accepted evidence is never lost.
    if (discardUnstarted && this.nativeWorkCount >= 512) return Promise.reject(
      new StructuredDispatchDeferredError("Claude native dispatch is waiting for local persistence"));
    this.nativeWorkCount++;
    let resolve!: (value: T) => void, reject!: (error: unknown) => void;
    let started = false, expired = false;
    let deadlineError: Error | undefined;
    const result = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    const timer = setTimeout(() => {
      expired = true;
      if (!started && discardUnstarted) {
        reject(new StructuredDispatchDeferredError("Claude native dispatch is waiting for local persistence"));
      } else {
        const message = "Claude native delivery persistence timed out; outcome is uncertain";
        deadlineError = discardUnstarted ? new Error(message) : new NativeReducerDeadlineError(message);
        // Buffered output still belongs to the reducer holding the lane. Its
        // queue wait cannot revoke that reducer's proved echo admission before
        // it has processed anything. Once started, independent work retains
        // its own deadline fence; actual failures remain contained below.
        if (started && !discardUnstarted && !observation) this.nativeReducerDeadlines.add(deadlineError);
        this.containNativeObservation(observation, !discardUnstarted);
        this.nativeDeadlineEpoch++;
        reject(deadlineError);
      }
    }, this.requestTimeoutMs);
    // A deadline ends the caller's wait. The actual I/O still owns this lane
    // until it settles; a late append cannot race the following result reducer.
    const work = this.nativeWork.then(async () => {
      try {
        if (expired && discardUnstarted) return;
        started = true;
        resolve(await action());
      } catch (error) {
        // A successful late reducer releases only its own temporary deadline.
        // An actual unrelated failure remains fenced even after that deadline.
        if (!discardUnstarted && !observation) {
          this.nativePersistenceUncertain = true;
          this.refreshNativeUncertainty();
        }
        reject(error);
      }
      finally {
        if (deadlineError) {
          this.nativeReducerDeadlines.delete(deadlineError);
          this.refreshNativeUncertainty();
        }
        clearTimeout(timer); this.nativeWorkCount--;
        if (this.stdoutPaused && this.nativeWorkCount <= 256) this.acceptStdout("");
      }
    });
    this.nativeWork = work;
    return result;
  }

  private nativeRefusal(entry: QueueEntry, reason: string): Extract<DeliveryReceipt, { outcome: "rejected" }> {
    const changed = entry.attemptTurnId !== undefined && entry.attemptTurnId !== this.activeTurnId
      || entry.expectedTurnId !== undefined && entry.expectedTurnId !== this.activeTurnId;
    return { outcome: "rejected", reason: "stale-turn", refusal:
      `claude-native-broker/admission: ${reason}; outstanding=${this.turnQueue.length}; expected=${entry.expectedTurnId === undefined ? "unset" : entry.expectedTurnId === null ? "idle" : "active"}; observed=${this.activeTurnId === null ? "idle" : "active"}; relation=${changed ? "changed" : "same-or-unset"}` };
  }

  private async sendNative(entry: QueueEntry, authorize?: () => void, timing?: DeliveryTimingObserver): Promise<DeliveryReceipt> {
    this.nativeReservations++;
    const task = await this.enqueueNative(async (): Promise<{ receipt: DeliveryReceipt } | { pending: PendingDelivery }> => {
      const attemptEpoch = this.nativeDeadlineEpoch;
      const normalized = normalizeQueueEntry(entry);
      const existing = this.deliveries.find(state => state.entry.id === entry.id);
      // Older contained callers persisted an implicit idle helper fence. Keep
      // that stronger constraint on a proven zero-byte retry; it cannot become
      // either a new payload or permission to write into an active turn.
      if (existing?.nativeNoWrite && existing.entry.expectedTurnId === null && normalized.expectedTurnId === undefined) {
        normalized.expectedTurnId = null;
      }
      if (existing && !sameNormalizedEntry(existing.entry, normalized)) throw new Error("Claude queue entry id belongs to a different payload");
      if (existing?.nativeResult) return { receipt: { outcome: existing.nativeResult.turnId === entry.id ? existing.disposition : "steered", turnId: existing.nativeResult.turnId } };
      if (existing?.nativeConsumed?.turnId) return { receipt: { outcome: existing.disposition, turnId: existing.nativeConsumed.turnId } };
      if (existing?.nativeArrival) return { receipt: existing.nativeArrival };
      const pending = this.pendingDeliveries.get(entry.id);
      if (pending) return { pending };
      // Adoption of a possibly written input never grants another write.
      if (existing && !existing.nativeNoWrite) throw new Error("Claude native delivery outcome is uncertain; input remains fenced");
      // A durable zero-byte outcome can rebind the original UUID even when
      // version discovery is unavailable. This only enables an idle retry;
      // native admission remains fixed by the constructor's version gate.
      if (!this.nativeWriter && existing?.nativeNoWrite && this.nativeIdleSafe(entry.id)) {
        this.nativeWriter = this.bindNativeWriter();
      }
      if (!this.nativeCurrent()) return { receipt: { outcome: "rejected", reason: "dead-host", refusal: "claude-native-broker/admission: writer-unavailable" } };
      if (this.nativeUncertain && !this.nativeIdleSafe(entry.id) || this.attentions.size || this.nativeBoundaryPending || this.nativeControlPending || this.stdoutPaused || this.manualCompaction || this.backgroundTurn(this.activeTurnId)
        || this.streamHoldsTurn()
        || !supportsClaudeNativeDelivery(this.protocolVersion) && this.activeTurnId !== null
        || this.nativeWindowFull(0)
        || this.activeTurnId && !this.nativeOutstanding.has(this.activeTurnId)
        || entry.attemptTurnId !== undefined && entry.attemptTurnId !== this.activeTurnId
        || normalized.expectedTurnId !== undefined && normalized.expectedTurnId !== this.activeTurnId) {
        const reason = this.nativeUncertain && !this.nativeIdleSafe(entry.id) ? "native-evidence-uncertain"
          : this.attentions.size ? "attention-pending"
          : this.nativeBoundaryPending || this.nativeControlPending || this.stdoutPaused ? "persistence-pending"
          : this.manualCompaction ? "compaction-pending"
          : this.streamHoldsTurn() ? "stream-held"
          : this.backgroundTurn(this.activeTurnId) ? "background-turn"
          : this.nativeWindowFull(0) ? "input-window-full"
          : !supportsClaudeNativeDelivery(this.protocolVersion) && this.activeTurnId !== null ? "protocol-window-contained"
          : this.activeTurnId && !this.nativeOutstanding.has(this.activeTurnId) ? "foreign-turn"
          : "turn-fence-mismatch";
        return { receipt: this.nativeRefusal(entry, reason) };
      }
      // The CLI may replay every pending input in one frame. Keep that frame
      // inside the same byte bound as an individual input before writing any
      // part of an overflowing follow-up. Its original queue slot can wait.
      const absorbed = new Set<string>();
      const replayEntries = [normalized];
      for (const prior of this.nativeOutstanding.values()) {
        if (prior.native && prior.nativeArrival && !this.turnQueue.includes(prior.entry.id)) absorbed.add(prior.native.inputUuid);
        else replayEntries.push(prior.entry);
      }
      const replayBytes = replayEntries.reduce((bytes, item) => bytes + Buffer.byteLength(JSON.stringify(item.content.text))
        + item.content.images.reduce((sum, image) => sum + Math.ceil(image.bytes / 3) * 4 + 1024, 0), 1024);
      if (replayBytes > MAX_LINE_BYTES) return { receipt: this.nativeRefusal(entry, "replay-window-full") };
      const mark = (value: DeliveryTimingMark) => { try { timing?.(value); } catch { /* observation only */ } };
      mark("claude-prepare-start");
      const blocks = this.prepareUserBlocks(normalized);
      mark("claude-prepare-end");
      authorize?.();
      if (this.memoryQueuePath) {
        try { await fs.promises.appendFile(this.memoryQueuePath, JSON.stringify({ id: entry.id,
          digest: crypto.createHash("sha256").update(normalized.content.text).digest("hex") }) + "\n", { mode: 0o600 }); }
        catch { /* no matching receipt means the hook abstains */ }
      }
      authorize?.();
      if (!this.nativeCurrent() || this.nativeUncertain && !this.nativeIdleSafe(entry.id) || attemptEpoch !== this.nativeDeadlineEpoch || this.attentions.size || this.nativeBoundaryPending || this.nativeControlPending || this.stdoutPaused || this.manualCompaction
        || this.streamHoldsTurn()
        || entry.attemptTurnId !== undefined && entry.attemptTurnId !== this.activeTurnId
        || normalized.expectedTurnId !== undefined && normalized.expectedTurnId !== this.activeTurnId) return { receipt: this.nativeRefusal(entry, "dispatch-fence-changed") };
      const observedTurn = this.activeTurnId;
      const resumingNoWrite = existing?.nativeNoWrite === true;
      const disposition = existing && !resumingNoWrite ? existing.disposition : (observedTurn ? "queued-next-turn" : "turn-started");
      const input: ClaudeNativeInput = existing?.native
        ? { ...existing.native, ...(existing.nativeNoWrite ? this.nativeWriter! : {}) }
        : { ...this.nativeWriter!, version: 1, inputUuid: crypto.randomUUID(), intent: "may-have-written" };
      if (!sameNativeWriter(input, this.nativeWriter!)) throw new Error("Claude native input writer changed; input remains fenced");
      const state: ClaudeDeliveryState = existing ?? { entry: normalized, disposition, native: input, nativeReplayShape: nativeReplayShape(normalized), delivered: false };
      // Keep the in-memory fence even if append/sync has an unknown outcome.
      if (!existing) this.deliveries.push(state);
      try { await this.deliveryLedger.recordNativeIntent!(this.identity.sessionId, normalized, disposition, input, absorbed); }
      catch (error) {
        if (error instanceof ClaudeNativeCapacityRefusal) {
          // This typed predicate ran before append. All other exceptions keep
          // the in-memory write fence, including lost append/fsync replies.
          if (!existing) this.deliveries.splice(this.deliveries.indexOf(state), 1);
          return { receipt: { outcome: "rejected", reason: "stale-turn", refusal:
            `claude-native-ledger/intent: capacity-exhausted; current=${error.current}; previousCached=${error.previous}; outstanding=${this.nativeOutstanding.size}` } };
        }
        this.noteNativeFailure("intent", error);
        const code = record(error)?.code;
        const errno = typeof code === "string" && ["EACCES", "EBADF", "EIO", "EINVAL", "EMFILE", "ENFILE", "ENOSPC", "EPERM"].includes(code) ? code : "unknown";
        throw new Error(`claude-native-ledger/intent: persistence-uncertain; errno=${errno}; outstanding=${this.nativeOutstanding.size}`);
      }
      state.native = input;
      state.entry = normalized;
      state.nativeNoWrite = false;
      state.disposition = disposition;
      if (resumingNoWrite) { this.deliveries.splice(this.deliveries.indexOf(state), 1); this.deliveries.push(state); }
      let fenceChanged = false;
      try {
        authorize?.();
        fenceChanged = !this.nativeCurrent() || this.nativeUncertain && !this.nativeIdleSafe(entry.id) || attemptEpoch !== this.nativeDeadlineEpoch || this.attentions.size > 0
          || this.nativeBoundaryPending > 0 || this.nativeControlPending > 0 || this.stdoutPaused || this.manualCompaction !== null || this.streamHoldsTurn() || observedTurn !== this.activeTurnId;
        if (fenceChanged) throw new Error("Claude native dispatch fence changed before write");
      } catch (error) {
        try {
          await this.deliveryLedger.recordNativeNoWrite!(this.identity.sessionId, entry.id, input.inputUuid);
          state.nativeNoWrite = true;
          state.entry = settledDeliveryEntry(state.entry);
        } catch (failure) {
          this.noteNativeFailure("no-write", failure);
          throw new Error("Claude native no-write persistence failed; outcome is uncertain");
        }
        if (fenceChanged) return { receipt: this.nativeRefusal(entry, "dispatch-fence-changed") };
        throw error;
      }
      state.native = input;
      state.nativeNoWrite = false;
      let resolve!: PendingDelivery["resolve"];
      let reject!: PendingDelivery["reject"];
      const promise = new Promise<DeliveryReceipt>((yes, no) => { resolve = yes; reject = no; });
      void promise.catch(() => {});
      const waiting: PendingDelivery = { promise, resolve, reject, timer: null,
        ...(observedTurn ? { queued: { since: Date.now(), behind: observedTurn } } : {}) };
      this.pendingDeliveries.set(entry.id, waiting);
      this.turnQueue.push(entry.id);
      this.nativeOutstanding.set(entry.id, state);
      const startsTurn = !this.activeTurnId;
      if (startsTurn) {
        this.activeTurnId = entry.id;
        this.agentStateTurnStartedAt = Date.now();
        this.agentStateNativePromptId = input.inputUuid;
      }
      mark("claude-write-start");
      try {
        this.write({ type: "user", session_id: this.identity.sessionId, uuid: input.inputUuid,
          message: { role: "user", content: blocks } });
      } catch (error) { this.nativeUncertain = this.nativePersistenceUncertain = true; waiting.reject(error as Error); throw error; }
      mark("claude-write-end");
      if (startsTurn) this.emit({ kind: "turn-started", turnId: entry.id, accountingAt: new Date().toISOString() });
      this.armDeliveryConfirmation(entry.id, startsTurn ? undefined : this.queuedConfirmationMs);
      if (!startsTurn) this.scheduleArrivalCheck(this.arrivalCheckMs);
      this.notifyStateListeners();
      return { pending: waiting };
    }, true).finally(() => {
      const wasFull = this.inputWindowFull;
      this.nativeReservations--;
      if (wasFull && !this.inputWindowFull) this.notifyStateListeners();
    });
    return "receipt" in task ? task.receipt : task.pending.promise;
  }

  private async noteNativeConsumed(entryIds: readonly string[]): Promise<void> {
    if (!this.memoryQueuePath) return;
    try { await fs.promises.appendFile(this.memoryQueuePath + ".consumed", entryIds.join("\n") + "\n", { mode: 0o600 }); }
    catch { /* optional hook receipt */ }
  }

  private async acceptNativeReplay(message: JsonObject, receivedAt: string): Promise<void> {
    const content = claudeMessageContent(message);
    const state = this.deliveries.find(row => row.native?.inputUuid === message.uuid);
    let echo: string | null = null;
    let consumedEntryId: string | null = null;
    if (this.nativeCurrent(true) && state?.native && sameNativeWriter(state.native, this.nativeWriter!) && content && message.isReplay === true
      && message.session_id === this.identity.sessionId && message.parent_tool_use_id == null && message.agent_id == null
      && stringField(message.message, "role") === "user") {
      const ownContent = state.entry.contentDigest === content.contentDigest
        || state.nativeReplayShape && state.nativeReplayShape.imageCount === content.content.images.length
          && state.nativeReplayShape.textDigest === crypto.createHash("sha256").update(content.content.text).digest("hex");
      let merged: ClaudeDeliveryState[] | null = null;
      if (!ownContent && !state.nativeConsumed) {
        const outstanding = [...this.nativeOutstanding.values()].filter(row => this.turnQueue.includes(row.entry.id)
          && row.native && sameNativeWriter(row.native, state.native!)
          && !row.nativeResult && !row.nativeTerminal && !row.nativeTurnBoundary && !row.nativeNoWrite);
        const end = outstanding.indexOf(state) + 1;
        for (let count = 2; count <= Math.min(end, CLAUDE_NATIVE_INPUT_LIMIT); count++) {
          const members = outstanding.slice(end - count, end);
          const combined = nativeMergedContent(members);
          if (combined.content.text === content.content.text && combined.content.images.length === content.content.images.length) {
            if (merged) { merged = null; break; }
            merged = members;
          }
        }
      }
      if (!ownContent && !merged) {
        this.emit({ kind: "item", turnId: this.activeTurnId, item: sanitizedUserReplay(message, content), phase: "completed", accountingAt: receivedAt });
        return;
      }
      const evidence: ClaudeNativeConsumed = { ...state.native, canonicalUuid: state.native.inputUuid,
        entryId: state.entry.id, contentDigest: state.entry.contentDigest,
        turnId: state.disposition === "turn-started" ? state.entry.id : null,
        ...(merged ? { mergedInputUuids: merged.map(row => row.native!.inputUuid), mergedContentDigest: nativeMergedContent(merged).contentDigest } : {}) };
      const result = await this.deliveryLedger.recordNativeConsumed!(this.identity.sessionId, evidence, () => {
        if (!this.nativeCurrent(true) || !sameNativeWriter(evidence, this.nativeWriter!)) {
          throw new Error("Claude native consumed writer changed before publication");
        }
        if (evidence.turnId) {
          state.nativeEchoAdmission = true;
          this.refreshNativeUncertainty();
          this.notifyStateListeners();
        }
      });
      if (result !== "refused") consumedEntryId = state.entry.id;
      if (result !== "refused" && this.nativeCurrent(true)) {
        state.nativeConsumed = evidence;
        state.engineMessageId = evidence.canonicalUuid;
        // For an idle-origin input its owner is already established. Queued
        // inputs keep waiting: their echo cannot choose a terminal owner.
        if (evidence.turnId) {
          state.delivered = true;
          state.confirmation = "operation-bound";
          this.refreshNativeUncertainty();
          const waiting = this.pendingDeliveries.get(state.entry.id);
          if (waiting) {
            if (waiting.timer) clearTimeout(waiting.timer);
            this.pendingDeliveries.delete(state.entry.id);
            waiting.resolve({ outcome: state.disposition, turnId: evidence.turnId });
          }
          echo = state.entry.id;
        } else this.scheduleArrivalCheck(ARRIVAL_AFTER_ECHO_MS);
      }
    }
    this.emit({ kind: "item", turnId: this.activeTurnId, item: sanitizedUserReplay(message, content),
      phase: "completed", accountingAt: receivedAt,
      ...(echo ? { deliveryEcho: { operationId: echo, at: receivedAt, attachedAt: new Date().toISOString(),
        ...(state?.entry.parts ? { memberOperationIds: state.entry.parts.map(part => part.operationId) } : {}) } } : {}) });
    // Optional hook I/O follows durable proof and live delivery publication.
    if (consumedEntryId) await this.noteNativeConsumed([consumedEntryId]);
  }

  private async acceptNativeResult(message: JsonObject): Promise<void> {
    if (!this.nativeCurrent(true)) return;
    if (message.parent_tool_use_id != null || message.agent_id != null) return;
    const prior = this.deliveries.map(state => state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary).find(proof => proof?.resultUuid === message.uuid);
    if (prior) {
      if ("inputUuids" in prior && JSON.stringify(prior.inputUuids) !== JSON.stringify(message.user_message_uuids)) {
        this.nativeUncertain = this.nativeProtocolUncertain = true;
        return;
      }
      // A proven result replayed after adoption is history in either writer mode: it names the inputs it
      // answered and ends a background turn opened on one of them, as acceptResult does without a writer.
      this.attributeHistoricalResult(message);
      this.endReplayedTurn(message);
      return;
    }
    // An incomplete incumbent boundary leaves written followers unowned,
    // while retaining their slots for a later complete terminal proof.
    const turnId = this.activeTurnId ?? this.turnQueue[0];
    if (!turnId) return;
    const interrupted = this.interruptedTurns.has(turnId) || message.subtype === "interrupted";
    if (interrupted || message.subtype !== "success" || message.is_error === true) {
      const attempted = nativeBoundary({ ...message, subtype: "success", is_error: false, error: null }, this.nativeWriter!, turnId, this.deliveries);
      if (!attempted) { await this.acceptNativeTurnBoundary(message); return; }
      const evidence: ClaudeNativeTerminal = { ...attempted, status: interrupted ? "interrupted" : "error" };
      const members = nativeResultMembers(this.deliveries, attempted)!;
      if (!this.deliveryLedger.recordNativeTerminal || await this.deliveryLedger.recordNativeTerminal(this.identity.sessionId, evidence) === "refused") {
        this.nativeUncertain = this.nativeProtocolUncertain = true; return;
      }
      if (!this.nativeCurrent(true)) return;
      for (const state of members) {
        state.nativeTerminal = evidence;
        const index = this.turnQueue.indexOf(state.entry.id);
        if (index >= 0) this.turnQueue.splice(index, 1);
        this.nativeOutstanding.delete(state.entry.id);
        this.nativeObservationUncertain.delete(state.entry.id);
        const pending = this.pendingDeliveries.get(state.entry.id);
        if (pending) {
          this.pendingDeliveries.delete(state.entry.id);
          if (pending.timer) clearTimeout(pending.timer);
          pending.reject(new Error("Claude native terminal did not establish consumption; outcome is uncertain"));
        }
        if (!state.delivered) this.nativeUncertain = true;
        state.entry = settledDeliveryEntry(state.entry);
      }
      this.emit({ kind: "turn-ended", turnId: evidence.turnId, status: evidence.status, claudeResultUuid: evidence.resultUuid });
      if (!this.ledgerFailed) {
        this.agentStateDeliveredNativePromptId = evidence.inputUuids.at(-1)!;
        this.refreshNativeUncertainty(); this.finishResultTurn(evidence.turnId);
      }
      return;
    }
    const proof = nativeBoundary(message, this.nativeWriter!, turnId, this.deliveries);
    if (!proof) {
      // Repeated old boundaries cannot close a newer batch.
      if (this.deliveries.some(state => state.nativeResult?.resultUuid === message.uuid)) return;
      await this.acceptNativeTurnBoundary(message);
      return;
    }
    const members = nativeResultMembers(this.deliveries, proof)!;
    const accepted = await this.deliveryLedger.confirmNativeResult!(this.identity.sessionId, proof);
    if (accepted === "refused") { this.nativeUncertain = this.nativeProtocolUncertain = true; return; }
    await this.noteNativeConsumed(members.map(state => state.entry.id));
    // A lost writer cannot project a boundary or settle receipts for its successor.
    if (!this.nativeCurrent(true)) return;
    for (const state of members) {
      state.nativeResult = proof;
      state.delivered = true;
      state.confirmation = "operation-bound";
    }
    // Persisted proof precedes the single projected terminal event. Reopening
    // the ledger can replay that boundary if projection fails here.
    this.emit({ kind: "turn-ended", turnId: proof.turnId, status: proof.status,
      claudeResultUuid: proof.resultUuid, accountingAt: new Date().toISOString() });
    if (this.ledgerFailed) return;
    this.agentStateDeliveredNativePromptId = proof.inputUuids.at(-1)!;
    this.lastResultUuid = proof.resultUuid;
    this.lastResultTurnId = proof.turnId;
    for (const state of members) {
      const index = this.turnQueue.indexOf(state.entry.id);
      if (index >= 0) this.turnQueue.splice(index, 1);
      this.nativeOutstanding.delete(state.entry.id);
      this.nativeObservationUncertain.delete(state.entry.id);
      const waiting = this.pendingDeliveries.get(state.entry.id);
      if (waiting) {
        if (waiting.timer) clearTimeout(waiting.timer);
        this.pendingDeliveries.delete(state.entry.id);
        waiting.resolve({ outcome: state.entry.id === proof.turnId ? state.disposition : "steered", turnId: proof.turnId });
      }
      state.entry = settledDeliveryEntry(state.entry);
    }
    this.refreshNativeUncertainty();
    this.finishResultTurn(proof.turnId);
  }

  private async acceptNativeTurnBoundary(message: JsonObject): Promise<void> {
    const state = this.deliveries.find(row => row.entry.id === this.activeTurnId);
    const canonical = this.deliveries.find(row => row.native?.inputUuid === message.user_message_uuid);
    // A combined replay's canonical anchor can end its original owner too.
    // Its stored shape supplies no terminal consumption proof for any member.
    const merged = canonical?.nativeConsumed && nativeMergedMembers(this.deliveries, canonical.nativeConsumed);
    const ownsAnchor = message.user_message_uuid === state?.native?.inputUuid
      || merged && merged[0] === state && canonical?.native && this.nativeOutstanding.get(canonical.entry.id) === canonical
        && sameNativeWriter(canonical.native, this.nativeWriter!);
    if (!this.nativeCurrent(true) || !state?.native || !sameNativeWriter(state.native, this.nativeWriter!)
      || state.nativeNoWrite || state.nativeUnverified || message.session_id !== this.identity.sessionId
      || !claudeNativeUuid(message.uuid) || !ownsAnchor
      || !["success", "interrupted", "error_during_execution", "error_max_turns", "error_max_budget_usd", "error_max_structured_output_retries"].includes(String(message.subtype))) {
      this.nativeUncertain = this.nativeProtocolUncertain = true; return;
    }
    const proof: ClaudeNativeTurnBoundary = { ...state.native, resultUuid: message.uuid, turnId: state.entry.id,
      status: this.interruptedTurns.has(state.entry.id) || message.subtype === "interrupted" ? "interrupted"
        : message.subtype === "success" && message.is_error !== true && message.aborted !== true && message.error == null ? "completed" : "error" };
    if (!this.deliveryLedger.recordNativeTurnBoundary || await this.deliveryLedger.recordNativeTurnBoundary(this.identity.sessionId, proof) === "refused") {
      this.nativeUncertain = this.nativeProtocolUncertain = true; return;
    }
    if (!this.nativeCurrent(true)) return;
    state.nativeTurnBoundary = proof;
    state.entry = settledDeliveryEntry(state.entry);
    this.emit({ kind: "turn-ended", turnId: proof.turnId, status: proof.status, claudeResultUuid: proof.resultUuid });
    if (this.ledgerFailed) return;
    this.agentStateDeliveredNativePromptId = proof.inputUuid;
    this.lastResultUuid = proof.resultUuid;
    this.lastResultTurnId = proof.turnId;
    const index = this.turnQueue.indexOf(proof.turnId);
    if (index >= 0) this.turnQueue.splice(index, 1);
    this.nativeOutstanding.delete(proof.turnId);
    this.nativeObservationUncertain.delete(proof.turnId);
    for (const id of this.nativeOutstanding.keys()) this.nativeObservationUncertain.add(id);
    // Any already-written followers retain their intents and receipts. With
    // unknown membership they acquire no invented new running turn.
    this.refreshNativeUncertainty();
    this.finishResultTurn(proof.turnId, false);
  }

  private nativeIdleSafe(unwrittenEntryId?: string): boolean {
    return this.activeTurnId === null && !this.nativeProtocolUncertain && this.deliveries.every(state => !state.nativeUnverified
      && (state.entry.id === unwrittenEntryId || !state.native || state.nativeInterrupted || state.delivered || state.nativeNoWrite || state.nativeTerminal || state.nativeTurnBoundary));
  }

  private refreshNativeUncertainty(): void {
    this.nativeUncertain = this.nativePersistenceUncertain || this.nativeReducerDeadlines.size > 0 || this.nativeProtocolUncertain || this.deliveries.some(state => state.nativeUnverified
      || state.native && !state.nativeInterrupted && !state.nativeNoWrite && !state.delivered && !state.nativeEchoAdmission
        // A validated terminal fences the old input against resend. It no
        // longer occupies the verified writer's next input window.
        && !(this.nativeAdmission && state.nativeTerminal)
        && (!this.nativeOutstanding.has(state.entry.id) || this.nativeObservationUncertain.has(state.entry.id)));
  }

  private awaitedArrivals(): Array<[string, PendingDelivery]> {
    return [...this.pendingDeliveries].filter(([, pending]) => pending.queued && !pending.queued.expired);
  }

  /** One timer serves every input that waits; an earlier due time wins. */
  private scheduleArrivalCheck(delayMs: number): void {
    if (this.dead || this.released || !this.awaitedArrivals().length) return;
    if (this.arrivalChecking) { this.arrivalSoon ||= delayMs < this.arrivalCheckMs; return; }
    const at = Date.now() + delayMs;
    if (this.arrivalTimer) {
      if (this.arrivalTimer.at <= at) return;
      clearTimeout(this.arrivalTimer.handle);
    }
    const handle = setTimeout(() => { this.arrivalTimer = null; void this.checkArrivals(); }, delayMs);
    handle.unref?.();
    this.arrivalTimer = { handle, at };
  }

  /** Settles the receipts of inputs the transcript shows as read, long before
   * the result that names them. A proven mid-turn read releases capacity
   * while terminal ownership still waits for the ordered result. */
  private async checkArrivals(): Promise<void> {
    const awaited = this.awaitedArrivals();
    if (!awaited.length) return;
    this.arrivalChecking = true;
    try {
      const stat = await fs.promises.stat(this.eventTranscriptPath, { bigint: true });
      const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
      if (version !== this.arrivalMark?.version) {
        const uuids = new Set(awaited.flatMap(([id]) => this.deliveries.find(state => state.entry.id === id)?.native?.inputUuid ?? []));
        const read = await readClaudeArrivals(this.eventTranscriptPath, uuids,
          Math.min(...awaited.map(([, pending]) => pending.queued!.since)), this.arrivalMark?.end);
        for (const arrival of read.arrivals) {
          // A busy writer fence proves nothing about this read. Keep the
          // earlier offset so the same writer can retry without a new record.
          if (!this.nativeCurrent()) return;
          this.acceptArrival(arrival);
        }
        // An input written during this read was not looked for in it.
        const known = new Set(awaited.map(([id]) => id));
        if (this.awaitedArrivals().every(([id]) => known.has(id))) this.arrivalMark = { end: read.end, version };
      }
    } catch { /* Absent or changing history proves nothing yet; the next check reads it again. */ }
    finally {
      this.arrivalChecking = false;
      const soon = this.arrivalSoon;
      this.arrivalSoon = false;
      this.scheduleArrivalCheck(soon ? ARRIVAL_AFTER_ECHO_MS : this.arrivalCheckMs);
    }
  }

  private acceptArrival(arrival: ClaudeArrival): void {
    const members = claudeArrivalMembers(this.deliveries, arrival, this.identity.sessionId);
    if (!members) return;
    let released = false;
    for (const state of members) {
      const id = state.entry.id;
      if (!state.native || !sameNativeWriter(state.native, this.nativeWriter!) || this.nativeOutstanding.get(id) !== state) continue;
      const pending = this.pendingDeliveries.get(id);
      if (!pending?.queued || pending.queued.expired) continue;
      const running = this.activeTurnId !== id ? this.activeTurnId : null;
      const turnId = arrival.midTurn ? running ?? pending.queued.behind ?? id : members[0]!.entry.id;
      const receipt: DeliveryReceipt = { outcome: turnId === id ? state.disposition : "steered", turnId };
      state.nativeArrival = receipt;
      // A merged opening prompt keeps its oldest member as the turn
      // anchor. Its verified followers, like mid-turn reads, still belong
      // to nativeOutstanding until the terminal result names them.
      const joined = arrival.midTurn ? running !== null : turnId !== id && this.turnQueue.includes(turnId);
      if (joined && this.nativeAdmission) {
        const position = this.turnQueue.indexOf(id);
        if (position >= 0) {
          this.turnQueue.splice(position, 1);
          state.entry = settledDeliveryEntry(state.entry);
          released = true;
        }
      }
      if (pending.timer) clearTimeout(pending.timer);
      this.pendingDeliveries.delete(id);
      pending.resolve(receipt);
    }
    if (released) this.notifyStateListeners();
  }

  private turnUnseen(turnId: string): boolean {
    const opening = this.deliveries.find(state => state.entry.id === turnId);
    return Boolean(opening?.native && !opening.delivered && !opening.nativeConsumed && !opening.nativeArrival);
  }

  /* Legacy queued inputs start their echo budget with their own turn. Native
     inputs retain their write fence when this observation budget expires. */
  private armDeliveryConfirmation(id: string, timeoutMs = this.requestTimeoutMs): void {
    const pending = this.pendingDeliveries.get(id);
    if (!pending || pending.timer) return;
    pending.timer = setTimeout(() => {
      if (this.pendingDeliveries.get(id) !== pending) return;
      // The turn this input waits behind still runs, so the input can still be
      // read: a passed timer alone settles nothing. Once that turn has ended
      // one last window remains. A turn whose own input was never seen to
      // arrive is not known to run and extends nothing.
      if (pending.queued?.behind && !this.turnUnseen(pending.queued.behind)) {
        if (pending.queued.behind !== this.activeTurnId) pending.queued.behind = null;
        pending.timer = null;
        this.armDeliveryConfirmation(id, timeoutMs);
        return;
      }
      if (pending.queued) pending.queued.expired = true;
      // A missing replay echo says nothing about the incumbent turn's liveness.
      // Keep the original ledger entry and transport for late canonical evidence.
      // Retain the rejected promise too: another call with this id must not
      // write the same input again while its original replay echo is pending.
      if (this.deliveries.find(state => state.entry.id === id)?.native) {
        this.nativeObservationUncertain.add(id);
        this.refreshNativeUncertainty();
        this.nativeDeadlineEpoch++;
      }
      pending.reject(new Error("Claude delivery confirmation timed out; outcome is uncertain"));
    }, timeoutMs);
  }

  async interrupt(turnRef: string): Promise<void> {
    if (this.unavailable()) throw new Error("Claude stream host is unavailable");
    if (!turnRef || turnRef !== this.activeTurnId) throw new Error("active turn fence is stale");
    const requestId = crypto.randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(requestId);
        const error = new Error("Claude interrupt timed out; outcome is uncertain");
        reject(error);
        this.fail(error);
      }, this.requestTimeoutMs);
      this.pendingControls.set(requestId, { resolve: () => resolve(), reject, timer, interruptTurnId: turnRef });
      this.write({ type: "control_request", request_id: requestId, request: { subtype: "interrupt" } });
    });
    await this.eventSync.through();
  }

  /**
   * Manual context compaction (#1214). The stream-json transport exposes
   * `interrupt` and `can_use_tool` as its whole client-originated control
   * channel — there is no compact subtype to send — so this control reaches
   * compaction the one way the transport allows: it types `/compact` into the
   * conversation, exactly as the operator would in the terminal.
   *
   * That mechanism buys no knowledge of the outcome, so none is claimed. The
   * promise settles only on a *witnessed* compaction: the `compact_boundary`
   * frame the CLI announces on this host's own stream, which is the same
   * boundary it writes to the transcript and arrives without anyone tailing a
   * file for it. An engine that declines the command answers it with a
   * boundary-less `result` and terminalizes `CLAUDE_COMPACT_DECLINED_REASON`
   * on the spot. Only a compaction that neither finished nor was declined
   * inside the evidence budget terminalizes `unverified` with
   * `CLAUDE_COMPACT_UNOBSERVED_REASON` — "sent, completion not observable" —
   * which is the honest verdict and an acceptable outcome. It is never
   * reported as success, and it never spins forever.
   *
   * The compaction is deliberately left out of the turn plane: it is not a
   * delivery, so it takes no ledger row and no turn slot, which is exactly why
   * the `result` the CLI answers with is legible as this command's. The
   * delivery queue holds messages behind an unfinished compaction, so the turn
   * queue is empty for the duration.
   */
  async compact(request: RuntimeCompactRequest): Promise<RuntimeCompactOutcome> {
    /* One durable operation, one `/compact`. A caller that timed out and
       retried — or a queue pass that re-read the same effect — joins the
       in-flight control or replays the settled outcome; it never types the
       command into the conversation a second time. */
    const existing = this.compactions.get(request.operationId);
    if (existing) return existing.promise;
    if (this.unavailable()) throw new StructuredCompactError("Claude stream host is unavailable", "refused");
    if (request.threadId && request.threadId !== this.identity.sessionId) {
      throw new StructuredCompactError("compact target session is not the session this host owns", "refused");
    }
    /* Admission fenced the durable turn axis, but a turn can start in between,
       and a `/compact` typed underneath a running turn is queued behind it
       instead of compacting anything the operator is looking at. */
    if (this.activeTurnId) {
      throw new StructuredCompactError("a turn is active; compaction would race it", "refused");
    }
    // A stream held for attribution may be the live turn; `/compact` typed under it would be queued behind it.
    if (this.streamHoldsTurn()) {
      throw new StructuredCompactError("a stream awaiting attribution may own the turn; compaction would race it", "refused");
    }
    if (this.manualCompaction) {
      throw new StructuredCompactError("a compaction is already running on this conversation", "refused");
    }

    let resolveOutcome!: PendingCompaction["resolve"];
    let rejectOutcome!: PendingCompaction["reject"];
    const promise = new Promise<RuntimeCompactOutcome>((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });
    const compaction: PendingCompaction = {
      promise,
      resolve: (outcome) => resolveOutcome(outcome),
      reject: (error) => rejectOutcome(error),
      settled: false,
      timer: null,
    };
    /* A retry that arrives while the command is being written finds the entry
       here, so the registration happens before the frame. */
    this.compactions.set(request.operationId, compaction);
    this.assistantCandidate = null;
    this.manualCompaction = compaction;
    void promise.catch(() => undefined);
    this.write({
      type: "user",
      session_id: this.identity.sessionId,
      message: { role: "user", content: [{ type: "text", text: CLAUDE_COMPACT_COMMAND }] },
    });
    compaction.timer = setTimeout(() => {
      this.settleCompaction(
        compaction,
        new StructuredCompactError(CLAUDE_COMPACT_UNOBSERVED_REASON, "unverified"),
      );
    }, this.compactEvidenceTimeoutMs);
    return promise;
  }

  /** Settles one compaction exactly once and drops its evidence budget. The
      entry stays in the map so a later retry replays this outcome. */
  private settleCompaction(
    compaction: PendingCompaction,
    outcome: RuntimeCompactOutcome | StructuredCompactError,
  ): void {
    if (compaction.settled) return;
    compaction.settled = true;
    if (compaction.timer) clearTimeout(compaction.timer);
    compaction.timer = null;
    if (outcome instanceof StructuredCompactError) compaction.reject(outcome);
    else void this.eventSync.acknowledge(outcome).then(compaction.resolve, compaction.reject);
  }

  /** Every compaction still awaiting evidence, settled with one verdict. A
      host that dies or is released mid-compaction leaves the engine outcome
      unknown, which is `unverified`, never a failure to have acted. */
  private settlePendingCompactions(outcome: RuntimeCompactOutcome | StructuredCompactError): void {
    for (const compaction of this.compactions.values()) {
      if (!compaction.settled) this.settleCompaction(compaction, outcome);
    }
  }

  async answer(attentionRef: string, value: unknown): Promise<void> {
    if (this.unavailable()) throw new Error("Claude stream host is unavailable");
    if (!this.attentions.has(attentionRef)) throw new Error("attention request is missing or already answered");
    const attention = this.attentions.get(attentionRef)!;
    if (!this.agentStateLiveAttentions.has(attention)) throw new StructuredAnswerError("attention belongs to a previous host generation", "unavailable");
    const response = record(value);
    const answer = response?.behavior === "allow"
      ? { ...response, updatedInput: { ...(record(attention.input) ?? {}), ...(record(response.updatedInput) ?? {}) } }
      : value ?? {};
    if (this.pendingAnswers.has(attentionRef)) throw new Error("attention answer is already awaiting confirmation");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAnswers.delete(attentionRef);
        const error = new Error("Claude attention answer timed out; outcome is uncertain");
        reject(error);
        this.fail(error);
      }, this.requestTimeoutMs);
      this.pendingAnswers.set(attentionRef, { resolve, reject, timer });
      this.write({
        type: "control_response",
        response: { subtype: "success", request_id: attentionRef, response: answer },
      });
    });
    await this.eventSync.through();
  }

  async health(): Promise<HostState> { return this.eventSync.acknowledge(this.currentState()); }

  /** The canonical phrase of the terminal CLI exit this child reported, when
      it reported one (#1071). Callers use it as the failure reason a launch
      receipt carries, so the operator sees why a resubmit is needed. */
  terminalExitReason(): string | null { return this.terminalExit; }

  pendingEventSync(): Promise<void> | undefined { return this.eventSync.through(); }

  onStateChange(listener: (state: HostState) => void): () => void {
    this.stateListeners.add(listener);
    this.eventSync.publishState(this.stateListeners, this.currentState(), listener);
    return () => this.stateListeners.delete(listener);
  }

  setWriterFence(fence: () => boolean): void { this.writerFence = fence; }

  /** Told, before this host's first stop signal, which processes its child
      had started (#2790). A tool that left the child's process group outlives
      the group signal, and once the child exits nothing can name it, so
      whoever must prove the whole tree gone records it here. No signal is
      sent until the listener answers that the tree it was told is durable. */
  setTerminationCapture(listener: TerminationCaptureListener | null): void {
    this.terminationCapture = listener;
  }

  async release(): Promise<void> {
    this.turnSilence.stop();
    if (this.released) { await this.joinNativePersistence(); return this.eventSync.through(); }
    if (!this.releasePromise) {
      const attempt = this.releaseAndReap();
      this.releasePromise = attempt;
      void attempt.catch(() => {
        if (this.releasePromise === attempt) this.releasePromise = null;
      });
    }
    await this.releasePromise;
    await this.joinNativePersistence();
    await this.eventSync.through();
  }

  private async joinNativePersistence(timeout = "Claude native persistence cleanup could not be confirmed"): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drain = async () => {
        // Backpressure can append another bounded window during the previous
        // tail's finally. Keep custody through every window under one deadline.
        do { await this.nativeWork; } while (this.nativeWorkCount > 0);
      };
      await Promise.race([drain(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeout)), this.requestTimeoutMs);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** Resource cleanup may release only the exact child the operator's row
      authorized. The kernel identity is checked here and again inside the
      synchronous signal boundary. */
  async releaseIfOwned(expected: Readonly<ProcessIdentity>, authorizeAsync?: ReleaseGuard): Promise<boolean> {
    const pid = nativeProcessId(this.child);
    if (this.released || this.releasing || this.releasePromise !== null
      || !pid || expected.startIdentity === null
      || pid !== expected.pid
      || this.childStartIdentity !== expected.startIdentity
      || this.processIdentity(pid) !== expected.startIdentity) return false;
    this.releaseFence = expected;
    this.releaseGuard = authorizeAsync ?? null;
    try {
      await this.release();
      return true;
    } finally {
      this.releaseGuard = null;
      if (this.releaseFence === expected) this.releaseFence = null;
    }
  }

  private unavailable(capturedStream = false): boolean {
    // A held sequence a committed stop ends arrived before that stop committed, so its frames still start their turn.
    const releasing = this.releasing && !(capturedStream && this.endingHeldStream);
    if (this.dead || releasing || this.released || !capturedStream && this.nativeWriter && (this.reaped || this.exitNoted)) return true;
    try { return this.writerFence?.() === false; } catch { return true; }
  }

  reconcileAgentStateTerminal(turnRef: string, nativeId: string | null, _at: number, outcome: "completed" | "interrupted" | "error" = "completed"): boolean {
    if (this.activeTurnId !== turnRef || this.writerFence?.() === false || this.activeUserUuid && nativeId !== this.activeUserUuid && !this.joinedUserUuids.has(nativeId ?? "")) return false;
    // The transcript service cannot manufacture the owned terminal membership
    // that settles native input receipts. The broker retains the real result.
    if (this.nativeOutstanding.size || this.nativeBoundaryPending || this.deliveries.some(state => state.entry.id === turnRef && (state.native || state.nativeUnverified))) return false;
    this.acceptResult({ type: "result", subtype: outcome === "completed" ? "success" : outcome, ...(this.activeUserUuid ? { user_message_uuid: this.activeUserUuid } : {}) });
    return this.activeTurnId !== turnRef;
  }

  agentStateMemory() {
    return { activeTurnRef: this.activeTurnId, pendingAttention: [...this.attentions.keys()], eventCursor: this.cursor,
      nativeTurnId: this.activeTurnId ? this.agentStateNativePromptId : null, startedAt: this.agentStateTurnStartedAt,
      lastActivityAt: this.turnSilence?.activityAtFor(this.activeTurnId),
      terminalPending: this.nativeBoundaryPending > 0 || this.eventSync.waiting,
      deliveredNativeTurnId: this.agentStateDeliveredNativePromptId,
      attentionUnverified: [...this.attentions.values()].some(request => !this.agentStateLiveAttentions.has(request)) };
  }

  private agentStateTurnStartedAt: number | null = null;
  private agentStateNativePromptId: string | null = null;
  private agentStateDeliveredNativePromptId: string | null | undefined;
  private readonly agentStateLiveAttentions = new WeakSet<object>();

  agentControlState() {
    const facts = hostControlFacts(this.identity.sessionId,
      this.dead ? "dead" : this.released ? "unhosted" : "idle",
      this.activeTurnId, this.attentions.size > 0, this.attentions.size > 0, this.launchFlags);
    const pid = this.reaped || this.released ? null : nativeProcessId(this.child) ?? null;
    return { ...facts, transport: pid ? { pid, startIdentity: this.childStartIdentity,
      endpoint: `stdio:${pid}` } : null };
  }

  agentAttentionRequest(id: string): object | undefined {
    return this.attentions.get(id);
  }

  private currentState(): HostState {
    const pid = this.reaped || this.released ? null : nativeProcessId(this.child) ?? null;
    const { status, turnId } = this.agentControlState();
    return {
      status,
      sessionKey: this.identity.sessionId,
      endpoint: pid ? `stdio:${pid}` : "stdio:released",
      pid,
      processStartIdentity: pid ? this.processIdentity(pid) : null,
      ...(this.exitProcess ? { exitProcess: this.exitProcess } : {}),
      ...(signalDomain(this.child) ? { signalDomain: signalDomain(this.child) } : {}),
      ...(signalBoundaryOff(this.child) ? { signalBoundary: signalBoundaryOff(this.child) } : {}),
      eventCursor: this.cursor,
      protocolVersion: this.protocolVersion,
      activeTurnRef: turnId,
      agentStateTurnStartedAt: this.agentStateTurnStartedAt,
      agentStateNativeTurnId: this.activeTurnId ? this.agentStateNativePromptId : null,
      agentStateAttention: { pending: [...this.attentions.keys()], unverified: this.agentStateMemory().attentionUnverified },
      pendingAttention: [...this.attentions.keys()],
      pendingPermissions: this.pendingPermissions(),
      pendingQuestions: this.pendingQuestions(),
      ...this.pendingToolUses(),
      providerRetry: this.activeTurnId ? this.providerRetry : null,
      ...memoryField(this.memoryCell),
      ...(this.endCause ? { ended: { ...this.endCause } } : {}),
      activeFlags: [...this.launchFlags],
      account: this.account,
    };
  }

  /** Records the first cause of this host's end. */
  private recordEnd(kind: HostEndCause["kind"], reason: string, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.endCause) return;
    this.endCause = {
      kind,
      reason: boundedEndReason(reason),
      code: code ?? null,
      signal: signal ?? null,
      signalledByHost: this.terminationStarted,
      at: new Date().toISOString(),
    };
  }

  /** The child's own exit status, from whichever of `exit` and `close`
      reports it first. It completes a cause recorded before the child ended;
      an exit during a release Delegatus asked for records none. */
  private noteChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitNoted) return;
    this.exitNoted = true;
    if (!this.endCause) {
      if (!this.releasing && !this.released) this.recordEnd("child-exit", this.terminalExit ?? CLAUDE_CHILD_EXITED, code, signal);
      return;
    }
    if (this.endCause.code === null && this.endCause.signal === null) {
      this.endCause = { ...this.endCause, code: code ?? null, signal: signal ?? null, signalledByHost: this.terminationStarted };
    }
  }

  private pendingToolUses(): Pick<HostState, "pendingToolUses"> {
    const pendingToolUses = [...this.attentions].flatMap(([id, attention]) => pendingToolUseFrom(id, attention) ?? []);
    return pendingToolUses.length ? { pendingToolUses } : {};
  }

  private pendingPermissions(): PendingPermissionRequest[] {
    for (const id of this.attentionSince.keys()) if (!this.attentions.has(id)) this.attentionSince.delete(id);
    const requests: PendingPermissionRequest[] = [];
    for (const [id, attention] of this.attentions) {
      const request = pendingPermissionFrom(id, attention, this.attentionSince.get(id) ?? new Date().toISOString());
      if (request) requests.push(request);
    }
    return requests;
  }

  private pendingQuestions(): PendingQuestionRequest[] {
    const requests: PendingQuestionRequest[] = [];
    for (const [id, attention] of this.attentions) {
      const request = pendingQuestionFrom(id, attention, this.attentionSince.get(id) ?? new Date().toISOString());
      if (request) requests.push(request);
    }
    return requests;
  }

  /**
   * Reads the validated ledger left by earlier generations, anchors the cursor
   * to it and installs the stored deliveries, all before the child is read. A
   * resumed CLI can emit background events while Viewer tool discovery is still
   * pending, and those events need the cursor, the ownership of every earlier
   * result and the replay window to be what a quiet startup would have had. A
   * failed read propagates and refuses startup; no event is named or written
   * first. The events are released once summarised: the store pins their bytes
   * by digest and keeps the append tail they imply, so an early write extends the
   * file without reading it again, and restore proves the pinned prefix intact
   * from bytes, not from a second parse of the history.
   */
  private openPriorLedger(initialDeliveries: ClaudeDeliveryState[]): void {
    const proofUuids = new Set<string>();
    for (const delivery of initialDeliveries) {
      const proof = delivery.nativeResult ?? delivery.nativeTerminal ?? delivery.nativeTurnBoundary;
      if (proof) proofUuids.add(proof.resultUuid);
    }
    let prior: PriorLedger;
    try {
      const events = this.eventStore.loadPinned
        ? this.eventStore.loadPinned(this.identity.sessionId)
        : this.eventStore.load(this.identity.sessionId);
      prior = summarizePriorLedger(events, proofUuids);
      this.cursor = reconcileRuntimeEventCursor(this.identity.sessionId, prior.tailSeq, this.cursor, this.onEventCursorRecovery);
      // The window is a contiguous suffix of the ledger: what discovery appends extends it.
      this.eventWindow.restore(events);
    } catch (error) {
      return this.refuseLedger(priorLedgerRefusal(this.identity.sessionId, this.eventStore.ledgerPath?.(this.identity.sessionId), error));
    }
    if (!this.eventStore.loadPinned) this.eventStore.invalidate?.(this.identity.sessionId);
    this.startup = { prior, writes: 0, pending: [], pendingBytes: 0, endedTurns: new Set(), resolvedAttentions: new Set(), ownTerminal: false };
    for (const delivery of initialDeliveries) {
      const entry = normalizeQueueEntry(delivery.entry);
      this.deliveries.push({ ...delivery, ...(delivery.native ? { nativeReplayShape: nativeReplayShape(entry) } : {}),
        entry: delivery.nativeTerminal || delivery.nativeTurnBoundary || delivery.nativeNoWrite || delivery.delivered && delivery.confirmation !== "unverified" ? settledDeliveryEntry(entry) : entry });
    }
    this.refreshNativeUncertainty();
    // Results the current child reports during discovery replace it.
    this.lastResultUuid = prior.lastResultUuid;
    this.lastResultTurnId = prior.lastResultTurnId;
  }

  /** Records what an event the current child caused did to the prior ledger's open work. */
  private observeStartupWrite(event: RuntimeEvent): void {
    const startup = this.startup;
    if (!startup) return;
    startup.writes += 1;
    if (event.kind === "turn-ended") {
      // The current child's turn is newer than every turn of an earlier generation.
      startup.ownTerminal = true;
      if (!startup.prior.heldTurns.has(event.turnId)) startup.prior.heldTurns.clear();
      if (startup.prior.openTurns.includes(event.turnId)) startup.endedTurns.add(event.turnId);
      if (event.claudeResultUuid) startup.prior.projected.add(projectedProofKey(event.turnId, event.claudeResultUuid));
    }
    if (event.kind === "attention-resolved" && startup.prior.attentions.has(event.id)) startup.resolvedAttentions.add(event.id);
  }

  /** Each physical write to a recently changed ledger reads back the ends of
   * its pinned prefix; the whole prefix is proven at the first write and again
   * when discovery settles. Group passive frames across ticks, keeping the
   * cursor and the window at the last durable record until the whole write
   * succeeds. */
  private flushStartupEvents(startup: StartupObservation): void {
    const pending = startup.pending;
    if (!pending.length) return;
    if (pending.length === 1) this.eventStore.append(this.identity.sessionId, pending[0]!);
    else this.eventStore.appendPinnedBatch!(this.identity.sessionId, pending);
    startup.pending = [];
    startup.pendingBytes = 0;
    for (const event of pending) this.publishEvent(event, event);
  }

  private appendStartupEvent(startup: StartupObservation, event: RuntimeEvent): boolean {
    // Keep the first write synchronous. Boundaries, permissions, receipts
    // and cleanup must follow all preceding text on disk, even on timeout.
    if (!startup.writes || !this.eventStore.appendPinnedBatch) return false;
    if (event.kind !== "delta" && !(event.kind === "item" && !event.deliveryEcho)) {
      this.flushStartupEvents(startup);
      return false;
    }
    const bytes = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (startup.pendingBytes + bytes > STARTUP_BATCH_BYTES) this.flushStartupEvents(startup);
    if (bytes > STARTUP_BATCH_BYTES) return false;
    startup.pending.push(event);
    startup.pendingBytes += bytes;
    if (startup.pending.length >= STARTUP_BATCH_EVENTS || event.seq === Number.MAX_SAFE_INTEGER) this.flushStartupEvents(startup);
    return true;
  }

  /**
   * Proves after discovery that the ledger holds the pinned prefix unchanged,
   * followed by exactly the records the current child's events were appended
   * as. A truncated, replaced or rewritten prefix, or a record this host did not
   * write, refuses startup before any replay or success is published; a ledger
   * that was empty at the pin has no prefix.
   */
  private settleStartupLedger(startup: StartupObservation): void {
    try {
      this.flushStartupEvents(startup);
      if (this.eventStore.verifyPinned) this.eventStore.verifyPinned(this.identity.sessionId);
      else {
        // A store that cannot pin is small: it is read again and counted.
        const stored = this.eventStore.load(this.identity.sessionId);
        const tail = startup.writes > 0 ? this.cursor : startup.prior.tailSeq;
        if (stored.length !== startup.prior.count + startup.writes || (stored.at(-1)?.seq ?? 0) !== tail) {
          throw new Error("runtime event ledger changed while Claude discovery was pending");
        }
      }
    } catch (error) {
      return this.refuseLedger(error);
    } finally {
      this.eventStore.unpin?.(this.identity.sessionId);
      this.startup = null;
    }
  }

  /**
   * Startup refused the ledger it opened. From here no write, the cleanup's own
   * release marker included, may extend a file whose prefix is not the one the
   * host validated; the child is still stopped and reaped.
   */
  private refuseLedger(error: unknown): never {
    this.ledgerFailed = true;
    this.ledgerFailure = error instanceof Error ? error : new Error(safeError(error));
    throw error;
  }

  /** What discovery left to settle: stored proofs, interrupted turns and requests of the previous generation. */
  private restore(stalledTurn?: string): void {
    const startup = this.startup!;
    this.settleStartupLedger(startup);
    const prior = startup.prior;
    const heldTurns = prior.heldTurns;
    const owedTurns = this.deliveries.filter(state => owesClaudeTurn(state) && state.nativeConsumed?.turnId === state.entry.id);
    const restoredHeldTurn = owedTurns.find(state => heldTurns.has(state.entry.id));
    this.stalledTurnHeld = Boolean(restoredHeldTurn);
    this.stalledTurnId = restoredHeldTurn?.entry.id ?? null;
    if (stalledTurn && !heldTurns.has(stalledTurn) && owedTurns.some(state => state.entry.id === stalledTurn)) {
      // Arrival can release queue admission while the interrupted turn still
      // needs recovery. Keep the held outcome across later broker adoptions.
      this.emit({ kind: "item", turnId: stalledTurn, phase: "completed", item: {
        type: "system", reason: STALLED_TURN_HELD, text: "Claude received the original input. Recovery of its unfinished turn is held.",
      } });
      if (this.ledgerFailed) throw new Error("Claude recovery ledger is unavailable");
      this.stalledTurnHeld = true;
      this.stalledTurnId = stalledTurn;
    }
    const open = new Set(prior.openTurns);
    this.holdOrder = prior.openTurns;
    try { this.projectPriorWork(startup, open); } finally { this.holdOrder = null; }
  }

  private projectPriorWork(startup: StartupObservation, open: Set<string>): void {
    const prior = startup.prior;
    const restoredProofs = new Set<string>();
    // A replay ends the running turn at any turn-ended record. The current
    // child's live turn started during discovery, so its start is already in the
    // ledger before any earlier completion or repair this restore projects.
    const liveTurn = this.activeTurnId;
    let endedEarlier = false;
    for (const state of this.deliveries) {
      const proof = state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary;
      if (proof?.resultUuid === this.lastResultUuid) {
        this.agentStateDeliveredNativePromptId = "inputUuids" in proof ? proof.inputUuids.at(-1)! : proof.inputUuid;
      }
      if (!proof || prior.projected.has(projectedProofKey(proof.turnId, proof.resultUuid)) || restoredProofs.has(proof.resultUuid)) continue;
      restoredProofs.add(proof.resultUuid);
      this.emit({ kind: "turn-ended", turnId: proof.turnId, status: proof.status, claudeResultUuid: proof.resultUuid });
      if (liveTurn !== null && proof.turnId !== liveTurn) endedEarlier = true;
      // A turn the current child ended during discovery is newer than this proof.
      if (!startup.ownTerminal) this.agentStateDeliveredNativePromptId = "inputUuids" in proof ? proof.inputUuids.at(-1)! : proof.inputUuid;
      open.delete(proof.turnId);
    }
    // Every turn an earlier generation left running ends with this restart,
    // except the ones the current child owns or has already ended.
    for (const turnId of open) {
      if (turnId === liveTurn || startup.endedTurns.has(turnId)) continue;
      this.emit({ kind: "turn-ended", turnId, status: "error" });
      if (liveTurn !== null) endedEarlier = true;
    }
    // Those completions end the running turn in any replay. Start the live turn
    // again behind them, as a successor turn is.
    if (endedEarlier && liveTurn !== null && !this.ledgerFailed) this.emit({ kind: "turn-started", turnId: liveTurn });
    for (const attentionId of prior.attentions) {
      if (this.attentions.has(attentionId) || startup.resolvedAttentions.has(attentionId)) continue;
      this.emit({ kind: "attention-resolved", id: attentionId, resolution: "host-restarted" });
    }
  }

  private async reconcileTranscript(users: ClaudeTranscriptUser[]): Promise<void> {
    if (this.deliveries.some(state => state.nativeUnverified)) return;
    const reserved = new Set(this.deliveries.flatMap(state => state.native ? [state.native.inputUuid] : []));
    const alreadyClaimed = new Set(this.deliveries.filter((delivery) => delivery.delivered
      && delivery.confirmation !== "unverified" && delivery.engineMessageId)
      .map((delivery) => delivery.engineMessageId));
    const unmatched = users.filter((user) => user.uuid && !user.nativeIdentityInvalid && !alreadyClaimed.has(user.uuid) && !reserved.has(user.uuid)
      && !user.mergedSendUuids?.some(uuid => reserved.has(uuid)));
    const candidatesFor = (delivery: typeof this.deliveries[number]) => unmatched.filter((user) => {
        const queuedAt = delivery.queuedAt ? Date.parse(delivery.queuedAt) : Number.NEGATIVE_INFINITY;
        const timestamp = user.timestamp ? Date.parse(user.timestamp) : Number.POSITIVE_INFINITY;
        /* A real Claude transcript ends a tool-using turn with a `user` role
           message that carries only a `tool_result` block — no text, no image,
           no content digest. It can never match a queued delivery (every entry
           carries content), so it is skipped rather than digested: computing a
           digest from its empty text threw "message content is required" inside
           adopt() and failed the resume-successor spawn (production #389). */
        const digest = user.contentDigest ?? (user.text.trim() ? structuredContent(user.text, []).contentDigest : null);
        if (digest === null) return false;
        return matchesClaudeUserContent(delivery.entry, {
          contentDigest: digest,
          text: user.text,
          imageCount: user.imageCount ?? 0,
        }) && timestamp >= queuedAt;
      });
    for (const delivery of this.deliveries) {
      if (delivery.delivered || delivery.native || delivery.nativeUnverified) continue;
      const candidates = candidatesFor(delivery);
      if (candidates.length !== 1) continue;
      const [user] = candidates;
      const competingDeliveries = this.deliveries.filter((candidate) => (!candidate.delivered || candidate.confirmation === "unverified")
        && candidatesFor(candidate).some((match) => match.uuid === user?.uuid));
      if (competingDeliveries.length !== 1) continue;
      const confirmation = this.sqlLedger
        ? await this.sqlLedger.confirmDurable(this.identity.sessionId, delivery.entry.id, user?.uuid ?? null)
        : this.deliveryLedger.confirmDelivered(this.identity.sessionId, delivery.entry.id, user?.uuid ?? null, "inferred");
      if (confirmation === "refused") continue;
      if (this.memoryQueuePath) { try { fs.appendFileSync(this.memoryQueuePath + ".consumed", delivery.entry.id + "\n", { mode: 0o600 }); } catch { /* optional hook receipt */ } }
      delivery.delivered = true;
      delivery.engineMessageId = user?.uuid ?? null;
      delivery.confirmation = "inferred";
      delivery.entry = settledDeliveryEntry(delivery.entry);
      const index = unmatched.findIndex((candidate) => candidate.uuid === user?.uuid);
      if (index >= 0) unmatched.splice(index, 1);
    }
  }

  private emit(event: UnsequencedEvent, durableTail?: RuntimeEvent): void {
    this.turnSilence?.observe(event);
    if (this.ledgerFailed) return;
    if (event.kind === "turn-ended") {
      for (const tail of this.projectLedgerEvent.flushPendingEvents(event.turnId)) {
        this.emit(clearEngineHostText(tail), tail);
      }
      if (this.ledgerFailed) return;
    }
    let nextCursor: number;
    try {
      nextCursor = nextRuntimeEventSequence(this.startup?.pending.at(-1)?.seq ?? this.cursor);
    } catch (error) {
      this.ledgerFailed = true;
      this.ledgerFailure = new Error(safeError(error));
      this.failWithoutLedger(this.ledgerFailure);
      return;
    }
    const sequenced = { ...event, seq: nextCursor } as RuntimeEvent;
    let persisted: RuntimeEvent;
    try {
      persisted = durableTail ? { ...durableTail, seq: nextCursor } : this.projectLedgerEvent(sequenced);
      if (this.startup && this.appendStartupEvent(this.startup, persisted)) return;
      this.eventStore.append(this.identity.sessionId, persisted);
    } catch (error) {
      this.ledgerFailed = true;
      this.ledgerFailure = new Error(`runtime event ledger failed: ${safeError(error)}`);
      this.failWithoutLedger(this.ledgerFailure);
      return;
    }
    this.publishEvent(sequenced, persisted);
  }

  private publishEvent(event: RuntimeEvent, persisted: RuntimeEvent): void {
    this.eventSync.appended(persisted.seq);
    this.cursor = persisted.seq;
    this.observeStartupWrite(persisted);
    if (event.kind === "turn-ended") this.durableWindowTurns.delete(event.turnId);
    if (event.kind === "turn-ended" && this.releasesStalledHold(event.turnId)) {
      this.stalledTurnHeld = false;
      this.stalledTurnId = null;
    }
    this.eventWindowRevision += 1;
    // The next projected delta can carry text withheld from its predecessor,
    // even after eviction. Keep both live readers and replay on that stream.
    // A held stream keeps the origin it had in discovery when its timer writes it later.
    const startupOrigin = this.startup !== null || this.flushingHeldStream;
    if (startupOrigin && event.kind === "delta") this.durableWindowTurns.add(event.turnId);
    const visible = startupOrigin || event.kind === "delta" && this.durableWindowTurns.has(event.turnId) ? persisted : event;
    this.eventWindow.append(visible);
    for (const subscriber of this.subscribers) {
      subscriber.queue.push(visible);
      subscriber.wake?.();
    }
    this.notifyStateListeners();
  }

  /**
   * A turn end releases the hold on a stalled input when the conversation moved
   * past it. While restore projects what earlier generations left, only a turn
   * that started after the held one proves that: the synthetic end of an older
   * turn, or of one the ledger never ordered against it, proves nothing.
   */
  private releasesStalledHold(turnId: string): boolean {
    if (!this.stalledTurnHeld || turnId === this.stalledTurnId) return false;
    const order = this.holdOrder;
    if (!order) return true;
    const held = this.stalledTurnId === null ? -1 : order.indexOf(this.stalledTurnId);
    return held >= 0 && order.indexOf(turnId) > held;
  }

  private acceptStdout(chunk: string): void {
    if (this.dead || this.released || this.nativeWriter && this.reaped && chunk) return;
    this.stdoutBuffer += chunk;
    if (this.nativeWriter && this.nativeQueuedBytes + Buffer.byteLength(this.stdoutBuffer) > MAX_LINE_BYTES + 4 * 1024 * 1024) {
      return this.fail(new Error("Claude native evidence backlog exceeded its byte limit"));
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      if ((this.nativeWriter || this.sqlLedger) && this.nativeWorkCount >= 512) {
        this.stdoutPaused = true;
        this.child.stdout.pause();
        return;
      }
      /* While shutdown is being admitted the held sequence cannot be written, so
         it cannot grow past its bound either: unread frames wait in the pipe. */
      const line = this.stdoutBuffer.slice(0, newline);
      if (this.heldStdoutBlocked(Buffer.byteLength(line))) {
        this.heldStdoutPaused = true;
        this.child.stdout.pause();
        return;
      }
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) return this.fail(new Error("Claude emitted an oversized JSONL frame"));
      if (line) {
        if (this.nativeWriter || this.sqlLedger) {
          // Guards must observe arrival during an asynchronous intent append,
          // before this frame reaches the serialized reducer.
          let envelope: JsonObject | null = null;
          try { envelope = record(JSON.parse(line)); } catch { /* normal parser refuses it below */ }
          // New requests belong after preceding result boundaries. Responses
          // to controls already in flight must remain serviceable during I/O.
          // While a stream awaits attribution a request is one of the frames that
          // attribute it, so it keeps its place behind everything the stream sent before it.
          const orderedControl = (this.nativeBoundaryPending > 0 || this.nativeControlPending > 0 || this.startup !== null || this.heldStream !== null)
            && ["control_request", "control_cancel_request"].includes(String(envelope?.type));
          if (!orderedControl && ["control_request", "control_response", "control_cancel_request"].includes(String(envelope?.type))) {
            const handled = this.acceptMessage(line);
            if (handled) void handled.catch(error => this.noteNativeFailure("reducer", error));
            if (this.dead) return;
            newline = this.stdoutBuffer.indexOf("\n");
            continue;
          }
          const bytes = Buffer.byteLength(line);
          if (this.nativeQueuedBytes + bytes > MAX_LINE_BYTES + 4 * 1024 * 1024) return this.fail(new Error("Claude native evidence backlog exceeded its byte limit"));
          this.nativeQueuedBytes += bytes;
          this.unreducedFrames++;
          this.unreducedBytes += bytes;
          const main = !!envelope && (envelope.session_id == null || envelope.session_id === this.identity.sessionId)
            && envelope.parent_tool_use_id == null && envelope.agent_id == null;
          const terminal = main && envelope?.session_id === this.identity.sessionId && envelope.type === "result";
          if (terminal) this.nativeBoundaryPending++;
          if (orderedControl) this.nativeControlPending++;
          const observation = main && envelope?.type === "user" && envelope.isReplay === true
            ? this.deliveries.find(state => state.native?.inputUuid === envelope.uuid) : undefined;
          void this.enqueueNative(async () => {
            let reduced = false;
            const reduce = () => { if (!reduced) { reduced = true; this.unreducedFrames--; this.unreducedBytes -= bytes; } };
            try {
              if (this.deferFrameUnheld(line)) return;
              const handled = this.acceptMessage(line);
              reduce();
              this.resumeHeldStdout();
              await handled;
            }
            finally {
              reduce();
              if (terminal) this.nativeBoundaryPending--;
              if (orderedControl) this.nativeControlPending--;
              this.nativeQueuedBytes -= bytes;
            }
          }, false, observation).catch(error => this.noteNativeFailure("reducer", error, observation));
        } else this.acceptMessage(line);
      }
      if (this.dead) return;
      newline = this.stdoutBuffer.indexOf("\n");
    }
    if (Buffer.byteLength(this.stdoutBuffer) > MAX_LINE_BYTES) this.fail(new Error("Claude emitted an oversized JSONL frame"));
    if (this.stdoutPaused && !this.dead && !this.released) {
      this.stdoutPaused = false;
      if (!this.eventSync.inputPaused) this.child.stdout.resume();
    }
  }

  private acceptMessage(line: string, fromHold?: HeldFrame): void | Promise<void> {
    if (this.released || this.dead) return;
    const receivedAt = new Date().toISOString();
    let message: JsonObject | null = null;
    try { message = record(JSON.parse(line)); } catch { /* handled below */ }
    if (!message) return this.fail(new Error("Claude emitted malformed stream JSON"));
    const type = stringField(message, "type");
    const sessionId = stringField(message, "session_id");
    if (sessionId && sessionId !== this.identity.sessionId) {
      if (this.nativeWriter) { this.nativeUncertain = this.nativeProtocolUncertain = true; return; }
      return this.fail(new Error("Claude emitted a different session id"));
    }
    // Owned frames already passed wire attribution when they arrived. A pinned
    // verdict queues all later frames for attribution in order on refusal.
    if (type === "stream_event" && !fromHold?.owned && (!this.heldStream || this.heldStream.verdict === "open")
      && this.consumeWireReplay(message)) return;
    const echoAt = fromHold?.historicalEchoAt ?? (this.heldStream && type === "user" && this.provenHistoricalEcho(message) ? receivedAt : undefined);
    if (this.heldStream && this.resolveHeldStream(message, line, type, echoAt)) return;
    if (echoAt) {
      // The earlier proof already settled this input. Its ordered item cannot
      // confirm a delivery, join the current turn or replace its prompt id.
      this.emit({ kind: "item", turnId: this.activeTurnId, item: sanitizedUserReplay(message, claudeMessageContent(message)),
        phase: "completed", accountingAt: echoAt });
      return;
    }
    if (type === "system" && message.subtype === "init") {
      if (message.apiKeySource !== "none") return this.fail(new Error("Claude stream process did not use subscription OAuth"));
      return;
    }
    /* Where a compaction is witnessed (#1214). The CLI announces the same
       boundary it writes to the transcript on this stream, so the evidence is
       already here: nothing tails the transcript for a second copy of it. */
    if (type === "system" && message.subtype === "compact_boundary") {
      this.settlePendingCompactions({ compactionId: stringField(message, "uuid") });
      return;
    }
    /* The CLI retrying a provider error inside the running turn (#2215): the
       one piece of evidence that a quiet turn waits on the provider. */
    if (type === "system" && message.subtype === "api_retry") {
      const now = Date.now();
      const delay = typeof message.retry_delay_ms === "number" && Number.isFinite(message.retry_delay_ms)
        ? Math.max(0, message.retry_delay_ms)
        : 0;
      this.providerRetry = {
        at: new Date(now).toISOString(),
        retryAt: new Date(now + delay).toISOString(),
        status: typeof message.error_status === "number" ? message.error_status : null,
        error: stringField(message, "error"),
      };
      this.notifyStateListeners();
      return;
    }
    if (this.providerRetry && (type === "stream_event" || type === "assistant" || type === "result" || type === "control_request")) {
      this.providerRetry = null;
    }
    if (type === "user" && this.nativeWriter && (this.deliveries.some(state => state.native && state.native.inputUuid === message.uuid)
      || !this.deliveries.some(state => !state.native && !state.nativeUnverified && this.pendingDeliveries.has(state.entry.id)))) {
      return this.acceptNativeReplay(message, receivedAt);
    }
    if (type === "user") {
      const content = claudeMessageContent(message);
      const directUserEcho = stringField(message.message, "role") === "user" && content !== null;
      // While discovery is pending the stored deliveries belong to earlier
      // generations, and a frame the resumed CLI replays can only be one of its
      // old history. It confirms nothing here: the transcript pass after
      // discovery weighs it against each input's queue time and uniqueness.
      const directMatches = directUserEcho && !this.startup && !this.deliveries.some(state => state.native && state.native.inputUuid === message.uuid || state.nativeUnverified)
        ? this.deliveries.filter((candidate) => (!candidate.delivered || candidate.confirmation === "unverified") && !candidate.native && !candidate.nativeUnverified && matchesClaudeUserContent(candidate.entry, {
            contentDigest: content.contentDigest,
            text: content.content.text,
            imageCount: content.content.images.length,
          }))
        : [];
      const delivery = directMatches.length === 1 ? directMatches[0] : undefined;
      const publish = (confirmation?: ClaudeDeliveryConfirmation) => {
        let echoOperationId: string | null = null;
        if (delivery) {
          try {
            if (confirmation === "refused") {
              this.emit({ kind: "item", turnId: this.activeTurnId, item: sanitizedUserReplay(message, content), phase: "completed" });
              return;
            }
            echoOperationId = delivery.entry.id;
            if (this.memoryQueuePath) { try { fs.appendFileSync(this.memoryQueuePath + ".consumed", delivery.entry.id + "\n", { mode: 0o600 }); } catch { /* optional hook receipt */ } }
            delivery.delivered = true;
            delivery.engineMessageId = stringField(message, "uuid");
            delivery.confirmation = "inferred";
            delivery.entry = settledDeliveryEntry(delivery.entry);
            /* An echo ahead of the running turn's result means that turn read
               the input at a tool boundary. It owns no turn of its own, so it
               leaves the turn queue and the one result ends the running turn. */
            const waiting = this.turnQueue.indexOf(delivery.entry.id);
            const joinedTurnId = this.activeTurnId && this.activeTurnId !== delivery.entry.id && waiting >= 0
              && !this.backgroundTurn(this.activeTurnId) ? this.activeTurnId : null;
            if (joinedTurnId) {
              this.turnQueue.splice(waiting, 1);
              if (delivery.engineMessageId) this.joinedUserUuids.add(delivery.engineMessageId);
            }
            const pending = this.pendingDeliveries.get(delivery.entry.id);
            if (pending) {
              this.pendingDeliveries.delete(delivery.entry.id);
              if (pending.timer) clearTimeout(pending.timer);
              pending.resolve(joinedTurnId
                ? { outcome: "steered", turnId: joinedTurnId }
                : { outcome: delivery.disposition, turnId: delivery.entry.id });
            }
          } catch (error) {
            return this.failWithoutLedger(new Error(`Claude delivery ledger failed: ${safeError(error)}`));
          }
        }
        const attachedAt = echoOperationId ? new Date().toISOString() : undefined;
        if (this.activeTurnId && isClaudePrompt(message)
          && (!delivery || delivery.entry.id === this.activeTurnId)) {
          this.agentStateNativePromptId ??= stringField(message, "uuid");
        }
        this.emit({ kind: "item", turnId: this.activeTurnId, item: sanitizedUserReplay(message, content), phase: "completed", accountingAt: receivedAt,
          ...(echoOperationId ? { deliveryEcho: { operationId: echoOperationId, at: receivedAt, attachedAt,
            ...(delivery?.entry.parts ? { memberOperationIds: delivery.entry.parts.map(part => part.operationId) } : {}) } } : {}) });
        return;
      };
      if (!delivery) return publish();
      const uuid = stringField(message, "uuid");
      if (this.sqlLedger) return this.sqlLedger.confirmDurable(this.identity.sessionId, delivery.entry.id, uuid)
        .then(result => { if (!this.dead && !this.released) publish(result); })
        .catch(error => this.failWithoutLedger(new Error(`Claude delivery ledger failed: ${safeError(error)}`)));
      try { publish(this.deliveryLedger.confirmDelivered(this.identity.sessionId, delivery.entry.id, uuid, "inferred")); }
      catch (error) { this.failWithoutLedger(new Error(`Claude delivery ledger failed: ${safeError(error)}`)); }
      return;
    }
    if (type === "stream_event") {
      try { if (this.writerFence?.() === false) return; } catch { return; }
      const event = record(message.event);
      const main = this.mainAssistantEnvelope(message);
      if (event?.type === "message_start") {
        const assistant = record(event.message);
        const userUuid = stringField(message, "user_message_uuid");
        const messageId = stringField(assistant, "id");
        // Stored work could still be replayed here, and only the assistant frame
        // that ends this stream may name its input. Write none of it before then.
        if (main && assistant?.role === "assistant" && !userUuid && !this.manualCompaction && this.startup && !fromHold && this.mayReplayStoredWork()
          && this.beginHeldStream(messageId, line)) return;
        if (main) {
          this.streamedMessageId = assistant?.role === "assistant" ? messageId : null;
          this.assistantCandidate = assistant?.role === "assistant" && !this.manualCompaction ? { id: messageId, userUuid } : null;
          if (this.activeTurnId) this.partialTurns.delete(this.activeTurnId);
        }
      }
      const candidate = main ? this.assistantCandidate : null;
      if (candidate === "discard") {
        if (event?.type === "message_stop") this.assistantCandidate = null;
        return;
      }
      const delta = record(event?.delta);
      const text = stringField(delta, "text");
      const thinking = stringField(delta, "thinking");
      if (main && this.activeTurnId && event?.type === "content_block_delta" && delta?.type === "thinking_delta" && thinking?.trim()) {
        this.turnSilence.observe({ kind: "delta", turnId: this.activeTurnId, text: thinking });
      }
      if (candidate && ((event?.type === "content_block_delta" && delta?.type === "text_delta" && Boolean(text?.trim()))
        || (event?.type === "content_block_start" && this.meaningfulAssistantBlock(event.content_block)))) {
        this.startBackgroundTurn(candidate.id, candidate.userUuid);
      }
      if (event?.type === "content_block_delta" && text !== null) {
        if (this.activeTurnId) this.partialTurns.add(this.activeTurnId);
        /* The text part this fragment belongs to: the message being streamed
           and the content block's index in it. */
        const partKey = main && this.streamedMessageId && Number.isSafeInteger(event.index) ? `${this.streamedMessageId}:${event.index as number}` : null;
        this.emit({ kind: "delta", turnId: this.activeTurnId ?? "unknown", text, ...(partKey ? { partKey } : {}) });
      }
      if (main && event?.type === "message_stop") this.assistantCandidate = null;
      return;
    }
    if (type === "assistant") {
      try { if (this.writerFence?.() === false) return; } catch { return; }
      const assistant = record(message.message);
      if (this.mainAssistantEnvelope(message) && assistant?.role === "assistant") {
        const userUuid = stringField(message, "user_message_uuid");
        const messageId = stringField(assistant, "id");
        // Decide before this frame can change the running turn or emit any text.
        if (this.replaysMessage(messageId, userUuid, this.provisionalProof())) {
          this.rememberReplay(messageId, userUuid);
          return;
        }
        if (Array.isArray(assistant.content) && assistant.content.some(block => this.meaningfulAssistantBlock(block))) {
          if (this.holdAssistantForResult(messageId, userUuid, line, fromHold)) return;
          this.startBackgroundTurn(stringField(assistant, "id"), userUuid);
        }
      }
      const text = claudeTextContent(assistant?.content);
      if (text && (!this.activeTurnId || !this.partialTurns.has(this.activeTurnId))) {
        /* A record that arrives whole is one text part of its message. */
        const messageId = this.mainAssistantEnvelope(message) ? stringField(assistant, "id") : null;
        const recordId = stringField(message, "uuid");
        this.emit({ kind: "delta", turnId: this.activeTurnId ?? "unknown", text, ...(messageId && recordId ? { partKey: `${messageId}:record:${recordId}` } : {}) });
      }
      this.emit({ kind: "item", turnId: this.activeTurnId, item: message, phase: "completed", accountingAt: new Date().toISOString() });
      return;
    }
    if (type === "control_request") {
      const requestId = stringField(message, "request_id");
      if (!requestId) return this.fail(new Error("Claude control request had no request id"));
      const request = record(message.request) ?? {};
      this.agentStateLiveAttentions.add(request);
      this.attentions.set(requestId, request);
      this.attentionSince.set(requestId, new Date().toISOString());
      this.emit({ kind: "attention", id: requestId, method: stringField(request, "subtype") ?? "control_request", attention: request });
      return;
    }
    if (type === "control_cancel_request") {
      const requestId = stringField(message, "request_id");
      if (!requestId) return this.fail(new Error("Claude control cancellation had no request id"));
      if (!this.attentions.has(requestId)) return;
      const pending = this.pendingAnswers.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAnswers.delete(requestId);
        pending.reject(new Error("Claude attention was cancelled before answer confirmation"));
      }
      this.attentions.delete(requestId);
      this.emit({ kind: "attention-resolved", id: requestId, resolution: "server-resolved" });
      return;
    }
    if (type === "control_response") {
      const response = record(message.response) ?? message;
      const requestId = stringField(response, "request_id");
      if (!requestId) return;
      const answer = this.pendingAnswers.get(requestId);
      if (answer) {
        clearTimeout(answer.timer);
        this.pendingAnswers.delete(requestId);
        this.attentions.delete(requestId);
          if (response.subtype === "error") {
          answer.reject(new Error("Claude attention answer failed"));
          this.emit({ kind: "attention-resolved", id: requestId, resolution: "server-resolved" });
        } else {
          answer.resolve();
          this.emit({ kind: "attention-resolved", id: requestId, resolution: "answered" });
        }
        return;
      }
      const pending = this.pendingControls.get(requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingControls.delete(requestId);
      if (response.subtype === "error") pending.reject(new Error(`Claude control request failed: ${safeError(response.error ?? "unknown error")}`));
      else {
        if (pending.interruptTurnId) this.interruptedTurns.add(pending.interruptTurnId);
        pending.resolve(record(response.response) ?? {});
      }
      return;
    }
    if (type === "system" && ["task_started", "task_notification"].includes(String(message.subtype))) {
      this.emit({ kind: "item", turnId: this.activeTurnId, phase: "completed", item: { type, subtype: message.subtype, task_id: message.task_id } });
    }
    if (type === "result") {
      // A discarded stream's tail ends at its own boundary; history an earlier generation proved is not that boundary.
      if (this.assistantCandidate === "discard" && this.mainAssistantEnvelope(message) && !this.historicalResult(message)) this.assistantCandidate = null;
      if (this.nativeWriter && this.deliveries.some(state => state.native && this.turnQueue.includes(state.entry.id)
        || claudeNativeUuid(message.uuid) && (state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary)?.resultUuid === message.uuid)) return this.acceptNativeResult(message);
      this.acceptResult(message);
    }
  }

  /** A separate start identifies its own stream even when the interrupted
   * stream has no id. A second start with the same explicit id can instead
   * supply the proof for the held stream itself. */
  private consumeWireReplay(message: JsonObject): boolean {
    if (!this.mainAssistantEnvelope(message)) return false;
    const event = record(message.event);
    if (event?.type !== "message_start") {
      const suppress = this.replayOnWire;
      if (event?.type === "message_stop") {
        // The stop of an interrupting replay ends that replay; any other main stop ends the startup stream.
        if (!suppress) this.startupStream = null;
        this.replayOnWire = false;
      }
      return suppress;
    }
    const assistant = record(event.message);
    const id = stringField(assistant, "id");
    const input = stringField(message, "user_message_uuid");
    const held = this.heldStream;
    this.replayOnWire = assistant?.role === "assistant" && this.replaysMessage(id, input, !!held || this.provisionalProof());
    if (!this.replayOnWire) return false;
    this.rememberReplay(id, input);
    if (held && id && held.messageId === id) {
      held.stopped = true;
      if (this.releasing) held.verdict = "replay";
      else this.settleHeldStream("replay");
    }
    return true;
  }

  private mainAssistantEnvelope(message: JsonObject): boolean {
    return message.parent_tool_use_id == null && message.agent_id == null
      && message.error == null && message.aborted !== true;
  }

  private meaningfulAssistantBlock(value: unknown): boolean {
    const block = record(value);
    if (block?.type === "text") return Boolean(stringField(block, "text")?.trim());
    return block?.type === "tool_use" && Boolean(stringField(block, "id")?.trim())
      && Boolean(stringField(block, "name")?.trim()) && record(block.input) !== null;
  }

  private backgroundTurn(turnId: string | null): boolean {
    return turnId?.startsWith(CLAUDE_BACKGROUND_TURN_PREFIX) === true;
  }

  // Delivery proof can precede its turn end in the event ledger. Keep a
  // replay's text and input identity out of any different live turn.
  private replaysStoredInput(userUuid: string | null): boolean {
    if (!userUuid) return false;
    return this.deliveries.some(state => {
      const proof = state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary;
      return proof && ("inputUuids" in proof ? proof.inputUuids.includes(userUuid) : proof.inputUuid === userUuid);
    });
  }

  private backgroundTurnIdFor(messageId: string): string {
    const token = `message:${messageId}`;
    return `${CLAUDE_BACKGROUND_TURN_PREFIX}${crypto.createHash("sha256").update(JSON.stringify([this.identity.sessionId, token])).digest("hex")}`;
  }

  /** The message the newest completed turn was derived from; no later frame of it can begin a turn. */
  private completedMessage(messageId: string | null): boolean {
    return messageId !== null && this.lastResultUuid !== null && this.backgroundTurnIdFor(messageId) === this.lastResultTurnId;
  }

  /** The inputs a result says it answered. */
  private resultInputs(message: JsonObject): string[] {
    return [message.user_message_uuid, ...(Array.isArray(message.user_message_uuids) ? message.user_message_uuids : [])]
      .filter((input): input is string => typeof input === "string" && input.length > 0);
  }

  private resultAnswers(message: JsonObject, userUuid: string): boolean {
    return this.resultInputs(message).includes(userUuid);
  }

  /** A result an earlier generation proved names the inputs it answered: each is history, whichever of its frames comes next. */
  private attributeHistoricalResult(message: JsonObject): void {
    for (const input of this.resultInputs(message)) this.rememberReplay(null, input, true);
  }

  /**
   * During discovery a message that names an input no stored proof owns waits for the result that answers
   * it, because a resumed CLI replays an earlier turn's answer with that turn's result right behind it. A
   * proven result then drops the message without any turn or text; a fresh result, another frame, or the
   * sequence's deadline writes it live as it would have been.
   */
  private holdAssistantForResult(messageId: string | null, userUuid: string | null, line: string, fromHold?: HeldFrame): boolean {
    if (fromHold || !this.startup || this.heldStream || this.activeTurnId || this.manualCompaction || !userUuid || !this.mayReplayStoredWork()) return false;
    if (!this.beginHeldStream(messageId, line)) return false;
    const held = this.heldStream!;
    // A whole message leaves no stream unfinished behind it.
    held.stopped = true;
    held.tail = null;
    held.awaiting = { userUuid };
    return true;
  }

  /**
   * Whether a main-thread assistant message is one an earlier generation already
   * answered. The decision keys on message identity: whichever frame of a message
   * (its stream start, its stream deltas, its full assistant frame) is seen first
   * settles all the others, across discovery completion. While discovery is
   * pending an input a stored proof names, or the message the newest completed
   * turn was derived from, identifies a replay.
   */
  private replaysMessage(messageId: string | null, userUuid: string | null, provisional = false): boolean {
    if (messageId && this.replayedIdentities.has(`message:${messageId}`) || userUuid && this.replayedIdentities.has(`input:${userUuid}`)) return true;
    if (this.completedMessage(messageId)) return true;
    return (this.startup !== null || provisional) && this.replaysStoredInput(userUuid);
  }

  /** Frames being written from a held sequence, and the rest of a stream that sequence began, can still be history the stored proof names. */
  private provisionalProof(): boolean {
    return this.flushingHeldStream || this.startupStream !== null;
  }

  /** `attributed`: a proven result named the input, so it is history although no stored delivery proof does. */
  private rememberReplay(messageId: string | null, userUuid: string | null, attributed = false): void {
    for (const key of [messageId && `message:${messageId}`, userUuid && (attributed || this.replaysStoredInput(userUuid)) && `input:${userUuid}`]) {
      if (!key) continue;
      const decided = this.replayedIdentities.get(key) ?? ++this.replayDecisions;
      this.replayedIdentities.delete(key);
      this.replayedIdentities.set(key, decided);
    }
    while (this.replayedIdentities.size > REPLAYED_IDENTITY_LIMIT) this.replayedIdentities.delete(this.replayedIdentities.keys().next().value!);
    if (messageId && userUuid && (attributed || this.replaysStoredInput(userUuid)) && !this.replayedInputOwners.has(userUuid)) {
      this.replayedInputOwners.set(userUuid, messageId);
      while (this.replayedInputOwners.size > REPLAYED_IDENTITY_LIMIT) this.replayedInputOwners.delete(this.replayedInputOwners.keys().next().value!);
    }
  }

  /** A stored delivery proof or a completed turn exists that the resumed CLI could replay. */
  private mayReplayStoredWork(): boolean {
    return this.lastResultUuid !== null || this.deliveries.some(state => state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary);
  }

  /** Starts holding a stream; an opening frame larger than the whole bound is never held. */
  private beginHeldStream(messageId: string | null, line: string): boolean {
    const bytes = Buffer.byteLength(line);
    if (bytes > HELD_STREAM_BYTES) return false;
    const held: HeldStream = { messageId, frames: [{ line, owned: true }], bytes, stopped: false, verdict: "open",
      deadline: Date.now() + this.heldStreamMs, replayMark: this.replayDecisions, tail: { messageId }, queuedReplay: false, awaiting: null, timer: null };
    this.heldStream = held;
    this.startupStream = null;
    this.assistantCandidate = null;
    this.armHeldStreamTimer(held);
    return true;
  }

  /** The clock runs to the sequence's one absolute deadline; no frame restarts it. */
  private armHeldStreamTimer(held: HeldStream): void {
    if (held.timer) clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      held.timer = null;
      // A pinned sequence is written by nothing until the release is decided.
      if (this.heldStream !== held || this.releasing) return;
      this.scheduleHeldFlush(held);
    }, Math.max(0, held.deadline - Date.now()));
    held.timer.unref?.();
  }

  /**
   * Applies the sequence's outcome live behind the frames already queued, as the
   * frame that decides it would: the verdict a pinned frame recorded, else live.
   */
  private scheduleHeldFlush(held: HeldStream): void {
    const flush = () => {
      if (this.heldStream === held && !this.releasing) this.settleHeldStream(held.verdict === "replay" ? "replay" : "live");
      this.resumeHeldStdout();
    };
    if (this.nativeWriter) void this.enqueueNative(async () => flush(), false).catch(error => this.noteNativeFailure("reducer", error));
    else flush();
  }

  /** Whether one more frame of `lineBytes` UTF-8 bytes would pass the bound. */
  private heldSequenceFull(held: HeldStream, lineBytes = 0): boolean {
    return held.frames.length >= HELD_STREAM_FRAMES || held.bytes + lineBytes > HELD_STREAM_BYTES;
  }

  /**
   * A stop can start at any moment, and from then nothing held can be written, so
   * the sequence cannot outgrow its bound: a frame stays unread when the sequence,
   * together with every frame already accepted and still waiting for its reducer,
   * has no room for it. During discovery a queued stream start may still begin
   * the sequence. Without a stop in flight the frame at the head always passes:
   * one that overflows the sequence settles it live by itself.
   */
  private heldStdoutBlocked(lineBytes: number): boolean {
    const held = this.heldStream;
    if (!held && this.startup === null) return false;
    if (!this.releasing && this.unreducedFrames === 0) return false;
    return (held?.frames.length ?? 0) + this.unreducedFrames >= HELD_STREAM_FRAMES
      || (held?.bytes ?? 0) + this.unreducedBytes + lineBytes > HELD_STREAM_BYTES;
  }

  private holdFrame(held: HeldStream, line: string, owned: boolean, historicalEchoAt?: string): void {
    held.frames.push({ line, owned, historicalEchoAt });
    held.bytes += Buffer.byteLength(line);
  }

  /**
   * Records which main stream the sequence's newest frame leaves unfinished. A queued start that is a
   * replay interrupts that stream without taking it over, exactly as it does on the wire while the
   * sequence is open, so a verdict fixed in the meantime does not change whose frames follow.
   */
  private trackStreamTail(held: HeldStream, message: JsonObject): void {
    if (message.type !== "stream_event" || !this.mainAssistantEnvelope(message)) return;
    const event = record(message.event);
    if (event?.type === "message_start") {
      const assistant = record(event.message);
      const messageId = stringField(assistant, "id");
      const userUuid = stringField(message, "user_message_uuid");
      held.queuedReplay = assistant?.role === "assistant" && this.replaysMessage(messageId, userUuid, true);
      if (held.queuedReplay) this.rememberReplay(messageId, userUuid);
      else held.tail = { messageId };
    } else if (event?.type === "message_stop") {
      if (held.queuedReplay) held.queuedReplay = false;
      else held.tail = null;
    }
  }

  /**
   * What one frame does to a held sequence. One ordered, bounded sequence owns
   * every frame that arrived since the stream began, so each exit settles all of
   * them the same way:
   * - own: the stream's own text, kept in order;
   * - keep: a frame that belongs to no stream (a task notification, anything
   *   after the sequence was decided), kept in place and written exactly once;
   * - pass: says nothing about the stream, so it is handled on its own;
   * - replay: the assistant frame that names the stream as a replay;
   * - live: any other deciding frame, the size bound included.
   * A replay names the stream only by identity: the message id the stream began
   * with, or, where either side names none, an input a stored proof names. A
   * replay of a different message never consumes it, and neither does a copy of
   * a replay that was decided before the stream began: that copy is dropped on
   * its own and the stream waits for its own attribution or bound.
   */
  private heldFrameAct(held: HeldStream, message: JsonObject, line: string, type: string | null, echoAt?: string): "own" | "keep" | "pass" | "replay" | "await" | "live" {
    const notification = type === "system" && (message.subtype === "task_started" || message.subtype === "task_notification");
    // Answers to the host's own requests and status frames say nothing about the stream.
    if (!notification && type !== "user" && type !== "result" && type !== "control_request" && type !== "control_cancel_request"
      && type !== "stream_event" && type !== "assistant") return "pass";
    // A decided sequence waits whole for its release to be settled.
    if (held.verdict !== "open") return "keep";
    const pinned = this.releasing;
    const main = this.mainAssistantEnvelope(message);
    const roomFor = !this.heldSequenceFull(held, Buffer.byteLength(line));
    const eventType = type === "stream_event" ? stringField(record(message.event), "type") : null;
    if (eventType !== null && eventType !== "message_start" && main && !held.stopped && (roomFor || pinned)) return "own";
    // Each produces durable output without deciding who owns the held text. A result an earlier
    // generation already proved closes that generation's turn and says nothing about this stream.
    if (type === "result" && main && this.historicalResult(message)) {
      // The result names the inputs it answered, so a frame of any of them that follows is history, and a held
      // message that names one of them is its replay.
      this.attributeHistoricalResult(message);
      if (held.awaiting && this.resultAnswers(message, held.awaiting.userUuid)) return "replay";
      return roomFor || pinned ? "keep" : "live";
    }
    if (notification || echoAt) return roomFor || pinned ? "keep" : "live";
    if (type === "assistant" && main) {
      const assistant = record(message.message);
      if (assistant?.role === "assistant") {
        const messageId = stringField(assistant, "id");
        const userUuid = stringField(message, "user_message_uuid");
        // The frame that names this stream's own message and an input a stored proof names closes it as that
        // replay, whichever copies of the input were decided around the stream.
        if (held.messageId !== null && messageId === held.messageId && userUuid !== null
          && (this.replaysStoredInput(userUuid) || this.replayedIdentities.has(`input:${userUuid}`))) return "replay";
        const idsAgree = held.messageId !== null
          ? messageId === null || messageId === held.messageId
          : messageId === null || userUuid !== null && this.replaysStoredInput(userUuid);
        // A copy that adds an id to an input already decided, or an input to a decided id, is still that copy.
        // An idless stream also cannot claim an intervening replay's closing frame.
        const cutoff = held.messageId === null ? this.replayDecisions : held.replayMark;
        const decidedBefore = [messageId && `message:${messageId}`, userUuid && `input:${userUuid}`]
          .some(key => !!key && (this.replayedIdentities.get(key) ?? Number.POSITIVE_INFINITY) <= cutoff);
        // A close that omits its id for an input another replay message already took is that message's close.
        const owner = userUuid !== null ? this.replayedInputOwners.get(userUuid) : undefined;
        const closesOtherReplay = messageId === null && owner !== undefined && owner !== held.messageId;
        if (idsAgree && !decidedBefore && !closesOtherReplay && this.replaysMessage(messageId ?? held.messageId, userUuid, true)) return "replay";
        // A replay of another message, or a known copy, is dropped on its own, and remembered: the
        // handshake ending changes nothing about whose history it is, and it never names this stream's turn.
        if (this.replaysMessage(messageId, userUuid, true)) { this.rememberReplay(messageId, userUuid); return "pass"; }
        // No stored proof says whose message this is. Only the result that answers its input can: the message
        // waits for it, under the sequence's one deadline, and a result that is not history releases it live.
        // Another frame of that same message and input (a further content block) waits with it.
        if (idsAgree && userUuid !== null && (held.awaiting === null || held.awaiting.userUuid === userUuid) && (roomFor || pinned)) return "await";
      }
    }
    return "live";
  }

  private resolveHeldStream(message: JsonObject, line: string, type: string | null, echoAt?: string): boolean {
    const held = this.heldStream!;
    const act = this.heldFrameAct(held, message, line, type, echoAt);
    if (act === "pass") return false;
    if (act === "own" || act === "keep") {
      this.holdFrame(held, line, act === "own", echoAt);
      this.trackStreamTail(held, message);
      if (act === "own" && stringField(record(message.event), "type") === "message_stop") held.stopped = true;
      return true;
    }
    if (act === "await") {
      this.holdFrame(held, line, true);
      // The assistant frame does not end the stream it belongs to: its deltas and its stop still follow in the
      // current wire order and stay the sequence's own until the result decides it. A stream that was only ever
      // a whole message began stopped.
      held.awaiting = { userUuid: stringField(message, "user_message_uuid")! };
      return true;
    }
    if (act === "replay") {
      const assistant = record(message.message);
      this.rememberReplay(stringField(assistant, "id") ?? held.messageId, stringField(message, "user_message_uuid"), type === "result");
    }
    // While shutdown is being admitted nothing is written: the decision is
    // recorded and every later frame follows it, in order, until the release is settled.
    if (this.releasing) {
      held.verdict = act;
      if (act === "live") { this.holdFrame(held, line, false); this.trackStreamTail(held, message); }
      return true;
    }
    this.settleHeldStream(act);
    return act === "replay";
  }

  /**
   * A discarded sequence that left a stream unfinished still owns the rest of it: whatever the child
   * writes of that stream until its end, through the pipe drain and the reap, is dropped with its start.
   */
  private forgetStreamTail(held: HeldStream): void {
    // A replay still being written owns the pipe up to its stop; the stream it interrupted resumes after it.
    if (held.queuedReplay) this.replayOnWire = true;
    if (!held.tail) return;
    if (held.tail.messageId) this.rememberReplay(held.tail.messageId, null);
    this.assistantCandidate = "discard";
  }

  /**
   * The one place a held sequence ends. "live" writes every frame in order;
   * "replay" writes the frames that are not the replayed stream's own. "end" is
   * for a host that is ending: the frames that arrived before the end were the
   * child's output, so it applies the verdict a pinned frame recorded, and
   * without one it writes every frame but the stream's own unattributed text and
   * drops the rest of that stream. "drop" writes nothing and is for a host whose
   * ledger failed, where no frame can be recorded.
   */
  private settleHeldStream(decision: "live" | "replay" | "end" | "drop"): void {
    const held = this.heldStream;
    if (!held) return;
    this.heldStream = null;
    if (held.timer) clearTimeout(held.timer);
    held.timer = null;
    if (decision === "drop") return this.forgetStreamTail(held);
    const unattributed = decision === "end" && held.verdict === "open";
    const applied = decision === "end" ? held.verdict === "live" ? "live" : "replay" : decision;
    // What is left of a replayed message's stream is the replay's too.
    if (applied === "replay" && !unattributed && !held.stopped) this.assistantCandidate = "discard";
    const wasFlushing = this.flushingHeldStream, wasEnding = this.endingHeldStream;
    this.flushingHeldStream = true;
    this.endingHeldStream = decision === "end";
    try {
      for (const frame of held.frames) {
        if (this.dead || this.released) return;
        if (applied === "replay" && frame.owned) continue;
        this.acceptMessage(frame.line, frame);
      }
    } finally { this.flushingHeldStream = wasFlushing; this.endingHeldStream = wasEnding; }
    if (this.dead || this.released) return;
    // The rest of a stream nothing attributed is dropped with its start.
    if (unattributed) return this.forgetStreamTail(held);
    // A stream the sequence left unfinished goes on after it is written, and history can still interrupt it.
    if (applied === "live") this.startupStream = held.tail;
  }

  /**
   * An unresolved held stream could still own the turn an idle dispatch would
   * start, and a replay it turns out to be must not have been given that
   * dispatch's turn. While a turn already runs, a dispatch queues behind it
   * as it always did.
   */
  private streamHoldsTurn(): boolean {
    return this.heldStream !== null && this.activeTurnId === null;
  }

  /** A replayed user frame of an input an earlier generation already proved says nothing about a held stream. */
  private provenHistoricalEcho(message: JsonObject): boolean {
    const uuid = stringField(message, "uuid");
    return message.isReplay === true && uuid !== null && stringField(record(message.message), "role") === "user"
      && (this.replayedIdentities.has(`input:${uuid}`) || this.replaysStoredInput(uuid));
  }

  /**
   * The host is ending: a stream's own text that no decision attributed is never
   * written, and every other held frame is written once, in wire order, before
   * the host's last status.
   */
  private endHeldStream(): void { this.settleHeldStream("end"); }

  /**
   * The same end for a committed stop: the reducers of frames already accepted
   * run first, still pinned, so each lands in the sequence that is then ended.
   * The release joins the queue before it finishes, so nothing outlives it.
   */
  private endHeldStreamBehindQueue(): void {
    if (!this.nativeWriter || (!this.heldStream && this.unreducedFrames === 0)) return this.endHeldStream();
    void this.enqueueNative(async () => this.endHeldStream(), false).catch(error => this.noteNativeFailure("reducer", error));
  }

  /** Shutdown is being admitted and may be refused: stop the clock, keep every frame. */
  private pinHeldStream(): void {
    const held = this.heldStream;
    if (held?.timer) { clearTimeout(held.timer); held.timer = null; }
  }

  /** The release was refused and the child goes on: the sequence resumes whole, still under its one deadline. */
  private unpinHeldStream(): void {
    const held = this.heldStream;
    if (held) {
      // A verdict recorded while pinned, or a deadline that passed meanwhile, is applied now, in order.
      if (held.verdict !== "open" || Date.now() >= held.deadline) this.scheduleHeldFlush(held);
      else this.armHeldStreamTimer(held);
    }
    this.resumeHeldStdout();
  }

  /** Reads what the pipe held back; a line that still has no room pauses it again. */
  private resumeHeldStdout(): void {
    if (!this.heldStdoutPaused || this.dead || this.released || this.releasing) return;
    this.heldStdoutPaused = false;
    if (!this.eventSync.inputPaused) this.child.stdout.resume();
    this.acceptStdout("");
  }

  /**
   * A frame accepted before the stop began can find the sequence without room
   * for it once it is pinned. It is never held past the bound and never
   * written: it goes back to the head of the unread input and waits there, so
   * a refusal reads it again in order and a committed stop never reads it.
   */
  private deferFrameUnheld(line: string): boolean {
    const held = this.heldStream;
    if (!this.releasing || !held || !this.heldSequenceFull(held, Buffer.byteLength(line))) return false;
    this.stdoutBuffer = `${line}\n${this.stdoutBuffer}`;
    this.heldStdoutPaused = true;
    this.child.stdout.pause();
    return true;
  }

  private startBackgroundTurn(messageId: string | null, userUuid: string | null): void {
    if (this.manualCompaction || this.unavailable(true)) return;
    // The message the newest completed turn came from owns no new turn and gives
    // no running turn its input identity.
    if (this.completedMessage(messageId)) return;
    if (this.activeTurnId) {
      this.activeUserUuid ??= userUuid;
      return;
    }
    const token = messageId ? `message:${messageId}` : `sequence:${(this.startup?.pending.at(-1)?.seq ?? this.cursor) + 1}`;
    const digest = crypto.createHash("sha256").update(JSON.stringify([this.identity.sessionId, token])).digest("hex");
    this.agentStateTurnStartedAt = Date.now();
    const follower = this.deliveries.find(state => state.entry.id === this.turnQueue[0]);
    // Actual assistant work after an incomplete boundary can start the next
    // written input's turn. Its receipt still requires complete membership.
    this.activeTurnId = follower?.native && this.nativeWriter && sameNativeWriter(follower.native, this.nativeWriter)
      && !follower.nativeNoWrite && !follower.nativeUnverified && !follower.nativeResult && !follower.nativeTerminal && !follower.nativeTurnBoundary
      && (!userUuid || userUuid === follower.native.inputUuid) ? follower.entry.id : `${CLAUDE_BACKGROUND_TURN_PREFIX}${digest}`;

    this.activeUserUuid = userUuid;
    this.agentStateNativePromptId = userUuid ?? follower?.native?.inputUuid ?? null;
    this.emit({ kind: "turn-started", turnId: this.activeTurnId, accountingAt: new Date().toISOString() });
  }

  private acceptResult(message: JsonObject): void {
    // Transcript reconciliation cannot substitute a singular synthetic result
    // for the native batch reducer's full membership and writer evidence.
    if (this.nativeWriter && this.deliveries.some(state => state.native && this.turnQueue.includes(state.entry.id))) return;
    // A result can still arrive while an owned release waits for reap.
    try { if (this.writerFence?.() === false) return; } catch { return; }
    const nativeUuid = stringField(message, "uuid");
    const resultUuid = nativeUuid && nativeUuid.length <= 128 ? nativeUuid : null;
    if (this.historicalResult(message)) {
      this.attributeHistoricalResult(message);
      // A turn opened by a frame this result proves historical is that replay: it ends with it.
      if (this.endReplayedTurn(message)) return;
    }
    if (resultUuid && resultUuid === this.lastResultUuid) return;
    // A result an earlier generation already proved ends the turn it belongs to and speaks for no
    // stream the current child has started: the candidate that stream established stands.
    const liveCandidate = this.historicalResult(message) ? this.assistantCandidate : null;
    // A result an earlier turn's stored proof already names ends that turn, whether
    // or not this child can write native inputs. A resumed CLI replays it while the
    // current child's own turn is running; that turn is not the one it closes, and
    // its restart projection ends the earlier turn exactly once.
    if (resultUuid && this.activeTurnId && this.deliveries.some(state => {
      const proof = state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary;
      return proof?.resultUuid === resultUuid && proof.turnId !== this.activeTurnId;
    })) return;
    // A foreground delivery can already own a turn despite the queue barrier.
    // Its result retains that ownership; compact frames cannot start a turn.
    if (this.manualCompaction && !this.activeTurnId) {
      this.settleCompaction(this.manualCompaction, new StructuredCompactError(CLAUDE_COMPACT_DECLINED_REASON, "refused"));
      this.manualCompaction = null;
      this.assistantCandidate = null;
      return;
    }
    const turnId = this.activeTurnId;
    if (!turnId) {
      this.assistantCandidate = liveCandidate;
      return;
    }
    const userUuid = stringField(message, "user_message_uuid");
    if (userUuid) {
      const deliveredUserUuid = this.deliveries.find(delivery => delivery.entry.id === turnId)?.engineMessageId;
      const expectedUserUuid = deliveredUserUuid ?? this.activeUserUuid;
      if (!this.joinedUserUuids.has(userUuid) && ((expectedUserUuid && userUuid !== expectedUserUuid)
        || this.deliveries.some(delivery => delivery.entry.id !== turnId && delivery.engineMessageId === userUuid))) return;
    }
    const interrupted = this.interruptedTurns.has(turnId);
    const status = interrupted || message.subtype === "interrupted"
      ? "interrupted"
      : message.subtype === "success" && message.is_error !== true ? "completed" : "error";
    this.emit({ kind: "turn-ended", turnId, status, accountingAt: new Date().toISOString(), ...(resultUuid ? { claudeResultUuid: resultUuid } : {}) });
    if (this.ledgerFailed) return;
    this.agentStateDeliveredNativePromptId = this.agentStateNativePromptId;
    this.lastResultUuid = resultUuid;
    this.lastResultTurnId = resultUuid ? turnId : null;
    if (this.turnQueue[0] === turnId) this.turnQueue.shift();
    this.finishResultTurn(turnId);
    if (liveCandidate) this.assistantCandidate = liveCandidate;
  }

  /**
   * A proven result arrives while a background turn runs on the very input it answered: the resumed CLI
   * replayed that turn's answer, and nothing else will end the turn it opened. It closes without claiming
   * the result, which stays with the turn that earned it, and the proven turn's record is untouched.
   */
  private endReplayedTurn(message: JsonObject): boolean {
    const turnId = this.activeTurnId;
    if (!turnId || !this.backgroundTurn(turnId) || !this.activeUserUuid || !this.resultAnswers(message, this.activeUserUuid)) return false;
    this.emit({ kind: "turn-ended", turnId, status: "completed", accountingAt: new Date().toISOString() });
    if (this.ledgerFailed) return true;
    this.finishResultTurn(turnId);
    return true;
  }

  /** The result is one a stored delivery proof or the newest completed turn already names, or answers an input such a proof names. */
  private historicalResult(message: JsonObject): boolean {
    const uuid = stringField(message, "uuid");
    if (uuid && (uuid === this.lastResultUuid || this.deliveries.some(state => (state.nativeResult ?? state.nativeTerminal ?? state.nativeTurnBoundary)?.resultUuid === uuid))) return true;
    return this.resultInputs(message).some(input => this.replaysStoredInput(input));
  }

  private finishResultTurn(turnId: string, promote = true): void {
    this.partialTurns.delete(turnId);
    this.interruptedTurns.delete(turnId);
    this.joinedUserUuids.clear();
    this.assistantCandidate = null;
    this.startupStream = null;
    this.activeUserUuid = null;
    /* Issue #765: a `result` proves the CLI's turn is over, so any control
       request it left unanswered can never be answered — the await behind it
       died with the turn. Claude sends no `control_cancel_request` on this
       path (an interrupt cuts the turn, not the request), which stranded the
       question card as pinned-forever "awaiting input". Retire the leftovers
       the same way an explicit cancellation does. */
    for (const attentionId of this.attentions.keys()) {
      const pending = this.pendingAnswers.get(attentionId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAnswers.delete(attentionId);
        pending.reject(new Error("Claude attention expired with its turn before answer confirmation"));
      }
      this.emit({ kind: "attention-resolved", id: attentionId, resolution: "turn-ended" });
    }
    this.attentions.clear();
    this.activeTurnId = promote ? this.turnQueue[0] ?? null : null;
    this.agentStateTurnStartedAt = this.activeTurnId ? Date.now() : null;
    const successor = this.deliveries.find(delivery => delivery.entry.id === this.activeTurnId);
    this.agentStateNativePromptId = this.activeTurnId ? successor?.native?.inputUuid ?? successor?.engineMessageId ?? null : null;
    if (this.activeTurnId) this.armDeliveryConfirmation(this.activeTurnId);
    if (this.activeTurnId) this.emit({ kind: "turn-started", turnId: this.activeTurnId });
    else this.emit({ kind: "session-status", status: "idle" });
  }

  private write(message: JsonObject): void {
    try { this.child.stdin.write(`${JSON.stringify(message)}\n`); }
    catch (error) {
      const failure = new Error(`Claude stream stdin failed: ${safeError(error)}`);
      this.fail(failure);
      throw failure;
    }
  }

  private async releaseAndReap(): Promise<void> {
    this.releasing = true;
    /* Text no frame has yet attributed is kept, whole and in order, until the
       stop is admitted: a refused release leaves the child writing the rest of
       that stream, and it must still be written live. */
    this.pinHeldStream();
    /* Pending work hears "released" only from `finishRelease`, once the child
       is reaped. A stop that cannot prove the child ended says so instead, so
       no receipt reads "released" beside a process still writing (#2790). */
    if (!await this.startTermination() && this.releaseFence) {
      this.releasing = false;
      this.unpinHeldStream();
      throw new Error("Claude child identity changed before signalling");
    }
    /* A tree that could not be recorded whole was not signalled at all: the
       child still runs, its stream intact, and the release is refused rather
       than leaving a process nothing could name afterwards. */
    if (!this.terminationStarted && !this.reaped) {
      this.releasing = false;
      this.unpinHeldStream();
      throw new Error(CLAUDE_TREE_UNCAPTURED);
    }
    /* The stop is committed: a released host writes none of the unattributed text,
       and the held frames that are not that text are written before it ends.
       Frames already accepted from the pipe are still queued for their reducers and
       belong to the sequence, so its end waits its turn behind them. */
    this.endHeldStreamBehindQueue();
    if (!await this.waitForReap(this.shutdownGraceMs * 2)) {
      if (!this.signalReleaseGroup("SIGKILL") && this.releaseFence) {
        this.releasing = false;
        throw new Error("Claude child identity changed before signalling");
      }
      if (!await this.waitForReap(this.shutdownGraceMs)) {
        /* "close" waits on the stdio pipes, which an escaped descendant can
           hold open long after the leader died — a kill that keeps failing
           with an unreapable child wedges the session's terminal receipt
           forever. The recorded exit evidence is authoritative: when the
           leader is gone, destroy our pipe ends and settle the reap. */
        const leaderExited = nativeProcessId(this.child) === undefined
          || (this.child.exitCode ?? null) !== null
          || (this.child.signalCode ?? null) !== null;
        if (!leaderExited) {
          this.rejectPending(new Error(CLAUDE_RELEASE_UNCONFIRMED));
          throw new Error("Claude child could not be reaped");
        }
        for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
          try { stream?.destroy(); } catch { /* pipe already closed */ }
        }
        this.reaped = true;
        if (this.terminationTimer) {
          clearTimeout(this.terminationTimer);
          this.terminationTimer = null;
        }
        this.resolveReaped();
      }
    }
    await this.joinNativePersistence();
    this.finishRelease();
  }

  /** Settle only the turn whose start was published. Queued inputs retain
      their existing delivery evidence; termination cannot confirm them. */
  private endActiveTurn(): void {
    this.endHeldStream();
    this.assistantCandidate = null;
    this.activeUserUuid = null;
    this.manualCompaction = null;
    const turnId = this.activeTurnId;
    this.activeTurnId = null;
    this.turnQueue.length = 0;
    this.partialTurns.clear();
    this.interruptedTurns.clear();
    if (turnId) this.emit({ kind: "turn-ended", turnId, status: "error" });
  }

  private finishRelease(): void {
    if (this.released) return;
    // A released host writes nothing more, so the held frames go first.
    this.endHeldStream();
    if (this.released) return;
    this.released = true;
    this.releasing = false;
    this.endActiveTurn();
    this.attentions.clear();
    this.rejectPending(new Error("Claude stream host released"));
    this.emit({ kind: "session-status", status: "unhosted" });
    if (this.ledgerFailed) this.notifyStateListeners();
    this.closeSubscribers();
    this.memoryCell?.close();
    const cleanup = this.releaseCleanup;
    this.releaseCleanup = null;
    cleanup?.();
  }

  private async waitForReap(timeoutMs: number): Promise<boolean> {
    if (this.reaped) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.reapedPromise.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private fail(error: Error): void {
    if (this.dead || this.released) return;
    this.recordEnd("host-fault", error.message, null, null);
    // A dead host writes nothing more, so the held frames go before the dead status.
    this.endHeldStream();
    if (this.dead || this.released) return;
    this.dead = true;
    this.endActiveTurn();
    this.attentions.clear();
    this.rejectPending(error);
    this.emit({ kind: "session-status", status: "dead" });
    this.closeSubscribers();
    void this.startTermination();
  }

  private failWithoutLedger(error: Error): void {
    // No frame can be recorded once a ledger failed.
    this.settleHeldStream("drop");
    this.assistantCandidate = null;
    this.activeUserUuid = null;
    this.manualCompaction = null;
    if (this.dead || this.released) {
      console.warn("[structured host] terminal event persistence failed", { reason: safeError(error) });
    }
    if (this.released) {
      this.notifyStateListeners();
      this.closeSubscribers();
      return;
    }
    if (this.dead) {
      this.notifyStateListeners();
      return;
    }
    this.recordEnd("host-fault", error.message, null, null);
    this.ledgerFailed = true;
    this.dead = true;
    this.activeTurnId = null;
    this.attentions.clear();
    this.rejectPending(error);
    this.notifyStateListeners();
    this.closeSubscribers();
    void this.startTermination();
  }

  private releaseFenceHolds(): boolean {
    const expected = this.releaseFence;
    if (!expected) return true;
    const pid = nativeProcessId(this.child);
    return Boolean(pid) && expected.startIdentity !== null
      && pid === expected.pid
      && this.childStartIdentity === expected.startIdentity
      && this.processIdentity(pid!) === expected.startIdentity;
  }

  private signalReleaseGroup(signal: NodeJS.Signals): boolean {
    // The memory cell owns fatal OOM cleanup through its unit or verified tree.
    if (this.memoryCell?.fatalMemoryExit) return true;
    if (!this.releaseFenceHolds()) return false;
    const record = () => recordHostStop(this.exitProcess, signal, this.dead ? "claude-host-fault" : "claude-host-release");
    const protectedSignal = signalAgentDomain(this.child, signal, record);
    if (protectedSignal !== undefined) return protectedSignal;
    const withdraw = record();
    if (!this.releaseFenceHolds()) { withdraw?.(); return false; }
    const signalled = signalDetachedProcessGroup(this.child, signal, this.signalProcess);
    if (!signalled) withdraw?.();
    return signalled;
  }

  /** Hands the child's process tree to the termination listener before the
      first stop effect, and true once nothing more is owed: no listener, a
      tree read whole with nothing in it, or a listener that recorded it. A
      read that names a running pid without its identity, a read that threw,
      and a listener that refused or threw all answer false, and the stop
      sends nothing (#2790). */
  private async captureTerminationTree(): Promise<boolean> {
    const listener = this.terminationCapture;
    const pid = nativeProcessId(this.child);
    if (!listener || this.treeCaptured || !pid) return true;
    let capture: ProcessTreeCapture;
    try { capture = this.captureProcessTree(pid); } catch { return false; }
    if (capture.unresolved.length > 0) return false;
    if (capture.identities.length > 0) {
      let recorded = false;
      try { recorded = await listener(pid, capture.identities) === true; } catch { recorded = false; }
      // Health names the engine PID even when its launcher is a sandbox wrapper.
      if (!recorded || this.terminationCapture !== listener || this.currentState().pid !== pid || !this.releaseFenceHolds()) return false;
      // Admission lets the child run. A new descendant must be captured on a
      // later attempt before any signal can make its parent disappear.
      let current: ProcessTreeCapture;
      try { current = this.captureProcessTree(pid); } catch { return false; }
      const captured = new Set(capture.identities.map(identity => `${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`));
      if (current.unresolved.length > 0 || current.identities.some(identity => !captured.has(`${identity.pid}:${identity.startIdentity}:${identity.bootEpoch ?? ""}`))) return false;
    }
    this.treeCaptured = true;
    return true;
  }

  /** A failed stream cannot be kept, so its stop is asked again until the
      tree is recorded. Meanwhile the child keeps running under its recorded
      identity, which is itself what refuses a successor's claim. */
  private retryTerminationCapture(): void {
    if (this.captureRetryTimer || this.reaped || !this.dead) return;
    this.captureRetryTimer = setTimeout(() => {
      this.captureRetryTimer = null;
      if (this.reaped || this.terminationStarted) return;
      void this.startTermination();
    }, this.terminationCaptureRetryMs);
    this.captureRetryTimer.unref?.();
  }

  private clearCaptureRetry(): void {
    if (!this.captureRetryTimer) return;
    clearTimeout(this.captureRetryTimer);
    this.captureRetryTimer = null;
  }

  private terminationPending: Promise<boolean> | null = null;

  private startTermination(): Promise<boolean> {
    if (this.terminationPending) return this.terminationPending;
    const pending = this.startTerminationAdmitted();
    this.terminationPending = pending;
    const clear = () => { if (this.terminationPending === pending) this.terminationPending = null; };
    void pending.then(clear, clear);
    return pending;
  }

  private async startTerminationAdmitted(): Promise<boolean> {
    if (this.memoryCell?.fatalMemoryExit) {
      if (this.terminationTimer) clearTimeout(this.terminationTimer);
      this.terminationTimer = null;
      for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) stream.destroy();
      this.reaped = true;
      this.resolveReaped();
      this.terminationStarted = true;
      return true;
    }
    if (this.terminationStarted || this.reaped) return true;
    /* Nothing is sent, stdin included, until the tree is on record. */
    if (this.releaseFenceHolds() && !await this.captureTerminationTree()) {
      this.retryTerminationCapture();
      return true;
    }
    if (this.terminationStarted || this.reaped) return true;
    // Capture admission can await a durable registry writer. Recheck the
    // caller's retirement authority after that boundary, immediately before
    // closing stdin or signalling the native process.
    if (this.releaseGuard && await this.releaseGuard()) return false;
    if (!this.releaseFenceHolds()) return false;
    this.clearCaptureRetry();
    let withdrawEof: (() => void) | undefined;
    if (!this.reaped && this.childStartIdentity !== null && this.processIdentity(nativeProcessId(this.child)!) === this.childStartIdentity
      && !procBackend.processExited(nativeProcessId(this.child)!)) withdrawEof = recordHostStop(this.exitProcess, "EOF", "claude-host-release");
    try { this.child.stdin.end(); } catch { withdrawEof?.(); }
    if (!this.signalReleaseGroup("SIGTERM")) return false;
    this.terminationStarted = true;
    this.terminationTimer = setTimeout(() => {
      this.terminationTimer = null;
      if (this.reaped) return;
      this.signalReleaseGroup("SIGKILL");
    }, this.shutdownGraceMs);
    return true;
  }

  private rejectPending(error: Error): void {
    if (this.arrivalTimer) clearTimeout(this.arrivalTimer.handle);
    this.arrivalTimer = null;
    for (const pending of this.pendingDeliveries.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(safeError(error)));
    }
    this.pendingDeliveries.clear();
    for (const pending of this.pendingControls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(safeError(error)));
    }
    this.pendingControls.clear();
    for (const pending of this.pendingAnswers.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(safeError(error)));
    }
    this.pendingAnswers.clear();
    /* A `/compact` that was already typed into the conversation cannot be
       taken back, and a host that goes away mid-compaction proves nothing
       about what became of it — which is exactly the unobserved outcome. */
    this.settlePendingCompactions(
      new StructuredCompactError(CLAUDE_COMPACT_UNOBSERVED_REASON, "unverified"),
    );
  }

  private closeSubscribers(): void {
    for (const subscriber of this.subscribers) {
      subscriber.closed = true;
      subscriber.wake?.();
    }
  }

  private notifyStateListeners(): void {
    this.eventSync.publishState(this.stateListeners, this.currentState());
  }
}

function boundedEndReason(reason: string): string {
  return Array.from(safeError(reason)).slice(0, HOST_END_REASON_MAX_CHARS).join("");
}
