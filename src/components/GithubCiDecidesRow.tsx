"use client";

import { useEffect, useState } from "react";

import { useLocale } from "@/lib/i18n";

import { ProjectSettingRow } from "./ProjectSettingRow";

/*
 * The project's `githubCiDecides` switch (docs/design/publication-gate-recovery.md):
 * whether a push leaves types, lint and tests to GitHub. It stands right after
 * the merge switch, in the board's ⋯ menu and the phone's ⋯ sheet. It is drawn
 * only where it changes a push: a project with the repository publication
 * hook, or one where it is already on, so it can be turned off again.
 */

type Read = { enabled: boolean; applies: boolean };
type Failure = "failed" | "ownerOnly";

async function readSetting(project: string): Promise<Read | null> {
  try {
    const response = await fetch(`/api/projects/settings?project=${encodeURIComponent(project)}`, { cache: "no-store" });
    if (!response.ok) return null;
    const body = await response.json() as { githubCiDecides?: { enabled?: unknown }; publicationHook?: unknown };
    const enabled = body.githubCiDecides?.enabled === true;
    return { enabled, applies: enabled || body.publicationHook === true };
  } catch {
    return null;
  }
}

async function writeSetting(project: string, enabled: boolean): Promise<Failure | null> {
  try {
    const response = await fetch("/api/projects/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project, githubCiDecides: enabled }),
    });
    if (response.ok) return null;
    const body = await response.json().catch(() => null) as { code?: unknown } | null;
    return body?.code === "operator_only" || body?.code === "workspace_denied" ? "ownerOnly" : "failed";
  } catch {
    return "failed";
  }
}

export function GithubCiDecidesRow({ project, variant }: { project: string; variant: "menu" | "sheet" }) {
  const { t } = useLocale();
  const [read, setRead] = useState<Read | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  useEffect(() => {
    let live = true;
    void readSetting(project).then((answer) => { if (live) setRead(answer); });
    return () => { live = false; };
  }, [project]);

  if (!read?.applies) return null;
  const { enabled } = read;
  const toggle = () => {
    if (saving || failure === "ownerOnly") return;
    const next = !enabled;
    setRead({ ...read, enabled: next });
    setSaving(true);
    setFailure(null);
    void writeSetting(project, next).then((refused) => {
      setSaving(false);
      if (!refused) return;
      setRead((current) => (current ? { ...current, enabled: !next } : current));
      setFailure(refused);
    });
  };
  const hint = failure === "ownerOnly"
    ? t("settings.legatus.ownerOnly")
    : failure ? t("projectSettings.mergeOnReview.failed")
      : t(enabled ? "projectSettings.githubCiDecides.on" : "projectSettings.githubCiDecides.off");
  return (
    <ProjectSettingRow
      label={t("projectSettings.githubCiDecides")}
      hint={hint}
      enabled={enabled}
      disabled={saving || failure === "ownerOnly"}
      failed={failure !== null}
      variant={variant}
      rowProps={{ "data-github-ci-decides": enabled ? "on" : "off" }}
      switchProps={{ "data-github-ci-decides-switch": "", onClick: toggle }}
    />
  );
}
