import { Component, useCallback, useEffect, useLayoutEffect, useRef, type FocusEvent as ReactFocusEvent, type ReactNode, type RefObject } from "react";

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
 * a change of the order until its rows have glided to their places, and the
 * list stays where it is.
 *
 * A list that is scrolled down when a project gains a question goes back to its
 * top, once: at the end of the glide, or, while the operator is in the list
 * (the pointer, the keyboard's focus, a menu or window of a row), when they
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
  const resting = useRef(false);
  const listOf = useCallback(() => navRef.current?.querySelector<HTMLElement>("[data-whole-rows]") ?? null, [navRef]);

  const rest = useCallback(() => {
    const list = listOf();
    if (list) list.style.scrollSnapType = list.style.overflowAnchor = "none";
  }, [listOf]);
  const settle = useCallback(() => requestAnimationFrame(() => {
    const list = listOf();
    if (!list || resting.current || now.current.busy) return;
    const open = now.current.listedAsks.some((project) => owed.current.has(project));
    const focused = document.activeElement;
    if (open && (navRef.current!.matches(":hover") || (navRef.current!.contains(focused) && focused!.matches(":focus-visible")))) return;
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
    resting.current = true;
    rest();
    const glides = list.getAnimations?.({ subtree: true }) ?? [];
    void Promise.allSettled(glides.map((glide) => glide.finished)).then(() => {
      /* A whole frame without snapping: only then has the browser let go of the row it held. */
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!current) return;
        resting.current = false;
        list.style.scrollSnapType = list.style.overflowAnchor = "";
        settle();
      }));
    });
    return () => { current = false; };
  }, [order, asking, searching, listOf, rest, settle]);
  useEffect(() => { if (!busy) settle(); }, [busy, settle]);

  const handlers = {
    onPointerLeave: settle,
    onBlur: (event: ReactFocusEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) settle(); },
    /* Back at the top by hand, the operator has seen what is there. */
    onScrollCapture: () => { if (owed.current.size && !listOf()?.scrollTop) owed.current.clear(); },
  };
  return { rest, handlers };
}
