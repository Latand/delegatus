"use client";

import { LoaderCircle, Timer } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { appendComposerDraft } from "@/components/conversation/composerDraft";
import { DecisionQuestions, selectPrototypeAnswer } from "@/components/prototypeReview/DecisionQuestions";
import { fireTasksChanged, TASKS_CHANGED_EVENT } from "@/components/tasks/taskApi";
import { cachedProjectName } from "@/lib/client/projectNameCache";
import { projectLabel } from "@/lib/displayNames";
import { useLocale, type TFunction } from "@/lib/i18n";
import type { LegatusDecisionRow } from "@/lib/prototypeReview/legatusDecisions";
import { normalizePrototypeAnswers } from "@/lib/prototypeReview/questions";
import type { OperatorDecisionsRead, PrototypeAnswer, PrototypeQuestion } from "@/lib/prototypeReview/types";

import { AuthorBadge } from "./AuthorBadge";
import { DECISION_PRIMARY_BUTTON, decisionClock } from "./DecisionCard";
import { useDecisionOrigin } from "./decisionOrigin";
import { decisionsUrl } from "./useOperatorDecisions";

/*
 * «Answered for you» (docs/design/legatus/build-plan.md, slice 8): every
 * decision Legatus took for the operator, newest first, from the decision log
 * of #4689. A row says when, in which project and card, what was chosen and,
 * behind «Why», the reason Legatus had. From the row the operator takes a
 * decision as their own («It's mine», which keeps Legatus as its author) or
 * changes it: the form opens again under the row with the current answers, and
 * the change is saved as the operator's own revision. A form that can no
 * longer be read here becomes a draft in Legatus's chat.
 */

/** How often a visible list reads the log again, so a deadline's decision appears without a reload. */
export const ANSWERED_POLL_MS = 15_000;
export const ANSWERED_PAGE = 50;

type Row = LegatusDecisionRow;
type Page = { decisions: Row[]; nextBefore: string | null };
type Load = { state: "loading" } | { state: "failed" } | { state: "owner-only" } | { state: "ready"; rows: Row[]; nextBefore: string | null };
type RowNote = { kind: "owner-only" | "mine-failed" | "change-unavailable" | "change-in-chat" | "change-read-failed" } | { kind: "change-failed"; error: string };
type Amend = { reviewId: string; state: "opening" } | { reviewId: string; state: "open" | "saving"; project: string; questions: PrototypeQuestion[]; answers: PrototypeAnswer[]; comment: string };

/** Whether the answers and the shared comment would pass the server's own check: «Other» needs the comment. */
function savable(questions: readonly PrototypeQuestion[], answers: readonly PrototypeAnswer[], comment: string): boolean {
  try { normalizePrototypeAnswers(questions, answers, comment); return true; } catch { return false; }
}

/** The row's current choice after the operator's own change, drawn as the read draws one. */
function currentOf(questions: readonly PrototypeQuestion[], answers: readonly PrototypeAnswer[], at: string): NonNullable<Row["current"]> {
  return { author: "operator", at, chosen: questions.map(question => ({ questionId: question.id,
    labels: (answers.find(answer => answer.questionId === question.id)?.options ?? []).flatMap(index => question.options[index]?.label ?? []) })) };
}

const QUIET = "inline-flex h-6 shrink-0 items-center rounded-control px-1 text-label font-semibold text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-45 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:px-2";
const SECONDARY = "inline-flex h-9 shrink-0 items-center justify-center rounded-control border border-border bg-card px-3 text-ui font-semibold text-primary hover:border-accent/45 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 [@media(pointer:coarse)]:h-11";

const localeTag = (locale: string) => locale === "uk" ? "uk-UA" : "en-GB";
/** The row's moment: the time alone today, the date before it on another day. */
export function answeredWhen(at: string, locale: string, now = Date.now()): string {
  const when = new Date(at);
  const today = new Date(now);
  if (when.toDateString() === today.toDateString()) return decisionClock(at, locale);
  return new Intl.DateTimeFormat(localeTag(locale), { day: "numeric", month: "short", ...(when.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}), hour: "2-digit", minute: "2-digit" }).format(when);
}
const ruleDate = (at: string, locale: string) => new Intl.DateTimeFormat(localeTag(locale), { day: "numeric", month: "short", year: "numeric" }).format(new Date(at));

