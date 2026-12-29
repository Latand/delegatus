import { expect, test, patchPipeline, savePipelines, path, fs, realProvisioningRepo } from "./engine.fixture";
import { spawnSync } from "node:child_process";
import { pipelineStageRead } from "@/lib/mcp/compactAnswers";
import { normalizeStages } from "./engine";
import { pipelineRoleLookup } from "./roles";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { stageDigest, stageDigestInput } from "./stageDigest";
import { createClaudeCloudStageClient } from "./cloudClaudeClient";
import { fakeClaudeCloud } from "./claudeCloud.fixture";
import { pass, taskId, stage, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";
import type { PipelineStageInput } from "./types";

// A cloud turn is observed for four hours from its task receipt, for Claude as
// for Codex, or for the limit its stage names.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const after = (ms: number, base: string) => new Date(Date.parse(base) + ms).toISOString();

const claudeReader: PipelineStageInput = { id: "review", kind: "run", runtime: "claude-cloud", role: { roleId: "reviewer" },
  engine: "claude", model: "opus", effort: "high", prompt: "Review {{task}}. {{prev.output}}", next: null };
const claudeWriter: PipelineStageInput = { ...claudeReader, id: "review", role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}" };
const codexReader: PipelineStageInput = stage;
const codexWriter: PipelineStageInput = { ...stage, role: { roleId: "builder" }, access: "read-write", prompt: "Implement {{task}}" };
const modelOf = (input: PipelineStageInput) => input.runtime === "claude-cloud" ? "opus" : "gpt-6.1-sol";
const nounOf = (input: PipelineStageInput) => input.runtime === "claude-cloud" ? "session" : "task";

/** A new controller process over the same state reads the held task once, through
 * the stored-record validation every start applies. */
function restartedRead(now: string) {
  const child = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id,
    "held-read", now, "pending"], { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
  expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
}

/** A lane whose task is submitted and whose turn keeps running until told otherwise. */
async function running(input: PipelineStageInput) {
  const f = await fixture({ stages: [input] });
  const state = { answer: "pending" as "pending" | "completed", reads: 0, message: pass };
  const model = modelOf(input);
  f.client.poll = async () => { state.reads++; return { state: state.answer, model }; };
  f.client.readFinalMessage = async () => ({ message: state.message, model });
  await submitted(f.h);
  const receivedAt = f.h.ports.now();
  const stepAfter = async (ms: number) => { f.h.advanceWallClock(ms); await step(f.h); };
  /** Advance the clock to a time counted from the receipt, then run one pass. */
  const at = async (ms: number) => stepAfter(Date.parse(receivedAt) + ms - Date.parse(f.h.ports.now()));
  return { ...f, input, state, receivedAt, stepAfter, at };
}
type Running = Awaited<ReturnType<typeof running>>;

function expectRunning(f: Running) {
  expect({ lane: lane().state, phase: attempt().cloud!.phase, error: attempt().error }).toEqual({ lane: "running", phase: "polling", error: null });
  expect(attempt().cloud!.taskId).toBe(taskId);
  expect(f.submits).toHaveLength(1);
}

function expectParkedAtLimit(f: Running, deadline: string) {
  expect(lane().state).toBe("needs_decision");
  expect(attempt().error).toContain(`observation limit at ${deadline}`);
  expect(attempt().error).toContain(`the remote ${nounOf(f.input)} ${taskId} may still be running`);
  expect(attempt().cloud!.taskId).toBe(taskId);
  expect(attempt().cloud!.fallback).toBeUndefined();
  expect(f.submits).toHaveLength(1);
  expect(f.h.spawnInputs).toHaveLength(0);
}

const retry = async (f: Running) =>
  expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
const override = (f: Running, cloudLimitMinutes: number | null) =>
  patchPipeline(lane().id, { action: "override-stage", stageId: "review", cloudLimitMinutes }, f.h.ports);

for (const [name, input] of [["reader", claudeReader], ["writer", claudeWriter]] as const) {
  test(`a Claude ${name} still running after ninety minutes stays observed and parks at four hours`, async () => {
    const f = await running(input);
    const deadline = after(4 * HOUR, f.receivedAt);
    expect(attempt().cloud!.deadlineAt).toBe(deadline);
    for (const minutes of [31, 91, 180]) {
      await f.at(minutes * MINUTE);
      expectRunning(f);
    }
    // A new controller process reads the same deadline from the store.
    f.h.advanceWallClock(Date.parse(deadline) - MINUTE - Date.parse(f.h.ports.now()));
    restartedRead(f.h.ports.now());
    expectRunning(f);
    expect(attempt().cloud!.deadlineAt).toBe(deadline);
    await f.at(4 * HOUR);
    await step(f.h);
    expectParkedAtLimit(f, deadline);
    const reads = f.state.reads;
    await f.stepAfter(MINUTE);
    expect(f.state.reads).toBe(reads);
    await retry(f);
    expect(attempt().cloud!.deadlineAt).toBe(after(4 * HOUR, f.h.ports.now()));
  });
}

test("preparation and submission keep the thirty minute budget for a Claude writer", async () => {
  const f = await fixture({ stages: [claudeWriter] });
  let budget: number | null = null;
  f.client.submit = async () => {
    budget = Date.parse(attempt().cloud!.deadlineAt) - Date.parse(f.h.ports.now());
    return { taskId, taskUrl: `https://example.com/cloud/${taskId}` };
  };
  await submitted(f.h);
  expect(budget! as number).toBe(30 * MINUTE);
});

test("a Claude reader that finished long after the limit is collected", async () => {
  const f = await running(claudeReader);
  f.state.answer = "completed";
  await f.stepAfter(10 * HOUR);
  await step(f.h);
  expect({ state: attempt().state, error: attempt().error }).toEqual({ state: "passed", error: null });
  expect(attempt().n).toBe(1);
  expect(f.submits).toHaveLength(1);
});

test("a Claude writer that finished long after the limit is collected with its diff", async () => {
  const native = await realProvisioningRepo("claude-cloud-late");
  try {
    const { repo, root, git, realExec } = native;
    fs.writeFileSync(path.join(repo, "existing.txt"), "before\n");
    await git(repo, "add", "."); await git(repo, "commit", "-m", "base");
    const origin = path.join(root, "origin.git");
    await git(root, "init", "--bare", "--initial-branch=main", origin);
    await git(repo, "remote", "add", "origin", origin); await git(repo, "push", "origin", "main");
    const patch = ["diff --git a/existing.txt b/existing.txt", "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-before", "+after", ""].join("\n");
    const f = await fixture({ stages: [claudeWriter], repoDir: repo });
    let last = "";
    const fake = fakeClaudeCloud({ exportDiff: patch, onSend: text => {
      const part = /^Input part (\d+)\/(\d+),/.exec(text);
      if (!part || part[1] !== part[2]) return null;
      // The session takes the last part and stays in that turn until `deliver`.
      last = text;
      return { state: "queued" };
    } });
    try {
      f.h.ports.claudeCloudClient = createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: () => {} });
      const { realProvisionExec } = await import("./git"); f.h.ports.provisionExec = realProvisionExec;
      f.h.ports.exec = async (command, args, cwd, env, options) =>
        realExec(command, args.map(arg => arg === "https://github.com/sample/project.git" ? origin : arg), cwd, env, options);
      for (let i = 0; i < 16 && !attempt()?.cloud?.taskId; i++) { f.h.advanceWallClock(30_000); await step(f.h); }
      expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: fake.sessionId });
      fake.deliver(last, fake.sessionId);
      f.h.advanceWallClock(10 * HOUR);
      for (let i = 0; i < 8 && !attempt().cloud?.patch?.applied; i++) { await step(f.h); f.h.advanceWallClock(30_000); }
      expect(attempt().error ?? "").not.toContain("observation limit");
      expect(attempt().verdict).toMatchObject({ status: "pass" });
      expect(attempt().n).toBe(1);
      expect(attempt().cloud?.patch?.applied).toBe(true);
      expect(fs.readFileSync(path.join(lane().worktreeDir, "existing.txt"), "utf8")).toBe("after\n");
      expect(fake.runCalls()).toBe(1);
    } finally { fake.stop(); }
  } finally { await settlePipelineControllerJobs(); fs.rmSync(native.root, { recursive: true, force: true }); }
}, 60_000);

