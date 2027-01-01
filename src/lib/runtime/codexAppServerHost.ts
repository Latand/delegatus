import { cleanCodexArgs, openCleanCodexHome, type CleanCodexHome } from "@/lib/agent/cleanCodexHome";
import { hostControlFacts } from "@/lib/agentState/control";
import { meaningfulModelProgress, TurnSilence, TURN_SILENCE_REASON, type CodexSilenceReceipt, type TurnSilenceOptions } from "./turnSilence";
import { clearEngineHostText, createEngineHostLedgerProjection } from "./engineHostEvents";
import { releaseIdleHostEventWindow } from "./idleHostEventWindow";
import { heapAttribution } from "@/lib/heapAttribution";
import { normalizeViewerMcpObservation, type ViewerMcpObservation } from "./engineHost";
import { repositoryPublicationSource } from "@/lib/git/repositoryCommitIdentity";
import { hostExitProcess, observeHostExit, recordHostStop, withHostStopOrigin, type HostStopDiagnostic } from "./hostExit";
import { nativeProcessId, signalDomain, signalAgentDomain, signalBoundaryOff, spawnManagedEngine } from "./agentSignalSandbox";
import { LEARNED_RULES_HEADING } from "@/lib/memory/roleRender";
import { engineMemoryOff } from "@/lib/memory/source";
import { CodexSocketTransport, type CodexTransport, type CodexSocketOwner } from "./codexSocketTransport";
import type { LaunchedWorker } from "@/lib/agent/launchedWorker";
import { codexNativeToolPolicy } from "@/lib/agent/operatorQuestionPolicy";
import { memoryField, memoryKillText } from "./agentMemoryState";
import type { AgentMemoryCell } from "./agentMemory";
import { normalizeNativeQueueObservation } from "./nativeQueueContent";
import { agentCodexPublicationPolicy } from "@/lib/git/agentPublicationIdentity";
import { CodexRealtimeTranscript } from "./codexRealtimeTranscript";
import type { NativeQueueInput } from "./nativeCodexQueue";
import { StructuredAnswerError, StructuredSendRefusedError } from "./engineHost";
import type { DeliveryTimingMark, DeliveryTimingObserver, FirstDispatchEvidence } from "./engineHost";
import { basename, join } from "node:path";
import { statePath } from "@/lib/configDir";
import os from "node:os";
import { videoAttachmentRoots, videoDigestRoot } from "./videoAttachmentIntake";
import { digestVideo, MAX_VIDEO_FRAMES, probeVideo, videoDigestText, videoPathsInText, videoToolInstruction, videoToolPath } from "@/lib/videoInput";
import { isNonblockingCodexQuestion } from "./codexAttention";
import { CodexPinnedProtocol, installedCodexVersion, resolveCodexProtocol, type CodexSchemaGenerator } from "@/lib/accounts/codexPinnedProtocol";
import { parseAppServerMessage } from "@/lib/accounts/codexAppServerProtocol";
import { decodeCodexServerRequest, encodeCodexServerResponse, resolveCodexAttentionResponse } from "./codexServerRequests";
import { bindGateCheckRoot, gateCheckTool, GATE_CHECK_ROOT_IDENTITY_ENV, prepareGateCheckTool, runGateCheckTool, socketGateCheckRoot, type GateCheckRoot } from "./gateCheckTool";
import { GATE_CHECK_LAUNCH_ROOT_ENV, GATE_CHECK_ROOT_ENV } from "./gateCheckRecord";
import { gateCheckResultForRequest, type GateCheckResult } from "./gateCheckResult";
import { codexAnswerMatchesDispatch, codexRequestDigest, codexRequestIdentity, sameCodexRequest, type CodexRequestReceipt } from "./codexRequestReceipt";
import { normalizeCodexProtocolReceipt } from "./codexProtocolReceipt";
import { assertCatalogOffersTier, codexTurnProfile } from "./codexTurnProfile";
import { StringDecoder } from "node:string_decoder";
import { NativeCodexQueue, NativeQueueNotSubmittedError, NativeQueueProtocolRefusal } from "./nativeCodexQueue";
import { readCodexDeliveryHistory, findCodexHistoryDelivery, type CodexDeliveryHistoryResult } from "./codexHistoryReader";
import type { NativeQueueHost } from "./nativeQueueExecutor";
import type { NativeQueueRecord } from "./nativeQueueContracts";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { createHash, randomUUID, type Hash } from "node:crypto";
import fs from "node:fs";
import { recordedOwnerHeld } from "@/lib/recordedChecks/store";
import { currentRecordedHostFenceExit, outsideRecordedHostFence, withRecordedHostFence } from "@/lib/recordedChecks/hostFence";

import type { ProcessIdentity } from "@/lib/agent/registry";
import { procBackend } from "@/lib/proc";
import { signalDetachedProcessGroup, signalProcessGroup, type ProcessSignal } from "@/lib/processGroup";
import { STRUCTURED_HOST_STAMP_ENV, structuredHostStamp } from "@/lib/scanner/process";
import { viewerMcpTransportForLaunch } from "@/lib/agent/spawnPolicy";
import { MCP_INITIALIZE_DEADLINE_ENV } from "@/lib/mcp/initializeDeadline";
import { headlessCodexThreadConfig } from "@/lib/codexHeadlessConfig";
import { codexAppServerFeatureArgs, codexApprovalReviewer, codexReviewerArgs, codexSubagentConfig, codexVideoAppArgs, codexVideoAppModel, codexVideoAppThreadConfig, readCodexFeatures } from "@/lib/agent/codexSpawnPolicy";
import { codexProcessCleanupArgs, codexProcessCleanupConfig } from "@/lib/agent/processCleanupPolicy";
import { nativeCodexActivityMethod } from "./codexSubagentDetection";
import { codexMemoryHookArgs, codexMemoryHookConfig, installCodexMemoryHook } from "@/lib/memory/hook";
import { grantedPluginServerNames, grantedPlugins } from "@/lib/agent/pluginAllowlist";
import { hardenedRedact } from "@/lib/view/compactText";
import { decodeCodexStructuredUserText as decodeStructuredUserWire } from "./codexStructuredUserText";
import { decodeCodexStructuredUserText, encodeCodexStructuredUserText } from "./codexStructuredUserText.server";
import { readStructuredUserMetadata } from "@/lib/selection/structuredUserMetadata";
import { codexRolloutUserFromRecord, codexUserMessageText } from "./transcriptUserRecords";
import { deliveryDedupToken, nativeQueueDeliveryKey } from "./deliveryDedup";
import { CodexReplayFrameReducer, ReplayFrameOverflowError, sanitizeCodexImageFrame, shrinkReducedReplayFrame, type ImageSink, type ReplayFrameBudgets } from "./codexImageFrames";
import { MAX_STRUCTURED_IMAGE_ENCODED_BYTES, runtimeImageStore } from "./runtimeImageStore";
import { STRUCTURED_IMAGE_CAPABILITY, type StructuredImageRef } from "./structuredContent";
import { LIVE_CONTEXT_PLACEMENT_UNAVAILABLE } from "./injectionReasons";
import { NATIVE_INJECT_CAPABILITY, NATIVE_QUEUE_CAPABILITY, NATIVE_TURN_PROFILE_CAPABILITY } from "./codexCapabilityFlags";
import { withAgentConfigSandbox } from "./agentConfigSandbox";
import { assertViewerMcpTools } from "./viewerMcpLaunch";
import { resolveTelegramLaunchGrant, TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE, type TelegramGrantCheck, type TelegramLaunchGrant } from "./telegramConnectorEnv";
import {
  normalizeVoiceDeliveries,
  streamingVoiceDelivery,
  terminalVoiceResponse,
  utf8ChunkAt,
  type RuntimeVoiceDelivery,
  type RuntimeVoiceResponse,
} from "./voiceDelivery";
import {
  takeVoiceStreamChunk,
  VOICE_STREAM_BUFFER_LIMIT_BYTES,
  VOICE_STREAM_FLUSH_DELAY_MS,
  VOICE_STREAM_MAX_PENDING,
  type VoiceStreamFlushMode,
} from "./voiceStreamChunks";

import type {
  DeliveryReceipt,
  EngineHost,
  HostState,
  QueueEntry,
  RuntimeCompactOutcome,
  RuntimeCompactRequest,
  RuntimeEvent,
  RuntimeInjectOutcome,
  RuntimeInjectRequest,
  RuntimeTierCut,
  RuntimeTierOutcome,
  RuntimeTierRequest,
  TierCapableHost,
} from "./engineHost";
import {
  normalizeQueueEntry,
  type SessionMaterializationEvidence,
  StructuredCompactError,
  StructuredHostAdoptionCleanupError,
  StructuredInjectError,
} from "./engineHost";
import {
  attachRuntimeEvents,
  boundMap,
  HostEventSync,
  HostEventWindow,
  refillBeforeSend,
  type RuntimeEventSubscriber,
} from "./hostEventWindow";
import {
  FileRuntimeEventStore,
  nextRuntimeEventSequence,
  reconcileRuntimeEventCursor,
  type RuntimeEventCursorRecoveryReporter,
  type RuntimeEventStore,
} from "./eventStore";
import {
  voiceSessionPersona,
  type VoicePersonaVariant,
  type VoiceSessionPersona,
} from "./voicePersona";

const OWNER_HANDOFF_DISABLED_FEATURES = {
  shell_tool: false, shell_snapshot: false, unified_exec: false, unified_exec_tty: false,
  experimental_use_unified_exec_tool: false, image_generation: false, computer_use: false,
};

type JsonObject = Record<string, unknown>;
type PendingRpc = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
type Subscriber = RuntimeEventSubscriber;
type TurnBoundary = Extract<RuntimeEvent, { kind: "turn-started" | "turn-ended" }>;
type PendingAnswer = {
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
/** Why the last realtime call ended, in the backend's own words (#664). */
export type CodexRealtimeFailure = {
  message: string;
  at: string;
  realtimeSessionId: string | null;
};
type PendingRealtimeStart = {
  resolve(result: CodexRealtimeWebRtcAnswer): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
  started: boolean;
  realtimeSessionId: string | null;
  sdp: string | null;
  persona: VoiceSessionPersonaReceipt;
};
type PendingCompaction = {
  promise: Promise<RuntimeCompactOutcome>;
  resolve(outcome: RuntimeCompactOutcome): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

type PendingDelivery = {
  text: string;
  contentDigest: string;
  receipt: DeliveryReceipt;
  promise: Promise<DeliveryReceipt>;
  resolve(receipt: DeliveryReceipt): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
type PendingAttention = {
  rpcId: string | number;
  method: string;
  origin: "current" | "restored";
  isBlocking?: boolean;
  answer?: PendingAnswer;
  // The waiter can expire independently of the transport write.
  sent?: boolean;
  params: JsonObject;
  receipt?: CodexRequestReceipt;
};
type ThreadStatus = {
  type: "active" | "idle" | "notLoaded" | "systemError";
  activeFlags: string[];
};
type RealtimeDeliveryState = {
  digest: string;
  responseIndex: number;
  offset: number;
  acknowledged: boolean;
};
type VoiceStreamState = {
  turnId: string;
  segmentIndex: number;
  nextChunkIndex: number;
  buffer: string;
  observedChars: number;
  emittedChars: number;
  observedHash: Hash;
  emittedHash: Hash;
  fallbackToTerminal: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};
type RealtimeInitialItem = {
  role: "user" | "assistant";
  text: string;
};
type RealtimeContextCandidate = RealtimeInitialItem & {
  turnId: string | null;
  source: "durable-delta" | "durable-item";
};
type RealtimeContextSelection = {
  items: RealtimeInitialItem[];
  diagnosticItems: Array<{
    role: RealtimeInitialItem["role"];
    source: RealtimeContextCandidate["source"];
    bytes: number;
  }>;
  truncated: boolean;
};
type UnsequencedEvent = RuntimeEvent extends infer Event
  ? Event extends RuntimeEvent ? Omit<Event, "seq"> : never
  : never;

export interface CodexAppServerHostOptions {
  turnSilence?: TurnSilenceOptions;
  /** Synchronous launch authority, retained through adoption preparation and RPCs. */
  assertCurrent?: () => void;
  /** Exact surviving owner admitted under the registry writer claim. */
  socketOwner?: CodexSocketOwner;
  /** Test seam; production uses the reviewed native socket on current Codex. */
  persistentCallbacks?: boolean;
  serviceTier?: string;
  cwd: string;
  codexHome?: string;
  binary?: string;
  /** Executable used for switch admission; fixture launchers pin a private CLI path here. */
  launchBinary?: string;
  /** Dependency injection for protocol compatibility rehearsals. Production
      identifies the selected executable with --version before spawning. */
  readProtocolVersion?: typeof installedCodexVersion;
  /** Schema generation for an unpinned executable's additive admission. */
  generateProtocolSchemas?: CodexSchemaGenerator;
  model?: string;
  effort?: string;
  allowSubagents?: boolean;
  /** Seats ask operator decisions through Delegatus forms. Workers keep the question tools. */
  operatorDecisionForms?: boolean;
  /** Set when an agent or a pipeline launched this conversation: its native
      message to the user would reach nobody, so the call is refused. */
  launchedWorker?: LaunchedWorker | null;
  /** No automatic memory: no shared-memory hook and Codex's memories feature off. */
  cleanMemory?: boolean;
  startContext?: import("@/lib/agent/startContext").StartContext;
  omitSkillsInstructions?: boolean;
  /** The verified owner guest worker can only relay to its project seat. */
  ownerRelayHandoffOnly?: boolean;
  /** Effective native-memory decision shared with the delivery ledger. */
  nativeMemoryEnabled?: boolean;
  developerInstructions?: string;
  /** Standing orders and launch guidance only, excluding learned rules. */
  launchGuidance?: string;
  orderGuard?: { current(): boolean; withoutOrders?: string };
  /** Launch observations must reach the report even when memory is disabled. */
  runtimeInstructions?: string;
  /** Enforce returned cwd identity for the cleaner's disposable workspace. */
  cleanerDiskWorkspace?: boolean;
  mcpServers?: string[];
  validateTelegramGrant?: TelegramGrantCheck;
  /** Codex plugins granted to this session (issue #687). Empty or absent
      denies the plugin subsystem, which is the default for every session. */
  plugins?: readonly string[];
  fileAuthCredentials?: boolean;
  sandbox?: string;
  permissionProfile?: string;
  permissionProfileConfig?: string;
  forwardGitHubConfig?: boolean;
  releaseCleanup?: () => void;
  approvalPolicy?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  realtimeStartTimeoutMs?: number;
  deliveryConfirmationTimeoutMs?: number;
  /** How long an injection waits for its item to surface in canonical history
      before reporting the insertion unobserved (#1560). */
  injectObservationTimeoutMs?: number;
  compactEvidenceTimeoutMs?: number;
  shutdownGraceMs?: number;
  initialEventCursor?: number;
  onEventCursorRecovery?: RuntimeEventCursorRecoveryReporter;
  memoryCell?: AgentMemoryCell | null;
  spawnProcess?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  eventStore?: RuntimeEventStore;
  signalProcess?: ProcessSignal;
  processIdentity?: (pid: number) => string | null;
  pidAlive?: (pid: number) => boolean;
  resolveImagePath?: (ref: StructuredImageRef) => string;
}

type ChildProcessOwnership = "owned" | "gone" | "recycled" | "unknown";
type TerminationSignalResult = "attempted" | "unsafe";

export interface CodexThreadIdentity {
  threadId: string;
  path: string | null;
}

/**
 * Which persona the live call is running on (#1629).
 *
 * The persona is a parameter of `thread/realtime/start` now, so it either went
 * out with the start or the start did not happen — there is no separate write to
 * succeed or fail, and so no separate receipt to reject. What remains worth
 * reporting is WHICH one, which the voice panel shows and the regression tests
 * assert against.
 */
export interface VoiceSessionPersonaReceipt {
  variant: VoicePersonaVariant;
  personaId: string;
}

export interface CodexRealtimeWebRtcAnswer {
  sdp: string;
  realtimeSessionId: string | null;
  persona: VoiceSessionPersonaReceipt;
}

const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "LLV_SPAWN_CAPABILITY",
  "LLV_EVIDENCE_DIR",
  "LLV_GATE_CPU_PRIORITY_SOURCE",
  /* The re-hosted Viewer MCP launcher resolves the current release and the
     runtime host's stable listener from these non-secret inputs. */
  "LLV_STATE_DIR",
  "LLV_VIEWER_DEPLOY_TARGET",
  "LLV_VIEWER_PORT",
] as const;
/**
 * Desktop-session variables forwarded ONLY to a host that holds a plugin grant
 * (issue #687). The bundled `computer-use` backend reads each of these to find
 * the operator's live session; without them it can only guess from defaults,
 * which breaks outside a single-session GNOME/Wayland layout. Kept minimal and
 * enumerated — no blanket environment passthrough:
 *
 *  - `DISPLAY`/`XAUTHORITY`: X11 (and Xwayland) server address plus the auth
 *    cookie that connection needs — used by the AT-SPI and `xprop` paths.
 *  - `WAYLAND_DISPLAY`: compositor socket name, for the Wayland window
 *    backends when it is not the default `wayland-0`.
 *  - `XDG_SESSION_TYPE`, `XDG_CURRENT_DESKTOP`, `DESKTOP_SESSION`: which
 *    backend the plugin selects (GNOME Shell introspection, KWin, COSMIC …).
 *
 * `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` are equally required and
 * already forwarded to every host above. Deliberately excluded: `YDOTOOL_SOCKET`
 * and every other input-backend variable — this grant is for reading the
 * desktop, and input stays behind the desktop permission path.
 */
const DESKTOP_ENV_ALLOWLIST = [
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_DISPLAY",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
  "DESKTOP_SESSION",
] as const;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_DELIVERY_CONFIRMATION_TIMEOUT_MS = 5 * 60_000;
/** How long a compaction may run before its outcome counts as unverified.
    Compaction is a model call over the whole thread, so the budget is generous;
    past it the operation terminalizes visibly rather than hanging (#862). */
const DEFAULT_COMPACT_EVIDENCE_TIMEOUT_MS = 5 * 60_000;
const ACTIVE_THREAD_READ_TIMEOUT_MULTIPLIER = 3;
/** How often the canonical transcript is re-read while waiting for an injected
    item to surface (#1560). The scan is cached on size and mtime, so a poll
    over an unchanged rollout costs a stat. */
const INJECT_OBSERVATION_POLL_MS = 150;
const INJECT_OBSERVATION_POLL_CEILING_MS = 2_000;
export { NATIVE_INJECT_CAPABILITY };
/**
 * How long an injection waits to SEE its item in the transcript.
 *
 * The same window an ordinary send's confirmation gets, and for the same
 * reason. The active path's item is written when the turn reaches its next
 * model request, so a turn sitting in one long tool call would blow a short
 * window and settle `uncertain` — terminally, since that status is absorbing —
 * for an insertion that lands and is consumed perfectly well a minute later.
 * The wait almost never runs to this length: the idle flush is immediate, and
 * an active injection stops as soon as its turn ends.
 */
export const DEFAULT_INJECT_OBSERVATION_TIMEOUT_MS = DEFAULT_DELIVERY_CONFIRMATION_TIMEOUT_MS;
/** Exported beside it so a test can hold the two to the same value: the
    equality IS the decision, and it is not observable from behaviour without a
    multi-minute test. */
export const CODEX_DELIVERY_CONFIRMATION_TIMEOUT_MS = DEFAULT_DELIVERY_CONFIRMATION_TIMEOUT_MS;

/**
 * Whether a failed injection request PROVED that nothing was written.
 *
 * Only one thing proves it: a JSON-RPC error the server articulated. The
 * transport decodes those into `NativeQueueProtocolRefusal`, which carries the
 * engine's own numeric code, and every other failure — a timeout, a closed
 * socket, a child that exited, a writer fence, anything whose wording nobody
 * has enumerated — arrives as a plain `Error` and means the request may have
 * been applied with the answer lost.
 *
 * This is deliberately NOT a keyword list over error messages. Such a list
 * decides the default for everything it fails to anticipate, and here the
 * default it would pick is the dangerous one: `refused` tells the operator
 * nothing was written, which is a claim no unrecognised failure supports.
 * Defaulting the other way costs one operation reported as unverified.
 */
function injectionRefusalIsProven(error: unknown): boolean {
  return error instanceof NativeQueueProtocolRefusal;
}
const LATE_THREAD_READ_RESPONSE_TTL_MULTIPLIER = 3;
const MIN_LATE_THREAD_READ_RESPONSE_TTL_MS = 1_000;
const MAX_LATE_THREAD_READ_RESPONSES = 32;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
const REALTIME_START_TIMEOUT_MS = 90_000;
/* First speech waits for the persona's durable insertion outcome. Keep that
   gate bounded when an app-server accepts the method and then stalls. */
/* Releasing the host must not block on a wedged app-server, but the hangup is
   worth a moment: skipping it strands the account's realtime slot. */
const REALTIME_HANGUP_TIMEOUT_MS = 2_000;
/**
 * The live model to ask for by name (#664). Sending none let the backend pick
 * `gpt-live-1-boulder-alpha`, and every such call was cut at 9.0–9.4 seconds
 * with `rate_limit_error / "You have reached your usage limit."` — including on
 * an account sitting at 5% of its window. Codex Desktop names
 * `gpt-live-1-codex` explicitly and holds a call on that same account for as
 * long as the operator talks, so the alpha default is the difference.
 */
const REALTIME_LIVE_MODEL = "gpt-live-1-codex";
const MAX_REALTIME_SDP_BYTES = 512 * 1024;
const MAX_REALTIME_SPEECH_BYTES = 8 * 1024;
const MAX_REALTIME_CONTEXT_ITEMS = 12;
const MAX_REALTIME_CONTEXT_ITEM_BYTES = 8 * 1024;
const MAX_REALTIME_CONTEXT_BYTES = 24 * 1024;
const MAX_REPLAY_ENVELOPE_BYTES = 256 * 1024;
const MAX_LINE_BYTES = MAX_STRUCTURED_IMAGE_ENCODED_BYTES + MAX_REPLAY_ENVELOPE_BYTES;
// A supported image envelope must fit alongside the bounded surrounding
// history. Per-item pages keep each native response within MAX_LINE_BYTES.
const DELIVERY_HISTORY_BYTES = MAX_STRUCTURED_IMAGE_ENCODED_BYTES + 16 * 1024 * 1024;
// Single-item frames retain the nominal item coverage of 128 pages of 32
// items. The byte budget and existing caller deadline still bound the read.
const DELIVERY_HISTORY_PAGES = 128 * 32;
// Recent durable engine items can prove consumption while history RPCs are
// unavailable. Older items still use the bounded canonical-history reader.
const NATIVE_QUEUE_EVENT_PROOF_LIMIT = 128;
/**
 * A `thread/resume` (or `thread/read`) response replays the whole thread
 * history as one JSONL frame, and history the operator legally accumulated can
 * dwarf `MAX_LINE_BYTES` (issue #794: a production resume envelope reached
 * ~55 MB, dominated by replayed MCP tool-result text). Only the response the
 * host is itself awaiting for one of these methods may pass the frame guard,
 * and it is admitted through `CodexReplayFrameReducer`, which bounds every
 * string token while it streams. Every other oversized frame stays fail-closed.
 */
const REPLAY_ENVELOPE_METHODS = new Set(["thread/resume", "thread/read"]);
const REPLAY_REDUCTION_THRESHOLD_BYTES = MAX_REPLAY_ENVELOPE_BYTES;
const REPLAY_STRING_UNITS = 16 * 1024;
const MAX_REPLAY_RAW_UNITS = 512 * 1024 * 1024;
/* The streaming pass bounds memory, not the final frame: a history-heavy
   envelope can exceed MAX_LINE_BYTES on structure alone even with every
   string capped, and unit counts undercount UTF-8 bytes for non-ASCII text.
   `shrinkReducedReplayFrame` brings the finished frame under MAX_LINE_BYTES
   with progressively smaller string caps instead of failing the resume. */
const REPLAY_STREAM_OUTPUT_UNITS = 64 * 1024 * 1024;
const MAX_TRACKED_REPLAY_ENVELOPE_REQUESTS = 64;
/* Codex serializes responses as `{"id":N,"result":…}` (the test fake keeps the
   `jsonrpc` member first); anything else fails closed like before. */
const REPLAY_RESPONSE_PREFIX = /^\{(?:"jsonrpc":"2\.0",)?"id":(\d+),"result":/;
const REPLAY_FRAME_BUDGETS: ReplayFrameBudgets = {
  maxStringUnits: REPLAY_STRING_UNITS,
  /* Keep a full admissible image encoding intact (plus data-URL prefix room)
     so replayed inline images still collapse into bounded references. */
  maxImageStringUnits: MAX_STRUCTURED_IMAGE_ENCODED_BYTES + 64,
  maxOutputUnits: REPLAY_STREAM_OUTPUT_UNITS,
  maxRawUnits: MAX_REPLAY_RAW_UNITS,
};
const MAX_STDERR_TAIL_BYTES = 16 * 1024;
const MAX_PRE_RESTORE_FRAMES = 256;
/** How many finished turns a host remembers for the voice ledger's retirement
    check. Beyond this the oldest answers `unknown`, which retires nothing. */
const MAX_TERMINATED_TURN_MEMORY = 512;
/* Turn boundaries outlive the event window: tier cuts and delivery evidence
   ask whether a recent turn ended, and how. */
const TURN_BOUNDARY_MEMORY = 512;
/* Confirmed deliveries answer a resend of a recent message without a history
   read; an older one falls back to the rollout and the thread itself. */
const CONFIRMED_DELIVERY_MEMORY = 512;
/* Settled callback receipts keep a late replay of a resolved request from
   reopening it; open ones are never dropped. */
const SETTLED_CALLBACK_RECEIPT_MEMORY = 1024;
const ACKNOWLEDGED_REALTIME_DELIVERY_MEMORY = 256;

/** The app-server notifications that carry the canonical realtime transcript. */
const CANONICAL_REALTIME_TRANSCRIPT_METHODS: ReadonlySet<string> = new Set([
  "thread/realtime/transcript/delta",
  "thread/realtime/transcript/done",
  "thread/realtime/item/transcript/delta",
  "thread/realtime/item/started",
  "thread/realtime/item/completed",
]);
const MAX_PRE_RESTORE_BYTES = 4 * 1024 * 1024;
const MUTATING_RPC_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "thread/realtime/start",
  "thread/realtime/stop",
  "thread/inject_items",
  "thread/compact/start",
  "thread/settings/update",
]);
/** Items whose run a tier cut waits for: a tier only affects inference, so a
    running command, patch or tool call is never killed for one. */
const TIER_CUT_TOOL_ITEMS: ReadonlySet<string> = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall", "webSearch"]);

function record(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringField(value: unknown, key: string): string | null {
  const object = record(value);
  return object && typeof object[key] === "string" ? object[key] as string : null;
}

function redactCodexHostDiagnosticText(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value);
  return hardenedRedact(message)
    .replace(/(["']?(?:cookie|set-cookie)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, "$1[redacted]");
}

export function redactCodexHostDiagnostic(value: unknown): string {
  return redactCodexHostDiagnosticText(value).slice(0, 500);
}

const safeError = redactCodexHostDiagnostic;

function stderrExitDiagnostic(value: string): string {
  return redactCodexHostDiagnosticText(value)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(-4)
    .reverse()
    .map((line) => line.slice(-240))
    .join(" | ")
    .slice(0, 430);
}

function subscriptionEnv(
  source: NodeJS.ProcessEnv,
  codexHome?: string,
  desktopSession = false,
  forwardGitHubConfig = false,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: source.NODE_ENV };
  const names = desktopSession ? [...CHILD_ENV_ALLOWLIST, ...DESKTOP_ENV_ALLOWLIST] : CHILD_ENV_ALLOWLIST;
  for (const name of names) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  if (forwardGitHubConfig && source.GH_CONFIG_DIR !== undefined) env.GH_CONFIG_DIR = source.GH_CONFIG_DIR;
  if (codexHome) env.CODEX_HOME = codexHome;
  /* The commands this agent runs resolve their own config and state root, not
     the operator's (#1905). The account home above and the Viewer MCP server's
     own environment are what keep pointing at the real installation. */
  withAgentConfigSandbox(env, source, codexHome);
  /* Provenance the resources rail can verify later: `codex app-server` is a
     public command line, so only this stamp says the process is a host of
     ours rather than someone else's client (#1199). */
  env[STRUCTURED_HOST_STAMP_ENV] = structuredHostStamp();
  return env;
}

function threadFromResult(value: unknown, method: string): CodexThreadIdentity {
  const outer = record(value);
  const thread = record(outer?.thread) ?? outer;
  const threadId = stringField(thread, "id");
  if (!threadId) throw new Error(`${method} returned no thread id`);
  return { threadId, path: stringField(thread, "path") };
}

function turnIdFromResult(value: unknown, method: string): string {
  const outer = record(value);
  const turn = record(outer?.turn);
  const turnId = stringField(turn, "id") ?? stringField(outer, "turnId");
  if (!turnId) throw new Error(`${method} returned no turn id`);
  return turnId;
}

function turnIdFromParams(params: JsonObject): string | null {
  return stringField(params.turn, "id") ?? stringField(params, "turnId");
}

function terminalStatus(value: unknown): "completed" | "interrupted" | "error" {
  return value === "completed" ? "completed" : value === "interrupted" ? "interrupted" : "error";
}

/** The catalog entry's `inputModalities` for this model (`text`, `image`, `audio`). */
function modelInputModalities(value: unknown, requestedModel: string | undefined): string[] {
  const models = record(value)?.data;
  if (!Array.isArray(models)) return [];
  const candidates = models.map(record).filter((model): model is JsonObject => model !== null);
  const selected = requestedModel
    ? candidates.find((model) => stringField(model, "id") === requestedModel || stringField(model, "model") === requestedModel)
    : candidates.find((model) => model.isDefault === true);
  return Array.isArray(selected?.inputModalities) ? selected.inputModalities.filter((item): item is string => typeof item === "string") : [];
}

const CODEX_VIDEO_VIEW_TOOL = "video_understanding.video_view";
const VIDEO_DELIVERY_BUDGET_MS = 90_000;
const MAX_VIDEOS_PER_MESSAGE = 4;

function modelSupportsImageInput(value: unknown, requestedModel: string | undefined): boolean {
  const models = record(value)?.data;
  if (!Array.isArray(models)) return false;
  const candidates = models.map(record).filter((model): model is JsonObject => model !== null);
  const selected = requestedModel
    ? candidates.find((model) => stringField(model, "id") === requestedModel || stringField(model, "model") === requestedModel)
    : candidates.find((model) => model.isDefault === true);
  return Array.isArray(selected?.inputModalities) && selected.inputModalities.includes("image");
}

function resumedTurns(value: unknown): JsonObject[] {
  const outer = record(value);
  const thread = record(outer?.thread) ?? outer;
  if (Array.isArray(thread?.turns)) return thread.turns.map(record).filter((turn): turn is JsonObject => turn !== null);
  const page = record(thread?.initialTurnsPage);
  return Array.isArray(page?.data) ? page.data.map(record).filter((turn): turn is JsonObject => turn !== null) : [];
}

/** Codex 0.151+ deprecates `ThreadReadParams.includeTurns`: a paginated thread
    refuses full-history hydration with "list_turns is not supported yet" and
    expects `thread/turns/list` paging instead (#1332). */
function hydrationUnsupported(reason: string): boolean {
  return reason.startsWith("Codex app-server request failed:") && /not supported/i.test(reason);
}

/* The rollout is bounded before parsing so a very long thread cannot pull its
   whole history into memory; the fallback consumers only need the window near
   one end, and a partial leading line after the cut is skipped by JSON.parse. */
const ROLLOUT_FALLBACK_READ_BYTES = 16 * 1024 * 1024;

const ROLLOUT_TERMINAL_TURN_STATUS: Record<string, string> = {
  turn_completed: "completed",
  turn_complete: "completed",
  turn_aborted: "interrupted",
  turn_failed: "failed",
};

/** Turns reconstructed from the canonical rollout JSONL on disk. Codex 0.151
    refuses full-history hydration on some threads and stubs the pagination
    API it recommends instead ("list_turns is not supported yet"), so the
    session store file is the one version-independent source of persisted
    turns (#1332). Items are normalized to the wire shape the replay and
    confirmation consumers expect (`clientId`, `userMessage`). */
/* The fallback runs inside delivery-confirmation and materialization POLL
   loops, so an uncached implementation re-reads and re-parses megabytes per
   tick across every active lane — enough to storm the viewer process
   (observed 2026-08-31: 380% CPU, data routes timing out). One entry per
   rollout, invalidated by size+mtime, bounds that to one parse per change. */
const ROLLOUT_TURNS_CACHE_LIMIT = 32;
const ROLLOUT_DELIVERY_SCAN_CHUNK_BYTES = 1024 * 1024;
const STRUCTURED_USER_MARKER_FRAGMENT = Buffer.from("llv:structured-user");

/* One definition, shared with the read-side join that resolves this token
   back to the submission it belongs to (`submissionIdentity.ts`). Two copies
   of the same hash is a join that silently stops matching. */
const codexDeliveryDedup = deliveryDedupToken;
type RolloutStructuredUserDelivery =
  | { payloadKind: "text" | "content"; payloadDigest: string }
  /* A compact marker keeps its image digest in the metadata record, which is
     read only when a queue entry is compared against it. */
  | { payloadKind: "reference"; payloadDigest: string; metadataRef: string }
  | { payloadKind: "conflict"; payloadDigest: null };

interface RolloutTurnsCacheEntry {
  size: number;
  mtimeMs: number;
  fileIdentity: string | null;
  turns: JsonObject[];
  structuredUserDeliveries: Map<string, RolloutStructuredUserDelivery>;
  readState: "readable" | "absent" | "unavailable";
}

interface RolloutDeliveryIndexEntry {
  size: number;
  mtimeMs: number;
  fileIdentity: string | null;
  /** Start of the only incomplete JSONL record, or EOF after a newline. */
  scanOffset: number;
  deliveries: Map<string, RolloutStructuredUserDelivery>;
  readState: "readable" | "absent" | "unavailable";
}

const rolloutTurnsCache = new Map<string, RolloutTurnsCacheEntry>();
const rolloutDeliveryIndexCache = new Map<string, RolloutDeliveryIndexEntry>();
const rolloutDeliveryIndexRuns = new Map<string, Promise<RolloutDeliveryIndexEntry>>();

function rememberRolloutStructuredUser(
  deliveries: Map<string, RolloutStructuredUserDelivery>,
  wireText: string,
): void {
  const decoded = decodeStructuredUserWire(wireText);
  if (!decoded.deliveryDedup) return;
  const current = deliveries.get(decoded.deliveryDedup);
  const textDigest = () => createHash("sha256").update(decoded.text).digest("hex");
  const observed: RolloutStructuredUserDelivery = decoded.metadataRef
    ? { payloadKind: "reference", payloadDigest: textDigest(), metadataRef: decoded.metadataRef }
    : decoded.contentDigest
      ? { payloadKind: "content", payloadDigest: decoded.contentDigest }
      : { payloadKind: "text", payloadDigest: textDigest() };
  if (!current) {
    deliveries.set(decoded.deliveryDedup, observed);
    return;
  }
  if (current.payloadKind !== observed.payloadKind || current.payloadDigest !== observed.payloadDigest
    || (current.payloadKind === "reference" && observed.payloadKind === "reference" && current.metadataRef !== observed.metadataRef)) {
    deliveries.set(decoded.deliveryDedup, { payloadKind: "conflict", payloadDigest: null });
  }
}

function rememberRolloutStructuredUsersFromRecord(
  deliveries: Map<string, RolloutStructuredUserDelivery>,
  value: unknown,
): void {
  const user = codexRolloutUserFromRecord(value);
  if (user) rememberRolloutStructuredUser(deliveries, user.text);
}

function rememberRolloutStructuredUsersFromLine(
  deliveries: Map<string, RolloutStructuredUserDelivery>,
  line: Buffer,
): void {
  /* Most rollout records carry no structured user marker. Checking the bytes
     first keeps a large tool/result record out of JSON.parse and out of a
     second string allocation while the recipient index walks old history. */
  if (line.indexOf(STRUCTURED_USER_MARKER_FRAGMENT) < 0) return;
  try {
    rememberRolloutStructuredUsersFromRecord(deliveries, JSON.parse(line.toString("utf8")));
  } catch (error) {
    /* The candidate line may be the record that already owns this operation.
       Unreadable evidence cannot authorize another recipient write. */
    throw new Error("Codex recipient transcript contains a malformed structured-user record", { cause: error });
  }
}

async function scanRolloutStructuredUserDeliveries(
  pathname: string,
  size: number,
  fileIdentity: string,
  previous: RolloutDeliveryIndexEntry | undefined,
): Promise<{ deliveries: Map<string, RolloutStructuredUserDelivery>; offset: number }> {
  const extendsPrevious = previous?.readState === "readable"
    && previous.fileIdentity === fileIdentity
    && size > previous.size
    && previous.scanOffset <= previous.size;
  const start = extendsPrevious ? previous.scanOffset : 0;
  const deliveries = extendsPrevious
    ? new Map(previous.deliveries)
    : new Map<string, RolloutStructuredUserDelivery>();
  const descriptor = await fs.promises.open(pathname, "r");
  let position = start;
  let completedOffset = start;
  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let markerTail = Buffer.alloc(0);
  let lineContainsMarker = false;
  let skippingOversizedLine = false;
  const observeMarker = (chunk: Buffer) => {
    if (lineContainsMarker || chunk.length === 0) return;
    const probe = markerTail.length > 0 ? Buffer.concat([markerTail, chunk]) : chunk;
    lineContainsMarker = probe.indexOf(STRUCTURED_USER_MARKER_FRAGMENT) >= 0;
    const tailBytes = Math.min(STRUCTURED_USER_MARKER_FRAGMENT.length - 1, probe.length);
    markerTail = Buffer.from(probe.subarray(probe.length - tailBytes));
  };
  const resetLine = () => {
    lineChunks = [];
    lineBytes = 0;
    markerTail = Buffer.alloc(0);
    lineContainsMarker = false;
    skippingOversizedLine = false;
  };
  try {
    while (position < size) {
      const buffer = Buffer.allocUnsafe(Math.min(ROLLOUT_DELIVERY_SCAN_CHUNK_BYTES, size - position));
      const { bytesRead: read } = await descriptor.read(buffer, 0, buffer.length, position);
      if (read === 0) throw new Error("Codex recipient transcript changed during delivery deduplication");
      let cursor = 0;
      while (cursor < read) {
        const newline = buffer.indexOf(0x0a, cursor);
        const end = newline < 0 || newline >= read ? read : newline;
        if (end > cursor) {
          const chunk = buffer.subarray(cursor, end);
          observeMarker(chunk);
          if (skippingOversizedLine && lineContainsMarker) {
            throw new Error("Codex recipient transcript contains an oversized structured-user record");
          }
          if (!skippingOversizedLine) {
            lineChunks.push(chunk);
            lineBytes += chunk.length;
            if (lineBytes > MAX_LINE_BYTES) {
              if (lineContainsMarker) {
                throw new Error("Codex recipient transcript contains an oversized structured-user record");
              }
              /* Old tool/result rows may exceed the app-server frame budget.
                 They cannot carry a dedup marker seen nowhere on the line, so
                 retain only the marker overlap until its newline. */
              lineChunks = [];
              lineBytes = 0;
              skippingOversizedLine = true;
            }
          }
        }
        if (newline < 0 || newline >= read) break;
        if (!skippingOversizedLine) {
          const line = lineChunks.length === 1
            ? lineChunks[0]!
            : Buffer.concat(lineChunks, lineBytes);
          rememberRolloutStructuredUsersFromLine(deliveries, line);
        }
        completedOffset = position + newline + 1;
        resetLine();
        cursor = newline + 1;
      }
      position += read;
    }
    /* A valid last record need not end in a newline. Keep its start as the
       incremental offset so an append that completes a torn record replays it. */
    if (!skippingOversizedLine && lineBytes > 0) {
      const line = lineChunks.length === 1
        ? lineChunks[0]!
        : Buffer.concat(lineChunks, lineBytes);
      rememberRolloutStructuredUsersFromLine(deliveries, line);
    }
    return { deliveries, offset: completedOffset };
  } finally {
    await descriptor.close();
  }
}

const EMPTY_ROLLOUT_CACHE_ENTRY: RolloutTurnsCacheEntry = {
  size: 0,
  mtimeMs: 0,
  fileIdentity: null,
  turns: [],
  structuredUserDeliveries: new Map(),
  readState: "absent",
};

const UNAVAILABLE_ROLLOUT_CACHE_ENTRY: RolloutTurnsCacheEntry = {
  ...EMPTY_ROLLOUT_CACHE_ENTRY,
  structuredUserDeliveries: new Map(),
  readState: "unavailable",
};

const EMPTY_ROLLOUT_DELIVERY_INDEX: RolloutDeliveryIndexEntry = {
  size: 0,
  mtimeMs: 0,
  fileIdentity: null,
  scanOffset: 0,
  deliveries: new Map(),
  readState: "absent",
};

const UNAVAILABLE_ROLLOUT_DELIVERY_INDEX: RolloutDeliveryIndexEntry = {
  ...EMPTY_ROLLOUT_DELIVERY_INDEX,
  deliveries: new Map(),
  readState: "unavailable",
};

function rolloutCacheEntryFromDisk(pathname: string | null | undefined): RolloutTurnsCacheEntry {
  if (!pathname) return EMPTY_ROLLOUT_CACHE_ENTRY;
  let raw: string;
  let statSize = 0;
  let statMtimeMs = 0;
  let fileIdentity: string | null = null;
  const structuredUserDeliveries = new Map<string, RolloutStructuredUserDelivery>();
  try {
    const stat = fs.statSync(pathname);
    statSize = stat.size;
    statMtimeMs = stat.mtimeMs;
    fileIdentity = rolloutFileIdentity(stat);
    if (!stat.isFile()) return UNAVAILABLE_ROLLOUT_CACHE_ENTRY;
    const cached = rolloutTurnsCache.get(pathname);
    if (cached
      && cached.size === stat.size
      && cached.mtimeMs === stat.mtimeMs
      && cached.fileIdentity === fileIdentity) {
      /* Refresh recency so hot rollouts survive the LRU trim. */
      rolloutTurnsCache.delete(pathname);
      rolloutTurnsCache.set(pathname, cached);
      return cached;
    }
    if (stat.size > ROLLOUT_FALLBACK_READ_BYTES) {
      const descriptor = fs.openSync(pathname, "r");
      try {
        // Include the preceding byte to distinguish a complete first record
        // from a fragment created by our bounded read. The full delivery index
        // still scans that record before absence can authorize a new send.
        const buffer = Buffer.alloc(ROLLOUT_FALLBACK_READ_BYTES + 1);
        const read = fs.readSync(descriptor, buffer, 0, buffer.length, stat.size - buffer.length);
        const start = buffer[0] === 0x0a ? 1 : buffer.indexOf(0x0a, 1) + 1;
        raw = start > 0 ? buffer.subarray(start, read).toString("utf8") : "";
      } finally {
        fs.closeSync(descriptor);
      }
    } else {
      raw = fs.readFileSync(pathname, "utf8");
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? EMPTY_ROLLOUT_CACHE_ENTRY
      : UNAVAILABLE_ROLLOUT_CACHE_ENTRY;
  }
  const order: string[] = [];
  const turns = new Map<string, { id: string; status?: string; items: JsonObject[] }>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (line.includes(STRUCTURED_USER_MARKER_FRAGMENT.toString("utf8"))) {
        return UNAVAILABLE_ROLLOUT_CACHE_ENTRY;
      }
      continue;
    }
    const payload = record(record(parsed)?.payload);
    if (!payload) continue;
    rememberRolloutStructuredUsersFromRecord(structuredUserDeliveries, parsed);
    const payloadType = stringField(payload, "type");
    const turnId = stringField(payload, "turn_id") ?? stringField(payload, "turnId");
    if (!payloadType || !turnId) continue;
    let turn = turns.get(turnId);
    if (!turn) {
      turn = { id: turnId, items: [] };
      turns.set(turnId, turn);
      order.push(turnId);
    }
    const terminal = ROLLOUT_TERMINAL_TURN_STATUS[payloadType];
    if (terminal) {
      turn.status = terminal;
      continue;
    }
    if (payloadType !== "item_completed") continue;
    const item = record(payload.item);
    if (!item) continue;
    const itemType = stringField(item, "type");
    const clientId = stringField(item, "client_id") ?? stringField(item, "clientId");
    turn.items.push({
      ...item,
      ...(itemType ? { type: itemType === "UserMessage" ? "userMessage" : itemType } : {}),
      ...(clientId ? { clientId } : {}),
    });
  }
  const result = order.map((id) => {
    const turn = turns.get(id)!;
    return { id: turn.id, status: turn.status ?? "inProgress", items: turn.items } as JsonObject;
  });
  const cached: RolloutTurnsCacheEntry = {
    size: statSize,
    mtimeMs: statMtimeMs,
    fileIdentity,
    turns: result,
    structuredUserDeliveries,
    readState: "readable",
  };
  rolloutTurnsCache.set(pathname, cached);
  while (rolloutTurnsCache.size > ROLLOUT_TURNS_CACHE_LIMIT) {
    const oldest = rolloutTurnsCache.keys().next().value;
    if (oldest === undefined) break;
    rolloutTurnsCache.delete(oldest);
  }
  return cached;
}

export function rolloutTurnsFromDisk(pathname: string | null | undefined): JsonObject[] {
  return [...rolloutCacheEntryFromDisk(pathname).turns];
}

function rememberRolloutDeliveryIndex(pathname: string, entry: RolloutDeliveryIndexEntry): RolloutDeliveryIndexEntry {
  rolloutDeliveryIndexCache.delete(pathname);
  rolloutDeliveryIndexCache.set(pathname, entry);
  while (rolloutDeliveryIndexCache.size > ROLLOUT_TURNS_CACHE_LIMIT) {
    const oldest = rolloutDeliveryIndexCache.keys().next().value;
    if (oldest === undefined) break;
    rolloutDeliveryIndexCache.delete(oldest);
  }
  return entry;
}

function sameRolloutFile(
  stat: fs.Stats,
  entry: Pick<RolloutDeliveryIndexEntry, "size" | "mtimeMs" | "fileIdentity">,
): boolean {
  return stat.size === entry.size
    && stat.mtimeMs === entry.mtimeMs
    && rolloutFileIdentity(stat) === entry.fileIdentity;
}

function rolloutFileIdentity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

async function refreshRolloutDeliveryIndex(pathname: string): Promise<RolloutDeliveryIndexEntry> {
  let previous = rolloutDeliveryIndexCache.get(pathname);
  try {
    /* A live rollout may append while its historical prefix is being indexed.
       Converge across bounded snapshots; continuous change stays unavailable
       and therefore cannot authorize a second recipient write. */
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await fs.promises.stat(pathname);
      if (!before.isFile()) return UNAVAILABLE_ROLLOUT_DELIVERY_INDEX;
      if (previous && sameRolloutFile(before, previous)) {
        return rememberRolloutDeliveryIndex(pathname, previous);
      }
      const fileIdentity = rolloutFileIdentity(before);
      const scanned = await scanRolloutStructuredUserDeliveries(
        pathname,
        before.size,
        fileIdentity,
        previous,
      );
      const next: RolloutDeliveryIndexEntry = {
        size: before.size,
        mtimeMs: before.mtimeMs,
        fileIdentity,
        scanOffset: scanned.offset,
        deliveries: scanned.deliveries,
        readState: "readable",
      };
      const after = await fs.promises.stat(pathname);
      if (sameRolloutFile(after, next)) return rememberRolloutDeliveryIndex(pathname, next);
      previous = next;
    }
    return UNAVAILABLE_ROLLOUT_DELIVERY_INDEX;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? EMPTY_ROLLOUT_DELIVERY_INDEX
      : UNAVAILABLE_ROLLOUT_DELIVERY_INDEX;
  }
}

async function rolloutDeliveryIndexFromDisk(
  pathname: string | null | undefined,
): Promise<RolloutDeliveryIndexEntry> {
  if (!pathname) return EMPTY_ROLLOUT_DELIVERY_INDEX;
  const active = rolloutDeliveryIndexRuns.get(pathname);
  if (active) {
    await active;
    return rolloutDeliveryIndexFromDisk(pathname);
  }
  const run = refreshRolloutDeliveryIndex(pathname).finally(() => {
    rolloutDeliveryIndexRuns.delete(pathname);
  });
  rolloutDeliveryIndexRuns.set(pathname, run);
  return run;
}

/* Metadata written under another state directory, pruned or failing its
   fingerprint costs only this record: it resolves to a conflict, which refuses
   a duplicate write of its own operation and leaves every other record intact. */
function resolveRolloutReference(
  delivery: Extract<RolloutStructuredUserDelivery, { payloadKind: "reference" }>,
): RolloutStructuredUserDelivery {
  try {
    const { contentDigest } = readStructuredUserMetadata(delivery.metadataRef);
    return contentDigest
      ? { payloadKind: "content", payloadDigest: contentDigest }
      : { payloadKind: "text", payloadDigest: delivery.payloadDigest };
  } catch {
    return { payloadKind: "conflict", payloadDigest: null };
  }
}

function rolloutDeliveryReceipt(
  entry: QueueEntry,
  delivery: RolloutStructuredUserDelivery | undefined,
): DeliveryReceipt | null {
  if (!delivery) return null;
  if (delivery.payloadKind === "reference") delivery = resolveRolloutReference(delivery);
  let payloadMatches = false;
  if (delivery.payloadKind === "content") {
    payloadMatches = delivery.payloadDigest === entry.contentDigest;
  } else if (delivery.payloadKind === "text") {
    payloadMatches = delivery.payloadDigest === createHash("sha256")
      .update(entry.text ?? entry.content?.text ?? "")
      .digest("hex");
  }
  if (!payloadMatches) throw new Error("Codex queue entry id belongs to a different payload");
  /* The legacy `event_msg/user_message` record carries no turn id. Its durable
     dedup identity is enough to prove the recipient already owns this message;
     the operation id is a stable historical turn reference for the receipt. */
  return { outcome: "turn-started", turnId: entry.id };
}

function rolloutConfirmedDelivery(
  pathname: string | null | undefined,
  entry: QueueEntry,
): DeliveryReceipt | null | Promise<DeliveryReceipt | null> {
  const rollout = rolloutCacheEntryFromDisk(pathname);
  if (rollout.readState === "unavailable") {
    throw new Error("Codex recipient transcript is unavailable for delivery deduplication");
  }
  const dedup = codexDeliveryDedup(entry.id);
  const delivery = rollout.structuredUserDeliveries.get(dedup);
  if (delivery || rollout.size <= ROLLOUT_FALLBACK_READ_BYTES) {
    return rolloutDeliveryReceipt(entry, delivery);
  }
  return rolloutDeliveryIndexFromDisk(pathname).then((index) => {
    if (index.readState === "unavailable") {
      throw new Error("Codex recipient transcript is unavailable for delivery deduplication");
    }
    return rolloutDeliveryReceipt(entry, index.deliveries.get(dedup));
  });
}

/** Exceptional settlement reads the whole immutable evidence afresh. A rewrite
 * plus growth must not inherit a positive result from the incremental cache. */
export async function readCodexConfirmedDelivery(pathname: string, entry: QueueEntry): Promise<DeliveryReceipt | null> {
  try {
    const before = await fs.promises.stat(pathname);
    if (!before.isFile()) return null;
    const scanned = await scanRolloutStructuredUserDeliveries(pathname, before.size, rolloutFileIdentity(before), undefined);
    const after = await fs.promises.stat(pathname);
    if (!sameRolloutFile(after, { size: before.size, mtimeMs: before.mtimeMs, fileIdentity: rolloutFileIdentity(before) })) return null;
    return rolloutDeliveryReceipt(entry, scanned.deliveries.get(codexDeliveryDedup(entry.id)));
  } catch { return null; }
}

function resumedActiveTurnId(value: unknown): string | null {
  const activeTurn = resumedTurns(value).findLast((turn) => stringField(turn, "status") === "inProgress");
  return activeTurn ? stringField(activeTurn, "id") : null;
}

function itemReplayKey(value: unknown): string {
  const id = stringField(value, "id");
  if (id) return `id:${id}`;
  return `json:${JSON.stringify(value)}`;
}

function bufferedNotificationReplayKey(event: UnsequencedEvent | RuntimeEvent): string | null {
  if (event.kind === "delta") return JSON.stringify([event.kind, event.turnId, event.text]);
  if (event.kind === "item" && event.phase === "started" && record(event.item)?.type === "reasoning"
    && event.codexSilence?.output) {
    const item = record(event.item);
    return JSON.stringify(["reasoning", event.turnId, item?.id, item?.text]);
  }
  if (event.kind === "attention") {
    return JSON.stringify([event.kind, event.id, event.method, event.attention]);
  }
  return null;
}

function reasoningDelta(method: string, params: JsonObject): JsonObject | null {
  if (method !== "item/reasoning/summaryTextDelta" && method !== "item/reasoning/textDelta") return null;
  const text = stringField(params, "delta");
  return text?.trim() ? { type: "reasoning", id: stringField(params, "itemId"), text } : null;
}

function realtimeMessage(value: unknown): RealtimeInitialItem | null {
  const item = record(value);
  if (!item) return null;
  const type = stringField(item, "type");
  const message = record(item.message);
  const role = stringField(item, "role") ?? stringField(message, "role");
  const user = type === "userMessage"
    || type === "user_message"
    || type === "user"
    || (type === "message" && role === "user");
  const assistant = type === "agentMessage"
    || type === "agent_message"
    || type === "assistant"
    || (type === "message" && role === "assistant");
  if (!user && !assistant) return null;
  const wireText = stringField(item, "text")
    ?? codexUserMessageText(item)
    ?? (message ? stringField(message, "text") ?? codexUserMessageText(message) : null);
  if (!wireText) return null;
  return user
    ? { role: "user", text: decodeStructuredUserWire(wireText).text }
    : { role: "assistant", text: wireText };
}

function utf8Tail(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength <= maxBytes) return { text: value, truncated: false };
  let start = encoded.byteLength - maxBytes;
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) start += 1;
  return { text: encoded.subarray(start).toString("utf8"), truncated: true };
}

