import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import crypto from "node:crypto";
import net from "node:net";
import type { ChildProcess } from "node:child_process";

const downstream = (tool: string, key: string) => `mcp_${tool === "send_message" ? "send" : "spawn"}_${crypto.createHash("sha256").update(key).digest("hex")}`;
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { projectForCwd } from "@/lib/scanner/describe";
import { projectSuccessionFor, recordProjectSuccessions } from "@/lib/projects/succession";
import { SPAWN_ADMISSION_MS, controlRequestId } from "./controlRequest";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, reconcileOrchestratorSeatSuccession } from "@/lib/orchestrator/seats";
import { procBackend } from "@/lib/proc";
import { Database } from "bun:sqlite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AgentRegistry, normalizeRegistry } from "@/lib/agent/registry";
import { defaultRegistrySqliteFilename } from "@/lib/agent/registryBackendIdentity";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { createFeedSession } from "@/components/feed/parse";
import { TimelineItem } from "@/components/feed/timeline/Timeline";
import { MessageProvenanceProvider, provenanceLookupFor } from "@/components/feed/messageProvenance";
import { heldDeliveryOccurrences } from "@/lib/runtime/deliveredMessageOccurrences";
import { ownExternalFixtureChild, ownFixtureChild, reapFixtureChildren } from "./ownedFixtureChildren";

class OwnedStdioClientTransport extends StdioClientTransport {
  override async start(): Promise<void> {
    await super.start();
    const child = (this as unknown as { _process?: ChildProcess })._process;
    if (!child) throw new Error("stdio fixture transport did not retain its child");
    ownExternalFixtureChild(child, () => this.close());
  }
}

/* Every process these tests start — the packaged MCP server, the controlled
   Viewer host — runs against a sandbox of its own: state, home, config, temp
   and provider homes all point inside it, and nothing this session's own
   environment carries (a spawn capability, a control URL, a deploy target)
   reaches a child. */
const sandboxes: string[] = [];
afterEach(async () => {
  await reapFixtureChildren();
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});
afterAll(reapFixtureChildren);

function sandboxDir(prefix: string): string {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(sandbox);
  return sandbox;
}

function isolatedEnvironment(sandbox: string, extra: Record<string, string> = {}): Record<string, string> {
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string"
      && !entry[0].startsWith("LLV_")
      && !entry[0].startsWith("DELEGATUS_")
      && !entry[0].startsWith("NEXT_PUBLIC_")));
  const directories = {
    HOME: path.join(sandbox, "home"),
    XDG_CONFIG_HOME: path.join(sandbox, "config"),
    TMPDIR: sandbox,
    LLV_STATE_DIR: path.join(sandbox, "state"),
    LLV_CLAUDE_HOME: path.join(sandbox, "claude-home"),
    LLV_CODEX_HOME: path.join(sandbox, "codex-home"),
  };
  for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
  return { ...environment, ...directories, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", ...extra };
}

/**
 * A calling conversation the packaged MCP server can present: a launch
 * receipt in the sandbox registry and the spawn capability minted for it.
 * Since #1490 a recoverable mutation from a caller the server cannot identify
 * is refused before anything is claimed, so every test that dispatches one
 * speaks as this conversation.
 */
function identifiedEnvironment(sandbox: string, extra: Record<string, string> = {}): Record<string, string> {
  const environment = isolatedEnvironment(sandbox, extra);
  const registry = new AgentRegistry(path.join(environment.LLV_STATE_DIR!, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const caller = registry.beginSpawn("codex", sandbox, { cwd: sandbox, title: "Packaged MCP caller" });
  return { ...environment, LLV_SPAWN_CAPABILITY: registry.rotateSpawnCapabilityForReceipt(caller.launchId) };
}

function spawnResult(label: string): Response {
  return Response.json({
    conversationId: `conversation_${label}`,
    path: `/fixture/${label}.jsonl`,
    launchId: `launch_${label}`,
    state: "starting",
    initialMessage: "pending",
  });
}

interface McpSession {
  client: Client;
  transport: StdioClientTransport;
  stderr(): string;
  close(): Promise<void>;
  nativeHook?(tool: string, args: Record<string, unknown>): Promise<string>;
}

async function startMcp(environment: Record<string, string>, name: string): Promise<McpSession> {
  const transport = new OwnedStdioClientTransport({
    command: process.execPath,
    args: [path.join(process.cwd(), "bin", "mcp-server.mjs")],
    cwd: process.cwd(),
    env: environment,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    stderr: () => stderr,
    close: async () => {
      await Promise.race([client.close().catch(() => {}), Bun.sleep(1_000)]);
      await Promise.race([transport.close().catch(() => {}), Bun.sleep(1_000)]);
    },
  };
}

async function viewerBridge(environment: Record<string, string>, diagnostics = { text: "" }): Promise<Record<string, string>> {
  const viewer = ownFixtureChild(Bun.spawn([process.execPath, "-e", `
    const { NextRequest } = await import("next/server");
    const { handleMcpHttpRequest } = await import("./src/lib/mcp/http");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch: request => handleMcpHttpRequest(new NextRequest(request)) });
    console.log(server.url.origin);
    for await (const chunk of Bun.stdin.stream()) break;
    server.stop(true); process.exit(0);
  `], { cwd: process.cwd(), env: environment, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  const stderr = (async () => {
    const decoder = new TextDecoder();
    const reader = viewer.stderr.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        diagnostics.text += decoder.decode(value, { stream: true });
      }
      diagnostics.text += decoder.decode();
    } finally { reader.releaseLock(); }
  })();
  void stderr.catch(() => {});
  const reader = viewer.stdout.getReader();
  const answer = await Promise.race([reader.read(), Bun.sleep(5_000).then(() => { throw new Error("fixture Viewer did not start"); })]);
  reader.releaseLock();
  if (answer.done) { await stderr; throw new Error(diagnostics.text); }
  return { ...environment, LLV_VIEWER_CONTROL_URL: new TextDecoder().decode(answer.value).trim(),
    // This fixture explicitly selects its own port-0 endpoint.
    LLV_VIEWER_DEPLOY_TARGET: "", LLV_VIEWER_PORT: "" };
}

async function callSpawn(client: Client, clientRequestId: string, extra: Record<string, unknown> = {}) {
  return client.callTool({
    name: "spawn_agent",
    arguments: {
      clientRequestId,
      cwd: process.cwd(),
      "prompt": "Run the restart fixture.",
      title: "Restart fixture",
      ...extra,
    },
  });
}

test("the real stdio server releases retained handles when its client disappears", async () => {
  const sandbox = sandboxDir("llv-mcp-eof-");
  const ready = path.join(sandbox, "ready");
  const child = ownFixtureChild(Bun.spawn([process.execPath, "-e", `
    import fs from "node:fs";
    import { startViewerMcpServer } from "./src/lib/mcp/server";
    await startViewerMcpServer();
    // Model a retained domain timer/socket independently of incidental imports.
    setInterval(() => {}, 1000);
    fs.writeFileSync(${JSON.stringify(ready)}, "ready");
  `], { cwd: process.cwd(), env: isolatedEnvironment(sandbox), stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(ready) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(10);
  expect(fs.existsSync(ready)).toBe(true);
  expect(child.exitCode).toBeNull();
  child.stdin.end();
  const exited = await Promise.race([child.exited, Bun.sleep(2500).then(() => "still alive")]);
  expect(exited).toBe(0);
}, 15_000);

for (const engine of ["codex-mcp-client", "claude-code"]) test(`${engine} receives JSON once through the stable launcher and keeps liveness diagnostics`, async () => {
  const sandbox = sandboxDir("llv-mcp-model-result-");
  const environment = identifiedEnvironment(sandbox);
  const verdicts = [
    { ok: true, toolName: "list_tasks", clientRequestId: null, replayed: false, items: [] },
    { ok: false, toolName: "list_tasks", clientRequestId: null, replayed: false, code: "tool_failed", error: "Viewer MCP request returned a malformed response", retryable: true },
    { ok: false, toolName: "list_tasks", clientRequestId: null, replayed: false, code: "fixture_refused", error: "The fixture refuses this read", retryable: false },
  ];
  let calls = 0;
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { id: string };
    const result = verdicts[calls++];
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, ...(result.ok ? {} : { isError: true }),
    } });
  } });
  let session: McpSession | undefined;
  try {
    session = await startMcp({ ...environment, LLV_VIEWER_CONTROL_URL: http.url.origin }, engine);
    const digest = crypto.createHash("sha256").update(environment.LLV_SPAWN_CAPABILITY!).digest("hex");
    const heartbeat = path.join(environment.LLV_STATE_DIR!, "mcp-runtime", "sessions", `${digest}.json`);
    for (let index = 0; index < verdicts.length; index++) {
      const result = await session.client.callTool({ name: "list_tasks", arguments: {} });
      expect(result.structuredContent).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify(verdicts[index]) }]);
      expect(result.isError === true).toBe(index > 0);
      expect(JSON.parse(fs.readFileSync(heartbeat, "utf8")).failedCalls).toBe(index === 1 ? 1 : 0);
    }
    expect(calls).toBe(3);
  } finally { await session?.close(); http.stop(true); }
}, 15_000);

test("a managed stdio server never opens local receipts even while that database is locked", async () => {
  const sandbox = sandboxDir("llv-mcp-local-retry-");
  const environment = identifiedEnvironment(sandbox);
  const filename = path.join(environment.LLV_STATE_DIR!, "mcp-receipts.sqlite");
  const { SqliteMcpReceiptStore } = await import("./server");
  new SqliteMcpReceiptStore(filename).close();
  const holder = new Database(filename, { strict: true });
  holder.exec("BEGIN IMMEDIATE");
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { id: string; params: { name: string } };
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [], structuredContent: {
      ok: true, toolName: body.params.name, clientRequestId: null, replayed: false, tasks: [],
    } } });
  } });
  let session: McpSession | undefined;
  try {
    session = await startMcp({ ...environment, LLV_VIEWER_CONTROL_URL: http.url.origin }, "no-local-receipts");
    for (const result of await Promise.all([1, 2].map(() => session!.client.callTool({ name: "list_tasks", arguments: { ids: ["absent"] } })))) {
      expect(result.structuredContent).toMatchObject({ ok: true, tasks: [] });
    }
  } finally { holder.exec("ROLLBACK"); holder.close(); await session?.close(); http.stop(true); }
}, 15_000);

