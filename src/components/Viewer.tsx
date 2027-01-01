"use client";

import { Folders, X } from "lucide-react";
import { startTransition, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { catalogPositions, firstFileAtPath, formatConversationHash, isArchivedPredecessor, parseConversationHash, resolveConversationTarget, withoutArchivedPredecessors, type ConversationHash } from "@/lib/accounts/identity";
import { navigateToFragment, NOTIFICATION_OPEN_MESSAGE, setFragmentNavigator } from "@/lib/navigation/fragmentNavigation";
import { createTraversalFence, FOCUS_HISTORY_STATE_KEY, focusEntryFor, parseFocusHistoryState, recordFocusNavigation, recordProjectNavigation, releaseFocusNavigation, retargetRecordedProject, setFocusHistoryOwner } from "@/lib/navigation/focusHistory";
import { onAccountPanelRequest } from "@/lib/accounts/openPanel";
import { createCatalogSelection } from "@/lib/client/catalogOverlay";
import { useFleetCues } from "@/hooks/useFleetCues";
import { useWorkCues } from "@/hooks/useWorkCues";
import { useArchivedProjects } from "@/hooks/useArchivedProjects";
import { requestFilesRefresh } from "@/lib/filesEvents";
import { useProjectCuration } from "@/hooks/useProjectCuration";
import { ReviewHistoryHost } from "@/components/flows/ReviewHistory";
import { useEffectiveFlows } from "@/components/flows/flowModel";
import { WorkLinksProvider } from "@/components/workLinks/workLinksContext";
import { TaskReadNotice } from "./kanban/FullRecordReader";
import { readBoardAuthority, readFilesBoardWindow, useFiles, useTaskRecord } from "@/hooks/useFiles";
import { ServerReachProvider, useDerivedServerReach } from "@/hooks/serverReach";
import { nativeConversationId, publishConversationAvailability } from "@/lib/mcp/availability";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useViewPresence } from "@/hooks/useViewPresence";
import { OVERVIEW_CONTEXT, OVERVIEW_SLICE, viewBus } from "@/hooks/viewPresenceBus";
import { projectLabel, projectTitle } from "@/lib/displayNames";
import { cachedProjectName, rememberProjectNames } from "@/lib/client/projectNameCache";
import { canonicalClientProject } from "@/lib/projects/clientAliases";
import { syncOperatorLocale, useLanguage, useLocale } from "@/lib/i18n";
import type { AttentionNotice } from "@/lib/attention/types";
import type { FileEntry } from "@/lib/types";

import { advanceAttentionCycle, attentionExpiries, attentionId, type AttentionItem } from "./attention";
import { AttentionHost } from "./attention/AttentionHost";
import { openOperatorDecisions } from "./decisions/decisionSurface";
import { PrototypeReviewHost } from "./prototypeReview/PrototypeReviewHost";
import { openPrototypeReview } from "@/hooks/usePrototypeReview";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import { useDismissalOverlay, usePrototypeDismissalOverlay } from "./attention/dismissalOverlay";
import { useDoneItems, useDoneItemsLoaded } from "./attention/doneItems";
import { clearNotice, markNoticesSeen, usePhoneNotices } from "./attention/phoneNotices";
import { openConversationView } from "./onDemand/conversation";
import { readPlace } from "./mobile/phoneKanbanPlace";
import { parseTimelinePreference, timelineStorageKey } from "./kanban/boardTimelineStore";
import { openingColumn } from "./mobile/openingColumn";
import { FeedSkeleton } from "./skeletons";
import { BootShell } from "./BootShell";
import { AttentionIsland } from "./attention/AttentionIsland";
import { AttentionToast } from "./attention/AttentionToast";
import { SoundCaptions } from "./SoundCaptions";
import type { CaptionTarget } from "@/lib/audio/captions";
import { openCaptionTarget as openCaptionTargetIn } from "@/lib/audio/captionNavigation";
import { attentionEntryProject, prepareNeedsYouQueue, laneFocusId, laneFocusPath, needsYouHolds, type MobileAttentionEntry } from "./attention/attentionQueue";
import { LegatusNeedsSheet, MobileNoticesSheet, type MobileNoticeRow } from "./legatus/LegatusNeedsSheet";
import { LegatusScreen } from "./legatus/LegatusScreen";
import type { RailSystemRows } from "./legatus/railSystem";
import { SeatRecoveryAlarm } from "./orchestrator/SeatRecoveryAlarm";
import { seatRecoveryLost } from "./orchestrator/seatState";
import { requestSeatReplace } from "./orchestrator/seatReplaceRequest";
import { parseSeatRecoveryAlarmView, type SeatRecoveryAlarmView } from "@/lib/orchestrator/seatRecoveryAlarm";
import { LEGATUS_IDLE_POLL_MS, LEGATUS_POLL_MS, useLegatusScreen } from "./legatus/useLegatusScreen";
import { requestLegatusNeeds } from "./decisions/decisionSurface";
import { seatTickReading } from "./orchestrator/seatTickView";
import { useSeatTickSettings } from "./orchestrator/useSeatTickSettings";
import { roleNameById } from "./builderCopy";
import { purgeLegacyOperatorCredential } from "./operatorCredential";
import { ArtifactPreviewHost } from "./preview/ArtifactPreviewHost";
import { ConversationTaskContext, useConversationTaskIndex } from "./feed/fileGrant";
import { OnboardingHost } from "./onboarding/OnboardingHost";
import { OnboardingWalk } from "./onboarding/OnboardingWalk";
import { publishBlockerNames, useWantedBlockerNames } from "./selfUpdate/blockerNames";
import { useSelfUpdateFeed } from "./selfUpdate/useSelfUpdateFeed";
import { openSelfUpdate } from "./selfUpdate/openSelfUpdate";
import { SelfUpdateHost } from "./selfUpdate/SelfUpdateHost";
import { useDrainDecisionsLeaving } from "./selfUpdate/AutoDrainDecision";
import { LateSettingsWindow } from "./settings/LateSettingsWindow";
import { TelemetrySettingsHost } from "./telemetry/TelemetrySettings";
import { LearnedRulesWindowHost } from "./roleMemory/rulesEntry";
import { LinkedSettingsHost } from "./links/LinkedSettingsHost";
import { ExternalRelaySettingsHost } from "./externalRelay/ExternalRelaySettingsHost";
import { LateCallHosts } from "./voice/LateCallHosts";
import { VoiceComposerHost } from "./voice/VoiceComposerHost";
import { VoiceCompanionHost } from "./voiceCompanion/VoiceCompanionHost";
import { focusHandoffBus } from "./attention/focusHandoffBus";
import { useConversationEntry } from "./orchestrator/useSeatFile";
import { useOrchestratorSeat } from "./orchestrator/useOrchestratorSeat";
import { expandKanbanSeat } from "./kanban/kanbanSeatStore";
import { textField } from "./kanban/taskText";
import { ConnectionPill } from "./ConnectionPill";
import { KeepAwakeProvider } from "./KeepAwakeControl";
import { useClosingPipelines } from "./mobile/MobilePipelineScreen";
import { getMobileNav, readMobileNavEntry, screenFromFragment, screenKey, standsOnOwnUrl, topScreen, useMobileNavStore, type MobileNavConfig, type MobileScreen } from "./mobile/mobileNav";
import { MobileProjectSheet } from "./mobile/MobileProjectSheet";
import { overviewLiftProject, overviewScreenProject, overviewStackKey, overviewStackScreens } from "./mobile/overviewPhone";
import { renderViewerSheet, ViewerSheetContext, type MobileShellHost, type SheetRenderer } from "./mobile/MobileShell";
import { dropPendingSeatConfirmOutside, onOrchestratorDraftRequest } from "./orchestrator/draftPrefill";
import { onOrchestratorFocusRequest } from "./orchestrator/taskChips";
import { OrchestratorDock, dockOpenFor, rememberDockOpen } from "./orchestrator/OrchestratorDock";
import { OverviewBoard } from "./OverviewBoard";
import { BarIslandProvider, BarNeedsFilterProvider, BoardPaneProvider, type BarNeedsFilter } from "./ProjectBar";
import { GlobalSearch, transcriptFocusHash } from "./search/GlobalSearch";
import { ProjectDashboard, queueColumnOpen, TASK_FOCUS_EVENT } from "./ProjectDashboard";
import { TaskToastHost } from "./tasks/taskToast";
import { isChildConversation, OVERVIEW, projectKey } from "./projectModel";
import { readFleet } from "./navigation/fleet";
import type { OverviewTarget } from "./navigation/useOverviewWork";
import { NewAgentHost } from "./newAgent/NewAgentHost";
import { Sidebar } from "./navigation/Sidebar";
import { SidebarRestoreContext } from "./navigation/SidebarRestore";
import { SIDEBAR_HIDDEN_STORAGE_KEY, useStoredChoice } from "./navigation/storedChoice";
import { writeProjectPresentation } from "./projectActions/presentationClient";
import type { ProjectRowActions } from "./projectActions/rights";
import { useTeamView } from "./team/teamClient";
import { WorkspaceDot, type WorkspaceRailState } from "./team/WorkspaceSwitch";
import { ALL_WORKSPACES, desktopWorkspace, effectiveWorkspace, followSelection, workspaceScope } from "./team/workspaceFilter";
import { placeProject, useStoredWorkspace, useWorkspaces } from "./team/workspacesClient";
import { StateWritesAlert } from "./StateWritesAlert";
import { DeploymentStatusPill } from "./runtime/DeploymentStatusPill";
import { StagingBadge } from "./StagingBadge";
import { cleanTitle } from "./utils";
import { relayChatsCatalog, RelayChatsView, useRelayChats } from "./externalRelay/RelayChats";
import { relayIdOfChatsProject } from "@/lib/externalRelay/relayChats";
import { PRODUCT_NAME } from "@/lib/brand";

const PROJECT_KEY = "llvProject";

/** Reads the location hash into its conversation/file/project intent. Recognises
    the canonical `#c=<conversationId>` deep link alongside the legacy `#f=` /
    `#p=` forms (see parseConversationHash). */
function readHash(): ConversationHash {
  return parseConversationHash(location.hash);
}

export function initialProjectFromState(hash: string, storedProject: string | null): string {
  return parseConversationHash(hash).project ?? storedProject ?? OVERVIEW;
}

/** The transcript the catalog request pins, or null for the plain catalog.
    The plain catalog is the one every board poll already holds, so a request
    that changes nothing about it is answered by a version check or a delta; a
    pin is a new request scope with nothing cached behind it, so the whole
    catalog comes down again. A link therefore pins only what the plain catalog
    could not resolve: `hashPinWanted` says the plain catalog was asked and had
    no answer, and `retainedPath` is the open conversation that needed a pin of
    its own. */
export function filesRequestPin(pendingHash: ConversationHash | null, retainedPath: string | null, hashPinWanted = true): string | null {
  const hashPin = hashPinWanted ? pendingHash?.filePath ?? pendingHash?.conversationId : null;
  return hashPin ?? retainedPath;
}

/** Whether the plain catalog holds `file`, so opening it needs no pin of its
    own. An archived predecessor is held only while the catalog cap lets it
    stay, so it is pinned like a row the catalog lacks. */
export function catalogHoldsWithoutPin(file: FileEntry, unpinnedPaths: ReadonlySet<string>): boolean {
  return unpinnedPaths.has(file.path) && !isArchivedPredecessor(file);
}

/** Every fragment key this app speaks, each with a payload: conversation
    (`#c=`), transcript path (`#f=`), project (`#p=`), artifact preview
    (`#a=`, issue #884 — handled by ArtifactPreviewHost) — plus the empty
    hash and a task card (`#task=`). Pipeline and account screens are specific
    to the phone layout (#2105). The shell identifies unrecognized links. */
export function recognizedFragment(hash: string, { phone = false }: { phone?: boolean } = {}): boolean {
  if (hash === "" || /^#(?:c|f|p|a|task)=./.test(hash)) return true;
  return phone && /^#(?:pipeline=.|(?:pipelines|accounts)$)/.test(hash);
}

type ConversationTaskLink = { seq: number; named: string; id: string; authority: number; project: string; place: string | null };

/**
 * The read behind the shell's task-link notice. It is mounted for one link
 * (the caller keys it by the link and the id it reads), so the answer it shows
 * is that link's own: an answer to an earlier link, also one that named the
 * same id, is never read as this one's, and a link that was retired takes its
 * read's outcome with it. `onAbsent` is offered while another form of the id
 * remains to be tried: it is called once the server answered that this id is
 * no task, and never after a refused, unanswered or superseded read, nor for
 * a task the server answered in a project this reader's catalog does not
 * show. Until it has moved the link on, the notice keeps reading.
 */
function TaskLinkRead({ id, onAbsent }: { id: string; onAbsent: (() => void) | null }) {
  const { t } = useLocale();
  const linked = useTaskRecord(id, true);
  const absentRef = useRef(onAbsent);
  useLayoutEffect(() => { absentRef.current = onAbsent; });
  useLayoutEffect(() => { if (linked.absent) absentRef.current?.(); }, [linked.absent]);
  /* A task that cannot be shown here says so. One the server says is no task
     keeps reading while another form of its id is on its way to be asked. */
  if (linked.read === "missing" && !(linked.absent && onAbsent)) return <span role="status" data-phone-task-gone="" className="min-w-0">{t("mobile2.task.gone")}</span>;
  return <TaskReadNotice failed={linked.read === "failed"} retry={linked.retry} />;
}

/** Hand a task link to the board that is drawn, by the id of a task the catalog now carries. */
const sendTaskLink = (id: string) => { window.dispatchEvent(new CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id } })); };

function taskLinkId(hash: string): string | null {
  const screen = screenFromFragment(hash);
  return screen?.kind === "task" ? screen.id : null;
}

/** `requested`: the catalog request names this path. False while the plain
    catalog holds the conversation; it turns true when a confirmed payload no
    longer carries it, and the pinned payload that follows decides its fate. */
export type CatalogPinState = { path: string; hydrated: boolean; conversationId: string | null; requested: boolean; pin: string | null } | null;
/** `pin`: the request pin the row was resolved under, kept as the scope that
    already answered. Absent for a row the catalog list or search opened, whose
    own path is its pin. */
export type CatalogPinEvent =
  | { kind: "open"; path: string; conversationId?: string; unpinned?: boolean; pin?: string | null }
  | { kind: "resolve"; path: string; conversationId?: string; unpinned?: boolean; pin?: string | null }
  | { kind: "release"; path?: string }
  | { kind: "files"; paths: ReadonlySet<string>; pending: boolean; currentPath?: string };

export function reduceCatalogPin(state: CatalogPinState, event: CatalogPinEvent): CatalogPinState {
  if (event.kind === "open") return { path: event.path, hydrated: false, conversationId: event.conversationId ?? null, requested: !event.unpinned, pin: event.pin ?? null };
  if (event.kind === "resolve") return { path: event.path, hydrated: true, conversationId: event.conversationId ?? null, requested: !event.unpinned, pin: event.pin ?? null };
  if (event.kind === "release") return !event.path || state?.path === event.path ? null : state;
  if (!state) return state;
  const current = event.currentPath && event.currentPath !== state.path ? { ...state, path: event.currentPath } : state;
  if (current.hydrated && !event.pending && !event.paths.has(current.path)) return current.requested ? null : { ...current, requested: true };
  return current;
}

/** The request pin an open catalog conversation holds on its own: the scope its
    link resolved under, else its transcript path; none while the plain catalog
    holds it. */
export function retainedCatalogPin(state: CatalogPinState): string | null {
  return state?.requested ? (state.pin ?? state.path) : null;
}

/** The URL a project selection lands on: the project hash, or the bare route
    for the overview. History semantics (push over a focused-card entry, replace
    otherwise) live in `recordProjectNavigation`. */
function projectUrl(project: string): string {
  return project !== OVERVIEW ? "#p=" + encodeURIComponent(project) : location.pathname;
}

