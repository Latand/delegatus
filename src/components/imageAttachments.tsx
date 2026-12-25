"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { ImageIcon, Paperclip } from "@/components/icons";
import { getLocale, translate } from "@/lib/i18n";
/* The refusal contract has ONE home, consumed by every composer (#1224): the
   tray screens an intake here and renders the whole gesture's refusals with the
   same words the task composer uses. */
import {
  attachmentDisplayName,
  refusalStatusText,
  screenAttachments,
  type AttachmentKind,
  type AttachmentRefusal,
} from "@/lib/attachmentIntake";
import { attachmentMegabytes, STREAM_INBOX_FILE_BYTES, type ComposerUploadRef } from "@/lib/filePolicy";
import { uploadComposerFile } from "@/lib/client/composerUpload";
import type { RuntimeImageCapability } from "@/lib/runtime/structuredContent";

/** A settled, deliverable attachment: the ready-only projection the send path,
    limit validation, and `useComposer.canSend` consume. `id` is minted at
    intake and travels to the wire so a late delivery receipt settles the exact
    attachment it carried; it is optional so payloads persisted by older
    sessions (id-less) still type-check and fall back to content matching. */
export interface PendingImage {
  id?: string;
  base64: string;
  mime: string;
  preview: string;
}

export type AttachmentStatus = "reading" | "ready" | "error";

/** A deliverable file: inline bytes or a completed upload reference, plus
    the filename that the inbox preserves for the agent. */
export interface PendingFile {
  id: string;
  name: string;
  mime: string;
  base64: string;
  upload?: ComposerUploadRef;
}

/** A draft keeps the filename and type, plus any completed upload reference.
    Inline bytes remain outside synchronous session storage. */
export interface RestoredFile {
  id?: string;
  name: string;
  mime?: string;
  upload?: ComposerUploadRef;
}

/** One intake slot in the composer tray: committed synchronously as a
    placeholder the instant a file is picked/pasted/dropped, then settled
    independently into `ready` (read or uploaded) or `error` (per-item message +
    retry). One failed read never discards its siblings. */
export interface PendingAttachment {
  id: string;
  kind: AttachmentKind;
  status: AttachmentStatus;
  name: string;
  mime: string;
  /** Instant thumbnail (an object URL where the platform supports it) or the
      decoded data URL once ready; "" while a placeholder has no preview yet. */
  preview: string;
  base64?: string;
  upload?: ComposerUploadRef;
  uploadPercent?: number;
  error?: string;
  /** Retained in memory so a failed read can be retried without re-picking. */
  file: File;
  /** Whether `preview` is a revocable object URL (vs. a data URL). */
  ownsPreview: boolean;
}

let attachmentSeq = 0;
function mintAttachmentId(): string {
  attachmentSeq += 1;
  return `att-${Date.now().toString(36)}-${attachmentSeq}`;
}

/** Best-effort instant thumbnail. `URL.createObjectURL` is a browser API and
    throws on non-Blob test doubles, so a failure just defers the preview to the
    decoded data URL the read produces. */
function createPreview(file: File): { preview: string; ownsPreview: boolean } {
  try {
    const create = (URL as unknown as { createObjectURL?: (blob: unknown) => string }).createObjectURL;
    if (typeof create === "function") return { preview: create(file), ownsPreview: true };
  } catch {
    /* fall through to a deferred data-URL preview */
  }
  return { preview: "", ownsPreview: false };
}

function revokePreview(attachment: PendingAttachment): void {
  if (!attachment.ownsPreview || !attachment.preview) return;
  try {
    (URL as unknown as { revokeObjectURL?: (url: string) => void }).revokeObjectURL?.(attachment.preview);
  } catch {
    /* best-effort */
  }
}

function rawBytesFromBase64(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(value.length * 3 / 4) - padding);
}

function encodedBytesForRawBytes(value: number): number {
  return Math.ceil(value / 3) * 4;
}

