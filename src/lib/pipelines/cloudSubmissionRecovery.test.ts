import { expect, test } from "bun:test";
import { isCloudStageAttempt, type CloudStageAttempt } from "./cloudStage";
import {
  applyUnsavedSubmission, cloudIntent, heldUnsavedSubmissions, holdUnsavedSubmission, joinCloudDiagnostics,
  releaseUnsavedSubmission, reserveUnsavedSubmission, stageInputUnsent, type UnsavedSubmission,
} from "./cloudSubmissionRecovery";

const nonce = "b".repeat(32), deadlineAt = "2026-11-01T00:00:20.000Z";

function record(): CloudStageAttempt {
  return { phase: "submitting", environmentId: "task-1", branch: "lane", headSha: "c".repeat(40), deadlineAt: "2026-11-01T01:00:00.000Z",
    nextPollAt: "2026-11-01T00:00:00.000Z", polls: 0, taskId: null, taskUrl: null, model: null, error: "first", submissionUnresolved: true,
    claudeSubmission: { format: 2, nonce, startedAt: 1, sent: [] },
    submissionRecovery: { state: "running", deadlineAt, owner: { pid: 1, startIdentity: "start", bootEpoch: null }, firstError: "first" } };
}

const ending = (outcome: CloudStageAttempt | null = null): UnsavedSubmission => ({ nonce, deadlineAt, outcome, ended: "the lane changed" });

test("an ending without an outcome closes the admission as unknown and keeps the phase", () => {
  const cloud = record();
  expect(applyUnsavedSubmission(cloud, ending())).toBe(true);
  expect(cloud).toMatchObject({ phase: "submitting", error: "first", submissionRecovery: { state: "unknown", ended: "the lane changed" } });
  expect(isCloudStageAttempt(cloud)).toBe(true);
  /* Saved once: the same ending cannot overwrite it. */
  expect(applyUnsavedSubmission(cloud, ending())).toBe(false);
});

test.each([
  ["another submission", (cloud: CloudStageAttempt) => { cloud.claudeSubmission!.nonce = "d".repeat(32); }],
  ["another session binding", (cloud: CloudStageAttempt) => { cloud.claudeSubmission!.sessionId = "cse_other"; }],
  ["a fallback already taken", (cloud: CloudStageAttempt) => { cloud.fallback = { reason: "moved", at: deadlineAt }; }],
  ["custody already given up", (cloud: CloudStageAttempt) => { cloud.submissionAbandoned = { at: deadlineAt, reason: "released" }; }],
  ["a receipt saved since", (cloud: CloudStageAttempt) => { cloud.taskId = "cse_saved"; cloud.taskUrl = "https://claude.ai/code/session_saved"; }],
])("an ending is refused for %s", (_name, change) => {
  const cloud = record(); change(cloud);
  const before = structuredClone(cloud);
  const found = { ...record(), phase: "polling" as const, taskId: "cse_late", taskUrl: "https://claude.ai/code/session_late",
    claudeSubmission: { ...record().claudeSubmission!, sessionId: "cse_late" } };
  expect(applyUnsavedSubmission(cloud, ending(found))).toBe(false);
  expect(cloud).toEqual(before);
});

test("another admission refuses an ending without a receipt and keeps one with a receipt", () => {
  const cloud = record(); cloud.submissionRecovery!.deadlineAt = "2026-11-01T00:00:21.000Z";
  const before = structuredClone(cloud);
  expect(applyUnsavedSubmission(cloud, ending())).toBe(false);
  expect(cloud).toEqual(before);
  const found = { ...record(), phase: "polling" as const, taskId: "cse_late", taskUrl: "https://claude.ai/code/session_late" };
  expect(applyUnsavedSubmission(cloud, { ...ending(found), deadlineAt: undefined })).toBe(true);
  expect(cloud).toMatchObject({ phase: "polling", taskId: "cse_late", submissionRecovery: { state: "found" } });
});

