import fs from "node:fs";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { diskCleanerMode } from "./mode";
import { diskCleanerStateFile, type CleanerErrorFallback, type CleanerHold, type DiskCleanerClass } from "./diskJournal";

export type CleanerSpace = { volume: string; roles: string[]; freeBytes: number | null };
export type DiskCleanerPass = {
  id: string;
  project: string;
  episode: string | null;
  mode: "on" | "dry-run";
  startedAt: number;
  before: CleanerSpace[];
  /** Only the automatic host-wide pass can bind other projects' scratch. */
  scratchScope?: "installation";
  scratchCursor?: string;
  deferredAt?: number;
  /** The scratch walk paused at its cursor after pages that removed nothing. */
  yieldedAt?: number;
  /** Consecutive scratch pages of this walk that removed nothing. */
  scratchIdlePages?: number;
  evidenceSlices?: number;
  pressureLevels?: Record<string, "ok" | "warning" | "critical" | "unknown">;
  /** `owners` checks the process inventory before anything is walked. */
  phase?: "owners" | "releases" | "evidence" | "scratch";
  /** Walking time spent across deferred and resumed invocations. */
  activeMs?: number;
  kept?: CleanerHold[];
  /** Candidates the protected-path list held, by class, across the pass. Each
   * one and its reason is in that class's deletion plan ledger. */
  skippedProtected?: Partial<Record<"release" | "evidence" | "attempt-temp", number>>;
  errors?: number;
  errorFallback?: CleanerErrorFallback[];
  journalUnavailable?: true;
  incomplete?: boolean;
  retainedFingerprint?: string;
  finished?: {
    at: number;
    after: CleanerSpace[];
    removed: Record<DiskCleanerClass, number>;
    /** What the volumes gained from them, apart from the attributed bytes;
     * null when a removal had no reading. Older passes have no such field. */
    freed?: Record<DiskCleanerClass, number | null>;
    /** Removals the journal confirms; passes before this field recorded bytes only. */
    removedCount?: number;
    uncertain: number;
    kept: CleanerHold[];
    errors: number;
    missingErrorDetails?: number;
    journalIssues?: string[];
    journalReadFailed?: true;
    journalHasErrorDetails?: true;
    incomplete: boolean;
    retained?: { fingerprint: string; stamp: string; retryAt: number };
    /** The pass stopped early because running processes could not be read. */
    ownersUnreadable?: true;
    pressureLevels?: Record<string, "ok" | "warning" | "critical" | "unknown">;
  };
  card?: boolean;
};

export function readDiskCleanerPass(): DiskCleanerPass | null {
  try {
    const pass = JSON.parse(fs.readFileSync(diskCleanerStateFile(), "utf8")) as DiskCleanerPass;
    if (/^[a-f0-9-]{36}$/.test(pass.id) && typeof pass.project === "string" && (pass.mode === "on" || pass.mode === "dry-run") && Number.isFinite(pass.startedAt)
      && Array.isArray(pass.before) && (!pass.finished || Number.isFinite(pass.finished.at))) return pass;
    throw new Error("invalid disk cleaner state");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function diskCleanerAllowed(id: string, expected?: Pick<DiskCleanerPass, "project" | "mode" | "scratchScope">) {
  const currentMode = diskCleanerMode(process.env);
  if (!currentMode || !viewerReleaseOwnsTraffic()) return false;
  const pass = readDiskCleanerPass();
  return pass?.id === id && !pass.finished
    && pass.mode === currentMode
    && (!expected || pass.project === expected.project && pass.mode === expected.mode && pass.scratchScope === expected.scratchScope);
}