test("a launched stdio server releases repeated large read answers without loading its domain stores", async () => {
  const sandbox = sandboxDir("llv-mcp-large-reads-");
  let calls = 0;
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname === "/api/runtime/deployments") return Response.json({ deployments: [] });
    const body = await request.json() as { id: string; params: { name: string } };
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [], structuredContent: {
      ok: true, toolName: body.params.name, clientRequestId: null, replayed: false,
      sequence: ++calls, payload: `${calls}:` + "synthetic answer ".repeat(128_000),
    } } });
  } });
  const environment = isolatedEnvironment(sandbox, {
    LLV_SPAWN_CAPABILITY: "a".repeat(43), LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${http.port}`,
  });
  const commandFile = path.join(sandbox, "sample");
  const transport = new OwnedStdioClientTransport({ command: process.execPath, cwd: process.cwd(), env: environment, stderr: "pipe", args: ["-e", `
    import fs from "node:fs";
    import { heapStats } from "bun:jsc";
    import { startViewerMcpServer } from "./src/lib/mcp/server";
    await startViewerMcpServer();
    setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(commandFile)})) return;
      const label = fs.readFileSync(${JSON.stringify(commandFile)}, "utf8");
      fs.unlinkSync(${JSON.stringify(commandFile)});
      Bun.gc(true);
      const stats = heapStats();
      fs.writeFileSync(${JSON.stringify(sandbox)} + "/" + label + ".json", JSON.stringify({ heap: stats.heapSize + stats.extraMemorySize }));
    }, 25);
  `] });
  const client = new Client({ name: "large-read-memory", version: "1" });
  const sample = async (label: string): Promise<number> => {
    const file = path.join(sandbox, `${label}.json`);
    fs.writeFileSync(commandFile, label);
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(file) && Date.now() < deadline) await Bun.sleep(25);
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { heap: number }).heap;
  };
  try {
    await client.connect(transport);
    const before = await sample("before");
    let answeredBytes = 0;
    const reads = [
      { name: "resources", arguments: {} },
      { name: "operator_snapshot", arguments: {} },
      { name: "board_snapshot", arguments: {} },
      { name: "agent_fleet", arguments: {} },
      { name: "list_pipelines", arguments: { full: true } },
      { name: "get_pipeline", arguments: { pipelineId: "fixture", full: true } },
      { name: "conversation_messages", arguments: { transcriptPath: "/fixture/messages.jsonl" } },
      { name: "read_prototype_review", arguments: {} },
      { name: "agent_activity", arguments: { full: true } },
      { name: "search_transcripts", arguments: { query: "fixture" } },
      { name: "lifecycle_events", arguments: { mode: "query", limit: 1 } },
      { name: "lifecycle_events", arguments: { mode: "digest", subscriberId: "fixture-subscriber" } },
    ];
    for (let index = 0; index < reads.length * 2; index++) {
      const read = reads[index % reads.length]!;
      const result = await client.callTool({ name: read.name, arguments: { ...read.arguments, clientRequestId: `memory-${index}` } });
      expect(result.structuredContent).toMatchObject({ ok: true, sequence: index + 1 });
      const payload = (result.structuredContent as Record<string, unknown> | undefined)?.payload;
      if (typeof payload === "string") answeredBytes += Buffer.byteLength(payload);
    }
    const after = await sample("after");
    console.log(JSON.stringify({ largeReadMemory: { calls, answeredBytes, retainedHeapBytes: after - before } }));
    expect(calls).toBe(24);
    expect(answeredBytes).toBeGreaterThan(46 * 1024 * 1024);
    expect(after - before).toBeLessThan(8 * 1024 * 1024);
    expect(fs.existsSync(path.join(environment.LLV_STATE_DIR!, "mcp-receipts.sqlite"))).toBe(false);
  } finally { await client.close(); await transport.close(); http.stop(true); }
}, 30_000);

test("store reads stay independent of a slow host, held pipeline lease and same-client HTTP call", async () => {
  const sandbox = sandboxDir("llv-mcp-read-latency-");
  const socketPath = path.join(sandbox, "host.sock");
  const methods: string[] = [];
  const sockets = new Set<net.Socket>();
  const host = net.createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.once("data", async chunk => {
      const request = JSON.parse(String(chunk));
      methods.push(request.method);
      await Bun.sleep(3_000);
      if (!socket.destroyed) socket.end(JSON.stringify({ id: request.id, ok: true, result: { sessions: [] } }) + "\n");
    });
  });
  await new Promise<void>(resolve => host.listen(socketPath, resolve));
  let httpStarted!: () => void;
  const started = new Promise<void>(resolve => { httpStarted = resolve; });
  const { UnixRuntimeHostClient } = await import("@/lib/runtime/client");
  const httpPaths: string[] = [];
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const pathname = new URL(request.url).pathname;
    httpPaths.push(pathname);
    // Closing now schedules teardown (#670); a controller wake is independent
    // of the slow search read and must not trigger another fixture snapshot.
    if (pathname === "/api/pipelines/tick") return Response.json({ ok: true });
    if (pathname !== "/api/search/transcripts") return new Response("unexpected fixture route", { status: 404 });
    httpStarted();
    await new UnixRuntimeHostClient(socketPath).snapshot();
    return Response.json({ items: [], total: 0, nextCursor: null });
  } });
  const environment = identifiedEnvironment(sandbox, {
    LLV_RUNTIME_HOST_SOCKET: socketPath,
    LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${http.port}`,
  });
  const seed = ownFixtureChild(Bun.spawn([process.execPath, "-e", `
    const { withPipelineMutation, buildPipeline } = await import('./src/lib/pipelines/store');
    const { mutateTasks } = await import('./src/lib/tasks/store');
    await withPipelineMutation((rows, persist) => {
      rows.push(buildPipeline({ id: 'latency-pipeline', task: 'Latency fixture', project: 'fixture', repoDir: process.cwd(), stages: [{ id: 'build', kind: 'run', role: { roleId: 'builder' }, prompt: 'Fixture', next: null, effectiveRole: { roleId: 'builder', engine: 'codex', model: null, effort: null, access: 'read-write', promptScaffold: 'Fixture' } }], srcPath: null, srcConversationId: null, now: new Date().toISOString(), state: 'draft' }));
      persist();
    });
    mutateTasks(rows => ({ tasks: [...rows, { id: 'latency-task', text: 'Latency fixture', project: 'fixture', status: 'inbox', placement: 'unplaced', assignments: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }], result: null }));
    await withPipelineMutation(async () => {
      console.log('held');
      for await (const chunk of Bun.stdin.stream()) break;
    });
  `], { cwd: process.cwd(), env: environment, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  let session: McpSession | undefined;
  let viewer: typeof seed | undefined;
  try {
    const reader = seed.stdout.getReader();
    const ready = await reader.read();
    if (ready.done) throw new Error(await new Response(seed.stderr).text());
    expect(new TextDecoder().decode(ready.value)).toContain("held");
    reader.releaseLock();
    // Delegated reads cross the real HTTP service in its own process, sharing
    // the fixture state and held lease. Its search binding still reaches the
    // slow dependency above; get_pipeline must complete independently of it.
    viewer = ownFixtureChild(Bun.spawn([process.execPath, "-e", `
      const { NextRequest } = await import('next/server');
      const { handleMcpHttpRequest } = await import('./src/lib/mcp/http');
      const upstream = process.env.LLV_VIEWER_CONTROL_URL;
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => {
        if (new URL(request.url).pathname === '/api/mcp') return handleMcpHttpRequest(new NextRequest(request));
        return fetch(new URL(new URL(request.url).pathname, upstream), { method: request.method, headers: request.headers, body: request.body });
      } });
      console.log('http://127.0.0.1:' + server.port);
      for await (const chunk of Bun.stdin.stream()) break;
      server.stop(true);
      process.exit(0);
    `], { cwd: process.cwd(), env: environment, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
    const viewerReader = viewer.stdout.getReader();
    const viewerReady = await viewerReader.read();
    if (viewerReady.done) throw new Error(await new Response(viewer.stderr).text());
    const viewerOrigin = new TextDecoder().decode(viewerReady.value).trim();
    viewerReader.releaseLock();
    session = await startMcp({ ...environment, LLV_VIEWER_CONTROL_URL: viewerOrigin }, "read-latency");
    const slow = session.client.callTool({ name: "search_transcripts", arguments: { clientRequestId: "slow-http", query: "fixture" } });
    await started;
    let completedCloses = 0;
    const closes = ["close-first", "close-second"].map(clientRequestId => session!.client.callTool({ name: "pipeline_action", arguments: { clientRequestId, pipelineId: "latency-pipeline", action: "close" } })
      .then(result => { completedCloses++; return result; }));
    const measurements = await Promise.all([
      ["list_tasks", { ids: ["absent"] }],
      ["get_task", { taskId: "latency-task" }],
      ["get_pipeline", { pipelineId: "latency-pipeline" }],
    ].map(async ([name, args]) => {
      const start = performance.now();
      const result = await session!.client.callTool({ name: name as string, arguments: { ...args as object, clientRequestId: `read-${name}` } });
      const ms = Math.round(performance.now() - start);
      expect(result.structuredContent).toMatchObject({ ok: true });
      return { tool: name, ms };
    }));
    console.log(JSON.stringify({ readLatency: measurements, hostMethods: methods }));
    expect(methods.filter(method => method !== "snapshot")).toEqual([]);
    expect(measurements.every(row => row.ms < 1_000)).toBe(true);
    expect(completedCloses).toBe(0);
    seed.stdin.end();
    for (const result of await Promise.all(closes)) expect(result.structuredContent).toMatchObject({ ok: true });
    await slow;
    viewer.stdin.end();
    await viewer.exited;
    expect(methods).toEqual(["snapshot"]);
    expect(httpPaths.filter(pathname => pathname !== "/api/pipelines/tick")).toEqual(["/api/search/transcripts"]);
    const lines = `${session.stderr()}\n${await new Response(viewer.stderr).text()}`.split("\n").filter(line => line.startsWith("[mcp slow]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/tool=search_transcripts callerMs=\d+ httpMs=\d+/);
    expect(Number(lines[0]!.match(/httpMs=(\d+)/)?.[1])).toBeGreaterThanOrEqual(2_900);
    expect(lines[0]).not.toContain("slow-http");
  } finally {
    seed.stdin.end();
    await seed.exited;
    await session?.close();
    if (viewer) { viewer.stdin.end(); await viewer.exited; }
    http.stop(true);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => host.close(() => resolve()));
  }
}, 20_000);

test("the packaged stdio host publishes and invokes the expanded read surface", async () => {
  const sandbox = sandboxDir("llv-mcp-stdio-");
  const session = await startMcp(await viewerBridge(identifiedEnvironment(sandbox)), "viewer-stdio-integration");
  try {
    const tools = await session.client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("board_snapshot");
    expect(tools.tools.map((tool) => tool.name)).toContain("conversation_migration");
    const retirement = tools.tools.find(tool => tool.name === "deployment_status")!;
    expect(Object.keys(retirement.inputSchema.properties ?? {})).toEqual(expect.arrayContaining([
      "kind", "project", "callerLaunchId", "limit", "cursor",
    ]));
    expect(retirement.inputSchema.required ?? []).not.toContain("callerLaunchId");

    const first = await session.client.callTool({
      name: "list_pipelines",
      arguments: { clientRequestId: "stdio-list-flows", limit: 1 },
    });
    const replay = await session.client.callTool({
      name: "list_pipelines",
      arguments: { clientRequestId: "stdio-list-flows", limit: 1 },
    });
    const tasks = await session.client.callTool({
      name: "list_tasks",
      arguments: { clientRequestId: "stdio-list-tasks", limit: 1 },
    });

    expect(first.structuredContent).toMatchObject({ ok: true, toolName: "list_pipelines", replayed: false });
    expect(replay.structuredContent).toMatchObject({ ok: true, toolName: "list_pipelines", replayed: true });
    expect(tasks.structuredContent).toMatchObject({ ok: true, toolName: "list_tasks", replayed: false });
  } finally {
    await session.close();
  }
});

test("packaged stdio reconnects to the same Viewer project start receipt", async () => {
  const sandbox = sandboxDir("llv-mcp-project-start-");
  const environment = isolatedEnvironment(sandbox);
  const seed = ownFixtureChild(Bun.spawn([process.execPath, "-e", `
    import fs from "node:fs";
    import path from "node:path";
    import { AgentRegistry } from "./src/lib/agent/registry";
    import { projectStartFixtureSeat } from "./src/lib/mcp/projectStart.fixture";
    import { createManualProject } from "./src/lib/projects/curation";
    const state = process.env.LLV_STATE_DIR;
    const registry = new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    const source = path.join(process.env.HOME, "Projects", "source");
    const target = path.join(process.env.HOME, "Projects", "target");
    try {
      for (const directory of [source, target]) fs.mkdirSync(directory, { recursive: true });
      if (!createManualProject("Target fixture", target).ok) throw new Error("target fixture registration refused");
      const pid = Number(process.env.FIXTURE_HOST_PID);
      const caller = projectStartFixtureSeat(registry, state, source, 61, pid);
      const recipient = projectStartFixtureSeat(registry, state, target, 62, pid);
      console.log(JSON.stringify({ capability: registry.rotateSpawnCapabilityForReceipt(caller.launchId), project: recipient.project }));
    } finally { registry.close(); }
  `], { cwd: process.cwd(), env: { ...environment, FIXTURE_HOST_PID: String(process.pid) }, stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
  const [exit, output, error] = await Promise.all([seed.exited, new Response(seed.stdout).text(), new Response(seed.stderr).text()]);
  expect(exit, error).toBe(0);
  const { capability, project } = JSON.parse(output) as { capability: string; project: string };
  const forwarded = await viewerBridge({ ...environment, LLV_SPAWN_CAPABILITY: capability });
  const args = {
    clientRequestId: "stdio-project-start-original", operatorRequest: "Start the project and its first task.",
    target: { kind: "existing_project", project }, task: { text: "Prepare the first plan", dueAt: "2030-01-15T12:00:00Z" },
  };
  const first = await startMcp(forwarded, "project-start-first");
  let accepted: object;
  try {
    const { structuredContent } = await first.client.callTool({ name: "start_project", arguments: args });
    if (!structuredContent || typeof structuredContent !== "object" || Array.isArray(structuredContent))
      throw new Error("project start fixture expected a structured receipt");
    accepted = structuredContent;
    expect(accepted).toMatchObject({ ok: true, accepted: true, state: "accepted", operationId: expect.any(String) });
  } finally { await first.close(); }
  const second = await startMcp(forwarded, "project-start-reconnected");
  try {
    const replay = await second.client.callTool({ name: "start_project", arguments: { ...args, recoveryOnly: true } });
    expect(replay.structuredContent).toEqual({ ...accepted, replayed: true });
    const changed = await second.client.callTool({ name: "start_project", arguments: { ...args, task: { ...args.task, text: "Different task" } } });
    expect(changed.structuredContent).toMatchObject({ ok: false, code: "idempotency_conflict" });
    const db = new Database(path.join(environment.LLV_STATE_DIR!, "mcp-receipts.sqlite"), { readonly: true });
    try {
      const rows = db.query<{ binding_json: string }, []>("SELECT binding_json FROM mcp_receipts WHERE receipt_key GLOB 'start_project@*'").all();
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.binding_json)).toMatchObject({ clientRequestId: args.clientRequestId, projectStart: { input: args } });
    } finally { db.close(); }
  } finally { await second.close(); }
}, 20_000);
const VIEWER_RESTART_TEST_TIMEOUT_MS = 40_000;

test("a packaged MCP spawn is dispatched once: a Viewer restart mid-request answers unknown and nothing is re-POSTed", async () => {
  /* Every wait below ends inside this test's own timeout, with room left for
     the bounded cleanup in `finally`. A fixed wait that outlived the timeout
     rejected after the test had ended, and a slow cold start then reported it
     as an error between tests, after this test's own timeout failure. */
  const waitDeadline = Date.now() + VIEWER_RESTART_TEST_TIMEOUT_MS - 5_000;
  const withinTest = <T,>(work: Promise<T>, capMs: number, failure: () => string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(failure())), Math.max(0, Math.min(capMs, waitDeadline - Date.now())));
    });
    return Promise.race([work, expired]).finally(() => clearTimeout(timer));
  };
  /* #1490: this used to be the reconnect-and-repeat test. A spawn whose
     response is lost after the Viewer may hold the request is now reported as
     `unknown` with the original key as the only permitted next step, and the
     restarted Viewer never sees the request a second time. */
  const sandbox = sandboxDir("llv-mcp-viewer-restart-");
  const blockedRequest = { release: null as ((response: Response) => void) | null };
  let markBlockedRequestReached: (() => void) | null = null;
  const blockedRequestReached = new Promise<void>((resolve) => { markBlockedRequestReached = resolve; });
  let requests = 0;
  const firstViewer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      requests += 1;
      if (requests === 1) return spawnResult("before_restart");
      markBlockedRequestReached?.();
      return new Promise<Response>((resolve) => { blockedRequest.release = resolve; });
    },
  });
  const viewerPort = firstViewer.port;
  const environment = identifiedEnvironment(sandbox, {
    LLV_VIEWER_DEPLOY_TARGET: path.join(sandbox, "viewer-release.json"),
    LLV_VIEWER_CONTROL_URL: firstViewer.url.origin,
  });
  const session = await startMcp(await viewerBridge(environment), "viewer-restart-integration");
  let restartedViewer: ReturnType<typeof Bun.serve> | null = null;
  const restartedKeys: string[] = [];
  let transientProxyFailures = 0;
  let breakResponseBody = false;
  try {
    expect((await callSpawn(session.client, "restart-before")).structuredContent)
      .toMatchObject({ ok: true, conversationId: "conversation_before_restart" });

    const inFlight = callSpawn(session.client, "restart-during");
    await withinTest(blockedRequestReached, 15_000, () => `the held spawn request never reached the first Viewer\n${session.stderr()}`);
    void firstViewer.stop(false);
    restartedViewer = Bun.serve({
      hostname: "127.0.0.1",
      port: viewerPort,
      fetch: async (request) => {
        const body = await request.json() as { clientAttemptId?: string };
        restartedKeys.push(body.clientAttemptId ?? "");
        if (transientProxyFailures > 0) {
          transientProxyFailures -= 1;
          return new Response(null, { status: 503 });
        }
        if (breakResponseBody) {
          breakResponseBody = false;
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"conversationId":'));
              setTimeout(() => controller.error(new Error("retired Viewer response")), 10);
            },
          }), { headers: { "content-type": "application/json" } });
        }
        return spawnResult("after_restart");
      },
    });
    expect(restartedViewer.port).toBe(viewerPort);

    const lost = await withinTest(inFlight, 15_000, () => `MCP call did not settle after the Viewer restart\n${session.stderr()}`);
    expect(lost.isError).toBe(true);
    expect(lost.structuredContent).toMatchObject({
      ok: false,
      code: "outcome_unknown",
      retryable: false,
      details: { outcome: "unknown", nextAction: "original-key-lookup" },
    });
    /* The restarted Viewer never received the lost request again. */
    expect(restartedKeys).not.toContain(downstream("spawn_agent", "restart-during"));

    /* A repeat under the key, explicit or ordinary, is a READ of the durable
       record — which holds no launch receipt for it, so the fate stays
       unknown — and still dispatches nothing. */
    for (const extra of [{ recoveryOnly: true }, {}]) {
      const lookup = await callSpawn(session.client, "restart-during", extra);
      expect(lookup.structuredContent).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false, replayed: true, details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    }
    expect(restartedKeys).not.toContain(downstream("spawn_agent", "restart-during"));

    /* A bodiless proxy status proves nothing about the upstream: unknown, one POST. */
    transientProxyFailures = 1;
    expect((await callSpawn(session.client, "restart-proxy-gap")).structuredContent)
      .toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(restartedKeys.filter((key) => key === downstream("spawn_agent", "restart-proxy-gap"))).toHaveLength(1);

    /* A response body cut after the request was accepted: unknown, one POST. */
    breakResponseBody = true;
    expect((await callSpawn(session.client, "restart-cut-body")).structuredContent)
      .toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(restartedKeys.filter((key) => key === downstream("spawn_agent", "restart-cut-body"))).toHaveLength(1);

    /* An ordinary call still dispatches once and answers normally. */
    expect((await callSpawn(session.client, "restart-after")).structuredContent)
      .toMatchObject({ ok: true, conversationId: "conversation_after_restart" });
    expect(restartedKeys.filter((key) => key === downstream("spawn_agent", "restart-after"))).toHaveLength(1);

    await restartedViewer.stop(true);
    restartedViewer = null;
    /* A refused connection carried no byte: the server provably did nothing. */
    const unavailable = await callSpawn(session.client, "restart-unavailable");
    expect(unavailable.isError).toBe(true);
    expect(unavailable.structuredContent).toMatchObject({
      ok: false,
      code: "tool_failed",
      error: expect.stringContaining("connection was refused"),
      details: { outcome: "not-executed", nextAction: "new-request-permitted" },
    });
    expect((await session.client.listTools()).tools.map((tool) => tool.name)).toContain("spawn_agent");
  } finally {
    blockedRequest.release?.(Response.json({ error: "retired Viewer generation" }, { status: 503 }));
    await Promise.race([
      Promise.all([
        session.close(),
        Promise.resolve(firstViewer.stop(true)).catch(() => {}),
        Promise.resolve(restartedViewer?.stop(true)).catch(() => {}),
      ]),
      Bun.sleep(1_500),
    ]);
  }
}, VIEWER_RESTART_TEST_TIMEOUT_MS);

test("a packaged MCP tool falls back from a retired launch port to the stable Viewer resolver", async () => {
  const sandbox = sandboxDir("llv-mcp-dead-launch-port-");
  const retiredViewer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => spawnResult("retired"),
  });
  const retiredOrigin = retiredViewer.url.origin;
  await retiredViewer.stop(true);
  let stableRequests = 0;
  const stableViewer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      stableRequests += 1;
      return spawnResult("stable_resolver");
    },
  });
  const targetFile = path.join(sandbox, "viewer-release.json");
  fs.writeFileSync(targetFile, JSON.stringify({
    revision: "a".repeat(40),
    image: "viewer:fixture",
    container: "viewer-fixture",
    endpoint: stableViewer.url.origin,
  }));
  const session = await startMcp(await viewerBridge(identifiedEnvironment(sandbox, {
    LLV_VIEWER_DEPLOY_TARGET: targetFile,
    LLV_VIEWER_CONTROL_URL: retiredOrigin,
    LLV_VIEWER_PORT: String(stableViewer.port),
  })), "viewer-dead-launch-port");
  try {
    expect((await callSpawn(session.client, "dead-launch-port-fallback")).structuredContent)
      .toMatchObject({ ok: true, conversationId: "conversation_stable_resolver" });
    expect(stableRequests).toBe(1);
  } finally {
    await session.close();
    await stableViewer.stop(true);
  }
}, 12_000);

/* ── CAUSAL PROOF (#1490) ─────────────────────────────────────────────────
   The packaged MCP server, over its production control transport, against
   the PRODUCTION `/api/conversation-host` and `/api/spawn` handlers served by the
   controlled Viewer role of `receiptStoreProbeChild.ts`. The three processes
   share one isolated registry and one isolated receipt store; the recipient
   and the writer are fixtures that log every actual effect. */

interface HostProcess {
  process: ReturnType<typeof Bun.spawn>;
  origin: string;
  stderr(): Promise<string>;
  stop(): Promise<void>;
  kill(): Promise<void>;
}

interface CausalFixture {
  sandbox: string;
  state: string;
  environment: Record<string, string>;
  registry: AgentRegistry;
  recipient: { conversationId: string; generationId: string; transcriptPath: string };
  caller: { conversationId: string; capability: string };
  effects(): Record<string, unknown>[];
  responses(): { pathname: string; status: number; body: string }[];
  control(value: Record<string, unknown>): void;
  marker(name: string, timeoutMs?: number): Promise<void>;
  release(): void;
  /** Releases the execution barrier: admitted effects run from here on. */
  execute(): void;
  resetMarkers(): void;
  startHost(): Promise<HostProcess>;
  /** `caller: "other"` speaks as a second authenticated conversation — a
      launch receipt of its own with its own capability. */
  mcp(options?: { identified?: boolean; name?: string; caller?: "owner" | "other"; capability?: string }): Promise<McpSession>;
  registryFile(): ReturnType<AgentRegistry["readOnlySnapshot"]>;
}