function pendingImageLimitError(images: readonly PendingImage[], capability: RuntimeImageCapability | null): string | null {
  if (!capability || images.length === 0) return null;
  if (!capability.supported) return capability.reason ?? translate(getLocale(), "composer.structuredImagesUnavailable");
  if (images.length > capability.maxImages) {
    return translate(getLocale(), "img.tooManyStructured", { max: capability.maxImages });
  }
  if (images.some((image) => rawBytesFromBase64(image.base64) > capability.maxRawBytesPerImage)) {
    return translate(getLocale(), "img.structuredTooLarge", { max: attachmentMegabytes(capability.maxRawBytesPerImage) });
  }
  const encodedBytes = images.reduce((total, image) => total + image.base64.length, 0);
  if (encodedBytes > capability.maxEncodedBytesPerRequest) {
    return translate(getLocale(), "img.structuredAggregateTooLarge", { max: attachmentMegabytes(capability.maxEncodedBytesPerRequest) });
  }
  return null;
}

interface DecodedImage {
  base64: string;
  mime: string;
  dataUrl: string;
}

function readImage(file: File): Promise<DecodedImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      const comma = dataUrl.indexOf(",");
      if (comma < 0) {
        reject(new Error(translate(getLocale(), "img.readFailed")));
        return;
      }
      const base64 = dataUrl.slice(comma + 1);
      resolve({ base64, mime: file.type || "image/png", dataUrl });
    };
    reader.onerror = () => reject(new Error(translate(getLocale(), "img.readFailed")));
    reader.onabort = () => reject(new Error(translate(getLocale(), "img.readAborted")));
    reader.readAsDataURL(file);
  });
}

/** The ready-only, ordered deliverable projection of a tray's images. */
function readyImages(attachments: readonly PendingAttachment[]): PendingImage[] {
  const images: PendingImage[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === "image" && attachment.status === "ready" && attachment.base64) {
      images.push({ id: attachment.id, base64: attachment.base64, mime: attachment.mime, preview: attachment.preview });
    }
  }
  return images;
}

/** The same projection for everything that is not an image (issue #1224). */
function readyFiles(attachments: readonly PendingAttachment[]): PendingFile[] {
  const files: PendingFile[] = [];
  for (const attachment of attachments) {
    if (attachment.kind === "file" && attachment.status === "ready" && (attachment.base64 || attachment.upload)) {
      files.push({ id: attachment.id, name: attachment.name, mime: attachment.mime, base64: attachment.base64 ?? "", ...(attachment.upload ? { upload: attachment.upload } : {}) });
    }
  }
  return files;
}

/**
 * Pending attachments for a text field: paste from the clipboard, pick from the
 * file picker, or drop, previewed progressively and settled independently,
 * removed one at a time or cleared all at once, dropped after send. Shared by
 * the pane composer and the spawn dialog so both accept attachments the same
 * way.
 *
 * The tray owns a `PendingAttachment[]` intake list (`reading`/`ready`/`error`
 * slots); the send path, limit validation, and `canSend` read the derived,
 * ready-only `images`/`imagesRef` projection so those surfaces stay
 * source-compatible with the old `{ base64, mime, preview }[]` contract, plus
 * the `files`/`filesRef` projection for everything that is not an image.
 *
 * `acceptFiles` is what separates the two composers (issue #1224): the pane
 * composer delivers a general file by writing it to the inbox and naming its
 * path, so it takes anything; a surface with no such road says so out loud
 * instead of dropping the file on the floor.
 */
