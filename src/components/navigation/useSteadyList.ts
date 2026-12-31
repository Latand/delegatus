import { Component, useCallback, useEffect, useLayoutEffect, useRef, type FocusEvent as ReactFocusEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject, type TouchEvent as ReactTouchEvent } from "react";

/**
 * Calls `rest` before React moves a row. A layout effect is too late: the rows'
 * own effects have measured the list by then, and with that the browser has
 * already followed one of them.
 */
export class BeforeMove extends Component<{ order: string; rest: () => void; children: ReactNode }> {
  getSnapshotBeforeUpdate(before: { order: string }) {
    if (before.order !== this.props.order) this.props.rest();
    return null;
  }
  componentDidUpdate() {}
  render() { return this.props.children; }
}

/**
 * Where the sidebar's list stands while its projects change places.
 *
 * A browser follows the row that stood first: scroll snapping, and in a
 * scrolled list scroll anchoring too, move the list along with it, away from
 * the project that has just come to the top with a question. So both rest from
 * a change of the order until the list is scrolled next, and it stays where it
 * is: rows of unequal height leave it between two rows, and snapping given back
 * any earlier would move it to one of them.
 *
 * A list that is scrolled down when a project gains a question goes back to its
 * top, once: at the end of the glide, or, while the operator is in the list
 * (the pointer, a finger, the keyboard's focus, a menu or window of a row), when they
 * leave it and the question is still open. `handlers` belong on `nav`, and
 * `rest` on a `BeforeMove` around the rows.
 */
export function useSteadyList(navRef: RefObject<HTMLElement | null>, { order, asks, listedAsks, busy, searching }: {
  /** Everything whose change moves a row. */
  order: string;
  /** Every project with an open question, whether it is listed or not. */
  asks: ReadonlyMap<string, number>;
  /** Those of them on the list. */
  listedAsks: readonly string[];
  /** A row's menu or its rename is open. */
  busy: boolean;
  /** The search's results stand in the list's place. */
  searching: boolean;
}) {
  const now = useRef({ asks, listedAsks, busy });
  const known = useRef<ReadonlySet<string> | null>(null);
  /** The new questions the operator has not been brought to. */
  const owed = useRef(new Set<string>());
  /** The rows are on their way to their places. */
  const gliding = useRef(false);
  /** Where the list stood when snapping and anchoring went to rest. */
  const stood = useRef(0);
  /** A finger is on the list, or the list still runs on from its flick. */
  const held = useRef(false);
  const lifted = useRef<number | undefined>(undefined);
  /** The pointer that came last was a finger: what it leaves hovered is under no pointer. */
  const byTouch = useRef(false);
  const listOf = useCallback(() => navRef.current?.querySelector<HTMLElement>("[data-whole-rows]") ?? null, [navRef]);

  const rest = useCallback(() => {
    const list = listOf();
    if (!list) return;
    list.style.scrollSnapType = list.style.overflowAnchor = "none";
    stood.current = list.scrollTop;
  }, [listOf]);
  const wake = useCallback(() => {
    const list = listOf();
    if (list && !gliding.current && list.scrollTop !== stood.current) list.style.scrollSnapType = list.style.overflowAnchor = "";
  }, [listOf]);
  const settle = useCallback(() => requestAnimationFrame(() => {
    const list = listOf();
    if (!list || gliding.current || now.current.busy) return;
    const open = now.current.listedAsks.some((project) => owed.current.has(project));
    const focused = document.activeElement;
    if (open && (held.current || (!byTouch.current && navRef.current!.matches(":hover")) || (navRef.current!.contains(focused) && focused!.matches(":focus-visible")))) return;
    owed.current.clear();
    if (open) list.scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }), [listOf, navRef]);

  useLayoutEffect(() => { now.current = { asks, listedAsks, busy }; });
  const asking = [...asks.keys()].sort().join("\n");
  useLayoutEffect(() => {
    const before = known.current;
    known.current = new Set(now.current.asks.keys());
    const list = listOf();
    if (searching || !list) {
      owed.current.clear();
      return;
    }
    if (before && list.scrollTop > 0) for (const project of now.current.listedAsks) if (!before.has(project)) owed.current.add(project);
    let current = true;
    gliding.current = true;
    rest();
    /* A render during the glide starts the rows' animations anew, so the glide ends when none is left. */
    const end = () => {
      if (!current) return;
      const glides = (list.getAnimations?.({ subtree: true }) ?? []).filter(({ playState }) => playState === "running");
      if (glides.length) return void Promise.allSettled(glides.map((glide) => glide.finished)).then(end);
      /* A whole frame without snapping: only then has the browser let go of the row it held. */
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!current) return;
        gliding.current = false;
        wake();
        settle();
      }));
    };
    end();
    return () => { current = false; };
  }, [order, asking, searching, listOf, rest, wake, settle]);
  useEffect(() => { if (!busy) settle(); }, [busy, settle]);

  const handlers = {
    onPointerEnter: (event: ReactPointerEvent) => { byTouch.current = event.pointerType === "touch"; },
    onPointerLeave: settle,
    /* A drag that scrolls ends the pointer's own events while the finger is still down. Its lift is told only to the
       element it came down on, which a render may have taken off the page. */
    onTouchStart: ({ target }: ReactTouchEvent) => {
      held.current = true;
      window.clearTimeout(lifted.current);
      /* The end of a flick goes to a whole row, and would take a list that has gone to its top meanwhile back there. */
      const still = (before?: number) => {
        const top = listOf()?.scrollTop;
        if (top !== before) return void (lifted.current = window.setTimeout(still, 150, top));
        held.current = false;
        settle();
      };
      const lift = (event: Event) => {
        const { targetTouches, touches } = event as TouchEvent;
        if (targetTouches.length) return;
        for (const kind of ["touchend", "touchcancel"]) target.removeEventListener(kind, lift);
        if (![...touches].some((touch) => navRef.current?.contains(touch.target as Node))) still();
      };
      for (const kind of ["touchend", "touchcancel"]) target.addEventListener(kind, lift);
    },
    onBlur: (event: ReactFocusEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) settle(); },
    /* Back at the top by hand, the operator has seen what is there. */
    onScrollCapture: () => {
      wake();
      if (owed.current.size && !listOf()?.scrollTop) owed.current.clear();
    },
  };
  return { rest, handlers };
}
