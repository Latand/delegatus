"use client";

import { ArrowUpRight, ChartGantt, ChevronLeft, ChevronRight, Flag, Minus, Plus } from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { BAR_CONTROL, BAR_OUTLINED, BAR_PRESSED } from "@/components/ProjectBar";
import { useLocale } from "@/lib/i18n";
import { projectTaskTimelines, type TaskTimeline, type TimelineAttempt, type TimelineMember } from "@/lib/board/taskTimeline";
import { attemptWork, attemptWorkWindows, mergeWorkWindows } from "@/lib/board/attemptWork";
import { HOUR, LOUD_SLIPS, anchorShift, attemptSegment, clipSpan, compareTimelineRows, dueMark, lateDuration, localDays, pageTo, startWords, tickOrigin, timelineDuration, timelineWindow, workSegments, type DueMark } from "@/lib/board/taskTimelineView";
import { formatDue } from "@/lib/tasks/helpers";
import { timelineGroup, type KanbanCard, type TimelineGroup } from "./kanbanModel";
import { DONE_TASK_BOARD_RETENTION_MS } from "@/lib/tasks/boardVisibility";
import { roleNameById } from "@/components/builderCopy";
import type { Pipeline, PipelineRoleId } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import { STAGE_TONES, stageDisplayName, type StageChipState } from "@/components/pipelines/pipelineModel";
import { StageGlyph } from "./StageGlyph";
import { stoppedLanesText } from "@/components/pipelines/stoppedAge";
import { useAttemptWork, loadChartWork, type WorkLoader, type WantedWork } from "./useAttemptWork";
import { TIMELINE_HOURS, earlierKey, earlierOpen, groupKey, groupOpen, timelineExpanded, type TimelinePreference } from "./boardTimelineStore";

const STILL_LONG_DAYS = DONE_TASK_BOARD_RETENTION_MS / 86_400_000;
/** The width of the return control at the axis's right edge; the CSS reads it as `--bt-back`. */
const BACK_WIDTH = 104;
/** The room a flag's head needs to the right of its pole. */
const FLAG_HEAD = 6;
// The phone's due words keep the label's own inset from the screen edge.
const DUE_INSET = 12;
const chipState = (attempt: TimelineAttempt): StageChipState => attempt.state === "spawning" || attempt.stopped
  || !attempt.live && ["running", "reviewing", "committing"].includes(attempt.state) ? "pending" : attempt.state;
// Offsets inside a row, from its top, where no text line is cut in two.
function lineCuts(row: HTMLElement, height: number): number[] {
  const top = row.getBoundingClientRect().top;
  const lines: [number, number][] = [];
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) if (rect.height) lines.push([rect.top - top, rect.bottom - top]);
  }
  const edges = new Set(lines.flat());
  return [...edges].filter(edge => edge > 0.5 && edge < height - 0.5 && lines.every(([start, end]) => edge <= start + 0.5 || edge >= end - 0.5)).sort((a, b) => a - b);
}
const ZOOM_BUTTON = "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-transparent text-secondary transition-colors hover:border-border hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:text-muted disabled:hover:border-transparent";

interface ChartRow { card: KanbanCard; task: TaskTimeline; group: TimelineGroup }

