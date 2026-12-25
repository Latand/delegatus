"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

import { isDoubleTap, swipeAxis, SWIPE_CLOSE_PX, SWIPE_STEP_PX, wheelFactor, type Tap } from "@/lib/imageGesture";

import type { PaneZoom } from "./previewControls";

/*
 * The hand on whatever scrolls (text, Markdown, PDF, a picture of a whole
 * page): a pinch and a ctrl+wheel (a trackpad pinch arrives as one) change its
 * size about the fingers or the cursor, and one finger drawn sideways steps to
 * the next file. One finger up or down stays the browser's own scroll.
 */

/** The element, or a parent inside the document, scrolls sideways: the finger is reading it. */
function readsSideways(target: EventTarget | null, scroller: HTMLElement): boolean {
  for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
    if (node === scroller) return false;
  }
  return false;
}

export function useDocumentHand(scrollRef: RefObject<HTMLElement | null>, { min, max, onStep, onClose, closer }: {
  min: number;
  max: number;
  onStep: (direction: -1 | 1) => void;
  /** Asked for by a finger drawn down from the very top, where there is nothing left to scroll to. */
  onClose?: () => void;
  /** The size a double click or a double tap goes to from the resting one. Text leaves it out: there the double click selects a word. */
  closer?: number;
}): { scale: number; zoom: PaneZoom } {
  const [scale, setScale] = useState(1);
  const live = useRef({ scale, onStep, onClose, closer });
  useLayoutEffect(() => { live.current = { scale, onStep, onClose, closer }; });
  /* What was under the hand before the size changed, put back under it after. */
  const held = useRef<{ x: number; y: number; width: number; height: number; left: number; top: number } | null>(null);

  const resize = useCallback((next: number, about?: { clientX: number; clientY: number }) => {
    const node = scrollRef.current;
    const settled = Math.min(max, Math.max(min, next));
    if (!node || settled === live.current.scale) return;
    const rect = node.getBoundingClientRect();
    held.current = {
      x: about ? about.clientX - rect.left : node.clientWidth / 2, y: about ? about.clientY - rect.top : 0,
      width: node.scrollWidth, height: node.scrollHeight, left: node.scrollLeft, top: node.scrollTop,
    };
    live.current.scale = settled;
    setScale(settled);
  }, [scrollRef, min, max]);

  useLayoutEffect(() => {
    const node = scrollRef.current;
    const was = held.current;
    held.current = null;
    if (!node || !was || !was.height || !was.width) return;
    node.scrollTop = ((was.top + was.y) * node.scrollHeight) / was.height - was.y;
    node.scrollLeft = ((was.left + was.x) * node.scrollWidth) / was.width - was.x;
  }, [scale, scrollRef]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    let swipe: { x: number; y: number; axis: "x" | "y" | null; sideways: boolean; top: boolean } | null = null;
    let tap: Tap | null = null;
    let touchedAt = -Infinity;
    let pinch: { spread: number; scale: number } | null = null;
    const spread = (touches: TouchList) => Math.hypot(touches[0]!.clientX - touches[1]!.clientX, touches[0]!.clientY - touches[1]!.clientY);

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      resize(live.current.scale * wheelFactor({ deltaY: event.deltaY, deltaMode: event.deltaMode, ctrlKey: Math.abs(event.deltaY) < 40 }), event);
    };
    const goCloser = (about: { clientX: number; clientY: number }) => {
      const { scale: now, closer: wanted } = live.current;
      if (wanted) resize(now === 1 ? wanted : 1, about);
    };
    /* A browser may send a double tap as a double click too; the taps have answered it. */
    const onDouble = (event: MouseEvent) => { if (event.timeStamp - touchedAt > 1000) goCloser(event); };
    const onStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        swipe = null;
        pinch = { spread: spread(event.touches), scale: live.current.scale };
        return;
      }
      const touch = event.touches[0]!;
      swipe = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, axis: null, sideways: !readsSideways(event.target, node), top: node.scrollTop <= 0 } : null;
    };
    const onMove = (event: TouchEvent) => {
      if (pinch && event.touches.length === 2) {
        event.preventDefault();
        if (pinch.spread > 0) {
          resize((pinch.scale * spread(event.touches)) / pinch.spread, {
            clientX: (event.touches[0]!.clientX + event.touches[1]!.clientX) / 2,
            clientY: (event.touches[0]!.clientY + event.touches[1]!.clientY) / 2,
          });
        }
        return;
      }
      const touch = event.touches[0]!;
      if (swipe && !swipe.axis) swipe.axis = swipeAxis(touch.clientX - swipe.x, touch.clientY - swipe.y);
    };
    const onEnd = (event: TouchEvent) => {
      if (event.touches.length) return;
      const ended = swipe;
      swipe = null;
      pinch = null;
      touchedAt = event.timeStamp;
      const touch = event.changedTouches[0];
      if (!ended || !touch || event.type === "touchcancel") return;
      if (!ended.axis) {
        const here: Tap = { x: touch.clientX, y: touch.clientY, at: event.timeStamp };
        const twice = isDoubleTap(tap, here);
        tap = twice ? null : here;
        if (twice) goCloser(touch);
        return;
      }
      if (!(document.getSelection()?.isCollapsed ?? true)) return;
      const dx = touch.clientX - ended.x;
      if (ended.axis === "x" && ended.sideways && Math.abs(dx) >= SWIPE_STEP_PX) live.current.onStep(dx < 0 ? 1 : -1);
      if (ended.axis === "y" && ended.top && touch.clientY - ended.y >= SWIPE_CLOSE_PX) live.current.onClose?.();
    };
    /* Outside React, whose wheel and touch listeners cannot hold back the page's own zoom. */
    node.addEventListener("wheel", onWheel, { passive: false });
    node.addEventListener("dblclick", onDouble);
    node.addEventListener("touchstart", onStart, { passive: true });
    node.addEventListener("touchmove", onMove, { passive: false });
    node.addEventListener("touchend", onEnd);
    node.addEventListener("touchcancel", onEnd);
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("dblclick", onDouble);
      node.removeEventListener("touchstart", onStart);
      node.removeEventListener("touchmove", onMove);
      node.removeEventListener("touchend", onEnd);
      node.removeEventListener("touchcancel", onEnd);
    };
  }, [scrollRef, resize]);

  const zoom = useMemo<PaneZoom>(() => ({
    by: (factor) => {
      const next = live.current.scale * factor;
      /* A step in and a step out meet at the resting size again. */
      resize(Math.abs(next - 1) < 0.02 ? 1 : next);
    },
    reset: () => resize(1),
  }), [resize]);
  return { scale, zoom };
}
