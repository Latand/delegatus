"use client";

import { ChevronRight } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { roleNameById } from "@/components/builderCopy";
import { Z } from "@/components/layers";
import { BAR_MENU_ROW } from "@/components/ProjectBar";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { Pipeline, PipelineStageReportEntry } from "@/lib/pipelines/types";
import { projectDisplayName } from "@/lib/displayNames";
import type { PanelRule, PanelVersion } from "@/lib/memory/rolePanel";
import { ROLE_MEMORY_BOUNDS, type ScopeKind, type StageLessonView } from "@/lib/memory/roleTypes";
import { useModalLayer } from "@/components/modalLayer";
import { useIsMobile } from "@/hooks/useIsMobile";
import { SCROLL_FADE } from "@/components/scrollFade";
import { levelLabel, MemoryProfile, profileLevels, SliceTopics, type Selection } from "./MemoryProfile";
import { NO_ROWS, readKey, RULES_PER_LOOKUP, useProjectRules, useRuleWants, type LevelReading, type Rows, type RuleWant } from "./projectRules";
import { ProfileEntry, ProfilePages, StopSyncingQuestion, type ProfilePage } from "./ProfilePages";
import { RoleMark } from "./RoleMark";
import { useLocalProfile } from "./useLocalProfile";
import { useMemoryProfile } from "./useMemoryProfile";

/* Role memory on the operator's surfaces (docs/design/role-memory.md §3.1).
   The operator chose the rules window and the rule line (2026-10-07) and then
   asked, over the built frames, for three visibly separate kinds of rule —
   role, project, machine — that a new agent receives together; each rule a
   small row that a tap removes, with an undo; no switch, memory is always on;
   and «щоб не було дуже багато тексту». The window opens from one row on the
   board's ⋯ and from the line under a stage report, through one host. */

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

function SparkGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3M3.4 3.4l1.8 1.8M10.8 10.8l1.8 1.8M3.4 12.6l1.8-1.8M10.8 5.2l1.8-1.8" />
    </svg>
  );
}

/* ---- the rules window ---- */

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

const number = (value: number, locale: string) => value.toLocaleString(locale === "uk" ? "uk-UA" : "en-US");

/* Each kind of rule has its own colour, used for its rows' marker and the row that is focused. */
const KIND_TONE: Record<ScopeKind, { dot: string; soft: string }> = {
  role: { dot: "bg-accent", soft: "bg-accent-soft" },
  swarm: { dot: "bg-info", soft: "bg-info-soft" },
  project: { dot: "bg-info", soft: "bg-info-soft" },
  machine: { dot: "bg-warning", soft: "bg-warning-soft" },
};

/* A curator rewrite carries no source role; the curator is the role that wrote it. */
const revisionRole = (revision: { by: string; roleId?: string | null }) => revision.by === "curator" ? "curator" : revision.roleId;

/** What the memory profile does with the rules, once there is one: the rules it leaves out, and the two presses that change that. */
export interface RuleSync { excluded: ReadonlySet<string>; busy: boolean; onStop: (id: string) => void; onAgain: (id: string) => void }

