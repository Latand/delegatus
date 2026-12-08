import { conversationBinding, entryRevision } from "@/lib/agentState/binding";
import { evaluateAgentState, fact, type AgentFacts } from "@/lib/agentState/model";
import { subjectId } from "@/lib/agentState/store";
import { registryHostWork } from "@/lib/agentState/work";
import { readHostExit } from "./hostExit";
import { ownFixtureTree, stopFixtureTree } from "@/lib/testing/fixtureProcess";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";

import { AgentRegistry, setAgentRegistryForTests, type ProcessIdentity, type RegistryFile } from "@/lib/agent/registry";
import type { SessionKey } from "@/lib/agent/sessionKey";
import { procBackend } from "@/lib/proc";
import { systemBootEpoch } from "@/lib/processIdentity";
import type { StructuredHostKillRef } from "@/lib/resources";

import {
  readStructuredHostRecords,
  structuredHostKillRefFromRegistry,
  structuredHostKillRefusal,
  terminateStructuredHostTree,
} from "./structuredHostControl";

const CLAUDE_SESSION = ["019f4906", "3f67", "7b72", "9fbc", "9ec3b5ad1326"].join("-");
const CODEX_SESSION = ["029f4906", "3f67", "7b72", "9fbc", "9ec3b5ad1326"].join("-");
const LANE_CONVERSATION = ["conversation", "9ec3b5ad1326be7f"].join("_");
const SEAT_CONVERSATION = ["conversation", "9ec3b5ad1326bea1"].join("_");
const BOOT_EPOCH = systemBootEpoch();

function entry(over: Record<string, unknown>): Record<string, unknown> {
  return {
    key: { engine: "claude", sessionId: CLAUDE_SESSION },
    artifactPath: `/home/user/.claude/projects/-repo/${CLAUDE_SESSION}.jsonl`,
    cwd: "/repo/worktree",
    accountId: null,
    status: "live",
    host: null,
    structuredHost: { kind: "claude-broker", endpoint: "stdio", process: { pid: 4_100, startIdentity: "4100:start", bootEpoch: BOOT_EPOCH }, eventCursor: 3, protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    claimEpoch: 1,
    claimOwner: null,
    pendingAction: null,
    updatedAt: "2026-08-26T09:00:00.000Z",
    ...over,
  };
}

function conversation(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: LANE_CONVERSATION,
    engine: "claude",
    generations: [{
      id: CLAUDE_SESSION,
      path: `/home/user/.claude/projects/-repo/${CLAUDE_SESSION}.jsonl`,
      accountId: null,
      launchProfile: { cwd: "/repo/worktree", model: "opus", effort: "xhigh", fast: null, permissionMode: null, readOnly: null, allowSubagents: false, mcpServers: [], plugins: [], title: "Structured lane", project: null, parentConversationId: null, role: "worker", goal: null, plan: null },
      historyHash: null,
      host: null,
      createdAt: "2026-08-26T08:00:00.000Z",
      archivedAt: null,
    }],
    agentRole: "builder",
    turn: { state: "idle", source: "assistant", terminalAt: null, observedAt: null },
    createdAt: "2026-08-26T08:00:00.000Z",
    updatedAt: "2026-08-26T09:00:00.000Z",
    ...over,
  };
}

function snapshot(over: {
  entries?: Record<string, unknown>;
  conversations?: Record<string, unknown>;
  memberships?: Record<string, unknown>;
} = {}): RegistryFile {
  return {
    entries: over.entries ?? {},
    conversations: over.conversations ?? {},
    memberships: over.memberships ?? {},
  } as unknown as RegistryFile;
}

const fixtures: ChildProcess[] = [];

function spawnFixtureTree(): { pid: number; startIdentity: string } {
  const child = ownFixtureTree(spawn("/bin/sh", ["-c", "sleep 30 & wait"], { detached: true, stdio: "ignore" }));
  fixtures.push(child);
  const pid = child.pid;
  if (pid === undefined) throw new Error("fixture tree did not start");
  const startIdentity = procBackend.processIdentity(pid);
  if (startIdentity === null) throw new Error("fixture tree has no process identity");
  return { pid, startIdentity };
}

function spawnPersistentWrapperTree(): { pid: number; startIdentity: string } {
  const child = ownFixtureTree(spawn("/bin/sh", ["-c", "trap '' TERM; sleep 30 & wait; while :; do sleep 30; done"], {
    detached: true,
    stdio: "ignore",
  }));
  fixtures.push(child);
  const pid = child.pid;
  if (pid === undefined) throw new Error("fixture wrapper did not start");
  const startIdentity = procBackend.processIdentity(pid);
  if (startIdentity === null) throw new Error("fixture wrapper has no process identity");
  return { pid, startIdentity };
}

function ref(over: Partial<StructuredHostKillRef> & Pick<StructuredHostKillRef, "pid">): StructuredHostKillRef {
  return {
    kind: "structured",
    startIdentity: "0:unmatched",
    bootEpoch: BOOT_EPOCH,
    engine: "claude",
    sessionId: null,
    conversationId: null,
    seat: false,
    turnBusy: false,
    owned: false,
    lastActiveAt: null,
    ...over,
  };
}

afterEach(async () => {
  for (const child of fixtures.splice(0)) await stopFixtureTree(child);
});