test("a late first diagnostic on a settled record changes that field alone, once", () => {
  const cloud: CloudStageAttempt = { ...record(), phase: "polling", taskId: "cse_saved", taskUrl: "https://claude.ai/code/session_saved", error: "current" };
  delete cloud.submissionRecovery!.firstError;
  const before = structuredClone(cloud);
  const late: UnsavedSubmission = { nonce, deadlineAt: undefined, outcome: null, ended: "the lane changed", firstError: "first" };
  expect(applyUnsavedSubmission(cloud, { ...late, nonce: "d".repeat(32) })).toBe(false);
  expect(applyUnsavedSubmission(cloud, late)).toBe(true);
  expect(cloud).toEqual({ ...before, submissionRecovery: { ...before.submissionRecovery!, firstError: "first" } });
  expect(applyUnsavedSubmission(cloud, late)).toBe(false);
});

test("only a journal that proves nothing was sent is reported so", () => {
  expect(stageInputUnsent(record())).toBe(true);
  for (const journal of [{ sessionId: "cse_session" }, { sending: { digest: "e".repeat(64) } }, { sent: ["e".repeat(64)] },
    { lastToken: "f".repeat(32) }, { format: 3 }]) {
    const cloud = record(); Object.assign(cloud.claudeSubmission!, journal);
    expect(stageInputUnsent(cloud)).toBe(false);
  }
  const legacy = record(); delete legacy.claudeSubmission;
  expect(stageInputUnsent(legacy)).toBe(false);
});

test("joined diagnostics keep the earlier one first, once, within the record's limit", () => {
  expect(joinCloudDiagnostics("first", "second")).toBe("first; second");
  expect(joinCloudDiagnostics("first; second", "second")).toBe("first; second");
  expect(joinCloudDiagnostics("first", "first; second")).toBe("first; second");
  expect(joinCloudDiagnostics(undefined, "second")).toBe("second");
  expect(joinCloudDiagnostics("a".repeat(100), "b".repeat(5000))).toHaveLength(2000);
  expect(joinCloudDiagnostics("a".repeat(100), "b".repeat(5000)).startsWith("a".repeat(100))).toBe(true);
});

test.each([
  ["owner pid", { owner: { pid: 0, startIdentity: null } }],
  ["ending text", { ended: 4 }],
  ["first error text", { firstError: {} }],
])("a stored recovery with a malformed %s is refused", (_name, change) => {
  const cloud = record(); Object.assign(cloud.submissionRecovery!, change);
  expect(isCloudStageAttempt(cloud)).toBe(false);
});

test("held endings are bounded by admission and none is dropped", () => {
  const held = Array.from({ length: 64 }, (_, n) => n + 1);
  const slots = held.map(n => reserveUnsavedSubmission("lane", "review", n)!);
  for (const n of held) { holdUnsavedSubmission("lane", "review", n, ending()); slots[n - 1]!(); }
  expect(reserveUnsavedSubmission("lane", "review", 65)).toBeNull();
  /* The attempt that already holds a slot keeps it. */
  reserveUnsavedSubmission("lane", "review", 1)!();
  expect(heldUnsavedSubmissions()).toHaveLength(64);
  releaseUnsavedSubmission("lane", "review", 1);
  reserveUnsavedSubmission("lane", "review", 65)!();
  for (const n of held) releaseUnsavedSubmission("lane", "review", n);
  expect(heldUnsavedSubmissions()).toHaveLength(0);
});

test("a first diagnostic is recorded whatever admission the record holds, and only once", () => {
  const cloud = record(); delete cloud.error; delete cloud.submissionRecovery!.firstError;
  const first: UnsavedSubmission = { nonce, deadlineAt: undefined, outcome: null, ended: "the lane changed", firstError: "first" };
  expect(applyUnsavedSubmission(cloud, first)).toBe(true);
  expect(cloud).toMatchObject({ error: "first", submissionRecovery: { state: "running", firstError: "first" } });
  expect(applyUnsavedSubmission(cloud, first)).toBe(false);
  expect(cloudIntent(cloud)).toBe(cloudIntent({ ...cloud, error: "other", submissionRecovery: { ...cloud.submissionRecovery!, firstError: "other" } }));
});
