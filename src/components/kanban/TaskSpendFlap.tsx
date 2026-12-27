"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { intlLocale } from "@/components/activity/format";
import { compact, modelName } from "@/components/activity/tokenParts";
import { EngineMark } from "@/components/EngineMark";
import type { TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";
import { PRICE_TABLE_DATE } from "@/lib/activity/tokenPrices";
import { ENGINE_MODELS } from "@/lib/agent/models";
import { dateTimeFormatter } from "@/lib/dateTimeFormatter";
import { useLocale } from "@/lib/i18n";

import { StageGlyph } from "./StageGlyph";
import { taskSpendAria } from "./TaskSpend";

/*
 * A task's spend (docs/design/board-rewrite/README.md): one mark and one
 * number per engine beside the title, and a table that folds out of the card's
 * own lower edge. The cards under it move down, so none loses its title.
 */

export interface SpendRow {
  key: string;
  engine: "claude" | "codex";
  model: string | null;
  tokens: number;
  usd: number | null;
  /** Some of its tokens have no price. */
  partial: boolean;
}

/** One row per model, and one for the tokens an engine reports with no model beside them. */
export function spendRows(summary: TaskSpendSummary): SpendRow[] {
  return summary.providers.flatMap((provider) => {
    const models = provider.models ?? [];
    /* An older aggregate knows only the engine's total, and its price with it. */
    if (!models.length) return [{ key: provider.engine, engine: provider.engine, model: null, tokens: provider.tokens, usd: provider.apiUsd, partial: provider.apiUsd !== null && provider.apiPricedTokens < provider.tokens }];
    const rows: SpendRow[] = models.map((entry) => ({ key: `${provider.engine}:${entry.model}`, engine: provider.engine, model: entry.model, tokens: entry.tokens, usd: entry.apiUsd, partial: entry.apiUsd !== null && entry.apiPricedTokens < entry.tokens }));
    const rest = provider.tokens - models.reduce((sum, entry) => sum + entry.tokens, 0);
    return rest > 0 ? [...rows, { key: `${provider.engine}:rest`, engine: provider.engine, model: null, tokens: rest, usd: null, partial: false }] : rows;
  });
}

// Leave room for layout and paint within the board's 150 ms hover budget.
const REST_MS = 40;

export interface SpendFlapState {
  open: boolean;
  /** The pointer rests on the tokens. */
  rest(): void;
  unrest(): void;
  press(): void;
}

/** Opened by the pointer resting on the tokens, the spend goes when the pointer leaves the card; opened by a press, it stays until the next one, Escape or a press elsewhere. */
export function useSpendFlap(cardRef: RefObject<HTMLElement | null>): SpendFlapState {
  const [open, setOpen] = useState(false);
  const kept = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const close = useCallback(() => {
    clearTimeout(timer.current);
    kept.current = false;
    setOpen(false);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const card = cardRef.current;
    if (!open || !card) return;
    const leave = () => { if (!kept.current) close(); };
    const away = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || !card.contains(target) || !target.closest("[data-spend], [data-spend-pop]")) close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    };
    card.addEventListener("pointerleave", leave);
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    return () => {
      card.removeEventListener("pointerleave", leave);
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [open, close, cardRef]);
  return useMemo(() => ({
    open,
    rest: () => {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setOpen(true), REST_MS);
    },
    unrest: () => clearTimeout(timer.current),
    press: () => {
      clearTimeout(timer.current);
      const closes = open && kept.current;
      kept.current = !closes;
      setOpen(!closes);
    },
  }), [open]);
}

