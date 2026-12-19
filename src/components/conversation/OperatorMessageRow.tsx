"use client";

import { useState, type ComponentProps } from "react";
import { CheckCheck, CircleAlert, Clock3, Hourglass, Loader2, RefreshCw, SkipForward } from "lucide-react";
import { useMessageProvenance } from "@/components/feed/messageProvenance";
import { MessageDeliveryPresentation, useOperatorMessage } from "@/hooks/useDeliveryProgress";
import { useLocale } from "@/lib/i18n";
import { messageRowModel, messageRowOperationId, UNCONFIRMED_RECEIPT_PREFIX } from "./messageRow";
import { operatorMessageCopy } from "./operatorMessageCopy";
import { FeedMessageRow } from "./OutboxBubbles";

const ICON_ACTION = "inline-flex size-11 items-center justify-center rounded-full text-secondary hover:bg-sunken hover:text-accent focus-visible:ring-2 focus-visible:ring-accent sm:size-7";
const ROW_ACTION = "min-h-11 shrink-0 rounded-full border border-border px-3 font-semibold text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 sm:min-h-6";

/** Keep the same feed renderer from draft through adoption. Only the
 * delivery controls and their evidence change when custody passes to the
 * Viewer. The local queue still owns unsent entries and launch prompts. */
export function OperatorMessageRow({ conversationId, submissionId, ...props }: ComponentProps<typeof FeedMessageRow> & {
  conversationId?: string;
  submissionId: string;
}) {
  const { entry, canonical, actions, readOnly } = props;
  const { t, locale } = useLocale();
  const provenance = useMessageProvenance();
  const operationId = entry ? messageRowOperationId(entry) : null;
  const key = entry?.id ?? submissionId;
  // A local draft or an unsent attachment still belongs to the composer.
  const localFailure = entry?.state === "failed" && !entry.deliveryUncertain && !operationId && !canonical;
  const projected = !!(!localFailure && conversationId && key && (canonical || operationId || entry?.deliveryUncertain
    || entry?.acceptedHeld || entry?.dispatchedAt !== undefined || entry?.state === "delivered"));
  const revision = JSON.stringify([operationId, entry?.state, entry?.deliveryReceipt?.revision, !!canonical]);
  const expected = operationId && !operationId.startsWith(UNCONFIRMED_RECEIPT_PREFIX) ? operationId : undefined;
  const { delivery, check, stillWaiting } = useOperatorMessage(projected ? conversationId : undefined, key, revision, expected);
  const copy = operatorMessageCopy(locale, delivery);
  const row = projected && entry && !canonical && (delivery.state === "lost" || delivery.state === "accepted")
    ? messageRowModel(t, entry, { switchHold: props.switchHold, session: props.session, nowMs: 0 })
    : null;
  const [interrupting, setInterrupting] = useState(false);
  const waiting = delivery.state === "accepted" && delivery.wait === "awaiting-turn";
  const Icon = waiting ? Hourglass : delivery.state === "confirmed" ? CheckCheck
    : delivery.state === "lost" ? CircleAlert : Clock3;
  const hint = [copy.label, copy.detail].filter(Boolean).join(" · ");
  const below = projected ? (
    <div data-operator-delivery={delivery.state}
      className="mt-1 flex max-w-[86%] flex-wrap items-center justify-end gap-x-2 gap-y-1 text-right text-caption text-primary">
      <span role="status" title={hint} className="inline-flex items-center">
        <span className="sr-only"><strong data-outbox-status>{copy.label}</strong>
          {copy.detail && <span data-delivery-evidence> · {copy.detail}</span>}</span>
        {delivery.state !== "unknown" && <Icon aria-hidden size={15} data-waiting-turn={waiting || undefined}
          className={waiting ? "text-accent" : delivery.state === "lost" ? "text-danger" : "text-secondary"} />}
      </span>
      {delivery.state === "unknown" && (
        <button type="button" className={ICON_ACTION} data-outbox-check={key} title={hint}
          aria-label={t("outbox.action.checkStatus")} onClick={() => {
            if (entry && !canonical) actions?.onCheck?.(entry);
            check();
          }}><RefreshCw size={15} aria-hidden /></button>
      )}
      {waiting && !readOnly && actions?.onInterruptQueue && !actions.sendBlockedReason && (
        <button type="button" className={ICON_ACTION} data-outbox-interrupt={key}
          aria-label={t("queue.interruptResendMessage")} title={t("queue.interruptResendMessage")}
          disabled={interrupting} onClick={async () => {
            setInterrupting(true);
            try {
              if (await stillWaiting()) await actions.onInterruptQueue?.();
            } finally { setInterrupting(false); check(); }
          }}>
          {interrupting ? <Loader2 size={16} className="animate-spin" aria-hidden /> : <SkipForward size={16} aria-hidden />}
        </button>
      )}
      {!readOnly && entry && delivery.state === "lost" && actions && (
        row?.failure?.action === "retry-operation" && actions.onRetryOperation ? (
          <button type="button" data-outbox-operation-retry={key} disabled={!!actions.sendBlockedReason}
            onClick={() => actions.onRetryOperation?.(entry)} className={ROW_ACTION}>{t("outbox.action.retry")}</button>
        ) : row?.failure?.action === "retry" ? (
          <button type="button" data-outbox-retry={key} disabled={!!actions.sendBlockedReason}
            onClick={() => actions.onRetry(entry.id)} className={ROW_ACTION}>{t("outbox.action.retry")}</button>
        ) : row?.failure?.action === "edit" && actions.onEdit ? (
          <button type="button" data-outbox-edit={key} onClick={() => actions.onEdit?.(entry.id)}
            className={ROW_ACTION}>{t("outbox.action.edit")}</button>
        ) : null
      )}
      {!readOnly && entry && actions?.onDiscard && row?.discardable
        && delivery.state === "accepted" && (
        <button type="button" data-outbox-discard={key} onClick={() => actions.onDiscard?.(entry)}
          className={ROW_ACTION}>{t("runtime.receipt.discard")}</button>
      )}
    </div>
  ) : null;
  const presentation = projected ? {
    below, state: delivery.state, sender: provenance.senderForSubmission(key),
    local: !!entry && !canonical,
  } : null;
  return (
    <MessageDeliveryPresentation.Provider value={presentation}>
      <FeedMessageRow {...props} />
    </MessageDeliveryPresentation.Provider>
  );
}
