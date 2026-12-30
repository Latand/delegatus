"use client";

import { CalendarClock, Loader2, RotateCcw, RotateCw, X } from "lucide-react";
import type { ReactNode } from "react";

import { ComposerBar } from "@/components/ComposerBar";
import { attachmentPreviewUrl } from "@/components/tasks/taskApi";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { UseTaskDraftReturn } from "@/hooks/useTaskDraft";
import { refusalStatusText } from "@/lib/attachmentIntake";
import { formatDue, fromDueInput, isOverdue, toDueInputValue } from "@/lib/tasks/helpers";
import { getLocale, useLocale } from "@/lib/i18n";

/** Shows the default before creation; a picked date can be reset to it. */
function DueChip({ draft }: { draft: UseTaskDraftReturn }) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const { dueAt, dueTz, setDue, clearDue, defaultDue } = draft;
  const shownAt = dueAt ?? defaultDue.dueAt;
  const shownZone = dueTz ?? defaultDue.dueTz;
  const overdue = dueAt ? isOverdue(dueAt) : false;

  return (
    <span data-task-due={dueAt ? "picked" : "default"} className="inline-flex items-center gap-1">
      <label
        /* On the phone it is one of the field's 44 px tools, which draw no box of their own. */
        className={`relative inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-semibold ${overdue ? "text-danger" : "text-secondary"} ${
          isMobile ? "min-h-11 px-1 text-[12px]"
            : `rounded-full px-1.5 py-1 text-[9.5px] ${overdue ? "bg-danger-soft" : "bg-sunken"} ${dueAt ? "" : "border border-muted hover:text-accent"}`
        }`}
        title={t(dueAt ? "tasks.dueTitle" : "tasks.defaultDueTitle", { zone: shownZone })}
      >
        <CalendarClock className={isMobile ? "h-4 w-4" : "h-3 w-3"} aria-hidden />
        {dueAt ? null : <span data-task-due-default className="max-[359px]:sr-only">{t("tasks.defaultDueWord")} ·</span>}
        <span>{formatDue(shownAt, shownZone, getLocale())}</span>
        <input
          type="datetime-local"
          aria-label={t("tasks.addDue")}
          value={toDueInputValue(shownAt)}
          onChange={(event) => {
            const parsed = fromDueInput(event.target.value);
            if (parsed) setDue(parsed);
            else clearDue();
          }}
          /* The native control is the whole hit target but visually collapsed
             behind the chip label — a click anywhere on the pill opens it. */
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </label>
      {dueAt ? (
        <button
          type="button"
          aria-label={t("tasks.resetDue")}
          onClick={clearDue}
          title={t("tasks.resetDue")}
          className={`inline-flex shrink-0 items-center justify-center rounded-full text-muted hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
            isMobile ? "h-11 w-11" : "h-6 w-6"
          }`}
        >
          <RotateCcw className={isMobile ? "h-4 w-4" : "h-3 w-3"} aria-hidden />
        </button>
      ) : null}
    </span>
  );
}

/** Thumbnails of the staged (already-uploaded) attachments, served from their
    durable refs so they render after reload. Read-only apart from remove. */
