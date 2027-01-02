"use client";

import { SeatAccountWarning, useSeatLaunchDraft } from "@/components/orchestrator/seatAccount";
import { Bot, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, LoaderCircle, LogIn, Maximize2, PanelLeft, PanelTop, RefreshCw, RotateCcw, ScrollText, TriangleAlert, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  AgentLaunchControls,
  launchEngineLabel,
  openLaunchSignIn,
  useLaunchAccountCatalog,
  useLaunchReadiness,
  type LaunchAccountCatalog,
  type LaunchDraftStorage,
} from "@/components/draft/AgentLaunchControls";
import { refreshRuntime } from "@/hooks/useRuntime";
import { useSeatLocale } from "@/hooks/useSeatLocale";
import { requestFilesRefresh } from "@/lib/filesEvents";
import { useLocale, type MessageKey } from "@/lib/i18n";
import {
  ORCHESTRATOR_PROMPT_VERSION,
  ORCHESTRATOR_SPAWN_CONFIG,
  ORCHESTRATOR_SYSTEM_PROMPT,
} from "@/lib/orchestrator/prompt";
import { PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import type { OrchestratorSeat } from "@/lib/orchestrator/seats";
import { seatRole, seatTitleKey } from "@/lib/roleFrames";
import type { BoardTask } from "@/lib/tasks/types";
import { PrototypeNoticeChip } from "@/components/prototypeReview/PrototypeNoticeRow";
import type { FileEntry } from "@/lib/types";

import { decisionLine } from "../attention/decision";
import { FeedSkeleton } from "../skeletons";
import { RoleAvatar } from "../brand/RoleAvatar";
import { RoleFrameMark } from "../RoleFrameMark";
import { ProcessStatusControls } from "../TaskHeader";
import { seatDraftReadiness, useOrchestratorDraftPrefill, useOrchestratorDraftReveal, usePendingSeatConfirm } from "./draftPrefill";
import { FailureTime } from "./FailureTime";
import { SeatBlockedNotice } from "./SeatBlockedNotice";
import { IncumbentHeader } from "./IncumbentHeader";
import { SeatRecoveryAlarm } from "./SeatRecoveryAlarm";
import { takeSeatReplaceRequest, useSeatReplaceRequest } from "./seatReplaceRequest";
import { MandateDiff } from "./MandateDiff";
import { incumbentHostLive, type OrchestratorIncumbent } from "./incumbent";
import { DeputyTwin, liveSeatDeputy, SeatDeputyChip } from "./SeatDeputyChip";
import { OrchestratorConversation } from "./OrchestratorConversation";
import { PreviousSeatsControl } from "./PreviousSeats";
import { SeatSettings } from "./SeatSettings";
import { RunsOnRow } from "./RunsOnRow";
import {
  deriveOrchestratorPanelState,
  deriveRotateDraftState,
  mandateSummaryOf,
  orchestratorQuietBannerEligible,
  rotateMandateBase,
  rotateMandateLine,
  rotateMandateView,
  SEAT_BIND_TIMEOUT_MS,
  SEAT_BADGE_WORD,
  seatBadgeOf,
  seatBindPending,
  seatIncidentShows,
  seatFailureCopy,
  seatRequestSettled,
  stuckSeatIntent,
  vacatedSeatReplacement,
  type OrchestratorPanelState,
  type OrchestratorSeatStatus,
  rotationBannerLines,
  telegramActionLine,
  type RotationHint,
  type SeatBadge,
  type SeatBindFailure,
  type SeatTransition,
} from "./seatState";
import { useOrchestratorIncumbent } from "./useOrchestratorIncumbent";
import { useOrchestratorSeat, type OrchestratorSeatRead } from "./useOrchestratorSeat";
import { useSeatConfirm, type SeatConfirmFlow } from "./useSeatConfirm";
import { useSeatFile } from "./useSeatFile";
import { useSeatSurface } from "./useSeatSurface";
import { DecisionColumn, DecisionStripLine, defaultDecisionTab, useOpenDecisionCount, type DecisionTab } from "@/components/decisions/DecisionColumn";
import { takeLegatusNeedsRequest, useDecisionSurface, useLegatusNeedsRequest } from "@/components/decisions/decisionSurface";
import { ALL_DECISIONS } from "@/components/decisions/useOperatorDecisions";
import { effortBody, speedBody } from "@/components/ReasoningControls";

/* The report log beside the chat (#2146). It first opened at a 720 px seat
   as a 300 px column, which left the chat 420 px; the chat now keeps at least
   1.5 times that, and the log is never narrower than a readable column. */
/** The narrowest chat the log may sit beside. */
export const REPORT_LOG_CHAT_MIN_WIDTH = 630;
/** The log column's width range; between the two it is 34% of the seat. */
export const REPORT_LOG_MIN_WIDTH = 360;
export const REPORT_LOG_MAX_WIDTH = 440;
/** The seat's width from which the report log sits beside the chat. */
export const REPORT_LOG_SPLIT_WIDTH = REPORT_LOG_CHAT_MIN_WIDTH + REPORT_LOG_MIN_WIDTH;
const reportLogBesideKey = (project: string) => `llvReportLogBeside:${project}`;

/** Whether the log beside the chat is open for `project`: open unless hidden. */
function readReportLogBeside(project: string): boolean {
  try {
    return window.localStorage.getItem(reportLogBesideKey(project)) !== "0";
  } catch {
    return true;
  }
}

function rememberReportLogBeside(project: string, open: boolean): void {
  try {
    window.localStorage.setItem(reportLogBesideKey(project), open ? "1" : "0");
  } catch {
    /* private mode */
  }
}

/**
 * How often an UNBOUND seat re-asks the status read while its attempts are
 * failing (issue #1189).
 *
 * The incumbent poll's own cadence answers «how full is the context window»,
 * which moves over tens of minutes. This one answers «where does the seat's
 * conversation live now», during the seconds a restarting viewer is unable to
 * say — so it is set by the bound the dock is held to
 * ({@link SEAT_BIND_TIMEOUT_MS}), with room for several attempts inside it.
 */
export const UNBOUND_STATUS_RETRY_MS = 2_000;

/** Create and rotate keep SEPARATE drafts: they are different decisions about
    different orchestrators, and a half-written rotation must never overwrite the
    create draft the operator would need if the seat were vacated. */
const storageKey = (flow: string, project: string, name: string) => `llvOrchestrator${flow}:${project}:${name}`;

function readField(flow: string, project: string, name: string): string {
  if (typeof window === "undefined") return "";
  try {
    return window.sessionStorage.getItem(storageKey(flow, project, name)) ?? "";
  } catch {
    return "";
  }
}

function writeField(flow: string, project: string, name: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    if (value) window.sessionStorage.setItem(storageKey(flow, project, name), value);
    else window.sessionStorage.removeItem(storageKey(flow, project, name));
  } catch {
    /* private mode */
  }
}

const readDraftField = (project: string, name: string) => readField("Draft", project, name);
const writeDraftField = (project: string, name: string, value: string) => writeField("Draft", project, name, value);

/** One flow's persistence, as the shared launch module's own storage seam. */
const flowStorage = (flow: string, project: string): LaunchDraftStorage => ({
  read: (name) => readField(flow, project, name),
  write: (name, value) => writeField(flow, project, name, value),
});

/**
 * The per-project orchestrator surface (PRD #976 slices A and B).
 *
 * ONE panel, every state designed (`./seatState`):
 *
 *  - `draft` — three sentences saying what this thing is, the same launch
 *    pickers every other draft offers, and the default mandate in a textarea
 *    the operator edits freely — folded behind its own disclosure (#1163), so
 *    the draft opens on what the orchestrator does rather than on 58 lines of
 *    rules. The edited text IS what gets delivered; there is no second
 *    «mandate» concept anywhere in the UI, and no cwd field — the project's own
 *    root is the cwd.
 *  - `creating` — the durable receipt, while the seat intent settles.
 *  - `intent-error` — the stored terminal error, ABOVE the draft it came from,
 *    so the operator can read it, fix the mandate, and retry in place. Never
 *    hidden, never a dead end.
 *  - `live` / `stalled/dead` / `rotation-recommended` — the real conversation
 *    (`OrchestratorConversation`), under a header row that finally names the
 *    INCUMBENT (`./IncumbentHeader`): engine, model, account, context fullness.
 *  - `rotate` — the same draft form again, prefilled from the incumbent, over
 *    the conversation it is replacing. The server composes the handoff; a
 *    rotation that fails leaves the incumbent exactly where it was.
 *
 * Confirm goes to `POST /api/orchestrator/seat`, rotation to `POST
 * /api/orchestrator/rotate` — one durable intent each, idempotent on
 * `clientRequestId` (`./useSeatConfirm`) — and never to raw `/api/spawn`, which
 * would mint a worker with no seat behind it.
 *
 * NOTHING here rotates on its own. The recommendation is words; the button is
 * the only rotation in the product.
 */
/** What the Legatus screen hands its seat (docs/design/legatus/build-plan.md, slice 4). */
export interface LegatusSeatSlots {
  /** Under the header: the incident when one is open, the next wake, the load gauge, the autonomy disclosure. */
  belowHeader: ReactNode;
  /** The column beside the chat: every project's forms, the reports, «Answered for you». */
  column: (tab: DecisionTab, onTab: (tab: DecisionTab) => void, focus: { reviewId?: string; nonce: number } | null) => ReactNode;
  /** The forms waiting across projects: the header button's own number. */
  count: number;
  /** The header's second row, the phone card's own: the tick's schedule, the
      engine, the machine's workers. The seat's controls stand behind the
      header's settings button. */
  facts: ReactNode;
  /** An incident is open: the header's word and dot say so. */
  incident?: boolean;
}

