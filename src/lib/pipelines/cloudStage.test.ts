import { stageDigest } from "./stageDigest";
import { describe, expect, setSystemTime, test } from "bun:test";
import { CLAUDE_SUBMISSION_FORMAT, stageExecution, cloudPollDelay, cloudStageConfigurationError, cloudServiceTierError, cloudTransportError, isCloudStageAttempt,
  validCloudTaskReference, validCloudThreadReference, type CloudStageAttempt, type CloudStageClient } from "./cloudStage";
import type { PipelineStage } from "./types";

const stage: PipelineStage = { id: "review", kind: "run", runtime: "codex-cloud", model: "gpt-6.1-sol",
  "prompt": "Review", next: null, effectiveRole: { engine: "codex", model: "gpt-6.1-sol", effort: "xhigh",
    access: "read-only", roleId: "reviewer", promptScaffold: "Review" } };
const reserved: CloudStageAttempt = { phase: "reserved", environmentId: "fixture-env", branch: "lane/review",
  headSha: "a".repeat(40), deadlineAt: "2026-10-23T00:30:00.000Z", nextPollAt: "2026-10-23T00:00:00.000Z",
  polls: 0, taskId: null, taskUrl: null, model: null };
const reference = { taskId: "current-task-1", taskUrl: "https://example.com/cloud/current-task-1" };

test("prepared account bindings round-trip alongside legacy reserved attempts", () => {
  const prepared = { ...reserved, environmentId: "asenvcfg_fixture", environmentSelection: "fixed-selection", environmentBindingRevision: 1, environmentPrincipal: "a".repeat(64) };
  expect(isCloudStageAttempt(JSON.parse(JSON.stringify(prepared)))).toBe(true);
  expect(isCloudStageAttempt(reserved)).toBe(true);
  expect(isCloudStageAttempt({ ...prepared, environmentPrincipal: "invalid" })).toBe(false);
  expect(isCloudStageAttempt({ ...prepared, environmentBindingRevision: 0 })).toBe(false);
});

test("explicit cloud models support reviewer, verifier and writable builder stages", () => {
  expect(cloudStageConfigurationError(stage)).toBeNull();
  expect(cloudStageConfigurationError({ ...stage, effectiveRole: { ...stage.effectiveRole, roleId: "verifier" } })).toBeNull();
  expect(cloudStageConfigurationError({ ...stage, runtime: undefined, model: undefined })).toBeNull();
  for (const model of [undefined, null, "", " ", "different-model"]) {
    expect(cloudStageConfigurationError({ ...stage, model })).toContain("explicit stage model");
  }
  expect(cloudStageConfigurationError({ ...stage, effectiveRole: { ...stage.effectiveRole, roleId: "builder", access: "read-write" } })).toBeNull();
  expect(cloudStageConfigurationError({ ...stage, runtime: "local" })).toBeNull();
  for (const effectiveRole of [{ ...stage.effectiveRole, roleId: "builder" as const },
    { ...stage.effectiveRole, engine: "claude" as const }, { ...stage.effectiveRole, access: "read-write" as const }]) {
    expect(cloudStageConfigurationError({ ...stage, effectiveRole })).toContain("Codex reviewer");
  }
  expect(cloudStageConfigurationError({ ...stage, outputs: ["review.md"] })).toContain("without worktree outputs");
});

test("a transport must explicitly honour model and effort; a missing adapter refuses execution", () => {
  const supported = { supportsModel: (model: string, effort: string | null) => model === "gpt-6.1-sol" && effort === "xhigh" } as CloudStageClient;
  expect(cloudTransportError(undefined, "gpt-6.1-sol", "xhigh")).toContain("not configured");
  expect(cloudTransportError(supported, "gpt-6.1-sol", "xhigh")).toBeNull();
  expect(cloudTransportError(supported, "gpt-6.1-sol", "low")).toContain("cannot honour");
  expect(cloudTransportError(supported, "different-model", "xhigh")).toContain("cannot honour");
});

test.each(["default", "priority", "ultrafast"])("explicit %s tiers are refused; role preferences and local runtimes keep their contract", serviceTier => {
  const effectiveRole = { ...stage.effectiveRole, serviceTier, serviceTierSource: "explicit" as const };
  expect(cloudServiceTierError(effectiveRole)).toContain("explicit service tier");
  expect(cloudServiceTierError({ ...effectiveRole, serviceTierSource: undefined })).toContain("explicit service tier");
  expect(cloudServiceTierError({ ...effectiveRole, serviceTierSource: "role-default" })).toBeNull();
  expect(cloudStageConfigurationError({ ...stage, effectiveRole })).toBeNull();
  expect(cloudStageConfigurationError({ ...stage, effectiveRole, runtime: undefined })).toBeNull();
});

