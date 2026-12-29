"use client";

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { OVERVIEW } from "@/lib/client/projectNameCache";
import { getLocale } from "@/lib/i18n";
import type { FirstPhoneCards } from "./mobile/firstPhoneCards";
import { parseTimelinePreference, timelineStorageKey } from "./kanban/boardTimelineStore";
import { FILES_AUTHORITY_HEADER, filesAuthorityStamp, workspacesAuthority } from "@/lib/filesAuthority";
import { readPlace } from "./mobile/phoneKanbanPlace";
import { sameReader, useSignInRequired, useTeamView } from "./team/teamClient";
import { ALL_WORKSPACES, effectiveWorkspace } from "./team/workspaceFilter";
import { readConfirmedWorkspaces, readWorkspacesAsked, subscribeConfirmedWorkspaces, useStoredWorkspace, useWorkspaces, WORKSPACE_STORAGE_KEY, workspacesOvertaken } from "./team/workspacesClient";
import { BootShell } from "./BootShell";
import { FirstCardsContext } from "./skeletons";
import { FailureToast, onDemand } from "./onDemand/onDemand";

const Dashboard = onDemand(() => import("./loadDashboard").then(module => module.loadDashboard()),
  ({ failure }) => <><BootShell /><FailureToast failure={failure} /></>);

// Only the shell and its links consume the short answer. Keep its arrival
// from restarting a dashboard render in progress.
const dashboard = <Dashboard />;

// Start the phone's saved read independently of dashboard evaluation. The
// cache still checks the reader before accepting anything from storage.
if (typeof window !== "undefined" && window.matchMedia?.(MOBILE_LAYOUT_QUERY).matches) {
  void (window as Window & { __llvEarlyRecord?: Promise<unknown> }).__llvEarlyRecord?.then(record => {
    if (record) void import("@/hooks/useFiles").catch(() => {});
  }).catch(() => {});
}

/** A plain phone board can show links from the prepared catalog before
    the rest of the dashboard arrives. Deep links go straight to their
    destination. Never install this short read in the catalog or its cache. */
export function ViewerStart() {
  const [first, setFirst] = useState<{ stamp: string; workspace: string; value: FirstPhoneCards } | null>(null);
  const signedOut = useSignInRequired();
  const team = useTeamView({ load: false });
  const shown = useWorkspaces({ enabled: team?.mode === "team" });
  const confirmed = useSyncExternalStore(subscribeConfirmedWorkspaces, readConfirmedWorkspaces, () => null);
  const [stored] = useStoredWorkspace();
  const workspace = effectiveWorkspace(confirmed?.mode === "team" ? confirmed : null, stored);
  const view = confirmed ?? (team?.mode === "solo" ? { mode: "solo" as const } : null);
  const reader = !signedOut && team && view && sameReader(team, view)
    && (view.mode === "solo" || shown === confirmed) && !workspacesOvertaken(view, readWorkspacesAsked())
    ? workspacesAuthority(view) : null;
  const stamp = reader ? filesAuthorityStamp(reader.owner, reader.signature) : null;
  // A project link can ask before either membership answer. Only a
  // confirmed reader may consume the response, once, under its own stamp.
  const opening = useRef<ReturnType<typeof requestCards> | null>(undefined);
  useLayoutEffect(() => () => opening.current?.clear(), []);
  useLayoutEffect(() => {
    if (signedOut) { opening.current?.clear(); return; }
    if (opening.current === undefined) {
      opening.current = requestCards(stamp ? workspace : null, () => {
        opening.current = null;
        setFirst(null);
      });
    }
    const read = opening.current;
    if (!read || !stamp) return;
    void read.answer.then(async response => {
      if (read.signal.aborted || response?.status !== 200 || response.headers.get(FILES_AUTHORITY_HEADER) !== stamp) return;
      const value = await response.json();
      if (!read.signal.aborted && location.hash === read.hash && value?.project === read.project && value.status === read.status && value.cards?.length) setFirst({ stamp, workspace, value });
    }).catch(() => {});
    return read.clear;
  }, [signedOut, stamp, workspace]);
  return <FirstCardsContext.Provider value={first && first.stamp === stamp && first.workspace === workspace ? first.value : null}>{dashboard}</FirstCardsContext.Provider>;
}

function requestCards(workspace: string | null, discard: () => void) {
  if (!matchMedia(MOBILE_LAYOUT_QUERY).matches || document.hidden) return;
  const hash = location.hash;
  if (!hash && !workspace) return;
  if (hash && !/^#p=[^&]+$/.test(hash)) return;
  let project: string, status: FirstPhoneCards["status"];
  try {
    project = hash ? decodeURIComponent(hash.slice(3)) : localStorage.getItem("llvProject") || OVERVIEW;
    if (project === OVERVIEW && !workspace) return;
    if (parseTimelinePreference(localStorage.getItem(timelineStorageKey(project))).view === "timeline") return;
    const place = readPlace(project);
    status = place.column;
    if (place.offsets[status]) return;
  } catch { return; }
  const controller = new AbortController();
  const clear = () => {
    controller.abort();
    discard();
    window.removeEventListener("storage", changed);
    clearTimeout(timer);
    for (const event of events) window.removeEventListener(event, clear);
  };
  const events = ["pagehide", "hashchange", "popstate", "visibilitychange"];
  for (const event of events) window.addEventListener(event, clear);
  const changed = (event: StorageEvent) => { if (!event.key || event.key === WORKSPACE_STORAGE_KEY) clear(); };
  window.addEventListener("storage", changed);
  const timer = setTimeout(clear, 30_000);
  const params = new URLSearchParams({ view: "phone-cards", project, status, lang: getLocale() });
  if (project === OVERVIEW && workspace && workspace !== ALL_WORKSPACES) params.set("workspace", workspace);
  const { signal } = controller;
  const answer = fetch("/api/files?" + params, { cache: "no-store", redirect: "error", priority: "high", signal }).catch(() => null);
  return { hash, project, status, signal, answer, clear };
}
