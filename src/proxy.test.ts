import { afterEach, expect, test } from "bun:test";
import http from "node:http";
import { networkInterfaces } from "node:os";
import { NextRequest } from "next/server";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { statePath } from "@/lib/configDir";

import { proxy } from "./proxy";

test("automatic handoff defers new write requests while reads remain available", () => {
  const file = statePath("self-update", "auto-admission.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id: "handoff", until: Date.now() + 60_000 }));
  try {
    const request = (method: string) => new NextRequest("http://localhost/api/pipelines", { method, headers: { host: "localhost" } });
    expect(proxy(request("POST")).status).toBe(503);
    expect(proxy(request("GET")).headers.get("x-middleware-next")).toBe("1");
  } finally { rmSync(file, { force: true }); }
});

test("automatic handoff keeps authenticated presence writable and rejects other writes", () => {
  const file = statePath("self-update", "auto-admission.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id: "handoff", until: Date.now() + 60_000 }));
  process.env.LLV_TOKEN = "operator-key";
  try {
    const request = (path: string, authorized: boolean) => {
      const headers = new Headers({ host: "localhost" });
      if (authorized) headers.set("authorization", `Bearer ${process.env.LLV_TOKEN}`);
      return new NextRequest(`http://localhost${path}`, { method: "POST", headers });
    };
    expect(proxy(request("/api/view/presence", false)).status).toBe(403);
    expect(proxy(request("/api/view/presence", true)).headers.get("x-middleware-next")).toBe("1");
    expect(proxy(request("/api/pipelines", true)).status).toBe(503);
  } finally { rmSync(file, { force: true }); }
});

test("revision readiness reaches its handler through the perimeter with an unencodable key", () => {
  const fixtureKey = ["operator", "access"].join("-");
  process.env.LLV_TOKEN = fixtureKey;
  try {
    const request = new NextRequest("http://localhost/api/ready?revision=" + "a".repeat(40), { headers: { host: "localhost" } });
    expect(proxy(request).headers.get("x-middleware-next")).toBe("1");
    const legacyProbe = (authorized: boolean) => new NextRequest("http://localhost/api/files", { headers: {
      host: "localhost", ...(authorized ? { authorization: ["Bearer", fixtureKey].join(" ") } : {}),
    } });
    expect(proxy(legacyProbe(false)).status).toBe(403);
    expect(proxy(legacyProbe(true)).headers.get("x-middleware-next")).toBe("1");
  } finally { delete process.env.LLV_TOKEN; }
});

const originalToken = process.env.LLV_TOKEN;
const originalPublicHost = process.env.LLV_PUBLIC_HOST;
const originalAllowedHosts = process.env.DELEGATUS_ALLOWED_HOSTS;
afterEach(() => {
  if (originalPublicHost === undefined) delete process.env.LLV_PUBLIC_HOST;
  else process.env.LLV_PUBLIC_HOST = originalPublicHost;
  if (originalToken === undefined) delete process.env.LLV_TOKEN;
  else process.env.LLV_TOKEN = originalToken;
  if (originalAllowedHosts === undefined) delete process.env.DELEGATUS_ALLOWED_HOSTS;
  else process.env.DELEGATUS_ALLOWED_HOSTS = originalAllowedHosts;
});

test("the proxy rejects cross-origin writes on configured Hosts before every mutation handler", () => {
  process.env.LLV_TOKEN = "fixture";
  process.env.DELEGATUS_ALLOWED_HOSTS = "board-a.example.test board-b.example.test";
  const make = (method: string, origin: string) => new NextRequest("https://board-b.example.test/api/tasks", {
    method, headers: { host: "board-b.example.test", authorization: ["Bearer", process.env.LLV_TOKEN!].join(" "), origin },
  });
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    expect(proxy(make(method, "https://board-a.example.test")).status).toBe(403);
    expect(proxy(make(method, "https://board-b.example.test")).headers.get("x-middleware-next")).toBe("1");
  }
  const peer = new NextRequest("https://board-b.example.test/api/peer/v1/grant", {
    method: "DELETE", headers: { host: "board-b.example.test" },
  });
  expect(proxy(peer).headers.get("x-middleware-next")).toBe("1");
});

function remote(authorization: string): NextRequest {
  return new NextRequest("http://viewer.example/api/agent/snapshot", { headers: { host: "viewer.example", "x-forwarded-for": "203.0.113.10", authorization } });
}

test("the whole peer namespace on an allowed Host reaches its own guard without the Viewer key", () => {
  process.env.LLV_TOKEN = "viewer-token";
  for (const pathname of ["/api/peer", "/api/peer/v1/self-check", "/api/peer/v1/unknown"]) {
    for (const authorization of [undefined, "Bearer viewer-token"]) {
      const request = new NextRequest(`http://localhost${pathname}`, { headers: {
        host: "localhost", ...(authorization ? { authorization } : {}),
      } });
      expect(proxy(request).headers.get("x-middleware-next")).toBe("1");
    }
  }
  expect(proxy(new NextRequest("http://localhost/api/peers", { headers: { host: "localhost" } })).status).toBe(403);
});

function nonLoopbackIpv4Address(): string {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  throw new Error("the auth exposure regression needs a non-loopback IPv4 interface");
}

async function requestThroughProxy(hostname: string): Promise<{ peerAddress: string; status: number }> {
  let peerAddress = "";
  const server = http.createServer(async (incoming, outgoing) => {
    peerAddress = incoming.socket.remoteAddress ?? "";
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value)) {
        for (const entry of value) headers.append(name, entry);
      } else if (value !== undefined) {
        headers.set(name, value);
      }
    }
    const response = proxy(new NextRequest(`http://localhost${incoming.url ?? "/"}`, { headers }));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("auth exposure regression server did not bind a TCP port");
  }

  try {
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.get({
        hostname,
        port: address.port,
        path: "/api/agent/snapshot",
        headers: {
          host: "localhost",
          "x-forwarded-for": "127.0.0.1",
        },
      }, (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      });
      request.once("error", reject);
    });
    return { peerAddress, status };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("a configured access token protects loopback and non-loopback peers despite loopback request headers", async () => {
  process.env.LLV_TOKEN = "viewer-token";

  const remoteRequest = await requestThroughProxy(nonLoopbackIpv4Address());
  expect(remoteRequest.peerAddress).not.toMatch(/^(?:127\.|::1$|::ffff:127\.)/);
  expect(remoteRequest.status).toBe(403);

  const localRequest = await requestThroughProxy("127.0.0.1");
  expect(localRequest.peerAddress).toMatch(/^(?:127\.|::1$|::ffff:127\.)/);
  expect(localRequest.status).toBe(403);
});

