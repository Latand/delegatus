"use client";

import { stripLineSuffix, type ArtifactKind } from "@/lib/artifact/classify";

/** What /api/artifact?mode=meta answers: identity, never contents. */
export interface ArtifactMeta {
  name: string;
  kind: ArtifactKind;
  mime: string;
  size: number;
  mtimeMs: number;
  etag: string;
  /** HTML only: the sandboxed frame URL the report renders from. */
  frame?: string;
  /** Evidence HTML has a frame but no direct artifact bytes. */
  frameOnly?: true;
  /** A committed file: the commit it was read at. */
  revision?: { head: string; committedAt: number; headSource: "branch" | "last-passed" };
  /** A committed file: the directory its relative links resolve against. */
  baseDir?: string;
}

/** Why a file is not shown. The server's answer names it by code; a bare
    status is what pdf.js leaves of that answer. */
export type ArtifactFailure =
  | "missing"
  | "deleted"
  | "removed"
  | "denied"
  | "link"
  | "workspace"
  | "signIn"
  | "unsupported"
  | "mismatch"
  | "oversized"
  | "changed"
  | "commitGone"
  | "busy"
  | "aborted"
  | "error";

/** Asking again can answer differently. */
export const RETRYABLE: ReadonlySet<ArtifactFailure> = new Set(["missing", "changed", "busy", "aborted", "error"]);

/** The task a file is read for: a workspace member reads a file outside their
    projects because that task shows it, or because `from`, a document the task
    shows, links to it. The operator's reads ignore it. */
export interface FileGrant {
  taskId: string;
  from?: string | null;
}

function withGrant(query: URLSearchParams, grant: FileGrant | null | undefined): URLSearchParams {
  if (grant?.taskId) {
    query.set("taskId", grant.taskId);
    if (grant.from) query.set("from", stripLineSuffix(grant.from));
  }
  return query;
}

export function artifactContentUrl(path: string, options: { download?: boolean; grant?: FileGrant | null } = {}): string {
  const query = withGrant(new URLSearchParams({ path: stripLineSuffix(path) }), options.grant);
  if (options.download) query.set("download", "1");
  return `/api/artifact?${query.toString()}`;
}

/** The same request with `download=1`, for either source. */
export function withDownload(url: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}download=1`;
}

export function artifactMetaUrl(path: string, grant?: FileGrant | null): string {
  const query = withGrant(new URLSearchParams({ path: stripLineSuffix(path), mode: "meta" }), grant);
  return `/api/artifact?${query.toString()}`;
}

export function failureFromStatus(status: number): ArtifactFailure {
  if (status === 404) return "missing";
  if (status === 403) return "denied";
  if (status === 415) return "unsupported";
  if (status === 413) return "oversized";
  if (status === 412) return "changed";
  return "error";
}

const FAILURE_BY_CODE: Record<string, ArtifactFailure> = {
  "access-denied": "denied",
  symlink: "link",
  workspace_forbidden: "workspace",
  member_required: "signIn",
  unsupported: "unsupported",
  "mime-mismatch": "mismatch",
  "too-large": "oversized",
  changed: "changed",
  head_unknown: "commitGone",
  "not-listed": "deleted",
  busy: "busy",
  aborted: "aborted",
};

/** The reason a refusal carries: its code where the server gave one, else its status. */
export async function failureOf(response: Response): Promise<ArtifactFailure> {
  const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
  return (typeof body?.code === "string" && FAILURE_BY_CODE[body.code]) || failureFromStatus(response.status);
}

/** The display basename of a linked path — never the full path (titles must
    not leak directory structure into screenshots/screen readers). */
export function artifactBasename(path: string): string {
  return stripLineSuffix(path).split("/").pop() || path;
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return "";
  if (size < 1024) return `${size} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = size;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** The report frame's URL with the in-file anchor the link carried. */
export function frameSource(frame: string, anchor: string | null): string {
  return anchor ? `${frame}#${encodeURIComponent(anchor)}` : frame;
}