async function causalFixture(prefix: string, admittedCaller = false): Promise<CausalFixture> {
  const sandbox = sandboxDir(prefix);
  const environment = isolatedEnvironment(sandbox);
  const state = environment.LLV_STATE_DIR!;
  const markerDir = path.join(sandbox, "markers");
  const transcriptRoot = path.join(sandbox, "transcripts");
  fs.mkdirSync(markerDir, { recursive: true });
  fs.mkdirSync(transcriptRoot, { recursive: true });
  const effectsPath = path.join(sandbox, "effects.ndjson");
  const responsesPath = path.join(sandbox, "responses.ndjson");
  const controlPath = path.join(sandbox, "control.json");
  fs.writeFileSync(controlPath, JSON.stringify({ mode: "respond" }));

  // #1870: parent and restarted children share the authoritative SQLite store.
  const registry = new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const transcriptPath = path.join(transcriptRoot, "recipient.jsonl");
  fs.writeFileSync(transcriptPath, "{}\n");
  registry.reconcileConversations([{
    engine: "codex",
    path: transcriptPath,
    accountId: "fixture-recipient-account",
    launchProfile: emptyLaunchProfile({ cwd: sandbox }),
    turn: { state: "idle", source: "assistant", terminalAt: null },
    observedAt: "2026-09-05T08:00:00.000Z",
  }]);
  const recipientConversation = Object.values(registry.snapshot().conversations)[0]!;
  const recipient = {
    conversationId: recipientConversation.id,
    generationId: recipientConversation.generations.at(-1)!.id,
    transcriptPath,
  };
  /* The calling conversation: a launch receipt of its own, whose capability is
     what the MCP process presents. That is the identity the recovery contract
     binds to — server-derived, never something the arguments could say. */
  const callerReceipt = registry.beginSpawn("codex", sandbox, { cwd: sandbox, title: "Causal proof caller" });
  if (admittedCaller) {
    const callerPath = path.join(transcriptRoot, "caller.jsonl");
    fs.writeFileSync(callerPath, "{}\n");
    registry.completeSpawn(callerReceipt.launchId, { key: { engine: "codex", sessionId: "fixture-caller" },
      artifactPath: callerPath, cwd: sandbox, accountId: null, status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
  }
  const capability = registry.rotateSpawnCapabilityForReceipt(callerReceipt.launchId);
  const otherReceipt = registry.beginSpawn("codex", sandbox, { cwd: sandbox, title: "Causal proof other caller" });
  const otherCapability = registry.rotateSpawnCapabilityForReceipt(otherReceipt.launchId);

  /* One stable port for every generation of the controlled host, as the
     production Viewer has: an MCP process keeps its endpoint across a host
     restart, so a call after the restart reaches the production route rather
     than a dead port. */
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  const config = {
    portFile: path.join(sandbox, "host.port"),
    port,
    effectsPath,
    responsesPath,
    controlPath,
    markerDir,
    recipientGenerationId: recipient.generationId,
    transcriptRoot,
  };
  const configPath = path.join(sandbox, "host.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  /* The production spawn route enumerates the launch account's MCP servers by
     running the engine binary; the controlled runtime answers with none. */
  const codexBinary = path.join(sandbox, "codex");
  fs.writeFileSync(codexBinary, "#!/bin/sh\necho '[]'\n", { mode: 0o755 });

  let hosts = 0;
  const fixture: CausalFixture = {
    sandbox,
    state,
    environment,
    registry,
    recipient,
    caller: { conversationId: callerReceipt.conversationId, capability },
    effects: () => (fs.existsSync(effectsPath)
      ? fs.readFileSync(effectsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      : []),
    responses: () => (fs.existsSync(responsesPath)
      ? fs.readFileSync(responsesPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pathname: string; status: number; body: string })
      : []),
    control: (value) => fs.writeFileSync(controlPath, JSON.stringify(value)),
    marker: async (name, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      const file = path.join(markerDir, name);
      while (!fs.existsSync(file)) {
        if (Date.now() > deadline) throw new Error(`marker ${name} never appeared`);
        await Bun.sleep(5);
      }
    },
    release: () => fs.writeFileSync(path.join(markerDir, "release"), "1"),
    execute: () => fs.writeFileSync(path.join(markerDir, "execute"), "1"),
    resetMarkers: () => {
      for (const entry of fs.readdirSync(markerDir)) fs.rmSync(path.join(markerDir, entry), { force: true });
    },
    startHost: async () => {
      hosts += 1;
      fs.rmSync(config.portFile, { force: true });
      const child = ownFixtureChild(Bun.spawn([
        process.execPath,
        path.join(process.cwd(), "src", "lib", "mcp", "receiptStoreProbeChild.ts"),
        "http-host",
        configPath,
      ], {
        cwd: process.cwd(),
        env: {
          ...environment,
          LLV_SPAWN_TRANSPORT: "structured",
          LLV_RUNTIME_HOST_SOCKET: path.join(state, "runtime-host.sock"),
          LLV_CODEX_BINARY: codexBinary,
          NODE_ENV: "test",
        },
        stdout: "ignore",
        stderr: "pipe",
      }));
      const deadline = Date.now() + 20_000;
      while (!fs.existsSync(config.portFile)) {
        if (child.exitCode !== null) throw new Error(`host ${hosts} exited: ${await new Response(child.stderr).text()}`);
        if (Date.now() > deadline) { child.kill(9); throw new Error(`host ${hosts} never published its port`); }
        await Bun.sleep(10);
      }
      const port = Number(fs.readFileSync(config.portFile, "utf8"));
      return {
        process: child,
        origin: `http://127.0.0.1:${port}`,
        stderr: () => new Response(child.stderr).text(),
        stop: async () => { child.kill(); await Promise.race([child.exited, Bun.sleep(2_000)]); },
        kill: async () => { child.kill(9); await Promise.race([child.exited, Bun.sleep(2_000)]); },
      };
    },
    mcp: (options = {}) => startMcp({
      ...environment,
      LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${Number(fs.readFileSync(config.portFile, "utf8"))}`,
      ...(options.identified === false ? {} : { LLV_SPAWN_CAPABILITY: options.capability ?? (options.caller === "other" ? otherCapability : capability) }),
    }, options.name ?? "viewer-causal-proof"),
    registryFile: () => new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { resolveBackendIdentity: true }).readOnlySnapshot(),
  };
  return fixture;
}

function sendArguments(fixture: CausalFixture, clientRequestId: string, extra: Record<string, unknown> = {}) {
  return { clientRequestId, conversationId: fixture.recipient.conversationId, text: "hold the cutover until I say go", ...extra };
}

function spawnArguments(fixture: CausalFixture, clientRequestId: string, extra: Record<string, unknown> = {}) {
  return { clientRequestId, cwd: fixture.sandbox, "prompt": "Inspect the fixture checkout.", title: "Causal proof launch", engine: "codex", ...extra };
}

async function call(session: McpSession, name: "send_message" | "spawn_agent" | "list_unknown_launch_claims", args: Record<string, unknown>) {
  const input = session.nativeHook ? { ...args, nativeCallerProof: await session.nativeHook(name, args) } : args;
  const result = await session.client.callTool({ name, arguments: input });
  return result.structuredContent as Record<string, unknown> & { details?: Record<string, unknown> };
}

/** Erase just this fixture's downstream evidence while keeping caller authority
    and the independent MCP receipt. JSON is a rollback mirror since #1870. */
function removeDownstreamEvidence(fixture: CausalFixture, tool: "send_message" | "spawn_agent", effect: Record<string, unknown>): void {
  const store = new SqliteAgentRegistryStore(defaultRegistrySqliteFilename(path.join(fixture.state, "agent-registry.json")), {
    initialSnapshot: () => fixture.registryFile(),
    normalize: normalizeRegistry,
  });
  try {
    store.mutate(registry => {
      if (tool === "send_message") {
        const operationId = String(effect.operationId);
        for (const [id, delivery] of Object.entries(registry.heldDeliveries)) {
          if (delivery.command.operationId === operationId) delete registry.heldDeliveries[id];
        }
        delete registry.deliveryOperationOwners[operationId];
      } else delete registry.receipts[String(effect.launchId)];
    });
  } finally {
    store.close();
  }
  const snapshot = fixture.registryFile();
  if (tool === "send_message") {
    expect(Object.values(snapshot.heldDeliveries).some(delivery => delivery.command.operationId === effect.operationId)).toBe(false);
    expect(snapshot.deliveryOperationOwners[String(effect.operationId)]).toBeUndefined();
  } else expect(snapshot.receipts[String(effect.launchId)]).toBeUndefined();
  expect(snapshot.receipts).not.toEqual({});
}

test("send: acceptance, lost response, original-key recovery — one recipient delivery, across process restart", async () => {
  const fixture = await causalFixture("llv-1490-send-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    /* Lose the response AFTER the production handler accepted and the
       controlled recipient took the message. */
    fixture.control({ mode: "lose", sendEffect: "deliver" });
    const original = call(mcp, "send_message", sendArguments(fixture, "send-lost-1"));
    await fixture.marker("accepted");
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    const deliveredOrigin = fixture.effects().find((effect) => effect.kind === "recipient")?.origin as Record<string, unknown>;
    expect(deliveredOrigin).toMatchObject({ kind: "agent", role: "agent", conversationId: fixture.caller.conversationId });
    expect(typeof deliveredOrigin.project).toBe("string");
    await host.kill();
    const lost = await original;
    // The adapter cannot consult the stopped Viewer's receipt store. Recovery
    // below uses the same key after the service returns.
    expect(lost).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } });
    const operationId = String(fixture.effects().find(effect => effect.kind === "recipient")!.operationId);
    const settledSnapshot = fixture.registryFile();
    const occurrence = heldDeliveryOccurrences(fixture.recipient.transcriptPath, settledSnapshot);
    expect(occurrence).toMatchObject([{ origin: "agent", senderConversationId: fixture.caller.conversationId }]);
    const recipientEffect = fixture.effects().find((effect) => effect.kind === "recipient")!;
    expect(recipientEffect.text).toBe(sendArguments(fixture, "send-lost-1").text);
    const operatorLine = JSON.stringify({ type: "response_item", timestamp: new Date(Date.parse(occurrence[0]!.deliveredAt) - 30_000).toISOString(),
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Please check the last review result." }] } });
    const deliveredLine = JSON.stringify({ type: "response_item", timestamp: occurrence[0]!.deliveredAt,
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: recipientEffect.text }] } });
    fs.appendFileSync(fixture.recipient.transcriptPath, `${operatorLine}\n${deliveredLine}\n`);
    const feed = createFeedSession({ engine: "codex", fmt: "codex", showSvc: false, lineFilter: "" })
      .feed(fs.readFileSync(fixture.recipient.transcriptPath, "utf8").split("\n").filter(Boolean), 0).items;
    const lookup = provenanceLookupFor({ occurrences: occurrence }, feed.map((entry) => entry.item));
    const html = renderToStaticMarkup(React.createElement(MessageProvenanceProvider, { value: lookup },
      React.createElement(TimelineItem, { item: feed.at(-1)!.item })));
    expect(html).toContain("data-agent-author");
    expect(html).toContain(`#c=${fixture.caller.conversationId}`);
    expect(html).not.toContain("data-user-bubble");
    const operatorItem = feed.find((entry) => entry.item.kind === "user" && entry.item.text === "Please check the last review result.")?.item;
    expect(operatorItem).toBeDefined();
    const operatorHtml = renderToStaticMarkup(React.createElement(MessageProvenanceProvider, { value: lookup },
      React.createElement(TimelineItem, { item: operatorItem! })));
    expect(operatorHtml).toContain("data-user-bubble");
    expect(operatorHtml).not.toContain("data-agent-author");

    /* Recovery under the original key and unchanged payload, host restarted. */
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    const recovered = await call(mcp, "send_message", sendArguments(fixture, "send-lost-1", { recoveryOnly: true }));
    expect(recovered).toMatchObject({ ok: true, recovered: true, outcome: "settled", operationId, state: "delivered", replayed: true });
    const ordinary = await call(mcp, "send_message", sendArguments(fixture, "send-lost-1"));
    expect(ordinary).toMatchObject({ ok: true, recovered: true, outcome: "settled", operationId });

    /* The MCP process restarts against the same stores: same answer, no dispatch. */
    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    const afterRestart = await call(mcp, "send_message", sendArguments(fixture, "send-lost-1", { recoveryOnly: true }));
    expect(afterRestart).toMatchObject({ ok: true, outcome: "settled", operationId });
    const receipt = await mcp.client.callTool({ name: "message_receipt", arguments: { clientRequestId: "send-lost-1-receipt", operationId } });
    expect(receipt.structuredContent).toMatchObject({ ok: true, operationId, state: "delivered" });

    /* Exactly one recipient delivery and one reservation for the key. */
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    const reservations = Object.values(fixture.registryFile().heldDeliveries).filter((delivery) => delivery.clientMessageId === downstream("send_message", "send-lost-1"));
    expect(reservations).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("spawn: acceptance, lost response, original-key recovery — one launch, one conversation, one writer, across process restart", async () => {
  const fixture = await causalFixture("llv-1490-spawn-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    fixture.control({ mode: "lose" });
    const original = call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1"));
    await fixture.marker("accepted");
    const launched = fixture.effects().filter((effect) => effect.kind === "writer");
    if (launched.length !== 1) throw new Error(`writer effects: ${JSON.stringify(fixture.effects())}; responses: ${JSON.stringify(fixture.responses())}`);
    await host.kill();
    const lost = await original;
    expect(lost).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } });

    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    const recovered = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1", { recoveryOnly: true }));
    expect(recovered).toMatchObject({ ok: true, recovered: true, launchId: launched[0]!.launchId, conversationId: launched[0]!.conversationId, replayed: true });
    const ordinary = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1"));
    expect(ordinary).toMatchObject({ ok: true, recovered: true, launchId: launched[0]!.launchId });

    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    const afterRestart = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-lost-1", { recoveryOnly: true }));
    expect(afterRestart).toMatchObject({ ok: true, launchId: launched[0]!.launchId });

    expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
    const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-lost-1"));
    expect(receipts).toHaveLength(1);
    expect(new Set(receipts.map((receipt) => receipt.conversationId)).size).toBe(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("lookup before acceptance stays unknown, late acceptance is then found, and a late original response never regresses the terminal answer", async () => {
  const fixture = await causalFixture("llv-1490-late-");
  const host = await fixture.startHost();
  const original = await fixture.mcp({ name: "viewer-original" });
  const observer = await fixture.mcp({ name: "viewer-observer" });
  try {
    /* The host reaches the request and holds it BEFORE the handler runs. */
    fixture.control({ mode: "hold-before", sendEffect: "deliver" });
    const inFlight = call(original, "send_message", sendArguments(fixture, "send-late-1"));
    await fixture.marker("reached");
    const early = await call(observer, "send_message", sendArguments(fixture, "send-late-1", { recoveryOnly: true }));
    expect(early).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);

    /* Late acceptance: the handler runs, the recipient takes it, the original
       response is answered. Nothing was dispatched twice. */
    fixture.release();
    const settled = await inFlight;
    expect(settled).toMatchObject({ ok: true, replayed: false, outcome: "delivered", settled: true });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    const late = await call(observer, "send_message", sendArguments(fixture, "send-late-1", { recoveryOnly: true }));
    expect(late).toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId: settled.operationId });
    expect(late.original).toMatchObject({ ok: true, operationId: settled.operationId });

    /* A response that arrives AFTER a recovery already answered from
       terminal evidence: that answer was written when it was seen, so the
       original's own call receives it too, and nothing later replaces it. */
    fixture.resetMarkers();
    fixture.control({ mode: "hold", sendEffect: "deliver" });
    const held = call(original, "send_message", sendArguments(fixture, "send-late-2"));
    await fixture.marker("accepted");
    const during = await call(observer, "send_message", sendArguments(fixture, "send-late-2", { recoveryOnly: true }));
    expect(during).toMatchObject({ ok: true, outcome: "settled", state: "delivered" });
    fixture.release();
    const originalAnswer = await held;
    expect(originalAnswer).toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId: during.operationId, replayed: true });
    const after = await call(observer, "send_message", sendArguments(fixture, "send-late-2"));
    expect(after).toMatchObject({ ok: true, replayed: true, operationId: during.operationId });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(2);
  } finally {
    await original.close();
    await observer.close();
    await host.stop();
  }
}, 40_000);

test("network failure without dispatch proof stays unknown and never redelivers; proven pre-dispatch rejection has zero effects", async () => {
  const fixture = await causalFixture("llv-1490-negative-");
  let host = await fixture.startHost();
  const mcp = await fixture.mcp();
  try {
    /* The connection dies while the host holds the request BEFORE the
       handler runs: nothing executed, and nothing can prove it. */
    fixture.control({ mode: "hold-before" });
    const inFlight = call(mcp, "send_message", sendArguments(fixture, "send-cut-1"));
    await fixture.marker("reached");
    await host.kill();
    const cut = await inFlight;
    expect(cut).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false, details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);

    /* The host is back. The same key, ordinary or explicit, is a READ: the
       unknown stays unknown and the recipient still has nothing. */
    fixture.resetMarkers();
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-cut-1"))).toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-cut-1", { recoveryOnly: true }))).toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(fixture.effects()).toHaveLength(0);

    /* A route rejection without affirmative dispatch proof stays unknown. */
    const rejected = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-rejected-1", { cwd: path.join(fixture.sandbox, "missing") }));
    expect(rejected).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    /* The observed 4xx alone does not prove that no work was admitted. */
    expect(String(rejected.error)).not.toContain("connection was refused");
    const verdicts = fixture.responses().filter((response) => response.pathname === "/api/spawn" && response.body.includes("missing"));
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.status).toBeGreaterThanOrEqual(400);
    expect(verdicts[0]!.status).toBeLessThan(500);

    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-rejected-1", { cwd: path.join(fixture.sandbox, "missing") })))
      .toMatchObject({ ok: false, replayed: true, details: { outcome: "unknown" } });
    expect(fixture.effects()).toHaveLength(0);
    expect(Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-rejected-1"))).toHaveLength(0);

    await host.kill();
    const disconnected = await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-unconnected"));
    expect(disconnected).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);
    host = await fixture.startHost();

    /* recoveryOnly under a key nothing ever claimed starts no work and writes
       nothing: unknown, because the original may still be on its way — and
       when it arrives it claims and dispatches exactly once. */
    const probe = await call(mcp, "send_message", sendArguments(fixture, "send-never-1", { recoveryOnly: true }));
    expect(probe).toMatchObject({ ok: false, code: "outcome_unknown", replayed: false, details: { outcome: "unknown", evidence: "none", nextAction: "original-key-lookup" } });
    expect(fixture.effects()).toHaveLength(0);
    const arrived = await call(mcp, "send_message", sendArguments(fixture, "send-never-1"));
    expect(arrived).toMatchObject({ ok: true, replayed: false, outcome: "delivered" });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", "send-never-1"))).toHaveLength(1);
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-never-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, outcome: "settled", operationId: arrived.operationId, state: "delivered" });
    expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", "send-never-1"))).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("spoofing and concurrency: another caller, a changed payload, and two processes racing one key", async () => {
  const fixture = await causalFixture("llv-1490-spoof-");
  const host = await fixture.startHost();
  const owner = await fixture.mcp({ name: "viewer-owner" });
  const stranger = await fixture.mcp({ identified: false, name: "viewer-stranger" });
  const peer = await fixture.mcp({ name: "viewer-peer" });
  try {
    fixture.control({ mode: "respond", sendEffect: "queue" });
    const accepted = await call(owner, "send_message", sendArguments(fixture, "send-owned-1"));
    expect(accepted).toMatchObject({ ok: true, outcome: "queued", settled: false });

    /* An unidentified caller — the same key, the same payload, even forged
       caller fields — learns nothing, and cannot dispatch a fresh mutation
       either: the refusal is the same under an existing and an absent key. */
    const forged = await call(stranger, "send_message", sendArguments(fixture, "send-owned-1", {
      recoveryOnly: true,
      callerConversationId: fixture.caller.conversationId,
      callerProject: "spoofed",
    }));
    expect(forged).toMatchObject({ ok: false, code: "caller_unidentified", retryable: false });
    expect(forged.details).toBeUndefined();
    expect(JSON.stringify(forged)).not.toContain(String(accepted.operationId));
    for (const [name, args] of [
      ["send_message", sendArguments(fixture, "send-owned-1")],
      ["send_message", sendArguments(fixture, "send-anonymous-1")],
      ["spawn_agent", spawnArguments(fixture, "spawn-anonymous-1")],
    ] as const) {
      const refused = await call(stranger, name, args);
      expect(refused).toMatchObject({ ok: false, code: "caller_unidentified", replayed: false });
      expect(refused.details).toBeUndefined();
    }
    expect(fixture.effects().filter((effect) => [downstream("send_message", "send-anonymous-1"), downstream("spawn_agent", "spawn-anonymous-1")].includes(String(effect.clientMessageId ?? effect.clientAttemptId)))).toHaveLength(0);
    expect(fixture.responses().filter((response) => response.body.includes("anonymous"))).toHaveLength(0);
    expect(Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-anonymous-1"))).toHaveLength(0);

    /* The owner with a changed payload is a conflict, not a second send. */
    expect(await call(owner, "send_message", sendArguments(fixture, "send-owned-1", { text: "changed" })))
      .toMatchObject({ ok: false, code: "idempotency_conflict" });
    /* The owner's forged fields change the digest, never the authority. */
    expect(await call(owner, "send_message", sendArguments(fixture, "send-owned-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, outcome: "in-flight", operationId: accepted.operationId, state: "in-flight", nextAction: "original-key-lookup" });

    /* A peer can save terminal recovery before the original HTTP response
       reaches its MCP caller, so exercise both response orders deterministically. */
    for (const settlementOrder of ["original-first", "peer-first"] as const) {
      const requestId = `send-race-${settlementOrder}`;
      fixture.resetMarkers();
      fixture.control({ mode: settlementOrder === "peer-first" ? "hold" : "respond", sendEffect: "deliver" });

      const originalPending = call(owner, "send_message", sendArguments(fixture, requestId));
      let race: Record<string, unknown>[];
      if (settlementOrder === "peer-first") {
        /* Hold the original POST response after its single downstream request
           has completed. The peer reads and saves the terminal evidence first. */
        await fixture.marker("accepted");
        const recovered = await call(peer, "send_message", sendArguments(fixture, requestId));
        expect(recovered).toMatchObject({ ok: true, outcome: "settled", state: "delivered", replayed: true });
        fixture.release();
        race = [await originalPending, recovered];
      } else {
        const original = await originalPending;
        const recovered = await call(peer, "send_message", sendArguments(fixture, requestId));
        race = [original, recovered];
      }

      expect(race.every((answer) => answer.ok === true)).toBe(true);
      expect(typeof race[0]?.operationId).toBe("string");
      expect(new Set(race.map((answer) => answer.operationId)).size).toBe(1);
      expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", requestId))).toHaveLength(1);
      expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host" && response.body.includes(String(race[0]?.operationId)))).toHaveLength(1);
    }

    /* Keep the original same-key race: two MCP processes begin a fresh key
       together while the first downstream effect is still in flight. */
    fixture.resetMarkers();
    const concurrentKey = "send-race-simultaneous";
    fixture.control({ mode: "respond", sendEffect: "deliver", sendSettlementDelayMs: 500 });
    const concurrent = await Promise.all([
      call(owner, "send_message", sendArguments(fixture, concurrentKey)),
      call(peer, "send_message", sendArguments(fixture, concurrentKey)),
    ]);
    const ownerAnswer = concurrent.find((answer) => answer.replayed === false);
    const replayAnswer = concurrent.find((answer) => answer.replayed === true);
    expect(ownerAnswer).toMatchObject({ ok: true, outcome: "delivered", settled: true, operationId: expect.any(String) });
    expect(replayAnswer).toBeDefined();
    if (replayAnswer?.ok === false) {
      expect(replayAnswer).toMatchObject({ code: "outcome_unknown", retryable: false, details: { outcome: "unknown", nextAction: "original-key-lookup" } });
      expect(replayAnswer.operationId).toBeUndefined();
    } else {
      expect(replayAnswer).toMatchObject({ ok: true, operationId: ownerAnswer?.operationId });
    }
    expect(fixture.effects().filter((effect) => effect.kind === "recipient" && effect.clientMessageId === downstream("send_message", concurrentKey))).toHaveLength(1);
    expect(await call(peer, "send_message", sendArguments(fixture, concurrentKey)))
      .toMatchObject({ ok: true, operationId: ownerAnswer?.operationId, replayed: true });
  } finally {
    await owner.close();
    await stranger.close();
    await peer.close();
    await host.stop();
  }
}, 40_000);

test("send: admitted, response lost BEFORE the recipient acts, original-key recovery across MCP and host restart — one recipient delivery", async () => {
  const fixture = await causalFixture("llv-1490-send-barrier-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    /* The production handler admits the send (the reservation exists), the
       response is cut after its status line, and the recipient has NOT yet
       taken anything: two barriers, admission and execution, and the loss
       happens between them. */
    fixture.control({ mode: "cut", sendEffect: "deliver", admission: "hold-effect", sendSettlementDelayMs: 150 });
    const original = call(mcp, "send_message", sendArguments(fixture, "send-barrier-1"));
    await fixture.marker("admitted");
    await fixture.marker("accepted");
    expect(fixture.effects()).toHaveLength(0);
    const lost = await original;
    expect(lost).toMatchObject({ ok: true, recovered: true, outcome: "accepted", state: "in-flight", nextAction: "original-key-lookup" });
    expect(typeof lost.operationId).toBe("string");
    const operationId = lost.operationId as string;
    expect(fixture.effects()).toHaveLength(0);

    /* The MCP process that made the call is gone before anything executed.
       A fresh one, under the original key, reads the admission and starts
       nothing; the ordinary call under the key starts nothing either. */
    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, outcome: "accepted", operationId, replayed: true });
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1")))
      .toMatchObject({ ok: true, outcome: "accepted", operationId, replayed: true });
    expect(fixture.effects()).toHaveLength(0);

    /* Execution is released: the recipient takes the admitted send once. */
    fixture.execute();
    // The effect log precedes settlement. Wait for the committed outcome,
    // which the fixture deliberately delays to expose that ordering.
    await fixture.marker(`settled-${operationId}`);
    const recovered = await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1", { recoveryOnly: true }));
    expect(recovered).toMatchObject({ ok: true, outcome: "settled", operationId, state: "delivered", resend: "not-needed", nextAction: "follow-disposition" });

    /* The host restarts against the same stores: same answer, nothing new. */
    await host.kill();
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    expect(await call(mcp, "send_message", sendArguments(fixture, "send-barrier-1")))
      .toMatchObject({ ok: true, outcome: "settled", operationId, state: "delivered" });
    const receipt = await mcp.client.callTool({ name: "message_receipt", arguments: { clientRequestId: "send-barrier-1-receipt", operationId } });
    expect(receipt.structuredContent).toMatchObject({ ok: true, operationId, state: "delivered" });

    const deliveries = fixture.effects().filter((effect) => effect.kind === "recipient");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ clientMessageId: downstream("send_message", "send-barrier-1"), operationId });
    expect(Object.values(fixture.registryFile().heldDeliveries).filter((delivery) => delivery.clientMessageId === downstream("send_message", "send-barrier-1"))).toHaveLength(1);
    expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host" && response.body.includes(operationId))).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("spawn: admitted, response lost BEFORE the writer acts, original-key recovery across MCP and host restart — one launch, one conversation, one writer", async () => {
  const fixture = await causalFixture("llv-1490-spawn-barrier-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  try {
    fixture.control({ mode: "cut", admission: "hold-effect" });
    const original = call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1"));
    await fixture.marker("admitted");
    await fixture.marker("accepted");
    expect(fixture.effects()).toHaveLength(0);
    const lost = await original;
    expect(lost).toMatchObject({ ok: true, recovered: true, nextAction: "original-key-lookup" });
    expect(["accepted", "in-flight"]).toContain(String(lost.outcome));
    const launchId = lost.launchId as string;
    const conversationId = lost.conversationId as string;
    expect(typeof launchId).toBe("string");
    expect(typeof conversationId).toBe("string");
    expect(fixture.effects()).toHaveLength(0);

    await mcp.close();
    mcp = await fixture.mcp({ name: "viewer-causal-proof-restarted" });
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, launchId, conversationId, replayed: true });
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1")))
      .toMatchObject({ ok: true, launchId, conversationId, replayed: true });
    expect(fixture.effects()).toHaveLength(0);

    fixture.execute();
    const deadline = Date.now() + 10_000;
    while (fixture.effects().length === 0) {
      if (Date.now() > deadline) throw new Error("the admitted launch never executed");
      await Bun.sleep(5);
    }
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1", { recoveryOnly: true })))
      .toMatchObject({ ok: true, launchId, conversationId });

    await host.kill();
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    expect(await call(mcp, "spawn_agent", spawnArguments(fixture, "spawn-barrier-1")))
      .toMatchObject({ ok: true, launchId, conversationId });

    const launches = fixture.effects().filter((effect) => effect.kind === "writer");
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ launchId, conversationId, clientAttemptId: downstream("spawn_agent", "spawn-barrier-1") });
    const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "spawn-barrier-1"));
    expect(receipts).toHaveLength(1);
    expect(String(receipts[0]?.conversationId)).toBe(conversationId);
    expect(fixture.responses().filter((response) => response.pathname === "/api/spawn" && response.body.includes(launchId))).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