test("process-tree retirement preserves a replacement claim acquired during final writer admission", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-host-retirement-custody-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const key = { engine: "claude" as const, sessionId: CLAUDE_SESSION };
  const process = { pid: 424_242, startIdentity: "424242:host", bootEpoch: BOOT_EPOCH };
  const initial = entry({ key, claimEpoch: 1, claimOwner: "structured-host:old",
    structuredHost: { kind: "claude-broker", endpoint: "stdio:old", process, eventCursor: 1,
      protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] } });
  registry.upsert(initial as never);
  setAgentRegistryForTests(registry);
  const original = registry.deliveryWriteOrBusy.bind(registry);
  const admission = spyOn(registry, "deliveryWriteOrBusy").mockImplementation(async (correlation, write) => {
    if (correlation.label !== "termination.retire") return original(correlation, write);
    return original(correlation, () => {
      const current = registry.readOnlySnapshot().entries[`claude:${CLAUDE_SESSION}`]!;
      registry.upsert({ ...current, status: "live", claimEpoch: 2, claimOwner: "structured-host:replacement",
        structuredHost: { ...current.structuredHost!, endpoint: "stdio:replacement", writerClaimEpoch: 2 } });
      return write();
    });
  });
  try {
    const outcome = await terminateStructuredHostTree(ref({
      pid: process.pid, startIdentity: process.startIdentity, bootEpoch: process.bootEpoch,
      engine: "claude", sessionId: CLAUDE_SESSION,
    }), { processIdentity: () => null, pidAlive: () => false, protectedPids: () => new Set() });
    expect(outcome).toMatchObject({ ok: false, status: 409 });
    expect(registry.readOnlySnapshot().entries[`claude:${CLAUDE_SESSION}`]).toMatchObject({
      status: "live", claimEpoch: 2, claimOwner: "structured-host:replacement",
      structuredHost: { endpoint: "stdio:replacement", writerClaimEpoch: 2, process },
    });
  } finally {
    admission.mockRestore();
    setAgentRegistryForTests(null);
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the inventory carries role, model, stage and ownership for every structured host", () => {
  const records = readStructuredHostRecords({
    snapshot: () => snapshot({
      entries: {
        [`claude:${CLAUDE_SESSION}`]: entry({}),
        [`codex:${CODEX_SESSION}`]: entry({
          key: { engine: "codex", sessionId: CODEX_SESSION },
          artifactPath: `/home/user/.codex/sessions/rollout-${CODEX_SESSION}.jsonl`,
          cwd: "/repo/seat",
          structuredHost: { kind: "codex-app-server", endpoint: "stdio", process: { pid: 5_000, startIdentity: "5000:start", bootEpoch: BOOT_EPOCH }, eventCursor: 1, protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: "turn-1", pendingAttention: [], activeFlags: [] },
          updatedAt: "2026-08-26T08:30:00.000Z",
        }),
      },
      conversations: {
        [LANE_CONVERSATION]: conversation({}),
        [SEAT_CONVERSATION]: conversation({
          id: SEAT_CONVERSATION,
          engine: "codex",
          agentRole: "orchestrator",
          turn: { state: "busy", source: "assistant", terminalAt: null, observedAt: null },
          generations: [{
            id: CODEX_SESSION,
            path: `/home/user/.codex/sessions/rollout-${CODEX_SESSION}.jsonl`,
            accountId: null,
            launchProfile: { cwd: "/repo/seat", model: "gpt-5.6", effort: null, fast: null, permissionMode: null, readOnly: null, allowSubagents: true, mcpServers: [], plugins: [], title: "Seat", project: null, parentConversationId: null, role: "root", goal: null, plan: null },
            historyHash: null,
            host: null,
            createdAt: "2026-08-26T08:00:00.000Z",
            archivedAt: null,
          }],
        }),
      },
      memberships: {
        [LANE_CONVERSATION]: [{ conversationId: LANE_CONVERSATION, kind: "pipeline", containerId: "pipeline-1", role: "builder", slot: "stage-1", stageId: "implement", stageOrder: 1, round: null, parentConversationId: null, runtime: null, createdAt: "2026-08-26T08:00:00.000Z" }],
        [SEAT_CONVERSATION]: [{ conversationId: SEAT_CONVERSATION, kind: "orchestrator", containerId: "orchestrator-1", role: "orchestrator", slot: "seat", stageId: null, stageOrder: null, round: null, parentConversationId: null, runtime: null, createdAt: "2026-08-26T08:00:00.000Z" }],
      },
    }),
    owned: (key: SessionKey) => key.engine === "claude",
  });

  expect(records).toEqual([
    {
      agentState: { subject: expect.stringMatching(/^[a-f0-9]{48}$/), state: null, reason: "central agent state is unavailable", quality: "unverified", evaluatedAt: 0, revision: 0 },
      id: `claude:${CLAUDE_SESSION}`,
      engine: "claude",
      sessionId: CLAUDE_SESSION,
      pid: 4_100,
      startIdentity: "4100:start",
      bootEpoch: BOOT_EPOCH,
      cwd: "/repo/worktree",
      path: `/home/user/.claude/projects/-repo/${CLAUDE_SESSION}.jsonl`,
      conversationId: LANE_CONVERSATION,
      title: "Structured lane",
      role: "builder",
      model: "opus",
      stage: "implement",
      seat: false,
      turnBusy: null,
      owned: true,
    },
    {
      agentState: { subject: expect.stringMatching(/^[a-f0-9]{48}$/), state: null, reason: "central agent state is unavailable", quality: "unverified", evaluatedAt: 0, revision: 0 },
      id: `codex:${CODEX_SESSION}`,
      engine: "codex",
      sessionId: CODEX_SESSION,
      pid: 5_000,
      startIdentity: "5000:start",
      bootEpoch: BOOT_EPOCH,
      cwd: "/repo/seat",
      path: `/home/user/.codex/sessions/rollout-${CODEX_SESSION}.jsonl`,
      conversationId: SEAT_CONVERSATION,
      title: "Seat",
      role: "orchestrator",
      model: "gpt-5.6",
      stage: null,
      seat: true,
      turnBusy: null,
      owned: false,
    },
  ]);
});

test("entries without a host process stay out of the inventory", () => {
  const records = readStructuredHostRecords({
    snapshot: () => snapshot({
      entries: {
        "claude:unhosted": entry({ key: { engine: "claude", sessionId: "unhosted" }, structuredHost: null }),
      },
    }),
    owned: () => true,
  });

  expect(records).toEqual([]);
});

test("an owned host ends through the runtime, bound to the process it authorized", async () => {
  const tree = spawnFixtureTree();
  const retired: SessionKey[] = [];
  const terminated: Array<{ key: SessionKey; expected: ProcessIdentity }> = [];

  const outcome = await terminateStructuredHostTree(
    ref({ pid: tree.pid, startIdentity: tree.startIdentity, sessionId: CLAUDE_SESSION, owned: true }),
    {
      terminateOwnedHost: async (key, expected) => { terminated.push({ key, expected }); return true; },
      retireRegistryEntry: (key) => { retired.push(key); },
    },
  );

  expect(outcome).toMatchObject({ ok: true, via: "runtime" });
  expect(terminated).toEqual([{
    key: { engine: "claude", sessionId: CLAUDE_SESSION },
    expected: { pid: tree.pid, startIdentity: tree.startIdentity, bootEpoch: BOOT_EPOCH },
  }]);
  /* Runtime release ends its own host; the controller then retires the row
     using the identities confirmed by the full process-tree sweep. */
  expect(retired).toEqual([{ engine: "claude", sessionId: CLAUDE_SESSION }]);
  expect(procBackend.pidAlive(tree.pid)).toBeFalse();
});

test("a runtime-confirmed exit receives no fallback group signal", async () => {
  let alive = true;
  const signals: number[] = [];
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 5_500, startIdentity: "5500:start", sessionId: CLAUDE_SESSION, owned: true }),
    {
      processIdentity: () => alive ? "5500:start" : null,
      pidAlive: () => alive,
      ppidMap: () => new Map(),
      processGroupId: () => 5_500,
      protectedPids: () => new Set(),
      terminateOwnedHost: async () => {
        alive = false;
        return true;
      },
      signal: (pid) => { signals.push(pid); },
      retireRegistryEntry: () => {},
    },
  );

  expect(outcome).toMatchObject({ ok: true, via: "runtime" });
  expect(signals).toEqual([]);
});

for (const refused of [false, true]) test(`a detached host completing setsid during the receipt write persists its group (refused=${refused})`, async () => {
  const root = refused ? 5_520 : 5_510;
  let running = true;
  let detached = false;
  const signals: number[] = [];
  const captures: number[][] = [];
  const realSync = fs.fsyncSync;
  const sync = spyOn(fs, "fsyncSync").mockImplementation(fd => {
    realSync(fd);
    detached = true;
  });
  try {
    const result = await terminateStructuredHostTree(ref({ pid: root, startIdentity: `${root}:setsid-boundary` }), {
      pidAlive: () => running, processIdentity: pid => running ? `${pid}:setsid-boundary` : null,
      ppidMap: () => new Map(detached ? [[root, 1], [root + 1, root]] : [[root, 1]]), processGroupId: () => detached ? root : 4_000,
      protectedPids: () => new Set(),
      persistCapturedTree: async identities => { captures.push(identities.map(identity => identity.pid)); return !refused || captures.length === 1; },
      signal: (target) => { signals.push(target); running = false; },
    });
    expect(result.ok).toBe(!refused);
    expect(signals).toEqual(refused ? [] : [-root]);
    expect(captures).toEqual([[root], [root, root + 1]]);
    const stop = readHostExit({ pid: root, startIdentity: `${root}:setsid-boundary`, bootEpoch: BOOT_EPOCH })?.stop;
    if (refused) expect(stop).toBeNull();
    else expect(stop).toMatchObject({ path: "structured-host-kill", signal: "SIGTERM" });
  } finally { sync.mockRestore(); }
});

test("a disowned structured session with a live recorded process falls back to its process group (#1324)", async () => {
  const tree = spawnFixtureTree();
  const retired: Array<{ key: SessionKey; expected: ProcessIdentity }> = [];

  const outcome = await terminateStructuredHostTree(
    ref({ pid: tree.pid, startIdentity: tree.startIdentity, sessionId: CLAUDE_SESSION, owned: true }),
    {
      /* No current runtime host matches the recorded process. */
      terminateOwnedHost: async () => false,
      retireRegistryEntry: (key, expected) => { retired.push({ key, expected }); },
    },
  );

  expect(outcome).toMatchObject({ ok: true, via: "process-group" });
  expect(retired).toEqual([{
    key: { engine: "claude", sessionId: CLAUDE_SESSION },
    expected: { pid: tree.pid, startIdentity: tree.startIdentity, bootEpoch: BOOT_EPOCH },
  }]);
  expect(procBackend.pidAlive(tree.pid)).toBeFalse();
});

