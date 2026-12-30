"use client";

import { Bot, EyeOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { useIsMobile } from "@/hooks/useIsMobile";
import { reachLineText, useServerReach } from "@/hooks/serverReach";
import { cachedProjectName } from "@/lib/client/projectNameCache";
import { isOpaqueProjectKey, projectDisplayName, projectNamesakePlaces, projectTitle } from "@/lib/displayNames";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { useLocale } from "@/lib/i18n";
import type { ReviewGroup as Flow } from "@/components/flows/reviewGroup";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";
import type { Pipeline } from "@/lib/pipelines/types";
import type { Workflow } from "@/lib/workflows/types";

import { CatalogFailureNotice } from "./CatalogFailureNotice";
import { FolderPlus } from "./icons";
import { HeaderMenuSheet } from "./headerMenu/HeaderMenu";
import type { MobileMenuEntry } from "./mobile/MobileMenuSheet";
import { openOnboarding } from "./onboarding/useOnboarding";
import { StartSchematic } from "./onboarding/TourSchematics";
import { useSeatConversations } from "./orchestrator/useOrchestratorSeat";
import { MobileAccountsScreen, MobileBarTitle, MobileShell, type MobileShellHost } from "./mobile/MobileShell";
import { topScreen, useMobileNav, useMobileNavStore, type MobileSheetName } from "./mobile/mobileNav";
import { OverviewKanban, type OverviewPhoneDoors } from "./OverviewKanban";
import { buildProjectSummaries } from "./projectModel";
import type { WorkspaceRailState } from "./team/WorkspaceSwitch";
import { workspaceScope } from "./team/workspaceFilter";
import { Overview, OverviewBar } from "./navigation/Overview";
import { projectRoots } from "./navigation/useSidebarProjects";
import { OverviewColumnsSkeleton } from "./navigation/OverviewSkeleton";
import type { Fleet } from "./navigation/fleet";
import type { OverviewTarget } from "./navigation/useOverviewWork";
import { OVERVIEW } from "@/lib/client/projectNameCache";
import { PhoneKanbanSkeleton } from "./skeletons";
import { attentionEntryProject, needsYouHolds, type MobileAttentionEntry } from "./attention/attentionQueue";

interface Props {
  files: FileEntry[];
  projectCatalog: ProjectCatalogEntry[];
  projectDisplayNames?: Readonly<Record<string, string>>;
  pipelines: Pipeline[];
  /** Active workflows: their stamped projects get a card even without files. */
  workflows: Workflow[];
  /** Shelved projects: their cards stay off the board until unarchived or live again. */
  archivedProjects: ReadonlySet<string>;
  /** Every stored task the Viewer polls, for every project (#1820). The board
      below takes them as one payload; nothing here fetches per project. */
  tasks?: readonly BoardTask[];
  /** The review flows the Viewer already resolved. */
  flows?: Flow[];
  /** Whether the scan has settled; the board holds a skeleton until it has. */
  loaded?: boolean;
  /** The rows are a restored earlier answer, not yet confirmed (#2071): the
      board draws them, and the first run still waits for `loaded`. */
  cached?: boolean;
  /** Whether a screen stacked over the phone's Overview that no project draws
      is truly unplaceable: the answer that names every task, lane and
      conversation is in, and no link is still resolving. Until then a stack
      restored by a reload (#2105) is only waiting for its data. */
  placesKnown?: boolean;
  /** Attention clock owned by Viewer — keeps summary badges in step with the queue. */
  now: number;
  /** The one count of forms, working agents and stops (`navigation/fleet.ts`), the sidebar's own. */
  fleet: Fleet;
  /** Everything that waits, in every project: the desktop's first column draws its forms. */
  waits?: readonly MobileAttentionEntry[];
  /** Each project's folder, which tells namesakes apart in the search. */
  projectCwds?: Readonly<Record<string, string>>;
  /** Consecutive `/api/files` failures (issue #696). Above zero the board is
      showing an unconfirmed catalog, so the idle empty-state copy is a lie. */
  catalogFailures?: number;
  onSelectProject: (project: string) => void;
  /** Opens the global message search (issue #1054) from the phone's bar. */
  onOpenSearch?: () => void;
  /** Every message with what the desktop's field asked. */
  onSearchMessages?: (query: string) => void;
  /** A card, a stop or a found task of the desktop's Overview: its board, with it in view. */
  onOpenWork?: (target: OverviewTarget) => void;
  /** A message the desktop's field found: its conversation. */
  onOpenMessage?: (transcriptPath: string) => void;
  /** The phone shell's host (mobile v2 lane 1): the queue count for the bar's
      badge, the arrival for the banner slot and the sheets the Viewer owns.
      Absent on the desktop. */
  mobileShell?: MobileShellHost | null;
  /** The Viewer's half of a conversation a card opens on the phone (#2098):
      it pushes the conversation's screen over the Overview and puts the
      conversation on its own project's board, which draws that screen. */
  onOpenConversation?: (file: FileEntry) => void;
  /** A team install's workspaces (docs/design/workspaces.md §13.4): the board
      shows the chosen workspace's projects. Absent, it shows them all. */
  workspace?: WorkspaceRailState;
  /** A standing alarm that belongs to no one project (Legatus's own recovery):
      drawn above the board, as every project board draws it. */
  boardAlarm?: ReactNode;
}

const NO_TASKS: readonly BoardTask[] = [];
const NO_FLOWS: Flow[] = [];
const NO_WAITS: readonly MobileAttentionEntry[] = [];

/**
 * The Overview (#1820): every project's live work. This page decides which
 * projects are on show and owns the states with no board to draw: the first
 * run, an empty workspace, loading and an unreachable catalog. The desktop's
 * board is `navigation/Overview.tsx`; the phone keeps the phone kanban
 * (`OverviewKanban`).
 */
export function OverviewBoard({ files, projectCatalog, projectDisplayNames = {}, projectCwds, pipelines, workflows, archivedProjects, tasks = NO_TASKS, flows = NO_FLOWS, loaded = true, cached = false, placesKnown = loaded, now, fleet, waits = NO_WAITS, catalogFailures = 0, onSelectProject, onOpenSearch, onSearchMessages, onOpenWork, onOpenMessage, mobileShell = null, onOpenConversation, workspace, boardAlarm = null }: Props) {
  const { t, locale } = useLocale();
  const isMobile = useIsMobile();
  const mobileNav = useMobileNavStore();
  const mobileNavState = useMobileNav();
  /* A reconnect in progress with a board on screen is said quietly (#2071
     D7); the failure notice and the red line are for a long outage, or for
     an empty screen that has nothing else to say. */
  const reach = useServerReach();
  const reconnecting = reach.kind === "reconnecting";
  const degraded = catalogFailures > 0;
  const scope = useMemo(() => (workspace ? workspaceScope(workspace.view, workspace.chosen) : null), [workspace]);
  const everySummary = useMemo(
    () => buildProjectSummaries(files, now, workflows, projectCatalog, pipelines, projectDisplayNames, fleet.formsByProject, fleet.workingByProject),
    [files, now, workflows, projectCatalog, pipelines, projectDisplayNames, fleet],
  );
  const allSummaries = useMemo(() => (scope ? everySummary.filter((summary) => scope.has(summary.project)) : everySummary), [everySummary, scope]);
  /* The tasks of the projects shown; the board narrows them again by project. */
  const scopedTasks = useMemo(() => (scope ? tasks.filter((task) => scope.has(task.project)) : tasks), [tasks, scope]);
  const summaries = useMemo(
    () => allSummaries.filter((summary) => !archivedProjects.has(summary.project)),
    [allSummaries, archivedProjects],
  );
  /* The board's scope. Stable by membership, so a poll that returns the same
     projects never re-groups the whole file list. */
  const projects = useMemo(() => summaries.map((summary) => summary.project), [summaries]);
  /* The name the rail and the dashboard header show for the same project: the
     Viewer's own map first, the summary's derivation (a transcript's stamped
     `projectName`, the catalog, the key) after it. */
  const names = useMemo(
    () => Object.fromEntries(summaries.map((summary) => [
      summary.project,
      projectDisplayNames[summary.project] ? projectDisplayName(summary.project, projectDisplayNames[summary.project]) : summary.displayName,
    ] as const)),
    [summaries, projectDisplayNames],
  );

  /* What the desktop's board, its cards and its search call a project: the sidebar's name for it, never a raw key. */
  const nameOf = useMemo(() => new Map(everySummary.map((summary) => [summary.project, summary.displayName.trim()] as const)), [everySummary]);
  const displayName = useCallback((project: string) => {
    if (isLegatusProject(project)) return t("legatus.title");
    const named = nameOf.get(project);
    return projectTitle(project, named && !isOpaqueProjectKey(named) ? named : undefined, cachedProjectName(project)) ?? t("dash.projectUnnamed");
  }, [nameOf, t]);
  const findable = useMemo(() => everySummary.filter(({ project }) => !isLegatusProject(project)), [everySummary]);
  const places = useMemo(() => projectNamesakePlaces(findable, projectRoots(projectCatalog, projectCwds)), [findable, projectCatalog, projectCwds]);
  const boardProjects = useMemo(() => projects.filter((project) => !isLegatusProject(project)), [projects]);

  /* The phone's Overview is the phone kanban (#2098), and a card opens what
     a project's card opens: its task, its pipeline or its conversation, each
     a screen pushed over the Overview, so ‹ comes back to this column. The
     board tells the ⋯ menu how many tasks it is not drawing. */
  const [hiddenCount, setHiddenCount] = useState(0);
  /* The phone kanban is drawn once there are projects and an answer, the
     condition `OverviewKanban` holds its skeleton on; the Hidden tasks sheet
     is the board's, so its ⋯ row waits for it. */
  const boardDrawn = projects.length > 0 && (loaded || cached);
  /* A screen over the Overview is drawn by its own project's dashboard. One
     the Viewer cannot place (a task deleted while its screen sat in the
     history, reached again by Forward) leaves the Overview drawn under a
     stack that names it, and every later door would land above it and never
     show: the stack goes home instead. Nothing opened on purpose lands here
     before its data does: a task and a lane come from the payload the door
     was drawn from, and a conversation opened over the Overview carries its
     project from the open (`openOverOverview`), whether or not the poll has
     carried its file yet. A reload is the one arrival ahead of its data: the
     stack comes back from the entry before any answer names its projects, so
     it is judged only once the answer is in (#2105). */
  const stranded = isMobile && placesKnown && !["board", "accounts"].includes(topScreen(mobileNavState).kind);
  useEffect(() => {
    if (stranded) mobileNav.home();
  }, [stranded, mobileNav]);
  const phoneDoors = useMemo<OverviewPhoneDoors>(
    () => ({
      onOpenTask: (task) => mobileNav.push({ kind: "task", id: task.id }),
      onOpenPipeline: (pipeline) => mobileNav.push({ kind: "pipeline", id: pipeline.id }),
      onOpenConversation: (file) => (onOpenConversation ? onOpenConversation(file) : mobileNav.push({ kind: "chat", id: file.path })),
      onHiddenCount: setHiddenCount,
    }),
    [mobileNav, onOpenConversation],
  );

  /* Before any orchestrator exists on this install, the Overview leads with
     one (#2166 §3.5). "Exists" is the seat record's whole history, every
     project's active, pending and revoked seats: the band goes away for good
     with the first seat, as the phone's invitation does, and a read that has
     not answered (or failed) shows no band. */
  const seatRefs = useSeatConversations(projects.length > 0);
  const retired = seatRefs?.previous;
  const noSeatEver = seatRefs != null && retired != null
    && seatRefs.conversationIds.length === 0
    && seatRefs.paths.length === 0
    && retired.conversationIds.length === 0;

  /* Issue #696: a failed fetch and a genuinely empty installation must not
     render the same screen. While the catalog is unreachable the page states
     the failure and offers the recovery action; the first run is held back
     until a fetch succeeds. */
  const failure = degraded && !(reconnecting && projects.length) ? (
    <CatalogFailureNotice failures={catalogFailures} className={`shrink-0 px-3 ${projects.length ? "pt-2" : "mt-[12vh]"}`} />
  ) : null;
  /** What stands where there is no board to draw. */
  const nothing = scope && everySummary.length && !allSummaries.length ? (
    /* A workspace with nothing in it yet; the installation has projects,
       so this is no first run. */
    <div data-testid="overview-workspace-empty" className="mt-[14vh] px-4 text-center text-[12px] text-muted">{t("workspaces.page.empty")}</div>
  ) : degraded || allSummaries.length ? null : !loaded ? (
    /* Not answered yet (#2071): the shape of the board, never the first
       run, which is a claim that nothing exists. */
    isMobile ? <PhoneKanbanSkeleton project={OVERVIEW} seat={false} /> : <LoadingColumns />
  ) : (
    /* First run (issue #1162). A board with nothing on it used to state
       the fact and stop there; it now says where sessions come from and
       offers the one next step. The button steers the rail's existing
       create form rather than opening a second creation path.
       `allSummaries`, not the archived-filtered list: an installation
       whose only projects are shelved has had projects, and the header
       says so — «No projects yet» would contradict its own «1 archived»
       two rows above. */
    <div
      data-testid="overview-first-run"
      className="mt-[14vh] flex flex-col items-center gap-2.5 px-4 text-center"
    >
      <span className="text-[15px] font-bold text-primary">{t("overview.firstRunTitle")}</span>
      <span className="max-w-[440px] text-[12px] text-secondary">{t("overview.firstRunBody")}</span>
      <button
        type="button"
        data-testid="overview-create-project"
        className="inline-flex min-h-11 items-center gap-1.5 rounded-[10px] border border-accent/45 bg-card px-4 text-[13px] font-bold text-accent shadow-1 hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        /* The setup guide on its Project step (#2166 §3.5), whose form is
           the rail's own: the path goes on to the project's orchestrator. */
        onClick={() => openOnboarding("guide", "project")}
      >
        <FolderPlus className="h-4 w-4" aria-hidden /> {t("overview.firstRunCreate")}
      </button>
      <span className="max-w-[440px] text-[11.5px] text-muted">{t("overview.firstRunElsewhere")}</span>
      {/* #1876: the setup guide, for someone who closed it on the way in. */}
      <button
        type="button"
        data-testid="overview-setup-guide"
        className="inline-flex min-h-11 items-center text-[12px] font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
        onClick={() => openOnboarding("guide")}
      >
        {t("onboarding.overviewEntry")}
      </button>
    </div>
  );

  if (isMobile) {
    /* The phone (mobile v2 lane 1): the shell's bar with «Overview» as the
       title cell (it opens the project switcher), the badge, search and ⋯; the
       menu holds the hidden tasks (#2098, as a project's does), the
       header's entries (docs/design/header-menu.md). */
    const renderSheet = (name: MobileSheetName, close: () => void) => {
      if (name === "menu") {
        const entries: MobileMenuEntry[] = [
          ...(boardDrawn ? [
            {
              kind: "row" as const,
              key: "hidden",
              icon: <EyeOff className="h-[18px] w-[18px]" aria-hidden />,
              label: t("kanban.hiddenTitle"),
              trailing: hiddenCount ? String(hiddenCount) : undefined,
              opens: "hidden" as const,
              onSelect: () => mobileNav.openSheet("hidden"),
            },
          ] : []),
        ];
        /* The header's entries follow the hidden tasks; the overview has no project, so Settings holds no memory row. */
        return <HeaderMenuSheet title={t("rail.overview")} project={null} nav={mobileNav} board={entries} onClose={close} />;
      }
      return mobileShell?.renderSheet(name, close) ?? null;
    };
    if (topScreen(mobileNavState).kind === "accounts") return <MobileAccountsScreen host={mobileShell} renderSheet={renderSheet} />;
    return (
      <MobileShell
        screen="board"
        /* The board under the title is narrowed to live work, for good
           (#1820): the bar says so once, where a project names its state. */
        /* With workspaces, the line above names the one shown and takes the
           place of «working now»: the bar holds two lines. */
        title={<MobileBarTitle meta={cached && !loaded ? t("dash.updating") : projects.length && !mobileShell?.workspaceEyebrow ? t("mobile2.overview.workingNow") : undefined} eyebrow={mobileShell?.workspaceEyebrow}>{t("rail.overview")}</MobileBarTitle>}
        titleLabel={t("mobile2.bar.switchProject")}
        titleOpens={mobileShell ? "projects" : undefined}
        host={mobileShell}
        onOpenSearch={onOpenSearch}
        searchTestId="overview-search"
        renderSheet={renderSheet}
      >
        {boardAlarm}
        <div data-testid="overview-body" className="flex min-h-0 min-w-0 flex-1 flex-col">
          {failure}
          {projects.length > 0 && noSeatEver ? <OrchestratorBand phone /> : null}
          {projects.length ? (
            <OverviewKanban projects={projects} displayNames={names} files={files} tasks={scopedTasks} flows={flows} pipelines={pipelines} loaded={loaded || cached} phone={phoneDoors} />
          ) : nothing}
        </div>
      </MobileShell>
    );
  }

  /* The bar says how the server stands only while it does not answer as usual. */
  const note = reconnecting ? reachLineText(t, locale, reach) : degraded ? t("catalog.unreachable") : cached && !loaded ? t("dash.updating") : null;
  /* An open form is drawn even before the first project: its number stands beside Legatus. */
  const asked = waits.some((entry) => needsYouHolds(entry) && (!scope || scope.has(attentionEntryProject(entry))));
  const boardReady = (loaded || cached) && (boardProjects.length > 0 || asked);
  const lead = (
    <>
      {failure}
      {boardAlarm ? <div data-overview-board-alarm="" className="mx-4 mt-4 shrink-0 overflow-hidden rounded-surface border border-border">{boardAlarm}</div> : null}
      {projects.length > 0 && noSeatEver ? <OrchestratorBand phone={false} /> : null}
    </>
  );
  return (
    <div data-testid="overview-body" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {boardReady ? (
        <Overview projects={boardProjects} scope={scope} displayName={displayName} files={files} tasks={tasks} flows={flows} pipelines={pipelines} fleet={fleet} waits={waits} now={now}
          summaries={findable} places={places} archived={archivedProjects} note={note} lead={lead}
          onOpen={(target) => onOpenWork?.(target)} onOpenProject={onSelectProject} onOpenMessage={(path) => onOpenMessage?.(path)} onAllMessages={(query) => onSearchMessages?.(query)} />
      ) : <>
        <OverviewBar note={note} />
        {lead}
        {projects.length && !loaded && !cached ? <LoadingColumns /> : nothing}
      </>}
    </div>
  );
}

function LoadingColumns() {
  const { t } = useLocale();
  return (
    <div role="status" aria-busy="true" className="flex min-h-0 flex-1 flex-col">
      <span className="sr-only">{t("dash.loadingBoard")}</span>
      <OverviewColumnsSkeleton needs={t("overview.needs")} progress={t("overview.inProgress")} />
    </div>
  );
}

/**
 * The Overview's first-run band (#2166 §3.5), built from the setup guide's
 * "Start here" band: its schematic, one heading, the one sentence, and the one
 * filled button, which opens the guide on its orchestrator step. It has no
 * dismiss; it leaves when the first seat exists.
 *
 * One inset for the whole band (#2185): 12 px on every side, the schematic, the
 * text and the button 12 px apart. On the desktop it stands on the columns'
 * own left and right edges, 16 px under the bar; on the phone it sits above the tabs, the button under the text at full width
 * and 44 px tall.
 */
function OrchestratorBand({ phone }: { phone: boolean }) {
  const { t } = useLocale();
  return (
    <section
      data-overview-orchestrator-band=""
      aria-labelledby="overview-orchestrator-band-title"
      className={`flex shrink-0 gap-3 rounded-[12px] border border-accent/35 bg-accent-soft/40 p-3 ${phone ? "mx-3 mt-2 flex-col" : "mx-4 mt-4 items-center"}`}
    >
      {phone ? null : (
        <div className="h-[60px] w-24 shrink-0 overflow-hidden rounded-[8px] bg-sunken">
          <StartSchematic />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h2 id="overview-orchestrator-band-title" className="text-ui font-semibold text-primary">{t("overview.bandTitle")}</h2>
        <p className="text-ui leading-[1.45] text-secondary">{t("orchPanel.intro")}</p>
      </div>
      <button
        type="button"
        data-overview-orchestrator-create=""
        /* The guide at the first of Engines, Project and Orchestrator that
           is not done (#2166 §3.5): it ends on this orchestrator. */
        onClick={() => openOnboarding("guide")}
        className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-[8px] bg-brand px-4 text-ui font-semibold text-on-brand hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${phone ? "h-11" : "h-9"}`}
      >
        <Bot className="h-4 w-4" aria-hidden /> {t("overview.bandCreate")}
      </button>
    </section>
  );
}
