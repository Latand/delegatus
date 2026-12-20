import "./engineEnvironment.fixture";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { create, harness, tickPipelines, loadPipelines, savePipelines, defaultPipelinePorts, AgentRegistry, setAgentRegistryForTests, accountManager } from "./engine.fixture";
import { recordLessonRequest, roleMemoryCollection, roleMemoryRevisionToken } from "@/lib/memory/roleStore";
import { TaskPageWorker, shutdownTaskPageWorker } from "@/lib/links/taskPageWorker";
import { sharedLinkState } from "@/lib/links/runtimeState";
import { OperationLease, OperationLeaseExpiredError } from "@/lib/operationLease";

import { oldRule, newRule, write } from "./engine.rolePrivacyEffects.fixture";

afterEach(shutdownTaskPageWorker);

test.each([
  { boundary: "composition", fileBacked: false }, { boundary: "worker", fileBacked: false },
  { boundary: "composition", fileBacked: true }, { boundary: "worker", fileBacked: true },
] as const)("launch re-reads a role-memory write during $boundary (file-backed=$fileBacked)", async ({ boundary, fileBacked }) => {
  savePipelines([]);
  write(oldRule);
  const h = harness();
  let changed = false;
  const change = () => { if (!changed) { changed = true; write(newRule); } };
  if (boundary === "composition") {
    const exec = h.ports.exec;
    h.ports.exec = async (...args) => {
      if (args[1][0] === "rev-parse" && args[1][1] === "--show-toplevel") { change(); return { code: 1, stdout: "", stderr: "plain fixture directory" }; }
      return await exec(...args);
    };
  } else {
    const pool = sharedLinkState("taskPages.worker", () => ({ directory: "", worker: null as TaskPageWorker | null }));
    pool.directory = process.env.LLV_STATE_DIR!;
    pool.worker = new TaskPageWorker({ onPhase: change });
  }
  await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: `Build. ${oldRule}. ${newRule}`, next: null }] as never, { repoDir: path.join(process.env.LLV_STATE_DIR!, "repo") });
  if (fileBacked) {
    const lane = loadPipelines()[0]!;
    lane.spec = `${oldRule}. ${newRule}. ` + "Context ".repeat(5_000);
    savePipelines([lane]);
  }
  await tickPipelines([], h.ports);
  const prepared = loadPipelines()[0]!;
  fs.mkdirSync(prepared.worktreeDir!, { recursive: true });
  await tickPipelines([], h.ports);
  expect(changed).toBe(true);
  if (h.spawnInputs.length === 0) {
    expect(loadPipelines()[0]!.state).toBe("running");
    expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)!.roleMemoryWait).toBeDefined();
    for (let tick = 0; tick < 8 && h.spawnInputs.length === 0; tick++) {
      h.advanceWallClock(31_000); await tickPipelines([], h.ports);
    }
  }
  const pipeline = loadPipelines()[0]!;
  expect(pipeline.stateDetail).toBeNull();
  expect(pipeline.state).toBe("running");
  expect(h.spawnInputs).toHaveLength(1);
  const sent = h.spawnInputs[0]!.prompt;
  const artifact = sent.match(/Full (?:stage prompt|specification) file: (.+)\n/)?.[1];
  expect(Boolean(artifact)).toBe(fileBacked);
  const full = artifact ? fs.readFileSync(artifact, "utf8") : sent;
  expect(full).not.toContain(newRule);
  expect(full).toContain(oldRule);
  expect(full).toContain("[learned rule]");
}, 30_000);


