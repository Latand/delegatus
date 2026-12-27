"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";

import { documentHidden } from "@/lib/client/hiddenTraffic";
import type { FileEntry } from "@/lib/types";
import { readTeamAuthority, subscribeTeamAuthority } from "../team/teamClient";
import { SEAT_POLL_MS } from "./useOrchestratorSeat";

/** How long one read may take before the seat says it could not be opened. */
export const SEAT_TRANSCRIPT_TIMEOUT_MS = 1_800;

type EntryState = "opening" | "ready" | "missing" | "pending" | "unavailable" | "denied";
interface Snapshot { file: FileEntry | null; state: EntryState }
interface EntryAnswer { file?: Partial<FileEntry> & { path?: string }; attention?: { complete?: boolean } }
interface Selection { conversationId: string; recordedPath: string | null }

const OPENING: Snapshot = { file: null, state: "opening" };
/** What the entry leaves out when the server cannot establish it. */
const UNKNOWN = { parent: null, proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null };

const REFUSED: Record<number, EntryState> = { 401: "denied", 403: "denied", 404: "missing", 409: "pending" };

/** One read by durable id. A seat recorded before its conversation was
    registered is known by the path kept with it, so that is asked on a miss. */
async function readEntry(selection: Selection, signal: AbortSignal): Promise<{ state: EntryState } | { state: "ready"; answer: EntryAnswer }> {
  const ask = (query: Record<string, string>) =>
    fetch(`/api/conversations/entry?${new URLSearchParams(query)}`, { signal, cache: "no-store" });
  let response = await ask({ conversationId: selection.conversationId });
  const byPath = response.status === 404 && selection.recordedPath !== null;
  if (byPath) response = await ask({ path: selection.recordedPath! });
  if (!response.ok) return { state: REFUSED[response.status] ?? "unavailable" };
  const answer = await response.json() as EntryAnswer;
  if (!answer.file?.path) return { state: "unavailable" };
  if (byPath) {
    if ((answer.file.conversationId ?? selection.conversationId) !== selection.conversationId) return { state: "missing" };
    answer.file.conversationId = selection.conversationId;
  }
  return { state: "ready", answer };
}

/** The answer over what is already on screen, by reference when nothing moved,
    so an unchanged poll re-renders nothing. Facts the server could not read this
    time keep their last reading. */
function settled(previous: FileEntry | null, answer: EntryAnswer): FileEntry {
  const known = answer.attention?.complete === false && previous?.path === answer.file!.path ? previous : null;
  const next = { ...known, ...answer.file } as FileEntry;
  return previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}

/* One clock per open selection. The dock, the phone card, its sheet and the
   focused conversation of one seat share it, and a hand-off between them within
   a commit keeps the request already running. */
const selections = new Map<string, ReturnType<typeof openSelection>>();
/* The last answer of a selection this tab left. Coming back paints it in the
   first commit and asks again at once; a refusal takes it off the screen. */
const remembered = new Map<string, Snapshot>();
const REMEMBERED_SEATS = 16;

export function resetConversationEntriesForTests(): void {
  selections.clear();
  remembered.clear();
}

function openSelection(key: string, selection: Selection) {
  const listeners = new Set<() => void>();
  let snapshot = remembered.get(key) ?? OPENING;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: AbortController | undefined;
  let lastStart = -Infinity;

  const publish = (next: Snapshot) => {
    if (next.file === snapshot.file && next.state === snapshot.state) return;
    snapshot = next;
    listeners.forEach((listener) => listener());
  };
  const schedule = () => {
    clearTimeout(timer);
    if (!listeners.size || flight || documentHidden()) return;
    const wait = lastStart + SEAT_POLL_MS - performance.now();
    if (wait > 0) timer = setTimeout(schedule, Math.ceil(wait));
    else start();
  };
  const start = () => {
    clearTimeout(timer);
    flight?.abort();
    lastStart = performance.now();
    const controller = new AbortController();
    flight = controller;
    const finish = (next: Snapshot) => {
      if (flight !== controller) return;
      clearTimeout(deadline);
      flight = undefined;
      publish(next);
      schedule();
    };
    /* A read that failed says nothing about the conversation: an open chat stays
       open on it. A refusal or a confirmed absence closes it. */
    const settle = (state: EntryState) => finish(state === "denied" || state === "missing" || !snapshot.file
      ? { file: null, state } : snapshot);
    const deadline = setTimeout(() => { settle("unavailable"); controller.abort(); }, SEAT_TRANSCRIPT_TIMEOUT_MS);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    readEntry(selection, controller.signal).then((read) => {
      if (!("answer" in read)) return settle(read.state);
      const file = settled(snapshot.file, read.answer);
      // An older generation than the one on screen is a late answer.
      if ((file.generation ?? 0) < (snapshot.file?.generation ?? 0)) return settle("unavailable");
      finish({ file, state: "ready" });
    }).catch(() => settle("unavailable"));
  };

  const shared = {
    read: () => snapshot,
    retry: () => {
      if (!snapshot.file) publish(OPENING);
      start();
    },
    join(listener: () => void) {
      listeners.add(listener);
      document.addEventListener("visibilitychange", schedule);
      schedule();
      return () => {
        listeners.delete(listener);
        queueMicrotask(() => {
          if (listeners.size) return;
          if (selections.get(key) === shared) selections.delete(key);
          remembered.delete(key);
          if (snapshot.file) remembered.set(key, snapshot);
          if (remembered.size > REMEMBERED_SEATS) remembered.delete(remembered.keys().next().value!);
          document.removeEventListener("visibilitychange", schedule);
          clearTimeout(timer);
          flight?.abort();
          flight = undefined;
        });
      };
    },
  };
  return shared;
}

