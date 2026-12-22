import { afterAll, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentRegistry, type ProcessIdentity } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { procBackend } from "@/lib/proc";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { stopFixtureIdentity } from "@/lib/testing/fixtureProcess";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { AgentScopeIdentity } from "./agentScope";
import { backgroundCommandSpare } from "./backgroundCommandSpare";
import type { RuntimeHostClient } from "./client";
import { orphanWriterTree } from "./fixtures/orphanWriterTree";
import { stopOrphanedStructuredHost, stopTerminalStructuredOrphan } from "./registry";
import { spawnStructuredConversation } from "./structuredSpawn";

/* A Viewer release orphans a busy Claude engine; recovery stops it and
   resumes the conversation. A command the agent ran in the background (a
   remote test-runner client an hour into its job) was in that engine's tree
   and died with it (16.12 deploy). Recovery now leaves the commands the
   transcript holds running, and the conversation resumes beside them. */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-restart-background-"));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const T0 = Date.parse("2026-12-16T21:00:00.000Z");
const GONE_VIEWER = { pid: 2_000_000_311, startIdentity: "gone-viewer" };

function backgroundStart(taskId: string) {
  return {
    type: "user",
    timestamp: new Date(T0).toISOString(),
    message: { role: "user", content: [{ tool_use_id: `toolu_${taskId}`, type: "tool_result", content: `Command running in background with ID: ${taskId}.` }] },
    toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: taskId },
  };
}

/* The turn that started the command has ended; only the command runs on.
   The registry's turn marker is left set, as an orphan's stays once nobody
   reads its events: the transcript proves it stale. An orphan whose turn is
   still open is never stopped (structuredRecovery.test.ts). */
function turnEnded(at: number) {
  return { type: "assistant", timestamp: new Date(at).toISOString(),
    message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "started in the background" }] } };
}

function completed(taskId: string) {
  return { type: "user", timestamp: new Date(T0 + 1_000).toISOString(), message: { role: "user",
    content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>` } };
}

async function orphan(options: { taskReported?: boolean } = {}) {
  const directory = fs.mkdtempSync(path.join(sandbox, "orphan-"));
  const sessionId = crypto.randomUUID();
  const taskId = "bpxrk164j";
  const tasks = path.join(directory, "claude-1000", "-encoded-cwd", sessionId, "tasks");
  fs.mkdirSync(tasks, { recursive: true });
  const output = path.join(tasks, `${taskId}.output`);
  const tree = await orphanWriterTree({ backgroundTaskOutput: output });
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, [backgroundStart(taskId), turnEnded(T0), ...options.taskReported ? [completed(taskId), turnEnded(T0 + 2_000)] : []]
    .map(record => `${JSON.stringify(record)}\n`).join(""));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const key = { engine: "claude" as const, sessionId };
  const scope: AgentScopeIdentity = { unit: "delegatus-agent-claude-restartfixture.scope", bootEpoch: tree.engine.bootEpoch! };
  registry.ensureConversation("claude", artifactPath, null);
  registry.upsert({
    key, artifactPath, cwd: directory, accountId: null, status: "live", host: null,
    structuredHost: {
      kind: "claude-broker", endpoint: `stdio:${tree.engine.pid}`, process: tree.engine, scope, eventCursor: 0,
      protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: "turn-open", pendingAttention: [], activeFlags: [],
    },
    claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(GONE_VIEWER)}`, pendingAction: null,
  });
  const foreign: ProcessIdentity[] = [];
  /* The scope as systemd would report it: whatever of the fixture still runs,
     plus any foreign process a case places there. */
  const scopeProcesses = async () => [tree.engine, tree.tool, ...foreign]
    .filter(identity => processIdentityStatus(identity) === "alive" && !procBackend.processExited(identity.pid))
    .map(identity => identity.pid);
  const outputGrows = async () => {
    const before = fs.statSync(output).size;
    await new Promise(resolve => setTimeout(resolve, 200));
    return fs.statSync(output).size > before;
  };
  return {
    registry, key, scope, tree, foreign, scopeProcesses, outputGrows, row: () => registry.readOnlySnapshot().entries[`claude:${sessionId}`]!,
    resumeClaim: () => registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true }),
    async close() {
      registry.close();
      for (const identity of foreign) await stopFixtureIdentity(identity).catch(() => undefined);
      await tree.stop();
    },
  };
}

