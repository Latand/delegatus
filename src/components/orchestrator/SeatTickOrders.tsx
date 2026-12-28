"use client";

import { useState } from "react";

import { useSeatLocale } from "@/hooks/useSeatLocale";
import type { OrderView } from "@/lib/decisions/orderTypes";
import type { SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";

import { seatTickLocalTime } from "./seatTickView";

/** How many orders stand open before the rest fold behind one button. */
const SHOWN = 5;

/** Quotation marks of either language, and none inside a text that already has them. */
const quoted = (text: string, locale: string) => locale === "uk" ? `«${text}»` : `“${text}”`;
const same = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The operator's orders in force: their words, the date, how far each order
 * reaches and how long it holds. Striking one out waits for the panel's Save,
 * like every other field here (docs/design/operator-decisions-table.md §3.9).
 */
export function SeatTickOrders({ project, orders, struck, phone, disabled, now, onStrike }: {
  project: string;
  orders: SeatTickSettingsAnswer["orders"];
  /** Ids struck out in the draft. */
  struck: readonly string[];
  phone: boolean;
  disabled: boolean;
  now: number;
  onStrike: (id: string, strike: boolean) => void;
}) {
  const { t, locale } = useSeatLocale(project);
  const [open, setOpen] = useState(false);
  if (!orders) return null;
  if (!orders.items) return (
    <div className="border-t border-border pt-2.5">
      <p role="status" data-seat-tick-orders-unreadable className="text-caption leading-4 text-warning">{t("seatTick.orders.unreadable")}</p>
    </div>
  );
  if (!orders.items.length) return null;
  const reach = (order: OrderView) => order.scope === "machine" ? t("seatTick.orders.machine") : order.scope === "project" ? t("seatTick.orders.project")
    : order.task ? t("seatTick.orders.task", { task: order.task }) : t("seatTick.orders.oneTask");
  const term = (order: OrderView) => order.until ? t("seatTick.orders.until", { time: seatTickLocalTime(order.until, now, locale) ?? order.until })
    : order.term === "changed" ? t("seatTick.orders.untilChanged") : order.scope === "task" ? null
      : order.task ? t("seatTick.orders.untilTask", { task: order.task }) : t("seatTick.orders.untilOneTask");
  /* A struck order never hides behind the fold: Save would end it unseen. */
  const items = open ? orders.items : orders.items.filter((order, index) => index < SHOWN || struck.includes(order.id));
  const folded = orders.items.length - items.length;
  const button = `inline-flex ${phone ? "min-h-11 min-w-11" : "h-7"} shrink-0 items-center justify-center rounded-control px-1 text-ui font-semibold text-secondary hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-50`;
  return (
    <div data-seat-tick-orders className="flex min-w-0 flex-col gap-1.5 border-t border-border pt-2.5">
      <p className="text-label font-semibold uppercase tracking-wide text-muted">
        {t("seatTick.orders.head")}
        {"\u00A0· "}
        <span data-seat-tick-orders-count>{orders.items.length}</span>
      </p>
      <p className="text-caption leading-4 text-muted">{t("seatTick.orders.hint")}</p>
      <ul className="flex min-w-0 flex-col gap-2 text-ui">
        {items.map(order => {
          const removed = struck.includes(order.id);
          const words = order.quote ?? order.decision;
          /* A bare «yes» says nothing by itself: the question and the choice stand under it. */
          const meaning = same(words).includes(same(order.decision)) && same(words).length > 24 ? null : `${order.question} ${order.decision}`;
          return (
            <li key={order.id} data-seat-tick-order={order.id} data-seat-tick-order-struck={removed ? "" : undefined} className="flex min-w-0 items-start gap-2">
              <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${phone ? "pt-3.5" : "pt-1.5"}`}>
                <p data-seat-tick-order-meta className="min-w-0 break-words text-caption leading-4 text-muted">
                  <time dateTime={order.givenAt}>{seatTickLocalTime(order.givenAt, now, locale) ?? order.givenAt}</time>
                  {[order.givenBy === "member" ? t("seatTick.orders.member") : null, reach(order), term(order)].filter(Boolean).map(part => <span key={part}>{"\u00A0· "}{part}</span>)}
                </p>
                <p data-seat-tick-order-words className={`whitespace-pre-wrap break-words ${removed ? "text-muted line-through" : "text-primary"}`}>{quoted(words, locale)}</p>
                {meaning ? <p className={`break-words text-caption leading-4 text-muted ${removed ? "line-through" : ""}`}>{meaning}</p> : null}
                {order.comment ? <p className={`break-words text-caption leading-4 text-muted ${removed ? "line-through" : ""}`}>{order.comment}</p> : null}
                {removed ? <p data-seat-tick-order-struck-label className="text-caption leading-4 text-muted">{t("seatTick.orders.struck")}</p> : null}
              </div>
              <button type="button" data-seat-tick-strike-order={removed ? "undo" : "strike"} disabled={disabled}
                aria-label={t(removed ? "seatTick.orders.undoAria" : "seatTick.orders.strikeAria", { order: words })}
                onClick={() => onStrike(order.id, !removed)} className={button}>
                {t(removed ? "seatTick.instruction.undo" : "seatTick.orders.strike")}
              </button>
            </li>
          );
        })}
      </ul>
      {folded > 0 || open ? (
        <button type="button" data-seat-tick-orders-more aria-expanded={open} onClick={() => setOpen(value => !value)} className={`${button} -ml-1 self-start`}>
          {open ? t("seatTick.orders.less") : t("seatTick.orders.more", { count: folded })}
        </button>
      ) : null}
    </div>
  );
}
