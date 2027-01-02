"use client";

import { StagePlaceholderPane } from "@/components/pipelines/StagePlaceholderPane";
import { MobilePipelineScreen } from "@/components/mobile/MobilePipelineScreen";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import type { StageSlot } from "@/components/scheme/layout";


import { DeputyBlock } from "./DeputyBlock";
import { PipelineBlock } from "@/components/pipelines/PipelineBlock";
import { StagesSheet } from "@/components/kanban/StagesSheet";
import { summarizePipeline } from "@/components/kanban/pipelineSummary";
import { ReaderPlacement, ReaderPortals, ReaderSlot } from "@/components/kanban/KanbanReaders";
import { RelayChatsView } from "@/components/externalRelay/RelayChats";
import { StageDrafts } from "@/components/kanban/stageDrafts";
import type { PipelinePorts } from "@/components/kanban/pipelinePorts";
import type { SeatDeputyView } from "@/lib/orchestrator/deputyView";

/**
 * The rendered-evidence fixture for the conversation window's launch-prompt
 * bubble. It drives the PRODUCTION outbox store — `seedLaunchOutbox`,
 * `retireLaunchOutboxOnTranscriptTurn`, `visibleOutbox` — and renders the
 * production `OutboxBubblesView` over whatever that store leaves visible, so a
 * frame shows exactly the chip the operator reads, beside the transcript's own
 * record of the same message.
 *
 * The case and the language come from the query string (`?case=`, `?lang=`);
 * the driver is `conversationWindow.browser.test.tsx`.
 */

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { setLocale, useLocale, type Locale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import type { RuntimeSessionView } from "@/hooks/useRuntime";
import type { LogTailState } from "@/hooks/useLogTail";
import { useComposer, useKeyboardInset } from "@/hooks/useComposer";
import { dictationAudioStore } from "@/lib/transcribe/dictationAudioStore";

import { BranchPane } from "@/components/BranchPane";
import { RuntimePill } from "@/components/RuntimePill";
import { ComposerBar } from "@/components/ComposerBar";
import { MobileBarTitle, MobileShell } from "@/components/mobile/MobileShell";
import { ChatBarTitle } from "@/components/mobile/MobileFocusView";
import { conversationFrameRole } from "@/lib/roleFrames";
import { OrchestratorConversation } from "@/components/orchestrator/OrchestratorConversation";
import { useIsMobile } from "@/hooks/useIsMobile";
import { capabilitiesFor } from "@/components/agentCapabilities";

import { DraftAgentPane, setDraftCwd } from "@/components/DraftAgentPane";
import { setTeamViewForTests } from "@/components/team/teamClient";
import { MessageProvenanceProvider, provenanceLookupFor } from "@/components/feed/messageProvenance";
import { TimelineItem } from "@/components/feed/timeline/Timeline";
import { TimelineBox } from "@/components/feed/timeline/surface";
import { ImageGalleryProvider, Lightbox, type GalleryImage } from "@/components/feed/Lightbox";
import { ArtifactPreviewHost } from "@/components/preview/ArtifactPreviewHost";
import { ImagePane } from "@/components/preview/ImagePane";
import { createFeedSession, splitInboxBatchFeed, buildFeed, type Item } from "@/components/feed/parse";
import { codexHistoryCorpus, codexHistorySeams, historyCall } from "@/components/feed/__fixtures__/codexHistory";
import { LogFeed } from "@/components/LogFeed";
import { appendComposerDraft, RuntimeComposerReceipts, ConversationComposer, writePendingDeliveries } from "@/components/ConversationComposer";
import { setLogFeedDependenciesForTests } from "@/components/logFeedDependencies";
import { setConversationComposerRuntimeDependenciesForTests } from "@/components/conversationComposerRuntime";
import { setRuntimeBusForTests, setRuntimeUiEnabledForTests, type RuntimeBusState } from "@/hooks/runtimeBus";
import { ConversationAttention } from "@/components/runtime/ConversationAttention";
import { emptyStore, type RuntimeAttention } from "@/components/runtime/runtimeModel";
import type { RuntimeSession } from "@/lib/runtime/contracts";
import { conversationIdentity } from "@/lib/accounts/identity";
import { installComposerStorageForTests } from "@/test-helpers/composerStorage";
import { composerSubmissionPayloads } from "@/lib/composerSubmissionPayloads";
import { OVERVIEW_CONTEXT, OVERVIEW_SLICE, viewBus } from "@/hooks/viewPresenceBus";
import type { RuntimeReceipt } from "@/components/runtime/runtimeModel";
import { deliveryDedupToken } from "@/lib/runtime/deliveryDedup";
import { ACTIVE_DELIVERY_PHASES, isDeliveryWaitReason, type DeliveryWaitReason } from "@/lib/runtime/deliveryWaitReason";
import { relayMessageText } from "@/lib/orchestrator/relayText";
import { NativeQueuePanel } from "@/components/NativeQueuePanel";
import { projectNativeQueue } from "@/components/nativeQueueView";
import type { NativeQueueRecord } from "@/lib/runtime/nativeQueueContracts";

import { OWN_STEPS_TOTAL, ownStepsArrival, ownStepsTranscript, type OwnStepsArrival } from "./fixtures/ownMessageStepsTranscript";
import { OwnMessageStepControl, readStepState, type OwnSteps } from "./OwnMessageSteps";
import { UnconfirmedMessageRows } from "./UnconfirmedMessageRows";
import { UnconfirmedCounter } from "./UnconfirmedCounter";
import { engineLines, engineRecord, recordedTurn, type Engine, type Step, stepEnd } from "@/components/feed/__fixtures__/engineRecords";
import { projectRuntimeLiveTurnItem, type RuntimeLiveTurn } from "@/lib/runtime/liveTurn";
import { KIND_TOKENS, kindSteps, LATE, orderSteps, peopleSteps, pictureSteps, REVIEWER, timelineSteps } from "./fixtures/timelineScene";
import { OperatorMessageRow } from "./OperatorMessageRow";
import { OutboxBubblesView } from "./OutboxBubbles";
import {
  enqueueOutbox,
  outboxReceiptPatch,
  readOutbox,
  resetOutboxForTests,
  retireLaunchOutboxOnTranscriptTurn,
  seedLaunchOutbox,
  updateOutbox,
  visibleOutbox,
  type OutboxEntry,
  type OutboxOwner,
} from "./outbox";

import { messageTextExcerpt } from "@/lib/messageTextAttachment";
import { ConversationRoleScope } from "@/components/brand/RoleAvatar";
import { publishConversationAvailability } from "@/lib/mcp/availability";
import { MobileConversationMenu } from "@/components/mobile/MobileConversationMenu";
import { setVoiceCompanionAdapterForTests, VoiceCompanionHost } from "@/components/voiceCompanion/VoiceCompanionHost";
import { scenarioScript } from "@/lib/voiceCompanion/scenarios";
import { createSimulatedCompanion, realClock } from "@/lib/voiceCompanion/simulator";

const params = new URLSearchParams(window.location.search);
let longTextAttempts = 0;

const ADMITTED_AT = Date.parse("2026-09-19T03:02:09.021Z");
const DELIVERED_AT = ADMITTED_AT + 19_000;
const TRANSCRIPT_STARTED_AT = ADMITTED_AT + 16_000;
const ASSISTANT_TURN_AT = DELIVERED_AT + 60_000;

const CARD = "conversation_rotation_successor";
const OWNER: OutboxOwner = { conversationId: CARD, generation: 1 };
const LAUNCH_ID = "launch_rotation_successor";

/** A rotation mandate, at the length one really has. */
const MANDATE = [
  "You are the viewer's built-in Manager: the agent that owns the board and runs the whole",
  "conveyor through the viewer's own HTTP API and MCP tools. You never act outside them.",
  "",
  "Your first turn after receiving this mandate must produce a visible status in this window.",
].join("\n");

/** What the launch DELIVERS: the mandate inside the rotation's scaffold, which
    is why the bubble's echo identity is never the text it displays. */
const ECHO = `You are the Orchestrator. Drive work through the production Viewer MCP tools.\n\n${MANDATE}\n\n## Handoff\nSupersedes the predecessor seat.`;

export type ConversationWindowCase =
  | "timeline"
  | "operator-delivery"
  | "restart-delivery"
  | "dictation-status"
  | "document-links"
  | "project-setup"
  | "retired-orchestrator"
  | "seat-inbox"
  | "parallel-failure"
  | "attention-answer"
  | "delivery-settlement"
  | "delivery-stalled"
  | "delivery-check-card"
  | "held-author"
  | "held-claude"
  | "consumed-delivery"
  | "unconfirmed-acknowledged"
  | "unconfirmed-delivery"
  | "runtime-model-face"
  | "runtime-model-face-headers"
  | "lifecycle"
  | "long-history"
  | "codex-history"
  | "queued"
  | "receipt-delivered"
  | "retired-on-transcript"
  | "auth-terminal"
  | "clean-terminal"
  | "dead-host-composer"
  | "finished-agent"
  | "dead-host-not-resumable"
  | "dead-host-queued"
  | "dead-host-resuming"
  | "dead-host-delivering"
  | "dead-host-delivered"
  | "dead-host-resume-failed"
  | "dead-host-telegram-refused"
  | "telegram-refused-composer"
  | "image-viewers"
  | "own-message-steps"
  | "payload-notice"
  | "memory-cap"
  | "member-accounts";

/* #1846 recurrence: a first turn that died unauthorized produced no assistant
   message at all, so the row the parser makes out of the turn-end record is
   the whole of what the operator has to read. The record below is the observed
   shape with an invented turn id. */
const CODEX_FILE = { path: "/tmp/auth-terminal.jsonl", engine: "codex", fmt: "codex", activity: "recent" } as FileEntry;
/* What the provider actually wrote, quoting the body it rejected — the frame's
   whole point is that none of this is painted. Assembled from parts so no
   credential-shaped literal is committed. */
const SENTINEL = ["sk", "live", "9f4c2ab77d31e05c86f0"].join("_");
const EXPIRED = "Your access token could not be refreshed because your "
  + `refresh token has expired. Please log out and sign in again. {'${["refresh", "token"].join("_")}': '${SENTINEL}'}`;
const TURN_ID = ["6f2c41d8", "5b07", "4a19", "9e33", "0c7a51d64b28"].join("-");

function terminalRows(failed: boolean): Item[] {
  const answer = JSON.stringify({
    type: "response_item",
    timestamp: "2026-09-20T02:49:11.000Z",
    payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready in this project." }] },
  });
  const line = JSON.stringify({
    type: "event_msg",
    timestamp: "2026-09-20T02:49:12.136Z",
    payload: {
      type: "task_complete",
      turn_id: TURN_ID,
      ...(failed
        ? { last_agent_message: null, error: { message: EXPIRED, codex_error_info: "unauthorized" }, duration_ms: 1352 }
        : { last_agent_message: "Ready in this project.", duration_ms: 42_100 }),
    },
  });
  const rows = buildFeed(CODEX_FILE, failed ? [line] : [answer, line], false, "").items;
  if (!rows.length) throw new Error("the parser produced no terminal row");
  return rows;
}

function visibleEntries(id: ConversationWindowCase): OutboxEntry[] {
  resetOutboxForTests();
  const delivered = id !== "queued";
  seedLaunchOutbox(CARD, {
    id: LAUNCH_ID,
    text: MANDATE,
    images: 0,
    at: ADMITTED_AT,
    echoText: ECHO,
    owner: OWNER,
    state: delivered ? "delivered" : "delivering",
    ...(delivered ? { settledAt: DELIVERED_AT } : {}),
  });
  if (id === "retired-on-transcript") {
    retireLaunchOutboxOnTranscriptTurn(CARD, {
      owner: OWNER,
      startedAt: TRANSCRIPT_STARTED_AT,
      assistantTurnAt: ASSISTANT_TURN_AT,
    });
  }
  const at = id === "queued" ? ADMITTED_AT + 5_000 : DELIVERED_AT + 1_000;
  return visibleOutbox(readOutbox(CARD), new Map(), at, OWNER);
}

function TerminalFixture({ id }: { id: "auth-terminal" | "clean-terminal" }) {
  return (
    <div data-evidence-case={id} className="min-h-dvh bg-canvas px-4 py-6 text-primary">
      {/* The mandate the operator sent: the only other row in the window. */}
      <div data-evidence-transcript><TimelineItem item={{ kind: "user", ts: null, text: "You are the Orchestrator. Drive work through the Viewer MCP tools." }} /></div>
      {terminalRows(id === "auth-terminal").map((row, index) => <TimelineItem key={index} item={row} engine="codex" />)}
    </div>
  );
}


/* ── Sending with a host that is gone ────────────────────────────────────────
   The operator writes, attaches a photo and presses Send once; the Viewer
   raises the agent on its way to delivering. These cases are the frames that
   claim is made in: the composer with a real draft and a real staged image on
   a dead conversation, and the message's own bubble in each state the send
   passes through.

   The composer's capability props come from the PRODUCTION matrix — the same
   `capabilitiesFor` the pane calls — so a frame here cannot show an open
   picker that the shipped matrix would have closed. */

const DEAD_CARD = "conversation_reclaimed_evidence";
const DEAD_DRAFT = "Look at this stack trace before you continue — same file as yesterday.";
const DEAD_SENT = "Look at this stack trace before you continue.";

/** The registry-derived row for a conversation whose host was reclaimed: no
    structured host record survives, so kind and axis both read `unhosted`. */
const DEAD_VIEW = {
  session: {
    conversationId: DEAD_CARD,
    sessionKey: { engine: "codex", sessionId: "codex-session-evidence" },
    hostKind: "unhosted",
    host: "unhosted",
    turn: "unknown",
    provenance: "derived",
    revision: 3,
    attentionIds: [],
    recentReceipts: [],
    accountId: null,
    parentConversationId: null,
    flowId: null,
    workflowId: null,
    cwd: "viewer",
    artifactPath: null,
    capabilities: {
      steer: false,
      structuredAttention: false,
      imageInput: { supported: true },
      runtimeSettings: { perTurnEffort: true, perTurnModel: false },
    },
    activeTurnId: null,
  },
  uiState: {},
  attentions: [],
  receipts: [],
  legacy: false,
  structuredControlsEnabled: true,
} as unknown as RuntimeSessionView;

const DEAD_FILE = {
  path: "/codex-reclaimed-evidence.jsonl",
  root: "codex-sessions",
  name: "codex-reclaimed-evidence.jsonl",
  project: "viewer",
  engine: "codex",
  kind: "session",
  fmt: "codex",
  parent: null,
  proc: null,
  pid: null,
  conversationId: DEAD_CARD,
} as unknown as FileEntry;

/** A 48x48 PNG — a plain two-tone check — decoded at runtime, so the staged
    tile in the frame is a real image that came through the production
    attachment intake rather than a mock standing in for one. */
const TILE_PNG = "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAX0lEQVR42u3XsQkAIAwEQCcRR3AVW6d3E90g"
  + "FhYKXpHyIVc9n3obM7pcani38wkAAAAA4Ajw+oO7PAAAAADAGUATAwAAANgDmhgAAADAHtDEAAAAAPaAJgYAAAD4DrAAlLbY"
  + "gOGW5kkAAAAASUVORK5CYII=";

function pngFile(): File {
  const binary = atob(TILE_PNG);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], "stack-trace.png", { type: "image/png" });
}

/** A subagent transcript on a dead host whose ROOT transcript is gone: the one
    permanently non-resumable state, where Send cannot help and the reason has
    to name the action that can. */
const ORPHANED_FILE = {
  ...DEAD_FILE,
  root: "claude-projects",
  kind: "subagent",
  parent: null,
  parentRemoved: { conversationId: "conversation_root_gone", path: null },
} as unknown as FileEntry;

/**
 * The composer on a conversation whose host is gone: text in the field, an
 * image staged beside it, Send live. Every prop the old gates worked through —
 * `showImage`, `imageDisabled` and `sendDisabledReason` — is derived here
 * exactly as `ConversationComposer` derives it, from the matrix's verdict.
 */
function DeadComposerFixture({ file, id }: { file: FileEntry; id: ConversationWindowCase }) {
  const { t } = useLocale();
  const caps = capabilitiesFor(file, DEAD_VIEW, { runtimeEnabled: true });
  const sendCap = caps.controls.send;
  const imageCap = caps.controls.images;
  const composer = useComposer({
    initialText: () => DEAD_DRAFT,
    persistText: () => undefined,
    submit: () => undefined,
    acceptFiles: true,
    holdInputWhileBusy: false,
  });
  /* One staged tile, added once through the production intake. */
  const staged = useRef(false);
  const addFiles = composer.attachments.addFiles;
  useEffect(() => {
    if (staged.current) return;
    staged.current = true;
    addFiles([pngFile()]);
  }, [addFiles]);
  return (
    <div data-evidence-case={id} className="min-h-dvh bg-canvas px-4 py-6 text-primary">
      <div data-evidence-transcript><TimelineItem item={{ kind: "user", ts: null, text: DEAD_SENT }} /></div>
      <ComposerBar
        composer={composer}
        placeholder={t("composer.placeholderSend")}
        textareaAriaLabel={t("composer.sendStructuredAria")}
        imageAriaLabel={t("composer.addAttachments")}
        leftSlot={null}
        sendLabelIdle={t("composer.sendToAgent")}
        sendLabelRecording={t("composer.sendToAgent")}
        sendWord={t("common.send")}
        showImage={sendCap.state !== "hidden"}
        imageDisabled={imageCap.state !== "enabled"}
        imageDisabledReason={imageCap.state === "disabled" ? t(imageCap.reason) : undefined}
        sendDisabledReason={sendCap.state === "disabled" ? t(sendCap.reason) : undefined}
      />
    </div>
  );
}

/** The conversation's own host axis in each state the send passes through. */
const DEAD_SESSION: Record<string, { host: string; turn: string }> = {
  "dead-host-queued": { host: "unhosted", turn: "unknown" },
  "dead-host-resuming": { host: "recovering", turn: "unknown" },
  /* The host came back and the message is on the wire to it — the step between
     "starting" and "delivered", and the one the queue's own vocabulary calls
     `delivering`. */
  "dead-host-delivering": { host: "hosted", turn: "idle" },
  "dead-host-delivered": { host: "hosted", turn: "idle" },
  "dead-host-resume-failed": { host: "unhosted", turn: "unknown" },
  "dead-host-telegram-refused": { host: "unhosted", turn: "unknown" },
};

const RESUME_FAILURE = "structured host recovery failed after 12 contended attempts: account is busy";
const TELEGRAM_REFUSAL = "structured host recovery failed: telegram MCP connector is not connected at launch";
const TELEGRAM_WITHDRAWN = "structured host recovery failed: telegram MCP grant was revoked before launch";
const TELEGRAM_CONFLICT = "structured host recovery failed: telegram MCP account definition conflicts with operator connector";

/** `?cause=withdrawn` is the refusal that stays a refusal; `?cause=conflict`
    is the account's own entry that blocks the tool. */
function telegramRefusal(): string {
  const cause = params.get("cause");
  return cause === "withdrawn" ? TELEGRAM_WITHDRAWN : cause === "conflict" ? TELEGRAM_CONFLICT : TELEGRAM_REFUSAL;
}

function deadEntry(id: ConversationWindowCase): OutboxEntry {
  const base = { id: "evidence-dead-key", text: DEAD_SENT, images: 1, at: ADMITTED_AT } as const;
  if (id === "dead-host-queued") return { ...base, state: "queued" } as OutboxEntry;
  if (id === "dead-host-resuming") return { ...base, state: "delivering", acceptedHeld: true } as OutboxEntry;
  /* Not `acceptedHeld`: the admission is no longer parked, it is being handed
     over, which is what separates this chip from the resuming one above. */
  if (id === "dead-host-delivering") return { ...base, state: "delivering", dispatchedAt: ADMITTED_AT } as OutboxEntry;
  if (id === "dead-host-delivered") return { ...base, state: "delivered", settledAt: DELIVERED_AT } as OutboxEntry;
  /* The sentence the queue recorded when a restart was refused for Telegram. */
  if (id === "dead-host-telegram-refused") return { ...base, state: "failed", error: telegramRefusal() } as OutboxEntry;
  return { ...base, state: "failed", error: RESUME_FAILURE } as OutboxEntry;
}

/**
 * The composer's own notice for the same refusal: one message that failed
 * twice, each attempt carrying the sentence behind a different wrapper, as the
 * send route and the queue's drain record it.
 */
function TelegramComposerNoticeFixture() {
  const refusal = telegramRefusal();
  const attempt = (n: number, reason: string): RuntimeReceipt => ({
    operationId: `telegram-refused-${n}`, idempotencyKey: `telegram-refused-key-${n}`,
    conversationId: DEAD_CARD, kind: "send", status: "failed", text: DEAD_SENT,
    at: new Date(ADMITTED_AT + n * 1_000).toISOString(), revision: 1, reason,
  });
  return (
    <div data-evidence-case="telegram-refused-composer" className="min-h-dvh bg-canvas px-4 py-6 text-primary">
      <div data-evidence-transcript><TimelineItem item={{ kind: "user", ts: null, text: DEAD_SENT }} /></div>
      <RuntimeComposerReceipts
        receipts={[
          attempt(2, refusal),
          attempt(1, `conversation host was reclaimed; automatic resume did not establish a deliverable host: ${refusal.split(": ")[1]}`),
        ]}
        nowMs={ADMITTED_AT + 60_000}
        session={{ host: "unhosted", turn: "unknown" }}
        onRetry={() => undefined}
        onEdit={() => undefined}
        onDismiss={() => undefined}
      />
    </div>
  );
}

