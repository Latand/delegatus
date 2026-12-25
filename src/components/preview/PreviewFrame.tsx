"use client";

import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { above, LAYER } from "@/components/layers";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import type { FileLinkTarget } from "@/lib/artifact/linkTarget";

import { useModalLayer } from "../modalLayer";
import { setHostedSheetLeft, useHostedColumnLeft, useHostedWindowLeft, useLeftShellInset } from "../shellLayout";
import type { FileGrant } from "./artifactResource";
import type { ArtifactPreviewSource } from "./previewBus";

/*
 * The document preview's place on the screen: around the sheet, and around its
 * download, so nothing moves when the sheet arrives.
 */

export const WIDTH_KEY = "llvPreviewWidth";
export const MIN_WIDTH = 380;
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

export interface OpenRequest {
  path: string;
  /** The file the link names: resolved where the link was rendered, or read
      from `path` for the `#a=` entry. */
  target: FileLinkTarget;
  /** Where the bytes are read from when it is not a local path (a task's
      committed file); absent, the sheet reads `/api/artifact`. */
  source?: ArtifactPreviewSource;
  /** `overlay`: painted above the modal dialog that opened it. */
  layer?: "overlay";
  /** The task the link's feed or document read its files for. */
  grant?: FileGrant;
  /** Bumps on every open so re-opening the same path restarts its load. */
  nonce: number;
  /** The open came from the `#a=` URL fragment (issue #884), not a clicked
      link: hash navigation away closes it, and a user close strips the
      fragment so a reload does not resurrect the sheet. */
  fromFragment?: boolean;
}

function storedWidth(): number {
  try {
    const raw = window.localStorage.getItem(WIDTH_KEY);
    const value = Number(raw);
    if (Number.isFinite(value) && value >= MIN_WIDTH) return value;
  } catch {
    /* private mode */
  }
  return 560;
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

/** The sheet's width: the remembered one, cut to the room beside the shell or in the agent window. */
export function useSheetBox(mobile: boolean) {
  const [width, setWidth] = useState(storedWidth);
  const shellInset = useLeftShellInset();
  const hostedLeft = useHostedColumnLeft();
  const hostedWindowLeft = useHostedWindowLeft();
  const hosted = !mobile && hostedLeft > 0;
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
  return { mobile, inset, hosted, width, hostedWidth, setWidth };
}

export function PreviewFrame({ box: { mobile, inset, hosted, width, hostedWidth }, layer, label, onClose, children, ...rest }: {
  box: ReturnType<typeof useSheetBox>;
  layer: OpenRequest["layer"];
  label: string;
  onClose: () => void;
  children: ReactNode;
} & HTMLAttributes<HTMLDivElement> & { [data: `data-${string}`]: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isTopLayer = useModalLayer({ containerRef, onClose });
  /* Opened over a full-screen conversation, the preview takes Escape before the
     window under it does — but only while no modal dialog sits above it. */
  useOverlayEscape(onClose, true, isTopLayer);
  const layerZ = layer === "overlay" ? LAYER.overlay : above("reader");
  /* Portal to <body>: feed rows live under transformed board panes, and the
     sheet must anchor to the viewport, not a pane. */
  return createPortal(
    <>
      {/* A sheet opened above a modal dims what it covers, as that modal dims the board, so the cut-off text beside it reads as background. */}
      {layer === "overlay" && !mobile ? <div aria-hidden data-artifact-preview-scrim="" className="fixed inset-0 bg-black/40" style={{ zIndex: layerZ }} onClick={(event) => { event.stopPropagation(); onClose(); }} /> : null}
    <div
      ref={containerRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      data-artifact-preview
      {...rest}
      className={`fixed flex flex-col border-border bg-card shadow-1 focus-visible:outline-none ${
        mobile ? "inset-0" : "inset-y-0 right-0 border-l"
      }`}
      data-artifact-preview-inset={mobile ? undefined : inset}
      /* `max()/min()` in CSS so the viewport term stays live without a resize
         listener; the inset term re-renders with the dock beside it. */
      style={mobile
        ? { zIndex: layerZ }
        : hosted
          ? { zIndex: layerZ, width: `${hostedWidth}px` }
          : { zIndex: layerZ, width: `max(${MIN_WIDTH}px, min(${width}px, calc(100vw - ${MIN_CONVERSATION + inset}px)))` }}
    >
      {children}
    </div>
    </>,
    document.body,
  );
}
