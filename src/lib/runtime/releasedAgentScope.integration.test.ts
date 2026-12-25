import { afterAll, expect, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry, setAgentRegistryForTests, type ProcessIdentity, type RegistryFile } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import * as seatRecovery from "@/lib/monitor/seatHostRecovery";
import { captureProcessIdentity, processIdentityStatus, systemBootEpoch } from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { stopFixtureIdentity } from "@/lib/testing/fixtureProcess";
import { RuntimeJournal } from "@/runtime-host/journal";
import { stopPipelineStageAgent } from "@/lib/pipelines/engine";
import { probePipelineStageHostTermination } from "@/lib/pipelines/hostTermination";
import * as agentScope from "./agentScope";
import type { AgentScopeIdentity } from "./agentScope";
import * as leftovers from "./agentScopeLeftovers";
import * as spare from "./backgroundCommandSpare";
import type { RuntimeHostClient } from "./client";
import { determined } from "./determinable";
import { orphanWriterTree } from "./fixtures/orphanWriterTree";
import * as control from "./structuredHostControl";
import { runStructuredHostRetirementSweep } from "./structuredHostRetirement";
import { dispatchStructuredControl } from "./structuredControls";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";
import { kickStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { stopTerminalStructuredOrphan } from "./registry";
import { spawnStructuredConversation } from "./structuredSpawn";

/* 24.12: an engine exited while scripts it had detached still ran in its
   scope. The row kept that scope, so every wake, message and resume of the
   conversation answered "structured resume host claim is unavailable" for 14
   minutes. A resume now puts the scope on record, lets go of it and starts
   beside those scripts, and the retirement sweep accounts for them. */

type Engine = "claude" | "codex";
type Role = "conversation" | "seat" | "stage";
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-released-scope-"));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));
const alive = (identity: ProcessIdentity) => processIdentityStatus(identity) === "alive";

function runtimeClient(journal: RuntimeJournal): RuntimeHostClient {
  return {
    readSession: async identity => journal.readSession(identity),
    snapshot: async () => journal.snapshot(),
    events: async after => journal.replay(after),
    waitEvents: async after => journal.replay(after),
    append: async event => journal.append(event),
    appendSessionFenced: async event => journal.append(event),
    operation: async event => journal.append(event),
    command: async command => journal.executeOperation(command),
    operationStatus: async operationId => journal.operationResult(operationId),
    retryOperation: async operationId => journal.retryOperation(operationId),
    producerCursor: async (kind, prefix) => journal.producerCursor(kind, prefix),
    effectBatch: async (kinds, after) => journal.effectBatch(100, kinds, after),
    transitionOperation: async (operationId, status, details) => journal.transitionOperation(operationId, status, details),
  } as RuntimeHostClient;
}

async function ownStage(registry: AgentRegistry, conversationId: `conversation_${string}`, cwd: string) {
  const { pipelineCorpus } = await import("@/lib/pipelines/fixtures/corpus");
  const { savePipelines, pipelineIdentity } = await import("@/lib/pipelines/store");
  Bun.spawnSync(["git", "init", "-q", cwd]);
  fs.writeFileSync(path.join(cwd, ".git", "delegatus-stage-owner"), "fixture");
  const [, lane] = pipelineCorpus(2, 2);
  for (const stage of lane!.stages) if (stage.kind !== "run") Object.assign(stage, { kind: "run" });
  lane!.id = path.basename(cwd).slice("repo-pipeline-".length);
  lane!.repoDir = path.join(path.dirname(cwd), "repo");
  Object.assign(lane!, pipelineIdentity(lane!.id, lane!.task!, lane!.repoDir));
  expect(lane!.worktreeDir).toBe(cwd);
  lane!.state = "running";
  lane!.stateDetail = null;
  lane!.cursor = { ...lane!.cursor!, stageId: "build", state: "running" };
  Object.assign(lane!.runs.find(run => run.stageId === "build")!.attempts.at(-1)!, {
    state: "running", verdict: null, completedAt: null, launchId: "launch-stage", conversationId, error: null });
  savePipelines([lane!]);
  registry.rememberMembership(conversationId, { kind: "pipeline", containerId: lane!.id, role: "builder", slot: "build:2",
    stageId: "build", stageOrder: 0, round: 2, parentConversationId: null });
}

/** A conversation whose engine started a detached writer, both in one scope.
    The scope answers as systemd would: loaded, holding whatever still runs. */
async function exitedAgent(engine: Engine, options: { role?: Role; engineRuns?: boolean; claimOwner?: ProcessIdentity } = {}) {
  const tree = await orphanWriterTree();
  if (!options.engineRuns) {
    await stopFixtureIdentity(tree.engine);
    // Until its parent reaps it, a killed process still answers as alive.
    for (let attempt = 0; attempt < 250 && processIdentityStatus(tree.engine) !== "dead"; attempt += 1) await Bun.sleep(20);
    expect(processIdentityStatus(tree.engine)).toBe("dead");
  }
  const sessionId = crypto.randomUUID();
  const cwd = path.join(sandbox, `repo-pipeline-${sessionId}`);
  const artifactPath = path.join(cwd, `${sessionId}.jsonl`);
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(artifactPath, "");
  const registry = new AgentRegistry(path.join(cwd, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(cwd, "runtime.sqlite"), { structuredHosts: true });
  const accountId = `${engine}-subscription`;
  const launchProfile = emptyLaunchProfile({ cwd, model: engine === "codex" ? "gpt-5.6-luna" : null });
  const conversation = registry.ensureConversation(engine, artifactPath, accountId);
  if (options.role === "seat") {
    registry.rememberMembership(conversation.id, { kind: "orchestrator", containerId: "fixture-project", role: "orchestrator",
      slot: "seat", stageId: null, stageOrder: null, round: null, parentConversationId: null });
  }
  if (options.role === "stage") await ownStage(registry, conversation.id, cwd);
  const key = { engine, sessionId };
  const scope: AgentScopeIdentity = { unit: `delegatus-agent-${engine}-${sessionId.slice(0, 12).replaceAll("-", "")}.scope`, bootEpoch: tree.engine.bootEpoch! };
  registry.upsert({
    key, artifactPath, cwd, accountId, launchProfile, status: options.engineRuns ? "live" : "dead", host: null,
    structuredHost: {
      kind: engine === "codex" ? "codex-app-server" : "claude-broker", endpoint: `stdio:${tree.engine.pid}`, process: tree.engine, scope,
      eventCursor: 0, protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [],
    },
    claimEpoch: 1, pendingAction: null,
    claimOwner: `structured-host:${JSON.stringify(options.claimOwner ?? { pid: 2_000_000_411, startIdentity: "gone-viewer" })}`,
  });
  const extra: ChildProcess[] = [];
  const members: ProcessIdentity[] = [tree.engine, tree.tool];
  const signals: number[] = [];
  const scopeStops: string[] = [];
  const orphanStop = {
    signal: (pid: number) => { signals.push(pid); },
    stopScope: async (target: AgentScopeIdentity) => { scopeStops.push(target.unit); },
    scopeLoadState: async () => "loaded",
    scopeProcesses: async () => members.filter(alive).map(identity => identity.pid),
  };
  const row = () => registry.readOnlySnapshot().entries[`${engine}:${sessionId}`]!;
  return {
    tree, registry, journal, key, rowKey: `${engine}:${sessionId}`, scope, artifactPath, conversation, signals, scopeStops, orphanStop, row,
    /** Another process in the scope, under the command line `argv`. */
    async join(argv: [string, ...string[]]) {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...argv.slice(1)], { argv0: argv[0], stdio: "ignore" });
      extra.push(child);
      const identity = captureProcessIdentity(child.pid!);
      members.push(identity);
      return identity;
    },
    async resume(stop: typeof orphanStop = orphanStop) {
      const begun = beginLegacySpawnFixture(registry, { engine, cwd, transport: "structured", accountId, conversationId: conversation.id,
        purpose: "resume-successor", expectedArtifactPath: artifactPath, launchProfile });
      if (begun.kind !== "created") throw new Error("resume receipt was unavailable");
      const started: Array<{ engine: boolean; leftover: boolean }> = [];
      const outcome = await spawnStructuredConversation({
        engine, receipt: begun.receipt,
        spec: { command: engine, cwd, windowName: "resume", engine, transcript: artifactPath, launchProfile },
        account: { engine, accountId, kind: engine === "codex" ? "managed" : "legacy", home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" } },
        "prompt": "", registry, client: runtimeClient(journal),
      }, {
        orphanStop: stop,
        startHost: async () => {
          started.push({ engine: tree.engineAlive(), leftover: tree.toolAlive() });
          throw new Error("fixture stops at host start");
        },
      }).then(() => "resolved", (error: Error) => error.message);
      return { outcome, started, receipt: registry.readOnlySnapshot().receipts[begun.receipt.launchId]! };
    },
    async close() {
      for (const child of extra) child.kill("SIGKILL");
      journal.close();
      registry.close();
      await tree.stop();
    },
  };
}

for (const engine of ["claude", "codex"] as const) for (const role of ["conversation", "seat", "stage"] as const) {
  test(`a ${engine} ${role} whose engine exited resumes at once beside the process it left running`, async () => {
    const s = await exitedAgent(engine, { role });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const resumed = await s.resume();
      expect(resumed.outcome).toBe("fixture stops at host start");
      expect(resumed.started).toEqual([{ engine: false, leftover: true }]);
      // The leftover ran on: nothing was signalled and its scope was not stopped.
      expect(await s.tree.stillWriting()).toBe(true);
      expect(s.signals).toEqual([]);
      expect(s.scopeStops).toEqual([]);
      // The row let go of the scope, and the scope stays on record under its row.
      expect(s.row().structuredHost?.scope ?? null).toBeNull();
      expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([
        { key: s.rowKey, scope: s.scope, root: s.tree.engine, releasedAt: expect.any(String) },
      ]);
      const released = log.mock.calls.map(call => String(call[0])).filter(line => line.includes(`released ${s.scope.unit}`));
      expect(released).toHaveLength(1);
      expect(released[0]).toContain(`pid ${s.tree.tool.pid} (`);
    } finally { log.mockRestore(); await s.close(); }
  }, 20_000);
}

