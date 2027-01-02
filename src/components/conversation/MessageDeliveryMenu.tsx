"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import { Info, Loader2 } from "lucide-react";

import { copyText } from "@/components/feed/CopyButton";
import { Copy } from "@/components/icons";
import { MobileSheet, MobileSheetRow } from "@/components/mobile/MobileSheet";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";

import { menuPosition, menuSide, type Box, type MessageMenuSide } from "./messageMenuPlacement";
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

/** The amber dot of a message nobody confirmed: the sign the composer's counter counts by. Red once an action on it did not take. */
export function UnconfirmedDot({ failed = false }: { failed?: boolean }) {
  return <i aria-hidden data-delivery-dot={failed ? "failed" : "unconfirmed"} className="tl-own-dot" />;
}

/**
 * The status line of an operator message that is still on its way: the time and
 * the state in words, where a delivered message has its time alone, and the
 * short menu it opens. No glyph stands for a state; a message nobody confirmed
 * also has the amber dot the composer's counter counts by. A desktop gets a
 * menu that lies over the feed at the line (`messageMenuPlacement.ts`); a phone
 * gets a sheet drawn at the document root, with the message's first line pinned
 * so the operator sees which message the actions belong to. Every menu ends
 * with Copy.
 *
 * `label` and `detail` are for a person, in their language. A sentence the
 * runtime wrote for itself goes in `technical`: it stands behind an explicit
 * press and nowhere else.
 *
 * Both kinds of operator message use it: a feed row the queue or transcript
 * owns (`OperatorMessageRow`) and a message the composer could not confirm
 * that has no such row (`UnconfirmedMessageRows`). The composer's counter
 * opens the oldest one's menu through `requestMessageMenu`.
 */