for (const [name, input] of [["Claude reader", claudeReader], ["Claude writer", claudeWriter], ["Codex reader", codexReader], ["Codex writer", codexWriter]] as const) {
  for (const minutes of [45, 600]) {
    test(`a ${name} stage limited to ${minutes} minutes is observed for exactly that long`, async () => {
      const f = await running({ ...input, cloudLimitMinutes: minutes });
      const deadline = after(minutes * MINUTE, f.receivedAt);
      expect(attempt().cloud).toMatchObject({ deadlineAt: deadline, limitMinutes: minutes });
      expect(attempt().definition!.cloudLimitMinutes).toBe(minutes);
      f.h.advanceWallClock((minutes - 1) * MINUTE);
      restartedRead(f.h.ports.now());
      expectRunning(f);
      expect(attempt().cloud).toMatchObject({ deadlineAt: deadline, limitMinutes: minutes });
      await f.at(minutes * MINUTE);
      await step(f.h);
      expectParkedAtLimit(f, deadline);
    });
  }
}

for (const [name, input] of [["Claude", claudeReader], ["Codex", codexReader]] as const) {
  test(`override-stage keeps a running ${name} attempt's deadline and retry-stage grants the stage's current limit`, async () => {
    const f = await running(input);
    const deadline = after(4 * HOUR, f.receivedAt);
    expect((await override(f, 20)).error).toBeUndefined();
    expect(lane().stages[0]!.cloudLimitMinutes).toBe(20);
    expect(attempt().cloud!.deadlineAt).toBe(deadline);
    expect(attempt().definition!.cloudLimitMinutes).toBeUndefined();
    await f.at(21 * MINUTE);
    expectRunning(f);
    await f.at(4 * HOUR);
    await step(f.h);
    expectParkedAtLimit(f, deadline);
    await retry(f);
    expect(attempt().n).toBe(1);
    expect(attempt().cloud).toMatchObject({ deadlineAt: after(20 * MINUTE, f.h.ports.now()), limitMinutes: 20 });
    await f.stepAfter(20 * MINUTE);
    await step(f.h);
    expectParkedAtLimit(f, attempt().cloud!.deadlineAt);
    expect((await override(f, null)).error).toBeUndefined();
    expect(lane().stages[0]!.cloudLimitMinutes).toBeNull();
    await retry(f);
    expect(attempt().cloud).toMatchObject({ deadlineAt: after(4 * HOUR, f.h.ports.now()), limitMinutes: 240 });
  });

  test(`an overridden limit applies from the next ${name} attempt`, async () => {
    const f = await running(input);
    expect((await override(f, 15)).error).toBeUndefined();
    f.state.answer = "completed";
    f.state.message = "Defect.\n\n```json\n{\"status\":\"fail\",\"findings\":[\"P1 — a defect\"]}\n```";
    await f.stepAfter(MINUTE);
    await step(f.h);
    expect(lane().state).toBe("needs_decision");
    f.state.answer = "pending";
    await retry(f);
    for (let i = 0; i < 6 && !(attempt().n === 2 && attempt().cloud?.taskId); i++) await step(f.h);
    expect(attempt().n).toBe(2);
    expect(attempt().definition!.cloudLimitMinutes).toBe(15);
    expect(attempt().cloud).toMatchObject({ phase: "polling", limitMinutes: 15, deadlineAt: after(15 * MINUTE, f.h.ports.now()) });
  });
}

