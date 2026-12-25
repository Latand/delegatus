"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLocale, type Locale, translate } from "@/lib/i18n";
import type { CloudRuntime } from "@/lib/pipelines/cloudStage";
import {
  TRANSCRIPT_BACKOFF_MAX_MS, TRANSCRIPT_CATCH_UP_PAGES, TRANSCRIPT_FINAL_REFUSALS, TRANSCRIPT_OPEN_STEPS, TRANSCRIPT_PAGE_CHARS, TRANSCRIPT_REFRESH, TRANSCRIPT_REFUSALS, TRANSCRIPT_RETAINED,
  type CloudTranscriptRefusalCode, type CloudTranscriptReply, type CloudTranscriptStep,
} from "@/lib/pipelines/cloudTranscriptContract";

import type { LogTailState } from "./useLogTail";

/** The cloud stage attempt a conversation reads. */
export interface CloudTailSource {
  pipelineId: string;
  stageId: string;
  attempt: number;
  runtime: CloudRuntime;
}

/** Why steps are absent at a marker: they went by unread, the window let the
 * newest go while the reader is far back, the way further back is gone, a
 * running command's end was never read, or a step alone outweighs a page. */
export type CloudGap = "missed" | "newer" | "older" | "unsettled" | "large";
/** A step whose place and state are kept and whose text is not: one line stands for it. */
type HeldStep = CloudTranscriptStep & { large?: true };
/** A step, or a marker where steps are absent. */
export type CloudTailStep = HeldStep | { id: string; kind: "gap"; what: CloudGap };

type Late = { reason: "rate_limited" | "unavailable"; retryAt: number };
export interface CloudTailState extends LogTailState {
  /** Null until the first answer; false once the last read of an ended stage landed. */
  live: boolean | null;
  /** Why the newest steps are late, and when the next read is due (epoch ms). */
  late: Late | null;
  /** Why a page further back did not come, and when it may be asked for again. */
  olderLate: Late | null;
  /** A refusal that ends the reading for as long as the conversation stays open. */
  refused: CloudTranscriptRefusalCode | null;
  /** The window let the newest steps go for a reader far back, and reads none until they return. */
  detached: boolean;
  /** When the provider last answered (epoch ms). */
  readAt: number | null;
  /** The provider listed something besides the stage's own input. */
  hasSteps: boolean;
  /** When the newest step read happened (epoch ms); null while none is known. */
  lastStepAt: number | null;
  /** Looks again at whether the conversation is on screen: off it, the read in flight is dropped. */
  look: () => void;
}

/** Pages a scroll back may read while they hold nothing to draw. */
const OLDER_EMPTY_PAGES = 4;
/** A full window that follows the end lets this much more go than it must, so it is not cut on every read. */
const TRIM_TO = 0.8;
const LONGEST_TIMER_MS = 2 ** 31 - 1;
/** How often a conversation that is off screen is looked at again, when nothing said it came back. */
const OFF_SCREEN_LOOK_MS = 1_000;
const ALWAYS_ON_SCREEN = () => true;

const isOpen = (step: CloudTailStep): boolean => step.kind !== "gap" && step.open === true;
const lineCount = (step: CloudTailStep): number => (step.kind === "gap" ? 1 : step.lines.length);
const linesOf = (steps: readonly CloudTailStep[]): number => steps.reduce((total, step) => total + lineCount(step), 0);
const weight = (step: CloudTailStep): number => (step.kind === "gap" ? 0 : step.lines.reduce((total, line) => total + line.length, 0));
const weightOf = (steps: readonly CloudTailStep[]): number => steps.reduce((total, step) => total + weight(step), 0);
const sameStep = (left: CloudTailStep, right: CloudTailStep): boolean => left === right
  || left.kind !== "gap" && right.kind !== "gap" && left.kind === right.kind && left.open === right.open && left.lines.length === right.lines.length && left.lines.every((line, index) => line === right.lines[index]);

