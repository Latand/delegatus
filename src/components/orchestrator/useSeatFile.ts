"use client";

import { useEffect, useMemo, useReducer, useState } from "react";

import type { FileEntry } from "@/lib/types";
import { resolveSeatFile } from "./seatState";

export const SEAT_TRANSCRIPT_TIMEOUT_MS = 1_800;

export function useSeatFile(input: {
  project: string;
  files: readonly FileEntry[];
  conversationId: string | null;
  /** The seat's generation: an answer belongs to the one it was asked for. */
  seatEpoch: number | null;
  seatPath: string | null;
  currentPath: string | null;
  incumbentModel: string | null;
  /** Whether a read may start. An answer already on hand outlives it. */
  enabled: boolean;
}): { file: FileEntry | null; transcriptMissing: boolean; transcriptPending: boolean; retryTranscript: () => void } {
  const { project, files, conversationId, seatEpoch, seatPath, currentPath, enabled } = input;
  const boardFile = useMemo(() => resolveSeatFile({ files, conversationId, seatPath, currentPath }),
    [files, conversationId, seatPath, currentPath]);
  const [attempt, retryTranscript] = useReducer((value: number) => value + 1, 0);
  // A row at another path than the one the incumbent has moved to may be an
  // earlier generation, so it only stands in while the targeted read asks.
  const standIn = boardFile !== null && currentPath !== null && currentPath !== seatPath && boardFile.path !== currentPath;
  const bound = boardFile !== null && !standIn;
  // A rebind or a change of the seat's generation asks for a new answer.
  const key = conversationId
    ? JSON.stringify([project, conversationId, seatEpoch, seatPath, currentPath ?? seatPath, attempt])
    : null;
  const [lookup, setLookup] = useState<{ key: string; file: FileEntry | null } | null>(null);
  // The board's own row supersedes whatever was answered before it arrived.
  if (bound && lookup) setLookup(null);
  const answer = lookup && lookup.key === key ? lookup : null;
  const found = answer?.file ?? null;
  const hasFound = found !== null;

  useEffect(() => {
    // A miss is asked again whenever reading resumes, and stays on show meanwhile.
    if (!key || !enabled || bound || hasFound) return;
    const controller = new AbortController();
    const finish = (file: FileEntry | null) => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      setLookup({ key, file });
    };
    const timer = setTimeout(() => {
      finish(null);
      controller.abort();
    }, SEAT_TRANSCRIPT_TIMEOUT_MS);
    void (async () => {
      try {
        const query = new URLSearchParams({ project });
        const response = await fetch(`/api/orchestrator/seat/transcript?${query}`, { signal: controller.signal });
        const result = response.ok ? await response.json() as { conversationId: string; file: FileEntry | null } | null : null;
        finish(result?.conversationId === conversationId && result?.file?.conversationId === conversationId ? result.file : null);
      } catch {
        finish(null);
      }
    })();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, enabled, bound, hasFound, project, conversationId]);

  const selected = !bound && found && found.path !== boardFile?.path ? found : boardFile ?? found;
  // The generation accepted by the registry may already have changed while
  // the board still carries the model from the previous host.
  const file = useMemo(() => selected && selected.engine === "codex" && input.incumbentModel
    && selected.model !== input.incumbentModel ? { ...selected, model: input.incumbentModel } : selected,
  [selected, input.incumbentModel]);
  return {
    file,
    transcriptMissing: !boardFile && answer !== null && !found,
    transcriptPending: !boardFile && enabled && key !== null && answer === null,
    retryTranscript,
  };
}
