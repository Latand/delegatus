"use client";

import { GLOBAL_RUNTIME_GATES } from "@/hooks/runtimeSubscriptions";
import { Cloud, ScrollText } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { taskRelationsByPath } from "@/components/tasks/taskRelations";
import { accountIdFromPath } from "@/lib/accounts/badge";
import { useIntendedAccount } from "@/lib/accounts/intendedAccount";
import { useAccountName } from "@/hooks/useEngineAccounts";
import { useBoardState } from "@/hooks/useBoardState";
import { useKeyboardInset } from "@/hooks/useComposer";
import { useNowSeconds } from "@/hooks/useNowSeconds";
import { useRuntimeSelector, useRuntimeSessionForConversation } from "@/hooks/useRuntime";
import { selectionInOrder, viewBus } from "@/hooks/viewPresenceBus";
import { projectDisplayName } from "@/lib/displayNames";
import type { ReviewGroup as Flow } from "@/components/flows/reviewGroup";
import type { Pipeline } from "@/lib/pipelines/types";
import { useLocale } from "@/lib/i18n";
import { conversationFrameRole, seatTitleKey } from "@/lib/roleFrames";
import { seatKey as seatWordKey } from "@/lib/seatWords";
import type { BoardTask } from "@/lib/tasks/types";
import { firstLineTitle } from "@/lib/tasks/helpers";
import type { FileEntry } from "@/lib/types";

import { BranchPane } from "@/components/BranchPane";
import { useCloudRead } from "@/hooks/cloudReadStatus";
import { DraftAgentPane } from "@/components/DraftAgentPane";
import { dropLegacyWorkflowDrafts } from "@/components/workflows/workflowModel";
import { RoundDeck } from "@/components/flows/RoundDeck";
import { useServerReach } from "@/hooks/serverReach";
import { BoardRowsSkeleton } from "../skeletons";
import { MIN_TRANSCRIPT_SHARE } from "./chatBudget";
import { ChatEngineMark } from "./chatEngineMark";
import { paneState, type PaneState } from "@/components/paneState";
import type { BranchGroup } from "@/components/projectModel";
import { draftWorkingDirectory } from "@/components/projectModel";
import { cleanTitle, engineBadge, effortTitle, conversationModelLabel } from "@/components/utils";

import type { Talk } from "@/components/kanban/taskWork";
import { compactPipelineLayoutFlows, resolveStageNavFile } from "@/components/pipelines/pipelineModel";
import { conversationIdentity, isLaunchPlaceholder, formatConversationHash } from "@/lib/accounts/identity";
import { useFavorites } from "@/components/favorites/FavoritesContext";
import { useOrchestratorSeat } from "@/components/orchestrator/useOrchestratorSeat";
import { resolveSeatFile, seatLivenessOf } from "@/components/orchestrator/seatState";
import { useOrchestratorIncumbent } from "@/components/orchestrator/useOrchestratorIncumbent";
import { useSeatPanel } from "@/components/orchestrator/useSeatPanel";
import { useSeatSurface } from "@/components/orchestrator/useSeatSurface";
import { SessionTitle } from "@/components/session/SessionTitle";
import { focusHandoffBus } from "@/components/attention/focusHandoffBus";
import { deckKey } from "@/components/scheme/agentLinks";
import { buildFocusFrameIndex, stageAnchorAliases } from "@/components/scheme/focusFrames";
import { buildSchemeLayout } from "@/components/scheme/layout";
import { subagentsOf } from "@/components/scheme/subagentBadgeModel";
import type { SubagentTrayApi } from "@/components/scheme/subagentTray";

import { WakeupChip, wakeupChipKey } from "@/components/WakeupChip";

import { MobileBarTitle, MobileShell, ReachLine, useMobileShellChrome, type MobileShellHost, type SheetRenderer } from "./MobileShell";
import { ConversationRoleScope, RoleAvatar } from "../brand/RoleAvatar";
import { MobileBackgroundSheet, MobileFirstRequestSheet, MobilePinnedSheet } from "./MobileChromeSheets";
import { DecisionStripLine, useOpenDecisionCount } from "@/components/decisions/DecisionColumn";
import { openOperatorDecisions } from "@/components/decisions/decisionSurface";

import { MobileConversationMenu } from "./MobileConversationMenu";
import { MobileOrchestratorSheet } from "./MobileOrchestratorSheet";
import { TaskTalksSheet, TaskTalksStrip, type TaskTalksBoard } from "./MobileTaskTalks";
import { MobileSwitchSheet, switchList, swipeTarget, type SwitchCandidate, type SwitchEntry } from "./MobileSwitchSheet";
import { CHAT_TONE_DOT, CHAT_TONE_TEXT, chatStateBits, stagePosition, type StagePosition } from "./mobileChatState";
import { topScreen, useMobileNav, useMobileNavStore } from "./mobileNav";

const focusKey = (project: string) => "llvFocus:" + project;
/** The pane this tab last pinned in `project`, or null (also on the server). */
function rememberedFocus(project: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return sessionStorage.getItem(focusKey(project));
  } catch {
    return null;
  }
}

/* Attention-first default: the conversation whose move it is beats a running
   one, freshness breaks ties inside a class. */
const STATE_SCORE: Record<PaneState, number> = { waiting: 5, stalled: 4, live: 3, returned: 2, done: 1 };

/* A swipe across the bar or the dock: mostly-horizontal and long enough to be
   deliberate. The prototype uses the same 56 px / 2:1 test. */
const SWIPE_MIN_X = 56;
/** Where a horizontal swipe switches conversations (README §3.3). Anywhere
    else — the feed above all — keeps its own scrolling. */
export const SWIPE_ZONE = "[data-mobile2-bar], [data-mobile2-dock]";
/** How long the title cell's end-of-list bump runs (§5). */
export const BUMP_MS = 200;
/** How long the bar names the other task a swipe landed in. */
export const TASK_CHANGE_MS = 3000;
const EMPTY_PATHS: ReadonlySet<string> = new Set();
const EMPTY_TASKS: readonly FileEntry[] = [];

/** True when a touch that landed on `target` belongs to the swipe zone. */
export function inSwipeZone(target: EventTarget | null): boolean {
  const element = target as Element | null;
  return Boolean(element && typeof element.closest === "function" && element.closest(SWIPE_ZONE));
}

interface Entry {
  key: string;
  file: FileEntry | null;
  isRoot: boolean;
  kind: "node" | "draft" | "deck";
}

