"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import { FileGrantContext } from "@/components/feed/fileGrant";
import { LoadFailure } from "@/components/onDemand/LoadFailure";
import { usePart } from "@/components/onDemand/onDemand";
import { part } from "@/lib/client/part";
import { classifyArtifact, type ArtifactKind } from "@/lib/artifact/classify";
import { useLocale, type TFunction } from "@/lib/i18n";

import type { PaneFacts } from "./ArtifactBody";
import { artifactBasename, artifactContentUrl, formatBytes, frameSource, withDownload, type FileGrant } from "./artifactResource";
import type { DocumentMode } from "./DocumentPanes";
import { PreviewBar, type PreviewActions } from "./PreviewBar";
import { PreviewFrame, usePreviewFrame, type OpenRequest } from "./PreviewFrame";
import type { PaneZoom } from "./previewControls";
import { contentUrlOf, documentKind, useArtifact, type DocumentKind } from "./useArtifact";
import { scrollByKey, typesInto, useSheetKeys } from "./useSheetKeys";

/** Only the pane arrives late. The bar, keyboard and drag belong to the open sheet. */
export const previewBody = part(() => import("./ArtifactBody").then((file) => file.ArtifactBody));

function kindLabel(t: TFunction, kind: ArtifactKind | null, doc: DocumentKind): string {
  if (doc === "markdown") return t("preview.kindMarkdown");
  if (doc === "html") return t("preview.kindHtml");
  if (kind === "pdf") return t("preview.kindPdf");
  if (kind === "image") return t("preview.kindImage");
  if (kind === "text") return t("preview.kindText");
  return t("preview.kindUnknown");
}

