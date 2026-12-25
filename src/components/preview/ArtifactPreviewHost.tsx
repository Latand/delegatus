"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { FileGrantContext } from "@/components/feed/fileGrant";
import { above, LAYER } from "@/components/layers";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { classifyArtifact, type ArtifactKind } from "@/lib/artifact/classify";
import { parseArtifactFragment } from "@/lib/artifact/fragment";
import { useLocale, type TFunction } from "@/lib/i18n";

import { useModalLayer } from "../modalLayer";
import {
  hostedColumnInset,
  leftShellInset,
  setHostedSheetLeft,
  useHostedColumnLeft,
  useHostedWindowLeft,
  useLeftShellInset,
} from "../shellLayout";
import { ArtifactBody, contentUrlOf, documentKind, useArtifact, type DocumentKind, type PaneFacts } from "./ArtifactBody";
import { artifactBasename, artifactContentUrl, formatBytes, withDownload, type FileGrant } from "./artifactResource";
import { frameSource, type DocumentMode } from "./DocumentPanes";
import { PreviewBar, type PreviewActions } from "./PreviewBar";
import { onArtifactPreview } from "./previewBus";
import type { PaneZoom } from "./previewControls";
import { previewTarget, queueFor, trackPressedLink, type PreviewFile, type PreviewQueue } from "./previewQueue";
import { scrollByKey, typesInto, useSheetKeys } from "./useSheetKeys";

const WIDTH_KEY = "llvPreviewWidth";
/** The last choice between the whole window and a place beside the conversation. */
const WIDE_KEY = "llvPreviewWide";
const MIN_WIDTH = 380;
/** Keep at least this much conversation visible beside the desktop sheet. */
const MIN_CONVERSATION = 320;
/** Over the agent window the sheet may narrow to this to keep the floor of
    conversation; below it the sheet takes the window instead. */
const HOSTED_MIN_WIDTH = 360;

/**
 * The sheet is fixed to the right edge, so it covers whatever the shell puts
 * under it — including surfaces pushed into the row from the LEFT, which its
 * own `100vw` clamp cannot see. `leftShellInset` is the rail plus the
 * orchestrator dock when that dock is open (PRD #976 decision 1), and the
 * remembered width yields to it: a document opened at 560px on a 1440px screen
 * used to bury the board down to 192px. The sheet gives way rather than the
 * dock because it is opened on demand while the dock is a surface the operator
 * sized on purpose — and the sheet still keeps its own {@link MIN_WIDTH}.
 */
export function roomForSheet(viewportWidth: number, inset: number): number {
  return Math.max(MIN_WIDTH, viewportWidth - MIN_CONVERSATION - Math.max(0, inset));
}

/**
 * Over the agent window `columnLeft` is the edge of its conversation column.
 * The widest sheet that leaves the floor of conversation beside it, or null
 * where even the narrowest useful sheet no longer fits.
 */
export function hostedRoom(viewportWidth: number, columnLeft: number): number | null {
  const room = viewportWidth - MIN_CONVERSATION - Math.max(0, columnLeft);
  return room >= HOSTED_MIN_WIDTH ? room : null;
}

/**
 * The sheet's width over the agent window. Either it leaves at least the floor
 * of conversation (never wider than the room, however narrow a width was
 * stored), or it takes the whole window: a strip of conversation too narrow to
 * read is worse than none, so the list beside it gives way as well.
 */
export function hostedSheetWidth(stored: number, viewportWidth: number, columnLeft: number, windowLeft: number): number {
  const room = hostedRoom(viewportWidth, columnLeft);
  if (room !== null) return Math.min(stored, room);
  return Math.max(MIN_WIDTH, viewportWidth - Math.max(0, windowLeft));
}

interface OpenRequest extends PreviewQueue {
  /** `overlay`: painted above the modal dialog that opened it, over the whole window. */
  layer?: "overlay";
  /** Hears which file was open when the person closed the sheet. */
  onLeave?: (file: PreviewFile) => void;
  /** Over the whole window rather than beside the conversation. */
  wide: boolean;
  /** The width the person asked for while this sheet was open. */
  chosen?: boolean;
  /** Bumps on every open so re-opening the same path restarts its load. */
  nonce: number;
  /** The open came from the `#a=` URL fragment (issue #884), not a clicked
      link: hash navigation away closes it, and a user close strips the
      fragment so a reload does not resurrect the sheet. */
  fromFragment?: boolean;
}

function kindLabel(t: TFunction, kind: ArtifactKind | null, doc: DocumentKind): string {
  if (doc === "markdown") return t("preview.kindMarkdown");
  if (doc === "html") return t("preview.kindHtml");
  if (kind === "pdf") return t("preview.kindPdf");
  if (kind === "image") return t("preview.kindImage");
  if (kind === "text") return t("preview.kindText");
  return t("preview.kindUnknown");
}