test("the root identity is rechecked after the runtime handoff and before any signal", async () => {
  const tree = spawnFixtureTree();
  let rebound = false;
  const signals: number[] = [];

  const outcome = await terminateStructuredHostTree(
    ref({ pid: tree.pid, startIdentity: tree.startIdentity, sessionId: CLAUDE_SESSION, owned: true }),
    {
      processIdentity: (pid) => pid === tree.pid && rebound
        ? `${tree.startIdentity}:replacement`
        : procBackend.processIdentity(pid),
      terminateOwnedHost: async () => {
        rebound = true;
        throw new Error("runtime release saw a replacement process");
      },
      signal: (pid) => { signals.push(pid); },
      graceMs: 0,
      deadlineMs: 0,
    },
  );

  expect(outcome).toMatchObject({
    ok: false,
    status: 409,
    stale: true,
    error: expect.stringContaining("identity changed before signalling"),
  });
  expect(signals).toEqual([]);
  expect(procBackend.pidAlive(tree.pid)).toBeTrue();
});

test("a matching pid and start token from another boot receives no signal", async () => {
  const signals: number[] = [];
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 4_242, startIdentity: "4242:start", bootEpoch: "boot-earlier" }),
    {
      processIdentity: () => "4242:start",
      bootEpoch: () => "boot-current",
      pidAlive: () => true,
      ppidMap: () => new Map(),
      processGroupId: () => 4_242,
      protectedPids: () => new Set(),
      terminateOwnedHost: async () => false,
      signal: (pid) => { signals.push(pid); },
      deadlineMs: 0,
    },
  );

  expect(outcome).toMatchObject({
    ok: false,
    status: 409,
    stale: true,
    error: "host has changed — refresh the resource list",
  });
  expect(signals).toEqual([]);
});

test("a kill without a recorded boot epoch is refused with the reason", async () => {
  const signals: number[] = [];
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 4_242, startIdentity: "4242:start", bootEpoch: null }),
    {
      processIdentity: () => "4242:start",
      bootEpoch: () => "boot-current",
      pidAlive: () => true,
      protectedPids: () => new Set(),
      signal: (pid) => { signals.push(pid); },
    },
  );

  expect(outcome).toMatchObject({
    ok: false,
    status: 409,
    error: "host boot epoch is unknown — refresh the resource list",
  });
  expect(signals).toEqual([]);
});

test("a descendant identity change refuses the group signal", async () => {
  const tree = spawnFixtureTree();
  let childPid: number | null = null;
  for (let attempt = 0; attempt < 100 && childPid === null; attempt += 1) {
    childPid = [...procBackend.ppidMap()].find(([, parent]) => parent === tree.pid)?.[0] ?? null;
    if (childPid === null) await Bun.sleep(10);
  }
  if (childPid === null) throw new Error("fixture child did not start");
  let rebound = false;
  const signals: number[] = [];

  const outcome = await terminateStructuredHostTree(
    ref({ pid: tree.pid, startIdentity: tree.startIdentity, sessionId: CLAUDE_SESSION, owned: true }),
    {
      processIdentity: (pid) => pid === childPid && rebound
        ? `${procBackend.processIdentity(pid)}:replacement`
        : procBackend.processIdentity(pid),
      terminateOwnedHost: async () => {
        rebound = true;
        return false;
      },
      signal: (pid) => { signals.push(pid); },
      graceMs: 0,
      deadlineMs: 0,
    },
  );

  expect(outcome).toMatchObject({
    ok: false,
    status: 409,
    error: expect.stringContaining(`process ${childPid} identity changed before signalling`),
  });
  expect(signals).toEqual([]);
  expect(procBackend.pidAlive(tree.pid)).toBeTrue();
});

test("every process in the tree is signalled exactly once per pass", async () => {
  const alive = new Set([5_000, 5_001, 5_002, 5_003]);
  const signalled: number[] = [];
  const group = new Map([[5_000, 5_000], [5_001, 5_000], [5_002, 5_002], [5_003, 5_000]]);

  const outcome = await terminateStructuredHostTree(
    ref({ pid: 5_000, startIdentity: "5000:start" }),
    {
      processIdentity: (pid) => (alive.has(pid) ? `${pid}:start` : null),
      pidAlive: (pid) => alive.has(pid),
      /* 5003 already reparented but remains in the detached process group. */
      ppidMap: () => new Map([[5_001, 5_000], [5_002, 5_001], [5_003, 1]]),
      processGroupId: (pid) => group.get(pid) ?? null,
      protectedPids: () => new Set(),
      signal: (pid) => {
        signalled.push(pid);
        /* A group signal reaches every member; an individual one reaches its
           target. Both are honoured here, so nothing survives the pass. */
        if (pid < 0) for (const [member, leader] of group) { if (leader === -pid) alive.delete(member); }
        else alive.delete(pid);
      },
      terminateOwnedHost: async () => false,
    },
  );

  expect(outcome).toMatchObject({ ok: true, via: "process-group", pids: [5_000, 5_001, 5_002, 5_003] });
  /* The group covers 5000, 5001 and the reparented 5003. Only the descendant
     that left the group is named on its own, and nothing is signalled twice. */
  expect(signalled).toEqual([-5_000, 5_002]);
});

test("a host that already exited retires its row without signalling anything", async () => {
  const retired: SessionKey[] = [];
  const signalled: number[] = [];

  const outcome = await terminateStructuredHostTree(
    ref({ pid: 424_242, startIdentity: "424242:start", sessionId: CLAUDE_SESSION, owned: false }),
    {
      processIdentity: () => null,
      pidAlive: () => false,
      signal: (pid) => { signalled.push(pid); },
      retireRegistryEntry: (key) => { retired.push(key); },
      terminateOwnedHost: async () => false,
    },
  );

  expect(outcome).toEqual({ ok: true, via: "already-exited", pids: [] });
  expect(signalled).toEqual([]);
  expect(retired).toEqual([{ engine: "claude", sessionId: CLAUDE_SESSION }]);
});