function fixtureState<T>(fixture: CausalFixture, operation: () => T): T {
  const previous = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = fixture.state;
  try { return operation(); } finally { process.env.LLV_STATE_DIR = previous; }
}

function designateFixtureSeat(fixture: CausalFixture, conversationId: string, key: string, now: string, cwd = fixture.sandbox) {
  const project = projectForCwd(cwd)!;
  return fixtureState(fixture, () => {
    beginOrchestratorSeatIntent({ project, mandate: "Inspect fixture launch recovery", clientRequestId: key, mode: "existing", conversationId, now });
    return completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId,
      path: fixture.registry.conversation(conversationId as `conversation_${string}`)!.generations.at(-1)!.path, now });
  });
}

function seedFixtureSuccessor(fixture: CausalFixture, number: number, cwd = fixture.sandbox) {
  const receipt = fixture.registry.beginSpawn("codex", cwd, { cwd, title: "Recovery successor" });
  const transcript = path.join(cwd, `successor-${number}.jsonl`);
  fs.writeFileSync(transcript, "{}\n");
  fixture.registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: `fixture-successor-${number}` },
    artifactPath: transcript, cwd, accountId: null, status: "idle", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  return { conversationId: receipt.conversationId, capability: fixture.registry.rotateSpawnCapabilityForReceipt(receipt.launchId) };
}

function resumeFixtureClaim(fixture: CausalFixture) {
  fs.writeFileSync(path.join(fixture.sandbox, "markers", "dispatch"), "1");
}

function snapshotClaim(fixture: CausalFixture, key: string) {
  const filename = path.join(fixture.state, "mcp-receipts.sqlite");
  const db = new Database(filename);
  const receiptKey = `spawn_agent:${key}`;
  try {
    const row = db.query<{ binding_json: string }, [string]>(
      "SELECT binding_json FROM mcp_receipts WHERE receipt_key=? AND stage='claimed'").get(receiptKey)!;
    const binding = JSON.parse(row.binding_json);
    db.query("VACUUM INTO ?").run(path.join(fixture.sandbox, "claimed.sqlite"));
    return {
      binding,
      restore() {
        const current = new Database(filename);
        try {
          current.query("ATTACH DATABASE ? AS backup").run(path.join(fixture.sandbox, "claimed.sqlite"));
          expect(current.query("REPLACE INTO mcp_receipts SELECT * FROM backup.mcp_receipts WHERE receipt_key=?")
            .run(receiptKey).changes).toBe(1);
        } finally { current.close(); }
      },
    };
  } finally { db.close(); }
}

const closedLaunch = { code: "not_executed", details: { nextAction: "new-request-permitted" } };

for (const interrupt of ["crash", "rotation", "legacy"] as const) {
  test(`a persisted seat claim interrupted by ${interrupt} closes across MCP restart without dispatch`, async () => {
    const fixture = await causalFixture("claim-stop-", true);
    let host = await fixture.startHost();
    designateFixtureSeat(fixture, fixture.caller.conversationId, "initial-seat", "2024-01-01T00:00:00Z");
    let owner = await fixture.mcp();
    let successor: McpSession | undefined;
    const args = spawnArguments(fixture, "interrupted-launch");
    fixture.control({ holdClaim: true });
    const pending = call(owner, "spawn_agent", args);
    try {
      await fixture.marker("claimed");
      const current = seedFixtureSuccessor(fixture, 1);
      if (interrupt !== "rotation") await host.kill();
      designateFixtureSeat(fixture, current.conversationId, "replacement", "2099-01-01T00:00:00Z");
      if (interrupt === "rotation") {
        resumeFixtureClaim(fixture);
        expect(await pending).toMatchObject({ code: "caller_unidentified" });
        await host.kill();
      } else expect(await pending).toMatchObject({ code: "outcome_unknown" });
      await owner.close();
      if (interrupt === "legacy") {
        // Main persisted the same control identity without these two fields.
        const db = new Database(path.join(fixture.state, "mcp-receipts.sqlite"));
        try {
          db.exec(`UPDATE mcp_receipts SET binding_json=json_remove(binding_json,'$.caller.seatEpoch','$.spawnRegistry')
            WHERE receipt_key='spawn_agent:interrupted-launch';
            INSERT INTO mcp_receipts(receipt_key,digest,retention,storage_bytes,claimed_at,binding_json,stage)
            SELECT 'spawn_agent:outside-tenure',digest,retention,storage_bytes,claimed_at,
              json_set(binding_json,'$.claimedAt','2020-01-01T00:00:00Z','$.clientRequestId','outside-tenure'),stage
            FROM mcp_receipts WHERE receipt_key='spawn_agent:interrupted-launch'`);
        } finally { db.close(); }
      }
      fixture.control({ mode: "respond" });
      host = await fixture.startHost();
      successor = await fixture.mcp({ capability: current.capability });
      const read = { ...args, recoveryOnly: true };
      const page = await call(successor, "list_unknown_launch_claims", { limit: 1 });
      expect(page.items).toMatchObject(interrupt === "rotation" ? [] : [{ clientRequestId: args.clientRequestId }]);
      if (interrupt === "legacy") {
        expect(await call(successor, "list_unknown_launch_claims", { limit: 1, cursor: page.nextCursor })).toMatchObject({ items: [] });
        expect(await call(successor, "spawn_agent", { ...read, clientRequestId: "outside-tenure" })).toMatchObject({ code: "recovery_not_permitted" });
      }
      expect(await call(successor, "spawn_agent", read)).toMatchObject(closedLaunch);
      owner = await fixture.mcp();
      expect(await call(owner, "spawn_agent", args)).toMatchObject(closedLaunch);
      expect(fixture.responses()).toEqual([]);
      expect(fixture.effects()).toEqual([]);
    } finally {
      resumeFixtureClaim(fixture);
      await pending.catch(() => {});
      await owner.close();
      await successor?.close();
      await host.stop();
    }
  }, 50_000);
}

