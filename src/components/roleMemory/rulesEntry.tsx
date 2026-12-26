"use client";

import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { roleNameById } from "@/components/builderCopy";
import { RulesWindow } from "@/components/onDemand/dialogs";
import { BAR_MENU_ROW } from "@/components/ProjectBar";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { StageLessonView } from "@/lib/memory/roleTypes";
import type { Pipeline, PipelineStageReportEntry } from "@/lib/pipelines/types";

import { useProjectRules } from "./projectRules";

/* What the board shows of role memory: the line under a stage report, the row
   on the ⋯, and the one host of the rules window (`LearnedRules.tsx`), which
   is downloaded when it is first opened. */

/* ---- the card's line, read once per project and shared by every card ---- */

type LessonsEntry = { at: number; lessons: StageLessonView[] | null; pending: Promise<void> | null; listeners: Set<() => void> };
const lessonsByProject = new Map<string, LessonsEntry>();
const LESSONS_FRESH_MS = 20_000;

function lessonsEntry(project: string): LessonsEntry {
  let entry = lessonsByProject.get(project);
  if (!entry) { entry = { at: 0, lessons: null, pending: null, listeners: new Set() }; lessonsByProject.set(project, entry); }
  return entry;
}

function refreshLessons(project: string, force = false): void {
  const entry = lessonsEntry(project);
  if (entry.pending || (!force && Date.now() - entry.at < LESSONS_FRESH_MS)) return;
  entry.pending = fetch(`/api/role-memory/lessons?project=${encodeURIComponent(project)}`, { cache: "no-store" })
    .then(async (response) => {
      if (!response.ok) throw Error();
      const body = await response.json() as { lessons?: StageLessonView[] };
      entry.lessons = Array.isArray(body.lessons) ? body.lessons : [];
    })
    .catch(() => { /* A card keeps its last reading; the line is a projection and never blocks the card. */ })
    .finally(() => { entry.at = Date.now(); entry.pending = null; for (const listener of entry.listeners) listener(); });
}

function useStageLessons(project: string): StageLessonView[] | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    const entry = lessonsEntry(project);
    const listener = () => setTick((n) => n + 1);
    entry.listeners.add(listener);
    refreshLessons(project);
    const timer = setInterval(() => refreshLessons(project), LESSONS_FRESH_MS);
    return () => { entry.listeners.delete(listener); clearInterval(timer); };
  }, [project]);
  return lessonsByProject.get(project)?.lessons ?? null;
}

function targetName(t: TFunction, rule: StageLessonView["rules"][number]): string {
  if (rule.scope === "project") return t("roleMemory.target.project");
  if (rule.scope === "machine") return t("roleMemory.target.machine");
  return roleNameById(t, rule.roleId ?? "");
}

/** One line under a stage report: what the stage left, or that it left none once its turn ended. Clean stages draw nothing. */
export function StageLessonLine({ pipeline, entry }: { pipeline: Pipeline; entry: Pick<PipelineStageReportEntry, "stageId" | "attempt"> }) {
  const { t } = useLocale();
  const lessons = useStageLessons(pipeline.project);
  const lesson = lessons?.find((item) => item.pipelineId === pipeline.id && item.stageId === entry.stageId && item.attempt === entry.attempt);
  if (!lesson) return null;
  const attempt = pipeline.runs.find((run) => run.stageId === entry.stageId)?.attempts.find((candidate) => candidate.n === entry.attempt);
  if (!lesson.rules.length) {
    if (!attempt?.completedAt) return null;
    return <p className="stage-lesson" data-stage-lesson="none" title={lesson.none ?? undefined}>{t("roleMemory.line.none")}</p>;
  }
  const targets = [...new Set(lesson.rules.map((rule) => targetName(t, rule)))].join(", ");
  return (
    <button type="button" className="stage-lesson" data-stage-lesson={lesson.rules.length} onClick={(event) => { event.stopPropagation(); openRulesWindow(pipeline.project, lesson.rules[0]!.id); }}>
      <span className="head"><SparkGlyph />{t(lesson.rewrote ? "roleMemory.line.rewrote" : "roleMemory.line.left", { count: lesson.rules.length, targets })}</span>
      <span className="rule">“{lesson.rules[0]!.rule}”</span>
    </button>
  );
}

export function SparkGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3M3.4 3.4l1.8 1.8M10.8 10.8l1.8 1.8M3.4 12.6l1.8-1.8M10.8 5.2l1.8-1.8" />
    </svg>
  );
}

/* ---- the rules window's host ---- */

const OPEN_EVENT = "delegatus:open-learned-rules";

/** Opens the rules window through its one host, so it outlives the menu or card it was opened from. */
export function openRulesWindow(project: string, focusRule?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { project, focusRule } }));
}

/** Mounted once beside the Viewer's other hosts. */
export function LearnedRulesWindowHost({ projectNames }: { projectNames?: Readonly<Record<string, string>> }) {
  const [request, setRequest] = useState<{ project: string; focusRule?: string } | null>(null);
  useEffect(() => {
    const open = (event: Event) => setRequest((event as CustomEvent<{ project: string; focusRule?: string }>).detail);
    window.addEventListener(OPEN_EVENT, open);
    return () => window.removeEventListener(OPEN_EVENT, open);
  }, []);
  const close = useCallback(() => setRequest(null), []);
  return request ? <RulesWindow key={`${request.project}/${request.focusRule ?? ""}`} project={request.project} focusRule={request.focusRule} projectNames={projectNames} onClose={close} /> : null;
}

/* ---- the way in ---- */

/** One row that opens the window: on the board's ⋯, drawn like the rows beside it, and among the phone's project rules, drawn like the switches there. No switch: memory is always on. */
export function LearnedRulesRow({ project, size, onOpened }: { project: string | null; size: "menu" | "sheet"; onOpened?: () => void }) {
  const { t } = useLocale();
  const { reading: view } = useProjectRules(project);
  if (!project) return null;
  /* Every rule of the project, whatever its kind or role: the window's level list and headings add up to it. */
  const total = view?.scopes.reduce((sum, scope) => sum + scope.activeCount, 0) ?? 0;
  const count = t("roleMemory.total", { count: total });
  const open = () => { openRulesWindow(project); onOpened?.(); };
  if (size === "sheet") {
    return (
      <button type="button" data-learned-rules-open="" onClick={open}
        className="flex w-full flex-col gap-0.5 px-4 py-1 text-left active:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
        <span className="flex min-h-11 w-full items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-body font-semibold text-primary">{t("roleMemory.row")}</span>
          <ChevronRight className="h-[15px] w-[15px] shrink-0 text-muted" aria-hidden />
        </span>
        <span data-learned-rules-count="" className="text-[11px] leading-snug text-muted">{count}</span>
      </button>
    );
  }
  return (
    <button type="button" data-learned-rules-open="" onClick={open} className={BAR_MENU_ROW}>
      <SparkGlyph size={15} />
      <span className="min-w-0 flex-1 truncate">{t("roleMemory.row")}</span>
      <span data-learned-rules-count="" className="shrink-0 text-[11px] font-normal tabular-nums text-muted">{count}</span>
      <ChevronRight className="h-[15px] w-[15px] shrink-0 text-muted" aria-hidden />
    </button>
  );
}
