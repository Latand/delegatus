"use client";

import { useEffect, useRef, useState } from "react";

import { useCoarsePointer } from "@/hooks/useCoarsePointer";

import { Check, Copy } from "../icons";
import { tr } from "./parse";

/** Clipboard write with a hidden-textarea fallback: the viewer is also opened
    over plain-http LAN origins where navigator.clipboard does not exist. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* permission denied — try the legacy path */
  }
  /* Selecting the textarea takes focus; removing it would leave focus on <body>, out of the dialog or menu the
     copy was pressed in, so Escape and tab order there stop working. Focus goes back where it was. */
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  /* The element holds the whole text, a key included: it leaves the document on every exit, a throw from
     select() or execCommand() among them. */
  const ta = document.createElement("textarea");
  try {
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.value = "";
    ta.remove();
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  }
}

/** Ghost icon button that copies `text` and flashes a checkmark. `label`
    names what gets copied (defaults to a plain "copy").

    The 44px branch is sized off `(pointer: coarse)` — the same query
    `ACTION_GUTTER` reserves its wide gutter from — because the big target
    exists for a finger, and a finger is exactly what that query reports. It
    used to read `useIsMobile()`'s `(max-width: 767px)` viewport query instead,
    so a fine pointer under 768px (a desktop window dragged narrow, a
    split-screen pane, responsive-design mode without touch emulation) put a
    44px control against a 28px gutter and covered 22px of the message body.
    Size and gutter now read one axis and cannot disagree.

    It is a ghost at rest (#2148): no fill, frame or shadow competing with the
    text it copies, and a sunken ground on hover. The border stays, transparent,
    because the 22 px fine-pointer size `ACTION_SIZE_FINE_PX` counts it. */
export function CopyButton({ text, label, className = "", showLabel }: { text: string; label?: string; className?: string; showLabel?: boolean }) {
  const coarse = useCoarsePointer();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);
  const title = copied ? tr("common.copied") : (label ?? tr("common.copy"));
  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      onClick={(event) => {
        /* Feed buttons live inside <summary> collapsibles and message rows —
           a copy must not toggle or select what it sits on. */
        event.preventDefault();
        event.stopPropagation();
        void copyText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          if (timer.current !== null) window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1_400);
        });
      }}
      className={showLabel ? className : `inline-flex shrink-0 items-center justify-center rounded-[6px] border border-transparent text-muted hover:bg-sunken hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${coarse ? "h-11 w-11" : "p-1"} ${className}`}
    >
      {copied ? <Check className={coarse ? "h-4 w-4 text-success" : "h-3 w-3 text-success"} aria-hidden /> : <Copy className={coarse ? "h-4 w-4" : "h-3 w-3"} aria-hidden />}
      {showLabel && title}
    </button>
  );
}
