"use client";

import { Lock, MoreHorizontal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { EngineBadge } from "@/components/EngineMark";
import { ChevronRight } from "@/components/icons";
import { KanbanMenu, type KanbanMenuItem } from "@/components/kanban/kanbanMenus";
import { SeatTickChip } from "@/components/orchestrator/SeatTickChip";
import { NeedsMark } from "@/components/ProjectRail";
import { activityDot } from "@/components/utils";
import { useLocale, type MessageKey } from "@/lib/i18n";
import type { LegatusOrchestratorCard } from "@/lib/orchestrator/legatusScreen";
import type { FileEntry } from "@/lib/types";

/*
 * The orchestrators under the Legatus seat (docs/design/legatus/build-plan.md,
 * slice 4; prototype README «What Legatus adds» 6): one collapsed `.kb .card`
 * per orchestrator seat on any machine, as many 220 px columns as fit on one
 * row of a desktop and two cards on a phone, then «All N (M more)». Seats whose
 * tick is on come first, the shortest wake interval first and, at one interval,
 * the most recently active first, and every one of them is shown without
 * «All N»; the seats with no active tick follow, most recently active first.
 * A card on another machine takes the remote look; its tick
 * is a static face with a lock, and its › opens that machine's own Delegatus.
 * A card on this machine opens the project's board with its seat.
 */

export type OrchestratorCardState = "stalled" | "working" | "waiting" | "done";

const STATE_WORD: Record<OrchestratorCardState, MessageKey> = {
  stalled: "legatus.grid.state.stalled",
  working: "legatus.grid.state.working",
  waiting: "legatus.grid.state.waiting",
  done: "legatus.grid.state.done",
};
const STATE_DOT: Record<OrchestratorCardState, string> = {
  stalled: activityDot("stalled"),
  working: activityDot("live"),
  waiting: activityDot("recent"),
  done: activityDot("idle"),
};

/** A local seat's state from its transcript as the board read carries it; a remote one's as its machine published it. */
export function orchestratorCardState(card: LegatusOrchestratorCard, file: FileEntry | null): OrchestratorCardState {
  if (card.remote) return card.state === "working" ? "working" : card.state === "done" ? "done" : "waiting";
  if (!file) return "done";
  if (file.activity === "stalled") return "stalled";
  if (file.activity === "live") return "working";
  return file.proc === "running" || file.activity === "recent" ? "waiting" : "done";
}

export interface GridCard {
  card: LegatusOrchestratorCard;
  state: OrchestratorCardState;
  name: string;
  needs: number;
  /** The wake interval in minutes while the seat's tick is on, as the tick itself reads it (expiry applied); null when it is off or unknown. */
  every: number | null;
  /** Epoch ms of the seat's last activity; 0 when none is known. */
  activity: number;
}

/** The interval a seat's tick wakes it at, or null while the tick is off, lapsed to off or not read (a seat on another machine publishes none). */
export function cardTickMinutes(card: LegatusOrchestratorCard): number | null {
  const effective = card.tick?.effective;
  return effective?.enabled ? effective.wakeIntervalMinutes : null;
}

/** A seat's last activity: the board read's for this machine, as published for another. */
export function cardActivity(card: LegatusOrchestratorCard, file: FileEntry | null): number {
  const at = card.remote ? card.at : file ? file.lastAgentWorkAt ?? file.mtime * 1000 : 0;
  return Number.isFinite(at) ? at! : 0;
}

/** Tick on first, the shortest interval first, at one interval the most recent activity first; then the seats with no active tick by recent activity; ties by name. */
export function sortGridCards(cards: readonly GridCard[]): GridCard[] {
  return [...cards].sort((a, b) => Number(a.every === null) - Number(b.every === null)
    || (a.every ?? 0) - (b.every ?? 0)
    || b.activity - a.activity
    || a.name.localeCompare(b.name)
    || (a.card.machine ?? "").localeCompare(b.card.machine ?? ""));
}

const cardKey = (entry: GridCard) => `${entry.card.install ?? "local"}:${entry.card.project}`;

/** The address of a project on another machine's own Delegatus. */
export function remoteBoardUrl(base: string, project: string): string | null {
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.hash = `p=${encodeURIComponent(project)}`;
    return url.toString();
  } catch { return null; }
}

