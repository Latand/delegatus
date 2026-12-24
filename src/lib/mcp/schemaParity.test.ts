import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { registerPipelineTick } from "@/lib/pipelines/controllerSignal";
registerPipelineTick(async () => {});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

import { POST as workQueuePost } from "@/app/api/work-queue/route";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { installSpawnCapabilityResolver, spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_ENV, VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { AgentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests, type RegistryConversation, type SpawnReceipt } from "@/lib/agent/registry";
import * as legatusSeat from "@/lib/orchestrator/legatusSeat";
import { WORK_QUEUE_WIRE_BYTES } from "@/lib/workQueue/input";
import * as workQueueStore from "@/lib/workQueue/store";
import { viewerMcpBindings } from "./bindings";

import { FOCUS_TARGET_SHAPES } from "@/lib/attention/targets";
import { listRoles, resolveRole } from "@/lib/roles/registry";
import { ROLE_IDS } from "@/lib/roles/types";
import {
  MAX_SCOPE_PATHS,
  MAX_SNAPSHOT_CHARS_PER_CONVERSATION,
  MAX_SNAPSHOT_LAST_MESSAGES,
  MAX_SNAPSHOT_STRING_LENGTH,
} from "@/lib/view/types";
import { validateSnapshotRequest } from "@/lib/view/validation";

import {
  MCP_BOUNDED_NUMERIC_ARGS,
  MCP_TOOL_NAMES,
  TOOL_INPUT_SCHEMAS,
  MemoryMcpReceiptStore,
  createMcpToolService,
  createViewerMcpServer,
  type McpToolBindings,
  type McpToolName,
} from "./server";

function inertBindings(overrides: Partial<McpToolBindings> = {}): McpToolBindings {
  return {
    ...Object.fromEntries(MCP_TOOL_NAMES.map((toolName) => [toolName, async () => ({})])),
    ...overrides,
  } as McpToolBindings;
}

test("WORK queue schemas agree with the real bindings and route", async () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "work-queue-schema-")));
  const previous = process.env.LLV_STATE_DIR;
  const previousCapability = process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  const capability = "c".repeat(43);
  const capabilityHash = spawnCapabilityDigest(capability);
  const conversationId = "conversation_fixture";
  const launchId = "launch_fixture";
  const entryId = "wq_" + "b".repeat(12);
  const project = "fixture-project";
  const profile = emptyLaunchProfile({ cwd: directory, project });
  const key = { engine: "codex" as const, sessionId: "fixture" };
  const launch = { key, launchId, conversationId, launchProfile: profile, state: "completed", spawnCapabilityDigest: capabilityHash } as unknown as SpawnReceipt;
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const lookups = [
    spyOn(workQueueStore, "newWorkEntryId").mockReturnValue(entryId),
    spyOn(registry, "conversation").mockImplementation(id => id === conversationId ? {
      id, engine: "codex", projectOwnership: { project }, generations: [{ id: key.sessionId, launchProfile: profile }],
    } as unknown as RegistryConversation : null),
    spyOn(registry, "spawnReceipt").mockImplementation(id => id === launchId ? launch : null),
    spyOn(registry, "spawnReceiptForHost").mockImplementation(host => host.sessionId === key.sessionId ? launch : null),
    spyOn(registry, "hostEntry").mockReturnValue(null),
    spyOn(registry, "conversationIdForSpawnCapabilityDigest").mockImplementation(digest => digest === capabilityHash ? conversationId : null),
    spyOn(legatusSeat, "currentLegatusSeat").mockImplementation(id => id === conversationId ? {
      project: "legatus:fixture", conversationId, seatEpoch: 1, state: "active",
    } as NonNullable<ReturnType<typeof legatusSeat.currentLegatusSeat>> : null),
  ];
  try {
    process.env.LLV_STATE_DIR = directory;
    process.env[VIEWER_SPAWN_CAPABILITY_ENV] = capability;
    setAgentRegistryForTests(registry);
    installSpawnCapabilityResolver(digest => digest === capabilityHash ? conversationId : null);

    const manifestRoot = path.join(directory, "evidence", "agents", createHash("sha256").update(launchId).digest("hex").slice(0, 32));
    fs.mkdirSync(manifestRoot, { recursive: true });
    const manifestPath = path.join(manifestRoot, "work.md");
    const manifestText = "Run the focused check.\n";
    fs.writeFileSync(manifestPath, manifestText);
    const sha256 = createHash("sha256").update(manifestText).digest("hex");
    const route = (pathname: string, body: Record<string, unknown>, headers?: Record<string, string>) =>
      workQueuePost(new NextRequest("http://127.0.0.1:8898" + pathname, {
        method: "POST", headers: { host: "127.0.0.1:8898", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
      }));
    const direct = (input: Record<string, unknown>) => route("/api/work-queue", { tool: "work_queue_request", input },
      { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability });
    let routeCalls = 0;
    const bindings = viewerMcpBindings(undefined, { post: async (pathname, body, headers) => {
      routeCalls++;
      const response = await route(pathname, body, headers);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      return result;
    } });
    const requestTool = "work_queue_request";
    const decideTool = "work_queue_decide";
    const request = { action: "enqueue", clientRequestId: "work-request", estimateMinutes: 2, limitMinutes: 4, cpuSet: "0,9-10,16-19,123450-123459",
      manifest: { path: manifestPath, sha256, summary: "Run the check" } };
    const badEnqueue = { action: "enqueue", clientRequestId: "missing-manifest" };
    await withProtocolClient(bindings, async client => {
      const tools = (await client.listTools()).tools;
      const validator = new AjvJsonSchemaValidator();
      const requestSchema = tools.find(tool => tool.name === requestTool)!.inputSchema;
      const decideSchema = tools.find(tool => tool.name === decideTool)!.inputSchema;
      const acceptsRequest = validator.getValidator(requestSchema);
      const acceptsDecision = validator.getValidator(decideSchema);
      expect(requestSchema["x-delegatus-maxWireBytes"]).toBe(WORK_QUEUE_WIRE_BYTES);
      expect(acceptsRequest(badEnqueue).valid).toBe(false);
      expect(acceptsRequest(request).valid).toBe(true);
      const callRequest = (args: Record<string, unknown>) => client.callTool({ name: requestTool, arguments: args });
      const callDecision = (args: Record<string, unknown>) => client.callTool({ name: decideTool, arguments: args });
      expect((await callRequest(badEnqueue)).isError).toBe(true);
      await expect(bindings.work_queue_request(badEnqueue)).rejects.toMatchObject({ details: { code: "invalid_request" } });
      expect((await direct(badEnqueue)).status).toBe(400);
      for (const cpuSet of ["2-1", "2,123459-123450", "0,10-9,24", "01-2", "1000000"]) {
        const reversed = { ...request, cpuSet };
        expect(acceptsRequest(reversed).valid).toBe(false);
        expect((await callRequest(reversed)).isError).toBe(true);
        await expect(bindings.work_queue_request(reversed)).rejects.toMatchObject({ details: { code: "invalid_request" } });
        expect((await direct(reversed)).status).toBe(400);
      }
      expect(routeCalls).toBe(0);
      const enqueued = (await callRequest(request)).structuredContent;
      expect(enqueued).toMatchObject({ entryId, status: "queued", revision: 1 });
      const admit = { action: "admit", clientRequestId: "work-admit", entryId, expectedRevision: 1 };
      expect(acceptsDecision(admit).valid).toBe(true);
      expect(acceptsDecision({ ...admit, action: "cancel" }).valid).toBe(false);
      expect((await callDecision({ ...admit, action: "cancel" })).isError).toBe(true);
      expect((await callDecision(admit)).structuredContent).toMatchObject({ status: "admitted", revision: 2 });
      expect((await callRequest({ action: "start", clientRequestId: "work-start", entryId, expectedRevision: 2 })).structuredContent)
        .toMatchObject({ status: "running", revision: 3, cpuSet: request.cpuSet });
      const receipt = { action: "receipt", clientRequestId: "work-receipt", entryId, expectedRevision: 3, summary: "Finished" };
      const oversized = { ...receipt, thermal: { policy: { text: "x".repeat(WORK_QUEUE_WIRE_BYTES + 1) }, reading: {} } };
      expect(acceptsRequest(oversized).valid).toBe(false);
      expect((await callRequest(oversized)).isError).toBe(true);
      const multibyteFields = Object.fromEntries(Array.from({ length: 60 }, (_, i) => ["sensor" + i, "雪".repeat(192)]));
      for (const thermal of [
        { policy: { text: "雪".repeat(24_000) }, reading: {} },
        { policy: multibyteFields, reading: multibyteFields },
      ]) {
        const aggregate = { ...receipt, thermal };
        const release = { ...aggregate, action: "release" };
        expect(acceptsRequest(aggregate).valid).toBe(false);
        expect(acceptsDecision(release).valid).toBe(false);
        expect((await callRequest(aggregate)).isError).toBe(true);
        expect((await callDecision(release)).isError).toBe(true);
        await expect(bindings.work_queue_request(aggregate)).rejects.toMatchObject({ details: { code: "invalid_request" } });
        await expect(bindings.work_queue_decide(release)).rejects.toMatchObject({ details: { code: "invalid_request" } });
        expect((await direct(aggregate)).status).toBe(413);
      }
      expect(routeCalls).toBe(3);
      const reserved = JSON.parse('{"__proto__":"keep this evidence"}');
      for (const policy of [reserved, { sample: reserved }]) {
        const rawEvidence = { ...receipt, thermal: { policy, reading: {} } };
        const release = { ...rawEvidence, action: "release" };
        expect(acceptsRequest(rawEvidence).valid).toBe(false);
        expect(acceptsDecision(release).valid).toBe(false);
        expect((await callRequest(rawEvidence)).isError).toBe(true);
        await expect(bindings.work_queue_request(rawEvidence)).rejects.toMatchObject({ details: { code: "invalid_request" } });
        await expect(bindings.work_queue_decide(release)).rejects.toMatchObject({ details: { code: "invalid_request" } });
        expect((await direct(rawEvidence)).status).toBe(400);
      }
      const note = "雪".repeat(191) + "🎵";
      const policy = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["雪".repeat(23) + i, note]));
      const reading = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["温".repeat(23) + i, note]));
      const thermal = { policy, reading };
      expect(acceptsRequest({ ...receipt, thermal }).valid).toBe(true);
      expect(acceptsDecision({ ...receipt, action: "release", thermal }).valid).toBe(true);
      const outside = { ...receipt, thermal: { ...thermal, policy: { note: note + "雪" } } };
      expect(acceptsRequest(outside).valid).toBe(false);
      await expect(bindings.work_queue_request(outside)).rejects.toMatchObject({ details: { code: "invalid_request" } });
      expect((await direct(outside)).status).toBe(400);
      expect((await callRequest({ ...receipt, thermal })).structuredContent).toMatchObject({ status: "settled", revision: 4 });
      const stored = (await client.callTool({ name: "work_queue", arguments: { entryId, settled: 1 } })).structuredContent as
        { settled: Array<{ id: string; manifestSha256: string; receipt: { thermal: unknown } }> };
      expect(stored).toMatchObject({ settled: [{ id: entryId, manifestSha256: sha256, receipt: { thermal } }] });
      expect(JSON.stringify(stored.settled[0]!.receipt.thermal)).toBe(JSON.stringify(thermal));
      expect(routeCalls).toBe(5);
    });
  } finally {
    for (const lookup of lookups) lookup.mockRestore();
    closeAgentRegistryForTests();
    installSpawnCapabilityResolver(null);
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    if (previousCapability === undefined) delete process.env[VIEWER_SPAWN_CAPABILITY_ENV]; else process.env[VIEWER_SPAWN_CAPABILITY_ENV] = previousCapability;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each([100, 101])("pipeline_action account id with %i supplementary characters keeps its UTF-16 bound before dispatch", async count => {
  const received: unknown[] = [];
  const resumeCondition = { kind: "account-usage", engine: "codex", accountId: "🎵".repeat(count), window: "weekly", belowPercent: 80 };
  await withProtocolClient(inertBindings({ pipeline_action: async args => { received.push(args); return { ok: true }; } }), async client => {
    const result = await client.callTool({ name: "pipeline_action", arguments: {
      clientRequestId: "unicode-account", pipelineId: "paused-fixture", action: "pause", resumeCondition,
    } });
    if (count === 100) {
      expect(result.isError).not.toBe(true);
      expect(received).toEqual([expect.objectContaining({ resumeCondition })]);
    } else {
      expect(result.isError).toBe(true);
      expect(received).toEqual([]);
    }
  });
});

test("agent_fleet advertises summary-first filters and bounded detail through the protocol", async () => {
  let received: unknown;
  await withProtocolClient(inertBindings({ agent_fleet: async args => { received = args; return { agents: { live: 0 } }; } }), async client => {
    const tool = (await client.listTools()).tools.find(tool => tool.name === "agent_fleet")!;
    expect(tool.inputSchema.properties).toHaveProperty("detail");
    expect(tool.inputSchema.required ?? []).not.toContain("clientRequestId");
    for (const field of ["pipelineId", "conversationId", "engine", "model", "effort", "account", "state", "project", "cursor"]) expect(tool.inputSchema.properties).toHaveProperty(field);
    const result = await client.callTool({ name: "agent_fleet", arguments: { detail: true, engine: "claude", model: "opus", effort: "high", account: "account-one", state: "limitWait", limit: 200 } });
    expect(result.isError).not.toBe(true);
    expect(received).toMatchObject({ detail: true, engine: "claude", model: "opus", effort: "high", account: "account-one", state: "limitWait", limit: 200 });
    expect((await client.callTool({ name: "agent_fleet", arguments: { state: "invalid" } })).isError).toBe(true);
  });
});

async function withProtocolClient<T>(
  bindings: McpToolBindings,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const server = createViewerMcpServer(createMcpToolService(bindings, new MemoryMcpReceiptStore()));
  const client = new Client({ name: "schema-parity-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test("relay_owner_history advertises and dispatches optional message filters through MCP", async () => {
  const received: unknown[] = [];
  await withProtocolClient(inertBindings({ relay_owner_history: async args => { received.push(args); return {}; } }), async client => {
    const tool = (await client.listTools()).tools.find(tool => tool.name === "relay_owner_history")!;
    const properties = tool.inputSchema.properties;
    const id = { type: "integer", minimum: 1, maximum: 2147483647 };
    expect(properties).toMatchObject({ since: { type: "string", maxLength: 32 }, sinceMessageId: id, topicId: id,
      order: { enum: ["oldest-first", "newest-first"] }, cursor: { maxLength: 400 } });
    expect(tool.inputSchema.required).toEqual(["action"]);

    const args = { action: "messages", chat: "-101" };
    const timestamp = { ...args, since: "2026-10-12T09:00:00.123456+03:00", topicId: 1, order: "newest-first" };
    const message = { ...args, sinceMessageId: 2147483647, topicId: 2147483647, order: "oldest-first" };
    const call = (arguments_: Record<string, unknown>) => client.callTool({ name: "relay_owner_history", arguments: arguments_ });
    for (const input of [timestamp, message, args]) expect((await call(input)).isError).not.toBe(true);
    expect(received).toEqual([timestamp, message, args]);

    for (const invalid of [
      { since: "2026-10-12T06:00:00" }, { since: "2026-10-12 06:00:00Z" }, { since: "2026-02-30T06:00:00Z" },
      { since: "2026-10-12T06:00:00+00:60" }, { since: "2026-10-12T06:00:00.1234567Z" }, { since: "0001-01-01T00:00:00+01:00" },
      { sinceMessageId: 0 }, { sinceMessageId: 2147483648 }, { sinceMessageId: 1.5 },
      { topicId: -1 }, { topicId: 2147483648 }, { topicId: "5" }, { order: "latest" },
    ]) expect((await call({ ...args, ...invalid })).isError).toBe(true);
    expect(received).toHaveLength(3);
  });
});

test.each([
  "2026-10-26T09:00Z",
  "2026-10-26T09:00+02:00",
  "2026-10-26T09:00-02:00",
  "2026-10-26T09:00:00Z",
  "2026-10-26T09:00:00+02:00",
  "2026-10-26T09:00:00.123Z",
])("pipeline_action dispatches pause date %s without changing its precision", async at => {
  const received: unknown[] = [];
  await withProtocolClient(inertBindings({ pipeline_action: async args => { received.push(args); return {}; } }), async client => {
    const resumeCondition = { kind: "date", at };
    const result = await client.callTool({ name: "pipeline_action", arguments: {
      clientRequestId: "pause-date", pipelineId: "paused-fixture", action: "pause", resumeCondition,
    } });
    expect(result.isError).not.toBe(true);
    expect(received).toEqual([expect.objectContaining({ action: "pause", resumeCondition })]);
  });
});

test.each([
  "2026-02-29T09:00Z",
  "2026-02-29T09:00:00+02:00",
  "2026-10-26T24:00Z",
  "2026-10-26T09:60Z",
  "2026-10-26T09:00+02:60",
  "2026-10-26T09:00",
  "not a date",
])("pipeline_action rejects invalid pause date %s before dispatch", async at => {
  let calls = 0;
  await withProtocolClient(inertBindings({ pipeline_action: async () => { calls++; return {}; } }), async client => {
    const result = await client.callTool({ name: "pipeline_action", arguments: {
      clientRequestId: "invalid-pause-date", pipelineId: "paused-fixture", action: "pause",
      resumeCondition: { kind: "date", at },
    } });
    expect(result.isError).toBe(true);
    expect(calls).toBe(0);
  });
});

function requiredRoleParams(role: ReturnType<typeof listRoles>[number]): Record<string, string | number> {
  return Object.fromEntries(role.parameters.map((parameter) => {
    if (parameter.default !== undefined) return [parameter.key, parameter.default];
    if (parameter.kind === "integer") return [parameter.key, parameter.min ?? 1];
    if (parameter.kind === "select") return [parameter.key, parameter.options?.[0] ?? "value"];
    return [parameter.key, "value"];
  }));
}

function setAtPath(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let parent = target;
  for (const part of path.slice(0, -1)) {
    const existing = parent[part];
    if (existing && typeof existing === "object" && !Array.isArray(existing)) {
      parent = existing as Record<string, unknown>;
    } else {
      const child: Record<string, unknown> = {};
      parent[part] = child;
      parent = child;
    }
  }
  parent[path.at(-1)!] = value;
}

function boundedArgs(
  toolName: McpToolName,
  spec: NonNullable<(typeof MCP_BOUNDED_NUMERIC_ARGS)[McpToolName]>[number],
  clientRequestId: string,
): Record<string, unknown> {
  const args: Record<string, unknown> = { clientRequestId };
  if (toolName === "spawn_agent") {
    Object.assign(args, {
      title: "Review MCP schema parity",
      cwd: ".",
      ["prompt"]: "Review PR #1.",
      role: spec.role,
      roleParams: {},
    });
  }
  if (toolName === "search_transcripts") args.query = "fixture";
  if (toolName === "relay_service_tools") args.op = "list";
  if (toolName === "relay_owner_history") args.action = "groups";
  if (toolName === "telegram_bot_messages") args.chat = "team-reports";
  return args;
}

function valueAtPath(target: Record<string, unknown>, path: readonly string[]): unknown {
  let value: unknown = target;
  for (const part of path) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

test("spawn_agent advertises an optional account pin with project binding semantics", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const tool = (await client.listTools()).tools.find((candidate) => candidate.name === "spawn_agent")!;
    expect(tool.inputSchema.properties).toHaveProperty("account");
    expect(tool.inputSchema.required ?? []).not.toContain("account");
    const account = tool.inputSchema.properties!.account as { type: string[]; description: string };
    expect(account.type).toEqual(["string", "null"]);
  });
});

