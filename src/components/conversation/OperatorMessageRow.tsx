"use client";

import { useState, type ComponentProps } from "react";
import { Pencil, RefreshCw, SkipForward, RotateCcw, Undo2, X } from "lucide-react";
import { Trash2 } from "@/components/icons";
import { useMessageProvenance } from "@/components/feed/messageProvenance";
import { MessageDeliveryPresentation, useOperatorMessage } from "@/hooks/useDeliveryProgress";
import { useLocale } from "@/lib/i18n";
import { messageRowModel, messageRowOperationId, UNCONFIRMED_RECEIPT_PREFIX } from "./messageRow";
import { operatorMessageCopy } from "./operatorMessageCopy";
import { FeedMessageRow } from "./OutboxBubbles";
import { MessageDeliveryMenu, UnconfirmedDot, type MessageMenuAction } from "./MessageDeliveryMenu";
import { isWaitingHead, useReportDeliveryIssue, useWaitingHead } from "./unconfirmedDeliveries";

/** Keep the same feed renderer from draft through adoption. Only the
 * delivery controls and their evidence change when custody passes to the
 * Viewer. The local queue still owns unsent entries and launch prompts. */
export function OperatorMessageRow({ conversationId, submissionId, menuScope, restoredArrival, ...props }: ComponentProps<typeof FeedMessageRow> & {
  conversationId?: string;
  submissionId: string;
  restoredArrival?: boolean;
  /** The composer's card the counter files menu requests under. */
  menuScope?: string;
}) {
  const { entry, canonical, actions, readOnly } = props;
  const { t, locale } = useLocale();
  const provenance = useMessageProvenance();
  const operationId = entry ? messageRowOperationId(entry) : null;
  const key = entry?.id ?? submissionId;
  // A proven local refusal has no journal operation to look up.
  const localFailure = entry?.state === "failed" && !entry.deliveryUncertain && !operationId && !canonical;
  const projected = !!(!localFailure && conversationId && key && (canonical || operationId || entry?.deliveryUncertain
    || entry?.acceptedHeld || entry?.dispatchedAt !== undefined || entry?.state === "delivered"));
  const revision = JSON.stringify([operationId, entry?.state, entry?.deliveryReceipt?.revision, !!canonical]);
  const expected = operationId && !operationId.startsWith(UNCONFIRMED_RECEIPT_PREFIX) ? operationId : undefined;
  const { delivery: observed, check, stillWaiting } = useOperatorMessage(projected ? conversationId : undefined, key, revision, expected);
  const localRetry = localFailure && !entry.needsReattach && !entry.originalOperationOnly && entry.intent !== "context"
    && entry.deliveryReceipt?.reason !== "delivery-discarded" && !!actions && !readOnly;
  const delivery = restoredArrival && canonical ? { state: "confirmed", proof: "delivery-progress" } as const
    : localRetry ? { state: "lost", proof: "rejected" } as const : observed;
  const copy = operatorMessageCopy(locale, delivery);
  const row = (projected || localRetry) && entry && !canonical && (delivery.state === "lost" || delivery.state === "accepted")
    ? messageRowModel(t, entry, { switchHold: props.switchHold, session: props.session, nowMs: 0 })
    : null;
  const [interrupting, setInterrupting] = useState(false);
  const waiting = delivery.state === "accepted" && delivery.wait === "awaiting-turn";
  const provenLoss = projected && !canonical && delivery.state === "lost" && entry?.intent !== "context";
  useReportDeliveryIssue(menuScope, key, projected && !readOnly && (delivery.state === "unknown" || provenLoss)
    ? entry?.at ?? 0 : null, provenLoss);
  /* Only the oldest waiting message is the one the next turn takes; the
     interrupt is offered there and nowhere else. A message with no local
     send time cannot be placed in that order and is never offered it. */
  const queueHead = useWaitingHead(conversationId, key, waiting && !readOnly && entry ? entry.at : null);
  // A hand-over in progress can still deliver the message: Discard waits.
  const handover = entry?.deliveryReceipt?.status === "delivering" || entry?.deliveryReceipt?.status === "applying";
  const actionsList: MessageMenuAction[] = [];
  if (delivery.state === "unknown") actionsList.push({ id: "check", label: t("outbox.action.checkStatus"), icon: RefreshCw,
    attrs: { "data-outbox-check": key }, onSelect: () => {
      // A projection refresh alone cannot settle the composer's sealed attempt.
      if (!readOnly && !canonical && entry?.deliveryUncertain) actions?.onCheck?.(entry);
      check();
    } });
  if (waiting && queueHead && !readOnly && actions?.onInterruptQueue && !actions.sendBlockedReason) actionsList.push({
    id: "interrupt", label: t("queue.interruptResendMessage"), icon: SkipForward, busy: interrupting,
    attrs: { "data-outbox-interrupt": key }, onSelect: () => {
      if (interrupting) return;
      setInterrupting(true);
      // The same message must still be the next one waiting for this turn.
      void (async () => {
        try {
          if (await stillWaiting() && isWaitingHead(conversationId, key)) await actions.onInterruptQueue?.();
        } finally { setInterrupting(false); check(); }
      })();
    } });
  const proof = provenLoss && expected ? { operationId: expected, unclaimed: delivery.proof === "reservation-fence" } : undefined;
  if (!readOnly && entry && delivery.state === "lost" && actions) {
    if ((proof || row?.failure?.action === "retry-operation") && actions.onRetryOperation
      && (!proof?.unclaimed || (entry.deliveryReceipt?.resend === "safe" && !entry.deliveryUncertain
        && !entry.images && !entry.files && !entry.selectedContext && entry.state === "failed"))) actionsList.push({ id: "retry", label: t("outbox.action.retry"),
      icon: RotateCcw, disabled: !!actions.sendBlockedReason, attrs: { "data-outbox-operation-retry": key },
      onSelect: () => actions.onRetryOperation?.(entry, proof) });
    else if (row?.failure?.action === "retry") actionsList.push({ id: "retry", label: t("outbox.action.retry"), icon: RotateCcw,
      disabled: !!actions.sendBlockedReason, attrs: { "data-outbox-retry": key }, onSelect: () => actions.onRetry(entry.id) });
    else if (row?.failure?.action === "edit" && actions.onEdit) actionsList.push({ id: "edit", label: t("outbox.action.edit"),
      icon: Pencil, attrs: { "data-outbox-edit": key }, onSelect: () => actions.onEdit?.(entry.id) });
    else if (row?.failure?.action === "check" && actions.onCheck) actionsList.push({ id: "check", label: t("outbox.action.checkStatus"),
      icon: RefreshCw, attrs: { "data-outbox-check": key }, onSelect: () => { actions.onCheck?.(entry); check(); } });
    else if (row?.failure?.action === "return" && actions.onClear) actionsList.push({ id: "return",
      label: t(entry.needsReattach ? "outbox.action.attachAgain" : "outbox.action.takeBack"), icon: Undo2,
      attrs: { "data-outbox-clear": key }, onSelect: () => actions.onClear?.(entry.id) });
    // A settled failure still in this browser can be dropped from here.
    if (row?.cancellable) actionsList.push({ id: "cancel", label: t("outbox.cancel"), icon: X, danger: true,
      attrs: { "data-outbox-cancel": key }, onSelect: () => actions.onCancel(entry.id) });
  }
  /* A proven failure says its reason in the interface language; the
     runtime's own sentence is behind "Details" in the menu. */
  const failure = delivery.state === "lost" ? row?.failure ?? null : null;
  const label = failure && !provenLoss ? failure.reason : copy.label;
  const detail = failure && !provenLoss ? undefined : copy.detail || undefined;
  const technical = failure && !failure.selfExplaining ? failure.detail ?? undefined : undefined;
  if (!readOnly && entry && actions?.onDiscard && row?.discardable && delivery.state === "accepted") actionsList.push({
    id: "discard", label: t("runtime.receipt.discard"), icon: Trash2, danger: true, disabled: handover,
    note: handover ? t("composer.deliveryDiscardHandover") : undefined,
    attrs: { "data-outbox-discard": key }, onSelect: () => actions.onDiscard?.(entry) });
  /* A delivered message is drawn like every other delivered row (see
     `UserMessageRow`): no status line, and its state only for a screen reader. */
  const controls = (text: string, at: number | null) => delivery.state === "confirmed" ? (
    <span data-operator-delivery="confirmed" role="status" className="sr-only">
      <strong data-outbox-status>{label}</strong>{detail && <span data-delivery-evidence> · {detail}</span>}
    </span>
  ) : (
    <MessageDeliveryMenu scope={menuScope} messageKey={key} text={text} state={delivery.state} at={entry?.at ?? at}
      dot={delivery.state === "unknown" ? <UnconfirmedDot /> : undefined}
      tone={delivery.state === "lost" ? "danger" : delivery.state === "unknown" ? "warning" : undefined}
      words={delivery.state === "accepted" && delivery.wait ? copy.detail : undefined}
      inlineRetry={provenLoss}
      indicatorAttrs={{ "data-waiting-turn": waiting ? "" : undefined }}
      label={label} detail={detail} technical={technical} actions={actionsList} />
  );
  const presentation = projected || localRetry ? {
    controls, state: delivery.state, redirect: copy.redirect, sender: provenance.senderForSubmission(key),
    local: !!entry && !canonical,
  } : null;
  return (
    <MessageDeliveryPresentation.Provider value={presentation}>
      <FeedMessageRow {...props} />
    </MessageDeliveryPresentation.Provider>
  );
}
