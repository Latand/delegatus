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
      every update, unless a hand scrolled the field away or the operator is
      editing in front of those words (`liveTail`). */
  pinned: boolean;
  /** How many characters the live dictation shows at the end of the field. A
      caret in front of them, and of the one space before them, is an operator
      editing the draft, and the field stays where they are working. */
  liveTail?: number;
}

/* A field can still be at its previous bottom when ResizeObserver reports a
   rewrap. Only input before the scroll distinguishes that from reading back.
   The same state gates the edit, resize and dictation frames. */
interface Follow {
  interaction: number;
  composing: boolean;
  gestureTop: number | null;
  top: number | null;
}

const fields = new WeakMap<HTMLTextAreaElement, Follow>();
function followOf(el: HTMLTextAreaElement): Follow {
  let state = fields.get(el);
  if (!state) {
    state = { interaction: 0, composing: false, gestureTop: null, top: null };
    fields.set(el, state);
  }
  return state;
}

export function fieldInteraction(el: HTMLTextAreaElement): number | null {
  const state = followOf(el);
  return state.composing ? null : state.interaction;
}

export function readingBack(el: HTMLTextAreaElement): boolean {
  return fields.get(el)?.top != null;
}

/** A replacement can have fewer lines, so its bottom may have moved. */
export function restoreScroll(el: HTMLTextAreaElement, top: number, byHand: boolean) {
  const state = followOf(el);
  state.gestureTop = byHand ? top : null;
  state.top = byHand ? top : null;
  el.scrollTop = !byHand && caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length) ? SCROLL_END : top;
}

function readScroll(el: HTMLTextAreaElement, state: Follow) {
  if (state.gestureTop === null) return;
  const top = el.scrollTop;
  // The old bottom can now be above the new one. An unchanged offset is
  // still a stationary gesture, even if its first scroll arrives after lift.
  if (top === state.gestureTop) return;
  state.top = top + el.clientHeight >= el.scrollHeight - 1 ? null : top;
  state.gestureTop = state.top;
}

function watchField(el: HTMLTextAreaElement) {
  const state = followOf(el);
  const cancel = () => { state.interaction++; };
  const scroll = () => { cancel(); state.gestureTop ??= el.scrollTop; };
  const finish = () => readScroll(el, state);
  const on: [string, (event: Event) => void][] = [
    ["blur", cancel],
    ["touchstart", cancel],
    ["touchmove", scroll],
    ["touchend", finish],
    ["touchcancel", finish],
    ["pointerdown", e => (e as PointerEvent).pointerType === "mouse" ? scroll() : cancel()],
    ["wheel", scroll],
    ["keydown", e => {
      const { key } = e as KeyboardEvent;
      // End on the last character can arrive before WebKit reveals a new edit.
      if (key === "End" && caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length)) return;
      if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown)$/.test(key)) scroll();
    }],
    ["keyup", finish],
    ["compositionstart", () => { cancel(); state.composing = true; }],
    ["compositionend", () => { cancel(); state.composing = false; }],
    ["input", () => { cancel(); state.gestureTop = null; state.top = null; }],
    // Momentum continues after touchend without another gesture.
    ["scroll", finish],
  ];
  for (const [type, listener] of on) el.addEventListener(type, listener, { passive: true });
  return () => {
    for (const [type, listener] of on) el.removeEventListener(type, listener);
    cancel();
  };
}

type Pin = Pick<AutosizePinnedOptions, "pinned" | "liveTail">;
function belongsAtEnd(el: HTMLTextAreaElement, state: Follow, { pinned, liveTail }: Pin): boolean {
  if (state.composing || state.top !== null || el.selectionStart !== el.selectionEnd) return false;
  const inDraft = liveTail !== undefined && el.ownerDocument.activeElement === el
    && el.selectionEnd < el.value.length - liveTail - 1;
  return shouldPin({ pinned: pinned && !inDraft, caretAtEnd: caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length) });
}

/* WebKit converts very large offsets to a signed 32-bit integer. MAX_SAFE_INTEGER
   becomes -1. Use a representable offset and let the field clamp it. */
const SCROLL_END = 0x7fffffff;