export function MessageDeliveryMenu({ scope, messageKey, text, at = null, dot, tone, state, label, words = label, detail, technical, actions, inlineRetry, indicatorAttrs }: {
  /** The conversation the menu request is filed under (the composer's card). */
  scope?: string;
  messageKey: string;
  text: string;
  /** When the message was sent. */
  at?: number | null;
  /** The dot before the words: a message nobody confirmed. */
  dot?: ReactNode;
  tone?: "warning" | "danger";
  state: string;
  label: string;
  /** What the line says, when the detail reads better than the label. */
  words?: string;
  detail?: string;
  /** The runtime's own sentence, shown only when asked for. */
  technical?: string;
  actions: readonly MessageMenuAction[];
  inlineRetry?: boolean;
  indicatorAttrs?: Record<`data-${string}`, string | undefined>;
}) {
  const { t, locale } = useLocale();
  const phone = useIsMobile();
  const hint = [label, detail].filter(Boolean).join(" · ");
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [explained, setExplained] = useState(false);
  const close = useCallback(() => { setOpen(false); setExplained(false); }, []);
  const retry = inlineRetry && actions.find(action => action.id === "retry");
  const entries: MessageMenuAction[] = [...actions,
    { id: "copy", label: t("common.copy"), icon: Copy, attrs: { "data-message-copy": messageKey }, onSelect: () => { void copyText(text); } }];

  /* The side holds while the menu is open; a scroll carries the menu with its sign. */
  const side = useRef<MessageMenuSide | null>(null);
  const unfollow = useRef<(() => void) | null>(null);
  const release = useCallback(() => {
    side.current = null;
    unfollow.current?.();
    unfollow.current = null;
  }, []);
  const place = useCallback(() => {
    const panel = menu.current, button = indicator.current;
    const view = panel?.ownerDocument.defaultView;
    if (!panel || !button || !view) return;
    side.current = placeMenu(panel, button, side.current);
    if (unfollow.current) return;
    const hide = () => panel.hidePopover?.();
    const follow = () => {
      if (!side.current) return;
      if (!indicatorShown(button)) { hide(); return; }
      side.current = placeMenu(panel, button, side.current);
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
    side.current = null;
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
    <span data-operator-delivery={state} className="tl-own-status text-primary">
      <button ref={indicator} type="button" data-line-target="" popoverTarget={phone ? undefined : menuId} title={hint} aria-label={hint}
        aria-haspopup={phone ? "dialog" : "menu"} aria-expanded={open} {...indicatorAttrs}
        onClick={() => {
          if (phone) setOpen(true);
          else if (!menu.current?.matches(":popover-open")) { side.current = null; place(); }
        }}>
        {dot}
        <span aria-hidden data-delivery-line>
          {at ? <><time dateTime={new Date(at).toISOString()}>{sentAt(at, locale)}</time> · </> : null}
          <span className={tone === "danger" ? "text-danger" : tone === "warning" ? "text-warning" : ""}>{words}</span>
        </span>
      </button>
      {retry && <span className="ml-3 inline-flex items-center">
        <button type="button" data-send-again={messageKey} disabled={retry.disabled || retry.busy}
          className="min-h-11 whitespace-nowrap text-label font-medium text-accent underline underline-offset-2 disabled:opacity-50 sm:min-h-7"
          onClick={retry.onSelect}>{retry.label}</button>
      </span>}
      <span role="status" className="sr-only"><strong data-outbox-status>{label}</strong>
        {detail && <span data-delivery-evidence> · {detail}</span>}</span>
      {phone ? (open ? createPortal(
        /* Fixed to the screen and drawn at the document's root, so no feed
           ancestor's containment or transform can hold it. */
        <MobileSheet name="row" title={label} titleWraps onClose={close}
          pinned={<div className="px-4 pb-1.5">
            <p data-message-excerpt className="line-clamp-2 text-label text-secondary">{firstLine(text)}</p>
            {detail ? <p data-menu-detail className="text-caption text-muted">{detail}</p> : null}
          </div>}>
          <div role="menu" aria-label={t("composer.unconfirmed.actions")} data-message-menu="" data-message-menu-for={messageKey}>
            {entries.map((entry) => (
              <MobileSheetRow key={entry.id} role="menuitem" danger={entry.danger} disabled={entry.disabled || entry.busy}
                icon={glyph(entry)} label={entryLabel(entry)} attrs={entry.attrs} onSelect={() => select(entry)} />
            ))}
            {technical ? <MobileSheetRow role="menuitem" icon={<Info size={15} aria-hidden />} label={t("outbox.details")}
              attrs={{ "data-menu-details": messageKey }} onSelect={() => setExplained(!explained)} /> : null}
          </div>
          {technical && explained ? <p data-menu-technical className="px-4 pb-3 text-caption text-muted [overflow-wrap:anywhere]">{technical}</p> : null}
        </MobileSheet>,
        document.body,
      ) : null) : (
        <div id={menuId} ref={menu} popover="auto" role="menu" aria-label={t("composer.unconfirmed.actions")}
          data-message-menu="" data-message-menu-for={messageKey}
          onToggle={event => {
            setOpen(event.newState === "open");
            if (event.newState !== "open") { release(); setExplained(false); }
            else if (!side.current) place();
          }}
          className="fixed inset-auto m-0 w-max max-w-[min(20rem,calc(100vw-16px))] whitespace-normal rounded-xl border border-border bg-card p-1 shadow-lg">
          <p className="px-3 pb-1 pt-1.5 text-caption text-muted">{label}</p>
          {detail ? <p data-menu-detail className="px-3 pb-1 text-caption text-muted">{detail}</p> : null}
          {entries.map((entry) => (
            <button key={entry.id} type="button" role="menuitem" {...entry.attrs} disabled={entry.disabled || entry.busy}
              title={entry.note} className={`${ROW_ACTION} ${entry.danger ? "font-semibold text-danger" : "text-primary"}`}
              onClick={() => select(entry)}>
              {glyph(entry)}{entryLabel(entry)}
            </button>
          ))}
          {technical ? (
            <button type="button" role="menuitem" data-menu-details={messageKey} aria-expanded={explained} className={`${ROW_ACTION} text-secondary`}
              onClick={() => setExplained(!explained)}>
              <Info size={15} aria-hidden />{t("outbox.details")}
            </button>
          ) : null}
          {technical && explained ? <p data-menu-technical className="px-3 pb-1.5 text-caption text-muted [overflow-wrap:anywhere]">{technical}</p> : null}
        </div>
      )}
    </span>
  );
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

/** The feed's visible box inside the window. */
function feedFrame(button: HTMLElement): Box {
  const view = button.ownerDocument.defaultView!;
  const box = button.closest<HTMLElement>("[data-log-feed-scroller]")?.getBoundingClientRect();
  return { left: Math.max(0, box?.left ?? 0), top: Math.max(0, box?.top ?? 0),
    right: Math.min(view.innerWidth, box?.right ?? view.innerWidth), bottom: Math.min(view.innerHeight, box?.bottom ?? view.innerHeight) };
}

function indicatorShown(button: HTMLElement): boolean {
  const at = button.getBoundingClientRect();
  const frame = feedFrame(button);
  return at.bottom > frame.top && at.top < frame.bottom && at.right > frame.left && at.left < frame.right;
}

/** Stands the menu at its status line and returns the side it took; `held` keeps the side it opened on. */
function placeMenu(panel: HTMLElement, button: HTMLElement, held: MessageMenuSide | null): MessageMenuSide {
  const size = menuSize(panel);
  const line = button.getBoundingClientRect();
  const frame = feedFrame(button);
  const side = held ?? menuSide(line, size.height, frame);
  const view = button.ownerDocument.defaultView!;
  const at = menuPosition(side, line, size, { left: frame.left, top: 0, right: frame.right, bottom: view.innerHeight });
  Object.assign(panel.style, { left: `${at.left}px`, top: `${at.top}px`, right: "auto", bottom: "auto" });
  return side;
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
