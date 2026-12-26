"use client";

import { RefreshCw, RotateCcw } from "lucide-react";

import { UserMessageRow } from "@/components/feed/UserMessageRow";
import { useMessageProvenance } from "@/components/feed/messageProvenance";
import { Trash2 } from "@/components/icons";
import { MessageDeliveryPresentation } from "@/hooks/useDeliveryProgress";
import { useFullDeliveryText } from "@/hooks/useFullDeliveryText";
import { useLocale } from "@/lib/i18n";

import { MessageDeliveryMenu, UnconfirmedDot, type MessageMenuAction } from "./MessageDeliveryMenu";
import { usePaintUnconfirmedDeliveries, useReportUnconfirmedRow, type UnconfirmedDelivery } from "./unconfirmedDeliveries";

/**
 * The operator's messages whose delivery nobody could confirm and that have
 * no feed row of their own, painted at the end of the conversation (variant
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
      {ordered.map((item) => (
        <div key={item.operationId} data-feed-kind="user" data-own-message="" data-feed-key={`unconfirmed:${item.key}`}
          data-unconfirmed-message={item.operationId}>
          <UnconfirmedMessageRow conversation={conversation} item={item} />
        </div>
      ))}
    </>
  );
}

function UnconfirmedMessageRow({ conversation, item }: { conversation: string; item: UnconfirmedDelivery }) {
  const { t } = useLocale();
  // A team member's send is drawn under their name, as `OperatorMessageRow` draws it.
  const sender = useMessageProvenance().senderForSubmission(item.key);
  const at = Date.parse(item.at);
  const { text, whole } = useFullDeliveryText(item.operationId, item.text);
  useReportUnconfirmedRow(conversation, item.key, Number.isFinite(at) ? at : 0);
  const actions: MessageMenuAction[] = [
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
      state: "unknown", local: false, sender,
      controls: (text) => (
        <MessageDeliveryMenu scope={conversation} messageKey={item.key} text={text}
          at={Number.isFinite(at) ? at : null} tone={item.failure ? "danger" : "warning"}
          dot={<UnconfirmedDot failed={Boolean(item.failure)} />}
          state="unknown" label={item.status} detail={item.failure ?? undefined} actions={actions}
          indicatorAttrs={{ "data-unconfirmed-indicator": item.operationId }} />
      ),
    }}>
      <UserMessageRow text={whole ? text : `${text.trimEnd()}…`} copyText={text} unfolded />
    </MessageDeliveryPresentation.Provider>
  );
}