interface Props {
  project: string;
  projectName?: string;
  groups: BranchGroup[];
  manual: FileEntry[];
  files: FileEntry[];
  flows: Flow[];
  /** Synthetic direct one-shot review groups (issue #325): joined with `flows`
      for the layout so their decks render, but excluded from every PATCH-backed
      flow control (renderableFlows and the pipeline focus row read real flows). */
  reviewGroups?: Flow[];
  pipelines: Pipeline[];
  /** Active project pipelines: they shape the layout's pipeline groups, and
      their count is the menu's pipeline row on a conversation that is no
      stage of any of them (the row then opens the pipelines list). */
  surfacePipelines?: Pipeline[];
  /** Board-mounted tasks. */
  tasks: BoardTask[];
  /** The project's FULL task list for the sheet and the count badge, so a
      status-stacked card stays reachable on the phone. Defaults to `tasks`. */
  sheetTasks?: BoardTask[];
  /** Ids of not-yet-spawned conversation drafts, focusable like nodes. */
  drafts: string[];
  /** Durable identities the user has crowned (issue #224). */
  favorites?: ReadonlySet<string>;
  /** Compact transcript paths opened as isolated history panes. */
  isolatedManualPaths?: ReadonlySet<string>;
  loaded: boolean;
  /** Path an opener wants on screen (same signal the scheme camera gets). */
  focus: string | null;
  onSelect: (file: FileEntry) => void;
  onClose: (path: string) => void;
  /** Restore durable board membership by path from a Close card receipt. */
  onReopen?: (path: string) => void;
  onDraftClose: (id: string) => void;
  onDraftSpawned: (id: string, file: FileEntry) => void;
  /** The operator opened this conversation full-pane, the same signal
      `SchemeBoard` reports from a desktop expand. On the phone the gesture is a
      switcher row, a map pick or the attention row — the deliberate act the
      board counts as having SEEN a finished lane's outcome (#1244). */
  onConversationOpened?: (path: string) => void;
  /* ── The shell (mobile v2 lane 3) ──────────────────────────────────────── */
  /** The Viewer's shell host: the attention badge, the arrival banner and the
      sheets it owns (the project switcher, the queue, search). Optional: when
      this screen is mounted inside the board's shell it inherits the host from
      it (`useMobileShellChrome`), so the board's call site plumbs it once. */
  shellHost?: MobileShellHost | null;
  /** The project board's own sheets — its `⋯` menu and the host sheet — for
      the sheet names this screen does not own. Inherited from the enclosing
      shell when the caller does not pass one. */
  renderBoardSheet?: SheetRenderer;
  /** The search palette (#1054): a bar target on the board, a `⋯` row here. */
  onOpenSearch?: () => void;
  /** Background tasks behind «Details & host», as the menu row's count. */
  hostTaskCount?: number;
  /** Drops a draft that continues a conversation, for the menu's «Hand off»
      row (§4.2). The board owns the draft, so the screen only asks for it. */
  onHandoff?: (file: FileEntry) => void;
  /** The task screen's opener, for the conversation's task strip (#2072 slice 5). */
  onOpenTask?: (task: BoardTask) => void;
  /** What the phone's board reads: the task's other conversations stand over this one. Absent, nothing does. */
  taskBoard?: TaskTalksBoard;
  /** In-flow alert the project board renders above the leaf. */
  alert?: React.ReactNode;
  /** Engine-native subagent tray surface (issue #142). The DOCKED tray is gone
      with the rest of this screen's chrome (§3.4 spends 0 px on it): folded
      children are reached from the subagent rail over the pane and from the
      feed. The prop stays in the contract because the board owns the tray for
      the desktop and hands the same object to every leaf. */
  trayApi?: SubagentTrayApi;
}

/**
 * The phone's CONVERSATION SCREEN (docs/design/mobile-v2/README.md §4.2, §8
 * row 3).
 *
 * What used to be here — a 56 px strip carrying the pinned seat, a scroller of
 * engine-labelled chips, the pipeline hop chips and a right cluster of map and
 * task buttons — is gone. It cost the transcript a permanent row, it named
 * conversations by their engine ("Claude · Claude · Claude"), and its trailing
 * icons collided with the chip scroller's fade at 390 px (§1.3).
 *
 * In its place the shell's ONE bar carries the conversation: the title on one
 * line, and a meta line under it whose state phrase never truncates (§3.2).
 * The title cell is the switcher; a swipe across the bar or the dock walks the
 * switcher's order minus Recent and bumps at either end; `⋯` holds every
 * former header control as a labelled row. The screen owns no chrome of its
 * own, so the transcript gets everything under the bar.
 *
 * With no conversation to show — an empty project, a board whose nodes have
 * not loaded — the same shell renders the board leaf, which lane 2 fills with
 * the board list.
 */
