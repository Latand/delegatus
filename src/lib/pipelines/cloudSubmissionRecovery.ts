import { statePath } from "@/lib/configDir";
import { CLAUDE_SUBMISSION_FORMAT, type CloudStageAttempt } from "./cloudStage";

/** What a Claude submission job knew and could not save
 * (docs/design/claude-code-cloud.md, "Interrupted submission recovery"). */
export type UnsavedSubmission = {
  nonce: string | undefined;
  /** The recovery admission the job saved; absent for the first dispatch. */
  deadlineAt: string | undefined;
  /** What the job tried to write; null when it ended before deciding. */
  outcome: CloudStageAttempt | null;
  ended: string;
  /** What the first dispatch ended with; it is recorded whatever admission the record holds now. */
  firstError?: string;
};

/**
 * Put an unsaved ending on the record that admitted the job, in place. It moves
 * no lane and sends nothing. False leaves the record alone: another submission,
 * custody already given up, or, past the first diagnostic, another admission or
 * an outcome saved since.
 */
export function applyUnsavedSubmission(cloud: CloudStageAttempt, unsaved: UnsavedSubmission): boolean {
  if (cloud.submissionAbandoned || cloud.claudeSubmission?.nonce !== unsaved.nonce) return false;
  if (cloud.taskId) {
    /* A later receipt settled the record: only the first diagnostic is still owed. */
    const recovery = cloud.submissionRecovery;
    if (!unsaved.firstError || !recovery || recovery.firstError) return false;
    recovery.firstError = unsaved.firstError;
    return true;
  }
  const noted = !!unsaved.firstError && noteFirstError(cloud, unsaved.firstError);
  return applyEnding(cloud, unsaved) || noted;
}

/** Keep the first dispatch's error on the record. It decides nothing. */
export function noteFirstError(cloud: CloudStageAttempt, firstError: string): boolean {
  const recovery = cloud.submissionRecovery, error = joinCloudDiagnostics(firstError, cloud.error ?? firstError);
  const changed = error !== cloud.error || !!recovery && !recovery.firstError;
  cloud.error = error;
  if (recovery) recovery.firstError ??= firstError;
  return changed;
}

function applyEnding(cloud: CloudStageAttempt, unsaved: UnsavedSubmission): boolean {
  const { outcome, ended } = unsaved, recovery = cloud.submissionRecovery;
  if (outcome?.taskId) {
    /* A receipt is identified by its submission, not by the lookup that runs
       beside it: a peer's admission cannot turn it away. A record bound to
       another session, or handed to a fallback, is left alone. */
    const bound = cloud.claudeSubmission?.sessionId, found = outcome.claudeSubmission?.sessionId;
    if (bound && found && bound !== found || cloud.fallback) return false;
    /* A receipt is kept even on a record that failed meanwhile, without reviving it. */
    cloud.taskId = outcome.taskId;
    cloud.taskUrl = outcome.taskUrl;
    if (outcome.thread) cloud.thread = structuredClone(outcome.thread);
    cloud.model = outcome.model;
    cloud.submissionUnresolved = false;
    if (outcome.claudeSubmission) cloud.claudeSubmission = structuredClone(outcome.claudeSubmission);
    if (recovery) Object.assign(recovery, { state: "found", ended });
    if (cloud.phase === "submitting") {
      cloud.phase = "polling";
      cloud.nextPollAt = outcome.nextPollAt;
      cloud.deadlineAt = outcome.deadlineAt;
      if (outcome.limitMinutes !== undefined) cloud.limitMinutes = outcome.limitMinutes;
      delete cloud.error;
    }
    return true;
  }
  if (recovery?.deadlineAt !== unsaved.deadlineAt) return false;
  if (cloud.phase !== "submitting" || recovery && recovery.state !== "running") return false;
  if (outcome) {
    cloud.phase = outcome.phase;
    if (outcome.error) cloud.error = joinCloudDiagnostics(cloud.error, outcome.error);
    cloud.submissionUnresolved = outcome.submissionUnresolved;
    cloud.fallbackEligible = outcome.fallbackEligible;
    cloud.failures = outcome.failures;
    cloud.nextPollAt = outcome.nextPollAt;
    /* The session id alone: an input the journal never saved was never sent. */
    const sessionId = outcome.claudeSubmission?.sessionId;
    if (sessionId && cloud.claudeSubmission && !cloud.claudeSubmission.sessionId) cloud.claudeSubmission.sessionId = sessionId;
  }
  if (!recovery) return !!outcome;
  {
    const decided = outcome?.submissionRecovery?.state;
    Object.assign(recovery, { state: decided && decided !== "running" ? decided : "unknown", ended });
  }
  return true;
}

