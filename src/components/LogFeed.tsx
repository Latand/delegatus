"use client";
import { AgentMemoryCapNote } from "./AgentMemoryCapNote";
import { splitInboxBatchFeed } from "./feed/parse";

import { useCallback, Component, Fragment, type CSSProperties, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { ArrowDown, ChevronUp } from "@/components/icons";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { LogTailState } from "@/hooks/useLogTail";
import { useRuntimeSessionForConversation } from "@/hooks/useRuntime";
import { useToolActivityCues } from "@/hooks/useToolActivityCues";
import { registerLiveFeed } from "@/lib/chime";
import { accountIdFromPath } from "@/lib/accounts/badge";
import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { conversationIdentity, isLaunchPlaceholder } from "@/lib/accounts/identity";
import { activeCardMigration, cardMigrationState, migrationHoldsDelivery, migrationTargetName } from "@/lib/accounts/migration";
import { getLocale, translate, useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { isAwaitingUser } from "@/hooks/useSwitchboardData";

import { LaunchChips } from "./conversation/LaunchChips";
import { isSettledLaunchPlaceholder } from "./launchHistoryModel";
import { MandateCard, MandateConversationContext } from "./feed/cards/MandateCard";
import { FeedSkeleton } from "./skeletons";
import { mergeAssistantRows, retainedAssistantItems, useAssistantHandoff } from "./conversation/assistantRows";
import type { RuntimeLiveTurnItem } from "@/lib/runtime/liveTurn";
import { OperatorMessageRow } from "./conversation/OperatorMessageRow";
import { useOutboxRowActions, type CanonicalMessage } from "./conversation/OutboxBubbles";
import { useComposerStepsSlot } from "./conversation/composerStepsSlot";
import { isOwnMessageStepKey, OwnMessageStepControl, OwnMessageStepRow, useOwnMessageSteps } from "./conversation/OwnMessageSteps";
import { messageRowModel } from "./conversation/messageRow";
import { publishRenderedMessageRows } from "./conversation/renderedRows";
import { UnconfirmedMessageRows } from "./conversation/UnconfirmedMessageRows";
import {
  adoptCanonicalAssistantClaims,
  publishCanonicalAssistantClaims,
  useCanonicalAssistantClaims,
  useReasoningFeed,
  visibleRuntimeLiveTurnItems,
} from "./conversation/liveTurnHandoff";
import { orderedConversationTail } from "./conversation/tailOrder";
import { DeputyBlock, SeatSpeakerLine } from "./conversation/DeputyBlock";
import { interleaveDeputyBlocks, placeDeputyBlocks, resumedSeatRows } from "./conversation/deputyPlacement";
import { useSeatDeputies } from "./orchestrator/seatDeputies";
import { messageInstant, transcriptInstant } from "./feed/transcriptOrder";
import type { SeatDeputyView } from "@/lib/orchestrator/deputyView";
import {
  publishTranscriptEchoes,
  retireLaunchOutboxOnAdoption,
  retireLaunchOutboxOnTranscriptTurn,
  seedLaunchOutbox,
  settleLaunchOutboxDelivered,
  settleLaunchOutboxFailed,
  transcriptEchoBindings,
  transcriptEchoObservationId,
  useOutbox,
  visibleOutbox,
  type OutboxEntry,
  type OutboxOwner,
} from "./conversation/outbox";
import { localSubmissionJoin, submissionNamesItsDelivery } from "./conversation/submissionJoin";
import type { FeedEngine } from "./feed/tools";
import { createFeedSession, rawUserTextFor, type FeedSession, type FeedSnapshot } from "./feed/parse";
import { claimFeedSession, releaseFeedSession, takeFeedSession } from "./feed/sessionPool";
import { resolveDeliveredItem } from "./feed/deliveredItem";
import { markBlocks, pageStart, projectRows, recordOf, type MessageItem, type PlaceItem, type Row, type Source } from "./feed/items";
import { timestampMilliseconds } from "./feed/duration";
import { answerParts } from "./feed/timeline/answers";
import { LivePoint, type LiveStep } from "./feed/timeline/LivePoint";
import { useOpenedSteps } from "./feed/timeline/opened";
import { Point } from "./feed/timeline/parts";
import { TimelineContext } from "./feed/timeline/surface";
import { DiagramFrameScope } from "./feed/visual/diagramScope";
import { openedIn } from "./feed/timeline/Timeline";
import { stickHeadsNearTop } from "./feed/timeline/stuckHeads";
import { TimelineRow } from "./feed/timeline/TimelineRow";
import { FileGrantContext, LocalFilesContext, useConversationFileGrant } from "./feed/fileGrant";
import { heldMandateFor, heldMandateMatches, holdMandate } from "./conversation/heldMandate";
import { useConversationGallery } from "./feed/imageGallery";
import { GalleryOwnerProvider, ImageGalleryProvider } from "./feed/Lightbox";
import { MessageProvenanceProvider, useDeliveredMessageProvenance } from "./feed/messageProvenance";
import { RawLineProvider, type RawLineLookup } from "./feed/rawLine";
import { BoundedLru } from "./feed/scrollMemory";
import { anchorAfterTravel, anchorDrift, closingAnchor, contentEnd, feedRows, followedPlace, hasBox, keptPlace, layoutScale, readerAnchorAt, rowForAnchor, viewportAnchor, type FollowedPlace, type ReaderAnchor, type ViewportAnchor } from "./feed/readerAnchor";
import { ConversationAttention } from "./runtime/ConversationAttention";
import { conversationSpeech, ownConversationFeed, SpeechScope } from "./feed/conversationSpeech";
import { answerFragmentOffset, createSpeakableAnswerResolver, visibleSpeakableAnswer } from "./feed/speakableAnswer";
import { measureVisibleAnswerRows, trackVisibleAnswerRows } from "./feed/visibleAnswerRows";
import { isSubagent } from "./projectModel";
import { restingDelta, tailPlan } from "./feedTopEdge";
import { turnSettled } from "./runtime/runtimeModel";
import { TaskHeader } from "./TaskHeader";
import { turnIsRunning } from "./turnDuration";
import { logFeedDependencies } from "./logFeedDependencies";

/**
 * One row of the conversation window (send-latency slice 3).
 *
 * `message` is the operator's own message and the reason this union exists: it
 * carries the local submission, the transcript's canonical record, or both, and
 * it keeps ONE key across that whole transition so the row is never re-created
 * under the reader. Everything else is what it always was.
 */
type ConversationRow =
  | {
      kind: "message";
      key: string;
      anchorKey?: string | null;
      entry: OutboxEntry | null;
      canonical: CanonicalMessage | null;
      /** The transcript line of the canonical record. */
      src?: number;
      /** The agent works on something else and has not taken it yet. */
      waiting?: boolean;
    }
  | ({ kind: "item"; key: string; anchorKey?: string | null; item: FeedSnapshot["items"][number]["item"] } & (
      | { live: RuntimeLiveTurnItem; record?: undefined }
      | { live?: undefined; record: FeedSnapshot["items"][number]; speakText?: string; speechIndex?: number; speakOffset?: number; speechId?: string }
    ))
  | { kind: "launch"; key: "launch" }
  | { kind: "delta"; key: string; live: RuntimeLiveTurnItem; instant?: number | null; liveOrder?: number }
  /* A seat deputy's block (docs/design/ghost-seat.md §6.1): pinned at its
     head's position among the transcript rows, never part of the tail. */
  | { kind: "deputy"; key: string; deputy: SeatDeputyView };

/** What the timeline draws, with the row of the window it came from. */
type FeedSource = Source & { row: ConversationRow };

/** The row as the timeline reads it. A message this window sent, a launch and
    a parallel self's block keep their own drawing in their own place. */
function timelineSource(row: ConversationRow): FeedSource {
  if (row.kind === "delta") return { live: row.live, row };
  if (row.kind === "item") return row.live ? { live: row.live, key: row.key, row }
    : { entry: row.item === row.record.item ? row.record : { ...row.record, item: row.item }, ...(row.key === row.record.key ? {} : { key: row.key }), row };
  if (row.kind === "message") {
    const recorded = row.canonical?.at ?? null;
    const item: MessageItem = {
      kind: "message", key: row.key, anchorKey: row.anchorKey ?? null, at: recorded ?? row.entry?.at ?? null,
      from: "person", name: "", conversationId: null, text: row.entry?.text || row.canonical?.text || "", pictures: [], files: [],
      entry: null, sent: row, ...(row.waiting ? { waiting: true as const } : {}), ...(recorded === null ? { browserTime: true as const } : {}),
      sentAt: row.canonical?.sentAt ?? null,
    };
    return { item, src: row.src, row };
  }
  const item: PlaceItem = { kind: "place", key: row.key, anchorKey: null, at: row.kind === "deputy" ? Date.parse(row.deputy.startedAt) || null : null, place: row };
  return { item, row };
}

/** What the agent is at, for the point at the end of the line. */
function stepOf(rows: readonly Row[]): LiveStep {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === "block") {
      const call = row.calls.findLast((candidate) => candidate.state === "running") ?? null;
      const last = row.calls.at(-1)!;
      return { call, doing: "thinking", since: call ? call.at : last.at === null ? null : last.at + (last.durationMs ?? 0) };
    }
    const { item } = row;
    if (item.kind === "place" || (item.kind === "message" && item.waiting)) continue;
    if (item.kind === "call") return { call: item.state === "running" ? item : null, doing: "thinking", since: item.at === null ? null : item.state === "running" ? item.at : item.at + (item.durationMs ?? 0) };
    if (item.kind === "answer" && item.streaming) return { call: null, doing: "writing", since: item.at };
    return { call: null, doing: item.kind === "message" ? "working" : "thinking", since: item.at };
  }
  return { call: null, doing: "working", since: null };
}

/** How long a press may take to open what it opens. */
const PRESS_SETTLE_MS = 250;
/** A message sent this long after the turn began was sent into that turn: for
    one whose submission did not say (`intoTurn`). */
const TURN_START_SLACK_MS = 1_500;

/* How many screens from the top the reader is when the next page of history
   starts loading, so the page is usually there before the top is. */
const PREFETCH_SCREENS = 2;
/* The fewest ms between two reads of which answer is on screen. */
const SPEECH_MEASURE_GAP_MS = 120;
/* Rows an older-history reveal mounts per animation frame. A step is
   RENDER_STEP rows; mounting them in one commit is a frame of 300 ms or more,
   and the reader scrolling up is looking at the rows the first few frames add. */
const REVEAL_RAMP_ROWS = 80;
/** Items rendered initially and added per «show earlier» step. */
const RENDER_STEP = 1500;
/** Compact scheme panes keep the DOM small — five agents on the canvas must
    not mount thousands of message nodes each; «show earlier» still walks
    the full history in steps. */
const COMPACT_INITIAL = 300;
const COMPACT_STEP = 500;
/** The first commit of a transcript paints only its last rows (#1432): a
    project switch mounts several panes at once and a phone switch remounts
    one, and mounting the whole initial window in that commit is what stood
    between the gesture and the first frame. The window grows to its initial
    count right after that frame; the magnet keeps the tail in view and a
    released reader keeps its anchor, so nothing the operator sees moves. */
const FIRST_PAINT_ROWS = 60;
/** Live-tail window while the magnet holds the bottom. Touch devices run on
    a far smaller tab memory budget (iOS kills the renderer past it), so the
    window shrinks there; «show earlier» still walks the full history. */
const TAIL_CAP = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches ? 500 : 2500;
/** Focused (non-compact) panes read with more context but must not grow the
    window forever while the magnet holds — a live agent left open overnight
    used to accumulate an unbounded line array. A released reader still keeps
    everything, so trimming never shifts what is being read. */
const FOCUS_CAP = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches ? 1000 : 6000;

const EMPTY_FEED: FeedSnapshot = { items: [], hiddenServiceCount: 0 };

/** How long after a programmatic glue an untagged not-at-bottom scroll event
    is treated as layout settling (initial row windows, pane resizes)
    and glued again. Input-tagged releases bypass this window. */
const GLUE_SETTLE_MS = 300;

/** Frames the position has to stay put after a scrollend before a released
    phone feed aligns: a scrollend that momentum outlives is not the end. */
const REST_QUIET_FRAMES = 2;

/* Read at call time: the glue runs from effects bound once at mount, and a
   render-scope `useIsMobile()` value would be the one from that first render. */
function onPhoneLayout(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.(MOBILE_LAYOUT_QUERY).matches === true;
}

type ScrollCause =
  | { kind: "programmatic" }
  | { kind: "user"; fromBottom: number; direction: -1 | 1 | null };

/* Scroll state per stable conversation, surviving pane remounts and native
   generation changes during account migration. */
interface ScrollMemory {
  magnet: boolean;
  fromBottom: number;
  anchor: ViewportAnchor | null;
}

interface PendingRestore extends ScrollMemory {
  path: string;
  applied: boolean;
}

const SCROLL_MEMORY_CAP = 300;
const scrollMemory = new BoundedLru<ScrollMemory>(SCROLL_MEMORY_CAP);

function rememberScroll(key: string, memory: ScrollMemory): void {
  scrollMemory.set(key, memory);
}

interface PrependViewportProps {
  children: ReactNode;
  scroller: RefObject<HTMLDivElement | null>;
  identity: string;
  prependGen: number;
  visibleCount: number;
  following: RefObject<boolean>;
  readerAnchor: RefObject<ReaderAnchor | null>;
  onRestore: (scroller: HTMLElement) => void;
}

/* The before-mutation lifecycle reads the current viewport, including gestures
   made while history was in flight. Layout-effect cleanups can run after DOM
   mutations and therefore cannot supply this snapshot. */
class PrependViewport extends Component<PrependViewportProps> {
  getSnapshotBeforeUpdate(previous: PrependViewportProps): (ReaderAnchor & { toolSource?: string }) | null {
    const { scroller, identity, prependGen, visibleCount, following } = this.props;
    if (identity !== previous.identity || following.current
      || (prependGen === previous.prependGen && visibleCount <= previous.visibleCount)) return null;
    const el = scroller.current;
    const anchor = el ? readerAnchorAt(el, identity) : null;
    if (!el || !anchor) return null;
    const toolSource = rowForAnchor(el, anchor.key)?.dataset.feedToolSources?.split(" ")[0];
    return { ...anchor, toolSource };
  }

  componentDidUpdate(_previous: PrependViewportProps, _state: unknown, anchor: (ReaderAnchor & { toolSource?: string }) | null) {
    const el = this.props.scroller.current;
    if (!el || !anchor || this.props.following.current) return;
    // A boundary tool run can absorb older calls and acquire a new group key.
    // Source positions disambiguate repeated provider tool ids in that run.
    const row = rowForAnchor(el, anchor.key) ?? (anchor.toolSource
      ? feedRows(el).find((candidate) => candidate.dataset.feedToolSources?.split(" ").includes(anchor.toolSource!))
      : null);
    if (!row) return;
    // Measure the residual so an already restored layout is not compensated twice.
    // Compact panes can sit inside the scaled project canvas. DOM rectangles
    // use viewport pixels while scrollTop and the anchor use layout pixels.
    if (!hasBox(row)) return;
    const bounds = el.getBoundingClientRect();
    const delta = (row.getBoundingClientRect().top - bounds.top) / layoutScale(el) - anchor.offset;
    if (delta) {
      el.scrollTop += delta;
      this.props.onRestore(el);
    }
    this.props.readerAnchor.current = { path: anchor.path, key: row.dataset.feedKey!, offset: anchor.offset, row, inner: anchor.inner };
  }

  render() { return this.props.children; }
}