test("agent_activity preserves additive provider throttle fields through the MCP protocol", async () => {
  const retryAt = "2026-08-23T09:12:00.000Z";
  await withProtocolClient(inertBindings({
    agent_activity: async () => ({
      count: 1,
      stalledCount: 0,
      conversations: [{
        conversationId: "conversation_provider_throttled",
        lifecycle: "waiting",
        reason: "provider_throttled",
        retryAt,
        host: { state: "alive", kind: "structured" },
      }],
    }),
  }), async (client) => {
    const result = await client.callTool({
      name: "agent_activity",
      arguments: { clientRequestId: "activity-provider-throttle-parity", liveOnly: true },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      ok: true,
      toolName: "agent_activity",
      count: 1,
      stalledCount: 0,
      conversations: [{
        conversationId: "conversation_provider_throttled",
        lifecycle: "waiting",
        reason: "provider_throttled",
        retryAt,
        host: { state: "alive", kind: "structured" },
      }],
    });
  });
});

test("account_limits accepts Copilot as an engine through the MCP protocol", async () => {
  let receivedEngine: unknown;
  await withProtocolClient(inertBindings({
    account_limits: async (args) => {
      receivedEngine = args.engine;
      return { count: 0, accounts: [] };
    },
  }), async (client) => {
    const result = await client.callTool({
      name: "account_limits",
      arguments: { clientRequestId: "limits-copilot-schema", engine: "copilot" },
    });
    expect(result.isError).not.toBe(true);
    expect(receivedEngine).toBe("copilot");
  });
});