for (const retained of [false, true]) {
  const survivors: ProcessIdentity[] = retained
    ? [{ pid: 424_243, startIdentity: "424243:start", bootEpoch: BOOT_EPOCH }]
    : [];
  for (const result of ["success", "refusal", "rejection"] as const) {
    test(`already-exited termination awaits ${result} from retirement (retained=${retained})`, async () => {
      const failure = new Error("retirement writer unavailable");
      let resolve!: (value: boolean) => void;
      let reject!: (error: Error) => void;
      const retirement = new Promise<boolean>((yes, no) => { resolve = yes; reject = no; });
      // Collect a rejection even when broken code drops the returned promise.
      void retirement.catch(() => {});
      const calls: unknown[] = [];
      const retirementEntered = Promise.withResolvers<void>();
      const signals: number[] = [];
      let settled = false;
      const termination = terminateStructuredHostTree(
        ref({ pid: 424_242, startIdentity: "424242:start", sessionId: CLAUDE_SESSION }), {
          processIdentity: () => null, pidAlive: () => false, protectedPids: () => new Set(),
          retainedSurvivors: survivors,
          signal: pid => { signals.push(pid); },
          retireRegistryEntry: (...args) => { calls.push(args); retirementEntered.resolve(); return retirement; },
        });
      const observed = termination.then(
        value => { settled = true; return { value }; },
        error => { settled = true; return { error }; },
      );
      try {
        await retirementEntered.promise;
        // An independent timer advances while durable admission is held.
        await new Promise<void>(done => setTimeout(done, 0));
        expect(settled).toBe(false);
        expect(calls).toEqual([[
          { engine: "claude", sessionId: CLAUDE_SESSION },
          { pid: 424_242, startIdentity: "424242:start", bootEpoch: BOOT_EPOCH },
          survivors,
          null,
        ]]);
        if (result === "rejection") reject(failure);
        else resolve(result === "success");
        const outcome = await observed;
        if (result === "rejection") expect("error" in outcome && outcome.error).toBe(failure);
        else if (result === "refusal") expect(outcome).toEqual({ value: {
          ok: false, status: 409, error: "structured host changed before registry retirement", remaining: [], survivors: [],
        } });
        else expect(outcome).toEqual({ value: { ok: true, via: "already-exited", pids: survivors.map(identity => identity.pid) } });
        expect(signals).toEqual([]);
      } finally { resolve(true); await observed; }
    });
  }

  for (const present of [false, true]) {
    test(`already-exited default retirement waits for SQLite and persists its result (retained=${retained}, present=${present})`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "exited-retirement-"));
      const filename = path.join(directory, "registry.json");
      const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
      const key = { engine: "claude", sessionId: CLAUDE_SESSION } as const;
      const keyId = `claude:${CLAUDE_SESSION}`;
      const root = { pid: 424_242, startIdentity: "424242:start", bootEpoch: BOOT_EPOCH };
      if (present) {
        registry.upsert(snapshot({ entries: { [keyId]: entry({
          structuredHost: { kind: "claude-broker", endpoint: "stdio", process: root },
        }) } }).entries[keyId]!);
        if (retained) expect(registry.recordStructuredTerminationSurvivors(key, root, survivors)).toBe(true);
      }
      let retirement: Promise<unknown> | undefined;
      const write = registry.deliveryWriteOrBusy.bind(registry);
      registry.deliveryWriteOrBusy = <T>(correlation: { label: string; operationId?: string | null }, mutation: () => T): Promise<T> => {
        const pending = write(correlation, mutation);
        retirement = pending;
        void pending.catch(() => {});
        return pending;
      };
      setAgentRegistryForTests(registry);
      const peer = new Database(path.join(directory, "registry.sqlite"));
      let locked = false;
      let closed = false;
      let settled = false;
      let observed: Promise<unknown> | undefined;
      try {
        peer.exec("BEGIN IMMEDIATE"); locked = true;
        const termination = terminateStructuredHostTree(ref({ ...root, sessionId: CLAUDE_SESSION }), {
          processIdentity: () => null, pidAlive: () => false, protectedPids: () => new Set(),
          retainedSurvivors: survivors,
        });
        observed = termination.then(
          value => { settled = true; return { value }; },
          error => { settled = true; return { error }; },
        );
        await new Promise<void>(done => setTimeout(done, 0));
        expect(settled).toBe(false);
        if (present) expect(registry.readOnlySnapshot().entries[keyId]?.structuredHost?.process).toEqual(root);
        peer.exec("ROLLBACK"); locked = false;
        if (present) expect(await termination).toEqual({ ok: true, via: "already-exited", pids: survivors.map(identity => identity.pid) });
        else expect(await termination).toEqual({
          ok: false, status: 409, error: "structured host changed before registry retirement", remaining: [], survivors: [],
        });
        registry.close(); closed = true;
        const reopened = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
        try {
          const row = reopened.readOnlySnapshot().entries[keyId];
          if (present) expect(row).toMatchObject({ status: "dead", structuredHost: null, structuredTerminationSurvivors: [] });
          else expect(row).toBeUndefined();
        } finally { reopened.close(); }
      } finally {
        if (locked) peer.exec("ROLLBACK");
        await observed;
        await retirement?.catch(() => {});
        peer.close();
        if (!closed) registry.close();
        setAgentRegistryForTests(null);
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  }
}

test("a root-dead retry refuses a replacement at a retained survivor pid", async () => {
  const replacementPid = 5_501;
  const signals: number[] = [];
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 5_500, startIdentity: "5500:old", sessionId: CLAUDE_SESSION, owned: false }),
    {
      processIdentity: pid => pid === replacementPid ? "5501:replacement" : null,
      pidAlive: pid => pid === replacementPid,
      ppidMap: () => new Map(),
      processGroupId: () => null,
      protectedPids: () => new Set(),
      retainedSurvivors: [{ pid: replacementPid, startIdentity: "5501:old", bootEpoch: BOOT_EPOCH }],
      signal: pid => { signals.push(pid); },
      terminateOwnedHost: async () => false,
      deadlineMs: 0,
    },
  );

  expect(outcome).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("identity changed") });
  expect(signals).toEqual([]);
});

test("a refused signal is a failure, not a success, and the registry row stays", async () => {
  const retired: SessionKey[] = [];

  const outcome = await terminateStructuredHostTree(
    ref({ pid: 6_000, startIdentity: "6000:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: (pid) => `${pid}:start`,
      pidAlive: () => true,
      ppidMap: () => new Map(),
      processGroupId: () => 6_000,
      protectedPids: () => new Set(),
      signal: () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); },
      retireRegistryEntry: (key) => { retired.push(key); },
      terminateOwnedHost: async () => false,
      graceMs: 0,
      deadlineMs: 0,
      sleep: async () => {},
    },
  );

  expect(outcome).toMatchObject({ ok: false, status: 500, remaining: [6_000] });
  expect(outcome).not.toHaveProperty("stoppedVia");
  expect((outcome as { error: string }).error).toContain("EPERM");
  /* The host is still running, so the row that describes it must survive. */
  expect(retired).toEqual([]);
});

test("a signal that races a natural exit carries no stop attribution", async () => {
  let alive = true;
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 6_009, startIdentity: "6009:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: () => alive ? "6009:start" : null,
      pidAlive: () => alive,
      ppidMap: () => new Map(),
      processGroupId: () => null,
      protectedPids: () => new Set(),
      terminateOwnedHost: async () => false,
      signal: () => {
        alive = false;
        throw Object.assign(new Error("process already exited"), { code: "ESRCH" });
      },
      retireRegistryEntry: () => true,
    },
  );
  expect(outcome).toEqual({ ok: true, via: "already-exited", pids: [] });
});

test("termination refuses to act when the captured tree was not durably recorded", async () => {
  const effects: string[] = [];
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 6_050, startIdentity: "6050:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: pid => `${pid}:start`,
      pidAlive: () => true,
      ppidMap: () => new Map([[6_051, 6_050]]),
      processGroupId: () => 6_050,
      protectedPids: () => new Set(),
      persistCapturedTree: identities => {
        effects.push(`persist:${identities.map(identity => identity.pid).join(",")}`);
        return false;
      },
      terminateOwnedHost: async () => { effects.push("runtime-release"); return true; },
      signal: pid => { effects.push(`signal:${pid}`); },
    },
  );

  expect(outcome).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("could not be persisted") });
  expect(effects).toEqual(["persist:6050,6051"]);
});

test("native release carries the persisted capture receipt into the host callback", async () => {
  const { currentTerminationCaptureId } = await import("./hostExit");
  let captureId: string | undefined;
  let alive = true;
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 6_055, startIdentity: "6055:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: pid => alive ? `${pid}:start` : null,
      pidAlive: () => alive,
      ppidMap: () => new Map(),
      processGroupId: () => null,
      protectedPids: () => new Set(),
      persistCapturedTree: () => true,
      capturedTreeId: () => "capture-receipt",
      terminateOwnedHost: async () => { captureId = currentTerminationCaptureId(); alive = false; return true; },
      retireRegistryEntry: () => true,
    },
  );
  expect(outcome.ok).toBe(true);
  expect(captureId).toBe("capture-receipt");
});

