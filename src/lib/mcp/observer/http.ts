import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readRequestBody, requestBodyTooLargeMessage } from "@modelcontextprotocol/sdk/server/requestBody.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import { PRODUCT_NAME } from "@/lib/brand";
import { OBSERVER_CALLS_PER_MINUTE, oauthNotFound, oauthOrigin, withOAuthCors } from "@/lib/oauth/config";
import { oauthNow, verifyObserverBearer } from "@/lib/oauth/server";
import { hardenedRedact } from "@/lib/view/compactText";

import { MCP_MAX_REQUEST_BODY_BYTES } from "../inputLimits";
import { observerPrincipal, productionObserverSources } from "./sources";
import { callObserverTool, ObserverRefusal, OBSERVER_TOOL_NAMES, type ObserverPrincipal, type ObserverSources, type ObserverToolName } from "./tools";

/*
 * The observer endpoint (docs/design/observer-mcp-oauth.md): ten read-only
 * tools over Streamable HTTP for a person's own MCP client, such as a Claude
 * custom connector. Stateless like `/api/mcp` (src/lib/mcp/http.ts): each POST
 * builds a server and a transport for itself, answers in JSON, and GET and
 * DELETE answer 405.
 *
 * Identity is an OAuth access token this Delegatus issued, presented as a
 * bearer, and only on the configured public origin: the runtime host rewrites
 * `Authorization` for a loopback Host, so a bearer read there could be its own.
 * The grant and the member are read again on every POST, and the member's
 * workspace reach decides every project a tool answers about.
 */

function jsonRpcMessages(body: unknown): Record<string, unknown>[] {
  return (Array.isArray(body) ? body : [body]).filter((message): message is Record<string, unknown> => Boolean(message) && typeof message === "object");
}

const OBSERVER_SERVER_NAME = "delegatus-observer";
const RATE_WINDOW_MS = 60_000;

const cursor = z.string().max(4096).optional().describe("The nextCursor of the previous page.");
const pageLimit = (max: number) => z.number().int().min(1).max(max).optional().describe(`Page size, at most ${max}.`);
const project = z.string().max(512).describe("A project key from list_projects.");
const isoTime = z.string().max(64);

const TOOLS: Record<ObserverToolName, { description: string; input: z.ZodRawShape }> = {
  list_projects: {
    description: "The projects you can read: key, display name, open card count and whether an orchestrator seat is live.",
    input: {},
  },
  list_cards: {
    description: "Board cards, newest first, hidden cards included. Each compact row carries status, title, hold, dueAt, statusBy and board placement.",
    input: { project: project.optional(), statuses: z.array(z.enum(["inbox", "assigned", "blocked", "done"])).max(4).optional(),
      openOnly: z.boolean().optional(), query: z.string().max(200).optional(), updatedSince: isoTime.optional(), cursor, limit: pageLimit(200) },
  },
  get_card: {
    description: "One card in full, with its work links (pipelines, pull requests, issues).",
    input: { taskId: z.string().max(128) },
  },
  list_waiting_on_owner: {
    description: "What waits on the owner in a project: the Needs-you queue and the open cards held for the operator.",
    input: { project, cursor: z.string().max(512).optional() },
  },
  legatus_decisions: {
    description: "Decisions Legatus took on forms, newest first. `since` keeps only decisions at or after that time.",
    input: { since: isoTime.optional().describe("ISO-8601 time."), cursor: z.string().max(512).optional(), limit: pageLimit(100) },
  },
  legatus_status: {
    description: "The Legatus screen: the Legatus seat and every orchestrator seat you can see, with their state.",
    input: {},
  },
  orchestrator_messages: {
    description: "The project orchestrator's conversation, user and assistant messages. Text is cut at 600 characters unless full is true.",
    input: { project, full: z.boolean().optional(), cursor, limit: pageLimit(100) },
  },
  events_since: {
    description: "Lifecycle events in sequence order. A query only: no subscription cursor is read or moved. Page with nextAfterSeq.",
    input: { since: isoTime.optional().describe("Only events at or after this ISO-8601 time."), afterSeq: z.number().int().min(0).optional(),
      project: project.optional(), pipelineId: z.string().max(128).optional(), type: z.string().max(64).optional(), limit: pageLimit(200) },
  },
  deployments: {
    description: "Recent deployments of this Delegatus, newest first, or one by deploymentId. Owner only.",
    input: { deploymentId: z.string().max(200).optional(), cursor: z.string().max(512).optional(), limit: pageLimit(100) },
  },
  list_pull_requests: {
    description: "Pull requests of your projects' GitHub repositories as the Viewer's forge cache last read them.",
    input: { project: project.optional(), state: z.enum(["open", "draft", "merged", "closed", "all"]).optional(), cursor: z.string().max(16).optional(), limit: pageLimit(100) },
  },
};