test.each(["reclassify", "file-reclassify", "request", "churn", "corrupt", "pause"] as const)("admission rechecks privacy and activation before dispatch: %s", async mode => {
  savePipelines([]);
  write(oldRule);
  const h = harness();
  let preparePrompt: (() => Promise<string>) | undefined;
  const recordSpawn = h.ports.spawnAgent;
  h.ports.spawnAgent = (input, reserved, prepare) => {
    preparePrompt = prepare;
    return recordSpawn(input, reserved);
  };
  await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: `Build. ${newRule}`, next: null }] as never, { repoDir: path.join(process.env.LLV_STATE_DIR!, "admission-repo") });
  if (mode === "file-reclassify") {
    const lane = loadPipelines()[0]!;
    lane.spec = `${newRule}. ` + "Context ".repeat(5_000);
    savePipelines([lane]);
  }
  await tickPipelines([], h.ports);
  fs.mkdirSync(loadPipelines()[0]!.worktreeDir!, { recursive: true });
  await tickPipelines([], h.ports);
  const input = h.spawnInputs[0]!;
  expect(input.prompt).toContain(newRule);
  input.cwd = path.join(process.env.LLV_STATE_DIR!, `dispatch-cwd-${mode}`);
  fs.mkdirSync(input.cwd);
  const binary = path.join(process.env.LLV_STATE_DIR!, "codex-fixture");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o700 });
  const priorBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, `dispatch-registry-${mode}.json`));
  setAgentRegistryForTests(registry);
  const clientModule = await import("@/lib/runtime/client");
  const spawnModule = await import("@/lib/runtime/structuredSpawn");
  const guardModule = await import("@/lib/git/stageAttemptGuard");
  const resolve = spyOn(accountManager, "resolveProjectSpawn").mockReturnValue({ kind: "available", account: {
    engine: "codex", accountId: "fixture-account", kind: "managed", home: process.env.LLV_STATE_DIR!,
    transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" },
  }});
  const client = spyOn(clientModule, "runtimeHostClient").mockReturnValue({} as never);
  const guard = spyOn(guardModule, "prepareStageGitGuard").mockResolvedValue({});
  const sent: string[] = [];
  const spawn = spyOn(spawnModule, "spawnStructuredConversation").mockImplementation(async input => {
    expect(input.spec.launchProfile?.omitSkillsInstructions).toBe(true);
    sent.push(input.prompt);
    return { path: null } as never;
  });
  let reservations = 0;
  try {
    const launch = defaultPipelinePorts().spawnAgent(input, () => {
      ++reservations;
      if (reservations < 2) return;
      if (mode === "pause") throw new Error("activation superseded in fixture");
      if (mode === "request") recordLessonRequest({ project: "fixture", pipelineId: "unrelated-reservation", stageId: "build", attempt: reservations,
        roleId: "builder", conversationId: "conversation_fixture", at: "2026-11-06T00:00:00Z" });
      if (mode === "churn") write(`${newRule} revision ${reservations}`);
      if ((mode === "reclassify" || mode === "file-reclassify") && reservations === 2) write(newRule);
      if (mode === "corrupt") {
        roleMemoryCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "rule", id: 7, rule: newRule } as never));
      }
    }, preparePrompt);
    if (mode === "reclassify" || mode === "file-reclassify" || mode === "request") {
      await launch;
      expect(reservations).toBe(mode === "request" ? 2 : 3);
      expect(sent).toHaveLength(1);
      if (mode === "request") expect(sent[0]).toContain(newRule);
      else {
        expect(sent[0]).not.toContain(newRule);
        expect(sent[0]).toContain("[learned rule]");
      }
      if (mode === "file-reclassify") {
        const file = sent[0]!.match(/Full (?:stage prompt|specification) file: (.+)\n/)?.[1];
        expect(file).toBeDefined();
        expect(fs.readFileSync(file!, "utf8").includes(newRule)).toBe(false);
      }
    } else {
      await expect(launch).rejects.toThrow(mode === "churn" ? "retrying before dispatch" : mode === "pause" ? "activation superseded" : "role memory could not be read");
      expect(sent).toHaveLength(0);
      expect(reservations).toBe(mode === "churn" ? 4 : 2);
      if (mode === "churn") {
        // Exercise the controller's retirement of its own failed reservation.
        const pending = harness();
        const defaults = defaultPipelinePorts();
        let changing = true;
        let changes = 0;
        pending.ports.spawnReceipt = defaults.spawnReceipt;
        pending.ports.claimSpawnRetry = defaults.claimSpawnRetry;
        pending.ports.spawnAgent = (request, onReserved) => defaults.spawnAgent({ ...request, cwd: input.cwd }, async reservation => {
          await onReserved(reservation);
          if (changing) write(`${newRule} controller revision ${++changes}`);
        });
        await create(pending.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build safely", next: null }] as never);
        // The provisioning tick also starts the stage (#4460).
        await tickPipelines([], pending.ports);
        const deferred = loadPipelines()[0]!;
        expect(deferred.state).toBe("running");
        expect(deferred.stateDetail).toContain("original launch retired");
        expect(deferred.runs[0]!.attempts.at(-1)?.roleMemoryDispatchWait).toBeUndefined();
        expect(deferred.runs[0]!.attempts.at(-1)?.retiredLaunches ?? []).toHaveLength(1);
        expect(sent).toHaveLength(0);
        changing = false;
        for (let tick = 0; tick < 6; tick++) { pending.advanceWallClock(1_000); await tickPipelines([], pending.ports); }
        expect(sent).toHaveLength(1);
        expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
        expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.retiredLaunches).toHaveLength(1);
      }
    }
  } finally {
    resolve.mockRestore(); client.mockRestore(); guard.mockRestore(); spawn.mockRestore(); setAgentRegistryForTests(null);
    if (priorBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = priorBinary;
    if (mode === "corrupt") roleMemoryCollection(true)!.boundedPatch(1, tx => tx.delete("r:7"));
  }
}, 30_000);

