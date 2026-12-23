"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import { Loader2 } from "lucide-react";

import { copyText } from "@/components/feed/CopyButton";
import { Copy } from "@/components/icons";
import { MobileSheet, MobileSheetRow } from "@/components/mobile/MobileSheet";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";

import { chooseMenuMode, MENU_EDGE, MENU_GAP, menuPosition, menuRoom, type Box, type MessageMenuMode } from "./messageMenuPlacement";
import { settleMessageMenuRequest, useMessageMenuRequest } from "./unconfirmedDeliveries";

const ROW_ACTION = "flex w-full items-center gap-2.5 rounded-lg px-3 min-h-11 sm:min-h-9 text-left text-sm hover:bg-sunken focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

/** One entry of a message's menu. Copy is always added last by the menu. */
export interface MessageMenuAction {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Ends something (Discard): drawn in the destructive red. */
  danger?: boolean;
  disabled?: boolean;
  /** Running: a spinner in place of the glyph, and the entry is held. */
  busy?: boolean;
  /** Why a held entry is held, under its label. */
  note?: string;
  attrs?: Record<`data-${string}`, string>;
  onSelect: () => void;
}

/**
 * The status line at the foot of an operator message's bubble, the time and the
 * state in words, and the short menu it opens (variant 1 of the
 * unconfirmed-delivery prototype, chosen 2026-12-19). The line is the
 * indicator: no glyph stands for a state. A desktop gets a menu at the indicator that covers no words of
 * any message (`messageMenuPlacement.ts`); a phone gets a
 * sheet drawn at the document root, with the message's first line pinned so
 * the operator sees which message the actions belong to. Every menu ends
 * with Copy.
 *
 * Both kinds of operator message use it: a feed row the queue or transcript
 * owns (`OperatorMessageRow`) and a message the composer could not confirm
 * that has no such row (`UnconfirmedMessageRows`). The composer's counter
 * opens the oldest one's menu through `requestMessageMenu`.
 */
