"use client";

import { useState } from "react";

import { useRuntimeSession, answerRuntime, type RuntimeSessionView } from "@/hooks/useRuntime";
import { conversationIdentity } from "@/lib/accounts/identity";
import { useLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

import { AttentionCard } from "./AttentionCard";
import { mintIdempotencyKey, type RuntimeAttention } from "./runtimeModel";

/** The host axis is dead, or fell unhosted after a crash: a question it asked
    died with it, so its cards stand down as history. */
export function isDeadHostSession(rv: RuntimeSessionView | null): boolean {
  if (!rv) return false;
  return rv.session.host === "dead" || rv.session.host === "unhosted";
}

/*
 * Issue #765, structured half: dismissal is a view decision, exactly as on the
 * transcript-path QuestionCard (#779). It never answers or resolves the
 * attention — the runtime record stays whatever the engine says it is — the
 * card only stops occupying the live composer region and stops presenting
 * itself as awaiting input. Remembered per attention id in localStorage so a
 * dead card does not return on every reload.
 */
type StorageLike = Pick<Storage, "getItem" | "setItem">;
type AttentionIdentity = { conversationId: string; id: string };

export function attentionDismissKey(attention: AttentionIdentity): string {
  return `llvAttentionDismissed:${attention.conversationId}:${attention.id}`;
}

export function isAttentionDismissed(storage: StorageLike | null, attention: AttentionIdentity): boolean {
  try {
    return storage?.getItem(attentionDismissKey(attention)) === "1";
  } catch {
    return false;
  }
}

export function rememberAttentionDismissed(storage: StorageLike | null, attention: AttentionIdentity): void {
  try {
    storage?.setItem(attentionDismissKey(attention), "1");
  } catch { /* best-effort: a full or blocked store only costs durability */ }
}

function browserStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function approvalResolution(attention: RuntimeAttention, approved: boolean): unknown {
  const protocol = attention.request.protocol;
  if (protocol?.engine === "claude") {
    return approved
      ? { behavior: "allow" }
      : { behavior: "deny", message: "Denied in Viewer" };
  }
  return { decision: approved ? "accept" : "decline" };
}

export function questionResolution(attention: RuntimeAttention, optionIndex: number): unknown {
  return questionsResolution(attention, [[optionIndex]]);
}

export function questionsResolution(attention: RuntimeAttention, optionIndices: number[][], customAnswers: string[] = []): unknown {
  const questions = attention.request.questions
    ?? (attention.request.question ? [attention.request.question] : []);
  const protocol = attention.request.protocol;
  if (protocol?.engine === "codex" && protocol.responseRef) return { codexResponse: {
    requestDigest: protocol.responseRef,
    answers: questions.map((_, index) => customAnswers[index]
      ? { custom: customAnswers[index] } : { options: optionIndices[index] ?? [] }),
  } };
  const labels = questions.map((question, questionIndex) => customAnswers[questionIndex]
    ? [customAnswers[questionIndex]!]
    : (optionIndices[questionIndex] ?? []).map(optionIndex => protocol?.questionOptions?.[questionIndex]?.[optionIndex] ?? question.options?.[optionIndex]?.label ?? String(optionIndex + 1)));
  if (protocol?.engine === "claude") {
    const answers = Object.fromEntries(questions.map((question, index) => [question.prompt, labels[index]!.join(", ")]));
    return { behavior: "allow", updatedInput: { ...(protocol.input ?? {}), answers } };
  }
  const questionIds = protocol?.questionIds ?? (protocol?.questionId ? [protocol.questionId] : []);
  const answers = Object.fromEntries(labels.map((answerLabels, index) => [questionIds[index] ?? `answer_${index + 1}`, { answers: answerLabels }]));
  return { answers };
}

type AnsweredCards = Readonly<Record<string, { label: string; operationId: string }>>;

/** Takes one operation's answer back; a newer answer on the same card stays. */
function withoutOperation(answered: AnsweredCards, operationId: string): AnsweredCards {
  return Object.fromEntries(Object.entries(answered).filter(([, value]) => value.operationId !== operationId));
}

export function ConversationAttention({ file }: { file: FileEntry }) {
  const { t } = useLocale();
  const runtime = useRuntimeSession(conversationIdentity(file));
  /* The answer is drawn on its card at once, by attention id, until the host
     projects the resolution and the card leaves; a refusal takes it back. */
  const [{ answered, error }, setAnswers] = useState<{ answered: AnsweredCards; error: string | null }>({
    answered: {}, error: null,
  });
  /* Ids dismissed in this mount; the storage read below covers earlier ones. */
  const [dismissedIds, setDismissedIds] = useState<readonly string[]>([]);

  /* A question is answered through the host that asked it. A conversation
     with no structured host has nothing to deliver an answer to, so it shows
     no card; the question stays in the transcript. */
  if (!runtime) return null;

  /* When the host died these cards can never be
     answered (the request died with the host), so they render as inert history
     — dimmed, buttons removed, a one-line "expired" caption. No POST is ever
     attempted from an archived card. */
  const archived = isDeadHostSession(runtime);

  const answer = async (attention: RuntimeAttention, resolution: unknown, label: string) => {
    const key = attention.requestBinding ?? attention.id;
    if (answered[key] !== undefined) return;
    const operationId = mintIdempotencyKey();
    setAnswers(current => ({ answered: { ...current.answered, [key]: { label, operationId } }, error: null }));
    const result = await answerRuntime(
      runtime.session.conversationId,
      attention.id,
      resolution,
      operationId,
      attention.requestBinding ?? null,
    );
    if (result.ok && !["rejected", "failed", "uncertain"].includes(result.receipt?.status ?? "")) return;
    const uncertain = result.receipt?.status === "uncertain" || result.delivery === "uncertain";
    const reason = result.receipt?.reason ?? result.error ?? t("common.failedSend");
    setAnswers(current => current.answered[key]?.operationId !== operationId ? current : {
      answered: uncertain ? current.answered : withoutOperation(current.answered, operationId),
      error: reason,
    });
  };
  const optionLabel = (attention: RuntimeAttention, questionIndex: number, optionIndex: number) => {
    const questions = attention.request.questions ?? (attention.request.question ? [attention.request.question] : []);
    return questions[questionIndex]?.options?.[optionIndex]?.label ?? String(optionIndex + 1);
  };
  const approveLabel = (attention: RuntimeAttention) => t(attention.kind === "permission" && attention.request.protocol?.engine === "claude" ? "runtime.attention.allowOnce" : "runtime.attention.approve");

  /* Issue #765: a dismissed question card leaves the composer region entirely
     — the same exit an engine-confirmed resolution takes — while the attention
     record itself is untouched. Only question cards get the control: dismissing
     an approval/permission would hide a request the engine is still blocked on
     with no other surface to answer it from. */
  const dismiss = (attention: RuntimeAttention) => {
    rememberAttentionDismissed(browserStorage(), attention);
    setDismissedIds((current) => [...current, attention.id]);
  };
  const submitted = new Set(Object.values(answered).map(value => value.operationId));
  /* An answer accepted for delivery can still be refused later. The refusal
     takes it off the card, so the buttons return once the request is open. */
  const refused = runtime.receipts.find(receipt => submitted.has(receipt.operationId) && ["failed", "rejected"].includes(receipt.status));
  if (refused) {
    setAnswers({ answered: withoutOperation(answered, refused.operationId), error: refused.reason ?? t("common.failedSend") });
  }
  const unconfirmed = runtime.receipts.find(receipt => submitted.has(receipt.operationId) && receipt.status === "uncertain");
  const failureReason = error ?? unconfirmed?.reason;
  const visible = runtime.attentions.filter((attention) =>
    !dismissedIds.includes(attention.id) && !isAttentionDismissed(browserStorage(), attention));

  return (
    <>
      {visible.map((attention) => (
        <AttentionCard
          key={attention.requestBinding ?? attention.id}
          attention={attention}
          archived={archived}
          busy={attention.state === "resolving"}
          answered={answered[attention.requestBinding ?? attention.id]?.label}
          onAction={!archived && !attention.unowned && attention.request.protocol?.actions
            ? (response, label) => void answer(attention, response, label) : undefined}
          onApprove={!archived && !attention.unowned && !attention.request.protocol?.actions && (attention.kind === "approval" || attention.kind === "permission")
            ? () => void answer(attention, approvalResolution(attention, true), approveLabel(attention))
            : undefined}
          onDeny={!archived && !attention.unowned && !attention.request.protocol?.actions && (attention.kind === "approval" || attention.kind === "permission")
            ? () => void answer(attention, approvalResolution(attention, false), t("runtime.attention.deny"))
            : undefined}
          onAnswerQuestion={!archived && !attention.unowned && attention.kind === "question"
            ? (optionIndex) => void answer(attention, questionResolution(attention, optionIndex), optionLabel(attention, 0, optionIndex))
            : undefined}
          onAnswerQuestions={!archived && !attention.unowned && attention.kind === "question"
            ? (optionIndices, customAnswers) => void answer(attention, questionsResolution(attention, optionIndices, customAnswers),
              optionIndices.map((picked, index) => customAnswers?.[index]?.trim() || picked.map((option) => optionLabel(attention, index, option)).join(", ")).filter(Boolean).join(" · "))
            : undefined}
          onDismiss={!archived && attention.kind === "question" ? () => dismiss(attention) : undefined}
        />
      ))}
      {failureReason ? <div role="alert" className="my-2 text-[12px] font-semibold text-danger">{failureReason}</div> : null}
    </>
  );
}
