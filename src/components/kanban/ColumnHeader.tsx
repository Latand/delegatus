"use client";

import { useMemo } from "react";

import { useLocale } from "@/lib/i18n";
import type { TaskStatus } from "@/lib/tasks/types";

import { cardDoing, type CardDoing } from "./cardFace";
import { cardState } from "./cardState";
import { MoreGlyph } from "./kanbanGlyphs";
import type { KanbanCard } from "./kanbanModel";

/*
 * A column's header (docs/design/board-rewrite/README.md): its name, how many
 * cards it holds, and two pixels under them that divide it between what waits
 * for the operator and what goes on without them. Its one button is the ⋯,
 * where the width, the pin and the bulk hides went.
 */

/* Amber is only a question to the operator. What the machine sees to by itself is neutral; the orchestrator's share has the colour of its dot. */
const SHARES = [
  { id: "ask", of: ["ask"] },
  { id: "run", of: ["run"] },
  { id: "fix", of: ["fix"] },
  { id: "wait", of: ["publish", "queue"] },
  { id: "fail", of: ["fail"] },
  { id: "pause", of: ["pause"] },
] as const satisfies ReadonlyArray<{ id: string; of: readonly CardDoing[] }>;

export interface ColumnShare { id: (typeof SHARES)[number]["id"]; count: number }

/** How many of the column's cards are in each state worth a colour; a quiet card counts in none. Pure. */
export function columnShares(cards: readonly KanbanCard[], nowSeconds: number): ColumnShare[] {
  const counts = new Map<CardDoing, number>();
  for (const card of cards) {
    const doing = cardDoing(card, cardState(card, nowSeconds));
    counts.set(doing, (counts.get(doing) ?? 0) + 1);
  }
  return SHARES.map(({ id, of }) => ({ id, count: of.reduce((sum, doing) => sum + (counts.get(doing) ?? 0), 0) })).filter((share) => share.count);
}

/** The bar alone, for the header here and the phone's tab; its words are its tooltip. */
export function ShareBar({ cards, nowMs }: { cards: readonly KanbanCard[]; nowMs: number }) {
  const { t } = useLocale();
  /* The states read a clock only to the minute, so a poll that changed no card counts nothing again. */
  const minute = Math.floor(nowMs / 60_000);
  const shares = useMemo(() => columnShares(cards, minute * 60), [cards, minute]);
  const words = shares.map((share) => t(`boardCard.share.${share.id}`, { count: share.count })).join("; ") || t("boardCard.share.none");
  return (
    <span className="bc-share" role="img" aria-label={words} title={words} data-share-bar="">
      {shares.map((share) => <span key={share.id} data-share={share.id} data-count={share.count} style={{ flexGrow: share.count }} />)}
    </span>
  );
}

export function ColumnHeader({ status, label, count, cards, empty, nowMs, onMenu }: {
  status: TaskStatus;
  label: string;
  count: string;
  cards: readonly KanbanCard[];
  /** Folded to a strip, where the name alone would not say why it is one. */
  empty: boolean;
  nowMs: number;
  onMenu: (anchor: HTMLElement) => void;
}) {
  const { t } = useLocale();
  const actions = t("kanban.columnActions", { column: label });
  return (
    <div className="col-head">
      <h2 id={`kb-h-${status}`} title={label}>{label}</h2>
      <span className="n num">{count}</span>
      {empty ? <span className="bc-empty-word">{t("boardCard.columnEmpty")}</span> : null}
      <button type="button" className="col-more" aria-label={actions} title={actions} aria-haspopup="menu" aria-expanded={false} data-colmenu={status} onClick={(event) => onMenu(event.currentTarget)}><MoreGlyph /></button>
      <ShareBar cards={cards} nowMs={nowMs} />
    </div>
  );
}