const stopOptions = { admittedAt: null, now: () => T0 + 10 * 60_000, graceMs: 0, refusedHoldMs: 60_000 };

test("a restart's orphan stop ends the engine and leaves its running background command writing", async () => {
  const s = await orphan();
  try {
    const stop = await stopOrphanedStructuredHost(s.registry, s.key, stopOptions,
      { scopeLoadState: async () => "loaded", scopeProcesses: s.scopeProcesses });
    expect(stop).toEqual({ state: "stopped" });
    expect(s.tree.engineAlive()).toBe(false);
    // The command and its output survive, so the resumed agent reads its result.
    expect(s.tree.toolAlive()).toBe(true);
    expect(await s.outputGrows()).toBe(true);
    // The row released the old scope to the command: the resume claims it.
    expect(s.row().structuredHost?.scope ?? null).toBeNull();
    expect(s.row().structuredTerminationSurvivors ?? []).toEqual([]);
    expect(s.resumeClaim()?.claimOwner).toContain(`"pid":${process.pid}`);
    expect(s.tree.toolAlive()).toBe(true);
  } finally { await s.close(); }
}, 20_000);

test("a background command that already reported ends with the orphan's tree", async () => {
  const s = await orphan({ taskReported: true });
  try {
    const stop = await stopOrphanedStructuredHost(s.registry, s.key, stopOptions,
      { scopeLoadState: async () => "not-found", scopeProcesses: s.scopeProcesses });
    expect(stop).toEqual({ state: "stopped" });
    expect(s.tree.engineAlive()).toBe(false);
    expect(s.tree.toolAlive()).toBe(false);
  } finally { await s.close(); }
}, 20_000);

test("a foreign process left in the scope keeps refusing the resume, and the spared command is never signalled", async () => {
  const s = await orphan();
  const foreign = Bun.spawn(["sleep", "300"]);
  try {
    s.foreign.push(captureProcessIdentity(foreign.pid));
    const stop = await stopOrphanedStructuredHost(s.registry, s.key, stopOptions,
      { scopeLoadState: async () => "loaded", scopeProcesses: s.scopeProcesses });
    // The engine went down; the row keeps the scope, so the stop reports no success.
    expect(stop.state).not.toBe("stopped");
    expect(s.tree.engineAlive()).toBe(false);
    expect(s.tree.toolAlive()).toBe(true);
    expect(processIdentityStatus(s.foreign[0]!)).toBe("alive");
    expect(s.row().structuredHost?.scope).toEqual(s.scope);
    expect(s.resumeClaim()).toBeNull();
  } finally {
    foreign.kill("SIGKILL");
    await foreign.exited;
    await s.close();
  }
}, 20_000);

test("an unreadable scope refuses the release and leaves the row's scope recorded", async () => {
  const s = await orphan();
  try {
    const stop = await stopOrphanedStructuredHost(s.registry, s.key, stopOptions, {
      scopeLoadState: async () => "loaded",
      scopeProcesses: async () => { throw new Error("agent scope control group is unavailable"); },
    });
    expect(stop.state).not.toBe("stopped");
    expect(s.tree.toolAlive()).toBe(true);
    expect(s.row().structuredHost?.scope).toEqual(s.scope);
    expect(s.resumeClaim()).toBeNull();
  } finally { await s.close(); }
}, 20_000);

test("an engine that died on its own beside its running command no longer blocks the resume", async () => {
  const s = await orphan();
  try {
    await stopFixtureIdentity(s.tree.engine);
    expect(s.tree.engineAlive()).toBe(false);
    s.registry.upsert({ ...s.row(), status: "dead", claimOwner: null });
    expect(s.resumeClaim()).toBeNull();
    expect(await stopTerminalStructuredOrphan(s.registry, s.key,
      { scopeLoadState: async () => "loaded", scopeProcesses: s.scopeProcesses })).toBe(true);
    expect(s.tree.toolAlive()).toBe(true);
    expect(await s.outputGrows()).toBe(true);
    expect(s.resumeClaim()?.claimOwner).toContain(`"pid":${process.pid}`);
  } finally { await s.close(); }
}, 20_000);

