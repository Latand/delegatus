import { spyOn } from "bun:test";
import { accountManager } from "@/lib/accounts/manager";
import { claudeCloudTaskDemandPorts, queueClaudeCloudTasks, settleClaudeCloudTaskDemands } from "@/lib/projects/claudeCloudTaskDemand";
import { prepareClaudeCloudTask } from "@/lib/projects/claudeCloudTasks";
import { expect, test, harness, create, loadPipelines, savePipelines, tickPipelines, patchPipeline, path, realProvisioningRepo, fs } from "./engine.fixture";
import { normalizeStages } from "./engine";
import { pipelineRoleLookup } from "./roles";
import { createHash } from "node:crypto";
import { pipelineRevision, withPipelineMutation } from "./store";
import { spawnSync } from "node:child_process";
import { settlePipelineControllerJobs } from "./controllerJobs";
import { createClaudeCloudTaskProvider, createClaudeCloudStageClient } from "./cloudClaudeClient";
import { fakeClaudeCloud } from "./claudeCloud.fixture";
import { ActivityStore, activityStorePath } from "@/lib/activity/store";
import { stateLockWaitsInFlight } from "@/lib/state/lockWait";
import { resetProjectSettingsForTests, setClaudeCloudTaskFor, setClaudeCloudTasks } from "@/lib/projects/settings";
import { cloudStageRunning } from "@/components/kanban/stageIdentity";
import { HostedCloudError } from "./cloudHostedErrors";
import type { CloudSubmissionRecovery } from "./cloudStage";
import * as recoveryStore from "./cloudSubmissionRecovery";
import * as pipelineStore from "./store";
import { injectStateWriteFaultForTests, stateWriteFaultsLeftForTests } from "@/lib/state/sqliteStateStore";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import type { PipelineStageInput } from "./types";

const reviewer: PipelineStageInput = { id: "review", kind: "run", runtime: "claude-cloud", role: { roleId: "reviewer" },
  engine: "claude", model: "opus", effort: "high", prompt: "Review {{task}}. {{prev.output}}", next: null };
const lane = () => loadPipelines()[0]!;
const attempt = () => lane().runs[0]!.attempts.at(-1)!;
const advancing = () => ["provisioning", "running"].includes(lane().state);
let fixtureSequence = 0;

async function fixture(options: Parameters<typeof fakeClaudeCloud>[0] & { stages?: PipelineStageInput[]; repoDir?: string; taskBinding?: boolean } = {}) {
  await settlePipelineControllerJobs();
  resetProjectSettingsForTests();
  const h = harness();
  let clock = Date.UTC(2026, 10, 1);
  h.ports.now = () => new Date(clock).toISOString();
  h.advanceWallClock = milliseconds => { clock += milliseconds; };
  h.ports.resolveProjectSpawn = (engine, request) => ({ kind: "available", account: { engine, accountId: request.requestedId ?? "account-a", kind: "managed",
    home: path.resolve("fixture-account"), transcriptRoot: path.resolve("fixture-account"), env: { NODE_ENV: "test" } } });
  const fake = fakeClaudeCloud(options);
  h.ports.claudeCloudClient = createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: () => {} });
  await create(h.ports, (options.stages ?? [reviewer]) as never, { publication: "remote-branch", ...(options.repoDir ? { repoDir: options.repoDir } : {}) });
  const record = lane();
  record.project = `claude-cloud-fixture-${++fixtureSequence}`;
  record.inputContext = { handoffDigest: "Preserve the accepted scope." };
  record.delivery!.target.remote = "https://github.com/sample/project.git";
  record.baseBranch = "main";
  savePipelines([record]);
  expect(setClaudeCloudTasks(record.project, options.taskBinding === false ? [] : [{ accountId: "account-a", taskId: "task-1" }])).toBe(true);
  return { h, fake };
}

async function step(h: ReturnType<typeof harness>) {
  await tickPipelines([], h.ports);
  await settlePipelineControllerJobs();
}

test("a Claude cloud reviewer runs as one session on the account's login and settles through the shared verdict path", async () => {
  const { h, fake } = await fixture();
  try {
    for (let i = 0; i < 10 && !attempt()?.verdict; i++) await step(h);
    expect(lane().stages[0]!.runtime).toBe("claude-cloud");
    expect(attempt().definition?.runtime).toBe("claude-cloud");
    expect(fake.runCalls()).toBe(1);
    expect(h.spawnInputs).toHaveLength(0);
    expect(attempt().executionRuntime).toBe("cloud");
    expect(attempt().cloud).toMatchObject({ taskId: fake.sessionId, taskUrl: "https://claude.ai/code/session_fixture0001", environmentId: "task-1", accountId: "account-a", model: "claude-opus-5-5" });
    expect(attempt().cloud?.thread?.threadId).toBe(fake.sessionId);
    expect(attempt().verdict).toMatchObject({ status: "pass", findings: [] });
    expect(attempt().output).toBe("All checked.");
    const assignment = fake.sent.filter(text => text.startsWith("Input part")).join("");
    expect(assignment).toContain("Preserve the accepted scope.");
    expect(assignment).toContain(lane().branch);
    /* The run call carries a header only: the brief goes as the account's own follow-ups. */
    expect(JSON.stringify(fake.calls.find(call => call.path.endsWith("/run"))!.body)).not.toContain("Preserve the accepted scope.");
  } finally { fake.stop(); }
});

test("a write-capable GitHub connection is never queried and the stage completes in the cloud", async () => {
  const { h, fake } = await fixture();
  const client = h.ports.claudeCloudClient!;
  // Any GitHub permission request would succeed; cloud admission must never depend on it.
  const githubCalls: string[] = [];
  h.ports.claudeCloudClient = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async (target, init) => {
    const url = new URL(typeof target === "string" || target instanceof URL ? target : target.url);
    if (url.origin === "https://api.github.com") {
      githubCalls.push(url.pathname);
      return Response.json({ permissions: { pull: true, push: true, admin: false } });
    }
    return fake.dependencies.fetch!(target, init);
  }) as typeof fetch });
  try {
    for (let i = 0; i < 10 && !attempt()?.verdict; i++) await step(h);
    expect(attempt().verdict).toMatchObject({ status: "pass", findings: [] });
    expect(attempt().executionRuntime).toBe("cloud");
    expect(attempt().cloud?.fallback).toBeUndefined();
    expect(h.spawnInputs).toHaveLength(0);
    expect(fake.runCalls()).toBe(1);
    expect(githubCalls).toEqual([]);
  } finally { h.ports.claudeCloudClient = client; fake.stop(); }
});

test("the session receipt survives a real process restart and the session completes without a second run", async () => {
  const { h, fake } = await fixture({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  try {
    for (let i = 0; i < 6 && !attempt()?.cloud?.taskId; i++) await step(h);
    expect(attempt().cloud?.phase).toBe("polling");
    const thread = attempt().cloud!.thread!;
    const child = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id], {
      env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout).thread).toEqual(thread);
    fake.assistant(fake.sessionId, [{ type: "text", text: `Receipt ${thread.turnId}\nDone.\n\n\`\`\`json\n{"status":"fail","findings":["P1 — a defect"]}\n\`\`\`` }]);
    fake.endTurn(fake.sessionId, "last");
    for (let i = 0; i < 4 && !attempt().verdict; i++) { h.advanceWallClock(30_000); await step(h); }
    expect(attempt().verdict).toMatchObject({ status: "fail" });
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent.filter(text => text.startsWith("Input part"))).toHaveLength(1);
  } finally { fake.stop(); }
});