test("backoff is deterministic and bounded", () => {
  expect(Array.from({ length: 8 }, (_, polls) => cloudPollDelay(polls))).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
  expect(cloudPollDelay(Number.MAX_SAFE_INTEGER)).toBe(30000);
});

describe("durable cloud attempts", () => {
  test("reserved, polling, completed and failed states round-trip", () => {
    for (const value of [reserved, { ...reserved, phase: "submitting", submissionUnresolved: true },
      { ...reserved, phase: "failed", error: "Cloud model setup refused", submissionUnresolved: false },
      { ...reserved, ...reference, phase: "polling", polls: 3, submissionUnresolved: false },
      { ...reserved, ...reference, phase: "completed", model: "gpt-6.1-sol", result: { output: "Checked", verdict: { status: "pass", findings: [] } } },
      { ...reserved, phase: "failed", error: "Cloud unavailable" },
      { ...reserved, ...reference, phase: "failed", error: "Cloud task timed out", fallbackEligible: true, failureConfirmed: true },
      { ...reserved, phase: "failed", error: "Cloud unavailable", failures: 3, accountId: "account-a", fallbackEligible: true,
        fallback: { at: reserved.nextPollAt, reason: "Cloud unavailable" } },
      { ...reserved, ...reference, phase: "completed", result: { output: "Built", verdict: { status: "pass", findings: [] } },
        patch: { digest: "b".repeat(64), tree: "c".repeat(40), applying: true, applied: true } },
      { ...reserved, ...reference, phase: "failed", error: "Cloud operation timed out", save: { failures: 2, nextAt: reserved.nextPollAt, completed: true } },
      { ...reserved, ...reference, phase: "failed", error: "Cloud gone", save: { failures: 3, offline: 3, nextAt: reserved.nextPollAt, ended: "offline" } },
      { ...reserved, ...reference, phase: "polling", observed: { state: "pending", at: reserved.nextPollAt } },
      // Written by an earlier build of this branch; still readable.
      { ...reserved, ...reference, phase: "polling", patch: { digest: "b".repeat(64), tree: "c".repeat(40), source: "provider-record" } }]) {
      expect(isCloudStageAttempt(JSON.parse(JSON.stringify(value)))).toBe(true);
    }
  });
  test("malformed receipts, deadlines and outcomes are rejected", () => {
    for (const change of [{ phase: "unknown" }, { phase: "polling" }, { phase: "completed", ...reference },
      { phase: "failed" }, { polls: -1 }, { polls: 0.5 }, { headSha: "bad" }, { deadlineAt: "bad" },
      { nextPollAt: "bad" }, { taskId: "id", taskUrl: null }, { model: 3 },
      { ...reference, taskUrl: "http://example.com/task" }, { result: { verdict: "pass" } }, { fallback: { at: "bad", reason: "x" } }, { failures: 4 },
      { patch: { digest: "bad", tree: "a".repeat(40) } }, { fallbackEligible: "yes" }, { failureConfirmed: "yes" }, { submissionUnresolved: "yes" },
      { save: { failures: -1, nextAt: reserved.nextPollAt } }, { save: { failures: 1, nextAt: "bad" } }, { save: { failures: 1, nextAt: reserved.nextPollAt, ended: 3 } }, { save: { failures: 1, nextAt: reserved.nextPollAt, completed: "yes" } }, { save: { failures: 1, nextAt: reserved.nextPollAt, offline: 0 } },
      { observed: { state: "running", at: reserved.nextPollAt } }, { observed: { state: "pending", at: "bad" } }]) {
      expect(isCloudStageAttempt({ ...reserved, ...change })).toBe(false);
    }
  });
  test("task references are transport-independent HTTPS receipts", () => {
    expect(validCloudTaskReference(reference.taskId, reference.taskUrl)).toBe(true);
    for (const url of ["bad", "file:///task", "http://example.com/task"]) {
      expect(validCloudTaskReference(reference.taskId, url)).toBe(false);
    }
    const credentialUrl = new URL(reference.taskUrl);
    for (const field of ["username", "password"] as const) credentialUrl[field] = "fixture";
    expect(validCloudTaskReference(reference.taskId, String(credentialUrl))).toBe(false);
    expect(validCloudTaskReference(reference.taskId, reference.taskUrl + "?private=value")).toBe(false);
    expect(validCloudTaskReference(reference.taskId, reference.taskUrl + "#private")).toBe(false);
    for (const id of ["", "../task", "a".repeat(161), null]) expect(validCloudTaskReference(id, reference.taskUrl)).toBe(false);
  });
  test("current cloud links select the durable thread without arbitrary protocol actions", () => {
    const id = "00000000-0000-0000-0000-000000000000";
    const url = `codex://threads/${id}?hostId=durable`;
    expect(validCloudTaskReference(id, url)).toBe(true);
    expect(isCloudStageAttempt({ ...reserved, phase: "polling", taskId: id, taskUrl: url })).toBe(true);
    for (const bad of [url.replace("durable", "foreign"), url.replace(id, "other"), url + "&action=run", url + "#fragment", url.replace("threads", "settings")]) {
      expect(validCloudTaskReference(id, bad)).toBe(false);
    }
  });
});

