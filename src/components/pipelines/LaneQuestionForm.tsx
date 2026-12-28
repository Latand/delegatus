"use client";

import { Loader2, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";

import { DECISION_BRAND_BUTTON, DECISION_SECONDARY_BUTTON } from "@/components/decisions/DecisionCard";
import { browserPipelinePorts, isStageChanged, type PipelinePorts } from "@/components/kanban/pipelinePorts";
import { useLocale } from "@/lib/i18n";
import { MAX_DECISION_ANSWER_CHARS, type Pipeline } from "@/lib/pipelines/types";

import { laneAnswerDelivery, laneQuestion, type LaneQuestion } from "./laneQuestion";

/*
 * The answer to a lane's question, in the lane's own answer panel (#5088).
 *
 * It sends `resolve-decision` over the same `PATCH /api/pipelines/:id` the
 * seat's MCP call reaches, so the engine checks the same fences: the stage and
 * the attempt the question came from and the revision the form read when it
 * opened. The browser is the operator, so no orchestrator seat takes part and
 * a dead seat changes nothing here.
 *
 * A refused revision is never resent: the form says the lane changed and
 * offers Refresh, which reads the lane again and keeps the typed answer. A
 * write with no answer is resent only with the same request id and the same
 * fences, which the engine replays instead of answering twice.
 *
 * The form is the Viewer's decision form, drawn by its own utilities wherever
 * it stands, so on the board its root is a `.kb-viewer` region: the board's
 * reset of bare buttons (kanbanBoard.css) would otherwise strip the Answer
 * and Refresh buttons to text.
 *
 * Its first line is the panel's one status line for the stop, and it carries
 * the question beneath it; the panel around it draws no second one. The line
 * says only that the answer is awaited: the card's head and its chronology
 * already say which stage asked. The question stands bare, as DecisionCard's
 * questions do, so only the answer field reads as a field.
 */

const FIELD = "min-h-16 w-full min-w-0 resize-y rounded-control border border-border bg-canvas px-2.5 py-1.5 text-body text-primary outline-none placeholder:text-muted focus:border-accent/60 [@media(pointer:coarse)]:min-h-20";

/** The typed answer and its in-flight request survive the form unmounting
    (a fold, the card closing, the Stages sheet opening over it), per question. */
interface HeldAnswer {
  text: string;
  /** Set once a write went out with no answer: a resend reuses it whole. */
  sent?: { requestId: string; answer: string; revision: string };
}
const held = new Map<string, HeldAnswer>();
const questionKey = (question: LaneQuestion) => `${question.pipelineId}\u0000${question.stage.id}\u0000${question.attempt}`;

export function resetLaneQuestionDraftsForTests(): void {
  held.clear();
}

const mintRequestId = (): string => (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
  ? `board-answer-${crypto.randomUUID()}`
  : `board-answer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

type ReadState =
  | { kind: "reading" }
  | { kind: "ready"; revision: string }
  /** The lane could not be read: nothing can be sent without its revision. */
  | { kind: "unread" }
  /** The lane read back no longer waits on this question. */
  | { kind: "moved" };

type Phase =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent" }
  | { kind: "stale" }
  | { kind: "refused"; error: string }
  | { kind: "unknown"; error: string };

/** Reads, fences and sends one answer. Every form that draws a stage's question answers through it. */
export function useLaneAnswer(question: LaneQuestion, stageName: string, ports: PipelinePorts = browserPipelinePorts) {
  const { t } = useLocale();
  const key = questionKey(question);
  const [text, setText] = useState(() => held.get(key)?.text ?? "");
  const [read, setRead] = useState<ReadState>({ kind: "reading" });
  const [phase, setPhase] = useState<Phase>(() => held.get(key)?.sent ? { kind: "unknown", error: "" } : { kind: "idle" });
  const [nonce, setNonce] = useState(0);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  /* The revision travels with the answer: it is read when the question opens
     and again on Refresh, never silently before a send. */
  useEffect(() => {
    let current = true;
    void ports.read(question.pipelineId).then((answer) => {
      if (!current) return;
      if (!answer?.revision) { setRead({ kind: "unread" }); return; }
      const now = laneQuestion(answer.pipeline);
      if (!now || now.stage.id !== question.stage.id || now.attempt !== question.attempt) { setRead({ kind: "moved" }); return; }
      setRead({ kind: "ready", revision: answer.revision });
    });
    return () => { current = false; };
  }, [ports, question.pipelineId, question.stage.id, question.attempt, nonce]);

  const edit = (value: string) => {
    setText(value);
    held.set(key, { ...held.get(key), text: value });
  };

  const refresh = () => {
    ports.refresh();
    setRead({ kind: "reading" });
    setPhase({ kind: "idle" });
    setNonce((value) => value + 1);
  };

  const send = async () => {
    const pending = held.get(key)?.sent;
    const answer = pending?.answer ?? text.trim();
    const revision = pending?.revision ?? (read.kind === "ready" ? read.revision : null);
    if (!answer || !revision || phase.kind === "sending") return;
    const requestId = pending?.requestId ?? mintRequestId();
    held.set(key, { text, sent: { requestId, answer, revision } });
    setPhase({ kind: "sending" });
    const result = await ports.patch(question.pipelineId, {
      action: "resolve-decision",
      clientRequestId: requestId,
      answer,
      expectedStageId: question.stage.id,
      expectedAttempt: question.attempt,
      expectedRevision: revision,
    });
    if (result.ok) {
      held.delete(key);
      if (live.current) { setText(""); setPhase({ kind: "sent" }); }
      return;
    }
    if (result.unknown) {
      if (live.current) setPhase({ kind: "unknown", error: result.error });
      return;
    }
    /* An explained refusal took no effect: the key is free again. */
    held.set(key, { text });
    if (!live.current) return;
    setPhase(isStageChanged(result) ? { kind: "stale" } : { kind: "refused", error: result.error });
  };

  const sending = phase.kind === "sending";
  const resend = phase.kind === "unknown";
  const ready = read.kind === "ready" && !sending && phase.kind !== "sent" && phase.kind !== "stale";
  const valid = text.trim() !== "" && text.length <= MAX_DECISION_ANSWER_CHARS;
  const tooltip = t("laneQuestion.tooltip", { id: question.stage.id, attempt: question.attempt });
  const status = ((): { tone: string; line: string; title?: string } | null => {
    if (phase.kind === "sent") return { tone: "text-success", line: t("laneQuestion.sent", { stage: stageName }) };
    if (phase.kind === "stale") return { tone: "text-danger", line: t("laneQuestion.stale") };
    /* The engine's own words stay in the tooltip: they are English and name ids. */
    if (phase.kind === "refused") return { tone: "text-danger", line: t("laneQuestion.refused"), title: phase.error };
    if (phase.kind === "unknown") return { tone: "text-warning", line: phase.error ? t("laneQuestion.unknown") : t("laneQuestion.unknownEarlier"), title: phase.error || undefined };
    if (read.kind === "moved") return { tone: "text-secondary", line: t("laneQuestion.moved") };
    if (read.kind === "unread") return { tone: "text-danger", line: t("laneQuestion.unread") };
    return null;
  })();
  return {
    status, tooltip, sending, resend, send, refresh,
    canSend: ready && valid,
    reading: read.kind === "reading",
    sent: phase.kind === "sent",
    stale: phase.kind === "stale" || read.kind === "moved" || read.kind === "unread",
    /** What the form's root says of itself, for the driver and for the card that focuses it. */
    root: {
      "data-lane-question": question.pipelineId,
      "data-lane-question-stage": question.stage.id,
      "data-lane-question-phase": phase.kind,
      "data-lane-question-read": read.kind,
      "aria-label": t("laneQuestion.aria", { stage: stageName }),
    },
    note: phase.kind === "idle" ? read.kind : phase.kind,
    field: {
      value: text,
      "data-lane-question-field": "",
      disabled: sending || resend,
      maxLength: MAX_DECISION_ANSWER_CHARS,
      onChange: (event: ChangeEvent<HTMLTextAreaElement>) => edit(event.target.value),
      onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); if (ready && valid) void send(); }
      },
    },
  };
}

export function LaneQuestionForm({ question, stageName, showText = true, ports }: {
  question: LaneQuestion;
  stageName: string;
  /** False where the stage's question already stands above the form. */
  showText?: boolean;
  ports?: PipelinePorts;
}) {
  const { t } = useLocale();
  const { status, tooltip, sending, resend, send, refresh, canSend, reading, sent, stale, root, note, field } = useLaneAnswer(question, stageName, ports);
  return (
    <section
      {...root}
      className="kb-viewer flex min-w-0 flex-col gap-1.5"
      onClick={(event) => event.stopPropagation()}
    >
      <p data-lane-question-status="" title={tooltip} className="m-0 min-w-0 text-label font-semibold text-warning [overflow-wrap:anywhere]">
        {t("laneQuestion.status")}
      </p>
      {showText ? <p data-lane-question-text="" data-stage-question={question.stage.id} tabIndex={0} className="m-0 max-h-48 min-w-0 overflow-y-auto whitespace-pre-wrap text-ui text-primary [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
        {question.text}
      </p> : null}
      {sent ? null : <textarea {...field} rows={2} aria-label={t("laneQuestion.field")} placeholder={t("laneQuestion.placeholder")} className={FIELD} />}
      {status ? <p role={status.tone === "text-danger" ? "alert" : "status"} data-lane-question-note={note} title={status.title} className={`m-0 min-w-0 text-label font-semibold ${status.tone} [overflow-wrap:anywhere]`}>{status.line}</p> : null}
      {sent ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {resend ? (
            <button type="button" data-lane-question-resend="" className={DECISION_BRAND_BUTTON} onClick={() => void send()}>
              <RotateCw className="h-3.5 w-3.5" aria-hidden />{t("laneQuestion.resend")}
            </button>
          ) : (
            <button type="button" data-lane-question-send="" className={DECISION_BRAND_BUTTON} disabled={!canSend} onClick={() => void send()}>
              {sending || reading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
              {t(sending ? "laneQuestion.sending" : "proto.answer")}
            </button>
          )}
          {stale ? (
            <button type="button" data-lane-question-refresh="" className={DECISION_SECONDARY_BUTTON} onClick={refresh}>
              <RotateCw className="h-3.5 w-3.5" aria-hidden />{t("laneQuestion.refresh")}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** An accepted answer still on its way to its stage, said as a status line
    that leads with where it stands; the request and attempt are its tooltip. */
export function LaneAnswerDeliveryLine({ pipeline, nameOf }: { pipeline: Pipeline; nameOf: (stageId: string) => string }) {
  const { t } = useLocale();
  const delivery = laneAnswerDelivery(pipeline);
  if (!delivery) return null;
  const stage = nameOf(delivery.answer.stageId);
  return (
    <p
      role="status"
      data-lane-answer-delivery={delivery.state}
      title={t("laneQuestion.delivery.tooltip", { id: delivery.answer.clientRequestId, attempt: delivery.answer.nextAttempt })}
      className="m-0 min-w-0 text-label font-semibold text-secondary [overflow-wrap:anywhere]"
    >
      {t(`laneQuestion.delivery.${delivery.state}`, { stage })}
    </p>
  );
}
