"use client";

import { useCallback, useEffect, useState } from "react";

import { documentHidden } from "@/lib/client/hiddenTraffic";
import type { SeatRefs } from "@/lib/tasks/groupHide";

import { IDENTITY_HEAD_START_MS, projectHasIdentity, readSeatIdentity, resetOpeningSeatForTests } from "./openingSeat";
import { publishSeatDeputies, publishSeatProject } from "./seatDeputies";
import { seedSeatTickSettings } from "./useSeatTickSettings";
import { parseSeatStatus, seatConversationsOf, type OrchestratorSeatStatus } from "./seatState";

/** How often the panel re-reads the project's seat. The seat only moves when
    the operator (or a rotation) moves it, so this is a slow status read — the
    conversation itself streams through the feed's own channel. */
export const SEAT_POLL_MS = 6_000;

export interface OrchestratorSeatRead {
  /** Null until the first answer for THIS project; a later failure keeps the
      last good read rather than blanking the panel. */
  status: OrchestratorSeatStatus | null;
  /** The last attempt failed. With no `status` yet, the panel says so instead
      of showing an empty draft — which would invite a second orchestrator. */
  failed: boolean;
  refresh: () => Promise<void>;
}

interface ScopedRead {
  /** The project this answer is about; an answer for any other project is
      reconciled away at render time rather than shown for a frame. */
  project: string;
  cwd: string;
  status: OrchestratorSeatStatus | null;
  failed: boolean;
}

/**
 * Every answer this tab has been given, keyed by project and cwd (#1149).
 *
 * The panel is RE-SEATED on a project switch — a fresh mount, because its draft
 * belongs to one project — so the answer cannot live in its state and survive.
 * Here it does: a project the operator has already visited paints its last
 * answer in the FIRST commit after the switch and the effect below revalidates
 * behind it, instead of paying a round-trip to be told what it already knew.
 * The loading state is left to a project this tab has never answered for.
 *
 * Session-only, in memory: a seat that changed while the tab was closed must
 * still be READ, never restored from disk.
 */
const answers = new Map<string, ScopedRead>();
const revisions = new WeakMap<OrchestratorSeatStatus, string>();
const readKey = (project: string, cwd: string | undefined): string => `${project}\0${cwd ?? ""}`;

/** The last cross-project answer this tab was given (#1841), shared by every
    mount of {@link useSeatConversations} for the same reason the per-project
    cache exists: a surface that re-opens paints what it already knew. */
let seatConversations: SeatRefs | null = null;

/**
 * The one poll behind every mount reading the same project and cwd (#1841).
 *
 * The seat is read from more than one place at once on purpose — the dock's
 * panel beside the board, the board's own seat frame, the phone's focus view
 * and the seat card under it — and they all want the same document. The answer
 * cache above is shared, but a `setInterval` per MOUNT is not an answer being
 * shared, it is the same request made twice on the same cadence. So the poll
 * belongs to the KEY: the first mount for a key starts it, later mounts join
 * it, and it stops when the last one leaves. Each arrival still revalidates
 * once — an opening surface asks whether the seat moved — and arrivals that
 * find a read in flight share that one. One request per key per interval,
 * however many surfaces read it.
 */
interface SeatPoll {
  /** Every mount reading this key. Publishing answers all of them at once. */
  listeners: Set<(read: ScopedRead) => void>;
  /** Subscribers that need the first validation even when nothing changed. */
  waiting: Set<(read: ScopedRead) => void>;
  timer: ReturnType<typeof setInterval> | null;
  /** Aborted when the last mount leaves, so a read in flight for a scope nobody
      is watching any more does not settle behind them. */
  controller: AbortController | null;
  /** A read is out. A tick that finds one still in flight — a slow answer, a
      surface mounting mid-interval — waits for it rather than asking for the
      same document a second time. */
  pending: boolean;
}
const polls = new Map<string, SeatPoll>();

/* A hidden tab skips its seat ticks (#1994) and reads once on return, so a
   Viewer in the background stops re-reading seats nobody sees. Neither the
   agent chimes nor the title count read the seat, so this holds on a desktop
   as well as on a phone. */

let seatVisibilityListening = false;
function listenForSeatVisibility(): void {
  if (seatVisibilityListening || typeof document === "undefined") return;
  seatVisibilityListening = true;
  document.addEventListener("visibilitychange", () => {
    if (documentHidden()) return;
    for (const [key, poll] of polls) {
      const [project, cwd] = key.split("\0");
      if (poll.listeners.size) loadSeat(project, cwd || undefined, key);
    }
  });
}

