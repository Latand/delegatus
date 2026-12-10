"use client";

import { useLayoutEffect, useRef } from "react";

import { caretAtEnd, clampHeight, shouldPin } from "@/lib/composerScroll";

export interface AutosizePinnedOptions {
  /** Delivery owners can retain their field while its view is dormant. */
  active?: boolean;
  /** The element `ref` currently holds, when the field can be replaced while
      this hook stays mounted; a new one is measured as it arrives. */
  field?: HTMLTextAreaElement | null;
  /** Maximum field height in pixels; beyond it the field scrolls internally. */
  maxPx: number;
  /** Minimum field height in pixels (a multi-line default before any text). */
  minPx?: number;
  /** True while a live dictation drives the field: pin to the newest words on
      every update regardless of the (readOnly) caret position. */
  pinned: boolean;
}

/**
 * Grows a textarea to fit its content up to `maxPx`, then pins the scroll to
 * the newest text so live dictation and end-of-field typing never scroll the
 * latest words out of view — while leaving the scroll untouched when the caret
 * is parked mid-text for editing. Re-measures on every `value` change (covers
 * restored drafts, dictation inserts, and typing), on a new `field`, on a
 * placeholder change while the field is empty, and on a width change.
 *
 * The shared seam behind every composer surface (`useComposer` for the pane /
 * draft / bulk / task-create composers, and the task edit field directly), so
 * the grow-and-pin behavior is identical everywhere the mic lives.
 */
export function useAutosizePinned(
  ref: React.RefObject<HTMLTextAreaElement | null>,
  value: string,
  { maxPx, minPx = 0, pinned, active = true, field }: AutosizePinnedOptions,
): void {
  const native = useRef<{ element: HTMLTextAreaElement } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const view = el?.ownerDocument.defaultView;
    if (!active || !el || !view?.CSS?.supports("field-sizing", "content")
      || view.getComputedStyle(el).getPropertyValue("field-sizing") !== "content") return;
    const style = el.style;
    const previous = { height: style.height, min: style.minHeight, max: style.maxHeight };
    style.height = "auto";
    style.minHeight = `${minPx}px`;
    style.maxHeight = `${maxPx}px`;
    native.current = { element: el };
    return () => {
      native.current = null;
      style.height = previous.height;
      style.minHeight = previous.min;
      style.maxHeight = previous.max;
    };
  }, [ref, field, active, minPx, maxPx]);

  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    if (native.current?.element === el) {
      // Native edits reveal the caret themselves, and reading layout here would
      // synchronously lay out the whole board before this keystroke paints. The
      // reveal stops at the caret's glyph, short of its line's box and the
      // field's bottom padding: a draft taller than the field then rests
      // mid-line, its top line cut by the field's edge (seen 2026-12-01 at
      // 320 x 568, 7 px). So an edit that leaves the caret at the end is
      // pinned to the end on the next frame, as every other change is; the
      // write lands where that frame lays the page out anyway.
      if (!pinned && !caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length)) return;
      const view = el.ownerDocument.defaultView!;
      const frame = view.requestAnimationFrame(() => { el.scrollTop = Number.MAX_SAFE_INTEGER; });
      return () => view.cancelAnimationFrame(frame);
    }
    fit(el, maxPx, minPx, pinned, true);
  }, [ref, value, maxPx, minPx, pinned, active, field]);

  /* An empty field is as tall as its placeholder, and the placeholder changes
     without the value doing so: a seat whose structured host is still being
     resolved swaps «message the agent» for the longer «… reconnecting to its
     session…», which wraps to a second line on a phone. Measured only on value
     changes, the field kept the one line it had and showed the tops of the
     second line's letters over the tools row. A width change rewraps the same
     text, so it re-measures too — on the next frame, because resizing the
     field from its own resize notification is a ResizeObserver loop. */
  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    if (native.current?.element === el) return;
    const placeholder = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      if (!el.value) fit(el, maxPx, minPx, pinned, false);
    });
    placeholder?.observe(el, { attributes: true, attributeFilter: ["placeholder"] });
    let width = el.getBoundingClientRect().width;
    let frame = 0;
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const next = el.getBoundingClientRect().width;
      if (next === width) return;
      width = next;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fit(el, maxPx, minPx, pinned, false));
    });
    resize?.observe(el);
    return () => {
      placeholder?.disconnect();
      resize?.disconnect();
      /* Only a resize schedules a frame: with none scheduled (or no ResizeObserver at all) there is nothing to cancel. */
      if (frame) cancelAnimationFrame(frame);
    };
  }, [ref, maxPx, minPx, pinned, active, field]);
}