export function OrchestratorPanel({
  project,
  projectName,
  projectCwd,
  files,
  onClose,
  variant = "dock",
  collapsed = false,
  placement = "top",
  onTogglePlacement,
  onOpenWindow,
  onSeatSignal,
  seatTasks,
  seatRead,
  legatus,
}: {
  project: string;
  projectName: string;
  projectCwd?: string;
  files: readonly FileEntry[];
  /** The dock's close; on the seat, the Collapse/Expand toggle. */
  onClose: () => void;
  /** `seat`: the kanban board's orchestrator above its columns (#1695), in the
      approved prototype's header. The seat never hides, so its one header
      control collapses the panel to that header instead of closing it. */
  variant?: "dock" | "seat";
  collapsed?: boolean;
  /** Where the seat frame sits (#1841): above the columns or at their side.
      Collapsed at the side, the head becomes a 44 px rail. */
  placement?: "top" | "side";
  /** The seat head's placement switch; absent draws none. */
  onTogglePlacement?: () => void;
  /** Opens the seat's conversation in the board's agent window (#2612), from
      the head's expand button; `from` is that button. Absent draws none. */
  onOpenWindow?: (file: FileEntry, from: HTMLElement, placeholder: string) => void;
  /** The seat's state word and unread marker, for the header toggle's dot. */
  onSeatSignal?: (signal: SeatSignal) => void;
  /** The project's tasks as the page carries them: the titles and notes of
      the seats the Previous seats popover lists (#1841). */
  seatTasks?: readonly BoardTask[];
  /** A read of this project's seat its host already keeps (the kanban board,
      for the same project and cwd): the panel uses it and polls nothing. */
  seatRead?: OrchestratorSeatRead;
  /** The Legatus seat (docs/design/legatus/build-plan.md, slice 4): its own
      title and mark, the lines under its header, and a column over every
      project's forms in place of the project's own. */
  legatus?: LegatusSeatSlots;
}) {
  const { t } = useSeatLocale(project);
  const ownRead = useOrchestratorSeat(seatRead ? null : project, projectCwd);
  const { status, failed, refresh } = seatRead ?? ownRead;
  const liveDeputy = liveSeatDeputy(status?.deputies);
  const [formError, setFormError] = useState<string | null>(null);
  const [mandate, setMandateState] = useState(() => readDraftField(project, "mandate") || ORCHESTRATOR_SYSTEM_PROMPT);
  /* The conversation the open rotate draft is replacing. Non-null IS the rotate
     mode, and matching it against the current seat is what closes the draft the
     moment the successor lands — no completion callback, no stale flag. */
  const [rotateFrom, setRotateFrom] = useState<string | null>(null);
  /* Opening the rotate draft is a read first: see `openRotate`. */
  const [rotateOpening, setRotateOpening] = useState(false);

  /* ONE account catalog for both drafts: they offer the same accounts, and the
     rotate draft must not re-fetch `/api/accounts` every time it opens. */
  const catalog = useLaunchAccountCatalog();
  const draftStorage = useMemo(() => flowStorage("Draft", project), [project]);
  const rotateStorage = useMemo(() => flowStorage("Rotate", project), [project]);
  const launch = useSeatLaunchDraft(project, {
    storage: draftStorage,
    catalog,
    initialEngine: ORCHESTRATOR_SPAWN_CONFIG.engine,
    initialModel: ORCHESTRATOR_SPAWN_CONFIG.model,
    initialEffort: ORCHESTRATOR_SPAWN_CONFIG.effort,
  });
  /* The setup guide's tour opens this draft prefilled (#1876 slice 3). */
  useOrchestratorDraftPrefill(project, launch);

  const setMandate = (value: string) => {
    setMandateState(value);
    /* Stored only while it differs from the default: an untouched draft should
       follow the approved prompt forward rather than pin yesterday's copy. */
    writeDraftField(project, "mandate", value === ORCHESTRATOR_SYSTEM_PROMPT ? "" : value);
  };

  const seatConversationId = status?.seat?.conversationId ?? null;
  const seated = Boolean(seatConversationId && status?.seat);
  /* The incumbent's wear is only a question while there IS an incumbent; a
     project sitting on its draft asks nothing. */
  const { incumbent: read, stale: readStale, refresh: refreshIncumbent } = useOrchestratorIncumbent(project, seated);
  /* A reading is only about the conversation it names. Right after a rotation
     the seat has already advanced to the successor while this slower poll still
     describes the predecessor — showing that as «the incumbent» would put the
     retired orchestrator's model and context in the successor's header. */
  const incumbent = read && read.conversationId === seatConversationId ? read : null;
  const telegramLine = telegramActionLine(t, incumbent?.telegram);
  /* The DURABLE id is the key, and the status read's `transcriptPath` is that id
     resolved through the registry's current generation — which is what binds a
     seat whose recorded path was replaced by a re-host (issue #1182). The
     recorded path stays a hint, tried last. */
  const seatPath = status?.seat?.path ?? null;
  const currentPath = incumbent?.transcriptPath ?? null;
  const { file, transcriptMissing, transcriptPending, retryTranscript } = useSeatFile({
    project, files, conversationId: seatConversationId, seatEpoch: status?.seat?.seatEpoch ?? null, seatPath, currentPath,
    enabled: seated && !collapsed,
  });
  const surface = useSeatSurface(file);

  /* The report log (#2146): a column right of the chat while the seat sits on
     top and is at least REPORT_LOG_SPLIT_WIDTH wide, open unless the operator
     hid it for this project; narrower, it takes the transcript's place when
     asked, with the composer kept under it. */
  const panelRef = useRef<HTMLElement | null>(null);
  const [panelWidth, setPanelWidth] = useState(0);
  useEffect(() => {
    const node = panelRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setPanelWidth(entry?.contentRect.width ?? 0));
    observer.observe(node);
    setPanelWidth(node.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, []);
  const reportsSplit = variant === "seat" && placement === "top" && panelWidth >= REPORT_LOG_SPLIT_WIDTH;
  const [beside, setBeside] = useState(() => ({ project, open: readReportLogBeside(project) }));
  if (beside.project !== project) setBeside({ project, open: readReportLogBeside(project) });
  const reportsBeside = beside.project === project ? beside.open : readReportLogBeside(project);
  const [reportsInPlace, setReportsInPlace] = useState(false);
  const reportsOpen = reportsSplit ? reportsBeside : reportsInPlace;
  const toggleReports = () => {
    if (!reportsSplit) {
      setReportsInPlace((open) => !open);
      return;
    }
    const next = !reportsBeside;
    setBeside({ project, open: next });
    rememberReportLogBeside(project, next);
  };
  /* The same column holds the project's open decisions (variant 3 of
     docs/design/operator-decision-forms.md): «Рішення» while any wait,
     «Звіти» otherwise, until the operator picks a tab. */
  const projectDecisionCount = useOpenDecisionCount(project);
  const openDecisionCount = legatus ? legatus.count : projectDecisionCount;
  const [tabChoice, setTabChoice] = useState<{ project: string; tab: DecisionTab } | null>(null);
  const columnTab = tabChoice?.project === project ? tabChoice.tab : defaultDecisionTab(openDecisionCount);
  const chooseTab = (tab: DecisionTab) => setTabChoice({ project, tab });
  const [decisionFocus, setDecisionFocus] = useState<{ reviewId?: string; nonce: number } | null>(null);
  const openDecisions = (reviewId?: string) => {
    if (collapsed && variant === "seat") onClose();
    chooseTab("decisions");
    setDecisionFocus((held) => ({ reviewId, nonce: (held?.nonce ?? 0) + 1 }));
    if (!reportsSplit) { setReportsInPlace(true); return; }
    setBeside({ project, open: true });
    rememberReportLogBeside(project, true);
  };
  /* The folded seat's one live signal (issue #1802): a reply that landed while
     the panel was away. Expanded, the transcript IS the reading, so every
     reply the operator can see is marked seen; folded, a newer one than the
     last seen turns the marker on. Nothing is polled for it — the seat's file
     already carries the timestamp. */
  const lastReplyAt = file?.lastAssistantMessageAt ?? null;
  const seenReplyAt = useRef<number | null>(lastReplyAt);
  /* On a fresh tab the seat read has not answered yet, so the FIRST render of a
     folded seat carries no timestamp. Whatever timestamp arrives first is the
     baseline, folded or not — otherwise yesterday's reply would be marked on
     every page load. Only a reply that moves past a baseline already in hand is
     unread. */
  if (seenReplyAt.current === null) seenReplyAt.current = lastReplyAt;
  useEffect(() => {
    if (!collapsed) seenReplyAt.current = lastReplyAt;
  }, [collapsed, lastReplyAt]);
  const unreadReply = collapsed && lastReplyAt !== null && seenReplyAt.current !== null && lastReplyAt > seenReplyAt.current;

  /* How long this seat has gone unbound, so «opening…» can be BOUNDED. */
  const bindPending = seated && seatBindPending(file, surface);
  const unboundForMs = useUnboundFor(bindPending, seatConversationId ?? "");
  useEffect(() => {
    if (seated) void refreshIncumbent();
  }, [seatConversationId, seated, refreshIncumbent]);
  /* A seat this reading could not bind asks for a FRESH one, off the poll's own
     cadence: that cadence is set for context wear, which moves over tens of
     minutes, while `transcriptPath` — the durable id resolved through the
     registry's current generation — is the very thing a re-hosted seat needs
     re-read (#1182). Gated on a reading already being in hand, so it never
     races the first read above, and hung on the EDGE, so a seat that stays
     unbound re-asks once rather than on every commit. */
  const unboundWithReading = bindPending && incumbent !== null;
  useEffect(() => {
    if (unboundWithReading) void refreshIncumbent();
  }, [unboundWithReading, refreshIncumbent]);
  /* One ask is not enough while the answer is the thing that is missing. A
     status read that FAILS — the restart this panel is waiting out is exactly
     when it does — leaves the retained reading stale with the trigger above
     already spent, so nothing asks again until the 60 s wear poll: the bound
     passes with no live-host evidence, which is also the evidence a Re-bind
     control needs before it may be offered (issue #1189). So while the seat is
     unbound and no attempt has answered, the SAME read is taken again on a
     bounded cadence. It stops the moment one lands — a fresh reading either
     binds the seat or lets the bound name what is missing — and it designates,
     rotates and spawns nothing on the way. */
  const unboundWithoutFreshReading = bindPending && readStale;
  useEffect(() => {
    if (!unboundWithoutFreshReading) return;
    const timer = setInterval(() => void refreshIncumbent(), UNBOUND_STATUS_RETRY_MS);
    return () => clearInterval(timer);
  }, [unboundWithoutFreshReading, refreshIncumbent]);
  /* Runtime binding needs fresh host evidence. Transcript lookup has its own deadline. */
  const hostLive = !readStale && incumbentHostLive(incumbent);
  /**
   * Re-bind refreshes the seat, transcript, board and runtime observations.
   */
  const rebind = () => {
    void refresh();
    void refreshIncumbent();
    retryTranscript();
    requestFilesRefresh();
    void refreshRuntime();
  };

  const create = useSeatConfirm({ url: "/api/orchestrator/seat", project, storage: draftStorage, field: "requestId", status, refresh });
  const rotate = useSeatConfirm({ url: "/api/orchestrator/rotate", project, storage: rotateStorage, field: "requestId", status, refresh });

  const state = deriveOrchestratorPanelState({
    status,
    statusFailed: failed,
    /* Only one of the two flows can be in play — the create draft exists only
       without a seat, the rotate draft only with one — so their outcomes fold
       into the one derivation without ever masking each other. */
    submitting: create.submitting || rotate.submitting,
    submitFailure: create.failure ?? rotate.failure,
    file,
    surface,
    incumbent,
    incumbentFresh: !readStale,
    hostLive,
    unboundForMs,
    transcriptMissing,
    transcriptPending,
    /* The seat «needs you» while a form of its project waits, as «Needs you» counts.
       Legatus's seat says only what its own turn does: its card's «Needs you N»
       already counts every form, and the phone card reads the same word. */
    formsWaiting: !legatus && openDecisionCount > 0,
  });
  /**
   * A rotation whose outcome is not yet settled KEEPS the panel, even after the
   * incumbent's card is closed underneath it (`exists: false`).
   *
   * Vacancy is real and the panel does return to the draft (PRD decision 4),
   * once the rotation in the air has settled. Handing the surface to the
   * create draft there strands the rotation: its retained key is reachable only
   * from this flow, and the create draft's retry posts a DIFFERENT key at the
   * seat route, which refuses over a seat that is still designated. So the
   * rotate draft stays until its own outcome is known, and then gives way.
   */
  /* Read at each render; the seat poll re-renders as the intent ages. */
  const stuckIntent = stuckSeatIntent(status);
  const rotateUnsettled = rotate.submitting
    || (rotate.failure !== null && !seatRequestSettled(status, rotate.failure.clientRequestId));
  const rotatingLive = state.kind === "live" && rotateFrom !== null && rotateFrom === state.conversationId;
  const rotatingVacant = state.kind !== "live" && rotateFrom !== null && rotateUnsettled && status?.seat != null;
  const rotating = rotatingLive || rotatingVacant;
  /* The seat's state as one word and one tone: the head's word, the side
     rail's dot and the header toggle's dot all read this. */
  const incident = seatIncidentShows(state, legatus?.incident);
  const signal: { label: string; tone: SeatWordTone } = incident ? { label: t("legatus.incident.word"), tone: "failed" } : seatWordOf(t, state);
  const seatEngine = file?.engine ?? status?.seat?.engine ?? null;
  const signalRef = useRef(onSeatSignal);
  signalRef.current = onSeatSignal;
  const seatLive = state.kind === "live" && !rotating;
  useEffect(() => {
    signalRef.current?.({ tone: signal.tone, label: signal.label, unread: unreadReply, live: seatLive });
  }, [signal.tone, signal.label, unreadReply, seatLive]);

  /** `replayRequestId` re-posts an EXISTING durable intent by its own key — the
      seat command then completes that intent with ITS original mandate, so the
      text sent here cannot become a second variant. */
  const confirmCreate = (replayRequestId?: string | null) => {
    if (!replayRequestId && (launch.accountPending || launch.accountMissing)) return;
    /* Trim ASKS whether there is a mandate at all. It never ANSWERS with one:
       what the textarea holds is what the orchestrator is sent, byte for byte,
       blank lines and all (PRD #976 decision 3). */
    if (!mandate.trim()) {
      setFormError(t("orchPanel.mandateRequired"));
      return;
    }
    setFormError(null);
    void create.submit({
      body: {
        project,
        mandate,
        engine: launch.engine,
        ...(launch.model ? { model: launch.model } : {}),
        ...effortBody(launch.effort, launch.effortBeforePersistent),
        ...speedBody(launch.engine, launch.speed),
        ...(launch.launchAccountId ? { accountId: launch.launchAccountId, outsideAccountId: launch.outsideAccountId } : {}),
        /* The project's own root, resolved by the shell — the operator never
           types a directory for their own project's orchestrator. Absent, the
           seat route resolves the project's newest checkout itself. */
        ...(projectCwd ? { cwd: projectCwd } : {}),
        /* Only an UNEDITED mandate is a version of the approved prompt; an
           edited one is bespoke and records no version. The predicate is the
           one the summary reads from, so «untouched» means the same thing in
           the body as it does on screen. */
        ...(mandate === ORCHESTRATOR_SYSTEM_PROMPT ? { promptVersion: ORCHESTRATOR_PROMPT_VERSION } : {}),
        /* The seat OUTLIVES its conversation: closing the card leaves the
           record designated, and a plain spawn over a designated seat is
           refused as an accidental rotation. That refusal is right in general
           and wrong here — this draft exists BECAUSE the operator closed that
           conversation (PRD decision 4), so it says what it means and the
           «returns to draft» promise is one the button can keep. */
        ...vacatedSeatReplacement(status),
      },
      launch: { draft: launch, cwd: projectCwd ?? "", firstMessage: mandate },
    }, replayRequestId);
  };

  /* The setup guide's Create (#2166 §2.2): once this draft is ready, its own
     Confirm is pressed for the operator, once. */
  usePendingSeatConfirm(project, launch, seatDraftReadiness(state.kind), () => confirmCreate());

  /**
   * Open the rotate draft — on the incumbent's OWN parameters.
   *
   * «The same draft, prefilled» (PRD decision 4) is true only if those
   * parameters are in hand when the form MOUNTS: the shared launch module reads
   * its defaults once, in its initializers, so a draft opened before the status
   * read answered prefills the generic orchestrator defaults and never corrects
   * itself. So the read comes first and the button says it is working.
   */
  const openRotate = async (conversationId: string) => {
    setRotateOpening(true);
    try {
      await refreshIncumbent();
    } finally {
      setRotateOpening(false);
      setRotateFrom(conversationId);
    }
  };

  /* The alarm's Replace: the draft is the seat's own, so a folded seat unfolds
     first. Folded, the draft would be drawn inside a seat that shows only its
     header, and the press would have taken the alarm away and shown nothing. */
  const replaceFromAlarm = (conversationId: string) => {
    if (collapsed && variant === "seat") onClose();
    void openRotate(conversationId);
  };
  /* «Replace Legatus» pressed on a project board lands here and opens this
     seat's draft once, for the conversation it was pressed for. */
  const replaceRequest = useSeatReplaceRequest();
  const liveConversation = state.kind === "live" && !rotating ? state.conversationId : null;
  useEffect(() => {
    if (!replaceRequest || !liveConversation || !takeSeatReplaceRequest(project, liveConversation)) return;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- a Replace pressed on another screen opens this draft once */
    replaceFromAlarm(liveConversation);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one request opens the draft once
  }, [replaceRequest, liveConversation, project]);
  /* A press on «Needs you» anywhere opens the Legatus column on its first tab. */
  const needsNonce = useLegatusNeedsRequest();
  const isLegatus = Boolean(legatus);
  /* The seat's role and name follow its project: Legatus's own seat is Legatus, in the dock too. */
  const role = seatRole(project);
  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- a press on «Needs you» elsewhere opens this column once */
    if (isLegatus && takeLegatusNeedsRequest()) openDecisions();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one request opens the column once
  }, [isLegatus, needsNonce]);
  const decisionColumn = legatus
    ? legatus.column(columnTab, chooseTab, decisionFocus)
    : <DecisionColumn project={project} tab={columnTab} onTab={chooseTab} focus={decisionFocus} />;
  const reportsAvailable = state.kind === "live" && !rotating && Boolean(file) && !collapsed;
  /* While this panel can draw the column, a request for the project's
     decisions («Чекають на вас», a pointer in a feed) opens it here. */
  useDecisionSurface(project, state.kind === "live" && !rotating && Boolean(file), (request) => openDecisions(request.reviewId));
  /* The conversation the expand button opens: the live seat's, outside a rotation. */
  const windowFile = state.kind === "live" && !rotating ? file : null;
  const reportsToggle = reportsAvailable ? (
    <button
      type="button"
      className={variant === "seat"
        ? "icon-btn seat-dock seat-reports"
        : `flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${reportsOpen ? "bg-accent-soft text-accent" : "bg-canvas text-muted hover:text-primary"}`}
      data-report-log-toggle={reportsOpen ? "open" : "closed"}
      aria-pressed={reportsOpen}
      onClick={toggleReports}
      aria-label={t(reportsOpen ? "reportLog.hide" : "reportLog.show")}
      title={t(reportsOpen ? "reportLog.hide" : "reportLog.show")}
    >
      <ScrollText className={variant === "seat" ? undefined : "h-4 w-4"} aria-hidden />
    </button>
  ) : null;

  return (
    <section
      ref={panelRef}
      className="flex h-full min-h-0 min-w-0 flex-col bg-card"
      data-orchestrator-panel={project}
      data-orchestrator-state={state.kind}
      data-orchestrator-mode={rotating ? "rotate" : "default"}
      aria-label={t("orchPanel.regionAria", { project: projectName })}
      {...(variant === "dock" ? { "data-role-host": "dock", "data-role": role } : {})}
    >
      {variant === "seat" && collapsed && placement === "side" ? (
        /* Side, collapsed: a 44 px rail, one button whose dots keep the state
           and an unread reply readable. */
        <button
          type="button"
          className="seat-rail"
          data-seat-collapse
          data-seat-rail=""
          aria-expanded={false}
          aria-label={t("orchPanel.railAria", { state: signal.label })}
          title={t("orchPanel.seatExpand")}
          onClick={onClose}
        >
          {role === "legatus" ? (
            <span data-legatus-mark="" className="inline-flex shrink-0"><RoleAvatar role="legatus" size={26} /></span>
          ) : (
            <span className={`av ${seatEngine === "codex" ? "codex" : "claude"}`} aria-hidden>
              <Bot />
            </span>
          )}
          <i className={`rail-dot ${signal.tone}`} title={signal.label} data-seat-rail-state={signal.tone} />
          {unreadReply ? <i className="rail-dot unread" title={t("orchPanel.seatUnreadReply")} data-seat-unread="" /> : null}
          <span className="grow" />
          <span className="rail-expand" aria-hidden><ChevronRight /></span>
        </button>
      ) : variant === "seat" ? (
        <header className="seat-head" data-seat-head={collapsed ? "strip" : "full"}>
          <RoleFrameMark role={role} />
          {/* docs/design/ghost-seat.md §6.5: while the seat's parallel self
              runs, the avatar gains its outline twin and a chip beside the
              state points at the block in the feed. The avatar is Delegatus
              in the orchestrator's headset (docs/design/role-avatars.md), or
              in Legatus's crested helmet on Legatus's seat; the engine and
              model keep their chips in the incumbent row. */}
          <span className="relative inline-flex shrink-0">
            {role === "legatus"
              ? <span data-legatus-mark="" className="inline-flex shrink-0"><RoleAvatar role="legatus" size={26} /></span>
              : <RoleAvatar role="orchestrator" size={26} />}
            {liveDeputy ? <DeputyTwin project={project} engine={seatEngine ?? "claude"} avatarPx={26} /> : null}
          </span>
          <span className="seat-title">
            <strong>{t(seatTitleKey(project))}</strong>
            {collapsed || legatus ? null : <span className="proj" title={projectName}>{projectName}</span>}
            {incident ? (
              <span className="state failed" data-orchestrator-badge="incident"><i aria-hidden />{signal.label}</span>
            ) : <StateBadge state={state} file={file} word />}
            {liveDeputy && !collapsed ? <SeatDeputyChip project={project} deputy={liveDeputy} /> : null}
          </span>
          {state.kind === "loading" || failed ? null : (
            <PreviousSeatsControl project={project} status={status} tasks={seatTasks} compact={collapsed || placement === "side"} currentEngine={seatEngine} />
          )}
          {/* Who holds the seat and its host control: the header's second
              row, under the title, in both placements. On one row they drew
              the context meter and the stale-mandate chip over Stop host and
              Rotate: the title, Previous seats and Fold already take most of
              the seat's at most 1040 px, and the incumbent needs about 600
              more in Ukrainian. */}
          {state.kind === "live" && !rotating && !collapsed ? (
            <span className="seat-meta">
              {legatus ? legatus.facts : <IncumbentHeader
                inline
                project={project}
                projectName={projectName}
                incumbent={incumbent}
                file={file}
                catalog={catalog}
                predecessorConversationId={state.seat.predecessorConversationId}
                promptVersion={state.seat.promptVersion}
                rotating={rotating}
                opening={rotateOpening}
                onRotate={() => void openRotate(state.conversationId)}
                hostControls={file ? <ProcessStatusControls file={file} hideChip compact /> : null}
              />}
            </span>
          ) : null}
          {state.kind === "live" && !collapsed && file && rotating ? <ProcessStatusControls file={file} hideChip compact /> : null}
          <span className="grow" />
          {/* Folded, the composer and its notice lines are put away: the strip
              keeps the word that a prototype waits. */}
          {collapsed ? <PrototypeNoticeChip project={project} /> : null}
          {unreadReply ? (
            <span className="seat-unread" data-seat-unread="" title={t("orchPanel.seatUnreadReply")}>
              <i aria-hidden />
              <span>{t("orchPanel.seatUnreadReply")}</span>
            </span>
          ) : null}
          {reportsToggle}
          {onTogglePlacement ? (
            <button
              type="button"
              className="icon-btn seat-dock"
              data-seat-placement={placement}
              onClick={onTogglePlacement}
              aria-label={t(placement === "side" ? "orchPanel.dockTop" : "orchPanel.dockSide")}
              title={t(placement === "side" ? "orchPanel.dockTop" : "orchPanel.dockSide")}
            >
              {placement === "side" ? <PanelTop aria-hidden /> : <PanelLeft aria-hidden />}
            </button>
          ) : null}
          {/* The expand button: the seat's conversation in the agent window,
              like any agent, in the glyph the reader's «Open as a full pane»
              button wore before #2612 removed it. */}
          {windowFile && onOpenWindow ? (
            <button
              type="button"
              className="icon-btn seat-dock seat-window"
              data-seat-window=""
              onClick={(event) => onOpenWindow(windowFile, event.currentTarget, t("composer.placeholderOrchestrator", { project: projectName }))}
              aria-label={t("orchPanel.seatOpenWindow")}
              title={t("orchPanel.seatOpenWindow")}
            >
              <Maximize2 aria-hidden />
            </button>
          ) : null}
          {legatus && state.kind === "live" && !rotating && !collapsed ? (
            <SeatSettings
              project={project}
              projectName={projectName}
              incumbent={incumbent}
              file={file}
              catalog={catalog}
              predecessorConversationId={state.seat.predecessorConversationId}
              promptVersion={state.seat.promptVersion}
              opening={rotateOpening}
              onRotate={() => void openRotate(state.conversationId)}
              hostControls={file ? <ProcessStatusControls file={file} hideChip compact /> : null}
            />
          ) : null}
          {/* The fold is the control the operator reaches for before a stream,
              so it is a labelled button rather than a bare chevron (#1802). */}
          <button
            type="button"
            className="icon-btn seat-fold"
            data-seat-collapse
            onClick={onClose}
            aria-expanded={!collapsed}
            aria-keyshortcuts="O"
            aria-label={t(collapsed ? "orchPanel.seatExpand" : "orchPanel.seatCollapse")}
            title={t(collapsed ? "orchPanel.seatExpand" : "orchPanel.seatCollapse")}
          >
            {/* The arrow points where the panel goes: up into the strip on top,
                left into the rail at the side. */}
            {collapsed ? <ChevronDown aria-hidden /> : placement === "side" ? <ChevronLeft aria-hidden /> : <ChevronUp aria-hidden />}
            <span>{t(collapsed ? "orchPanel.seatUnfoldWord" : "orchPanel.seatFoldWord")}</span>
          </button>
        </header>
      ) : (
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3" data-seat-head="dock">
        <RoleFrameMark role={role} />
        <span className="relative inline-flex shrink-0">
          <RoleAvatar role={role} size={28} />
          {liveDeputy ? <DeputyTwin project={project} engine={seatEngine ?? "claude"} avatarPx={28} /> : null}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-body font-semibold text-primary">{t(seatTitleKey(project))}</span>
          {/* Legatus's project name is the seat's own title («Легат»), so its
              dock names the holder once; a project seat keeps its project. */}
          {role === "legatus" ? null : <span className="truncate text-caption text-muted" title={projectName}>{projectName}</span>}
        </span>
        {liveDeputy ? <SeatDeputyChip project={project} deputy={liveDeputy} /> : null}
        <StateBadge state={state} file={file} />
        {reportsToggle}
        <button
          type="button"
          onClick={onClose}
          aria-label={t("orchPanel.close")}
          title={t("orchPanel.close")}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </header>
      )}
      {legatus && !collapsed ? legatus.belowHeader : null}
      {/* A blocked recovery stays above everything else, folded or not, with
          its action beside it. Folded at the side the seat is a 44 px rail:
          the alarm waits for the rail to open, and the rail's dot says
          «not responding» meanwhile. */}
      {state.kind === "live" && !rotating && state.recoveryAlarm && !(collapsed && variant === "seat" && placement === "side") ? (
        <SeatRecoveryAlarm
          alarm={state.recoveryAlarm}
          opening={rotateOpening}
          onReplace={() => replaceFromAlarm(state.conversationId)}
        />
      ) : null}

      {state.kind === "loading" ? (
        /* The conversation it will show, in its shape (#2071). */
        <FeedSkeleton />
      ) : state.kind === "unavailable" ? (
        <Centered>
          <TriangleAlert className="h-6 w-6 text-warning" aria-hidden />
          <p className="max-w-[280px] text-body font-semibold text-primary" role="alert">{t("orchPanel.unavailable")}</p>
          <p className="max-w-[280px] text-ui text-muted">{t("orchPanel.unavailableHint")}</p>
          <SecondaryButton onClick={() => void refresh()}>{t("orchPanel.recheck")}</SecondaryButton>
        </Centered>
      ) : rotatingVacant && status?.seat ? (
        /* The seat's card was closed while this rotation was still in the air.
           The rotation is the live question, so it keeps the surface — with the
           vacancy stated above it — until it says where it landed. */
        <div className="flex min-h-0 flex-1 flex-col">
          <p className="shrink-0 border-b border-border bg-sunken px-3 py-1.5 text-ui text-secondary" role="status">
            {t("orchPanel.rotateVacated")}
          </p>
          <RotateDraft
            project={project}
            projectName={projectName}
            seat={status.seat}
            incumbent={incumbent}
            file={file}
            projectCwd={projectCwd}
            catalog={catalog}
            flow={rotate}
            status={status}
            onRefresh={refresh}
            onCancel={() => setRotateFrom(null)}
          />
        </div>
      ) : state.kind === "creating" ? (
        <Centered>
          <LoaderCircle className="h-5 w-5 animate-spin text-accent" aria-hidden />
          <p className="text-body font-semibold text-primary" role="status">{t("orchPanel.creating")}</p>
          <p className="max-w-[300px] text-ui text-muted">{t("orchPanel.creatingHint")}</p>
          {state.launchId ? (
            <p className="max-w-full truncate font-mono text-caption text-muted" title={state.launchId}>
              {t("orchPanel.receipt", { launchId: state.launchId })}
            </p>
          ) : null}
          {/* A designation is durably pending with nothing of ours on the wire:
              the request that accepted it died, and only a re-post of its OWN
              key converges it. Without this the panel spins forever with no
              action — so the way through is offered, and it cannot duplicate. */}
          {!create.submitting && state.clientRequestId ? (
            <>
              <p className="max-w-[300px] text-ui text-muted">{t("orchPanel.creatingStuck")}</p>
              <SecondaryButton onClick={() => confirmCreate(state.clientRequestId)}>
                {t("orchPanel.creatingResume")}
              </SecondaryButton>
            </>
          ) : null}
        </Centered>
      ) : state.kind === "live" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {variant === "seat" ? null : (
            <IncumbentHeader
              project={project}
              projectName={projectName}
              incumbent={incumbent}
              file={file}
              catalog={catalog}
              predecessorConversationId={state.seat.predecessorConversationId}
              promptVersion={state.seat.promptVersion}
              rotating={rotating}
              opening={rotateOpening}
              onRotate={() => void openRotate(state.conversationId)}
              hostControls={file && !rotating ? <ProcessStatusControls file={file} hideChip compact /> : null}
            />
          )}
          {/* The transition banner is how a designation in flight — or one that
              failed — reaches an operator who is NOT looking at the draft. With
              the rotate draft open it would say the same thing twice, once with
              a retry and once without, so the draft's own block is the one. */}
          {/* Decisions wait and the column is out of sight: one line says so and opens it. */}
          {!rotating && file && !(reportsOpen && reportsAvailable) ? <DecisionStripLine count={openDecisionCount} onOpen={() => openDecisions()} project={legatus ? ALL_DECISIONS : project} /> : null}
          {/* A pending intent no live launch holds, waiting past its bound: named,
              with what clears it and a way to close it, never only a spinner. */}
          {stuckIntent && !rotating ? (
            <div className="shrink-0 border-b border-border px-3 py-2" data-orchestrator-stuck-intent>
              <SeatBlockedNotice blocker={stuckIntent} t={t} variant="stuck" project={project} onClosed={refresh} />
            </div>
          ) : state.transition && !rotating ? <TransitionBanner project={project} transition={state.transition} /> : null}
          {state.rotation ? <RotationBanner project={project} rotation={state.rotation} /> : null}
          {telegramLine ? (
            <p className="shrink-0 border-b border-border bg-warning-soft px-3 py-1.5 text-ui text-warning" role="status" data-orchestrator-telegram={incumbent?.telegram ?? undefined}>
              {telegramLine}
            </p>
          ) : null}
          {rotating ? null : (
            <>
              {orchestratorQuietBannerEligible(state, file) ? (
                <p className="shrink-0 border-b border-border bg-warning-soft px-3 py-1.5 text-ui text-warning" role="status">
                  {t("orchPanel.stalled")}
                </p>
              ) : null}
              {/* Finished, and resumable IN PLACE: the composer below picks this
                  same conversation back up (§4 `resume`), so the operator is told
                  to type rather than left reading a green «live» badge on a
                  stopped agent. */}
              {state.liveness === "resumable" ? (
                <p className="shrink-0 border-b border-border bg-sunken px-3 py-1.5 text-ui text-secondary" role="status">
                  {t("orchPanel.resumable")}
                </p>
              ) : null}
              {/* Bound to a transcript, but the runtime plane never resolved a
                  host for it: the conversation renders and the panel says why
                  its controls are still «opening», rather than leaving a badge
                  the operator can only read as a stuck seat (#1182). Both ways
                  forward ride here too — a bounded wait offers the same pair
                  whichever half is missing, and rotation is neither of them. */}
              {state.bindFailure === "surface" ? (
                <p
                  data-orchestrator-bind="surface"
                  className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-sunken px-3 py-1.5 text-ui text-secondary"
                  role="status"
                >
                  {t("orchPanel.bindStalledSurface")}
                  <RebindButton onRebind={rebind} />
                  <OpenOnBoardLink conversationId={state.conversationId} />
                </p>
              ) : null}
            </>
          )}
          {rotating ? (
            <RotateDraft
              project={project}
              projectName={projectName}
              seat={state.seat}
              incumbent={incumbent}
              file={file}
              projectCwd={projectCwd}
              catalog={catalog}
              flow={rotate}
              status={status}
              onRefresh={refresh}
              onCancel={() => setRotateFrom(null)}
            />
          ) : file && reportsOpen && reportsSplit ? (
            <div className="flex min-h-0 min-w-0 flex-1" data-report-log-layout="beside">
              <OrchestratorConversation file={file} projectName={projectName} />
              <div
                className="flex min-h-0 shrink-0 flex-col border-l border-border"
                style={{ width: `clamp(${REPORT_LOG_MIN_WIDTH}px, 34%, ${REPORT_LOG_MAX_WIDTH}px)` }}
              >
                {decisionColumn}
              </div>
            </div>
          ) : file && legatus && reportsOpen && reportsAvailable ? (
            /* The Legatus column in the chat's place, where the seat is too
               narrow to hold it beside: it takes the whole height, and the
               composer stays with the chat the toggle brings back. */
            <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-legatus-column-alone="">{decisionColumn}</div>
          ) : file ? (
            <OrchestratorConversation
              file={file}
              projectName={projectName}
              transcriptSlot={reportsOpen && reportsAvailable ? decisionColumn : undefined}
            />
          ) : (
            <Centered>
              {state.bindFailure ? (
                <BindFailure reason={state.bindFailure} seatPath={state.seat.path} onRebind={rebind} />
              ) : (
                <>
                  <LoaderCircle className="h-5 w-5 animate-spin text-muted" aria-hidden />
                  <p className="text-body font-semibold text-primary" role="status">{t("orchPanel.resolving")}</p>
                  <p className="max-w-[300px] text-ui text-muted">{t("orchPanel.resolvingHint")}</p>
                </>
              )}
              <OpenOnBoardLink conversationId={state.conversationId} />
            </Centered>
          )}
        </div>
      ) : (
        <OrchestratorDraft
          owner={project}
          mode="create"
          project={project}
          state={state}
          mandate={mandate}
          edited={mandate !== ORCHESTRATOR_SYSTEM_PROMPT}
          formError={formError}
          submitting={create.submitting}
          projectName={projectName}
          cwd={projectCwd}
          launch={launch}
          onMandate={setMandate}
          onRestore={() => setMandate(ORCHESTRATOR_SYSTEM_PROMPT)}
          onConfirm={() => confirmCreate()}
        />
      )}
    </section>
  );
}