/** How long an unresolved conversation intent — a Back/Forward replay (issue
    #866) or a pasted `#c=`/`#f=` deep link — waits for its pinned poll to
    resolve the target before it reports the entry stale: a few poll rounds,
    then the intent clears so the failure is visible and later history actions
    stay usable. */
const STALE_FOCUS_REPLAY_MS = 8_000;

/** How long a pasted link stays unresolved before the shell says it is
    opening it: a link the plain catalog answers opens well inside this, so a
    fast open never flashes the notice. */
const LINK_PENDING_NOTICE_MS = 1_000;

/** The Overview's own search field, while the Overview is on screen. */
const overviewField = () => document.querySelector<HTMLInputElement>("[data-overview-search]");

/** Marks the history entry of Legatus's screen. */
const LEGATUS_ENTRY = "llvLegatus";

/** How long the unknown-fragment notice stays up before it dismisses itself.
    The stale-conversation notice never self-dismisses: an unresolved deep link
    keeps its visible not-found state until the operator navigates, resolves a
    new target, or dismisses it — a notice that evaporates while the hash stays
    put lands the tab back on the silent default view this fix exists to kill. */
const UNKNOWN_FRAGMENT_NOTICE_MS = 6_000;

/** The storage the first frame reads, or null in private mode. */
function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}


/* Client-mount gate for everything that reads the browser (#2071, D1). The
   server and the hydration render agree on "not ready" and draw the boot shell;
   the client mounts the app once the reader's language is here, and its state
   then starts from the hash and storage instead of from a guess. */
export function Viewer() {
  const { ready } = useLanguage();
  const mobile = useIsMobile();
  // Start the reader for a pasted link before the dashboard's effects
  // fill the browser's connections with API requests.
  useLayoutEffect(() => {
    const initial = readHash();
    if (initial.filePath || initial.conversationId) openConversationView();
  }, []);
  // Give React a chance to yield between the shell, dashboard and columns.
  const mounted = useDeferredValue(ready, mobile ? false : ready);
  return ready && (!mobile || mounted) ? <ViewerApp /> : <BootShell />;
}

type ConversationIntent = ConversationHash & { fromNotice?: boolean; refused?: boolean };
const NO_ROWS: FileEntry[] = [];