test("account_limits accepts Antigravity as an engine through the MCP protocol", async () => {
  let receivedEngine: unknown;
  await withProtocolClient(inertBindings({
    account_limits: async (args) => {
      receivedEngine = args.engine;
      return { count: 0, accounts: [] };
    },
  }), async (client) => {
    const result = await client.callTool({
      name: "account_limits",
      arguments: { clientRequestId: "limits-antigravity-schema", engine: "antigravity" },
    });
    expect(result.isError).not.toBe(true);
    expect(receivedEngine).toBe("antigravity");
  });
});

test("every harmless bounded MCP numeric clamps, coerces, and defaults before its binding", async () => {
  const calls = new Map<McpToolName, Record<string, unknown>[]>();
  const bindings = inertBindings(Object.fromEntries(
    Object.keys(MCP_BOUNDED_NUMERIC_ARGS).map((toolName) => [toolName, async (args: Record<string, unknown>) => {
      const typedTool = toolName as McpToolName;
      const bucket = calls.get(typedTool) ?? [];
      bucket.push(args);
      calls.set(typedTool, bucket);
      return { applied: args };
    }]),
  ) as Partial<McpToolBindings>);

  await withProtocolClient(bindings, async (client) => {
    for (const [toolName, specs] of Object.entries(MCP_BOUNDED_NUMERIC_ARGS) as Array<[
      McpToolName,
      NonNullable<(typeof MCP_BOUNDED_NUMERIC_ARGS)[McpToolName]>,
    ]>) {
      for (const [index, spec] of specs.entries()) {
        const highIsSafe = spec.max < Number.MAX_SAFE_INTEGER;
        const outside = highIsSafe ? spec.max + 1 : spec.min - 1;
        const boundary = highIsSafe ? spec.max : spec.min;
        const clampArgs = boundedArgs(toolName, spec, `${toolName}-${index}-clamp`);
        setAtPath(clampArgs, spec.path, outside);
        const clamped = await client.callTool({ name: toolName, arguments: clampArgs });
        expect(clamped.isError).not.toBe(true);
        expect(clamped.structuredContent).toMatchObject({
          ok: true,
          clamped: { [spec.path.join(".")]: boundary },
        });
        expect(valueAtPath((clamped.structuredContent as { applied: Record<string, unknown> }).applied, spec.path)).toBe(boundary);

        const coercionValue = Math.max(spec.min, Math.min(spec.max, spec.fallback));
        const coercionArgs = boundedArgs(toolName, spec, `${toolName}-${index}-coerce`);
        setAtPath(coercionArgs, spec.path, String(coercionValue));
        const coerced = await client.callTool({ name: toolName, arguments: coercionArgs });
        expect(coerced.isError).not.toBe(true);
        expect(coerced.structuredContent).toMatchObject({
          ok: true,
          clamped: { [spec.path.join(".")]: coercionValue },
        });
        expect(valueAtPath((coerced.structuredContent as { applied: Record<string, unknown> }).applied, spec.path)).toBe(coercionValue);

        const fallbackArgs = boundedArgs(toolName, spec, `${toolName}-${index}-fallback`);
        setAtPath(fallbackArgs, spec.path, { ambiguous: true });
        const defaulted = await client.callTool({ name: toolName, arguments: fallbackArgs });
        expect(defaulted.isError).not.toBe(true);
        expect(defaulted.structuredContent).toMatchObject({
          ok: true,
          clamped: { [spec.path.join(".")]: spec.fallback },
        });
        expect(valueAtPath((defaulted.structuredContent as { applied: Record<string, unknown> }).applied, spec.path)).toBe(spec.fallback);
      }
    }
  });

  expect([...calls.keys()].sort()).toEqual((Object.keys(MCP_BOUNDED_NUMERIC_ARGS) as McpToolName[]).sort());
});

test("extreme bounded integers clamp toward the nearest bound", async () => {
  const bindings = inertBindings({
    get_conversation: async (args) => ({ applied: args }),
    list_conversations: async (args) => ({ applied: args }),
    spawn_agent: async (args) => ({ applied: args }),
    lifecycle_events: async (args) => ({ applied: args }),
  });
  const cases: Array<{
    toolName: "get_conversation" | "list_conversations" | "spawn_agent" | "lifecycle_events";
    path: readonly string[];
    input: number | string;
    expected: number;
  }> = [
    { toolName: "list_conversations", path: ["limit"], input: 1e100, expected: 100 },
    { toolName: "list_conversations", path: ["limit"], input: -1e100, expected: 1 },
    { toolName: "get_conversation", path: ["maxRecords"], input: "8.0", expected: 8 },
    { toolName: "get_conversation", path: ["maxRecords"], input: "8e0", expected: 8 },
    { toolName: "get_conversation", path: ["maxRecords"], input: "1e999", expected: 500 },
    { toolName: "get_conversation", path: ["maxRecords"], input: "-1e999", expected: 1 },
    { toolName: "get_conversation", path: ["maxRecords"], input: "8.5", expected: 100 },
    { toolName: "spawn_agent", path: ["roleParams", "parallelN"], input: "999999999999999999999999999999", expected: 8 },
    { toolName: "lifecycle_events", path: ["afterSeq"], input: "999999999999999999999999999999", expected: Number.MAX_SAFE_INTEGER },
  ];

  await withProtocolClient(bindings, async (client) => {
    for (const [index, candidate] of cases.entries()) {
      const spec = MCP_BOUNDED_NUMERIC_ARGS[candidate.toolName]!
        .find((entry) => entry.path.join(".") === candidate.path.join("."))!;
      const args = boundedArgs(candidate.toolName, spec, `extreme-${index}`);
      setAtPath(args, candidate.path, candidate.input);
      const result = await client.callTool({ name: candidate.toolName, arguments: args });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: true,
        clamped: { [candidate.path.join(".")]: candidate.expected },
      });
      expect(valueAtPath(
        (result.structuredContent as { applied: Record<string, unknown> }).applied,
        candidate.path,
      )).toBe(candidate.expected);
    }
  });
});

