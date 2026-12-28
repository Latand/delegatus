import type { TaskStatus } from "@/lib/tasks/types";

/*
 * The desktop's card drag: the whole card is the handle, and the dragged card
 * follows the pointer at the display rate.
 *
 * The gesture has two phases. From the press until the pointer has moved
 * `DRAG_START_PX` it is a click in waiting: nothing is drawn, so a click without
 * movement does what it always did. Past it, the card is a drag, and the click
 * the release would leave behind is swallowed.
 *
 * Why today's drag was not smooth (measured in a recorded trace, see
 * `evidence/whole-card-drag/`): every `pointermove` wrote the ghost's `left` and
 * `top` (layout), read the source card's `getBoundingClientRect` (a forced
 * layout, right after the write), hid the ghost with `display: none` and called
 * `elementFromPoint` (a second forced layout and a style recalculation), and
 * showed it again. Three layouts per move on a 48-card board, so half the frames
 * were missed. The move path here does none of that:
 *
 *   - the ghost sits at `translate3d` on its own layer, one write per frame;
 *   - moves only record the pointer, and one `requestAnimationFrame` applies it;
 *   - the card's and the columns' rectangles are read once, when the drag
 *     starts (and again after a scroll), never in the move path;
 *   - the column under the pointer is found by comparing with those rectangles,
 *     so no hit test and no `display` toggle are needed. The one move that
 *     changes the layout is the one that changes the column: a strip opening
 *     under the card shifts its neighbours, so a move that comes while it is
 *     opening reads the rectangles again, until the opening is over (a pointer
 *     that stands still is not tested again: the columns moving under it would
 *     flip the target back and forth), and only then;
 *   - the pointer is captured on the held card, so no hover restyles the
 *     cards the ghost passes over (no `pointer-events` or `user-select` is set
 *     on the board);
 *   - nothing is rendered by React: the hint is a node appended by hand, and the
 *     board holds its model while a card is held (`KanbanBoard`'s `dragHold`), so
 *     a poll or the clock that lands mid-drag renders nothing either;
 *   - no class the drag toggles is named inside `:has()` or `:not()`, which
 *     would restyle the board or a column's subtree per column crossed: the
 *     column under the card carries `data-drop`, only a strip opening carries
 *     `drop-open`, and the pause of the live animations
 *     (`data-card-drag`) waits one frame after the ghost.
 */

export const DRAG_START_PX = 8;
/** How long a column opening or closing keeps moving its neighbours: the board's
    grid transition (`--motion-base`, 200 ms) and a frame to spare. */
const SETTLE_MS = 250;

/** What a press on these may never start a drag from: text being edited, and the
    panes that exist to be read and selected. */
const NOT_A_HANDLE = "input, textarea, select, [contenteditable], .reader-slot, .stage-detail, [data-no-drag]";

/** Whether a press at `offsetX` on `target` may start a drag. The press on a
    scrollbar (the open Details text scrolls inside the card) is the scroller's;
    a line drawn past an element's own edge, as the chain's is, is no scrollbar. */
export function isCardHandle(event: { target: EventTarget | null; offsetX?: number }): boolean {
  const target = event.target as HTMLElement | null;
  if (!target?.closest) return true;
  if (target.closest(NOT_A_HANDLE)) return false;
  const x = event.offsetX ?? 0;
  return !(target.scrollHeight > target.clientHeight && target.clientWidth > 0 && x >= target.clientWidth && x < target.offsetWidth);
}

export interface CardDragOptions {
  /** The card pressed. */
  element: HTMLElement;
  /** The board's root: the ghost and the hint live in it, and it carries `data-card-drag` while a card is held. */
  root: HTMLElement;
  status: TaskStatus;
  event: { clientX: number; clientY: number; pointerId: number };
  hint: string;
  /** The card was dropped over another column. */
  onDrop: (to: TaskStatus) => void;
  /** A drag began or ended: column dwell is suspended while it runs. */
  onActive: (active: boolean) => void;
}

interface ColumnRect { status: TaskStatus; element: HTMLElement; left: number; top: number; right: number; bottom: number }