/**
 * The rotate draft (PRD #976 decision 4): the SAME form, prefilled with the
 * incumbent's own parameters, over the conversation it would replace.
 *
 * Mounted only while it is open, which is what makes «prefilled» true: the
 * launch draft reads its initial engine/model/effort/account through the
 * injected storage, so the incumbent's values are the defaults and the
 * operator's edits are what persist over them.
 *
 * The handoff is NOT composed here. `POST /api/orchestrator/rotate` hands the
 * successor its predecessor's transcript path and the project's open tasks; the
 * text in this textarea is the MANDATE, and duplicating the handoff into it
 * would deliver the same instructions twice in two wordings.
 */
function RotateDraft({
  project,
  projectName,
  seat,
  incumbent,
  file,
  projectCwd,
  catalog,
  flow,
  status,
  onRefresh,
  onCancel,
}: {
  project: string;
  projectName: string;
  seat: OrchestratorSeat;
  incumbent: OrchestratorIncumbent | null;
  file: FileEntry | null;
  projectCwd?: string;
  catalog: LaunchAccountCatalog | null;
  flow: SeatConfirmFlow;
  status: OrchestratorSeatStatus | null;
  onRefresh?: () => Promise<void>;
  onCancel: () => void;
}) {
  const { t } = useSeatLocale(project);
  const [formError, setFormError] = useState<string | null>(null);
  /* The text starts from the CURRENT default when the incumbent's mandate is
     based on an older version (#1452) — a seat created under v3 used to rotate
     «you do not talk to the user» into every successor, headed as the built-in
     rules. The incumbent's own text is one press away (`onKeepIncumbent`); a
     seat on the current version, or on bespoke rules, keeps its text. */
  const base = rotateMandateBase(seat);
  const [mandate, setMandateState] = useState(() => readField("Rotate", project, "mandate") || base);
  const setMandate = (value: string) => {
    setMandateState(value);
    writeField("Rotate", project, "mandate", value === base ? "" : value);
  };
  /* «Prefilled» in the operator's words: what the incumbent is ACTUALLY running
     on, read through the launch module's own storage seam rather than by forking
     it. Only the initializers call `read`, so switching engine here is never
     re-defaulted back to the predecessor's account or model. */
  const inherited: Record<string, string> = {
    engine: incumbent?.engine ?? (file?.engine === "codex" ? "codex" : file?.engine === "claude" ? "claude" : ""),
    model: incumbent?.model ?? file?.model ?? "",
    /* Persistent mode is chosen anew each time: a successor never inherits it. */
    effort: incumbent?.effort === PERSISTENT_EFFORT ? "" : incumbent?.effort ?? "",
    accountId: incumbent?.accountId ?? "",
  };
  const launch = useSeatLaunchDraft(project, {
    storage: {
      read: (name) => readField("Rotate", project, name) || (inherited[name] ?? ""),
      write: (name, value) => writeField("Rotate", project, name, value),
    },
    catalog,
    initialEngine: ORCHESTRATOR_SPAWN_CONFIG.engine,
    initialModel: ORCHESTRATOR_SPAWN_CONFIG.model,
    initialEffort: ORCHESTRATOR_SPAWN_CONFIG.effort,
  });
  const state = deriveRotateDraftState({ status, submitFailure: flow.failure });
  /* The successor inherits the predecessor's checkout unless the operator says
     otherwise — so the rotate body carries no cwd at all, and the row below
     states which directory that is (issue #903). */
  const cwd = (incumbent?.cwd ?? null) ?? projectCwd;

  const confirm = () => {
    /* Emptiness is the only question trim answers here too — the successor's
       mandate is posted exactly as it was typed. */
    if (!mandate.trim()) {
      setFormError(t("orchPanel.mandateRequired"));
      return;
    }
    setFormError(null);
    void flow.submit({
      body: {
        project,
        mandate,
        engine: launch.engine,
        ...(launch.model ? { model: launch.model } : {}),
        ...effortBody(launch.effort, launch.effortBeforePersistent),
        ...speedBody(launch.engine, launch.speed),
        ...(launch.launchAccountId ? { accountId: launch.launchAccountId, outsideAccountId: launch.outsideAccountId } : {}),
      },
      launch: { draft: launch, cwd: cwd ?? "", firstMessage: mandate },
    });
  };

  return (
    <OrchestratorDraft
      owner={project}
      mode="rotate"
      state={state}
      mandate={mandate}
      edited={mandate !== base}
      incumbent={seat}
      formError={formError}
      submitting={flow.submitting}
      projectName={projectName}
      cwd={cwd}
      launch={launch}
      onMandate={setMandate}
      onRestore={() => setMandate(base)}
      onKeepIncumbent={() => setMandate(seat.mandate)}
      onConfirm={confirm}
      onCancel={onCancel}
      onRefresh={onRefresh}
    />
  );
}