export function BoardTimelineToggle({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  const { t } = useLocale();
  return <button type="button" data-board-timeline-toggle="" data-bar-control="" aria-pressed={active} aria-label={t("timeline.title")} title={t("timeline.title")}
    className={`${BAR_CONTROL} ${active ? BAR_PRESSED : BAR_OUTLINED}`} onClick={onToggle}>
    <ChartGantt className="h-[15px] w-[15px] shrink-0" aria-hidden /><span data-fit-label="">{t("timeline.title")}</span>
  </button>;
}

/** What a stage row records of the conversation it ran in; the board's own open-conversation action takes it. */
export interface AttemptConversation { conversationId: string | null; agentPath: string | null }

export function BoardTimeline({ project, cards, pipelines, members, nowMs, preference, onPreference, phone = false, onOpenConversation, loadWork = loadChartWork }: {
  project: string; cards: readonly KanbanCard[]; pipelines: readonly Pipeline[]; nowMs: number;
  members?: readonly TimelineMember[];
  preference: TimelinePreference; onPreference: (patch: Partial<TimelinePreference>) => void; phone?: boolean;
  /** Opens the conversation of a stage row, the way a stage chip on a card does. A row without one is not a control. */
  onOpenConversation?: (target: AttemptConversation) => void;
  /** Reads the turn windows behind the chart's working time and each task's first start; replaceable for tests. */
  loadWork?: WorkLoader;
}) {
  const { t, locale } = useLocale();
  const tasks = useMemo(() => cards.flatMap(card => card.task ? [card.task] : []), [cards]);
  const projection = useMemo(() => projectTaskTimelines({ project, tasks, pipelines, members, nowMs }), [project, tasks, pipelines, members, nowMs]);
  const tasksById = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks]);
  const pipelinesById = useMemo(() => new Map(pipelines.map(pipeline => [pipeline.id, pipeline])), [pipelines]);
  // One row per chart task, grouped by the kanban's own rules (`timelineGroup`),
  // and ordered inside a group by due date. A card with a working agent always
  // has a row, even when the projection found no lane or turn for it.
  const chartRows = useMemo(() => {
    const projected = new Map(projection.tasks.map(task => [task.taskId, task]));
    const list: ChartRow[] = [];
    for (const card of cards) {
      if (!card.task) continue;
      const group = timelineGroup(card, nowMs);
      let timeline = projected.get(card.task.id);
      if (!timeline) {
        // A finished task and another project's task never enter the chart, whatever they hold.
        if (group !== "working" || card.task.status === "done" || card.task.project !== project) continue;
        timeline = { taskId: card.task.id, project, createdAtMs: null, startedAtMs: null, endAtMs: nowMs, live: true, pipelines: [], agents: [] };
      }
      list.push({ card, task: timeline, group });
    }
    return list;
  }, [cards, projection, nowMs, project]);
  const hasRows = chartRows.length > 0;
  const [paged, setPaged] = useState<{ key: string; end: number } | null>(null);
  const pageKey = `${project}:${preference.hours}`;
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const previousTop = useRef(0);
  // A finger, wheel, key or scrollbar drag is moving the chart. While it is, the
  // component writes neither the viewport height nor scrollTop; what a layout
  // change asked for meanwhile waits in `pending` until the movement is over.
  const gesture = useRef({ active: false, held: false, moved: false, placed: false, pending: "" as "" | "soft" | "force", timer: 0 as ReturnType<typeof setTimeout> | 0 });
  // The chart's own width, and the width the rows can use (its scroller, less a scrollbar).
  const [width, setWidth] = useState(0);
  const [viewport, setViewport] = useState(0);
  const labelWidth = phone ? 0 : Math.min(380, Math.max(120, Math.round(width * 0.45)));
  // Whole-row stops of the chart: where a row (or, for a row taller than the
  // viewport, a text line) starts, measured from the bottom of the pinned axis.
  const measureRows = useCallback(() => {
    const element = scroll.current, container = root.current;
    if (!element || !container) return null;
    const rows = [...element.querySelectorAll<HTMLElement>(".bt-row")];
    if (!rows.length) return null;
    const axis = element.querySelector<HTMLElement>(".bt-axis")!.offsetHeight;
    const scrollbar = element.offsetHeight - element.clientHeight;
    const available = container.clientHeight - container.querySelector<HTMLElement>(".bt-head")!.offsetHeight - axis - scrollbar;
    // A row that fits is one snap unit. A row taller than the viewport is cut
    // only between its text lines, so no line is clipped at either scroll edge.
    const heights: number[] = [];
    for (const row of rows) {
      const height = row.getBoundingClientRect().height;
      if (height <= available) { heights.push(height); continue; }
      let previous = 0;
      for (const cut of lineCuts(row, height)) { heights.push(cut - previous); previous = cut; }
      heights.push(height - previous);
    }
    const offsets: number[] = [];
    let total = 0;
    for (const height of heights) { offsets.push(total); total += height; }
    return { element, axis, scrollbar, available, heights, offsets };
  }, []);
  // Size the scrolling viewport to complete rows, without changing a row's
  // text or height, and put the chart on a row edge. It runs when the layout
  // changes (open, resize, expand, scale) and when the chart is moved from
  // script; never while a person is scrolling (see `fit`).
  const fitRows = useCallback(() => {
    const measured = measureRows();
    if (!measured) return;
    const { element, available, heights, offsets } = measured;
    gesture.current.placed = false;
    const atEnd = element.scrollTop > 0 && element.scrollTop + element.clientHeight >= element.scrollHeight - 1;
    let first = offsets.findIndex(offset => offset >= element.scrollTop - 1);
    if (first < 0) first = heights.length - 1;
    if (element.scrollTop < previousTop.current && offsets[first]! > element.scrollTop + 1) first = Math.max(0, first - 1);
    let used = 0;
    if (atEnd) {
      first = heights.length;
      while (first > 0 && used + heights[first - 1]! <= available) used += heights[--first]!;
    } else {
      for (let index = first; index < heights.length && used + heights[index]! <= available; index++) used += heights[index]!;
    }
    // The scroller always fills the section. The part of the viewport that holds no whole row is covered by the sticky curtain
    // (`.bt-rest`), so a finger on that strip still scrolls the list, and the list's height never changes during a gesture.
    if (!used || first >= heights.length) {
      element.style.setProperty("--bt-rest", "0px");
      previousTop.current = element.scrollTop;
      return;
    }
    element.style.setProperty("--bt-rest", `${Math.max(0, available - used)}px`);
    element.scrollTop = offsets[first]!;
    previousTop.current = element.scrollTop;
  }, [measureRows]);
  // `force` is a layout change that owes whole rows even over a scrolled
  // position; without it a data refresh or a horizontal pan leaves a position
  // the person chose alone. During a gesture either one waits.
  const fit = useCallback((force: boolean) => {
    const state = gesture.current;
    if (state.active) { if (force || !state.pending) state.pending = force ? "force" : "soft"; return; }
    if (!force && state.placed) return;
    fitRows();
  }, [fitRows]);
  const endGesture = useCallback(() => {
    const state = gesture.current;
    if (state.timer) clearTimeout(state.timer);
    state.active = false; state.held = false; state.timer = 0;
    const pending = state.pending; state.pending = "";
    if (pending === "force" || pending === "soft" && !state.placed) fitRows();
  }, [fitRows]);
  // The movement is over 200 ms after the last scroll or input event with nothing held down. A held finger or button
  // has no deadline: a rest of any length is still a gesture, and only a release event ends it.
  const keepGesture = useCallback(() => {
    const state = gesture.current;
    state.active = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = state.held ? 0 : setTimeout(endGesture, 200);
  }, [endGesture]);
  const press = useCallback(() => { gesture.current.held = true; gesture.current.moved = false; keepGesture(); }, [keepGesture]);
  const keyStep = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    const down = event.key === "ArrowDown";
    if (!down && event.key !== "ArrowUp" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) { if (event.key.startsWith("Arrow") || event.key.startsWith("Page") || event.key === "Home" || event.key === "End" || event.key === " ") keepGesture(); return; }
    // Arrow keys move one row (or one text line of a very tall row) at a time.
    const measured = measureRows();
    if (!measured) return;
    event.preventDefault();
    const { element, offsets } = measured;
    const target = down ? offsets.find(offset => offset > element.scrollTop + 1) : offsets.findLast(offset => offset < element.scrollTop - 1);
    keepGesture();
    element.scrollTop = Math.max(0, Math.min(target ?? (down ? element.scrollHeight : 0), element.scrollHeight - element.clientHeight));
  }, [keepGesture, measureRows]);
  useEffect(() => {
    const state = gesture.current;
    const release = (event: Event) => {
      if (!state.active) return;
      // The browser cancels a touch pointer once it takes over the scrolling; the finger is still down until `touchend`.
      if (event.type === "pointercancel") { state.moved = true; return; }
      if (event.type === "touchend" && (event as TouchEvent).touches.length) return;
      state.held = false;
      if (state.moved) keepGesture(); else endGesture();
    };
    const events = ["pointerup", "pointercancel", "touchend", "touchcancel", "mouseup", "blur"] as const;
    for (const type of events) window.addEventListener(type, release, { passive: true });
    // A page that goes to the background releases whatever was held, as its touch events may never arrive.
    const hidden = (event: Event) => { if (document.visibilityState === "hidden") release(event); };
    document.addEventListener("visibilitychange", hidden, { passive: true });
    return () => {
      for (const type of events) window.removeEventListener(type, release);
      document.removeEventListener("visibilitychange", hidden);
      if (state.timer) clearTimeout(state.timer);
    };
  }, [keepGesture, endGesture]);
  // With the seat's panel open the chart sits in the scrolling page (`.kb-page`) and keeps its minimum height, so the wheel over its rows
  // scrolls the page down first, until the chart's bottom is in view, and the list after that. Scrolling up never chains to the page
  // (`overscroll-behavior-y: contain` stays). The listener is native because React registers `onWheel` as passive.
  useEffect(() => {
    const list = scroll.current, container = root.current;
    if (!list || !container) return;
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.deltaY <= 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const page = container.closest<HTMLElement>(".kb-page");
      if (!page) return;
      const room = page.scrollHeight - page.clientHeight - page.scrollTop;
      const need = container.getBoundingClientRect().bottom - page.getBoundingClientRect().bottom;
      if (need <= 0.5 || room <= 0.5) return;
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * page.clientHeight : event.deltaY;
      const step = Math.min(delta, need, room);
      event.preventDefault();
      page.scrollTop += step;
      if (delta - step > 0) { keepGesture(); list.scrollTop += delta - step; }
    };
    list.addEventListener("wheel", onWheel, { passive: false });
    return () => list.removeEventListener("wheel", onWheel);
  }, [hasRows, keepGesture]);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => { setWidth(element.clientWidth); setViewport(scroll.current?.clientWidth ?? element.clientWidth); fit(true); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [fit, hasRows]);
  useLayoutEffect(() => fit(true), [fit, preference.expanded, preference.hours, width, viewport, locale]);
  // A data refresh re-fits a chart nobody has scrolled, and leaves a scrolled one where it is.
  useLayoutEffect(() => fit(false), [fit, cards, pipelines]);
  const laneWidth = Math.max(120, viewport - labelWidth);
  const view = timelineWindow(nowMs, preference.hours, paged && paged.key === pageKey ? paged.end : null);
  const pxPerMs = laneWidth / (preference.hours * HOUR);
  const nowX = (nowMs - view.start) * pxPerMs;
  const intl = locale === "uk" ? "uk-UA" : "en-GB";
  const time = (ms: number) => new Intl.DateTimeFormat(intl, { hour: "2-digit", minute: "2-digit", hour12: false }).format(ms);
  const date = (ms: number) => new Intl.DateTimeFormat(intl, { day: "numeric", month: "short" }).format(ms);
  const duration = (start: number | null, end: number | null) => start === null || end === null ? t("timeline.unknownTime") : timelineDuration(end - start, locale, t);
  const name = (attempt: TimelineAttempt) => {
    const stage = attempt.pipelineId ? pipelinesById.get(attempt.pipelineId)?.stages.find(stage => stage.id === attempt.stageId) : null;
    const title = stage ? stageDisplayName(t, { ...stage, role: attempt.roleId ? { roleId: attempt.roleId as PipelineRoleId } : stage.role })
      : attempt.roleId ? roleNameById(t, attempt.roleId) : attempt.pipelineId ? attempt.stageId : t("dash.agent");
    return `${title}${attempt.attempt > 1 ? ` ${attempt.attempt}` : ""}`;
  };
  const stateWord = (attempt: TimelineAttempt) => attempt.stopped ? t("timeline.stopped")
    : !attempt.live && ["running", "reviewing", "committing"].includes(attempt.state)
      ? t(attempt.activity === "idle" ? "timeline.idle" : "timeline.activityUnknown")
      : attempt.state === "reviewing" ? t("timeline.reviewing") : t(`kanban.graphState.${chipState(attempt)}`);
  const elapsed = (start: number | null, end: number | null) => t("timeline.elapsed", { duration: duration(start, end) });
  // A task's start in words that do not depend on the window, with how long it has been open.
  const since = (start: number | null, end: number | null) => start === null ? t("timeline.startUnknown") : end === null ? elapsed(null, null)
    : t("timeline.since", { start: startWords(start, nowMs, locale), duration: duration(start, end) });
  const attemptIdentity = (attempt: TimelineAttempt) => attempt.conversationId || attempt.agentPath || null;
  const turnDuration = (attempt: TimelineAttempt) => attempt.observedTurn
    ? t("timeline.lastTurn", { duration: duration(attempt.observedTurn.startedAtMs, attempt.observedTurn.endAtMs) })
    : t("timeline.workUnknown");
  // The agent's own working time: the turn windows of its transcript, clipped to the attempt. Until the first read answers it says so,
  // and when the transcript cannot be read it falls back to the one observed turn, labelled as such, or to «unknown».
  const workOf = (attempt: TimelineAttempt) => {
    const identity = attemptIdentity(attempt);
    const read = identity ? workReads.get(identity) : undefined;
    return { read, work: attemptWork(attempt, read?.work, nowMs), pending: !!identity && !read };
  };
  const workText = (attempt: TimelineAttempt) => {
    const { work, pending } = workOf(attempt);
    return work.kind === "known" ? t("timeline.worked", { duration: timelineDuration(work.ms, locale, t) })
      : pending ? t("timeline.workLoading") : turnDuration(attempt);
  };
  const tone = (attempt: TimelineAttempt) => STAGE_TONES[chipState(attempt)];
  // Engine identity stays constant when an attempt's outcome changes.
  const agentColor = (attempt: TimelineAttempt) => attempt.engine === "claude" ? "var(--color-claude)"
    : attempt.engine === "codex" ? "var(--color-codex)" : attempt.engine === "openclaw" ? "var(--color-openclaw)" : "var(--color-secondary)";
  const x = (ms: number) => (ms - view.start) * pxPerMs;
  const bar = (start: number | null, end: number | null): CSSProperties | null => {
    if (start === null || end === null || end < start || start > nowMs) return null;
    return clipSpan(start, Math.min(end, nowMs), view, laneWidth);
  };
  // The live mark is a fixed number of pixels wide, its right edge on the now line; it never stands for a span of time.
  const liveMark = (at: number) => at >= 0 && at <= laneWidth ? { width: phone ? 8 : 10, left: at - (phone ? 8 : 10) } : null;
  // A stage that ended before the window's left edge offers to page the window back to it.
  const hiddenBefore = (attempt: TimelineAttempt) => attempt.startedAtMs !== null && attempt.endAtMs !== null && attempt.endAtMs >= attempt.startedAtMs && attempt.startedAtMs <= nowMs
    && Math.min(attempt.endAtMs, nowMs) < view.start;
  const groupsOf = (list: readonly ChartRow[], which: TimelineGroup) => list.filter(row => row.group === which);
  const needsOpen = groupOpen(preference, "needs-you"), stillOpen = groupOpen(preference, "still"), longOpen = groupOpen(preference, "still-long");
  // What is on screen decides what is read: the order inside a group comes after the reads, so it can use each task's first start.
  const shownForWork = [...groupsOf(chartRows, "working"), ...(needsOpen ? groupsOf(chartRows, "needs-you") : []),
    ...(stillOpen ? [...groupsOf(chartRows, "still"), ...(longOpen ? groupsOf(chartRows, "still-long") : [])] : [])];
  const attemptsOf = (row: ChartRow) => [...row.task.pipelines.flatMap(pipeline => pipeline.attempts), ...row.task.agents];
  // The working time of every attempt a collapsed row draws in the window, and of every attempt of an open row, is read from its
  // transcript; so is each shown task's first start. Closed groups and tasks beyond the window cost nothing.
  const inWindow = (attempt: TimelineAttempt) => (attempt.startedAtMs === null ? attempt.live : attempt.startedAtMs <= view.end)
    && (attempt.endAtMs ?? nowMs) >= view.start;
  const wanted: WantedWork[] = shownForWork.flatMap(row => {
    const open = timelineExpanded(preference, row.task.taskId);
    return attemptsOf(row).flatMap(attempt => {
      const identity = attemptIdentity(attempt);
      return identity && (open || inWindow(attempt)) ? [{ identity, settled: !attempt.live && attempt.endAtMs !== null }] : [];
    });
  });
  const { reads: workReads, starts } = useAttemptWork(wanted, shownForWork.map(row => row.task.taskId), nowMs, loadWork);
  // A task's own first start: a durable record, so it does not move when a lane archives or a member's turn closes. Until the first
  // answer the line starts at the projection's earliest work and the start words are an empty slot.
  const startKnown = (row: ChartRow) => starts.has(row.task.taskId);
  const startOf = (task: TaskTimeline) => starts.get(task.taskId) ?? task.startedAtMs;
  const rows = useMemo(() => [...chartRows].sort((a, b) => compareTimelineRows(
    { dueAt: a.card.task!.dueAt, startMs: starts.get(a.task.taskId) ?? a.task.startedAtMs, id: a.task.taskId },
    { dueAt: b.card.task!.dueAt, startMs: starts.get(b.task.taskId) ?? b.task.startedAtMs, id: b.task.taskId })), [chartRows, starts]);
  const working = groupsOf(rows, "working"), needs = groupsOf(rows, "needs-you"), still = groupsOf(rows, "still"), stillLong = groupsOf(rows, "still-long");
  const shown = [...working, ...(needsOpen ? needs : []), ...(stillOpen ? [...still, ...(longOpen ? stillLong : [])] : [])];
  // A history control above the visible range grows a phone stage row, so the fitted viewport is measured again when the count changes.
  const earlierCount = shown.reduce((count, row) => timelineExpanded(preference, row.task.taskId) && earlierOpen(preference, row.task.taskId)
    ? count + attemptsOf(row).filter(hiddenBefore).length : count, 0);
  // A read that lands rewrites a stage row's words and fill, so the fitted viewport is measured again, without moving a chart someone scrolled.
  useLayoutEffect(() => fit(false), [fit, workReads]);
  useLayoutEffect(() => fit(false), [fit, earlierCount]);
  // Paging back changes which phone stage rows carry the «‹ date» lane, and so their height.
  useLayoutEffect(() => fit(true), [fit, view.paged]);
  const nowLine = nowX >= 0 && nowX <= laneWidth ? <i className="bt-now" style={{ left: nowX }} aria-hidden /> : null;
  const stepHours = [1, 3, 6, 12, 24, 48, 72, 168].find(hours => hours * HOUR * pxPerMs >= 44) ?? 168;
  const ticks = [];
  const origin = tickOrigin(view.start, stepHours);
  for (let ms = origin; ms <= view.end; ms += stepHours * HOUR) ticks.push(ms);
  const days = localDays(view);
  // A day boundary is drawn at local midnight at every scale, stronger than the hour gridlines.
  const midnightLines = days.map(day => x(day.start)).filter(at => at > 0.5 && at < laneWidth - 0.5)
    .map(at => <i className="bt-midnight" data-timeline-midnight="" key={at} style={{ left: at }} aria-hidden />);
  const nowLabelLeft = !view.paged && nowX >= 0 && nowX <= laneWidth ? Math.max(52, Math.min(nowX, laneWidth - 52)) : null;
  const scaleIndex = TIMELINE_HOURS.indexOf(preference.hours as typeof TIMELINE_HOURS[number]);
  const scaleWord = preference.hours === 168 ? t("timeline.week") : preference.hours >= 24 ? t("timeline.days", { count: preference.hours / 24 }) : t("timeline.hours", { count: preference.hours });
  const lane = (children: ReactNode) => <div className="bt-lane" style={{ width: laneWidth, backgroundSize: `${stepHours * HOUR * pxPerMs}px 100%`,
    backgroundPosition: `${(origin - view.start) * pxPerMs}px 0` }}>{midnightLines}{children}{nowLine}</div>;
  const toggleExpanded = (key: string, open: boolean) => onPreference({ expanded: { ...preference.expanded, [key]: !open } });
  // How many of the rows are past their due date, and the greatest lateness among them.
  const overdueIn = (list: readonly ChartRow[]) => list.reduce((found, row) => {
    const mark = row.card.task!.dueAt ? dueMark(row.card.task!.dueAt, nowMs, view, laneWidth) : null;
    return mark?.overdue ? { count: found.count + 1, lateMs: Math.max(found.lateMs, mark.lateMs) } : found;
  }, { count: 0, lateMs: 0 });

  // The board due date as words: «до 13 лист., 14:00 · переносили 6 разів», or the lateness in danger ink.
  // The slips are their own part: five or more stand out in danger ink, and the count reads without colour.
  const dueWords = (task: BoardTask, mark: DueMark) => {
    const due = mark.overdue ? t("timeline.overdueBy", { duration: lateDuration(mark.lateMs, locale, t) })
      : t("timeline.due", { date: formatDue(task.dueAt!, task.dueTz ?? "", intl) });
    const count = task.dueHistory?.slips ?? 0;
    return { due, slips: count > 0 ? { words: t("timeline.slips", { count }), loud: count >= LOUD_SLIPS } : null };
  };
  const dueText = (words: ReturnType<typeof dueWords>) => words.slips ? `${words.due} · ${words.slips.words}` : words.due;
  const dueContent = (words: ReturnType<typeof dueWords>) => <>{words.due}{words.slips
    ? <>{" · "}<span className="bt-slips" data-timeline-slips={words.slips.loud ? "loud" : "quiet"}>{words.slips.words}</span></> : null}</>;
  const dueMarks = (task: BoardTask) => {
    const mark = dueMark(task.dueAt, nowMs, view, laneWidth);
    if (!mark) return null;
    const words = dueWords(task, mark);
    const title = `${t("cardState.dueTitle", { zone: task.dueTz ?? "" })}: ${dueText(words)}`;
    const tone = mark.overdue ? "overdue" : "due";
    // The words sit in the lane's own flow, so a lane too narrow for them grows by a line instead of cutting them.
    // In the window they hang from the flag, shifted left by the share of their width the flag stands across the lane.
    if (mark.place === "in") return <>
      <div className="bt-due-slot"><span className="bt-due-words text-label" data-timeline-due={tone} title={title}
        style={{ marginLeft: phone ? mark.x * (laneWidth - 2 * DUE_INSET) / laneWidth : mark.x, transform: `translateX(-${anchorShift(mark.x, laneWidth)}%)` }}>{dueContent(words)}</span></div>
      <i className="bt-flag" data-timeline-flag={tone} data-flag-head={mark.x > laneWidth - FLAG_HEAD - 1 ? "left" : undefined}
        style={{ left: Math.min(Math.max(1, mark.x), laneWidth - 1) }} aria-hidden />
    </>;
    return <div className="bt-due-slot"><span className={`bt-due-words bt-due-edge text-label${mark.place === "after" ? " bt-due-right" : ""}`} data-timeline-due-edge={mark.place === "before" ? "left" : "right"} data-timeline-due={tone} title={title}>
      {mark.place === "before" ? <><ChevronLeft size={11} aria-hidden /><Flag size={11} aria-hidden />{dueContent(words)}</> : <>{dueContent(words)}<Flag size={11} aria-hidden /><ChevronRight size={11} aria-hidden /></>}
    </span></div>;
  };

  const taskRow = (row: ChartRow) => {
    const { card, task, group: rowGroup } = row;
    const record = card.task!;
    const title = tasksById.get(task.taskId)?.text.split(/\r?\n/, 1)[0]?.trim() || t("kanban.untitled");
    const stages = task.pipelines.flatMap(pipeline => pipeline.attempts);
    const attempts = [...stages, ...task.agents];
    const current = attempts.findLast(attempt => attempt.live) ?? attempts.at(-1);
    const open = timelineExpanded(preference, task.taskId);
    // Stages that ended before the window are one line, opened with its own chevron; the others are rows.
    const folded = attempts.filter(attempt => !attempt.live && hiddenBefore(attempt));
    const foldOpen = earlierOpen(preference, task.taskId);
    const foldEnd = folded.reduce((latest, attempt) => Math.max(latest, Math.min(attempt.endAtMs!, nowMs)), 0);
    const foldWords = t("timeline.earlierStages", { count: folded.length, end: `${date(foldEnd)} ${time(foldEnd)}` });
    // A working card the projection found no lane or turn for: its row still says that someone works.
    const bare = !attempts.length && card.working > 0;
    const evidenceOf = (attempt: TimelineAttempt) => { const identity = attemptIdentity(attempt); return identity ? workReads.get(identity)?.work : undefined; };
    const liveAttempt = attempts.find(attempt => workSegments(attempt, evidenceOf(attempt), nowMs).kind === "live");
    const liveBox = liveAttempt || bare ? liveMark(nowX) : null;
    const start = startOf(task);
    const lineSpan = start !== null && start <= nowMs ? clipSpan(start, nowMs, view, laneWidth, 0) : null;
    const clipped = start !== null && start < view.start;
    const stoppedWords = stoppedLanesText(t, locale, (card.pipelines ?? []).map(summary => summary.pipeline), nowMs);
    return <Fragment key={task.taskId}>
      <div className="bt-row bt-task" data-timeline-task={task.taskId} data-timeline-group={rowGroup} data-due-at={record.dueAt} data-expanded={open ? "1" : "0"}>
        <div className="bt-label">
          <button type="button" className="bt-disclosure" data-timeline-expand="" aria-expanded={open} aria-label={t(open ? "timeline.collapse" : "timeline.expand", { title })}
            onClick={() => toggleExpanded(task.taskId, open)}>
            <ChevronRight size={14} className={open ? "rotate-90" : ""} aria-hidden />
            <span className="bt-text"><span className="bt-title">{title}</span>{" "}
              <span className="bt-meta">
                <span data-timeline-since="" data-pending={startKnown(row) ? undefined : ""}>{startKnown(row) ? since(start, task.endAtMs) : "\u00a0"}</span>{" "}
                {stoppedWords ? <><span data-timeline-stopped="">{stoppedWords}</span>{" "}</> : null}
                {!bare && (stages.length || !task.agents.length) ? <><span>{t("timeline.stages", { count: stages.length })}</span>{" "}</> : null}
                {task.agents.length || bare ? <><span>{t("mobile2.kanban.agents", { count: bare ? card.working : task.agents.length })}</span>{" "}</> : null}
                {open ? null : current ? <span>{name(current)} · {stateWord(current)}</span> : bare ? <span>{t("kanban.graphState.running")}</span> : <span>{t("timeline.waiting")}</span>}
              </span>
            </span>
          </button>
        </div>
        {lane(<>
          {dueMarks(record)}
          <div className="bt-track">
            {lineSpan ? <span className="bt-line" data-timeline-line="" data-timeline-clipped={clipped ? "" : undefined} data-clipped={clipped ? "1" : undefined} data-clipped-end={nowMs > view.end ? "1" : undefined}
              style={{ left: lineSpan.left, width: lineSpan.width }} title={`${title}: ${since(start, task.endAtMs)}`} /> : null}
            {clipped && lineSpan ? <ChevronLeft className="bt-clip-glyph" size={11} aria-hidden /> : null}
            {attempts.flatMap(attempt => {
              const segment = attemptSegment(attempt, nowMs);
              // An attempt with a start and no recorded end is a start mark; thick comes only from the turns the transcript shows.
              if (segment?.kind === "tick") {
                const box = clipSpan(segment.startMs, segment.startMs, view, laneWidth, 3);
                return box ? [<span key={`s${attempt.key}`} data-timeline-segment="" data-start-ms={segment.startMs} data-timeline-tick="" className="bt-segment" style={{ left: box.left, width: 3, background: tone(attempt).color }}
                  title={attempt.endAtMs === null ? `${name(attempt)} · ${t("timeline.endUnknown")}` : `${name(attempt)} · ${stateWord(attempt)} · ${elapsed(attempt.startedAtMs, attempt.endAtMs)}`} />] : [];
              }
              const turns = workSegments(attempt, evidenceOf(attempt), nowMs);
              if (turns.kind !== "windows") return [];
              const workedMs = turns.spans.reduce((sum, [from, to]) => sum + (to - from), 0);
              return mergeWorkWindows(turns.spans, 2 / pxPerMs).flatMap(([from, to]) => {
                const box = clipSpan(from, to, view, laneWidth);
                return box ? [<span key={`s${attempt.key}:${from}`} data-timeline-segment="" data-start-ms={from} data-end-ms={to} className="bt-segment" style={{ left: box.left, width: box.width, background: tone(attempt).color }}
                  title={`${name(attempt)} · ${t("timeline.worked", { duration: timelineDuration(workedMs, locale, t) })} · ${elapsed(attempt.startedAtMs, attempt.endAtMs)}`} />] : [];
              });
            })}
            {liveBox ? <span className="bt-live-mark" data-timeline-live="" style={{ left: liveBox.left, width: liveBox.width, background: `linear-gradient(to right, transparent, ${liveAttempt ? tone(liveAttempt).color : STAGE_TONES.running.color})` }}
              title={`${liveAttempt ? name(liveAttempt) : t("mobile2.kanban.agents", { count: card.working })} · ${t("kanban.graphState.running")} · ${t("timeline.startUnknown")}`} /> : null}
            {attempts.map(attempt => {
              const bounds = attempt.observedTurn ? bar(attempt.observedTurn.startedAtMs, attempt.observedTurn.endAtMs) : null;
              if (!bounds) return null;
              return <span key={attempt.key} data-timeline-strip="" className="bt-strip" title={`${name(attempt)} · ${attempt.model ?? attempt.engine ?? ""} · ${stateWord(attempt)} · ${turnDuration(attempt)}`}
                style={{ ...bounds, background: agentColor(attempt) }} />;
            })}
          </div>
        </>)}
      </div>
      {open && folded.length ? <div className="bt-row bt-group bt-fold" data-timeline-fold={task.taskId} data-expanded={foldOpen ? "1" : "0"}>
        <div className="bt-label">
          <button type="button" className="bt-disclosure" data-timeline-fold-expand="" aria-expanded={foldOpen} aria-label={t(foldOpen ? "timeline.collapse" : "timeline.expand", { title: foldWords })}
            onClick={() => onPreference({ expanded: { ...preference.expanded, [earlierKey(task.taskId)]: !foldOpen } })}>
            <ChevronRight size={14} className={foldOpen ? "rotate-90" : ""} aria-hidden />
            <span className="bt-text"><span className="bt-title">{foldWords}</span></span>
          </button>
        </div>
        {phone ? null : lane(null)}
      </div> : null}
      {open ? attempts.filter(attempt => foldOpen || !folded.includes(attempt)).map(attempt => {
        const bounds = bar(attempt.startedAtMs, attempt.endAtMs);
        // The fill is the agent's turn time from its transcript; one observed turn stands in until that is read, and when it cannot be.
        const found = workOf(attempt);
        const turns = attemptWorkWindows(attempt, found.read?.work, nowMs);
        const observedBox = attempt.observedTurn ? bar(attempt.observedTurn.startedAtMs, attempt.observedTurn.endAtMs) : null;
        const works = turns ? mergeWorkWindows(turns, 2 / pxPerMs).flatMap(([from, to]) => {
          const box = clipSpan(from, to, view, laneWidth, 2);
          return box ? [{ ...box, startMs: from, endMs: to }] : [];
        }) : attempt.observedTurn && observedBox ? [{ ...observedBox, startMs: attempt.observedTurn.startedAtMs, endMs: attempt.observedTurn.endAtMs }] : [];
        const target = onOpenConversation && attemptIdentity(attempt) ? { conversationId: attempt.conversationId, agentPath: attempt.agentPath } : null;
        const model = attempt.engine && attempt.model ? { engine: attempt.engine, model: attempt.model } : null;
        const earlier = hiddenBefore(attempt);
        // A start without an end draws the same 3 px tick the task row draws.
        const segment = attemptSegment(attempt, nowMs);
        // A waiting stage has a lifecycle box and no tick; only a start with no lifecycle end draws one.
        const tickBox = segment?.kind === "tick" && attempt.endAtMs === null ? clipSpan(segment.startMs, segment.startMs, view, laneWidth, 3) : null;
        const stageLive = segment?.kind === "live" ? liveMark(nowX) : null;
        // The whole row opens the stage's conversation; the label is its keyboard stop, and the earlier-work button keeps its own click.
        const open = target ? () => onOpenConversation!(target) : null;
        return <div className="bt-row bt-stage" key={attempt.key} data-timeline-attempt={attempt.key} data-live={attempt.live ? "1" : "0"} data-earlier={earlier ? "1" : "0"} data-openable={open ? "1" : undefined}
          onClick={open ? event => { if (!(event.target as Element).closest("button")) open(); } : undefined}>
          <div className="bt-label" {...(open ? { role: "button", tabIndex: 0, "data-timeline-open": "", "aria-label": t("timeline.openAttempt", { stage: name(attempt) }),
            onKeyDown: (event: KeyboardEvent<HTMLElement>) => { if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); open(); } } } : {})}>
            <div className="bt-stage-name text-body font-semibold text-primary"><StageGlyph state={chipState(attempt)} model={model} fallback="mark" badge={false} live={attempt.live} motion={attempt.live ? "ordinary" : "still"} /><span>{name(attempt)}</span>{open ? <ArrowUpRight size={13} className="bt-open-cue" data-timeline-open-cue="" aria-hidden /> : null}</div>
            <div className="bt-meta text-label text-secondary"><span>{stateWord(attempt)}</span><span data-timeline-work-time={found.work.kind === "known" ? "known" : found.pending ? "loading" : "unknown"}>{workText(attempt)}</span><span data-timeline-wall="">{elapsed(attempt.startedAtMs, attempt.endAtMs)}</span></div>
            <div className="bt-runtime text-caption text-secondary">{[attempt.engine, attempt.model].filter(Boolean).join(" · ")}</div>
          </div>
          {lane(<>
            {bounds ? <>
            <span className="bt-stage-bar" data-timeline-bar="" data-start-ms={attempt.startedAtMs ?? undefined} data-end-ms={attempt.endAtMs ?? undefined} style={{ left: bounds.left, width: bounds.width }} title={`${name(attempt)} · ${workText(attempt)} · ${elapsed(attempt.startedAtMs, attempt.endAtMs)}`} />
            {works.map(work => <span key={work.startMs} className="bt-stage-work" data-timeline-work="" data-start-ms={work.startMs} data-end-ms={work.endMs} style={{ left: work.left, width: work.width, background: agentColor(attempt) }} title={workText(attempt)} />)}
            </> : null}
            {stageLive ? <span className="bt-live-mark bt-stage-live" data-timeline-live="" style={{ left: stageLive.left, width: stageLive.width, background: `linear-gradient(to right, transparent, ${tone(attempt).color})` }}
              title={`${name(attempt)} · ${stateWord(attempt)} · ${t("timeline.startUnknown")}`} /> : null}
            {tickBox && segment && segment.kind === "tick" ? <span className="bt-segment bt-stage-tick" data-timeline-tick="" data-start-ms={segment.startMs} style={{ left: tickBox.left, width: 3, background: tone(attempt).color }}
              title={`${name(attempt)} · ${t("timeline.endUnknown")}`} /> : null}
            {earlier ? <button type="button" className="bt-earlier text-label text-secondary" style={{ left: 6 }}
              aria-label={t("timeline.reveal", { stage: name(attempt) })} onClick={() => setPaged({ key: pageKey, end: pageTo(view.liveEnd, preference.hours, attempt.startedAtMs!) })}>‹ {date(attempt.startedAtMs!)} {time(attempt.startedAtMs!)}</button> : null}
          </>)}
        </div>;
      }) : null}
    </Fragment>;
  };

  const groupRow = (key: "needs-you" | "still" | "still-long", label: string, open: boolean, meta: ReactNode, nested = false) => (
    <div className={`bt-row bt-group${nested ? " bt-group-nested" : ""}`} data-timeline-group-row={key} data-expanded={open ? "1" : "0"} key={`group:${key}`}>
      <div className="bt-label">
        <button type="button" className="bt-disclosure" data-timeline-group-expand="" aria-expanded={open} aria-label={`${open ? t("timeline.collapse", { title: label }) : t("timeline.expand", { title: label })}`}
          onClick={() => toggleExpanded(groupKey(key), open)}>
          <ChevronRight size={14} className={open ? "rotate-90" : ""} aria-hidden />
          <span className="bt-text"><span className="bt-title">{label}</span>{meta ? <>{" "}<span className="bt-meta">{meta}</span></> : null}</span>
        </button>
      </div>
      {phone ? null : lane(null)}
    </div>
  );
  // The summary stands on a collapsed group's line only: an open group's rows say their own lateness, and the head repeats neither.
  const overdueNote = ({ count, lateMs }: { count: number; lateMs: number }) => count > 0
    ? <span className="bt-overdue-note" data-timeline-group-overdue="">{t("timeline.group.overdue", { count, duration: lateDuration(lateMs, locale, t) })}</span> : null;
  const workingAgents = working.reduce((sum, row) => sum + row.card.working, 0);

  return <section ref={root} className="board-timeline" data-board-timeline="" data-phone={phone ? "1" : "0"} aria-label={t("timeline.title")}>
    <header className="bt-head">
      <div><span className="bt-split text-ui font-semibold text-secondary" data-timeline-count="" data-working={workingAgents}>
        <span className="bt-count"><i className="bt-dot" style={{ background: "var(--color-success)" }} aria-hidden />{t("kanban.columnWorking", { count: workingAgents })}</span>
        <span className="bt-count"><i className="bt-dot" style={{ background: "var(--color-warning)" }} aria-hidden />{t("timeline.needsCount", { count: needs.length })}</span>
        <span className="bt-count"><i className="bt-dot" style={{ background: "var(--color-muted)" }} aria-hidden />{t("timeline.stillCount", { count: still.length + stillLong.length })}</span>
      </span>
        <p className="bt-legend text-caption text-secondary">{t("timeline.legend")}</p></div>
      <div className="bt-zoom bar-slot" role="group" aria-label={t("timeline.scale")}>
        <button type="button" className={ZOOM_BUTTON} aria-label={t("timeline.zoomOut")} disabled={scaleIndex === TIMELINE_HOURS.length - 1} onClick={() => onPreference({ hours: TIMELINE_HOURS[scaleIndex + 1] })}><Minus size={15} aria-hidden /></button>
        <span className="min-w-[72px] whitespace-nowrap text-center text-ui font-semibold tabular-nums text-primary" data-timeline-scale="" aria-live="polite">{scaleWord}</span>
        <button type="button" className={ZOOM_BUTTON} aria-label={t("timeline.zoomIn")} disabled={scaleIndex === 0} onClick={() => onPreference({ hours: TIMELINE_HOURS[scaleIndex - 1] })}><Plus size={15} aria-hidden /></button>
      </div>
    </header>
    {!rows.length ? <div className="bt-empty"><strong>{t("timeline.empty")}</strong><p>{t("timeline.emptyHint")}</p></div> : <div ref={scroll} className="bt-scroll" data-timeline-scroll="" data-view-start={view.start} data-view-end={view.end} tabIndex={0} aria-label={t("timeline.chart")}
      onPointerDown={press} onTouchStart={press} onWheel={keepGesture} onKeyDown={keyStep}
      onScroll={event => {
        const element = event.currentTarget, state = gesture.current;
        if (state.active) { state.moved = true; keepGesture(); }
        if (element.scrollTop === previousTop.current) return;
        // A person's scrolling is never corrected; only a script-driven move is fitted to a row edge.
        if (state.active) { previousTop.current = element.scrollTop; state.placed = true; return; }
        fitRows();
      }}>
      <div style={{ width: laneWidth + labelWidth, "--bt-label": `${labelWidth}px`, "--bt-back": `${BACK_WIDTH}px`, "--bt-phone-width": `${viewport}px` } as CSSProperties}>
        <div className="bt-axis" data-paged={view.paged ? "1" : undefined}>
          {phone ? null : <div className="bt-axis-label text-label text-secondary">{t("timeline.task")}</div>}
          <div className="bt-axis-lane" style={{ width: laneWidth }}>
            {midnightLines}
            {days.map(day => {
              const left = Math.max(x(day.start), 0);
              const right = Math.min(x(day.end), laneWidth);
              // On the phone the return control spans both axis rows, so a day label gives way to it.
              return right - left >= 52 && left + 5 + 52 <= laneWidth && !(phone && view.paged && left + 5 + 52 > laneWidth - BACK_WIDTH) ? <span className="bt-day text-caption text-secondary" key={day.start} style={{ left: left + 5 }}>{date(day.start)}</span> : null;
            })}
            {ticks.filter(ms => x(ms) >= 0 && x(ms) + 40 <= (view.paged ? laneWidth - BACK_WIDTH : laneWidth) && (nowLabelLeft === null || x(ms) + 40 <= nowLabelLeft - 46 || x(ms) >= nowLabelLeft + 46)).map(ms => <span className="bt-tick text-caption text-muted" key={ms} style={{ left: x(ms) }}>{time(ms)}</span>)}
            {nowLabelLeft !== null ? <span data-timeline-now-label="" className="bt-now-label text-caption font-semibold text-accent"
              style={{ left: nowLabelLeft }}>{t("timeline.now")} {time(nowMs)}</span> : null}
            {view.paged ? <button type="button" data-timeline-now-label="" data-timeline-back="" className="bt-now-back text-caption font-semibold text-accent" aria-label={t("timeline.backToNow")} title={t("timeline.backToNow")}
              onClick={() => setPaged(null)}>{t("timeline.now")} {time(nowMs)} <ChevronRight size={12} aria-hidden /></button> : null}{nowLine}
          </div>
        </div>
        {working.map(taskRow)}
        {needs.length ? <>
          {groupRow("needs-you", t("timeline.group.needs", { count: needs.length }), needsOpen, needsOpen ? null : overdueNote(overdueIn(needs)))}
          {needsOpen ? needs.map(taskRow) : null}
        </> : null}
        {still.length + stillLong.length ? <>
          {groupRow("still", t("timeline.group.still", { count: still.length + stillLong.length }), stillOpen, stillOpen ? null : <>
            {stillLong.length ? <span data-timeline-group-long="">{t("timeline.group.longCount", { days: STILL_LONG_DAYS, count: stillLong.length })}</span> : null}{" "}
            {overdueNote(overdueIn([...still, ...stillLong]))}</>)}
          {stillOpen ? <>
            {still.map(taskRow)}
            {stillLong.length ? groupRow("still-long", t("timeline.group.stillLong", { days: STILL_LONG_DAYS, count: stillLong.length }), longOpen, longOpen ? null : overdueNote(overdueIn(stillLong)), true) : null}
            {longOpen ? stillLong.map(taskRow) : null}
          </> : null}
        </> : null}
        <div className="bt-rest" aria-hidden data-timeline-rest="" />
      </div>
    </div>}
  </section>;
}