test.each([false, true].flatMap(fileBacked => ["rule", "request", "none"].map(kind => ({ fileBacked, kind }))))("the real structured spawn refreshes role memory after runtime admission (file-backed=$fileBacked, change=$kind)", async ({ fileBacked, kind }) => {
  savePipelines([]);
  write(oldRule);
  const h = harness();
  let preparePrompt: (() => Promise<string>) | undefined;
  const fixtureSpawn = h.ports.spawnAgent;
  h.ports.spawnAgent = (request, reserved, prepare) => {
    preparePrompt = prepare;
    return fixtureSpawn(request, reserved, prepare);
  };
  await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: `Build. ${newRule}`, next: null }] as never,
    { repoDir: path.join(process.env.LLV_STATE_DIR!, "late-dispatch-repo") });
  if (fileBacked) {
    const lane = loadPipelines()[0]!;
    lane.spec = `${newRule}. ` + "Context ".repeat(5_000);
    savePipelines([lane]);
  }
  await tickPipelines([], h.ports);
  fs.mkdirSync(loadPipelines()[0]!.worktreeDir!, { recursive: true });
  await tickPipelines([], h.ports);
  const input = h.spawnInputs[0]!;
  const preparedRevision = roleMemoryRevisionToken();
  let requestAttempt = 0;
  const change = (text: string) => {
    if (kind === "rule") write(text);
    if (kind === "request") recordLessonRequest({ project: "fixture", pipelineId: "unrelated", stageId: "build", attempt: ++requestAttempt,
      roleId: "builder", conversationId: "conversation_fixture", at: "2026-11-06T00:00:00Z" });
  };
  input.cwd = path.join(process.env.LLV_STATE_DIR!, `late-dispatch-cwd-${fileBacked}`);
  fs.mkdirSync(input.cwd, { recursive: true });
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, `late-dispatch-registry-${fileBacked}.json`));
  setAgentRegistryForTests(registry);
  const clientModule = await import("@/lib/runtime/client");
  const spawnModule = await import("@/lib/runtime/structuredSpawn");
  const guardModule = await import("@/lib/git/stageAttemptGuard");
  const realSpawn = spawnModule.spawnStructuredConversation;
  const fixtureThreadId = ["00000000", "0000", "4000", "8000", "000000000001"].join("-");
  const resolve = spyOn(accountManager, "resolveProjectSpawn").mockReturnValue({ kind: "available", account: {
    engine: "codex", accountId: "fixture-account", kind: "managed", home: process.env.LLV_STATE_DIR!,
    transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" },
  }});
  const runtime = spyOn(clientModule, "runtimeHostClient").mockReturnValue({
    command: async () => { change(newRule); return undefined; },
    transitionOperation: async () => undefined,
  } as never);
  const guard = spyOn(guardModule, "prepareStageGitGuard").mockResolvedValue({});
  const sent: string[] = [];
  let handedToHost = false;
  const filter = TaskPageWorker.prototype.privacy;
  const worker = spyOn(TaskPageWorker.prototype, "privacy").mockImplementation(function(this: TaskPageWorker, request) {
    return filter.call(this, request);
  });
  const spawn = spyOn(spawnModule, "spawnStructuredConversation").mockImplementation(async launch => await realSpawn(launch, {
    startHost: async () => ({ identity: { threadId: fixtureThreadId, path: path.join(input.cwd, "session.jsonl") },
      health: async () => ({ status: "idle", sessionKey: fixtureThreadId, endpoint: "fixture", pid: process.pid,
        processStartIdentity: "fixture", eventCursor: 0, protocolVersion: "fixture", activeTurnRef: null,
        pendingAttention: [], activeFlags: [], account: { type: "chatgpt", planType: "subscription" } }),
      onStateChange: () => () => {}, release: async () => {} } as never),
    bindHost: async () => () => {},
    publishHost: async () => async () => {},
    deliverFirst: async delivered => {
      sent.push(delivered.prompt);
      if (kind === "rule") expect(delivered.prompt).not.toContain(newRule);
      else expect(delivered.prompt).toContain(newRule);
      change(`${newRule} changed while first delivery was held`);
      let refused = false;
      try { await delivered.authorize?.(); }
      catch (error) { refused = error instanceof Error && error.message.includes("Role-memory privacy changed"); }
      expect(refused).toBe(kind === "rule");
      if (!refused) handedToHost = true;
      return "held";
    },
    processIdentity: () => ({ pid: process.pid, startIdentity: "fixture" }),
    durableSetupTimeoutMs: 2_000,
  }));
  try {
    await defaultPipelinePorts().spawnAgent(input, () => {}, preparePrompt);
    expect(sent).toHaveLength(1);
    if (kind === "rule") {
      expect(sent[0]).not.toContain(newRule);
      expect(sent[0]).toContain("[learned rule]");
    } else expect(roleMemoryRevisionToken()).toBe(preparedRevision);
    const file = sent[0]!.match(/Full (?:stage prompt|specification) file: (.+)\n/)?.[1];
    expect(Boolean(file)).toBe(fileBacked);
    if (file) {
      const fullPrompt = fs.readFileSync(file, "utf8");
      if (kind === "rule") {
        expect(fullPrompt).not.toContain(newRule);
        expect(fullPrompt).toContain("[learned rule]");
      } else expect(fullPrompt).toContain(newRule);
    }
    expect(handedToHost).toBe(kind !== "rule");
    if (kind !== "rule") expect(worker).toHaveBeenCalledTimes(0);
  } finally {
    worker.mockRestore();
    resolve.mockRestore(); runtime.mockRestore(); guard.mockRestore(); spawn.mockRestore(); setAgentRegistryForTests(null);
  }
}, 30_000);