function holdEnd(el: HTMLTextAreaElement, pin: Pin): () => void {
  const view = el.ownerDocument.defaultView!;
  const state = followOf(el);
  const { interaction } = state;
  const text = el.value;
  // WebKit can reset to zero after the first layout. A new edit, selection
  // or gesture takes precedence, including one between these two frames.
  const reveal = (first: boolean) => {
    if (!el.isConnected || interaction !== state.interaction || el.value !== text || !belongsAtEnd(el, state, pin)) return;
    if (first || el.scrollTop === 0) el.scrollTop = SCROLL_END;
    if (first) frame = view.requestAnimationFrame(() => reveal(false));
  };
  let frame = view.requestAnimationFrame(() => reveal(true));
  return () => view.cancelAnimationFrame(frame);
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
  { maxPx, minPx = 0, pinned, active = true, field, liveTail }: AutosizePinnedOptions,
): void {
  // Keep the cap installed between budgets. Removing it even for the layout
  // cleanup fits the whole draft and clamps scrollTop to zero. A pending
  // touch scroll would then mistake that clamp for the operator's movement.
  const native = useRef<{ element: HTMLTextAreaElement; release: () => void } | null>(null);
  useLayoutEffect(() => () => {
    native.current?.release();
    native.current = null;
  }, [ref, field, active]);

  useLayoutEffect(() => {
    const el = ref.current;
    const view = el?.ownerDocument.defaultView;
    if (!active || !el || !view?.CSS?.supports("field-sizing", "content")
      || view.getComputedStyle(el).getPropertyValue("field-sizing") !== "content") {
      native.current?.release();
      native.current = null;
      return;
    }
    const style = el.style;
    if (!native.current) {
      const { height, minHeight, maxHeight } = style;
      native.current = { element: el, release: () => { Object.assign(style, { height, minHeight, maxHeight }); } };
      style.height = "auto";
    }
    style.minHeight = `${minPx}px`;
    style.maxHeight = `${maxPx}px`;
    const top = fields.get(el)?.top;
    if (top != null) el.scrollTop = top;
  }, [ref, field, active, minPx, maxPx]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (active && el?.ownerDocument.defaultView) return watchField(el);
  }, [ref, field, active]);

  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const pin = { pinned, liveTail };
    const state = followOf(el);
    if (!el.value) {
      state.gestureTop = null;
      state.top = null;
    }
    if (native.current?.element === el) {
      // Native edits reveal the caret themselves, and reading layout here would
      // synchronously lay out the whole board before this keystroke paints. The
      // reveal stops at the caret's glyph, short of its line's box and the
      // field's bottom padding: a draft taller than the field then rests
      // mid-line, its top line cut by the field's edge (seen 2026-12-01 at
      // 320 x 568, 7 px). So an edit that leaves the caret at the end is
      // pinned to the end on the next frame, as every other change is; the
      // write lands where that frame lays the page out anyway.
      return belongsAtEnd(el, state, pin) ? holdEnd(el, pin) : undefined;
    }
    return fit(el, maxPx, minPx, pin, true) ? holdEnd(el, pin) : undefined;
  }, [ref, value, maxPx, minPx, pinned, liveTail, active, field]);

  /* An empty field is as tall as its placeholder, and the placeholder changes
     without the value doing so: a seat whose structured host is still being
     resolved swaps «message the agent» for the longer «… reconnecting to its
     session…», which wraps to a second line on a phone. Measured only on value
     changes, the field kept the one line it had and showed the tops of the
     second line's letters over the tools row. A width change rewraps the same
     text, so it re-measures too — on the next frame, because resizing the
     field from its own resize notification is a ResizeObserver loop. A field
     the browser sizes needs no measurement, but its scroll offset survives the
     rewrap while its end moves down, so there it is put back at the end. So is
     a field of either kind that only changed its height: the form around it
     gives it less room when the keyboard opens or pictures are staged, and the
     lines it loses are its last ones. */
  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const pin = { pinned, liveTail };
    const sized = native.current?.element === el;
    const placeholder = sized || typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
      if (!el.value) fit(el, maxPx, minPx, pin, false);
    });
    placeholder?.observe(el, { attributes: true, attributeFilter: ["placeholder"] });
    /* A field the browser sizes takes its first size from the observer's own
       first call, which costs no layout: a live dictation comes through here
       with every word. */
    let size = sized ? null : el.getBoundingClientRect();
    let frame = 0;
    let release: (() => void) | undefined;
    const state = followOf(el);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const next = el.getBoundingClientRect();
      const last = size ?? next;
      size = next;
      const rewrapped = next.width !== last.width;
      if (!rewrapped && (next.height === last.height || frame)) return;
      cancelAnimationFrame(frame);
      release?.();
      release = undefined;
      const { interaction } = state;
      if (sized || !rewrapped) {
        readScroll(el, state);
        if (belongsAtEnd(el, state, pin)) release = holdEnd(el, pin);
      } else frame = requestAnimationFrame(() => {
        frame = 0;
        if (fit(el, maxPx, minPx, pin, false, state.interaction === interaction)) release = holdEnd(el, pin);
      });
    });
    resize?.observe(el);
    return () => {
      placeholder?.disconnect();
      resize?.disconnect();
      /* Only a resize schedules a frame: with none scheduled (or no ResizeObserver at all) there is nothing to cancel. */
      if (frame) cancelAnimationFrame(frame);
      release?.();
    };
  }, [ref, maxPx, minPx, pinned, liveTail, active, field]);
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
 *
 * Answers whether the field was put at its end; otherwise it keeps the place a
 * hand left it in, or the one it had.
 */
function fit(el: HTMLTextAreaElement, maxPx: number, minPx: number, pin: Pin, fromValue: boolean, reveal = true): boolean {
  const follow = followOf(el);
  readScroll(el, follow);
  const prevTop = follow.top ?? el.scrollTop;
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
  const end = reveal && belongsAtEnd(el, follow, pin);
  el.scrollTop = end ? el.scrollHeight : prevTop;
  return end;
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