function pointerHitsVerticalScrollbar(element: HTMLElement, clientX: number): boolean {
  if (element.scrollHeight <= element.clientHeight) return false;
  const bounds = element.getBoundingClientRect();
  const contentLeft = bounds.left + element.clientLeft;
  const contentRight = contentLeft + element.clientWidth;
  return clientX < contentLeft || clientX >= contentRight;
}

function distanceFromBottom(element: HTMLElement): number {
  return Math.max(0, element.scrollHeight - element.clientHeight - element.scrollTop);
}

/** Wall-clock read hoisted out of the component so the React Compiler's purity
    check does not see a bare `Date.now()` in a render-scope closure. */
function nowMs(): number {
  return Date.now();
}

function launchOutboxState(initialMessage: NonNullable<FileEntry["spawn"]>["initialMessage"]): "delivering" | "delivered" | "failed" {
  if (initialMessage === "delivered") return "delivered";
  if (initialMessage === "failed") return "failed";
  return "delivering";
}

interface Props {
  file: FileEntry | null;
  showSvc: boolean;
  lineFilter: string;
  onStatus: (status: string) => void;
  paused: boolean;
  follow: boolean;
  setFollow: (follow: boolean) => void;
  compact?: boolean;
  /** Archive and relay readers expose no host or delivery actions. */
  readOnly?: boolean;
  /** A known retired recipient keeps its messages readable without offering another send. */
  sendBlockedReason?: string | null;
  /** Opens a fresh editable draft from a terminal structured launch receipt —
      wired through so the launch chips keep their retry inside the window. */
  onLaunchRetry?: () => void;
  /** The seat's deputies to draw as blocks. Absent: read from the seat's own
      poll for this conversation, which is empty for every non-seat feed. */
  deputies?: readonly SeatDeputyView[];
  /** The slot the pane keeps between the feed and its composer for the row
      that steps between the operator's own messages. Absent: no such row.
      While the pane's composer is on screen the navigator draws in the
      composer's own bottom row instead, and the slot stays empty. */
  stepsMount?: HTMLElement | null;
  /** The lines to draw, for a conversation that is no file of this machine (a
      cloud stage's). `file` then only describes it: no file is tailed, no
      authorship, runtime session or deputy is looked up for it, and no path in
      it opens a file here. */
  tail?: LogTailState;
  /** The supplied lines are only as of an earlier read, and what came after is
      not known: the feed then says nothing about what happens now. */
  stale?: boolean;
  /** Why supplied lines are late, refused or silent: one line of the feed, at
      its end, or at its start when it is about the earlier ones. */
  notice?: FeedNotice | null;
}

export interface FeedNotice { kind: string; words: string; at: "start" | "end" }

/* One polite line: a reader hears that steps are late once, not on every try.
   The live region stands whether or not it has anything to say. */
function SuppliedNotice({ notice, at }: { notice: FeedNotice | null; at: FeedNotice["at"] }) {
  return (
    <div role="status" aria-live="polite">
      {notice?.at === at ? <div data-feed-notice={notice.kind}><Point tone="small"><div className="tl-line"><span className="tl-whole">{notice.words}</span></div></Point></div> : null}
    </div>
  );
}

/* The band at the feed's foot kept clear while the way back floats there: the
   pill's own 38 px show nothing of the feed, and the lines above fade into
   them. The pill stays in one place and no word is seen half under it. */
const JUMP_CLEAR_PX = 38;
export const JUMP_FADE_PX = 56;
const JUMP_FADE = `linear-gradient(to bottom, #000 calc(100% - ${JUMP_FADE_PX}px), transparent calc(100% - ${JUMP_CLEAR_PX}px))`;
/* What takes the focus is brought above the band. */
const FEED_AWAY: CSSProperties = { overflowAnchor: "none", scrollPaddingBottom: JUMP_FADE_PX, maskImage: JUMP_FADE, WebkitMaskImage: JUMP_FADE };
const FEED_AT_TAIL: CSSProperties = { overflowAnchor: "none" };

