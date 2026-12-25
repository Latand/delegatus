"use client";

import { useEffect, useState } from "react";

import { useLocale } from "@/lib/i18n";

import { PUBLICATION_MODE_CHANGED, readSetting, type SettingRead } from "./MergeOnReviewRow";
import { ProjectSettingRow } from "./ProjectSettingRow";

/*
 * "Batch publication": on, a lane publishes after the privacy check and
 * `git diff --check` only and its PR opens at once; no PR merges on its own,
 * and the batch merger runs the full types and tests once on the integrated
 * branch (docs/merge-batch.md). It sits beside "Merge when the review passes"
 * in the board's ⋯ menu and the phone's ⋯ sheet.
 */
async function writeMode(project: string, batch: boolean): Promise<boolean> {
  try {
    const response = await fetch("/api/projects/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project, publicationMode: batch ? "batch" : "full" }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function PublicationModeRow({ project, variant, initial }: {
  project: string;
  variant: "menu" | "sheet";
  /** A known answer, drawn without a read (the evidence drivers pass one). */
  initial?: SettingRead;
}) {
  const { t } = useLocale();
  const [read, setRead] = useState<SettingRead | null>(initial ?? null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (initial) return;
    let live = true;
    void readSetting(project).then((answer) => { if (live) setRead(answer); });
    return () => { live = false; };
  }, [project, initial]);

  const batch = read?.batch === true;
  const noGithub = read !== null && !read.github;
  const toggle = () => {
    if (!read || saving || (noGithub && !batch)) return;
    const next = !batch;
    setRead({ ...read, batch: next });
    setSaving(true);
    setFailed(false);
    void writeMode(project, next).then((ok) => {
      setSaving(false);
      if (ok) {
        window.dispatchEvent(new CustomEvent(PUBLICATION_MODE_CHANGED, { detail: { project } }));
        return;
      }
      setRead((current) => (current ? { ...current, batch: !next } : current));
      setFailed(true);
    });
  };
  const hint = failed
    ? t("projectSettings.batchPublication.failed")
    : noGithub && !batch ? t("projectSettings.batchPublication.noGithub")
      : t(batch ? "projectSettings.batchPublication.on" : "projectSettings.batchPublication.off");
  return (
    <ProjectSettingRow
      label={t("projectSettings.batchPublication")}
      hint={hint}
      enabled={batch}
      disabled={!read || (noGithub && !batch) || saving}
      failed={failed}
      variant={variant}
      rowProps={{ "data-batch-publication": read === null ? undefined : batch ? "on" : "off" }}
      switchProps={{ "data-batch-publication-switch": "", onClick: toggle }}
    />
  );
}
