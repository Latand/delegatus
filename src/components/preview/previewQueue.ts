"use client";

import { parseFileSpelling, resolveLink, type FileLinkTarget } from "@/lib/artifact/linkTarget";

import type { ArtifactFailure, FileGrant } from "./artifactResource";
import type { ArtifactPreviewRequest, ArtifactPreviewSource, PreviewSibling } from "./previewBus";

/*
 * Which files the open preview steps through. A caller that knows the list
 * passes it (`siblings`). A link in a conversation carries no list, so its
 * message is read from the page: every file link of the feed row it stands in,
 * in reading order. A link followed inside the open document joins the list
 * right after that document, so one step back returns to it.
 */

export interface PreviewFile {
  path: string;
  /** The file the link names: resolved where the link was rendered, or read from `path`. */
  target: FileLinkTarget;
  /** Where the bytes are read from when it is not a local path. */
  source?: ArtifactPreviewSource;
  /** The task the link's feed or document read its files for. */
  grant?: FileGrant;
  /** Why it cannot be opened, known before it is asked for. */
  refused?: ArtifactFailure;
}

/** The file a request names, read by the one link resolver: whatever shape
    the link had, the preview gets a clean path plus its line and anchor. */
export function previewTarget(spelled: string): FileLinkTarget {
  const resolved = resolveLink(spelled, { viewerHosts: typeof window === "undefined" ? [] : [window.location.host] });
  return resolved?.kind === "file" ? resolved : parseFileSpelling(spelled);
}

function fileOf(request: PreviewSibling): PreviewFile {
  return {
    path: request.path,
    target: request.target ?? previewTarget(request.path),
    ...(request.source ? { source: request.source } : {}),
    ...(request.grant ? { grant: request.grant } : {}),
    ...(request.refused ? { refused: request.refused } : {}),
  };
}

export const sameFile = (a: PreviewFile, b: PreviewFile) =>
  (a.source?.contentUrl ?? a.target.path) === (b.source?.contentUrl ?? b.target.path);

/** Each file by its name, with as many of its folders as tell it from the
    others that share the name: twelve `index.ts` stay twelve files. */
export function shortNames(paths: readonly string[]): string[] {
  const parts = paths.map((path) => path.split("/").filter(Boolean));
  const taken = parts.map(() => 1);
  for (;;) {
    const names = parts.map((part, at) => part.slice(-taken[at]!).join("/"));
    const sharing = new Map<string, Set<string>>();
    names.forEach((name, at) => sharing.set(name, (sharing.get(name) ?? new Set()).add(paths[at]!)));
    let longer = false;
    names.forEach((name, at) => {
      if (sharing.get(name)!.size < 2 || taken[at]! >= parts[at]!.length) return;
      taken[at] = taken[at]! + 1;
      longer = true;
    });
    if (!longer) return names;
  }
}

const FILE_LINK = "a[data-file-link]";

/** The file a rendered link opens, read from its address and its spelling. */
function linkedFile(link: HTMLAnchorElement): PreviewFile | null {
  const query = new URL(link.href, window.location.href).searchParams;
  const path = query.get("path");
  if (!path) return null;
  const spelled = previewTarget(link.title || path);
  const taskId = query.get("taskId");
  return {
    path,
    target: { kind: "file", path, line: spelled.line, column: spelled.column, anchor: spelled.anchor },
    ...(taskId ? { grant: { taskId, from: query.get("from") } } : {}),
  };
}

export interface PreviewQueue {
  files: readonly PreviewFile[];
  index: number;
}

/** `link` is the file link the person pressed, when they pressed one; `open`
    is what the sheet shows now. */
export function queueFor(request: ArtifactPreviewRequest, link: HTMLElement | null, open: PreviewQueue | null): PreviewQueue {
  const file = fileOf(request);
  const among = (files: readonly PreviewFile[]): PreviewQueue | null => {
    const index = files.findIndex((entry) => sameFile(entry, file));
    return index < 0 ? null : { files: files.map((entry, at) => (at === index ? file : entry)), index };
  };
  if (open && link?.closest("[data-artifact-preview]")) {
    return among(open.files) ?? {
      files: [...open.files.slice(0, open.index + 1), file, ...open.files.slice(open.index + 1)],
      index: open.index + 1,
    };
  }
  const listed = request.siblings?.map(fileOf)
    ?? [...(link?.closest("[data-feed-key]")?.querySelectorAll<HTMLAnchorElement>(FILE_LINK) ?? [])]
      .flatMap((entry) => linkedFile(entry) ?? []);
  const once = listed.filter((entry, at) => listed.findIndex((other) => sameFile(other, entry)) === at);
  return among(once) ?? { files: [file], index: 0 };
}

/** The link under the last press, read before the link's own handler asks for
    the preview; a press elsewhere forgets it. */
export function trackPressedLink(): { take: () => HTMLElement | null; stop: () => void } {
  let link: HTMLElement | null = null;
  const onClick = (event: MouseEvent) => {
    link = event.target instanceof Element ? event.target.closest<HTMLElement>(FILE_LINK) : null;
  };
  document.addEventListener("click", onClick, true);
  return {
    take: () => {
      const pressed = link;
      link = null;
      return pressed;
    },
    stop: () => document.removeEventListener("click", onClick, true),
  };
}
