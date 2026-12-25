"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { above, LAYER } from "@/components/layers";
import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { useLocale } from "@/lib/i18n";

import { useModalLayer } from "../modalLayer";
import {
  hostedColumnInset,
  leftShellInset,
  setHostedSheetLeft,
  useHostedColumnLeft,
  useHostedWindowLeft,
  useLeftShellInset,
} from "../shellLayout";
import type { PreviewFile, PreviewQueue } from "./previewQueue";

const WIDTH_KEY = "llvPreviewWidth";
/** The last choice between the whole window and a place beside the conversation. */
export const WIDE_KEY = "llvPreviewWide";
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

export interface OpenRequest extends PreviewQueue {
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

export function stored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    /* private mode */
    return null;
  }
}

export function store(key: string, value: string): void {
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

export function usePreviewFrame(open: OpenRequest, mobile: boolean, onClose: () => void) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const docked = !mobile && !open.wide;
  const { inset, width, resize } = useDockedWidth(docked);
  const isTopLayer = useModalLayer({ containerRef, onClose });
  /* Opened over a full-screen conversation, the preview takes Escape before the
     window under it does — but only while no modal dialog sits above it. */
  useOverlayEscape(onClose, true, isTopLayer);
  return { containerRef, docked, inset, width, resize, isTopLayer };
}

export function PreviewFrame({ frame, open, mobile, name, state, kind, children }: {
  frame: ReturnType<typeof usePreviewFrame>;
  open: OpenRequest;
  mobile: boolean;
  name: string;
  state: string;
  kind?: string;
  children: ReactNode;
}) {
  const { t } = useLocale();
  const { containerRef, docked, inset, width, resize } = frame;
  const layerZ = open.layer === "overlay" ? LAYER.overlay : above("reader");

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
      data-artifact-state={state}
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
      {children}
    </div>,
    document.body,
  );
}
