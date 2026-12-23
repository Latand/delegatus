"use client";

import { useEffect, useSyncExternalStore } from "react";

import { WORKSPACE_ROUTES } from "@/lib/team/workspaceRoutes";
import { MEMBER_REQUIRED_CODE, memberInitials, type MessageSender, type TeamView } from "@/lib/team/contract";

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
  /** The board stands and the server has yet to say who reads it: what only
      the owner may read waits, everything else is drawn (`holdOwnerReads`). */
  holding: boolean;
};

/** Who last read the board in this browser: a workspace member, or a reader of
    the whole installation (its owner, or anyone on a solo install). */
export const TEAM_ROLE_KEY = "llvTeamRole";
const WHOLE = "whole", MEMBER = "member";
/** An answer this late is asked for again. */
const ANSWER_MS = 15_000;
const ASK_AGAIN_MS = 2_000;
const ASK_AGAIN_MAX_MS = 30_000;

let state: TeamClientState = { view: null, signInRequired: false, holding: false };
/** Nothing more will be asked about this page's reader. */
let settled = false;
let loading: Promise<void> | null = null;
let fetchWrapped = false;
const listeners = new Set<() => void>();

function emit(next: TeamClientState): void {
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

/** Resolves to whether the server said who reads this page, or that it has no
    such question to answer. */
export async function refreshTeamView(signal?: AbortSignal): Promise<boolean> {
  if (typeof fetch !== "function") return true;
  try {
    const response = await fetch("/api/team", { cache: "no-store", ...(signal ? { signal } : {}) });
    if (response.status === 401) {
      // The next to sign in here may be somebody else.
      rememberRole(null);
      emit({ ...state, signInRequired: true });
      return true;
    }
    if (response.status === 404) {
      emit({ ...state, holding: false });
      return true;
    }
    if (!response.ok) return false;
    const view = (await response.json()) as TeamView;
    rememberRole(workspaceMember(view) ? MEMBER : WHOLE);
    emit({ view, signInRequired: false, holding: false });
    return true;
  } catch {
    return false;
  }
}

/** Asks who reads this page. A page that holds nothing back asks once, and
    the next load asks again; one that waits for the answer asks until it has it. */
async function learnReader(): Promise<void> {
  for (let wait = ASK_AGAIN_MS; ; wait = Math.min(wait * 2, ASK_AGAIN_MAX_MS)) {
    if (await refreshTeamView(AbortSignal.timeout(ANSWER_MS)) || !state.holding) break;
    await new Promise(resolve => setTimeout(resolve, wait));
    if (!state.holding) break;
  }
  settled = true;
}

/** Called as the board is first drawn. A browser last read by the owner, or on
    a solo install, starts everything at once; any other board stands as soon
    and keeps back only what a member may not read, until the server says who
    this is. A role that changed since is corrected by the same answer. */
export function holdOwnerReads(): void {
  if (typeof window === "undefined" || settled || state.holding || state.view || state.signInRequired) return;
  if (rememberedRole() !== WHOLE) state = { ...state, holding: true };
}

/** Whether the owner's own streams and polls stay closed on this page. */
export function ownerReadsWithheld(): boolean {
  return state.holding || workspaceMember(state.view);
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

/** Only installation reads have the same denial for every query. Never
 * remember a refusal for a project, conversation, write or another origin. */
function watchInstallationReads(original: typeof fetch, origin: string) {
  const refused = new Set<string>();
  let authority: TeamView | null = null;
  return async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const view = state.view;
    if (authority !== view) {
      refused.clear();
      authority = view;
    }
    const [input, init] = args;
    const request = input instanceof Request ? input : null;
    const method = init?.method ?? request?.method ?? "GET";
    if (method !== "GET" || (view && !workspaceMember(view))) return original(...args);
    const url = new URL(request?.url ?? String(input), origin);
    if (url.origin !== origin || WORKSPACE_ROUTES[url.pathname as keyof typeof WORKSPACE_ROUTES] !== "owner") return original(...args);
    if (refused.has(url.pathname)) return Response.json({ code: "workspace_forbidden" }, { status: 403 });
    const response = await original(...args);
    if (response.status === 403) {
      const body = await response.clone().json().catch(() => null);
      if (body?.code === "workspace_forbidden" && authority === view && state.view === view) refused.add(url.pathname);
    }
    return response;
  };
}

function ensureLoaded(): void {
  if (typeof window === "undefined") return;
  loading ??= learnReader();
  if (fetchWrapped || typeof window.fetch !== "function") return;
  fetchWrapped = true;
  const original = window.fetch.bind(window);
  const read = watchInstallationReads(original, window.location.origin);

  const watched = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const response = await read(...args);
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
  useEffect(ensureLoaded, []);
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
  settled = true;
  emit({ view, signInRequired, holding: false });
}

/** Tests only: the page has asked nothing yet. */
export function resetTeamClientForTests(): void {
  loading = null;
  settled = false;
  emit({ view: null, signInRequired: false, holding: false });
}