test("a resume beside a live engine under a live writer claim is refused, and the reason says the engine runs", async () => {
  const s = await exitedAgent("claude", { engineRuns: true, claimOwner: captureProcessIdentity(process.pid) });
  try {
    const before = s.row();
    const resumed = await s.resume();
    expect(resumed.started).toEqual([]);
    expect(s.tree.engineAlive()).toBe(true);
    expect(s.tree.toolAlive()).toBe(true);
    expect(s.signals).toEqual([]);
    expect(s.row()).toEqual(before);
    expect(resumed.outcome).toStartWith("structured resume host claim is unavailable: agent-scope; ");
    expect(resumed.outcome).toContain(`recorded engine pid ${s.tree.engine.pid} is alive`);
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
  } finally { await s.close(); }
}, 20_000);

test("a live writer claim over an exited engine keeps the scope and refuses the resume", async () => {
  const s = await exitedAgent("codex", { claimOwner: captureProcessIdentity(process.pid) });
  try {
    const before = s.row();
    const resumed = await s.resume();
    expect(resumed.started).toEqual([]);
    expect(s.row()).toEqual(before);
    expect(resumed.outcome).toContain(`agent-scope; recorded engine pid ${s.tree.engine.pid} is dead; ${s.scope.unit} holds 1 process: pid ${s.tree.tool.pid} (`);
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
  } finally { await s.close(); }
}, 20_000);

