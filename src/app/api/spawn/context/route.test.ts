import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { parseStartContext } from "@/lib/agent/startContext";
import type { MemoryDeliveryReceipt } from "@/lib/memory/deliveryLedger";
import { learnedRulesForLaunchProfile, roleMemoryProfileForIdentity } from "@/lib/memory/roleLaunch";
import { roleMemoryCollection, deleteRule } from "@/lib/memory/roleStore";
import { captureProcessIdentity } from "@/lib/processIdentity";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { POST as spawn } from "../route";
import { POST } from "./route";

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "window-context-"));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(cwd, "state");
afterAll(() => {
  setAgentRegistryForTests(null);
  if (previous) process.env.LLV_STATE_DIR = previous;
  else delete process.env.LLV_STATE_DIR;
  fs.rmSync(cwd, { force: true, recursive: true });
});

const project = "context-fixture";
const rule = "Verify the seam between a stored generation and its next host.";
const own = "Use short paragraphs.";
const context = parseStartContext({ clean: true, role: "builder", rules: [own] });
const preview = { cwd, project, engine: "codex", startContext: context };
function request(input: object, auth = true, origin = "http://localhost") {
  return new NextRequest("http://localhost/api/spawn/context", { method: "POST",
    headers: { origin, host: "localhost", "sec-fetch-site": "same-origin", "content-type": "application/json",
      ...(auth ? { cookie: "llv_operator=" + soloBrowserSession() } : {}) },
    body: JSON.stringify(input) });
}

test("the owner boundary protects both reads, including pending and missing launches", async () => {
  for (const body of [preview, { launchId: "missing" }]) {
    expect((await POST(request(body, false))).status).toBe(403);
    expect((await POST(request(body, true, "https://elsewhere.invalid"))).status).toBe(403);
  }
  expect((await POST(request({ ...preview, launchId: "mixed" }))).status).toBe(400);
  expect((await POST(request({ ...preview, cwd: "~", startContext: { clean: true, repository: true } }))).status).toBe(400);
  expect((await POST(request({ ...preview, project: "*" }))).status).toBe(400);
});

test("preview and spawn reject malformed or privileged choices before starting a host", async () => {
  for (const startContext of [null, [], {}, { clean: "false" }, { clean: false, role: "builder" },
    { clean: true, repository: 1 }, { clean: true, role: "legatus" }, { clean: true, role: ["builder"] },
    { clean: true, rules: ["\0"] }, { clean: true, rules: ["  "] }, { clean: true, rules: [42] },
    { clean: true, rules: ["x".repeat(1001)] }, { clean: false, rules: Array(11).fill("a") },
    { clean: true, allowSubagents: true }]) {
    const body = { ...preview, startContext };
    expect((await POST(request(body))).status).toBe(400);
    expect((await spawn(request(body))).status).toBe(400);
  }
  for (const engine of ["copilot", "antigravity"]) {
    for (const route of [POST, spawn]) {
      const response = await route(request({ ...preview, engine }));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain("Clean mode requires Claude or Codex");
    }
  }
  expect((await spawn(request({ ...preview, role: "builder" }))).status).toBe(400);
});

test("a direct start binds the choices to the request and preserves the message verbatim", async () => {
  const store = new AgentRegistry(path.join(cwd, "spawn.json"), undefined, undefined, { sqliteMode: "off" });
  const socket = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(cwd, "unused.sock");
  const body = { ...preview, engine: "claude", clientAttemptId: "context-identity", prompt: "  Explore this project.\n" };
  const account = { engine: "claude" as const, accountId: "default", kind: "managed" as const,
    home: cwd, transcriptRoot: cwd, env: { NODE_ENV: "test" as const } };
  const submit = (value: object, auth = true) => spawn.withDependencies(request(value, auth), {
    registry: () => store, assertStructuredRuntime: () => {}, resolveHealthySpawnAccount: async () => account,
    resolveSpawnAccount: () => account, runtimeHostClient: () => ({} as RuntimeHostClient), defer: () => {},
    storeImages: () => [], spawnStructuredConversation: async () => { throw Error("unexpected host"); },
  });
  try {
    expect((await submit(body, false)).status).toBe(403);
    expect((await submit({ ...body, clientAttemptId: "oversized-question", prompt: "x".repeat(32_001) })).status).toBe(413);
    expect((await submit({ ...body, clientAttemptId: "home-repository", cwd: "~", startContext: { ...context, repository: true } })).status).toBe(400);
    const response = await submit(body);
    expect(response.status, await response.text()).toBe(202);
    const receipt = store.spawnReceiptForClientAttempt(body.clientAttemptId)!;
    expect(receipt.launchProfile).toMatchObject({ startContext: context, cleanMemory: true, learnedRules: { project, roleId: "builder" } });
    expect(receipt.agentRole).toBeNull();
    expect(receipt.launchDisplay?.echo).toBe(body.prompt);
    expect((await submit({ ...body, startContext: { ...context, rules: [] } })).status).toBe(409);
  } finally {
    if (socket) process.env.LLV_RUNTIME_HOST_SOCKET = socket;
    else delete process.env.LLV_RUNTIME_HOST_SOCKET;
    store.close();
  }
});