export interface ObserverHttpDependencies {
  sources: () => ObserverSources;
  principal?: (store: Parameters<typeof observerPrincipal>[0], memberId: string) => ObserverPrincipal;
}

let testDependencies: ObserverHttpDependencies | null = null;
/** Test seam: a Next route takes no dependency argument. */
export function setObserverHttpDependenciesForTests(dependencies: ObserverHttpDependencies | null): void {
  testDependencies = dependencies;
}

const SOURCES_KEY = Symbol.for("llv.observer.sources");
function sources(): ObserverSources {
  if (testDependencies) return testDependencies.sources();
  const holder = globalThis as typeof globalThis & { [SOURCES_KEY]?: ObserverSources };
  return holder[SOURCES_KEY] ??= productionObserverSources();
}

function refusal(status: number, code: number, message: string, headers: Record<string, string> = {}): Response {
  return withOAuthCors(Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers: { "cache-control": "no-store", ...headers } }));
}

/** GET and DELETE: a stateless server has no stream to open and no session to end. */
export function observerMethodNotAllowed(): Response {
  return refusal(405, -32000, "Method not allowed: this endpoint is stateless and accepts POST only.", { allow: "POST" });
}

function redacted<T>(value: T): T {
  if (typeof value === "string") return hardenedRedact(value) as T;
  if (Array.isArray(value)) return value.map(redacted) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redacted(entry)])) as T;
  return value;
}

function observerServer(principal: ObserverPrincipal, toolSources: ObserverSources, onCall: (name: string, outcome: "ok" | "refused" | "failed", ms: number) => void): McpServer {
  const server = new McpServer({ name: OBSERVER_SERVER_NAME, version: "1.0.0" }, {
    instructions: `${PRODUCT_NAME} observer: read-only views of the board, Legatus, lifecycle events, deployments and pull requests, `
      + "limited to the projects the person who connected this client can open. Nothing here changes anything.",
  });
  for (const name of OBSERVER_TOOL_NAMES) {
    const tool = TOOLS[name];
    server.registerTool(name, {
      description: tool.description,
      inputSchema: tool.input,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args) => {
      const started = performance.now();
      try {
        const result = redacted(await callObserverTool(name, args as Record<string, unknown>, principal, toolSources));
        onCall(name, "ok", performance.now() - started);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        const known = error instanceof ObserverRefusal;
        onCall(name, known ? "refused" : "failed", performance.now() - started);
        if (!known) console.warn(`[observer-mcp] ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
        return { isError: true, content: [{ type: "text" as const, text: known ? error.message : "this read is unavailable right now; retry later" }] };
      }
    });
  }
  return server;
}

export async function handleObserverMcpRequest(request: Request): Promise<Response> {
  const origin = oauthOrigin(request);
  if (!origin) return oauthNotFound();
  const now = oauthNow();
  const bearer = verifyObserverBearer(request, origin, now);
  if (!bearer.ok) return bearer.response;
  const { store, records, grant, member, tokenHash } = bearer;

  const body = await readRequestBody(request, MCP_MAX_REQUEST_BODY_BYTES);
  if (body.tooLarge) return refusal(413, -32000, requestBodyTooLargeMessage(MCP_MAX_REQUEST_BODY_BYTES));
  let parsed: unknown;
  try { parsed = JSON.parse(body.text); } catch { return refusal(400, -32700, "Parse error: the request body is not JSON."); }
  const messages = jsonRpcMessages(parsed);

  /* Sixty calls a minute per access token, counted in the team store, so a
     restart or a second Viewer process shares the same budget. Every request
     message counts; notifications are free. */
  const weight = Math.max(1, messages.filter((message) => message.id !== undefined && message.id !== null).length);
  const calls = records.countCall(tokenHash, now, RATE_WINDOW_MS, weight);
  if (calls > OBSERVER_CALLS_PER_MINUTE) {
    if (calls - weight <= OBSERVER_CALLS_PER_MINUTE) records.audit("rate_limited", now, { grantId: grant.id, clientId: grant.clientId, memberId: member.id });
    return refusal(429, -32000, `Rate limit: at most ${OBSERVER_CALLS_PER_MINUTE} calls a minute per access token.`, { "retry-after": "60" });
  }
  records.touchGrant(grant.id, now);

  const principal = (testDependencies?.principal ?? observerPrincipal)(store, member.id);
  const server = observerServer(principal, sources(), (name, outcome, ms) => {
    records.audit("call", oauthNow(), { grantId: grant.id, clientId: grant.clientId, memberId: member.id, detail: { tool: name, outcome, ms: Math.round(ms) } });
  });
  try {
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody: parsed });
    return withOAuthCors(response);
  } finally {
    await server.close().catch(() => undefined);
  }
}