for (const [unreadable, stop] of [
  ["state", { scopeLoadState: async () => { throw new Error("agent scope control is unavailable"); }, scopeProcesses: async () => { throw new Error("agent scope control is unavailable"); } }],
  ["process list", { scopeProcesses: async () => { throw new Error("agent scope control group is unavailable"); } }],
] as const) {
  test(`a scope whose ${unreadable} cannot be read refuses the resume and says so`, async () => {
    const s = await exitedAgent("claude");
    try {
      const before = s.row();
      const resumed = await s.resume({ ...s.orphanStop, ...stop });
      expect(resumed.started).toEqual([]);
      expect(s.row()).toEqual(before);
      expect(s.tree.toolAlive()).toBe(true);
      expect(s.signals).toEqual([]);
      expect(resumed.outcome).toContain(`agent-scope; recorded engine pid ${s.tree.engine.pid} is dead; its cleanup refused: agent scope control`);
      expect(resumed.outcome).toContain(`; ${s.scope.unit} cannot be read: agent scope control`);
      expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
    } finally { await s.close(); }
  }, 20_000);
}

/* The recorded pid can be a wrapper that died before the engine it started. */
for (const [engine, argv] of [
  ["claude", ["claude", "-p", "--input-format", "stream-json"]],
  ["codex", ["codex", "app-server"]],
] as const) {
  test(`a ${engine} engine still running in the scope of a dead wrapper refuses the resume`, async () => {
    const s = await exitedAgent(engine);
    try {
      const survivor = await s.join([...argv]);
      const before = s.row();
      const resumed = await s.resume();
      expect(resumed.started).toEqual([]);
      expect(s.row()).toEqual(before);
      expect(alive(survivor)).toBe(true);
      expect(s.signals).toEqual([]);
      expect(resumed.outcome).toContain(`${s.scope.unit} holds 2 processes: `);
      expect(resumed.outcome).toContain(`pid ${survivor.pid} (`);
      expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
    } finally { await s.close(); }
  }, 20_000);
}