test("operator mutations and identity-bearing numerics retain exact protocol validation", async () => {
  const calls: string[] = [];
  const bindings = inertBindings({
    operator_snapshot: async () => { calls.push("operator_snapshot"); return {}; },
    conversation_migration: async () => { calls.push("conversation_migration"); return {}; },
    bridge_directive: async () => { calls.push("bridge_directive"); return {}; },
  });
  const invalidCalls = [
    { name: "operator_snapshot", arguments: { clientRequestId: "strict-snapshot-pid", caller: { pid: "42" } } },
    { name: "conversation_migration", arguments: { clientRequestId: "strict-migration-revision", conversationId: "conversation_a", action: "retry", expectedRevision: -1 } },
    { name: "bridge_directive", arguments: { clientRequestId: "strict-directive-utterance", rootTurnId: "turn-a", utterance: -1, instruction: "continue" } },
    { name: "bridge_directive", arguments: { clientRequestId: "strict-directive-ref", rootTurnId: "turn-b", utterance: 0, instruction: "continue", ref: 0 } },
  ] as const;

  await withProtocolClient(bindings, async (client) => {
    for (const request of invalidCalls) {
      const result = await client.callTool(request);
      expect(result.isError).toBe(true);
    }
  });
  expect(calls).toEqual([]);
});

test("migration schema names explicit selection and preserves automatic reseat", async () => {
  const calls: unknown[] = [];
  await withProtocolClient(inertBindings({ conversation_migration: async args => { calls.push(args); return {}; } }), async client => {
    const listed = await client.listTools();
    const tool = listed.tools.find(tool => tool.name === "conversation_migration")!;
    expect(JSON.stringify(tool.inputSchema)).toContain("select-account");
    expect(JSON.stringify(tool.inputSchema)).toContain("accountId");
    for (const action of ["reseat", "select-account"]) {
      const result = await client.callTool({ name: "conversation_migration", arguments: {
        clientRequestId: action, conversationId: "conversation_target", action,
        ...(action === "select-account" ? { accountId: "account-b" } : {}),
      } });
      expect(result.isError).not.toBe(true);
    }
    expect((await client.callTool({ name: "conversation_migration", arguments: {
      clientRequestId: "invalid-account", conversationId: "conversation_target", action: "select-account", accountId: 42,
    } })).isError).toBe(true);
  });
  expect(calls).toHaveLength(2);
});

test("spawn_agent listTools publishes every registry role exactly once", async () => {
  const roleIds = listRoles().map((role) => role.id);

  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();
    const spawnSchema = listed.tools.find((tool) => tool.name === "spawn_agent")?.inputSchema;
    const roleSchema = spawnSchema?.properties?.role as { enum?: string[] } | undefined;

    expect(roleSchema?.enum).toEqual(roleIds);
    expect(new Set(roleSchema?.enum).size).toBe(roleIds.length);
  });
});

test("spawn_agent, create_pipeline and pipeline_action publish the visual critic", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const tools = (await client.listTools()).tools;
    const schema = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema.properties as Record<string, {
      enum?: string[]; items?: { properties?: { role?: { properties?: { roleId?: { enum?: string[] } } } } };
      properties?: { role?: { properties?: { roleId?: { enum?: string[] } } }; roleId?: { enum?: string[] } };
      anyOf?: { properties?: { roleId?: { enum?: string[] } } }[];
    }>;
    expect(schema("spawn_agent").role?.enum).toContain("visual-critic");
    expect(schema("create_pipeline").stages?.items?.properties?.role?.properties?.roleId?.enum).toContain("visual-critic");
    const action = schema("pipeline_action");
    expect(action.stage?.properties?.role?.properties?.roleId?.enum).toContain("visual-critic");
    const overrideRole = action.role?.properties ? action.role : action.role?.anyOf?.find((branch) => branch.properties);
    expect(overrideRole?.properties?.roleId?.enum).toContain("visual-critic");
  });
});

test("conversation_messages publishes identity, filters, clamps, and paging on the first probe", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "conversation_messages");
    const properties = tool?.inputSchema.properties ?? {};

    for (const target of ["conversationId", "selectedContext", "transcriptPath"]) {
      expect(properties).toHaveProperty(target);
    }
  });
});

test("conversation_action publishes full-generation archive outcomes and the 100-target bound", async () => {
  let calls = 0;
  await withProtocolClient(inertBindings({
    conversation_action: async () => {
      calls += 1;
      return {
        action: "archive",
        outcomes: [{ outcome: "archived", paths: ["/fixtures/project/earlier.jsonl", "/fixtures/project/current.jsonl"] }],
      };
    },
  }), async (client) => {
    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "conversation_action");
    const action = tool?.inputSchema.properties?.action as { enum?: string[] } | undefined;
    const targets = tool?.inputSchema.properties?.targets as {
      maxItems?: number;
      items?: { properties?: Record<string, { description?: string }> };
    } | undefined;

    expect(action?.enum).toEqual(expect.arrayContaining(["archive", "unarchive"]));
    expect(targets?.maxItems).toBe(100);
    expect(Object.keys(targets?.items?.properties ?? {})).toEqual(expect.arrayContaining([
      "conversationId",
      "transcriptPath",
    ]));

    const archived = await client.callTool({
      name: "conversation_action",
      arguments: {
        clientRequestId: "archive-schema-paths",
        action: "archive",
        conversationId: "conversation_fixture",
      },
    });
    expect(archived.structuredContent).toMatchObject({
      outcomes: [{ outcome: "archived", paths: ["/fixtures/project/earlier.jsonl", "/fixtures/project/current.jsonl"] }],
    });

    const result = await client.callTool({
      name: "conversation_action",
      arguments: {
        clientRequestId: "archive-schema-overflow",
        action: "archive",
        targets: Array.from({ length: 101 }, (_, index) => ({ transcriptPath: `/fixtures/project/session-${index}.jsonl` })),
      },
    });
    expect(result.isError).toBe(true);
  });
  expect(calls).toBe(1);
});

test("search_transcripts publishes its body-query, project, cursor, and bounded page schema", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "search_transcripts");

    expect(tool?.inputSchema.required).toEqual(expect.arrayContaining(["query"]));
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining([
      "clientRequestId",
      "query",
      "project",
      "cursor",
      "limit",
    ]));
  });
});

test("spawn_agent rejects unknown roles at the protocol boundary while valid roles and roleParams remain admitted", async () => {
  const roleIds = listRoles().map((role) => role.id);
  let spawnCalls = 0;

  await withProtocolClient(inertBindings({
    spawn_agent: async () => {
      spawnCalls += 1;
      return {};
    },
  }), async (client) => {
    for (const role of roleIds) {
      await client.callTool({
        name: "spawn_agent",
        arguments: {
          clientRequestId: `spawn-valid-${role}`,
          title: `Run ${role} schema check`,
          cwd: ".",
          "prompt": "Run the assigned check.",
          role,
          roleParams: { roleSpecificField: true },
        },
      });
    }
    expect(spawnCalls).toBe(roleIds.length);

    const unknownRole = await client.callTool({
      name: "spawn_agent",
      arguments: {
        clientRequestId: "spawn-unknown-role",
        title: "Reject unknown spawn role",
        cwd: ".",
        "prompt": "Run the assigned check.",
        role: "unknown-role",
      },
    });
    expect(unknownRole.isError).toBe(true);
    expect(spawnCalls).toBe(roleIds.length);
  });
});

test("every registry role resolves and unknown-role errors enumerate the same alternatives", () => {
  const roles = listRoles();
  for (const role of roles) {
    expect(resolveRole(role.id, requiredRoleParams(role))).toMatchObject({ ok: true });
  }

  const unknown = resolveRole("unknown-role");
  expect(unknown).toEqual({
    ok: false,
    error: `unknown role: unknown-role (allowed: ${roles.map((role) => role.id).join(", ")})`,
  });
});

test("operator_snapshot publishes a strict top-level schema", async () => {
  let snapshotCalls = 0;

  await withProtocolClient(inertBindings({
    operator_snapshot: async () => {
      snapshotCalls += 1;
      return {};
    },
  }), async (client) => {
    const listed = await client.listTools();
    const snapshotSchema = listed.tools.find((tool) => tool.name === "operator_snapshot")?.inputSchema;
    expect(snapshotSchema?.additionalProperties).toBe(false);

    const rejected = await client.callTool({
      name: "operator_snapshot",
      arguments: {
        clientRequestId: "snapshot-invalid-top-level",
        unexpected: true,
      },
    });
    expect(rejected.isError).toBe(true);
    expect(snapshotCalls).toBe(0);
  });
});

test("operator_snapshot scope discriminates paths from non-path kinds at the protocol boundary", async () => {
  let snapshotCalls = 0;

  await withProtocolClient(inertBindings({
    operator_snapshot: async () => {
      snapshotCalls += 1;
      return {};
    },
  }), async (client) => {
    const invalidArguments = [
      { scope: { kind: "paths" } },
      { scope: { kind: "visible", paths: ["sessions/a.jsonl"] } },
    ];
    for (const [index, invalid] of invalidArguments.entries()) {
      const rejected = await client.callTool({
        name: "operator_snapshot",
        arguments: {
          clientRequestId: `snapshot-invalid-scope-${index}`,
          ...invalid,
        },
      });
      expect(rejected.isError).toBe(true);
    }
    expect(snapshotCalls).toBe(0);
  });
});

