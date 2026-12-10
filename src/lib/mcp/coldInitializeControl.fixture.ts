import { mock } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { controlFetch } from "./controlTransport";

// Replace the socket hop in the MCP subprocess. The recovered request still
// goes through the Viewer initialize handler against the launch's registry.
const log = process.env.LLV_COLD_INITIALIZE_FIXTURE_LOG!;
const start = StdioServerTransport.prototype.start;
StdioServerTransport.prototype.start = function (this: StdioServerTransport) {
  const receive = this.onmessage;
  this.onmessage = message => {
    if ("method" in message && message.method === "initialize" && "id" in message) {
      appendFileSync(`${log}.initialize`, JSON.stringify(message.id) + "\n");
    }
    receive?.(message);
  };
  return start.call(this);
};

const control: typeof controlFetch = async (url, init) => {
  const outage = !existsSync(log);
  const { MCP_CHECK_HEADER } = await import("./httpResponse");
  const { MCP_INITIALIZE_DEADLINE_ENV } = await import("./initializeDeadline");
  appendFileSync(log, JSON.stringify({
    outage,
    pid: process.pid,
    check: new Headers(init?.headers).get(MCP_CHECK_HEADER),
    deadline: Number(process.env[MCP_INITIALIZE_DEADLINE_ENV]),
    method: JSON.parse(String(init?.body)).method,
  }) + "\n");
  if (outage) throw Object.assign(new Error("synthetic control reset"), { code: "ECONNRESET" });
  init?.signal?.throwIfAborted();
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { NextRequest } = await import("next/server");
  const { handleMcpHttpRequest, setMcpHttpDependenciesForTests } = await import("./http");
  const registry = new AgentRegistry(process.env.LLV_COLD_INITIALIZE_FIXTURE_REGISTRY!, undefined, undefined, { sqliteMode: "off" });
  setMcpHttpDependenciesForTests({
    conversationForCapability: capability => registry.conversationIdForSpawnCapabilityDigest(createHash("sha256").update(capability).digest("hex")),
    service: async () => ({ callTool: async () => { throw new Error("initialize must not call a tool"); } }),
  });
  const headers = new Headers(init?.headers);
  headers.set("host", url.host);
  try { return await handleMcpHttpRequest(new NextRequest(url, { ...init, headers } as ConstructorParameters<typeof NextRequest>[1])); }
  finally { setMcpHttpDependenciesForTests(null); registry.close(); }
};

mock.module(fileURLToPath(new URL("./controlTransport.ts", import.meta.url)), () => ({ controlFetch: control }));
