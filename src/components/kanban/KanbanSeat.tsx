"use client";

import { ChevronUp } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";

import { COMPOSER_FIELD_RESIZE_EVENT } from "@/lib/composerFocus";
import { seatGrowth } from "@/lib/composerScroll";
import { observeSeatGrowthInputs } from "./seatGrowthInputs";
import { useSeatLocale } from "@/hooks/useSeatLocale";
import { seatRole } from "@/lib/roleFrames";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { OrchestratorPanel, type LegatusSeatSlots, type SeatSignal } from "@/components/orchestrator/OrchestratorPanel";
import { onSeatTickPanelRequest } from "@/components/orchestrator/openSeatTick";
import type { OrchestratorSeatRead } from "@/components/orchestrator/useOrchestratorSeat";

import { AgentWindowOpener } from "./agentWindowOpener";
import {
  clampSeatHeight, clampSeatTopWidth, clampSeatWidth, publishSeatSignal, SEAT_KEY_STEP, SEAT_SIDE_MAX_WIDTH, SEAT_SIDE_MIN_WIDTH,
  SEAT_TOP_MIN_WIDTH, expandKanbanSeat, useKanbanSeat, SEAT_DEFAULT_SHARE, SEAT_MIN_HEIGHT, seatMaxHeight,
} from "./kanbanSeatStore";

/* The height of the strip that returns the page to the seat (`.seat-return`). */
const SEAT_RETURN_HEIGHT = 32;

/* The most steps one measurement of the seat's growth takes (#1734). */
const SEAT_GROWTH_PASSES = 8;

/* How close to the page's upper or lower edge a dragged grip scrolls the
   page, and the fastest it scrolls per frame. */
const SEAT_DRAG_EDGE = 32;
const SEAT_DRAG_SPEED = 24;

const subscribeWindowHeight = (listener: () => void) => {
  window.addEventListener("resize", listener);
  return () => window.removeEventListener("resize", listener);
};
const windowHeight = () => window.innerHeight;
const serverWindowHeight = () => 900;

/** The board's room for the seat on top: its container less the board's edge on each side (`--kb-edge`). */
function seatRoom(section: HTMLElement | null): number {
  const parent = section?.parentElement;
  if (!parent) return Number.POSITIVE_INFINITY;
  const style = parent.ownerDocument.defaultView?.getComputedStyle(parent);
  return parent.clientWidth - (parseFloat(style?.paddingLeft ?? "") || 0) - (parseFloat(style?.paddingRight ?? "") || 0) - 2 * (parseFloat(style?.getPropertyValue("--kb-edge") ?? "") || 20);
}

/**
 * The project's orchestrator, centred above the kanban columns (#1695 K3,
 * prototype `renderSeat`). Everything it does is `OrchestratorPanel`'s own seat
 * logic — status, create, rotate, the real conversation and its hoisted
 * composer; this component is the prototype's frame around it: a centred panel
 * with a smaller default height, a grip that resizes it and is remembered on
 * this device, and Collapse where the dock had Close.
 *
 * Two placements (#1841): on top, centred above the columns, or at the side,
 * a full-height column left of them with a grip on its right edge. Collapsed,
 * the top frame is a 40 px strip and the side frame a 44 px rail.
 *
 * On top, the right edge is a width grip too (#2179): the seat stays centred,
 * so both edges move and the one under the pointer follows it. The width is
 * the project's, and a double-click puts the default back.
 */