test("an attempt stored without a limit keeps the deadline it has", async () => {
  const f = await running(claudeWriter);
  // As the previous version left a running Claude writer.
  const record = lane(), cloud = record.runs[0]!.attempts.at(-1)!.cloud!;
  cloud.deadlineAt = after(90 * MINUTE, f.receivedAt);
  delete cloud.limitMinutes;
  savePipelines([record]);
  expect(lane().stages[0]!.cloudLimitMinutes).toBeUndefined();
  await f.at(89 * MINUTE);
  expectRunning(f);
  expect(pipelineStageRead(lane(), "review").attempt).toMatchObject({ remoteTurn: { limitAt: after(90 * MINUTE, f.receivedAt) } });
  expect((pipelineStageRead(lane(), "review").attempt as { remoteTurn: Record<string, unknown> }).remoteTurn).not.toHaveProperty("limitMinutes");
  await f.at(90 * MINUTE);
  await step(f.h);
  expectParkedAtLimit(f, after(90 * MINUTE, f.receivedAt));
});

test("the stage read shows the limit in force and when the observation ends", async () => {
  for (const input of [claudeReader, codexReader]) {
    const f = await running(input);
    const read = () => pipelineStageRead(lane(), "review") as { stage: Record<string, unknown>; attempt: Record<string, unknown> };
    expect(read().stage.cloudLimit).toEqual({ minutes: 240, source: "default" });
    expect(read().attempt.remoteTurn).toEqual({ state: null, readAt: null, limitAt: after(4 * HOUR, f.receivedAt), limitMinutes: 240 });
    expect((await override(f, 30)).error).toBeUndefined();
    // The stage shows what the next attempt takes; the running one keeps its own.
    expect(read().stage.cloudLimit).toEqual({ minutes: 30, source: "stage" });
    expect(read().attempt.remoteTurn).toMatchObject({ limitAt: after(4 * HOUR, f.receivedAt), limitMinutes: 240 });
  }
});