function DeadQueueFixture({ id }: { id: ConversationWindowCase }) {
  const { t } = useLocale();
  return (
    <div data-evidence-case={id} className="min-h-dvh bg-canvas px-4 py-6 text-primary">
      <div data-evidence-transcript><TimelineItem item={{ kind: "user", ts: null, text: DEAD_SENT }} /></div>
      <OutboxBubblesView
        entries={[deadEntry(id)]}
        t={t}
        nowMs={ADMITTED_AT + 60_000}
        onCancel={() => undefined}
        onRetry={() => undefined}
        session={DEAD_SESSION[id] as Parameters<typeof OutboxBubblesView>[0]["session"]}
      />
    </div>
  );
}



/* ── One message, one row: the whole LIFE of an ordinary send ────────────────
   Not a gallery of reconstructed states — a conversation the driver actually
   uses. The production `LogFeed` and `ConversationComposer` are mounted together over
   the production outbox store, and behind them a configurable fake host
   answers `/api/runtime/send` and publishes receipts. The driver types into
   the real field, submits through the path it is exercising, and advances the
   host; every frame it photographs is a frame that submission really reached.

   An earlier version of this fixture handed each state to a fresh browser
   context with the store pre-arranged — which is exactly why it could not see
   that the transcript's own record REPLACED the row instead of being adopted
   into it. A lifecycle that never transitions cannot observe a transition.

   The scenarios are the five an ordinary message meets: it simply arrives; it
   is parked behind a turn that is running; it waits for a host that is coming
   back; its acknowledgement is lost; and it fails safely. */

const LIFE_CARD = "conversation_message_lifecycle";
const LIFE_PATH = "/codex-message-lifecycle.jsonl";
const LIFE_TEXT = "Check what is blocking the release and tell me which lane owns it.";
/* What the runtime writes when a contended resume gives up: English prose,
   from the server, which the row must not print at a Ukrainian operator. */
const LIFE_FAILURE = "structured host recovery failed after 12 contended attempts: account is busy";

export type LifecycleScenario =
  | "success"
  | "queued-behind-turn"
  | "held-for-host"
  | "lost-acknowledgement"
  | "safe-failure"
  /* The send that carries more than words. The transport behaves like an
     ordinary admitted send; what the scenario exercises is the row. */
  | "attachment-and-context"
  /* A document, and a send that is nothing but a picture. Both reach the
     engine in a shape the row's own words cannot be recognised in — see
     `echo` below — which is the whole reason they are separate frames. */
  | "document-attachment"
  | "image-only"
  /* The same arrivals with the provenance read held open for the whole walk
     (#1950 round 2, second round). The join must already be in hand when the
     record lands, or — for the one delivery the browser was never told the
     name of — the record must wait rather than paint a second copy. */
  | "document-held-join"
  | "lost-ack-held-join"
  | "image-only-held-join"
  /* A Claude conversation: the delivered record parses as a system row, and
     the renderer turns it back into the operator's bubble from the ledger's
     join. It must take the row the operator already has. */
  | "claude-canonical"
  /* Two admitted sends of the SAME words, and the second one's record lands
     first (#1950 round 3). The first is still delivering and must keep its
     row, its node and its place until its own record arrives. */
  | "twin-reversed"
  /* One admitted send, and an equal-text record that names somebody else's
     delivery, which the registry cannot resolve (#1950 round 3). It is
     another message: its own row, and the admitted one keeps waiting. */
  | "foreign-equal-text";

/** The scenarios whose admission the server never acknowledged. */
const LOST_ACK_SCENARIOS: ReadonlySet<LifecycleScenario> = new Set(["lost-acknowledgement", "lost-ack-held-join"]);

/** What the fake host does with the next admission, and what it has published. */
interface FakeHost {
  scenario: LifecycleScenario;
  /** Which engine's conversation the window is showing. */
  engine: "codex" | "claude";
  /** `/api/log/provenance` does not answer while this is set. */
  provenanceHeld: boolean;
  /** The requests waiting on the held read. */
  provenanceWaiting: (() => void)[];
  /** The reference the last admitted send carried, as the ledger records it. */
  selectedContext: unknown;
  host: string;
  turn: string;
  receipts: RuntimeReceipt[];
  lines: string[];
  /** Resolves the durable-preparation gate, when the driver has closed it. */
  release: (() => void) | null;
  /** The PNG bytes (base64) a Claude record carries inline for each picture;
      empty is the fixture's own tile. */
  inlineImage: string;
}

const fakeHost: FakeHost = {
  scenario: "success",
  engine: "codex",
  provenanceHeld: false,
  provenanceWaiting: [],
  selectedContext: null,
  host: "hosted",
  turn: "idle",
  receipts: [],
  lines: [],
  release: null,
  inlineImage: "",
};

const hostListeners = new Set<() => void>();
let hostRevision = 0;
function announceHost(): void {
  hostRevision += 1;
  for (const listener of hostListeners) listener();
}
function useFakeHost(): number {
  return useSyncExternalStore(
    (listener) => { hostListeners.add(listener); return () => { hostListeners.delete(listener); }; },
    () => hostRevision,
    () => hostRevision,
  );
}

const LIFE_SESSION = () => ({
  session: {
    conversationId: LIFE_CARD,
    sessionKey: fakeHost.engine === "claude"
      ? { engine: "claude", sessionId: "claude-session-lifecycle" }
      : { engine: "codex", sessionId: "codex-session-lifecycle" },
    hostKind: fakeHost.engine === "claude" ? "claude-broker" : "codex-app-server",
    host: fakeHost.host,
    turn: fakeHost.turn,
    provenance: "structured",
    revision: 1 + hostRevision,
    attentionIds: [],
    recentReceipts: fakeHost.receipts,
    accountId: null,
    parentConversationId: null,
    flowId: null,
    workflowId: null,
    cwd: "viewer",
    artifactPath: lifeFile().path,
    capabilities: {
      steer: false,
      structuredAttention: false,
      imageInput: { supported: true },
      runtimeSettings: { perTurnEffort: true, perTurnModel: false },
      ...(params.has("queue") ? { nativeQueue: true } : {}),
    },
    activeTurnId: null,
  },
  uiState: {},
  attentions: [],
  receipts: fakeHost.receipts,
  legacy: false,
  structuredControlsEnabled: true,
} as unknown as RuntimeSessionView);

const LIFE_CODEX_FILE = {
  path: LIFE_PATH,
  root: "codex-sessions",
  name: "message-lifecycle.jsonl",
  project: "viewer",
  engine: "codex",
  kind: "session",
  fmt: "codex",
  parent: null,
  proc: "running",
  pid: 4242,
  conversationId: LIFE_CARD,
  generation: 1,
  activity: params.get("case") === "restart-delivery" ? "idle" : "live",
  mtime: 1,
  size: 1,
} as unknown as FileEntry;

const LIFE_CLAUDE_FILE = {
  ...(LIFE_CODEX_FILE as unknown as Record<string, unknown>),
  path: "/claude-message-lifecycle.jsonl",
  root: "claude-projects",
  name: "claude-message-lifecycle.jsonl",
  engine: "claude",
  fmt: "claude",
} as unknown as FileEntry;

const lifeFile = (): FileEntry => (fakeHost.engine === "claude" ? LIFE_CLAUDE_FILE : LIFE_CODEX_FILE);

/** The agent's last turn, so the row is photographed where it really sits. */
const LIFE_OPENING = JSON.stringify({
  type: "event_msg",
  timestamp: "2026-09-19T09:14:00.000Z",
  payload: { type: "agent_message", message: "The release branch is green again. Anything else you want me to look at?" },
});

/* The same turn as a Claude transcript journals it. A conversation the
   operator is already in has something above the message; an empty one grows
   a «start of the conversation» line the moment its first record lands, which
   would move the row for a reason that has nothing to do with the record. */
const LIFE_CLAUDE_OPENING = JSON.stringify({
  type: "assistant",
  timestamp: "2026-09-19T09:14:00.000Z",
  uuid: ["0c4e8a21", "5f6b", "4d3c", "9b7a", "e2f1a0b9c8d7"].join("-"),
  message: {
    role: "assistant",
    content: [{ type: "text", text: "The release branch is green again. Anything else you want me to look at?" }],
  },
});

const lifeOpening = () => (fakeHost.engine === "claude" ? LIFE_CLAUDE_OPENING : LIFE_OPENING);

/* Where the agent's own copy of a pasted image lands. The transcript carries
   that path inside the message it journals, and the feed renders it as the
   conversation's own attachment card — which is what makes the caption on the
   bubble a caption rather than a second copy of the picture. Repo-neutral by
   construction: nothing here names anyone's home. */
const LIFE_INBOX_IMAGE = "/var/tmp/llv-evidence-home/.claude/viewer-inbox/stack-trace.png";

/* One inbox path per staged picture, as the route folds them in: the first is
   the path above, so a single-picture send journals exactly what it did. */
const lifeInboxImages = (count: number) => Array.from({ length: count },
  (_, index) => (index === 0 ? LIFE_INBOX_IMAGE : LIFE_INBOX_IMAGE.replace(/\.png$/, `-${index + 1}.png`)));

/* Where a NON-image attachment lands, and the shape the route folds into the
   delivered text: `inbox/files/<batch>/<name>`, one path per line after the
   operator's words (`inboxFileText`). The engine therefore journals a message
   the row's own words do not match — which is exactly why the row cannot be
   recognised by its text and must be recognised by the delivery's identity. */
const LIFE_INBOX_FILE = "/var/tmp/llv-evidence-home/.claude/viewer-inbox/files/4d2a1f7c9b03/release-notes.pdf";

/* The operation the fake server admits a key under — the same id every
   receipt below carries, and the id whose hash the host stamps onto the
   canonical structured-user record (`dedup=sha256(<operation id>)`). Computed
   with the host's own function, so the token on the record is the token a
   real delivery of this key would carry: the browser can recompute it from
   the operation id it was told, and the registry resolves it for the one it
   was not. */
const lifeOperationId = (key: string) => `operation-${key}`;

/** The production record shape: one marker line, then the delivered text. */
const structuredUserText = (key: string, text: string) =>
  `<!-- llv:structured-user dedup=${deliveryDedupToken(lifeOperationId(key))} -->\n${text}`;

/* The transcript uuid the Claude broker's ledger records for the delivered
   message — the id `/api/log/provenance` joins to the submission. Assembled
   from parts: an invented id, not anyone's. */
const LIFE_CLAUDE_UUID = ["6e2a9c14", "7b3d", "4f10", "8a55", "c1d2e3f4a5b6"].join("-");

/* A 48x48 two-tone PNG — the same bytes the driver stages through the
   composer, so the engine's own inline copy of an image-only send is a real
   picture rather than a placeholder chip. */
const LIFE_TILE_PNG = "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAAX0lEQVR42u3XsQkAIAwEQCcRR3AVW6d3E90g"
  + "FhYKXpHyIVc9n3obM7pcani38wkAAAAA4Ajw+oO7PAAAAADAGUATAwAAANgDmhgAAADAHtDEAAAAAPaAJgYAAAD4DrAAlLbY"
  + "gOGW5kkAAAAASUVORK5CYII=";

/* The bytes behind that path are a browser resource load, not a `fetch`, so
   the fake transport below cannot serve them: the driver routes `/api/inbox`
   in the page itself. */

/* Monotonic: the production projection refuses a receipt that does not
   advance the journal's own revision, so a fake host that reuses one publishes
   evidence the row is right to ignore. */
let lifecycleRevision = 0;

function lifecycleReceipt(key: string, status: string, extra: Record<string, unknown> = {}): RuntimeReceipt {
  lifecycleRevision += 1;
  return {
    operationId: lifeOperationId(key),
    idempotencyKey: key,
    conversationId: LIFE_CARD,
    kind: "send",
    status,
    /* The receipt summarises the message it is about, so a send that carried
       no words must not be summarised with somebody else's. */
    text: readOutbox(LIFE_CARD).find((entry) => entry.id === key)?.text ?? LIFE_TEXT,
    at: new Date().toISOString(),
    admittedAt: new Date(Date.now() - 45_000).toISOString(),
    revision: lifecycleRevision,
    ...extra,
  } as unknown as RuntimeReceipt;
}

/**
 * The transport, wired once. `/api/runtime/send` answers the way the scenario
 * says the server behaved; everything the composer needs beside it answers
 * plausibly and nothing else is reachable.
 */
function installFakeTransport(): void {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.startsWith("/api/log/provenance")) {
      /* The review's own probe: the join held open for as long as the
         scenario says, so nothing about the row may depend on it arriving. */
      if (fakeHost.provenanceHeld) {
        await new Promise<void>((resolve) => { fakeHost.provenanceWaiting.push(resolve); });
      }
      /* The registry writes a delivery's owner row when it ADMITS the send,
         so this join is answerable from that moment — including for the send
         whose acknowledgement never reached the browser. */
      const live = readOutbox(LIFE_CARD)[0]?.id;
      /* Every send on the queue was admitted under its own key; a record
         whose key is not among them is nobody's this registry can name. */
      const admitted = readOutbox(LIFE_CARD).map((entry) => entry.id);
      if (fakeHost.engine === "claude") {
        return Response.json({
          messages: live ? {
            [LIFE_CLAUDE_UUID]: {
              origin: "operator",
              submissionId: live,
              ...(fakeHost.selectedContext ? { selectedContext: fakeHost.selectedContext } : {}),
            },
          } : {},
          occurrences: [],
          submissions: {},
        });
      }
      return Response.json({
        messages: {},
        occurrences: [],
        submissions: Object.fromEntries(admitted.map((id) => [deliveryDedupToken(lifeOperationId(id)), id])),
      });
    }
    if (url.startsWith("/api/runtime/send?")) {
      /* The original-key admission query. Nothing was journaled under the key
         in the lost-acknowledgement scenario, and saying so would settle it —
         the frame is about a delivery nobody can settle yet, so the lookup
         answers what a lookup that could not read the record answers. */
      return Response.json({ outcome: "unknown" });
    }
    if (url === "/api/runtime/send") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { idempotencyKey: string; selectedContext?: unknown; text?: string; files?: { name: string }[] };
      if (params.has("long-text")) {
        longTextAttempts += 1;
        if (params.has("retry-long-text") && longTextAttempts === 1) {
          return Response.json({ error: "structured message text exceeds the 32000-byte envelope bound" }, { status: 413 });
        }
        /* The server's own marker: the first line, the opening words, then the
           operator's files and the generated one. */
        const text = [
          "The full message is attached as message.txt. Read the file in full before responding.",
          messageTextExcerpt(body.text ?? ""),
          ...(body.files ?? []).map(file => `/inbox/files/evidence/${file.name}`),
          "/inbox/files/evidence/message.txt",
        ].filter(Boolean).join("\n");
        const receipt = lifecycleReceipt(body.idempotencyKey, "delivered", { text });
        fakeHost.receipts = [receipt];
        queueMicrotask(announceHost);
        return Response.json({ operationId: receipt.operationId, receipt,
          textAttachment: { name: "message.txt", path: "/inbox/files/evidence/message.txt", text } });
      }
      if (fakeHost.release) await new Promise<void>((resolve) => { fakeHost.release = resolve; });
      /* What the ledger records beside the delivery: the reference it carried. */
      fakeHost.selectedContext = body.selectedContext ?? null;
      if (LOST_ACK_SCENARIOS.has(fakeHost.scenario)) throw new TypeError("Network disconnected");
      if (fakeHost.scenario === "safe-failure") {
        /* A refusal ABOVE the delivery attempt: nothing journaled, no
           operation minted, nothing on any wire. A 4xx says that; the 503 the
           route reserves for a genuinely unknown outcome does not, which is
           what keeps this frame a proven failure rather than an unknown one. */
        return Response.json({ error: LIFE_FAILURE }, { status: 400 });
      }
      const status = fakeHost.scenario === "success" ? "pending" : "queued";
      const receipt = lifecycleReceipt(body.idempotencyKey, status);
      fakeHost.receipts = [receipt];
      queueMicrotask(announceHost);
      return Response.json({ operationId: receipt.operationId, receipt }, { status: 202 });
    }
    if (url.startsWith("/api/")) return new Response("{}", { status: 404 });
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
}

/**
 * What the driver can do to the host, from the page.
 *
 * Deliberately small: choose a scenario, hold or release the durable
 * preparation, publish the receipt the scenario's next step would produce, and
 * let the transcript carry the message. Everything else the driver does it
 * does through the interface, like an operator.
 */
interface LifecycleControls {
  /** Replay receipts captured through the real native broker/queue/journal.
      Only the fixture conversation is aliased; operation identity is retained. */
  nativeReceipts(entries: { text: string; images: unknown[]; receipt: RuntimeReceipt }[]): void;
  scenario(next: LifecycleScenario): void;
  axes(host: string, turn: string): void;
  /** Hold the durable preparation open until `release()`. */
  hold(): void;
  release(): void;
  /** Publish the receipt that moves this send on. */
  settle(status: "delivered" | "queued" | "uncertain"): void;
  /** The transcript's own record of the message arrives. */
  echo(): void;
  /** Put already-admitted sends of the message on the queue, oldest first:
      each carries the operation the fake server admitted it under and a
      `queued` receipt, exactly as the delivery path leaves an admitted send
      parked at a turn boundary. The composer's serial wire fence never lets a
      TYPED second send reach admission while the first is still on it, so
      this is the one way two admitted rows of one text can be on screen. */
  arrange(keys: string[]): void;
  /** The transcript's records, in the order given: each key's own marked
      record, the agent answering between consecutive ones. A key that is not
      on the queue is somebody else's delivery, which the registry does not
      resolve for this conversation. */
  records(keys: string[]): void;
  /** Hold `/api/log/provenance` open, and answer every held read. */
  holdProvenance(): void;
  releaseProvenance(): void;
  /** Point the view at a card, so the next submission captures a reference to
      it exactly as the operator's own selection would (#844). */
  select(label: string): void;
  /** The picture a Claude record carries inline, so a sent screenshot is drawn
      at the size the operator's own would be. */
  inlineImage(base64: string): void;
  reset(): void;
  /** The durable queue behind the rows, so a frame that reads oddly can be
      traced to the state the store was really in. */
  queue(): { id: string; state: string; error?: string; deliveryUncertain?: true }[];
}