/** Give every mount of `key` the answer, and keep it for the next one. */
function publishSeat(key: string, next: ScopedRead): void {
  const previous = answers.get(key);
  // Polls parse fresh objects even when the seat has not moved. Keep the
  // complete answer stable so its phone/board readers do no work for a tick.
  const poll = polls.get(key);
  if (previous && ((previous.failed === next.failed && previous.status === next.status)
    || JSON.stringify(previous) === JSON.stringify(next))) {
    const revision = next.status && revisions.get(next.status);
    if (revision && previous.status) revisions.set(previous.status, revision);
    poll?.waiting.forEach((listener) => listener(previous));
  } else {
    answers.set(key, next);
    poll?.listeners.forEach((listener) => listener(next));
  }
  poll?.waiting.clear();
}

/** One full read's outcome. `started` is the request's place in {@link clock}:
    a reply that lost its race says nothing about the seat any more. */
function settleSeat(project: string, cwd: string | undefined, answer: OrchestratorSeatStatus | null, started: number): void {
  const key = readKey(project, cwd);
  const known = answers.get(key);
  if (!answer && known && started < (validated.get(key) ?? 0)) {
    // A read asked for after this one has already succeeded.
    publishSeat(key, known);
    return;
  }
  let status = answer;
  if (status) {
    if (admitDesignation(project, status, started)) publishDesignation(project, key);
    else {
      const held = identities.get(project);
      if (!held) {
        // A later identity read retired this seat. Only a fresh full read
        // can establish whether creation is available.
        publishSeat(key, known ?? { project, cwd: cwd ?? "", status: null, failed: true });
        return;
      }
      status = withDesignation(status, held);
    }
    validated.set(key, Math.max(started, validated.get(key) ?? 0));
  }
  /* docs/design/ghost-seat.md §5: the seat's feed draws its deputies' blocks
     from this answer, wherever the feed is mounted. */
  if (status?.seat?.conversationId) {
    publishSeatDeputies(status.seat.conversationId, status.deputies ?? []);
    publishSeatProject(status.seat.conversationId, status.seat.project);
  }
  publishSeat(key, {
    project,
    cwd: cwd ?? "",
    /* A failed re-read keeps the last good answer for the SAME project; the
       cache is keyed by project and cwd, so it cannot resurrect another
       checkout's registration status. */
    status: status ?? known?.status ?? identities.get(project) ?? null,
    failed: !answer,
  });
}

/** Which conversation holds the project's seat, asked ahead of the full read
    while no full read has answered. A failure is silent: the full read follows. */
async function loadSeatIdentity(project: string, signal: AbortSignal): Promise<void> {
  const started = ++clock;
  try {
    const body = await readSeatIdentity(project, signal);
    if (signal.aborted || !["ready", "pending", "missing", "revoked", "vacant"].includes(body?.state as string)) return;
    // The identity route omits a revoked conversation. Keep the prior ID
    // solely to close its pane and display the same refusal as a full read.
    const status = parseSeatStatus(body);
    if (body?.state === "revoked") {
      const prior = identities.get(project)?.seat;
      status.seat = prior ? { ...prior, revoked: true } : null;
    }
    if (admitDesignation(project, body?.state === "vacant" ? null : status, started)) publishDesignation(project);
  } catch { /* The full read answers. */ }
}

function loadSeat(project: string, cwd: string | undefined, key: string): void {
  const poll = polls.get(key);
  if (!poll || poll.pending || !poll.controller) return;
  poll.pending = true;
  const { signal } = poll.controller;
  const full = async () => {
    if (signal.aborted) return;
    const started = ++clock;
    try {
      const status = await fetchOrchestratorSeat(project, cwd, signal);
      if (!signal.aborted) settleSeat(project, cwd, status, started);
    } catch (cause) {
      if (!signal.aborted && (cause as { name?: string }).name !== "AbortError") settleSeat(project, cwd, null, started);
    }
  };
  const answered = answers.get(key);
  const discover = projectHasIdentity(project) && (answered ? answered.failed : !cachedSeat(project, cwd));
  void (discover ? headStart(loadSeatIdentity(project, signal)).then(full) : full()).finally(() => { poll.pending = false; });
}

function headStart(read: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([read, new Promise<void>((resolve) => { timer = setTimeout(resolve, IDENTITY_HEAD_START_MS); })])
    .finally(() => clearTimeout(timer));
}

