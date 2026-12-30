import type { CurationOutcome } from "../roleTypes";
import type { CuratorPass } from "./store";

/** What a pass's own tools recorded while it ran. Present from the claim on;
 * a pass claimed by an earlier release has none and keeps the older reading. */
export interface CurationEvidence {
  /** The first answered read. */
  readAt?: string;
  /** Scopes the first list gave this pass, and those of them over their bound. */
  assigned?: string[];
  over?: string[];
  /** A page of some scope's rules was answered. */
  rulesRead?: true;
  /** Scopes read through to the end of review, with the revision read. */
  reviewed?: Record<string, number>;
  /** Scopes one of whose edits was refused. */
  refused?: string[];
  /** Revision just before the most recent edit was admitted for each scope. */
  editing?: Record<string, number>;
  readFailures?: number;
  readFailure?: string;
}

/** Failures that end a pass before an agent exists. */
const NOT_STARTED = new Set(["no-account", "no-repository", "launch-refused", "launch-failed", "launch-preparation"]);
export const RULES_UNREAD = "rules-unread";
/** The turn ended by itself and left import candidates unaccounted. */
export const IMPORT_GAP = "import-accounting";

export interface PassVerdict {
  outcome: CurationOutcome;
  state: "succeeded" | "partial" | "failed";
  failure: string | null;
  partialReason?: "timed-out" | "interrupted" | "incomplete";
  /** Scopes this pass took and left without a disposition. */
  unfinished?: string[];
}

/** Judges a finished pass by what it did. `failure` is why its turn stopped
 * early, null when the turn ended by itself; `committed` are the scopes whose
 * current checkpoint this pass wrote; `openDecisions` counts the offered
 * operator decisions that became no rule. */
export function judgePass(pass: Pick<CuratorPass, "evidence" | "conversationId" | "transcriptPath"> & Partial<Pick<CuratorPass, "importBatch" | "budgetSweepCandidates">>, failure: string | null,
  counts: { calls: number; changed: number }, committed: ReadonlySet<string>, openDecisions = 0,
  importIncomplete = failure?.startsWith(`${IMPORT_GAP}:`) ?? false): PassVerdict {
  const evidence = pass.evidence ?? {};
  const read = !!evidence.readAt || counts.calls > 0 || committed.size > 0;
  if (!read) {
    if (failure && NOT_STARTED.has(failure) || !pass.conversationId && !pass.transcriptPath) {
      return { outcome: "not-started", state: "failed", failure: failure ?? "launch-failed" };
    }
    return { outcome: "unread", state: "failed", failure: failure ?? RULES_UNREAD };
  }
  // A scope over its bound needs an edit; every other scope is done once it
  // was read to the end and no edit of it was refused. A turn cut short may
  // have died between the read and its judgement, so only a commit counts.
  const cutShort = !!failure && !failure.startsWith(`${IMPORT_GAP}:`);
  const attempted = Object.keys(evidence.editing ?? {});
  const unfinished = [...new Set([...(evidence.assigned ?? []), ...attempted])].filter(scope => !committed.has(scope)
    && (cutShort || evidence.reviewed?.[scope] === undefined || !!evidence.over?.includes(scope)
      || evidence.editing?.[scope] !== undefined || !!evidence.refused?.includes(scope)));
  const left = unfinished.length ? { unfinished } : {};
  // The list names the scopes and holds no rule: a pass whose every read of
  // the rules failed is as unread as one without the list.
  if (evidence.readFailures && !evidence.rulesRead && !counts.calls && !committed.size && evidence.assigned?.length !== 0) {
    return { outcome: "unread", state: "failed", failure: failure ?? RULES_UNREAD, ...left };
  }
  // An assignment alone says nothing about outstanding work. The caller
  // checks occurrence dispositions. patchPass checks the archive candidates
  // under the settlement lease before awarding success.
  const finished = !!evidence.assigned && !unfinished.length && !importIncomplete && openDecisions === 0;
  if (!finished && failure === "timed-out") return { outcome: "partial", state: "partial", failure: null, partialReason: "timed-out", ...left };
  if (!finished && failure) return { outcome: "partial", state: "partial", failure, partialReason: cutShort ? "interrupted" : "incomplete", ...left };
  // Without the list there is no assignment to compare: some finished scope
  // has to show that the pass did its work.
  const nothingFinished = !evidence.assigned && !counts.calls && !committed.size && !Object.keys(evidence.reviewed ?? {}).length;
  if (unfinished.length || nothingFinished) return { outcome: "partial", state: "partial", failure: null, partialReason: "incomplete", ...left };
  return { outcome: counts.changed > 0 ? "changed" : "reviewed", state: "succeeded", failure: null };
}

