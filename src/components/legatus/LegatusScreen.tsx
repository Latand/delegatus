"use client";

import { useSeatLocale } from "@/hooks/useSeatLocale";
import { Landmark, LoaderCircle, MessageCircleQuestionMark } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { AnsweredForYou } from "@/components/decisions/AnsweredForYou";
import { NearestDeadline, noticeTimers } from "@/components/decisions/AnswerTimer";
import { DecisionList, DecisionTabs, SavedAnswers, type DecisionTab } from "@/components/decisions/DecisionColumn";
import { DecisionOriginProvider, type DecisionOrigin } from "@/components/decisions/decisionOrigin";
import { openOperatorDecisions, takeLegatusNeedsRequest, useLegatusNeedsRequest } from "@/components/decisions/decisionSurface";
import { ALL_DECISIONS } from "@/components/decisions/useOperatorDecisions";
import { useAllPrototypeNotices } from "@/components/prototypeReview/prototypeReviewStore";
import { KanbanSeat } from "@/components/kanban/KanbanSeat";
import { MobileBarTitle, MobileShell, type MobileShellHost } from "@/components/mobile/MobileShell";
import { MobileSeatCard } from "@/components/mobile/MobileSeatCard";
import { ReportLog } from "@/components/orchestrator/reportLog/ReportLog";
import type { LegatusSeatSlots } from "@/components/orchestrator/OrchestratorPanel";
import { DashboardBar } from "@/components/ProjectBar";
import { EngineBadge } from "@/components/EngineMark";
import { ChevronRight } from "@/components/icons";
import { SeatTickDot } from "@/components/orchestrator/SeatTickBody";
import { seatTickReading } from "@/components/orchestrator/seatTickView";
import { useSeatTickSettings } from "@/components/orchestrator/useSeatTickSettings";
import { cachedProjectName } from "@/lib/client/projectNameCache";
import { projectLabel } from "@/lib/displayNames";
import { useLocale } from "@/lib/i18n";
import type { LegatusScreenRead } from "@/lib/orchestrator/legatusScreen";
import type { FileEntry, ResourcesSystem } from "@/lib/types";

import { LegatusIncident } from "./LegatusIncident";
import { LegatusAutonomy, LegatusSeatLines } from "./LegatusSeatLines";
import { OrchestratorGrid } from "./OrchestratorGrid";
import { startLegatus, useLegatusScreen, type LegatusScreenState } from "./useLegatusScreen";
import { SidebarRestore } from "@/components/navigation/SidebarRestore";

/*
 * The Legatus screen (docs/design/legatus/build-plan.md, slice 4; accepted
 * prototype at c0f7da57, variant 2). The board's bar with only the needs-you
 * island; the Legatus seat as the project boards draw theirs (`KanbanSeat`),
 * titled «Legatus» with one facts row and its controls behind one settings
 * button, then an open incident, the next wake, the load gauge and a closed
 * «How far Legatus decides alone» under the header, the chat, and a column of
 * every project's forms beside it; then the orchestrators of every machine.
 *
 * Before Legatus is started the screen says so and offers «Start Legatus»:
 * starting it gives Legatus a seat, nothing more. The forms still wait in the
 * same column, so «Needs you» opens here whether Legatus runs or not.
 */

/** How a cross-project list names a project: Legatus's own forms by «Legatus», the rest by their display name. */
export function useLegatusOrigin(projectDisplayNames: Readonly<Record<string, string>>): DecisionOrigin {
  const { t } = useLocale();
  return useMemo(() => ({
    projectName: (project: string) => projectLabel(t, project, projectDisplayNames[project], cachedProjectName(project)),
  }), [projectDisplayNames, t]);
}

export type LegatusScreenStateName = "loading" | "not-started" | "starting" | "running" | "member";

export function legatusScreenState(read: LegatusScreenRead | null): LegatusScreenStateName {
  if (!read) return "loading";
  if (read.seat) return "running";
  /* A workspace member never reads the seat, so the screen cannot say whether it runs, only whose it is. */
  if (read.owner === false) return "member";
  return read.pending ? "starting" : "not-started";
}