test("an adoption in progress keeps the scope and refuses the resume by name", async () => {
  const s = await exitedAgent("codex");
  try {
    const begun = beginLegacySpawnFixture(s.registry, { engine: "codex", cwd: path.dirname(s.artifactPath), transport: "structured",
      launchProfile: emptyLaunchProfile({ cwd: path.dirname(s.artifactPath) }) });
    if (begun.kind !== "created") throw new Error("adoption receipt was unavailable");
    (s.registry as unknown as { mutate(change: (file: RegistryFile) => void): void }).mutate(file => {
      Object.assign(file.receipts[begun.receipt.launchId]!, { key: s.key,
        hostSetup: { phase: "executing", processes: [captureProcessIdentity(process.pid)], adoptionClaimEpoch: 1 } });
    });
    const resumed = await s.resume();
    expect(resumed.started).toEqual([]);
    expect(s.row().structuredHost?.scope).toEqual(s.scope);
    expect(s.tree.toolAlive()).toBe(true);
    expect(resumed.outcome).toStartWith("structured resume host claim is unavailable: adoption-pending; ");
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
  } finally { await s.close(); }
}, 20_000);

test("a refusal names at most five processes by pid, age and a bounded command without its secrets, in the receipt and one log line", async () => {
  const s = await exitedAgent("claude");
  const secret = ["ghp", "a1B2".repeat(9)].join("_");
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const engineMember = await s.join(["claude", "-p", "--input-format", "stream-json"]);
    await s.join([`worker --token=${secret}`]);
    for (let index = 0; index < 5; index += 1) await s.join([`worker ${"long-argument ".repeat(30)}`]);
    const resumed = await s.resume();
    const reason = resumed.outcome;
    expect(reason).toContain(`${s.scope.unit} holds 8 processes: pid ${engineMember.pid} (`);
    expect(reason).toContain(`pid ${s.tree.tool.pid} (`);
    const list = reason.slice(reason.indexOf("processes: ") + "processes: ".length);
    expect(list).toEndWith("; and 3 more");
    const commands = list.slice(0, -"; and 3 more".length).split(/(?:^|; )pid \d+ \((?:\d+s|\d+m|\d+h\d+m|age unknown)\) /).slice(1);
    expect(commands).toHaveLength(5);
    for (const command of commands) {
      expect(command.length).toBeGreaterThan(0);
      expect(command.length).toBeLessThanOrEqual(120);
    }
    expect(reason).not.toContain(secret.slice(0, 12));
    // The stored reason is the whole one, and one log line carries it.
    expect(resumed.receipt.error).toBe(reason);
    const refused = log.mock.calls.map(call => String(call[0])).filter(line => line.includes(`resume of ${s.rowKey} refused`));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain(reason.slice("structured resume host claim is unavailable: ".length));
  } finally { log.mockRestore(); await s.close(); }
}, 20_000);

