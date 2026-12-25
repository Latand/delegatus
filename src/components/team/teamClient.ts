"use client";

import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";

import { WORKSPACE_ROUTES } from "@/lib/team/workspaceRoutes";
import { EARLY_READER_MAX_AGE_MS, EARLY_READER_PATIENCE_MS, EARLY_READER_URL, takeEarlyReader, type EarlyReader } from "@/lib/client/earlyReader";
import { askReader } from "@/lib/client/readerEvidence";
import { MEMBER_REQUIRED_CODE, memberInitials, type MessageSender, type TeamView, type WorkspacesView } from "@/lib/team/contract";

import { openWorkspaces, readConfirmedWorkspaces, readWorkspacesAsked } from "./workspacesClient";

/*
 * The browser's view of the team (sign-in-and-team §4.4): fetched once per
 * page from `GET /api/team` and shared by every component that draws a name.
 * A solo install answers `mode: "solo"` and nothing here draws anything.
 *
 * It is also the one place that learns a session ended: any `/api/*` answer
 * of 401 member_required (a revoked member, an expired session, a sign-out on
 * another tab) flips `signInRequired`, and the shell shows the sign-in panel.
 */

type TeamClientState = {
  view: TeamView | null;
  signInRequired: boolean;
  /** When the answer above was asked for (`readerEvidence.ts`). */
  asked: number;
  holding: boolean;
};

let state: TeamClientState = { view: null, signInRequired: false, asked: 0, holding: false };

/** Who last read the board in this browser: a workspace member, or a reader of
    the whole installation (its owner, or anyone on a solo install). */
export const TEAM_ROLE_KEY = "llvTeamRole";
const WHOLE = "whole", MEMBER = "member";
/** An answer this late is asked for again. */
const ANSWER_MS = 15_000;
const ASK_AGAIN_MS = 2_000;
const ASK_AGAIN_MAX_MS = 30_000;

let loading: Promise<void> | null = null;
let fetchWrapped = false;
const listeners = new Set<() => void>();

