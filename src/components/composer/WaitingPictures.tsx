"use client";

import { useCallback, useLayoutEffect, useState } from "react";
import { FileText, ImageOff, Loader2, RotateCw, X } from "lucide-react";

import { PictureViewer } from "@/components/feed/Lightbox";
import type { PendingAttachment } from "@/components/imageAttachments";
import { PHONE_LINE_OF_PICTURES_PX, PHONE_SHORT_COLUMN_PX } from "@/lib/composerScroll";
import { useLocale } from "@/lib/i18n";

import { LINE_GAP_PX, pictureLine, TILE_PX, tileRows } from "./waitingRoom";

/** Until a picture says its own. */
const USUAL = 4 / 3;

/**
 * What waits in the field to be sent. Every picture is whole, nothing lies on
 * one, and its number stands beside or under it, so a message can say «the
 * third one». A press opens the full-screen viewer, where a picture is removed.
 * A file has no picture to open: its row holds its name and its own removal.
 *
 * `column` is the phone's conversation height: under a full screen the
 * pictures stand in one line, and on a short screen with the keyboard up the
 * line is all there is.
 */
export function WaitingPictures({ attachments, phone, column = 0, onRemove, onRetry, onClearAll, onBlock }: {
  attachments: PendingAttachment[];
  phone: boolean;
  column?: number;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onClearAll: () => void;
  onBlock?: (node: HTMLElement | null) => void;
}) {
  const { t } = useLocale();
  const [opened, setOpened] = useState<string | null>(null);
  const [proportions, setProportions] = useState<Readonly<Record<string, number>>>({});
  const [block, setBlock] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 360 : window.innerWidth - 28));
  const attach = useCallback((node: HTMLElement | null) => { setBlock(node); onBlock?.(node); }, [onBlock]);
  useLayoutEffect(() => {
    /* The field can stand in another window, so its own is asked. */
    const view = block?.ownerDocument.defaultView;
    if (!block || !view?.ResizeObserver) return;
    const read = () => {
      const { paddingLeft, paddingRight } = view.getComputedStyle(block);
      const room = block.clientWidth - (parseFloat(paddingLeft) || 0) - (parseFloat(paddingRight) || 0);
      if (room > 0) setWidth(room);
    };
    read();
    const observer = new view.ResizeObserver(read);
    observer.observe(block);
    return () => observer.disconnect();
  }, [block]);

  if (!attachments.length) return null;
  const pictures = attachments.filter((attachment) => attachment.kind === "image");
  const files = attachments.filter((attachment) => attachment.kind === "file");
  const failed = pictures.filter((picture) => picture.status === "error");
  /* What can be looked at: a picture that could not be read stands in words below. */
  const seen = pictures.filter((picture) => picture.preview && picture.status !== "error");
  const own = pictures.map((picture) => proportions[picture.id] ?? USUAL);
  const tight = phone && column > 0 && column < PHONE_SHORT_COLUMN_PX;
  const inLine = pictures.length > 0 && (tight || (phone && column > 0 && column < PHONE_LINE_OF_PICTURES_PX) || tileRows(own, width) > 2);
  const line = inLine ? pictureLine(own, width) : null;
  const measure = (id: string) => (event: { currentTarget: HTMLImageElement }) => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (!naturalWidth || !naturalHeight) return;
    setProportions((known) => (known[id] ? known : { ...known, [id]: naturalWidth / naturalHeight }));
  };
  const count = files.length
    ? pictures.length ? t("composer.attachmentsCount", { count: attachments.length }) : t("composer.waiting.files", { count: files.length })
    : t("composer.waiting.pictures", { count: pictures.length });
  const picture = (entry: PendingAttachment, at: number) => entry.preview && entry.status !== "error"
    /* eslint-disable-next-line @next/next/no-img-element */
    ? <img src={entry.preview} alt="" draggable={false} onLoad={measure(entry.id)} data-reading={entry.status === "reading" ? "" : undefined} />
    : <span className="fld-no-picture" aria-label={entry.status === "reading" ? t("img.readingAria", { n: at + 1 }) : entry.error}>
        {entry.status === "reading" ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden /> : <ImageOff aria-hidden />}
      </span>;
  const at = opened === null ? -1 : seen.findIndex((entry) => entry.id === opened);

  return (
    <div ref={attach} className="fld-waiting" data-testid="attachment-tray" aria-label={count} role="group">
      {tight ? null : (
        <div className="fld-waiting-head">
          <span>{count}</span>
          <button type="button" data-clear-all="" aria-label={t(files.length ? "attach.clearAllAria" : "img.clearAllAria")} onClick={onClearAll}>{t("img.clearAll")}</button>
        </div>
      )}
      {line ? (
        <button type="button" className="fld-line-of-pictures" data-picture-line="" aria-label={t("composer.waiting.open", { pictures: t("composer.waiting.pictures", { count: pictures.length }) })}
          style={{ gap: LINE_GAP_PX }} disabled={!seen.length} onClick={() => setOpened(seen[0]!.id)}>
          {pictures.slice(0, line.shown).map((entry, index) => (
            <span key={entry.id} data-testid="attachment-tile" data-tile={index + 1} data-status={entry.status} data-kind="image" style={{ width: line.height * own[index]! }}>
              <span className="fld-picture" style={{ height: line.height }}>{picture(entry, index)}</span>
              <span className="fld-number" aria-hidden>{index + 1}</span>
            </span>
          ))}
          {line.shown < pictures.length ? <span className="fld-rest" aria-hidden>+{pictures.length - line.shown}</span> : null}
        </button>
      ) : pictures.length ? (
        <div className="fld-tiles">
          {pictures.map((entry, index) => (
            <button key={entry.id} type="button" className="fld-tile" data-testid="attachment-tile" data-tile={index + 1} data-status={entry.status} data-kind="image"
              aria-label={t("conversation.picture.open", { n: index + 1 })} disabled={!seen.includes(entry)} onClick={() => setOpened(entry.id)}>
              <span className="fld-number" aria-hidden>{index + 1}</span>
              <span className="fld-picture" style={{ height: TILE_PX, width: TILE_PX * own[index]! }}>{picture(entry, index)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {files.map((file) => (
        <div key={file.id} className="fld-file" data-testid="attachment-tile" data-status={file.status} data-kind="file">
          {file.status === "reading" && file.uploadPercent === undefined ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-label={t("attach.readingAria", { name: file.name })} /> : <FileText aria-hidden />}
          <span className="fld-file-name" title={file.name}>{file.name}</span>
          {file.uploadPercent !== undefined && file.status === "reading" ? (
            <span role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={file.uploadPercent} className="fld-file-share"
              aria-label={t("attach.uploading", { name: file.name, percent: file.uploadPercent })}>{file.uploadPercent}%</span>
          ) : null}
          {file.status === "error" ? <Retry label={t("attach.retryAria", { name: file.name })} word={t("img.retry")} onRetry={() => onRetry(file.id)} /> : null}
          <button type="button" className="fld-icon" aria-label={t("attach.removeAria", { name: file.name })} onClick={() => onRemove(file.id)}><X aria-hidden /></button>
        </div>
      ))}
      {/* What went wrong stands in words: a picture that could not be read has nothing to open. */}
      {[...failed, ...files.filter((file) => file.status === "error")].some((entry) => entry.error) ? (
        <ul className="fld-failures" data-testid="attachment-errors">
          {failed.map((entry) => {
            const n = pictures.indexOf(entry) + 1;
            return (
              <li key={entry.id}>
                <span>{n}. {entry.error}</span>
                <Retry label={t("img.retryAria", { n })} word={t("img.retry")} onRetry={() => onRetry(entry.id)} />
                <button type="button" className="fld-icon" aria-label={t("img.removeAria", { n })} onClick={() => onRemove(entry.id)}><X aria-hidden /></button>
              </li>
            );
          })}
          {files.map((file) => (file.status === "error" && file.error ? <li key={file.id}><span>{file.error}</span></li> : null))}
        </ul>
      ) : null}
      {at >= 0 ? (
        <PictureViewer
          images={seen.map((entry) => ({ src: entry.preview, alt: t("img.previewAlt", { n: pictures.indexOf(entry) + 1 }) }))}
          index={at}
          onIndex={(next) => setOpened(seen[next]!.id)}
          onRemove={(index) => {
            const gone = seen[index]!;
            setOpened(seen[index + 1]?.id ?? seen[index - 1]?.id ?? null);
            onRemove(gone.id);
          }}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </div>
  );
}

function Retry({ label, word, onRetry }: { label: string; word: string; onRetry: () => void }) {
  return <button type="button" className="fld-retry" aria-label={label} onClick={onRetry}><RotateCw aria-hidden />{word}</button>;
}