/* What the last measurement of a field saw. A field whose text only grew at the
   end since then can only have gained lines, so it is measured without
   collapsing it first. */
interface Fitted { value: string; maxPx: number; minPx: number; width: number }
const fitted = new WeakMap<HTMLTextAreaElement, Fitted>();

/**
 * `fromValue` is true when the call follows a change of the text and false for
 * a re-measure forced by anything else (width, placeholder), which must
 * collapse: only a value change can be proven to have added lines.
 *
 * Greedy wrapping never loses a line when text is appended, so after a plain
 * append the field needs `scrollHeight` read once and a taller height written
 * only when the content outgrew the box. The collapse to 0px below costs a
 * second layout of the whole composer subtree per keystroke; it stays for every
 * edit that can shorten the text (deletion, replacement, a restored draft) and
 * for any change of the field's width, ceiling or floor.
 */
function fit(el: HTMLTextAreaElement, maxPx: number, minPx: number, pinned: boolean, fromValue: boolean): void {
  const prevTop = el.scrollTop;
  const atEnd = caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length);
  const last = fitted.get(el);
  /* The first character replaces the placeholder, whose wrapped rows the old
     height may still hold: that transition is always measured afresh. */
  const appended = fromValue && last !== undefined && last.value !== ""
    && last.maxPx === maxPx && last.minPx === minPx
    && el.value.length >= last.value.length && el.value.startsWith(last.value)
    && el.style.height !== "" && el.clientWidth === last.width;
  if (appended) {
    /* The box keeps 2px of slack over its content, so content taller than the
       box means a line was added; at the ceiling the height is already right. */
    if (el.scrollHeight > el.clientHeight) {
      const wanted = clampHeight(el.scrollHeight, maxPx, minPx) + "px";
      if (el.style.height !== wanted) el.style.height = wanted;
    }
  } else {
    measureCollapsed(el, maxPx, minPx);
  }
  fitted.set(el, { value: el.value, maxPx, minPx, width: el.clientWidth });
  if (shouldPin({ pinned, caretAtEnd: atEnd })) {
    el.scrollTop = el.scrollHeight;
  } else {
    el.scrollTop = prevTop;
  }
}

function measureCollapsed(el: HTMLTextAreaElement, maxPx: number, minPx: number): void {
  /* Collapsing to 0 before measuring lets the field shrink back when text is
     deleted; it also resets scrollTop, so a mid-text edit's position is
     captured first and restored after. */
  /* The box the field sits in keeps its height through the measurement.
     Reading `scrollHeight` lays the page out with the field at 0px, and
     without this everything above the composer was laid out that much
     taller for that one pass: a transcript a few lines long fitted its
     scroller whole, the browser took its scroll offset to zero, and it came
     back off its tail with the "down" row drawn over a seat's 72px of
     transcript (#1734). */
  const holder = el.parentElement;
  const heldMinHeight = holder?.style.minHeight ?? "";
  if (holder) holder.style.minHeight = `${holder.getBoundingClientRect().height}px`;
  el.style.height = "0px";
  el.style.height = clampHeight(el.scrollHeight, maxPx, minPx) + "px";
  if (holder) holder.style.minHeight = heldMinHeight;
}
