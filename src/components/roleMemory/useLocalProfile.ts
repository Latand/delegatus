"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { HistoryPage, ProfileAction, ProfilePanel, RuleListPage } from "@/lib/memory/localProfile/contract";

/* The memory profile kept on this machine, read and changed through its owner
   routes (docs/design/memory-profiles.md §10.1, slice S1). The panel's poll
   carries no rule text; the lists are read when their page opens. */

export type ProfileReading = { state: "reading" | "owner" | "failed"; panel: null } | { state: "ready"; panel: ProfilePanel };
export type ProfileRefusal = { action: ProfileAction["action"] | "export"; code: string };

const STATES: ReadonlySet<unknown> = new Set(["none", "creating", "retryable", "local"]);
/* A member of a team installation is refused by the team gate or by the route itself. */
const OWNER_CODES: ReadonlySet<unknown> = new Set(["owner_required", "workspace_forbidden"]);
const CREATING_MS = 2_000;
const READ_MS = 15_000;

/** Only a whole panel is drawn; anything else reads as a failed read. */
function panelOf(value: unknown): ProfilePanel {
  const panel = value as ProfilePanel | null;
  if (!panel || !STATES.has(panel.state) || (panel.state === "none") !== (panel.profile === null)) throw new Error("memory profile answer");
  return panel;
}

const codeOf = async (response: Response): Promise<string> => {
  const body = await response.json().catch(() => null) as { code?: unknown } | null;
  return typeof body?.code === "string" ? body.code : "profile_unavailable";
};

/** `rulesRevision` changes only when the window's rules do, which is when the profile may have something new to record. */
export function useLocalProfile(rulesRevision: string) {
  const [reading, setReading] = useState<ProfileReading>({ state: "reading", panel: null });
  const [sending, setSending] = useState<ProfileAction["action"] | null>(null);
  const [refusal, setRefusal] = useState<ProfileRefusal | null>(null);
  /* A press's answer is newer than any read already out, and only the newest read is drawn. */
  const sequence = useRef(0);
  const alive = useRef(true);
  const reads = useRef<AbortController | null>(null);
  const out = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; reads.current?.abort(); }; }, []);
  const read = useCallback(async () => {
    const current = ++sequence.current;
    reads.current?.abort();
    const request = reads.current = new AbortController();
    out.current = true;
    const timeout = setTimeout(() => request.abort(), 30_000);
    /* A read superseded by a newer one or by a press's answer says nothing; one that timed out did fail. */
    const latest = () => alive.current && current === sequence.current;
    try {
      const response = await fetch("/api/memory-profile", { cache: "no-store", signal: request.signal });
      if (!response.ok) {
        const owner = response.status === 403 && OWNER_CODES.has(await codeOf(response));
        if (latest()) setReading(held => owner ? { state: "owner", panel: null } : held.state === "ready" ? held : { state: "failed", panel: null });
        return;
      }
      const panel = panelOf(await response.json());
      if (latest()) setReading({ state: "ready", panel });
    } catch {
      /* A poll that fails keeps the last panel on screen. */
      if (latest()) setReading(held => held.state === "ready" ? held : { state: "failed", panel: null });
    } finally { clearTimeout(timeout); if (reads.current === request) out.current = false; }
  }, []);
  useEffect(() => { void read(); }, [read, rulesRevision]);
  const creating = sending === "create" || reading.panel?.state === "creating";
  useEffect(() => {
    /* A timer never supersedes a slower read: its answer would never arrive. */
    const timer = setInterval(() => { if (!out.current) void read(); }, creating ? CREATING_MS : READ_MS);
    return () => clearInterval(timer);
  }, [read, creating]);
  const send = useCallback(async (action: ProfileAction): Promise<boolean> => {
    setSending(action.action); setRefusal(null);
    try {
      const response = await fetch("/api/memory-profile", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action) });
      if (!response.ok) throw new Error(await codeOf(response));
      const panel = panelOf(await response.json());
      sequence.current++;
      if (alive.current) setReading({ state: "ready", panel });
      return true;
    } catch (error) {
      if (alive.current) {
        setRefusal({ action: action.action, code: error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : "profile_unavailable" });
        /* The refusal may have left its own state behind: a first commit that failed, a change another window made. */
        await read();
      }
      return false;
    } finally { if (alive.current) setSending(null); }
  }, [read]);
  const forget = useCallback(() => setRefusal(null), []);
  return { reading, sending, refusal, creating, read, send, forget };
}
export type LocalProfileState = ReturnType<typeof useLocalProfile>;

type Pages = { "history": HistoryPage["commits"][number]; "rules?kind=excluded": RuleListPage["items"][number]; "rules?kind=heldBack": RuleListPage["items"][number] };

/** One page of a list, or null when it could not be read. */
async function readPage<T>(list: string, cursor: string | null, signal: AbortSignal): Promise<{ items: T[]; next: string | null } | null> {
  try {
    const response = await fetch(`/api/memory-profile/${list}${cursor ? `${list.includes("?") ? "&" : "?"}cursor=${cursor}` : ""}`, { cache: "no-store", signal });
    if (!response.ok) return null;
    const page = await response.json() as { commits?: T[]; items?: T[]; nextCursor: string | null };
    const items = page.commits ?? page.items;
    return Array.isArray(items) ? { items, next: page.nextCursor } : null;
  } catch { return null; }
}

/** One paged list of the profile. It is read when `active`, and again from its first page when `version` changes. */
export function useProfileList<K extends keyof Pages>(list: K, active: boolean, version: string) {
  const [held, setHeld] = useState<{ items: Pages[K][]; next: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const load = useCallback((cursor: string | null) => {
    request.current?.abort();
    const abort = request.current = new AbortController();
    void readPage<Pages[K]>(list, cursor, abort.signal).then((page) => {
      if (request.current !== abort) return;
      setBusy(false); setFailed(!page);
      if (page) setHeld(before => ({ next: page.next, items: cursor && before ? [...before.items, ...page.items] : page.items }));
    });
    /* `version` asks for the list again from its first page. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, version]);
  useEffect(() => {
    if (active) load(null);
    return () => { request.current?.abort(); request.current = null; };
  }, [active, load]);
  const next = held?.next ?? null;
  const press = (cursor: string | null) => { setBusy(true); setFailed(false); load(cursor); };
  return { items: held?.items ?? null, more: next !== null, failed, busy, loadMore: () => press(next), reload: () => press(null) };
}

export const PROFILE_FILE = "memory-profile.bundle";

/** Asks for the profile's file and hands it to the browser; answers its size, or the refusal's code. */
export async function saveProfileFile(signal: AbortSignal): Promise<{ bytes: number } | { code: string }> {
  try {
    const response = await fetch("/api/memory-profile/export", { method: "POST", signal });
    if (!response.ok) return { code: await codeOf(response) };
    const file = await response.blob();
    if (!file.size) return { code: "profile_unavailable" };
    signal.throwIfAborted();
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url; link.download = PROFILE_FILE;
    document.body.append(link); link.click(); link.remove();
    /* The browser reads the object after the click returns. */
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { bytes: file.size };
  } catch { return { code: "profile_unavailable" }; }
}
