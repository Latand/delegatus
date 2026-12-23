"use client";

import { useContext, type ReactNode } from "react";
import { MessageDeliveryPresentation } from "@/hooks/useDeliveryProgress";

import { useIsMobile } from "@/hooks/useIsMobile";
import type { SelectedContextPreview } from "@/lib/selection/selectedContext";
import type { MessageSender } from "@/lib/team/contract";
import { SenderLine } from "@/components/team/SenderLine";
import { messageTextAttachmentFromText } from "@/lib/messageTextAttachment";
import { resolveLink } from "@/lib/artifact/linkTarget";
import { artifactContentUrl } from "@/components/preview/artifactResource";
import { openArtifactPreview } from "@/components/preview/previewBus";
import { useFileGrant } from "./fileGrant";

import { ChevronUp, FileText, Layers } from "../icons";
import { stripTaskReferencePrelude, taskReferencesFromText } from "@/lib/selection/selectedContext";
import { SelectedContextBadge } from "../SelectedContextBadge";
import { TaskChipBadges } from "../orchestrator/TaskChipRow";
import { CopyButton } from "./CopyButton";
import { MESSAGE_ACTION } from "./actionStyles";
import { mdBlocks } from "./markdown";
import { BUBBLE_MEASURE } from "./measure";
import { tr } from "./parse";

/**
 * The operator's own message, in the one shape it ever has (send-latency
 * slice 3).
 *
 * A message used to be drawn twice by two different components: the outbox
 * painted a 75%-wide bubble at 0.8 opacity with a status line under it, and
 * the transcript's own record replaced it with an 86%-wide bubble at full
 * opacity with a copy control — so on a phone the operator watched their
 * message change width, weight and controls on the way to being confirmed.
 * Both callers render THIS component now, so there is nothing left to differ:
 * width, opacity, padding, type size, markdown, the long-message disclosure
 * and the action gutter are written once.
 *
 * Projected messages keep their actions in the bubble. For other rows,
 * the row is a column: the message line, which is identical in every state,
 * and an optional slot under it that only a proven failure fills. The action
 * gutter is a fixed-size box — the copy control's own geometry — so swapping
 * the pending affordance for the copy control moves nothing. The row places
 * that box: beside the bubble on the desktop, and on the phone under it at its
 * trailing edge (#2148), so the bubble reads first and nothing floats beside it.
 */

/** Long enough that the bubble folds it away (the transcript's own rule). */
const LONG_MESSAGE = 500;