function stopPoll(poll: SeatPoll): void {
  if (poll.timer !== null) clearInterval(poll.timer);
  poll.timer = null;
  poll.controller?.abort();
  poll.controller = null;
}

/** Subscribe to `project`'s seat, starting the key's poll if it is the first. */
function subscribeSeat(project: string, cwd: string | undefined, listener: (read: ScopedRead) => void, fresh = false): () => void {
  const key = readKey(project, cwd);
  let poll = polls.get(key);
  if (!poll) {
    poll = { listeners: new Set(), waiting: new Set(), timer: null, controller: null, pending: false };
    polls.set(key, poll);
  }
  const started = poll;
  started.listeners.add(listener);
  // A mounted hook can leave this scope and return after another surface
  // refreshed its cache. Adopt that answer before an unchanged poll is skipped.
  const cached = answers.get(key);
  if (fresh) started.waiting.add(listener);
  else if (cached) listener(cached);
  if (started.timer === null) {
    started.controller = new AbortController();
    listenForSeatVisibility();
    started.timer = setInterval(() => {
      if (!documentHidden()) loadSeat(project, cwd, key);
    }, SEAT_POLL_MS);
  }
  /* Every arriving surface revalidates, as it always has — it paints the cached
     answer and asks for a fresh one. Surfaces arriving TOGETHER (the dock and
     the board in one commit) find the first read still in flight and share it,
     which is the doubling this guard exists for. */
  loadSeat(project, cwd, key);
  return () => {
    started.waiting.delete(listener);
    started.listeners.delete(listener);
    if (started.listeners.size > 0) return;
    stopPoll(started);
    if (polls.get(key) === started) polls.delete(key);
  };
}

export function resetOrchestratorSeatCacheForTests(): void {
  for (const poll of polls.values()) stopPoll(poll);
  polls.clear();
  answers.clear();
  identities.clear();
  settledAt.clear();
  resetOpeningSeatForTests();
  validated.clear();
  seatConversations = null;
  seatConversationsListeners.clear();
  if (seatConversationsPoll) {
    clearInterval(seatConversationsPoll.timer);
    document.removeEventListener("visibilitychange", seatConversationsPoll.onVisibility);
    seatConversationsPoll.controller.abort();
    seatConversationsPoll = null;
  }
  seatConversationsPending = false;
}

export async function fetchOrchestratorSeat(project: string, cwd?: string, signal?: AbortSignal): Promise<OrchestratorSeatStatus> {
  const query = new URLSearchParams({ project });
  if (cwd) query.set("cwd", cwd);
  const prior = answers.get(readKey(project, cwd))?.status;
  const base = prior && revisions.get(prior);
  const response = await fetch("/api/orchestrator/seat?" + query, {
    signal, headers: { "x-delegatus-seat-base": base ?? "initial" },
  });
  if (!response.ok) throw new Error(`orchestrator seat read failed: ${response.status}`);
  const body = await response.json() as { tick?: unknown; unchanged?: boolean } | null;
  /* The tick's summary rides this answer so the toggle paints its state with the card. */
  seedSeatTickSettings(project, body?.tick);
  const revision = response.headers.get("x-delegatus-seat-revision");
  if (body?.unchanged) {
    if (!prior || !base || revision !== base) throw new Error("unexpected seat revision");
    return prior;
  }
  const status = parseSeatStatus(body);
  if (revision) revisions.set(status, revision);
  return status;
}

/* The seat itself does not depend on the checkout a surface names, unlike the
   registration and preflight a full answer carries. So the designation is kept
   by project, and a scope read for the first time opens the same chat at once. */
const identities = new Map<string, OrchestratorSeatStatus>();

/* Reads of one seat overlap: the poll, a refresh after a rotation, another
   checkout's poll and the identity read. Each takes its place here as it starts
   and again as it settles, and that order decides which of two answers stands. */
let clock = 0;
const settledAt = new Map<string, { started: number; settled: number }>();
/** When the last full read that succeeded for a scope was started. */
const validated = new Map<string, number>();

/** Takes one answer's designation unless a better one is already held. An
    answer asked for after the held one settled always counts. Two that
    overlapped are ordered by seat epoch, then by which was asked for later. */