/**
 * The create draft, the rotate draft, and the surface an `intent-error` lands
 * ON. Keeping them one column is the point: a failed designation shows what went
 * wrong directly above the mandate that caused it, so «read the error, fix the
 * text, try again» is one place and one gesture instead of a dead-end error
 * screen — and a rotation that fails behaves exactly like a create that fails.
 */
function OrchestratorDraft({
  owner,
  mode,
  project,
  state,
  mandate,
  edited,
  incumbent = null,
  formError,
  submitting,
  projectName,
  cwd,
  launch,
  onMandate,
  onRestore,
  onKeepIncumbent,
  onConfirm,
  onCancel,
  onRefresh,
}: {
  /** The project whose seat this draft is for: the words naming its holder follow it. */
  owner: string;
  mode: "create" | "rotate";
  /** Set on the create draft: the setup guide's hand-off reveals its launch choices. */
  project?: string;
  state: Extract<OrchestratorPanelState, { kind: "draft" } | { kind: "intent-error" }>;
  mandate: string;
  /** The text differs from what the draft started with — the built-in default,
      or the incumbent's text for a rotation on the current version. */
  edited: boolean;
  /** The seat a rotation replaces: what its mandate is based on decides the
      summary line, and whether its text is offered as the alternative. */
  incumbent?: Pick<OrchestratorSeat, "mandate" | "promptVersion"> | null;
  formError: string | null;
  submitting: boolean;
  projectName: string;
  cwd?: string;
  launch: ReturnType<typeof useSeatLaunchDraft>;
  onMandate: (value: string) => void;
  onRestore: () => void;
  onKeepIncumbent?: () => void;
  onConfirm: () => void;
  onCancel?: () => void;
  /** Re-read the seat after the refused notice closes a stuck intent. */
  onRefresh?: () => Promise<void>;
}) {
  const { t } = useSeatLocale(owner);
  const errored = state.kind === "intent-error";
  const rotate = mode === "rotate";
  /* A cause with a plain sentence replaces the recorded text and the hint. */
  const failureCopy = errored ? seatFailureCopy(state.error, state.retry) : null;
  /* The rotate draft says what the successor's mandate is against the
     incumbent's own: one line, the diff behind it (#2942). A stale incumbent
     (#1452) started the draft from the current default, so the incumbent's own
     text is offered explicitly above that line, and the way back once chosen. */
  const view = rotate && incumbent ? rotateMandateView(incumbent, mandate) : null;
  const summary = mandateSummaryOf(mandate);
  const restoreInSlot = view?.slot === "restore-default";
  /* The engine readiness preflight the agent launcher shares (#2170): on a
     signed-out account the draft says so before anything is pressed, and its
     primary opens that account's sign-in instead of designating. */
  const readiness = useLaunchReadiness(launch);
  const signInFirst = readiness.kind === "signed-out" ? readiness : null;
  /* The rules are collapsed by default: they are the part an operator rarely
     changes, and 58 lines of them ahead of the pickers is what made this draft
     unreadable (#1163).
     The disclosure keeps its OWN open state — the operator's toggle is theirs
     to keep. Only the create draft nudges it open, when there is something in
     there to read: a mandate already edited (typed here, or restored from a
     previous visit). The rotate draft never opens it by itself: its section is
     one line, and the diff or the editor opens on a press. A failed designation
     no longer opens it (#2166): the error block says what went wrong above, and
     a newcomer's first failure buried the button under sixty lines of rules they
     never wrote. */
  const [toggled, setToggled] = useState<boolean | null>(null);
  const rulesOpen = toggled ?? (edited && !rotate);
  const launchChoices = useRef<HTMLDivElement>(null);
  useOrchestratorDraftReveal(project ?? "", launchChoices);
  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      data-orchestrator-draft={mode}
      onSubmit={(event) => {
        event.preventDefault();
        if (signInFirst) openLaunchSignIn(signInFirst);
        else onConfirm();
      }}
    >
      {/* One inset for the whole draft, the seat's own 12 px (#2185): the
          heading, the text, the Runs on row, the rules and the footer start on
          the edge the seat head's avatar starts on. */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {errored && state.blockedBy ? (
          /* Refused because another request's intent holds the seat: say what
             holds it and what clears it, never a silent draft. */
          <SeatBlockedNotice blocker={state.blockedBy} t={t} project={owner} onClosed={onRefresh} />
        ) : errored ? (
          <div
            className="shrink-0 rounded-surface border border-danger/40 bg-danger-soft px-3 py-2.5"
            role="alert"
            data-orchestrator-intent-error
          >
            {/* A failed ROTATION says something different from a failed create,
                and the difference matters: the incumbent is still running. «Nothing
                is running» would be a lie exactly when the operator is deciding
                whether to try again. */}
            <p className="flex items-center gap-1.5 text-ui font-semibold text-danger">
              <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
              {t(state.retry === "same"
                ? rotate ? "orchPanel.rotateErrorUnknownTitle" : "orchPanel.errorUnknownTitle"
                : rotate ? "orchPanel.rotateErrorTitle" : "orchPanel.errorTitle")}
            </p>
            <FailureTime at={state.failedAt ?? state.designatedAt} />
            <pre className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words font-sans text-ui leading-4 text-secondary" data-orchestrator-failure-text>
              {failureCopy ? t(failureCopy.text) : state.error}
            </pre>
            <p className="mt-1 text-caption text-muted" data-orchestrator-failure-hint>
              {t(failureCopy
                ? failureCopy.hint
                : state.retry === "same"
                  ? rotate ? "orchPanel.rotateErrorUnknownHint" : "orchPanel.errorUnknownHint"
                  : rotate ? "orchPanel.rotateErrorHint" : "orchPanel.errorHint")}
            </p>
          </div>
        ) : (
          <div className="shrink-0">
            <h2 className="text-title font-semibold text-primary">
              {rotate ? t("orchPanel.rotateHeading") : t("orchPanel.draftTitle", { project: projectName })}
            </h2>
            {rotate ? (
              <p className="mt-1 text-ui leading-4 text-muted">{t("orchPanel.rotateHint")}</p>
            ) : state.kind === "draft" && state.vacated ? (
              <p className="mt-1 text-ui leading-4 text-muted">{t("orchPanel.draftHintVacated", { project: projectName })}</p>
            ) : null}
          </div>
        )}

        {/* What this thing IS, in one plain sentence, and what you would write
            to it, before anything to choose (#1163, #2166): no issue numbers,
            no review jargon, no promise about merges or releases. A rotation
            is not an introduction — that operator already has one. */}
        {rotate ? null : (
          <div className="shrink-0">
            <p className="max-w-[760px] text-body leading-[1.45] text-secondary" data-orchestrator-intro>{t("orchPanel.intro")}</p>
            <p className="mt-1 max-w-[760px] text-ui leading-[1.45] text-muted" data-orchestrator-example>{t("orchPanel.example")}</p>
          </div>
        )}

        {rotate ? (
          <div ref={launchChoices} className="shrink-0" data-orchestrator-launch-choices>
            <AgentLaunchControls draft={launch} disabled={submitting} stacked inheritSpeed />
          </div>
        ) : (
          <RunsOnRow draft={launch} disabled={submitting} cwd={cwd} revealRef={launchChoices} />
        )}
        <SeatAccountWarning draft={launch} />

        {/* The incumbent's own text, on offer over a stale default (#1452), and
            the way back to that default once it was chosen. Said above the
            mandate line, where it is read; the line itself names both versions,
            so no sentence repeats them. */}
        {view?.slot ? (
          <div
            className="flex shrink-0"
            {...(view.staleVersion !== null ? { "data-orchestrator-mandate-stale": String(view.staleVersion) } : {})}
          >
            <button
              type="button"
              {...(view.slot === "keep" ? { "data-orchestrator-keep-incumbent": "" } : { "data-orchestrator-restore-default": "" })}
              onClick={view.slot === "keep" ? onKeepIncumbent : onRestore}
              disabled={submitting}
              className={SLOT_BUTTON}
            >
              {view.slot === "keep" ? (
                t("orchPanel.keepIncumbentMandate", { version: view.staleVersion ?? 0 })
              ) : (
                <>
                  <RotateCcw className="h-3 w-3" aria-hidden /> {t("orchPanel.restoreDefault")}
                </>
              )}
            </button>
          </div>
        ) : null}

        {/* Collapsed, the rules are one line the operator can ignore; open, they
            are the diff against the incumbent's mandate (when it differs) and the
            same textarea they have always been. Confirm posts what this field
            holds either way — the disclosure hides the text, it never edits it
            (PRD #976 decision 3). */}
        <details
          open={rulesOpen}
          className="shrink-0 rounded-control border border-border bg-card/60"
          data-orchestrator-mandate-details
          data-orchestrator-mandate-state={view?.kind}
        >
          <summary
            onClick={(event) => {
              event.preventDefault();
              setToggled(!rulesOpen);
            }}
            className={`min-h-7 cursor-pointer select-none px-3 py-1.5 text-label font-semibold text-secondary hover:text-primary ${
              view?.kind === "unchanged" ? "list-none" : "list-item marker:text-muted"
            }`}
          >
            {view ? `${rotateMandateLine(t, view)}${view.kind === "unchanged" ? ` ${t("orchPanel.mandateEdit")}` : ""}` : `${t(summary.key, summary.params)} ${t("orchPanel.mandateEdit")}`}
          </summary>
          {/* The create draft keeps its textarea in the folded details, as it
              always has; the rotate draft mounts the diff and the editor only
              while open. */}
          {rulesOpen || !rotate ? (
            <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
              {view?.kind === "changed" && incumbent ? <MandateDiff oldText={incumbent.mandate} newText={mandate} /> : null}
              <div className="flex flex-col gap-1">
                <div className="flex min-h-6 items-center gap-2">
                  <label className="text-label font-semibold text-muted" htmlFor="orchestrator-mandate">
                    {t("orchPanel.mandate")}
                  </label>
                  {edited && !restoreInSlot ? (
                    <button
                      type="button"
                      onClick={onRestore}
                      disabled={submitting}
                      className="inline-flex items-center gap-1 rounded-control border border-border bg-canvas px-2 py-0.5 text-caption font-semibold text-muted hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60"
                    >
                      <RotateCcw className="h-3 w-3" aria-hidden /> {t(rotate && view?.staleVersion == null ? "orchPanel.restoreIncumbent" : "orchPanel.restoreDefault")}
                    </button>
                  ) : null}
                  <span className="ml-auto shrink-0 text-caption text-muted">{t("orchPanel.mandateSent")}</span>
                </div>
                <textarea
                  id="orchestrator-mandate"
                  data-orchestrator-mandate
                  value={mandate}
                  disabled={submitting}
                  onChange={(event) => onMandate(event.target.value)}
                  spellCheck={false}
                  /* The mandate is PROSE the agent reads, so it is sans (design
                     system §1.1 mono rule) — the only mono here is the cwd below,
                     which is a path. */
                  className="min-h-[220px] w-full resize-none rounded-surface border border-border bg-sunken px-3 py-2.5 text-ui leading-[1.45] text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60"
                />
              </div>
            </div>
          ) : null}
        </details>

        {/* The directory is a fact about the LAUNCH, not about the rules, so it
            stays visible while they are folded away: on the Runs on row for a
            create, under the rules for a rotation. */}
        {rotate && cwd ? (
          <p className="shrink-0 truncate font-mono text-caption text-muted" title={cwd}>
            {t("orchPanel.cwdInherited", { cwd })}
          </p>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-border bg-sunken p-3">
        {formError ? (
          <p className="text-ui font-semibold text-danger" role="alert">{formError}</p>
        ) : null}
        {signInFirst ? (
          <p className="text-ui font-semibold text-warning" role="status" data-orchestrator-sign-in-first>
            {t("launch.accountSignedOut", { label: signInFirst.label, engine: launchEngineLabel(signInFirst.engine) })}
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          {onCancel ? (
            <button
              type="button"
              data-orchestrator-rotate-cancel
              onClick={onCancel}
              disabled={submitting}
              className="inline-flex h-9 shrink-0 items-center justify-center rounded-control border border-border bg-card px-3 text-ui font-semibold text-secondary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60"
            >
              {t("orchPanel.rotateCancel")}
            </button>
          ) : null}
          <button
            type="submit"
            data-orchestrator-confirm
            disabled={submitting || launch.accountPending || launch.accountMissing}
            className="inline-flex h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-control border border-brand bg-brand px-3 text-body font-semibold text-on-brand shadow-1 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60"
          >
            {submitting
              ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
              : signInFirst
                ? <LogIn className="h-4 w-4" aria-hidden />
                : rotate
                  ? <RefreshCw className="h-4 w-4" aria-hidden />
                  : <Bot className="h-4 w-4" aria-hidden />}
            <span className="truncate">
              {signInFirst
                ? t("launch.signInFirst", { engine: launchEngineLabel(signInFirst.engine) })
                : t(errored ? "orchPanel.confirmRetry" : rotate ? "orchPanel.rotateConfirm" : "orchPanel.confirm")}
            </span>
          </button>
        </div>
        {/* Words, and only words (#1163, #2166): the manual way is still there
            and says where, under the button, quieter than it. Nothing here
            stands between the operator and the button. */}
        {rotate || errored ? null : (
          <p className="text-ui leading-4 text-muted" data-orchestrator-by-hand>{t("orchPanel.byHand")}</p>
        )}
      </div>
    </form>
  );
}

/** The mandate slot's button above the rotate draft's mandate line. */
const SLOT_BUTTON =
  "inline-flex items-center gap-1 rounded-control border border-border bg-canvas px-2 py-0.5 text-caption font-semibold text-secondary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60";

const QUIET_BADGE = "border-border bg-canvas text-muted";
const DANGER_BADGE = "border-danger/40 bg-danger-soft text-danger";
const WARNING_BADGE = "border-warning/45 bg-warning-soft text-warning";

/** One row per badge, so a tone can never drift from the word beside it — green
    is claimed ONLY by a conversation that is actually hosted, and the warning
    tone the rest of the app spends on a wait is what «needs you» wears. */
const SEAT_BADGE: Record<SeatBadge, { tone: string; key: MessageKey }> = {
  "needs-you": { tone: WARNING_BADGE, key: SEAT_BADGE_WORD["needs-you"] },
  working: { tone: "border-success/45 bg-success-soft text-success", key: SEAT_BADGE_WORD.working },
  /* The recovery alarm stands: the seat has not answered since the time it names. */
  unresponsive: { tone: DANGER_BADGE, key: SEAT_BADGE_WORD.unresponsive },
  /* Hosted and idle. Not green: green is the word for a turn that is running,
     and an agent awaiting input is a state the operator may want to act on. */
  waiting: { tone: QUIET_BADGE, key: SEAT_BADGE_WORD.waiting },
  stalled: { tone: WARNING_BADGE, key: SEAT_BADGE_WORD.stalled },
  resumable: { tone: QUIET_BADGE, key: SEAT_BADGE_WORD.resumable },
  dead: { tone: DANGER_BADGE, key: SEAT_BADGE_WORD.dead },
  resolving: { tone: QUIET_BADGE, key: SEAT_BADGE_WORD.resolving },
  missing: { tone: DANGER_BADGE, key: SEAT_BADGE_WORD.missing },
};

/**
 * The badge, and — when the seat is holding a decision up at the operator — the
 * decision itself in its tooltip (issue #1167).
 *
 * The word comes from `seatBadgeOf`, which ranks a pending decision ahead of
 * the liveness; the line comes from the SAME `decisionLine` the toast and the
 * island popover read, so the dock can never name a wait differently from the
 * surfaces the operator reached it through.
 */
/** The seat's state as the head, the side rail and the header toggle show it. */
export interface SeatSignal {
  tone: SeatWordTone;
  label: string;
  /** A reply landed while the seat was collapsed. */
  unread: boolean;
  /** A live, settled seat: the incumbent's header, and its tick chip, exist. */
  live: boolean;
}

export type SeatWordTone = "working" | "needs" | "failed" | "accent" | "quiet";

/** The seat's one state word and its tone: success is working, warning needs
    the operator, danger failed, muted is idle. */
export function seatWordOf(t: (key: MessageKey) => string, state: OrchestratorPanelState): { label: string; tone: SeatWordTone } {
  const seatBadge = state.kind === "live" ? seatBadgeOf(state) : null;
  const badge = seatBadge ? SEAT_BADGE[seatBadge] : null;
  const tone = badge
    ? badge.tone
    : state.kind === "intent-error"
      ? DANGER_BADGE
      : state.kind === "creating"
        ? "border-accent/45 bg-accent-soft text-accent"
        : QUIET_BADGE;
  const label = badge
    ? t(badge.key)
    : t(state.kind === "creating"
      ? "orchPanel.badgeCreating"
      : state.kind === "intent-error"
        ? "orchPanel.badgeFailed"
        : state.kind === "draft"
          ? "orchPanel.badgeNone"
          : "orchPanel.badgeReading");
  const wordTone: SeatWordTone = tone.includes("success") ? "working" : tone.includes("warning") ? "needs" : tone.includes("danger") ? "failed" : tone.includes("accent") ? "accent" : "quiet";
  return { label, tone: wordTone };
}

function StateBadge({ state, file, word = false }: { state: OrchestratorPanelState; file: FileEntry | null; word?: boolean }) {
  const { t } = useLocale();
  const seatBadge = state.kind === "live" ? seatBadgeOf(state) : null;
  const badge = seatBadge ? SEAT_BADGE[seatBadge] : null;
  const tone = badge
    ? badge.tone
    : state.kind === "intent-error"
      ? DANGER_BADGE
      : state.kind === "creating"
        ? "border-accent/45 bg-accent-soft text-accent"
        : QUIET_BADGE;
  const label = badge
    ? t(badge.key)
    : t(state.kind === "creating"
      ? "orchPanel.badgeCreating"
      : state.kind === "intent-error"
        ? "orchPanel.badgeFailed"
        : state.kind === "draft"
          ? "orchPanel.badgeNone"
          : "orchPanel.badgeReading");
  /* The tooltip follows the badge: a seat the badge calls «needs you» carries
     the decision behind it, and every other badge is already its own whole
     answer. */
  const decision = seatBadge === "needs-you" && state.kind === "live" && state.attention && file ? decisionLine(t, file) : null;
  if (word) {
    /* The seat header's form: a dot and the word, toned the same way. */
    const wordTone = tone.includes("success") ? "working" : tone.includes("warning") ? "needs" : tone.includes("danger") ? "failed" : tone.includes("accent") ? "accent" : "quiet";
    return (
      <span className={`state ${wordTone}`} data-orchestrator-badge={seatBadge ?? state.kind} title={decision ?? undefined}>
        <i aria-hidden />
        {label}
      </span>
    );
  }
  return (
    <span
      data-orchestrator-badge={seatBadge ?? state.kind}
      title={decision ?? undefined}
      className={`shrink-0 rounded-full border px-2 py-0.5 text-caption font-semibold ${tone}`}
    >
      {label}
    </span>
  );
}

function TransitionBanner({ project, transition }: { project: string; transition: SeatTransition }) {
  const { t } = useSeatLocale(project);
  if (transition.kind === "creating") {
    return (
      <p className="flex shrink-0 items-center gap-1.5 border-b border-border bg-accent-soft px-3 py-1.5 text-ui text-accent" role="status">
        <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
        {t("orchPanel.transitionPending")}
      </p>
    );
  }
  const failureCopy = seatFailureCopy(transition.error, "fresh");
  return (
    <div
      className="shrink-0 border-b border-danger/40 bg-danger-soft px-3 py-1.5"
      role="alert"
      data-orchestrator-intent-error
    >
      <p className="flex items-center gap-1.5 text-ui font-semibold text-danger">
        <TriangleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {t("orchPanel.transitionFailed")}
      </p>
      <FailureTime at={transition.failedAt} />
      <p className="mt-0.5 whitespace-pre-wrap break-words text-caption leading-4 text-secondary" data-orchestrator-failure-text>{failureCopy ? t(failureCopy.text) : transition.error}</p>
    </div>
  );
}

/**
 * The advisory, and NOTHING else. It says what the server recommends and why;
 * the Rotate button acts when the operator presses it. Automatic rotation
 * belongs to the opted-in seat tick controller.
 */
function RotationBanner({ project, rotation }: { project: string; rotation: RotationHint }) {
  const { t, locale } = useSeatLocale(project);
  const lines = rotationBannerLines(t, locale, rotation);
  return (
    <div className="shrink-0 border-b border-warning/45 bg-warning-soft px-3 py-1.5" role="status" data-orchestrator-rotation={rotation.level}>
      <p className="text-ui font-semibold text-warning">
        {t(rotation.level === "strongly_recommend" ? "orchPanel.rotationStrong" : "orchPanel.rotation")}
      </p>
      {/* One line per cause, in the interface language, each with what to do
          about it. The numbers are the server's own: the threshold it applied
          and whether the count behind it is an estimate. */}
      {lines.length === 1 ? (
        <p className="mt-0.5 text-caption leading-4 text-secondary" data-orchestrator-rotation-cause>{lines[0]}</p>
      ) : lines.length ? (
        <ul className="mt-0.5 list-disc pl-3.5 text-caption leading-4 text-secondary marker:text-muted/60">
          {lines.map((line) => <li key={line} data-orchestrator-rotation-cause>{line}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 py-8 text-center">{children}</div>
  );
}

const SECONDARY_BUTTON = "inline-flex h-8 items-center gap-1.5 rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

function SecondaryButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={SECONDARY_BUTTON}>
      {children}
    </button>
  );
}

/** The board still has the conversation while the dock cannot bind it, so this
    rides with every bounded reason — not only with the one that leaves the panel
    with nothing else to show (issue #1182). */
function OpenOnBoardLink({ conversationId }: { conversationId: string }) {
  const { t } = useLocale();
  return (
    <a
      href={"#c=" + encodeURIComponent(conversationId)}
      data-orchestrator-open-board
      className="text-ui font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
    >
      {t("orchPanel.openOnBoard")}
    </a>
  );
}

/** Retry the reads used for binding (issue #1182). */
function RebindButton({ onRebind }: { onRebind: () => void }) {
  const { t } = useLocale();
  return (
    <button type="button" data-orchestrator-rebind onClick={onRebind} title={t("orchPanel.rebindTitle")} className={SECONDARY_BUTTON}>
      <RefreshCw className="h-3.5 w-3.5" aria-hidden />
      {t("orchPanel.rebind")}
    </button>
  );
}

function BindFailure({ reason, seatPath, onRebind }: { reason: SeatBindFailure; seatPath: string | null; onRebind: () => void }) {
  const { t } = useLocale();
  return (
    <div data-orchestrator-bind={reason} className="flex flex-col items-center gap-2">
      <TriangleAlert className="h-6 w-6 text-warning" aria-hidden />
      <p className="max-w-[300px] text-body font-semibold text-primary" role="status">
        {t(reason === "catalog" ? "orchPanel.transcriptNotFound" : "orchPanel.bindStalled")}
      </p>
      {reason === "catalog" && seatPath ? <p className="max-w-full break-all font-mono text-ui text-muted">{seatPath}</p> : null}
      <RebindButton onRebind={onRebind} />
    </div>
  );
}

/**
 * How long the dock has been unable to bind the seat's conversation: null until
 * {@link SEAT_BIND_TIMEOUT_MS} has passed, then that bound as the elapsed floor
 * (issue #1182).
 *
 * ONE timer per wait, and ONE repaint. The panel has to say something different
 * when the bound is crossed; it never counts seconds at the operator, so there
 * is nothing finer to measure. The wait is identified by `key`, and the cleanup
 * ends it — a seat that binds, and a different seat, each start their own wait
 * with the full grace period instead of inheriting the last one's verdict.
 */
function useUnboundFor(pending: boolean, key: string): number | null {
  const [bounded, setBounded] = useState<string | null>(null);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setBounded(key), SEAT_BIND_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
      setBounded(null);
    };
  }, [pending, key]);
  return pending && bounded === key ? SEAT_BIND_TIMEOUT_MS : null;
}