test("a limit outside ten minutes to a day is refused with the field named", async () => {
  const f = await running(claudeReader);
  for (const value of [0, 9, 1441, 10.5, -30, "60", true]) {
    const stages = [{ ...claudeReader, cloudLimitMinutes: value }];
    const normalized = normalizeStages(stages as never, f.h.ports.roleLookup) as { error?: string; violations?: { field: string }[] };
    expect(normalized.error).toContain("cloudLimitMinutes");
    expect(normalized.violations?.map(violation => violation.field)).toContain("stages[0].cloudLimitMinutes");
    const overridden = await override(f, value as number);
    expect(overridden).toMatchObject({ status: 400, error: expect.stringContaining("cloudLimitMinutes") });
    const added = await patchPipeline(lane().id, { action: "add-stage", stage: { ...claudeReader, id: "second", cloudLimitMinutes: value } as never }, f.h.ports);
    expect(added.error).toContain("cloudLimitMinutes");
  }
  expect(lane().stages).toHaveLength(1);
  expect(lane().stages[0]!.cloudLimitMinutes).toBeUndefined();
  for (const value of [10, 1440]) {
    expect((await override(f, value)).error).toBeUndefined();
    expect(lane().stages[0]!.cloudLimitMinutes).toBe(value);
  }
  expect((await patchPipeline(lane().id, { action: "add-stage", stage: { ...claudeReader, id: "second", cloudLimitMinutes: 60 } }, f.h.ports)).error).toBeUndefined();
  expect(lane().stages.map(item => item.cloudLimitMinutes)).toEqual([1440, 60]);
});

test("a local stage keeps the field and ignores it", () => {
  const normalized = normalizeStages([{ id: "local", kind: "run", role: { roleId: "reviewer" }, prompt: "Review.", next: null, cloudLimitMinutes: 60 }] as never, pipelineRoleLookup) as { error?: string; stages?: { cloudLimitMinutes?: number | null; runtime?: string }[] };
  expect(normalized.error).toBeUndefined();
  expect(normalized.stages![0]).toMatchObject({ cloudLimitMinutes: 60 });
  expect(normalized.stages![0]!.runtime).toBeUndefined();
});

test("the stage digest changes only when the limit is set", async () => {
  await fixture({ stages: [claudeReader] });
  const stored = lane().stages[0]!;
  expect(stageDigestInput(stored)).not.toContain("cloudLimitMinutes");
  expect(stageDigest({ ...stored, cloudLimitMinutes: null })).toBe(stageDigest(stored));
  expect(stageDigest({ ...stored, cloudLimitMinutes: 240 })).not.toBe(stageDigest(stored));
  expect(stageDigest({ ...stored, cloudLimitMinutes: 60 })).not.toBe(stageDigest({ ...stored, cloudLimitMinutes: 90 }));
});
