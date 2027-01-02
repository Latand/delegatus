import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import type { AgentScopeIdentity } from "./agentScope";
import * as leftovers from "./agentScopeLeftovers";
import { demoteSkippedStructuredRegistryHosts, stopTerminalStructuredOrphan } from "./registry";
import { terminateStructuredHostTree, VERIFIED_SCOPE_STILL_LOADED } from "./structuredHostControl";

/* An agent can detach long work into its own scope (a sequential test driver
   started with `nohup … &`) and its engine can exit while that work runs. A
   recovery pass that later finds the dead root used to SIGKILL the whole
   cgroup, ending the run hours before it finished. Recovery now signals only
   identities captured from the recorded tree and releases the scope to the
   work still in it; an explicit stop keeps ending the whole scope. */

const sessionId = "recovery-scope-members";
const key = { engine: "claude" as const, sessionId };
const rowKey = `claude:${sessionId}`;

async function fixture(run: (s: {
  registry: AgentRegistry;
  root: ProcessIdentity;
  runner: ProcessIdentity;
  scope: AgentScopeIdentity;
  conversationId: string;
}) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-scope-members-"));
  // The foreign runner: alive for the whole test, never a descendant of the root.
  const runnerChild = Bun.spawn(["sleep", "300"]);
  const engineChild = Bun.spawn(["sleep", "300"]);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  try {
    const runner = captureProcessIdentity(runnerChild.pid);
    const root = captureProcessIdentity(engineChild.pid);
    engineChild.kill("SIGKILL");
    await engineChild.exited;
    expect(processIdentityStatus(root)).toBe("dead");
    const artifactPath = path.join(directory, `${sessionId}.jsonl`);
    fs.writeFileSync(artifactPath, "");
    const conversation = registry.ensureConversation("claude", artifactPath, null);
    const scope = { unit: "delegatus-agent-claude-recoveryfixture.scope", bootEpoch: root.bootEpoch! };
    const goneViewer = { pid: 2_000_000_211, startIdentity: "gone-viewer" };
    registry.upsert({
      key, artifactPath, cwd: directory, accountId: null, status: "dead", host: null,
      structuredHost: {
        kind: "claude-broker", endpoint: `stdio:${root.pid}`, process: root, scope, eventCursor: 0,
        protocolVersion: "fixture", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [],
      },
      claimEpoch: 1, claimOwner: `structured-host:${JSON.stringify(goneViewer)}`, pendingAction: null,
    });
    expect(registry.readOnlySnapshot().entries[rowKey]?.structuredHost?.scope).toEqual(scope);
    await run({ registry, root, runner, scope, conversationId: conversation.id });
  } finally {
    registry.close();
    for (const child of [runnerChild, engineChild]) { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await child.exited; }
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function effects() {
  const sent: string[] = [];
  return {
    sent,
    signal: (pid: number, value: NodeJS.Signals) => { sent.push(`${value}:${pid}`); },
    stopScope: async (scope: AgentScopeIdentity) => { sent.push(`stop-scope:${scope.unit}`); },
  };
}

test("a startup demotion pass leaves a foreign runner in a dead host's loaded scope running", async () => fixture(async s => {
  const observed = effects();
  const reads: string[] = [];
  await demoteSkippedStructuredRegistryHosts(s.registry, () => false, undefined, {
    signal: observed.signal, stopScope: observed.stopScope,
    scopeLoadState: async scope => { reads.push(scope.unit); return "loaded"; },
    scopeProcesses: async () => [s.runner.pid],
  });
  expect(reads).toEqual([s.scope.unit]);
  expect(observed.sent).toEqual([]);
  expect(processIdentityStatus(s.runner)).toBe("alive");
  const after = s.registry.readOnlySnapshot().entries[rowKey]!;
  // The row releases the scope, which stays on record, so a successor starts beside the runner.
  expect(after.structuredHost?.scope ?? null).toBeNull();
  expect((await leftovers.releasedAgentScopes(s.registry.filename)).map(record => [record.key, record.scope])).toEqual([[rowKey, s.scope]]);
  expect(s.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true })).not.toBeNull();
}));

