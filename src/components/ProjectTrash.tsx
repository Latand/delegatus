"use client";

import { useState } from "react";

import { Archive, GitBranch, Trash2 } from "@/components/icons";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cachedProjectName } from "@/lib/client/projectNameCache";
import { projectLabel } from "@/lib/displayNames";
import { requestFilesRefresh, notifyProjectRemoval } from "@/lib/filesEvents";
import { useLocale } from "@/lib/i18n";
import { refusalText, type ProjectActionResult } from "./projectActions/rights";
import { isDeletableProjectTranscript } from "@/lib/scanner/deleteSafety";
import type { FileEntry } from "@/lib/types";

import { cleanTitle } from "@/lib/title";
import { navigateToFragment } from "@/lib/navigation/fragmentNavigation";

import { DeleteFileButton } from "./DeleteFileButton";
import { OVERVIEW } from "./projectModel";
import { activityDot, engineBadge, fmtAge } from "./utils";

/* Module-level: the React Compiler flags direct global mutation inside a
   component body (same reason as gotoProject in ProjectDashboard). */
function gotoOverview() {
  navigateToFragment("#p=" + encodeURIComponent(OVERVIEW));
}

type ProjectDeleteFetcher = (input: string, init?: RequestInit) => Promise<Response>;

interface DeletionPlan {
  revision: string;
  paths: string[];
  retained: string[];
}

export async function loadProjectConversations(project: string, fetcher: ProjectDeleteFetcher = fetch): Promise<DeletionPlan> {
  const plan: DeletionPlan = { paths: [], retained: [], revision: "" };
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const params = new URLSearchParams({ project, limit: "100", deletion: "1" });
    if (cursor) params.set("cursor", cursor);
    const response = await fetcher(`/api/conversations?${params}`);
    if (!response.ok) throw new Error(`conversation catalog request failed: ${response.status}`);
    const page = await response.json() as { revision?: string; items?: FileEntry[]; nextCursor?: string | null };
    if (!cursor) {
      if (!page.revision || typeof page.revision !== "string") throw new Error("missing deletion revision");
      plan.revision = page.revision;
    }
    if (!Array.isArray(page.items)) throw new Error("conversation catalog response is invalid");
    for (const item of page.items) {
      if (!item.path) throw new Error("conversation path is missing");
      (isDeletableProjectTranscript(item) ? plan.paths : plan.retained).push(item.path);
    }
    cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : null;
    if (cursor && cursors.has(cursor)) throw new Error("conversation catalog cursor repeated");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return plan;
}

export async function deleteProjectFiles(project: string, { paths, retained, revision }: DeletionPlan, fetcher: ProjectDeleteFetcher = fetch): Promise<ProjectActionResult> {
  try {
    const response = await fetcher("/api/log/project-delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, paths, revision, ...(retained.length ? { retained } : {}) }),
    });
    const result = await response.json() as { ok?: boolean; code?: string; projects?: string[] };
    if (!response.ok || !result.ok) return { ok: false, code: result.code ?? null };
    notifyProjectRemoval(result.projects ?? [project]);
    requestFilesRefresh();
    return { ok: true };
  } catch {
    return { ok: false, code: null };
  }
}

type DeleteRead = { state: "reading" } | { state: "failed" } | { state: "answered"; plan: DeletionPlan };

