"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";

import { forgetLogTail } from "@/hooks/useLogTail";
import { documentHidden } from "@/lib/client/hiddenTraffic";
import type { FileEntry } from "@/lib/types";
import { readTeamAuthority, subscribeTeamAuthority } from "../team/teamClient";
import { readConfirmedWorkspaces, subscribeConfirmedWorkspaces } from "../team/workspacesClient";
import type { OrchestratorSeatStatus } from "./seatState";
import { SEAT_POLL_MS } from "./useOrchestratorSeat";

/** How long one read may take before the seat says it could not be opened. */
export const SEAT_TRANSCRIPT_TIMEOUT_MS = 1_800;

/** `starting`: the conversation exists and has written no transcript yet. */
type EntryState = "opening" | "starting" | "ready" | "missing" | "unavailable" | "denied";
interface Snapshot { file: FileEntry | null; state: EntryState; attentionKnown: boolean }
interface EntryAnswer { file?: Partial<FileEntry> & { path?: string }; attention?: { complete?: boolean } }

const OPENING: Snapshot = { file: null, state: "opening", attentionKnown: true };
/** What the entry leaves out when the server cannot establish it. */
const UNKNOWN = { parent: null, proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null };

const REFUSED: Record<number, EntryState> = { 401: "denied", 403: "denied", 404: "missing", 409: "starting" };

/** A pasted path can identify a current conversation. A designated seat
    always uses its ID, even when the lookup fails. */
async function readEntry(query: string, signal: AbortSignal): Promise<{ state: EntryState } | { state: "ready"; answer: EntryAnswer }> {
  const response = await fetch(`/api/conversations/entry?${query}`, { signal, cache: "no-store", priority: "high" });
  if (!response.ok) return { state: REFUSED[response.status] ?? "unavailable" };
  const answer = await response.json() as EntryAnswer;
  return answer.file?.path ? { state: "ready", answer } : { state: "unavailable" };
}

/** What may be asking the operator something. Without proof that it still does,
    none of it is shown and none of it can be answered. */
const ASKS = ["pendingQuestion", "pendingPermission", "waitingInput", "attentionDismissal"] as const;

/** The answer over what is already on screen, by reference when nothing moved,
    so an unchanged poll re-renders nothing. Facts the server could not read this
    time keep their last reading; what waits on the operator does not. */
function settled(previous: FileEntry | null, answer: EntryAnswer): FileEntry {
  const incomplete = answer.attention?.complete === false;
  const next = { ...(incomplete && previous?.path === answer.file!.path ? previous : null), ...answer.file } as FileEntry;
  if (incomplete) for (const key of ASKS) delete next[key];
  return previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
}

/* One clock per open selection. The dock, the phone card, its sheet and the
   focused conversation of one seat share it, and a hand-off between them within
   a commit keeps the request already running. */
const selections = new Map<string, ReturnType<typeof openSelection>>();
/* The last answer of a selection this tab left, on an installation without a
   team. Coming back paints it in the first commit and asks again at once. A
   member's grant can end while they are away, so they wait for a fresh answer. */
const remembered = new Map<string, Snapshot>();
const REMEMBERED_SEATS = 16;
const solo = () => {
  const { view, signInRequired } = readTeamAuthority();
  return !signInRequired && view?.mode === "solo";
};

export function resetConversationEntriesForTests(): void {
  selections.clear();
  remembered.clear();
  member = { mark: null, epoch: 0 };
  grants.clear();
}