export function MobileFocusView({ project, projectName, groups, manual, files, flows, reviewGroups = [], pipelines, surfacePipelines = [], tasks, sheetTasks, drafts, favorites, isolatedManualPaths = EMPTY_PATHS, loaded, focus, onSelect, onClose, onReopen, onDraftClose, onDraftSpawned, onConversationOpened, shellHost = null, renderBoardSheet, onOpenSearch, hostTaskCount = 0, onHandoff, onOpenTask, taskBoard, alert }: Props) {
  const { t } = useLocale();
  /* The screen is mounted INSIDE the project board's shell (lane 2 pushes it
     when a conversation reaches the top of the stack), so the badge, the
     arrival banner and the board's own sheets are already one level up: this
     screen claims the chrome and reads them off the shell around it rather
     than having them threaded through the board's call site a second time.
     The explicit props still win, for a caller that mounts this screen alone. */
  const outerChrome = useMobileShellChrome();
  const host = shellHost ?? outerChrome?.host ?? null;
  const boardSheet = renderBoardSheet ?? outerChrome?.renderSheet;
  /* The project-scoped board store, read here for the ONE canonical selection
     (#771). Same store the desktop board and the dashboard bind — stores are
     refcounted per project, so this is the same instance, never a copy. */
  const board = useBoardState(project);
  /* The on-screen keyboard's overlap with this full-height root (#983). iOS
     Safari ignores interactive-widget=resizes-content, so with the keyboard up
     this 100dvh column kept its full height and the keyboard covered its
     bottom — the composer's picker/send controls included. Padding the overlap
     away keeps the whole column inside the visible area. */
  const kbInset = useKeyboardInset();
  const nav = useMobileNavStore();
  const navState = useMobileNav();
  /* Offline is screen-level (§4.2): every conversation shows the last state
     received and the bar's meta line says so. */
  const offline = useRuntimeSelector(state => state.enabled && state.connection === "offline", false, Object.is, true, GLOBAL_RUNTIME_GATES);
  const favoritesApi = useFavorites();
  /* The pinned pane, tagged with the project it belongs to. A project switch
     re-reads that project's remembered focus DURING the render that changes
     `project` (#1432): the old effect-based reset painted the previous
     project's pin (or the attention fallback) for one frame, mounted that
     pane's feed, then tore it down for the remembered one.
     The focus the parent NAMES outranks the remembered one at mount, for the
     same reason: on the phone this view is mounted by an open (mobile v2 lane
     2 pushes it as the conversation screen), so the remembered pin is the
     conversation the operator just left, and starting there painted and
     mounted that other conversation's feed for a frame. The parent's next
     focus also takes effect during render, before transcript adoption can
     retire the pinned launch path and expose the attention fallback. */
  const [focusState, setFocusState] = useState<{ project: string; key: string | null; requested: typeof focus }>(() => ({ project, key: focus ?? rememberedFocus(project), requested: focus }));
  if (focusState.project !== project || focusState.requested !== focus) {
    setFocusState({ project, key: focus ?? (focusState.project === project ? focusState.key : rememberedFocus(project)), requested: focus });
  }
  const focusPath = focusState.key;
  const setFocusPath = useCallback((key: string | null) => setFocusState((prev) => (prev.key === key ? prev : { ...prev, key })), []);
  /* Bumped by the menu's Rename row: the editor opens over the bar, where the
     title cell is (§4.2, #1348). The editor reports the effective title back,
     so the cell under it shows an optimistic rename at once instead of waiting
     for the next scan poll. */
  const [renameToken, setRenameToken] = useState(0);
  const [renamed, setRenamed] = useState<{ path: string; title: string } | null>(null);
  /* The `⋯` sheet has two faces while the board has no screen of its own: the
     conversation's menu, and the project's. Lane 2 gives the board its own
     screen with its own `⋯`, and the second face goes away with it. */
  const [menuFace, setMenuFace] = useState<"chat" | "board">("chat");
  /* Closing the sheet returns it to the conversation's own face; a row inside
     the project menu closes it through the store, so this watches the store
     rather than any one close handler. */
  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the sheet is gone; its face resets with it */
    if (!navState.sheet && menuFace !== "chat") setMenuFace("chat");
  }, [navState.sheet, menuFace]);
  const swipeRef = useRef<{ x: number; y: number } | null>(null);

  /* Direct review groups join the layout's flow list so their decks place
     beside the reviewed conversation exactly like managed loops (issue #325). */
  const deckFlows = useMemo(() => (reviewGroups.length ? [...flows, ...reviewGroups] : flows), [flows, reviewGroups]);
  const layoutFlows = useMemo(() => compactPipelineLayoutFlows(pipelines, deckFlows), [pipelines, deckFlows]);
  const layout = useMemo(
    () => buildSchemeLayout(groups, manual, files, layoutFlows, dropLegacyWorkflowDrafts(drafts), pipelines, surfacePipelines, favorites, isolatedManualPaths),
    [groups, manual, files, layoutFlows, drafts, pipelines, surfacePipelines, favorites, isolatedManualPaths],
  );
  /* Scheme order (depth-first, groups left to right) is the order the switcher
     lists inside each of its sections. */
  const entries = useMemo<Entry[]>(
    () => [
      ...layout.nodes.map((node) => ({ key: node.file.path, file: node.file, isRoot: node.isRoot, kind: "node" as const })),
      ...layout.decks.map((deck) => ({ key: deck.key, file: null, isRoot: false, kind: "deck" as const })),
      ...layout.drafts.map((draft) => ({ key: draft.key, file: null, isRoot: true, kind: "draft" as const })),
    ],
    [layout],
  );
  const byKey = useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries]);

  /* #688: the phone's half of a focus handoff. It resolves anchors through the
     same index the desktop board publishes, but arrives by pinning the pane
     rather than by moving a camera. */
  const focusIndex = useMemo(() => buildFocusFrameIndex(layout, project, { aliases: stageAnchorAliases(pipelines) }), [layout, project, pipelines]);
  useEffect(() => focusHandoffBus.setBoard({
    project,
    index: focusIndex,
    moveTo: ({ anchorKeys }) => {
      const landing = anchorKeys.find((key) => byKey.has(key));
      if (!landing) return false;
      setFocusPath(landing);
      return true;
    },
    restoreCamera: () => false,
  }), [project, focusIndex, byKey, setFocusPath]);

  /* The pinned key while it exists; otherwise the most attention-worthy node,
     so a closed pane falls through to the next thing that matters. */
  const resolvedKey = useMemo(() => {
    if (focusPath && byKey.has(focusPath)) return focusPath;
    let best: Entry | null = null;
    let bestScore = -1;
    for (const entry of entries) {
      if (!entry.file) continue;
      const score = STATE_SCORE[paneState(entry.file)] * 1e12 + entry.file.mtime;
      if (score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }
    return (best ?? entries[0])?.key ?? null;
  }, [focusPath, byKey, entries]);

  useEffect(() => {
    if (focusPath && byKey.has(focusPath)) {
      sessionStorage.setItem(focusKey(project), focusPath);
    } else if (!focusPath && resolvedKey) {
      sessionStorage.setItem(focusKey(project), resolvedKey);
    }
  }, [focusPath, byKey, resolvedKey, project]);

  const activeNode = useMemo(() => layout.nodes.find((node) => node.file.path === resolvedKey) ?? null, [layout, resolvedKey]);
  const activeDeck = useMemo(() => layout.decks.find((deck) => deck.key === resolvedKey) ?? null, [layout, resolvedKey]);
  const activeDraft = useMemo(() => layout.drafts.find((draft) => draft.key === resolvedKey) ?? null, [layout, resolvedKey]);
  const activeFile = activeNode?.file ?? null;
  /* The focused conversation's spawned children, for the `⋯` menu's rows. The
     desktop reads the same model for its badges; the state a row shows moves
     with this clock, so a child that goes quiet leaves «working» without a
     rescan (issue #669). */
  const nowSeconds = useNowSeconds();
  const subagents = useMemo(
    () => (activeFile ? subagentsOf(conversationIdentity(activeFile), files, undefined, nowSeconds) : []),
    [activeFile, files, nowSeconds],
  );
  /* Presence: the phone reports the pinned pane as the sole visible transcript
     (a deck/draft carries no transcript path, so focus is null there). */
  useEffect(() => {
    /* Presence names transcripts of this machine; a cloud conversation is none. */
    const shownPath = activeFile && !activeFile.cloudAttempt ? activeFile.path : null;
    const focusedPath = shownPath;
    const boardOrder = layout.nodes.map((node) => node.file.path);
    viewBus.reportSlice({
      mode: "mobile-focus",
      focusedPath,
      selectedPaths: selectionInOrder(boardOrder, board.selection, { includeUnordered: true }),
      visiblePaths: shownPath ? [shownPath] : [],
      camera: null,
    });
  }, [activeFile, layout, board.selection]);

  /* Where the focused conversation sits in its pipeline: the bar's `stage k/n`
     and the menu's first row (P2-9). A review-loop stage is represented on the
     board by its round deck, so the focused deck's flow matches too. */
  const stage = useMemo(
    () => stagePosition(pipelines, activeFile ? activeFile.path : null, activeDeck ? activeDeck.flow.id : null),
    [pipelines, activeFile, activeDeck],
  );
  /* Conversation-side relation strip (issue #292). */
  const relatedTasksByPath = useMemo(() => taskRelationsByPath(files, sheetTasks ?? tasks), [files, sheetTasks, tasks]);

  /* A task the conversation belongs to opens on the task screen, pushed
     above this one (#2072 slice 5). */
  const openPipelineTask = useCallback((task: BoardTask) => onOpenTask?.(task), [onOpenTask]);
  /* What the two strips under the old pane header carried, now rows of the
     `⋯` menu: the pinned message is a related board task (it needs a card to
     open), the background tasks are the shell processes this conversation owns. */
  const pinnedRelations = useMemo(
    () => (onOpenTask && activeFile ? relatedTasksByPath.get(activeFile.path) ?? [] : []),
    [onOpenTask, activeFile, relatedTasksByPath],
  );
  const backgroundTasks = activeNode?.tasks ?? EMPTY_TASKS;
  /* The task the conversation works for: its pipeline's task, else the task it
     is assigned to. A swipe walks every agent of the project, so one that lands
     on another task's agent says so in the bar for a moment, in the meta line's
     place (docs/design/agent-window.md, Phone). */
  const activeTask = useMemo(() => {
    const board = sheetTasks ?? tasks;
    const id = stage?.pipeline.taskIds?.[0];
    const task = (id ? board.find((entry) => entry.id === id) : undefined) ?? (activeFile ? relatedTasksByPath.get(activeFile.path)?.[0]?.task : undefined);
    if (task) return { id: task.id, title: firstLineTitle(task.text) };
    return stage?.pipeline.task ? { id: `pipeline:${stage.pipeline.id}`, title: firstLineTitle(stage.pipeline.task) } : null;
  }, [stage, sheetTasks, tasks, activeFile, relatedTasksByPath]);
  const swiped = useRef(false);
  const lastTask = useRef<string | null>(null);
  const [taskChange, setTaskChange] = useState<{ key: string; title: string } | null>(null);
  useEffect(() => {
    const was = lastTask.current;
    lastTask.current = activeTask?.id ?? null;
    if (!swiped.current) return;
    swiped.current = false;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the swipe landed on another task's agent */
    if (activeTask && resolvedKey && was !== activeTask.id) setTaskChange({ key: resolvedKey, title: activeTask.title });
  }, [activeTask, resolvedKey]);
  useEffect(() => {
    if (!taskChange) return;
    const timer = window.setTimeout(() => setTaskChange(null), TASK_CHANGE_MS);
    return () => window.clearTimeout(timer);
  }, [taskChange]);
  /* A launch still starting has no transcript yet, and a cloud attempt's is not on this machine. */
  const hasFirstRequest = Boolean(activeFile && !isLaunchPlaceholder(activeFile) && !activeFile.cloudAttempt);
  /* A sheet whose contents are gone — the last task finished, the pinned task
     was closed, the swipe moved to a conversation with neither — leaves with them. */
  const orphanSheet = (navState.sheet === "pinned" && pinnedRelations.length === 0) || (navState.sheet === "background" && backgroundTasks.length === 0)
    || (navState.sheet === "first-request" && !hasFirstRequest);
  useEffect(() => {
    if (orphanSheet) nav.closeSheet();
  }, [orphanSheet, nav]);

  /* Pin a pane the layout already holds, as the phone's OPEN gesture (#1244).
     A switcher row and a map/attention pick are the same deliberate act as
     clicking a card on the desktop board, so each one stamps the durable
     acknowledgement that releases a held finished outcome.

     What deliberately does NOT stamp: the bar/dock swipe and the attention
     fallback inside `resolvedKey`. Passing a card, or having it surface on
     its own, is not reading it. */
  const openEntry = useCallback(
    (key: string) => {
      setFocusPath(key);
      const file = byKey.get(key)?.file;
      if (file) onConversationOpened?.(file.path);
    },
    [byKey, onConversationOpened, setFocusPath],
  );

  /* ── The switcher, and the swipe that walks it ─────────────────────────── */
  const projectCwd = useMemo(() => draftWorkingDirectory(files, project), [files, project]);
  const seatRead = useOrchestratorSeat(project, projectCwd || undefined);
  const seatStatus = seatRead.status;
  // A missing activation path may already have recovered to a catalogued
  // generation. Keep seat actions attached to that durable conversation id.
  const seatConversationId = seatStatus?.seat?.conversationId ?? null;
  const seatPath = seatStatus?.seat?.path ?? null;
  /* The seat sheet over this conversation (§4.2, §4.5): the `⋯`'s first-group
     «Orchestrator seat» row is the phone's only route to the seat's status,
     mandate and rotation now that the pinned row went with the strip. */
  const [seatSheetOpen, setSeatSheetOpen] = useState(false);
  /* The status read is enabled below; its last answer is this project's. */
  const [seatReadWanted, setSeatReadWanted] = useState(false);
  const seatIncumbentRead = useOrchestratorIncumbent(project, seatReadWanted);
  const seatCurrentPath = seatIncumbentRead.incumbent?.conversationId === seatConversationId
    ? seatIncumbentRead.incumbent?.transcriptPath ?? null
    : null;
  /* A pane at the path a reading already names, or one holding the seat's id at
     its recorded path, names the seat by itself. Otherwise only the server's
     current path says which pane holds it (a replacement may be listed under its
     own native id), so the read is paid for here too, as it is while the sheet
     is open. */
  const boardNamesSeat = layout.nodes.some(({ file }) => seatCurrentPath !== null
    ? file.path === seatCurrentPath
    : seatStatus?.exists !== false && file.conversationId === seatConversationId && (seatPath === null || file.path === seatPath));
  const wantsSeatRead = seatConversationId !== null && (seatSheetOpen || !boardNamesSeat);
  if (seatReadWanted !== wantsSeatRead) setSeatReadWanted(wantsSeatRead);
  const seatKey = useMemo(() => {
    if (!seatConversationId) return null;
    const seated = resolveSeatFile({
      files: layout.nodes.map((node) => node.file),
      conversationId: seatConversationId,
      seatPath,
      currentPath: seatCurrentPath,
    });
    return seated?.path ?? seatCurrentPath ?? seatPath;
  }, [layout.nodes, seatConversationId, seatPath, seatCurrentPath]);
  /* Everything the retired chip strip could pin is a switcher row, so removing
     the strip costs no destination: the conversations, the review-round decks
     that stand in for a folded reviewer transcript (#325 — a deck names the
     work it reviews and takes its state from its newest round), and the
     not-yet-spawned drafts, which sit in their own section outside the swipe. */
  const switchEntries = useMemo(() => {
    const candidates: SwitchCandidate[] = layout.nodes.map((node) => ({ key: node.file.path, file: node.file }));
    for (const deck of layout.decks) {
      const newest = [...deck.rounds].reverse().find((round) => round.file);
      const reviewed = files.find((entry) => entry.path === deck.flow.implementerPath);
      candidates.push({
        key: deck.key,
        file: newest?.file ?? null,
        label: t("mobile2.chat.reviewOf", { title: cleanTitle(reviewed?.title ?? deck.flow.implementerPath, 60) }),
        meta: t("scheme.flow"),
        /* A deck whose rounds carry no transcript yet has no state to read;
           it still belongs with the work, never among the drafts. */
        section: newest?.file ? undefined : "recent",
      });
    }
    for (const draft of layout.drafts) {
      candidates.push({ key: draft.key, file: null, label: t("mobile2.chat.draft"), meta: t("mobile2.chat.draftMeta"), section: "drafts" });
    }
    return switchList(candidates, { seatKey });
  }, [layout.nodes, layout.decks, layout.drafts, files, seatKey, t]);

  /* A sibling switch REPLACES what is on screen (§3.3): ‹ still leaves the way
     the operator came in, so it never grows the history. The stack's top has to
     move with it — a chat entry naming the conversation the operator left would
     send the next back gesture to the wrong place — but only when a chat screen
     IS the top: this screen also renders while the board's own leaf is loading,
     and there the bottom of the stack is the board and stays that way. */
  const switchTo = useCallback((entry: SwitchEntry, stampSeen: boolean) => {
    if (stampSeen) openEntry(entry.key);
    else setFocusPath(entry.key);
    /* The stack names a conversation by the BOARD KEY, the same one the board's
       own open pushes (lane 2): the project route reads that id back as the
       conversation to show, so a sibling switch and an open have to name the
       screen identically or the replace would land on a screen nothing pins.
       `entry.id` is the durable identity the row and the screen are STAMPED
       with, which is a different question. */
    if (topScreen(navState).kind === "chat") nav.replace({ kind: "chat", id: entry.key });
  }, [openEntry, setFocusPath, nav, navState]);

  /* Which switcher row is on screen — a conversation, a review-round deck or a
     draft. EVERY leaf the switcher can reach is one of these, so the bar's
     title cell, the swipe and the screen's identity are driven from HERE and
     not from `activeFile`: a deck or a draft has no transcript, and reading
     the cell off the file made those two leaves dead ends that showed the
     project's name and could not be left by the gesture that reached them. */
  const activeEntry = useMemo(
    () => switchEntries.find((entry) => entry.key === resolvedKey) ?? null,
    [switchEntries, resolvedKey],
  );

  /* The seat tick's own sheet, reached from the row inside the seat sheet
     (#1681). It REPLACES the seat sheet rather than stacking over it, and its
     close puts the seat sheet back. */
  const [tickSheetOpen, setTickSheetOpen] = useState(false);
  const [reportsSheetOpen, setReportsSheetOpen] = useState(false);
  const [seatHandoff, setSeatHandoff] = useState(false);
  const holdsSeat = resolvedKey !== null && seatKey !== null && resolvedKey === seatKey;
  const seatPanel = useSeatPanel({ project, files, seat: seatRead, holdsSeat, open: seatSheetOpen, incumbentRead: seatIncumbentRead });
  const openDecisions = useOpenDecisionCount(project);
  /* Whether the seat's turn is idle with its host alive, read ONCE for every
     phone surface that names the seat: the bar, the switcher row and the ⋯
     menu head. The switcher opens over any conversation, so the seat's own
     file and surface are read here and not only through `useSeatPanel`, which
     answers while the seat itself is on screen. */
  const seatFile = useMemo(
    () => resolveSeatFile({ files, conversationId: seatConversationId, seatPath, currentPath: seatCurrentPath }),
    [files, seatConversationId, seatPath, seatCurrentPath],
  );
  const seatSurface = useSeatSurface(seatFile);
  const seatWaiting = seatPanel
    ? seatPanel.state.kind === "live" && seatPanel.state.liveness === "waiting"
    : seatConversationId !== null
      && seatLivenessOf({ file: seatFile, surface: seatSurface, incumbent: null, hostLive: false }) === "waiting";
  /* A rotation confirmed from here lands in the SUCCESSOR: the incumbent stays
     live under the draft for as long as the rotation takes, so the phone waits
     for the seat read to name a conversation other than this one — and for the
     files feed to actually carry it, since pinning a key the layout has not
     got yet would land nowhere. */
  useEffect(() => {
    if (!seatHandoff || !seatKey || seatKey === resolvedKey || !byKey.has(seatKey)) return;
    setSeatSheetOpen(false);
    setSeatHandoff(false);
    const file = byKey.get(seatKey)?.file;
    if (topScreen(navState).kind === "chat") nav.replace({ kind: "chat", id: seatKey });
    if (file) onSelect(file);
    setFocusPath(seatKey);
  }, [seatHandoff, seatKey, resolvedKey, byKey, setFocusPath, nav, navState, onSelect]);
  /* And it is armed for THAT rotation only. A rotation that failed, or a draft
     the operator abandoned, closes the sheet without a successor; leaving the
     wait armed would hand the phone's focus to whatever seat change happened
     next, on another surface, minutes later and unasked. */
  useEffect(() => {
    if (!seatSheetOpen && seatHandoff) setSeatHandoff(false);
  }, [seatSheetOpen, seatHandoff]);
  useEffect(() => {
    /* The tick sheet cannot outlive the seat sheet it was opened from. */
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the seat sheet closed under it */
    if (!seatSheetOpen && tickSheetOpen) setTickSheetOpen(false);
  }, [seatSheetOpen, tickSheetOpen]);
  useEffect(() => {
    /* Nor can the Reports sheet. */
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the seat sheet closed under it */
    if (!seatSheetOpen && reportsSheetOpen) setReportsSheetOpen(false);
  }, [seatSheetOpen, reportsSheetOpen]);

  const [bumpPulse, setBumpPulse] = useState<{ side: "left" | "right"; id: number } | null>(null);

  const swipe = useCallback((dx: number) => {
    const direction = dx < 0 ? 1 : -1;
    const target = swipeTarget(switchEntries, resolvedKey, direction as 1 | -1);
    if (!target) {
      const side = direction === 1 ? "right" : "left";
      nav.bump(side);
      /* The id restarts the displacement when the operator swipes the end
         twice: without it the state is unchanged and the cell sits still. */
      setBumpPulse((previous) => ({ side, id: (previous?.id ?? 0) + 1 }));
      return;
    }
    /* A step that lands ends whatever bump the last one at the edge started. */
    nav.clearBump();
    setBumpPulse(null);
    swiped.current = true;
    switchTo(target, false);
  }, [switchEntries, resolvedKey, nav, switchTo]);

  /* Two halves of one gesture, on two clocks. The MARKER on the title cell
     records that the last swipe found nothing to step to, and stays until one
     lands — the prototype's `bump-r` class behaves exactly so, and the
     capture reads the marker after the gesture has settled. The 12 px
     DISPLACEMENT is the part the eye gets: it springs back after BUMP_MS, so
     a cell that hit the end does not sit shifted for as long as the operator
     stays. */
  useEffect(() => {
    if (!bumpPulse) return;
    const timer = window.setTimeout(() => setBumpPulse(null), BUMP_MS);
    return () => window.clearTimeout(timer);
  }, [bumpPulse]);

  const onTouchStart = (event: React.TouchEvent<HTMLElement>) => {
    const touch = event.touches[0];
    swipeRef.current = touch && inSwipeZone(event.target) ? { x: touch.clientX, y: touch.clientY } : null;
  };
  const onTouchEnd = (event: React.TouchEvent<HTMLElement>) => {
    const start = swipeRef.current;
    swipeRef.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch || !activeEntry || navState.sheet) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < SWIPE_MIN_X || Math.abs(dx) < Math.abs(dy) * 2) return;
    swipe(dx);
  };

  /* ── The bar's title cell ──────────────────────────────────────────────── */
  const displayName = projectDisplayName(project, projectName);
  /* The role frame: the seat's conversation is the orchestrator (Legatus on
     Legatus's own seat), a stage attempt wears its stage's role, a review
     deck is a review. */
  const frameRole = activeFile
    ? conversationFrameRole({ seat: holdsSeat, stage: stage?.stage ?? null, file: activeFile })
    : activeDeck ? "reviewer" as const : null;
  /* On the phone the bar's role mark is Delegatus in the role's costume
     (docs/design/role-avatars.md §10). It stands where the frame's 32 px emblem
     ribbon stood, so the role is drawn once and the state line under the title
     keeps the width that shows the model. */
  const frameMark = frameRole ? <RoleAvatar role={frameRole} size={26} /> : null;
  const title = activeFile ? (
    <>
      {frameMark}
      <ChatBarTitle
        file={activeFile}
        offline={offline}
        seat={holdsSeat}
        decisionWaiting={holdsSeat && openDecisions > 0}
        seatWaiting={holdsSeat && seatWaiting}
        stage={stage}
        bump={bumpPulse?.side ?? null}
        renamed={renamed && renamed.path === activeFile.path ? renamed.title : null}
        taskChange={taskChange && taskChange.key === resolvedKey ? taskChange.title : null}
      />
    </>
  ) : activeEntry ? (
    /* A deck or a draft names itself exactly as its switcher row does, so the
       cell the operator taps to leave says the same thing as the row that
       brought them here. */
    <>
      {frameMark}
      <EntryBarTitle entry={activeEntry} offline={offline} bump={bumpPulse?.side ?? null} />
    </>
  ) : (
    <MobileBarTitle>{displayName}</MobileBarTitle>
  );

  /* ‹ appears only when there is a screen underneath to pop to — a pipeline
     (lane 7) or the board list (lane 2). While the conversation IS the phone's
     leaf, the bar carries no back target rather than a dead one (§3.2: left is
     back, or nothing). */
  const canLeave = navState.stack.length > 1;

  /* The task's other conversations, in its opened card's order. One takes this one's place on the stack, so ‹ still
     returns to the card. */
  const talksTask = taskBoard && activeFile && activeTask && (sheetTasks ?? tasks).some((task) => task.id === activeTask.id) ? activeTask.id : null;
  const openTalk = (talk: Talk) => {
    if (navState.sheet === "talks") nav.closeSheet();
    const file = talk.file ?? resolveStageNavFile({ conversationId: talk.conversation?.conversationId ?? null, agentPath: talk.conversation?.path ?? null }, files);
    const entry = file ? switchEntries.find((candidate) => candidate.key === file.path) : undefined;
    if (entry) switchTo(entry, true);
    else if (file) {
      onSelect(file);
      setFocusPath(file.path);
      if (topScreen(navState).kind === "chat") nav.replace({ kind: "chat", id: file.path });
    } else if (talk.conversation) window.location.hash = formatConversationHash({ conversationId: talk.conversation.conversationId ?? undefined, path: talk.conversation.path ?? "" });
  };

  const renderSheet: SheetRenderer = (name, close) => {
    if (name === "talks") {
      return talksTask ? <TaskTalksSheet board={taskBoard!} taskId={talksTask} current={conversationIdentity(activeFile!)} onOpen={openTalk} onClose={close} /> : null;
    }
    if (name === "switch") {
      return (
        <MobileSwitchSheet
          title={displayName}
          entries={switchEntries}
          currentKey={resolvedKey}
          seatWaiting={seatWaiting}
          decisionWaiting={openDecisions > 0}
          onPick={(entry) => { close(); switchTo(entry, true); }}
          onBoard={canLeave ? () => { close(); nav.back(); } : undefined}
          onProjects={canLeave || !host ? undefined : () => nav.openSheet("projects")}
          onClose={close}
        />
      );
    }
    if (name === "menu" && activeFile && menuFace === "chat") {
      return (
        <MobileConversationMenu
          file={activeFile}
          seatWaiting={holdsSeat && seatWaiting}
          decisionWaiting={holdsSeat && openDecisions > 0}
          hasPinned={pinnedRelations.length > 0}
          backgroundCount={backgroundTasks.length}
          onOpenPinned={() => nav.openSheet("pinned")}
          onOpenBackground={() => nav.openSheet("background")}
          onOpenFirstRequest={hasFirstRequest ? () => nav.openSheet("first-request") : undefined}
          attentionCount={host?.attentionCount ?? 0}
          onAttention={(host?.attentionCount ?? 0) > 0 ? () => nav.openSheet("attention") : undefined}
          onReports={holdsSeat ? () => nav.push({ kind: "reports" }) : undefined}
          stage={stage}
          crowned={Boolean(favoritesApi?.has(conversationIdentity(activeFile)))}
          hostTaskCount={hostTaskCount}
          pipelineCount={surfacePipelines.length}
          onOpenSeat={seatPanel ? () => setSeatSheetOpen(true) : undefined}
          /* P2-9 (§4.2): a stage conversation opens ITS pipeline's screen, and
             ‹ from there returns here; a conversation that is no stage opens
             the pipelines list. Both are screens on the stack the board owns
             (lane 7), so the dock sheet this row used to open is retired. */
          onOpenPipeline={stage
            ? () => nav.push({ kind: "pipeline", id: stage.pipeline.id })
            : surfacePipelines.length ? () => nav.push({ kind: "pipelines" }) : undefined}
          onRename={() => setRenameToken((token) => token + 1)}
          onToggleCrown={favoritesApi ? () => favoritesApi.toggle(conversationIdentity(activeFile)) : undefined}
          onHandoff={onHandoff ? () => onHandoff(activeFile) : undefined}
          onOpenHost={() => nav.openSheet("host")}
          subagents={subagents}
          onOpenSubagent={(path) => {
            const target = files.find((item) => item.path === path);
            if (target) onSelect(target);
          }}
          onOpenSearch={onOpenSearch}
          onOpenProjectMenu={boardSheet ? () => setMenuFace("board") : undefined}
          projectName={displayName}
          onCloseCard={() => onClose(activeFile.path)}
          onReopen={onReopen ? () => onReopen(activeFile.path) : undefined}
          onClose={close}
        />
      );
    }
    if (name === "pinned" && pinnedRelations.length > 0) {
      return <MobilePinnedSheet relations={pinnedRelations} onOpenTask={openPipelineTask} onClose={close} />;
    }
    if (name === "first-request" && activeFile && hasFirstRequest) {
      return <MobileFirstRequestSheet key={activeFile.path} file={activeFile} onClose={close} />;
    }
    if (name === "background" && backgroundTasks.length > 0) {
      return <MobileBackgroundSheet tasks={backgroundTasks} onClose={close} />;
    }
    return boardSheet?.(name, close) ?? null;
  };

  const leaf = activeNode ? (
    /* One conversation, edge to edge under the bar: no pane header (the bar's
       title cell IS it), no strip, no docked tray — §3.4 spends 0 px here.
       The seat's own conversation keeps one line under the bar while
       decisions wait (variant 3 of docs/design/operator-decision-forms.md):
       it opens the sheet with «Рішення» and «Звіти». */
    <div key={activeNode.file.path} data-testid="mobile-focused-pane" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {holdsSeat ? <DecisionStripLine count={openDecisions} onOpen={() => openOperatorDecisions({ project })} touch project={project} /> : null}
      <ConversationRoleScope value={frameRole}>
        <BranchPane
          file={activeNode.file}
          tasks={activeNode.tasks}
          isRoot={activeNode.isRoot}
          showFavorite
          chromeInMenu
          {...(holdsSeat ? { composerPlaceholder: t(seatWordKey(project, "composer.placeholderOrchestrator"), { project: displayName }) } : {})}
          onClose={() => onClose(activeNode.file.path)}
          relatedTasks={relatedTasksByPath.get(activeNode.file.path)}
          onOpenTask={openPipelineTask}
        />
      </ConversationRoleScope>
      {/* No badge rail and no docked tray over the feed (README §3.4, §6):
          the desktop scheme's badges are laid out from a card rect the phone
          does not have, so mounted here they floated down the feed's left edge
          over the prose (#1439). The children are rows in the `⋯` menu instead
          — `subagents`, below — so the transcript keeps its full width. */}
    </div>
  ) : activeDeck ? (
    <div key={activeDeck.key} className="relative min-h-0 flex-1">
      <ConversationRoleScope value={frameRole}>
        <RoundDeck
          flow={activeDeck.flow}
          rounds={activeDeck.rounds}
          focusRound={null}
          groupLabel={files.find((entry) => entry.path === activeDeck.flow.implementerPath)?.title}
        />
      </ConversationRoleScope>
    </div>
  ) : activeDraft ? (
    <DraftAgentPane
      key={activeDraft.key}
      draftId={activeDraft.id}
      project={project}
      files={files}
      onClose={() => onDraftClose(activeDraft.id)}
      onSpawned={(file) => onDraftSpawned(activeDraft.id, file)}
    />
  ) : loaded ? (
    /* Nothing to show. The board is the phone's leaf for that (lane 2), and a
       provisioning pipeline is a row there with a screen behind it (lane 7);
       the dock that used to fill this branch went with lane 10. */
    <div className="flex flex-1 items-center justify-center text-center text-body text-muted">{t("mobile.noConvos")}</div>
  ) : (
    <BoardRowsSkeleton variant="list" />
  );

  return (
    /* The chat shell root. It carries three contracts at once:

       - the swipe (§3.3) rides HERE, not on the bar itself: the bar belongs to
         the shell, and a touch that starts anywhere else — the feed above all —
         must keep its own scrolling (`inSwipeZone`);
       - the keyboard inset (#983): padding the on-screen keyboard's overlap
         away keeps the whole column inside the visible area, so the browser
         never scrolls the window to reach the focused field;
       - the chat-first budget (#419) and the 100dvh/overflow bounds (#440,
         #353), stamped on the DOM they govern. */
    <div
      data-testid="mobile-chat-shell"
      data-chat-min-share={MIN_TRANSCRIPT_SHARE}
      {...(frameRole ? { "data-role-host": "phone", "data-role": frameRole } : {})}
      className="relative flex h-full max-h-[100dvh] min-h-0 min-w-0 max-w-[100dvw] flex-1 flex-col overflow-hidden overflow-x-clip"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      style={kbInset > 0 ? { paddingBottom: kbInset } : undefined}
    >
      <MobileShell
        screen={activeEntry ? "chat" : "board"}
        screenId={activeEntry?.id}
        title={title}
        titleLabel={activeEntry ? t("mobile2.chat.switcher") : t("mobile2.bar.switchProject")}
        titleOpens={activeEntry ? "switch" : host ? "projects" : undefined}
        back={canLeave}
        host={host}
        onOpenSearch={activeEntry ? undefined : onOpenSearch}
        barAction={activeEntry && holdsSeat ? (
          /* The seat's own conversation opens its report log (#2146). */
          <button
            type="button"
            data-mobile2-open="reports"
            aria-label={t("reportLog.show")}
            title={t("reportLog.show")}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] text-secondary active:bg-sunken active:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            onClick={() => nav.push({ kind: "reports" })}
          >
            <ScrollText className="h-5 w-5" aria-hidden />
          </button>
        ) : undefined}
        searchTestId="dash-search"
        renderSheet={renderSheet}
      >
        {alert}
        {talksTask ? <TaskTalksStrip board={taskBoard!} taskId={talksTask} current={conversationIdentity(activeFile!)} onOpen={openTalk} onOpenList={() => nav.openSheet("talks")} /> : null}
        {leaf}
      </MobileShell>
      {/* Rename edits the title cell in place (§4.2, #1348): the editor lays
          over the bar, edge to edge, so the field owns the whole width instead
          of sharing a row with fixed controls. Mounted only after the menu's
          Rename row asks for it; once it closes, its idle face is hidden and
          takes no taps, so the bar underneath answers again. */}
      {renameToken > 0 && activeFile ? (
        <div
          data-testid="mobile-rename-slot"
          className="fixed inset-x-0 top-0 z-[55] h-[52px] pointer-events-none [&>[data-session-title-editor]]:pointer-events-auto [&>span:not([data-session-title-editor])]:hidden"
        >
          <SessionTitle
            key={activeFile.path}
            file={activeFile}
            autoEditToken={renameToken}
            alwaysVisible
            onTitleChange={(next) => setRenamed({ path: activeFile.path, title: next })}
          />
        </div>
      ) : null}

      {/* The seat sheet (§4.5), over this conversation. It is the SAME sheet the
          board's seat card opens — one seat surface, never a second one — fed
          by `useSeatPanel`, which answers only for a live seat this
          conversation holds. */}
      {seatSheetOpen && seatPanel ? (
        <MobileOrchestratorSheet
          project={project}
          projectName={displayName}
          projectCwd={projectCwd || undefined}
          /* The rotate draft is the fullscreen surface and the seat's reading
             is the bottom sheet (§4.5); the flow's own `open` is what says
             which of the two this conversation is showing. */
          sheet={seatPanel.rotate.open ? "rotate" : tickSheetOpen ? "tick" : reportsSheetOpen ? "reports" : "seat"}
          now={nowSeconds}
          state={seatPanel.state}
          status={seatPanel.status}
          file={seatPanel.file}
          incumbent={seatPanel.incumbent}
          pendingMandate={seatPanel.pendingMandate}
          submitting={false}
          rotate={{ ...seatPanel.rotate, onConfirm: (input) => { setSeatHandoff(true); seatPanel.rotate.onConfirm(input); } }}
          tick={{ onOpen: () => setTickSheetOpen(true), onClose: () => setTickSheetOpen(false) }}
          reports={{ onOpen: () => setReportsSheetOpen(true), onClose: () => setReportsSheetOpen(false) }}
          /* Create and resume belong to the surface that exists without a seat
             conversation; over a LIVE seat the sheet's primary action is «Open
             conversation», so this confirm has no control that can call it. */
          onConfirm={() => undefined}
          onRecheck={seatPanel.onRecheck}
          /* Already in it: the sheet was opened FROM the seat's conversation. */
          onOpenConversation={() => setSeatSheetOpen(false)}
          onClose={() => setSeatSheetOpen(false)}
        />
      ) : null}

    </div>
  );
}

