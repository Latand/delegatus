/*
 * What the five long tool definitions are to a model client, and what they are
 * once every description is removed. `toolDefinitions.test.ts` reads both.
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { registerActionTools } from "./observer/http";
import {
  createMcpToolService,
  createViewerMcpServer,
  MCP_TOOL_NAMES,
  MemoryMcpReceiptStore,
  TOOL_INPUT_SCHEMAS,
  TOOL_TRANSPORT_SCHEMAS,
  type McpToolBindings,
} from "./server";

export const BUDGETED_TOOLS = ["pipeline_action", "create_pipeline", "update_task", "seat_tick_settings", "create_task"] as const;

async function listed(server: McpServer) {
  const client = new Client({ name: "tool-definitions", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try { return (await client.listTools()).tools; }
  finally { await client.close(); await server.close(); }
}

export function stubbedViewerServer(): McpServer {
  const bindings = Object.fromEntries(MCP_TOOL_NAMES.map(name => [name, async () => ({})])) as unknown as McpToolBindings;
  return createViewerMcpServer(createMcpToolService(bindings, new MemoryMcpReceiptStore()));
}

const budgeted = <T extends { name: string }>(tools: T[]) => BUDGETED_TOOLS.map(name => tools.find(tool => tool.name === name)!);

/** Bytes per definition as a client reads them from a server in its own
    process. `padding` adds that many bytes to one text, for the control case. */
export async function emittedSizes(padding = 0): Promise<Record<string, number>> {
  const client = new Client({ name: "tool-definitions", version: "1.0.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("./toolDefinitions.serve.ts", import.meta.url)), String(padding)],
    env: process.env as Record<string, string>,
  }));
  try {
    return Object.fromEntries(budgeted((await client.listTools()).tools).map(tool => [tool.name, Buffer.byteLength(JSON.stringify(tool))]));
  } finally { await client.close(); }
}

/** The OAuth act scope registers closed schemas that reuse some of these fields. */
async function actDefinitions() {
  const server = new McpServer({ name: "tool-definitions", version: "1.0.0" });
  registerActionTools(server, async () => ({ isError: false, content: [] }));
  return listed(server);
}

function machine(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(machine);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => !(key === "description" && typeof child === "string"))
    .sort(([left], [right]) => left < right ? -1 : 1)
    .map(([key, child]) => [key, machine(child)]));
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(machine(value))).digest("hex").slice(0, 16);

/** A call each list of fields refuses, for the refusals the schemas word themselves. */
const REFUSED: ReadonlyArray<readonly [keyof typeof TOOL_INPUT_SCHEMAS, Record<string, unknown>]> = [
  ["create_task", { clientRequestId: "r", project: "p", text: "t", dueAt: "2030-01-01T00:00:00Z",
    hold: { kind: "task", note: "n".repeat(201), ref: "x".repeat(501) },
    steps: [{ id: "bad id", text: "t".repeat(121), state: "open", ref: "r".repeat(201), hold: { note: "n".repeat(201) } }] }],
  ["create_task", { clientRequestId: "r", project: "p", text: "t", dueAt: "2030-01-01T00:00:00Z",
    steps: Array.from({ length: 21 }, (_, index) => ({ id: `s${index}`, text: "t", state: "open" })) }],
  ["update_task", { clientRequestId: "r", taskId: "t", hide: true, dueReason: "",
    summary: { headline: "h".repeat(121), text: "" }, steps: [{ id: "s", text: "", state: "waiting" }] }],
  ["pipeline_action", { clientRequestId: "r", pipelineId: "p", action: "add-stage",
    stage: { id: "bad id", kind: "walk", prompt: "", role: { roleId: "nobody", extra: 1 }, onFail: { maxRounds: 99 },
      agentMemoryMaxBytes: 1, cloudLimitMinutes: 1, model: 4, outputs: [] } }],
  ["pipeline_action", { clientRequestId: "r", pipelineId: "p", action: "override-stage", role: { roleId: "nobody", extra: 1 } }],
  ["pipeline_action", { clientRequestId: "r".repeat(201), pipelineId: "p", action: "resolve-decision" }],
  ["pipeline_action", { clientRequestId: "r", pipelineId: "p", action: "set-merge-hold" }],
  ["create_pipeline", { clientRequestId: "r", task: "", repoDir: "", stages: [{ id: "a", kind: "run", prompt: "p", effort: 3 }] }],
  ["seat_tick_settings", { clientRequestId: "r", reason: "", monitorPrompt: " ", wakeIntervalMinutes: 0 }],
];

/** Everything about these tools that is not prose, reduced to digests. */
export async function machineContract() {
  const emitted = budgeted(await listed(stubbedViewerServer()));
  const act = await actDefinitions();
  const jsonSchema = (schema: z.ZodType) => z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  return {
    emitted: Object.fromEntries(emitted.map(tool => [tool.name, digest(tool)])),
    validated: Object.fromEntries(BUDGETED_TOOLS.map(name => [name, digest(jsonSchema(TOOL_INPUT_SCHEMAS[name]))])),
    transport: Object.fromEntries(BUDGETED_TOOLS.map(name => [name, digest(jsonSchema(TOOL_TRANSPORT_SCHEMAS[name]))])),
    act: Object.fromEntries(act.map(tool => [tool.name, digest(tool)])),
    refusals: REFUSED.map(([name, args]) => {
      const issues = TOOL_INPUT_SCHEMAS[name].safeParse(args).error?.issues ?? [];
      return { tool: String(name), issues: issues.length, digest: digest(issues) };
    }),
  };
}