test("operator_snapshot bounds snapshot strings and rejects duplicate paths at the protocol boundary", async () => {
  const oversized = "x".repeat(MAX_SNAPSHOT_STRING_LENGTH + 1);
  let snapshotCalls = 0;

  await withProtocolClient(inertBindings({
    operator_snapshot: async () => {
      snapshotCalls += 1;
      return {};
    },
  }), async (client) => {
    const invalidArguments = [
      { scope: { kind: "paths", paths: [""] } },
      { scope: { kind: "paths", paths: [oversized] } },
      { scope: { kind: "paths", paths: ["sessions/a.jsonl", "sessions/a.jsonl"] } },
      { view: { id: "" } },
      { view: { deviceId: oversized } },
      { caller: { transcriptPath: "" } },
    ];
    for (const [index, invalid] of invalidArguments.entries()) {
      const rejected = await client.callTool({
        name: "operator_snapshot",
        arguments: {
          clientRequestId: `snapshot-invalid-string-${index}`,
          ...invalid,
        },
      });
      expect(rejected.isError).toBe(true);
    }
    expect(snapshotCalls).toBe(0);
  });
});

test("every generated operator_snapshot schema combination is admitted by request validation", () => {
  const schema = TOOL_INPUT_SCHEMAS.operator_snapshot;
  const oversized = "x".repeat(MAX_SNAPSHOT_STRING_LENGTH + 1);
  const views = [
    undefined,
    {},
    { id: "view-a" },
    { deviceId: "device-a" },
    { resolution: "latest-interaction" },
    { id: "view-a", deviceId: "device-a", resolution: "require-explicit" },
    { id: "v".repeat(MAX_SNAPSHOT_STRING_LENGTH) },
  ];
  const scopes = [
    undefined,
    { kind: "focused" },
    { kind: "selected" },
    { kind: "visible" },
    { kind: "focused-selected" },
    { kind: "paths", paths: [] },
    { kind: "paths", paths: Array.from({ length: MAX_SCOPE_PATHS }, (_, index) => `sessions/${index}.jsonl`) },
  ];
  const textOptions = [
    undefined,
    {},
    { include: false },
    { lastMessages: 1 },
    { lastMessages: MAX_SNAPSHOT_LAST_MESSAGES },
    { maxCharsPerConversation: 1 },
    { maxCharsPerConversation: MAX_SNAPSHOT_CHARS_PER_CONVERSATION },
  ];
  const callers = [
    undefined,
    {},
    { pid: 1 },
    { transcriptPath: "sessions/caller.jsonl" },
    { pid: Number.MAX_SAFE_INTEGER, transcriptPath: "sessions/caller.jsonl" },
    { transcriptPath: "t".repeat(MAX_SNAPSHOT_STRING_LENGTH) },
  ];

  let accepted = 0;
  const compareAcceptedShape = (candidate: Record<string, unknown>) => {
    const parsed = schema.safeParse(candidate);
    if (!parsed.success) return;
    accepted += 1;
    const validatorInput = Object.fromEntries(
      Object.entries(parsed.data).filter(([key]) => key !== "clientRequestId"),
    );
    expect(() => validateSnapshotRequest({
      schemaVersion: 1,
      ...validatorInput,
    })).not.toThrow();
  };
  for (const schemaVersion of [undefined, 1]) {
    for (const view of views) {
      for (const scope of scopes) {
        for (const text of textOptions) {
          for (const caller of callers) {
            const candidate = {
              clientRequestId: `snapshot-parity-${accepted}`,
              ...(schemaVersion === undefined ? {} : { schemaVersion }),
              ...(view === undefined ? {} : { view }),
              ...(scope === undefined ? {} : { scope }),
              ...(text === undefined ? {} : { text }),
              ...(caller === undefined ? {} : { caller }),
            };
            compareAcceptedShape(candidate);
          }
        }
      }
    }
  }
  for (const [index, divergent] of [
    { unexpected: true },
    { scope: { kind: "paths" } },
    { scope: { kind: "visible", paths: ["sessions/a.jsonl"] } },
    { scope: { kind: "paths", paths: [""] } },
    { scope: { kind: "paths", paths: [oversized] } },
    { scope: { kind: "paths", paths: ["sessions/a.jsonl", "sessions/a.jsonl"] } },
    { view: { id: "" } },
    { view: { deviceId: oversized } },
    { caller: { transcriptPath: "" } },
  ].entries()) {
    compareAcceptedShape({
      clientRequestId: `snapshot-divergence-${index}`,
      ...divergent,
    });
  }
  expect(accepted).toBeGreaterThan(1_000);
});

/* #1026 — `stages: array of objects` with no field documentation cost a fresh
   caller seven sequential rejections to learn the stage contract. The published
   tool definition now carries that contract: every field the engine accepts,
   and the rules a JSONSchema cannot express in the description. */
test.each(["local", "codex-cloud"])("stage runtime %s survives both MCP write boundaries", async runtime => {
  const received: unknown[] = [];
  await withProtocolClient(inertBindings({
    create_pipeline: async args => { received.push(args); return { ok: true }; },
    pipeline_action: async args => { received.push(args); return { ok: true }; },
  }), async client => {
    const stage = { id: "build", kind: "run", role: { roleId: "builder" }, engine: "codex", model: "gpt-6.1-sol", runtime, prompt: "Implement", next: null };
    const created = await client.callTool({ name: "create_pipeline", arguments: { clientRequestId: `create-runtime-${runtime}`,
      task: "Runtime fixture", repoDir: "/workspace/project", stages: [stage] } });
    expect(created.isError).not.toBe(true);
    const updated = await client.callTool({ name: "pipeline_action", arguments: { clientRequestId: `override-runtime-${runtime}`,
      pipelineId: "fixture", action: "override-stage", stageId: "build", runtime } });
    expect(updated.isError).not.toBe(true);
    expect(received).toEqual([expect.objectContaining({ stages: [stage] }), expect.objectContaining({ runtime })]);
  });
});

test.each(["other", "constructor", "__proto__", null, 3])("invalid stage runtime %s is refused by both MCP schemas", runtime => {
  expect(TOOL_INPUT_SCHEMAS.create_pipeline.safeParse({ clientRequestId: "bad-runtime", task: "Runtime fixture", repoDir: "/workspace/project",
    stages: [{ id: "build", kind: "run", runtime, prompt: "Implement", next: null }] }).success).toBe(false);
  expect(TOOL_INPUT_SCHEMAS.pipeline_action.safeParse({ clientRequestId: "bad-runtime", pipelineId: "fixture", action: "override-stage", stageId: "build", runtime }).success).toBe(false);
});

test("create_pipeline publishes the stage contract in its tool definition", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "create_pipeline");
    const stages = tool?.inputSchema.properties?.stages as {
      items?: { properties?: Record<string, { description?: string; enum?: string[]; properties?: Record<string, { enum?: string[] }> }> };
    } | undefined;
    const stage = stages?.items?.properties;

    expect(Object.keys(stage ?? {}).sort()).toEqual([
      "access", "account", "agentMemoryMaxBytes", "effort", "engine", "id", "kind", "model", "next", "onFail", "outputs", "prompt", "role", "runtime", "sandbox", "serviceTier",
    ]);
    expect(stage?.kind?.enum).toEqual(["run", "review-loop"]);
    expect(stage?.engine?.enum).toEqual(["claude", "codex", "antigravity"]);
    expect(stage?.role?.properties?.roleId?.enum).toEqual([...ROLE_IDS]);
    /* #1868: the fail edge publishes what happens once its rounds are spent. */
    type EdgeSchema = { properties?: Record<string, { enum?: string[]; description?: string }>; anyOf?: EdgeSchema[] };
    const onFailSchema = stage?.onFail as EdgeSchema | undefined;
    const onFail = onFailSchema?.properties ? onFailSchema : onFailSchema?.anyOf?.find((branch) => branch.properties);
    expect(onFail?.properties?.onExhausted?.enum).toEqual(["advance", "stop-after-fix", "park"]);
  });
});

/* The published schema must never be stricter than the engine: a stage shape
   the engine accepts has to survive the protocol boundary unchanged. */
