"use client";

import { useMemo, useState } from "react";
import type { LogTailState } from "@/hooks/useLogTail";
import { useRuntimeSessionForConversation } from "@/hooks/useRuntime";
import { conversationIdentity, isLaunchPlaceholder } from "@/lib/accounts/identity";
import type { FileEntry } from "@/lib/types";
import { logFeedDependencies } from "../logFeedDependencies";
import type { ViewportAnchor } from "./readerAnchor";
import { BoundedLru } from "./scrollMemory";

/** Live-tail window while the magnet holds the bottom. Touch devices run on
    a far smaller tab memory budget (iOS kills the renderer past it), so the
    window shrinks there; «show earlier» still walks the full history. */
const TAIL_CAP = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches ? 500 : 2500;
/** Focused (non-compact) panes read with more context but must not grow the
    window forever while the magnet holds — a live agent left open overnight
    used to accumulate an unbounded line array. A released reader still keeps
    everything, so trimming never shifts what is being read. */
const FOCUS_CAP = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches ? 1000 : 6000;

/* Scroll state per stable conversation, surviving pane remounts and native
   generation changes during account migration. */
export interface ScrollMemory {
  magnet: boolean;
  fromBottom: number;
  anchor: ViewportAnchor | null;
}

const SCROLL_MEMORY_CAP = 300;
export const scrollMemory = new BoundedLru<ScrollMemory>(SCROLL_MEMORY_CAP);

export function rememberScroll(key: string, memory: ScrollMemory): void {
  scrollMemory.set(key, memory);
}

/** The open pane owns one subscription while its renderer downloads and
    afterwards. Switching the file or pausing uses the same tail throughout. */
export function useLogReader({ file, paused, compact, follow, tail: suppliedTail }: {
  file: FileEntry | null; paused: boolean; compact?: boolean; follow: boolean; tail?: LogTailState;
}) {
  /* A cloud window owns its lines only while open. It has no local scroll history. */
  const scrollKey = !suppliedTail && file ? conversationIdentity(file) : null;
  /* Live streaming text: `delta` events from the structured host render the
     in-flight assistant reply immediately, ahead of the transcript flush. The
     host is resolved by conversation identity FIRST (round-1 P1#3): during
     launch the file path is still `spawn:<launchId>` with no artifact, so an
     artifact-only lookup would miss the live host and drop the first deltas; the
     transcript path stays a fallback for subagents that carry no bus id. */
  const runtimeSession = useRuntimeSessionForConversation(
    suppliedTail ? null : file?.conversationId ?? null,
    suppliedTail ? null : file?.path ?? null,
  )?.session ?? null;
  /* The scroll magnet lives per feed instance, so each column remembers its
     own state across polls: glued to the live tail, or released by the user.
     A remount inherits the transcript's remembered state. */
  const [magnet, setMagnetState] = useState(() => (scrollKey ? (scrollMemory.get(scrollKey)?.magnet ?? follow) : follow));
  /* The transcript the tail reads (issue #1100): while the board still
     projects the launch placeholder `spawn:<launchId>` — a path nothing can
     read — the matching runtime session already names the canonical artifact
     its host writes, so the SAME tail reads that path from the first turn on.
     The canonical rows attach as soon as the file has lines, and the live
     overlay (prose + tool rows from the host stream) yields to them row by row
     through the identity claims, exactly as after the flip. One subscription
     either way: when the board flips the card to the artifact the path is
     unchanged, so nothing re-subscribes, re-parses or resets the reader's
     position. A placeholder whose host has not named an artifact yet still
     reads nothing; the late flip itself stays the board's concern (#1108).
     Local scroll memory (`scrollKey`) keeps
     keying on the card; only the transcript-stream state below keys on
     `tailPath`. */
  const launchArtifactPath = file && isLaunchPlaceholder(file) ? runtimeSession?.artifactPath ?? null : null;
  const tailFile = useMemo<FileEntry | null>(
    () => (file && launchArtifactPath ? { ...file, path: launchArtifactPath } : file),
    [file, launchArtifactPath],
  );
  const tailPath = tailFile?.path ?? null;
  /* Released reader must never lose lines above the viewport: the tail cap
     applies only while the magnet holds the bottom in view anyway. */
  const fileTail = logFeedDependencies().useLogTail(
    suppliedTail ? null : tailFile,
    paused,
    magnet ? (compact ? TAIL_CAP : FOCUS_CAP) : 0,
  );
  return { runtimeSession, scrollKey, magnet, setMagnetState, tailPath, tail: suppliedTail ?? fileTail };
}