export function KanbanSeat({ project, projectName, projectCwd, files, tasks, boardId, seatRead, legatus }: {
  project: string;
  projectName: string;
  projectCwd?: string;
  files: readonly FileEntry[];
  /** The project's tasks, for the seats' titles and notes. */
  tasks?: readonly BoardTask[];
  /** The board region `Skip to the board` lands on. */
  boardId: string;
  /** The board's read of this project's seat, shared so the page polls it once. */
  seatRead?: OrchestratorSeatRead | null;
  /** The Legatus screen's seat: its title, the lines under its header and its cross-project column. */
  legatus?: LegatusSeatSlots;
}) {
  const { t } = useSeatLocale(project);
  const seat = useKanbanSeat(project);
  /* The board's agent window, where the head's expand button opens the seat's conversation. */
  const openInWindow = useContext(AgentWindowOpener);
  const sectionRef = useRef<HTMLElement>(null);
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  /* Ends the wait for the seat's height after an arrow key on its grip (`onGripKey`). */
  const stopGripKeep = useRef<(() => void) | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [dragTopWidth, setDragTopWidth] = useState<number | null>(null);
  const height = dragHeight ?? seat.height;
  const width = dragWidth ?? seat.width;
  const topWidth = dragTopWidth ?? seat.topWidth;
  const side = seat.placement === "side";
  /* What the width grip on top reports: the drawn width and the board's room. */
  const [topSpan, setTopSpan] = useState<{ now: number; max: number } | null>(null);
  useEffect(() => {
    const section = sectionRef.current;
    if (side || seat.collapsed || !section || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const now = Math.round(section.getBoundingClientRect().width);
      const max = Math.max(SEAT_TOP_MIN_WIDTH, Math.round(seatRoom(section)));
      setTopSpan((previous) => (previous?.now === now && previous.max === max ? previous : { now, max }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(section);
    if (section.parentElement) observer.observe(section.parentElement);
    return () => observer.disconnect();
  }, [side, seat.collapsed]);

  /* The seat on top grows with its composer (#1734). Its transcript yields to
     a growing draft down to its minimum (the stylesheet holds it there), and
     from then on the form is what runs short: it scrolls its own content. That
     overflow is what the seat adds to its height, up to the stop its grip has,
     and a transcript back above its minimum is what it gives back. One step
     is not always the whole of it: a seat dragged to the grip's lower stop is
     too short for the transcript's minimum and the control strip alone, and
     the form cannot report more overflow than its own content, so the step
     repeats until it changes nothing. Changes to the field, transcript or form rows can
     change this budget. The side seat is the full height
     of the page and a folded one draws no conversation. */
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (side || seat.collapsed || !section || typeof MutationObserver === "undefined") return;
    let grown = 0;
    const step = () => {
      const conversation = section.querySelector<HTMLElement>("[data-orchestrator-conversation]");
      const form = conversation?.querySelector<HTMLElement>(":scope > form");
      const transcript = conversation?.querySelector<HTMLElement>("[data-composer-yields]");
      let next = 0;
      if (form && transcript) {
        const limit = parseFloat(getComputedStyle(section).maxHeight);
        next = seatGrowth({
          grown,
          transcriptHeight: transcript.getBoundingClientRect().height,
          overflow: form.scrollHeight - form.clientHeight,
          room: Number.isFinite(limit) ? limit - (section.getBoundingClientRect().height - grown) : 0,
        });
      }
      if (next === grown) return false;
      grown = next;
      if (next > 0) section.style.setProperty("--seat-grow", `${next}px`);
      else section.style.removeProperty("--seat-grow");
      return true;
    };
    /* Each step reads the layout the one before it wrote; the seat at its
       lower stop settles in two, and the bound is there for a layout that
       never does. */
    const measure = () => {
      for (let pass = 0; pass < SEAT_GROWTH_PASSES && step(); pass += 1);
    };
    measure();
    const stopObserving = observeSeatGrowthInputs(section, measure);
    section.addEventListener(COMPOSER_FIELD_RESIZE_EVENT, measure);
    window.addEventListener("resize", measure);
    /* The seat eases its height, so the commit that sets a new height is
       measured against the old one: what the form lacks at the grip's lower
       stop is known once the height has arrived. */
    const arrived = (event: TransitionEvent) => { if (event.target === section && event.propertyName === "height") measure(); };
    section.addEventListener("transitionend", arrived);
    return () => {
      stopObserving();
      section.removeEventListener(COMPOSER_FIELD_RESIZE_EVENT, measure);
      window.removeEventListener("resize", measure);
      section.removeEventListener("transitionend", arrived);
      section.style.removeProperty("--seat-grow");
    };
  }, [side, seat.collapsed, height, topWidth]);

  /* The header toggle's dot reads the seat's state from here. */
  const onSeatSignal = useCallback((signal: SeatSignal) => publishSeatSignal(project, signal), [project]);
  useEffect(() => () => publishSeatSignal(project, null), [project]);

  /* The tick chip lives in the seat's header, which a folded seat does not
     draw: a request for this project's tick panel unfolds the seat, and the
     chip that mounts with the header opens the panel. */
  useEffect(() => onSeatTickPanelRequest((target) => {
    if (target === project) expandKanbanSeat(project);
  }), [project]);

  /* Expanding hands focus to the composer; collapsing takes it out of the
     hidden conversation to the control that expands it again. */
  const wasCollapsed = useRef(seat.collapsed);
  useEffect(() => {
    if (wasCollapsed.current === seat.collapsed) return;
    wasCollapsed.current = seat.collapsed;
    const section = sectionRef.current;
    if (!section) return;
    if (!seat.collapsed) {
      section.querySelector<HTMLElement>("[data-orchestrator-conversation] textarea")?.focus({ preventScroll: true });
    } else if (section.contains(document.activeElement)) {
      section.querySelector<HTMLElement>("[data-seat-collapse]")?.focus({ preventScroll: true });
    }
  }, [seat.collapsed]);

  const onWidthPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const section = sectionRef.current;
    if (event.button !== 0 || !section) return;
    event.preventDefault();
    const grip = event.currentTarget;
    const start = event.clientX;
    const initial = section.getBoundingClientRect().width;
    let latest = initial;
    try { grip.setPointerCapture(event.pointerId); } catch { /* capture is best-effort */ }
    const move = (moveEvent: PointerEvent) => {
      latest = clampSeatWidth(initial + moveEvent.clientX - start);
      setDragWidth(latest);
    };
    const end = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", end);
      grip.removeEventListener("pointercancel", end);
      if (latest !== initial) seat.setWidth(latest);
      setDragWidth(null);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }, [seat]);

  const onWidthKey = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    seat.setWidth(width + (event.key === "ArrowRight" ? SEAT_KEY_STEP : -SEAT_KEY_STEP));
  }, [seat, width]);

  const onTopWidthPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const section = sectionRef.current;
    if (event.button !== 0 || !section) return;
    event.preventDefault();
    const grip = event.currentTarget;
    const start = event.clientX;
    const initial = section.getBoundingClientRect().width;
    const room = seatRoom(section);
    let latest = initial;
    try { grip.setPointerCapture(event.pointerId); } catch { /* capture is best-effort */ }
    /* Centred: the right edge moves by half the change, so twice the pointer's
       travel keeps that edge under the pointer. */
    const move = (moveEvent: PointerEvent) => {
      latest = clampSeatTopWidth(initial + 2 * (moveEvent.clientX - start), room);
      setDragTopWidth(latest);
    };
    const end = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", end);
      grip.removeEventListener("pointercancel", end);
      if (latest !== initial) seat.setTopWidth(latest, room);
      setDragTopWidth(null);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }, [seat]);

  const onTopWidthKey = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const section = sectionRef.current;
    const current = section?.getBoundingClientRect().width ?? topWidth ?? SEAT_TOP_MIN_WIDTH;
    seat.setTopWidth(current + (event.key === "ArrowRight" ? SEAT_KEY_STEP : -SEAT_KEY_STEP), seatRoom(section));
  }, [seat, topWidth]);

  /* The grip's stop is past the window's lower edge, so one drag has to carry
     the page with it: the seat's lower edge follows the pointer, and while the
     pointer is at the page's lower or upper edge the page scrolls and the seat
     keeps growing or shrinking, until it reaches a stop. The seat's top is
     where it was when the drag began, moved only by the scroll this drag's
     edge loop added, so the grip stays under the pointer as the page moves.
     A shorter seat would shorten the page as well, and with the page at its
     end the browser would take scroll back and move the seat's top down:
     read from the screen, each step then shrank the seat by that move too,
     down to its floor. So while the grip is held the page keeps its length,
     padded below by what the seat gave up, and lets it go on release. While
     it is dragged the seat does not ease its height
     (`data-seat-resizing`), and the page does not anchor its scroll to the
     board below, which would move the page by every px the seat grew. */
  const onGripPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const section = sectionRef.current;
    if (event.button !== 0 || !section) return;
    event.preventDefault();
    const grip = event.currentTarget;
    const page = section.parentElement;
    const box = section.getBoundingClientRect();
    const initial = box.height;
    /* Where on the grip it was taken: the seat's lower edge keeps that distance from the pointer. */
    const offset = box.bottom - event.clientY;
    /* What the edge loop has scrolled the page so far, as the page took it. */
    let carried = 0;
    let pointer = event.clientY;
    let latest = initial;
    let frame = 0;
    const anchor = page?.style.overflowAnchor ?? "";
    const padding = page?.style.paddingBottom ?? "";
    const paddingBelow = page ? getComputedStyle(page).paddingBottom : "0px";
    const drawn = section.style.getPropertyValue("--seat-h");
    if (page) page.style.overflowAnchor = "none";
    section.setAttribute("data-seat-resizing", "");
    try { grip.setPointerCapture(event.pointerId); } catch { /* capture is best-effort */ }
    /* The height is written to the seat in the same frame as well: React
       commits it a frame or two later, and a page scrolling 24 px a frame
       would leave the edge that far from the pointer meanwhile. */
    const follow = () => {
      latest = clampSeatHeight(pointer + offset - (box.top - carried), window.innerHeight);
      section.style.setProperty("--seat-h", `${latest}px`);
      if (page) page.style.paddingBottom = latest < initial ? `calc(${paddingBelow} + ${initial - latest}px)` : padding;
      setDragHeight(latest);
    };
    /* Px per frame the page should scroll: down past the lower edge, up past the upper one, more the further past. */
    const edgeSpeed = () => {
      if (!page) return 0;
      const rect = page.getBoundingClientRect();
      const bottom = Math.min(rect.bottom, window.innerHeight);
      const speed = (depth: number) => Math.min(SEAT_DRAG_SPEED, Math.max(1, Math.round(depth / 3)));
      if (pointer > bottom - SEAT_DRAG_EDGE && latest < seatMaxHeight(window.innerHeight)) return speed(pointer - bottom + SEAT_DRAG_EDGE);
      if (pointer < rect.top + SEAT_DRAG_EDGE && latest > SEAT_MIN_HEIGHT && page.scrollTop > 0) return -speed(rect.top + SEAT_DRAG_EDGE - pointer);
      return 0;
    };
    const scroll = () => {
      frame = 0;
      const by = edgeSpeed();
      if (!page || by === 0) return;
      const was = page.scrollTop;
      page.scrollTop += by;
      carried += page.scrollTop - was;
      follow();
      frame = requestAnimationFrame(scroll);
    };
    const move = (moveEvent: PointerEvent) => {
      pointer = moveEvent.clientY;
      follow();
      if (!frame && edgeSpeed() !== 0) frame = requestAnimationFrame(scroll);
    };
    const end = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", end);
      grip.removeEventListener("pointercancel", end);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (page) {
        page.style.overflowAnchor = anchor;
        page.style.paddingBottom = padding;
      }
      section.removeAttribute("data-seat-resizing");
      if (latest !== initial) seat.setHeight(latest);
      /* Nothing stored: the height the seat had comes back, whether or not
         React ever drew the drag. A stored height is the one written above. */
      else if (drawn) section.style.setProperty("--seat-h", drawn);
      else section.style.removeProperty("--seat-h");
      setDragHeight(null);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }, [seat]);

  const onGripKey = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    /* Step from the height the seat is going to. The seat's height eases,
       so a held arrow that read the drawn height mid-transition stepped from
       a passing height and went nowhere, or back. A height kept from a taller
       window steps from this window's stop, where it is drawn and announced. */
    const current = Math.min(height ?? sectionRef.current?.getBoundingClientRect().height ?? 0, seatMaxHeight(window.innerHeight));
    seat.setHeight(current + (event.key === "ArrowDown" ? SEAT_KEY_STEP : -SEAT_KEY_STEP));
    /* A seat taller than the window takes its grip past the window's edge:
       the page follows the focused grip once the seat has its new height,
       after two frames and again when the seat's own height transition ends.
       One such wait at a time: the next key or the grip losing focus ends it,
       since at a stop or under reduced motion that transition never comes. */
    stopGripKeep.current?.();
    const grip = event.currentTarget;
    const section = sectionRef.current;
    const keep = () => { if (document.activeElement === grip) grip.scrollIntoView({ block: "nearest" }); };
    requestAnimationFrame(() => requestAnimationFrame(keep));
    if (!section) return;
    const arrived = (transition: TransitionEvent) => {
      if (transition.target !== section || transition.propertyName !== "height") return;
      stop();
      keep();
    };
    const stop = () => {
      section.removeEventListener("transitionend", arrived);
      grip.removeEventListener("blur", stop);
      if (stopGripKeep.current === stop) stopGripKeep.current = null;
    };
    section.addEventListener("transitionend", arrived);
    grip.addEventListener("blur", stop);
    stopGripKeep.current = stop;
  }, [height, seat]);
  useEffect(() => () => stopGripKeep.current?.(), []);

  /* What the height grip announces: the height it sets now, between its floor
     and the stop the window allows (a height kept from a taller window draws
     at this window's stop, as the stylesheet does). */
  const viewportHeight = useSyncExternalStore(subscribeWindowHeight, windowHeight, serverWindowHeight);
  const heightMax = seatMaxHeight(viewportHeight);
  const heightNow = Math.round(Math.min(heightMax, Math.max(SEAT_MIN_HEIGHT, height ?? viewportHeight * SEAT_DEFAULT_SHARE)));

  /* The way back up (#3029). The seat's feed and the board's columns keep their
     wheel to themselves, so once the page has scrolled down to the tasks the
     only parts of it left under the pointer are heads and gaps. A strip pinned
     to the top of the page belongs to the page scroller, so a wheel, a
     trackpad or a finger over it scrolls the page, and it stays under the
     pointer the whole way up. It shows only while the seat's head is above it. */
  const [returnShown, setReturnShown] = useState(false);
  const returnable = !side && !seat.collapsed;
  useEffect(() => {
    const head = sectionRef.current?.querySelector<HTMLElement>("[data-seat-head]");
    const page = sectionRef.current?.parentElement;
    if (!returnable || !head || !page || typeof IntersectionObserver === "undefined") {
      setReturnShown(false);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      setReturnShown(!entry.isIntersecting && entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0) + SEAT_RETURN_HEIGHT);
    }, { root: page, rootMargin: `-${SEAT_RETURN_HEIGHT}px 0px 0px 0px`, threshold: 0 });
    observer.observe(head);
    return () => observer.disconnect();
  }, [returnable]);

  /* The strip hides once the head is back, so focus moves into the seat: the
     composer, or the fold when the seat shows no composer. */
  const focusSeat = useCallback(() => {
    const section = sectionRef.current;
    (section?.querySelector<HTMLElement>("[data-orchestrator-conversation] textarea")
      ?? section?.querySelector<HTMLElement>("[data-seat-collapse]"))?.focus({ preventScroll: true });
  }, []);

  const returnToSeat = useCallback(() => {
    const page = sectionRef.current?.parentElement;
    if (!page) return;
    const calm = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    page.scrollTo({ top: 0, behavior: calm ? "auto" : "smooth" });
    focusSeat();
  }, [focusSeat]);

  /* A strip that hides while it holds focus (the page was scrolled up by the
     wheel, not by the strip) would drop focus to the body: it goes to the seat. */
  useEffect(() => {
    if (returnShown) return;
    const strip = sectionRef.current?.parentElement?.querySelector<HTMLElement>(":scope > [data-seat-return]");
    if (strip && strip.contains(document.activeElement)) focusSeat();
  }, [returnShown, focusSeat]);

  const sized = !side && !seat.collapsed && topWidth !== null;
  const style = side
    ? (seat.collapsed ? undefined : ({ "--seat-w": `${width}px` } as CSSProperties))
    : seat.collapsed ? undefined : ({
      ...(height !== null ? { "--seat-h": `${height}px`, "--seat-grow-to": "var(--seat-stop-h)" } : {}),
      ...(topWidth !== null ? { "--seat-top-w": `${topWidth}px` } : {}),
    } as CSSProperties);
  return (
    <>
      {returnable ? (
        <div className="seat-return" data-seat-return="" {...(returnShown ? { "data-shown": "" } : {})}>
          <button type="button" onClick={returnToSeat} aria-label={t("orchPanel.seatReturnAria")} title={t("orchPanel.seatReturnHint")}>
            <ChevronUp aria-hidden />
            <span>{t("orchPanel.seatReturn")}</span>
            <span className="hint">{t("orchPanel.seatReturnHint")}</span>
          </button>
        </div>
      ) : null}
      <a
        className="skip-board"
        href={`#${boardId}`}
        onClick={(event) => {
          event.preventDefault();
          document.getElementById(boardId)?.focus();
        }}
      >
        {t("kanban.skipToBoard")}
      </a>
      <section
        ref={sectionRef}
        className={`seat${side ? " side" : ""}${seat.collapsed ? " folded" : ""}${sized ? " sized" : ""}`}
        data-kanban-seat={project}
        data-walk-anchor="seat"
        data-collapsed={seat.collapsed ? "1" : "0"}
        data-placement={seat.placement}
        data-role-host="seat"
        data-role={seatRole(project)}
        {...(legatus ? { "data-legatus-seat": "" } : {})}
        {...(side || seat.collapsed ? {} : { "data-composer-grows": "" })}
        style={style}
      >
        <OrchestratorPanel
          variant="seat"
          collapsed={seat.collapsed}
          placement={seat.placement}
          onTogglePlacement={seat.togglePlacement}
          onSeatSignal={onSeatSignal}
          onClose={seat.toggle}
          {...(openInWindow ? { onOpenWindow: openInWindow } : {})}
          project={project}
          projectName={projectName}
          projectCwd={projectCwd}
          files={files}
          seatTasks={tasks}
          {...(seatRead ? { seatRead } : {})}
          {...(legatus ? { legatus } : {})}
        />
        {seat.collapsed ? null : side ? (
          <div
            className="seat-grip vertical"
            role="separator"
            aria-orientation="vertical"
            aria-label={t("orchPanel.seatResizeWidth")}
            title={t("orchPanel.seatResizeWidth")}
            aria-valuemin={SEAT_SIDE_MIN_WIDTH}
            aria-valuemax={SEAT_SIDE_MAX_WIDTH}
            aria-valuenow={width}
            tabIndex={0}
            data-seat-grip="width"
            onPointerDown={onWidthPointerDown}
            onKeyDown={onWidthKey}
          />
        ) : (
          <>
            <div
              className="seat-grip"
              role="separator"
              aria-orientation="horizontal"
              aria-label={t("kanban.seatResize")}
              title={t("kanban.seatResize")}
              aria-valuemin={SEAT_MIN_HEIGHT}
              aria-valuemax={heightMax}
              aria-valuenow={heightNow}
              tabIndex={0}
              data-seat-grip=""
              onPointerDown={onGripPointerDown}
              onKeyDown={onGripKey}
            />
            <div
              className="seat-grip vertical top-width"
              role="separator"
              aria-orientation="vertical"
              aria-label={t("kanban.seatResizeWidth")}
              title={`${t("kanban.seatResizeWidth")}. ${t("kanban.seatResizeWidthHint")}`}
              aria-valuemin={SEAT_TOP_MIN_WIDTH}
              {...(topSpan ? { "aria-valuemax": topSpan.max, "aria-valuenow": topSpan.now } : {})}
              tabIndex={0}
              data-seat-grip="top-width"
              onPointerDown={onTopWidthPointerDown}
              onKeyDown={onTopWidthKey}
              onDoubleClick={() => seat.setTopWidth(null)}
            />
          </>
        )}
      </section>
    </>
  );
}