/**
 * The meta line under a bar title: the dot, the state phrase, the identity and
 * the stage. The row around it also holds the pending self-wake chip, which is
 * taller than a text line and keeps its place after the line.
 *
 * The line wraps, and its height is one text line, so a cell that has no room
 * left drops onto a second line that the line clips WHOLE; its edge never
 * slices a word (the 1.16.0 critique: «Opus 5.5 · h»). What gives way goes in
 * this order: the identity shrinks to its floor, then leaves with its
 * separator and mark, and only the state phrase is left, ending in an ellipsis
 * when it alone is wider than the line.
 */
const BAR_META_ROW = "flex min-w-0 items-center gap-1 overflow-hidden text-label font-medium leading-tight text-secondary";
const BAR_META_LINE = "flex h-[1lh] min-w-0 flex-wrap items-center gap-x-1 overflow-hidden";
/** The state phrase is the first cell to stay: it ends in an ellipsis, leading word first, rather than leave the line (the dot and gap are 0.625rem). */
const BAR_META_STATE = "min-w-0 max-w-[calc(100%-0.625rem)] truncate";

/**
 * The identity half of a bar meta line: the separator, the engine mark and the
 * model with its reasoning tier. One cell for both title cells — a
 * conversation's own and a review round's — because a round opened from the
 * board said only «working 6:44» while the sheet it opens changes exactly
 * these things (#1795).
 *
 * The group asks the line for its floor (separator, mark and six characters
 * of the model) and takes what is left up to its own width. The model ends in
 * an ellipsis inside that; a line without the floor wraps the whole group out of
 * sight, so a model is never a single letter or a sliver.
 *
 * Beside a cloud glyph the floor drops by the 1rem the glyph and its gap take
 * from the line, so the line wraps where a local agent's does and the model
 * alone pays for the glyph.
 */
