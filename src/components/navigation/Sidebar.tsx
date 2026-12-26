"use client";

import { LayoutGrid, PanelLeft, Plus } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { PRODUCT_NAME } from "@/lib/brand";
import { useLocale } from "@/lib/i18n";

import { DelegatusMark } from "../brand/BrandMark";
import { RoleAvatar } from "../brand/RoleAvatar";
import { SidebarMenu } from "../headerMenu/SidebarMenu";
import { OVERVIEW, projectKey } from "../projectModel";
import { ProjectList, type ProjectListProps } from "./ProjectList";
import { StateDot } from "./StateDot";
import { useOwnerReadsWithheld } from "../team/teamClient";
import { SystemBlock } from "./SystemBlock";
import { useSidebarProjects, type SidebarProjectsInput } from "./useSidebarProjects";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const EMPTY: ReadonlySet<string> = new Set();

export interface SidebarProps extends Pick<ProjectListProps, "selected" | "loaded" | "now" | "fleet" | "workspace" | "actions" | "onSelect" | "onToggleCrown" | "onCreateProject">, SidebarProjectsInput {
  archivedProjects: ReadonlySet<string>;
  crownedProjects?: ReadonlySet<string>;
  catalogFailures?: number;
  /** The Legatus screen is the one on show. */
  legatusSelected: boolean;
  onOpenLegatus: () => void;
  /** The New agent window is open. */
  newAgentOpen: boolean;
  onNewAgent: () => void;
  onHide: () => void;
}

/** The desktop's left panel (docs/design/navigation-rewrite/README.md): where the operator goes, what waits there and what the machine has left. */
export function Sidebar({ files, projectCatalog, projectDisplayNames, pipelines, workflows, archivedProjects, crownedProjects = EMPTY, projectCwds, catalogFailures = 0, legatusSelected, onOpenLegatus, newAgentOpen, onNewAgent, onHide, ...list }: SidebarProps) {
  const { t } = useLocale();
  const member = useOwnerReadsWithheld();
  const { fleet, selected, now, onSelect } = list;
  const { summaries, places, roots } = useSidebarProjects({ files, now, workflows, projectCatalog, pipelines, projectDisplayNames, projectCwds, fleet });
  const [creating, setCreating] = useState(false);
  /* While a window of the sidebar is open, the one filled button on the screen is the window's. */
  const windowOpen = newAgentOpen || creating;
  const busy = useMemo(() => new Set(files.filter((file) => file.proc === "running" || file.activity === "live").map((file) => projectKey(file))), [files]);
  return (
    <aside data-project-rail="" className="flex w-[240px] shrink-0 flex-col border-r border-border bg-card">
      <header className="flex h-11 shrink-0 items-center gap-2 pl-4 pr-2">
        <DelegatusMark size={20} />
        <span className="min-w-0 flex-1 text-body font-bold" data-rail-brand="">{PRODUCT_NAME}</span>
        <span className="flex">
          <SidebarMenu project={selected === OVERVIEW ? null : selected} />
          <button type="button" data-rail-hide="" title={t("nav.hide")} aria-label={t("nav.hide")} onClick={() => {
            onHide();
            /* The control that brings it back takes the focus, so the keyboard is not sent to the top of the page. */
            requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-rail-restore]")?.focus());
          }} className={`grid h-7 w-7 shrink-0 place-items-center rounded-control text-muted hover:bg-canvas hover:text-primary ${FOCUS}`}>
            <PanelLeft className="h-4 w-4" aria-hidden />
          </button>
        </span>
      </header>
      <div className="shrink-0 px-2 pb-2">
        <button
          type="button"
          data-rail-new-agent=""
          aria-haspopup="dialog"
          aria-expanded={newAgentOpen}
          onClick={onNewAgent}
          className={`flex h-8 w-full items-center justify-center gap-1.5 rounded-control border text-ui font-semibold ${windowOpen ? "border-border bg-canvas text-secondary" : "border-transparent bg-brand text-on-brand hover:opacity-90"} ${FOCUS}`}
        >
          <Plus className="h-3.5 w-3.5" aria-hidden />
          {t("nav.newAgent")}
        </button>
      </div>
      <div className="flex shrink-0 flex-col px-2 pb-1">
        <NavRow marker="data-rail-overview" icon={<LayoutGrid className="h-4 w-4 text-muted" aria-hidden />} label={t("nav.overview")} active={selected === OVERVIEW && !legatusSelected} onClick={() => onSelect(OVERVIEW)} />
        <NavRow
          marker="data-rail-legatus"
          icon={<RoleAvatar role="legatus" size={18} />}
          label={t("legatus.rail.row")}
          active={legatusSelected}
          onClick={onOpenLegatus}
          end={fleet.forms ? (
            <span data-rail-needs="" className="flex shrink-0 items-center gap-1.5 text-ui tabular-nums text-warning" title={t("nav.formsWaitForYou", { count: fleet.forms })}>
              <StateDot tone="form" />
              <span aria-hidden data-rail-count="">{fleet.forms}</span>
              <span className="sr-only">{t("nav.formsWaitForYou", { count: fleet.forms })}</span>
            </span>
          ) : null}
        />
      </div>
      {/* The list and the block share this height; the block takes less than half of it. */}
      <div className="flex min-h-0 flex-1 flex-col">
        <ProjectList {...list} creating={creating} setCreating={setCreating} summaries={summaries} places={places} roots={roots} busy={busy} archived={archivedProjects} crowned={crownedProjects} catalogFailures={catalogFailures} />
        {!member && <SystemBlock />}
      </div>
    </aside>
  );
}

function NavRow({ marker, icon, label, active, onClick, end }: { marker: string; icon: ReactNode; label: string; active: boolean; onClick: () => void; end?: ReactNode }) {
  return (
    <button
      type="button"
      {...{ [marker]: "" }}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={`flex h-7 items-center gap-2 rounded-control px-2 text-left text-body ${active ? "bg-canvas font-semibold" : "font-medium hover:bg-canvas"} ${FOCUS}`}
    >
      <span className="grid w-[18px] shrink-0 place-items-center">{icon}</span>
      <span className="min-w-0 flex-1">{label}</span>
      {end}
    </button>
  );
}