test("continuous memory writes defer the launch and the next stable tick sends once", async () => {
  write(oldRule);
  const h = harness();
  const root = path.join(process.env.LLV_STATE_DIR!, "churn-repo");
  await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build with current privacy", next: null }] as never, { repoDir: root });
  /* The provisioning tick also starts the stage (#4460), so the writes that
     race its launch are in place before it. */
  const exec = h.ports.exec;
  let writes = 0;
  let changing = true;
  h.ports.exec = async (...args) => {
    if (args[1][0] === "rev-parse" && args[1][1] === "--show-toplevel") {
      if (changing) write(`${newRule} version ${++writes}`);
      return { code: 1, stdout: "", stderr: "plain fixture directory" };
    }
    return await exec(...args);
  };
  await tickPipelines([], h.ports);
  expect(writes).toBe(1);
  expect(loadPipelines()[0]!.state).toBe("running");
  expect(loadPipelines()[0]!.cursor?.state).toBe("pending");
  expect(h.spawnInputs).toHaveLength(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryFailures).toBe(1);
  changing = false;
  const restartWait = loadPipelines()[0]!;
  restartWait.runs[0]!.attempts.at(-1)!.roleMemoryWait!.retryAfter = "2099-01-01T00:00:00.000Z";
  savePipelines([restartWait]);
  const releaseControllerCustody = () => {
    const current = loadPipelines()[0]!;
    const attempt = current.runs[0]!.attempts.at(-1)!;
    if (attempt.activation) delete attempt.activation.owner;
    savePipelines([current]);
  };
  releaseControllerCustody();
  const resumed = spawnSync(process.execPath, ["test", import.meta.path, "-t", "resume deferred privacy"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, LLV_ROLE_PRIVACY_RESUME_STATE: process.env.LLV_STATE_DIR,
      LLV_ROLE_PRIVACY_CHURN: "1" },
  });
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(resumed.stderr).toContain("1 pass");
  expect(loadPipelines()[0]!.cursor?.state).toBe("pending");
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryWait?.observations).toBe(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryFailures).toBe(1);
  const retryAfter = loadPipelines()[0]!.runs[0]!.attempts.at(-1)!.roleMemoryWait!.retryAfter;
  write(`${newRule} changed between controller restarts`);
  releaseControllerCustody();
  const changedResume = spawnSync(process.execPath, ["test", import.meta.path, "-t", "resume deferred privacy"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, LLV_ROLE_PRIVACY_RESUME_STATE: process.env.LLV_STATE_DIR },
  });
  expect(changedResume.status, changedResume.stderr).toBe(0);
  expect(changedResume.stderr).toContain("1 pass");
  expect(loadPipelines()[0]!.cursor?.state).toBe("pending");
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryWait?.observations).toBe(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryFailures).toBe(1);
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryWait?.retryAfter).toBe(retryAfter);
  const waiting = loadPipelines()[0]!;
  waiting.runs[0]!.attempts.at(-1)!.roleMemoryWait!.observations = "1" as never;
  waiting.runs[0]!.attempts.at(-1)!.roleMemoryWait!.retryAfter = "1970-01-01T00:00:00.000Z";
  savePipelines([waiting]);
  releaseControllerCustody();
  const malformedResume = spawnSync(process.execPath, ["test", import.meta.path, "-t", "resume deferred privacy"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, LLV_ROLE_PRIVACY_RESUME_STATE: process.env.LLV_STATE_DIR },
  });
  expect(malformedResume.status, malformedResume.stderr).toBe(0);
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryWait?.observations).toBe(0);
  const churnWait = loadPipelines()[0]!;
  churnWait.runs[0]!.attempts.at(-1)!.roleMemoryWait!.observations = 1;
  churnWait.runs[0]!.attempts.at(-1)!.roleMemoryWait!.retryAfter = "1970-01-01T00:00:00.000Z";
  savePipelines([churnWait]);
  releaseControllerCustody();
  const churnResume = spawnSync(process.execPath, ["test", import.meta.path, "-t", "resume deferred privacy"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, LLV_ROLE_PRIVACY_RESUME_STATE: process.env.LLV_STATE_DIR,
      LLV_ROLE_PRIVACY_CHURN: "1", LLV_ROLE_PRIVACY_RESUME_TICKS: "4",
      LLV_ROLE_PRIVACY_NOW_MS: "1000000" },
  });
  expect(churnResume.status, churnResume.stderr).toBe(0);
  expect(churnResume.stderr).toContain("1 pass");
  const resumedRule = roleMemoryCollection(true)?.get("r:r_launch_race");
  expect(resumedRule?.kind === "rule" ? resumedRule.rule : "").toContain("resumed version");
  expect(loadPipelines()[0]!.cursor?.state).toBe("pending");
  expect(loadPipelines()[0]!.runs[0]!.attempts.at(-1)?.roleMemoryFailures).toBe(2);
  for (let cycle = 0; cycle < 3; cycle++) {
    const before = loadPipelines()[0]!;
    const beforeAttempt = before.runs[0]!.attempts.at(-1)!;
    const wait = beforeAttempt.roleMemoryWait!;
    const now = Date.parse(wait.retryAfter) + 1;
    releaseControllerCustody();
    const restarted = spawnSync(process.execPath, ["test", import.meta.path, "-t", "resume deferred privacy"], {
      cwd: process.cwd(), encoding: "utf8", timeout: 20_000,
      env: { ...process.env, LLV_ROLE_PRIVACY_RESUME_STATE: process.env.LLV_STATE_DIR,
        LLV_ROLE_PRIVACY_CHURN: "1", LLV_ROLE_PRIVACY_RESUME_TICKS: "4", LLV_ROLE_PRIVACY_NOW_MS: String(now) },
    });
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(restarted.stderr).toContain("1 pass");
    const after = loadPipelines()[0]!;
    const afterAttempt = after.runs[0]!.attempts.at(-1)!;
    expect(afterAttempt.roleMemoryFailures).toBe(3 + cycle);
    expect(Date.parse(afterAttempt.roleMemoryWait!.retryAfter) - now).toBe(Math.min(30_000, 250 * 2 ** (2 + cycle)));
    expect(after.cursor?.state).toBe("pending");
  }
  changing = false;
  const stableWait = loadPipelines()[0]!;
  stableWait.runs[0]!.attempts.at(-1)!.roleMemoryWait!.observations = 0;
  stableWait.runs[0]!.attempts.at(-1)!.roleMemoryWait!.retryAfter = "1970-01-01T00:00:00.000Z";
  delete stableWait.runs[0]!.attempts.at(-1)!.roleMemoryWait!.ready;
  savePipelines([stableWait]);
  for (let pass = 0; pass < 12 && h.spawnInputs.length === 0; pass++) await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.cursor?.state).toBe("running");
  expect(h.spawnInputs).toHaveLength(1);
  expect(h.spawnInputs[0]!.prompt).not.toContain(newRule);
  expect(h.spawnInputs[0]!.learnedRules).toEqual({ project: loadPipelines()[0]!.project, roleId: "builder" });
}, 60_000);

