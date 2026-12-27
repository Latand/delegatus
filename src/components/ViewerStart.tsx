"use client";

import { useLayoutEffect, useState } from "react";
import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { OVERVIEW } from "@/lib/client/projectNameCache";
import { getLocale } from "@/lib/i18n";
import type { FirstPhoneCards } from "./mobile/firstPhoneCards";
import { parseTimelinePreference, timelineStorageKey } from "./kanban/boardTimelineStore";
import { useSignInRequired } from "./team/teamClient";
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
  const [first, setFirst] = useState<FirstPhoneCards | null>(null);
  const signedOut = useSignInRequired();
  useLayoutEffect(() => {
    if (signedOut || !matchMedia(MOBILE_LAYOUT_QUERY).matches || document.hidden) return;
    const hash = location.hash;
    if (hash && !/^#p=[^&]+$/.test(hash)) return;
    let project: string, status: string;
    try {
      project = hash ? decodeURIComponent(hash.slice(3)) : localStorage.getItem("llvProject") || OVERVIEW;
      if (parseTimelinePreference(localStorage.getItem(timelineStorageKey(project))).view === "timeline") return;
      const place = JSON.parse(sessionStorage.getItem("llv.phoneKanban." + project) || "null");
      status = place?.column ?? "assigned";
      if (place?.offsets?.[status]) return;
    } catch { return; }
    const controller = new AbortController();
    const clear = () => { controller.abort(); setFirst(null); };
    const events = ["pagehide", "hashchange", "popstate", "visibilitychange"];
    for (const event of events) window.addEventListener(event, clear);
    const timer = setTimeout(clear, 30_000);
    const params = new URLSearchParams({ view: "phone-cards", project, status, lang: getLocale() });
    void fetch("/api/files?" + params, { cache: "no-store", redirect: "error", priority: "high", signal: controller.signal })
      .then(async response => {
        if (response.status !== 200) return;
        const value = await response.json();
        if (!controller.signal.aborted && location.hash === hash && value?.project === project && value.status === status && value.cards?.length) setFirst(value);
      }).catch(() => {});
    return () => {
      controller.abort();
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, clear);
    };
  }, [signedOut]);
  return <FirstCardsContext.Provider value={signedOut ? null : first}>{dashboard}</FirstCardsContext.Provider>;
}