test("the spare covers a command's descendants and nothing that left its chain", () => {
  const session = "fixture-session-spare";
  const descriptors = new Map<number, string>([
    [20, `/tmp/claude-1000/-cwd/${session}/tasks/bpxrk164j.output`],
    [30, `/tmp/claude-1000/-cwd/${session}/tasks/bfinished.output`],
    [40, `/tmp/claude-1000/-cwd/other-session/tasks/bpxrk164j.output`],
    [50, `/tmp/claude-1000/-cwd/${session}/tasks/bpxrk164j.output (deleted)`],
  ]);
  const spare = backgroundCommandSpare(session, ["bpxrk164j"], (pid, fd) => fd === 1 ? descriptors.get(pid) ?? null : null)!;
  // engine 10 → command shell 20 → client 21 → ssh 22; finished task 30; another session's 40.
  const parents = new Map([[10, 1], [20, 10], [21, 20], [22, 21], [30, 10], [40, 10], [50, 10], [60, 1]]);
  expect([...spare.spared([10, 20, 21, 22, 30, 40, 50], parents)].sort((a, b) => a - b)).toEqual([20, 21, 22, 50]);
  expect(spare.covers([20, 21, 22], parents)).toBe(true);
  // A daemon that reparented away from the command proves nothing.
  expect(spare.covers([20, 21, 60], parents)).toBe(false);
  expect(spare.covers([30], parents)).toBe(false);
  expect(spare.covers([], parents)).toBe(false);
  expect(backgroundCommandSpare(session, [])).toBeNull();
  expect(backgroundCommandSpare("../escape", ["bpxrk164j"])).toBeNull();
});

function runtimeClient(journal: RuntimeJournal): RuntimeHostClient {
  return {
    readSession: async (identity) => journal.readSession(identity),
    snapshot: async () => journal.snapshot(),
    events: async (after) => journal.replay(after),
    waitEvents: async (after) => journal.replay(after),
    append: async (event) => journal.append(event),
    appendSessionFenced: async (event) => journal.append(event),
    operation: async (event) => journal.append(event),
    command: async (command) => journal.executeOperation(command),
    operationStatus: async (operationId) => journal.operationResult(operationId),
    retryOperation: async (operationId) => journal.retryOperation(operationId),
    producerCursor: async (producerKind, eventKeyPrefix) => journal.producerCursor(producerKind, eventKeyPrefix),
    effectBatch: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (operationId, status, details) => journal.transitionOperation(operationId, status, details),
  } as RuntimeHostClient;
}

/* After that stop the 16.12 resume's setup died before staging. Its receipt
   was failed later, and its claim stayed on the row owned by the live Viewer,
   so every send answered "structured resume host claim is unavailable" until
   the stage was retried. */
async function abandonedResume(options: { earlierLaunchOpen: boolean }) {
  const sessionId = crypto.randomUUID();
  const cwd = fs.mkdtempSync(path.join(sandbox, "abandoned-resume-"));
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), () => true, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const launchProfile = emptyLaunchProfile({ cwd, model: "gpt-5.6-luna" });
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-subscription");
  const key = { engine: "codex" as const, sessionId };
  registry.upsert({ key, artifactPath, cwd, accountId: "codex-subscription", launchProfile, status: "dead", host: null,
    structuredHost: null, claimEpoch: 1, claimOwner: null, pendingAction: null });
  const begin = () => {
    const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd, transport: "structured", accountId: "codex-subscription",
      conversationId: conversation.id, purpose: "resume-successor", expectedArtifactPath: artifactPath, launchProfile });
    if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
    return begun.receipt;
  };
  // The earlier resume: it claims the row with pending columns, as a resume
  // does before starting its engine, and its setup then dies unstaged.
  const earlier = begin();
  const claimed = registry.claimStructuredHost(key, captureProcessIdentity(process.pid), {
    allowUnhosted: true,
    setupHost: { kind: "codex-app-server", endpoint: "stdio:pending", process: null, eventCursor: 0, protocolVersion: null,
      writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    setupEntry: { artifactPath, cwd, accountId: "codex-subscription", launchProfile },
  });
  expect(claimed?.claimOwner).toContain(`"pid":${process.pid}`);
  if (!options.earlierLaunchOpen) {
    expect(registry.failSpawn(earlier.launchId, "structured setup died unadopted: every recorded setup process exited before identity staging")).toBe(true);
  }
  return { registry, journal, key, cwd, artifactPath, launchProfile, begin, earlier, row: () => registry.readOnlySnapshot().entries[`codex:${sessionId}`]! };
}