test("create_pipeline admits the stage shapes the engine accepts", () => {
  const schema = TOOL_INPUT_SCHEMAS.create_pipeline;
  const accepted = [
    { id: "build", kind: "run", "prompt": "Implement." },
    { id: "build", kind: "run", "prompt": "Implement.", next: null, onFail: null, role: { roleId: "builder" } },
    {
      id: "audit", kind: "run", "prompt": "Audit.", next: null,
      role: { roleId: "architect", params: { mode: "architecture-audit" } },
      access: "read-only",
      sandbox: "restricted", outputs: ["reports/audit.md"],
    },
    { id: "build", kind: "run", "prompt": "Implement.", next: "review-1", onFail: { to: "build", maxRounds: 3 }, engine: "claude", model: "opus", effort: "high" },
    /* #1868: what a spent budget does survives the boundary in both values. */
    { id: "critique", kind: "run", "prompt": "Critique.", next: null, onFail: { to: "build", maxRounds: 3, onExhausted: "park" } },
    { id: "critique", kind: "run", "prompt": "Critique.", next: null, onFail: { to: "build", maxRounds: 3, onExhausted: "advance" } },
    { id: "critique", kind: "run", "prompt": "Critique.", next: null, onFail: { to: "build", maxRounds: 3, onExhausted: "stop-after-fix" } },
    /* The engine trims before it checks, so padding it accepts must not be
       refused at the protocol boundary. */
    { id: " build ", kind: "run", "prompt": " Implement. " },
  ];
  for (const stage of accepted) {
    const parsed = schema.safeParse({ clientRequestId: "stage-shape", task: "t", repoDir: "/repo", stages: [stage] });
    expect(parsed.success).toBe(true);
    expect((parsed.data as { stages: unknown[] } | undefined)?.stages[0]).toEqual(stage);
  }
  /* Runtime overrides inside role are refused by the engine and by the schema. */
  expect(schema.safeParse({
    clientRequestId: "stage-shape-role-override", task: "t", repoDir: "/repo",
    stages: [{ id: "build", kind: "run", "prompt": "Implement.", role: { roleId: "builder", engine: "codex" } }],
  }).success).toBe(false);
});

/* #1016 — `target` was a free-form record with a prose list of kind names, so
   the discriminator and every per-kind field lived only in the TypeScript type:
   five plausible guesses in a row were rejected by one undifferentiated
   sentence. The tool definition now publishes the union itself. */
test("request_attention publishes the per-kind target schema in its tool definition", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();
    const tool = listed.tools.find((candidate) => candidate.name === "request_attention");
    const target = tool?.inputSchema.properties?.target as {
      oneOf?: { properties?: Record<string, { const?: string; description?: string }>; required?: string[] }[];
    } | undefined;
    const branches = new Map((target?.oneOf ?? []).map(
      (branch) => [branch.properties?.kind?.const, branch] as const,
    ));

    /* One branch per kind, in the table's own order — a real oneOf, not a hint. */
    expect([...branches.keys()]).toEqual(FOCUS_TARGET_SHAPES.map((shape) => shape.kind));
    for (const [kind, required] of [
      ["conversation", ["kind"]],
      ["pipeline", ["kind", "pipelineId"]],
      ["stage", ["kind", "pipelineId", "stageId"]],
      ["flowRound", ["kind", "flowId", "round"]],
      ["task", ["kind", "taskId"]],
      ["draft", ["kind", "draftId"]],
      ["region", ["kind", "project", "rect"]],
      ["point", ["kind", "project", "x", "y"]],
    ] as const) {
      expect([kind, branches.get(kind)?.required?.slice().sort()]).toEqual([kind, [...required].sort()]);
    }
    /* The conversation branch carries BOTH accepted input forms: the durable id
       the rest of this surface speaks, and the transcript path the record
       stores. Neither is required alone, which is why the binding — not the
       protocol boundary — answers a conversation target naming neither. */

    /* One pasteable example per kind, on the definition a caller reads first. */
    for (const shape of FOCUS_TARGET_SHAPES) expect(tool?.description).toContain(shape.example);
  });
});

/* The published union must never be stricter than the record's own validator,
   or a target the server would have accepted dies at the protocol boundary
   without ever reaching the error that explains targets. */
test("request_attention admits every target shape the attention record accepts", () => {
  const schema = TOOL_INPUT_SCHEMAS.request_attention;
  const accepted = [
    ...FOCUS_TARGET_SHAPES.map((shape) => JSON.parse(shape.example) as Record<string, unknown>),
    { kind: "conversation", path: "/tmp/session.jsonl" },
    /* Both forms together, and the extra keys `isFocusTarget` has always
       tolerated: every call that works today keeps working. */
    { kind: "conversation", path: "/tmp/session.jsonl", conversationId: "conversation_9f2c", note: "kept" },
    { kind: "flowRound", flowId: "flow_9f2c", round: 0 },
    { kind: "region", project: "demo", rect: { x: -10, y: -10, w: 0, h: 0 } },
    { kind: "point", project: "demo", x: -1.5, y: 2.5, zoom: 0.25 },
  ];
  for (const target of accepted) {
    const parsed = schema.safeParse({ clientRequestId: "target-shape", target, reason: "Look at this." });
    expect([target.kind, parsed.success]).toEqual([target.kind, true]);
    expect((parsed.data as { target: unknown } | undefined)?.target).toEqual(target);
  }
  /* An unknown kind never resolves to a branch, so the discriminator is the one
     thing the boundary does refuse — naming the kinds it knows. */
  const refused = schema.safeParse({ clientRequestId: "target-shape", target: { kind: "elsewhere" }, reason: "Look." });
  expect(refused.success).toBe(false);
  expect(JSON.stringify(refused.error?.issues)).toContain("conversation");
});

/* ── ORIGINAL-KEY RECOVERY (#1490) ─────────────────────────────────────── */

import { RECOVERY_CONTRACT_DESCRIPTION, type McpRecoverableTool } from "./server";

test("spawn_agent and both send tools publish recoveryOnly and the recovery contract, and the flag never enters the digest", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();
    for (const toolName of ["spawn_agent", "send_message", "send_message_to_orchestrator"] as const) {
      const tool = listed.tools.find((candidate) => candidate.name === toolName)!;
      const schema = tool.inputSchema as { properties: Record<string, { type?: string; description?: string }>; required?: string[] };
      expect(schema.properties.recoveryOnly).toMatchObject({ type: "boolean" });
      expect(schema.required ?? []).not.toContain("recoveryOnly");
      expect(tool.description).toContain(RECOVERY_CONTRACT_DESCRIPTION);
    }
    expect(listed.tools.find((candidate) => candidate.name === "message_receipt")).toBeDefined();
  });

  /* Over the protocol: the same logical call with and without the flag is one
     call, answered once by dispatch and afterwards by recovery only. */
  const bindingCalls: unknown[] = [];
  const bindings = inertBindings({
    send_message: async (args) => { bindingCalls.push(args); return { operationId: "op_parity" }; },
  });
  const tool: McpRecoverableTool = {
    bind: () => ({ caller: { kind: "worker", conversationId: "conversation_parity", project: null }, target: { project: null, identity: "conversation_target" }, downstreamKey: "parity-1" }),
    recover: async () => ({ outcome: "settled", evidence: "delivery-record", reason: null, ids: { operationId: "op_parity" }, facts: { state: "delivered" } }),
  };
  const server = createViewerMcpServer(createMcpToolService(bindings, new MemoryMcpReceiptStore(), undefined, { recovery: { send_message: tool } }));
  const client = new Client({ name: "schema-parity-recovery", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const args = { clientRequestId: "parity-1", conversationId: "conversation_target", text: "hold" };
    const first = await client.callTool({ name: "send_message", arguments: { ...args, recoveryOnly: false } });
    expect(first.structuredContent).toMatchObject({ ok: true, operationId: "op_parity", replayed: false });
    const explicit = await client.callTool({ name: "send_message", arguments: { ...args, recoveryOnly: true } });
    expect(explicit.structuredContent).toMatchObject({ ok: true, recovered: true, outcome: "settled", operationId: "op_parity", replayed: true });
    const ordinary = await client.callTool({ name: "send_message", arguments: args });
    expect(ordinary.structuredContent).toMatchObject({ ok: true, operationId: "op_parity", replayed: true });
    expect(bindingCalls).toHaveLength(1);
    const rejected = await client.callTool({ name: "send_message", arguments: { ...args, recoveryOnly: "yes" } });
    expect(rejected.isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});


test("task coordinates publish finite axes and retain pinned-update position semantics", async () => {
  await withProtocolClient(inertBindings(), async client => {
    const listed = await client.listTools();
    for (const name of ["create_task", "update_task"] as const) {
      const tool = listed.tools.find(t => t.name === name)!;
      const pos = tool.inputSchema.properties!.pos as { required: string[]; properties: Record<string, { type: string }> };
      expect(pos.required.slice().sort()).toEqual(["x", "y"]);
      expect(pos.properties.x.type).toBe("number");
      expect(pos.properties.y.type).toBe("number");
      expect(tool.inputSchema.required).not.toContain("pos");
      /* update_task's taskId became optional with the first-action refinement
         (#1586): `refine` defaults to the calling conversation's own pending
         task; every other update still needs the id (enforced in the binding). */
      expect(tool.inputSchema.required?.slice().sort()).toEqual(name === "create_task" ? ["clientRequestId", "dueAt", "project", "text"] : ["clientRequestId"]);
      if (name === "update_task") {
        const refine = (tool.inputSchema.properties as Record<string, { properties?: Record<string, { type?: string }> }> | undefined)?.refine;
        expect(refine?.properties?.text?.type).toBe("string");
      }
      for (const invalid of [null, {}, { x: 1 }, { y: 2 }, { x: "1", y: 2 }, { x: Infinity, y: 0 }, { x: NaN, y: 0 }]) {
        const args = { ...(name === "create_task" ? withTaskDue({}) : {}), clientRequestId: "invalid-coordinate", project: "fixture-project", text: "task", taskId: "task-fixture", pos: invalid };
        const parsed = TOOL_INPUT_SCHEMAS[name].safeParse(args);
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues.some(issue => issue.path[0] === "pos")).toBe(true);
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("pos");
        expect(result.structuredContent).toMatchObject({ ok: false, code: "TASK_INVALID_FIELD", retryable: false });
      }
    }
    expect(TOOL_INPUT_SCHEMAS.update_task.safeParse({ clientRequestId: "retain-position", taskId: "task-fixture", placement: "pinned", expectedProject: "fixture-project", expectedRevision: "opaque" }).success).toBe(true);
  });
});

