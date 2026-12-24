"use client";

import { ChevronLeft, Filter } from "lucide-react";
import { useCallback, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

import type { BoardTask } from "@/lib/tasks/types";

import { EngineMark } from "../EngineMark";
import type { ProjectSummary } from "../projectModel";
import { DropMenu } from "./DropMenu";
import { engineName, OverviewCard, StoppedLine } from "./OverviewCard";
import { OverviewSearch, useOverviewFound } from "./OverviewSearch";
import { SidebarRestore } from "./SidebarRestore";
import { useOverviewWork, type OverviewTarget, type OverviewWork, type OverviewWorkInput } from "./useOverviewWork";
import { FitRows, WholeRows } from "./WholeRows";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const COLUMN = "flex min-h-0 min-w-0 flex-col rounded-surface bg-well p-2";
const SQUARE = `ml-auto grid h-7 w-7 place-items-center rounded-control text-muted hover:text-primary ${FOCUS}`;
/** The choice of the filter menu that shows every agent, and the one that shows the stops. */
const EVERY = "all", STOPPED = "stopped";

/** The page's one bar, 48 px like a project's: the way back to a hidden sidebar, the name, and at the far end what finds and narrows. */
export function OverviewBar({ note, children }: { note?: ReactNode; children?: ReactNode }) {
  const { t } = useLocale();
  return (
    <header data-overview-bar="" className="flex h-12 shrink-0 items-center gap-3 border-b border-border bg-card px-4">
      <SidebarRestore />
      <h1 className="shrink-0 text-title font-semibold">{t("nav.overview")}</h1>
      {note ? <span data-overview-note="" className="min-w-0 text-ui leading-4 text-muted">{note}</span> : null}
      <span className="flex-1" />
      {children}
    </header>
  );
}

export interface OverviewProps extends Omit<OverviewWorkInput, "projects"> {
  /** The projects on show, and the names and places the search reads for all of them. */
  projects: readonly string[];
  summaries: readonly ProjectSummary[];
  places: ReadonlyMap<string, string>;
  archived: ReadonlySet<string>;
  /** What the server says while it does not answer as usual; nothing otherwise. */
  note?: ReactNode;
  /** One line under the bar: an alarm, or the first run's invitation. */
  lead?: ReactNode;
  onOpen: (target: OverviewTarget) => void;
  onOpenProject: (project: string) => void;
  onOpenMessage: (transcriptPath: string) => void;
  onAllMessages: (query: string) => void;
}

/**
 * The Overview (docs/design/navigation-rewrite/README.md): every project's live
 * work on one board whose columns are states. Nothing from the inbox and
 * nothing done is drawn; a project's own board has them.
 */
export function Overview({ summaries, places, archived, note, lead, onOpen, onOpenProject, onOpenMessage, onAllMessages, ...input }: OverviewProps) {
  const { t } = useLocale();
  const { projects, tasks, fleet, now, displayName } = input;
  const board = useOverviewWork(input);
  const [query, setQuery] = useState("");
  const [engine, setEngine] = useState(EVERY);
  const [stopped, setStopped] = useState(true);
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const found = useOverviewFound({ query, summaries, places, tasks, drawn: board.drawn });

  const words = query.normalize("NFC").trim().toLocaleLowerCase();
  const engines = useMemo(() => {
    const present = new Set(["claude", "codex", ...board.live.flatMap(({ agents }) => agents.map((agent) => agent.engine))]);
    return [...present];
  }, [board.live]);
  const keep = useCallback((work: OverviewWork) => (!words || work.words.includes(words))
    /* A form or a stop with no agent on record stays: nothing says it is another engine's. */
    && (engine === EVERY || !work.agents.length || work.agents.some((agent) => agent.engine === engine)), [words, engine]);
  const asks = useMemo(() => board.asks.filter(keep), [board.asks, keep]);
  const live = useMemo(() => board.live.filter(keep), [board.live, keep]);
  const stops = useMemo(() => (stopped ? board.stops.filter(keep) : []), [board.stops, keep, stopped]);
  const narrowed = Boolean(words) || engine !== EVERY;
  /* The column's number is the fleet's. Narrowed, it counts the agents on the cards that are left. */
  const working = narrowed ? live.reduce((sum, { agents }) => sum + (engine === EVERY ? agents : agents.filter((agent) => agent.engine === engine)).length, 0) : board.working;
  const press = (work: OverviewWork) => onOpen(work.target);
  const openTask = (task: BoardTask) => onOpen({ kind: "task", project: task.project, id: task.id });
  const first = asks[0] ?? live[0] ?? stops[0];
  const filtering = engine !== EVERY || !stopped;

  return (
    <section aria-label={t("nav.overview")} data-overview="" className="flex min-h-0 min-w-0 flex-1 flex-col bg-board">
      <OverviewBar note={note}>
        <OverviewSearch query={query} onQuery={setQuery} found={found} places={places} archived={archived} fleet={fleet} now={now} displayName={displayName}
          firstCard={first ? () => press(first) : null} onOpenProject={onOpenProject} onOpenTask={openTask} onOpenMessage={onOpenMessage} onAllMessages={onAllMessages} />
        <button type="button" data-overview-filter="" aria-haspopup="menu" aria-expanded={Boolean(menu)} onClick={(event) => setMenu(menu ? null : event.currentTarget)}
          className={`flex h-8 shrink-0 items-center gap-1.5 rounded-control border px-2.5 text-ui ${filtering ? "border-accent/45 text-accent" : "border-border text-secondary hover:border-strong"} ${FOCUS}`}>
          <Filter className="h-3.5 w-3.5" aria-hidden />{t("overview.filter")}
        </button>
        {menu ? <DropMenu anchor={menu} align="right" of="agent" label={t("overview.filter")}
          onClose={(back) => { setMenu(null); if (back) menu.focus(); }}
          onPick={(id) => { if (id === STOPPED) setStopped(!stopped); else setEngine(id); setMenu(null); menu.focus(); }}
          choices={[
            { id: EVERY, label: t("overview.allAgents"), checked: engine === EVERY },
            ...engines.map((id) => ({ id, label: engineName(id), checked: engine === id, lead: <EngineMark engine={id} size={12} /> })),
            { id: STOPPED, label: t("overview.showStopped"), checked: stopped, rule: true, toggle: true },
          ]} /> : null}
      </OverviewBar>
      {lead}
      <span role="status" className="sr-only">{words ? t("overview.found.live", { count: asks.length + live.length + stops.length }) : ""}</span>
      {narrowed && !asks.length && !live.length && !stops.length
        ? found.nothing || !words ? <Whole title={t("overview.noMatch")} /> : <Whole title={t("overview.noLiveMatch")} hint={t("overview.noLiveMatchHint")} beside />
        /* Only when no agent works in any project does the whole view say so. */
        : !board.live.length && !board.asks.length
          ? <Whole title={t("overview.noneAnywhere")} hint={projects.length === 1 ? t("overview.noneInProject") : t("overview.noneAnywhereHint", { count: projects.length })} stops={stops} now={now} onOpen={press} />
          : <StateBoard asks={asks} live={live} stops={stops} left={{ asks: board.asks.length > asks.length, live: board.live.length > live.length }} working={working} now={now} open={open} setOpen={setOpen} onOpen={press} />}
    </section>
  );
}

function Whole({ title, hint, beside = false, stops = [], now = 0, onOpen }: { title: string; hint?: string; /** The search's list is open at the right: the words stand clear of it. */ beside?: boolean; stops?: readonly OverviewWork[]; now?: number; onOpen?: (work: OverviewWork) => void }) {
  const { t } = useLocale();
  const id = useId();
  return (
    <div data-overview-empty="" onKeyDown={walkCards} className={`flex min-h-0 flex-1 flex-col items-center justify-center gap-1 pb-16 pl-6 text-center ${beside ? "pr-[580px]" : "pr-6"}`}>
      <h2 className="text-title font-semibold">{title}</h2>
      {hint ? <p className="max-w-[420px] text-body text-secondary">{hint}</p> : null}
      {stops.length && onOpen ? (
        <section aria-labelledby={id} data-column="stopped" className="mt-8 w-[360px] text-left">
          <h3 id={id} className="px-3 pb-0.5 text-ui font-medium text-muted">{t("overview.stopped")}</h3>
          <FitRows of="task" room={() => window.innerHeight * 0.5}>{stops.map((work) => <StoppedLine key={work.id} work={work} now={now} onOpen={onOpen} />)}</FitRows>
        </section>
      ) : null}
    </div>
  );
}

function Head({ id, title, count, said, end }: { id: string; title: string; count: number; /** The number in words. */ said: string; end?: ReactNode }) {
  return (
    <header className="flex h-8 shrink-0 items-center gap-2 px-1.5">
      <h2 id={id} className="text-body font-semibold">{title}</h2>
      {count ? <span data-column-count="" className="text-ui tabular-nums text-muted"><span aria-hidden="true">{count}</span><span className="sr-only">{said}</span></span> : null}
      {end}
    </header>
  );
}

/** An empty column speaks for itself alone. */
function Nothing({ title, hint }: { title: string; hint?: string }) {
  return <div data-column-empty="" className="px-1.5 py-1 text-ui text-secondary"><p className="font-medium">{title}</p>{hint ? <p className="mt-1 text-label leading-4 text-muted">{hint}</p> : null}</div>;
}

function StateBoard({ asks, live, stops, left, working, now, open, setOpen, onOpen }: {
  asks: readonly OverviewWork[];
  live: readonly OverviewWork[];
  stops: readonly OverviewWork[];
  /** Whether the search or the filter left cards out: an empty column then says so and claims nothing about the work. */
  left: { asks: boolean; live: boolean };
  working: number;
  now: number;
  /** Whether the stopped work is unfolded. */
  open: boolean;
  setOpen: (open: boolean) => void;
  onOpen: (work: OverviewWork) => void;
}) {
  const { t } = useLocale();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  /* The control that folds the column takes the focus from the one that unfolded it, and gives it back. */
  const fold = (next: boolean) => {
    setOpen(next);
    requestAnimationFrame(() => root.current?.querySelector<HTMLElement>("[data-stopped-fold]")?.focus());
  };
  const cards = (rows: readonly OverviewWork[]) => rows.map((work) => <div key={work.id} data-snap="" data-counted="" className="grid min-w-0"><OverviewCard work={work} now={now} onOpen={onOpen} /></div>);
  return (
    <div ref={root} data-overview-board="" onKeyDown={walkCards} className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] gap-3 p-4" style={{ gridTemplateColumns: `240px minmax(0, 1fr)${stops.length ? open ? " 232px" : " 44px" : ""}` }}>
      <section data-column="form" aria-labelledby={`${id}-form`} className={COLUMN}>
        <Head id={`${id}-form`} title={t("overview.needs")} count={asks.length} said={t("nav.formsWaitForYou", { count: asks.length })} />
        {asks.length ? <WholeRows of="task"><div className="grid gap-2">{cards(asks)}</div></WholeRows> : left.asks ? <Nothing title={t("overview.noMatch")} /> : <Nothing title={t("overview.noForms")} hint={t("overview.noFormsHint")} />}
      </section>
      <section data-column="live" aria-labelledby={`${id}-live`} className={COLUMN}>
        <Head id={`${id}-live`} title={t("overview.inProgress")} count={working} said={t("nav.agentsWorking", { count: working })} />
        {live.length ? <WholeRows of="task"><div className="@container"><div className="grid grid-cols-2 gap-2 @min-[720px]:grid-cols-3 @min-[1010px]:grid-cols-4">{cards(live)}</div></div></WholeRows> : <Nothing title={t(left.live ? "overview.noMatch" : "overview.nobody")} />}
      </section>
      {!stops.length ? null : open ? (
        <section data-column="stopped" aria-labelledby={`${id}-stopped`} className={COLUMN}>
          <Head id={`${id}-stopped`} title={t("overview.stopped")} count={stops.length} said={t("nav.tasksStopped", { count: stops.length })}
            end={<button type="button" data-stopped-fold="" aria-expanded title={t("overview.foldStopped")} aria-label={t("overview.foldStopped")} onClick={() => fold(false)} className={SQUARE}><ChevronLeft className="h-4 w-4 rotate-180" aria-hidden /></button>} />
          <WholeRows of="task">{stops.map((work) => <StoppedLine key={work.id} work={work} now={now} onOpen={onOpen} />)}</WholeRows>
        </section>
      ) : (
        <button type="button" data-column="stopped" data-stopped-fold="" aria-expanded={false} title={t("overview.showStopped")} aria-label={`${t("overview.showStopped")}: ${t("nav.tasksStopped", { count: stops.length })}`} onClick={() => fold(true)}
          className={`flex min-h-0 w-11 shrink-0 flex-col items-center gap-2.5 rounded-surface bg-well py-3 text-ui text-muted hover:text-primary ${FOCUS}`}>
          <ChevronLeft className="h-4 w-4" aria-hidden /><span className="[writing-mode:vertical-rl]">{t("overview.stopped")}</span><span data-column-count="" className="tabular-nums">{stops.length}</span>
        </button>
      )}
    </div>
  );
}

/** The arrow keys walk the cards as they lie: along a row, and to the nearest card above or below. Home and End go to the ends. */
function walkCards(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  /* A card's dot is a stop of the Tab key too: the arrows leave from its card. */
  const from = document.activeElement?.closest("[data-card]")?.querySelector("[data-card-title]") ?? document.activeElement;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-card-title]")];
  if (!(from instanceof HTMLElement) || !rows.includes(from)) return;
  let next: HTMLElement | undefined;
  if (event.key === "Home") next = rows[0];
  else if (event.key === "End") next = rows.at(-1);
  else {
    const way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!way) return;
    const box = (element: HTMLElement) => (element.closest("[data-card]") ?? element).getBoundingClientRect();
    const here = box(from);
    let best = Infinity;
    for (const row of rows) {
      if (row === from) continue;
      const there = box(row);
      const along = way[0] ? (there.left - here.left) * way[0] : (there.top - here.top) * way[1]!;
      if (along <= 1) continue;
      const across = way[0] ? Math.abs(there.top - here.top) : Math.abs(there.left - here.left);
      const far = along + across * 4;
      if (far < best) { best = far; next = row; }
    }
  }
  event.preventDefault();
  next?.focus();
  next?.scrollIntoView?.({ block: "nearest" });
}
