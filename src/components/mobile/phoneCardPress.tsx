"use client";

import { CircleCheck, Hourglass, Inbox, Workflow, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type TouchEvent as ReactTouchEvent } from "react";
import { createPortal } from "react-dom";

import { KANBAN_STATUSES } from "@/components/kanban/kanbanModel";
import { Z } from "@/components/layers";
import { useLocale } from "@/lib/i18n";
import type { TaskStatus } from "@/lib/tasks/types";

import { armTouchGuard, beginCardLift, CARD_LIFT_MS, liftStore } from "./phoneCardLift";
import { LONG_PRESS_MS, SWIPE_LOCK_PX } from "./swipeIntent";

/* A held finger on a phone card: its sheet, or its way to another column. */

/** How long a click the browser makes after a long-press is swallowed. */
const SWALLOW_CLICK_MS = 600;
/** Two opens this close together are one press, shorter than any press. */
const DEDUPE_MS = 300;
/** An opened card's body, and anything typed into. */
const BODY = "[data-card-still], input, textarea, select";

/** A press in the card's body, or in a sheet the card opened over the page. */
const elsewhere = (event: ReactMouseEvent<HTMLElement>) => !event.currentTarget.contains(event.target as Node) || (event.target as Element).closest(BODY) !== null;

/** The columns' marks, as the card's sheet draws them. */
export const STATUS_ICON: Record<TaskStatus, LucideIcon> = { inbox: Inbox, assigned: Workflow, blocked: Hourglass, done: CircleCheck };

/** What a hold on a movable card lifts it for: the column it is in, and the
    move a release over another column asks for. */
export interface Lift {
  status: TaskStatus;
  onDrop: (to: TaskStatus) => void;
}

/**
 * A held finger (or a right click, or the keyboard's menu key) opens the
 * card's sheet, and the click the lift would leave behind is swallowed. A
 * finger that moves is the pager or the column scrolling: the press is off.
 *
 * A movable card is different for a finger: held `CARD_LIFT_MS` it lifts, with
 * a dock of the four columns (`phoneCardLift.ts`), and the sheet opens only if
 * the finger lets go where it lifted. A press inside an opened card's body is
 * reading or typing, so it lifts nothing.
 */
export function useCardPress(onLongPress: (() => void) | null, lift: Lift | null) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const held = useRef(false);
  const lifting = useRef(false);
  const disarm = useRef<(() => void) | null>(null);
  const openedAt = useRef(-Infinity);
  const swallowUntil = useRef(0);
  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => () => { cancel(); disarm.current?.(); }, []);
  const open = (byFinger: boolean) => {
    /* One press opens one sheet: the browser's own long-press menu event
       arrives beside the timer, while the finger that opened it is down. No
       second press can come sooner than a press lasts. */
    if (!onLongPress || held.current || performance.now() - openedAt.current < DEDUPE_MS) return;
    openedAt.current = performance.now();
    cancel();
    start.current = null;
    held.current = byFinger;
    swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
    onLongPress();
  };
  const settle = () => {
    disarm.current?.();
    disarm.current = null;
  };
  if (!onLongPress) return {};
  return {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (elsewhere(event)) return;
      cancel();
      settle();
      held.current = false;
      start.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
      const touch = event.pointerType !== "mouse";
      const element = event.currentTarget;
      if (lift && touch) disarm.current = armTouchGuard(element);
      timer.current = setTimeout(() => {
        timer.current = null;
        const from = start.current;
        if (!from) return;
        if (!lift || !touch) { open(true); return; }
        /* Lifted: the finger now belongs to the drag, and the sheet waits for its release. */
        start.current = null;
        lifting.current = true;
        swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
        beginCardLift({
          element, pointerId: from.id, x: from.x, y: from.y, status: lift.status,
          onDrop: lift.onDrop,
          onMenu: () => open(true),
          onEnd: () => {
            lifting.current = false;
            swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
            settle();
          },
        });
      }, lift && touch ? CARD_LIFT_MS : LONG_PRESS_MS);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => {
      const from = start.current;
      if (!from || event.pointerId !== from.id) return;
      if (Math.hypot(event.clientX - from.x, event.clientY - from.y) > SWIPE_LOCK_PX) {
        cancel();
        start.current = null;
        settle();
      }
    },
    onPointerUp: () => {
      cancel();
      start.current = null;
      if (!lifting.current) settle();
      /* However long the finger stayed down after the sheet opened, its lift
         still belongs to the press. */
      if (held.current) swallowUntil.current = performance.now() + SWALLOW_CLICK_MS;
      held.current = false;
    },
    onPointerCancel: () => {
      cancel();
      start.current = null;
      held.current = false;
      if (!lifting.current) settle();
    },
    onClickCapture: (event: ReactMouseEvent<HTMLElement>) => {
      if (performance.now() >= swallowUntil.current || elsewhere(event)) return;
      swallowUntil.current = 0;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
      if (elsewhere(event)) return;
      event.preventDefault();
      /* The browser's menu event arrives under a finger that is dragging a card. */
      if (lifting.current) return;
      open(false);
    },
    onTouchEnd: (event: ReactTouchEvent<HTMLElement>) => {
      if (event.cancelable && performance.now() < swallowUntil.current) event.preventDefault();
    },
  };
}

/** The four columns a lifted card can be let go over. The lift draws and
    highlights its tiles by hand; this only says what they are. */
export function ColumnDock() {
  const { t } = useLocale();
  const lifted = useSyncExternalStore(liftStore.subscribe, liftStore.get, () => null);
  if (!lifted || typeof document === "undefined") return null;
  return createPortal(
    <div
      data-phone-dock=""
      aria-hidden="true"
      className={`fixed inset-x-0 bottom-0 ${Z.dock} border-t border-border bg-canvas px-3 pt-2 pb-[calc(10px+env(safe-area-inset-bottom))] shadow-2`}
    >
      <div className="pb-2 text-center text-label font-semibold text-secondary">{t("mobile2.kanban.dockHint")}</div>
      <div className="grid grid-cols-4 gap-2">
        {KANBAN_STATUSES.map((status) => {
          const Icon = STATUS_ICON[status];
          const here = status === lifted.from;
          return (
            <div
              key={status}
              data-phone-dock-tile={status}
              data-here={here ? "" : undefined}
              className={`flex min-h-20 min-w-0 flex-col items-center justify-center gap-1.5 rounded-[14px] px-1 text-ui font-semibold ${here ? "border-2 border-dashed border-border text-muted" : "bg-card text-primary shadow-1"} data-[over]:bg-accent data-[over]:text-white`}
            >
              <Icon className="h-5 w-5" aria-hidden />
              <span className="max-w-full truncate">{here ? t("mobile2.kanban.dockHere") : t(`kanban.status.${status}`)}</span>
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