test("remote agent access accepts the exact Bearer LLV_TOKEN", () => {
  process.env.LLV_TOKEN = "viewer-token";
  process.env.LLV_PUBLIC_HOST = "viewer.example";
  expect(proxy(remote("Bearer viewer-token")).headers.get("x-middleware-next")).toBe("1");
  expect(proxy(remote("Bearer wrong-token")).status).toBe(403);
});

test("remote access accepts the existing llv_auth cookie", () => {
  process.env.LLV_TOKEN = "viewer-token";
  process.env.LLV_PUBLIC_HOST = "viewer.example";
  const request = new NextRequest("http://viewer.example/api/agent/snapshot", {
    headers: { host: "viewer.example", "x-forwarded-for": "203.0.113.10", cookie: "llv_auth=viewer-token" },
  });

  expect(proxy(request).headers.get("x-middleware-next")).toBe("1");
});

test("only the report frame passes without the cookie; the route checks its signed scope", () => {
  process.env.LLV_TOKEN = "viewer-token";
  process.env.LLV_PUBLIC_HOST = "viewer.example";
  const bare = (pathname: string) =>
    new NextRequest(`http://viewer.example${pathname}`, { headers: { host: "viewer.example", "sec-fetch-site": "cross-site" } });
  expect(proxy(bare("/api/artifact/frame/scope/index.html")).headers.get("x-middleware-next")).toBe("1");
  for (const pathname of ["/api/artifact?path=%2Fx.md", "/api/artifact/framed", "/api/artifact/frame", "/api/files"]) {
    expect(proxy(bare(pathname)).status).toBe(403);
  }
});

test("with LLV_TOKEN set, the shared MCP endpoint keeps the token gate every other path has", () => {
  process.env.LLV_TOKEN = "operator-key";
  const bearer = (key: string) => `Bearer ${key}`;
  const mcp = (headers: Record<string, string>) =>
    proxy(new NextRequest("http://127.0.0.1:8898/api/mcp", { method: "POST", headers: { host: "127.0.0.1:8898", ...headers } }));
  const capability = "A".repeat(43);

  /* A capability is identity, not access: without the operator's key a
     request is refused before the route, whatever it presents — which is what
     keeps a tailnet caller with a spoofed loopback Host out. */
  expect(mcp({ "x-llv-spawn-capability": capability }).status).toBe(403);
  expect(mcp({}).status).toBe(403);
  /* The stable local entry supplies the key for loopback callers when it is
     trusted; with it the request reaches the route, which then asks for the
     capability. */
  expect(mcp({ authorization: bearer("operator-key"), "x-llv-spawn-capability": capability }).headers.get("x-middleware-next")).toBe("1");
});