/** A request the server resolved, or that recovery ended: it can only be replayed. */
function settledCallbackReceipt(receipt: CodexRequestReceipt): boolean {
  return receipt.serverResolution !== undefined || receipt.recovery !== undefined;
}

function selectRealtimeContext(events: readonly RuntimeEvent[]): RealtimeContextSelection {
  let selected: RealtimeContextCandidate[] = [];
  let truncated = false;
  for (const event of events) {
    if (event.kind === "delta") {
      if (!event.text) continue;
      const latest = selected.at(-1);
      if (latest?.role === "assistant" && latest.turnId === event.turnId) {
        const bounded = utf8Tail(latest.text + event.text, MAX_REALTIME_CONTEXT_ITEM_BYTES);
        latest.text = bounded.text;
        truncated ||= bounded.truncated;
      } else {
        const bounded = utf8Tail(event.text, MAX_REALTIME_CONTEXT_ITEM_BYTES);
        selected = [{
          role: "assistant",
          text: bounded.text,
          turnId: event.turnId,
          source: "durable-delta",
        }];
        truncated = bounded.truncated;
      }
      continue;
    }
    if (event.kind !== "item" || event.phase !== "completed") continue;
    const message = realtimeMessage(event.item);
    if (!message) continue;
    if (message.role === "user") {
      if (selected.length === 0) continue;
      const bounded = utf8Tail(message.text, MAX_REALTIME_CONTEXT_ITEM_BYTES);
      selected.push({
        ...message,
        text: bounded.text,
        turnId: event.turnId,
        source: "durable-item",
      });
      truncated ||= bounded.truncated;
      if (selected.length > MAX_REALTIME_CONTEXT_ITEMS) {
        selected = [selected[0]!, ...selected.slice(-(MAX_REALTIME_CONTEXT_ITEMS - 1))];
        truncated = true;
      }
      continue;
    }
    const draftIndex = selected.findLastIndex((candidate) =>
      candidate.role === "assistant"
      && (event.turnId === null || candidate.turnId === event.turnId));
    if (draftIndex >= 0) {
      selected = [];
      truncated = false;
    }
  }
  selected = selected.filter((candidate) => candidate.text.length > 0);
  let selectedBytes = selected.reduce((total, candidate) =>
    total + Buffer.byteLength(candidate.text, "utf8"), 0);
  while (selectedBytes > MAX_REALTIME_CONTEXT_BYTES && selected.length > 1) {
    const removed = selected.splice(1, 1)[0]!;
    selectedBytes -= Buffer.byteLength(removed.text, "utf8");
    truncated = true;
  }
  return {
    items: selected.map(({ role, text }) => ({ role, text })),
    diagnosticItems: selected.map(({ role, source, text }) => ({
      role,
      source,
      bytes: Buffer.byteLength(text, "utf8"),
    })),
    truncated,
  };
}

function threadStatus(value: unknown): ThreadStatus | null {
  const outer = record(value);
  const thread = record(outer?.thread);
  const status = record(outer?.status) ?? record(thread?.status);
  const type = stringField(status, "type");
  if (type !== "active" && type !== "idle" && type !== "notLoaded" && type !== "systemError") return null;
  const activeFlags = Array.isArray(status?.activeFlags)
    ? status.activeFlags.filter((flag): flag is string => typeof flag === "string")
    : [];
  return { type, activeFlags };
}

async function readGuidanceDigest(file: string): Promise<string | null> {
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(65));
      const digest = buffer.toString("utf8", 0, bytesRead);
      return /^[a-f0-9]{64}$/.test(digest) ? digest : null;
    } finally { await handle.close(); }
  } catch { return null; }
}

const GUIDANCE_REPLACEMENT = "These standing orders and launch instructions replace earlier versions.";

function developerText(row: unknown): string | null {
  const item = record(record(row)?.payload);
  if (record(row)?.type !== "response_item" || item?.role !== "developer" || item.type !== "message") return null;
  const part = Array.isArray(item.content) ? record(item.content[0]) : null;
  return part?.type === "input_text" ? stringField(part, "text") : null;
}

// The launch block is in the first developer message. A completed idle
// injection is at the other end. Never walk the intervening conversation.
async function guidanceInHistory(path: string | null, update: string, legacy: boolean,
  options: CodexAppServerHostOptions, account: string): Promise<boolean> {
  const { launchGuidance: text, developerInstructions: instructions } = options;
  const ordinary = legacy && !text;
  if (!path) return ordinary;
  try {
    const file = await fs.promises.open(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return ordinary;
      const length = Math.min(stat.size, 128 * 1024);
      const read = async (position: number) => {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position);
        const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
        if (position) lines.shift();
        return lines;
      };
      const tail = await read(stat.size - length);
      for (const line of tail.toReversed()) {
        if (!line.includes(GUIDANCE_REPLACEMENT) && !line.includes('"compacted"')) continue;
        const row = JSON.parse(line);
        if (row?.type === "compacted") break;
        const placed = developerText(row);
        if (placed?.startsWith(GUIDANCE_REPLACEMENT + "\n\n")) return placed === update;
      }
      if (!legacy) return false;
      for (const line of stat.size === length ? tail : await read(0)) {
        if (!line.includes('"developer"')) continue;
        const first = developerText(JSON.parse(line));
        if (!first) continue;
        // Codex adds its own skills and permission blocks as separate parts.
        if (first.startsWith("<skills_instructions>") || first.startsWith("<permissions instructions>")) return ordinary;
        const block = first === account ? "" : account && first.startsWith(account + "\n\n") ? first.slice(account.length + 2) : first;
        if (block === instructions || block === text) return true;
        // A retained process has no fresh selection to compare. Skip the
        // rendered heading, scope lists and footer between orders and rules.
        const parts = block.split("\n\n");
        const heading = parts.findIndex(part => part.startsWith(LEARNED_RULES_HEADING));
        if (heading >= 0) {
          let footer = heading + 1;
          while (parts[footer]?.includes("\n- ")) footer++;
          parts.splice(heading, footer - heading + 1);
        }
        if (parts.at(-1) === TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE) parts.pop();
        return parts.join("\n\n") === text;
      }
    } finally { await file.close(); }
  } catch { /* Missing or incomplete history cannot prevent adoption. */ }
  return ordinary;
}

/** One app-server connection with durable callbacks and event replay. */
export class CodexAppServerHost implements EngineHost, TierCapableHost {
  readonly identity: CodexThreadIdentity;
  private gateCheckRoot: GateCheckRoot | null = null;
  private readonly gateCheckAbort = new AbortController();
  private readonly gateCheckRequests = new Map<string | number, { turnId: unknown; abort: AbortController }>();

  private readonly child: CodexTransport;
  private readonly requestTimeoutMs: number;
  private readonly realtimeStartTimeoutMs: number;
  private readonly deliveryConfirmationTimeoutMs: number;
  private readonly injectObservationTimeoutMs: number;
  private readonly compactEvidenceTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly eventStore: RuntimeEventStore;
  private readonly eventSync = new HostEventSync(
    seq => this.eventStore.pendingSync?.(this.identity.threadId, seq),
    error => {
      this.ledgerFailed = true;
      this.failWithoutLedger(error);
    },
    paused => paused ? this.child.stdout.pause() : this.child.stdout.resume(),
  );
  private readonly projectLedgerEvent = createEngineHostLedgerProjection();
  private readonly turnSilence: TurnSilence;
  private silenceStop?: HostStopDiagnostic;
  private readonly effort: string | undefined;
  private readonly signalProcess: ProcessSignal;
  private readonly processIdentity: (pid: number) => string | null;
  private readonly pidAlive: (pid: number) => boolean;
  private readonly childStartIdentity: string | null;
  private readonly exitProcess: import("@/lib/processIdentity").ProcessIdentity | null;
  private readonly onEventCursorRecovery: RuntimeEventCursorRecoveryReporter | undefined;
  private readonly resolveImagePath: (ref: StructuredImageRef) => string;
  private readonly pending = new Map<number, PendingRpc>();
  private noticeRequestId?: number;
  private pendingRealtimeStart: PendingRealtimeStart | null = null;
  /* Why a live call's failure has to be retained (#664): the browser holds the
     WebRTC leg, while `thread/realtime/error` arrives on the app-server's own
     sideband channel. Once the start has resolved there is no promise left to
     reject, so the reason used to be dropped and the operator saw only the
     transport dying — "Realtime connection was interrupted" standing in for
     what the backend actually said ("You have reached your usage limit."). */
  private realtimeFailure: CodexRealtimeFailure | null = null;
  private realtimeSessionId: string | null = null;
  private readonly realtimeTranscript = new CodexRealtimeTranscript();
  private readonly lateThreadReadResponses = new Map<number, number>();
  private readonly replayEnvelopeRequestIds = new Set<number>();
  private replayReduction: CodexReplayFrameReducer | null = null;

  /** Scalar reads only; independent of event-window retention policy. */
  heapAttribution() {
    let queuedEvents = 0;
    for (const subscriber of this.subscribers) queuedEvents += subscriber.queue.length;
    return { engine: "codex", events: this.events.length, ...this.eventWindow.heapAttribution(), eventSubscribers: this.subscribers.size,
      stateSubscribers: this.stateListeners.size, queuedEvents };
  }

  private readonly subscribers = new Set<Subscriber>();
  /** The newest events (HOST_EVENT_WINDOW); older ones are in the ledger. */
  private readonly eventWindow = new HostEventWindow();
  private readonly events = this.eventWindow.events;
  private eventWindowReleased = false;
  private eventWindowRevision = 0;

  releaseIdleEventWindow(canRelease: () => boolean): Promise<boolean> {
    const transcriptPath = this.identity.path;
    if (!transcriptPath) return Promise.resolve(false);
    return releaseIdleHostEventWindow({
      events: this.events,
      revision: () => this.eventWindowRevision,
      transcriptPath,
      eligible: () => this.identity.path === transcriptPath && !this.dead && !this.releasing && !this.released
        && !(this.activeTurnId !== null || this.engineStatus !== "idle" || this.restoredHistoryHeld || this.realtimeSessionId !== null) && canRelease(),
      onRelease: () => { this.eventWindow.release(); this.eventWindowReleased = true; },
    });
  }

  private eventWindowRefill: Promise<void> | undefined;

  private refillEventWindow(): Promise<void> | undefined {
    if (!this.eventWindowReleased) return;
    return this.eventWindowRefill ??= this.eventWindow.refill(this.eventStore, this.identity.threadId, event => event.kind === "item" && nativeCodexActivityMethod(event.item) && event.activityAt === undefined
        ? { ...event, activityAt: null } : event).then(() => {
      this.eventWindowReleased = false;
    }).finally(() => { this.eventWindowRefill = undefined; });
  }