test.skipIf(!process.env.LLV_ROLE_PRIVACY_RESUME_STATE)("resume deferred privacy after a controller process restart", async () => {
  const ownState = process.env.LLV_STATE_DIR!;
  process.env.LLV_STATE_DIR = process.env.LLV_ROLE_PRIVACY_RESUME_STATE!;
  try {
    const h = harness();
    if (process.env.LLV_ROLE_PRIVACY_NOW_MS) {
      const now = Number(process.env.LLV_ROLE_PRIVACY_NOW_MS);
      h.ports.now = () => new Date(now).toISOString();
    }
    if (process.env.LLV_ROLE_PRIVACY_CHURN === "1" || process.env.LLV_ROLE_PRIVACY_RETRY_CHURN === "1") {
      const exec = h.ports.exec;
      let writes = 0;
      h.ports.exec = async (...args) => {
        if (args[1][0] === "rev-parse" && args[1][1] === "--show-toplevel") {
          write(`${newRule} resumed version ${++writes}`);
          return { code: 1, stdout: "", stderr: "plain fixture directory" };
        }
        return await exec(...args);
      };
    }
    const current = loadPipelines()[0]!;
    expect(current.cursor?.state, JSON.stringify({ stateDetail: current.stateDetail,
      attempt: current.runs[0]!.attempts.at(-1), spawnInputs: h.spawnInputs })).toBe("pending");
    const passes = Number(process.env.LLV_ROLE_PRIVACY_RESUME_TICKS ?? "1");
    for (let pass = 0; pass < passes; pass++) await tickPipelines([], h.ports);
    const resumed = loadPipelines()[0]!;
    if (resumed.cursor?.state === "pending") {
      expect(h.spawnInputs).toHaveLength(0);
    } else {
      expect(resumed.cursor?.state, JSON.stringify({ stateDetail: resumed.stateDetail,
        attempt: resumed.runs[0]!.attempts.at(-1), spawnInputs: h.spawnInputs })).toBe("spawning");
      expect(resumed.runs[0]!.attempts.at(-1)?.activation?.phase, JSON.stringify({ stateDetail: resumed.stateDetail,
        attempt: resumed.runs[0]!.attempts.at(-1), spawnInputs: h.spawnInputs })).toBe("reserved");
    }
  } finally { process.env.LLV_STATE_DIR = ownState; }
}, 15_000);