test.each([
  ["a pass", '{"status":"pass","findings":[]}'],
  ["a fail with object findings", '{"status":"fail","findings":[{"severity":"P1","file":"src/a.ts","line":12,"summary":"a defect"}]}'],
])("%s given without the receipt an earlier note carried falls back with that cause, never as a verdict", async (_name, payload) => {
  const { h, fake } = await fixture({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last", message: { role: "user", content: text } });
    fake.assistant(id, [{ type: "text", text: `Receipt ${/token ([a-f0-9]+),/.exec(text)![1]}\nReading the change.` }]);
    fake.assistant(id, [{ type: "text", text: `All checked.\n\n\`\`\`json\n${payload}\n\`\`\`` }]);
    fake.endTurn(id, "last");
    return { state: "queued" };
  } });
  try {
    for (let i = 0; i < 10 && !h.spawnInputs.length && advancing(); i++) { h.advanceWallClock(30_000); await step(h); }
    expect(attempt().cloud?.fallback?.reason).toContain("without the receipt of the last input part");
    expect(attempt().cloud?.result).toBeUndefined();
    expect(attempt().verdict ?? null).toBeNull();
    expect(h.spawnInputs).toHaveLength(1);
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test.each([
  ["missing binding", { taskBinding: false }],
  ["connector on the task", { task: { enabled: false, mcp_connections: [{ name: "connector" }], job_config: { ccr: { session_context: { sources: [{ git_repository: { url: "https://github.com/sample/project" } }] } } } } }],
])("admission prepares %s and executes in Claude Cloud", async (_name, options) => {
  const { h, fake } = await fixture(options as never);
  try {
    for (let i = 0; i < 10 && advancing(); i++) { h.advanceWallClock(30_000); await step(h); }
    expect(fake.runCalls()).toBe(1);
    expect(h.spawnInputs).toHaveLength(0);
    expect(attempt().verdict).toMatchObject({ status: "pass" });
  } finally { fake.stop(); }
});

test("every unavailable account names its human step; fallback starts once and survives restart", async () => {
  const { h, fake } = await fixture({ taskBinding: false, githubConnected: false });
  const resolve = h.ports.resolveProjectSpawn!;
  h.ports.resolveProjectSpawn = (engine, request) => {
    const accountId = request.requestedId ?? ["account-a", "account-b"].find(id => !request.unavailableIds?.includes(id));
    return accountId ? resolve(engine, { ...request, requestedId: accountId }) : { kind: "unavailable", allowedAccountIds: ["account-a", "account-b"] };
  };
  try {
    for (let i = 0; i < 8 && !h.spawnInputs.length; i++) await step(h);
    expect(fake.runCalls()).toBe(0);
    expect(h.spawnInputs).toHaveLength(1);
    expect(attempt().executionRuntime).toBe("cloud-then-local");
    expect(attempt().cloud?.fallback?.reason).toContain("Account account-a: GitHub is not connected");
    expect(attempt().cloud?.fallback?.reason).toContain("Account account-b: GitHub is not connected");
    expect(attempt().cloud?.fallback?.reason).toContain("https://claude.ai/connect-github");
    const restarted = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id], {
      env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
    expect(restarted.status).toBe(0);
    expect(JSON.parse(restarted.stdout).fallback).toEqual(attempt().cloud?.fallback);
    await step(h); await step(h);
    expect(h.spawnInputs).toHaveLength(1);
  } finally { fake.stop(); }
});

test("binding account B while account A submits keeps A’s cloud execution authority", async () => {
  let entered!: () => void, release!: () => void;
  const submitted = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const { h, fake } = await fixture({ beforeRun: async () => { entered(); await blocked; } });
  const progress = (async () => { for (let i = 0; i < 10 && advancing(); i++) { h.advanceWallClock(30_000); await step(h); } })();
  try {
    await Promise.race([submitted, progress.then(() => { throw new Error("submission never started"); })]);
    expect(attempt().cloud?.phase).toBe("submitting");
    expect(setClaudeCloudTaskFor(lane().project, "account-b", "task-b", null)).toBe("task-b");
    release(); await progress;
    expect(fake.runCalls()).toBe(1);
    expect(h.spawnInputs).toHaveLength(0);
    expect(attempt().verdict).toMatchObject({ status: "pass" });
  } finally { release(); await progress; fake.stop(); }
});

test.each([
  ["refused run", () => new Response("{}", { status: 404 }), "missing, paused or turned off"],
  ["start limit", () => new Response("{}", { status: 429 }), "start limit"],
])("a %s keeps its cause and falls back once with one run call", async (_name, runAnswer, cause) => {
  const { h, fake } = await fixture({ runAnswer });
  try {
    for (let i = 0; i < 6 && !h.spawnInputs.length; i++) await step(h);
    expect(fake.runCalls()).toBe(1);
    expect(h.spawnInputs).toHaveLength(1);
    expect(attempt().cloud?.fallback?.reason).toContain(cause);
  } finally { fake.stop(); }
});

test("a completed turn whose stage then fails keeps the record that it completed", async () => {
  const { h, fake } = await fixture();
  try {
    for (let i = 0; i < 6 && !attempt()?.cloud?.taskId; i++) await step(h);
    const exec = h.ports.exec;
    h.ports.exec = async (command, args, ...rest) => args[0] === "ls-remote"
      ? { code: 0, stdout: `${"f".repeat(40)}\t${args.at(-1)}\n`, stderr: "" } : exec(command, args, ...rest);
    for (let i = 0; i < 8 && attempt().state !== "failed"; i++) { h.advanceWallClock(30_000); await step(h); }
    expect(attempt().error).toContain("reviewed head moved");
    /* The conversation reads this: the turn ended, whatever the stage did next. */
    expect(attempt().cloud?.observed?.state).toBe("completed");
    expect(attempt().cloud?.failureConfirmed).toBeUndefined();
  } finally { fake.stop(); }
});

test("an unknown run outcome keeps custody: no second run, no local start", async () => {
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }) });
  try {
    for (let i = 0; i < 6 && advancing(); i++) await step(h);
    expect(fake.runCalls()).toBe(1);
    expect(h.spawnInputs).toHaveLength(0);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud?.submissionUnresolved).toBe(true);
    expect(attempt().cloud?.error ?? attempt().error ?? "").toContain("Claude Cloud run outcome is unknown");
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toContain("Claude Cloud submission outcome unknown");
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("a failed submission stops reading as cloud work before recovery, on the record the engine writes", async () => {
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }) });
  try {
    for (let i = 0; i < 6 && !attempt()?.cloud?.error; i++) await step(h);
    expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null, submissionUnresolved: true });
    expect(attempt().cloud?.submissionRecovery).toBeUndefined();
    expect(cloudStageRunning(lane())).toBe(false);
  } finally { fake.stop(); }
});

test("a dispatch that follows a retried outage reads as cloud work while it is being sent", async () => {
  let entered!: () => void, release!: () => void;
  const submitted = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const { h, fake } = await fixture({ beforeRun: async () => { entered(); await blocked; } });
  const resolve = h.ports.resolveProjectSpawn!;
  let outages = 0;
  /* The first round fails before anything is sent, so the engine keeps the attempt reserved and records why. */
  h.ports.resolveProjectSpawn = (engine, request) => {
    if (attempt()?.cloud?.phase === "reserved" && !outages++) throw new HostedCloudError("account service is away", "unavailable");
    return resolve(engine, request);
  };
  let recorded: string | undefined;
  const progress = (async () => {
    for (let i = 0; i < 10 && advancing(); i++) { h.advanceWallClock(30_000); await step(h); recorded ??= attempt()?.cloud?.error; }
  })();
  try {
    await Promise.race([submitted, progress.then(() => { throw new Error("submission never started"); })]);
    expect(recorded).toContain("account service is away");
    expect(attempt().cloud?.phase).toBe("submitting");
    expect(attempt().cloud?.error).toBeUndefined();
    expect(cloudStageRunning(lane())).toBe(true);
    release(); await progress;
    expect(fake.runCalls()).toBe(1);
  } finally { release(); await progress; fake.stop(); }
});

test("completed Claude turn is not cloud work while final-message retrieval retries", async () => {
  const { h, fake } = await fixture();
  try {
    for (let i = 0; i < 6 && !attempt()?.cloud?.taskId; i++) await step(h);
    expect(attempt().cloud?.phase).toBe("polling");
    const client = h.ports.claudeCloudClient!;
    let reads = 0;
    client.poll = async () => ({ state: "completed", model: null });
    client.readFinalMessage = async () => { reads++; throw new HostedCloudError("Claude Cloud read answered 503", "unavailable"); };
    h.advanceWallClock(30_000); await step(h);
    expect(reads).toBe(1);
    expect(attempt().cloud).toMatchObject({ phase: "polling", failures: 1 });
    expect(cloudStageRunning(lane())).toBe(false);
    /* A later answer that the session is at work again counts it again. */
    client.poll = async () => ({ state: "pending", model: null });
    h.advanceWallClock(30_000); await step(h);
    expect(attempt().cloud?.phase).toBe("polling");
    expect(cloudStageRunning(lane())).toBe(true);
  } finally { fake.stop(); }
});

test("a read that cannot bind the model confirms nothing and retains the receipt", async () => {
  const { h, fake } = await fixture({ stages: [{ ...reviewer, model: "sonnet" }], task: { enabled: true, job_config: { ccr: { session_context: { sources: [{ git_repository: { url: "https://github.com/sample/project" } }] } } } } });
  try {
    for (let i = 0; i < 8 && advancing(); i++) await step(h);
    expect(attempt().error).toContain("differs from the explicit stage model");
    expect(attempt().cloud?.taskId).toBe(fake.sessionId);
    expect(h.spawnInputs).toHaveLength(0);
  } finally { fake.stop(); }
});

test("runtime and engine must agree, and each role the runtime allows normalizes with its bound model", async () => {
  const refused = normalizeStages([{ ...reviewer, engine: "codex", model: "gpt-6.1-sol" }] as never, pipelineRoleLookup);
  expect(JSON.stringify(refused)).toContain("claude-cloud requires a Claude reviewer");
  for (const [roleId, extra] of [["reviewer", {}], ["verifier", {}], ["architect", {}], ["builder", { access: "read-write" }]] as const) {
    const answer = normalizeStages([{ id: "stage", kind: "run", runtime: "claude-cloud", role: { roleId }, engine: "claude", model: "opus", effort: "high", prompt: "Work.", next: null, ...extra }] as never, pipelineRoleLookup);
    expect((answer as { error?: string }).error, JSON.stringify(answer)).toBeUndefined();
    const stage = (answer as { stages: Array<{ runtime?: string; model?: string; effectiveRole: { engine: string; model: string } }> }).stages[0]!;
    expect(stage.effectiveRole.engine).toBe("claude");
    expect(stage.runtime).toBe("claude-cloud");
    expect(stage.model).toBe(stage.effectiveRole.model);
  }
  /* A stage naming no model binds its role's: this is a request an agent writes first. */
  const preset = normalizeStages([{ id: "design", kind: "run", runtime: "claude-cloud", role: { roleId: "architect" }, prompt: "Design.", next: null }] as never, pipelineRoleLookup) as { stages: Array<{ model?: string; effectiveRole: { engine: string; model: string } }> };
  expect(preset.stages[0]!.effectiveRole.engine).toBe("claude");
  expect(preset.stages[0]!.model).toBe(preset.stages[0]!.effectiveRole.model);
});