test("a termination refused before its first effect withdraws its capture, and one that began does not", async () => {
  const run = async (refuseAt: number, released = true) => {
    const effects: string[] = [];
    let asked = 0;
    let alive = true;
    const outcome = await terminateStructuredHostTree(
      ref({ pid: 6_060, startIdentity: "6060:start", sessionId: CLAUDE_SESSION }),
      {
        processIdentity: pid => alive ? `${pid}:start` : null,
        pidAlive: () => alive,
        ppidMap: () => new Map(),
        processGroupId: () => null,
        protectedPids: () => new Set(),
        persistCapturedTree: () => { effects.push("capture"); return true; },
        withdrawCapturedTree: () => { effects.push("withdraw"); },
        authorize: () => (asked += 1) === refuseAt ? { status: 409, error: "authority lost" } : null,
        onFirstEffect: () => { effects.push("first-effect"); },
        terminateOwnedHost: async () => { effects.push("runtime-release"); if (released) alive = false; return released; },
        signal: () => { effects.push("signal"); alive = false; },
        retireRegistryEntry: () => { effects.push("retire"); },
        sleep: async () => {},
      },
    );
    return { outcome, effects };
  };

  // Refused at the first authority check after the capture: nothing was asked of the runtime or signalled.
  const refused = await run(1);
  expect(refused.outcome).toMatchObject({ ok: false, status: 409, error: "authority lost", survivors: [] });
  expect(refused.effects).toEqual(["capture", "withdraw"]);

  // Refused after the runtime released the host: the capture is evidence of a termination that began.
  const begun = await run(2);
  expect(begun.outcome).toMatchObject({ ok: false, terminationStarted: true, stoppedVia: "runtime" });
  expect(begun.effects).toEqual(["capture", "runtime-release", "first-effect"]);

  // The runtime held nothing of this host and ended nothing: a refusal after that answer is still before any effect.
  const asked = await run(2, false);
  expect(asked.outcome).toMatchObject({ ok: false, status: 409, error: "authority lost", survivors: [] });
  expect(asked.outcome).not.toHaveProperty("terminationStarted");
  expect(asked.outcome).not.toHaveProperty("stoppedVia");
  expect(asked.effects).toEqual(["capture", "runtime-release", "withdraw"]);

  const completed = await run(0, false);
  expect(completed.outcome).toMatchObject({ ok: true, via: "process-group" });
  expect(completed.effects).toEqual(["capture", "runtime-release", "first-effect", "signal", "retire"]);

  const releasedByRuntime = await run(0);
  expect(releasedByRuntime.outcome).toMatchObject({ ok: true, via: "runtime" });
  expect(releasedByRuntime.effects).toEqual(["capture", "runtime-release", "first-effect", "retire"]);
});

test("runtime release checks synchronous authority after asynchronous refresh", async () => {
  let runtimeAdmitted = false;
  let authorized = true;
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 6_009, startIdentity: "6009:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: () => "6009:start",
      pidAlive: () => true,
      ppidMap: () => new Map(),
      processGroupId: () => null,
      protectedPids: () => new Set(),
      authorizeAsync: async () => {
        await Promise.resolve();
        if (runtimeAdmitted) authorized = false;
        return null;
      },
      authorize: () => authorized ? null : { status: 409, error: "authority lost during refresh" },
      terminateOwnedHost: async (_key, _expected, authorize) => {
        runtimeAdmitted = true;
        expect(await authorize?.()).toMatchObject({ status: 409, error: "authority lost during refresh" });
        return false;
      },
      signal: () => { throw new Error("unexpected signal"); },
    },
  );
  expect(outcome).toMatchObject({ ok: false, status: 409, error: "authority lost during refresh" });
  expect(outcome).not.toHaveProperty("stoppedVia");
  expect(runtimeAdmitted).toBe(true);
});

test("a refused signal reports each survivor with the identity it carried (#1501)", async () => {
  const outcome = await terminateStructuredHostTree(
    ref({ pid: 6_100, startIdentity: "6100:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: (pid) => `${pid}:start`,
      pidAlive: () => true,
      ppidMap: () => new Map([[6_101, 6_100]]),
      processGroupId: () => 6_100,
      protectedPids: () => new Set(),
      signal: () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); },
      retireRegistryEntry: () => {},
      terminateOwnedHost: async () => false,
      graceMs: 0,
      deadlineMs: 0,
      sleep: async () => {},
    },
  );

  expect(outcome).toMatchObject({
    ok: false,
    status: 500,
    remaining: [6_100, 6_101],
    survivors: [
      { pid: 6_100, startIdentity: "6100:start", bootEpoch: BOOT_EPOCH },
      { pid: 6_101, startIdentity: "6101:start", bootEpoch: BOOT_EPOCH },
    ],
  });
});

test("the caller's authority is asked after the runtime boundary and before each signal, and a refusal there sends nothing (#1501)", async () => {
  const asked: string[] = [];
  const signalled: Array<[number, string]> = [];
  let alive = true;
  let runtimeAwaited = false;
  const run = (refuseAt: number | null) => (runtimeAwaited = false, terminateStructuredHostTree(
    ref({ pid: 6_200, startIdentity: "6200:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: (pid) => `${pid}:start`,
      pidAlive: () => alive,
      ppidMap: () => new Map(),
      processGroupId: () => 6_200,
      protectedPids: () => new Set(),
      signal: (pid, signal) => { signalled.push([pid, signal]); },
      retireRegistryEntry: () => {},
      terminateOwnedHost: async () => { runtimeAwaited = true; return false; },
      authorize: () => {
        asked.push(runtimeAwaited ? `after-runtime:${signalled.length}` : "before-runtime");
        return asked.length === refuseAt ? { status: 409, error: "a seat was taken while the kill awaited the runtime" } : null;
      },
      graceMs: 0,
      deadlineMs: 1_000,
      sleep: async () => {},
    },
  ));

  /* Refused on the check that follows the runtime await: no signal at all. */
  const refusedAfterRuntime = await run(2);
  expect(refusedAfterRuntime).toMatchObject({ ok: false, status: 409, error: "a seat was taken while the kill awaited the runtime", remaining: [6_200] });
  expect(signalled).toEqual([]);
  expect(asked).toEqual(["before-runtime", "after-runtime:0"]);

  /* Refused on the check before the escalation: TERM went out once, KILL never. */
  asked.length = 0;
  const refusedBeforeKill = await run(4);
  expect(refusedBeforeKill).toMatchObject({ ok: false, status: 409 });
  expect(signalled).toEqual([[-6_200, "SIGTERM"]]);
  expect(asked).toEqual(["before-runtime", "after-runtime:0", "after-runtime:0", "after-runtime:1"]);

  /* Never refused: the ladder completes once the process is gone. */
  asked.length = 0;
  signalled.length = 0;
  alive = false;
  const completed = await run(null);
  expect(completed).toMatchObject({ ok: true, via: "already-exited" });
  expect(signalled).toEqual([]);
});

test("a process that outlives the whole ladder is reported, not called killed", async () => {
  const retired: SessionKey[] = [];

  const outcome = await terminateStructuredHostTree(
    ref({ pid: 7_000, startIdentity: "7000:start", sessionId: CLAUDE_SESSION }),
    {
      processIdentity: (pid) => `${pid}:start`,
      /* The signals land and change nothing — a stopped or unkillable tree. */
      pidAlive: () => true,
      ppidMap: () => new Map([[7_001, 7_000]]),
      processGroupId: () => 7_000,
      protectedPids: () => new Set(),
      signal: () => {},
      retireRegistryEntry: (key) => { retired.push(key); },
      terminateOwnedHost: async () => false,
      graceMs: 0,
      deadlineMs: 0,
      sleep: async () => {},
    },
  );

  expect(outcome).toMatchObject({ ok: false, status: 500, remaining: [7_000, 7_001] });
  expect(retired).toEqual([]);
});

test("a surviving wrapper is returned as a survivor", async () => {
  const wrapper = spawnPersistentWrapperTree();
  let childPid: number | null = null;
  for (let attempt = 0; attempt < 100 && childPid === null; attempt += 1) {
    childPid = [...procBackend.ppidMap()].find(([, parent]) => parent === wrapper.pid)?.[0] ?? null;
    if (childPid === null) await Bun.sleep(10);
  }
  expect(childPid).not.toBeNull();

  const outcome = await terminateStructuredHostTree(
    ref({ pid: wrapper.pid, startIdentity: wrapper.startIdentity }),
    {
      processGroupId: () => null,
      signal: (pid, signal) => {
        if (pid !== wrapper.pid) process.kill(pid, signal);
      },
      terminateOwnedHost: async () => false,
      graceMs: 0,
      deadlineMs: 60,
    },
  );

  expect(outcome).toMatchObject({
    ok: false,
    status: 500,
    remaining: expect.arrayContaining([wrapper.pid]),
    error: expect.stringContaining("outlived the kill"),
  });
  expect(procBackend.pidAlive(wrapper.pid)).toBeTrue();
});

test("a pid outside the viewer's own chain is required before any signal", async () => {
  const outcome = await terminateStructuredHostTree(ref({ pid: 4_242, startIdentity: "4242:start" }), {
    protectedPids: () => new Set([4_242]),
    signal: () => { throw new Error("a protected pid must never be signalled"); },
  });

  expect(outcome).toMatchObject({ ok: false, status: 403 });
});

test("a ref with no observed identity grants no authority at all", async () => {
  const outcome = await terminateStructuredHostTree(
    { ...ref({ pid: 4_242 }), startIdentity: null as unknown as string },
    { signal: () => { throw new Error("an unverifiable pid must never be signalled"); } },
  );

  expect(outcome).toMatchObject({ ok: false, status: 409 });
});

/* The rail polls every 30 s, so everything a bulk gesture promises has to be
   re-read here, one step before the signal. These drive that gate with a
   snapshot the ref does not agree with — the state that changed in between. */
function gateSnapshot(over: { turn?: string; seat?: boolean } = {}): RegistryFile {
  const file = snapshot({
    entries: { [`claude:${CLAUDE_SESSION}`]: entry({}) },
    conversations: {
      [LANE_CONVERSATION]: conversation({
        turn: { state: over.turn ?? "idle", source: "assistant", terminalAt: null, observedAt: null },
      }),
    },
    memberships: over.seat
      ? {
        [LANE_CONVERSATION]: [{
          conversationId: LANE_CONVERSATION, kind: "orchestrator", containerId: "orchestrator-1", role: "orchestrator",
          slot: "seat", stageId: null, stageOrder: null, round: null, parentConversationId: null, runtime: null,
          createdAt: "2026-08-26T08:00:00.000Z",
        }],
      }
      : {},
  });
  const host = file.entries[`claude:${CLAUDE_SESSION}`]!;
  const subject = subjectId(host);
  const evidence = { source: "registry-cache" as const, observedAt: NOW_MS, subjectRevision: entryRevision(host), ref: "fixture" };
  const transcript = fact({ artifact: "fixture", signature: "fixture", size: 0, coveredFrom: 0, bytesRead: 0, mtimeMs: NOW_MS - 6 * 3_600_000 }, evidence);
  const facts: AgentFacts = { subject, engine: "claude", revision: evidence.subjectRevision,
    process: fact({ status: "alive", identity: host.structuredHost!.process! }, evidence), owner: fact("absent", evidence),
    turn: fact({ state: over.turn === "busy" ? "open" : "closed", nativeId: null, localRef: null, opening: null,
      closing: null, tools: 0, at: NOW_MS }, evidence),
    activity: fact({ tools: 0, flags: [], providerRetry: false }, evidence), attention: fact([], evidence), obligations: fact([], evidence),
    transcript };
  file.receipts = {}; file.heldDeliveries = {}; file.deliveryOperationOwners = {};
  file.agentStates = { [subject]: { version: 1, subject, conversationId: LANE_CONVERSATION,
    cursorEvidence: { durable: 3, memory: null, tail: 3, exact: false },
    conversationBinding: conversationBinding(file.conversations[LANE_CONVERSATION]), workRevision: registryHostWork(file, host).obligationsRevision,
    entryKey: `claude:${CLAUDE_SESSION}`, facts, verdict: evaluateAgentState(facts, NOW_MS), revision: 1,
    pendingPublication: false, rssBytes: null, divergence: null } };
  return file;
}

const NOW_MS = Date.parse("2026-08-26T12:00:00.000Z");
const quiet = ref({
  pid: 4_100,
  startIdentity: "4100:start",
  sessionId: CLAUDE_SESSION,
  lastActiveAt: new Date(NOW_MS - 6 * 3_600_000).toISOString(),
});

test("kill idle refuses a host that started a turn since the list was taken", () => {
  const refusal = structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    snapshot: () => gateSnapshot({ turn: "busy" }),
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000,
    now: () => NOW_MS,
  });

  expect(refusal).toMatchObject({ status: 409, error: expect.stringContaining("mid-turn") });
});