/** Tokens per engine: text that answers a press, with no box of its own. */
export function SpendTokens({ taskId, summary, flap, place }: {
  taskId: string;
  summary: TaskSpendSummary;
  flap: SpendFlapState;
  /** On a narrow card: beside the chain's first line, or on a line of its own. */
  place: "chain" | "roomy" | "foot";
}) {
  const { t, locale } = useLocale();
  return (
    <button
      type="button"
      className="bc-tokens"
      data-spend={taskId}
      data-place={place}
      aria-expanded={flap.open}
      aria-label={taskSpendAria(t, summary, locale)}
      onPointerEnter={(event) => { if (event.pointerType === "mouse" && !flap.open) flap.rest(); }}
      onPointerLeave={flap.unrest}
      onClick={(event) => { event.stopPropagation(); flap.press(); }}
    >
      {summary.providers.map((provider) => (
        <span key={provider.engine} data-engine={provider.engine}><EngineMark engine={provider.engine} size={12} />{compact(provider.tokens, locale)}</span>
      ))}
    </button>
  );
}

export function SpendFlap({ taskId, summary }: { taskId: string; summary: TaskSpendSummary }) {
  const { t, locale } = useLocale();
  const ref = useRef<HTMLDivElement>(null);
  /* One that opens low in its column comes into view whole. */
  useEffect(() => { ref.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  const rows = spendRows(summary);
  const number = new Intl.NumberFormat(intlLocale(locale), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money = (usd: number) => (usd > 0 && usd < 0.01 ? `<$${number.format(0.01)}` : `≈$${number.format(usd)}`);
  /* A sum that leaves some of its tokens out says so. */
  const price = (usd: number, partial: boolean) => (partial ? t("taskSpend.partialApi", { value: money(usd) }) : money(usd));
  const known = (row: SpendRow) => row.usd !== null || row.engine === "claude" || ENGINE_MODELS.codex.some((option) => option.id === row.model);
  const name = (row: SpendRow): string => {
    if (row.model) return known(row) ? modelName(row.model, row.engine, t) : row.model;
    if (row.key.endsWith(":rest")) return t("boardCard.spend.other");
    return row.engine === "claude" ? "Claude" : "Codex";
  };
  const missing = [...new Set(rows.filter((row) => row.usd === null).map(name))];
  const priced = summary.providers.filter((provider) => provider.apiUsd !== null);
  const date = dateTimeFormatter(intlLocale(locale), "UTC", { day: "numeric", month: "short", year: "numeric" }).format(new Date(PRICE_TABLE_DATE));
  const notes = [
    summary.providers.some((provider) => provider.floor) ? t("taskSpend.floor.before-counting") : null,
    summary.providers.some((provider) => provider.issues.includes("historicalPriceCoverage")) ? t("taskSpend.issue.historicalPriceCoverage") : null,
  ].filter((note): note is string => note !== null);
  return (
    <div ref={ref} className="bc-flap" role="region" aria-label={t("taskSpend.title")} data-spend-pop={taskId} data-card-still="">
      <table>
        <caption className="sr-only">{t("taskSpend.comparison", { date })}</caption>
        <thead>
          <tr>
            <th scope="col">{t("taskSpend.title")}</th>
            <th scope="col">{t("boardCard.spend.tokens")}</th>
            <th scope="col" title={t("taskSpend.comparison", { date })}>{t("boardCard.spend.price")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-spend-model={row.model ?? row.engine}>
              <th scope="row">
                {row.model ? <StageGlyph state="passed" model={{ engine: row.engine, model: row.model }} fallback="tone" badge={false} /> : <EngineMark engine={row.engine} size={12} />}
                {name(row)}
              </th>
              <td>{compact(row.tokens, locale)}</td>
              <td data-missing={row.usd === null ? "" : undefined}>{row.usd === null ? t("boardCard.spend.noPrice") : price(row.usd, row.partial)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">{t("boardCard.spend.total")}{missing.length ? <span>{t("boardCard.spend.without", { models: missing.join(", ") })}</span> : null}</th>
            <td>{compact(summary.providers.reduce((sum, provider) => sum + provider.tokens, 0), locale)}</td>
            <td>{priced.length ? price(priced.reduce((sum, provider) => sum + provider.apiUsd!, 0), rows.some((row) => row.partial)) : t("boardCard.spend.noPrice")}</td>
          </tr>
        </tfoot>
      </table>
      {notes.map((note) => <p key={note}>{note}</p>)}
    </div>
  );
}