export function useImageAttachments(handlers: {
  onError: (message: string) => void;
  onAdded?: () => void;
  imageCapability?: RuntimeImageCapability | null;
  acceptFiles?: boolean;
  /** The project a streamed upload is made for. */
  uploadProject?: string;
}) {
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  const imagesRef = useRef<PendingImage[]>([]);
  const filesRef = useRef<PendingFile[]>([]);
  const uploads = useRef(new Map<string, AbortController>());
  const unmountedRef = useRef(false);
  const capability = handlers.imageCapability ?? null;
  const acceptFiles = handlers.acceptFiles === true;

  /* Owned object URLs live exactly as long as the tray: remove/clear revoke
     theirs on the spot, and unmount revokes whatever is left — exactly once,
     since the list is emptied in the same pass. After unmount the tray is
     inert: a FileReader that settles late must neither commit state nor
     resurrect a slot (PR #431). */
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const controller of uploads.current.values()) controller.abort();
      uploads.current.clear();
      for (const attachment of attachmentsRef.current) revokePreview(attachment);
      attachmentsRef.current = [];
      imagesRef.current = [];
      filesRef.current = [];
    };
  }, []);

  const commit = (next: PendingAttachment[]) => {
    if (unmountedRef.current) return;
    attachmentsRef.current = next;
    imagesRef.current = readyImages(next);
    filesRef.current = readyFiles(next);
    setAttachments(next);
  };

  /* Read-modify-write against the ref, so concurrent per-file settlements and
     removals compose without clobbering one another. */
  const patch = (id: string, apply: (attachment: PendingAttachment) => PendingAttachment) => {
    const next = attachmentsRef.current.map((attachment) => (attachment.id === id ? apply(attachment) : attachment));
    commit(next);
  };

  const images = useMemo(() => readyImages(attachments), [attachments]);
  const files = useMemo(() => readyFiles(attachments), [attachments]);

  const reportPendingLimit = (next: readonly PendingImage[]): boolean => {
    const error = pendingImageLimitError(next, capability);
    if (!error) return true;
    handlers.onError(error);
    return false;
  };

  const settle = (id: string, file: File) => {
    const slot = attachmentsRef.current.find(attachment => attachment.id === id);
    if (slot?.kind === "file" && file.size > STREAM_INBOX_FILE_BYTES) {
      const controller = new AbortController();
      uploads.current.set(id, controller);
      void uploadComposerFile(file, controller.signal, percent => {
        if (uploads.current.get(id) === controller) patch(id, attachment => ({ ...attachment, uploadPercent: percent }));
      }, handlers.uploadProject).then(upload => {
        if (uploads.current.get(id) !== controller) return;
        patch(id, attachment => ({ ...attachment, status: "ready", base64: "", upload, uploadPercent: undefined }));
      }, error => {
        if (uploads.current.get(id) !== controller) return;
        patch(id, attachment => ({ ...attachment, status: "error", error: refusalStatusText([{
          name: attachment.name, reason: error instanceof Error ? error.message : translate(getLocale(), "attach.error"),
        }]) }));
      }).finally(() => { if (uploads.current.get(id) === controller) uploads.current.delete(id); });
      return;
    }
    readImage(file).then(
      (decoded) => {
        const current = attachmentsRef.current.find((attachment) => attachment.id === id);
        if (!current) return; /* removed while reading — never resurrect */
        /* THE INVARIANT: no slot sits in `ready` while the deliverable
           projection excludes it. `readyImages`/`readyFiles` both require
           bytes, so a read that came back with none has to error here — a
           `ready` tile that cannot be delivered claims delivery and then
           leaves with the send, which is the silent discard #1224 removes. */
        if (!decoded.base64) {
          const name = current.name || attachmentDisplayName(current.file, current.kind);
          const message = refusalStatusText([{ name, reason: translate(getLocale(), "attach.empty") }]);
          handlers.onError(message);
          patch(id, (attachment) => ({ ...attachment, status: "error", base64: undefined, error: message }));
          return;
        }
        if (current.kind === "file") {
          /* A file carries no preview and consults no image capability: its
             bytes go to the inbox and the message names the path (#1224). */
          patch(id, (attachment) => ({ ...attachment, status: "ready", base64: decoded.base64 }));
          return;
        }
        const projected = [
          ...readyImages(attachmentsRef.current.filter((attachment) => attachment.id !== id)),
          { id, base64: decoded.base64, mime: decoded.mime, preview: current.preview || decoded.dataUrl },
        ];
        if (pendingImageLimitError(projected, capability)) {
          /* The ready set would breach the host limit — surface it and error the
             slot instead of silently exceeding the budget. */
          handlers.onError(pendingImageLimitError(projected, capability)!);
          patch(id, (attachment) => ({ ...attachment, status: "error", error: translate(getLocale(), "img.error") }));
          return;
        }
        patch(id, (attachment) => ({
          ...attachment,
          status: "ready",
          base64: decoded.base64,
          mime: decoded.mime,
          preview: attachment.preview || decoded.dataUrl,
        }));
      },
      (error: unknown) => {
        const current = attachmentsRef.current.find((attachment) => attachment.id === id);
        if (!current) return;
        patch(id, (attachment) => ({
          ...attachment,
          status: "error",
          error: error instanceof Error
            ? error.message
            : translate(getLocale(), current.kind === "file" ? "attach.error" : "img.error"),
        }));
      },
    );
  };

  const addFiles = (input: File[]) => {
    if (!input.length) return;
    /* The screen — and every sentence it produces — is the shared one (#1224).
       Every refusal in ONE intake is accumulated and written to the status as a
       single message: `onError` owns a single slot, so a call per file left
       only the last refusal on screen and every other refused file disappeared
       unnamed, which is the silent discard this issue exists to remove in a new
       form. Non-error slots (reading or ready) count toward the caps since they
       all intend to send. */
    const liveFiles = attachmentsRef.current.filter((attachment) => attachment.kind === "file" && attachment.status !== "error");
    const screened = screenAttachments(input, {
      acceptFiles,
      imageCapability: capability,
      staged: {
        files: liveFiles.length,
        bytes: liveFiles.reduce((total, attachment) => total + (attachment.upload?.bytes ?? attachment.file.size), 0),
      },
    });
    let accepted = screened.accepted;
    const refusals: AttachmentRefusal[] = [...screened.refusals];
    const reportRefusals = (): boolean => {
      if (!refusals.length) return false;
      handlers.onError(refusalStatusText(refusals));
      return true;
    };

    /* The one budget the shared screen cannot weigh: the host's negotiated
       image request budget, which is measured in ENCODED bytes against slots
       already staged in this tray. A breach refuses the IMAGES by name rather
       than the whole batch — a document in the same gesture is not over any
       budget of its own. */
    const acceptedImages = accepted.filter((entry) => entry.kind === "image");
    if (capability && acceptedImages.length) {
      const liveImages = attachmentsRef.current.filter((attachment) => attachment.kind === "image" && attachment.status !== "error");
      const encodedBytes = liveImages.reduce((total, attachment) => total + (attachment.base64?.length ?? encodedBytesForRawBytes(attachment.file.size)), 0)
        + acceptedImages.reduce((total, entry) => total + encodedBytesForRawBytes(entry.file.size), 0);
      const overBudget = liveImages.length + acceptedImages.length > capability.maxImages
        ? translate(getLocale(), "img.tooManyStructured", { max: capability.maxImages })
        : encodedBytes > capability.maxEncodedBytesPerRequest
          ? translate(getLocale(), "img.structuredAggregateTooLarge", { max: attachmentMegabytes(capability.maxEncodedBytesPerRequest) })
          : null;
      if (overBudget) {
        for (const entry of acceptedImages) {
          refusals.push({ name: attachmentDisplayName(entry.file, "image"), reason: overBudget });
        }
        accepted = accepted.filter((entry) => entry.kind !== "image");
      }
    }

    if (!accepted.length) {
      reportRefusals();
      return;
    }
    /* Commit every placeholder synchronously in selection order, then settle
       each read independently: a slow file never blocks its siblings from
       appearing and a failed read errors alone. */
    const placeholders = accepted.map(({ file, kind }): PendingAttachment => {
      /* A document has no thumbnail to show; its tile carries the filename. */
      const { preview, ownsPreview } = kind === "image" ? createPreview(file) : { preview: "", ownsPreview: false };
      return {
        id: mintAttachmentId(),
        kind,
        status: "reading",
        name: attachmentDisplayName(file, kind),
        mime: file.type || (kind === "image" ? "image/png" : "application/octet-stream"),
        preview,
        file,
        ownsPreview,
      };
    });
    commit([...attachmentsRef.current, ...placeholders]);
    /* onAdded clears the status line at both call sites; a mixed batch keeps
       the rejection message on screen instead of wiping it right away. */
    if (!reportRefusals()) handlers.onAdded?.();
    for (const placeholder of placeholders) settle(placeholder.id, placeholder.file);
  };

  const remove = (id: string) => {
    uploads.current.get(id)?.abort();
    uploads.current.delete(id);
    const target = attachmentsRef.current.find((attachment) => attachment.id === id);
    if (target) revokePreview(target);
    commit(attachmentsRef.current.filter((attachment) => attachment.id !== id));
  };

  const retry = (id: string) => {
    const target = attachmentsRef.current.find((attachment) => attachment.id === id);
    if (!target || target.status !== "error") return;
    if (target.kind === "file") {
      const others = attachmentsRef.current.filter(slot => slot.id !== id && slot.kind === "file" && slot.status !== "error");
      const screened = screenAttachments([target.file], { acceptFiles, staged: {
        files: others.length, bytes: others.reduce((sum, slot) => sum + (slot.upload?.bytes ?? slot.file.size), 0),
      } });
      if (screened.refusals.length) {
        const error = refusalStatusText(screened.refusals);
        handlers.onError(error);
        patch(id, slot => ({ ...slot, error }));
        return;
      }
    }
    patch(id, (attachment) => ({ ...attachment, status: "reading", error: undefined }));
    settle(id, target.file);
  };

  const clearAll = () => {
    for (const controller of uploads.current.values()) controller.abort();
    uploads.current.clear();
    for (const attachment of attachmentsRef.current) revokePreview(attachment);
    commit([]);
  };

  const settleDelivered = (delivered: readonly PendingImage[], deliveredFiles: readonly PendingFile[] = []) => {
    const remaining = [...attachmentsRef.current];
    let changed = false;
    for (const sent of delivered) {
      const index = sent.id
        ? remaining.findIndex((attachment) => attachment.id === sent.id)
        : remaining.findIndex((attachment) =>
          attachment.kind === "image"
          && attachment.status === "ready"
          && attachment.base64 === sent.base64
          && attachment.mime === sent.mime);
      if (index < 0) continue;
      const [settled] = remaining.splice(index, 1);
      if (settled) revokePreview(settled);
      changed = true;
    }
    /* File slots settle by their intake id only: two attachments of the same
       name are two files, and a late receipt must never consume the one staged
       for the NEXT message. */
    for (const sent of deliveredFiles) {
      const index = remaining.findIndex((attachment) => attachment.kind === "file" && attachment.id === sent.id);
      if (index < 0) continue;
      remaining.splice(index, 1);
      changed = true;
    }
    if (changed) commit(remaining);
  };

  const hasReading = attachments.some((attachment) => attachment.status === "reading");
  const hasError = attachments.some((attachment) => attachment.status === "error");
  const hasFiles = attachments.some((attachment) => attachment.kind === "file");

  return {
    /** The full intake list (reading/ready/error) rendered by the tray. */
    attachments,
    /** Ready-only, ordered deliverable projection — the send-path source. */
    images,
    /** The same, for non-image attachments delivered by inbox path (#1224). */
    files,
    /** True while any staged slot is a file, so the surrounding copy can stop
        saying "images" when it no longer means only images. */
    hasFiles,
    /** Whether this tray takes anything or images only — the picker widens its
        `accept` to match, so a phone offers the Files app. */
    acceptsFiles: acceptFiles,
    /** Latest committed ready projection, for async send closures whose
        render-scope `images` may be stale by the time a receipt settles. */
    imagesRef,
    filesRef,
    /** The whole intake list as last committed, reading and refused slots
        included: what a late answer checks before it gives a draft back. */
    attachmentsRef,
    /** True while a placeholder is still decoding — Send blocks so no image is
        silently dropped mid-read. */
    hasReading,
    /** True while a slot failed — Send blocks until it is removed or retried. */
    hasError,
    addFiles,
    remove,
    retry,
    clearAll,
    /** Settle a delivered snapshot against the full intake list. Exact intake
        ids remove only the slots sent on that generation, keeping later
        reading/error slots and every survivor's owned preview alive. */
    settleDelivered,
    /** Drop everything after a send (no confirmation), revoking previews. */
    clear: clearAll,
    /* Completed upload references and in-memory inline bytes restore ready.
       A draft retaining only a filename restores a named error that asks for
       the file to be picked again. */
    replace: (next: PendingImage[], files: readonly (RestoredFile | PendingFile)[] = []) => {
      if (!reportPendingLimit(next)) return false;
      for (const controller of uploads.current.values()) controller.abort();
      uploads.current.clear();
      for (const attachment of attachmentsRef.current) revokePreview(attachment);
      const restoredImages = next.map((image): PendingAttachment => ({
        id: image.id ?? mintAttachmentId(),
        kind: "image",
        status: "ready",
        name: translate(getLocale(), "img.image"),
        mime: image.mime,
        preview: image.preview,
        base64: image.base64,
        file: new File([], translate(getLocale(), "img.image"), { type: image.mime }),
        ownsPreview: false,
      }));
      const restoredFiles = files.map((file): PendingAttachment => {
        const name = file.name || translate(getLocale(), "attach.file");
        /* A draft given back from memory still has its bytes — a queue hand-off
           the runtime refused — and comes back deliverable, as it was staged. */
        if (file.upload || "base64" in file && file.base64) {
          const mime = file.mime || "application/octet-stream";
          const base64 = "base64" in file ? file.base64 : "";
          return {
            id: file.id || mintAttachmentId(), kind: "file", status: "ready", name, mime, preview: "", base64,
            ...(file.upload ? { upload: file.upload } : {}),
            file: new File([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], name, { type: mime }),
            ownsPreview: false,
          };
        }
        return {
          id: file.id ?? mintAttachmentId(),
          kind: "file",
          /* `error` is what blocks Send and shows the reason: the slot must not
             read as deliverable when the bytes are gone. */
          status: "error",
          name,
          mime: file.mime || "application/octet-stream",
          preview: "",
          error: refusalStatusText([{ name, reason: translate(getLocale(), "attach.notRestored") }]),
          file: new File([], name, { type: file.mime || "application/octet-stream" }),
          ownsPreview: false,
        };
      });
      commit([...restoredImages, ...restoredFiles]);
      return true;
    },
    validate: () => reportPendingLimit(imagesRef.current),
  };
}

export type UseImageAttachmentsReturn = ReturnType<typeof useImageAttachments>;

/** Hidden file input plus its trigger button, wired to a picker ref it owns
    internally. Shared by the pane composer and the spawn dialog.

    `acceptFiles` drops the `accept="image/*"` filter (issue #1224). That
    attribute is exactly what makes a phone open the photo library and hide the
    Files app, so a composer that can deliver a document must not carry it. */
export function ImagePickerButton({
  onFiles,
  ariaLabel,
  className,
  disabled = false,
  disabledReason,
  acceptFiles = false,
}: {
  onFiles: (files: File[]) => void;
  ariaLabel: string;
  className: string;
  disabled?: boolean;
  disabledReason?: string;
  acceptFiles?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={fileRef}
        type="file"
        {...(acceptFiles ? {} : { accept: "image/*" })}
        multiple
        disabled={disabled}
        className="hidden"
        onChange={(event) => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <button type="button" aria-label={ariaLabel} title={disabledReason} disabled={disabled} onClick={() => fileRef.current?.click()} className={className}>
        {acceptFiles ? <Paperclip aria-hidden /> : <ImageIcon aria-hidden />}
      </button>
    </>
  );
}