test("kill idle refuses a host whose current turn state is unknown", () => {
  const refusal = structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    snapshot: () => gateSnapshot({ turn: "unknown" }),
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000,
    now: () => NOW_MS,
  });

  expect(refusal).toMatchObject({ status: 409, error: expect.stringContaining("turn state is unknown") });
});

test("kill idle checks the current conversation turn without reading projections", () => {
  const file = gateSnapshot({ turn: "busy" });
  let projectionReads = 0;
  Object.defineProperty(file, "agentStates", { get: () => { projectionReads++; return undefined; } });
  const refusal = structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    snapshot: () => file,
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000,
    now: () => NOW_MS,
  });

  expect(refusal).toMatchObject({ status: 409, error: expect.stringContaining("mid-turn") });
  expect(projectionReads).toBe(0);
});

test("unfinished delivery protects a quiet resource target whose native turn already closed", () => {
  const file = gateSnapshot();
  file.heldDeliveries = { pending: { id: "pending", state: "held", conversationId: LANE_CONVERSATION,
    runtimeConversationId: LANE_CONVERSATION, command: { operationId: "reserved" } } } as unknown as RegistryFile["heldDeliveries"];
  expect(structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    snapshot: () => file, now: () => NOW_MS, transcriptSignature: () => "fixture", transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000,
  })?.status).toBe(409);
});

test.each(["capture", "grace", "republication"] as const)("resource idle stop requires the original journal turn through %s", async change => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { journalHostWorkReader } = await import("./deploymentLedger");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resource-idle-"));
  const previous = process.env.LLV_RUNTIME_JOURNAL;
  const filename = process.env.LLV_RUNTIME_JOURNAL = path.join(root, "journal.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  const scope = { type: "session" as const, id: LANE_CONVERSATION };
  const publish = () => journal.append({ scope, kind: "session-status", payload: {
    sessionKey: { engine: "claude", sessionId: CLAUDE_SESSION }, idleSubject: "a".repeat(48),
    hostKind: "claude-broker", host: "hosted", writerClaim: "fixture:1", turn: "idle", activeTurnId: null } });
  const open = () => journal.append({ scope, kind: "turn-started", payload: { turnId: "new-work" } });
  const journalWork = journalHostWorkReader();
  const authorize = () => structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    snapshot: () => gateSnapshot(), journalWork, now: () => NOW_MS, transcriptSignature: () => "fixture",
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000 });
  try {
    publish();
    journal.append({ scope, kind: "delta", payload: { turnId: "closed", text: "late tail" } });
    expect(authorize()).toBeNull();
    let alive = true;
    const signals: string[] = [];
    const outcome = await terminateStructuredHostTree(quiet, { authorize, protectedPids: () => new Set(),
      processIdentity: () => alive ? quiet.startIdentity : null, pidAlive: () => alive,
      ppidMap: () => new Map(), processGroupId: () => null, graceMs: 0, terminateOwnedHost: async () => false,
      persistCapturedTree: () => { if (change === "capture") open(); return true; },
      signal: (_pid, signal) => {
        signals.push(signal);
        if (signal === "SIGKILL") alive = false;
        else if (change === "grace") open();
        else publish();
      }, retireRegistryEntry: () => true });
    expect(signals).toEqual(change === "capture" ? [] : change === "grace" ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"]);
    expect(outcome.ok).toBe(change === "republication");
  } finally {
    journal.close();
    if (previous === undefined) delete process.env.LLV_RUNTIME_JOURNAL; else process.env.LLV_RUNTIME_JOURNAL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("journal work evidence permits ownerless settled and abandoned hosts but fences changed custody", async () => {
  const { RuntimeJournal } = await import("@/runtime-host/journal");
  const { journalHostWorkReader } = await import("./deploymentLedger");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resource-ownerless-journal-"));
  const previous = process.env.LLV_RUNTIME_JOURNAL;
  const filename = process.env.LLV_RUNTIME_JOURNAL = path.join(root, "journal.sqlite");
  const journal = new RuntimeJournal(filename, { structuredHosts: true });
  const scope = { type: "session" as const, id: LANE_CONVERSATION };
  const publish = (turn: "idle" | "running", writerClaim: string | null = null, host: "hosted" | "unhosted" = "unhosted") => journal.append({ scope, kind: "session-status", payload: {
    sessionKey: { engine: "claude", sessionId: CLAUDE_SESSION }, idleSubject: "a".repeat(48),
    hostKind: "claude-broker", host, writerClaim, turn,
    activeTurnId: turn === "running" ? "abandoned-turn" : null,
  } });
  try {
    publish("idle");
    expect(journalHostWorkReader()(LANE_CONVERSATION, { engine: "claude", sessionId: CLAUDE_SESSION })).toBe(false);

    publish("running");
    const runningFence = journalHostWorkReader();
    expect(runningFence(LANE_CONVERSATION, { engine: "claude", sessionId: CLAUDE_SESSION })).toBe(true);
    expect(runningFence(LANE_CONVERSATION, { engine: "claude", sessionId: CLAUDE_SESSION }, true)).toBe(false);

    const changedFence = journalHostWorkReader();
    expect(changedFence(LANE_CONVERSATION, { engine: "claude", sessionId: CLAUDE_SESSION }, true)).toBe(false);
    publish("idle", "replacement:2");
    expect(changedFence(LANE_CONVERSATION, { engine: "claude", sessionId: CLAUDE_SESSION })).toBe(true);

    publish("idle", "replacement:2", "hosted");
    const newWorkFence = journalHostWorkReader();
    expect(newWorkFence(LANE_CONVERSATION, { engine: "claude", sessionId: CLAUDE_SESSION })).toBe(false);
    const admitted = journal.executeOperation({ kind: "send", conversationId: LANE_CONVERSATION, operationId: "new-work",
      idempotencyKey: "new-work", text: "continue", policy: "queue" });
    expect(admitted.receipt.status).toBe("queued");
    expect(newWorkFence(LANE_CONVERSATION, { engine: "claude", sessionId: CLAUDE_SESSION })).toBe(true);
  } finally {
    journal.close();
    if (previous === undefined) delete process.env.LLV_RUNTIME_JOURNAL; else process.env.LLV_RUNTIME_JOURNAL = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a conversation-bound launch awaiting its key protects the resource and exact launch lookup", () => {
  const file = gateSnapshot();
  const entry = file.entries[`claude:${CLAUDE_SESSION}`]!;
  file.receipts = { launch: { launchId: "launch", engine: "claude", state: "starting", key: null,
    conversationId: LANE_CONVERSATION, createdAt: new Date(NOW_MS).toISOString() } } as unknown as RegistryFile["receipts"];
  const check = () => structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    snapshot: () => file, now: () => NOW_MS, transcriptSignature: () => "fixture",
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000, journalWork: () => false });
  const work = () => registryHostWork(file, entry, { kind: "launch", sourceId: "launch" }, NOW_MS);
  expect(work()).toMatchObject({ actionPresent: true, obligations: ["launch:starting"] });
  expect(check()?.status).toBe(409);
  file.receipts.launch!.state = "completed";
  expect(work()).toMatchObject({ actionPresent: false, obligations: [] });
  expect(check()).toBeNull();
});

test.each([true, null, false])("resource idle stop requires a drained generation-bound journal (%s)", blocked => {
  const refusal = structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    snapshot: () => gateSnapshot(), now: () => NOW_MS, transcriptSignature: () => "fixture",
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000, journalWork: () => blocked,
  });
  expect(refusal?.status ?? 200).toBe(blocked === false ? 200 : 409);
});

