"use client";

import { useCallback, useEffect, useState } from "react";

import { artifactBasename, artifactContentUrl, artifactMetaUrl, failureOf, type ArtifactFailure, type ArtifactMeta } from "./artifactResource";
import type { PreviewFile } from "./previewQueue";

export type DocumentKind = "markdown" | "html" | null;

export function documentKind(path: string): DocumentKind {
  if (/\.(?:md|markdown)$/i.test(path)) return "markdown";
  if (/\.html?$/i.test(path)) return "html";
  return null;
}

/** The bytes' address: a committed file's own route, else `/api/artifact`. */
export const contentUrlOf = (file: PreviewFile): string => file.source?.contentUrl ?? artifactContentUrl(file.target.path, { grant: file.grant });

export interface ArtifactRead {
  meta: ArtifactMeta | null;
  failure: ArtifactFailure | null;
  /** A pane's own failure, which belongs to the request that mounted it. */
  onFailure: (code: ArtifactFailure) => void;
}

/**
 * What the server says about a file. The answer is tagged with the request it
 * answered: a newer open renders before its own read has even started, so
 * anything loaded for an earlier request is never shown with the new path. A
 * pane mounted with the previous file's ETag would ask for the new file with
 * the wrong If-Match and fail as "changed".
 */
export function useArtifact(file: PreviewFile, request: string, enabled = true): ArtifactRead {
  const [loaded, setLoaded] = useState<{ request: string; meta: ArtifactMeta | null; failure: ArtifactFailure | null } | null>(null);
  const current = loaded?.request === request ? loaded : null;
  /* An aborted (superseded) read settles nothing. */
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const settle = (meta: ArtifactMeta | null, failure: ArtifactFailure | null) => {
      if (!controller.signal.aborted) setLoaded({ request, meta, failure });
    };
    const { refused } = file;
    if (refused) {
      void Promise.resolve().then(() => settle(null, refused));
      return () => controller.abort();
    }
    if (file.source && !file.source.metaUrl) {
      /* A picture kept inside a conversation has bytes and no record to ask for. */
      void Promise.resolve().then(() => settle({ name: artifactBasename(file.target.path), kind: "image", mime: "image/*", size: 0, mtimeMs: 0, etag: "*" }, null));
      return () => controller.abort();
    }
    void fetch(file.source?.metaUrl ?? artifactMetaUrl(file.target.path, file.grant), { signal: controller.signal })
      .then(async (response) => (response.ok ? settle((await response.json()) as ArtifactMeta, null) : settle(null, await failureOf(response))))
      .catch(() => settle(null, "error"));
    return () => controller.abort();
  }, [enabled, request, file]);
  const onFailure = useCallback(
    (code: ArtifactFailure) => setLoaded((previous) => (previous && previous.request === request ? { ...previous, failure: code } : previous)),
    [request],
  );
  return { meta: current?.meta ?? null, failure: current?.failure ?? null, onFailure };
}