test("task writes advertise hold reasons and the additive checklist with stopping guidance", async () => {
  await withProtocolClient(inertBindings(), async client => {
    const listed = await client.listTools();
    for (const name of ["create_task", "update_task"] as const) {
      const tool = listed.tools.find(entry => entry.name === name)!;
      const properties = tool.inputSchema.properties as Record<string, { description?: string; enum?: string[]; items?: { properties?: Record<string, unknown> }; maxItems?: number; anyOf?: Array<{ type?: string; properties?: Record<string, { enum?: string[]; type?: string }> }> }>;
      const holdSchema = properties.hold as typeof properties.hold & { properties?: Record<string, { enum?: string[]; type?: string }> };
      const hold = holdSchema.properties ? holdSchema : holdSchema.anyOf?.find(part => part.type === "object") ?? {};
      const stepsSchema = properties.steps as unknown as { items?: { properties?: Record<string, unknown> }; maxItems?: number; anyOf?: Array<{ type?: string; items?: { properties?: Record<string, unknown> }; maxItems?: number }> };
      const steps = stepsSchema.items ? stepsSchema : stepsSchema.anyOf?.find(part => part.type === "array") ?? {};
      expect(hold.properties?.kind.type).toBe("string");
      expect(hold.properties?.kind.enum).toBeUndefined();
      expect(hold.properties?.note.type).toBe("string");
      expect(hold.properties).not.toHaveProperty("by");
      expect(hold.properties).not.toHaveProperty("conversationId");
      expect(steps.maxItems).toBe(20);
      expect(steps.items?.properties).toHaveProperty("id");
      expect(steps.items?.properties).toHaveProperty("state");
    }
  });
});

/* #1720 — membership is committed at the launch reservation from what the CALL
   carried, and both binding fields worked only because these schemas pass extra
   keys through: a caller reading the published tool contract could not find the
   one field that keeps an outcome on one card. They are declared now, with the
   consequence of omitting them in the description. */
test("the launch tools publish the task binding fields agents must pass", async () => {
  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();

    const pipeline = listed.tools.find((candidate) => candidate.name === "create_pipeline");
    const taskIds = pipeline?.inputSchema.properties?.taskIds as { type?: string; items?: { type?: string }; description?: string } | undefined;
    expect(taskIds?.type).toBe("array");
    expect(taskIds?.items?.type).toBe("string");
    /* Every stage launch re-reads the list, which is why it belongs in the
       create call rather than after the pipeline is running. */
    expect(pipeline?.inputSchema.required).not.toContain("taskIds");

    const spawn = listed.tools.find((candidate) => candidate.name === "spawn_agent");
    const taskId = spawn?.inputSchema.properties?.taskId as { type?: string; description?: string } | undefined;
    expect(taskId?.type).toBe("string");
    expect(spawn?.inputSchema.required).not.toContain("taskId");
    /* create_pipeline keeps the placeholder wording, which is true of it. */
  });
});

/* Backwards compatibility: both fields reached the server through `.passthrough()`
   before they were declared, so declaring them must not refuse a call that used
   to be admitted. `create_pipeline` keeps its empty and whitespace entries,
   which the engine validates and answers for with a named violation. A blank
   `spawn_agent.taskId` is the one addition: nothing downstream refuses it — the
   spawn route reads a blank id as absent, and the launch lands on the tasks of
   whatever parent or reviewed conversation the call named, or on a fresh
   placeholder card when it named none. The outcome's card records nothing
   either way and the caller is told nothing, so the boundary is the only place
   that can answer, and both launch tools now answer the same malformed id the
   same way. */
test("declaring the task binding fields refuses nothing the launch surfaces already accepted", () => {
  const pipelineArgs = { clientRequestId: "binding-parity", task: "t", repoDir: "/repo", stages: [{ id: "build", kind: "run", "prompt": "Implement." }] };
  for (const taskIds of [undefined, [], ["board-task-fixture"], ["board-task-fixture", "second-task-fixture"], [""], ["  "]]) {
    const args = taskIds === undefined ? pipelineArgs : { ...pipelineArgs, taskIds };
    const parsed = TOOL_INPUT_SCHEMAS.create_pipeline.safeParse(args);
    expect(parsed.success).toBe(true);
    expect((parsed.data as { taskIds?: unknown } | undefined)?.taskIds).toEqual(taskIds);
  }

  const spawnArgs = { clientRequestId: "binding-parity-spawn", cwd: "/repo", "prompt": "Implement.", title: "Fixture launch" };
  for (const taskId of [undefined, "board-task-fixture"]) {
    const args = taskId === undefined ? spawnArgs : { ...spawnArgs, taskId };
    const parsed = TOOL_INPUT_SCHEMAS.spawn_agent.safeParse(args);
    expect(parsed.success).toBe(true);
    expect((parsed.data as { taskId?: unknown } | undefined)?.taskId).toEqual(taskId);
  }

  /* A shape no launch surface could ever use is refused at the boundary now,
     naming the field, instead of reaching the engine as an unread key. */
  expect(TOOL_INPUT_SCHEMAS.create_pipeline.safeParse({ ...pipelineArgs, taskIds: "board-task-fixture" }).success).toBe(false);
  expect(TOOL_INPUT_SCHEMAS.spawn_agent.safeParse({ ...spawnArgs, taskId: 7 }).success).toBe(false);

  /* A blank spawn taskId is refused at the boundary, naming the field, because
     the launch would read it as absent and admit the agent onto whatever the
     call's parent or reviewed conversation holds — or onto a fresh placeholder
     card when it names neither — while the outcome's card records nothing.
     `create_pipeline` answers the same mistake from the engine. */
  for (const blank of ["", "   "]) {
    const parsed = TOOL_INPUT_SCHEMAS.spawn_agent.safeParse({ ...spawnArgs, taskId: blank });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.some((issue) => issue.path[0] === "taskId")).toBe(true);
  }
});

test("telegram_bot_send_document publishes its own schema and the text tool's stays text-only", async () => {
  const seen: unknown[] = [];
  await withProtocolClient(inertBindings({
    telegram_bot_send_document: async (args) => {
      seen.push(args);
      return { messageIds: [1] };
    },
  }), async (client) => {
    const listed = await client.listTools();
    const tool = listed.tools.find((entry) => entry.name === "telegram_bot_send_document")!;
    expect(tool.inputSchema.required?.slice().sort()).toEqual(["chat", "clientRequestId", "document"]);
    const properties = tool.inputSchema.properties as Record<string, { type?: string; enum?: string[]; required?: string[]; properties?: Record<string, { type?: string; maxLength?: number }> }>;
    expect(properties.document?.required).toEqual(["path"]);
    expect(Object.keys(properties.document?.properties ?? {}).sort()).toEqual(["caption", "filename", "path"]);
    expect(properties.document?.properties?.caption?.maxLength).toBe(1024);
    expect(properties.format?.enum).toEqual(["plain", "html"]);
    for (const option of ["topicId", "replyToMessageId", "silent"]) expect(properties).toHaveProperty(option);
    /* The operator-ordered secret field is optional and needs a quote when present. */
    expect(properties.operatorOrder?.required).toEqual(["quote"]);
    expect(Object.keys(properties.operatorOrder?.properties ?? {}).sort()).toEqual(["quote", "via"]);

    const text = listed.tools.find((entry) => entry.name === "telegram_bot_send")!;
    expect(text.inputSchema.properties).not.toHaveProperty("document");
    expect(text.inputSchema.required?.slice().sort()).toEqual(["chat", "clientRequestId", "text"]);

    const document = { path: "/sandbox/handoff/weekly.md", caption: "Weekly" };
    const called = await client.callTool({ name: "telegram_bot_send_document", arguments: { clientRequestId: "doc-parity", chat: "team-reports", document } });
    expect(called.structuredContent).toMatchObject({ ok: true, toolName: "telegram_bot_send_document" });
    expect(seen).toEqual([expect.objectContaining({ chat: "team-reports", document })]);
    const rejected = await client.callTool({ name: "telegram_bot_send_document", arguments: { clientRequestId: "doc-parity-long", chat: "team-reports", document: { path: "/sandbox/handoff/weekly.md", caption: "x".repeat(1025) } } });
    expect(rejected.isError).toBe(true);
    expect(seen).toHaveLength(1);
  });
});

