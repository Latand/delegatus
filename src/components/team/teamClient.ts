"use client";

import { useEffect, useSyncExternalStore } from "react";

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
};

let state: TeamClientState = { view: null, signInRequired: false, asked: 0 };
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

/** Installation reads wait until this page knows its reader. */
export function ownerReadsWithheld(): boolean {
  const { view, signInRequired } = state;
  return signInRequired || !(view?.mode === "solo" || view?.me?.role === "owner");
}

export function useOwnerReadsWithheld(): boolean {
  return useSyncExternalStore(subscribe, ownerReadsWithheld, () => true);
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
    const response = await fetch(EARLY_READER_URL, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
    /* An answer that a later question already answered changes nothing. */
    if (response.status === 401) {
      if (asked > state.asked) emit({ ...state, signInRequired: true, asked });
      return;
    }
    if (!response.ok) return;
    const view: unknown = await response.json();
    if (asked > state.asked && usableTeamView(view)) emit({ view, signInRequired: false, asked });
  } catch {
    /* Keep any confirmed reader. Opening a page retries below. */
  }
}

/** A restart during opening must not leave the board without a reader.
    All subscribers share this one opening request and its retries. */
async function learnReader(): Promise<void> {
  for (let delay = 2_000; ; delay = Math.min(delay * 2, 30_000)) {
    await refreshTeamView();
    if (state.view || state.signInRequired) return;
    await new Promise(resolve => setTimeout(resolve, delay));
    if (state.view || state.signInRequired) return;
  }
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
  if (asked > state.asked) emit({ view, signInRequired: false, asked });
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
  /* Reads answers only: nothing is retried or changed. A clone is
     read only for a 401, which is rare and small. */
  const watched = async (...args: Parameters<typeof fetch>): Promise<Response> => {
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
  emit({ view, signInRequired, asked: askReader() });
}