test("the selected role alone reaches the launch, and its receipt survives a store reopen and resume", async () => {
  const source = { project, pipelineId: "example", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_example" };
  const at = "2026-10-12T00:00:00.000Z";
  const why = "A restart exposed a discrepancy between the stored and active settings.";

  const id = "r_0000000000000001", common = "r_0000000000000002";
  const shared = "Check access before opening a stored record on any machine.";
  roleMemoryCollection(true)!.boundedPatch(32, tx => {
    for (const [scope, key, text] of [
      ["role:" + project + ":builder", id, rule], ["role:*:builder", common, shared],
      ["role:*:architect", "r_0000000000000003", "Other role."],
      ["project:" + project, "r_0000000000000004", "Project only."],
      ["machine", "r_0000000000000005", "Machine only."],
    ] as const) {
      tx.put({ kind: "rule", id: key, scope, rule: text, why, source, state: "active", hints: [], createdAt: at, changedAt: at });
      tx.put({ kind: "scope", scope, revision: 1, active: [key], history: [] });
    }
  });
  const expected = [{ id, text: rule }, { id: common, text: shared }];
  expect(await (await POST(request(preview))).json()).toMatchObject({ ceiling: 3, rules: expected, engineMemory: false });
  expect(await (await POST(request({ ...preview, startContext: { clean: true } }))).json())
    .toMatchObject({ ceiling: 0, rules: [], repositoryInstructions: false, engineMemory: false });
  const filename = path.join(cwd, "registry.json");
  const open = () => new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  let store = open();
  setAgentRegistryForTests(store);
  try {
    const launchProfile = emptyLaunchProfile({ title: "Check stored host options", cwd, project, startContext: context });
    const begun = store.beginSpawnRequest({ engine: "codex", cwd, origin: { kind: "operator" }, transport: "structured", launchProfile });
    if (begun.kind !== "created") throw Error("launch unavailable");
    const { launchId, conversationId } = begun.receipt;
    expect((await POST(request({ launchId }))).status).toBe(202);
    let memory: MemoryDeliveryReceipt | undefined;
    const profile = begun.receipt.launchProfile;
    const text = await learnedRulesForLaunchProfile(profile, { engine: "codex", conversationId, cwd }, value => { memory = value; });
    expect(text).toEqual(rule + "\n" + shared + "\n\n" + own);
    expect(memory?.contextDelivery?.rules.map(item => item.id)).toEqual([id, common]);
    const key = { engine: "codex" as const, sessionId: "window-fixture" };
    const owner = captureProcessIdentity(process.pid);
    const staged = store.stageStructuredSpawn(launchId, {
      key, cwd, accountId: null, artifactPath: path.join(cwd, "sessions", "example.jsonl"), launchProfile: profile,
      status: "idle", host: null, structuredHost: { kind: "codex-app-server", endpoint: "stdio:fixture",
        process: owner, eventCursor: 0, protocolVersion: "v2", writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
      claimEpoch: 1, claimOwner: "structured-host:" + JSON.stringify(owner), pendingAction: "spawn",
    }, memory?.contextDelivery);
    expect(staged.kind).toBe("settled");
    store.finalizeStructuredSpawn(launchId);
    store.close();
    store = open();
    setAgentRegistryForTests(store);
    deleteRule(id);
    deleteRule(common);
    const answer = await POST(request({ launchId }));
    expect(await answer.json()).toMatchObject({ count: 3, rules: expected, startContext: context, engineMemory: false });
    const resumed = store.beginSpawnRequest({ engine: "codex", cwd, conversationId, purpose: "resume-successor",
      origin: { kind: "successor" }, launchProfile: emptyLaunchProfile({ cwd }) });
    if (resumed.kind !== "created") throw Error("resume unavailable");
    const adopted = roleMemoryProfileForIdentity(resumed.receipt.launchProfile, null, project, false, true);
    expect(adopted).toMatchObject({ cleanMemory: true, startContext: context, learnedRules: { project, roleId: "builder" } });
    expect(await learnedRulesForLaunchProfile(adopted)).toBe(own);
    expect(await learnedRulesForLaunchProfile({ startContext: parseStartContext({ clean: false, rules: [own] }) })).toBe(own);
    expect(await learnedRulesForLaunchProfile({ cleanMemory: true, learnedRules: profile.learnedRules })).toBeUndefined();
  } finally { setAgentRegistryForTests(null); store.close(); }
});