test("kill idle refuses a host whose transcript moved since the list was taken", () => {
  const dependencies = { journalWork: () => false, snapshot: () => gateSnapshot(), transcriptSignature: () => "fixture", now: () => NOW_MS };

  expect(structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    ...dependencies,
    transcriptMtimeMs: () => NOW_MS - 60_000,
  })).toMatchObject({ status: 409, error: expect.stringContaining("active") });

  expect(structuredHostKillRefusal(quiet, { kind: "idle", hours: 2 }, false, {
    ...dependencies,
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000,
  })).toBeNull();
});

test("a seat taken since the list was taken survives both bulk kills until ticked", () => {
  const dependencies = {
    journalWork: () => false,
    snapshot: () => gateSnapshot({ seat: true }),
    transcriptSignature: () => "fixture",
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000,
    now: () => NOW_MS,
  };
  /* The ref the snapshot handed out says this is an ordinary lane host. */
  expect(quiet.seat).toBeFalse();

  for (const intent of [{ kind: "idle" as const, hours: 2 }, { kind: "all" as const }]) {
    expect(structuredHostKillRefusal(quiet, intent, false, dependencies))
      .toMatchObject({ status: 409, error: expect.stringContaining("orchestrator seat") });
    expect(structuredHostKillRefusal(quiet, intent, true, dependencies)).toBeNull();
  }
});

test("a session key rebound to another process grants no bulk-kill state", () => {
  const replacement = gateSnapshot();
  replacement.entries[`claude:${CLAUDE_SESSION}`]!.structuredHost!.process = {
    pid: 9_900,
    startIdentity: "9900:replacement",
  };
  const dependencies = {
    snapshot: () => replacement,
    transcriptMtimeMs: () => NOW_MS - 6 * 3_600_000,
    now: () => NOW_MS,
  };

  expect(structuredHostKillRefusal(quiet, { kind: "all" }, false, dependencies))
    .toMatchObject({ status: 409, error: expect.stringContaining("seat status is unknown") });
  expect(structuredHostKillRefusal(quiet, { kind: "row" }, true, dependencies)).toBeNull();
});

test("kill all takes a live host, and a row kill takes a mid-turn one", () => {
  const dependencies = {
    snapshot: () => gateSnapshot({ turn: "busy" }),
    transcriptMtimeMs: () => NOW_MS,
    now: () => NOW_MS,
  };

  expect(structuredHostKillRefusal(quiet, { kind: "all" }, false, dependencies)).toBeNull();
  expect(structuredHostKillRefusal(quiet, { kind: "row" }, true, dependencies)).toBeNull();
});

test("a host no registry record covers has no idle age to prove", () => {
  const orphan = ref({ pid: 4_100, startIdentity: "4100:start", lastActiveAt: new Date(NOW_MS - 6 * 3_600_000).toISOString() });
  const dependencies = { journalWork: () => false, snapshot: () => gateSnapshot(), transcriptSignature: () => "fixture", now: () => NOW_MS };

  expect(structuredHostKillRefusal(orphan, { kind: "idle", hours: 2 }, false, dependencies))
    .toMatchObject({ status: 409, error: expect.stringContaining("own row") });
  /* Its own row still kills it — that is the whole point of listing it. */
  expect(structuredHostKillRefusal(orphan, { kind: "row" }, true, dependencies)).toBeNull();
});

/* #1501: a caller with no channel to the runtime host builds its kill ref
   from the registry row alone. These drive that builder with rows that lack
   or contradict the facts it needs; none of them may yield a ref. */
const LANE_KEY: SessionKey = { engine: "claude", sessionId: CLAUDE_SESSION };
const OWN_IDENTITY = { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid), bootEpoch: BOOT_EPOCH };

function laneSnapshot(entryOver: Record<string, unknown> = {}, over: Parameters<typeof snapshot>[0] = {}): RegistryFile {
  return snapshot({
    entries: { [`claude:${CLAUDE_SESSION}`]: entry({ claimOwner: `structured-host:${JSON.stringify(OWN_IDENTITY)}`, ...entryOver }) },
    conversations: { [LANE_CONVERSATION]: conversation({}) },
    ...over,
  });
}

test("a complete row yields a ref bound to its conversation, with the owner generation's status (#1501)", () => {
  const built = structuredHostKillRefFromRegistry(LANE_KEY, { snapshot: () => laneSnapshot(), owned: () => false });

  expect(built).toMatchObject({
    ok: true,
    ref: {
      kind: "structured",
      pid: 4_100,
      startIdentity: "4100:start",
      bootEpoch: BOOT_EPOCH,
      engine: "claude",
      sessionId: CLAUDE_SESSION,
      conversationId: LANE_CONVERSATION,
      seat: false,
      turnBusy: null,
      owned: false,
    },
    owner: { identity: { pid: process.pid }, status: "alive" },
  });
});

test("a seat membership rides the ref so the kill gate can refuse it (#1501)", () => {
  const built = structuredHostKillRefFromRegistry(LANE_KEY, {
    snapshot: () => laneSnapshot({}, {
      memberships: { [LANE_CONVERSATION]: [{ conversationId: LANE_CONVERSATION, kind: "orchestrator", containerId: "seat", role: "orchestrator", slot: "seat", stageId: null, stageOrder: null, round: null, parentConversationId: null, createdAt: "2026-08-26T08:00:00.000Z" }] },
    }),
    owned: () => false,
  });

  expect(built).toMatchObject({ ok: true, ref: { seat: true } });
  expect(structuredHostKillRefusal((built as { ref: StructuredHostKillRef }).ref, { kind: "row" }, false, { snapshot: () => laneSnapshot() }))
    .toMatchObject({ status: 409 });
});

