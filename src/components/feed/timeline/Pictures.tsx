"use client";

import { useState, type SyntheticEvent } from "react";
import { ImageOff, Trash2 } from "lucide-react";

import { useLocale } from "@/lib/i18n";

import { artifactBasename, artifactMetaUrl, type FileGrant } from "../../preview/artifactResource";
import { useFileGrant } from "../fileGrant";
import { imageCardText } from "../imageText";
import { inboxImageSrc } from "../inboxImageSrc";
import { pictureOrigin, type Picture } from "../items/pictures";
import { GalleryOwnerProvider, Lightbox } from "../Lightbox";
import { useTimeline } from "./surface";

/* Pictures in the feed: rows of whole tiles, each row filling the width at
   the pictures' own proportions. None is cropped and nothing lies on one; its
   number stands under it, and a press opens it full screen. */

type Failure = "gone" | "outside" | "unavailable" | "deleted";
const FAILURE_KEY = { deleted: "inbox.deleted", gone: "render.imageGone", outside: "render.imageOutsideRoots", unavailable: "render.imageUnavailable" } as const;

/** Why a file could not be drawn, from the artifact route's typed code. */
async function pathFailure(path: string, grant: FileGrant | null): Promise<Failure> {
  try {
    const res = await fetch(artifactMetaUrl(path, grant), { cache: "no-store" });
    if (res.ok) return "unavailable";
    const code = ((await res.json().catch(() => ({}))) as { code?: unknown }).code;
    return code === "not-found" || code === "not-a-file" ? "gone" : code === "access-denied" ? "outside" : "unavailable";
  } catch {
    return "unavailable";
  }
}

/* The size a picture turned out to have, so its place is right the next time
   its row is drawn. */
const measured = new Map<string, number>();
const MEASURED_MAX = 500;
function remember(src: string, proportion: number): void {
  if (measured.size >= MEASURED_MAX) measured.delete(measured.keys().next().value!);
  measured.set(src.length > 512 ? `${src.length}:${src.slice(-128)}` : src, proportion);
}
const recall = (src: string) => measured.get(src.length > 512 ? `${src.length}:${src.slice(-128)}` : src);
/** Until a picture says its own. */
const USUAL = 4 / 3;
/* As tall as a phone's screenshot must be to be read in the feed. */
const TALLEST = { phone: "min(50dvh, 420px)", desktop: "360px" };

function rowsOf(count: number, phone: boolean): number {
  if (count <= 2) return Math.max(1, count);
  return phone ? Math.min(3, Math.ceil(count / 2)) : Math.min(5, count);
}

const ACTION = "inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-white/25 px-2.5 text-[12.5px] font-semibold text-white hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 disabled:opacity-60 sm:min-h-8";

/** An attached picture is a file Delegatus keeps, and nothing else removes it.
    Two presses do, in the viewer that shows it whole. */
function DeleteFile({ name, onDeleted }: { name: string; onDeleted: () => void }) {
  const { t } = useLocale();
  const [asked, setAsked] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const remove = async () => {
    setDeleting(true);
    setError("");
    try {
      const res = await fetch(inboxImageSrc(name), { method: "DELETE" });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (res.ok && json.ok) return onDeleted();
      setError(json.error ?? t("common.failedDelete"));
    } catch {
      setError(t("common.serverUnavailable"));
    }
    setDeleting(false);
    setAsked(false);
  };
  return (
    <span className="inline-flex items-center gap-1.5" data-delete-file="">
      {error ? <span role="alert" className="text-[12.5px] font-semibold text-white">{error}</span> : null}
      {asked ? (
        <>
          <button type="button" className={`${ACTION} bg-danger`} disabled={deleting} onClick={() => void remove()}>{deleting ? t("trash.deleting") : t("inbox.confirmDelete")}</button>
          <button type="button" className={ACTION} disabled={deleting} onClick={() => setAsked(false)}>{t("common.cancel")}</button>
        </>
      ) : (
        <button type="button" className={ACTION} aria-label={t("inbox.deleteAria", { name })} title={t("inbox.deleteFromDisk")} onClick={() => setAsked(true)}><Trash2 className="h-4 w-4" aria-hidden /></button>
      )}
    </span>
  );
}

