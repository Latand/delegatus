"use client";

import { lazy, Suspense } from "react";

import { HtmlPane, MarkdownPane } from "./DocumentPanes";
import { ImagePane } from "./ImagePane";
import { Waiting, type PaneZoom } from "./previewControls";
import { PreviewFailure } from "./PreviewFailure";
import type { PreviewFile } from "./previewQueue";
import { TextPane } from "./TextPane";
import { contentUrlOf, documentKind, type ArtifactRead } from "./useArtifact";

/* pdf.js is megabytes; its chunk must not exist on the network until the first
   PDF preview actually opens. */
const PdfPane = lazy(() => import("./PdfPane"));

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