test.each(["reservation", "git-guard"] as const)("expired activation during %s settles its reserved production spawn receipt without dispatch", async boundary => {
  savePipelines([]);
  const h = harness();
  await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null }] as never,
    { repoDir: path.join(process.env.LLV_STATE_DIR!, "expired-activation-repo") });
  await tickPipelines([], h.ports);
  fs.mkdirSync(loadPipelines()[0]!.worktreeDir!, { recursive: true });
  await tickPipelines([], h.ports);
  const input = h.spawnInputs[0]!;
  input.cwd = path.join(process.env.LLV_STATE_DIR!, "expired-activation-cwd");
  fs.mkdirSync(input.cwd, { recursive: true });
  const binary = path.join(process.env.LLV_STATE_DIR!, "expired-activation-codex");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o700 });
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "expired-activation-registry.json"));
  setAgentRegistryForTests(registry);
  const clientModule = await import("@/lib/runtime/client");
  const spawnModule = await import("@/lib/runtime/structuredSpawn");
  const guardModule = await import("@/lib/git/stageAttemptGuard");
  const lease = new OperationLease();
  const resolve = spyOn(accountManager, "resolveProjectSpawn").mockReturnValue({ kind: "available", account: {
    engine: "codex", accountId: "fixture-account", kind: "managed", home: process.env.LLV_STATE_DIR!,
    transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" },
  } });
  const client = spyOn(clientModule, "runtimeHostClient").mockReturnValue({} as never);
  const guard = spyOn(guardModule, "prepareStageGitGuard").mockImplementation(async () => {
    if (boundary === "git-guard") lease.expire();
    return {};
  });
  const spawn = spyOn(spawnModule, "spawnStructuredConversation").mockImplementation(async () => {
    throw new Error("expired activation reached runtime dispatch");
  });
  try {
    const launch = lease.run(() => defaultPipelinePorts().spawnAgent(input, async () => {
      if (boundary === "reservation") lease.expire();
    }));
    await expect(launch).rejects.toBeInstanceOf(OperationLeaseExpiredError);
    const receipt = registry.spawnReceiptForClientAttempt(input.clientAttemptId);
    expect(receipt).toMatchObject({ state: "failed" });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    resolve.mockRestore(); client.mockRestore(); guard.mockRestore(); spawn.mockRestore();
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("corrupt role memory remains a visible launch refusal", async () => {
  write(oldRule);
  const { Database } = await import("bun:sqlite");
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  db.query("UPDATE state_rows SET value_json = ? WHERE collection = 'role_memory' AND row_key = 'r:r_launch_race'")
    .run(JSON.stringify({ kind: "rule", id: 7, rule: oldRule }));
  db.close();
  const h = harness();
  await create(h.ports, [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build with current privacy", next: null }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.stateDetail).toContain("role memory could not be read");
  expect(loadPipelines()[0]!.stateDetail).not.toContain(oldRule);
  expect(h.spawnInputs).toHaveLength(0);
}, 30_000);