export function LogFeed({ file, showSvc, lineFilter, onStatus, paused, follow, setFollow, compact = false, readOnly = false, sendBlockedReason = null, onLaunchRetry, deputies: deputiesProp, stepsMount = null, tail: suppliedTail, stale = false, notice = null }: Props) {
  const phone = useIsMobile();
  /* Off-screen rows skip layout and paint (`.feed-cv`) everywhere but the
     phone. The conversation window is `compact` on the phone too, so the
     phone is told apart by the layout, not the prop. A skipped row is a 44 px
     estimate until it is first reached, so older history above a reader who
     flicks up grows under them as the rows come into range, 50-70 px at a
     time, with the scroll offset unchanged: a visible jump. Neutralizing
     `.feed-cv` removed every one of them in the 390 px walk. */
  const rowsSkipOffscreen = !phone;
  const { locale, t } = useLocale();
  const memoryKey = file ? conversationIdentity(file) : null;
  /* The conversation's own outbox (issue #561): submitted drafts render as
     optimistic user bubbles at the tail of THIS feed, before any transcript
     flush, and retire the moment their real bubble lands. */
  const outbox = useOutbox(memoryKey ?? "");
  const assistantClaims = useCanonicalAssistantClaims(memoryKey ?? "");
  const polledDeputies = useSeatDeputies(suppliedTail ? null : file?.conversationId ?? null);
  const deputies = deputiesProp ?? polledDeputies;
  /* Launch/delivery facts of the launch that created this conversation, or of
     the launch that is still becoming it (issue #569) — the same chips either
     way, because it is the same window. */
  const launch = file?.launch ?? file?.spawn ?? null;
  /* A placeholder the projection no longer counts live (its host is gone, or
     its turn ended) is starting nothing: the window keeps the header's settled
     reading and drops the launch's pending chips. */
  const launchSettled = Boolean(file && isSettledLaunchPlaceholder(file));
  /* Exact launch ownership (issue #922): the server canonicalizes aliases and
     projects the native generation. The client joins on both durable values and
     never infers ownership from a path, queue key, or alias. */
  const paneConversationId = file?.conversationId ?? null;
  // Only Viewer conversations have primary receipt ledgers. A path-only
  // pane and a native session without Viewer ownership keep local controls.
  const receiptConversation = paneConversationId?.startsWith("conversation_") ? paneConversationId : undefined;
  const paneGeneration = file?.generation ?? null;
  const paneLaunchOwner = useMemo<OutboxOwner | null>(
    () => paneConversationId && paneGeneration
      ? { conversationId: paneConversationId, generation: paneGeneration }
      : null,
    [paneConversationId, paneGeneration],
  );
  const launchConversationId = launch?.conversationId ?? null;
  const launchGeneration = launch?.generation ?? null;
  const launchOwner = useMemo<OutboxOwner | null>(
    () => launchConversationId && launchGeneration
      ? { conversationId: launchConversationId, generation: launchGeneration }
      : null,
    [launchConversationId, launchGeneration],
  );
  const launchOwnsThisPane = Boolean(
    paneLaunchOwner
      && launchOwner
      && paneLaunchOwner.conversationId === launchOwner.conversationId
      && paneLaunchOwner.generation === launchOwner.generation,
  );
  /* The transcript the launch CREATED is an adoption signal of its own (issue
     #1793). The server's launch facts are the bubble's only carrier of the
     delivery receipt, and they retire on the row's first assistant turn — a
     single poll can carry a conversation from "no transcript" to "already
     answered", after which nothing left in the payload can settle the bubble
     and it reads "Delivering" under a finished turn. The row still proves it:
     a transcript that began at or after the launch's admission holds that
     launch's message as its first user record, and an assistant turn at or
     after the same admission proves the agent answered it. */
  const transcriptStartedAtMs = file?.sessionStartedAt ? Date.parse(file.sessionStartedAt) : Number.NaN;
  const transcriptAssistantAtMs = typeof file?.lastAssistantMessageAt === "number"
    ? file.lastAssistantMessageAt
    : Number.NaN;
  useEffect(() => {
    if (!memoryKey || !paneLaunchOwner) return;
    retireLaunchOutboxOnTranscriptTurn(memoryKey, {
      owner: paneLaunchOwner,
      startedAt: transcriptStartedAtMs,
      assistantTurnAt: transcriptAssistantAtMs,
    });
  }, [memoryKey, paneLaunchOwner, transcriptStartedAtMs, transcriptAssistantAtMs]);
  /* Live streaming text: `delta` events from the structured host render the
     in-flight assistant reply immediately, ahead of the transcript flush. The
     host is resolved by conversation identity FIRST (round-1 P1#3): during
     launch the file path is still `spawn:<launchId>` with no artifact, so an
     artifact-only lookup would miss the live host and drop the first deltas; the
     transcript path stays a fallback for subagents that carry no bus id. */
  const runtimeSession = useRuntimeSessionForConversation(
    suppliedTail ? null : file?.conversationId ?? null,
    suppliedTail ? null : file?.path ?? null,
  )?.session ?? null;
  const runtimeLiveTurn = runtimeSession?.liveTurn ?? null;
  /* Liveness for the in-flight exemption (issue #674 review): a `streaming`
     overlay row outranks the transcript only while the turn is actually
     running. Once the turn is idle a lingering one — a broker that died
     mid-stream leaves it streaming forever — is fenced like any other. */
  const runtimeTurn = runtimeSession?.turn ?? null;
  /* The scroll magnet lives per feed instance, so each column remembers its
     own state across polls: glued to the live tail, or released by the user.
     A remount inherits the transcript's remembered state. */
  /* Supplied lines are held nowhere once their window closes, so there is no
     place in them to come back to: such a feed opens where `follow` says. */
  const scrollKey = suppliedTail ? null : memoryKey;
  const [magnet, setMagnetState] = useState(() => (scrollKey ? (scrollMemory.get(scrollKey)?.magnet ?? follow) : follow));
  /* The transcript the tail reads (issue #1100): while the board still
     projects the launch placeholder `spawn:<launchId>` — a path nothing can
     read — the matching runtime session already names the canonical artifact
     its host writes, so the SAME tail reads that path from the first turn on.
     The canonical rows attach as soon as the file has lines, and the live
     overlay (prose + tool rows from the host stream) yields to them row by row
     through the identity claims, exactly as after the flip. One subscription
     either way: when the board flips the card to the artifact the path is
     unchanged, so nothing re-subscribes, re-parses or resets the reader's
     position. A placeholder whose host has not named an artifact yet still
     reads nothing; the late flip itself stays the board's concern (#1108).
     Conversation identity (`memoryKey`: outbox, claims, scroll memory) keeps
     keying on the card; only the transcript-stream state below keys on
     `tailPath`. */
  const launchArtifactPath = file && isLaunchPlaceholder(file) ? runtimeSession?.artifactPath ?? null : null;
  const tailFile = useMemo<FileEntry | null>(
    () => (file && launchArtifactPath ? { ...file, path: launchArtifactPath } : file),
    [file, launchArtifactPath],
  );
  const tailPath = tailFile?.path ?? null;
  /* Released reader must never lose lines above the viewport: the tail cap
     applies only while the magnet holds the bottom in view anyway. */
  const fileTail = logFeedDependencies().useLogTail(
    suppliedTail ? null : tailFile,
    paused,
    magnet ? (compact ? TAIL_CAP : FOCUS_CAP) : 0,
  );
  const tail = suppliedTail ?? fileTail;
  const scroller = useRef<HTMLDivElement | null>(null);
  const readerAnchor = useRef<ReaderAnchor | null>(null);
  /* Where the feed's own anchor write left the scroll offset. The first scroll
     event after it can also carry the reader's momentum; the difference is the
     reader's travel, and the anchor follows it. */
  const ownTopRef = useRef<number | null>(null);
  const scrollSeqRef = useRef(0);
  const restFrameRef = useRef<number | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const olderRequestRef = useRef<object | null>(null);
  const historyOwnerRef = useRef<object>({});
  const initialCount = compact ? COMPACT_INITIAL : RENDER_STEP;
  const revealStep = compact ? COMPACT_STEP : RENDER_STEP;
  const firstPaintCount = Math.min(FIRST_PAINT_ROWS, initialCount);
  const [visibleCount, setVisibleCount] = useState(firstPaintCount);
  /* The count the ramp builds on: `visibleCount` as of the last commit, plus
     what the ramp has asked for since. */
  const visibleCountRef = useRef(visibleCount);
  useLayoutEffect(() => { visibleCountRef.current = visibleCount; }, [visibleCount]);
  const rampTargetRef = useRef<number | null>(null);
  const rampHandleRef = useRef<number | null>(null);
  /* Moves the rendered count toward `target` REVEAL_RAMP_ROWS per animation
     frame, instead of mounting every row in one commit. */
  const [rampsDone, setRampsDone] = useState(0);
  const rampVisibleTo = useCallback((target: number) => {
    if (rampTargetRef.current !== null) {
      rampTargetRef.current = Math.max(rampTargetRef.current, target);
      return;
    }
    rampTargetRef.current = target;
    const advance = () => {
      rampHandleRef.current = null;
      const goal = rampTargetRef.current;
      if (goal === null) return;
      const next = Math.min(goal, visibleCountRef.current + REVEAL_RAMP_ROWS);
      visibleCountRef.current = next;
      setVisibleCount(next);
      /* A load may resolve before its enlarged feed commits. The previous
         committed item count cannot stop a requested reveal here. */
      if (next >= goal) {
        rampTargetRef.current = null;
        setRampsDone((count) => count + 1);
      } else {
        rampHandleRef.current = typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(advance)
          : (setTimeout(advance, 0) as unknown as number);
      }
    };
    advance();
  }, []);
  /* The last row the reader saw before leaving the tail: what stands after it
     is new. */
  const [seenRow, setSeenRow] = useState<string | null>(null);
  const rowsRef = useRef<readonly Row[]>([]);
  /* The block the released reader's top edge is inside. It stays open until
     they leave it, whatever comes after it. */
  const [readerIn, setReaderIn] = useState<string | null>(null);
  const followed = useRef<FollowedPlace | null>(null);
  /* A press that opens something under the reader's eyes: what it opens grows
     downwards, and the feed stops following instead of moving the row. */
  const pressed = useRef(false);
  /* A press that closes the text above its own control, at the tail: how far
     the end was. It stays that far, and so the control where it was pressed. */
  const closing = useRef<number | null>(null);
  const [endedQuestion, setEndedQuestion] = useState<string | null>(null);
  const hadQuestionRef = useRef(false);
  /* Synchronous per-transcript follow authority: an upward input closes this
     latch before a tail render can run with stale `magnet` state. While this
     transcript stays selected, only an operator bottom return or an explicit
     follow control writes it true again. */
  const magnetRef = useRef(magnet);
  const glueAtRef = useRef(0);
  /* A glue wrote the offset and the scroll event for that write has not come.
     A frame dispatches its scroll events before its animation callbacks, so
     the next frame's callback ends the wait: a glue whose writes moved
     nothing leaves no mark on a later scroll. */
  const glueScrollPendingRef = useRef(false);
  const glueScrollFrameRef = useRef<number | null>(null);
  const scrollCauseRef = useRef<ScrollCause | null>(null);
  /* One scrollbar press can drive many scroll events. Its moving baseline
     lives through the gesture; a stamped programmatic cause still wins. */
  const scrollbarPointerRef = useRef<{ fromBottom: number } | null>(null);
  const feedTouchRef = useRef<{ x: number; y: number } | null>(null);
  const gestureRestPending = useRef(false);
  const autoAlignRef = useRef<{ delta: number; count: number } | null>(null);
  const restoreInitializedPathRef = useRef<string | null>(null);
  const pendingRestoreRef = useRef<PendingRestore | null>(null);
  const filePathRef = useRef(tailPath);
  const controlledFollowRef = useRef(follow);
  /* Ends an own-message step that is still in flight; the step hook, mounted
     further down, fills it in. */
  const releaseOwnStep = useRef<() => void>(() => undefined);

  const setMagnet = (value: boolean) => {
    pendingRestoreRef.current = null;
    magnetRef.current = value;
    setMagnetState(value);
    setFollow(value);
    setSeenRow(value ? null : rowsRef.current.at(-1)?.key ?? null);
    if (value) {
      setReaderIn(null);
      /* The feed is going back to its tail: a step between own messages
         that is still landing, or waiting for older history, is over. */
      releaseOwnStep.current();
    }
    if (scrollKey) {
      const remembered = scrollMemory.get(scrollKey);
      rememberScroll(scrollKey, {
        magnet: value,
        fromBottom: remembered?.fromBottom ?? 0,
        anchor: value ? null : (remembered?.anchor ?? null),
      });
    }
  };

  /* #1978: the feed never rests at its tail with its first visible row sliced
     by the top edge (the pane's task strip or a pinned answer head sits right
     on it).
     Following the tail, the bottom is pinned, so there are two levers: step
     back into the blank space under the last row, which reveals the cut row
     whole and keeps the tail inside the follow band, or grow a spacer under
     the last row by the part of the cut row still showing, so it leaves
     whole; of a row taller than a line, only the line the edge slices. Measured from a zero spacer each time, so the result depends on
     the content alone. The spacer sits outside `content`, whose resize
     observer would otherwise re-glue. */
  const tailSpacer = useRef<HTMLDivElement | null>(null);
  /* How far back the last alignment stepped. While older rows are still being
     mounted above the screen the tail does not change, so that alignment is
     kept and measured again once they all stand. */
  const alignedBack = useRef<{ el: HTMLElement; back: number } | null>(null);
  const alignFollowedTop = (el: HTMLElement) => {
    const spacer = tailSpacer.current;
    if (!spacer) return;
    if (rampHandleRef.current !== null && alignedBack.current?.el === el) {
      if (alignedBack.current.back) el.scrollTop -= alignedBack.current.back;
      return;
    }
    alignedBack.current = { el, back: 0 };
    const hadSpacer = spacer.style.height !== "" && spacer.style.height !== "0px";
    spacer.style.height = "0px";
    if (hadSpacer) el.scrollTop = el.scrollHeight;
    /* A pane drawn at another scale measures in other pixels than it scrolls. */
    if (Math.abs(layoutScale(el) - 1) > 0.001) return;
    /* The head that will cover the edge has to stand there before it is read. */
    if (onPhoneLayout()) stickHeadsNearTop(el, true);
    const last = content.current?.lastElementChild;
    const viewportBottom = el.getBoundingClientRect().top + el.clientTop + el.clientHeight;
    const slack = last ? Math.max(0, viewportBottom - last.getBoundingClientRect().bottom) : 0;
    const plan = tailPlan(el, slack);
    if (!plan) return;
    if ("back" in plan) {
      el.scrollTop -= plan.back;
      alignedBack.current.back = plan.back;
      return;
    }
    spacer.style.height = `${plan.spacer}px`;
    el.scrollTop = el.scrollHeight;
  };
  /* Only a reader gesture may align a released phone feed. The browser's
     scrollend includes momentum; prepends and resize restoration never arm
     this step. Record the settled boundary as the shared reader anchor. */
  const alignGestureRest = (el: HTMLDivElement) => {
    if (!gestureRestPending.current || feedTouchRef.current) return;
    if (!onPhoneLayout() || magnetRef.current) {
      gestureRestPending.current = false;
      return;
    }
    const delta = restingDelta(el);
    const previous = autoAlignRef.current;
    // Clearing a row can expose ink in its enclosing tall card. Continue on
    // the glide's next scrollend, without reversing or exceeding three moves.
    if (delta && (!previous || (Math.sign(previous.delta) === Math.sign(delta) && previous.count < 3))) {
      autoAlignRef.current = { delta, count: (previous?.count ?? 0) + 1 };
      markProgrammaticScroll();
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      el.scrollBy({ top: delta, behavior: reduce ? "auto" : "smooth" });
      return;
    }
    gestureRestPending.current = false;
    readerAnchor.current = readerAnchorAt(el, `${memoryKey}\0${tailPath}`);
    if (scrollKey && tailPath) rememberScroll(scrollKey, {
      magnet: false,
      fromBottom: distanceFromBottom(el),
      anchor: viewportAnchor(el, tailPath),
    });
  };
  /* A scrollend is also fired for the feed's own write, and a page that lands
     during a flick writes while the finger is already up and the momentum is
     still travelling. Aligning on that one would aim at a boundary the
     momentum then carries past, and the glide would pull the feed back
     against the reader. The reader's own scroll has ended when the position
     stays put for a couple of frames after the event; otherwise the
     momentum's own scrollend is still to come. */
  const settleGestureRest = (el: HTMLDivElement) => {
    if (!gestureRestPending.current || feedTouchRef.current) return;
    if (restFrameRef.current !== null) cancelAnimationFrame(restFrameRef.current);
    const seq = scrollSeqRef.current;
    const top = el.scrollTop;
    let quiet = 0;
    const check = () => {
      restFrameRef.current = null;
      if (scrollSeqRef.current !== seq || el.scrollTop !== top || feedTouchRef.current) return;
      quiet += 1;
      if (quiet < REST_QUIET_FRAMES) restFrameRef.current = requestAnimationFrame(check);
      else alignGestureRest(el);
    };
    restFrameRef.current = requestAnimationFrame(check);
  };
  useEffect(() => () => {
    if (restFrameRef.current !== null) cancelAnimationFrame(restFrameRef.current);
    if (glueScrollFrameRef.current !== null) cancelAnimationFrame(glueScrollFrameRef.current);
  }, []);
  const markProgrammaticScroll = () => {
    if (scrollCauseRef.current?.kind !== "user") {
      scrollCauseRef.current = { kind: "programmatic" };
    }
    glueAtRef.current = nowMs();
  };

  /* A block that folds, or a step the reader opens, must not move the text
     being read. Following, the feed stays where it is with a blank under its
     last row, which the next rows fill; a press that opened something below
     ends the following. True when the place was kept. */
  const keepPlace = (el: HTMLElement): boolean => {
    const inner = content.current, spacer = tailSpacer.current, place = followed.current;
    const kept = inner && spacer && place ? keptPlace(el, inner, place) : null;
    if (!inner || !spacer || !kept) return false;
    if (kept.blank > 1) {
      spacer.style.height = `${kept.blank}px`;
      el.scrollTop = kept.stay;
      followed.current = followedPlace(el, inner, true);
      return true;
    }
    if (!pressed.current || kept.blank > -1) return false;
    pressed.current = false;
    spacer.style.height = "0px";
    el.scrollTop = kept.stay;
    setMagnet(false);
    readerAnchor.current = readerAnchorAt(el, `${memoryKey}\0${tailPath}`);
    return true;
  };

  /* Programmatic glue: the scroll event it triggers must never read as the
     user releasing the magnet, so the moment is stamped and the handler
     treats near-in-time off-bottom positions as layout still settling. */
  const glue = () => {
    const el = scroller.current;
    if (!el || !magnetRef.current) return;
    markProgrammaticScroll();
    if (!keepPlace(el)) {
      el.scrollTop = el.scrollHeight - (closing.current === null ? 0 : el.clientHeight + closing.current);
      if (closing.current === null) alignFollowedTop(el);
      if (content.current) followed.current = followedPlace(el, content.current, false);
    }
    glueScrollPendingRef.current = true;
    if (typeof requestAnimationFrame === "function") {
      if (glueScrollFrameRef.current !== null) cancelAnimationFrame(glueScrollFrameRef.current);
      glueScrollFrameRef.current = requestAnimationFrame(() => {
        glueScrollFrameRef.current = null;
        glueScrollPendingRef.current = false;
      });
    }
    const pendingUser = scrollCauseRef.current;
    if (pendingUser?.kind === "user") pendingUser.fromBottom = distanceFromBottom(el);
  };

  /* A released pane can mount before its full content has measurable height.
     Apply the best reachable position and keep retrying until the remembered
     distance from the tail fits inside the current scroll range. */
  const restorePendingPosition = () => {
    const el = scroller.current;
    const pending = pendingRestoreRef.current;
    if (!el || !pending || magnetRef.current) return false;
    if (pending.path !== filePathRef.current) {
      pendingRestoreRef.current = null;
      return false;
    }
    const anchor = pending.anchor?.path === pending.path ? pending.anchor : null;
    if (anchor) {
      const row = rowForAnchor(el, anchor.key);
      if (row) {
        const currentOffset = row.getBoundingClientRect().top - el.getBoundingClientRect().top;
        markProgrammaticScroll();
        el.scrollTop += currentOffset - anchor.offset;
        pending.applied = true;
        return true;
      }
    }
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    markProgrammaticScroll();
    el.scrollTop = Math.max(0, maxScroll - pending.fromBottom);
    if (maxScroll < pending.fromBottom) return false;
    pending.applied = true;
    if (!anchor) pendingRestoreRef.current = null;
    return true;
  };

  /* First frame: the last FIRST_PAINT_ROWS. Next frame: the full initial
     window, with the scroll anchored exactly as a «show earlier» reveal is. */
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setVisibleCount(firstPaintCount);
    if (firstPaintCount >= initialCount) return;
    /* Two frames: the first commit paints, the second grows the window. A
       host without animation frames (a bare test document) grows on a
       macrotask instead. */
    const raf = typeof requestAnimationFrame === "function";
    const schedule = (fn: () => void) => (raf ? requestAnimationFrame(fn) : (setTimeout(fn, 0) as unknown as number));
    const cancel = (handle: number) => (raf ? cancelAnimationFrame(handle) : clearTimeout(handle));
    let handle = schedule(() => {
      handle = schedule(() => {
        rampVisibleTo(initialCount);
      });
    });
    return () => cancel(handle);
  }, [tailPath, initialCount, firstPaintCount, rampVisibleTo]);
  /* Same instance, new transcript: pick up that transcript's remembered state. */
  useEffect(() => {
    if (!scrollKey) return;
    const remembered = scrollMemory.get(scrollKey)?.magnet ?? follow;
    if (remembered !== magnetRef.current) {
      magnetRef.current = remembered;
       
      setMagnetState(remembered);
    }
  }, [tailPath, scrollKey]); // eslint-disable-line react-hooks/exhaustive-deps
  /* External Follow transitions from the focus header drive the same magnet.
     A compact pane's constant true value leaves remount memory authoritative. */
  useEffect(() => {
    if (follow === controlledFollowRef.current) return;
    controlledFollowRef.current = follow;
    pendingRestoreRef.current = null;
    if (follow !== magnetRef.current) {
      magnetRef.current = follow;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMagnetState(follow);
      setSeenRow(follow ? null : rowsRef.current.at(-1)?.key ?? null);
      if (follow) releaseOwnStep.current();
    }
  }, [follow]);
  useEffect(() => {
    function releaseScrollbarPointer(): void { scrollbarPointerRef.current = null; }
    window.addEventListener("pointerup", releaseScrollbarPointer, true);
    window.addEventListener("pointercancel", releaseScrollbarPointer, true);
    window.addEventListener("blur", releaseScrollbarPointer);
    return () => {
      window.removeEventListener("pointerup", releaseScrollbarPointer, true);
      window.removeEventListener("pointercancel", releaseScrollbarPointer, true);
      window.removeEventListener("blur", releaseScrollbarPointer);
    };
  }, []);
  useEffect(() => {
    hadQuestionRef.current = false;
    queueMicrotask(() => setEndedQuestion(null));
  }, [file?.path]);

  useEffect(() => {
    if (!file) return;
    if (file.pendingQuestion) {
      hadQuestionRef.current = true;
      queueMicrotask(() => setEndedQuestion(null));
      return;
    }
    if (hadQuestionRef.current && file.proc && file.proc !== "running") {
      queueMicrotask(() => setEndedQuestion(translate(locale, "feed.agentEnded")));
      hadQuestionRef.current = false;
    }
  }, [file?.pendingQuestion?.toolUseId, file?.proc, file, locale]);

  /* The incremental feed session parses only lines it has not seen and keeps
     untouched item identities, so a tail tick re-renders one or two rows, not
     the whole window. The session is keyed on the fields that change the
     parse itself (path/format/filters/locale — not the file object identity,
     which changes every /api/files poll); anything else reuses it. Feeding
     inside the memo is safe: feed() is idempotent for an unchanged window. */
  const lf = lineFilter.toLowerCase();
  /* The session outlives this mount (#1432): a conversation that was on screen
     earlier comes back with its parse intact — taken from the pool here, given
     back when the key changes or the feed unmounts — so a switch paints the
     previous rows without re-parsing the retained window. The key is exactly
     the parse configuration above; a session is owned by one mount at a time.
     Supplied lines have no such second visit: their session goes with the
     mount, and the pool keeps its places for transcripts of this machine. */
  const pooled = !suppliedTail;
  const sessionKey = file && tailPath ? [tailPath, file.engine, file.fmt, showSvc ? "1" : "0", lf, locale, ...(tail.wording ? [tail.wording] : [])].join("\u0000") : null;
  const session: FeedSession | null = useMemo(
    () => (file && sessionKey
      ? (pooled ? takeFeedSession(sessionKey) : null) ?? createFeedSession({ engine: file.engine, fmt: file.fmt, showSvc, lineFilter: lf })
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionKey, pooled],
  );
  useEffect(() => {
    if (!sessionKey || !session || !pooled) return;
    claimFeedSession(sessionKey, session);
    return () => releaseFeedSession(sessionKey, session);
  }, [sessionKey, session, pooled]);
  const canonicalFeed = useMemo(
    () => session?.feed(tail.lines, tail.linesStart) ?? EMPTY_FEED,
    [session, tail.lines, tail.linesStart],
  );
  const unsplitFeed = useReasoningFeed(canonicalFeed, runtimeLiveTurn, `${memoryKey}\0${tailPath}`);
  /* Tool activity earns its cue from the parse itself: every newly appended
     call ticks once, keyed on the engine's call id — even one that settled
     inside a single tail tick — while re-parses, remounts and paged-in history
     stay silent. The window end anchors "newly appended" to the tail stream;
     loading gates the baseline so an unloaded feed is not mistaken for an
     empty conversation. */
  useToolActivityCues(unsplitFeed.items, memoryKey, tailPath, tail.linesStart + tail.lines.length, Boolean(file) && !tail.loading, paused);
  /* A running feed is where this conversation's typing is heard; while it is
     paused (off screen, dormant) its tool calls are the distant murmur. */
  useEffect(() => (paused || !paneConversationId ? undefined : registerLiveFeed(paneConversationId)), [paused, paneConversationId]);
  /* Delivered-message authorship (#1117): joins the Claude delivery ledger by
     engine message id server-side, and on both engines joins each settled
     delivery occurrence (registry receipt or flow round: content digest,
     settlement time, sender) to the one row nearest it, resolving a delivered
     "system" row or a legacy paste into the operator's bubble or the internal
     relay card at render time. Codex structured rows carry their authorship in
     the transcript marker instead. */
  /* The submissions this window is still waiting on. They are handed to the
     provenance hook so the join from a record's own delivery identity to the
     row it belongs to is asked for at SUBMIT time — the registry has it from
     admission — and is therefore already in hand when the record arrives. */
  const awaitingSubmissions = useMemo(
    () => outbox.filter((entry) => !entry.retiredEchoId
      && entry.responseStartedAt === undefined
      && entry.adoptedAt === undefined).map((entry) => entry.id),
    [outbox],
  );
  const provenanceLookup = useDeliveredMessageProvenance(
    !suppliedTail && (file?.engine === "claude" || file?.engine === "codex") ? tailPath : null,
    unsplitFeed.items,
    awaitingSubmissions,
  );
  const feed = useMemo(() => splitInboxBatchFeed(unsplitFeed, id => provenanceLookup.messageFor?.(id)), [unsplitFeed, provenanceLookup]);
  /* The page is counted in lines the reader sees: a run of calls is one. */
  const pageHidden = useMemo(() => pageStart(feed.items, visibleCount), [feed.items, visibleCount]);
  /* Away from the tail the page keeps the row it starts with: what arrives is
     drawn below it and never takes the row being read out of the page. */
  const [pageTop, setPageTop] = useState<{ path: string | null; key: string } | null>(null);
  const hiddenLocal = useMemo(() => {
    /* Two transcripts number their rows alike. */
    const held = magnet || pageTop?.path !== tailPath ? -1
      : feed.items.findIndex((entry) => (entry.anchorKey ?? entry.key) === pageTop.key);
    return held < 0 ? pageHidden : Math.min(held, pageHidden);
  }, [feed.items, pageHidden, magnet, pageTop, tailPath]);
  const topEntry = magnet ? undefined : feed.items[hiddenLocal];
  const pageStartsAt = topEntry ? topEntry.anchorKey ?? topEntry.key : null;
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useLayoutEffect(() => { setPageTop(pageStartsAt === null ? null : { path: tailPath, key: pageStartsAt }); }, [pageStartsAt, tailPath]);
  const visibleItems = useMemo(() => hiddenLocal ? feed.items.slice(hiddenLocal) : feed.items, [feed.items, hiddenLocal]);
  const visibleStartIndex = feed.items.length - visibleItems.length;
  const answerFor = useMemo(() => createSpeakableAnswerResolver(feed.items), [feed.items, memoryKey, tailPath]);
  const speechScope = file?.path;
  useEffect(() => speechScope ? ownConversationFeed(speechScope) : undefined, [speechScope]);
  /* The measure reads the feed and its resolver through refs and the effect is
     keyed on the conversation alone: keyed on `feed.items` it was torn down and
     rebuilt on every tail update, and each rebuild re-observed every row. */
  const speechFeedRef = useRef({ items: feed.items, answerFor });
  useLayoutEffect(() => { speechFeedRef.current = { items: feed.items, answerFor }; });
  const speechMeasureRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const viewport = scroller.current;
    if (!viewport || !speechScope) return;
    const speech = conversationSpeech(speechScope);
    const viewportOwner = Symbol("speech-viewport");
    speech.setRoots(viewportOwner, (id) => Array.from(viewport.querySelectorAll<HTMLElement>("[data-tts-answer-id]")).filter((node) => node.getAttribute("data-tts-answer-id") === id).flatMap((node) => Array.from(node.querySelectorAll<HTMLElement>("[data-tts-body]"))));
    let frame = 0;
    let lastMeasured = -Infinity;
    let wait = 0;
    /* The speak button only has to name the answer in view, not follow it
       frame by frame: while the reader flicks through history the measure
       runs at most every SPEECH_MEASURE_GAP_MS, the first one at once and the
       last one after the scroll rests, so a dense screen costs a frame in
       eight instead of every one. */
    const schedule = () => {
      if (frame || wait) return;
      const due = lastMeasured + SPEECH_MEASURE_GAP_MS - performance.now();
      if (due > 0) wait = window.setTimeout(() => { wait = 0; frame = requestAnimationFrame(measure); }, due);
      else frame = requestAnimationFrame(measure);
    };
    const rows = trackVisibleAnswerRows(viewport, schedule);
    const measure = () => {
      frame = 0;
      lastMeasured = performance.now();
      const box = viewport.getBoundingClientRect();
      const clip = { left: Math.max(0, box.left), top: Math.max(0, box.top), right: Math.min(window.innerWidth, box.right), bottom: Math.min(window.innerHeight, box.bottom) };
      if (clip.right <= clip.left || clip.bottom <= clip.top) { speech.selectFor(viewportOwner, null); return; }
      const { items, answerFor: resolve } = speechFeedRef.current;
      const visible = measureVisibleAnswerRows(rows, clip);
      const answer = visibleSpeakableAnswer(items, visible, resolve);
      speech.selectFor(viewportOwner, answer ? { id: answer.id, text: answer.text, area: visible.filter((fragment) => fragment.index >= answer.firstIndex && fragment.index <= answer.lastIndex).reduce((sum, fragment) => sum + fragment.area, 0), order: answer.firstIndex, roots: () => speech.rootsFor(answer.id) } : null);
    };
    speechMeasureRef.current = schedule;
    viewport.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    const resize = new ResizeObserver(schedule); resize.observe(viewport);
    schedule();
    return () => { speechMeasureRef.current = null; cancelAnimationFrame(frame); window.clearTimeout(wait); rows.disconnect(); resize.disconnect(); speech.releaseViewport(viewportOwner); viewport.removeEventListener("scroll", schedule); window.removeEventListener("resize", schedule); window.removeEventListener("scroll", schedule, true); };
  }, [speechScope]);
  useEffect(() => { speechMeasureRef.current?.(); }, [feed.items, answerFor]);

  /* The image viewer steps through this conversation's pictures, all of them
     and in feed order, read from the records when it opens (#2144). */
  /* The task this conversation belongs to: a workspace member reads the
     pictures and files it shows for that task. */
  const fileGrant = useConversationFileGrant(file);
  const gallery = useConversationGallery(feed.items, provenanceLookup, fileGrant);

  /* Lazy raw-record provenance: a tool card resolves its source line(s) from
     the retained window, client-side, with no server round-trip. A line that
     slid out returns null, which the card renders as a quiet chip. */
  const getRawLine: RawLineLookup = useMemo(() => {
    const lines = tail.lines;
    const base = tail.linesStart;
    return (src) => (src >= base && src < base + lines.length ? (lines[src - base] ?? null) : null);
  }, [tail.lines, tail.linesStart]);

  useEffect(() => {
    const time = tail.tickTime?.toLocaleTimeString(getLocale() === "uk" ? "uk-UA" : "en-US", { hour12: false }) ?? "";
    if (tail.error) onStatus(tail.error);
    else if (file) onStatus(`${(tail.size / 1024).toFixed(0)} kB${time ? " · " + time : ""}`);
    else onStatus("");
  }, [tail.error, tail.size, tail.tickTime, file, onStatus]);

  useLayoutEffect(() => {
    filePathRef.current = tailPath;
    restoreInitializedPathRef.current = null;
    pendingRestoreRef.current = null;
    readerAnchor.current = null;
    followed.current = null;
    alignedBack.current = null;
    gestureRestPending.current = false;
    autoAlignRef.current = null;
  }, [tailPath]);

  useLayoutEffect(() => {
    historyOwnerRef.current = {};
    olderRequestRef.current = null;
    return () => {
      historyOwnerRef.current = {};
      olderRequestRef.current = null;
      rampTargetRef.current = null;
      if (rampHandleRef.current !== null) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rampHandleRef.current);
        else clearTimeout(rampHandleRef.current);
        rampHandleRef.current = null;
      }
    };
  }, [tailPath, memoryKey]);

  /* Glued: keep the bottom in view. Keyed by item-list identity, not length —
     at the tail cap every poll trims above and appends below with the count
     unchanged, and a length key would skip the re-glue, letting the viewport
     drift up until it drops out of follow. Pre-paint so the trimmed frame is
     never shown off-bottom. */
  useLayoutEffect(() => {
    const len = feed.items.length;
    /* First non-empty render of a released pane after a remount: stage the
       remembered distance from the tail for immediate and resize retries. */
    let initializedRestore = false;
    if (tailPath && len && restoreInitializedPathRef.current !== tailPath) {
      restoreInitializedPathRef.current = tailPath;
      const remembered = scrollKey ? scrollMemory.get(scrollKey) : undefined;
      pendingRestoreRef.current = !magnet && remembered && (remembered.fromBottom > 0 || remembered.anchor)
        ? { path: tailPath, ...remembered, applied: false }
        : null;
      initializedRestore = true;
    }
    if (pendingRestoreRef.current) {
      restorePendingPosition();
      if (initializedRestore || !pendingRestoreRef.current?.applied) return;
    }
    if (magnet) glue();
  }, [feed.items, magnet, tail.prependGen]); // eslint-disable-line react-hooks/exhaustive-deps
  /* All older rows stand: the followed tail is aligned as it is now, however
     the field or the last rows grew while they were being mounted. Finding it
     in place starts no new settling window: a jump that comes next stands. */
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!rampsDone || !el || !magnetRef.current) return;
    const top = el.scrollTop, settledSince = glueAtRef.current;
    glue();
    if (el.scrollTop === top) glueAtRef.current = settledSince;
  }, [rampsDone]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Height also changes without the item list changing — images decode, the
     working/question rows toggle. Re-glue on any content resize while glued. */
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    const observer = new ResizeObserver(() => {
      if (magnetRef.current) glue();
      else if (!restorePendingPosition()) {
        // Native anchoring may choose the newly prepended predecessor instead
        // of the message being read. Own the same anchor across later layout.
        const anchor = readerAnchor.current;
        if (!anchor) return;
        const delta = anchorDrift(el, anchor);
        if (delta) {
          markProgrammaticScroll();
          const wanted = el.scrollTop + delta;
          el.scrollTop = wanted;
          /* Less content under the reader than the screen needs: a blank
             stands in for it, or the browser would pull the text down. */
          const missing = wanted - el.scrollTop;
          const spacer = tailSpacer.current;
          if (missing > 1 && spacer) {
            spacer.style.height = `${(Number.parseFloat(spacer.style.height) || 0) + missing}px`;
            el.scrollTop = wanted;
          }
          ownTopRef.current = el.scrollTop;
        }
      }
    });
    observer.observe(inner);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /* One reveal step, a few rows per frame. Repeated scroll asks coalesce while
     a ramp runs; explicit reveals and successful pages can extend its target. */
  const growVisibleBy = (step: number, extendActiveRamp = false) => {
    if (rampTargetRef.current === null || extendActiveRamp) {
      rampVisibleTo(visibleCountRef.current + step);
    }
  };
  const revealOlder = (source: "scroll" | "explicit" = "scroll") => {
    if (hiddenLocal) {
      growVisibleBy(revealStep, source === "explicit");
    } else if (tail.hasMore && !olderRequestRef.current) {
      const owner = historyOwnerRef.current;
      const request = {};
      olderRequestRef.current = request;
      void tail.loadOlder().then((added) => {
        if (historyOwnerRef.current === owner && added > 0 && !magnetRef.current) {
          growVisibleBy(revealStep, true);
        }
      }).finally(() => {
        if (olderRequestRef.current === request) olderRequestRef.current = null;
      });
    }
  };
  const canRevealOlder = hiddenLocal > 0 || tail.hasMore;
  /* Fetches the next page of history before the reader reaches the top, without
     showing it: the rows stay hidden until the reader gets there, and then they
     reveal from memory instead of waiting on a request. */
  const prefetchOlder = () => {
    if (hiddenLocal || !tail.hasMore || olderRequestRef.current) return;
    const owner = historyOwnerRef.current;
    const request = {};
    olderRequestRef.current = request;
    void tail.loadOlder().finally(() => {
      if (historyOwnerRef.current === owner && olderRequestRef.current === request) olderRequestRef.current = null;
    });
  };
  /* A load that settles while the reader already sits at the top has nothing
     left to move the scroller: its rows arrive hidden, no scroll event fires,
     and the scroll handler (which skipped the reveal while the load was in
     flight) never runs again. Look again when the load settles. */
  const wasLoadingOlderRef = useRef(false);
  const olderLoadStartRef = useRef(tail.linesStart);
  useEffect(() => {
    if (tail.loadingOlder && !wasLoadingOlderRef.current) olderLoadStartRef.current = tail.linesStart;
    const settled = wasLoadingOlderRef.current && !tail.loadingOlder;
    wasLoadingOlderRef.current = tail.loadingOlder;
    const el = scroller.current;
    if (!settled || tail.loading || !el) return;
    /* A failed or zero-progress read leaves the history boundary unchanged.
       Reveal rows already here, but fetch again automatically only after a
       successful prepend; scroll and button handlers still permit a retry. */
    if (el.scrollTop < 120 && hiddenLocal > 0) revealOlder();
    else if (tail.linesStart < olderLoadStartRef.current && el.scrollTop < el.clientHeight * PREFETCH_SCREENS) prefetchOlder();
  });

  const jumpToTail = () => {
    setMagnet(true);
    followed.current = null;
    glue();
  };

  const transcriptGeneration = tailPath;
  /* Optimistic bubbles retire on their OWN transcript echo (round-1 P1#4,
     round-2 finding 2): a bubble disappears the moment ITS echo lands, resolved
     causally by occurrence count. A user text that appears twice is two echoes
     that retire two bubbles; a message that predates a queued bubble leaves it
     visible. The counts carry that occurrence information. */
  /* The launch's own first message identity (issue #648): a structured / MCP
     spawn journals its first user record with SDK / agent provenance, so the
     transcript parser CLASSIFIES it as a system row, not a `user` item — the
     echo-text retirement path would never see it. Its text is still the launch
     prompt's transcript echo, so treat a system-row row that matches a
     launch-owned bubble's own text (raw draft OR scaffolded echo) as that
     bubble's echo. Derived from the outbox so it survives adoption (which strips
     the launch prompt fields from the server projection). Since #1117 the
     RENDERER may resolve that same row into the operator's bubble or an
     internal relay card from delivery evidence; the parse-level kind — what
     everything here keys on — is unchanged. */
  const launchEchoKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of outbox) {
      if (!entry.launchOwned) continue;
      const echo = entry.echoText?.trim();
      if (echo) keys.add(echo);
      const text = entry.text.trim();
      if (text) keys.add(text);
    }
    return keys;
  }, [outbox]);
  /* The join this browser can do by itself (#1950 round 2, second round).
     Every delivery it has heard an answer about handed it the operation id
     beside the key the row is filed under, and the record names that same
     operation in its own marker — so the record is bound in the render it
     first appears in, with nothing in flight. The registry's map still
     answers for the deliveries this browser was never told about; it no
     longer has to win a race with the transcript to keep one message on one
     row. */
  const localJoin = useMemo(() => localSubmissionJoin(outbox), [outbox]);
  const transcriptEchoes = useMemo(() => {
    if (!transcriptGeneration) return [];
    return feed.items.flatMap(({ anchorKey, key, item, submissionDedup }) => {
      const text = "text" in item ? item.text ?? "" : "";
      /* WHICH submission wrote this row, from the delivery path's own record
         of it (#1950 round 2) — the marker the Codex host stamps onto the
         canonical record, resolved through the registry, or the Claude
         ledger's own join. This is an identity, so it answers for rows text
         never could: a document, whose delivered words carry the inbox paths
         the row never showed, and a send that is nothing but a picture, which
         has no words to be recognised by at all. */
      const submissionId = (submissionDedup ? localJoin.get(submissionDedup) : undefined)
        ?? provenanceLookup.submissionFor(submissionDedup)
        ?? provenanceLookup.forItem(item)?.submissionId
        ?? undefined;
      if (!text.trim() && !submissionId) return [];
      /* A genuine user bubble is always an echo, and so is a delivered
         structured message (#1117): the system-kind row carrying a ledger join
         identity IS the send's transcript echo, whatever the renderer resolves
         it into. Any other non-user row only echoes the launch when it exactly
         carries a launch-owned bubble's own identity — or when the delivery
         path names the submission it was written for, which is stronger than
         any of these. */
      const deliveredEcho = item.kind === "sysmsg" && Boolean(item.deliveredMessage);
      if (item.kind !== "user" && !deliveredEcho && !submissionId && !launchEchoKeys.has(text.trim())) return [];
      /* A record that carries an identity of its own — the delivery token in
         its marker, the engine's id for a delivered Claude message — and
         which nothing here resolves is somebody's delivery (#1950 round 3).
         That stays on the observation, so its words can never hand it to a
         row that merely says the same thing. */
      const unresolvedSubmission = !submissionId
        && (Boolean(submissionDedup) || (item.kind === "sysmsg" && Boolean(item.deliveredMessage?.engineMessageId)));
      return [{
        generation: transcriptGeneration,
        id: anchorKey ?? `key:${key}`,
        text,
        ...(submissionId ? { submissionId } : {}),
        ...(unresolvedSubmission ? { unresolvedSubmission: true as const } : {}),
      }];
    });
  }, [feed.items, transcriptGeneration, launchEchoKeys, provenanceLookup, localJoin]);
  /* Words are counted only for records that name nobody (#1950 round 3). A
     record with an identity — resolved or not — is some submission's own,
     and leaves a row only through the binding below; counting it as well let
     a row that the binder refused the record to be hidden by it anyway. */
  const transcriptEchoCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const echo of transcriptEchoes) {
      if (echo.submissionId || echo.unresolvedSubmission) continue;
      const key = echo.text.trim();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [transcriptEchoes]);
  /* Publish stable absolute row anchors so canonical retirement is persisted
     before a capped tail or filter can remove the matching row. The outbox also
     derives the composer's repeated-text occurrence watermark from this ledger. */
  useEffect(() => {
    if (memoryKey) publishTranscriptEchoes(memoryKey, transcriptEchoes);
  }, [memoryKey, transcriptEchoes]);
  /* The launch prompt as the conversation's first user bubble on EVERY surface
     (issue #614): the server projects the queued initial prompt onto the launch
     state, so a board that did not run the composer (an MCP spawn, a second tab,
     a fresh refresh) seeds the same launch-owned bubble the composer path seeds.
     Keyed by the launch id under the stable conversation identity, so it is
     idempotent with the composer's own seed (no duplicate), survives a refresh,
     folds through transcript adoption, and retires on its transcript echo or
     the live transcript's adoption. */
  useLayoutEffect(() => {
    if (!memoryKey || !launch?.launchId || !launchOwnsThisPane) return;
    /* A seat's mandate is Delegatus's message: the launch row renders it as the
       mandate card, so no operator bubble is seeded for it. */
    if (launch.mandate) return;
    const promptText = launch.prompt ?? "";
    const promptImages = launch.promptImages ?? 0;
    if (!promptText.trim() && !promptImages && !launch.promptEcho) return;
    seedLaunchOutbox(memoryKey, {
      id: launch.launchId,
      text: promptText,
      images: promptImages,
      at: launch.promptAt ?? Date.now(),
      /* The canonical echo identity (issue #615/#616): the bubble displays the
         raw draft and retires on the delivered scaffolded transcript echo. An
         adopted live fact can carry this identity after its display fields have
         retired, reconciling the 202 seed before the browser paints. */
      ...(launch.promptEcho ? { echoText: launch.promptEcho } : {}),
      owner: launchOwner!,
      state: launchOutboxState(launch.initialMessage),
      ...(launch.deliveredAt !== undefined ? { settledAt: launch.deliveredAt } : {}),
      ...(launch.error ? { error: launch.error } : {}),
    });
  }, [memoryKey, launch?.launchId, launch?.prompt, launch?.promptImages, launch?.promptAt, launch?.promptEcho, launch?.initialMessage, launch?.deliveredAt, launch?.error, launch?.mandate, launchOwner, launchOwnsThisPane]);
  /* Settle the launch bubble from the delivery receipt the server projects
     (issue #648), independent of any transcript echo. A structured / MCP spawn's
     first message is journaled with SDK / agent provenance and parses as a
     system-kind row (#1117 resolves its VISUAL at render time), so echo
     retirement can never fire; the delivered receipt is the proof the prompt
     reached the agent. It settles the bubble to `delivered` with the receipt time
     as `settledAt`, so it retires on the delivered TTL instead of spinning on
     "delivering" forever. Keyed on the launch id and the receipt time only, so it
     still fires on a materialized window that has stripped the prompt fields. */
  useEffect(() => {
    if (!memoryKey || !launch?.launchId || !launchOwnsThisPane || !launchOwner) return;
    if (launch.initialMessage === "delivered" && launch.deliveredAt !== undefined) {
      settleLaunchOutboxDelivered(memoryKey, {
        id: launch.launchId,
        at: launch.promptAt ?? launch.deliveredAt,
        settledAt: launch.deliveredAt,
        owner: launchOwner,
      });
    } else if (launch.initialMessage === "failed") {
      settleLaunchOutboxFailed(memoryKey, {
        id: launch.launchId,
        at: launch.promptAt ?? Date.now(),
        ...(launch.error ? { error: launch.error } : {}),
        owner: launchOwner,
      });
    }
  }, [memoryKey, launch?.launchId, launch?.initialMessage, launch?.deliveredAt, launch?.promptAt, launch?.error, launchOwner, launchOwnsThisPane]);
  /* The newest rendered transcript moment: past a delivered bubble's settle
     time, it proves the agent's output already moved beyond the delivery and
     retires the bubble even when its echo was missed (a scaffolded payload, a
     tail attached after the echo row) — the tail section must never paint the
     operator's delivered message below newer records. */
  const newestTranscriptAtMs = useMemo(() => {
    let newest: number | undefined;
    for (const { item } of feed.items) {
      if (!("ts" in item)) continue;
      const at = typeof item.ts === "number" ? item.ts : Date.parse(String(item.ts ?? ""));
      if (Number.isFinite(at) && (newest === undefined || at > newest)) newest = at;
    }
    return newest;
  }, [feed.items]);
  /* A materialized `file.launch` is the server's live-adoption signal. Retire
     the starting-window bubble at that hand-off even when an image-only launch
     has no text echo and its delivery receipt still reads queued/delivering.
     The hand-off waits for the transcript's first row: the scanned row is
     published a poll before its tail is read, and a bubble retired in that gap
     leaves the window with no first message at all until the tail lands. */
  const transcriptAttached = feed.items.length > 0;
  /* The conversation survives retirement of every launch fact, including on
     a remounted phone feed. Keep the last mandate under that same identity. */
  useLayoutEffect(() => {
    if (memoryKey && launch?.mandate && launch.prompt) {
      holdMandate({ conversationKey: memoryKey, text: launch.prompt, echoText: launch.promptEcho, ts: launch.promptAt, mandate: launch.mandate });
    }
  }, [memoryKey, launch?.prompt, launch?.promptEcho, launch?.promptAt, launch?.mandate]);
  const heldMandate = heldMandateFor(memoryKey);
  /* A reply can arrive before the provenance read. Until the record resolves
     as a mandate, its slot draws the card we already know from the launch.
     Only the unfiltered transcript beginning can own that fallback: a cropped
     tail or a filtered view can start at a later operator paste of the words. */
  const firstMandateEntry = useMemo(() => feed.items.find(({ item }) =>
    item.kind === "user"
    || (item.kind === "tmsg" && item.internal)
    || (item.kind === "sysmsg" && item.deliveredMessage)) ?? null, [feed.items]);
  const firstMandateRecord = firstMandateEntry?.item ?? null;
  const holdsMandate = Boolean(
    heldMandate !== null
      && tail.linesStart <= 0 && !tail.hasMore && !lf
      && (!firstMandateRecord || (
        "text" in firstMandateRecord
        && heldMandateMatches(heldMandate, rawUserTextFor(firstMandateRecord) ?? firstMandateRecord.text ?? "")
        && !provenanceLookup.forItem(firstMandateRecord)
        && resolveDeliveredItem(firstMandateRecord, provenanceLookup).kind !== "mandate"
      )),
  );
  const mandateCard = !firstMandateRecord && tail.linesStart <= 0 && !tail.hasMore && !lf
    ? launch?.mandate && launch.prompt
      ? { text: launch.prompt, ts: launch.promptAt, mandate: launch.mandate }
      : heldMandate
    : null;
  useEffect(() => {
    if (!memoryKey || !file?.launch || !launchOwnsThisPane || !launchOwner || !transcriptAttached) return;
    retireLaunchOutboxOnAdoption(memoryKey, {
      id: file.launch.launchId,
      adoptedAt: nowMs(),
      owner: launchOwner,
    });
  }, [memoryKey, file?.launch?.launchId, launchOwner, launchOwnsThisPane, transcriptAttached]);
  /* ── One message, one row (send-latency slice 3) ──────────────────────────
     Which submitted message each transcript echo belongs to. The operator's
     row is keyed on the SUBMISSION — its idempotency key — from the instant
     they pressed Send, so when the transcript's own record of the same message
     arrives the feed hands it to the row that is already there instead of
     mounting a second one beside it. The message keeps its node, whatever the
     reader had expanded, and its place in the conversation.

     Computed here, synchronously, rather than read off the entry's persisted
     `retiredEchoId`: that is written from an effect, one frame AFTER the echo
     first renders, and one frame is all it takes to replace the node. */
  const echoBindings = useMemo(
    () => memoryKey ? transcriptEchoBindings(memoryKey, transcriptEchoes) : new Map<string, string>(),
    /* `outbox` is a dependency in substance — the binder reads the queue — and
       naming it here is what re-binds the rows as submissions come and go. */
    [memoryKey, transcriptEchoes, outbox],
  );
  const boundSubmissions = useMemo(() => new Set(echoBindings.values()), [echoBindings]);
  /* Launch bubbles fail closed without exact canonical ownership; ordinary
     composer entries still render from this conversation-scoped queue. A row
     leaves the tail on the SAME binding that adopts it into the transcript
     (#1950 round 3), so which rows are visible and which record answers for
     which row can never disagree. */
  const pendingOutbox = file
    ? visibleOutbox(outbox, transcriptEchoCounts, nowMs(), paneLaunchOwner, newestTranscriptAtMs, boundSubmissions)
    : [];
  useEffect(() => {
    if (!memoryKey || !tailPath) return;
    adoptCanonicalAssistantClaims(tailPath, memoryKey);
    publishCanonicalAssistantClaims(memoryKey, feed.items);
  }, [tailPath, memoryKey, feed.items]);
  /* The tail settles `loading` on a failed first read too, and the lines land
     on the retry. A file with bytes and no line read yet is still an unread
     window, so nothing is judged against it. */
  const windowUnread = tail.loading || tail.lines.length === 0 && tail.size > 0;
  const assistantHandoff = useAssistantHandoff(memoryKey, runtimeLiveTurn, feed.items, assistantClaims, runtimeTurn, windowUnread);
  const visibleLiveTurnItems = useMemo(
    () => visibleRuntimeLiveTurnItems(runtimeLiveTurn, feed.items, assistantClaims, runtimeTurn).filter(item => item.tool || !item.text.trim()),
    [runtimeLiveTurn, feed.items, assistantClaims, runtimeTurn],
  );
  const liveTail = useMemo(() => {
    const ordered = retainedAssistantItems(assistantHandoff, runtimeLiveTurn, visibleLiveTurnItems).sort((a, b) => {
      const time = Date.parse(a.startedAt ?? a.completedAt ?? "") - Date.parse(b.startedAt ?? b.completedAt ?? "");
      if (Number.isFinite(time) && time) return time;
      const order = (item: RuntimeLiveTurnItem) => item.itemId ? assistantHandoff.liveOrder.get(item.itemId) ?? Infinity
        : assistantHandoff.pending.find(answer => answer.live === item)?.order ?? Infinity;
      return order(a) - order(b);
    });
    // Replies remain conversation rows until their own canonical echo adopts them.
    // The tail is the calls, and one line for what the transport dropped.
    return { rows: ordered.filter(item => item.tool || item.omittedItems), handoff: assistantHandoff };
  }, [assistantHandoff, visibleLiveTurnItems, runtimeLiveTurn]);
  /* Anything the window shows below the transcript. While it is present an
     empty transcript is not "no output" — it is a conversation mid-launch. */
  const windowTail = assistantHandoff.pending.length > 0 || visibleLiveTurnItems.length > 0 || pendingOutbox.length > 0 || Boolean(launch || mandateCard);
  const feedState = !file ? "none" : feed.items.length || windowTail ? "items" : tail.loading ? "loading" : tail.error ? "error" : "empty";
  /* What a first read settles on, after this file's feed showed its
     skeleton: the phone's chat screen fades it in where it rests
     (globals.css). A tail read before paints at once and never loads here. */
  const [loadedFile, setLoadedFile] = useState<string | null>(null);
  const feedPath = file?.path ?? null;
  if (feedState === "loading" && loadedFile !== feedPath) setLoadedFile(feedPath);
  else if (loadedFile !== null && loadedFile !== feedPath) setLoadedFile(null);
  const feedArrived = loadedFile !== null && loadedFile === feedPath && feedState !== "loading";
  /* Only what arrives fades in: a child the feed already drew beside its
     skeleton (the reveal control) stays as it was, and rows
     that come later are not part of the arrival. Marked before the arrival
     paints; the stylesheet's fade clears the mark when it ends. */
  const drawnWhileLoading = useRef<WeakSet<Element>>(new WeakSet());
  const arrivalMarked = useRef(false);
  useLayoutEffect(() => {
    const el = content.current;
    if (el && feedState === "loading") drawnWhileLoading.current = new WeakSet([...el.children].filter((child) => !child.matches('[data-skeleton="feed"]')));
    if (el && feedArrived && !arrivalMarked.current) {
      for (const child of el.children) if (!drawnWhileLoading.current.has(child)) child.setAttribute("data-feed-enter", "");
    }
    arrivalMarked.current = feedArrived;
  });

  /* Session-stable, like the transcript's own row keys: once a canonical row
     has answered for a submission it keeps that key for as long as this feed
     is mounted, even after the queue and its tombstone have aged out. */
  const messageRowKeys = useRef(new Map<string, string>());
  const messageRowKeysOwner = useRef<string | null>(null);
  if (messageRowKeysOwner.current !== memoryKey) {
    messageRowKeysOwner.current = memoryKey;
    messageRowKeys.current = new Map();
  }
  const messageRowKey = (echoSourceId: string, fallback: string): string => {
    const observation = transcriptEchoObservationId({ generation: transcriptGeneration ?? undefined, id: echoSourceId, text: "" });
    const bound = echoBindings.get(observation) ?? messageRowKeys.current.get(observation);
    if (!bound) return fallback;
    messageRowKeys.current.set(observation, bound);
    return `msg:${bound}`;
  };
  /* The conversation's own migration and axes, read once for every row that
     needs them (they were the outbox section's props before the rows joined
     the transcript's list). */
  const liveMigration = file ? activeCardMigration(file.migration, accountIdFromPath(file.path)) : null;
  const outboxSwitchHold = migrationHoldsDelivery(cardMigrationState(liveMigration))
    ? { label: migrationTargetName(liveMigration) }
    : null;
  const outboxSession = runtimeSession ? { host: runtimeSession.host, turn: runtimeSession.turn } : null;
  const outboxActions = useOutboxRowActions(memoryKey ?? "", pendingOutbox, sendBlockedReason);
  /* The whole window, in one keyed list, in the canonical chronological order
     `orderedConversationTail` owns (round-1 P1#3): the transcript, then the
     launch/delivery chips, then the operator's own unconfirmed messages, then
     the streaming assistant delta. The ORDER is unchanged — what changed is
     that the operator's rows are members of the same list as the transcript's,
     which is what keeps one message on one node. */
  /* The records this window is not painting YET (#1950 round 2, second round).
     A record that names its delivery and whose submission nothing here can
     resolve, while the operator's queue holds a row whose own delivery this
     browser was never told the name of, is the one shape that can put a
     message on screen twice: the row is the operator's message and the record
     may be the same message, and only the registry can say. It is held back
     until that read answers — briefly, and never on a guess about whose it
     is. Everything else renders exactly when it arrives, because the local
     join above has already named it. */
  const withheldRecords = useMemo(() => {
    const withheld = new Set<string>();
    if (!pendingOutbox.some((entry) => !submissionNamesItsDelivery(entry))) return withheld;
    for (const { submissionDedup } of visibleItems) {
      if (!submissionDedup || withheld.has(submissionDedup)) continue;
      if (localJoin.get(submissionDedup)) continue;
      if (provenanceLookup.submissionFor(submissionDedup)) continue;
      if (!provenanceLookup.submissionPending(submissionDedup)) continue;
      withheld.add(submissionDedup);
    }
    return withheld;
  }, [visibleItems, pendingOutbox, localJoin, provenanceLookup]);
  /* The Claude form of the same wait (#1950 round 3). A delivered Claude
     record names itself only by the engine's id, which nothing in the
     browser can compute and the broker's ledger may join to its submission
     a beat after the record is visible. Its words used to bind it meanwhile;
     they no longer may. Every unresolved SDK row waits for its first evidence
     read, including a cold open with no local outbox. A known held mandate
     stays visible meanwhile. Only a known mandate or pending outbox keeps
     waiting through bounded revalidation for its delayed ledger join. */
  const withheldNativeRecords = useMemo(() => {
    const withheld = new Set<string>();
    for (const { item } of visibleItems) {
      if (item.kind !== "sysmsg") continue;
      const id = item.deliveredMessage?.engineMessageId;
      if (!id || provenanceLookup.forItem(item)) continue;
      const pending = pendingOutbox.length > 0 || holdsMandate
        ? provenanceLookup.messagePending(id)
        : provenanceLookup.messageReadPending(id);
      if (pending) withheld.add(id);
    }
    return withheld;
  }, [visibleItems, provenanceLookup, pendingOutbox, holdsMandate]);
  /* The turn as the feed draws it: the engine's own word when it has one. */
  const turnRuns = Boolean(file) && !(runtimeSession && turnSettled(runtimeSession)) && (runtimeTurn && runtimeTurn !== "unknown" ? runtimeTurn !== "idle" : turnIsRunning(file!));
  const turnStartedAt = file?.lastTurn && file.lastTurn.endedAt === null ? file.lastTurn.startedAt : null;
  const heldCard = useMemo(() => heldMandate
    ? { kind: "mandate" as const, text: heldMandate.text, ts: heldMandate.ts, mandate: heldMandate.mandate } : null, [heldMandate]);
  const conversationRows = useMemo<ConversationRow[]>(() => {
    /* Which submissions the transcript is already answering for in THIS
       render. The tail below skips them, so one message can never have two
       rows however the queue is reading at that instant: a canonical row and
       a tail row would even share the same React key (`msg:<key>`), which is
       how the lost-acknowledgement case put two bubbles of one message on
       screen (round-4 P1). The rule is the invariant, not a retirement
       timing. */
    const adopted = new Set<string>();
    /* The operator's rows keep the order they were sent in until each one's
       own record says otherwise (#1950 round 3). When a later send's record
       arrives first, the earlier send is still waiting in the tail — and
       moving the arrived one above it would slide both rows past each other
       at the one moment nothing is supposed to move. So a waiting row that
       was submitted BEFORE a submission whose record lands here is painted
       just ahead of that record, keeping its node and its place; its own
       record, when it comes, takes it from there. Rows the transcript is
       already answering for in this render are never hoisted: they are
       adopted where their record is. */
    const answered = new Set<string>([...boundSubmissions, ...messageRowKeys.current.values()]);
    const hoisted = new Set<string>();
    const earlierWaiting = (submission: OutboxEntry): ConversationRow[] => pendingOutbox.flatMap((entry) => {
      if (entry.id === submission.id || entry.at >= submission.at) return [];
      if (answered.has(entry.id) || adopted.has(entry.id) || hoisted.has(entry.id)) return [];
      hoisted.add(entry.id);
      return [{ kind: "message", key: `msg:${entry.id}`, entry, canonical: null } as ConversationRow];
    });
    const rows: ConversationRow[] = visibleItems.flatMap((record, visibleIndex) => {
      const { anchorKey, key, item, submissionDedup, src } = record;
      if (submissionDedup && withheldRecords.has(submissionDedup)) return [];
      const at = "ts" in item ? timestampMilliseconds(item.ts) : null;
      const sentAt = messageInstant(record);
      if (holdsMandate && heldCard && item === firstMandateRecord) return [{ kind: "item", key, anchorKey, record, item: heldCard } as ConversationRow];
      if (item.kind === "sysmsg" && item.deliveredMessage?.engineMessageId
        && withheldNativeRecords.has(item.deliveredMessage.engineMessageId)) return [];
      const answer = answerFor(visibleStartIndex + visibleIndex);
      const speakText = answer?.firstIndex === visibleStartIndex + visibleIndex ? answer.text : undefined;
      const speechIndex = item.kind === "prose" ? visibleStartIndex + visibleIndex : undefined;
      const speechId = answer && item.kind === "prose" ? `${item.engine}:${item.ts}:${feed.items[answer.firstIndex]!.key}` : undefined;
      const speakOffset = answer && speechIndex !== undefined ? answerFragmentOffset(feed.items, speechIndex, answer) : undefined;
      const echoSourceId = anchorKey ?? `key:${key}`;
      // After reload only an exact engine identity or dedup marker can
      // name the original key. A textual provenance match cannot.
      const native = item.kind === "sysmsg" ? item.deliveredMessage : undefined;
      const message = native?.engineMessageId ? provenanceLookup.messageFor?.(native.engineMessageId) : undefined;
      const part = native?.partIndex === undefined ? message : message?.parts?.[native.partIndex]?.provenance;
      const submission = part?.origin === "operator" && !part.mandate ? part.submissionId
        : item.kind === "user" && submissionDedup && provenanceLookup.forItem(item)?.origin !== "agent"
          ? provenanceLookup.submissionFor(submissionDedup) : null;
      const rowKey = item.kind === "user" ? messageRowKey(echoSourceId, submission ? `msg:${submission}` : key) : key;
      /* A record that carries no bubble of its own — a send that was nothing
         but an attachment — still belongs to a submission, and the delivery
         path says which (#1950 round 2). Its attachment card would otherwise
         be inserted ABOVE the row the operator already has, pushing that row
         down by the height of the picture at the one moment this slice
         promises nothing moves. The message takes the place its record
         occupies and the attachment follows it, exactly as it does for a send
         that had words too. */
      const boundSubmission = item.kind === "user" ? "" : messageRowKey(echoSourceId, "");
      const boundId = boundSubmission ? boundSubmission.slice("msg:".length) : "";
      const boundEntry = boundId && !adopted.has(boundId)
        ? outbox.find((candidate) => candidate.id === boundId) ?? null
        : null;
      if (boundEntry) {
        adopted.add(boundId);
        /* What the record is, now that it is known to be this submission's:
           the message itself, or something the message CARRIED.

           An attachment card is the conversation's own copy of what was sent —
           a picture, a file — and it keeps a row of its own below the message,
           where it has always been. Anything else IS the message. A delivered
           Claude record parses as a system row and the renderer resolves it
           back into the operator's own message, so leaving it
           beside the submission's row painted the message twice, both of them
           confirmed, at both widths (round-5 P1). The submission's row takes
           the record — its anchor, its arrival and its canonical text — and
           the record has no second row. */
        const carried = item.kind === "inbox-image" || item.kind === "image" || item.kind === "blob";
        const canonicalText = "text" in item ? item.text : "";
        const waiting = earlierWaiting(boundEntry);
        if (!carried) {
          return [...waiting, {
            kind: "message",
            key: boundSubmission,
            anchorKey,
            src,
            entry: boundEntry,
            canonical: {
              at,
              sentAt,
              text: canonicalText,
              selectedContext: provenanceLookup.forItem(item)?.selectedContext
                ?? boundEntry.selectedContext
                ?? null,
            },
          } as ConversationRow];
        }
        /* The record's anchor stays on the record's own row: two rows sharing
           one anchor would give the viewport two answers to where it was. */
        return [
          ...waiting,
          /* The attachment identifies this submission. Its receipt still
             decides delivery independently of the transcript join. */
          {
            kind: "message",
            key: boundSubmission,
            anchorKey: null,
            src,
            entry: boundEntry,
            canonical: { at, sentAt, text: canonicalText },
          } as ConversationRow,
          { kind: "item", key: rowKey, anchorKey, record, item, speakText, speechIndex, speakOffset, speechId } as ConversationRow,
        ];
      }
      /* Bind a local submission or a retained operator identity. Leave
         agent relays and mandate cards with their existing renderer. */
      if ((item.kind === "user" && rowKey !== key) || (item.kind === "sysmsg" && submission && !adopted.has(submission))) {
        const messageKey = item.kind === "sysmsg" ? `msg:${submission}` : rowKey;
        /* What this turn pointed at, from whichever record still holds it: the
           transcript's own row, the delivery record the provenance lookup
           joins to it, or — for a message this browser submitted and the
           transcript has not annotated — the submission's own capture. The
           badge is the operator's check on what they asked ABOUT, so losing it
           at the moment the record arrives would be the same defect as losing
           the node. */
        if (adopted.has(messageKey.slice("msg:".length))) return [];
        const bound = outbox.find((candidate) => candidate.id === messageKey.slice("msg:".length));
        adopted.add(messageKey.slice("msg:".length));
        return [...(bound ? earlierWaiting(bound) : []), {
          kind: "message",
          key: messageKey,
          anchorKey,
          /* The submission itself travels with its canonical record. The
             canonical text and reference win wherever both can speak, and the
             entry answers for what only the submission knows — what it was
             CARRYING. Dropping it here shrank an attachment-bearing row at the
             moment its record arrived (round-4 P2), which is the reflow this
             slice exists to remove. */
          src,
          entry: bound ?? null,
          canonical: {
            at,
            sentAt,
            text: item.text,
            selectedContext: (item.kind === "user" ? item.selectedContext : undefined)
              ?? provenanceLookup.forItem(item)?.selectedContext
              ?? bound?.selectedContext
              ?? null,
          },
        } as ConversationRow];
      }
      return [{ kind: "item", key: rowKey, anchorKey, record, item, speakText, speechIndex, speakOffset, speechId } as ConversationRow];
    });
    /* The seat's deputies: each block pinned after the last row dated at or
       before its start (docs/design/ghost-seat.md §6.1), then the tail as
       always, so the seat's own live turn stays the last section. With no
       deputies the list is exactly what it was. */
    if (deputies.length) {
      const instantByKey = new Map<string, number | null>();
      for (const visible of visibleItems) {
        const instant = transcriptInstant(visible.item);
        instantByKey.set(visible.key, instant);
        if (visible.anchorKey) instantByKey.set(visible.anchorKey, instant);
      }
      const instants = rows.map((row) => {
        if (row.kind !== "item" && row.kind !== "message") return null;
        return (row.anchorKey ? instantByKey.get(row.anchorKey) : undefined) ?? instantByKey.get(row.key) ?? null;
      });
      const byId = new Map(deputies.map((deputy) => [deputy.askId, deputy] as const));
      const placements = placeDeputyBlocks(instants, deputies.flatMap((deputy) => {
        const startedAt = Date.parse(deputy.startedAt);
        return Number.isFinite(startedAt) ? [{ id: deputy.askId, startedAt }] : [];
      }));
      const merged = interleaveDeputyBlocks<ConversationRow, ConversationRow>(rows, placements, (id) => ({ kind: "deputy", key: `deputy:${id}`, deputy: byId.get(id)! }));
      rows.splice(0, rows.length, ...merged);
    }
    /* The launch's own prompt is the conversation's first message, and the
       launch chips are the status line under it: the bubble sits above them
       from the first paint, which is where the transcript's record of it puts
       the row once it lands, so the hand-off moves nothing. */
    const launchPrompt = (entry: OutboxEntry) => Boolean(launch && entry.launchOwned);
    /* Sent into a turn that was already running, a message waits for the agent
       to take it: it stands after the work it waits for, and the calls above
       it stay in full until its own record says it was taken. */
    const waits = (entry: OutboxEntry) => turnRuns && turnStartedAt !== null && !entry.launchOwned
      && (entry.intoTurn === undefined ? entry.at > turnStartedAt + TURN_START_SLACK_MS : entry.intoTurn === turnStartedAt);
    const tailMessage = (entry: OutboxEntry): ConversationRow[] => (
      adopted.has(entry.id) || hoisted.has(entry.id) ? [] : [{ kind: "message", key: `msg:${entry.id}`, entry, canonical: null, ...(waits(entry) ? { waiting: true } : {}) }]
    );
    const tailOutbox = pendingOutbox.filter((entry) => !launchPrompt(entry));
    /* With launch facts retired and the tail still unread, the conversation
       keeps its first card instead of showing an empty window. */
    if (mandateCard && !launch) {
      const item = { kind: "mandate" as const, text: mandateCard.text, ts: mandateCard.ts, mandate: mandateCard.mandate };
      rows.unshift({ kind: "item", key: "held-mandate", item, record: { key: "held-mandate", anchorKey: null, item } });
    }
    for (const section of orderedConversationTail({
      launch: Boolean(launch),
      outbox: Boolean(memoryKey && tailOutbox.some((entry) => !waits(entry))),
      delta: liveTail.rows.length > 0,
      waiting: Boolean(memoryKey && tailOutbox.some(waits)),
    })) {
      if (section === "launch") {
        if (memoryKey) rows.push(...pendingOutbox.filter(launchPrompt).flatMap(tailMessage));
        rows.push({ kind: "launch", key: "launch" });
      } else if (section === "delta") {
        for (const [index, live] of liveTail.rows.entries()) rows.push({ kind: "delta", key: `delta:${live.itemId ?? index}`,
          live, liveOrder: live.itemId ? assistantHandoff.liveOrder.get(live.itemId) : undefined, instant: Date.parse(live.startedAt ?? live.completedAt ?? "") || null });
      }
      else rows.push(...tailOutbox.filter((entry) => waits(entry) === (section === "waiting")).flatMap(tailMessage));
    }
    if (liveTail.handoff.pending.length || liveTail.handoff.bindings.size) {
      const rowInstants = new Map<string, number | null>();
      for (const entry of visibleItems) {
        rowInstants.set(entry.key, transcriptInstant(entry.item));
        if (entry.anchorKey) rowInstants.set(entry.anchorKey, transcriptInstant(entry.item));
      }
      const withAnswers = mergeAssistantRows<ConversationRow>(rows, liveTail.handoff, ({ key, live }) => ({
        kind: "item", key, anchorKey: key, live,
        item: { kind: "prose", ts: live.startedAt ?? live.completedAt, text: live.text,
          engine: file?.engine === "codex" ? "codex" : file?.engine === "copilot" ? "copilot" : file?.engine === "antigravity" ? "antigravity" : "claude",
          ...(live.itemId ? { sourceId: live.itemId } : {}) },
      }), row => row.kind === "message"
        /* What the agent writes meanwhile stands above a waiting message. With
           no record yet a message has only this browser's clock, and one that
           waits for no turn was sent before the running one began. */
        ? row.waiting ? Infinity : row.canonical?.at ?? (row.entry ? Math.min(row.entry.at, turnStartedAt ?? Infinity) : rowInstants.get(row.anchorKey ?? row.key) ?? null)
        : row.kind === "delta" ? row.instant ?? null
          : row.kind === "item" ? transcriptInstant(row.item)
            : row.kind === "deputy" ? Date.parse(row.deputy.startedAt) : null,
      // A deputy starts after seat rows at the same instant (ghost-seat §6.1).
      row => row.kind === "deputy");
      rows.splice(0, rows.length, ...withAnswers);
    }
    return rows;
    /* `messageRowKey`/`answerFor` are read, not depended on: both are pure
       functions of the memos already named here. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleItems, visibleStartIndex, echoBindings, boundSubmissions, outbox, pendingOutbox, launch, memoryKey,
    assistantHandoff, liveTail, answerFor, provenanceLookup, withheldRecords, withheldNativeRecords, deputies, holdsMandate, heldCard, firstMandateRecord, mandateCard, turnRuns, turnStartedAt]);
  /* The window as items: the same for every engine, for a record and for the
     turn as it streams, with the calls folded by one rule (`markBlocks`). */
  const { items: timelineItems, sources } = useMemo(() => projectRows(conversationRows.map(timelineSource), {
    running: turnRuns, resolve: (item) => resolveDeliveredItem(item, provenanceLookup),
  }), [conversationRows, turnRuns, provenanceLookup]);
  /* One conversation's memory of which block each call was drawn in. */
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const blockNames = useMemo(() => new Map<string, string>(), [memoryKey]);
  const rows = useMemo(() => markBlocks(timelineItems, turnRuns, blockNames), [timelineItems, turnRuns, blockNames]);
  /* A parallel self's block splits the seat's own answer, so the first seat row
     after one names the message it continues (docs/design/ghost-seat.md §6.1). */
  const resumed = useMemo(() => !deputies.length ? new Map<number, string | null>() : resumedSeatRows(rows, (row) => {
    if (row.kind === "block") return "seat";
    if (row.item.kind === "place") return row.key === "launch" ? "other" : "block";
    return row.item.kind === "message" && row.item.from === "person" ? "head" : "seat";
  }, (row) => row.kind === "item" && row.item.kind === "message" ? row.item.text : null), [rows, deputies.length]);
  const parts = useMemo(() => answerParts(rows), [rows]);
  const [openedSteps, toggleSteps] = useOpenedSteps(memoryKey);
  const surface = useMemo(() => ({
    phone, engine: (file?.engine ?? "claude") as FeedEngine, cwd: file?.cwd ?? null, stale,
    toggle: (keys: readonly string[], open: boolean) => { setReaderIn(null); toggleSteps(keys, open); },
  }), [phone, file?.engine, file?.cwd, stale, toggleSteps]);
  useLayoutEffect(() => {
    rowsRef.current = rows;
    /* A feed that opens away from its tail has seen what it opened with. */
    if (!magnetRef.current && seenRow === null && rows.length) setSeenRow(rows.at(-1)!.key);
  }, [rows, seenRow]);
  const seenAt = seenRow === null || magnet ? -1 : rows.findLastIndex((row) => row.key === seenRow);
  /* The person's own waiting message is not news to them. */
  const newCount = seenAt < 0 ? 0 : rows.slice(seenAt + 1).filter((row) => row.kind === "block" || !(row.item.kind === "message" && row.item.sent)).length;
  /* What this feed is painting, so the composer's receipt stack knows which
     deliveries already have a row explaining them and stops repeating them.
     Read off the ROWS rather than off the queue, and including the rows the
     transcript has adopted: those still carry the submission, and a delivery
     the operator can see explained on its own message must not also be
     explained a second time under the composer — which is what would happen
     to a lost acknowledgement the moment its record arrived. */
  const renderedRowKeys = conversationRows
    .flatMap((row) => row.kind === "message" ? [row.entry?.id ?? row.key.slice("msg:".length)] : [])
    .join("\u0000");
  useEffect(() => {
    if (!memoryKey) return;
    publishRenderedMessageRows(memoryKey, renderedRowKeys ? renderedRowKeys.split("\u0000") : []);
    return () => publishRenderedMessageRows(memoryKey, []);
  }, [memoryKey, renderedRowKeys]);
  /* One sentence per unconfirmed message, for the live region below the rows. */
  const outboxAnnouncements = useMemo(
    () => pendingOutbox.filter(entry => !receiptConversation || entry.launchOwned || !(entry.operationId || entry.deliveryReceipt || entry.deliveryUncertain
      || entry.acceptedHeld || entry.dispatchedAt !== undefined || entry.state === "delivered")).map((entry) => ({
      id: entry.id,
      status: messageRowModel(t, entry, { switchHold: outboxSwitchHold, nowMs: 0, session: outboxSession }).status,
    })),
    [pendingOutbox, receiptConversation, t, outboxSwitchHold, outboxSession],
  );

  const markUserScroll = (direction: number | null): void => {
    const el = scroller.current;
    if (!el) return;
    autoAlignRef.current = null;
    if (direction !== null && direction !== 0) gestureRestPending.current = true;
    scrollCauseRef.current = {
      kind: "user",
      fromBottom: distanceFromBottom(el),
      direction: direction === null || direction === 0 ? null : direction < 0 ? -1 : 1,
    };
    if (direction !== null && direction < 0 && magnetRef.current) setMagnet(false);
  };
  /* Stepping between the operator's own messages
     (docs/design/own-message-steps.md). A delivered Claude record is a system
     row until the ledger names its sender, so while one is unanswered the
     count is not final. */
  const sendersPending = useMemo(() => feed.items.some(({ item }) => item.kind === "sysmsg"
    && Boolean(item.deliveredMessage?.engineMessageId)
    && !provenanceLookup.forItem(item)
    && provenanceLookup.messagePending(item.deliveredMessage!.engineMessageId)), [feed.items, provenanceLookup]);
  /* The navigator's place (operator, 2026-10-11): the composer's own bottom
     row when this pane's composer is on screen — the place it publishes for
     this conversation, inside the pane that holds this feed's own slot — and
     the pane's row above the composer otherwise. */
  const composerSlot = useComposerStepsSlot(file ? conversationIdentity(file) : null);
  const inComposer = Boolean(composerSlot && stepsMount?.parentElement?.contains(composerSlot));
  const stepsHost = file && logFeedDependencies().ownMessageSteps ? (inComposer ? composerSlot : stepsMount) : null;
  /* The page shows the last rows of what is loaded, and that window slides
     on while the agent works. The own messages above it are counted from
     their records, by the verdict that marks a row on the page, so neither
     the count nor the row depends on how much history is on the page. */
  const mandateRecord = holdsMandate && heldMandate ? firstMandateRecord : null;
  const submittedMessages = useMemo(() => new Map(outbox.map((entry) => [entry.id, entry])), [outbox]);
  /* The transcript of a file-only send can contain a generated inbox path.
     Where its submission still supplies the authored text, use that same
     evidence on the page and above it. Older unproven bubbles inherit the
     feed's verdict, as the design's known limits describe. */
  const ownRecord = useCallback((item: FeedSnapshot["items"][number]["item"], sourceId: string): boolean => {
    if (item === mandateRecord) return false;
    const kind = resolveDeliveredItem(item, provenanceLookup).kind;
    if (kind === "voice") return true;
    if (kind !== "user") return false;
    const bound = echoBindings.get(transcriptEchoObservationId({ generation: transcriptGeneration ?? undefined, id: sourceId, text: "" }));
    const entry = bound ? submittedMessages.get(bound) : undefined;
    return entry ? Boolean(entry.text.trim()) : true;
  }, [mandateRecord, provenanceLookup, echoBindings, transcriptGeneration, submittedMessages]);
  const ownBeforePage = useMemo(() => {
    if (!stepsHost || !hiddenLocal) return 0;
    let own = 0;
    for (let index = 0; index < hiddenLocal; index += 1) {
      const { item, anchorKey, key } = feed.items[index]!;
      if (ownRecord(item, anchorKey ?? `key:${key}`)) own += 1;
    }
    return own;
  }, [stepsHost, hiddenLocal, feed.items, ownRecord]);
  const ownSteps = useOwnMessageSteps({
    scroller,
    mount: stepsHost,
    keyRoot: stepsMount?.parentElement ?? null,
    identity: memoryKey && tailPath ? `${memoryKey}\0${tailPath}` : null,
    phone,
    atTail: magnet,
    olderOwn: ownBeforePage,
    olderUnloaded: tail.hasMore,
    operatorWrote: file?.userAuthored === true,
    sendersPending,
    revision: conversationRows,
    markReaderScroll: markUserScroll,
    restoreTail: () => {
      /* The abandoned step no longer needs to reveal more rows. A slow ramp
         must not keep prepending after the tail has been restored. */
      rampTargetRef.current = null;
      if (rampHandleRef.current !== null) {
        if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rampHandleRef.current);
        else clearTimeout(rampHandleRef.current);
        rampHandleRef.current = null;
      }
      /* The history request's upward tag has no gesture behind it. Retiring
         it prevents a late layout scroll from releasing the restored tail. */
      scrollCauseRef.current = { kind: "programmatic" };
      gestureRestPending.current = false;
      readerAnchor.current = null;
      setMagnet(true);
      glue();
    },
    revealOlder: () => revealOlder("explicit"),
  });
  const releaseStep = ownSteps.release;
  useEffect(() => { releaseOwnStep.current = releaseStep; }, [releaseStep]);
  /* The phone lays out every row, so only the heads near the top edge stick. */
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!phone || !el) return;
    const mark = () => stickHeadsNearTop(el);
    /* Rows mounted far above a followed tail change nothing near the edge. */
    if (rampHandleRef.current === null || !magnetRef.current) mark();
    el.addEventListener("scroll", mark, { passive: true });
    return () => el.removeEventListener("scroll", mark);
  }, [phone, rows]);
  const awayFromTail = Boolean(file && feed.items.length && !magnet);
  /* The way back to the tail floats at the feed's bottom right (operator,
     2026-10-11): it takes no row from the transcript. While it shows, the
     feed's last band is clear under it, so the pill keeps one place and
     covers no line, link or control. */
  const wayBack = (
    <button
      className="group pointer-events-auto inline-flex h-11 min-w-11 items-center justify-center px-1 focus-visible:outline-none"
      aria-label={t("feed.backToLive")}
      onClick={jumpToTail}
    >
      <span
        data-feed-jump-pill
        className="tl-down group-focus-visible:ring-2 group-focus-visible:ring-accent/40"
      >
        <ArrowDown aria-hidden />
        {" "}{newCount ? t("feed.newCount", { count: newCount }) : t("feed.down")}
      </span>
    </button>
  );

  return (
    <RawLineProvider value={getRawLine}>
    <MessageProvenanceProvider value={provenanceLookup}>
    <ImageGalleryProvider value={gallery}>
    <FileGrantContext.Provider value={fileGrant}>
    <LocalFilesContext.Provider value={!suppliedTail}>
    <MandateConversationContext.Provider value={memoryKey}>
    <SpeechScope.Provider value={file?.path ?? null}>
    <TimelineContext.Provider value={surface}>
    <DiagramFrameScope scope={file?.path ?? ""}>
    <div className="flex min-h-0 flex-1 flex-col">
    <AgentMemoryCapNote cap={file?.memoryCap ?? launch?.memoryCap} />
    <div className="relative flex min-h-0 flex-1 flex-col bg-canvas">
      {awayFromTail ? (
        <div data-feed-jump-strip className="pointer-events-none absolute bottom-0 right-2 z-20 flex">
          {wayBack}
        </div>
      ) : null}
      <div
        ref={scroller}
        /* Stable geometry hook (issue #419): the chat-first viewport-budget
           capture measures this scroller's rendered height against the usable
           visual viewport to prove the transcript owns its ≥60% share. */
        data-log-feed-scroller
        // Prepend and resize share the reader's message anchor. Letting the
        // browser independently choose another row causes double restoration.
        // Away from the tail the last band fades out under the way back.
        style={awayFromTail ? FEED_AWAY : FEED_AT_TAIL}
        data-feed-faded={awayFromTail ? "" : undefined}
        data-tail-lines-start={tail.linesStart}
        data-tail-line-count={tail.lines.length}
        className={compact ? "min-h-0 flex-1 overflow-y-auto pb-3" : "min-h-0 flex-1 overflow-y-auto pb-4"}
        onClickCapture={(event) => {
          /* A press in the clear band beside the way back is a press on nothing the reader sees. A key press reports no place. */
          if (awayFromTail && event.detail > 0 && event.clientY > event.currentTarget.getBoundingClientRect().bottom - JUMP_CLEAR_PX) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          /* What a press opens grows under the row that was pressed. */
          const opener = (event.target as Element).closest?.("[aria-expanded], summary");
          /* What stands under a long text closes it: that control stays where it
             was pressed. */
          const anchor = opener?.matches("[data-closes-above][aria-expanded=true]")
            ? closingAnchor(event.currentTarget, opener, `${memoryKey}\0${tailPath}`) : null;
          if (anchor) {
            /* The finger that pressed it did not scroll. */
            scrollCauseRef.current = null;
            markProgrammaticScroll();
            if (!magnetRef.current) { readerAnchor.current = anchor; return; }
            followed.current = null;
            closing.current = distanceFromBottom(event.currentTarget);
            setTimeout(() => { closing.current = null; }, PRESS_SETTLE_MS);
            return;
          }
          if (!magnetRef.current || !opener || opener.closest("[data-live-point], [data-step-menu], [data-operator-delivery]")) return;
          pressed.current = true;
          /* The place as it is now: the field below may have grown since the last row. */
          if (content.current) followed.current = followedPlace(event.currentTarget, content.current, followed.current?.held ?? false);
          setTimeout(() => { pressed.current = false; }, PRESS_SETTLE_MS);
        }}
        onWheelCapture={(event) => {
          if (event.deltaY) markUserScroll(event.deltaY);
        }}
        onPointerDownCapture={(event) => {
          if (event.button === 0 && pointerHitsVerticalScrollbar(event.currentTarget, event.clientX)) {
            scrollbarPointerRef.current = { fromBottom: distanceFromBottom(event.currentTarget) };
            scrollCauseRef.current = null;
          }
        }}
        onTouchStartCapture={(event) => {
          const touch = event.touches[0];
          feedTouchRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
          markUserScroll(null);
        }}
        onTouchMoveCapture={(event) => {
          const touch = event.touches[0];
          const previous = feedTouchRef.current;
          if (!touch || !previous) return;
          const deltaX = previous.x - touch.clientX;
          const deltaY = previous.y - touch.clientY;
          feedTouchRef.current = { x: touch.clientX, y: touch.clientY };
          if (Math.abs(deltaY) > Math.abs(deltaX)) markUserScroll(deltaY);
        }}
        onTouchEndCapture={() => {
          feedTouchRef.current = null;
        }}
        onTouchCancelCapture={() => { feedTouchRef.current = null; }}
        onKeyDownCapture={(event) => {
          if (isOwnMessageStepKey(event)) return;
          if (["ArrowUp", "Home", "PageUp"].includes(event.key)) markUserScroll(-1);
          else if (["ArrowDown", "End", "PageDown"].includes(event.key)) markUserScroll(1);
          else if ([" ", "Spacebar"].includes(event.key)) markUserScroll(event.shiftKey ? -1 : 1);
        }}
        onScrollEnd={(event) => settleGestureRest(event.currentTarget)}
        onScroll={(event) => {
          const el = event.currentTarget;
          const fromBottom = distanceFromBottom(el);
          const atBottom = fromBottom <= 50;
          const pendingCause = scrollCauseRef.current;
          const scrollbarPointer = scrollbarPointerRef.current;
          const cause: ScrollCause | null = scrollbarPointer && pendingCause?.kind !== "programmatic"
            ? { kind: "user", fromBottom: scrollbarPointer.fromBottom, direction: null }
            : pendingCause;
          const userDelta = cause?.kind === "user" ? fromBottom - cause.fromBottom : 0;
          const userInitiated = cause?.kind === "user"
            && userDelta !== 0
            && (cause.direction === null || Math.sign(userDelta) === -cause.direction);
          const userReleasedMagnet = userInitiated && userDelta > 0;
          const userReturnedToBottom = atBottom && userInitiated && userDelta < 0;
          /* A concurrent glue can emit its own scroll at the bottom before the
             wheel's upward scroll. Keep a zero-movement user tag for that next
             event; an opposite movement proves the tag did not cause it. A
             scrollbar press keeps its separate moving baseline until release. */
          if (scrollbarPointer) scrollbarPointer.fromBottom = fromBottom;
          if (scrollbarPointer || cause?.kind !== "user" || userDelta !== 0) scrollCauseRef.current = null;
          const settling = nowMs() - glueAtRef.current < GLUE_SETTLE_MS;
          const glueOwnScroll = glueScrollPendingRef.current;
          glueScrollPendingRef.current = false;
          if (!settling || userInitiated) pendingRestoreRef.current = null;
          if (userReturnedToBottom && !magnetRef.current) {
            followed.current = content.current && followedPlace(el, content.current, true);
            setMagnet(true);
          }
          else if ((userReleasedMagnet || !atBottom) && magnetRef.current) {
            /* Off-bottom right after a programmatic glue is layout settling
               (initial row windows, pane resizes during a scheme
               reshuffle) — hold the magnet and glue again. A preceding input
               event identifies an operator release inside the same window.
               A glue's own scroll event holds it whenever it arrives: a busy
               page delivers it past the window, after rows that landed
               above have left the offset short of the tail. */
            if ((settling || glueOwnScroll) && !userInitiated) glue();
            else setMagnet(false);
          }
          if (scrollKey && file && (!settling || userInitiated)) {
            rememberScroll(scrollKey, {
              magnet: magnetRef.current,
              fromBottom,
              anchor: magnetRef.current ? null : viewportAnchor(el, tailPath ?? file.path),
            });
          }
          scrollSeqRef.current += 1;
          const ownTop = ownTopRef.current;
          ownTopRef.current = null;
          if (magnetRef.current) readerAnchor.current = null;
          /* Rows can grow between the feed's own write and this event: a place
             read again here would take that growth for the reader's choice. */
          else if (cause?.kind !== "programmatic" && el.scrollTop !== ownTop) readerAnchor.current = readerAnchorAt(el, `${memoryKey}\0${tailPath}`);
          else if (ownTop !== null && readerAnchor.current) {
            /* The feed's own write is already in the anchor; whatever else
               moved the offset is the reader's momentum, so the anchor moves
               with it instead of reading it back as drift. */
            const travel = el.scrollTop - ownTop;
            if (travel) readerAnchor.current = anchorAfterTravel(readerAnchor.current, travel);
          }
          if (!magnetRef.current) {
            const row = readerAnchor.current?.row;
            const last = rowsRef.current.findLast((candidate) => candidate.kind === "block");
            const inside = row?.dataset.feedKind === "block" && row.getBoundingClientRect().top < el.getBoundingClientRect().top - 1 ? row.dataset.rowKey ?? null : null;
            /* Only the block still drawn in full has something to hold open. */
            setReaderIn((held) => inside !== null && (inside === held || (last?.kind === "block" && last.open && last.key === inside)) ? inside : null);
            /* The blank a fold left goes once the reader scrolled past it. */
            const spacer = tailSpacer.current;
            if (spacer && Number.parseFloat(spacer.style.height) > 0 && content.current
              && el.scrollTop + el.clientHeight <= contentEnd(el, content.current)) spacer.style.height = "0px";
          }
          if (!tail.loadingOlder && !tail.loading) {
            if (el.scrollTop < 120 && canRevealOlder) revealOlder();
            else if (el.scrollTop < el.clientHeight * PREFETCH_SCREENS) prefetchOlder();
          }
        }}
      >
      <PrependViewport scroller={scroller} identity={`${memoryKey}\0${tailPath}`}
        prependGen={tail.prependGen} visibleCount={visibleCount} following={magnetRef}
        readerAnchor={readerAnchor} onRestore={(el) => {
          markProgrammaticScroll();
          ownTopRef.current = el.scrollTop;
        }}>
      <div
        ref={content}
        /* Whether this feed has settled, readable off the page: a surface that
           proves an arrival structurally (#1695) waits for rows, or for the
           empty state an empty transcript settles on. A read that failed is
           neither: it says `error`, and nothing arrives on it. */
        data-feed-state={feedState}
        data-feed-arrived={feedArrived ? "" : undefined}
        onAnimationEnd={(event) => {
          if (event.animationName === "feed-enter") (event.target as Element).removeAttribute("data-feed-enter");
        }}
        className="tl"
        data-phone={phone ? "" : undefined}
      >
        {!file ? (
          <div className="mt-[20vh] text-center text-muted">{t("feed.pickLog")}</div>
        ) : (
          <>
            {compact && canRevealOlder ? (
              <button
                className="mb-2 flex w-full items-center justify-center gap-1.5 rounded-control border border-dashed border-border bg-sunken px-2 py-1 text-label font-semibold text-muted [@media(pointer:coarse)]:min-h-11 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                disabled={tail.loadingOlder}
                onClick={() => revealOlder("explicit")}
              >
                {tail.loadingOlder ? (
                  t("common.loading")
                ) : (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden /> {t("feed.showEarlier")}
                  </>
                )}
              </button>
            ) : null}
            {!compact && canRevealOlder && feed.items.length ? (
              <button
                className="mb-3 flex w-full items-center justify-center gap-1.5 rounded-control border border-dashed border-border bg-sunken px-3 py-1.5 text-ui font-semibold text-muted [@media(pointer:coarse)]:min-h-11 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                disabled={tail.loadingOlder}
                onClick={() => revealOlder("explicit")}
              >
                {tail.loadingOlder
                  ? t("common.loading")
                  : hiddenLocal
                    ? t("feed.showEarlierHidden", { count: hiddenLocal })
                    : t("feed.loadEarlier")}
              </button>
            ) : null}
            {!compact && !canRevealOlder && feed.items.length ? (
              <div className="mb-3 text-center text-[11px] text-muted">{t("feed.startOfConvo")}</div>
            ) : null}
            {compact ? null : <TaskHeader file={file} />}
            {suppliedTail ? <SuppliedNotice notice={notice} at="start" /> : null}
            {/* ONE list: the transcript's rows and the operator's own submitted
                rows are siblings in the same parent, reconciled by one set of
                keys. That is what lets a message the operator sent keep its DOM
                node when the transcript's own record of it arrives — React can
                only preserve a node across a change of source if the node stays
                in the same keyed position of the same list. Splitting them, as
                a transcript list plus a separate outbox section, is exactly how
                the message used to be re-created under the reader. */}
            {rows.map((row, index) => {
              const item = row.kind === "item" ? row.item : null;
              const from = item ? sources.get(item.key)?.row : undefined;
              if (item?.kind === "place") {
                if (from?.kind === "deputy") return <DeputyBlock key={row.key} deputy={from.deputy} engine={file.engine as FeedEngine} readOnly={readOnly} />;
                const chips = launchSettled ? null : <LaunchChips launch={launch!} onRetry={readOnly ? undefined : onLaunchRetry} />;
                return (
                  <div key="launch">
                    {mandateCard ? <Point tone="agent"><div className="tl-card"><MandateCard item={{ kind: "mandate", ts: mandateCard.ts, text: mandateCard.text, mandate: mandateCard.mandate }} /></div></Point> : null}
                    {chips ? <Point>{chips}</Point> : null}
                  </div>
                );
              }
              if (item?.kind === "message" && from?.kind === "message") {
                /* The operator's own message, in the one shape it ever has.
                   `entry` is the local submission while it is unresolved,
                   `canonical` the transcript's record once it lands; a row can
                   hold either or both and never changes component, key or
                   position as it moves between them. */
                return (
                  <div
                    key={row.key}
                    data-feed-key={from.anchorKey ?? undefined}
                    data-row-key={row.key}
                    data-feed-kind="user"
                    /* Attachment-only submissions draw a generated caption;
                       only words the operator sent make this row a step. */
                    data-own-message={(from.entry ? from.entry.text.trim() : from.canonical?.text.trim()) ? "" : undefined}
                    className={rowsSkipOffscreen ? "feed-cv" : undefined}
                  >
                    <GalleryOwnerProvider value={recordOf(item)}>
                    <OperatorMessageRow
                      conversationId={from.entry?.launchOwned ? undefined : receiptConversation}
                      submissionId={row.key.slice("msg:".length)}
                      menuScope={memoryKey ?? undefined}
                      entry={from.entry}
                      canonical={from.canonical}
                      at={item.sentAt ?? item.at}
                      pictures={item.pictures.length || item.files.length ? [...item.pictures, ...item.files] : undefined}
                      switchHold={outboxSwitchHold}
                      session={outboxSession}
                      actions={readOnly ? undefined : outboxActions}
                      readOnly={readOnly}
                    />
                    </GalleryOwnerProvider>
                  </div>
                );
              }
              const record = from?.kind === "item" ? from : undefined;
              const ask = resumed.get(index);
              const drawn = (
                <TimelineRow
                  key={row.key}
                  row={row}
                  opened={openedIn(row, openedSteps)}
                  held={!magnet && readerIn === row.key}
                  {...parts.get(row.key)}
                  resumesAsk={item?.kind === "answer" ? ask : undefined}
                  speakText={record && !record.live ? record.speakText : undefined}
                  speechId={record && !record.live ? record.speechId : undefined}
                  speechIndex={record && !record.live ? record.speechIndex : undefined}
                  speechOffset={record && !record.live ? record.speakOffset : undefined}
                  liveId={record?.live ? record.live.itemId ?? "" : undefined}
                  sourceId={record && "sourceId" in record.item ? record.item.sourceId : undefined}
                  own={Boolean(record && !record.live && ownRecord(record.record.item, record.anchorKey ?? `key:${record.key}`))}
                  /* Session-stable keys: a row keeps its DOM node while the
                     window slides, and an older page prepended to it. On the
                     phone rows keep their measured heights: a guessed intrinsic
                     height invalidates the prepend snapshot, then shifts the
                     reader again as those rows enter the viewport. Elsewhere
                     off-screen rows skip layout and paint; their text stays
                     findable and copyable. */
                  className={rowsSkipOffscreen ? "feed-cv" : undefined}
                />
              );
              if (ask !== undefined && item?.kind !== "answer") return (
                <Fragment key={row.key}><SeatSpeakerLine ask={ask} />{drawn}</Fragment>
              );
              /* The first delivery keeps the launch's conversation identity;
                 later mandates in the same transcript have their own row. */
              if (item?.kind === "card" && item.card.kind === "mandate" && memoryKey && record?.key !== "held-mandate"
                && !(tail.linesStart <= 0 && !tail.hasMore && record?.key === firstMandateEntry?.key)) return (
                <MandateConversationContext.Provider key={row.key} value={`${memoryKey}\0${record?.key ?? row.key}`}>{drawn}</MandateConversationContext.Provider>
              );
              return drawn;
            })}
            {/* The operator's messages whose delivery nobody could confirm and
                that have no row above, published by this conversation's
                composer: each with the bubble's indicator and its menu
                (variant 1, 2026-12-19). A read-only feed offers no actions,
                so it leaves them to the composer. */}
            <UnconfirmedMessageRows conversation={readOnly ? null : memoryKey ?? null} />
            {/* The queue's one live region, kept when the rows joined the
                transcript's list: three states to announce, announced once
                each, instead of every bubble competing for the same channel.
                Visually nothing — the message's own row IS the visible
                status. */}
            {outboxAnnouncements.length ? (
              <div data-outbox aria-label={t("outbox.queueAria")} role="log" aria-live="polite" className="sr-only">
                {outboxAnnouncements.map((announcement) => (
                  <span key={announcement.id} data-outbox-live={announcement.id}>{announcement.status}</span>
                ))}
              </div>
            ) : null}
            {feed.items.length || windowTail ? null : tail.loading ? (
              /* Nothing cached yet (#2071): the feed's shape, bottom-anchored,
                 instead of the word «Loading…». A tail read before paints at
                 once from `logTailStore` and never reaches this branch. */
              <FeedSkeleton className="min-h-[40vh]" />
            ) : suppliedTail && (tail.error || notice) ? null : (
              /* Above: whoever supplies the lines says why there are none, once, in its own words. */
              <div className="mt-[14vh] text-center text-muted">
                {tail.loading
                  ? t("common.loadingCap")
                  : tail.error
                    ? t("feed.readFailed", { error: tail.error })
                    : tail.size === 0 && !tail.hasMore
                    ? t("feed.noOutput")
                    : feed.hiddenServiceCount
                      ? t("feed.onlyService", { count: feed.hiddenServiceCount })
                      : t("feed.empty")}
                {!tail.loading && (file.cmdDesc || file.cmd) ? (
                  <div className="mx-auto mt-3 max-w-[560px]">
                    {file.cmdDesc ? <div className="text-[12.5px] font-semibold text-primary">{file.cmdDesc}</div> : null}
                    {file.cmd ? (
                      <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-words rounded-[10px] border border-border bg-canvas px-3 py-2 text-left font-mono text-[11.5px] text-primary">
                        {file.cmd}
                      </pre>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
            {suppliedTail ? <SuppliedNotice notice={notice} at="end" /> : null}
            {/* Held while a compact feed loads: the card sits under the rows, so
                it would be drawn below the skeleton and step up to the
                transcript's end when the read lands. It arrives with the rows,
                already where it rests. */}
            {readOnly || (compact && feedState === "loading") ? null : <ConversationAttention file={file} />}
            {feed.items.length && !file.pendingQuestion && !file.waitingInput && endedQuestion ? (
              <Point tone="small"><div className="tl-line">{endedQuestion}</div></Point>
            ) : null}
            {!stale && (feed.items.length || windowTail) ? (
              <LivePoint key={memoryKey} file={file} running={turnRuns} step={stepOf(rows)}
                ended={file.activity !== "recent" ? null : isAwaitingUser(file) ? "done" : isSubagent(file) && file.proc !== "running" ? "returned" : null} />
            ) : null}
          </>
        )}
        </div>
      </PrependViewport>
      <div ref={tailSpacer} aria-hidden data-feed-tail-spacer className="h-0" />
      </div>
    </div>
    {ownSteps.shown && stepsHost ? createPortal(
      inComposer ? <OwnMessageStepControl steps={ownSteps} phone={phone} /> : <OwnMessageStepRow steps={ownSteps} phone={phone} />,
      stepsHost,
    ) : null}
    </div>
    </DiagramFrameScope>
    </TimelineContext.Provider>
    </SpeechScope.Provider>
    </MandateConversationContext.Provider>
    </LocalFilesContext.Provider>
    </FileGrantContext.Provider>
    </ImageGalleryProvider>
    </MessageProvenanceProvider>
    </RawLineProvider>
  );
}
