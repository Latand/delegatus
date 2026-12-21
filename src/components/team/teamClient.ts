"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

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
};

let state: TeamClientState = { view: null, signInRequired: false };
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

export async function refreshTeamView(): Promise<void> {
  if (typeof fetch !== "function") return;
  try {
    const response = await fetch("/api/team", { cache: "no-store" });
    if (response.status === 401) {
      emit({ ...state, signInRequired: true });
      return;
    }
    if (!response.ok) return;
    emit({ view: (await response.json()) as TeamView, signInRequired: false });
  } catch {
    /* the next page load asks again */
  }
}

export function workspaceMember(view: TeamView | null): boolean {
  return view?.mode === "team" && view.me?.role === "member";
}

export function useWorkspaceMember(): boolean {
  return workspaceMember(useTeamView({ load: false }));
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
  loading ??= refreshTeamView();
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

/** Decide which streams and polls to mount before the board starts.
 * A missing team endpoint must never hold the boot shell indefinitely. */
export function useViewerReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    ensureLoaded();
    let active = true;
    const finish = () => { if (active) setReady(true); };
    const timer = setTimeout(finish, 1500);
    void loading?.then(finish);
    return () => { active = false; clearTimeout(timer); };
  }, []);
  return ready;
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
  emit({ view, signInRequired });
}