test("a restored claim follows project succession and rotation to the one reserved writer", async () => {
  const fixture = await causalFixture("claim-restore-", true);
  let host = await fixture.startHost();
  const project = projectForCwd(fixture.sandbox)!;
  designateFixtureSeat(fixture, fixture.caller.conversationId, "initial-seat", "2024-01-01T00:00:00Z");
  let owner = await fixture.mcp();
  let successor: McpSession | undefined;
  const args = spawnArguments(fixture, "restored-reservation");
  fixture.control({ holdClaim: true, settleWriter: true });
  const pending = call(owner, "spawn_agent", args);
  try {
    await fixture.marker("claimed");
    const saved = snapshotClaim(fixture, args.clientRequestId);
    resumeFixtureClaim(fixture);
    const launched = await pending;
    expect(launched.ok).toBe(true);
    const ids = { launchId: launched.launchId, conversationId: launched.conversationId };
    expect(fixture.registry.spawnReceiptForClientAttempt(saved.binding.downstreamKey)).toMatchObject({
      ...ids, mcpDispatchId: controlRequestId(saved.binding, "/api/spawn"),
    });
    await owner.close();
    await host.kill();
    saved.restore();
    expect(Bun.spawnSync(["git", "init", "--quiet", fixture.sandbox]).exitCode).toBe(0);
    fixtureState(fixture, () => {
      expect(recordProjectSuccessions([projectSuccessionFor(project, fixture.sandbox)], ({ source, target }) =>
        reconcileOrchestratorSeatSuccession(source, target, "2025-01-01T00:00:00Z"))).toHaveLength(1);
    });
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    owner = await fixture.mcp();
    expect(await call(owner, "list_unknown_launch_claims", {})).toMatchObject({ items: [{ clientRequestId: args.clientRequestId }] });
    const current = seedFixtureSuccessor(fixture, 1);
    designateFixtureSeat(fixture, current.conversationId, "successor-seat", "2099-01-01T00:00:00Z");
    successor = await fixture.mcp({ capability: current.capability });
    const otherCwd = sandboxDir("other-project-");
    const other = seedFixtureSuccessor(fixture, 2, otherCwd);
    designateFixtureSeat(fixture, other.conversationId, "other-seat", "2024-01-01T00:00:00Z", otherCwd);
    const foreign = await fixture.mcp({ capability: other.capability });
    try {
      expect(await call(foreign, "list_unknown_launch_claims", {})).toMatchObject({ ok: true, items: [] });
      for (const recoveryOnly of [false, true]) {
        const denied = await call(foreign, "spawn_agent", { ...args, recoveryOnly });
        expect(denied).toMatchObject({ code: "recovery_not_permitted" });
        expect(JSON.stringify(denied)).not.toContain(String(launched.launchId));
      }
    } finally { await foreign.close(); }
    expect(await call(successor, "list_unknown_launch_claims", {})).toMatchObject({ items: [{ clientRequestId: args.clientRequestId }] });
    expect(await call(successor, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, ...ids });
    expect(await call(owner, "spawn_agent", args)).toMatchObject({ ok: true, ...ids });
    expect(fixture.effects()).toMatchObject([{ kind: "writer", ...ids }]);
    expect(fixture.responses()).toHaveLength(1);
  } finally {
    resumeFixtureClaim(fixture);
    await pending.catch(() => {});
    await owner.close();
    await successor?.close();
    await host.stop();
  }
}, 60_000);

test("a starting launch keeps its positive admission through receipt removal and MCP restart", async () => {
  const fixture = await causalFixture("retained-spawn-");
  let host = await fixture.startHost();
  let owner = await fixture.mcp();
  const args = spawnArguments(fixture, "retained-reservation");
  try {
    const accepted = await call(owner, "spawn_agent", args);
    expect(accepted).toMatchObject({ ok: true, state: "starting" });
    const ids = { launchId: accepted.launchId, conversationId: accepted.conversationId };
    await owner.close();
    await host.kill();
    removeDownstreamEvidence(fixture, "spawn_agent", ids);
    host = await fixture.startHost();
    owner = await fixture.mcp();
    for (const recoveryOnly of [false, true]) {
      expect(await call(owner, "spawn_agent", { ...args, recoveryOnly })).toMatchObject({ ok: true, outcome: "accepted", ...ids });
    }
    expect(fixture.responses()).toHaveLength(1);
    expect(fixture.effects()).toMatchObject([{ kind: "writer", ...ids }]);
  } finally {
    await owner.close();
    await host.stop();
  }
}, 40_000);

test("only the current seat can page and fence its predecessor's lost dispatch before the late request arrives", async () => {
  const fixture = await causalFixture("late-spawn-", true);
  const host = await fixture.startHost();
  designateFixtureSeat(fixture, fixture.caller.conversationId, "initial-seat", "2024-01-01T00:00:00Z");
  const owner = await fixture.mcp();
  const stranger = await fixture.mcp({ caller: "other" });
  let successor: McpSession | undefined;
  let original: Promise<unknown> | undefined;
  try {
    fixture.control({ mode: "hold-before", holdClaim: true });
    const args = spawnArguments(fixture, "delayed-reservation");
    original = call(owner, "spawn_agent", args);
    await fixture.marker("claimed");
    const saved = snapshotClaim(fixture, args.clientRequestId);
    resumeFixtureClaim(fixture);
    await Promise.race([fixture.marker("reached"), original.then(() => { throw new Error("dispatch did not reach admission"); })]);
    saved.restore();
    fixture.control({ recoveryClockOffset: SPAWN_ADMISSION_MS });
    const current = seedFixtureSuccessor(fixture, 1);
    designateFixtureSeat(fixture, current.conversationId, "successor-seat", "2025-02-01T00:00:00Z");
    successor = await fixture.mcp({ capability: current.capability });
    const read = { ...args, recoveryOnly: true };
    expect(await call(stranger, "spawn_agent", read)).toMatchObject({ code: "recovery_not_permitted" });
    for (const session of [owner, stranger]) {
      expect(await call(session, "list_unknown_launch_claims", {})).toMatchObject({ code: "recovery_not_permitted" });
    }
    expect(await call(successor, "list_unknown_launch_claims", { project: "foreign" })).toMatchObject({ code: "recovery_not_permitted" });
    const page = await call(successor, "list_unknown_launch_claims", { limit: 1 });
    expect(page).toMatchObject({ ok: true, items: [{ clientRequestId: args.clientRequestId }] });
    expect(JSON.stringify(page)).not.toContain("Inspect the fixture checkout");
    expect(await call(successor, "list_unknown_launch_claims", { limit: 1, cursor: page.nextCursor })).toMatchObject({ items: [] });
    expect(await call(successor, "spawn_agent", { ...read, prompt: "changed" })).toMatchObject({ code: "recovery_not_permitted" });
    expect(await call(successor, "spawn_agent", read)).toMatchObject(closedLaunch);
    expect(fixture.registry.spawnAdmissionDecision(saved.binding.downstreamKey)).toEqual({
      dispatch: controlRequestId(saved.binding, "/api/spawn"), launch: null, conversation: null,
    });
    fixture.control({ mode: "respond" });
    fixture.release();
    await fixture.marker("answered");
    await original;
    expect(fixture.responses()).toMatchObject([{ pathname: "/api/spawn", status: 409 }]);
    expect(fixture.effects()).toEqual([]);
    expect(fixture.registry.spawnReceiptForClientAttempt(downstream("spawn_agent", args.clientRequestId))).toBeNull();
    expect(await call(successor, "list_unknown_launch_claims", {})).toMatchObject({ items: [] });
    expect(await call(successor, "spawn_agent", read)).toMatchObject({ code: "not_executed" });
  } finally {
    resumeFixtureClaim(fixture);
    fixture.release();
    await original?.catch(() => {});
    await owner.close();
    await stranger.close();
    await successor?.close();
    await host.stop();
  }
}, 60_000);

test("spawn_agent closes an expired dispatch after the receiver and MCP restart", async () => {
  const fixture = await causalFixture("lost-spawn-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  const args = spawnArguments(fixture, "lost-before-reservation");
  try {
    fixture.control({ mode: "hold-before" });
    const lost = call(mcp, "spawn_agent", args);
    await fixture.marker("reached");
    await host.kill();
    expect(await lost).toMatchObject({ code: "outcome_unknown" });
    await mcp.close();
    fixture.control({ mode: "respond", recoveryClockOffset: SPAWN_ADMISSION_MS });
    host = await fixture.startHost();
    mcp = await fixture.mcp();
    for (const recoveryOnly of [true, false]) {
      expect(await call(mcp, "spawn_agent", { ...args, recoveryOnly }))
        .toMatchObject({ code: "not_executed", details: { nextAction: "new-request-permitted" } });
    }
    expect(fixture.effects()).toHaveLength(0);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);

test("a lookup from another process before the original ever claims stays unknown, writes nothing, and the original then dispatches once", async () => {
  const fixture = await causalFixture("llv-1490-before-claim-");
  const host = await fixture.startHost();
  const owner = await fixture.mcp({ name: "viewer-owner" });
  const observer = await fixture.mcp({ name: "viewer-observer" });
  try {
    fixture.control({ mode: "respond", sendEffect: "deliver" });
    for (const name of ["send_message", "spawn_agent"] as const) {
      const args = name === "send_message" ? sendArguments(fixture, "before-claim-1") : spawnArguments(fixture, "before-claim-1");
      const early = await call(observer, name, { ...args, recoveryOnly: true });
      expect(early).toMatchObject({ ok: false, code: "outcome_unknown", replayed: false, details: { outcome: "unknown", evidence: "none", nextAction: "original-key-lookup" } });
      /* The original, arriving after the lookup, is not suppressed: it
         claims, dispatches once, and the observer then reads its record. */
      const original = await call(owner, name, args);
      expect(original).toMatchObject({ ok: true, replayed: false });
      const late = await call(observer, name, { ...args, recoveryOnly: true });
      expect(late).toMatchObject({ ok: true, recovered: true, replayed: true });
      expect(late.operationId ?? late.launchId).toBe(original.operationId ?? original.launchId);
    }
    expect(fixture.effects().filter((effect) => effect.kind === "recipient")).toHaveLength(1);
    expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
  } finally {
    await owner.close();
    await observer.close();
    await host.stop();
  }
}, 40_000);

test("send: a delayed 409 after recovery already proved delivery never regresses the answer — across MCP restart, one recipient delivery", async () => {
  const fixture = await causalFixture("llv-1490-late-verdict-");
  const host = await fixture.startHost();
  let original = await fixture.mcp({ name: "viewer-original" });
  const observer = await fixture.mcp({ name: "viewer-observer" });
  try {
    /* The handler delivers, the response is held, and what the original
       finally receives is the server's ambiguity verdict naming the admitted
       operation — the answer that, taken alone, settles as verify-first. */
    fixture.control({ mode: "hold", sendEffect: "deliver", lateVerdict: { status: 409 } });
    const held = call(original, "send_message", sendArguments(fixture, "send-late-verdict-1"));
    await fixture.marker("accepted");
    const during = await call(observer, "send_message", sendArguments(fixture, "send-late-verdict-1", { recoveryOnly: true }));
    expect(during).toMatchObject({ ok: true, recovered: true, outcome: "settled", state: "delivered", resend: "not-needed", nextAction: "follow-disposition" });
    const operationId = during.operationId as string;
    expect(typeof operationId).toBe("string");

    fixture.release();
    const late = await held;
    expect(late).toMatchObject({ ok: true, outcome: "settled", state: "delivered", resend: "not-needed", operationId, replayed: true });
    expect(JSON.stringify(late)).not.toContain("verify-first");
    for (const session of [original, observer]) {
      expect(await call(session, "send_message", sendArguments(fixture, "send-late-verdict-1")))
        .toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId, replayed: true });
    }

    /* A fresh MCP process against the same store reads the same answer. */
    await original.close();
    original = await fixture.mcp({ name: "viewer-original-restarted" });
    expect(await call(original, "send_message", sendArguments(fixture, "send-late-verdict-1")))
      .toMatchObject({ ok: true, outcome: "settled", state: "delivered", operationId, replayed: true });
    const receipt = await original.client.callTool({ name: "message_receipt", arguments: { clientRequestId: "send-late-verdict-1-receipt", operationId } });
    expect(receipt.structuredContent).toMatchObject({ ok: true, operationId, state: "delivered" });

    const deliveries = fixture.effects().filter((effect) => effect.kind === "recipient");
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ clientMessageId: downstream("send_message", "send-late-verdict-1"), operationId });
    expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host")).toHaveLength(1);
  } finally {
    await original.close();
    await observer.close();
    await host.stop();
  }
}, 40_000);

test("through the protocol: a lost claim discloses nothing to another caller, and an unreadable receipt row answers unknown without dispatching", async () => {
  const fixture = await causalFixture("llv-1490-store-damage-");
  const host = await fixture.startHost();
  const owner = await fixture.mcp({ name: "viewer-owner" });
  const other = await fixture.mcp({ caller: "other", name: "viewer-other" });
  try {
    fixture.control({ mode: "respond", sendEffect: "deliver" });
    const launched = await call(owner, "spawn_agent", spawnArguments(fixture, "spawn-lost-claim-1"));
    expect(launched).toMatchObject({ ok: true, replayed: false });
    const launchId = launched.launchId as string;
    const conversationId = launched.conversationId as string;
    const sent = await call(owner, "send_message", sendArguments(fixture, "send-corrupt-1"));
    expect(sent).toMatchObject({ ok: true, replayed: false });
    const operationId = sent.operationId as string;
    expect(fixture.effects()).toHaveLength(2);

    /* The receipt store is damaged underneath every process: the spawn's
       claim row is gone, and the send's row carries a binding that cannot be
       parsed. The downstream records — the launch receipt, the delivery —
       are intact. */
    const database = new Database(path.join(fixture.state, "mcp-receipts.sqlite"), { strict: true });
    database.query("DELETE FROM mcp_receipts WHERE receipt_key = ?").run("spawn_agent:spawn-lost-claim-1");
    database.query("UPDATE mcp_receipts SET binding_json = ? WHERE receipt_key = ?").run("{not json", "send_message:send-corrupt-1");
    database.close();

    for (const session of [other, owner]) {
      /* No claim: nothing establishes whose launch the intact receipt is, so
         nobody — another authenticated caller, or the owner — is handed it. */
      const absent = await call(session, "spawn_agent", spawnArguments(fixture, "spawn-lost-claim-1", { recoveryOnly: true }));
      expect(absent).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false, replayed: false, details: { outcome: "unknown", evidence: "none", nextAction: "original-key-lookup" } });
      expect(JSON.stringify(absent)).not.toContain(launchId);
      expect(JSON.stringify(absent)).not.toContain(conversationId);
      /* An unreadable row: unknown, with the guidance, and nothing read or
         dispatched on its behalf — explicit or ordinary. */
      for (const args of [sendArguments(fixture, "send-corrupt-1", { recoveryOnly: true }), sendArguments(fixture, "send-corrupt-1")]) {
        const unreadable = await call(session, "send_message", args);
        expect(unreadable).toMatchObject({ ok: false, code: "outcome_unknown", retryable: false, details: { outcome: "unknown", evidence: "mcp-receipt-unreadable", nextAction: "original-key-lookup" } });
        expect(String(unreadable.error)).toContain("could not be read");
        expect(JSON.stringify(unreadable)).not.toContain(operationId);
      }
    }
    expect(fixture.effects()).toHaveLength(2);
    expect(fixture.responses().filter((response) => response.pathname === "/api/conversation-host")).toHaveLength(1);
    expect(fixture.responses().filter((response) => response.pathname === "/api/spawn")).toHaveLength(1);
  } finally {
    await owner.close();
    await other.close();
    await host.stop();
  }
}, 40_000);