/** The column over every project's forms, the Legatus reports, and «Answered for you». */
export function LegatusColumn({ project, tab, onTab, focus, count, touch = false, member = false, chat = null }: {
  project: string | null;
  /** A workspace member: the server shows Legatus's decisions to the owner alone, so the tab is not offered. */
  member?: boolean;
  /** Legatus's conversation, where «Change» leaves a draft when a form cannot open in the list. */
  chat?: string | null;
  tab: DecisionTab;
  onTab: (tab: DecisionTab) => void;
  focus?: { reviewId?: string; nonce: number } | null;
  count: number;
  touch?: boolean;
}) {
  const shown = member && tab === "answered" ? "decisions" : tab;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-card" data-decision-column={shown} data-legatus-column="">
      <DecisionTabs tab={shown} onTab={onTab} count={count} touch={touch} answered={!member} />
      {shown === "decisions"
        ? <DecisionList key={ALL_DECISIONS} project={ALL_DECISIONS} focus={focus} touch={touch} />
        : shown === "answered"
          ? <AnsweredForYou touch={touch} chat={chat} />
          : <>
            <SavedAnswers project={ALL_DECISIONS} touch={touch} />
            {project
              ? <ReportLog key={project} project={project} variant={touch ? "screen" : "column"} headless={!touch} />
              : <ReportsNone touch={touch} />}
          </>}
    </div>
  );
}

/** Reports before this installation has a Legatus identity: there is no log to read yet. */
function ReportsNone({ touch }: { touch: boolean }) {
  const { t } = useLocale();
  return <p data-legatus-reports-none="" className={`m-0 text-body text-muted ${touch ? "px-4 py-3" : "p-4"}`}>{t("legatus.reportsNone")}</p>;
}

/** The not-started face: what Legatus is, what its switch says, «Start Legatus», and why a start failed. */
function NotStarted({ starting, onStart, error, onClaude }: { onClaude?: () => void; starting: boolean; onStart: () => void; error: string | null }) {
  const { t } = useLocale();
  return (
    <div data-legatus-not-started="" className="flex min-w-0 flex-col gap-2 px-3 py-3">
      <p className="m-0 text-body font-semibold text-primary">{t(starting ? "legatus.starting" : "legatus.notStarted.title")}</p>
      <p className="m-0 max-w-[640px] text-ui text-secondary">{t("legatus.notStarted.lead")}</p>
      {/* The switch's mode beside the missing seat: both facts, then the start. */}
      <div className="max-w-[640px]"><LegatusAutonomy seat={false} /></div>
      <button
        type="button"
        data-legatus-start=""
        disabled={starting}
        onClick={onStart}
        className="inline-flex h-9 items-center justify-center gap-1.5 self-start rounded-control bg-accent px-3.5 text-ui font-semibold text-white hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60 [@media(pointer:coarse)]:h-11"
      >
        {starting ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <Landmark className="h-4 w-4" aria-hidden />}
        {starting ? t("legatus.starting") : t("legatus.start")}
      </button>
      {onClaude ? <button type="button" disabled={starting} onClick={onClaude} data-legatus-claude=""
        className="min-h-11 self-start text-ui font-semibold text-accent underline">{t("legatus.tryClaude")}</button> : null}
      {error ? <p role="alert" data-legatus-start-error="" className="m-0 text-ui text-danger">{error}</p> : null}
    </div>
  );
}

/** A member's face: Legatus is the owner's, and the member's own forms wait in the column. No start. */
function OwnerRuns() {
  const { t } = useLocale();
  return (
    <div data-legatus-owner-runs="" className="flex min-w-0 flex-col gap-2 px-3 py-3">
      <p className="m-0 text-body font-semibold text-primary">{t("legatus.member.title")}</p>
      <p className="m-0 max-w-[640px] text-ui text-secondary">{t("legatus.member.body")}</p>
    </div>
  );
}

/** The seat's one facts row, on the phone card and in the desktop header: the
    tick's schedule, the engine, the machine's workers against its limit. */
function LegatusFacts({ project, now, engine, workers }: { project: string; now: number; engine: string | null; workers: { running: number; limit: number } | null }) {
  const { t } = useSeatLocale(project);
  const tick = useSeatTickSettings(project, true, "summary");
  const reading = seatTickReading({ answer: tick.answer, failed: tick.failed }, now, t);
  return (
    <p data-legatus-facts="" className="m-0 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-label tabular-nums text-secondary">
      <span data-legatus-fact="tick" className="inline-flex items-center gap-1.5" title={reading.status.detail ?? reading.status.headline}>
        <SeatTickDot tone={reading.tone} />
        {t("legatus.facts.tick", { schedule: reading.chip })}
      </span>
      {engine ? <EngineBadge engine={engine} className="h-5 px-1.5 text-caption font-semibold" /> : null}
      {workers ? <span data-legatus-fact="workers" className={workers.running > workers.limit ? "text-warning" : undefined}>{t("workers.face", { running: workers.running, limit: workers.limit })}</span> : null}
    </p>
  );
}