function ChatIdentity({ file, working = false, besideGlyph = false }: { file: FileEntry; working?: boolean; besideGlyph?: boolean }) {
  const { t } = useLocale();
  const badge = engineBadge(file);
  const modelName = conversationModelLabel(file);
  const model = modelName
    ? file.effort ? t("mobile2.chat.identity", { model: modelName, effort: file.effort }) : modelName
    : badge.label;
  /* The cell ends in an ellipsis when the line has no room, so its title carries the full text, then the effort's own word. */
  const tier = effortTitle(file);
  return (
    <span data-mobile2-chat-identity className={`flex ${besideGlyph ? "min-w-[calc(14px_-_0.5rem_+_6.5ch)]" : "min-w-[calc(14px_+_0.5rem_+_6.5ch)]"} max-w-max grow basis-0 items-center gap-1`}>
      <span aria-hidden className="shrink-0 text-muted">·</span>
      <ChatEngineMark file={file} working={working} />
      <span data-mobile2-chat-model className="min-w-0 truncate" title={tier ? `${model} — ${tier}` : model}>{model}</span>
    </span>
  );
}

/**
 * The account the conversation runs on, at the end of the TITLE line.
 *
 * It was on the meta line under it, and at 390 px that line has no room left:
 * the state phrase with its timer and the model with its tier need 116 px of
 * the 197 px the line has, and what was left could not hold «@ spare» — the
 * cell rendered «@ s…» on every phone surface (#1795, second critique). The
 * title line is one long sentence that already truncates, so a few pixels there
 * cost a word of a title instead of the whole answer to «which account is
 * this». A long account id still yields, at the cap below, before the title is
 * left with nothing.
 *
 * Read off the live transcript path, as every other account surface reads it.
 * The legacy home is named too — «default» is the answer to that question, and
 * the runtime sheet answers it with the same word. A conversation still
 * starting has no transcript yet; its launch record names the account it was
 * launched on, as the board's account chip reads it.
 */
