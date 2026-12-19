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
 * The one indicator inside an operator message's bubble, and the short menu
 * it opens (variant 1 of the unconfirmed-delivery prototype, chosen
 * 2026-12-19). A desktop gets a menu hung from the indicator; a phone gets a
 * sheet drawn at the document root, with the message's first line pinned so
 * the operator sees which message the actions belong to. Every menu ends
 * with Copy.
 *
 * Both kinds of operator message use it: a feed row the queue or transcript
 * owns (`OperatorMessageRow`) and a message the composer could not confirm
 * that has no such row (`UnconfirmedMessageRows`). The composer's counter
 * opens the oldest one's menu through `requestMessageMenu`.
 */
export function MessageDeliveryMenu({ scope, messageKey, text, icon: Icon, iconClassName = "", state, label, detail, actions, indicatorAttrs }: {
  /** The conversation the menu request is filed under (the composer's card). */
  scope?: string;
  messageKey: string;
  text: string;
  icon: LucideIcon;
  iconClassName?: string;
  state: string;
  label: string;
  detail?: string;
  actions: readonly MessageMenuAction[];
  indicatorAttrs?: Record<`data-${string}`, string | undefined>;
}) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const hint = [label, detail].filter(Boolean).join(" · ");
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const entries: MessageMenuAction[] = [...actions,
    { id: "copy", label: t("common.copy"), icon: Copy, attrs: { "data-message-copy": messageKey }, onSelect: () => { void copyText(text); } }];

  /* Hung from the indicator, over no words of any message where there is
     room (see `menuPlace`). */
  const place = useCallback(() => {
    const panel = menu.current, button = indicator.current;
    if (!panel || !button) return;
    const { left, top } = menuPlace(button, { width: panel.offsetWidth || 220, height: panel.offsetHeight || 120 });
    Object.assign(panel.style, { left: left + "px", top: top + "px", right: "auto", bottom: "auto" });
  }, []);

  useEffect(() => {
    const panel = menu.current;
    const view = panel?.ownerDocument.defaultView;
    if (phone || !open || !panel || !view) return;
    const hide = () => panel.hidePopover?.();
    view.addEventListener("scroll", hide, true);
    view.addEventListener("resize", hide);
    return () => {
      view.removeEventListener("scroll", hide, true);
      view.removeEventListener("resize", hide);
    };
  }, [open, phone]);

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
    <div data-operator-delivery={state} className="absolute bottom-0 right-0 text-primary">
      <button ref={indicator} type="button" popoverTarget={phone ? undefined : menuId} title={hint} aria-label={hint}
        aria-haspopup={phone ? "dialog" : "menu"} aria-expanded={open} {...indicatorAttrs}
        className="flex size-11 items-center justify-center rounded-xl text-secondary hover:text-accent focus-visible:ring-2 focus-visible:ring-accent sm:size-9"
        onClick={() => { if (phone) setOpen(true); else place(); }}>
        <Icon aria-hidden size={15} className={iconClassName} />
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
            if (event.newState === "open") place();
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

/** The words drawn inside `root` near the band [top, bottom], as boxes on the screen. */
function wordBoxes(root: Element, top: number, bottom: number): DOMRect[] {
  const boxes: DOMRect[] = [];
  /* A long transcript has thousands of text nodes; only rows that reach the
     band the menu can stand in are read. */
  for (const row of root.querySelectorAll<HTMLElement>("[data-feed-key]")) {
    const box = row.getBoundingClientRect();
    if (box.bottom < top || box.top > bottom) continue;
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

/**
 * Where a message's desktop menu hangs: from the indicator, inside the feed,
 * over no words of any message, its own included. In order: left of the
 * indicator level with the bubble's bottom, left of it level with the
 * bubble's top, under the bubble, over it; the first place that is clear
 * wins, else beside the indicator kept inside the window.
 */
function menuPlace(button: HTMLElement, size: { width: number; height: number }): { left: number; top: number } {
  const GAP = 6, EDGE = 8;
  const view = button.ownerDocument.defaultView!;
  const at = button.getBoundingClientRect();
  const bubble = (button.closest("[data-user-bubble]") ?? button).getBoundingClientRect();
  const feed = button.closest<HTMLElement>("[data-log-feed-scroller]");
  const frame = feed?.getBoundingClientRect() ?? new DOMRect(0, 0, view.innerWidth, view.innerHeight);
  const scope = feed ?? button.ownerDocument.body;
  const words = wordBoxes(scope, bubble.top - size.height - GAP, bubble.bottom + size.height + GAP);
  const candidates = [
    { left: bubble.left - GAP - size.width, top: bubble.bottom - size.height },
    { left: bubble.left - GAP - size.width, top: bubble.top },
    { left: at.right - size.width, top: bubble.bottom + GAP },
    { left: at.right - size.width, top: bubble.top - GAP - size.height },
  ];
  const clear = ({ left, top }: { left: number; top: number }) =>
    left >= Math.max(0, frame.left) + EDGE && top >= Math.max(0, frame.top) + EDGE
    && left + size.width <= Math.min(view.innerWidth, frame.right) - EDGE && top + size.height <= Math.min(view.innerHeight, frame.bottom) - EDGE
    && !words.some((box) => box.left < left + size.width && box.right > left && box.top < top + size.height && box.bottom > top);
  const chosen = candidates.find(clear);
  if (chosen) return { left: Math.round(chosen.left), top: Math.round(chosen.top) };
  const above = at.bottom > view.innerHeight / 2;
  return {
    left: Math.round(Math.min(Math.max(EDGE, at.right - size.width), view.innerWidth - EDGE - size.width)),
    top: Math.round(Math.min(Math.max(EDGE, above ? at.top - 4 - size.height : at.bottom + 4), view.innerHeight - EDGE - size.height)),
  };
}

function firstLine(text: string): string {
  return text.trim().split("\n", 1)[0] ?? "";
}