function admitDesignation(project: string, status: OrchestratorSeatStatus | null, started: number): boolean {
  const held = settledAt.get(project);
  const seat = identities.get(project)?.seat;
  if (held && started < held.settled) {
    const newer = started > held.started;
    if (seat && status?.seat && seat.seatEpoch !== status.seat.seatEpoch ? status.seat.seatEpoch < seat.seatEpoch : !newer) return false;
  }
  settledAt.set(project, { started, settled: ++clock });
  // An identity-only vacancy retires the designation and fences older
  // replies. The create form still needs a successful full read.
  if (!status) {
    identities.delete(project);
    return true;
  }
  const previous = identities.get(project);
  identities.set(project, parseSeatStatus({
    seat: fuller(previous?.seat, status.seat), pending: fuller(previous?.pending, status.pending), exists: status.exists,
    ...(status.seat?.revoked ? { grant: "revoked" } : {}),
  }));
  return true;
}

/** The identity read leaves out what only the full read knows; the same
    designation keeps what is already known about it. */
function fuller<T extends NonNullable<OrchestratorSeatStatus["seat"]>>(known: T | null | undefined, next: T | null): T | null {
  return known && next && !next.mandate && known.revoked === next.revoked && known.conversationId === next.conversationId && known.seatEpoch === next.seatEpoch
    && known.intent.clientRequestId === next.intent.clientRequestId ? { ...known, path: next.path, state: next.state } : next;
}

/** One scope's answer under the designation that stands now. What the answer
    said about another conversation's host, notes or failure goes with it. */
function withDesignation(status: OrchestratorSeatStatus | null, held: OrchestratorSeatStatus): OrchestratorSeatStatus {
  if (!status) return held;
  const { seat, pending, exists } = held;
  if (status.seat?.conversationId === seat?.conversationId && status.seat?.seatEpoch === seat?.seatEpoch) return { ...status, seat, pending, exists };
  return { ...held, viewerMcpRegistered: status.viewerMcpRegistered, previous: status.previous, all: status.all };
}

/** Gives every scope of the project the designation that stands. A reader
    waiting for a validated answer keeps waiting for a full one. */
function publishDesignation(project: string, except?: string): void {
  const held = identities.get(project);
  for (const key of new Set([...answers.keys(), ...polls.keys()])) {
    const [owner, cwd] = key.split("\0");
    if (owner !== project || key === except) continue;
    const known = answers.get(key);
    let read: ScopedRead | null = null;
    if (known) {
      const status = held ? withDesignation(known.status, held) : null;
      if (JSON.stringify(status) !== JSON.stringify(known.status)) answers.set(key, read = { ...known, status });
    } else read = held ? cachedSeat(project, cwd || undefined) : { project, cwd: cwd ?? "", status: null, failed: false };
    const poll = polls.get(key);
    if (read) for (const listener of poll?.listeners ?? []) if (!poll!.waiting.has(listener)) listener(read);
  }
}

function cachedSeat(project: string | null, cwd: string | undefined): ScopedRead | null {
  if (!project) return null;
  const known = answers.get(readKey(project, cwd));
  if (known) return known;
  const status = identities.get(project);
  return status?.seat || status?.pending ? { project, cwd: cwd ?? "", status, failed: false } : null;
}

/**
 * The project's orchestrator seat, polled — and answered at once for a project
 * this tab already read (stale while it revalidates, #1149).
 *
 * The poll is per project and cwd, not per mount ({@link subscribeSeat}): every
 * surface reading the same seat at the same time shares one request per
 * interval, so opening the dock beside the board — or the phone's seat card
 * under its focus view — costs no extra reading of the route.
 *
 * `project` null (Overview, or the panel closed) reads nothing at all.
 */
export function useOrchestratorSeat(project: string | null, cwd?: string): OrchestratorSeatRead {
  const [read, setRead] = useState<ScopedRead | null>(() => cachedSeat(project, cwd));
  /* Every answer carries the project and cwd it answered for, so a scope switch
     invalidates the previous seat HERE, in render, with no effect and no frame
     in which another checkout's preflight appears under this draft. */
  const current = cachedSeat(project, cwd) ?? (
    read && read.project === project && read.cwd === (cwd ?? "") ? read : null
  );

  /* An operator action that MOVED the seat — a designation, a rotation — asks
     for the answer now rather than at the next tick, so it reads past the
     shared poll's in-flight guard: a read that left before the write cannot
     describe it. The answer is published to every surface reading this key. */
  const refresh = useCallback(async () => {
    if (!project) return;
    const started = ++clock;
    settleSeat(project, cwd, await fetchOrchestratorSeat(project, cwd).catch(() => null), started);
  }, [cwd, project]);

  useEffect(() => {
    if (!project) return;
    return subscribeSeat(project, cwd, setRead);
  }, [cwd, project]);

  return { status: current?.status ?? null, failed: current?.failed ?? false, refresh };
}