function emit(next: TeamClientState): void {
  if (next.signInRequired) rememberRole(null);
  else if (next.view) rememberRole(workspaceMember(next.view) ? MEMBER : WHOLE);
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Passive authority observation for the existing files cache. */
export const subscribeTeamAuthority = subscribe;
export const readTeamAuthority = () => state;

function rememberedRole(): string | null {
  try { return window.localStorage.getItem(TEAM_ROLE_KEY); } catch { return null; }
}

function rememberRole(role: string | null): void {
  try {
    if (role) window.localStorage.setItem(TEAM_ROLE_KEY, role);
    else window.localStorage.removeItem(TEAM_ROLE_KEY);
  } catch { /* private mode: the next load asks before it reads */ }
}

/** Whether a 200 is an answer: solo, or a team that names its caller. */
function usableTeamView(value: unknown): value is TeamView {
  const view = value as Partial<TeamView> | null;
  if (!view || typeof view !== "object") return false;
  return view.mode === "solo"
    || (view.mode === "team" && typeof view.me?.id === "string" && typeof view.me.role === "string" && Array.isArray(view.members));
}

/** Whether the two answers name one reader. */
export function sameReader(view: TeamView, workspaces: WorkspacesView): boolean {
  if (view.mode === "solo" || workspaces.mode === "solo") return view.mode === workspaces.mode;
  return view.me?.id === workspaces.reader?.id && view.me?.role === workspaces.reader?.role;
}

export async function refreshTeamView(): Promise<void> {
  if (typeof fetch !== "function") return;
  const asked = askReader();
  try {
    const response = await fetch(EARLY_READER_URL, { cache: "no-store", signal: AbortSignal.timeout(ANSWER_MS) });
    /* An answer that a later question already answered changes nothing. */
    if (response.status === 401) {
      if (asked > state.asked) emit({ ...state, signInRequired: true, asked });
      return;
    }
    if (response.status === 404 && asked > state.asked) {
      emit({ ...state, holding: false, asked });
      return;
    }
    if (!response.ok) return;
    const view: unknown = await response.json();
    if (asked > state.asked && usableTeamView(view)) emit({ view, signInRequired: false, asked, holding: false });
  } catch {
    // The opening read retries while owner reads are held.
  }
}

/** Asks who reads this page. A page that holds nothing back asks once, and
    the next load asks again; one that waits for the answer asks until it has it. */
async function learnReader(): Promise<void> {
  for (let wait = ASK_AGAIN_MS; ; wait = Math.min(wait * 2, ASK_AGAIN_MAX_MS)) {
    await refreshTeamView();
    if (!state.holding || state.signInRequired) break;
    await new Promise(resolve => setTimeout(resolve, wait));
    if (!state.holding) break;
  }
}

/** Called as the board is first drawn. A browser last read by the owner, or on
    a solo install, starts everything at once; any other board stands as soon
    and keeps back only what a member may not read, until the server says who
    this is. A role that changed since is corrected by the same answer. */
export function holdOwnerReads(): void {
  if (typeof window === "undefined" || state.asked || state.holding || state.view || state.signInRequired) return;
  if (rememberedRole() !== WHOLE) state = { ...state, holding: true };
}

/** Whether the owner's own streams and polls stay closed on this page. */
export function ownerReadsWithheld(): boolean {
  return state.signInRequired || state.holding || workspaceMember(state.view);
}

export function workspaceMember(view: TeamView | null): boolean {
  return view?.mode === "team" && view.me?.role === "member";
}

/** True for a member, and on a board that does not know its reader yet. */
export function useOwnerReadsWithheld(): boolean {
  return useSyncExternalStore(subscribe, ownerReadsWithheld, () => false);
}

/** Whether this browser was last read by a member, before the server answers. */
export function lastReadByMember(): boolean {
  return state.view ? workspaceMember(state.view) : rememberedRole() === MEMBER;
}

/** How long the document's answer waits for its confirmation alone. */
const OPENING_CONFIRMATION_MS = 500;

function documentTeamView(text: string | null): TeamView | null {
  try {
    const view: unknown = text === null ? null : JSON.parse(text);
    return usableTeamView(view) ? view : null;
  } catch {
    return null;
  }
}

/** The document's answer about the team, once the workspaces the application
    asked for itself name the same reader; otherwise the application's own
    question. That one also leaves when either of the two keeps the page
    waiting, and the first usable answer wins. */
async function openingTeamView(held: EarlyReader, confirmed: Promise<void>): Promise<void> {
  let own: Promise<void> | undefined;
  const ask = () => (own ??= learnReader().then(() => { if (state.view) held.stop.abort(); }));
  let timer = setTimeout(ask, Math.max(0, held.at + EARLY_READER_PATIENCE_MS - Date.now()));
  const view = documentTeamView(await held.answer);
  clearTimeout(timer);
  if (!view) return ask();
  timer = setTimeout(ask, OPENING_CONFIRMATION_MS);
  await confirmed;
  clearTimeout(timer);
  const workspaces = readConfirmedWorkspaces();
  const asked = readWorkspacesAsked();
  if (!workspaces || !sameReader(view, workspaces) || Date.now() - held.at > EARLY_READER_MAX_AGE_MS) return ask();
  if (asked > state.asked) emit({ view, signInRequired: false, asked, holding: false });
}

/** On a page whose head asked for the team and fetched a saved board, ask who is
    reading now. Runs as the module loads, before React has drawn anything;
    tests open further pages. */
export function openReader(): void {
  const early = takeEarlyReader();
  loading = early ? openingTeamView(early, openWorkspaces()) : null;
}
openReader();

function ensureLoaded(): void {
  if (typeof window === "undefined") return;
  loading ??= learnReader();
  if (fetchWrapped || typeof window.fetch !== "function") return;
  fetchWrapped = true;
  const original = window.fetch.bind(window);
  const origin = window.location.origin;

  const watched = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    // A settings read can mount alongside the board. Only installation GETs
    // wait for the reader. Project reads and writes go to their own gates.
    const [input, init] = args;
    const request = input instanceof Request ? input : null;
    if (ownerReadsWithheld() && (init?.method ?? request?.method ?? "GET") === "GET") {
      const url = new URL(request?.url ?? String(input), origin);
      if (url.origin === origin && WORKSPACE_ROUTES[url.pathname as keyof typeof WORKSPACE_ROUTES] === "owner") {
        if (state.holding && !state.signInRequired) await loading;
        if (ownerReadsWithheld()) return Response.json({ code: "workspace_forbidden" }, { status: 403 });
      }
    }
    const response = await original(...args);
    if (response.status === 401) {
      void response.clone().json().then((body: { code?: unknown }) => {
        if (body?.code === MEMBER_REQUIRED_CODE && !state.signInRequired) emit({ ...state, signInRequired: true });
      }).catch(() => {});
    }
    return response;
  };
  window.fetch = Object.assign(watched, original) as typeof fetch;
}

/** Asks who reads this page, once, whatever is drawn meanwhile. */
export function useTeamLoaded(): void {
  useLayoutEffect(ensureLoaded, []);
}

/** The team view; `load` asks the server once per page. Only the shell's
    guard and the team pages load it — a row that merely draws a name reads
    whatever is already here, so a component rendered on its own (a test, a
    fixture) asks nothing. */
export function useTeamView(options: { load?: boolean } = {}): TeamView | null {
  const load = options.load !== false;
  useEffect(() => {
    if (load) ensureLoaded();
  }, [load]);
  return useSyncExternalStore(subscribe, () => state.view, () => null);
}

export function useSignInRequired(): boolean {
  useEffect(ensureLoaded, []);
  return useSyncExternalStore(subscribe, () => state.signInRequired, () => false);
}

/** This browser's member as a sender, in a team; null otherwise. Passive. */
export function useMeAsSender(): MessageSender | null {
  const view = useTeamView({ load: false });
  const me = view?.mode === "team" ? view.me : null;
  return me ? { memberId: me.id, name: me.name, color: me.color, initials: memberInitials(me.name) } : null;
}

/** Tests only. */
export function setTeamViewForTests(view: TeamView | null, signInRequired = false): void {
  loading = Promise.resolve();
  emit({ view, signInRequired, asked: askReader(), holding: false });
}

/** Tests only: the page has asked nothing yet. */
export function resetTeamClientForTests(): void {
  loading = null;
  fetchWrapped = false;
  emit({ view: null, signInRequired: false, asked: 0, holding: false });
}