/* A command line carries credentials in more forms than a redactor knows. */
const opaque = ["q7Zp", "L2mXv9TtRk4WbN8s"].join("");
const credentialArguments: [string, ...string[]][] = [
  ["curl", "-H", `Authorization: Bearer ${opaque}`],
  ["curl", "-H", `Authorization: Basic ${opaque}`],
  ["curl", "-b", `session ${opaque}`],
  ["curl", "-u", `user:${opaque}`],
  ["worker", "--token", opaque],
  ["worker", "--password", opaque],
  ["sshpass", "-p", opaque],
  ["psql", `postgres://app:${opaque}@db/x`],
  [`worker --token ${opaque}`],
  [`TOKEN=${opaque}`],
];
for (const blocked of [true, false]) {
  test(`no part of a credential on a leftover's command line reaches ${blocked ? "a refusal's reason, receipt or log" : "the log line of a release"}`, async () => {
    for (let at = 0; at < credentialArguments.length; at += 4) {
      const s = await exitedAgent("claude");
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        if (blocked) await s.join(["claude", "-p", "--input-format", "stream-json"]);
        const named = [];
        for (const argv of credentialArguments.slice(at, at + 4)) named.push(await s.join(argv));
        const resumed = await s.resume();
        expect(resumed.started).toHaveLength(blocked ? 0 : 1);
        const lines = log.mock.calls.map(call => call.map(part => typeof part === "string" ? part : JSON.stringify(part)).join(" "));
        const line = lines.find(text => text.includes(blocked ? `resume of ${s.rowKey} refused` : `released ${s.scope.unit}`))!;
        // Each process is still named, so the check below is about its arguments.
        for (const process of blocked ? named.slice(0, 3) : named) expect(line).toContain(`pid ${process.pid} (`);
        for (const text of [resumed.outcome, resumed.receipt.error ?? "", ...lines]) {
          for (let start = 0; start + 6 <= opaque.length; start += 1) expect(text).not.toContain(opaque.slice(start, start + 6));
        }
      } finally { log.mockRestore(); await s.close(); }
    }
  }, 60_000);
}

for (const [what, why] of [["an engine", "it is an engine process"], ["an unidentifiable process", "it cannot be identified"]] as const) {
  test(`a refusal names ${what} beyond the fifth member first and says why it blocks`, async () => {
    const s = await exitedAgent("claude");
    const log = spyOn(console, "error").mockImplementation(() => {});
    const readArgv = procBackend.readArgv;
    let hidden = 0;
    const argv = spyOn(procBackend, "readArgv").mockImplementation(pid => pid === hidden ? [] : readArgv(pid));
    try {
      for (let index = 0; index < 5; index += 1) await s.join([`worker${index}`]);
      const blocker = await s.join(what === "an engine" ? ["claude", "-p", "--input-format", "stream-json"] : ["worker5"]);
      if (what !== "an engine") hidden = blocker.pid;
      const { outcome, started } = await s.resume();
      expect(started).toEqual([]);
      const line = log.mock.calls.map(call => String(call[0])).find(text => text.includes(`resume of ${s.rowKey} refused`))!;
      for (const text of [outcome, line]) {
        expect(text).toContain(`its cleanup refused: the agent scope cannot be released over pid ${blocker.pid}: ${why}`);
        expect(text).toMatch(new RegExp(`holds 7 processes: pid ${blocker.pid} \\([^)]*\\) [\\w ]+ \\[blocks: ${why}\\]; pid `));
      }
    } finally { argv.mockRestore(); log.mockRestore(); await s.close(); }
  }, 20_000);
}

test("a cleanup without a resume logs the process that keeps the scope", async () => {
  const s = await exitedAgent("claude");
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const blocker = await s.join(["claude", "-p", "--input-format", "stream-json"]);
    expect(await stopTerminalStructuredOrphan(s.registry, s.key, s.orphanStop)).toBe(false);
    const lines = log.mock.calls.map(call => String(call[0])).filter(text => text.includes(`cleanup of exited host ${s.rowKey} refused`));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`holds 2 processes: pid ${blocker.pid} (`);
  } finally { log.mockRestore(); await s.close(); }
}, 20_000);

test("a stage's host is not proven gone while the scope it released is loaded or unreadable", async () => {
  const s = await exitedAgent("claude", { role: "stage" });
  setAgentRegistryForTests(s.registry);
  try {
    const target = { stageId: "build", attempt: 2, conversationId: s.conversation.id, agentPath: s.artifactPath, paneId: null, launchId: "launch-stage" };
    const probe = async (scopeState: (unit: string) => Promise<string>) =>
      (await probePipelineStageHostTermination(target, { owner: "released", identities: [], scopeState })).terminated;
    expect(await probe(async () => "loaded")).toBe(false);
    expect(await stopTerminalStructuredOrphan(s.registry, s.key, s.orphanStop)).toBe(true);
    expect(s.row().structuredHost?.scope ?? null).toBeNull();
    expect(await probe(async () => "loaded")).toBe(false);
    expect(await probe(async () => { throw new Error("agent scope control is unavailable"); })).toBe(false);
    // Another conversation's released scope says nothing about this one.
    const [own] = await leftovers.releasedAgentScopes(s.registry.filename);
    const foreign = { ...own!, key: "claude:another-session", scope: { ...s.scope, unit: "delegatus-agent-claude-foreign00000.scope" } };
    await leftovers.recordReleasedAgentScope(s.registry.filename, foreign);
    expect(await probe(async unit => unit === foreign.scope.unit ? "loaded" : "not-found")).toBe(true);
    // A record that cannot be read names no row, so its unit counts here until it is gone.
    fs.writeFileSync(path.join(`${s.registry.filename}.released-scopes`, `${foreign.scope.unit}.json`), "{");
    expect(await probe(async unit => unit === foreign.scope.unit ? "loaded" : "not-found")).toBe(false);
    expect(await probe(async () => "not-found")).toBe(true);
  } finally { setAgentRegistryForTests(null); await s.close(); }
}, 20_000);

