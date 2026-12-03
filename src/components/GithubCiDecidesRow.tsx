"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

import { useLocale } from "@/lib/i18n";

import { ProjectSettingRow } from "./ProjectSettingRow";

/*
 * The project's `githubCiDecides` switch (docs/design/publication-gate-recovery.md):
 * whether a Delegatus publication leaves types, lint and tests to GitHub. It
 * stands right after the merge switch, in the board's ⋯ menu and the phone's ⋯
 * sheet. It is drawn where the publisher can apply it, or where it is already
 * on, so it can be turned off. With no checkout on record the server cannot
 * say, and the row takes the merge switch's GitHub condition.
 */

type Read = { enabled: boolean; supported: boolean };
type Failure = "failed" | "ownerOnly";
/** The confirmed value, the value being saved and the last refused write. */
type Entry = { confirmed: Read | null; requested: boolean | null; failure: Failure | null; version: number };

const EMPTY: Entry = { confirmed: null, requested: null, failure: null, version: 0 };
/* Kept outside the row: closing the menu unmounts it while a save is still out.
   One entry per project, dropped once its row has closed with nothing pending;
   an outcome that arrived with no row open stays until the next one closes. */
const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();

const entryOf = (project: string) => entries.get(project) ?? EMPTY;

function update(project: string, patch: Partial<Entry>) {
  entries.set(project, { ...entryOf(project), ...patch });
  listeners.get(project)?.forEach((listener) => listener());
}

function subscribe(project: string, listener: () => void) {
  const rows = listeners.get(project) ?? new Set<() => void>();
  listeners.set(project, rows.add(listener));
  return () => {
    rows.delete(listener);
    if (rows.size) return;
    listeners.delete(project);
    /* A microtask later, so an effect that resubscribes at once keeps the entry. */
    queueMicrotask(() => { if (!listeners.has(project) && entryOf(project).requested === null) entries.delete(project); });
  };
}

function parseRead(body: unknown): Read | null {
  const value = body as { githubCiDecides?: { enabled?: unknown }; publicationHook?: unknown; github?: unknown } | null;
  if (!value?.githubCiDecides) return null;
  return {
    enabled: value.githubCiDecides.enabled === true,
    supported: value.publicationHook === true || (value.publicationHook === null && typeof value.github === "string"),
  };
}

async function readSetting(project: string): Promise<Read | null> {
  try {
    const response = await fetch(`/api/projects/settings?project=${encodeURIComponent(project)}`, { cache: "no-store" });
    return response.ok ? parseRead(await response.json()) : null;
  } catch {
    return null;
  }
}

/* `workspace_forbidden` is the team gate's refusal of a member, ahead of the route. */
const NOT_THE_OWNER = new Set<unknown>(["operator_only", "workspace_denied", "workspace_forbidden"]);

async function writeSetting(project: string, enabled: boolean): Promise<{ failure: Failure } | { failure: null; read: Read | null }> {
  try {
    const response = await fetch("/api/projects/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project, githubCiDecides: enabled }),
    });
    const body = await response.json().catch(() => null) as { code?: unknown } | null;
    if (response.ok) return { failure: null, read: parseRead(body) };
    return { failure: NOT_THE_OWNER.has(body?.code) ? "ownerOnly" : "failed" };
  } catch {
    return { failure: "failed" };
  }
}

function save(project: string, next: boolean) {
  const { confirmed, requested, version } = entryOf(project);
  if (!confirmed || requested !== null) return;
  update(project, { requested: next, failure: null, version: version + 1 });
  void writeSetting(project, next).then((answer) => {
    const current = entryOf(project);
    update(project, {
      requested: null,
      version: current.version + 1,
      ...(answer.failure ? { failure: answer.failure } : { confirmed: answer.read ?? { ...confirmed, enabled: next } }),
    });
  });
}

export function GithubCiDecidesRow({ project, variant }: { project: string; variant: "menu" | "sheet" }) {
  const { t } = useLocale();
  const listen = useCallback((listener: () => void) => subscribe(project, listener), [project]);
  const { confirmed, requested, failure } = useSyncExternalStore(listen, () => entryOf(project), () => EMPTY);

  useEffect(() => {
    const asked = entryOf(project).version;
    let live = true;
    void readSetting(project).then((answer) => {
      /* A read that a write overtook may hold the value from before it. */
      const current = entryOf(project);
      if (live && answer && current.version === asked && current.requested === null) update(project, { confirmed: answer });
    });
    return () => { live = false; };
  }, [project]);

  if (!confirmed || !(confirmed.enabled || confirmed.supported)) return null;
  const saving = requested !== null;
  const enabled = requested ?? confirmed.enabled;
  const hint = saving ? t("projectSettings.githubCiDecides.saving")
    : failure === "ownerOnly" ? t("settings.legatus.ownerOnly")
      : failure ? t("projectSettings.mergeOnReview.failed")
        : !confirmed.supported ? t("projectSettings.githubCiDecides.unsupported")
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
      switchProps={{ "data-github-ci-decides-switch": "", onClick: () => { if (failure !== "ownerOnly") save(project, !enabled); } }}
    />
  );
}