test("a Claude cloud builder's diff lands on the lane branch through hooks and publication", async () => {
  const native = await realProvisioningRepo("claude-cloud-builder");
  try {
    const { repo, root, git, realExec } = native;
    fs.writeFileSync(path.join(repo, "existing.txt"), "before\n");
    await git(repo, "add", "."); await git(repo, "commit", "-m", "base");
    const origin = path.join(root, "origin.git");
    await git(root, "init", "--bare", "--initial-branch=main", origin);
    await git(repo, "remote", "add", "origin", origin); await git(repo, "push", "origin", "main");
    const patch = ["diff --git a/existing.txt b/existing.txt", "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-before", "+after", ""].join("\n");
    const { h, fake } = await fixture({ exportDiff: patch, repoDir: repo, stages: [{ id: "build", kind: "run", runtime: "claude-cloud", role: { roleId: "builder" }, engine: "claude", model: "opus", effort: "high", access: "read-write", prompt: "Implement {{task}}", next: null }] });
    try {
      h.ports.exec = realExec;
      const { realProvisionExec } = await import("./git"); h.ports.provisionExec = realProvisionExec;
      const record = lane();
      /* The session reads the repository from its task; the lane still publishes to the local bare origin. */
      const execute = h.ports.exec;
      h.ports.exec = async (command, args, cwd, env, options) => execute(command, args.map(arg => arg === "https://github.com/sample/project.git" ? origin : arg), cwd, env, options);
      const hook = path.join(repo, ".git", "hooks", "pre-commit"), ran = path.join(root, "hook-ran");
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, `#!/bin/sh\nprintf hook >> "${ran}"\n`, { mode: 0o755 });
      for (let i = 0; i < 16 && advancing(); i++) { h.advanceWallClock(30_000); await step(h); }
      expect(fake.runCalls()).toBe(1);
      expect(h.spawnInputs).toHaveLength(0);
      expect(attempt().cloud?.patch?.applied).toBe(true);
      expect(fs.existsSync(ran)).toBe(true);
      expect(fs.readFileSync(path.join(lane().worktreeDir, "existing.txt"), "utf8")).toBe("after\n");
      expect(lane().lastPassedCommit).not.toBe(record.lastPassedCommit);
      expect(await git(repo, "ls-remote", "--heads", origin, `refs/heads/${lane().branch}`)).toStartWith(lane().lastPassedCommit);
    } finally { fake.stop(); }
  } finally { await settlePipelineControllerJobs(); fs.rmSync(native.root, { recursive: true, force: true }); }
}, 30_000);


test("an exhausted Claude pool still prepares every allowed account before quota selection", async () => {
  const { h, fake } = await fixture({ taskBinding: false });
  const resolve = h.ports.resolveProjectSpawn!;
  h.ports.resolveProjectSpawn = (engine, request) => request.requestedId
    ? resolve(engine, request) : { kind: "exhausted", resetsAt: null, allowedAccountIds: ["account-a", "account-b"] };
  const accounts = ["account-a", "account-b", "account-denied"].map(id => ({ id, label: id, home: path.resolve("fixture-account"), projectsDir: path.resolve("fixture-account"), kind: "managed" as const, authPresent: true, createdAt: 0 }));
  const requests: boolean[] = [], prepared: string[] = [];
  const manager = spyOn(accountManager, "resolveProjectSpawn").mockImplementation((engine, request) => {
    expect(engine).toBe("claude");
    requests.push(request.requireCapacity!);
    return resolve("claude", request);
  });
  let demands = 0;
  h.ports.claudeCloudClient = createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: (project, current) => {
    demands++;
    queueClaudeCloudTasks(project, undefined, current, {
      ...claudeCloudTaskDemandPorts(), accounts: () => accounts, allowed: (_project, _engine, id) => id !== "account-denied", remote: () => null,
      prepare: async input => { prepared.push(input.account.accountId); return prepareClaudeCloudTask(input, createClaudeCloudTaskProvider(fake.dependencies)); },
    }, "sample/project");
  } });
  try {
    for (let i = 0; i < 6; i++) await step(h);
    await settleClaudeCloudTaskDemands();
    expect(demands).toBe(1);
    expect(prepared).toEqual(["account-a", "account-b"]);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(capacity => capacity === false)).toBe(true);
    const { claudeCloudTasks } = await import("@/lib/projects/settings");
    expect(claudeCloudTasks(lane().project).map(row => row.accountId)).toEqual(["account-a", "account-b"]);
    expect(fake.runCalls()).toBe(0);
  } finally { await settleClaudeCloudTaskDemands(); manager.mockRestore(); fake.stop(); }
});


/** The session accepted every part, then the controller lost the final submit reply. */
async function interruptedSubmission() {
  const result = await fixture();
  for (let i = 0; i < 6 && !attempt()?.cloud?.taskId; i++) await step(result.h);
  const record = lane(), cloud = record.runs[0]!.attempts.at(-1)!.cloud!;
  const nonce = /nonce ([a-f0-9]+)/.exec(String(result.fake.calls.find(call => call.path.endsWith("/run"))!.body!.text))![1]!;
  const token = /token ([a-f0-9]+),/.exec(result.fake.sent.at(-1)!)![1]!;
  Object.assign(cloud, { phase: "submitting", taskId: null, taskUrl: null, submissionUnresolved: true,
    claudeSubmission: { nonce, startedAt: Date.UTC(2026, 10, 1), sessionId: result.fake.sessionId,
      sent: result.fake.sent.map(text => createHash("sha256").update(text).digest("hex")), lastToken: token, complete: true } });
  delete cloud.thread;
  savePipelines([record]);
  return result;
}

test("the journal the controller writes is finished after an interruption with the bytes it began with", async () => {
  const { h, fake } = await fixture();
  try {
    for (let i = 0; i < 6 && !attempt()?.cloud?.taskId; i++) await step(h);
    const record = lane(), cloud = record.runs[0]!.attempts.at(-1)!.cloud!, journal = cloud.claudeSubmission!;
    expect(journal.format).toBe(2);
    expect(journal.sent).toHaveLength(3);
    const delivered = [...fake.sent];
    delete journal.lastToken; delete journal.complete; delete cloud.thread;
    Object.assign(journal, { sent: journal.sent.slice(0, 2) });
    Object.assign(cloud, { phase: "submitting", taskId: null, taskUrl: null, submissionUnresolved: true });
    savePipelines([record]);
    for (let i = 0; i < 6 && !attempt().cloud?.taskId; i++) await step(h);
    expect(attempt().cloud?.submissionRecovery?.state).toBe("found");
    expect(fake.sent).toEqual([...delivered, delivered[2]!]);
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("an interrupted Claude submission adopts its bound session after restart without sending again", async () => {
  const { h, fake } = await interruptedSubmission();
  try {
    const restarted = restartCloud("claude-recovery-found", h);
    expect(restarted.status).toBe(0);
    expect(JSON.parse(restarted.stdout)).toMatchObject({ recoveries: 1, cloud: { phase: "polling", submissionRecovery: { state: "found" } } });
    for (let i = 0; i < 6 && !attempt().verdict; i++) await step(h);
    expect(attempt().verdict).toMatchObject({ status: "pass" });
    expect(attempt().cloud?.taskId).toBe(fake.sessionId);
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
    expect(h.spawnInputs).toHaveLength(0);
  } finally { fake.stop(); }
});

test("an unresolved Claude submission permits an explicit local override and fences the orphan result", async () => {
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }) });
  try {
    for (let i = 0; i < 8 && advancing(); i++) await step(h);
    expect(lane().state).toBe("needs_decision");
    expect((await patchPipeline(lane().id, { action: "override-stage", stageId: "review", runtime: "local" }, h.ports)).error).toBeUndefined();
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    for (let i = 0; i < 6 && !h.spawnInputs.length; i++) await step(h);
    expect(h.spawnInputs).toHaveLength(1);
    expect(attempt().n).toBe(2);
    expect(attempt().definition?.runtime).toBe("local");
    await step(h);
    expect(fake.runCalls()).toBe(1);
    expect(attempt().cloud).toBeUndefined();
  } finally { fake.stop(); }
});

test("resolve-decision records the decision to relinquish unknown Claude custody and retry then works", async () => {
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }) });
  try {
    for (let i = 0; i < 8 && advancing(); i++) await step(h);
    const request = { action: "resolve-decision" as const, clientRequestId: "resolve-cloud-unknown", answer: "Continue after checking remote execution; accept duplicate execution risk.",
      expectedStageId: "review", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) };
    const resolved = await patchPipeline(lane().id, request, h.ports);
    expect(resolved.error).toBeUndefined();
    expect(lane().decisionAnswers?.at(-1)).toMatchObject({ answer: request.answer, actor: { kind: "operator" }, attempt: 1 });
    expect((await patchPipeline(lane().id, request, h.ports)).replayed).toBe(true);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});


function restartCloud(mode: string, h: ReturnType<typeof harness>) {
  return spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id, mode, h.ports.now()], {
    env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8", timeout: 15_000 });
}