/** Codex reports a command again when it ends, so a refresh reaches back to the oldest one still running. */
const stepsToRefresh = (steps: readonly CloudTailStep[], usual: number): number => {
  const open = steps.findIndex(isOpen);
  return open < 0 ? usual : Math.min(TRANSCRIPT_OPEN_STEPS, steps.length - open + usual);
};

/**
 * Two neighbouring stretches of the session, oldest first, as one. The provider
 * may have moved on between the two reads, so they can overlap: each step stays
 * once, where the newer stretch has it, and as it ended if either says it has.
 */
function joinPages<Newer extends CloudTailStep>(older: readonly HeldStep[], newer: readonly Newer[]): readonly (HeldStep | Newer)[] {
  const newerIds = new Set(newer.map((step) => step.id)), again = new Map(older.map((step) => [step.id, step] as const));
  return [
    ...older.filter((step) => !newerIds.has(step.id)),
    ...newer.map((step) => { const other = again.get(step.id); return isOpen(step) && other && !other.open ? other : step; }),
  ];
}

/**
 * The window with a newer stretch of the session merged in. `fresh` is
 * contiguous, oldest first. Where it meets the window, the provider's order
 * wins and a step it reported again (a command that has now ended) replaces its
 * earlier form in place. With `gap`, nothing joins the two: a marker says so.
 */
export function mergeNewest(window: readonly CloudTailStep[], fresh: readonly HeldStep[], gap: boolean): readonly CloudTailStep[] {
  if (!fresh.length) return window;
  if (!window.length) return fresh;
  const freshIds = new Set(fresh.map((step) => step.id));
  const meets = window.findIndex((step) => freshIds.has(step.id));
  if (meets < 0) return [...window, ...(gap ? [{ id: `gap:${fresh[0]!.id}`, kind: "gap" as const, what: "missed" as const }] : []), ...fresh];
  const held = new Map(window.map((step) => [step.id, step] as const));
  const merged = [
    ...window.slice(0, meets),
    ...window.slice(meets).filter((step) => step.kind !== "gap" && !freshIds.has(step.id)),
    ...fresh.map((step) => { const old = held.get(step.id); return old && sameStep(old, step) ? old : step; }),
  ];
  return merged.length === window.length && merged.every((step, index) => step === window[index]) ? window : merged;
}

/** The part of a view its size limit cuts. `cursors` name the steps the provider can continue further back from. */
interface HeldSteps { steps: readonly CloudTailStep[]; start: number; before: string | null; cursors: Map<string, string>; detached: boolean }

/** Steps that draw nothing are held only near the end, where the next page is recognised by them. */
function withoutSilent({ steps, cursors }: HeldSteps): readonly CloudTailStep[] {
  const recent = steps.length - TRANSCRIPT_OPEN_STEPS;
  let carried: string | undefined;
  const kept = steps.filter((step, index) => {
    carried = cursors.get(step.id) ?? carried;
    if (index < recent && step.kind !== "gap" && !step.lines.length) return false;
    // The next step that stays takes over the way back.
    if (carried !== undefined) cursors.set(step.id, carried);
    carried = undefined;
    return true;
  });
  return kept.length === steps.length ? steps : kept;
}

/**
 * The view within its limit. A reader at the end lets the oldest steps go, back
 * to a step the provider can continue from, so they load again on the way back.
 * A reader further back keeps what is on screen and lets the newest go
 * (`detached`): a marker says so, and the end is read afresh on return.
 * `keep` first steps are never cut: they are the page just asked for.
 */