function lifecycleControls(): LifecycleControls {
  return {
    nativeReceipts: entries => {
      fakeHost.engine = "claude";
      fakeHost.turn = "running";
      fakeHost.host = "hosted";
      fakeHost.receipts = entries.map(({ text, images, receipt }) => {
        const key = receipt.idempotencyKey;
        if (!readOutbox(LIFE_CARD).some(entry => entry.id === key)) {
          enqueueOutbox(LIFE_CARD, { id: key, text, images: images.length, at: Date.parse(receipt.admittedAt ?? receipt.at) });
        }
        const entry = readOutbox(LIFE_CARD).find(entry => entry.id === key)!;
        updateOutbox(LIFE_CARD, key, { operationId: receipt.operationId,
          ...(outboxReceiptPatch(entry, receipt.status, receipt, Date.now()) ?? {}) });
        return { ...receipt, conversationId: LIFE_CARD };
      });
      // The feed reads the runtime bus independently of the composer hook.
      // Give both consumers the same running host and original receipts.
      const store = emptyStore();
      store.sessions[LIFE_CARD] = LIFE_SESSION().session;
      for (const receipt of fakeHost.receipts) store.operations[receipt.operationId] = receipt;
      const state: RuntimeBusState = { store, connection: "live", resyncedAt: null, lastEventAt: null,
        enabled: true, structuredHostsEnabled: true };
      setRuntimeBusForTests({ getState: () => state,
        subscribe: listener => { hostListeners.add(listener); return () => { hostListeners.delete(listener); }; },
        subscribeFilesRevision: () => () => undefined, start: () => undefined, stop: () => undefined, refresh: async () => true });
      announceHost();
    },
    scenario: (next) => {
      fakeHost.scenario = next;
      fakeHost.engine = next === "claude-canonical" ? "claude" : "codex";
      fakeHost.lines = [lifeOpening()];
      announceHost();
    },
    arrange: (keys) => {
      const base = Date.now() - 5_000;
      const receipts: RuntimeReceipt[] = [];
      keys.forEach((key, index) => {
        enqueueOutbox(LIFE_CARD, { id: key, text: LIFE_TEXT, images: 0, at: base + index * 1_000 });
        const receipt = lifecycleReceipt(key, "queued");
        receipts.push(receipt);
        const entry = readOutbox(LIFE_CARD).find((candidate) => candidate.id === key)!;
        updateOutbox(LIFE_CARD, key, {
          state: "delivering",
          operationId: receipt.operationId,
          ...(outboxReceiptPatch(entry, "queued", receipt, Date.now()) ?? {}),
        });
      });
      fakeHost.receipts = receipts;
      announceHost();
    },
    records: (keys) => {
      const start = Date.now();
      const lines = [lifeOpening()];
      keys.forEach((key, index) => {
        if (index > 0) {
          lines.push(JSON.stringify({
            type: "event_msg",
            timestamp: new Date(start + index * 1_000 - 500).toISOString(),
            payload: { type: "agent_message", message: "Looking now." },
          }));
        }
        lines.push(JSON.stringify({
          type: "event_msg",
          timestamp: new Date(start + index * 1_000).toISOString(),
          payload: { type: "user_message", message: structuredUserText(key, LIFE_TEXT) },
        }));
      });
      fakeHost.lines = lines;
      announceHost();
    },
    holdProvenance: () => { fakeHost.provenanceHeld = true; },
    releaseProvenance: () => {
      fakeHost.provenanceHeld = false;
      for (const resolve of fakeHost.provenanceWaiting.splice(0)) resolve();
      announceHost();
    },
    axes: (host, turn) => { fakeHost.host = host; fakeHost.turn = turn; announceHost(); },
    inlineImage: (base64) => { fakeHost.inlineImage = base64; },
    hold: () => { fakeHost.release = () => undefined; },
    release: () => { const release = fakeHost.release; fakeHost.release = null; release?.(); announceHost(); },
    settle: (status) => {
      const key = readOutbox(LIFE_CARD)[0]?.id ?? "unknown-key";
      fakeHost.receipts = [lifecycleReceipt(key, status === "uncertain" ? "uncertain" : status,
        status === "uncertain" ? { resend: "verify-first", reason: "recipient evidence unavailable" } : {})];
      announceHost();
    },
    select: (label) => {
      viewBus.reportContext({ ...OVERVIEW_CONTEXT, project: "viewer" });
      viewBus.reportCards([{ path: "/codex-selected-card.jsonl", conversationId: "conversation_selected_card", project: "viewer", label }]);
      viewBus.reportSlice({
        ...OVERVIEW_SLICE,
        focusedPath: "/codex-selected-card.jsonl",
        selectedPaths: ["/codex-selected-card.jsonl"],
      });
      announceHost();
    },
    echo: () => {
      const entry = readOutbox(LIFE_CARD)[0];
      const key = entry?.id ?? "unknown-key";
      const timestamp = new Date().toISOString();
      /* A Claude delivery journals an SDK-sourced user record: the words, and
         any picture as a native image part beside them. It carries no marker;
         its uuid is what the broker's ledger joins to the submission. */
      if (fakeHost.engine === "claude") {
        fakeHost.lines = [lifeOpening(), JSON.stringify({
          type: "user",
          uuid: LIFE_CLAUDE_UUID,
          timestamp,
          promptSource: "sdk",
          sessionId: "claude-session-lifecycle",
          message: {
            role: "user",
            content: [
              { type: "text", text: entry?.text || LIFE_TEXT },
              ...Array.from({ length: entry?.images ?? 0 }, () => (
                { type: "image", source: { type: "base64", media_type: "image/png", data: fakeHost.inlineImage || LIFE_TILE_PNG } })),
            ],
          },
        })];
        announceHost();
        return;
      }
      /* THE PRODUCTION PAYLOAD, not a convenient one.
       *
       * A send that carried nothing but a picture reaches the rollout as a
       * persisted user item whose content is the image and a text part that
       * is only the marker: there are no words in it at all. The feed used
       * to drop such a record — no text, nothing to recognise — and paint
       * the picture as a row of its own ABOVE the message the operator
       * already had, pushing it down the conversation.
       *
       * Everything else arrives as the event the engine journals, and what
       * it journals is what it RECEIVED: the operator's words, plus one line
       * per attachment path the route folded in (`inboxFileText`). The
       * parser lifts an image path out into the conversation's own
       * attachment card; a document's path is not a picture and stays in the
       * text, so the record and the row genuinely do not share their words.
       * Both carry the delivery's own identity on the marker, which is what
       * the row is recognised by. */
      if ((entry?.images ?? 0) > 0 && !entry?.text.trim()) {
        fakeHost.lines = [lifeOpening(), JSON.stringify({
          type: "response_item",
          timestamp,
          payload: {
            type: "message",
            role: "user",
            content: [
              { type: "input_image", image_url: `data:image/png;base64,${LIFE_TILE_PNG}` },
              { type: "text", text: structuredUserText(key, "") },
            ],
          },
        })];
        announceHost();
        return;
      }
      const carried = [
        ...lifeInboxImages(entry?.images ?? 0),
        ...((entry?.files ?? 0) > 0 ? [LIFE_INBOX_FILE] : []),
      ];
      const delivered = entry?.textAttachment ? entry.textAttachment.text
        : [entry?.text ?? LIFE_TEXT, ...carried].filter(Boolean).join("\n");
      fakeHost.lines = [lifeOpening(), JSON.stringify({
        type: "event_msg",
        timestamp,
        payload: { type: "user_message", message: structuredUserText(key, delivered) },
      })];
      announceHost();
    },
    queue: () => readOutbox(LIFE_CARD).map((entry) => ({
      id: entry.id, state: entry.state,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.deliveryUncertain ? { deliveryUncertain: true as const } : {}),
    })),
    /* Only the fake host's own state. The queue store is reset at MOUNT,
       before anything subscribes to it: `resetOutboxForTests` drops every
       listener, so calling it on a live page silently detaches the feed from
       the store and freezes every row at whatever it last painted. */
    reset: () => {
      fakeHost.receipts = [];
      fakeHost.engine = "codex";
      fakeHost.provenanceHeld = false;
      for (const resolve of fakeHost.provenanceWaiting.splice(0)) resolve();
      fakeHost.selectedContext = null;
      fakeHost.lines = [LIFE_OPENING];
      fakeHost.host = "hosted";
      fakeHost.turn = "idle";
      fakeHost.release = null;
      fakeHost.inlineImage = "";
      sessionStorage.clear();
      announceHost();
    },
  };
}

function LifecycleFixture() {
  /* Re-renders whenever the fake host publishes anything. */
  useFakeHost();
  /* `frame=bounded` lays the window out the way a conversation screen does:
     one viewport-tall column whose transcript yields to the composer
     (`data-composer-yields`), so the composer's box is measured and capped
     exactly as it is on the phone. */
  const bounded = params.get("frame") === "bounded";
  return (
    <div data-evidence-case="lifecycle" className={`flex ${bounded ? "h-dvh" : "min-h-dvh"} flex-col bg-canvas text-primary`}>
      <div className="flex min-h-0 flex-1 flex-col" data-composer-yields={bounded ? "" : undefined}>
        <LogFeed file={lifeFile()} showSvc={false} lineFilter="" onStatus={() => undefined}
          paused={false} follow setFollow={() => undefined} />
      </div>
      <ConversationComposer file={lifeFile()} />
    </div>
  );
}

/* The operator's report, 2026-10-07: «Автоматичну перевірку зупинено» in a
   box over the composer, under a «Перевірити доставку» that did nothing. Two
   messages are retained in this browser's storage before the production
   composer mounts: one whose delivery ended while the tab was away, whose
   record answers `delivered` at once, and one whose record has no ending yet.
   The driver flips the second through `window.payloadNotice.deliver()`; every
   read of an operation record is counted in `[data-fixture-operation-reads]`. */
const PAYLOAD_NOTICE = {
  earlier: { key: "payload-notice-earlier", operationId: "op-payload-notice-earlier", text: "Merge the release branch once the checks are green." },
  owed: { key: "payload-notice-owed", operationId: "op-payload-notice-owed", text: "Here is the phone screenshot of the composer: the notice above it covers the draft and the button does not respond." },
};
const payloadNoticeState = { delivered: false, reads: [] as string[] };

function PayloadNoticeFixture() {
  useFakeHost();
  const [ready, setReady] = useState(false);
  const [reads, setReads] = useState(0);
  useEffect(() => {
    const conversationId = conversationIdentity(lifeFile());
    void (async () => {
      for (const seed of [PAYLOAD_NOTICE.earlier, PAYLOAD_NOTICE.owed]) {
        const ref = await composerSubmissionPayloads.retain({ conversationId, key: seed.key }, { text: seed.text, images: [], files: [] });
        await composerSubmissionPayloads.seal(ref, { route: "runtime", body: { conversationId, text: seed.text, idempotencyKey: seed.key } });
        await composerSubmissionPayloads.beginAttempt(ref);
        composerSubmissionPayloads.consumeAttempt(ref);
        await composerSubmissionPayloads.observe(ref, { operationId: seed.operationId, idempotencyKey: seed.key, conversationId,
          revision: 1, status: "queued", at: "2026-10-07T18:00:00.000Z" });
      }
      setReady(true);
    })();
    const timer = setInterval(() => setReads(payloadNoticeState.reads.length), 50);
    return () => clearInterval(timer);
  }, []);
  return (
    <div data-evidence-case="payload-notice" className="flex min-h-dvh flex-col bg-canvas text-primary">
      <div className="flex min-h-0 flex-1 flex-col">
        <LogFeed file={lifeFile()} showSvc={false} lineFilter="" onStatus={() => undefined}
          paused={false} follow setFollow={() => undefined} />
      </div>
      {ready ? <ConversationComposer file={lifeFile()} /> : null}
      <span data-fixture-operation-reads hidden>{reads}</span>
    </div>
  );
}

function mountPayloadNotice(root: HTMLElement): void {
  mountLifecycle(root, <PayloadNoticeFixture />);
  (window as unknown as { payloadNotice: { deliver(): void } }).payloadNotice = { deliver: () => { payloadNoticeState.delivered = true; } };
  const transport = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = /^\/api\/runtime\/operations\/([^/?]+)$/.exec(url);
    if (!match) return transport(input, init);
    const operationId = decodeURIComponent(match[1]!);
    payloadNoticeState.reads.push(operationId);
    const seed = Object.values(PAYLOAD_NOTICE).find((candidate) => candidate.operationId === operationId);
    if (!seed || (seed === PAYLOAD_NOTICE.owed && !payloadNoticeState.delivered)) return Response.json({ error: "no ending recorded" }, { status: 404 });
    return Response.json({ receipt: { operationId, idempotencyKey: seed.key, conversationId: conversationIdentity(lifeFile()), kind: "send",
      status: "delivered", resend: "not-needed", text: seed.text, at: "2026-10-07T18:01:00.000Z", revision: 2 } });
  }) as typeof fetch;
}

function mountLifecycle(root: HTMLElement, scene: ReactNode = <LifecycleFixture />): void {
  setRuntimeUiEnabledForTests(false);
  setLogFeedDependenciesForTests({
    useLogTail: () => ({
      lines: fakeHost.lines, linesStart: 0, size: fakeHost.lines.length, loading: false, error: null,
      tickTime: null, paused: false, setPaused() {}, clear() {}, hasMore: false, loadingOlder: false,
      loadOlder: async () => 0, prependGen: 0,
    }),
  });
  installFakeComposerHost();
  fakeHost.lines = [LIFE_OPENING];
  (window as unknown as { llvHost: LifecycleControls }).llvHost = lifecycleControls();
  createRoot(root).render(scene);
}

function mountRetiredOrchestrator(root: HTMLElement): void {
  fakeHost.engine = "claude";
  fakeHost.lines = [LIFE_OPENING];
  setRuntimeUiEnabledForTests(false);
  setLogFeedDependenciesForTests({ useLogTail: () => ({
    lines: fakeHost.lines, linesStart: 0, size: fakeHost.lines.length, loading: false, error: null,
    tickTime: null, paused: false, setPaused() {}, clear() {}, hasMore: false, loadingOlder: false,
    loadOlder: async () => 0, prependGen: 0,
  }) });
  installFakeComposerHost();
  const file = { ...lifeFile(), title: "Orchestrator", activity: "idle" as const, mtime: Date.now() / 1000 };
  const originalFetch = window.fetch;
  let rotated = false;
  let sends = 0;
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    if (init?.method === "POST" && /^\/api\/(?:tmux|runtime\/send|orchestrator\/message)$/.test(url.pathname)) sends += 1;
    if (url.pathname === "/api/orchestrator/seat") {
      if (rotated && params.get("detailFailure") === "1" && url.searchParams.get("scope") !== "all") {
        return Response.json({ error: "temporarily unavailable" }, { status: 503 });
      }
      const current = rotated ? "conversation_current" : file.conversationId;
      return Response.json({
        seat: { project: file.project, conversationId: current, path: rotated ? "/fixtures/current.jsonl" : file.path,
          state: "active", seatEpoch: 2, mandate: "fixture", intent: { clientRequestId: "fixture", mode: "existing", launchId: null, error: null } },
        exists: true, viewerMcpRegistered: true,
        previous: rotated ? [{ conversationId: file.conversationId, path: file.path, heldTo: "2026-01-01T00:00:00Z" }] : [],
        all: { conversationIds: [current], paths: [rotated ? "/fixtures/current.jsonl" : file.path],
          previous: { conversationIds: rotated ? [file.conversationId] : [], paths: rotated ? [file.path] : [] } },
      });
    }
    return originalFetch(input, init);
  }) as typeof window.fetch;
  enqueueOutbox(file.conversationId!, { id: "retired-message", text: "Saved operator message", images: 0, at: Date.now() });
  updateOutbox(file.conversationId!, "retired-message", { state: "failed", error: "recipient replaced", settledAt: Date.now() });
  appendComposerDraft(file.conversationId!, "Unsent draft stays here");
  Object.assign(window, { retiredOrchestrator: {
    rotate: () => { rotated = true; document.dispatchEvent(new Event("visibilitychange")); },
    sends: () => sends,
  } });
  createRoot(root).render(<main data-evidence-case="retired-orchestrator" className="flex h-dvh min-h-0 flex-col bg-canvas text-primary">
    <BranchPane file={file} tasks={[]} isRoot chromeInMenu />
  </main>);
}

/** The composer's side of the fake host: a hosted structured session, its
    receipts and the transport behind Send. */
function installFakeComposerHost(): void {
  setConversationComposerRuntimeDependenciesForTests({
    useAgentCapabilities: (candidate) => {
      const view = LIFE_SESSION();
      const options = { runtimeEnabled: true };
      return {
        caps: capabilitiesFor(candidate, view, options),
        runtime: view,
        structuredSession: view,
        runtimeEnabled: true,
      };
    },
    useRuntimeReceiptsForArtifact: () => {
      useFakeHost();
      return fakeHost.receipts;
    },
    refreshRuntime: async () => { announceHost(); return true; },
  });
  installFakeTransport();
  /* Each scenario gets a fresh window, and a window restored mid-flight from
     the previous one would refuse the next submission before it started. The
     composer's durable records live in sessionStorage, so the page starts by
     forgetting them — the language seeded into localStorage stays. */
  if (requested !== "restart-delivery") {
    try { sessionStorage.clear(); } catch { /* opaque origin */ }
  }
  resetOutboxForTests();
}

/** A picture of its own, drawn on a canvas when the page loads. */
function inventedFrame(width: number, height: number, hue: number, label: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  const gradient = context.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, `hsl(${hue} 70% 55%)`);
  gradient.addColorStop(1, `hsl(${(hue + 60) % 360} 70% 35%)`);
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  context.fillStyle = "rgba(255,255,255,0.85)";
  context.fillRect(width * 0.08, height * 0.1, width * 0.84, height * 0.14);
  context.font = `${Math.round(height * 0.09)}px sans-serif`;
  context.fillStyle = "#111";
  context.fillText(label, width * 0.11, height * 0.2);
  return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
}

/* The two image viewers under real input: `?viewer=pane` mounts the file
   preview's pane over one invented capture, anything else the fullscreen
   viewer over three. The page below the viewer is taller than the window, so
   a gesture that leaks to the page shows as a scroll or a page zoom. The
   pane's bytes are answered in the page from the same canvas drawing, a
   lettered grid, so a frame shows which part of the picture is on screen. */
function inventedGrid(width: number, height: number, hue: number, label: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.font = "28px sans-serif";
  for (let row = 0; row * 100 < height; row += 1) {
    for (let column = 0; column * 100 < width; column += 1) {
      context.fillStyle = `hsl(${hue} 45% ${(row + column) % 2 ? 30 : 38}%)`;
      context.fillRect(column * 100, row * 100, 100, 100);
      context.fillStyle = "rgba(255,255,255,0.9)";
      context.fillText(`${String.fromCharCode(65 + column)}${row + 1}`, column * 100 + 28, row * 100 + 60);
    }
  }
  context.fillStyle = "rgba(255,255,255,0.92)";
  context.fillRect(width * 0.3, height * 0.42, width * 0.4, height * 0.16);
  context.font = `${Math.round(height * 0.09)}px sans-serif`;
  context.fillStyle = "#111";
  context.fillText(label, width * 0.33, height * 0.535);
  return canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
}

const PANE_META = { name: "capture.png", kind: "image", mime: "image/png", size: 1, mtimeMs: 1, etag: '"capture"' } as const;

/** The pane stands without the sheet that would step, close or read its size. */
const paneAlone = () => {};

function ImageViewersFixture() {
  const pane = params.get("viewer") === "pane";
  const phone = useIsMobile();
  const [closed, setClosed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [images] = useState<GalleryImage[]>(() => [210, 140, 20].map((hue, at) => ({
    src: `data:image/png;base64,${inventedGrid(1600, 1000, hue, `capture ${at + 1}`)}`, alt: `capture ${at + 1}`,
  })));
  const [gallery] = useState(() => () => images);
  return (
    <div data-evidence-case="image-viewers" data-viewer-closed={closed ? "" : undefined} data-pane-failure={failure ?? undefined} className="bg-canvas text-primary">
      <div className="flex h-dvh flex-col">
        {pane ? <ImagePane path="/w/capture.png" meta={PANE_META} mobile={phone} onFailure={setFailure} onStep={paneAlone} onClose={paneAlone} onZoom={paneAlone} onFacts={paneAlone} /> : null}
      </div>
      <div className="h-[60dvh]" />
      {pane || closed ? null : (
        <ImageGalleryProvider value={gallery}>
          <Lightbox src={images[0]!.src} alt={images[0]!.alt} onClose={() => setClosed(true)} />
        </ImageGalleryProvider>
      )}
    </div>
  );
}

function installCaptureBytes(): void {
  const transport = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.startsWith("/api/artifact?")) return transport(input, init);
    const bytes = Uint8Array.from(atob(inventedGrid(1600, 1000, 210, "capture")), (char) => char.charCodeAt(0));
    return new Response(bytes, { headers: { "content-type": "image/png" } });
  }) as typeof fetch;
}

function DeliverySettlementFixture() {
  /* `unconfirmed` is a send that ended without anyone learning whether it
     arrived: the only unknown outcome the notice line speaks for. */
  const [status, setStatus] = useState<"unconfirmed" | "delivered" | "failed">("unconfirmed");
  const [sends, setSends] = useState(0);
  const receipt: RuntimeReceipt = {
    operationId: "settlement-operation", idempotencyKey: "settlement-key",
    conversationId: "conversation_settlement", kind: "send", status: status === "unconfirmed" ? "failed" : status,
    text: "Please check the release.", at: new Date().toISOString(), revision: 1,
    reason: status === "unconfirmed" ? "delivery was started by an earlier executor" : null,
    resend: status === "failed" ? "safe" : status === "delivered" ? "not-needed" : "verify-first",
  };
  return <div data-evidence-case="delivery-settlement" className="min-h-dvh bg-canvas p-4 text-primary">
    <div className="mb-3 rounded-surface border border-border p-3">Please check the release.</div>
    <RuntimeComposerReceipts receipts={[receipt]} onRetry={() => setSends(count => count + 1)}
      onRecheck={() => {}} onEdit={() => {}} />
    <div className="mt-8 flex gap-4">
      <button data-confirm-delivery onClick={() => setStatus("delivered")}>Confirm</button>
      <button data-refuse-delivery onClick={() => setStatus("failed")}>Refuse</button>
      <span data-fixture-sends>{sends}</span>
    </div>
  </div>;
}

/* One hung hand-over as the delivery queue records it (incident 2026-10-06),
   served the way `/api/runtime/delivery-progress` serves it: handing over from
   the moment of admission, and marked stalled once the queue's four-second
   stall bound and one watchdog second have passed. Nothing tells the page; the
   production row reads it on its own poll and nobody touches it. */
const STALLED_OPERATION = "evidence-stalled-operation";
const STALL_RECORDED_AFTER_MS = 5_000;

/** What the hung hand-over waits on (`?reason=`): `dispatching` by default,
    `evidence-unreadable` for a lost admission acknowledgement or a startup
    continuation whose journal cannot be read, `awaiting-turn` for an entry
    Codex acknowledged into its own queue. The queue marks only an active
    phase stalled, and so does this record. */
function stalledReason(): DeliveryWaitReason {
  const requested = params.get("reason");
  return isDeliveryWaitReason(requested) ? requested : "dispatching";
}

function installStalledProgress(startedAt: number): void {
  const transport = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (!url.startsWith("/api/runtime/delivery-progress")) return transport(input, init);
    const at = (ms: number) => new Date(startedAt + ms).toISOString();
    const reason = stalledReason();
    const stalled = ACTIVE_DELIVERY_PHASES.has(reason) && Date.now() - startedAt >= STALL_RECORDED_AFTER_MS;
    return Response.json({ records: [{
      operationId: STALLED_OPERATION, conversationId: "conversation_stalled", originalKey: "evidence-stalled-key", kind: "send",
      waitReason: reason, detail: null, attempt: 1, admittedAt: at(0), phaseSince: at(0), lastProgressAt: at(0),
      deadlineAt: null, deadlinePolicy: null, nextWakeAt: null, stalledSince: stalled ? at(STALL_RECORDED_AFTER_MS) : null,
      wakeLostAt: null, executorId: "evidence-executor", terminal: null, updatedAt: at(stalled ? STALL_RECORDED_AFTER_MS : 0),
    }] });
  }) as typeof fetch;
}

function DeliveryStalledFixture({ startedAt }: { startedAt: number }) {
  const { t } = useLocale();
  const text = "Please check the release.";
  return (
    <div data-evidence-case="delivery-stalled" data-fixture-started={startedAt} className="min-h-dvh bg-canvas px-4 py-6 text-primary">
      <OutboxBubblesView
        entries={[{ id: "evidence-stalled-key", text, images: 0, at: startedAt, state: "delivering",
          dispatchedAt: startedAt, operationId: STALLED_OPERATION } as OutboxEntry]}
        t={t}
        nowMs={startedAt}
        onCancel={() => undefined}
        onRetry={() => undefined}
        session={{ host: "hosted", turn: "idle" }}
      />
    </div>
  );
}

