"use client";

import { useOwnerReadsWithheld } from "@/components/team/teamClient";
import { useEffect, useState } from "react";
import type { MessageKey } from "@/lib/i18n";

type Shared = { v: 1; all: boolean; projects: string[] };
type View = { shared: Shared; known: { key: string; name: string }[] };

/**
 * One project's "share with linked machines" switch, for every place that
 * draws it. The switch flips at once (audit B18); a refusal flips it back and
 * marks it failed. A press while a write is out sends nothing.
 */
export function useShareProject(project: string) {
  const withheld = useOwnerReadsWithheld();
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  /* What was read belongs to the project and attempt that asked for it; for any other it reads as unread. */
  const asked = `${retry}:${project}`;
  const [held, setHeld] = useState<{ asked: string; view: View | null; failed: boolean }>({ asked: "", view: null, failed: false });
  const { view, failed } = !withheld && held.asked === asked ? held : { view: null, failed: false };
  useEffect(() => {
    if (withheld) return;
    let live = true;
    void fetch("/api/links/shared", { cache: "no-store" }).then((response) => {
      if (!response.ok) throw new Error("sharing unavailable");
      return response.json() as Promise<View>;
    })
      .then((answer) => { if (live) setHeld({ asked, view: answer, failed: false }); })
      .catch(() => { if (live) setHeld({ asked, view: null, failed: true }); });
    return () => { live = false; };
  }, [asked, withheld]);
  const eligible = view?.known.some((row) => row.key === project) ?? false;
  const everything = Boolean(view?.shared.all);
  const enabled = eligible && Boolean(view?.shared.all || view?.shared.projects.includes(project));
  const toggle = async () => {
    if (!view || !eligible || saving || view.shared.all) return;
    const before = view;
    const next = !enabled;
    // An answer that arrives for a project no longer shown is dropped.
    const settle = (view: View, failed: boolean) => setHeld((now) => now.asked === asked ? { asked, view, failed } : now);
    setSaving(true);
    settle({ ...before, shared: { ...before.shared, projects: next ? [...new Set([...before.shared.projects, project])] : before.shared.projects.filter((key) => key !== project) } }, false);
    try {
      const response = await fetch("/api/links/shared", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, enabled: next }) });
      if (!response.ok) throw new Error("failed");
      settle(await response.json() as View, false);
    } catch { settle(before, true); }
    finally { setSaving(false); }
  };
  /** The line under the switch's name: where sharing stands, or why it is closed. */
  const line: MessageKey = failed ? "links.shareFailed" : !view ? "common.loading" : !eligible ? "links.cannotShare"
    : enabled ? everything ? "links.shareEverything" : "links.shareOn" : "links.shareOff";
  return {
    view, eligible, enabled, failed, line,
    /** Closed while unread, for a project with no remote, and while every project is shared. */
    disabled: !view || !eligible || everything,
    toggle,
    retry: () => setRetry((value) => value + 1),
  };
}