test("a process restart during reconciliation spends its sole recovery admission and can be resolved after another restart", async () => {
  const { h, fake } = await interruptedSubmission();
  try {
    const interrupted = restartCloud("claude-recovery-interrupt", h);
    expect(interrupted.status, interrupted.stderr).toBe(0);
    expect(attempt().cloud?.submissionRecovery?.state).toBe("running");
    const restarted = restartCloud("claude-recovery-found", h);
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(JSON.parse(restarted.stdout)).toMatchObject({ recoveries: 0, state: "needs_decision", cloud: { submissionRecovery: { state: "unknown" } } });
    const resolved = await patchPipeline(lane().id, { action: "resolve-decision", clientRequestId: "release-after-restart", answer: "Remote work was checked; continue despite the possible orphan.",
      expectedStageId: "review", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) }, h.ports);
    expect(resolved.error).toBeUndefined();
    const after = restartCloud("claude-recovery-found", h);
    expect(after.status).toBe(0);
    expect(JSON.parse(after.stdout)).toMatchObject({ recoveries: 0, cloud: { submissionAbandoned: { reason: "Remote work was checked; continue despite the possible orphan." } } });
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("proven absence survives restart and permits ordinary retry without a resolution", async () => {
  const { h, fake } = await interruptedSubmission();
  try {
    const absent = restartCloud("claude-recovery-absent", h);
    expect(absent.status, absent.stderr).toBe(0);
    expect(JSON.parse(absent.stdout)).toMatchObject({ recoveries: 1, cloud: { phase: "failed", submissionUnresolved: false, submissionRecovery: { state: "absent" } } });
    await step(h);
    expect(lane().state).toBe("needs_decision");
    const after = restartCloud("claude-recovery-found", h);
    expect(after.status).toBe(0);
    expect(JSON.parse(after.stdout).recoveries).toBe(0);
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    expect(fake.runCalls()).toBe(1);
    await step(h);
    expect(attempt().n).toBe(2);
    expect(lane().runs[0]!.attempts[0]!.cloud?.submissionRecovery?.state).toBe("absent");
  } finally { fake.stop(); }
});

test("a stranger cannot resolve unknown Claude custody or replay another actor's answer", async () => {
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }) });
  try {
    for (let i = 0; i < 8 && advancing(); i++) await step(h);
    const request = { action: "resolve-decision" as const, clientRequestId: "authorized-cloud-release", answer: "Checked the remote run and accepted the risk.",
      expectedStageId: "review", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) };
    const stranger = { kind: "agent" as const, conversationId: "unrelated-conversation", role: "seat" };
    const before = pipelineRevision(lane());
    expect((await patchPipeline(lane().id, request, h.ports, stranger)).status).toBe(403);
    expect(pipelineRevision(lane())).toBe(before);
    expect((await patchPipeline(lane().id, { ...request, expectedRevision: "b".repeat(64) }, h.ports)).status).toBe(409);
    expect((await patchPipeline(lane().id, request, h.ports)).error).toBeUndefined();
    expect((await patchPipeline(lane().id, request, h.ports, stranger)).status).toBe(403);
    expect((await patchPipeline(lane().id, { ...request, answer: "Changed reason" }, h.ports)).status).toBe(409);
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});


test.each(["cloud-lane-creator", "cloud-lane-seat"])("the MCP action resolves unknown custody for %s with a server actor and replays its receipt", async caller => {
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }) });
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
  try {
    for (let i = 0; i < 8 && advancing(); i++) await step(h);
    const record = lane(); record.srcConversationId = "cloud-lane-creator"; savePipelines([record]);
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
    expect(beginOrchestratorSeatIntent({ project: record.project, clientRequestId: "cloud-seat-intent", mode: "spawn", mandate: "Coordinate this fixture", now: h.ports.now() }).kind).toBe("begun");
    expect(completeOrchestratorSeatIntent({ project: record.project, clientRequestId: "cloud-seat-intent", conversationId: "cloud-lane-seat", path: null, now: h.ports.now() }).kind).toBe("activated");
    const dependencies: Partial<import("@/lib/mcp/bindings").ViewerMcpDomainDependencies> = {
      readPipelineRecord: () => lane(),
      callerAttribution: () => ({ kind: "manager", conversationId: caller, role: "orchestrator" }),
      patchPipeline: (id, request, _ports, actor) => patchPipeline(id, request, h.ports, actor),
    };
    const service = createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies as import("@/lib/mcp/bindings").ViewerMcpDomainDependencies), new MemoryMcpReceiptStore());
    const args = { pipelineId: lane().id, action: "resolve-decision", clientRequestId: "mcp-cloud-custody", answer: "Remote execution was checked; accept the possible duplicate.",
      expectedStageId: "review", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) };
    expect(await service.callTool("pipeline_action", args)).toMatchObject({ ok: true });
    expect(lane().decisionAnswers?.at(-1)?.actor).toMatchObject({ kind: "agent", conversationId: caller });
    expect(await service.callTool("pipeline_action", args)).toMatchObject({ ok: true, replayed: true });
    expect(lane().decisionAnswers).toHaveLength(1);
    expect(await service.callTool("pipeline_action", { ...args, answer: "Changed reason" })).toMatchObject({ ok: false, code: "idempotency_conflict" });
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("a delayed cloud submit reply is fenced after a local retry starts", async () => {
  let entered!: () => void, release!: () => void;
  const submitting = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const { h, fake } = await fixture({ beforeRun: async () => { entered(); await blocked; } });
  const progress = (async () => { for (let i = 0; i < 6 && !attempt()?.cloud?.taskId; i++) await step(h); })();
  try {
    await Promise.race([submitting, progress.then(() => { throw new Error("run never dispatched"); })]);
    const record = lane(); record.state = "needs_decision"; record.stateDetail = "Claude Cloud submission interrupted";
    const old = record.runs[0]!.attempts[0]!;
    old.state = "failed"; old.completedAt = h.ports.now(); old.error = record.stateDetail;
    old.cloud!.phase = "failed"; old.cloud!.error = record.stateDetail;
    savePipelines([record]);
    expect((await patchPipeline(lane().id, { action: "override-stage", stageId: "review", runtime: "local" }, h.ports)).error).toBeUndefined();
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    await tickPipelines([], h.ports);
    expect(h.spawnInputs).toHaveLength(1);
    const acceptedHead = lane().lastPassedCommit;
    release(); await progress;
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(0);
    expect(attempt().n).toBe(2);
    expect(attempt().cloud).toBeUndefined();
    expect(lane().runs[0]!.attempts[0]!.cloud?.submissionAbandoned).toBeDefined();
    expect(lane().lastPassedCommit).toBe(acceptedHead);
  } finally { release(); await progress; fake.stop(); }
});


test("a retained interrupted submission without a nonce records unknown and can be resolved", async () => {
  const { h, fake } = await interruptedSubmission();
  try {
    const record = lane(); delete record.runs[0]!.attempts[0]!.cloud!.claudeSubmission; savePipelines([record]);
    for (let i = 0; i < 4 && advancing(); i++) await step(h);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud?.submissionRecovery?.state).toBe("unknown");
    expect(attempt().error).toContain("no saved nonce");
    expect((await patchPipeline(lane().id, { action: "resolve-decision", clientRequestId: "legacy-cloud-release", answer: "Checked the old submission and accepted its unknown outcome.",
      expectedStageId: "review", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) }, h.ports)).error).toBeUndefined();
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("a submission saved in a later format leaves the lane readable and only itself unresolved", async () => {
  const { h, fake } = await interruptedSubmission();
  try {
    const record = lane(); record.runs[0]!.attempts[0]!.cloud!.claudeSubmission!.format = 3; savePipelines([record]);
    /* A new controller process reads the whole record back. */
    const reread = restartCloud("read", h);
    expect(reread.status, reread.stderr).toBe(0);
    expect(JSON.parse(reread.stdout).claudeSubmission).toEqual(attempt().cloud!.claudeSubmission);
    const calls = fake.calls.length;
    for (let i = 0; i < 4 && advancing(); i++) await step(h);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().error).toContain("format this version does not know");
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true, submissionRecovery: { state: "unknown" }, claudeSubmission: { format: 3 } });
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeDefined();
    await step(h);
    expect(fake.calls).toHaveLength(calls);
    expect(fake.sent).toHaveLength(3);
    expect(h.spawnInputs).toHaveLength(0);
    expect((await patchPipeline(lane().id, { action: "resolve-decision", clientRequestId: "later-format-release", answer: "Checked the later version's submission and accepted its unknown outcome.",
      expectedStageId: "review", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) }, h.ports)).error).toBeUndefined();
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    for (let i = 0; i < 10 && !attempt().verdict; i++) await step(h);
    expect(attempt()).toMatchObject({ n: 2, verdict: { status: "pass" }, cloud: { claudeSubmission: { format: 2 } } });
  } finally { fake.stop(); }
});

test.each(["expired deadline", "changed task binding"])("interrupted custody recovers its original session despite %s", async change => {
  const { h, fake } = await interruptedSubmission();
  try {
    if (change === "expired deadline") {
      const record = lane(); record.runs[0]!.attempts[0]!.cloud!.deadlineAt = "2026-10-31T23:59:59.000Z"; savePipelines([record]);
    } else expect(setClaudeCloudTaskFor(lane().project, "account-a", "task-replacement", "task-1")).toBe("task-replacement");
    for (let i = 0; i < 6 && !attempt().verdict; i++) await step(h);
    expect(attempt().verdict?.status).toBe("pass");
    expect(attempt().cloud?.environmentId).toBe("task-1");
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
    expect(h.spawnInputs).toHaveLength(0);
  } finally { fake.stop(); }
});

/** Another writer holds the pipeline store, as happens on a busy install: the
 * controller's zero-wait writes are refused until it lets go. */
function holdStore() {
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const held = withPipelineMutation(async () => { await released; });
  return async () => { release(); await held; };
}

/** The first run got no answer, so the journal holds no session and no input. */
async function unansweredRun(options: Parameters<typeof fixture>[0] = {}) {
  const result = await fixture({ runAnswer: () => new Response("{}", { status: 503 }), ...options });
  for (let i = 0; i < 6 && !attempt()?.cloud?.error; i++) await step(result.h);
  expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null, claudeSubmission: { sent: [] } });
  return result;
}

/** The store refuses exactly the next pipeline commit. */
const refuseNextWrite = (error: Error) => injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error });
const refusalsLeft = () => stateWriteFaultsLeftForTests("commit");