export function UserMessageRow({
  text: rawText,
  copyText,
  selectedContext,
  bubbleFooter,
  action,
  below,
  rowAttributes,
  sender,
  tone,
  unfolded,
}: {
  text: string;
  /** What the copy control puts on the clipboard; defaults to {@link text}. */
  copyText?: string;
  selectedContext?: SelectedContextPreview | null;
  /** Inside the bubble, under the body: the submission's attachment count. */
  bubbleFooter?: ReactNode;
  /** The action gutter. Defaults to the copy control every message has. */
  action?: ReactNode;
  /** Under the bubble: the failure line, the transport disclosure. */
  below?: ReactNode;
  rowAttributes?: Record<string, string | undefined>;
  /** Who sent it, in a team (sign-in-and-team §6.7). Absent draws nothing. */
  sender?: MessageSender | null;
  /** `context` marks a message that was added to the agent's context rather
      than sent to it: a dashed bubble and a chip, colour and border only. */
  tone?: "context";
  /** A long message opens unfolded: one still on its way is read in full. */
  unfolded?: boolean;
}) {
  const isMobile = useIsMobile();
  const delivery = useContext(MessageDeliveryPresentation);
  /* A delivered message carries no status line: it is drawn like every other
     delivered row, the copy control beside it; only its marker stays. */
  const indicated = !!delivery && delivery.state !== "confirmed";
  if (delivery) {
    action = undefined;
    below = undefined;
    sender = delivery.sender ?? sender;
    rowAttributes = {
      ...rowAttributes,
      "data-message-row": delivery.state,
      "data-outbox-wait": undefined,
      "data-outbox-state": delivery.local ? delivery.state : undefined,
      "data-outbox-entry": delivery.local ? rowAttributes?.["data-outbox-entry"] : undefined,
    };
  }
  /* The seat's plain reference lines are what its record already says as chips:
     the row shows the operator's words and the chips, not both. */
  const tasks = selectedContext?.tasks ?? taskReferencesFromText(rawText);
  const body = tasks?.length ? stripTaskReferencePrelude(rawText, tasks).replace(/^\n+/, "") : rawText;
  const attachment = messageTextAttachmentFromText(body);
  const attachmentTarget = attachment ? resolveLink(attachment.path) : null;
  const grant = useFileGrant();
  /* A message that went as a file shows the operator's own opening words; the
     footer names the file beside the count of their other attachments. */
  const text = attachment ? attachment.excerpt ?? "" : body;
  const long = !attachment && text.length > LONG_MESSAGE;
  const gutter = action ?? <CopyButton text={copyText ?? body} label={tr("feed.copyMd")} className={MESSAGE_ACTION} />;
  return (
    <div className="my-3 flex flex-col items-end" data-message-row-root="" {...rowAttributes}>
      {sender ? <SenderLine sender={sender} mobile={isMobile} /> : null}
      {tone === "context" ? (
        <span data-message-context-chip className="mb-0.5 inline-flex items-center gap-1 text-caption font-semibold text-info">
          <Layers className="h-3 w-3" aria-hidden />
          {tr("outbox.context.chip")}
        </span>
      ) : null}
      <div
        className="group/msg flex w-full items-start justify-end gap-1.5"
        data-mobile-message={isMobile ? "user" : undefined}
      >
        {isMobile || indicated ? null : <span className="mt-2 flex shrink-0">{gutter}</span>}
        {/* Mobile v2 (#1439, lane 4): the user keeps the bubble, at 86% and
            15 px on the phone (README §2.6). */}
        <div
          data-user-bubble
          style={delivery ? { position: "relative" } : undefined}
          className={`${isMobile
            ? "max-w-[86%] whitespace-pre-wrap break-words rounded-surface bg-user px-3 py-[9px] text-title leading-[1.45]"
            : `${BUBBLE_MEASURE} whitespace-pre-wrap break-words rounded-surface bg-user px-4 py-2.5`}${tone === "context" ? " border border-dashed border-info/45" : ""}`}
        >
          {/* #844: what this turn pointed at, from the reference persisted on
              the record itself — the same badge the composer showed before the
              operator sent it, so the two can be compared at a glance. */}
          {selectedContext ? <SelectedContextBadge reference={selectedContext} className="mb-1.5" /> : null}
          {/* The tasks the operator attached as chips: what the message was about. */}
          {tasks?.length ? <TaskChipBadges tasks={tasks} project={selectedContext?.project} className="mb-1.5" /> : null}
          {long ? (
            <details className="group/usr" open={unfolded}>
              <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                <span className="group-open/usr:hidden">
                  {text.slice(0, 180)}… <span className="font-semibold text-accent">({tr("common.chars", { n: text.length })})</span>
                </span>
                <span className="hidden items-center gap-1 text-[11px] font-semibold text-muted group-open/usr:inline-flex">
                  {tr("common.collapse")} <ChevronUp className="h-3 w-3" aria-hidden />
                </span>
              </summary>
              {mdBlocks(text)}
            </details>
          ) : attachment ? (
            text ? <span data-text-excerpt className="line-clamp-2 break-words">{text}</span> : null
          ) : (
            mdBlocks(text)
          )}
          {attachment ? (
            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              {bubbleFooter ?? (attachment.operatorPaths.length ? (
                <span className="text-caption font-semibold text-muted">
                  {tr("composer.attachmentsCount", { count: attachment.operatorPaths.length })}
                </span>
              ) : null)}
              <a data-text-attachment href={artifactContentUrl(attachment.path, { grant })}
                onClick={(event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
                    || attachmentTarget?.kind !== "file") return;
                  event.preventDefault();
                  openArtifactPreview(attachment.path, attachmentTarget, { grant });
                }}
                className="inline-flex items-center gap-1 rounded border border-border bg-sunken px-2 py-1 text-caption font-semibold text-muted transition-[border-color,color] duration-150 hover:border-accent/50 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
                <FileText className="h-3 w-3" aria-hidden />
                {attachment.name}
              </a>
            </span>
          ) : bubbleFooter}
          {delivery?.controls(copyText ?? body)}
        </div>
      </div>
      {/* The room the open menu stands in when nothing beside its indicator is
          clear (`MessageDeliveryMenu`); empty otherwise. */}
      {indicated && !isMobile ? <div data-message-menu-room="" aria-hidden className="w-full shrink-0" /> : null}
      {/* The 44 px target keeps its size; the negative margins hand the part
          of it past the text back to the gaps around the row. */}
      {isMobile && !indicated ? <div data-mobile-message-actions className="-mr-3 -my-1.5 flex h-11 items-center">{gutter}</div> : null}
      {below}
    </div>
  );
}