test("hosted handles retain only a bounded thread and turn identity", () => {
  const thread = { threadId: "hosted-thread-1", turnId: "hosted-turn-1" };
  expect(validCloudThreadReference(thread)).toBe(true);
  const hosted = { environmentId: "ccarenv_fixture", cwd: "/workspace/project", model: "gpt-6.1-sol" };
  expect(validCloudThreadReference({ ...thread, hosted })).toBe(true);
  expect(validCloudThreadReference({ ...thread, hosted: { ...hosted, credential: "never-store" } })).toBe(false);
  expect(validCloudThreadReference({ ...thread, hosted: { ...hosted, cwd: "relative" } })).toBe(false);
  expect(isCloudStageAttempt({ ...reserved, ...reference, phase: "polling", thread })).toBe(true);
  for (const value of [{}, { threadId: "thread" }, { ...thread, turnId: "" }, { ...thread, turnId: "x".repeat(161) }, { ...thread, threadId: "../thread" }, { ...thread, credential: "never-store" }, Object.assign(Object.create(thread), { other: "value", credential: "never-store" })]) {
    expect(validCloudThreadReference(value)).toBe(false);
    expect(isCloudStageAttempt({ ...reserved, ...reference, phase: "polling", thread: value })).toBe(false);
  }
});

test("claude-cloud admits Claude read-only and builder stages with a bound model, and refuses the rest", () => {
  const role = (over: Record<string, unknown>) => ({ roleId: "reviewer", engine: "claude", model: "opus", effort: "high", access: "read-only", promptScaffold: null, ...over }) as never;
  const stage = (over: Record<string, unknown>) => ({ runtime: "claude-cloud" as const, kind: "run" as const, model: "opus", effectiveRole: role({}), ...over });
  for (const roleId of ["reviewer", "verifier", "architect"]) expect(cloudStageConfigurationError(stage({ effectiveRole: role({ roleId }) }))).toBeNull();
  expect(cloudStageConfigurationError(stage({ effectiveRole: role({ roleId: "builder", access: "read-write" }) }))).toBeNull();
  for (const refused of [stage({ effectiveRole: role({ engine: "codex" }) }), stage({ effectiveRole: role({ roleId: "deployer" }) }), stage({ effectiveRole: role({ roleId: "reviewer", access: "read-write" }) }),
    stage({ kind: "review-loop" }), stage({ outputs: [{ path: "x" }] })]) {
    expect(cloudStageConfigurationError(refused)).toContain("claude-cloud requires a Claude");
  }
  expect(cloudStageConfigurationError(stage({ model: "sonnet" }))).toContain("explicit stage model");
  /* An architect stays out of the Codex runtime, whose admission did not change. */
  expect(cloudStageConfigurationError({ ...stage({ effectiveRole: role({ roleId: "architect", engine: "codex" }) }), runtime: "codex-cloud" })).toContain("codex-cloud requires");
  expect(cloudStageConfigurationError(stage({ runtime: "other-cloud" }))).toContain("stage runtime must be local, codex-cloud or claude-cloud");
});