async function resume(s: Awaited<ReturnType<typeof abandonedResume>>) {
  const receipt = s.begin();
  const startedHost: string[] = [];
  const outcome = await spawnStructuredConversation({
    engine: "codex", receipt,
    spec: { command: "codex", cwd: s.cwd, windowName: "resume", engine: "codex", transcript: s.artifactPath, launchProfile: s.launchProfile },
    account: { engine: "codex", accountId: "codex-subscription", kind: "managed", home: s.cwd, transcriptRoot: s.cwd, env: { NODE_ENV: "test" } },
    "prompt": "", registry: s.registry, client: runtimeClient(s.journal),
  }, {
    startHost: async () => { startedHost.push(receipt.launchId); throw new Error("fixture host start"); },
  }).then(() => "resolved", (error: Error) => error.message);
  return { outcome, startedHost, receipt };
}

test("a resume after a restart releases the claim an abandoned resume setup left and reaches host start", async () => {
  const s = await abandonedResume({ earlierLaunchOpen: false });
  try {
    const epochBefore = s.row().claimEpoch;
    const resumed = await resume(s);
    expect(resumed.outcome).not.toBe("structured resume host claim is unavailable");
    expect(resumed.startedHost).toEqual([resumed.receipt.launchId]);
    // The new resume claimed past the abandoned epoch; a late step of the old setup is fenced.
    expect(s.row().claimEpoch).toBeGreaterThan(epochBefore);
  } finally { s.journal.close(); s.registry.close(); }
}, 20_000);

test("a resume does not take a claim whose earlier launch is still open", async () => {
  const s = await abandonedResume({ earlierLaunchOpen: true });
  try {
    const before = s.row();
    const resumed = await resume(s);
    expect(resumed.outcome).toBe("structured resume host claim is unavailable");
    expect(resumed.startedHost).toEqual([]);
    expect(s.row()).toMatchObject({ claimOwner: before.claimOwner, claimEpoch: before.claimEpoch });
  } finally { s.journal.close(); s.registry.close(); }
}, 20_000);

test("only this process's own pending claim with no engine is released", () => {
  const directory = fs.mkdtempSync(path.join(sandbox, "release-guard-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  try {
    const artifactPath = path.join(directory, "row.jsonl");
    fs.writeFileSync(artifactPath, "");
    const key = { engine: "codex" as const, sessionId: crypto.randomUUID() };
    const self = captureProcessIdentity(process.pid);
    const pending = { kind: "codex-app-server" as const, endpoint: "stdio:pending", process: null, eventCursor: 0, protocolVersion: null,
      writerClaimEpoch: 2, activeTurnRef: null, pendingAttention: [], activeFlags: [] };
    const base = { key, artifactPath, cwd: directory, accountId: null, status: "dead" as const, host: null, claimEpoch: 2, pendingAction: null };
    // Another live process's claim (the runner's parent) is never this process's to release.
    const other = captureProcessIdentity(process.ppid);
    registry.upsert({ ...base, structuredHost: pending, claimOwner: `structured-host:${JSON.stringify(other)}` });
    expect(registry.releaseAbandonedResumeSetupClaim(key, self, "next")).toBe(false);
    // A row that records an engine is a host, not a pending setup.
    registry.upsert({ ...base, structuredHost: { ...pending, endpoint: "stdio:1", process: other }, claimOwner: `structured-host:${JSON.stringify(self)}` });
    expect(registry.releaseAbandonedResumeSetupClaim(key, self, "next")).toBe(false);
    registry.upsert({ ...base, structuredHost: pending, claimOwner: `structured-host:${JSON.stringify(self)}` });
    expect(registry.releaseAbandonedResumeSetupClaim(key, self, "next")).toBe(true);
    expect(registry.readOnlySnapshot().entries[`codex:${key.sessionId}`]).toMatchObject({ claimOwner: null, claimEpoch: 2 });
  } finally {
    registry.close();
  }
});