function ChatAccountTag({ file }: { file: FileEntry }) {
  const { t } = useLocale();
  const account = file.cloudAttempt ? file.cloudAttempt.accountId : file.spawn?.accountId ?? accountIdFromPath(file.path);
  /* #1846: a pick waiting for the next message is named here too, in the frame the sheet names it, so
     the conversation says where the next message goes with the sheet closed. */
  const runtime = useRuntimeSessionForConversation(file.conversationId, file.path);
  const { next } = useIntendedAccount(conversationIdentity(file), account ?? "default", runtime?.session.pendingReconfigure?.accountId);
  /* Named by label, as the sheet's rows and the board name the same account. */
  const nameOf = useAccountName(file.engine === "codex" ? "codex" : "claude");
  if (!account) return null;
  const moving = next !== account && !file.cloudAttempt;
  if (!moving) {
    return (
      <span data-mobile2-chat-account className="max-w-[45%] shrink-0 truncate text-label font-medium leading-tight text-muted" title={nameOf(account)}>
        <span data-mobile2-chat-account-runs>@ {nameOf(account)}</span>
      </span>
    );
  }
  /* While a pick waits, the account the next message goes to is the new information, so it is laid first and
     keeps the line; the running account sits before it only when both fit whole, and otherwise wraps onto a
     second line the tag clips, rather than showing a sliver. The sheet, one tap away, names both in full
     (#1846 critique). The tag stops short of the title's 6rem, so the title always keeps that minimum width,
     and a short title leaves no gap before the tag the way a min-width on the title would. */
  return (
    <span
      data-mobile2-chat-account
      data-mobile2-chat-account-next={next}
      className="flex h-[1lh] max-w-[min(64%,calc(100%-6rem-0.375rem))] shrink-0 flex-row-reverse flex-wrap justify-end gap-x-1 overflow-hidden text-label font-medium leading-tight text-muted"
      title={t("mobile2.composer.accountRunsOnNext", { account: nameOf(account), next: nameOf(next) })}
    >
      <span data-mobile2-chat-account-to className="min-w-0 max-w-full truncate text-accent">→ {nameOf(next)}</span>
      <span data-mobile2-chat-account-runs className="whitespace-nowrap">@ {nameOf(account)}</span>
    </span>
  );
}

