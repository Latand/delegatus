"use client";

import { Route, X } from "lucide-react";
import { useLayoutEffect, useRef } from "react";

import { useLocale, type MessageKey } from "@/lib/i18n";

import { isGuideRepository, ProjectStep, type GuideProject } from "./ProjectStep";

/**
 * What the menu row "Interface walk" says when the tour cannot start yet. It
 * never opens the setup guide in its place: it names what is missing and
 * offers the one action that supplies it, over whatever the page shows.
 *
 * - `project`: the Overview, where no project is open. The project choice is
 *   the guide's own rows ({@link ProjectStep}); with one project it is one
 *   button that opens it and goes on with the tour.
 * - `seat`: the project has no live orchestrator. "Create the orchestrator"
 *   leads to the project's own create draft.
 * - `unreadable`: the seat read failed. "Try again" reads it once more.
 *
 * Escape and the close button leave without starting anything.
 */
export type TourEntryKind = "project" | "seat" | "unreadable";

const BODY: Record<TourEntryKind, MessageKey> = {
  project: "onboarding.walk.entry.project",
  seat: "onboarding.walk.entry.seat",
  unreadable: "onboarding.walk.entry.unreadable",
};

const BUTTON = "inline-flex min-h-8 max-w-full items-center justify-center self-end rounded-[8px] px-4 py-1 text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:min-h-11";
const PRIMARY = `${BUTTON} bg-brand text-on-brand hover:bg-brand/90`;
const SECONDARY = `${BUTTON} border border-border bg-card text-primary hover:bg-sunken`;

export function TourEntry({ kind, projects, retrying, onClose, onOpenProject, onCreateOrchestrator, onRetry, onOpenGuide }: {
  kind: TourEntryKind;
  /** Every project the Viewer lists; only repositories are offered, as in the guide. */
  projects: readonly GuideProject[];
  retrying: boolean;
  onClose: () => void;
  onOpenProject: (project: GuideProject) => void;
  onCreateOrchestrator: () => void;
  onRetry: () => void;
  /** With no project to open at all, the guide is one press away; it opens only when pressed. */
  onOpenGuide: () => void;
}) {
  const { t } = useLocale();
  const panelRef = useRef<HTMLDialogElement>(null);
  const offered = projects.filter(isGuideRepository);

  // The browser makes the rest of the Viewer inert while the dialog is modal.
  useLayoutEffect(() => {
    const panel = panelRef.current!;
    panel.showModal();
    panel.querySelector<HTMLElement>("[data-walk-entry-actions] :is(button, input)")?.focus({ preventScroll: true });
    return () => panel.close();
  }, []);

  // A catalog update can remove the focused row or the whole picker.
  useLayoutEffect(() => {
    const panel = panelRef.current!;
    if (panel.contains(document.activeElement) && document.activeElement !== panel) return;
    panel.querySelector<HTMLElement>("[data-walk-entry-actions] :is(button, input)")?.focus({ preventScroll: true });
  });

  function dismiss() {
    panelRef.current?.close();
    onClose();
  }

  const titleId = "walk-entry-title";
  const body = kind === "project" && offered.length === 0 ? "onboarding.walk.entry.empty" : BODY[kind];
  const only = offered.length === 1 ? offered[0]! : null;
  return (
    <dialog
      ref={panelRef}
      aria-labelledby={titleId}
      aria-describedby="walk-entry-body"
      data-walk-entry={kind}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        } else if (event.key === "Tab") {
          const controls = event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled");
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }
      }}
      className="m-auto max-h-[calc(100dvh-24px)] w-[420px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-[12px] border border-border bg-raised p-4 text-primary shadow-2 backdrop:bg-black/40"
    >
      <div className="flex items-center gap-2">
        <span aria-hidden className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
          <Route className="h-3.5 w-3.5" />
        </span>
        <h3 id={titleId} className="min-w-0 flex-1 text-[14px] font-bold leading-snug text-primary">{t("onboarding.menu.walk")}</h3>
        <button
          type="button"
          data-walk-entry-close=""
          aria-label={t("onboarding.close")}
          onClick={dismiss}
          className="-my-1 -mr-2 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] text-muted hover:bg-sunken hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 max-sm:h-11 max-sm:w-11"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>
      <p id="walk-entry-body" data-walk-entry-body="" role="status" className="mt-2 text-body leading-[1.45] text-secondary">{t(body)}</p>
      <div data-walk-entry-actions="" className="mt-4 flex flex-col gap-2">
        {kind === "project" ? (
          only ? (
            <button type="button" data-walk-entry-open={only.project} className={PRIMARY} onClick={() => onOpenProject(only)}>
              <span className="[overflow-wrap:anywhere]">{t("onboarding.walk.entry.open", { name: only.name })}</span>
            </button>
          ) : offered.length > 1 ? (
            <ProjectStep projects={offered} chosen={null} onChoose={onOpenProject} />
          ) : (
            <button type="button" data-walk-entry-guide="" className={SECONDARY} onClick={onOpenGuide}>{t("onboarding.menu.guide")}</button>
          )
        ) : kind === "seat" ? (
          <button type="button" data-walk-entry-create="" className={PRIMARY} onClick={onCreateOrchestrator}>{t("onboarding.walk.entry.create")}</button>
        ) : (
          <button type="button" data-walk-entry-retry="" aria-disabled={retrying} aria-busy={retrying} className={PRIMARY} onClick={retrying ? undefined : onRetry}>{t("onboarding.retry")}</button>
        )}
      </div>
    </dialog>
  );
}
