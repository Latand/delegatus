"use client";

import { useCallback, useMemo, useRef, useState } from "react";

import { openArtifactPreview } from "@/components/preview/previewBus";
import { sameFile, type PreviewFile } from "@/components/preview/previewQueue";
import type { LaneChangeFile } from "@/lib/pipelines/laneChanges";
import { facesOf, laneFileOf, pictureFileOf, refusedFileOf, type LaneFace } from "./LaneFileView";
import { inReadingOrder, type LanePicture } from "./laneStory";
import type { LaneStory } from "./useLaneChanges";

/** What the review steps through: each picture the work shows that is not one
    of its files, then its files. `file` is null for such a picture. */
export interface LanePage {
  key: string;
  /** The file's path; a picture outside the branch has only its name. */
  path: string;
  file: LaneChangeFile | null;
  picture: LanePicture | null;
}

/** The pages of a review and the one that is open, for both of its shells.
    The first page, the overview, is no page of this list: `at` is -1 on it. */
export function useLanePages({ pipelineId, head, listed, story }: { pipelineId: string; head: string | null; listed: readonly LaneChangeFile[]; story: LaneStory }) {
  const { pictures, taskId } = story;
  const files = useMemo(() => inReadingOrder(listed), [listed]);
  const pages = useMemo<LanePage[]>(() => [
    ...pictures.filter((picture) => picture.path === null && picture.src).map((picture) => ({ key: picture.key, path: picture.name, file: null, picture })),
    ...files.map((file) => ({ key: file.path, path: file.path, file, picture: null })),
  ], [files, pictures]);
  const [open, setOpen] = useState<string | null>(null);
  const byTile = useRef(false);
  const [faces, setFaces] = useState<Record<string, LaneFace>>({});
  const at = open === null ? -1 : pages.findIndex((page) => page.key === open);
  const page = pages[at] ?? null;

  const file = page?.file ?? null;
  const src = page?.picture?.src ?? null;
  const path = page?.path ?? "";
  /* Kept while the same file is open, so a later read of the lane's pictures does not load it again. */
  const address = useMemo<PreviewFile | null>(() => (src ? pictureFileOf(path, src) : file && head ? laneFileOf(taskId, pipelineId, head, file) : null), [src, path, file, head, taskId, pipelineId]);
  const offered: readonly LaneFace[] = file ? facesOf(file, address) : ["look"];
  const chosen = page ? faces[page.key] : undefined;
  const face = chosen && offered.includes(chosen) ? chosen : offered[0]!;
  const turn = useCallback((next: LaneFace) => setFaces((was) => (open === null ? was : { ...was, [open]: next })), [open]);

  const go = useCallback((key: string | null, tile = false) => {
    if (key !== null) byTile.current = tile;
    setOpen(key);
  }, []);
  /** Where the overview takes the person back to: the picture they pressed, or the file's row. */
  const openerOf = useCallback((root: HTMLElement | null, key: string): HTMLElement | null => {
    const named = CSS.escape(key);
    return (byTile.current ? root?.querySelector<HTMLElement>(`[data-lane-review-tile="${named}"]`) : null)
      ?? root?.querySelector<HTMLElement>(`[data-lane-review-files="list"] [data-lane-review-file="${named}"]`) ?? null;
  }, []);

  /** The file over the whole window. It steps through the pages of the review,
      each under its number here, and `onLeave` hears on which one it was closed. */
  const openWhole = address && page ? (onLeave: (key: string) => void) => {
    const siblings = pages.map((entry) => (entry.picture?.src ? pictureFileOf(entry.path, entry.picture.src)
      : (entry.file && head ? laneFileOf(taskId, pipelineId, head, entry.file) : null) ?? refusedFileOf(entry.path, entry.file?.op === "delete" ? "removed" : "unsupported")));
    openArtifactPreview(address.path, address.target, {
      source: address.source, grant: address.grant, layer: "overlay", siblings,
      onLeave: (file) => {
        const left = pages[siblings.findIndex((sibling) => sameFile(sibling, file))];
        if (left && left.key !== page.key) onLeave(left.key);
      },
    });
  } : null;
  return { pages, at, page, address, offered, face, turn, go, openerOf, openWhole };
}
