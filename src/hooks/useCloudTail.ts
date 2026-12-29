"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLocale, type Locale, translate } from "@/lib/i18n";
import type { CloudRuntime } from "@/lib/pipelines/cloudStage";
import {
  TRANSCRIPT_BACKOFF_MAX_MS, TRANSCRIPT_CATCH_UP_PAGES, TRANSCRIPT_FINAL_REFUSALS, TRANSCRIPT_OPEN_STEPS, TRANSCRIPT_PAGE_CHARS, TRANSCRIPT_REFRESH, TRANSCRIPT_REFUSALS, TRANSCRIPT_RETAINED,
  type CloudTranscriptRefusalCode, type CloudTranscriptReply, type CloudTranscriptStep, type CloudTranscriptStored,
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
 * running command's end was never read, a step alone outweighs a page, this
 * machine keeps steps from before and after them and the provider is silent, or
 * the steps before it were kept while the stage ran and may lack some. */
export type CloudGap = "missed" | "newer" | "older" | "unsettled" | "large" | "stored" | "partial";
/** A step whose place and state are kept and whose text is not: one line stands for it. */
type HeldStep = CloudTranscriptStep & { large?: true };
/** A step, or a marker where steps are absent. */
export type CloudTailStep = HeldStep | { id: string; kind: "gap"; what: CloudGap };

/** `account`: nobody is signed in to the account that ran the stage, or it cannot be used now. */
type Late = { reason: "rate_limited" | "unavailable" | "account"; retryAt: number };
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
  /** The steps come from this machine and the provider has not answered since; null once it has. */
  stored: CloudTranscriptStored | null;
  /** It has been asked for newer ones for longer than a moment. */
  asking: boolean;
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
/** The provider usually answers sooner than this; until then nothing is said about it. */
const ASKING_AFTER_MS = 1_500;
/** Refusals that leave what is kept here to be read. Any other says that the steps are not this reader's to see. */
const readsOn = (refused: CloudTranscriptRefusalCode | null) => refused === null || refused === "session_gone";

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
function joinPages<Older extends CloudTailStep, Newer extends CloudTailStep>(older: readonly Older[], newer: readonly Newer[]): readonly (Older | Newer)[] {
  const newerIds = new Set(newer.map((step) => step.id)), again = new Map(older.map((step) => [step.id, step] as const));
  return [
    ...older.filter((step) => !newerIds.has(step.id)),
    ...newer.map((step) => { const other = again.get(step.id); return isOpen(step) && other && !isOpen(other) ? other : step; }),
  ];
}

/**
 * The window with a newer stretch of the session merged in. `fresh` is
 * contiguous but for its own markers, oldest first. Where it meets the window, the provider's order
 * wins and a step it reported again (a command that has now ended) replaces its
 * earlier form in place. With `gap`, nothing joins the two: a marker says so.
 */
export function mergeNewest(window: readonly CloudTailStep[], fresh: readonly CloudTailStep[], gap: boolean): readonly CloudTailStep[] {
  if (!fresh.length) return window;
  if (!window.length) return fresh;
  const freshIds = new Set(fresh.map((step) => step.id));
  /** A marker the fresh stretch brings again stands where that stretch has it. */
  const stays = (step: CloudTailStep) => step.kind !== "gap" || !freshIds.has(step.id);
  const meets = window.findIndex((step) => step.kind !== "gap" && freshIds.has(step.id));
  if (meets < 0) return [...window.filter(stays), ...(gap ? [{ id: `gap:${fresh[0]!.id}`, kind: "gap" as const, what: "missed" as const }] : []), ...fresh];
  const held = new Map(window.map((step) => [step.id, step] as const));
  const merged = [
    ...window.slice(0, meets).filter(stays),
    ...window.slice(meets).filter((step) => step.kind !== "gap" && !freshIds.has(step.id)),
    ...fresh.map((step) => { const old = held.get(step.id); return old && (old.kind === "gap" || sameStep(old, step)) ? old : step; }),
  ];
  return merged.length === window.length && merged.every((step, index) => step === window[index]) ? window : merged;
}

/** What a page further back leaves unsaid about the place where it meets the newer steps: they were never read, or, for
 * a Codex turn that has ended, the page was kept while it ran. The second is said once, at its newest place (`told`). */
function markerAfter(page: CloudTranscriptReply, newer: CloudTailStep | undefined, codexEnded: boolean, told: boolean): CloudTailStep | null {
  if (page.gap && newer) return { id: `gap:stored:${newer.id}`, kind: "gap", what: "stored" };
  return codexEnded && !told && page.steps.length > 0 && page.stored && !page.stored.whole ? { id: PARTIAL, kind: "gap", what: "partial" } : null;
}
const PARTIAL = "gap:partial";
const tellsPartial = (steps: readonly CloudTailStep[]) => steps.some((step) => step.id === PARTIAL);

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

/** Markers whose advice is to open the agent again: once the provider has no such session, nothing would come of it. */
const REOPENS = ["missed", "unsettled", "stored", "partial"] as const;
/** A marker as a line of the feed, in the reader's language and in plain sight. `gone`: the provider no longer has the session. */
export const gapLine = (locale: Locale, what: CloudGap = "missed", gone = false): string => {
  const final = gone && REOPENS.find((marker) => marker === what);
  return JSON.stringify({ type: "cloud_gap", text: translate(locale, final ? `cloudConversation.gapGone.${final}` : `cloudConversation.gap.${what}`) });
};

class ReadRefused extends Error {
  constructor(readonly code: CloudTranscriptRefusalCode, readonly retryAfterMs: number | null) { super(code); }
}

const withinPage = (step: CloudTranscriptStep): HeldStep => (weight(step) > TRANSCRIPT_PAGE_CHARS ? { ...step, lines: [""], large: true } : step);

/** How many steps of this session fit one page: found once, then carried from read to read. */
interface PageFit { steps: number }

/** A page the window can hold. The provider continues only from where a page ends, so a heavy one is read again shorter, never cut here. */
async function readPage(source: CloudTailSource, before: string | null, wanted: number, signal: AbortSignal, fit: PageFit, first = false): Promise<CloudTranscriptReply> {
  for (let limit = Math.min(wanted, fit.steps); ;) {
    const page = await requestPage(source, before, limit, signal, first), chars = weightOf(page.steps);
    if (chars > TRANSCRIPT_PAGE_CHARS && page.steps.length > 1) {
      // A little below the average, because the steps left may be the heavier ones.
      limit = fit.steps = Math.max(1, Math.min(limit - 1, Math.floor(page.steps.length * 0.9 * TRANSCRIPT_PAGE_CHARS / chars)));
      continue;
    }
    if (chars < TRANSCRIPT_PAGE_CHARS / 4) fit.steps = Math.min(TRANSCRIPT_OPEN_STEPS, Math.max(fit.steps, limit * 2));
    return page;
  }
}

async function requestPage(source: CloudTailSource, before: string | null, limit: number, signal: AbortSignal, first: boolean): Promise<CloudTranscriptReply> {
  const query = new URLSearchParams({ stageId: source.stageId, attempt: String(source.attempt), limit: String(limit), ...(before === null ? {} : { before }), ...(first ? { first: "1" } : {}) });
  const response = await fetch(`/api/pipelines/${encodeURIComponent(source.pipelineId)}/transcript?${query}`, { cache: "no-store", signal });
  const body = await response.json().catch(() => null) as (Partial<CloudTranscriptReply> & { code?: unknown; retryAfterMs?: unknown }) | null;
  if (response.ok && body && Array.isArray(body.steps)) return { steps: [...new Map(body.steps.map((step) => [step.id, withinPage(step)])).values()], before: body.before ?? null, live: body.live === true,
    ...(typeof body.stored?.at === "number" ? { stored: body.stored } : {}), ...(body.gap ? { gap: true as const } : {}) };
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
  stored: CloudTranscriptStored | null;
  asking: boolean;
  changedAt: number | null;
  prependGen: number;
}

const emptyView = (key: string): CloudView => ({ key, steps: [], start: 0, before: null, cursors: new Map(), detached: false, epoch: 0, seen: 0, loading: true, live: null, late: null, olderLate: null, refused: null, readAt: null, stored: null, asking: false, changedAt: null, prependGen: 0 });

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
 * it until the conversation is put away and opened again. What this machine keeps
 * of it is shown first, and the provider is asked unless that is all there is.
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

  const cancelOlder = useCallback(() => {
    olderBusy.current?.abort();
    olderBusy.current = null;
    setLoadingOlder(false);
  }, []);

  /** Records why a read failed; false when it was only cancelled. */
  const failed = useCallback((error: unknown, signal: AbortSignal, kind: "newest" | "older", everyMs: number): boolean => {
    if (signal.aborted) return false;
    const code = error instanceof ReadRefused ? error.code : "unavailable", now = Date.now(), limits = rest.current;
    if (TRANSCRIPT_FINAL_REFUSALS.includes(code)) {
      away.current = false;
      // Nothing further back is kept, and nobody is left to ask for it.
      const ended = kind === "older" && code === "session_gone";
      const current = viewRef.current;
      update({ refused: code, loading: false, late: null, olderLate: null, asking: false, ...(ended ? { before: null } : {}),
        // Not this reader's to see any longer: nothing read before stays, and the next answer opens the conversation anew.
        ...(readsOn(code) ? {} : { steps: [], start: current.seen, before: null, cursors: new Map(), detached: false, readAt: null, stored: null, changedAt: null, epoch: current.epoch + 1 }) });
      if (!readsOn(code)) {
        // What was asked for before the refusal may not bring them back.
        reading.current?.abort();
        reading.current = null;
        cancelOlder();
      }
      // A refused older page arrives with no next read due, so the watch for a reopening starts here.
      wake.current();
      return true;
    }
    const failures = kind === "newest" ? limits.newestFailures += 1 : limits.olderFailures += 1;
    const retryAt = now + (error instanceof ReadRefused && error.retryAfterMs !== null ? error.retryAfterMs : Math.min(TRANSCRIPT_BACKOFF_MAX_MS, everyMs * 2 ** Math.min(failures, 6)));
    const late: Late = { reason: code === "rate_limited" ? code : code === "account_unavailable" ? "account" : "unavailable", retryAt };
    if (code === "rate_limited") limits.account = Math.max(limits.account, retryAt);
    else limits[kind] = retryAt;
    // An outage met on asking a refused conversation again is read on as any late read is.
    if (kind === "newest") update({ loading: false, late, asking: false, ...(askAgain.current ? { refused: null } : {}) });
    else {
      // A slow-down holds back the newest steps too, while there are any to come.
      update({ olderLate: late, ...(code === "rate_limited" && (viewRef.current.live !== false || runningRef.current) && !viewRef.current.detached ? { late } : {}) });
      if (olderTimer.current) clearTimeout(olderTimer.current);
      olderTimer.current = setTimeout(() => { olderTimer.current = null; if (viewRef.current.olderLate === late) update({ olderLate: null }); }, Math.min(LONGEST_TIMER_MS, retryAt - now));
      wake.current();
    }
    return true;
  }, [update, cancelOlder]);

  useEffect(() => {
    followingRef.current = following;
    /* A gone session is still read from what is kept here: back for the newest
       steps the window let go, the reader is given them by one more read. */
    if (following && viewRef.current.detached && viewRef.current.refused === "session_gone") askAgain.current = true;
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

    const refresh = async (signal: AbortSignal): Promise<void> => {
      const { steps: held, detached } = viewRef.current;
      const opening = viewRef.current.readAt === null || detached;
      const known = new Set(opening ? [] : held.map((step) => step.id));
      /** Commands this window shows as running, until a page of this read says how they are. */
      const open = new Set(opening ? [] : held.filter((step) => isOpen(step) && !known.has(`gap:end:${step.id}`)).map((step) => step.id));
      const cursors = new Map<string, string>();
      const read = async (before: string | null, limit: number, first = false) => {
        const page = await readPage(target, before, limit, signal, fit.current, first);
        if (page.steps.length && page.before !== null) cursors.set(page.steps[0]!.id, page.before);
        for (const step of page.steps) open.delete(step.id);
        return page;
      };
      let page = await read(null, opening ? TRANSCRIPT_OPEN_STEPS : stepsToRefresh(held.filter((step) => !isOpen(step) || open.has(step.id)), refreshSteps), opening);
      const { live } = page, stored = page.stored ?? null;
      let fresh: readonly CloudTailStep[] = page.steps;
      /* Codex lists some steps only when the turn ends, between steps this window has. So the last read
       * reaches back to the window's first step for a reader who is further back; at the end the window
       * is filled anew instead, and its way back leads through the whole list. */
      const relists = runtime === "codex-cloud" && !live && !opening;
      const firstOf = (steps: readonly CloudTailStep[]) => { const oldest = steps.find((step) => step.kind !== "gap"); return oldest ? fresh.findIndex((step) => step.id === oldest.id) : 0; };
      const wants = () => relists && firstOf(held) < 0 && (!followingRef.current || fresh.length < TRANSCRIPT_OPEN_STEPS);
      const joins = () => !known.size || page.before === null || page.steps.some((step) => known.has(step.id));
      let met = joins();
      for (let pages = 1; !opening && (!met || open.size || wants()) && page.before !== null && pages < TRANSCRIPT_CATCH_UP_PAGES && !signal.aborted; pages += 1) {
        page = await read(page.before, TRANSCRIPT_OPEN_STEPS);
        // A page of kept steps closes no gap the provider has not closed, and says no more than it did when it was kept.
        const marker = markerAfter(page, fresh[0], runtime === "codex-cloud" && (!live || tellsPartial(held)), tellsPartial(fresh));
        fresh = joinPages(page.steps, marker ? [marker, ...fresh] : fresh);
        met ||= joins();
      }
      if (signal.aborted) return;
      /* Only the question put to a refused conversation lifts its refusal: one that began before the refusal does not. */
      const lifted = askAgain.current ? { refused: null } : {};
      const readAt = stored?.at ?? Date.now();
      /** Steps kept here from an unfinished read say nothing of the newest ones: whether more may come is known once the provider answers. */
      const waits = stored !== null && !stored.whole;
      const current = viewRef.current, answered = { live: waits ? null : live, loading: false, late: null, ...lifted, readAt, stored, asking: false };
      if (opening) {
        // The reader went back again before the end arrived: what is on screen stays.
        if (current.detached && !followingRef.current) return update({ live, late: null, ...lifted, readAt });
        const start = current.seen ? current.seen - linesOf(fresh) : 0;
        update({ ...answered, ...(waits ? { late: current.late } : {}), ...retained({ steps: fresh, start, before: page.before, cursors, detached: false }, followingRef.current), epoch: current.epoch + 1, changedAt: readAt });
        if (!waits) return;
        // They stand as steps already held, and the provider is asked at once for what came after them.
        const asking = setTimeout(() => { if (!signal.aborted && viewRef.current.stored === stored) update({ asking: true }); }, ASKING_AFTER_MS);
        try { return await refresh(signal); } finally { clearTimeout(asking); }
      }
      // A scroll back let the end go while this was read; the next return to it reads afresh.
      if (current.detached) return update({ ...answered });
      // Asked of the window as it is now: a scroll back may have come in while this was read.
      const reached = relists ? firstOf(current.steps) : 0, replaced = reached < 0;
      if (reached > 0) fresh = fresh.slice(reached);
      if (replaced || !met && current.stored) {
        /* The window may lack steps the ended turn lists now, or it stands on steps kept here
         * from an earlier reading and the provider's newest ones do not reach them. Side by side
         * only one of the two ways back could be followed, so the window goes to the newest
         * stretch, whose way back leads through all of them. A reader who is further back stays,
         * and is told where the newest are. */
        if (!followingRef.current) return update({ ...answered, steps: [...current.steps.filter((step) => step.id !== "gap:newer"), { id: "gap:newer", kind: "gap", what: "newer" }], detached: true });
        return update({ ...answered, ...retained({ steps: fresh, start: current.seen - linesOf(fresh), before: page.before, cursors, detached: false }, true), epoch: current.epoch + 1, changedAt: Date.now() });
      }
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
    if (olderBusy.current || opened.key !== key || opened.before === null || !readsOn(opened.refused) || document.visibilityState === "hidden" || !shown.current()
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
      let before: string | null = opened.before, older: readonly CloudTailStep[] = [], added = 0;
      const cursors = new Map<string, string>();
      for (let pages = 0; pages < OLDER_EMPTY_PAGES && before !== null && !added; pages += 1) {
        const page: CloudTranscriptReply = await readPage({ pipelineId, stageId, attempt, runtime }, before, TRANSCRIPT_OPEN_STEPS, controller.signal, fit.current);
        if (stale() || moved()) return 0;
        if (page.steps.length && page.before !== null) cursors.set(page.steps[0]!.id, page.before);
        const next = older[0] ?? viewRef.current.steps[0];
        // The reading has ended, so nothing would come back later for what these kept steps lack.
        const marker = markerAfter(page, next, runtime === "codex-cloud" && viewRef.current.live === false, tellsPartial(older) || tellsPartial(viewRef.current.steps));
        older = joinPages(page.steps, marker ? [marker, ...older] : older);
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

  const gone = view.refused === "session_gone";
  const lines = useMemo(() => view.steps.flatMap((step) => (step.kind === "gap" ? [gapLine(locale, step.what, gone)] : step.large ? [gapLine(locale, "large")] : step.lines)), [view.steps, locale, gone]);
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
    hasMore: view.before !== null && readsOn(view.refused),
    loadingOlder,
    loadOlder,
    prependGen: view.prependGen,
    ...(gone ? { wording: "gone" } : {}),
    live: view.live,
    late: view.late,
    olderLate: view.olderLate,
    refused: view.refused,
    detached: view.detached,
    readAt: view.readAt,
    stored: view.stored,
    asking: view.asking,
    hasSteps: view.steps.some((step) => step.kind === "step" && step.lines.length > 0),
    lastStepAt,
    look,
  };
}
