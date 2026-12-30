"use client";

import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import { Search } from "lucide-react";
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";
import { snippetSegments } from "@/lib/search/snippet";
import type { BoardTask } from "@/lib/tasks/types";

import { textField } from "../kanban/taskText";
import { Z } from "../layers";
import type { ProjectSummary } from "../projectModel";
import { transcriptSearchRowKey, useTranscriptSearch, type TranscriptSearchData, type TranscriptSearchRow } from "../search/useTranscriptSearch";
import { fleetOf, fleetTone, type Fleet } from "./fleet";
import { StateDot } from "./StateDot";
import { ageWords } from "./stateWords";
import { FitRows } from "./WholeRows";

/** Rows of a kind before «N more» opens the rest of them. */
const PROJECTS = 5;
const TASKS = 6;
const MESSAGES = 5;
/** What each press of «N more» adds. */
const NEXT = 40;
/** One letter says too little to read every message for. */
const MESSAGE_LETTERS = 2;

const same = (text: string) => text.normalize("NFC").toLocaleLowerCase();
const at = (task: BoardTask) => Date.parse(task.updatedAt) || 0;

export interface OverviewFound {
  query: string;
  projects: readonly ProjectSummary[];
  tasks: readonly BoardTask[];
  messages: TranscriptSearchData;
  /** Nothing of any kind was found and nothing is still being asked. */
  nothing: boolean;
}

/** Everything the field finds beyond the board: projects by name, tasks the board does not draw, and messages. */
export function useOverviewFound({ query, summaries, places, tasks, drawn }: {
  query: string;
  summaries: readonly ProjectSummary[];
  places: ReadonlyMap<string, string>;
  tasks: readonly BoardTask[];
  /** Tasks whose cards the board already narrows to. */
  drawn: ReadonlySet<string>;
}): OverviewFound {
  const words = same(useDeferredValue(query).trim());
  const projects = useMemo(() => (words ? summaries.filter((summary) => same(`${summary.displayName}\n${places.get(summary.project) ?? ""}`).includes(words)) : []), [words, summaries, places]);
  const found = useMemo(() => {
    if (!words) return [];
    const titled: BoardTask[] = [], told: BoardTask[] = [];
    for (const task of tasks) {
      if (drawn.has(task.id)) continue;
      if (same(textField(task.text, "title")).includes(words)) titled.push(task);
      else if (same(task.text).includes(words)) told.push(task);
    }
    const latest = (a: BoardTask, b: BoardTask) => at(b) - at(a) || a.id.localeCompare(b.id);
    return [...titled.sort(latest), ...told.sort(latest)];
  }, [words, tasks, drawn]);
  const enough = query.trim().length >= MESSAGE_LETTERS;
  /* The shorter text is no question: held, it would be asked the moment a second letter lands. */
  const messages = useTranscriptSearch({ query: enough ? query : "", enabled: enough });
  return { query: query.trim(), projects, tasks: found, messages, nothing: Boolean(words) && !projects.length && !found.length && !messages.items.length && !messages.loading && !messages.error };
}

interface Option {
  run: () => void;
  /** The list stays open after it. */
  keep?: boolean;
  disabled?: boolean;
}

