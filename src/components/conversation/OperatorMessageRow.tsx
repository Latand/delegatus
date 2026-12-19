"use client";

import { useState, type ComponentProps } from "react";
import { CheckCheck, CircleAlert, Clock3, Hourglass, Pencil, RefreshCw, SkipForward, CircleHelp, RotateCcw } from "lucide-react";
import { Trash2 } from "@/components/icons";
import { useMessageProvenance } from "@/components/feed/messageProvenance";
import { MessageDeliveryPresentation, useOperatorMessage } from "@/hooks/useDeliveryProgress";
import { useLocale } from "@/lib/i18n";
import { messageRowModel, messageRowOperationId, UNCONFIRMED_RECEIPT_PREFIX } from "./messageRow";
import { operatorMessageCopy } from "./operatorMessageCopy";
import { FeedMessageRow } from "./OutboxBubbles";
import { MessageDeliveryMenu, type MessageMenuAction } from "./MessageDeliveryMenu";
import { useReportUnconfirmedRow } from "./unconfirmedDeliveries";

/** Keep the same feed renderer from draft through adoption. Only the
 * delivery controls and their evidence change when custody passes to the
 * Viewer. The local queue still owns unsent entries and launch prompts. */
export function OperatorMessageRow({ conversationId, submissionId, menuScope, ...props }: ComponentProps<typeof FeedMessageRow> & {
  conversationId?: string;
  submissionId: string;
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
  const delivery = localRetry ? { state: "lost", proof: "rejected" } as const : observed;
  const copy = operatorMessageCopy(locale, delivery);
  const row = (projected || localRetry) && entry && !canonical && (delivery.state === "lost" || delivery.state === "accepted")
    ? messageRowModel(t, entry, { switchHold: props.switchHold, session: props.session, nowMs: 0 })
    : null;
  const [interrupting, setInterrupting] = useState(false);
  const waiting = delivery.state === "accepted" && delivery.wait === "awaiting-turn";
  const Icon = waiting ? Hourglass : delivery.state === "confirmed" ? CheckCheck
    : delivery.state === "lost" ? CircleAlert : delivery.state === "unknown" ? CircleHelp : Clock3;
  // The composer's counter counts exactly the bubbles that read unconfirmed.
  useReportUnconfirmedRow(menuScope, key, (projected || localRetry) && !readOnly && delivery.state === "unknown" ? entry?.at ?? 0 : null);
  // A hand-over in progress can still deliver the message: Discard waits.
  const handover = entry?.deliveryReceipt?.status === "delivering" || entry?.deliveryReceipt?.status === "applying";
  const actionsList: MessageMenuAction[] = [];
  if (delivery.state === "unknown") actionsList.push({ id: "check", label: t("outbox.action.checkStatus"), icon: RefreshCw,
    attrs: { "data-outbox-check": key }, onSelect: () => {
      if (entry && !canonical) actions?.onCheck?.(entry);
      check();
    } });
  if (waiting && !readOnly && actions?.onInterruptQueue && !actions.sendBlockedReason) actionsList.push({
    id: "interrupt", label: t("queue.interruptResendMessage"), icon: SkipForward, busy: interrupting,
    attrs: { "data-outbox-interrupt": key }, onSelect: () => {
      setInterrupting(true);
      // The same message must still be the one waiting for this turn.
      void (async () => {
        try {
          if (await stillWaiting()) await actions.onInterruptQueue?.();
        } finally { setInterrupting(false); check(); }
      })();
    } });
  if (!readOnly && entry && delivery.state === "lost" && actions) {
    if (row?.failure?.action === "retry-operation" && actions.onRetryOperation) actionsList.push({ id: "retry", label: t("outbox.action.retry"),
      icon: RotateCcw, disabled: !!actions.sendBlockedReason, attrs: { "data-outbox-operation-retry": key },
      onSelect: () => actions.onRetryOperation?.(entry) });
    else if (row?.failure?.action === "retry") actionsList.push({ id: "retry", label: t("outbox.action.retry"), icon: RotateCcw,
      disabled: !!actions.sendBlockedReason, attrs: { "data-outbox-retry": key }, onSelect: () => actions.onRetry(entry.id) });
    else if (row?.failure?.action === "edit" && actions.onEdit) actionsList.push({ id: "edit", label: t("outbox.action.edit"),
      icon: Pencil, attrs: { "data-outbox-edit": key }, onSelect: () => actions.onEdit?.(entry.id) });
  }
  if (!readOnly && entry && actions?.onDiscard && row?.discardable && delivery.state === "accepted") actionsList.push({
    id: "discard", label: t("runtime.receipt.discard"), icon: Trash2, danger: true, disabled: handover,
    note: handover ? t("composer.deliveryDiscardHandover") : undefined,
    attrs: { "data-outbox-discard": key }, onSelect: () => actions.onDiscard?.(entry) });
  const controls = (text: string) => (
    <MessageDeliveryMenu scope={menuScope} messageKey={key} text={text} icon={Icon} state={delivery.state}
      iconClassName={waiting ? "text-accent" : delivery.state === "lost" ? "text-danger" : delivery.state === "unknown" ? "text-warning"
        : delivery.state === "confirmed" ? "opacity-65" : ""}
      indicatorAttrs={{ "data-waiting-turn": waiting ? "" : undefined }}
      label={copy.label} detail={copy.detail || undefined} actions={actionsList} />
  );
  const presentation = projected || localRetry ? {
    controls, state: delivery.state, sender: provenance.senderForSubmission(key),
    local: !!entry && !canonical,
  } : null;
  return (
    <MessageDeliveryPresentation.Provider value={presentation}>
      <FeedMessageRow {...props} />
    </MessageDeliveryPresentation.Provider>
  );
}
