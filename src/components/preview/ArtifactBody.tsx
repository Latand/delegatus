"use client";

import { lazy, Suspense, useCallback, useEffect, useState } from "react";

import { artifactBasename, artifactContentUrl, artifactMetaUrl, failureOf, type ArtifactFailure, type ArtifactMeta } from "./artifactResource";
import { HtmlPane, MarkdownPane } from "./DocumentPanes";
import { ImagePane } from "./ImagePane";
import { Waiting, type PaneZoom } from "./previewControls";
import { PreviewFailure } from "./PreviewFailure";
import type { PreviewFile } from "./previewQueue";
import { TextPane } from "./TextPane";

/* pdf.js is megabytes; its chunk must not exist on the network until the first
   PDF preview actually opens. */
const PdfPane = lazy(() => import("./PdfPane"));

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
export function useArtifact(file: PreviewFile, request: string): ArtifactRead {
  const [loaded, setLoaded] = useState<{ request: string; meta: ArtifactMeta | null; failure: ArtifactFailure | null } | null>(null);
  const current = loaded?.request === request ? loaded : null;
  /* An aborted (superseded) read settles nothing. */
  useEffect(() => {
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
  }, [request, file]);
  const onFailure = useCallback(
    (code: ArtifactFailure) => setLoaded((previous) => (previous && previous.request === request ? { ...previous, failure: code } : previous)),
    [request],
  );
  return { meta: current?.meta ?? null, failure: current?.failure ?? null, onFailure };
}

/** What only an open file can say about itself. */
export type PaneFacts = { pixels: { width: number; height: number } } | { pages: number };

/** The file itself, in the pane its kind has, or the reason it is not shown. */
export function ArtifactBody({ file, read, mobile, wide, text, onReload, onStep, onClose, onZoom, onFacts }: {
  file: PreviewFile;
  read: ArtifactRead;
  mobile: boolean;
  /** It has the whole window, read from further away than a column beside a conversation. */
  wide: boolean;
  /** Present, the file is shown as text; absent, as the document it makes. */
  text?: { wrap: boolean; finding: boolean; onFindClose: () => void };
  onReload: () => void;
  onStep: (direction: -1 | 1) => void;
  onClose: () => void;
  onZoom: (zoom: PaneZoom | null) => void;
  onFacts: (facts: PaneFacts) => void;
}) {
  const { meta, failure, onFailure } = read;
  const { target } = file;
  const pane = { path: target.path, mobile, onFailure, onStep, onZoom, contentUrl: contentUrlOf(file) };
  if (failure) return <PreviewFailure failure={failure} path={target.path} size={meta?.size ?? null} mobile={mobile} onReload={onReload} onStep={onStep} />;
  if (!meta) return <Waiting />;
  if (meta.kind === "text" && text) return <TextPane {...pane} meta={meta} line={target.line} wrap={text.wrap} finding={text.finding} onFindClose={text.onFindClose} />;
  if (meta.kind === "text" && meta.frame && documentKind(target.path) === "html") return <HtmlPane meta={{ ...meta, frame: meta.frame }} anchor={target.anchor} mobile={mobile} onStep={onStep} contentUrl={pane.contentUrl} />;
  if (meta.kind === "text") return <MarkdownPane {...pane} meta={meta} anchor={target.anchor} wide={wide} />;
  if (meta.kind === "image") return <ImagePane {...pane} meta={meta} onClose={onClose} onFacts={onFacts} />;
  return <Suspense fallback={<Waiting />}><PdfPane {...pane} etag={meta.etag} onFacts={onFacts} /></Suspense>;
}