export function PreviewSheet({ open, layerZ, mobile, onClose, onGo, onWide }: {
  open: OpenRequest;
  layerZ: number;
  mobile: boolean;
  onClose: () => void;
  onGo: (index: number) => void;
  onWide: (wide: boolean) => void;
}) {
  const { t } = useLocale();
  const frame = usePreviewFrame(open, mobile, onClose);
  const { containerRef, isTopLayer } = frame;
  /* There is a conversation the sheet can stand beside. */
  const neighboured = !mobile && open.layer !== "overlay";

  const file = open.files[open.index]!;
  /* A re-read of the same file after it changed or failed. */
  const [again, setAgain] = useState(0);
  const request = `${open.nonce}:${again}`;
  const body = usePart(previewBody);
  // The keyboard may be on Retry when its button leaves the sheet.
  useLayoutEffect(() => {
    if (!body.ready && !body.failure && isTopLayer() && document.activeElement === document.body) {
      containerRef.current?.focus({ preventScroll: true });
    }
  }, [body, containerRef, isTopLayer]);
  const read = useArtifact(file, request, body.ready);
  const { meta, failure } = read;

  const { target, source, grant } = file;
  const doc = documentKind(target.path);
  const twoFaced = meta?.kind === "text" && (doc === "markdown" || (doc === "html" && Boolean(meta.frame) && !meta.frameOnly));
  /* What the person chose for this one file; a step starts the next afresh.
     A `:line` names a line of the source, so that is where such a link lands. */
  const [view, setView] = useState<{ request: string; mode?: DocumentMode; finding?: boolean; facts?: PaneFacts }>({ request });
  const shown = view.request === request ? view : { request };
  const change = useCallback((next: Partial<typeof view>) => setView((was) => ({ ...(was.request === request ? was : { request }), ...next })), [request]);
  const [wrap, setWrap] = useState(true);
  const mode: DocumentMode = shown.mode ?? (twoFaced && target.line ? "source" : "rendered");
  const asText = meta?.kind === "text" && !failure && (twoFaced ? mode === "source" : !(doc === "html" && meta.frame));
  const finding = asText && Boolean(shown.finding);
  const onFacts = useCallback((facts: PaneFacts) => change({ facts }), [change]);

  const step = useCallback((direction: -1 | 1) => onGo(open.index + direction), [onGo, open.index]);
  const zoomRef = useRef<PaneZoom | null>(null);
  const onZoom = useCallback((zoom: PaneZoom | null) => { zoomRef.current = zoom; }, []);

  useSheetKeys(containerRef, isTopLayer, (event) => {
    const element = event.target as HTMLElement | null;
    if (event.altKey) return false;
    if (event.ctrlKey || event.metaKey) {
      if (event.code !== "KeyF" || event.shiftKey || !asText) return false;
      change({ finding: true });
      containerRef.current?.querySelector<HTMLInputElement>("[data-preview-find] input")?.select();
      return true;
    }
    if (typesInto(element) || element?.closest?.("[data-preview-facts]")) return false;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      step(event.key === "ArrowRight" ? 1 : -1);
      return true;
    }
    if (event.key === "+" || event.key === "=") { zoomRef.current?.by(1.25); return true; }
    if (event.key === "-") { zoomRef.current?.by(1 / 1.25); return true; }
    if (event.key === "0") { zoomRef.current?.reset(); return true; }
    if (event.code === "KeyF" && neighboured) { onWide(!open.wide); return true; }
    /* The document scrolls by key without being pressed first. */
    const scroller = containerRef.current?.querySelector<HTMLElement>("[data-preview-scroll]");
    if (!scroller || (element && scroller.contains(element))) return false;
    const by = scrollByKey(event, scroller, containerRef.current);
    if (!by) return false;
    scroller.scrollBy({ top: by });
    return true;
  });

  const documentGrant = useMemo<FileGrant | null>(
    () => (grant && !source ? { taskId: grant.taskId, from: doc === "markdown" ? target.path : null } : null),
    [grant, source, doc, target.path],
  );
  const name = meta?.name ?? artifactBasename(target.path);
  const kind = meta?.kind ?? classifyArtifact(target.path)?.kind ?? null;
  const facts = [
    kindLabel(t, kind, doc),
    ...(shown.facts ? ["pages" in shown.facts ? t("preview.pages", { count: shown.facts.pages }) : `${shown.facts.pixels.width} × ${shown.facts.pixels.height}`] : []),
    ...(meta?.etag && meta.etag !== "*" ? [formatBytes(meta.size)] : []),
    ...(meta?.revision ? [t("preview.revision", { sha: meta.revision.head.slice(0, 7) })] : []),
  ];
  const reachable = meta !== null && (failure === null || failure === "oversized" || failure === "changed" || failure === "error" || failure === "aborted" || failure === "busy");
  const actions: PreviewActions = {
    ...(twoFaced && !failure ? { mode: { shown: mode, onMode: (next: DocumentMode) => change({ mode: next, finding: false }) } } : {}),
    ...(asText ? { find: { open: finding, onToggle: () => change({ finding: !finding }) }, wrap: { on: wrap, onToggle: () => setWrap((was) => !was) } } : {}),
    ...(neighboured ? { wide: { on: open.wide, onToggle: () => onWide(!open.wide) } } : {}),
    ...(reachable && !meta.frameOnly ? { download: source ? withDownload(source.contentUrl) : artifactContentUrl(target.path, { download: true, grant }) } : {}),
    /* An HTML report opens as a page (in its sandbox), not as source text. */
    ...(reachable ? { external: meta.frame ? frameSource(meta.frame, target.anchor) : contentUrlOf(file) } : {}),
  };

  return (
    <PreviewFrame frame={frame} open={open} layerZ={layerZ} mobile={mobile} name={name} state={body.failure ? "error" : failure ?? (meta ? "ready" : "loading")} kind={kind ?? ""}>
      <PreviewBar name={name} path={target.path} facts={facts} queue={open} actions={actions} mobile={mobile} onGo={onGo} onClose={onClose} />
      {/* A local Markdown document lends its own links and pictures to the
          task it was opened for. */}
      <FileGrantContext.Provider value={documentGrant}>
        <div key={`${request}:${mode}`} className="flex min-h-0 flex-1 flex-col" data-preview-body="">
          {body.ready ? <body.value
            file={file}
            read={read}
            mobile={mobile}
            wide={!mobile && open.wide}
            {...(asText ? { text: { wrap, finding, onFindClose: () => { change({ finding: false }); containerRef.current?.focus({ preventScroll: true }); } } } : {})}
            onReload={() => setAgain((was) => was + 1)}
            onStep={step}
            onClose={onClose}
            onZoom={onZoom}
            onFacts={onFacts}
          /> : body.failure ? (
            <LoadFailure failure={body.failure} className="m-4" />
          ) : (
            <div className="flex flex-1 items-center justify-center p-6 text-[13px] text-muted" role="status">{t("preview.loading")}</div>
          )}
        </div>
      </FileGrantContext.Provider>
    </PreviewFrame>
  );
}
