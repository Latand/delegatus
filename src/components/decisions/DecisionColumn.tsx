"use client";

import { MessageCircleQuestionMark } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { ChevronRight } from "@/components/icons";
import { ReportLog } from "@/components/orchestrator/reportLog/ReportLog";
import { useAllPrototypeNotices, usePrototypeNoticesFor, useSecretRequestCount } from "@/components/prototypeReview/prototypeReviewStore";
import { SCROLL_FADE } from "@/components/scrollFade";
import { useLocale } from "@/lib/i18n";
import type { OperatorDecisionView } from "@/lib/prototypeReview/types";

import { NearestDeadline, noticeTimers, timerDeadline } from "./AnswerTimer";
import { DecisionCard, DecisionRecord, DecisionRow, WithdrawDecision } from "./DecisionCard";
import { useDecisionOrigin } from "./decisionOrigin";
import { SecretRequestCard } from "./SecretRequestCard";
import { ALL_DECISIONS, useOperatorDecisions } from "./useOperatorDecisions";
import { WaitCard } from "./WaitCard";

/*
 * Variant 3 of docs/design/operator-decision-forms.md: the column beside the
 * seat conversation holds two tabs, «Рішення» with every open decision of the
 * project and «Звіти» with the report log as it was. The newest decision is
 * listed first. One decision stands open as its form; the rest are folded to
 * their titles and open on a press, and a press on the open form's header folds
 * it too, until the operator opens one again or a request names one. «Needs
 * you» holds only the forms that wait for an answer (operator, 2026-12-04): a
 * saved answer whose delivery needs attention, and an access grant still
 * revocable, are records, listed with Retry and Revoke above the «Reports» log
 * (`SavedAnswers`); confirmed delivery leaves both, and the seat's feed keeps
 * its record. A secret request stands as its short card until the operator
 * opens it (`WaitCard`).
 */

/** «Answered for you» exists only in the Legatus column (docs/design/legatus/build-plan.md, slice 4). */
export type DecisionTab = "decisions" | "reports" | "answered";

/** The column's tab when the operator has not picked one: decisions while any wait. */
export function defaultDecisionTab(open: number): DecisionTab {
  return open > 0 ? "decisions" : "reports";
}

/** The column's order: the nearest running deadline first, forms with no
    running deadline (cancelled, only the operator's, none yet) after them, the
    newest asked first. The read lists them oldest first, so equal times keep
    the later one of the read on top. */
export function decisionsByDeadline(decisions: readonly OperatorDecisionView[]): OperatorDecisionView[] {
  const at = (decision: OperatorDecisionView) => { const time = Date.parse(decision.createdAt); return Number.isNaN(time) ? 0 : time; };
  return [...decisions].reverse().sort((a, b) => compareByDeadline(timerDeadline(a.timer), timerDeadline(b.timer), at(a), at(b)));
}

function compareByDeadline(deadlineA: number | null, deadlineB: number | null, createdA: number, createdB: number): number {
  if (deadlineA !== null && deadlineB !== null) return deadlineA - deadlineB || createdB - createdA;
  if (deadlineA !== null) return -1;
  if (deadlineB !== null) return 1;
  return createdB - createdA;
}

/** How many decisions wait in a project: the page's one poll already counts
    them. An answered form whose delivery needs attention waits on nobody: its
    record, with Retry, stands in «Reports» (`SavedAnswers`) and leaves both this
    count and the «Needs you» list, the same rule as `needsYouHolds`, so the
    tab, the strip and the seat chip agree with the header and the rows. */
export function useOpenDecisionCount(project: string): number {
  const awaitingAnswers = usePrototypeNoticesFor(project).filter((notice) => !notice.undelivered).length;
  return awaitingAnswers + useSecretRequestCount(project);
}