/** A recovery lookup that has its answer and waits to hand it to the engine. */
function lateLookup(h: ReturnType<typeof harness>, after: () => void = () => {}) {
  let entered!: () => void, release!: () => void;
  const looking = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const seen = onLookup(h, async lookup => { const answer = await lookup(); entered(); await gate; after(); return answer; });
  return { seen, looking, release };
}

const FIRST_ERROR = "Claude Cloud run outcome is unknown; automatic resubmission refused";
const NOTHING_SENT = "No stage input was sent";

/** Runs `before` around the client's recovery lookup and counts the lookups. */
function onLookup(h: ReturnType<typeof harness>, around: (lookup: () => Promise<CloudSubmissionRecovery>) => Promise<CloudSubmissionRecovery>) {
  const client = h.ports.claudeCloudClient!, lookup = client.recoverSubmission!;
  const seen = { lookups: 0 };
  h.ports.claudeCloudClient = { ...client, recoverSubmission: input => { seen.lookups++; return around(() => lookup(input)); } };
  return seen;
}

async function parked(h: ReturnType<typeof harness>) {
  for (let i = 0; i < 4 && advancing(); i++) await step(h);
  expect(lane().state).toBe("needs_decision");
}

test("a store that is busy when the recovery outcome is saved delays the write and loses nothing", async () => {
  const { h, fake } = await unansweredRun();
  const seen = onLookup(h, async lookup => {
    const answer = await lookup();
    refuseNextWrite(new FileTransactionBusyError("state file is busy"));
    return answer;
  });
  try {
    await step(h);
    expect(refusalsLeft()).toBe(0);
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true, submissionRecovery: { state: "unknown" } });
    expect(attempt().cloud?.error).toContain(FIRST_ERROR);
    expect(attempt().cloud?.error).toContain("remains unknown after one bounded recovery attempt");
    await parked(h);
    expect(attempt().error).not.toContain("interrupted");
    expect(attempt().error).toContain(FIRST_ERROR);
    expect(attempt().error).toContain(NOTHING_SENT);
    expect(attempt().cloud?.submissionRecovery).toMatchObject({ firstError: FIRST_ERROR });
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toContain("Claude Cloud submission outcome unknown");
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { injectStateWriteFaultForTests(null); fake.stop(); }
});

test("a store that is busy after the admission still lets the one lookup run", async () => {
  const { h, fake } = await unansweredRun();
  const seen = onLookup(h, lookup => lookup());
  const resolve = h.ports.resolveProjectSpawn!;
  let refused = false;
  h.ports.resolveProjectSpawn = (engine, request) => {
    if (!refused && attempt()?.cloud?.submissionRecovery?.state === "running") {
      refused = true;
      refuseNextWrite(new FileTransactionBusyError("state file is busy"));
    }
    return resolve(engine, request);
  };
  try {
    await step(h);
    expect(refused).toBe(true);
    expect(refusalsLeft()).toBe(0);
    expect(seen.lookups).toBe(1);
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionRecovery: { state: "unknown" } });
    await parked(h);
    expect(attempt().error).not.toContain("interrupted");
    expect(fake.runCalls()).toBe(1);
  } finally { injectStateWriteFaultForTests(null); fake.stop(); }
});

test("a recovery job that cannot save at all is not reported as an interruption, and the next pass saves what it found", async () => {
  const { h, fake } = await unansweredRun();
  let release: (() => Promise<void>) | undefined;
  const seen = onLookup(h, async lookup => {
    const answer = await lookup();
    release = holdStore();
    return answer;
  });
  try {
    await step(h);
    /* The job has ended; the record still shows its recovery as running. */
    await release!();
    expect(attempt().cloud).toMatchObject({ phase: "submitting", submissionRecovery: { state: "running" } });
    await parked(h);
    expect(attempt().error).not.toContain("interrupted");
    expect(attempt().error).toContain("remains unknown after one bounded recovery attempt");
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true,
      submissionRecovery: { state: "unknown", firstError: FIRST_ERROR } });
    expect(attempt().cloud?.submissionRecovery?.ended).toContain("store");
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { await release?.(); fake.stop(); }
}, 30_000);

test("a first failure that could not be saved is still the diagnostic the park keeps", async () => {
  let release: (() => Promise<void>) | undefined;
  const { h, fake } = await fixture({ runAnswer: () => { release = holdStore(); return new Response("{}", { status: 503 }); } });
  try {
    for (let i = 0; i < 6 && !release; i++) await step(h);
    await release!();
    expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null });
    expect(attempt().cloud?.error).toBeUndefined();
    await parked(h);
    expect(attempt().cloud?.error).toContain(FIRST_ERROR);
    expect(attempt().cloud?.submissionRecovery).toMatchObject({ state: "unknown", firstError: FIRST_ERROR });
    expect(fake.runCalls()).toBe(1);
  } finally { await release?.(); fake.stop(); }
}, 30_000);

test("a second process that ticks during a live recovery leaves it to its owner", async () => {
  const { h, fake } = await unansweredRun();
  let entered!: () => void, release!: () => void;
  const looking = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const seen = onLookup(h, async lookup => { entered(); await gate; return lookup(); });
  try {
    await tickPipelines([], h.ports);
    await looking;
    const other = restartCloud("claude-recovery-found", h);
    expect(other.status, other.stderr).toBe(0);
    expect(JSON.parse(other.stdout)).toMatchObject({ recoveries: 0, state: "running",
      cloud: { phase: "submitting", submissionRecovery: { state: "running" } } });
    release();
    await settlePipelineControllerJobs();
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionRecovery: { state: "unknown" } });
    expect(attempt().cloud?.error).toContain("remains unknown after one bounded recovery attempt");
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { release(); await settlePipelineControllerJobs(); fake.stop(); }
}, 30_000);

test("a second process parks a recovery whose window closed, and the owner's late session is still kept", async () => {
  const { h, fake } = await interruptedSubmission();
  let entered!: () => void, release!: () => void;
  const looking = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  /* The answer exists before the window closes and reaches the engine after it. */
  const seen = onLookup(h, async lookup => { const answer = await lookup(); entered(); await gate; return answer; });
  try {
    await tickPipelines([], h.ports);
    await looking;
    h.advanceWallClock(30_000);
    const other = restartCloud("claude-recovery-found", h);
    expect(other.status, other.stderr).toBe(0);
    expect(JSON.parse(other.stdout)).toMatchObject({ recoveries: 0, state: "needs_decision", cloud: { submissionRecovery: { state: "unknown" } } });
    expect(attempt().error).toContain("passed its deadline");
    release();
    await settlePipelineControllerJobs();
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud).toMatchObject({ phase: "failed", taskId: fake.sessionId, submissionUnresolved: false, submissionRecovery: { state: "found" } });
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
    /* The kept session is what a retry reads; nothing is submitted again. */
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
    for (let i = 0; i < 8 && !attempt().verdict; i++) await step(h);
    expect(attempt().verdict?.status).toBe("pass");
    expect(attempt().cloud?.taskId).toBe(fake.sessionId);
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
  } finally { release(); await settlePipelineControllerJobs(); fake.stop(); }
}, 30_000);