function stored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    /* private mode */
    return null;
  }
}

function store(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

function storedWidth(): number {
  const value = Number(stored(WIDTH_KEY));
  return Number.isFinite(value) && value >= MIN_WIDTH ? value : 560;
}

/** Whether the file takes the whole window. Over a dialog it always does: there
    is no conversation to stand beside. Elsewhere a picture does, since it needs
    the window to be read. That is asked at every file, so a step from a document
    to a picture widens the sheet and the step back returns it; the person's own
    choice wins over it. */
function takesWindow(queue: PreviewQueue, layer: "overlay" | undefined, chosen: boolean | undefined): boolean {
  if (layer === "overlay") return true;
  if (chosen !== undefined) return chosen;
  const kept = stored(WIDE_KEY);
  if (kept !== null) return kept === "1";
  return classifyArtifact(queue.files[queue.index]!.target.path)?.kind === "image";
}

/**
 * The ONE in-app document preview surface (issue #875). Mounted once in the
 * Viewer shell; any rendered artifact link opens it through the preview bus.
 * A click-open is pure same-document React state: opening, switching and
 * closing write nothing to the URL, history, board or transcript, and trigger
 * no snapshot or scan — the only network the surface owns is /api/artifact.
 *
 * The files a link came with (`previewQueue.ts`) stay open with it: ← and →, a
 * sideways swipe, the arrows in the bar and the list under the name step
 * through them.
 *
 * The `#a=` fragment (issue #884) is the surface's second entry point: a
 * pasted or bookmarked URL naming an artifact opens the same sheet on load,
 * through the same classifier and the same /api/artifact authorization —
 * unsupported, out-of-root and missing paths land on the explicit failure
 * states exactly as a click would. Only that entry touches the URL: hash
 * navigation away closes a fragment-opened sheet, and a user close strips the
 * fragment in place (replaceState, never push) so Back keeps the browser's
 * semantics and a reload does not resurrect the preview.
 */
export function ArtifactPreviewHost({ mobile }: { mobile: boolean }) {
  const [open, setOpen] = useState<OpenRequest | null>(null);
  useEffect(() => {
    const pressed = trackPressedLink();
    const stop = onArtifactPreview((request) => {
      const link = pressed.take();
      setOpen((previous) => {
        const queue = queueFor(request, link, previous);
        /* A link clicked inside the open document names no layer: the sheet
           keeps the one it has, and whoever waits for its close. */
        const layer = request.layer ?? previous?.layer;
        const onLeave = request.onLeave ?? previous?.onLeave;
        return { ...queue, wide: takesWindow(queue, layer, previous?.chosen), chosen: previous?.chosen, nonce: (previous?.nonce ?? 0) + 1, ...(layer ? { layer } : {}), ...(onLeave ? { onLeave } : {}) };
      });
    });
    return () => {
      stop();
      pressed.stop();
    };
  }, []);
  /* The initial `#a=` read IS this entry point's load: the fragment is
     invisible to the server render, so it applies exactly once on mount and
     then tracks hash navigation. */
  useEffect(() => {
    const applyFragment = () => {
      const path = parseArtifactFragment(window.location.hash);
      setOpen((previous) => {
        if (path !== null) {
          const queue: PreviewQueue = { files: [{ path, target: previewTarget(path) }], index: 0 };
          return { ...queue, wide: takesWindow(queue, undefined, previous?.chosen), chosen: previous?.chosen, nonce: (previous?.nonce ?? 0) + 1, fromFragment: true };
        }
        /* The hash moved elsewhere (Back included): a preview the fragment
           opened follows it closed; a click-opened one is URL-independent
           state and stays. */
        return previous?.fromFragment ? null : previous;
      });
    };
    applyFragment();
    window.addEventListener("hashchange", applyFragment);
    return () => window.removeEventListener("hashchange", applyFragment);
  }, []);
  const close = useCallback(() => {
    setOpen(null);
    open?.onLeave?.(open.files[open.index]!);
    /* A URL still naming the artifact would resurrect it on reload. Replace
       in place — never push — so history length and Back stay untouched. */
    if (parseArtifactFragment(window.location.hash) !== null) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, [open]);
  const go = useCallback((index: number) => {
    setOpen((previous) => (previous && index >= 0 && index < previous.files.length
      ? { ...previous, index, wide: takesWindow({ files: previous.files, index }, previous.layer, previous.chosen), nonce: previous.nonce + 1 }
      : previous));
  }, []);
  const widen = useCallback((wide: boolean) => {
    store(WIDE_KEY, wide ? "1" : "0");
    setOpen((previous) => (previous ? { ...previous, wide, chosen: wide } : previous));
  }, []);
  if (!open) return null;
  return <PreviewSheet key="sheet" open={open} mobile={mobile} onClose={close} onGo={go} onWide={widen} />;
}

/** The viewport width, live while `active`; the CSS-only width of the board
    case cannot express "take the whole column" below the conversation floor. */
function useViewportWidth(active: boolean): number {
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 0 : window.innerWidth));
  useEffect(() => {
    if (!active) return;
    const measure = () => setWidth(window.innerWidth);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [active]);
  return width;
}

/** Where the docked sheet stands: its width, and the drag on its left edge. */
function useDockedWidth(docked: boolean): { inset: number; width: string; resize: () => void } {
  const [width, setWidth] = useState(storedWidth);
  const shellInset = useLeftShellInset();
  const hostedLeft = useHostedColumnLeft();
  const hostedWindowLeft = useHostedWindowLeft();
  const hosted = docked && hostedLeft > 0;
  /* Over the agent window, the floor is measured from the window's conversation
     column; the window covers the sidebar and the dock beside it. */
  const inset = hosted ? hostedLeft : shellInset;
  const viewportWidth = useViewportWidth(hosted);
  const hostedWidth = hosted ? hostedSheetWidth(width, viewportWidth, hostedLeft, hostedWindowLeft) : 0;
  /* The window wraps its conversation at the sheet's edge. */
  useLayoutEffect(() => {
    setHostedSheetLeft(hosted ? viewportWidth - hostedWidth : 0);
  }, [hosted, viewportWidth, hostedWidth]);
  useLayoutEffect(() => () => setHostedSheetLeft(0), []);

  /* A drag on the left edge, clamped so the conversation stays visible;
     persisted so the next preview opens at the same width. */
  const resize = useCallback(() => {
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
        store(WIDTH_KEY, String(value));
        return value;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }, []);

  return {
    inset,
    /* `max()/min()` in CSS so the viewport term stays live without a resize
       listener; the inset term re-renders with the dock beside it. */
    width: hosted ? `${hostedWidth}px` : `max(${MIN_WIDTH}px, min(${width}px, calc(100vw - ${MIN_CONVERSATION + inset}px)))`,
    resize,
  };
}

function PreviewSheet({ open, mobile, onClose, onGo, onWide }: {
  open: OpenRequest;
  mobile: boolean;
  onClose: () => void;
  onGo: (index: number) => void;
  onWide: (wide: boolean) => void;
}) {
  const { t } = useLocale();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const docked = !mobile && !open.wide;
  /* There is a conversation the sheet can stand beside. */
  const neighboured = !mobile && open.layer !== "overlay";
  const { inset, width, resize } = useDockedWidth(docked);
  const isTopLayer = useModalLayer({ containerRef, onClose });
  /* Opened over a full-screen conversation, the preview takes Escape before the
     window under it does — but only while no modal dialog sits above it. */
  useOverlayEscape(onClose, true, isTopLayer);

  const file = open.files[open.index]!;
  /* A re-read of the same file after it changed or failed. */
  const [again, setAgain] = useState(0);
  const request = `${open.nonce}:${again}`;
  const read = useArtifact(file, request);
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

  const layerZ = open.layer === "overlay" ? LAYER.overlay : above("reader");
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

  /* Portal to <body>: feed rows live under transformed board panes, and the
     sheet must anchor to the viewport, not a pane. */
  return createPortal(
    <div
      ref={containerRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={t("preview.dialogTitle", { name })}
      data-artifact-preview
      data-artifact-state={failure ?? (meta ? "ready" : "loading")}
      data-artifact-kind={kind ?? ""}
      data-artifact-preview-inset={docked ? inset : undefined}
      data-preview-wide={mobile ? undefined : open.wide}
      className={`fixed flex flex-col bg-card focus-visible:outline-none ${
        docked ? "inset-y-0 right-0 border-l border-border shadow-1" : "inset-0 pt-[env(safe-area-inset-top)] [--sheet-foot:env(safe-area-inset-bottom)]"
      }`}
      style={docked ? { zIndex: layerZ, width } : { zIndex: layerZ }}
    >
      {docked ? (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("preview.resize")}
          title={t("preview.resize")}
          className="absolute inset-y-0 left-0 z-[4] w-1.5 cursor-col-resize hover:bg-accent/30"
          onPointerDown={(event) => {
            event.preventDefault();
            resize();
          }}
        />
      ) : null}
      <PreviewBar name={name} path={target.path} facts={facts} queue={open} actions={actions} mobile={mobile} onGo={onGo} onClose={onClose} />
      {/* A local Markdown document lends its own links and pictures to the
          task it was opened for. */}
      <FileGrantContext.Provider value={documentGrant}>
        <div key={`${request}:${mode}`} className="flex min-h-0 flex-1 flex-col" data-preview-body="">
          <ArtifactBody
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
          />
        </div>
      </FileGrantContext.Provider>
    </div>,
    document.body,
  );
}