/** One proposal per opening. Back, retry and a different project invalidate a late read. */
export function useProjectDeletion(project: string, name: string, hasWork = false, registered = false) {
  const { t } = useLocale();
  const [read, setRead] = useState<DeleteRead | null>(null);
  const plan = read?.state === "answered" ? read.plan : null;
  const count = plan?.paths.length ?? 0;
  const native = Boolean(plan?.retained.length);
  const stays = native || hasWork;
  const prepare = () => {
    const request: DeleteRead = { state: "reading" };
    setRead(request);
    loadProjectConversations(project).then(
      plan => setRead(current => current === request ? { state: "answered", plan } : current),
      () => setRead(current => current === request ? { state: "failed" } : current),
    );
  };
  const remove = async () => {
    if (!plan) return t("trash.projectLoadFailed");
    const result = await deleteProjectFiles(project, plan);
    if (result.ok) return null;
    if (result.code === "PROJECT_SEAT") return t("trash.projectSeat");
    if (result.code === "PROJECT_CHANGED") return t("trash.projectChanged");
    if (result.code === "PROJECT_ACTIVE") return t("rail.row.working");
    return t("trash.projectDeleteFailed");
  };
  const body = [
    count ? t("rail.row.deleteBody", { count }) : "",
    native ? t("trash.keepSessions") : hasWork ? t("trash.keepWork") : "",
    t("trash.folderStays"),
  ].filter(Boolean).join(" ");
  return {
    prepare, remove, reset: () => setRead(null), open: Boolean(read), plan,
    retry: read?.state === "failed", counting: read?.state === "reading",
    canDelete: Boolean(plan && (count || !stays || registered)),
    title: !plan ? t("trash.deleteProject") : !stays ? t("rail.row.deleteTitle", { name })
      : count ? t("trash.eraseTitle", { name }) : registered ? t("trash.forgetTitle", { name }) : name,
    body,
  };
}

/**
 * Fallback listing for a project whose scheme has no nodes. Transcripts whose
 * parent lives in another project build no groups, no quiet trees and no
 * residual chips here — the scheme stays empty while the rail still shows the
 * project. Typical case: one-off agents spawned in a scratchpad cwd. Each row
 * opens as a node or deletes the file from disk.
 */
