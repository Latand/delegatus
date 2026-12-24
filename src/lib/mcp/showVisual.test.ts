import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { NextRequest } from "next/server";

/*
 * `show_visual` over the two transports agents use: the SDK client on the
 * Viewer's HTTP endpoint, and the same client on the stdio adapter, which asks
 * that endpoint who the session is. State is a private directory.
 */

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "show-visual-"));
const restore = { ...process.env };
for (const key of Object.keys(process.env)) if (key.startsWith("LLV_") || key.startsWith("DELEGATUS_")) delete process.env[key];
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR"]) {
  process.env[key] = path.join(sandbox, key);
  fs.mkdirSync(process.env[key]!, { recursive: true });
}
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";

const { handleMcpHttpRequest, setMcpHttpDependenciesForTests } = await import("./http");
const { viewerMcpBindings } = await import("./bindings");
const { createMcpToolService, MCP_TOOL_NAMES, MemoryMcpReceiptStore, viewerMcpInstructions } = await import("./server");
const { AgentRegistry } = await import("@/lib/agent/registry");
const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
const { ownExternalFixtureChild, reapFixtureChildren } = await import("./ownedFixtureChildren");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");

const WINDOW = "W".repeat(43);
const RELAY = "R".repeat(43);
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  const service = createMcpToolService(viewerMcpBindings(), new MemoryMcpReceiptStore());
  setMcpHttpDependenciesForTests({
    service: async () => service,
    conversationForCapability: (capability) => capability === WINDOW ? "conversation_window" : capability === RELAY ? "conversation_relay" : null,
    relayLaunched: (conversationId) => conversationId === "conversation_relay",
  });
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handleMcpHttpRequest(request as NextRequest) });
});

afterAll(async () => {
  await reapFixtureChildren();
  await server.stop(true);
  setMcpHttpDependenciesForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in restore)) delete process.env[key];
  Object.assign(process.env, restore);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

class OwnedStdio extends StdioClientTransport {
  override async start(): Promise<void> {
    await super.start();
    ownExternalFixtureChild((this as unknown as { _process: ChildProcess })._process, () => this.close());
  }
}

const transports: Record<string, (capability: string) => Transport> = {
  HTTP: (capability) => new StreamableHTTPClientTransport(new URL("/api/mcp", server.url), { requestInit: { headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability } } }),
  stdio: (capability) => new OwnedStdio({
    command: process.execPath, args: [path.join(import.meta.dir, "entry.ts")], cwd: path.resolve(import.meta.dir, "../../.."), stderr: "ignore",
    env: { ...process.env as Record<string, string>, NODE_ENV: "test", LLV_VIEWER_CONTROL_URL: server.url.origin, LLV_SPAWN_CAPABILITY: capability },
  }),
};

async function connected<T>(transport: string, capability: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "show-visual-test", version: "1" });
  await client.connect(transports[transport]!(capability));
  try { return await run(client); } finally { await client.close(); }
}

const chart = { type: "bar", x: ["Mon", "Tue"], series: [{ name: "Orders", data: [3, 5] }] };
const words = (answer: Awaited<ReturnType<Client["callTool"]>>) => (answer.content as { type: string; text: string }[]).map((part) => part.text);

describe.each(Object.keys(transports))("show_visual over %s", (transport) => {
  test("answers in one line: shown, or the field that is wrong", async () => {
    await connected(transport, WINDOW, async (client) => {
      const call = (args: Record<string, unknown>) => client.callTool({ name: "show_visual", arguments: args });
      const shown = await call({ kind: "chart", title: "Orders", data: chart });
      expect(words(shown)).toEqual(["Shown."]);
      expect(shown.isError ?? false).toBe(false);
      expect(words(shown)).toEqual(["Shown."]);
      const drawn = await call({ kind: "mermaid", data: "flowchart TD\n  A --> B" });
      expect(drawn.isError ?? false).toBe(false);
      expect(words(drawn)).toHaveLength(1);

      const wrong = await call({ kind: "chart", data: { ...chart, series: [{ name: "Orders", data: [3, "5"] }] } });
      expect(wrong.isError).toBe(true);
      expect(words(wrong)).toEqual([expect.stringContaining("data.series[0].data[1]")]);
      expect(words(wrong)[0]).not.toContain("\n");
      for (const args of [{}, { kind: "pie", data: chart }, { kind: "table", data: { columns: ["a"], rows: [["x".repeat(121)]] } }, { kind: "timeline", data: { events: Array.from({ length: 40 }, () => ({ at: "1", label: "x".repeat(120) })) } }]) {
        expect((await call(args)).isError).toBe(true);
      }
    });
  }, 30_000);

  test("is listed and explained where figures are drawn, and unknown to a conversation the relay launched", async () => {
    const surface = (capability: string) => connected(transport, capability, async (client) => ({
      tools: (await client.listTools()).tools.map((tool) => tool.name), instructions: client.getInstructions(),
    }));
    const [own, relay] = await Promise.all([surface(WINDOW), surface(RELAY)]);
    expect(own.tools).toEqual([...MCP_TOOL_NAMES]);
    expect(own.instructions).toBe(viewerMcpInstructions());
    expect(relay.tools).toEqual(MCP_TOOL_NAMES.filter((name) => name !== "show_visual"));
    expect(relay.instructions).toBe(viewerMcpInstructions(undefined, false));
    expect(relay.instructions).not.toBe(own.instructions);
  }, 30_000);
});

test("a relay conversation that calls it anyway is told there is no such tool", async () => {
  const answer = await connected("HTTP", RELAY, (client) => client.callTool({ name: "show_visual", arguments: { kind: "chart", data: chart } }).catch((error: unknown) => ({ isError: true, error })));
  expect(answer.isError).toBe(true);
});

test("it writes nothing: no receipt and no file", async () => {
  const receipts = new MemoryMcpReceiptStore();
  const service = createMcpToolService(viewerMcpBindings(), receipts);
  const before = fs.readdirSync(process.env.LLV_STATE_DIR!, { recursive: true }).length;
  expect(await service.callTool("show_visual", { kind: "chart", data: chart })).toMatchObject({ ok: true, shown: "Shown." });
  expect(await service.callTool("show_visual", { kind: "chart", data: {} })).toMatchObject({ ok: false, code: "visual_invalid" });
  expect(fs.readdirSync(process.env.LLV_STATE_DIR!, { recursive: true })).toHaveLength(before);
});

test("the registry knows a relay launch by its attempt, whatever the conversation did since", () => {
  const registry = new AgentRegistry(path.join(sandbox, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  try {
    const launch = (clientAttemptId: string) => {
      const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: sandbox, transport: "structured", accountId: "fixture", clientAttemptId });
      if (begun.kind !== "created") throw new Error(begun.kind);
      return begun.receipt.conversationId!;
    };
    expect(registry.relayLaunchedConversation(launch("relay-owner-request-one"))).toBe(true);
    expect(registry.relayLaunchedConversation(launch("attempt-two"))).toBe(false);
    expect(registry.relayLaunchedConversation("conversation_absent")).toBe(false);
  } finally { registry.close(); }
});
