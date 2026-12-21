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

/* "The end" as a scroll offset: past any draft, and inside 32 bits. WebKit
   reads `scrollTop` as a 32-bit integer, where Number.MAX_SAFE_INTEGER wraps
   to -1 and means the START of the field, so on an iPhone every key typed at
   the end of a long draft threw it back to its first line (2026-12-13). */
const SCROLL_END = 10_000_000;
/* How long after a hand's input a scroll is still that input's, and how long
   its momentum may pause between two of its own scroll events. */
const HAND_SCROLL_MS = 250;
const NAVIGATION_KEYS = new Set(["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown"]);

/**
 * Whether the field follows its end, and where a hand left it otherwise. It
 * outlives each measurement on purpose: once the text has rewrapped, "the end
 * was in view and moved down" and "the operator scrolled up" are the same
 * three numbers, so the answer has to be known from before. The frame that
 * reveals the end after an edit and the one after a rewrap both read it.
 */
interface Follow {
  /** False from the moment a hand scrolls the field off its end until the
      operator returns there or types at it. */
  end: boolean;
  /** Where the hand left the field; null once an edit made it stale. */
  top: number | null;
  value: string | null;
  pinned: boolean;
  typed: boolean;
  /** A finger moving on the field, or a mouse button held (its scrollbar). */
  holding: boolean;
  handUntil: number;
  /** The field scrolled and no hand did it: a browser may apply its own caret
      scroll, or a reset to 0, after ours. */
  disturbed: boolean;
}
const follows = new WeakMap<HTMLTextAreaElement, Follow>();
function followOf(el: HTMLTextAreaElement): Follow {
  let follow = follows.get(el);
  if (!follow) {
    follow = { end: true, top: null, value: null, pinned: false, typed: false, holding: false, handUntil: 0, disturbed: false };
    follows.set(el, follow);
  }
  return follow;
}

/** Whether a hand scrolled this field off its end and it still stands there. */
export function scrolledByHand(el: HTMLTextAreaElement): boolean {
  return follows.get(el)?.end === false;
}

/** Gives a field that replaced another one that one's place: where a hand had
    left it, or its end while the caret is there. The new field may be shorter
    than the old one, so the old offset alone would leave its last lines out. */
export function restoreScroll(el: HTMLTextAreaElement, top: number, byHand: boolean): void {
  if (byHand) Object.assign(followOf(el), { end: false, top, value: el.value });
  el.scrollTop = !byHand && caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length) ? SCROLL_END : top;
}

const handOn = (follow: Follow) => follow.holding || performance.now() < follow.handUntil;

/** Takes the field's place as the operator's, when their hand put it there. */
function noteHand(el: HTMLTextAreaElement, follow: Follow): void {
  if (!handOn(follow) || el.scrollTop === follow.top) return;
  follow.top = el.scrollTop;
  follow.end = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  follow.handUntil = performance.now() + HAND_SCROLL_MS;
}

/** The operator's own scrolling, told apart from the browser's by the input in
    front of it. Momentum arrives as scroll events alone, so each one keeps the
    hand on for the next. */
function watchHand(el: HTMLTextAreaElement): () => void {
  const follow = followOf(el);
  const view = el.ownerDocument.defaultView!;
  const mark = () => { follow.handUntil = performance.now() + HAND_SCROLL_MS; };
  const release = () => { if (follow.holding) { follow.holding = false; mark(); } };
  const on: [EventTarget, string, (event: Event) => void][] = [
    [el, "wheel", mark],
    [el, "touchmove", () => { follow.holding = true; }],
    [el, "touchend", release],
    [el, "touchcancel", release],
    [el, "pointerdown", (event) => { if ((event as PointerEvent).pointerType === "mouse") follow.holding = true; }],
    [view, "pointerup", release],
    [view, "pointercancel", release],
    [el, "keydown", (event) => { if (NAVIGATION_KEYS.has((event as KeyboardEvent).key)) mark(); }],
    [el, "input", () => { follow.typed = true; }],
    [el, "scroll", () => { if (handOn(follow)) noteHand(el, follow); else follow.disturbed = true; }],
  ];
  for (const [target, type, listener] of on) target.addEventListener(type, listener, { passive: true });
  return () => {
    for (const [target, type, listener] of on) target.removeEventListener(type, listener);
    follow.holding = false;
  };
}