for (const tool of ["send_message", "spawn_agent"] as const) {
  test(`${tool}: proxy errors after actual effect recover the original identity across process restart`, async () => {
    const fixture = await causalFixture("llv-1490-proxy-");
    let host = await fixture.startHost();
    let mcp = await fixture.mcp();
    try {
      // Cover timeout, throttling, nonstandard client/proxy and server errors,
      // with both unreadable and valid JSON bodies after actual acceptance.
      for (const status of [400, 408, 425, 429, 499, 500, 502, 503, 504]) {
        for (const lostJson of [false, true]) {
          const key = `proxy-${status}-${lostJson}`;
          const args = tool === "send_message" ? sendArguments(fixture, key) : spawnArguments(fixture, key);
          // Force the deferred writer ordering that formerly raced the proxy.
          fixture.control({ lostStatus: status, lostJson, ...(tool === "spawn_agent" ? { spawnEffectDelayMs: 150 } : {}) });
          const before = fixture.effects().length;
          const result = await call(mcp, tool, args);
          expect(fixture.effects()).toHaveLength(before + 1);
          const effect = fixture.effects().at(-1)!;
          const ids = tool === "send_message"
            ? { operationId: effect.operationId }
            : { launchId: effect.launchId, conversationId: effect.conversationId };
          expect(result).toMatchObject({ ok: true, recovered: true, ...ids });
          expect(result.nextAction).not.toBe("new-request-permitted");
          await mcp.close();
          await host.kill();
          fixture.control({ mode: "respond" });
          host = await fixture.startHost();
          mcp = await fixture.mcp();
          for (const recoveryOnly of [true, false]) {
            expect(await call(mcp, tool, { ...args, recoveryOnly })).toMatchObject({ ok: true, ...ids });
          }
          expect(fixture.effects()).toHaveLength(before + 1);
          if (tool === "spawn_agent") {
            const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", key));
            expect(receipts).toHaveLength(1);
            expect(receipts[0]).toMatchObject({ conversationId: effect.conversationId });
          }
        }
      }
    } finally {
      await mcp.close();
      await host.stop();
    }
  }, 120_000);
}

test("path-only send: late registration after binding, lost response, and restart retain one delivery", async () => {
  const fixture = await causalFixture("llv-1490-path-");
  let host = await fixture.startHost();
  let mcp = await fixture.mcp();
  const transcriptPath = path.join(fixture.sandbox, "late-recipient.jsonl");
  const args = { clientRequestId: "late-path", transcriptPath, text: "late registered recipient" };
  try {
    expect(fixture.registry.conversationForPath(transcriptPath)).toBeNull();
    fixture.control({ mode: "hold-before", lostStatus: 408 });
    const original = call(mcp, "send_message", args);
    await fixture.marker("reached");
    // HTTP has received the already-bound request but has not handled it yet.
    fixture.registry.recordConversationContinuityPath(fixture.recipient.conversationId as `conversation_${string}`, transcriptPath);
    fixture.release();
    // The fixture replaces the accepted response with an unreadable 408.
    const result = await original;
    expect(result).toMatchObject({ ok: true, recovered: true, outcome: "settled" });
    await mcp.close();
    await host.kill();
    fixture.control({ mode: "respond" });
    host = await fixture.startHost();
    mcp = await fixture.mcp();
    const recovered = await call(mcp, "send_message", { ...args, recoveryOnly: true });
    expect(recovered).toMatchObject({ ok: true, outcome: "settled", operationId: fixture.effects()[0]!.operationId });
    expect(fixture.effects()).toHaveLength(1);
  } finally {
    await mcp.close();
    await host.stop();
  }
}, 40_000);


for (const { tool, idBearingError } of (["send_message", "spawn_agent"] as const)
  .flatMap((tool) => [false, true].map((idBearingError) => ({ tool, idBearingError })))) {
  test(`${tool}: ${idBearingError ? "ID-bearing error" : "incomplete successful JSON"} recovers admission before execution and across restart`, async () => {
    const fixture = await causalFixture("llv-1490-incomplete-");
    let host = await fixture.startHost();
    let mcp = await fixture.mcp();
    try {
      const answers = tool === "send_message"
        ? [{}, { ok: true }, { outcome: "delivered" }, { operationId: "op_incomplete" },
          { operationId: "op_incomplete", outcome: "delivered", receipt: { operationId: "op_other", status: "queued" } }]
        : [{}, { ok: true }, { state: "settled" }, { launchId: "launch_incomplete" },
          { launchId: "launch_incomplete", conversationId: "conversation_incomplete", state: "starting", initialMessage: "delivered" }];
      for (const [index, replacedAnswer] of (idBearingError ? [{}] : answers).entries()) {
        fixture.resetMarkers();
        fixture.control(idBearingError
          ? { admission: "hold-effect", mode: "hold", lateVerdict: { status: 503 } }
          : { admission: "hold-effect", replacedAnswer });
        const key = `incomplete-${index}`;
        const args = tool === "send_message" ? sendArguments(fixture, key) : spawnArguments(fixture, key);
        const before = fixture.effects().length;
        const original = call(mcp, tool, args);
        await fixture.marker("admitted");
        await fixture.marker("accepted");
        if (idBearingError) fixture.release();
        const result = await original;
        expect(fixture.effects()).toHaveLength(before);
        expect(result).toMatchObject({ ok: true, recovered: true, nextAction: "original-key-lookup" });
        expect(["accepted", "in-flight"]).toContain(String(result.outcome));
        const actual = JSON.parse(fixture.responses().at(-1)!.body);
        const ids = tool === "send_message"
          ? { operationId: actual.operationId }
          : { launchId: actual.launchId, conversationId: actual.conversationId };
        expect(result).toMatchObject(ids);
        expect(Object.values(ids).every((id) => typeof id === "string" && id.length > 0)).toBe(true);
        await mcp.close();
        mcp = await fixture.mcp();
        for (const recoveryOnly of [true, false]) {
          const replay = await call(mcp, tool, { ...args, recoveryOnly });
          expect(replay).toMatchObject({ ok: true, recovered: true, ...ids });
          expect(["accepted", "in-flight"]).toContain(String(replay.outcome));
        }
        expect(fixture.effects()).toHaveLength(before);
        fixture.execute();
        const deadline = Date.now() + 10_000;
        while (fixture.effects().length === before) {
          if (Date.now() > deadline) throw new Error("the admitted operation never executed");
          await Bun.sleep(5);
        }
        expect(fixture.effects()).toHaveLength(before + 1);
        expect(fixture.effects().at(-1)).toMatchObject(ids);
        await mcp.close();
        await host.kill();
        fixture.control({ mode: "respond" });
        host = await fixture.startHost();
        mcp = await fixture.mcp();
        for (const recoveryOnly of [true, false]) {
          const replay = await call(mcp, tool, { ...args, recoveryOnly });
          expect(replay).toMatchObject({ ok: true, ...ids });
          if (tool === "send_message") expect(replay).toMatchObject({ outcome: "settled", state: "delivered" });
        }
        expect(fixture.effects()).toHaveLength(before + 1);
        if (tool === "spawn_agent") {
          const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", key));
          expect(receipts).toHaveLength(1);
          expect(receipts[0]).toMatchObject(ids);
        } else {
          const deliveries = Object.values(fixture.registryFile().heldDeliveries).filter((delivery) => delivery.clientMessageId === downstream("send_message", key));
          expect(deliveries).toHaveLength(1);
        }
      }
    } finally {
      await mcp.close();
      await host.stop();
    }
  }, 120_000);
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  test(`${tool}: constructed downstream keys cannot alias another caller and payload across restart`, async () => {
    const fixture = await causalFixture("llv-1490-key-collision-");
    let host = await fixture.startHost();
    let owner = await fixture.mcp();
    let other = await fixture.mcp({ caller: "other" });
    try {
      fixture.control({ mode: "respond" });
      const longKey = "collision-original-key-".repeat(20);
      const oldGenerated = tool === "send_message"
        ? `mcp_send_${crypto.createHash("sha256").update(longKey).digest("hex").slice(0, 32)}`
        : `mcp_${crypto.createHash("sha256").update(longKey).digest("hex").slice(0, 24)}`;
      const argumentsFor = (key: string, payload: string) => tool === "send_message"
        ? sendArguments(fixture, key, { text: payload })
        : spawnArguments(fixture, key, { prompt: payload });
      const originalArgs = argumentsFor(longKey, "original payload");
      const first = await call(owner, tool, originalArgs);
      const id = tool === "send_message" ? "operationId" : "launchId";
      expect(first.ok).toBe(true);
      const attempts: { args: Record<string, unknown>; result: Record<string, unknown> }[] = [];
      for (const key of [oldGenerated, downstream(tool, longKey)]) {
        const args = argumentsFor(key, `different payload ${key}`);
        const result = await call(other, tool, args);
        expect(result.ok).toBe(true);
        expect(result[id]).not.toBe(first[id]);
        expect(JSON.stringify(result)).not.toContain(String(first[id]));
        attempts.push({ args, result });
      }
      expect(fixture.effects()).toHaveLength(3);
      await owner.close();
      await other.close();
      await host.kill();
      host = await fixture.startHost();
      owner = await fixture.mcp();
      other = await fixture.mcp({ caller: "other" });
      for (const { args, result } of attempts) {
        for (const recoveryOnly of [true, false]) {
          const recovered = await call(other, tool, { ...args, recoveryOnly });
          expect(recovered).toMatchObject({ ok: true, [id]: result[id] });
          expect(JSON.stringify(recovered)).not.toContain(String(first[id]));
        }
      }
      expect(await call(owner, tool, { ...originalArgs, recoveryOnly: true })).toMatchObject({ ok: true, [id]: first[id] });
      expect(fixture.effects()).toHaveLength(3);
      expect(fixture.responses()).toHaveLength(3);
    } finally {
      await owner.close();
      await other.close();
      await host.stop();
    }
  }, 40_000);
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  for (const loss of ["timeout", "reset"] as const) {
    test(`${tool}: terminal recovery survives a delayed ${loss}, missing downstream evidence and restart`, async () => {
      const fixture = await causalFixture("llv-1490-terminal-loss-");
      let host = await fixture.startHost();
      let original = await fixture.mcp();
      const observer = await fixture.mcp();
      try {
        fixture.control({ mode: "hold", lateUnreadableStatus: 408, settleWriter: true });
        const args = tool === "send_message" ? sendArguments(fixture, "terminal-loss") : spawnArguments(fixture, "terminal-loss");
        const held = call(original, tool, args);
        await fixture.marker("accepted");
        const recovered = await call(observer, tool, { ...args, recoveryOnly: true });
        const effect = fixture.effects()[0]!;
        const ids = tool === "send_message"
          ? { operationId: effect.operationId }
          : { launchId: effect.launchId, conversationId: effect.conversationId };
        expect(recovered).toMatchObject({ ok: true, outcome: "settled", ...ids });
        // Remove only the fixture operation evidence. Caller authority and the
        // readable MCP receipt remain intact, as in the independent probe.
        removeDownstreamEvidence(fixture, tool, effect);
        if (loss === "reset") await host.kill();
        else fixture.release();
        expect(await held).toMatchObject(loss === "reset"
          ? { ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } }
          : { ok: true, outcome: "settled", ...ids });
        expect(fixture.effects()).toHaveLength(1);
        await original.close();
        if (loss !== "reset") await host.kill();
        fixture.control({ mode: "respond" });
        host = await fixture.startHost();
        original = await fixture.mcp();
        for (const recoveryOnly of [true, false]) expect(await call(original, tool, { ...args, recoveryOnly })).toMatchObject({ ok: true, outcome: "settled", ...ids });
        expect(fixture.effects()).toHaveLength(1);
        expect(fixture.responses()).toHaveLength(1);
      } finally {
        await original.close();
        await observer.close();
        await host.stop();
      }
    }, 40_000);
  }
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  test(`${tool}: a persisted colliding key never discloses contradictory downstream evidence`, async () => {
    const fixture = await causalFixture("llv-1490-persisted-collision-");
    let host = await fixture.startHost();
    const owner = await fixture.mcp();
    let other = await fixture.mcp({ caller: "other" });
    try {
      const makeArgs = (key: string, payload: string) => tool === "send_message"
        ? sendArguments(fixture, key, { text: payload }) : spawnArguments(fixture, key, { prompt: payload });
      const first = await call(owner, tool, makeArgs("persisted-original", "first payload"));
      expect(first.ok).toBe(true);
      fixture.control({ mode: "hold-before" });
      const args = makeArgs("persisted-other", "another payload");
      const pending = call(other, tool, args);
      await fixture.marker("reached");
      await host.kill();
      expect(await pending).toMatchObject({ ok: false, code: "outcome_unknown" });
      await other.close();
      // Model an open claim written by the old passthrough/hash mapping.
      // Its authenticated caller and argument digest remain those of B.
      const database = new Database(path.join(fixture.state, "mcp-receipts.sqlite"), { strict: true });
      const readBinding = (key: string) => JSON.parse((database.query("SELECT binding_json FROM mcp_receipts WHERE receipt_key = ?").get(`${tool}:${key}`) as { binding_json: string }).binding_json);
      const oldKey = readBinding("persisted-original").downstreamKey;
      const binding = readBinding("persisted-other");
      binding.downstreamKey = oldKey;
      database.query("UPDATE mcp_receipts SET binding_json = ? WHERE receipt_key = ?").run(JSON.stringify(binding), `${tool}:persisted-other`);
      database.close();
      fixture.control({ mode: "respond" });
      host = await fixture.startHost();
      other = await fixture.mcp({ caller: "other" });
      for (const recoveryOnly of [true, false]) {
        const result = await call(other, tool, { ...args, recoveryOnly });
        expect(result).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: tool === "spawn_agent" ? "correct-request" : "original-key-lookup" } });
        const id = tool === "send_message" ? first.operationId : first.launchId;
        expect(JSON.stringify(result)).not.toContain(String(id));
      }
      expect(fixture.effects()).toHaveLength(1);
      expect(fixture.responses()).toHaveLength(1);
      const reopened = new Database(path.join(fixture.state, "mcp-receipts.sqlite"), { strict: true });
      const row = reopened.query("SELECT binding_json, result_json FROM mcp_receipts WHERE receipt_key = ?").get(`${tool}:persisted-other`) as { binding_json: string; result_json: string | null };
      expect(JSON.parse(row.binding_json).downstreamKey).toBe(oldKey);
      expect(row.result_json).toBeNull();
      reopened.close();
    } finally {
      await owner.close();
      await other.close();
      await host.stop();
    }
  }, 40_000);
}

for (const tool of ["send_message", "spawn_agent"] as const) {
  test(`${tool}: queued ordinary replay and terminal recovery both survive downstream loss and process restart`, async () => {
    const fixture = await causalFixture("llv-1490-accepted-terminal-");
    let host = await fixture.startHost();
    let mcp = await fixture.mcp();
    try {
      fixture.control({ mode: "respond", admission: "hold-effect", settleWriter: true });
      const args = tool === "send_message" ? sendArguments(fixture, "accepted-terminal") : spawnArguments(fixture, "accepted-terminal");
      const accepted = await call(mcp, tool, args);
      expect(accepted.ok).toBe(true);
      expect(accepted.settled).not.toBe(true);
      expect(fixture.effects()).toHaveLength(0);
      fixture.execute();
      // Poll the durable settlement barrier, not a widened delay: the effect
      // and its terminal record are both required before the recovery read.
      const deadline = Date.now() + 10_000;
      while (true) {
        const file = fixture.registryFile();
        const terminal = tool === "send_message"
          ? Object.values(file.heldDeliveries).some((delivery) => delivery.state === "delivered")
          : Object.values(file.receipts).some((receipt) => receipt.launchId === accepted.launchId && receipt.state === "completed");
        if (terminal) break;
        if (Date.now() > deadline) throw new Error(`terminal effect barrier never reached: ${JSON.stringify({ accepted, effects: fixture.effects(), receipts: Object.values(file.receipts).map(({ launchId, state }) => ({ launchId, state })) })}`);
        await Bun.sleep(5);
      }
      expect(fixture.effects()).toHaveLength(1);
      const terminal = await call(mcp, tool, { ...args, recoveryOnly: true });
      const effect = fixture.effects()[0]!;
      const ids = tool === "send_message" ? { operationId: effect.operationId }
        : { launchId: effect.launchId, conversationId: effect.conversationId };
      expect(terminal).toMatchObject({ ok: true, outcome: "settled", ...ids });
      const disposition = tool === "send_message" ? { state: terminal.state, resend: terminal.resend, duplicateRisk: terminal.duplicateRisk }
        : { state: terminal.state, launched: terminal.launched };
      expect(await call(mcp, tool, args)).toEqual({ ...(tool === "spawn_agent" ? terminal : accepted), replayed: true });
      await mcp.close();
      await host.kill();
      removeDownstreamEvidence(fixture, tool, effect);
      fixture.control({ mode: "respond" });
      host = await fixture.startHost();
      mcp = await fixture.mcp();
      expect(await call(mcp, tool, { ...args, recoveryOnly: true })).toMatchObject({
        ok: true, outcome: "settled", evidence: "mcp-receipt", ...ids, ...disposition,
      });
      expect(await call(mcp, tool, args)).toEqual({ ...(tool === "spawn_agent" ? terminal : accepted), replayed: true });
      expect(fixture.effects()).toHaveLength(1);
      expect(fixture.responses()).toHaveLength(1);
    } finally {
      await mcp.close();
      await host.stop();
    }
  }, 40_000);
}


/* A native Claude-shaped parent writes its own kernel-bound record and runs
   the packaged stdio server. No installed CLI or external session is used. */