/** What a submission's authority rests on. A first dispatch may add its error
 * to a record a recovery already runs on; that changes no intent. */
export function cloudIntent(cloud: CloudStageAttempt | undefined): string | undefined {
  if (!cloud) return JSON.stringify(cloud);
  const rest: Partial<CloudStageAttempt> = { ...cloud };
  if (cloud.phase === "submitting") delete rest.error;
  if (rest.submissionRecovery) {
    rest.submissionRecovery = { ...rest.submissionRecovery };
    delete rest.submissionRecovery.firstError;
  }
  return JSON.stringify(rest);
}

/** Whether the journal proves that no stage input left the controller. The
 * journal is saved before every send, and the run request carries only the
 * nonce, so a session without the input is the most that can exist. A later
 * journal format proves nothing here. */
export function stageInputUnsent(cloud: CloudStageAttempt): boolean {
  const journal = cloud.claudeSubmission;
  return !!journal && !cloud.taskId && (journal.format === undefined || journal.format === CLAUDE_SUBMISSION_FORMAT)
    && !journal.sessionId && !journal.sending && !journal.lastToken && !journal.complete && journal.sent.length === 0;
}

/** The earlier diagnostic stays first, so truncation never drops it. */
export function joinCloudDiagnostics(first: string | undefined, next: string): string {
  if (!first || next.includes(first)) return next.slice(0, 2000);
  return first.includes(next) ? first : `${first}; ${next}`.slice(0, 2000);
}

/* Endings the store refused, held until a later pass of this process saves them
   or finds them obsolete. None is ever evicted: a job takes a slot before it
   can produce one, and waits when all are taken. A restart loses them, and the
   durable admission then reads as interrupted. Shared by module instances,
   like the job registry. */
export const UNSAVED_MAX = 64;
const host = globalThis as typeof globalThis & {
  __llvUnsavedCloudSubmissions?: Map<string, UnsavedSubmission>;
  __llvCloudSubmissionSlots?: Set<string>;
};
const unsavedEndings = host.__llvUnsavedCloudSubmissions ??= new Map<string, UnsavedSubmission>();
const slots = host.__llvCloudSubmissionSlots ??= new Set<string>();
const key = (pipelineId: string, stageId: string, n: number) => JSON.stringify([statePath("pipelines"), pipelineId, stageId, n]);

/** Room to hold one job's ending: its release, or null when all slots are taken. */
export function reserveUnsavedSubmission(pipelineId: string, stageId: string, n: number): (() => void) | null {
  const id = key(pipelineId, stageId, n);
  if (!unsavedEndings.has(id) && !slots.has(id) && new Set([...unsavedEndings.keys(), ...slots]).size >= UNSAVED_MAX) return null;
  slots.add(id);
  return () => { slots.delete(id); };
}

export function holdUnsavedSubmission(pipelineId: string, stageId: string, n: number, unsaved: UnsavedSubmission): void {
  unsavedEndings.set(key(pipelineId, stageId, n), unsaved);
}

export function heldUnsavedSubmission(pipelineId: string, stageId: string, n: number): UnsavedSubmission | undefined {
  return unsavedEndings.get(key(pipelineId, stageId, n));
}

/** Every ending held for the current state directory. */
export function heldUnsavedSubmissions(): { pipelineId: string; stageId: string; n: number; unsaved: UnsavedSubmission }[] {
  const root = statePath("pipelines");
  return [...unsavedEndings].flatMap(([id, unsaved]) => {
    const [directory, pipelineId, stageId, n] = JSON.parse(id) as [string, string, string, number];
    return directory === root ? [{ pipelineId, stageId, n, unsaved }] : [];
  });
}

export function releaseUnsavedSubmission(pipelineId: string, stageId: string, n: number): void {
  unsavedEndings.delete(key(pipelineId, stageId, n));
}
