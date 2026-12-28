import { afterAll, afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Database } from "bun:sqlite";
import { AgentRegistry } from "@/lib/agent/registry";
import { ownFixtureChild } from "./ownedFixtureChildren";
import { OwnedStdioClientTransport, capabilityAnswer, cleanupStdioFixtures, downstream, identifiedEnvironment, isolatedEnvironment, sandboxDir, startMcp, viewerBridge, type McpSession } from "./stdio.fixture";

afterEach(cleanupStdioFixtures);
afterAll(cleanupStdioFixtures);

function spawnResult(label: string): Response {
  return Response.json({
    conversationId: `conversation_${label}`,
    path: `/fixture/${label}.jsonl`,
    launchId: `launch_${label}`,
    state: "starting",
    initialMessage: "pending",
  });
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
    const body = await request.json() as { id: string; method: string };
    const verified = capabilityAnswer(body);
    if (verified) return verified;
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
    const body = await request.json() as { id: string; method: string; params: { name: string } };
    const verified = capabilityAnswer(body);
    if (verified) return verified;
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
    const body = await request.json() as { id: string; method: string; params: { name: string } };
    const verified = capabilityAnswer(body);
    if (verified) return verified;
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
    /* A retired Viewer process takes its sockets with it. A graceful stop keeps
       the held request open until the client's own 15 s attempt limit, which
       races the wait below. */
    void firstViewer.stop(true);
    restartedViewer = Bun.serve({
      hostname: "127.0.0.1",
      port: viewerPort,
      fetch: async (request) => {
        /* A cut dispatch first asks whether its request was seen. */
        if (request.method === "GET") return Response.json({ state: "unknown" });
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