  /** Newest turn-started and turn-ended events, beyond the event window. */
  private readonly turnBoundaries: TurnBoundary[] = [];
  /** Adoption reconciles the thread against the whole ledger it restored. */
  private restoredHistoryHeld = false;
  private readonly confirmedDeliveries = new Map<string, {
    receipt: DeliveryReceipt;
    text: string | null;
    contentDigest: string | null;
  }>();
  private readonly pendingSteers = new Map<string, {
    entry: QueueEntry;
    turnId: string;
    promise: Promise<"landed" | "dropped" | "unknown">;
    resolve(value: "landed" | "dropped" | "unknown"): void;
  }>();
  private readonly pendingDeliveries = new Map<string, PendingDelivery>();
  private readonly sendingDeliveries = new Map<string, {
    contentDigest: string;
    promise: Promise<DeliveryReceipt>;
  }>();
  private readonly pendingCompactions = new Map<string, PendingCompaction>();
  private readonly compactCalls = new Map<string, Promise<RuntimeCompactOutcome>>();
  /** Tool items in progress, by item id, with their turn: a boundary tier cut waits for them. */
  private readonly openToolItems = new Map<string, string>();
  private armedTierCut: { operationId: string; turnId: string; authorizeDispatch?: () => void; interrupting?: boolean; resolve: (cut: RuntimeTierCut) => void } | null = null;
  private threadControlTail: Promise<unknown> = Promise.resolve();
  private tierRequests = 0;
  private readonly tierOutcomes = new Map<string, { tier: string | null; cut: string; outcome: RuntimeTierOutcome }>();
  private echoedServiceTier: { tier: string | null } | null = null;
  private readonly realtimeDeliveries = new Map<string, RealtimeDeliveryState>();
  private readonly voiceStreams = new Map<string, VoiceStreamState>();
  /* KEYED BY VARIANT, because a thread has one identity PER VARIANT and not one
     overall (#1615). While the coordinator persona was the only one, a single
     boolean and a single payload were the whole memo; with two, sharing them
     fails in both directions — a payload resolved for one variant gets injected
     under the other's id, and one accepted variant reports the other as accepted
     without ever injecting it, which is a false receipt that
     `rejectStartedRealtimeContract` would otherwise have caught.
     Successor starts of the SAME variant still join the same insertion promise. */
  private readonly pendingVoiceChunks = new Map<string, string>();
  private readonly cancelledVoiceTurns = new Set<string>();
  private readonly activeRealtimeDeliveries = new Map<string, {
    digest: string;
    promise: Promise<{ deliveryId: string; acknowledged: true }>;
  }>();
  readonly supportsSteer = true;
  readonly supportsActiveTurnInject = false;
  nativeQueue?: NativeQueueHost;
  private nativeQueueRevision = 0;
  private readonly selectedExecutable: string;
  private queueCapability: "unknown" | "supported" | "unsupported" = "unknown";
  /** #1560. Fail-closed until the negotiated protocol is known to carry
      `thread/inject_items`, and driven back to `unsupported` by a method-not-
      found at the call site — the one answer that proves this engine lacks it. */
  private injectCapability: "unknown" | "supported" | "unsupported" = "unknown";
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly attentions = new Map<string, PendingAttention>();
  private readonly callbackGeneration: string;
  /** Includes terminal requests so a late replay cannot reopen their callback. */
  private readonly callbackReceipts = new Map<string, CodexRequestReceipt>();
  private readonly stateListeners = new Set<(state: HostState) => void>();
  private readonly preRestoreEvents: UnsequencedEvent[] = [];
  private readonly preRestoreMessages: Array<{ message: JsonObject; bytes: number; receivedAt: string; silenceReceipt?: CodexSilenceReceipt }> = [];
  private readonly bufferedTerminalTurnIds = new Set<string>();
  private bufferedActiveTurnId: string | null = null;
  private bufferedNotificationOverlap: string[] = [];
  private nextRpcId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private preRestoreBytes = 0;
  private eventLedgerRestored = false;
  private cursor: number;
  private activeTurnId: string | null = null;
  /** Turns this host saw end, newest last and bounded. The voice ledger's only
      authoritative retirement evidence (#1629); absence is `unknown`, never
      "finished". */
  private readonly terminatedTurnIds = new Set<string>();
  private protocolVersion: string | null = null;
  private protocol = new CodexPinnedProtocol();
  private experimentalApi = false;
  private providerCapabilities: { webSearch: boolean; imageGeneration: boolean } | null = null;
  private protocolAnomalies = 0;
  private historyCapability: "unknown" | "supported" | "unsupported" = "unknown";
  private modelCatalog: unknown = null;
  private authRecovery: "unknown" | "started" | "completed-unverified" = "unknown";
  private account: HostState["account"] = null;
  private readonly tierAccountHome?: string;
  private engineStatus: "active" | "idle" | "unhosted" | "dead" = "idle";
  private activeFlags: string[] = [];
  /** The launch kept the Video Understanding app (codexVideoAppArgs). */
  private videoAppLaunched = false;
  telegramConnector = false;
  /** Whether `codex_apps` lists `video_understanding.video_view`; read once, on the first video. */
  private videoToolPresence: Promise<boolean> | null = null;
  /** Image capability learned from `model/list`. An RPC fault leaves the
      value unknown, keeps admission fail-closed, and schedules discovery on
      the next image send. */
  private imageInputSupport: "supported" | "unsupported" | "unknown" = "unknown";
  /** Effective connector after Codex merges the account's registered server. */
  viewerMcpTransport: "stdio" | "http" | null = null;
  private requestedModel: string | undefined;
  private readonly reroutedModels = new Map<string, string>();
  private realtimeDeliveryEpoch = 0;
  private readonly memoryCell: AgentMemoryCell | null;
  private releasing = false;
  private released = false;
  /** A failed handshake relinquishes only its connection to the retained owner. */
  private reconnecting: boolean;
  private dead = false;
  private reaped = false;
  private terminationStarted = false;
  private terminationTimer: ReturnType<typeof setTimeout> | null = null;
  private terminationPromise: Promise<void> | null = null;
  private resolveTermination: (() => void) | null = null;
  private failureCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  private releasePromise: Promise<void> | null = null;
  private releaseFenceExit?: () => Promise<void> | undefined;
  private cleanHome?: CleanCodexHome;
  private releaseCleanup: (() => void) | null;
  private openingAuthority: (() => void) | undefined;
  private writerFence: (() => boolean) | null = null;
  private persistenceFlush: (() => Promise<void>) | null = null;
  private ledgerFailed = false;
  // Notifications retained by a predecessor may have lost a canonical
  // rejection at handoff or on a failed append. Only this owner's canonical
  // validation can make those immutable identities eligible for fallback.
  private nativeQueueRequiresCanonicalValidation = false;
  // Keep identities beyond the notification payload window. If their bounded
  // index fills, uncertainty requires this owner's canonical validation.
  private readonly nativeQueueObservedItems = new Map<string, string>();
  private readonly nativeQueueCanonicalItems = new Map<string, string>();
  private readonly nativeQueueRejectedItems = new Set<string>();
  private nativeQueueRejectionCapacityReached = false;
  private failure: Error | null = null;
  private readonly reapedPromise: Promise<void>;
  private resolveReaped!: () => void;