export function startCardGesture(options: CardDragOptions): void {
  const { element, root, status } = options;
  const startX = options.event.clientX;
  const startY = options.event.clientY;
  const pointerId = options.event.pointerId;
  let started = false;
  let ghost: HTMLElement | null = null;
  let hint: HTMLElement | null = null;
  let origin = { left: 0, top: 0 };
  let columns: ColumnRect[] = [];
  let stale = false;
  let pointerX = startX;
  let pointerY = startY;
  let frame: number | null = null;
  let over: ColumnRect | null = null;
  let settleUntil = 0;
  let measuredAt = 0;
  let released = false;
  let armFrame: number | null = null;

  /* A press is a click in waiting, and a hand that moves is not a text selection. */
  const noSelect = (event: Event) => { event.preventDefault(); };
  /* A link or an image would start the browser's own drag-and-drop, which takes the pointer away. */
  const noNativeDrag = (event: Event) => { event.preventDefault(); };
  document.addEventListener("selectstart", noSelect, true);
  element.addEventListener("dragstart", noNativeDrag, true);

  const measure = () => {
    stale = false;
    measuredAt = performance.now();
    columns = [...root.querySelectorAll<HTMLElement>(".column[data-status]")].map((column) => {
      const rect = column.getBoundingClientRect();
      return { status: column.dataset.status as TaskStatus, element: column, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    });
  };
  const invalidate = () => { stale = true; schedule(); };

  const apply = () => {
    frame = null;
    if (!ghost) return;
    /* The rectangles read before a strip finished opening are not the ones it ends with. */
    if (stale || measuredAt < settleUntil) measure();
    ghost.style.transform = `translate3d(${origin.left + pointerX - startX}px, ${origin.top + pointerY - startY}px, 0) rotate(1.5deg)`;
    const column = columns.find((rect) => pointerX >= rect.left && pointerX < rect.right && pointerY >= rect.top && pointerY < rect.bottom) ?? null;
    /* By element: a measure makes new rectangles for the same columns. */
    if (column?.element !== over?.element) {
      const restyled = (over !== null && over.status !== status) || (column !== null && column.status !== status);
      clearDrop(over?.element);
      over = column;
      if (column && column.status !== status) {
        column.element.setAttribute("data-drop", "");
        /* Only a strip opens under the card; the class that opens it restyles the board, so no other column carries it. */
        if (column.element.classList.contains("strip")) column.element.classList.add("drop-open");
      }
      /* A strip that opens or closes moves the columns beside it, so the rectangles read at the start are stale. */
      if (restyled) settleUntil = performance.now() + SETTLE_MS;
    }
  };
  const clearDrop = (column: HTMLElement | undefined) => {
    column?.removeAttribute("data-drop");
    column?.classList.remove("drop-open");
  };
  const schedule = () => { if (frame === null) frame = requestAnimationFrame(apply); };

  const begin = () => {
    started = true;
    try { element.setPointerCapture(pointerId); } catch { /* capture is best-effort */ }
    window.getSelection()?.removeAllRanges();
    const rect = element.getBoundingClientRect();
    origin = { left: rect.left, top: rect.top };
    measure();
    ghost = element.cloneNode(true) as HTMLElement;
    ghost.querySelectorAll(".reader-slot").forEach((slot) => slot.replaceChildren());
    ghost.classList.add("ghost");
    ghost.classList.remove("dragging");
    ghost.style.setProperty("--w", `${element.offsetWidth}px`);
    ghost.style.transform = `translate3d(${origin.left}px, ${origin.top}px, 0) rotate(1.5deg)`;
    ghost.setAttribute("aria-hidden", "true");
    ghost.removeAttribute("data-id");
    hint = document.createElement("div");
    hint.className = "drag-hint";
    hint.textContent = options.hint;
    element.classList.add("dragging");
    root.append(ghost, hint);
    /* The attribute pauses every live animation on the board, a restyle of all of it: one frame after the ghost and the hint, as the phone's lift does, so neither frame is the long one the two make together. */
    armFrame = requestAnimationFrame(() => { armFrame = null; root.setAttribute("data-card-drag", ""); });
    window.addEventListener("scroll", invalidate, true);
    window.addEventListener("resize", invalidate);
    options.onActive(true);
    /* Another press's click is swallowed, the one this release leaves. */
    window.addEventListener("click", swallow, true);
  };

  const move = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    pointerX = event.clientX;
    pointerY = event.clientY;
    if (!started) {
      if (Math.hypot(pointerX - startX, pointerY - startY) < DRAG_START_PX) return;
      begin();
    }
    schedule();
  };
  const swallow = (event: Event) => { event.preventDefault(); event.stopPropagation(); };

  const finish = (cancel: boolean) => {
    document.removeEventListener("pointermove", move, true);
    document.removeEventListener("pointerup", up, true);
    document.removeEventListener("pointercancel", cancelled, true);
    document.removeEventListener("keydown", escape, true);
    document.removeEventListener("selectstart", noSelect, true);
    element.removeEventListener("dragstart", noNativeDrag, true);
    if (frame !== null) cancelAnimationFrame(frame);
    if (armFrame !== null) cancelAnimationFrame(armFrame);
    if (!started) return;
    window.removeEventListener("scroll", invalidate, true);
    window.removeEventListener("resize", invalidate);
    /* The release's click comes right behind it, in the same task; one task later it is the operator's next.
       A drag that ended with the button still down (Escape) leaves that click for the release to come: it is
       swallowed until then, or until the next press, whose own click is the operator's. */
    const endSwallow = () => {
      document.removeEventListener("pointerup", lateEnd, true);
      document.removeEventListener("pointercancel", lateEnd, true);
      document.removeEventListener("pointerdown", lateStop, true);
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    };
    const lateEnd = (event: PointerEvent) => { if (event.pointerId === pointerId) endSwallow(); };
    const lateStop = () => {
      document.removeEventListener("pointerup", lateEnd, true);
      document.removeEventListener("pointercancel", lateEnd, true);
      document.removeEventListener("pointerdown", lateStop, true);
      window.removeEventListener("click", swallow, true);
    };
    if (released) endSwallow();
    else {
      document.addEventListener("pointerup", lateEnd, true);
      document.addEventListener("pointercancel", lateEnd, true);
      document.addEventListener("pointerdown", lateStop, true);
    }
    try { element.releasePointerCapture(pointerId); } catch { /* it may be gone already */ }
    element.classList.remove("dragging");
    root.removeAttribute("data-card-drag");
    ghost?.remove();
    hint?.remove();
    clearDrop(over?.element);
    options.onActive(false);
    if (!cancel && over && over.status !== status) options.onDrop(over.status);
  };
  const up = (event: PointerEvent) => { if (event.pointerId === pointerId) { released = true; finish(false); } };
  const cancelled = (event: PointerEvent) => { if (event.pointerId === pointerId) { released = true; finish(true); } };
  const escape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && started) {
      event.stopPropagation();
      finish(true);
    }
  };
  document.addEventListener("pointermove", move, true);
  document.addEventListener("pointerup", up, true);
  document.addEventListener("pointercancel", cancelled, true);
  document.addEventListener("keydown", escape, true);
}