/** «Needs you N», the Legatus card's action, on the card's left edge; muted with no number at zero, as the header's button is.
    The nearest deadline follows as its ring and time alone, so the label, the count and the
    deadline keep one line on a 390 px phone in both languages. */
function NeedsYouAction({ count, onOpen }: { count: number; onOpen: () => void }) {
  const { t } = useLocale();
  const notices = useAllPrototypeNotices();
  return (
    <button
      type="button"
      data-legatus-needs-action={count}
      aria-label={count ? t("attention.badge", { count }) : t("attention.chip")}
      onClick={onOpen}
      className={`inline-flex min-h-11 items-center gap-2 self-start rounded-control px-3 text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${count ? "bg-accent-soft text-accent" : "bg-sunken text-muted"}`}
    >
      <MessageCircleQuestionMark className="h-4 w-4 shrink-0" aria-hidden />
      <span data-legatus-needs-label="" className="whitespace-nowrap">{t("decisions.tab")}</span>
      {count ? <span className="rounded-full bg-accent px-1.5 text-caption font-bold leading-4 tabular-nums text-white">{count}</span> : null}
      {count ? <NearestDeadline timers={noticeTimers(notices)} short /> : null}
      <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />
    </button>
  );
}

function LegatusMark() {
  return (
    <span data-legatus-mark="" className="inline-flex shrink-0">
      <RoleAvatar role="legatus" size={26} />
    </span>
  );
}

/** The seat's own column (`.kb .seat`): what the lines above and below it follow before it is measured. */
const SEAT_COLUMN = "mx-auto w-[calc(100%-2*var(--kb-edge))] max-w-[1040px]";

export interface LegatusScreenProps {
  files: readonly FileEntry[];
  projectDisplayNames: Readonly<Record<string, string>>;
  /** Waiting forms per project, the header's own count split by project. */
  needsByProject: ReadonlyMap<string, number>;
  /** The header's «Needs you» number. */
  waitingCount: number;
  /** Epoch ms. */
  now: number;
  phone?: boolean;
  mobileShell?: MobileShellHost | null;
  onOpenProject: (project: string) => void;
  /** Phone: the Legatus chat as the standard conversation screen. */
  onOpenConversation?: (file: FileEntry) => void;
  /** The page's own read of the seats, which the sidebar's row shares; absent, the screen reads its own. */
  screen?: LegatusScreenState;
  /** A known read and machine load, drawn without requests (the evidence drivers pass them). */
  initial?: LegatusScreenRead;
  initialSystem?: ResourcesSystem | null;
}