/** Decisions that start a walk need a read from this visit. A new attempt
    joins the shared poll and waits even if it validates the cached answer. */
export function useValidatedOrchestratorSeat(project: string | null, cwd: string | undefined, attempt: object | null) {
  const [answer, setAnswer] = useState<{ attempt: object | null; read: ScopedRead } | null>(null);
  useEffect(() => {
    if (!project) return;
    return subscribeSeat(project, cwd, (read) => setAnswer({ attempt, read }), true);
  }, [project, cwd, attempt]);
  if (answer && (answer.attempt !== attempt || answer.read.project !== project || answer.read.cwd !== (cwd ?? ""))) {
    setAnswer(null);
    return null;
  }
  return answer?.read ?? null;
}

/**
 * Every conversation ANY project's seat record names (#1841).
 *
 * A surface that spans projects and names none — the Overview's board, whose
 * cards come from every project at once — cannot ask the per-project read for
 * this, so it asks for the cross-project one. One slow status read on the same
 * cadence as the panel's; the record only moves when a seat is designated or
 * rotated.
 *
 * `enabled` false reads nothing at all. A failed attempt keeps the last good
 * answer, exactly as the per-project read does; until the first answer lands
 * the result is null, and a null answer hides nothing anywhere.
 */
export function useSeatConversations(enabled: boolean): SeatRefs | null {
  const [refs, setRefs] = useState<SeatRefs | null>(() => seatConversations);
  useEffect(() => {
    if (!enabled) return;
    return joinSeatConversationsPoll(setRefs);
  }, [enabled]);
  return refs;
}

/* The cross-project read is shared the way the per-project one is: the
   Overview's board and its first-run band (#2166) both read it, and a
   `setInterval` per mount would ask for the same document twice. The first
   mount starts the poll, later ones join it (each revalidating once), and it
   stops when the last one leaves. */
const seatConversationsListeners = new Set<(refs: SeatRefs | null) => void>();
let seatConversationsPoll: { timer: ReturnType<typeof setInterval>; controller: AbortController; onVisibility: () => void } | null = null;
let seatConversationsPending = false;

function loadSeatConversations(): void {
  const poll = seatConversationsPoll;
  if (!poll || seatConversationsPending) return;
  seatConversationsPending = true;
  void fetchSeatConversations(poll.controller.signal)
    .then((answer) => {
      if (JSON.stringify(seatConversations) === JSON.stringify(answer)) return;
      seatConversations = answer;
      for (const listener of seatConversationsListeners) listener(answer);
    })
    .catch(() => {
      /* Keep the last good answer: a dropped poll is not evidence that the
         seats moved, and blanking it would flash every seat task back into
         the rows it was kept out of. */
    })
    .finally(() => { seatConversationsPending = false; });
}

function joinSeatConversationsPoll(listener: (refs: SeatRefs | null) => void): () => void {
  seatConversationsListeners.add(listener);
  // A reader may have been disabled while another surface filled the cache.
  // Adopt that answer even if the revalidation has nothing new to publish.
  listener(seatConversations);
  if (!seatConversationsPoll) {
    const onVisibility = () => {
      if (!documentHidden()) loadSeatConversations();
    };
    seatConversationsPoll = {
      timer: setInterval(() => {
        if (!documentHidden()) loadSeatConversations();
      }, SEAT_POLL_MS),
      controller: new AbortController(),
      onVisibility,
    };
    document.addEventListener("visibilitychange", onVisibility);
  }
  loadSeatConversations();
  return () => {
    seatConversationsListeners.delete(listener);
    if (seatConversationsListeners.size || !seatConversationsPoll) return;
    clearInterval(seatConversationsPoll.timer);
    document.removeEventListener("visibilitychange", seatConversationsPoll.onVisibility);
    seatConversationsPoll.controller.abort();
    seatConversationsPoll = null;
    seatConversationsPending = false;
  };
}

export async function fetchSeatConversations(signal?: AbortSignal): Promise<SeatRefs | null> {
  const response = await fetch("/api/orchestrator/seat?scope=all", signal ? { signal } : undefined);
  if (!response.ok) throw new Error(`orchestrator seat conversations read failed: ${response.status}`);
  return seatConversationsOf((await response.json() as { all?: unknown }).all);
}
