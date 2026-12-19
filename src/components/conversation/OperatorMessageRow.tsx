"use client";

import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { CheckCheck, CircleAlert, Clock3, Hourglass, Loader2, RefreshCw, SkipForward, CircleHelp, RotateCcw } from "lucide-react";
import { CopyButton } from "../feed/CopyButton";
import { useMessageProvenance } from "@/components/feed/messageProvenance";
import { MessageDeliveryPresentation, useOperatorMessage } from "@/hooks/useDeliveryProgress";
import { useLocale } from "@/lib/i18n";
import { messageRowModel, messageRowOperationId, UNCONFIRMED_RECEIPT_PREFIX } from "./messageRow";
import { operatorMessageCopy } from "./operatorMessageCopy";
import { FeedMessageRow } from "./OutboxBubbles";

const ROW_ACTION = "flex w-full items-center gap-2.5 rounded-lg px-3 min-h-11 sm:min-h-9 text-left text-sm text-primary hover:bg-sunken focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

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
  const hint = [copy.label, copy.detail].filter(Boolean).join(" · ");
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const panel = menu.current;
    const view = panel?.ownerDocument.defaultView;
    if (!open || !panel || !view) return;
    const close = () => panel.hidePopover();
    view.addEventListener("scroll", close, true);
    view.addEventListener("resize", close);
    return () => {
      view.removeEventListener("scroll", close, true);
      view.removeEventListener("resize", close);
    };
  }, [open]);
  const controls = (text: string) => (
    <div data-operator-delivery={delivery.state} className="absolute bottom-0 right-0 text-primary">
      <button type="button" popoverTarget={menuId} title={hint} aria-label={hint}
        className="flex size-11 items-center justify-center rounded-xl text-secondary hover:text-accent focus-visible:ring-2 focus-visible:ring-accent sm:size-9"
        onClick={event => {
          const panel = menu.current;
          if (!panel) return;
          const box = event.currentTarget.getBoundingClientRect();
          const view = event.currentTarget.ownerDocument.defaultView!;
          const right = Math.min(Math.max(8, view.innerWidth - box.right), Math.max(8, view.innerWidth - 300));
          panel.style.right = right + "px";
          const above = box.bottom > view.innerHeight / 2;
          panel.style.top = above ? "auto" : box.bottom + 4 + "px";
          panel.style.bottom = above ? view.innerHeight - box.top + 4 + "px" : "auto";
        }}>
        <Icon aria-hidden size={15} data-waiting-turn={waiting || undefined}
          className={waiting ? "text-accent" : delivery.state === "lost" ? "text-danger" : delivery.state === "confirmed" ? "opacity-65" : ""} />
      </button>
      <span role="status" className="sr-only"><strong data-outbox-status>{copy.label}</strong>
        {copy.detail && <span data-delivery-evidence> · {copy.detail}</span>}</span>
      <div id={menuId} ref={menu} popover="auto" data-message-menu=""
        onToggle={event => setOpen(event.newState === "open")}
        className="fixed inset-auto m-0 w-max max-w-[calc(100vw-16px)] whitespace-normal rounded-xl border border-border bg-card p-1 shadow-lg"
        onClickCapture={event => {
          if ((event.target as Element).closest("button")) event.currentTarget.hidePopover?.();
        }}>
        {delivery.state === "unknown" && (
          <button type="button" className={ROW_ACTION} data-outbox-check={key} title={hint}
            aria-label={t("outbox.action.checkStatus")} onClick={() => {
              if (entry && !canonical) actions?.onCheck?.(entry);
              check();
            }}><RefreshCw size={15} aria-hidden />{t("outbox.action.checkStatus")}</button>
        )}
        {waiting && !readOnly && actions?.onInterruptQueue && !actions.sendBlockedReason && (
          <button type="button" className={ROW_ACTION} data-outbox-interrupt={key}
            aria-label={t("queue.interruptResendMessage")} title={t("queue.interruptResendMessage")}
            disabled={interrupting} onClick={async () => {
              setInterrupting(true);
              try {
                if (await stillWaiting()) await actions.onInterruptQueue?.();
              } finally { setInterrupting(false); check(); }
            }}>
            {interrupting ? <Loader2 size={16} className="animate-spin" aria-hidden /> : <SkipForward size={16} aria-hidden />}
            {t("queue.interruptResendMessage")}
          </button>
        )}
        {!readOnly && entry && delivery.state === "lost" && actions && (
          row?.failure?.action === "retry-operation" && actions.onRetryOperation ? (
            <button type="button" data-outbox-operation-retry={key} disabled={!!actions.sendBlockedReason}
              onClick={() => actions.onRetryOperation?.(entry)} className={ROW_ACTION}><RotateCcw size={15} aria-hidden />{t("outbox.action.retry")}</button>
          ) : row?.failure?.action === "retry" ? (
            <button type="button" data-outbox-retry={key} disabled={!!actions.sendBlockedReason}
              onClick={() => actions.onRetry(entry.id)} className={ROW_ACTION}><RotateCcw size={15} aria-hidden />{t("outbox.action.retry")}</button>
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
        <CopyButton text={text} label={t("common.copy")} className={ROW_ACTION} showLabel />
      </div>
    </div>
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