function retained(held: HeldSteps, following: boolean, keep = 0): HeldSteps {
  const steps = withoutSilent(held), { cursors } = held;
  const within = (order: readonly CloudTailStep[], share: number): number => {
    let chars = 0, count = 0;
    for (const step of order) {
      chars += weight(step);
      if (count + 1 > TRANSCRIPT_RETAINED.steps * share || chars > TRANSCRIPT_RETAINED.chars * share) break;
      count += 1;
    }
    return count;
  };
  const next = { ...held, steps };
  if (within(steps, 1) < steps.length) {
    if (following) {
      const from = steps.length - within([...steps].reverse(), TRIM_TO);
      let cut = steps.findIndex((step, index) => index >= from && cursors.has(step.id));
      if (cut < 0) cut = steps.findLastIndex((step) => cursors.has(step.id));
      if (cut > 0) Object.assign(next, { steps: steps.slice(cut), start: held.start + linesOf(steps.slice(0, cut)), before: cursors.get(steps[cut]!.id)! });
    } else {
      const own = steps.filter((step) => step.kind !== "gap" || step.what !== "newer"), to = Math.max(keep, within(own, 1));
      if (to < own.length || held.detached) Object.assign(next, { steps: [...own.slice(0, to), { id: "gap:newer", kind: "gap", what: "newer" }], detached: true });
    }
  }
  if (cursors.size > next.steps.length) {
    const ids = new Set(next.steps.map((step) => step.id));
    next.cursors = new Map([...cursors].filter(([id]) => ids.has(id)));
  }
  return next;
}

/** The newest time a step's lines carry: when it ended where the provider says, else when it happened. */
export function lastStepTime(steps: readonly CloudTailStep[]): number | null {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (step.kind === "gap") continue;
    for (let line = step.lines.length - 1; line >= 0; line -= 1) {
      let row: { timestamp?: unknown; payload?: { completed_at_ms?: unknown } };
      try { row = JSON.parse(step.lines[line]!) as typeof row; } catch { continue; }
      const ended = row.payload?.completed_at_ms;
      const at = typeof ended === "number" ? ended : typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
      if (Number.isFinite(at)) return at;
    }
  }
  return null;
}

/** A marker in the feed's own format, drawn as a system row in the reader's language. */
export function gapLine(runtime: CloudRuntime, locale: Locale, what: CloudGap = "missed"): string {
  const words = translate(locale, `cloudConversation.gap.${what}`);
  return runtime === "claude-cloud"
    ? JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: words } })
    : JSON.stringify({ type: "response_item", payload: { type: "message", role: "system", content: [{ type: "input_text", text: words }] } });
}

class ReadRefused extends Error {
  constructor(readonly code: CloudTranscriptRefusalCode, readonly retryAfterMs: number | null) { super(code); }
}

const withinPage = (step: CloudTranscriptStep): HeldStep => (weight(step) > TRANSCRIPT_PAGE_CHARS ? { ...step, lines: [""], large: true } : step);

/** How many steps of this session fit one page: found once, then carried from read to read. */
interface PageFit { steps: number }

/** A page the window can hold. The provider continues only from where a page ends, so a heavy one is read again shorter, never cut here. */
async function readPage(source: CloudTailSource, before: string | null, wanted: number, signal: AbortSignal, fit: PageFit): Promise<CloudTranscriptReply> {
  for (let limit = Math.min(wanted, fit.steps); ;) {
    const page = await requestPage(source, before, limit, signal), chars = weightOf(page.steps);
    if (chars > TRANSCRIPT_PAGE_CHARS && page.steps.length > 1) {
      // A little below the average, because the steps left may be the heavier ones.
      limit = fit.steps = Math.max(1, Math.min(limit - 1, Math.floor(page.steps.length * 0.9 * TRANSCRIPT_PAGE_CHARS / chars)));
      continue;
    }
    if (chars < TRANSCRIPT_PAGE_CHARS / 4) fit.steps = Math.min(TRANSCRIPT_OPEN_STEPS, Math.max(fit.steps, limit * 2));
    return page;
  }
}

async function requestPage(source: CloudTailSource, before: string | null, limit: number, signal: AbortSignal): Promise<CloudTranscriptReply> {
  const query = new URLSearchParams({ stageId: source.stageId, attempt: String(source.attempt), limit: String(limit), ...(before === null ? {} : { before }) });
  const response = await fetch(`/api/pipelines/${encodeURIComponent(source.pipelineId)}/transcript?${query}`, { cache: "no-store", signal });
  const body = await response.json().catch(() => null) as (Partial<CloudTranscriptReply> & { code?: unknown; retryAfterMs?: unknown }) | null;
  if (response.ok && body && Array.isArray(body.steps)) return { steps: [...new Map(body.steps.map((step) => [step.id, withinPage(step)])).values()], before: body.before ?? null, live: body.live === true };
  const code = typeof body?.code === "string" && Object.hasOwn(TRANSCRIPT_REFUSALS, body.code) ? body.code as CloudTranscriptRefusalCode
    // No sign-in and no access answer in the gate's own words; reading again changes neither.
    : response.status === 401 || response.status === 403 ? "not_found" : "unavailable";
  throw new ReadRefused(code, typeof body?.retryAfterMs === "number" ? body.retryAfterMs : null);
}