test("a restart during recovery of an unanswered run keeps the first error and says nothing was sent", async () => {
  const { h, fake } = await unansweredRun();
  try {
    const interrupted = restartCloud("claude-recovery-interrupt", h);
    expect(interrupted.status, interrupted.stderr).toBe(0);
    expect(attempt().cloud?.submissionRecovery).toMatchObject({ state: "running", firstError: FIRST_ERROR });
    const restarted = restartCloud("claude-recovery-found", h);
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(JSON.parse(restarted.stdout)).toMatchObject({ recoveries: 0, state: "needs_decision", cloud: { submissionRecovery: { state: "unknown" } } });
    expect(attempt().error).toContain("recovery was interrupted");
    expect(attempt().error).toContain(NOTHING_SENT);
    expect(attempt().cloud?.error).toContain(FIRST_ERROR);
    expect(attempt().cloud?.error).toContain("recovery was interrupted");
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
}, 30_000);

test.each([
  ["a saved session", { sessionId: "cse_fixture0001" }],
  ["an input in flight", { sessionId: "cse_fixture0001", sending: { digest: "a".repeat(64) } }],
  ["a later journal format", { format: 3 }],
] as const)("a park never says nothing was sent when the journal holds %s", async (_name, journal) => {
  const { h, fake } = await unansweredRun();
  try {
    const record = lane(); Object.assign(record.runs[0]!.attempts[0]!.cloud!.claudeSubmission!, journal); savePipelines([record]);
    await parked(h);
    expect(attempt().cloud).toMatchObject({ submissionUnresolved: true, submissionRecovery: { state: "unknown" } });
    expect(attempt().error).not.toContain(NOTHING_SENT);
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("a pause that lands during the lookup keeps the session it found", async () => {
  const { h, fake } = await interruptedSubmission();
  const seen = onLookup(h, async lookup => {
    const answer = await lookup();
    expect((await patchPipeline(lane().id, { action: "pause" }, h.ports)).error).toBeUndefined();
    return answer;
  });
  try {
    await step(h);
    expect(lane().state).toBe("paused");
    expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: fake.sessionId, submissionUnresolved: false, submissionRecovery: { state: "found" } });
    expect((await patchPipeline(lane().id, { action: "resume" }, h.ports)).error).toBeUndefined();
    for (let i = 0; i < 6 && !attempt().verdict; i++) await step(h);
    expect(attempt().verdict?.status).toBe("pass");
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
  } finally { fake.stop(); }
});

test("a pause that lands during a lookup that finds nothing records how the recovery ended", async () => {
  const { h, fake } = await unansweredRun();
  const seen = onLookup(h, async lookup => {
    const answer = await lookup();
    expect((await patchPipeline(lane().id, { action: "pause" }, h.ports)).error).toBeUndefined();
    return answer;
  });
  try {
    await step(h);
    expect(lane().state).toBe("paused");
    expect(attempt().cloud?.submissionRecovery).toMatchObject({ state: "unknown", firstError: FIRST_ERROR });
    expect(attempt().cloud?.submissionRecovery?.ended).toContain("lane changed");
    expect((await patchPipeline(lane().id, { action: "resume" }, h.ports)).error).toBeUndefined();
    await parked(h);
    expect(attempt().error).not.toContain("interrupted");
    expect(attempt().error).toContain("remains unknown after one bounded recovery attempt");
    expect(attempt().error).toContain(NOTHING_SENT);
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("a lane closed during the lookup stays closed when the lookup answers late", async () => {
  const { h, fake } = await interruptedSubmission();
  const seen = onLookup(h, async lookup => {
    const answer = await lookup();
    expect((await patchPipeline(lane().id, { action: "close" }, h.ports)).error).toBeUndefined();
    return answer;
  });
  try {
    await step(h);
    await step(h);
    expect(lane().state).toBe("closed");
    expect(attempt().verdict).toBeFalsy();
    expect(attempt().cloud?.submissionRecovery?.state).not.toBe("running");
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
    expect(h.spawnInputs).toHaveLength(0);
  } finally { fake.stop(); }
});

test("a secret in a failing lookup stays out of the record", async () => {
  const { h, fake } = await unansweredRun();
  /* Assembled here so the source holds no credential-shaped literal. */
  const secret = ["sk", "ant", "oat01", "Z9".repeat(30)].join("-");
  onLookup(h, async () => { throw new Error(`lookup failed with ${secret}`); });
  try {
    await step(h);
    await parked(h);
    expect(attempt().cloud?.error).toContain("lookup failed");
    expect(JSON.stringify(lane())).not.toContain(secret);
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test.each(["parked by a peer", "parked and then abandoned", "paused", "closed"] as const)(
  "a receipt the store never took is saved by a later tick on a lane that is %s", async outcome => {
  const { h, fake } = await interruptedSubmission();
  let unlock: (() => Promise<void>) | undefined;
  const gate = lateLookup(h, () => { unlock = holdStore(); });
  try {
    await tickPipelines([], h.ports);
    await gate.looking;
    if (outcome === "paused" || outcome === "closed") {
      expect((await patchPipeline(lane().id, { action: outcome === "paused" ? "pause" : "close" }, h.ports)).error).toBeUndefined();
    } else {
      h.advanceWallClock(30_000);
      const other = restartCloud("claude-recovery-found", h);
      expect(other.status, other.stderr).toBe(0);
      expect(lane().state).toBe("needs_decision");
    }
    const before = lane().state;
    gate.release();
    /* Both save windows are spent while the store stays held. */
    await settlePipelineControllerJobs();
    await unlock!();
    expect(attempt().cloud?.taskId).toBeNull();
    if (outcome === "parked and then abandoned") {
      expect((await patchPipeline(lane().id, { action: "resolve-decision", clientRequestId: "abandon-held-receipt", answer: "Checked the old session and released it.",
        expectedStageId: "review", expectedAttempt: 1, expectedRevision: pipelineRevision(lane()) }, h.ports)).error).toBeUndefined();
    }
    await step(h);
    expect(lane().state).toBe(before);
    expect(recoveryStore.heldUnsavedSubmission(lane().id, "review", 1)).toBeUndefined();
    if (outcome === "parked and then abandoned") {
      expect(attempt().cloud).toMatchObject({ taskId: null, submissionAbandoned: { reason: "Checked the old session and released it." } });
    } else {
      expect(attempt().cloud).toMatchObject({ taskId: fake.sessionId, submissionUnresolved: false, submissionRecovery: { state: "found" } });
    }
    if (outcome === "parked by a peer") {
      expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
      for (let i = 0; i < 8 && !attempt().verdict; i++) await step(h);
      expect(attempt()).toMatchObject({ n: 1, verdict: { status: "pass" }, cloud: { taskId: fake.sessionId } });
    }
    expect(gate.seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
  } finally { gate.release(); await unlock?.(); await settlePipelineControllerJobs(); fake.stop(); }
}, 30_000);

test.each(["paused and resumed", "admitting recovery in a peer"] as const)(
  "the first dispatch's error is kept when the lane is %s during the run call", async change => {
  let entered!: () => void, release!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }), beforeRun: async () => { entered(); await gate; } });
  try {
    let dispatched = false;
    void running.then(() => { dispatched = true; });
    for (let i = 0; i < 6 && !dispatched; i++) {
      await tickPipelines([], h.ports);
      await Promise.race([running, settlePipelineControllerJobs()]);
    }
    await running;
    /* The run call is still unanswered. */
    expect(attempt().cloud?.error).toBeUndefined();
    if (change === "paused and resumed") {
      expect((await patchPipeline(lane().id, { action: "pause" }, h.ports)).error).toBeUndefined();
    } else {
      const peer = restartCloud("claude-recovery-interrupt", h);
      expect(peer.status, peer.stderr).toBe(0);
      expect(attempt().cloud?.submissionRecovery?.state).toBe("running");
    }
    release();
    await settlePipelineControllerJobs();
    expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null, error: FIRST_ERROR });
    expect(attempt().cloud?.fallback).toBeUndefined();
    if (change === "paused and resumed") {
      expect(lane().state).toBe("paused");
      expect((await patchPipeline(lane().id, { action: "resume" }, h.ports)).error).toBeUndefined();
    }
    await parked(h);
    expect(attempt().cloud?.error?.startsWith(FIRST_ERROR)).toBe(true);
    expect(attempt().cloud?.submissionRecovery).toMatchObject({ state: "unknown", firstError: FIRST_ERROR });
    expect(h.spawnInputs).toHaveLength(0);
    expect(fake.runCalls()).toBe(1);
  } finally { release(); await settlePipelineControllerJobs(); fake.stop(); }
}, 30_000);

test.each(["found", "unknown"] as const)("a storage error while a %s lookup outcome is saved keeps that outcome", async answer => {
  const { h, fake } = answer === "found" ? await interruptedSubmission() : await unansweredRun();
  const warned: unknown[][] = [];
  const warn = console.warn, error = console.error;
  console.warn = console.error = (...line: unknown[]) => { warned.push(line); };
  const seen = onLookup(h, async lookup => {
    const found = await lookup();
    refuseNextWrite(new Error("disk I/O error fixture-raw-diagnostic"));
    return found;
  });
  try {
    await step(h);
    expect(refusalsLeft()).toBe(0);
    if (answer === "found") {
      expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: fake.sessionId, submissionRecovery: { state: "found" } });
    } else {
      expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true, submissionRecovery: { state: "unknown" } });
      expect(attempt().cloud?.error).toContain("remains unknown after one bounded recovery attempt");
    }
    expect(attempt().cloud?.submissionRecovery?.ended).toContain("storage error");
    expect(JSON.stringify(lane())).not.toContain("fixture-raw-diagnostic");
    expect(warned.map(line => line.map(String).join(" ")).join("\n")).not.toContain("fixture-raw-diagnostic");
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { console.warn = warn; console.error = error; injectStateWriteFaultForTests(null); fake.stop(); }
});

