export type MemoryTurnReason = "projectOff" | "memorySource" | "noKey" | "notOwner" | "capped" | "unprovenOrigin" | "invalidTurn"
  | "cancelled" | "timeout" | "candidateTimeout" | "ledgerPending" | "failed"
  | "noCandidates" | "noMatches" | "prepared" | "unconfirmed" | "delivered";
/** Browser-safe, numeric status. Counts cover the whole installation. */
export interface MemorySettingView {
  provider?: "openrouter" | "openai";
  enabled: boolean;
  reasons: Array<"projectOff" | "noKey" | "capped" | "notOwner">;
  lastTurn?: MemoryTurnReason | null;
  keySource: "env" | "file" | null;
  staging?: boolean;
  capUsd: number;
  spentUsd: number;
  month: string;
  counts: { decisions: number; delivered: number; skipped: number; failed: number; noCandidates: number; noMatches: number; prepared: number };
}

export type MemoryImportReason = "integrity" | "backup_refused" | "source_changed" | "interrupted" | "failed";
/** Effective choice and counts for the requested project. */
export interface MemorySourceView {
  project?: string;
  trial?: { id: string; startedAt: string; previousChoice: "engines" | null; drainedAt?: string; undo?: { at: string; by: "operator" } };
  choice: "delegatus" | "engines" | null;
  phase: "importing" | "draining" | "active" | null;
  /** The project has an active orchestrator to host the import. */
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
