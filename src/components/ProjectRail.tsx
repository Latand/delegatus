"use client";

import { isLegatusProject } from "@/lib/projects/serviceProject";
import { LayoutGrid, MessageSquarePlus, User } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from "react";

import { DelegatusMark } from "@/components/brand/BrandMark";
import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { Badge } from "@/components/ui/Badge";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { CreateProjectOutcome, CreateProjectRequestOptions } from "@/hooks/useProjectCuration";
import { projectMatchesQuery, projectNamesakePlaces } from "@/lib/displayNames";
import { PRODUCT_NAME } from "@/lib/brand";
import { accountPanelRequestWaiting, onAccountPanelRequest } from "@/lib/accounts/openPanel";
import { useLocale } from "@/lib/i18n";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { Workflow } from "@/lib/workflows/types";

import { AccessQrButton } from "./AccessQrButton";
export { createErrorText } from "./createProjectParts";
import { createErrorText, FolderPreview, useCreateTarget, useDirectorySuggestions, WorkspaceChoice } from "./createProjectParts";
import { CatalogFailureNotice } from "./CatalogFailureNotice";
import { DirectoryPicker, splitDirectoryPath } from "./DirectoryPicker";
import { FlipRow } from "./FlipRow";
import { HeaderMenuPanel } from "./headerMenu/HeaderMenu";
import { ChevronLeft, ChevronRight, Crown, FolderPlus, MoreHorizontal, Search } from "./icons";
import { BoardRowsSkeleton } from "./skeletons";
import { LanguageToggle } from "./LanguageToggle";
import { LimitsFooter } from "./LimitsFooter";
import { attentionTotal, buildProjectSummaries, OVERVIEW, partitionCrownedSummaries, projectKey, type ProjectSummary } from "./projectModel";
import { ProjectRenameDialog, ProjectRowMenu, type ProjectMenuAt, type ProjectMenuTarget } from "./projectActions/ProjectRowMenu";
import { projectRights, type ProjectRowActions } from "./projectActions/rights";
import { WorkspaceChip, WorkspaceDot, workspaceErrorText, type WorkspaceCounts, type WorkspaceRailState } from "./team/WorkspaceSwitch";
import { groupAll, workspaceScope } from "./team/workspaceFilter";
import { overviewWorkingTotal, workingAgentCounts } from "./workingAgents";
import { PushBell } from "./PushBell";
import { ResourcesFooter } from "./ResourcesFooter";
import type { RailSystemRows } from "./legatus/railSystem";
import { SeatTickDot } from "./orchestrator/SeatTickBody";
import { Z } from "@/components/layers";
import { requestFilesRefresh } from "@/lib/filesEvents";

/**
 * Asks the rail to open the create-project form it already owns (issue #1162).
 * The first-run overview's «Create a project» button dispatches it rather than
 * carrying a second creation path; the rail, being mounted beside the board on
 * the desktop, hears it. On the phone the rail lives behind the drawer, which
 * that button opens instead — the labelled create button is the first control
 * inside it.
 */

export interface ProjectRailProps {
  files: FileEntry[];
  projectCatalog: ProjectCatalogEntry[];
  projectDisplayNames?: Readonly<Record<string, string>>;
  pipelines: Pipeline[];
  /** Active workflows: their stamped projects stay listed even while no
      transcript of theirs exists yet. */
  workflows: Workflow[];
  /** Shelved projects: pulled out of the main list into the archive section. */
  archivedProjects: ReadonlySet<string>;
  /** Crowned projects (server-durable): pinned in their own top section. */
  crownedProjects?: ReadonlySet<string>;
  selected: string;
  loaded: boolean;
  /** Consecutive `/api/files` failures (issue #696) — a rail that never loaded
      says the fetch failed instead of spinning "loading…" indefinitely. */
  catalogFailures?: number;
  /** Attention clock owned by Viewer — advances when a stalled entry crosses
      its TTL, so the rail badges expire together with the queue. */
  now: number;
  /** Each project's needs-you count, from the one queue the header and the
      panel read, so the badge here carries the panel section's number. */
  needsYouCounts?: ReadonlyMap<string, number>;
  /** Desktop only: puts the whole rail away (issue #1819). The phone reaches
      the rail through its drawer, which already has a way out. */
  onHide?: () => void;
  onSelect: (project: string) => void;
  onToggleCrown?: (project: string, crowned: boolean) => void;
  onCreateProject?: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
  /** A team install's workspaces (docs/design/workspaces.md §13.4): the
      header names the current one, the list shows its projects, and All
      groups them. Absent, the rail is exactly what it was. */
  workspace?: WorkspaceRailState;
  /** Rename and archive from a row's menu (docs/design/project-rail-context-menu/README.md). */
  actions?: ProjectRowActions;
  /** Each project's folder, beside the catalog's own, for the rename dialog. */
  projectCwds?: Readonly<Record<string, string>>;
  /** The system group after Overview: Legatus and New agent. */
  system?: RailSystemRows;
}

const EMPTY_CROWNS: ReadonlySet<string> = new Set();

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
/* A header control is an icon until the pointer is on it, so the first frame the eye meets is the filter. */
const HEADER_SQUARE = `flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[8px] text-muted hover:bg-canvas hover:text-primary ${FOCUS}`;
/* The columns at the right of a row's first line: who waits, who works, how old. */
const SLOT_NEEDS = "flex w-8 shrink-0 items-center";
const SLOT_LIVE = "flex w-6 shrink-0 items-center";
/* The age grows to its word: «19 год» is wider than 30 px in some fonts and broke over two lines. */
const SLOT_AGE = "min-w-[30px] shrink-0 whitespace-nowrap text-right text-[10.5px] tabular-nums text-muted";

type Translate = ReturnType<typeof useLocale>["t"];

/** An age short enough for a column: `31s`, `11m`, `3h`, `6d`. */
function shortAge(smt: number, now: number, t: Translate): string {
  if (!Number.isFinite(smt) || smt <= 0) return "";
  const seconds = Math.max(0, now - smt);
  if (seconds < 90) return t("rail.ageSeconds", { n: Math.round(seconds) });
  if (seconds < 5_400) return t("rail.ageMinutes", { n: Math.round(seconds / 60) });
  if (seconds < 129_600) return t("rail.ageHours", { n: Math.round(seconds / 3_600) });
  return t("rail.ageDays", { n: Math.round(seconds / 86_400) });
}