function OrchestratorCard({ entry, phone, onOpenProject, onHold }: { entry: GridCard; phone: boolean; onOpenProject: (project: string) => void; onHold: (id: string, held: boolean) => void }) {
  const { t } = useLocale();
  const { card, state, name, needs } = entry;
  const machine = card.machine ?? t("legatus.grid.thisMachine");
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  /* The grid keeps its order while this card's menu or tick control is open. */
  const id = cardKey(entry);
  const menuOpen = Boolean(menu);
  useEffect(() => {
    onHold(`${id}#menu`, menuOpen);
    return () => onHold(`${id}#menu`, false);
  }, [id, menuOpen, onHold]);
  const tickHold = useCallback((held: boolean) => onHold(`${id}#tick`, held), [id, onHold]);
  const remoteUrl = card.remote && card.url ? remoteBoardUrl(card.url, card.project) : null;
  const openLabel = card.remote
    ? remoteUrl ? t("legatus.grid.openRemote", { project: name, machine }) : t("legatus.grid.remoteUnreachable", { machine })
    : t("legatus.grid.openBoard", { project: name });
  const open = () => {
    if (!card.remote) onOpenProject(card.project);
    else if (remoteUrl) window.open(remoteUrl, "_blank", "noopener,noreferrer");
  };
  const needsMark = <NeedsMark count={needs} label={t("legatus.grid.needsAria", { count: needs })} />;
  const items: KanbanMenuItem[] = card.remote
    ? [
      { type: "item", label: openLabel, disabled: !remoteUrl, onSelect: open },
      { type: "sep" },
      { type: "head", label: t("legatus.grid.settingsThere", { machine }) },
    ]
    : [{ type: "item", label: openLabel, onSelect: open }];
  return (
    <article
      className={`card${card.remote ? " remote remote-surface" : ""}`}
      data-legatus-card={card.project}
      data-legatus-card-state={state}
      data-legatus-card-remote={card.remote ? "1" : "0"}
      aria-label={name}
    >
      {/* The name keeps its whole width, and the controls sit at the right of
          its row; only a name too wide to share the row sends them under it,
          still at the right. On a phone the name is itself the way in (with
          its ›), so the row holds one 44 px control and two cards to a row
          keep one height; its «Needs you» count moves to the card's last row. A name wider than the card is ellipsized, its full
          text in the title and the card's accessible name. */}
      <div className="flex min-w-0 flex-wrap items-center gap-1" data-legatus-card-head="">
        {phone ? (
          <button
            type="button"
            className="flex min-h-11 min-w-0 max-w-full flex-[1_0_auto] items-center gap-0.5 rounded-control text-left text-ui font-semibold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:text-muted"
            aria-label={openLabel}
            disabled={card.remote && !remoteUrl}
            data-legatus-card-open={card.remote ? "remote" : "board"}
            onClick={open}
          >
            <span className="block min-w-0 truncate" data-legatus-card-name="" title={name}>{name}</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted" aria-hidden />
          </button>
        ) : (
          <span className="block min-w-0 max-w-full flex-[1_0_auto] truncate text-ui font-semibold text-primary" data-legatus-card-name="" title={name}>{name}</span>
        )}
        <span className="ml-auto flex shrink-0 items-center justify-end gap-1" data-legatus-card-controls="">
          {needs > 0 && !phone ? needsMark : null}
          <button
            type="button"
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-primary hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
            aria-label={t("legatus.grid.menu", { project: name })}
            aria-haspopup="menu"
            aria-expanded={Boolean(menu)}
            data-legatus-card-menu=""
            onClick={(event) => setMenu(menu ? null : event.currentTarget)}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </button>
          {phone ? null : (
            <button
              type="button"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-primary hover:bg-canvas focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:text-muted [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
              aria-label={openLabel}
              title={openLabel}
              disabled={card.remote && !remoteUrl}
              data-legatus-card-open={card.remote ? "remote" : "board"}
              onClick={open}
            >
              <ChevronRight className="h-4 w-4" aria-hidden />
            </button>
          )}
        </span>
      </div>
      <p className="m-0 flex min-w-0 items-baseline gap-1.5 text-label text-muted" data-legatus-card-status="">
        <span aria-hidden className={`h-2 w-2 shrink-0 translate-y-[-1px] rounded-full ${STATE_DOT[state]}`} />
        <span className="min-w-0 break-words">{machine} · {t(STATE_WORD[state])}{card.stale ? ` · ${t("legatus.grid.state.stale")}` : ""}</span>
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {card.remote ? (
          /* One plain line: the machine is named on the line above, so the tick only says it is set there. */
          <span data-legatus-remote-tick="" title={t("legatus.grid.remoteTick", { machine })}
            className="inline-flex min-h-6 min-w-0 items-center gap-1 text-caption text-muted">
            <Lock className="h-3 w-3 shrink-0" aria-hidden />
            <span className="min-w-0">{t("legatus.grid.remoteTickShort")}</span>
          </span>
        ) : <SeatTickChip project={card.project} projectName={name} carried={card.tick ?? null} onOpenChange={tickHold} />}
        {card.engine ? <EngineBadge engine={card.engine} className="h-6 px-2 text-caption font-semibold" title={card.model ?? undefined} /> : null}
        {/* On a phone the name's row holds only the name and ⋯; the count rides the card's last row. */}
        {needs > 0 && phone ? <span className="ml-auto">{needsMark}</span> : null}
      </div>
      {menu ? <KanbanMenu anchor={menu} label={t("legatus.grid.menu", { project: name })} items={items} onClose={() => setMenu(null)} /> : null}
    </article>
  );
}

export function OrchestratorGrid({ cards, files, projectName, needsByProject, phone = false, onOpenProject }: {
  cards: readonly LegatusOrchestratorCard[];
  files: readonly FileEntry[];
  projectName: (project: string) => string;
  needsByProject: ReadonlyMap<string, number>;
  phone?: boolean;
  onOpenProject: (project: string) => void;
}) {
  const { t } = useLocale();
  const [all, setAll] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const [perRow, setPerRow] = useState(phone ? 2 : 4);
  const byPath = useMemo(() => new Map(files.map((file) => [file.path, file])), [files]);
  const entries = useMemo(() => sortGridCards(cards.map((card) => {
    const file = card.path ? byPath.get(card.path) ?? null : null;
    return {
      card,
      state: orchestratorCardState(card, file),
      name: projectName(card.project),
      needs: card.remote ? 0 : needsByProject.get(card.project) ?? 0,
      every: cardTickMinutes(card),
      activity: cardActivity(card, file),
    };
  })), [cards, byPath, projectName, needsByProject]);
  /* While a card's menu or tick control is open nothing moves under the hand:
     the order and the number of cards shown are held as they were when it opened,
     the cards themselves staying live. */
  const open = useRef(new Set<string>());
  const layout = useRef<{ order: string[]; base: number }>({ order: [], base: 0 });
  const [held, setHeld] = useState<{ order: string[]; base: number } | null>(null);
  const onHold = useCallback((id: string, isHeld: boolean) => {
    const before = open.current.size;
    if (isHeld) open.current.add(id); else open.current.delete(id);
    if (before === 0 && open.current.size > 0) setHeld(layout.current);
    else if (before > 0 && open.current.size === 0) setHeld(null);
  }, []);
  const ordered = useMemo(() => {
    if (!held) return entries;
    const place = new Map(held.order.map((id, index) => [id, index]));
    return entries.map((entry, index) => ({ entry, at: place.get(cardKey(entry)) ?? held.order.length + index }))
      .sort((a, b) => a.at - b.at).map((item) => item.entry);
  }, [entries, held]);
  /* As many 220 px columns as the row holds (two on a phone); a seat whose tick
     is on is never left under «All N», so they may fill more than the first row. */
  const hasCards = entries.length > 0;
  useEffect(() => {
    const node = listRef.current;
    if (!node || phone || typeof ResizeObserver === "undefined") return;
    /* A row not laid out yet keeps the default rather than shrink to one card. */
    const fit = () => { if (node.clientWidth > 0) setPerRow(Math.max(1, Math.floor((node.clientWidth + 12) / (220 + 12)))); };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [phone, hasCards]);
  const ticking = useMemo(() => entries.reduce((count, entry) => count + (entry.every === null ? 0 : 1), 0), [entries]);
  /* The cards shown while «All N» is closed; it also decides whether the button is there. */
  const base = held ? held.base : Math.max(ticking, perRow);
  const shown = all ? ordered : ordered.slice(0, base);
  const more = ordered.length - shown.length;
  useEffect(() => {
    layout.current = { order: ordered.map(cardKey), base };
  }, [ordered, base]);
  return (
    <section data-legatus-grid={entries.length} aria-label={t("legatus.grid.title")} className="flex min-w-0 flex-col gap-2">
      <h2 className="m-0 flex items-baseline gap-1.5 text-ui font-bold text-secondary">
        {t("legatus.grid.title")}
        <span className="font-semibold tabular-nums text-muted">{entries.length}</span>
      </h2>
      {entries.length === 0 ? (
        <p data-legatus-grid-empty="" className="m-0 text-ui text-muted">{t("legatus.grid.empty")}</p>
      ) : (
        <div ref={listRef} className="grid gap-3" style={{ gridTemplateColumns: phone ? "repeat(2, minmax(0, 1fr))" : "repeat(auto-fill, minmax(220px, 1fr))" }}>
          {shown.map((entry) => <OrchestratorCard key={cardKey(entry)} entry={entry} phone={phone} onOpenProject={onOpenProject} onHold={onHold} />)}
        </div>
      )}
      {ordered.length > base ? (
        <button
          type="button"
          data-legatus-grid-all={all ? "open" : "closed"}
          aria-expanded={all}
          className="min-h-9 self-start text-ui font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11"
          onClick={() => setAll((value) => !value)}
        >
          {all ? t("legatus.grid.fewer") : t("legatus.grid.all", { count: ordered.length, more })}
        </button>
      ) : null}
    </section>
  );
}