/** systemd's side of an explicit stop: ends the leftover, or refuses. */
function scopeStop(s: Awaited<ReturnType<typeof exitedAgent>>) {
  const stopped: string[] = [];
  const state = { refuse: false };
  const stop = spyOn(agentScope, "stopAgentScope").mockImplementation(async (scope, options) => {
    await options.authorizeAsync?.();
    options.authorize();
    if (state.refuse) throw new Error("agent scope survived termination");
    stopped.push(scope.unit);
    if (scope.unit === s.scope.unit) await stopFixtureIdentity(s.tree.tool);
  });
  return { stopped, state, restore: () => stop.mockRestore() };
}

for (const successor of [false, true]) {
  test(`Stop ${successor ? "after" : "before"} a successor starts ends what the exited engine left running, and a refused one keeps its record`, async () => {
    const s = await exitedAgent("codex");
    setAgentRegistryForTests(s.registry);
    const client = runtimeClient(s.journal);
    const systemd = scopeStop(s);
    const next = successor ? await orphanWriterTree() : null;
    try {
      expect(await stopTerminalStructuredOrphan(s.registry, s.key, s.orphanStop)).toBe(true);
      const own = next && { unit: "delegatus-agent-codex-successor000.scope", bootEpoch: next.engine.bootEpoch! };
      if (next) s.registry.upsert({ ...s.row(), status: "idle", claimOwner: null, claimEpoch: 2, structuredHost: {
        kind: "codex-app-server", endpoint: `stdio:${next.engine.pid}`, process: next.engine, scope: own!, eventCursor: 0,
        protocolVersion: "fixture", writerClaimEpoch: 2, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
      s.journal.append({ scope: { type: "session", id: s.conversation.id }, kind: "session-status", payload: {
        conversationId: s.conversation.id, sessionKey: s.key, hostKind: "codex-app-server", host: next ? "hosted" : "dead", turn: "idle",
        provenance: "structured", artifactPath: s.artifactPath, capabilities: { steer: true, structuredAttention: true } } });
      await bindStructuredDeliveryQueue([], { registry: s.registry, client });
      systemd.state.refuse = !next;
      const kill = async (operationId: string) => {
        const result = await dispatchStructuredControl({ conversationId: s.conversation.id, path: s.artifactPath, action: "kill", operationId },
          { registry: s.registry, client, enabled: () => true, kick: () => {} });
        expect(result?.status).toBeLessThan(300);
        await kickStructuredDeliveryQueue();
        return s.journal.operationResult(operationId)!.receipt;
      };
      let receipt = await kill("stop-leftovers");
      if (!next) {
        expect(receipt.status).toBe("queued");
        expect(receipt.reason).toContain(`what the exited agent left running in ${s.scope.unit} could not be stopped: agent scope survived termination`);
        expect(s.tree.toolAlive()).toBe(true);
        expect(await leftovers.releasedAgentScopes(s.registry.filename)).toHaveLength(1);
        systemd.state.refuse = false;
        for (let attempt = 0; attempt < 100 && receipt.status !== "delivered"; attempt += 1) {
          await kickStructuredDeliveryQueue();
          receipt = s.journal.operationResult("stop-leftovers")!.receipt;
          if (receipt.status !== "delivered") await Bun.sleep(50);
        }
      }
      expect(receipt.status).toBe("delivered");
      expect(systemd.stopped).toEqual([...own ? [own.unit] : [], s.scope.unit]);
      expect(s.tree.toolAlive()).toBe(false);
      expect(next?.engineAlive() ?? false).toBe(false);
      expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
    } finally {
      await bindStructuredDeliveryQueue([], { registry: s.registry, client: null });
      systemd.restore(); setAgentRegistryForTests(null); await next?.stop(); await s.close();
    }
  }, 30_000);
}

test("an explicit stop of a stage whose host is gone ends its leftovers, and an automatic one spares them", async () => {
  const s = await exitedAgent("claude", { role: "stage" });
  setAgentRegistryForTests(s.registry);
  const systemd = scopeStop(s);
  try {
    expect(await stopTerminalStructuredOrphan(s.registry, s.key, s.orphanStop)).toBe(true);
    const target = { stageId: "build", attempt: 2, conversationId: s.conversation.id, agentPath: s.artifactPath, paneId: null, launchId: "launch-stage" };
    expect(await stopPipelineStageAgent(target, { automatic: true })).toEqual({ outcome: "not-running" });
    expect(await s.tree.stillWriting()).toBe(true);
    systemd.state.refuse = true;
    expect(await stopPipelineStageAgent(target)).toMatchObject({ outcome: "failed", error: expect.stringContaining(s.scope.unit) });
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toHaveLength(1);
    systemd.state.refuse = false;
    expect(await stopPipelineStageAgent(target)).toMatchObject({ outcome: "stopped", detail: expect.stringContaining(s.scope.unit) });
    expect(s.tree.toolAlive()).toBe(false);
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
    expect(await stopPipelineStageAgent(target)).toEqual({ outcome: "not-running" });
  } finally { systemd.restore(); setAgentRegistryForTests(null); await s.close(); }
}, 20_000);

test("ending a host stops its conversation's released scopes only when the stop is explicit", async () => {
  const s = await exitedAgent("claude");
  setAgentRegistryForTests(s.registry);
  const systemd = scopeStop(s);
  try {
    expect(await stopTerminalStructuredOrphan(s.registry, s.key, s.orphanStop)).toBe(true);
    const { pid, startIdentity, bootEpoch } = s.tree.engine;
    const ref = { kind: "structured" as const, pid, startIdentity: startIdentity!, bootEpoch: bootEpoch!, engine: "claude" as const,
      sessionId: s.key.sessionId, conversationId: s.conversation.id, seat: false, turnBusy: false, owned: false, lastActiveAt: null };
    for (const automatic of [{ keepReleasedScopes: true }, { scopeMembers: "verified" as const }]) {
      await control.terminateStructuredHostTree(ref, { ...automatic, orphanAlarmRegistry: s.registry, retireRegistryEntry: () => true });
      expect(systemd.stopped).toEqual([]);
    }
    expect(await control.terminateStructuredHostTree(ref)).toMatchObject({ ok: true });
    expect(systemd.stopped).toEqual([s.scope.unit]);
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
  } finally { systemd.restore(); setAgentRegistryForTests(null); await s.close(); }
}, 20_000);

/* A released scope belongs to no row, so only its record leads the sweep to it. */
test("the retirement sweep reports a released scope while its conversation is in use, stops it once finished and then forgets it", async () => {
  const s = await exitedAgent("claude");
  try {
    expect((await s.resume()).outcome).toBe("fixture stops at host start");
    setAgentRegistryForTests(s.registry);
    const now = Date.now();
    const stopped: string[] = [];
    const sweep = () => runStructuredHostRetirementSweep({
      snapshot: () => s.registry.readOnlySnapshot(), publicationState: () => "ready", now: () => now,
      handoffRows: () => determined([]), durableEventTail: () => determined(0), realtimeBound: () => determined(false),
      orchestratorSeatConversations: () => determined(new Set()), revokedSeatConversations: () => determined(new Set()),
      bootEpoch: () => determined(systemBootEpoch()!), readCursor: () => null, writeCursor: () => {},
      releasedScopesOf: s.registry.filename, scopeTasks: () => 1,
      scopeLoadState: async () => s.tree.toolAlive() ? "loaded" : "not-found",
      stopScope: async (scope, options) => { options.authorize(); stopped.push(scope.unit); await stopFixtureIdentity(s.tree.tool); },
      agentScopes: () => s.tree.toolAlive() ? [{ unit: s.scope.unit, tasks: 1 }] : [],
    });
    const finish = (claimOwner: string | null) => s.registry.upsert({ ...s.row(), structuredHost: null, status: "dead", claimOwner, pendingAction: null });

    // The successor holds the conversation: its leftover keeps running and stays reported.
    finish(`structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`);
    fs.utimesSync(s.artifactPath, new Date(now - 48 * 3_600_000), new Date(now - 48 * 3_600_000));
    const inUse = await sweep();
    expect(stopped).toEqual([]);
    expect(s.tree.toolAlive()).toBe(true);
    expect(inUse.leftoverScopes).toEqual([{ unit: s.scope.unit, tasks: 1, reason: "agent-ended", key: s.rowKey, conversationId: s.conversation.id }]);

    finish(null);
    const finished = await sweep();
    expect(stopped).toEqual([s.scope.unit]);
    expect(s.tree.toolAlive()).toBe(false);
    expect(finished.scopesStopped).toEqual([{ key: s.rowKey, conversationId: s.conversation.id, unit: s.scope.unit, tasks: 1 }]);
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
  } finally { setAgentRegistryForTests(null); await s.close(); }
}, 20_000);

test("a released scope that ended on its own is forgotten without a stop, and one from an earlier boot too", async () => {
  const s = await exitedAgent("codex");
  try {
    expect((await s.resume()).outcome).toBe("fixture stops at host start");
    setAgentRegistryForTests(s.registry);
    const { releasedAgentScopes, recordReleasedAgentScope } = leftovers;
    const [record] = await releasedAgentScopes(s.registry.filename);
    const earlierBoot = `linux:${["a".repeat(8), "a".repeat(4), "a".repeat(4), "a".repeat(4), "a".repeat(12)].join("-")}:pidns:pid:[1]`;
    await recordReleasedAgentScope(s.registry.filename, { ...record!, scope: { unit: "delegatus-agent-codex-earlierboot0.scope", bootEpoch: earlierBoot } });
    expect(await releasedAgentScopes(s.registry.filename)).toHaveLength(2);
    const asked: string[] = [];
    await stopFixtureIdentity(s.tree.tool);
    await runStructuredHostRetirementSweep({
      snapshot: () => s.registry.readOnlySnapshot(), publicationState: () => "ready",
      handoffRows: () => determined([]), durableEventTail: () => determined(0), realtimeBound: () => determined(false),
      orchestratorSeatConversations: () => determined(new Set()), revokedSeatConversations: () => determined(new Set()),
      bootEpoch: () => determined(systemBootEpoch()!), readCursor: () => null, writeCursor: () => {},
      releasedScopesOf: s.registry.filename, scopeLoadState: async scope => { asked.push(scope.unit); return "not-found"; },
      stopScope: async () => { throw new Error("a collected scope must not be stopped"); },
    });
    // A unit name from another boot could name a different scope now, so systemd is not asked about it.
    expect(asked).toEqual([s.scope.unit]);
    expect(await leftovers.releasedAgentScopes(s.registry.filename)).toEqual([]);
  } finally { setAgentRegistryForTests(null); await s.close(); }
}, 20_000);

test("the seat's own host cleanup releases an exited engine's scope and leaves its work running", async () => {
  const s = await exitedAgent("claude", { role: "seat" });
  setAgentRegistryForTests(s.registry);
  (s.registry as unknown as { mutate(change: (file: RegistryFile) => void): void }).mutate(file => {
    file.conversations[s.conversation.id]!.turn = { ...file.conversations[s.conversation.id]!.turn, state: "idle" };
  });
  const originalTerminate = control.terminateStructuredHostTree;
  const processes = spyOn(spare, "agentScopeProcesses").mockImplementation(s.orphanStop.scopeProcesses);
  const terminate = spyOn(control, "terminateStructuredHostTree").mockImplementation((ref, dependencies) =>
    originalTerminate(ref, { ...dependencies, signal: s.orphanStop.signal, stopScope: s.orphanStop.stopScope, scopeLoadState: s.orphanStop.scopeLoadState }));
  try {
    expect(await seatRecovery.cleanupFailedSeatHost(s.conversation.id, () => false, async () => true)).toBe(false);
    expect(s.row().structuredHost?.scope).toEqual(s.scope);
    expect(await seatRecovery.cleanupFailedSeatHost(s.conversation.id, () => true, async () => true)).toBe(true);
    expect(s.scopeStops).toEqual([]);
    expect(s.signals).toEqual([]);
    expect(await s.tree.stillWriting()).toBe(true);
    expect((await leftovers.releasedAgentScopes(s.registry.filename)).map(record => record.scope)).toEqual([s.scope]);
  } finally { terminate.mockRestore(); processes.mockRestore(); setAgentRegistryForTests(null); await s.close(); }
}, 20_000);