/** How many wait on the operator: the person mark the board's Waiting cards carry, and a number. */
export function NeedsMark({ count, label }: { count: number; label?: string }) {
  const { t } = useLocale();
  if (count <= 0) return null;
  return (
    <span data-rail-needs="" title={t("rail.rowNeedsYou", { count })} {...(label ? { role: "img", "aria-label": label } : {})} className="inline-flex h-[18px] shrink-0 items-center gap-[3px] rounded-full bg-warning-soft px-1 text-[10.5px] font-bold tabular-nums text-warning">
      <User className="h-2.5 w-2.5" strokeWidth={2.6} aria-hidden />
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** How many are working: the green dot of the board header's "N working", and a number. */
function LiveMark({ count }: { count: number }) {
  const { t } = useLocale();
  if (count <= 0) return null;
  return (
    <span data-rail-live="" title={t("rail.rowWorking", { count })} className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-bold tabular-nums text-success">
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-success motion-reduce:animate-none" />
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * The two marks of a row, each in a column of its own, so "waiting" and
 * "working" are read down the list. A column exists while some project carries
 * its mark. `own`: a project row gives its name the columns it does not use
 * itself; the marks stand at fixed distances from the row's right edge, so a
 * waiting mark keeps the working column to its right.
 */
function MarkColumns({ needs, live, anyNeeds, anyLive, own = false }: { needs: number; live: number; anyNeeds: boolean; anyLive: boolean; own?: boolean }) {
  return (
    <>
      {anyNeeds && (!own || needs > 0) ? <span data-rail-slot="needs" className={SLOT_NEEDS}><NeedsMark count={needs} /></span> : null}
      {anyLive && (!own || needs > 0 || live > 0) ? <span data-rail-slot="live" className={SLOT_LIVE}><LiveMark count={live} /></span> : null}
    </>
  );
}

/* Every label in the list starts where a project's name starts: 11 px inside the list's own 8 px. */
function SectionLabel({ children, count, icon, lead }: { children: ReactNode; count: number; icon?: ReactNode; lead?: ReactNode }) {
  return (
    <div data-rail-section="" className="flex h-6 items-center gap-1.5 px-[11px] text-[11px] font-bold text-muted">
      {lead}
      <span data-rail-label="" className={lead ? "min-w-0 truncate" : undefined}>{children}</span>
      <span data-rail-count="" className="font-semibold tabular-nums">{count}</span>
      {icon}
    </div>
  );
}

export function ProjectRail({ files, projectCatalog, projectDisplayNames = {}, pipelines, workflows, archivedProjects, crownedProjects = EMPTY_CROWNS, selected, loaded, catalogFailures = 0, now, needsYouCounts, onHide, onSelect, onToggleCrown, onCreateProject, workspace, actions, projectCwds, system }: ProjectRailProps) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const [query, setQuery] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(false);
  const summaries = useMemo(
    () => buildProjectSummaries(files, now, workflows, projectCatalog, pipelines, projectDisplayNames, needsYouCounts, workingAgentCounts(files, now))
      .filter(({ project }) => !isLegatusProject(project)),
    [files, now, workflows, projectCatalog, pipelines, projectDisplayNames, needsYouCounts],
  );
  /* A chosen workspace narrows the list before the pinned, projects and
     archive split, so the crown and the archive keep working inside it. */
  const scope = useMemo(() => (workspace ? workspaceScope(workspace.view, workspace.chosen) : null), [workspace]);
  const scoped = useMemo(() => (scope ? summaries.filter((summary) => scope.has(summary.project)) : summaries), [summaries, scope]);
  const workspaceCounts = useMemo<WorkspaceCounts | null>(() => {
    if (!workspace) return null;
    return {
      all: summaries.length,
      byWorkspace: new Map(groupAll(summaries, workspace.view).flatMap((section) => (section.workspace ? [[section.workspace.id, section.rows.length] as const] : []))),
    };
  }, [summaries, workspace]);
  const roots = useMemo(() => {
    const known = new Map<string, string>();
    for (const entry of projectCatalog) if (entry.projectRoot) known.set(entry.project, entry.projectRoot);
    for (const [project, cwd] of Object.entries(projectCwds ?? {})) if (!known.has(project)) known.set(project, cwd);
    return known;
  }, [projectCatalog, projectCwds]);
  const places = useMemo(() => projectNamesakePlaces(summaries, roots), [summaries, roots]);
  const visible = useMemo(() => {
    return scoped.filter((summary) => projectMatchesQuery(summary.project, query, summary.displayName, places.get(summary.project)));
  }, [scoped, query, places]);
  const activeRows = useMemo(() => visible.filter((summary) => !archivedProjects.has(summary.project)), [visible, archivedProjects]);
  const archivedRows = useMemo(() => visible.filter((summary) => archivedProjects.has(summary.project)), [visible, archivedProjects]);
  /* Crowned rows float in their own pinned section; both halves keep the
     shared attention → live → recency order. */
  const { crowned: crownedRows, rest: regularRows } = useMemo(
    () => partitionCrownedSummaries(activeRows, crownedProjects),
    [activeRows, crownedProjects],
  );
  /* The Overview row sums the rows the Overview shows: an archived project
     keeps its count on its own row in the archive section. */
  const totalLive = useMemo(() => overviewWorkingTotal(scoped, archivedProjects), [scoped, archivedProjects]);
  const totalAttention = useMemo(() => attentionTotal(scoped), [scoped]);
  /* The All view of a team with workspaces: one section per workspace, then
     Unassigned, whose rows the owner can move (§13.5 D3). Every project stands
     under its own workspace, as in the prototype, a crowned one first with its
     crown, so a heading counts the rows under it and the switcher's number. */
  const sections = useMemo(
    () => (workspace && !scope ? groupAll([...crownedRows, ...regularRows], workspace.view).filter((section) => section.rows.length || !query.trim()) : null),
    [workspace, scope, crownedRows, regularRows, query],
  );
  /* A refusal that came back after the row's menu closed stands under its row. */
  const [rowError, setRowError] = useState<{ project: string; text: string } | null>(null);
  const moveProject = (project: string, workspaceId: string | null) => {
    if (!workspace) return;
    setRowError(null);
    void workspace.place(project, workspaceId).then((result) => {
      if (!result.ok) setRowError({ project, text: workspaceErrorText(t, result.code) });
    });
  };
  /* One row's menu at a time, and the rename dialog it opens. */
  const [menu, setMenu] = useState<{ project: string; at: ProjectMenuAt } | null>(null);
  const currentRowState = useRef({ menu, selected });
  useLayoutEffect(() => { currentRowState.current = { menu, selected }; }, [menu, selected]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const rows = useRef(new Map<string, HTMLDivElement>());
  const refocus = (project: string) => requestAnimationFrame(() => triggers.current.get(project)?.focus());
  const working = useMemo(() => new Set(files.filter((file) => file.proc === "running" || file.activity === "live").map((file) => projectKey(file))), [files]);
  const targetOf = (project: string): ProjectMenuTarget | null => {
    const summary = summaries.find((entry) => entry.project === project);
    if (!summary) return null;
    return { project, name: summary.displayName, root: roots.get(project) ?? null, crowned: crownedProjects.has(project), archived: archivedProjects.has(project), working: working.has(project) };
  };
  const menuTarget = menu ? targetOf(menu.project) : null;
  const renameTarget = renaming ? targetOf(renaming) : null;
  /* First run (issue #1162): the catalog answered and named no project at all.
     Distinct from a filter query that matched none, and from a failed fetch —
     both of those keep their own treatment. */
  const firstRun = loaded && catalogFailures === 0 && !summaries.length;
  /* The phone's rail is not mounted beside the board — it exists only once
     something opens the drawer, so nothing an event fired at tap time could
     reach. It decides for itself instead: a rail sitting in a first run lists
     no projects, and the only reason to have summoned it is what this form
     does, so the form is open. That makes the overview's «Create a project»
     button one tap on a phone too (issue #1162), and the labelled button above
     the form still collapses it.
     The tap can land before the catalog answers, so the rail arrives with
     `loaded` false and the first run only becomes true a moment later. It
     follows that transition — the repo's render-phase adjustment pattern — so
     the form opens on the edge instead of being decided once at mount, which
     had cost the operator a second tap. The edge fires once: a form the
     operator has since collapsed stays collapsed. */
  const mobileFirstRun = isMobile && firstRun && !!onCreateProject;
  const [createOpen, setCreateOpen] = useState(mobileFirstRun);
  const [seenMobileFirstRun, setSeenMobileFirstRun] = useState(mobileFirstRun);
  if (mobileFirstRun !== seenMobileFirstRun) {
    setSeenMobileFirstRun(mobileFirstRun);
    if (mobileFirstRun) setCreateOpen(true);
  }

  const columns = { anyNeeds: totalAttention > 0, anyLive: totalLive > 0 };
  /* An archived row is drawn as the quiet rows above it; its menu restores it instead of crowning it. */
  const railRow = (summary: ProjectSummary, pinnedMark = false) => (
    <RailRow
      key={summary.project}
      summary={summary}
      place={places.get(summary.project) ?? null}
      pinnedMark={pinnedMark}
      active={selected === summary.project}
      now={now}
      columns={columns}
      menuOpen={menu?.project === summary.project}
      error={rowError?.project === summary.project ? rowError.text : null}
      rowRef={(element) => { if (element) rows.current.set(summary.project, element); else rows.current.delete(summary.project); }}
      triggerRef={(element) => { if (element) triggers.current.set(summary.project, element); else triggers.current.delete(summary.project); }}
      onSelect={onSelect}
      onMenu={(at) => {
        setRowError(null);
        setMenu((open) => (open?.project === summary.project && at.from === "trigger" ? null : { project: summary.project, at }));
      }}
    />
  );
  const overview = selected === OVERVIEW && !system?.legatusSelected;

  return (
    <aside data-project-rail="" className="flex w-[248px] shrink-0 flex-col border-r border-border bg-card">
      <header
        className={`flex shrink-0 items-center border-b border-border text-[13.5px] font-bold ${
          isMobile ? "min-h-[52px] gap-1.5 px-2 py-1.5" : "h-10 gap-1 px-2"
        }`}
      >
        {isMobile ? (
          /* The 248px drawer header must hold three 44px controls no matter how
             wide the counts grow (issue #148). Title + live count + attention
             badge live in one min-w-0 flex-1 group that shrinks (title truncates
             first); the controls sit in a shrink-0 group so they can never be
             pushed outside. The group is overflow-hidden so even the capped
             `99+`/`99+` maximum can only clip within its own share, never bleed
             into the controls — and the live count is plain text (rule 5) while
             the attention badge stays compact (tight padding, tabular-nums) so
             that maximum still fits without clipping in the ~86px it is allotted. */
          <>
            <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
              <DelegatusMark size={20} />
              <span className="min-w-0 truncate" data-rail-brand="">{PRODUCT_NAME}</span>
              {totalLive ? (
                <span className="shrink-0 text-[11px] font-semibold tabular-nums text-muted">{totalLive > 99 ? "99+" : totalLive}</span>
              ) : null}
              {totalAttention ? <Badge tone="warning">⏸{totalAttention > 99 ? "99+" : totalAttention}</Badge> : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <LanguageToggle />
              <AccessQrButton />
              <PushBell />
            </div>
          </>
        ) : (
          /* Six unexplained things in 240px was the complaint (issue #1819).
             The desktop header keeps the product's mark and name, the control
             that puts the rail away, and ONE menu; the counts are gone from
             here, because the rows below carry their own marks and the board
             header already says how many agents work and how many need the
             operator. Both controls are icons with no frame until the pointer
             is on them, so the filter row holds the only frames above the list. */
          <>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <DelegatusMark size={20} />
              {workspace && workspaceCounts ? (
                <WorkspaceChip state={workspace} counts={workspaceCounts} />
              ) : (
                <span className="min-w-0 truncate" data-rail-brand="">{PRODUCT_NAME}</span>
              )}
            </span>
            {onHide ? (
              <button
                type="button"
                data-rail-hide=""
                className={HEADER_SQUARE}
                title={t("rail.hide")}
                aria-label={t("rail.hide")}
                onClick={onHide}
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
              </button>
            ) : null}
            <RailHeaderMenu project={selected === OVERVIEW ? null : selected} />
          </>
        )}
      </header>
      {/* On the desktop the header, this row and the project rows share one
          8 px inset, and the field sits 8 px from the header above and from
          the first row below (#2185). */}
      <div className={`flex gap-1.5 pb-1 ${isMobile ? "px-2.5 pt-2.5" : "px-2 pt-2"}`}>
        {/* A rail with no project has nothing to filter, so the labelled button takes the row. */}
        {firstRun && onCreateProject ? null : (
          <label className={`flex min-w-0 flex-1 items-center gap-1.5 rounded-[9px] border border-border bg-canvas px-2 focus-within:ring-2 focus-within:ring-accent/40 ${isMobile ? "min-h-11" : "h-[30px]"}`}>
            <Search className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
            <input
              data-rail-filter=""
              className="w-full min-w-0 bg-transparent text-[12px] outline-none"
              placeholder={t("rail.filter")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        )}
        {onCreateProject ? (
          /* Issue #1162: on a rail with no projects at all the icon is the only
             thing on screen that starts anything, and an icon alone does not say
             so — it carries its label there. A rail that already lists projects
             keeps the icon-only button, which is legible from its neighbours. */
          <button
            type="button"
            data-testid="rail-create-project"
            className={[
              `flex shrink-0 items-center justify-center gap-1.5 rounded-[9px] border bg-canvas ${FOCUS}`,
              isMobile ? "min-h-11" : "h-[30px]",
              firstRun
                ? "min-w-0 flex-1 border-accent/45 px-2.5 text-[12px] font-semibold text-accent hover:bg-accent/10"
                : [
                  "border-border hover:text-primary",
                  isMobile ? "min-w-11" : "w-[30px]",
                  createOpen ? "text-primary" : "text-muted",
                ].join(" "),
            ].join(" ")}
            title={t("rail.createProject")}
            aria-label={t("rail.createProject")}
            aria-expanded={createOpen}
            onClick={() => setCreateOpen((value) => !value)}
          >
            <FolderPlus className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {firstRun ? <span className="truncate">{t("rail.createProject")}</span> : null}
          </button>
        ) : null}
      </div>
      {createOpen && onCreateProject ? (
        <CreateProjectForm
          onCreate={onCreateProject}
          onCreated={(project) => {
            setCreateOpen(false);
            onSelect(project);
          }}
          onCancel={() => setCreateOpen(false)}
        />
      ) : null}
      <nav className="flex-1 overflow-y-auto px-2 pb-2 pt-1" aria-label={t("rail.projects")}>
        <button
          type="button"
          data-rail-overview=""
          aria-current={overview ? "page" : undefined}
          onClick={() => onSelect(OVERVIEW)}
          className={`mb-1 flex w-full items-center gap-1.5 rounded-[10px] border px-2.5 py-1.5 text-left ${FOCUS} ${isMobile ? "min-h-11" : "min-h-[32px]"} ${overview ? "border-border bg-canvas" : "border-transparent hover:bg-canvas"}`}
        >
          {/* The grid follows the word, so Overview starts on the edge every name starts on. */}
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span data-rail-label="" className={`min-w-0 truncate text-[13px] ${overview ? "font-bold" : "font-semibold"}`}>{t("rail.overview")}</span>
            <LayoutGrid className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
          </span>
          {/* The totals of both marks, in the columns the rows below use. */}
          <MarkColumns needs={totalAttention} live={totalLive} {...columns} />
          <span className={SLOT_AGE} />
        </button>
        {system ? (
          <div role="group" aria-label={t("legatus.rail.groupAria")} data-rail-system="" className="mb-1 flex flex-col gap-0.5">
            <button
              type="button"
              data-rail-legatus=""
              aria-current={system.legatusSelected ? "page" : undefined}
              onClick={system.onOpenLegatus}
              className={`flex w-full items-center gap-1.5 rounded-[10px] border px-2.5 py-1.5 text-left ${FOCUS} ${isMobile ? "min-h-11" : "min-h-[32px]"} ${system.legatusSelected ? "border-border bg-canvas" : "border-transparent hover:bg-canvas"}`}
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <span data-rail-label="" className={`min-w-0 truncate text-[13px] ${system.legatusSelected ? "font-bold" : "font-semibold"}`}>{t("legatus.rail.row")}</span>
                <span data-legatus-mark="" className="inline-flex shrink-0"><RoleAvatar role="legatus" size={14} /></span>
              </span>
              <MarkColumns needs={system.needs} live={system.working} anyNeeds={columns.anyNeeds || system.needs > 0} anyLive={columns.anyLive || system.working > 0} />
              <span className={SLOT_AGE} data-rail-legatus-tick={system.tickTone ?? "none"}>{system.tickTone ? <SeatTickDot tone={system.tickTone} className="inline-block align-middle" /> : null}</span>
            </button>
            <button
              type="button"
              data-rail-new-agent=""
              onClick={system.onNewAgent}
              className={`flex w-full items-center gap-1.5 rounded-[10px] border border-transparent px-2.5 py-1.5 text-left hover:bg-canvas ${FOCUS} ${isMobile ? "min-h-11" : "min-h-[32px]"}`}
            >
              <span data-rail-label="" className="min-w-0 truncate text-[13px] font-semibold text-secondary">{t("legatus.rail.newAgent")}</span>
              <MessageSquarePlus className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden />
            </button>
          </div>
        ) : null}
        {crownedRows.length && !sections ? (
          <SectionLabel count={crownedRows.length} icon={<Crown className="h-3 w-3 fill-crown text-crown" aria-hidden data-testid="crown-marker" />}>{t("rail.pinned")}</SectionLabel>
        ) : null}
        <FlipRow>
          {sections ? null : crownedRows.map((summary) => railRow(summary))}
          {sections ? sections.flatMap((section, index) => [
            <div
              key={`__workspace-label-${section.workspace?.id ?? "unassigned"}__`}
              data-flip-key={`__workspace-label-${section.workspace?.id ?? "unassigned"}__`}
              data-rail-workspace-section={section.workspace?.id ?? "unassigned"}
              className={index > 0 ? "mt-1.5" : ""}
            >
              <SectionLabel count={section.rows.length} lead={section.workspace ? <WorkspaceDot color={section.workspace.color} size={7} /> : undefined}>
                {section.workspace ? section.workspace.name : t("workspaces.unassigned")}
              </SectionLabel>
            </div>,
            ...section.rows.map((summary) => railRow(summary, crownedProjects.has(summary.project))),
          ]) : (
            <>
              {/* Inside a workspace whose every project is pinned, an empty «Projects 0» says nothing. */}
              {regularRows.length || (crownedRows.length && !scope) ? (
                <div data-flip-key="__projects-label__" className={crownedRows.length ? "mt-1.5" : ""}>
                  <SectionLabel count={regularRows.length}>{t("rail.projects")}</SectionLabel>
                </div>
              ) : null}
              {regularRows.map((summary) => railRow(summary))}
            </>
          )}
        </FlipRow>
        {archivedRows.length ? (
          <>
            <button
              type="button"
              data-rail-archive=""
              className={`mt-1.5 flex w-full items-center gap-1.5 rounded-[8px] px-[11px] text-left text-[11px] font-bold text-muted hover:bg-canvas ${FOCUS} ${isMobile ? "min-h-11" : "h-6"}`}
              aria-expanded={archiveOpen}
              onClick={() => setArchiveOpen((value) => !value)}
            >
              <span data-rail-label="">{t("rail.archive")}</span>
              <span data-rail-count="" className="font-semibold tabular-nums">{archivedRows.length}</span>
              <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${archiveOpen ? "rotate-90" : ""}`} aria-hidden />
            </button>
            {archiveOpen ? <div data-rail-archived="">{archivedRows.map((summary) => railRow(summary))}</div> : null}
          </>
        ) : null}
        {!activeRows.length && !archivedRows.length ? (
          /* Issue #696: an unreachable server never reads as "still loading" or
             as "nothing found" — an empty rail with failures behind it is an
             unconfirmed rail, at any point in the session, not only before the
             first success. */
          catalogFailures > 0 ? (
            <CatalogFailureNotice failures={catalogFailures} size="inline" />
          ) : loaded ? (
            /* Issue #1162: «Nothing found» answers a filter query. A first run
               has nothing to find — the labelled create button above says what
               to do instead, and the overview carries the full statement. */
            query.trim() ? (
              <div className="px-3 py-4 text-center text-[12px] text-muted">{t("common.nothingFound")}</div>
            ) : scope ? (
              <div data-rail-workspace-empty="" className="px-3 py-4 text-center text-[12px] text-muted">{t("workspaces.page.empty")}</div>
            ) : null
          ) : (
            /* Rows in the shape of the project rows that are coming (#2071). */
            <BoardRowsSkeleton variant="rail" rows={6} className="flex-none" />
          )
        ) : null}
      </nav>
      <RailFooter />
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
            if (currentRowState.current.selected === project) onSelect(OVERVIEW);
          }}
          onError={(project, text) => setRowError({ project, text })}
          onClose={(back) => {
            if (currentRowState.current.menu !== menu) return;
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
          onDone={() => { const project = renameTarget.project; setRenaming(null); refocus(project); }}
        />
      ) : null}
    </aside>
  );
}

/**
 * One project (docs/design/sidebar-redesign.md, variant 1): its name, then a
 * column for each mark, then a short age. The marks and the age stand at the
 * right of the first line only; a name longer than what is left of that line
 * goes on under them across the whole row and is cut after two lines, with the
 * whole name in the tooltip. The conversation count is in the tooltip too.
 * A name another project shares gets one more line: the part of the path that
 * tells the two apart, whole, because it is all that does.
 * A row is the same height selected or not, so choosing a project moves nothing.
 */
function RailRow({ summary, place, pinnedMark = false, active, now, columns, menuOpen, error, rowRef, triggerRef, onSelect, onMenu }: {
  summary: ProjectSummary;
  /** Where the project lives, when another one has the same name (#37). */
  place: string | null;
  /** In the All view a pinned row stands under its workspace, so its name carries the crown the Pinned heading carried. */
  pinnedMark?: boolean;
  active: boolean;
  now: number;
  columns: { anyNeeds: boolean; anyLive: boolean };
  menuOpen: boolean;
  /** A refusal of something its menu started. */
  error: string | null;
  rowRef: (element: HTMLDivElement | null) => void;
  triggerRef: (element: HTMLButtonElement | null) => void;
  onSelect: (project: string) => void;
  onMenu: (at: ProjectMenuAt) => void;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const age = shortAge(summary.smt, now, t);
  const title = [
    summary.displayName,
    place,
    pinnedMark ? t("rail.pinned") : null,
    summary.attentionCount ? t("rail.rowNeedsYou", { count: summary.attentionCount }) : null,
    summary.liveCount ? t("rail.rowWorking", { count: summary.liveCount }) : null,
    t("rail.rowConversations", { count: summary.conversations }),
    age ? t("rail.rowUpdated", { age }) : null,
  ].filter(Boolean).join(" · ");
  const actionsLabel = t("rail.row.actions", { name: place ? `${summary.displayName}, ${place}` : summary.displayName });
  /* A row at rest carries no control, selected or not (docs/design/project-rail-context-menu/README.md).
     The ⋯ stands where the age stands: on the desktop it shows while the pointer is on the row, the
     keyboard is on it or its menu is open, and the age steps aside for exactly as long. */
  const ageClass = isMobile ? "opacity-0" : menuOpen ? "opacity-0" : "group-hover:opacity-0 group-has-[[data-rail-row-menu]:focus-visible]:opacity-0";
  return (
    <div
      ref={rowRef}
      data-flip-key={summary.project}
      data-rail-row={summary.project}
      className="group relative"
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu({ from: "pointer", x: event.clientX });
      }}
    >
      <button
        type="button"
        data-rail-project={summary.project}
        title={title}
        aria-current={active ? "page" : undefined}
        onClick={() => onSelect(summary.project)}
        onKeyDown={(event) => {
          /* The keyboard's context-menu keys open the same menu beside the row. */
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            onMenu({ from: "keyboard" });
          }
        }}
        className={`mb-px block w-full rounded-[10px] border px-2.5 text-left ${FOCUS} ${isMobile ? "min-h-11" : ""} ${active ? "border-border bg-canvas" : `border-transparent hover:bg-canvas ${menuOpen ? "bg-canvas" : ""}`} ${summary.catalogOnly ? "opacity-70" : ""}`}
      >
        <span data-rail-name="" className={`my-1.5 line-clamp-2 text-[13px] leading-[18px] ${active ? "font-bold" : "font-semibold"} ${summary.catalogOnly ? "text-muted" : ""}`}>
          <span className="block break-words">
            <span className="float-right ml-1.5 flex h-[18px] items-center gap-1.5 font-normal">
              <MarkColumns needs={summary.attentionCount} live={summary.liveCount} {...columns} own />
              <span data-rail-slot="age" className={`${SLOT_AGE} ${ageClass}`}>{age}</span>
            </span>
            {pinnedMark ? <Crown data-rail-pinned-mark="" className="mr-1 inline h-3 w-3 -translate-y-px fill-crown text-crown" aria-hidden /> : null}
            {summary.displayName}
          </span>
        </span>
        {place ? <span data-rail-place="" className="-mt-1 mb-1.5 block break-words text-[11px] leading-[15px] text-muted">{place}</span> : null}
      </button>
      <button
        ref={triggerRef}
        type="button"
        data-rail-row-menu={summary.project}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={actionsLabel}
        title={actionsLabel}
        onClick={() => onMenu({ from: "trigger" })}
        className={`absolute right-1.5 flex items-center justify-center rounded-[7px] border border-border bg-card text-secondary transition-opacity motion-reduce:transition-none hover:text-primary focus-visible:opacity-100 ${FOCUS} ${
          isMobile ? "top-1/2 h-6 w-6 -translate-y-1/2" : `top-1 h-6 w-6 ${menuOpen ? "text-primary opacity-100" : "opacity-0 group-hover:opacity-100"}`
        }`}
      >
        <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
      </button>
      {error ? <p role="alert" data-rail-row-error="" className="px-2.5 pb-1 text-[11px] font-semibold text-danger">{error}</p> : null}
    </div>
  );
}

/**
 * The desktop rail header's one overflow menu (issue #1819), laid out as the
 * operator's mix of the header-menu variants (docs/design/header-menu.md):
 * `HeaderMenuPanel` draws it; this owns the trigger and the dismissal.
 */
export function RailHeaderMenu({ project }: { project: string | null }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    /* A page of the menu holds focus when it closes, so the keyboard comes back to ⋯. */
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    /* pointerdown, like the QR popover's own dismissal: the QR panel opens
       INSIDE this menu, so a click on it is a click inside and the menu stays. */
    const onDown = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  const close = useCallback(() => setOpen(false), []);
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        data-rail-menu=""
        aria-expanded={open}
        aria-haspopup="menu"
        title={t("rail.menu")}
        aria-label={t("rail.menu")}
        className={`${HEADER_SQUARE} ${open ? "bg-canvas text-primary" : ""}`}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
      </button>
      {open ? (
        <div
          data-rail-menu-panel=""
          className={`absolute right-0 top-[30px] ${Z.popover} w-[232px] rounded-[10px] border border-border bg-card p-1 shadow-2`}
        >
          <HeaderMenuPanel project={project} onClose={close} />
        </div>
      ) : null}
    </div>
  );
}

/**
 * Where this browser remembers whether the WHOLE rail is put away (issue
 * #1819). The Viewer owns the state, because it is the Viewer that must not
 * mount the rail at all while it is hidden; the key lives here beside the
 * footer's so the two rail choices are read from one place.
 */
export const RAIL_HIDDEN_STORAGE_KEY = "llv:rail-hidden:v1";

/** Where this browser remembers whether the rail's footer is folded away. */
export const RAIL_FOOTER_STORAGE_KEY = "llv:rail-footer:v1";

/** Where this browser remembers whether the system block shows every limit window. */
export const RAIL_FOOTER_DETAIL_STORAGE_KEY = "llv:rail-footer-detail:v1";

/* One screen's choice, kept in this browser's storage. The server and the first paint read the
   default, so hydration is identical; a browser that refuses the write keeps the choice for the page. */
const choiceListeners = new Set<() => void>();
const unsavedChoices = new Map<string, string>();
const subscribeToChoices = (notify: () => void) => {
  choiceListeners.add(notify);
  return () => { choiceListeners.delete(notify); };
};

function useStoredChoice(key: string, on: string, off: string): [boolean, () => void] {
  const value = useSyncExternalStore(
    subscribeToChoices,
    () => {
      try {
        return (unsavedChoices.get(key) ?? window.localStorage.getItem(key)) === on;
      } catch {
        return false; /* private mode: the default holds for this page */
      }
    },
    () => false,
  );
  const toggle = useCallback(() => {
    const next = value ? off : on;
    try {
      window.localStorage.setItem(key, next);
      unsavedChoices.delete(key);
    } catch {
      unsavedChoices.set(key, next); /* private mode: the choice holds for this page only */
    }
    for (const notify of choiceListeners) notify();
  }, [key, on, off, value]);
  return [value, toggle];
}

/**
 * The rail's system block — memory, the accounts with what is left of each,
 * Telegram — behind one control on its top edge (issue #1802).
 *
 * Folded, the row carries a short label and nothing else: no percentage, no
 * plan and no account name, because the reason to put it away is a stream
 * watching the screen. The blocks are UNMOUNTED rather than hidden, so their
 * polls stop with them, and the project list above takes the freed height by
 * itself.
 *
 * Open, it is one line per reading on the left edge the project names start
 * on. "Windows + priority" adds every limit window with its reset under its account,
 * and the choice is remembered (docs/design/sidebar-redesign.md).
 */
function RailFooter() {
  const { t } = useLocale();
  const [folded, toggleFold] = useStoredChoice(RAIL_FOOTER_STORAGE_KEY, "folded", "open");
  const [detail, toggleDetail] = useStoredChoice(RAIL_FOOTER_DETAIL_STORAGE_KEY, "full", "line");
  const density = detail ? "detail" : "line";
  /* The accounts screen opens from the account lines inside, so a request for it
     unfolds the block, whose lines claim the request as they mount. A rail that
     was hidden mounts after the request and finds it waiting. */
  const unfold = useRef(toggleFold);
  useEffect(() => { unfold.current = folded ? toggleFold : () => {}; });
  useEffect(() => {
    if (accountPanelRequestWaiting()) unfold.current();
    return onAccountPanelRequest(() => unfold.current());
  }, []);
  return (
    <div className="shrink-0" data-rail-footer={folded ? "folded" : "open"}>
      {/* A span, so the block's only <div> child is the readings: folded, no subtree is left under it. */}
      <span className="flex items-center border-t border-border">
        <button
          type="button"
          data-rail-footer-toggle=""
          aria-expanded={!folded}
          aria-label={t(folded ? "rail.footerShow" : "rail.footerHide")}
          title={t(folded ? "rail.footerShow" : "rail.footerHide")}
          onClick={toggleFold}
          className={`flex h-7 min-w-0 flex-1 items-center gap-1.5 pl-[19px] pr-2 text-left text-[11px] font-bold text-muted hover:bg-canvas ${FOCUS}`}
        >
          <span data-rail-label="">{t("rail.footerLabel")}</span>
          <ChevronRight className={`h-3 w-3 shrink-0 transition-transform ${folded ? "" : "rotate-90"}`} aria-hidden />
        </button>
        {folded ? null : (
          /* Names both the limit windows and service priority shown by the expanded footer. */
          <button
            type="button"
            data-rail-footer-detail=""
            aria-pressed={detail}
            title={t(detail ? "rail.footerCompactHint" : "rail.footerDetailHint")}
            onClick={toggleDetail}
            className={`mr-1.5 flex h-[22px] shrink-0 items-center rounded-[7px] border border-border px-1.5 text-[10.5px] font-semibold text-secondary hover:bg-canvas hover:text-primary ${FOCUS}`}
          >
            {t(detail ? "rail.footerCompact" : "rail.footerDetail")}
          </button>
        )}
      </span>
      {folded ? null : (
        <div data-rail-footer-body={density} className="pb-1">
          <ResourcesFooter density={density} />
          <LimitsFooter density={density} />
        </div>
      )}
    </div>
  );
}

export type CreateDraft = "none" | "name" | "taken";

/** The rail's create form, also the setup guide's "New project" step
    (#2166 §3.2): the same form and the same `/api/projects/create`.

    The name is the only required field (docs/design/create-project-by-name.md):
    the server picks, creates and binds the folder. Binding a folder that
    already exists stays one tap away, collapsed, and only for the owner —
    a project root becomes a read root, so a member never gets the picker. */
export function CreateProjectForm({
  onCreate,
  onCreated,
  onCancel,
  className = "mx-2.5 mb-1 rounded-[10px] border border-border bg-canvas/60 p-2",
  cancellable = true,
  actionRef,
  onDraftChange,
}: {
  onCreate: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
  /** The new project's key, with the name and folder it was created with; the
      folder is null when an existing project without a known folder was opened. */
  onCreated: (project: string, created: { name: string; root: string | null }) => void;
  onCancel: () => void;
  /** Where the form sits and its frame: the rail insets and frames it; the
      guide's step already frames it. */
  className?: string;
  /** The guide's form with nothing else to pick has no Cancel. */
  cancellable?: boolean;
  /** Filled with the form's main action: create the project, or open the
      project that already carries the name. The guide's Continue presses it;
      the promise says whether the form ended with a project selected. */
  actionRef?: MutableRefObject<(() => Promise<boolean>) | null>;
  /** What the form holds, for a host whose own button should act on it: a
      typed name, or a name another project already carries. */
  onDraftChange?: (draft: CreateDraft) => void;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const target = useCreateTarget();
  const [name, setName] = useState("");
  /* Once the operator has written a name it is theirs; until then the chosen
     directory names the project (issue #1223). Clearing the field hands the
     default back. */
  const [nameEdited, setNameEdited] = useState(false);
  /* The collapsed secondary path: an existing folder to bind. Closed, the
     picker is not drawn and its suggestions are not requested. */
  const [existingOpen, setExistingOpen] = useState(false);
  const [root, setRoot] = useState("");
  const [openSignal, setOpenSignal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /* DUPLICATE_NAME: the project that already carries this name, offered as «Open it». */
  const [twin, setTwin] = useState<{ project: string; name: string; root: string | null } | null>(null);
  /* Set on a MISSING_DIRECTORY refusal: the error line turns into a notice
     and the mkdir-and-create action renders below it (issue #1122). */
  const [offerCreateRoot, setOfferCreateRoot] = useState(false);
  const [busy, setBusy] = useState(false);

  const { dirs, wsl, setQuery: setSuggestQuery, onQueryChange } = useDirectorySuggestions(existingOpen);

  const chooseRoot = (next: string) => {
    setRoot(next);
    setOfferCreateRoot(false);
    setError(null);
    if (nameEdited) return;
    const { tail } = splitDirectoryPath(next);
    if (tail && tail !== "/") setName(tail);
  };

  const toggleExisting = () => {
    setError(null);
    setTwin(null);
    setOfferCreateRoot(false);
    if (existingOpen) {
      setRoot("");
      setSuggestQuery("");
    }
    setExistingOpen(!existingOpen);
  };

  /**
   * The refusal about a root that was never made absolute (RELATIVE_ROOT). It
   * says what is missing and then answers with the completion rather than with
   * a rejection (issue #1223).
   *
   * It does not keep what was refused. The picker puts the value it holds at
   * the head of its list, highlighted and badged "current", so leaving it there
   * would open the completion on the very input the completion exists to
   * replace; and the suggestions go back to the browse, since a query narrowed
   * to what was just refused opens the list on nothing.
   */
  const askForADirectory = () => {
    setRoot("");
    setOfferCreateRoot(false);
    setError(t("rail.relativeRoot"));
    setSuggestQuery("");
    setOpenSignal((value) => value + 1);
  };
  const inputClass = `w-full rounded-[9px] border border-border bg-canvas px-2.5 text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
    isMobile ? "min-h-11" : "py-1.5"
  }`;
  const openTwin = () => {
    if (twin) onCreated(twin.project, { name: twin.name, root: twin.root });
  };
  const submit = async (createRoot = false): Promise<boolean> => {
    if (busy) return false;
    /* A taken name only opens its project; creating again would be refused. */
    if (twin) {
      openTwin();
      return true;
    }
    if (!name.trim()) {
      setError(t("rail.invalidName"));
      return false;
    }
    /* An opened section with nothing chosen still creates by name. */
    const chosenRoot = existingOpen && !target.member ? root.trim() : "";
    setBusy(true);
    setError(null);
    setTwin(null);
    setOfferCreateRoot(false);
    const options: CreateProjectRequestOptions = {
      ...(createRoot && chosenRoot ? { createRoot: true } : {}),
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    };
    const outcome = await onCreate(name.trim(), chosenRoot || null, Object.keys(options).length ? options : undefined);
    setBusy(false);
    if (outcome.ok) {
      onCreated(outcome.project, { name: name.trim(), root: outcome.root ?? (chosenRoot || null) });
      return true;
    }
    if (outcome.code === "MISSING_DIRECTORY") {
      /* An absent directory is recoverable, and says so in the same words the
         pipeline preflight uses for it (issue #1223) — the two surfaces no
         longer disagree about whether this is fatal. */
      setOfferCreateRoot(true);
      setError(t("rail.missingRoot", { path: chosenRoot }));
      return false;
    }
    if (outcome.code === "RELATIVE_ROOT") {
      askForADirectory();
      return false;
    }
    if (outcome.code === "DUPLICATE_NAME" && outcome.project) {
      setTwin({ project: outcome.project, name: outcome.displayName ?? name.trim(), root: outcome.root ?? null });
    }
    if (outcome.code === "PARENT_IN_REPOSITORY" && !target.member) {
      /* The default folder cannot hold a project; the way out is the section. */
      setExistingOpen(true);
    }
    setError(createErrorText(t, outcome, name, target.member));
    return false;
  };
  const buttonClass = `rounded-[9px] border border-border bg-card text-[12px] font-semibold hover:bg-canvas ${FOCUS} disabled:opacity-60 ${
    isMobile ? "min-h-11" : "py-1.5"
  }`;
  const filledClass = `rounded-[9px] bg-brand text-[12px] font-semibold text-on-brand hover:opacity-90 ${FOCUS} disabled:opacity-60 ${
    isMobile ? "min-h-11" : "py-1.5"
  }`;
  const draft: CreateDraft = twin ? "taken" : name.trim() ? "name" : "none";
  useEffect(() => {
    onDraftChange?.(draft);
    return () => onDraftChange?.("none");
  }, [draft, onDraftChange]);
  useEffect(() => {
    if (!actionRef) return;
    actionRef.current = () => submit();
    return () => {
      actionRef.current = null;
    };
  });
  return (
    <form
      data-create-project-form=""
      className={`${className} flex flex-col gap-1.5`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <input
        className={inputClass}
        placeholder={t("rail.newProjectName")}
        aria-label={t("rail.newProjectName")}
        value={name}
        maxLength={80}
        readOnly={busy}
        autoFocus
        onChange={(event) => {
          setName(event.target.value);
          setNameEdited(Boolean(event.target.value.trim()));
          setTwin(null);
          setError(null);
        }}
      />
      {/* No line promises a folder while a refusal or a taken name says there
          will be none. */}
      {error || twin || existingOpen ? null : <FolderPreview name={name} />}
      <WorkspaceChoice target={target} className={`${inputClass} bg-canvas`} labelClass="px-0.5 text-[11px] font-semibold text-muted" />
      {/* Above the picker, because the popup drops out of the trigger and
          covers everything under it — and two of these refusals open that popup
          in the same commit that sets the message, so underneath it the
          explanation was drawn and immediately hidden (issue #1223). */}
      {error ? (
        <div role="alert" className={`px-0.5 text-[11px] font-semibold ${offerCreateRoot ? "text-warning" : "text-danger"}`}>{error}</div>
      ) : null}
      {existingOpen && !target.member ? (
        <DirectoryPicker
          id="rail-create-root"
          value={root}
          dirs={dirs}
          disabled={busy}
          ariaLabel={t("rail.newProjectRoot")}
          openSignal={openSignal}
          wsl={wsl}
          onQueryChange={onQueryChange}
          onChange={chooseRoot}
        />
      ) : null}
      {/* Under the open section the line sits with the picker and names what
          is empty: no folder chosen still creates the new one. */}
      {existingOpen && !target.member && !(error || twin || root.trim()) ? <FolderPreview name={name} optional /> : null}
      {offerCreateRoot ? (
        <button type="button" disabled={busy} className={`w-full ${buttonClass}`} onClick={() => void submit(true)}>
          {t("rail.createRootAndProject")}
        </button>
      ) : null}
      <div className="flex gap-1.5">
        {/* A taken name puts «Open it» where Create stood, so Cancel keeps its place beside it. */}
        {twin ? (
          <button type="button" data-create-open-existing="" className={`flex-1 ${filledClass}`} onClick={openTwin}>
            {t("rail.openExisting")}
          </button>
        ) : (
          <button type="submit" disabled={busy} className={`flex-1 ${buttonClass}`}>
            {busy ? t("rail.creating") : t("rail.create")}
          </button>
        )}
        {cancellable ? (
          <button
            type="button"
            className={`rounded-[9px] px-2.5 text-[12px] font-semibold text-muted hover:bg-canvas ${FOCUS} ${
              isMobile ? "min-h-11" : "py-1.5"
            }`}
            onClick={onCancel}
          >
            {t("common.cancel")}
          </button>
        ) : null}
      </div>
      {target.member ? null : (
        <button
          type="button"
          data-create-existing-toggle=""
          aria-expanded={existingOpen}
          disabled={busy}
          className={`self-start rounded-[7px] px-0.5 text-left text-[11px] font-semibold text-muted underline-offset-2 hover:text-primary hover:underline disabled:opacity-60 ${FOCUS} ${
            isMobile ? "min-h-11" : "py-0.5"
          }`}
          onClick={toggleExisting}
        >
          {existingOpen ? t("rail.useNewFolder") : t("rail.useExistingFolder")}
        </button>
      )}
    </form>
  );
}