const RETRY_AFTER_MS = [15 * 60_000, 30 * 60_000];
/** When a pass that read nothing, or left work, may run again ahead of the
 * ordinary interval. Null once the short retries are spent. */
export function curationRetryAt(pass: Pick<CuratorPass, "unsettled" | "endedAt" | "revertedAt"> | null): number | null {
  const after = pass?.unsettled && pass.endedAt && !pass.revertedAt ? RETRY_AFTER_MS[pass.unsettled - 1] : undefined;
  return after === undefined ? null : Date.parse(pass!.endedAt!) + after;
}

/** One thing that keeps failing: a scope, or a project's passes as a whole. */
export interface CurationTrouble {
  /** The project whose seat learns it, fixed while an episode is open: the
   * seat that hears of a trouble is the one that hears of its end. */
  project: string;
  /** The last two distinct passes that failed it. */
  passes: string[];
  cause: string;
  /** The pass that made it two in a row; one notice per episode. */
  episode?: string;
  told?: true;
  /** The pass that worked again after the seat had been told. */
  recovered?: string;
}
export type CurationTroubles = Record<string, CurationTrouble>;
const TROUBLES_KEPT = 64;
export const projectTrouble = (project: string) => `pass:${project}`;

/** Folds one settled pass into the open troubles. Two distinct failed passes
 * in a row open an episode; the seat hears of a recovery only if it had heard
 * of the trouble. */
export function foldTroubles(held: CurationTroubles | undefined, pass: string,
  failing: readonly { key: string; project: string; cause: string }[], working: readonly string[]): CurationTroubles | undefined {
  const next: CurationTroubles = { ...held };
  for (const key of working) {
    const trouble = next[key];
    if (!trouble) continue;
    if (trouble.told) next[key] = { ...trouble, passes: [], recovered: trouble.recovered ?? pass };
    else delete next[key];
  }
  for (const { key, project, cause } of failing) {
    const known = next[key];
    const trouble: CurationTrouble = { ...known ?? { passes: [] }, project: known?.episode ? known.project : project, cause };
    if (!trouble.passes.includes(pass)) trouble.passes = [...trouble.passes, pass].slice(-2);
    if (trouble.passes.length > 1) {
      // A recovery the seat never heard of is void once the trouble is back.
      delete trouble.recovered;
      trouble.episode ??= pass;
    }
    // Reinserted last: the cap below drops the longest untouched entry.
    delete next[key];
    next[key] = trouble;
  }
  const entries = Object.entries(next);
  return entries.length ? Object.fromEntries(entries.slice(-TROUBLES_KEPT)) : undefined;
}

/** The seat of these projects was shown an episode, or the recovery that
 * the pass `recovered` brought. Other seats' notices stay open. */
export function acknowledgeTrouble(held: CurationTroubles, projects: readonly string[], episode: string, recovered: string | null): CurationTroubles | undefined {
  const next: CurationTroubles = {};
  for (const [key, trouble] of Object.entries(held)) {
    if (trouble.episode !== episode || recovered !== (trouble.recovered ?? null) || !projects.includes(trouble.project)) next[key] = trouble;
    else if (!recovered) next[key] = { ...trouble, told: true };
    // A failure after the recovery starts its own count.
    else if (trouble.passes.length) next[key] = { project: trouble.project, passes: trouble.passes, cause: trouble.cause };
  }
  return Object.keys(next).length ? next : undefined;
}