  private constructor(child: CodexTransport, identity: CodexThreadIdentity, options: CodexAppServerHostOptions) {
    this.tierAccountHome = options.codexHome;
    heapAttribution.hosts.add(this, null);
    this.child = child;
    this.reconnecting = !!options.socketOwner;
    this.callbackGeneration = child instanceof CodexSocketTransport
      ? codexRequestDigest({ pid: child.pid, startIdentity: child.startIdentity, bootEpoch: child.bootEpoch, endpoint: child.endpoint })
      : randomUUID();
    this.memoryCell = options.memoryCell ?? null;
    this.memoryCell?.onChange(() => this.notifyStateListeners());
    this.identity = identity;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.realtimeStartTimeoutMs = options.realtimeStartTimeoutMs ?? REALTIME_START_TIMEOUT_MS;
    this.selectedExecutable = basename(options.binary ?? "codex");
    this.deliveryConfirmationTimeoutMs = options.deliveryConfirmationTimeoutMs
      ?? DEFAULT_DELIVERY_CONFIRMATION_TIMEOUT_MS;
    this.injectObservationTimeoutMs = options.injectObservationTimeoutMs ?? DEFAULT_INJECT_OBSERVATION_TIMEOUT_MS;
    this.compactEvidenceTimeoutMs = options.compactEvidenceTimeoutMs ?? DEFAULT_COMPACT_EVIDENCE_TIMEOUT_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.eventStore = options.eventStore ?? new FileRuntimeEventStore();
    this.turnSilence = new TurnSilence({
      engine: "codex",
      artifactPath: () => this.identity.path ?? null,
      state: () => this.currentState(),
      current: () => !this.dead && !this.releasing && !this.released && this.writerFence?.() !== false,
      expire: (turnId, lastItemKind) => {
        this.silenceStop = { reason: TURN_SILENCE_REASON, lastItemKind };
        this.emit({ kind: "item", turnId, phase: "completed", item: { type: "system", reason: TURN_SILENCE_REASON,
          lastItemKind, text: "The turn exceeded its silence deadline. Owned process cleanup uses the existing host termination fence." } });
        this.fail(new Error(TURN_SILENCE_REASON));
      },
      hold: (turnId, reason) => this.emit({ kind: "item", turnId, phase: "completed", item: { type: "system", reason: "turn-silence-held", wait: reason, text: `Turn silence recovery is held: ${reason}.`, nextCheckAt: new Date(Date.now() + 30_000).toISOString() } }),
    }, options.turnSilence);
    this.effort = options.effort;
    this.signalProcess = options.signalProcess ?? process.kill;
    this.processIdentity = options.processIdentity ?? ((pid) => procBackend.processIdentity(pid));
    this.pidAlive = options.pidAlive ?? ((pid) => procBackend.pidAlive(pid));
    this.releaseCleanup = options.releaseCleanup ?? null;
    this.openingAuthority = options.assertCurrent;
    this.childStartIdentity = nativeProcessId(child) ? this.processIdentity(nativeProcessId(child)!) : null;
    this.exitProcess = signalDomain(child)?.native ?? hostExitProcess(nativeProcessId(child), this.childStartIdentity);
    this.memoryCell?.setExitProcess(this.exitProcess);
    if (!signalDomain(child) && !(child instanceof CodexSocketTransport)) observeHostExit(child, this.exitProcess);
    this.onEventCursorRecovery = options.onEventCursorRecovery;
    this.resolveImagePath = options.resolveImagePath ?? ((ref) => {
      const store = runtimeImageStore();
      store.read(ref);
      return store.pathFor(ref);
    });
    this.cursor = options.initialEventCursor ?? 0;
    this.reapedPromise = new Promise((resolve) => { this.resolveReaped = resolve; });
    child.stdout.on("data", (chunk: Buffer | string) => this.acceptStdout(typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk)));
    child.stderr.on("data", (chunk: Buffer | string) => this.acceptStderr(String(chunk)));
    child.stdin.on("error", (error) => {
      if (!this.releasing && !this.released) this.fail(new Error(`Codex app-server stdin failed: ${safeError(error)}`));
    });
    child.on("error", (error) => this.fail(new Error(`Codex app-server child failed: ${safeError(error)}`)));
    // Exit arrives before inherited pipes close; reap OOM survivors immediately.
    child.on("exit", () => {
      const kill = this.memoryCell?.settleExit({ expected: this.releasing || this.released });
      if (kill?.fatal && !this.releasing && !this.released) this.fail(new Error(memoryKillText(kill)));
    });
    child.on("close", () => {
      this.memoryCell?.settleExit({ expected: this.releasing || this.released });
      this.reaped = true;
      this.completeGroupCleanupAfterReap();
      this.resolveReaped();
      if (this.releasing) {
        this.startFailureCleanup();
      } else if (!this.released) {
        if (this.dead) this.notifyStateListeners();
        else {
          const diagnostic = stderrExitDiagnostic(this.stderrTail);
          this.fail(new Error(this.memoryCell?.launchFailure() ?? `Codex app-server child exited${diagnostic ? `: ${diagnostic}` : ""}`));
        }
      }
    });
  }

  static async start(options: CodexAppServerHostOptions): Promise<CodexAppServerHost> {
    return this.open(options, null);
  }

  static async adopt(threadId: string, options: CodexAppServerHostOptions): Promise<CodexAppServerHost> {
    if (!threadId) throw new Error("Codex thread id is required for adoption");
    return this.open(options, threadId);
  }

  private static async open(options: CodexAppServerHostOptions, threadId: string | null): Promise<CodexAppServerHost> {
    const { withCodexCliLaunch } = await import("@/lib/codexUpdate/installation");
    const launchBinary = options.launchBinary
      ?? (options.spawnProcess && process.env.NODE_ENV === "test" ? "/fixture/codex" : options.binary ?? process.env.LLV_CODEX_BINARY ?? "codex");
    let entered = false;
    try {
      return await withCodexCliLaunch(launchBinary, () => {
        options.assertCurrent?.();
        entered = true;
        return this.openWithCliGuard(options, threadId);
      });
    } catch (error) {
      if (!entered) options.releaseCleanup?.();
      throw error;
    }
  }

  private static async openWithCliGuard(options: CodexAppServerHostOptions, threadId: string | null): Promise<CodexAppServerHost> {
    const clean = options.startContext?.clean === true;
    if (clean) options = { ...options, cleanMemory: true, omitSkillsInstructions: true, plugins: [] };
    let memoryHook: ReturnType<typeof installCodexMemoryHook> = null;
    try { if (!options.socketOwner && options.codexHome && !options.cleanMemory) memoryHook = installCodexMemoryHook(options.codexHome, options.env ?? process.env); }
    catch { /* optional memory must never stop a launch */ }
    const binary = options.binary ?? process.env.LLV_CODEX_BINARY ?? "codex";
    let protocol: CodexPinnedProtocol;
    try { protocol = await resolveCodexProtocol((options.readProtocolVersion ?? installedCodexVersion)(binary, options.env ?? process.env), binary, options.env ?? process.env, options.generateProtocolSchemas); }
    catch (error) { options.releaseCleanup?.(); throw error; }
    let features: ReturnType<typeof readCodexFeatures>;
    let cleanupArgs: string[];
    let toolPolicy: ReturnType<typeof codexNativeToolPolicy>;
    try {
      options.assertCurrent?.();
      features = options.socketOwner || options.allowSubagents === true ? [] : readCodexFeatures(binary, options.env ?? process.env);
      cleanupArgs = options.socketOwner ? [] : codexProcessCleanupArgs(options.codexHome);
      if (!options.socketOwner) {
        toolPolicy = codexNativeToolPolicy(options, options.codexHome);
        cleanupArgs.push(...toolPolicy?.args ?? []);
      }
    }
    catch (error) { options.releaseCleanup?.(); throw error; }
    const subagentFeatures = codexSubagentConfig(features, options.allowSubagents === true);
    if (options.ownerRelayHandoffOnly) Object.assign(subagentFeatures, OWNER_HANDOFF_DISABLED_FEATURES);
    const granted = grantedPlugins(options.plugins);
    if (!options.allowSubagents) subagentFeatures.plugins = granted.length > 0;
    /* Clean launches and the installation's Delegatus choice disable native memory. */
    if (engineMemoryOff(options) || options.nativeMemoryEnabled === false) subagentFeatures.memories = false;
    /* A GPT-6.3 Astra session keeps the one Video Understanding app; every
       other app stays off (codexVideoAppArgs). */
    const videoApp = !options.socketOwner && options.allowSubagents !== true && !options.ownerRelayHandoffOnly
      && codexVideoAppModel(options.model);
    if (videoApp) { delete subagentFeatures.apps; delete subagentFeatures.connectors; }
    const featureArgs = codexAppServerFeatureArgs(subagentFeatures, features);
    const approvalPolicy = options.approvalPolicy ?? "never";
    const approvalReviewer = codexApprovalReviewer(options.codexHome, options.allowSubagents === true, approvalPolicy);
    const args = [
      "-c", `agents.enabled=${options.allowSubagents === true}`,
      ...codexReviewerArgs(approvalReviewer),
      ...featureArgs.config,
      ...(videoApp ? codexVideoAppArgs() : []),
      ...cleanupArgs,
      ...(memoryHook ? codexMemoryHookArgs(memoryHook, (toolPolicy?.config ?? codexProcessCleanupConfig(options.codexHome)).hooks.state) : []),
      ...(clean ? cleanCodexArgs(options.startContext!.repository) : options.fileAuthCredentials ? ["-c", "cli_auth_credentials_store=file"] : []),
      ...(options.permissionProfile && options.permissionProfileConfig
        ? [
          "-c", `default_permissions=${JSON.stringify(options.permissionProfile)}`,
          "-c", options.permissionProfileConfig,
        ]
        : []),
      "app-server",
      ...featureArgs.disable,
      "--enable",
      "realtime_conversation",
    ];
    let telegram: TelegramLaunchGrant;
    try {
      options = { ...options, env: await repositoryPublicationSource(options.cwd, options.env ?? process.env) };
      options.assertCurrent?.();
      telegram = await resolveTelegramLaunchGrant(
        subscriptionEnv(
          options.env ?? process.env,
          options.codexHome,
          granted.length > 0,
          options.forwardGitHubConfig === true,
        ),
        options.mcpServers,
        { validateGrant: options.validateTelegramGrant },
      );
    } catch (error) {
      options.releaseCleanup?.();
      throw error;
    }
    const childEnv = { ...telegram.env };
    const gateCheckLaunchRoot = childEnv.TMPDIR ?? os.tmpdir();
    const gateCheckLaunchBinding = bindGateCheckRoot(gateCheckLaunchRoot);
    if (gateCheckLaunchBinding) {
      childEnv[GATE_CHECK_LAUNCH_ROOT_ENV] = gateCheckLaunchBinding.root;
      childEnv[GATE_CHECK_ROOT_ENV] = gateCheckLaunchBinding.physicalRoot;
      childEnv[GATE_CHECK_ROOT_IDENTITY_ENV] = gateCheckLaunchBinding.rootDirectoryIdentity;
    } else {
      delete childEnv[GATE_CHECK_LAUNCH_ROOT_ENV];
      delete childEnv[GATE_CHECK_ROOT_ENV];
      delete childEnv[GATE_CHECK_ROOT_IDENTITY_ENV];
    }
    let child: CodexTransport;
    let cleanHome: CleanCodexHome | undefined;
    try {
      if (clean) {
        if (!options.codexHome) throw Error("A clean Codex launch requires an account home");
        cleanHome = await openCleanCodexHome(options.codexHome);
        childEnv.CODEX_HOME = cleanHome.home;
      }
      options.assertCurrent?.();
      const spawnOptions = { cwd: options.cwd, env: childEnv, detached: true };
      child = options.socketOwner
        ? await CodexSocketTransport.reconnect(options.socketOwner)
        : process.platform !== "win32"
          && (options.persistentCallbacks ?? !options.spawnProcess)
          ? await CodexSocketTransport.launch(binary, args, spawnOptions, undefined,
            (command, argv, opts, base) => spawnManagedEngine(command, argv, opts, options.memoryCell, options.spawnProcess, options.env ?? process.env, base, options.assertCurrent))
          : await spawnManagedEngine(binary, args, spawnOptions, options.memoryCell, options.spawnProcess, options.env ?? process.env, undefined, options.assertCurrent);
      if (options.socketOwner && child.pid) options.memoryCell?.attach(child.pid);
    } catch (error) {
      cleanHome?.close();
      options.releaseCleanup?.();
      throw error;
    }
    const provisional = new CodexAppServerHost(child, { threadId: threadId ?? "pending", path: null }, options);
    provisional.cleanHome = cleanHome;
    provisional.videoAppLaunched = videoApp;
    // A reconnected process keeps the environment it was started with, which
    // the durable grant bounds and this run's check cannot change.
    provisional.telegramConnector = (options.socketOwner ? options.mcpServers : telegram.mcpServers)?.includes("telegram") === true;
    provisional.gateCheckRoot = child instanceof CodexSocketTransport
      ? socketGateCheckRoot({ endpoint: child.endpoint, process: { pid: child.pid,
        startIdentity: child.startIdentity, bootEpoch: child.bootEpoch } }, options.socketOwner ? undefined : gateCheckLaunchBinding)
      : gateCheckLaunchBinding;
    provisional.nativeQueueRequiresCanonicalValidation = threadId !== null;
    provisional.protocol = protocol;
    provisional.protocolVersion = protocol.version;
    try {
      options.assertCurrent?.();
      // Native queue and realtime need the single experimental opt-in. Account
      // probes use stable APIs; no unrelated extension is requested here.
      const capabilities = protocol.initializeCapabilities(["thread/queue/list", "thread/realtime/start"]);
      provisional.experimentalApi = capabilities.experimentalApi;
      await provisional.rpc("initialize", {
        clientInfo: { name: "llv-structured-host", title: "Delegatus", version: "0.11.7" },
        capabilities,
      });
      provisional.notify("initialized", {});
      const accountResult = record(await provisional.rpc("account/read", { refreshToken: false }));
      options.assertCurrent?.();
      const account = record(accountResult?.account);
      const accountType = stringField(account, "type");
      if (accountType !== "chatgpt") throw new Error("Codex app-server requires a ChatGPT subscription login");
      provisional.account = { type: accountType, planType: stringField(account, "planType") };
      provisional.requestedModel = options.model;
      try {
        provisional.modelCatalog = await provisional.rpc("model/list", {});
        provisional.imageInputSupport = modelSupportsImageInput(
          provisional.modelCatalog,
          options.model,
        ) ? "supported" : "unsupported";
      } catch {
        /* A probe fault leaves capability unknown and admission fail-closed.
           An image send triggers another discovery attempt. */
        provisional.imageInputSupport = "unknown";
      }
      options.assertCurrent?.();
      if (protocol.hasMethod("ClientRequest", "modelProvider/capabilities/read")) {
        try {
          const receipt = record(await provisional.rpc("modelProvider/capabilities/read", {}, Math.min(250, provisional.requestTimeoutMs), true));
          if (typeof receipt?.webSearch === "boolean" && typeof receipt.imageGeneration === "boolean") {
            provisional.providerCapabilities = { webSearch: receipt.webSearch, imageGeneration: receipt.imageGeneration };
          }
        } catch { /* A missing receipt remains unknown, never a capability grant. */ }
      }
      options.assertCurrent?.();
      if (options.serviceTier) assertCatalogOffersTier(provisional.modelCatalog, options.model, options.serviceTier, provisional.tierAccountHome);
      const configRead = await provisional.rpc("config/read", { cwd: options.cwd, includeLayers: false }) as { config?: { shell_environment_policy?: unknown; developer_instructions?: unknown } };
      options.assertCurrent?.();
      const config = headlessCodexThreadConfig(
        configRead,
        options.allowSubagents === true,
        telegram.mcpServers,
        granted,
        /* The app-server reads the capability header's value from its own
           environment, so only a thread whose app-server holds one goes
           over HTTP. */
        viewerMcpTransportForLaunch(childEnv),
        features,
        options.cleanMemory === true,
        options.omitSkillsInstructions === true,
        options.env?.[MCP_INITIALIZE_DEADLINE_ENV],
      );
      if (clean && !options.startContext!.repository) config.project_doc_max_bytes = 0;
      if (approvalReviewer !== null) config.approvals_reviewer = approvalReviewer;
      const viewer = record(record(config.mcp_servers)?.viewer);
      provisional.viewerMcpTransport = viewer?.enabled === true
        ? typeof viewer.command === "string" ? "stdio" : typeof viewer.url === "string" ? "http" : null
        : null;
      // A reconnected listener keeps its verified launch root across Viewer restarts.
      config.shell_environment_policy = agentCodexPublicationPolicy(configRead.config?.shell_environment_policy,
        options.env ?? process.env, provisional.gateCheckRoot, childEnv);
      const cleanup = toolPolicy?.config ?? codexProcessCleanupConfig(options.codexHome);
      if (toolPolicy?.tools) config.tools = toolPolicy.tools;
      Object.assign(config.features as Record<string, unknown>, cleanup.features);
      if (options.ownerRelayHandoffOnly) Object.assign(config.features as Record<string, unknown>, OWNER_HANDOFF_DISABLED_FEATURES);
      if (provisional.videoAppLaunched) {
        const video = codexVideoAppThreadConfig();
        Object.assign(config.features as Record<string, unknown>, video.features);
        config.apps = video.apps;
      }
      const memoryConfig = memoryHook ? codexMemoryHookConfig(memoryHook) : null;
      config.hooks = { ...cleanup.hooks, ...memoryConfig,
        state: { ...cleanup.hooks.state, ...memoryConfig?.state } };
      // Resume resolves engine defaults again; replay the same launch access
      // that thread/start received, including named scratch profiles.
      const launchAccess = {
        ...(options.permissionProfile
          ? { permissions: options.permissionProfile }
          : { sandbox: options.sandbox ?? "read-only" }),
        approvalPolicy,
        ...(approvalReviewer !== null ? { approvalsReviewer: approvalReviewer } : {}),
      };
      /* A new thread reads its developer instructions as it builds its first
         context. A resumed thread keeps the context it already has and sends
         the model only what changed, so there the line goes into its history
         below, where the next turn reads it. An engine too old to take a
         history item still gets the instructions. */
      const learnedInstructions = options.cleanMemory && !clean ? undefined
        : options.orderGuard?.current() === false ? options.orderGuard.withoutOrders : options.developerInstructions;
      const accountInstructions = typeof configRead.config?.developer_instructions === "string" ? configRead.config.developer_instructions.trim() : "";
      const noticeIntoHistory = !clean && !options.socketOwner && telegram.unavailable && Boolean(threadId) && provisional.supportsNativeHistory() && !learnedInstructions;
      /* The thread parameter replaces the account's own developer
         instructions; keep those before this run's learned rules and notice. */
      const runInstructions = clean ? { developerInstructions: learnedInstructions ?? "" } : learnedInstructions || options.runtimeInstructions || telegram.unavailable && !noticeIntoHistory
        ? {
          developerInstructions: [
            accountInstructions,
            learnedInstructions,
            options.runtimeInstructions,
            telegram.unavailable && !noticeIntoHistory ? TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE : "",
          ].filter(Boolean).join("\n\n"),
        }
        : {};
      // A reconnect can recreate the registered stdio MCP child. Restore its
      // installation and caller binding. The delegated skills decision also
      // applies when resuming a surviving thread from an older release.
      const registeredViewer = record(record(record(configRead)?.config)?.mcp_servers)?.viewer;
      const reconnectConfig = {
        ...(typeof record(registeredViewer)?.command === "string" && viewer ? { mcp_servers: { viewer } } : {}),
        ...(options.omitSkillsInstructions ? { skills: config.skills } : {}),
        ...(clean && !options.startContext!.repository ? { project_doc_max_bytes: 0 } : {}),
      };
      const result = threadId
        ? await provisional.resumeThreadTolerantly(options.socketOwner ? { threadId, ...(Object.keys(reconnectConfig).length ? { config: reconnectConfig } : {}) } : {
          threadId,
          ...(options.cleanerDiskWorkspace ? { cwd: options.cwd } : {}),
          ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
          ...launchAccess,
          ...runInstructions,
          config,
        })
        : await provisional.rpc("thread/start", {
          cwd: options.cwd,
          ...(protocol.hasRequestField("thread/start", "dynamicTools") ? { dynamicTools: [gateCheckTool] } : {}),
          ...(options.serviceTier ? { serviceTier: options.serviceTier } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...launchAccess,
          ...runInstructions,
          config,
        });
      const identity = threadFromResult(result, threadId ? "thread/resume" : "thread/start");
      if (threadId && options.cleanerDiskWorkspace) {
        const returnedCwd = stringField(record(record(result)?.thread), "cwd");
        if (returnedCwd !== options.cwd) throw new Error("thread/resume did not adopt the cleaner workspace cwd");
      }
      options.assertCurrent?.();
      if (threadId && identity.threadId !== threadId) {
        throw new Error("thread/resume returned a different thread id");
      }
      provisional.identity.threadId = identity.threadId;
      provisional.identity.path = identity.path;
      provisional.requestedModel = stringField(result, "model") ?? provisional.requestedModel;
      if (granted.length > 0) await provisional.verifyPluginGrant(granted, config);
      options.assertCurrent?.();
      provisional.rememberConfirmedDeliveries(result);
      provisional.restoreEvents();
      // Capture a previously observed interruption before resume history
      // terminalizes a turn lost with the old process. Only the former records
      // a pause the operator already saw and must keep across adoption.
      const previousTurn = provisional.turnBoundaries.at(-1);
      const deliberatelyPaused = previousTurn?.kind === "turn-ended" && previousTurn.status === "interrupted"
        && previousTurn.interruptionSource !== "history";
      provisional.beginBufferedNotificationReconciliation();
      provisional.flushPreRestoreEvents();
      const cursorBeforeBufferedMessages = provisional.cursor;
      provisional.flushPreRestoreMessages(threadId ? result : null);
      if (threadId) provisional.reconcileThreadHistory(result);
      provisional.reconcileAfterOpen(threadStatus(result), resumedActiveTurnId(result));
      provisional.restoreSilence(result, cursorBeforeBufferedMessages);
      provisional.endBufferedNotificationReconciliation();
      provisional.releaseRestoredHistory();
      await provisional.eventSync.through();
      options.assertCurrent?.();
      await provisional.verifyViewerMcp();
      options.assertCurrent?.();
      provisional.selectModel(provisional.currentImageModel());
      await provisional.initializeNativeQueue();
      options.assertCurrent?.();
      await provisional.negotiateHistoryCapability();
      options.assertCurrent?.();
      /* Before the queue's head can start a turn, so the first turn of this
         run already reads it. */
      if (options.launchGuidance !== undefined && !provisional.activeTurnId) {
        await provisional.refreshLaunchGuidance(options.launchGuidance, threadId ? options : undefined, accountInstructions);
        options.assertCurrent?.();
      }
      if (noticeIntoHistory) await provisional.injectRunNotice(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE);
      options.assertCurrent?.();
      if (threadId && !deliberatelyPaused && threadStatus(result)?.type === "idle") await provisional.recoverIdleNativeQueue();
      options.assertCurrent?.();
      await provisional.eventSync.through();
      options.assertCurrent?.();
      if (provisional.dead || provisional.released) throw provisional.failure ?? new Error("Codex app-server connection closed during initialization");
      provisional.reconnecting = false;
      provisional.openingAuthority = undefined;
      return provisional;
    } catch (error) {
      // Cleanup retains authority over this attempt's child after launch custody ends.
      provisional.openingAuthority = undefined;
      try {
        await withHostStopOrigin({ path: "codex-startup-cleanup", operationId: provisional.identity.threadId }, () => provisional.release());
      } catch (cleanupError) {
        throw new StructuredHostAdoptionCleanupError(safeError(error), provisional, { cause: cleanupError });
      }
      throw new Error(safeError(error));
    }
  }

  private async verifyViewerMcp(): Promise<void> {
    try {
      const deadline = Date.now() + this.requestTimeoutMs;
      let cursor: string | undefined;
      const seen = new Set<string>();
      for (let page = 0; page < 32; page++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error("Viewer tool discovery timed out");
        const result = record(await this.rpc("mcpServerStatus/list", {
          threadId: this.identity.threadId,
          detail: "toolsAndAuthOnly",
          ...(this.protocol.hasRequestField("mcpServerStatus/list", "serverName") ? { serverName: "viewer" } : {}),
          ...(cursor ? { cursor } : {}),
        }, remaining));
        const entries = result?.data;
        if (Array.isArray(entries) && entries.some(entry => stringField(entry, "name") === "viewer")) {
          assertViewerMcpTools(entries, structuredHostStamp());
          return;
        }
        const next = stringField(result, "nextCursor");
        if (!next || seen.has(next)) break;
        seen.add(next);
        cursor = next;
      }
      assertViewerMcpTools([], structuredHostStamp());
    } catch (error) {
      const reason = safeError(error);
      throw new Error(reason.startsWith("Viewer MCP launch failed") ? reason : `Viewer MCP launch failed: ${reason}`);
    }
  }

  /**
   * Fails a granted thread closed when its realized tool surface is wider than
   * the grant (issue #687). Codex resolves plugins from the global config, so
   * `features.plugins` is the only per-thread gate it applies — this check is
   * what turns that coarse gate into the allowlist: every MCP server the thread
   * gained beyond its own configured table must belong to a granted plugin, or
   * the host never opens. A grant that cannot be verified is not granted.
   */
  private async verifyPluginGrant(granted: readonly string[], config: JsonObject): Promise<void> {
    const configured = new Set(Object.keys(record(config.mcp_servers) ?? {}));
    const allowed = new Set(grantedPluginServerNames(granted));
    /* The launch enabled only the Video Understanding connector, which Codex
       serves as `codex_apps`. */
    if (this.videoAppLaunched) allowed.add("codex_apps");
    let listed: unknown;
    try {
      listed = await this.rpc("mcpServerStatus/list", { threadId: this.identity.threadId, detail: "toolsAndAuthOnly" });
    } catch (error) {
      throw new Error(`Codex plugin grant could not be verified: ${safeError(error)}`);
    }
    const entries = record(listed)?.data ?? listed;
    if (!Array.isArray(entries)) throw new Error("Codex plugin grant could not be verified: mcpServerStatus/list returned no server list");
    const unexpected = entries
      .map((entry) => stringField(record(entry), "name"))
      .filter((name): name is string => name !== null && !configured.has(name) && !allowed.has(name));
    if (unexpected.length > 0) {
      throw new Error(`Codex plugin grant surfaced servers outside the allowlist: ${[...new Set(unexpected)].sort().join(", ")}`);
    }
  }

  attach(afterSeq: number): AsyncIterable<RuntimeEvent> {
    this.eventWindowRevision += 1;
    return attachRuntimeEvents(afterSeq, {
      window: () => this.events,
      ledger: () => this.storedEvents(),
      sync: this.eventSync,
      subscribers: this.subscribers,
    }, () => this.refillEventWindow());
  }

  /** On-demand retry of capability discovery after a probe fault. A verdict
      (either way) sticks; another fault stays unknown and fail-closed. A
      transition to supported re-advertises the capability flag. */
  private async refreshImageInputSupport(): Promise<void> {
    try {
      this.modelCatalog = await this.rpc("model/list", {});
      this.imageInputSupport = modelSupportsImageInput(this.modelCatalog, this.currentImageModel())
        ? "supported"
        : "unsupported";
    } catch {
      return;
    }
    if (this.imageInputSupport === "supported") this.setSessionStatus(this.engineStatus, this.activeFlags);
  }

  /** A matching digest needs no history read. On a mismatch, a persisted
   * replacement may have outlived its acknowledgement or digest write. */
  private async refreshLaunchGuidance(text: string, resume: CodexAppServerHostOptions | undefined, account: string): Promise<void> {
    if (!resume && !text) return;
    const directory = statePath("codex-launch-guidance");
    const file = join(directory, createHash("sha256").update(this.identity.threadId).digest("hex"));
    const digest = createHash("sha256").update(text).digest("hex");
    if (resume) {
      const previous = await readGuidanceDigest(file);
      if (previous === digest) return;
      const update = GUIDANCE_REPLACEMENT + "\n\n" + (text || "No standing orders or launch instructions remain in force.");
      const current = await guidanceInHistory(this.identity.path, update, previous === null, resume, account);
      if (resume.orderGuard?.current() === false) return;
      if (!current && (this.injectCapability === "unsupported" || !await this.injectRunNotice(update, Math.min(1000, this.requestTimeoutMs)))) {
        console.warn("[codex] launch guidance update was not placed on resume");
        return;
      }
    }
    this.openingAuthority?.();
    const temporary = file + "." + randomUUID();
    try {
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(temporary, digest, { mode: 0o600, flag: "wx" });
      await fs.promises.rename(temporary, file);
    } catch {
      await fs.promises.unlink(temporary).catch(() => {});
      console.warn("[codex] could not save the launch guidance digest");
    }
  }

  /**
   * One developer line for this run, appended to the resumed thread's history.
   * It is a courtesy to the agent: a launch that could not place it goes on.
   */
  private async injectRunNotice(text: string, timeoutMs = this.requestTimeoutMs): Promise<boolean> {
    try {
      await this.rpc("thread/inject_items", {
        threadId: this.identity.threadId,
        items: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }],
      }, timeoutMs, true);
      return true;
    } catch { return false; }
  }

  private supportsNativeHistory(): boolean {
    return this.historyCapability !== "unsupported" && this.protocol.hasMethod("ClientRequest", "thread/turns/list") && this.protocol.hasMethod("ClientRequest", "thread/items/list");
  }

  private async negotiateHistoryCapability(): Promise<void> {
    // After a queue method refusal, check stable history independently. A
    // working native queue avoids a cold scan.
    if (this.queueCapability !== "unsupported" || !this.supportsNativeHistory()) return;
    try {
      await this.rpc("thread/turns/list", { threadId: this.identity.threadId, limit: 1, itemsView: "notLoaded" }, Math.min(250, this.requestTimeoutMs), true);
      this.historyCapability = "supported";
    } catch (error) {
      if (error instanceof NativeQueueProtocolRefusal && error.code === -32601) this.historyCapability = "unsupported";
      // Transport and permission faults leave capability unknown. Canonical
      // history must still refuse uncertain delivery evidence in that state.
    }
  }

  /**
   * Injection capability comes from the selected executable's pinned schema.
   *
   * There is no read-only way to ask whether `thread/inject_items` exists: the
   * method's only form is the mutating one, and calling it to find out would
   * write into the operator's thread. The pin admits the method and the
   * authoritative correction comes from the call
   * site, where a method-not-found flips this to `unsupported` for good and
   * re-advertises the capability so the composer stops offering the action.
   *
   * An executable without a reviewed schema is refused before thread startup.
   */
  private resolveInjectCapability(): void {
    if (this.injectCapability === "unsupported") return;
    this.injectCapability = this.protocol.hasMethod("ClientRequest", "thread/inject_items") ? "supported" : "unsupported";
  }

  private async initializeNativeQueue(): Promise<void> {
    this.resolveInjectCapability();
    if (!this.supportsNativeHistory()) { if (this.protocolVersion) this.queueCapability = "unsupported"; return; }
    const queue = new NativeCodexQueue({ rpc: (method, params, timeout) => {
      if (!this.writerFenceAllowsActuation() || this.dead || this.releasing || this.released) {
        throw new StructuredSendRefusedError("native queue writer is unavailable");
      }
      return this.rpc(method, params, timeout, true);
    } }, this.identity.threadId, { timeoutMs: this.requestTimeoutMs, pageSize: 1, maxPages: 2000 });
    try { await queue.refresh(); }
    catch (error) { queue.dispose(); this.queueCapability = error instanceof NativeQueueProtocolRefusal && error.code === -32601 ? "unsupported" : "unknown"; return; }
    this.queueCapability = "supported";
    this.nativeQueue = {
      queue,
      prepare: async (entry, version) => {
        if (version.images.length && this.imageInputSupport !== "supported") throw new StructuredSendRefusedError("image input capability is unavailable");
        const video = await this.videoInputItems(version.text);
        return [
          ...version.images.map(image => ({ type: "localImage" as const, path: this.resolveImagePath(image) })),
          { type: "text", text: await encodeCodexStructuredUserText(version.text,
            version.images.length || video.length ? version.contentDigest : undefined, version.selectedContext, version.origin ?? { kind: "operator" },
            codexDeliveryDedup(nativeQueueDeliveryKey(entry.entryId, version.revision))) },
          ...video,
        ];
      },
      evidence: (entry) => this.nativeQueueEvidence(entry),
      evidenceBatch: async (entries) => {
        const history = await this.readNativeQueueHistory(entries);
        return Promise.all(entries.map(entry => this.nativeQueueEvidence(entry, history)));
      },
      sendWithdrawn: async (entry, expectedTurnId) => {
        if (!this.writerFenceAllowsActuation() || this.dead || this.releasing || this.released) throw new StructuredSendRefusedError("native queue writer is unavailable");
        if (this.activeTurnId !== expectedTurnId || this.hasBlockingAttention()) throw new StructuredSendRefusedError("stale-turn or blocking attention");
        const version = entry.versions.find(v => v.revision === entry.revision);
        if (!version?.input) throw new StructuredSendRefusedError("native queue input is unavailable");
        const result = await this.rpc(expectedTurnId === null ? "turn/start" : "turn/steer", {
          threadId: this.identity.threadId, input: version.input, clientUserMessageId: entry.clientUserMessageId,
          ...(expectedTurnId === null ? {} : { expectedTurnId }),
        }, this.requestTimeoutMs, true);
        const turnId = turnIdFromResult(result, expectedTurnId === null ? "turn/start" : "turn/steer");
        if (expectedTurnId !== null && turnId !== expectedTurnId) throw new Error("native steer returned a different turn identity");
        /* As in `send`: the next input must see this turn before Codex
           announces it, or it would count as opening a turn of its own. */
        if (expectedTurnId === null && !this.turnBoundaries.some(event => event.kind === "turn-ended" && event.turnId === turnId)) {
          this.activeTurnId = turnId;
          this.selectModel(this.currentImageModel());
          this.notifyStateListeners();
        }
        return { turnId };
      },
    };
    this.notifyStateListeners();
  }

  /** Cold resume can leave the native queue retained but paused. Resume
      its observed head through Codex's atomic idle start; never re-add input.
      Naming the observed submission also prevents a concurrent auto-dispatch
      from making this request consume the next entry instead. */
  private async recoverIdleNativeQueue(): Promise<void> {
    const queue = this.nativeQueue?.queue;
    const snapshot = queue?.read();
    const head = snapshot && !snapshot.stale ? snapshot.items?.[0] : null;
    if (!queue || !head || !this.idleQueueRecoveryAllowed()) return;
    try {
      await queue.start(head.id, () => {
        /* NativeCodexQueue invokes this synchronously in its final microtask,
           immediately before calling the transport. Recheck facts that may
           have changed since the observed head and idle snapshot. */
        if (!this.idleQueueRecoveryAllowed()) throw new NativeQueueNotSubmittedError("thread/queue/start", queue.threadId);
      });
    } catch (error) {
      if (error instanceof NativeQueueNotSubmittedError) return;
      // Auto-dispatch may win after the snapshot. An authoritative refusal
      // needs a fresh observation of that race; other faults fail adoption.
      // An uncertain write is never retried.
      if (error instanceof NativeQueueProtocolRefusal) {
        const current = await queue.refresh();
        if (this.activeTurnId || (!current.stale && current.items && !current.items.some(item => item.id === head.id))) return;
      }
      throw error;
    }
  }

  private idleQueueRecoveryAllowed(): boolean {
    const facts = this.agentControlState();
    return facts.status === "idle" && facts.idle && facts.turnId === null && !this.hasBlockingAttention();
  }

  private async readDeliveryHistory(clientIds: string[], timeoutMs = this.requestTimeoutMs,
    accept?: (history: Extract<CodexDeliveryHistoryResult, {state: "observed"}>) => boolean): Promise<CodexDeliveryHistoryResult> {
    if (!this.identity.path) await this.recoverIdentityPath();
    if (!this.identity.path) return {state: "unknown", reason: "identity"};
    return readCodexDeliveryHistory((method, params, timeout) => this.rpc(method, params, timeout, true),
      {threadId: this.identity.threadId, path: this.identity.path},
      {deadlineAt: Date.now() + timeoutMs, sortDirection: "desc", itemsPerPage: 1,
        maxPages: DELIVERY_HISTORY_PAGES, maxBytes: DELIVERY_HISTORY_BYTES}, clientIds, accept);
  }

  /** thread/start and thread/resume may answer without a transcript path (it is
      nullable). The thread's own read names it; without one every canonical
      history read is blocked, so a consumed native-queue entry never gets its
      proof. A failed read leaves the identity as it was and is retried. */
  private async recoverIdentityPath(): Promise<void> {
    try {
      const path = stringField(record(record(await this.rpc("thread/read", { threadId: this.identity.threadId }, this.requestTimeoutMs, true))?.thread), "path");
      if (path && !this.identity.path) this.identity.path = path;
    } catch (error) {
      console.warn("[codex host] the thread's transcript path is unavailable", { threadId: this.identity.threadId, error: safeError(error) });
    }
  }

  private async nativeQueueEvidence(entry: NativeQueueRecord, snapshot?: CodexDeliveryHistoryResult) {
    if (entry.binding.threadId !== this.identity.threadId) return null;
    const history = snapshot ?? await this.readNativeQueueHistory([entry], true);
    // A successful canonical read takes precedence over retained notifications,
    // including absence or conflicting input for this exact client identity.
    // Keep delayed-receipt recovery from the durable ledger when RPCs fail;
    // invalid history or a different thread identity never enables that fallback.
    if (history.state === "unknown" && (history.reason === "transport" || history.reason === "deadline")) {
      // Retained events belong to this writer's view. A canonical proof can
      // still settle a delayed receipt after the writer has handed over.
      if (this.ledgerFailed || this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) return null;
      const proof = this.nativeQueueProof(entry, this.nativeQueueEventHistory());
      await this.eventSync.through();
      if (this.ledgerFailed || this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) return null;
      return proof;
    }
    return this.nativeQueueProof(entry, history);
  }

  private async readNativeQueueHistory(entries: NativeQueueRecord[], stopAtMatch = false): Promise<CodexDeliveryHistoryResult> {
    const history = await this.readDeliveryHistory(entries.map(entry => entry.clientUserMessageId), this.requestTimeoutMs,
      candidate => {
        const observedClientIds = new Set<string>();
        for (const turn of candidate.turns) for (const item of turn.items) {
          if (item.type === "userMessage" && typeof item.clientId === "string") observedClientIds.add(item.clientId);
        }
        let proven = false;
        for (const entry of entries) {
          if (entry.binding.threadId !== this.identity.threadId || !observedClientIds.has(entry.clientUserMessageId)) continue;
          const proof = this.nativeQueueProof(entry, candidate);
          if (proof) {
            this.validateNativeQueueEventEvidence(proof);
            proven = true;
          } else this.rejectNativeQueueEventEvidence(entry, candidate);
        }
        return proven || (stopAtMatch && observedClientIds.has(entries[0]!.clientUserMessageId));
      });
    if (history.state === "complete") {
      for (const entry of entries) {
        const proof = this.nativeQueueProof(entry, history);
        if (proof) this.validateNativeQueueEventEvidence(proof);
        else this.rejectNativeQueueEventEvidence(entry, history);
      }
    }
    return history;
  }

  private rejectNativeQueueEventEvidence(entry: NativeQueueRecord,
    history: Extract<CodexDeliveryHistoryResult, { state: "observed" | "complete" }>): void {
    if (entry.binding.threadId !== this.identity.threadId || this.nativeQueueRejectionCapacityReached) return;
    const identities = new Set([...this.nativeQueueObservedItems, ...this.nativeQueueCanonicalItems]
      .filter(([, clientId]) => clientId === entry.clientUserMessageId).map(([key]) => key));
    // The canonical item may precede its notification entirely.
    for (const turn of history.turns) for (const item of turn.items) {
      if (item.type !== "userMessage") continue;
      if (item.clientId !== entry.clientUserMessageId) continue;
      identities.add(this.nativeQueueItemIdentity(turn.id, item.id, item.clientId));
    }
    let rejected = false;
    for (const key of identities) {
      if (this.nativeQueueRejectedItems.has(key)) continue;
      this.nativeQueueCanonicalItems.delete(key);
      // Never evict a rejection and thereby make its replay eligible. Once
      // the bounded set fills, this host requires canonical proof for all items.
      if (this.nativeQueueRejectedItems.size >= NATIVE_QUEUE_EVENT_PROOF_LIMIT) this.nativeQueueRejectionCapacityReached = true;
      else this.nativeQueueRejectedItems.add(key);
      rejected = true;
    }
    if (!rejected || this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) return;
    this.emit({ kind: "native-queue-changed", threadId: this.identity.threadId, evidenceRejectedFor: entry.clientUserMessageId });
  }

  private nativeQueueItemIdentity(turnId: string, itemId: string, clientId: string): string {
    return JSON.stringify([this.identity.threadId, turnId, itemId, clientId]);
  }

  private validateNativeQueueEventEvidence(proof: NonNullable<ReturnType<CodexAppServerHost["nativeQueueProof"]>>): void {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) return;
    const key = this.nativeQueueItemIdentity(proof.turnId, proof.itemId, proof.clientUserMessageId);
    this.nativeQueueRejectedItems.delete(key);
    this.nativeQueueCanonicalItems.delete(key);
    this.nativeQueueCanonicalItems.set(key, proof.clientUserMessageId);
    if (this.nativeQueueCanonicalItems.size > NATIVE_QUEUE_EVENT_PROOF_LIMIT) {
      this.nativeQueueCanonicalItems.delete(this.nativeQueueCanonicalItems.keys().next().value!);
    }
  }

  private nativeQueueEventHistory(): CodexDeliveryHistoryResult {
    if (!this.identity.path) return { state: "unknown", reason: "identity" };
    const turns: Extract<CodexDeliveryHistoryResult, { state: "observed" }>["turns"] = [];
    for (const event of (this.eventWindowReleased ? this.storedEvents() : this.events).slice(-NATIVE_QUEUE_EVENT_PROOF_LIMIT).reverse()) {
      if (event.kind !== "item" || event.phase !== "completed" || !event.turnId) continue;
      if (event.codexItemIdentity?.threadId !== this.identity.threadId || event.codexItemIdentity.turnId !== event.turnId) continue;
      const item = record(event.item);
      if (item?.type !== "userMessage" || !stringField(item, "id") || !stringField(item, "clientId")
        || !Array.isArray(item.content) || !item.content.every(part => record(part))) continue;
      const key = this.nativeQueueItemIdentity(event.turnId, item.id as string, item.clientId as string);
      if (this.nativeQueueRejectedItems.has(key)) continue;
      if (this.nativeQueueRejectionCapacityReached
        || this.nativeQueueRequiresCanonicalValidation && !this.nativeQueueCanonicalItems.has(key)) continue;
      turns.push({ id: event.turnId, itemsView: "full", items: [{ ...item, id: item.id as string, type: "userMessage" }] });
    }
    // Only a positive, exact payload match is evidence. Missing, started and
    // conflicting items leave the original operation owed to reconciliation.
    return { state: "observed", identity: { threadId: this.identity.threadId, path: this.identity.path }, turns, pages: [], bytes: 0 };
  }

  private nativeQueueProof(entry: NativeQueueRecord, history: CodexDeliveryHistoryResult) {
    if (entry.binding.threadId !== this.identity.threadId || !this.identity.path) return null;
    const targetHistory = history.state !== "complete" && history.state !== "observed" ? history : { ...history,
      turns: history.turns.map(turn => ({ ...turn, items: turn.items.filter(item => item.type === "userMessage" && item.clientId === entry.clientUserMessageId) }))
        .filter(turn => turn.items.length > 0),
    };
    for (const version of entry.versions) {
      if (!version.input || (entry.dispatchedRevision !== null && entry.dispatchedRevision !== version.revision)) continue;
      const normalizedHistory = targetHistory.state !== "complete" && targetHistory.state !== "observed" ? targetHistory : {
        ...targetHistory,
        turns: targetHistory.turns.map(turn => ({ ...turn, items: turn.items.map(item =>
          item.type === "userMessage" && item.clientId === entry.clientUserMessageId
            ? { ...item, content: normalizeNativeQueueObservation(version, item.content as NativeQueueInput[]) ?? item.content } : item) })),
      };
      const found = findCodexHistoryDelivery(normalizedHistory, { clientId: entry.clientUserMessageId, content: version.input, turnId: entry.dispatchedTurnId ?? null });
      if (found.state === "found") return { threadId: found.identity.threadId, clientUserMessageId: entry.clientUserMessageId,
        revision: version.revision, turnId: found.turnId, itemId: found.item.id, input: version.input };
    }
    return null;
  }

  private readonly blockingAttentions = new Set<string>();

  private setAttention(id: string, attention: PendingAttention): void {
    this.attentions.set(id, attention);
    if (attention.isBlocking === false) this.blockingAttentions.delete(id);
    else this.blockingAttentions.add(id);
  }

  private deleteAttention(id: string): void {
    this.attentions.delete(id);
    this.blockingAttentions.delete(id);
  }

  private clearAttentions(): void {
    this.attentions.clear();
    this.blockingAttentions.clear();
  }

  private hasBlockingAttention(): boolean {
    return this.blockingAttentions.size > 0;
  }

  private prepareDelivery(normalized: ReturnType<typeof normalizeQueueEntry>): QueueEntry {
    if (normalized.content.images.length) {
      const support = !this.activeTurnId && normalized.runtime?.model && this.modelCatalog !== null
        ? modelSupportsImageInput(this.modelCatalog, normalized.runtime.model) ? "supported" : "unsupported"
        : this.imageInputSupport;
      if (support === "unsupported") {
        throw new Error("The selected Codex model does not advertise image input through app-server.");
      }
      if (support !== "supported") {
        throw new Error("Codex image capability discovery is temporarily unavailable; retry shortly.");
      }
    }
    const entry: QueueEntry = {
      id: normalized.id,
      text: normalized.content.text,
      content: normalized.content,
      contentDigest: normalized.contentDigest,
      ...(normalized.expectedTurnId !== undefined ? { expectedTurnId: normalized.expectedTurnId } : {}),
      ...(normalized.runtime ? { runtime: normalized.runtime } : {}),
      ...(normalized.selectedContext ? { selectedContext: normalized.selectedContext } : {}),
      ...(normalized.origin ? { origin: normalized.origin } : {}),
    };
    if (!entry.id) throw new Error("queue entry id is required");
    return entry;
  }

  async steer(entry: QueueEntry, firstDispatch?: FirstDispatchEvidence, authorizeDispatch?: () => void) {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new StructuredSendRefusedError("dead-host");
    }
    const normalized = normalizeQueueEntry(entry);
    if (normalized.content.images.length && this.imageInputSupport === "unknown") await this.refreshImageInputSupport();
    entry = this.prepareDelivery(normalized);
    const confirmed = await this.confirmedDelivery(entry, firstDispatch?.firstDispatch === true
      && firstDispatch.operationId === entry.id && Boolean(firstDispatch.writerClaim));
    if (confirmed && "turnId" in confirmed) return { turnId: confirmed.turnId, observe: () => this.eventSync.acknowledge("landed" as const) };
    const currentTurn = this.activeTurnId;
    if (!currentTurn) throw new StructuredSendRefusedError("no active turn to steer");
    if (entry.expectedTurnId !== undefined && entry.expectedTurnId !== currentTurn) {
      throw new StructuredSendRefusedError("stale-turn");
    }
    if (this.hasBlockingAttention()) throw new StructuredSendRefusedError("blocking attention must be answered before steering");
    const video = await this.videoInputItems(normalized.content.text);
    const input = [
      ...normalized.content.images.map(image => ({ type: "localImage", path: this.resolveImagePath(image) })),
      { type: "text", text: await encodeCodexStructuredUserText(normalized.content.text,
        normalized.content.images.length > 0 || video.length > 0 ? normalized.contentDigest : undefined,
        normalized.selectedContext, normalized.origin, codexDeliveryDedup(normalized.id)) },
      ...video,
    ];
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new StructuredSendRefusedError("stale-generation");
    }
    if (this.activeTurnId !== currentTurn) throw new StructuredSendRefusedError("stale-turn");
    if (this.hasBlockingAttention()) throw new StructuredSendRefusedError("blocking attention must be answered before steering");
    authorizeDispatch?.();
    const result = await this.rpc("turn/steer", {
      threadId: this.identity.threadId, expectedTurnId: currentTurn, input, clientUserMessageId: entry.id,
    });
    const turnId = turnIdFromResult(result, "turn/steer");
    const observed = this.confirmedDeliveries.get(entry.id);
    if (observed) {
      this.confirmedReceipt(entry, observed);
      observed.receipt = { outcome: "steered", turnId };
      return { turnId, observe: () => this.eventSync.acknowledge("landed" as const) };
    }
    let resolve!: (value: "landed" | "dropped" | "unknown") => void;
    const promise = new Promise<"landed" | "dropped" | "unknown">(r => { resolve = r; });
    this.pendingSteers.set(entry.id, { entry, turnId, promise, resolve });
    // Notifications may have preceded the acknowledgement on the same stream.
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      this.pendingSteers.delete(entry.id);
      resolve("unknown");
    } else if (this.terminatedTurnIds.has(turnId)) {
      void this.settleEndedSteers(turnId);
    }
    return { turnId, observe: async () => this.eventSync.acknowledge(await promise) };
  }

  private async settleEndedSteers(turnId: string): Promise<void> {
    for (const [id, pending] of this.pendingSteers) {
      if (pending.turnId !== turnId) continue;
      let outcome: "landed" | "dropped" | "unknown" = "unknown";
      try {
        if (!this.dead && !this.releasing && !this.released && this.writerFenceAllowsActuation()) {
          outcome = await rolloutConfirmedDelivery(this.identity.path, pending.entry) ? "landed" : "dropped";
        }
      } catch { /* An unreadable history proves neither delivery nor absence. */ }
      if (this.pendingSteers.get(id) !== pending) continue;
      this.pendingSteers.delete(id);
      pending.resolve(outcome);
    }
  }

  async send(entry: QueueEntry, firstDispatch?: FirstDispatchEvidence, authorizeDispatch?: () => void, observeTiming?: DeliveryTimingObserver): Promise<DeliveryReceipt> {
    const refill = this.dead || this.releasing || this.released ? undefined : this.refillEventWindow();
    if (refill) await refillBeforeSend(refill, "codex");
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      return { outcome: "rejected", reason: "dead-host" };
    }
    const normalized = normalizeQueueEntry(entry);
    const sending = this.sendingDeliveries.get(normalized.id);
    if (sending) {
      if (sending.contentDigest !== normalized.contentDigest) {
        throw new Error("Codex queue entry id belongs to a different payload");
      }
      return sending.promise;
    }
    // Claim the delivery before any history/image read can yield. Confirmation
    // alone cannot fence overlapping launch retries: both can observe absence
    // before either turn/start has written the recipient's first user record.
    let resolve!: (receipt: DeliveryReceipt) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<DeliveryReceipt>((fulfill, fail) => { resolve = fulfill; reject = fail; });
    this.sendingDeliveries.set(normalized.id, { contentDigest: normalized.contentDigest, promise });
    void this.sendOnce(normalized, firstDispatch, authorizeDispatch, observeTiming)
      .then(receipt => this.eventSync.acknowledge(receipt)).then(resolve, reject);
    try {
      return await promise;
    } finally {
      if (this.sendingDeliveries.get(normalized.id)?.promise === promise) {
        this.sendingDeliveries.delete(normalized.id);
      }
    }
  }

  private async sendOnce(entry: QueueEntry, firstDispatch?: FirstDispatchEvidence, authorizeDispatch?: () => void, observeTiming?: DeliveryTimingObserver): Promise<DeliveryReceipt> {
    const mark = (name: DeliveryTimingMark) => { try { observeTiming?.(name); } catch { /* Observation only. */ } };
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      return { outcome: "rejected", reason: "dead-host" };
    }
    const normalized = normalizeQueueEntry(entry);
    mark("codex-prepare");
    if (normalized.content.images.length && this.imageInputSupport === "unknown") await this.refreshImageInputSupport();
    entry = this.prepareDelivery(normalized);
    mark("codex-confirmed-read");
    const confirmed = await this.confirmedDelivery(entry, firstDispatch?.firstDispatch === true
      && firstDispatch.operationId === entry.id && Boolean(firstDispatch.writerClaim));
    mark("codex-confirmed");
    if (confirmed) return confirmed;
    const currentTurn = this.activeTurnId;
    if (entry.expectedTurnId !== undefined && entry.expectedTurnId !== currentTurn) {
      return { outcome: "rejected", reason: "stale-turn" };
    }
    /* Videos the message names: the Video Understanding instruction, or key
       frames, audio and a note (videoInput.ts). After the marked text, so the
       marker stays first; the digest then proves the payload. */
    const video = await this.videoInputItems(normalized.content.text);
    const input = [
      ...normalized.content.images.map((image) => ({ type: "localImage", path: this.resolveImagePath(image) })),
      {
        type: "text",
        text: await encodeCodexStructuredUserText(
          normalized.content.text,
          normalized.content.images.length > 0 || video.length > 0 ? normalized.contentDigest : undefined,
          /* Persist the selected card before dispatch; the rollout carries
             its immutable handle for tools and the transcript badge. */
          normalized.selectedContext,
          /* The compact marker retains origin; its record holds the sender. */
          normalized.origin,
          codexDeliveryDedup(normalized.id),
        ),
      },
      ...video,
    ];
    mark("codex-input-ready");
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new StructuredSendRefusedError("stale-generation");
    }
    if (this.activeTurnId !== currentTurn) throw new StructuredSendRefusedError("stale-turn");
    authorizeDispatch?.();
    if (currentTurn) {
      if (this.hasBlockingAttention()) throw new StructuredSendRefusedError("blocking attention must be answered before steering");
      try {
        mark("codex-rpc-start");
        const result = await this.rpc("turn/steer", {
          threadId: this.identity.threadId,
          expectedTurnId: currentTurn,
          input,
          clientUserMessageId: entry.id,
        });
        mark("codex-rpc-end");
        return this.awaitDeliveryConfirmation(entry, {
          outcome: "steered",
          turnId: turnIdFromResult(result, "turn/steer"),
        });
      } catch (error) {
        if (/expectedTurnId|active turn|stale/i.test(safeError(error))) {
          return { outcome: "rejected", reason: "stale-turn" };
        }
        throw error;
      }
    }
    const profile = codexTurnProfile(entry.runtime, { model: this.requestedModel, effort: this.effort }, this.modelCatalog);
    mark("codex-rpc-start");
    const result = await this.rpc("turn/start", {
      threadId: this.identity.threadId,
      ...profile,
      input,
      clientUserMessageId: entry.id,
    });
    mark("codex-rpc-end");
    const turnId = turnIdFromResult(result, "turn/start");
    if (typeof profile.model === "string") this.requestedModel = profile.model;
    this.activeTurnId = turnId;
    this.selectModel(this.currentImageModel());
    this.notifyStateListeners();
    return this.awaitDeliveryConfirmation(entry, { outcome: "turn-started", turnId });
  }

  /** Persisted-thread snapshot for materialization evidence: full-history
      hydration first; a paginated thread that refuses it yields the same
      evidence through a metadata-only read plus one ascending full-items
      turns page (#1332). Every other error propagates unchanged so the
      caller's evidence classification stays intact. */
  /** thread/resume with the #1332 fallback: a paginated thread refuses
      full-history resume, so retry with excludeTurns (metadata plus
      live-resume state) and synthesize the persisted turns from the rollout
      on disk — codex 0.151 stubs the pagination API its own deprecation
      notice recommends, so the session store file is the only
      version-independent source. */
  private async resumeThreadTolerantly(params: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.rpc("thread/resume", params);
    } catch (error) {
      if (!hydrationUnsupported(safeError(error))) throw error;
      const resumed = await this.rpc("thread/resume", { ...params, excludeTurns: true });
      const outer = record(resumed) ?? {};
      const thread = record(outer.thread) ?? {};
      const turns = rolloutTurnsFromDisk(stringField(thread, "path") ?? this.identity.path);
      return { ...outer, thread: { ...thread, turns } };
    }
  }

  /** Delivery-scoped native evidence, with the established legacy hydration
      fallback. Every caller names the input it is verifying; native history
      never returns an unbounded full-turn response. Legacy windows stay
      first/latest as before, and the returned turns are oldest-first. */
  private async readThreadForDelivery(clientId: string, window: "first" | "latest", timeoutMs?: number): Promise<unknown> {
    if (this.supportsNativeHistory() && this.identity.path) {
      const history = await this.readDeliveryHistory([clientId], timeoutMs);
      if (history.state === "complete" || history.state === "observed") return { thread: { id: history.identity.threadId, path: history.identity.path,
        turns: [...history.turns].reverse() } };
      if (history.state === "unknown") {
        if (history.reason === "not-materialized") {
          throw new Error("Codex thread is not materialized yet before first user message");
        }
        throw new Error(`Codex canonical history is unavailable: ${history.reason}`);
      }
    }
    try {
      return await this.rpc("thread/read", {
        threadId: this.identity.threadId,
        includeTurns: true,
      }, timeoutMs);
    } catch (error) {
      if (!hydrationUnsupported(safeError(error))) throw error;
      const result = await this.rpc("thread/read", { threadId: this.identity.threadId }, timeoutMs);
      const thread = record(record(result)?.thread) ?? {};
      const persisted = rolloutTurnsFromDisk(stringField(thread, "path") ?? this.identity.path);
      const turns = window === "first" ? persisted.slice(0, 64) : persisted.slice(-64);
      return { thread: { ...thread, turns } };
    }
  }

  async sessionMaterializationEvidence(clientMessageId: string): Promise<SessionMaterializationEvidence> {
    let result: unknown;
    try {
      result = await this.readThreadForDelivery(clientMessageId, "first");
    } catch (error) {
      const reason = safeError(error);
      if (/not materialized yet/i.test(reason) && /before first user message/i.test(reason)) {
        /* Codex 0.151 keeps giving this answer for threads whose rollout is
           already on disk with the confirmed first message in it. The rollout
           IS the session store, so it outranks the engine's claim (#1332). */
        const persistedOnDisk = rolloutTurnsFromDisk(this.identity.path).some((turn) =>
          Array.isArray(turn.items)
          && turn.items.some((item) => stringField(item, "clientId") === clientMessageId));
        if (persistedOnDisk) return { state: "materialized" };
        const confirmed = this.confirmedDeliveries.get(clientMessageId);
        const turnId = confirmed?.receipt.outcome !== "rejected"
          ? confirmed?.receipt.turnId ?? null
          : null;
        const terminal = turnId
          ? this.turnBoundaries.findLast((event): event is Extract<RuntimeEvent, { kind: "turn-ended" }> =>
            event.kind === "turn-ended" && event.turnId === turnId)
          : null;
        /* Fresh Codex threads are in-memory placeholders until their first
           turn persists a rollout. During a live turn this response is a
           pending state. Once that same turn has ended, the app-server has
           supplied the decisive contradiction: it accepted and completed the
           first message while its session store still has no first message. */
        if (terminal) {
          return {
            state: "failed",
            reason: terminal.status === "completed"
              ? "Codex app-server completed the confirmed first turn without materializing its session"
              : `Codex app-server ended the confirmed first turn as ${terminal.status} without materializing its session`,
          };
        }
        return {
          state: "absent",
          reason: "Codex app-server has not materialized the confirmed first message yet",
        };
      }
      if (/thread\/read timed out/i.test(reason)) {
        return { state: "unavailable", reason };
      }
      if (reason.startsWith("Codex app-server request failed:")) {
        return /(?:thread|conversation).*(?:not found|unknown|does not exist)/i.test(reason)
          ? { state: "failed", reason }
          : { state: "unavailable", reason };
      }
      throw error;
    }
    let persistedIdentity: CodexThreadIdentity;
    try {
      persistedIdentity = threadFromResult(result, "thread/read");
    } catch (error) {
      return { state: "failed", reason: safeError(error) };
    }
    if (persistedIdentity.threadId !== this.identity.threadId) {
      return { state: "failed", reason: "Codex app-server read back a different session identity" };
    }
    if (!persistedIdentity.path || persistedIdentity.path !== this.identity.path) {
      return { state: "failed", reason: "Codex app-server did not confirm the canonical transcript path" };
    }
    /* Codex 0.151 can answer the hydrated read successfully while omitting
       `thread.turns` entirely, so an empty reply is not absence evidence —
       the rollout on disk decides before absent is ever reported (#1332). */
    const turnHoldsFirstMessage = (turn: JsonObject): boolean =>
      Array.isArray(turn.items)
      && turn.items.some((item) => stringField(item, "clientId") === clientMessageId);
    const persistedFirstMessage = resumedTurns(result).some(turnHoldsFirstMessage)
      || rolloutTurnsFromDisk(this.identity.path).some(turnHoldsFirstMessage);
    return persistedFirstMessage
      ? { state: "materialized" }
      : { state: "absent", reason: "Codex app-server did not read back the confirmed first message" };
  }

  /**
   * Native history injection (#1560): `thread/inject_items`, the one
   * app-server write that appends model-visible input to a thread WITHOUT
   * interrupting the running turn and without starting a new one.
   *
   * Idle history placement is supported. The app-server RPC has no turn fence,
   * so a request while a turn is running is refused before the write rather
   * than claiming placement the writer cannot bind to that turn.
   *
   * Three properties make this safe to run as a durable operation:
   *
   * - **The engine does not deduplicate.** A repeated request writes a second
   *   record, which the prior probe observed directly. So the canonical
   *   transcript is scanned for this operation's dedup marker BEFORE the
   *   mutating request, and a hit returns that insertion instead of making
   *   another one.
   * - **The acknowledgement is empty.** `{}` proves the idle history request
   *   was accepted and nothing more. The insertion has to be read back out of
   *   canonical history before it is called observed.
   * - **Injection is not a send.** Nothing here falls back to `turn/steer`,
   *   `turn/start` or `turn/interrupt`. A host that cannot inject says so and
   *   the operation fails with that reason; it is never quietly delivered as
   *   something the operator did not ask for.
   */
  async inject(request: RuntimeInjectRequest, authorizeDispatch?: () => void): Promise<RuntimeInjectOutcome> {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new StructuredInjectError("Codex app-server host is unavailable", "refused");
    }
    if (request.threadId && request.threadId !== this.identity.threadId) {
      throw new StructuredInjectError("injection target thread is not the thread this host owns", "refused");
    }
    if (this.injectCapability === "unsupported") {
      throw new StructuredInjectError("this Codex app-server does not support history injection", "refused");
    }
    /* An unanswered approval owns the thread's input. Injecting underneath it
       is the same hazard steering has, and is refused the same way. */
    if (this.hasBlockingAttention()) {
      throw new StructuredInjectError("blocking attention must be answered before injecting context", "refused");
    }
    /* The caller's fence, re-evaluated at actuation because the turn axis can
       move between admission and here. `undefined` accepts either placement. */
    if (request.expectedTurnId !== undefined && request.expectedTurnId !== this.activeTurnId) {
      throw new StructuredInjectError("stale-turn", "refused");
    }
    const dedup = codexDeliveryDedup(request.operationId);
    const entry: QueueEntry = { id: request.operationId, text: request.text, contentDigest: request.contentDigest };
    /* Canonical lookup precedes insertion. A payload mismatch under the same
       operation id throws out of here, which is what keeps one durable key
       bound to one payload for ever.

       Classified as REFUSED, and the wrapper is the whole point: this runs
       BEFORE the request, so whatever it throws — an unreadable transcript, a
       payload that does not match the one this key already carries — is a
       failure in which `thread/inject_items` provably was never called. Left
       unwrapped it reached the caller as a plain error and was reported
       "issued, outcome unverified", which is untrue, and `uncertain` is
       absorbing: retry is refused for this kind and the row is not editable, so
       the operation stranded with nothing the operator could do. On the
       `failed` path the wording is true and Edit comes back. */
    let already;
    try {
      already = await rolloutConfirmedDelivery(this.identity.path, entry);
    } catch (error) {
      throw new StructuredInjectError(safeError(error), "refused");
    }
    if (already) {
      /* Already in the transcript, so the evidence phase has nothing left to
         wait for and answers immediately. */
      return { placement: "history", turnId: null, observe: async () => true };
    }
    // The canonical read yielded. Recheck ownership and the turn immediately
    // before the write, so a successor cannot inherit this admitted operation.
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new StructuredInjectError("stale-generation", "refused");
    }
    if (request.expectedTurnId !== undefined && request.expectedTurnId !== this.activeTurnId) {
      throw new StructuredInjectError("stale-turn", "refused");
    }
    if (this.hasBlockingAttention()) {
      throw new StructuredInjectError("blocking attention must be answered before injecting context", "refused");
    }
    /* Read once, before the write, so the placement reported afterwards is the
       one the request was actually issued against rather than whatever the turn
       axis drifted to while the insertion was being observed. */
    const turnAtActuation = this.activeTurnId;
    /* The native RPC has no expected-turn parameter. It can guarantee idle
       history placement, including an explicit null idle fence, but cannot
       bind the write to a live turn. Refuse with a specific admission reason
       before any bytes leave the host. */
    if (turnAtActuation !== null) {
      throw new StructuredInjectError(LIVE_CONTEXT_PLACEMENT_UNAVAILABLE, "refused");
    }
    const items = [{
      type: "message",
      role: "user",
      content: [{
        type: "input_text",
        /* The SAME structured-user envelope an ordinary send writes, so the
           injected record is recognisably ours, keeps its authorship and its
           selected-card reference, and — through `dedup` — is findable in the
           rollout by the scan above. That marker is the whole idempotency
           story here, because the engine supplies none. */
        text: await encodeCodexStructuredUserText(
          request.text,
          undefined,
          request.selectedContext,
          request.origin ?? { kind: "operator" },
          dedup,
        ),
      }],
    }];
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new StructuredInjectError("stale-generation", "refused");
    }
    if (this.activeTurnId !== turnAtActuation) throw new StructuredInjectError("stale-turn", "refused");
    // The metadata write above yielded; the caller's seat, account and drain
    // authority must still hold at the native write boundary.
    authorizeDispatch?.();
    if (this.hasBlockingAttention()) {
      throw new StructuredInjectError("blocking attention must be answered before injecting context", "refused");
    }
    try {
      await this.rpc("thread/inject_items", { threadId: this.identity.threadId, items });
    } catch (error) {
      const message = safeError(error);
      if (error instanceof NativeQueueProtocolRefusal && error.code === -32601) {
        this.injectCapability = "unsupported";
        this.setSessionStatus(this.engineStatus, this.activeFlags);
        throw new StructuredInjectError("this Codex app-server does not support history injection", "refused");
      }
      /* A transport failure after the request left is NOT a refusal: the
         insertion may have landed. It is reported unverified so the caller
         terminalizes it as unknown rather than offering a second write. */
      throw new StructuredInjectError(message, injectionRefusalIsProven(error) ? "refused" : "unverified");
    }
    const placement = turnAtActuation ? "pending-input" as const : "history" as const;
    /* The acknowledgement returns NOW. Reading the insertion back is a separate
       phase the caller runs on its own schedule, because the active path's
       evidence does not exist until the turn reaches its next model request. */
    return {
      placement,
      turnId: turnAtActuation,
      observe: () => this.observeInjectedItem(entry, turnAtActuation),
    };
  }

  /**
   * Waits, bounded, for an injected item to appear in the canonical transcript.
   *
   * This is the whole difference between "the engine accepted the request" and
   * "the input is in the thread". The rollout scan is cached on size and mtime,
   * so a poll over an unchanged file costs a stat; the deadline is what keeps
   * an active injection whose flush never comes from waiting for ever. Coming
   * back false is not a failure — it is the honest "not established yet", and
   * the caller records it as exactly that.
   */
  private async observeInjectedItem(entry: QueueEntry, turnAtActuation: string | null): Promise<boolean> {
    const deadline = Date.now() + this.injectObservationTimeoutMs;
    let wait = INJECT_OBSERVATION_POLL_MS;
    for (;;) {
      if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) return false;
      /* Read the turn BEFORE the scan, so the final scan below happens after
         the turn ended rather than racing the flush that ends with it. */
      const turnEnded = turnAtActuation !== null && this.activeTurnId !== turnAtActuation;
      try {
        if (await rolloutConfirmedDelivery(this.identity.path, entry)) return true;
      } catch {
        /* An unreadable transcript establishes nothing either way, and must not
           turn an insertion that may have landed into a reported failure. */
        return false;
      }
      /* THE TURN THIS JOINED IS OVER. Its pending input was either consumed or
         discarded, and the rollout has been flushed either way — so one more
         scan cannot change, and waiting out the rest of the deadline would only
         delay the verdict. The scan above already ran after the end. */
      if (turnEnded) return false;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, wait));
      /* Backs off toward the ceiling: an active turn can sit in one tool call
         for minutes, and a 150 ms poll held for that long is thousands of stats
         to learn nothing. Found-fast stays fast — the idle flush is immediate,
         so it is seen on the first or second pass. */
      wait = Math.min(wait * 2, INJECT_OBSERVATION_POLL_CEILING_MS);
    }
  }

  async interrupt(turnRef: string): Promise<void> {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new Error("Codex app-server host is unavailable");
    }
    if (!turnRef || this.activeTurnId !== turnRef) throw new Error("active turn fence is stale");
    await this.rpc("turn/interrupt", { threadId: this.identity.threadId, turnId: turnRef });
  }

  /**
   * Turbo's live tier switch (docs/design/turbo-mode.md §2.6). The tier is
   * re-checked against this host's own live catalog before anything is sent,
   * then `thread/settings/update` moves the thread's next turn to it. Nothing
   * restarts. The cut follows the request: a turn awaiting an answer is never
   * cut, and `boundary` waits for every running tool item to finish.
   */
  async setTier(request: RuntimeTierRequest): Promise<RuntimeTierOutcome> {
    if (this.tierRequests >= 8) throw new Error("Codex tier switch queue is full");
    this.tierRequests++;
    const work = this.threadControlTail.catch(() => undefined).then(async () => {
      request.authorizeDispatch?.();
      const previous = this.tierOutcomes.get(request.operationId);
      if (previous) {
        if (previous.tier !== request.serviceTier || previous.cut !== request.cut) throw new Error("tier operation id already names another request");
        return previous.outcome;
      }
      const outcome = await this.applyTier(request);
      this.tierOutcomes.set(request.operationId, { tier: request.serviceTier, cut: request.cut, outcome });
      while (this.tierOutcomes.size > 64) this.tierOutcomes.delete(this.tierOutcomes.keys().next().value!);
      return outcome;
    });
    this.threadControlTail = work;
    try { return await this.eventSync.acknowledge(await work); } finally { this.tierRequests--; }
  }

  private async applyTier(request: RuntimeTierRequest): Promise<RuntimeTierOutcome> {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new Error("Codex app-server host is unavailable");
    }
    if (request.serviceTier !== null) assertCatalogOffersTier(this.modelCatalog, this.currentImageModel(), request.serviceTier, this.tierAccountHome);
    /* A boundary interrupt already sent owns its terminal evidence and its
       continuation. Let the old operation settle before another tier can
       replace the armed record. */
    while (this.armedTierCut?.interrupting) {
      await this.armedSettled;
      request.authorizeDispatch?.();
      if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
        throw new Error("Codex app-server host is unavailable");
      }
    }
    if (this.armedTierCut && this.armedTierCut.operationId !== request.operationId) this.settleArmedTierCut("cancelled");
    /* A live compaction has its own native turn and must settle before tier
       settings or an interrupt can touch the thread. Recheck authority after
       every wait. */
    while (this.pendingCompactions.size) {
      await Promise.allSettled([...this.pendingCompactions.values()].map(item => item.promise));
      request.authorizeDispatch?.();
      if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
        throw new Error("Codex app-server host is unavailable");
      }
    }
    this.echoedServiceTier = null;
    await this.rpc("thread/settings/update", { threadId: this.identity.threadId, serviceTier: request.serviceTier }, this.requestTimeoutMs, true);
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new Error("Codex app-server host is unavailable");
    }
    const echoed = this.echoedServiceTier as { tier: string | null } | null;
    const outcome = { appliedTier: echoed ? echoed.tier : request.serviceTier, echoed: !!echoed };
    if (outcome.appliedTier !== request.serviceTier) return { ...outcome, cut: "none", reason: "the native tier differs from the requested tier; no turn was interrupted" };
    try { request.authorizeDispatch?.(); }
    catch { return { ...outcome, cut: "none", reason: "the switch authority ended; no turn was interrupted" }; }
    const turnId = this.activeTurnId;
    if (request.cut === "none") return { ...outcome, cut: "none" };
    if (!turnId) return { ...outcome, cut: "none", reason: "no turn is running" };
    if (this.hasBlockingAttention()) return { ...outcome, cut: "none", reason: "the turn is waiting for an answer" };
    while (this.pendingCompactions.size) {
      await Promise.allSettled([...this.pendingCompactions.values()].map(item => item.promise));
      request.authorizeDispatch?.();
    }
    await request.beforeCut?.(turnId);
    try { request.authorizeDispatch?.(); }
    catch { return { ...outcome, cut: "none", reason: "the switch authority ended before the cut" }; }
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()
      || this.activeTurnId !== turnId || this.hasBlockingAttention()) return { ...outcome, cut: "none" };
    const busy = [...this.openToolItems.values()].some(itemTurn => itemTurn === turnId);
    if (request.cut === "now" || !busy) {
      await this.rpc("turn/interrupt", { threadId: this.identity.threadId, turnId }, this.requestTimeoutMs, true);
      return { ...outcome, cut: "cut" };
    }
    if (this.armedTierCut?.operationId === request.operationId && this.armedTierCut.turnId === turnId) {
      return { ...outcome, cut: "armed", settled: this.armedSettled! };
    }
    let resolve!: (cut: RuntimeTierCut) => void;
    const settled = new Promise<RuntimeTierCut>(done => { resolve = done; });
    this.armedTierCut = { operationId: request.operationId, turnId, resolve, authorizeDispatch: request.authorizeDispatch };
    this.armedSettled = settled;
    return { ...outcome, cut: "armed", settled };
  }

  /** Withdraw a cut that has not happened; the tier stays set for the next turn. */
  cancelArmedTierCut(operationId: string): boolean {
    if (this.armedTierCut?.operationId !== operationId) return false;
    if (this.armedTierCut.interrupting) return false;
    this.settleArmedTierCut("cancelled");
    return true;
  }

  /** Reconstructed native history survives a Viewer restart and lost RPC acknowledgement. */
  tierCutEvidence(turnId: string): RuntimeTierCut | "armed" | "unknown" {
    if (this.activeTurnId === turnId) return "armed";
    const terminal = this.turnBoundaries.findLast(event => event.kind === "turn-ended" && event.turnId === turnId);
    if (terminal && this.turnBoundaries.some(event => event.kind === "turn-started" && event.seq > terminal.seq)) return "turn-ended";
    return terminal?.kind === "turn-ended" ? terminal.status === "interrupted" ? "cut" : "turn-ended" : "unknown";
  }

  private armedSettled: Promise<RuntimeTierCut> | null = null;

  private settleArmedTierCut(result: RuntimeTierCut): void {
    const armed = this.armedTierCut;
    if (!armed) return;
    this.armedTierCut = null;
    this.armedSettled = null;
    armed.resolve(result);
  }

  private observeToolItem(item: unknown, phase: "started" | "completed", turnId: string | null): void {
    const value = record(item);
    const id = stringField(value, "id");
    const type = stringField(value, "type");
    if (!id || !type || !TIER_CUT_TOOL_ITEMS.has(type)) return;
    if (phase === "started" && turnId) this.openToolItems.set(id, turnId);
    if (phase !== "completed") return;
    this.openToolItems.delete(id);
    const armed = this.armedTierCut;
    if (!armed || armed.turnId !== this.activeTurnId || this.hasBlockingAttention()
      || [...this.openToolItems.values()].some(itemTurn => itemTurn === armed.turnId)) return;
    if (armed.interrupting || this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) return;
    try { armed.authorizeDispatch?.(); } catch { this.settleArmedTierCut("cancelled"); return; }
    /* The boundary: the tool finished and the next inference has not begun. */
    armed.interrupting = true;
    void this.rpc("turn/interrupt", { threadId: this.identity.threadId, turnId: armed.turnId }, this.requestTimeoutMs, true)
      .then(() => { if (this.armedTierCut === armed) this.settleArmedTierCut("cut"); })
      .catch(() => { if (this.armedTierCut === armed) this.settleArmedTierCut("cancelled"); });
  }

  /**
   * Manual context compaction as an engine control (#862). It travels the
   * app-server control channel — `thread/compact/start` for the thread this
   * host owns — so there is no path by which it becomes a user turn: no
   * `turn/start`, no `turn/steer`, no message content anywhere in the request.
   * The promise settles only on a *completed* `contextCompaction` item, so the
   * durable receipt cannot claim success from an accepted request, nor from a
   * compaction that has merely started. `thread/compact/start` takes exactly
   * `{ threadId }` and returns an empty ack, so nothing about the outcome comes
   * back on the request leg.
   */
  async compact(request: RuntimeCompactRequest): Promise<RuntimeCompactOutcome> {
    const existing = this.compactCalls.get(request.operationId);
    if (existing) return existing;
    if (this.compactCalls.size > 0) {
      throw new StructuredCompactError("a compaction is already running on this thread", "refused");
    }
    const work = this.threadControlTail.catch(() => undefined).then(() => this.runCompact(request))
      .then(outcome => this.eventSync.acknowledge(outcome));
    this.threadControlTail = work;
    this.compactCalls.set(request.operationId, work);
    void work.finally(() => { if (this.compactCalls.get(request.operationId) === work) this.compactCalls.delete(request.operationId); }).catch(() => undefined);
    return work;
  }

  private async runCompact(request: RuntimeCompactRequest): Promise<RuntimeCompactOutcome> {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new StructuredCompactError("Codex app-server host is unavailable", "refused");
    }
    if (request.threadId && request.threadId !== this.identity.threadId) {
      throw new StructuredCompactError("compact target thread is not the thread this host owns", "refused");
    }
    /* The boundary refuses a live turn even though admission already fenced it:
       the turn may have started between admission and execution, and compacting
       underneath a running turn is exactly the race this control must not run. */
    if (this.activeTurnId) {
      throw new StructuredCompactError("a turn is active; compaction would race it", "refused");
    }
    const existing = this.pendingCompactions.get(request.operationId);
    if (existing) return existing.promise;
    /* One compaction per thread at a time. The delivery queue already holds a
       second request back, so reaching here means something bypassed it — and
       a concurrent `thread/compact/start` would compact the thread twice and
       leave both waiters settling on whichever item arrived first. */
    if (this.pendingCompactions.size > 0) {
      throw new StructuredCompactError("a compaction is already running on this thread", "refused");
    }

    let settle!: PendingCompaction;
    const promise = new Promise<RuntimeCompactOutcome>((resolve, reject) => {
      settle = { promise: undefined as unknown as Promise<RuntimeCompactOutcome>, resolve, reject, timer: undefined };
    });
    settle.promise = promise;
    /* Registered before the request so a compaction the app-server reports
       immediately cannot land in the gap and go unobserved. */
    this.pendingCompactions.set(request.operationId, settle);
    void promise.catch(() => undefined);
    try {
      /* Budgeted like the compaction itself, not like an ordinary call.
         `thread/compact/start` is a mutating method, so the default 30 s
         request budget would fail the whole host — and take the operator's live
         conversation with it — the moment a large thread takes longer than that
         to begin compacting.

         The fence at the far end of this budget is deliberate, not inherited: a
         mutating call whose ack never arrives has left the thread in a state
         this host cannot describe, and every other mutating method here fails
         closed for that reason. Five minutes of silence on an ack that normally
         returns at once is that case. The compaction itself terminalizes
         `unverified` either way. */
      await this.rpc(
        "thread/compact/start",
        { threadId: this.identity.threadId },
        this.compactEvidenceTimeoutMs,
      );
    } catch (error) {
      /* The evidence may have won the race: a compaction the app-server already
         reported is a fact, and a late failure on the request leg must not
         overwrite it. */
      if (this.pendingCompactions.get(request.operationId) !== settle) return promise;
      this.pendingCompactions.delete(request.operationId);
      const message = safeError(error);
      /* A refusal proves nothing was compacted; a request that timed out may
         still have started one, and `thread/compact/start` is registered as
         mutating so the transport says which of the two happened. */
      throw new StructuredCompactError(message, /outcome is uncertain/.test(message) ? "unverified" : "refused");
    }
    if (this.pendingCompactions.get(request.operationId) === settle) {
      settle.timer = setTimeout(() => {
        this.pendingCompactions.delete(request.operationId);
        settle.reject(new StructuredCompactError(
          "Codex compaction evidence did not arrive; the outcome is unverified",
          "unverified",
        ));
      }, this.compactEvidenceTimeoutMs);
    }
    return promise;
  }

  /**
   * Reads one `contextCompaction` item as compaction evidence.
   *
   * The item itself carries no outcome — its whole shape is `{ id, type }` per
   * `ContextCompactionThreadItem` in the app-server schema, and that holds for
   * every such item in the local event ledgers. The lifecycle *phase* is
   * therefore the only signal it offers: `item/started` says a compaction began
   * and `item/completed` says it finished, so only the completed phase settles a
   * waiter. Settling on the first sighting would report `delivered` for a
   * compaction still running and release queued messages into a thread
   * mid-compaction.
   *
   * There is consequently no fast failure signal: a compaction that starts and
   * never completes is caught by `compactEvidenceTimeoutMs` (or sooner by host
   * death), and terminalizes unverified — which is the honest verdict, since
   * nothing on the wire says what became of it.
   *
   * Nor is there anything to correlate on. The item's `id` is minted by the
   * engine and appears for the first time in this notification, so ANY completed
   * compaction on the owned thread settles the waiter — including an
   * auto-compaction that happened to land in the same window, whose id the
   * receipt would then record. Two guards make that window small rather than
   * closed: `compact()` refuses while a turn is active, and the delivery queue
   * holds messages behind an unfinished compaction, so the thread should have no
   * turn running to auto-compact. Recorded as a known limit of `{ id, type }`.
   */
  private acceptCompactionItem(item: unknown, phase: "started" | "completed"): void {
    if (phase !== "completed" || this.pendingCompactions.size === 0) return;
    const compaction = record(item);
    if (!compaction) return;
    this.settlePendingCompactions({ compactionId: stringField(compaction, "id") });
  }

  /**
   * The deprecated `thread/compacted` notification, accepted as a second
   * evidence channel for the thread this host owns.
   *
   * Every `contextCompaction` item observed locally came from auto-compaction
   * *inside a turn*, and a manual `thread/compact/start` runs against an idle
   * thread — nothing available here proves the app-server emits the item
   * lifecycle in that case too. If it only sends this notification, reading the
   * item alone would leave every manual compaction to time out as unverified
   * and the control would never once report success. So the item stays the
   * preferred channel (it is the documented replacement, and it names the
   * compaction), and this one is a corroborating fallback rather than the
   * primary source: whichever arrives first settles the waiters.
   */
  private acceptCompactedNotification(params: JsonObject): void {
    if (this.pendingCompactions.size === 0) return;
    if (stringField(params, "threadId") !== this.identity.threadId) return;
    this.settlePendingCompactions({ compactionId: null });
  }

  /** A host that dies mid-compaction leaves the engine outcome unknown, so the
      waiters reject as `unverified` and terminalize the receipt uncertain. */
  private rejectPendingCompactions(error: Error): void {
    this.settlePendingCompactions(new StructuredCompactError(safeError(error), "unverified"));
  }

  /** One thread compacts once at a time, so every waiter shares the outcome. */
  private settlePendingCompactions(outcome: RuntimeCompactOutcome | StructuredCompactError): void {
    if (this.pendingCompactions.size === 0) return;
    const waiting = [...this.pendingCompactions.values()];
    this.pendingCompactions.clear();
    for (const compaction of waiting) {
      if (compaction.timer) clearTimeout(compaction.timer);
      if (outcome instanceof StructuredCompactError) compaction.reject(outcome);
      else compaction.resolve(outcome);
    }
  }

  /** A terminal compaction turn gives stronger evidence than the compact item:
      `failed` proves the engine rejected the operation, while `interrupted`
      leaves its effect uncertain. The app-server does not put an operation id
      on either notification, and this host admits only one idle-thread
      compaction at a time. */
  private settlePendingCompactionsFromTerminalTurn(
    turn: JsonObject | null,
    status: "completed" | "interrupted" | "error",
  ): void {
    if (status === "completed" || this.pendingCompactions.size === 0) return;
    const providerError = record(turn?.error);
    const message = safeError(stringField(providerError, "message")
      ?? (status === "interrupted"
        ? "Codex compaction was interrupted; the outcome is unverified"
        : "Codex compaction failed"));
    this.settlePendingCompactions(new StructuredCompactError(
      message,
      status === "interrupted" ? "unverified" : "refused",
    ));
  }

  /**
   * @param personaVariant which persona this call bootstraps into the thread.
   *   Defaults to `modality`, the variant that assigns no role: a caller that did
   *   not resolve the question has not established that this thread is the voice
   *   front, and the coordinator mandate overwrites whatever role it finds.
   */
  async startRealtimeWebRtc(
    sdp: string,
    personaVariant: VoicePersonaVariant = "modality",
  ): Promise<CodexRealtimeWebRtcAnswer> {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new Error("Codex app-server host is unavailable");
    }
    /* SDP grammar requires every line — including the last — to end in CRLF;
       OpenAI's parser fails a trimmed offer with "unmarshal SDP: EOF". Keep
       the payload intact and only heal a missing terminal newline. */
    const offer = sdp.endsWith("\n") ? sdp : `${sdp}\r\n`;
    if (!offer.trimStart().startsWith("v=0") || Buffer.byteLength(offer, "utf8") > MAX_REALTIME_SDP_BYTES) {
      throw new Error("A valid WebRTC SDP offer is required");
    }
    if (this.pendingRealtimeStart) throw new Error("A realtime session is already starting");
    const realtimeContext = selectRealtimeContext(this.eventWindowReleased ? this.storedEvents() : this.events);
    /* A new call owns the failure slot: the previous call's reason must never
       be reported against this one. */
    this.realtimeFailure = null;
    this.realtimeSessionId = null;
    this.realtimeTranscript.end();
    const persona = voiceSessionPersona(personaVariant);

    let pendingStart!: PendingRealtimeStart;
    const answer = new Promise<CodexRealtimeWebRtcAnswer>((resolve, reject) => {
      pendingStart = {
        resolve,
        reject,
        timer: undefined,
        started: false,
        realtimeSessionId: null,
        sdp: null,
        persona: { variant: persona.variant, personaId: persona.personaId },
      };
    });
    this.pendingRealtimeStart = pendingStart;
    void answer.catch(() => undefined);

    console.info("[realtime context] selected", {
      providerStartupContext: true,
      personaVariant: persona.variant,
      durableTail: realtimeContext.diagnosticItems,
      truncated: realtimeContext.truncated,
    });
    pendingStart.timer = setTimeout(() => {
      if (this.pendingRealtimeStart !== pendingStart) return;
      this.fail(new Error("thread/realtime/start timed out; outcome is uncertain"));
    }, this.realtimeStartTimeoutMs);
    try {
      await this.rpc("thread/realtime/start", {
        threadId: this.identity.threadId,
        version: "v3",
        model: REALTIME_LIVE_MODEL,
        outputModality: "audio",
        transport: { type: "webrtc", sdp: offer },
        clientManagedHandoffs: true,
        codexResponsesAsItems: true,
        includeStartupContext: true,
        /* THE SPOKEN MODEL'S ONLY INSTRUCTIONS (#1629). Unset, the backend
           gives it Codex's stock realtime persona — a general-purpose assistant
           that knows nothing about this thread's role or tools — and no item
           written into the thread ever reaches it. */
        "prompt": persona.prompt,
        /* THE BACKING MODEL'S FRAMING, scoped to this call. Paired with the end
           instructions so hanging up withdraws it, which is what keeps a text
           agent from inheriting spoken-delivery rules for the rest of its life. */
        realtimeStartInstructions: persona.startInstructions,
        realtimeEndInstructions: persona.endInstructions,
        /* The last thing said before a hangup is said INTO the tail. Without
           this it is dropped instead of routed through Codex, so an instruction
           given on the way out never reaches the canonical thread. */
        flushTranscriptTailOnSessionEnd: true,
        /* Current V3 clients carry initial items in call creation. Add the
           durable tail only when a streamed assistant response has no
           committed item; provider startup context owns the persisted history. */
        ...(realtimeContext.items.length > 0 ? { initialItems: realtimeContext.items } : {}),
      }, this.realtimeStartTimeoutMs);
    } catch (error) {
      this.rejectRealtimeStart(error instanceof Error ? error : new Error(safeError(error)));
    }
    return answer;
  }


  async appendRealtimeSpeech(text: string): Promise<void> {
    if (!text || Buffer.byteLength(text, "utf8") > MAX_REALTIME_SPEECH_BYTES) {
      throw new Error("Realtime speech text is empty or too large");
    }
    await this.rpc("thread/realtime/appendSpeech", {
      threadId: this.identity.threadId,
      text,
    });
  }

  private voiceStream(turnId: string): VoiceStreamState {
    const existing = this.voiceStreams.get(turnId);
    if (existing) return existing;
    const created: VoiceStreamState = {
      turnId,
      segmentIndex: 0,
      nextChunkIndex: 0,
      buffer: "",
      observedChars: 0,
      emittedChars: 0,
      observedHash: createHash("sha256"),
      emittedHash: createHash("sha256"),
      fallbackToTerminal: false,
      timer: null,
    };
    this.voiceStreams.set(turnId, created);
    return created;
  }

  private observeVoiceDelta(turnId: string, text: string): void {
    if (!text || this.cancelledVoiceTurns.has(turnId)) return;
    const stream = this.voiceStream(turnId);
    stream.buffer += text;
    stream.observedChars += text.length;
    stream.observedHash.update(text);
    if (Buffer.byteLength(stream.buffer, "utf8") > VOICE_STREAM_BUFFER_LIMIT_BYTES) {
      stream.fallbackToTerminal = true;
      stream.buffer = "";
      this.clearVoiceStreamTimer(stream);
      return;
    }
    if (!this.realtimeSessionId || stream.fallbackToTerminal) return;
    this.flushVoiceStream(stream, "eager");
    this.scheduleVoiceStreamFlush(stream);
  }

  private flushVoiceStream(stream: VoiceStreamState, mode: VoiceStreamFlushMode): boolean {
    if (!this.realtimeSessionId
      || stream.fallbackToTerminal
      || this.cancelledVoiceTurns.has(stream.turnId)
      || this.pendingVoiceChunks.size >= VOICE_STREAM_MAX_PENDING) return false;
    const chunk = takeVoiceStreamChunk(stream.buffer, mode);
    if (!chunk) return false;
    const startOffset = stream.emittedChars;
    const endOffset = startOffset + chunk.text.length;
    const delivery = streamingVoiceDelivery({
      sourceTurnId: stream.turnId,
      chunkIndex: stream.nextChunkIndex,
      startOffset,
      endOffset,
      text: chunk.text,
    });
    this.emit({ kind: "voice-chunk", turnId: stream.turnId, delivery });
    if (this.ledgerFailed) return false;
    this.pendingVoiceChunks.set(delivery.deliveryId, stream.turnId);
    stream.nextChunkIndex += 1;
    stream.emittedChars = endOffset;
    stream.emittedHash.update(chunk.text);
    stream.buffer = chunk.remainder;
    return true;
  }

  private scheduleVoiceStreamFlush(stream: VoiceStreamState): void {
    this.clearVoiceStreamTimer(stream);
    if (!stream.buffer
      || !this.realtimeSessionId
      || stream.fallbackToTerminal
      || this.cancelledVoiceTurns.has(stream.turnId)) return;
    stream.timer = setTimeout(() => {
      stream.timer = null;
      const flushed = this.flushVoiceStream(stream, "deadline");
      if (flushed && stream.buffer.length > 0 && this.pendingVoiceChunks.size < VOICE_STREAM_MAX_PENDING) {
        this.scheduleVoiceStreamFlush(stream);
      }
    }, VOICE_STREAM_FLUSH_DELAY_MS);
  }

  private clearVoiceStreamTimer(stream: VoiceStreamState): void {
    if (!stream.timer) return;
    clearTimeout(stream.timer);
    stream.timer = null;
  }

  private clearVoiceStreamTimers(): void {
    for (const stream of this.voiceStreams.values()) this.clearVoiceStreamTimer(stream);
  }

  private resetVoiceStreamSegment(stream: VoiceStreamState): void {
    this.clearVoiceStreamTimer(stream);
    stream.segmentIndex += 1;
    stream.buffer = "";
    stream.observedChars = 0;
    stream.emittedChars = 0;
    stream.observedHash = createHash("sha256");
    stream.emittedHash = createHash("sha256");
    stream.fallbackToTerminal = false;
  }

  private finalizeVoiceStreamItem(turnId: string, item: unknown): RuntimeVoiceResponse | null | undefined {
    const stream = this.voiceStreams.get(turnId);
    const terminal = terminalVoiceResponse(item, `voice-final:${turnId}:${stream?.segmentIndex ?? 0}`);
    if (!terminal) return undefined;
    /* Legacy terminal-only turns keep the historical event shape. The
       projection layer derives their complete voice response. An explicit
       override is needed only after streaming has emitted or buffered text. */
    if (!stream || stream.observedChars === 0) return undefined;
    this.clearVoiceStreamTimer(stream);
    const emittedPrefix = terminal.text.slice(0, stream.emittedChars);
    const emittedMatches = createHash("sha256").update(emittedPrefix).digest("hex")
      === stream.emittedHash.copy().digest("hex");
    const observedPrefix = terminal.text.slice(0, stream.observedChars);
    const observedMatches = stream.observedChars <= terminal.text.length
      && createHash("sha256").update(observedPrefix).digest("hex")
        === stream.observedHash.copy().digest("hex");
    if (emittedMatches && observedMatches && !stream.fallbackToTerminal) {
      this.flushVoiceStream(stream, "final");
    }
    const offset = emittedMatches ? stream.emittedChars : 0;
    const suffix = terminal.text.slice(offset);
    if (!emittedMatches || !observedMatches) {
      console.warn("[realtime voice stream] terminal reconciliation used bounded fallback", {
        turnId,
        emittedChars: stream.emittedChars,
        observedChars: stream.observedChars,
        emittedMatches,
        observedMatches,
      });
    }
    this.resetVoiceStreamSegment(stream);
    if (!suffix) return null;
    return {
      responseId: offset > 0 ? `${terminal.responseId}:suffix:${offset}` : terminal.responseId,
      text: suffix,
    };
  }

  private cancelVoiceStream(turnId: string): void {
    const stream = this.voiceStreams.get(turnId);
    if (stream) this.clearVoiceStreamTimer(stream);
    this.voiceStreams.delete(turnId);
    this.cancelledVoiceTurns.add(turnId);
    for (const [deliveryId, sourceTurnId] of this.pendingVoiceChunks) {
      if (sourceTurnId === turnId) this.pendingVoiceChunks.delete(deliveryId);
    }
  }

  private resumeVoiceStreams(): void {
    if (!this.realtimeSessionId) return;
    for (const stream of this.voiceStreams.values()) {
      if (this.cancelledVoiceTurns.has(stream.turnId)) continue;
      stream.fallbackToTerminal = false;
      this.flushVoiceStream(stream, "eager");
      this.scheduleVoiceStreamFlush(stream);
    }
  }

  async deliverRealtimeWorkerResponse(
    value: RuntimeVoiceDelivery,
  ): Promise<{ deliveryId: string; acknowledged: true }> {
    const delivery = normalizeVoiceDeliveries([value])[0];
    if (!delivery || !delivery.ready || delivery.deliveryId !== value.deliveryId) {
      throw new Error("Realtime worker delivery is invalid");
    }
    if (delivery.sourceTurnId && this.cancelledVoiceTurns.has(delivery.sourceTurnId)) {
      throw new Error("Realtime worker delivery belongs to an interrupted turn");
    }
    const digest = createHash("sha256")
      .update(JSON.stringify(delivery.responses))
      .digest("hex");
    const active = this.activeRealtimeDeliveries.get(delivery.deliveryId);
    if (active) {
      if (active.digest !== digest) throw new Error("Realtime delivery id belongs to different content");
      return active.promise;
    }
    const task = this.performRealtimeWorkerDelivery(delivery, digest);
    this.activeRealtimeDeliveries.set(delivery.deliveryId, { digest, promise: task });
    try {
      return await task;
    } finally {
      if (this.activeRealtimeDeliveries.get(delivery.deliveryId)?.promise === task) {
        this.activeRealtimeDeliveries.delete(delivery.deliveryId);
      }
    }
  }

  private async performRealtimeWorkerDelivery(
    delivery: RuntimeVoiceDelivery,
    digest: string,
  ): Promise<{ deliveryId: string; acknowledged: true }> {
    const restored = this.realtimeDeliveries.get(delivery.deliveryId);
    if (restored?.digest !== undefined && restored.digest !== digest) {
      throw new Error("Realtime delivery id belongs to different content");
    }
    if (restored?.acknowledged) {
      return { deliveryId: delivery.deliveryId, acknowledged: true };
    }
    let responseIndex = restored?.responseIndex ?? 0;
    let offset = restored?.offset ?? 0;
    if (responseIndex > delivery.responses.length
      || (responseIndex < delivery.responses.length
        && offset > delivery.responses[responseIndex]!.text.length)) {
      throw new Error("Realtime delivery cursor is invalid");
    }
    const deliveryEpoch = this.realtimeDeliveryEpoch;
    while (responseIndex < delivery.responses.length) {
      if (deliveryEpoch !== this.realtimeDeliveryEpoch) {
        throw new Error("Realtime worker delivery paused by stop");
      }
      const response = delivery.responses[responseIndex]!;
      const chunk = utf8ChunkAt(response.text, offset, MAX_REALTIME_SPEECH_BYTES);
      if (!chunk) {
        responseIndex += 1;
        offset = 0;
        continue;
      }
      await this.appendRealtimeSpeech(chunk.text);
      offset = chunk.nextOffset;
      if (offset === response.text.length) {
        responseIndex += 1;
        offset = 0;
      }
      this.emit({
        kind: "realtime-delivery-progress",
        deliveryId: delivery.deliveryId,
        digest,
        responseIndex,
        offset,
      });
      await this.eventSync.through();
      if (this.ledgerFailed) throw new Error("Realtime delivery progress was not persisted");
      this.realtimeDeliveries.set(delivery.deliveryId, {
        digest,
        responseIndex,
        offset,
        acknowledged: false,
      });
    }
    this.emit({
      kind: "realtime-delivery-acknowledged",
      deliveryId: delivery.deliveryId,
      digest,
    });
    await this.eventSync.through();
    if (this.ledgerFailed) throw new Error("Realtime delivery acknowledgement was not persisted");
    this.realtimeDeliveries.set(delivery.deliveryId, {
      digest,
      responseIndex,
      offset,
      acknowledged: true,
    });
    boundMap(this.realtimeDeliveries, ACKNOWLEDGED_REALTIME_DELIVERY_MEMORY, state => state.acknowledged);
    const sourceTurnId = this.pendingVoiceChunks.get(delivery.deliveryId);
    if (sourceTurnId) {
      this.pendingVoiceChunks.delete(delivery.deliveryId);
      const stream = this.voiceStreams.get(sourceTurnId);
      if (stream && !this.cancelledVoiceTurns.has(sourceTurnId)) {
        this.flushVoiceStream(stream, "eager");
        this.scheduleVoiceStreamFlush(stream);
      }
    }
    return { deliveryId: delivery.deliveryId, acknowledged: true };
  }

  async stopRealtime(): Promise<void> {
    /* Stop is a pause boundary for canonical worker delivery. A chunk already
       admitted by app-server is durably checkpointed; later chunks remain
       pending and resume from that cursor when Live Mode is started again. */
    this.realtimeDeliveryEpoch += 1;
    await this.rpc("thread/realtime/stop", { threadId: this.identity.threadId });
    this.rejectRealtimeStart(new Error("Realtime session stopped during startup"));
    /* An operator hanging up is not a failure to report back to them. */
    this.realtimeFailure = null;
    this.realtimeSessionId = null;
    this.realtimeTranscript.end();
    for (const stream of this.voiceStreams.values()) {
      this.clearVoiceStreamTimer(stream);
      stream.fallbackToTerminal = true;
    }
  }

  async answer(attentionRef: string, value: unknown): Promise<void> {
    if (this.dead || this.releasing || this.released || !this.writerFenceAllowsActuation()) {
      throw new Error("Codex app-server host is unavailable");
    }
    const attention = this.attentions.get(attentionRef);
    const receipt = this.callbackReceipts.get(attentionRef);
    if (receipt?.serverResolution) {
      if (receipt.serverResolution.outcome === "answered" && codexAnswerMatchesDispatch(receipt, value)) return this.eventSync.through();
      throw new Error("Codex request is already resolved; this answer was not delivered");
    }
    if (attention?.origin === "restored") throw new StructuredAnswerError("attention belongs to a previous host generation; answer ownership is unavailable", receipt?.dispatch ? "uncertain" : "unavailable");
    if (!attention) throw new Error("attention request is missing or already answered");
    if (receipt?.protocolError) throw new Error(receipt.protocolError);
    let result: unknown;
    let digest: string;
    try {
      result = resolveCodexAttentionResponse(attention.method, attention.params, value, receipt?.requestDigest ?? "");
      digest = codexRequestDigest(result);
      if (receipt?.dispatch) {
        if (receipt.dispatch.digest !== digest) throw new Error("Codex request is already awaiting confirmation with a different answer");
        if (attention.answer) return attention.answer.promise;
        throw new StructuredAnswerError("Codex answer delivery is uncertain; it will not be delivered again", "uncertain");
      }
      result = encodeCodexServerResponse(this.protocol, attention.method, result, attention.params);
    } catch (error) {
      // Admission may already show resolving. Restore the still-owned request
      // after refusing its value, so the operator can correct that answer.
      if (!receipt?.dispatch) this.persistAttention(attentionRef, attention);
      throw error;
    }
    let settle!: Pick<PendingAnswer, "resolve" | "reject">;
    const promise = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    // Attach the waiter before writing: a native response may arrive synchronously.
    const timer = setTimeout(() => {
      attention.answer = undefined;
      if (attention.receipt) {
        attention.receipt = { ...attention.receipt, recovery: { at: new Date().toISOString(), outcome: "delivery-uncertain", reason: "timeout" } };
        this.persistAttention(attentionRef, attention);
      }
      settle.reject(new StructuredAnswerError("attention answer timed out; outcome is uncertain and the answer will not be redelivered", "uncertain"));
    }, this.requestTimeoutMs);
    void promise.catch(() => {});
    attention.answer = { ...settle, promise, timer };
    try {
      if (!attention.receipt) throw new Error("Codex callback has no durable identity");
      attention.receipt = { ...attention.receipt, dispatch: { digest, at: new Date().toISOString(),
        ...(result !== value ? { selectionDigest: codexRequestDigest(value) } : {}) } };
      this.persistAttention(attentionRef, attention);
      const sync = this.eventSync.through();
      if (sync) await sync;
      if (attention.answer?.promise !== promise || this.attentions.get(attentionRef) !== attention) return promise;
      if (this.ledgerFailed || this.dead || this.released || this.releasing || !this.writerFenceAllowsActuation()) throw new Error("Codex answer dispatch could not be recorded under the current owner");
      attention.sent = true;
      this.write({ jsonrpc: "2.0", id: attention.rpcId, result });
    } catch (error) {
      clearTimeout(timer);
      attention.answer = undefined;
      settle.reject(error instanceof Error ? error : new Error(safeError(error)));
    }
    return promise;
  }

  private rememberCallbackReceipt(id: string, receipt: CodexRequestReceipt): void {
    this.callbackReceipts.set(id, receipt);
    boundMap(this.callbackReceipts, SETTLED_CALLBACK_RECEIPT_MEMORY, settledCallbackReceipt);
  }

  private persistAttention(id: string, attention: PendingAttention): void {
    const receipt = attention.receipt;
    this.emit({ kind: "attention", id, method: attention.method, attention: attention.params, ...(receipt ? { codexReceipt: receipt } : {}) });
    if (!this.ledgerFailed && receipt) this.rememberCallbackReceipt(id, receipt);
  }

  readViewerMcpObservation(): ViewerMcpObservation | undefined {
    if (this.dead || this.releasing || this.released || this.ledgerFailed || !this.writerFenceAllowsActuation()) {
      return normalizeViewerMcpObservation(null);
    }
    return normalizeViewerMcpObservation(this.viewerMcp);
  }

  async health(): Promise<HostState> {
    if (this.pendingSteers.size && !this.writerFenceAllowsActuation()) this.settleUnverifiedSteers();
    return this.eventSync.acknowledge(this.currentState());
  }

  pendingEventSync(): Promise<void> | undefined { return this.eventSync.through(); }

  onStateChange(listener: (state: HostState) => void): () => void {
    this.stateListeners.add(listener);
    this.eventSync.publishState(this.stateListeners, this.currentState(), listener);
    return () => this.stateListeners.delete(listener);
  }

  setWriterFence(fence: () => boolean): void {
    this.writerFence = fence;
  }

  /** Release includes the registry checkpoint emitted when the transport ends. */
  setPersistenceFlush(flush: () => Promise<void>): void {
    this.persistenceFlush = flush;
  }

  private writerFenceAllowsActuation(): boolean {
    try { return this.writerFence?.() ?? true; }
    catch { return false; }
  }

  private viewerMcp: ViewerMcpObservation | undefined;
  private readonly viewerMcpTerminals = new Set<string>();
  private viewerMcpHistoryLost = false;
  private readonly viewerMcpStarts = new Map<string, { tool: string; seq: number | null }>();

  private rememberViewerMcpStart(key: string | null, tool: string | null, seq: number | null): void {
    if (key && this.viewerMcpStarts.get(key)?.tool === tool) return;
    if (!key || !tool || this.viewerMcpStarts.has(key) || this.viewerMcpStarts.size >= 32) {
      this.viewerMcpHistoryLost = true;
      return;
    }
    this.viewerMcpStarts.set(key, { tool, seq });
  }

  private rememberViewerMcpTerminal(key: string | null): void {
    if (!key) { this.viewerMcpHistoryLost = true; return; }
    this.viewerMcpTerminals.add(key);
    if (this.viewerMcpTerminals.size > 32) {
      this.viewerMcpTerminals.delete(this.viewerMcpTerminals.values().next().value!);
      this.viewerMcpHistoryLost = true;
    }
  }

  private observeViewerMcp(event: Extract<RuntimeEvent, { kind: "item" }>): void {
    if (event.codexItemIdentity?.threadId !== this.identity.threadId || !this.writerFenceAllowsActuation()) return;
    const item = record(event.item);
    if (item?.type !== "mcpToolCall" || item.server !== "viewer") return;
    const tool = typeof item.tool === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(item.tool) ? item.tool : null;
    const id = typeof item.id === "string" && item.id.length <= 256 ? item.id : null;
    const key = id && event.turnId && event.turnId.length <= 256 ? JSON.stringify([event.turnId, id]) : null;
    const observation = this.viewerMcp;
    // A newly sequenced replay is still the same terminal call. Remember
    // completions even while healthy, before any recovery is needed.
    if (key && this.viewerMcpTerminals.has(key)) return;
    if (event.phase === "started") {
      // Keep the first start even while healthy. A replay must retain its
      // original ordering relative to a denial that arrives later.
      this.rememberViewerMcpStart(key, tool, event.seq);
      if (observation?.denied.length && this.viewerMcpHistoryLost) {
        this.viewerMcp = { ...observation, seq: event.seq, unverified: true };
      }
    } else {
      const start = key ? this.viewerMcpStarts.get(key) : undefined;
      if (key) this.viewerMcpStarts.delete(key);
      this.rememberViewerMcpTerminal(key);
      const denial = item.status === "failed" && record(item.error)?.message === "MCP tool call requires approval, but approval policy is never";
      if (denial) {
        const next: ViewerMcpObservation = observation ? structuredClone(observation) : { seq: event.seq, observedAt: new Date().toISOString(), denied: [], unverified: false };
        next.seq = event.seq;
        next.observedAt = new Date().toISOString();
        if (!tool || (!next.denied.some(entry => entry.tool === tool) && next.denied.length >= 32)) next.unverified = true;
        else {
          next.denied = next.denied.filter(entry => entry.tool !== tool);
          next.denied.push({ tool, seq: event.seq });
        }
        this.viewerMcp = next;
      } else if (observation && tool && start?.tool === tool && start.seq !== null && item.status === "completed" && item.error == null) {
        const result = record(item.result);
        // Structured server refusals are successful transports, with no proof
        // that the denied management capability is now permitted.
        const structured = record(result?.structuredContent);
        if (result && result.isError !== true && structured?.ok === true && observation.denied.length && this.viewerMcpHistoryLost) {
          // Eviction loses proof for clearing an outstanding denial. Preserve
          // confirmed healthy state while retaining the fence for later recovery.
          this.viewerMcp = { ...observation, seq: event.seq, unverified: true };
        } else if (result && result.isError !== true && structured?.ok === true) {
          const startSeq = start.seq;
          this.viewerMcp = { ...observation, seq: event.seq, observedAt: new Date().toISOString(),
            denied: observation.denied.filter(entry => entry.tool !== tool || startSeq <= entry.seq) };
        }
      }
    }
    if (this.viewerMcp) event.viewerMcp = structuredClone(this.viewerMcp);
  }

  reconcileAgentStateTerminal(turnRef: string, nativeId: string | null, at: number, outcome: "completed" | "interrupted" | "error" = "completed"): boolean {
    if (this.activeTurnId !== turnRef || nativeId !== turnRef || !this.writerFenceAllowsActuation()) return false;
    this.acceptNotification("turn/completed", { threadId: this.identity.threadId, turn: { id: turnRef, status: outcome === "error" ? "failed" : outcome } }, false, new Date(at).toISOString());
    return this.activeTurnId !== turnRef;
  }

  agentStateMemory() {
    return { activeTurnRef: this.activeTurnId,
      pendingAttention: [...this.blockingAttentions],
      attentionUnverified: [...this.attentions.values()].some(attention => attention.isBlocking !== false && attention.origin === "restored"),
      terminalPending: this.eventSync.waiting, eventCursor: this.cursor };
  }

  agentControlState() {
    const facts = hostControlFacts(this.identity.threadId,
      this.dead ? "dead" : this.released ? "unhosted" : this.engineStatus,
      this.activeTurnId, this.hasBlockingAttention(), this.attentions.size > 0, [...this.activeFlags, ...(this.injectCapability === "supported" ? [NATIVE_INJECT_CAPABILITY] : []), ...(this.nativeQueue ? [NATIVE_QUEUE_CAPABILITY] : [])]);
    const pid = this.reaped || this.released ? null : nativeProcessId(this.child) ?? null;
    return { ...facts, transport: pid ? { pid, startIdentity: this.childStartIdentity,
      endpoint: this.child instanceof CodexSocketTransport ? this.child.endpoint : `stdio:${pid}` } : null };
  }

  agentAttentionRequest(id: string): object | undefined {
    return this.attentions.get(id);
  }

  private currentState(): HostState {
    const pid = this.reaped || this.released ? null : nativeProcessId(this.child) ?? null;
    const processStartIdentity = pid && this.childProcessOwnership() === "owned"
      ? this.childStartIdentity
      : null;
    const { status, turnId } = this.agentControlState();
    return {
      status,
      ...(this.viewerMcp ? { viewerMcp: structuredClone(this.viewerMcp) } : {}),
      sessionKey: this.identity.threadId,
      endpoint: pid ? this.child instanceof CodexSocketTransport ? this.child.endpoint : `stdio:${pid}` : "stdio:released",
      ...(this.child instanceof CodexSocketTransport ? { supportProcesses: this.child.supportProcesses } : {}),
      pid,
      processStartIdentity,
      ...(this.exitProcess ? { exitProcess: this.exitProcess } : {}),
      ...(signalDomain(this.child) ? { signalDomain: signalDomain(this.child) } : {}),
      ...(signalBoundaryOff(this.child) ? { signalBoundary: signalBoundaryOff(this.child) } : {}),
      eventCursor: this.cursor,
      protocolVersion: this.protocolVersion,
      activeTurnRef: turnId,
      agentStateAttention: { pending: this.agentStateMemory().pendingAttention, unverified: this.agentStateMemory().attentionUnverified },
      pendingAttention: [...this.attentions].filter(([, attention]) => attention.params.tool !== gateCheckTool.name).map(([id]) => id),
      nativeQueueRevision: this.nativeQueueRevision,
      ...memoryField(this.memoryCell),
      activeFlags: [...this.activeFlags, ...(this.nativeQueue ? [NATIVE_QUEUE_CAPABILITY] : []), ...(this.injectCapability === "supported" ? [NATIVE_INJECT_CAPABILITY] : []), ...(this.protocol.hasRequestField("turn/start", "model") && this.protocol.hasRequestField("turn/start", "effort") && Array.isArray(record(this.modelCatalog)?.data) ? [NATIVE_TURN_PROFILE_CAPABILITY] : [])],
      account: this.account,
      diagnostics: { executable: this.selectedExecutable, version: this.protocolVersion === null ? null : this.protocol.cliVersion, nativeQueue: !!this.nativeQueue, queueCapability: this.queueCapability, injectCapability: this.injectCapability, authRecovery: this.authRecovery,
        protocol: normalizeCodexProtocolReceipt({ schemaVersion: this.protocol.version, schemaDigest: this.protocol.schemaDigest, experimentalApi: this.experimentalApi, unpinnedCli: this.protocol.unpinned,
          provider: this.providerCapabilities, models: record(this.modelCatalog)?.data, anomalies: this.protocolAnomalies }) },
    };
  }

  /** Relinquish a Viewer connection while the native callback owner survives. */
  async detachForViewerRestart(): Promise<boolean> {
    if (!(this.child instanceof CodexSocketTransport) || this.dead || this.releasing || this.released
      || !this.writerFenceAllowsActuation() || this.childProcessOwnership() !== "owned") return false;
    this.disconnectSocketConnection();
    await this.eventSync.through();
    return true;
  }

  /** A replacement can claim the same native listener. Relinquish this
      connection locally because process termination belongs to its writer. */
  detachAfterStartupCustodyLoss(): void {
    if (!(this.child instanceof CodexSocketTransport) || this.releasing || this.released) return;
    this.disconnectSocketConnection();
    const cleanup = this.releaseCleanup;
    this.releaseCleanup = null;
    cleanup?.();
  }

  private disconnectSocketConnection(): void {
    if (!(this.child instanceof CodexSocketTransport)) throw new Error("Codex host has no socket connection");
    this.released = true;
    this.gateCheckAbort.abort();
    this.writerFence = () => false;
    this.stateListeners.clear();
    this.cleanHome?.close();
    this.child.disconnect();
    this.nativeQueue?.queue.dispose();
    this.clearVoiceStreamTimers();
    this.closeSubscribers();
    for (const attention of this.attentions.values()) {
      if (!attention.answer) continue;
      clearTimeout(attention.answer.timer);
      attention.answer.reject(new StructuredAnswerError("Viewer disconnected after answer dispatch; confirmation is pending", "uncertain"));
      attention.answer = undefined;
    }
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Viewer connection relinquished"));
    }
    this.pending.clear();
    this.rejectPendingDeliveries(new Error("Viewer connection relinquished"));
    this.rejectPendingCompactions(new Error("Viewer connection relinquished"));
    this.rejectRealtimeStart(new Error("Viewer connection relinquished"));
    this.memoryCell?.close();
  }

  async release(): Promise<void> {
    this.turnSilence.stop();
    await this.releaseTransport();
    await this.eventSync.through();
    await this.persistenceFlush?.();
  }

  private async releaseTransport(): Promise<void> {
    const owner = this.exitProcess;
    if (!owner) return this.releaseTransportFenced();
    return withRecordedHostFence(owner, async () => {
      if (!this.released && !this.reconnecting && recordedOwnerHeld(owner))
        throw new Error("recorded check custody still requires this native host");
      return this.releaseTransportFenced();
    });
  }

  private async releaseTransportFenced(): Promise<void> {
    if (this.released) return;
    this.gateCheckAbort.abort();
    this.settleArmedTierCut("host-gone");
    if (this.reconnecting) {
      this.disconnectSocketConnection();
      const cleanup = this.releaseCleanup;
      this.releaseCleanup = null;
      cleanup?.();
      return;
    }
    this.nativeQueue?.queue.dispose();
    if (!this.releasePromise) {
      this.releaseFenceExit = this.exitProcess ? currentRecordedHostFenceExit() : undefined;
      const attempt = this.releaseAndReap();
      this.releasePromise = attempt;
      void attempt.catch(() => {
        if (this.releasePromise === attempt) {
          this.releasePromise = null;
          this.releaseFenceExit = undefined;
        }
      });
    }
    return this.releasePromise;
  }

  /** Ends this host only while its child still has the exact kernel identity
      carried by the operator's resource row. */
  async releaseIfOwned(expected: Readonly<ProcessIdentity>): Promise<boolean> {
    const pid = nativeProcessId(this.child);
    if (this.released || this.releasing || this.releasePromise !== null
      || !pid || expected.startIdentity === null
      || pid !== expected.pid
      || this.childStartIdentity !== expected.startIdentity
      || this.childProcessOwnership() !== "owned") return false;
    await this.release();
    return true;
  }

  private async releaseAndReap(): Promise<void> {
    this.realtimeDeliveryEpoch += 1;
    /* Hang up before the process goes away. A realtime call the backend still
       believes is open holds the account's concurrent slot, and every later
       call is refused with "You have reached your usage limit." — the same
       sentence an exhausted window produces, on an account at 10% of it. That
       is what a deploy replacing the runtime host mid-call cost the operator:
       one orphaned session, then nothing worked until it expired an hour on.
       Best effort and bounded: a wedged app-server must not delay teardown. */
    if (this.realtimeSessionId) {
      const hangup = this.rpc("thread/realtime/stop", { threadId: this.identity.threadId }, REALTIME_HANGUP_TIMEOUT_MS);
      await hangup.catch(() => undefined);
      this.realtimeSessionId = null;
    this.realtimeTranscript.end();
    }
    this.releasing = true;
    this.rejectRealtimeStart(new Error("Codex app-server host released"));
    this.rejectPendingAnswers(new Error("Codex app-server host released"));
    this.rejectPendingDeliveries(new Error("Codex app-server host released"));
    /* A graceful release is the one teardown `fail()` never sees — `close`
       skips it while `releasing` is set — so a compaction waiting on evidence
       would otherwise hang until its own timeout, holding this conversation's
       queue behind it for minutes after the host is gone (#862). */
    this.rejectPendingCompactions(new Error("Codex app-server host released"));
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Codex app-server host released"));
    }
    this.pending.clear();
    let terminationStarted = this.startTermination();
    const initialOwnership = this.childProcessOwnership();
    if (!this.reaped && (initialOwnership === "gone" || initialOwnership === "recycled")) {
      await this.finishReleaseAfterGroupCleanup();
      return;
    }
    if (!this.reaped && initialOwnership === "owned" && !terminationStarted) {
      terminationStarted = this.startTermination();
    }
    if (!this.reaped && !terminationStarted) {
      throw new Error("Codex app-server child ownership is unknown");
    }
    if (!await this.waitForReap(this.shutdownGraceMs)) {
      const ownership = this.childProcessOwnership();
      if (!this.reaped && (ownership === "gone" || ownership === "recycled")) {
        await this.finishReleaseAfterGroupCleanup();
        return;
      }
      if (!this.reaped && ownership === "unknown") {
        throw new Error("Codex app-server child ownership is unknown");
      }
      this.signalTermination("SIGKILL");
      if (!await this.waitForReap(this.shutdownGraceMs)) {
        const escalatedOwnership = this.childProcessOwnership();
        if (!this.reaped && (escalatedOwnership === "gone" || escalatedOwnership === "recycled")) {
          await this.finishReleaseAfterGroupCleanup();
          return;
        }
        if (!this.reaped && escalatedOwnership === "unknown") {
          throw new Error("Codex app-server child ownership is unknown");
        }
        throw new Error("Codex app-server child could not be reaped");
      }
    }
    await this.finishReleaseAfterGroupCleanup();
  }

  private async finishReleaseAfterGroupCleanup(): Promise<void> {
    await this.terminationPromise;
    const domain = signalDomain(this.child);
    if (domain && domain.retired !== true) {
      const deadline = Date.now() + this.shutdownGraceMs;
      while (signalDomain(this.child)?.retired !== true) {
        if (Date.now() >= deadline) throw new Error("Codex signal domain cleanup did not settle");
        await new Promise<void>(resolve => setTimeout(resolve, 10));
      }
    }
    this.finishRelease();
  }

  private finishRelease(): void {
    if (this.released) return;
    this.clearVoiceStreamTimers();
    if (this.failureCleanupTimer) {
      clearTimeout(this.failureCleanupTimer);
      this.failureCleanupTimer = null;
    }
    this.released = true;
    this.releasing = false;
    this.activeTurnId = null;
    this.clearAttentions();
    this.setSessionStatus("unhosted", []);
    if (this.ledgerFailed || !this.eventLedgerRestored) this.notifyStateListeners();
    this.closeSubscribers();
    this.memoryCell?.close();
    this.cleanHome?.close();
    const cleanup = this.releaseCleanup;
    this.releaseCleanup = null;
    cleanup?.();
  }

  private completeGroupCleanupAfterReap(): void {
    if (!this.terminationStarted || !this.resolveTermination) return;
    if (this.terminationTimer) {
      clearTimeout(this.terminationTimer);
      this.terminationTimer = null;
    }
    try {
      if (signalDomain(this.child)) { signalAgentDomain(this.child, "SIGKILL"); }
      else if (!this.memoryCell?.fatalMemoryExit && this.childProcessOwnership() === "gone") {
        signalProcessGroup(nativeProcessId(this.child), "SIGKILL", this.signalProcess);
      }
    } finally {
      this.resolveTermination();
      this.resolveTermination = null;
    }
  }

  private startTermination(): boolean {
    if (this.memoryCell?.fatalMemoryExit) {
      if (this.terminationTimer) clearTimeout(this.terminationTimer);
      this.terminationTimer = null;
      this.resolveTermination?.();
      this.resolveTermination = null;
      this.terminationPromise = Promise.resolve();
      for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) stream.destroy();
      this.reaped = true;
      this.resolveReaped();
      this.terminationStarted = true;
      return true;
    }
    if (this.terminationStarted) return true;
    let withdrawEof: (() => void) | undefined;
    if (!this.reaped && this.childProcessOwnership() === "owned" && !procBackend.processExited(nativeProcessId(this.child)!)) {
      withdrawEof = this.recordTerminationIntent("EOF");
    }
    try { this.child.stdin.end(); } catch { withdrawEof?.(); }
    const ownership = this.childProcessOwnership();
    if (signalDomain(this.child) && ownership === "gone") {
      signalAgentDomain(this.child, "SIGKILL");
      this.terminationStarted = true;
      this.terminationPromise = Promise.resolve();
      return true;
    }
    if (ownership === "gone") {
      signalProcessGroup(nativeProcessId(this.child), "SIGTERM", this.signalProcess);
      signalProcessGroup(nativeProcessId(this.child), "SIGKILL", this.signalProcess);
      this.terminationStarted = true;
      this.terminationPromise = Promise.resolve();
      return true;
    }
    if (ownership !== "owned") return false;
    if (this.signalTermination("SIGTERM") === "unsafe") return false;
    this.terminationStarted = true;
    this.terminationPromise = new Promise((resolve) => { this.resolveTermination = resolve; });
    this.terminationTimer = setTimeout(() => {
      this.terminationTimer = null;
      try {
        this.signalTermination("SIGKILL");
      } finally {
        this.resolveTermination?.();
        this.resolveTermination = null;
      }
    }, this.shutdownGraceMs);
    return true;
  }

  private childProcessOwnership(): ChildProcessOwnership {
    const pid = nativeProcessId(this.child);
    if (!pid || !Number.isInteger(pid) || pid <= 0 || !this.pidAlive(pid)) return "gone";
    const observedIdentity = this.processIdentity(pid);
    if (this.childStartIdentity === null || observedIdentity === null) return "unknown";
    return observedIdentity === this.childStartIdentity ? "owned" : "recycled";
  }

  private signalTermination(signal: NodeJS.Signals): TerminationSignalResult {
    // Fatal OOM cleanup is owned by the cell, without legacy group signals.
    if (this.memoryCell?.fatalMemoryExit) return "attempted";
    const protectedSignal = signalAgentDomain(this.child, signal, () => this.recordTerminationIntent(signal));
    if (protectedSignal !== undefined) return protectedSignal ? "attempted" : "unsafe";
    const ownership = this.childProcessOwnership();
    if (ownership === "gone") {
      signalProcessGroup(nativeProcessId(this.child), signal, this.signalProcess);
      return "attempted";
    }
    if (this.reaped || ownership !== "owned") return "unsafe";
    const withdraw = this.recordTerminationIntent(signal);
    if (this.childProcessOwnership() !== "owned") { withdraw?.(); return "unsafe"; }
    if (this.child instanceof CodexSocketTransport) {
      if (!signalProcessGroup(this.child.pid, signal, this.signalProcess)) {
        withdraw?.();
        this.child.kill(signal, () => this.recordTerminationIntent(signal));
      }
    } else if (!signalDetachedProcessGroup(this.child, signal, this.signalProcess)) withdraw?.();
    return "attempted";
  }

  private recordTerminationIntent(signal: string): (() => void) | undefined {
    return recordHostStop(this.exitProcess, signal, this.dead ? "codex-host-fault" : "codex-host-release", this.silenceStop);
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

  private emit(event: UnsequencedEvent, source: "live" | "history" | "buffered" = "live", durableTail?: RuntimeEvent): void {
    if (source === "live" && (event.kind !== "item" && event.kind !== "delta" || !event.codexSilence)) this.turnSilence?.observe(event);
    if (this.ledgerFailed) return;
    if (event.kind === "item" && nativeCodexActivityMethod(event.item) && event.activityAt === undefined) {
      event = { ...event, activityAt: new Date().toISOString() };
    }
    /* Recorded here rather than at each call site, so every path that ends a
       turn — a terminal notification, a resume that finds it already over, an
       error that terminalizes it — leaves the same evidence for the voice
       ledger. Bounded, because a long-lived host ends a great many turns. */
    if (event.kind === "turn-ended") {
      this.recordTerminatedTurn(event.turnId);
      if (!this.activeTurnId) this.selectModel(this.requestedModel);
    }
    if (!this.eventLedgerRestored) {
      if (this.preRestoreEvents.length + this.preRestoreMessages.length >= MAX_PRE_RESTORE_FRAMES) {
        this.ledgerFailed = true;
        this.failWithoutLedger(new Error("Codex app-server pre-restore event buffer exceeded its bounded capacity"));
        return;
      }
      this.preRestoreEvents.push(event);
      return;
    }
    if (event.kind === "turn-ended") {
      for (const tail of this.projectLedgerEvent.flushPendingEvents(event.turnId)) this.emit(clearEngineHostText(tail), source, tail);
      if (this.ledgerFailed) return;
    }
    let nextCursor: number;
    try {
      nextCursor = nextRuntimeEventSequence(this.cursor);
    } catch (error) {
      this.ledgerFailed = true;
      this.failWithoutLedger(new Error(safeError(error)));
      return;
    }
    this.cursor = nextCursor;
    const sequenced = { ...event, seq: nextCursor } as RuntimeEvent;
    if (sequenced.kind === "item") this.observeViewerMcp(sequenced);
    try {
      this.eventStore.append(this.identity.threadId, (durableTail ? { ...durableTail, seq: nextCursor } : this.projectLedgerEvent(sequenced)));
    } catch (error) {
      this.ledgerFailed = true;
      this.cursor = this.events.at(-1)?.seq ?? Math.max(0, this.cursor - 1);
      this.failWithoutLedger(new Error(`runtime event ledger failed: ${safeError(error)}`));
      return;
    }
    this.eventSync.appended(nextCursor);
    if (source === "live" && (sequenced.kind === "item" || sequenced.kind === "delta") && sequenced.codexSilence) {
      this.turnSilence.observe(sequenced);
    }
    this.eventWindowRevision += 1;
    if (this.restoredHistoryHeld) this.events.push(sequenced);
    else this.eventWindow.append(sequenced);
    this.rememberTurnBoundary(sequenced);
    if (event.kind === "item" && event.phase === "completed" && event.turnId
      && event.codexItemIdentity?.threadId === this.identity.threadId && event.codexItemIdentity.turnId === event.turnId) {
      const item = record(event.item);
      if (item?.type === "userMessage" && stringField(item, "id") && stringField(item, "clientId")) {
        const key = this.nativeQueueItemIdentity(event.turnId, item.id as string, item.clientId as string);
        if (this.nativeQueueObservedItems.has(key) || this.nativeQueueObservedItems.size < NATIVE_QUEUE_EVENT_PROOF_LIMIT) {
          this.nativeQueueObservedItems.set(key, item.clientId as string);
        } else this.nativeQueueRequiresCanonicalValidation = true;
      }
    }
    for (const subscriber of this.subscribers) {
      subscriber.queue.push(sequenced);
      subscriber.wake?.();
    }
    this.notifyStateListeners();
    if (event.kind === "turn-ended") void this.settleEndedSteers(event.turnId);
  }

  /** Bounded terminal-turn memory. The oldest is forgotten first, and forgetting
      answers `unknown` rather than `completed` — the ledger then keeps its own
      record instead of retiring work on missing evidence. */
  private recordTerminatedTurn(turnId: string): void {
    if (!turnId) return;
    this.reroutedModels.delete(turnId);
    this.terminatedTurnIds.delete(turnId);
    this.terminatedTurnIds.add(turnId);
    while (this.terminatedTurnIds.size > MAX_TERMINATED_TURN_MEMORY) {
      const oldest = this.terminatedTurnIds.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.terminatedTurnIds.delete(oldest);
    }
  }

  /** The ledger, as the host restores it. */
  private storedEvents(): RuntimeEvent[] {
    return this.eventStore.load(this.identity.threadId).map((event) =>
      event.kind === "item" && nativeCodexActivityMethod(event.item) && event.activityAt === undefined
        ? { ...event, activityAt: null } : event);
  }

  private rememberTurnBoundary(event: RuntimeEvent): void {
    if (event.kind !== "turn-started" && event.kind !== "turn-ended") return;
    this.turnBoundaries.push(event);
    if (this.turnBoundaries.length > TURN_BOUNDARY_MEMORY * 2) this.turnBoundaries.splice(0, this.turnBoundaries.length - TURN_BOUNDARY_MEMORY);
  }

  /** After adoption has reconciled the thread, keep only the event window. */
  private releaseRestoredHistory(): void {
    this.restoredHistoryHeld = false;
    this.eventWindow.restore(this.events);
  }

  private restoreEvents(): number {
    const stored = this.storedEvents();
    const currentAttentions = new Map([...this.attentions].filter(([, attention]) => attention.origin === "current"));
    this.clearAttentions();
    this.clearVoiceStreamTimers();
    this.voiceStreams.clear();
    this.pendingVoiceChunks.clear();
    this.cancelledVoiceTurns.clear();
    /* The whole ledger stays in memory until adoption has reconciled the
       resumed thread's turns and buffered notifications against it. */
    this.events.length = 0;
    for (const event of stored) this.events.push(event);
    this.restoredHistoryHeld = true;
    this.turnBoundaries.length = 0;
    for (const event of stored) this.rememberTurnBoundary(event);
    this.cursor = reconcileRuntimeEventCursor(
      this.identity.threadId,
      stored.at(-1)?.seq ?? 0,
      this.cursor,
      this.onEventCursorRecovery,
    );
    this.viewerMcp = undefined;
    this.viewerMcpStarts.clear();
    this.viewerMcpTerminals.clear();
    this.viewerMcpHistoryLost = false;
    let previousMcpHistorySeq = 0;
    for (const event of stored) {
      if (event.seq !== previousMcpHistorySeq + 1) this.viewerMcpHistoryLost = true;
      previousMcpHistorySeq = event.seq;
      if (event.kind === "item") {
        if (event.viewerMcp !== undefined) this.viewerMcp = normalizeViewerMcpObservation(event.viewerMcp);
        const item = record(event.item);
        if (event.codexItemIdentity?.threadId === this.identity.threadId && item?.type === "mcpToolCall" && item.server === "viewer") {
          const key = typeof item.id === "string" && item.id.length > 0 && item.id.length <= 256
            && event.turnId && event.turnId.length <= 256 ? JSON.stringify([event.turnId, item.id]) : null;
          if (event.phase === "completed") {
            if (key) this.viewerMcpStarts.delete(key);
            this.rememberViewerMcpTerminal(key);
          } else if (!key || !this.viewerMcpTerminals.has(key)) {
            const tool = typeof item.tool === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(item.tool) ? item.tool : null;
            // A predecessor start cannot prove recovery in this generation,
            // but its first completion can still establish a new denial.
            this.rememberViewerMcpStart(key, tool, null);
          }
        }
      }
      if (event.kind === "turn-started") {
        this.cancelledVoiceTurns.delete(event.turnId);
        this.activeTurnId = event.turnId;
      }
      if (event.kind === "delta") this.observeVoiceDelta(event.turnId, event.text);
      if (event.kind === "voice-chunk") {
        const delivery = normalizeVoiceDeliveries([event.delivery])[0];
        const response = delivery?.responses[0];
        const stream = delivery?.sourceTurnId ? this.voiceStream(delivery.sourceTurnId) : null;
        if (delivery?.streamChunk && response && stream
          && delivery.streamChunk.startOffset === stream.emittedChars
          && stream.buffer.startsWith(response.text)) {
          stream.buffer = stream.buffer.slice(response.text.length);
          stream.emittedChars = delivery.streamChunk.endOffset;
          stream.emittedHash.update(response.text);
          stream.nextChunkIndex = Math.max(stream.nextChunkIndex, delivery.streamChunk.index + 1);
          this.pendingVoiceChunks.set(delivery.deliveryId, delivery.sourceTurnId!);
        } else if (stream) {
          stream.fallbackToTerminal = true;
          stream.buffer = "";
        }
      }
      if (event.kind === "item" && event.phase === "completed" && event.turnId
        && terminalVoiceResponse(event.item, "restored")) {
        const stream = this.voiceStreams.get(event.turnId);
        if (stream) this.resetVoiceStreamSegment(stream);
      }
      if (event.kind === "turn-ended") {
        if (event.turnId === this.activeTurnId) this.activeTurnId = null;
        const stream = this.voiceStreams.get(event.turnId);
        if (stream) this.clearVoiceStreamTimer(stream);
        this.voiceStreams.delete(event.turnId);
        if (event.status !== "completed") this.cancelledVoiceTurns.add(event.turnId);
      }
      if (event.kind === "attention") {
        this.setAttention(event.id, { rpcId: event.codexReceipt?.identity.requestId ?? "restored", method: event.method, origin: "restored", params: record(event.attention) ?? {}, receipt: event.codexReceipt, isBlocking: !event.codexReceipt?.gateWait && !isNonblockingCodexQuestion(event.method, event.attention) });
      }
      if ((event.kind === "attention" || event.kind === "attention-resolved") && event.codexReceipt) this.callbackReceipts.set(event.id, event.codexReceipt);
      if (event.kind === "attention-resolved") this.deleteAttention(event.id);
      if (event.kind === "realtime-delivery-progress") {
        this.realtimeDeliveries.set(event.deliveryId, {
          digest: event.digest,
          responseIndex: event.responseIndex,
          offset: event.offset,
          acknowledged: false,
        });
      }
      if (event.kind === "realtime-delivery-acknowledged") {
        const previous = this.realtimeDeliveries.get(event.deliveryId);
        this.realtimeDeliveries.set(event.deliveryId, {
          digest: event.digest,
          responseIndex: previous?.responseIndex ?? 0,
          offset: previous?.offset ?? 0,
          acknowledged: true,
        });
        this.pendingVoiceChunks.delete(event.deliveryId);
      }
      if (event.kind === "session-status") {
        this.engineStatus = event.status;
        this.activeFlags = [...(event.activeFlags ?? [])];
        if (event.status === "unhosted" || event.status === "dead") {
          this.activeTurnId = null;
        }
      }
    }
    for (const [id, attention] of currentAttentions) this.setAttention(id, attention);
    boundMap(this.callbackReceipts, SETTLED_CALLBACK_RECEIPT_MEMORY, settledCallbackReceipt);
    boundMap(this.realtimeDeliveries, ACKNOWLEDGED_REALTIME_DELIVERY_MEMORY, delivery => delivery.acknowledged);
    this.eventLedgerRestored = true;
    return stored.length;
  }

  private reconcileAfterOpen(status: ThreadStatus | null, resumedTurnId: string | null): void {
    let resumedStatus = status ?? { type: "idle" as const, activeFlags: [] };
    if (resumedStatus.type === "active" && !resumedTurnId) {
      throw new Error("thread/resume returned active status without an active turn id");
    }
    // Native queue dispatch can start after the resume snapshot was taken,
    // while its reply and notifications are still buffered by open(). That
    // live start must survive reconciliation with the older idle snapshot.
    if (this.bufferedActiveTurnId) {
      resumedTurnId = this.bufferedActiveTurnId;
      if (resumedStatus.type !== "active") resumedStatus = { type: "active", activeFlags: this.activeFlags };
    }
    const resumedTurnTerminalized = resumedTurnId !== null && this.bufferedTerminalTurnIds.has(resumedTurnId);
    if (resumedStatus.type === "active" && resumedTurnId && !resumedTurnTerminalized
      && this.activeTurnId !== resumedTurnId) {
      if (this.activeTurnId) this.emit({ kind: "turn-ended", turnId: this.activeTurnId, status: "error" });
      this.activeTurnId = resumedTurnId;
      this.emit({ kind: "turn-started", turnId: resumedTurnId });
    }
    if (this.activeTurnId && resumedStatus.type !== "active") {
      const turnId = this.activeTurnId;
      this.activeTurnId = null;
      this.emit({ kind: "turn-ended", turnId, status: "error" });
    }
    for (const [attentionId, attention] of [...this.attentions]) {
      if (attention.origin !== "restored") continue;
      if (attention.receipt?.gateWait && attention.receipt.identity.generation === this.callbackGeneration
        && attention.receipt.identity.threadId === this.identity.threadId && attention.receipt.identity.turnId === this.activeTurnId) {
        if (!attention.receipt.serverResolution) {
          attention.origin = "current";
          this.startGateCheck(attentionId, attention, attention.receipt.gateWait.result);
        }
        continue;
      }
      if (attention.receipt?.gateWait) {
        this.settleGateCheck(attentionId, attention, { at: new Date().toISOString(),
          outcome: attention.receipt.dispatch ? "delivery-uncertain" : "callback-unavailable", reason: "resumed-without-callback" });
        continue;
      }
      attention.params = { ...attention.params, unowned: true };
      if (attention.receipt && !attention.receipt.recovery) attention.receipt = {
        ...attention.receipt,
        recovery: { at: new Date().toISOString(), outcome: attention.receipt.dispatch ? "delivery-uncertain" : "callback-unavailable", reason: "resumed-without-callback" },
      };
      this.persistAttention(attentionId, attention);
    }
    if (this.activeTurnId) this.turnSilence.observe({ kind: "turn-started", turnId: this.activeTurnId });
    this.emitThreadStatus(resumedTurnTerminalized && !this.activeTurnId
      ? { type: "idle", activeFlags: [] }
      : resumedStatus);
  }

  private restoreSilence(result: unknown, cursorBeforeBufferedMessages: number): void {
    const turnId = this.activeTurnId;
    if (!turnId) return;
    const turn = resumedTurns(result).find(row => stringField(row, "id") === turnId);
    this.turnSilence.restoreCodexEvents(turnId, this.events, Array.isArray(turn?.items) ? turn.items : [], cursorBeforeBufferedMessages);
  }

  private reconcileThreadHistory(result: unknown): void {
    for (const turn of resumedTurns(result)) this.reconcileTurnHistory(turn);
  }

  private reconcileTurnHistory(turn: JsonObject): void {
    const turnId = stringField(turn, "id");
    if (!turnId) return;
    const turnEvents = this.events.filter((event) => "turnId" in event && event.turnId === turnId);
    const status = stringField(turn, "status");
    const hasStarted = turnEvents.some((event) => event.kind === "turn-started");
    if (!this.bufferedTerminalTurnIds.has(turnId)
      && (!hasStarted || (status === "inProgress" && this.activeTurnId !== turnId))) {
      this.activeTurnId = turnId;
      this.emit({ kind: "turn-started", turnId }, "history");
    }
    const completedItems = new Map<string, number>();
    for (const event of turnEvents) {
      if (event.kind !== "item" || event.phase !== "completed") continue;
      const key = itemReplayKey(event.item);
      completedItems.set(key, (completedItems.get(key) ?? 0) + 1);
    }
    if (Array.isArray(turn.items)) {
      for (const replayed of turn.items) {
        /* Replayed history items take the same image bounding as live echoes
           (#773); the ledger only ever holds bounded references, and the
           replay key must be computed on the same shape the ledger stores. */
        const item = this.boundImageBodies(replayed);
        const key = itemReplayKey(item);
        const recorded = completedItems.get(key) ?? 0;
        if (recorded > 0) {
          completedItems.set(key, recorded - 1);
          continue;
        }
        this.emit({ kind: "item", turnId, item, phase: "completed",
          ...(nativeCodexActivityMethod(item) ? { activityAt: null } : {}) }, "history");
      }
    }
    if (status === "completed" || status === "interrupted" || status === "failed" || status === "error") {
      if (this.bufferedActiveTurnId === turnId) this.bufferedActiveTurnId = null;
      const authoritativeStatus = terminalStatus(status);
      const recordedTerminal = turnEvents.findLast((event) => event.kind === "turn-ended");
      if (recordedTerminal?.kind !== "turn-ended" || recordedTerminal.status !== authoritativeStatus) {
        this.emit({ kind: "turn-ended", turnId, status: authoritativeStatus,
          ...(authoritativeStatus === "interrupted" ? { interruptionSource: "history" as const } : {}) }, "history");
      }
      if (this.activeTurnId === turnId) this.activeTurnId = null;
    }
  }

  private rememberConfirmedDeliveries(result: unknown): void {
    for (const turn of resumedTurns(result)) {
      const turnId = stringField(turn, "id");
      if (!turnId || !Array.isArray(turn.items)) continue;
      for (const item of turn.items) this.rememberConfirmedDelivery(turnId, item);
    }
  }

  private async confirmedDelivery(entry: QueueEntry, firstDispatch = false): Promise<DeliveryReceipt | null> {
    const known = this.confirmedDeliveries.get(entry.id);
    if (known) return this.confirmedReceipt(entry, known);
    const persistedRead = rolloutConfirmedDelivery(this.identity.path, entry);
    const persisted = persistedRead instanceof Promise ? await persistedRead : persistedRead;
    if (persisted) return persisted;
    // The journal already established this operation's first actuation. Keep
    // local duplicate/collision checks, but do not scan unrelated native
    // history to authorize a newly admitted message. Recovery remains below.
    if (firstDispatch) return null;
    let thread: unknown;
    try {
      const timeoutMs = this.activeTurnId
        ? this.requestTimeoutMs * ACTIVE_THREAD_READ_TIMEOUT_MULTIPLIER
        : this.requestTimeoutMs;
      thread = await this.readThreadForDelivery(entry.id, "latest", timeoutMs);
    } catch (error) {
      const message = safeError(error);
      if (/not materialized yet/i.test(message) && /before first user message/i.test(message)) return null;
      throw error;
    }
    if (this.dead) throw new Error(safeError(this.failure ?? "Codex app-server host is unavailable"));
    this.rememberConfirmedDeliveries(thread);
    const recovered = this.confirmedDeliveries.get(entry.id);
    return recovered ? this.confirmedReceipt(entry, recovered) : null;
  }

  private awaitDeliveryConfirmation(entry: QueueEntry, receipt: DeliveryReceipt): Promise<DeliveryReceipt> {
    const confirmed = this.confirmedDeliveries.get(entry.id);
    if (confirmed) {
      this.confirmedReceipt(entry, confirmed);
      confirmed.receipt = receipt;
      return Promise.resolve(receipt);
    }
    const existing = this.pendingDeliveries.get(entry.id);
    if (existing) {
      if (existing.contentDigest !== entry.contentDigest) {
        return Promise.reject(new Error("Codex queue entry id belongs to a different payload"));
      }
      return existing.promise;
    }
    let resolveDelivery!: (confirmed: DeliveryReceipt) => void;
    let rejectDelivery!: (error: Error) => void;
    const promise = new Promise<DeliveryReceipt>((resolve, reject) => {
      resolveDelivery = resolve;
      rejectDelivery = reject;
    });
    const timer = setTimeout(() => {
      if (this.pendingDeliveries.get(entry.id)?.promise !== promise) return;
      this.fail(new Error("Codex delivery confirmation timed out; outcome is uncertain"));
    }, this.deliveryConfirmationTimeoutMs);
    const pending = {
      text: entry.text ?? "",
      contentDigest: entry.contentDigest!,
      receipt,
      promise,
      resolve: resolveDelivery,
      reject: rejectDelivery,
      timer,
    };
    this.pendingDeliveries.set(entry.id, pending);
    return promise;
  }

  private confirmedReceipt(
    entry: QueueEntry,
    confirmed: { receipt: DeliveryReceipt; text: string | null; contentDigest: string | null },
  ): DeliveryReceipt {
    const payloadMatches = confirmed.contentDigest
      ? confirmed.contentDigest === entry.contentDigest
      : confirmed.text === entry.text;
    if (!payloadMatches) {
      throw new Error("Codex queue entry id belongs to a different payload");
    }
    return confirmed.receipt;
  }

  private rememberConfirmedDelivery(turnId: string, value: unknown): void {
    const item = record(value);
    if (!item || stringField(item, "type") !== "userMessage") return;
    const clientId = stringField(item, "clientId");
    if (!clientId) return;
    const wireText = codexUserMessageText(item);
    let decoded: ReturnType<typeof decodeCodexStructuredUserText> | null = null;
    try { decoded = wireText === null ? null : decodeCodexStructuredUserText(wireText); }
    catch { /* Missing metadata cannot prove a payload, including image-only sends. */ }
    const text = decoded?.text ?? null;
    const contentDigest = decoded?.contentDigest ?? null;
    const previous = this.confirmedDeliveries.get(clientId);
    const steer = this.pendingSteers.get(clientId);
    const pending = this.pendingDeliveries.get(clientId);
    /* A digest proves the payload by itself, so the text is kept only for a
       message without one. Equal digests mean equal text. */
    const conflicting = previous !== undefined
      && (previous.contentDigest !== contentDigest || (contentDigest === null && previous.text !== text));
    const confirmed = {
      receipt: previous?.receipt ?? pending?.receipt ?? (steer ? { outcome: "steered" as const, turnId } : { outcome: "turn-started" as const, turnId }),
      text: conflicting || contentDigest !== null ? null : text,
      contentDigest: conflicting ? null : contentDigest,
    };
    this.confirmedDeliveries.delete(clientId);
    this.confirmedDeliveries.set(clientId, confirmed);
    boundMap(this.confirmedDeliveries, CONFIRMED_DELIVERY_MEMORY);
    if (steer) {
      this.pendingSteers.delete(clientId);
      try { this.confirmedReceipt(steer.entry, confirmed); steer.resolve(this.writerFenceAllowsActuation() ? "landed" : "unknown"); }
      catch { steer.resolve("unknown"); }
    }
    if (!pending) return;
    this.pendingDeliveries.delete(clientId);
    clearTimeout(pending.timer);
    try {
      pending.resolve(this.confirmedReceipt({
        id: clientId,
        text: pending.text,
        contentDigest: pending.contentDigest,
      }, confirmed));
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(safeError(error)));
    }
  }

  private flushPreRestoreEvents(): void {
    for (const event of this.preRestoreEvents.splice(0)) this.emit(event);
  }

  private beginBufferedNotificationReconciliation(): void {
    this.bufferedTerminalTurnIds.clear();
    this.bufferedActiveTurnId = null;
    const durableKeys: string[] = [];
    for (const event of this.events) {
      if (event.kind === "attention" && !this.attentions.has(event.id)) continue;
      const key = bufferedNotificationReplayKey(event);
      if (key) durableKeys.push(key);
    }
    const bufferedKeys: string[] = [];
    let activeTurnId = this.activeTurnId;
    for (const { message, silenceReceipt } of this.preRestoreMessages) {
      const method = typeof message.method === "string" ? message.method : null;
      if (!method) continue;
      const params = record(message.params) ?? {};
      const id = message.id;
      if (typeof id === "number" || typeof id === "string") {
        const key = bufferedNotificationReplayKey({
          kind: "attention",
          id: `${method}:${String(id)}`,
          method,
          attention: params,
        });
        if (key) bufferedKeys.push(key);
        continue;
      }
      /* The overlap is matched against what replay will actually emit, so a
         sibling thread's buffered frames are skipped here for the same reason
         `acceptNotification` rejects them — counting a key that never arrives
         would break the prefix match and replay the whole buffer (#1284). */
      if (this.foreignThreadNotification(params)) continue;
      const turnId = turnIdFromParams(params);
      if (method === "turn/started" && turnId) activeTurnId = turnId;
      if (method === "item/agentMessage/delta") {
        const key = bufferedNotificationReplayKey({
          kind: "delta",
          turnId: turnId ?? activeTurnId ?? "unknown",
          text: stringField(params, "delta") ?? "",
        });
        if (key) bufferedKeys.push(key);
      }
      const reasoning = reasoningDelta(method, params);
      if (turnId && reasoning && silenceReceipt) {
        const key = bufferedNotificationReplayKey({ kind: "item", turnId, phase: "started", item: reasoning,
          codexSilence: { ...silenceReceipt, output: true } });
        if (key) bufferedKeys.push(key);
      }
      if (method === "turn/completed" && turnId === activeTurnId) activeTurnId = null;
    }
    const maximum = Math.min(durableKeys.length, bufferedKeys.length);
    let overlap = 0;
    for (let length = maximum; length > 0; length -= 1) {
      const durableStart = durableKeys.length - length;
      if (bufferedKeys.slice(0, length).every((key, index) => key === durableKeys[durableStart + index])) {
        overlap = length;
        break;
      }
    }
    this.bufferedNotificationOverlap = bufferedKeys.slice(0, overlap);
  }

  private consumeBufferedNotification(event: UnsequencedEvent): boolean {
    const key = bufferedNotificationReplayKey(event);
    if (!key || this.bufferedNotificationOverlap[0] !== key) {
      this.bufferedNotificationOverlap = [];
      return false;
    }
    this.bufferedNotificationOverlap.shift();
    return true;
  }

  private endBufferedNotificationReconciliation(): void {
    this.bufferedNotificationOverlap = [];
    this.bufferedTerminalTurnIds.clear();
    this.bufferedActiveTurnId = null;
  }

  private flushPreRestoreMessages(resumeResult: unknown | null): void {
    const turns = new Map(resumedTurns(resumeResult).flatMap((turn) => {
      const turnId = stringField(turn, "id");
      return turnId ? [[turnId, turn] as const] : [];
    }));
    for (const { message, bytes, receivedAt, silenceReceipt } of this.preRestoreMessages.splice(0)) {
      this.preRestoreBytes -= bytes;
      if (message.method === "turn/completed") {
        const params = record(message.params) ?? {};
        const turnId = turnIdFromParams(params);
        const turn = turnId ? turns.get(turnId) : null;
        if (turn) this.reconcileTurnHistory(turn);
      }
      this.acceptParsedMessage(message, true, receivedAt, silenceReceipt);
      if (this.dead || this.releasing || this.released) break;
    }
    this.preRestoreBytes = 0;
  }

  private notifyStateListeners(): void {
    this.eventSync.publishState(this.stateListeners, this.currentState());
  }

  private closeSubscribers(): void {
    for (const subscriber of this.subscribers) {
      subscriber.closed = true;
      subscriber.wake?.();
    }
    this.subscribers.clear();
  }

  private setSessionStatus(status: "active" | "idle" | "unhosted" | "dead", activeFlags: string[]): void {
    const advertisedFlags = activeFlags.filter((flag) => flag !== STRUCTURED_IMAGE_CAPABILITY);
    if (this.imageInputSupport === "supported" && status !== "unhosted" && status !== "dead") {
      advertisedFlags.push(STRUCTURED_IMAGE_CAPABILITY);
    }
    this.engineStatus = status;
    this.activeFlags = advertisedFlags;
    this.emit({
      kind: "session-status",
      status,
      ...(advertisedFlags.length > 0 ? { activeFlags: [...advertisedFlags] } : {}),
    });
  }

  /** Whether this session's `codex_apps` lists `video_understanding.video_view`.
      Depends on the account (absent on some plans), so it is read from the
      live session; a failed read is retried on the next video. */
  private async hasVideoTool(): Promise<boolean> {
    if (!this.videoAppLaunched) return false;
    this.videoToolPresence ??= (async () => {
      const result = record(await this.rpc("mcpServerStatus/list", {
        threadId: this.identity.threadId, detail: "toolsAndAuthOnly",
        ...(this.protocol.hasRequestField("mcpServerStatus/list", "serverName") ? { serverName: "codex_apps" } : {}),
      }, Math.min(this.requestTimeoutMs, 15_000)));
      const entries = Array.isArray(result?.data) ? result.data : [];
      return entries.some(entry => stringField(entry, "name") === "codex_apps"
        && Object.hasOwn(record(record(entry)?.tools) ?? {}, CODEX_VIDEO_VIEW_TOOL));
    })().catch(() => false);
    const present = await this.videoToolPresence;
    if (!present) this.videoToolPresence = null;
    return present;
  }

  /**
   * Native input for the videos a delivered message names under the inbox or
   * the relay originals (videoInput.ts). With the Video Understanding app the
   * model is told to watch the file itself; otherwise it receives key frames
   * (under its image capability), the audio track (when the model takes audio)
   * or a local transcript, and a note naming whatever is missing. Never throws:
   * a video that cannot be processed leaves the message as it was.
   */
  private async videoInputItems(text: string): Promise<NativeQueueInput[]> {
    let files: string[];
    try { files = videoPathsInText(text, videoAttachmentRoots()); } catch { return []; }
    if (!files.length) return [];
    const deadlineAt = Date.now() + VIDEO_DELIVERY_BUDGET_MS;
    const items: NativeQueueInput[] = [];
    try {
      const model = this.currentImageModel();
      const modalities = modelInputModalities(this.modelCatalog, model);
      const cacheRoot = videoDigestRoot();
      const tool = codexVideoAppModel(model) && await this.hasVideoTool();
      for (const file of files.slice(0, MAX_VIDEOS_PER_MESSAGE)) {
        const probed = await probeVideo(file);
        if (probed.kind === "not-video") continue;
        if (probed.kind === "unavailable") {
          items.push({ type: "text", text: `\n[Video ${file} was not processed: ${probed.reason}. Open it by its path.]` });
          continue;
        }
        if (tool) {
          const toolPath = await videoToolPath(file, cacheRoot, deadlineAt);
          if (toolPath) { items.push({ type: "text", text: `\n${videoToolInstruction(file, probed.probe, toolPath)}` }); continue; }
        }
        const audio = modalities.includes("audio") && probed.probe.hasAudio;
        const digest = await digestVideo(file, probed.probe, {
          maxFrames: this.imageInputSupport === "supported" ? MAX_VIDEO_FRAMES : 0,
          audio, transcribe: !audio, cacheRoot, deadlineAt,
        });
        if (!tool && codexVideoAppModel(model)) digest.notes.unshift("The Video Understanding app is not available to this session, so key frames are attached instead.");
        items.push(...digest.frames.map(frame => ({ type: "localImage" as const, path: frame.path })));
        if (digest.audioPath) items.push({ type: "localAudio" as const, path: digest.audioPath });
        items.push({ type: "text", text: `\n${videoDigestText(digest, { audioAttached: Boolean(digest.audioPath) })}` });
      }
    } catch (error) {
      items.push({ type: "text", text: `\n[Attached video could not be processed: ${safeError(error)}. Open it by its path.]` });
    }
    return items;
  }

  private currentImageModel(): string | undefined {
    return this.activeTurnId ? this.reroutedModels.get(this.activeTurnId) ?? this.requestedModel : this.requestedModel;
  }

  private selectModel(model: string | undefined): void {
    const previous = this.imageInputSupport;
    this.imageInputSupport = this.modelCatalog === null ? "unknown"
      : modelSupportsImageInput(this.modelCatalog, model) ? "supported" : "unsupported";
    if (previous !== this.imageInputSupport) this.setSessionStatus(this.engineStatus, this.activeFlags);
  }

  private emitThreadStatus(status: ThreadStatus): void {
    if (status.type === "systemError") {
      /* app-server publishes `systemError` for an ordinary failed turn. Its
         error notification and terminal `turn/completed` follow on the same
         live process, and the next turn clears the status. Preserve that
         recovery lifecycle and project the loaded thread as idle. */
      this.setSessionStatus("idle", status.activeFlags);
      return;
    }
    const mapped = status.type === "notLoaded" ? "unhosted" : status.type;
    this.setSessionStatus(mapped, status.activeFlags);
  }

  private rpc(method: string, params: JsonObject = {}, timeoutMs = this.requestTimeoutMs, preserveHost = false): Promise<unknown> {
    try { this.openingAuthority?.(); } catch (error) { return Promise.reject(error); }
    if (this.dead || this.releasing || this.released) return Promise.reject(new Error("Codex app-server host is unavailable"));
    try { this.protocol.assertRequest(method, params, this.experimentalApi); } catch (error) { return Promise.reject(error); }
    const id = this.nextRpcId++;
    if (preserveHost && method === "thread/inject_items") this.noticeRequestId = id;
    if (REPLAY_ENVELOPE_METHODS.has(method)) this.trackReplayEnvelopeRequest(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (method === "thread/read" || preserveHost) this.rememberLateThreadReadResponse(id, timeoutMs);
        const error = new Error(`${method} timed out${MUTATING_RPC_METHODS.has(method) ? "; outcome is uncertain" : ""}`);
        reject(error);
        if (MUTATING_RPC_METHODS.has(method) && !preserveHost) this.fail(error);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private rememberLateThreadReadResponse(id: number, timeoutMs: number): void {
    const now = Date.now();
    for (const [lateId, expiresAt] of this.lateThreadReadResponses) {
      if (expiresAt <= now) this.lateThreadReadResponses.delete(lateId);
    }
    const ttlMs = Math.max(timeoutMs * LATE_THREAD_READ_RESPONSE_TTL_MULTIPLIER, MIN_LATE_THREAD_READ_RESPONSE_TTL_MS);
    this.lateThreadReadResponses.set(id, now + ttlMs);
    while (this.lateThreadReadResponses.size > MAX_LATE_THREAD_READ_RESPONSES) {
      const oldestId = this.lateThreadReadResponses.keys().next().value;
      if (oldestId === undefined) break;
      this.lateThreadReadResponses.delete(oldestId);
    }
  }

  private consumeLateThreadReadResponse(id: number): boolean {
    const expiresAt = this.lateThreadReadResponses.get(id);
    if (expiresAt === undefined) return false;
    this.lateThreadReadResponses.delete(id);
    return expiresAt > Date.now();
  }

  private notify(method: string, params: JsonObject): void {
    this.openingAuthority?.();
    this.protocol.assertNotification(method, params);
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: JsonObject): void {
    try { this.child.stdin.write(`${JSON.stringify(message)}\n`); }
    catch (error) { this.fail(new Error(`Codex app-server stdin failed: ${safeError(error)}`)); }
  }

  private boundImageBodies(item: unknown): unknown {
    const sink: ImageSink = {
      store: (data, mime) => {
        const store = runtimeImageStore();
        const [ref] = store.putMany([{ base64: data.toString("base64"), mime }]);
        return ref ? store.pathFor(ref) : null;
      },
    };
    try { return sanitizeCodexImageFrame(item, sink).value; }
    catch {
      return item;
    }
  }

  private acceptStdout(chunk: string): void {
    let rest = chunk;
    while (rest) {
      if (this.dead || this.releasing || this.released) {
        this.stdoutBuffer = "";
        this.replayReduction = null;
        return;
      }
      rest = this.replayReduction ? this.feedReplayReduction(rest) : this.acceptPlainStdout(rest);
    }
    if (this.dead || this.releasing || this.released) {
      this.stdoutBuffer = "";
      this.replayReduction = null;
    }
  }

  /** Plain JSONL admission; returns any bytes to reprocess in replay-reduction mode. */
  private acceptPlainStdout(chunk: string): string {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
        if (this.awaitedReplayEnvelopeId(line) === null) {
          this.fail(new Error("Codex app-server emitted an oversized JSONL frame"));
          return "";
        }
        const remainder = this.stdoutBuffer;
        this.stdoutBuffer = "";
        this.replayReduction = new CodexReplayFrameReducer(REPLAY_FRAME_BUDGETS);
        if (!this.feedReplayFrame(line)) return "";
        this.finishReplayReduction();
        return this.dead || this.releasing || this.released ? "" : remainder;
      }
      if (line) this.acceptMessage(line);
      if (this.dead || this.releasing || this.released) {
        this.stdoutBuffer = "";
        return "";
      }
      newline = this.stdoutBuffer.indexOf("\n");
    }
    const bufferedBytes = Buffer.byteLength(this.stdoutBuffer);
    if (bufferedBytes > REPLAY_REDUCTION_THRESHOLD_BYTES && this.awaitedReplayEnvelopeId(this.stdoutBuffer) !== null) {
      const buffered = this.stdoutBuffer;
      this.stdoutBuffer = "";
      this.replayReduction = new CodexReplayFrameReducer(REPLAY_FRAME_BUDGETS);
      return buffered;
    }
    if (bufferedBytes > MAX_LINE_BYTES) {
      this.fail(new Error("Codex app-server emitted an oversized JSONL frame"));
      this.stdoutBuffer = "";
    }
    return "";
  }

  /** Streams the awaited replay envelope; returns bytes after the frame's newline. */
  private feedReplayReduction(chunk: string): string {
    const newline = chunk.indexOf("\n");
    if (!this.feedReplayFrame(newline === -1 ? chunk : chunk.slice(0, newline))) return "";
    if (newline === -1) return "";
    this.finishReplayReduction();
    return this.dead || this.releasing || this.released ? "" : chunk.slice(newline + 1);
  }

  private feedReplayFrame(text: string): boolean {
    try {
      this.replayReduction!.feed(text);
      return true;
    } catch (error) {
      this.replayReduction = null;
      this.fail(error instanceof ReplayFrameOverflowError ? error : new Error(safeError(error)));
      return false;
    }
  }

  private finishReplayReduction(): void {
    const reducer = this.replayReduction!;
    this.replayReduction = null;
    let reduced: string;
    try {
      reduced = reducer.finish().trim();
      if (Buffer.byteLength(reduced) > MAX_LINE_BYTES) {
        reduced = shrinkReducedReplayFrame(reduced, MAX_LINE_BYTES, REPLAY_FRAME_BUDGETS).trim();
      }
    } catch (error) {
      this.fail(error instanceof ReplayFrameOverflowError ? error : new Error(safeError(error)));
      return;
    }
    if (Buffer.byteLength(reduced) > MAX_LINE_BYTES) {
      this.fail(new Error("Codex app-server emitted an oversized JSONL frame"));
      return;
    }
    if (reduced) this.acceptMessage(reduced);
  }

  /** The numeric id when this frame opens as the response to an awaited replay read. */
  private awaitedReplayEnvelopeId(text: string): number | null {
    const match = REPLAY_RESPONSE_PREFIX.exec(text.slice(0, 64).trimStart());
    if (!match) return null;
    const id = Number(match[1]);
    return this.replayEnvelopeRequestIds.has(id) ? id : null;
  }

  private trackReplayEnvelopeRequest(id: number): void {
    this.replayEnvelopeRequestIds.add(id);
    while (this.replayEnvelopeRequestIds.size > MAX_TRACKED_REPLAY_ENVELOPE_REQUESTS) {
      const oldest = this.replayEnvelopeRequestIds.values().next().value;
      if (oldest === undefined) break;
      this.replayEnvelopeRequestIds.delete(oldest);
    }
  }

  private acceptStderr(chunk: string): void {
    this.stderrTail += chunk;
    while (Buffer.byteLength(this.stderrTail, "utf8") > MAX_STDERR_TAIL_BYTES) {
      this.stderrTail = this.stderrTail.slice(Math.max(1, Math.floor(this.stderrTail.length / 4)));
    }
  }

  private acceptMessage(line: string): void {
    const receivedAt = new Date().toISOString();
    let message: JsonObject | null;
    try { message = record(JSON.parse(line)); } catch { message = null; }
    if (!message) {
      this.fail(new Error("Codex app-server emitted malformed JSON-RPC"));
      return;
    }
    const silenceReceipt = typeof message.method === "string" && ["item/started", "item/completed", "item/agentMessage/delta",
      "item/reasoning/summaryTextDelta", "item/reasoning/textDelta"].includes(message.method)
      ? this.turnSilence.captureCodexReceipt() : undefined;
    if (typeof message.method === "string" && !this.eventLedgerRestored) {
      const bytes = Buffer.byteLength(line);
      if (this.preRestoreEvents.length + this.preRestoreMessages.length >= MAX_PRE_RESTORE_FRAMES
        || this.preRestoreBytes + bytes > MAX_PRE_RESTORE_BYTES) {
        this.fail(new Error("Codex app-server pre-restore notification buffer exceeded its bounded capacity"));
        return;
      }
      this.preRestoreMessages.push({ message, bytes, receivedAt, silenceReceipt });
      this.preRestoreBytes += bytes;
      return;
    }
    this.acceptParsedMessage(message, false, receivedAt, silenceReceipt);
  }

  /** Gate waits use the same fsynced request/dispatch/resolution receipts as
   * native approvals. The in-memory map owns only the current observation. */
  private acceptGateCheck(id: string | number, params: JsonObject, receivedAt?: string): void {
    const identity = codexRequestIdentity(this.callbackGeneration, "item/tool/call", id, params);
    const requestDigest = codexRequestDigest(params);
    const existing = [...this.callbackReceipts].find(([, receipt]) => sameCodexRequest(receipt.identity, identity));
    if (existing) {
      if (existing[1].requestDigest !== requestDigest) { this.protocolAnomalies++; this.notifyStateListeners(); return; }
      // Attached duplicates and terminal receipts never send another reply.
      if (existing[1].serverResolution || this.gateCheckRequests.has(id)) return;
      const attention = this.attentions.get(existing[0]);
      if (!attention || existing[1].dispatch && (attention.origin !== "restored" || !existing[1].gateWait?.result)) return;
      attention.origin = "current";
      attention.params = params;
      this.startGateCheck(existing[0], attention, existing[1].gateWait?.result);
      return;
    }
    if ([...this.callbackReceipts.values()].some(receipt => receipt.identity.generation === this.callbackGeneration && receipt.identity.requestId === id)) {
      this.protocolAnomalies++; this.notifyStateListeners(); return;
    }
    // Every gate receipt carries gateWait, so a refusal's reply is retained and
    // replayed like a verdict; a refused wait just has no run id.
    let gateWait: NonNullable<CodexRequestReceipt["gateWait"]> = {};
    try { gateWait = { runId: prepareGateCheckTool(params.arguments, this.gateCheckRoot).runId }; }
    catch { /* The tool returns the precise refusal without reading foreign output. */ }
    const attentionId = `item/tool/call:${String(id)}:${codexRequestDigest(identity)}`;
    const attention: PendingAttention = { rpcId: id, method: "item/tool/call", origin: "current", params, isBlocking: false,
      receipt: { identity, requestDigest, receivedAt: receivedAt ?? new Date().toISOString(), gateWait } };
    this.setAttention(attentionId, attention);
    this.persistAttention(attentionId, attention);
    if (!this.ledgerFailed) this.startGateCheck(attentionId, attention);
  }

  private startGateCheck(attentionId: string, attention: PendingAttention, replayResult?: GateCheckResult): void {
    const { rpcId: id, params } = attention;
    if (this.gateCheckRequests.has(id) || attention.receipt?.dispatch && !replayResult || attention.receipt?.serverResolution) return;
    const waitAbort = new AbortController();
    this.gateCheckRequests.set(id, { turnId: params.turnId, abort: waitAbort });
    const connected = () => !this.dead && !this.released && !this.releasing && !this.ledgerFailed && this.writerFenceAllowsActuation();
    const current = () => connected() && params.threadId === this.identity.threadId && params.turnId === this.activeTurnId
      && attention.receipt?.identity.generation === this.callbackGeneration && this.attentions.get(attentionId) === attention;
    const answer = async () => {
      // Record the wait before taking custody of its result.
      await this.eventSync.through();
      const runId = attention.receipt?.gateWait?.runId ?? "unavailable";
      const refuse = (text: string) => gateCheckResultForRequest(params, { success: false, contentItems: [{ type: "inputText", text }] });
      let result: GateCheckResult;
      try {
        this.openingAuthority?.();
        decodeCodexServerRequest(this.protocol, id, attention.method, params);
        if (!current()) throw new Error("gate wait does not belong to the current native turn");
        result = replayResult ?? gateCheckResultForRequest(params, await runGateCheckTool(params.arguments, this.gateCheckRoot,
          AbortSignal.any([this.gateCheckAbort.signal, waitAbort.signal]), attention.receipt?.gateWait?.runId));
      } catch (error) {
        result = refuse(`Check result unknown (runId=${runId}): ${safeError(error)}`);
      }
      if (!connected() || this.attentions.get(attentionId) !== attention || attention.receipt?.serverResolution) return;
      this.openingAuthority?.();
      if (!current()) result = refuse(`gate wait owner changed; result unknown (runId=${runId})`);
      encodeCodexServerResponse(this.protocol, attention.method, result, params);
      attention.receipt = { ...attention.receipt!, gateWait: { ...attention.receipt?.gateWait, result },
        dispatch: { digest: codexRequestDigest(result), at: new Date().toISOString() } };
      this.persistAttention(attentionId, attention);
      await this.eventSync.through();
      if (!connected() || this.attentions.get(attentionId) !== attention || attention.receipt.serverResolution) return;
      this.openingAuthority?.();
      attention.sent = true;
      this.write({ jsonrpc: "2.0", id, result });
      this.settleGateCheck(attentionId, attention);
    };
    void answer().catch(error => this.fail(new Error(safeError(error)))).finally(() => this.gateCheckRequests.delete(id));
  }

  /** Native Codex sends no `serverRequest/resolved` for an answered dynamic
   * tool call (`item/tool/call`), so the host's own reply is the terminal step
   * of a gate wait. A crash between the write and this record replays the
   * retained reply once, which Codex ignores as an answer to an unknown id.
   * A restored wait whose native turn or generation is gone retires with its
   * recovery receipt: no callback is left to answer. */
  private settleGateCheck(attentionId: string, attention: PendingAttention, recovery?: NonNullable<CodexRequestReceipt["recovery"]>): void {
    if (!attention.receipt || this.attentions.get(attentionId) !== attention) return;
    const receipt: CodexRequestReceipt = recovery
      ? { ...attention.receipt, recovery: attention.receipt.recovery ?? recovery }
      : { ...attention.receipt, serverResolution: { at: new Date().toISOString(), outcome: "answered" } };
    attention.receipt = receipt;
    this.deleteAttention(attentionId);
    this.emit({ kind: "attention-resolved", id: attentionId, resolution: recovery ? "host-restarted" : "answered", codexReceipt: receipt });
    if (!this.ledgerFailed) this.rememberCallbackReceipt(attentionId, receipt);
  }

  private acceptParsedMessage(message: JsonObject, reconcileBufferedLifecycle = false, receivedAt?: string,
    silenceReceipt?: CodexSilenceReceipt): void {
    // Codex can include its entire list of methods in a refusal. Discard
    // this diagnostic only for our optional notice, keeping envelope checks.
    if (typeof message.id === "number" && message.id === this.noticeRequestId && !("method" in message)) {
      this.noticeRequestId = undefined;
      const error = record(message.error);
      if (error && typeof error.message === "string" && error.message.length <= 8192) {
        error.message = "optional notice refused";
      }
    }
    try { parseAppServerMessage(message); }
    catch (error) { this.fail(error instanceof Error ? error : new Error("Invalid Codex protocol envelope")); return; }
    const id = message.id;
    const method = typeof message.method === "string" ? message.method : null;
    if ((typeof id === "number" || typeof id === "string") && !method) {
      if (typeof id !== "number") { this.protocolAnomalies++; this.notifyStateListeners(); return; }
      this.replayEnvelopeRequestIds.delete(id);
      const pending = this.pending.get(id);
      if (!pending && this.consumeLateThreadReadResponse(id)) return;
      if (!pending) { this.protocolAnomalies++; this.notifyStateListeners(); return; }
      this.pending.delete(id);
      clearTimeout(pending.timer);
      const error = record(message.error);
      if (error) {
        const message = `Codex app-server request failed: ${safeError(error.message ?? "unknown error")}`;
        pending.reject(typeof error.code === "number" && Number.isInteger(error.code)
          ? new NativeQueueProtocolRefusal(error.code, message) : new Error(message));
      }
      else {
        // Canonicalize start, resume and subsequent thread/read replies alike.
        if (this.cleanHome) {
          const result = record(message.result);
          const thread = record(result?.thread) ?? result;
          if (thread && typeof thread.path === "string") thread.path = this.cleanHome.transcript(thread.path);
        }
        pending.resolve(message.result);
      }
      return;
    }
    if (!method) return this.fail(new Error("Codex app-server message has no method"));
    const params = record(message.params) ?? {};
    if (typeof id === "number" || typeof id === "string") {
      if (method === "item/tool/call" && params.tool === gateCheckTool.name) {
        try { decodeCodexServerRequest(this.protocol, id, method, params); }
        catch (error) {
          this.protocolAnomalies++;
          this.notifyStateListeners();
          this.write({ jsonrpc: "2.0", id, error: { code: -32602, message: safeError(error) } });
          return;
        }
        this.acceptGateCheck(id, params, receivedAt);
        return;
      }
      const identity = codexRequestIdentity(this.callbackGeneration, method, id, params);
      const existing = [...this.callbackReceipts].find(([, receipt]) => sameCodexRequest(receipt.identity, identity));
      const requestDigest = codexRequestDigest(params);
      if (existing) {
        if (existing[1].requestDigest !== requestDigest) { this.protocolAnomalies++; this.notifyStateListeners(); return; }
        const restored = this.attentions.get(existing[0]);
        if (restored?.origin === "restored" && !existing[1].serverResolution) {
          restored.origin = "current";
          restored.params = params;
          restored.receipt = { ...existing[1] };
          if (!restored.receipt.dispatch) delete restored.receipt.recovery;
          // Replay restores custody while dispatch still lacks a resolution receipt.
          else if (!restored.receipt.recovery) restored.receipt.recovery = {
            at: new Date().toISOString(), outcome: "delivery-uncertain", reason: "resumed-without-callback",
          };
          this.persistAttention(existing[0], restored);
        }
        // The original callback and its dispatch receipt remain authoritative.
        return;
      }
      if ([...this.callbackReceipts.values()].some(receipt => receipt.identity.generation === this.callbackGeneration && receipt.identity.requestId === id)) {
        this.protocolAnomalies++;
        this.notifyStateListeners();
        return;
      }
      let protocolError: string | undefined;
      try { decodeCodexServerRequest(this.protocol, id, method, params); }
      catch (error) { protocolError = `Codex request cannot be answered: ${safeError(error)}; raw answers are disabled`; this.protocolAnomalies++; }
      // Runtime attention IDs share one journal across conversations. Include
      // the native owner and typed RPC identity so concurrent hosts cannot alias.
      const baseAttentionId = `${method}:${String(id)}:${codexRequestDigest(identity)}`;
      const currentRequest = [...this.attentions].find(([, attention]) => attention.origin === "current" && attention.rpcId === id && attention.method === method);
      let attentionId = currentRequest?.[0] ?? baseAttentionId;
      if (!currentRequest && (this.attentions.has(attentionId) || this.callbackReceipts.has(attentionId))) {
        const generation = `${baseAttentionId}:generation-${this.cursor + 1}`;
        attentionId = generation;
        let collision = 0;
        while (this.attentions.has(attentionId) || this.callbackReceipts.has(attentionId)) attentionId = `${generation}:${++collision}`;
      }
      const attention: PendingAttention = { rpcId: id, method, origin: "current", params, isBlocking: !isNonblockingCodexQuestion(method, params), receipt: {
        identity, requestDigest, receivedAt: receivedAt ?? new Date().toISOString(), ...(protocolError ? { protocolError } : {}),
      } };
      this.setAttention(attentionId, attention);
      this.persistAttention(attentionId, attention);
      return;
    }
    if (!this.protocol.hasMethod("ServerNotification", method)) { this.protocolAnomalies++; this.notifyStateListeners(); return; }
    if (method === "modelProvider/authRecoveryStarted" || method === "modelProvider/authRecoveryCompleted") {
      const valid = params.threadId === this.identity.threadId && typeof params.turnId === "string" && params.turnId.length > 0
        && typeof params.provider === "string" && typeof params.message === "string";
      this.authRecovery = !valid ? "unknown" : method.endsWith("Started") ? "started" : "completed-unverified";
      this.notifyStateListeners();
    }
    if (this.nativeQueue?.queue.handleNotification(method, params)) {
      this.nativeQueueRevision++;
      this.emit({ kind: "native-queue-changed", threadId: this.identity.threadId });
    }
    this.acceptNotification(method, params, reconcileBufferedLifecycle, receivedAt, silenceReceipt);
  }

  /**
   * True when a thread-scoped notification names a thread this host does not
   * own (issue #1284).
   *
   * One app-server connection serves a whole tree of threads, not just the one
   * this host started. A native sub-agent — `AgentControl` spawn, and the
   * `review` / `compact` / `memory_consolidation` sources beside it — runs as a
   * real child thread (`Thread.parentThreadId`) on this same stdio pipe, and
   * every `turn/*` and `item/*` notification it produces carries the child's own
   * `threadId`. Accepted here, those frames enter the parent's ledger with the
   * child's turn id, so the live projection alternates between two turn ids and
   * opens a fresh live item on every switch — the column of mid-sentence
   * fragments the operator saw, and a `turn/completed` that idles the parent's
   * session while its own answer is still streaming.
   *
   * Nothing the parent produced is lost by the rejection: the child's stream was
   * never part of the parent's transcript, the parent's own record of the
   * delegation arrives as its own `collabAgentToolCall` / `subAgentActivity`
   * items on this thread, and the child's rollout is a transcript in its own
   * right, so the child's stream still has the child's own view to render in.
   *
   * A frame carrying no `threadId` belongs to the owned thread by default. The
   * field is required on every thread-scoped notification handled here, so its
   * absence means a protocol shape older than the schema this was read from —
   * and silently dropping the parent's own stream is a far worse failure than
   * admitting a stray frame.
   */
  private foreignThreadNotification(params: JsonObject): boolean {
    const threadId = stringField(params, "threadId");
    return threadId !== null && threadId !== this.identity.threadId;
  }

  private acceptNotification(method: string, params: JsonObject, reconcileBufferedLifecycle = false, receivedAt?: string,
    silenceReceipt?: CodexSilenceReceipt): void {
    const accountingAt = reconcileBufferedLifecycle ? undefined : receivedAt ?? new Date().toISOString();
    const source = reconcileBufferedLifecycle ? "buffered" : "live";
    /* #1629: the canonical transcript. These are the app-server's own
       notifications, so they survive a data-channel drop and are what the
       thread's committed timeline is built from. Answered before the pending
       start check because they arrive throughout the call, not around it. */
    if (CANONICAL_REALTIME_TRANSCRIPT_METHODS.has(method)) {
      if (stringField(params, "threadId") !== this.identity.threadId) return;
      const segment = this.realtimeTranscript.observe(method, params);
      if (segment) {
        this.emit({
          kind: "voice-transcript",
          realtimeSessionId: segment.realtimeSessionId,
          segmentId: segment.id,
          role: segment.role,
          text: segment.text,
          final: segment.final,
        });
      }
      return;
    }
    if (method === "thread/realtime/started") {
      const pending = this.pendingRealtimeStart;
      if (!pending || stringField(params, "threadId") !== this.identity.threadId) return;
      pending.started = true;
      pending.realtimeSessionId = stringField(params, "realtimeSessionId");
      this.realtimeSessionId = pending.realtimeSessionId;
      this.realtimeTranscript.begin(pending.realtimeSessionId ?? "");
      this.resumeVoiceStreams();
      this.resolveRealtimeStart();
      return;
    }
    if (method === "thread/realtime/sdp") {
      const pending = this.pendingRealtimeStart;
      if (!pending || stringField(params, "threadId") !== this.identity.threadId) return;
      pending.sdp = stringField(params, "sdp");
      if (!pending.sdp) {
        this.rejectRealtimeStart(new Error("Codex app-server returned an empty WebRTC SDP answer"));
        return;
      }
      this.resolveRealtimeStart();
      return;
    }
    if (method === "thread/realtime/error") {
      if (stringField(params, "threadId") !== this.identity.threadId) return;
      const message = stringField(params, "message") ?? "Codex realtime session failed";
      this.recordRealtimeFailure(message);
      this.rejectRealtimeStart(new Error(message));
      return;
    }
    if (method === "thread/realtime/closed") {
      if (stringField(params, "threadId") !== this.identity.threadId) return;
      const reason = stringField(params, "reason") ?? "Codex realtime session closed";
      /* `closed` always trails `error`; the error carries the backend's actual
         words, so it wins and the close reason only fills an empty slot. */
      this.recordRealtimeFailure(reason, { keepExisting: true });
      this.rejectRealtimeStart(new Error(reason));
      return;
    }
    const turnId = turnIdFromParams(params);
    if (method === "serverRequest/resolved") {
      const requestId = params.requestId;
      if (typeof requestId !== "number" && typeof requestId !== "string") return;
      const resolved = [...this.attentions.entries()].find(([, attention]) =>
        (attention.origin === "current" || attention.receipt?.identity.generation === this.callbackGeneration) && attention.rpcId === requestId
        && (attention.receipt?.identity.threadId === null || attention.receipt?.identity.threadId === params.threadId));
      if (!resolved) return;
      this.gateCheckRequests.get(requestId)?.abort.abort();
      const answer = resolved[1].answer;
      const previous = resolved[1].receipt;
      // A server-side cancellation can arrive during the dispatch sync.
      const resolution = previous?.dispatch && resolved[1].sent ? "answered" : "server-resolved";
      const receipt: CodexRequestReceipt | undefined = previous ? { ...previous, serverResolution: { at: receivedAt ?? new Date().toISOString(), outcome: resolution } } : undefined;
      this.deleteAttention(resolved[0]);
      this.emit({ kind: "attention-resolved", id: resolved[0], resolution, ...(receipt ? { codexReceipt: receipt } : {}) });
      if (this.ledgerFailed) {
        if (answer) { clearTimeout(answer.timer); answer.reject(new StructuredAnswerError("Codex resolution could not be persisted; delivery is uncertain", "uncertain")); }
        return;
      }
      if (receipt) this.rememberCallbackReceipt(resolved[0], receipt);
      if (answer) {
        clearTimeout(answer.timer);
        void this.eventSync.acknowledge(undefined).then(() => {
          if (resolution === "answered") answer.resolve();
          else answer.reject(new Error("Codex request was resolved before dispatch"));
        }, answer.reject);
      }
      return;
    }
    /* Everything below this line projects into the owned thread's conversation,
       so a frame belonging to another thread on this connection stops here.
       The approval surface above is deliberately outside the gate: a child's
       request arrives on this connection and has no other answerer, so refusing
       it — or refusing only its `serverRequest/resolved` and stranding the
       attention it opened — would strand work the parent delegated. */
    if (this.foreignThreadNotification(params)) return;
    if (method === "model/rerouted") {
      const model = stringField(params, "toModel");
      if (!turnId || !model) { this.protocolAnomalies += 1; return; }
      if (this.terminatedTurnIds.has(turnId)) return;
      // A reroute may precede the start reply/notification. Keep it by turn ID
      // without changing the configured model for subsequent turns.
      this.reroutedModels.set(turnId, model);
      if (this.reroutedModels.size > 64) {
        const oldest = this.reroutedModels.keys().next().value;
        if (oldest !== undefined) this.reroutedModels.delete(oldest);
      }
      if (this.activeTurnId === turnId) {
        this.selectModel(model);
        this.notifyStateListeners();
      }
      return;
    }
    if (method === "item/autoApprovalReview/started" || method === "item/autoApprovalReview/completed") {
      const reviewId = stringField(params, "reviewId");
      if (reviewId) this.emit({
        kind: "item", turnId: turnId ?? this.activeTurnId,
        item: { type: "autoApprovalReview", id: reviewId },
        phase: method.endsWith("/started") ? "started" : "completed",
      });
      return;
    }
    if (method === "turn/started" && turnId) {
      if (reconcileBufferedLifecycle) {
        const historicalStart = this.events.some((event) => event.kind === "turn-started" && event.turnId === turnId);
        const historicalTerminal = this.events.some((event) => event.kind === "turn-ended" && event.turnId === turnId);
        if (historicalStart && (historicalTerminal || this.activeTurnId !== null)) return;
      }
      this.cancelledVoiceTurns.delete(turnId);
      if (reconcileBufferedLifecycle) this.bufferedActiveTurnId = turnId;
      this.activeTurnId = turnId;
      this.selectModel(this.currentImageModel());
      this.emit({ kind: "turn-started", turnId, accountingAt });
      return;
    }
    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const item = reasoningDelta(method, params);
      if (turnId && item && this.writerFenceAllowsActuation()
        && (reconcileBufferedLifecycle || turnId === this.activeTurnId)) {
        const event: UnsequencedEvent = { kind: "item", turnId, accountingAt, phase: "started", item,
          ...(silenceReceipt ? { codexSilence: { ...silenceReceipt, output: true } } : {}) };
        if (!reconcileBufferedLifecycle || !this.consumeBufferedNotification(event)) this.emit(event, source);
      }
      return;
    }
    if (method === "item/agentMessage/delta") {
      /* The agent message this fragment belongs to: one message is one text part. */
      const partKey = stringField(params, "itemId");
      const delta = stringField(params, "delta") ?? "";
      const event = {
        kind: "delta" as const,
        turnId: turnId ?? this.activeTurnId ?? "unknown",
        text: delta,
        ...(silenceReceipt && delta.trim() ? { codexSilence: { ...silenceReceipt, output: true as const } } : {}),
        ...(partKey ? { partKey } : {}),
      };
      if (!reconcileBufferedLifecycle || !this.consumeBufferedNotification(event)) {
        this.emit(event, source);
        this.observeVoiceDelta(event.turnId, event.text);
      }
      return;
    }
    if ((method === "item/started" || method === "item/completed") && "item" in params) {
      if (method === "item/completed" && turnId) this.rememberConfirmedDelivery(turnId, params.item);
      const eventTurnId = turnId ?? this.activeTurnId;
      const phase = method === "item/started" ? "started" : "completed";
      const native = record(params.item);
      if (reconcileBufferedLifecycle && eventTurnId) {
        const terminal = this.events.some((event) => event.kind === "turn-ended" && event.turnId === eventTurnId);
        if (terminal) return;
        const replayKey = itemReplayKey(params.item);
        const duplicate = this.events.some((event) => event.kind === "item"
          && event.turnId === eventTurnId
          && event.phase === phase
          && itemReplayKey(event.item) === replayKey
          && (event.codexSilence || event.accountingAt
            || native?.type !== "sleep" && record(event.item)?.status === native?.status));
        if (duplicate) return;
        const started = this.events.some((event) => event.kind === "turn-started" && event.turnId === eventTurnId);
        if (!started) {
          this.activeTurnId = eventTurnId;
          this.emit({ kind: "turn-started", turnId: eventTurnId });
        }
      }
      const voiceResponse = phase === "completed" && eventTurnId
        ? this.finalizeVoiceStreamItem(eventTurnId, params.item)
        : undefined;
      const item = native?.type === "sleep" ? {
        ...native,
        ...(phase === "started"
          ? { startedAtMs: params.startedAtMs ?? native.startedAtMs, completedAtMs: null }
          : { completedAtMs: params.completedAtMs ?? native.completedAtMs }),
      } : params.item;
      const operationId = native?.type === "userMessage" ? stringField(native, "clientId") : null;
      // The buffer drains into the ledger before restoring the active watchdog.
      this.emit({
        kind: "item", accountingAt,
        turnId: eventTurnId,
        item: this.boundImageBodies(item),
        phase,
        ...(silenceReceipt ? { codexSilence: meaningfulModelProgress(record(item) ?? {})
          ? { ...silenceReceipt, output: true } : silenceReceipt } : {}),
        ...((native?.type === "userMessage" || (native?.type === "mcpToolCall" && native.server === "viewer")) && turnId && stringField(params, "threadId") === this.identity.threadId
          ? { codexItemIdentity: { threadId: this.identity.threadId, turnId } } : {}),
        ...(voiceResponse !== undefined ? { voiceResponse } : {}),
        ...(operationId && receivedAt ? { deliveryEcho: { operationId, at: receivedAt, attachedAt: new Date().toISOString() } } : {}),
      }, source);
      /* #862: the compaction item is the completion signal for a manual
         compact control. It is read after the emit so the durable event ledger
         carries the evidence before any receipt terminalizes on it. */
      if (record(params.item)?.type === "contextCompaction") this.acceptCompactionItem(params.item, phase);
      this.observeToolItem(params.item, phase, eventTurnId);
      return;
    }
    if (method === "turn/completed" && turnId) {
      for (const wait of this.gateCheckRequests.values()) if (wait.turnId === turnId) wait.abort.abort();
      const turn = record(params.turn);
      const status = terminalStatus(turn?.status);
      if (reconcileBufferedLifecycle) this.bufferedTerminalTurnIds.add(turnId);
      if (reconcileBufferedLifecycle && this.bufferedActiveTurnId === turnId) this.bufferedActiveTurnId = null;
      if (reconcileBufferedLifecycle
        && this.events.some((event) => event.kind === "turn-ended" && event.turnId === turnId)) return;
      if (this.activeTurnId === turnId) this.activeTurnId = null;
      if (reconcileBufferedLifecycle
        && !this.events.some((event) => event.kind === "turn-started" && event.turnId === turnId)) {
        this.emit({ kind: "turn-started", turnId, accountingAt });
      }
      if (status !== "completed") {
        this.cancelVoiceStream(turnId);
      } else {
        const stream = this.voiceStreams.get(turnId);
        if (stream) this.clearVoiceStreamTimer(stream);
        this.voiceStreams.delete(turnId);
      }
      this.emit({ kind: "turn-ended", turnId, status, accountingAt });
      this.settlePendingCompactionsFromTerminalTurn(turn, status);
      for (const [itemId, itemTurn] of this.openToolItems) if (itemTurn === turnId) this.openToolItems.delete(itemId);
      /* Only this host's own boundary interrupt counts as the cut: a turn the
         operator stopped, or one that finished, owes no continuation. */
      if (this.armedTierCut?.turnId === turnId) this.settleArmedTierCut(this.armedTierCut.interrupting ? "cut" : "turn-ended");
      return;
    }
    if (method === "thread/settings/updated") {
      if (stringField(params, "threadId") === this.identity.threadId) {
        const settings = record(params.threadSettings);
        const tier = settings?.serviceTier;
        if (tier === null || typeof tier === "string") this.echoedServiceTier = { tier };
      }
      return;
    }
    if (method === "account/rateLimits/updated") {
      this.emit({ kind: "limits", snapshot: params });
      return;
    }
    if (method === "thread/compacted") {
      this.acceptCompactedNotification(params);
      return;
    }
    if (method === "thread/status/changed") {
      const status = threadStatus(params);
      if (status) this.emitThreadStatus(status);
    }
  }

  private fail(error: Error, activeFlags: string[] = []): void {
    this.gateCheckAbort.abort();
    if (this.dead || this.released) return;
    this.clearVoiceStreamTimers();
    this.dead = true;
    this.failure = error;
    this.activeTurnId = null;
    this.rejectRealtimeStart(error);
    this.rejectPendingAnswers(error);
    this.rejectPendingDeliveries(error);
    this.rejectPendingCompactions(error);
    this.settleArmedTierCut("host-gone");
    this.clearAttentions();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(safeError(error)));
    }
    this.pending.clear();
    this.setSessionStatus("dead", activeFlags);
    this.closeSubscribers();
    this.startFailureCleanup();
  }

  private failWithoutLedger(error: Error): void {
    if (this.dead || this.released) return;
    this.dead = true;
    this.failure = error;
    this.engineStatus = "dead";
    this.activeFlags = [];
    this.activeTurnId = null;
    this.rejectRealtimeStart(error);
    this.rejectPendingAnswers(error);
    this.rejectPendingDeliveries(error);
    this.rejectPendingCompactions(error);
    this.clearAttentions();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(safeError(error)));
    }
    this.pending.clear();
    this.notifyStateListeners();
    this.closeSubscribers();
    this.startFailureCleanup();
  }

  private startFailureCleanup(): void {
    // Socket failure and child close can arrive outside the active release's
    // async context. The admitted attempt owns every remaining signal. Keep
    // the observer's checkpoint on the same side of the outer retirement.
    const admitted = this.releasePromise;
    const fenceExit = this.releaseFenceExit;
    const releaseWithOwnTicket = () => outsideRecordedHostFence(() => this.release());
    const cleanup = admitted && fenceExit
      ? admitted.then(async () => {
        await fenceExit();
        await this.persistenceFlush?.();
      }, releaseWithOwnTicket)
      : releaseWithOwnTicket();
    void cleanup.catch(() => {
      if (this.released || this.failureCleanupTimer) return;
      this.failureCleanupTimer = setTimeout(() => {
        this.failureCleanupTimer = null;
        this.startFailureCleanup();
      }, this.shutdownGraceMs);
    });
  }

  private rejectPendingAnswers(error: Error): void {
    const rejection = new Error(safeError(error));
    for (const [id, attention] of this.attentions) {
      if (!this.ledgerFailed && attention.receipt && !attention.receipt.serverResolution && !attention.receipt.recovery) {
        attention.receipt = { ...attention.receipt, recovery: {
          at: new Date().toISOString(), outcome: attention.receipt.dispatch ? "delivery-uncertain" : "callback-unavailable", reason: "process-lost",
        } };
        this.persistAttention(id, attention);
      }
      if (!attention.answer) continue;
      clearTimeout(attention.answer.timer);
      attention.answer.reject(new StructuredAnswerError(rejection.message, attention.receipt?.dispatch ? "uncertain" : "unavailable"));
      attention.answer = undefined;
    }
  }

  private settleUnverifiedSteers(): void {
    for (const steer of this.pendingSteers.values()) steer.resolve("unknown");
    this.pendingSteers.clear();
  }

  private rejectPendingDeliveries(error: Error): void {
    this.settleUnverifiedSteers();
    const rejection = new Error(safeError(error));
    for (const delivery of this.pendingDeliveries.values()) {
      clearTimeout(delivery.timer);
      delivery.reject(rejection);
    }
    this.pendingDeliveries.clear();
  }

  private resolveRealtimeStart(): void {
    const pending = this.pendingRealtimeStart;
    if (!pending?.started || pending.sdp === null) return;
    this.pendingRealtimeStart = null;
    clearTimeout(pending.timer);
    pending.resolve({
      sdp: pending.sdp,
      realtimeSessionId: pending.realtimeSessionId,
      persona: pending.persona,
    });
  }

  /** The reason the last realtime call ended, or null when none has failed
      since the current call started. Read by the realtime control endpoint so
      the browser can replace its generic transport message with this one. */
  /** #691 §6: the session id minted during the SDP exchange. Injection is
      authorized against this, so only the peer that ran that exchange can write into
      the call. */
  currentRealtimeSessionId(): string | null {
    return this.realtimeSessionId;
  }

  /**
   * The native thread this host runs (#1629).
   *
   * A tool call's `_meta` names the thread it came from. Comparing the two is
   * what turns the caller's claim into evidence, so the voice ledger can refuse
   * a request that names work on some other thread.
   */
  providerThreadId(): string | null {
    return this.identity.threadId;
  }

  /** Whether a backing turn is running right now. */
  hasActiveTurn(): boolean {
    return this.activeTurnId !== null;
  }

  /**
   * What this host can say about one backing turn (#1629).
   *
   * `completed` is the only authoritative retirement evidence the voice ledger
   * accepts: it means this host saw that turn end. A turn it has no terminal
   * record for is `unknown` — a host that restarted, or one whose ledger was
   * replayed past the event, has MISSING evidence, and the ledger keeps what it
   * holds rather than treating silence as an ending.
   */
  voiceWorkTurnState(turnId: string): "active" | "completed" | "unknown" {
    if (!turnId) return "unknown";
    if (this.activeTurnId === turnId) return "active";
    return this.terminatedTurnIds.has(turnId) ? "completed" : "unknown";
  }

  lastRealtimeFailure(): CodexRealtimeFailure | null {
    return this.realtimeFailure;
  }

  private recordRealtimeFailure(message: string, options: { keepExisting?: boolean } = {}): void {
    if (options.keepExisting && this.realtimeFailure) return;
    this.realtimeFailure = {
      message: message.slice(0, 500),
      at: new Date().toISOString(),
      realtimeSessionId: this.realtimeSessionId,
    };
  }

  private rejectRealtimeStart(error: Error): void {
    const pending = this.pendingRealtimeStart;
    if (!pending) return;
    this.pendingRealtimeStart = null;
    clearTimeout(pending.timer);
    pending.reject(new Error(safeError(error)));
  }
}
