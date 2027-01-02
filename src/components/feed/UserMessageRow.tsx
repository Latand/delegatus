"use client";

import { useContext, useState, type ReactNode } from "react";
import { MessageDeliveryPresentation } from "@/hooks/useDeliveryProgress";

import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale } from "@/lib/i18n";
import type { SelectedContextPreview } from "@/lib/selection/selectedContext";
import type { MessageSender } from "@/lib/team/contract";
import { SenderLine } from "@/components/team/SenderLine";
import { messageTextAttachmentFromText } from "@/lib/messageTextAttachment";
import { resolveLink } from "@/lib/artifact/linkTarget";
import { artifactContentUrl } from "@/components/preview/artifactResource";
import { openArtifactPreview } from "@/components/preview/previewBus";
import { useFileGrant } from "./fileGrant";

import { FileText, Layers, Mic } from "../icons";
import { stripTaskReferencePrelude, taskReferencesFromText } from "@/lib/selection/selectedContext";
import { SelectedContextBadge } from "../SelectedContextBadge";
import { TaskChipBadges } from "../orchestrator/TaskChipRow";
import { clockTime, hhmm } from "../utils";
import type { Picture } from "./items/pictures";
import { mdBlocks } from "./markdown";
import { tr } from "./parse";
import { CopyIcon } from "./timeline/parts";
import { PictureRows } from "./timeline/Pictures";

/**
 * The person's own message, in the one shape it ever has: a tinted block that
 * interrupts the line of the agent's work, with the time after its last word,
 * its pictures under the text and Copy at its top right.
 *
 * The outbox draws it from the moment Send is pressed and the transcript's own
 * record keeps it, so there is nothing to differ: width, type, markdown, the
 * long-message disclosure and the place of its controls are written once. The
 * state of a message still on its way stands in words where its time does, and
 * Copy never leaves its place.
 */

/** Longer than this opens at its beginning. */
const LONG_MESSAGE = 500;
const SHOWN = 280;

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
  at,
  pictures,
  spoken,
  transcript,
  unfolded,
}: {
  text: string;
  /** What the copy control puts on the clipboard; defaults to {@link text}. */
  copyText?: string;
  selectedContext?: SelectedContextPreview | null;
  /** Inside the block, under the text: the submission's attachment count. */
  bubbleFooter?: ReactNode;
  /** The transport's own affordance, before Copy. */
  action?: ReactNode;
  /** Under the block: the failure line, the transport disclosure. */
  below?: ReactNode;
  rowAttributes?: Record<string, string | undefined>;
  /** Who sent it, in a team (sign-in-and-team §6.7). Absent draws nothing. */
  sender?: MessageSender | null;
  /** `context` marks a message that was added to the agent's context rather
      than sent to it: a dashed edge and a chip, colour and border only. */
  tone?: "context";
  /** When it was sent. */
  at?: number | null;
  /** The pictures it carried, drawn under its text. */
  pictures?: readonly Picture[];
  /** Said aloud: what to call it, over the text. */
  spoken?: string;
  /** The call around spoken words, opened on demand. */
  transcript?: string;
  /** A long message opens unfolded: one still on its way is read in full. */
  unfolded?: boolean;
}) {
  const isMobile = useIsMobile();
  const { t } = useLocale();
  const [whole, setWhole] = useState(Boolean(unfolded));
  const delivery = useContext(MessageDeliveryPresentation);
  /* A message still on its way says its state in words where its time stands.
     A delivered one is drawn like every other row; only its marker stays. */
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
  const time = clockTime(at);
  const sign = delivery?.controls(copyText ?? body, typeof at === "number" ? at : null);
  const clock = indicated ? sign : time ? <time className="tl-own-time" title={hhmm(at)}>{time}</time> : null;
  /* The time follows the last word; a block of markdown has no last line to
     follow, so it stands under it. */
  const inline = Boolean(text) && !attachment && !long && !/\n|[#>|`]|^\s*[-*\d]/.test(text);
  /* Under a name the drawn lines decide: words that fit one line have the time
     after them, words that wrap have it under them (`.tl-own-line`). */
  const oneParagraph = Boolean(sender) && Boolean(text) && !attachment && !long && !/\n|^\s*(\||```|~~~)|!\[/.test(text.trim());
  const side = (
    <span className="tl-own-side" data-mobile-message-actions={isMobile ? "" : undefined}>
      {indicated ? null : sign}
      {action}
      <CopyIcon text={copyText ?? body} label={tr("feed.copyMd")} />
    </span>
  );
  return (
    <div className="tl-own-root" data-message-row-root="" {...rowAttributes}>
      <div className="tl-own" data-user-bubble="" data-mobile-message={isMobile ? "user" : undefined} data-context={tone === "context" ? "" : undefined}>
        <div className="tl-own-main">
          <div className="tl-own-body">
            {sender ? <SenderLine sender={sender} mobile={isMobile} /> : null}
            {spoken ? <span className="tl-own-spoken" data-spoken=""><Mic aria-hidden />{spoken}</span> : null}
            {tone === "context" ? (
              <span data-message-context-chip className="mb-0.5 flex items-center gap-1 text-caption font-semibold text-info">
                <Layers className="h-3 w-3" aria-hidden />
                {tr("outbox.context.chip")}
              </span>
            ) : null}
            {/* #844: what this turn pointed at, from the reference persisted on
                the record itself. */}
            {selectedContext ? <SelectedContextBadge reference={selectedContext} className="mb-1.5" /> : null}
            {tasks?.length ? <TaskChipBadges tasks={tasks} project={selectedContext?.project} className="mb-1.5" /> : null}
            {attachment ? (
              text ? <span data-text-excerpt className="line-clamp-2 break-words">{text}</span> : null
            ) : oneParagraph ? <div className="tl-own-line"><div>{mdBlocks(text.trim())}</div>{clock ? <div>{clock}</div> : null}</div> : inline ? <span>{mdBlocks(text)}</span> : text ? mdBlocks(long && !whole ? `${text.slice(0, SHOWN).trimEnd()}…` : text) : null}
            {inline && !oneParagraph ? clock : null}
            {long ? (
              <button type="button" className="tl-text-button block" data-closes-above="" aria-expanded={whole} onClick={() => setWhole(!whole)}>
                {t(whole ? "conversation.message.short" : "conversation.message.whole")}
              </button>
            ) : null}
            {transcript ? (
              <details className="tl-own-transcript">
                <summary>{t("feed.voiceContext")}</summary>
                <pre>{transcript}</pre>
              </details>
            ) : null}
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
                  className="inline-flex min-h-[var(--tl-hit)] items-center gap-1 text-caption font-semibold text-accent hover:underline">
                  <FileText className="h-3 w-3" aria-hidden />
                  {attachment.name}
                </a>
              </span>
            ) : pictures?.length ? null : bubbleFooter}
            {inline || oneParagraph ? null : clock ? <div className="tl-own-under">{clock}</div> : null}
            {delivery?.redirect && <div role="status" className="text-caption text-secondary">{delivery.redirect}</div>}
          </div>
          {side}
        </div>
        {pictures?.length ? <PictureRows pictures={pictures} /> : null}
      </div>
      {below ? <div className="tl-own-below">{below}</div> : null}
    </div>
  );
}