export function PictureRows({ pictures, quietOutsideRoots = false }: { pictures: readonly Picture[]; quietOutsideRoots?: boolean }) {
  const { phone } = useTimeline();
  const { t } = useLocale();
  const grant = useFileGrant();
  const [, redraw] = useState(0);
  const [failed, setFailed] = useState<Readonly<Record<string, Failure>>>({});
  const [opened, setOpened] = useState<number | null>(null);
  const shown = pictures.map((picture) => {
    if ("name" in picture) {
      const src = inboxImageSrc(picture.name, grant?.taskId ?? null);
      return { picture, src, alt: t("inbox.attachedAlt", { name: picture.name }), name: "", caption: picture.path, proportion: recall(src) ?? USUAL };
    }
    const { src, label, name, caption } = imageCardText(picture, null, grant);
    return { picture, src, alt: label, name, caption: caption || name, proportion: picture.w && picture.h ? picture.w / picture.h : recall(src) ?? USUAL };
  });
  const per = rowsOf(shown.length, phone);
  const tallest = phone ? TALLEST.phone : TALLEST.desktop;
  const load = (src: string) => (event: SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (!naturalWidth || !naturalHeight || Math.abs((recall(src) ?? 0) - naturalWidth / naturalHeight) < 0.001) return;
    remember(src, naturalWidth / naturalHeight);
    redraw((count) => count + 1);
  };
  const fail = (src: string, picture: Picture) => () => {
    const set = (failure: Failure) => setFailed((before) => ({ ...before, [src]: failure }));
    if ("name" in picture) set("gone");
    else if (picture.path === undefined) set("unavailable");
    else void pathFailure(picture.path, grant).then(set);
  };
  const full = opened === null ? undefined : shown[opened];
  const origin = full ? pictureOrigin(full.picture) : undefined;
  return (
    <div className="tl-pictures" data-pictures={shown.length}>
      {Array.from({ length: Math.ceil(shown.length / per) }, (_, row) => {
        const tiles = shown.slice(row * per, row * per + per);
        const width = tiles.reduce((sum, tile) => sum + (failed[tile.src] ? 0 : tile.proportion), 0);
        /* Shares under one leave a row part empty, so they are counted in hundredths. */
        return (
          <div key={row} className="tl-picture-row" style={{ maxWidth: `min(100%, ${tallest} * ${Number(width.toFixed(4))} + ${(tiles.length - 1) * 4}px)`, ...(tiles.some((tile) => failed[tile.src]) ? { maxWidth: "100%", flexWrap: "wrap" } : {}) }}>
            {tiles.map(({ picture, src, alt, name, proportion }, column) => {
              const at = row * per + column;
              const failure = failed[src];
              if (failure === "outside" && quietOutsideRoots) return null;
              if (failure) {
                const file = "name" in picture ? "" : picture.path === undefined ? "" : artifactBasename(picture.path);
                return (
                  <span key={at} className="tl-picture-gone" data-image-unavailable={failure}>
                    <ImageOff className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    {file ? <span className="tl-cut">{file}</span> : null}
                    <span className="shrink-0">{t("name" in picture && failure === "gone" ? "inbox.fileGone" : FAILURE_KEY[failure])}</span>
                  </span>
                );
              }
              return (
                <button key={at} type="button" className="tl-tile" data-tile={at + 1} data-tool-row={undefined} style={{ flex: `${proportion * 100} 1 0` }}
                  aria-label={name ? t("conversation.picture.openNamed", { n: at + 1, name }) : t("conversation.picture.open", { n: at + 1 })} onClick={() => setOpened(at)}>
                  {/* Neither a data address nor a fenced local file can go through next/image. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} style={{ aspectRatio: String(proportion) }} onLoad={load(src)} onError={fail(src, picture)} />
                  {shown.length > 1 ? <span className="tl-tile-number" aria-hidden>{at + 1}</span> : null}
                </button>
              );
            })}
          </div>
        );
      })}
      {full ? (
        <GalleryOwnerProvider value={origin?.owner ?? null}>
          <Lightbox src={full.src} alt={full.alt} caption={full.caption} at={origin?.at} onClose={() => setOpened(null)}
            action={"name" in full.picture ? <DeleteFile name={full.picture.name} onDeleted={() => { setFailed((before) => ({ ...before, [full.src]: "deleted" })); setOpened(null); }} /> : undefined} />
        </GalleryOwnerProvider>
      ) : null}
    </div>
  );
}