/** What a change of the text says about following: typing at the end, or a text
    put into the field, shows its end again. The words of a dictation already
    under way arrive by themselves, so they leave a hand's scroll alone. */
function noteEdit(el: HTMLTextAreaElement, follow: Follow, pinned: boolean): void {
  if (follow.value !== el.value) {
    const spoken = follow.pinned && !follow.typed;
    if (follow.value !== null && !spoken) Object.assign(follow, { end: true, top: null, holding: false, handUntil: 0 });
    follow.value = el.value;
  }
  follow.typed = false;
  follow.pinned = pinned;
}

/** Whether the field belongs at its end now. */
function belongsAtEnd(el: HTMLTextAreaElement, follow: Follow, { pinned, liveTail }: Pin): boolean {
  if (!follow.end) return false;
  const editing = liveTail !== undefined && el.ownerDocument.activeElement === el
    && Math.max(el.selectionStart, el.selectionEnd) < el.value.length - liveTail - 1;
  return shouldPin({ pinned: pinned && !editing, caretAtEnd: caretAtEnd(el.selectionStart, el.selectionEnd, el.value.length) });
}
type Pin = Pick<AutosizePinnedOptions, "pinned" | "liveTail">;

/**
 * Keeps the end in view over the next two frames. A browser can scroll the
 * field to the caret, or back to 0, after the layout an edit caused, which
 * undoes what was written before it; the second frame puts the end back. A
 * hand on the field, a caret moved elsewhere or a newer edit (whose effect
 * cancels this one) ends it. `write` is false where the caller has already
 * written the end. Nothing here reads layout unless a hand is on the field.
 */
function holdEnd(el: HTMLTextAreaElement, pin: Pin, write: boolean): () => void {
  const view = el.ownerDocument.defaultView!;
  const follow = followOf(el);
  let frame = 0;
  const step = (left: number) => {
    frame = view.requestAnimationFrame(() => {
      frame = 0;
      if (!el.isConnected) return;
      noteHand(el, follow);
      if (!belongsAtEnd(el, follow, pin)) return;
      if (write || follow.disturbed) el.scrollTop = SCROLL_END;
      write = follow.disturbed = false;
      if (left > 1) step(left - 1);
    });
  };
  follow.disturbed = false;
  step(2);
  return () => { if (frame) view.cancelAnimationFrame(frame); };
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
    const el = ref.current;
    if (active && el?.ownerDocument.defaultView) return watchHand(el);
  }, [ref, field, active]);

  useLayoutEffect(() => {
    if (!active) return;
    const el = ref.current;
    if (!el) return;
    const pin = { pinned, liveTail };
    noteEdit(el, followOf(el), pinned);
    if (native.current?.element === el) {
      // Native edits reveal the caret themselves, and reading layout here would
      // synchronously lay out the whole board before this keystroke paints. The
      // reveal stops at the caret's glyph, short of its line's box and the
      // field's bottom padding: a draft taller than the field then rests
      // mid-line, its top line cut by the field's edge (seen 2026-12-01 at
      // 320 x 568, 7 px). So an edit that leaves the caret at the end is
      // pinned to the end on the next frame, as every other change is; the
      // write lands where that frame lays the page out anyway.
      return belongsAtEnd(el, followOf(el), pin) ? holdEnd(el, pin, true) : undefined;
    }
    return fit(el, maxPx, minPx, pin, true) ? holdEnd(el, pin, false) : undefined;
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
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      const next = el.getBoundingClientRect();
      const last = size ?? next;
      size = next;
      const rewrapped = next.width !== last.width;
      if (!rewrapped && (next.height === last.height || frame)) return;
      cancelAnimationFrame(frame);
      release?.();
      release = undefined;
      if (sized || !rewrapped) release = holdEnd(el, pin, true);
      else frame = requestAnimationFrame(() => {
        frame = 0;
        if (fit(el, maxPx, minPx, pin, false)) release = holdEnd(el, pin, false);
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
function fit(el: HTMLTextAreaElement, maxPx: number, minPx: number, pin: Pin, fromValue: boolean): boolean {
  const follow = followOf(el);
  noteHand(el, follow);
  const prevTop = (follow.end ? null : follow.top) ?? el.scrollTop;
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
  const end = belongsAtEnd(el, follow, pin);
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
