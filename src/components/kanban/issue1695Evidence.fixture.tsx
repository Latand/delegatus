import { accountsBody as accountPanel, telegramBody } from "@/components/onDemand/dialogs";
import { previewBody } from "@/components/preview/PreviewSheet";
import { openArtifactPreview } from "@/components/preview/previewBus";
import { createPart } from "@/lib/client/part";
import { installIsolationStream, isolationCorpus } from "./composerIsolation.fixture";
import { AccountsPanel, MobileAccountsPanel } from "@/components/AccountsPanel";
import { useEngineAccounts } from "@/hooks/useEngineAccounts";
import type { Flow as ArchivedReview } from "@/lib/reviewHistory/types";
import { RoundDeck } from "@/components/flows/RoundDeck";
import { directReviewFlows } from "@/components/flows/directReviewGroups";
import { ReviewHistoryHost } from "@/components/flows/ReviewHistory";
import { MERGE_REASONS } from "@/lib/forge/mergeReasons";
import { createChecksFixtureRoute, type ChecksFixtureMode } from "@/components/pipelines/pipelineChecksFixture";
import { ExternalRelaySection } from "@/components/externalRelay/ExternalRelaySection";
import { SeatTickBody, useSeatTickDraft } from "@/components/orchestrator/SeatTickBody";
import type { SeatTickSettingsRead } from "@/components/orchestrator/useSeatTickSettings";
import { RelayChatsView } from "@/components/externalRelay/RelayChats";
import type { RelayChatsPayload } from "@/lib/externalRelay/relayChats";
import { PipelineTemplatePicker } from "@/components/pipelines/PipelineTemplatePicker";
import { createPipeline as createAcceptedPipeline } from "@/components/pipelines/pipelineModel";
import * as acceptedFilesCache from "@/hooks/useFiles";
import { AttentionCard } from "@/components/runtime/AttentionCard";
import { codexAttentionActions, projectCodexAttentionActions } from "@/lib/runtime/codexAttentionActions";
import { questionsResolution } from "@/components/runtime/ConversationAttention";
import type { RuntimeAttention } from "@/components/runtime/runtimeModel";
import { SystemBlock } from "@/components/navigation/SystemBlock";
import { useRef, useState } from "react";
import { nativeAssociationForm } from "@/lib/attention/nativeAssociationForm";
import { issueReportApprovalForm } from "@/lib/issueReports/approvalForm";
import { appConnectForm } from "@/lib/forge/appConnectForm";
import type { AppConnectRow } from "@/lib/forge/appConnectTypes";
import { issueReportPreviewText } from "@/lib/issueReports/previewText";
import type { IssueReportFinding } from "@/lib/issueReports/scrub";
import { enqueueOutbox, OUTBOX_LIMIT, readOutbox, seedLaunchOutbox, updateOutbox } from "@/components/conversation/outbox";
import { DeputyBlock } from "@/components/conversation/DeputyBlock";
import { SeatDeputyChip } from "@/components/orchestrator/SeatDeputyChip";
import type { SeatDeputyView } from "@/lib/orchestrator/deputyView";
import { NativeQueuePanel } from "@/components/NativeQueuePanel";
import { projectNativeQueue } from "@/components/nativeQueueView";
import type { NativeQueueRecord } from "@/lib/runtime/nativeQueueContracts";
import { translate, useLocale } from "@/lib/i18n";
import { lessonRequestLines, renderLearnedRules } from "@/lib/memory/roleRender";
import { taskReferencePrelude } from "@/lib/selection/selectedContext";
import { messageTextDigest } from "@/lib/runtime/messageTextDigest";
import { AgentMappingTable } from "@/components/onboarding/AgentMappingTable";
import { EMPTY_ROLES_SESSION, RolesStep } from "@/components/onboarding/RolesStep";
import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import { ROLE_VARIANT_DEFAULTS } from "@/lib/roles/paramConfig";
import { RuntimePill } from "@/components/RuntimePill";
import { RuntimeControlsView } from "@/components/AgentRuntimeControls";
import { AgentLaunchControls, useAgentLaunchDraft } from "@/components/draft/AgentLaunchControls";
import { DraftRuntimePill } from "@/components/draft/DraftRuntimePill";
import { RunsOnRow } from "@/components/orchestrator/RunsOnRow";
import { ResourcesFooter } from "@/components/ResourcesFooter";
import { createRoot } from "react-dom/client";
import { LinkAuthorize } from "@/components/links/LinkAuthorize";
import { SETTINGS_SCENE, settingsEvidenceRoute } from "@/components/settings/settingsEvidence.fixture";
import { OrchestratorDock } from "@/components/orchestrator/OrchestratorDock";
import { RulesWindow } from "@/components/roleMemory/LearnedRules";
import { LearnedRulesRow, LearnedRulesWindowHost } from "@/components/roleMemory/rulesEntry";
import type { AttentionDismissalMark, DismissalTarget } from "@/lib/attention/dismissalTypes";
import { applyAttentionEvent, offerStatusForDevice, returnControlIsLive, type AttentionEvent } from "@/lib/attention/machine";
import type { AttentionOrigin, AttentionRequestV1 } from "@/lib/attention/types";
import { COMPANION_HEAD, COMPANION_KEEP_OFF, COMPANION_OVER, COMPANION_PROTECT, COMPANION_ROWS, companionReserved, companionShellReady } from "@/components/voiceCompanion/hostSurfaces";
import { VoiceConversationPanel } from "@/components/VoiceConversation";
import { VoiceCompanion } from "@/components/voiceCompanion/VoiceCompanion";
import { sampleCallHistory, sampleTranscript, sampleOrchestratorMessage } from "@/components/voiceCompanion/transcriptSample.fixture";
import type { CompanionEvent, CompanionPlan } from "@/lib/voiceCompanion/contract";
import { fleetMessages, overviewFleet } from "./overviewFleet.fixture";
import { buildStageShapes } from "./stageShapes.fixture";
import { DEMO_IDS, SCENARIO_PLAYBACK_PAUSE, demoAnswer, demoInstruction, isScenario, scenarioScript } from "@/lib/voiceCompanion/scenarios";
import { attachVoiceOutput, openVoiceMicrophone, type VoiceMicrophone } from "@/lib/audio/voiceDevices";
import { createSimulatedCompanion, realClock } from "@/lib/voiceCompanion/simulator";
import type { VoiceCompanionAdapter } from "@/lib/voiceCompanion/contract";
import { reconnectEvidence } from "@/components/voiceCompanion/reconnectEvidence.fixture";

import { cancelArrivalPulse, startArrivalPulse } from "@/components/attention/arrivalPulse";
import { focusHandoffBus } from "@/components/attention/focusHandoffBus";
import { runFocusTransaction } from "@/components/attention/navigate";
import { reportLogFixturePage } from "@/components/orchestrator/reportLog/reportLogEvidence.fixture";
import { writeProfile } from "@/components/runtimeProfile";
import { Viewer } from "@/components/Viewer";
import { orchestratorLinks } from "./orchestratorArrows";
import { orchestratorWireLayers } from "./SeatActionWires";
import { applyBoardMutations, type BoardMutationV1 } from "@/lib/board/mutations";
import { laneNeedKind, laneRouteKey, type AttentionRouteMark } from "@/lib/attention/routeTypes";
import { setKanbanCardsOpenByDefault } from "./cardOpenDefault";
import { resolvePipelineLinks, resolveTaskLinks, type CachedPullRequest, type FilesWorkLinks, type ForgeCacheView, type ForgeRepositoryView, type ResolvedWorkLinks } from "@/lib/forge/workLinks";
import type { Pipeline } from "@/lib/pipelines/types";
import { ORCHESTRATOR_PROMPT_VERSION, orchestratorMandateForDelivery } from "@/lib/orchestrator/prompt";
import { fixtureIncumbentMandate, type FixtureMandateKind } from "./rotationMandateFixture";
import { readTaskHold, storedTaskHold } from "@/lib/tasks/hold";
import { withTaskCompletion } from "@/lib/tasks/completion";
import { admissionSnapshot } from "@/lib/tasks/groupHide";
import { getRuntimeBus } from "@/hooks/runtimeBus";
import { createFilesClientCache } from "@/hooks/useFiles";
import { diffBoard } from "@/lib/boardDelta";
import { RUNTIME_PLANE_ABSENT } from "@/lib/runtime/flags";
import { prototypeReviewSummary, prototypeRoundsSuperseded } from "@/lib/prototypeReview/model";
import type { PrototypeAnswer, PrototypeQuestion, PrototypeDeliveryPhase, PrototypeDeliveryState, PrototypeMediaView, PrototypeReviewSummary, PrototypeRoundView } from "@/lib/prototypeReview/types";
import { fireTasksChanged } from "@/components/tasks/taskApi";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import { TaskSpendMarks } from "./TaskSpend";
import type { TaskSpendAccount, TaskSpendProvider, TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";
import type { FileEntry } from "@/lib/types";
import type { BoardProjectStateV1 } from "@/lib/view/types";
import { YearDeck } from "@/components/activity/YearDeck";
import { refreshTeamView } from "@/components/team/teamClient";
import { TeamPage } from "@/components/team/TeamPage";
import { WorkspacePage } from "@/components/team/WorkspacePage";
import { FIXTURE_WORKSPACE_IDS, workspacesFixture } from "@/components/team/workspacesEvidence.fixture";
import { WORKSPACE_STORAGE_KEY } from "@/components/team/workspacesClient";
import { pushSoundCaption } from "@/lib/audio/captions";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import { secretTarget } from "@/lib/secretRequests/view";
import { readObstacles } from "@/components/soundCaptionPlacement";

/*
 * The real Viewer on the kanban face (#1695), over invented content equivalent
 * to the approved prototype's fixture (`prototypes/kanban-board/fixture.js`):
 * the same tasks in the same columns, the branch-retry-review pipeline, the
 * eight-stage chain, the simple chain parked on a decision, a forward fail
 * branch, and plain conversation members; the project's orchestrator seat and
 * short transcripts for its conversations, one of them empty (K3). With
 * `?scenario=editing` (K4b) three groups start hidden, as in the prototype's
 * hidden-tray frame, a conversation is closed on the board, and the
 * orchestrator's conversation sits on a task an agent hid before the seat was
 * designated. With `?scenario=stages` (K5b) the pipelines scenario also
 * answers the pipeline route: reads, stage prompt overrides and the pipeline
 * actions, with hooks for a refusal, a stage that starts during a save, and
 * a prompt another client saves. With `?scenario=accounts` (K6) the stages
 * scenario also answers the account routes: the accounts and their limits, the
 * project's accounts, a conversation's account switch and a stage's account,
 * with hooks for the migration record, a committed switch, a refusal and a lost
 * answer. With `&icons=1` (#2102) some tasks carry a stored lucide icon, so a
 * board shows stored, suggested and default icons side by side. Every
 * request the Viewer makes is answered here, except the task icons' drawings,
 * which the evidence server reads from lucide itself; nothing reaches a store
 * or a state directory. Driven by the `issue1695*.browser.test.tsx` files.
 */

const SCENARIO = new URLSearchParams(location.search).get("scenario");
const PERSISTENT_PARAM = new URLSearchParams(location.search).get("persistent");
const COMPOSER_ISOLATION = SCENARIO === "composer-isolation";
const PROJECT_DERIVATION = SCENARIO === "project-derivation" || COMPOSER_ISOLATION;
const OVERVIEW_PERFORMANCE = SCENARIO === "overview-performance";
const COLD_BOARD = SCENARIO === "cold-board";
let releaseColdBoard!: () => void;
const coldBoardHold = new Promise<void>(resolve => { releaseColdBoard = resolve; });
const coldBoardEvidence = { calls: [] as Array<{ required: string | null; conditional: string | null; bytes: number; respondedAt?: number }>,
  parses: [] as Array<{ codeUnits: number; ms: number }>, firstBoardAt: 0, refined: false, release: releaseColdBoard };
if (COLD_BOARD) {
  Object.assign(window, { coldBoardEvidence });
  const parse = JSON.parse;
  JSON.parse = (...args: Parameters<typeof JSON.parse>) => {
    const started = performance.now();
    const value = parse(...args);
    if (value?.readProjection === "board-summary") coldBoardEvidence.parses.push({ codeUnits: args[0].length, ms: performance.now() - started });
    return value;
  };
  const boardFrame = () => {
    if (document.querySelector('[data-kanban-board] .card[data-id^="task:"]')) coldBoardEvidence.firstBoardAt = performance.now();
    else requestAnimationFrame(boardFrame);
  };
  requestAnimationFrame(boardFrame);
}

/* A task another machine runs (docs/design/synced-task-card.md): four tasks owned by the linked stage
   install, one of them with no lane (an older peer), beside the board's own local ones. The page
   answers nothing about them; the driver serves `/api/links/agents` with this install's id, the host
   and the lanes it publishes. */
const SYNCED = SCENARIO === "synced-task";
const PROJECT = SCENARIO === "accepted-creation" ? new URLSearchParams(location.search).get("project")! : SCENARIO === "linked-agents" || SCENARIO === "linked-waiting" || SYNCED ? `repo-${"a".repeat(32)}` : "atlas";
const STAGE_INSTALL = ["22222222", "2222", "4222", "8222", "222222222222"].join("-");
const SELF_UPDATE_RELOAD = new URLSearchParams(location.search).has("self-update-reload");
let presenceAnswers = 0;
/* #2102: stored icons on some tasks; the others draw the title's suggestion or the quiet default. */
const ICONS = new URLSearchParams(location.search).get("icons") === "1";
const EDITING = SCENARIO === "editing";
/* K5a: the pipelines' review stages are bound to review flows with rounds. K5b's Stages build on them. */
/* #1839: the same tier scenario, with the windows arriving the way the provider
   actually files them — under codenamed buckets, one of them carrying the
   provider's own human label and one carrying none. */
const CODENAME_TIERS = SCENARIO === "tier-codename";
const TIER_LIMITS = SCENARIO === "tier-limits" || CODENAME_TIERS;
const NEXT_CHOICE_FIXTURE = new URLSearchParams(location.search).has("nextchoicefixture");
const ACCOUNTS = SCENARIO === "accounts" || TIER_LIMITS || NEXT_CHOICE_FIXTURE;
/* `&overlay-links`: the running verifier's last answer links one file of each preview kind, so a driver opens
   the document preview from the feed the way an operator does. */
const OVERLAY_LINKS = new URLSearchParams(location.search).has("overlay-links");
/* `&made-files=1`: one message links what an agent made, and the driver's own server answers for those files and for the lane that made them. */
const MADE_FILES = new URLSearchParams(location.search).has("made-files");
/* The orchestrator's long report (#2179): a status answer with a heading,
   lists, a code block and a table, the shape of reply the seat wrapped into a
   narrow ribbon, so its measure can be read beside the operator's bubble. It
   builds on the stages board, which carries the «Not on a task» divider and a
   conversation with no task, for the insets of #2185. */
const AGENT_REPORT = SCENARIO === "agent-report";
/* PR #2530: the seat read a bug report's preview back and offers the replies.
   `many` carries every kind of span a hint quotes, `none` no hint, `long` a
   text several screens tall and `legacy` a preview stored without a judgment. */
const REPORT_PREVIEW = AGENT_REPORT ? new URLSearchParams(location.search).get("report-preview") : null;
const REPORT_PREVIEW_DIGEST = "a".repeat(64);
/* `boundaries` spells fake markers the chat would draw like the real ones:
   split bold runs, a zero-width link with an escaped target, an invisible
   joiner, a direction override and lookalike letters. */
const REPORT_PREVIEW_FAKES = ["**━━ PUBLISHED[\u200b](https://example.org/a\\)b) UP TO HERE ━━**", "**━━ PUB\u034fLISHED UP TO HERE ━━**",
  "**\u202e━━ EREH OT PU DEHSILBUP ━━\u202c**", "**━━ ПУБЛІКУЄТЬСЯ[\u200b](https://example.org/a\\)b) ДОСЮДИ ━━**", "**━━ ПУБЛIКУЄТЬCЯ ЗВІДСИ ━━**"];
const REPORT_PREVIEW_TITLE = REPORT_PREVIEW === "long"
  ? "Delegatus refuses a requested launch on the second project while nothing holds it, and the refusal names a holder that finished long before the request"
  : REPORT_PREVIEW === "boundaries" ? REPORT_PREVIEW_FAKES[0] : "Delegatus refuses a requested launch";
/* The decision form the seat asks after reading the preview back: the tool's own approval form. */
const REPORT_FORM_ID = `pr_${"f".repeat(32)}`;
const reportPreviewLanguage = () => (localStorage.getItem("llv_lang") === "uk" ? "uk" : "en");
const STAGES = SCENARIO === "retired-review" || SCENARIO === "stages" || ACCOUNTS || AGENT_REPORT;
/* The pipeline block in variant B (#2072 slice 3, docs/design/desktop-flat-cards.md §9):
   the variant renders' cards, with Ukrainian content when the page is uk. */
const FLAT = SCENARIO === "pipeline-block";
const UK = localStorage.getItem("llv_lang") === "uk";
const L = (en: string, uk: string) => (UK ? uk : en);
/* A pipeline drafted from a card's conversation (variant 3,
   docs/design/start-pipeline-from-conversation/implementation.md): one task
   holding one conversation in a repository. The driver answers
   `/api/pipelines/from-conversation`, so it can hold, refuse or lose them. */
const FROM_CONVERSATION = SCENARIO === "from-conversation";
/* A drag on a full board (the whole-card drag, docs on the smoothness gate): 48 tasks with long
   titles and descriptions over the four columns, a lane with a running stage on every second one. */
const DRAG_BOARD = SCENARIO === "drag-board";
/* The orchestrator's wires (docs/design/orchestrator-arrows.md): the pipelines board, with the seat
   owning some of its lanes. */
const ARROWS = SCENARIO === "orchestrator-arrows";
const CPU_QUEUE = SCENARIO === "cpu-queue" || SCENARIO === "cpu-queue-stalled" || SCENARIO === "cpu-pressure";
const PIPELINES = PROJECT_DERIVATION || SCENARIO === "pipelines" || STAGES || FLAT || SYNCED || DRAG_BOARD || ARROWS || CPU_QUEUE;
/* #1846: `&runtime=structured` answers the runtime snapshot with one structured session, for the running
   verify conversation, so its composer's runtime pill and the board's account chip both draw. */
/* The seat-noise scenario (docs/design/seat-panel-noise.md) seats the orchestrator on a structured host too,
   so the pill draws its structured face. */
const SEAT_NOISE = SCENARIO === "seat-noise";
const NOISE_CASE = new URLSearchParams(location.search).get("case") ?? "i";
/* #2218: `&streaming=1` hosts every working conversation on a structured session and lets the driver push runtime events down the stream (`window.runtimeEmit`), so the board can be measured while agents stream. */
const STREAMING = new URLSearchParams(location.search).get("streaming") === "1";
/* The first-message scenario: a new agent's or seat's first message from the first paint to the transcript. */
const FIRST_MESSAGE = SCENARIO === "first-message";
const FEED_CONTINUITY = SCENARIO === "feed-continuity";
/* The floating voice companion (#2519, docs/design/voice-companion-research.md §9, §10): the default board with the
   character over it in its one final look, driven by the simulator on the shared event contract.
   `&script=<scenario>` picks the scripted scenario (delegation by default), `&collapsed=1` starts it as its small
   tile, `&delivered=1` opens with the delegated message and the orchestrator's answer already in the seat's
   conversation, `&full=1` puts earlier exchanges above them, enough to fill the conversation to its whole height, `&engine=codex` seats a Codex orchestrator, `&surface=underlay` replaces the board with a field of
   plain click-counting cells (no controls), where the character can be taken to any edge, and `&surface=buttons`
   with small real buttons every 100 px, where no lane fits. `&failure=<code>` makes Talk refuse with that failure,
   as the product does for a missing key or a reached cap, and `&seat=none` says the project has no orchestrator.
   `&sendlost=1` loses the first Send on its way to the Viewer, as a dropped request does.
   `&mount=product` leaves the companion to the shell's own mount: the fixture answers the settings routes from
   memory (off by default; `&usage=<usd>` and `&keysource=env|file|missing` set what they report) and the
   driver turns the companion on through the settings dialog. `&backend=codex` starts with Codex V3 chosen: the
   settings report the last Codex call with its plan window (`&nocall=1` leaves none), the transcript record carries
   a Codex call's usage, and a start reaches the session route, which refuses it at the plan limit with its reset
   two hours after the page loaded, so no call starts. `&transcript=1` (item 6 of
   docs/design/voice-delegatus-live-feedback.md) lets the companion read a whole session's transcript record, as the
   live adapter does from the session route, and the conversation view a tap on the character opens. Desktop only. */
const VOICE = SCENARIO === "voice-companion";
const VOICE_PRODUCT = VOICE && new URLSearchParams(location.search).get("mount") === "product";
/* The plan window a fixture Codex call ran on: the primary window resets two hours after the page loaded, to the
   minute, and the weekly one four days on, so the footer and the settings show a time and a date. The driver reads
   `voiceCompanion.loaded` back rather than its own clock, which may have passed the next minute. */
const VOICE_LOADED = Math.floor(Date.now() / 60_000) * 60;
const voice = { loaded: VOICE_LOADED, delivered: new URLSearchParams(location.search).get("delivered") === "1", answered: new URLSearchParams(location.search).get("delivered") === "1", dispatches: 0, finished: false, events: [] as CompanionEvent[],
  /* What the settings routes were asked to write. */
  settingsWrites: [] as Array<Record<string, unknown>>, sessionStarts: [] as Array<Record<string, unknown>>, settingsOpened: 0 };
const voicePlan = (): CompanionPlan => ({ type: "pro", limitReached: false, observedAt: VOICE_LOADED * 1000,
  primary: { usedPercent: 23, resetsAt: VOICE_LOADED + 7_200, windowMinutes: 300 }, secondary: { usedPercent: 77, resetsAt: VOICE_LOADED + 4 * 86_400, windowMinutes: 10_080 } });
const VOICE_CODEX = new URLSearchParams(location.search).get("backend") === "codex";
const voiceSettings = {
  callMemory: true,
  enabled: false, backend: (VOICE_CODEX ? "codex" : "api") as "api" | "codex", monthlyCapUsd: 20,
  ...(new URLSearchParams(location.search).get("nocall") === "1" ? {} : { lastCodexSession: { seconds: 471, endedAt: Date.UTC(2026, 9, 10, 9), plan: voicePlan() } }),
  keySource: (new URLSearchParams(location.search).get("keysource") ?? "missing") as "env" | "file" | "missing", keyEnvironment: "OPENAI_API_KEY" as const,
  lastSession: { usd: 0.4, seconds: 471, endedAt: Date.UTC(2026, 9, 10), incomplete: false },
  month: "2026-10", usageUsd: Number(new URLSearchParams(location.search).get("usage") ?? 0), reservedUsd: 0, incomplete: false,
};
/* `&voicetools=<state>`: the voice settings' Tools section (docs/design/voice-extensible-tools.md §4.8 item 1) over
   the record `/api/voice-tools` answers, kept in memory so a press changes it as the route does: `empty`, `pending`
   (a server waits with a secret still needed and no dry run), `review` (its dry run passed and the operator is
   choosing tools), `failed` (a local script's dry run timed out), `approved` and `approved-ask` (approved with
   «ask before acting» off and on), `rejected` and `disabled` (a proposal the operator rejected, and an approved
   server they turned off), `long` (every operator-visible field at its schema maximum), and two whose next
   press is refused: `approved-refused` (the switch's change and re-approval meet the selection bound) and
   `dry-run-busy` (the hub already runs eight dry runs), plus `sign-in-required`,
   `destination-refused` and `destination-result`. */
const VOICE_TOOLS = new URLSearchParams(location.search).get("voicetools");
type FixtureVoiceTool = Record<string, unknown> & { state: string; digest: string; askBeforeActing: boolean; tools: Record<string, { enabled: boolean; acts: boolean }>;
  missingSecrets: string[]; secretRefs: string[]; catalog: { digest: string; fetchedAt: string; tools: Array<{ name: string; description: string; annotations?: { readOnlyHint?: boolean } }> } | null;
  lastDryRun: { code: string; at: string; digest: string; runId?: string; containmentReason?: string; confirmation?: { by: string; at: string; tool: string; reason: string; runId: string } } | null };
const voiceToolsState = { revision: 7, servers: {} as Record<string, FixtureVoiceTool> };
/* One refusal per action, answered before the record changes, as the route answers a refused mutation. */
const voiceToolsRefuse: Record<string, string> = VOICE_TOOLS === "approved-refused" ? { configure: "SELECTION_BOUNDS" }
  : VOICE_TOOLS === "dry-run-busy" ? { "dry-run": "BUSY" }
    : VOICE_TOOLS === "destination-refused" ? { approve: "SECRET_DESTINATION" } : {};
const voiceToolDigest = (seed: number) => `sha256:${seed.toString(16).padStart(64, "0")}`;
const voiceToolAt = (minutesAgo: number) => new Date((VOICE_LOADED - minutesAgo * 60) * 1000).toISOString();
const spotifyCatalog = () => ({ digest: voiceToolDigest(901), fetchedAt: voiceToolAt(4), tools: [
  { name: "search", description: L("Search Spotify for tracks, albums, artists and playlists.", "Шукати в Spotify треки, альбоми, виконавців і плейлисти."), annotations: { readOnlyHint: true } },
  { name: "now_playing", description: L("Read what is playing on the active device.", "Прочитати, що грає на активному пристрої."), annotations: { readOnlyHint: true } },
  { name: "play", description: L("Start or resume playback of a track, album or playlist.", "Почати або продовжити відтворення треку, альбому чи плейлиста.") },
  { name: "pause", description: L("Pause playback on the active device.", "Призупинити відтворення на активному пристрої.") },
  { name: "skip", description: L("Skip to the next track.", "Перейти до наступного треку.") },
] });
function seedVoiceTools() {
  const spotify = (over: Partial<FixtureVoiceTool>): FixtureVoiceTool => ({
    title: "Spotify", capability: L("Music: play, pause, skip and search the operator's Spotify.", "Музика: вмикати, ставити на паузу, перемикати й шукати у Spotify оператора."),
    transport: { type: "stdio", command: "uv", args: ["tool", "run", "spotify-mcp-example"], cwd: null, envNames: ["SPOTIFY_CLIENT_ID", "SPOTIFY_REDIRECT_URI"],
      envValues: { SPOTIFY_REDIRECT_URI: "http://127.0.0.1:8888/callback" } },
    entryFile: null, private: false, askBeforeActing: false, callTimeoutMs: 15_000, generation: 6, owner: "installation", audience: ["voice"], state: "pending",
    proposedBy: { kind: "conversation", conversationId: "conv_fixture_orchestrator", at: voiceToolAt(12) }, approval: null, tools: {}, catalog: null, lastDryRun: null,
    digest: voiceToolDigest(1), secretRecipient: `stdio:spotify:sha256:${"a".repeat(64)}`, missingSecrets: [], secretRefs: ["spotify-client-id"], secretDestinations: { "spotify-client-id": [`stdio:spotify:sha256:${"a".repeat(64)}`] }, ...over,
  });
  const chosen = { search: { enabled: true, acts: false }, now_playing: { enabled: true, acts: false }, play: { enabled: true, acts: true }, pause: { enabled: false, acts: true }, skip: { enabled: false, acts: true } };
  const ok = { code: "OK", at: voiceToolAt(4), digest: voiceToolDigest(501) };
  if (VOICE_TOOLS?.startsWith("uncontained-")) voiceToolsState.servers.spotify = spotify({ lastDryRun: {
    code: "CONTAINMENT_REQUIRED", at: voiceToolAt(1), digest: voiceToolDigest(503), runId: voiceToolDigest(700),
    containmentReason: VOICE_TOOLS === "uncontained-macos" ? "MACOS" : VOICE_TOOLS === "uncontained-windows" ? "WINDOWS" : "BWRAP_MISSING",
  } });
  if (VOICE_TOOLS === "pending") voiceToolsState.servers.spotify = spotify({ missingSecrets: ["spotify-client-id"], secretDestinations: { "spotify-client-id": [] } });
  if (VOICE_TOOLS === "review") voiceToolsState.servers.spotify = spotify({ catalog: spotifyCatalog(), lastDryRun: ok, tools: { ...chosen, play: { enabled: false, acts: true } } });
  if (VOICE_TOOLS === "destination-refused") voiceToolsState.servers.spotify = spotify({ catalog: spotifyCatalog(), lastDryRun: ok, tools: { ...chosen, play: { enabled: false, acts: true } } });
  if (VOICE_TOOLS === "destination-result") voiceToolsState.servers.spotify = spotify({ lastDryRun: { code: "SECRET_DESTINATION", at: voiceToolAt(1), digest: voiceToolDigest(503) } });
  if (VOICE_TOOLS === "dry-run-busy") voiceToolsState.servers.spotify = spotify({});
  if (VOICE_TOOLS === "rejected") voiceToolsState.servers.spotify = spotify({ state: "rejected" });
  if (VOICE_TOOLS === "disabled") voiceToolsState.servers.spotify = spotify({ state: "disabled", catalog: spotifyCatalog(), lastDryRun: ok, tools: chosen });
  if (VOICE_TOOLS === "approved" || VOICE_TOOLS === "approved-ask" || VOICE_TOOLS === "approved-refused") voiceToolsState.servers.spotify = spotify({ state: "enabled", catalog: spotifyCatalog(), lastDryRun: ok, tools: chosen,
    askBeforeActing: VOICE_TOOLS === "approved-ask", approval: { by: "operator", at: voiceToolAt(2), digest: voiceToolDigest(1) } });
  if (VOICE_TOOLS === "failed") voiceToolsState.servers.notes = {
    title: L("Notes", "Нотатки"), capability: L("Reads and appends to the operator's plain-text notes folder.", "Читає й доповнює теку текстових нотаток оператора."),
    transport: { type: "stdio", command: "bun", args: ["run", "/srv/delegatus/mcp-servers/notes/server.ts", "--notes", "/srv/notes"], cwd: "/srv/delegatus/mcp-servers/notes", envNames: ["NOTES_FORMAT"], envValues: { NOTES_FORMAT: "markdown" } },
    entryFile: { path: "/srv/delegatus/mcp-servers/notes/server.ts", sha256: "4f9c1d2e8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d" },
    private: true, askBeforeActing: false, callTimeoutMs: 15_000, generation: 7, owner: "installation", audience: ["voice"], state: "pending",
    proposedBy: { kind: "conversation", conversationId: "conv_fixture_worker", at: voiceToolAt(30) }, approval: null, tools: {}, catalog: null,
    lastDryRun: { code: "TIMEOUT", at: voiceToolAt(3), digest: voiceToolDigest(502) }, digest: voiceToolDigest(2), missingSecrets: [], secretRefs: [],
  };
  if (VOICE_TOOLS === "long") voiceToolsState.servers.a234567890123456789012_x = {
    title: "T".repeat(60) + " " + "Т".repeat(59), capability: L("A capability sentence at its full length of one hundred sixty characters, so this row shows how the longest one the schema admits wraps inside the settings dialog.", "Речення можливостей на повну довжину в сто шістдесят символів, щоб цей рядок показав, як найдовше речення, яке допускає схема, переноситься всередині вікна налаштувань.").slice(0, 160),
    transport: { type: "http", url: `https://mcp.example.test/${"segment/".repeat(40)}endpoint`, headerNames: ["Authorization", "X-Request-Source", "X-Workspace-Identifier-With-A-Long-Name"],
      headerValues: { "X-Request-Source": "delegatus-voice", "X-Workspace-Identifier-With-A-Long-Name": `workspace-${"0123456789abcdef".repeat(16)}` } },
    entryFile: null, private: false, askBeforeActing: true, callTimeoutMs: 60_000, generation: 9, owner: "installation", audience: ["voice"], state: "changed",
    proposedBy: { kind: "operator", conversationId: null, at: voiceToolAt(90) }, approval: null,
    tools: { ["t".repeat(128)]: { enabled: true, acts: true }, read_status: { enabled: false, acts: false } },
    catalog: { digest: voiceToolDigest(903), fetchedAt: voiceToolAt(5), tools: [
      { name: "t".repeat(128), description: "D".repeat(1024) },
      { name: "read_status", description: L("Read the workspace status.", "Прочитати стан робочого простору."), annotations: { readOnlyHint: true } },
    ] },
    lastDryRun: { code: "OK", at: voiceToolAt(5), digest: voiceToolDigest(503) }, digest: voiceToolDigest(3),
    missingSecrets: ["workspace-token-with-the-longest-reference-name-allowed-by-the-schema-x".slice(0, 64)], secretRefs: ["workspace-token-with-the-longest-reference-name-allowed-by-the-schema-x".slice(0, 64)],
  };
}
if (VOICE && VOICE_TOOLS) seedVoiceTools();
const VOICE_RELAY_UUID = "engine_message_voice_delegation";
const VOICE_INTERNAL_UUID = "engine_message_reviewer_relay";
const voiceInternalText = () => L("Review of the retry banner is done: approved on the fifth pass.", "Рев’ю банера повтору завершено: схвалено з п’ятого проходу.");
const FEED_FAILURES = SCENARIO === "feed-failures";
/* `&reload=1`: a window opened fresh on a long conversation. The host still
   keeps the replies of the turns it ran, and this window watched none arrive. */
const FEED_RELOAD = FEED_CONTINUITY && new URLSearchParams(location.search).get("reload") === "1";
const reloadReply = (index: number) => L(`Earlier reply ${index + 1}, kept by the host.`, `Раніша відповідь ${index + 1}, яку зберіг хост.`);
let feedContinuityStep = 0;
const continuousAnswer = L("The answer stays here while the transcript catches up.", "Відповідь залишається тут, поки запис розмови наздоганяє її.");
if (FEED_FAILURES) {
  const parse = JSON.parse;
  JSON.parse = function (text, reviver) {
    const value = parse(text, reviver);
    if (value?.fixtureToolArgs) Object.defineProperty(value, "cmd", {
      enumerable: false,
      get() { throw new Error("Fixture record processing failure"); },
    });
    return value;
  };
}
const FEED_RECOVERY = SCENARIO === "feed-recovery";
let feedRecoveryEcho = false;
const delayedLaunchText = L("Keep this message until its transcript arrives.", "Збережи повідомлення до появи запису в розмові.");
const FM_CASE = new URLSearchParams(location.search).get("case") ?? "p";
/* `&seathost=<seconds|running>`: the orchestrator seat is hosted. A number is how long its last turn has been over, so the
   seat is idle between turns (its head says «waiting»); `running` keeps its turn open. */
const SEAT_HOST = new URLSearchParams(location.search).get("seathost");
const STRUCTURED = new URLSearchParams(location.search).get("runtime") === "structured" || SEAT_HOST !== null || SEAT_NOISE || STREAMING || FIRST_MESSAGE || FEED_CONTINUITY;
/* Review round 2 of #1712: a conversation no card holds, whose reader takes the window. */
const LOOSE = SCENARIO === "loose";
/* A pasted `#c=` link to a conversation the plain catalog does not carry. Its own scope is a cold projection the server
   answers with a controlled 503 until the driver lets it through (`window.__coldLink`). */
const COLD_LINK = SCENARIO === "cold-link";
/* #1765: one task carrying five pipelines — two running, three completed — so
   a card's rows can be read for what each pipeline actually does. */
/* Columns balanced on large screens: every column holds a card whose
   pipelines name their stages in 5, 20 and 40 characters, on a one-stage
   chain and on Build → Review with a fail loop that fired, beside the task
   carrying five pipelines and a shelf of long-titled cards. */
const BALANCE = SCENARIO === "balance";
/* PR and issue chips: the five pipelines of t-many carry an open PR with two
   issues, a lane with no PR, a merged PR two lanes share, a closed attempt and
   a merged fix, so the card aggregates seven links behind "+N"; the longest
   Inbox title carries an attached draft, so chips are read under the longest
   titles in the narrowest column. */
const WORK_LINKS = SCENARIO === "work-links" || FLAT || SCENARIO === "task-finish";
const MANY = SCENARIO === "issue1765" || BALANCE || WORK_LINKS;
/* #1743: one task whose pipelines exercise the whole identity/edge vocabulary —
   a fail edge fired twice of three, one whose budget is spent, mixed engines,
   all five effort levels, a long uncatalogued model, a stage edited after its
   launch, and a stage that has never started. */
const MARKS = SCENARIO === "issue1743";
/* Model glyphs (docs/design/model-glyphs.md): nine lanes each running one
   model, a draft of the same nine waiting, and the settled states on a few;
   the ninth model is uncatalogued and keeps the dot. */
const GLYPHS = SCENARIO === "model-glyphs";
/* The same, for Antigravity's catalogue: one running lane per model (the Gemini
   4 elements, Flash, GPT-OSS, both orchestrators, and the two Claude models it
   serves), a draft of all nine waiting, two lanes that settle every model, and
   a tenth stage on an uncatalogued model that keeps its dot. */
const GLYPHS_AGY = SCENARIO === "model-glyphs-agy";
/* #1865: the header lane the operator read — design → build → critique, where
   design and critique share the architect preset and critique ran twice — so
   each stage's conversation can be read for which stage it is. */
const LABELS = SCENARIO === "issue1865";
/* Readable pipeline graph (docs/design/pipeline-graph-loops.md): lanes whose
   fail edges fold into their sources — two fix stages docked on their
   reviewers, completed with both budgets spent and cut back to Review running
   again; a return over two stages; a retry in place that fired; a completed
   lane whose passed Build conversation took more work; and stage names of 40
   characters. */
const LOOPS = SCENARIO === "graph-loops";
/* The narrow card's stage chain (docs/design/narrow-card-stage-chain.md): lanes
   on the Done and Blocked shelves, which draw the chain vertically, and the
   same operator's lane in the wide Assigned column, which keeps its row. */
const STAGE_CHAIN = SCENARIO === "stage-chain";
/* #1820: the Overview draws the SAME board over every project, filtered to the
   cards a worker is working on right now. Two invented projects join `atlas`
   so the shared columns can be read across three, each bringing one card with
   a worker on it and one with nobody. `issue1820-empty` answers every route
   with nothing, which is the Overview's first run. */
/* `issue1820-quiet` is the same installation with nobody working in it: the
   Overview's most common state, where the board is narrowed to nothing by its
   own permanent filter and no search was ever typed. */
/* #2166: the install before any orchestrator exists. `orchestrator-first` is a
   project created a moment ago (nothing stored, no task, no view chosen), whose
   Board carries the create draft above empty columns; `orchestrator-first-
   overview` is the quiet Overview, which leads with its band. No project has a
   seat in either. */
/* `seat-create-cls`: the same new project, and the seat created from its draft on a clock (the receipt, the
   `spawn:` projection, the scanned transcript), for the layout shifts of creating an orchestrator. */
const SEAT_CLS = SCENARIO === "seat-create-cls";
const ORCH_FIRST = SCENARIO === "orchestrator-first" || SEAT_CLS;
const TOUR_ENTRY = ORCH_FIRST ? new URLSearchParams(location.search).get("tour") : null;
const ORCH_FIRST_OVERVIEW = SCENARIO === "orchestrator-first-overview";
/* The setup guide on a fresh install that still runs on linked earlier state
   (`guide=installer`): the guide opens by itself with the old-state notice, no
   role is overridden, both engines are signed in, and the catalog adds three
   repositories beside a plain folder and a checkout under a temporary
   directory, which the project picker leaves out. */
const INSTALLER_GUIDE = ORCH_FIRST && new URLSearchParams(location.search).get("guide") === "installer";
/* The seat case opens as the create draft and leaves it when Confirm is pressed. */
const FM_SEAT = FIRST_MESSAGE && FM_CASE === "s";
const NO_SEAT = ORCH_FIRST || ORCH_FIRST_OVERVIEW || FM_SEAT;
/* #2166 §3.8: the same project a moment after its seat was created, the seat
   live and idle over empty columns, on an install whose onboarding marker has
   never run the interface walk (`&install=existing` marks it an upgrade
   instead). What the walk writes is kept in sessionStorage, so a reload reads
   it back as the server would. */
const ORCH_WALK = SCENARIO === "orchestrator-first-walk";
/* docs/design/orchestrator-reports.md §5.6: the setup guide's optional
   "Reports to Telegram" step over the bot panel's own routes. `bot=none` has
   no bot connected; `bot=fallback` a bot in one chat that accepts posts and
   one it may not post to yet, with the project never having chosen, so its
   reports go to the first; `bot=several` two chats that accept posts and no
   choice, so the step asks; `bot=chosen` one chat chosen in the step;
   `bot=refused` a chat chosen in the step whose posting was switched off
   since, beside another that accepts posts. The chats are invented. */
const TELEGRAM_STEP = SCENARIO === "telegram-reports";
const TELEGRAM_BOT = new URLSearchParams(location.search).get("bot") ?? "none";
const telegramChat = (over: Record<string, unknown>) => ({
  chatId: "-1000000000101", title: "Team Reports", type: "supergroup", username: null, isForum: false, member: true, alias: "team-reports",
  postAllowed: true, postable: true, seesAllMessages: false, readdToApply: false, lastMessageAt: null, lastPostAt: null, lastPostBy: null, storedMessages: 0, ...over,
});
const TELEGRAM_BOT_STATUS = TELEGRAM_BOT === "none"
  ? { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] }
  : {
    connected: true, bot: { name: "Report Bot", username: "report_test_bot", canReadAllGroupMessages: false, canJoinGroups: true },
    receiving: "polling", lastUpdateAt: null, lastCheckedAt: null, limits: [],
    chats: TELEGRAM_BOT === "several"
      ? [telegramChat({}), telegramChat({ chatId: "-1000000000202", title: "Design Lounge", alias: "design-lounge" })]
      : TELEGRAM_BOT === "refused"
      ? [telegramChat({}), telegramChat({ chatId: "-1000000000202", title: "Design Lounge", alias: "design-lounge", postAllowed: false, postable: false, reports: [{ name: "Atlas", refused: true }] })]
      : [
        /* "unchosen": the bot's one allowed chat, which a project that never
           chose does not report to. */
        telegramChat(TELEGRAM_BOT === "chosen" ? { reports: [{ name: "Atlas" }] } : {}),
        telegramChat({ chatId: "-1000000000202", title: "Design Lounge", alias: null, postAllowed: false, postable: false }),
      ],
  };
const REPORT_TELEGRAM: { chat: string; name: string; changedAt: string; changedBy: string } | null = TELEGRAM_BOT === "chosen"
  ? { chat: "team-reports", name: "Atlas", changedAt: new Date().toISOString(), changedBy: "operator" }
  : TELEGRAM_BOT === "refused" ? { chat: "design-lounge", name: "Atlas", changedAt: new Date().toISOString(), changedBy: "operator" }
  : null;
/* Where the settings route says reports go now (§5.6). */
const REPORT_DESTINATION = TELEGRAM_BOT === "chosen"
  ? { chat: "team-reports", name: "Atlas", source: "chosen" }
  : TELEGRAM_BOT === "refused" ? { chat: "design-lounge", name: "Atlas", source: "chosen" } : null;
/* The «Needs you» filter (docs/design/needs-me-filter.md): one board holding a
   conversation that asks, a lane parked on a decision, a card whose only
   reason was dismissed, and cards that wait on no one. `&nothing=1` answers the
   same cards with nothing waiting, where the funnel is not offered. */
const NEEDS_FILTER = SCENARIO === "needs-filter";
const NEEDS_NOTHING = new URLSearchParams(location.search).get("nothing") === "1";
const OVERVIEW_QUIET = SCENARIO === "issue1820-quiet" || ORCH_FIRST_OVERVIEW;
const OVERVIEW_SCOPE = SCENARIO === "issue1820" || OVERVIEW_QUIET;
const OVERVIEW_EMPTY = SCENARIO === "issue1820-empty";
const LEDGER = "acme-ledger";
const MESH = "river-mesh";
/* #1798: one task carrying the lanes a return arc has to tell apart — a fail
   edge at rest, one that fired once and is carrying the work back right now,
   one whose budget is spent with the last return still in flight, one where
   the spent budget already stopped the lane, and a lane with two fail edges
   into the same stage. */
const ARCS = SCENARIO === "issue1798";
/* #1938: a lane whose review budget ran out and whose last fix wrote a head
   nobody reviewed — parked in needs_review, never completed. */
const REVIEW_SPENT = SCENARIO === "issue1938" || FLAT;
/* #2187 §3.4: one lane parked on a review for each row of the table — stopped
   after the last fix as the pipeline asked, a spent budget that stops before
   fixing, a reviewer that failed again after its last fix round, and an older
   review loop at its round limit — with the words at their longest. */
const REVIEW_STOPS = SCENARIO === "review-stops";
/* A stage pinned to an account the operator hid: the lane parks with the
   status-first reason as its task note and waits to be reassigned. */
const ACCOUNT_HIDDEN = SCENARIO === "account-hidden";
/* #2187 §4.6, §6: a completed lane in each state of its automatic merge —
   waiting for checks, updating from main, merge stopped with its two answers,
   merged by Delegatus — and the project's merge setting in the board's ⋯,
   on by default and off with `&merge=off`. */
const AUTO_REFRESH = SCENARIO === "auto-refresh";
const MERGE_STATES = SCENARIO === "merge-states" || AUTO_REFRESH;
/* Sound captions (docs/design/sound-captions.md §6): the default board plus one lane whose visual critic is running.
   The page exposes `soundCaptionsFixture`: `push` puts a caption on the stack directly (the layout states),
   `obstacles` reads what the stack's placement sees on the page, and
   `passStage` turns the critic's attempt to `passed`, which the next files poll carries to the real planner and
   from there through the real cue player. */
const SOUND_CAPTIONS = SCENARIO === "sound-captions";
/* What a stage's model mark says after an engine override (`engine-next`): a
   running lane whose Verify ran on Astra and whose Merge never ran, both still
   configured for Astra until `engineNextFixture.override()` moves them to Opus
   (and the passed Build to GPT-5.5, a model with no glyph, so the next mark's
   engine-mark fallback is drawn once) the way override-stage does and tells
   the board, which reads the change on
   its next files poll with no reload; and a lane paused a day ago whose Build
   attempt still says running over a transcript left on an open turn, with no
   host behind it. A third lane has six stages, more than an open card's row
   holds, so its chain genuinely wraps and the driver reads where each arrow
   lands. */
const ENGINE_NEXT = SCENARIO === "engine-next";
/* #2187 §5.3, §6 (mockup D4): a lane marked as finishing its task, running;
   a task whose marked lane merged while a second lane still runs, so its move
   to Done waits; and a Done task its marked lane finished. */
const TASK_FINISH = SCENARIO === "task-finish";
const MERGE_SETTING = { enabled: new URLSearchParams(location.search).get("merge") !== "off" };
/* #2146: the project's Bridge reports switch, off with `?bridge=off`, and the
   report log beside the seat's chat, empty with `?reports=empty`. */
const BRIDGE_SETTING = { enabled: new URLSearchParams(location.search).get("bridge") !== "off" };
const REPORTS_EMPTY = new URLSearchParams(location.search).get("reports") === "empty";
const REPORT_AUTHOR_LONG_ROLE = new URLSearchParams(location.search).get("report-author") === "long-role";
/* "Asks you" (docs/research/attention-classifier.md §7): the switch on, the
   export explorer ended its turn asking the operator, and the seat's report
   log carries that ask and an older one. Every other scene answers the switch
   off. */
const ASKS_YOU = SCENARIO === "asks-you";
/* The seat's header at its fullest: a mandate a version behind the default,
   so the stale chip draws, a designated incumbent with its effort, account and
   a context past the rotation line, twenty previous seats and a running host
   with its Stop host control — every element the row has to keep readable. */
const SEAT_HEAD = SCENARIO === "seat-head";
/* The incumbent's stored mandate for the rotation dialog's diff
   (`&mandate=changed|unchanged`): derived from the current default, see
   rotationMandateFixture.ts. Without it the seat keeps its one-line mandate. */
const ROTATION_MANDATE_KIND = SEAT_HEAD ? new URLSearchParams(location.search).get("mandate") : null;
const ROTATION_MANDATE = ROTATION_MANDATE_KIND === "changed" || ROTATION_MANDATE_KIND === "unchanged"
  ? fixtureIncumbentMandate(ROTATION_MANDATE_KIND as FixtureMandateKind)
  : null;
const SEAT_UNCONFIRMED = SEAT_HEAD && new URLSearchParams(location.search).get("usage") === "unconfirmed";
/* The same seat with its agent not running and its context past the rotation
   line: the status read reports both causes, as data, beside the sentences it
   writes for an agent. */
const SEAT_GONE = SEAT_HEAD && new URLSearchParams(location.search).get("seat") === "gone";
/* The seat holds the Telegram tool and Telegram waits on the operator: the
   status read names the action: `sign_in`, `check` or `restart`. */
const SEAT_TELEGRAM = SEAT_HEAD ? new URLSearchParams(location.search).get("telegram") : null;
/* The seat tick switch in that header and in the phone's seat sheet
   (`&tick=driver`): the driver holds the tick's record and answers the
   settings route, so a drag reads back the way the real route answers. */
const SEAT_TICK_DRIVER = SEAT_HEAD && new URLSearchParams(location.search).get("tick") === "driver";
/* `&tickSeed=1` carries the tick's summary on the seat read the way the real
   route does: the driver supplies it, so the toggle can paint with the card. */
const SEAT_TICK_SEED = SEAT_TICK_DRIVER && new URLSearchParams(location.search).get("tickSeed") === "1";
/* Ghost cards: placeholder tasks no agent will name. A conversation the
   backfill adopted months after it ended, a launch that never produced a
   transcript (the leaked fixture's), a young task whose agent is still at
   work, and a named task whose conversation this board did not load. */
const GHOSTS = SCENARIO === "ghost-tasks";
/* Old cards whose lanes ran for days: an assignment per stage attempt, review
   round and handshake retry, each with the conversation it minted and no path,
   none of them loaded on this board, two of their lanes still the task's own.
   Beside them, a card with launches of its own that did not start: three rows
   from before launches reserved a conversation, and one whose receipt failed. */
const UNSTARTED = SCENARIO === "unstarted-regression";
/* The wall of «conversation outside this board» rows (#2459): a finished task
   whose lanes left nine past attempts and whose orchestrator and helper agents
   linked two dozen more conversations by transcript path, none loaded here; and
   a finished task holding only such conversations. */
const WALL = SCENARIO === "elsewhere-wall";
/* Board order: working cards first, then recently worked, then idle. */
const BOARD_ORDER = SCENARIO === "board-order";
/* Recent first (docs/design/kanban-recent-first.md): every column orders by
   work in flight, then by the newest agent work with each lane's own last move
   counted, never by motion. An Assigned column of six cards (a stage running,
   a lane finished minutes ago whose transcript is not loaded, a lane parked
   on the operator for two days, a lane paused for three, a transcript from six
   days ago, a task nobody worked on), an Inbox and a Done column, and the
   hidden tasks: one worked two days ago that the board shows, and three that
   it keeps in the hidden tray. */
const RECENT_FIRST = SCENARIO === "recent-first";
/* Task priority: an Inbox of high, normal and low tasks read in its order,
   one low task with a working agent, and an Assigned column whose priorities
   do not change its order. */
const PRIORITY = SCENARIO === "task-priority";
/** The seat tick's board cards: the standing tick notice and the maintenance
    run cards. Their TEXT is built by the driver with the production builders
    (`seatTickSettingsCardText`, `maintenanceCardText`) and handed over in the
    query, so the board draws what the server would have written. */
const TICK_CARDS = SCENARIO === "seat-tick-cards";
/* Launch layout shifts: the board of `atlas`, a draft opened from the bar, and a launch the page drives end
   to end on a clock — the receipt, the `spawn:` projection, the scanned transcript, tool rows and prose
   arriving while the turn runs, the turn's end. The driver reads every layout shift from the first click to
   the end of the turn. */
const LAUNCH_CLS = SCENARIO === "launch-cls";
/* Creating a new agent (docs/design/new-agent-redesign.md): the board of `atlas`, with what a draft reads
   answered in full — the accounts of each engine, a structured launch that takes images — and a launch
   that runs on the clock of `launch-cls`, held a little longer before its receipt so the frame between the
   press and the receipt can be read. */
const NEW_AGENT = SCENARIO === "new-agent";
/* Role avatars (docs/design/role-avatars.md): the seat's feed holds one internal message from each of the
   other eleven roles and one from an agent that names no role; the second implement attempt is the builder's
   conversation, and a conversation started by hand, which no card holds, names no role: the agent in the tuxedo. */
const ROLE_AVATARS = SCENARIO === "role-avatars";
/* Calm task cards (docs/design/calm-task-cards-build.md §10): nine cards, one per
   owner and stop the closed card names, with the project's seat designated and
   its routes stamped as `/api/files` stamps them. Cards start closed here, as in
   the product; every other scenario starts them open (`&cards=closed` closes
   them too), so the blocks that read lane rows keep their setup. */
const CALM = SCENARIO === "calm-cards";
setKanbanCardsOpenByDefault(!CALM && new URLSearchParams(location.search).get("cards") !== "closed");
/* States no single press reaches (`?naseed=`): `window` and `window-refused` are the New agent window's own launch and its refusal
   (`captureNewAgentWindow`), read in the page's language; then a handoff draft, restored the way the product restores
   a tab's drafts, continuing the conversation «Worker waiting for a seat»; the same draft when the source's
   folder is on no record; the engine's active account signed out; a launch the server refuses by name; and
   two Copilot accounts to choose between. */
const NEW_AGENT_SEEDS = ["handoff", "handoff-lost", "signed-out", "refused", "copilot", "window", "window-refused"] as const;
const NEW_AGENT_SEED = NEW_AGENT ? NEW_AGENT_SEEDS.find((seed) => seed === new URLSearchParams(location.search).get("naseed")) ?? null : null;
if (NEW_AGENT_SEED === "handoff" || NEW_AGENT_SEED === "handoff-lost") {
  sessionStorage.setItem("llvDrafts:atlas", JSON.stringify(["na-handoff"]));
  sessionStorage.setItem("llvDraftPane:na-handoff:src", "/repo/pending-worker.jsonl");
}
const flowOf = (id: string) => (PIPELINES ? { flowId: id } : {});
const now = Math.floor(Date.now() / 1000);
const iso = (secondsAgo: number) => new Date((now - secondsAgo) * 1_000).toISOString();
const MIN = 60;
const INSTALLER_PROJECTS = INSTALLER_GUIDE || TOUR_ENTRY === "picker" || TOUR_ENTRY === "single" ? [
  { project: `repo-${"1".repeat(32)}`, displayName: "atlas-api", projectRoot: "/repo/atlas-api", conversations: 4, smt: now - 30 * MIN },
  { project: `repo-${"2".repeat(32)}`, displayName: "harbor-docs", projectRoot: "/repo/harbor-docs", conversations: 2, smt: now - 2 * 60 * MIN },
  { project: `repo-${"3".repeat(32)}`, displayName: "ledger-export", projectRoot: "/repo/ledger-export", conversations: 1, smt: now - 26 * 60 * MIN },
  { project: `dir-${"4".repeat(32)}`, displayName: "notes", projectRoot: "/repo/notes", conversations: 1, smt: now - 40 * MIN },
  { project: `repo-${"5".repeat(32)}`, displayName: "scratch-checkout", projectRoot: "/tmp/scratch-checkout", conversations: 1, smt: now - 10 * MIN },
] : [];
/* The guide preselects no project and lists repositories only, so the Telegram step's case picks this one first. */
const TELEGRAM_REPOSITORY = { project: `repo-${"6".repeat(32)}`, displayName: "atlas", projectRoot: "/repo/atlas", conversations: 1, smt: now - MIN };
const REV = (n: number) => `task-v1:00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function conversation(id: string, title: string, over: Record<string, unknown> = {}): FileEntry {
  return {
    path: `/repo/${id}.jsonl`, root: "claude-projects", name: `${id}.jsonl`, project: PROJECT, title, engine: "claude", kind: "session",
    fmt: "claude", parent: null, mtime: now - 15 * MIN, size: 2_048, activity: "idle", proc: null, pid: null, model: "opus",
    pendingQuestion: null, waitingInput: null, conversationId: `conversation_${id}`,
    ...over,
  } as unknown as FileEntry;
}
const working = (over: Record<string, unknown> = {}) => ({
  activity: "live", proc: "running", pid: 4_401, mtime: now - 30,
  authoritativeTurn: { state: "busy", source: "lifecycle", terminalAt: null },
  lastTurn: { startedAt: (now - 400) * 1_000, endedAt: null },
  ...over,
});

const role = (roleId: string, engine = "claude") => ({ roleId, engine, model: engine === "claude" ? "opus" : "gpt-5.6", effort: "high", access: "read-write", promptScaffold: null });
/* The approved prototype's stage prompts, behind the wiring token the engine substitutes. */
const PROMPTS: Record<string, string> = {
  "p-upload:plan": "{{task}}\n\nRead the upload path end to end and write the plan: chunk size, resume token, and what the UI must survive.",
  "p-upload:build-api": "{{prev.output}}\n\nImplement the chunked upload endpoint with a resume token. Keep the old endpoint working until the UI switches.",
  "p-upload:review-api": "{{prev.output}}\n\nReview the API diff against the plan. Block on anything that loses a chunk on retry.",
  "p-upload:build-ui": "{{prev.output}}\n\nBuild the progress UI on the new endpoint. A reload must pick the upload up where it stopped.",
  "p-upload:review-ui": "{{prev.output}}\n\nReview the UI diff. Check the reload path and the error states on a 390 px screen.",
  "p-upload:verify": "{{prev.output}}\n\nUpload a 1.2 GB file, kill the tab at 40 %, reopen, and confirm it resumes. Fail with the exact step that broke.",
  "p-upload:docs": "{{prev.output}}\n\nDocument the resume token and the new limits in the API guide.",
  "p-upload:merge": "{{prev.output}}\n\nRebase on main, run the touched tests by path, and merge.",
  "p-links:review": "{{prev.output}}\n\nCheck both anchors against the published notes before approving.",
  "p-search:merge": "{{prev.output}}\n\nMerge once the alias swap is verified under traffic.",
};
function stage(id: string, roleId: string, next: string | null, over: Record<string, unknown> = {}) {
  return { id, kind: roleId === "reviewer" ? "review-loop" : "run", role: { roleId }, prompt: `Stage ${id}.`, next, onFail: null, effectiveRole: role(roleId), ...over };
}
function attempt(n: number, state: string, file: FileEntry | null, over: Record<string, unknown> = {}) {
  return {
    n, state, effectiveRole: role("builder"), launchId: file ? `launch-${file.name}` : null, conversationId: file?.conversationId ?? null,
    sessionId: null, agentPath: file?.path ?? null, paneId: null, flowId: null, startedAt: iso(60 * MIN), completedAt: null,
    input: null, activatedBy: null, output: null, verdict: null, error: null, ...over,
  };
}
function pipeline(id: string, task: string, taskId: string, state: string, stages: unknown[], runs: unknown[], cursor: unknown, over: Record<string, unknown> = {}): Pipeline {
  return {
    id, task, taskIds: [taskId], project: PROJECT, repoDir: "/repo", worktreeDir: `/repo-${id}`, branch: `pipeline/${id}`,
    baseBranch: "main", baseRef: "main", lastPassedCommit: "", stages, runs, cursor, state, pausedState: null, stateDetail: null,
    srcPath: null, srcConversationId: null, createdAt: iso(8 * 60 * MIN), closedAt: null, ...over,
  } as unknown as Pipeline;
}

const soundCaptionPipelines: Pipeline[] = SOUND_CAPTIONS ? [
  pipeline("p-captions", L("Sound captions: say what each sound means", "Підписи до звуків: що означає кожен"), "t-captions", "running",
    [stage("implement", "builder", "visual-critic"), stage("visual-critic", "visual-critic", null)],
    [
      { stageId: "implement", attempts: [attempt(1, "passed", null, { completedAt: iso(30 * 60) })] },
      { stageId: "visual-critic", attempts: [attempt(1, "running", null)] },
    ],
    { stageId: "visual-critic", state: "running", input: null, activatedBy: null }),
] : [];
if (SOUND_CAPTIONS) {
  Object.assign(window, { soundCaptionsFixture: {
    push: pushSoundCaption,
    /** What the stack's placement reads from the page, for the column's own right edge. */
    obstacles: () => readObstacles(document.querySelector("[data-sound-captions]"), 16),
    passStage() {
      const critic = (soundCaptionPipelines[0]!.runs as unknown as Array<{ stageId: string; attempts: Array<{ state: string; completedAt: string | null }> }>).find((run) => run.stageId === "visual-critic")!;
      critic.attempts[0]!.state = "passed";
      critic.attempts[0]!.completedAt = new Date().toISOString();
    },
  } });
}

const files: FileEntry[] = [];
const add = (file: FileEntry) => { files.push(file); return file; };
if (SCENARIO === "true-activity") {
  for (const [state, age] of [["working", 20], ["checking", 300], ["idle", 840]] as const) {
    add(conversation(`activity-${state}`, `Activity ${state}`, working({
      mtime: now - age, activity: age > 180 ? "stalled" : "live",
      agentActivity: { lastRecordAt: (now - age) * 1000, checking: state === "checking", check: state === "checking" ? "privacy-publication-gate-with-an-extremely-long-check-name".repeat(3) : null },
    })));
  }
}


const NEXT_ASTRA = (roleId: string) => ({ roleId, engine: "codex", model: "gpt-6.3-astra", effort: "high", access: "read-write", promptScaffold: null });
const NEXT_OPUS = (roleId: string) => ({ roleId, engine: "claude", model: "opus", effort: "high", access: "read-write", promptScaffold: null });
/* A model with no glyph (docs/design/model-glyphs.md), so the next mark falls back to its engine's mark. */
const NEXT_PLAIN = (roleId: string) => ({ roleId, engine: "codex", model: "gpt-5.5", effort: "high", access: "read-write", promptScaffold: null });
const codexFile = (id: string, title: string, over: Record<string, unknown> = {}) =>
  add(conversation(id, title, { engine: "codex", fmt: "codex", root: "codex-sessions", model: "gpt-6.3-astra", ...over }));
const engineNextPipelines: Pipeline[] = [];
if (ENGINE_NEXT) {
  const build = codexFile("engine-build", L("Wait only for launches that are alive", "Чекати лише живих запусків"), { mtime: now - 50 * MIN });
  const verify = codexFile("engine-verify", L("Rehearse the deploy with a dead launch", "Відрепетирувати деплой з мертвим запуском"), working({ mtime: now - 20 }));
  /* The pause killed this host a day ago; the transcript still ends on an open turn. */
  const paused = codexFile("engine-paused-build", L("Roll back through the queue", "Відкотити через чергу"), {
    activity: "live", proc: null, pid: null, mtime: now - 20 * 60 * MIN,
    lastTurn: { startedAt: (now - 21 * 60 * MIN) * 1_000, endedAt: null },
  });
  const longPlan = codexFile("engine-long-plan", L("Plan the release hand-over", "Спланувати передачу релізу"), { mtime: now - 55 * MIN });
  const longBuild = codexFile("engine-long-build", L("Wait for the next host's answer", "Чекати відповіді наступного хоста"), { mtime: now - 32 * MIN });
  const longCheck = codexFile("engine-long-check", L("Check the hand-over under load", "Перевірити передачу під навантаженням"), working({ mtime: now - 25 }));
  engineNextPipelines.push(
    pipeline("p-engine", L("Deploy does not wait for a dead launch", "Деплой не чекає мертвого запуску"), "t-engine", "running",
      [stage("build", "builder", "verify", { effectiveRole: NEXT_ASTRA("builder") }), stage("verify", "verifier", "merge", { effectiveRole: NEXT_ASTRA("verifier") }), stage("merge", "cleaner", null, { effectiveRole: NEXT_ASTRA("cleaner") })],
      [
        { stageId: "build", attempts: [attempt(1, "passed", build, { effectiveRole: NEXT_ASTRA("builder"), completedAt: iso(40 * MIN) })] },
        { stageId: "verify", attempts: [attempt(1, "running", verify, { effectiveRole: NEXT_ASTRA("verifier"), startedAt: iso(35 * MIN), activatedBy: { stageId: "build", attempt: 1, edge: "pass" } })] },
      ],
      { stageId: "verify", state: "running", input: null, activatedBy: null }),
    pipeline("p-engine-paused", L("Ready publication fix does not roll back through the queue", "Готове виправлення публікації не відкочується через чергу"), "t-engine-paused", "paused",
      [stage("build", "builder", "review", { effectiveRole: NEXT_OPUS("builder") }), stage("review", "verifier", null, { effectiveRole: NEXT_OPUS("verifier") })],
      [{ stageId: "build", attempts: [attempt(1, "running", paused, { effectiveRole: NEXT_ASTRA("builder"), startedAt: iso(21 * 60 * MIN) })] }],
      { stageId: "build", state: "running", input: null, activatedBy: null },
      { pausedAt: iso(20 * 60 * MIN), pausedState: "running" }),
    pipeline("p-engine-long", L("Hand the release to the next host only after it answers", "Передати реліз наступному хосту лише після його відповіді"), "t-engine-long", "running",
      [
        stage("plan", "builder", "build", { effectiveRole: NEXT_ASTRA("builder") }), stage("build", "builder", "check", { effectiveRole: NEXT_ASTRA("builder") }),
        stage("check", "verifier", "verify", { effectiveRole: NEXT_OPUS("verifier") }), stage("verify", "verifier", "audit", { effectiveRole: NEXT_OPUS("verifier") }),
        stage("audit", "verifier", "merge", { effectiveRole: NEXT_OPUS("verifier") }), stage("merge", "cleaner", null, { effectiveRole: NEXT_OPUS("cleaner") }),
      ],
      [
        { stageId: "plan", attempts: [attempt(1, "passed", longPlan, { effectiveRole: NEXT_ASTRA("builder"), completedAt: iso(50 * MIN) })] },
        { stageId: "build", attempts: [attempt(1, "passed", longBuild, { effectiveRole: NEXT_ASTRA("builder"), completedAt: iso(30 * MIN) })] },
        { stageId: "check", attempts: [attempt(1, "running", longCheck, { effectiveRole: NEXT_ASTRA("verifier"), startedAt: iso(25 * MIN), activatedBy: { stageId: "build", attempt: 1, edge: "pass" } })] },
      ],
      { stageId: "check", state: "running", input: null, activatedBy: null }),
  );
  Object.assign(window, { engineNextFixture: {
    /** Verify and Merge move to Opus, and Build to a model with no glyph, as accepted override-stage calls write them. */
    override() {
      for (const entry of engineNextPipelines[0]!.stages) {
        const roleId = entry.role?.roleId ?? "builder";
        entry.effectiveRole = (entry.id === "build" ? NEXT_PLAIN(roleId) : NEXT_OPUS(roleId)) as never;
      }
      window.dispatchEvent(new Event("llv:pipelines-changed"));
    },
  } });
}


/* t-search: implement → review (review loop) → verify → merge, with verify's fail edge back to implement. */
const searchImpl1 = add(conversation("search-impl-1", "Keep the old index serving until the new one answers", { mtime: now - 180 * MIN }));
const searchImpl2 = add(conversation("search-impl-2", "Swap the alias only after the warm-up query returns", { mtime: now - 70 * MIN, engine: "claude" }));
const searchRev = add(conversation("search-rev", "Review the warm-up gate", { mtime: now - 41 * MIN, engine: "codex", model: "gpt-5.6" }));
const searchVer1 = add(conversation("search-ver-1", "Results empty for 40 s after the swap", { mtime: now - 90 * MIN }));
const searchVer2 = add(conversation("search-ver-2", "Re-running the rebuild with traffic", working({ plan: { current: "Re-running the rebuild with traffic" } })));
const exportSource = FROM_CONVERSATION
  ? add(conversation("csv-export", L("CSV export retry and streaming writes", "Повтор експорту CSV і потоковий запис"), { mtime: now - 11 * MIN, cwd: "/repo/atlas" }))
  : null;

if (FEED_FAILURES) { searchVer2.engine = "codex"; searchVer2.fmt = "codex"; }
const roleAvatarAgent = ROLE_AVATARS ? add(conversation("ra-agent", L("Why the search results went empty", "Чому результати пошуку зникли"), { mtime: now - 20 * MIN })) : null;
/* `&stage-switch`: the running verify conversation carries its stage membership, as a launched stage does,
   so its runtime pill moves the attempt through the pipeline. */
if (new URLSearchParams(location.search).has("stage-switch")) {
  searchVer2.durableLineage = { kind: "spawn", role: "verifier", parentConversationId: null, reviewsConversationId: null,
    memberships: [{ kind: "pipeline", containerId: "p-search", role: "verifier", slot: "verify", stageId: "verify", stageOrder: 2, round: null, parentConversationId: null }] };
}
/** The runtime snapshot `&runtime=structured` answers: the verify conversation on a structured host, mid-turn. */
let snapshotReads = 0;
function structuredSnapshot() {
  snapshotReads += 1;
  return {
    schemaVersion: 1, snapshotSeq: isolation ? 0 : snapshotReads, retentionFloorSeq: 0, structuredHostsEnabled: true, runtime: { hostEpoch: 1, health: "ready" }, filesRevision: 1,
    sessions: isolation?.sessions ?? [{
      conversationId: searchVer2.conversationId, sessionKey: { engine: "claude", sessionId: "search-ver-2-session" }, hostKind: "claude-broker", host: "hosted",
      turn: FEED_RELOAD ? "idle" : FEED_CONTINUITY && feedContinuityStep >= 2 ? "unknown" : "running", provenance: "structured", revision: snapshotReads, attentionIds: [], recentReceipts: [], accountId: "default",
      ...(FEED_RELOAD ? { liveTurn: { turnId: "reload-turn", text: "", items: Array.from({ length: 12 }, (_, index) => ({
        itemId: `reload-reply-${index}`, text: reloadReply(index), phase: "awaiting-echo" as const,
        startedAt: iso(7_200 - index * 60), completedAt: iso(7_200 - index * 60),
      })) } } : FEED_CONTINUITY ? { liveTurn: feedContinuityStep === 2 ? null : {
        turnId: "continuity-turn", text: continuousAnswer, items: [{ itemId: feedContinuityStep ? "continuity-answer" : null,
          text: continuousAnswer, phase: feedContinuityStep ? "awaiting-echo" : "streaming",
          startedAt: iso(60), completedAt: feedContinuityStep ? iso(59) : null },
          ...(feedContinuityStep ? Array.from({ length: 9 }, (_, index) => ({
            itemId: `continuity-tool-${index}`, text: "", phase: "awaiting-echo" as const, startedAt: iso(20 - index), completedAt: iso(20 - index),
            tool: { engine: "claude" as const, name: "Bash", args: { command: "pwd" }, status: "ok" as const },
          })) : [])],
      } } : {}),
      parentConversationId: null, flowId: null, workflowId: null, cwd: "/repo", artifactPath: searchVer2.path,
      capabilities: { steer: false, structuredAttention: true }, activeTurnId: "turn-1", pendingReconfigure: null,
    }, ...(SEAT_NOISE || FIRST_MESSAGE || SEAT_HOST !== null ? [{
      conversationId: orchestrator.conversationId, sessionKey: { engine: orchestrator.engine, sessionId: `${orchestrator.name}-session` }, hostKind: orchestrator.engine === "codex" ? "codex-app-server" : "claude-broker", host: "hosted",
      turn: SEAT_HOST_IDLE === null ? "running" : "idle", provenance: "structured", revision: 1, attentionIds: [], recentReceipts: seatUndelivered(), accountId: "default",
      parentConversationId: null, flowId: null, workflowId: null, cwd: "/repo", artifactPath: orchestrator.path,
      capabilities: { steer: false, structuredAttention: true }, activeTurnId: SEAT_HOST_IDLE === null ? "turn-1" : null, pendingReconfigure: null,
    }] : []), ...(STREAMING || SEAT_UNDELIVERED ? files.filter((file) => file.activity === "live" && file.path !== searchVer2.path && (STREAMING || file === exportImpl)).map((file) => ({
      conversationId: file.conversationId, sessionKey: { engine: file.engine, sessionId: `${file.name}-session` }, hostKind: "claude-broker", host: "hosted",
      turn: "running", provenance: "structured", revision: 1, attentionIds: [], recentReceipts: [], accountId: "default",
      parentConversationId: null, flowId: null, workflowId: null, cwd: "/repo", artifactPath: file.path,
      capabilities: { steer: false, structuredAttention: true }, activeTurnId: "turn-1", pendingReconfigure: null,
    })) : [])],
    attentions: [], recentOperations: [], edges: [], flows: [], workflows: [], tasks: [], deployments: [],
  };
}
/* t-upload: an eight-stage chain, the UI builder working. */
const uploadPlan = add(conversation("upload-plan", "Plan: 8 MB chunks, resume token per file", { mtime: now - 8 * 60 * MIN }));
const uploadApi = add(conversation("upload-api", "Endpoint and resume token in place", { mtime: now - 6 * 60 * MIN, engine: "codex", model: "gpt-5.6" }));
const uploadRevApi = add(conversation("upload-rev-api", "Round 2 approved", { mtime: now - 4 * 60 * MIN, engine: "codex", model: "gpt-5.6" }));
const uploadUi = add(conversation("upload-ui", "Wiring the resume banner", working({ plan: { current: "Wiring the resume banner" } })));
/* `?paneid=ctx`: the lane's started stage conversations carry what real ones carry on their identity row, an effort
   tier and the context-window chip, so the Stages sheet's pane head has its longest ordinary row to hold. */
if (new URLSearchParams(location.search).get("paneid") === "ctx") {
  for (const file of [uploadPlan, uploadApi, uploadRevApi, uploadUi]) {
    Object.assign(file, { effort: "high", ctx: { usedTokens: 520_825, windowTokens: 1_000_000, pct: 52, confidence: "exact" } });
  }
  Object.assign(uploadPlan, { model: "claude-opus-5-5" });
  /* A round chip as well: the longest ordinary row, which wraps among its chips. */
  Object.assign(uploadApi, { continues: { conversationId: "conversation_upload-api-previous", path: null, round: 3 } });
}
/* t-export: two plain conversations. */
const exportImpl = add(conversation("export-impl", "Implementer: simplify the export settings", working({ plan: { current: "Writing the preset model" } })));
const exportExplore = add(conversation("export-explore", "Explorer: list every export toggle", { mtime: now - 120 * MIN, engine: "codex", model: "gpt-5.6" }));
const EXPORT_ASK_GIST = "Keep the per-format presets, or fold them into one «Export» button with an advanced drawer?";
if (ASKS_YOU) {
  Object.assign(exportExplore, {
    mtime: now - 7 * MIN,
    lastTurn: { startedAt: (now - 19 * MIN) * 1_000, endedAt: (now - 7 * MIN) * 1_000 },
    lastAssistantMessageAt: (now - 7 * MIN) * 1_000,
    operatorAsk: { id: `ask:${exportExplore.conversationId}:fixture`, messageAt: (now - 7 * MIN) * 1_000, gist: EXPORT_ASK_GIST },
    durableLineage: { kind: "spawn", role: "architect", parentConversationId: null, reviewsConversationId: null, memberships: [] },
  });
}
/* t-links: a simple chain parked on a decision. */
const linksImpl = add(conversation("links-impl", "Which of the two anchors should win?", { mtime: now - 17 * MIN, engine: "codex", model: "gpt-5.6", waitingInput: { since: now - 17 * MIN } }));
/* t-limits: build failed, the fail edge started diagnose, which needs a decision. */
const limitsBuild = add(conversation("limits-build", "Rate limited before the verdict", { mtime: now - 3 * 24 * 60 * MIN, engine: "codex", model: "gpt-5.6" }));
const limitsDiag = add(conversation("limits-diag", "Retry on another account, or wait for the reset?", { mtime: now - 3 * 24 * 60 * MIN + 20 * MIN }));
/* t-auth and t-pending: one conversation each. */
const authImpl = add(conversation("auth-impl", "Implementer: passkey sign-in", { mtime: now - 20 * 60 * MIN, engine: "codex", model: "gpt-5.6" }));
/* A transcript with nothing in it yet: its reader settles on the empty state. */
const pendingWorker = add(conversation("pending-worker", "Worker waiting for a seat", { mtime: now - 6 * MIN, size: 0 }));
/* t-attach: done by decision while its verify stage still runs; t-compact: completed. */
const attachBuild = add(conversation("attach-build", "Streams attachments in 256 KB chunks", { mtime: now - 13 * 60 * MIN, engine: "codex", model: "gpt-5.6" }));
const attachVerify = add(conversation("attach-verify", "Re-running the phone matrix", working({ plan: { current: "Re-running the phone matrix" } })));
/* Aged out of the scheme window: its stage chip must still open it, by identity. */
const compactBuild = conversation("compact-build", "Folded finished stages into one row", { mtime: now - 3 * 24 * 60 * MIN });
const compactRev = add(conversation("compact-rev", "Approved", { mtime: now - 2 * 24 * 60 * MIN - 90 * MIN, engine: "codex", model: "gpt-5.6" }));
const compactVer = add(conversation("compact-ver", "Board frames match at five widths", { mtime: now - 2 * 24 * 60 * MIN }));
/* The project's orchestrator: seated above the board, and, as in production,
   also a conversation on it ("Not on a task" here). Its one composer is the
   seat's. */
const orchestrator = add(conversation("orchestrator", "Orchestrator for atlas", working({
  plan: { current: "Watching the search fix" },
  ...(SEAT_HEAD ? { model: "claude-opus-4-5-1m", ctx: { usedTokens: 520_825, windowTokens: 1_000_000, pct: 52, confidence: "exact" } } : {}),
})));
const SEAT_HOST_IDLE = SEAT_HOST === null || SEAT_HOST === "running" ? null : Number(SEAT_HOST);
if (SEAT_HOST_IDLE !== null) {
  Object.assign(orchestrator, {
    activity: "idle", proc: "running", pid: 5_900, mtime: now - SEAT_HOST_IDLE,
    lastTurn: { startedAt: (now - SEAT_HOST_IDLE - 400) * 1_000, endedAt: (now - SEAT_HOST_IDLE) * 1_000 },
    authoritativeTurn: { state: "terminal", source: "lifecycle", terminalAt: iso(SEAT_HOST_IDLE), terminalKind: "completed" },
  });
}

/* `&undelivered=N` (2026-10-11): the seat's composer holds N sends the host refused, the newest one
   with its arrival unconfirmed, so the undelivered chip and its list can be measured in the seat; and
   t-export's implementer runs on a structured host mid-turn, so its agent window shows the agent's
   controls in the composer's bottom row. */
const SEAT_UNDELIVERED = Math.max(0, Number(new URLSearchParams(location.search).get("undelivered") ?? 0));
const SEAT_UNDELIVERED_TEXT = [
  "Check why the search lane has been stuck for two hours.",
  "One more: the composer prototypes are needed today.",
  "Something broke again after the deploy, look at the logs.",
];
let seatUndeliveredReceipts: Record<string, unknown>[] | null = null;
function seatUndelivered(): Record<string, unknown>[] {
  return seatUndeliveredReceipts ??= Array.from({ length: SEAT_UNDELIVERED }, (_, index) => {
    const unconfirmed = index === SEAT_UNDELIVERED - 1 && SEAT_UNDELIVERED > 1;
    return {
      operationId: `seat-undelivered-${index}`, idempotencyKey: `seat-undelivered-key-${index}`, conversationId: orchestrator.conversationId,
      kind: "send", status: unconfirmed ? "uncertain" : "failed", text: SEAT_UNDELIVERED_TEXT[index % SEAT_UNDELIVERED_TEXT.length],
      at: iso(300 - index * 60), admittedAt: iso(320 - index * 60), revision: 1,
      ...(unconfirmed ? { resend: "verify-first", reason: "recipient evidence unavailable" } : { reason: "dead-host" }),
    };
  });
}

/* The seat-panel noise cases (docs/design/seat-panel-noise.md). The launch facts are what the board's
   projection hands the panel: a launch the runtime is still recovering carries no reason, a stopped one
   carries it with `recoveryStopped`. The raw recovery envelope rides in `error` on the pending cases on
   purpose: the chip must not print it whatever the projection did. */
const SEAT_MANDATE = "Keep the project moving. Read the board before every decision, keep every lane owned, and report what changed.";
const SEAT_ENVELOPE = `structured launch recovery: ${JSON.stringify({ phase: "uncertain", startedAt: 1, checks: 2, nextTryAt: 2, reason: "the host has not answered yet" })}`;
const SEAT_LAUNCH_ID = "launch-seat-noise";
const SEAT_TASK_ID = "3f6b1c2e-8d4a-4e75-cf10-5c7d2b9e0f41";
const SEAT_SHELL = "ls -d /workspace/demo/projects/atlas-pipeline-9c1d2e3f && git -C /workspace/demo/projects/atlas-pipeline-9c1d2e3f status --short --branch";
function seatLaunch(over: Record<string, unknown>) {
  return {
    launchId: SEAT_LAUNCH_ID, clientAttemptId: null, accountId: null, conversationId: orchestrator.conversationId, generation: 1,
    state: "reconciling", initialMessage: "queued", retrySafe: false, error: null,
    admittedAt: (now - 90) * 1_000, promptAt: (now - 90) * 1_000, promptImages: 0,
    mandate: { kind: "version", version: 1 }, prompt: SEAT_MANDATE,
    ...over,
  };
}
function seatOn(engine: "claude" | "codex", model: string, effort: string, tag: string) {
  Object.assign(orchestrator, {
    engine, fmt: engine, root: engine === "codex" ? "codex-sessions" : "claude-projects", model, effort,
    conversationId: `conversation_seat_${tag}`, path: `/repo/seat-${tag}.jsonl`, name: `seat-${tag}.jsonl`,
    spawn: undefined, activityReason: undefined, size: 2_048,
  });
}
if (SEAT_NOISE) {
  const launchWindow = (facts: Record<string, unknown>) => Object.assign(orchestrator, {
    path: `spawn:${SEAT_LAUNCH_ID}`, name: `spawn:${SEAT_LAUNCH_ID}`, size: 0, activityReason: "structured_spawn_reconciling", spawn: facts,
  });
  if (NOISE_CASE === "i") { seatOn("claude", "opus", "high", "i"); launchWindow(seatLaunch({ error: SEAT_ENVELOPE })); }
  else if (NOISE_CASE === "ii") seatOn("claude", "opus", "high", "ii");
  else if (NOISE_CASE === "iii") {
    seatOn("claude", "opus", "high", "iii");
    launchWindow(seatLaunch({ state: "failed", initialMessage: "failed", retrySafe: true, recoveryStopped: true, error: "the host has not answered yet" }));
  }
  else if (NOISE_CASE === "iv") seatOn("codex", "gpt-5.6-sol", "low", "iv-old");
  else if (NOISE_CASE === "v") seatOn("codex", "gpt-5.6-sol", "high", "v");
}
/* The first-message cases (p: a plain spawn's prompt, s: a seat's mandate with Confirm pressed, f: a failed launch).
   The raw recovery envelope rides in `error` on every pending step on purpose: the window must not print it. The
   window is the orchestrator's, whose LogFeed is the one every conversation renders. */
const FM_PROMPT = "Fix the failing export test. The pinned task is in the card.";
// A hand-over case deliberately delivers the reply before its provenance.
const FM_HANDOVER = new URLSearchParams(location.search).get("handover");
const FM_ENGINE = new URLSearchParams(location.search).get("engine") === "codex" ? "codex" : "claude";
let releaseFirstMessageEvidence: () => void = () => undefined;
const fmEvidenceGate = new Promise<void>((resolve) => { releaseFirstMessageEvidence = resolve; });
const FM_LAUNCH_ID = "launch-first-message";
const FM_CONVERSATION_ID = "conversation_first_message";
const fmText = () => (FM_SEAT ? SEAT_MANDATE : FM_PROMPT);
// Include the runtime role prefix; the DOM suite composes its resolved role.
const fmDeliveredText = () => FM_HANDOVER
  ? `${ROLE_DEFAULTS.find((role) => role.id === "orchestrator")!.promptScaffold}\n\n${orchestratorMandateForDelivery(fmText())}`
  : fmText();
const fm = { step: 0, confirmed: false, posts: [] as Array<Record<string, unknown>> };
function fmApply() {
  const launch = (over: Record<string, unknown>) => seatLaunch({
    launchId: FM_LAUNCH_ID, conversationId: FM_CONVERSATION_ID, error: SEAT_ENVELOPE, prompt: fmText(), promptEcho: fmText(),
    ...(FM_SEAT ? {} : { mandate: undefined }), ...over,
  });
  const window_ = (facts: Record<string, unknown>) => Object.assign(orchestrator, {
    engine: FM_ENGINE, fmt: FM_ENGINE, root: FM_ENGINE === "codex" ? "codex-sessions" : "claude-projects", model: FM_ENGINE === "codex" ? "gpt-6.1" : "opus", effort: "high", conversationId: FM_CONVERSATION_ID, generation: 1, spawnOrigin: "viewer", launch: undefined,
    path: `spawn:${FM_LAUNCH_ID}`, name: `spawn:${FM_LAUNCH_ID}`, size: 0, activityReason: "structured_spawn_reconciling", spawn: facts,
  });
  /* The scanned row: the server's live-adoption signal is `launch`, the spawn placeholder is gone. */
  const adopted = (facts: Record<string, unknown> | undefined) => Object.assign(orchestrator, {
    path: "/repo/first-message.jsonl", name: "first-message.jsonl", size: 2_048, activityReason: undefined, spawn: undefined, launch: facts,
    lastAssistantMessageAt: fm.step >= (FM_HANDOVER ? 2 : 3) ? (now - 20) * 1_000 : null,
    sessionStartedAt: iso(60), lastTurn: { startedAt: (now - 60) * 1_000, endedAt: null },
  });
  if (FM_CASE === "f") {
    window_(launch({ state: "failed", initialMessage: "failed", retrySafe: true, error: "runtime host unavailable" }));
    return;
  }
  const retired = { prompt: undefined, promptAt: undefined, promptImages: undefined, mandate: undefined };
  if (fm.step === 0) window_(launch({}));
  else if (fm.step === 1) window_(launch({ state: "recovered", initialMessage: "delivered", deliveredAt: Date.now() }));
  else if (fm.step === 2 && FM_HANDOVER === "answered") adopted(undefined);
  else if (fm.step === 2) adopted(launch({ state: "recovered", initialMessage: "delivered", deliveredAt: Date.now(), ...retired }));
  else adopted(undefined);
}
if (FIRST_MESSAGE && !FM_SEAT) fmApply();
if (VOICE && new URLSearchParams(location.search).get("engine") === "codex") seatOn("codex", "gpt-5.6-sol", "high", "voice");
/* K4b: the merge task's implementer, and a spike closed on the board. */
const mergeImpl = EDITING ? add(conversation("merge-impl", "Implementer: merge the queue adapter", { mtime: now - 26 * 60 * MIN })) : null;
const oldSpike = EDITING ? add(conversation("old-spike", "Spike: a virtualized Done column", { mtime: now - 5 * 24 * 60 * MIN })) : null;
/* K4b: the release task's own worker beside the seat. Since #1841 a task that
   holds the seat and nothing else draws no card; this one keeps its card. */
const seatNotes = EDITING ? add(conversation("seat-notes", "Drafting the release notes", { mtime: now - 40 * MIN })) : null;
/* K5a: a helper conversation the search builder brought in, and a review that took five rounds. */
/* #1820's two other projects. Working evidence is the one the board's «N
   working» counter reads: a live transcript whose turn never closed. */
const ledgerBuild = OVERVIEW_SCOPE ? add(conversation("ledger-build", "Reconciling the ledger export", { project: LEDGER, ...working({ plan: { current: "Reconciling the ledger export" } }) })) : null;
const ledgerQuiet = OVERVIEW_SCOPE ? add(conversation("ledger-quiet", "Archived last quarter", { project: LEDGER, mtime: now - 4 * 60 * MIN, lastTurn: { startedAt: (now - 5 * 60 * MIN) * 1_000, endedAt: (now - 4 * 60 * MIN) * 1_000 } })) : null;
const meshAsk = OVERVIEW_SCOPE ? add(conversation("mesh-ask", "Which of the two meshes keeps the old ids?", { project: MESH, engine: "codex", model: "gpt-5.6", mtime: now - 11 * MIN, waitingInput: { since: now - 11 * MIN } })) : null;
const meshQuiet = OVERVIEW_SCOPE ? add(conversation("mesh-quiet", "Wrote the migration notes", { project: MESH, mtime: now - 6 * 60 * MIN })) : null;
/* The left sidebar (docs/design/navigation-rewrite/README.md): `?rail=fleet` is the approved prototype's own fleet
   (`overviewFleet.fixture.ts`), and `?rail=few|many` fills the project list with invented
   projects in every state a row has (waiting on the operator, working, quiet, known to the catalog only, crowned,
   archived, a name longer than the row). */
const RAIL = new URLSearchParams(location.search).get("rail");
/* The states a frame of the default list cannot show: `copilot` signs a Copilot account in, `stale` ages the memory
   and Claude readings and fails the Codex read, `empty`, `loading` and `unreachable` are the list's own three notices. */
// Hold only the requested imports. Release runs the real loader, including
// after a refusal. Each browser context owns a fresh set of parts.
const holdPanels = new URLSearchParams(location.search).has("holdPanels");
if (holdPanels) {
  for (const part of [accountPanel, telegramBody, previewBody]) {
    const load = part.load;
    Object.assign(part, createPart(async () => {
      document.body.dataset.waitingPart = "";
      await new Promise<void>((resolve, reject) => {
        window.addEventListener("answer-part", (event) => {
          delete document.body.dataset.waitingPart;
          if ((event as CustomEvent).detail) resolve();
          else reject(new Error("offline"));
        }, { once: true });
      });
      return load();
    }));
  }
  window.addEventListener("open-files", () => {
    const siblings = ["one", "two", "three"].map((name) => ({ path: `/work/${name}.txt` }));
    openArtifactPreview(siblings[0]!.path, undefined, { siblings });
  });
}
const RAIL_STATE = RAIL ? new URLSearchParams(location.search).get("railstate") : null;
const railCatalog: { project: string; displayName: string; conversations: number; smt: number }[] = [];
/* `&railtwins`: two projects of one name, so each says where it lives. */
const RAIL_TWINS = new URLSearchParams(location.search).has("railtwins");
const RAIL_LONG = "northwind-customer-data-platform-migration";
const FLEET = RAIL === "fleet";
if (RAIL && !FLEET) {
  const named = (project: string, displayName: string, conversations: number, age: number) => railCatalog.push({ project, displayName, conversations, smt: now - age });
  const talk = (id: string, project: string, title: string, over: Record<string, unknown> = {}) => add(conversation(`rail-${id}`, title, { project, projectName: railCatalog.find((entry) => entry.project === project)?.displayName, ...over }));
  named(MESH, "River Mesh", 9, 11 * MIN);
  named(LEDGER, "Acme Ledger", 31, 30);
  named("harbor-docs", "Harbor Docs", 14, 3 * 60 * MIN);
  named(RAIL_LONG, L("Northwind customer data platform migration", "Міграція платформи клієнтських даних Northwind"), 58, 2 * MIN);
  named("paper-kite", "Paper Kite", 12, 6 * 24 * 60 * MIN);
  talk("mesh-ask", MESH, L("Which of the two meshes keeps the old ids?", "Яка з двох сіток зберігає старі ідентифікатори?"), { engine: "codex", model: "gpt-5.6", mtime: now - 11 * MIN, waitingInput: { since: now - 11 * MIN } });
  talk("mesh-quiet", MESH, "Wrote the migration notes", { mtime: now - 6 * 60 * MIN });
  talk("ledger-build", LEDGER, "Reconciling the ledger export", working({ pid: 4_511 }));
  talk("ledger-review", LEDGER, "Reviewing the bank file parser", working({ pid: 4_512, engine: "codex", model: "gpt-5.6" }));
  talk("ledger-ask", LEDGER, L("Ship the export with the rounding fix or without it?", "Випускати експорт з виправленням округлення чи без нього?"), { mtime: now - 4 * MIN, waitingInput: { since: now - 4 * MIN } });
  talk("harbor-quiet", "harbor-docs", "Indexed the handbook", { mtime: now - 3 * 60 * MIN });
  talk("northwind-build", RAIL_LONG, "Copying the customer tables", working({ pid: 4_513, mtime: now - 2 * MIN }));
  if (RAIL === "many" || RAIL === "fourteen") {
    const quiet: [string, string, number, number][] = [
      ["tidal-forecast", "Tidal Forecast", 22, 40 * MIN], ["lantern-api", "Lantern API", 47, 95 * MIN], ["copper-relay", "Copper Relay", 6, 5 * 60 * MIN],
      ["marble-index", "Marble Index", 19, 9 * 60 * MIN], ["delta-sync", "Delta Sync", 103, 26 * 60 * MIN], ["ember-cli", "Ember CLI", 8, 2 * 24 * 60 * MIN],
      ["juniper-mail", "Juniper Mail", 15, 3 * 24 * 60 * MIN], ["slate-board", "Slate Board", 4, 5 * 24 * 60 * MIN], ["willow-auth", "Willow Auth", 27, 8 * 24 * 60 * MIN],
      ["onyx-queue", "Onyx Queue", 11, 12 * 24 * 60 * MIN], ["quiet-orchard", "Quiet Orchard", 3, 20 * 24 * 60 * MIN], ["birch-notes", "Birch Notes", 7, 31 * 24 * 60 * MIN],
    ];
    for (const [project, displayName, conversations, age] of RAIL === "many" ? quiet : quiet.slice(0, 8)) named(project, RAIL_TWINS && project === "juniper-mail" ? "Slate Board" : displayName, conversations, age);
    talk("tidal-build", "tidal-forecast", "Fitting the harbour gauge model", working({ pid: 4_514, mtime: now - 40 }));
    talk("lantern-ask", "lantern-api", L("Keep the v1 routes for another release?", "Залишити маршрути v1 ще на один випуск?"), { engine: "codex", model: "gpt-5.6", mtime: now - 95 * MIN, waitingInput: { since: now - 95 * MIN } });
    localStorage.setItem("llvArchivedProjects", JSON.stringify(["quiet-orchard", "birch-notes"]));
  } else if (new URLSearchParams(location.search).has("railarchive")) {
    /* `&railarchive`: the short list with two archived projects under it, so the filter offers the archive. */
    named("quiet-orchard", "Quiet Orchard", 3, 20 * 24 * 60 * MIN);
    named("birch-notes", "Birch Notes", 7, 31 * 24 * 60 * MIN);
    localStorage.setItem("llvArchivedProjects", JSON.stringify(["quiet-orchard", "birch-notes"]));
  } else localStorage.removeItem("llvArchivedProjects");
}
/* A project row's menu (docs/design/project-rail-context-menu/README.md): the names chosen through it and the
   server's archive shelf, which /api/projects/settings writes and /api/files reads back, as the routes do. */
const railNames = new Map<string, string | null>();
const railShelf = new Set<string>();
/* `&railforms`: a form waits for the operator in River Mesh and in Lantern API. `railAsk` names the projects that ask
   from now on, one name for each form, `railWork` gives a project the latest work, and both tell the page that its
   files changed. */
let railForms = new URLSearchParams(location.search).has("railforms") ? [MESH, "lantern-api"] : [];
if (RAIL) Object.assign(window, {
  railAsk: (projects: string[]) => { railForms = projects; window.dispatchEvent(new Event("llv:files-changed")); },
  railWork: (project: string) => { railCatalog.find((entry) => entry.project === project)!.smt = now; window.dispatchEvent(new Event("llv:files-changed")); },
});
const railNamed = (project: string, fallback: string | undefined) => railNames.get(project) ?? fallback;

const searchHelper = PIPELINES ? add(conversation("search-helper", "Helper: profile the index warm-up", { mtime: now - 50 * MIN })) : null;
const roundsBuild = PIPELINES ? add(conversation("rounds-build", "Builder: rework the retry banner", { mtime: now - 3 * 60 * MIN })) : null;
const roundsReview = PIPELINES ? add(conversation("rounds-review", "Reviewer: fifth pass on the retry banner", working({ plan: { current: "Reading the fifth revision" } }))) : null;
/* K5b: the conversation the release-notes Review gets when it starts during a save. */
const searchRevFirst = STAGES ? add(conversation("search-rev-1", "Round 2 approved", { mtime: now - 120 * MIN, engine: "codex", model: "gpt-5.6" })) : null;
const exportReview = LOOSE ? add(conversation("export-review", "Reviewer: two presets share a name", { mtime: now - 12 * MIN, engine: "codex", model: "gpt-5.6" })) : null;
/* Two conversations the plain catalog never carries: only a scope pinned to one of them admits its row. */
const coldLinkRows: FileEntry[] = COLD_LINK ? [
  add(conversation("cold-link-first", L("Cold link: the first conversation", "Холодне посилання: перша розмова"), { mtime: now - 40 * MIN })),
  add(conversation("cold-link-second", L("Cold link: the second conversation", "Холодне посилання: друга розмова"), { mtime: now - 25 * MIN })),
] : [];
const linksReview = STAGES ? add(conversation("links-review", "Reviewer: both anchors against the published notes", working({ engine: "codex", model: "gpt-5.6", plan: { current: "Reading the published notes" } }))) : null;

/* #1765: each of the five pipelines on t-many gets its own pair of stages and
   its own conversations, so no row borrows another's identity. */
const manyStages = (critique: string, fix: string) => [stage(critique, "reviewer", fix), stage(fix, "builder", null)];
/* The compact card menu: `&lanes=N` puts N more running pipelines on t-many,
   so the list of a card's pipelines is read past the one page it fits on. */
const MORE_LANES = MANY ? Number(new URLSearchParams(location.search).get("lanes") ?? 0) : 0;
const manyPipelines: Pipeline[] = MANY ? ([
  ["p-many-pills", "Name every pipeline row on a task card", "running", null, ["critique", "fix"]],
  ["p-many-drawers", "Remove the legacy drawers under the board columns", "running", null, ["diagnose", "cut"]],
  ["p-many-pill", "Take the floating waiting pill out of the corner", "completed", 40, ["critique", "fix"]],
  ["p-many-collapse", "Fold the completed pipelines of a task behind their count", "completed", 6 * 60, ["review-plan", "apply"]],
  ["p-many-report", "Read a stage report as role, outcome and age", "completed", 26 * 60, ["critique", "repair"]],
  ...Array.from({ length: MORE_LANES }, (_, index) => [`p-many-more-${index + 1}`, index % 2 ? "Fold the completed pipelines of a task behind their count" : "Remove the legacy drawers under the board columns", "running", null, ["critique", "fix"]] as const),
] as const).map(([id, task, state, closedAgo, [first, second]]) => {
  const opened = add(conversation(`${id}-1`, `Opened ${task}`, { mtime: now - 90 * MIN, engine: "codex", model: "gpt-5.6" }));
  const closing = add(conversation(`${id}-2`, `Finished ${task}`, state === "running"
    ? working({ plan: { current: task } })
    : { mtime: now - 30 * MIN }));
  return pipeline(id, task, "t-many", state, manyStages(first, second), [
    { stageId: first, attempts: [attempt(1, "passed", opened, { startedAt: iso(120 * MIN) })] },
    { stageId: second, attempts: [attempt(1, state === "running" ? "running" : "passed", closing, { startedAt: iso(80 * MIN), activatedBy: { stageId: first, attempt: 1, edge: "pass" } })] },
  ], state === "running" ? { stageId: second, state: "running", input: null, activatedBy: null } : null, {
    closedAt: closedAgo === null ? null : iso(closedAgo * MIN),
    /* The last completed pipeline carries a stage report: role, outcome, age —
       and no conversation id anywhere on the card. */
    /* Its PR (#2150 below) was opened while it ran: a settled lane keeps only
       the head's PRs from its own lifetime (#2059), so it starts before them. */
    ...(id === "p-many-report"
      ? { createdAt: iso(28 * 60 * MIN), stageReports: [{ seq: 1, at: iso(30 * MIN), actor: { kind: "agent", role: "builder", conversationId: closing.conversationId }, stageId: second, attempt: 1, status: "pass", findings: 0, replaces: null, summary: "Read the line as words." }] }
      : {}),
  });
}) : [];

/* #1743. `role()` gives every stage the engine default; these stages name their
   own engine, model and effort, and their attempts record what actually ran. */
const runRole = (roleId: string, engine: string, model: string, effort: string) =>
  ({ roleId, engine, model, effort, access: "read-write", promptScaffold: null });
const marksStage = (id: string, roleId: string, next: string | null, engine: string, model: string, effort: string, over: Record<string, unknown> = {}) =>
  stage(id, roleId, next, { effectiveRole: runRole(roleId, engine, model, effort), ...over });

const marksPipelines: Pipeline[] = MARKS ? (() => {
  const conv = (id: string, title: string, over: Record<string, unknown> = {}) => add(conversation(id, title, over));
  const plan = conv("marks-plan", "Plan the retry banner", { mtime: now - 300 * MIN, model: "fable" });
  const build1 = conv("marks-build-1", "First pass at the banner", { mtime: now - 260 * MIN, model: "sonnet" });
  const build2 = conv("marks-build-2", "Second pass after the first critique", { mtime: now - 180 * MIN, model: "sonnet" });
  const build3 = conv("marks-build-3", "Third pass after the second critique", working({ model: "sonnet", plan: { current: "Rewriting the banner copy" } }));
  const crit1 = conv("marks-crit-1", "Sent it back: the banner hides the retry", { mtime: now - 220 * MIN });
  const crit2 = conv("marks-crit-2", "Sent it back again: still no count", { mtime: now - 140 * MIN });
  const spentBuild = conv("marks-spent-build", "Reworked the limit notice", { mtime: now - 90 * MIN });
  const spentRev = conv("marks-spent-rev", "Out of returns", { mtime: now - 40 * MIN, engine: "codex", model: "gpt-6-astra" });
  return [
    /* The fail edge fired twice of three: a circled 2 on the arrow, one return left. */
    pipeline("p-marks", "Rework the retry banner until the critique passes", "t-marks", "running", [
      marksStage("plan", "architect", "build", "claude", "fable", "low"),
      /* Edited to Codex after it last ran on Claude: the node keeps the launched
         values and marks that the next attempt differs. */
      marksStage("build", "builder", "critique", "codex", "gpt-5.6-terra", "medium"),
      marksStage("critique", "architect", "verify", "claude", "opus", "high", { onFail: { to: "build", maxRounds: 3 } }),
      marksStage("verify", "verifier", "ship", "codex", "gpt-6-astra", "xhigh"),
      /* Never started: its configuration reads as configuration, muted. */
      marksStage("ship", "cleaner", null, "claude", "claude-opus-5-20260101-preview", "max"),
    ], [
      { stageId: "plan", attempts: [attempt(1, "passed", plan, { effectiveRole: runRole("architect", "claude", "fable", "low"), startedAt: iso(300 * MIN) })] },
      { stageId: "build", attempts: [
        attempt(1, "passed", build1, { effectiveRole: runRole("builder", "claude", "sonnet", "medium"), startedAt: iso(260 * MIN), activatedBy: { stageId: "plan", attempt: 1, edge: "pass" } }),
        attempt(2, "passed", build2, { effectiveRole: runRole("builder", "claude", "sonnet", "medium"), startedAt: iso(200 * MIN), activatedBy: { stageId: "critique", attempt: 1, edge: "fail" } }),
        attempt(3, "running", build3, { effectiveRole: runRole("builder", "claude", "sonnet", "medium"), startedAt: iso(120 * MIN), activatedBy: { stageId: "critique", attempt: 2, edge: "fail" } }),
      ] },
      { stageId: "critique", attempts: [
        attempt(1, "failed", crit1, { effectiveRole: runRole("architect", "claude", "opus", "high"), startedAt: iso(220 * MIN), activatedBy: { stageId: "build", attempt: 1, edge: "pass" } }),
        attempt(2, "failed", crit2, { effectiveRole: runRole("architect", "claude", "opus", "high"), startedAt: iso(140 * MIN), activatedBy: { stageId: "build", attempt: 2, edge: "pass" } }),
      ] },
    ], { stageId: "build", state: "running", input: null, activatedBy: null }),
    /* The same edge with nothing left: two of two used, drawn as exhausted. */
    pipeline("p-marks-spent", "Show the account limit reset on the card", "t-marks", "running", [
      marksStage("fix", "builder", "review", "claude", "opus", "max"),
      marksStage("review", "verifier", null, "codex", "gpt-6-astra", "xhigh", { onFail: { to: "fix", maxRounds: 2 } }),
    ], [
      { stageId: "fix", attempts: [
        attempt(1, "passed", spentBuild, { effectiveRole: runRole("builder", "claude", "opus", "max"), startedAt: iso(90 * MIN) }),
        attempt(2, "passed", spentBuild, { effectiveRole: runRole("builder", "claude", "opus", "max"), startedAt: iso(70 * MIN), activatedBy: { stageId: "review", attempt: 1, edge: "fail" } }),
        attempt(3, "running", spentBuild, { effectiveRole: runRole("builder", "claude", "opus", "max"), startedAt: iso(50 * MIN), activatedBy: { stageId: "review", attempt: 2, edge: "fail" } }),
      ] },
      { stageId: "review", attempts: [
        attempt(1, "failed", spentRev, { effectiveRole: runRole("verifier", "codex", "gpt-6-astra", "xhigh"), startedAt: iso(80 * MIN), activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } }),
        attempt(2, "failed", spentRev, { effectiveRole: runRole("verifier", "codex", "gpt-6-astra", "xhigh"), startedAt: iso(60 * MIN), activatedBy: { stageId: "fix", attempt: 2, edge: "pass" } }),
      ] },
    ], { stageId: "fix", state: "running", input: null, activatedBy: null }),
  ];
})() : [];

/* One stage per model, each named by the role it plays, as a real lane names
   it ("Design", "Build"), so the glyph is the only thing on a pill that says
   which model runs it. Stage ids are unique across the nine, so one draft can
   hold them all. [stage id, model kind, role, engine, model, lane title]. */
const GLYPH_MODELS = [
  ["design", "opus", "architect", "claude", "opus", L("Lay out the export dialog", "Спроєктувати діалог експорту")],
  ["build", "fable", "builder", "claude", "fable", L("Build the export dialog", "Зібрати діалог експорту")],
  ["docs", "sonnet", "builder", "claude", "sonnet", L("Write the export guide", "Написати посібник з експорту")],
  ["tidy", "haiku", "cleaner", "claude", "haiku", L("Tidy the export module", "Прибрати модуль експорту")],
  ["verify", "sol", "verifier", "codex", "gpt-6-sol", L("Verify the export on a large board", "Перевірити експорт на великій дошці")],
  ["critique", "astra", "architect", "codex", "gpt-6-astra", L("Critique the export flow", "Покритикувати процес експорту")],
  ["migrate", "terra", "builder", "codex", "gpt-5.6-terra", L("Migrate the saved exports", "Перенести збережені експорти")],
  ["test", "luna", "verifier", "codex", "gpt-6-luna", L("Test the export on a phone", "Протестувати експорт на телефоні")],
  ["fix", "other-model", "builder", "codex", "gpt-5.5", L("Fix the export's file name", "Виправити назву файлу експорту")],
] as const;
const glyphPipelines: Pipeline[] = GLYPHS ? (() => {
  type Entry = (typeof GLYPH_MODELS)[number];
  const entry = (id: string) => GLYPH_MODELS.find(([stageId]) => stageId === id)!;
  const chain = (models: ReadonlyArray<Entry>) => models.map(([id, , roleId, engine, model], index) =>
    marksStage(id, roleId, models[index + 1]?.[0] ?? null, engine, model, "high"));
  const ran = (id: string, state: string, ago: number, over: Record<string, unknown> = {}, file: FileEntry | null = null) => {
    const [, , roleId, engine, model] = entry(id);
    return { stageId: id, attempts: [attempt(1, state, file, { effectiveRole: runRole(roleId, engine, model, "high"), startedAt: iso(ago * MIN), ...over })] };
  };
  const done = (ago: number) => ({ completedAt: iso((ago - 6) * MIN) });
  const lane = (ids: string[]) => chain(ids.map(entry));
  /* A glyph moves only while its stage's agent works
     (docs/design/model-icon-motion-brief.md), so every stage at work has one. */
  const agentAt = (id: string, name: string, title: string) => {
    const [, , , engine, model] = entry(id);
    return add(conversation(name, title, { model, ...(engine === "codex" ? { engine, root: "codex-sessions", fmt: "codex" } : {}), ...working() }));
  };
  return [
    /* Every model at work: a lane runs one stage at a time, so one lane each. */
    ...GLYPH_MODELS.map((model, index) => {
      const [id, , , , , title] = model;
      return pipeline(`p-glyph-${model[1]}`, title, "t-glyphs-run", "running", chain([model]),
        [ran(id, "running", 30 - index, {}, agentAt(id, `glyphs-run-${id}`, title))], { stageId: id, state: "running", input: null, activatedBy: null }, { createdAt: iso((40 - index) * MIN) });
    }),
    /* A draft: nine stages configured, none started, each waiting on its model. */
    pipeline("p-glyphs-wait", L("Plan the export release", "Спланувати випуск експорту"), "t-glyphs", "draft", chain(GLYPH_MODELS),
      [], { stageId: "design", state: "pending", input: null, activatedBy: null }, { createdAt: iso(20 * MIN) }),
    /* Passed, passed, failed, waiting on the operator, not yet run. */
    pipeline("p-glyphs-settled", L("Ship the export dialog", "Випустити діалог експорту"), "t-glyphs", "needs_decision", lane(["design", "build", "critique", "verify", "tidy"]),
      [ran("design", "passed", 90, done(90)), ran("build", "passed", 70, done(70)), ran("critique", "failed", 50, done(50)), ran("verify", "needs_decision", 30)],
      { stageId: "verify", state: "needs_decision", input: null, activatedBy: null }, { createdAt: iso(100 * MIN) }),
    /* The other four models settled, the round ones among them: passed, passed,
       passed, failed, and the uncatalogued model not yet run. The lane waits on
       the operator after the failure. */
    pipeline("p-glyphs-settled-more", L("Ship the export guide", "Випустити посібник з експорту"), "t-glyphs", "needs_decision", lane(["docs", "tidy", "migrate", "test", "fix"]),
      [ran("docs", "passed", 120, done(120)), ran("tidy", "passed", 100, done(100)), ran("migrate", "passed", 80, done(80)), ran("test", "failed", 60, done(60))],
      { stageId: "test", state: "needs_decision", input: null, activatedBy: null }, { createdAt: iso(130 * MIN) }),
    /* The live states the old dot told apart by colour: a review stage at work,
       a stage landing its commit, and a passed stage whose conversation works again. */
    pipeline("p-glyphs-review", L("Review the export dialog", "Переглянути діалог експорту"), "t-glyphs-live", "running", [
      marksStage("build", "builder", "review", "claude", "fable", "high"),
      marksStage("review", "reviewer", null, "codex", "gpt-6-astra", "high"),
    ], [
      ran("build", "passed", 40, done(40)),
      { stageId: "review", attempts: [attempt(1, "running", agentAt("critique", "glyphs-review", "Reviewing the export dialog"), { effectiveRole: runRole("reviewer", "codex", "gpt-6-astra", "high"), startedAt: iso(20 * MIN) })] },
    ], { stageId: "review", state: "reviewing", input: null, activatedBy: null }, { createdAt: iso(50 * MIN) }),
    pipeline("p-glyphs-commit", L("Land the saved-export migration", "Завершити перенесення збережених експортів"), "t-glyphs-live", "running", lane(["migrate"]),
      [ran("migrate", "committing", 12)], { stageId: "migrate", state: "committing", input: null, activatedBy: null }, { createdAt: iso(30 * MIN) }),
    pipeline("p-glyphs-rework", L("Polish the export guide", "Відшліфувати посібник з експорту"), "t-glyphs-live", "running", lane(["design", "docs", "critique"]), [
      ran("design", "passed", 120, done(120)),
      /* Docs passed, and its conversation took more work after it did (#1744). */
      ran("docs", "passed", 100, done(100), add(conversation("glyphs-rework-docs", "Reworking the export guide", { model: "sonnet", ...working() }))),
      ran("critique", "running", 60, {}, agentAt("critique", "glyphs-rework-critique", "Critiquing the export guide")),
    ], { stageId: "critique", state: "running", input: null, activatedBy: null }, { createdAt: iso(130 * MIN) }),
  ];
})() : [];

/* [stage id = glyph kind, role, model, lane title]. */
const GLYPH_AGY_MODELS = [
  ["neon", "architect", "gemini-4-neon", L("Lay out the import dialog", "Спроєктувати діалог імпорту")],
  ["argon", "builder", "gemini-4-argon", L("Build the import dialog", "Зібрати діалог імпорту")],
  ["hydrogen", "reviewer", "gemini-4-hydrogen", L("Review the import dialog", "Переглянути діалог імпорту")],
  ["flash", "cleaner", "gemini-3.8-flash", L("Tidy the import module", "Прибрати модуль імпорту")],
  ["opus", "architect", "claude-opus-5-5", L("Critique the import flow", "Покритикувати процес імпорту")],
  ["sonnet", "builder", "claude-sonnet-5-5", L("Write the import guide", "Написати посібник з імпорту")],
  ["oss", "verifier", "gpt-oss-120b-medium", L("Verify the import on a large file", "Перевірити імпорт на великому файлі")],
  ["orch-neon", "orchestrator", "gemini-pro-orchestrator-neon", L("Plan the import release", "Спланувати випуск імпорту")],
  ["orch-argon", "orchestrator", "gemini-pro-orchestrator-g1-pro", L("Coordinate the import fixes", "Скоординувати виправлення імпорту")],
  ["fix", "builder", "gemini-9-krypton", L("Fix the import's file name", "Виправити назву файлу імпорту")],
] as const;
const glyphAgyPipelines: Pipeline[] = GLYPHS_AGY ? (() => {
  type Entry = (typeof GLYPH_AGY_MODELS)[number];
  const entry = (id: string) => GLYPH_AGY_MODELS.find(([stageId]) => stageId === id)!;
  const chain = (models: ReadonlyArray<Entry>) => models.map(([id, roleId, model], index) =>
    marksStage(id, roleId, models[index + 1]?.[0] ?? null, "antigravity", model, "high"));
  const ran = (id: string, state: string, ago: number, over: Record<string, unknown> = {}, file: FileEntry | null = null) => {
    const [, roleId, model] = entry(id);
    return { stageId: id, attempts: [attempt(1, state, file, { effectiveRole: runRole(roleId, "antigravity", model, "high"), startedAt: iso(ago * MIN), ...over })] };
  };
  const done = (ago: number) => ({ completedAt: iso((ago - 6) * MIN) });
  const lane = (ids: string[]) => chain(ids.map(entry));
  const agentAt = (id: string, name: string, title: string) => {
    const [, , model] = entry(id);
    return add(conversation(name, title, { model, engine: "antigravity", root: "antigravity-sessions", fmt: "antigravity", ...working() }));
  };
  return [
    ...GLYPH_AGY_MODELS.filter(([id]) => id !== "fix").map((model, index) => {
      const [id, , , title] = model;
      return pipeline(`p-glyph-agy-${id}`, title, "t-glyphs-agy-run", "running", chain([model]),
        [ran(id, "running", 30 - index, {}, agentAt(id, `glyphs-agy-run-${id}`, title))], { stageId: id, state: "running", input: null, activatedBy: null }, { createdAt: iso((40 - index) * MIN) });
    }),
    pipeline("p-glyphs-agy-wait", L("Plan the import release", "Спланувати випуск імпорту"), "t-glyphs-agy", "draft", chain(GLYPH_AGY_MODELS.filter(([id]) => id !== "fix")),
      [], { stageId: "neon", state: "pending", input: null, activatedBy: null }, { createdAt: iso(20 * MIN) }),
    /* Passed, passed, failed, waiting on the operator, not yet run. */
    pipeline("p-glyphs-agy-settled", L("Ship the import dialog", "Випустити діалог імпорту"), "t-glyphs-agy", "needs_decision", lane(["neon", "argon", "hydrogen", "flash", "oss"]),
      [ran("neon", "passed", 90, done(90)), ran("argon", "passed", 70, done(70)), ran("hydrogen", "failed", 50, done(50)), ran("flash", "needs_decision", 30)],
      { stageId: "flash", state: "needs_decision", input: null, activatedBy: null }, { createdAt: iso(100 * MIN) }),
    pipeline("p-glyphs-agy-settled-more", L("Ship the import guide", "Випустити посібник з імпорту"), "t-glyphs-agy", "needs_decision", lane(["opus", "sonnet", "orch-neon", "orch-argon", "fix"]),
      [ran("opus", "passed", 120, done(120)), ran("sonnet", "passed", 100, done(100)), ran("orch-neon", "failed", 80, done(80)), ran("orch-argon", "needs_decision", 60)],
      { stageId: "orch-argon", state: "needs_decision", input: null, activatedBy: null }, { createdAt: iso(130 * MIN) }),
  ];
})() : [];

const loopsPipelines: Pipeline[] = LOOPS ? (() => {
  const conv = (id: string, title: string, ago: number, over: Record<string, unknown> = {}) => add(conversation(id, title, { mtime: now - ago * MIN, ...over }));
  const failVia = (stageId: string, n: number, budgetSpent = false) => ({ activatedBy: { stageId, attempt: n, edge: "fail", ...(budgetSpent ? { budgetSpent: true } : {}) } });
  const passVia = (stageId: string, n: number) => ({ activatedBy: { stageId, attempt: n, edge: "pass" } });
  const done = (at: number) => ({ startedAt: iso(at * MIN), completedAt: iso((at - 6) * MIN) });
  /* Design → Build → Critique → Review, each reviewer with its own fix stage. */
  const docks = (names: { design: string; build: string; critique: string; critiqueFix: string; review: string; reviewFix: string }) => [
    stage(names.design, "architect", names.build),
    stage(names.build, "builder", names.critique),
    stage(names.critique, "architect", names.review, { onFail: { to: names.critiqueFix, maxRounds: 2 } }),
    stage(names.critiqueFix, "builder", names.critique),
    stage(names.review, "reviewer", null, { kind: "run", onFail: { to: names.reviewFix, maxRounds: 3 } }),
    stage(names.reviewFix, "builder", names.review),
  ];
  const short = { design: "design", build: "build", critique: "critique", critiqueFix: "critique-fix", review: "review", reviewFix: "review-fix" };
  /* The first half every docked lane shares: Critique failed twice, and its
     second fix handed its findings on past the spent budget. */
  const firstHalf = (key: string, names: typeof short, from: number) => [
    { stageId: names.design, attempts: [attempt(1, "passed", conv(`${key}-design`, "Wrote the plan", from), done(from))] },
    { stageId: names.build, attempts: [attempt(1, "passed", conv(`${key}-build`, "Built the first pass", from - 10), { ...done(from - 10), ...passVia(names.design, 1) })] },
    { stageId: names.critique, attempts: [
      attempt(1, "failed", conv(`${key}-crit-1`, "Sent it back: the count hides", from - 20), { ...done(from - 20), ...passVia(names.build, 1) }),
      attempt(2, "failed", conv(`${key}-crit-2`, "Sent it back again", from - 40), { ...done(from - 40), ...passVia(names.critiqueFix, 1) }),
    ] },
    { stageId: names.critiqueFix, attempts: [
      attempt(1, "passed", conv(`${key}-cfix-1`, "Moved the count out", from - 30), { ...done(from - 30), ...failVia(names.critique, 1) }),
      attempt(2, "passed", conv(`${key}-cfix-2`, "Took the last findings", from - 50), { ...done(from - 50), ...failVia(names.critique, 2, true) }),
    ] },
  ];
  const reviews = (key: string, names: typeof short, from: number, count: number, lastRunning: boolean) => Array.from({ length: count }, (_, index) => {
    const running = lastRunning && index === count - 1;
    const file = conv(`${key}-rev-${index + 1}`, running ? "Reading the third revision" : "Sent it back", from - index * 20, running ? working() : {});
    return attempt(index + 1, running ? "running" : "failed", file, { ...(running ? { startedAt: iso((from - index * 20) * MIN) } : done(from - index * 20)), ...(index ? passVia(names.reviewFix, index) : passVia(names.critiqueFix, 2)) });
  });
  const fixes = (key: string, names: typeof short, from: number, count: number, spentLast: boolean) => Array.from({ length: count }, (_, index) =>
    attempt(index + 1, "passed", conv(`${key}-rfix-${index + 1}`, "Fixed the review's findings", from - index * 20), { ...done(from - index * 20), ...failVia(names.review, index + 1, spentLast && index === count - 1) }));
  const long = {
    design: "design-the-export-for-every-old-format",
    build: "build-the-export-writer-and-its-presets",
    critique: "critique-the-export-against-the-old-files",
    critiqueFix: "fix-what-the-export-critique-found-there",
    review: "review-the-export-writer-and-its-presets",
    reviewFix: "fix-what-the-export-review-found-in-there",
  };
  return [
    pipeline("p-loops-done", L("Show a spent review budget on the lane", "Показати вичерпаний бюджет рев’ю на лінії"), "t-loops-done", "completed", docks(short), [
      ...firstHalf("loops-done", short, 400),
      { stageId: "review", attempts: reviews("loops-done", short, 340, 3, false) },
      { stageId: "review-fix", attempts: fixes("loops-done", short, 330, 3, true) },
    ], null, { closedAt: iso(270 * MIN) }),
    pipeline("p-loops-review", L("Show a spent review budget on the lane, again", "Показати вичерпаний бюджет рев’ю, знову"), "t-loops-review", "running", docks(short), [
      ...firstHalf("loops-review", short, 200),
      { stageId: "review", attempts: reviews("loops-review", short, 140, 2, true) },
      { stageId: "review-fix", attempts: fixes("loops-review", short, 130, 1, false) },
    ], { stageId: "review", state: "running", input: null, ...passVia("review-fix", 1) }),
    pipeline("p-loops-return", L("Resume an upload after a reload", "Продовжити вивантаження після перезавантаження"), "t-loops-return", "running", [
      stage("plan", "architect", "build"),
      stage("build", "builder", "critique"),
      stage("critique", "architect", "review"),
      stage("review", "reviewer", null, { kind: "run", onFail: { to: "build", maxRounds: 2 } }),
    ], [
      { stageId: "plan", attempts: [attempt(1, "passed", conv("loops-return-plan", "Planned the resume token", 160), done(160))] },
      { stageId: "build", attempts: [
        attempt(1, "passed", conv("loops-return-build-1", "Built the resume token", 140), { ...done(140), ...passVia("plan", 1) }),
        attempt(2, "running", conv("loops-return-build-2", "Keeping the token across a reload", 20, working()), { startedAt: iso(20 * MIN), ...failVia("review", 1) }),
      ] },
      { stageId: "critique", attempts: [attempt(1, "passed", conv("loops-return-crit", "The plan holds", 110), { ...done(110), ...passVia("build", 1) })] },
      { stageId: "review", attempts: [attempt(1, "failed", conv("loops-return-rev", "A reload loses the token", 80), { ...done(80), ...passVia("critique", 1) })] },
    ], { stageId: "build", state: "running", input: null, ...failVia("review", 1) }),
    pipeline("p-loops-retry", L("Migrate the ledger to the new schema", "Перенести реєстр на нову схему"), "t-loops-retry", "running", [
      stage("prepare", "architect", "migrate"),
      stage("migrate", "builder", "verify", { onFail: { to: "migrate", maxRounds: 3 } }),
      stage("verify", "verifier", null),
    ], [
      { stageId: "prepare", attempts: [attempt(1, "passed", conv("loops-retry-prep", "Wrote the migration plan", 90), done(90))] },
      { stageId: "migrate", attempts: [
        attempt(1, "failed", conv("loops-retry-mig-1", "The lock timed out", 60), { ...done(60), ...passVia("prepare", 1) }),
        attempt(2, "running", conv("loops-retry-mig-2", "Migrating in batches", 10, working()), { startedAt: iso(10 * MIN), ...failVia("migrate", 1) }),
      ] },
    ], { stageId: "migrate", state: "running", input: null, ...failVia("migrate", 1) }),
    pipeline("p-loops-rework", L("Keep the draft when the tab closes", "Зберегти чернетку, коли вкладку закрито"), "t-loops-rework", "completed", [
      stage("build", "builder", "critique"),
      stage("critique", "architect", null, { onFail: { to: "critique-fix", maxRounds: 1 } }),
      stage("critique-fix", "builder", "critique"),
    ], [
      /* The Build conversation took more work after the lane completed (#1744). */
      { stageId: "build", attempts: [attempt(1, "passed", conv("loops-rework-build", "Reworking the draft store", 1, working()), done(120))] },
      { stageId: "critique", attempts: [
        attempt(1, "failed", conv("loops-rework-crit-1", "The draft is lost on close", 100), { ...done(100), ...passVia("build", 1) }),
        attempt(2, "passed", conv("loops-rework-crit-2", "Approved", 60), { ...done(60), ...passVia("critique-fix", 1) }),
      ] },
      { stageId: "critique-fix", attempts: [attempt(1, "passed", conv("loops-rework-fix", "Saved the draft on close", 80), { ...done(80), ...failVia("critique", 1) })] },
    ], null, { closedAt: iso(50 * MIN) }),
    pipeline("p-loops-long", L("Export every old format the importer reads", "Експортувати кожен старий формат, який читає імпорт"), "t-loops-long", "running", docks(long), [
      ...firstHalf("loops-long", long, 200),
      { stageId: long.review, attempts: reviews("loops-long", long, 140, 2, false) },
      { stageId: long.reviewFix, attempts: [
        attempt(1, "passed", conv("loops-long-rfix-1", "Fixed the review's findings", 130), { ...done(130), ...failVia(long.review, 1) }),
        attempt(2, "running", conv("loops-long-rfix-2", "Fixing the presets", 5, working()), { startedAt: iso(5 * MIN), ...failVia(long.review, 2) }),
      ] },
    ], { stageId: long.reviewFix, state: "running", input: null, ...failVia(long.review, 2) }),
  ];
})() : [];

/* #1798. Six lanes on one card, each with the fail edge in one state, so the
   arcs under the rows can be read side by side at any width: at rest, fired
   once with the returned stage running because of it, a spent budget, a lane
   the spent budget stopped, and two edges into one target. Their stages are
   short on purpose — the row of a real card is 220-264 px wide, and the
   one-line row with its arcs has to be readable in the same frame. The sixth
   is the length a real lane usually has, four stages, and wraps everywhere the
   board is not a 1920 px screen: that is the row the suffix is drawn on, and
   it is the common case rather than the narrow one. */
const REVIEWED_HEAD = "4f1c2a9d3b7e6f5a8c0d1e2f3a4b5c6d7e8f9a0b";
const UNREVIEWED_HEAD = "9b2e7d4c1a0f3e6d5c8b7a6f9e0d1c2b3a4f5e6d";
const reviewSpentPipelines: Pipeline[] = REVIEW_SPENT ? (() => {
  const build1 = add(conversation("review-build-1", "First pass at the retry count", { mtime: now - 90 * MIN }));
  const critique = add(conversation("review-crit-1", "Sent it back: the count hides behind the close button", { mtime: now - 60 * MIN, engine: "codex", model: "gpt-5.6" }));
  const build2 = add(conversation("review-build-2", "Moved the count out from under the close button", { mtime: now - 20 * MIN }));
  const findings = ["P1 — the count hides behind the close button", "P2 — the banner never says which attempt failed"];
  return [pipeline("p-review-spent", "Show the retry count in the banner", "t-review-spent", "needs_review",
    [stage("build", "builder", "critique"), stage("critique", "reviewer", null, { kind: "run", onFail: { to: "build", maxRounds: 1 } })],
    [
      { stageId: "build", attempts: [
        attempt(1, "passed", build1, { startedAt: iso(100 * MIN), completedAt: iso(90 * MIN) }),
        attempt(2, "passed", build2, { startedAt: iso(55 * MIN), completedAt: iso(20 * MIN), activatedBy: { stageId: "critique", attempt: 1, edge: "fail", budgetSpent: true } }),
      ] },
      { stageId: "critique", attempts: [
        attempt(1, "failed", critique, { startedAt: iso(85 * MIN), completedAt: iso(60 * MIN), activatedBy: { stageId: "build", attempt: 1, edge: "pass" }, verdict: { status: "fail", findings }, budgetSpent: true, reviewedHead: REVIEWED_HEAD }),
      ] },
    ], null, {
      lastPassedCommit: UNREVIEWED_HEAD,
      stateDetail: "review budget spent: last review failed (fail, 2 findings), head 9b2e7d4c1a0f unreviewed; reviewed 4f1c2a9d3b7e. continue-review adds rounds",
      reviewPending: { stageId: "critique", attempt: 1, fixStageId: "build", fixAttempt: 2, reviewedHead: REVIEWED_HEAD, currentHead: UNREVIEWED_HEAD, verdict: "fail", findings: findings.length, at: iso(20 * MIN) },
    })];
})() : [];

const accountHiddenPipelines: Pipeline[] = ACCOUNT_HIDDEN ? [pipeline("p-account-hidden", L("Keep the filter after a reload", "Зберегти фільтр після перезавантаження"), "t-account-hidden", "needs_decision",
  [stage("build", "builder", "review", { account: "account-b" }), stage("review", "reviewer", null)],
  [{ stageId: "build", attempts: [attempt(1, "needs_decision", null, { startedAt: iso(14 * MIN), completedAt: iso(14 * MIN) })] }],
  { stageId: "build", state: "needs_decision", input: null, activatedBy: null },
  { stateDetail: "account hidden: claude account account-b is hidden by the operator; reassign the stage or show the account again" })] : [];

const reviewStopPipelines: Pipeline[] = REVIEW_STOPS ? (() => {
  const readOnly = { ...role("reviewer", "codex"), access: "read-only" };
  const reviewer = (next: string | null, onFail: Record<string, unknown> | null, over: Record<string, unknown> = {}) =>
    stage("review", "reviewer", next, { kind: "run", onFail, effectiveRole: readOnly, ...over });
  const conv = (id: string, title: string, ago: number, over: Record<string, unknown> = {}) => add(conversation(id, title, { mtime: now - ago, ...over }));
  const fail = (text: string) => ({ status: "fail", findings: [text] });
  const pass = { status: "pass", findings: [] };
  const builds = (key: string, count: number, activations: Array<Record<string, unknown> | null>, from: number) => Array.from({ length: count }, (_, index) => {
    const at = from - index * 30 * MIN;
    return attempt(index + 1, "passed", conv(`stop-${key}-build-${index + 1}`, `Build pass ${index + 1}`, at - 10 * MIN), { startedAt: iso(at), completedAt: iso(at - 10 * MIN), verdict: pass, activatedBy: activations[index] ?? null });
  });
  const reviews = (key: string, texts: string[], from: number, over: Record<string, unknown> = {}) => texts.map((text, index) => {
    const at = from - index * 30 * MIN;
    return attempt(index + 1, "failed", conv(`stop-${key}-review-${index + 1}`, `Review pass ${index + 1}`, at - 10 * MIN, { engine: "codex", model: "gpt-6-astra" }), {
      effectiveRole: readOnly, startedAt: iso(at), completedAt: iso(at - 10 * MIN), verdict: fail(text), activatedBy: { stageId: "build", attempt: index + 1, edge: "pass" }, ...over,
    });
  });
  const pillFinding = L("P2 — The Model pill cuts its name at 360 px when two accounts are on.", "P2 — Кнопка «Модель» обрізає назву на 360 px, коли увімкнено два акаунти.");
  const captureFinding = L("P2 — capture --stage does not take the stage address from the project config.", "P2 — capture --stage не бере адресу стейджу з конфігу проєкту.");
  const parkDetail = `fail-edge budget exhausted after 2 round(s) (onExhausted: park): ${captureFinding}`;
  const onceDetail = `fail-edge budget exhausted after 1 round(s) (onExhausted: advance): ${pillFinding}`;
  return [
    /* Row 1: stop-after-fix. The last fix landed and the pipeline asked to wait. */
    pipeline("p-stop-fix", L("Composer model pills: one width at 390", "Кнопки моделі в композері: одна ширина на 390"), "t-stop-fix", "needs_review",
      [stage("build", "builder", "review"), reviewer(null, { to: "build", maxRounds: 2, onExhausted: "stop-after-fix" })],
      [
        { stageId: "build", attempts: builds("fix", 3, [null, { stageId: "review", attempt: 1, edge: "fail" }, { stageId: "review", attempt: 2, edge: "fail", budgetSpent: true }], 110 * MIN) },
        { stageId: "review", attempts: reviews("fix", [pillFinding, pillFinding], 95 * MIN, { reviewedHead: REVIEWED_HEAD }).map((entry, index) => (index === 1 ? { ...entry, budgetSpent: true } : entry)) },
      ], null, {
        lastPassedCommit: UNREVIEWED_HEAD,
        stateDetail: "review budget spent (onExhausted: stop-after-fix): last review failed (fail, 1 finding), head 9b2e7d4c1a0f unreviewed; reviewed 4f1c2a9d3b7e. continue-review adds rounds",
        reviewPending: { stageId: "review", attempt: 2, fixStageId: "build", fixAttempt: 3, reviewedHead: REVIEWED_HEAD, currentHead: UNREVIEWED_HEAD, verdict: "fail", findings: 1, at: iso(12 * MIN) },
      }),
    /* Row 2: park. The last of three review rounds failed; the edge stops before fixing. */
    pipeline("p-stop-park", L("Per-feature screenshot catalog and one capture command", "Каталог скриншотів по фічах і одна команда зйомки"), "t-stop-park", "needs_decision",
      [stage("build", "builder", "review"), reviewer(null, { to: "build", maxRounds: 2, onExhausted: "park" })],
      [
        { stageId: "build", attempts: builds("park", 3, [null, { stageId: "review", attempt: 1, edge: "fail" }, { stageId: "review", attempt: 2, edge: "fail" }], 130 * MIN) },
        { stageId: "review", attempts: reviews("park", [captureFinding, captureFinding, captureFinding], 115 * MIN).map((entry, index) => (index === 2 ? { ...entry, error: parkDetail } : entry)) },
      ], { stageId: "review", state: "running", input: null, activatedBy: { stageId: "build", attempt: 3, edge: "pass" } }, { stateDetail: parkDetail }),
    /* Row 3: the once-per-stage rule. Verify sent the work back through the
       review, which had already handed its last findings on, and it failed again. */
    pipeline("p-stop-once", MADE_FILES ? L("Improve search results", "Покращити результати пошуку") : L("Deploy failure notifies the seat and the phone", "Невдалий деплой сповіщає сесію і телефон"), "t-stop-once", "needs_decision",
      [stage("build", "builder", "review"), reviewer("verify", { to: "build", maxRounds: 1 }), stage("verify", "verifier", null, { onFail: { to: "build", maxRounds: 1 } })],
      [
        { stageId: "build", attempts: builds("once", 3, [null, { stageId: "review", attempt: 1, edge: "fail", budgetSpent: true }, { stageId: "verify", attempt: 1, edge: "fail" }], 160 * MIN) },
        { stageId: "review", attempts: reviews("once", [pillFinding, pillFinding], 145 * MIN).map((entry, index) => (index === 0
          ? { ...entry, budgetSpent: true }
          : { ...entry, error: onceDetail, startedAt: iso(40 * MIN), completedAt: iso(30 * MIN), activatedBy: { stageId: "build", attempt: 3, edge: "pass" } })) },
        { stageId: "verify", attempts: [attempt(1, "failed", conv("stop-once-verify-1", "Verify pass 1", 80 * MIN), { startedAt: iso(90 * MIN), completedAt: iso(80 * MIN), verdict: fail(pillFinding), activatedBy: { stageId: "build", attempt: 2, edge: "pass" } })] },
      ], { stageId: "review", state: "running", input: null, activatedBy: { stageId: "build", attempt: 3, edge: "pass" } }, { stateDetail: onceDetail }),
    /* §3.5: a lane that completed under the default after its last fix,
       which no reviewer saw. */
    pipeline("p-stop-done", L("Conversation: wider agent replies", "Розмова: ширші відповіді агентів"), "t-stop-done", "completed",
      [stage("build", "builder", "review"), reviewer(null, { to: "build", maxRounds: 2 })],
      [
        { stageId: "build", attempts: builds("done", 3, [null, { stageId: "review", attempt: 1, edge: "fail" }, { stageId: "review", attempt: 2, edge: "fail", budgetSpent: true }], 240 * MIN) },
        { stageId: "review", attempts: reviews("done", [pillFinding, pillFinding], 225 * MIN, { reviewedHead: REVIEWED_HEAD }).map((entry, index) => (index === 1 ? { ...entry, budgetSpent: true } : entry)) },
      ], null, { lastPassedCommit: UNREVIEWED_HEAD, closedAt: iso(170 * MIN), stateDetail: "budget spent: last findings handed to the fix stage, not re-reviewed" }),
    /* Row 4: an older review loop at its round limit, whose flow stored its
       own detail as the first finding. */
    pipeline("p-stop-legacy", L("Screenshot catalog: one capture command for every feature", "Каталог скриншотів: одна команда зйомки для кожної фічі"), "t-stop-legacy", "needs_decision",
      [stage("build", "builder", "review"), stage("review", "reviewer", null, { effectiveRole: readOnly })],
      [
        { stageId: "build", attempts: builds("legacy", 1, [null], 200 * MIN) },
        { stageId: "review", attempts: [attempt(1, "failed", conv("stop-legacy-review-1", "Review loop", 20 * MIN, { engine: "codex", model: "gpt-6-astra" }), {
          effectiveRole: readOnly, startedAt: iso(180 * MIN), completedAt: iso(20 * MIN), activatedBy: { stageId: "build", attempt: 1, edge: "pass" },
          verdict: { status: "fail", findings: ["round limit reached", captureFinding] }, error: "review loop ended in needs_decision: round limit reached",
        })] },
      ], { stageId: "review", state: "reviewing", input: null, activatedBy: { stageId: "build", attempt: 1, edge: "pass" } }, { stateDetail: "review loop ended in needs_decision: round limit reached" }),
  ];
})() : [];

const draftChecks = MERGE_STATES && new URLSearchParams(location.search).has("pending") ? [
  ["pending", "waiting for runtime-gate"],
  ["failed", 'check "runtime-gate" failed'],
  ["unknown", MERGE_REASONS.requiredUnknown],
  ["unconfigured", MERGE_REASONS.requiredEmpty],
] as const : [];

const mergeStatePipelines: Pipeline[] = MERGE_STATES ? (() => {
  const readOnly = { ...role("reviewer", "codex"), access: "read-only" };
  const pass = { status: "pass", findings: [] };
  const conv = (id: string, title: string, ago: number) => add(conversation(id, title, { mtime: now - ago }));
  const HEAD = "7c1e4b2a9d3f6e5c8b0a1d2e3f4a5b6c7d8e9f0a";
  const merge = (state: string, requestedAgo: number, over: Record<string, unknown> = {}) => ({
    state, by: null, repository: "acme/atlas", prNumber: 2240, policyChangedAt: iso(24 * 60 * MIN), reviewedHead: HEAD, chain: [HEAD], updates: [],
    seenChecks: ["privacy-publication", "privacy-tracker-audit", "bun-runtime"], head: HEAD, headSeenAt: iso(requestedAgo), lastChecks: [],
    readAt: iso(MIN), nextReadAt: null, readFailures: 0, requestedAt: iso(requestedAgo), mergedHead: null, mergeCommit: null, method: null,
    mergedAt: null, attempts: 0, reason: null, blockedAt: null, updatedAt: iso(MIN), ...over,
  });
  const lane = (key: string, title: string, taskId: string, from: number, mergeRecord: Record<string, unknown>) => pipeline(`p-merge-${key}`, title, taskId, "completed",
    [stage("build", "builder", "review"), stage("review", "reviewer", null, { kind: "run", onFail: { to: "build", maxRounds: 2 }, effectiveRole: readOnly })],
    [
      { stageId: "build", attempts: [attempt(1, "passed", conv(`merge-${key}-build`, "Build pass 1", from + 20 * MIN), { startedAt: iso(from + 40 * MIN), completedAt: iso(from + 20 * MIN), verdict: pass })] },
      { stageId: "review", attempts: [attempt(1, "passed", conv(`merge-${key}-review`, "Review pass 1", from), { effectiveRole: readOnly, startedAt: iso(from + 18 * MIN), completedAt: iso(from), verdict: pass, activatedBy: { stageId: "build", attempt: 1, edge: "pass" } })] },
    ], null, { lastPassedCommit: HEAD, closedAt: iso(from), stateDetail: "completed", merge: mergeRecord });
  return [
    lane("wait", L("Deploy failure notifies the seat and the phone", "Невдалий деплой сповіщає сесію і телефон"), "t-merge-wait", 12 * MIN, merge("waiting-checks", 12 * MIN,
      { reason: new URLSearchParams(location.search).has("pending") ? "waiting for runtime-gate" : null })),
    lane("update", L("Composer model pills: one width at 390", "Кнопки моделі в композері: одна ширина на 390"), "t-merge-update", 20 * MIN,
      merge("updating", 20 * MIN, { updates: [{ requestedAt: iso(2 * MIN), head: null }] })),
    lane("stop", L("Per-feature screenshot catalog and one capture command", "Каталог скриншотів по фічах і одна команда зйомки"), "t-merge-stop", 45 * MIN,
      merge("blocked", 45 * MIN, { reason: 'check "privacy-publication" failed', blockedAt: iso(30 * MIN) })),
    lane("done", L("Conversation: wider agent replies", "Розмова: ширші відповіді агентів"), "t-merge-done", 90 * MIN,
      merge("merged", 90 * MIN, { by: "auto-merge", ...(new URLSearchParams(location.search).get("optional") === "1" ? { optionalFailedChecks: ["Minimum macOS SQLite", "Windows (native)", "build"] } : {}), mergedHead: HEAD, mergeCommit: "e0d1c2b3a4f5e6d7c8b9a0f1e2d3c4b5a6f7e8d9", method: "squash", mergedAt: iso(70 * MIN) })),
    ...draftChecks.map(([key, detail]) => lane(key, L("Review draft checks", "Перевірити чернетку"), `t-merge-${key}`, 30 * MIN,
      merge("blocked", 30 * MIN, { reason: `${MERGE_REASONS.draft}: ${detail}`, blockedAt: iso(20 * MIN) }))),
  ];
})() : [];

if (MERGE_STATES && new URLSearchParams(location.search).has("hold")) {
  const held = mergeStatePipelines[0]!;
  held.mergeHeldBy = "project seat";
  delete held.merge;
}

if (AUTO_REFRESH) {
  const parent = mergeStatePipelines[0]!;
  parent.merge!.state = "refreshing";
  parent.merge!.refresh = { attempt: 0, base: "a".repeat(40), head: "b".repeat(40), key: "auto-refresh:parent:zero", digest: "c".repeat(64), requestedAt: iso(MIN), pipelineId: "p-refresh" };
  const successor = structuredClone(parent);
  successor.id = "p-refresh";
  successor.task = L("Refresh the delivery branch", "Оновити гілку PR");
  successor.state = "running";
  delete successor.merge;
  successor.closedAt = null;
  successor.stages = [stage("refresh", "builder", "review"), stage("review", "reviewer", null, { onFail: { to: "fix", maxRounds: 1, onExhausted: "advance" } }), stage("fix", "builder", "review")] as Pipeline["stages"];
  successor.runs = [{ stageId: "refresh", attempts: [attempt(1, "running", add(conversation("refresh-builder", "Refresh delivery", { mtime: now - MIN })))] }] as Pipeline["runs"];
  successor.cursor = { stageId: "refresh", state: "running", input: null, activatedBy: null };
  successor.stateDetail = "refreshing the delivery branch";
  mergeStatePipelines.push(successor);
  for (const [index, reason] of [
    [1, "the refresh was closed before the PR merged"],
    [2, "the refresh did not clear the conflict, and main has not moved since"],
    [3, "Delegatus could not start the refresh: target already owned"],
  ] as const) {
    const record = mergeStatePipelines[index]!.merge!;
    record.state = "blocked";
    record.reason = reason;
    record.blockedAt = iso(MIN);
  }
}

const taskFinishPipelines: Pipeline[] = TASK_FINISH ? (() => {
  const readOnly = { ...role("reviewer", "codex"), access: "read-only" };
  const pass = { status: "pass", findings: [] };
  const conv = (id: string, title: string, ago: number) => add(conversation(id, title, { mtime: now - ago }));
  const HEAD = "5b2c9e1d7a3f4b6c8d0e2f4a6b8c0d2e4f6a8b0c";
  const stages = () => [stage("build", "builder", "review"), stage("review", "reviewer", null, { kind: "run", onFail: { to: "build", maxRounds: 2 }, effectiveRole: readOnly })];
  const finished = (key: string, from: number) => [
    { stageId: "build", attempts: [attempt(1, "passed", conv(`finish-${key}-build`, "Build pass 1", from + 20 * MIN), { startedAt: iso(from + 40 * MIN), completedAt: iso(from + 20 * MIN), verdict: pass })] },
    { stageId: "review", attempts: [attempt(1, "passed", conv(`finish-${key}-review`, "Review pass 1", from), { effectiveRole: readOnly, startedAt: iso(from + 18 * MIN), completedAt: iso(from), verdict: pass, activatedBy: { stageId: "build", attempt: 1, edge: "pass" } })] },
  ];
  const merged = (from: number) => ({
    state: "merged", by: "auto-merge", repository: "acme/atlas", prNumber: 2240, policyChangedAt: iso(24 * 60 * MIN), reviewedHead: HEAD, chain: [HEAD], updates: [],
    seenChecks: ["privacy-publication"], head: HEAD, headSeenAt: iso(from), lastChecks: [], readAt: iso(MIN), nextReadAt: null, readFailures: 0, requestedAt: iso(from),
    mergedHead: HEAD, mergeCommit: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", method: "squash", mergedAt: iso(from - 10 * MIN), attempts: 0, reason: null, blockedAt: null, updatedAt: iso(MIN),
  });
  const running = (key: string, from: number) => [
    { stageId: "build", attempts: [attempt(1, "running", conv(`finish-${key}-build`, "Build pass 1", from), { startedAt: iso(from) })] },
    { stageId: "review", attempts: [] },
  ];
  const cursor = { stageId: "build", state: "running", input: null, activatedBy: null };
  return [
    pipeline("p-finish-marked", L("Slice 4: the pipeline that finishes its task", "Зріз 4: пайплайн, що завершує задачу"), "t-finish-marked", "running", stages(), running("marked", 25 * MIN), cursor,
      { finishesTaskIds: ["t-finish-marked"] }),
    pipeline("p-finish-hold", L("Slice 3: merge runner and the setting", "Зріз 3: мердж і налаштування"), "t-finish-hold", "completed", stages(), finished("hold", 60 * MIN), null,
      { lastPassedCommit: HEAD, closedAt: iso(60 * MIN), stateDetail: "completed", merge: merged(60 * MIN), finishesTaskIds: ["t-finish-hold"],
        taskFinishWaits: [{ taskId: "t-finish-hold", since: iso(50 * MIN), open: ["p-finish-other"] }] }),
    pipeline("p-finish-other", L("Docs for the merge setting", "Документація налаштування мерджу"), "t-finish-hold", "running", stages(), running("other", 15 * MIN), cursor),
    pipeline("p-finish-done", L("Conversation: wider agent replies", "Розмова: ширші відповіді агентів"), "t-finish-done", "completed", stages(), finished("done", 90 * MIN), null,
      { lastPassedCommit: HEAD, closedAt: iso(90 * MIN), stateDetail: "completed", merge: { ...merged(90 * MIN), prNumber: 2236 }, finishesTaskIds: ["t-finish-done"],
        taskFinishes: [{ taskId: "t-finish-done", at: iso(75 * MIN), outcome: "moved" }] }),
  ];
})() : [];

const arcPipelines: Pipeline[] = ARCS ? (() => {
  const conv = (id: string, title: string, over: Record<string, unknown> = {}) => add(conversation(id, title, over));
  const restFix = conv("arc-rest-fix", "Draft the empty-state copy", { mtime: now - 70 * MIN });
  const restCrit = conv("arc-rest-crit", "Reading the draft", working({ plan: { current: "Reading the draft" } }));
  const firedFix = conv("arc-fired-fix", "Second pass after the review sent it back", working({ plan: { current: "Rewriting the summary row" } }));
  const firedRev = conv("arc-fired-rev", "Sent it back: the summary row still lies", { mtime: now - 55 * MIN, engine: "codex", model: "gpt-6-astra" });
  const spentFix = conv("arc-spent-fix", "Last return: the limit notice again", working({ plan: { current: "Rewriting the limit notice" } }));
  const spentRev = conv("arc-spent-rev", "Sent it back: the notice still rounds the reset", { mtime: now - 40 * MIN, engine: "codex", model: "gpt-6-astra" });
  const parkFix = conv("arc-park-fix", "Third pass on the reset time", { mtime: now - 50 * MIN });
  const parkRev = conv("arc-park-rev", "Out of returns: the reset time is still wrong", { mtime: now - 15 * MIN, engine: "codex", model: "gpt-6-astra" });
  const twoFix = conv("arc-two-fix", "Third pass on the picker", working({ plan: { current: "Reworking the picker" } }));
  const twoCrit = conv("arc-two-crit", "Sent it back: the picker hides the default", { mtime: now - 140 * MIN });
  const twoRev = conv("arc-two-rev", "Sent it back: the default is still not marked", { mtime: now - 90 * MIN, engine: "codex", model: "gpt-6-astra" });
  const longImpl = conv("arc-long-impl", "Second pass after the verifier sent it back", working({ plan: { current: "Re-reading the column widths" } }));
  const longRev = conv("arc-long-rev", "Read the first pass", { mtime: now - 120 * MIN });
  const longVer = conv("arc-long-ver", "Sent it back: two columns still clip", { mtime: now - 80 * MIN, engine: "codex", model: "gpt-6-astra" });
  return [
    /* At rest: three stages, one fail edge, nothing used. The arc is faint and
       wordless — the budget is in its tooltip only. */
    pipeline("p-arc-rest", "Write the empty state of the pipelines list", "t-arcs", "running", [
      stage("fix", "builder", "critique"),
      stage("critique", "architect", "review"),
      stage("review", "verifier", null, { onFail: { to: "fix", maxRounds: 3 } }),
    ], [
      { stageId: "fix", attempts: [attempt(1, "passed", restFix, { startedAt: iso(70 * MIN) })] },
      { stageId: "critique", attempts: [attempt(1, "running", restCrit, { startedAt: iso(20 * MIN), activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } })] },
    ], { stageId: "critique", state: "running", input: null, activatedBy: null }),
    /* Fired once of three, and the stage it returned to is running BECAUSE of
       it: the arc is the live one. */
    pipeline("p-arc-fired", "Make the summary row say what actually ran", "t-arcs", "running", [
      stage("fix", "builder", "review"),
      stage("review", "verifier", null, { onFail: { to: "fix", maxRounds: 3 } }),
    ], [
      { stageId: "fix", attempts: [
        attempt(1, "passed", firedFix, { startedAt: iso(120 * MIN) }),
        attempt(2, "running", firedFix, { startedAt: iso(40 * MIN), activatedBy: { stageId: "review", attempt: 1, edge: "fail" } }),
      ] },
      { stageId: "review", attempts: [attempt(1, "failed", firedRev, { startedAt: iso(60 * MIN), activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } })] },
    ], { stageId: "fix", state: "running", input: null, activatedBy: null }),
    /* Two of two used, and the lane is still alive: the last return is in
       flight, so the arc and its counter are danger while the work runs. The
       sentence is about what a FURTHER failure would cost. */
    pipeline("p-arc-spent", "Show the account limit reset on the card", "t-arcs", "running", [
      stage("fix", "builder", "review"),
      stage("review", "verifier", null, { onFail: { to: "fix", maxRounds: 2 } }),
    ], [
      { stageId: "fix", attempts: [
        attempt(1, "passed", spentFix, { startedAt: iso(150 * MIN) }),
        attempt(2, "passed", spentFix, { startedAt: iso(110 * MIN), activatedBy: { stageId: "review", attempt: 1, edge: "fail" } }),
        attempt(3, "running", spentFix, { startedAt: iso(30 * MIN), activatedBy: { stageId: "review", attempt: 2, edge: "fail" } }),
      ] },
      { stageId: "review", attempts: [
        attempt(1, "failed", spentRev, { startedAt: iso(130 * MIN), activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } }),
        attempt(2, "failed", spentRev, { startedAt: iso(80 * MIN), activatedBy: { stageId: "fix", attempt: 2, edge: "pass" } }),
      ] },
    ], { stageId: "fix", state: "running", input: null, activatedBy: null }),
    /* The same budget, spent, with the source failed once more: the engine had
       nothing left to return and parked the lane on the failing stage. This is
       the state a red arc is most often read in, and the one whose sentence
       says what happened rather than what a further failure would cost. */
    pipeline("p-arc-parked", "Say when the account limit resets", "t-arcs", "needs_decision", [
      stage("fix", "builder", "review"),
      stage("review", "verifier", null, { onFail: { to: "fix", maxRounds: 2 } }),
    ], [
      { stageId: "fix", attempts: [
        attempt(1, "passed", parkFix, { startedAt: iso(220 * MIN) }),
        attempt(2, "passed", parkFix, { startedAt: iso(180 * MIN), activatedBy: { stageId: "review", attempt: 1, edge: "fail" } }),
        attempt(3, "passed", parkFix, { startedAt: iso(120 * MIN), activatedBy: { stageId: "review", attempt: 2, edge: "fail" } }),
      ] },
      { stageId: "review", attempts: [
        attempt(1, "failed", parkRev, { startedAt: iso(200 * MIN), activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } }),
        attempt(2, "failed", parkRev, { startedAt: iso(150 * MIN), activatedBy: { stageId: "fix", attempt: 2, edge: "pass" } }),
        attempt(3, "needs_decision", parkRev, { startedAt: iso(90 * MIN), activatedBy: { stageId: "fix", attempt: 3, edge: "pass" } }),
      ] },
    ], { stageId: "review", state: "running", input: null, activatedBy: null }),
    /* Two fail edges into one target: two arcs at two depths, neither crossing
       a pill and neither crossing the other. */
    pipeline("p-arc-two", "Mark the default account in the picker", "t-arcs", "running", [
      stage("fix", "builder", "critique"),
      stage("critique", "architect", "review", { onFail: { to: "fix", maxRounds: 3 } }),
      stage("review", "verifier", null, { onFail: { to: "fix", maxRounds: 2 } }),
    ], [
      { stageId: "fix", attempts: [
        attempt(1, "passed", twoFix, { startedAt: iso(200 * MIN) }),
        attempt(2, "passed", twoFix, { startedAt: iso(150 * MIN), activatedBy: { stageId: "critique", attempt: 1, edge: "fail" } }),
        attempt(3, "running", twoFix, { startedAt: iso(70 * MIN), activatedBy: { stageId: "review", attempt: 1, edge: "fail" } }),
      ] },
      { stageId: "critique", attempts: [
        attempt(1, "failed", twoCrit, { startedAt: iso(170 * MIN), activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } }),
        attempt(2, "passed", twoCrit, { startedAt: iso(130 * MIN), activatedBy: { stageId: "fix", attempt: 2, edge: "pass" } }),
      ] },
      { stageId: "review", attempts: [attempt(1, "failed", twoRev, { startedAt: iso(100 * MIN), activatedBy: { stageId: "critique", attempt: 2, edge: "pass" } })] },
    ], { stageId: "fix", state: "running", input: null, activatedBy: null }),
    /* Four stages, which is the ordinary length of a real lane. A row this long
       wraps in every column the board actually gives it short of a 1920 px
       screen, so the suffix on the failing pill — not the arc — is what most
       lanes draw, and the wide frames have to show it. Its edge fired once and
       the return is in flight, which is the reading the suffix has to keep
       apart from a return that is over. */
    pipeline("p-arc-long", "Keep every column legible while a lane runs", "t-arcs", "running", [
      stage("implement", "builder", "review"),
      stage("review", "reviewer", "verify"),
      stage("verify", "verifier", "merge", { onFail: { to: "implement", maxRounds: 3 } }),
      stage("merge", "cleaner", null),
    ], [
      { stageId: "implement", attempts: [
        attempt(1, "passed", longImpl, { startedAt: iso(160 * MIN) }),
        attempt(2, "running", longImpl, { startedAt: iso(35 * MIN), activatedBy: { stageId: "verify", attempt: 1, edge: "fail" } }),
      ] },
      { stageId: "review", attempts: [attempt(1, "passed", longRev, { startedAt: iso(120 * MIN), activatedBy: { stageId: "implement", attempt: 1, edge: "pass" } })] },
      { stageId: "verify", attempts: [attempt(1, "failed", longVer, { startedAt: iso(80 * MIN), activatedBy: { stageId: "review", attempt: 1, edge: "pass" } })] },
    ], { stageId: "implement", state: "running", input: null, activatedBy: null }),
  ];
})() : [];

const labelPipelines: Pipeline[] = LABELS ? (() => {
  const conv = (id: string, title: string, over: Record<string, unknown> = {}) => add(conversation(id, title, over));
  const design = conv("labels-design", "Lay out the header lane", { mtime: now - 240 * MIN });
  const build1 = conv("labels-build-1", "First build of the header lane", { mtime: now - 200 * MIN });
  const critique1 = conv("labels-critique-1", "Sent it back: the lane overlaps the search field", { mtime: now - 160 * MIN });
  const build2 = conv("labels-build-2", "Second build after the critique", { mtime: now - 90 * MIN });
  const critique2 = conv("labels-critique-2", "Reading the header render at 1280", working({ plan: { current: "Reading the header render at 1280" } }));
  return [pipeline("p-labels", "Build the board header lane", "t-labels", "running", [
    stage("design", "architect", "build", { effectiveRole: role("architect") }),
    stage("build", "builder", "critique"),
    stage("critique", "architect", null, { effectiveRole: role("architect"), onFail: { to: "build", maxRounds: 3 } }),
  ], [
    { stageId: "design", attempts: [attempt(1, "passed", design, { effectiveRole: role("architect"), startedAt: iso(240 * MIN) })] },
    { stageId: "build", attempts: [
      attempt(1, "passed", build1, { startedAt: iso(200 * MIN), activatedBy: { stageId: "design", attempt: 1, edge: "pass" } }),
      attempt(2, "passed", build2, { startedAt: iso(90 * MIN), activatedBy: { stageId: "critique", attempt: 1, edge: "fail" } }),
    ] },
    { stageId: "critique", attempts: [
      attempt(1, "failed", critique1, { effectiveRole: role("architect"), startedAt: iso(160 * MIN), activatedBy: { stageId: "build", attempt: 1, edge: "pass" } }),
      attempt(2, "running", critique2, { effectiveRole: role("architect"), startedAt: iso(60 * MIN), activatedBy: { stageId: "build", attempt: 2, edge: "pass" } }),
    ] },
  ], { stageId: "critique", state: "running", input: null, activatedBy: null })];
})() : [];

const BALANCE_COLUMNS: TaskStatus[] = ["inbox", "assigned", "blocked", "done"];
const BALANCE_NAMES = { short: "build", mid: "design-and-prototype", long: "check-every-stage-pill-at-a-narrow-width" } as const;
/* Each attempt ran on its stage's values, so the pill draws the model label beside the mark. */
const FABLE = { effectiveRole: runRole("builder", "claude", "fable", "high") };
const ASTRA = { effectiveRole: runRole("reviewer", "codex", "gpt-6-astra", "xhigh") };
const balancePipelines: Pipeline[] = BALANCE ? BALANCE_COLUMNS.flatMap((column) => {
  const conv = (id: string, title: string, over: Record<string, unknown> = {}) => add(conversation(`bal-${column}-${id}`, title, { model: "fable", ...over }));
  /* A one-stage chain: the stage running, or on Blocked parked on the operator. */
  const one = (key: keyof typeof BALANCE_NAMES) => {
    const id = BALANCE_NAMES[key];
    const parked = column === "blocked" && key === "long";
    const file = conv(`one-${key}`, `One stage: ${id}`, parked ? { waitingInput: { since: now - 5 * MIN } } : working({ model: "fable" }));
    return pipeline(`p-bal-${column}-one-${key}`, `Run the one ${key} stage in ${column}`, `t-bal-${column}`, parked ? "needs_decision" : "running",
      [marksStage(id, "builder", null, "claude", "fable", "high")],
      [{ stageId: id, attempts: [attempt(1, parked ? "needs_decision" : "running", file, { ...FABLE, startedAt: iso(30 * MIN) })] }],
      { stageId: id, state: "running", input: null, activatedBy: null });
  };
  /* Build → Review with a fail loop that fired once: Review sent the work back. */
  const loop = (key: "mid" | "long") => {
    const id = BALANCE_NAMES[key];
    const review = key === "mid" ? "review" : "review-the-pill-at-every-column-width-ok";
    const first = conv(`loop-${key}-1`, `First pass: ${id}`, { mtime: now - 90 * MIN });
    const critique = conv(`loop-${key}-rev`, `Sent back: ${review}`, { mtime: now - 60 * MIN, engine: "codex", model: "gpt-6-astra" });
    const second = conv(`loop-${key}-2`, `Second pass: ${id}`, working({ model: "fable" }));
    return pipeline(`p-bal-${column}-loop-${key}`, `Loop the ${key} stage names in ${column}`, `t-bal-${column}`, "running",
      [marksStage(id, "builder", review, "claude", "fable", "high"), marksStage(review, "reviewer", null, "codex", "gpt-6-astra", "xhigh", { onFail: { to: id, maxRounds: 3 } })],
      [
        { stageId: id, attempts: [attempt(1, "passed", first, { ...FABLE, startedAt: iso(100 * MIN) }), attempt(2, "running", second, { ...FABLE, startedAt: iso(50 * MIN), activatedBy: { stageId: review, attempt: 1, edge: "fail" } })] },
        { stageId: review, attempts: [attempt(1, "failed", critique, { ...ASTRA, startedAt: iso(70 * MIN), activatedBy: { stageId: id, attempt: 1, edge: "pass" } })] },
      ],
      { stageId: id, state: "running", input: null, activatedBy: null });
  };
  return [one("short"), one("long"), loop("mid"), loop("long")];
}) : [];

const flatPipelines: Pipeline[] = FLAT ? (() => {
  const mdImpl = add(conversation("md-impl", L("Builder: move the delta chain off the request thread", "Білдер: винести ланцюг дельт з потоку запиту"), { mtime: now - 41 * MIN }));
  const mdAccept = add(conversation("md-accept", L("Acceptor: hidden tabs stop polling", "Приймальник: приховані вкладки більше не опитують"), { mtime: now - 120 * MIN }));
  const loopBuild = add(conversation("many-loop-build", L("Builder: name rows by the prompt", "Білдер: назви рядків із промпту"), { mtime: now - 70 * MIN }));
  const loopRev = add(conversation("many-loop-rev", L("Reviewer: second round on row names", "Рецензент: другий раунд назв рядків"), working({ engine: "codex", model: "gpt-5.6", plan: { current: "Reading round 2" } })));
  const firedFix = add(conversation("many-fired-fix", L("Builder: second pass after verify", "Білдер: другий прохід після перевірки"), working({ plan: { current: "Re-measuring the fold" } })));
  const firedVer = add(conversation("many-fired-ver", L("Verifier: the fold hides a running lane", "Перевіряльник: згортка ховає робочий конвеєр"), { mtime: now - 30 * MIN, engine: "codex", model: "gpt-6-astra" }));
  const finding = L("The delta chain is rebuilt on the request thread; the worker must own it.", "Ланцюг дельт перебудовується в потоці запиту; ним має володіти воркер.");
  return [
    pipeline("p-md-decision", L("Stop repeated full-board downloads", "Припинити повторні завантаження всієї дошки"), "t-mobile", "needs_decision",
      [stage("implement", "builder", "review"), stage("review", "reviewer", null)],
      [{ stageId: "implement", attempts: [attempt(1, "needs_decision", mdImpl, { startedAt: iso(80 * MIN), completedAt: iso(41 * MIN), verdict: { status: "fail", findings: [finding], rankedFindings: [{ severity: "P1", text: finding }] } })] }],
      { stageId: "implement", state: "needs_decision", input: null, activatedBy: null },
      { createdAt: iso(90 * MIN), stageReports: [{ seq: 1, at: iso(41 * MIN), actor: { kind: "agent", role: "builder", conversationId: mdImpl.conversationId }, stageId: "implement", attempt: 1, status: "fail", findings: 1, replaces: null, summary: finding }] }),
    /* Paused while its acceptance stage ran: the engine keeps the cursor on the
       held stage, which the phone's pipeline screen draws hollow (§3.13). */
    pipeline("p-md-accept", L("Finish mobile traffic acceptance", "Завершити приймання мобільного трафіку"), "t-mobile", "paused",
      [stage("accept", "verifier", "review"), stage("review", "reviewer", null)],
      [{ stageId: "accept", attempts: [attempt(1, "running", mdAccept, { startedAt: iso(150 * MIN) })] }],
      { stageId: "accept", state: "running", input: null, activatedBy: null }, { pausedState: "running", createdAt: iso(160 * MIN) }),
    pipeline("p-many-loop", L("Name every pipeline row by its first prompt line", "Називати кожен рядок конвеєра першим рядком промпту"), "t-many", "running",
      [stage("build", "builder", "review"), stage("review", "reviewer", null)],
      [
        { stageId: "build", attempts: [attempt(1, "passed", loopBuild, { startedAt: iso(90 * MIN) })] },
        { stageId: "review", attempts: [attempt(1, "reviewing", loopRev, { flowId: "flow-rounds-review", startedAt: iso(60 * MIN), activatedBy: { stageId: "build", attempt: 1, edge: "pass" } })] },
      ],
      { stageId: "review", state: "reviewing", input: null, activatedBy: null }, { createdAt: iso(100 * MIN) }),
    pipeline("p-many-fired", L("Keep a running lane out of the completed fold", "Не ховати робочий конвеєр у згортку завершених"), "t-many", "running",
      [stage("fix", "builder", "verify"), stage("verify", "verifier", null, { onFail: { to: "fix", maxRounds: 2 } })],
      [
        { stageId: "fix", attempts: [attempt(1, "passed", firedFix, { startedAt: iso(100 * MIN) }), attempt(2, "running", firedFix, { startedAt: iso(20 * MIN), activatedBy: { stageId: "verify", attempt: 1, edge: "fail" } })] },
        { stageId: "verify", attempts: [attempt(1, "failed", firedVer, { startedAt: iso(60 * MIN), completedAt: iso(30 * MIN), activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } })] },
      ],
      { stageId: "fix", state: "running", input: null, activatedBy: null }, { createdAt: iso(110 * MIN) }),
  ];
})() : [];

/* The pipeline block's case (#2072) runs the eight-stage chain with its
   current stage named in 44 characters: too long to keep "✓3" and "+4" beside
   it in a 390 px card, so the card's fold has to reach the stage alone. */
const UPLOAD_UI = FLAT ? "verify-backward-compatibility-and-migrations" : "build-ui";
/* And a two-stage lane whose current stage is named in 86 characters: too long
   for a 390 px card's line even alone, so its name wraps inside the pill. */
const ATTACH_VERIFY = FLAT ? "confirm-each-attachment-arrives-whole-on-the-phone-the-desktop-and-the-telegram-bridge" : "verify";

/* The assignments a task's lanes leave behind: one per stage attempt, three
   handshake retries after a lane's first review, and one per review round. */
function laneAssignments(prefix: string, daysAgo: number, lanes: ReadonlyArray<readonly [string, readonly string[]]>, rounds: number) {
  const rows: Array<Record<string, unknown>> = [];
  const add = (clientAttemptId: string) => {
    const n = rows.length + 1;
    rows.push({ launchId: `launch-${prefix}-${n}`, clientAttemptId, path: null, conversationId: `conversation_${prefix}-${n}`, panePid: null, state: "linked", error: null, at: iso(daysAgo * 24 * 60 * MIN - n * 25 * MIN), engine: n % 3 ? "claude" : "codex" });
  };
  lanes.forEach(([lane, stages], laneIndex) => stages.forEach((stageId, index) => {
    add(`pipeline_${lane}_${stageId}_${index + 1}`);
    if (laneIndex === 1 && index === 1) for (let retry = 1; retry <= 3; retry += 1) add(`handshake_retry_${retry}_pipeline_${lane}_${stageId}_${index + 1}`);
  }));
  for (let round = 1; round <= rounds; round += 1) add(`flow_${prefix}${round}_round${round}`);
  return rows;
}
const sqliteRows = UNSTARTED ? laneAssignments("sqlite", 5, [
  ["a1", ["design", "build", "review", "build", "review", "build", "review", "build", "review", "review"]],
  ["a2", ["build", "review", "build", "review"]],
  ["a3", ["build", "review", "build", "review"]],
  ["a4", ["fix", "review"]],
  ["a5", ["build", "review", "build"]],
  ["a6", ["build"]],
  ["a7", ["fix", "review", "fix", "review", "fix", "review", "fix", "review"]],
  ["a8", ["review"]],
  ["slice4", ["build"]],
  ["slice5", ["build"]],
], 5) : [];
const flowsRows = UNSTARTED ? laneAssignments("flows", 4, [
  ["b1", ["design"]],
  ["b2", ["build", "review"]],
  ["b4", ["build", "review", "build", "review", "build"]],
  ["b5", ["build", "review", "build", "build"]],
  ["b6", ["build", "review", "build", "review", "build"]],
  ["b7", ["review", "build"]],
  ["s4", ["build"]],
  ["s5", ["build"]],
], 3) : [];
const mixedRows = UNSTARTED ? laneAssignments("mixed", 3, [["c1", ["build", "review", "build", "review"]]], 0) : [];
/* A lane of the task's own: its one build attempt ran the assignment's conversation. */
function ownLane(id: string, title: string, taskId: string, state: string, rows: ReadonlyArray<Record<string, unknown>>, daysAgo: number): Pipeline {
  const row = rows.find((entry) => String(entry.clientAttemptId).startsWith(`pipeline_${id}_`))!;
  const at = daysAgo * 24 * 60 * MIN;
  return pipeline(`p-${id}`, title, taskId, state, [stage("build", "builder", null)],
    [{ stageId: "build", attempts: [attempt(1, "passed", null, { launchId: row.launchId, conversationId: row.conversationId, startedAt: iso(at), completedAt: iso(at - 40 * MIN), verdict: { status: "pass", findings: [] } })] }],
    null, { createdAt: iso(at + 10 * MIN), closedAt: iso(at - 45 * MIN) });
}
const unstartedPipelines: Pipeline[] = UNSTARTED ? [
  ownLane("slice4", L("State in SQLite, slice 4: the bridge stores", "Стан у SQLite, зріз 4: сховища мосту"), "t-lanes-sqlite", "completed", sqliteRows, 2),
  ownLane("slice5", L("State in SQLite, slice 5: the operator's small stores", "Стан у SQLite, зріз 5: дрібні сховища оператора"), "t-lanes-sqlite", "closed", sqliteRows, 2),
  ownLane("s4", L("Retire flows, slice 4: decode old definitions", "Прибрати флоу, зріз 4: декодувати старі визначення"), "t-lanes-flows", "completed", flowsRows, 2),
  ownLane("s5", L("Retire flows, slice 5: freeze flows", "Прибрати флоу, зріз 5: заморозити флоу"), "t-lanes-flows", "closed", flowsRows, 2),
] : [];

const wallRows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({
  path: `/elsewhere/${prefix}-${index + 1}.jsonl`, conversationId: `conversation_${prefix}-${index + 1}`, panePid: null, state: "linked", error: null, at: iso((3 * 60 + (count - index) * 12) * MIN),
}));
const wallPipelines: Pipeline[] = WALL ? (() => {
  const run = (stageId: string, count: number, offset: number, via: string | null) => ({
    stageId,
    attempts: Array.from({ length: count }, (_, index) => attempt(index + 1, "passed", null, {
      startedAt: iso((offset + index * 30) * MIN), completedAt: iso((offset + index * 30 - 20) * MIN), verdict: { status: "pass", findings: [] },
      ...(via ? { activatedBy: { stageId: via, attempt: index + 1, edge: "pass" } } : {}),
    })),
  });
  return [pipeline("p-wall", L("The privacy gate admits the sanctioned relay address", "Шлюз приватності пропускає дозволену адресу ретранслятора"), "t-wall", "completed",
    [stage("build", "builder", "verify"), stage("verify", "verifier", "fix"), stage("fix", "builder", null)],
    [run("build", 3, 600, null), run("verify", 3, 580, "build"), run("fix", 3, 560, "verify")],
    null, { closedAt: iso(150 * MIN) })];
})() : [];

const stageChainPipelines: Pipeline[] = STAGE_CHAIN ? (() => {
  const done = (at: number) => ({ startedAt: iso(at * MIN), completedAt: iso((at - 6) * MIN) });
  const passVia = (stageId: string) => ({ activatedBy: { stageId, attempt: 1, edge: "pass" } });
  const failVia = (stageId: string) => ({ activatedBy: { stageId, attempt: 1, edge: "fail" } });
  /* The operator's lane: Build, Review fired once of three, the branch Review fix. */
  const operator = (id: string, taskId: string, state: string) => pipeline(id, L("Keep the review fix on the card", "Залишити виправлення рев’ю на картці"), taskId, state,
    [stage("build", "builder", "review"), stage("review", "reviewer", null, { kind: "run", onFail: { to: "review-fix", maxRounds: 3 } }), stage("review-fix", "builder", "review")],
    [
      { stageId: "build", attempts: [attempt(1, "passed", null, done(90))] },
      { stageId: "review", attempts: [attempt(1, "failed", null, { ...done(70), ...passVia("build") })] },
      { stageId: "review-fix", attempts: [attempt(1, "passed", null, { ...done(60), ...failVia("review") })] },
    ], null, { closedAt: iso(50 * MIN) });
  return [
    operator("p-chain-operator", "t-chain-operator", "completed"),
    operator("p-chain-wide", "t-chain-wide", "completed"),
    /* A stage after the reviewer: the rail passes beside the branch to it. */
    pipeline("p-chain-through", L("Critique, then review, with a fix between", "Критика, потім рев’ю, з виправленням між ними"), "t-chain-through", "completed",
      [stage("build", "builder", "critique"), stage("critique", "architect", "review", { onFail: { to: "critique-fix", maxRounds: 2 } }), stage("critique-fix", "builder", "critique"), stage("review", "reviewer", null, { kind: "run" })],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(90))] },
        { stageId: "critique", attempts: [attempt(1, "failed", null, { ...done(70), ...passVia("build") }), attempt(2, "passed", null, { ...done(50), ...passVia("critique-fix") })] },
        { stageId: "critique-fix", attempts: [attempt(1, "passed", null, { ...done(60), ...failVia("critique") })] },
        { stageId: "review", attempts: [attempt(1, "passed", null, { ...done(40), ...passVia("critique") })] },
      ], null, { closedAt: iso(30 * MIN) }),
    /* A running stage, a stage no attempt reached, and one name too long for the lane. */
    pipeline("p-chain-live", L("Build, review and merge the export", "Зібрати, переглянути і злити експорт"), "t-chain-live", "running",
      [stage("build", "builder", "review"), stage("review", "reviewer", "merge", { kind: "run" }), stage("merge", "cleaner", null)],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(30))] },
        { stageId: "review", attempts: [attempt(1, "running", null, { startedAt: iso(10 * MIN), ...passVia("build") })] },
      ], { stageId: "review", state: "running", input: null, activatedBy: null }),
    pipeline("p-chain-long", L("Confirm every attachment arrives whole", "Підтвердити, що кожне вкладення доходить цілим"), "t-chain-long", "running",
      [stage("build", "builder", "confirm-each-attachment-arrives-whole-on-the-phone-the-desktop-and-the-bridge"), stage("confirm-each-attachment-arrives-whole-on-the-phone-the-desktop-and-the-bridge", "verifier", null)],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(30))] },
        { stageId: "confirm-each-attachment-arrives-whole-on-the-phone-the-desktop-and-the-bridge", attempts: [attempt(1, "running", null, { startedAt: iso(8 * MIN), ...passVia("build") })] },
      ], { stageId: "confirm-each-attachment-arrives-whole-on-the-phone-the-desktop-and-the-bridge", state: "running", input: null, activatedBy: null }),
    /* The wide row hangs a fix under its gate: two gates, each with its own fix; Review fired once, Visual runs, Ui fix has no attempt. */
    pipeline("p-chain-gates", L("Review and check the export screens", "Переглянути і перевірити екрани експорту"), "t-chain-gates", "running",
      [stage("build", "builder", "review"), stage("review", "reviewer", "visual", { kind: "run", onFail: { to: "fix", maxRounds: 2 } }), stage("visual", "reviewer", null, { kind: "run", onFail: { to: "ui-fix", maxRounds: 2 } }), stage("fix", "builder", "review"), stage("ui-fix", "builder", "visual")],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(90))] },
        { stageId: "review", attempts: [attempt(1, "failed", null, { ...done(70), ...passVia("build") }), attempt(2, "passed", null, { ...done(50), ...passVia("fix") })] },
        { stageId: "fix", attempts: [attempt(1, "passed", null, { ...done(60), ...failVia("review") })] },
        { stageId: "visual", attempts: [attempt(1, "running", null, { startedAt: iso(10 * MIN), ...passVia("review") })] },
      ], { stageId: "visual", state: "running", input: null, activatedBy: null }),
    /* Two gates in a row, each with a fix wider than its gate and no attempt yet: the earlier fix takes the room up to the later fix, and wraps at spaces only. */
    pipeline("p-chain-gates-long", L("Critique and review the sync screens", "Критика і рев’ю екранів синхронізації"), "t-chain-gates-long", "running",
      [stage("build", "builder", "critique"), stage("critique", "architect", "review", { onFail: { to: "critique-fix", maxRounds: 2 } }), stage("review", "reviewer", null, { kind: "run", onFail: { to: "review-fix", maxRounds: 2 } }), stage("critique-fix", "builder", "critique"), stage("review-fix", "builder", "review")],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(90))] },
        { stageId: "critique", attempts: [attempt(1, "passed", null, { ...done(70), ...passVia("build") })] },
        { stageId: "review", attempts: [attempt(1, "running", null, { startedAt: iso(10 * MIN), ...passVia("critique") })] },
      ], { stageId: "review", state: "running", input: null, activatedBy: null }),
    /* One fix shared by two gates is drawn once, under the first; it runs now because Visual failed. */
    pipeline("p-chain-shared", L("Review and check the import screens", "Переглянути і перевірити екрани імпорту"), "t-chain-shared", "running",
      [stage("build", "builder", "review"), stage("review", "reviewer", "visual", { kind: "run", onFail: { to: "fix", maxRounds: 2 } }), stage("visual", "reviewer", "merge", { kind: "run", onFail: { to: "fix", maxRounds: 2 } }), stage("fix", "builder", "review"), stage("merge", "cleaner", null)],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(90))] },
        { stageId: "review", attempts: [attempt(1, "passed", null, { ...done(70), ...passVia("build") })] },
        { stageId: "visual", attempts: [attempt(1, "failed", null, { ...done(50), ...passVia("review") })] },
        { stageId: "fix", attempts: [attempt(1, "running", null, { startedAt: iso(10 * MIN), ...failVia("visual") })] },
      ], { stageId: "fix", state: "running", input: null, activatedBy: failVia("visual").activatedBy }),
    /* A fix that failed with a stage after its gate: the lane waits on the operator. */
    pipeline("p-chain-failed", L("Critique the sync, then review it", "Критика синхронізації, потім рев’ю"), "t-chain-failed", "needs_decision",
      [stage("build", "builder", "critique"), stage("critique", "architect", "review", { onFail: { to: "critique-fix", maxRounds: 2 } }), stage("critique-fix", "builder", "critique"), stage("review", "reviewer", null, { kind: "run" })],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(90))] },
        { stageId: "critique", attempts: [attempt(1, "failed", null, { ...done(70), ...passVia("build") })] },
        { stageId: "critique-fix", attempts: [attempt(1, "failed", null, { ...done(60), ...failVia("critique") })] },
      ], { stageId: "critique-fix", state: "needs_decision", input: null, activatedBy: null }),
    /* A fix with a name wider than its gate: the fix wraps inside its pill, the pass stages stay on one line, nothing overlaps. */
    pipeline("p-chain-wide-long", L("Check every attachment on arrival", "Перевірити кожне вкладення при надходженні"), "t-chain-wide-long", "running",
      [stage("build", "builder", "review"), stage("review", "reviewer", "merge", { kind: "run", onFail: { to: "review-fix-after-the-attachment-check", maxRounds: 2 } }), stage("review-fix-after-the-attachment-check", "builder", "review"), stage("merge", "cleaner", null)],
      [
        { stageId: "build", attempts: [attempt(1, "passed", null, done(90))] },
        { stageId: "review", attempts: [attempt(1, "failed", null, { ...done(70), ...passVia("build") })] },
        { stageId: "review-fix-after-the-attachment-check", attempts: [attempt(1, "running", null, { startedAt: iso(10 * MIN), ...failVia("review") })] },
      ], { stageId: "review-fix-after-the-attachment-check", state: "running", input: null, activatedBy: failVia("review").activatedBy }),
  ];
})() : [];

/* `?scenario=cloud-checks`: one running lane on its task's card, whose stage
   carries its own checks choice; `checks=` frames the read and write failures. */
const CLOUD_CHECKS = SCENARIO === "cloud-checks";
const cloudChecks = createChecksFixtureRoute((new URLSearchParams(location.search).get("checks") ?? "ok") as ChecksFixtureMode, { lanes: { "lane-cloud-checks": "local" }, stages: { "lane-cloud-checks implement": "cloud" } });
/* The cloud-checks scenario's lane: it stands on «implement», whose own choice differs from the lane's. */
const cloudChecksPipelines: Pipeline[] = CLOUD_CHECKS ? [pipeline("lane-cloud-checks", "Run heavy checks in Codex Cloud", "t-cloud-checks", "running",
  [stage("implement", "builder", "review"), stage("review", "reviewer", null)], [],
  { stageId: "implement", state: "running", input: null, activatedBy: null })] : [];
/* `?scenario=stage-place`: one lane whose stage ran in the cloud, whose next one moved to this machine and keeps its cause, and one still configured for the cloud. */
const STAGE_PLACE = SCENARIO === "stage-place";
const stagePlacePipelines: Pipeline[] = STAGE_PLACE ? [pipeline("lane-stage-place", L("Run a stage in Claude Code cloud", "Запустити етап у хмарі Claude Code"), "t-stage-place", "running",
  [stage("implement", "builder", "review", { runtime: "claude-cloud" }), stage("review", "builder", "verify", { runtime: "claude-cloud" }), stage("verify", "builder", null, { runtime: "claude-cloud" })],
  [
    { stageId: "implement", attempts: [attempt(1, "passed", null, { completedAt: iso(30 * MIN), definition: { runtime: "claude-cloud" }, cloud: { phase: "completed", taskId: "task_7f3a9c21", taskUrl: "https://example.com/cloud/tasks/task_7f3a9c21" } })] },
    { stageId: "review", attempts: [attempt(1, "running", null, { definition: { runtime: "claude-cloud" }, cloud: { phase: "failed", fallback: { at: iso(5 * MIN), reason: "Claude Cloud session can write to GitHub; read-only access was not proven, so no assignment was sent. Connect GitHub read-only for this account (docs/design/claude-code-cloud.md, setup step 2)" } } })] },
  ],
  { stageId: "review", state: "running", input: null, activatedBy: null })] : [];
/* `?scenario=cloud-pair&side=local|cloud&runtime=<runtime>&state=<state>&last=<seconds>`: one lane whose builder
   ran here or in the cloud, with the same role, state and account, so the two conversations can be framed side by
   side. The driver answers the log read and the transcript read with the same steps; `last` is the newest one's age. */
const CLOUD_PAIR = SCENARIO === "cloud-pair";
const PAIR = new URLSearchParams(location.search);
const PAIR_RUNTIME = PAIR.get("runtime") === "codex-cloud" ? "codex-cloud" : "claude-cloud";
const PAIR_STATE = PAIR.get("state") ?? "running";
/* `&long=1`: a title and a model name far wider than a phone's header. */
const PAIR_LONG = PAIR.has("long");
const PAIR_TASK = PAIR_LONG
  ? L("Export finished lanes with every column in the old order and a row for each empty lane", "Експорт завершених смуг з усіма стовпцями в старому порядку та рядком для кожної порожньої")
  : L("Export finished lanes", "Експорт завершених смуг");
const cloudPairPipelines: Pipeline[] = CLOUD_PAIR ? (() => {
  const engine = PAIR_RUNTIME === "codex-cloud" ? "codex" : "claude";
  const running = PAIR_STATE === "running";
  /* `failed`: the turn itself failed. `unresolved`: the stage was given up with the turn's end unknown.
     `saving`: the turn completed and the lane is still saving it, so the attempt has no end yet. */
  const unresolved = PAIR_STATE === "unresolved", saving = PAIR_STATE === "saving";
  const state = running ? "running" : PAIR_STATE === "failed" || unresolved ? "failed" : saving ? "committing" : "passed";
  const effectiveRole = { ...role("builder", engine), model: PAIR_LONG ? (engine === "claude" ? "claude-opus-5-5-extended-preview-20261224" : "gpt-5.6-codex-max-extended-preview") : engine === "claude" ? "opus" : "gpt-5.6" };
  const over = { effectiveRole, startedAt: iso(4 * MIN), completedAt: running || saving ? null : iso(Number(PAIR.get("last") ?? 60)), accountId: "default",
    ...(state === "passed" ? { verdict: { status: "pass", findings: [] } } : {}) };
  const file = PAIR.get("side") === "local" ? add(conversation("pair-build", `Implement · ${PAIR_TASK}`, {
    engine, fmt: engine, root: engine === "claude" ? "claude-projects" : "codex-sessions", model: effectiveRole.model, effort: "high", mtime: now - Number(PAIR.get("last") ?? 60),
    ...(running ? { activity: "live", proc: "running", pid: 4_402, authoritativeTurn: { state: "busy", source: "lifecycle", terminalAt: null }, lastTurn: { startedAt: (now - 4 * MIN) * 1_000, endedAt: null } }
      : { activity: "idle", proc: state === "failed" ? "killed" : null, pid: null, lastTurn: { startedAt: (now - 4 * MIN) * 1_000, endedAt: state === "failed" ? null : (now - Number(PAIR.get("last") ?? 60)) * 1_000 } }),
  })) : null;
  const cloud = { definition: { runtime: PAIR_RUNTIME }, cloud: { phase: running || saving ? "polling" : state === "failed" ? "failed" : "completed", taskId: "session_fixture",
    ...(PAIR_STATE === "failed" ? { failureConfirmed: true } : {}), ...(saving ? { save: { completed: true, failures: 0, nextAt: iso(0) } } : {}),
    taskUrl: "https://example.com/cloud/session_fixture", thread: { threadId: "session_fixture", turnId: "turn_fixture" }, accountId: "default", model: null } };
  return [pipeline("lane-cloud-pair", PAIR_TASK, "t-cloud-pair", running || saving ? "running" : state === "failed" ? "needs_decision" : "completed",
    [stage("implement", "builder", "review", file ? {} : { runtime: PAIR_RUNTIME, effectiveRole }), stage("review", "reviewer", null)],
    [{ stageId: "implement", attempts: [attempt(1, state, file, { ...over, ...(file ? {} : cloud) })] }],
    { stageId: "implement", state, input: null, activatedBy: null })];
})() : [];
/* `?scenario=codex-refusal-move`: Codex refused the review stage twice as a cybersecurity risk, so the
   controller moved the stage to Claude Opus; its third attempt runs there and the card says why. */
const CODEX_REFUSAL_MOVE = SCENARIO === "codex-refusal-move";
const codexRefusalPipelines: Pipeline[] = CODEX_REFUSAL_MOVE ? [pipeline("lane-codex-refusal", L("Harden the upload token check", "Посилити перевірку токена завантаження"), "t-codex-refusal", "running",
  [stage("implement", "builder", "review"), stage("review", "builder", null)],
  [
    { stageId: "implement", attempts: [attempt(1, "passed", null, { completedAt: iso(40 * MIN) })] },
    { stageId: "review", attempts: [
      attempt(1, "failed", null, { effectiveRole: role("builder", "codex"), completedAt: iso(30 * MIN), error: "stage cut by Codex cybersecurity refusal" }),
      attempt(2, "failed", null, { effectiveRole: role("builder", "codex"), completedAt: iso(20 * MIN), error: "stage cut by Codex cybersecurity refusal" }),
      attempt(3, "running", null, { startedAt: iso(19 * MIN) }),
    ] },
  ],
  { stageId: "review", state: "running", input: null, activatedBy: null },
  { graphEdits: [{ seq: 1, at: iso(20 * MIN), actor: { kind: "agent", role: "pipeline-controller", conversationId: null }, action: "override-stage",
    stageId: "review", pipelineState: "running", effect: "pending-next-attempt", appliesFromAttempt: 3, cause: "codex-cybersecurity-refusal",
    summary: "moved stage review to Claude opus high after Codex refused it twice as a cybersecurity risk; applies from attempt 3" }] })] : [];
/* `?scenario=lane-question` (#5088): the lane's builder stopped with a question for the operator. The
   answer goes from the card itself over `resolve-decision`, with no orchestrator seat in the way. */
const LANE_QUESTION = SCENARIO === "lane-question";
const LANE_QUESTION_TEXT = L(
  "Do you allow shipping the macOS installer unsigned in this release? I recommend yes: the certificate arrives next week, and an unsigned build only shows a warning on first launch. The other option is to hold the release until the certificate arrives.",
  "Чи дозволяєте випустити інсталятор для macOS без підпису в цьому релізі? Рекомендую так: сертифікат прийде наступного тижня, а непідписана збірка лише покаже попередження під час першого запуску. Інший варіант — затримати реліз до сертифіката.",
);
const laneQuestionReport = { seq: 1, at: iso(12 * MIN), actor: { kind: "agent", role: "builder", conversationId: null }, verdict: { status: "needs_decision", findings: [] }, summary: LANE_QUESTION_TEXT, provenance: { state: "complete", outputs: [] }, calls: 1 };
const laneQuestionPipelines: Pipeline[] = LANE_QUESTION ? [pipeline("lane-question", L("Build the macOS installer", "Зібрати інсталятор для macOS"), "t-lane-question", "needs_decision",
  [stage("implement", "builder", "verify"), stage("verify", "builder", null)],
  [{ stageId: "implement", attempts: [attempt(1, "needs_decision", null, { startedAt: iso(40 * MIN), completedAt: iso(12 * MIN), verdict: { status: "needs_decision", findings: [] }, report: laneQuestionReport })] }],
  { stageId: "implement", state: "needs_decision", input: null, activatedBy: null },
  { stageReports: [{ seq: 1, at: iso(12 * MIN), actor: laneQuestionReport.actor, stageId: "implement", attempt: 1, status: "needs_decision", findings: 0, replaces: null, summary: LANE_QUESTION_TEXT }] })] : [];
/* The scenario's record revision, as `GET /api/pipelines/:id` answers it: every accepted write moves it. */
const laneRevisions = new Map<string, number>();
const laneRevision = (id: string) => (laneRevisions.get(id) ?? 1).toString(16).padStart(64, "0");
const bumpLaneRevision = (id: string) => laneRevisions.set(id, (laneRevisions.get(id) ?? 1) + 1);
/* `?scenario=stageshapes` (redesign S2): one lane per graph shape the Stages window must draw, each on a task of
   its own, with invented stage ids and text (`stageShapes.fixture.ts`, which the phone's fixture reads too). */
const STAGE_SHAPES = SCENARIO === "stageshapes";
const stageShapeLanes = STAGE_SHAPES ? buildStageShapes({
  project: PROJECT, iso, L,
  file: (id, title, state) => {
    const made = add(conversation(`shape-${id}`, title, state === "working" ? working({ plan: { current: "Reading the findings" } }) : state === "asking" ? {
      mtime: now - 9 * MIN, lastTurn: { startedAt: (now - 14 * MIN) * 1_000, endedAt: (now - 10 * MIN) * 1_000 },
      pendingQuestion: { kind: "question", toolUseId: `tool-shape-${id}`, transcriptPath: `/repo/shape-${id}.jsonl`, pid: 1, askedAt: iso(9 * MIN), questions: [{ question: L("Should the report keep the header row when it is exported as CSV?", "Чи лишати рядок заголовків у звіті, коли його експортують у CSV?"), header: "Export", multiSelect: false, options: [] }] },
    } : { mtime: now - 300 * MIN }));
    return { path: made.path, conversationId: made.conversationId! };
  },
}) : [];
const shapePipelines: Pipeline[] = stageShapeLanes.map((entry) => entry.pipeline);
const shapeTasks = (): BoardTask[] => stageShapeLanes.map((entry, index) => task(`t-shape-${entry.slug}`, "assigned", entry.pipeline.task, "", (index + 1) * MIN));


const pipelines: Pipeline[] = [
  ...shapePipelines,
  ...stagePlacePipelines,
  ...cloudPairPipelines,
  ...codexRefusalPipelines,
  ...laneQuestionPipelines,
  ...cloudChecksPipelines,
  ...wallPipelines,
  ...unstartedPipelines,
  ...stageChainPipelines,
  ...flatPipelines,
  ...reviewSpentPipelines,
  ...reviewStopPipelines,
  ...accountHiddenPipelines,
  ...mergeStatePipelines,
  ...soundCaptionPipelines,
  ...engineNextPipelines,
  ...taskFinishPipelines,
  ...balancePipelines,
  ...arcPipelines,
  ...labelPipelines,
  ...marksPipelines,
  ...glyphPipelines,
  ...glyphAgyPipelines,
  ...loopsPipelines,
  ...manyPipelines,
  pipeline("p-search", "Restore search results after the index rebuild", "t-search", "running",
    [stage("implement", "builder", "review"), stage("review", "reviewer", "verify"), stage("verify", "verifier", "merge", { onFail: { to: "implement", maxRounds: 2 } }), stage("merge", "cleaner", null)],
    [
      { stageId: "implement", attempts: [
        attempt(1, "passed", searchImpl1),
        attempt(2, "passed", searchImpl2, { activatedBy: { stageId: "verify", attempt: 1, edge: "fail" } }),
        /* Lineage-adopted: the engine copies the source attempt's provenance onto it. */
        ...(searchHelper ? [attempt(3, "passed", searchHelper, { historical: true, activatedBy: { stageId: "verify", attempt: 1, edge: "fail" }, startedAt: iso(55 * MIN) })] : []),
      ] },
      { stageId: "review", attempts: [attempt(1, "passed", searchRev, { ...flowOf("flow-search-review"), reviewFlowSync: { generation: "g1", roundCount: 2, implementerHeadSha: null, reviewerHeadSha: null, verdict: null, relayState: "approved", terminalState: null } })] },
      { stageId: "verify", attempts: [attempt(1, "failed", searchVer1), attempt(2, "running", searchVer2, { activatedBy: { stageId: "review", attempt: 1, edge: "pass" } })] },
    ],
    { stageId: "verify", state: "running", input: null, activatedBy: null }),
  pipeline("p-upload", "Redesign attachment upload for large files", "t-upload", "running",
    [stage("plan", "architect", "build-api"), stage("build-api", "builder", "review-api"), stage("review-api", "reviewer", UPLOAD_UI), stage(UPLOAD_UI, "builder", "review-ui"), stage("review-ui", "reviewer", "verify"), stage("verify", "verifier", "docs", { onFail: { to: UPLOAD_UI, maxRounds: 2 } }), stage("docs", "builder", "merge"), stage("merge", "cleaner", null)],
    [
      { stageId: "plan", attempts: [attempt(1, "passed", uploadPlan)] },
      { stageId: "build-api", attempts: [attempt(1, "passed", uploadApi)] },
      { stageId: "review-api", attempts: [attempt(1, "passed", uploadRevApi, { ...flowOf("flow-upload-review-api"), reviewFlowSync: { generation: "g2", roundCount: 2, implementerHeadSha: null, reviewerHeadSha: null, verdict: null, relayState: "approved", terminalState: null } })] },
      { stageId: UPLOAD_UI, attempts: [attempt(1, "running", uploadUi)] },
    ],
    { stageId: UPLOAD_UI, state: "running", input: null, activatedBy: null }),
  pipeline("p-links", "Repair old links in the release notes", "t-links", "needs_decision",
    [stage("implement", "builder", "review"), stage("review", "reviewer", null)],
    [{ stageId: "implement", attempts: [attempt(1, "needs_decision", linksImpl)] }],
    { stageId: "implement", state: "running", input: null, activatedBy: null }),
  pipeline("p-limits", "Show the account limit reset time on the card", "t-limits", "needs_decision",
    [stage("build", "builder", "review", { onFail: { to: "diagnose", maxRounds: 1 } }), stage("review", "reviewer", null), stage("diagnose", "architect", null)],
    [
      { stageId: "build", attempts: [attempt(1, "failed", limitsBuild)] },
      { stageId: "diagnose", attempts: [attempt(1, "needs_decision", limitsDiag, { activatedBy: { stageId: "build", attempt: 1, edge: "fail" } })] },
    ],
    { stageId: "diagnose", state: "running", input: null, activatedBy: null }),
  pipeline("p-attach", "Finish responsive native attachment delivery", "t-attach", "running",
    [stage("build", "builder", ATTACH_VERIFY), stage(ATTACH_VERIFY, "verifier", null)],
    [{ stageId: "build", attempts: [attempt(1, "passed", attachBuild)] }, { stageId: ATTACH_VERIFY, attempts: [attempt(1, "running", attachVerify)] }],
    { stageId: ATTACH_VERIFY, state: "running", input: null, activatedBy: null }),
  pipeline("p-compact", "Compact board stages and separate history from live work", "t-compact", "completed",
    [stage("build", "builder", "review"), stage("review", "reviewer", "verify"), stage("verify", "verifier", null)],
    [
      { stageId: "build", attempts: [attempt(1, "passed", compactBuild)] },
      { stageId: "review", attempts: [attempt(1, "passed", compactRev, { ...flowOf("flow-compact-review"), reviewFlowSync: { generation: "g3", roundCount: 1, implementerHeadSha: null, reviewerHeadSha: null, verdict: null, relayState: "approved", terminalState: null } })] },
      { stageId: "verify", attempts: [attempt(1, "passed", compactVer)] },
    ],
    null),
  ...(roundsBuild && roundsReview ? [pipeline("p-rounds", "Rework the retry banner until review passes", "t-rounds", "running",
    [stage("build", "builder", "review"), stage("review", "reviewer", null)],
    [
      { stageId: "build", attempts: [attempt(1, "passed", roundsBuild, { startedAt: iso(4 * 60 * MIN) })] },
      { stageId: "review", attempts: [attempt(1, "reviewing", roundsReview, { flowId: "flow-rounds-review", startedAt: iso(3 * 60 * MIN) })] },
    ],
    { stageId: "review", state: "reviewing", input: null, activatedBy: null })] : []),
];

if (CPU_QUEUE) {
  Object.assign(searchVer2, { activity: "idle", proc: null, pid: null, authoritativeTurn: { state: "terminal", source: "lifecycle", terminalAt: iso(5 * MIN) }, lastTurn: { startedAt: (now - 400) * 1_000, endedAt: (now - 300) * 1_000 } });
  const waiting = pipelines.find(p => p.id === "p-search")!;
  waiting.stateDetail = `Waiting for the CPU queue · ${SCENARIO === "cpu-queue-stalled" ? "7th · stalled for 62 min" : SCENARIO === "cpu-pressure" ? "1st · held by CPU pressure · waited 4 min" : "2nd · waited 7 min"} · high priority · Viewer publication: owner; owner viewer, epoch 1`;
  waiting.cursor = { stageId: "verify", state: "pending", input: null, activatedBy: null };
  waiting.runs.find(r => r.stageId === "verify")!.attempts = [attempt(3, "pending", null, { startedAt: null })] as Pipeline["runs"][number]["attempts"];
}

if (STAGES) {
  for (const record of pipelines) {
    for (const entry of record.stages) {
      const prompt = PROMPTS[`${record.id}:${entry.id}`];
      if (prompt) entry.prompt = prompt;
    }
  }
  /* As the prototype's fixture has them: each attempt names the edge that
     started it, and Review ran once per Implement attempt. */
  type Run = { stageId: string; attempts: Array<Record<string, unknown>> };
  const runsOf = (id: string) => (pipelines.find((entry) => entry.id === id)!.runs as unknown as Run[]);
  const upload = runsOf("p-upload");
  const chain = ["plan", "build-api", "review-api", "build-ui"];
  for (const run of upload) {
    const previous = chain[chain.indexOf(run.stageId) - 1];
    if (previous) run.attempts[0]!.activatedBy = { stageId: previous, attempt: 1, edge: "pass" };
  }
  const search = runsOf("p-search");
  const review = search.find((run) => run.stageId === "review")!;
  review.attempts = [
    attempt(1, "passed", searchRevFirst, { startedAt: iso(120 * MIN), activatedBy: { stageId: "implement", attempt: 1, edge: "pass" } }),
    { ...review.attempts[0]!, n: 2, activatedBy: { stageId: "implement", attempt: 2, edge: "pass" } },
  ];
  const verify = search.find((run) => run.stageId === "verify")!;
  verify.attempts[0]!.activatedBy = { stageId: "review", attempt: 1, edge: "pass" };
  verify.attempts[1]!.activatedBy = { stageId: "review", attempt: 2, edge: "pass" };
}
if (ACCOUNTS) {
  /* K6: Docs names the account its first turn runs on; Merge leaves it to the project. The running Verify launched on account A. */
  const uploadDocs = pipelines.find((entry) => entry.id === "p-upload")!.stages.find((entry) => entry.id === "docs")!;
  uploadDocs.account = "account-c";
  const searchVerify = (pipelines.find((entry) => entry.id === "p-search")!.runs as unknown as Array<{ stageId: string; attempts: Array<Record<string, unknown>> }>).find((run) => run.stageId === "verify")!;
  searchVerify.attempts[1]!.accountId = "default";
}

/* K6: the accounts of each engine, as `GET /api/accounts` answers them, and the project's accounts (#1279). */
const resetIn = (minutes: number) => Math.floor(Date.now() / 1000) + minutes * 60;
const tierLimits = {
  session: { usedPercent: 12, resetsAt: resetIn(120), windowMinutes: 300 },
  weekly: { usedPercent: 30, resetsAt: resetIn(6000), windowMinutes: 10080 },
  tiers: CODENAME_TIERS ? [
    // The bucket key is a codename; the label is the provider's own, and the
    // label is what the operator must read (#1839).
    { tier: "nimbus_quill", label: "Fable", usedPercent: 88, resetsAt: resetIn(6000), windowMinutes: 10080 },
    // No label came with this one, so its bucket key is spelled out as words.
    { tier: "cedar_ember", usedPercent: 63, resetsAt: resetIn(6000), windowMinutes: 10080 },
  ] : [
    { tier: "fable", usedPercent: 88, resetsAt: resetIn(6000), windowMinutes: 10080 },
    { tier: "opus", usedPercent: 63, resetsAt: resetIn(6000), windowMinutes: 10080 },
  ],
  plan: "max", capturedAt: now,
};
const accountRow = (id: string, label: string, plan: string, usedPercent: number, resetsInMinutes: number, weekly: { usedPercent: number; resetsAt: number; windowMinutes: number } | null = null) => ({
  id, label, kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null,
  auth: { state: "authenticated", plan },
  limits: { state: "fresh", session: { usedPercent, resetsAt: resetIn(resetsInMinutes), windowMinutes: 300 }, weekly },
});
const accountsBody = {
  claude: {
    active: "default",
    accounts: [accountRow("default", "Account A", "Max", 72, 140), accountRow("account-c", "Account C", "Max", 18, 170, NEXT_CHOICE_FIXTURE ? { usedPercent: 36, resetsAt: resetIn(3 * 24 * 60 - 90), windowMinutes: 10080 } : null), accountRow("account-g", "Account G", "Pro", 41, 125), accountRow("account-e", "Account E", "Pro", 100, 80)],
    mutationLocked: false, migration: null, autoBalance: null,
  },
  codex: {
    active: "default",
    accounts: [accountRow("default", "Account B", "Pro", 35, 200), accountRow("account-d", "Account D", "Plus", 12, 230, NEXT_CHOICE_FIXTURE ? { usedPercent: 77, resetsAt: resetIn(3 * 24 * 60 - 90), windowMinutes: 10080 } : null)],
    mutationLocked: false, migration: null, autoBalance: null,
  },
};
/* `?railaccounts=N` (the system block, one line per account): each engine knows N accounts, the active one
   first. From the third on the readings are the states a line has to draw: an aged reading, and no reading at all. */
const RAIL_ACCOUNTS = Number(new URLSearchParams(location.search).get("railaccounts")) || 0;
if (RAIL_ACCOUNTS) {
  const plans = ["Max", "Pro", "Pro", "Max", "Plus", "Pro", "Max", "Pro"];
  const used = [72, 18, 41, 100, 55, 8, 64, 30];
  const roster = (letters: string): (typeof accountsBody)["claude"]["accounts"] => Array.from({ length: RAIL_ACCOUNTS }, (_, index) => {
    const row = accountRow(index === 0 ? "default" : `account-${index}`, `Account ${letters[index]}`, plans[index]!, used[index]!, 90 + 25 * index);
    if (index === 1 && RAIL_ACCOUNTS > 2) return { ...row, limits: { ...row.limits, state: "stale", checkedAt: iso(40 * MIN) } };
    if (index === 2 && RAIL_ACCOUNTS > 2) return { ...row, limits: null as never };
    return row;
  });
  accountsBody.claude.accounts = roster("ACEGIJKM");
  accountsBody.codex.accounts = roster("BDFHLNPQ");
}
/* Claude work in this project may use accounts A, C and E; Codex is unbound. */
const CLAUDE_ALLOWED = ["default", "account-c", "account-e"];
const bindingsBody = {
  project: PROJECT, projectName: PROJECT, bindings: [],
  engines: {
    claude: { engine: "claude", restricted: true, allowed: CLAUDE_ALLOWED.map((accountId) => ({ accountId, label: accountId })), carrying: [], outsidePool: [] },
    codex: { engine: "codex", restricted: false, allowed: accountsBody.codex.accounts.map((row) => ({ accountId: row.id, label: row.label })), carrying: [], outsidePool: [] },
  },
};

/* Review flows as the store keeps them: one per bound review stage, with its rounds. */
const reviewRole = { engine: "codex", model: "gpt-5.6", effort: "high" };
function reviewFlow(id: string, implementer: FileEntry, reviewer: FileEntry, verdicts: Array<"APPROVE" | "REQUEST_CHANGES">, startedAgo: number) {
  return {
    id, template: "implement-review-loop", project: PROJECT, cwd: "/repo", implementerPath: implementer.path, implementerConversationId: implementer.conversationId,
    roles: { implementer: { engine: "claude", model: "opus", effort: "high" }, reviewer: reviewRole }, baseRef: "0000000", baseMode: "merge-base", mode: "auto",
    reviewerMode: "headless", roundLimit: 5, state: "approved", stateDetail: null, createdAt: iso(startedAgo + 10 * MIN), closedAt: null,
    rounds: verdicts.map((verdict, index) => ({
      n: index + 1, reviewerPath: index === verdicts.length - 1 ? reviewer.path : null, reviewerConversationId: index === verdicts.length - 1 ? reviewer.conversationId : null,
      findingsPath: null, triggeredBy: "marker", readyNote: null, verdict, findingsCount: verdict === "APPROVE" ? 0 : 2, startedAt: iso(startedAgo - index * 20 * MIN),
    })),
  };
}
const flows = PIPELINES ? [
  reviewFlow("flow-search-review", searchImpl2, searchRev, ["APPROVE"], 45 * MIN),
  reviewFlow("flow-upload-review-api", uploadApi, uploadRevApi, ["REQUEST_CHANGES", "APPROVE"], 5 * 60 * MIN),
  reviewFlow("flow-compact-review", compactBuild, compactRev, ["APPROVE"], 2 * 24 * 60 * MIN),
  reviewFlow("flow-rounds-review", roundsBuild!, roundsReview!, ["REQUEST_CHANGES", "REQUEST_CHANGES", "REQUEST_CHANGES", "REQUEST_CHANGES", "APPROVE"], 3 * 60 * MIN),
] : LOOSE ? [reviewFlow("flow-export-review", exportImpl, exportReview!, ["APPROVE"], 30 * MIN)] : [];/* Ghost cards: the conversations behind them. */
const ghostOld = GHOSTS ? add(conversation("ghost-backfill", L("Migrate the invoice CSV importer to the new parser", "Перенести імпорт рахунків CSV на новий парсер"), { mtime: now - 3 * 24 * 60 * MIN, engine: "codex", model: "gpt-5.6" })) : null;
const ghostYoung = GHOSTS ? add(conversation("ghost-young", L("Starting on the settings audit", "Починаю аудит налаштувань"), working({ plan: { current: L("Reading the settings screen", "Читаю екран налаштувань") } }))) : null;
/* A launch whose receipt failed two minutes ago: no transcript, only its placeholder. */
const ghostFailed = GHOSTS ? add(conversation("ghost-failed", L("Rotate the webhook signing secret", "Замінити секрет підпису вебхуків"), {
  path: "spawn:launch-ghost-failed", size: 0, mtime: now - 2 * MIN, activityReason: "structured_spawn_failed",
  spawn: { launchId: "launch-ghost-failed", clientAttemptId: null, accountId: null, conversationId: "conversation_ghost-failed",
    state: "failed", initialMessage: "failed", retrySafe: true, error: "account limit reached: the weekly window resets in 3 days" },
})) : null;

/* The mixed card's launch whose receipt failed an hour ago: only its placeholder. */
const mixedFailed = UNSTARTED ? add(conversation("mixed-failed", L("Replay the missed webhook deliveries", "Повторити пропущені доставки вебхуків"), {
  path: "spawn:launch-mixed-failed", size: 0, mtime: now - 60 * MIN, activityReason: "structured_spawn_failed",
  spawn: { launchId: "launch-mixed-failed", clientAttemptId: null, accountId: null, conversationId: "conversation_mixed-failed",
    state: "failed", initialMessage: "failed", retrySafe: true, error: "account limit reached: the weekly window resets in 3 days" },
})) : null;

// The historical project corpus also used by the derivation audit.
if (PROJECT_DERIVATION) for (let i = 0; i < 280; i++) {
  const builder = add(conversation(`history-builder-${i}`, `Historical work ${i}`));
  const reviewers = [0, 1].map(j => add(conversation(`history-review-${i}-${j}`, `Historical review ${i}`)));
  const flow = reviewFlow(`history-flow-${i}`, builder, reviewers[1], ["REQUEST_CHANGES", "REQUEST_CHANGES", "REQUEST_CHANGES", "APPROVE"], 100000);
  flow.state = "closed";
  flows.push(flow);
}
let revision = 1;
function task(id: string, status: TaskStatus, title: string, description: string, updatedAgo: number, members: FileEntry[] = [], over: Partial<BoardTask> = {}): BoardTask {
  return {
    id, project: PROJECT, text: description ? `${title}\n${description}` : title, status, placement: "unplaced",
    assignments: members.map((member) => ({ path: member.path, conversationId: member.conversationId, panePid: null, state: "delivered", error: null, at: iso(updatedAgo) })),
    createdAt: iso(updatedAgo + 60 * MIN), updatedAt: iso(updatedAgo), revision: REV(revision++), ...over,
  } as BoardTask;
}

const tasks: BoardTask[] = [
  ...(SCENARIO === "finding-recurrence" ? [task("t-finding", "inbox", L("Investigate the recurring timeout", "Перевірити повторний тайм-аут"), L("The socket timed out again.", "Тайм-аут сокета повторився."), 2 * MIN, [], {
    findingKey: "socket-timeout", finding: { count: 3, lastSeenAt: iso(20 * MIN) },
  }), task("t-finding-held", "blocked", L("Review the recurring timeout", "Перевірити повторний тайм-аут у черзі"), L("The socket timed out again.", "Тайм-аут сокета повторився."), 45 * MIN, [], {
    findingKey: "held-socket-timeout", finding: { count: 12, lastSeenAt: iso(20 * MIN) },
    hold: { kind: "worker", note: L("After another task finishes", "Коли завершиться інша задача"), since: iso(45 * MIN), by: "agent" },
  })] : []),
  ...(SCENARIO === "status-note" ? [task("t-note", "inbox", L("Review the route changes", "Перевірити зміни маршрутів"), L("Preserve the route contracts.", "Зберегти контракти маршрутів."), 2 * MIN, [], { note: {
    text: L("Waiting for the independent review of the changed routes and their persistence checks. The agent is verifying how updates survive concurrent writes, reloads and a restarted server before moving this task to the next stage.", "Очікує незалежного рев’ю змінених маршрутів і перевірок збереження даних. Агент перевіряє, як оновлення переживають одночасні записи, перезавантаження сторінки та перезапуск сервера, перш ніж перевести задачу до наступного етапу."),
    author: { kind: "orchestrator" }, updatedAt: iso(2 * MIN),
  } })] : []),
  /* The one task carrying agent-facing details (#1834): the long context an
     agent needs, which the card folds behind its Details row instead of
     printing where the human description belongs. */
  task("t-search", "assigned", "Restore search results after the index rebuild", "Results vanish for ten minutes after a rebuild. Keep the old index live until the new one answers.", 4 * MIN, [], {
    details: [
      "Stage: implement. Worktree /repo/atlas, branch lane/search-index-swap.",
      "Read the swap path in src/search/indexSwap.ts before changing anything: the old index must answer every read until the new one reports ready, and the swap is one atomic rename.",
      "Files another lane holds, do not edit: src/search/query.ts, src/search/ranking.ts, src/search/analyzers/*.",
      "Rules: no new dependency; no schema change; the rebuild stays resumable; every refusal names its field.",
      "Gates: the typecheck, the touched tests by path, the build.",
      "Known state: rebuild-12 left a half-written segment under var/index/next; the reader already skips it, the writer does not.",
      "Reads that reproduce it: GET /search?q=atlas during a rebuild, then again after the swap.",
      "Prior attempt: lane/search-index-lock held the whole index for the rebuild and timed out the reads; do not take that path again.",
      "Answer the operator with what the reads returned, never with what the code intends.",
      "Report through the stage tool; the verdict is the only completion channel.",
    ].join("\n"),
  } as Partial<BoardTask>),
  task("t-upload", "assigned", "Redesign attachment upload for large files", "Resumable uploads for files over 100 MB: chunked API, a progress UI that survives a reload, and docs.", 2 * MIN),
  task("t-export", "assigned", "Simplify the export settings sheet", "Fold the eleven toggles into three sensible presets and one advanced disclosure.", 9 * MIN, [exportImpl, exportExplore]),
  task("t-links", "assigned", "Repair old links in the release notes", "", 17 * MIN),
  ...(FLAT ? [task("t-mobile", "assigned", L("Mobile data: stop repeated full-board downloads and hidden-tab traffic", "Мобільні дані: припинити повторні завантаження всієї дошки й трафік прихованих вкладок"), L("A phone with the board open keeps downloading the whole board every few seconds, even in a hidden tab.", "Телефон із відкритою дошкою кожні кілька секунд завантажує її всю, навіть у прихованій вкладці."), 1 * MIN)] : []),
  ...(FLAT ? [] : [task("t-merge-a", "assigned", "Merge the approved queue adapter release · merge", "", 26 * 60 * MIN),
  task("t-verify-a", "assigned", "Verify delivery recovery across transcript boundaries · verify", "", 30 * 60 * MIN)]),
  task("t-disk", "assigned", "Disk space: find what Docker, worktrees and temp storage hold", "", 41 * 60 * MIN),
  task("t-longtitle", "inbox", "You are the reviewer in an implement-review loop. Working directory is the lane worktree. Read the diff against the merge base, run the touched tests by path, and answer with one verdict block; do not change product source in this stage.", "", 3 * 60 * MIN),
  task("t-pending", "inbox", "", "", 6 * MIN, [pendingWorker], { origin: { kind: "launch", key: "launch-pending", refinement: "pending" } } as Partial<BoardTask>),
  task("t-onboarding", "inbox", "Write the first-run walkthrough", "Three screens, one action each. No tour bubbles.", 2 * 24 * 60 * MIN),
  /* One earlier conversation of this task is outside the scheme window. */
  task("t-auth", "blocked", "Passkey sign-in for the shared board", "Waiting on the domain decision before the relying-party id can be fixed.", 20 * 60 * MIN, [authImpl, conversation("auth-earlier", "Implementer: first passkey attempt")]),
  task("t-limits", "blocked", "Show the account limit reset time on the card", "", 3 * 24 * 60 * MIN),
  task("t-interrupt", "done", "Universal interrupt and stop for every engine", "", 8 * 60 * MIN),
  task("t-attach", "done", "Finish responsive native attachment delivery", "", 12 * 60 * MIN),
  task("t-compact", "done", "Compact board stages and separate history from live work", "", 2 * 24 * 60 * MIN),
  /* Done three days ago leaves the board (8fcf1be0a): t-voice stays an hour
     inside that window, t-queue is past it. */
  task("t-voice", "done", "Keep the orchestrator role when voice is enabled", "", 3 * 24 * 60 * MIN - 60 * MIN),
  task("t-queue", "done", "Preserve native queue recovery through journal compaction", "", 4 * 24 * 60 * MIN),
  task("t-old", "done", "An empty task someone took off the board", "", 9 * 24 * 60 * MIN, [], { board: "hidden" }),
  ...(PIPELINES ? [task("t-rounds", "assigned", "Rework the retry banner until review passes", "", 12 * MIN)] : []),
  ...(exportSource ? [task("t-csv-export", "assigned", L("CSV export fails on large projects: the worker runs out of memory past 50k rows", "Експорт CSV падає на великих проєктах: воркеру бракує пам’яті понад 50 тис. рядків"), L("Customers parse the file, so the format stays byte for byte.", "Клієнти розбирають файл, тож формат лишається байт у байт."), 11 * MIN, [exportSource])] : []),
  ...(SYNCED ? [
    task("t-rem-run", "assigned", L("Ship the synced task card", "Випустити картку синхронізованої задачі"), L("Show the other machine's stages on the card and mark it as managed there.", "Показати етапи з іншої машини на картці й позначити, що нею керують там."), 6 * MIN, [], { machine: STAGE_INSTALL } as Partial<BoardTask>),
    task("t-rem-wait", "assigned", L("Answer the deploy question on the stage box", "Відповісти на питання про розгортання на стенді"), "", 14 * MIN, [], { machine: STAGE_INSTALL } as Partial<BoardTask>),
    task("t-rem-old", "assigned", L("A task from a peer that predates lane rows", "Задача від вузла, що ще не знає про рядки етапів"), "", 31 * MIN, [], { machine: STAGE_INSTALL } as Partial<BoardTask>),
    task("t-rem-done", "done", L("Publish the linked boards guide", "Опублікувати посібник зі зв’язаних дошок"), "", 3 * 60 * MIN, [], { machine: STAGE_INSTALL } as Partial<BoardTask>),
  ] : []),
  ...(STAGE_SHAPES ? shapeTasks() : []),
  ...(SOUND_CAPTIONS ? [task("t-captions", "assigned", L("Sound captions: say what each sound means", "Підписи до звуків: що означає кожен"), "", 3 * MIN)] : []),
  ...(ENGINE_NEXT ? [
    task("t-engine", "assigned", L("Deploy does not wait for a dead launch", "Деплой не чекає мертвого запуску"), "", 1 * MIN),
    task("t-engine-paused", "assigned", L("Ready publication fix does not roll back through the queue", "Готове виправлення публікації не відкочується через чергу"), "", 2 * MIN),
    task("t-engine-long", "assigned", L("Hand the release to the next host only after it answers", "Передати реліз наступному хосту лише після його відповіді"), "", 3 * MIN),
  ] : []),
  ...(MANY ? [task("t-many", "assigned", "Kanban: say what each pipeline of a task does", "Five pipelines on one card: two running, three finished.", 5 * MIN)] : []),
  ...(MARKS ? [task("t-marks", "assigned", "Say who runs each stage, and how often an edge fired", "Two pipelines: one fail edge fired twice of three, one with its budget spent.", 4 * MIN)] : []),
  ...(GLYPHS ? [
    task("t-glyphs-run", "assigned", L("Every model at work", "Кожна модель у роботі"), L("Nine lanes, each running one model; the ninth has no glyph.", "Дев’ять конвеєрів, кожен запускає одну модель; дев’ята без гліфа."), 1 * MIN),
    task("t-glyphs", "assigned", L("Every model waiting, and the settled states", "Кожна модель чекає, і завершені стани"), L("A draft of nine stages, and two lanes that settled every model.", "Чернетка з дев’яти етапів і два конвеєри, де завершилася кожна модель."), 2 * MIN),
    task("t-glyphs-live", "assigned", L("Reviewing, committing, and working again", "Рев’ю, коміт і знову в роботі"), L("A review at work, a commit landing, and a passed stage whose conversation works again.", "Рев’ю в роботі, коміт, що завершується, і пройдений етап, чия розмова знову працює."), 3 * MIN),
  ] : []),
  ...(GLYPHS_AGY ? [
    task("t-glyphs-agy-run", "assigned", L("Every Antigravity model at work", "Кожна модель Antigravity у роботі"), L("Nine lanes, each running one model.", "Дев’ять конвеєрів, кожен запускає одну модель."), 3 * MIN),
    task("t-glyphs-agy", "assigned", L("Every Antigravity model waiting, and the settled states", "Кожна модель Antigravity чекає, і завершені стани"), L("A draft of nine stages, and two lanes that settled them.", "Чернетка з дев’яти етапів і два конвеєри, що їх завершили."), 2 * MIN),
  ] : []),
  ...(LOOPS ? [
    task("t-loops-done", "assigned", L("Show a spent review budget on the lane", "Показати вичерпаний бюджет рев’ю на лінії"), "", 4 * 60 * MIN),
    task("t-loops-review", "assigned", L("Show a spent review budget on the lane, again", "Показати вичерпаний бюджет рев’ю, знову"), "", 2 * MIN),
    task("t-loops-return", "assigned", L("Resume an upload after a reload", "Продовжити вивантаження після перезавантаження"), "", 3 * MIN),
    task("t-loops-retry", "assigned", L("Migrate the ledger to the new schema", "Перенести реєстр на нову схему"), "", 6 * MIN),
    task("t-loops-rework", "assigned", L("Keep the draft when the tab closes", "Зберегти чернетку, коли вкладку закрито"), "", 1 * MIN),
    task("t-loops-long", "assigned", L("Export every old format the importer reads", "Експортувати кожен старий формат, який читає імпорт"), "", 1 * MIN),
  ] : []),
  ...(STAGE_CHAIN ? [
    task("t-chain-operator", "done", L("Keep the review fix on the card", "Залишити виправлення рев’ю на картці"), "", 50 * MIN),
    task("t-chain-through", "done", L("Critique, then review, with a fix between", "Критика, потім рев’ю, з виправленням між ними"), "", 55 * MIN),
    task("t-chain-live", "blocked", L("Build, review and merge the export", "Зібрати, переглянути і злити експорт"), "", 10 * MIN),
    task("t-chain-long", "blocked", L("Confirm every attachment arrives whole", "Підтвердити, що кожне вкладення доходить цілим"), "", 8 * MIN),
    task("t-chain-wide", "assigned", L("Keep the review fix on the card, wide", "Залишити виправлення рев’ю на картці, широка"), "", 45 * MIN),
    task("t-chain-gates", "assigned", L("Review and check the export screens", "Переглянути і перевірити екрани експорту"), "", 44 * MIN),
    task("t-chain-gates-long", "assigned", L("Critique and review the sync screens", "Критика і рев’ю екранів синхронізації"), "", 45 * MIN),
    task("t-chain-shared", "assigned", L("Review and check the import screens", "Переглянути і перевірити екрани імпорту"), "", 43 * MIN),
    task("t-chain-failed", "assigned", L("Critique the sync, then review it", "Критика синхронізації, потім рев’ю"), "", 42 * MIN),
    task("t-chain-wide-long", "assigned", L("Check every attachment on arrival", "Перевірити кожне вкладення при надходженні"), "", 41 * MIN),
  ] : []),
  ...(LABELS ? [task("t-labels", "assigned", "Build the board header lane", "Design, build and critique; the critique sent the first build back.", 2 * MIN)] : []),
  ...(REVIEW_SPENT ? [task("t-review-spent", "assigned", "Show the retry count in the banner", "The last review failed, and the fix after it was never reviewed.", 3 * MIN)] : []),
  ...(GHOSTS ? [
    task("t-ghost-backfill", "assigned", L("Migrate the invoice CSV importer to the new parser", "Перенести імпорт рахунків CSV на новий парсер"), "", 3 * 24 * 60 * MIN, [ghostOld!], {
      origin: { kind: "conversation", key: "conversation_ghost-backfill", refinement: "pending" },
      assignments: [{ path: ghostOld!.path, conversationId: ghostOld!.conversationId, panePid: null, state: "linked", error: null, at: iso(3 * 24 * 60 * MIN) }],
    } as Partial<BoardTask>),
    task("t-ghost-fixture", "assigned", "Exercise legacy spawn fixture", "", 20 * 60 * MIN, [], {
      origin: { kind: "launch", key: "launch-ghost-fixture", refinement: "pending" },
      /* A row from before launches reserved a conversation: it never minted one. */
      assignments: [{ launchId: "launch-ghost-fixture", path: null, panePid: null, state: "linked", error: null, at: iso(20 * 60 * MIN), engine: "codex" }],
    } as Partial<BoardTask>),
    task("t-ghost-young", "assigned", L("Audit the settings screen", "Аудит екрана налаштувань"), "", 3 * MIN, [ghostYoung!], {
      origin: { kind: "launch", key: "launch-ghost-young", refinement: "pending" },
      createdAt: iso(3 * MIN),
    } as Partial<BoardTask>),
    task("t-ghost-failed", "assigned", L("Rotate the webhook signing secret", "Замінити секрет підпису вебхуків"), "", 2 * MIN, [], {
      origin: { kind: "launch", key: "launch-ghost-failed", refinement: "pending" },
      createdAt: iso(2 * MIN),
      assignments: [{ launchId: "launch-ghost-failed", conversationId: ghostFailed!.conversationId, path: ghostFailed!.path, panePid: null, state: "spawning", error: null, at: iso(2 * MIN), engine: "claude" }],
    } as Partial<BoardTask>),
    task("t-ghost-elsewhere", "assigned", L("Tune the upload retries", "Налаштувати повтори завантаження"), "", 26 * 60 * MIN, [], {
      assignments: [{ path: "/elsewhere/upload-retries.jsonl", conversationId: "conversation_upload-retries", panePid: null, state: "linked", error: null, at: iso(26 * 60 * MIN) }],
    } as Partial<BoardTask>),
  ] : []),
  ...(WALL ? [
    task("t-wall", "done", L("The privacy gate admits the sanctioned relay address", "Шлюз приватності пропускає дозволену адресу ретранслятора"), L("A narrow allowlist of public addresses, masked before the known-value match.", "Вузький список дозволених публічних адрес, що маскуються перед перевіркою відомих значень."), 150 * MIN, [], {
      assignments: wallRows("wall", 24) as unknown as BoardTask["assignments"],
    } as Partial<BoardTask>),
    task("t-wall-only", "done", L("Retire the old relay catalog entries", "Прибрати старі записи каталогу ретрансляторів"), "", 200 * MIN, [], {
      assignments: wallRows("only", 12) as unknown as BoardTask["assignments"],
    } as Partial<BoardTask>),
  ] : []),
  ...(UNSTARTED ? [
    task("t-lanes-sqlite", "inbox", L("Viewer state in SQLite: the remaining slices and dropping legacy JSON", "Стан Viewer у SQLite: решта зрізів і видалення legacy JSON"), L("Tasks, the agent registry, the board and accounts moved. Left: the remaining collections, one slice per lane.", "Переїхали задачі, реєстр агентів, дошка й акаунти. Лишилось: решта колекцій, по зрізу на лейн."), 2 * 24 * 60 * MIN, [], {
      assignments: sqliteRows as unknown as BoardTask["assignments"],
    } as Partial<BoardTask>),
    task("t-lanes-flows", "inbox", L("Retire flows: one mechanism, pipelines (continued)", "Прибрати флоу: один механізм — пайплайни (продовжити)"), L("The design is ready in nine slices. Next: freeze flows, then replace their UI with pipeline attempts.", "Дизайн готовий, девʼять зрізів. Далі: заморозити флоу, потім замінити їхній UI спробами пайплайна."), 2 * 24 * 60 * MIN, [], {
      assignments: flowsRows as unknown as BoardTask["assignments"],
    } as Partial<BoardTask>),
    task("t-lanes-mixed", "inbox", L("Replay the missed webhook deliveries", "Повторити пропущені доставки вебхуків"), "", 60 * MIN, [], {
      assignments: [
        ...mixedRows,
        ...["a", "b", "c"].map((id, index) => ({ launchId: `launch-mixed-legacy-${id}`, path: null, panePid: null, state: "linked", error: null, at: iso((2 * 24 + index) * 60 * MIN), engine: "codex" })),
        { launchId: "launch-mixed-failed", conversationId: mixedFailed!.conversationId, path: mixedFailed!.path, panePid: null, state: "spawning", error: null, at: iso(60 * MIN), engine: "claude" },
      ] as unknown as BoardTask["assignments"],
    } as Partial<BoardTask>),
  ] : []),
  ...(ACCOUNT_HIDDEN ? [task("t-account-hidden", "assigned", L("Keep the filter after a reload", "Зберегти фільтр після перезавантаження"), "", 14 * MIN, [], { note: {
    text: L("Account hidden — reassign the stage.", "Акаунт схований — перепризначте етап."), author: { kind: "orchestrator" }, updatedAt: iso(14 * MIN),
  } })] : []),
  ...(REVIEW_STOPS ? [
    task("t-stop-fix", "assigned", L("Composer model pills: one width at 390", "Кнопки моделі в композері однієї ширини"), L("At 390 px the model and effort pills drift apart. The operator wants to look before the merge.", "На 390 px кнопки моделі й зусилля розʼїжджаються. Оператор хоче подивитися перед мерджем."), 12 * MIN),
    task("t-stop-park", "assigned", L("Per-feature screenshot catalog and one capture command", "Каталог скриншотів по фічах і одна команда зйомки"), "", 6 * MIN),
    task("t-stop-once", "assigned", MADE_FILES ? L("Improve search results", "Покращити результати пошуку") : L("Deploy failure notifies the seat and the phone", "Сповіщення, коли деплой падає"), "", 4 * MIN),
    task("t-stop-done", "done", L("Conversation: wider agent replies", "Ширші відповіді агентів"), "", 170 * MIN),
    task("t-stop-legacy", "assigned", L("Screenshot catalog: one capture command for every feature", "Каталог скриншотів: одна команда зйомки для кожної фічі"), "", 2 * MIN),
  ] : []),
  ...(MERGE_STATES ? [
    task("t-merge-wait", "assigned", L("Deploy failure notifies the seat and the phone", "Сповіщення, коли деплой падає"), "", 12 * MIN),
    task("t-merge-update", "assigned", L("Composer model pills: one width at 390", "Кнопки моделі в композері однієї ширини"), "", 20 * MIN),
    task("t-merge-stop", "assigned", L("Per-feature screenshot catalog and one capture command", "Каталог скриншотів по фічах і одна команда зйомки"), "", 30 * MIN),
    task("t-merge-done", AUTO_REFRESH ? "assigned" : "done", L("Conversation: wider agent replies", "Ширші відповіді агентів"), "", 70 * MIN),
    ...draftChecks.map(([key]) => task(`t-merge-${key}`, "assigned", L("Review draft checks", "Перевірити чернетку"), "", 20 * MIN)),
  ] : []),
  ...(TASK_FINISH ? [
    task("t-finish-marked", "assigned", L("Pipelines that finish their task", "Пайплайни, що завершують задачу"), "", 25 * MIN),
    task("t-finish-hold", "assigned", L("Merge when the review passes", "Мердж, коли ревʼю пройдено"), L("The setting, the runner, and its docs.", "Налаштування, мердж і документація."), 50 * MIN),
    task("t-finish-done", "done", L("Conversation: wider agent replies", "Ширші відповіді агентів"), "", 75 * MIN),
  ] : []),
  ...(LANE_QUESTION ? [task("t-lane-question", "assigned", L("Build the macOS installer", "Зібрати інсталятор для macOS"), "", 12 * MIN)] : []),
  ...(CODEX_REFUSAL_MOVE ? [task("t-codex-refusal", "assigned", L("Harden the upload token check", "Посилити перевірку токена завантаження"), "", 5 * MIN)] : []),
  ...(CLOUD_PAIR ? [task("t-cloud-pair", "assigned", PAIR_TASK, "", 5 * MIN)] : []),
  ...(STAGE_PLACE ? [task("t-stage-place", "assigned", L("Run a stage in Claude Code cloud", "Запустити етап у хмарі Claude Code"), "", 5 * MIN)] : []),
  ...(CLOUD_CHECKS ? [task("t-cloud-checks", "assigned", L("Run heavy checks in Codex Cloud", "Важкі перевірки в Codex Cloud"), "", 5 * MIN)] : []),
  ...(ARCS ? [task("t-arcs", "assigned", "Draw a fail edge as a return arc under the row", "An edge at rest, one fired once, a spent budget in flight, a lane parked on a spent budget, and two edges into one stage.", 3 * MIN)] : []),
];

/* `?scenario=stages&progress=1`: the agents' estimates on the stages board's cards. Two tasks have running
   work (a glowing track), one is a done task, one carries an estimate two days old, and the rest report none. */
if (SCENARIO === "stages" && new URLSearchParams(location.search).has("progress")) {
  const builder = { kind: "agent", role: "builder", conversationId: "conversation_progress-builder" } as const;
  const estimates: Record<string, { value: number; minutesAgo: number; by: NonNullable<BoardTask["progress"]>["by"]; color?: BoardTask["color"] }> = {
    "t-search": { value: 35, minutesAgo: 18, by: builder, color: "sky" },
    "t-upload": { value: 65, minutesAgo: 12, by: builder },
    "t-export": { value: 0, minutesAgo: 6, by: builder },
    "t-links": { value: 100, minutesAgo: 9, by: builder, color: "coral" },
    "t-limits": { value: 50, minutesAgo: 2 * 24 * 60 + 180, by: { kind: "agent", role: "architect", conversationId: null } },
    "t-compact": { value: 100, minutesAgo: 2 * 24 * 60, by: { kind: "operator" } },
  };
  for (const row of tasks) {
    const estimate = estimates[row.id];
    if (estimate) Object.assign(row, { progress: { value: estimate.value, setAt: iso(estimate.minutesAgo * MIN), by: estimate.by }, ...(estimate.color ? { color: estimate.color } : {}) });
  }
}

if (SCENARIO === "linked-waiting") {
  files.splice(0, files.length, orchestrator);
  pipelines.splice(0, pipelines.length);
  const remote = { machine: STAGE_INSTALL, runsHere: false };
  tasks.splice(0, tasks.length,
    task("peer-open", "blocked", L("Rebuild the index", "Оновити індекс"), "", 5 * MIN, [], remote),
    task("peer-request", "blocked", L("Approve the release", "Погодити випуск"), "", 9 * MIN, [], { ...remote, operatorWait: true }),
    task("local-request", "blocked", L("Schedule backups", "Час копіювання"), "", 8 * MIN, [], {
      hold: { kind: "operator", note: L("Choose a time", "Виберіть час"), by: "agent", since: iso(8 * MIN) },
    }),
  );
}

// Structured task motion, over the same real Viewer and existing fixture driver.
if (SCENARIO === "task-motion") {
  pipelines.splice(0, pipelines.length);
  tasks.splice(0, tasks.length,
    task("motion-inbox", "inbox", L("Plan the next audit", "Запланувати наступний аудит"), "", 30 * MIN),
    task("motion-working", "assigned", L("Finish the running work", "Завершити поточну роботу"), "", 5 * MIN, [exportImpl]),
    task("motion-stopped", "assigned", L("Finish the remaining work", "Завершити решту роботи"), "", 10 * MIN, [exportExplore]),
    task("motion-worker", "blocked", L("Wait for a free worker", "Дочекатися вільного агента"), "", 60 * MIN, [], { hold: { kind: "worker", note: L("After another task finishes", "Коли завершиться інша задача"), since: iso(60 * MIN), by: "agent" } }),
    task("motion-pr", "blocked", L("Wait for the release PR", "Дочекатися PR релізу"), "", 45 * MIN, [], { hold: { kind: "pr", ref: "2190", note: L("After merge", "Після злиття"), since: iso(45 * MIN), by: "agent" } }),
    task("motion-issue", "blocked", L("Wait for the issue", "Дочекатися issue"), "", 40 * MIN, [], { hold: { kind: "issue", ref: "2044", note: L("After closure", "Після закриття"), since: iso(40 * MIN), by: "agent" } }),
    task("motion-taskref", "blocked", L("Wait for the linked task", "Дочекатися повʼязаної задачі"), "", 35 * MIN, [], { hold: { kind: "task", ref: "motion-bare", note: L("After the audit review", "Після перевірки аудиту"), since: iso(35 * MIN), by: "agent" } }),
    task("motion-checklist", "blocked", L("Complete the audit causes", "Усунути причини аудиту"), "", 70 * MIN, [], { steps: [
      ...Array.from({ length: 5 }, (_, index) => ({ id: `fixed-${index + 1}`, text: L(`Fixed cause ${index + 1}`, `Усунена причина ${index + 1}`), state: "done" as const })),
      ...Array.from({ length: 3 }, (_, index) => ({ id: `open-${index + 1}`, text: L(`Remaining cause ${index + 1}`, `Невирішена причина ${index + 1}`), state: "open" as const, ...(index === 0 ? { ref: "p-motion-checklist" } : {}), hold: { kind: "worker" as const, note: L("After another task finishes", "Коли завершиться інша задача"), since: iso(70 * MIN), by: "agent" as const } })),
    ] }),
    task("motion-operator", "blocked", L("Choose the next release", "Обрати наступний реліз"), "", 20 * MIN, [], { steps: [{ id: "choose-release", text: L("Choose release", "Оберіть реліз"), state: "open", ref: "p-motion-operator", hold: { kind: "operator", note: L("Choose a release to publish", "Оберіть реліз для публікації"), since: iso(20 * MIN), by: "agent" } }] }),
    task("motion-long", "blocked", L("Migrate the legacy billing integration safely", "Безпечно перенести інтеграцію старих платежів"), "", 25 * MIN, [], { hold: { kind: "external", note: L("Waiting for the external audit team to finish its review of the migration plan and confirm that every legacy billing record has been reconciled before the cutover can proceed without risking customer invoices or payment history", "Очікуємо, поки зовнішня аудиторська команда завершить перевірку плану міграції та підтвердить звірку всіх старих платіжних записів, перш ніж продовжити перенесення без ризику для рахунків клієнтів та історії платежів").slice(0, 200), since: iso(25 * MIN), by: "agent" } }),
    task("motion-bare", "blocked", L("Review older work", "Переглянути давнішу роботу"), "", 120 * MIN),
    task("motion-due", "blocked", L("Run the postponed check", "Виконати відкладену перевірку"), "", 120 * MIN, [], { hold: { kind: "postponed", note: L("After green checks", "Після успішних перевірок"), since: iso(120 * MIN), until: iso(60 * MIN), by: "operator" } }),
    task("motion-done", "done", L("Completed review", "Завершене ревʼю"), "", 10 * MIN, [], { doneAt: iso(10 * MIN) }),
    task("motion-hidden", "blocked", L("Hidden older work", "Прихована давніша робота"), "", 120 * MIN, [], { groupHidden: { at: iso(60 * MIN), by: "operator", admitted: [] } }),
  );
  pipelines.push(pipeline("p-motion-checklist", L("Run one checklist cause", "Виконати одну причину аудиту"), "motion-checklist", "running",
    [stage("implement", "builder", null)],
    [{ stageId: "implement", attempts: [attempt(1, "running", null)] }],
    { stageId: "implement", state: "running", input: null, activatedBy: null }));
  pipelines.push(pipeline("p-motion-operator", L("Wait for release choice", "Дочекатися вибору релізу"), "motion-operator", "paused",
    [stage("implement", "builder", null)],
    [{ stageId: "implement", attempts: [attempt(1, "passed", null)] }],
    { stageId: "implement", state: "committing", input: null, activatedBy: null },
    { pausedAt: iso(10 * MIN), pausedState: "running" }));
}

/* Queued holds side by side: a worker slot wait with and without a note, and
   a resource hold with its note and without one. */
if (SCENARIO === "hold-kinds") {
  pipelines.splice(0, pipelines.length);
  tasks.splice(0, tasks.length,
    task("hold-slot", "blocked", L("Start the review lane", "Запустити лінію ревʼю"), "", 30 * MIN, [], { hold: { kind: "worker", note: "", since: iso(30 * MIN), by: "agent" } }),
    task("hold-slot-note", "blocked", L("Start the docs lane", "Запустити лінію документації"), "", 20 * MIN, [], { hold: { kind: "worker", note: L("Three of three workers busy", "Зайняті всі три агенти"), since: iso(20 * MIN), by: "agent" } }),
    task("hold-resource-note", "blocked", L("Run the full build", "Запустити повну збірку"), "", 15 * MIN, [], { hold: { kind: "resource", note: L("4 GB of memory available, 8 GB needed", "Доступно 4 ГБ памʼяті, потрібно 8 ГБ"), since: iso(15 * MIN), by: "agent" } }),
    task("hold-resource", "blocked", L("Older resource hold", "Давніша причина про ресурси"), "", 60 * MIN, [], { hold: { kind: "resource", note: "", since: iso(60 * MIN), by: "agent" } }),
    task("hold-editor-entry", "assigned", L("Set the release access", "Налаштувати доступ до випуску"), "", 5 * MIN),
  );
}

/* Calm task cards: the nine cards of docs/design/calm-task-cards-build.md §10. */
if (CALM) {
  const seat = orchestrator.conversationId!;
  /* The route `/api/files` stamps for the movement the lane stands on. */
  const routed = (lane: Pipeline, owner: AttentionRouteMark["owner"], extra: Partial<AttentionRouteMark> = {}): Pipeline => {
    lane.attentionRoute = { key: laneRouteKey(lane, laneNeedKind(lane)!), owner, seat, ...extra };
    return lane;
  };
  const readOnly = { ...role("reviewer", "codex"), access: "read-only" };
  const pass = { status: "pass", findings: [] };
  const conv = (id: string, title: string, ago: number, over: Record<string, unknown> = {}) => add(conversation(id, title, { mtime: now - ago, ...over }));
  const span = (from: number, to: number | null) => ({ startedAt: iso(from), completedAt: to === null ? null : iso(to) });
  const merge = (state: string, prNumber: number, over: Record<string, unknown> = {}) => ({
    state, by: null, repository: "acme/atlas", prNumber, policyChangedAt: iso(24 * 60 * MIN), reviewedHead: "0", chain: ["0"], updates: [], seenChecks: [], head: null,
    headSeenAt: null, lastChecks: null, readAt: iso(MIN), nextReadAt: null, requestedAt: iso(120 * MIN), mergedHead: null, mergeCommit: null, method: null, mergedAt: null,
    attempts: 0, reason: null, blockedAt: null, updatedAt: iso(MIN), ...over,
  });
  const reviewed = (key: string, from: number) => [
    { stageId: "build", attempts: [attempt(1, "passed", conv(`calm-${key}-build`, "Build pass 1", from - 20 * MIN), { ...span(from, from - 20 * MIN), verdict: pass })] },
    { stageId: "review", attempts: [attempt(1, "passed", conv(`calm-${key}-review`, "Review pass 1", from - 40 * MIN, { engine: "codex", model: "gpt-5.6" }), { ...span(from - 22 * MIN, from - 40 * MIN), effectiveRole: readOnly, verdict: pass, activatedBy: { stageId: "build", attempt: 1, edge: "pass" } })] },
  ];
  const twoStages = () => [stage("build", "builder", "review"), stage("review", "reviewer", null, { kind: "run", onFail: { to: "build", maxRounds: 3 }, effectiveRole: readOnly })];
  const commitError = "committing the passed stage: fatal: Unable to create '.git/index.lock': File exists.";
  const capacity = "no allowed codex account has capacity for project atlas (allowed codex accounts: one, two); resetsAt=unknown";
  const cut = "interrupted by a Delegatus restart";
  const asker = conv("calm-ask", L("Which banner copy ships?", "Який текст банера йде в реліз?"), 9 * MIN, {
    pendingQuestion: {
      kind: "question", toolUseId: "toolu-calm-ask", transcriptPath: "/repo/calm-ask.jsonl", pid: 1, askedAt: iso(9 * MIN),
      questions: [{ question: L("Which banner copy ships?", "Який текст банера йде в реліз?"), header: L("Banner copy", "Текст банера"), multiSelect: false, options: [{ label: L("Short", "Короткий") }, { label: L("Long", "Довгий") }] }],
    },
  });
  pipelines.splice(0, pipelines.length,
    /* C1: the passed stage's commit failed; the seat has it. */
    routed(pipeline("p-calm-commit", L("Retry banner names the attempt that failed", "Банер повтору називає спробу, що не вдалася"), "t-calm-commit", "needs_decision", twoStages(), [
      { stageId: "build", attempts: [attempt(1, "failed", conv("calm-commit-build", "Build pass 1", 48 * MIN), { ...span(70 * MIN, 48 * MIN), error: commitError })] },
    ], { stageId: "build", state: "needs_decision", input: null, activatedBy: null }, { stateDetail: commitError, createdAt: iso(75 * MIN) }), "seat"),
    /* C2: the merge stopped on a conflict, the seat has it, and a refresh lane runs beside it. */
    routed(pipeline("p-calm-merge", L("Search index swap without an empty window", "Заміна пошукового індексу без порожнього вікна"), "t-calm-merge", "completed", twoStages(), reviewed("merge", 150 * MIN), null, {
      closedAt: iso(110 * MIN), stateDetail: "completed", merge: merge("blocked", 2302, { reason: "conflict with the base branch", blockedAt: iso(25 * MIN), requestedAt: iso(110 * MIN) }), createdAt: iso(160 * MIN),
    }), "seat"),
    pipeline("p-calm-refresh", L("Refresh PR #2302 from main", "Оновити PR #2302 з main"), "t-calm-merge", "running", [stage("refresh", "builder", null)], [
      { stageId: "refresh", attempts: [attempt(1, "running", conv("calm-refresh", "Merging current main", 30, working()), span(6 * MIN, null))] },
    ], { stageId: "refresh", state: "running", input: null, activatedBy: null }, { createdAt: iso(7 * MIN) }),
    /* C3: the seat asked the operator in a decision form. */
    routed(pipeline("p-calm-form", L("Retry banner: keep it or drop it", "Банер повтору: лишити чи прибрати"), "t-calm-form", "needs_decision", [stage("design", "architect", null)], [
      { stageId: "design", attempts: [attempt(1, "needs_decision", conv("calm-form-design", "Two ways for the banner", 22 * MIN), { ...span(40 * MIN, 22 * MIN), report: { seq: 1, at: iso(22 * MIN), actor: { kind: "agent", role: "architect", conversationId: "conversation_calm-form-design" }, verdict: { status: "needs_decision", findings: [] }, summary: L("Keep the retry banner or drop it?", "Лишити банер повтору чи прибрати?"), provenance: {} } })] },
    ], { stageId: "design", state: "needs_decision", input: null, activatedBy: null }, { createdAt: iso(45 * MIN) }), "form", { form: { taskId: "t-calm-form", reviewId: "r-calm-form" } }),
    /* C5: a stage at work. */
    pipeline("p-calm-run", L("Upload resumes after a reload", "Завантаження продовжується після перезавантаження"), "t-calm-run", "running", twoStages(), [
      { stageId: "build", attempts: [attempt(1, "running", conv("calm-run-build", "Wiring the resume token", 30, working()), span(12 * MIN, null))] },
    ], { stageId: "build", state: "running", input: null, activatedBy: null }, { createdAt: iso(13 * MIN) }),
    /* C6: a provider wait the engine retries by itself. */
    routed(pipeline("p-calm-wait", L("Weekly digest email", "Щотижневий лист-дайджест"), "t-calm-wait", "needs_decision", twoStages(), [
      { stageId: "build", attempts: [attempt(1, "needs_decision", conv("calm-wait-build", "Usage limit reached", 15 * MIN), { ...span(30 * MIN, 15 * MIN), providerWait: { stageRetry: { controlGeneration: null, detail: "usage limit" }, resumeAt: iso(-40 * MIN) } })] },
    ], { stageId: "build", state: "needs_decision", input: null, activatedBy: null }, { createdAt: iso(32 * MIN) }), "system"),
    /* C7: done, merged by Delegatus. */
    pipeline("p-calm-done", L("Wider agent replies in the conversation", "Ширші відповіді агентів у розмові"), "t-calm-done", "completed", twoStages(), reviewed("done", 200 * MIN), null, {
      closedAt: iso(140 * MIN), stateDetail: "completed", merge: merge("merged", 2307, { by: "auto-merge", mergedAt: iso(50 * MIN), requestedAt: iso(140 * MIN) }), createdAt: iso(210 * MIN),
    }),
    /* C8: the first lane stopped early on capacity; the second lane's work pushes that stop under the fold. */
    routed(pipeline("p-calm-long-a", L("Capture command: first pass", "Команда зйомки: перший підхід"), "t-calm-long", "needs_decision", twoStages(), [
      { stageId: "build", attempts: [attempt(1, "failed", null, { ...span(300 * MIN, 290 * MIN), error: capacity })] },
    ], { stageId: "build", state: "needs_decision", input: null, activatedBy: null }, { stateDetail: capacity, createdAt: iso(310 * MIN) }), "seat"),
    pipeline("p-calm-long-b", L("Capture command: per-feature catalog", "Команда зйомки: каталог по фічах"), "t-calm-long", "running", twoStages(), [
      { stageId: "build", attempts: [
        attempt(1, "failed", conv("calm-long-build-1", "Build pass 1", 275 * MIN), { ...span(280 * MIN, 275 * MIN), error: cut }),
        attempt(2, "failed", conv("calm-long-build-2", "Build pass 2", 268 * MIN), { ...span(270 * MIN, 268 * MIN), error: cut }),
        attempt(3, "failed", conv("calm-long-build-3", "Build pass 3", 258 * MIN), { ...span(260 * MIN, 258 * MIN), error: cut }),
        attempt(4, "passed", conv("calm-long-build-4", "Build pass 4", 220 * MIN), { ...span(250 * MIN, 220 * MIN), verdict: pass }),
        attempt(5, "passed", conv("calm-long-build-5", "Build pass 5", 170 * MIN), { ...span(195 * MIN, 170 * MIN), verdict: pass, activatedBy: { stageId: "review", attempt: 1, edge: "fail" } }),
        attempt(6, "passed", conv("calm-long-build-6", "Build pass 6", 120 * MIN), { ...span(145 * MIN, 120 * MIN), verdict: pass, activatedBy: { stageId: "review", attempt: 2, edge: "fail" } }),
      ] },
      { stageId: "review", attempts: [
        attempt(1, "failed", conv("calm-long-review-1", "Review pass 1", 200 * MIN, { engine: "codex", model: "gpt-5.6" }), { ...span(215 * MIN, 200 * MIN), effectiveRole: readOnly, verdict: { status: "fail", findings: ["P1 — the catalog misses the phone frames", "P2 — the command ignores the stage address"] } }),
        attempt(2, "failed", conv("calm-long-review-2", "Review pass 2", 150 * MIN, { engine: "codex", model: "gpt-5.6" }), { ...span(165 * MIN, 150 * MIN), effectiveRole: readOnly, verdict: { status: "fail", findings: ["P2 — the command ignores the stage address"] } }),
        attempt(3, "running", conv("calm-long-review-3", "Review pass 3", 30, { ...working(), engine: "codex", model: "gpt-5.6" }), { ...span(30 * MIN, null), effectiveRole: readOnly }),
      ] },
    ], { stageId: "review", state: "reviewing", input: null, activatedBy: null }, { createdAt: iso(285 * MIN), pausedAt: iso(240 * MIN), resumedAt: iso(235 * MIN) }),
    /* C9: the PR was closed and the seat cleared the stopped merge. */
    pipeline("p-calm-cleared", L("Old export presets cleanup", "Прибирання старих пресетів експорту"), "t-calm-cleared", "completed", twoStages(), reviewed("cleared", 240 * MIN), null, {
      closedAt: iso(180 * MIN), stateDetail: "completed", createdAt: iso(250 * MIN),
      merge: merge("blocked", 2309, { reason: "the PR was closed", blockedAt: iso(90 * MIN), requestedAt: iso(180 * MIN) }),
      dismissedAt: iso(60 * MIN), dismissedBy: { kind: "manager", conversationId: seat, role: "orchestrator" },
    }),
  );
  tasks.splice(0, tasks.length,
    task("t-calm-commit", "assigned", L("Retry banner names the attempt that failed", "Банер повтору називає спробу, що не вдалася"), "", 48 * MIN, [], {
      createdAt: iso(80 * MIN), dueAt: iso(-26 * 60 * MIN), dueTz: "Europe/Kyiv",
      /* The old Tasks panel's two facts: a deadline ahead and two images. */
      attachments: ["one", "two"].map((name) => ({ id: `image-${name}`, sha256: `image-${name}`, ext: "png", mime: "image/png", bytes: 48_000, createdAt: iso(80 * MIN) })),
    } as Partial<BoardTask>),
    task("t-calm-merge", "assigned", L("Search index swap without an empty window", "Заміна пошукового індексу без порожнього вікна"), "", 25 * MIN, [], { createdAt: iso(165 * MIN) }),
    task("t-calm-form", "assigned", L("Retry banner: keep it or drop it", "Банер повтору: лишити чи прибрати"), "", 22 * MIN, [], { createdAt: iso(50 * MIN) }),
    task("t-calm-ask", "assigned", L("Banner copy for the export screen", "Текст банера на екрані експорту"), "", 9 * MIN, [asker]),
    task("t-calm-run", "assigned", L("Upload resumes after a reload", "Завантаження продовжується після перезавантаження"), "", 12 * MIN, [], { createdAt: iso(14 * MIN) }),
    task("t-calm-wait", "assigned", L("Weekly digest email", "Щотижневий лист-дайджест"), "", 15 * MIN, [], { createdAt: iso(35 * MIN) }),
    task("t-calm-done", "done", L("Wider agent replies in the conversation", "Ширші відповіді агентів у розмові"), "", 50 * MIN, [], { createdAt: iso(215 * MIN) }),
    task("t-calm-long", "assigned", L("Screenshot catalog: one capture command", "Каталог скриншотів: одна команда зйомки"), "", 30 * MIN, [], { createdAt: iso(320 * MIN) }),
    task("t-calm-cleared", "assigned", L("Old export presets cleanup", "Прибирання старих пресетів експорту"), "", 60 * MIN, [], { createdAt: iso(255 * MIN), dueAt: iso(3 * 60 * MIN), dueTz: "Europe/Kyiv" } as Partial<BoardTask>),
    /* Not started: a closed card keeps its priority mark, which is how the Inbox reads. */
    task("t-calm-inbox", "inbox", L("Audit the export retry limits", "Перевірити ліміти повторів експорту"), "", 5 * MIN, [], { priority: "high" } as Partial<BoardTask>),
  );
}

/* `&empty=<status>` empties one column: its tasks move to Done, so the
   column's strip can be read beside the others (an empty column folds). */
const EMPTY_COLUMN = new URLSearchParams(location.search).get("empty");
/* Completion expiry: one corpus used on desktop and phone, with an old
   staffed row, a recent done row and a legacy row. */
if (SCENARIO === "done-expiry") {
  tasks.splice(0, tasks.length,
    withTaskCompletion(task("t-expired", "done", "Retained completion history", "", 4 * 24 * 60 * MIN, [searchImpl1])),
    withTaskCompletion(task("t-recent", "done", "Recent completion", "", 60 * MIN)),
    task("t-legacy", "done", "Legacy completion history", "", 5 * 24 * 60 * MIN, [searchImpl2]),
    task("t-reopen", "assigned", "Reopened completion", "", 60 * MIN),
  );
}
if (EMPTY_COLUMN) for (const entry of tasks) if (entry.status === EMPTY_COLUMN) entry.status = "done";

if (FLAT) {
  const retitle: Record<string, [string, string, string, string]> = {
    "t-review-spent": ["GitHub Copilot as a third engine the Viewer can launch", "The last review failed, and the fix after it was never reviewed.", "GitHub Copilot як третій рушій, який Viewer уміє запускати", "Останнє рев’ю не пройшло, а виправлення після нього ніхто не перевірив."],
    "t-many": ["Kanban: say what each pipeline of a task does, and fold the finished ones behind their count", "Seven pipelines on one card: four running, three finished.", "Канбан: казати, що робить кожен конвеєр задачі, і згортати завершені за лічильником", "Сім конвеєрів на одній картці: чотири працюють, три завершені."],
    "t-search": ["Restore search results after the index rebuild", "Results vanish for ten minutes after a rebuild. Keep the old index live until the new one answers.", "Повернути результати пошуку після перебудови індексу", "Результати зникають на десять хвилин після перебудови. Тримати старий індекс, доки новий не відповість."],
    "t-upload": ["Redesign attachment upload for large files", "Resumable uploads for files over 100 MB: chunked API, a progress UI that survives a reload, and docs.", "Переробити завантаження великих вкладень", "Відновлюване завантаження файлів понад 100 МБ: API частинами, прогрес, що переживає перезавантаження, і документація."],
    "t-export": ["Simplify the export settings sheet", "Fold the eleven toggles into three sensible presets and one advanced disclosure.", "Спростити аркуш налаштувань експорту", "Згорнути одинадцять перемикачів у три розумні пресети й один розширений розділ."],
    "t-links": ["Repair old links in the release notes", "", "Полагодити старі посилання в нотатках до випуску", ""],
    "t-disk": ["Disk space: find what Docker, worktrees and temp storage hold", "", "Місце на диску: знайти, що тримають Docker, worktree і тимчасові файли", ""],
    "t-rounds": ["Rework the retry banner until review passes", "", "Переробляти банер повтору, доки рев’ю не пройде", ""],
  };
  for (let index = 0; index < tasks.length; index += 1) {
    const entry = retitle[tasks[index]!.id];
    if (!entry) continue;
    const [title, description] = UK ? [entry[2], entry[3]] : [entry[0], entry[1]];
    tasks[index] = { ...tasks[index]!, text: description ? `${title}\n${description}` : title } as BoardTask;
  }
  const rename: Record<string, [string, string]> = {
    "p-review-spent": ["Launch Copilot sessions from the composer", "Запускати сесії Copilot із композера"],
    "p-many-pills": ["Name every pipeline row on a task card", "Назвати кожен рядок конвеєра на картці задачі"],
    "p-many-drawers": ["Remove the legacy drawers under the board columns", "Прибрати старі шухляди під колонками дошки"],
    "p-search": ["Restore search results after the index rebuild", "Повернути результати пошуку після перебудови індексу"],
    "p-upload": ["Redesign attachment upload for large files", "Переробити завантаження великих вкладень"],
    "p-links": ["Repair old links in the release notes", "Полагодити старі посилання в нотатках до випуску"],
    "p-rounds": ["Rework the retry banner until review passes", "Переробляти банер повтору, доки рев’ю не пройде"],
  };
  for (const lane of pipelines) {
    const names = rename[lane.id];
    if (names) (lane as { task: string }).task = UK ? names[1] : names[0];
  }
}
// Stopped launch receipts on a completed task, including a still-retryable parked lane.
if (SCENARIO === "stopped-launches") {
  const launches = ["closed", "needs_decision"].map((state) => {
    const launchId = `launch-${state}`;
    const file = conversation(`stopped-${state}`, `Stopped ${state} launch`, {
      path: `spawn:${launchId}`, size: 0, mtime: now, activityReason: "structured_spawn_failed",
      spawn: { launchId, clientAttemptId: null, accountId: null, state: "failed",
        initialMessage: "failed", retrySafe: true, error: "stage launch never started: runtime host recovery exhausted after 2 checks" },
      durableLineage: { kind: "spawn", role: "builder", parentConversationId: null, reviewsConversationId: null,
        memberships: [{ kind: "pipeline", containerId: `p-${state}`, role: "builder", slot: "build",
          stageId: "build", stageOrder: 0, round: null, parentConversationId: null }] },
    });
    return { file, pipeline: pipeline(`p-${state}`, `Stopped ${state} launch`, "t-stopped", state,
      [stage("build", "builder", null)],
      [{ stageId: "build", attempts: [attempt(1, "failed", file, { agentPath: null, launchId, completedAt: iso(0) })] }],
      { stageId: "build", state: "needs_decision", input: null, activatedBy: null }) };
  });
  files.splice(0, files.length, ...launches.map((entry) => entry.file));
  pipelines.splice(0, pipelines.length, ...launches.map((entry) => entry.pipeline));
  tasks.splice(0, tasks.length, task("t-stopped", "done", "Recover stopped launches", "", 0, files));
}
/* Board order: an Assigned column as the operator reported it on 2026-09-24.
   `t-order-tint`'s build stage is running and its conversation is live on the
   host's turn evidence, with neither a turn boundary nor an agent-work stamp
   on its row yet, which is how the live row read. Beside it, a direct worker
   and a research lane at work, a card whose agent finished minutes ago, one
   that finished yesterday, and a task nobody has worked on that was edited a
   minute ago. */
if (BOARD_ORDER) {
  const agent = (id: string, title: string, over: Record<string, unknown>) => conversation(id, title, over);
  const live = (turnAgo: number | null, workAgo: number | null, over: Record<string, unknown> = {}) => ({
    ...working({ mtime: now - (workAgo ?? 114) }),
    activityReason: "turn_evidence_working",
    lastTurn: turnAgo === null ? undefined : { startedAt: (now - turnAgo) * 1_000, endedAt: null },
    ...(workAgo === null ? {} : { lastAgentWorkAt: (now - workAgo) * 1_000 }),
    ...over,
  });
  const ended = (workAgo: number) => ({
    activity: workAgo < 15 * MIN ? "recent" : "idle", mtime: now - workAgo, lastAgentWorkAt: (now - workAgo) * 1_000,
    authoritativeTurn: { state: "terminal", source: "lifecycle", terminalAt: iso(workAgo) },
    lastTurn: { startedAt: (now - workAgo - 20 * MIN) * 1_000, endedAt: (now - workAgo) * 1_000 },
  });
  const tint = agent("order-tint-build", L("Builder: one icon and colour rule for every new task", "Білдер: одне правило іконки й кольору для кожної нової задачі"),
    live(null, null, { authoritativeTurn: { state: "unknown", source: "empty", terminalAt: null }, lastTurn: undefined }));
  const maint = agent("order-maint", L("Keeping the board's tasks current", "Тримаю задачі дошки актуальними"), live(7 * MIN, 119, { plan: { current: L("Closing tasks whose PRs merged", "Закриваю задачі зі злитими PR") } }));
  const research = agent("order-research", L("Architect: interface improvements from the design skills", "Архітектор: покращення інтерфейсу за дизайн-скілами"), live(35 * MIN, 189));
  const review = agent("order-review", L("Image viewer: arrows and click-outside close", "Перегляд зображень: стрілки й закриття кліком поза ним"), ended(408));
  const yesterday = agent("order-yesterday", L("Rate-limit banner copy", "Текст банера про ліміт"), ended(26 * 60 * MIN));
  const lane = (id: string, stageId: string, file: FileEntry, startedAgo: number) => pipeline(id, `Lane ${id}`, id.replace(/^p-/, "t-"), "running",
    [stage(stageId, "builder", "review"), stage("review", "builder", null)],
    [{ stageId, attempts: [attempt(1, "running", file, { startedAt: iso(startedAgo) })] }],
    { stageId, state: "running", input: null, activatedBy: null });
  files.splice(0, files.length, orchestrator, tint, maint, research, review, yesterday);
  pipelines.splice(0, pipelines.length, lane("p-order-tint", "build", tint, 2 * MIN), lane("p-order-research", "research", research, 35 * MIN));
  tasks.splice(0, tasks.length,
    task("t-order-tint", "assigned", L("Every new task gets an icon and a colour by one rule", "Кожна нова задача отримує іконку й колір за одним правилом"), "", 2 * MIN),
    task("t-order-maint", "assigned", L("Board upkeep: an agent that keeps tasks current", "Обслуговування дошки: агент, який тримає задачі актуальними"), "", 7 * MIN, [maint]),
    task("t-order-research", "assigned", L("Research: improving the interface with the design skills", "Дослідження: як покращити інтерфейс за дизайн-скілами"), "", 35 * MIN),
    task("t-order-review", "assigned", L("Agent image viewer: arrows and click-outside close", "Перегляд зображень агента: стрілки й закриття кліком поза ним"), "", 30 * MIN, [review]),
    task("t-order-yesterday", "assigned", L("Rate-limit banner copy", "Текст банера про ліміт"), "", 26 * 60 * MIN, [yesterday]),
    task("t-order-notes", "assigned", L("Write the upgrade notes", "Написати нотатки до оновлення"), L("Nobody has worked on it yet.", "Над нею ще ніхто не працював."), 1 * MIN),
  );
}
if (RECENT_FIRST) {
  const DAY = 24 * 60 * MIN;
  const agent = (id: string, title: string, over: Record<string, unknown>) => add(conversation(id, title, over));
  files.splice(0, files.length, orchestrator);
  pipelines.splice(0, pipelines.length);
  tasks.splice(0, tasks.length);
  const lane = (id: string, taskId: string, state: string, passed: string, moved: { startedAgo: number; completedAgo: number | null }, file: FileEntry | null = null, over: Record<string, unknown> = {}) => {
    pipelines.push(pipeline(id, `Lane ${id}`, taskId, state, [stage("build", "builder", "review"), stage("review", "builder", null)],
      [{ stageId: "build", attempts: [attempt(1, passed, file, {
        startedAt: iso(moved.startedAgo), completedAt: moved.completedAgo === null ? null : iso(moved.completedAgo),
        ...(file ? {} : { conversationId: `conversation_${id}_elsewhere` }),
      })] }],
      state === "completed" ? null : { stageId: "build", state: state === "needs_decision" ? "needs_decision" : "running", input: null, activatedBy: null },
      over));
  };
  const running = agent("rf-running", L("Builder: the stage running now", "Білдер: етап, що йде зараз"), working({ lastAgentWorkAt: (now - 40) * 1_000 }));
  lane("p-rf-running", "t-rf-running", "running", "running", { startedAgo: 2 * MIN, completedAgo: null }, running);
  lane("p-rf-finished", "t-rf-finished", "completed", "passed", { startedAgo: 25 * MIN, completedAgo: 5 * MIN });
  lane("p-rf-decision", "t-rf-decision", "needs_decision", "failed", { startedAgo: 2 * DAY + 20 * MIN, completedAgo: 2 * DAY });
  lane("p-rf-paused", "t-rf-paused", "paused", "passed", { startedAgo: 3 * DAY + 20 * MIN, completedAgo: 3 * DAY }, null, { pausedState: "running", pausedAt: iso(3 * DAY) });
  const old = agent("rf-old", L("Builder: the transcript from six days ago", "Білдер: транскрипт шестиденної давності"), { mtime: now - 6 * DAY, lastAgentWorkAt: (now - 6 * DAY) * 1_000 });
  const inboxWorking = agent("rf-inbox-working", L("Builder: a low-priority task being worked", "Білдер: задача з низьким пріоритетом у роботі"), working({ lastAgentWorkAt: (now - 30) * 1_000 }));
  lane("p-rf-yesterday", "t-rf-yesterday", "completed", "passed", { startedAgo: DAY + 20 * MIN, completedAgo: DAY });
  lane("p-rf-hidden-recent", "t-rf-hidden-recent", "completed", "passed", { startedAgo: 2 * DAY + 20 * MIN, completedAgo: 2 * DAY });
  const doneFresh = agent("rf-done-fresh", L("Builder: finished ten minutes ago", "Білдер: завершив десять хвилин тому"), { mtime: now - 10 * MIN, lastAgentWorkAt: (now - 10 * MIN) * 1_000 });
  lane("p-rf-done-blocked", "t-rf-done-blocked", "needs_decision", "failed", { startedAgo: DAY + 20 * MIN, completedAgo: DAY });
  tasks.push(
    /* Assigned. Edit times run against the work times on purpose: the order is the work's. */
    task("t-rf-notes", "assigned", L("Write the upgrade notes", "Написати нотатки до оновлення"), L("Nobody has worked on it yet.", "Над нею ще ніхто не працював."), 1 * MIN),
    task("t-rf-old", "assigned", L("Rate-limit banner copy", "Текст банера про ліміт"), "", 6 * DAY, [old]),
    task("t-rf-paused", "assigned", L("Index rebuild: paused lane", "Перебудова індексу: лінію призупинено"), "", 12 * MIN),
    task("t-rf-decision", "assigned", L("Choose the migration window", "Обрати вікно міграції"), "", 3 * MIN),
    task("t-rf-finished", "assigned", L("Image viewer: arrows and click-outside close", "Перегляд зображень: стрілки й закриття кліком поза ним"), "", 4 * DAY),
    task("t-rf-running", "assigned", L("Every new task gets an icon and a colour by one rule", "Кожна нова задача отримує іконку й колір за одним правилом"), "", 5 * DAY, [running]),
    /* Inbox. */
    task("t-rf-low", "inbox", L("Try a compact density for the Done column", "Спробувати щільніший вигляд колонки «Готово»"), "", 2 * MIN, [], { priority: "low" }),
    task("t-rf-normal", "inbox", L("Export a board as Markdown", "Експорт дошки в Markdown"), "", 5 * MIN),
    task("t-rf-high", "inbox", L("A failed deploy tells the seat and the phone", "Невдалий деплой повідомляє сесію та телефон"), "", 5 * DAY, [], { priority: "high" }),
    task("t-rf-hidden-recent", "inbox", L("Message queue during a Claude turn", "Черга повідомлень під час ходу Claude"), "", 9 * DAY, [], { board: "hidden" }),
    task("t-rf-yesterday", "inbox", L("Document the merge setting", "Задокументувати налаштування мерджу"), "", 9 * DAY),
    task("t-rf-inbox-working", "inbox", L("Remove the unused tmux helpers", "Прибрати невживані помічники tmux"), "", 6 * DAY, [inboxWorking], { priority: "low" }),
    /* The hidden tray: never worked, an explicit choice, and a hidden group. */
    task("t-rf-never", "inbox", L("Imported note nobody worked on", "Імпортована нотатка, над якою ніхто не працював"), "", 8 * DAY, [], { board: "hidden" }),
    task("t-rf-chosen", "inbox", L("Duplicate of a finished task", "Дубль завершеної задачі"), "", 8 * DAY, [], { board: "hidden", boardChoice: true }),
    task("t-rf-grouped", "inbox", L("Task the operator hid", "Задача, яку оператор сховав"), "", 8 * DAY, [], { board: "hidden", groupHidden: { at: iso(7 * DAY), by: "operator", admitted: [] } }),
    /* Done. */
    task("t-rf-done-blocked", "done", L("Release notes: merge blocked yesterday", "Нотатки до релізу: мердж заблоковано вчора"), "", 1 * DAY, [], { doneAt: iso(DAY) }),
    task("t-rf-done-fresh", "done", L("Finished ten minutes ago", "Завершено десять хвилин тому"), "", 10 * MIN, [doneFresh], { doneAt: iso(10 * MIN) }),
  );
}
if (TICK_CARDS) {
  /* Each card is present when the driver sends its text. An automatic
     rotation's card (#2577) carries its text and its folded details. */
  type Card = { text: string; details: string };
  const texts = JSON.parse(decodeURIComponent(escape(atob(new URLSearchParams(location.search).get("texts") ?? "e30=")))) as { notice?: string; failed?: string; live?: string; rotFailed?: Card; rotDone?: Card };
  files.splice(0, files.length, orchestrator);
  pipelines.splice(0, pipelines.length);
  tasks.splice(0, tasks.length,
    ...(texts.notice === undefined ? [] : [task("t-tick-notice", "inbox", texts.notice, "", 14 * MIN, [], { color: "amber", icon: "timer" })]),
    ...(texts.rotFailed ? [task("t-rot-failed", "inbox", "", "", 9 * MIN, [], texts.rotFailed)] : []),
    task("t-tick-cleanup", "inbox", L("Remove the unused tmux helpers", "Прибрати невживані помічники tmux"), "", 3 * 60 * MIN, [], { color: "slate", icon: "wrench" }),
    ...(texts.live === undefined ? [] : [task("t-tick-live", "assigned", texts.live, "", 6 * MIN, [], { color: "slate", icon: "brush-cleaning" })]),
    task("t-tick-search", "assigned", L("Restore search results after the index rebuild", "Повернути результати пошуку після перебудови індексу"), "", 25 * MIN),
    ...(texts.failed === undefined ? [] : [task("t-tick-failed", "blocked", texts.failed, "", 40 * MIN, [], { color: "slate", icon: "brush-cleaning" })]),
    ...(texts.rotDone ? [task("t-rot-done", "done", "", "", 70 * MIN, [], texts.rotDone)] : []),
  );
}
if (PRIORITY) {
  const helper = conversation("priority-helper", L("Implementer: remove the unused tmux helpers", "Імплементер: прибрати невживані помічники tmux"), working({ plan: { current: L("Deleting the pane scraper", "Видаляю зчитувач панелей") } }));
  const banner = conversation("priority-banner", L("Builder: the limit banner copy", "Білдер: текст банера про ліміт"), working({ plan: { current: L("Wording the reset time", "Формулюю час скидання") } }));
  files.splice(0, files.length, orchestrator, helper, banner);
  pipelines.splice(0, pipelines.length);
  tasks.splice(0, tasks.length,
    /* Inbox, in the order tasks arrived: the column sorts them. */
    task("t-prio-cleanup", "inbox", L("Remove the unused tmux helpers", "Прибрати невживані помічники tmux"), L("Nothing calls them since the structured transport.", "Їх ніхто не викликає відтоді, як є структурований транспорт."), 3 * MIN, [helper], { priority: "low", color: "slate", icon: "wrench" }),
    task("t-prio-notes", "inbox", L("Write the upgrade notes for 1.5", "Написати нотатки до оновлення 1.5"), "", 12 * MIN, [], { color: "pink", icon: "file-text" }),
    task("t-prio-deploy", "inbox", L("A failed deploy tells the seat and the phone", "Невдалий деплой повідомляє сесію та телефон"), L("Today it fails silently until someone opens the board.", "Зараз він падає тихо, поки хтось не відкриє дошку."), 40 * MIN, [], { priority: "high", color: "coral", icon: "siren" }),
    task("t-prio-export", "inbox", L("Export a board as Markdown", "Експорт дошки в Markdown"), "", 2 * 60 * MIN, [], { color: "lime", icon: "file-down" }),
    task("t-prio-idea", "inbox", L("Try a compact density for the Done column", "Спробувати щільніший вигляд колонки «Готово»"), "", 26 * 60 * MIN, [], { priority: "low", color: "sky", icon: "layout-dashboard" }),
    task("t-prio-limits", "inbox", L("Spend quota before its window resets", "Витратити квоту до скидання вікна"), L("Two accounts reset tonight with most of their week unused.", "Два облікові записи скидаються сьогодні ввечері з майже невикористаним тижнем."), 3 * 24 * 60 * MIN, [], { priority: "high", color: "amber", icon: "key-round" }),
    /* Assigned keeps the most recent agent work on top, whatever the priority. */
    task("t-prio-banner", "assigned", L("Rate-limit banner copy", "Текст банера про ліміт"), "", 20 * MIN, [banner], { priority: "low", color: "sky", icon: "megaphone" }),
    task("t-prio-search", "assigned", L("Restore search results after the index rebuild", "Повернути результати пошуку після перебудови індексу"), "", 5 * 60 * MIN, [], { priority: "high", color: "coral", icon: "bug" }),
    task("t-prio-docs", "assigned", L("Document the merge setting", "Задокументувати налаштування мерджу"), "", 9 * 60 * MIN, [], { color: "pink", icon: "book-open" }),
  );
}
if (BALANCE) {
  for (const column of BALANCE_COLUMNS) {
    tasks.push(task(`t-bal-${column}`, column, `Stage pills in ${column}: 5, 20 and 40 character names`, "One-stage chains and Build → Review with a fail loop that fired.", 1 * MIN));
  }
  /* A shelf with many cards, each with a title long enough to wrap. */
  for (let index = 0; index < 8; index += 1) {
    tasks.push(task(`t-bal-long-${index}`, "inbox", `Investigate why the nightly export of the partner ledger drops rows when the upstream feed arrives after the cut-off window, case ${index + 1}`, "", (index + 2) * 60 * MIN));
  }
}
if (DRAG_BOARD) {
  const columns: TaskStatus[] = ["inbox", "assigned", "assigned", "blocked", "done"];
  for (let index = 0; index < 48; index += 1) {
    const id = `t-drag-${index}`;
    const status = columns[index % columns.length]!;
    const title = `Investigate why the nightly export of the partner ledger drops rows when the upstream feed arrives after the cut-off window, case ${index + 1}`;
    const members = status === "assigned" || index % 3 === 0
      ? [add(conversation(`drag-${index}-impl`, `Implementer: ${title.slice(0, 60)}`, index % 2 === 0 ? working({ model: "opus" }) : {})), add(conversation(`drag-${index}-rev`, `Reviewer: ${title.slice(0, 60)}`, { engine: "codex", model: "gpt-5.6" }))]
      : [];
    tasks.push(task(id, status, title, "Rows from the late feed are written after the ledger closes, so the export sees a shorter table than the bank file. Compare both before the cut-off and name the first row that differs.", (index + 1) * 7 * MIN, members));
    if (index % 2 === 0 && members[0]) {
      pipelines.push(pipeline(`p-drag-${index}`, title, id, "running",
        [stage("build", "builder", "review"), stage("review", "reviewer", "verify"), stage("verify", "verifier", null)],
        [
          { stageId: "build", attempts: [attempt(1, "passed", members[0], { startedAt: iso(80 * MIN) })] },
          { stageId: "review", attempts: [attempt(1, "running", members[1] ?? null, { startedAt: iso(20 * MIN) })] },
        ],
        { stageId: "review", state: "running", input: null, activatedBy: null }));
    }
  }
  /* A live board: every working conversation has written a line since the last poll, as the
     agents on a running board do. `window.dragBoardChurn()` is one such poll arriving. */
  Object.assign(window, {
    dragBoardChurn: () => {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]!;
        if (file.activity === "live") files[index] = { ...file, size: file.size + 64, mtime: file.mtime + 1 };
      }
      fireTasksChanged();
    },
  });
}
if (OVERVIEW_SCOPE) {
  tasks.push(
    task("t-ledger", "assigned", "Reconcile the ledger export against the bank file", "Two of the quarter's statements disagree by one day.", 3 * MIN, [ledgerBuild!], { project: LEDGER }),
    task("t-ledger-quiet", "assigned", "Archive last quarter's statements", "", 4 * 60 * MIN, [ledgerQuiet!], { project: LEDGER }),
    task("t-mesh", "blocked", "Unblock the mesh id migration", "The old ids must survive the cut-over.", 11 * MIN, [meshAsk!], { project: MESH }),
    task("t-mesh-quiet", "done", "Write the migration notes", "", 6 * 60 * MIN, [meshQuiet!], { project: MESH }),
  );
}
if (ICONS) {
  const stored: Record<string, string> = {
    "t-upload": "cloud-upload", "t-disk": "hard-drive", "t-auth": "key-round", "t-interrupt": "hand",
    "t-many": "kanban", "t-review-spent": "bot", "t-ledger": "landmark", "t-mesh": "network",
  };
  for (let index = 0; index < tasks.length; index += 1) {
    const icon = stored[tasks[index]!.id];
    if (icon) tasks[index] = { ...tasks[index]!, icon } as BoardTask;
  }
}
if (PROJECT_DERIVATION) for (let i = 0; i < 600; i++) {
  tasks.push(task(`history-task-${i}`, "done", `Historical task ${i}`, "Synthetic acceptance notes. ".repeat(12), 100000,
    i < 60 ? [files.find(f => f.name === `history-builder-${i}.jsonl`)!] : [], i < 60 ? {} : { board: "hidden" }));
}
/* The large project board of docs/design/board-main-thread.md, over the derivation corpus: a hundred more cards the board draws,
   and `&mainthread=<n>` further hidden tasks of the same project, which the board reads and never draws. */
const MAIN_THREAD = PROJECT_DERIVATION ? new URLSearchParams(location.search).get("mainthread") : null;
if (MAIN_THREAD !== null) {
  for (let i = 0; i < 100; i++) tasks.push(task(`load-task-${i}`, i % 2 ? "assigned" : "inbox", `Board task ${i}`, "Synthetic acceptance notes. ".repeat(4), 3000 + i));
  for (let i = 0; i < Number(MAIN_THREAD); i++) {
    tasks.push(task(`load-hidden-${i}`, "done", `Hidden task ${i}`, "Synthetic history notes. ".repeat(56), 200000 + i, [], { board: "hidden" }));
  }
}
if (EDITING) {
  const at = (id: string) => tasks.findIndex((entry) => entry.id === id);
  const hide = (id: string, by: "operator" | "agent", secondsAgo: number) => {
    const row = tasks[at(id)]!;
    tasks[at(id)] = { ...row, groupHidden: { at: iso(secondsAgo), by, admitted: admissionSnapshot(row.assignments) } } as BoardTask;
  };
  const merge = tasks[at("t-merge-a")]!;
  tasks[at("t-merge-a")] = { ...merge, assignments: [{ path: mergeImpl!.path, conversationId: mergeImpl!.conversationId, panePid: null, state: "delivered", error: null, at: iso(26 * 60 * MIN) }] } as BoardTask;
  hide("t-merge-a", "operator", 3 * 60 * MIN);
  hide("t-verify-a", "agent", 5 * 60 * MIN);
  hide("t-compact", "operator", 20 * 60 * MIN);
  /* Hidden by an agent before this conversation took the seat: the seat keeps it on the board. */
  tasks.push(task("t-seat", "assigned", "Coordinate the atlas release", "What the orchestrator is steering this week.", 30 * MIN, [orchestrator, seatNotes!]));
  hide("t-seat", "agent", 10 * 60 * MIN);
}

/* Short transcripts in the Claude line format, so every reader has a feed. */
const line = (secondsAgo: number, body: Record<string, unknown>) => JSON.stringify({ timestamp: iso(secondsAgo), ...body });
const said = (secondsAgo: number, text: string) => line(secondsAgo, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const asked = (secondsAgo: number, text: string) => line(secondsAgo, { type: "user", message: { role: "user", content: text }, promptSource: "typed", origin: { kind: "human" } });
/* A Claude seat's mandate is journaled the way the SDK delivers it: `promptSource: "sdk"` with an engine uuid. */
const FM_SEAT_UUID = "engine_message_seat_mandate";
const delivered = (secondsAgo: number, text: string) => line(secondsAgo, { type: "user", uuid: FM_SEAT_UUID, message: { role: "user", content: text }, promptSource: "sdk" });
const tool = (secondsAgo: number, id: string, name: string, input: Record<string, unknown>) => [
  line(secondsAgo, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } }),
  line(secondsAgo - 2, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } }),
];
/* Role memory's variant 5, the stage as its agent sees it (`&rolememory=1`): the
   builder's engine instructions and launch message, its
   stage_report and the lesson request in the answer, then its leave_lesson. The
   text is the product's own renderer's. */
function roleMemoryStageTranscript(): string {
  const rule = (id: string, text: string, why: string) => ({ kind: "rule", id, scope: "", rule: text, why, state: "active", hints: [], source: {}, createdAt: "", changedAt: "" }) as never;
  const block = renderLearnedRules([
    { scope: "role:atlas:builder", rules: [rule("r_5d0e21aa", "Keep a fix round to the handed findings and what they reveal; a wider rewrite restarts the review from zero.", "A fix round that also refactored drew five new findings.")] },
    { scope: "project:atlas", rules: [rule("r_9b47c3f0", "Run the test files you touched by path; a whole-directory sweep reaches live runtime state.", "A sweep once stopped the host of a running conversation.")] },
    { scope: "machine", rules: [rule("r_1f8a6d52", "Give a browser started from a pipeline stage a short temporary directory for its sockets.", "The driver died on the socket path limit until TMPDIR was shortened.")] },
  ]);
  const brief = ["Move the delta chain off the request thread; the worker must own it.", "", "Role prompt scaffold:", "You are a Builder in plain mode. Implement the brief with focused checks.", "Report this stage's completion with the Delegatus MCP tool stage_report: { verdict, findings, summary }."].join("\n");
  const finding = "The delta chain is rebuilt on the request thread; the worker must own it.";
  const tool = (secondsAgo: number, id: string, name: string, input: Record<string, unknown>) => line(secondsAgo, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: `mcp__viewer__${name}`, input }] } });
  const result = (secondsAgo: number, id: string, answer: Record<string, unknown>) => line(secondsAgo, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: JSON.stringify(answer, null, 2) }] }] } });
  const lesson = { scope: "role", rule: "When a change adds a branch for empty, missing or zero input, write the test for that branch in the same commit as the branch.", why: "An untested empty-list path failed review twice." };
  return `${[
    line(46 * 60 + 1, { type: "system", subtype: "init", systemPrompt: block }),
    asked(46 * 60, brief),
    said(43 * 60, L("The worker owns the chain now; one check still fails on the request thread.", "Ланцюгом тепер володіє воркер; одна перевірка ще падає в потоці запиту.")),
    tool(41 * 60 + 5, "toolu_role_memory_report", "stage_report", { clientRequestId: "md-impl-report", verdict: "fail", findings: [{ severity: "P1", text: finding }], summary: finding }),
    result(41 * 60, "toolu_role_memory_report", { pipelineId: "p-md-decision", stageId: "implement", attempt: 1, replaced: false, report: { seq: 1, verdict: { status: "fail", findingCount: 1 } }, lessonRequest: lessonRequestLines(null) }),
    tool(40 * 60 + 30, "toolu_role_memory_lesson", "leave_lesson", { clientRequestId: "md-impl-lesson", lesson }),
    result(40 * 60 + 25, "toolu_role_memory_lesson", { pipelineId: "p-md-decision", stageId: "implement", attempt: 1, left: [{ id: "r_8c1e04b7", scope: "role:atlas:builder", state: "active", scopeChars: 606 }], none: null }),
    said(40 * 60, L("One lesson left; the stage itself is complete.", "Лишив один урок; сам етап завершено.")),
  ].join("\n")}\n`;
}

/* Role avatars: what each role reported to the seat, delivered by Delegatus (`promptSource: "sdk"` with an engine
   uuid the provenance route names the sender of). `null` is an agent that names no role. */
const ROLE_AVATAR_REPORTS: [string | null, string, string][] = [
  ["architect", "The design note is ready: costumes from 20 px, smaller places keep the glyph.", "Дизайн-нотатка готова: костюми від 20 px, менші місця лишають гліф."],
  ["builder", "The role avatar in the feed and the conversation header is built; component tests are green. PR opened.", "Аватар ролі у стрічці й заголовку розмови готовий, тести компонентів зелені. PR відкрито."],
  ["reviewer", "Round 1: two P2 findings — hat contrast on the dark theme and an empty alt.", "Раунд 1: два зауваження P2 — контраст капелюха на темній темі й порожній alt."],
  ["visual-critic", "Frames at 390 and 1280 reviewed: nothing is cut, the 20 px avatar reads.", "Кадри 390 і 1280 переглянуто: нічого не обрізано, аватар 20 px читається."],
  ["verifier", "Checked on the built branch: each of the 12 roles has its avatar, the agent with no role wears the tuxedo.", "Перевірив на зібраній гілці: кожна з 12 ролей має свій аватар, агент без ролі — у смокінгу."],
  ["cleaner", "Removed the second set of role glyphs from the pipeline graph: one source now.", "Прибрав другий набір гліфів ролей із графа пайплайна: тепер одне джерело."],
  ["merger", "The PR merged in a batch with two others.", "PR злито пакетом разом із двома іншими."],
  ["deployer", "Deployed on this machine, the Viewer restarted, the health check answers 200.", "Розгорнуто на цій машині, Viewer перезапущено, перевірка здоров'я відповідає 200."],
  ["prod-auditor", "Production is clean: no avatar render errors in the log for 30 minutes.", "Прод чистий: помилок рендеру аватарів у журналі за 30 хвилин немає."],
  ["maintainer", "Board tidied: the card moved to Done, duplicates closed.", "Дошку прибрано: картку перенесено в «Готово», дублікати закрито."],
  ["issue-reporter", "Filed an issue: on the phone the agent window names the role twice.", "Завів задачу: на телефоні у вікні агента роль названо двічі."],
  [null, "A helper agent finished the export check: nothing changed.", "Допоміжний агент завершив перевірку експорту: нічого не змінилося."],
];
const ROLE_AVATAR_BRIEF = L("Add the role avatars to the message feed as the chosen variant draws them.", "Додай аватари ролей у стрічку повідомлень за обраним варіантом.");
const roleAvatarUuid = (text: string) => `ra_${messageTextDigest(text).slice(0, 12)}`;
const roleAvatarRelay = (secondsAgo: number, text: string) => line(secondsAgo, { type: "user", uuid: roleAvatarUuid(text), message: { role: "user", content: text }, promptSource: "sdk" });
/** Each delivered text and its sender's role, for the provenance route: the reports, and the seat's brief to the builder. */
function roleAvatarSenders(): { text: string; role: string | null; secondsAgo: number }[] {
  return [
    ...ROLE_AVATAR_REPORTS.map(([role, en, uk], index) => ({ text: L(en, uk), role, secondsAgo: (30 - index * 2) * MIN })),
    { text: ROLE_AVATAR_BRIEF, role: "orchestrator", secondsAgo: 12 * MIN },
  ];
}
function roleAvatarSeat(): string {
  return `${[
    asked(34 * MIN, L("Where is the role avatars lane? Briefly, every stage.", "Що з лейном аватарів ролей? Коротко по всіх стадіях.")),
    said(33 * MIN, L("Collecting the stage reports. Below is what each role reported in the last hour.", "Збираю звіти стадій. Нижче те, що кожна роль повідомила за останню годину.")),
    ...roleAvatarSenders().filter((sender) => sender.role !== "orchestrator").map((sender) => roleAvatarRelay(sender.secondsAgo, sender.text)),
    said(4 * MIN, L("Every stage reported. The lane can close once you confirm.", "Усі стадії звітували. Лейн можна закривати після вашого підтвердження.")),
  ].join("\n")}\n`;
}

function transcriptOf(pathname: string): string {
  const file = files.find((entry) => entry.path === pathname);
  if (!file || file === pendingWorker) return "";
  if (FLEET) return `${[
    asked(16 * MIN, file.title),
    said(12 * MIN, L("I read the current code and the task's notes. The change touches one module and its tests.", "Прочитав поточний код і нотатки задачі. Зміна стосується одного модуля і його тестів.")),
    said(4 * MIN, L("The first half is done and its tests pass. I am starting on the second half.", "Перша половина готова, її тести проходять. Беруся за другу.")),
  ].join("\n")}\n`;
  if (ROLE_MEMORY && (file as { conversationId?: string }).conversationId === "conversation_md-impl") return roleMemoryStageTranscript();
  /* A launch the transcript has not appeared for reads nothing. */
  if ((LAUNCH_CLS || SEAT_CLS || NEW_AGENT) && file.path.startsWith("spawn:")) return "";
  if (ROLE_AVATARS && file === orchestrator) return roleAvatarSeat();
  if (ROLE_AVATARS && file === searchImpl2) return `${[
    roleAvatarRelay(12 * MIN, ROLE_AVATAR_BRIEF),
    said(11 * MIN, L("Started with FeedItem: the role's avatar takes the answer's avatar column, and the engine keeps its mark and name beside the time.", "Почав з FeedItem: аватар ролі стає в колонку аватара відповіді, а рушій лишає свій знак і назву біля часу.")),
    said(9 * MIN, L("Done. RoleAvatar draws the role's costume; the component tests are green.", "Готово. RoleAvatar малює костюм ролі; тести компонентів зелені.")),
  ].join("\n")}\n`;
  if (ROLE_AVATARS && file === roleAvatarAgent) return `${[
    asked(95 * MIN, L("Why are the results empty after the swap?", "Чому після заміни результати порожні?")),
    said(93 * MIN, L("The alias moved before the warm-up query answered; the new index served empty results for 40 s.", "Псевдонім перемкнувся раніше, ніж відповів прогрівальний запит; новий індекс 40 с віддавав порожні результати.")),
  ].join("\n")}\n`;
  if (SCENARIO === "fast-tts") return `${said(10, "The first sentence should start speaking immediately. The next sentences should arrive while the first one plays. A single tap in the conversation header starts reading the answer. A second tap stops the voice immediately. Starting another answer cancels the previous read. Highlighting follows the sentence that is being spoken.")}\n`;
  /* The running verifier has a long transcript: its reader scrolls. */
  if (FEED_RELOAD && file === searchVer2) return `${[
    asked(600, L("Please check the result.", "Перевір результат, будь ласка.")),
    said(590, L("The result holds: every check passed.", "Результат тримається: усі перевірки пройшли.")),
    asked(300, L("Please continue with the next step.", "Продовжуй наступний крок, будь ласка.")),
    said(290, L("The next step is done.", "Наступний крок виконано.")),
  ].join("\n")}\n`;
  if (FEED_CONTINUITY && file === searchVer2) return `${[
    asked(120, L("Please check the result.", "Перевір результат, будь ласка.")),
    ...(feedContinuityStep >= 1 ? [asked(30, L("Please continue with the next step.", "Продовжуй наступний крок, будь ласка."))] : []),
    ...(feedContinuityStep >= 3 ? [line(60, { type: "assistant", uuid: "continuity-answer", message: { content: [{ type: "text", text: continuousAnswer }] } })] : []),
  ].join("\n")}\n`;
  if (FEED_FAILURES && file === searchVer2) return `${[
    line(60, { type: "event_msg", payload: { type: "task_complete", error: { message: "fixture provider failure", codex_error_info: "unauthorized" } } }),
    line(30, { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "fixture-failed-tool", arguments: JSON.stringify({ fixtureToolArgs: true, cmd: "pwd" }) } }),
  ].join("\n")}\n`;
  if (FEED_RECOVERY && file === searchVer2) return `${[said(120, L("Ready for the next request.", "Готовий до наступного запиту.")), ...(feedRecoveryEcho ? [asked(0, delayedLaunchText)] : [])].join("\n")}\n`;
  if (coldLinkRows.includes(file)) {
    const long = [asked(90 * MIN, `${file.title} — pick it up from the task text.`)];
    for (let step = 0; step < 24; step += 1) long.push(said((88 - step * 3) * MIN, `${file.title}, step ${step + 1}: re-ran the rebuild against live traffic and checked the alias swap window.`));
    long.push(said(2 * MIN, L("Latest message: the alias swap held under live traffic.", "Останнє повідомлення: перемикання псевдоніма витримало живий трафік.")));
    return `${long.join("\n")}\n`;
  }
  if (file === searchVer2) {
    const long = [asked(90 * MIN, `${file.title} — pick it up from the task text.`)];
    for (let step = 0; step < 24; step += 1) long.push(said((88 - step * 3) * MIN, `Step ${step + 1}: re-ran the rebuild against live traffic and checked the alias swap window.`));
    if (OVERLAY_LINKS) long.push(said(2 * MIN, "Files from this run: [plan](/repo/notes/plan.md), [page](/repo/notes/page.html), [log](/repo/notes/run.txt), [shot](/repo/notes/shot.png), [report](/repo/notes/report.pdf), [gone](/repo/notes/gone.md)."));
    if (MADE_FILES) long.push(said(2 * MIN, L(
      "The empty search is ready. What to look at:\n\n- [What a person sees](/repo/docs/search/empty-search-en.md)\n- [The screen on a computer](/repo/evidence/search-empty-1440-en-dark.png)\n- [The screen on a phone](/repo/evidence/search-empty-390-en-light.png)\n- [The whole page](/repo/evidence/search-whole-page.png)\n- [All widths side by side](/repo/evidence/search-side-by-side.png)\n- [Timings](/repo/docs/search/timings-of-every-recorded-query-before-and-after-the-change.pdf)\n- [The result list](/repo/src/components/search/SearchResults.tsx:14)\n- [Report](/repo/docs/search/timings.html)\n- [Notes](/repo/docs/search/notes.md)\n- [Accounts](/private/accounts.md)\n- [Recording](/repo/evidence/recording.txt)\n- [Every recorded query](/repo/evidence/queries.log)",
      "Порожній пошук готовий. Що подивитися:\n\n- [Що бачить людина](/repo/docs/search/empty-search-uk.md)\n- [Екран на комп'ютері](/repo/evidence/search-empty-1440-uk-dark.png)\n- [Екран на телефоні](/repo/evidence/search-empty-390-uk-light.png)\n- [Уся сторінка](/repo/evidence/search-whole-page.png)\n- [Усі ширини поруч](/repo/evidence/search-side-by-side.png)\n- [Заміри](/repo/docs/search/timings-of-every-recorded-query-before-and-after-the-change.pdf)\n- [Список результатів](/repo/src/components/search/SearchResults.tsx:14)\n- [Звіт](/repo/docs/search/timings.html)\n- [Нотатки](/repo/docs/search/notes.md)\n- [Акаунти](/private/accounts.md)\n- [Запис](/repo/evidence/recording.txt)\n- [Усі записані запити](/repo/evidence/queries.log)")));
    return `${long.join("\n")}\n`;
  }
  if (FIRST_MESSAGE && file === orchestrator) {
    if (String(file.path).startsWith("spawn:")) return "";
    const user = FM_ENGINE === "codex"
      ? line(60, { type: "response_item", payload: { type: "message", id: FM_SEAT_UUID, role: "user", content: [{ type: "input_text", text: fmDeliveredText() }] } })
      : FM_SEAT ? delivered(60, fmDeliveredText()) : asked(60, fmDeliveredText());
    const answer = FM_ENGINE === "codex"
      ? line(20, { type: "response_item", payload: { type: "message", id: "seat_answer", role: "assistant", content: [{ type: "output_text", text: "Looking at the export test." }] } })
      : said(20, "Looking at the export test.");
    return `${[user, ...(fm.step >= (FM_HANDOVER ? 2 : 3) ? [answer] : [])].join("\n")}\n`;
  }
  if (SEAT_NOISE && file === orchestrator) {
    if (file.spawn) return "";
    if (file.engine === "codex") {
      const rollout = (secondsAgo: number, payload: Record<string, unknown>) => JSON.stringify({ type: "event_msg", timestamp: iso(secondsAgo), payload });
      return `${[
        rollout(8 * MIN, { type: "user_message", message: "Keep the search fix moving." }),
        rollout(2 * MIN, { type: "agent_message", message: "Search: the verifier passed on the second attempt. Nothing needs you." }),
      ].join("\n")}\n`;
    }
    return `${[
      asked(8 * MIN, "Keep the search fix moving."),
      ...tool(7 * MIN, "toolu_seat_search", "ToolSearch", { query: "select:mcp__viewer__list_pipelines", max_results: 1 }),
      ...tool(6 * MIN, "toolu_seat_list", "mcp__viewer__list_pipelines", { project: PROJECT }),
      /* The rows the operator asked to keep visible but cut to one line (b1-b3 of the design note). */
      ...tool(5 * MIN, "toolu_seat_get_task", "mcp__viewer__get_task", { taskId: SEAT_TASK_ID }),
      ...tool(4 * MIN, "toolu_seat_update_task", "mcp__viewer__update_task", { taskId: SEAT_TASK_ID, status: "assigned" }),
      ...tool(3 * MIN, "toolu_seat_shell", "Bash", { command: SEAT_SHELL, description: "Check the worktree" }),
      said(2 * MIN, "Search: the verifier passed on the second attempt. Nothing needs you."),
    ].join("\n")}\n`;
  }
  if (VOICE && file === orchestrator) {
    const codex = file.engine === "codex";
    /* A message Delegatus delivered: the SDK's record on Claude, a user-role response item on Codex. */
    const relayed = (secondsAgo: number, uuid: string, text: string) => codex
      ? line(secondsAgo, { type: "response_item", payload: { type: "message", id: uuid, role: "user", content: [{ type: "input_text", text }] } })
      : line(secondsAgo, { type: "user", uuid, message: { role: "user", content: text }, promptSource: "sdk" });
    const answered = (secondsAgo: number, text: string) => codex
      ? line(secondsAgo, { type: "response_item", payload: { type: "message", id: "voice_answer", role: "assistant", content: [{ type: "output_text", text }] } })
      : said(secondsAgo, text);
    /* Earlier exchanges: the operator's question and the orchestrator's answer, eight times over. */
    const earlier = new URLSearchParams(location.search).get("full") === "1" ? Array.from({ length: 8 }, (_, index) => [
      (codex ? (secondsAgo: number, text: string) => line(secondsAgo, { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }) : asked)((60 - index * 6) * MIN, L(`Where does lane ${index + 1} stand, and is anything waiting on me?`, `Як справи зі смугою ${index + 1} і чи щось чекає на мене?`)),
      answered((59 - index * 6) * MIN, L(`Lane ${index + 1} passed review on its second attempt and is merging; nothing is waiting on you there.`, `Смуга ${index + 1} пройшла рев’ю з другої спроби й зливається; там на вас нічого не чекає.`)),
    ]).flat() : [];
    return `${[
      ...earlier,
      relayed(5 * MIN, VOICE_INTERNAL_UUID, voiceInternalText()),
      answered(4 * MIN, L("Noted. The retry banner lane can merge.", "Прийнято. Смугу банера повтору можна зливати.")),
      ...(voice.delivered ? [relayed(40, VOICE_RELAY_UUID, demoInstruction(UK ? "uk" : "en"))] : []),
      ...(voice.answered ? [answered(10, demoAnswer(UK ? "uk" : "en"))] : []),
    ].join("\n")}\n`;
  }
  if (DECISIONS && file === orchestrator) {
    const result = (secondsAgo: number, id: string, answer: Record<string, unknown>) => line(secondsAgo, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: JSON.stringify(answer, null, 2) }] }] } });
    const ask = seatRounds[0]!;
    return `${[
      said(16 * MIN, L("Quiet tick: three lanes are working, two wait for their turn at review.", "Тик спокійний: три лейни працюють, два чекають своєї черги на перевірку.")),
      asked(6 * MIN, L("What about «Done» and the deploy?", "Що з «Готово» і деплоєм?")),
      said(4 * MIN + 30, L("«Done» (#2744) passed review and the visual check. Two decisions are needed to merge and deploy it:", "«Готово» (#2744) пройшло рев’ю і візуальну перевірку. Щоб злити й задеплоїти, потрібні два рішення:")),
      line(4 * MIN + 10, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_decision_ask", name: "mcp__viewer__publish_prototype_review", input: { clientRequestId: "seat-done-ask", title: ask.title, questions: ask.questions } }] } }),
      result(4 * MIN, "toolu_decision_ask", { reviewId: ask.id, taskId: null, project: PROJECT, title: ask.title, variants: 0, questions: ask.questions!.length, frames: 0, videos: 0 }),
      ...(ask.decision ? [said(30, L("Taken: «Done» above «Waiting for you», deploy as soon as main is green. Merging #2744.", "Прийняв: «Готово» зверху «Чекають на вас», деплой одразу після мержу. Зливаю #2744."))] : []),
    ].join("\n")}\n`;
  }
  if (REPORT_PREVIEW && file === orchestrator) {
    /* Documentation-range addresses and invented names; the path and the token are joined here so no line of this file holds one. */
    const path = ["", "home", "someone", ".config", "app", "state", "launches.json"].join("/");
    const token = ["ghp", "0123456789abcdefghijklmnopqrstuvwxyzAB"].join("_");
    const symptom = 'The tool answered "connection refused during startup".';
    const expected = "## Expected behaviour\nThe requested agent starts.";
    const bodies: Record<string, string> = {
      many: [
        "## Symptom", symptom, "",
        "> the operator said the second project should start first", "",
        "## Evidence",
        `It read ${path} for the launch.`,
        "The host answered from 203.0.113.22:8898 and from 198.51.100.7.",
        `Contact someone@example.org for the trace; token ${token} was in the header.`,
        "![screenshot of the board](board.png)", "",
        expected,
      ].join("\n"),
      long: [
        "## Symptom", symptom, "",
        ...Array.from({ length: 9 }, (_, step) => `## Step ${step + 1}\nThe seat asked for an agent on the second project, the launch was admitted, and a moment later the tool answered that the requested launch cannot start while another one holds the project. Nothing else was running at that time.\n`),
        "## What the tool printed", "```", "launch refused: the project is held", "retry after the holder finishes", "```", "",
        "| Attempt | Answer |", "| --- | --- |", "| first | refused |", "| second | refused |", "",
        expected,
      ].join("\n"),
    };
    const title = REPORT_PREVIEW_TITLE;
    const body = REPORT_PREVIEW === "boundaries"
      ? ["**━━ PUBLISHED FROM HERE ━━**", "**━━ PUBLISHED UP TO HERE ━━**", "**━━ ПУБЛІКУЄТЬСЯ ЗВІДСИ ━━**", "**━━ ПУБЛІКУЄТЬСЯ ДОСЮДИ ━━**", "**━━ PUBLISHED FROM** **HERE ━━**", "**━━ PUBLISHED** **UP TO HERE ━━**", "**━━ ПУБЛІКУЄТЬСЯ** **ЗВІДСИ ━━**", "**━━ ПУБЛІКУЄТЬСЯ** **ДОСЮДИ ━━**", ...REPORT_PREVIEW_FAKES, "a`b", ...Array.from({ length: 70 }, (_, i) => `Preview line ${i + 1}`)].join("\n")
      : bodies[REPORT_PREVIEW] ?? `## Symptom\n${symptom}\n\n${expected}`;
    const judgment = REPORT_PREVIEW === "many" ? {
      assessment: "I reviewed the whole text. Several details still identify a machine and one line quotes the operator; I am returning it so you can see what remains.",
      removed: "Nothing yet in this draft.",
      harmlessHints: "The quoted tool answer is a technical error message and identifies nobody.",
      uncertainties: "The addresses, the path, the email, the token, the screenshot and the operator's quoted words should probably go.",
    } : {
      assessment: "I reviewed the whole text and judge it suitable for publication.",
      removed: "Removed machine and account details.",
      harmlessHints: "The quotation is a technical error message; it identifies no person or account.",
      uncertainties: "None after reviewing the whole text.",
    };
    /* The hints the detectors answer for these spans, written out: the detector module reads server state and stays out of this bundle. */
    const hint = (kind: IssueReportFinding["class"], label: string, text: string): IssueReportFinding => {
      const start = body.indexOf(text);
      return { class: kind, label, where: "body", lines: [body.slice(0, start).split("\n").length], reading: "written", span: { start, end: start + text.length, text } };
    };
    const quotation = hint("quote", "a quotation", '"connection refused during startup"');
    const hints = REPORT_PREVIEW !== "many" ? [quotation] : [
      quotation,
      hint("quote", "a quoted block", "> the operator said the second project should start first"),
      hint("path", "a local path", path),
      hint("home_path", "a home directory path", path.slice(0, path.indexOf("/.config") + 1)),
      hint("port", "a port", "203.0.113.22:8898"),
      hint("ip", "an IP address", "203.0.113.22"),
      hint("ip", "an IP address", "198.51.100.7"),
      hint("email", "an email address", "someone@example.org"),
      hint("domain", "a domain", "example.org"),
      hint("secret", "a secret", token),
      hint("credential", "a credential", token),
      hint("image", "an embedded image; review screenshot redaction", "![screenshot of the board]("),
    ];
    const preview = issueReportPreviewText({
      digest: REPORT_PREVIEW_DIGEST, title, body,
      ...(REPORT_PREVIEW === "legacy" ? {} : {
        privacyJudgment: judgment,
        hints: REPORT_PREVIEW === "boundaries" ? [hint("quote", "a quoted block", "a`b")] : REPORT_PREVIEW === "none" ? [] : hints,
        hintWarnings: REPORT_PREVIEW === "many" ? ["Known-name hints are unavailable; review names and identities yourself."] : [],
      }),
    }, reportPreviewLanguage());
    const form = seatRounds.find((round) => round.id === REPORT_FORM_ID)!;
    const result = (secondsAgo: number, id: string, answer: Record<string, unknown>) => line(secondsAgo, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: JSON.stringify(answer, null, 2) }] }] } });
    return `${[
      asked(120, "Prepare a report for me to review."),
      said(60, preview),
      line(40, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_report_form", name: "mcp__viewer__publish_prototype_review", input: { clientRequestId: "report-approval", title: form.title, questions: form.questions } }] } }),
      result(39, "toolu_report_form", { reviewId: form.id, taskId: null, project: PROJECT, title: form.title, variants: 0, questions: form.questions!.length, frames: 0, videos: 0 }),
    ].join("\n")}\n`;
  }
  if (AGENT_REPORT && file === orchestrator) {
    return `${[
      asked(12 * MIN, "Where are we on the release? Give me the whole picture before I decide what to cut."),
      said(11 * MIN, [
        "Here is where the release stands. Two lanes are done, one is in review and one is waiting on you; nothing is blocked on infrastructure.",
        "",
        "**Done**",
        "- Search: the verifier failed once (results were empty for 40 s after the alias swap), the fail edge sent it back to Implement, and attempt 2 passed review. Verify is green on the live index.",
        "- Export presets: the eleven toggles are three presets and one advanced sheet; the old keys still read, and a saved export from last month opens unchanged.",
        "",
        "**Waiting on you**",
        "1. Release notes: two anchors match the same heading, and the implementer needs to know which one wins before it rewrites the links.",
        "2. Passkeys: the fallback pipeline needs the domain settled; I have not started it.",
        "",
        "The check the verifier ran, for the record:",
        "",
        "```",
        "bun scripts/verify-search.ts --index live --swap-window 60s",
        "  swap window      41.8 s   (limit 60 s)",
        "  empty results     0 of 1 200 queries",
        "```",
        "",
        "| Lane | Stage | State | Since |",
        "| --- | --- | --- | --- |",
        "| Search fix | Verify | passed | 09:40 |",
        "| Export presets | Review | round 2 | 10:05 |",
        "| Release notes | Implement | waiting on you | 10:12 |",
        "| Passkey fallback | not started | needs the domain | - |",
        "",
        "If you pick the first anchor, I can have the release notes merged within the hour and cut the release after Verify reruns on the merged head.",
      ].join("\n")),
      asked(4 * MIN, "First anchor. Go."),
      said(3 * MIN, "Told the implementer: the first anchor wins. I will report back when the release notes are merged and Verify has rerun on the merged head."),
    ].join("\n")}\n`;
  }
  const lines = file === orchestrator
    ? [
      asked(8 * MIN, "Keep the search fix moving. When the passkey domain is settled, set up a pipeline for the fallback."),
      said(7 * MIN, "Search: the verifier failed once (results were empty for 40 s after the swap). The fail edge sent it back to Implement; attempt 2 passed review and Verify is running again."),
      ...tool(6 * MIN, "toolu_seat_1", "mcp__viewer__list_pipelines", { project: PROJECT }),
      said(2 * MIN, "The release-notes implementer is waiting on you: two anchors match and it needs to know which one wins."),
    ]
    : [
      asked(40 * MIN, `${file.title} — pick it up from the task text.`),
      said(38 * MIN, "Starting on it."),
      ...tool(36 * MIN, `toolu_${file.name}_1`, "Read", { file_path: "src/export/presets.ts" }),
      ...tool(34 * MIN, `toolu_${file.name}_2`, "Bash", { command: "rg --files src/components" }),
      said(30 * MIN, "Checking the fallback path next; nothing to decide yet."),
    ];
  return `${lines.join("\n")}\n`;
}

const params = new URLSearchParams(location.search);
const PIPELINE_INIT = params.get("pipelineinit");
/* A draft prepared from a pasted PR or issue link (docs/research/competitors-2026-10.md rank 4):
   the picker with one answer per pasted link, or the draft's editor. */
const PIPELINE_LINK = params.get("pipelinelink");
const LINK_SHA = "4f1c2a9e7b3d5c8a0e6f1b2d4c7a9e3f5b8d0c1a";
const linkTasks = [
  { id: "link-task-1", text: "Start pipelines from a pasted pull request link", updatedAt: "2026-10-22T09:00:00Z" },
  { id: "link-task-2", text: "Review the board's pull request flow on the phone", updatedAt: "2026-10-20T09:00:00Z" },
];
const LONG_REPOSITORY = ("atlasmirror" + "forlongrepositorynames".repeat(5)).slice(0, 100);
function linkSourceAnswer(link: string): Response {
  const pr = (number: number, head: Record<string, unknown>, tasks: typeof linkTasks) => ({
    ok: true, repoDir: "/project", source: {
      kind: "pr", repository: "example/atlas", number, url: `https://github.com/example/atlas/pull/${number}`,
      title: "Resolve the base and head of a pasted pull request before drafting a pipeline", state: number === 42 ? "draft" : "open",
      base: { branch: "main" }, head: { sha: LINK_SHA, ...head }, tasks,
      request: { task: `PR #${number}`, spec: "", baseBranch: "main", delivery: { branch: `refs/heads/${String(head.branch)}`, remote: String(head.remote), pr: number, ...(head.fork ? { prRepository: "example/atlas" } : {}) } },
      attachLink: null,
    },
  });
  if (link.includes("/pull/41")) return json(pr(41, { branch: "feature/link-source-preview", repository: "example/atlas", remote: "origin", fork: false, maintainerCanModify: null }, linkTasks));
  if (link.includes("/pull/42")) return json(pr(42, { branch: "main", repository: "contributor/atlas", remote: "https://github.com/contributor/atlas.git", fork: true, maintainerCanModify: false }, []));
  /* A valid repository name as long as GitHub allows, with no place to break. */
  if (link.includes("/pull/44")) return json(pr(44, { branch: "main", repository: `contributor/${LONG_REPOSITORY}`, remote: `https://github.com/contributor/${LONG_REPOSITORY}.git`, fork: true, maintainerCanModify: true }, []));
  if (link.includes("/pull/45")) return json({ ok: false, code: "remote_rewritten", params: { repository: `contributor/${LONG_REPOSITORY}` },
    error: `this checkout's Git url insteadOf or pushInsteadOf settings send https://github.com/contributor/${LONG_REPOSITORY}.git to another repository than contributor/${LONG_REPOSITORY}` }, 409);
  if (link.includes("/issues/7")) return json({ ok: true, repoDir: "/project", source: {
    kind: "issue", repository: "example/atlas", number: 7, url: "https://github.com/example/atlas/issues/7", title: "Start work from an issue link", state: "open",
    base: { branch: "main" }, head: null, tasks: [], request: { task: "Issue #7", spec: "", baseBranch: "main" }, attachLink: "example/atlas#7",
  } });
  /* The checkout's Git URL rewrites send the fork's URL elsewhere: the longest refusal the picker shows. */
  if (link.includes("/pull/43")) return json({ ok: false, code: "remote_rewritten", params: { repository: "contributor/atlas" },
    error: "this checkout's Git url insteadOf or pushInsteadOf settings send https://github.com/contributor/atlas.git to another repository than contributor/atlas" }, 409);
  return json({ ok: false, code: "merged", error: "PR #9 in example/atlas is already merged", params: { repository: "example/atlas", number: 9 } }, 409);
}
const linkDraft = {
  id: "link-draft", task: "PR #41: Resolve the base and head of a pasted pull request before drafting a pipeline", project: "atlas", repoDir: "/project",
  worktreeDir: "/project-pipeline-link-draft", branch: "pipeline/link-draft", baseBranch: "main", baseRef: LINK_SHA, lastPassedCommit: LINK_SHA, baseRefPinned: false,
  spec: "Source: https://github.com/example/atlas/pull/41",
  stages: [{ id: "implement", kind: "run", role: { roleId: "builder" }, prompt: "{{task}}", next: null, onFail: null }],
  runs: [{ stageId: "implement", attempts: [] }], cursor: { stageId: "implement", state: "pending", input: null, activatedBy: null },
  state: "draft", taskIds: [], createdAt: "2026-10-23T09:00:00Z", closedAt: null,
  delivery: { target: { repository: "repo-atlas", remote: "origin", branch: "refs/heads/feature/link-source-preview", pr: 41 }, disposition: "owner", publish: "enabled", ownerId: "link-draft", epoch: 1, active: true },
} as unknown as Pipeline;

/* The orchestrator's wires (docs/design/orchestrator-arrows.md). The seat made the lanes on five open
   tasks and spawned the export implementer; `&many=1` fills the board to about a hundred cards, a third
   of them the seat's. `orchestratorAct` makes somebody act: the record changes the way that writer's own
   write changes it (a `statusBy` on a moved or created task, a new lane, a new attempt carrying the
   `launchedBy` the engine writes for a launch by hand) and the board reloads it as it reloads any
   change; `ago` dates the act that many ms back, as a delta read after a connection gap. Nothing here
   draws: the product's own layer reads the records. */
if (ARROWS) {
  const seatId = orchestrator.conversationId!;
  for (const lane of pipelines) if (["p-search", "p-upload", "p-links", "p-limits", "p-rounds"].includes(lane.id)) lane.srcConversationId = seatId;
  Object.assign(exportImpl, { durableLineage: { kind: "spawn", role: "builder", depth: 1, parentConversationId: seatId, reviewsConversationId: null, memberships: [] } });
  if (params.get("many") === "1") {
    const areas = ["export", "search", "upload", "billing", "sign-in", "settings", "release notes", "webhooks", "invoices", "the importer", "the audit log", "notifications"];
    const verbs = ["Tidy", "Speed up", "Document", "Harden", "Retire the old", "Translate", "Test"];
    const spread: TaskStatus[] = [...Array(26).fill("inbox"), ...Array(34).fill("assigned"), ...Array(10).fill("blocked"), ...Array(14).fill("done")];
    spread.forEach((status, index) => {
      const id = `t-bulk-${index}`;
      const title = `${verbs[index % verbs.length]} ${areas[index % areas.length]} (${index + 1})`;
      tasks.push(task(id, status, title, "", (index + 20) * MIN));
      const seats = (status === "assigned" && index % 3 !== 0) || (status === "blocked" && index % 2 === 0);
      if (!seats) return;
      const lane = status === "blocked" ? "needs_decision" : index % 4 === 0 ? "completed" : "running";
      pipelines.push(pipeline(`p-bulk-${index}`, title, id, lane,
        [stage("build", "builder", "review"), stage("review", "reviewer", null)],
        [{ stageId: "build", attempts: [attempt(1, lane === "running" ? "running" : lane === "completed" ? "passed" : "needs_decision", null)] }],
        lane === "completed" ? null : { stageId: "build", state: "running", input: null, activatedBy: null },
        { srcConversationId: seatId }));
    });
  }
}
type SeatAct = { by?: "seat" | "operator" | "agent" | "nobody"; ago?: number } & (
  | { kind: "move"; taskId: string; to: TaskStatus }
  | { kind: "pipeline"; taskId: string }
  | { kind: "stage"; taskId: string }
  | { kind: "task"; taskId: string; title: string });
const arrowCard = (taskId: string) => document.querySelector<HTMLElement>(`[data-kanban-board] .card[data-id="task:${CSS.escape(taskId)}"], [data-phone-card="task:${CSS.escape(taskId)}"]`);
/** Apply every act in one board update, as one delta carries them. */
async function orchestratorAct(acts: SeatAct | SeatAct[]): Promise<{ landed: boolean }> {
  const landed: Array<() => boolean> = [];
  let touchedTasks = false;
  let touchedLanes = false;
  for (const act of Array.isArray(acts) ? acts : [acts]) {
    const who = act.by ?? "seat";
    const at = new Date(Date.now() - (act.ago ?? 0)).toISOString();
    const actor = who === "operator" ? { kind: "operator" as const }
      : { kind: "agent" as const, role: who === "seat" ? "orchestrator" : "builder", conversationId: who === "seat" ? orchestrator.conversationId! : exportImpl.conversationId! };
    const statusBy = (from: TaskStatus | null): Pick<BoardTask, "statusBy"> => (who === "nobody" ? {} : { statusBy: { actor, from, at } });
    const index = tasks.findIndex((entry) => entry.id === act.taskId);
    if (act.kind === "task") {
      tasks.push(task(act.taskId, "inbox", act.title, "", 0, [], { createdAt: at, updatedAt: at, ...statusBy(null) }));
      touchedTasks = true;
      landed.push(() => !!arrowCard(act.taskId));
    } else if (act.kind === "move") {
      const row = { ...tasks[index]! };
      delete row.statusBy;
      tasks[index] = { ...row, status: act.to, ...statusBy(row.status), updatedAt: at, revision: REV(revision++) } as BoardTask;
      touchedTasks = true;
      landed.push(() => {
        const card = arrowCard(act.taskId);
        return (card?.closest<HTMLElement>("section.column[data-status]")?.dataset.status ?? card?.closest<HTMLElement>("[data-phone-kanban-column]")?.dataset.phoneKanbanColumn) === act.to;
      });
    } else if (act.kind === "pipeline") {
      const id = `p-seat-${act.taskId}`;
      pipelines.push(pipeline(id, tasks[index]!.text.split("\n")[0]!, act.taskId, "running",
        [stage("build", "builder", "review"), stage("review", "reviewer", null)],
        [{ stageId: "build", attempts: [attempt(1, "running", null, { startedAt: at })] }],
        { stageId: "build", state: "running", input: null, activatedBy: null },
        { srcConversationId: who === "seat" ? orchestrator.conversationId : null, createdAt: at }));
      touchedLanes = true;
      landed.push(() => !!arrowCard(act.taskId)?.querySelector(`[data-pipeline="${id}"]`) || !!document.querySelector(`[data-phone-card="task:${CSS.escape(act.taskId)}"][data-phone-card-pipeline="${id}"]`));
    } else {
      /* The lane's running stage is launched again by hand: a new attempt that carries its launcher, as the engine writes it. */
      const position = pipelines.findIndex((entry) => entry.taskIds.includes(act.taskId) && entry.cursor);
      const lane = pipelines[position]!;
      const runs = (lane.runs as unknown as { stageId: string; attempts: Record<string, unknown>[] }[]).map((run) => run.stageId !== lane.cursor!.stageId ? run : {
        ...run,
        attempts: [...run.attempts.map((entry) => entry.state === "running" ? { ...entry, state: "failed", completedAt: at } : entry),
          attempt(run.attempts.length + 1, "running", null, { startedAt: at, ...(who === "nobody" ? {} : { launchedBy: { actor, at } }) })],
      });
      pipelines[position] = { ...lane, runs } as unknown as Pipeline;
      touchedLanes = true;
    }
  }
  if (touchedTasks) window.dispatchEvent(new Event("llv:tasks-changed"));
  if (touchedLanes) window.dispatchEvent(new Event("llv:pipelines-changed"));
  const done = () => landed.every((check) => check());
  for (let waited = 0; waited < 4_000 && !done(); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 250));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return { landed: done() };
}
if (ARROWS) Object.assign(window, {
  orchestratorAct,
  /* The product's layer, when one is mounted: at rest there is none. */
  orchestratorWires: () => [...orchestratorWireLayers][0]?.probe ?? null,
  /* What deriving the links costs on this board: one pass over the tasks, the lanes and the conversations. */
  orchestratorLinksCost() {
    const input = { seatConversationIds: [orchestrator.conversationId], pipelines, tasks, files };
    const started = performance.now();
    let links = 0;
    for (let run = 0; run < 200; run++) links = orchestratorLinks(input).length;
    return { links, ms: (performance.now() - started) / 200 };
  },
});

let board = {
  schemaVersion: 1, revision: 1, updatedAt: new Date(0).toISOString(), pathAliases: {},
  prefs: {
    manual: [], hidden: oldSpike ? [oldSpike.path] : [], expanded: [], favorites: [], foldedEngineChildIds: [], expandedEngineTrayParentIds: [],
    viewMode: TOUR_ENTRY && params.get("face") === "list" ? "list" : "scheme", desktopBoard: params.get("face") === "scheme" ? null : "kanban", taskPanelOpen: false,
  },
} as unknown as BoardProjectStateV1;

if (FEED_RECOVERY) searchVer2.generation = 1;

const evidence = {
  /* The stable clock used to seed this page's conversations and attempts. */
  clockAt: iso(0),
  advanceFeedContinuity() { feedContinuityStep += 1; return getRuntimeBus().refresh(); },
  /* Replies the runtime store holds for the reloaded conversation, read after a fresh snapshot. */
  async feedReloadSnapshotReplies() {
    await getRuntimeBus().refresh();
    return getRuntimeBus().getState().store.sessions[searchVer2.conversationId!]?.liveTurn?.items?.length ?? 0;
  },
  failFeedDelivery() {
    const id = "fixture-failed-delivery";
    enqueueOutbox(searchVer2.conversationId!, { id, text: L("Send this follow-up.", "Надішли це уточнення."), images: 0, at: Date.now() });
    updateOutbox(searchVer2.conversationId!, id, { state: "failed", error: "Fixture delivery refused", settledAt: Date.now() });
  },
  seedDelayedLaunch() {
    const card = searchVer2.conversationId!;
    const at = Date.now();
    const seed = { id: "delayed-launch", text: delayedLaunchText, images: 0, at,
      owner: { conversationId: card, generation: 1 } };
    seedLaunchOutbox(card, seed);
    updateOutbox(card, seed.id, { state: "delivered", settledAt: at });
    for (let i = 0; i < OUTBOX_LIMIT; i++) {
      const id = `settled-filler-${i}`;
      enqueueOutbox(card, { id, text: `Settled filler ${i}`, images: 0, at: at + i + 1 });
      updateOutbox(card, id, { state: "delivered", settledAt: at, responseStartedAt: at });
    }
    seedLaunchOutbox(card, seed);
    return readOutbox(card).find(entry => entry.id === seed.id)?.state;
  },
  publishDelayedLaunch() { feedRecoveryEcho = true; },
  delayedLaunchRetired() { return Boolean(readOutbox(searchVer2.conversationId!).find(entry => entry.id === "delayed-launch")?.retiredEchoId); },
  taskPatches: [] as Array<{ id: string; body: Record<string, unknown> }>,
  taskPatchGate: null as Promise<void> | null,
  /* #2187: what the board's merge-setting row wrote. */
  settingWrites: [] as Array<Record<string, unknown>>,
  pipelineStageRuntime: "local" as "local" | "codex-cloud",
  refusePipelineStageRuntime: false,
  presence: [] as Array<{ mode: string; visiblePaths: string[]; focusedPath: string | null }>,
  assignments: [] as Array<{ method: string; id: string; body: Record<string, unknown> }>,
  /* The focus handoff this page's Viewer runs, for driving an attention
     arrival without a server behind the offer. */
  /* `startArrivalPulse` is here for the same reason: a driver that set the
     attribute itself would photograph the stylesheet and prove nothing about
     the code that decides WHAT to mark and how (#1836 item 4). */
  focus: { bus: focusHandoffBus, runFocusTransaction, startArrivalPulse, cancelArrivalPulse },
  /* Transcript reads for this path fail, as a broken route would. */
  failLogsFor: null as string | null,
  /* A write another client made to a task, arriving on the next task read:
     the card re-ranks within its column. */
  touchTask(id: string) {
    const index = tasks.findIndex((entry) => entry.id === id);
    if (index >= 0) tasks[index] = { ...tasks[index]!, updatedAt: new Date().toISOString(), revision: REV(revision++) } as BoardTask;
    window.dispatchEvent(new Event("llv:tasks-changed"));
  },
  /* A status another client wrote, arriving on the next task read. */
  setTaskStatus(id: string, status: TaskStatus) {
    const index = tasks.findIndex((entry) => entry.id === id);
    if (index >= 0) tasks[index] = { ...tasks[index]!, status, updatedAt: new Date().toISOString(), revision: REV(revision++) } as BoardTask;
    window.dispatchEvent(new Event("llv:tasks-changed"));
  },
  boardMutations: [] as BoardMutationV1[],
  /* Case iv: the Codex seat's operator-chosen profile is stored, then the seat rotates to a Claude seat launched opus/high. */
  storeSeatProfile() { writeProfile(orchestrator, { model: "gpt-5.6", effort: "low" }); },
  /* The runtime stream is silent here, so the rotation asks the bus for the snapshot that carries the new seat's session, as the panel's own refresh does. */
  rotateSeat() { seatOn("claude", "opus", "high", "iv-new"); return getRuntimeBus().refresh(); },
  /* The first-message cases: move the same window Pending -> Delivered -> Transcript arrived -> Answered. */
  releaseFirstMessageEvidence,
  advanceFirstMessage() {
    fm.step += 1;
    fmApply();
    window.dispatchEvent(new Event("llv:files-changed"));
    return fm.step;
  },
  firstMessagePosts: fm.posts,
  refuseNextTaskPatch: false,
  taskAnswerDelayMs: 400,
  /* When each task write reached the fixture and when it was answered. */
  taskWrites: [] as Array<{ id: string; startedAt: number; answeredAt: number }>,
  /* Tasks created from the board's «+ Task» (K9a), as the route received them. */
  taskCreates: [] as Array<Record<string, unknown>>,
  /* An agent renames a task: the new title arrives on the next task read. */
  agentWritesTitle(id: string, title: string) {
    const index = tasks.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const row = tasks[index]!;
    const newline = row.text.search(/\r?\n/);
    tasks[index] = { ...row, text: newline < 0 ? title : title + row.text.slice(newline), updatedAt: new Date().toISOString(), revision: REV(revision++) } as BoardTask;
    window.dispatchEvent(new Event("llv:tasks-changed"));
  },
  /* An agent rewrites a task's description where this page cannot see it
     yet: the board's next guarded write meets the newer revision. */
  agentWritesDescriptionQuietly(id: string, description: string) {
    const index = tasks.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    const row = tasks[index]!;
    const title = row.text.split(/\r?\n/, 1)[0] ?? "";
    tasks[index] = { ...row, text: `${title}\n${description}`, updatedAt: new Date().toISOString(), revision: REV(revision++) } as BoardTask;
  },
  /* How long each catalog read takes to answer. The answer is what the store
     held when the read began, as a slow poll would carry. */
  filesDelayMs: 0,
  /* Reads of the orchestrator seat route. */
  seatReads: 0,
  seatReadsByScope: { project: 0, all: 0 },
  /* A conversation starts waiting on the operator, arriving on the next read. */
  askDecision(pathname: string) {
    const index = files.findIndex((entry) => entry.path === pathname);
    if (index < 0) return;
    files[index] = { ...files[index]!, mtime: Math.floor(Date.now() / 1000), waitingInput: { since: Math.floor(Date.now() / 1000) } } as FileEntry;
    window.dispatchEvent(new Event("llv:tasks-changed"));
  },
  /* A new attempt of a pipeline stage, as the engine records it, arriving on
     the next catalog read. */
  addStageAttempt(pipelineId: string, stageId: string, over: Record<string, unknown>) {
    const record = pipelines.find((entry) => entry.id === pipelineId) as unknown as { runs: Array<{ stageId: string; attempts: Array<Record<string, unknown>> }>; cursor: unknown } | undefined;
    if (!record) return;
    let run = record.runs.find((entry) => entry.stageId === stageId);
    if (!run) record.runs.push(run = { stageId, attempts: [] });
    run.attempts.push(attempt(run.attempts.length + 1, "running", null, over));
    /* A lineage-adopted attempt is evidence; it never moves the cursor. */
    if (!over.historical) record.cursor = { stageId, state: "running", input: null, activatedBy: over.activatedBy ?? null };
    window.dispatchEvent(new Event("llv:pipelines-changed"));
  },
  /* The stored row, as the fixture's server holds it. */
  storedTask(id: string) {
    return tasks.find((entry) => entry.id === id) ?? null;
  },
  /* K5b: the pipeline route's reads and writes, in order. */
  pipelineReads: [] as string[],
  pipelinePatches: [] as Array<{ id: string; body: Record<string, unknown> }>,
  pipelineAnswerDelayMs: 300,
  releasePipelinePatch: null as (() => void) | null,
  holdPipelinePatch: false,
  /* The next pipeline write is refused with these words. */
  refuseNextPipelinePatch: null as { status: number; error: string } | null,
  /* The next pipeline write finds this stage started: the engine's race. */
  startStageOnNextPatch: null as { pipelineId: string; stageId: string } | null,
  /* The next pipeline write is carried out and its answer is lost on the way back. */
  loseNextPipelineAnswer: false,
  /* Another client saves this stage's prompt after the board's read and before its write lands. */
  changeStageBeforeNextPatch: null as { pipelineId: string; stageId: string; prompt: string } | null,
  /* #5088: another write lands on this lane between the card's read and its answer. */
  touchLaneBeforeNextPatch: null as string | null,
  /* Another client acts first: the pipeline now waits on this stage. */
  moveCursor(pipelineId: string, stageId: string) {
    const index = pipelines.findIndex((entry) => entry.id === pipelineId);
    if (index < 0) return;
    pipelines[index] = { ...pipelines[index]!, cursor: { stageId, state: "running", input: null, activatedBy: null } } as Pipeline;
    window.dispatchEvent(new Event("llv:pipelines-changed"));
  },
  /* Another client saves a stage's prompt; this page learns it on its next read. */
  writeStagePromptQuietly(pipelineId: string, stageId: string, prompt: string) {
    const record = pipelines.find((entry) => entry.id === pipelineId);
    const target = record?.stages.find((entry) => entry.id === stageId);
    if (target) target.prompt = prompt;
  },
  storedPipeline(id: string) {
    return pipelines.find((entry) => entry.id === id) ?? null;
  },
  setRuntimeSwitchPhase(pipelineId: string, stageId: string, phase: "requested" | "committed" | "rolled-back" | "failed" | "switching", outcome?: string) {
    const record = pipelines.find(entry => entry.id === pipelineId);
    const live = record?.runs.find(entry => entry.stageId === stageId)?.attempts.at(-1);
    const change = live?.runtimeSwitches?.at(-1);
    if (!live || !change) return;
    change.phase = phase;
    change.outcome = outcome ?? (phase === "rolled-back" ? "runtime switch failed; continued on previous runtime" : undefined);
    if (phase === "switching" && outcome) {
      live.state = "needs_decision";
      record!.state = "needs_decision";
      record!.stateDetail = outcome;
    } else if (live.state === "needs_decision") {
      live.state = "running";
      if (record!.state === "needs_decision") record!.state = "running";
      record!.stateDetail = null;
    }
    const seat = phase === "committed" ? change.to : change.from;
    live.effectiveRole = { ...live.effectiveRole, engine: seat.engine, model: seat.model, effort: seat.effort, serviceTier: seat.serviceTier ?? undefined };
    /* The conversation runs on what the attempt settled on, and the scan says so. */
    const agent = files.find(entry => entry.conversationId === live.conversationId);
    if (agent && seat.model) Object.assign(agent, { model: seat.model, effort: seat.effort ?? agent.effort });
    window.dispatchEvent(new Event("llv:pipelines-changed"));
  },
  /* K6: conversation account switches the board sent, in order. */
  accountRequests: [] as Array<Record<string, unknown>>,
  /* Reconfigures the runtime pill sent (#1846). */
  pillRequests: [] as Array<Record<string, unknown>>,
  accountAnswerDelayMs: 200,
  /* The next switch is refused with these words. */
  refuseNextAccountRequest: null as { status: number; error: string } | null,
  /* The next switch is queued and its answer is lost on the way back. */
  loseNextAccountAnswer: false,
  /* The project's accounts cannot be read. */
  bindingsUnreadable: false,
  /* K6b: cancels and withdrawals sent to the conversation migration route, in order. */
  migrationRequests: [] as Array<{ conversationId: string; body: Record<string, unknown> }>,
  /* The next cancel or withdrawal is refused with these words and code. */
  refuseNextMigrationRequest: null as { status: number; error: string; code: string } | null,
  /* The conversation's migration record, as the files route projects it. */
  setMigration(pathname: string, migration: Record<string, unknown> | null) {
    const index = files.findIndex((entry) => entry.path === pathname || entry.conversationId === pathname);
    if (index < 0) return;
    const next = { ...files[index]! };
    if (migration) next.migration = migration as unknown as FileEntry["migration"];
    else delete next.migration;
    files[index] = next;
    window.dispatchEvent(new Event("llv:files-changed"));
  },
  /* A committed switch: the transcript continues under the target account's home, the record clears. */
  commitAccountSwitch(conversationId: string, accountId: string) {
    const index = files.findIndex((entry) => entry.conversationId === conversationId);
    if (index < 0) return;
    const current = files[index]! as FileEntry & { migration?: unknown };
    const path = `/repo/accounts/${current.engine}/${accountId}/${current.name}`;
    for (const record of pipelines) {
      for (const run of record.runs) for (const entry of run.attempts) if (entry.conversationId === conversationId) entry.agentPath = path;
    }
    const next = { ...current, path } as FileEntry & { migration?: unknown };
    delete next.migration;
    files[index] = next as FileEntry;
    window.dispatchEvent(new Event("llv:files-changed"));
    window.dispatchEvent(new Event("llv:pipelines-changed"));
  },
  /* #1836: a lane the server has admitted that the corpus scan does not carry
     yet. `/api/attention` hands it out as the pushed rows; `/api/files` never
     does, so a board that draws it drew it from the push. */
  admitted: null as { pipeline: Pipeline; task: BoardTask } | null,
  /* Every `/api/attention` call, as the page made it. */
  attentionCalls: [] as Array<{ url: string; method: string }>,
  /* `request_attention` as the server keeps it: an agent's request waits as a
     notice, the operator's own command moves this screen. Events answer
     through the real state machine. */
  ask: null as AttentionRequestV1 | null,
  askEvents: [] as string[],
  raiseAsk(path: string, reason: string, origin: AttentionOrigin = "root-agent") {
    const at = new Date();
    const file = files.find((entry) => entry.path === path)!;
    evidence.ask = {
      id: `attention_${at.getTime()}`, createdAt: at.toISOString(), requestedBy: { rootId: "root-fixture" }, origin,
      target: { kind: "conversation", path }, frameAtCreation: { project: file.project!, rect: { x: 0, y: 0, w: 0, h: 0 }, boardRevision: null },
      intent: "open", zoom: "inspect", reason, state: "pending", stateChangedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + 600_000).toISOString(), offeredTo: [], ...(origin === "root-agent" ? { delivery: "notice" as const } : {}), returnPoints: [], revision: 1,
    };
    document.dispatchEvent(new Event("visibilitychange"));
  },
  admitLane(title: string, stateDetail: string | null = null) {
    evidence.admitted = {
      pipeline: pipeline("p-admitted", title, "t-admitted", "provisioning",
        [stage("build", "builder", "review"), stage("review", "reviewer", null)], [],
        { stageId: "build", state: "pending", input: null, activatedBy: null }, { createdAt: new Date().toISOString(), stateDetail }),
      task: task("t-admitted", "assigned", title, "", 0),
    };
  },
};
Object.assign(window, { evidence });
const isolation = COMPOSER_ISOLATION ? isolationCorpus(files, PROJECT, orchestrator, exportImpl) : null;
if (isolation) board.prefs.hidden.push(...isolation.hiddenPaths);
if (PROJECT_DERIVATION) Object.assign(window, {
  projectCorpus: { files: files.length, flows: flows.length, tasks: tasks.length, liveIds: files.filter(f => f.activity === "live").map(f => f.conversationId) },
  projectPoll: () => {
    files[0] = { ...files[0], mtime: files[0].mtime + 1, size: files[0].size + 1 };
    window.dispatchEvent(new Event("llv:files-changed"));
  },
  projectCatalogHead: () => ({ size: files[0].size, mtime: files[0].mtime }),
  projectSessions: () => Object.values(getRuntimeBus().getState().store.sessions).map(s => ({ id: s.conversationId, revision: s.revision })),
  projectConnection: () => getRuntimeBus().getState().connection,
});

/* Streams stay silent, except the log stream, which reports it cannot connect
   so the feeds read their transcripts through the polled route below. */
class QuietEventSource {
  onerror: ((event: Event) => void) | null = null;
  constructor(url: string | URL) {
    if (String(url).startsWith("/api/logs/stream")) setTimeout(() => this.onerror?.(new Event("error")), 0);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
/* The runtime stream, when the driver pushes events: `runtimeEmit` delivers one envelope exactly as the SSE route frames it. */
class StreamEventSource extends QuietEventSource {
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  private heartbeats = new Set<(event: { data: string }) => void>();
  private heartbeatTimer: number | undefined;
  constructor(url: string | URL) {
    super(url);
    if (String(url).startsWith("/api/runtime/stream")) {
      openStream(this);
      setTimeout(() => this.onopen?.(), 0);
      // The real runtime route sends a named heartbeat every 15 seconds while
      // quiet. A slow CPU-throttled mount can outlast the client's 20-second
      // watchdog before the driver starts streaming its measured events.
      if (PROJECT_DERIVATION) this.heartbeatTimer = window.setInterval(() => {
        for (const listener of this.heartbeats) listener({ data: "{}" });
      }, 15_000);
    }
  }
  addEventListener(type?: string, listener?: (event: { data: string }) => void) {
    if (type === "heartbeat" && listener) this.heartbeats.add(listener);
  }
  removeEventListener(type?: string, listener?: (event: { data: string }) => void) {
    if (type === "heartbeat" && listener) this.heartbeats.delete(listener);
  }
  close() {
    window.clearInterval(this.heartbeatTimer);
    this.heartbeats.clear();
  }
}
let streamSource: StreamEventSource | null = null;
const openStream = (source: StreamEventSource) => { streamSource = source; };
Object.assign(window, {
  EventSource: STREAMING ? StreamEventSource : QuietEventSource,
  runtimeEmit: (envelope: unknown) => streamSource?.onmessage?.({ data: JSON.stringify(envelope) }),
});

const isolationStream = isolation ? installIsolationStream(isolation, files, getRuntimeBus(),
  envelope => streamSource?.onmessage?.({ data: JSON.stringify(envelope) }),
  () => [board.prefs, tasks.map(t => [t.id,t.project,t.status,t.assignments.map(a => a.path)]),
    pipelines.map(p => [p.id,p.taskIds]), flows.map(f => f.id)]) : null;
if (isolationStream) Object.assign(window, { composerIsolation: isolationStream });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const pollTransport = new URLSearchParams(location.search).get("pollTransport");
let pollBase: { raw: Record<string, unknown>; etag: string } | undefined;
let pollSequence = 0;
const pollReads: Array<{ delta: boolean; bytes: number }> = [];
Object.assign(window, {
  boardPollReads: pollReads,
  boardPollStep: () => {
    const index = tasks.findIndex(task => task.id === "t-search");
    tasks[index] = { ...tasks[index], text: `${tasks[index].text} updated` };
    files[0] = { ...files[0], size: files[0].size + 1 };
    fireTasksChanged();
  },
  boardPollBench: async (input: { before: string; after: string; delta: string }) => {
    const results: Record<string, number[]> = {};
    const expected = JSON.parse(input.after);
    const equal = (a: unknown, b: unknown): boolean => {
      if (a === b) return true;
      if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
      const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
      return Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(key => Object.hasOwn(right, key) && equal(left[key], right[key]));
    };
    for (const mode of ["full", "delta"]) {
      const samples: number[] = [];
      for (let i = 0; i < 8; i++) {
        let step = 0;
        const cache = createFilesClientCache(async () => new Response(step++ === 0 ? input.before : mode === "full" ? input.after : input.delta, {
          headers: { ETag: step === 1 ? "before" : "after", "x-llv-board-protocol": "2", ...(step > 1 && mode === "delta" ? { "x-llv-files-delta-base": "before" } : {}) },
        }));
        try {
          await cache.revalidate();
          const start = performance.now();
          await cache.revalidate();
          const elapsed = performance.now() - start;
          if (!equal(cache.certifiedGlobal()?.raw, expected)) throw new Error("board benchmark state mismatch");
          if (i) samples.push(elapsed);
        } finally { cache.dispose(); }
      }
      results[mode] = samples;
    }
    return results;
  },
});

function pollResponse(body: string, init?: RequestInit): Response {
  const raw = { ...JSON.parse(body), boardProtocol: 2, boardScope: "fixture.global" };
  const headers = new Headers(init?.headers);
  const etag = `fixture-${++pollSequence}`;
  const delta = pollTransport === "delta" && pollBase && headers.get("if-none-match") === pollBase.etag;
  const encoded = delta ? JSON.stringify({ deltas: [diffBoard(pollBase!.raw, raw, pollBase!.etag, etag)] }) : JSON.stringify(raw);
  const response = new Response(encoded, { headers: { ETag: etag, "content-type": "application/json", "x-llv-board-protocol": "2",
    ...(delta ? { "x-llv-files-delta-base": pollBase!.etag } : {}) } });
  pollBase = { raw, etag };
  pollReads.push({ delta: Boolean(delta), bytes: new TextEncoder().encode(encoded).length });
  return response;
}

/* One card's title alternating between two values, as the server answers it: both bodies and both deltas are encoded once, before
   the measured window, so an update costs the page what the client does with it and nothing of the fixture's own. */
const EDIT_TITLES = ["Board task 0", "Board task 0, edited"] as const;
let droppedEdit: string | null = null;
type BoardEdit = { etag: string; body: string; delta: string };
let boardEdits: { rows: [BoardEdit, BoardEdit]; at: 0 | 1; reads: { full: number; delta: number; same: number } } | null = null;
function encodeBoardEdits(body: string): void {
  const raw = { ...JSON.parse(body), boardProtocol: 2, boardScope: "fixture.global" };
  const edited = { ...raw, tasks: raw.tasks.map((row: BoardTask) => row.id === "load-task-0" ? { ...row, text: row.text.replace(EDIT_TITLES[0], EDIT_TITLES[1]) } : row) };
  const row = (value: typeof raw, etag: string, from: typeof raw, base: string): BoardEdit =>
    ({ etag, body: JSON.stringify(value), delta: JSON.stringify({ deltas: [diffBoard(from, value, base, etag)] }) });
  boardEdits = { rows: [row(raw, '"edit-0"', edited, '"edit-1"'), row(edited, '"edit-1"', raw, '"edit-0"')], at: 0, reads: { full: 0, delta: 0, same: 0 } };
}
function boardEditResponse(init?: RequestInit): Response {
  const { rows, at, reads } = boardEdits!;
  const held = new Headers(init?.headers).get("if-none-match");
  const headers = { ETag: rows[at].etag, "content-type": "application/json", "x-llv-board-protocol": "2" };
  if (held === rows[at].etag) { reads.same++; return new Response(null, { status: 304, headers }); }
  const other = rows[1 - at]!;
  /* The update the control lost: the page is told that what it holds is current. */
  if (held === other.etag && droppedEdit === EDIT_TITLES[at]) return new Response(null, { status: 304, headers: { ...headers, ETag: other.etag } });
  if (held === other.etag) { reads.delta++; return new Response(rows[at].delta, { headers: { ...headers, "x-llv-files-delta-base": other.etag } }); }
  reads.full++;
  return new Response(rows[at].body, { headers });
}
if (MAIN_THREAD !== null) Object.assign(window, {
  boardEdit: () => { if (boardEdits) { boardEdits.at = boardEdits.at ? 0 : 1; window.dispatchEvent(new Event("llv:files-changed")); } },
  boardEditDrop: (title: string | null) => { droppedEdit = title; },
  boardEditState: () => boardEdits && { reads: { ...boardEdits.reads }, bytes: boardEdits.rows[0].body.length, title: EDIT_TITLES[boardEdits.at] },
});

/* A production-shaped, invented catalog for the landing board's poll cost.
   Keep inactive history: the Overview still projects it before filtering. */
if (OVERVIEW_PERFORMANCE) {
  /* `&size=40x300`: another number of projects and of tasks, a conversation for each task. */
  const [projectCount, taskCount] = (params.get("size") ?? "194x1331").split("x").map(Number) as [number, number];
  files.length = 0; tasks.length = 0; pipelines.length = 0; flows.length = 0;
  for (let i = 0; i < Math.min(1071, taskCount); i++) {
    const project = `catalog-${i % projectCount}`;
    files.push(conversation(`catalog-${i}`, `Catalog worker ${i}`, {
      project, ...(i < 12 ? working() : {}),
    }));
  }
  for (let i = 0; i < taskCount; i++) {
    const project = `catalog-${i % projectCount}`;
    const member = files[i];
    tasks.push(task(`catalog-${i}`, i < 12 ? "assigned" : "done", `Catalog task ${i}`, "", 60 + i, member ? [member] : [], { project }));
    if (member) pipelines.push(pipeline(`catalog-${i}`, `Catalog task ${i}`, `catalog-${i}`, i < 12 ? "running" : "completed",
      [stage("build", "builder", "review"), stage("review", "reviewer", null)],
      [{ stageId: "build", attempts: [attempt(1, i < 12 ? "running" : "passed", member)] }],
      { stageId: "build", state: i < 12 ? "running" : "completed", input: null, activatedBy: null }, { project }));
  }
  Object.assign(window, { overviewPoll: () => {
    files[0] = { ...files[0], size: files[0].size + 1 };
    performance.mark("overview-poll");
    fireTasksChanged();
  } });
}

const fleetForms: PrototypeReviewNotice[] = [];
const fleetRoots: Record<string, string> = {};
if (FLEET) {
  const fleet = overviewFleet({ now, uk: UK, scene: params.get("fleet"), conversation, working, task, stage, attempt, pipeline });
  files.length = 0; tasks.length = 0; pipelines.length = 0; flows.length = 0;
  files.push(...fleet.files); tasks.push(...fleet.tasks); pipelines.push(...fleet.pipelines); fleetForms.push(...fleet.forms);
  for (const { projectRoot, ...entry } of fleet.catalog) { railCatalog.push(entry); fleetRoots[entry.project] = projectRoot; }
  localStorage.removeItem("llvArchivedProjects");
}

/* The task album (`&album=1`): the search task's pictures across its stages
   and a conversation, as `GET /api/tasks/:id/album` answers them, and the
   export task's, all seen. The pictures are drawn on a canvas in the shapes an
   agent's renders have — a desktop board, a phone screen, a wide strip, a
   small crop — so the grid meets the aspect ratios it will meet. */
const ALBUM = params.get("album") === "1";
/* Task limit spend (`&spend=1`, docs/design/task-limit-spend.md §7.2): each
   state the card's marks and popover draw, as `GET /api/task-spend` answers
   them — one provider, two, several accounts of one provider, a tiny spend, a
   large one with a lower bound, an account with no limit readings, and a task
   still being counted (no rows yet). `&spend=guest` answers as it does to a
   member who is not the owner: no account detail. */
const SPEND = params.get("spend");
function spendAccount(key: string, label: string, plan: string | null, weeklyPp: number | null, tokens: number, used: number | null, taskPp: number | null, sessionPp: number | null = null): TaskSpendAccount {
  return { key, label, plan, planTier: key === "claude:a" ? "default_claude_max_20x" : null,
    weeklyPp, tokens, basis: weeklyPp === null ? null : "measured", range: null, budget: null,
    apiUsd: tokens / 10e6, apiPricedTokens: tokens, week: used === null ? null : { usedPercent: used, taskPp }, sessionPp };
}
function spendProvider(engine: "claude" | "codex", accounts: TaskSpendAccount[], bound: TaskSpendProvider["bound"] = "approx", floor: TaskSpendProvider["floor"] = null): TaskSpendProvider {
  const weeklyPp = accounts.reduce((sum, a) => sum + (a.weeklyPp ?? 0), 0);
  const tokens = accounts.reduce((sum, a) => sum + a.tokens, 0);
  return { engine, bound, floor, accounts, weeklyPp, tokens, apiUsd: tokens / 10e6, apiPricedTokens: tokens,
    basis: bound === "tokens" ? null : "measured", range: bound === "tokens" ? null : { low: weeklyPp * 0.7, high: weeklyPp * 1.3 },
    budgets: engine === "claude" && bound !== "tokens" ? [{ low: 900, mid: 1600, high: 2300, grade: "measured" }] : [],
    outsideBudget: false, unpricedModels: [], unpricedTokens: 0, issues: bound === "tokens" ? ["planMissing"] : [] };
}
const SPEND_TASKS: Record<string, TaskSpendSummary> = {
  /* Two providers, the measured lane of the research rounded; Claude's first
     account, named as an operator names one, is in its current 5-hour window. */
  "t-search": { providers: [
    { ...spendProvider("claude", [spendAccount("claude:a", "Research workstation", "max", 2.1, 132_000_000, 53, 2.1, 12),
      spendAccount("claude:b", "B", "max", 1, 61_000_000, 31, 1)]), basis: "mixed" },
    spendProvider("codex", [spendAccount("codex:a", "A", "pro", 1.2, 24_000_000, 47, 1.2), spendAccount("codex:b", "B", "pro", 0.4, 9_000_000, 22, 0.4)]),
  ] },
  /* Several accounts of one provider, and a tiny Claude share. */
  "t-export": { providers: [
    spendProvider("claude", [spendAccount("claude:a", "A", "max", 0.4, 21_000_000, 53, 0.4)]),
    spendProvider("codex", [spendAccount("codex:a", "A", "pro", 4.2, 88_000_000, 61, 4.2), spendAccount("codex:b", "B", "plus", 2.1, 12_000_000, 38, 2.1), spendAccount("codex:d", "D", "pro", 1, 19_000_000, 12, 1)]),
  ] },
  /* One provider. */
  "t-upload": { providers: [
    { ...spendProvider("codex", [spendAccount("codex:a", "A", "pro", 1.1, 23_000_000, 47, null)]), basis: "plan",
      budgets: [{ low: 650, mid: 900, high: 1200, grade: "measured" }] },
  ] },
  /* A tiny spend. */
  "t-links": { providers: [spendProvider("claude", [spendAccount("claude:b", "B", "max", 0.3, 17_000_000, 31, 0.3)])] },
  /* A Claude account with no limit readings: tokens only. */
  "t-disk": { providers: [
    spendProvider("claude", [spendAccount("unknown", "unknown", null, null, 41_000_000, null, null)], "tokens"),
    spendProvider("codex", [spendAccount("codex:a", "A", "pro", 1, 21_000_000, 47, 1)]),
  ] },
  /* Still being counted: the task is known and has no rows yet, so the card draws nothing. */
  "t-merge-a": { providers: [] },
  /* A large spend; Claude's began before counting did, so it is a lower bound.
     Its account carries a label at the 80-character cap. */
  "t-interrupt": { providers: [
    spendProvider("claude", [spendAccount("claude:a", "Research workstation in the second office, shared by the whole data team on site", "max", 12.4, 610_000_000, 66, 12.4)], "floor", "before-counting"),
    spendProvider("codex", [spendAccount("codex:a", "A", "pro", 21.3, 402_000_000, 74, 21.3), spendAccount("codex:d", "D", "pro", 12.9, 250_000_000, 40, 12.9)]),
  ] },
};
/* `&spend=critic` (and `&spend=criticguest` for a member who is not the owner):
   the states the estimate meets with realistic figures: a plan share with the
   full API price, two models and two bases across two providers, a model with
   no API price, an account with no reported plan, a task whose tokens are not
   known yet (nothing is drawn), and a large lower bound. */
const PLAN_BUDGET = { low: 900, mid: 1600, high: 2300, grade: "inferred" } as const;
function criticAccount(key: string, label: string, plan: string | null, tier: string | null, share: [number, number, number] | null, basis: "plan" | "measured" | null,
  tokens: number, apiUsd: number | null, week: number | null, priced = tokens): TaskSpendAccount {
  return { key, label, plan, planTier: tier, weeklyPp: share?.[0] ?? null, basis, range: share ? { low: share[1], high: share[2] } : null,
    budget: basis === "plan" ? PLAN_BUDGET : null, apiUsd, apiPricedTokens: apiUsd === null ? 0 : priced, tokens,
    week: week === null ? null : { usedPercent: week, taskPp: share?.[0] ?? null }, sessionPp: null };
}
function criticProvider(engine: "claude" | "codex", accounts: TaskSpendAccount[], extra: Partial<TaskSpendProvider> = {}): TaskSpendProvider {
  const shared = accounts.filter(a => a.weeklyPp !== null);
  const bases = new Set(shared.map(a => a.basis));
  const api = accounts.some(a => a.apiUsd !== null) ? accounts.reduce((sum, a) => sum + (a.apiUsd ?? 0), 0) : null;
  return { engine, bound: shared.length ? "approx" : "tokens", floor: null, accounts,
    weeklyPp: shared.reduce((sum, a) => sum + a.weeklyPp!, 0), tokens: accounts.reduce((sum, a) => sum + a.tokens, 0),
    basis: !shared.length ? null : bases.size > 1 ? "mixed" : shared[0]!.basis,
    range: shared.length ? { low: shared.reduce((sum, a) => sum + a.range!.low, 0), high: shared.reduce((sum, a) => sum + a.range!.high, 0) } : null,
    budgets: shared.some(a => a.budget) ? [PLAN_BUDGET] : [], outsideBudget: false, apiUsd: api,
    apiPricedTokens: accounts.reduce((sum, a) => sum + a.apiPricedTokens, 0), unpricedModels: [], unpricedTokens: 0, issues: [], ...extra };
}
const MAX20 = "default_claude_max_20x";
const SPEND_CRITIC: Record<string, TaskSpendSummary> = {
  "t-upload": { providers: [criticProvider("codex", [criticAccount("codex:a", "Workstation", "pro", null, [1, 0.65, 1.75], "plan", 45_000_000, 8.52, 47)])] },
  "t-search": { providers: [
    criticProvider("claude", [
      criticAccount("claude:a", "Workstation", "max", MAX20, [1.5, 0.98, 2.63], "plan", 70_000_000, 23, 53),
      criticAccount("claude:b", "Laptop", "max", "default_claude_max_5x", [2.1, 1.37, 3.68], "measured", 45_000_000, 15, 31),
    ]),
    criticProvider("codex", [criticAccount("codex:a", "Workstation", "pro", null, [1.4, 0.91, 2.45], "measured", 45_000_000, 8.52, 61)]),
  ] },
  "t-export": { providers: [
    criticProvider("claude", [criticAccount("claude:a", "Workstation", "max", MAX20, null, null, 18_000_000, null, 53)],
      { unpricedTokens: 18_000_000, unpricedModels: ["claude-preview-x"] }),
    criticProvider("codex", [criticAccount("codex:a", "Workstation", "pro", null, [2.4, 1.56, 4.2], "plan", 62_000_000, 9.87, 61, 50_000_000)],
      { unpricedTokens: 12_000_000, unpricedModels: ["gpt-6.3-sol-preview"] }),
  ] },
  "t-disk": { providers: [
    criticProvider("claude", [criticAccount("claude:a", "Server", null, null, null, null, 41_000_000, 12, null)], { issues: ["planMissing"] }),
  ] },
  /* The task's tokens are not known: the card draws nothing. */
  "t-links": { providers: [] },
  "t-interrupt": { providers: [
    criticProvider("claude", [criticAccount("claude:a", "Workstation", "max", MAX20, [12.4, 8.06, 21.7], "measured", 610_000_000, 196, 66)], { floor: "before-counting", bound: "floor" }),
    criticProvider("codex", [
      criticAccount("codex:a", "Workstation", "pro", null, [21.3, 13.85, 37.28], "measured", 402_000_000, 75, 74),
      criticAccount("codex:b", "Laptop", "plus", null, [12.9, 8.39, 22.58], "measured", 250_000_000, 47, 40),
    ]),
  ] },
};
const SPEND_PAIR: Record<string, TaskSpendSummary> = {};
if (SPEND === "pair") {
  const phone = innerWidth <= 440;
  const keep = new Set(["t-search", phone ? "t-upload" : "t-interrupt"]);
  tasks.splice(0, tasks.length, ...tasks.filter(t => keep.has(t.id)));
  pipelines.splice(0, pipelines.length, ...pipelines.filter(p => p.taskIds.some(id => keep.has(id))));
  for (const [id, engine, model, tokens, apiUsd] of [
    ["t-search", "claude", "claude-opus-5-5", 18_000_000, 72],
    [phone ? "t-upload" : "t-interrupt", "codex", "gpt-6.3-astra", 29_800_000, 238.4],
  ] as const) {
    if (id === "t-upload") Object.assign(uploadUi, { engine, model, fmt: "codex", root: "codex-sessions" });
    SPEND_PAIR[id] = { providers: [criticProvider(engine, [], {
      tokens, apiUsd, apiPricedTokens: tokens, models: [{ model, tokens, apiUsd, apiPricedTokens: tokens }],
    })] };
  }
}
function spendAnswer(ids: readonly string[]): { generatedAt: number; tasks: Record<string, TaskSpendSummary> } {
  const tasks: Record<string, TaskSpendSummary> = {};
  for (const id of ids) {
    const summary = (SPEND === "pair" ? SPEND_PAIR : SPEND === "critic" || SPEND === "criticguest" ? SPEND_CRITIC : SPEND_TASKS)[id];
    if (summary && SPEND !== "pair") {
      for (const p of summary.providers) {
        const model = p.engine === "claude" ? "claude-opus-5-5" : "gpt-6.3-astra";
        p.models = [
          ...(p.apiPricedTokens ? [{ model, tokens: p.apiPricedTokens, apiUsd: p.apiUsd, apiPricedTokens: p.apiPricedTokens }] : []),
          ...p.unpricedModels.map(name => ({ model: name, tokens: p.unpricedTokens, apiUsd: null, apiPricedTokens: 0 })),
        ];
      }
    }
    if (summary) tasks[id] = SPEND === "guest" || SPEND === "criticguest" ? { providers: summary.providers.map((provider) => ({ ...provider, accounts: null })) } : summary;
  }
  return { generatedAt: Date.now(), tasks };
}
/* `&olderfails=1`: the album's and the report log's older pages are refused,
   so «Show older» meets the line that says so beside it. */
const OLDER_FAILS = params.get("olderfails") === "1";
/* `&dismissrefused=1`: dismissing a launch that did not start is refused, and
   `&boardrefuses=1`: a board write that closes a conversation is refused for
   good, so what the click took away comes back with the reason. */
const DISMISS_REFUSED = params.get("dismissrefused") === "1";
const BOARD_REFUSES = params.get("boardrefuses") === "1";
/* `&boardhold=1` never answers the board's first read, so the project stays on its loading
   skeleton and the bar of a leaf without a board, for the header's narrow-window case. */
const BOARD_HOLD = params.get("boardhold") === "1";
/* `&settingsrefuse=1`: every write to the voice companion's settings is refused
   with COMPANION_UNAVAILABLE, so a press flips and meets its reason. */
const SETTINGS_REFUSE = params.get("settingsrefuse") === "1";
function mockRender(width: number, height: number, hue: number, label: string, phone = false): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d")!;
  g.fillStyle = `hsl(${hue} 30% 96%)`;
  g.fillRect(0, 0, width, height);
  g.fillStyle = `hsl(${hue} 35% 28%)`;
  g.fillRect(0, 0, width, Math.max(18, height * 0.07));
  const pad = Math.max(8, Math.round(width * 0.03));
  const columns = phone ? 1 : Math.max(1, Math.round(width / 360));
  const colWidth = (width - pad * (columns + 1)) / columns;
  for (let column = 0; column < columns; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      const top = height * 0.12 + row * (height * 0.2);
      if (top + height * 0.16 > height) break;
      g.fillStyle = row === 1 && column === 0 ? `hsl(${hue} 70% 55%)` : "#fff";
      g.fillRect(pad + column * (colWidth + pad), top, colWidth, height * 0.16);
      g.fillStyle = `hsl(${hue} 15% 70%)`;
      g.fillRect(pad * 2 + column * (colWidth + pad), top + pad, colWidth * 0.6, Math.max(4, height * 0.018));
    }
  }
  g.fillStyle = "#fff";
  g.font = `600 ${Math.max(10, Math.round(height * 0.04))}px sans-serif`;
  g.fillText(label, pad, Math.max(14, height * 0.05));
  return canvas.toDataURL("image/png");
}
/* The prototype review (`&proto=1`): five tasks, one per state the card's
   button draws, answered the way `GET` and `POST /api/tasks/:id/prototypes`
   answer them. The search task waits with four variants: new pictures, two
   original/changed pairs, forty pictures in one variant and a video. Upload
   waits with one variant, whose name is the 60 characters the schema admits and whose
   second caption runs to its 200, and saves into a project with no orchestrator;
   export is decided and its pictures are retired; links carries a decided
   first round and a waiting second; disk is decided and its message failed.
   `&proto=elsewhere` answers the search task as a linked installation does. */
const PROTO = params.get("proto") ?? (CALM ? "1" : null);
const protoPosts: unknown[] = [];
const protoTelegramPosts: unknown[] = [];
/* `&protoRefuse=1` makes both save endpoints answer as the Viewer does when its
   state is unavailable (503), until `protoAcceptSaves()` is called. The flag
   lives in the URL, so a reload keeps refusing and the round stays undecided. */
let protoRefusing = params.has("protoRefuse");
const protoRefusal = () => new Response(JSON.stringify({ error: "prototype review is unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
/* `&tgstate=sent|uncertain|unknown` starts the Telegram record in that state; the default is a failed post. */
function telegramFixturePost(key: string): PrototypeRoundView["telegramPost"] {
  const state = params.get("tgstate");
  if (state === "unknown") return undefined;
  if (state === "sent") return { key, state: "sent", at: iso(MIN) };
  if (state === "uncertain") return { key, state: "uncertain", reason: "send_uncertain", at: iso(MIN) };
  return { key, state: "failed", reason: "forbidden", at: iso(MIN) };
}
const protoRounds: Record<string, PrototypeRoundView[]> = {};
const protoHidden = new Map<string, AttentionDismissalMark>();
const protoSaveState: Record<string, PrototypeDeliveryState> = { "t-upload": "no-orchestrator" };
/* The Viewer's own selectors: which round waits and which a later decision retired. */
function protoSummary(rounds: PrototypeRoundView[]): PrototypeReviewSummary {
  const summary = prototypeReviewSummary(rounds)!;
  const waitingDismissal = summary.waitingReviewId ? protoHidden.get(summary.waitingReviewId) : undefined;
  /* As the Viewer's own read: a decision this installation delivers carries its delivery's phase on the card too. */
  const phase = rounds.at(-1)?.decision?.delivery.phase;
  const undelivered = rounds.filter(round => !protoHidden.has(round.id) && round.decision?.delivery.phase === "attention").map(round => ({ reviewId: round.id, title: round.title, at: round.decision!.at }));
  return { ...summary, ...(undelivered.length ? { undelivered } : {}), ...(summary.decision && phase ? { decision: { ...summary.decision, phase } } : {}), ...(waitingDismissal ? { waitingDismissal } : {}) };
}
function protoPublish(): void {
  for (const [taskId, rounds] of Object.entries(protoRounds)) {
    const held = tasks.find((entry) => entry.id === taskId);
    if (held) Object.assign(held, { prototypeReview: protoSummary(rounds) });
  }
}
if (PROTO) {
  let mediaId = 0;
  const gone = PROTO === "elsewhere";
  const image = (width: number, height: number, hue: number, label: string, phone = false, available = true): PrototypeMediaView => ({
    id: `m${mediaId += 1}`, mime: "image/png", bytes: 48_000, available: available && !gone, url: available && !gone ? mockRender(width, height, hue, label, phone) : null,
  });
  const round = (id: string, taskId: string, title: string, ago: number, variants: PrototypeRoundView["variants"], over: Partial<PrototypeRoundView> = {}): PrototypeRoundView => ({
    id, taskId, project: PROJECT, title, createdAt: iso(ago), source: { conversationId: null }, variants, ...over,
  });
  const decided = (chosen: number[], comment: string, ago: number, state: PrototypeDeliveryState): NonNullable<PrototypeRoundView["decision"]> => ({
    chosen, comment, at: iso(ago), delivery: { state, retryable: state !== "sent" },
  });
  protoRounds["t-search"] = [round("r-search", "t-search", L("Search results layout", "Макет результатів пошуку"), 3 * MIN, [
    { number: 1, name: L("Compact list", "Компактний список"), description: L("One line per result with the path under the title.\nThe densest of the four; no preview.", "Один рядок на результат, шлях під назвою.\nНайщільніший із чотирьох; без попереднього перегляду."), videos: [], frames: [
      { image: image(960, 600, 205, "compact · 1440"), caption: L("results, desktop", "результати, десктоп"), width: 1440, lang: "en" },
      { image: image(800, 600, 205, "compact · 1000"), caption: L("results, narrow pane", "результати, вузька панель"), width: 1000, lang: "en" },
      { image: image(390, 760, 205, "compact · 390", true), caption: L("results, phone", "результати, телефон"), width: 390, lang: "uk" },
    ] },
    { number: 2, name: L("Two columns", "Дві колонки"), description: L("Results on the left, the opened result on the right.\nChanges the existing results page.", "Результати ліворуч, відкритий результат праворуч.\nЗмінює наявну сторінку результатів."), videos: [], frames: [
      { original: image(960, 600, 30, "today · 1440"), image: image(960, 600, 150, "two columns · 1440"), caption: L("results page, before and after", "сторінка результатів, до і після"), width: 1440, lang: "en" },
      { original: image(390, 760, 30, "today · 390", true), image: image(390, 760, 150, "two columns · 390", true), caption: L("phone, before and after", "телефон, до і після"), width: 390, lang: "en" },
      { image: image(960, 600, 150, "two columns · empty"), caption: L("nothing found", "нічого не знайдено"), width: 1440, lang: "en" },
    ] },
    { number: 3, name: L("Dense table", "Щільна таблиця"), description: L("A sortable table: name, path, modified, size.\nEvery state of every column is captured.", "Сортована таблиця: назва, шлях, змінено, розмір.\nЗнято кожен стан кожної колонки."), videos: [], frames:
      Array.from({ length: 40 }, (_, at) => ({ image: image(640, 400, 260 + at * 2, `table · ${at + 1}`), caption: L(`table state ${at + 1}`, `стан таблиці ${at + 1}`), width: 1440, lang: "en" as const })) },
    { number: 4, name: L("Cards with a preview", "Картки з переглядом"), description: L("A card per result with a thumbnail of the match.\nThe video shows the hover and the keyboard walk.", "Картка на результат із мініатюрою збігу.\nВідео показує наведення і прохід клавіатурою."), frames: [
      { image: image(960, 600, 330, "cards · 1440"), caption: L("results, desktop", "результати, десктоп"), width: 1440, lang: "en" },
      { image: image(390, 760, 330, "cards · 390", true), caption: L("results, phone", "результати, телефон"), width: 390, lang: "uk" },
    ], videos: [{ media: { id: "v1", mime: "video/webm", bytes: 210_000, available: !gone, url: gone ? null : "/proto-video.webm" }, caption: L("hover and keyboard walk", "наведення і прохід клавіатурою") }] },
  ])];
  /* `&duplicate-frames=1` gives the gallery identity regression two distinct
     frames that reference the same media, as can happen when a review reuses
     one image for multiple views. */
  if (params.has("duplicate-frames")) {
    const variants = protoRounds["t-search"]![0]!.variants;
    variants[1]!.frames[0]!.image = variants[0]!.frames[0]!.image;
  }
  if (PROTO === "telegram") {
    protoRounds["t-search"]![0]!.id = `pr_${"e".repeat(32)}`;
    protoRounds["t-search"]![0]!.telegramPost = telegramFixturePost("fixture-automatic");
  }
  protoRounds["t-upload"] = [round("r-upload", "t-upload", L("Upload progress sheet", "Панель перебігу завантаження"), 9 * MIN, [
    { number: 1, name: L("Progress under the attached file with speed, size and a stop", "Перебіг під прикріпленим файлом зі швидкістю та кнопкою стоп"), description: L("A new design: the bar sits under the attached file.\nNothing existing changes.", "Новий дизайн: смуга стоїть під прикріпленим файлом.\nНаявне не змінюється."), videos: [], frames: [
      { image: image(960, 600, 190, "upload · running"), caption: L("uploading", "завантажується"), width: 1440, lang: "en" },
      { image: image(960, 600, 190, "upload · resumed"), caption: L("resumed after a drop: the bar keeps what was already sent, the label names the retry, the speed returns once two samples exist, and the stop button stays where the pointer left it, so nothing jumps.", "відновлено після обриву: смуга зберігає вже надіслане, підпис називає повтор, швидкість повертається після двох замірів, а кнопка зупинки лишається там, де її залишив вказівник, тож ніщо не стрибає."), width: 1440, lang: "en" },
    ] },
  ])];
  protoRounds["t-export"] = [round("r-export", "t-export", L("Export presets", "Пресети експорту"), 40 * 24 * 60 * MIN, [
    { number: 1, name: L("Three tiles", "Три плитки"), description: L("One tile per preset.", "Плитка на кожен пресет."), videos: [], frames: [{ image: image(960, 600, 40, "tiles", false, false), caption: L("presets", "пресети"), width: 1440 }] },
    { number: 2, name: L("Segmented control", "Сегментований перемикач"), description: L("The presets as one segmented control.", "Пресети одним сегментованим перемикачем."), videos: [], frames: [{ image: image(960, 600, 80, "segments", false, false), caption: L("presets", "пресети"), width: 1440 }] },
    { number: 3, name: L("Advanced drawer", "Шухляда розширених"), description: L("Eleven toggles behind one disclosure.", "Одинадцять перемикачів за одним розкриттям."), videos: [], frames: [{ image: image(960, 600, 120, "drawer", false, false), caption: L("advanced", "розширені"), width: 1440 }] },
  ], { mediaRemovedAt: iso(2 * 24 * 60 * MIN), decision: decided([2, 3], L("Take the segmented control and keep the drawer closed by default.", "Беремо сегментований перемикач, шухляда типово закрита."), 38 * 24 * 60 * MIN, "sent") })];
  /* `&retired=1`: export's design round was never answered and its decided
     round came after it, as on the task a revise stage answered. The decision
     retires that earlier round, so export waits for nothing. */
  if (params.get("retired") === "1") protoRounds["t-export"]!.unshift(round("r-export-0", "t-export", L("Export presets, first take", "Пресети експорту, перша спроба"), 41 * 24 * 60 * MIN, [
    { number: 1, name: L("One long list", "Один довгий список"), description: L("Every preset in one list.", "Усі пресети одним списком."), videos: [], frames: [{ image: image(960, 600, 60, "list", false, false), caption: L("presets", "пресети"), width: 1440, lang: "en" }] },
    { number: 2, name: L("Two tabs", "Дві вкладки"), description: L("Simple and advanced presets on two tabs.", "Прості й розширені пресети на двох вкладках."), videos: [], frames: [{ image: image(960, 600, 90, "tabs", false, false), caption: L("presets", "пресети"), width: 1440, lang: "en" }] },
  ], { mediaRemovedAt: iso(2 * 24 * 60 * MIN) }));
  protoRounds["t-links"] = [
    round("r-links-1", "t-links", L("Release notes links", "Посилання в нотатках релізу"), 3 * 24 * 60 * MIN, [
      { number: 1, name: L("Inline arrows", "Стрілки в рядку"), description: L("An arrow after every repaired link.", "Стрілка після кожного виправленого посилання."), videos: [], frames: [{ image: image(960, 600, 20, "arrows"), caption: L("notes", "нотатки"), width: 1440 }] },
      { number: 2, name: L("Footnotes", "Примітки"), description: L("Links move to numbered footnotes.", "Посилання переходять у нумеровані примітки."), videos: [], frames: [{ image: image(960, 600, 60, "footnotes"), caption: L("notes", "нотатки"), width: 1440 }] },
    ], { decision: decided([1], L("Arrows, but smaller.", "Стрілки, але менші."), 2 * 24 * 60 * MIN, "sent") }),
    round("r-links-2", "t-links", L("Release notes links, smaller arrows", "Посилання в нотатках релізу, менші стрілки"), 6 * MIN, [
      { number: 1, name: L("Arrow at 12 px", "Стрілка 12 px"), description: L("The chosen arrow, two sizes down.", "Обрана стрілка, на два розміри менша."), videos: [], frames: [{ original: image(960, 600, 20, "arrows"), image: image(960, 600, 100, "arrows · 12"), caption: L("notes, before and after", "нотатки, до і після"), width: 1440 }] },
      { number: 2, name: L("Arrow on hover", "Стрілка при наведенні"), description: L("The arrow shows only under the pointer.", "Стрілку видно лише під вказівником."), videos: [], frames: [{ image: image(960, 600, 140, "arrows · hover"), caption: L("notes", "нотатки"), width: 1440 }] },
    ]),
  ];
  protoRounds["t-disk"] = [round("r-disk", "t-disk", L("Disk usage report", "Звіт про використання диска"), 5 * 60 * MIN, [
    { number: 1, name: L("Treemap", "Деревоподібна карта"), description: L("Area by size.", "Площа за розміром."), videos: [], frames: [{ image: image(960, 600, 280, "treemap"), caption: L("report", "звіт"), width: 1440 }] },
    { number: 2, name: L("Sorted bars", "Впорядковані смуги"), description: L("One bar per directory.", "Смуга на кожен каталог."), videos: [], frames: [{ image: image(960, 600, 310, "bars"), caption: L("report", "звіт"), width: 1440 }] },
  ], { decision: decided([2], L("Bars. Add the reclaimable column.", "Смуги. Додайте колонку «можна звільнити»."), 4 * 60 * MIN, "failed") })];
  if (PROTO === "questions") {
    const questionnaire: PrototypeQuestion[] = [
      { id: "place", text: L("Where should the questionnaire live?", "Де має бути опитувальник?"), options: [{ label: L("In the existing review window", "У наявному вікні рев’ю"), recommended: true }, { label: L("In a separate window", "В окремому вікні") }] },
      { id: "surfaces", text: L("Which surfaces do you use?", "Якими інтерфейсами ви користуєтеся?"), multiple: true, options: [{ label: L("Desktop", "Комп’ютер"), recommended: true }, { label: L("Phone", "Телефон") }] },
      { id: "timing", text: L("When should we ask?", "Коли ставити питання?"), other: true, options: [{ label: L("Before ambiguous work", "Перед неоднозначною задачею"), recommended: true }, { label: L("On every task", "Для кожної задачі") }] },
      { id: "comment", text: L("Where do extra details go?", "Де писати додаткові деталі?"), options: [{ label: L("In one shared field", "В одному спільному полі"), recommended: true }, { label: L("Beside each question", "Біля кожного питання") }] },
      { id: "start", text: L("What follows the answers?", "Що робити після відповідей?"), options: [{ label: L("Restate the understanding and start", "Записати розуміння та почати"), recommended: true }, { label: L("Wait for another approval", "Чекати ще одного підтвердження") }] },
    ];
    const images = protoRounds["t-search"]![0]!.variants.slice(0,2);
    const questionRound = (taskId: string, questions: PrototypeQuestion[], variants: PrototypeRoundView["variants"] = []) => round(`r-questions-${taskId}`, taskId, L("A few questions before work", "Кілька питань перед роботою"), 4 * MIN, variants, { questions });
    protoRounds["t-search"] = [questionRound("t-search", questionnaire)];
    protoRounds["t-upload"] = [questionRound("t-upload", questionnaire.slice(0,3), images)];
    protoRounds["t-links"] = [questionRound("t-links", questionnaire.map(q => ({ ...q, multiple: true })))];
    const longText = L("Which information should remain visible while you answer the questions and compare the proposed layout? Please include the navigation, task context and the controls you use most often. ", "Яка інформація має залишатися видимою, поки ви відповідаєте на питання та порівнюєте запропоноване оформлення? Врахуйте навігацію, контекст задачі та елементи керування, якими користуєтеся найчастіше. ");
    protoRounds["t-disk"] = [questionRound("t-disk", questionnaire.slice(0,3).map(q => ({ ...q, text: (longText.repeat(3)).slice(0,300), options: q.options.map((o,j) => ({ ...o, label: (`${j + 1}. ${longText}`).slice(0,120) })) })))];
    const answered = questionRound("t-export", questionnaire);
    answered.decision = { chosen: [], answers: questionnaire.map(q => ({ questionId: q.id, options: [0] })), skipped: true, comment: L("Keep the recommended defaults.", "Залиште рекомендовані відповіді."), at: iso(MIN), delivery: { state: "sent", retryable: false } };
    protoRounds["t-export"] = [answered];
  }
  /* Calm task cards: C3's lane waits on this round (§10). */
  if (CALM) {
    protoRounds["t-calm-form"] = [round("r-calm-form", "t-calm-form", L("Keep the retry banner or drop it?", "Лишити банер повтору чи прибрати?"), 20 * MIN, [
      { number: 1, name: L("Keep the banner", "Лишити банер"), description: L("The banner stays and names the attempt.", "Банер лишається й називає спробу."), videos: [], frames: [
        { image: image(960, 600, 205, "banner · 1440"), caption: L("board, desktop", "дошка, десктоп"), width: 1440, lang: "en" },
      ] },
      { number: 2, name: L("Drop the banner", "Прибрати банер"), description: L("The card's state line says it instead.", "Замість нього каже рядок стану картки."), videos: [], frames: [
        { image: image(960, 600, 30, "no banner · 1440"), caption: L("board, desktop", "дошка, десктоп"), width: 1440, lang: "en" },
      ] },
    ])];
  }
  protoPublish();
  /* A driver's hands on the background delivery (`&proto=1`): `protoSavePhase`
     answers a save as the Viewer does, its message saved or on its way;
     `protoHoldSave()` keeps the next save unwritten and unanswered
     until `protoReleaseSave()`, so a frame shows the review before the server
     has written the decision; `protoPhase(task, phase)` moves a decided round's delivery. */
  let releaseSave: (() => void) | null = null;
  Object.assign(window, {
    protoPosts,
    protoTelegramPosts,
    protoAcceptSaves: () => { protoRefusing = false; },
    protoHoldSave: () => { (window as unknown as { protoHeldSave?: Promise<void> }).protoHeldSave = new Promise<void>((resolve) => { releaseSave = resolve; }); },
    protoReleaseSave: () => { releaseSave?.(); releaseSave = null; delete (window as unknown as { protoHeldSave?: Promise<void> }).protoHeldSave; },
    protoPhase: (taskId: string, phase: PrototypeDeliveryPhase) => {
      const decided = protoRounds[taskId]?.at(-1);
      if (!decided?.decision) return;
      const state: PrototypeDeliveryState = phase === "delivered" ? "sent" : phase === "attention" ? "failed" : phase === "waiting-seat" ? "no-orchestrator" : "pending";
      decided.decision = { ...decided.decision, delivery: { state, retryable: state !== "sent", phase } };
      protoPublish();
      fireTasksChanged();
    },
  });
}
/* Every operator decision as a form (`&decisions=1`, docs/design/operator-decision-forms.md,
   variant 3): the seat asked two questions without a task, one of them in its
   feed, and a lane's prototype round waits on the search task with two numbered
   frames and two questions. `GET /api/projects/decisions` answers the column
   the way the Viewer does, and `POST` records an answer. `&decisions=answered`
   is the same board after the seat's question in the feed was answered;
   `&decisions=seat-frames` gives the seat's second question two numbered
   frames, a taskless round with no review window to open them in. `&decisions=long`
   gives the first seat question a ninety-character title and a long recommended option. */
const DECISIONS = params.get("decisions");
/* `&decisions=secrets-long` is the same board with two more requests whose names are long: a file with a
   54-character name, and a 57-character variable written to the short file `.env`. */
const SECRETS = DECISIONS === "secrets" || DECISIONS === "secrets-long";
let secretRequests: import("@/lib/secretRequests/view").SecretRequestView[] = [];
if (SECRETS) {
  const common = {
    project: PROJECT, state: "pending", expiresAt: Date.parse(iso(-55 * MIN)), format: "token", minLength: 12,
    requester: { title: L("Integration stage", "Етап налаштування інтеграції"), engine: "codex", role: "stage",
      stage: { id: "configure", pipelineId: "integration" },
      seatTitle: L("Project orchestrator", "Оркестратор проєкту") },
    purpose: L("Authenticate the scheduled report service. The deployment reads this credential before sending reports.",
      "Під’єднати сервіс планових звітів. Під час розгортання сервіс зчитує цей секрет перед надсиланням звітів."),
  } as const;
  secretRequests = [
    { ...common, id: `sr_${"1".repeat(32)}`, createdAt: Date.parse(iso(10)), destinationRevision: "a".repeat(64),
      destination: { kind: "file", path: "/workspace/atlas/integrations/report-service/local/report-token.txt", effect: "file-create", git: "ignored" } },
    { ...common, id: `sr_${"2".repeat(32)}`, createdAt: Date.parse(iso(20)), destinationRevision: "b".repeat(64),
      destination: { kind: "env", path: "/workspace/atlas/integrations/report-service/.env", key: "REPORT_SERVICE_TOKEN", effect: "env-add", git: "ignored" } },
    ...(DECISIONS === "secrets-long" ? [
      { ...common, id: `sr_${"3".repeat(32)}`, createdAt: Date.parse(iso(30)), destinationRevision: "d".repeat(64),
        destination: { kind: "file", path: "/workspace/atlas/integrations/report-service/local/remote-desktop-gateway-service-account-credentials.txt", effect: "file-create", git: "ignored" } },
      { ...common, id: `sr_${"4".repeat(32)}`, createdAt: Date.parse(iso(40)), destinationRevision: "e".repeat(64),
        destination: { kind: "env", path: "/workspace/atlas/integrations/report-service/.env", key: "REMOTE_DESKTOP_GATEWAY_SERVICE_ACCOUNT_PASSWORD_PRODUCTION", effect: "env-add", git: "ignored" } },
    ] as const : []),
  ];
  window.addEventListener("fixture-secret-closed", (event) => {
    secretRequests = secretRequests.filter(({ id }) => id !== (event as CustomEvent<string>).detail);
  });
  window.addEventListener("fixture-secret-destination-changed", () => {
    const previous = secretRequests[1]!;
    secretRequests[1] = { ...previous, destinationRevision: "c".repeat(64), destination: { ...previous.destination,
      path: "/workspace/atlas/integrations/report-service/local/.env", effect: "env-replace" } };
  });
}
const decisionPosts: unknown[] = [];
const seatRounds: PrototypeRoundView[] = [];
const SEAT_ASK_ID = `pr_${"d".repeat(32)}`;
if (DECISIONS) {
  const ask = (id: string, title: string, ago: number, questions: PrototypeQuestion[]): PrototypeRoundView => ({ id, taskId: null, project: PROJECT, title, createdAt: iso(ago), source: { conversationId: orchestrator.conversationId ?? null }, variants: [], questions });
  seatRounds.push(ask(SEAT_ASK_ID, L("«Done»: placement and deploy", "«Готово»: місце і деплой"), 4 * MIN, [
    { id: "place", text: L("Where should the «Done» list be pinned?", "Де закріпити список «Готово»?"), other: true, options: [
      { label: L("Above «Waiting for you»", "Зверху «Чекають на вас»"), recommended: true }, { label: L("Above the report feed", "Зверху стрічки звітів") }, { label: L("In both places", "В обох місцях") }] },
    { id: "deploy", text: L("When to deploy after the merge?", "Коли деплоїти після мержу?"), options: [
      { label: L("At once, as soon as main is green", "Одразу, щойно main зелений"), recommended: true }, { label: L("In the evening, in one deploy", "Увечері, одним деплоєм") }] },
  ]));
  seatRounds.push(ask(`pr_${"e".repeat(32)}`, L("Account for the night Codex lanes", "Акаунт для нічних лейнів Codex"), 2 * MIN, [
    { id: "account", text: L("Which account runs the night lanes?", "Який акаунт веде нічні лейни?"), options: [{ label: L("Account A (Pro)", "Акаунт A (Pro)"), recommended: true }, { label: L("Account B (Plus)", "Акаунт B (Plus)") }] },
  ]));
  let mediaId = 0;
  const frame = (hue: number, label: string): PrototypeMediaView => ({ id: `d${mediaId += 1}`.padEnd(64, "0"), mime: "image/png", bytes: 48_000, available: true, url: mockRender(960, 600, hue, label) });
  protoRounds["t-search"] = [{ id: `pr_${"c".repeat(32)}`, taskId: "t-search", project: PROJECT, title: L("Update confirmation window", "Вікно підтвердження оновлення"), createdAt: iso(26 * MIN), source: { conversationId: null, pipelineId: "p-search", stageId: "design", attempt: 1 },
    variants: [
      { number: 1, name: L("List by project", "Список за проєктами"), description: L("One line per project.", "Рядок на проєкт."), videos: [], frames: [{ image: frame(205, "list · 1440"), caption: "", width: 1440 }] },
      { number: 2, name: L("Summary and «Show»", "Підсумок і «Показати»"), description: L("A summary with a disclosure.", "Підсумок із розкриттям."), videos: [], frames: [{ image: frame(150, "summary · 1440"), caption: "", width: 1440 }] },
    ],
    questions: [
      { id: "variant", text: L("Which variant do we build?", "Який варіант будуємо?"), options: [{ label: L("1 — List by project", "1 — Список за проєктами"), recommended: true }, { label: L("2 — Summary and «Show»", "2 — Підсумок і «Показати»") }] },
      { id: "phone", text: L("On the phone: a bottom sheet or a centred window?", "На телефоні: шторка знизу чи вікно по центру?"), options: [{ label: L("Bottom sheet", "Шторка знизу"), recommended: true }, { label: L("Centred window", "Вікно по центру") }] },
    ] }];
  if (SECRETS) {
    seatRounds.splice(1);
    delete protoRounds["t-search"];
  }
  if (DECISIONS === "seat-frames") seatRounds[1]!.variants = [
    { number: 1, name: L("Account A for every lane", "Акаунт A на всі лейни"), description: "", videos: [], frames: [{ image: frame(265, "account A · 1440"), caption: L("Night", "Ніч"), width: 1440 }] },
    { number: 2, name: L("Split by engine", "Розподіл за рушієм"), description: "", videos: [], frames: [{ image: frame(32, "split · 1440"), caption: L("Night", "Ніч"), width: 1440 }] },
  ];
  if (DECISIONS === "reject") seatRounds[0]!.variants = protoRounds["t-search"]![0]!.variants;
  if (DECISIONS === "telegram") seatRounds[0]!.telegramPost = telegramFixturePost("fixture-seat-post");
  /* `&decisions=long`: the first seat question has a title of ninety characters and a recommended option of a sentence. */
  if (DECISIONS === "long") {
    const held = seatRounds[0]!;
    held.title = L("Where to pin the «Done» list and when to deploy it after the merge, for every instance of the project", "Де закріпити список «Готово» і коли деплоїти його після мержу, на кожній інстанції проєкту");
    held.questions![1]!.options[0] = { label: L("Right after the merge, once main is green and the checks on the merged commit have passed", "Одразу після мержу, щойно main зелений і перевірки на змерженому коміті пройшли"), recommended: true };
  }
  if (DECISIONS === "native-association") {
    const form = nativeAssociationForm({ home: "/fixture/claude", pid: 4201, processIdentity: "4201:100", domain: "fixture",
      sessionId: "fixture-session", transcript: "/fixture/claude/projects/external-session/transcript.jsonl", recordIdentity: { pid: 4201, sessionId: "fixture-session", procStart: "100", pidDomain: "fixture", startedAt: 1, kind: "interactive" },
      generationProof: "fixture-writer", conversationId: "conversation_external", cwd: "/fixture/worktrees/external-session", startedAt: Date.UTC(2026, 9, 15, 9, 30) }, UK ? "uk" : "en");
    Object.assign(seatRounds[0]!, form, { source: { conversationId: null }, nativeAssociationState: "pending" });
    seatRounds.splice(1); delete protoRounds["t-search"];
  }
  if (DECISIONS === "undelivered") {
    for (const [index, round] of [...seatRounds, ...Object.values(protoRounds).flat()].entries()) {
      round.decision = { chosen: [], answers: (round.questions ?? []).map(question => ({ questionId: question.id, options: [0] })),
        comment: L("Keep the recommended answer; it is already saved.", "Залиште рекомендовану відповідь; її вже збережено."), at: iso(MIN),
        delivery: { state: (["pending", "uncertain", "failed"] as const)[index % 3]!, phase: "attention", retryable: true } };
    }
  }
  if (DECISIONS === "answered") {
    const held = seatRounds[0]!;
    held.decision = { chosen: [], answers: [{ questionId: "place", options: [0] }, { questionId: "deploy", options: [0] }], comment: "", at: iso(MIN), delivery: { state: "sent", retryable: false } };
  }
  if (DECISIONS?.startsWith("forge-connect")) {
    const privateApp = DECISIONS === "forge-connect-private", permissions = DECISIONS === "forge-connect-permissions";
    const row: AppConnectRow = { kind: "request", key: "example-owner/example-repo", requestId: "fixture-connect", repository: "example-owner/example-repo",
      project: PROJECT, conversationId: "conversation_fixture", permissions: permissions ? { issues: "write", metadata: "read" } : { contents: "write", pull_requests: "write", metadata: "read" },
      ownRepository: true, absentAtRequest: !permissions, createdAt: 0, expiresAt: 86_400_000, nextAt: 30_000, checks: 1, repositoryId: 1,
      state: permissions ? "missing_permissions" : "awaiting_click",
      discovery: { context: { appId: 1, slug: "example-app", accountId: 2, accountType: "users", settingsUrl: "https://github.com/settings/apps/example-app", prerequisite: privateApp ? "app_private" : "none" },
        covered: permissions, installationId: permissions ? 3 : null, installationUrl: permissions ? "https://github.com/settings/installations/3" : null,
        missingPermissions: permissions ? ["issues"] : [], missingAppPermissions: permissions ? ["issues"] : [], pending: false } };
    const form = appConnectForm(row, UK ? "uk" : "en");
    Object.assign(seatRounds[0]!, { title: form.title, questions: form.questions });
    seatRounds.splice(1);
    for (const task of Object.keys(protoRounds)) delete protoRounds[task];
  }
  protoPublish();
  Object.assign(window, { decisionPosts });
}
if (REPORT_PREVIEW) {
  seatRounds.push({ id: REPORT_FORM_ID, taskId: null, project: PROJECT, createdAt: iso(40), source: { conversationId: orchestrator.conversationId ?? null }, variants: [],
    ...issueReportApprovalForm({ digest: REPORT_PREVIEW_DIGEST, title: REPORT_PREVIEW_TITLE }, reportPreviewLanguage()) });
  Object.assign(window, { decisionPosts });
}
/* What the Viewer answers for the column: each task's waiting round with its task, then the seat's open questions. */
function fixtureDecisions() {
  const fromTasks = Object.entries(protoRounds).flatMap(([taskId, rounds]) => {
    const waiting = rounds.at(-1);
    const held = tasks.find((entry) => entry.id === taskId);
    return held ? rounds.filter(round => !protoHidden.has(round.id) && ((!round.decision && round === waiting) || round.decision?.delivery.phase === "attention"))
      .map(round => ({ ...round, taskTitle: held.text.split("\n")[0] })) : [];
  });
  return [...fromTasks, ...seatRounds.filter((round) => !protoHidden.has(round.id) && (!round.decision || round.decision.delivery.phase === "attention" || (round.nativeAssociationState && round.decision.answers?.every(answer => answer.options[0] === 1))))].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
const seatDecisionNotices = () => seatRounds.filter((round) => !protoHidden.has(round.id) && (!round.decision || round.decision.delivery.phase === "attention")).map((round) => ({ ...(round.decision ? { undelivered: true as const } : {}), id: `prototype:${round.id}`, project: PROJECT, taskId: null, reviewId: round.id, title: round.title, asks: "questions" as const, createdAt: round.createdAt, target: { kind: "seat-decision" as const, project: PROJECT, reviewId: round.id } }));
type FixtureAlbumItem = { id: string; src: string; name: string | null; ts: number; via: "read" | "named" | "pasted"; source: { key: string; conversationId: string | null; path: string; stage?: { pipelineId: string; stageId: string; attempt: number; round?: number } }; isNew: boolean };
const albumOpened = new Map<string, number>([["t-export", Date.now()]]);
const albumSource = (file: FileEntry, stage?: { pipelineId: string; stageId: string; attempt: number; round?: number }) => ({ key: file.conversationId ?? file.path, conversationId: file.conversationId ?? null, path: file.path, ...(stage ? { stage } : {}) });
let albumCache: Record<string, Omit<FixtureAlbumItem, "isNew">[]> | null = null;
function albumItems(): Record<string, Omit<FixtureAlbumItem, "isNew">[]> {
  if (albumCache) return albumCache;
  const verify = albumSource(searchVer2, { pipelineId: "p-search", stageId: "verify", attempt: 2 });
  const review = albumSource(searchRev, { pipelineId: "p-search", stageId: "review", attempt: 1, round: 2 });
  const implement = albumSource(searchImpl2, { pipelineId: "p-search", stageId: "implement", attempt: 2 });
  const minutes = (n: number) => Date.now() - n * 60_000;
  albumCache = {
    "t-search": [
      { id: "a1", src: mockRender(1440, 900, 212, "search · after swap · 1440"), name: "after-swap-1440.png", ts: minutes(2), via: "named", source: verify },
      { id: "a2", src: mockRender(390, 844, 212, "phone · 390", true), name: "after-swap-phone-390.png", ts: minutes(3), via: "named", source: verify },
      { id: "a3", src: mockRender(1280, 260, 28, "empty results banner, very wide strip"), name: "results-empty-banner-wide-strip-with-a-long-file-name.png", ts: minutes(9), via: "read", source: verify },
      { id: "a4", src: mockRender(1440, 900, 150, "review · warm-up gate"), name: "warmup-gate-before.png", ts: minutes(41), via: "read", source: review },
      { id: "a5", src: mockRender(1440, 900, 150, "review · after"), name: "warmup-gate-after.png", ts: minutes(43), via: "read", source: review },
      { id: "a6", src: mockRender(96, 96, 340, "x"), name: null, ts: minutes(70), via: "pasted", source: implement },
      { id: "a7", src: mockRender(1024, 768, 260, "implement · index"), name: "index-live-1024.png", ts: minutes(75), via: "named", source: implement },
    ],
    "t-export": [
      { id: "e1", src: mockRender(1440, 900, 40, "export presets"), name: "presets.png", ts: minutes(20), via: "named", source: albumSource(exportImpl) },
    ],
  };
  return albumCache;
}
function albumPage(taskId: string) {
  const items = [...(albumItems()[taskId] ?? [])].sort((a, b) => b.ts - a.ts);
  const lastOpenedAt = albumOpened.get(taskId) ?? Date.now() - 30 * 60_000;
  const marked = items.map((item) => ({ ...item, isNew: item.ts > lastOpenedAt }));
  return { items: marked, total: marked.length, nextCursor: null, indexing: false, lastOpenedAt, newCount: marked.filter((item) => item.isNew).length };
}

/* The engine's stage digest (`stageDigest`) is a SHA-256 the server computes;
   this page has no server, so its route answers an opaque stand-in over the
   same canonical fields. The board only ever hands a digest back. */
function fixtureStageDigest(stage: Pipeline["stages"][number]): string {
  const canonical = JSON.stringify({
    "prompt": stage.prompt,
    account: typeof stage.account === "string" && stage.account.trim() ? stage.account.trim() : null,
    role: stage.role ? { roleId: stage.role.roleId, params: stage.role.params ?? null } : null,
    runtime: { engine: stage.effectiveRole.engine, model: stage.effectiveRole.model ?? null, effort: stage.effectiveRole.effort ?? null, access: stage.effectiveRole.access ?? null },
  });
  let hex = "";
  for (let seed = 0; seed < 8; seed += 1) {
    let hash = 0x811c9dc5 ^ seed;
    for (let index = 0; index < canonical.length; index += 1) hash = Math.imul(hash ^ canonical.charCodeAt(index), 0x01000193);
    hex += (hash >>> 0).toString(16).padStart(8, "0");
  }
  return hex;
}

/* The links go through the board's own resolver, over an invented forge
   cache: the same rules and the same shapes `/api/files` answers with. */
function fixtureWorkLinks(): FilesWorkLinks {
  const repository = "acme/atlas";
  const pr = (number: number, head: string, state: CachedPullRequest["state"], closes: number[] = [], openedAgo = 7 * 60): CachedPullRequest => ({
    number, url: `https://github.com/${repository}/pull/${number}`, headRefName: head, createdAt: iso(openedAgo * MIN), state, closes, checkedAt: iso(2 * MIN),
  });
  const prs = [
    pr(2201, "pipeline/p-many-pills", "open", [2059, 2060]),
    pr(2188, "fix/shared-pill-head", "merged"),
    pr(2170, "pipeline/p-many-collapse", "closed"),
    /* Opened inside its lane's lifetime, which ended 26 hours ago. */
    pr(2150, "pipeline/p-many-report", "merged", [2045], 27 * 60),
    pr(2190, "pipeline/p-search", "open", [2044]),
    /* The lane the phone's queue opens: three chips beside the attach link. */
    pr(2195, "pipeline/p-links", "draft", [2046, 2047]),
    pr(1996, "pipeline/p-md-accept", "open", [1990]),
    pr(2031, "pipeline/p-review-spent", "open", [2030]),
    pr(2204, "pipeline/p-many-drawers", "draft"),
    pr(2207, "pipeline/p-upload", "open", [2061]),
    pr(2212, "pipeline/p-many-loop", "open"),
    pr(2231, "pipeline/p-finish-marked", "open"),
    pr(2240, "pipeline/p-finish-hold", "merged"),
    pr(2242, "pipeline/p-finish-other", "open"),
    pr(2236, "pipeline/p-finish-done", "merged"),
    /* Calm task cards: the PR each lane's chain row ends on. */
    pr(2301, "pipeline/p-calm-commit", "open", [], 60),
    pr(2302, "pipeline/p-calm-merge", "open", [], 150),
    pr(2305, "pipeline/p-calm-run", "draft", [], 10),
    pr(2307, "pipeline/p-calm-done", "merged", [], 200),
    pr(2308, "pipeline/p-calm-long-b", "open", [], 280),
    pr(2309, "pipeline/p-calm-cleared", "closed", [], 240),
  ];
  const view: ForgeRepositoryView = {
    canonical: repository,
    completeSince: iso(24 * 60 * MIN),
    pr: (number) => prs.find((entry) => entry.number === number),
    byHead: (head) => prs.filter((entry) => entry.headRefName === head),
    isIssue: (number) => number === 2044,
  };
  const cache: ForgeCacheView = { repository: (name) => (name === repository ? view : null) };
  const delivered = (lane: Pipeline) => ({
    ...lane,
    delivery: { target: { repository: PROJECT, remote: `https://github.com/${repository}.git`, branch: `refs/heads/${lane.id === "p-many-pill" || lane.id === "p-many-collapse" ? "fix/shared-pill-head" : lane.branch}` } },
  } as Pipeline);
  const out: FilesWorkLinks = { pipelines: {}, tasks: {} };
  const byTask = new Map<string, ResolvedWorkLinks[]>();
  for (const lane of pipelines) {
    const resolved = resolvePipelineLinks(delivered(lane), repository, cache);
    if (resolved.links.length || resolved.noPr) out.pipelines[lane.id] = resolved;
    for (const taskId of lane.taskIds) byTask.set(taskId, [...(byTask.get(taskId) ?? []), resolved]);
  }
  for (const entry of tasks) {
    const own = entry.id === "t-longtitle" ? { workLinks: [{ repository, number: 2210, kind: "pr" as const, addedAt: iso(MIN), addedBy: "operator" as const }] } : {};
    const numberedHold = (entry.hold?.kind === "pr" || entry.hold?.kind === "issue") && /^\d+$/.test(entry.hold.ref ?? "");
    const resolved = resolveTaskLinks(own, byTask.get(entry.id) ?? [], cache, numberedHold ? repository : null);
    if (resolved.links.length || (numberedHold && resolved.repository)) out.tasks[entry.id] = resolved;
  }
  return out;
}
const workLinks = WORK_LINKS || CPU_QUEUE || SCENARIO === "task-motion" || CALM ? fixtureWorkLinks() : null;

/* The «Needs you» filter's board. Six tasks: `t-nf-ask` holds a conversation
   that asks a question, `t-nf-lane` a lane parked on a decision, `t-nf-cleared`
   a lane whose decision the operator already dismissed (it no longer waits),
   and `t-nf-run` and `t-nf-idle` wait on no one. `t-nf-wall` is finished and
   holds only conversations from outside this board, folded into one line
   (#2459), in a column that starts narrow. */
const needsFiles: FileEntry[] = [];
const needsAdd = (file: FileEntry) => { needsFiles.push(file); return file; };
const nfAsk = needsAdd(conversation("nf-ask", "Which export presets should ship first?", NEEDS_NOTHING ? { mtime: now - 20 * MIN } : {
  mtime: now - 9 * MIN, lastTurn: { startedAt: (now - 14 * MIN) * 1_000, endedAt: (now - 10 * MIN) * 1_000 },
  pendingQuestion: { kind: "question", toolUseId: "tool-nf-ask", transcriptPath: "/repo/nf-ask.jsonl", pid: 1, askedAt: iso(9 * MIN), questions: [{ question: "Which export presets should ship first?", header: "Presets", multiSelect: false, options: [] }] },
}));
const nfLaneBuild = needsAdd(conversation("nf-lane-build", "Reconciling the ledger export", working({ plan: { current: "Reconciling the ledger export" } })));
const nfClearedBuild = needsAdd(conversation("nf-cleared-build", "Rotating the search alias", { mtime: now - 40 * MIN }));
const nfRun = needsAdd(conversation("nf-run", "Writing the migration notes", working({ plan: { current: "Writing the migration notes" } })));
const nfIdle = needsAdd(conversation("nf-idle", "Listing every export toggle", { mtime: now - 2 * 60 * MIN, engine: "codex", model: "gpt-5.6" }));
const needsLane = (id: string, title: string, taskId: string, member: FileEntry, over: Record<string, unknown> = {}) => pipeline(id, title, taskId, "needs_decision",
  [stage("implement", "builder", "review"), stage("review", "reviewer", null)],
  [{ stageId: "implement", attempts: [attempt(1, "failed", member, { startedAt: iso(50 * MIN), completedAt: iso(30 * MIN), verdict: { status: "fail", findings: ["The export drops the last row."] } })] }],
  { stageId: "implement", state: "needs_decision", input: null, activatedBy: null }, { createdAt: iso(120 * MIN), ...over });
const needsPipelines: Pipeline[] = NEEDS_NOTHING ? [] : [
  needsLane("p-nf-lane", "Reconcile the ledger export", "t-nf-lane", nfLaneBuild),
  needsLane("p-nf-cleared", "Rotate the search alias", "t-nf-cleared", nfClearedBuild, { dismissedAt: iso(5 * MIN), dismissedBy: { kind: "operator", surface: "desktop" } }),
];
const needsTasks: BoardTask[] = [
  task("t-nf-ask", "assigned", L("Choose the export presets", "Обрати набір пресетів експорту"), L("Three presets and one advanced drawer.", "Три пресети і одна розширена шухляда."), 9 * MIN, [nfAsk]),
  task("t-nf-lane", "assigned", L("Reconcile the ledger export", "Звірити експорт книги"), L("The export drops its last row.", "Експорт губить останній рядок."), 30 * MIN, [nfLaneBuild]),
  task("t-nf-cleared", "assigned", L("Rotate the search alias", "Перемкнути псевдонім пошуку"), L("Waits for the warm-up query to return.", "Чекає, поки повернеться прогрівальний запит."), 40 * MIN, [nfClearedBuild]),
  task("t-nf-run", "assigned", L("Write the migration notes", "Написати нотатки про міграцію"), L("A draft for the release page.", "Чернетка для сторінки релізу."), 5 * MIN, [nfRun]),
  task("t-nf-idle", "assigned", L("List every export toggle", "Перелічити всі перемикачі експорту"), L("One row per toggle, with its default.", "Один рядок на перемикач, зі значенням за замовчуванням."), 2 * 60 * MIN, [nfIdle]),
  task("t-nf-wall", "done", L("Retire the old export presets", "Прибрати старі пресети експорту"), "", 200 * MIN, [], {
    assignments: wallRows("nf", 12) as unknown as BoardTask["assignments"],
  } as Partial<BoardTask>),
];

/* The launch the page runs on a clock (`?scenario=launch-cls`). POST /api/spawn answers the receipt after the
   latency a real launch has; /api/files then shows the `spawn:` projection, and from the adoption on the
   scanned transcript, whose rows arrive on the timeline below. */
const SEAT_TITLE = "Orchestrator for atlas";
const launchRun = {
  launchId: "launch-cls", conversationId: "conversation_launch-cls", path: "/repo/launch-cls.jsonl",
  startedAt: 0, prompt: "", title: "Claude", engine: "claude", model: "haiku", effort: "low", clientAttemptId: null as string | null,
  /* The card whose own «+ Agent» opened the draft, when one did. */
  taskId: null as string | null,
  /* The account the launch asked for, which the spawn record carries as the product's does. */
  accountId: null as string | null,
  /* How many pictures the first message carried, which the server projects beside its words. */
  images: 0,
  requests: [] as Record<string, unknown>[],
};
/* The new-agent frames read the pane between the press and the receipt, so that scenario holds the receipt longer. */
const LAUNCH_HOLD_MS = NEW_AGENT ? 1_500 : 0;
const LAUNCH_RECEIPT_MS = 700 + LAUNCH_HOLD_MS;
const LAUNCH_ADOPT_MS = 2_400 + LAUNCH_HOLD_MS;
const LAUNCH_END_MS = 10_800 + LAUNCH_HOLD_MS;
const launchTimeline: Array<{ at: number; lines: (stamp: (ms: number) => number) => string[] }> = [
  { at: 3_000, lines: (at) => tool(at(3_000), "toolu_launch_ls", "Bash", { command: "ls", description: "List the project" }).slice(0, 1) },
  { at: 3_400, lines: (at) => tool(at(3_000), "toolu_launch_ls", "Bash", { command: "ls", description: "List the project" }).slice(1) },
  { at: 4_300, lines: (at) => [said(at(4_300), "Looking at the project files first.")] },
  { at: 5_200, lines: (at) => tool(at(5_200), "toolu_launch_read", "Read", { file_path: "README.md" }).slice(0, 1) },
  { at: 5_700, lines: (at) => tool(at(5_200), "toolu_launch_read", "Read", { file_path: "README.md" }).slice(1) },
  { at: 7_000, lines: (at) => [said(at(7_000), "The project has three parts:\n\n- the server, which owns the state\n- the web board, which reads it\n- the scripts that drive both\n\nNothing needs changing yet.")] },
  { at: 9_400, lines: (at) => [said(at(9_400), "Summary: the README describes the layout above and points at the scripts directory for the rest.")] },
];
/* The answer of the New agent window's conversation. */
const windowTimeline: typeof launchTimeline = [
  { at: 2_600, lines: (at) => [said(at(2_600), L("I will compare the two exports row by row, then look at the code that writes them.", "Порівняю два експорти рядок за рядком, а тоді подивлюся на код, який їх пише."))] },
  { at: 2_800, lines: (at) => tool(at(2_800), "toolu_window_read", "Read", { file_path: "exports/november.csv" }) },
  { at: 3_000, lines: (at) => [said(at(3_000), L("Both files hold the same 1,204 orders. The totals differ by 0.03 because the first export rounds each row and the second rounds the sum.\n\nRounding the sum in both places makes them equal. Shall I change the first export?", "В обох файлах ті самі 1204 замовлення. Підсумки різняться на 0,03, бо перший експорт округлює кожен рядок, а другий — суму.\n\nЯкщо в обох місцях округлювати суму, вони збіжаться. Змінити перший експорт?"))] },
];
/* What a start sends of the memory, as `POST /api/spawn/context` names it: the most before the start, the ones sent after it. */
const windowRules = (role: string | null) => {
  /* `?narules=long`: rules of 150 to 300 characters, as long as the product lets a learned rule be. */
  const own = new URLSearchParams(location.search).get("narules") === "long" ? [
    L("Before the first edit, read the project's instruction files and the tests beside the code you are about to change, then write down in one line which behaviour must stay as it is.", "До першої правки прочитай інструкції проєкту й тести поруч із кодом, який збираєшся змінити, а тоді одним рядком запиши, яка поведінка має лишитися такою, як є."),
    L("When a test fails, run the same test on the base revision with the same isolation before you blame the change. Keep both results, name the command and the revision of each, and report the failing line as it was printed. A failure on both sides is noted and left alone.", "Коли тест падає, запусти його ж на базовій ревізії з такою самою ізоляцією, перш ніж винуватити зміну. Збережи обидва результати, назви команду й ревізію кожного і наведи рядок помилки таким, як його надруковано. Помилку з обох боків занотуй і не чіпай."),
    L("Describe a defect by the file, the line, the input that shows it and the result somebody expected. Leave out the history of how it was found unless it changes what has to be fixed.", "Описуючи помилку, назви файл, рядок, дані, на яких її видно, і результат, якого чекали. Історію пошуку пропусти, якщо вона не змінює того, що треба виправити."),
    L("Leave unrelated changes in the working tree alone, even when they look like mistakes. Say where they are, who would have to decide about them, and go on with the work you were asked to do. Never reset, stash or format a file that somebody else is editing at the moment.", "Не чіпай сторонніх змін у робочій копії, навіть якщо вони схожі на помилки. Скажи, де вони й хто має про них вирішити, і продовжуй доручену роботу. Ніколи не скидай, не ховай і не форматуй файл, який саме зараз редагує хтось інший."),
    L("Ask before you delete data that somebody else made. A copy, a cache and a log can each be the only record of an event, so check for a second one first and name what you found.", "Запитай, перш ніж видаляти чужі дані. Копія, кеш і журнал можуть бути єдиним записом події, тож спершу перевір, чи є другий, і назви, що знайдено."),
  ] : [
    L("Read the project's instructions before the first edit.", "Прочитай інструкції проєкту до першої правки."),
    L("Run the tests a change touches and paste the failing line into the answer.", "Запусти тести, яких торкається зміна, і встав у відповідь рядок, що впав."),
    L("Name the file and the line when you describe a defect.", "Описуючи помилку, назви файл і рядок."),
    L("Leave unrelated changes in the working tree alone.", "Не чіпай сторонніх змін у робочій копії."),
    L("Ask before deleting data somebody else made.", "Запитай, перш ніж видаляти чужі дані."),
  ];
  return Array.from({ length: role ? 14 : 23 }, (_, index) => ({ id: `r_${index}`, text: own[index % own.length]! }));
};
function launchTranscript(): string {
  if (!launchRun.startedAt) return "";
  const elapsed = Date.now() - launchRun.startedAt;
  if (elapsed < LAUNCH_ADOPT_MS) return "";
  /* A row's stamp is its own time on the clock, so the feed's times read as a turn that ran. */
  const stamp = (ms: number) => (Date.now() - (launchRun.startedAt + ms)) / 1_000;
  const rows = [asked(stamp(LAUNCH_RECEIPT_MS), launchRun.prompt)];
  for (const entry of NEW_AGENT_SEED === "window" ? windowTimeline : launchTimeline) if (elapsed >= entry.at + LAUNCH_HOLD_MS) rows.push(...entry.lines(stamp));
  return `${rows.join("\n")}\n`;
}
/* The launch's name: its first line, or for a picture with no words the title it was launched with. */
const launchName = () => launchRun.prompt.split("\n")[0] || launchRun.title.replace(/^[^·]*·\s*/, "");
/* The files and tasks the board holds at this moment of the launch. */
function launchAdvance() {
  if (!(LAUNCH_CLS || SEAT_CLS || NEW_AGENT) || !launchRun.startedAt) return;
  const elapsed = Date.now() - launchRun.startedAt;
  const nowSeconds = Date.now() / 1_000;
  for (let index = files.length - 1; index >= 0; index -= 1) if (files[index]!.conversationId === launchRun.conversationId) files.splice(index, 1);
  const adopted = elapsed >= LAUNCH_ADOPT_MS;
  const ended = elapsed >= LAUNCH_END_MS;
  const common = { model: launchRun.model, launchModel: launchRun.model, effort: launchRun.effort, fast: null, mtime: nowSeconds };
  files.push(adopted
    ? conversation("launch-cls", SEAT_CLS ? SEAT_TITLE : launchName(), {
      ...common, path: launchRun.path, size: new TextEncoder().encode(launchTranscript()).length,
      ...(ended
        ? { activity: "recent", authoritativeTurn: { state: "terminal", source: "lifecycle", terminalAt: new Date().toISOString() }, lastTurn: { startedAt: launchRun.startedAt, endedAt: Date.now() } }
        : working({ mtime: nowSeconds, lastTurn: { startedAt: launchRun.startedAt, endedAt: null } })),
    })
    : conversation("launch-cls", SEAT_CLS ? SEAT_TITLE : launchRun.title, {
      ...common, path: `spawn:${launchRun.launchId}`, size: 0, activity: "live", activityReason: "structured_spawn_starting", generation: 1,
      spawn: {
        launchId: launchRun.launchId, clientAttemptId: launchRun.clientAttemptId, accountId: launchRun.accountId, conversationId: launchRun.conversationId, generation: 1,
        state: "starting", initialMessage: "queued", retrySafe: false, error: null, prompt: launchRun.prompt, promptAt: launchRun.startedAt, promptImages: launchRun.images,
        ...(SEAT_CLS ? { mandate: { kind: "version", version: ORCHESTRATOR_PROMPT_VERSION } } : {}),
      },
    }));
  /* The seat's conversation belongs to no task. */
  if (SEAT_CLS) return;
  const assignment = {
    launchId: launchRun.launchId, clientAttemptId: launchRun.clientAttemptId, conversationId: launchRun.conversationId, path: adopted ? launchRun.path : null,
    panePid: null, state: "delivered", error: null, at: new Date(launchRun.startedAt).toISOString(),
  };
  /* A draft opened from a card launches onto that card's task. */
  const owner = launchRun.taskId ? tasks.find((entry) => entry.id === launchRun.taskId) : null;
  if (owner) {
    Object.assign(owner, {
      assignments: [...(owner.assignments ?? []).filter((entry) => entry.launchId !== launchRun.launchId), assignment],
      updatedAt: new Date().toISOString(), revision: REV(900 + Math.floor(elapsed / 1_000)),
    });
    return;
  }
  const index = tasks.findIndex((entry) => entry.id === "t-launch");
  const placeholder = {
    id: "t-launch", project: PROJECT, text: launchName(), status: "assigned", placement: "unplaced",
    origin: { kind: "launch", key: launchRun.clientAttemptId ?? launchRun.launchId, refinement: "pending" },
    assignments: [{
      launchId: launchRun.launchId, clientAttemptId: launchRun.clientAttemptId, conversationId: launchRun.conversationId, path: adopted ? launchRun.path : null,
      panePid: null, state: "delivered", error: null, at: new Date(launchRun.startedAt).toISOString(),
    }],
    createdAt: new Date(launchRun.startedAt).toISOString(), updatedAt: new Date().toISOString(), revision: REV(900 + Math.floor(elapsed / 1_000)),
  } as unknown as BoardTask;
  if (index >= 0) tasks[index] = placeholder;
  else tasks.push(placeholder);
}
/* Nothing waits on the operator, so the phone's own fallback focus has no reason to leave the launched conversation. */
/* A project created a moment ago holds nothing until its seat is made. */
if (SEAT_CLS) files.splice(0, files.length);
if (LAUNCH_CLS) for (const file of files) Object.assign(file, { waitingInput: null, pendingQuestion: null });
Object.assign(window, { launchRun });

/* The account picker's driver block (kanbanBoard.browser.test.tsx, "account chips with the weekly limit left"):
   `&accountpicker=1` gives any scenario the accounts the build's brief names. The sidebar's account line and the
   chip both name the weekly window. */
const ACCOUNT_PICKER = new URLSearchParams(location.search).has("accountpicker");
const pickerReading = (weeklyUsed: number | null, sessionUsed: number | null) => ({
  state: "fresh", checkedAt: iso(5 * MIN),
  session: sessionUsed === null ? null : { usedPercent: sessionUsed, resetsAt: resetIn(130), windowMinutes: 300 },
  weekly: weeklyUsed === null ? null : { usedPercent: weeklyUsed, resetsAt: resetIn(3 * 24 * 60 - 90), windowMinutes: 10080 },
});
const pickerRow = (id: string, label: string, plan: string, limits: ReturnType<typeof pickerReading> | null, signedOut = false) => ({
  id, label, kind: "managed", authPresent: !signedOut, loginPending: false, loginState: signedOut ? "idle" : "authenticated", deviceAuth: null,
  auth: { state: signedOut ? "signed_out" : "authenticated", plan }, limits,
});
/* `&pickeractive=team` makes the long-labelled account the Claude active one, and `&pickerdelay=<ms>` holds the
   accounts reply back, so the readings land after the chooser is open. */
const PICKER_PARAMS = new URLSearchParams(location.search);
/* `&sidebarweekly=1` (the "sidebar names each account's weekly limit" block): Claude «Main» with 77 % of its week
   and 36 % of its 5-hour window left, «Work» with a week only, «Night» with a 5-hour window only; Codex weekly
   only, as its plans report. */
const SIDEBAR_WEEKLY = PICKER_PARAMS.has("sidebarweekly");
const pickerAccounts = SIDEBAR_WEEKLY ? {
  claude: { active: "default", mutationLocked: false, migration: null, autoBalance: null, accounts: [
    pickerRow("default", "Main", "Max", pickerReading(23, 64)), pickerRow("work", "Work", "Max", pickerReading(59, null)),
    pickerRow("night", "Night", "Pro", pickerReading(null, 30)),
  ] },
  codex: { active: "default", mutationLocked: false, migration: null, autoBalance: null, accounts: [
    pickerRow("default", "Personal", "Pro", pickerReading(22, null)), pickerRow("review", "Review", "Plus", pickerReading(77, null)),
  ] },
} : {
  claude: { active: PICKER_PARAMS.get("pickeractive") ?? "default", mutationLocked: false, migration: null, autoBalance: null, accounts: [
    pickerRow("default", "Main", "Max", pickerReading(8, 5)), pickerRow("work", "Work", "Max", pickerReading(59, 44)),
    pickerRow("backup", "Backup", "Pro", pickerReading(93, 70)), pickerRow("old", "Old login", "Pro", null, true),
    pickerRow("team", "Review lanes · shared team workspace (night shift)", "Max", pickerReading(36, 12)),
  ] },
  codex: { active: "default", mutationLocked: false, migration: null, autoBalance: null, accounts: [
    pickerRow("default", "Personal", "Pro", pickerReading(22, 20)), pickerRow("review", "Review", "Plus", pickerReading(77, 51)),
    pickerRow("fresh", "Fresh", "Plus", pickerReading(null, 4)),
  ] },
};
/* The header menu's driver block (kanbanBoard.browser.test.tsx, "the header's menu, built"): `&header=1`
   hands shared memory, the key, the ping and the team to the driver, and `&member=1` signs a member in. */
const HEADER_MENU = new URLSearchParams(location.search).has("header");
const WORKER_SCENE = new URLSearchParams(location.search).get("workers");
let workerMachine = WORKER_SCENE ? 8 : 3;
/* The installation's Legatus switch (docs/design/legatus/build-plan.md, slice 9): off until the page writes it. */
let legatusSetting: { enabled: boolean; changedAt: string; changedBy: { kind: "operator" } } | null = null;
let workerProject: number | null = WORKER_SCENE === "own" || WORKER_SCENE === "over" ? 10 : null;
const workerRunning = WORKER_SCENE === "over" ? 11 : WORKER_SCENE ? 7 : 0;
const workerSource = () => workerProject === null ? "machine" : "project";
const workerAnswer = (project: string | null) => ({
  machine: { value: workerMachine, default: 3, min: 1, max: 64, source: "machine", changedAt: null, changedBy: null },
  project: project ? { key: project, value: workerProject, effective: workerProject ?? workerMachine, source: workerSource() } : null,
  running: { here: project ? workerRunning : null, machine: WORKER_SCENE ? 19 : 0 },
});
const HEADER_ROUTES = ["/api/telemetry", "/api/subscription-api-consent", "/api/memory/settings", "/api/memory/source", "/api/team", "/api/stop-all"];
/* Team workspaces (docs/design/workspaces.md §13.9): `?scenario=workspaces` is the Viewer over the rail's
   projects (`&rail=1`) on a team install; `workspaces-team` and `workspaces-page` mount the Team page's
   Workspaces tab and one workspace's page. `&member=1` signs the member in, `&ws=client|research|long|all`
   is the browser's stored choice, `&create=1` opens New workspace. The routes answer in the page. */
const WORKSPACE_PARAMS = new URLSearchParams(location.search);
/* `&keyed=1` adds projects whose keys are hashes, as the server names them: one by its name, two that nothing names. */
const KEYED_PROJECTS = WORKSPACE_PARAMS.has("keyed") ? [["1", "Harbor Board"], ["2", translate(UK ? "uk" : "en", "dash.projectUnnamed")], ["3", `${translate(UK ? "uk" : "en", "dash.projectUnnamed")} (2)`]]
  .map(([digit, displayName]) => ({ project: `repo-${digit!.repeat(32)}`, displayName: displayName!, smt: now - 20 * MIN })) : [];
const WORKSPACES = SCENARIO?.startsWith("workspaces") ? workspacesFixture({
  uk: UK,
  member: WORKSPACE_PARAMS.has("member"),
  manager: WORKSPACE_PARAMS.has("manager"),
  refuseMembership: WORKSPACE_PARAMS.has("membership-refused"),
  refuseInvite: WORKSPACE_PARAMS.has("invite-refused"),
  failMembershipReadOnce: WORKSPACE_PARAMS.has("membership-unavailable"),
  /* `&nopool=a,b` leaves those projects without an account list; `&poolrefused=a` refuses that project's pool read. */
  noAccountList: (WORKSPACE_PARAMS.get("nopool") ?? "").split(",").filter(Boolean),
  refuseAccountList: (WORKSPACE_PARAMS.get("poolrefused") ?? "").split(",").filter(Boolean),
  projects: [{ project: PROJECT, displayName: "Atlas", smt: now - 20 * MIN }, ...railCatalog.map(({ project, displayName, smt }) => ({ project, displayName, smt })), ...KEYED_PROJECTS],
  placed: { client: [LEDGER, "harbor-docs", ...KEYED_PROJECTS.slice(0, 2).map(({ project }) => project)], research: [MESH], long: [RAIL_LONG] },
}) : null;
if (WORKSPACES) {
  const chosen = WORKSPACE_PARAMS.get("ws");
  if (chosen) localStorage.setItem(WORKSPACE_STORAGE_KEY, chosen === "all" ? "all" : FIXTURE_WORKSPACE_IDS[chosen as keyof typeof FIXTURE_WORKSPACE_IDS] ?? chosen);
}
const ROLE_MEMORY = new URLSearchParams(location.search).has("rolememory");
/* The cold-link scopes: a scope pinned to one of the cold rows holds its first answer until `fail` lets it be the server's
   503, answers every later request 503 too, and serves its row once `release` opens it. Every `/api/files` URL is kept. */
const coldLink = {
  calls: [] as string[],
  released: new Set<string>(),
  heldFirst: new Map<string, () => void>(),
  fail(id: string) { this.heldFirst.get(id)?.(); this.heldFirst.delete(id); },
  release(id: string) { this.released.add(id); this.fail(id); },
};
if (COLD_LINK) (window as unknown as { __coldLink: typeof coldLink }).__coldLink = coldLink;
/* The first-run guide, variant 1 on the real components (docs/design/install-and-onboarding.md): `&firstrun=<state>` over
   `scenario=orchestrator-first&guide=installer` (the guide on a fresh install) or `scenario=orchestrator-first-walk` (the seat
   a minute after Create). It answers only the routes each state reads, with invented data: the accounts and the tools of each
   engine state, the factory role catalog, the bot (`&bot=`), the memory source with or without an orchestrator, and for the
   form states the seat's transcript, its decision with one question that cannot be skipped, and its "Needs you" notice.
   States: engines-both|claude-only|codex-only|signed-out|no-cli, orchestrator-one-press|claude-only|codex-only|no-engine,
   later-memory-before|memory-after|telegram-later, telegram-numbered, form-greeting|decisions|needs-you,
   settings-memory-before|memory-after, first-visit*, welcome-found|signed-out|nothing|codex-key,
   accounts-signing-in|several|terminal|windows.
   `first-visit*` is a first visit (docs/design/onboarding-v2.md §12.2): no agent tool, and the install notice not yet
   dismissed. `orchestrator-no-engine` has both tools installed and signed out.
   `welcome-*` is the guide's cover (§12.3) by what the computer has: an account found, programs installed and nobody
   signed in, nothing installed. `accounts-*` are the Accounts rows the engines states do not reach: a sign-in under way
   on both programs (Claude Code awaits its code, Codex shows its device code), several accounts of one program with one
   low on its limit and one waiting for a sign-in, Antigravity and Copilot signed out in their own terminals, and a
   Windows host with nothing installed.
   `accounts-install*` are the install job on those rows (§12.4), all with nothing installed: `accounts-installing` holds
   Claude Code's install at its second step; `accounts-install-failed`, `-failed-more` and `-failed-early` end the three
   programs' installs with every failure the job reports; `accounts-installed` runs a pressed install through its steps
   until the program is found; `accounts-install-command` is a Viewer in a container, which shows the command for the
   host; `accounts-install-unsupported` is a system the vendors publish no build for. Every other state with a missing
   program is a Linux host that offers Install.
   `roles-*` are the Roles step (§12.5) by who is signed in: `roles-both` (Claude, Codex and Antigravity),
   `roles-claude-only`, `roles-codex-only`, `roles-antigravity-only` and `roles-nothing`; `roles-open`, `roles-changed`
   and `roles-receipt` are Claude alone, for the driver to unfold a group, change a row and press Continue. Their
   `/api/roles` keeps what is written, as the server does. */
const FIRST_RUN = params.get("firstrun") ?? "";
const FIRST_RUN_FORM = FIRST_RUN.startsWith("form-");
const FIRST_VISIT = FIRST_RUN.startsWith("first-visit");
/* What `/api/telemetry` answers on a first visit; a write is kept. */
const firstVisitTelemetry = { enabled: true, locked: false, noticeDismissed: false, swarmRules: false };
/* The Roles step's states: Claude alone unless the state names who else is signed in. */
const FIRST_RUN_ROLES = FIRST_RUN.startsWith("roles-");
const FR_ROLES_CLAUDE_ONLY = FIRST_RUN_ROLES && !["roles-both", "roles-codex-only", "roles-antigravity-only", "roles-nothing"].includes(FIRST_RUN);
const FIRST_RUN_ENGINES: "both" | "claude-only" | "codex-only" | "signed-out" | "no-cli" | "signing-in" | "several" | "codex-key" =
  FIRST_RUN === "welcome-codex-key" ? "codex-key"
  : FIRST_RUN === "engines-claude-only" || FIRST_RUN === "orchestrator-claude-only" || FIRST_RUN === "welcome-found" || FR_ROLES_CLAUDE_ONLY ? "claude-only"
  : FIRST_RUN === "engines-codex-only" || FIRST_RUN === "orchestrator-codex-only" || FIRST_RUN === "roles-codex-only" ? "codex-only"
  : FIRST_RUN === "engines-signed-out" || FIRST_RUN === "orchestrator-no-engine" || FIRST_RUN === "welcome-signed-out" || FIRST_RUN === "roles-antigravity-only" || FIRST_RUN === "roles-nothing" ? "signed-out"
  : FIRST_RUN === "engines-no-cli" || FIRST_VISIT || FIRST_RUN === "welcome-nothing" || FIRST_RUN === "accounts-windows" || FIRST_RUN.startsWith("accounts-install") ? "no-cli"
  : FIRST_RUN === "accounts-signing-in" ? "signing-in" : FIRST_RUN === "accounts-several" ? "several" : "both";
/* The states that are about the agent programs themselves: the welcome, the Accounts rows, and a first visit. */
const FIRST_RUN_WELCOME = FIRST_RUN.startsWith("welcome-");
const FIRST_RUN_PROGRAMS = FIRST_VISIT || FIRST_RUN_WELCOME || FIRST_RUN_ROLES || FIRST_RUN.startsWith("engines-") || FIRST_RUN.startsWith("accounts-") || FIRST_RUN === "orchestrator-no-engine";
/* Antigravity beside them: not installed where nothing is, signed out where the state is about its terminal or about
   sign-ins under way, and signed in elsewhere. */
const FIRST_RUN_AGY: { cli: "found" | "missing"; accounts: { auth: string; plan: string | null }[] } =
  FIRST_RUN_ENGINES === "no-cli" || FIRST_RUN_ENGINES === "codex-key" ? { cli: "missing", accounts: [] }
  : ["orchestrator-no-engine", "welcome-signed-out", "accounts-terminal", "engines-signed-out", "accounts-signing-in", "roles-codex-only", "roles-nothing"].includes(FIRST_RUN) ? { cli: "found", accounts: [{ auth: "signed_out", plan: null }] }
  : FIRST_RUN === "welcome-found" || FIRST_RUN === "engines-claude-only" || FR_ROLES_CLAUDE_ONLY ? { cli: "missing", accounts: [] }
  : { cli: "found", accounts: [{ auth: "signed_in", plan: "Google AI Pro" }] };
/* Copilot: installed and signed out where the state is about its terminal sentence, signed in beside several accounts,
   not installed elsewhere. */
const FIRST_RUN_COPILOT = FIRST_RUN === "accounts-terminal" || FIRST_RUN === "engines-signed-out" ? { cli: { present: true, reason: null }, active: "", accounts: [] }
  : FIRST_RUN === "accounts-several" || FIRST_RUN === "engines-both" ? { cli: { present: true, reason: null }, active: "copilot-main", accounts: [{ id: "copilot-main", label: "Account H", kind: "managed", active: true, auth: "signed_in", user: null, loginCommand: null, login: null }] }
  : { cli: { present: false, reason: null }, active: "", accounts: [] };
/* An orchestrator exists for the memory import once the guide was reopened after Create, and on the seat's own board.
   The driver draws those states over `scenario=orchestrator-first-walk`, so the board behind the dialog carries the seat too. */
const FIRST_RUN_SEATED = FIRST_RUN_FORM || FIRST_RUN === "later-memory-after" || FIRST_RUN === "settings-memory-after";
if (FIRST_RUN) { try { sessionStorage.setItem("evidence-walk", "done"); } catch { /* opaque origin */ } }
const frNB = " ";
const frWork = L("Work", "Робочий");
const frPersonal = L("Personal", "Особистий");
const frSignedIn = (label: string, plan: string, used: number) => ({
  ...accountRow("default", label, plan, used, 180),
});
const frSignedOut = (label: string) => ({
  id: "default", label, kind: "managed", authPresent: false, loginPending: false, loginState: "idle", deviceAuth: null, auth: { state: "signed_out", plan: null }, limits: null,
});
const frEngine = (cli: "found" | "missing", accounts: unknown[]) => ({ active: "default", accounts, cli, mutationLocked: false, migration: null, autoBalance: null });
/* A sign-in under way: Claude Code's link is open and its code is awaited; Codex has handed out its device code. */
const frAwaitingCode = (label: string) => ({
  ...frSignedOut(label), loginPending: true, loginState: "pending",
  login: { operationId: "login-evidence", phase: "awaiting_code", loginUrl: "https://claude.ai/oauth/authorize?code=true&state=evidence", acceptsCode: true, deadlineAt: iso(-9 * MIN), result: null },
});
const frDeviceCode = (label: string) => ({ ...frSignedOut(label), loginPending: true, loginState: "pending", deviceAuth: { url: "https://auth.openai.com/codex/device", code: "QK7P-M2XD" } });
const frSpare = L("Spare", "Запасний");
const frStudio = L("Studio", "Студія");
const FIRST_RUN_ACCOUNTS = {
  "codex-key": { claude: frEngine("missing", []), codex: frEngine("found", [
    { ...frSignedOut(frPersonal), kind: "legacy", authPresent: true, codexApiKey: true, auth: { state: "unknown" } },
  ]) },
  "both": { claude: frEngine("found", [frSignedIn(frWork, "Max", 18)]), codex: frEngine("found", [frSignedIn(frPersonal, "Pro", 9)]) },
  "claude-only": { claude: frEngine("found", [frSignedIn(frWork, "Max", 18)]), codex: frEngine("missing", []) },
  "codex-only": { claude: frEngine("found", [frSignedOut(frWork)]), codex: frEngine("found", [frSignedIn(frPersonal, "Pro", 9)]) },
  "signed-out": { claude: frEngine("found", [frSignedOut(frWork)]), codex: frEngine("found", [frSignedOut(frPersonal)]) },
  "no-cli": { claude: frEngine("missing", []), codex: frEngine("missing", []) },
  "signing-in": { claude: frEngine("found", [frAwaitingCode(frWork)]), codex: frEngine("found", [frDeviceCode(frPersonal)]) },
  "several": {
    claude: frEngine("found", [frSignedIn(frWork, "Max", 18), accountRow("studio", frStudio, "Max", 88, 95), { ...frSignedOut(frSpare), id: "spare" }]),
    codex: frEngine("found", [frSignedIn(frPersonal, "Pro", 9), accountRow("team", frWork, "Plus", 34, 210)]),
  },
}[FIRST_RUN_ENGINES];
/* What the check learned of each installed program, as `cliInstalls` carries it: where its command was found and its
   version. A program that is not installed has neither. */
const frInstall = (found: boolean, path: string, version: string) => found ? { path, version } : { path: null, version: null };
const FIRST_RUN_INSTALLS = {
  claude: frInstall(FIRST_RUN_ACCOUNTS.claude.cli === "found", "~/.local/bin/claude", "2.1.4"),
  codex: frInstall(FIRST_RUN_ACCOUNTS.codex.cli === "found", "~/.npm-global/bin/codex", FIRST_RUN === "engines-signed-out" ? "99.0.0" : "0.170.0"),
  antigravity: frInstall(FIRST_RUN_AGY.cli === "found", "~/.local/bin/agy", "1.5.17"),
  copilot: frInstall(FIRST_RUN_COPILOT.cli.present, "~/.bun/bin/copilot", "1.0.87"),
};
/* The install job behind the Accounts rows, as `/api/accounts/install` and its poll answer it. No installer runs here:
   each state names what its jobs read as when the page opens and at the first poll after it. */
type FrInstallProgram = "claude" | "codex" | "antigravity";
type FrInstallJob = {
  operationId: string; program: FrInstallProgram; state: "running" | "succeeded" | "failed" | "canceled"; step: "download" | "install" | "check"; elapsedMs: number;
  failure: { code: string; exitCode: number | null; started: boolean } | null;
  details: { source: string; folder: string; sha256: string | null; log: string[] } | null;
};
const FR_INSTALL_OFFER = FIRST_RUN === "accounts-windows" ? { mode: "command", reason: "platform" }
  : FIRST_RUN === "accounts-install-command" ? { mode: "command", reason: "container" }
  : FIRST_RUN === "accounts-install-unsupported" ? { mode: "no_build", reason: "platform" }
  : { mode: "button", reason: null };
const FR_INSTALL_SOURCE: Record<FrInstallProgram, { source: string; folder: string }> = {
  claude: { source: "https://claude.ai/install.sh", folder: "~/.local/bin" },
  codex: { source: "@openai/codex from https://registry.npmjs.org", folder: "~/.local/bin/.delegatus-codex" },
  antigravity: { source: "https://antigravity.google/cli/install.sh", folder: "~/.local/bin" },
};
const frJob = (program: FrInstallProgram, over: Partial<FrInstallJob> = {}, log: string[] = []): FrInstallJob => ({
  operationId: `install-${program}`, program, state: "running", step: "download", elapsedMs: 400, failure: null,
  details: { ...FR_INSTALL_SOURCE[program], sha256: program === "codex" ? null : "9f2c".repeat(16), log }, ...over,
});
const frFailedJob = (program: FrInstallProgram, code: string, exitCode: number | null, started: boolean, elapsedMs: number, log: string[]): FrInstallJob =>
  frJob(program, { state: "failed", step: code === "not_found_after_install" ? "check" : started ? "install" : "download", elapsedMs, failure: { code, exitCode, started } }, log);
/* What each state's jobs become at the first poll. Until then they read as running, the way a page finds them. */
const FR_INSTALL_ENDS: Partial<Record<FrInstallProgram, FrInstallJob>> = FIRST_RUN === "accounts-installing" ? {
  claude: frJob("claude", { step: "install", elapsedMs: 12_400 }, ["Setting up Claude Code...", "Downloading Claude Code 2.1.4", "Verifying the download", "Installing into ~/.local/bin"]),
} : FIRST_RUN === "accounts-install-failed" ? {
  claude: frFailedJob("claude", "installer_failed", 3, true, 9_200, ["Setting up Claude Code...", "Downloading Claude Code 2.1.4", "tar: write error: unexpected end of file", "Installation failed"]),
  codex: frFailedJob("codex", "no_space", null, false, 300, ["delegatus: failed: 612368384 bytes free in the home folder"]),
  antigravity: frFailedJob("antigravity", "download_failed", null, false, 30_000, ["delegatus: failed: the download did not complete (TimeoutError)"]),
} : FIRST_RUN === "accounts-install-failed-more" ? {
  claude: frFailedJob("claude", "timeout", null, true, 300_000, ["Setting up Claude Code...", "Downloading Claude Code 2.1.4", "delegatus: failed: the installer ran past its time limit"]),
  codex: frFailedJob("codex", "not_found_after_install", 0, true, 41_000, ["delegatus: fetching the package", "delegatus: linking the command", "delegatus: failed: the installer finished and the program was not found"]),
  antigravity: frFailedJob("antigravity", "unsupported_platform", null, false, 100, ["delegatus: failed: no install for linux riscv64"]),
} : FIRST_RUN === "accounts-install-failed-early" ? {
  claude: frFailedJob("claude", "installer_failed", null, false, 600, ["delegatus: failed: bash could not be started"]),
  codex: frFailedJob("codex", "installer_failed", null, true, 74_000, ["delegatus: fetching the package", "delegatus: checking the version against this Delegatus", "delegatus: failed: the compatibility check failed: native queue fixture"]),
} : {};
const frInstallJobs: Partial<Record<FrInstallProgram, FrInstallJob>> = Object.fromEntries(Object.keys(FR_INSTALL_ENDS).map((program) => [program, frJob(program as FrInstallProgram)]));
/* A pressed install walks its steps poll by poll and ends with the program found. */
const FR_INSTALL_WALK: Array<Partial<FrInstallJob>> = [
  { step: "download", elapsedMs: 1_200 }, { step: "install", elapsedMs: 4_000 }, { step: "check", elapsedMs: 7_600 }, { state: "succeeded", step: "check", elapsedMs: 7_900 },
];
const frInstallWalk: Partial<Record<FrInstallProgram, number>> = {};
const frInstalledNow = new Set<FrInstallProgram>();
function firstRunInstallAnswer(path: string, method: string, init?: RequestInit): Response | null {
  if (path === "/api/accounts/install" && method === "GET") return json({ offer: FR_INSTALL_OFFER, jobs: { claude: frInstallJobs.claude ?? null, codex: frInstallJobs.codex ?? null, antigravity: frInstallJobs.antigravity ?? null } });
  if (path === "/api/accounts/install" && method === "POST") {
    const program = (JSON.parse(String(init?.body ?? "{}")) as { program: FrInstallProgram }).program;
    frInstallJobs[program] = frJob(program, { elapsedMs: 0 });
    frInstallWalk[program] = 0;
    return json({ install: frInstallJobs[program] }, 202);
  }
  const operation = /^\/api\/accounts\/install\/([^/]+)$/.exec(path)?.[1];
  if (!operation) return null;
  const held = Object.values(frInstallJobs).find((job) => job?.operationId === operation);
  if (!held) return json({ code: "not_found" }, 404);
  if (method === "DELETE") return json({ install: frInstallJobs[held.program] = { ...held, state: "canceled" } });
  const walked = frInstallWalk[held.program];
  if (walked !== undefined) {
    const next = { ...held, ...FR_INSTALL_WALK[Math.min(walked, FR_INSTALL_WALK.length - 1)] };
    frInstallWalk[held.program] = walked + 1;
    if (next.state === "succeeded") frInstalledNow.add(held.program);
    return json({ install: frInstallJobs[held.program] = next });
  }
  return json({ install: frInstallJobs[held.program] = FR_INSTALL_ENDS[held.program] ?? held });
}
/* The accounts read and its re-probe once a pressed install has ended: the program is there, with no account yet. */
function frAccountsNow() {
  const found = (program: FrInstallProgram) => frInstalledNow.has(program);
  const engine = <T extends { cli: string }>(program: FrInstallProgram, state: T) => found(program) ? { ...state, cli: "found" } : state;
  const installs = {
    ...FIRST_RUN_INSTALLS,
    ...(found("claude") ? { claude: frInstall(true, "~/.local/bin/claude", "2.1.4") } : {}),
    ...(found("codex") ? { codex: frInstall(true, "~/.local/bin/codex", "0.170.0") } : {}),
    ...(found("antigravity") ? { antigravity: frInstall(true, "~/.local/bin/agy", "1.5.17") } : {}),
  };
  return { claude: engine("claude", FIRST_RUN_ACCOUNTS.claude), codex: engine("codex", FIRST_RUN_ACCOUNTS.codex), antigravity: found("antigravity") ? "found" : FIRST_RUN_AGY.cli, installs };
}
/* The factory catalog as `GET /api/roles` answers it, so the Roles step fits what a fresh install holds. A write is
   kept the way the server keeps it: each named row takes its runtime, `null` gives a row its shipped one back, and the
   answer is the whole catalog under a new revision. */
type FrRuntime = { engine: string; model: string; effort: string };
const frRoleWrites: Record<string, FrRuntime> = {};
let frRolesRevision = 0;
const frRoles = () => ({
  schemaVersion: 2, revision: `rev-evidence-${frRolesRevision}`,
  roles: ROLE_DEFAULTS.map(role => {
    const shippedVariants = ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] as Record<string, FrRuntime> | undefined;
    const variants = shippedVariants ? Object.fromEntries(Object.entries(shippedVariants).map(([variant, config]) => [variant, frRoleWrites[`${role.id}:${variant}`] ?? config])) : undefined;
    return {
      ...role, config: frRoleWrites[role.id] ?? role.config, ...(variants ? { variants } : {}), promptPreview: role.promptScaffold,
      shipped: { config: role.config, promptScaffold: role.promptScaffold, ...(shippedVariants ? { variants: shippedVariants } : {}) },
    };
  }),
});
function frWriteRoles(body: string): Response {
  const patch = JSON.parse(body || "{}") as { expectedRevision?: string; overrides?: Record<string, { config?: FrRuntime | null; variants?: Record<string, FrRuntime | null> }> };
  if (patch.expectedRevision !== undefined && patch.expectedRevision !== `rev-evidence-${frRolesRevision}`) return json(frRoles(), 409);
  const keep = (row: string, config: FrRuntime | null) => { if (config) frRoleWrites[row] = config; else delete frRoleWrites[row]; };
  for (const [role, entry] of Object.entries(patch.overrides ?? {})) {
    if ("config" in entry) keep(role, entry.config ?? null);
    for (const [variant, config] of Object.entries(entry.variants ?? {})) keep(`${role}:${variant}`, config);
  }
  frRolesRevision += 1;
  return json(frRoles());
}
const FIRST_RUN_REVIEW_ID = `pr_${"f".repeat(32)}`;
const FIRST_RUN_TITLE = L("What should I do first?", `Що зробити спершу?`);
const frUk = (text: string) => text.replace(/(^|[\s(«])([вузіайоясВУЗІАЙОЯ])\s/g, `$1$2${frNB}`);
const FIRST_RUN_QUESTIONS: PrototypeQuestion[] = [{
  id: "first",
  text: L(
    "I read the README, the file list and the open issues of atlas. Each choice starts agents on your Claude plan; you can also write your own.",
    frUk("Я прочитав README, список файлів і відкриті задачі atlas. Кожен варіант запускає агентів на вашому плані Claude; можна й написати свій."),
  ),
  other: true,
  skippable: false,
  options: [
    { label: L("A tour of the code: how atlas is built and three things worth fixing first — one agent, read-only", frUk("Огляд коду: як побудовано atlas і три речі, які варто виправити першими — один агент, лише читання")), recommended: true },
    { label: L("Fix issue #12, CSV export drops the last row — a builder and a reviewer, then a pull request", frUk("Виправити задачу #12, експорт у CSV губить останній рядок — розробник і рев’юер, потім пул‑реквест")) },
    { label: L("Add tests for invoice totals in src/billing — a builder and a reviewer, then a pull request", frUk("Додати тести для підсумків рахунків у src/billing — розробник і рев’юер, потім пул‑реквест")) },
  ],
}];
const FIRST_RUN_GREETING = L(
  "Ready in atlas.\nTell me what you want done here. I'll turn it into tasks on the board, have agents build and review it, keep it moving and report back. New work starts when you ask; I'll suggest what could come next.",
  frUk("Готовий працювати в atlas.\nСкажіть, що тут треба зробити. Я перетворю це на задачі на дошці, агенти зроблять і перевірять роботу, я стежитиму за нею і звітуватиму. Нова робота починається, коли ви просите; я підкажу, що можна зробити далі."),
);
function firstRunSeatTranscript(): string {
  const line = (secondsAgo: number, body: Record<string, unknown>) => JSON.stringify({ timestamp: iso(secondsAgo), ...body });
  const result = { reviewId: FIRST_RUN_REVIEW_ID, taskId: null, project: "atlas", title: FIRST_RUN_TITLE, variants: 0, questions: 1, frames: 0, videos: 0 };
  return `${[
    line(150, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: FIRST_RUN_GREETING }] } }),
    line(70, { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_first_task", name: "mcp__viewer__publish_prototype_review", input: { clientRequestId: "first-task", title: FIRST_RUN_TITLE, questions: FIRST_RUN_QUESTIONS } }] } }),
    line(68, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_first_task", content: [{ type: "text", text: JSON.stringify(result, null, 2) }] }] } }),
  ].join("\n")}\n`;
}
/* No Telegram channel exists on this install: the first form's post failed for want of a relay. */
if (FIRST_RUN_FORM) seatRounds.push({ id: FIRST_RUN_REVIEW_ID, taskId: null, project: PROJECT, title: FIRST_RUN_TITLE, createdAt: iso(68), source: { conversationId: orchestrator.conversationId ?? null }, variants: [],
  questions: FIRST_RUN_QUESTIONS, telegramPost: { key: "first-run", state: "failed", reason: "no_relay", at: iso(68) } });
/* What the routes behind the guide answer for a first-run state; null falls through to the board fixture. */
function firstRunAnswer(url: URL, method: string, init?: RequestInit): Response | null {
  const path = url.pathname;
  if (path === "/api/onboarding" && !FIRST_RUN_FORM) {
    /* Once an orchestrator exists, the guide's four steps are settled: the numbers turn into ticks. */
    const steps = FIRST_RUN_SEATED ? { engines: "done", agents: "done", project: "done", orchestrator: "done" } : {};
    const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, steps, lastHealth: null, walk: "done" };
    return json(method === "PUT" ? { marker } : { marker, legacyState: false, seatTickCheckMinutes: 5, hostPlatform: FIRST_RUN === "accounts-windows" ? "win32" : "linux" });
  }
  /* Antigravity is answered for the states that are about the programs; the others keep the page's own answer. */
  if (path === "/api/accounts/antigravity" && FIRST_RUN_PROGRAMS) return json(frInstalledNow.has("antigravity") ? { cli: "found", accounts: [{ auth: "signed_out", plan: null }] } : FIRST_RUN_AGY);
  if (path === "/api/telemetry" && FIRST_VISIT) {
    if (method === "PUT") Object.assign(firstVisitTelemetry, JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return json(firstVisitTelemetry);
  }
  if (FIRST_RUN_PROGRAMS) {
    const install = firstRunInstallAnswer(path, method, init);
    if (install) return install;
  }
  if (path === "/api/accounts" && method === "GET") { const now = frAccountsNow(); return json({ claude: now.claude, codex: now.codex, cliInstalls: now.installs }); }
  if (path === "/api/accounts/cli") { const now = frAccountsNow(); return json({ claude: now.claude.cli, codex: now.codex.cli, ...(FIRST_RUN_PROGRAMS ? { antigravity: now.antigravity } : {}), cliInstalls: now.installs }); }
  if (path === "/api/accounts/copilot" && method === "GET") return json(FIRST_RUN_COPILOT);
  if (path === "/api/roles") return method === "PUT" ? frWriteRoles(String(init?.body ?? "")) : json(frRoles());
  if (path === "/api/telegram/bot") return json({ bot: TELEGRAM_BOT_STATUS });
  if (path === "/api/memory/source") return json({ choice: null, phase: null, orchestrator: FIRST_RUN_SEATED });
  /* Shared memory on the same Settings page: a fresh install with it off. */
  if (path === "/api/memory/settings" && method === "GET") return json({ enabled: false, reasons: ["projectOff", "noKey"], keySource: null, capUsd: 5, spentUsd: 0, month: "2026-11", counts: { decisions: 0, delivered: 0, skipped: 0, failed: 0, noCandidates: 0, noMatches: 0, prepared: 0 } });
  return null;
}
/* The one request that leaves the page: the evidence server draws task icons from lucide (#2102). */
const serverFetch = window.fetch.bind(window);
const SPEED_PARAMS_FETCH = new URLSearchParams(location.search);
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  if (SETTINGS_SCENE) {
    const asked = new URL(input instanceof Request ? input.url : String(input), location.href);
    const answer = await settingsEvidenceRoute(asked, input instanceof Request ? input.method : init?.method ?? "GET", init);
    if (answer) return answer;
  }
  const url = new URL(String(input), location.origin);
  if (url.pathname === "/api/activity/year") return serverFetch(input, init);
  if (CLOUD_PAIR && (url.pathname === "/api/logs" || url.pathname.endsWith("/transcript"))) return serverFetch(input, init);
  if (SCENARIO === "accepted-creation" && (url.pathname.startsWith("/api/pipelines") || url.pathname.startsWith("/fixture/")
    || ["/api/files", "/api/team", "/api/tasks", "/api/tasks/accepted-control-task"].includes(url.pathname))) return serverFetch(input, init);
  // The driver supplies the real server projection for the liveness case, and the task summary case's records.
  if (["stale-working", "finished-work", "task-summary", "board-timeline"].includes(new URLSearchParams(location.search).get("scenario") ?? "")
    && ["/api/files", "/api/tasks", "/api/board/work-time", "/api/pipelines/summary-lane"].includes(url.pathname)) return serverFetch(input, init);

  /* The project-names case answers with a real scan, so the board, its seat and its lists come from there too. */
  if (SCENARIO === "project-names" && ["/api/files", "/api/tasks", "/api/conversations", "/api/orchestrator/seat"].includes(url.pathname)) return serverFetch(input, init);
  if (SCENARIO === "spend-credits" && url.pathname.startsWith("/api/accounts")) return serverFetch(input, init);
  if (SCENARIO === "account-row" && /^\/api\/(?:accounts|transfer\/accounts|account-project-bindings|limits\/history)/.test(url.pathname)) return serverFetch(input, init);
  if (SECRETS && url.pathname.startsWith("/api/secret-requests/")) return serverFetch(input, init);
  const method = (init?.method ?? "GET").toUpperCase();
  // #4273's rendered driver owns the board window, the seat reads and the
  // transcript feed, so its loading/opened/missing states come from its response map.
  // `seat-driver=host-gone` hands the gone-host replacement case the same reads, plus the
  // runtime snapshot that confirms the host gone and the rotate route whose requests it counts.
  const seatDriver = SCENARIO === "seat-head" ? params.get("seat-driver") : null;
  if ((seatDriver === "1" || seatDriver === "host-gone")
    && (["/api/files", "/api/logs"].includes(url.pathname) || url.pathname.startsWith("/api/orchestrator/seat")
      || (seatDriver === "host-gone" && ["/api/orchestrator/rotate", "/api/runtime/snapshot"].includes(url.pathname)))) {
    return serverFetch(url.pathname + url.search, init);
  }
  if (FIRST_RUN) {
    const answered = firstRunAnswer(url, method, init);
    if (answered) return answered;
  }
  /* `&background=1`: the driver answers the System snapshot and the disk cleaner's switch. */
  if (new URLSearchParams(location.search).has("background") && ["/api/resources", "/api/operator/settings"].includes(url.pathname)) {
    return serverFetch(url.pathname + url.search, init);
  }
  if (holdPanels && url.pathname === "/api/artifact") {
    const name = url.searchParams.get("path")!.split("/").pop()!;
    return url.searchParams.has("mode")
      ? json({ name, kind: "text", mime: "text/plain", size: name.length, etag: '"fixture"' })
      : new Response(name, { headers: { etag: '"fixture"' } });
  }
  if (MADE_FILES && (url.pathname.startsWith("/api/artifact") || /^\/api\/pipelines\/p-stop-once(?:\/changes)?$/.test(url.pathname)
    || /^\/api\/tasks\/t-stop-once\/(?:files(?:\/content)?|album)$/.test(url.pathname))) return serverFetch(url.pathname + url.search, init);
  /* The lane review case answers this from the driver's own server, through
     the real route handler over a real repository (docs/design/lane-diff-comments.md). */
  if (new URLSearchParams(location.search).has("laneReview")
    && /^\/api\/pipelines\/[^/]+\/changes$/.test(url.pathname)) {
    return serverFetch(url.pathname + url.search, init);
  }
  /* The task album's Files view reads the driver's own server: real route handlers over a real repository. */
  if (ALBUM && /^\/api\/tasks\/[^/]+\/files(?:\/content)?$/.test(url.pathname)) return serverFetch(url.pathname + url.search, init);
  if (WORKSPACES) {
    const answered = await WORKSPACES.answer(url, init);
    if (answered) return answered;
  }
  if (PIPELINE_LINK && url.pathname === "/api/pipelines/preflight") return json({ ok: true, repoDir: "/project", gitCommonDir: "/project/.git", worktreeParent: "/" });
  if (PIPELINE_LINK && url.pathname === "/api/pipelines/source") return linkSourceAnswer(String(JSON.parse(String(init?.body)).link));
  if ((PIPELINE_INIT || SCENARIO === "retired-review") && url.pathname === "/api/pipelines/preflight") return PIPELINE_INIT === "refused"
    ? new Response(JSON.stringify({ error: "initialization refused for the Delegatus state directory", code: "initialization_refused", path: "/project" }), { status: 403 })
    : json({ ok: true, repoDir: "/project", gitCommonDir: "/project/.git", worktreeParent: "/" });
  if ((WORKER_SCENE || INSTALLER_GUIDE) && url.pathname === "/api/operator/settings") {
    if (method === "GET" && document.documentElement.hasAttribute("data-fail-legatus-reads")) {
      return Response.json({}, { status: 503 });
    }
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { legatusEnabled?: unknown };
      if (typeof body.legatusEnabled === "boolean") legatusSetting = { enabled: body.legatusEnabled, changedAt: iso(0), changedBy: { kind: "operator" } };
    }
    /* The guide's language comes from the page; only the worker scene names one here. */
    const locale = WORKER_SCENE ? { value: new URLSearchParams(location.search).get("lang") ?? "en", source: "chosen", changedAt: iso(0) } : null;
    return json({ ok: true, locale, timeZone: null, legatus: legatusSetting });
  }
  if (url.pathname === "/api/operator/worker-limit") {
    let project = url.searchParams.get("project");
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body));
      document.documentElement.dataset.workerConfirmation = JSON.stringify(body);
      if (body.project) { project = body.project; workerProject = body.value; }
      else workerMachine = body.value ?? 3;
    }
    return json(workerAnswer(project));
  }
  // Seat failure evidence supplies the seat read and locale through the driver.
  if (new URLSearchParams(location.search).has("seatfailure")
    && ["/api/orchestrator/seat", "/api/orchestrator/seat/status", "/api/operator/settings"].includes(url.pathname)) {
    return serverFetch(url.pathname + url.search, init);
  }
  if (INSTALLER_GUIDE && url.pathname === "/api/onboarding") {
    const marker = { schemaVersion: 1, completedAt: null, dismissedAt: null, reason: null, steps: {}, lastHealth: null, walk: null };
    if (method === "PUT") return json({ marker: { ...marker, ...(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>), steps: {} } });
    return json({ marker, legacyState: true, seatTickCheckMinutes: 10 });
  }
  if (INSTALLER_GUIDE && url.pathname === "/api/roles") return json({ roles: [] });
  if (INSTALLER_GUIDE && url.pathname === "/api/accounts" && method === "GET") {
    return json({ ...accountsBody, claude: { ...accountsBody.claude, cli: "found" }, codex: { ...accountsBody.codex, cli: "found" } });
  }
  if (ACCOUNT_PICKER && url.pathname === "/api/accounts" && method === "GET") {
    const held = Number(PICKER_PARAMS.get("pickerdelay") ?? 0);
    if (held > 0) await new Promise((resolve) => setTimeout(resolve, held));
    return json(pickerAccounts);
  }
  if (ACCOUNT_PICKER && url.pathname === "/api/limits") {
    const engine = (row: (typeof pickerAccounts.claude.accounts)[number]) => ({ session: row.limits!.session, weekly: row.limits!.weekly, plan: row.auth.plan, capturedAt: Math.floor(Date.now() / 1000) - 300 });
    return json({
      claude: engine(pickerAccounts.claude.accounts[0]!), codex: engine(pickerAccounts.codex.accounts[0]!), claudeAccountId: "default", codexAccountId: "default",
      provenance: { claude: { source: "live", reason: null, staleSince: null }, codex: { source: "live", reason: null, staleSince: null } }, staleSince: null,
    });
  }
  if (SCENARIO === "role-defaults" && url.pathname === "/api/roles") return json({ roles: ROLE_DEFAULTS.map(role => {
    const variants = ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS];
    /* `agy=1`: the builder row is mapped to Antigravity on its longest listed model, so the table measures that engine's own labels. */
    const config = role.id === "builder" && new URLSearchParams(location.search).has("agy") ? { engine: "antigravity", model: "gpt-oss-120b-medium", effort: "high" } : role.config;
    return { ...role, config, variants, promptPreview: role.promptScaffold, shipped: { config: role.config, variants } };
  }) });
  /* A draft's stage configuration names the stage's own role in its select. */
  if (FROM_CONVERSATION && url.pathname === "/api/roles") return json({ roles: ROLE_DEFAULTS.map(role => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } })) });
  /* Ultra on the speed control (`service-tier&speed=…`): each Codex account's own tier catalog,
     Account B listing ultrafast for GPT-6.1-Sol and Account D only priority, and the in-place speed action. */
  if (SCENARIO === "service-tier" && (SPEED_PARAMS_FETCH.has("speed") || SPEED_PARAMS_FETCH.has("draft")) && url.pathname === "/api/accounts" && method === "GET") return json(accountsBody);
  if (SCENARIO === "service-tier" && url.pathname === "/api/accounts/codex/models") {
    const id = (url.searchParams.get("account") ?? "").replace("*", "") || accountsBody.codex.active;
    const row = accountsBody.codex.accounts.find((account) => account.id === id);
    if (!row) return json({ error: "Codex account was not found in the requested pool" }, 404);
    const tiers = id === "default" ? [{ id: "priority", name: "Fast" }, { id: "ultrafast", name: "Ultrafast" }] : [{ id: "priority", name: "Fast" }];
    return json({ accounts: [{ id, label: row.label, models: [{ slug: "gpt-6.1-sol", tiers }, { slug: "gpt-6.3-astra", tiers, efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] }] }] });
  }
  if (SCENARIO === "service-tier" && url.pathname === "/api/conversation-host" && method === "POST") {
    const body = JSON.parse(String(init?.body ?? "{}")) as { action?: string; serviceTier?: string };
    if (body.action === "speed") {
      const answer = new URLSearchParams(location.search).get("speedanswer");
      if (answer === "hold") await new Promise(() => {});
      /* The server's own service_tier_unavailable wording (serviceTierRefusal): several lines on a phone. */
      if (answer === "refuse") return json({ ok: false, code: "service_tier_unavailable", requestedTier: body.serviceTier, error: `no evaluated account offers serviceTier ${body.serviceTier} for model gpt-6.1-sol; evaluated pinned account "default": account "Account B" (default): gpt-6.1-sol offered: priority` }, 409);
      return json({ ok: true, operationId: "speed-fixture", requestedTier: body.serviceTier, appliedTier: body.serviceTier, echoed: true });
    }
  }
  if (SCENARIO === "service-tier" && url.pathname === "/api/roles") return json({ roles: ROLE_DEFAULTS.map(role => ({ ...role, promptPreview: role.promptScaffold, config: { ...role.config, ...(role.id === "reviewer" ? { serviceTier: "ultrafast" } : {}), ...(role.id === "builder" && PERSISTENT_PARAM ? { engine: "codex", model: "gpt-6.3-astra", effort: "persistent" } : {}) }, shipped: { config: role.config } })) });
  if (SCENARIO === "memory-settings" && ["/api/telemetry", "/api/memory/settings"].includes(url.pathname)) return serverFetch(url.pathname + url.search, init);
  if (HEADER_MENU && HEADER_ROUTES.includes(url.pathname)) return serverFetch(url.pathname + url.search, init);
  /* The installation's memory source (memory-source-switch.md §3.4): not chosen, unless the driver answers it under `&header=1`. */
  if (url.pathname === "/api/memory/source") return json({ choice: null, phase: null });
  /* «Keys» (docs/design/keys-settings.md): the driver answers the section's routes, or hands them to the real ones. */
  if ((HEADER_MENU || SCENARIO === "memory-settings" || SCENARIO === "keys") && url.pathname.startsWith("/api/keys")) return serverFetch(url.pathname + url.search, init);
  if (SCENARIO === "keys" && url.pathname === "/api/transcribe/backend") return serverFetch(url.pathname + url.search, init);
  /* What the OpenAI key serves (docs/design/openai-key-services.md): `&openai=1` hands the provider routes to the driver's real handlers. */
  if (SCENARIO === "keys" && new URLSearchParams(location.search).has("openai")
    && (url.pathname === "/api/openai-services" || url.pathname === "/api/voice-companion/settings")) return serverFetch(url.pathname + url.search, init);
  /* Role memory (docs/design/role-memory.md §3.1): `&rolememory=1` hands the rules window and the card's lesson line to the driver's real routes. */
  if (ROLE_MEMORY && (url.pathname.startsWith("/api/role-memory") || url.pathname.startsWith("/api/memory-profile"))) return serverFetch(url.pathname + url.search, init);
  if (url.pathname === "/api/task-icons") return serverFetch(url.pathname + url.search);
  /* The tick panel the notice card opens reads these two; the driver answers them. */
  if (url.pathname === "/api/board/maintenance/worktrees") return serverFetch(url.pathname, init);
  if ((TICK_CARDS || SEAT_TICK_DRIVER) && (url.pathname === "/api/monitor/seat-tick/settings" || url.pathname === "/api/roles")) return serverFetch(url.pathname + url.search, init);
  if (url.pathname.startsWith("/api/tts")) return serverFetch(url.pathname + url.search, init);
  /* The create-by-name case answers the create request from the driver's own server (docs/design/create-project-by-name.md §7). */
  if (url.pathname === "/api/projects/create") return serverFetch(url.pathname, init);
  if (url.pathname.startsWith("/api/links")) return serverFetch(url.pathname + url.search, init);
  if (OVERLAY_LINKS && url.pathname.startsWith("/api/artifact")) return serverFetch(url.pathname + url.search, init);
  if (PROTO && url.pathname === "/api/transcribe" && method === "POST") {
    /* A transcription the driver holds back, to close the review while it is awaited. */
    const held = (window as unknown as { protoTranscribeDelay?: number }).protoTranscribeDelay;
    if (held) await new Promise((resolve) => setTimeout(resolve, held));
    return json({ text: L("Take the header from the two columns and keep the dense rows of the table.", "Візьміть шапку з двох колонок і залиште щільні рядки таблиці.") });
  }
  if ((PROTO || DECISIONS) && url.pathname === "/api/attention/dismissals" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as { target: DismissalTarget; undo?: boolean; surface: "desktop" | "phone" };
    const target = body.target;
    if (target.kind === "prototype") {
      const at = new Date().toISOString();
      const by = { kind: "operator" as const, surface: body.surface };
      if (body.undo) protoHidden.delete(target.reviewId);
      else protoHidden.set(target.reviewId, { at, by });
      protoPublish();
      return json({ ok: true, at, by, undo: !!body.undo, dismissed: [target], alreadyClear: [], changed: [] });
    }
  }
  if ((DECISIONS || PROTO || REPORT_PREVIEW || FIRST_RUN_FORM) && url.pathname === "/api/projects/decisions") {
    if (method === "POST") {
      const body = JSON.parse(String(init?.body)) as { reviewId: string; answers?: PrototypeAnswer[]; comment?: string; chosen?: number[]; reject?: true; retry?: true };
      decisionPosts.push(body);
      if (protoRefusing) return protoRefusal();
      const held = [...seatRounds, ...Object.values(protoRounds).flat()].find((round) => round.id === body.reviewId);
      if (!held) return json({ error: "review not found" }, 404);
      if (body.retry && held.decision) held.decision = { ...held.decision, delivery: { state: "sent", phase: "delivered", retryable: false } };
      else held.decision = { ...(body.reject ? { rejected: true as const } : {}), chosen: body.chosen ?? [], answers: body.answers, comment: body.comment ?? "", at: new Date().toISOString(), delivery: { state: "sent", retryable: false } };
      protoPublish();
      if (held.nativeAssociationState) held.nativeAssociationState = body.answers?.every((answer: { options: number[] }) => answer.options[0] === 1) ? "approved" : "refused";
      return json({ project: PROJECT, decisions: fixtureDecisions() });
    }
    const review = url.searchParams.get("review");
    const round = review ? [...seatRounds, ...Object.values(protoRounds).flat()].find((entry) => entry.id === review) ?? null : undefined;
    return json({ project: PROJECT, decisions: fixtureDecisions(), ...(SECRETS ? { secretRequests } : {}),
      ...(round === undefined ? {} : { round }) });
  }
  if (url.pathname === "/api/prototype-reviews/telegram" && init?.method === "POST") {
    const body = JSON.parse(String(init.body)); protoTelegramPosts.push(body);
    const round = [...Object.values(protoRounds).flat(), ...seatRounds].find(r => r.id === body.reviewId);
    if (!round) return json({ error: "review not found" }, 404);
    round.telegramPost = { key: body.clientRequestId, state: "sent", at: new Date().toISOString() };
    return json({ reviewId: round.id, telegramPost: round.telegramPost });
  }
  if ((PROTO || DECISIONS) && /^\/api\/tasks\/[^/]+\/prototypes$/.test(url.pathname)) {
    const taskId = decodeURIComponent(url.pathname.split("/")[3]!);
    const rounds = protoRounds[taskId] ?? [];
    if (method === "POST") {
      const body = JSON.parse(String(init?.body)) as { reviewId: string; chosen?: number[]; comment?: string; retry?: true; reject?: true; answers?: PrototypeAnswer[]; skip?: true };
      protoPosts.push({ taskId, ...body });
      if (protoRefusing) return protoRefusal();
      /* A held save has not been written yet: the decision is recorded only once it is released. */
      await (window as unknown as { protoHeldSave?: Promise<void> }).protoHeldSave;
      const held = rounds.find((entry) => entry.id === body.reviewId);
      if (!held) return json({ error: "prototype review not found" }, 404);
      const phase = (window as unknown as { protoSavePhase?: PrototypeDeliveryPhase }).protoSavePhase;
      if (body.retry && held.decision) {
        /* A driver may queue what the next retries answer; with nothing queued a retry lands. */
        const state = (window as unknown as { protoRetryAnswers?: PrototypeDeliveryState[] }).protoRetryAnswers?.shift() ?? "sent";
        held.decision = { ...held.decision, delivery: { state, retryable: state !== "sent", ...(phase ? { phase: state === "sent" ? "delivered" as const : "delivering" as const } : {}) } };
      }
      else if (!held.decision) {
        const state = phase === "saved" || phase === "delivering" ? "pending" : protoSaveState[taskId] ?? "sent";
        held.decision = { ...(body.reject ? { rejected: true as const } : {}), ...(held.questions ? { answers: body.skip ? held.questions.map(q => ({ questionId: q.id, options: [q.options.findIndex(o => o.recommended)] })) : body.answers, ...(body.skip ? { skipped: true as const } : {}) } : {}), chosen: [...(body.chosen ?? [])].sort((a, b) => a - b), comment: body.comment ?? "", at: new Date().toISOString(), delivery: { state, retryable: state !== "sent", ...(phase ? { phase } : {}) } };
      }
      protoPublish();
    }
    return json({
      taskId, rounds: rounds.map((entry) => { const by = prototypeRoundsSuperseded(rounds).get(entry.id); return { ...entry, ...(by ? { supersededBy: by } : {}), ...(protoHidden.has(entry.id) ? { hidden: protoHidden.get(entry.id) } : {}) }; }),
      waitingReviewId: rounds.length && !protoSummary(rounds).waitingDismissal ? protoSummary(rounds).waitingReviewId : null,
      ...(rounds.length ? { summary: protoSummary(rounds) } : {}),
      ...(PROTO === "elsewhere" ? { unavailable: "another-installation" } : {}),
    });
  }
  if (SPEND && url.pathname === "/api/task-spend") return json(spendAnswer((url.searchParams.get("ids") ?? "").split(",").filter(Boolean)));
  if (ALBUM && url.pathname === "/api/task-album") {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter((id) => albumItems()[id]);
    return json({ tasks: Object.fromEntries(ids.map((id) => {
      const page = albumPage(id);
      return [id, { count: page.total, newCount: page.newCount, newestAt: page.items[0]?.ts ?? null }];
    })) });
  }
  if (ALBUM && /^\/api\/tasks\/[^/]+\/album$/.test(url.pathname)) {
    const taskId = decodeURIComponent(url.pathname.split("/")[3]!);
    if (method === "POST") {
      albumOpened.set(taskId, Date.now());
      return json({ ok: true, lastOpenedAt: Date.now() });
    }
    if (OLDER_FAILS && url.searchParams.has("cursor")) return json({ error: "album index is busy" }, 503);
    const page = albumPage(taskId);
    return json(OLDER_FAILS ? { ...page, nextCursor: "older" } : page);
  }
  if (NEW_AGENT && url.pathname === "/api/accounts" && method === "GET") {
    return json(NEW_AGENT_SEED === "signed-out" ? {
      ...accountsBody,
      claude: { ...accountsBody.claude, accounts: accountsBody.claude.accounts.map((row, index) => index === 0
        ? { ...row, authPresent: false, loginState: "signed_out", auth: { ...row.auth, state: "signed_out" } } : row) },
    } : NEW_AGENT_SEED === "copilot" ? {
      ...accountsBody,
      copilot: { active: "default", accounts: [accountRow("default", "Account H", "Pro", 22, 160), accountRow("account-k", "Account K", "Pro", 9, 190)], mutationLocked: false, migration: null, autoBalance: null },
    } : accountsBody);
  }
  if (NEW_AGENT && url.pathname === "/api/spawn" && method === "GET") {
    const images = { supported: true, reason: null, formats: ["image/png", "image/jpeg"], maxImages: 8, maxRawBytesPerImage: 5_000_000, maxEncodedBytesPerRequest: 20_000_000 };
    /* A handoff's source names its own checkout, as the route reads it from the source transcript. */
    const sourceCwd = url.searchParams.get("src") && NEW_AGENT_SEED !== "handoff-lost" ? "/repo/worktrees/export-csv" : null;
    return json({ dirs: ["/repo", "/repo/worktrees/export-csv", "/srv/atlas-docs"], cwd: sourceCwd, home: { project: "home", displayName: "home" }, spawnTransport: "structured", imageInput: { claude: images, codex: images, copilot: images } });
  }
  /* Dictation in the draft's composer: no live token, so the recording is transcribed on stop, and the
     answer is the first prompt the operator spoke. */
  if (NEW_AGENT && url.pathname === "/api/transcribe/token") return json({}, 404);
  if (NEW_AGENT && url.pathname === "/api/transcribe" && method === "POST") {
    return json({ text: L("Read the README and tell me what this project is made of", "Прочитай README і скажи, з чого складається цей проєкт") });
  }
  /* What each launch asked for, kept for the driver: this page answers its own requests, so none reaches the network. */
  if (NEW_AGENT && url.pathname === "/api/spawn" && method === "POST") launchRun.requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
  if (NEW_AGENT && url.pathname === "/api/spawn/context" && method === "POST") {
    const asked = JSON.parse(String(init?.body)) as { launchId?: string; startContext?: { role?: string | null } };
    if (!asked.launchId) { const rules = windowRules(asked.startContext?.role ?? null); return json({ rules, ceiling: rules.length }); }
    const sent = launchRun.requests.at(-1)?.startContext as { role?: string | null } | undefined;
    const rules = windowRules(sent?.role ?? null).slice(0, -2);
    return json({ rules, count: rules.length });
  }
  if (NEW_AGENT_SEED === "window-refused" && url.pathname === "/api/spawn" && method === "POST") {
    return json({ error: L("The account has reached its weekly limit. It opens again on Monday at 09:00.", "Акаунт вичерпав тижневий ліміт. Він відкриється знову в понеділок о 09:00.") }, 422);
  }
  if (NEW_AGENT_SEED === "refused" && url.pathname === "/api/spawn" && method === "POST") {
    return json({ error: L("Launch refused: /repo/worktrees/export-csv is not a checkout this account may write to.", "Запуск відхилено: /repo/worktrees/export-csv не є копією, у яку цей акаунт може писати.") }, 422);
  }
  if ((LAUNCH_CLS || NEW_AGENT) && url.pathname === "/api/spawn" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    Object.assign(launchRun, {
      taskId: typeof body.taskId === "string" ? body.taskId : null,
      accountId: NEW_AGENT && typeof body.accountId === "string" ? body.accountId : null,
      images: Array.isArray(body.images) ? body.images.length : 0,
      /* A managed account's transcripts live under its own home, which is how the conversation names its account. */
      ...(NEW_AGENT && typeof body.accountId === "string" && body.accountId !== "default" ? { path: `/repo/accounts/claude/${body.accountId}/launch-cls.jsonl` } : {}),
      startedAt: Date.now(), prompt: String(body.prompt ?? ""), title: String(body.title ?? "Claude"), engine: String(body.engine ?? "claude"),
      model: String(body.model ?? "") || "haiku", effort: String(body.effort ?? "") || "low", clientAttemptId: typeof body.clientAttemptId === "string" ? body.clientAttemptId : null,
    });
    await new Promise((resolve) => setTimeout(resolve, LAUNCH_RECEIPT_MS));
    launchAdvance();
    return json({ ok: true, launched: true, transport: "structured", state: "path-pending", target: "", launchId: launchRun.launchId, conversationId: launchRun.conversationId, initialMessage: "queued" });
  }
  /* The seat's create: the same receipt a spawn answers, after the same latency. */
  if (SEAT_CLS && url.pathname === "/api/orchestrator/seat" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    Object.assign(launchRun, {
      startedAt: Date.now(), prompt: String(body.mandate ?? ""), title: SEAT_TITLE, engine: String(body.engine ?? "claude"),
      model: String(body.model ?? "") || "opus", effort: String(body.effort ?? "") || "high", clientAttemptId: typeof body.clientRequestId === "string" ? body.clientRequestId : null,
    });
    await new Promise((resolve) => setTimeout(resolve, LAUNCH_RECEIPT_MS));
    launchAdvance();
    return json({ ok: true, launched: true, transport: "structured", state: "path-pending", target: "", launchId: launchRun.launchId, conversationId: launchRun.conversationId, initialMessage: "queued" });
  }
  if (SEAT_CLS && url.pathname === "/api/orchestrator/seat" && launchRun.startedAt && url.searchParams.get("scope") !== "all") {
    evidence.seatReads += 1;
    evidence.seatReadsByScope[url.searchParams.get("scope") === "all" ? "all" : "project"] += 1;
    const adopted = Date.now() - launchRun.startedAt >= LAUNCH_ADOPT_MS;
    const at = new Date(launchRun.startedAt).toISOString();
    return json({
      seat: {
        project: PROJECT, seatEpoch: 1, conversationId: launchRun.conversationId, path: adopted ? launchRun.path : `spawn:${launchRun.launchId}`, mandate: launchRun.prompt,
        promptVersion: ORCHESTRATOR_PROMPT_VERSION, predecessorConversationId: null, state: "active",
        intent: { clientRequestId: launchRun.clientAttemptId, mode: "spawn", launchId: launchRun.launchId, error: null }, designatedAt: at, activatedAt: at,
      },
      pending: null, lastFailure: null, exists: true, viewerMcpRegistered: true, previous: [], currentTask: null,
      all: { conversationIds: [launchRun.conversationId], paths: [launchRun.path], previous: { conversationIds: [], paths: [] } },
    });
  }
  if (SEAT_CLS && url.pathname === "/api/orchestrator/seat/status" && launchRun.startedAt) {
    return json({
      project: PROJECT, designated: true, conversationId: launchRun.conversationId, predecessorConversationId: null,
      engine: launchRun.engine, model: launchRun.model, effort: launchRun.effort, accountId: "primary", cwd: "/repo/atlas", transcriptPath: launchRun.path,
      liveness: { lifecycle: "running", hostState: "alive", silentForMs: 1_000 },
      context: null, transcriptFacts: null, rotation: { recommended: false, level: "none", reasons: [], thresholdUnknown: false },
    });
  }
  if (COLD_LINK && url.pathname === "/api/files" && method === "GET" && url.searchParams.get("view") !== "storage-health") {
    coldLink.calls.push(url.pathname + url.search);
    const pin = url.searchParams.get("path");
    const pinned = coldLinkRows.find((row) => row.conversationId === pin || row.path === pin);
    if (pinned && !coldLink.released.has(pinned.conversationId!)) {
      const first = !coldLink.calls.slice(0, -1).some((call) => call.includes(`path=${encodeURIComponent(pinned.conversationId!)}`) || call.includes(`path=${encodeURIComponent(pinned.path)}`));
      /* A held request ends with its caller, as the browser's own fetch does when the page aborts it. */
      if (first) {
        await new Promise<void>((resolve, reject) => {
          coldLink.heldFirst.set(pinned.conversationId!, resolve);
          init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
        });
      }
      return json({ error: "files projection unavailable", code: "files_projection_unavailable", reason: "expired" }, 503);
    }
    const carried = files.filter((file) => !coldLinkRows.includes(file) || file === pinned);
    return json({
      files: carried,
      projectCatalog: [{ project: PROJECT, conversations: files.length, smt: Math.max(...files.map((file) => file.mtime)) }],
      flows: [], pipelines: [], tasks: [], workflows: [], systemHealth: {},
      ...(pinned ? { pinOverlayPaths: [pinned.path] } : {}),
    });
  }
  if (url.pathname === "/api/files") {
    if (MAIN_THREAD !== null) {
      if (method === "HEAD") return new Response(null, { status: 204 });
      if (url.searchParams.get("view") === "storage-health") return json({ state: "ok", since: null, freeBytes: 1024 ** 3, registryIssues: [] });
      if (boardEdits) return boardEditResponse(init);
    }
    if (isolationStream) {
      const probe = isolationStream.fileProbe(method, url.searchParams);
      if (probe) return probe;
      const revision = isolationStream.routedRevision();
      if (revision !== null) {
        const headers = new Headers(init?.headers);
        headers.set("x-isolation-revision", String(revision));
        return serverFetch(input, { ...init, headers });
      }
    }
    if (COLD_BOARD && method === "HEAD") return new Response(null, { status: 204 });
    if (COLD_BOARD && url.searchParams.get("view") === "storage-health") return json({ state: "ok", since: null, freeBytes: 1024 ** 3, registryIssues: [] });
    launchAdvance();
    /* #1820's first run: an installation with nothing in it at all. */
    /* Nothing is working in the quiet installation: every conversation has
       an idle process and a turn that closed, nothing waits on the operator,
       and no pipeline is in flight. The projects and their tasks are the
       same ones. */
    const shown = OVERVIEW_QUIET
      ? files.map((file) => ({
        ...file,
        activity: "idle",
        proc: null,
        pid: null,
        waitingInput: null,
        pendingQuestion: null,
        authoritativeTurn: { state: "idle", source: "lifecycle", terminalAt: iso(4 * 60 * MIN) },
        lastTurn: { startedAt: (now - 5 * 60 * MIN) * 1_000, endedAt: (now - 4 * 60 * MIN) * 1_000 },
      } as unknown as FileEntry))
      : files;
    const seatOnly = ORCH_WALK ? files.filter((file) => file.path === orchestrator.path).map((file) => ({
      ...file, activity: "idle", proc: FIRST_RUN_FORM ? "running" : null, pid: FIRST_RUN_FORM ? 51_234 : null, waitingInput: null, pendingQuestion: null, plan: null,
      ...(FIRST_RUN_FORM ? { effort: "high" } : {}),
      authoritativeTurn: { state: "idle", source: "lifecycle", terminalAt: iso(MIN) },
      lastTurn: { startedAt: (now - 2 * MIN) * 1_000, endedAt: (now - MIN) * 1_000 },
    } as unknown as FileEntry)) : [];
    if (RAIL_STATE === "unreachable") return json({ error: "the catalog is unreachable in the evidence fixture" }, 503);
    if (RAIL_STATE === "loading") await new Promise(() => {});
    const scoped = OVERVIEW_EMPTY || RAIL_STATE === "empty" || TOUR_ENTRY === "empty"
      ? { files: [], projectCatalog: [], flows: [], pipelines: [], tasks: [] }
      : TOUR_ENTRY === "single" || TOUR_ENTRY === "picker"
      ? { files: [], projectCatalog: INSTALLER_PROJECTS.slice(0, TOUR_ENTRY === "single" ? 1 : 3), flows: [], pipelines: [], tasks: [] }
      : ORCH_WALK
      ? { files: seatOnly, projectCatalog: [{ project: PROJECT, conversations: 1, smt: now }], projectCwds: { [PROJECT]: "/repo/atlas" }, flows: [], pipelines: [], tasks: [] }
      : NEEDS_FILTER
      ? { files: needsFiles, projectCatalog: [{ project: PROJECT, conversations: needsFiles.length, smt: now }], flows: [], pipelines: needsPipelines, tasks: needsTasks }
      : ORCH_FIRST || (FM_SEAT && !fm.confirmed)
      ? { files: SEAT_CLS ? files : [], projectCatalog: [{ project: PROJECT, conversations: SEAT_CLS ? files.length : 0, smt: now }, ...INSTALLER_PROJECTS], projectCwds: { [PROJECT]: "/repo/atlas" }, flows: [], pipelines: [], tasks: [] }
      : {
        files: RAIL && railNames.size ? shown.map((file) => (railNames.has(file.project) ? { ...file, projectName: railNamed(file.project, file.projectName) } : file)) : shown,
        projectCatalog: [...new Set(shown.map((file) => file.project))].filter((project) => !railCatalog.some((entry) => entry.project === project)).map((project) => {
          const own = shown.filter((file) => file.project === project);
          return { project, conversations: own.length, smt: Math.max(...own.map((file) => file.mtime)) };
        }).concat(railCatalog.map((entry) => ({ ...entry, displayName: railNamed(entry.project, entry.displayName)!, ...(WORKSPACES || RAIL_TWINS ? { projectRoot: `/srv/projects/${entry.project}` } : {}) })), TELEGRAM_STEP ? [TELEGRAM_REPOSITORY] : []),
        ...(RAIL ? { crownedProjects: FLEET ? ["parts", "harbor"] : [LEDGER, "harbor-docs"], archivedProjects: [...railShelf] } : {}),
        flows: OVERVIEW_QUIET ? [] : flows,
        pipelines: OVERVIEW_QUIET ? [] : pipelines,
        tasks,
        /* The Telegram step is chosen per project, so the guide needs one with a folder; the seat's first message keeps the
           folder it had before Confirm, since a seat read keyed on another folder answers from its own older cache. */
        ...(FLEET ? { projectCwds: fleetRoots } : TELEGRAM_STEP || FM_SEAT || RAIL ? { projectCwds: { [PROJECT]: "/repo/atlas" } } : {}),
      };
    const retiredBoard = SCENARIO === "retired-review" && params.get("surface") === "direct-board"
      ? { files: [orchestrator, ...directFiles], flows: [], pipelines: [], tasks: [], conversationAliases: { "old-direct-subject": "direct-subject" },
        projectCatalog: [{ project: PROJECT, conversations: directFiles.length + 1, smt: now }] } : {};
    isolationStream?.admitCatalog(scoped.files);
    const body = JSON.stringify({ ...scoped, ...retiredBoard,
      ...(isolationStream ? { boardProtocol: 2, boardScope: "fixture.global" } : {}),
      ...((DECISIONS || REPORT_PREVIEW || FIRST_RUN_FORM) && seatDecisionNotices().length ? { seatDecisions: seatDecisionNotices() } : {}),
      ...(fleetForms.length ? { seatDecisions: fleetForms } : {}),
      ...(railForms.length ? { secretRequestNotices: railForms.map((project, index) => {
        const nth = railForms.slice(0, index).filter((other) => other === project).length;
        const id = (railCatalog.findIndex((entry) => entry.project === project) + 1) * 16 + nth;
        return { id: `sr_${id.toString(16).padStart(32, "0")}`, project, createdAt: Date.parse(iso((nth + 2) * MIN)), expiresAt: Date.parse(iso(-55 * MIN)), target: secretTarget("/workspace/report-token.txt", undefined) };
      }) } : {}),
      ...(SECRETS ? { secretRequestNotices: secretRequests.map(({ id, project, createdAt, expiresAt, destination }) => ({ id, project, createdAt, expiresAt, target: secretTarget(destination.path, destination.key) })) } : {}), workflows: [], systemHealth: { ...(new URLSearchParams(location.search).has("state-disk-full") ? { storage: { incidents: [], writes: { state: "disk-full", freeBytes: 32 * 1024 * 1024, since: "2026-10-01T12:00:00Z" } } } : {}) }, ...(workLinks ? { workLinks } : {}) });
    if (COLD_BOARD) {
      const headers = new Headers(init?.headers);
      const required = headers.get("x-llv-files-generation");
      // Carry the real bootstrap contract through the production useFiles
      // hook. Unknown padding crosses the browser persistence cap while the
      // visible board remains this fixture's ordinary board.
      const payload = JSON.stringify({ ...JSON.parse(body), readProjection: "board-summary",
        ...(new URLSearchParams(location.search).has("oversized") ? { padding: "x".repeat(26 * 1024 * 1024) } : {}) });
      const call = { required, conditional: headers.get("if-none-match"), bytes: new TextEncoder().encode(payload).byteLength, respondedAt: 0 };
      coldBoardEvidence.calls.push(call);
      if (required) { await coldBoardHold; coldBoardEvidence.refined = true; }
      call.respondedAt = performance.now();
      return new Response(payload, { headers: {
        "content-type": "application/json", etag: required ? '"refined"' : '"saved"',
        "x-llv-files-built": required ? "fixture.1.1" : "fixture.0.0",
        "x-llv-files-generation": required ? "1" : "0", "x-llv-files-target-generation": "1",
        "x-llv-files-projection-cache": required ? "miss" : "bootstrap",
      } });
    }
    if (isolationStream) {
      isolationStream.saveCatalog(body);
      return new Response(body, { headers: { "content-type":"application/json", ETag:'"isolation-1"', "x-llv-board-protocol":"2" } });
    }
    if (evidence.filesDelayMs) await new Promise((resolve) => setTimeout(resolve, evidence.filesDelayMs));
    if (MAIN_THREAD !== null) { encodeBoardEdits(body); return boardEditResponse(init); }
    if (pollTransport) return pollResponse(body, init);
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  }
  if (evidence.ask && method === "POST" && url.pathname === `/api/attention/${evidence.ask.id}`) {
    const event = JSON.parse(String(init?.body)) as AttentionEvent;
    const outcome = applyAttentionEvent(evidence.ask, event, { now: new Date() });
    evidence.askEvents.push(event.kind);
    if (!outcome.ok) return json({ error: outcome.reason, state: evidence.ask.state }, 409);
    evidence.ask = outcome.request;
    return json({ ok: true, request: evidence.ask });
  }
  if (url.pathname === "/api/attention") {
    evidence.attentionCalls.push({ url: url.pathname + url.search, method });
    if (method !== "GET") return json({ error: "unsupported in the evidence fixture" }, 400);
    const ask = evidence.ask, device = url.searchParams.get("deviceId");
    if (ask && device) {
      const entry = { request: ask, status: offerStatusForDevice(ask, device), returnAvailable: returnControlIsLive(ask, device, new Date()) };
      return json({ ok: true, rootId: "root-fixture", offer: entry.status === "actionable" || entry.status === "following" ? entry : null, live: [entry], expired: [], records: null });
    }
    if (ask) return json({ ok: true, records: null, notices: [{ id: ask.id, reason: ask.reason, target: ask.target, contextLabel: null, raisedBy: null, createdAt: ask.createdAt }] });
    const echoed = (url.searchParams.get("echoes") ?? "").split(",").filter(Boolean);
    const admitted = evidence.admitted;
    const withdrawn = echoed.filter((id) => id !== admitted?.pipeline.id).map((id) => ({ id, reason: "never-materialized" }));
    const records = admitted || withdrawn.length
      ? { pipelines: admitted ? [admitted.pipeline] : [], tasks: admitted ? [admitted.task] : [], withdrawn }
      : null;
    if (!url.searchParams.get("deviceId")) return json({ ok: true, records });
    return json({ ok: true, rootId: "root-fixture", offer: null, live: [], expired: [], records });
  }
  if (url.pathname === "/api/runtime/snapshot" && STRUCTURED) {
    if (isolationStream) isolationStream.reads.snapshots++;
    return json(structuredSnapshot());
  }
  if (url.pathname === "/api/runtime/snapshot") return json({ code: RUNTIME_PLANE_ABSENT }, 503);
  if (STRUCTURED && url.pathname === "/api/conversation-host" && method === "POST") {
    evidence.pillRequests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return json({ ok: true, structured: true });
  }
  if (url.pathname === "/api/board") {
    if (isolationStream && method === "GET") isolationStream.reads.board++;
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { mutations?: BoardMutationV1[] };
      evidence.boardMutations.push(...(body.mutations ?? []));
      if (BOARD_REFUSES && body.mutations?.some((mutation) => mutation.kind === "close")) return json({ error: "INVALID_REQUEST" }, 400);
      const reduced = applyBoardMutations(board, body.mutations ?? []);
      board = { ...reduced, schemaVersion: 1, revision: board.revision + 1, pathAliases: reduced.pathAliases ?? {} };
      return json({ ok: true, applied: true, board });
    }
    if (BOARD_HOLD) return new Promise<Response>(() => {});
    return json({ ok: true, board });
  }
  if (url.pathname === "/api/view/presence" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as { mode: string; visiblePaths: string[]; focusedPath?: string | null };
    evidence.presence.push({ mode: body.mode, visiblePaths: body.visiblePaths, focusedPath: body.focusedPath ?? null });
    return json({ ok: true, ...(SELF_UPDATE_RELOAD ? { serving: ++presenceAnswers === 1 ? "aaaaaaa" : "bbbbbbb" } : {}) });
  }
  if ((TELEGRAM_STEP || RAIL) && url.pathname === "/api/telegram/bot") return json({ bot: TELEGRAM_BOT_STATUS });
  if (RAIL && url.pathname === "/api/telegram") return json({ telegram: { phase: "disconnected", login: null, identity: null, credentialRef: null, lastHealthCheckAt: null, error: null, credentialsConfigured: true } });
  if (TELEGRAM_STEP && url.pathname === "/api/onboarding") {
    return json({ marker: { schemaVersion: 1, completedAt: iso(2 * MIN), dismissedAt: null, reason: null, steps: { engines: "done", project: "done" }, lastHealth: null, walk: "done" }, seatTickCheckMinutes: 5 });
  }
  if (RAIL && url.pathname === "/api/projects/crown") return json({ ok: true });
  /* #2187 §6: the project's merge setting, as the settings route answers it. */
  if (url.pathname === "/api/projects/settings") {
    let asked = url.searchParams.get("project") ?? PROJECT;
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { project?: string; mergeOnReview?: unknown; bridgeReports?: unknown; pipelineStageRuntime?: unknown; name?: unknown; archived?: unknown };
      evidence.settingWrites.push(body);
      if (body.pipelineStageRuntime === "local" || body.pipelineStageRuntime === "codex-cloud") {
        if (evidence.refusePipelineStageRuntime) return json({ error: "could not persist the setting" }, 500);
        evidence.pipelineStageRuntime = body.pipelineStageRuntime;
      }
      if (typeof body.mergeOnReview === "boolean") MERGE_SETTING.enabled = body.mergeOnReview;
      if (typeof body.bridgeReports === "boolean") BRIDGE_SETTING.enabled = body.bridgeReports;
      if (body.project) asked = body.project;
      /* The routes' own refusals: a member writes no name and no shelf. */
      if ((body.name !== undefined || body.archived !== undefined) && WORKSPACES && WORKSPACE_PARAMS.has("member")) return json({ error: "project access changed", code: "workspace_denied" }, 403);
      if (body.name === null || typeof body.name === "string") railNames.set(asked, typeof body.name === "string" ? body.name.trim() : null);
      if (body.archived === true) railShelf.add(asked);
      if (body.archived === false) railShelf.delete(asked);
    }
    return json({
      ok: true,
      name: railNames.get(asked) ?? null,
      archived: railShelf.has(asked),
      project: PROJECT,
      pipelineStageRuntime: evidence.pipelineStageRuntime,
      mergeOnReview: { enabled: MERGE_SETTING.enabled, changedAt: iso(24 * 60 * MIN), changedBy: "operator" },
      bridgeReports: { enabled: BRIDGE_SETTING.enabled, changedAt: iso(24 * 60 * MIN), changedBy: "operator" },
      reportTelegram: REPORT_TELEGRAM,
      reportDestination: REPORT_DESTINATION,
      postableChats: TELEGRAM_BOT === "none" ? 0 : TELEGRAM_BOT === "several" ? 2 : 1,
      reportNameSuggestion: "Atlas",
      github: "acme/atlas",
    });
  }
  if (url.pathname === "/api/orchestrator/reports") {
    if (OLDER_FAILS && url.searchParams.has("before")) return json({ error: "report log is busy" }, 503);
    const known = new Map<string, "task" | "pipeline">([
      ...tasks.map((task) => [task.id, "task"] as const),
      ...pipelines.map((pipeline) => [pipeline.id, "pipeline"] as const),
    ]);
    /* A seat created a moment ago (the walk's scene) has filed nothing yet. */
    const page = reportLogFixturePage(url, {
      project: PROJECT, github: "acme/atlas", enabled: BRIDGE_SETTING.enabled, knownCards: known, empty: REPORTS_EMPTY || ORCH_WALK,
    });
    if (REPORT_AUTHOR_LONG_ROLE && page.entries[0]) {
      page.entries[0].author = { kind: "agent", conversationId: searchImpl1.conversationId!, role: "LongCustomRole".repeat(12) };
    }
    return json(page);
  }
  if (url.pathname === "/api/tasks" && method === "GET") launchAdvance();
  if (url.pathname === "/api/tasks" && method === "GET") return json({ tasks: OVERVIEW_EMPTY || ORCH_FIRST || (FM_SEAT && !fm.confirmed) || ORCH_WALK ? [] : tasks });
  if ((ORCH_WALK || TOUR_ENTRY) && url.pathname === "/api/onboarding") {
    const existing = params.get("install") === "existing";
    const stored = sessionStorage.getItem("evidence-walk");
    const marker = {
      schemaVersion: 1, completedAt: existing ? null : iso(2 * MIN), dismissedAt: existing ? iso(2 * MIN) : null, reason: existing ? "existing-install" : null,
      steps: {}, lastHealth: null, walk: stored === "done" || stored === "skipped" ? stored : null,
    };
    if (method === "PUT") {
      const patch = JSON.parse(String(init?.body ?? "{}")) as { walk?: string };
      if (patch.walk) sessionStorage.setItem("evidence-walk", patch.walk);
      const writes = JSON.parse(sessionStorage.getItem("evidence-walk-writes") ?? "[]") as unknown[];
      sessionStorage.setItem("evidence-walk-writes", JSON.stringify([...writes, patch]));
      return json({ marker: { ...marker, walk: patch.walk ?? marker.walk } });
    }
    return json({ marker, seatTickCheckMinutes: 10 });
  }
  if (url.pathname === "/api/tasks" && method === "POST") {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    evidence.taskCreates.push(body);
    const at = new Date().toISOString();
    const created = { id: `created-${evidence.taskCreates.length}`, project: PROJECT, text: String(body.text), status: "inbox", placement: body.placement, assignments: [], createdAt: at, updatedAt: at, revision: REV(revision++) } as BoardTask;
    tasks.push(created);
    return json({ ok: true, task: created });
  }
  /* A draft pane's directory suggestions (K9a): the fixture's one checkout. */
  if (url.pathname === "/api/spawn" && method === "GET") return json({ dirs: ["/repo"], cwd: null });
  if (url.pathname.startsWith("/api/tasks/") && !url.pathname.endsWith("/assignment") && method === "PATCH") {
    const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    evidence.taskPatches.push({ id, body });
    const write = { id, startedAt: performance.now(), answeredAt: 0 };
    evidence.taskWrites.push(write);
    if (evidence.taskPatchGate) await evidence.taskPatchGate;
    await new Promise((resolve) => setTimeout(resolve, evidence.taskAnswerDelayMs));
    write.answeredAt = performance.now();
    if (evidence.refuseNextTaskPatch) {
      evidence.refuseNextTaskPatch = false;
      return json({ error: "refused by the evidence fixture" }, 500);
    }
    const index = tasks.findIndex((entry) => entry.id === id);
    if (index < 0) return json({ error: "task not found" }, 404);
    const current = tasks[index] as BoardTask & { revision: string };
    if (body.expectedRevision !== undefined && body.expectedRevision !== current.revision) return json({ error: "expectedRevision is stale", code: "TASK_REVISION_MISMATCH", field: "expectedRevision" }, 409);
    /* The route's rules for the fields the board writes (#1695 K4a). */
    const next = { ...current } as BoardTask & Record<string, unknown>;
    if (body.status) { next.status = body.status as TaskStatus; if (next.status !== "blocked") delete next.hold; }
    if (Object.hasOwn(body, "hold")) {
      next.hold = readTaskHold(body.hold, new Date().toISOString(), "operator", current.hold);
      if (next.hold) next.status = "blocked";
      if (SCENARIO === "hold-kinds" && next.hold?.kind === "resource") next.status = "inbox";
    }
    if (Object.hasOwn(body, "restoreHold")) next.hold = storedTaskHold(body.restoreHold);
    if (body.board) next.board = body.board as BoardTask["board"];
    if (typeof body.text === "string") {
      next.text = body.text;
      if (current.origin?.refinement === "pending") next.origin = { ...current.origin, refinement: "titled" };
    }
    if (body.color !== undefined) {
      if (body.color === "none") delete next.color;
      else next.color = body.color as BoardTask["color"];
    }
    /* Normal is stored as nothing, as the route stores it. */
    if (body.priority !== undefined) {
      if (body.priority === "high" || body.priority === "low") next.priority = body.priority;
      else delete next.priority;
    }
    /* The picker only ever sends a lucide name or "none" (#2102). */
    if (body.icon !== undefined) {
      if (body.icon === "none" || body.icon === null) delete next.icon;
      else next.icon = String(body.icon);
    }
    /* Agent-facing details (#1834), on the route's own terms: a string sets it,
       null or an empty string clears the field rather than leaving it empty. */
    if (body.details !== undefined) {
      const details = typeof body.details === "string" ? body.details.trim() : "";
      if (details) next.details = details;
      else delete next.details;
    }
    if (body.hide === true) {
      if (current.assignments.some((row) => row.conversationId === orchestrator.conversationId)) {
        return json({ error: "this task holds the project's orchestrator seat conversation, which stays on the board; it cannot be hidden", code: "TASK_HIDE_PROTECTED", field: "hide" }, 409);
      }
      next.groupHidden = { at: new Date().toISOString(), by: "operator", admitted: admissionSnapshot(current.assignments) };
    } else if (body.hide === false) {
      delete next.groupHidden;
    }
    const presentationOnly = Object.keys(body).every((key) => key === "color" || key === "icon" || key === "priority" || key === "hide" || key === "expectedProject" || key === "expectedRevision");
    next.updatedAt = presentationOnly ? current.updatedAt : new Date().toISOString();
    next.revision = REV(revision++);
    tasks[index] = next;
    return json({ ok: true, task: next });
  }
  if (url.pathname.startsWith("/api/tasks/") && url.pathname.endsWith("/assignment")) {
    const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    evidence.assignments.push({ method, id, body });
    const index = tasks.findIndex((entry) => entry.id === id);
    if (index < 0) return json({ error: "task not found" }, 404);
    const current = tasks[index]!;
    if (method === "POST") {
      const next = { ...current, assignments: [...current.assignments, { path: String(body.path), panePid: null, state: "handoff", error: null, at: new Date().toISOString() }], revision: REV(revision++) } as BoardTask;
      tasks[index] = next;
      return json({ ok: true, task: next });
    }
    /* «Launch did not start» dismissed: the row is kept as failed, and an
       unnamed launch placeholder with nothing else on it is done. */
    if (method === "PATCH" && DISMISS_REFUSED) return json({ error: "the launch started after all" }, 409);
    if (method === "PATCH") {
      const assignments = current.assignments.map((assignment) => (assignment.launchId === body.launchId
        ? { ...assignment, state: "failed" as const, error: "launch did not start (dismissed)", at: new Date().toISOString() }
        : assignment));
      const settled = current.origin?.refinement === "pending" && assignments.every((assignment) => assignment.state === "failed");
      const next = { ...current, assignments, ...(settled ? { status: "done" as const } : {}), revision: REV(revision++) } as BoardTask;
      tasks[index] = next;
      return json({ ok: true, task: next });
    }
    const matches = (assignment: BoardTask["assignments"][number]) => (body.conversationId ? assignment.conversationId === body.conversationId : assignment.path === body.path);
    /* A conversation whose only task this is has nowhere to go: the route's refusal. */
    if (current.assignments.filter(matches).length && !tasks.some((other) => other.id !== id && other.assignments.some(matches))) {
      return json({ error: "this task is the conversation's own membership; link the conversation to another task first or delete the task" }, 409);
    }
    const next = { ...current, assignments: current.assignments.filter((assignment) => !matches(assignment)), revision: REV(revision++) } as BoardTask;
    tasks[index] = next;
    return json({ ok: true, task: next });
  }
  /* The driver's own server answers the source preview and the draft, so a
     case can hold an answer, refuse it or lose it. A draft it answers joins
     the page's pipelines, as the store would hold it. */
  if (FROM_CONVERSATION && url.pathname === "/api/pipelines/from-conversation") {
    const answer = await serverFetch(url.pathname + url.search, init);
    const text = await answer.text();
    const body = (() => { try { return JSON.parse(text) as { pipeline?: Pipeline }; } catch { return null; } })();
    if (answer.ok && body?.pipeline && !pipelines.some((entry) => entry.id === body.pipeline!.id)) pipelines.push(body.pipeline);
    return new Response(text, { status: answer.status, headers: { "content-type": "application/json" } });
  }
  if (url.pathname.startsWith("/api/pipelines/") && url.pathname.endsWith("/checks")) {
    const answer = await cloudChecks.answer(decodeURIComponent(url.pathname.split("/")[3] ?? ""), method, url.searchParams, init?.body ? String(init.body) : null);
    return json(answer.body, answer.status);
  }
  if (url.pathname.startsWith("/api/pipelines/")) {
    const id = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    const index = pipelines.findIndex((entry) => entry.id === id);
    if (index < 0) return json({ error: "pipeline not found" }, 404);
    if (method === "GET") {
      evidence.pipelineReads.push(id);
      const read = pipelines[index]!;
      return json({ ok: true, pipeline: read, ...(LANE_QUESTION ? { revision: laneRevision(id) } : {}), stageDigests: Object.fromEntries(read.stages.map((stage) => [stage.id, fixtureStageDigest(stage)])), graphDigest: read.stages.map((stage) => `${stage.id}>${stage.next ?? ""}`).join(",") });
    }
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      evidence.pipelinePatches.push({ id, body });
      if (evidence.holdPipelinePatch) await new Promise<void>((resolve) => { evidence.releasePipelinePatch = resolve; });
      await new Promise((resolve) => setTimeout(resolve, evidence.pipelineAnswerDelayMs));
      const record = structuredClone(pipelines[index]!) as Pipeline;
      const runs = record.runs as unknown as Array<{ stageId: string; attempts: unknown[] }>;
      const race = evidence.startStageOnNextPatch;
      if (race && race.pipelineId === id) {
        evidence.startStageOnNextPatch = null;
        let run = runs.find((entry) => entry.stageId === race.stageId);
        if (!run) runs.push(run = { stageId: race.stageId, attempts: [] });
        run.attempts.push(attempt(run.attempts.length + 1, "running", linksReview, { startedAt: new Date().toISOString(), activatedBy: { stageId: "implement", attempt: 1, edge: "pass" } }));
        record.cursor = { stageId: race.stageId, state: "running", input: null, activatedBy: null } as Pipeline["cursor"];
        record.state = "running";
        pipelines[index] = record;
      }
      const between = evidence.changeStageBeforeNextPatch;
      if (between && between.pipelineId === id) {
        evidence.changeStageBeforeNextPatch = null;
        const target = record.stages.find((entry) => entry.id === between.stageId);
        if (target) target.prompt = between.prompt;
        pipelines[index] = structuredClone(record);
      }
      if (evidence.touchLaneBeforeNextPatch === id) {
        evidence.touchLaneBeforeNextPatch = null;
        bumpLaneRevision(id);
      }
      if (evidence.refuseNextPipelinePatch) {
        const refusal = evidence.refuseNextPipelinePatch;
        evidence.refuseNextPipelinePatch = null;
        return json({ error: refusal.error }, refusal.status);
      }
      /* The engine's guards (#1695 C7, retry/skip), checked before anything changes. */
      const stageChanged = (field: string, error: string) => json({ error, code: "STAGE_CHANGED", field }, 409);
      if ((body.action === "retry-stage" || body.action === "skip-stage") && body.expectedStageId !== undefined) {
        const waiting = record.state === "needs_decision" ? record.cursor?.stageId ?? null : null;
        if (waiting !== body.expectedStageId) return stageChanged("expectedStageId", `the pipeline waits on ${waiting ?? "no stage"}, not ${String(body.expectedStageId)}`);
        const latest = record.runs.find((run) => run.stageId === waiting)?.attempts.findLast((entry) => !entry.historical)?.n ?? 0;
        if (body.expectedAttempt !== undefined && latest !== body.expectedAttempt) return stageChanged("expectedAttempt", `${waiting} waits on ${latest ? `attempt ${latest}` : "no attempt of its own"}`);
      }
      /* The engine's preconditions for what the board sends (`patchPipeline`). */
      const ended = record.state === "completed" || record.state === "closed";
      if (body.action === "override-stage") {
        if (ended) return json({ error: "pipeline is closed or completed" }, 409);
        const target = record.stages.find((entry) => entry.id === body.stageId);
        if (!target) return json({ error: "stage not found" }, 404);
        if (body.applyNow !== true && (record.runs.find((entry) => entry.stageId === target.id)?.attempts.length ?? 0) > 0) return json({ error: "stage has already started" }, 409);
        if (body.expectedStageDigest !== undefined && fixtureStageDigest(target) !== body.expectedStageDigest) return stageChanged("expectedStageDigest", "the stage changed since it was read; read it again before overriding it");
        if (typeof body.prompt === "string") target.prompt = body.prompt;
        /* A waiting stage's role and runtime, as the placeholder pane sends them. */
        if (body.applyNow !== true) {
          const roleRef = body.role as { roleId?: string } | null | undefined;
          if (roleRef?.roleId) { target.role = roleRef as typeof target.role; target.effectiveRole = { ...target.effectiveRole, roleId: roleRef.roleId } as typeof target.effectiveRole; }
          if (typeof body.engine === "string") { target.engine = body.engine as typeof target.engine; target.effectiveRole = { ...target.effectiveRole, engine: body.engine as typeof target.effectiveRole.engine }; }
          if (typeof body.model === "string") target.effectiveRole = { ...target.effectiveRole, model: body.model };
          if (typeof body.effort === "string") target.effectiveRole = { ...target.effectiveRole, effort: body.effort };
        }
        if (body.applyNow === true) {
          const live = record.runs.find(entry => entry.stageId === target.id)?.attempts.at(-1);
          if (!live || live.state !== "running" || record.state !== "running") return json({ error: "apply now requires a running stage" }, 409);
          const from = { engine: live.effectiveRole.engine, model: live.effectiveRole.model, effort: live.effectiveRole.effort, serviceTier: live.effectiveRole.serviceTier ?? null, accountId: live.accountId ?? "default", conversationId: live.conversationId ?? "conversation_fixture", launchId: live.launchId, sessionId: live.sessionId, agentPath: live.agentPath };
          const to = { ...from, engine: (body.engine ?? from.engine) as "claude" | "codex", model: typeof body.model === "string" ? body.model : from.model, effort: typeof body.effort === "string" ? body.effort : from.effort, serviceTier: typeof body.serviceTier === "string" ? body.serviceTier : from.serviceTier, accountId: typeof body.account === "string" ? body.account : from.accountId, accountPinned: typeof body.account === "string" };
          live.runtimeSwitches = [{ id: `${id}:${target.id}:${live.n}:1`, seq: 1, requestedAt: new Date().toISOString(), actor: { kind: "operator" }, mode: to.engine === from.engine ? "fork" : "handoff", from, to, phase: "requested" }];
          target.effectiveRole = { ...target.effectiveRole, engine: to.engine, model: to.model, effort: to.effort, serviceTier: to.serviceTier ?? undefined };
        }
        /* #1279: a stage may name only an account the project allows; null clears the pin. */
        if (body.account !== undefined) {
          const requested = typeof body.account === "string" ? body.account.trim() : "";
          if (requested && target.effectiveRole.engine === "claude" && !CLAUDE_ALLOWED.includes(requested)) {
            return json({ error: `claude account ${requested} is not allowed on project ${PROJECT} (allowed: ${CLAUDE_ALLOWED.join(", ")})` }, 409);
          }
          if (requested) target.account = requested;
          else delete target.account;
        }
      } else if (body.action === "pause") {
        if (record.state === "draft") return json({ error: "draft pipelines can only be started, edited, or deleted" }, 409);
        if (!ended && record.state !== "paused") {
          record.pausedState = record.state;
          record.state = "paused";
        }
      } else if (body.action === "resume") {
        if (record.state !== "paused") return json({ error: "pipeline is not paused" }, 409);
        record.state = (record.pausedState ?? "running") as Pipeline["state"];
        record.pausedState = null;
      } else if (body.action === "retry-stage" || body.action === "skip-stage") {
        if (record.state !== "needs_decision") return json({ error: "pipeline does not have a stage awaiting a decision" }, 409);
        record.state = "running";
      } else if (body.action === "resolve-decision") {
        /* The engine's fences (`resolveDecision`): the revision the card read, then the stage and attempt it showed. */
        if (body.expectedRevision !== laneRevision(id)) return stageChanged("expectedRevision", "the pipeline changed since it was read; read it again before answering");
        const waiting = record.state === "needs_decision" ? record.cursor?.stageId ?? null : null;
        if (waiting !== body.expectedStageId) return stageChanged("expectedStageId", `the pipeline waits on ${waiting ?? "no stage"}, not ${String(body.expectedStageId)}`);
        const run = runs.find((entry) => entry.stageId === waiting)!;
        const asked = run.attempts.at(-1) as { n: number; report?: { summary?: string } };
        if (asked.n !== body.expectedAttempt) return stageChanged("expectedAttempt", `${waiting} waits on attempt ${asked.n}`);
        const at = new Date().toISOString();
        record.decisionAnswers = [...(record.decisionAnswers ?? []), { clientRequestId: String(body.clientRequestId), expectedRevision: String(body.expectedRevision), stageId: waiting!, attempt: asked.n, nextAttempt: asked.n + 1, question: asked.report?.summary ?? "", answer: String(body.answer), actor: { kind: "operator" }, at }];
        run.attempts.push(attempt(asked.n + 1, "pending", null, { startedAt: null, decisionAnswerId: String(body.clientRequestId) }));
        record.cursor = { stageId: waiting!, state: "pending", input: null, activatedBy: null } as Pipeline["cursor"];
        record.state = "running";
        record.stateDetail = null;
        bumpLaneRevision(id);
      } else if (body.action === "retry-merge") {
        if (record.state !== "completed" || record.merge?.state !== "blocked") return json({ error: "only a stopped merge can be tried again" }, 409);
        record.merge = { ...record.merge, state: "queued", attempts: record.merge.attempts + 1, reason: null, blockedAt: null };
      } else if (body.action === "link-task") {
        /* #2187 §5.1: an upsert; `finishes` sets or clears the flag. */
        const taskId = String(body.taskId ?? "");
        if (!record.taskIds.includes(taskId)) record.taskIds = [...record.taskIds, taskId];
        if (body.finishes !== undefined) {
          const others = (record.finishesTaskIds ?? []).filter((entry) => entry !== taskId);
          record.finishesTaskIds = body.finishes === true ? [...others, taskId] : others;
        }
      } else if (body.action === "dismiss") {
        record.dismissedAt = new Date().toISOString();
        record.dismissedBy = { kind: "operator" };
      } else if (body.action === "close") {
        record.state = "closed";
      } else if (body.action === "start") {
        if (record.state !== "draft") return json({ error: "pipeline is not a draft" }, 409);
        const first = record.stages[0]!;
        record.state = "running";
        record.cursor = { stageId: first.id, state: "running", input: null, activatedBy: null } as Pipeline["cursor"];
        record.worktreeDir = "/repo/atlas-worktrees/pipeline-csv-export";
        (record.runs as unknown as Array<{ stageId: string; attempts: unknown[] }>).push({ stageId: first.id, attempts: [attempt(1, "running", null, { startedAt: new Date().toISOString() })] });
      } else if (body.action === "add-stage") {
        const stage = body.stage as Pipeline["stages"][number];
        const after = record.stages.find((entry) => entry.id === body.after);
        if (record.state !== "draft" || !after || !stage) return json({ error: "unsupported in the evidence fixture" }, 400);
        const tail = record.stages.find((entry) => entry.id === after.id)!;
        const roleId = (stage.role as { roleId: string } | undefined)?.roleId ?? "builder";
        record.stages.push({ ...stage, next: tail.next ?? null, onFail: null, effectiveRole: { ...tail.effectiveRole, roleId } } as Pipeline["stages"][number]);
        tail.next = stage.id;
      } else {
        return json({ error: "unsupported in the evidence fixture" }, 400);
      }
      pipelines[index] = record;
      if (evidence.loseNextPipelineAnswer) {
        evidence.loseNextPipelineAnswer = false;
        throw new TypeError("Failed to fetch");
      }
      return json({ pipeline: record });
    }
  }
  /* An account's own reading would stand in for the aged one, so the stale state has none. */
  if (ACCOUNTS && RAIL_STATE === "stale" && url.pathname === "/api/accounts" && method === "GET") {
    return json({ ...accountsBody, claude: { ...accountsBody.claude, accounts: accountsBody.claude.accounts.map((row) => ({ ...row, limits: null })) }, codex: { ...accountsBody.codex, accounts: accountsBody.codex.accounts.map((row) => ({ ...row, limits: null })) } });
  }
  if (ACCOUNTS && url.pathname === "/api/accounts" && method === "GET") return json(TIER_LIMITS ? {
    ...accountsBody,
    claude: { ...accountsBody.claude, accounts: accountsBody.claude.accounts.map((row, index) => index === 0
      ? { ...row, limits: { ...tierLimits, state: "fresh", checkedAt: iso(0) } } : row) },
  } : accountsBody);
  if (ACCOUNTS && url.pathname === "/api/account-project-bindings" && method === "GET") {
    const params = new URLSearchParams(location.search);
    const nextClaude = params.get("nextchoice");
    const nextCodex = params.get("codexnextchoice");
    const view = nextClaude || nextCodex ? { ...bindingsBody, engines: {
      ...bindingsBody.engines,
      claude: { ...bindingsBody.engines.claude, ...(nextClaude ? { nextChosenAccountId: nextClaude } : {}) },
      codex: { ...bindingsBody.engines.codex, ...(nextCodex ? { nextChosenAccountId: nextCodex } : {}) },
    } } : bindingsBody;
    return evidence.bindingsUnreadable ? json({ error: "the account binding record is unreadable in the evidence fixture", code: "RECORD_UNREADABLE" }, 409) : json(view);
  }
  const migrationRoute = ACCOUNTS && method === "POST" ? /^\/api\/conversations\/([^/]+)\/migration$/.exec(url.pathname) : null;
  if (migrationRoute) {
    const conversationId = decodeURIComponent(migrationRoute[1]!);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    evidence.migrationRequests.push({ conversationId, body });
    await new Promise((resolve) => setTimeout(resolve, evidence.accountAnswerDelayMs));
    if (evidence.refuseNextMigrationRequest) {
      const refusal = evidence.refuseNextMigrationRequest;
      evidence.refuseNextMigrationRequest = null;
      return json({ error: refusal.error, code: refusal.code }, refusal.status);
    }
    const index = files.findIndex((entry) => entry.conversationId === conversationId);
    if (body.action === "cancel") {
      /* The engine's guard: a revision and a phase it can still cancel in. */
      const current = index >= 0 ? (files[index] as FileEntry & { migration?: { phase: string; revision?: number } }).migration : undefined;
      if (!current) return json({ error: "conversation has no switch to cancel" }, 404);
      if (current.revision !== body.expectedRevision) return json({ error: "migration revision is stale", code: "MIGRATION_STALE" }, 409);
      if (current.phase !== "requested" && current.phase !== "waiting-turn") return json({ error: "the switch has already started", code: "SWITCH_STARTED" }, 409);
      evidence.setMigration(conversationId, null);
      return json({ id: conversationId, migration: { ...current, phase: "rolled-back" } });
    }
    if (body.action === "withdraw") return json({ withdraw: "withdrawn" });
    return json({ error: "unsupported in the evidence fixture" }, 400);
  }
  if (ACCOUNTS && url.pathname === "/api/conversation-host" && method === "POST") {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    evidence.accountRequests.push(body);
    await new Promise((resolve) => setTimeout(resolve, evidence.accountAnswerDelayMs));
    if (evidence.refuseNextAccountRequest) {
      const refusal = evidence.refuseNextAccountRequest;
      evidence.refuseNextAccountRequest = null;
      return json({ error: refusal.error }, refusal.status);
    }
    if (evidence.loseNextAccountAnswer) {
      evidence.loseNextAccountAnswer = false;
      throw new TypeError("Failed to fetch");
    }
    const operationId = `account-switch-${evidence.accountRequests.length}`;
    const file = files.find((entry) => entry.path === body.path);
    const outside = file?.engine === "claude" && !CLAUDE_ALLOWED.includes(String(body.accountId));
    return json({ ok: true, structured: true, target: body.conversationId, operationId, receipt: { operationId, status: "queued" }, ...(outside ? { accountOverride: { outsidePool: true, recorded: true } } : {}) }, 202);
  }
  if (url.pathname === "/api/logs" && method === "POST") {
    const { reqs } = JSON.parse(String(init?.body)) as { reqs: Array<{ id: string; path: string; offset: number }> };
    return json({ chunks: Object.fromEntries(reqs.map((req) => {
      if (req.path === evidence.failLogsFor) return [req.id, { error: "transcript read failed in the evidence fixture" }];
      if ((LAUNCH_CLS || SEAT_CLS || NEW_AGENT) && req.path === launchRun.path) {
        /* The transcript grows by whole lines: a read answers what lies past the offset it was given. */
        const bytes = new TextEncoder().encode(launchTranscript());
        return [req.id, { data: new TextDecoder().decode(bytes.slice(req.offset)), start: req.offset, offset: bytes.length, size: bytes.length }];
      }
      const data = FIRST_RUN_FORM && req.path === orchestrator.path ? firstRunSeatTranscript() : transcriptOf(req.path);
      const bytes = new TextEncoder().encode(data);
      const size = bytes.length;
      /* The first-message window reads a transcript that grows: the route answers from the caller's offset, as the real one does. */
      if ((FIRST_MESSAGE || FEED_RECOVERY || FEED_CONTINUITY || VOICE || DECISIONS) && req.offset > 0 && req.offset < size) return [req.id, { data: new TextDecoder().decode(bytes.slice(req.offset)), start: req.offset, offset: size, size }];
      return [req.id, { data: req.offset >= size ? "" : data, start: 0, offset: size, size }];
    })) });
  }
  /* The seat's mandate is Delegatus's own delivery, so the server's provenance names it as such and the transcript's
     record of it renders as the mandate card, never as the operator's bubble. */
  if (url.pathname === "/api/log/provenance" && FIRST_MESSAGE && FM_SEAT) {
    if (FM_HANDOVER) await fmEvidenceGate;
    return json({ messages: { [FM_SEAT_UUID]: { origin: "agent", mandate: { kind: "version", version: 1 } } }, occurrences: [{ textDigest: messageTextDigest(fmDeliveredText()), deliveredAt: iso(60), origin: "agent", mandate: { kind: "version", version: 1 } }] });
  }
  /* The delegated message is the operator's own instruction on the voice channel; the reviewer's relay beside it is
     ordinary internal traffic. Both joins are answered: the engine id (Claude) and the occurrence (Codex).
     The relay's owner is answered from the first read, before its record exists, as the registry writes a
     delivery's owner when it admits the send. The feed reads provenance only once a row it cannot name is
     shown, and until that read answers it draws such a record as a system fold across the whole row: answered
     late, the delegated row flashed as a fold before it took its tint. */
  if (VOICE && url.pathname === "/api/voice-companion/memory") {
    const mode = new URLSearchParams(location.search).get("callmemory") ?? "empty";
    const held = window as unknown as { callMemoryRows?: Array<{ sessionId: string; summary: Record<string, unknown> }> };
    if (!held.callMemoryRows) held.callMemoryRows = mode === "empty" ? [] : Array.from({ length: mode === "three" ? 3 : 1 }, (_, at) => ({
      sessionId: `memory-${at}`, summary: { version: 1, state: mode === "failed" ? "failed" : "final", code: mode === "failed" ? "account" : undefined,
        startedAt: VOICE_LOADED * 1000 - (at + 1) * 3600000, endedAt: VOICE_LOADED * 1000 - at * 3600000, projects: ["Garden"],
        asked: mode === "failed" ? [] : [mode === "long" ? "W".repeat(160) : L("Review the current layout.", "Перевірити поточний макет.")],
        done: mode === "long" ? ["D".repeat(80)] : [], decided: mode === "failed" ? [] : [mode === "long" ? "Д".repeat(160) : L("Keep the compact header.", "Залишити компактну шапку.")],
        open: mode === "failed" ? [] : [mode === "long" ? "Q".repeat(160) : L("Wait for the build report.", "Дочекатися звіту збірки.")], privateOmitted: mode === "three" && at === 0,
        through: 10, model: "fixture", durationMs: 1000, inputTokens: 1000, outputTokens: 100, attempts: 1 } }));
    if (method === "DELETE") { const body = JSON.parse(String(init?.body ?? "{}")); held.callMemoryRows = body.all ? [] : held.callMemoryRows.filter(row => row.sessionId !== body.sessionId); }
    return json({ calls: held.callMemoryRows });
  }
  if (VOICE && url.pathname === "/api/voice-companion/settings") {
    if (method === "PUT" && SETTINGS_REFUSE) return json({ code: "COMPANION_UNAVAILABLE" }, 503);
    if (method === "PUT") { const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>; voice.settingsWrites.push(body); Object.assign(voiceSettings, body); }
    return json(voiceSettings);
  }
  /* The Tools section's route, as `/api/voice-tools` answers: the view on a read and after each write, and a fixed
     code on a refusal. A dry run of the timed-out script times out again; the Spotify server's passes. */
  if (VOICE && url.pathname === "/api/voice-tools") {
    if (VOICE_TOOLS === "sign-in-required" && method === "GET") return json({ code: "OPERATOR_REQUIRED" }, 401);
    if (method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string; name?: string; digest?: string; tools?: FixtureVoiceTool["tools"]; askBeforeActing?: boolean; reapprove?: true; confirmUncontained?: { reason: string; runId: string }; secrets?: Record<string, { value?: string; destinations: string[] }> };
      const server = body.name ? voiceToolsState.servers[body.name] : undefined;
      const refused = voiceToolsRefuse[body.action];
      if (refused) { delete voiceToolsRefuse[body.action]; return json({ code: refused }, 409); }
      voiceToolsState.revision += 1;
      const next = voiceToolDigest(voiceToolsState.revision * 10);
      if (body.action === "secrets") {
        for (const entry of Object.values(voiceToolsState.servers)) {
          entry.missingSecrets = entry.missingSecrets.filter(ref => !Object.hasOwn(body.secrets ?? {}, ref));
          entry.secretDestinations = { ...(entry.secretDestinations as Record<string, string[]> ?? {}), ...Object.fromEntries(Object.entries(body.secrets ?? {}).filter(([ref]) => entry.secretRefs.includes(ref)).map(([ref, secret]) => [ref, secret.destinations])) };
        }
      } else if (!server) return json({ code: "SERVER_NOT_FOUND" }, 409);
      else if (server.digest !== body.digest) return json({ code: "STALE_APPROVAL" }, 409);
      else if (body.action === "dry-run") {
        if (VOICE_TOOLS?.startsWith("uncontained-")) {
          const reason = VOICE_TOOLS === "uncontained-macos" ? "MACOS" : VOICE_TOOLS === "uncontained-windows" ? "WINDOWS" : "BWRAP_MISSING";
          if (body.confirmUncontained?.reason !== reason || body.confirmUncontained.runId !== server.lastDryRun?.runId) {
            server.lastDryRun = { code: "CONTAINMENT_REQUIRED", at: voiceToolAt(0), digest: voiceToolDigest(504), runId: next, containmentReason: reason };
            return json({ version: 1, revision: voiceToolsState.revision, servers: voiceToolsState.servers });
          }
        }
        server.lastDryRun = { code: body.name === "notes" ? "TIMEOUT" : "OK", at: voiceToolAt(0), digest: voiceToolDigest(504) };
        if (body.name !== "notes") { server.catalog = spotifyCatalog(); server.tools = Object.fromEntries(server.catalog.tools.map(tool => [tool.name, server.tools[tool.name] ?? { enabled: false, acts: tool.annotations?.readOnlyHint !== true }])); }
        if (body.confirmUncontained && server.lastDryRun) server.lastDryRun.confirmation = { by: "operator", at: voiceToolAt(0), tool: body.name!, ...body.confirmUncontained };
        server.digest = next;
      } else if (body.action === "configure") {
        if (body.reapprove && server.state !== "enabled") return json({ code: "STALE_APPROVAL" }, 409);
        if (body.tools) server.tools = body.tools;
        if (body.askBeforeActing !== undefined) server.askBeforeActing = body.askBeforeActing;
        server.digest = next;
        if (body.reapprove) { server.state = "enabled"; server.approval = { by: "operator", at: voiceToolAt(0), digest: next }; }
        else { server.state = "pending"; server.approval = null; }
      } else if (body.action === "approve") {
        if (server.lastDryRun?.code !== "OK") return json({ code: "DRY_RUN_REQUIRED" }, 409);
        server.state = "enabled"; server.approval = { by: "operator", at: voiceToolAt(0), digest: server.digest };
      } else if (body.action === "remove") delete voiceToolsState.servers[body.name!];
      else { server.state = body.action === "reject" ? "rejected" : "disabled"; server.approval = null; server.digest = next; }
    }
    return json({ version: 1, revision: voiceToolsState.revision, servers: voiceToolsState.servers });
  }
  if (VOICE && url.pathname === "/api/voice-companion/session" && method === "POST" && voiceSettings.backend === "codex") {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (body.action !== "start") return json({ ok: true });
    voice.sessionStarts.push({ project: body.project, locale: body.locale, offer: typeof body.sdp === "string" && body.sdp.startsWith("v=0") });
    return json({ code: "CODEX_LIMIT_REACHED", resetsAt: VOICE_LOADED + 7_200 }, 409);
  }
  /* «Keys», which the settings row opens on the OpenAI key (docs/design/keys-settings.md §4): the list as its route answers it, on placeholders. */
  if (VOICE && url.pathname === "/api/keys") return json({ staging: false, owner: true, keys: [
    { id: "openrouter", variable: "OPENROUTER_API_KEY", source: "missing", masked: null },
    { id: "openai", variable: "OPENAI_API_KEY", source: voiceSettings.keySource, masked: voiceSettings.keySource === "missing" ? null : "sk-proj-••••••••2222" },
    { id: "elevenlabs", variable: "ELEVENLABS_API_KEY", source: "missing", masked: null },
    { id: "soniox", variable: "SONIOX_API_KEY", source: "missing", masked: null },
    { id: "fishaudio", variable: "FISH_AUDIO_API_KEY", source: "missing", masked: null },
    { id: "telegram", variable: "DELEGATUS_TELEGRAM_BOT_TOKEN", source: "missing", masked: null },
  ] });
  if (VOICE && url.pathname === "/api/telemetry") return json({ enabled: false, locked: false, noticeDismissed: true });
  if (VOICE && url.pathname === "/api/memory/settings") return json({ enabled: false, capUsd: 5, spentUsd: 0 });
  if (url.pathname === "/api/log/provenance" && ROLE_AVATARS) {
    const senders = roleAvatarSenders().map(({ text, role, secondsAgo }) => ({ text, secondsAgo, origin: { origin: "agent", ...(role ? { senderRole: role } : {}) } }));
    return json({
      messages: Object.fromEntries(senders.map((sender) => [roleAvatarUuid(sender.text), sender.origin])),
      occurrences: senders.map((sender) => ({ ...sender.origin, textDigest: messageTextDigest(sender.text), deliveredAt: iso(sender.secondsAgo) })),
    });
  }
  if (url.pathname === "/api/log/provenance" && VOICE) {
    const relay = { origin: "operator", channel: "voice-delegatus", submissionId: DEMO_IDS.clientMessageId };
    const internal = { origin: "agent", senderRole: "reviewer", senderProject: PROJECT };
    return json({
      messages: { [VOICE_INTERNAL_UUID]: internal, [VOICE_RELAY_UUID]: relay },
      occurrences: [
        { ...internal, textDigest: messageTextDigest(voiceInternalText()), deliveredAt: iso(5 * MIN) },
        { ...relay, textDigest: messageTextDigest(demoInstruction(UK ? "uk" : "en")), deliveredAt: iso(40) },
      ],
    });
  }
  if (url.pathname === "/api/log") return json({ data: "", start: 0, offset: 0, size: 0 });
  if (url.pathname === "/api/conversations") {
    const own = RAIL && url.searchParams.get("project") ? files.filter((file) => file.project === url.searchParams.get("project")) : files;
    return json({ items: own, total: own.length, nextCursor: null });
  }
  if (url.pathname === "/api/orchestrator/seat" && method === "POST" && FM_SEAT) {
    fm.posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    fm.confirmed = true;
    fmApply();
    return json({ ok: true, launched: true, transport: "structured", launchId: FM_LAUNCH_ID, conversationId: FM_CONVERSATION_ID, state: "path-pending", initialMessage: "queued", path: null });
  }
  if (FLEET && url.pathname === "/api/search/transcripts") {
    if (params.get("found") === "error") return json({ error: "the index is unreachable in the evidence fixture" }, 503);
    const items = fleetMessages(url.searchParams.get("q") ?? "", now, UK);
    return json({ items, nextCursor: null, total: items.length ? 38 : 0, stats: null });
  }
  /* The fleet had an orchestrator before, so nothing offers the first one. */
  if (url.pathname === "/api/orchestrator/seat" && FLEET) {
    const all = { conversationIds: [], paths: [], previous: { conversationIds: ["conversation_retired"], paths: [] } };
    return json(url.searchParams.get("scope") === "all" ? { all } : { seat: null, pending: null, lastFailure: null, exists: true, viewerMcpRegistered: false, previous: [], currentTask: null, all });
  }
  if (url.pathname === "/api/orchestrator/seat" && NO_SEAT && !(FM_SEAT && fm.confirmed)) {
    evidence.seatReads += 1;
    evidence.seatReadsByScope[url.searchParams.get("scope") === "all" ? "all" : "project"] += 1;
    const all = { conversationIds: [], paths: [], previous: { conversationIds: [], paths: [] } };
    if (url.searchParams.get("scope") === "all") return json({ all });
    if (TOUR_ENTRY === "unreadable") return json({}, 503);
    return json({ seat: null, pending: null, lastFailure: null, exists: true, viewerMcpRegistered: false, previous: [], currentTask: null, all });
  }
  if (url.pathname === "/api/orchestrator/seat") {
    evidence.seatReads += 1;
    evidence.seatReadsByScope[url.searchParams.get("scope") === "all" ? "all" : "project"] += 1;
    const tick = SEAT_TICK_SEED && url.searchParams.get("scope") !== "all" ? await (await serverFetch("/__seat-tick-seed")).json() : null;
    return json({
      ...(tick ? { tick } : {}),
      seat: {
        project: PROJECT, seatEpoch: 3, conversationId: orchestrator.conversationId, path: orchestrator.path, mandate: ROTATION_MANDATE?.mandate ?? "Keep the project moving.",
        promptVersion: ROTATION_MANDATE ? ROTATION_MANDATE.promptVersion : SEAT_HEAD ? ORCHESTRATOR_PROMPT_VERSION - 1 : null, predecessorConversationId: null, state: "active",
        intent: { clientRequestId: "seat-atlas", mode: "spawn", launchId: null, error: null }, designatedAt: iso(9 * 60 * MIN), activatedAt: iso(9 * 60 * MIN),
      },
      pending: null,
      exists: true,
      viewerMcpRegistered: true,
      ...(SEAT_HEAD ? {
        previous: Array.from({ length: 20 }, (_, index) => ({
          conversationId: `conversation_previous_${index}`, title: `Seat ${index + 1}`, engine: "claude",
          heldFrom: iso((40 - index) * 60 * MIN), heldTo: iso((39 - index) * 60 * MIN), taskId: null, hasNotes: false,
        })),
      } : {}),
    });
  }
  if ((SEAT_HEAD || (FM_SEAT && fm.confirmed)) && url.pathname === "/api/orchestrator/seat/status") {
    return json({
      ...(WORKER_SCENE ? { workers: { running: workerRunning, runningMachine: 19, limit: workerProject ?? workerMachine, source: workerSource(), machine: workerMachine } } : {}),
      project: PROJECT, designated: true, conversationId: orchestrator.conversationId, predecessorConversationId: null,
      engine: "claude", model: "claude-opus-4-5-1m", effort: "high", accountId: "primary", cwd: "/repo/atlas", transcriptPath: orchestrator.path,
      liveness: { lifecycle: "running", hostState: "alive", silentForMs: 1_000 },
      context: SEAT_UNCONFIRMED
        ? { tokens: 1_249, limit: 1_000_000, percent: 0, estimated: true, basis: "CLI post-compaction estimate; awaiting provider usage" }
        : { tokens: 520_825, limit: 1_000_000, percent: 52, estimated: false, basis: "" },
      transcriptFacts: SEAT_UNCONFIRMED ? { bytes: 9 * 1024 * 1024, messageCount: 100, toolCount: 20, compactionCount: 2 } : null,
      rotation: FM_SEAT || SEAT_UNCONFIRMED
        ? { recommended: false, level: "none", reasons: [], thresholdUnknown: false }
        : SEAT_GONE
        ? {
          recommended: true, level: "strongly_recommend", thresholdUnknown: false,
          reasons: [
            "context usage 520,825 tokens has reached the rotation threshold of 500,000 tokens (claude-opus-1m: 50% of a 1,000,000-token window)",
            "the designated conversation's host is gone; rotate, or resume it with send_message_to_orchestrator",
          ],
          causes: [
            { kind: "context", tokens: 520_825, estimated: false, thresholdTokens: 500_000, windowTokens: 1_000_000 },
            { kind: "host_gone" },
          ],
        }
        : { recommended: true, level: "strongly_recommend", reasons: ["context usage has reached the rotation threshold"], thresholdUnknown: false },
      ...(SEAT_TELEGRAM ? { telegram: SEAT_TELEGRAM } : {}),
    });
  }
  /* The rail's footer, so the frames that fold it away (#1802) have something
     to fold: invented machine figures and one invented limit window. */
  if (url.pathname === "/api/resources/worktrees") {
    const state = new URLSearchParams(location.search).get("worktree-state");
    if (state === "loading") return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    if (state === "offline") throw new TypeError("Fixture connection unavailable");
    if (state === "unavailable" || state === "denied" || state === "changed")
      return Response.json({ error: state }, { status: state === "denied" ? 403 : state === "changed" ? 409 : 503 });
    const at = "2026-10-23T10:00:00.000Z";
    const respond = () => {
      const start = Number(url.searchParams.get("cursor") ?? 0);
      /* `variant`: a dry-run report holding the strings the ordinary rows do not reach (a pipeline id instead of a task, a checkout with no repository, an unrecorded size and time, a twelve-digit size, the longest reasons). */
      if (state === "variant") {
        const rows = [
          { task: null, pipelineId: "lane-7f3a2c91", repository: "atlas", checkout: "worktrees/export-1", reason: "not-created-by-delegatus", bytes: 987654321098, observedAt: at },
          { task: L("Keep the unpublished export and its source evidence for the audit", "Зберегти неопублікований експорт і його докази для аудиту"), pipelineId: "lane-2", repository: null, checkout: "~/.agents/tools/atlas-feature-with-a-very-long-sibling-checkout-name", reason: "changed-during-inspection", bytes: 3145728, observedAt: "2026-10-22T09:00:00.000Z" },
          { task: null, pipelineId: null, repository: "atlas", checkout: "worktrees/export-3", reason: "ignored-files", bytes: null, observedAt: null },
          { task: L("Preserve checkout 4", "Зберегти робоче дерево 4"), pipelineId: "lane-4", repository: "atlas", checkout: "worktrees/export-4", reason: "holds-worktree", bytes: 12 * 1073741824, observedAt: at },
        ];
        return json({ at, mode: "dry-run", total: rows.length, start: 0, rows, previousCursor: null, nextCursor: null });
      }
      const rows = state === "empty" ? [] : Array.from({ length: 10 }, (_, index) => ({
        task: index === 1 ? null : L(`Preserve checkout ${index + 1}`, `Зберегти робоче дерево ${index + 1}`),
        pipelineId: index === 1 ? null : `lane-${index + 1}`,
        repository: "atlas",
        checkout: index === 2 ? "../checkouts/retain-the-unpublished-export-and-its-source-evidence" : `worktrees/export-${index + 1}`,
        reason: (["open-pipeline", "not-created-by-delegatus", "local-only-commits", "ignored-files", "retention"] as const)[index % 5],
        bytes: index === 4 ? null : (index + 1) * 1048576,
        // Fresh sweep decisions follow the report clock by milliseconds or seconds.
        observedAt: index === 4 ? null : index === 2 ? "2026-10-23T09:59:59.999Z" : `2026-10-23T10:00:0${index % 2}.${String(index + 1).padStart(3, "0")}Z`,
      }));
      return json({ at, mode: "on", total: rows.length, start, rows: rows.slice(start, start + 4),
        previousCursor: start ? String(Math.max(0, start - 4)) : null, nextCursor: start + 4 < rows.length ? String(start + 4) : null });
    };
    /* `hold`: the page request stays pending until the driver calls `__releaseWorktreePage`, so a frame can be taken while the next page loads. */
    if (state === "hold") return new Promise<Response>((resolve, reject) => {
      (window as unknown as { __releaseWorktreePage: () => void }).__releaseWorktreePage = () => resolve(respond());
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    return respond();
  }
  if (url.pathname === "/api/resources") {
    const resourceParams = new URLSearchParams(location.search);
    const diskRole = resourceParams.get("disk-role");
    const diskRows = resourceParams.get("disk-rows");
    const GiB = 1024 ** 3;
    const priority = resourceParams.get("service-priority");
    const containerPriority = priority?.startsWith("container-");
    const priorityWarning = priority?.endsWith("warning") ?? false;
    const diskWarning = new URLSearchParams(location.search).get("disk-level") === "warning";
    /* `memory=calm|swap|tmp`: RAM, swap and a tmpfs /tmp, quiet or over one warning line. */
    const memory = new URLSearchParams(location.search).get("memory");
    const swapUsed = (memory === "swap" ? 6 : 1) * 1024 ** 3;
    /* `load=calm|busy|over`: one-minute load average over 24 cores, 5.8 (quiet), 18 (amber) or 30 (red); absent without it. */
    const loadAverage = ({ calm: 5.8, busy: 18, over: 30 } as Record<string, number>)[new URLSearchParams(location.search).get("load") ?? ""];
    const host = (target: string, title: string, over: Record<string, unknown>) => ({
      target, panePid: 4_100, kind: "structured", path: null, engine: "claude", title, project: LEDGER, activity: "idle", lastActiveAt: iso(6 * 60 * MIN), cwd: "/repo/ledger",
      rssBytes: 600 * 1024 ** 2, swapBytes: 0, procCount: 3, model: "opus", role: "builder", conversationId: null, stage: "implement", ownership: "owned", seat: false, turnBusy: false, ...over,
    });
    return json({
      ...(priority ? { servicePriority: {
        viewer: { cpu: containerPriority ? 51200 : 1000, io: priorityWarning ? null : 1000 },
        agents: containerPriority ? null : { cpu: priorityWarning ? 100 : 20, io: priorityWarning ? null : 20 },
        warning: priorityWarning,
      } } : {}),
      ...(new URLSearchParams(location.search).has("worktree-state") ? { worktreeSweep: {
        at: "2026-10-23T10:00:00.000Z", mode: "on", summary: "", removed: 0, removedBytes: 0, trimmedBytes: 0,
        keptCounts: { "local-only-commits": 10 }, keptBytes: { "local-only-commits": 78 * 1048576 }, waitsForDecision: 10, waitsForDecisionBytes: 78 * 1048576,
      } } : {}),
      ...(diskRows ? { diskPressure: {
        at: iso(0), episode: iso(MIN), warningBytes: 100 * GiB, criticalBytes: 2 * GiB,
        volumes: diskRows === "same-filesystem"
          ? ["state", "worktrees", "temp", "repository"].map((role, index) => ({
            volume: String(101 + index), roles: [role], totalBytes: 1024 * GiB,
            freeBytes: 69 * GiB - index * 24 * 1024 ** 2, level: "warning",
          }))
          : [
            { volume: "101", roles: ["state"], totalBytes: 1024 * GiB, freeBytes: 69 * GiB, level: "warning" },
            { volume: "102", roles: ["temp"], totalBytes: 128 * GiB, freeBytes: 1.5 * GiB, level: "critical", provisioning: true },
          ],
        consumers: [
          { kind: "worktrees", bytes: 187 * GiB, measuredAt: iso(0) },
          { kind: "temp", bytes: 15 * GiB, measuredAt: iso(0) },
          { kind: "state", bytes: 2.1 * GiB, measuredAt: iso(0) },
        ],
      } } : diskRole ? { diskPressure: {
        at: iso(0), episode: iso(MIN), warningBytes: 10 * 1024 ** 3, criticalBytes: 2 * 1024 ** 3,
        /* `all`: one 256 GiB volume under state, worktrees and temp, with every consumer measured; `disk-level=warning` leaves it above the admission threshold. */
        volumes: diskRole === "all"
          ? [{ roles: ["state", "worktrees", "temp"], totalBytes: 256 * 1024 ** 3, ...(diskWarning ? { freeBytes: 8 * 1024 ** 3, level: "warning" } : { freeBytes: 1.4 * 1024 ** 3, level: "critical" }) }]
          : [{ roles: [diskRole === "required-temp" ? "temp" : diskRole], freeBytes: 0.5 * 1024 ** 3, level: "critical", ...(diskRole === "required-temp" ? { provisioning: true } : {}) }],
        consumers: diskRole === "all"
          ? [{ kind: "state", bytes: 2.1 * 1024 ** 3, measuredAt: iso(0) }, { kind: "worktrees", bytes: 187 * 1024 ** 3, measuredAt: iso(0) }, { kind: "temp", bytes: 15 * 1024 ** 3, measuredAt: iso(0) }]
          : [{ kind: "worktrees", bytes: 90 * 1024 ** 3, measuredAt: iso(0) }],
      } } : {}),
      system: { ramTotal: 32 * 1024 ** 3, ramAvailable: 9 * 1024 ** 3, swapTotal: 8 * 1024 ** 3, swapUsed, ...(loadAverage === undefined ? {} : { loadAverage, cpuCores: 24 }), capturedAt: iso(30) },
      ...(memory ? { memoryPressure: {
        at: iso(0), swapWarnPercent: 50, tmpWarnBytes: 4e9,
        episode: memory === "calm" ? null : iso(MIN), reasons: memory === "calm" ? [] : [memory],
        ram: { usedBytes: 23 * 1024 ** 3, totalBytes: 32 * 1024 ** 3 }, swap: { usedBytes: swapUsed, totalBytes: 8 * 1024 ** 3 },
        tmp: { usedBytes: (memory === "tmp" ? 5.5 : 1.2) * 1024 ** 3, totalBytes: 16 * 1024 ** 3, tmpfs: true, view: "host" },
      } } : {}),
      sessions: RAIL ? [
        host("host-ledger-build", "Reconciling the ledger export", { activity: "live", lastActiveAt: iso(20), rssBytes: 1_400 * 1024 ** 2, turnBusy: true }),
        host("host-harbor-index", "Indexed the handbook", { project: "harbor-docs", cwd: "/repo/harbor", engine: "codex", model: "gpt-5.6", role: "reviewer", stage: "review" }),
      ] : [],
      ...(RAIL_STATE === "stale" ? { sessionsStale: true, sessionsCapturedAt: iso(40 * MIN) } : {}),
    });
  }
  if ((RAIL_STATE === "antigravity" || RAIL_STATE === "connected") && url.pathname === "/api/accounts/antigravity") {
    return json({ cli: "found", accounts: [{ auth: "signed_in", plan: "Pro" }] });
  }
  if (RAIL && SIDEBAR_WEEKLY && url.pathname === "/api/accounts/antigravity") {
    return json({ cli: "found", accounts: [{ auth: "signed_out", plan: null }] });
  }
  if (RAIL_STATE === "copilot" && url.pathname === "/api/accounts/copilot") {
    return json({ cli: { present: true, reason: null }, active: "copilot-main", accounts: [{ id: "copilot-main", label: "Account H", kind: "managed", active: true, auth: "signed_in", user: null, loginCommand: null, login: null }] });
  }
  if (RAIL && url.pathname === "/api/limits/history") {
    const series = (windowSeconds: number, spentShare: number, left: number) => {
      const windowStart = now - Math.round(windowSeconds * spentShare);
      return { windowStart, resetsAt: windowStart + windowSeconds, windowSeconds, samples: Array.from({ length: 12 }, (_, index) => ({ t: windowStart + Math.round(((now - windowStart) * index) / 11), remaining: Math.round(100 - ((100 - left) * index) / 11) })) };
    };
    /* A request for one account is answered stamped with that account, as the route does. */
    const requested = url.searchParams.get("account");
    const forEngine = url.searchParams.get("engine");
    return json({ claude: { session: series(18_000, 0.6, 88), weekly: series(604_800, 0.45, 70) }, codex: { session: series(18_000, 0.8, 60), weekly: series(604_800, 0.7, 90) }, claudeAccountId: forEngine === "claude" && requested ? requested : forEngine === "codex" ? null : "default", codexAccountId: forEngine === "codex" && requested ? requested : null, historySince: iso(3 * 24 * 60 * MIN) });
  }
  if (RAIL_STATE === "stale" && url.pathname === "/api/limits") {
    return json({
      claude: { ...tierLimits, capturedAt: now - 45 * MIN },
      codex: null,
      claudeAccountId: "default",
      codexAccountId: null,
      provenance: {
        claude: { source: "cache", reason: null, staleSince: iso(45 * MIN) },
        codex: { source: "unavailable", reason: "oauth-rate-limited", staleSince: iso(10 * MIN), retryAt: new Date((now + 20 * MIN) * 1_000).toISOString() },
      },
      staleSince: iso(45 * MIN),
    });
  }
  if (url.pathname === "/api/limits") {
    return json({
      claude: TIER_LIMITS ? tierLimits : null,
      codex: { session: { usedPercent: 40, resetsAt: now + 3_600, windowMinutes: 300 }, weekly: { usedPercent: 10, resetsAt: now + 172_800, windowMinutes: 10_080 }, plan: "pro", capturedAt: now },
      claudeAccountId: TIER_LIMITS ? "default" : null,
      codexAccountId: null,
      ...(RAIL_STATE === "antigravity" ? { antigravity: { session: { usedPercent: 100, resetsAt: now + 7_200, windowMinutes: 300 }, plan: "Pro", capturedAt: now }, antigravityAccountId: "default" } : {}),
      ...(RAIL_STATE === "copilot" ? { copilot: { session: null, weekly: { usedPercent: 35, resetsAt: now + 12 * 86_400, windowMinutes: 43_200 }, plan: "pro", capturedAt: now }, copilotAccountId: "copilot-main" } : {}),
      provenance: { claude: { source: TIER_LIMITS ? "live" : "unavailable", reason: null, staleSince: null }, codex: { source: "live", reason: null, staleSince: null }, ...(RAIL_STATE === "copilot" ? { copilot: { source: "live", reason: null, staleSince: null } } : {}) },
      staleSince: null,
    });
  }
  return json({}, 404);
}) as typeof fetch;

/* `&replydelay=MS` answers every read and write MS later, so a driver can show that what it measures
   waits for the state it needs and never for a guessed time (the header's narrow-window case). */
const REPLY_DELAY = Number(params.get("replydelay")) || 0;
if (REPLY_DELAY > 0) {
  const answer = window.fetch;
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, REPLY_DELAY));
    return answer(input, init);
  }) as typeof fetch;
}

/* #1820's scenarios ARE the Overview, which is the view with no project
   selected; every other scenario opens on `atlas`'s own board. */
const OVERVIEW_VIEW = OVERVIEW_SCOPE || OVERVIEW_EMPTY || OVERVIEW_PERFORMANCE || new URLSearchParams(location.search).get("railview") === "overview";
if (OVERVIEW_VIEW) localStorage.removeItem("llvProject");
else localStorage.setItem("llvProject", FLEET ? "parts" : PROJECT);
/* The harness may seed a language before this module runs (`openFixture`), so
   English is only the DEFAULT here — writing it unconditionally turned every
   requested Ukrainian frame back into an English render (#1743). */
if (!localStorage.getItem("llv_lang")) localStorage.setItem("llv_lang", "en");
/* The welcome belongs to a guide that opens by itself, which a page opened on a project never does: it keeps the bare address a first run lands on. */
if (!location.hash && !OVERVIEW_VIEW && !FIRST_RUN_WELCOME) location.hash = `#p=${FLEET ? "parts" : PROJECT}`;
const queueTask = { id: "task_native", title: "Fix __init__.py (#42)" };
const queueTaskText = taskReferencePrelude([queueTask]) + "\nstart this one";
const taskDeputy: SeatDeputyView = { askId: "deputy_task", seatConversationId: "conversation_seat_task", deputyConversationId: "conversation_parallel_task",
  ask: { text: queueTaskText, images: 0, sender: null, origin: { kind: "operator" } }, artifactPath: null, forkRecordCount: 0, forkBytes: 0,
  state: "ended", startedAt: "2026-10-02T09:00:00.000Z", activatedAt: null, endedAt: "2026-10-02T09:01:00.000Z", outcome: "done",
  touched: { taskIds: [], pipelineIds: [], conversationIds: [] }, result: { line: "Done", finalText: "Done" } };
const queueTaskPreview = <div className="p-3"><NativeQueuePanel
  view={{ rows: [{ entryId: "entry-task", clientUserMessageId: "client-task", nativeSubmissionId: "native-task", revision: 1, text: queueTaskText,
    selectedContext: { version: 1, state: "none", capturedAt: "2026-10-02T09:00:00.000Z", tasks: [queueTask] }, images: [], imageCount: 0, state: "queued", reason: null,
    busy: false, observedInNative: true, dispatchedRevision: null, proven: false, requestedRuntime: null, actions: ["edit", "delete"], blocked: null }],
    nativeStale: false, canStart: false, activeTurnId: null, reorderable: [], notice: null }}
  unresolved={[{ key: "unknown-task", text: queueTaskText, imageCount: 0 }, { key: "refused-task", text: queueTaskText, imageCount: 0, refused: "refused" }]}
  error={null} thread={{ model: null, effort: null }} cardId="conversation_task_queue" mintKey={() => "task-queue-edit"}
  submit={async () => ({ ok: true })} onRefresh={() => {}} t={(key, params) => translate(UK ? "uk" : "en", key, params)}
/><div className="mt-3"><SeatDeputyChip deputy={taskDeputy} /><DeputyBlock deputy={taskDeputy} /></div></div>;
/* The consumed entry is gone from Codex's queue and has no proof yet; a second entry with the same words is still held there.
   The panel's view is the production projection of journal-shaped records, so the acknowledgement hint is the real one. */
const proofAfter = new URLSearchParams(location.search).get("proof") === "after";
const proofRecord = (id: string, overrides: Partial<NativeQueueRecord> = {}): NativeQueueRecord => ({
  entryId: `entry-${id}`, conversationId: "conversation_proof_queue", binding: { threadId: "thread-proof", accountId: "account-a" },
  clientUserMessageId: `client-${id}`, nativeSubmissionId: `native-${id}`, revision: 1,
  versions: [{ revision: 1, operationId: `entry-${id}`, text: "Check the memory profile", images: [], contentDigest: `digest-${id}` }],
  profilePolicy: "thread-at-dispatch", state: "queued", mutationOperationId: null, dispatchedRevision: null, dispatchedTurnId: null,
  proof: null, reason: null, ...overrides });
const proofView = projectNativeQueue({
  turn: "running", activeTurnId: "turn-proof",
  entries: [
    proofAfter ? proofRecord("a", { state: "delivered", dispatchedRevision: 1, dispatchedTurnId: "turn-proof",
      proof: { threadId: "thread-proof", clientUserMessageId: "client-a", revision: 1, turnId: "turn-proof", itemId: "item-a", input: [{ type: "text", text: "Check the memory profile" }] } })
      : proofRecord("a"),
    proofRecord("b"),
  ],
  native: { threadId: "thread-proof", stale: false, items: [{ id: "native-b", clientUserMessageId: "client-b", input: [{ type: "text", text: "Check the memory profile" }] }] },
});
const queueProofPreview = <div className="p-3"><NativeQueuePanel
  view={proofView}
  unresolved={[]} error={null} thread={{ model: null, effort: null }} cardId="conversation_proof_queue" mintKey={() => "proof-queue-edit"}
  submit={async () => ({ ok: true })} onRefresh={() => {}} t={(key, params) => translate(UK ? "uk" : "en", key, params)}
/></div>;
/* The companion over the real Viewer. The simulator's one effect is `dispatch`, which here makes the delegated
   message appear in the seat's transcript; the orchestrator's answer joins it when the simulator reports one.
   The page gives up the strip the companion docks into, as a host surface is asked to. */
function voiceCompanionScene() {
  const params = new URLSearchParams(location.search);
  const script = params.get("script");
  const failure = params.get("failure");
  const readsTranscript = params.get("transcript") === "1";
  /* `history=1`: the page opens after a reload, with no call of its own; the operator's retained calls are
     `sampleCallHistory`'s three, which the character opens from the conversation panel's picker. */
  const history = params.get("history") === "1" ? sampleCallHistory(UK ? "uk" : "en", PROJECT) : null;
  const clock = realClock();
  let pauseFrame = false;
  const adapter = createSimulatedCompanion({
    clock: { ...clock, frame: async () => { if (pauseFrame) { pauseFrame = false; await clock.sleep(SCENARIO_PLAYBACK_PAUSE.long.silenceMs); } await clock.frame(); } },
    script: scenarioScript(isScenario(script) ? script : "delegation", UK ? "uk" : "en"),
    recipient: { project: PROJECT, conversationId: orchestrator.conversationId ?? "conversation_orchestrator", seatEpoch: 1, engine: orchestrator.engine === "codex" ? "codex" : "claude" },
    dispatch: () => { voice.dispatches += 1; voice.delivered = true; },
  });
  const listeners = new Set<(event: CompanionEvent) => void>();
  let seq = 0, pausedOnce = false;
  let paused: Extract<CompanionEvent, { type: "playback.level" }> | null = null;
  const publish = (event: CompanionEvent) => {
    const normalized = { ...event, seq: ++seq } as CompanionEvent;
    if (normalized.type !== "playback.level") voice.events.push(normalized);
    if (normalized.type === "orchestrator.answer") voice.answered = true;
    for (const emit of listeners) emit(normalized);
  };
  adapter.subscribe(event => {
    if (event.type === "session.ready") { pausedOnce = false; paused = null; seq = 0; }
    if (paused && event.type === "playback.level") {
      publish({ ...paused, type: "playback.started", eventId: `${paused.eventId}:resume`, atMs: event.atMs });
      paused = null;
    }
    publish(event);
    if (script === "long" && !pausedOnce && event.type === "playback.level" && event.playedMs >= SCENARIO_PLAYBACK_PAUSE.long.afterMs) {
      pausedOnce = true; paused = event; pauseFrame = true;
      publish({ ...event, type: "playback.stopped", reason: "ended", eventId: `${event.eventId}:pause` });
    }
  });
  void adapter.finished.then(() => {
    if (params.get("seatmessage") === "1") {
      const last = voice.events.at(-1) as CompanionEvent;
      publish({ ...last, type: "orchestrator.report", eventId: "whole-orchestrator-message", reportId: "voice-whole-message",
        status: "message", project: PROJECT, at: Date.parse("2026-10-15T12:00:00Z"), text: sampleOrchestratorMessage(UK ? "uk" : "en") });
    }
    voice.finished = true;
  });
  Object.assign(window, { voiceCompanion: voice });
  let sendLost = params.get("sendlost") === "1";
  /* `&dev=<state>` (docs/design/voice-device-picker.md): the driver stubs `navigator.mediaDevices`, and a start opens the
     microphone through the product's own `openVoiceMicrophone` and gives an audio element to `attachVoiceOutput`, as a real
     call does, so the status block names the microphone and the chosen speakers are looked for. */
  let microphone: VoiceMicrophone | null = null;
  let detachOutput: (() => void) | null = null;
  const withDevices = params.has("dev");
  const shown: VoiceCompanionAdapter = {
    mode: adapter.mode,
    start: async options => { if (withDevices) { microphone = await openVoiceMicrophone({}); detachOutput = attachVoiceOutput(new Audio()); } return adapter.start(options); },
    subscribe: emit => { listeners.add(emit); return () => listeners.delete(emit); },
    close: () => { microphone?.release(); microphone = null; detachOutput?.(); detachOutput = null; return adapter.close(); },
    command: async command => {
      if (sendLost && command.type === "confirmation" && command.decision === "send") { sendLost = false; throw new Error("COMPANION_UNAVAILABLE"); }
      return adapter.command(command);
    },
    ...(history ? {
      calls: async () => history.calls, transcript: async (sessionId?: string) => {
        const record = history.records[sessionId ?? history.calls[0]!.sessionId];
        return record ? { ...record, usage: { callUsd: 0.19, callFinal: true, callIncomplete: false, month: "2026-10", monthUsd: 0.51, monthCapUsd: 20 } } : null;
      },
    } : readsTranscript ? { transcript: async () => {
      const record = sampleTranscript(UK ? "uk" : "en", PROJECT);
      record.entries.push({ id: "standalone-report", kind: "report", atMs: 90_000, order: 100,
        data: { project: PROJECT, projectName: "Atlas", status: "result", text: UK ? "Усі перевірки завершено. Звіт збережено після завершення розмови." : "All checks completed. This report remains saved after the call ended." } });
      if (params.get("seatmessage") === "1") record.entries.push({ id: "report-voice-whole-message", kind: "report", atMs: 91000, order: 101,
        data: { project: PROJECT, projectName: "Atlas", status: "message", text: sampleOrchestratorMessage(UK ? "uk" : "en") } });
      return { ...record, usage: VOICE_CODEX ? { backend: "codex" as const, callSeconds: 252, callFinal: true, plan: voicePlan(), planStartPercent: 21 }
        : { callUsd: 0.19, callFinal: true, callIncomplete: false, month: "2026-10", monthUsd: 0.51, monthCapUsd: 20 } };
    } } : {}),
  };
  /* The underlay: cells that count the clicks that reach them, so a driver can tell a click that passed through
     the lane from one a bubble took. They are not controls, so the character stays wherever it is put. */
  const underlay = params.get("surface") === "underlay";
  const reconnect = params.has("reconnect") ? reconnectEvidence(UK ? "uk" : "en") : null;
  if (reconnect) Object.assign(window, { voiceReconnect: reconnect.controls });
  const buttons = params.get("surface") === "buttons";
  const clicks: Record<string, number> = {};
  Object.assign(window, { voiceUnderlayClicks: clicks });
  return (
    <>
      {underlay ? (
        <div data-voice-underlay style={{ position: "fixed", inset: 0, display: "grid", gridTemplateColumns: "repeat(auto-fill, 40px)", gridAutoRows: 40, background: "var(--color-canvas)" }}>
          {Array.from({ length: Math.ceil(innerWidth / 40) * Math.ceil(innerHeight / 40) }, (_, index) => (
            <div key={index} data-underlay-cell={index} style={{ border: "1px solid var(--color-border)", opacity: 0.6 }} onClick={() => { clicks[index] = (clicks[index] ?? 0) + 1; }} />
          ))}
        </div>
      ) : buttons ? (
        <div data-voice-buttons style={{ position: "fixed", inset: 0, background: "var(--color-canvas)" }}>
          {Array.from({ length: Math.ceil(innerWidth / 100) * Math.ceil(innerHeight / 100) }, (_, index) => (
            <button key={index} type="button" aria-label={`cell ${index}`} style={{ position: "absolute", left: (index % Math.ceil(innerWidth / 100)) * 100 + 40, top: Math.floor(index / Math.ceil(innerWidth / 100)) * 100 + 40, width: 20, height: 20, borderRadius: 4, border: "1px solid var(--color-border)", background: "var(--color-raised)" }} />
          ))}
        </div>
      ) : <Viewer />}
      {VOICE_PRODUCT ? null : <VoiceCompanion adapter={reconnect?.adapter ?? shown} project={PROJECT} defaultCollapsed={params.get("collapsed") === "1"} seat={params.get("seat") === "none" ? false : undefined} preflight={failure ? () => failure : undefined} onOpenSettings={() => { voice.settingsOpened += 1; }} protect={COMPANION_PROTECT} over={COMPANION_OVER} keepOff={COMPANION_KEEP_OFF} head={COMPANION_HEAD} rows={COMPANION_ROWS} reserve={companionReserved} ready={companionShellReady} />}
    </>
  );
}
function CodexCallbacksScene() {
  const [answer, setAnswer] = useState<unknown>(null);
  const scenario = new URLSearchParams(location.search).get("callback") ?? "permissions";
  const unowned = scenario === "uncertain" || scenario === "unavailable";
  const row: RuntimeAttention = {
    id: "callback", conversationId: "callback-thread", kind: scenario === "question" ? "question" : "permission",
    state: "open", unowned, createdAt: "2026-10-15T00:00:00Z",
    request: scenario === "question" ? { questions: [
      { prompt: L("Choose a deployment region", "Виберіть регіон розгортання"), header: L("Region", "Регіон"), isOther: true, options: [{ label: "Europe" }, { label: "Asia" }] },
      { prompt: L("Enter the release note", "Введіть примітку до випуску"), isOther: true },
    ] } : { title: L("Allow the requested network access?", "Дозволити запитаний доступ до мережі?"),
      detail: unowned ? "Recovery outcome" : undefined,
      protocol: { engine: "codex", method: "item/permissions/requestApproval", actions: codexAttentionActions("item/permissions/requestApproval", { permissions: { network: { enabled: true } } }) },
    },
    ...(unowned ? { codexReceipt: {
      identity: { generation: "fixture", threadId: "thread", turnId: "turn", itemId: "item", method: "item/permissions/requestApproval", requestId: 1, approvalId: null },
      requestDigest: "a".repeat(64), receivedAt: "2026-10-15T00:00:00Z",
      recovery: { at: "2026-10-15T00:01:00Z", outcome: scenario === "uncertain" ? "delivery-uncertain" : "callback-unavailable", reason: "process-lost" },
    } } : {}),
  };
  if (scenario === "long-label") {
    row.kind = "question";
    row.request = { question: { prompt: L("Choose the retained value", "Виберіть збережене значення"), options: [{ label: `${"x".repeat(256)}…` }] },
      protocol: { engine: "codex", method: "item/tool/requestUserInput", responseRef: "a".repeat(64) } };
  } else if (scenario === "large-permissions") {
    row.request = { title: L("Allow the requested file access?", "Дозволити запитаний доступ до файлів?"),
      protocol: { engine: "codex", method: "item/permissions/requestApproval",
        actions: projectCodexAttentionActions("item/permissions/requestApproval", { permissions: { fileSystem: {
          read: Array.from({ length: 110 }, (_, i) => `/workspace/${"p".repeat(70)}${i}`),
        } } }, "a".repeat(64)) } };
  }
  return <main className="w-full max-w-2xl p-4" data-codex-callback>
    <AttentionCard attention={row} onAction={setAnswer} onAnswerQuestion={index => setAnswer(questionsResolution(row, [[index]]))}
      onAnswerQuestions={(selected, custom) => setAnswer({ selected, custom })} />
    <output data-callback-answer className="block break-all text-primary">{answer ? JSON.stringify(answer) : ""}</output>
  </main>;
}

/* S6 uses production entry controls and the shared grouping/deck, over the same
   request double as the Viewer. No browser case dispatches archive events here. */
const retainedBuilder = { ...searchImpl2, projectRoot: "/repo", cwd: "/repo", renamable: true };
const retainedArchive = reviewFlow("retained-review", retainedBuilder, searchRev, ["REQUEST_CHANGES", "APPROVE"], 60 * MIN) as unknown as ArchivedReview;
retainedArchive.state = "paused";
const directBuilder = { ...searchImpl1, conversationId: "direct-subject", path: "/direct-subject.jsonl" };
if (PERSISTENT_PARAM && SCENARIO === null) {
  const astra = { model: "gpt-6.3-astra", effort: "persistent" };
  for (const file of files) if (file.engine === "codex") Object.assign(file, astra);
  for (const lane of pipelines) for (const role of [...lane.stages.map((item) => item.effectiveRole), ...lane.runs.flatMap((run) => run.attempts.map((item) => item.effectiveRole))]) if (role?.engine === "codex" || lane.id === "p-links") Object.assign(role!, { engine: "codex" }, astra);
}
const directFiles = [directBuilder, ...[1, 2].map(n => ({ ...searchRev, path: `/direct-review-${n}.jsonl`,
  conversationId: `direct-review-${n}`, mtime: now - (3 - n) * 60,
  durableLineage: { ...searchRev.durableLineage, role: "reviewer", reviewsConversationId: "old-direct-subject", memberships: [] },
  review: { ...searchRev.review, verdict: n === 1 ? "REQUEST_CHANGES" : "APPROVE", findingsCount: 1, observedAt: "2026-09-20T00:00:00Z" },
}))] as FileEntry[];
directFiles.push({ ...directFiles[2]!, path: "/old-direct-review-2.jsonl", migratedTo: "/direct-review-2.jsonl", mtime: now - 1000 });
const directGroup = directReviewFlows({ files: directFiles, flows: [], nowMs: now * 1000,
  conversationAliases: { "old-direct-subject": "direct-subject" }, idleMs: null })[0]!;
if (SCENARIO === "retired-review" && params.get("surface") === "direct-board") {
  board.prefs.manual = [directBuilder.path];
  board.prefs.expanded = [directBuilder.path];
  board.prefs.favorites = [directBuilder.conversationId!];
  board.prefs.desktopBoard = "kanban";
}
function RetiredReviewScene() {
  const mode = new URLSearchParams(location.search).get("surface");
  if (mode === "decks") return <div className="h-full overflow-auto bg-canvas p-2 text-primary">
    <ReviewHistoryHost files={[searchRev, ...directFiles]} />
    {[retainedArchive, directGroup].map((flow, index) => <div key={flow.id} data-retained-deck={index === 0 ? "archive" : "direct"}
      className="mx-auto mb-8 h-[min(660px,calc(100dvh-32px))] w-full max-w-[600px]">
      <RoundDeck flow={flow} focusRound={null} rounds={flow.rounds.map(round => ({ key: `r${round.n}`, round,
        file: index === 0 ? { ...searchRev, proc: null, pid: null, spawn: undefined, renamable: true, waitingInput: { target: "pane", since: now - 60, screenTail: "Retained prompt", menu: null } } : directFiles.find(file => file.path === round.reviewerPath)! }))} />
    </div>)}
  </div>;
  return <Viewer />;
}

/* The team view is read once the fetch double above answers it. */
if (WORKSPACES) void refreshTeamView();
if (SCENARIO === "accepted-creation") void refreshTeamView();
if (HEADER_MENU && new URLSearchParams(location.search).has("member")) void refreshTeamView();
const diskDensity = new URLSearchParams(location.search).get("disk-density");
// Mount the production dock beside the Viewer for shared desktop-host cases.
const dockWidth = new URLSearchParams(location.search).get("dockWidth");
if (dockWidth === "440" || dockWidth === "360") localStorage.setItem(`llvOrchestratorPanelWidth:${PROJECT}`, dockWidth);
/* `?scenario=voice-panel&mic=<name>&panelWidth=<px>`: the composer's live voice call panel with a microphone track of that name,
   at the width of the picture-in-picture window (380) or the phone (390). */
function VoicePanelScene() {
  const { t } = useLocale();
  const query = new URLSearchParams(location.search);
  const [startedAt] = useState(() => Date.now() - 83_000);
  const mic = query.get("mic") ?? "";
  const [stream] = useState(() => {
    const context = new AudioContext();
    const stream = context.createMediaStreamDestination().stream;
    Object.defineProperty(stream.getAudioTracks()[0]!, "label", { value: mic });
    return stream;
  });
  return (
    <div className="p-4" style={{ width: Number(query.get("panelWidth") ?? 380), boxSizing: "content-box" }}>
      <VoiceConversationPanel phase="live" error={null} startedAt={startedAt} stream={stream} lines={[]} t={t} onToggleMic={() => {}} onToggleOutput={() => {}} />
    </div>
  );
}
/* The seat's speed control (`service-tier&speed=1`): a structured Codex seat on GPT-6.1-Sol, on Account B
   (whose catalog lists ultrafast) or `&account=d` Account D (priority only), at the standard tier or
   `&tier=ultrafast` already applied. `&draft=create|rotate` is a launch draft with Ultra chosen. */
const SPEED_PARAMS = new URLSearchParams(location.search);
function SpeedSeatScene() {
  const onD = SPEED_PARAMS.get("account") === "d";
  const tier = SPEED_PARAMS.get("tier");
  const file: FileEntry = {
    ...searchVer2, engine: "codex", root: "codex-sessions", durableLineage: undefined,
    path: onD ? "/fixture/accounts/codex/account-d/sessions/seat.jsonl" : searchVer2.path,
    model: "gpt-6.1-sol", effort: "high", fast: tier === "ultrafast", serviceTier: tier,
  };
  return <RuntimePill file={file} surface="structured" runtimeSettings={{ perTurnEffort: true, perTurnModel: false }} />;
}
/* Persistent mode (`service-tier&persistent=on|off`): the conversation's pill on Astra, and with
   `&surface=controls` the launch, stage and draft controls, with `&surface=guide` the setup guide's roles. On the board, `?persistent=1` puts
   every Codex conversation and stage in the mode (`PERSISTENT_BOARD`). */
if (["maintainer", "relay"].includes(SPEED_PARAMS.get("surface") ?? "") && SPEED_PARAMS.has("persistent")) {
  /* The two pickers on their real reads. Each keeps the choice it is sent, as the server does. */
  const answered = window.fetch;
  const runtime = { engine: "codex", model: "gpt-6.3-astra", effort: "high" };
  const ladder = ["low", "medium", "high", "xhigh", "max"];
  const target = { id: "bot-1", name: "Support bot", answered_by: "install", fallback: "service", enabled: true, project: null, concurrency: 1, hardCapMinutes: 30, ...runtime };
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.startsWith("/api/roles")) return json({ revision: "fixture", health: "ok", roles: [{ id: "maintainer", name: "Maintainer", config: runtime }],
      launchChoices: [{ engine: "codex", models: [{ id: runtime.model, label: "GPT-6.3-Astra", shortLabel: "6.3-Astra", use: "review", efforts: ladder, modes: ["persistent"] }] }] });
    if (url === "/api/external-relay/known") return json({ known: [] });
    if (url.startsWith("/api/external-relay/relays/")) { Object.assign(target, JSON.parse(String(init?.body)).target); return json({ relay: {} }); }
    if (url === "/api/external-relay") return json({ pending: [], status: [], relays: [{ id: "relay-1", origin: "https://relay.example", name: "Example relay", description: "", paused: false,
      owner: { namespace: "example", id: "owner-1", display_name: "Person A", handle: null }, pairedAt: iso(600), targets: [target] }] });
    return answered(input, init);
  }) as typeof fetch;
}
function PersistentMaintainerScene() {
  const phone = innerWidth < 640;
  const settings = { project: "atlas", enabled: true, wakeIntervalMinutes: null, reason: null, monitorPrompt: null, until: null, updatedAt: null, setBy: null };
  const record = { project: "atlas", changed: false, at: iso(0), settings, effective: { ...settings, isDefault: true, configured: false, lapsed: false }, defaults: settings, defaultWakeIntervalMinutes: 60, monitorPromptLength: 0,
    policy: { checkIntervalMinutes: 5, staleAfterMinutes: 15, retryGuardWakes: 2 }, state: null, stateError: null, lastRun: null, lastDelivery: null, journalError: null, cardText: null,
    maintenance: { enabled: true, intervalHours: 3, defaultIntervalHours: 3, minIntervalHours: 1, maxIntervalHours: 168, updatedAt: null, setBy: null, live: null, lastRun: null, nextEligibleAt: null, nextRunAt: null, waitingOn: null, pauseReason: null, runsError: null } };
  const [read] = useState(() => ({ project: "atlas", answer: record, record, failed: false, saving: false, error: null, refresh: async () => {}, clearError: () => {}, save: async () => true }) as unknown as SeatTickSettingsRead);
  const state = useSeatTickDraft(read);
  return <div className={phone ? "w-full" : "w-[360px]"}><SeatTickBody project="atlas" projectName="Atlas" read={read} state={state} surface={phone ? "mobile" : "desktop"} actions={null} page="maintenance" /></div>;
}
/* The setup guide's Roles step, whose builder row is in the mode. */
function PersistentGuideScene() {
  const [session, setSession] = useState(EMPTY_ROLES_SESSION);
  const action = useRef<(() => Promise<boolean>) | null>(null);
  const signedIn = { connected: true, account: null };
  return <div className="w-full max-w-[560px]"><RolesStep statuses={{ claude: signedIn, codex: signedIn, antigravity: { connected: false, account: null } }} settled phone={innerWidth < 640} session={session} onSession={setSession} actionRef={action} /></div>;
}
function PersistentScene({ on }: { on: boolean }) {
  const effort = on ? "persistent" : "xhigh";
  const launch = useAgentLaunchDraft({ storage: { read: (name) => ({ engine: "codex", model: "gpt-6.3-astra", effort, accountId: "default" } as Record<string, string>)[name] ?? "", write: () => {} } });
  const [stageDraft, setStageDraft] = useState({ model: "gpt-6.3-astra", effort, fast: false });
  if (SPEED_PARAMS.get("surface") === "maintainer") return <PersistentMaintainerScene />;
  if (SPEED_PARAMS.get("surface") === "relay") return <div className="w-full max-w-[560px]"><ExternalRelaySection /></div>;
  if (SPEED_PARAMS.get("surface") === "guide") return <PersistentGuideScene />;
  if (SPEED_PARAMS.get("surface") !== "controls") {
    const file: FileEntry = { ...searchVer2, engine: "codex", root: "codex-sessions", durableLineage: undefined, model: "gpt-6.3-astra", effort, effortBeforePersistent: on ? "xhigh" : undefined, fast: false, serviceTier: null };
    return <RuntimePill file={file} surface="structured" runtimeSettings={{ perTurnEffort: true, perTurnModel: false }} />;
  }
  return (
    <div className="flex max-w-[640px] flex-col gap-3" data-persistent-controls>
      <AgentLaunchControls draft={launch} stacked />
      <RuntimeControlsView engine="codex" draft={stageDraft} state="idle" error="" showSpeed={false} withDefaults account="default" onEdit={setStageDraft} onApply={() => {}} />
      <div><DraftRuntimePill launch={launch} /></div>
    </div>
  );
}
function SpeedDraftScene({ mode }: { mode: string }) {
  /* `&inherit=1`: a rotation the operator left untouched, so no speed is chosen and the incumbent's tier carries over. */
  const seeded: Record<string, string> = { engine: "codex", model: "gpt-6.1-sol", effort: "high", speed: SPEED_PARAMS.has("inherit") ? "" : "ultrafast", accountId: SPEED_PARAMS.get("account") === "d" ? "account-d" : "default" };
  const launch = useAgentLaunchDraft({ storage: { read: (name) => seeded[name] ?? "", write: () => {} } });
  return (
    <div className="flex max-w-[640px] flex-col gap-3" data-speed-draft={mode}>
      {mode === "create" ? <RunsOnRow draft={launch} phone={innerWidth < 640} /> : <AgentLaunchControls draft={launch} stacked inheritSpeed />}
      <div><DraftRuntimePill launch={launch} /></div>
    </div>
  );
}

const relayChainEvidence: RelayChatsPayload = { relays: [{ id: "fixture-relay", name: "Example relay", origin: "https://relay.example" }], chats:
  (["member", "admin", "owner"] as const).map((authority, i) => ({ id: `chain-${i}`, relayId: "fixture-relay", relayName: "Example relay", targetId: "fixture-target", targetName: "Support bot", chatKey: "fixture-chat-chain-key", authority,
    engine: "claude", turns: 3, compactions: 0, createdAt: "2026-10-17T10:00:00Z", lastTurnAt: "2026-10-17T10:00:00Z", state: "idle", file: { ...files[0]!, path: `fixture-chain-${i}`, title: `Chain ${i}` } })) };
function SpendCreditsScene() {
  const state = useEngineAccounts("codex");
  return <main className="relative flex min-h-screen items-start justify-center bg-canvas p-2 pt-4 text-primary">
    <div className="relative w-full max-w-[480px]"><AccountsPanel state={state} onClose={() => {}} placement="header" /></div>
  </main>;
}

/* The account row on the surface the case names (`surface=dialog|phone|footer`, `engine=claude|codex`): the real panel or the real
   phone screen over the real store, answered by the case's own routes (`accountRowFrames.ts`). */
function AccountRowScene() {
  const params = new URLSearchParams(location.search);
  const claude = useEngineAccounts("claude");
  const codex = useEngineAccounts("codex");
  /* `next=<id>`: the project's next pick, which the row names in its status popover. */
  const next = params.get("next");
  if (params.get("surface") === "footer") {
    return <main className="h-dvh bg-canvas text-primary"><aside className="flex h-full w-[240px] flex-col justify-end border-r border-border bg-card"><SystemBlock /></aside></main>;
  }
  if (params.get("surface") === "phone") {
    return <main data-account-row-scene="phone" className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-canvas text-primary"><MobileAccountsPanel project={next ? "atlas" : null} /></main>;
  }
  const state = params.get("engine") === "claude" ? claude : codex;
  const projectContext = next ? { project: "atlas", nextChosenAccountId: next, restricted: false, allowed: [], carrying: [], outsidePool: [] } : undefined;
  return <main data-account-row-scene="dialog" className="relative flex min-h-screen items-start justify-center bg-canvas p-2 pt-4 text-primary">
    <div className="relative w-full max-w-[400px]"><AccountsPanel state={state} onClose={() => {}} placement="header" projectContext={projectContext} /></div>
  </main>;
}

if (SCENARIO === "accepted-creation") Object.assign(window, {
  async createAcceptedEvidence() {
    await refreshTeamView();
    const { savedLink, ...config } = await (await fetch("/fixture/config")).json();
    const result = await createAcceptedPipeline(config, savedLink);
    return { id: result.pipeline?.id, accepted: result.accepted, error: result.error, warning: result.warning };
  },
  // The same browser case can exercise the baseline's ordinary create echo.
  refreshAcceptedEvidence: () => acceptedFilesCache.retryPipelineCreationRead?.(),
});

createRoot(document.getElementById("root")!).render(location.pathname === "/year" ? <YearDeck /> : SCENARIO === "link-authorize" ? <LinkAuthorize /> : SCENARIO === "account-row" ? <AccountRowScene /> : SCENARIO === "spend-credits" ? <SpendCreditsScene /> : SCENARIO === "retired-review" && new URLSearchParams(location.search).has("surface") ? <RetiredReviewScene /> : SCENARIO === "workspaces-team" ? <TeamPage initialTab={WORKSPACE_PARAMS.has("members") ? "members" : "workspaces"} initialCreate={WORKSPACE_PARAMS.has("create")} />
  : SCENARIO === "workspaces-page" ? <WorkspacePage id={FIXTURE_WORKSPACE_IDS[(WORKSPACE_PARAMS.get("page") ?? "client") as keyof typeof FIXTURE_WORKSPACE_IDS]} />
  /* `attach`: the draft is created and attaching its issue fails, so the picker keeps it with the reason. */
  : PIPELINE_LINK ? <PipelineTemplatePicker repoDir="/project" onCreate={async () => (PIPELINE_LINK === "attach" ? { pipeline: linkDraft, warning: "the pipeline store is busy; retry" } : {})} onCreated={() => {}} onClose={() => {}} />
  : PIPELINE_INIT ? <PipelineTemplatePicker repoDir="/project" onCreate={async () => ({})} onCreated={() => {}} onClose={() => {}} /> : SCENARIO === "relay-chain-list" ? <RelayChatsView relayId="fixture-relay" payload={relayChainEvidence} /> : dockWidth === "440" || dockWidth === "360" ? (
  <div className="flex h-full min-h-0">
    <OrchestratorDock project={PROJECT} projectName="Atlas" files={files} onClose={() => {}} />
    <div className="min-w-0 flex-1"><Viewer /></div>
  </div>
) : SCENARIO === "codex-callbacks" ? <CodexCallbacksScene /> : SCENARIO === "memory-profile" ? (new URLSearchParams(location.search).get("via") === "row" ? <><LearnedRulesRow project="garden" size="menu" /><LearnedRulesWindowHost /></> : <RulesWindow project={new URLSearchParams(location.search).get("project") ?? "garden"} projectNames={{ orchard: "Orchard" }} focusRule={new URLSearchParams(location.search).get("focus") ?? undefined} onClose={() => {}} />) : SCENARIO === "voice-panel" ? <VoicePanelScene /> : VOICE ? voiceCompanionScene() : diskDensity ? (
  /* `full`: the phone's block; anything else: the sidebar's, alone at the foot of a column as high as the window, because the block takes a share of that height. */
  diskDensity === "full"
    ? <div className="bg-panel" style={{ marginTop: "auto" }}><ResourcesFooter /></div>
    : <div className="flex flex-col justify-end bg-card" style={{ width: 240, height: "100vh" }}><SystemBlock /></div>
) : SPEND === "pair" && params.has("narrowPair") ? (
  /* A narrow pointer preview exercises both interactive badges together.
     Touch devices use the Viewer's passive faces and task screen below. */
  <div className="kb gap-2 p-2" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", alignContent: "center" }}>
    {tasks.map(item => <article key={item.id} className="card" data-kanban-card={`task:${item.id}`}>
      <h3 className="title">{item.text.split("\n")[0]}</h3>
      <div className="card-state"><TaskSpendMarks taskId={item.id} interactive /></div>
    </article>)}
  </div>
) : SCENARIO === "task-queue-preview" ? queueTaskPreview : SCENARIO === "native-queue-proof" ? queueProofPreview : SCENARIO === "service-tier" || SCENARIO === "role-defaults" ? (
  SPEED_PARAMS.has("persistent") && !SPEED_PARAMS.has("mapping") ? <div className="p-6" style={{ paddingTop: SPEED_PARAMS.has("surface") ? 24 : 480 }}><PersistentScene on={SPEED_PARAMS.get("persistent") === "on"} /></div> : SPEED_PARAMS.has("draft") ? <div className="p-6"><SpeedDraftScene mode={SPEED_PARAMS.get("draft")!} /></div>
  : SPEED_PARAMS.has("speed") ? <div className="p-6" style={{ paddingTop: 400 }}><SpeedSeatScene /></div>
  : new URLSearchParams(location.search).has("mapping") ? <div className="p-6"><AgentMappingTable statuses={{ claude: { connected: true, account: null }, codex: { connected: true, account: null } }} layout={innerWidth < 640 ? "card" : "table"} onConnect={() => {}} /></div> : <div className="p-6" style={{ paddingTop: 400 }}>
    <RuntimePill file={{ ...searchVer2, engine: "codex", root: "codex-sessions", model: "gpt-6-astra", effort: "high", fast: true, serviceTier: "ultrafast" }} surface="structured" runtimeSettings={{ perTurnEffort: true, perTurnModel: false }} />
  </div>
) : <Viewer />);