export function LegatusScreen({ files, projectDisplayNames, needsByProject, waitingCount, now, phone = false, mobileShell = null, onOpenProject, onOpenConversation, screen, initial, initialSystem }: LegatusScreenProps) {
  const { t } = useLocale();
  const own = useLegatusScreen(!screen, initial);
  const legatus = screen ?? own;
  const read = legatus.read;
  const state = legatusScreenState(read);
  const gridId = useId();
  /* The key of a start whose outcome is unknown: a retry replays it. */
  const [request, setRequest] = useState<{ key: string; engine?: "claude" } | null>(null);
  const [offerClaude, setOfferClaude] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [sending, setSending] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const start = useCallback(async (engine?: "claude") => {
    const attempt = request ?? { key: `legatus-start-${crypto.randomUUID()}`, engine };
    setRequest(attempt);
    setOfferClaude(false);
    setFallback(false);
    setSending(true);
    setStartError(null);
    const answer = await startLegatus(attempt.key, attempt.engine);
    setSending(false);
    if (answer.ok) { setFallback(answer.fallback); setRequest(null); await legatus.refresh(); return; }
    setOfferClaude(answer.offerClaude === true);
    if (answer.status === 403) setStartError(t("legatus.startOwnerOnly"));
    else if (answer.claude) setStartError(t(`legatus.claude.${answer.claude}`));
    else if (answer.cause) setStartError(t(`legatus.codex.${answer.cause}`));
    else setStartError(t("legatus.startRetry"));
    /* A refusal settled that key; a lost answer or a server fault leaves it for the retry. */
    if (answer.status >= 400 && answer.status < 500) setRequest(null);
  }, [request, legatus, t]);

  const origin = useLegatusOrigin(projectDisplayNames);
  const projectName = origin.projectName;

  /* The column's tab: «Needs you» until the operator picks another; a press on «Needs you» puts it back. */
  const [tab, setTab] = useState<DecisionTab>("decisions");
  /* Phone: the form the incident's link opened in the column under the card. */
  const [formFocus, setFormFocus] = useState<{ reviewId: string; nonce: number } | null>(null);
  const needsNonce = useLegatusNeedsRequest();
  const seatHolds = state === "running";
  useEffect(() => {
    /* While a seat runs its panel takes the request and opens its own column. */
    if (seatHolds) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a press elsewhere opens this column once
    if (takeLegatusNeedsRequest()) setTab("decisions");
  }, [needsNonce, seatHolds]);

  const legatusKey = read?.project ?? null;
  const workers = read?.workers ?? null;
  const engine = read?.seat?.engine ?? null;
  const incident = read?.incident ?? null;
  /* Legatus's chat, where «Change» in «Answered for you» leaves a draft when a form cannot open in the list. */
  const chat = read?.seat ? read.seat.conversationId ?? read.seat.path : null;
  const member = state === "member";
  const slots = useMemo<LegatusSeatSlots | undefined>(() => legatusKey ? {
    belowHeader: (
      <>
        {incident ? <LegatusIncident incident={incident} now={now} onOpenForm={(reviewId) => openOperatorDecisions({ project: legatusKey, reviewId })} /> : null}
        <LegatusSeatLines project={legatusKey} now={now} {...(initialSystem !== undefined ? { initialSystem } : {})} />
      </>
    ),
    facts: <LegatusFacts project={legatusKey} now={now} engine={engine} workers={workers} />,
    incident: incident !== null,
    column: (columnTab, onTab, focus) => <LegatusColumn project={legatusKey} tab={columnTab} onTab={onTab} focus={focus} count={waitingCount} chat={chat} />,
    count: waitingCount,
  } : undefined, [legatusKey, now, initialSystem, waitingCount, workers, engine, incident, chat]);

  /* The orchestrators stand in the seat's own column: its width, whether the
     default or one the operator dragged, so the screen has one left and one right edge. */
  const pageRef = useRef<HTMLDivElement>(null);
  const [seatWidth, setSeatWidth] = useState<number | null>(null);
  useEffect(() => {
    const page = pageRef.current;
    if (phone || !page || typeof ResizeObserver === "undefined") return;
    const seatNode = page.querySelector<HTMLElement>("[data-legatus-seat], [data-legatus-seat-placeholder]");
    if (!seatNode) return;
    const fit = () => setSeatWidth(seatNode.getBoundingClientRect().width || null);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(seatNode);
    return () => observer.disconnect();
  }, [phone, state, legatusKey]);

  const grid = (
    <OrchestratorGrid
      cards={read?.orchestrators ?? []}
      files={files}
      projectName={projectName}
      needsByProject={needsByProject}
      phone={phone}
      onOpenProject={onOpenProject}
    />
  );
  const failedLine = legatus.failed
    ? <p role="status" data-legatus-read-failed="" className="m-0 text-ui text-warning">{t("legatus.readFailed")}</p>
    : fallback && state !== "member" && (!read?.seat || read.seat.engine === "claude")
      ? <p role="status" data-legatus-fallback="" className="m-0 text-ui text-secondary">{t("legatus.fallback")}</p> : null;
  const quotaLine = read?.quotaWait ? (
    <p role="status" data-legatus-quota-wait="" className="m-0 rounded-surface border border-border bg-warning-soft px-3 py-2 text-ui text-warning">
      {t(`legatus.quotaWait.${read.quotaWait}`)}
    </p>
  ) : null;
  const notStarted = state === "loading" ? (
    <p role="status" className="m-0 flex items-center gap-2 px-3 py-3 text-ui text-muted"><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />{t("decisions.loading")}</p>
  ) : state === "member" ? <OwnerRuns /> : <NotStarted starting={state === "starting" || sending} onStart={() => void start()} error={startError} onClaude={offerClaude ? () => void start("claude") : undefined} />;

  if (phone) {
    return (
      <DecisionOriginProvider value={origin}>
        <MobileShell
          screen="board"
          title={<MobileBarTitle eyebrow={mobileShell?.workspaceEyebrow}>{t("legatus.title")}</MobileBarTitle>}
          titleLabel={t("mobile2.bar.switchProject")}
          titleOpens={mobileShell ? "projects" : undefined}
          host={mobileShell}
          /* Legatus's screen has no board, so no board menu. */
          menu={false}
        >
          <div data-legatus-screen={state} className="kb kb-viewer flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-6 pt-3">
            {failedLine}
            {quotaLine}
            {read?.seat && read.project ? (
              <MobileSeatCard project={read.project} projectName={t("legatus.title")} files={files} now={Math.floor(now / 1000)}
                onOpenConversation={(file) => onOpenConversation?.(file)}
                legatus={{
                  title: t("legatus.title"),
                  mark: <LegatusMark />,
                  facts: <LegatusFacts project={read.project} now={now} engine={engine} workers={workers} />,
                  action: <NeedsYouAction count={waitingCount} onOpen={() => {
                    setTab("decisions");
                    document.querySelector("[data-legatus-column]")?.scrollIntoView?.({ block: "start", behavior: "smooth" });
                  }} />,
                  ...(incident ? { incident: <LegatusIncident phone incident={incident} now={now} onOpenForm={(reviewId) => {
                    setTab("decisions");
                    setFormFocus((held) => ({ reviewId, nonce: (held?.nonce ?? 0) + 1 }));
                  }} /> } : {}),
                  section: <LegatusSeatLines project={read.project} now={now} tick={false} framed={false} {...(initialSystem !== undefined ? { initialSystem } : {})} />,
                }} />
            ) : (
              <section aria-label={t("legatus.title")} className="flex items-start gap-2 rounded-surface border border-border bg-card px-1 py-1">
                <span className="pl-2 pt-3"><LegatusMark /></span>
                {notStarted}
              </section>
            )}
            {/* The column grows with its rows under the screen's one scroll: a
                form opened here is read and answered without a second scroller. */}
            <section data-legatus-column-flow="" className="flex shrink-0 flex-col overflow-clip rounded-surface border border-border bg-card">
              <LegatusColumn project={read?.project ?? null} tab={tab} onTab={setTab} focus={formFocus} count={waitingCount} member={member} chat={chat} touch />
            </section>
            {grid}
          </div>
        </MobileShell>
      </DecisionOriginProvider>
    );
  }

  let seat: ReactNode;
  if (read?.seat && read.project && slots) {
    seat = <KanbanSeat project={read.project} projectName={t("legatus.title")} files={files} boardId={gridId} legatus={slots} />;
  } else {
    seat = (
      <section aria-label={t("legatus.title")} data-legatus-seat-placeholder={state}
        className="kb-viewer relative z-[3] mx-auto mt-[var(--kb-stack)] flex h-[min(75dvh,760px)] w-[calc(100%-2*var(--kb-edge))] max-w-[1040px] flex-col overflow-hidden rounded-surface border border-border bg-card shadow-1">
        <header className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
          <LegatusMark />
          <strong className="text-body text-primary">{t("legatus.title")}</strong>
        </header>
        {notStarted}
        <div className="flex min-h-0 flex-1 flex-col border-t border-border">
          <LegatusColumn project={read?.project ?? null} tab={tab} onTab={setTab} count={waitingCount} member={member} />
        </div>
      </section>
    );
  }
  return (
    <DecisionOriginProvider value={origin}>
      <div className="kb flex h-full min-h-0 min-w-0 flex-1 flex-col" data-legatus-screen={state} aria-label={t("legatus.screenAria")}>
        <DashboardBar
          lead={() => (
            <>
            <SidebarRestore />
            <h1 data-bar-whole="" className="m-0 flex min-w-0 items-center gap-1.5 text-body font-bold text-primary">
              <span className="truncate">{t("legatus.title")}</span>
              <span data-legatus-mark="" className="inline-flex shrink-0"><RoleAvatar role="legatus" size={18} /></span>
            </h1>
            </>
          )}
          status={null}
          find={null}
          trail={() => null}
        />
        <div className="kb-body">
          <div className="kb-pane">
            <div className="kb-page" ref={pageRef}>
              {failedLine ? <div className={`kb-viewer pt-2 ${SEAT_COLUMN}`} style={seatWidth ? { width: seatWidth } : undefined}>{failedLine}</div> : null}
              {quotaLine ? <div className={`kb-viewer pt-2 ${SEAT_COLUMN}`} style={seatWidth ? { width: seatWidth } : undefined}>{quotaLine}</div> : null}
              {seat}
              <div id={gridId} tabIndex={-1} data-legatus-grid-column="" className={`kb-viewer pb-6 pt-4 outline-none ${SEAT_COLUMN}`} style={seatWidth ? { width: seatWidth } : undefined}>{grid}</div>
            </div>
          </div>
        </div>
      </div>
    </DecisionOriginProvider>
  );
}