function RuleRow({ rule, kind, focused, scopeRole, sync, earlier, onDelete, onRevert }: { rule: PanelRule; kind: ScopeKind; focused: boolean; scopeRole: string | null; sync?: RuleSync; earlier?: EarlierReader; onDelete: (rule: PanelRule) => void; onRevert?: Revert }) {
  const { t } = useLocale();
  const [expansion, setExpansion] = useState({ focused, open: focused });
  const open = expansion.focused === focused ? expansion.open : focused || expansion.open;
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => { if (focused) row.current?.scrollIntoView({ block: "nearest" }); }, [focused]);
  const unsynced = !!sync?.excluded.has(rule.id);
  /* Who left it is news only where it differs from the scope's own role. */
  const author = rule.roleId && rule.roleId !== scopeRole ? roleNameById(t, rule.roleId) : null;
  const revision = rule.revisedBy;
  const named = (id: string | null | undefined, text: string) => <><RoleMark role={id} size={12} />{text}</>;
  const meta = [rule.decisionAuthor ? t(`roleMemory.decision.${rule.decisionAuthor}`) : null, rule.keptByOperatorAt ? t("roleMemory.kept") : rule.awaitingCuration ? t("roleMemory.unreviewed") : null, revision ? named(revisionRole(revision), t(`roleMemory.revised.${revision.by}`, { role: roleNameById(t, revision.roleId ?? "") })) : author ? named(rule.roleId, author) : null, (revision?.fixRound ?? rule.fixRound) ? t("roleMemory.fixRound") : null, rule.mergedCount ? t("roleMemory.mergedFrom", { count: rule.mergedCount }) : null, (rule.tasks ?? 0) >= 2 ? t("roleMemory.tasks", { count: rule.tasks! }) : null].filter(Boolean);
  return (
    <li ref={row} data-learned-rule={rule.id} data-focused={focused ? "" : undefined} data-open={open ? "" : undefined}
      className={`group flex items-start gap-2 rounded-[8px] px-2 py-1.5 ${focused ? KIND_TONE[kind].soft : "hover:bg-sunken"}`}>
      <span aria-hidden className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${KIND_TONE[kind].dot}`} />
      <div className="min-w-0 flex-1">
      <button type="button" aria-expanded={open} onClick={() => setExpansion({ focused, open: !open })} title={rule.note ?? (open ? undefined : `${t("roleMemory.why")} ${rule.why}`)}
        className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
        <span className={`text-[12.5px] leading-[17px] text-primary [overflow-wrap:anywhere] ${open ? "block" : "line-clamp-2"}`}>{rule.rule}</span>
        {open ? (
          <span className="mt-0.5 block text-[11.5px] leading-4 text-secondary [overflow-wrap:anywhere]">
            {kind === "swarm" ? null : <><b className="font-semibold">{t("roleMemory.why")}</b> {rule.why}</>}
            {meta.length ? <span data-rule-provenance="" className="text-muted">{kind === "swarm" ? "" : " · "}{meta.map((part, index) => <span key={index}>{index ? " · " : ""}{part}</span>)}</span> : null}
          </span>
        ) : null}
        {rule.hints.length ? (
          <span className="mt-0.5 flex text-[10.5px] font-semibold leading-4">
            <span data-learned-rule-hint="" className="rounded-full bg-warning-soft px-1.5 text-warning">{t("roleMemory.checkText")}</span>
          </span>
        ) : null}
      </button>
      {sync && (open || unsynced) ? <div data-rule-sync={unsynced ? "off" : "on"} className="flex flex-wrap items-center gap-x-2 text-label leading-4 text-muted">
        {unsynced ? <span>{t("profilePage.excluded.mark")}</span> : null}
        {open ? <button type="button" data-rule-sync-toggle={rule.id} disabled={sync.busy} onClick={() => (unsynced ? sync.onAgain : sync.onStop)(rule.id)}
          className="-ml-1 min-h-6 px-1 font-semibold text-secondary underline underline-offset-2 hover:text-primary disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11">{t(unsynced ? "profilePage.excluded.again" : "profilePage.stop")}</button> : null}
      </div> : null}
      {open ? <EarlierTexts rule={rule} earlier={earlier} onRevert={onRevert} /> : null}
      </div>
      {kind !== "swarm" && <button type="button" data-learned-rule-delete={rule.id} aria-label={t("roleMemory.delete")} title={t("roleMemory.delete")} onClick={() => onDelete(rule)}
        className="-mt-[5.5px] flex h-7 w-7 shrink-0 items-center justify-center rounded-[6px] text-[15px] leading-none text-muted hover:bg-well hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:-mt-[9.5px] [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-9">×</button>}
    </li>
  );
}

type Revert = (version: PanelVersion, rule: PanelRule) => void;
/** Earlier texts are read when their list is opened; the row itself knows only how many there are. */
export interface EarlierReader { of: (rule: PanelRule) => { rows: Rows<PanelVersion>; failed: boolean }; want: (rule: PanelRule, pages: number) => void; retry: (rule: PanelRule) => void }

/** A read that failed: what it was, and the way to ask again. */
function ReadFailed({ text, onRetry, className = "" }: { text: string; onRetry: () => void; className?: string }) {
  const { t } = useLocale();
  return <p role="alert" data-rules-read-failed="" className={`m-0 flex flex-wrap items-center gap-x-3 text-[12px] leading-[17px] text-danger ${className}`}>
    <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    <button type="button" data-rules-retry="" onClick={onRetry} className="min-h-7 rounded-[6px] -mx-1 px-1 font-semibold text-accent underline underline-offset-2 hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11">{t("memoryProfile.retry")}</button>
  </p>;
}

/** The end of a list that is read page by page: the next page is asked for when this line comes into view. */
function RowsEnd({ pages, failed, onSeen, onRetry, className }: { pages: number; failed: string | null; onSeen?: () => void; onRetry: () => void; className?: string }) {
  const { t } = useLocale();
  const line = useRef<HTMLParagraphElement>(null);
  const seen = useRef(onSeen);
  useEffect(() => { seen.current = onSeen; });
  const waits = !!onSeen;
  useEffect(() => {
    if (failed || !waits || !line.current) return;
    const watch = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) seen.current?.(); });
    watch.observe(line.current);
    return () => watch.disconnect();
    /* A page that leaves this line in view asks for the one after it. */
  }, [failed, waits, pages]);
  return failed ? <ReadFailed text={failed} onRetry={onRetry} className={className} />
    : <p ref={line} role="status" data-rules-more="" className={`m-0 text-[11.5px] leading-4 text-muted ${className ?? ""}`}>{t("roleMemory.reading")}</p>;
}

function EarlierTexts({ rule, earlier, onRevert }: { rule: PanelRule; earlier?: EarlierReader; onRevert?: Revert }) {
  const { t, locale } = useLocale();
  const [pages, setPages] = useState(0);
  const { rows, failed } = earlier?.of(rule) ?? { rows: NO_ROWS, failed: false };
  const want = useRef(earlier?.want);
  useEffect(() => { want.current = earlier?.want; });
  useEffect(() => { if (pages) want.current?.(rule, pages); }, [rule, pages]);
  if (!rule.versionCount) return null;
  return <details data-rule-versions={rule.id} className="text-[11.5px] leading-4 text-secondary" onToggle={event => { if (event.currentTarget.open) setPages(held => held || 1); }}>
    <summary className="cursor-pointer py-1">{t("roleMemory.versions", { count: rule.versionCount })}</summary>
    <ul className="m-0 list-none p-0">{rows.items.map(version => <li key={version.id} className="border-t border-border py-1">
      <p className="m-0 [overflow-wrap:anywhere]">{version.rule}</p><p className="m-0 text-muted [overflow-wrap:anywhere]">{version.why}</p>
      <p className="m-0 text-[10.5px] text-muted">{version.decisionAuthor ? t(`roleMemory.decision.${version.decisionAuthor}`) : null}{version.decisionAuthor ? " · " : ""}{new Date(version.revisedBy?.at ?? version.createdAt).toLocaleString(locale === "uk" ? "uk-UA" : "en-US")}{version.revisedBy ? <> · <RoleMark role={revisionRole(version.revisedBy)} size={12} />{t(`roleMemory.revised.${version.revisedBy.by}`, { role: roleNameById(t, version.revisedBy.roleId ?? "") })}</> : null}</p>
      <button type="button" data-rule-revert={version.id} className="min-h-9 px-1 text-accent" onClick={() => onRevert?.(version, rule)}>{t("roleMemory.restore")}</button>
    </li>)}</ul>
    {pages && (failed || !rows.read || rows.more) ? <RowsEnd pages={rows.pages} failed={failed ? t("roleMemory.failed.versions") : null}
      onSeen={rows.read ? () => setPages(rows.pages + 1) : undefined} onRetry={() => earlier?.retry(rule)} className="py-1" /> : null}
  </details>;
}

function LeftRow({ rule, kind, earlier, onRestore, onFocus, onRevert, focused }: { rule: PanelRule; kind: ScopeKind; earlier?: EarlierReader; onRestore: (rule: PanelRule) => void; onFocus?: (id: string) => void; onRevert?: Revert; focused?: boolean }) {
  const { t } = useLocale();
  const { counterpart } = rule;
  const reason: `roleMemory.left.${NonNullable<PanelRule["reason"]> | "merged"}` = rule.state === "merged" ? "roleMemory.left.merged" : `roleMemory.left.${rule.reason ?? "budget"}`;
  const revision = rule.stageId === "decision" && !rule.decisionAuthor ? rule.revisedBy : undefined;
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => { if (focused) row.current?.scrollIntoView({ block: "nearest" }); }, [focused]);
  return (
    <li ref={row} title={rule.note} data-left-rule={rule.id} data-focused={focused ? "" : undefined} className={`flex items-start gap-2 rounded-[8px] px-2 py-1 ${focused ? KIND_TONE[kind].soft : ""}`}>
      <span className="min-w-0 flex-1">
        <span className="text-[11.5px] leading-4 text-muted line-through line-clamp-2 [overflow-wrap:anywhere]">{rule.rule}</span>
        <span data-rule-provenance="" className="block text-[10.5px] leading-4 text-muted [overflow-wrap:anywhere]">
          {rule.decisionAuthor ? `${t(`roleMemory.decision.${rule.decisionAuthor}`)} · ` : null}
          {revision ? <><RoleMark role={revisionRole(revision)} size={12} />{t(`roleMemory.revised.${revision.by}`, { role: roleNameById(t, revision.roleId ?? "") })} · </> : null}
          {t(reason)}{rule.where ? ` · ${rule.where}` : ""}
        </span>
        {counterpart ? <button type="button" data-rule-counterpart={counterpart.id} onClick={() => onFocus?.(counterpart.id)} className="text-left text-[11px] leading-4 text-accent [overflow-wrap:anywhere]">{counterpart.rule.slice(0, 70)}…</button> : null}
        <EarlierTexts rule={rule} earlier={earlier} onRevert={onRevert} />
      </span>
      <button type="button" data-left-rule-restore={rule.id} onClick={() => onRestore(rule)}
        className="h-6 shrink-0 rounded-[6px] px-1.5 text-[11px] font-semibold text-accent hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">{t("roleMemory.restore")}</button>
    </li>
  );
}

/** A rule just removed: the scope it left and where its row stood, so the undo takes that row's place. */
type Removed = { rule: PanelRule; scope: string; at: number };

function UndoRow({ onUndo }: { onUndo: () => void }) {
  const { t } = useLocale();
  return (
    <li data-rules-undo="" aria-live="polite" className="flex min-h-8 items-center gap-3 rounded-[8px] bg-sunken px-2 py-1 text-[12px] text-secondary">
      <span className="min-w-0 flex-1 truncate">{t("roleMemory.deleted")}</span>
      <button type="button" data-rules-undo-button="" onClick={onUndo}
        className="h-7 shrink-0 rounded-[6px] px-1.5 text-[11.5px] font-semibold text-accent hover:bg-well focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">{t("roleMemory.undo")}</button>
    </li>
  );
}

const NONE_FAILED = { active: false, left: false };
/* A scope's size is news only near its bound; below this share of it the heading stays free of the counter. */
const NEAR_BOUND = 0.8;

/** One level's rules, drawn flat: its heading in the text colour with its count when it has rules, its subtitle and `below`, its rows, what left it behind one toggle, and its size once it nears its bound. It never scrolls itself; the pane that holds it does. An empty level says so once, in its body. */
export function RuleSection({ kind, title, subtitle, below, scope, focusRule, departed, removed, sync, earlier, failed = NONE_FAILED, onRetry, onLeft, onDelete, onRestore, onRevert, onFocus, emptyShown = true }: {
  sync?: RuleSync; earlier?: EarlierReader;
  onFocus?: (id: string) => void;
  /** False where the window already says in view that no level holds a rule, so the level does not say it again. */
  emptyShown?: boolean;
  kind: ScopeKind; title: ReactNode; subtitle?: ReactNode; below?: ReactNode; scope: LevelReading | null; focusRule?: string; removed?: Removed | null;
  /** The rule a link asked for, when it has left this level: its page of the departed rules may not be read yet. */
  departed?: PanelRule;
  failed?: { active: boolean; left: boolean }; onRetry?: (list: "active" | "left") => void;
  /** Asks for this many pages of what left the level. */
  onLeft?: (pages: number) => void;
  onDelete: (rule: PanelRule) => void; onRestore: (rule: PanelRule) => void; onRevert?: Revert;
}) {
  const { t, locale } = useLocale();
  /* Open once the level is asked about a rule that has left it; a press of the toggle is final. */
  const [historyChoice, setHistoryChoice] = useState<boolean | null>(null);
  const active = scope?.active ?? NO_ROWS, left = scope?.left ?? NO_ROWS;
  const departedFocus = !!departed || (!!focusRule && left.items.some(rule => rule.id === focusRule));
  const history = historyChoice ?? departedFocus;
  const asksLeft = useRef(onLeft);
  useEffect(() => { asksLeft.current = onLeft; });
  useEffect(() => { if (history) asksLeft.current?.(1); }, [history]);
  const chars = scope?.chars ?? 0;
  const bound = scope?.bound ?? ROLE_MEMORY_BOUNDS.project;
  const count = scope?.activeCount ?? 0;
  const undo = removed && scope && removed.scope === scope.scope ? removed : null;
  const rows: ReactNode[] = active.items.map((rule) => <RuleRow key={rule.id} rule={rule} kind={kind} focused={rule.id === focusRule} scopeRole={scope!.roleId} sync={kind === "swarm" ? undefined : sync} earlier={earlier} onDelete={onDelete} onRevert={onRevert} />);
  if (undo) rows.splice(Math.min(undo.at, rows.length), 0, <UndoRow key="undo" onUndo={() => onRestore(undo.rule)} />);
  const gone = departed && !left.items.some(rule => rule.id === departed.id) ? [...left.items, departed] : left.items;
  return (
    <section data-rules-section={kind} data-rules-scope-page={scope?.scope ?? ""} className="flex min-w-0 flex-col">
      <header className="flex flex-col gap-1 px-3 pb-1.5 pt-3">
        <div className="flex items-baseline gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="m-0 inline text-[14px] font-semibold text-primary [overflow-wrap:anywhere]">{title}</h3>
            {count ? <span data-rules-count="" className="ml-2 text-[11.5px] tabular-nums text-muted">{count}</span> : null}
          </div>
          {chars >= bound * NEAR_BOUND ? <span className="shrink-0 text-[10.5px] tabular-nums text-warning" data-rules-size="">{t("roleMemory.size", { chars: number(chars, locale), bound: number(bound, locale) })}</span> : null}
        </div>
        {subtitle ? <span className="text-[12px] leading-[17px] text-secondary [overflow-wrap:anywhere]">{subtitle}</span> : null}
        {kind === "swarm" ? <span className="text-[11px] leading-4 text-muted">{t("roleMemory.swarmPublic")}</span> : null}
        {below}
      </header>
      <div className="px-1 pb-1">
        {rows.length ? <ol className="m-0 flex list-none flex-col p-0">{rows}</ol> : count === 0 && emptyShown ? <p className="m-0 px-2 py-1.5 text-[11.5px] text-muted">{t("roleMemory.empty")}</p> : null}
        {failed.active ? <ReadFailed text={t("roleMemory.failed.level")} onRetry={() => onRetry?.("active")} className="px-2 py-1.5" />
          : count > 0 && (!active.read || active.more) ? <p role="status" data-rules-more="" className="m-0 px-2 py-1.5 text-[11.5px] leading-4 text-muted">{t("roleMemory.reading")}</p> : null}
        {scope && scope.leftCount > 0 ? (
          <div className="border-t border-border pt-0.5">
            <button type="button" data-rules-history={kind} aria-expanded={history} onClick={() => setHistoryChoice(!history)}
              className="flex h-7 w-full items-center gap-1 rounded-[6px] px-2 text-left text-[11px] font-semibold text-secondary hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
              <span className="flex-1">{t("roleMemory.history")} · {scope.leftCount}</span><span aria-hidden>{history ? "▴" : "▾"}</span>
            </button>
            {history ? <>
              <ul className="m-0 list-none p-0">{gone.map((rule) => <LeftRow key={rule.id} rule={rule} kind={kind} earlier={earlier} focused={rule.id === focusRule} onRestore={onRestore} onFocus={onFocus} onRevert={onRevert} />)}</ul>
              {failed.left || !left.read || left.more ? <RowsEnd pages={left.pages} failed={failed.left ? t("roleMemory.failed.left") : null}
                onSeen={left.read ? () => onLeft?.(left.pages + 1) : undefined} onRetry={() => onRetry?.("left")} className="px-2 py-1" /> : null}
            </> : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/** Where a row that opened a phone screen stands, so going back lands on it. */
type Opener = { attr: "data-profile-level" | "data-profile-topic"; value: string };

/**
 * The memory profile window: the profile and its levels on the left, the
 * chosen level's rules on the right, one scroller each. A phone shows one of
 * them at a time: the list first, a level behind «← Profile». The profile that
 * keeps the rules has one row here, and its pages take the window's whole body.
 */
export function RulesWindow({ project, focusRule, projectNames = {}, onClose }: { project: string; focusRule?: string; projectNames?: Readonly<Record<string, string>>; onClose: () => void }) {
  const { t, locale } = useLocale();
  const failures: Record<string, string> = {
    "no-account": t("roleMemory.failure.noAccount"), "no-repository": t("roleMemory.failure.noRepository"),
    "launch-refused": t("roleMemory.failure.launchRefused"), "launch-failed": t("roleMemory.failure.launchFailed"),
    "turn-error": t("roleMemory.failure.turnError"), "timed-out": t("roleMemory.failure.timedOut"),
  };
  // A failed launch carries its own reason after the kind.
  const failureText = (failure: string) => failure.replace(/^[a-z-]+/, kind => failures[kind] ?? kind);
  const { reading: view, served, failed, saveFailed, lists, act, retry, store } = useProjectRules(project);
  /* What is on screen decides what is read: pages of a level's departed rules, and the earlier texts of an opened rule. */
  const [leftPages, setLeftPages] = useState<Readonly<Record<string, number>>>({});
  const [passPages, setPassPages] = useState(0);
  const [texts, setTexts] = useState<Readonly<Record<string, RuleWant>>>({});
  const [focus, setFocus] = useState({ prop: focusRule, rule: focusRule });
  const localFocus = focus.prop === focusRule ? focus.rule : focusRule;
  const setLocalFocus = (id: string) => setFocus({ prop: focusRule, rule: id });
  const [undo, setUndo] = useState<Removed | null>(null);
  /* What the reader chose, and on a phone which screen is up; neither set means the window's own landing: the focus rule's level, else the first. */
  const [picked, setPicked] = useState<Selection | null>(null);
  const [screen, setScreen] = useState<"list" | "level" | null>(null);
  const mobile = useIsMobile();
  const frame = useRef<HTMLElement>(null);
  const listScroll = useRef(0);
  const opener = useRef<Opener | null>(null);
  const pendingFocus = useRef<"back" | "opener" | null>(null);
  useModalLayer({ containerRef: frame, onClose, manageFocus: false });
  useEffect(() => {
    if (!undo) return;
    const timer = setTimeout(() => setUndo(null), 8_000);
    return () => clearTimeout(timer);
  }, [undo]);
  const scopes = view?.scopes ?? [];
  const total = scopes.reduce((sum, scope) => sum + scope.activeCount, 0);
  /* Only a change to the rules themselves asks for a new profile; a re-read of the same rules does not. */
  const revision = served?.scopes.map(scope => `${scope.scope}:${scope.revision}:${scope.activeCount}`).join("|") ?? "";
  const profile = useMemoryProfile(project, locale, revision);
  const local = useLocalProfile(revision);
  const [trail, setTrail] = useState<readonly ProfilePage[]>([]);
  const paged = trail.length > 0;
  const [stopping, setStopping] = useState<string | null>(null);
  const kept = local.reading.panel?.state === "local" ? local.reading.panel.profile : null;
  const excluded = kept?.excluded;
  const sync: RuleSync | undefined = excluded && { excluded: new Set(excluded), busy: local.sending !== null, onStop: setStopping, onAgain: (id) => void local.send({ action: "exclude", id, excluded: false }) };
  const entryFocus = useRef(false);
  useLayoutEffect(() => {
    if (paged || !entryFocus.current) return;
    entryFocus.current = false;
    frame.current?.querySelector<HTMLElement>('[data-profile-go="panel"]')?.focus();
  }, [paged]);
  const leavePage = () => { entryFocus.current = trail.length === 1; setTrail(trail.slice(0, -1)); };
  const levels = profileLevels(view, profile.view);
  const listed = (scope: string | undefined) => !!scope && levels.some(level => level.scope === scope);
  /* A link names a rule by its id; its level comes with the rule. */
  const lookup = localFocus ? readKey("rule", localFocus) : null;
  const target = localFocus ? view?.located.find(entry => entry.rule.id === localFocus) : undefined;
  const finding = !!lookup && !lists.has(lookup) && !failed.has(lookup);
  const focusScope = target?.scope;
  const landing = finding ? undefined : listed(focusScope) ? focusScope : levels[0]?.scope;
  const current: Selection | null = picked && (picked.kind === "topic" || listed(picked.scope)) ? picked : landing ? { kind: "level", scope: landing } : null;
  const currentKey = !current ? "" : current.kind === "level" ? `level:${current.scope}` : `topic:${current.index ?? current.scope ?? current.title}`;
  const open = mobile && !!view && current !== null && (screen ? screen === "level" : listed(focusScope));
  const level = current?.kind === "level" ? current.scope : null;
  const topicReads = current?.kind === "topic" ? Array.from({ length: Math.ceil(current.ids.length / RULES_PER_LOOKUP) }, (_, page) =>
    readKey("rule", current.ids.slice(page * RULES_PER_LOOKUP, (page + 1) * RULES_PER_LOOKUP).join(","))) : [];
  useRuleWants(store, [
    ...(lookup ? [{ key: lookup, pages: 1 }] : []),
    ...topicReads.map(key => ({ key, pages: 1 })),
    ...(level ? [{ key: readKey("active", level), pages: Infinity }, ...(leftPages[level] ? [{ key: readKey("left", level), pages: leftPages[level]! }] : [])] : []),
    ...Object.values(texts), { key: "passes", pages: passPages }, { key: "schedule", pages: 1 },
  ]);
  const wantText = (rule: PanelRule, pages: number) => setTexts(held => {
    const want: RuleWant = { key: readKey("versions", rule.id), pages, stamp: `${rule.changedAt}:${rule.versionCount}` }, prior = held[rule.id];
    return prior?.pages === want.pages && prior.stamp === want.stamp ? held : { ...held, [rule.id]: want };
  });
  const earlier: EarlierReader = { want: wantText, retry: rule => retry(readKey("versions", rule.id)), of: rule => {
    const key = readKey("versions", rule.id), held = lists.get(key);
    return { failed: failed.has(key), rows: held ? { items: held.items as PanelVersion[], more: held.next !== null, read: true, pages: held.pages } : NO_ROWS };
  } };
  const select = (selection: Selection) => {
    if (mobile) {
      const scroller = frame.current?.querySelector<HTMLElement>("[data-memory-profile]");
      if (scroller) listScroll.current = scroller.scrollTop;
      opener.current = selection.kind === "level" ? { attr: "data-profile-level", value: selection.scope }
        : selection.index !== undefined ? { attr: "data-profile-topic", value: String(selection.index) }
        : selection.scope ? { attr: "data-profile-level", value: selection.scope } : null;
      pendingFocus.current = "back";
    }
    setPicked(selection); setScreen("level");
  };
  const back = () => { pendingFocus.current = "opener"; setScreen("list"); };
  const focusRuleAt = (id: string) => { setLocalFocus(id); setPicked(null); setScreen("level"); if (mobile) pendingFocus.current = "back"; };
  useLayoutEffect(() => {
    const want = pendingFocus.current;
    pendingFocus.current = null;
    const root = frame.current;
    if (!want || !root) return;
    if (want === "back") { root.querySelector<HTMLElement>("[data-level-back]")?.focus(); return; }
    const list = root.querySelector<HTMLElement>("[data-memory-profile]");
    if (list) list.scrollTop = listScroll.current;
    const held = opener.current;
    if (held) [...root.querySelectorAll<HTMLElement>(`[${held.attr}]`)].find(row => row.getAttribute(held.attr) === held.value)?.focus();
  }, [open, currentKey]);
  /** The level a rule stands in: a topic's rule may come from a level whose own list was not read. */
  const scopeOf = (rule: PanelRule) => (scopes.find(scope => scope.active.items.some(other => other.id === rule.id) || scope.left.items.some(other => other.id === rule.id))
    ?? view?.located.find(entry => entry.rule.id === rule.id))?.scope;
  const remove = async (rule: PanelRule) => {
    const scope = scopeOf(rule);
    if (!scope) return;
    const shown = current?.kind === "topic" ? topicRules(scope) : scopes.find(entry => entry.scope === scope)!.active.items;
    const removed = { rule, scope, at: Math.max(0, shown.findIndex(candidate => candidate.id === rule.id)) };
    setUndo(removed);
    if (!await act({ action: "delete", id: rule.id, scope, rule })) setUndo((held) => (held === removed ? null : held));
  };
  const restore = async (rule: PanelRule) => {
    const held = undo;
    setUndo(null);
    if (!await act({ action: "restore", id: rule.id, scope: undo?.rule.id === rule.id ? undo.scope : scopeOf(rule), rule })) setUndo(held);
  };
  /** The rules behind the open topic that `scope` holds now, newest first. */
  const topicRules = (scope: string) => {
    if (current?.kind !== "topic") return [];
    const found = new Map(view?.located.flatMap(entry => entry.scope === scope && entry.rule.state === "active" && current.ids.includes(entry.rule.id) ? [[entry.rule.id, entry.rule] as const] : []));
    return [...found.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  };
  if (typeof document === "undefined") return null;
  const shared = { focusRule: localFocus, onFocus: focusRuleAt, removed: undo, sync, earlier, onDelete: remove, onRestore: restore,
    onRevert: (version: PanelVersion, rule: PanelRule) => void act({ action: "revert", id: version.id, version, rule }) };
  const pane = (() => {
    if (!view || !current) return null;
    let body: ReactNode = null;
    if (current.kind === "level") {
      const scope = scopes.find(candidate => candidate.scope === current.scope);
      const summary = levels.find(level => level.scope === current.scope)?.summary ?? null;
      if (scope) body = <RuleSection key={scope.scope} kind={scope.kind} title={levelLabel(t, scope)}
        subtitle={summary?.answer.text ?? (scope.kind === "project" ? t("roleMemory.projectSubtitle") : scope.kind === "machine" ? t("roleMemory.machineSubtitle") : undefined)}
        below={summary ? <SliceTopics part={summary} disabled={false} onPick={topic => select({ kind: "topic", title: topic.title, text: topic.text, ids: topic.ruleIds, scope: scope.scope })} /> : null}
        scope={scope} emptyShown={mobile || total > 0} departed={target?.scope === scope.scope && target.rule.state !== "active" ? target.rule : undefined}
        failed={{ active: failed.has(readKey("active", scope.scope)), left: failed.has(readKey("left", scope.scope)) }} onRetry={list => retry(readKey(list, scope.scope))}
        onLeft={pages => setLeftPages(held => (held[scope.scope] ?? 0) >= pages ? held : { ...held, [scope.scope]: pages })} {...shared} />;
    } else {
      /* A level stays in the pane while it holds the undo of a topic rule just removed, or the undo would leave with the row's section. */
      const matching = scopes.flatMap(scope => {
        const items = !current.scope || scope.scope === current.scope ? topicRules(scope.scope) : [];
        return items.length || (undo?.scope === scope.scope && current.ids.includes(undo.rule.id)) ? [{ scope, items }] : [];
      });
      const lost = topicReads.find(key => failed.has(key));
      body = <>
        <header className="px-3 pb-1 pt-3">
          <h3 className="m-0 text-[14px] font-semibold text-primary [overflow-wrap:anywhere]">{current.title}</h3>
          {current.text ? <p className="mb-0 mt-1 text-[12px] leading-[17px] text-secondary [overflow-wrap:anywhere]">{current.text}</p> : null}
        </header>
        {matching.map(({ scope, items }) => <RuleSection key={scope.scope} kind={scope.kind} title={levelLabel(t, scope)}
          scope={{ ...scope, chars: 0, activeCount: items.length, leftCount: 0, active: { items, more: false, read: true, pages: 1 }, left: NO_ROWS }} {...shared} />)}
        {lost ? <ReadFailed text={t("roleMemory.failed.topic")} onRetry={() => { for (const key of topicReads) if (failed.has(key)) retry(key); }} className="px-3 py-1.5" />
          : topicReads.every(key => lists.has(key)) ? null : <p role="status" data-rules-more="" className="m-0 px-3 py-1.5 text-[11.5px] leading-4 text-muted">{t("roleMemory.reading")}</p>}
      </>;
    }
    return <div key={currentKey} data-level-pane={current.kind === "level" ? current.scope : "topic"} className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pt-1 ${mobile ? "px-1 " : ""}${SCROLL_FADE}`}>
      {mobile ? <div className="px-3 pt-1"><button type="button" data-level-back="" onClick={back} className="min-h-8 rounded-lg px-0 text-[12px] font-semibold text-accent hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:min-h-11">← {t("memoryProfile.back")}</button></div> : null}
      {body}
    </div>;
  })();
  const list = <MemoryProfile rules={view} profile={profile} levels={levels} selected={mobile ? null : current} mobile={mobile} onSelect={select} />;
  /* On the desktop the window keeps one height and one top, so choosing another level never moves its edges. */
  const entry = <ProfileEntry profile={local} mobile={mobile} onOpen={() => { local.forget(); setTrail(["panel"]); }} />;
  return createPortal(<>
    <div className={`fixed inset-0 ${Z.overlay} flex items-stretch justify-center bg-black/40 md:items-start md:px-6 md:pb-6 md:pt-[max(1.5rem,calc((100dvh_-_min(820px,90dvh))/2))]`} onClick={onClose}>
      <section ref={frame} tabIndex={-1} data-rules-window="" data-status-surface="" inert={stopping !== null} role="dialog" aria-modal="true" aria-labelledby="rules-window-title"
        className="flex h-full w-full flex-col overflow-hidden bg-canvas text-primary shadow-xl focus:outline-none md:h-[min(820px,90dvh)] md:max-w-[1120px] md:rounded-xl md:border md:border-border"
        onClick={(event) => event.stopPropagation()}>
        <header className={`flex min-h-12 shrink-0 items-center gap-2 border-b border-border px-4 ${paged ? "py-0.5" : "py-2"}`}>
          <SparkGlyph />
          <div className="flex min-w-0 flex-1 flex-col">
            <h2 id="rules-window-title" className="m-0 truncate text-[15px] font-semibold">{t("memoryProfile.title", { project: projectDisplayName(project, projectNames[project] ?? projectNames[view?.project ?? project]) })}</h2>
            {paged ? null : <p data-rules-starts="" className="m-0 text-[11.5px] leading-4 text-muted [overflow-wrap:anywhere]">{t(scopes.some(scope => scope.kind === "swarm") ? "roleMemory.startsWithSwarm" : "roleMemory.startsWith")}</p>}
          </div>
          {paged || mobile ? null : entry}
          <button type="button" data-rules-window-close="" autoFocus aria-label={t("roleMemory.window.close")} onClick={onClose}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] text-[20px] text-muted hover:bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">×</button>
        </header>
        {/* The rules keep their place and what was open in them while a page of the profile stands over them. */}
        <div className={paged ? "hidden" : "contents"}>
        {mobile && !open ? entry : null}
        {local.refusal?.action === "exclude" && stopping === null ? <p role="alert" data-rules-sync-refused="" className="m-0 border-b border-border px-4 py-1.5 text-[12px] text-danger">{t("profilePage.refused")}</p> : null}
        {!view && !failed.has("overview") ? <p role="status" data-rules-window-loading="" className="m-4 text-[13px] text-muted">{t("roleMemory.reading")}</p> : null}
        {failed.has("overview") ? <ReadFailed text={t("roleMemory.failed.levels")} onRetry={() => retry("overview")} className={view ? "border-b border-border px-4 py-1.5" : "m-4"} /> : null}
        {lookup && failed.has(lookup) ? <ReadFailed text={t("roleMemory.failed.linked")} onRetry={() => retry(lookup)} className="border-b border-border px-4 py-1.5" /> : null}
        {saveFailed ? <p role="alert" className="m-0 border-b border-border px-4 py-1.5 text-[12px] text-danger">{t("roleMemory.saveFailed")}</p> : null}
        {/* The kill switch keeps its banner; the engines position names the Settings row that pauses the rules (memory-source-switch.md §3.4). */}
        {view && !view.enabled ? <p data-rules-window-off={view.pausedBy ?? "override"} className="m-0 border-b border-border bg-warning-soft px-4 py-1.5 text-[12px] text-primary">{t(view.pausedBy === "memorySource" ? "roleMemory.pausedBySource" : "roleMemory.off")}</p> : null}
        {view ? <details data-curation-history="" onToggle={event => { if (event.currentTarget.open) setPassPages(held => held || 1); }} className="shrink-0 border-b border-border px-4 py-1.5 text-[11.5px] leading-4 text-secondary">
          <summary className="cursor-pointer"><RoleMark role="curator" />{t("roleMemory.curator")} · {t("roleMemory.lastRun", { at: view.curation.lastAt ? new Date(view.curation.lastAt).toLocaleString(locale === "uk" ? "uk-UA" : "en-US") : t("roleMemory.never") })} · {view.enabled ? t("roleMemory.nextRun", { at: view.curation.nextAt === undefined ? "…" : view.curation.nextAt ? new Date(view.curation.nextAt).toLocaleString(locale === "uk" ? "uk-UA" : "en-US") : t("roleMemory.noActive") }) : t(view.pausedBy === "memorySource" ? "roleMemory.paused" : "roleMemory.off")}</summary>
          <ol className="m-0 max-h-32 list-none overflow-y-auto p-0">{view.curation.passes.items.map(pass => <li key={pass.id} data-curation-pass={pass.id} className="border-t border-border py-1">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="min-w-0"><RoleMark role="curator" />{t("roleMemory.curator")} · {new Date(pass.claimedAt).toLocaleString(locale === "uk" ? "uk-UA" : "en-US")} · {t(`roleMemory.pass.${pass.state}`)}{pass.failure ? ` · ${failureText(pass.failure)}` : ""} · {t("roleMemory.pass.counts", pass.counts)}</span>
              {pass.state === "succeeded" || pass.state === "failed" || pass.state === "partial" ? <button type="button" disabled={!!pass.revertedAt} data-curation-undo={pass.id} onClick={() => void act({ action: "revert-pass", id: pass.id })} className="min-h-9 pr-2 font-semibold text-accent disabled:text-muted">{t(pass.revertedAt ? "roleMemory.pass.undone" : "roleMemory.pass.undo")}</button> : null}
            </div>
            {pass.skippedCount ? <p data-curation-skipped="" className="m-0 text-muted">{t("roleMemory.pass.skipped", { count: pass.skippedCount })}</p> : null}
          </li>)}
            {passPages && (view.curation.passes.more || failed.has("passes")) ? <li><RowsEnd pages={view.curation.passes.pages} failed={failed.has("passes") ? t("roleMemory.failed.passes") : null}
              onSeen={() => setPassPages(view.curation.passes.pages + 1)} onRetry={() => retry("passes")} className="py-1" /></li> : null}</ol>
        </details> : null}
        {view && failed.has("schedule") ? <ReadFailed text={t("roleMemory.failed.schedule")} onRetry={() => retry("schedule")} className="shrink-0 border-b border-border px-4 py-1.5" /> : null}
        <div className="flex min-h-0 flex-1">
          {mobile ? (open ? pane : list) : <>{list}{pane ?? <div className="min-w-0 flex-1" />}</>}
        </div>
        </div>
        {paged ? <ProfilePages profile={local} project={view?.project ?? project} projectNames={projectNames} trail={trail} mobile={mobile} closeWindow={onClose}
          go={(page) => { local.forget(); setTrail([...trail, page]); }} back={leavePage} home={() => setTrail(["panel"])} /> : null}
      </section>
    </div>
    {stopping !== null ? <StopSyncingQuestion id={stopping} profile={local} mobile={mobile} onClose={() => setStopping(null)} /> : null}
  </>,
    document.body,
  );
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