function openSelection(key: string, query: string, recordedPath: string | null, permitted: () => boolean) {
  const listeners = new Set<() => void>();
  let snapshot = (solo() ? remembered.get(key) : undefined) ?? OPENING;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: AbortController | undefined;
  let lastStart = -Infinity;

  /** The feed's own copy of the transcript goes with the entry that opened it. */
  const forget = () => {
    for (const path of new Set([snapshot.file?.path, recordedPath])) if (path) forgetLogTail(path);
  };
  const publish = (next: Snapshot) => {
    if (next.file === snapshot.file && next.state === snapshot.state && next.attentionKnown === snapshot.attentionKnown) return;
    snapshot = next;
    listeners.forEach((listener) => listener());
  };
  const schedule = () => {
    clearTimeout(timer);
    // A confirmed absence stays settled until Re-bind or another designation.
    if (!listeners.size || flight || snapshot.state === "missing" || documentHidden()) return;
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
    const settle = (state: EntryState) => {
      if (state === "denied") forget();
      finish(state === "denied" || state === "missing" || !snapshot.file ? { file: null, state, attentionKnown: true } : snapshot);
    };
    const deadline = setTimeout(() => { settle("unavailable"); controller.abort(); }, SEAT_TRANSCRIPT_TIMEOUT_MS);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    readEntry(query, controller.signal).then((read) => {
      if (!("answer" in read)) return settle(read.state);
      const file = settled(snapshot.file, read.answer);
      // An older generation than the one on screen is a late answer.
      if ((file.generation ?? 0) < (snapshot.file?.generation ?? 0)) return settle("unavailable");
      finish({ file, state: "ready", attentionKnown: read.answer.attention?.complete !== false });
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
          if (!permitted()) forget();
          // A pasted path can be reassigned before the next visit.
          else if (snapshot.file && solo() && query.startsWith("conversationId=")) remembered.set(key, snapshot);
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

/* Whose answers these are. The team and workspace views arrive after the page
   does, and learning who the reader is changes nothing about an answer the
   server already gave them. A different member, role or grant over the project
   does: everything opened before it is closed and asked for again. */
let member: { mark: string | null; epoch: number } = { mark: null, epoch: 0 };
const grants = new Map<string, { mark: string; epoch: number }>();

function reader(project: string): string | null {
  const { view, signInRequired } = readTeamAuthority();
  if (signInRequired) {
    if (member.mark !== "") member = { mark: "", epoch: member.epoch + 1 };
    return null;
  }
  if (view) {
    const mark = JSON.stringify([view.mode, view.me?.id, view.me?.role]);
    if (member.mark !== mark) member = { mark, epoch: member.epoch + (member.mark ? 1 : 0) };
  }
  const workspaces = readConfirmedWorkspaces();
  const held = grants.get(project);
  if (workspaces?.mode === "team" && workspaces.reader && (!view || workspaces.reader.id === view.me?.id)) {
    const mark = JSON.stringify([workspaces.reader.id, workspaces.reader.role, workspaces.canManage, [...workspaces.managedWorkspaceIds ?? []].sort(),
      workspaces.workspaces.filter(({ projects }) => projects.includes(project)).map(({ id }) => id).sort()]);
    if (held?.mark !== mark) grants.set(project, { mark, epoch: held ? held.epoch + 1 : 0 });
  }
  return `${member.epoch}.${grants.get(project)?.epoch ?? 0}`;
}
const subscribeReader = (listener: () => void) => {
  const left = [subscribeTeamAuthority(listener), subscribeConfirmedWorkspaces(listener)];
  return () => left.forEach((leave) => leave());
};

/** What only the whole board knows about a conversation, or knows when the
    entry does not say. The entry's own reading always wins. */
const DECORATION = [
  "parent", "parentRemoved", "projectName", "projectOwnership", "worktree", "sessionStartedAt", "spawnOrigin", "telegramReport", "handoff",
  "userAuthored", "authorshipUnverified", "autoTitle", "titleRevision", "renamable", "model", "launchModel", "effort", "fast", "serviceTier",
  "controlHost", "pid", "proc", "plan", "goal", "ctx", "pendingWakeup", "lastTurn", "lastAssistantMessageAt", "lastAgentWorkAt", "memoryCap", "rateLimit",
  "flow", "review", "durableLineage", "predecessorPath", "predecessorLabel", "migratedTo", "supersededBy", "continues", "migration", "switchHold",
  "switchApplying", "stuckDelivery", "operatorAsk", "attentionRoute", "bridgeAsk", "bridgeAsks", "spawn", "launch",
] as const satisfies readonly (keyof FileEntry)[];

/** A board row adds what only the whole board knows to the conversation the
    entry already opened. It never opens one, and a row about another generation
    of it says nothing. */
function decorated({ file: entry, attentionKnown }: Snapshot, row: FileEntry | undefined): FileEntry | null {
  if (!entry) return null;
  if (!row) return { ...UNKNOWN, ...entry };
  const added: Partial<FileEntry> = {};
  const add = (key: keyof FileEntry) => { if (row[key] !== undefined) Object.assign(added, { [key]: row[key] }); };
  for (const key of DECORATION) add(key);
  /* A question belongs to the bytes it was read from: the row's stands until the
     entry has read further, and only while the entry could tell what waits. */
  if (attentionKnown && row.mtime >= entry.mtime) {
    add("pendingQuestion");
    add("waitingInput");
    if (row.attentionDismissal?.by.kind === "system") add("attentionDismissal");
    // The board also counts a running agent's background work.
    if (row.mtime === entry.mtime) add("agentActivity");
  }
  return { ...UNKNOWN, ...added, ...entry, ...(added.agentActivity ? { agentActivity: added.agentActivity } : {}) };
}

export interface ConversationEntryRead {
  file: FileEntry | null;
  transcriptMissing: boolean;
  /** Still opening, or the conversation has written nothing yet. */
  transcriptPending: boolean;
  /** The server confirmed a launch without a readable transcript yet. */
  transcriptStarting: boolean;
  /** The read failed, or this member may not read it. */
  transcriptUnavailable: boolean;
  transcriptDenied: boolean;
  /** The conversation is open and nobody can say whether it waits on the
      operator: its last records did not settle it, or the record of what they
      dismissed could not be read. */
  attentionUnavailable: boolean;
  retryTranscript: () => void;
}

/**
 * The seat's conversation, read by its durable id. Opening it takes one bounded
 * request and never waits for a board: a seat outside the board's window, under
 * a former project key or at a renamed path answers the same way.
 */
export function useConversationEntry(
  project: string,
  seat: Pick<NonNullable<OrchestratorSeatStatus["seat"]>, "conversationId" | "seatEpoch" | "revoked"> & { path?: string | null } | null | undefined,
  files: readonly FileEntry[],
  linkPath?: string | null,
): ConversationEntryRead {
  const readReader = useCallback(() => reader(project), [project]);
  const principal = useSyncExternalStore(subscribeReader, readReader, () => null);
  const id = seat?.conversationId ?? null;
  const recordedPath = seat?.path ?? linkPath ?? null;
  const path = !seat && linkPath?.endsWith(".jsonl") ? linkPath : null;
  const query = useMemo(() => id ? new URLSearchParams({ conversationId: id }).toString()
    : path ? new URLSearchParams({ path }).toString() : null, [id, path]);
  const key = principal !== null && query && !seat?.revoked ? JSON.stringify([principal, project, query, seat?.seatEpoch]) : null;
  const subscribe = useCallback((listener: () => void) => {
    if (!key || !query) return () => {};
    let shared = selections.get(key);
    if (!shared) selections.set(key, shared = openSelection(key, query, recordedPath, () => reader(project) === principal));
    return shared.join(listener);
  // The recorded path may follow the seat's current file; the selection is its id.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, query]);
  const answer = useSyncExternalStore(subscribe, () => (key ? selections.get(key)?.read() ?? (solo() ? remembered.get(key) : undefined) : undefined) ?? OPENING, () => OPENING);
  const entry = answer.file;
  const row = useMemo(() => (entry ? files.find((file) => file.path === entry.path && file.conversationId === entry.conversationId
    && file.generation === entry.generation) : undefined), [entry, files]);
  const file = useMemo(() => decorated(answer, row), [answer, row]);
  const retryTranscript = useCallback(() => { if (key) selections.get(key)?.retry(); }, [key]);
  return {
    file,
    transcriptMissing: answer.state === "missing",
    transcriptStarting: answer.state === "starting",
    transcriptPending: key !== null && (answer.state === "opening" || answer.state === "starting"),
    transcriptUnavailable: query !== null && (key === null || answer.state === "unavailable" || answer.state === "denied"),
    transcriptDenied: answer.state === "denied" || !!seat?.revoked || (query !== null && principal === null),
    attentionUnavailable: file !== null && !answer.attentionKnown,
    retryTranscript,
  };
}