function StagedAttachments({ draft }: { draft: UseTaskDraftReturn }) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  if (!draft.attachments.length) return null;
  /* Touch has no hover, so the phone shows each attachment as a row with a
     persistent 44px remove target beside the thumbnail (finding 4); desktop
     keeps the compact hover-to-remove grid. */
  if (isMobile) {
    return (
      <div className="flex flex-col gap-1.5">
        {draft.attachments.map((att, idx) => (
          <div key={att.id} className="flex items-center gap-2 rounded-[8px] border border-border bg-card p-1.5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={attachmentPreviewUrl(att, draft.project)} alt={t("img.previewAlt", { n: idx + 1 })} className="h-11 w-11 shrink-0 rounded border border-border object-cover" />
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-muted">{t("img.previewAlt", { n: idx + 1 })}</span>
            <button
              type="button"
              onClick={() => draft.removeAttachment(att.id)}
              aria-label={t("img.removeAria", { n: idx + 1 })}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-canvas text-muted hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {draft.attachments.map((att, idx) => (
        <div key={att.id} className="group/att relative">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={attachmentPreviewUrl(att, draft.project)} alt={t("img.previewAlt", { n: idx + 1 })} className="h-10 w-10 rounded border border-border object-cover" />
          <button
            type="button"
            onClick={() => draft.removeAttachment(att.id)}
            aria-label={t("img.removeAria", { n: idx + 1 })}
            className="absolute -right-1 -top-1 hidden h-4 w-4 items-center justify-center rounded-full border border-border bg-card text-muted shadow-1 hover:text-danger group-hover/att:flex focus-visible:flex focus-visible:outline-none"
          >
            <X className="h-2.5 w-2.5" aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Picked images that are not stored: each on its way up, or saying why it did
    not make it beside its own Retry and Remove. The task is not created while
    any of them is here. */
function UnsentAttachments({ draft }: { draft: UseTaskDraftReturn }) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  if (!draft.uploads.length) return null;
  const control = `flex shrink-0 items-center justify-center rounded-full border border-border bg-canvas text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${
    isMobile ? "h-11 w-11" : "h-6 w-6"
  }`;
  const glyph = isMobile ? "h-4 w-4" : "h-3 w-3";
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {draft.uploads.map((slot) => (
        <div key={slot.id} data-task-upload={slot.error ? "failed" : "uploading"} className="flex min-w-0 items-center gap-2 rounded-[8px] border border-border bg-card p-1.5">
          {slot.error ? null : <Loader2 className={`${glyph} shrink-0 animate-spin text-muted`} aria-hidden />}
          <span role="status" className={`min-w-0 flex-1 whitespace-pre-line break-words text-caption font-semibold ${slot.error ? "text-danger" : "text-muted"}`}>
            {slot.error ? refusalStatusText([{ name: slot.name, reason: slot.error }]) : t("attach.uploadingNamed", { name: slot.name })}
          </span>
          {slot.error && slot.file ? (
            <button type="button" onClick={() => draft.retryUpload(slot.id)} aria-label={t("attach.retryAria", { name: slot.name })} title={t("img.retry")} className={`${control} hover:text-accent`}>
              <RotateCw className={glyph} aria-hidden />
            </button>
          ) : null}
          <button type="button" onClick={() => draft.removeUpload(slot.id)} aria-label={t("attach.removeAria", { name: slot.name })} className={`${control} hover:text-danger`}>
            <X className={glyph} aria-hidden />
          </button>
        </div>
      ))}
      <span className="text-caption font-semibold text-warning">
        {t(draft.uploads.some((slot) => slot.error) ? "img.blockedFailed" : "img.blockedReading")}
      </span>
    </div>
  );
}

/**
 * The one composer every rich task-creation entry point renders: the shared
 * `ComposerBar` (text, voice, images) plus a deadline chip. Images are routed
 * to the draft's durable, upload-on-add store (`onAttachFiles`) so staged refs
 * survive reload. State lives in `useTaskDraft`; the caller owns the commit
 * (`submit` on the draft) and the left-slot chrome (target count, a label, …).
 */
export function TaskComposer({
  draft,
  placeholder,
  createLabel,
  leftSlot,
}: {
  draft: UseTaskDraftReturn;
  placeholder: string;
  createLabel: string;
  /** Extra bottom-row left content (e.g. the target count on the sheet). */
  leftSlot?: ReactNode;
}) {
  const { t } = useLocale();
  return (
    <>
      <ComposerBar
        composer={draft.composer}
        placeholder={placeholder}
        textareaAriaLabel={t("tasks.editAria")}
        imageAriaLabel={t("composer.addImages")}
        sendLabelIdle={createLabel}
        sendLabelRecording={t("composer.stopAndSend")}
        onAttachFiles={(files) => void draft.addFiles(files)}
        leftSlot={
          <span className="flex min-w-0 items-center gap-1">
            <DueChip draft={draft} />
            {leftSlot}
          </span>
        }
      />
      <StagedAttachments draft={draft} />
      <UnsentAttachments draft={draft} />
    </>
  );
}