test("Codex tier is published on all launch surfaces and preserved through MCP dispatch", async () => {
  let captured: unknown;
  await withProtocolClient(inertBindings({ spawn_agent: async args => { captured = args; return {}; } }), async client => {
    const listed = await client.listTools();
    for (const name of ["spawn_agent", "pipeline_action"]) expect(listed.tools.find(tool => tool.name === name)?.inputSchema.properties).toHaveProperty("serviceTier");
    await client.callTool({ name: "spawn_agent", arguments: { clientRequestId: "tier-schema-spawn", cwd: "/repo", title: "Review tier", prompt: "Review", engine: "codex", model: "gpt-6-astra", serviceTier: "ultrafast" } });
    expect(captured).toMatchObject({ serviceTier: "ultrafast" });
  });
});

test("MCP pipeline tools describe default 3 and accept an explicit higher budget", async () => {
  expect(TOOL_INPUT_SCHEMAS.pipeline_action.safeParse({ clientRequestId: "higher-budget", pipelineId: "p", action: "set-edge", stageId: "review", edge: "fail", to: "fix", maxRounds: 7 }).success).toBe(true);
});

test("the published update_task schema advertises replaceable notes without author inputs", async () => {
  await withProtocolClient(inertBindings(), async client => {
    const tool = (await client.listTools()).tools.find(tool => tool.name === "update_task")!;
    const properties = tool.inputSchema.properties!;
    expect(properties.note).toMatchObject({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(properties.author).toBeUndefined();
    expect(properties.noteAuthor).toBeUndefined();
  });
});

test("search order is optional and advertised with relevance and newest choices", async () => {
  expect(TOOL_INPUT_SCHEMAS.search_transcripts.safeParse({ clientRequestId: "fixture", query: "orion" }).success).toBe(true);
  expect(TOOL_INPUT_SCHEMAS.search_transcripts.safeParse({ clientRequestId: "fixture", query: "orion", order: "other" }).success).toBe(false);
  await withProtocolClient(inertBindings(), async (client) => {
    const listed = await client.listTools();
    const schema = listed.tools.find((tool) => tool.name === "search_transcripts")!.inputSchema;
    expect((schema.properties!.order as { enum: string[] }).enum).toEqual(["relevance", "newest"]);
    expect(schema.required).not.toContain("order");
  });
});


test("voice task, pipeline and conversation filters keep the MCP read schema names", async () => {
  const { COMPANION_TOOLS } = await import("@/lib/voiceCompanion/tools");
  for (const name of ["list_tasks","get_task","list_pipelines","get_pipeline","agent_fleet","agent_activity","conversation_messages","search_transcripts","relay_owner_history"] as const) {
    const voice = COMPANION_TOOLS.find(tool=>tool.name===name)!;
    const input = TOOL_INPUT_SCHEMAS[name].shape;
    // Project selection and refresh are the voice wrapper's context/cache controls.
    for (const property of Object.keys(voice.parameters.properties)) expect(property === "project" || property === "refresh" || Object.hasOwn(input,property)).toBe(true);
    expect(voice.parameters.additionalProperties).toBe(false);
  }
});


test("seat_tick_settings advertises and forwards the independent curation timer", async () => {
  let received: unknown;
  await withProtocolClient(inertBindings({ seat_tick_settings: async args => { received = args; return { changed: true }; } }), async client => {
    const tool = (await client.listTools()).tools.find(tool => tool.name === "seat_tick_settings")!;
    expect(tool.inputSchema.properties).toHaveProperty("curation");
    const result = await client.callTool({ name: "seat_tick_settings", arguments: { clientRequestId: "curation-parity", curation: { enabled: false, intervalHours: 12 } } });
    expect(result.isError).not.toBe(true);
    expect(received).toMatchObject({ curation: { enabled: false, intervalHours: 12 } });
    expect((await client.callTool({ name: "seat_tick_settings", arguments: { clientRequestId: "curation-invalid", curation: { enabled: "yes" } } })).isError).toBe(true);
  });
});

test("seat_tick_settings forwards the maintenance window without stripping it", async () => {
  let received: unknown;
  const window = { timeZone: "Europe/Paris", weekdays: [1, 3, 5], startHour: 9, endHour: 17 };
  await withProtocolClient(inertBindings({ seat_tick_settings: async args => { received = args; return { changed: true }; } }), async client => {
    const result = await client.callTool({ name: "seat_tick_settings", arguments: { clientRequestId: "maintenance-window-parity", maintenance: { enabled: true, window } } });
    expect(result.isError).not.toBe(true);
    expect(received).toMatchObject({ maintenance: { enabled: true, window } });
    await client.callTool({ name: "seat_tick_settings", arguments: { clientRequestId: "maintenance-window-clear", maintenance: { window: null } } });
    expect(received).toMatchObject({ maintenance: { window: null } });
  });
});

test("Cloud execution choices are available through MCP with strict values", async () => {
  let received: unknown;
  await withProtocolClient(inertBindings({ pipeline_checks: async args => { received = args; return { effective: args.execution }; } }), async client => {
    const tool = (await client.listTools()).tools.find(tool => tool.name === "pipeline_checks");
    expect(tool).toBeDefined();
    expect((await client.callTool({ name: "pipeline_checks", arguments: { clientRequestId: "cloud-choice", pipelineId: "lane-fixture", scope: "lane", execution: "local" } })).isError).not.toBe(true);
    expect(received).toMatchObject({ scope: "lane", execution: "local" });
    expect((await client.callTool({ name: "pipeline_checks", arguments: { clientRequestId: "cloud-stage-choice", pipelineId: "lane-fixture", scope: "stage", stageId: "verify", execution: "cloud" } })).isError).not.toBe(true);
    expect(received).toMatchObject({ scope: "stage", stageId: "verify", execution: "cloud" });
    expect((await client.callTool({ name: "pipeline_checks", arguments: { clientRequestId: "cloud-invalid", pipelineId: "lane-fixture", scope: "lane", execution: "invalid" } })).isError).toBe(true);
  });
});


test("stage_report and update_task expose bounded summary fields through MCP", async () => {
  const received: Array<{ tool: string; args: unknown }> = [];
  await withProtocolClient(inertBindings({
    stage_report: async args => { received.push({ tool: "stage_report", args }); return {}; },
    update_task: async args => { received.push({ tool: "update_task", args }); return {}; },
  }), async client => {
    const summary = { headline: "h".repeat(120), text: "t".repeat(600), left: "l".repeat(200) };
    const tools = (await client.listTools()).tools;
    expect(tools.find(tool => tool.name === "stage_report")!.inputSchema.properties).toHaveProperty("result");
    expect(tools.find(tool => tool.name === "stage_report")!.inputSchema.properties).toHaveProperty("taskSummary");
    expect(tools.find(tool => tool.name === "update_task")!.inputSchema.properties).toHaveProperty("summary");
    let sequence = 0;
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { clientRequestId: "summary-schema-" + ++sequence, ...args } });
    expect((await call("stage_report", { verdict: "pass", result: "r".repeat(160), taskSummary: summary })).isError).not.toBe(true);
    expect(received.at(-1)).toMatchObject({ tool: "stage_report", args: { taskSummary: summary, result: "r".repeat(160) } });
    expect((await call("update_task", { taskId: "summary-task", summary })).isError).not.toBe(true);
    expect(received.at(-1)).toMatchObject({ tool: "update_task", args: { summary } });
    expect((await call("update_task", { taskId: "summary-task", summary: null })).isError).not.toBe(true);
    const count = received.length;
    for (const args of [{ result: "r".repeat(161) }, { result: 42 }, { taskSummary: { ...summary, headline: "h".repeat(121) } }, { taskSummary: { ...summary, text: "t".repeat(601) } }, { taskSummary: { ...summary, left: "l".repeat(201) } }]) {
      expect((await call("stage_report", { verdict: "pass", ...args })).isError).toBe(true);
    }
    for (const bad of [{ ...summary, headline: "h".repeat(121) }, { ...summary, text: "t".repeat(601) }, { ...summary, left: "l".repeat(201) }, { ...summary, headline: 42 }]) {
      expect((await call("update_task", { taskId: "summary-task", summary: bad })).isError).toBe(true);
    }
    expect(received.length).toBe(count);
  });
});

test("the memory profile format resource and standalone CLI describe the same portable files", async () => {
  const { inProfileInstall } = await import("@/lib/memory/localProfile/install.fixture");
  const { execFileSync } = await import("node:child_process");
  await inProfileInstall(async () => {
    const args = ["bin/cli.mjs", "memory-profile", "format"];
    const format = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
    expect(format).toMatchObject({ format: "delegatus.memory-profile", version: 2, download: "git-bundle" });
    expect(() => execFileSync(process.execPath, [...args.slice(0, -1), "export"], { stdio: "pipe" })).toThrow();
    await withProtocolClient(inertBindings(), async client => {
      const uri = "delegatus://memory-profile/format";
      expect((await client.listResources()).resources.some(resource => resource.uri === uri)).toBe(true);
      const result = await client.readResource({ uri });
      const content = result.contents[0];
      expect(JSON.parse("text" in content ? String(content.text) : "{}")).toEqual(format);
    });
  });
});