/* The operator's report: an English handoff relayed by another project's
   orchestrator, its delivery left unconfirmed, drawn above the production
   composer in the slot the pane gives its receipts. Discard removes it, as the
   pane does once the discard is recorded. */
const CHECK_CARD_HANDOFF = [
  "The release notes for the next version are drafted and need a second reader before they go out.",
  "Please check the three upgrade steps against the migration guide, confirm the storage note still holds for installs that skipped a version, and tell me which paragraphs to cut.",
  "Nothing here is urgent. Reply in this conversation when you are done.",
].join("\n\n");

function DeliveryCheckCardFixture() {
  const { t } = useLocale();
  const requestedState = params.get("state");
  const status = requestedState === "uncertain" || requestedState === "delivering" ? requestedState : "failed";
  const [discarded, setDiscarded] = useState(false);
  const [retries, setRetries] = useState(0);
  const composer = useComposer({
    initialText: () => "",
    persistText: () => undefined,
    submit: () => undefined,
    acceptFiles: true,
    holdInputWhileBusy: false,
  });
  const receipt: RuntimeReceipt = {
    operationId: "check-card-operation", idempotencyKey: "check-card-key",
    conversationId: "conversation_check_card", kind: "send", status,
    text: relayMessageText(CHECK_CARD_HANDOFF, "Atlas"), at: new Date().toISOString(), revision: 1,
    reason: "delivery was started by an earlier executor", resend: "verify-first",
  };
  return (
    <div data-evidence-case="delivery-check-card" className="flex h-dvh flex-col bg-canvas px-4 py-6 text-primary">
      <div data-evidence-transcript className="my-3 flex min-h-0 flex-1 items-start justify-start">
        <div className="max-w-[75%] whitespace-pre-wrap break-words rounded-surface border border-border px-4 py-2.5">Ready for the next task.</div>
      </div>
      <ComposerBar
        composer={composer}
        placeholder={t("composer.placeholderSend")}
        textareaAriaLabel={t("composer.sendStructuredAria")}
        imageAriaLabel={t("composer.addAttachments")}
        leftSlot={null}
        sendLabelIdle={t("composer.sendToAgent")}
        sendLabelRecording={t("composer.sendToAgent")}
        sendWord={t("common.send")}
        showImage
        receipts={discarded ? undefined : (
          <RuntimeComposerReceipts
            receipts={[receipt]}
            onRetry={() => setRetries(count => count + 1)}
            onEdit={() => {}}
            onDiscard={() => setDiscarded(true)}
          />
        )}
      />
      <span data-fixture-retries hidden>{retries}</span>
    </div>
  );
}

/* A queued send Codex consumed while its sender ended unverified, beside an
   unrelated send with the same words whose fate is still unknown and a third
   one Codex still holds. «Prove» lands the canonical proof for the consumed id
   only: its receipt and its queue entry settle, and nothing else moves. The
   queue view is the production projection of journal-shaped entries, and the
   composer keeps an unsent draft and its staged image throughout. The receipt
   list sits behind the undelivered chip in the slot the pane gives it: the
   bottom row's right end on the desktop, the status line on a phone. */
const CONSUMED_TEXT = "Seat tick snapshot: seven workers running, one saved answer signal and one superseded release signal.";

function consumedQueueEntry(id: string, proven: boolean): NativeQueueRecord {
  const input = [{ type: "text" as const, text: CONSUMED_TEXT, text_elements: [] }];
  return {
    entryId: id, conversationId: "conversation_consumed", binding: { threadId: "thread-consumed", accountId: "account-a" },
    clientUserMessageId: id, nativeSubmissionId: `native-${id}`, revision: 1,
    versions: [{ revision: 1, operationId: id, text: CONSUMED_TEXT, images: [], contentDigest: `digest-${id}`, input }],
    profilePolicy: "thread-at-dispatch", state: proven ? "delivered" : "queued", mutationOperationId: null,
    dispatchedRevision: proven ? 1 : null, dispatchedTurnId: proven ? "turn-consumed" : null,
    proof: proven ? { threadId: "thread-consumed", clientUserMessageId: id, revision: 1, turnId: "turn-consumed", itemId: `item-${id}`, input } : null,
    reason: null,
  };
}

function ConsumedDeliveryFixture({ heldAuthor = false, claude = false }: { heldAuthor?: boolean; claude?: boolean }) {
  const uk = params.get("lang") === "uk";
  const { t } = useLocale();
  const [proven, setProven] = useState(false);
  const composer = useComposer({
    initialText: () => heldAuthor ? "" : "an unsent draft",
    persistText: () => undefined,
    submit: () => undefined,
    acceptFiles: true,
    holdInputWhileBusy: false,
  });
  const isMobile = useIsMobile();
  const [chipSlot, setChipSlot] = useState<HTMLElement | null>(null);
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const [receiptsDrawn, setReceiptsDrawn] = useState(false);
  const [receiptsFirstRowSpace, setReceiptsFirstRowSpace] = useState<number | null>(null);
  const staged = useRef(false);
  const addFiles = composer.attachments.addFiles;
  useEffect(() => {
    if (heldAuthor || staged.current) return;
    staged.current = true;
    addFiles([pngFile()]);
  }, [addFiles, heldAuthor]);
  const unknown = (operationId: string): RuntimeReceipt => ({
    operationId, idempotencyKey: `${operationId}-key`, conversationId: "conversation_consumed", kind: "send", status: "failed",
    text: CONSUMED_TEXT, at: new Date().toISOString(), revision: 3,
    reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified", resend: "verify-first",
  });
  const consumed: RuntimeReceipt = proven
    ? { ...unknown("consumed-tick"), status: "delivered", reason: null, resend: "not-needed", revision: 4 }
    : unknown("consumed-tick");
  const held = (id: string, text: string, refused: boolean): NativeQueueRecord => ({
    ...consumedQueueEntry(id, false), nativeSubmissionId: null, state: refused ? "refused" : "admitted",
    mutationOperationId: refused ? null : id, canRemoveHeld: !refused, reason: refused ? "message-author-access-lost" : null,
    versions: [{ revision: 1, operationId: id, text, images: [], contentDigest: id, origin: { kind: "operator", teammate: true } }],
  });
  const ordinary: RuntimeReceipt[] = [
    { ...unknown("refused"), at: "2026-01-02T00:00:02.000Z", text: uk ? "Онови звіт." : "Update the report.", reason: "message-author-access-lost", resend: "safe" },
    { ...unknown("waiting"), at: "2026-01-02T00:00:00.000Z", text: uk ? "Перевір підсумки." : "Check the totals.", status: "queued", reason: null, resend: undefined },
    { ...unknown("peer"), at: "2026-01-02T00:00:01.000Z", text: uk ? "Зістав суми." : "Compare the amounts.", status: "queued", reason: null, resend: undefined },
  ];
  const view = heldAuthor ? projectNativeQueue({
    turn: "running", activeTurnId: "turn-live",
    entries: [held("refused", uk ? "Онови звіт за тиждень." : "Update the weekly report.", true),
      held("waiting", uk ? "Перевір підсумки за грудень." : "Check the December totals.", false)],
    native: { threadId: "thread-consumed", stale: false, items: [] },
  }) : projectNativeQueue({
    turn: "running", activeTurnId: "turn-live",
    entries: [consumedQueueEntry("consumed-tick", proven), consumedQueueEntry("held-same-text", false)],
    native: { threadId: "thread-consumed", stale: false, items: [{ id: "native-held-same-text", clientUserMessageId: "held-same-text",
      input: [{ type: "text", text: CONSUMED_TEXT, text_elements: [] }] }] },
  });
  return (
    <div data-evidence-case="consumed-delivery" data-proven={proven ? "" : undefined} className="flex h-dvh flex-col bg-canvas px-4 py-6 text-primary">
      {heldAuthor && <div className="text-label font-semibold text-muted">{claude ? "Claude" : "Codex"}</div>}
      <div data-evidence-transcript className="my-3 flex min-h-0 flex-1 items-start justify-start overflow-hidden">
        <div className="max-w-[75%] whitespace-pre-wrap break-words rounded-surface border border-border px-4 py-2.5">{heldAuthor
          ? uk ? "Перевіряю таблицю витрат…" : "Checking the expenses table…" : "Ready for the next task."}</div>
      </div>
      {/* The pane's composer box and its bound before the box is measured:
          the transcript keeps 60% of the column, a phone's box at most 38dvh. */}
      <form
        /* A Send pressed with the draft's image staged in Context mode: the
           production composer answers it with this refusal line (the DOM case
           drives the real path; this stage shows where the line is drawn). */
        onSubmit={(event) => {
          event.preventDefault();
          composer.setStatus({ kind: "err", text: t(isMobile ? "composer.context.imagesBlockedQueueTouch" : "composer.context.imagesBlockedQueue", {
            toggle: t("composer.context.toggle"), queue: t("queue.queueMessage"), menu: t("composer.sendMenuTitle"),
          }) });
        }}
        className="fld-form" data-phone={isMobile ? "" : undefined} style={{ maxHeight: isMobile ? "min(38dvh,20rem)" : "40%" }}>
      <ComposerBar
        composer={composer}
        placeholder={t("composer.placeholderSend")}
        textareaAriaLabel={t("composer.sendStructuredAria")}
        imageAriaLabel={t("composer.addAttachments")}
        leftSlot={null}
        sendLabelIdle={t("composer.sendToAgent")}
        sendLabelRecording={t("composer.sendToAgent")}
        sendWord={t("common.send")}
        showImage
        rowControls={isMobile ? undefined : (
          <span className="flex min-w-0 items-center gap-1"><span ref={setChipSlot} data-receipts-chip-slot="" className="contents" /></span>
        )}
        over={isMobile ? { hidden: receiptsOpen, voice: <span ref={setChipSlot} data-receipts-chip-slot="" className="contents" />, side: null } : undefined}
        queuePanel={claude ? null : <NativeQueuePanel view={view} unresolved={[]} error={null} thread={{ model: null, effort: null }}
          cardId="conversation_consumed" mintKey={() => "consumed-edit"} submit={async () => ({ ok: true })} onRefresh={() => {}} t={t} />}
        receiptsHidden={!receiptsDrawn}
        receiptsMinHeight={receiptsOpen ? receiptsFirstRowSpace : null}
        receipts={<RuntimeComposerReceipts receipts={claude ? ordinary : heldAuthor ? [] : [unknown("unknown-send"), consumed]}
          {...(claude ? { removable: new Set(["waiting"]), session: { host: "hosted", turn: "running" } as const, nowMs: Date.parse(ordinary[0]!.at) + 60_000 } : {})}
          onRetry={() => {}} onEdit={() => {}} onDiscard={() => {}}
          chipMount={chipSlot} onOpenChange={setReceiptsOpen} onRegionChange={setReceiptsDrawn}
          onFirstRowSpace={setReceiptsFirstRowSpace} />}
      />
      </form>
      <button type="button" data-prove-consumed className="sr-only" onClick={() => setProven(true)}>Prove</button>
    </div>
  );
}

/* Two sends whose fate nobody confirmed, behind the composer's
   «Unconfirmed: N» chip. «Fail discard» puts the first one in the state a
   Discard leaves after its repeats were refused: its own sentence says so in
   place of the usual one, and Discard stays pressable. «Acknowledge» delivers
   the settlement record's answer for one operation, the way a read-back of an
   acknowledgement by the recipient seat or the installation owner does: the
   chip counts one less, and none once both are acknowledged. */
const UNCONFIRMED_TEXT = "Rebuild the release candidate from the reviewed head and report the artifact digest.";

function UnconfirmedAcknowledgedFixture() {
  const { t } = useLocale();
  const composer = useComposer({
    initialText: () => "",
    persistText: () => undefined,
    submit: () => undefined,
    acceptFiles: true,
    holdInputWhileBusy: false,
  });
  const isMobile = useIsMobile();
  const [chipSlot, setChipSlot] = useState<HTMLElement | null>(null);
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const [receiptsDrawn, setReceiptsDrawn] = useState(false);
  const [receiptsFirstRowSpace, setReceiptsFirstRowSpace] = useState<number | null>(null);
  const [acknowledged, setAcknowledged] = useState<ReadonlySet<string>>(() => new Set());
  const [discardFailures, setDiscardFailures] = useState<ReadonlyMap<string, string>>(() => new Map());
  const unknown = (operationId: string, at: string, text: string): RuntimeReceipt => ({
    operationId, idempotencyKey: `${operationId}-key`, conversationId: "conversation_acknowledged", kind: "send", status: "failed",
    text, at, revision: 3,
    reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified", resend: "verify-first",
  });
  const receipts = [unknown("unconfirmed-first", "2026-12-15T21:15:00.000Z", UNCONFIRMED_TEXT),
    unknown("unconfirmed-second", "2026-12-15T21:13:00.000Z", "Which tests did the last run skip?")];
  const acknowledge = () => setAcknowledged((current) => {
    const next = receipts.find((receipt) => !current.has(receipt.operationId));
    return next ? new Set([...current, next.operationId]) : current;
  });
  return (
    <div data-evidence-case="unconfirmed-acknowledged" data-acknowledged={acknowledged.size} className="flex h-dvh flex-col bg-canvas px-4 py-6 text-primary">
      <div data-evidence-transcript className="my-3 flex min-h-0 flex-1 items-start justify-start overflow-hidden">
        <div className="max-w-[75%] whitespace-pre-wrap break-words rounded-surface border border-border px-4 py-2.5">Ready for the next task.</div>
      </div>
      <div className="fld-form" data-phone={isMobile ? "" : undefined} style={{ maxHeight: isMobile ? "min(38dvh,20rem)" : "40%" }}>
        <ComposerBar
          composer={composer}
          placeholder={t("composer.placeholderSend")}
          textareaAriaLabel={t("composer.sendStructuredAria")}
          imageAriaLabel={t("composer.addAttachments")}
          leftSlot={null}
          sendLabelIdle={t("composer.sendToAgent")}
          sendLabelRecording={t("composer.sendToAgent")}
          sendWord={t("common.send")}
          showImage
          rowControls={isMobile ? undefined : (
            <span className="flex min-w-0 items-center gap-1"><span ref={setChipSlot} data-receipts-chip-slot="" className="contents" /></span>
          )}
          over={isMobile ? { hidden: receiptsOpen, voice: <span ref={setChipSlot} data-receipts-chip-slot="" className="contents" />, side: null } : undefined}
          receiptsHidden={!receiptsDrawn}
          receiptsMinHeight={receiptsOpen ? receiptsFirstRowSpace : null}
          receipts={<RuntimeComposerReceipts receipts={receipts} acknowledged={acknowledged} discardFailures={discardFailures}
            onRetry={() => {}} onEdit={() => {}} onDiscard={() => {}}
            chipMount={chipSlot} onOpenChange={setReceiptsOpen} onRegionChange={setReceiptsDrawn}
            onFirstRowSpace={setReceiptsFirstRowSpace} />}
        />
      </div>
      <button type="button" data-fail-discard className="sr-only"
        onClick={() => setDiscardFailures(new Map([["unconfirmed-first", t("composer.deliveryDiscardFailed")]]))}>Fail discard</button>
      <button type="button" data-acknowledge className="sr-only" onClick={acknowledge}>Acknowledge</button>
    </div>
  );
}

/* Messages whose delivery nobody could confirm, and one waiting for the
   current turn, in the conversation itself (variant 1, chosen 2026-12-19):
   history rows, the waiting message as the production `OperatorMessageRow`
   over a stubbed delivery read, the unconfirmed messages painted by the
   feed's own `UnconfirmedMessageRows` from the production receipt list, and
   the production composer bar with the counter beside the own-message
   navigator. `?count=0|1|3` owes none, one or three. Retry answers the way
   the server's check under the original key does when the message had
   arrived: it is delivered once and joins the history. Discard ends it. The
   interrupt releases the waiting message. Each action is counted on the root
   so the driver can prove it ran once. */
const UNCONFIRMED_CONVERSATION = "conversation_unconfirmed_delivery";
const UNCONFIRMED_COPY = {
  en: {
    history: [
      ["user", "Check the build before the release."],
      ["prose", "The build is checked: 214 tests passed, two were skipped because they need a browser. The release notes are ready."],
      ["user", "Good. Update the notes and show me what changed."],
      ["prose", "I updated the storage migration section and removed the duplicate about settings. Publish now or wait for review?"],
    ],
    waiting: "Wait for the review, then publish.",
    owed: [
      "Publish after review and add a line about the migration for those who skipped a version.",
      "And check whether the settings page broke on the phone.",
      "Leave the nightly check schedule as it is.",
    ],
  },
  uk: {
    history: [
      ["user", "Перевір збірку перед релізом."],
      ["prose", "Збірку перевірено: 214 тестів пройшли, два пропущено, бо їм потрібен браузер. Примітки до релізу готові."],
      ["user", "Добре. Онови примітки й покажи, що змінилося."],
      ["prose", "Оновив розділ про міграцію сховища й прибрав дубль про налаштування. Публікувати зараз чи чекаємо на рев’ю?"],
    ],
    waiting: "Дочекайся рев’ю, тоді публікуй.",
    owed: [
      "Публікуй після рев’ю і додай рядок про міграцію для тих, хто пропустив версію.",
      "І глянь, чи не зламалася сторінка налаштувань на телефоні.",
      "Розклад нічних перевірок лиши як є.",
    ],
  },
} as const;
const UNCONFIRMED_AT = "2026-12-18T21:30:00.000Z";
/* `?cut=1`: one owed message longer than a receipt's summary. Its receipt
   holds the first 240 characters, as the journal cuts them; the stubbed read
   answers the whole of it, as the registry does. */
const UNCONFIRMED_LONG = {
  en: "The storage check is finished. The migration ran on a copy of the full history in four minutes and the board opened with every task in place. Two older releases were tried as a rollback, and both read the new files without an error. One point is left: the settings page shows the previous version until it is reloaded.",
  uk: "Перевірку сховища завершено. Міграція пройшла на копії повної історії за чотири хвилини, і дошка відкрилася з усіма задачами на місці. Для відкату перевірено два старіші випуски, обидва читають нові файли без помилок. Лишилося одне: сторінка налаштувань показує попередню версію, доки її не перезавантажити.",
} as const;
const WAITING_KEY = "waiting-key";

/** The navigator at the place it holds in the composer's row, on the newest of `total` own messages. */
function ownStepsAt(total: number): OwnSteps {
  const state = { position: total, total, olderUnloaded: false, canPrev: total > 1, canNext: false };
  return { shown: true, step: () => undefined, release: () => undefined, subscribe: () => () => undefined, read: () => state };
}

function bump(name: string, id: string) {
  const root = document.getElementById("root")!;
  const counts = JSON.parse(root.dataset[name] ?? "{}") as Record<string, number>;
  counts[id] = (counts[id] ?? 0) + 1;
  root.dataset[name] = JSON.stringify(counts);
}