function labels(t: TFunction, chosen: ReadonlyArray<{ labels: string[] }>): string {
  const parts = chosen.map(entry => entry.labels.length ? entry.labels.join(", ") : t("decisions.answered.skipped"));
  return parts.join("; ");
}

/** The one line «Why» opens: the cited rule, the form's recommendation, or the plain fact that no reason was kept. */
function why(t: TFunction, locale: string, row: Row): string {
  if (row.rule) {
    const line = t("decisions.answered.whyRule", { date: ruleDate(row.rule.at, locale), text: row.rule.text });
    return row.rule.state === "active" ? line : `${line} ${t("decisions.answered.ruleRetired")}`;
  }
  if (row.chosen.length && row.chosen.every(entry => entry.recommended)) return t("decisions.answered.whyRecommended");
  return t("decisions.answered.whyNone");
}

async function readPage(before?: string): Promise<Page | "owner-only"> {
  const query = new URLSearchParams({ limit: String(ANSWERED_PAGE), ...(before ? { before } : {}) });
  const response = await fetch(`/api/legatus/decisions?${query}`, { cache: "no-store" });
  if (response.status === 403) return "owner-only";
  if (!response.ok) throw new Error(`decision log ${response.status}`);
  return await response.json() as Page;
}

export function AnsweredForYou({ touch = false, chat = null, initial, clock = Date.now }: {
  touch?: boolean;
  /** Legatus's conversation, where a change that cannot be made here goes as a draft. */
  chat?: string | null;
  /** A known first page, drawn without a read (the evidence drivers pass one). */
  initial?: Page;
  /** The list's clock, for «today» and for the moment of a change (fixed in tests). */
  clock?: () => number;
}) {
  const { t, locale } = useLocale();
  const origin = useDecisionOrigin();
  const [load, setLoad] = useState<Load>(() => initial ? { state: "ready", rows: initial.decisions, nextBefore: initial.nextBefore } : { state: "loading" });
  const [older, setOlder] = useState<"idle" | "reading" | "failed">("idle");
  const [open, setOpen] = useState<string | null>(null);
  const [notes, setNotes] = useState<Readonly<Record<string, RowNote>>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [amend, setAmend] = useState<Amend | null>(null);
  const sequence = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const savedReviewId = useRef<string | null>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const reviewId = savedReviewId.current;
    if (amend || !list || !reviewId) return;
    savedReviewId.current = null;
    const row = list.querySelector(`[data-answered-row="${window.CSS.escape(reviewId)}"]`);
    if (!row) return;
    const bounds = list.getBoundingClientRect();
    const { top, bottom } = row.getBoundingClientRect();
    // Align the collapsed row inside the list, below the tabs.
    if (top < bounds.top || bottom > bounds.bottom) list.scrollTop += top - bounds.top;
  }, [amend]);

  /* The first page again; older pages already shown stay under it. */
  const refresh = useCallback(async () => {
    const seq = ++sequence.current;
    try {
      const page = await readPage();
      if (seq !== sequence.current) return;
      if (page === "owner-only") { setLoad({ state: "owner-only" }); return; }
      setLoad(held => {
        if (held.state !== "ready" || !page.nextBefore) return { state: "ready", rows: page.decisions, nextBefore: page.nextBefore };
        const last = page.decisions.at(-1)!;
        const tail = held.rows.filter(row => row.at < last.at || (row.at === last.at && row.reviewId < last.reviewId));
        return { state: "ready", rows: [...page.decisions, ...tail], nextBefore: tail.length ? held.nextBefore : page.nextBefore };
      });
    } catch {
      if (seq === sequence.current) setLoad(held => held.state === "ready" ? held : { state: "failed" });
    }
  }, []);

  useEffect(() => {
    if (initial) return;
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the read sets state when its answer arrives */
    void refresh();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, ANSWERED_POLL_MS);
    const changed = () => { void refresh(); };
    window.addEventListener(TASKS_CHANGED_EVENT, changed);
    /* A read still out when the list closes lands on nothing. */
    const reads = sequence;
    return () => { ++reads.current; clearInterval(timer); window.removeEventListener(TASKS_CHANGED_EVENT, changed); };
  }, [initial, refresh]);

  const note = (id: string, value: RowNote | null) => setNotes(held => {
    const next = { ...held };
    if (value) next[id] = value; else delete next[id];
    return next;
  });

  const showOlder = async () => {
    if (load.state !== "ready" || !load.nextBefore) return;
    setOlder("reading");
    try {
      const page = await readPage(load.nextBefore);
      if (page === "owner-only") { setLoad({ state: "owner-only" }); return; }
      setLoad(held => held.state !== "ready" ? held : { state: "ready", nextBefore: page.nextBefore,
        rows: [...held.rows, ...page.decisions.filter(row => !held.rows.some(shown => shown.reviewId === row.reviewId))] });
      setOlder("idle");
    } catch { setOlder("failed"); }
  };

  const mine = async (row: Row) => {
    if (pending) return;
    setPending(row.reviewId);
    note(row.reviewId, null);
    try {
      const response = await fetch(`/api/legatus/decisions/${encodeURIComponent(row.reviewId)}/mine`, { method: "POST" });
      if (response.status === 403) { note(row.reviewId, { kind: "owner-only" }); return; }
      if (response.status === 404) { setStatus(t("decisions.answered.expired")); await refresh(); return; }
      if (!response.ok) throw new Error(String(response.status));
      const body = await response.json() as { mine: NonNullable<Row["mine"]> };
      setLoad(held => held.state !== "ready" ? held : { ...held, rows: held.rows.map(entry => entry.reviewId === row.reviewId ? { ...entry, mine: body.mine } : entry) });
    } catch { note(row.reviewId, { kind: "mine-failed" }); }
    finally { setPending(null); }
  };

  /* A form that cannot open here goes to Legatus's chat as a draft the operator finishes and sends. */
  const changeInChat = (row: Row) => {
    if (!chat) { note(row.reviewId, { kind: "change-unavailable" }); return; }
    appendComposerDraft(chat, t("decisions.answered.chatDraft", { subject: row.subject, project: origin?.projectName(row.project) ?? projectLabel(t, row.project, cachedProjectName(row.project)), time: answeredWhen(row.at, locale, clock()) }));
    note(row.reviewId, { kind: "change-in-chat" });
  };

  const change = async (row: Row) => {
    if (amend?.reviewId === row.reviewId) { setAmend(null); return; }
    note(row.reviewId, null);
    setAmend({ reviewId: row.reviewId, state: "opening" });
    let body: OperatorDecisionsRead | null;
    try {
      const response = await fetch(decisionsUrl(row.project, row.reviewId), { cache: "no-store" });
      if (!response.ok && response.status !== 404) throw new Error(String(response.status));
      body = response.ok ? await response.json() as OperatorDecisionsRead : null;
    } catch {
      /* A failed read proves nothing about the form: say so and let «Change» try again. */
      setAmend(null);
      note(row.reviewId, { kind: "change-read-failed" });
      return;
    }
    const round = body?.round;
    /* Only proof sends the change to the chat: no such round here, a later round retired it, or it is not a questionnaire. */
    if (!round?.decision || !round.questions?.length || round.supersededBy || round.variants.length) {
      setAmend(null);
      changeInChat(row);
      return;
    }
    const questions = round.questions;
    /* A reply's own words (Telegram) are not editable here; the options it took are. */
    const answers = questions.map(question => {
      const held = round.decision?.answers?.find(answer => answer.questionId === question.id);
      if (!held) return { questionId: question.id, options: [] };
      return { questionId: held.questionId, options: held.options, ...(held.other ? { other: true as const } : {}), ...(held.skipped ? { skipped: true as const } : {}) };
    });
    setAmend({ reviewId: row.reviewId, state: "open", project: body!.project ?? row.project, questions, answers, comment: round.decision.comment ?? "" });
  };

  const saveChange = async () => {
    if (amend?.state !== "open" || !savable(amend.questions, amend.answers, amend.comment)) return;
    const held = amend;
    setAmend({ ...held, state: "saving" });
    try {
      const response = await fetch("/api/projects/decisions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: held.project, reviewId: held.reviewId, chosen: [], comment: held.comment, answers: held.answers }),
      });
      if (!response.ok) {
        const refusal = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(refusal?.error ?? String(response.status));
      }
      savedReviewId.current = held.reviewId;
      setAmend(null);
      /* The row shows the change at once, wherever it sits: a refresh re-reads the first page only. */
      const current = currentOf(held.questions, held.answers, new Date(clock()).toISOString());
      setLoad(shown => shown.state !== "ready" ? shown : { ...shown, rows: shown.rows.map(entry => entry.reviewId === held.reviewId ? { ...entry, current } : entry) });
      fireTasksChanged();
      await refresh();
    } catch (failure) {
      setAmend({ ...held, state: "open" });
      note(held.reviewId, { kind: "change-failed", error: failure instanceof Error ? failure.message : String(failure) });
    }
  };

  const frame = `flex min-h-0 flex-1 flex-col overflow-y-auto ${touch ? "px-3 pb-4 pt-3" : "p-3"}`;
  let body;
  if (load.state === "loading") {
    body = <p role="status" data-answered-state="loading" className="m-0 flex items-center gap-2 px-1 py-2 text-ui text-muted"><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />{t("decisions.answered.loading")}</p>;
  } else if (load.state === "failed") {
    body = (
      <div role="alert" data-answered-state="failed" className="flex flex-wrap items-center gap-2 px-1 py-2">
        <p className="m-0 text-ui text-danger">{t("decisions.answered.failed")}</p>
        <button type="button" data-answered-retry="" className={SECONDARY} onClick={() => { setLoad({ state: "loading" }); void refresh(); }}>{t("decisions.answered.retry")}</button>
      </div>
    );
  } else if (load.state === "owner-only") {
    body = <p data-answered-state="owner-only" className="m-0 px-1 py-2 text-body text-muted">{t("decisions.answered.ownerOnly")}</p>;
  } else if (!load.rows.length) {
    body = <p data-decision-answered-empty="" data-answered-state="empty" className="m-0 px-1 py-2 text-body text-muted">{t("decisions.answeredEmpty")}</p>;
  } else {
    body = (
      <>
        <ul data-answered-list={load.rows.length} className="m-0 flex list-none flex-col p-0">
          {load.rows.map(row => {
            const whyOpen = open === row.reviewId;
            const whyId = `answered-why-${row.reviewId}`;
            const rowNote = notes[row.reviewId];
            const project = origin?.projectName(row.project) ?? projectLabel(t, row.project, cachedProjectName(row.project));
            const where = row.taskTitle ? `${project} › ${row.taskTitle}` : project;
            const editing = amend?.reviewId === row.reviewId ? amend : null;
            return (
              <li key={row.reviewId} data-answered-row={row.reviewId} className="flex flex-col gap-1 border-b border-border px-1 py-2.5 last:border-b-0">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <AuthorBadge author="legatus" />
                  <time dateTime={row.at} className="shrink-0 text-label tabular-nums text-muted">{answeredWhen(row.at, locale, clock())}</time>
                  <span data-answered-where="" className="min-w-0 flex-1 truncate text-label text-secondary" title={where}>{where}</span>
                  <button type="button" data-answered-why-toggle="" aria-expanded={whyOpen} aria-controls={whyId} className={QUIET}
                    onClick={() => setOpen(whyOpen ? null : row.reviewId)}>
                    {t("decisions.answered.why")} <span aria-hidden className={`ml-0.5 inline-block transition-transform ${whyOpen ? "rotate-90" : ""}`}>›</span>
                  </button>
                </div>
                <p className="m-0 text-body font-semibold text-primary [overflow-wrap:anywhere]">{row.subject}</p>
                {whyOpen ? <p id={whyId} data-answered-why="" className="m-0 text-ui text-secondary [overflow-wrap:anywhere]">{why(t, locale, row)}</p> : null}
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <p data-answered-chosen="" className={`m-0 flex min-w-0 flex-1 items-start gap-1 text-ui text-primary [overflow-wrap:anywhere] ${row.current ? "text-muted" : ""}`}>
                    {row.afterDeadline ? <Timer aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" /> : null}
                    <span>{t(row.afterDeadline ? "decisions.answered.chosenAfterDeadline" : "decisions.answered.chosen", { labels: labels(t, row.chosen) })}</span>
                  </p>
                  <span className="flex shrink-0 items-center gap-1">
                    {!row.current && !row.mine ? <button type="button" data-answered-mine="" className={QUIET} disabled={pending === row.reviewId} onClick={() => void mine(row)}>{t("decisions.answered.mine")}</button> : null}
                    <button type="button" data-answered-change="" aria-expanded={!!editing} className={QUIET} disabled={editing?.state === "opening" || editing?.state === "saving"}
                      onClick={() => void change(row)}>{t("decisions.answered.change")}</button>
                  </span>
                </div>
                {!row.current && row.mine ? (
                  <p data-answered-mine-saved="" className="m-0 text-label text-muted">{t("decisions.answered.mineSaved", { time: answeredWhen(row.mine.at, locale, clock()) })}</p>
                ) : null}
                {row.current ? (
                  <p data-answered-current={row.current.author} className="m-0 text-ui text-primary [overflow-wrap:anywhere]">
                    {t(row.current.author === "operator" ? "decisions.answered.changed" : "decisions.answered.changedByMember", { time: answeredWhen(row.current.at, locale, clock()), labels: labels(t, row.current.chosen) })}
                  </p>
                ) : null}
                {rowNote ? (
                  <p role={rowNote.kind === "change-in-chat" ? "status" : "alert"} data-answered-note={rowNote.kind}
                    className={`m-0 text-ui ${rowNote.kind === "change-in-chat" ? "text-secondary" : "text-danger"}`}>
                    {rowNote.kind === "change-failed" ? t("decisions.answered.changeFailed", { error: rowNote.error }) : t(NOTE[rowNote.kind])}
                  </p>
                ) : null}
                {editing?.state === "opening" ? <p role="status" className="m-0 flex items-center gap-2 text-ui text-muted"><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />{t("decisions.answered.changeOpening")}</p> : null}
                {editing && editing.state !== "opening" ? (() => {
                  const ready = savable(editing.questions, editing.answers, editing.comment);
                  const other = editing.answers.some(answer => answer.other);
                  return (
                    <div data-answered-amend="" className="mt-1 flex flex-col gap-2 rounded-surface border border-border bg-sunken/55 p-2">
                      <DecisionQuestions questions={editing.questions} answers={editing.answers} open={editing.state === "open"} boxed={false}
                        onSelect={(questionId, option) => setAmend(held => held?.state === "open" ? { ...held, answers: selectPrototypeAnswer(held.questions, held.answers, questionId, option) } : held)} />
                      <textarea rows={1} value={editing.comment} data-answered-amend-comment="" aria-label={t("proto.comment")} placeholder={t("proto.q.commentPlaceholder")}
                        disabled={editing.state === "saving"}
                        className="max-h-32 min-h-8 w-full resize-none rounded-control border border-border bg-canvas px-2.5 py-1 text-body text-primary outline-none placeholder:text-muted [field-sizing:content] focus:border-accent/60 [@media(pointer:coarse)]:min-h-10"
                        onChange={event => { const comment = event.target.value; setAmend(held => held?.state === "open" ? { ...held, comment } : held); }} />
                      {ready ? null : <p role="status" data-answered-amend-hint="" className="m-0 text-label text-muted">{t(other && !editing.comment.trim() ? "proto.q.otherNeedsComment" : "proto.q.answerAll")}</p>}
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <button type="button" data-answered-amend-cancel="" className={SECONDARY} onClick={() => setAmend(null)}>{t("decisions.answered.changeCancel")}</button>
                        <button type="button" data-answered-amend-save="" className={DECISION_PRIMARY_BUTTON} disabled={editing.state === "saving" || !ready} onClick={() => void saveChange()}>
                          {editing.state === "saving" ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : null}{t("decisions.answered.changeSave")}
                        </button>
                      </div>
                    </div>
                  );
                })() : null}
              </li>
            );
          })}
        </ul>
        {load.nextBefore ? (
          <div className="flex flex-wrap items-center gap-2 px-1 pt-2">
            <button type="button" data-answered-older="" className={SECONDARY} disabled={older === "reading"} onClick={() => void showOlder()}>{t("decisions.answered.older")}</button>
            {older === "failed" ? <p role="alert" className="m-0 text-ui text-danger">{t("decisions.answered.failed")}</p> : null}
          </div>
        ) : null}
      </>
    );
  }
  return (
    <div ref={listRef} role="region" aria-label={t("decisions.answeredTab")} data-decision-answered="" className={frame}>
      {status ? <p role="status" data-answered-status="" className="m-0 px-1 py-1 text-ui text-secondary">{status}</p> : null}
      {body}
    </div>
  );
}

const NOTE = {
  "owner-only": "decisions.answered.ownerOnly",
  "mine-failed": "decisions.answered.mineFailed",
  "change-unavailable": "decisions.answered.changeUnavailable",
  "change-in-chat": "decisions.answered.changeInChat",
  "change-read-failed": "decisions.answered.changeReadFailed",
} as const;