/** Whose answer this is: a change of member never shows the previous one's. */
function reader(): string | null {
  const { view, signInRequired } = readTeamAuthority();
  return signInRequired ? null : view?.me?.id ?? "";
}

/** A board row adds what only the whole board knows — a parent, a flow's
    question, a wait for input — to the conversation the entry already opened.
    It never opens one, and the newer reading of a shared fact wins. */
function decorated(entry: FileEntry, row: FileEntry | undefined): FileEntry {
  if (!row) return { ...UNKNOWN, ...entry };
  if (row.mtime > entry.mtime) return { ...entry, ...row };
  return {
    ...row, ...entry,
    attentionDismissal: entry.attentionDismissal ?? (row.attentionDismissal?.by.kind === "system" ? row.attentionDismissal : undefined),
    // The board also counts a running agent's background work.
    ...(row.mtime === entry.mtime && row.agentActivity ? { agentActivity: row.agentActivity } : {}),
  };
}

export interface ConversationEntryRead {
  file: FileEntry | null;
  transcriptMissing: boolean;
  transcriptPending: boolean;
  /** The read failed, the conversation is still starting, or this member may not read it. */
  transcriptUnavailable: boolean;
  transcriptDenied: boolean;
  retryTranscript: () => void;
}

/**
 * The seat's conversation, read by its durable id. Opening it takes one bounded
 * request and never waits for a board: a seat outside the board's window, under
 * a former project key or at a renamed path answers the same way.
 */
export function useConversationEntry(
  project: string,
  seat: { conversationId: string | null; seatEpoch: number; path?: string | null } | null | undefined,
  files: readonly FileEntry[],
): ConversationEntryRead {
  const principal = useSyncExternalStore(subscribeTeamAuthority, reader, () => null);
  const id = seat?.conversationId ?? null;
  const recordedPath = seat?.path ?? null;
  const key = principal !== null && id ? JSON.stringify([principal, project, id, seat?.seatEpoch]) : null;
  const subscribe = useCallback((listener: () => void) => {
    if (!key || !id) return () => {};
    let shared = selections.get(key);
    if (!shared) selections.set(key, shared = openSelection(key, { conversationId: id, recordedPath }));
    return shared.join(listener);
  // The recorded path may follow the seat's current file; the selection is its id.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, id]);
  const answer = useSyncExternalStore(subscribe, () => (key ? selections.get(key)?.read() ?? remembered.get(key) : undefined) ?? OPENING, () => OPENING);
  const entry = answer.file;
  const row = useMemo(() => (entry ? files.find((file) => file.path === entry.path && file.conversationId === entry.conversationId) : undefined),
    [entry, files]);
  const file = useMemo(() => entry && decorated(entry, row), [entry, row]);
  const retryTranscript = useCallback(() => { if (key) selections.get(key)?.retry(); }, [key]);
  return {
    file,
    transcriptMissing: answer.state === "missing",
    transcriptPending: key !== null && answer.state === "opening",
    transcriptUnavailable: id !== null && (principal === null || ["unavailable", "denied", "pending"].includes(answer.state)),
    transcriptDenied: answer.state === "denied",
    retryTranscript,
  };
}