test("an outcome refused because the record moved is saved without a second lookup", async () => {
  const { h, fake } = await unansweredRun();
  const seen = onLookup(h, async lookup => {
    const answer = await lookup();
    /* No error is thrown: the job's own write returns false. */
    const record = lane(); record.runs[0]!.attempts.at(-1)!.cloud!.polls += 1; savePipelines([record]);
    return answer;
  });
  try {
    await step(h);
    expect(attempt().cloud).toMatchObject({ phase: "failed", submissionUnresolved: true, polls: 1,
      submissionRecovery: { state: "unknown", ended: "the lane changed before its outcome was saved", firstError: FIRST_ERROR } });
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("with every held-outcome slot taken, no lookup is admitted until one is free", async () => {
  const { h, fake } = await unansweredRun();
  const seen = onLookup(h, lookup => lookup());
  const slots = Array.from({ length: 64 }, (_, n) => recoveryStore.reserveUnsavedSubmission?.("other-lane", "review", n + 1));
  try {
    await step(h);
    expect(seen.lookups).toBe(0);
    expect(attempt().cloud).toMatchObject({ phase: "submitting" });
    expect(attempt().cloud?.submissionRecovery).toBeUndefined();
    slots[0]!();
    await step(h);
    expect(seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { for (const release of slots) release?.(); fake.stop(); }
});

test("at capacity the oldest held receipt is still adopted once", async () => {
  const { h, fake } = await interruptedSubmission();
  let unlock: (() => Promise<void>) | undefined;
  const gate = lateLookup(h, () => { unlock = holdStore(); });
  const slots: (() => void)[] = [];
  try {
    await tickPipelines([], h.ports);
    await gate.looking;
    gate.release();
    await settlePipelineControllerJobs();
    await unlock!();
    const oldest = recoveryStore.heldUnsavedSubmission(lane().id, "review", 1)!;
    expect(oldest.outcome?.taskId).toBe(fake.sessionId);
    for (let n = 1; n <= 64; n++) {
      const slot = recoveryStore.reserveUnsavedSubmission("later-lane", "review", n);
      if (slot) { slots.push(slot); recoveryStore.holdUnsavedSubmission("later-lane", "review", n, { ...oldest, outcome: null }); }
    }
    expect(slots).toHaveLength(63);
    expect(recoveryStore.heldUnsavedSubmission(lane().id, "review", 1)).toBe(oldest);
    await step(h);
    expect(attempt().cloud).toMatchObject({ taskId: fake.sessionId, deadlineAt: oldest.outcome!.deadlineAt, submissionRecovery: { state: "found" } });
    expect(gate.seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
  } finally {
    for (const release of slots) release();
    for (let n = 1; n <= 64; n++) recoveryStore.releaseUnsavedSubmission("later-lane", "review", n);
    gate.release(); await unlock?.(); await settlePipelineControllerJobs(); fake.stop();
  }
}, 30_000);

test("an error added during a running recovery neither supersedes it nor is lost when it finds the session", async () => {
  const { h, fake } = await interruptedSubmission();
  const gate = lateLookup(h);
  try {
    await tickPipelines([], h.ports);
    await gate.looking;
    /* What a first dispatch in another process writes beside this lookup. */
    const record = lane();
    expect(recoveryStore.noteFirstError?.(record.runs[0]!.attempts.at(-1)!.cloud!, FIRST_ERROR)).toBe(true);
    savePipelines([record]);
    gate.release();
    await settlePipelineControllerJobs();
    expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: fake.sessionId, submissionRecovery: { state: "found", firstError: FIRST_ERROR } });
    expect(gate.seen.lookups).toBe(1);
    expect(fake.runCalls()).toBe(1);
  } finally { gate.release(); await settlePipelineControllerJobs(); fake.stop(); }
});

/** The final part was sent and saved as in flight; its answer never arrived. */
async function finalInFlight(visible = true) {
  const result = await interruptedSubmission();
  const record = lane(), journal = record.runs[0]!.attempts.at(-1)!.cloud!.claudeSubmission!;
  const digest = visible ? journal.sent.at(-1)! : "a".repeat(64);
  journal.sent = journal.sent.slice(0, -1);
  journal.sending = { digest, token: journal.lastToken!, final: true };
  delete journal.lastToken; delete journal.complete;
  savePipelines([record]);
  return result;
}

/** Act around the journal write that records the last input, inside the real transport. */
function onFinalJournal(h: ReturnType<typeof harness>, act: { before?: () => void; after?: () => Promise<void> }) {
  const client = h.ports.claudeCloudClient!, lookup = client.recoverSubmission!;
  const seen = { lookups: 0, finalWrites: 0 };
  h.ports.claudeCloudClient = { ...client, recoverSubmission: input => {
    seen.lookups++;
    return lookup({ ...input, checkpointSubmission: async submission => {
      if (!submission.complete) return input.checkpointSubmission!(submission);
      seen.finalWrites++;
      act.before?.();
      await input.checkpointSubmission!(submission);
      await act.after?.();
    } });
  } };
  return seen;
}

test.each(["in flight", "sent by the recovery"] as const)("a refused journal write after proof of a last input %s keeps the receipt", async state => {
  const { h, fake } = state === "in flight" ? await finalInFlight() : await interruptedSubmission();
  if (state !== "in flight") {
    const record = lane(), journal = record.runs[0]!.attempts.at(-1)!.cloud!.claudeSubmission!;
    journal.sent = journal.sent.slice(0, -1); delete journal.lastToken; delete journal.complete;
    savePipelines([record]);
  }
  const sends = fake.sent.length + (state === "in flight" ? 0 : 1);
  const seen = onFinalJournal(h, { before: () => refuseNextWrite(new Error("disk I/O error fixture-raw-diagnostic")) });
  try {
    await step(h);
    expect(refusalsLeft()).toBe(0);
    expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: fake.sessionId, submissionUnresolved: false,
      claudeSubmission: { complete: true }, submissionRecovery: { state: "found" } });
    expect(JSON.stringify(lane())).not.toContain("fixture-raw-diagnostic");
    expect(seen).toEqual({ lookups: 1, finalWrites: 1 });
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(sends);
  } finally { injectStateWriteFaultForTests(null); fake.stop(); }
});

test.each(["pause", "close"] as const)("a %s right after the final journal write keeps the receipt and leaves the lane stopped", async action => {
  const { h, fake } = await finalInFlight();
  const seen = onFinalJournal(h, { after: async () => { expect((await patchPipeline(lane().id, { action }, h.ports)).error).toBeUndefined(); } });
  try {
    await step(h);
    await step(h);
    expect(lane().state).toBe(action === "pause" ? "paused" : "closed");
    expect(attempt().verdict).toBeFalsy();
    expect(attempt().cloud).toMatchObject({ taskId: fake.sessionId, submissionRecovery: { state: "found" } });
    expect(seen).toEqual({ lookups: 1, finalWrites: 1 });
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
  } finally { fake.stop(); }
});

test("an in-flight last input with no visible event stays unknown", async () => {
  const { h, fake } = await finalInFlight(false);
  const seen = onFinalJournal(h, {});
  try {
    await step(h);
    expect(attempt().cloud).toMatchObject({ phase: "failed", taskId: null, submissionUnresolved: true, submissionRecovery: { state: "unknown" } });
    expect(seen).toEqual({ lookups: 1, finalWrites: 0 });
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
  } finally { fake.stop(); }
});

test("a first receipt survives a peer that admits recovery and is interrupted", async () => {
  const { h, fake } = await fixture();
  let entered!: () => void, release!: () => void;
  const submitted = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = h.ports.claudeCloudClient!;
  h.ports.claudeCloudClient = { ...client, submit: async input => { const receipt = await client.submit(input); entered(); await gate; return receipt; } };
  try {
    let reached = false;
    void submitted.then(() => { reached = true; });
    for (let i = 0; i < 6 && !reached; i++) {
      await tickPipelines([], h.ports);
      await Promise.race([submitted, settlePipelineControllerJobs()]);
    }
    await submitted;
    expect(attempt().cloud).toMatchObject({ taskId: null, claudeSubmission: { complete: true } });
    const peer = restartCloud("claude-recovery-interrupt", h);
    expect(peer.status, peer.stderr).toBe(0);
    expect(attempt().cloud?.submissionRecovery?.state).toBe("running");
    release();
    await settlePipelineControllerJobs();
    expect(attempt().cloud).toMatchObject({ phase: "polling", taskId: fake.sessionId, submissionUnresolved: false, submissionRecovery: { state: "found" } });
    for (let i = 0; i < 8 && !attempt().verdict; i++) await step(h);
    expect(attempt().verdict).toMatchObject({ status: "pass" });
    expect(fake.runCalls()).toBe(1);
    expect(fake.sent).toHaveLength(3);
    expect(h.spawnInputs).toHaveLength(0);
  } finally { release(); await settlePipelineControllerJobs(); fake.stop(); }
}, 30_000);

test("a first error that arrives after a peer committed the task is still recorded", async () => {
  let entered!: () => void, release!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { h, fake } = await fixture({ runAnswer: () => new Response("{}", { status: 503 }), beforeRun: async () => { entered(); await gate; } });
  try {
    let dispatched = false;
    void running.then(() => { dispatched = true; });
    for (let i = 0; i < 6 && !dispatched; i++) {
      await tickPipelines([], h.ports);
      await Promise.race([running, settlePipelineControllerJobs()]);
    }
    await running;
    const peer = restartCloud("claude-recovery-found", h);
    expect(peer.status, peer.stderr).toBe(0);
    const before = attempt().cloud!;
    expect(before).toMatchObject({ phase: "polling", submissionRecovery: { state: "found" } });
    expect(before.submissionRecovery?.firstError).toBeUndefined();
    release();
    await settlePipelineControllerJobs();
    expect(attempt().cloud).toEqual({ ...before, submissionRecovery: { ...before.submissionRecovery!, firstError: FIRST_ERROR } });
    expect(fake.runCalls()).toBe(1);
  } finally { release(); await settlePipelineControllerJobs(); fake.stop(); }
}, 30_000);

test.each(["refused", "committed"] as const)("a storage error on a %s recovery admission names no path and spends one lookup at most", async outcome => {
  const { h, fake } = await unansweredRun();
  const seen = onLookup(h, lookup => lookup());
  const raw = ["disk I/O error at ", "fixture-private", "/state.sqlite"].join("/");
  const warn = console.warn, logged: unknown[][] = [];
  console.warn = (...line: unknown[]) => { logged.push(line); };
  /* "committed": the admission is saved and its write still reports an error. */
  const mutate = pipelineStore.withPipelineControllerMutation;
  let thrown = 0;
  const spy = outcome === "committed" ? spyOn(pipelineStore, "withPipelineControllerMutation").mockImplementation((async (...args: Parameters<typeof mutate>) => {
    const result = await mutate(...args);
    if (!thrown && attempt().cloud?.submissionRecovery?.state === "running") { thrown++; throw new Error(raw); }
    return result;
  }) as typeof mutate) : null;
  try {
    if (outcome === "refused") refuseNextWrite(new Error(raw));
    await step(h);
    if (outcome === "refused") expect(refusalsLeft()).toBe(0);
    else expect(thrown).toBe(1);
    if (outcome === "refused") {
      expect(seen.lookups).toBe(0);
      expect(attempt().cloud).toMatchObject({ phase: "submitting", submissionUnresolved: true });
      expect(attempt().cloud?.submissionRecovery).toBeUndefined();
      expect(attempt().cloud?.error).toContain("storage error stopped the recovery admission");
      await step(h);
    }
    expect(seen.lookups).toBe(1);
    await parked(h);
    expect(seen.lookups).toBe(1);
    expect(attempt().cloud?.error?.startsWith(FIRST_ERROR)).toBe(true);
    expect(JSON.stringify(lane())).not.toContain("fixture-private");
    expect(fake.runCalls()).toBe(1);
  } finally { spy?.mockRestore(); console.warn = warn; injectStateWriteFaultForTests(null); fake.stop(); }
});

/** A session's running totals in the Agent SDK's `ModelUsage` field names; invented figures.
 * Each case names its own session: they share one Activity store, which keeps what it counted of each. */
const sessionTotals = (n: number) => ({ "claude-opus-5-5": { inputTokens: 10 * n, outputTokens: 20 * n, thinkingTokens: 5 * n, cacheReadInputTokens: 80 * n,
  cacheCreationInputTokens: 10 * n, cacheCreationEphemeral5mInputTokens: 6 * n, cacheCreationEphemeral1hInputTokens: 4 * n,
  webSearchRequests: 0, costUSD: 0.01 * n, contextWindow: 200_000, maxOutputTokens: 32_000 } });
/** What Activity holds for the current lane, read from the real store. */
function laneUsage() {
  const store = ActivityStore.open();
  try {
    return store.db.query("SELECT model, account, engine, project, role, stage, requests, input, cache_read, cache_write, cache_write_1h, output, reasoning FROM usage_hours WHERE pipeline = ?").all(lane().id);
  } finally { store.close(); }
}
const laneTotals = (n: number) => [{ model: "claude-opus-5-5", account: "claude:account-a", engine: "claude", project: lane().project, role: "reviewer", stage: "review",
  requests: 1, input: 10 * n, cache_read: 80 * n, cache_write: 10 * n, cache_write_1h: 4 * n, output: 20 * n, reasoning: 5 * n }];

test("a finished Claude cloud stage is counted once from its session's totals, under its lane, role, account and model", async () => {
  const { h, fake } = await fixture({ sessionId: "cse_counted0001", modelUsage: sessionTotals(1) });
  try {
    for (let i = 0; i < 10 && !attempt()?.verdict; i++) await step(h);
    expect(attempt().verdict).toMatchObject({ status: "pass" });
    expect(laneUsage()).toEqual(laneTotals(1));
    const reads = fake.calls.length;
    await step(h); await step(h);
    expect(laneUsage()).toEqual(laneTotals(1));
    /* Counting asked the provider nothing the lane had not already asked. */
    expect(fake.calls.length).toBe(reads);
  } finally { fake.stop(); }
});

test("a failed Claude cloud turn is counted before the stage moves on", async () => {
  const { h, fake } = await fixture({ sessionId: "cse_failed0001", modelUsage: sessionTotals(2), onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last", message: { role: "user", content: text } });
    fake.endFailedTurn(id, "last", "tool exploded");
    return { state: "queued" };
  } });
  try {
    for (let i = 0; i < 8 && !h.spawnInputs.length; i++) await step(h);
    expect(attempt().cloud?.fallback?.reason).toContain("tool exploded");
    expect(laneUsage()).toEqual(laneTotals(2));
  } finally { fake.stop(); }
});

test("a session that reports no totals is not counted, and no zero row stands for it", async () => {
  const { h, fake } = await fixture({ sessionId: "cse_silent0001" });
  try {
    for (let i = 0; i < 10 && !attempt()?.verdict; i++) await step(h);
    expect(attempt().verdict).toMatchObject({ status: "pass" });
    expect(laneUsage()).toEqual([]);
  } finally { fake.stop(); }
});

test("a retry that re-attaches to the session replaces its figure with the larger total", async () => {
  const { h, fake } = await fixture({ sessionId: "cse_retried0001", modelUsage: sessionTotals(1), stages: [{ ...reviewer, model: "sonnet" }],
    task: { enabled: true, job_config: { ccr: { session_context: { sources: [{ git_repository: { url: "https://github.com/sample/project" } }] } } } } });
  try {
    for (let i = 0; i < 8 && advancing(); i++) await step(h);
    expect(attempt().error).toContain("differs from the explicit stage model");
    expect(laneUsage()).toEqual(laneTotals(1));
    fake.push(fake.sessionId, { type: "result", subtype: "success", is_error: false, result: "", modelUsage: sessionTotals(3) });
    for (let retry = 0; retry < 2; retry++) {
      expect((await patchPipeline(lane().id, { action: "retry-stage" }, h.ports)).error).toBeUndefined();
      for (let i = 0; i < 6 && advancing(); i++) { h.advanceWallClock(30_000); await step(h); }
      expect(laneUsage()).toEqual(laneTotals(3));
    }
    expect(fake.runCalls()).toBe(1);
  } finally { fake.stop(); }
});

test("later result between poll and final read grows session once without extra requests", async () => {
  /** One builder stage; `later` is the total a result reports just before each of the two reads that follow the poll. */
  const run = async (sessionId: string, later: { final: number; diff: number }) => {
    const native = await realProvisioningRepo(`claude-cloud-usage-${sessionId.slice(4)}`);
    try {
      const { repo, root, git, realExec } = native;
      fs.writeFileSync(path.join(repo, "existing.txt"), "before\n");
      await git(repo, "add", "."); await git(repo, "commit", "-m", "base");
      const origin = path.join(root, "origin.git");
      await git(root, "init", "--bare", "--initial-branch=main", origin);
      await git(repo, "remote", "add", "origin", origin); await git(repo, "push", "origin", "main");
      const patch = ["diff --git a/existing.txt b/existing.txt", "--- a/existing.txt", "+++ b/existing.txt", "@@ -1 +1 @@", "-before", "+after", ""].join("\n");
      const { h, fake } = await fixture({ sessionId, modelUsage: sessionTotals(2), exportDiff: patch, repoDir: repo, stages: [{ id: "build", kind: "run", runtime: "claude-cloud",
        role: { roleId: "builder" }, engine: "claude", model: "opus", effort: "high", access: "read-write", prompt: "Implement {{task}}", next: null }] });
      try {
        const { realProvisionExec } = await import("./git"); h.ports.provisionExec = realProvisionExec;
        h.ports.exec = async (command, args, cwd, env, options) => realExec(command, args.map(arg => arg === "https://github.com/sample/project.git" ? origin : arg), cwd, env, options);
        const client = h.ports.claudeCloudClient!, seen: unknown[] = [];
        const end = (total: number) => { seen.push(laneUsage()); fake.push(sessionId, { type: "result", subtype: "success", is_error: false, result: "", modelUsage: sessionTotals(total) }); };
        h.ports.claudeCloudClient = { ...client,
          readFinalMessage: async input => { end(later.final); return client.readFinalMessage(input); },
          readDiff: async input => { end(later.diff); return client.readDiff(input); } };
        for (let i = 0; i < 16 && advancing(); i++) { h.advanceWallClock(30_000); await step(h); }
        expect(attempt().cloud?.patch?.applied).toBe(true);
        expect(attempt().verdict).toMatchObject({ status: "pass" });
        await step(h);
        const row = (n: number) => [{ ...laneTotals(n)[0]!, role: "builder", stage: "build" }];
        return { seen, counted: laneUsage(), row, reads: fake.calls.filter(call => call.method === "GET" && call.path.includes("/events")).length };
      } finally { fake.stop(); }
    } finally { await settlePipelineControllerJobs(); fs.rmSync(native.root, { recursive: true, force: true }); }
  };
  const grown = await run("cse_grown0001", { final: 3, diff: 5 });
  expect(grown.seen).toEqual([grown.row(2), grown.row(3)]);
  expect(grown.counted).toEqual(grown.row(5));
  const repeated = await run("cse_repeated0001", { final: 2, diff: 2 });
  expect(repeated.counted).toEqual(repeated.row(2));
  /* The poll, the final message and the diff: a larger total asks for nothing more. */
  expect([grown.reads, repeated.reads]).toEqual([3, 3]);
}, 60_000);

test("a pause that lands while the totals wait for the store keeps the count and settles nothing", async () => {
  const { h, fake } = await fixture({ sessionId: "cse_paused0001", modelUsage: sessionTotals(1) });
  try {
    for (let i = 0; i < 6 && attempt()?.cloud?.phase !== "polling"; i++) await step(h);
    expect(attempt().cloud?.phase).toBe("polling");
    const holder = ActivityStore.open();
    holder.db.exec("BEGIN IMMEDIATE");
    try {
      await tickPipelines([], h.ports);
      const waiting = () => stateLockWaitsInFlight().some(wait => wait.callSite.startsWith("activity."));
      for (let i = 0; i < 10_000 && !waiting(); i++) await Bun.sleep(2);
      expect(waiting()).toBe(true);
      const record = lane();
      record.pausedState = "running"; record.state = "paused";
      savePipelines([record]);
    } finally { holder.db.exec("COMMIT"); holder.close(); }
    await settlePipelineControllerJobs();
    expect(lane().state).toBe("paused");
    expect(attempt().verdict).toBeFalsy();
    expect(laneUsage()).toEqual(laneTotals(1));
    expect((await patchPipeline(lane().id, { action: "resume" }, h.ports)).error).toBeUndefined();
    for (let i = 0; i < 6 && !attempt()?.verdict; i++) { h.advanceWallClock(30_000); await step(h); }
    expect(attempt().verdict).toMatchObject({ status: "pass" });
    expect(laneUsage()).toEqual(laneTotals(1));
  } finally { fake.stop(); }
});

test("an Activity store that cannot be written never holds up the stage", async () => {
  const clear = () => { for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${activityStorePath()}${suffix}`, { recursive: true, force: true }); };
  clear();
  fs.mkdirSync(activityStorePath(), { recursive: true });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const { h, fake } = await fixture({ sessionId: "cse_unwritten0001", modelUsage: sessionTotals(1) });
  try {
    for (let i = 0; i < 10 && !attempt()?.verdict; i++) await step(h);
    expect(attempt().verdict).toMatchObject({ status: "pass" });
    expect(logged.mock.calls.flat().join("\n")).toContain("was not recorded");
  } finally { logged.mockRestore(); clear(); fake.stop(); }
});