test("terminal recovery keeps a scope whose processes cannot be read until its collection, then retires the row without a signal", async () => fixture(async s => {
  const observed = effects();
  let state = "active";
  const dependencies = { signal: observed.signal, stopScope: observed.stopScope, scopeLoadState: async () => state,
    scopeProcesses: async () => { throw new Error("agent scope control group is unavailable"); } };
  expect(await stopTerminalStructuredOrphan(s.registry, key, dependencies)).toBe(false);
  expect(processIdentityStatus(s.runner)).toBe("alive");
  expect(s.registry.readOnlySnapshot().entries[rowKey]?.structuredHost).toMatchObject({ process: s.root, scope: s.scope });

  state = "not-found";
  expect(await stopTerminalStructuredOrphan(s.registry, key, dependencies)).toBe(true);
  expect(observed.sent).toEqual([]);
  expect(processIdentityStatus(s.runner)).toBe("alive");
  const after = s.registry.readOnlySnapshot().entries[rowKey]!;
  // Settlement clears the scope custody; the root's exit identity stays recorded.
  expect(after.structuredHost?.scope ?? null).toBeNull();
  expect(after.structuredHost?.process).toEqual(s.root);
  expect(s.registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true })).not.toBeNull();
}));

test("terminal recovery refuses when the scope state cannot be read, and sends nothing", async () => fixture(async s => {
  const observed = effects();
  expect(await stopTerminalStructuredOrphan(s.registry, key, {
    signal: observed.signal, stopScope: observed.stopScope,
    scopeLoadState: async () => { throw new Error("agent scope control is unavailable"); },
  })).toBe(false);
  expect(observed.sent).toEqual([]);
  expect(processIdentityStatus(s.runner)).toBe("alive");
  expect(s.registry.readOnlySnapshot().entries[rowKey]?.structuredHost).toMatchObject({ process: s.root, scope: s.scope });
}));

function deadRootRef(root: ProcessIdentity) {
  return { kind: "structured" as const, pid: root.pid, startIdentity: root.startIdentity!, bootEpoch: root.bootEpoch!,
    engine: "claude" as const, sessionId, conversationId: null, seat: null, turnBusy: null, owned: false, lastActiveAt: null };
}

test("a verified termination reports a still-loaded scope and does not retire the row", async () => fixture(async s => {
  const observed = effects();
  const retired: string[] = [];
  const outcome = await terminateStructuredHostTree(deadRootRef(s.root), {
    scope: s.scope, scopeMembers: "verified", scopeLoadState: async () => "loaded",
    signal: observed.signal, stopScope: observed.stopScope,
    retireRegistryEntry: () => { retired.push("retired"); return true; },
  });
  expect(outcome).toMatchObject({ ok: false, status: 409, error: VERIFIED_SCOPE_STILL_LOADED });
  expect(retired).toEqual([]);
  expect(observed.sent).toEqual([]);
}));

test("a verified termination refuses a scope from an uncertain boot without querying it", async () => fixture(async s => {
  const observed = effects();
  const reads: string[] = [];
  const outcome = await terminateStructuredHostTree(deadRootRef(s.root), {
    scope: s.scope, scopeMembers: "verified", scopeLoadState: async scope => { reads.push(scope.unit); return "not-found"; },
    bootEpoch: () => null, pidAlive: () => false, processIdentity: () => null,
    signal: observed.signal, stopScope: observed.stopScope, retireRegistryEntry: () => true,
  });
  expect(outcome).toMatchObject({ ok: false, status: 409 });
  expect(reads).toEqual([]);
  expect(observed.sent).toEqual([]);
}));

test("an explicit stop of a dead host still ends its whole scope", async () => fixture(async s => {
  const observed = effects();
  const retired: string[] = [];
  const outcome = await terminateStructuredHostTree(deadRootRef(s.root), {
    scope: s.scope, signal: observed.signal, stopScope: observed.stopScope,
    scopeLoadState: async () => { throw new Error("an explicit stop does not observe collection"); },
    retireRegistryEntry: () => { retired.push("retired"); return true; },
  });
  expect(outcome).toMatchObject({ ok: true, via: "already-exited" });
  expect(observed.sent).toEqual([`stop-scope:${s.scope.unit}`]);
  expect(retired).toEqual(["retired"]);
}));