function UnconfirmedDeliveryFixture() {
  const { t, locale } = useLocale();
  const copy = UNCONFIRMED_COPY[locale === "uk" ? "uk" : "en"];
  const isMobile = useIsMobile();
  const composer = useComposer({ initialText: () => "", persistText: () => undefined, submit: () => undefined, holdInputWhileBusy: false });
  const [chipSlot, setChipSlot] = useState<HTMLElement | null>(null);
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const [receiptsDrawn, setReceiptsDrawn] = useState(false);
  const owedCount = Math.min(3, Math.max(0, Number(params.get("count") ?? "3")));
  const [receipts, setReceipts] = useState<RuntimeReceipt[]>(() => (params.get("cut") === "1"
    ? [UNCONFIRMED_LONG[locale === "uk" ? "uk" : "en"].slice(0, 240)] : copy.owed.slice(0, owedCount)).map((text, index) => ({
    operationId: `unconfirmed-m${index + 1}`, idempotencyKey: `unconfirmed-m${index + 1}-key`, conversationId: UNCONFIRMED_CONVERSATION,
    kind: "send", status: "failed", text, revision: 3,
    at: new Date(Date.parse(UNCONFIRMED_AT) + index * 60_000).toISOString(),
    reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified", resend: "verify-first",
  })));
  const [delivered, setDelivered] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /* The conversation opens at its newest row and follows it while the
     reader stays there, as the feed does: the unconfirmed rows arrive a
     render after the history. */
  useLayoutEffect(() => {
    const box = scroller.current, inner = content.current;
    if (!box || !inner) return;
    let atTail = true;
    const onScroll = () => { atTail = box.scrollHeight - box.scrollTop - box.clientHeight < 4; };
    const follow = () => { if (atTail) box.scrollTop = box.scrollHeight; };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(inner);
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => { observer.disconnect(); box.removeEventListener("scroll", onScroll); };
  }, []);
  const settle = (receipt: RuntimeReceipt, next: Partial<RuntimeReceipt>) =>
    setReceipts((current) => current.map((candidate) => candidate.operationId === receipt.operationId
      ? { ...candidate, ...next, revision: candidate.revision + 1 } : candidate));
  /* `?long=1` repeats the earlier history, so the feed overflows at every
     width and the counter has to scroll to the message it opens. */
  const earlier = params.get("long") === "1" ? [...copy.history, ...copy.history, ...copy.history] : copy.history;
  const history = [...earlier.map(([kind, text]) => ({ kind, text })), ...delivered.map((text) => ({ kind: "user" as const, text }))];
  const owed = receipts.filter((receipt) => receipt.status !== "delivered" && receipt.reason !== "delivery-discarded").length;
  const steps = ownStepsAt(history.filter((row) => row.kind === "user").length + owed + 1);
  return (
    <div data-evidence-case="unconfirmed-delivery" data-owed={owed} className="flex h-dvh min-h-0 flex-col bg-canvas text-primary">
      <div ref={scroller} data-log-feed-scroller="" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div ref={content} className="tl" data-phone={isMobile ? "" : undefined}>
          {history.map((row, index) => (
            <div key={index} data-feed-key={`history-${index}`} data-feed-kind={row.kind} data-own-message={row.kind === "user" ? "" : undefined}>
              <TimelineItem item={row.kind === "prose"
                ? { kind: "prose", ts: UNCONFIRMED_AT, text: row.text, engine: "claude" }
                : { kind: "user", ts: UNCONFIRMED_AT, text: row.text }} />
            </div>
          ))}
          <div data-feed-key="msg:waiting" data-feed-kind="user" data-own-message="">
            <OperatorMessageRow conversationId={UNCONFIRMED_CONVERSATION} submissionId={WAITING_KEY} menuScope={UNCONFIRMED_CONVERSATION}
              entry={{ id: WAITING_KEY, text: copy.waiting, at: Date.parse(UNCONFIRMED_AT) + 5 * 60_000, images: 0,
                operationId: "waiting-op", state: "delivered" }}
              canonical={null}
              actions={{ onCancel() {}, onRetry() {}, async onInterruptQueue() {
                bump("interrupts", WAITING_KEY);
                waitingRecord.current = { state: "confirmed", proof: "claude-input" };
              } }} />
          </div>
          <UnconfirmedMessageRows conversation={UNCONFIRMED_CONVERSATION} />
        </div>
      </div>
      <div className="fld-form" data-phone={isMobile ? "" : undefined}>
        <ComposerBar
          composer={composer}
          placeholder={t("composer.placeholderSend")}
          textareaAriaLabel={t("composer.sendStructuredAria")}
          imageAriaLabel={t("composer.addAttachments")}
          leftSlot={null}
          sendLabelIdle={t("composer.sendToAgent")}
          sendLabelRecording={t("composer.sendToAgent")}
          sendWord={t("common.send")}
          showImage
          rowControls={isMobile ? undefined : (
            <span className="flex min-w-0 items-center gap-1">
              <span ref={setChipSlot} data-receipts-chip-slot="" className="contents" />
              <UnconfirmedCounter cardId={UNCONFIRMED_CONVERSATION} />
              <OwnMessageStepControl steps={steps} phone={false} />
            </span>
          )}
          over={isMobile ? {
            hidden: receiptsOpen,
            voice: <span ref={setChipSlot} data-receipts-chip-slot="" className="contents" />,
            side: <><UnconfirmedCounter cardId={UNCONFIRMED_CONVERSATION} /><OwnMessageStepControl steps={steps} phone /></>,
          } : undefined}
          receiptsHidden={!receiptsDrawn}
          receipts={<RuntimeComposerReceipts receipts={receipts} feedConversation={UNCONFIRMED_CONVERSATION}
            onRetry={(receipt, mode) => {
              /* Only the check under the original operation is allowed here. */
              bump(mode === "uncertain" ? "retries" : "resends", receipt.operationId);
              settle(receipt, { status: "delivered", resend: undefined });
              setDelivered((current) => [...current, receipt.text ?? ""]);
            }}
            onEdit={() => {}}
            onDiscard={(receipt) => {
              bump("discards", receipt.operationId);
              settle(receipt, { reason: "delivery-discarded" });
              setDismissed((current) => new Set([...current, receipt.operationId]));
            }}
            dismissed={dismissed}
            chipMount={chipSlot} onOpenChange={setReceiptsOpen} onRegionChange={setReceiptsDrawn} />}
        />
      </div>
    </div>
  );
}

/* The waiting message's delivery record, as the stubbed read answers it. */
const waitingRecord: { current: Record<string, string> } = { current: { state: "accepted", wait: "awaiting-turn" } };

function installWaitingRead() {
  const transport = window.fetch;
  window.fetch = (async (input, init) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname !== "/api/runtime/delivery-progress") return transport(input, init);
    if (url.searchParams.get("text") === "1") return Response.json({ operatorMessages: [], texts: url.searchParams.getAll("operationId")
      .map((operationId) => ({ operationId, text: UNCONFIRMED_LONG[params.get("lang") === "uk" ? "uk" : "en"] })) });
    const keys = url.searchParams.getAll("submissionId");
    return Response.json({ operatorMessages: keys.map((submissionId, i) => ({ conversationId: UNCONFIRMED_CONVERSATION, submissionId,
      operationId: url.searchParams.getAll("operationId")[i], ...waitingRecord.current })) });
  }) as typeof fetch;
}

/** What the transcript and the launch have told the pill, per fixture file. */
const MODEL_FACE_FILES: Record<string, Partial<FileEntry>> = {
  /* A stage launched on Luna that the board has not scanned yet: no observed model, the launch's own. */
  luna: { engine: "codex", model: null, launchModel: "gpt-6-luna" },
  /* Neither is known yet. */
  unknown: { engine: "codex", model: null, launchModel: null },
  /* The transcript reports a model the catalogue does not list. */
  unlisted: { engine: "codex", model: "gpt-5.5", launchModel: "gpt-6-luna" },
  /* A Claude stage launched on the Opus alias whose transcript reports Sonnet. */
  sonnet: { engine: "claude", fmt: "claude", root: "claude-projects", model: "claude-sonnet-5-5", launchModel: "opus" },
  /* A Claude stage launched with no model whose transcript has not reported one. */
  "claude-unreported": { engine: "claude", fmt: "claude", root: "claude-projects", model: null, launchModel: null },
  /* An older Opus release than the alias row names. */
  "opus-old": { engine: "claude", fmt: "claude", root: "claude-projects", model: "opus-4-1", launchModel: "opus" },
  /* A Fable stage whose transcript names the release the alias resolved to. */
  fable: { engine: "claude", fmt: "claude", root: "claude-projects", model: "fable-5-1", launchModel: "fable" },
  /* A Fable stage launched on the pinned Fable 5.2 row, as the picker offers it. */
  fable52: { engine: "claude", fmt: "claude", root: "claude-projects", model: "claude-fable-5-2", launchModel: "claude-fable-5-2" },
  /* Saved on a Codex model fresh menus retired: it stays listed and checked. */
  "legacy-sol": { engine: "codex", model: "gpt-5.6-sol", launchModel: "gpt-5.6-sol" },
  /* The new Terra at its top effort tier. */
  "terra-ultra": { engine: "codex", model: "gpt-6.1-terra", launchModel: "gpt-6.1-terra", effort: "ultra" },
  /* Luna's ladder tops out at max. */
  "luna-max": { engine: "codex", model: "gpt-6-luna", launchModel: "gpt-6-luna", effort: "max" },
  /* A Claude conversation saved on the retired Haiku 4.5. */
  "haiku-legacy": { engine: "claude", fmt: "claude", root: "claude-projects", model: "claude-haiku-4-5-20251001", launchModel: "claude-haiku-4-5", effort: "max" },
  /* Haiku 5.5 launched through the alias: one Haiku 5.5 row. */
  haiku: { engine: "claude", fmt: "claude", root: "claude-projects", model: "claude-haiku-5-5", launchModel: "haiku" },
};

function modelFaceFile(which: string): FileEntry {
  return {
    ...DEAD_FILE, proc: "running", pid: 10, effort: "high", fast: false, mtime: 1, size: 1, activity: "idle", title: "Review the stage switch",
    conversationId: `conversation_model_face_${which}`, path: `/model-face-${which}.jsonl`, name: `model-face-${which}.jsonl`,
    ...MODEL_FACE_FILES[which],
  } as FileEntry;
}

/** The headers that name a conversation's model: the pane's own, the board reader's and a relay chat's reader. */
function RuntimeModelFaceHeadersFixture() {
  /* Written seven minutes ago, so each header's age reads as a real conversation's does. */
  const [file] = useState(() => ({ ...modelFaceFile(params.get("file") ?? "luna"), mtime: Math.floor(Date.now() / 1000) - 7 * 60 }));
  const [placement] = useState(() => new ReaderPlacement());
  const [now] = useState(() => Date.now());
  if (params.get("part") === "relay") {
    /* One relay chat over the same conversation; the driver opens it into the agent window's read-only reader. */
    const chat = {
      id: "model-face", relayId: "relay-1", relayName: "Support relay", targetId: "bot-1", targetName: "Support bot", chatKey: "QmF6x9Lk2pTw7RzA",
      authority: "member" as const, engine: file.engine === "claude" ? "claude" as const : "codex" as const, turns: 3, compactions: 0, createdAt: "2026-10-09T08:00:00.000Z",
      lastTurnAt: "2026-10-09T09:00:00.000Z", state: "idle" as const, file,
    };
    return (
      <div data-evidence-case="runtime-model-face-headers" className="flex h-dvh min-h-0 flex-col bg-canvas text-primary">
        <RelayChatsView relayId="relay-1" payload={{ relays: [{ id: "relay-1", name: "Support relay", origin: "https://relay.example" }], chats: [chat] }} />
      </div>
    );
  }
  if (params.get("part") !== "reader") {
    return (
      <div data-evidence-case="runtime-model-face-headers" className="flex h-dvh min-h-0 flex-col bg-canvas p-3 text-primary">
        <div className="mx-auto flex min-h-0 w-full max-w-[720px] flex-1">
          <BranchPane file={file} tasks={[]} isRoot onClose={noop} onToggleExpand={noop} />
        </div>
      </div>
    );
  }
  return (
    <main data-evidence-case="runtime-model-face-headers" className="kb h-dvh bg-canvas p-3 text-primary">
      <div className="aw-reader mx-auto h-full w-full max-w-[720px]">
        <ReaderSlot placement={placement} readerKey="model-face" />
        <ReaderPortals placement={placement} readers={[{ readerKey: "model-face", file, owner: null, composerPrimary: true }]} now={now} onClose={noop} onLeave={noop} onMenu={noop} />
      </div>
    </main>
  );
}

function RuntimeModelFaceFixture() {
  const { t } = useLocale();
  const file = modelFaceFile(params.get("file") ?? "luna");
  const composer = useComposer({
    initialText: () => "",
    persistText: () => undefined,
    submit: () => undefined,
    acceptFiles: true,
    holdInputWhileBusy: false,
  });
  return (
    <div data-evidence-case="runtime-model-face" className="flex h-dvh flex-col bg-canvas px-4 py-6 text-primary">
      <div data-evidence-transcript className="my-3 flex min-h-0 flex-1 items-start justify-start">
        <div className="max-w-[75%] whitespace-pre-wrap break-words rounded-surface border border-border px-4 py-2.5">Ready for the next task.</div>
      </div>
      <ComposerBar
        composer={composer}
        placeholder={t("composer.placeholderSend")}
        textareaAriaLabel={t("composer.sendStructuredAria")}
        imageAriaLabel={t("composer.addAttachments")}
        leftSlot={<RuntimePill file={file} surface="structured" runtimeSettings={{ perTurnEffort: true, perTurnModel: false }} />}
        sendLabelIdle={t("composer.sendToAgent")}
        sendLabelRecording={t("composer.sendToAgent")}
        sendWord={t("common.send")}
        showImage
      />
    </div>
  );
}

function Fixture({ id }: { id: ConversationWindowCase }) {
  const { t } = useLocale();
  if (id === "delivery-settlement") return <DeliverySettlementFixture />;
  if (id === "delivery-check-card") return <DeliveryCheckCardFixture />;
  if (id === "held-claude") return <ConsumedDeliveryFixture heldAuthor claude />;
  if (id === "held-author") return <ConsumedDeliveryFixture heldAuthor />;
  if (id === "consumed-delivery") return <ConsumedDeliveryFixture />;
  if (id === "unconfirmed-acknowledged") return <UnconfirmedAcknowledgedFixture />;
  if (id === "runtime-model-face") return <RuntimeModelFaceFixture />;
  if (id === "runtime-model-face-headers") return <RuntimeModelFaceHeadersFixture />;
  if (id === "image-viewers") return <ImageViewersFixture />;
  if (id === "auth-terminal" || id === "clean-terminal") return <TerminalFixture id={id} />;
  if (id === "dead-host-composer") return <DeadComposerFixture file={DEAD_FILE} id={id} />;
  if (id === "dead-host-not-resumable") return <DeadComposerFixture file={ORPHANED_FILE} id={id} />;
  if (id === "telegram-refused-composer") return <TelegramComposerNoticeFixture />;
  if (id.startsWith("dead-host-")) return <DeadQueueFixture id={id} />;
  const entries = visibleEntries(id);
  return (
    <div data-evidence-case={id} className="min-h-dvh bg-canvas px-4 py-6 text-primary">
      {/* The transcript's own first user record of this launch — the record the
          bubble must never double, and the one it retires against. */}
      <div data-evidence-transcript><TimelineItem item={{ kind: "user", ts: null, text: ECHO }} /></div>
      <OutboxBubblesView
        entries={entries}
        t={t}
        nowMs={id === "queued" ? ADMITTED_AT + 5_000 : DELIVERED_AT + 1_000}
        onCancel={() => undefined}
        onRetry={() => undefined}
      />
    </div>
  );
}


/* Older history of a long conversation: the production feed over a Claude
   transcript of `?turns=` turns (four lines each), whose window starts at the
   last `?window=` lines and whose `loadOlder` serves `?page=` lines from
   memory after `?latency=` ms, the way the history route would. The driver
   walks it to the start and reads what survived each page. */
const HISTORY_FILE = {
  path: "/claude-long-history.jsonl", root: "claude-projects", name: "claude-long-history.jsonl", project: "viewer",
  engine: "claude", kind: "session", fmt: "claude", parent: null, proc: null, pid: null, activity: "recent", mtime: 1, size: 1,
} as unknown as FileEntry;

const USAGE = { input_tokens: 120, cache_read_input_tokens: 30000, cache_creation_input_tokens: 0, output_tokens: 90 };

function historyTranscript(turns: number): string[] {
  const lines: string[] = [];
  const at = (n: number) => new Date(Date.parse("2026-09-20T09:00:00.000Z") + n * 4000).toISOString();
  for (let turn = 0; turn < turns; turn += 1) {
    const id = `toolu_history_${turn}`;
    lines.push(JSON.stringify({ type: "user", timestamp: at(turn * 4), message: { role: "user", content: `Request ${turn}: heliotrope-${turn} please check the build output.` } }));
    lines.push(JSON.stringify({ type: "assistant", timestamp: at(turn * 4 + 1), requestId: `req_history_${turn}`, message: { id: `msg_history_${turn}`, role: "assistant", stop_reason: "tool_use", usage: USAGE, content: [
      { type: "text", text: `Checking item ${turn}.\n\n- first point of ${turn}\n- second point of ${turn}\n\nThe fix for ${turn} is small.` },
      { type: "tool_use", id, name: "Bash", input: { command: `bun test src/area${turn % 9}/` } },
    ] } }));
    lines.push(JSON.stringify({ type: "user", timestamp: at(turn * 4 + 2), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "12 pass\n0 fail" }] }] } }));
    lines.push(JSON.stringify({ type: "assistant", timestamp: at(turn * 4 + 3), requestId: `req_history_${turn}_end`, message: { id: `msg_history_${turn}_end`, role: "assistant", stop_reason: "end_turn", usage: USAGE, content: [{ type: "text", text: `Done with ${turn}. Every check passed.` }] } }));
  }
  return lines;
}

interface HistoryControls {
  loads: () => number;
  start: () => number;
  total: () => number;
  loadOlder: () => Promise<number>;
}

function mountLongHistory(root: HTMLElement): void {
  const codex = params.get("case") === "codex-history";
  const all = codex
    ? [...codexHistoryCorpus(Number(params.get("records") ?? 1277)), ...codexHistorySeams(), historyCall("open-at-tail", 40)]
    : historyTranscript(Number(params.get("turns") ?? 700));
  const file = codex ? { ...HISTORY_FILE, path: "/codex-history.jsonl", name: "codex-history.jsonl", engine: "codex", fmt: "codex" } as FileEntry : HISTORY_FILE;
  const page = Number(params.get("page") ?? 250);
  const latency = Number(params.get("latency") ?? 40);
  let start = Math.max(0, all.length - Number(params.get("window") ?? 400));
  let loads = 0;
  let prependGen = 0;
  let loadingOlder = false;
  const listeners = new Set<() => void>();
  const announce = () => { snapshot = null; for (const listener of listeners) listener(); };
  let snapshot: LogTailState | null = null;
  const loadOlder = async (): Promise<number> => {
    if (loadingOlder || start <= 0) return 0;
    loadingOlder = true;
    announce();
    await new Promise((resolve) => setTimeout(resolve, latency));
    const take = Math.min(page, start);
    start -= take;
    loads += 1;
    prependGen += 1;
    loadingOlder = false;
    announce();
    return take;
  };
  const read = (): LogTailState => snapshot ??= {
    lines: all.slice(start), linesStart: start, size: all.length, loading: false, error: null, tickTime: null, paused: false,
    setPaused() {}, clear() {}, hasMore: start > 0, loadingOlder, loadOlder, prependGen,
  };
  setLogFeedDependenciesForTests({ useLogTail: () => useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    read,
    read,
  ) });
  (window as unknown as { llvHistory: HistoryControls }).llvHistory = { loads: () => loads, start: () => start, total: () => all.length, loadOlder };
  createRoot(root).render(
    <div data-evidence-case={codex ? "codex-history" : "long-history"} className="flex h-dvh flex-col bg-canvas text-primary">
      <div className="flex min-h-0 flex-1 flex-col">
        <LogFeed file={file} showSvc={false} lineFilter="" onStatus={() => undefined} paused={false} follow setFollow={() => undefined} />
      </div>
    </div>,
  );
}

/* The own-message step row (docs/design/own-message-steps.md) in the
   production pane, over an orchestrator's day. `row=0` is the same pane
   without the row, the baseline every measurement compares against;
   `surface=orchestrator` is the dock's conversation; `pane` is a board-node
   width. The loaded window starts two own messages in, and the feed's own
   older-history load brings the rest, after `older` ms. `days` repeats the
   day into one long conversation, loaded whole. `window.ownSteps` lets a
   driver raise the phone's keyboard, make rows arrive at the tail and time
   the reading a scroll frame takes. */
interface OwnStepsControls {
  keyboard: (px: number) => void;
  settleSenders: () => void;
  arrive: (kind: OwnStepsArrival, count: number) => void;
  /** Median and mean ms of one reading across `runs` places in the feed, and
      how many selector passes over the feed those readings made. */
  readCost: (runs: number) => { medianMs: number; meanMs: number; selectorPasses: number };
  /** Show another conversation in the components already on the page. */
  open: (conversation: string) => void;
  /** Sends the host refused (2026-10-11): all but the newest settled
      failures, the newest one whose arrival nobody can confirm. */
  undelivered: (count: number) => void;
  /** The agent working on a turn, or done with it. */
  working: (on: boolean) => void;
}

const noop = () => undefined;

function OwnMessageStepsPane({ file, surface, paneWidth }: { file: FileEntry; surface: "pane" | "orchestrator" | "seat"; paneWidth: number }) {
  const phone = useIsMobile();
  const [keyboard, setKeyboard] = useState(0);
  useEffect(() => {
    /* The on-screen keyboard's overlap, as the phone shell pads it away. */
    (window as unknown as { ownSteps: Partial<OwnStepsControls> }).ownSteps.keyboard = setKeyboard;
  }, []);
  if (phone) {
    return (
      <div
        data-testid="mobile-chat-shell"
        className="relative flex h-dvh min-h-0 min-w-0 max-w-[100dvw] flex-col overflow-hidden overflow-x-clip bg-canvas text-primary"
        style={keyboard > 0 ? { paddingBottom: keyboard } : undefined}
      >
        <MobileShell
          screen="chat"
          screenId={file.conversationId ?? file.path}
          title={<MobileBarTitle meta={<span className="truncate text-label text-muted">idle</span>}>{file.title}</MobileBarTitle>}
          back
          renderSheet={() => null}
        >
          <BranchPane file={file} tasks={[]} isRoot chromeInMenu onClose={noop} />
        </MobileShell>
      </div>
    );
  }
  return (
    <div className="flex h-dvh min-h-0 flex-col bg-canvas text-primary">
      <div className="flex min-h-0 flex-1 self-center p-3" style={{ width: paneWidth ? paneWidth + 24 : "100%" }}>
        {surface === "orchestrator" || surface === "seat" ? (
          <div data-link-path={file.path} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-border bg-card">
            {/* The board's seat carries the host's controls in its own header. */}
            <OrchestratorConversation file={file} projectName="delegatus" />
          </div>
        ) : (
          <BranchPane file={file} tasks={[]} isRoot onClose={noop} onToggleExpand={noop} />
        )}
      </div>
    </div>
  );
}

