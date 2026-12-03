"use client";

import { Check, ChevronDown } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { KanbanMenu } from "@/components/kanban/kanbanMenus";
import { MobileSheet, MobileSheetRow } from "@/components/mobile/MobileSheet";
import { SELECT_RECIPE, SELECT_RECIPE_ROOMY } from "@/components/ui/Select";
import { useLocale } from "@/lib/i18n";

/* Where the new agent starts (docs/design/new-agent-window): the one line above
   the question. With nothing picked the control asks for a project and the
   words beside it say where the agent starts otherwise; a picked project is
   named, and the list's first row goes back to the home folder. */

export interface NewAgentProject { project: string; name: string }

export interface ProjectLineProps {
  project: string;
  /** The picked project's name. */
  name: string;
  /** Whether an agent may start in the home folder. */
  home: boolean;
  projects: readonly NewAgentProject[];
  phone: boolean;
  onPick: (project: string) => void;
  /** The phone's list is a sheet of the screen's shell. */
  onOpenSheet: () => void;
}

export function ProjectLine({ project, name, home, projects, phone, onPick, onOpenSheet }: ProjectLineProps) {
  const { t } = useLocale();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const close = useCallback((refocus: boolean) => {
    setAnchor(null);
    if (refocus) queueMicrotask(() => buttonRef.current?.focus());
  }, []);
  const face = (
    <>
      <span className="min-w-0 truncate">{project ? name : t("newAgent.choose")}</span>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
    </>
  );
  const weight = project ? "font-semibold" : "";
  /* A long name gives way; the words that ask for a project do not. */
  const hold = project ? "" : "shrink-0";
  return (
    <div data-new-agent-project={project || "none"} className="flex min-w-0 items-center gap-2 text-ui">
      {project ? <span className="shrink-0 text-secondary">{t("newAgent.project")}</span> : null}
      <button
        ref={buttonRef}
        type="button"
        data-new-agent-project-open=""
        aria-haspopup={phone ? "dialog" : "menu"}
        aria-expanded={Boolean(anchor)}
        aria-label={project ? `${t("newAgent.picker")}: ${name}` : t("newAgent.choose")}
        onClick={() => (phone ? onOpenSheet() : setAnchor(anchor ? null : buttonRef.current))}
        className={phone
          ? `inline-flex h-11 min-w-11 ${hold} items-center rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40`
          : `${SELECT_RECIPE} inline-flex items-center gap-1 ${weight} ${hold} hover:border-accent/45`}
      >
        {/* A 44 px target around the 32 px face, as the composer's own controls have it on the phone. */}
        {phone ? <span className={`${SELECT_RECIPE_ROOMY} inline-flex max-w-full items-center gap-1 ${weight}`}>{face}</span> : face}
      </button>
      {!project && home ? <span data-new-agent-home-default="" className="min-w-0 text-label text-secondary">{t("newAgent.homeDefault")}</span> : null}
      {anchor ? createPortal(
        <KanbanMenu
          anchor={anchor}
          label={t("newAgent.picker")}
          within={anchor.closest<HTMLElement>("[data-agent-window-frame]")}
          onClose={close}
          items={projectChoices(projects, home, t("newAgent.home")).map((choice) => ({
            type: "radio" as const, id: choice.project || "home", label: choice.name, checked: choice.project === project, keepFocus: true, onSelect: () => onPick(choice.project),
          }))}
        />, anchor.closest(".kb") ?? document.body) : null}
    </div>
  );
}

/** The list, the home folder first where an agent may start in it. */
function projectChoices(projects: readonly NewAgentProject[], home: boolean, homeName: string): NewAgentProject[] {
  return home ? [{ project: "", name: homeName }, ...projects] : [...projects];
}

export function ProjectSheet({ project, home, projects, onPick, onClose }: Pick<ProjectLineProps, "project" | "home" | "projects" | "onPick"> & { onClose: () => void }) {
  const { t } = useLocale();
  return (
    <MobileSheet name="switch" title={t("newAgent.picker")} onClose={onClose}>
      {projectChoices(projects, home, t("newAgent.home")).map((choice) => (
        <MobileSheetRow
          key={choice.project}
          label={choice.name}
          checked={choice.project === project}
          attrs={{ "data-new-agent-choice": choice.project || "home" }}
          trailing={choice.project === project ? <Check className="h-[18px] w-[18px] text-accent" aria-hidden /> : null}
          onSelect={() => { onClose(); onPick(choice.project); }}
        />
      ))}
    </MobileSheet>
  );
}
