"use client";

import { RefreshCw, RotateCcw } from "lucide-react";

import { UserMessageRow } from "@/components/feed/UserMessageRow";
import { useMessageProvenance } from "@/components/feed/messageProvenance";
import { Trash2 } from "@/components/icons";
import { operatorMessageCopy } from "./operatorMessageCopy";
import type { OperatorMessageState } from "@/lib/runtime/operatorMessageState";
import { MessageDeliveryPresentation, useOperatorMessage } from "@/hooks/useDeliveryProgress";
import { useFullDeliveryText } from "@/hooks/useFullDeliveryText";
import { useLocale } from "@/lib/i18n";

import { MessageDeliveryMenu, UnconfirmedDot, type MessageMenuAction } from "./MessageDeliveryMenu";
import { usePaintUnconfirmedDeliveries, useReportDeliveryIssue, type UnconfirmedDelivery } from "./unconfirmedDeliveries";

/**
 * The operator's messages whose delivery nobody could confirm and that have
 * no local submission, painted at their admission time in the conversation (variant
 * 1, chosen 2026-12-19). Each is the operator's own message in the one shape
 * it always has (`UserMessageRow`), its full words shown, with the same status
 * line (the time and the state in words) and menu every
 * operator message carries (`MessageDeliveryMenu`): Retry or Re-check by the
 * composer's rule, Discard in the destructive red (held while a hand-over
 * runs), and Copy.
 *
 * The composer decides every action (see `unconfirmedDeliveries.ts`); this
 * draws them and nothing else.
 */
export function UnconfirmedMessageRows({ conversation }: { conversation: string | null }) {
  const items = usePaintUnconfirmedDeliveries(conversation);
  if (!conversation || !items.length) return null;
  const ordered = [...items].sort((left, right) => Date.parse(left.at) - Date.parse(right.at)
    || left.operationId.localeCompare(right.operationId));
  return (
    <>
      {ordered.map((item) => <UnconfirmedMessage key={item.operationId} conversation={conversation} item={item} />)}
    </>
  );
}

export function UnconfirmedMessage({ conversation, item }: { conversation: string; item: UnconfirmedDelivery }) {
  const { delivery } = useOperatorMessage(item.recovered || item.retryLost ? conversation : undefined, item.key, item.status, item.operationId);
  return (
    <div data-feed-kind="user" data-own-message="" data-feed-key={`unconfirmed:${item.key}`} data-unconfirmed-message={delivery.state === "confirmed" ? undefined : item.operationId}>
      <UnconfirmedMessageRow conversation={conversation} item={item} delivery={delivery} />
    </div>
  );
}

function UnconfirmedMessageRow({ conversation, item, delivery }: { conversation: string; item: UnconfirmedDelivery; delivery: OperatorMessageState }) {
  const { t, locale } = useLocale();
  const lost = delivery.state === "lost" && delivery.proof !== "reservation-fence";
  const copy = operatorMessageCopy(locale, delivery);
  // A team member's send is drawn under their name, as `OperatorMessageRow` draws it.
  const sender = useMessageProvenance().senderForSubmission(item.key);
  const at = Date.parse(item.at);
  const { text, whole } = useFullDeliveryText(item.operationId, item.text);
  const confirmed = delivery.state === "confirmed";
  useReportDeliveryIssue(conversation, item.key, confirmed ? null : Number.isFinite(at) ? at : 0, lost);
  if (confirmed) return (
    <MessageDeliveryPresentation.Provider value={{
      state: "confirmed", local: false, sender, redirect: copy.redirect,
      controls: () => <span data-operator-delivery="confirmed" role="status" className="sr-only">{copy.label}</span>,
    }}>
      <UserMessageRow text={whole ? text : `${text.trimEnd()}…`} copyText={text} at={at} unfolded />
    </MessageDeliveryPresentation.Provider>
  );
  const actions: MessageMenuAction[] = lost && item.retryLost ? [
    { id: "retry", label: t("outbox.action.retry"), icon: RotateCcw, disabled: item.retry?.disabled, onSelect: item.retryLost },
  ] : [
    ...(item.retry ? [{
      id: item.retry.kind, label: item.retry.label, icon: item.retry.kind === "retry" ? RotateCcw : RefreshCw,
      disabled: item.retry.disabled, onSelect: item.retry.run,
      attrs: { [item.retry.kind === "retry" ? "data-unconfirmed-retry" : "data-unconfirmed-check"]: item.operationId } as Record<`data-${string}`, string>,
    }] : []),
    ...(item.discard ? [{
      id: "discard", label: t("runtime.receipt.discard"), icon: Trash2, danger: true,
      disabled: item.discard.disabled, note: item.discard.disabled ? item.discard.reason ?? undefined : item.failure ?? undefined,
      onSelect: item.discard.run, attrs: { "data-unconfirmed-discard": item.operationId } as Record<`data-${string}`, string>,
    }] : []),
  ];
  return (
    <MessageDeliveryPresentation.Provider value={{
      state: lost ? "lost" : "unknown", local: false, sender,
      controls: (text) => (
        <MessageDeliveryMenu scope={conversation} messageKey={item.key} text={text}
          at={Number.isFinite(at) ? at : null} tone={lost || item.failure ? "danger" : "warning"}
          dot={lost ? undefined : <UnconfirmedDot failed={Boolean(item.failure)} />}
          inlineRetry={lost} state={lost ? "lost" : "unknown"} label={lost || item.recovered ? copy.label : item.status}
          detail={lost ? copy.detail : item.failure ?? undefined} actions={actions}
          indicatorAttrs={{ "data-unconfirmed-indicator": item.operationId }} />
      ),
    }}>
      <UserMessageRow text={whole ? text : `${text.trimEnd()}…`} copyText={text} unfolded />
    </MessageDeliveryPresentation.Provider>
  );
}