async function nativeSession(fixture: CausalFixture, sessionId: string, extra: Record<string, string> = {}, approve = true) {
  const home = fixture.environment.LLV_CLAUDE_HOME!;
  const transcript = path.join(home, "projects", "native", `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "");
  const profile = emptyLaunchProfile({ cwd: fixture.sandbox, role: "worker" });
  fixture.registry.reconcileConversations([{ engine: "claude", path: transcript,
    accountId: "main", launchProfile: profile, observedAt: new Date().toISOString(),
    turn: { state: "idle", source: "assistant", terminalAt: null } }]);
  const conversation = Object.values(fixture.registryFile().conversations).find((row) => row.generations.some((generation) => generation.id === sessionId))!;
  expect(conversation).toBeDefined();
  expect(Object.values(fixture.registryFile().entries).filter((entry) => entry.artifactPath === transcript)).toHaveLength(0);
  const executable = path.join(fixture.sandbox, "claude");
  if (!fs.existsSync(executable)) fs.symlinkSync(process.execPath, executable);
  const launcher = path.join(fixture.sandbox, "native-parent.ts");
  fs.writeFileSync(launcher, `
    import fs from "node:fs";
    import path from "node:path";
    const home = process.env.CLAUDE_CONFIG_DIR;
    const token = fs.readFileSync('/proc/self/stat', 'utf8').split(')').slice(1).join(')').trim().split(/\\s+/)[19];
    fs.mkdirSync(path.join(home, 'sessions'), {recursive: true});
    const file = path.join(home, 'sessions', process.pid + '.json');
    fs.writeFileSync(file, JSON.stringify({pid:process.pid, sessionId:process.argv[2], kind:'interactive', procStart:token,
      pidDomain:'linux:' + fs.readFileSync('/etc/machine-id','utf8').trim() + ':' + fs.readlinkSync('/proc/self/ns/pid'), startedAt:Date.now()}));
    fs.writeFileSync(process.argv[3], file);
    const started = Bun.spawn([process.execPath, process.argv[4], '--native-caller-hook'], {stdin:'pipe',stdout:'ignore',stderr:'ignore'});
    started.stdin.write(JSON.stringify({hook_event_name:'SessionStart',session_id:process.argv[2],transcript_path:process.argv[5]})); started.stdin.end();
    if (await started.exited !== 0) process.exit(1);
    let processing = false;
    setInterval(async () => {
      const request = file + '.hook-request'; const response = file + '.hook-response';
      if (processing || !fs.existsSync(request)) return; processing = true;
      const publish = body => {
        const partial = response + '.partial';
        fs.writeFileSync(partial, body); fs.renameSync(partial, response);
      };
      try {
        const payload = JSON.parse(fs.readFileSync(request, 'utf8')); fs.unlinkSync(request);
        const sid = fs.existsSync(file + '.current-session') ? fs.readFileSync(file + '.current-session', 'utf8') : process.argv[2];
        const hook = Bun.spawn([process.execPath, process.argv[4], '--native-caller-hook'], { stdin:'pipe', stdout:'pipe', stderr:'pipe' });
        hook.stdin.write(JSON.stringify({ session_id:sid, transcript_path:path.join(home,'projects','native',sid+'.jsonl'), hook_event_name:'PreToolUse', ...payload })); hook.stdin.end();
        const answer = await new Response(hook.stdout).text(); const exit = await hook.exited;
        publish(answer || JSON.stringify({exit}));
      } catch { publish('{}'); } finally { processing = false; }
    }, 5);
    const child = Bun.spawn([process.execPath, process.argv[4]], {stdin:'inherit', stdout:'inherit', stderr:'inherit'});
    const code = await child.exited;
    fs.rmSync(file, {force:true});
    process.exit(code);
  `);
  const pointer = path.join(fixture.sandbox, `native-${sessionId}.pointer`);
  const transport = new OwnedStdioClientTransport({ command: executable,
    args: [launcher, sessionId, pointer, path.join(process.cwd(), "bin", "mcp-server.mjs"), transcript], cwd: fixture.sandbox,
    env: { ...fixture.environment, CLAUDE_CONFIG_DIR: home,
      LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${Number(fs.readFileSync(path.join(fixture.sandbox, "host.port"), "utf8"))}`, ...extra }, stderr: "pipe" });
  let stderr = ""; transport.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const client = new Client({ name: "native-caller-proof", version: "1" });
  try { await client.connect(transport); } catch (error) { await transport.close(); throw new Error(`${error}: ${stderr}`); }
  const session: McpSession = { client, transport, stderr: () => stderr, close: async () => { await client.close(); await transport.close(); } };
  const recordFile = fs.readFileSync(pointer, "utf8");
  const hookEvent = async (payload: Record<string, unknown>) => {
    const response = `${recordFile}.hook-response`;
    fs.rmSync(response, { force: true });
    fs.writeFileSync(`${recordFile}.hook-request`, JSON.stringify(payload));
    const until = Date.now() + 10_000;
    while (!fs.existsSync(response)) { if (Date.now() > until) throw new Error("native hook did not answer"); await Bun.sleep(5); }
    return JSON.parse(fs.readFileSync(response, "utf8"));
  };
  session.nativeHook = async (tool, args) => {
    const output = await hookEvent({ tool_name: `mcp__viewer__${tool}`, tool_input: args });
    const proof = output.hookSpecificOutput?.updatedInput?.nativeCallerProof;
    if (typeof proof !== "string") throw new Error("native hook refused fixture input");
    return proof;
  };
  if (extra.LLV_SPAWN_CAPABILITY !== undefined) delete session.nativeHook;
  if (approve) {
    try { await approveNative(fixture, session); } catch (error) { await session.close(); throw error; }
  }
  return { session, conversationId: conversation.id, recordFile: fs.readFileSync(pointer, "utf8"),
    lifecycle: async (source: string) => { expect(await hookEvent({ hook_event_name: "SessionStart", source })).toEqual({ exit: 0 }); } };
}

async function decideNative(fixture: CausalFixture, option: number, authenticated = true, pairedOwner = false): Promise<void> {
  const child = ownFixtureChild(Bun.spawn([process.execPath, "-e", `
    const { loadSeatRounds } = await import('./src/lib/prototypeReview/seatRounds');
    const { nativeAssociationCurrent } = await import('./src/lib/attention/nativeCallerSources');
    const { decisionsPOST } = await import('./src/lib/prototypeReview/http');
    const { decidePrototype } = await import('./src/lib/prototypeReview/decision');
    const { NextRequest } = await import('next/server');
    const { teamStore } = await import('./src/lib/team/store');
    const { claimInstall } = await import('./src/lib/team/members');
    const { MEMBER_COOKIE, mintSession } = await import('./src/lib/team/sessions');
    const { destinationRelay } = await import('./src/lib/externalRelay/ownerDestination.fixture');
    const { updateRelayStore } = await import('./src/lib/externalRelay/store');
    let cookie;
    if (process.argv[2] === 'true' && process.argv[3] !== 'true') {
      const store = teamStore();
      const device = {surface:'desktop',browser:'chrome'};
      const owner = store.members().find(member => member.role === 'owner' && member.status === 'active') ?? claimInstall(store, 'Owner', device).member;
      store.updateMember({...owner,telegram:{userId:'41',username:null,firstName:null,linkedAt:new Date().toISOString()}});
      updateRelayStore(store => ({...store,relays:[destinationRelay()]}));
      cookie = mintSession(store, owner.id, 'telegram', device).value;
    }
    const rounds = loadSeatRounds().filter(round => round.nativeAssociation && (Number(process.argv[1]) === 0 || nativeAssociationCurrent(round.nativeAssociation)));
    if (!rounds.length) throw new Error('no association approval request');
    for (const round of rounds) {
      const body = { project:round.project, reviewId:round.id, chosen:[], comment:'',
        answers:round.questions.map(q => ({questionId:q.id,options:[Number(process.argv[1])]})) };
      if (process.argv[3] === 'true') {
        decidePrototype({kind:'operator-in-process',authorize:()=>{}}, null, body);
        continue;
      }
      const response = await decisionsPOST(new NextRequest('http://localhost/api/projects/decisions', {
        method:'POST', headers:{host:'localhost','content-type':'application/json', ...(cookie ? {cookie:MEMBER_COOKIE+'='+cookie} : {})},
        body:JSON.stringify(body)
      }));
      if (response.status !== (cookie ? 200 : 403)) throw new Error('unexpected status '+response.status+': '+await response.text());
    }
  `, String(option), String(authenticated), String(pairedOwner)], { cwd: process.cwd(), env: fixture.environment, stdout: "pipe", stderr: "pipe" }));
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited, stderr).toBe(0);
}

