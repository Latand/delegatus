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
import { projectHasIdentity, startOpeningSeat } from "./orchestrator/openingSeat";
import { BootShell } from "./BootShell";
import { FirstCardsContext } from "./skeletons";
import { FailureToast, onDemand } from "./onDemand/onDemand";

const Dashboard = onDemand(() => import("./Viewer").then(module => module.Viewer),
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
  // Overlap designation discovery with the dashboard download. A deep link
  // has its own intent and must never start the saved project's read here.
  const askedSeat = useRef(false);
  useLayoutEffect(() => {
    if (!stamp || askedSeat.current || document.hidden) return;
    const hash = location.hash;
    if (hash && !/^#p=[^&]+$/.test(hash)) return;
    let project: string;
    try { project = hash ? decodeURIComponent(hash.slice(3)) : localStorage.getItem("llvProject") ?? ""; }
    catch { return; }
    if (!projectHasIdentity(project)) return;
    askedSeat.current = true;
    const cancel = startOpeningSeat(project);
    if (!cancel) return;
    const events = ["pagehide", "hashchange", "popstate", "visibilitychange"];
    for (const event of events) window.addEventListener(event, cancel);
    return () => {
      cancel();
      for (const event of events) window.removeEventListener(event, cancel);
    };
  }, [stamp, workspace]);
  // One opening read. A new reader or selection ends it, even if the
  // previous one returns before the fetch completes.
  const opening = useRef(false);
  useLayoutEffect(() => {
    if (!stamp || opening.current || !matchMedia(MOBILE_LAYOUT_QUERY).matches || document.hidden) return;
    const hash = location.hash;
    if (hash && !/^#p=[^&]+$/.test(hash)) return;
    let project: string, status: FirstPhoneCards["status"];
    try {
      project = hash ? decodeURIComponent(hash.slice(3)) : localStorage.getItem("llvProject") || OVERVIEW;
      if (parseTimelinePreference(localStorage.getItem(timelineStorageKey(project))).view === "timeline") return;
      const place = readPlace(project);
      status = place.column;
      if (place.offsets[status]) return;
    } catch { return; }
    opening.current = true;
    const controller = new AbortController();
    const clear = () => { controller.abort(); setFirst(null); };
    const events = ["pagehide", "hashchange", "popstate", "visibilitychange"];
    for (const event of events) window.addEventListener(event, clear);
    const changed = (event: StorageEvent) => { if (!event.key || event.key === WORKSPACE_STORAGE_KEY) clear(); };
    window.addEventListener("storage", changed);
    const timer = setTimeout(clear, 30_000);
    const params = new URLSearchParams({ view: "phone-cards", project, status, lang: getLocale() });
    if (project === OVERVIEW && workspace !== ALL_WORKSPACES) params.set("workspace", workspace);
    void fetch("/api/files?" + params, { cache: "no-store", redirect: "error", priority: "high", signal: controller.signal })
      .then(async response => {
        if (controller.signal.aborted || response.status !== 200 || response.headers.get(FILES_AUTHORITY_HEADER) !== stamp) return;
        const value = await response.json();
        if (!controller.signal.aborted && location.hash === hash && value?.project === project && value.status === status && value.cards?.length) setFirst({ stamp, workspace, value });
      }).catch(() => {});
    return () => {
      clear();
      window.removeEventListener("storage", changed);
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, clear);
    };
  }, [stamp, workspace]);
  return <FirstCardsContext.Provider value={first && first.stamp === stamp && first.workspace === workspace ? first.value : null}>{dashboard}</FirstCardsContext.Provider>;
}
