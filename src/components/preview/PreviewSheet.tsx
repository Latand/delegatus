"use client";

import { Download, ExternalLink, FileWarning, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";

import { FileGrantContext } from "@/components/feed/fileGrant";
import { classifyArtifact, type ArtifactKind } from "@/lib/artifact/classify";
import { useLocale, type TFunction } from "@/lib/i18n";

import { hostedColumnInset, leftShellInset } from "../shellLayout";
import {
  artifactBasename,
  artifactContentUrl,
  artifactMetaUrl,
  failureFromStatus,
  formatBytes,
  withDownload,
  type ArtifactFailure,
  type ArtifactMeta,
  type FileGrant,
} from "./artifactResource";
import { frameSource, HtmlPane, MarkdownPane } from "./DocumentPanes";
import { ImagePane } from "./ImagePane";
import { hostedRoom, MIN_WIDTH, PreviewFrame, roomForSheet, useSheetBox, WIDTH_KEY, type OpenRequest } from "./PreviewFrame";
import { TextPane } from "./TextPane";

/* pdf.js is megabytes; its chunk must not exist on the network until the first
   PDF preview actually opens. */
const PdfPane = lazy(() => import("./PdfPane"));

type DocumentKind = "markdown" | "html" | null;

function documentKind(path: string): DocumentKind {
  if (/\.(?:md|markdown)$/i.test(path)) return "markdown";
  if (/\.html?$/i.test(path)) return "html";
  return null;
}

function kindLabel(t: TFunction, kind: ArtifactKind | null, doc: DocumentKind): string {
  if (doc === "markdown") return t("preview.kindMarkdown");
  if (doc === "html") return t("preview.kindHtml");
  if (kind === "pdf") return t("preview.kindPdf");
  if (kind === "image") return t("preview.kindImage");
  if (kind === "text") return t("preview.kindText");
  return t("preview.kindUnknown");
}

function failureCopy(t: TFunction, failure: ArtifactFailure): string {
  if (failure === "missing") return t("preview.missing");
  if (failure === "denied") return t("preview.denied");
  if (failure === "unsupported") return t("preview.unsupported");
  if (failure === "oversized") return t("preview.oversized");
  if (failure === "changed") return t("preview.changed");
  if (failure === "aborted") return t("preview.aborted");
  return t("preview.error");
}

/** The open document. The page downloads this file when the first one opens. */
export function PreviewSheet({
  open,
  mobile,
  onClose,
  onReload,
}: {
  open: OpenRequest;
  mobile: boolean;
  onClose: () => void;
  onReload: (next: OpenRequest) => void;
}) {
  const { t } = useLocale();
  /* What the metadata read answered, tagged with the request it answered.
     A newer open renders before its own read has even started, so anything
     loaded for an earlier request is never shown with the new path — a pane
     mounted with the previous file's ETag would ask for the new file with the
     wrong If-Match and fail as "changed". */
  const [loaded, setLoaded] = useState<{ request: OpenRequest; meta: ArtifactMeta | null; failure: ArtifactFailure | null } | null>(null);
  const current = loaded?.request === open ? loaded : null;
  const meta = current?.meta ?? null;
  const failure = current?.failure ?? null;
  const box = useSheetBox(mobile);
  const { setWidth } = box;

  /* The meta round-trip is the load this surface exists for, keyed to the
     open request; an aborted (superseded) read settles nothing. */
  useEffect(() => {
    const controller = new AbortController();
    const settle = (meta: ArtifactMeta | null, failure: ArtifactFailure | null) => {
      if (!controller.signal.aborted) setLoaded({ request: open, meta, failure });
    };
    void fetch(open.source?.metaUrl ?? artifactMetaUrl(open.target.path, open.grant), { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          settle(null, failureFromStatus(response.status));
          return;
        }
        settle((await response.json()) as ArtifactMeta, null);
      })
      .catch(() => settle(null, "error"));
    return () => controller.abort();
  }, [open]);

  /* Desktop resize: pointer-drag on the left edge, clamped so the conversation
     stays visible; persisted so the next preview opens at the same width. */
  const resizeFrom = useCallback(
    (down: PointerEvent | { clientX: number }) => {
      const move = (event: PointerEvent) => {
        const wanted = Math.max(MIN_WIDTH, window.innerWidth - event.clientX);
        if (hostedColumnInset() > 0) {
          /* Where the sheet takes the window whole there is nothing to drag. */
          const room = hostedRoom(window.innerWidth, hostedColumnInset());
          if (room !== null) setWidth(Math.min(wanted, room));
          return;
        }
        setWidth(Math.min(wanted, roomForSheet(window.innerWidth, leftShellInset())));
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        setWidth((value) => {
          try {
            window.localStorage.setItem(WIDTH_KEY, String(value));
          } catch {
            /* private mode */
          }
          return value;
        });
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      void down;
    },
    [setWidth],
  );

  const target = open.target;
  /* The bytes' address: a committed file's own route, else `/api/artifact`. */
  const contentUrl = open.source?.contentUrl ?? artifactContentUrl(target.path, { grant: open.grant });
  const doc = documentKind(target.path);
  const documentGrant = useMemo<FileGrant | null>(
    () => (open.grant && !open.source ? { taskId: open.grant.taskId, from: doc === "markdown" ? target.path : null } : null),
    [open.grant, open.source, doc, target.path],
  );
  const name = meta?.name ?? artifactBasename(target.path);
  const kind = meta?.kind ?? classifyArtifact(target.path)?.kind ?? null;
  const state = failure ?? (meta ? "ready" : "loading");
  const reload = useCallback(
    () => onReload({ ...open, nonce: open.nonce + 1 }),
    [onReload, open],
  );
  /* A pane's failure belongs to the request that mounted it. */
  const onPaneFailure = useCallback(
    (code: ArtifactFailure) =>
      setLoaded((previous) => (previous && previous.request === open ? { ...previous, failure: code } : previous)),
    [open],
  );

  const body = failure ? (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center" role="alert">
      <FileWarning className="h-8 w-8 text-warning" aria-hidden />
      <div className="max-w-[340px] text-[13px] font-semibold text-primary">{failureCopy(t, failure)}</div>
      {/* The path the link named, so a wrong or stale link is visible for what it is. */}
      <code data-preview-failure-path className="max-w-full break-all rounded-md bg-sunken px-2 py-1 font-mono text-[11.5px] text-muted">
        {target.path}
      </code>
      {meta ? <div className="text-[12px] text-muted">{formatBytes(meta.size)}</div> : null}
      {failure === "changed" || failure === "error" || failure === "aborted" ? (
        <button
          type="button"
          className="rounded-[8px] border border-border bg-card px-3 py-1.5 text-[12.5px] font-semibold text-primary hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
          onClick={reload}
        >
          {t("preview.reload")}
        </button>
      ) : null}
    </div>
  ) : !meta ? (
    <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-muted" role="status">
      {t("preview.loading")}
    </div>
  ) : meta.kind === "text" && doc === "markdown" ? (
    <MarkdownPane key={`${open.nonce}`} path={target.path} meta={meta} anchor={target.anchor} line={target.line} mobile={mobile} onFailure={onPaneFailure} contentUrl={contentUrl} />
  ) : meta.kind === "text" && doc === "html" && meta.frame ? (
    <HtmlPane key={`${open.nonce}`} path={target.path} meta={{ ...meta, frame: meta.frame }} anchor={target.anchor} line={target.line} mobile={mobile} onFailure={onPaneFailure} />
  ) : meta.kind === "text" ? (
    <TextPane key={`${open.nonce}`} path={target.path} meta={meta} line={target.line} mobile={mobile} onFailure={onPaneFailure} contentUrl={contentUrl} />
  ) : meta.kind === "image" ? (
    <ImagePane key={`${open.nonce}`} path={target.path} meta={meta} mobile={mobile} onFailure={onPaneFailure} contentUrl={contentUrl} />
  ) : (
    <Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-muted" role="status">
          {t("preview.loading")}
        </div>
      }
    >
      <PdfPane key={`${open.nonce}`} path={target.path} etag={meta.etag} mobile={mobile} onFailure={onPaneFailure} contentUrl={contentUrl} />
    </Suspense>
  );

  return (
    <PreviewFrame box={box} layer={open.layer} label={t("preview.dialogTitle", { name })} onClose={onClose} data-artifact-state={state} data-artifact-kind={kind ?? ""}>
      {mobile ? null : (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("preview.resize")}
          title={t("preview.resize")}
          className="absolute inset-y-0 left-0 w-1.5 cursor-col-resize hover:bg-accent/30"
          onPointerDown={(event) => {
            event.preventDefault();
            resizeFrom(event.nativeEvent);
          }}
        />
      )}
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-bold text-primary" title={name}>
            {name}
          </div>
          {/* Each fact stays whole; the line wraps between facts, and a separator ends the fact before it. */}
          <div className="flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted">
            <span className="whitespace-nowrap">{kindLabel(t, kind, doc)}{meta ? <span aria-hidden> ·</span> : null}</span>
            {meta ? <span className="whitespace-nowrap">{formatBytes(meta.size)}{meta.revision ? <span aria-hidden> ·</span> : null}</span> : null}
            {meta?.revision ? <span className="whitespace-nowrap font-mono" title={meta.revision.head}>{t("preview.revision", { sha: meta.revision.head.slice(0, 7) })}</span> : null}
          </div>
        </div>
        {meta && failure !== "missing" && failure !== "denied" ? (
          <>
            {!meta.frameOnly ? <a
              href={open.source ? withDownload(open.source.contentUrl) : artifactContentUrl(target.path, { download: true, grant: open.grant })}
              download={name}
              aria-label={t("preview.download")}
              title={t("preview.download")}
              className={`flex shrink-0 items-center justify-center rounded-[8px] border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${mobile ? "h-11 w-11" : "h-7 w-7"}`}
            >
              <Download className={mobile ? "h-5 w-5" : "h-3.5 w-3.5"} aria-hidden />
            </a> : null}
            <a
              /* An HTML report opens as a page (in its sandbox), not as source text. */
              href={meta.frame ? frameSource(meta.frame, target.anchor) : contentUrl}
              data-preview-open-external
              target="_blank"
              rel="noreferrer"
              aria-label={t("preview.openExternal")}
              title={t("preview.openExternal")}
              className={`flex shrink-0 items-center justify-center rounded-[8px] border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${mobile ? "h-11 w-11" : "h-7 w-7"}`}
            >
              <ExternalLink className={mobile ? "h-5 w-5" : "h-3.5 w-3.5"} aria-hidden />
            </a>
          </>
        ) : null}
        <button
          type="button"
          aria-label={t("preview.close")}
          title={t("preview.close")}
          onClick={onClose}
          className={`flex shrink-0 items-center justify-center rounded-[8px] border border-border bg-canvas text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${mobile ? "h-11 w-11" : "h-7 w-7"}`}
        >
          <X className={mobile ? "h-5 w-5" : "h-4 w-4"} aria-hidden />
        </button>
      </div>
      {/* A local Markdown document lends its own links and pictures to the
          task it was opened for. */}
      <FileGrantContext.Provider value={documentGrant}>{body}</FileGrantContext.Provider>
    </PreviewFrame>
  );
}