/**
 * The bar's title cell for a conversation (§3.2, §4.2): the title on one line,
 * and under it the meta line — the dot, the state phrase, the engine mark, the
 * model and its reasoning tier, and `stage k/n` when this conversation is its
 * pipeline's current stage.
 *
 * The model and the reasoning give way first; the state phrase is the last
 * cell to yield, and when it must, its leading state word stays and an ellipsis
 * ends it. That is the whole point of the line: a conversation blocked on the
 * operator must not read as a running one because its own word ran out of room
 * (2026-08 audit findings 3 and 4).
 */
export function ChatBarTitle({ file, offline, stage, bump, renamed = null, taskChange = null, seat = false, decisionWaiting = false, seatWaiting = false }: { file: FileEntry; offline: boolean; stage: StagePosition | null; bump: "left" | "right" | null; renamed?: string | null; taskChange?: string | null;
  /** The project's orchestrator: its title is its role's name, whole, and its account is under ⋯ → Details. */
  seat?: boolean;
  /** A decision form of the seat's project is open: a finished turn reads «waiting». */
  decisionWaiting?: boolean;
  /** The seat is hosted and idle with no form open: its finished turn reads «waiting», quietly. */
  seatWaiting?: boolean }) {
  const { t } = useLocale();
  /* A cloud attempt's last step is known to its read; while that read is late nothing on the bar pulses. */
  const cloud = file.cloudAttempt ?? null;
  const read = useCloudRead(cloud ? file.path : null);
  const bits = chatStateBits(t, cloud && read?.lastStepAt ? { ...file, mtime: read.lastStepAt / 1000 } : file, { offline, decisionWaiting, seatWaiting });
  const working = bits.key === "working" && !read?.stale;
  /* While the server is being reconnected (#2071 D7) the quiet reconnecting
     line takes the meta line's place: the state it would show is the state
     from before the outage. */
  const reach = useServerReach();
  /* The one thing a cloud agent wears that a local one does not: the glyph,
     on the second line. It stands outside the run that wraps and truncates, so
     the text beside it can neither push it off nor cut it. */
  const cloudMark = cloud ? (
    <span role="img" aria-label={t("kanban.identity.inCloud")} title={t("kanban.identity.inCloud")} data-cloud-label="" className="inline-flex shrink-0 text-secondary">
      <Cloud className="h-3 w-3" aria-hidden />
    </span>
  ) : null;
  /* The line that takes the meta line's place, when one does. */
  const notice = reach.kind === "reconnecting" ? <ReachLine reach={reach} /> : taskChange ? (
    <span data-mobile2-chat-task-change="" className="min-w-0 truncate text-label font-medium leading-tight text-secondary">
      {t("mobile2.chat.otherTask", { title: taskChange })}
    </span>
  ) : null;
  return (
    <span
      data-mobile2-chat-title
      className={`flex min-w-0 flex-1 flex-col justify-center transition-transform duration-[200ms] ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
        bump === "right" ? "-translate-x-3" : bump === "left" ? "translate-x-3" : ""
      }`}
    >
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span data-mobile2-title-text className="min-w-0 truncate text-title font-semibold leading-tight text-primary">
          {seat ? t(seatTitleKey(file.project)) : cleanTitle(renamed ?? file.title, 90)}
        </span>
        {seat || file.engine === "opencode" ? null : <ChatAccountTag file={file} />}
      </span>
      {notice ? (cloudMark ? <span className="flex min-w-0 items-center gap-1">{notice}{cloudMark}</span> : notice) : (
      <span className={BAR_META_ROW}>
        <span className={BAR_META_LINE}>
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${CHAT_TONE_DOT[bits.tone]} ${working ? "animate-pulse motion-reduce:animate-none" : ""}`} aria-hidden />
          <span data-mobile2-chat-state title={bits.phrase} className={`${BAR_META_STATE} ${CHAT_TONE_TEXT[bits.tone]}`}>{bits.phrase}</span>
          {offline ? null : (
            <>
              <ChatIdentity file={file} working={working} besideGlyph={cloud !== null} />
              {stage?.current ? (
                <span className="flex shrink-0 items-center gap-1">
                  <span aria-hidden className="text-muted">·</span>
                  <span data-mobile2-chat-stage className="whitespace-nowrap tabular-nums">{t("mobile2.chat.stage", { k: stage.k, n: stage.n })}</span>
                </span>
              ) : null}
            </>
          )}
        </span>
        {cloudMark}
        {/* The pending self-wake (#165). Its standing contract is that it shows
            on EVERY surface, the phone included, because a conversation that
            reads as idle is actually sleeping until a known time — and the
            phone's pane header, which used to carry it, is gone. It rides the
            state line rather than a row of its own, so it costs the transcript
            nothing, and it is passive here: the cell around it is already the
            switcher's button, and a button inside a button is not a control
            anyone can reach. */}
        {file.pendingWakeup ? (
          <WakeupChip key={wakeupChipKey(file.pendingWakeup)} wakeup={file.pendingWakeup} interactive={false} className="ml-0.5" />
        ) : null}
      </span>
      )}
    </span>
  );
}

/**
 * The bar's title cell for the two leaves that carry no transcript: a
 * review-round deck and a not-yet-spawned draft (README §3.2).
 *
 * It says exactly what the switcher row for the same key says — the deck names
 * the work it reviews and takes its state from its newest round, the draft says
 * it has not been sent — so the cell an operator taps to LEAVE names the same
 * thing as the row that brought them here. Without it these two leaves showed
 * the project's name and opened the project switcher, which is a different
 * screen's cell on this one's bar.
 */
export function EntryBarTitle({ entry, offline, bump }: { entry: SwitchEntry; offline: boolean; bump: "left" | "right" | null }) {
  const { t } = useLocale();
  const bits = entry.file ? chatStateBits(t, entry.file, { offline }) : null;
  return (
    <span
      data-mobile2-chat-title
      data-mobile2-entry={entry.section}
      className={`flex min-w-0 flex-1 flex-col justify-center transition-transform duration-[200ms] ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none ${
        bump === "right" ? "-translate-x-3" : bump === "left" ? "translate-x-3" : ""
      }`}
    >
      <span className="flex min-w-0 items-baseline gap-1.5">
        <span data-mobile2-title-text className="min-w-0 truncate text-title font-semibold leading-tight text-primary">
          {entry.label}
        </span>
        {entry.file && entry.file.engine !== "opencode" ? <ChatAccountTag file={entry.file} /> : null}
      </span>
      <span className={BAR_META_ROW}>
        <span className={BAR_META_LINE}>
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${bits ? CHAT_TONE_DOT[bits.tone] : "bg-strong"}`} aria-hidden />
          {bits ? (
            <span data-mobile2-chat-state title={bits.phrase} className={`${BAR_META_STATE} ${CHAT_TONE_TEXT[bits.tone]}`}>{bits.phrase}</span>
          ) : (
            <span data-mobile2-chat-state className={BAR_META_STATE}>{entry.meta}</span>
          )}
          {/* The round on screen is a conversation like any other: it says which
              model, tier and account the sheet on this surface would change. */}
          {!offline && entry.file ? <ChatIdentity file={entry.file} working={bits?.key === "working"} /> : null}
        </span>
        {/* The same standing contract as the conversation's own cell (#165). */}
        {entry.file?.pendingWakeup ? (
          <WakeupChip key={wakeupChipKey(entry.file.pendingWakeup)} wakeup={entry.file.pendingWakeup} interactive={false} className="ml-0.5" />
        ) : null}
      </span>
    </span>
  );
}