export function MessageDeliveryMenu({ scope, messageKey, text, at = null, tone, state, label, words = label, detail, actions, indicatorAttrs }: {
  /** The conversation the menu request is filed under (the composer's card). */
  scope?: string;
  messageKey: string;
  text: string;
  /** When the message was sent, in ms. */
  at?: number | null;
  tone?: "warning" | "danger";
  state: string;
  label: string;
  /** What the line says, when the detail reads better than the label. */
  words?: string;
  detail?: string;
  actions: readonly MessageMenuAction[];
  indicatorAttrs?: Record<`data-${string}`, string | undefined>;
}) {
  const { t, locale } = useLocale();
  const phone = useIsMobile();
  const hint = [label, detail].filter(Boolean).join(" · ");
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const entries: MessageMenuAction[] = [...actions,
    { id: "copy", label: t("common.copy"), icon: Copy, attrs: { "data-message-copy": messageKey }, onSelect: () => { void copyText(text); } }];

  /* At the indicator, over no words of any message (see
     `messageMenuPlacement.ts`). The chosen side holds while the menu is open;
     a scroll carries the menu with the indicator. */
  const mode = useRef<MessageMenuMode | null>(null);
  const room = useRef<HTMLElement | null>(null);
  const unfollow = useRef<(() => void) | null>(null);
  const release = useCallback(() => {
    mode.current = null;
    if (room.current) room.current.style.height = "";
    unfollow.current?.();
    unfollow.current = null;
  }, []);
  const place = useCallback(() => {
    const panel = menu.current, button = indicator.current;
    const view = panel?.ownerDocument.defaultView;
    if (!panel || !button || !view) return;
    room.current = menuRoomOf(button);
    mode.current = placeMenu(panel, button, room.current, mode.current);
    if (unfollow.current) return;
    /* Attached as the menu is placed, so the scroll the room itself causes
       (the feed following its tail) already carries the menu. */
    const hide = () => panel.hidePopover?.();
    const follow = () => {
      if (!mode.current) return;
      if (!indicatorShown(button)) { hide(); return; }
      mode.current = placeMenu(panel, button, room.current, mode.current);
    };
    view.addEventListener("scroll", follow, true);
    view.addEventListener("resize", hide);
    unfollow.current = () => {
      view.removeEventListener("scroll", follow, true);
      view.removeEventListener("resize", hide);
    };
  }, []);
  useEffect(() => release, [release]);

  /* The composer's counter asks for this message: it comes into view and its
     menu opens. The request is answered once; a later press makes a new one. */
  const request = useMessageMenuRequest(scope ?? null, messageKey);
  useEffect(() => {
    if (request === null || !scope) return;
    settleMessageMenuRequest(scope, request);
    indicator.current?.scrollIntoView?.({ block: "center" });
    if (phone) {
      /* eslint-disable-next-line react-hooks/set-state-in-effect -- answers one press of the composer's counter */
      setOpen(true);
      return;
    }
    if (menu.current?.matches(":popover-open")) return;
    mode.current = null;
    place();
    try { menu.current?.showPopover?.(); } catch { /* already open */ }
  }, [request, scope, phone, place]);

  const select = (entry: MessageMenuAction) => {
    if (entry.disabled || entry.busy) return;
    if (phone) close();
    else menu.current?.hidePopover?.();
    entry.onSelect();
  };

  const glyph = (entry: MessageMenuAction) => entry.busy
    ? <Loader2 size={15} className="animate-spin" aria-hidden />
    : <entry.icon size={15} aria-hidden className={entry.danger ? "text-danger" : undefined} />;
  const entryLabel = (entry: MessageMenuAction) => entry.note ? (
    <span className="flex min-w-0 flex-col">
      <span>{entry.label}</span>
      <span className="whitespace-normal text-caption font-normal text-muted">{entry.note}</span>
    </span>
  ) : entry.label;

  return (
    <div data-operator-delivery={state} className="-mb-[9px] -mr-3 flex justify-end whitespace-normal text-primary sm:-mb-2.5 sm:-mr-4">
      <button ref={indicator} type="button" popoverTarget={phone ? undefined : menuId} title={hint} aria-label={hint}
        aria-haspopup={phone ? "dialog" : "menu"} aria-expanded={open} {...indicatorAttrs}
        className="flex min-h-11 min-w-11 items-center justify-end rounded-surface px-3 text-right text-caption text-secondary hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:min-h-7 sm:px-4"
        onClick={() => {
          if (phone) setOpen(true);
          else if (!menu.current?.matches(":popover-open")) { mode.current = null; place(); }
        }}>
        <span aria-hidden data-delivery-line>
          {at ? <><time dateTime={new Date(at).toISOString()} className="tabular-nums">{sentAt(at, locale)}</time> · </> : null}
          <span className={tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : ""}>{words}</span>
        </span>
      </button>
      <span role="status" className="sr-only"><strong data-outbox-status>{label}</strong>
        {detail && <span data-delivery-evidence> · {detail}</span>}</span>
      {phone ? (open ? createPortal(
        /* Fixed to the screen and drawn at the document's root, so no feed
           ancestor's containment or transform can hold it. */
        <MobileSheet name="row" title={label} onClose={close}
          pinned={<div className="px-4 pb-1.5">
            <p data-message-excerpt className="truncate text-label text-muted">{firstLine(text)}</p>
            {detail ? <p data-menu-detail className="text-caption text-muted">{detail}</p> : null}
          </div>}>
          <div role="menu" aria-label={t("composer.unconfirmed.actions")} data-message-menu="" data-message-menu-for={messageKey}>
            {entries.map((entry) => (
              <MobileSheetRow key={entry.id} role="menuitem" danger={entry.danger} disabled={entry.disabled || entry.busy}
                icon={glyph(entry)} label={entryLabel(entry)} attrs={entry.attrs} onSelect={() => select(entry)} />
            ))}
          </div>
        </MobileSheet>,
        document.body,
      ) : null) : (
        <div id={menuId} ref={menu} popover="auto" role="menu" aria-label={t("composer.unconfirmed.actions")}
          data-message-menu="" data-message-menu-for={messageKey}
          onToggle={event => {
            setOpen(event.newState === "open");
            if (event.newState !== "open") release();
            else if (!mode.current) place();
          }}
          className="fixed inset-auto m-0 w-max max-w-[min(20rem,calc(100vw-16px))] whitespace-normal rounded-xl border border-border bg-card p-1 shadow-lg">
          <p className="px-3 pb-1 pt-1.5 text-caption text-muted">{label}{detail ? <> · <span data-menu-detail>{detail}</span></> : null}</p>
          {entries.map((entry) => (
            <button key={entry.id} type="button" role="menuitem" {...entry.attrs} disabled={entry.disabled || entry.busy}
              title={entry.note} className={`${ROW_ACTION} ${entry.danger ? "font-semibold text-danger" : "text-primary"}`}
              onClick={() => select(entry)}>
              {glyph(entry)}{entryLabel(entry)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Every word, bubble and control of the messages near the band [top, bottom], as boxes on the screen. */
function obstacleBoxes(root: Element, top: number, bottom: number): DOMRect[] {
  const boxes: DOMRect[] = [];
  /* A long transcript has thousands of text nodes; only rows that reach the
     band the menu can stand in are read. A message drawn outside the feed is
     its own row. */
  const rows = [...root.querySelectorAll<HTMLElement>("[data-feed-key], [data-user-bubble]")]
    .filter((row) => !row.parentElement?.closest("[data-feed-key]"));
  for (const row of rows) {
    const box = row.getBoundingClientRect();
    if (box.bottom < top || box.top > bottom) continue;
    for (const part of row.querySelectorAll("[data-user-bubble], button, img")) {
      if (part.closest("[popover]")) continue;
      const rect = part.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) boxes.push(rect);
    }
    if (row.matches("[data-user-bubble]")) boxes.push(box);
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!(node.textContent ?? "").trim() || node.parentElement?.closest(".sr-only, [popover]")) continue;
      const range = row.ownerDocument.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0) boxes.push(rect);
    }
  }
  return boxes;
}

/** The menu's own size, read while it is still closed if need be. */
function menuSize(panel: HTMLElement): { width: number; height: number } {
  if (panel.matches(":popover-open")) return { width: panel.offsetWidth, height: panel.offsetHeight };
  const { display, visibility } = panel.style;
  Object.assign(panel.style, { display: "block", visibility: "hidden" });
  const size = { width: panel.offsetWidth, height: panel.offsetHeight };
  Object.assign(panel.style, { display, visibility });
  return size;
}

/** The feed's visible box inside the window: where the menu may stand. */
function menuFrame(button: HTMLElement): { frame: Box; feed: HTMLElement | null } {
  const view = button.ownerDocument.defaultView!;
  const feed = button.closest<HTMLElement>("[data-log-feed-scroller]");
  const box = feed?.getBoundingClientRect();
  return {
    feed,
    frame: { left: Math.max(0, box?.left ?? 0), top: Math.max(0, box?.top ?? 0),
      right: Math.min(view.innerWidth, box?.right ?? view.innerWidth), bottom: Math.min(view.innerHeight, box?.bottom ?? view.innerHeight) },
  };
}

function indicatorShown(button: HTMLElement): boolean {
  const at = button.getBoundingClientRect();
  const { frame } = menuFrame(button);
  return at.bottom > frame.top && at.top < frame.bottom && at.right > frame.left && at.left < frame.right;
}

/** The room under the bubble the `room` side stands in (see `UserMessageRow`). */
function menuRoomOf(button: HTMLElement): HTMLElement | null {
  return button.closest("[data-user-bubble]")?.closest("[data-message-row-root]")?.querySelector<HTMLElement>(":scope > [data-message-menu-room]") ?? null;
}

/**
 * Stands the menu at the indicator and returns the side it took: `held` keeps
 * the side chosen when the menu opened (a scroll only carries it along).
 */
function placeMenu(panel: HTMLElement, button: HTMLElement, room: HTMLElement | null, held: MessageMenuMode | null): MessageMenuMode {
  const size = menuSize(panel);
  const bubbleOf = () => (button.closest("[data-user-bubble]") ?? button).getBoundingClientRect();
  let chosen = held;
  if (!chosen) {
    if (room) room.style.height = "";
    const bubble = bubbleOf();
    const { frame, feed } = menuFrame(button);
    chosen = chooseMenuMode({
      indicator: button.getBoundingClientRect(), bubble, size, frame,
      obstacles: obstacleBoxes(feed ?? button.ownerDocument.body, bubble.top - size.height - 2 * MENU_GAP,
        bubble.bottom + size.height + 2 * MENU_GAP),
    });
    if (chosen === "room") {
      if (room) room.style.height = `${menuRoom(size)}px`;
      /* The room may end under the feed's edge: bring it into view. */
      const bottom = bubbleOf().bottom + MENU_GAP + size.height;
      const limit = menuFrame(button).frame.bottom - MENU_EDGE;
      if (feed && bottom > limit) feed.scrollTop += Math.ceil(bottom - limit);
    }
  }
  const view = button.ownerDocument.defaultView!;
  const at = menuPosition(chosen, button.getBoundingClientRect(), bubbleOf(), size);
  Object.assign(panel.style, {
    left: Math.round(Math.min(Math.max(MENU_EDGE, at.left), view.innerWidth - MENU_EDGE - size.width)) + "px",
    top: Math.round(Math.min(Math.max(MENU_EDGE, at.top), view.innerHeight - MENU_EDGE - size.height)) + "px",
    right: "auto", bottom: "auto",
  });
  return chosen;
}

/** The time a message was sent; with the day once that day is over. */
function sentAt(at: number, locale: string): string {
  const today = new Date(at).toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", { hour: "2-digit", minute: "2-digit",
    ...(today ? {} : { day: "numeric", month: "short" }) }).format(new Date(at));
}

function firstLine(text: string): string {
  return text.trim().split("\n", 1)[0] ?? "";
}
