import fs from "node:fs/promises";
import path from "node:path";
import { projectForCwd } from "@/lib/scanner/describe";
import { lexicalAllowedRoots, resolveLocal, selectPicture } from "@/lib/artifact/localFile";
import { albumSelector, pictureAddress, validPictureQuery } from "@/lib/reportMedia/address";
import { publicationSides } from "@/lib/prototypeReview/side";
import { reportCapture } from "@/lib/reportMedia/reading";
import { reportMediaRoot, reportRecord, reportSideKey } from "@/lib/reportMedia/lookup";
import { copyMedia, writeMediaCopy } from "@/lib/prototypeReview/copy";
import { findPrototypeRound, prototypeRoot, roundMedia, storedMediaPath } from "@/lib/prototypeReview/store";
import { PROTOTYPE_LIMITS } from "@/lib/prototypeReview/input";
import type { PrototypeMedia } from "@/lib/prototypeReview/types";
import { readTaskAlbum, readTaskAlbumImage, ALBUM_PAGE_MAX } from "@/lib/taskAlbum/album";
import type { TaskAlbumDeps } from "@/lib/taskAlbum/album";
import { productionAlbumDeps } from "@/lib/taskAlbum/world";
import type { AlbumPass } from "./albumPass";
import type { DoneFrameCopy } from "./media";

/** Both preparation and copy use exactly the same selector. Undefined leaves
 * other source families alone. Null is a final refusal, before any lookup. */
function albumTarget(src: string) {
  if (!src.startsWith("/api/tasks/")) return;
  const match = /^\/api\/tasks\/([^/?#\\]+)\/album\/image\?([^#]+)$/.exec(src);
  if (!match || /[\r\n\t]/.test(src)) return null;
  const id = albumSelector(new URLSearchParams("?" + match[2]!));
  if (!id) return null;
  try {
    const task = decodeURIComponent(match[1]!);
    return task === "." || task === ".." ? null : { task, id };
  } catch { return null; }
}

/** Decode only existing same-origin media forms. No HTTP fetch or redirect can
 * become a local file read. A source refusal has no drawable bytes. */
export function doneFrameSource(deps: () => TaskAlbumDeps = productionAlbumDeps): DoneFrameCopy {
 return async (src, staging, expectedCapture) => {
  try {
    const album = albumTarget(src);
    if (album === null) return null;
    if (album) {
      const access = deps();
      const task = access.world.task(album.task);
      if (!task) return null;
      const image = await readTaskAlbumImage(album.task, album.id, access);
      if (!image || image.data.length > PROTOTYPE_LIMITS.imageBytes || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.media)) return null;
      const copy = await writeMediaCopy(image.data, image.media as PrototypeMedia["mime"], staging);
      return { ...copy, access: { project: task.project ?? null } };
    }
    const url = new URL(src, "http://localhost");
    if (!src.startsWith("/") || src.startsWith("//") || url.origin !== "http://localhost") return null;
    if (!validPictureQuery(url.searchParams) || url.searchParams.getAll("id").length > 1) return null;
    if (url.pathname === "/api/artifact" || url.pathname === "/api/image") {
      if (url.searchParams.has("done") || url.searchParams.has("id")) return null;
      if (url.searchParams.has("prototype")) {
        if (url.pathname !== "/api/image") return null;
        const round = findPrototypeRound(url.searchParams.get("taskId") || null, url.searchParams.get("prototype") ?? "");
        if (!round || round.mediaRemovedAt) return null;
        const sides = publicationSides(round);
        const matching = roundMedia(round).filter(m => m.id === url.searchParams.get("media") && m.mime.startsWith("image/"));
        const selected = expectedCapture && matching.find(m => sides.get(m)?.captureId === expectedCapture);
        const media = selected || matching[0];
        if (!media) return null;
        const source = storedMediaPath(await fs.realpath(prototypeRoot()), round!.id, media);
        // The manifest proves this exact file. The shared copier pins its
        // descriptor, bounds the read, and refuses a swapped parent directory.
        const copied = await copyMedia(source, staging, async () => source);
        if (copied.id !== media.id || copied.bytes !== media.bytes) return null;
        const access = { project: round.project };
        if (!selected) return { ...copied, access };
        const verified = sides.get(selected);
        return verified?.source?.kind === "checkout"
          ? { ...copied, access, source: verified.source, witness: selected.witness, expectedKey: verified.expectedKey } : { ...copied, access };
      }
      /* A picture a task's own text names is never a Done frame. An album
         address's taskId is the member grant and selects nothing. */
      if (url.searchParams.has("pictureTask")) return null;
      const source = url.searchParams.get("path");
      if (!source || url.searchParams.getAll("path").length !== 1) return null;
      const requested = resolveLocal(source);
      const selection = selectPicture(requested, url.searchParams, lexicalAllowedRoots());
      if (!selection) return null;
      const digest = pictureAddress(source);
      if (!selection.row) {
        if (!digest || selection.place !== requested) return null;
        const copy = await copyMedia(source, staging);
        return copy.id === digest ? { ...copy, access: { project: projectForCwd(path.dirname(requested)) ?? null } } : null;
      }
      const { row } = selection;
      const access = deps();
      const key = reportSideKey(row);
      const allowed = () => {
        const current = reportRecord(requested, selection.mention);
        return current?.hiddenPathPolicy === 2 && reportSideKey(current) === key && access.canReadFile?.(current.project) !== false;
      };
      if (!allowed() || (!selection.mention && !digest)) return null;
      const copied = await copyMedia(selection.place, staging, async () =>
        path.join(await fs.realpath(reportMediaRoot()), row.file));
      if (!allowed() || row.file.slice(0, 64) !== copied.id || (digest && digest !== copied.id) || row.bytes !== copied.bytes) return null;
      const verified = await reportCapture(row, requested, selection.mention);
      if (!allowed()) return null;
      return { ...copied, access: { project: row.project, report: { path: requested, mention: selection.mention, key } },
        source: verified.source, ...(verified.source?.kind === "checkout"
        ? { witness: row.witness, expectedKey: verified.expectedKey } : {}) };
    }
  } catch { /* A missing or refused source has no drawable bytes. */ }
  return null;
 };
}
export const copyDoneFrameSource = doneFrameSource();

/** A legacy album URL carries a memory-index id. Advance its existing bounded
 * index before trying it; an incomplete pass is retried by a later sweep. */
export async function prepareDoneFrameSource(src: string, deps?: TaskAlbumDeps, pass?: AlbumPass): Promise<"ready" | "invalid" | "indexing"> {
  const album = albumTarget(src);
  if (album === null) return "invalid";
  if (!album) return "ready";
  if (pass?.prepared.has(album.task)) return "ready";
  if (pass && !pass.take()) return "indexing";
  const page = await readTaskAlbum(album.task, { limit: ALBUM_PAGE_MAX, resume: true }, deps ?? productionAlbumDeps());
  if (page.indexing) return "indexing";
  pass?.prepared.add(album.task);
  return "ready";
}