test("Claude submission journals and recovery decisions round-trip through the durable reader", () => {
  const journal = { nonce: "a".repeat(32), startedAt: Date.UTC(2026, 10, 1), sent: ["b".repeat(64)] };
  for (const claudeSubmission of [journal, { ...journal, sessionId: "cse_fixture", sending: { digest: "c".repeat(64), token: "d".repeat(32), final: true } },
    { ...journal, sessionId: "cse_fixture", lastToken: "d".repeat(32), complete: true },
    { ...journal, format: CLAUDE_SUBMISSION_FORMAT }, { ...journal, format: CLAUDE_SUBMISSION_FORMAT + 1 }]) {
    for (const state of ["running", "found", "absent", "unknown"]) {
      const cloud = { ...reserved, phase: "submitting", claudeSubmission, submissionUnresolved: true,
        submissionRecovery: { state, deadlineAt: reserved.deadlineAt }, submissionAbandoned: { at: reserved.nextPollAt, reason: "Explicit local retry" } };
      expect(isCloudStageAttempt(JSON.parse(JSON.stringify(cloud)))).toBe(true);
    }
  }
  for (const claudeSubmission of [{ ...journal, nonce: "bad" }, { ...journal, sent: ["bad"] }, { ...journal, sent: Array(101).fill("b".repeat(64)) },
    { ...journal, startedAt: -1 }, { ...journal, sessionId: "bad" }, { ...journal, complete: true }, { ...journal, sending: { digest: "bad" } },
    ...[0, -1, 2.5, "2", null, 2 ** 53].map(format => ({ ...journal, format }))]) {
    expect(isCloudStageAttempt({ ...reserved, claudeSubmission })).toBe(false);
  }
  expect(isCloudStageAttempt({ ...reserved, submissionRecovery: { state: "retry", deadlineAt: reserved.deadlineAt } })).toBe(false);
  expect(isCloudStageAttempt({ ...reserved, submissionAbandoned: { at: "invalid", reason: "local" } })).toBe(false);
});

test("a Cloud refusal before a task exists reports not-executed with its reason", async () => {
  const { pipelineCorpus } = await import("./fixtures/corpus");
  setSystemTime(new Date("2026-11-12T00:00:00Z"));
  try {
  const pipeline = pipelineCorpus(2)[1]!, attempt = pipeline.runs[0]!.attempts.at(-1)!;
  attempt.definition = { boundAt: "2026-11-12T00:00:00Z", runtime: "codex-cloud", stageDigest: stageDigest(stage),
    account: null, prompt: stage.prompt, role: stage.role ?? null, sandbox: stage.sandbox ?? null, outputs: null };
  attempt.effectiveRole = stage.effectiveRole;
  attempt.state = "failed"; attempt.verdict = null; attempt.error = "local setup requires an explicit runtime override";
  expect(stageExecution(stage, attempt)).toEqual({ requestedRuntime: "codex-cloud", executionRuntime: "not-executed", reason: attempt.error });
  attempt.cloud = { ...reserved, phase: "polling", taskId: reference.taskId, taskUrl: reference.taskUrl };
  attempt.state = "running"; attempt.error = null;
  expect(stageExecution(stage, attempt)).toEqual({ requestedRuntime: "codex-cloud", executionRuntime: "cloud", reason: null });
  attempt.cloud = { ...reserved, phase: "submitting", submissionUnresolved: true };
  expect(stageExecution(stage, attempt)).toEqual({ requestedRuntime: "codex-cloud", executionRuntime: "unknown", reason: "Cloud submission outcome is unresolved" });
  attempt.cloud.phase = "failed"; attempt.cloud.error = "submission reply lost";
  expect(stageExecution(stage, attempt)).toEqual({ requestedRuntime: "codex-cloud", executionRuntime: "unknown", reason: "submission reply lost" });
  attempt.cloud.submissionUnresolved = false;
  expect(stageExecution(stage, attempt)).toEqual({ requestedRuntime: "codex-cloud", executionRuntime: "not-executed", reason: "submission reply lost" });
  delete attempt.cloud.submissionUnresolved;
  expect(stageExecution(stage, attempt)).toEqual({ requestedRuntime: "codex-cloud", executionRuntime: "unknown", reason: "submission reply lost" });
  delete attempt.cloud; delete attempt.definition.runtime;
  attempt.definition.stageDigest = stageDigest({ ...stage, runtime: undefined });
  attempt.state = "passed"; attempt.verdict = { status: "pass", findings: [] }; attempt.error = null;
  expect(stageExecution(stage, attempt)).toEqual({ requestedRuntime: "local", executionRuntime: "local", reason: null });
  } finally { setSystemTime(); }
});