function mountOwnMessageSteps(root: HTMLElement): void {
  const lang = params.get("lang") === "uk" ? "uk" : "en";
  const days = Math.max(1, Number(params.get("days") ?? 1));
  const claude = params.get("engine") === "claude";
  const first = ownStepsTranscript(lang, Number(params.get("own") ?? OWN_STEPS_TOTAL));
  const messages: Record<string, { origin: "operator" | "agent" }> = {};
  if (claude) {
    const converted: string[] = [];
    let loadedFrom = 0;
    for (const [index, line] of first.lines.entries()) {
      if (index === first.loadedFrom) loadedFrom = converted.length;
      const record = JSON.parse(line);
      if (record.payload?.role === "user") {
        const text = record.payload.content[0].text as string;
        const uuid = ["8a4e7610", "1c2d", "4e3f", "9a5b", index.toString(16).padStart(12, "0")].join("-");
        messages[uuid] = { origin: text.includes("origin=operator") ? "operator" : "agent" };
        converted.push(JSON.stringify({ type: "user", uuid, timestamp: record.timestamp, promptSource: "sdk",
          message: { role: "user", content: text.replace(/<!-- llv:structured-user[^>]*-->\n?/, "") } }));
      } else if (record.payload?.type === "agent_message") {
        converted.push(JSON.stringify({ type: "assistant", timestamp: record.timestamp,
          message: { role: "assistant", content: [{ type: "text", text: record.payload.message }] } }));
      }
    }
    first.lines = converted;
    first.loadedFrom = loadedFrom;
  }
  const all = [...first.lines];
  for (let day = 1; day < days; day += 1) all.push(...ownStepsTranscript(lang, OWN_STEPS_TOTAL, day).lines);
  const trailing = Number(params.get("trailing") ?? 0);
  for (const line of ownStepsArrival(lang, "replies", trailing, 0)) {
    const record = JSON.parse(line);
    all.push(claude ? JSON.stringify({ type: "assistant", timestamp: record.timestamp,
      message: { role: "assistant", content: [{ type: "text", text: record.payload.message }] } }) : line);
  }
  const olderLatency = Number(params.get("older") ?? 40);
  let start = params.has("tailOnly") ? all.length - trailing : params.has("full") || days > 1 ? 0 : first.loadedFrom;
  const trimLimit = Number(params.get("cap") ?? 0);
  let capped = true;
  let sendersSettled = false;
  const heldSender = Object.keys(messages).find((id) => messages[id]!.origin === "operator"
    && first.lines.slice(first.loadedFrom).some((line) => line.includes(id)));
  let arrivals = 0;
  let prependGen = 0;
  let loadingOlder = false;
  const listeners = new Set<() => void>();
  let snapshot: LogTailState | null = null;
  const announce = () => { snapshot = null; for (const listener of listeners) listener(); };
  const loadOlder = async (): Promise<number> => {
    if (loadingOlder || start <= 0) return 0;
    loadingOlder = true;
    announce();
    await new Promise((resolve) => setTimeout(resolve, olderLatency));
    const take = start;
    start = 0;
    prependGen += 1;
    loadingOlder = false;
    announce();
    return take;
  };
  (window as unknown as { ownSteps: Partial<OwnStepsControls> }).ownSteps = {
    settleSenders: () => { sendersSettled = true; },
    arrive: (kind, count) => {
      all.push(...ownStepsArrival(lang, kind, count, arrivals += 1));
      /* Model useLogTail's append cap: prepends survive only after the feed
         releases its magnet and passes cap=0 to the hook. */
      if (trimLimit && capped) start = Math.max(start, all.length - trimLimit);
      announce();
    },
    readCost: (runs) => {
      const scroller = document.querySelector<HTMLElement>("[data-log-feed-scroller]")!;
      const select = scroller.querySelectorAll;
      let selectorPasses = 0;
      scroller.querySelectorAll = ((selector: string) => { selectorPasses += 1; return select.call(scroller, selector); }) as typeof scroller.querySelectorAll;
      const was = scroller.scrollTop;
      const span = scroller.scrollHeight - scroller.clientHeight;
      const times: number[] = [];
      /* Warm: the first reading after a change of rows is the one that scans. */
      readStepState(scroller, { phone: false, atTail: false, olderOwn: 0, olderUnloaded: false });
      selectorPasses = 0;
      for (let run = 0; run < runs; run += 1) {
        scroller.scrollTop = Math.round(span * (run / runs));
        void scroller.getBoundingClientRect();
        const from = performance.now();
        readStepState(scroller, { phone: false, atTail: false, olderOwn: 0, olderUnloaded: false });
        times.push(performance.now() - from);
      }
      delete (scroller as unknown as { querySelectorAll?: unknown }).querySelectorAll;
      scroller.scrollTop = was;
      times.sort((a, b) => a - b);
      const mean = times.reduce((sum, ms) => sum + ms, 0) / Math.max(1, times.length);
      return { medianMs: times[times.length >> 1] ?? 0, meanMs: Math.round(mean * 1000) / 1000, selectorPasses };
    },
  };
  const read = (): LogTailState => snapshot ??= {
    lines: all.slice(start), linesStart: start, size: all.length, loading: false, error: null, tickTime: null, paused: false,
    setPaused() {}, clear() {}, hasMore: start > 0, loadingOlder, loadOlder, prependGen,
  };
  setRuntimeUiEnabledForTests(false);
  setLogFeedDependenciesForTests({
    useLogTail: (_file, _paused, cap) => {
      capped = Boolean(cap);
      return useSyncExternalStore(
        (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        read,
        read,
      );
    },
    ownMessageSteps: params.get("row") !== "0",
  });
  installFakeComposerHost();
  if (claude) {
    const transport = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!url.startsWith("/api/log/provenance")) return transport(input, init);
      await new Promise((resolve) => setTimeout(resolve, Number(params.get("ledger") ?? 2500)));
      const answered = { ...messages };
      if (params.has("partial") && !sendersSettled && heldSender) delete answered[heldSender];
      return Response.json({ messages: answered });
    }) as typeof fetch;
  }
  if (params.has("offered-replies")) {
    /* A reply-draft set as the retired `/api/log/suggestions` answered it, newer
       than every row, so a feed that still read drafts would draw them. The
       driver counts the reads in `window.replyDraftReads`. */
    const transport = globalThis.fetch;
    const reads: string[] = [];
    Object.assign(window, { replyDraftReads: reads });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!url.startsWith("/api/log/suggestions")) return transport(input, init);
      reads.push(url);
      return Response.json({ set: {
        conversationId: LIFE_CARD, setId: "rsg_retired_pane", at: "2027-01-01T00:00:00.000Z",
        origin: { kind: "manager", conversationId: LIFE_CARD, role: "orchestrator" },
        replies: lang === "uk"
          ? [{ label: "Так, роби", text: "Так, роби." }, { label: "Ні", text: "Ні, не треба." }]
          : [{ label: "Yes, go ahead", text: "Yes, go ahead." }, { label: "No", text: "No, leave it." }],
      } });
    }) as typeof fetch;
  }
  const file = {
    ...((claude ? LIFE_CLAUDE_FILE : LIFE_CODEX_FILE) as unknown as Record<string, unknown>),
    title: lang === "uk" ? "Оркестратор · delegatus" : "Orchestrator · delegatus",
    model: claude ? "claude" : "gpt-6.1-sol",
    userAuthored: true,
    activity: "idle",
    mtime: Math.floor(Date.now() / 1000) - 120,
  } as unknown as FileEntry;
  const pane = (shown: FileEntry) => (
    <OwnMessageStepsPane
      file={shown}
      surface={params.get("surface") === "orchestrator" || params.get("surface") === "seat" ? params.get("surface") as "orchestrator" | "seat" : "pane"}
      paneWidth={Math.max(0, Number(params.get("pane") ?? 0))}
    />
  );
  const reactRoot = createRoot(root);
  /* Another conversation in the same window, the way the orchestrator panel
     and a reader hand a new file to the components they already mounted. */
  (window as unknown as { ownSteps: Partial<OwnStepsControls> }).ownSteps.open = (conversation) => {
    reactRoot.render(pane({ ...file, path: `/${conversation}.jsonl`, name: `${conversation}.jsonl`, conversationId: conversation, title: conversation }));
  };
  const undeliveredWords = lang === "uk"
    ? ["Перевір, будь ласка, чому лінія пошуку стоїть другу годину.", "І ще одне: прототипи для композера потрібні сьогодні.", "Після деплою знову щось зламалося, глянь логи."]
    : ["Please check why the search lane has been stuck for two hours.", "One more: the composer prototypes are needed today.", "Something broke again after the deploy, look at the logs."];
  (window as unknown as { ownSteps: Partial<OwnStepsControls> }).ownSteps.undelivered = (count) => {
    fakeHost.receipts = Array.from({ length: count }, (_, index) => {
      const unconfirmed = index === count - 1 && count > 1;
      return lifecycleReceipt(`undelivered-${index}`, unconfirmed ? "uncertain" : "failed", {
        text: undeliveredWords[index % undeliveredWords.length],
        at: new Date(Date.now() - (count - index) * 60_000).toISOString(),
        ...(unconfirmed ? { resend: "verify-first", reason: "recipient evidence unavailable" } : { reason: "dead-host" }),
      });
    });
    announceHost();
  };
  (window as unknown as { ownSteps: Partial<OwnStepsControls> }).ownSteps.working = (on) => {
    fakeHost.turn = on ? "running" : "idle";
    announceHost();
    reactRoot.render(pane({ ...file, activity: on ? "live" : "idle" } as FileEntry));
  };
  reactRoot.render(pane(file));
}

function ParallelFailureFixture() {
  const uk = params.get("lang") === "uk";
  const deputy = { askId: "deputy_failure", seatConversationId: "conversation_seat", deputyConversationId: "conversation_parallel",
    ask: { text: uk ? "Поясни причину збою в паралельному запитанні та перевір, чи збереглося вкладення." : "Explain why the parallel question failed and check whether the attachment was preserved.", images: 1, sender: null, origin: { kind: "operator" } },
    artifactPath: null, forkRecordCount: 0, forkBytes: 0, state: "ended", startedAt: "2026-10-15T20:36:13.000Z", activatedAt: null,
    endedAt: "2026-10-15T20:36:16.000Z", outcome: "failed", error: uk ? "Не вдалося записати належність до задачі: перевищено час очікування сховища." : "Task membership could not be recorded: storage admission timed out.",
    attempt: 0, retryable: true, touched: { taskIds: [], pipelineIds: [], conversationIds: [] }, result: null } as SeatDeputyView;
  return <main data-parallel-failure className="mx-auto max-w-3xl p-3"><DeputyBlock deputy={deputy} /></main>;
}

/* Audit B3: the structured attention card of a conversation, mounted through the
   production `ConversationAttention` over a runtime bus that holds one open
   request (`?kind=permission|question`). The driver answers `/api/runtime/answer`
   itself, so the frame shows the answered line while the answer is out and the
   buttons with the reason once it is refused. */
/* A finished agent (operator, 2026-12-01): its host is gone after the turn
   settled, sixteen minutes ago. The production pane reads it from a dead
   runtime projection, says «done · 16 min ago» where its header already
   tells the age, and keeps the composer, since a message brings the agent
   back. `turn=open` is the host lost over an open turn instead. */
function mountFinishedAgent(root: HTMLElement): void {
  const conversationId = "conversation_finished_agent";
  const turnOpen = params.get("turn") === "open";
  const now = Date.now();
  const lines = [LIFE_OPENING];
  setLogFeedDependenciesForTests({ useLogTail: () => ({
    lines, linesStart: 0, size: lines.length, loading: false, error: null,
    tickTime: null, paused: false, setPaused() {}, clear() {}, hasMore: false, loadingOlder: false,
    loadOlder: async () => 0, prependGen: 0,
  }) });
  const file = {
    ...(LIFE_CODEX_FILE as unknown as Record<string, unknown>),
    path: "/codex-finished-agent.jsonl", name: "codex-finished-agent.jsonl", conversationId,
    title: "Check the release branch and report which lane owns the blocker",
    model: "gpt-6.1-terra", effort: "high", fast: false,
    proc: "killed", pid: null, activity: "idle", activityReason: "turn_evidence_idle",
    mtime: now / 1000 - 16 * 60,
    lastTurn: { startedAt: now - 22 * 60_000, endedAt: turnOpen ? null : now - 16 * 60_000 },
    pendingQuestion: null, waitingInput: null,
  } as unknown as FileEntry;
  const store = emptyStore();
  store.sessions[conversationId] = {
    conversationId, sessionKey: { engine: "codex", sessionId: "codex-session-finished" }, hostKind: "codex-app-server",
    host: "dead", turn: turnOpen ? "unknown" : "idle", provenance: "structured", revision: 1, attentionIds: [], recentReceipts: [],
    accountId: null, parentConversationId: null, flowId: null, workflowId: null, cwd: "viewer", artifactPath: file.path,
    capabilities: { steer: true, structuredAttention: true, imageInput: { supported: true }, runtimeSettings: { perTurnEffort: true, perTurnModel: false } },
    activeTurnId: null,
  } as unknown as RuntimeSession;
  const state: RuntimeBusState = { store, connection: "live", resyncedAt: null, lastEventAt: null, enabled: true, structuredHostsEnabled: true };
  setRuntimeBusForTests({
    getState: () => state, subscribe: () => () => undefined, subscribeFilesRevision: () => () => undefined,
    start: () => undefined, stop: () => undefined, refresh: async () => true,
  });
  const surface = params.get("surface") === "orchestrator" ? "orchestrator" : "pane";
  createRoot(root).render(<FinishedAgentView file={file} surface={surface} />);
}

/* The timeline over the same conversation written by either engine:
   `engine=claude|codex`, `scene=work|done|live|kinds`, `surface=pane|orchestrator`.
   `live` plays back a turn each engine really ran (`recordedTurns.json`), one
   step every `every` ms through the runtime host's live turn and then the
   transcript, the way both reach a window. `window.timeline` drives it. */
export interface TimelineControls {
  play(every: number): Promise<number>;
  /** One new thing at the end of the feed. */
  arrive(kind: "answer" | "end"): void;
}

/** What the server knows of the messages in `steps`: who sent each, and that it arrived. */
function installDeliveredMessages(conversationId: string, steps: readonly Step[], lang: "en" | "uk"): void {
  const members = [
    { memberId: "member-a", name: lang === "uk" ? "Олена" : "Olena", color: "teal", initials: "O" },
    { memberId: "member-b", name: lang === "uk" ? "Олександра-Вікторія Вигадана-Довгопрізвищенко" : "Alexandria-Victoria Longsurname-Inventedbury", color: "violet", initials: "AV" },
  ];
  const sent = steps.flatMap((step, n) => "ask" in step && step.sent ? [{ n, token: step.sent, by: step.by, nobody: step.nobody, id: `timeline-message-${n}` }] : []);
  const own = sent.filter(({ by }) => !by);
  const evidence = {
    messages: Object.fromEntries(sent.map(({ n, by, id }) => [`u-${n}`, by ? { origin: "agent", senderRole: by } : { origin: "operator", submissionId: id }])),
    occurrences: [],
    submissions: Object.fromEntries(own.map(({ token, id }) => [token, id])),
    senders: Object.fromEntries(own.filter(({ nobody }) => !nobody).map(({ id }, index) => [id, members[index % members.length]])),
  };
  const answer = window.fetch;
  window.fetch = (async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input), location.href);
    if (url.pathname === "/api/log/provenance") return Response.json(evidence);
    const asked = url.searchParams.getAll("submissionId");
    if (url.pathname !== "/api/runtime/delivery-progress" || !asked.some((id) => own.some((message) => message.id === id))) return answer(input, init);
    return Response.json({ operatorMessages: asked.map((submissionId) => ({ conversationId, submissionId, state: "confirmed", proof: "claude-transcript" })) });
  }) as typeof fetch;
}

/* Messages the composer still answers for (operator, 2026-12-25), in the
   conversation `conversationId`. `notices=one|long|three|six` keeps copies in this
   browser whose rows are gone, so the composer says it over the field: one the
   server refused, one nobody confirmed, one that was never handed over.
   `states=1` puts a sending, an unconfirmed and a failed message in the feed.
   A private window of WebKit stores no files, so `memory=1` keeps the copies in
   the page. */
const NOTICE_WORDS = {
  en: { refused: "Is it ready?", failed: "Put the new prices on the site.", reason: "the recipient changed before dispatch", long: "Tell me how the move to version 19 goes, stage by stage: what is finished, what is left, and who has to look at the receipts before we switch the shop over.",
    unknown: "And check the printer at the second till.", local: "Leave the night report as it is.",
    rows: ["Send me the totals for November.", "Did the refund for order 1184 go out?", "Print the labels again, please."] },
  uk: { refused: "Уже готово?", failed: "Постав нові ціни на сайт.", reason: "одержувач змінився до початку доставки", long: "Розкажи, як іде перехід на версію 19, по етапах: що зроблено, що лишилося і хто має переглянути чеки, перш ніж ми переведемо магазин.",
    unknown: "І перевір принтер на другій касі.", local: "Нічний звіт лиши як є.",
    rows: ["Надішли мені підсумки за листопад.", "Чи пішло повернення за замовлення 1184?", "Надрукуй етикетки ще раз, будь ласка."] },
} as const;

/* `queue=1`: two messages wait in Codex's own queue. */
const waitingQueue = (conversationId: string, lang: "en" | "uk") => NOTICE_WORDS[lang].rows.slice(0, 2).map((text, index): NativeQueueRecord => ({
  ...consumedQueueEntry(`queued-${index}`, false), conversationId, binding: { threadId: "thread-timeline", accountId: "account-a" },
  versions: [{ revision: 1, operationId: `queued-${index}`, text, images: [], contentDigest: `digest-${index}`, input: [{ type: "text", text, text_elements: [] }] }],
}));

async function keepUndelivered(conversationId: string, lang: "en" | "uk"): Promise<void> {
  const words = NOTICE_WORDS[lang], asked = params.get("notices");
  const keep = async (key: string, text: string, ending: "refused" | "unknown" | "local") => {
    const ref = await composerSubmissionPayloads.retain({ conversationId, key }, { text, images: [], files: [] });
    if (ending === "local") return;
    await composerSubmissionPayloads.seal(ref, { route: "runtime", body: { conversationId, text, idempotencyKey: key } });
    await composerSubmissionPayloads.beginAttempt(ref);
    composerSubmissionPayloads.consumeAttempt(ref);
    if (ending === "refused") await composerSubmissionPayloads.refuse(ref, { status: 503, reason: words.reason });
    else await composerSubmissionPayloads.observe(ref, { operationId: `op-${key}`, idempotencyKey: key, conversationId, revision: 1, status: "queued", at: "2026-12-22T09:20:00.000Z" });
  };
  if (asked) await keep("notice-refused", asked === "one" ? words.refused : words.long, "refused");
  if (asked === "three") {
    await keep("notice-unknown", words.unknown, "unknown");
    await keep("notice-local", words.local, "local");
  }
  if (asked === "six") for (const [index, text] of [words.unknown, words.local, ...words.rows].entries()) await keep(`notice-${index}`, text, index % 2 ? "refused" : "unknown");
}

/* Sent from the composer on screen: one it finds when it opens it asks about first. */
function sendStates(conversationId: string, lang: "en" | "uk"): void {
  NOTICE_WORDS[lang].rows.forEach((text, index) => {
    const id = `row-${index}`, at = Date.now() - (4 - index) * 1_000;
    enqueueOutbox(conversationId, { id, text, images: 0, at });
    updateOutbox(conversationId, id, index === 0 ? { state: "delivering", dispatchedAt: at, operationId: `op-${id}`,
      deliveryReceipt: { operationId: `op-${id}`, idempotencyKey: id, conversationId, kind: "send", status: "pending", revision: 1, text, at: new Date(at).toISOString() } as RuntimeReceipt }
      : index === 1 ? { state: "delivering", dispatchedAt: at, deliveryUncertain: true }
        : { state: "failed", error: "recipient replaced", settledAt: at });
  });
}

