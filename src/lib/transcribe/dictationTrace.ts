/** Why the client retired a live connection. "unknown" is read for snapshots
 * written before this was recorded. */
export const DICTATION_RETIRE_REASONS = [
  "unknown",
  /** The socket closed without the client asking. */
  "network-close",
  /** The socket reported an error event, or could not be created. */
  "socket-error",
  /** The socket did not open within its deadline. */
  "connect-deadline",
  /** Sending the start request or audio threw. */
  "send-failed",
  /** The provider sent an error frame (its numeric code is kept beside). */
  "provider-error",
  /** The provider ended the stream while the recording continued (its session cap). */
  "provider-finished",
  /** A final's timestamp identity could not be trusted, so its audio is recognized again. */
  "identity",
  /** A frame, its token array or the retained text passed a client size limit. */
  "frame-limit",
  /** The send buffer stayed full without taking a chunk for the stall limit. */
  "socket-full",
  /** Soniox left the finalize probe unanswered, or OpenAI withheld its oldest turn. */
  "stall",
] as const;
export type DictationRetireReason = typeof DICTATION_RETIRE_REASONS[number];
/** Retirements kept per session, in order; later ones are counted in `reconnects` only. */
export const DICTATION_RETIRE_LIMIT = 16;

export const DICTATION_IDENTITY_BRANCHES = ["token-range", "endpoint-marker", "unstable-commit"] as const;
export type DictationIdentityBranch = typeof DICTATION_IDENTITY_BRANCHES[number];

/** Numeric counters and closed vocabularies only. No audio, text, key or raw error. */
export interface DictationTrace {
  id: string;
  revision: number;
  startedAt: number;
  stoppedAt: number | null;
  endedAt: number | null;
  path: "pending" | "live" | "batch" | "live-batch";
  provider: "pending" | "soniox" | "elevenlabs" | "openai" | "batch";
  tokenMs: number | null;
  connectMs: number | null;
  sampleRate: number;
  capturedSamples: number;
  sentSamples: number;
  bufferedSamples: number;
  peakBufferedSamples: number;
  finalSegments: number;
  commits: number;
  replayedFinals: number;
  /** Reconnect attempts scheduled after a dropped or stalled connection or a failed segment upload. */
  reconnects: number;
  /** Why each live connection was retired, in order, up to DICTATION_RETIRE_LIMIT. */
  retireReasons: DictationRetireReason[];
  identityRecoveries: { branch: DictationIdentityBranch; baseSample: number }[];
  /** The last numeric `error_code` a provider error frame carried; null when none did. */
  providerErrorCode: number | null;
  closeCode: number | null;
  closeReason: "none" | "normal" | "abnormal" | "error";
  tokenOutcome: "pending" | "ok" | "deadline" | "unavailable";
  connectOutcome: "unused" | "pending" | "ok" | "deadline" | "error";
  drainOutcome: "unused" | "pending" | "ok" | "deadline" | "error";
  batchOutcome: "unused" | "pending" | "ok" | "deadline" | "error";
  outcome: "recording" | "complete" | "incomplete" | "discarded" | "buffer-limit" | "reconnect-limit" | "no-microphone";
}
export function newDictationTrace(): DictationTrace {
  return { id: crypto.randomUUID(), revision: 0, startedAt: Date.now(), stoppedAt: null, endedAt: null,
    path: "pending", provider: "pending", tokenMs: null, connectMs: null, sampleRate: 0,
    capturedSamples: 0, sentSamples: 0, bufferedSamples: 0, peakBufferedSamples: 0,
    finalSegments: 0, commits: 0, replayedFinals: 0, reconnects: 0, retireReasons: [], identityRecoveries: [], providerErrorCode: null, closeCode: null, closeReason: "none",
    tokenOutcome: "pending", connectOutcome: "unused", drainOutcome: "unused", batchOutcome: "unused", outcome: "recording" };
}
const STORAGE_KEY = "delegatus.dictation.diagnostics";
/** Keep eight numeric snapshots for retry on the next diagnostic transition. */
export function publishDictationTrace(trace: DictationTrace): void {
  trace.revision++;
  let records: DictationTrace[] = [];
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(stored)) records = stored.filter(row => row && typeof row === "object"
      && typeof row.id === "string" && Number.isSafeInteger(row.revision)).slice(-7);
  } catch { /* Storage can be disabled. */ }
  records = [...records.filter(r => r.id !== trace.id), { ...trace }].slice(-8);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(records)); } catch { /* Quota or disabled storage. */ }
  // The server validates every field; even a modified local snapshot cannot log text.
  for (const record of records) {
    void fetch("/api/transcribe/diagnostics", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(record), keepalive: true, signal: AbortSignal.timeout(5_000) }).then(response => {
        if (!response.ok) return;
        try {
          const pending: DictationTrace[] = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
          localStorage.setItem(STORAGE_KEY, JSON.stringify(pending.filter(row => row.id !== record.id || row.revision > record.revision).slice(-8)));
        } catch { /* Storage is optional; server retention is authoritative. */ }
      }).catch(() => undefined);
  }
}