interface CloudView extends HeldSteps {
  key: string;
  /** Changes when the steps are replaced rather than extended. */
  epoch: number;
  /** Absolute index past the last line ever held. */
  seen: number;
  loading: boolean;
  live: boolean | null;
  late: Late | null;
  olderLate: Late | null;
  refused: CloudTranscriptRefusalCode | null;
  readAt: number | null;
  changedAt: number | null;
  prependGen: number;
}

const emptyView = (key: string): CloudView => ({ key, steps: [], start: 0, before: null, cursors: new Map(), detached: false, epoch: 0, seen: 0, loading: true, live: null, late: null, olderLate: null, refused: null, readAt: null, changedAt: null, prependGen: 0 });

/** When reads may go on after a refusal: a slow-down rests the account, any other failure only its own kind of read. */
const noRest = () => ({ account: 0, newest: 0, newestFailures: 0, older: 0, olderFailures: 0 });

/**
 * A cloud stage's steps in the shape the feed reads a file tail in. It reads
 * while its conversation is on screen and the page is visible, and at no other
 * time: the newest page on the provider's own rhythm, older pages when the
 * reader scrolls back, one last page once the stage has ended. `following` says
 * whether the reader is at the end, which decides what a full window lets go
 * (`retained`). `onScreen` is asked before every read: a reader that is mounted
 * and hidden, parked or scrolled away reads nothing. `running` is the record's
 * word that the attempt runs: a retry resumes the same attempt, so while it
 * says so an earlier last page does not end the reading. A final refusal ends
 * it until the conversation is put away and opened again.
 */