function mountTimeline(root: HTMLElement): void {
  const engine: Engine = params.get("engine") === "codex" ? "codex" : "claude";
  const lang = params.get("lang") === "uk" ? "uk" : "en";
  const scene = params.get("scene") ?? "work";
  const conversationId = "conversation_timeline";
  const gap = 4000;
  const pictures = [inventedFrame(390, 640, 210, "184.20"), inventedFrame(1280, 800, 150, "184.19")];
  /* Every message of the conversation went through Delegatus and has a sender,
     as an installation with members records it. */
  const steps = (scene === "kinds" ? kindSteps(lang, pictures[0]!) : scene === "people" ? peopleSteps(lang, pictures)
    : scene === "picture" ? pictureSteps(lang, pictures[0]!) : scene === "order" ? orderSteps(lang)
    : timelineSteps(lang, scene === "done" ? "done" : "work", pictures))
    .map((step, n) => "ask" in step ? { ...step, sent: deliveryDedupToken(`timeline-${n}`) } : step);
  /* The last step began a few seconds ago. */
  const start = Date.now() - steps.slice(0, -1).reduce((at, step) => stepEnd(step, at) + gap, 0) - 9_000;
  let lines = engineLines(engine, scene === "live" ? steps.slice(0, 7) : steps, start, gap, scene === "kinds" ? KIND_TOKENS : undefined);
  if (scene === "order") lines = lines.map((line) => {
    const record = JSON.parse(line) as { timestamp: string };
    return line.includes('"id":"late"') ? JSON.stringify({ ...record, timestamp: new Date(Date.parse(record.timestamp) - LATE).toISOString() }) : line;
  });
  let liveTurn: RuntimeLiveTurn | null = null;
  let running = !["done", "kinds", "people", "picture", "order"].includes(scene ?? "");
  let revision = 1;
  const listeners = new Set<() => void>();
  const store = emptyStore();
  const path = `/${engine}-timeline.jsonl`;
  const file = () => ({
    ...((engine === "claude" ? LIFE_CLAUDE_FILE : LIFE_CODEX_FILE) as unknown as Record<string, unknown>),
    path, name: path.slice(1), conversationId, title: lang === "uk" ? "Округлення в чеках" : "Rounding in the receipts",
    model: engine === "claude" ? "claude-opus-5-6" : "gpt-6.3-astra", cwd: "/workspace/demo", userAuthored: true,
    proc: "running", activity: running ? "live" : "idle", mtime: Date.now() / 1000,
    lastTurn: { startedAt: start, endedAt: running ? null : Date.now() - 5_000 }, pendingQuestion: null, waitingInput: null,
    /* `hold=1`: a message waits because the account it was to go from refused. */
    ...(params.has("hold") ? { switchHold: { targetAccountId: "default", reason: "target account requires authentication", since: "2026-12-22T09:00:00.000Z" } } : {}),
  }) as unknown as FileEntry;
  let state!: RuntimeBusState;
  let tail!: LogTailState;
  const announce = () => {
    revision += 1;
    store.sessions[conversationId] = {
      conversationId, sessionKey: { engine, sessionId: "session-timeline" }, hostKind: engine === "claude" ? "claude-broker" : "codex-app-server",
      host: "hosted", turn: running ? "running" : "idle", provenance: "structured", revision, attentionIds: [], recentReceipts: [], liveTurn,
      accountId: null, parentConversationId: null, flowId: null, workflowId: null, cwd: "viewer", artifactPath: path,
      capabilities: { steer: true, structuredAttention: true, imageInput: { supported: true }, runtimeSettings: { perTurnEffort: true, perTurnModel: false } },
      activeTurnId: running ? "turn-1" : null,
    } as unknown as RuntimeSession;
    state = { store: { ...store, sessions: { ...store.sessions } }, connection: "live", resyncedAt: null, lastEventAt: null, enabled: true, structuredHostsEnabled: true };
    tail = {
      lines, linesStart: 0, size: lines.length, loading: false, error: null, tickTime: null, paused: false,
      setPaused() {}, clear() {}, hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
    };
    for (const listener of listeners) listener();
  };
  announce();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  setRuntimeBusForTests({
    getState: () => state, subscribe, subscribeFilesRevision: () => () => undefined,
    start: () => undefined, stop: () => undefined, refresh: async () => true,
  });
  setLogFeedDependenciesForTests({ useLogTail: () => useSyncExternalStore(subscribe, () => tail, () => tail) });
  if (params.has("memory")) {
    Object.defineProperty(window, "indexedDB", { value: undefined, writable: true, configurable: true });
    installComposerStorageForTests();
  }
  installFakeComposerHost();
  installDeliveredMessages(conversationId, steps, lang);
  if (params.get("agent") !== "starting") publishConversationAvailability(new Set([REVIEWER]), new Map([["native-1", REVIEWER]]));
  /* `owed=1`: a message nobody could confirm. `refuse=1`: the server refuses the next send. */
  if (params.has("owed")) {
    fakeHost.receipts = [{
      operationId: "timeline-owed", idempotencyKey: "timeline-owed-key", conversationId, kind: "send", status: "failed", revision: 3,
      text: UNCONFIRMED_COPY[lang].owed[0], at: new Date(Date.now() - 40_000).toISOString(),
      reason: "delivery was started by an earlier executor; whether it reached the recipient is unverified", resend: "verify-first",
    } as RuntimeReceipt];
  }
  /* `failed=1`: a message the server refused, which the composer counts and lists. */
  const words = NOTICE_WORDS[lang];
  if (params.has("failed")) fakeHost.receipts = [...fakeHost.receipts, {
    operationId: "timeline-failed", idempotencyKey: "timeline-failed-key", conversationId, kind: "send", status: "failed", revision: 2,
    text: words.failed, at: new Date(Date.now() - 30_000).toISOString(), reason: words.reason, resend: "safe",
  } as RuntimeReceipt];
  if (params.has("refuse")) fakeHost.scenario = "safe-failure";
  if (params.has("queue")) {
    const answer = window.fetch, entries = waitingQueue(conversationId, lang);
    window.fetch = (async (input, init) => String(input).startsWith("/api/runtime/queue")
      ? Response.json({ entries, native: { threadId: "thread-timeline", stale: false, items: [] } }) : answer(input, init)) as typeof fetch;
  }
  /* `slow=1`: a message with a picture is still unanswered after a reload, and the server's reads before the next send wait. */
  if (params.has("slow")) {
    writePendingDeliveries(conversationId, [{ key: "timeline-earlier", text: words.refused, images: [], payloadComplete: false }]);
    const answer = window.fetch;
    window.fetch = (async (input, init) => String(input).startsWith("/api/orchestrator/seat?") ? new Promise<Response>(() => {}) : answer(input, init)) as typeof fetch;
  }
  /* `dictate=1` answers a recording with words, `dictate=fail` with nothing. */
  if (params.has("dictate")) {
    const answer = window.fetch;
    window.fetch = (async (input, init) => {
      const { pathname } = new URL(String(input instanceof Request ? input.url : input), location.href);
      if (pathname !== "/api/transcribe") return answer(input, init);
      return params.get("dictate") === "fail" ? Response.json({ error: "unavailable" }, { status: 503 }) : Response.json({ text: DICTATION_RECOVERED[lang] });
    }) as typeof fetch;
  }
  /* `voice=1`: the voice companion is on; a call it starts talks. */
  if (params.has("voice")) {
    const answer = window.fetch;
    window.fetch = (async (input, init) => String(input).includes("/api/voice-companion/settings")
      ? Response.json({ enabled: true, backend: "api", monthlyCapUsd: 20, keySource: "file", keyEnvironment: "OPENAI_API_KEY", month: "2026-12", usageUsd: 0.4, reservedUsd: 0, incomplete: false, uncertainSession: false })
      : answer(input, init)) as typeof fetch;
    setVoiceCompanionAdapterForTests(() => createSimulatedCompanion({
      clock: realClock(), script: scenarioScript("long", lang),
      recipient: { project: "demo", conversationId, seatEpoch: 1, engine },
    }));
  }
  const add = (more: readonly string[]) => { if (more.length) lines = [...lines, ...more]; };
  const report = (host: { item: unknown; phase: "started" | "completed" } | null, at: number) => {
    if (host) liveTurn = projectRuntimeLiveTurnItem(liveTurn, "turn-1", host.item, host.phase, new Date(at).toISOString());
  };
  const controls: TimelineControls = {
    play: async (every) => {
      const from = start + 200_000;
      const events = recordedTurn(engine, lang, params.get("thoughts") === "1");
      const wait = () => new Promise((resolve) => setTimeout(resolve, every));
      for (const event of events) {
        const record = engineRecord(engine, event.step, from + event.at, 100 + event.n);
        if (event.part !== "end") {
          /* The host tells of a step before its record is on disk. */
          report(record.live.start ?? record.live.end, from + event.at);
          announce();
          await wait();
          add(record.start);
        } else {
          report(record.live.end, from + event.at);
          announce();
          await wait();
          /* The end's record carries its own time, not the one of its start. */
          add(record.end.map((line) => { const value = JSON.parse(line); value.timestamp = new Date(from + event.at).toISOString(); return JSON.stringify(value); }));
        }
        announce();
        await wait();
      }
      return events.length;
    },
    arrive: (kind) => {
      if (kind === "end") { running = false; fakeHost.turn = "idle"; announceHost(); }
      else add(engineLines(engine, [{ say: timelineStepsLast(lang) }], Date.now(), gap));
      announce();
      render();
    },
  };
  (window as unknown as { timeline: TimelineControls }).timeline = controls;
  fakeHost.engine = engine;
  fakeHost.turn = running ? "running" : "idle";
  const surface = params.get("surface") === "orchestrator" ? "orchestrator" : "pane";
  const reactRoot = createRoot(root);
  const render = () => reactRoot.render(<>
    <FinishedAgentView file={file()} surface={surface} width={params.has("column") ? "max-w-[420px]" : ""} />
    {params.has("voice") ? <VoiceCompanionHost project="demo" mobile={window.innerWidth < 768} /> : null}
  </>);
  if (params.has("notices") || params.has("states")) void keepUndelivered(conversationId, lang).then(() => {
    render();
    if (params.has("states")) window.setTimeout(() => sendStates(conversationId, lang), 50);
  });
  else render();
}
const timelineStepsLast = (lang: "en" | "uk") => { const last = timelineSteps(lang, "done", []).at(-1)!; return "say" in last ? last.say : ""; };

/* The finished agent as each surface composes it. The desktop pane is the
   `BranchPane`, the desktop seat the `OrchestratorConversation` in its dock.
   On the phone both are what `MobileFocusView` mounts: the shell's bar with
   `ChatBarTitle` over a `BranchPane` with its chrome in the menu, the seat
   with its own placeholder. */
function FinishedAgentView({ file, surface, width = "max-w-[720px]" }: { file: FileEntry; surface: "pane" | "orchestrator"; width?: string }) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const taken = useKeyboardInset();
  const seat = surface === "orchestrator";
  if (phone) {
    return (
      <div style={taken > 0 ? { paddingBottom: taken } : undefined} data-evidence-case="finished-agent" data-testid="mobile-chat-shell" className="relative flex h-dvh min-h-0 min-w-0 max-w-[100dvw] flex-col overflow-hidden overflow-x-clip bg-canvas text-primary">
        <MobileShell
          screen="chat"
          screenId={file.conversationId ?? file.path}
          title={<ChatBarTitle file={file} offline={false} stage={null} bump={null} seat={seat} />}
          back
          renderSheet={(name, close) => name === "menu" ? (
            <MobileConversationMenu file={file} stage={null} crowned={false} hostTaskCount={0} projectName="delegatus"
              onRename={noop} onOpenHost={noop} onClose={close} />
          ) : null}
        >
          <div data-testid="mobile-focused-pane" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <ConversationRoleScope value={conversationFrameRole({ seat, stage: null, file })}>
              <BranchPane
                file={file}
                tasks={[]}
                isRoot
                showFavorite
                chromeInMenu
                {...(seat ? { composerPlaceholder: t("composer.placeholderOrchestrator", { project: "delegatus" }) } : {})}
                onClose={noop}
              />
            </ConversationRoleScope>
          </div>
        </MobileShell>
      </div>
    );
  }
  return (
    <main data-evidence-case="finished-agent" className="flex h-dvh min-h-0 flex-col bg-canvas p-3 text-primary">
      <div className={`mx-auto flex min-h-0 w-full flex-1 ${width}`}>
        {seat ? (
          <div data-link-path={file.path} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[10px] border border-border bg-card">
            <OrchestratorConversation file={file} projectName="delegatus" />
          </div>
        ) : (
          /* As the board's reader opens it. */
          <ConversationRoleScope value={conversationFrameRole({ stage: null, file })}>
            <BranchPane file={file} tasks={[]} isRoot onClose={noop} onToggleExpand={noop} />
          </ConversationRoleScope>
        )}
      </div>
    </main>
  );
}

function mountAttentionAnswer(root: HTMLElement): void {
  const uk = params.get("lang") === "uk";
  const kind = params.get("kind") === "question" ? "question" : "permission";
  const conversationId = "conversation_attention";
  const permission: RuntimeAttention = {
    id: "attention_permission", conversationId, kind: "permission", state: "open", unowned: false, createdAt: "2026-10-16T10:00:00.000Z",
    request: { title: uk ? "Запустити команду в корені репозиторію" : "Run a command in the repository root", tool: "Bash", command: "bun test src/components/runtime/ConversationAttention.dom.test.tsx", protocol: { engine: "claude", method: "can_use_tool" } },
  };
  const question: RuntimeAttention = {
    id: "attention_question", conversationId, kind: "question", state: "open", unowned: false, createdAt: "2026-10-16T10:00:00.000Z",
    request: {
      question: {
        header: uk ? "Гілка" : "Branch",
        "prompt": uk ? "Яку назву гілки лишити для цього лейна?" : "Which branch name should this lane keep?",
        options: [
          { label: uk ? "Лишити поточну назву й перебазувати на main перед злиттям" : "Keep the current branch name and rebase onto main before the merge", description: uk ? "Історія лишається, конфлікти розв'язуються до злиття." : "History stays, conflicts are resolved before the merge." },
          { label: uk ? "Перейменувати за номером задачі" : "Rename it after the task number", recommended: true },
        ],
      },
      protocol: { engine: "claude", method: "AskUserQuestion", input: {} },
    },
  };
  const attention = kind === "question" ? question : permission;
  const store = emptyStore();
  store.attentions[attention.id] = attention;
  store.sessions[conversationId] = {
    conversationId, sessionKey: { engine: "claude", sessionId: conversationId }, hostKind: "claude-broker", host: "hosted", turn: "running",
    provenance: "structured", revision: 1, attentionIds: [attention.id], recentReceipts: [], accountId: null, parentConversationId: null,
    flowId: null, workflowId: null, cwd: "/workspace/demo", artifactPath: null,
    capabilities: { steer: false, structuredAttention: true, imageInput: { supported: true } }, activeTurnId: "turn_attention",
  } as unknown as RuntimeSession;
  const state: RuntimeBusState = { store, connection: "live", resyncedAt: null, lastEventAt: null, enabled: true, structuredHostsEnabled: true };
  setRuntimeBusForTests({
    getState: () => state, subscribe: () => () => undefined, subscribeFilesRevision: () => () => undefined,
    start: () => undefined, stop: () => undefined, refresh: async () => true,
  });
  createRoot(root).render(
    <main data-evidence-case="attention-answer" className="mx-auto min-h-dvh max-w-3xl bg-canvas px-4 py-6 text-primary">
      <ConversationAttention file={{ path: "/attention.jsonl", conversationId } as unknown as FileEntry} />
    </main>,
  );
}

setLocale((params.get("lang") as Locale | null) ?? "en");
const root = document.getElementById("root");
const requested = (params.get("case") as ConversationWindowCase | null) ?? "receipt-delivered";
/* The lifecycle case mounts the production window itself — the feed, the
   composer and a fake host behind them — so it takes over the root rather than
   rendering one arranged frame. */