test("a row without a start identity or boot epoch is refused by name, and a dead owner generation is reported (#1501)", () => {
  const deadOwner = `structured-host:${JSON.stringify({ pid: 2_147_483_000, startIdentity: "gone:start", bootEpoch: BOOT_EPOCH })}`;
  const noStart = structuredHostKillRefFromRegistry(LANE_KEY, {
    snapshot: () => laneSnapshot({
      claimOwner: deadOwner,
      structuredHost: { kind: "claude-broker", endpoint: "stdio", process: { pid: 4_100, startIdentity: null, bootEpoch: BOOT_EPOCH }, eventCursor: 3, protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    }),
  });
  expect(noStart).toMatchObject({ ok: false, owner: { status: "dead" } });
  expect((noStart as { error: string }).error).toContain("identity is unknown");
  expect((noStart as { error: string }).error).toContain("4100");

  const noEpoch = structuredHostKillRefFromRegistry(LANE_KEY, {
    snapshot: () => laneSnapshot({
      structuredHost: { kind: "claude-broker", endpoint: "stdio", process: { pid: 4_100, startIdentity: "4100:start" }, eventCursor: 3, protocolVersion: null, writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
    }),
  });
  expect(noEpoch).toMatchObject({ ok: false });
  expect((noEpoch as { error: string }).error).toContain("boot epoch is unknown");
});

test("a row that is not the current generation of any conversation, or has no host or no row, yields nothing (#1501)", () => {
  const superseded = structuredHostKillRefFromRegistry(LANE_KEY, {
    snapshot: () => laneSnapshot({}, {
      conversations: { [LANE_CONVERSATION]: conversation({ generations: [
        ...(conversation({}) as { generations: unknown[] }).generations,
        { id: CODEX_SESSION, path: "/home/user/.claude/projects/-repo/next.jsonl", accountId: null, launchProfile: {}, historyHash: null, host: null, createdAt: "2026-08-26T09:00:00.000Z", archivedAt: null },
      ] }) },
    }),
  });
  expect(superseded).toMatchObject({ ok: false });
  expect((superseded as { error: string }).error).toContain("not the current generation");

  const hostless = structuredHostKillRefFromRegistry(LANE_KEY, { snapshot: () => laneSnapshot({ structuredHost: null, claimOwner: "not-a-structured-claim" }) });
  expect(hostless).toMatchObject({ ok: false, owner: { identity: null, status: "unrecorded" } });

  const missing = structuredHostKillRefFromRegistry(LANE_KEY, { snapshot: () => snapshot() });
  expect(missing).toMatchObject({ ok: false });
  expect((missing as { error: string }).error).toContain("no row");
});


test("identity loss after TERM retains other captured survivors and sends no further signal (#1501)", async () => {
  let changed = false;
  const signalled: Array<[number, NodeJS.Signals]> = [];
  const outcome = await terminateStructuredHostTree(ref({ pid: 8200, startIdentity: "8200:start", sessionId: CLAUDE_SESSION }), {
    processIdentity: (pid) => changed && pid === 8200 ? "8200:replacement" : `${pid}:start`,
    pidAlive: () => true,
    ppidMap: () => new Map([[8201, 8200]]),
    processGroupId: () => null,
    protectedPids: () => new Set(),
    terminateOwnedHost: async () => false,
    signal: (pid, value) => { signalled.push([pid, value]); changed = true; },
    retireRegistryEntry: () => { throw new Error("must not retire a partial tree"); },
  });
  expect(signalled).toEqual([[8200, "SIGTERM"]]);
  expect(outcome).toMatchObject({
    ok: false, status: 409, terminationStarted: true,
    survivors: [{ pid: 8201, startIdentity: "8201:start" }],
  });
});


test.each(["identity", "sleep"])("%s exceptions after TERM retain the captured tree without another signal (#1501)", async (fault) => {
  let started = false;
  const sent: Array<[number, NodeJS.Signals]> = [];
  const outcome = await terminateStructuredHostTree(ref({ pid: 8300, startIdentity: "8300:start", sessionId: CLAUDE_SESSION }), {
    processIdentity: (pid) => {
      if (started && fault === "identity") throw new Error("identity unavailable");
      return `${pid}:start`;
    },
    pidAlive: () => true,
    ppidMap: () => new Map([[8301, 8300]]),
    processGroupId: () => null,
    protectedPids: () => new Set(),
    terminateOwnedHost: async () => false,
    signal: (pid, value) => { sent.push([pid, value]); started = true; },
    sleep: async () => { throw new Error("wait interrupted"); },
    retireRegistryEntry: () => { throw new Error("must not retire"); },
  });
  expect(sent.every(([, value]) => value === "SIGTERM")).toBeTrue();
  expect(outcome).toMatchObject({
    ok: false, status: 409, terminationStarted: true,
    survivors: [
      { pid: 8300, startIdentity: "8300:start" },
      { pid: 8301, startIdentity: "8301:start" },
    ],
  });
});


test("termination waits for durable capture and withdrawal, then rechecks changed authority", async () => {
  let captured!: () => void;
  const capture = new Promise<void>(resolve => { captured = resolve; });
  const captureEntered = Promise.withResolvers<void>();
  let withdrawn!: () => void;
  const withdrawal = new Promise<void>(resolve => { withdrawn = resolve; });
  const withdrawalEntered = Promise.withResolvers<void>();
  const effects: string[] = [];
  let allowed = true;
  let settled = false;
  const termination = terminateStructuredHostTree(
    ref({ pid: 6_060, startIdentity: "6060:start", sessionId: CLAUDE_SESSION }), {
      processIdentity: pid => `${pid}:start`, pidAlive: () => true, ppidMap: () => new Map(),
      processGroupId: () => null, protectedPids: () => new Set(),
      persistCapturedTree: async () => { effects.push("capture-pending"); captureEntered.resolve(); await capture; effects.push("captured"); return true; },
      withdrawCapturedTree: async () => { effects.push("withdraw-pending"); withdrawalEntered.resolve(); await withdrawal; effects.push("withdrawn"); },
      authorize: () => allowed ? null : { status: 409, error: "authority changed during admission" },
      terminateOwnedHost: async () => { effects.push("runtime"); return false; },
      signal: () => { effects.push("signal"); },
    }).then(value => { settled = true; return value; });
  try {
    await captureEntered.promise;
    expect(effects).toEqual(["capture-pending"]);
    allowed = false; captured();
    await withdrawalEntered.promise;
    expect(effects).toEqual(["capture-pending", "captured", "withdraw-pending"]);
    expect(settled).toBe(false);
    withdrawn();
    expect(await termination).toMatchObject({ ok: false, error: "authority changed during admission" });
    expect(effects).toEqual(["capture-pending", "captured", "withdraw-pending", "withdrawn"]);
  } finally { captured(); withdrawn(); await termination; }
});

test("an asynchronous capture refusal sends no signal and a rejected capture retains its error", async () => {
  for (const rejects of [false, true]) {
    const effects: string[] = [];
    const result = terminateStructuredHostTree(
      ref({ pid: 6_060, startIdentity: "6060:start", sessionId: CLAUDE_SESSION }), {
        processIdentity: pid => `${pid}:start`, pidAlive: () => true, ppidMap: () => new Map(),
        processGroupId: () => null, protectedPids: () => new Set(),
        persistCapturedTree: async () => { await new Promise<void>(resolve => setImmediate(resolve));
          if (rejects) throw new Error("capture storage unavailable"); return false; },
        terminateOwnedHost: async () => { effects.push("runtime"); return false; },
        signal: () => { effects.push("signal"); },
      });
    if (rejects) await expect(result).rejects.toThrow("capture storage unavailable");
    else expect(await result).toMatchObject({ ok: false, error: expect.stringContaining("could not be persisted") });
    expect(effects).toEqual([]);
  }
});
