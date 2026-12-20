import { afterAll, beforeAll, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

/**
 * The agents' MCP endpoint served the way `next start` serves it: Bun's
 * `node:http` server, the real perimeter (`src/proxy.ts`) passing the request
 * on, the exported route and Next's own `sendResponse`, which copies the
 * route's headers onto the outgoing message. Agents call this endpoint from a keep-alive fetch pool, so
 * an answer that left its connection open handed the pool a connection the
 * server later closes when idle; a call that took it at that moment was lost
 * with a bare ECONNRESET. Each answer here must end its own connection.
 */

const originalEnv = { ...process.env };
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-connection-"));
for (const key of Object.keys(process.env)) {
  if (key.startsWith("LLV_") || key.startsWith("NEXT_PUBLIC_")) delete process.env[key];
}
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR"]) {
  process.env[key] = path.join(sandbox, key);
  fs.mkdirSync(process.env[key]!, { recursive: true });
}
process.env.TMPDIR = sandbox;
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:9/";

const { NextRequest } = await import("next/server");
const { NodeNextRequest, NodeNextResponse } = await import("next/dist/server/base-http/node");
const { sendResponse } = await import("next/dist/server/send-response");
const route = await import("@/app/api/mcp/route");
const { proxy } = await import("@/proxy");
const { setMcpHttpDependenciesForTests } = await import("./http");

const capability = crypto.randomBytes(32).toString("base64url");
const served: string[] = [];
let server: http.Server;
let port = 0;
let connections = 0;

beforeAll(async () => {
  setMcpHttpDependenciesForTests({
    service: async () => ({
      async callTool(toolName, args) {
        served.push(String(args.clientRequestId));
        return { ok: true, toolName: toolName as "list_tasks", clientRequestId: String(args.clientRequestId), replayed: false, data: { tasks: [] } };
      },
    }),
    conversationForCapability: (presented) => presented === capability ? "conversation_fixture" : null,
  });
  server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
      const hasBody = req.method === "POST";
      // The body stays a stream, so an early refusal leaves it unread as Next does.
      const next = new NextRequest(url, { method: req.method, headers,
        ...(hasBody ? { body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>, duplex: "half" } : {}) } as ConstructorParameters<typeof NextRequest>[1]);
      const perimeter = proxy(next);
      const answer = perimeter.headers.get("x-middleware-next") !== "1" ? perimeter
        : req.method === "POST" ? await route.POST(next) : req.method === "DELETE" ? route.DELETE() : route.GET();
      await sendResponse(new NodeNextRequest(req), new NodeNextResponse(res), answer);
    })().catch((error: unknown) => { res.statusCode = 500; res.end(String(error)); });
  });
  // Far longer than any wait below: only the answer itself may end a connection.
  server.keepAliveTimeout = 120_000;
  server.on("connection", () => { connections += 1; });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as net.AddressInfo).port;
});

afterAll(async () => {
  setMcpHttpDependenciesForTests(null);
  await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function toolCall(key: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: { clientRequestId: key } } });
}

const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };

/** One request on a raw keep-alive connection: the answer's head, and whether
    the server ended the connection on its own within the bound. */
async function exchange(request: { method: string; headers?: Record<string, string>; body?: string }) {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => {});
  let received = "";
  socket.on("data", (chunk: Buffer) => { received += chunk.toString("latin1"); });
  const ended = new Promise<"ended">((resolve) => socket.once("close", () => resolve("ended")));
  const body = request.body ?? "";
  const head = [`${request.method} /api/mcp HTTP/1.1`, `host: 127.0.0.1:${port}`, "connection: keep-alive",
    ...Object.entries(request.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
    ...(request.method === "POST" ? [`content-length: ${Buffer.byteLength(body)}`] : [])];
  socket.write(`${head.join("\r\n")}\r\n\r\n${body}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([ended, new Promise<"open">((resolve) => { timer = setTimeout(() => resolve("open"), 10_000); })]);
  clearTimeout(timer);
  socket.destroy();
  const [statusLine, ...lines] = received.split("\r\n\r\n")[0]!.split("\r\n");
  const answerHeaders = new Map(lines.map(line => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
  return { status: Number(statusLine?.split(" ")[1]), connection: answerHeaders.get("connection"), outcome };
}

test("every answer the MCP route gives ends its own connection", async () => {
  const answered = await exchange({ method: "POST", headers: { ...mcpHeaders, "x-llv-spawn-capability": capability }, body: toolCall("raw-call") });
  expect(answered).toEqual({ status: 200, connection: "close", outcome: "ended" });
  expect(served).toContain("raw-call");

  expect(await exchange({ method: "GET" })).toEqual({ status: 405, connection: "close", outcome: "ended" });

  const unknownCaller = await exchange({ method: "POST", headers: { ...mcpHeaders, "x-llv-spawn-capability": crypto.randomBytes(32).toString("base64url") }, body: toolCall("unknown-caller") });
  expect(unknownCaller).toEqual({ status: 403, connection: "close", outcome: "ended" });
  expect(served).not.toContain("unknown-caller");

});

test("a pooled fetch client takes a fresh connection for each call and reads every answer", async () => {
  const before = connections;
  const keys = ["pooled-1", "pooled-2", "pooled-3"];
  for (const key of keys) {
    const response = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: "POST", headers: { ...mcpHeaders, "x-llv-spawn-capability": capability }, body: toolCall(key) });
    expect(response.status).toBe(200);
    expect(response.headers.get("connection")).toBe("close");
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", id: 1, result: {} });
  }
  expect(connections - before).toBe(keys.length);
  expect(served.filter(key => keys.includes(key))).toEqual(keys);
});

test("a refusal sent before a large body is read still reaches the caller intact", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: { clientRequestId: "large", pad: "x".repeat(2_000_000) } } });
  const response = await fetch(`http://127.0.0.1:${port}/api/mcp`, { method: "POST", headers: mcpHeaders, body });
  expect(response.status).toBe(403);
  expect(response.headers.get("connection")).toBe("close");
  expect(await response.json()).toMatchObject({ error: { code: -32001 } });
  expect(served).not.toContain("large");
});