export function useCloudTail(source: CloudTailSource, following = true, onScreen: () => boolean = ALWAYS_ON_SCREEN, running = false): CloudTailState {
  const { locale } = useLocale();
  const { pipelineId, stageId, attempt, runtime } = source;
  const key = JSON.stringify([pipelineId, stageId, attempt, runtime]);
  const [view, setView] = useState<CloudView>(() => emptyView(key));
  if (view.key !== key) setView(emptyView(key));
  const viewRef = useRef(view);
  const [paused, setPaused] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderBusy = useRef<AbortController | null>(null);
  const olderTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rest = useRef(noRest());
  const fit = useRef<PageFit>({ steps: TRANSCRIPT_OPEN_STEPS });
  const followingRef = useRef(following);
  const runningRef = useRef(running);
  /** The conversation has been off screen since it was refused. */
  const away = useRef(false);
  /** It is back: one read of the newest steps is due although the refusal still stands. */
  const askAgain = useRef(false);
  const shown = useRef(onScreen);
  useEffect(() => { shown.current = onScreen; }, [onScreen]);
  const reading = useRef<AbortController | null>(null);
  /** Looks again at whether, and when, the newest steps are due. */
  const wake = useRef<() => void>(() => undefined);

  const update = useCallback((next: Partial<CloudView>) => {
    const merged = { ...viewRef.current, ...next };
    merged.seen = Math.max(merged.seen, merged.start + linesOf(merged.steps));
    viewRef.current = merged;
    setView(merged);
  }, []);

  /** Records why a read failed; false when it was only cancelled. */
  const failed = useCallback((error: unknown, signal: AbortSignal, kind: "newest" | "older", everyMs: number): boolean => {
    if (signal.aborted) return false;
    const code = error instanceof ReadRefused ? error.code : "unavailable", now = Date.now(), limits = rest.current;
    if (TRANSCRIPT_FINAL_REFUSALS.includes(code)) {
      away.current = false;
      update({ refused: code, loading: false, late: null, olderLate: null });
      // A refused older page arrives with no next read due, so the watch for a reopening starts here.
      wake.current();
      return true;
    }
    const failures = kind === "newest" ? limits.newestFailures += 1 : limits.olderFailures += 1;
    const retryAt = now + (error instanceof ReadRefused && error.retryAfterMs !== null ? error.retryAfterMs : Math.min(TRANSCRIPT_BACKOFF_MAX_MS, everyMs * 2 ** Math.min(failures, 6)));
    const late: Late = { reason: code === "rate_limited" ? code : "unavailable", retryAt };
    if (code === "rate_limited") limits.account = Math.max(limits.account, retryAt);
    else limits[kind] = retryAt;
    // An outage met on asking a refused conversation again is read on as any late read is.
    if (kind === "newest") update({ loading: false, late, ...(askAgain.current ? { refused: null } : {}) });
    else {
      // A slow-down holds back the newest steps too, while there are any to come.
      update({ olderLate: late, ...(code === "rate_limited" && (viewRef.current.live !== false || runningRef.current) && !viewRef.current.detached ? { late } : {}) });
      if (olderTimer.current) clearTimeout(olderTimer.current);
      olderTimer.current = setTimeout(() => { olderTimer.current = null; if (viewRef.current.olderLate === late) update({ olderLate: null }); }, Math.min(LONGEST_TIMER_MS, retryAt - now));
      wake.current();
    }
    return true;
  }, [update]);

  const cancelOlder = useCallback(() => {
    olderBusy.current?.abort();
    olderBusy.current = null;
    setLoadingOlder(false);
  }, []);

  useEffect(() => {
    followingRef.current = following;
    if (following) wake.current();
  }, [following]);

  useEffect(() => {
    runningRef.current = running;
    if (running) wake.current();
  }, [running]);

  useEffect(() => {
    const target: CloudTailSource = { pipelineId, stageId, attempt, runtime };
    const { everyMs, steps: refreshSteps } = TRANSCRIPT_REFRESH[runtime];
    if (viewRef.current.key !== key) { viewRef.current = emptyView(key); rest.current = noRest(); fit.current = { steps: TRANSCRIPT_OPEN_STEPS }; away.current = askAgain.current = false; }
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const refresh = async (signal: AbortSignal) => {
      const { steps: held, detached, readAt } = viewRef.current;
      const opening = readAt === null || detached;
      const known = new Set(opening ? [] : held.map((step) => step.id));
      /** Commands this window shows as running, until a page of this read says how they are. */
      const open = new Set(opening ? [] : held.filter((step) => isOpen(step) && !known.has(`gap:end:${step.id}`)).map((step) => step.id));
      const cursors = new Map<string, string>();
      const read = async (before: string | null, limit: number) => {
        const page = await readPage(target, before, limit, signal, fit.current);
        if (page.steps.length && page.before !== null) cursors.set(page.steps[0]!.id, page.before);
        for (const step of page.steps) open.delete(step.id);
        return page;
      };
      let page = await read(null, opening ? TRANSCRIPT_OPEN_STEPS : stepsToRefresh(held.filter((step) => !isOpen(step) || open.has(step.id)), refreshSteps));
      const { live } = page;
      let fresh: readonly HeldStep[] = page.steps;
      const joins = () => !known.size || page.before === null || page.steps.some((step) => known.has(step.id));
      let met = joins();
      for (let pages = 1; !opening && (!met || open.size) && page.before !== null && pages < TRANSCRIPT_CATCH_UP_PAGES && !signal.aborted; pages += 1) {
        page = await read(page.before, TRANSCRIPT_OPEN_STEPS);
        fresh = joinPages(page.steps, fresh);
        met ||= joins();
      }
      if (signal.aborted) return;
      /* Only the question put to a refused conversation lifts its refusal: one that began before the refusal does not. */
      const lifted = askAgain.current ? { refused: null } : {};
      const current = viewRef.current, answered = { live, loading: false, late: null, ...lifted, readAt: Date.now() };
      if (opening) {
        // The reader went back again before the end arrived: what is on screen stays.
        if (current.detached && !followingRef.current) return update({ live, late: null, ...lifted, readAt: Date.now() });
        const start = current.seen ? current.seen - linesOf(fresh) : 0;
        return update({ ...answered, ...retained({ steps: fresh, start, before: page.before, cursors, detached: false }, followingRef.current), epoch: current.epoch + 1, changedAt: Date.now() });
      }
      // A scroll back let the end go while this was read; the next return to it reads afresh.
      if (current.detached) return update({ ...answered });
      const merged = mergeNewest(current.steps, fresh, !met);
      const told = open.size ? merged.flatMap((step): CloudTailStep[] => open.has(step.id) ? [step, { id: `gap:end:${step.id}`, kind: "gap", what: "unsettled" }] : [step]) : merged;
      const next = retained({ steps: told, start: current.start, before: known.size ? current.before : page.before, cursors: new Map([...current.cursors, ...cursors]), detached: false }, followingRef.current);
      const same = next.steps.length === current.steps.length && next.steps.every((step, index) => step === current.steps[index]);
      update({ ...answered, ...next, ...(same ? { steps: current.steps } : { changedAt: Date.now() }) });
    };

    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      const { live, refused, detached } = viewRef.current;
      if (closed || paused || reading.current || document.visibilityState === "hidden") return;
      const lookLater = () => { timer = setTimeout(() => { timer = null; schedule(); }, OFF_SCREEN_LOOK_MS); };
      if (refused && !askAgain.current) {
        // Nothing is asked while it stays open; it is only watched for being put away and opened again.
        if (!shown.current()) away.current = true;
        else if (away.current) { away.current = false; askAgain.current = true; }
        if (!askAgain.current) return lookLater();
      }
      if (!askAgain.current && (detached ? !followingRef.current : live === false && !runningRef.current)) return;
      if (!shown.current()) return lookLater();
      // A return to the end does not wait for the rhythm; a failure's wait holds for it as for any other read.
      const due = Math.max(rest.current.account, detached && !rest.current.newestFailures ? 0 : rest.current.newest);
      timer = setTimeout(() => { timer = null; void tick(); }, Math.min(LONGEST_TIMER_MS, Math.max(0, due - Date.now())));
    };
    const tick = async () => {
      if (!shown.current()) return schedule();
      const controller = new AbortController(), started = Date.now();
      reading.current = controller;
      try {
        await refresh(controller.signal);
        if (!controller.signal.aborted) askAgain.current = false;
        rest.current.newestFailures = 0;
        // Measured from the read's start, so a slow answer does not stretch the rhythm.
        rest.current.newest = Math.max(started + everyMs, Date.now() + 1_000);
      } catch (error) {
        // Refused again, the question is answered. After an outage it is still open, a finished conversation's too.
        if (failed(error, controller.signal, "newest", everyMs) && viewRef.current.refused) askAgain.current = false;
      } finally {
        if (reading.current === controller) reading.current = null;
        schedule();
      }
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        reading.current?.abort();
        cancelOlder();
        if (timer) clearTimeout(timer);
        timer = null;
      } else schedule();
    };
    wake.current = schedule;
    document.addEventListener("visibilitychange", visibility);
    schedule();
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", visibility);
      if (timer) clearTimeout(timer);
      if (olderTimer.current) clearTimeout(olderTimer.current);
      olderTimer.current = null;
      reading.current?.abort();
      reading.current = null;
      cancelOlder();
    };
  }, [key, pipelineId, stageId, attempt, runtime, paused, update, failed, cancelOlder]);

  const loadOlder = useCallback(async (): Promise<number> => {
    const opened = viewRef.current;
    if (olderBusy.current || opened.key !== key || opened.before === null || opened.refused || document.visibilityState === "hidden" || !shown.current()
      || Date.now() < Math.max(rest.current.account, rest.current.older)
      // At the end, a full window would let these very steps go again.
      || followingRef.current && (opened.steps.length + TRANSCRIPT_OPEN_STEPS > TRANSCRIPT_RETAINED.steps || weightOf(opened.steps) + TRANSCRIPT_PAGE_CHARS > TRANSCRIPT_RETAINED.chars)) return 0;
    const controller = new AbortController();
    olderBusy.current = controller;
    setLoadingOlder(true);
    const stale = () => controller.signal.aborted || viewRef.current.key !== key || viewRef.current.epoch !== opened.epoch;
    /** The window let its oldest steps go meanwhile, so what comes back no longer ends where it begins. The way back it has now is the one to ask. */
    const moved = () => viewRef.current.before !== opened.before;
    try {
      let before: string | null = opened.before, older: readonly HeldStep[] = [], added = 0;
      const cursors = new Map<string, string>();
      for (let pages = 0; pages < OLDER_EMPTY_PAGES && before !== null && !added; pages += 1) {
        const page: CloudTranscriptReply = await readPage({ pipelineId, stageId, attempt, runtime }, before, TRANSCRIPT_OPEN_STEPS, controller.signal, fit.current);
        if (stale() || moved()) return 0;
        if (page.steps.length && page.before !== null) cursors.set(page.steps[0]!.id, page.before);
        older = joinPages(page.steps, older) as readonly HeldStep[];
        const held = new Set(viewRef.current.steps.map((step) => step.id));
        added = linesOf(older.filter((step) => !held.has(step.id)));
        before = page.before;
      }
      rest.current.olderFailures = 0;
      const current = viewRef.current, steps = joinPages(older, current.steps);
      const next = retained({ steps, start: current.start - added, before, cursors: new Map([...current.cursors, ...cursors]), detached: current.detached }, followingRef.current, steps.length - current.steps.length);
      update({ ...next, olderLate: null, prependGen: current.prependGen + (added ? 1 : 0) });
      return added;
    } catch (error) {
      if (stale()) return 0;
      if (error instanceof ReadRefused && error.code === "position_lost") {
        if (moved()) return 0;
        const current = viewRef.current;
        update({ steps: [{ id: "gap:older", kind: "gap", what: "older" }, ...current.steps], start: current.start - 1, before: null, olderLate: null, prependGen: current.prependGen + 1 });
        return 1;
      }
      failed(error, controller.signal, "older", TRANSCRIPT_REFRESH[runtime].everyMs);
      return 0;
    } finally {
      if (olderBusy.current === controller) {
        olderBusy.current = null;
        setLoadingOlder(false);
      }
    }
  }, [key, pipelineId, stageId, attempt, runtime, update, failed]);

  const lines = useMemo(() => view.steps.flatMap((step) => (step.kind === "gap" ? [gapLine(runtime, locale, step.what)] : step.large ? [gapLine(runtime, locale, "large")] : step.lines)), [view.steps, runtime, locale]);
  const tickTime = useMemo(() => (view.changedAt === null ? null : new Date(view.changedAt)), [view.changedAt]);
  const lastStepAt = useMemo(() => lastStepTime(view.steps), [view.steps]);
  const look = useCallback(() => {
    if (!shown.current()) {
      away.current = true;
      reading.current?.abort();
      cancelOlder();
    }
    wake.current();
  }, [cancelOlder]);
  const clear = useCallback(() => {}, []);
  return {
    lines,
    linesStart: view.start,
    size: lines.length,
    loading: view.loading,
    // A code, never drawn: the feed's notice gives the reason in words.
    error: view.refused ?? (view.late && !view.steps.length ? view.late.reason : null),
    tickTime,
    paused,
    setPaused,
    clear,
    hasMore: view.before !== null && !view.refused,
    loadingOlder,
    loadOlder,
    prependGen: view.prependGen,
    live: view.live,
    late: view.late,
    olderLate: view.olderLate,
    refused: view.refused,
    detached: view.detached,
    readAt: view.readAt,
    hasSteps: view.steps.some((step) => step.kind === "step" && step.lines.length > 0),
    lastStepAt,
    look,
  };
}