/** The Overview's one field (navigation-rewrite/README.md): the board under it keeps the cards that match, and a list says what else there is. */
export function OverviewSearch({ query, onQuery, found, places, archived, fleet, now, displayName, firstCard, onOpenProject, onOpenTask, onOpenMessage, onAllMessages }: {
  query: string;
  onQuery: (query: string) => void;
  found: OverviewFound;
  places: ReadonlyMap<string, string>;
  archived: ReadonlySet<string>;
  fleet: Fleet;
  now: number;
  displayName: (project: string) => string;
  /** What Enter opens when only the board has a match. */
  firstCard: (() => void) | null;
  onOpenProject: (project: string) => void;
  onOpenTask: (task: BoardTask) => void;
  onOpenMessage: (transcriptPath: string) => void;
  onAllMessages: (query: string) => void;
}) {
  const { t } = useLocale();
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState<ReadonlyMap<string, number>>(new Map());
  const [mark, setMark] = useState({ query: "", index: 0 });
  const { messages } = found;
  const asking = messages.loading && !messages.items.length;
  const options: Option[] = [];
  const type = (text: string) => {
    onQuery(text);
    setOpen(true);
    setMore(new Map());
  };
  const close = () => setOpen(false);
  const shown = open && Boolean(query.trim()) && (found.projects.length > 0 || found.tasks.length > 0 || messages.items.length > 0 || messages.error || asking);
  const index = mark.query === query ? mark.index : 0;
  const optionId = (at: number) => `${id}-${at}`;
  /* The options are collected in the order they are drawn, which is the order the arrow keys walk. */
  const row = (key: string, option: Option, children: ReactNode) => {
    const own = options.push(option) - 1;
    const active = own === index;
    return (
      <div key={key} id={optionId(own)} role="option" aria-selected={active} aria-disabled={option.disabled || undefined} data-found={key} data-snap=""
        /* The field keeps the focus: the list is read from it. */
        onMouseDown={(event) => event.preventDefault()}
        onMouseMove={() => { if (!active) setMark({ query, index: own }); }}
        onClick={() => press(option)}
        className={`flex w-full cursor-pointer items-start gap-2 rounded-[6px] px-2 py-1.5 text-ui leading-4 [overflow-wrap:anywhere] ${active ? "bg-sunken" : ""}`}>
        {children}
      </div>
    );
  };
  const press = (option: Option) => {
    if (option.disabled) return;
    if (!option.keep) close();
    option.run();
  };
  const heading = (text: string, count?: number) => (
    <div role="presentation" data-snap="" className="flex items-baseline gap-1.5 px-2 pb-0.5 pt-2 text-label font-medium text-muted">{text}{count ? <span className="tabular-nums">{count}</span> : null}</div>
  );
  const moreRow = (kind: string, hidden: number) => (hidden > 0
    ? row(`more-${kind}`, { keep: true, run: () => setMore((before) => new Map(before).set(kind, (before.get(kind) ?? 0) + NEXT)) }, <span className="text-secondary">{t("overview.found.more", { count: hidden })}</span>)
    : null);
  const cut = <T,>(kind: string, rows: readonly T[], least: number) => {
    const limit = least + (more.get(kind) ?? 0);
    /* One more row takes no more room than the words that would hide it. */
    return rows.length <= limit + 1 ? rows : rows.slice(0, limit);
  };

  const projects = cut("projects", found.projects, PROJECTS);
  const tasks = cut("tasks", found.tasks, TASKS);
  const items = messages.items.slice(0, MESSAGES);
  const body = shown ? (
    <div id={`${id}-list`} role="listbox" aria-label={t("overview.found.label")} className="p-1">
      {projects.length ? <div role="group" aria-label={t("nav.projects")}>
        {heading(t("nav.projects"))}
        {projects.map((summary) => row(`project:${summary.project}`, { run: () => onOpenProject(summary.project) }, <>
          <span className="mt-1"><StateDot tone={fleetTone(fleetOf(fleet, summary.project))} /></span>
          <span className="min-w-0 flex-1 font-medium">{summary.displayName}
            {summary.folderMissing ? <span className="block text-label font-medium text-warning">{t("rail.folderMissing")}</span> : null}
            {places.get(summary.project) ? <span className="block text-label font-normal text-muted">{places.get(summary.project)}</span> : null}</span>
          {archived.has(summary.project) ? <span className="shrink-0 text-label text-muted">{t("nav.archive")}</span> : null}
        </>))}
        {moreRow("projects", found.projects.length - projects.length)}
      </div> : null}
      {tasks.length ? <div role="group" aria-label={t("overview.found.tasks")}>
        {heading(t("overview.found.tasks"), found.tasks.length)}
        {tasks.map((task) => row(`task:${task.id}`, { run: () => onOpenTask(task) }, <span className="min-w-0 flex-1">
          <span className="block font-medium">{textField(task.text, "title") || t("kanban.untitled")}</span>
          <span className="block text-label text-muted">{displayName(task.project)} · {t(`kanban.status.${taskBoardStatus(task)}`)}</span>
        </span>))}
        {moreRow("tasks", found.tasks.length - tasks.length)}
      </div> : null}
      {items.length || messages.error || asking ? <div role="group" aria-label={t("overview.found.messages")} aria-busy={messages.loading || undefined}>
        {heading(t("overview.found.messages"), messages.total)}
        {asking ? <div data-snap="" className="px-2 py-1.5 text-ui leading-4 text-muted" data-found-asking="">{t("overview.found.searching")}</div> : null}
        {messages.error ? row("retry", { keep: true, run: messages.retry }, <span className="text-danger">{t("overview.found.failed")}</span>) : null}
        {items.map((item) => row(`message:${transcriptSearchRowKey(item)}`,
          /* A row that answers the text before the last letter stays readable and opens nothing. */
          { disabled: messages.stale, run: () => onOpenMessage(item.transcriptPath) },
          <MessageWords item={item} name={displayName(item.project)} now={now} stale={messages.stale} />))}
        {items.length ? row("all-messages", { run: () => onAllMessages(found.query) }, <span className="text-accent">{t("overview.found.allMessages", { query: found.query })}</span>) : null}
      </div> : null}
    </div>
  ) : null;
  const marked = Math.min(index, options.length - 1);
  const current = shown ? options[marked] : undefined;
  const currentId = current ? optionId(marked) : undefined;
  useEffect(() => { if (currentId) document.getElementById(currentId)?.scrollIntoView?.({ block: "nearest" }); }, [currentId]);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      if (!query && !shown) { field.current?.blur(); return; }
      event.preventDefault();
      event.stopPropagation();
      if (shown) close(); else type("");
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!current) { if (!asking && query.trim()) firstCard?.(); return; }
      press(current);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!shown) { setOpen(true); return; }
    if (options.length) setMark({ query, index: (marked + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length });
  };
  return (
    <div className="relative w-[340px] min-w-0" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
      <label className="flex h-8 items-center gap-2 rounded-control border border-border bg-canvas px-2.5 focus-within:border-accent">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
        <input ref={field} type="text" data-overview-search="" value={query} placeholder={t("overview.find")} aria-label={t("overview.find")} role="combobox" aria-expanded={shown} aria-controls={shown ? `${id}-list` : undefined} aria-autocomplete="list" aria-activedescendant={currentId}
          autoComplete="off" spellCheck={false} onChange={(event) => type(event.target.value)} onFocus={() => { setMark({ query, index: 0 }); setOpen(true); }} onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-muted" />
      </label>
      {body ? (
        <div data-overview-found="" className={`absolute right-0 top-[calc(100%+4px)] w-[440px] rounded-control border border-border bg-raised shadow-2 ${Z.popover}`}>
          <FitRows of="task" room={() => window.innerHeight - (field.current?.getBoundingClientRect().bottom ?? 0) - 24}>{body}</FitRows>
        </div>
      ) : null}
    </div>
  );
}

function MessageWords({ item, name, now, stale }: { item: TranscriptSearchRow; name: string; now: number; stale: boolean }) {
  const { t } = useLocale();
  const age = item.timestamp === null ? null : ageWords(t, item.timestamp, now);
  return (
    <span className={`min-w-0 flex-1 ${stale ? "opacity-70" : ""}`}>
      <span className="flex gap-2"><span className="min-w-0 flex-1 font-medium">{item.title ?? t("search.untitled")}</span>{age ? <span className="shrink-0 text-label tabular-nums text-muted">{age}</span> : null}</span>
      <span className="block text-label text-muted">{name} · {t(item.speaker === "user" ? "search.speaker.you" : "search.speaker.agent")}</span>
      <span className="block text-label text-secondary [overflow-wrap:anywhere]">{snippetSegments(item.snippet).map((segment, index) => (segment.match ? <mark key={index} className="rounded-[3px] bg-accent-soft px-0.5 text-accent">{segment.text}</mark> : <span key={index}>{segment.text}</span>))}</span>
    </span>
  );
}