export function DecisionList({ project, active = true, focus, touch = false, initial, records = false }: {
  project: string;
  active?: boolean;
  /** The saved answers instead of the open forms: the records «Reports» lists
      above its log. Draws nothing while none is held. */
  records?: boolean;
  /** The decision a request asked to open; its nonce opens it again. */
  focus?: { reviewId?: string; nonce: number } | null;
  /** The phone's sheet: 44 px rows and the frames drawn small. */
  touch?: boolean;
  /** A known list, drawn without a read (the evidence drivers pass one). */
  initial?: OperatorDecisionView[];
}) {
  const { t } = useLocale();
  const read = useOperatorDecisions(project, active, initial);
  const [picked, setPicked] = useState<string | null>(focus?.reviewId ?? null);
  const [feedback, setFeedback] = useState<{ text: string; error?: true } | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 5000);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  /* Folded by the operator: a view state for this list only, never an answer. */
  const [collapsed, setCollapsed] = useState(false);
  /* The control a press on a row or a header hands the keyboard focus to. */
  const follow = useRef<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const origin = useDecisionOrigin();
  /* The status line stands above the list, so a list left scrolled down hides it. */
  useEffect(() => {
    if (feedback) listRef.current?.scrollTo?.({ top: 0 });
  }, [feedback]);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const node = listRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(node);
    setWidth(node.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, []);
  const [seenFocus, setSeenFocus] = useState(focus?.nonce ?? null);
  if (focus && focus.nonce !== seenFocus) {
    setSeenFocus(focus.nonce);
    if (focus.reviewId) {
      setPicked(focus.reviewId);
      setCollapsed(false);
    }
  }
  /* The form last shown stays open while reads add newer ones above it; the
     newest is the default only on the first draw and once the shown form leaves. */
  const [held, setHeld] = useState<string | null>(null);
  /* The same set the header, the tab and the badge count: a form without an
     answer, and a secret request. A saved answer is a record, listed apart. */
  const decisions = decisionsByDeadline(read.decisions ?? []).filter(decision => records === Boolean(decision.decision));
  const rows = [
    ...decisions.map(decision => ({ id: decision.id, at: Date.parse(decision.createdAt) || 0, deadline: timerDeadline(decision.timer), decision })),
    ...(records ? [] : read.secretRequests ?? []).map(secret => ({ id: secret.id, at: secret.createdAt, deadline: null, secret })),
  ].sort((a, b) => compareByDeadline(a.deadline, b.deadline, a.at, b.at));
  const expanded = collapsed ? null : rows.find(row => row.id === picked) ?? rows.find(row => row.id === held) ?? rows.find(row => "decision" in row) ?? null;
  if (expanded && expanded.id !== held) setHeld(expanded.id);
  /* A request that named a form brings it into the column's view; a first
     paint scrolls nothing, so the board around the column stays put. */
  const expandedId = expanded?.id ?? null;
  const focusedReview = focus?.reviewId ?? null;
  useEffect(() => {
    if (seenFocus === null || !expandedId || focusedReview !== expandedId) return;
    listRef.current?.querySelector<HTMLElement>(`[data-decision-review="${expandedId}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [seenFocus, expandedId, focusedReview]);
  /* The pressed row or header leaves the page as it turns: its counterpart takes the focus. */
  useEffect(() => {
    const id = follow.current;
    if (!id) return;
    follow.current = null;
    const target = expandedId === id
      ? listRef.current?.querySelector<HTMLElement>(`[data-decision-review="${id}"] [data-decision-collapse]`)
      : listRef.current?.querySelector<HTMLElement>(`[data-decision-row="${id}"]`);
    target?.focus({ preventScroll: true });
  }, [expandedId]);
  useEffect(() => {
    const list = listRef.current;
    const cardContainer = list?.querySelector<HTMLElement>("[data-secret-request]");
    if (!list || !cardContainer) return;
    const fit = () => {
      if (list.querySelector("[data-decision-feedback]")) return;
      const viewport = list.getBoundingClientRect();
      const card = cardContainer.getBoundingClientRect();
      if (card.bottom > viewport.bottom && card.top > viewport.top + 6) list.scrollTop += card.top - viewport.top - 6;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(cardContainer);
    observer.observe(list);
    return () => observer.disconnect();
  }, [expandedId]);
  const open = (id: string) => { follow.current = id; setPicked(id); setCollapsed(false); };
  const collapse = (id: string) => { follow.current = id; setCollapsed(true); };
  /* The card is the column's width less its gutter; a narrow column keeps the title. */
  const narrow = touch || (width > 0 && width < 460);
  const columns = width >= 624 && !touch ? 2 : 1;
  const withdraw = (decision: OperatorDecisionView) => (
    <WithdrawDecision busy={read.withdrawing === decision.id} failed={read.withdrawError === decision.id} onWithdraw={() => void read.withdraw(decision)} />
  );
  /* The records section stands only while it holds one. */
  if (records && (!read.loaded || !rows.length) && !feedback) return null;
  let body: ReactNode;
  if (!read.loaded) {
    body = <p role="status" data-decision-list-state={read.failed ? "failed" : "loading"} className="m-0 px-1 py-2 text-body text-muted">{t(read.failed ? "decisions.failed" : "decisions.loading")}</p>;
  } else if (!rows.length) {
    body = <p data-decision-list-empty="" className="m-0 px-1 py-2 text-body text-muted">{t("decisions.empty")}</p>;
  } else {
    body = rows.map(row => {
      if ("secret" in row) {
        const { secret } = row;
        const reason = t("secretRequest.titleFor", { target: secret.purpose.split(/\r?\n/, 1)[0] ?? "" });
        return row.id === expanded?.id
          ? <SecretRequestCard key={row.id} request={secret} onCollapse={() => collapse(row.id)}
            onUpdate={(answer, status) => { read.updateSecrets(secret, answer); if (status) setFeedback(status); }} />
          : <WaitCard key={row.id} toggleId={row.id} reason={reason} clip where={origin ? origin.projectName(secret.project) : null}
            open={false} onToggle={() => open(row.id)} />;
      }
      const { decision } = row;
      return decision.id === expanded?.id
      ? decision.decision
        ? <DecisionRecord key={decision.id} decision={decision} withdraw={withdraw(decision)} onCollapse={() => collapse(decision.id)}
          onRetry={() => void read.answer(decision.id, { retry: true }, decision)}
          retryError={read.error?.reviewId === decision.id && read.error.kind !== "revoke" ? read.error.message : null}
          onRevoke={() => read.answer(decision.id, { chosen: [], comment: "",
          answers: (decision.questions ?? []).map(question => ({ questionId: question.id, options: [0] })) }, decision)}
          revokeError={read.error?.reviewId === decision.id && read.error.kind !== "retry" ? read.error.message : null} />
        : <DecisionCard key={decision.id} decision={decision} narrow={narrow} columns={columns} onAnswer={read.answer} error={read.error?.reviewId === decision.id ? read.error.message : null} onCollapse={() => collapse(decision.id)} withdraw={withdraw(decision)}
          onTimer={(action) => void read.timer(decision, action)} timerBusy={read.timing === decision.id}
          timerError={read.timerError?.reviewId === decision.id ? read.timerError.message : null} />
      : <DecisionRow key={decision.id} decision={decision} onOpen={() => open(decision.id)} />;
    });
  }
  /* Containment is for a list that scrolls itself. In a phone sheet and on the phone Legatus screen the list
     grows to its rows and the sheet's body or the screen scrolls; contained there, a finger on a card moves
     nothing, so the drag passes through to that scroller. */
  return (
    <div
      ref={listRef}
      role="region"
      aria-label={t(records ? "decisions.recordsTitle" : "decisions.listAria")}
      data-decision-list={records ? undefined : rows.length}
      data-decision-records={records ? rows.length : undefined}
      data-decision-expanded={expandedId ?? ""}
      className={`flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-y-contain [[data-mobile2-sheet-body]_&]:overscroll-y-auto [[data-legatus-column-flow]_&]:overscroll-y-auto ${records ? "max-h-[50%] shrink-0 border-b border-border px-3 pb-3 pt-3" : `flex-1 ${touch ? "px-3 pb-4 pt-3" : `px-3 pt-3 ${SCROLL_FADE}`}`}`}
    >
      {records ? <h3 className="m-0 px-1 text-label font-semibold uppercase tracking-wide text-muted">{t("decisions.recordsTitle")}</h3> : null}
      {feedback ? <p role={feedback.error ? "alert" : "status"} data-decision-feedback="" className={`m-0 px-1 py-1 text-ui [overflow-wrap:anywhere] ${feedback.error ? "text-danger" : "text-primary"}`}>{feedback.text}</p> : null}
      {body}
    </div>
  );
}

/** «Потрібні ви N» and «Звіти»: the column's two tabs. The first tab carries
    the header button's own name (docs/design/legatus/build-plan.md, slice 1). */
export function DecisionTabs({ tab, onTab, count, touch = false, answered = false }: {
  tab: DecisionTab; onTab: (tab: DecisionTab) => void; count: number; touch?: boolean;
  /** The Legatus column's third tab, «Answered for you», with no count. */
  answered?: boolean;
}) {
  const { t } = useLocale();
  const button = (id: DecisionTab, label: string, badge?: number) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      data-decision-tab={id}
      onClick={() => onTab(id)}
      className={`inline-flex ${touch ? "h-11" : "h-9"} items-center gap-1.5 border-b-2 px-2 text-ui font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40 ${tab === id ? "border-accent text-primary" : "border-transparent text-muted hover:text-primary"}`}
    >
      {label}
      {badge ? <span data-decision-tab-count={badge} className="rounded-full bg-accent px-1.5 text-caption font-bold leading-4 tabular-nums text-white">{badge}</span> : null}
    </button>
  );
  return (
    <div role="tablist" aria-label={t("decisions.tabsAria")} className="flex shrink-0 items-end gap-2 border-b border-border px-2">
      {button("decisions", t("decisions.tab"), count)}
      {button("reports", t("reportLog.title"))}
      {answered ? button("answered", t("decisions.answeredTab")) : null}
    </div>
  );
}

/** The desktop column: the tabs over the decisions or the report log. */
export function DecisionColumn({ project, tab, onTab, focus }: {
  project: string;
  tab: DecisionTab;
  onTab: (tab: DecisionTab) => void;
  focus?: { reviewId?: string; nonce: number } | null;
}) {
  const count = useOpenDecisionCount(project);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-card" data-decision-column={tab}>
      <DecisionTabs tab={tab} onTab={onTab} count={count} />
      {tab === "decisions"
        ? <DecisionList key={project} project={project} focus={focus} />
        : <><SavedAnswers project={project} /><ReportLog key={project} project={project} variant="column" headless /></>}
    </div>
  );
}

/** The saved answers that still need the operator's hand (a delivery to
    retry, an access grant to revoke): records, so outside «Needs you», above
    the «Reports» log of the same column or sheet. Nothing while none is held. */
export function SavedAnswers({ project, touch = false }: { project: string; touch?: boolean }) {
  return <DecisionList key={`records:${project}`} project={project} touch={touch} records />;
}

/** One line under the seat's header while decisions wait and the column is
    out of sight: «Потрібні ви · N ›», opening them, with the nearest deadline
    among `project`'s forms; `ALL_DECISIONS` (Legatus's seat, whose count is
    every project's) reads every project's. */
export function DecisionStripLine({ count, onOpen, touch = false, project }: { count: number; onOpen: () => void; touch?: boolean; project?: string }) {
  const { t } = useLocale();
  const everyProject = useAllPrototypeNotices();
  const scoped = usePrototypeNoticesFor(project === ALL_DECISIONS ? null : project ?? null);
  const notices = project === ALL_DECISIONS ? everyProject : scoped;
  if (!count) return null;
  return (
    <button
      type="button"
      data-decision-strip={count}
      aria-label={t("decisions.openAria")}
      onClick={onOpen}
      className={`flex ${touch ? "h-11" : "h-9"} w-full min-w-0 shrink-0 items-center gap-2 border-b border-border bg-accent-soft/60 px-3 text-left hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40`}
    >
      <MessageCircleQuestionMark className="h-4 w-4 shrink-0 text-accent" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-ui font-semibold text-primary">{t("decisions.waiting", { count })}</span>
      <NearestDeadline timers={noticeTimers(notices)} />
      <ChevronRight className="h-4 w-4 shrink-0 text-accent" aria-hidden />
    </button>
  );
}
