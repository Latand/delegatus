"use client";

import { ChevronDown, FolderPlus, Search, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import type { CreateProjectOutcome, CreateProjectRequestOptions } from "@/hooks/useProjectCuration";
import { requestFilesRefresh } from "@/lib/filesEvents";
import { useLocale } from "@/lib/i18n";

import { CatalogFailureNotice } from "../CatalogFailureNotice";
import { CreateProjectForm } from "../CreateProjectForm";
import { FlipRow } from "../FlipRow";
import { OVERVIEW, type ProjectSummary } from "../projectModel";
import { ProjectRenameDialog, ProjectRowMenu, type ProjectMenuAt, type ProjectMenuTarget } from "../projectActions/ProjectRowMenu";
import { projectRights, type ProjectRowActions } from "../projectActions/rights";
import { BoardRowsSkeleton } from "../skeletons";
import { ALL_WORKSPACES, UNASSIGNED_WORKSPACE, workspaceOf, workspaceScope } from "../team/workspaceFilter";
import { workspaceErrorText, type WorkspaceRailState } from "../team/WorkspaceSwitch";
import { DropMenu, type DropChoice } from "./DropMenu";
import { fleetOf, type Fleet } from "./fleet";
import { NavWindow } from "./NavWindow";
import { sidebarOrder } from "./projectOrder";
import { ProjectOption, ProjectRow, type RowFacts } from "./ProjectRow";
import { BeforeMove, useSteadyList } from "./useSteadyList";
import { WholeRows } from "./WholeRows";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const SQUARE = `grid h-7 w-7 shrink-0 place-items-center rounded-control text-muted hover:bg-canvas hover:text-primary ${FOCUS}`;
/** The choice of the filter menu that shows what was put away. */
const ARCHIVE = "archive";

const same = (text: string) => text.normalize("NFC").toLocaleLowerCase();

export interface ProjectListProps {
  summaries: readonly ProjectSummary[];
  /** The part of its path that tells a project from another of the same name. */
  places: ReadonlyMap<string, string>;
  roots: ReadonlyMap<string, string>;
  fleet: Fleet;
  /** Projects with a process still running: archive and delete wait. */
  busy: ReadonlySet<string>;
  archived: ReadonlySet<string>;
  crowned: ReadonlySet<string>;
  selected: string;
  loaded: boolean;
  /** Consecutive `/api/files` failures (issue #696): a list that never loaded says so. */
  catalogFailures: number;
  /** Unix seconds. */
  now: number;
  /** The New project window is open. */
  creating: boolean;
  setCreating: (open: boolean) => void;
  workspace?: WorkspaceRailState;
  actions?: ProjectRowActions;
  onSelect: (project: string) => void;
  onToggleCrown?: (project: string, crowned: boolean) => void;
  onCreateProject?: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
}

/**
 * The sidebar's projects (docs/design/navigation-rewrite/README.md): the
 * filter and the two controls at its head, then one flat list. Projects with a
 * question to the operator stand first, then the pinned ones, and under a line
 * the rest by their latest work.
 */
export function ProjectList({ summaries, places, roots, fleet, busy, archived, crowned, selected, loaded, catalogFailures, now, creating, setCreating, workspace, actions, onSelect, onToggleCrown, onCreateProject }: ProjectListProps) {
  const { t } = useLocale();
  const [filterAt, setFilterAt] = useState<HTMLElement | null>(null);
  const [archiveShown, setArchiveShown] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [mark, setMark] = useState(0);
  const [stop, setStop] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ project: string; at: ProjectMenuAt } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  /* A refusal that came back after the row's menu closed stands under its row. */
  const [rowError, setRowError] = useState<{ project: string; text: string } | null>(null);
  const listId = useId();
  const nav = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const magnifier = useRef<HTMLButtonElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const rows = useRef(new Map<string, HTMLDivElement>());
  const options = useRef(new Map<string, HTMLDivElement>());
  const current = useRef({ menu, selected });
  useLayoutEffect(() => { current.current = { menu, selected }; }, [menu, selected]);

  const facts = (summary: ProjectSummary): RowFacts => ({
    project: summary.project,
    name: summary.displayName,
    place: places.get(summary.project) ?? null,
    crowned: crowned.has(summary.project),
    fleet: fleetOf(fleet, summary.project),
    latest: summary.smt,
  });
  const active = useMemo(() => summaries.filter(({ project }) => !archived.has(project)), [summaries, archived]);
  const putAway = useMemo(() => summaries.filter(({ project }) => archived.has(project)), [summaries, archived]);
  const scope = useMemo(() => (workspace ? workspaceScope(workspace.view, workspace.chosen) : null), [workspace]);
  /* The archive empties while it is on screen: the list goes back to the projects. */
  const inArchive = archiveShown && putAway.length > 0;
  const ordered = useMemo(() => {
    const shown = inArchive ? putAway : active;
    return sidebarOrder(scope && !inArchive ? shown.filter(({ project }) => scope.has(project)) : shown, crowned, fleet);
  }, [inArchive, putAway, active, scope, crowned, fleet]);
  const listed = useMemo(() => [...ordered.first, ...ordered.rest], [ordered]);

  /* The search reads every workspace, whatever the filter shows, and what was put away last. */
  const searching = query !== null;
  const found = useMemo(() => {
    const words = same((query ?? "").trim());
    if (!words) return { main: listed, archive: [] as ProjectSummary[] };
    const matches = (summary: ProjectSummary) => same(`${summary.displayName}\n${places.get(summary.project) ?? ""}`).includes(words);
    const inOrder = (part: readonly ProjectSummary[]) => {
      const { first, rest } = sidebarOrder(part.filter(matches), crowned, fleet);
      return [...first, ...rest];
    };
    return { main: inOrder(active), archive: inOrder(putAway) };
  }, [query, listed, active, putAway, places, crowned, fleet]);
  const results = [...found.main, ...found.archive];
  const marked = Math.min(mark, results.length - 1);
  const openSearch = (text: string) => {
    setQuery(text);
    setMark(0);
  };
  const closeSearch = (back: boolean) => {
    setQuery(null);
    /* With the list whole again the magnifier may be gone: the selected row takes the focus then. */
    if (back) requestAnimationFrame(() => (magnifier.current ?? nav.current?.querySelector<HTMLElement>("[data-rail-project][tabindex='0']"))?.focus());
  };
  const open = (project: string) => {
    setQuery(null);
    onSelect(project);
    if (archived.has(project)) setArchiveShown(true);
    else setArchiveShown(false);
    requestAnimationFrame(() => {
      const row = rows.current.get(project);
      row?.scrollIntoView?.({ block: "nearest" });
      row?.querySelector<HTMLElement>("[data-rail-project]")?.focus({ preventScroll: true });
    });
  };
  useEffect(() => { if (searching) field.current?.focus(); }, [searching]);
  const markedProject = searching ? results[marked]?.project : undefined;
  useEffect(() => { if (markedProject) options.current.get(markedProject)?.scrollIntoView?.({ block: "nearest" }); }, [markedProject]);
  /* A project opened from elsewhere is brought into the visible part of the list. */
  useEffect(() => { rows.current.get(selected)?.scrollIntoView?.({ block: "nearest" }); }, [selected]);

  const firstRun = loaded && catalogFailures === 0 && !summaries.length;
  const stopAt = listed.some(({ project }) => project === stop) ? stop
    : listed.some(({ project }) => project === selected) ? selected
      : listed[0]?.project ?? null;

  const onListKey = (event: ReactKeyboardEvent) => {
    if (event.defaultPrevented || searching || event.metaKey || event.ctrlKey || event.altKey) return;
    const names = [...nav.current?.querySelectorAll<HTMLElement>("[data-rail-project]") ?? []];
    const at = names.findIndex((name) => name.closest("[data-rail-row]")?.contains(event.target as Node));
    if (at < 0) return;
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: names.length - 1 }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      names[Math.max(0, Math.min(names.length - 1, next))]?.focus();
      return;
    }
    /* Typing over a list that does not fit starts the search with the letter. */
    if (overflows && event.key.length === 1 && event.key !== " " && event.key !== "/") {
      event.preventDefault();
      openSearch(event.key);
    }
  };

  const targetOf = (project: string): ProjectMenuTarget | null => {
    const summary = summaries.find((entry) => entry.project === project);
    return summary ? { project, name: summary.displayName, root: roots.get(project) ?? null, crowned: crowned.has(project), archived: archived.has(project), working: busy.has(project) } : null;
  };
  const menuTarget = menu ? targetOf(menu.project) : null;
  const renameTarget = renaming ? targetOf(renaming) : null;
  const order = useMemo(() => [ordered.first, ordered.rest].map((part) => part.map(({ project }) => project).join("\n")).join("\n\n"), [ordered]);
  const steady = useSteadyList(nav, {
    order,
    asks: fleet.formsByProject,
    listedAsks: useMemo(() => ordered.first.filter(({ project }) => fleet.formsByProject.has(project)).map(({ project }) => project), [ordered, fleet]),
    busy: menuTarget !== null || renameTarget !== null,
    searching,
  });
  const moveProject = (project: string, workspaceId: string | null) => {
    if (!workspace) return;
    setRowError(null);
    void workspace.place(project, workspaceId).then((result) => {
      if (!result.ok) setRowError({ project, text: workspaceErrorText(t, result.code) });
    });
  };

  const spaces = workspace?.view.workspaces ?? [];
  const chosen = workspace?.chosen ?? ALL_WORKSPACES;
  const all = spaces.length ? t("workspaces.all") : t("nav.allProjects");
  const unassigned = workspace && (chosen === UNASSIGNED_WORKSPACE || active.some(({ project }) => !workspaceOf(workspace.view, project)));
  const choices: DropChoice[] = [
    { id: ALL_WORKSPACES, label: all, checked: !inArchive && chosen === ALL_WORKSPACES },
    ...spaces.map(({ id, name }) => ({ id, label: name, checked: !inArchive && chosen === id })),
    ...(unassigned ? [{ id: UNASSIGNED_WORKSPACE, label: t("workspaces.unassigned"), checked: !inArchive && chosen === UNASSIGNED_WORKSPACE }] : []),
    ...(putAway.length ? [{ id: ARCHIVE, label: t("nav.archive"), checked: inArchive, rule: true }] : []),
  ];
  const filterName = choices.find((choice) => choice.checked)?.label ?? all;
  /* One choice filters nothing: the head only names the list then. */
  const filters = choices.length > 1;

  const projectRow = (summary: ProjectSummary) => (
    <ProjectRow
      key={summary.project}
      row={facts(summary)}
      active={selected === summary.project}
      now={now}
      stop={stopAt === summary.project}
      menuOpen={menu?.project === summary.project}
      error={rowError?.project === summary.project ? rowError.text : null}
      rowRef={(element) => { if (element) rows.current.set(summary.project, element); else rows.current.delete(summary.project); }}
      triggerRef={(element) => { if (element) triggers.current.set(summary.project, element); else triggers.current.delete(summary.project); }}
      onSelect={() => onSelect(summary.project)}
      onFocusRow={() => setStop(summary.project)}
      onMenu={(at) => {
        setRowError(null);
        setMenu((shown) => (shown?.project === summary.project && at.from === "trigger" ? null : { project: summary.project, at }));
      }}
    />
  );
  const option = (summary: ProjectSummary, index: number) => (
    <ProjectOption
      key={summary.project}
      id={`${listId}-${index}`}
      row={facts(summary)}
      marked={index === marked}
      now={now}
      optionRef={(element) => { if (element) options.current.set(summary.project, element); else options.current.delete(summary.project); }}
      onPick={() => open(summary.project)}
      onMark={() => setMark(index)}
    />
  );
  const quiet = (text: string, marker: string) => <div {...{ [marker]: "" }} className="px-3 py-4 text-center text-ui text-muted">{text}</div>;

  let body: ReactNode;
  if (searching) {
    body = results.length ? (
      /* Its own list: what fits here says nothing of the projects' own, which the magnifier reads. */
      <WholeRows key="found" of="project">
        <div id={listId} role="listbox" aria-label={t("nav.projects")}>
          {found.main.map((summary, index) => option(summary, index))}
          {found.archive.length ? <div role="presentation" data-rail-found-archive="" className="mt-1.5 border-t border-border px-2 pb-0.5 pt-1.5 text-label font-medium leading-4 text-muted">{t("nav.archive")}</div> : null}
          {found.archive.map((summary, index) => option(summary, found.main.length + index))}
        </div>
      </WholeRows>
    ) : quiet(t("common.nothingFound"), "data-rail-nothing");
  } else if (listed.length) {
    body = (
      <WholeRows key="list" of="project" onOverflow={setOverflows}>
        <BeforeMove order={order} rest={steady.rest}>
          <FlipRow>
            {ordered.first.map(projectRow)}
            {ordered.first.length && ordered.rest.length ? <div data-flip-key="__rest__" data-rail-divider="" className="mx-2 my-1.5 border-t border-border" /> : null}
            {ordered.rest.map(projectRow)}
          </FlipRow>
        </BeforeMove>
      </WholeRows>
    );
  } else if (catalogFailures > 0) {
    /* An empty list with failures behind it is an unconfirmed one: it never reads as «nothing here» (issue #696). */
    body = <CatalogFailureNotice failures={catalogFailures} size="inline" />;
  } else if (!loaded) {
    body = <BoardRowsSkeleton variant="rail" rows={6} className="flex-none" />;
  } else {
    body = firstRun ? null : quiet(t("nav.emptySpace"), "data-rail-workspace-empty");
  }

  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-0.5 px-2" data-rail-list-head="">
        {searching ? (
          <label className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-control border border-accent bg-canvas pl-2 pr-0.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
            <input
              ref={field}
              data-rail-search-field=""
              role="combobox"
              aria-expanded={results.length > 0}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={results.length ? `${listId}-${marked}` : undefined}
              aria-label={t("nav.search")}
              placeholder={t("nav.search")}
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-ui outline-none placeholder:text-muted"
              value={query}
              onChange={(event) => openSearch(event.target.value)}
              onBlur={() => { if (!query.trim()) closeSearch(false); }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  closeSearch(true);
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  if (results[marked]) open(results[marked].project);
                } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && results.length) {
                  event.preventDefault();
                  setMark((marked + (event.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
                }
              }}
            />
            <button type="button" tabIndex={-1} title={t("nav.searchClose")} aria-label={t("nav.searchClose")} data-rail-search-close="" onMouseDown={(event) => event.preventDefault()} onClick={() => closeSearch(true)} className={`grid h-6 w-6 shrink-0 place-items-center rounded-[6px] text-muted hover:text-primary ${FOCUS}`}>
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
            <span role="status" className="sr-only">{query.trim() ? t("nav.searchFound", { count: results.length }) : ""}</span>
          </label>
        ) : (
          <>
            {filters ? (
              <button
                type="button"
                data-rail-filter=""
                aria-haspopup="menu"
                aria-expanded={filterAt !== null}
                aria-label={`${t("nav.show")}: ${filterName}`}
                onClick={(event) => setFilterAt(filterAt ? null : event.currentTarget)}
                className={`flex h-7 min-w-0 flex-1 items-center gap-1 rounded-control px-2 text-left text-ui font-medium text-secondary hover:bg-canvas ${FOCUS}`}
              >
                <span className="min-w-0 truncate" title={filterName}>{filterName}</span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
              </button>
            ) : <span className="min-w-0 flex-1 px-2 text-ui font-medium text-secondary">{t("nav.projects")}</span>}
            {overflows && listed.length ? (
              <button ref={magnifier} type="button" data-rail-search="" title={t("nav.search")} aria-label={t("nav.search")} onClick={() => openSearch("")} className={SQUARE}>
                <Search className="h-4 w-4" aria-hidden />
              </button>
            ) : null}
            {onCreateProject ? (
              /* A list with no project at all has nothing else that starts one, and an icon alone does not say so (issue #1162). */
              <button
                type="button"
                data-testid="rail-create-project"
                title={t("nav.newProject")}
                aria-label={t("nav.newProject")}
                aria-haspopup="dialog"
                aria-expanded={creating}
                onClick={() => setCreating(true)}
                className={firstRun ? `flex h-7 shrink-0 items-center gap-1.5 rounded-control border border-border px-2 text-ui font-semibold text-accent hover:bg-canvas ${FOCUS}` : SQUARE}
              >
                <FolderPlus className="h-4 w-4 shrink-0" aria-hidden />
                {firstRun ? <span>{t("nav.newProject")}</span> : null}
              </button>
            ) : null}
          </>
        )}
      </div>
      {filterAt ? (
        <DropMenu
          anchor={filterAt}
          label={t("nav.show")}
          width={224}
          choices={choices}
          onClose={(back) => { setFilterAt(null); if (back) filterAt.focus(); }}
          onPick={(id) => {
            setFilterAt(null);
            filterAt.focus();
            setArchiveShown(id === ARCHIVE);
            if (id !== ARCHIVE) workspace?.choose(id);
          }}
        />
      ) : null}
      <nav ref={nav} aria-label={t("nav.projects")} data-rail-archived={inArchive && !searching ? "" : undefined} className="flex min-h-0 flex-1 flex-col px-2 pb-1" onKeyDown={onListKey} {...steady.handlers}>
        {body}
      </nav>
      {creating && onCreateProject ? (
        <NavWindow title={t("nav.newProject")} marker="new-project" onClose={() => setCreating(false)}>
          <CreateProjectForm
            className=""
            inWindow
            onCreate={onCreateProject}
            onCreated={(project) => {
              setCreating(false);
              onSelect(project);
            }}
            onCancel={() => setCreating(false)}
          />
        </NavWindow>
      ) : null}
      {menu && menuTarget ? (
        <ProjectRowMenu
          key={menu.project}
          target={menuTarget}
          at={menu.at}
          row={() => rows.current.get(menu.project) ?? null}
          view={workspace?.view ?? null}
          rights={projectRights(workspace?.view, menu.project)}
          actions={actions}
          loaded={loaded}
          onToggleCrown={onToggleCrown}
          onMove={workspace ? moveProject : undefined}
          onRename={() => { setMenu(null); setRenaming(menu.project); }}
          onDeleted={(project) => {
            requestFilesRefresh();
            if (current.current.selected === project) onSelect(OVERVIEW);
          }}
          onError={(project, text) => setRowError({ project, text })}
          onClose={(back) => {
            if (current.current.menu !== menu) return;
            const project = menu.project;
            setMenu(null);
            if (back) triggers.current.get(project)?.focus();
          }}
        />
      ) : null}
      {renameTarget && actions ? (
        <ProjectRenameDialog
          target={renameTarget}
          rename={actions.rename}
          onDone={() => {
            const project = renameTarget.project;
            setRenaming(null);
            requestAnimationFrame(() => triggers.current.get(project)?.focus());
          }}
        />
      ) : null}
    </>
  );
}
