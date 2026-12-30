export type MemoryTurnReason = "projectOff" | "memorySource" | "noKey" | "notOwner" | "capped" | "unprovenOrigin" | "invalidTurn"
  | "cancelled" | "late" | "timeout" | "candidateTimeout" | "ledgerPending" | "failed"
  | "noCandidates" | "noMatches" | "prepared" | "unconfirmed" | "delivered";
/** Browser-safe, numeric status. Counts cover the whole installation. */
export interface MemorySettingView {
  provider?: "openrouter" | "openai";
  enabled: boolean;
  reasons: Array<"projectOff" | "memorySource" | "noKey" | "capped" | "notOwner">;
  lastTurn?: MemoryTurnReason | null;
  keySource: "env" | "file" | null;
  staging?: boolean;
  capUsd: number;
  spentUsd: number;
  month: string;
  counts: { decisions: number; delivered: number; skipped: number; failed: number; noCandidates: number; noMatches: number; prepared: number };
}

/** While the installation's own memory is what agents remember through, nothing is picked for a message. */
export function memorySourcePausesPicking({ choice, phase }: { choice: "delegatus" | "engines" | null; phase: "importing" | "draining" | "active" | null }): boolean {
  return choice === "delegatus" && (phase === "draining" || phase === "active");
}

export type MemoryImportReason = "integrity" | "backup_refused" | "source_changed" | "interrupted" | "failed";
/** `GET /api/memory/source` (memory-source-switch.md §3.1, §4.9): the
    installation's choice and counts only, never a path or a note's text. */
export interface MemorySourceView {
  choice: "delegatus" | "engines" | null;
  phase: "importing" | "draining" | "active" | null;
  /** The installation has a place for the import to run: at least one active
      orchestrator seat. False only when the seat store was read and holds none;
      an unreadable store reads as true so nothing is held back on a guess. */
  orchestrator?: boolean;
  import?: {
    counts: { files: number; parts: number; pendingFiles: number; pendingParts: number; pendingLoadedParts: number; adopted: number; dropped: number } | null;
    remainingGenerations: number;
    hold: MemoryImportReason | null;
    /** The admission hold in front of the import's pending passes (§4.5): a word, never a message. */
    admission?: "memoryOff" | "wakesOff" | "curatorOff" | "update" | "deployment";
    /** An undone import pass (§4.7): `partlyUndone` carries the count of rules kept by later edits. */
    undo?: { state: "undone" | "partlyUndone"; kept: number };
  };
  sync?: { intervalHours: number; lastAt: string | null; nextAt: string | null; added: number; capped: boolean; failure: MemoryImportReason | null };
  /** The newest import that failed since the current choice, which put the switch back. */
  lastFailure?: { reason: MemoryImportReason; at: string };
}