if (root && requested === "memory-cap") {
  const role = { roleId: "builder", engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null };
  const stage = { id: "build", kind: "run", next: null, prompt: "Implement the scoped memory cap.", effectiveRole: role };
  const unenforced = params.get("mode") === "unenforced";
  const attempt = { n: 1, state: "passed", verdict: null, effectiveRole: role, memoryCap: {
    limitBytes: unenforced ? null : 8 * 2 ** 30, requestedBytes: unenforced ? null : 12 * 2 ** 30,
    source: "stage", clamped: !unenforced, enforced: !unenforced,
  } };
  const pipeline = { id: "memory-demo", task: "Scoped agent memory", project: "demo", state: "completed", stages: [stage],
    runs: [{ stageId: "build", attempts: [attempt] }], cursor: null } as unknown as Pipeline;
  const slot = { key: "memory-demo", pipeline, stage, attempt, index: 0, total: 1, presentation: "completed" } as unknown as StageSlot;
  const summary = summarizePipeline(pipeline);
  const ports: PipelinePorts = {
    read: async () => ({ pipeline, stageDigests: {}, revision: "fixture" }),
    patch: async () => ({ ok: true, pipeline }), refresh: () => {},
  };
  const noop = () => {};
  const surface = params.get("surface") ?? "stages";
  createRoot(root).render(<main className="kb min-h-dvh w-full overflow-y-auto bg-canvas p-3 text-primary">
    {surface === "stages" ? <div data-memory-surface="stages" className="fixed inset-0"><StagesSheet
      title={pipeline.task} summary={summary}
      panes={[{ stage: pipeline.stages[0]!, attempts: pipeline.runs[0]!.attempts, shown: pipeline.runs[0]!.attempts[0]!, file: null, readerKey: null }]}
      flowsById={new Map()} selected="build" onSelect={noop} nowMs={ADMITTED_AT} windowReader={null} placement={new ReaderPlacement()}
      drafts={new StageDrafts(() => ADMITTED_AT)} ports={ports} onChooseAttempt={noop}
      onStageMenu={noop} onAnswer={noop} onOpenRecorded={noop} onLeaveWindow={noop} onClose={noop}
    /></div> : surface === "placeholder"
      ? <div data-memory-surface="placeholder" className="mx-auto h-[350px] max-w-2xl"><StagePlaceholderPane slot={slot} interactive={false} /></div>
      : <div data-memory-surface="screen" className="mx-auto max-w-2xl"><PipelineBlock summary={summary} density="screen" nowMs={ADMITTED_AT} /></div>}
  </main>);
}
else if (root && requested === "dictation-status") createRoot(root).render(<DictationStatusFixture />);
else if (root && requested === "member-accounts") mountMemberAccounts(root);
else if (root && requested === "project-setup") {
  /* The running setup started 42 s before this clock. */
  Date.now = () => Date.parse("2026-10-23T10:00:42Z");
  const role = { roleId: "builder", engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const state = params.get("state") ?? "switch";
  const setups = (state === "switch" ? ["failed", "passed"] : [state]).map((kind, index) => setupRecord(kind, index));
  /* A failed setup parks the stage before its agent starts; the passed retry
     of `switch` started one, recorded off the board. */
  const conversation = (index: number) => state === "switch" && index === 1;
  const attempts = setups.map((setup, index) => ({
    n: index + 1, state: setup.state === "failed" ? "needs_decision" : "spawning", effectiveRole: role,
    launchId: null, conversationId: conversation(index) ? "conversation_setup_retry" : null, sessionId: null,
    agentPath: conversation(index) ? "/repo-lane/.agent/build-2.jsonl" : null, paneId: null, flowId: null,
    startedAt: setup.startedAt, completedAt: null, input: null, activatedBy: null, output: null,
    verdict: null, error: null, setup,
  })) as PipelineStageAttempt[];
  const pipeline = { id: "setup-lane", task: "Prepare the project checkout", project: "atlas", repoDir: "/repo",
    worktreeDir: "/repo-lane", branch: "pipeline/setup", baseBranch: "main", baseRef: "a".repeat(40), lastPassedCommit: "a".repeat(40),
    stages: [{ id: "build", kind: "run", role: { roleId: "builder" }, effectiveRole: role, prompt: "Build the project", next: null }],
    runs: [{ stageId: "build", attempts }], cursor: { stageId: "build", state: "spawning", input: null, activatedBy: null },
    state: "running", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null,
    createdAt: "2026-10-23T10:00:00.000Z", closedAt: null } as Pipeline;
  const host = params.get("host");
  createRoot(root).render(<main data-setup-fixture data-setup-host={host} data-setup-state={state} className="h-full min-h-0 min-w-0 bg-canvas text-primary">
    {host === "mobile" ? <MobilePipelineScreen pipeline={pipeline} files={[]} now={Date.now() / 1000} onOpenConversation={() => {}} />
      : <div className="kb fixed inset-0"><SetupStagesSheet pipeline={pipeline} /></div>}
  </main>);
}
else if (root && requested === "document-links") {
  setRuntimeUiEnabledForTests(false);
  const cwd = params.get("cwd")!;
  const evidenceReport = params.get("evidenceReport");
  const lines = [JSON.stringify({ type: "response_item", timestamp: "2026-10-20T10:00:00.000Z", payload: {
    type: "message", role: "assistant", content: [{ type: "output_text", text:
      evidenceReport ? `[${params.get("reportLabel")}](${evidenceReport})`
        : `[Source report](docs/report.md:102:7) · [Heading](docs/report.md#source-version) · [Invisible](\u200B${cwd}/docs/report.md:102) · [Missing](docs/missing.md) · [Changed](docs/changed.md) · [Denied](${params.get("denied")}) · [External](https://example.com/guide)` }],
  } })];
  setLogFeedDependenciesForTests({ useLogTail: () => ({
    lines, linesStart: 0, size: lines.length, loading: false, error: null, tickTime: null, paused: false,
    setPaused() {}, clear() {}, hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  }) });
  const file = { ...CODEX_FILE, cwd, projectRoot: params.get("parent")!, project: "selected-later-project", conversationId: "conversation_document_source" };
  function DocumentLinksFixture() {
    const mobile = useIsMobile();
    return <main className="flex h-dvh min-h-0 flex-col bg-canvas text-primary">
      <LogFeed file={file} showSvc={false} lineFilter="" onStatus={() => undefined} paused follow={false} setFollow={() => undefined} />
      <ArtifactPreviewHost mobile={mobile} />
    </main>;
  }
  createRoot(root).render(<DocumentLinksFixture />);
}
else if (root && requested === "seat-inbox") createRoot(root).render(<InboxFixture />);
else if (root && requested === "attention-answer") mountAttentionAnswer(root);
else if (root && requested === "finished-agent") mountFinishedAgent(root);
else if (root && requested === "timeline") mountTimeline(root);
else if (root && requested === "parallel-failure") createRoot(root).render(<ParallelFailureFixture />);
else if (root && requested === "retired-orchestrator") mountRetiredOrchestrator(root);
else if (root && requested === "lifecycle") mountLifecycle(root);
else if (root && requested === "payload-notice") mountPayloadNotice(root);
else if (root && (requested === "long-history" || requested === "codex-history")) mountLongHistory(root);
else if (root && requested === "own-message-steps") mountOwnMessageSteps(root);
else if (root && requested === "restart-delivery") {
  const state = params.get("state");
  const redirect = state === "redirected" || state === "unverified";
  const restored = redirect || state === "restored" || state === "transcribed";
  const compacted = state === "compacted" || restored;
  const waiting = state === "waiting" || state === "orphan";
  const delivered = state === "delivered";
  const key = "restart-message";
  const operationId = lifeOperationId(key);
  const uk = params.get("lang") === "uk";
  const text = uk ? "Перевір, чи всі зміни потрапили до звіту." : "Check that the report includes all the changes.";
  const at = Date.parse("2026-12-25T08:19:55Z");
  const line = (seconds: number, message: string, type = "agent_message") => JSON.stringify({
    type: "event_msg", timestamp: new Date(at + seconds * 1000).toISOString(), payload: { type, message },
  });
  mountLifecycle(root);
  fakeHost.host = waiting ? "registering" : "hosted";
  fakeHost.lines = [line(-120, uk ? "Звіт за тиждень готовий." : "The weekly report is ready.")];
  if (!sessionStorage.getItem("restart-seeded")) {
    sessionStorage.setItem("restart-seeded", "1");
    if (!restored) enqueueOutbox(LIFE_CARD, { id: key, text, at, images: 0 });
    const status = compacted ? "uncertain" : waiting ? "queued" : delivered ? "delivered" : state === "unclaimed" ? "failed" : "rejected";
    const receipt = lifecycleReceipt(key, status, { admittedAt: new Date(at).toISOString(), at: new Date(at + 4000).toISOString(),
      ...(state === "unclaimed" ? { resend: "safe" } : {}) });
    if (restored) sessionStorage.setItem("llvRecoveryReceipts:" + LIFE_CARD, JSON.stringify([{ ...receipt, text }]));
    else updateOutbox(LIFE_CARD, key, { operationId, deliveryReceipt: receipt, deliveryUncertain: compacted || undefined, state: waiting || compacted ? "delivering" : delivered ? "delivered" : "failed" });
  }
  if (compacted) {
    fakeHost.lines.push(line(10, uk ? "Додаю до звіту останню зміну." : "Adding the last change to the report."),
      ...(state === "restored" || redirect ? [] : [line(22, structuredUserText(key, text), "user_message")]),
      line(60, uk ? "Перевірив. У звіті є всі шість змін." : "I checked. All six changes are in the report."),
      line(86400, uk ? "Оновив підсумок за сьогодні." : "I updated today's summary."));
    fakeHost.receipts = [lifecycleReceipt("no-proof", "uncertain", { admittedAt: new Date(at + 35_000).toISOString(),
      at: new Date(at + 86400_000).toISOString(), text: uk ? "Додай посилання на звіт." : "Add a link to the report." })];
  }
  if (delivered) fakeHost.lines.push(line(0, structuredUserText(key, text), "user_message"),
    line(140, uk ? "Перевірив. У звіті є всі шість змін." : "I checked. All six changes are in the report."));
  if (state === "later") fakeHost.lines.push(line(150, uk ? "Де лежить звіт?" : "Where is the report?", "user_message"),
    line(155, uk ? "У папці проєкту, у розділі «Звіти»." : "In the Reports section of the project folder."));
  const transport = window.fetch;
  window.fetch = (async (input, init) => {
    const url = new URL(String(input), location.origin);
    if (compacted && url.pathname.startsWith("/api/runtime/operations/")) {
      if (url.pathname !== "/api/runtime/operations/" + operationId) return new Response(null, { status: 404 });
      return Response.json({ receipt: lifecycleReceipt(key, "delivered", {
        admittedAt: new Date(at).toISOString(), at: new Date(at + 22_000).toISOString(), text: undefined,
        ...(redirect ? { redirectedTo: { operationId: "next", conversationId: "conversation_next" } } : {}),
      }) });
    }
    if (state === "unclaimed" && url.pathname === "/api/runtime/send" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (body.idempotencyKey !== key && body.text === text) root.dataset.retried = String(Number(root.dataset.retried ?? 0) + 1);
      return Response.json({ error: "fixture" }, { status: 409 });
    }
    if (state !== "unclaimed" && url.pathname === "/api/runtime/operations/" + operationId && init?.method === "POST") {
      root.dataset.retried = String(Number(root.dataset.retried ?? 0) + 1);
      return Response.json({ error: "fixture" }, { status: 409 });
    }
    if (url.pathname !== "/api/runtime/delivery-progress") return transport(input, init);
    const delivery = state === "unverified" ? { state: "unknown" }
      : compacted ? { state: "confirmed", proof: "delivery-progress", ...(redirect ? { redirected: true } : {}) }
      : waiting ? { state: "accepted", wait: state === "orphan" ? "awaiting-orchestrator" : "recovering-host" }
      : delivered ? { state: "confirmed", proof: "codex-rollout" } : { state: "lost", proof: state === "unclaimed" ? "reservation-fence" : "rejected" };
    return Response.json({ operatorMessages: url.searchParams.getAll("submissionId").map((submissionId, i) => ({
      conversationId: LIFE_CARD, submissionId, operationId: url.searchParams.getAll("operationId")[i], ...(compacted && submissionId !== key ? { state: "unknown" } : delivery),
    })) });
  }) as typeof fetch;
}
else if (root && requested === "operator-delivery") {
  const conversationId = "conversation_evidence";
  const records: import("@/lib/runtime/operatorMessageState").OperatorMessageState[] = [
    { state: "accepted", wait: "awaiting-turn" }, { state: "confirmed", proof: "claude-input" },
    { state: "unknown" }, { state: "lost", proof: "journal-fence" },
  ];
  const transport = window.fetch;
  window.fetch = (async (input, init) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname !== "/api/runtime/delivery-progress") return transport(input, init);
    const keys = url.searchParams.getAll("submissionId");
    if (keys.length === 1 && keys[0] === "item-2") records[2] = { state: "confirmed", proof: "codex-rollout", redirected: true };
    root.dataset.method = init?.method ?? "GET";
    return Response.json({ operatorMessages: keys.map((submissionId, i) => ({ conversationId, submissionId,
      operationId: url.searchParams.getAll("operationId")[i],
      ...records[Number(submissionId.slice(5))] })) });
  }) as typeof fetch;
  const texts = params.get("lang") === "uk"
    ? ["Перевір чергу", "Покажи звіт", "Перевір, будь ласка, чому зникла кнопка зупинки. Додаю скриншот із телефона.", "Перевір збірку", "Дякую"]
    : ["Check the queue", "Show the report", "Please check why the stop button disappeared. I attached a screenshot from my phone.", "Check the build", "Thanks"];
  const at = Date.parse("2026-12-10T12:00:00Z");
  setTeamViewForTests({ mode: "team", me: { id: "member-a", name: params.get("lang") === "uk" ? "Олександра-Вікторія Вигадана-Довгопрізвищенко" : "Alexandria-Victoria Longsurname-Inventedbury", color: "teal", role: "owner", status: "active", telegram: null }, members: [], methods: {} } as never);
  createRoot(root).render(<main className="min-h-dvh bg-canvas text-primary"><TimelineBox>
    {texts.map((text, index) => {
      const id = "item-" + index;
      return <OperatorMessageRow key={id} conversationId={conversationId} submissionId={id}
        entry={index === 1 ? null : { id, text, at, images: index === 2 ? 1 : 0, ...(index === 4 ? {} : { operationId: id }), state: index === 3 ? "failed" : index === 4 ? "delivering" : "delivered",
          deliveryReceipt: index === 3 ? { conversationId, operationId: id, idempotencyKey: id, kind: "send", status: "failed",
            revision: 2, at: "2026-12-10T12:00:00Z", resend: "safe" } : undefined }}
        at={index === 1 ? at : undefined}
        canonical={index === 1 ? { text, at } : null} actions={{ onCancel() {}, onRetry() {}, onRetryOperation() {},
          async onInterruptQueue() {
            root.dataset.interrupted = id;
            records[0] = { state: "confirmed", proof: "claude-input" };
          },
        }} />;
    })}
  </TimelineBox></main>);
}
else if (root && requested === "unconfirmed-delivery") {
  installWaitingRead();
  createRoot(root).render(<UnconfirmedDeliveryFixture />);
}
else if (root && requested === "delivery-stalled") {
  const startedAt = Date.now();
  installStalledProgress(startedAt);
  createRoot(root).render(<DeliveryStalledFixture startedAt={startedAt} />);
} else if (root) {
  if (requested === "image-viewers") installCaptureBytes();
  createRoot(root).render(<Fixture id={requested} />);
}


/** One setup record per evidence state, as the engine writes it. */
function setupRecord(kind: string, index: number): NonNullable<PipelineStageAttempt["setup"]> {
  const startedAt = new Date(Date.parse("2026-10-23T10:00:00Z") + index * 60_000).toISOString();
  const after = (seconds: number) => new Date(Date.parse(startedAt) + seconds * 1000).toISOString();
  const base = { command: ["sh", "scripts/setup.sh"], cwd: "/repo-lane/web", hash: "a".repeat(64), startedAt };
  const install = [
    "> atlas-web@3.8.0 setup", "> node scripts/fetch-fixtures.mjs && pnpm install --frozen-lockfile",
    ...Array.from({ length: 34 }, (_, i) => `Progress: resolved ${(i + 1) * 37}, reused ${(i + 1) * 35}, downloaded ${i + 2}, added ${(i + 1) * 29}`),
    "Packages: +1258", "node_modules/esbuild: Running postinstall script, done in 412ms",
    "ERR_PNPM_FETCH_503  GET https://registry.example.test/@atlas%2Fui/-/ui-4.2.1.tgz: Service Unavailable - 503",
    "pnpm: exited with code 7",
  ].join("\n") + "\n";
  if (kind === "passed") return { ...base, state: "passed", completedAt: after(12), code: 0,
    stdout: "Fetching fixtures: 14 files, 2.3 MB\nInstalled 1258 packages in 9.4s\nWorkspace ready\n", stderr: "" };
  if (kind === "passed-empty") return { ...base, state: "passed", completedAt: after(1), code: 0, stdout: "", stderr: "" };
  if (kind === "failed") return { ...base, state: "failed", completedAt: after(38), code: 7, stdout: install,
    stderr: "Dependency unavailable: @atlas/ui@4.2.1 (registry answered 503)\n" };
  if (kind === "stopped") return { ...base, state: "failed", completedAt: after(180), code: null, stdout: "",
    stderr: "setup timed out after 180 seconds" };
  if (kind === "running") return { ...base, state: "running", completedAt: null, code: null, stdout: "", stderr: "" };
  /* long: cut at the 16,000-character cap as the engine stores it, with one
     unbroken 300-character line among the last lines kept. */
  const line = (i: number) => `[build ${String(i + 1).padStart(3, "0")}] compiled src/modules/feature-${i % 37}/index.ts in ${(i * 7) % 90 + 10}ms`;
  const lines: string[] = [];
  for (let i = 0; lines.join("\n").length < 15_600; i++) lines.push(line(i));
  lines.push("dist/assets/" + "chunk-a1b2c3d4e5f6".repeat(17).slice(0, 288));
  for (let i = lines.length, end = i + 8; i < end; i++) lines.push(line(i));
  return { ...base, state: "failed", completedAt: after(95), code: 1, stdout: lines.join("\n").slice(0, 16_000) + "…", stderr: "" };
}

/** The board's stage sheet over the setup lane; its attempt chooser switches
    the shown attempt as the board does. */
function SetupStagesSheet({ pipeline }: { pipeline: Pipeline }) {
  const attempts = pipeline.runs[0]!.attempts;
  const [shown, setShown] = useState(attempts.at(-1)!.n);
  const ports: PipelinePorts = {
    read: async () => ({ pipeline, stageDigests: {}, revision: "fixture" }),
    patch: async () => ({ ok: true, pipeline }), refresh: () => {},
  };
  const noop = () => {};
  return <StagesSheet
    title={pipeline.task} summary={summarizePipeline(pipeline)}
    panes={[{ stage: pipeline.stages[0]!, attempts, shown: attempts.find(attempt => attempt.n === shown)!, file: null, readerKey: null }]}
    flowsById={new Map()} selected="build" onSelect={noop} nowMs={ADMITTED_AT} windowReader={null} placement={new ReaderPlacement()}
    drafts={new StageDrafts(() => ADMITTED_AT)} ports={ports} onChooseAttempt={(_stage, n) => setShown(n)}
    onStageMenu={noop} onAnswer={noop} onOpenRecorded={noop} onLeaveWindow={noop} onClose={noop}
  />;
}

function InboxFixture() {
  const data = JSON.parse(params.get("batch")!) as { text: string; messages: Record<string, import("@/lib/runtime/messageOrigin").DeliveredMessageProvenance> };
  const parsed = createFeedSession({ engine: "claude", fmt: "claude", showSvc: true, lineFilter: "" }).feed([
    JSON.stringify({ type: "user", uuid: "inbox-render-uuid", promptSource: "sdk", timestamp: "2026-10-17T06:00:00Z", message: { role: "user", content: data.text } }),
  ], 0);
  const feed = splitInboxBatchFeed(parsed, id => data.messages[id]);
  const lookup = provenanceLookupFor({ messages: data.messages }, feed.items.map(e => e.item));
  return <main data-evidence-case="seat-inbox" className="mx-auto w-full max-w-3xl space-y-4 bg-canvas px-3 py-5 text-primary">
    <MessageProvenanceProvider value={lookup}>{feed.items.map(e => <div key={e.key} data-inbox-member><TimelineItem item={e.item} /></div>)}</MessageProvenanceProvider>
  </main>;
}


/* The new agent's composer as a member of a workspace sees it (workspaces W1), and as the owner does. The
   production `DraftAgentPane` over the production stylesheet; only the server's answers are stubbed:
   `?who=member|owner`, `?pool=both|claude|none|signedout|long`, `?refused=1` (the launch answers that the
   project's account list does not allow it). Accounts are "Account A".. with no real name in them. */
function mountMemberAccounts(root: HTMLElement) {
  const who = params.get("who") === "owner" ? "owner" : "member";
  const pool = params.get("pool") ?? "both";
  const refused = params.get("refused") === "1";
  const soon = Math.floor(Date.now() / 1000);
  const limits = (week: number) => ({ state: "fresh", session: { usedPercent: 12, resetsAt: soon + 3_600 }, weekly: { usedPercent: week, resetsAt: soon + 86_400 }, tiers: [], checkedAt: new Date().toISOString() });
  const row = (id: string, label: string, week = 31, signedIn = true) => ({ id, label, signedIn,
    limits: signedIn ? limits(week) : { state: "unavailable", session: null, weekly: null, tiers: [], checkedAt: null } });
  const LONG = "Account F, the shared research subscription of the whole group";
  const claudeRows = pool === "signedout" ? [row("acct-c", "Account C", 0, false)]
    : pool === "long" ? [row("acct-a", "Account A", 31), row("acct-f", LONG, 64)]
      : [row("acct-a", "Account A", 31), row("acct-c", "Account C", 0, false)];
  const codexRows = [row("acct-d", "Account D", 8)];
  const engines = pool === "none" ? { claude: { pool: "none", available: true }, codex: { pool: "none", available: true } }
    : pool === "claude" ? { claude: { pool: "set", accounts: claudeRows }, codex: { pool: "none", available: false } }
      : { claude: { pool: "set", accounts: claudeRows }, codex: { pool: "set", accounts: codexRows } };
  /* The owner's full list, with Account B outside any pool. */
  const full = (engine: "claude" | "codex") => ({ active: engine === "claude" ? "acct-a" : "acct-d", accounts: (engine === "claude"
    ? [["acct-a", "Account A", 31], ["acct-b", "Account B", 87], ["acct-c", "Account C", 0]] : [["acct-d", "Account D", 8]] as const).map(([id, label, week]) => ({
    id, label, authPresent: id !== "acct-c", auth: { state: id === "acct-c" ? "signed_out" : "authenticated" }, limits: limits(Number(week)) })) });
  const capability = { supported: true, reason: null, formats: ["image/png"], maxImages: 2, maxRawBytesPerImage: 3, maxEncodedBytesPerRequest: 8 };
  const posts: unknown[] = [];
  Object.assign(window, { memberAccounts: { posts: () => structuredClone(posts), requests: () => requests.slice() } });
  const requests: string[] = [];
  setTeamViewForTests({ mode: "team", me: { id: "m_fixture", name: "Person", color: "teal", initials: "P", role: who === "owner" ? "owner" : "member", status: "active", telegram: null }, members: [], methods: {} } as never);
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/accounts") {
      return who === "owner" ? Response.json({ claude: full("claude"), codex: full("codex"), copilot: { active: "", accounts: [] } }) : Response.json({ error: "owner only" }, { status: 403 });
    }
    if (url.pathname === "/api/team/project-accounts") return Response.json({ project: "atlas", engines });
    if (url.pathname === "/api/spawn" && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return refused
        ? Response.json({ error: "claude account acct-a is not allowed", code: "project_account_refused", reason: pool === "none" ? "no_account_list" : "outside_account_list" }, { status: 409 })
        : Response.json({ ok: true, state: "starting", launched: false, path: null, launchId: "launch-1", conversationId: "conversation-1", initialMessage: "pending" }, { status: 202 });
    }
    if (url.pathname === "/api/spawn") return Response.json({ dirs: ["/repo"], cwd: "/repo", cwdExists: true, spawnTransport: "structured", imageInput: { claude: capability, codex: capability } });
    if (url.pathname === "/api/roles") return Response.json({}, { status: 404 });
    return Response.json({});
  }) as typeof window.fetch;
  setDraftCwd("member-accounts", "/repo");
  const noop = () => {};
  createRoot(root).render(
    <main data-evidence-case="member-accounts" data-who={who} data-pool={pool} className="kb h-dvh bg-canvas p-3 text-primary max-sm:p-0">
      <div className="agent-drafts mx-auto h-full w-full max-w-[720px]"><div className="agent-draft h-full" data-kanban-draft="member-accounts">
        <DraftAgentPane draftId="member-accounts" project="atlas" files={[]} onClose={noop} onSpawned={noop} />
      </div></div>
    </main>,
  );
}

/** Existing composer error surface after dictation lost words, in each outcome, and the recording
    that keeps running while its connection is re-established or after it went offline. `stored`
    and `retried` drive the real hook over this browser's IndexedDB: a recording whose final
    transcription failed is seeded through the real store, as a reload finds it, and `retried`
    answers the retry from the batch route. */
const DICTATION_SCOPE = "dictation-evidence";
const DICTATION_DRAFT = "Confirmed opening words remain in the draft.";
const DICTATION_SHOWN = { en: "and these words were on screen when the connection dropped", uk: "а ці слова були на екрані, коли зʼєднання обірвалось" } as const;
const DICTATION_RECOVERED = { en: "and these words came back from the saved audio.", uk: "а ці слова повернулись зі збереженого аудіо." } as const;
function DictationStatusFixture() {
  const issue = params.get("issue");
  const lang = params.get("lang") === "uk" ? "uk" : "en";
  const seeded = issue === "stored" || issue === "retried" || issue === "batch" || issue === "silent" || issue === "read";
  const [ready, setReady] = useState(!seeded);
  useEffect(() => {
    if (!seeded) return;
    const realFetch = window.fetch.bind(window);
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input instanceof Request ? input.url : input), location.href).pathname === "/api/transcribe") {
        if (issue === "silent") return Response.json({ text: "" });
        if (issue === "batch") return Response.json({ error: "transcription backend: HTTP 500" }, { status: 502 });
        return Response.json({ text: DICTATION_RECOVERED[lang] });
      }
      return realFetch(input, init);
    }) as typeof window.fetch;
    void (async () => {
      const store = dictationAudioStore()!;
      if (issue === "read") store.load = async () => { throw new Error("read aborted"); };
      await store.remove("dictation-evidence-recording");
      await store.begin({ id: "dictation-evidence-recording", scope: DICTATION_SCOPE, sampleRate: 16_000, language: lang, startedAt: Date.now() });
      store.append("dictation-evidence-recording", new Int16Array(16_000 * 14).fill(900), 0);
      await store.fail("dictation-evidence-recording", DICTATION_SHOWN[lang], "failed", DICTATION_DRAFT.length + 1);
      setReady(true);
    })();
  }, [seeded, lang, issue]);
  return ready ? <DictationStatusComposer issue={issue} lang={lang} /> : null;
}
function DictationStatusComposer({ issue, lang }: { issue: string | null; lang: "en" | "uk" }) {
  const { t } = useLocale();
  const seeded = issue === "stored" || issue === "retried" || issue === "batch" || issue === "silent" || issue === "read";
  const composer = useComposer({ initialText: () => seeded || issue === "unsaved" ? `${DICTATION_DRAFT} ${DICTATION_SHOWN[lang]}` : DICTATION_DRAFT, persistText() {}, submit() {},
    dictationScope: seeded ? DICTATION_SCOPE : undefined });
  const recording = issue === "recognizing" || issue === "reconnecting" || issue === "offline";
  const status = recording || seeded ? composer.status : { kind: "err" as const, text: issue === "buffer" ? t("dictation.bufferLimit")
    : [t("dictation.notRecognized", { seconds: 14 }), t("dictation.shownKept"), t("dictation.audioNotSaved")].join(" ") };
  const dictation = recording ? { ...composer.dictation, phase: "rec" as const, recognizing: issue === "recognizing", reconnecting: issue === "reconnecting", offline: issue === "offline", elapsed: 73, remaining: composer.dictation.maxSeconds - 73 } : composer.dictation;
  return <main data-evidence-case="dictation-status" className="kb flex h-dvh flex-col justify-end bg-canvas p-3 text-primary">
    <ComposerBar composer={{ ...composer, status, dictation, dictationRecording: recording || composer.dictationRecording }} placeholder={t("composer.placeholderSend")}
      textareaAriaLabel={t("composer.sendStructuredAria")} imageAriaLabel={t("composer.addAttachments")}
      leftSlot={null}
      sendLabelIdle={t("composer.sendToAgent")} sendLabelRecording={t("composer.sendToAgent")}
      sendWord={t("common.send")} />
  </main>;
}