export function QuietFileList({
  files,
  activeRootPaths,
  onOpen,
}: {
  files: FileEntry[];
  activeRootPaths?: ReadonlySet<string>;
  onOpen: (file: FileEntry) => void;
}) {
  const { t } = useLocale();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
      <div className="mx-auto w-full max-w-[760px]">
        <div className="text-[13.5px] font-semibold text-muted">{t("trash.title")}</div>
        <div className="mb-3 mt-0.5 text-[12px] text-muted">
          {t("trash.hint")}
        </div>
        <div className="space-y-1.5">
          {files.map((file) => (
            <QuietFileRow
              key={file.path}
              file={file}
              activeSubtree={activeRootPaths?.has(file.path) ?? false}
              onOpen={onOpen}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export function QuietFileRow({
  file,
  activeSubtree,
  showProject = false,
  deletable = true,
  onOpen,
}: {
  file: FileEntry;
  activeSubtree: boolean;
  showProject?: boolean;
  /** False for a conversation the operator may read and never delete (a relay chat's). */
  deletable?: boolean;
  onOpen: (file: FileEntry) => void;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const [gone, setGone] = useState(false);
  const badge = engineBadge(file);
  if (gone) {
    return (
      <div className="flex items-center gap-2 rounded-[8px] border border-border bg-sunken/60 px-3 py-1.5 text-[11.5px] font-semibold text-muted">
        <Trash2 className="h-3 w-3 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{cleanTitle(file.title, 80)}</span>
        <span className="shrink-0">{t("trash.deletedFromDisk")}</span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-[8px] border border-border bg-card px-3 py-1.5 shadow-1">
      <button
        type="button"
        className={`flex min-w-0 flex-1 items-center gap-2 rounded-[6px] text-left hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${isMobile ? "min-h-11" : "h-full"}`}
        aria-label={t("trash.open", { title: cleanTitle(file.title, 60) })}
        onClick={() => onOpen(file)}
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${activityDot(file.activity)}`} />
        <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-bold" style={badge.style}>
          {badge.label}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold" title={file.path}>
          {cleanTitle(file.title, 90)}
        </span>
        {showProject ? (
          <span className="max-w-[28vw] shrink-0 truncate rounded-full border border-border bg-canvas px-1.5 py-0.5 text-[10px] font-semibold text-muted">
            {projectLabel(t, file.project, file.projectName, cachedProjectName(file.project))}
          </span>
        ) : null}
        {activeSubtree ? (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/25 bg-accent/10 px-1.5 py-0.5 text-[10px] font-bold text-accent"
            title={t("trash.activeSubtree")}
          >
            <GitBranch className="h-3 w-3" aria-hidden />
            {t("trash.activeSubtree")}
          </span>
        ) : null}
        {isMobile ? null : (
          <>
            <span className="shrink-0 text-[10.5px] font-semibold text-muted">{fmtAge(file.mtime)}</span>
            <span className="shrink-0 text-[10.5px] text-muted">{(file.size / 1024).toFixed(0)} {t("common.kb")}</span>
          </>
        )}
      </button>
      {deletable ? <DeleteFileButton file={file} onDeleted={() => setGone(true)} /> : null}
    </div>
  );
}

/**
 * Shelves a quiet project: hides it from the rail and the overview without
 * touching disk. The default way to clear out a finished project — deletion
 * stays available next to it for the rare case the transcripts must go.
 * Reversible (rail archive section / new activity), so no confirmation.
 */
export function ArchiveProjectButton({
  files,
  allowEmpty = false,
  onArchive,
  onError,
  rowClassName,
}: {
  files: FileEntry[];
  allowEmpty?: boolean;
  onArchive: () => void | Promise<ProjectActionResult>;
  onError?: (text: string) => void;
  /** Drawn as a row of the bar's ⋯ menu (#1801), in these classes. */
  rowClassName: string;
}) {
  const { t } = useLocale();
  const [error, setError] = useState<string | null>(null);
  if ((!files.length && !allowEmpty) || files.some((file) => file.proc === "running" || file.activity === "live")) return null;
  return (
    <>
    <button type="button" className={rowClassName} data-project-archive="" onClick={async () => {
      const location = window.location.hash;
      setError(null);
      const result = await onArchive();
      if (result && !result.ok) {
        const text = refusalText(t, result.code, "rail.row.ownerArchives");
        if (onError) onError(text); else setError(text);
        return;
      }
      if (window.location.hash === location) gotoOverview();
    }}>
      <Archive className="h-[15px] w-[15px]" aria-hidden /> {t("trash.toArchive")}
    </button>
    {error ? <p role="alert" className="px-2 py-1 text-[11px] text-danger">{error}</p> : null}
    </>
  );
}

/** The project header keeps the same confirmation inside its menu. */
export function DeleteProjectButton({ project, name, files, available, rowClassName, hasWork, registered }: {
  project: string;
  name: string;
  files: FileEntry[];
  available: boolean;
  rowClassName: string;
  hasWork: boolean;
  registered?: boolean;
}) {
  const { t } = useLocale();
  const deletion = useProjectDeletion(project, name, hasWork, registered);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!available || files.some(file => file.proc === "running" || file.activity === "live")) return null;
  if (!deletion.open) return (
    <button type="button" className={`${rowClassName} text-danger`} data-project-delete="" onClick={deletion.prepare}>
      <Trash2 className="h-[15px] w-[15px]" aria-hidden /> {t("trash.deleteProject")}
    </button>
  );
  const remove = async () => {
    const location = window.location.hash;
    setBusy(true);
    setError(null);
    const refusal = await deletion.remove();
    setBusy(false);
    if (refusal) setError(refusal);
    else if (location === window.location.hash) gotoOverview();
  };
  return (
    <div className="flex flex-col gap-1.5 whitespace-normal px-2 py-1 text-[12px] leading-4">
      <strong className="[overflow-wrap:anywhere]">{deletion.title}</strong>
      {deletion.counting ? t("rail.row.counting") : deletion.plan ? deletion.body : null}
      {deletion.retry || error ? <p role="alert" className="text-danger">{error ?? t("trash.projectLoadFailed")}</p> : null}
      <div className="flex justify-end gap-2 font-semibold">
        <button type="button" className="min-h-8 rounded-lg border border-border px-2" disabled={busy}
          onClick={() => { deletion.reset(); setError(null); }}>{t("common.cancel")}</button>
        {deletion.retry ? (
          <button type="button" data-project-retry="" className="min-h-8 rounded-lg bg-brand px-2 text-on-brand" onClick={deletion.prepare}>{t("list.retry")}</button>
        ) : (
          <button type="button" data-row-menu-confirm="delete" className="min-h-8 rounded-lg bg-danger px-2 text-canvas disabled:opacity-60"
            disabled={busy || !deletion.canDelete} onClick={remove}>{busy ? t("trash.deleting") : t("trash.confirmYes")}</button>
        )}
      </div>
    </div>
  );
}