function ViewerApp() {
  const { t, locale } = useLocale();
  /* There is no operator credential to claim: same-origin IS the operator (see
     `operatorAuthority`), and no key, secret, cookie or paste exists anywhere in
     this app. This only erases what earlier rounds left on disk — a stored bearer,
     a stale startup fragment. */
  purgeLegacyOperatorCredential();
  /* The one presence publisher for the whole app: it reads the shared view bus
     that the board/scheme/mobile components report into and ships an ephemeral
     per-tab snapshot to the server. Renders nothing. */
  const reloadTo = useViewPresence();
  /* The interface language is the operator's, and agents write reports and
     board task text in it, so the server learns it from here once per load
     (docs/design/orchestrator-reports.md §4.2). */
  useEffect(() => { void syncOperatorLocale(); }, []);
  /* This tree only ever renders in the browser (the server draws the boot
     shell), so the first frame already stands on the hash or the stored
     project: no Overview frame before the project, no restore effect. */
  const [project, setProject] = useState<string>(() => initialProjectFromState(location.hash, readStored(PROJECT_KEY)));
  /* The Legatus screen (docs/design/legatus/build-plan.md, slice 4) stands
     where the Overview is drawn: opening it puts the page on the Overview's
     key, so a phone conversation opened from it stacks over it as one opened
     from the Overview does, and ‹ comes back to it. */
  const [legatusOpen, setLegatusOpen] = useState(false);
  const [pendingHash, setPendingHash] = useState<ConversationIntent | null>(() => {
    const initial = readHash();
    return initial.filePath || initial.conversationId ? initial : null;
  });
  const [initialLink] = useState(pendingHash);
  // A link may carry only an ID or a former path. Ask for the authorized entry first,
  // then check its current designation before navigating to the seat.
  // Historical conversations still use the board's reveal and recovery.
  // Both saved launch spellings name the same registry receipt.
  const entryId = pendingHash?.conversationId ?? (pendingHash?.filePath?.startsWith("spawn:") ? pendingHash.filePath : null);
  const link = useConversationEntry(pendingHash?.project ?? "", entryId
    ? { conversationId: entryId, seatEpoch: 0 } : null, NO_ROWS, pendingHash?.filePath);
  const linkedFile = link.file;
  const linkedProject = linkedFile?.conversationId ? projectKey(linkedFile) : null;
  const designation = useOrchestratorSeat(linkedProject);
  const linkedSeat = designation.status?.seat;
  const matchesSeat = !!linkedFile?.conversationId && linkedFile.conversationId === linkedSeat?.conversationId;
  // A launch still starting can already have a provisional board card.
  const provisional = link.transcriptStarting && entryId?.startsWith("spawn:");
  const checkingSeat = !!pendingHash && ((link.transcriptPending && !provisional) || link.transcriptDenied
    || (linkedProject !== null && !designation.status && !designation.failed) || matchesSeat);
  const [pendingTaskLink, setPendingTaskLink] = useState(() => taskLinkId(location.hash));
  /* A task link inside a conversation (an MCP call card, a report, a seat
     tick) whose task the catalog does not hold. It stands for the reader, the
     project and the phone screen it was tapped under: `authority` is the
     catalog reader then, `place` the phone's top screen. `named` is the id as
     the link carries it and `id` the one being read: `named` first, and its
     trimmed form only after the server answered that `named` is no task.
     `seq` numbers the link, so a read belongs to one link and to none after it. */
  const [conversationTaskLink, setConversationTaskLink] = useState<ConversationTaskLink | null>(null);
  const conversationTaskLinkSeq = useRef(0);
  const [catalogPin, dispatchCatalogPin] = useReducer(reduceCatalogPin, null);
  /* The link whose target the plain catalog could not resolve, and which
     therefore asks for the exact transcript. Held by identity: a new link is a
     new object and starts without a pin. */
  const [hashPinFor, setHashPinFor] = useState<ConversationHash | null>(null);
  const wantsHashPin = pendingHash !== null && hashPinFor === pendingHash;
  /* The link that has waited long enough to be announced, held by identity: a
     new link starts its own wait. */
  const [pendingNoticeFor, setPendingNoticeFor] = useState<ConversationHash | null>(null);
  const { systemHealth, files: polledFiles, pinOverlayPaths, requestScope, projectCatalog: polledProjectCatalog, projectAliases, projectDisplayNames: polledProjectDisplayNames, crownedProjects: serverCrownedProjects, archivedProjects: serverArchivedProjects, projectCwds, flows: polledFlows, pipelines: polledPipelines, pipelinesError, workflows, tasks: polledTasks, boardWindow, seatDecisions, secretRequestNotices, conversationAliases, launchRoutes, workLinks, loaded, cached = false, restored = false, scopeCertified, catalogFailures, failingSince, lastSuccessAt } = useFiles(project, filesRequestPin(pendingHash, retainedCatalogPin(catalogPin), wantsHashPin));
  /* A dismissal is drawn the moment a card's Dismiss is clicked: layered over
     the polled rows here, the one place they are read, so the cards, the
     phone's ⚠ count and the queue stop flagging it in the same frame
     (docs/design/needs-attention.md §5). */
  const { files: allFiles, pipelines } = useDismissalOverlay(polledFiles, polledPipelines);
  const tasks = usePrototypeDismissalOverlay(polledTasks);
  /* Whether the server answers (#2071 D7): one reading for every surface, from
     the files streak above and the runtime stream; no request of its own. */
  const reach = useDerivedServerReach({ catalogFailures, failingSince, lastSuccessAt });
  /* Crown/create curation (server-durable): the optimistic client seam plus
     the overlay entries for projects created before the next catalog poll. */
  const { crownedProjects, toggleCrown, createProject, createdCatalog } = useProjectCuration(serverCrownedProjects, polledProjectCatalog);
  const projectCatalog = useMemo(
    () => (createdCatalog.length ? [...polledProjectCatalog, ...createdCatalog] : polledProjectCatalog),
    [polledProjectCatalog, createdCatalog],
  );
  /* The relay's chats (relay-slice3.md §4) are listed with the other
     conversations: each paired service whose chats hold one is an entry of the
     sidebar under its name, and its leaf lists them (RelayChats.tsx). */
  const relayChats = useRelayChats();
  const railCatalog = useMemo(() => {
    const relays = relayChatsCatalog(relayChats);
    return relays.length ? [...projectCatalog, ...relays] : projectCatalog;
  }, [projectCatalog, relayChats]);
  const projectDisplayNames = useMemo(() => {
    if (!createdCatalog.length) return polledProjectDisplayNames;
    const merged = { ...polledProjectDisplayNames };
    for (const entry of createdCatalog) {
      if (entry.displayName) merged[entry.project] = entry.displayName;
    }
    return merged;
  }, [polledProjectDisplayNames, createdCatalog]);
  /* A committed account migration keeps the archived predecessor entry in the
     payload (for chain history) but it must never render as a second standalone
     card — every surface below sees only current generations. A no-op (same
     array identity) until something actually migrates.

     One carve-out: a `#c=`/`#f=` deep link can resolve to an archived
     predecessor that is the ONLY generation of its conversation in the payload
     (the successor transcript sits beyond the capped feed). Folding that row
     out left the pinned open with nothing to render — the board had no node
     for the focused path and the link silently opened nothing. Keeping the one
     pinned row cannot duplicate a card, and the moment a current generation
     arrives the pin retargets to it (see the catalog-pin files effect) and the
     predecessor folds away again. */
  /* The open conversation as the catalog last carried it. A conversation the
     plain catalog held can age out of a later payload; this keeps its row on
     the board for the one fetch that asks for it by name, instead of closing
     the pane under the reader and reopening it. */
  const openedRow = catalogPin ? firstFileAtPath(allFiles, catalogPin.path) : undefined;
  const [lastOpenedRow, setLastOpenedRow] = useState<FileEntry | null>(null);
  if (openedRow && openedRow !== lastOpenedRow) setLastOpenedRow(openedRow);
  const selectCurrentGenerations = useMemo(() => createCatalogSelection(withoutArchivedPredecessors), []);
  const files = useMemo(() => {
    const folded = selectCurrentGenerations(allFiles);
    const pinnedPath = catalogPin?.path;
    if (!pinnedPath
      || catalogPositions(allFiles).byPath.get(pinnedPath)?.some((position) => !isArchivedPredecessor(allFiles[position]!))
      || folded.some((file) => file.path === pinnedPath)) return folded;
    const pinned = firstFileAtPath(allFiles, pinnedPath);
    if (!pinned) {
      return catalogPin?.hydrated && lastOpenedRow?.path === pinnedPath ? [...folded, lastOpenedRow] : folded;
    }
    if (!isArchivedPredecessor(pinned)) return folded;
    /* Another archived row standing in for the same conversation gives way to
       the pinned one, so the focus it was opened for stays on the board as the
       conversation's one card until a current generation arrives. */
    const standing = pinned.conversationId ? folded.find((file) => file.conversationId === pinned.conversationId) : undefined;
    if (!standing) return [...folded, pinned];
    return isArchivedPredecessor(standing) ? folded.map((file) => file === standing ? pinned : file) : folded;
  }, [selectCurrentGenerations, allFiles, catalogPin, lastOpenedRow]);
  /* The paths the plain catalog carries: the payload without the rows only a
     pin admitted. */
  const unpinnedPaths = useMemo(() => {
    const pinOnly = new Set(pinOverlayPaths);
    return new Set(allFiles.filter((file) => !pinOnly.has(file.path)).map((file) => file.path));
  }, [allFiles, pinOverlayPaths]);
  const isMobile = useIsMobile();
  /* The phone's Overview is a board under a stack (#2098): a card opens its
     task, its pipeline or its conversation as a screen over it, and that
     screen is drawn by its own project's dashboard while the Overview stays
     the Viewer's project, so ‹ lands back on the Overview's columns. The
     screen on top names the project (or the one under it does, for a screen
     that names none); a poll that briefly misses it keeps the project it
     named last, for the same stack. */
  const mobileNav = useMobileNavStore();
  const stackedKey = useSyncExternalStore(mobileNav.subscribe, () => overviewStackKey(mobileNav.getState().stack), () => null);
  const liftKey = isMobile && project === OVERVIEW ? stackedKey : null;
  /* Each conversation opened over the Overview, with its project as the open
     knew it, so its screen is drawn before the poll carries its file. */
  const [openedOverOverview, setOpenedOverOverview] = useState<ReadonlyMap<string, string>>(() => new Map());
  const liftFound = overviewLiftProject(overviewStackScreens(liftKey), { tasks, pipelines, files: allFiles, conversationProjects: openedOverOverview });
  const liftFoundProject = liftFound ? canonicalClientProject(liftFound, projectAliases) : null;
  const [liftMemo, setLiftMemo] = useState<{ key: string; project: string } | null>(null);
  if (liftKey && liftFoundProject && (liftMemo?.key !== liftKey || liftMemo.project !== liftFoundProject)) {
    setLiftMemo({ key: liftKey, project: liftFoundProject });
  }
  const liftedProject = liftFoundProject ?? (liftKey && liftMemo?.key === liftKey ? liftMemo.project : null);
  /* The project the dashboard draws: the Viewer's own, or the one a screen
     over the phone's Overview belongs to. */
  const dashboardProject = liftedProject ?? project;
  /* Whether the phone's Overview is up: a conversation that lands there opens
     over it as a screen. Read from listeners, so it is kept in a ref. */
  const overviewPhoneRef = useRef(false);
  useEffect(() => {
    overviewPhoneRef.current = isMobile && project === OVERVIEW;
  }, [isMobile, project]);

  /* On the phone its navigation store owns the history (#2105): every screen
     and every sheet is one entry, standing on its own URL and naming the
     project it was written on. The store asks here, at the moment it writes,
     for the project, the board's URL and a conversation's link and typed
     identity; the values are read through a ref kept current by every render,
     because a screen is often pushed from an effect in the very commit that
     changed the project. */
  const phoneRef = useRef({ mobile: isMobile, project, files: allFiles });
  phoneRef.current = { mobile: isMobile, project, files: allFiles };
  const phoneConfig = useMemo<MobileNavConfig>(() => ({
    project: () => phoneRef.current.project,
    boardUrl: () => (phoneRef.current.project !== OVERVIEW ? "#p=" + encodeURIComponent(phoneRef.current.project) : location.pathname + location.search),
    conversation: (id) => {
      const file = phoneRef.current.files.find((entry) => entry.path === id);
      if (!file) return null;
      return { url: formatConversationHash(file), keys: { [FOCUS_HISTORY_STATE_KEY]: focusEntryFor(file, projectKey(file)) } };
    },
  }), []);
  /* Configured during render, before any screen under this one mounts and
     writes its first entry. */
  mobileNav.configure(isMobile ? phoneConfig : null);
  useEffect(() => {
    if (!isMobile) return;
    /* The Viewer's own records go through the store: a focus types the
       conversation's entry, a project selection is one board entry. */
    return setFocusHistoryOwner({
      focus: (entry, state, url) => mobileNav.mark({ path: entry.path ?? "", keys: state, url }),
      project: (url) => mobileNav.enterProject(parseConversationHash(url.includes("#") ? url.slice(url.indexOf("#")) : "").project ?? OVERVIEW, url),
      retarget: (renamed, state, url) => mobileNav.retargetProject(renamed, state, url),
    });
  }, [isMobile, mobileNav]);
  /* A phone screen's own link opened in a fresh tab (`#task=`, `#pipeline=`)
     can name a task or a lane of another project than the one this browser
     showed last: that project draws it, and its entry says so. A traversal
     restores the project its entry names, so this only ever meets a link. */
  const phoneTopKey = useSyncExternalStore(mobileNav.subscribe, () => screenKey(topScreen(mobileNav.getState())), () => "board");
  useEffect(() => {
    if (!isMobile || project === OVERVIEW) return;
    const [top] = overviewStackScreens(phoneTopKey);
    if (top?.kind !== "task" && top?.kind !== "pipeline") return;
    const owner = overviewScreenProject(top, { tasks, pipelines, files: allFiles });
    if (!owner || owner === project) return;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- a link names the project, once */
    setProject(owner);
    localStorage.setItem(PROJECT_KEY, owner);
    mobileNav.retargetProject(owner, null, location.href);
  }, [isMobile, project, phoneTopKey, tasks, pipelines, allFiles, mobileNav]);
  /* One selection per project: another project's row reads nothing of this one,
     and a replaced row of this one is swapped in by position (#4285). */
  const selectDashboard = useMemo(
    () => createCatalogSelection((rows) => rows.filter((file) => projectKey(file) === dashboardProject)),
    [dashboardProject],
  );
  const dashboardFiles = useMemo(() => {
    if (dashboardProject === OVERVIEW) return [];
    const selected = selectDashboard(files);
    return selected;
  }, [files, dashboardProject, selectDashboard]);
  // The saved board can open before the early links arrive, or offline.
  // Never wait for those links or apply a later answer to a drawn column.
  const [whole, setWhole] = useState(!isMobile);
  const opening = useMemo(() => {
    if (whole || !isMobile || !restored || !cached || loaded || phoneTopKey !== "board" || dashboardProject === OVERVIEW) return null;
    if (location.hash && !/^#p=[^&]+$/.test(location.hash)) return null;
    if (parseTimelinePreference(readStored(timelineStorageKey(dashboardProject))).view === "timeline") return null;
    return openingColumn(dashboardProject, readPlace(dashboardProject), tasks, pipelines, dashboardFiles);
  }, [whole, isMobile, restored, cached, loaded, phoneTopKey, dashboardProject, tasks, pipelines, dashboardFiles]);
  if (!whole && restored && cached && !opening) setWhole(true);
  const finishOpening = useCallback(() => startTransition(() => setWhole(true)), []);
  // No conversation is on screen yet. Build the feed's file grants with
  // the full board, or immediately if a tap opens a conversation.
  const conversationTasks = useConversationTaskIndex(opening ? [] : tasks, opening ? [] : pipelines);
  /* Every certified answer refreshes the names this browser remembers, so
     the next cold start names the project before its first answer (#2071). */
  useEffect(() => {
    if (loaded) rememberProjectNames(polledProjectDisplayNames);
  }, [loaded, polledProjectDisplayNames]);
  useEffect(() => {
    publishConversationAvailability(
      new Set(allFiles.flatMap((file) => file.conversationId ? [file.conversationId] : [])),
      new Map(allFiles.flatMap((file) => {
        const native = file.conversationId ? nativeConversationId(file.path) : null;
        return native ? [[native, file.conversationId!]] : [];
      })),
    );
  }, [allFiles]);
  /* This tab's optimistic flow closes apply before anything renders: the X
     on a flow strip clears the reviewer side of the scheme instantly. */
  const flows = useEffectiveFlows(polledFlows);
  const { archivedProjects, archiveProject, unarchiveProject } = useArchivedProjects(files, projectAliases, serverArchivedProjects);
  const catalogProjects = useMemo(() => new Set(projectCatalog.map((entry) => entry.project)), [projectCatalog]);
  /* The setup guide's Project step offers the projects the rail lists, the
     most recently active first, with the folder each one's orchestrator would
     work in; archived ones are left out (#1876 slice 3, #2166 §3.2). */
  const guideProjects = useMemo(() => projectCatalog
    .filter((entry) => !archivedProjects.has(entry.project))
    .sort((a, b) => b.smt - a.smt)
    .map((entry) => ({
      project: entry.project,
      name: projectLabel(t, entry.project, projectDisplayNames[entry.project], entry.displayName),
      cwd: projectCwds[entry.project] ?? entry.projectRoot ?? null,
      conversations: entry.conversations,
    })),
  [projectCatalog, archivedProjects, projectDisplayNames, projectCwds, t]);
  const catalogConversationCounts = useMemo(
    () => new Map(projectCatalog.map((entry) => [entry.project, entry.conversations])),
    [projectCatalog],
  );
  /* The per-project orchestrator dock (PRD #976 slice A). Its open state is the
     operator's and belongs to the PROJECT (#1149), exactly as the dock's width
     does (#1011): the server render and the first client render agree on
     «closed» (the Overview, which has no dock), and every project that comes
     after answers for itself in the render below. */
  const [orchestratorOpen, setOrchestratorOpen] = useState(false);
  /* The project the open state above was read for. A switch re-reads during
     render, so the dock the operator closed in one project stays closed there
     and nowhere else, with no frame of the previous project's answer. */
  const [orchestratorOpenProject, setOrchestratorOpenProject] = useState(OVERVIEW);
  /* The kanban face seats the orchestrator above its own columns (#1695 K3);
     the dock stays closed under it so one conversation has one composer. The
     desktop board is the kanban, so the dock waits until the dashboard says a
     project shows something else: the panel mounts once, where it is shown. */
  const [kanbanFace, setKanbanFace] = useState(true);
  if (orchestratorOpenProject !== project) {
    setOrchestratorOpenProject(project);
    setOrchestratorOpen(dockOpenFor(project));
  }
  /* The ONE global message search (issue #1054). It is shell state, not board
     state: the same overlay answers from the overview, from any project and on
     the phone, and it unmounts on close so every open starts on «my messages»
     with an empty query. */
  const [searchOpen, setSearchOpen] = useState(false);
  /* What the Overview's own field asked before it handed over to the palette. */
  const [searchAsked, setSearchAsked] = useState("");
  /* On the phone the palette covers the screen like any sheet, so it is one
     history entry and Back closes it (#2105). */
  const phoneSheet = useSyncExternalStore(mobileNav.subscribe, () => mobileNav.getState().sheet, () => null);
  const openSearch = useCallback(() => {
    if (phoneRef.current.mobile) mobileNav.openSheet("search");
    else {
      setSearchAsked("");
      setSearchOpen(true);
    }
  }, [mobileNav]);
  const searchMessages = useCallback((query: string) => {
    setSearchAsked(query);
    setSearchOpen(true);
  }, []);
  const closeSearch = useCallback(() => {
    if (phoneRef.current.mobile) mobileNav.closeSheet();
    else setSearchOpen(false);
  }, [mobileNav]);
  const [toastPath, setToastPath] = useState<string | null>(null);
  const seenQuestionsRef = useRef<Set<string> | null>(null);
  /* Reopening a file whose project is already selected does not change
     `project`, so ProjectDashboard would never remount or re-read prefs.
     Bumping this on every same-project open gives it an explicit signal. */
  const [openNonce, setOpenNonce] = useState(0);
  /* The jump channel into the board: nonce so repeated jumps to the same node
     re-flash (D9); consumed by ProjectDashboard's pendingFocusRef path. */
  const [focusRequest, setFocusRequest] = useState<{ path: string; nonce: number; catalog: boolean } | null>(null);
  /* Monotonic across the whole session, never derived from the previous
     request: a project switch clears the request to null, and a nonce read
     back from `null` restarted at 1 — the value the board's edge gate had
     already consumed for the last focus in the previous project — so the
     first cross-project open after any focus moved nothing (#1432). */
  const focusNonceRef = useRef(0);
  /* Placement without navigation — see `placePath` below. Its own state and its
     own nonce, so a place and a focus can never consume each other's edge. */
  const [placeRequest, setPlaceRequest] = useState<{ path: string; nonce: number } | null>(null);
  /* A Back/Forward replay whose target never resolved (issue #866): the entry
     is stale — deleted, purged, or beyond this machine. Fails visibly, then the
     rest of the history stays usable. */
  const [staleFocusNotice, setStaleFocusNotice] = useState<false | ConversationIntent>(false);
  /* A pasted URL whose fragment the app cannot interpret (issue #884): name
     the failure instead of quietly showing the default view. */
  const [unknownFragmentNotice, setUnknownFragmentNotice] = useState(() => !recognizedFragment(location.hash, { phone: isMobile }));
  /* Mirrors for the popstate replay path, which must read the latest values
     from stable event listeners without re-registering them per poll. */
  const filesRef = useRef<FileEntry[]>([]);
  const pendingHashRef = useRef<ConversationHash | null>(null);
  const staleTimerRef = useRef<number | null>(null);
  /* One history traversal fires `popstate` first, then `hashchange`. When the
     popstate half already replayed a typed focus entry, the hashchange half of
     that SAME traversal must not re-derive a weaker intent from the bare hash.
     Keyed to the traversal's target hash and self-clearing, so a same-URL
     multi-entry jump (which fires no hashchange) cannot leave a stale arm that
     swallows the next genuine hashchange — see `createTraversalFence`. */
  const traversalFenceRef = useRef(createTraversalFence());
  const unpinnedPathsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    filesRef.current = files;
  }, [files]);
  useEffect(() => {
    unpinnedPathsRef.current = unpinnedPaths;
  }, [unpinnedPaths]);
  useEffect(() => {
    pendingHashRef.current = pendingHash;
  }, [pendingHash]);

  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    const canonical = canonicalClientProject(project, projectAliases);
    if (canonical === project) return;
    setProject(canonical);
    localStorage.setItem(PROJECT_KEY, canonical);
    /* A rename, not a navigation: a typed focus entry keeps its place in the
       history stack and only re-labels its stored project. */
    retargetRecordedProject(canonical, projectUrl(canonical));
  }, [project, projectAliases]);

  useEffect(() => {
    const onHash = () => {
      /* The popstate half of this same traversal already replayed a typed
         focus entry with its full stored identity; deriving a second, weaker
         intent from the bare hash would drop the project and path support. */
      if (traversalFenceRef.current.swallows(location.hash)) return;
      setPendingTaskLink(taskLinkId(location.hash));
      /* The address moved on: a conversation's task link still being read is
         no longer where the operator is going. */
      setConversationTaskLink(null);
      /* A traversal onto an entry the phone wrote (#2105): its popstate half
         already restored the place and the project the entry names, and a
         screen's own URL never opens anything else. A conversation link on an
         entry whose screen is not that conversation is not the operator's to
         follow — it is how Back from a task's agent once reopened the
         orchestrator. */
      const phone = phoneRef.current.mobile && standsOnOwnUrl(window.history.state, location.href) ? readMobileNavEntry(window.history.state) : null;
      if (phone) {
        setStaleFocusNotice(false);
        if (topScreen(phone).kind !== "chat") {
          setPendingHash(null);
          dispatchCatalogPin({ kind: "release" });
          setFocusRequest(null);
          return;
        }
      }
      /* Navigation is one of the two exits a durable not-found notice has
         (the other is its dismiss button): a new attempt starts clean. */
      setStaleFocusNotice(false);
      const next = readHash();
      if (next.filePath || next.conversationId) {
        openConversationView();
        dispatchCatalogPin({ kind: "release" });
        setFocusRequest(null);
        setPendingHash(next);
      }
      else {
        /* Navigation moved off the conversation link: the old target must
           stop pinning polls and must not open later out of nowhere. */
        setPendingHash(null);
        dispatchCatalogPin({ kind: "release" });
        setFocusRequest(null);
        if (next.project) setProject(next.project);
        /* Back cleared the hash entirely: that entry was the overview. */
        else if (!location.hash) setProject(OVERVIEW);
      }
      if (!recognizedFragment(location.hash, { phone: phoneRef.current.mobile })) setUnknownFragmentNotice(true);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  /* Browser/mouse Back and Forward (issue #866): a typed entry replays through
     the SAME bounded resolver a live deep link uses — pendingHash pins the
     target into the ongoing poll, `resolveConversationTarget` resolves by
     stable conversation id (aliases, migrations, launch routes included), and
     `openPinnedFile` moves the existing camera. No reload, no route remount,
     no board rebuild, no snapshot: this handler only sets the two states the
     hashchange path already sets. Untyped entries fall through to it. */
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      /* On the phone the store reads the entry first (the same reading its
         own listener gets): the place, and the project it was written on,
         which comes back with it — the Overview included (#2098, #2105). */
      const landing = phoneRef.current.mobile ? mobileNav.land(event.state, event) : null;
      /* An entry a ‹ passes through on its way to the screen under the one
         it left: nothing is drawn from it, so nothing of it replays, and its
         own hashchange is skipped. */
      if (landing?.kind === "passing") {
        traversalFenceRef.current.arm(location.hash);
        return;
      }
      /* Back and Forward are the operator going somewhere else: a
         conversation's task link still being read does not follow them there.
         On the phone the link stands for the screen it was tapped on, and a
         traversal that leaves that screen retires it below. */
      if (!phoneRef.current.mobile) setConversationTaskLink(null);
      const phone = landing?.kind === "phone" ? landing : null;
      const phoneProject = phone?.entry.project ?? null;
      const projectMoved = phoneProject !== null && phoneProject !== phoneRef.current.project;
      if (projectMoved) {
        setProject(phoneProject);
        localStorage.setItem(PROJECT_KEY, phoneProject);
      }
      if (!phone) setLegatusOpen(Boolean((event.state as Record<string, unknown> | null)?.[LEGATUS_ENTRY]));
      const entry = parseFocusHistoryState(event.state);
      if (!entry) return;
      /* The browser has already applied this traversal's URL, so the fragment
         read here is exactly the hash whose follow-up hashchange must skip. */
      traversalFenceRef.current.arm(location.hash);
      /* A phone entry replays its conversation only when that conversation is
         what the traversal brought on screen: a sheet closed over it, or a
         pop the store made itself, has nothing to resolve. */
      if (phone && (topScreen(phone.entry).kind !== "chat" || (!phone.topChanged && !projectMoved))) return;
      setStaleFocusNotice(false);
      dispatchCatalogPin({ kind: "release" });
      setFocusRequest(null);
      /* Cross-project entries select the stored project first, then resolve.
         A phone entry already selected the one it was written on. */
      if (!phone) {
        setProject(entry.project);
        localStorage.setItem(PROJECT_KEY, entry.project);
      }
      const intent: ConversationHash = entry.conversationId
        ? { conversationId: entry.conversationId, filePath: null, project: entry.project }
        : { conversationId: null, filePath: entry.path, project: entry.project };
      setPendingHash(intent);
      /* A replay target the polls cannot produce is stale: report it and free
         the stack instead of pinning a dead intent forever. */
      if (staleTimerRef.current !== null) window.clearTimeout(staleTimerRef.current);
      staleTimerRef.current = window.setTimeout(() => {
        staleTimerRef.current = null;
        const pending = pendingHashRef.current;
        if (pending !== intent) return;
        setPendingHash(null);
        dispatchCatalogPin({ kind: "release" });
        setStaleFocusNotice(intent);
      }, STALE_FOCUS_REPLAY_MS);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (staleTimerRef.current !== null) window.clearTimeout(staleTimerRef.current);
    };
  }, [mobileNav]);

  useEffect(() => {
    if (!unknownFragmentNotice) return;
    const timer = window.setTimeout(() => setUnknownFragmentNotice(false), UNKNOWN_FRAGMENT_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [unknownFragmentNotice]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* The state half of a project selection, shared by routes that write their
     own history entry (a card focus records `#c=`, which already names the
     project) and routes that record a plain project navigation. */
  const applyProject = useCallback((nextProject: string) => {
    setProject(nextProject);
    setLegatusOpen(false);
    setPendingTaskLink(null);
    setConversationTaskLink(null);
    /* Explicit project navigation replaces the hash without a hashchange
       event, so any unresolved conversation intent is cancelled here — and a
       deliberate navigation retires the durable not-found notice. */
    setStaleFocusNotice(false);
    setPendingHash(null);
    dispatchCatalogPin({ kind: "release" });
    setFocusRequest(null);
    localStorage.setItem(PROJECT_KEY, nextProject);
    /* The phone shell lands on the board with no sheet open (mobile v2 §3.3),
       and an entry written in this same gesture names the project it is now
       drawn in, before the render that takes the new project (#2105). */
    phoneRef.current = { ...phoneRef.current, project: nextProject };
    getMobileNav().home();
  }, []);

  const selectProject = useCallback((nextProject: string) => {
    applyProject(nextProject);
    recordProjectNavigation(projectUrl(nextProject));
  }, [applyProject]);
  /* A link to a task the board summary left out (an older finished one):
     its full record is read and this document treats it as carried, so the
     link lands where the full catalog would have put it
     (docs/design/board-cold-load-summary.md). */
  const stackedTask = overviewStackScreens(liftKey).findLast(screen => screen.kind === "task");
  /* A conversation's task link reads the same way while it is current: the
     reader, the project and (on the phone) the screen it was tapped on still
     stand. A reader replaced meanwhile leaves it inert, so an answer that
     arrives late opens nothing. Only a summary leaves tasks out: against a
     complete catalog a task it lacks is gone, and the link does nothing. */
  const conversationLinkId = conversationTaskLink && boardWindow && conversationTaskLink.authority === readBoardAuthority()
    && conversationTaskLink.project === project && (conversationTaskLink.place === null || conversationTaskLink.place === phoneTopKey)
    ? conversationTaskLink.id : null;
  const linkId = conversationLinkId ?? (isMobile ? (stackedTask?.kind === "task" && !liftedProject ? stackedTask.id : null) : pendingTaskLink);
  // An older server may still return the complete catalog. In that case the
  // phone can immediately return home for a deleted task, as for other lost screens.
  const linkMissing = Boolean(linkId && loaded && (!isMobile || boardWindow) && !tasks.some(row => row.id === linkId));
  const linkTasks = useRef(tasks);
  useEffect(() => { linkTasks.current = tasks; }, [tasks]);
  /* The board hands over a link whose id, exactly as the link carries it, the
     catalog lacks. Only a summary leaves tasks out, so only under one is there
     a record to ask for: the answer says whether this reader took the link.
     A link taken here is the newest place the operator asked to go, so it
     replaces a `#task` link still waiting under the same notice. */
  const openConversationTaskLink = useCallback((named: string): boolean => {
    /* Asked only about a task the catalog lacks, so the link that comes back
       below can never ask again. */
    if (!readFilesBoardWindow() || linkTasks.current.some(row => row.id === named)) return false;
    conversationTaskLinkSeq.current += 1;
    setConversationTaskLink({ seq: conversationTaskLinkSeq.current, named, id: named, authority: readBoardAuthority(), project: phoneRef.current.project,
      place: isMobile ? screenKey(topScreen(mobileNav.getState())) : null });
    if (!isMobile) setPendingTaskLink(null);
    return true;
  }, [isMobile, mobileNav]);
  /* The record is here: the link goes to the board again, which opens the task
     as it opens one the catalog always carried, in its own project. */
  useEffect(() => {
    if (!conversationTaskLink) return;
    const landed = conversationLinkId !== null && tasks.some(row => row.id === conversationLinkId);
    if (conversationLinkId !== null && !landed) return;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the link is done: its task is here, or its reader, project or screen is gone */
    setConversationTaskLink(null);
    if (landed) sendTaskLink(conversationLinkId);
  }, [conversationTaskLink, conversationLinkId, tasks]);
  /* The server answered that the id the link carries is no task. Links written
     before ids were compared exactly named a task by an id with whitespace
     around it, so the trimmed id is tried next, and only now: a refused read,
     one nobody answered and one a newer reader replaced say nothing about the
     task, and each keeps the notice with its Retry. The trimmed task opens
     from the catalog when it is carried and is read like the first otherwise. */
  const conversationLinkFallback = conversationTaskLink !== null && conversationLinkId === conversationTaskLink.named
    && conversationTaskLink.named.trim() !== "" && conversationTaskLink.named.trim() !== conversationTaskLink.named;
  const tryTrimmedTaskLink = () => {
    if (!conversationTaskLink || !conversationLinkFallback) return;
    const trimmed = conversationTaskLink.named.trim();
    if (!linkTasks.current.some(row => row.id === trimmed)) {
      setConversationTaskLink({ ...conversationTaskLink, id: trimmed });
      return;
    }
    setConversationTaskLink(null);
    sendTaskLink(trimmed);
  };

  const openLegatus = useCallback(() => {
    applyProject(OVERVIEW);
    recordProjectNavigation(projectUrl(OVERVIEW));
    /* Legatus's screen shares the Overview's address, so its entry says which of the two Back returns to. */
    if (!phoneRef.current.mobile) window.history.replaceState({ [LEGATUS_ENTRY]: true }, "");
    setLegatusOpen(true);
  }, [applyProject]);
  /* «Needs you» from any screen: the Legatus screen, its column on «Needs you». */
  const openNeedsYou = useCallback(() => {
    requestLegatusNeeds();
    openLegatus();
  }, [openLegatus]);
  /* The board hands its pane in for a panel that no longer docks beside it. */
  const ignorePane = useCallback(() => {}, []);
  useEffect(() => {
    if (isMobile || !pendingTaskLink) return;
    const task = tasks.find(row => row.id === pendingTaskLink);
    if (!task) return;
    // Use the dashboard's existing cross-project task focus after its data arrives.
    sessionStorage.setItem("llvTaskFocus", task.id);
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- follow a task link after the catalog arrives */
    applyProject(task.project);
    /* A dashboard reads that focus when it renders. The board of the task's
       own project may already be drawn, with nothing here to render it again:
       it is told, so the link does not wait there for the next catalog update. */
    window.dispatchEvent(new Event(TASK_FOCUS_EVENT));
  }, [isMobile, pendingTaskLink, tasks, applyProject]);
  /* A project row's menu (the rail, the phone's project sheet): the board's own
     archive and restore, and the display name, through the project settings. */
  const projectRowActions = useMemo<ProjectRowActions>(() => ({
    rename: async (target, name) => {
      const result = await writeProjectPresentation(target, { name });
      if (result.ok) requestFilesRefresh();
      return result;
    },
    archive: async (target) => {
      const result = await archiveProject(target);
      /* As the board's ⋯ does: the project on screen leaves for the Overview. */
      if (result.ok && target === phoneRef.current.project) selectProject(OVERVIEW);
      return result;
    },
    unarchive: unarchiveProject,
  }), [archiveProject, unarchiveProject, selectProject]);

  /* Workspaces (docs/design/workspaces.md §13.4): on a team install with at
     least one, the rail, the phone's project sheet and the Overview show the
     chosen workspace's projects. Nothing else is filtered. Without one, none
     of them receives anything and each draws what it always drew. */
  const teamView = useTeamView({ load: false });
  const workspacesView = useWorkspaces({ enabled: teamView?.mode === "team" });
  const teamWorkspaces = workspacesView?.mode === "team" && workspacesView.workspaces.length ? workspacesView : null;
  const [storedWorkspace, setStoredWorkspace] = useStoredWorkspace();
  const currentWorkspace = (isMobile ? effectiveWorkspace : desktopWorkspace)(teamWorkspaces, storedWorkspace);
  const workspaceState = useMemo<WorkspaceRailState | undefined>(() => (teamWorkspaces ? {
    view: teamWorkspaces,
    chosen: currentWorkspace,
    choose: (next) => {
      setStoredWorkspace(next);
      /* The board leaves a project the new choice does not list, for the
         Overview of the choice. */
      const scope = workspaceScope(teamWorkspaces, next);
      if (scope && project !== OVERVIEW && !scope.has(project)) selectProject(OVERVIEW);
    },
    place: placeProject,
    leave: (path) => (isMobile ? mobileNav.leave(path) : window.location.assign(path)),
  } : undefined), [teamWorkspaces, currentWorkspace, setStoredWorkspace, project, selectProject, isMobile, mobileNav]);
  /* A link, a search result or a notification can select a project outside
     the chosen workspace: the choice follows it, so its row is in the rail. */
  useEffect(() => {
    if (!teamWorkspaces) return;
    const next = followSelection(teamWorkspaces, currentWorkspace, project);
    if (next !== currentWorkspace) setStoredWorkspace(next);
  }, [project, teamWorkspaces, currentWorkspace, setStoredWorkspace]);
  const workspaceEyebrow = useMemo(() => {
    if (!teamWorkspaces) return undefined;
    const chosen = currentWorkspace === ALL_WORKSPACES ? null : teamWorkspaces.workspaces.find((workspace) => workspace.id === currentWorkspace);
    return chosen ? (
      <><WorkspaceDot color={chosen.color} size={7} /><span className="min-w-0 truncate">{chosen.name}</span></>
    ) : (
      <><Folders className="h-3 w-3 shrink-0" aria-hidden /><span className="min-w-0 truncate">{t("workspaces.all")}</span></>
    );
  }, [teamWorkspaces, currentWorkspace, t]);

  /* A phone screen of another project, from a link (#2105): a task or a lane a
     message names. Over the Overview it goes on the stack like any screen, and
     its own project's dashboard draws it. On a project's board that project
     becomes the one drawn, with no entry of its own, and the screen is the one
     entry the link writes: Back returns to the place the operator left, in its
     own project. */
  const openPhoneScreenElsewhere = useCallback((screen: MobileScreen, target: string) => {
    if (phoneRef.current.project !== OVERVIEW) applyProject(target);
    mobileNav.push(screen);
  }, [applyProject, mobileNav]);

  /* Opening or closing the dock is a statement about THIS project (#1149): it
     is remembered under the project's own key, so the projects the operator is
     not looking at keep the dock exactly as they had it. */
  const toggleOrchestrator = useCallback(() => {
    setOrchestratorOpen((open) => {
      const next = !open;
      rememberDockOpen(project, next);
      return next;
    });
  }, [project]);

  /* The setup guide hands the operator to a project's orchestrator draft
     (#1876 slice 3, #2166 §3.3): open the project on its Board with its seat
     expanded. The draft itself takes the prefill and the pending confirm; the
     dashboard takes the Board; the phone's seat card opens its own sheet. */
  useEffect(() => onOrchestratorDraftRequest((request) => {
    /* A mounted phone card handles the tour's Create request itself.
       Selecting the same project again would close its new sheet via home(). */
    if (isMobile && request.create && request.project === phoneRef.current.project && topScreen(mobileNav.getState()).kind === "board") return;
    selectProject(request.project);
    if (isMobile) return;
    expandKanbanSeat(request.project);
    rememberDockOpen(request.project, true);
    setOrchestratorOpenProject(request.project);
    setOrchestratorOpen(true);
  }), [isMobile, mobileNav, selectProject]);
  /* A card's «Ask» button attached a task to this project's orchestrator
     composer: show that composer. The kanban seat expands itself; here the
     dock opens for a board that has no seat on it. The shell stays on the
     project it is on, so the board does not move away from the card. */
  useEffect(() => onOrchestratorFocusRequest((requested) => {
    if (isMobile || requested !== project) return;
    rememberDockOpen(project, true);
    setOrchestratorOpen(true);
  }), [isMobile, project]);
  /* A confirm the guide asked for belongs to the project it named: moving to
     another one drops it, so a later visit designates nothing by itself. */
  useEffect(() => dropPendingSeatConfirmOutside(project), [project]);

  /* The whole sidebar goes away behind one control (issue #1819): while a stream
     is watching, no project name, count, limit or account name may be on the
     screen at all. Hidden means UNMOUNTED — the system block stops fetching
     with it — each page's bar holds the control that brings it back
     (`SidebarRestore`), and the choice is this browser's, read on the first client
     frame (the server draws the boot shell, which reads it too). A missing or
     unreadable value means shown. */
  const [railHidden, toggleRail] = useStoredChoice(SIDEBAR_HIDDEN_STORAGE_KEY, "hidden", "shown");
  /* The overview board has no project view state to report: presence publishes
     the overview context/slice here, and ProjectDashboard takes over the moment
     a project opens. */
  useEffect(() => {
    /* A screen over the phone's Overview is its project's dashboard, which
       reports itself; the Overview reports again once ‹ brings it back. */
    if (project !== OVERVIEW || liftedProject) return;
    viewBus.reportContext(OVERVIEW_CONTEXT);
    viewBus.reportSlice(OVERVIEW_SLICE);
  }, [project, liftedProject]);

  /* A tapped account badge (issue #229) opens the accounts surface. On the
     phone the limits blocks live on the shell's Accounts & limits screen
     (mobile v2 lane 1), so the request pushes that screen first; its
     per-engine block then claims the retained request on mount. */
  useEffect(() => {
    if (!isMobile) return;
    return onAccountPanelRequest(() => getMobileNav().push({ kind: "accounts" }));
  }, [isMobile]);

  /* A press on an agent's notice, a question's toast or a started agent opens
     the conversation in its card on its project's board. One deliberate
     gesture, one typed history entry: the card focus record carries the
     project, so no separate project entry is written, and Back returns to the
     screen it left. */
  const openFile = useCallback(
    (file: FileEntry) => {
      openConversationView();
      const key = projectKey(file);
      /* An agent's conversation opened from its stage writes no entry of its
         own: the one the tab stands on takes its name before it is left. The
         phone's screens have entries of their own. */
      const left = viewBus.getSlice().focusedPath;
      const from = left && left !== file.path && !phoneRef.current.mobile ? filesRef.current.find((entry) => entry.path === left) : undefined;
      if (from) recordFocusNavigation(from, projectKey(from), { restore: true });
      queueColumnOpen(key, file.path, isChildConversation(file));
      applyProject(key);
      recordFocusNavigation(file, key);
      setOpenNonce((value) => value + 1);
      focusNonceRef.current += 1;
      setFocusRequest({ path: file.path, nonce: focusNonceRef.current, catalog: false });
    },
    [applyProject],
  );

  /* A conversation opened over the phone's Overview (#2098): a card's row,
     its sheet's «Open first agent», the ⚠ sheet, an arrival, an in-app link,
     a search result, and a replay of any of those. It is a SCREEN pushed onto
     the stack the operator is on,
     full screen and never inside a card, and its own project's dashboard
     draws it (see `liftedProject`), so ‹ lands on the screen under it and in
     the end on the Overview. The screen's entry carries the conversation's
     link and typed identity (the store writes both, #2105); the focus request
     is what puts the conversation on its project's board for the screen to
     show. */
  const openOverOverview = useCallback((file: FileEntry, { catalog = false }: { catalog?: boolean } = {}) => {
    const nav = mobileNav;
    const onTop = topScreen(nav.getState());
    /* A cloud conversation is no file: no address names it and nothing is
       asked of the file list, so only its screen goes on the stack. Its lane
       names the project, after a reload too (`overviewScreenProject`). */
    if (file.cloudAttempt) {
      if (onTop.kind !== "chat" || onTop.id !== file.path) nav.push({ kind: "chat", id: file.path });
      setPendingHash(null);
      setStaleFocusNotice(false);
      return;
    }
    const fileProject = projectKey(file);
    setOpenedOverOverview((known) => (known.get(file.path) === fileProject ? known : new Map(known).set(file.path, fileProject)));
    recordFocusNavigation(file, fileProject, { restore: true });
    if (onTop.kind !== "chat" || onTop.id !== file.path) nav.push({ kind: "chat", id: file.path });
    setPendingHash(null);
    setStaleFocusNotice(false);
    focusNonceRef.current += 1;
    setFocusRequest({ path: file.path, nonce: focusNonceRef.current, catalog });
  }, [mobileNav]);

  /* Full-catalog list/search rows can sit beyond the scheme window. Their path
     stays pinned for the displayed conversation so recurring polls preserve
     the node after the transient hash intent resolves. A conversation the
     plain catalog already carries is not pinned: the pin is a request scope of
     its own and brings the whole catalog down again. */
  const openPinnedFile = useCallback((file: FileEntry, resolution?: { pin: string | null; restore: boolean }) => {
    const hydrated = !!resolution;
    const pin = resolution?.pin ?? null;
    /* On the phone's Overview every landing (a replay, a search result, a
       pasted link, a catalog row) opens the conversation as a screen over it
       and keeps the Overview, so ‹ comes back to it (#2098). */
    if (overviewPhoneRef.current) {
      setStaleFocusNotice(false);
      dispatchCatalogPin({ kind: hydrated ? "resolve" : "open", path: file.path, conversationId: file.conversationId, unpinned: catalogHoldsWithoutPin(file, unpinnedPathsRef.current), pin });
      openOverOverview(file, { catalog: true });
      return;
    }
    const key = projectKey(file);
    /* A resolution landing is the third exit for the not-found notice: the
       viewer is now showing a conversation, so the failure claim is over. */
    setStaleFocusNotice(false);
    queueColumnOpen(key, file.path, isChildConversation(file));
    dispatchCatalogPin({ kind: hydrated ? "resolve" : "open", path: file.path, conversationId: file.conversationId, unpinned: catalogHoldsWithoutPin(file, unpinnedPathsRef.current), pin });
    setProject(key);
    localStorage.setItem(PROJECT_KEY, key);
    setOpenNonce((value) => value + 1);
    focusNonceRef.current += 1;
    setFocusRequest({ path: file.path, nonce: focusNonceRef.current, catalog: true });
    /* A replay re-types the entry the tab is standing on. A catalog
       or notice click records the deliberate navigation. On the
       phone the conversation's own screen is its entry, pushed over the place
       the operator is (#2105); one in another project goes over that
       project's board, and the entry the operator left stays under it. */
    if (phoneRef.current.mobile && key !== phoneRef.current.project) getMobileNav().home();
    recordFocusNavigation(file, key, { restore: resolution?.restore });
  }, [openOverOverview]);

  const openCatalogFile = useCallback((file: FileEntry) => {
    openPinnedFile(file);
    const hash = formatConversationHash(file);
    setPendingHash(parseConversationHash(hash));
  }, [openPinnedFile]);

  /* Opening a global-search result (issue #1054). A selection carries only the
     transcript path, so it enters the SAME resolver a deep link uses: the hash
     assignment records the history entry and its hashchange drives resolution.
     But the tab can already be standing on that exact `#f=` while the
     conversation is NOT on screen, because plenty happens here without touching
     the hash — the transcript ages out of the capped feed, the card is closed,
     the board switches to List view. Assigning an unchanged hash fires no
     hashchange, so in that case the intent is set directly; without it the
     palette closed over a selection that never reopened, and "find, open,
     continue" stopped at find. */
  const openSearchResult = useCallback((transcriptPath: string) => {
    const hash = transcriptFocusHash(transcriptPath);
    /* On the phone the conversation's screen writes its own entry over the
       place the palette was opened on (#2105); a hash of its own under that
       screen would be a second entry for one open. */
    if (location.hash !== hash && !phoneRef.current.mobile) {
      location.hash = hash;
      return;
    }
    setStaleFocusNotice(false);
    dispatchCatalogPin({ kind: "release" });
    setFocusRequest(null);
    setPendingHash(parseConversationHash(hash));
  }, []);

  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!pendingHash) return;
    if (link.transcriptDenied || (matchesSeat && linkedSeat?.revoked)) {
      setStaleFocusNotice({ ...pendingHash, refused: true });
      setPendingHash(null);
      return;
    }
    if (!matchesSeat || !linkedProject || !linkedFile) return;
    if (project !== linkedProject) {
      if (isMobile) mobileNav.home();
      setProject(linkedProject);
      localStorage.setItem(PROJECT_KEY, linkedProject);
      return;
    }
    setStaleFocusNotice(false);
    dispatchCatalogPin({ kind: "release" });
    recordFocusNavigation(linkedFile, project, { restore: !pendingHash.fromNotice });
    if (isMobile) {
      const top = topScreen(mobileNav.getState());
      if (top.kind !== "chat" || top.id !== linkedFile.path) mobileNav.push({ kind: "chat", id: linkedFile.path });
    } else expandKanbanSeat(project);
    setPendingHash(null);
  }, [pendingHash, link.transcriptDenied, matchesSeat, linkedSeat, linkedProject, linkedFile, project, isMobile, mobileNav]);

  useEffect(() => {
    if (!pendingHash || checkingSeat || allFiles.length === 0) return;
    /* Resolves against the UNFILTERED payload (finding 6): a legacy `#f=` path
       may point at an archived predecessor, which `withoutArchivedPredecessors`
       has already folded out of `files`. Resolving against `allFiles` keeps that
       predecessor visible long enough to redirect the link to its current
       generation; the canonical `#c=` id resolves the same way. */
    const hit = resolveConversationTarget(allFiles, pendingHash, conversationAliases, launchRoutes);
    /* A miss keeps the request pending: the pinned `path` param asks the
       scanner to include the exact transcript on the next poll, so a fresh
       `#f=` link to a demoted archived predecessor resolves once that poll
       lands instead of being cleared after the first cap-limited payload. */
    if (hit) {
      /* The scope that answered keeps serving the row: moving the pin to the
         transcript path would be a second cold scope, with nothing cached
         behind it, that drops the row until it answers. A notice click has
         no history entry yet, even if the file arrived in a later poll. */
      openPinnedFile(hit, {
        pin: wantsHashPin ? filesRequestPin(pendingHash, null, true) : null,
        restore: !pendingHash.fromNotice,
      });
      setPendingHash(null);
    }
  }, [pendingHash, checkingSeat, wantsHashPin, allFiles, conversationAliases, launchRoutes, openPinnedFile]);
  /* The plain catalog answered and does not carry the target (a conversation
     beyond its cap, an archived predecessor, an id it has never seen): only
     now does the link ask for the exact transcript. */
  useEffect(() => {
    if (!pendingHash || checkingSeat || wantsHashPin || !loaded || !scopeCertified) return;
    if (resolveConversationTarget(allFiles, pendingHash, conversationAliases, launchRoutes)) return;
    setHashPinFor(pendingHash);
  }, [pendingHash, checkingSeat, wantsHashPin, loaded, scopeCertified, allFiles, conversationAliases, launchRoutes]);
  /* eslint-enable react-hooks/set-state-in-effect */

  /* A deep-link intent no payload resolves (the id is absent from the corpus
     and from its own pinned request) must FAIL VISIBLY: sitting silently on the
     default view read as "the page just reloads and nothing opens". Same
     bounded deadline the Back/Forward replay uses; the countdown starts only
     once a payload certified for the pinned request scope exists, and a
     resolution clearing `pendingHash` cancels it. The last-known stand-in
     another scope lends while the pinned fetch is in flight (#1432) carries
     `loaded` and says nothing about the target, so it must not start the
     clock: a pinned fetch slower than the deadline would otherwise be reported
     stale before it could answer. The popstate path arms its own
     identity-checked timer — for a replayed entry both reach the same notice.
     The clock starts on the payload certified for the pinned scope, which only
     exists once the plain catalog has failed to resolve the target. */
  useEffect(() => {
    if (!pendingHash || !wantsHashPin || !loaded || !scopeCertified) return;
    const timer = window.setTimeout(() => {
      setPendingHash(null);
      dispatchCatalogPin({ kind: "release" });
      setStaleFocusNotice(pendingHash);
    }, STALE_FOCUS_REPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [pendingHash, wantsHashPin, loaded, scopeCertified]);

  /* A link that is still looking for its conversation says so, so the board
     underneath is never read as the answer. */
  useEffect(() => {
    if (!pendingHash) return;
    const timer = window.setTimeout(() => setPendingNoticeFor(pendingHash), LINK_PENDING_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [pendingHash]);

  const releaseCatalogFile = useCallback((path: string) => {
    dispatchCatalogPin({ kind: "release", path });
    setFocusRequest((current) => current?.path === path ? null : current);
    /* A closed conversation leaves the address: a reload reads the hash back,
       so a hash still naming it would reopen what the operator closed. The
       entry is rewritten in place (see releaseFocusNavigation). */
    const closed = phoneRef.current.files.find((file) => file.path === path) ?? { path };
    if (releaseFocusNavigation(closed, projectUrl(project))) return;
    /* The address names another conversation: that one is still the operator's. */
    const addressed = readHash();
    if (catalogPin?.path === path && !addressed.conversationId && !addressed.filePath) recordProjectNavigation(projectUrl(project));
  }, [catalogPin, project]);

  useEffect(() => {
    if (!catalogPin?.hydrated || pendingHash) return;
    /* A scope transition (the pin just moved to a new request URL) is served
       by the previous scope's rows until its own fetch lands (#1432). That
       stand-in is not evidence the transcript disappeared — releasing the
       hydrated pin on it dropped every freshly resolved beyond-cap deep link
       right after it opened. Only a payload certified for THIS scope may
       retire the pin. */
    if (!loaded || !scopeCertified) return;
    const currentPath = catalogPin.conversationId
      ? files.find((file) => file.conversationId === catalogPin.conversationId)?.path
      : undefined;
    dispatchCatalogPin({
      kind: "files",
      paths: new Set(allFiles.map((file) => file.path)),
      pending: false,
      currentPath,
    });
  }, [catalogPin, pendingHash, allFiles, files, loaded, scopeCertified]);

  /* The one queue every counter shows: badge, popover and the tab title all
     read the same list, stalled tail included (D10). The clock advances at the
     nearest expiry of any kind — a stalled entry crossing its 2h TTL, an
     orchestrator's bridge ask crossing its own (#1168): useFiles keeps the
     array identity while the /api/files body is unchanged, and a cached
     projection does not move when a report merely gets old, so without this
     tick an expired item would sit in the badge until an unrelated change. */
  const [clock, setClock] = useState(() => Date.now() / 1000);
  /* A lane closed from the board is gone from its queue from the tap until its
     close is answered (#1671), so the badge stops counting it on the same tap
     that took the row away. */
  const closingPipelines = useClosingPipelines();
  const updateFeed = useSelfUpdateFeed(true, false);
  /* A «Keep waiting» on its way has already left every list and count. */
  const drainLeaving = useDrainDecisionsLeaving();
  const servedDecision = updateFeed.snapshot?.auto?.decision;
  const updateDecision = servedDecision && !drainLeaving.has(servedDecision.id) ? servedDecision : undefined;
  /* The update surface names the work it waits on by project name and
     conversation title; the server sends keys and ids. */
  const updateBlockers = updateFeed.snapshot?.auto?.blockers;
  /* The update confirmation reads the work from the dialog's own feed and
     asks for its names here: card titles by task and by conversation. */
  const wantedNames = useWantedBlockerNames();
  useEffect(() => {
    const wanted = new Set([...(updateBlockers?.turnList ?? []).map((turn) => turn.conversationId),
      ...(updateDecision?.blockers?.turnList ?? []).map((turn) => turn.conversationId), ...wantedNames.conversations]);
    const conversations: Record<string, string> = {};
    if (wanted.size) for (const file of allFiles) {
      if (file.conversationId && wanted.has(file.conversationId) && file.title) conversations[file.conversationId] = cleanTitle(file.title, 90);
    }
    const wantedTasks = new Set(wantedNames.tasks);
    const wantedCards = new Set(wantedNames.conversations);
    const taskTitles: Record<string, string> = {};
    const cards: Record<string, string> = {};
    if (wantedTasks.size || wantedCards.size) for (const task of tasks) {
      const title = textField(task.text, "title");
      if (!title) continue;
      if (wantedTasks.has(task.id)) taskTitles[task.id] = title;
      for (const assignment of task.assignments) {
        if (assignment.conversationId && wantedCards.has(assignment.conversationId)) cards[assignment.conversationId] ??= title;
      }
    }
    publishBlockerNames({ projects: projectDisplayNames, conversations, tasks: taskTitles, cards });
  }, [updateBlockers, updateDecision, wantedNames, allFiles, tasks, projectDisplayNames]);
  /* Everything the board's cards mark as waiting on the operator: the N key
     and the «show only who waits» filter walk it. */
  const readBoardWaits = useMemo(() => prepareNeedsYouQueue(tasks, pipelines), [tasks, pipelines]);
  const boardWaits = useMemo(
    () => readBoardWaits(files, clock, closingPipelines, updateDecision, seatDecisions, secretRequestNotices),
    [readBoardWaits, files, clock, closingPipelines, updateDecision, seatDecisions, secretRequestNotices],
  );
  /* «Needs you» (operator, 2026-12-04): only the forms that wait for the
     operator's answer (`needsYouHolds`). A stopped lane or agent wakes its
     project's seat instead. The header, the column, the tab title, the rail's
     ⏸, the phone's badge and its sheet all read this one list. */
  const needsYou = useMemo(() => boardWaits.filter(needsYouHolds), [boardWaits]);
  /* «Готово» (docs/design/done-section.md) no longer counts anywhere: the feed
     still projects for the cards, the report log and the deploy and limit
     fault sounds. */
  const doneItems = useDoneItems();
  const doneLoaded = useDoneItemsLoaded();
  const waitingCount = needsYou.length;
  /* The sound map (docs/design/sound-redesign.md): what needs the operator,
     what landed and what was released, from the same queue and feed the badge
     reads, so a sound and the badge cannot disagree. A stand-in served for a
     scope still loading (#1432) is not planned on: it is the last certified
     payload under a new label, and planning on it would let the pinned
     answer's hydrated rows sound instead of seeding. */
  useWorkCues(needsYou, pipelines, doneItems, requestScope, loaded && scopeCertified, doneLoaded);
  /* Agents working off screen, and the answer to this tab's own message. */
  useFleetCues();
  /* One count for every surface (navigation-rewrite/README.md, «One count»):
     the sidebar's rows and dots, the Overview, the phone's sheet and the
     Legatus screen read the forms and the working agents of this reading. */
  const fleet = useMemo(() => readFleet(files, clock, boardWaits, pipelines, closingPipelines), [files, clock, boardWaits, pipelines, closingPipelines]);
  const needsYouByProject = fleet.formsByProject;
  /* The sidebar's system group (docs/design/legatus/build-plan.md, slice 4):
     Legatus, with the forms waiting across projects, and New agent. The phone's
     sheet also draws its tick's dot. One read of the seats serves the row and
     the Legatus screen. */
  const legatus = useLegatusScreen(true, undefined, legatusOpen ? LEGATUS_POLL_MS : LEGATUS_IDLE_POLL_MS);
  const legatusProject = legatus.read?.seat ? legatus.read.project : null;
  const legatusTick = useSeatTickSettings(legatusProject ?? "", isMobile && legatusProject !== null, "summary");
  const legatusTone = legatusProject ? seatTickReading({ answer: legatusTick.answer, failed: legatusTick.failed }, clock * 1000, t).tone : null;
  /* New agent opens its own window over whatever is on screen; on the phone it
     is a screen of the stack, which can wait under another one. */
  const [newAgentAsked, setNewAgentAsked] = useState(0);
  const [newAgentWindow, setNewAgentWindow] = useState(false);
  const newAgentStacked = useSyncExternalStore(mobileNav.subscribe, () => mobileNav.getState().stack.some(({ kind }) => kind === "new-agent"), () => false);
  const newAgentScreen = isMobile && phoneTopKey === "new-agent";
  const newAgentOpen = isMobile ? newAgentStacked : newAgentWindow;
  const closeNewAgent = useCallback(() => {
    if (phoneRef.current.mobile) mobileNav.back();
    else setNewAgentWindow(false);
  }, [mobileNav]);
  const newAgent = useCallback(() => {
    setNewAgentAsked((count) => count + 1);
    if (!phoneRef.current.mobile) setNewAgentWindow(true);
    else if (topScreen(mobileNav.getState()).kind !== "new-agent") mobileNav.push({ kind: "new-agent" });
  }, [mobileNav]);
  const legatusShown = legatusOpen && project === OVERVIEW;
  /* Legatus's own recovery alarm, on every project board (desktop and phone):
     its silence must be seen from wherever the operator works, not only from
     its screen. Replace takes the operator to Legatus's seat with its draft
     open. The read is the owner's alone, as is the seat. A seat that responds
     raises none here. */
  const legatusAlarm = legatus.read?.owner ? parseSeatRecoveryAlarmView(legatus.read.recoveryAlarm) : undefined;
  const legatusKey = legatus.read?.project ?? null;
  const legatusAlarmSeat = legatusAlarm && seatRecoveryLost(legatusAlarm) && legatusKey && legatusAlarm.conversationId === legatus.read?.seat?.conversationId ? legatusAlarm : null;
  const legatusAlarmIdentity = legatusAlarmSeat ? JSON.stringify(legatusAlarmSeat) : null;
  const boardLegatusAlarm = useMemo(() => {
    if (!legatusAlarmIdentity || !legatusKey) return null;
    const alarm = JSON.parse(legatusAlarmIdentity) as SeatRecoveryAlarmView;
    return (
      <SeatRecoveryAlarm
        alarm={alarm}
        touch={isMobile}
        onReplace={() => { requestSeatReplace(legatusKey, alarm.conversationId); openLegatus(); }}
      />
    );
  }, [legatusAlarmIdentity, legatusKey, isMobile, openLegatus]);
  const railSystem = useMemo<RailSystemRows>(() => ({
    legatusSelected: legatusShown,
    needs: waitingCount,
    tickTone: legatusTone,
    onOpenLegatus: openLegatus,
    onNewAgent: newAgent,
  }), [legatusShown, waitingCount, legatusTone, openLegatus, newAgent]);
  useEffect(() => {
    const expiries = attentionExpiries(files).filter((at) => at > clock);
    if (!expiries.length) return;
    const delay = Math.max(0, (Math.min(...expiries) - Date.now() / 1000) * 1000) + 500;
    const timer = window.setTimeout(() => setClock(Date.now() / 1000), delay);
    return () => window.clearTimeout(timer);
  }, [files, clock]);
  const mainRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    document.title = waitingCount ? `(${waitingCount}) ${PRODUCT_NAME}` : PRODUCT_NAME;
  }, [waitingCount]);

  /* «Show only needs me» filter: React-only state that turns itself off once
     nothing on the board waits (below, beside the queue it keeps lit) — a
     filter surviving reload would silently gray the whole board (D6). It is
     per tab, so per device, and it survives every re-render and poll. */
  const [needsOnly, setNeedsOnly] = useState(false);

  /* The operator went somewhere on the board: nothing still being looked up
     for them may take them elsewhere afterwards. That is the conversation link
     waiting for its transcript, and either task link waiting for its record,
     the one a conversation carried and the one the address named (`#task`):
     each would otherwise open its task, in its own project, whenever the
     answer came. A link that has landed is already cleared by then, so the
     board's own arrival at its task retires nothing. */
  const cancelPendingIntent = useCallback(() => {
    setPendingHash(null);
    setPendingTaskLink(null);
    setConversationTaskLink(null);
  }, []);
  const requestFocus = useCallback((path: string) => {
    /* A user-driven focus (N/Shift-N cycle, attention jump) supersedes any
       unresolved deep-link intent; a stale pin must never re-steal focus when
       its target shows up in a later poll. */
    setPendingHash(null);
    setPendingTaskLink(null);
    setConversationTaskLink(null);
    /* On the phone a focus opens the conversation's screen over the place the
       operator is (#2105), so Back returns there: an attention jump, an
       accepted handoff and an in-app link each push one entry. */
    /* Every route through here is a deliberate focus (attention jump, crown
       favorite, N-cycle, an accepted handoff's `openPath`): record it. A path
       with no scanned entry still navigates, it just leaves no history. */
    const file = filesRef.current.find((entry) => entry.path === path);
    if (file) recordFocusNavigation(file, projectKey(file));
    focusNonceRef.current += 1;
    setFocusRequest({ path, nonce: focusNonceRef.current, catalog: false });
  }, []);

  /* A focus request outlives the screen it was for; the next dashboard to
     mount over the Overview must not replay it. */
  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the screen that asked is gone */
    if (project === OVERVIEW && !liftedProject) setFocusRequest(null);
  }, [project, liftedProject]);

  /* In-app conversation links (#1432 addendum): «Open conversation» chips on
     MCP call cards, «Open it on the board» in the orchestrator panel, the
     lineage chip on a card, a report row — every one is an `#c=` / `#f=`
     anchor. Left to the browser, the click became a hash navigation and the
     resolver's pinned round trip, which blanked and rebuilt the board. A
     target the tab already knows is opened here instead, in the same tick as
     the click, through the SAME hand-off an accepted `request_attention`
     handoff and an attention jump use: switch the project only when the
     target lives elsewhere, then `requestFocus` — the card materializes on
     the board it is already showing, the camera glides, the ring lands, and
     the typed history entry is PUSHED (the URL still carries the link for
     reload and share). No hash navigation, no pinned refetch, no remount of
     the dashboard or the orchestrator panel. A target the current payload
     cannot name — beyond the capped feed, or not scanned yet — falls through
     to the browser, and the cold resolver path handles it exactly as before. */
  const openLinkedFile = useCallback((file: FileEntry) => {
    /* Over the phone's Overview a link opens its conversation over it (#2098). */
    if (overviewPhoneRef.current) {
      openOverOverview(file);
      return;
    }
    const key = projectKey(file);
    if (key !== project) applyProject(key);
    requestFocus(file.path);
  }, [project, applyProject, requestFocus, openOverOverview]);
  const linkResolveRef = useRef({ allFiles, conversationAliases, launchRoutes });
  useEffect(() => {
    linkResolveRef.current = { allFiles, conversationAliases, launchRoutes };
  }, [allFiles, conversationAliases, launchRoutes]);
  /* On the phone every in-app conversation link opens through the store
     (#2105), whether or not the tab knows its target yet: a known one opens in
     place, and one beyond the payload goes to the resolver as a pinned intent,
     the way a search result does — never through a hash of its own, which
     would be a history entry the store did not write (a sheet closed by the
     same tap would stay under it). */
  const openConversationIntent = useCallback((intent: ConversationIntent) => {
    const known = linkResolveRef.current;
    const hit = resolveConversationTarget(known.allFiles, intent, known.conversationAliases, known.launchRoutes);
    if (hit) {
      if (intent.fromNotice && !overviewPhoneRef.current) {
        openFile(hit);
        /* Replace the closing sheet in the same tap, before Back can
           replay the conversation under it. */
        if (phoneRef.current.mobile) mobileNav.push({ kind: "chat", id: hit.path });
      } else openLinkedFile(hit);
      return;
    }
    setPendingTaskLink(null);
    setConversationTaskLink(null);
    setStaleFocusNotice(false);
    dispatchCatalogPin({ kind: "release" });
    setFocusRequest(null);
    setPendingHash(intent);
  }, [openFile, openLinkedFile, mobileNav]);
  const openNoticeConversation = useCallback((target: Extract<CaptionTarget, { kind: "conversation" }>) => {
    openConversationIntent({ filePath: target.path ?? null, conversationId: target.conversationId ?? null, project: null, fromNotice: true });
  }, [openConversationIntent]);
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target as Element | null;
      const anchor = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
      if (!anchor) return;
      const href = anchor.getAttribute("href") ?? "";
      if (!/^#(?:c|f)=./.test(href)) return;
      const windowTarget = anchor.getAttribute("target");
      if (windowTarget && windowTarget !== "_self") return;
      const intent = parseConversationHash(href);
      if (phoneRef.current.mobile && (intent.conversationId || intent.filePath)) {
        event.preventDefault();
        openConversationIntent(intent);
        return;
      }
      const known = linkResolveRef.current;
      const hit = resolveConversationTarget(known.allFiles, intent, known.conversationAliases, known.launchRoutes);
      if (!hit) return;
      event.preventDefault();
      openLinkedFile(hit);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [openLinkedFile, openConversationIntent]);
  /* A component that navigates by the app's own fragment (a menu row, a
     banner, a project's archive) asks through `navigateToFragment`; on the
     phone that is served here, so the store writes the one entry (#2105). */
  useEffect(() => {
    if (!isMobile) return;
    return setFragmentNavigator((hash) => {
      const intent = parseConversationHash(hash);
      if (intent.conversationId || intent.filePath) {
        openConversationIntent(intent);
        return true;
      }
      if (intent.project) {
        selectProject(intent.project);
        return true;
      }
      return false;
    });
  }, [isMobile, openConversationIntent, selectProject]);
  /* A notification the operator tapped (#2105): the service worker hands its
     link to the tab (`public/question-push-sw.js`), which opens it as any
     in-app link — one entry over the place the operator was — and says so;
     a tab that does not answer is navigated by the worker instead. */
  useEffect(() => {
    const worker = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    if (!worker) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (data?.type !== NOTIFICATION_OPEN_MESSAGE || typeof data.url !== "string") return;
      let url: URL;
      try {
        url = new URL(data.url, location.href);
      } catch {
        return;
      }
      if (url.origin !== location.origin || url.pathname !== location.pathname || !url.hash) return;
      navigateToFragment(url.hash);
      event.ports[0]?.postMessage("taken");
    };
    worker.addEventListener("message", onMessage);
    /* A listener alone does not open the page's message queue. */
    worker.startMessages();
    return () => worker.removeEventListener("message", onMessage);
  }, []);

  /* Reveal a card without going to it. `requestFocus` above both materializes
     the node and arms the board's glide; a focus handoff wants only the first,
     because it frames its own destination at its own zoom through the board
     controller. Asking through `requestFocus` gave the handoff a competing
     camera move it then had to race. */
  const placeOnBoard = useCallback((path: string) => {
    setPlaceRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  /* The history-recording half of `requestFocus` without the glide half: an
     `intent: "open"` handoff and a camera-exact Return both frame their own
     destination through the board controller, so what they still owe is the
     card in the layout and the typed history entry — never a second, competing
     camera move (#873 review). */
  const openPathQuiet = useCallback((path: string) => {
    setPendingHash(null);
    const file = filesRef.current.find((entry) => entry.path === path);
    if (file) recordFocusNavigation(file, projectKey(file));
    setPlaceRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  /* #688: the shell half of a focus handoff. An accepted request opens the
     project it lives in and, when its intent is `open`, the conversation
     itself — the same hand-off an attention jump already uses, so a handoff and
     a tap can never land differently. The board half registers in SchemeBoard. */
  useEffect(() => focusHandoffBus.setShell({
    project: project === OVERVIEW ? null : project,
    openProject: selectProject,
    openPath: requestFocus,
    placePath: placeOnBoard,
    openPathQuiet,
    /* The overview is a project selection like any other here — it just is not
       a project. `selectProject` already speaks the sentinel; the bus should
       not have to. */
    openOverview: () => selectProject(OVERVIEW),
    /* One gesture, one entry: the quiet project half plus the recording focus
       half (`requestFocus` writes the typed entry, which stores the project). */
    openConversation: (targetProject, path) => {
      if (targetProject && targetProject !== project) applyProject(targetProject);
      if (path) requestFocus(path);
    },
    /* The typed entry a VERIFIED attention arrival owes (#866 production
       regression) — record only, no placement and no camera. Identity comes
       from the scanned entry when the poll has it; a path the polls have not
       produced yet still records by bounded path identity, so Back after a
       `show` handoff stays inside the document. The operator was moved, so a
       still-unresolved deep-link intent must not re-steal the camera later —
       the same rule `requestFocus` applies. */
    recordFocusArrival: (path, targetProject) => {
      setPendingHash(null);
      const file = filesRef.current.find((entry) => entry.path === path);
      if (file) recordFocusNavigation(file, projectKey(file));
      else recordFocusNavigation({ path }, targetProject);
    },
  }), [project, selectProject, requestFocus, placeOnBoard, openPathQuiet, applyProject]);

  /* The N-cycle position anchors to an id: an item answered elsewhere drops
     out without moving the pointer's neighbors (D12). */
  const cycleRef = useRef<string | null>(null);

  /* N never leaves the current project (D4): the same items and order the
     global list holds, conversations and lanes, taken off its memo. */
  /* What a board lights: a parked lane lights no card, since its stop is its
     seat's (operator, 2026-12-04), so N and F walk and narrow to the rest. */
  const boardLit = useMemo(() => boardWaits.filter((entry) => entry.kind !== "pipeline"), [boardWaits]);
  const projectEntries = useMemo(
    () => (project === OVERVIEW ? [] : boardLit.filter((entry) => attentionEntryProject(entry) === project)),
    [boardLit, project],
  );

  /* The phone's ⚠ counts the same list as the header's «Needs you», every
     project's waiting forms, and opens the Legatus column as a sheet
     (docs/design/legatus/build-plan.md, slice 4). */
  /* The filter is offered while anything on the board on screen waits on
     the operator; a parked lane lights no card, so it offers nothing. Scoped
     to the board, so it never offers to dim a board where nothing would stay
     lit. The desktop's Overview has a column for what waits and no filter.
     The boards read it from one attribute on <main> (globals.css), so
     flipping it re-renders none of them. */
  const needsOnlyAvailable = (project === OVERVIEW ? isMobile || legatusShown ? boardLit : [] : projectEntries).length > 0;
  /* eslint-disable-next-line react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!needsOnlyAvailable) setNeedsOnly(false);
  }, [needsOnlyAvailable]);
  /* An agent's request_attention on the phone (docs/design/needs-attention.md
     §6): the bar's notices button with a dot and a row in its own sheet, never
     a move and never «Needs you». Each row names where it points, in the words
     the board uses for it. */
  const phoneNotices = usePhoneNotices();
  const noticeRows = useMemo<MobileNoticeRow[]>(() => phoneNotices.notices.map((notice) => {
    const target = notice.target;
    const firstLine = (text: string | undefined) => cleanTitle((text ?? "").split(/\r?\n/, 1)[0] ?? "", 90);
    const title = target.kind === "conversation"
      ? cleanTitle(firstFileAtPath(allFiles, target.path)?.title ?? "", 90) || t("notices.target.conversation")
      : target.kind === "pipeline" || target.kind === "stage"
        ? firstLine(pipelines.find((pipeline) => pipeline.id === target.pipelineId)?.task) || t("notices.target.pipeline")
        : target.kind === "task"
          ? firstLine(tasks.find((task) => task.id === target.taskId)?.text) || t("notices.target.task")
          : t("notices.target.board");
    const by = notice.raisedBy?.kind === "manager" ? t("notices.byOrchestrator")
      : notice.raisedBy?.kind === "gateway" ? t("notices.byAssistant")
        : notice.raisedBy?.role ? roleNameById(t, notice.raisedBy.role) : t("notices.byAgent");
    return { notice, target: title, by };
  }), [phoneNotices.notices, allFiles, pipelines, tasks, t]);

  /* Where a desktop queue entry opens, switching the project first when it
     lives in another one: a conversation in its reader, and a lane on the
     card that holds it (#2129), which the board finds by the lane's own key
     as it does for a pipeline link. A lane has no conversation to type the
     history entry after, so a switch writes the project's own entry and Back
     returns to the board the operator left. */
  /* A waiting prototype review opens over its task. In another project the
     board is switched first and the review asked for once that project is the
     one on screen, so its dashboard is there to bring the task up. */
  const prototypeJump = useRef<PrototypeReviewNotice | null>(null);
  useEffect(() => {
    const waiting = prototypeJump.current;
    if (!waiting || waiting.project !== project) return;
    prototypeJump.current = null;
    openPrototypeReview({ ...waiting.target, from: "notice" });
  }, [project]);
  const openPrototypeEntry = useCallback((notice: PrototypeReviewNotice) => {
    if (notice.project === project) { openPrototypeReview({ ...notice.target, from: "notice" }); return; }
    prototypeJump.current = notice;
    selectProject(notice.project);
  }, [project, selectProject]);
  /* Lands on a lane's card, whichever project it is in. */
  const focusLane = useCallback(
    (pipelineId: string, laneProject: string) => {
      setPendingHash(null);
      if (laneProject !== project) selectProject(laneProject);
      focusNonceRef.current += 1;
      setFocusRequest({ path: laneFocusPath(pipelineId), nonce: focusNonceRef.current, catalog: false });
    },
    [project, selectProject],
  );
  const openAttentionEntry = useCallback(
    (entry: MobileAttentionEntry) => {
      if (entry.kind === "update") { openSelfUpdate(); return; }
      if (entry.kind === "prototype") { openPrototypeEntry(entry.notice); return; }
      if (entry.kind === "secret-request") { openOperatorDecisions({ project: entry.notice.project, reviewId: entry.id }); return; }
      if (entry.kind === "conversation") {
        if (entry.item.project !== project) applyProject(entry.item.project);
        requestFocus(entry.item.file.path);
        return;
      }
      focusLane(entry.row.pipeline.id, entry.row.pipeline.project);
    },
    [project, applyProject, requestFocus, openPrototypeEntry, focusLane],
  );

  /* A card, a stop or a found task of the Overview: its own project's board,
     with the work in view (docs/design/navigation-rewrite/README.md). */
  const openOverviewWork = useCallback((target: OverviewTarget) => {
    switch (target.kind) {
      case "forms": openNeedsYou(); return;
      case "lane": focusLane(target.id, target.project); return;
      case "conversation":
        applyProject(target.project);
        requestFocus(target.file.path);
        return;
      case "seat":
        selectProject(target.project);
        expandKanbanSeat(target.project);
        return;
      case "task":
        /* The dashboard brings the task into view once its data is there. */
        sessionStorage.setItem("llvTaskFocus", target.id);
        selectProject(target.project);
    }
  }, [openNeedsYou, focusLane, applyProject, requestFocus, selectProject]);

  useEffect(() => {
    /* N and F are desktop keys (D4/D6): a phone has no hardware keys, and the
       filter has its own funnel in the ⚠ sheet there. */
    if (isMobile) return;
    /* Same guard as useSchemeCamera: hotkeys stay quiet while a composer or
       any form control is focused. */
    const typing = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      if (!el || !el.tagName) return false;
      return ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName) || el.isContentEditable;
    };
    const onDown = (event: KeyboardEvent) => {
      /* A pressed control keeps the focus: from there `/` still goes to the Overview's field, and every other key is the control's. */
      const field = event.key === "/" && (event.target as HTMLElement | null)?.tagName === "BUTTON" ? overviewField() : null;
      if (typing(event.target) && !field) return;
      /* A window of the sidebar covers the page: its keys wait. */
      if (document.querySelector("[data-nav-window]")) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "n" || event.key === "N") {
        const next = advanceAttentionCycle(cycleRef, projectEntries, event.shiftKey ? -1 : 1);
        if (!next) return;
        event.preventDefault();
        openAttentionEntry(next);
      } else if (event.key === "f" || event.key === "F") {
        if (!needsOnlyAvailable) return;
        event.preventDefault();
        setNeedsOnly((value) => !value);
      } else if (event.key === "b" || event.key === "B") {
        /* B for the rail (issue #1819). Free on both sides: the Viewer binds
           only N, F and / at window level, the kanban board U and /, and the
           browser binds no bare letter. */
        event.preventDefault();
        toggleRail();
      } else if (event.key === "/") {
        /* No Ctrl/Cmd chord: this app has none, and the `typing()` guard above
           already keeps the key quiet inside the search field itself. */
        event.preventDefault();
        /* The Overview has a field of its own, which reads the messages too. */
        const own = overviewField();
        if (own) own.focus();
        else openSearch();
      }
    };
    window.addEventListener("keydown", onDown);
    return () => window.removeEventListener("keydown", onDown);
  }, [isMobile, projectEntries, needsOnlyAvailable, openAttentionEntry, openSearch, toggleRail]);

  /* A panel row's click is a deliberate act, so unlike the N hotkey it may
     switch the project; the focus hand-off glides the board to the node. A
     floating panel steps aside for what it opened; a docked one stays. */
  const jumpToItem = useCallback(
    (item: AttentionItem) => {
      /* One gesture, one history entry: the focus record below names the
         project, so the switch itself writes nothing. */
      if (item.project !== project) applyProject(item.project);
      cycleRef.current = item.id;
      requestFocus(item.file.path);
    },
    [project, applyProject, requestFocus],
  );

  /* A panel row that names a lane: the same deliberate act as a
     conversation's row, landing on the lane's card. */
  const jumpToEntry = useCallback(
    (entry: MobileAttentionEntry) => {
      if (entry.kind === "update") { openSelfUpdate(); return; }
      if (entry.kind === "conversation") {
        jumpToItem(entry.item);
        return;
      }
      cycleRef.current = entry.id;
      openAttentionEntry(entry);
    },
    [jumpToItem, openAttentionEntry],
  );



  useEffect(() => {
    /* Toast fires on hard-blocked signals only — a stalled id must never enter
       this seen-set, so the guard narrows before the shared derivation. */
    const ids = files
      .map((file) => ({
        file,
        id: file.pendingQuestion || file.rateLimit || file.waitingInput ? attentionId(file) : null,
      }))
      .filter((item): item is { file: FileEntry; id: string } => item.id !== null);
    if (seenQuestionsRef.current === null) {
      seenQuestionsRef.current = new Set(ids.map((item) => item.id));
      return;
    }
    const next = ids.find((item) => !seenQuestionsRef.current!.has(item.id));
    for (const item of ids) seenQuestionsRef.current.add(item.id);
    if (next) queueMicrotask(() => setToastPath(next.file.path));
  }, [files]);

  const toastFile = toastPath ? files.find((file) => file.path === toastPath) : null;

  /* A sound caption's click (docs/design/sound-captions.md §4): the entry it
     announced when it is still waiting, else the conversation or lane behind it. */
  const openCaptionTarget = useCallback(
    (first: CaptionTarget): void => openCaptionTargetIn(first, { needsYou, jumpToEntry, focusLane, selectProject, openConversation: openNoticeConversation }),
    [needsYou, jumpToEntry, focusLane, selectProject, openNoticeConversation],
  );
  /* A caption that names only a conversation takes that conversation's title. */
  const captionConversationTitle = useCallback(
    (conversationId: string): string | null => {
      const first = catalogPositions(allFiles).byConversation.get(conversationId)?.[0];
      const file = first === undefined ? undefined : allFiles[first];
      return file ? cleanTitle(file.title, 90) || null : null;
    },
    [allFiles],
  );

  /* On a project the island is the last item of the board's one header row.
     The Overview has none: its first column holds the questions. A press opens the Legatus screen with its column on «Needs you»
     (docs/design/legatus/build-plan.md, slice 4, variant 2). The
     island renders in the zero state too — muted and inert — so the corner
     always answers "what needs me?" (issue #963). In the row the funnel is
     the first row of the bar's one filter menu (`barNeedsFilter`), so the
     island there is the chip alone. */
  const attentionBadge = (inRow: boolean) => (
    <div className="pointer-events-auto relative">
      <AttentionIsland
        count={waitingCount}
        panelOpen={legatusShown}
        filterActive={needsOnly && needsOnlyAvailable}
        onTogglePanel={openNeedsYou}
        onToggleFilter={!inRow && needsOnlyAvailable ? () => setNeedsOnly((value) => !value) : undefined}
      />
    </div>
  );
  const needsOnlyActive = needsOnly && needsOnlyAvailable;
  const barNeedsFilter = useMemo<BarNeedsFilter>(
    () => ({ available: needsOnlyAvailable, active: needsOnlyActive, toggle: () => setNeedsOnly((value) => !value) }),
    [needsOnlyAvailable, needsOnlyActive],
  );

  /* The visible projects or Needs-you sheet reads the latest global catalog here.
     The dashboard receives the badge, banner and workspace label through its host. */
  const renderSheet = useCallback<SheetRenderer>((name, close) => {
    if (!isMobile) return null;
    /* A notice goes where it points, on the stack the operator is on: nothing
       moved them there, so ‹ comes straight back. */
    const openNotice = (notice: AttentionNotice) => {
      close();
      cancelPendingIntent();
      const target = notice.target;
      if (target.kind === "conversation") {
        openNoticeConversation(target);
      } else if (target.kind === "pipeline" || target.kind === "stage") {
        mobileNav.push({ kind: "pipeline", id: target.pipelineId });
      } else if (target.kind === "task") {
        mobileNav.push({ kind: "task", id: target.taskId });
      } else {
        const board = notice.project ?? ("project" in target ? target.project : null);
        if (board) selectProject(board);
      }
    };
    if (name === "projects") {
      return (
        <MobileProjectSheet
          files={files}
          projectCatalog={railCatalog}
          projectDisplayNames={projectDisplayNames}
          pipelines={pipelines}
          workflows={workflows}
          archivedProjects={archivedProjects}
          crownedProjects={crownedProjects}
          selected={project}
          now={clock}
          needsYouCounts={needsYouByProject}
          loaded={loaded}
          catalogFailures={catalogFailures}
          onSelect={selectProject}
          onCreateProject={createProject}
          onClose={close}
          workspace={workspaceState}
          actions={projectRowActions}
          onToggleCrown={toggleCrown}
          projectCwds={projectCwds}
          system={railSystem}
        />
      );
    }
    if (name === "attention") {
      /* The ⚠ opens the Legatus column as a sheet (docs/design/legatus/build-plan.md,
         slice 4): every project's forms in one list, and nothing else. */
      return (
        <LegatusNeedsSheet
          legatusProject={legatus.read?.project ?? null}
          count={waitingCount}
          projectDisplayNames={projectDisplayNames}
          onClose={close}
          filterActive={needsOnly}
          onToggleFilter={needsOnlyAvailable ? () => setNeedsOnly((value) => !value) : undefined}
        />
      );
    }
    if (name === "notices") {
      /* The agents' notices: their own sheet, never «Needs you». */
      return (
        <MobileNoticesSheet
          now={clock}
          onClose={close}
          notices={noticeRows}
          onOpenNotice={openNotice}
          onClearNotice={clearNotice}
          onNoticesSeen={markNoticesSeen}
        />
      );
    }
    return null;
  }, [isMobile, cancelPendingIntent, openNoticeConversation, mobileNav, files, railCatalog, projectDisplayNames, pipelines, workflows, archivedProjects, crownedProjects, project, clock, needsYouByProject, loaded, catalogFailures, selectProject, createProject, projectRowActions, toggleCrown, projectCwds, noticeRows, needsOnly, needsOnlyAvailable, workspaceState, clearNotice, markNoticesSeen, railSystem, legatus.read?.project, waitingCount]);

  // Skip mounting the saved board while a pasted phone link resolves.
  // A slow lookup gets the normal board and its opening/retrying notice.
  const openingLink = isMobile && initialLink && pendingHash === initialLink && pendingNoticeFor !== initialLink;

  const mobileArrival = useMemo(() => isMobile && toastFile ? (
    <AttentionToast file={toastFile} mobile onOpen={() => {
      if (project === OVERVIEW) openOverOverview(toastFile);
      else openFile(toastFile);
      setToastPath(null);
    }} onDismiss={() => setToastPath(null)} />
  ) : null, [isMobile, toastFile, project, openOverOverview, openFile]);
  const filterActive = needsOnly && needsOnlyAvailable;
  const mobileShell = useMemo<MobileShellHost | null>(() => isMobile ? {
    attentionCount: waitingCount, noticeDot: phoneNotices.unseen, noticeCount: phoneNotices.notices.length, filterActive, arrival: mobileArrival, workspaceEyebrow,
    renderSheet: renderViewerSheet,
  } : null, [isMobile, waitingCount, phoneNotices.unseen, phoneNotices.notices.length, filterActive, mobileArrival, workspaceEyebrow]);

  /* The shell's notices share one column, so neither draws over the other.
     The release notice comes first; the task-link notice sits under it in the
     same type, border and shape. On a desktop the column floats under the top
     bar, where the release notice always was, at most half the viewport wide.
     A phone has its column tabs right there, under a bar and a seat card of
     varying height, so there the column is part of the page: it stands above
     the top bar and pushes the screen down, and covers no control of it. */
  const shellNotices = reloadTo || linkMissing ? (
    <div
      data-shell-notices=""
      className={isMobile
        ? "flex shrink-0 flex-col items-center gap-2 border-b border-border bg-canvas px-3 py-2"
        : "pointer-events-none fixed inset-x-0 top-16 z-50 flex flex-col items-center gap-2 px-3"}
    >
      {reloadTo ? <div data-release-reload="" role="status" className={`pointer-events-auto flex flex-wrap items-center gap-2 rounded-[8px] border border-accent bg-card px-3 py-2 text-ui text-primary shadow-2 ${isMobile ? "w-full max-w-md justify-center" : "max-w-[50vw]"}`}>
        <span>{t("selfUpdate.reconnect.newVersion", { sha: reloadTo })}</span>
        <button type="button" className="rounded-[8px] bg-brand px-3 py-1.5 font-semibold text-on-brand pointer-coarse:min-h-11" onClick={() => window.location.reload()}>{t("selfUpdate.reconnect.reload")}</button>
      </div> : null}
      {linkMissing ? (
        <div data-task-link-notice="" className="pointer-events-auto flex w-full max-w-md flex-wrap items-center justify-center gap-2 rounded-[8px] border border-accent bg-card px-3 py-2 text-ui text-primary shadow-2">
          <TaskLinkRead
            key={conversationLinkId !== null && conversationTaskLink ? `link:${conversationTaskLink.seq}:${linkId}` : `place:${linkId}`}
            id={linkId!}
            onAbsent={conversationLinkFallback ? tryTrimmedTaskLink : null}
          />
          <button
            type="button"
            data-task-link-close=""
            className="shrink-0 rounded-[8px] border border-border bg-card px-3 py-1.5 font-semibold text-secondary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={() => {
              /* A conversation's link is dismissed where the operator stands. */
              if (conversationLinkId !== null) setConversationTaskLink(null);
              else if (isMobile) mobileNav.home();
              else setPendingTaskLink(null);
            }}
          >{t("common.close")}</button>
        </div>
      ) : null}
    </div>
  ) : null;

  const shell = (
    /* `data-saved-board`: the rows below are the browser's saved board (src/lib/client/phoneOpen.ts). */
    <div className="flex h-full" data-saved-board={restored ? "" : undefined}>
      {isMobile ? null : shellNotices}
      {isMobile || railHidden ? null : (
        <Sidebar
          files={files}
          projectCatalog={railCatalog}
          projectDisplayNames={projectDisplayNames}
          pipelines={pipelines}
          workflows={workflows}
          archivedProjects={archivedProjects}
          crownedProjects={crownedProjects}
          projectCwds={projectCwds}
          fleet={fleet}
          selected={project}
          now={clock}
          loaded={loaded}
          catalogFailures={catalogFailures}
          workspace={workspaceState}
          actions={projectRowActions}
          onSelect={selectProject}
          onToggleCrown={toggleCrown}
          onCreateProject={createProject}
          legatusSelected={legatusShown}
          onOpenLegatus={openLegatus}
          newAgentOpen={newAgentOpen}
          onNewAgent={newAgent}
          onHide={toggleRail}
        />
      )}
      {/* PUSHED INTO the layout, never over it (PRD #976 decision 1): the dock
          is a flex sibling between the sidebar and the board, so the board keeps
          the rest of the row instead of being covered. Desktop only — the phone
          reaches the same orchestrator through slice C (#979) — and never on
          the Overview, which is not a project and so has no seat. */}
      {!isMobile && orchestratorOpen && !kanbanFace && project !== OVERVIEW && !relayIdOfChatsProject(project) ? (
        <OrchestratorDock
          project={project}
          projectName={projectTitle(project, projectDisplayNames[project], cachedProjectName(project)) ?? (loaded ? t("dash.projectUnnamed") : "…")}
          projectCwd={projectCwds[project]}
          files={files}
          onClose={toggleOrchestrator}
        />
      ) : null}
      {/* On the phone a screen enters with a 24 px slide (`starting:translate-x-6`).
          A screen mounted fresh, such as a project's screen opened over the
          Overview (#2098), slides in with no ancestor clipping it, and Chrome's
          mobile layout widened the layout viewport to fit the slide: at 390 × 667
          `innerHeight` read 709 against a 667 px visual viewport, the
          conversation took the difference for an open keyboard, and 42 px of
          empty band stayed under its composer. Clipping the slide here keeps the
          page the phone's width. */}
      <main ref={mainRef} data-needs-only={needsOnly && needsOnlyAvailable ? "" : undefined} className={`flex min-w-0 flex-1 flex-col${isMobile ? " overflow-x-clip" : ""}`}>
        {isMobile ? shellNotices : null}
        {/* Desktop: the corner attention anchor — the badge pill sits where the
            toast appears, so a new toast visually docks into it (D7). On the
            phone the badge lives in the board header and the toast docks in flow
            below (see the mobile banner), so this fixed anchor is desktop-only. */}
        <SidebarRestoreContext value={!isMobile && railHidden ? toggleRail : null}>
        <BoardPaneProvider onPane={ignorePane}>
        <BarNeedsFilterProvider value={isMobile ? null : barNeedsFilter}>
        <BarIslandProvider island={isMobile ? null : (inRow) => {
          const toast = toastFile ? (
            <AttentionToast
              file={toastFile}
              mobile={false}
              onOpen={() => {
                openFile(toastFile);
                setToastPath(null);
              }}
              onDismiss={() => setToastPath(null)}
            />
          ) : null;
          /* In a project's bar the island is the row's last item, after ⋯,
             in the flow: nothing is drawn over the row, and Tab reaches it
             where it is drawn. The toast hangs 8 px under the 48 px row, at the
             window's right edge. The text size and
             leading are the page's, which the board's own font would
             otherwise replace there. */
          if (inRow) {
            return (
              <>
                <div className="pointer-events-none relative flex shrink-0 items-center text-[15px] leading-normal" data-bar-island-flow="">
                  {attentionBadge(true)}
                </div>
                {toast ? (
                  <div className="pointer-events-none fixed top-14 z-50 flex flex-col items-end text-[15px] leading-normal" style={{ right: 16 }}>
                    {toast}
                  </div>
                ) : null}
              </>
            );
          }
          /* A page with no bar slot. The Overview says who waits in its own
             column, so a toast stands alone there, under its 48 px bar; the
             Legatus screen and the relay's chats keep the island in the corner. */
          const overview = project === OVERVIEW && !legatusShown;
          if (overview && !toast) return null;
          return (
            <div
              className={`pointer-events-none fixed ${overview ? "top-14" : project === OVERVIEW ? "top-12 gap-2" : "top-2 gap-4"} z-50 flex flex-col items-end text-[15px] leading-normal`}
              style={{ right: 16 }}
            >
              {overview ? null : attentionBadge(false)}
              {toast}
            </div>
          );
        }}>
        {openingLink ? <FeedSkeleton /> : newAgentScreen ? null : relayIdOfChatsProject(project) && !liftedProject ? (
          <RelayChatsView relayId={relayIdOfChatsProject(project)!} payload={relayChats} mobileShell={mobileShell} />
        ) : project === OVERVIEW && !liftedProject && legatusOpen ? (
          <LegatusScreen
            screen={legatus}
            files={allFiles}
            projectDisplayNames={projectDisplayNames}
            needsByProject={needsYouByProject}
            waitingCount={waitingCount}
            now={clock * 1000}
            phone={isMobile}
            mobileShell={mobileShell}
            onOpenProject={(target) => { selectProject(target); expandKanbanSeat(target); }}
            onOpenConversation={openOverOverview}
          />
        ) : project === OVERVIEW && !liftedProject ? (
          <OverviewBoard
            files={files}
            projectCatalog={projectCatalog}
            projectDisplayNames={projectDisplayNames}
            pipelines={pipelines}
            workflows={workflows}
            archivedProjects={archivedProjects}
            /* Its inputs are the ones this component already polls, so the page
               adds no request and no loop. */
            tasks={tasks}
            flows={flows}
            loaded={loaded}
            cached={cached}
            placesKnown={loaded && scopeCertified && !pendingHash && !linkMissing}
            now={clock}
            fleet={fleet}
            waits={boardWaits}
            projectCwds={projectCwds}
            catalogFailures={catalogFailures}
            onSelectProject={selectProject}
            onOpenSearch={openSearch}
            onSearchMessages={searchMessages}
            onOpenWork={openOverviewWork}
            onOpenMessage={openSearchResult}
            mobileShell={mobileShell}
            onOpenConversation={openOverOverview}
            workspace={workspaceState}
            boardAlarm={boardLegatusAlarm}
          />
        ) : (
          <ProjectDashboard
            onFirstScreen={opening ? finishOpening : undefined}
            opening={opening}
            files={dashboardFiles}
            flows={flows}
            pipelines={pipelines}
            pipelinesError={pipelinesError}
            workflows={workflows}
            tasks={tasks}
            conversationAliases={conversationAliases}
            projectCatalog={projectCatalog}
            projectName={projectDisplayNames[dashboardProject]}
            projectCwd={projectCwds[dashboardProject]}
            project={dashboardProject}
            loaded={loaded}
            cached={cached}
            catalogFailures={catalogFailures}
            openNonce={openNonce}
            focusRequest={focusRequest?.catalog && catalogPin?.path !== focusRequest.path ? null : focusRequest}
            placeRequest={placeRequest}
            archived={archivedProjects.has(dashboardProject)}
            catalogKnown={catalogProjects.has(dashboardProject)}
            catalogConversationCount={catalogConversationCounts.get(dashboardProject) ?? 0}
            onArchive={archiveProject}
            onUnarchive={unarchiveProject}
            onOpenSearch={openSearch}
            mobileShell={mobileShell}
            boardAlarm={boardLegatusAlarm}
            orchestratorPanelOpen={orchestratorOpen}
            onToggleOrchestratorPanel={isMobile ? undefined : toggleOrchestrator}
            onKanbanFace={setKanbanFace}
            onUserNavigate={cancelPendingIntent}
            onOpenCatalogFile={openCatalogFile}
            onCloseFile={releaseCatalogFile}
            onOpenElsewhere={isMobile ? openPhoneScreenElsewhere : undefined}
            onOpenTaskLink={openConversationTaskLink}
          />
        )}
        </BarIslandProvider>
        </BarNeedsFilterProvider>
        </BoardPaneProvider>
        </SidebarRestoreContext>
        <NewAgentHost
          request={newAgentAsked}
          open={newAgentOpen}
          covered={isMobile && !newAgentScreen}
          phone={isMobile}
          mobileShell={mobileShell}
          onClose={closeNewAgent}
          files={files}
          now={clock}
          projectCatalog={railCatalog}
          projectDisplayNames={projectDisplayNames}
          pipelines={pipelines}
          workflows={workflows}
          projectCwds={projectCwds}
          fleet={fleet}
          archivedProjects={archivedProjects}
          crownedProjects={crownedProjects}
        />
        <StateWritesAlert storage={systemHealth.storage} />
        {/* A pasted link still looking for its conversation says so. It is a strip in
            the column's flow under the board, as the storage alert is, so the board
            gives it a line of its own and no text of the board is drawn under it.
            The not-found notice replaces it. */}
        {pendingHash && pendingNoticeFor === pendingHash && !staleFocusNotice && !unknownFragmentNotice ? (
          <div
            role="status"
            data-link-pending-notice={catalogFailures > 0 ? "retrying" : "opening"}
            className={`shrink-0 border-t px-3 py-1.5 text-center text-[12px] font-semibold ${catalogFailures > 0 ? "border-warning/45 bg-warning-soft text-warning" : "border-border bg-card text-primary"}`}
            style={{ paddingBottom: "max(0.375rem, env(safe-area-inset-bottom))" }}
          >
            {t(link.transcriptMissing && !wantsHashPin ? "orchPanel.transcriptNotFound"
              : catalogFailures > 0 ? "viewer.linkRetrying" : "viewer.linkOpening")}
          </div>
        ) : null}
      </main>
      {/* Runtime connection pill — mounts the tab-wide bus and shows live /
          reconnecting / degraded / offline. Renders nothing while slice-one is
          disabled, so on the landing page it is inert. Docked bottom-left, clear
          of the bottom-right CornerStatus and the top-right attention anchor. */}
      {isMobile ? null : <ConnectionPill />}
      <DeploymentStatusPill />
      {/* #688: polls the attention record for this device and renders the
          root agent's focus handoff when there is one to answer. Renders
          nothing at all the rest of the time. */}
      <AttentionHost mobile={isMobile} />
      <ReviewHistoryHost files={allFiles} />
      {/* A short toast for each event sound that plays, beside the needs-you
          chip. Fixed at the toast layer so an opened task does not cover it;
          nothing mounts on the phone. */}
      <SoundCaptions
        mobile={isMobile}
        right={16}
        hidden={false}
        suppressPath={toastFile ? toastFile.path : null}
        titleOf={captionConversationTitle}
        onOpen={openCaptionTarget}
      />
      {/* A task's prototype review, opened from its card or from the orchestrator's notice. */}
      <PrototypeReviewHost tasks={tasks} seatDecisions={seatDecisions} secretRequestNotices={secretRequestNotices} />
      {/* #1054: the global "find my messages" palette. Mounted here so one
          surface serves every board and both form factors; it renders nothing
          until the header button or `/` opens it, and a selected row leaves
          through the app's own `#f=` deep link so the conversation opens in the
          standard surface with its composer. */}
      {(isMobile ? phoneSheet === "search" : searchOpen) ? <GlobalSearch mobile={isMobile} asked={isMobile ? undefined : searchAsked} projectNames={projectDisplayNames} onClose={closeSearch} onOpen={openSearchResult} /> : null}
      {/* #875: the ONE document preview surface. Transcript artifact links
          publish to its bus from anywhere in the feed; it renders nothing until
          one opens, and its state is pure same-document React state — no hash,
          no history entry, no snapshot. */}
      <ArtifactPreviewHost mobile={isMobile} />
      {/* #1876: the setup guide. Opens by itself on a first run and from the
          menus' "Setup guide" and "Agent mapping" rows. */}
      <OnboardingHost projects={guideProjects} currentProject={project === OVERVIEW ? null : project} onCreateProject={createProject} />
      {/* #2166 §3.8: the interface walk, once when the first seat turns live and from the menu's "Interface walk", which names what it lacks instead of opening the guide. */}
      <OnboardingWalk project={project === OVERVIEW ? null : project} projectCwd={project === OVERVIEW ? undefined : projectCwds[project]} mobile={isMobile} projects={guideProjects} onSelectProject={selectProject} />
      {/* #2007: the Update surface, opened from the menus' "Update" row. */}
      <SelfUpdateHost />
      <LinkedSettingsHost />
      <TelemetrySettingsHost />
      {/* The one Settings window: the header menu's Settings, «Open Keys» and the install notice open it. */}
      <LateSettingsWindow project={project === OVERVIEW ? null : project} />
      {/* Role memory's rules window, opened from the board's ⋯ and from a stage report's rule line. */}
      <LearnedRulesWindowHost projectNames={projectDisplayNames} />
      <ExternalRelaySettingsHost />
      {/* #691: the ONE voice conversation panel, portalled into the card's dock
          slot or the floating PiP window. Mounted here rather than in the card
          because the card unmounts on board navigation while the call keeps
          running. With it, #691 §4: the manager→call report relay, on its own
          mount because its lifetime is the call's, never the floating window's.
          Neither is downloaded before a call starts. */}
      <LateCallHosts mobile={isMobile} />
      {/* #691 hoist: the owner of every conversation card's composer machinery.
          Cards publish a place; the composer's lifetimes (dictation, attachment
          object URLs, outbox) live here and survive the card unmounting mid-call. */}
      <VoiceComposerHost files={allFiles} />
      {/* #2519: the floating voice companion; on the phone its head
          (docs/design/phone-voice-head-build.md). Nothing is mounted until the
          operator turns it on in the settings. It talks about the project in view,
          on the phone the project of the screen on top, and stays mounted across
          screens and sheets; a tap on Talk is the only thing that starts a conversation. */}
      <VoiceCompanionHost project={dashboardProject === OVERVIEW ? null : dashboardProject} mobile={isMobile} />
      {/* A voice timer's toast shows on every screen. ProjectDashboard mounts its own host; these screens have none. */}
      {!liftedProject && (project === OVERVIEW || relayIdOfChatsProject(project)) ? <TaskToastHost floating /> : null}
      {/* Staging instances (#659) announce themselves on every device; prod
          renders nothing. Top-center, clear of both corner anchors. */}
      <StagingBadge />
      {/* A Back/Forward entry or pasted deep link whose conversation never
          resolves (issues #866, P1 #c= bounce): says so and STAYS — the notice
          survives until a navigation, a successful resolution, or its dismiss
          button, because a self-dismissing notice left the unchanged hash
          sitting silently on the default view. Below the staging badge's
          anchor so the two never overlap. */}
      {staleFocusNotice ? (
        <div className="pointer-events-none fixed left-1/2 top-10 z-40 -translate-x-1/2" role="status" data-stale-focus-notice>
          <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-warning/45 bg-warning-soft py-1.5 pl-3.5 pr-2 text-[12px] font-semibold text-warning shadow-1 backdrop-blur">
            {t(staleFocusNotice.refused ? "orchPanel.accessDenied" : "viewer.staleFocusEntry")}
            {staleFocusNotice.fromNotice ? (
              <button type="button" className="underline" data-stale-focus-retry onClick={() => openConversationIntent({ ...staleFocusNotice })}>
                {t("list.retry")}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setStaleFocusNotice(false)}
              aria-label={t("viewer.closeNotification")}
              className="rounded-full p-0.5 hover:bg-warning/15"
              data-stale-focus-dismiss
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        </div>
      ) : null}
      {/* A pasted URL whose fragment the app does not speak (issue #884):
          the silent version of this looked like an undeployed feature. Same
          anchor as the stale notice; the two intents cannot co-occur. */}
      {unknownFragmentNotice ? (
        <div className="pointer-events-none fixed left-1/2 top-10 z-40 -translate-x-1/2" role="status" data-unknown-fragment-notice>
          <div className="rounded-full border border-warning/45 bg-warning-soft px-3.5 py-1.5 text-[12px] font-semibold text-warning shadow-1 backdrop-blur">
            {t("viewer.unknownFragment")}
          </div>
        </div>
      ) : null}
    </div>
  );

  /* The app's ONE screen wake-lock owner (issue #712). It wraps the shell rather
     than living inside it so the mobile header's «Keep screen awake» row — which
     unmounts every time the «⋯» menu closes — reads a controller that outlives
     the menu. `shell` is built above, so a status change re-renders this provider
     and its context consumers only, never the board. */
  return (
    <KeepAwakeProvider>
      <WorkLinksProvider value={workLinks}>
        <ServerReachProvider value={reach}>
          <ConversationTaskContext.Provider value={conversationTasks}>
            <ViewerSheetContext.Provider value={isMobile ? renderSheet : null}>{shell}</ViewerSheetContext.Provider>
          </ConversationTaskContext.Provider>
        </ServerReachProvider>
      </WorkLinksProvider>
    </KeepAwakeProvider>
  );
}