async function approveNative(fixture: CausalFixture, session: McpSession): Promise<void> {
  const refused = await call(session, "spawn_agent", { ...spawnArguments(fixture, "native-approval-probe"), recoveryOnly: true });
  expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
  expect(refused.error).toContain("approval-waiting");
  expect(refused.error).toContain("Waiting for you");
  const receiptFile = path.join(fixture.state, "mcp-receipts.sqlite");
  if (fs.existsSync(receiptFile)) {
    const db = new Database(receiptFile, { readonly: true });
    try { expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM mcp_receipts WHERE receipt_key LIKE '%native-approval-probe%'").get()?.count).toBe(0); }
    finally { db.close(); }
  }
  await decideNative(fixture, 1);
}

// Deterministic synthetic UUIDs, assembled to avoid publishing apparent session identifiers.
const NATIVE_A = ["aaaaaaaa", "aaaa", "4aaa", "8aaa", "aaaaaaaaaaaa"].join("-");
const NATIVE_B = ["bbbbbbbb", "bbbb", "4bbb", "8bbb", "bbbbbbbbbbbb"].join("-");

describe.skipIf(process.platform !== "linux")("native caller admission (#2827)", () => {
  test("REGRESSION #2827: a scanned external session with no host can mutate and recover", async () => {
    const fixture = await causalFixture("llv-native-regression-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A, {}, false);
    try {
      const args = spawnArguments(fixture, "native-regression");
      await approveNative(fixture, native.session);
      const result = await call(native.session, "spawn_agent", args);
      expect(result).toMatchObject({ ok: true });
      expect(await call(native.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, launchId: result.launchId, replayed: true });
      expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
    } finally { await native.session.close(); await host.stop(); }
  }, 30_000);

  test("presence updates and compact preserve approval for mutations and original-key recovery", async () => {
    const fixture = await causalFixture("llv-native-lifetime-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A, {}, false);
    try {
      const args = spawnArguments(fixture, "native-lifetime");
      const pending = await call(native.session, "spawn_agent", args);
      expect(pending.error).toContain("approval-waiting");
      const record = JSON.parse(fs.readFileSync(native.recordFile, "utf8"));
      const presence = (status: string) => fs.writeFileSync(native.recordFile, JSON.stringify({ ...record, status, statusUpdatedAt: Date.now(), updatedAt: Date.now() }));
      presence("idle");
      await decideNative(fixture, 1);
      presence("busy");
      const accepted = await call(native.session, "spawn_agent", args);
      expect(accepted).toMatchObject({ ok: true });
      for (const status of ["waiting", "idle", "busy"]) {
        presence(status);
        await native.lifecycle("compact");
        expect(await call(native.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, replayed: true, launchId: accepted.launchId });
      }
      expect(await call(native.session, "send_message", sendArguments(fixture, "native-after-compact"))).toMatchObject({ ok: true });
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
      for (const source of ["startup", "clear"]) {
        await native.lifecycle(source);
        const refused = await call(native.session, "spawn_agent", { ...args, recoveryOnly: true });
        expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
        expect(refused.error).toContain("approval-waiting");
        expect(JSON.stringify(refused)).not.toContain(String(accepted.launchId));
        await decideNative(fixture, 1);
        expect(await call(native.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, replayed: true, launchId: accepted.launchId });
      }
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
    } finally { await native.session.close(); await host.stop(); }
  }, 40_000);

  test("an admitted external session launches, loses the response and recovers under the same key", async () => {
    const fixture = await causalFixture("llv-native-spawn-");
    let host = await fixture.startHost();
    let native = await nativeSession(fixture, NATIVE_A);
    const conversationId = native.conversationId;
    const args = spawnArguments(fixture, "native-lost-spawn");
    try {
      fixture.control({ mode: "lose" });
      let answer: Awaited<ReturnType<typeof call>> | undefined;
      const original = call(native.session, "spawn_agent", args).then((result) => { answer = result; return result; });
      const deadline = Date.now() + 10_000;
      while (!answer && !fixture.effects().some((effect) => effect.kind === "writer") && Date.now() < deadline) await Bun.sleep(5);
      // Base returns caller_unidentified before dispatch; no pending barrier is left on failure.
      if (answer) expect(answer).toMatchObject({ ok: true });
      await fixture.marker("accepted");
      const writers = fixture.effects().filter((effect) => effect.kind === "writer");
      expect(writers).toHaveLength(1);
      await host.kill();
      expect(await original).toMatchObject({ ok: false, code: "outcome_unknown", details: { nextAction: "original-key-lookup" } });
      fixture.control({ mode: "respond" }); host = await fixture.startHost();
      expect(await call(native.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, replayed: true, launchId: writers[0]!.launchId });
      const record = JSON.parse(fs.readFileSync(native.recordFile, "utf8"));
      await native.session.close();
      native = await nativeSession(fixture, NATIVE_A);
      expect(JSON.parse(fs.readFileSync(native.recordFile, "utf8")).pid).not.toBe(record.pid);
      expect(await call(native.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, replayed: true, launchId: writers[0]!.launchId });
      const db = new Database(path.join(fixture.state, "mcp-receipts.sqlite"), { readonly: true });
      try {
        const rows = db.query<{ binding_json: string }, []>("SELECT binding_json FROM mcp_receipts WHERE binding_json IS NOT NULL").all();
        expect(rows).toHaveLength(1);
        expect(JSON.parse(rows[0]!.binding_json).caller).toMatchObject({ kind: "worker", conversationId });
      } finally { db.close(); }
      const receipts = Object.values(fixture.registryFile().receipts).filter((receipt) => receipt.clientAttemptId === downstream("spawn_agent", "native-lost-spawn"));
      expect(receipts).toHaveLength(1); expect(receipts[0]!.launcher ?? null).toBeNull();
      expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
    } finally { await native.session.close(); await host.stop(); }
  }, 40_000);

  test("send_message is attributed to the native caller and caller arguments cannot replace it", async () => {
    const fixture = await causalFixture("llv-native-send-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A);
    try {
      fixture.control({ mode: "respond", sendEffect: "deliver" });
      expect(await call(native.session, "send_message", sendArguments(fixture, "native-send", { callerConversationId: "conversation_spoof", callerProject: "spoof" }))).toMatchObject({ ok: true });
      expect(fixture.effects().find((effect) => effect.kind === "recipient")?.origin).toMatchObject({ kind: "agent", conversationId: native.conversationId });
    } finally { await native.session.close(); await host.stop(); }
  }, 30_000);

  test("another native session cannot read or reuse the key and a vanished record cannot recover", async () => {
    const fixture = await causalFixture("llv-native-replay-"); const host = await fixture.startHost();
    const owner = await nativeSession(fixture, NATIVE_A); const other = await nativeSession(fixture, NATIVE_B);
    const args = spawnArguments(fixture, "native-private-key");
    try {
      fixture.control({ mode: "respond" });
      const accepted = await call(owner.session, "spawn_agent", args); expect(accepted.ok).toBe(true);
      for (const recoveryOnly of [true, false]) {
        const refused = await call(other.session, "spawn_agent", { ...args, recoveryOnly });
        expect(refused).toMatchObject({ ok: false, code: "recovery_not_permitted" });
        expect(JSON.stringify(refused)).not.toContain(String(accepted.launchId));
      }
      fs.unlinkSync(owner.recordFile);
      const refused = await call(owner.session, "spawn_agent", { ...args, recoveryOnly: true });
      expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
      expect(JSON.stringify(refused)).not.toContain(String(accepted.launchId));
      expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
    } finally { await owner.session.close(); await other.session.close(); await host.stop(); }
  }, 30_000);

  test("same-user sibling forging an ended session cannot recover its receipt", async () => {
    const fixture = await causalFixture("llv-native-forgery-"); const host = await fixture.startHost();
    const owner = await nativeSession(fixture, NATIVE_A);
    const other = await nativeSession(fixture, NATIVE_B, {}, false);
    try {
      const args = spawnArguments(fixture, "native-forgery");
      const accepted = await call(owner.session, "spawn_agent", args); expect(accepted.ok).toBe(true);
      await owner.session.close();
      const record = JSON.parse(fs.readFileSync(other.recordFile, "utf8"));
      fs.writeFileSync(other.recordFile, JSON.stringify({ ...record, sessionId: NATIVE_A }));
      for (const recoveryOnly of [true, false]) {
        const result = await call(other.session, "spawn_agent", { ...args, recoveryOnly });
        expect(result).toMatchObject({ ok: false, code: "caller_unidentified" });
        expect(result.error).toContain("session-proof-unavailable");
        expect(JSON.stringify(result)).not.toContain(String(accepted.launchId));
      }
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
      const continuation = await nativeSession(fixture, NATIVE_A);
      try { expect(await call(continuation.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, launchId: accepted.launchId, replayed: true }); }
      finally { await continuation.session.close(); }
      fs.writeFileSync(other.recordFile, JSON.stringify(record));
      await approveNative(fixture, other.session);
      expect(await call(other.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: false, code: "recovery_not_permitted" });
      // Approval of B's own generation cannot be used to impersonate A either.
      fs.writeFileSync(other.recordFile, JSON.stringify({ ...record, sessionId: NATIVE_A }));
      const forgedAfterApproval = await call(other.session, "spawn_agent", { ...args, recoveryOnly: true });
      expect(forgedAfterApproval).toMatchObject({ ok: false, code: "caller_unidentified" });
      expect(JSON.stringify(forgedAfterApproval)).not.toContain(String(accepted.launchId));
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
    } finally { await owner.session.close(); await other.session.close(); await host.stop(); }
  }, 40_000);

  test("forged PID and hook metadata cannot self-approve takeover of an ended session's receipt", async () => {
    const fixture = await causalFixture("llv-native-self-approval-"); const host = await fixture.startHost();
    const owner = await nativeSession(fixture, NATIVE_A, {}, false);
    const other = await nativeSession(fixture, NATIVE_B, {}, false);
    try {
      const args = spawnArguments(fixture, "native-self-approval");
      expect(await call(owner.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: false, code: "caller_unidentified" });
      // Trusted owner approval keeps this installation solo; B presents no cookie.
      await decideNative(fixture, 1, true, true);
      const accepted = await call(owner.session, "spawn_agent", args); expect(accepted.ok).toBe(true);
      await owner.session.close();
      const record = JSON.parse(fs.readFileSync(other.recordFile, "utf8"));
      fs.writeFileSync(other.recordFile, JSON.stringify({ ...record, sessionId: NATIVE_A }));
      // B keeps its real PID/start/domain and forges both hook stdin fields as A.
      fs.writeFileSync(`${other.recordFile}.current-session`, NATIVE_A);
      const request = await call(other.session, "spawn_agent", { ...args, recoveryOnly: true });
      expect(request).toMatchObject({ ok: false, code: "caller_unidentified" });
      expect(request.error).toContain("approval-waiting");
      await decideNative(fixture, 1, false);
      for (const recoveryOnly of [true, false]) {
        const refused = await call(other.session, "spawn_agent", { ...args, recoveryOnly });
        expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
        expect(refused.error).toContain("approval-waiting");
        expect(JSON.stringify(refused)).not.toContain(String(accepted.launchId));
      }
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
      await other.session.close();
      const continuation = await nativeSession(fixture, NATIVE_A);
      try { expect(await call(continuation.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, launchId: accepted.launchId, replayed: true }); }
      finally { await continuation.session.close(); }
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
    } finally { await owner.session.close(); await other.session.close(); await host.stop(); }
  }, 40_000);

  test("a session switch before the CLI record update refuses the old identity", async () => {
    const fixture = await causalFixture("llv-native-async-switch-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A);
    try {
      const args = spawnArguments(fixture, "native-before-switch");
      const accepted = await call(native.session, "spawn_agent", args); expect(accepted.ok).toBe(true);
      const recordBefore = fs.readFileSync(native.recordFile, "utf8");
      const transcript = path.join(fixture.environment.LLV_CLAUDE_HOME!, "projects", "native", `${NATIVE_B}.jsonl`);
      fs.writeFileSync(transcript, "");
      fixture.registry.reconcileConversations([{ engine: "claude", path: transcript, accountId: "main", launchProfile: emptyLaunchProfile({ cwd: fixture.sandbox, role: "worker" }), observedAt: new Date().toISOString(), turn: { state: "idle", source: "assistant", terminalAt: null } }]);
      fs.writeFileSync(`${native.recordFile}.current-session`, NATIVE_B);
      const refused = await call(native.session, "spawn_agent", { ...args, recoveryOnly: true });
      expect(fs.readFileSync(native.recordFile, "utf8")).toBe(recordBefore);
      expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
      expect(JSON.stringify(refused)).not.toContain(String(accepted.launchId));
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
    } finally { await native.session.close(); await host.stop(); }
  }, 30_000);

  for (const entry of ["bundle", "wrapper"] as const) test(`the native hook ${entry} stops after Claude owner death while input remains pending`, async () => {
    const sandbox = sandboxDir("llv-native-hook-owner-");
    const environment = isolatedEnvironment(sandbox);
    const ready = path.join(sandbox, "hook-ready.json");
    const preload = path.join(sandbox, "hold-hook-input.cjs");
    fs.writeFileSync(preload, `const fs = require('node:fs'); Object.defineProperty(process, 'stdin', { value: { async *[Symbol.asyncIterator]() { fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({pid:process.pid,parent:process.ppid})); await new Promise(() => {}); } } });`);
    const bundleDirectory = path.join(sandbox, "bundle");
    const builder = ownFixtureChild(Bun.spawn({ cmd: [process.execPath, path.join(process.cwd(), "scripts", "build-mcp.ts"), bundleDirectory],
      env: environment, stdin: "ignore", stdout: "ignore", stderr: "pipe" }));
    const buildErrors = new Response(builder.stderr).text();
    if (await builder.exited !== 0) throw new Error(await buildErrors);
    fs.symlinkSync(fs.realpathSync(path.join(process.cwd(), "node_modules")), path.join(bundleDirectory, "node_modules"), "dir");
    const bundled = path.join(bundleDirectory, "mcp-server.mjs");
    const command = entry === "bundle" ? ["--preload", preload, bundled] : [path.join(process.cwd(), "bin", "mcp-server.mjs")];
    if (entry === "wrapper") {
      // The managed bundle adds only an input barrier around the real entry.
      const release = path.join(environment.LLV_STATE_DIR!, "mcp-runtime", "releases", "hook-owner");
      fs.mkdirSync(path.join(release, "dist"), { recursive: true });
      const source = `import ${JSON.stringify(preload)}; await import(${JSON.stringify(bundled)});`;
      fs.writeFileSync(path.join(release, "dist", "mcp-server.mjs"), source);
      fs.writeFileSync(path.join(environment.LLV_STATE_DIR!, "viewer-release.json"), JSON.stringify({ image: "fixture", container: "fixture", endpoint: "http://127.0.0.1:1", revision: "a".repeat(40),
        mcpRuntime: { source: "managed", releaseId: "hook-owner", revision: "a".repeat(40), artifactDigest: crypto.createHash("sha256").update(source).digest("hex"), stagedAt: new Date().toISOString() } }));
    }
    const parentScript = path.join(sandbox, "native-owner.ts");
    fs.writeFileSync(parentScript, `const child = Bun.spawn([process.execPath, ...${JSON.stringify(command)}, '--native-caller-hook'], {stdin:'inherit',stdout:'ignore',stderr:'inherit'}); await child.exited;`);
    const executable = path.join(sandbox, "claude"); fs.symlinkSync(process.execPath, executable);
    const parent = ownFixtureChild(Bun.spawn([executable, parentScript], { cwd: process.cwd(), env: environment, stdin: "pipe", stdout: "ignore", stderr: "pipe" }));
    const parentErrors = new Response(parent.stderr).text();
    const descendants: { pid: number; startIdentity: string | null }[] = [];
    try {
      const until = Date.now() + 10_000;
      while (!fs.existsSync(ready)) {
        if (parent.exitCode !== null) throw new Error(`hook owner exited before its input barrier: ${await parentErrors}`);
        if (Date.now() > until) throw new Error("hook input barrier not reached");
        await Bun.sleep(10);
      }
      const child = JSON.parse(fs.readFileSync(ready, "utf8"));
      if (entry === "bundle") expect(child.parent).toBe(parent.pid);
      else { expect(procBackend.readPpid(child.parent)).toBe(parent.pid); descendants.push({ pid: child.parent, startIdentity: procBackend.processIdentity(child.parent) }); }
      descendants.push({ pid: child.pid, startIdentity: procBackend.processIdentity(child.pid) });
      parent.kill(9); await parent.exited;
      const deadline = Date.now() + 5_000;
      const alive = ({ pid, startIdentity }: { pid: number; startIdentity: string | null }) => startIdentity !== null && procBackend.processIdentity(pid) === startIdentity && !procBackend.processExited(pid);
      while (descendants.some(alive) && Date.now() < deadline) await Bun.sleep(10);
      expect(descendants.filter(alive)).toEqual([]);
    } finally {
      parent.stdin?.end(); if (parent.exitCode === null) parent.kill(9);
      for (const entry of descendants) if (entry.startIdentity && procBackend.processIdentity(entry.pid) === entry.startIdentity && !procBackend.processExited(entry.pid)) process.kill(entry.pid, "SIGKILL");
      await parent.exited;
    }
  }, 20_000);

  test("missing and replayed native hook proof cannot claim or recover a receipt", async () => {
    const fixture = await causalFixture("llv-native-hook-replay-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A);
    try {
      const args = spawnArguments(fixture, "native-proof-replay");
      const token = await native.session.nativeHook!("spawn_agent", args);
      const first = await native.session.client.callTool({ name: "spawn_agent", arguments: { ...args, nativeCallerProof: token } });
      const accepted = first.structuredContent as Record<string, unknown>; expect(accepted.ok).toBe(true);
      for (const [proof, recoveryOnly] of [[undefined, true], [token, false]] as const) {
        const result = await native.session.client.callTool({ name: "spawn_agent", arguments: { ...args, ...(recoveryOnly ? { recoveryOnly } : {}), ...(proof ? { nativeCallerProof: proof } : {}) } });
        const refused = result.structuredContent as Record<string, unknown>;
        expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
        expect(JSON.stringify(refused)).not.toContain(String(accepted.launchId));
      }
      expect(await call(native.session, "spawn_agent", { ...args, recoveryOnly: true })).toMatchObject({ ok: true, replayed: true, launchId: accepted.launchId });
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
    } finally { await native.session.close(); await host.stop(); }
  }, 30_000);

  test("revoked association refuses original-key recovery without disclosure", async () => {
    const fixture = await causalFixture("llv-native-revoked-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A);
    try {
      const args = spawnArguments(fixture, "native-revoked");
      const accepted = await call(native.session, "spawn_agent", args); expect(accepted.ok).toBe(true);
      await decideNative(fixture, 0);
      const refused = await call(native.session, "spawn_agent", { ...args, recoveryOnly: true });
      expect(refused).toMatchObject({ ok: false, code: "caller_unidentified" });
      expect(refused.error).toContain("approval-refused");
      expect(JSON.stringify(refused)).not.toContain(String(accepted.launchId));
      expect(fixture.effects().filter(effect => effect.kind === "writer")).toHaveLength(1);
    } finally { await native.session.close(); await host.stop(); }
  }, 30_000);

  test("two live native parents holding the same session are refused until one exits", async () => {
    const fixture = await causalFixture("llv-native-duplicate-"); const host = await fixture.startHost();
    const owner = await nativeSession(fixture, NATIVE_A); const duplicate = await nativeSession(fixture, NATIVE_A, {}, false);
    try {
      for (const native of [owner, duplicate]) {
        const result = await call(native.session, "spawn_agent", spawnArguments(fixture, "native-duplicate"));
        expect(result).toMatchObject({ ok: false, code: "caller_unidentified" });
        expect(result.error).toContain("session-held-twice");
      }
      expect(fixture.effects()).toHaveLength(0);
      await duplicate.session.close();
      // A leftover dead PID record has no authority over the surviving parent.
      const home = fixture.environment.LLV_CLAUDE_HOME!;
      fs.writeFileSync(path.join(home, "sessions", "99999998.json"), JSON.stringify({
        ...JSON.parse(fs.readFileSync(owner.recordFile, "utf8")), pid: 99999998,
      }));
      expect(await call(owner.session, "spawn_agent", spawnArguments(fixture, "native-duplicate"))).toMatchObject({ ok: true });
      expect(fixture.effects().filter((effect) => effect.kind === "writer")).toHaveLength(1);
    } finally { await owner.session.close(); await duplicate.session.close(); await host.stop(); }
  }, 30_000);

  test("stale records refuse mutations and dispatch nothing", async () => {
    const fixture = await causalFixture("llv-native-stale-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A);
    try {
      const record = JSON.parse(fs.readFileSync(native.recordFile, "utf8"));
      for (const [change, reason] of [[{ procStart: String(Number(record.procStart) + 1) }, "process-identity-mismatch"], [{ startedAt: 0 }, "record-predates-process"]] as const) {
        fs.writeFileSync(native.recordFile, JSON.stringify({ ...record, ...change }));
        for (const tool of ["spawn_agent", "send_message"] as const) {
          const args = tool === "spawn_agent" ? spawnArguments(fixture, `stale-${reason}`) : sendArguments(fixture, `stale-${reason}`);
          const refused = await call(native.session, tool, args);
          expect(refused).toMatchObject({ ok: false, code: "caller_unidentified", retryable: false });
          expect(refused.error).toContain(reason); expect(refused.error).toContain("open the conversation in Delegatus");
          expect(refused.details).toBeUndefined();
        }
      }
      expect(fixture.effects()).toHaveLength(0);
    } finally { await native.session.close(); await host.stop(); }
  }, 30_000);

  test("an unknown or malformed capability refuses native admission", async () => {
    const fixture = await causalFixture("llv-native-capability-"); const host = await fixture.startHost();
    try {
      for (const capability of ["Z".repeat(43), "bad", ""]) {
        const native = await nativeSession(fixture, NATIVE_A, { LLV_SPAWN_CAPABILITY: capability }, false);
        try {
          const refused = await call(native.session, "spawn_agent", spawnArguments(fixture, "native-unknown-capability"));
          expect(refused).toMatchObject({ ok: false, code: "outcome_unknown" });
          expect(refused.error).toContain("403");
        } finally { await native.session.close(); }
      }
      expect(fixture.effects()).toHaveLength(0);
    } finally { await host.stop(); }
  }, 40_000);

  test("create_orchestrator reaches its route without caller_unidentified on a native session", async () => {
    const fixture = await causalFixture("llv-native-seat-"); const host = await fixture.startHost();
    const native = await nativeSession(fixture, NATIVE_A);
    try {
      const result = await native.session.client.callTool({ name: "create_orchestrator", arguments: { clientRequestId: "native-seat-probe", project: fixture.sandbox } });
      expect(result.structuredContent).toBeDefined();
      expect((result.structuredContent as Record<string, unknown>).code).not.toBe("caller_unidentified");
    } finally { await native.session.close(); await host.stop(); }
  }, 30_000);
});

test("packaged MCP writers retain ordered task edits while the Viewer yields on state waits", async () => {
  const sandbox = sandboxDir("llv-mcp-state-contention-");
  const environment = identifiedEnvironment(sandbox);
  const file = path.join(environment.LLV_STATE_DIR!, "tasks.json");
  fs.writeFileSync(file, JSON.stringify({ tasks: [{
    id: "shared-task", project: "fixture", status: "inbox", text: "Concurrent task edits",
    details: "start", placement: "unplaced", assignments: [],
    createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
  }] }));
  const { loadTasksFile } = await import("@/lib/tasks/store");
  loadTasksFile(file);
  const diagnostics = { text: "" };
  const forwarded = await viewerBridge(environment, diagnostics);
  const waits = (): import("@/lib/blockingWaits").BlockingWaitSample[] => diagnostics.text.split("\n").slice(0, -1)
    .filter(line => line.startsWith("[blocking-wait] "))
    .map(line => JSON.parse(line.slice("[blocking-wait] ".length)));
  const taskWait = (entry: import("@/lib/blockingWaits").BlockingWaitSample) => entry.subject === "tasks"
    && entry.stateWait?.processKind === "embedded" && entry.stateWait.callSite === "state.lease.sqlite";
  const sessions: McpSession[] = [];
  const holder = new Database(path.join(environment.LLV_STATE_DIR!, "state.sqlite"));
  let pending: Promise<unknown> | undefined;
  try {
    for (let writer = 0; writer < 4; writer++) {
      const session = await startMcp(forwarded, `state-writer-${writer}`);
      sessions.push(session);
      expect((await session.client.callTool({ name: "list_tasks", arguments: { ids: ["shared-task"] } })).isError).not.toBe(true);
    }
    holder.exec("BEGIN IMMEDIATE");
    let acknowledged = 0;
    const edits = sessions.map(async (session, writer) => {
      for (let sequence = 0; sequence < 20; sequence++) {
        const call = { name: "update_task", arguments: {
          clientRequestId: `edit-${writer}-${sequence}`, taskId: "shared-task", appendLine: `${writer}:${sequence}`,
        } };
        const result = await session.client.callTool(call);
        expect(result.isError).not.toBe(true);
        acknowledged++;
        // Replaying a committed request must not append the same line twice.
        if (sequence === 0) expect((await session.client.callTool(call)).isError).not.toBe(true);
      }
    });
    pending = Promise.all(edits);
    void pending.catch(() => {});
    const waitDeadline = Date.now() + 5_000;
    while (!waits().some(entry => taskWait(entry) && entry.stateWait?.outcome === "waiting") && Date.now() < waitDeadline) await Bun.sleep(10);
    expect(waits().filter(taskWait)).toEqual(expect.arrayContaining([expect.objectContaining({
      synchronous: false, stateWait: expect.objectContaining({ outcome: "waiting", synchronousSleepMs: 0 }),
    })]));
    expect(acknowledged).toBe(0);
    expect(loadTasksFile(file).tasks[0]!.details).toBe("start");
    holder.exec("COMMIT");
    await pending;
    const lines = loadTasksFile(file).tasks[0]!.details!.split("\n").slice(1);
    expect(lines).toHaveLength(80);
    expect(new Set(lines).size).toBe(80);
    for (let writer = 0; writer < 4; writer++) {
      expect(lines.filter(line => line.startsWith(`${writer}:`))).toEqual(Array.from({ length: 20 }, (_, sequence) => `${writer}:${sequence}`));
    }
    // The Viewer's single task executor owns this asynchronous wait. The four
    // packaged adapters own no state locks.
    expect(waits().filter(taskWait)).toEqual(expect.arrayContaining([expect.objectContaining({
      synchronous: false, stateWait: expect.objectContaining({ outcome: "success", synchronousSleepMs: 0 }),
    })]));
    for (const session of sessions) expect(session.stderr()).not.toContain("[blocking-wait]");
  } finally {
    holder.close();
    await pending?.catch(() => {});
    await Promise.all(sessions.map(session => session.close()));
  }
}, 60_000);
