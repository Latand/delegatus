import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readRequestBody, requestBodyTooLargeMessage } from "@modelcontextprotocol/sdk/server/requestBody.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import { PRODUCT_NAME } from "@/lib/brand";
import { ACT_SCOPE, MANAGE_CALLS_PER_MINUTE, MANAGE_SCOPE, OBSERVER_CALLS_PER_MINUTE, oauthNotFound, oauthOrigin, observerResource, scopeIncludes, withOAuthCors } from "@/lib/oauth/config";
import { insufficientScope, oauthNow, verifyObserverBearer } from "@/lib/oauth/server";
import type { OAuthGrant, OAuthRecords } from "@/lib/team/oauthStore";
import { sha256Hex } from "@/lib/team/sessions";
import type { TeamStore } from "@/lib/team/store";
import { hardenedRedact } from "@/lib/view/compactText";

import { MCP_MAX_REQUEST_BODY_BYTES, MCP_MAX_TOOL_INPUT_ELEMENTS } from "../inputLimits";
import {
  isMutatingMcpTool, MCP_HTTP_CLIENT_ID, MCP_TOOL_NAMES, mcpTextResultClient, registerViewerMcpTools, TEXT_ONLY_MCP_TOOL_NAMES, viewerMcpInstructions,
  type McpToolName, type McpToolResult, type McpToolService,
} from "../server";
import { ACTIONS, ActionRefusal, callAction, isAction, type ActionName, type ActionPorts } from "./actions";
import { observerPrincipal, productionObserverSources } from "./sources";
import { callObserverTool, ObserverRefusal, OBSERVER_TOOL_NAMES, type ObserverPrincipal, type ObserverSources, type ObserverToolName } from "./tools";

/*
 * The external MCP endpoint (docs/design/observer-mcp-oauth.md) for a person's
 * own MCP client, such as a Claude custom connector, over Streamable HTTP.
 * Stateless like `/api/mcp` (src/lib/mcp/http.ts): each POST builds a server
 * and a transport for itself, answers in JSON, and GET and DELETE answer 405.
 *
 * A `delegatus.read` grant serves the ten read-only observer tools. A
 * `delegatus.act` grant adds only the actions in ./actions. An explicit
 * `delegatus.manage` grant serves those and the whole Delegatus MCP registry
 * (`registerViewerMcpTools`), through the same tool service `/api/mcp` uses, so
 * a tool added there appears here. `show_visual` alone does not: it draws in a
 * Delegatus conversation, and these clients have a window of their own. Each call runs as the consenting member
 * (`McpHttpCaller.oauthMember`): never a conversation or a seat, so tools that
 * need one answer their own refusal; the owner acts with installation reach
 * and any other member within their workspaces (`withWorkspaceMcpFence`).
 *
 * Identity is an OAuth access token this Delegatus issued, presented as a
 * bearer, and only on the configured public origin: the runtime host rewrites
 * `Authorization` for a loopback Host, so a bearer read there could be its own.
 * The grant and the member are read again on every POST and again before each
 * Delegatus tool call, and the member's workspace reach decides every project
 * a tool answers about or acts on.
 */

function jsonRpcMessages(body: unknown): Record<string, unknown>[] {
  return (Array.isArray(body) ? body : [body]).filter((message): message is Record<string, unknown> => Boolean(message) && typeof message === "object");
}

const OBSERVER_SERVER_NAME = "delegatus-observer";
const MANAGE_SERVER_NAME = "delegatus";
const VIEWER_TOOL_NAMES: ReadonlySet<string> = new Set(MCP_TOOL_NAMES);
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
  /** The Delegatus tool service a management grant reaches; production shares `/api/mcp`'s. */
  service?: () => Promise<McpToolService>;
  actionPorts?: Partial<ActionPorts>;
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

async function viewerService(): Promise<McpToolService> {
  if (testDependencies) {
    if (!testDependencies.service) throw new Error("no tool service in this fixture");
    return testDependencies.service();
  }
  return (await import("../http")).productionService();
}

function managementInstructions(): string {
  return `${PRODUCT_NAME}, connected through OAuth: every call acts as the person who approved this connection, with their rights `
    + "(the owner everywhere, another member in their workspaces). No conversation or orchestrator seat stands behind these calls, "
    + "so stage and seat tools refuse. Start with list_projects or list_tasks. Mutations take a clientRequestId; repeat the same key to "
    + `learn what became of a call whose answer was lost.\n\n${viewerMcpInstructions(undefined, false)}`;
}

function observerServer(principal: ObserverPrincipal, toolSources: ObserverSources, onCall: (name: string, outcome: "ok" | "refused" | "failed", ms: number) => void, manage: boolean, act: boolean): McpServer {
  const server = new McpServer({ name: manage || act ? MANAGE_SERVER_NAME : OBSERVER_SERVER_NAME, version: "1.0.0" }, manage
    ? { instructions: managementInstructions(), maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS }
    : act ? { instructions: "Read with list_projects, list_cards and list_waiting_on_owner. Actions use the consenting member's current project permissions. Reuse clientRequestId only for an identical retry.",
      maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS }
    : { instructions: `${PRODUCT_NAME} observer: read-only views of the board, Legatus, lifecycle events, deployments and pull requests, `
      + "limited to the projects the person who connected this client can open. Nothing here changes anything." });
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

interface ManagedCall {
  store: TeamStore;
  records: OAuthRecords;
  grant: OAuthGrant;
  origin: string;
}

/** The grant and member again, for one tool call: a disconnect, a removal or a
    lapse between the calls of one batch ends the next call. */
function grantStillManages({ store, records, grant, origin }: ManagedCall): string | null {
  const now = oauthNow();
  const current = records.grant(grant.id);
  if (!current || current.revokedAt !== null || current.expiresAt <= now || current.resource !== observerResource(origin)) return "the connection was revoked or has expired";
  if (!scopeIncludes(current.scope, MANAGE_SCOPE)) return `this connection does not carry ${MANAGE_SCOPE}`;
  if (store.member(current.memberId)?.status !== "active") return "the person who granted access is no longer a member";
  return null;
}

/** The project a mutation names, answers about, or reaches through the task
    or pipeline it names, for the audit; no other argument is recorded. */
async function auditedProject(args: Record<string, unknown>, result: McpToolResult | null): Promise<string | null> {
  const answered = (value: unknown) => value && typeof value === "object" && typeof (value as { project?: unknown }).project === "string"
    ? (value as { project: string }).project : null;
  let named = typeof args.project === "string" ? args.project
    : result?.ok ? answered(result) ?? answered(result.task) ?? answered(result.pipeline) : null;
  try {
    if (!named && typeof args.pipelineId === "string") named = (await import("@/lib/pipelines/store")).findPipelineRecord(args.pipelineId)?.project ?? null;
    if (!named && typeof args.taskId === "string") named = (await import("@/lib/tasks/store")).taskSelectionSource()?.read(args.taskId)?.project ?? null;
  } catch { /* An unreadable store costs the audit its project, never the call. */ }
  return named ? named.slice(0, 200) : null;
}

/**
 * The Delegatus tool service as one management grant reaches it: re-checked
 * before each call, and each call audited with its tool, member, project and
 * outcome, never its arguments.
 */
function managedService(service: McpToolService, call: ManagedCall): McpToolService {
  const { records, grant } = call;
  return { async callTool(name, args, context) {
    const started = performance.now();
    const mutating = VIEWER_TOOL_NAMES.has(name) && isMutatingMcpTool(name as McpToolName);
    const audit = async (outcome: "ok" | "refused" | "failed", result: McpToolResult | null) => {
      const ms = Math.round(performance.now() - started);
      const project = mutating ? await auditedProject(args, result) : null;
      records.audit(mutating ? "mutation" : "call", oauthNow(), {
        grantId: grant.id, clientId: grant.clientId, memberId: grant.memberId,
        detail: { tool: name, outcome, ...(mutating ? { project } : {}), ...(result && !result.ok ? { code: result.code } : {}), ms },
      });
    };
    const lapsed = grantStillManages(call);
    if (lapsed) {
      const refused: McpToolResult = { ok: false, toolName: name, clientRequestId: typeof args.clientRequestId === "string" ? args.clientRequestId : null,
        replayed: false, code: "oauth_grant_inactive", error: lapsed, retryable: false };
      await audit("refused", refused);
      return refused;
    }
    let result: McpToolResult;
    try { result = await service.callTool(name, args, context); }
    catch (error) {
      await audit("failed", null).catch(() => undefined);
      throw error;
    }
    await audit(result.ok ? "ok" : "refused", result);
    return result;
  } };
}

function actionAudit({ grant, records }: ManagedCall, name: ActionName, args: Record<string, unknown>, outcome: string, code?: unknown) {
  // IDs are untrusted too. Never retain free text, client request keys or
  // opaque credentials smuggled in place of a target.
  const target = name === "pipeline_action" ? args.pipelineId : name === "update_task" ? args.taskId
    : name === "answer_decision" ? args.reviewId : args.project;
  const safe = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9._:-]{1,200}$/.test(value)
    && !/[a-zA-Z0-9_-]{43}/.test(value) ? value : null;
  records.audit("mutation", oauthNow(), { grantId: grant.id, clientId: grant.clientId, memberId: grant.memberId,
    detail: { tool: name, target: safe(target) ?? (typeof target === "string" ? `sha256:${sha256Hex(target)}` : null), outcome, ...(code ? { code: safe(code) } : {}),
      ...(name === "pipeline_action" && { action: safe(args.action) }) } });
}

type ActionAnswer = { isError: boolean; content: Array<{ type: "text"; text: string }> };

/** The act scope's tools as a client lists them. The definition snapshot
    registers through here too, so it cannot drift from what is served. */
export function registerActionTools(server: McpServer, run: (name: ActionName, args: Record<string, unknown>) => Promise<ActionAnswer>): void {
  for (const name of Object.keys(ACTIONS) as ActionName[]) {
    const tool = ACTIONS[name];
    server.registerTool(name, { description: tool.description, inputSchema: tool.input, annotations: { readOnlyHint: false } },
      async (input: unknown) => run(name, input as Record<string, unknown>));
  }
}

function registerActions(server: McpServer, call: ManagedCall, tokenHash: string, service: McpToolService, signal: AbortSignal) {
  const { grant, store } = call;
  const actor = { memberId: grant.memberId, grantId: grant.id, action: { tokenHash, resource: grant.resource, clientId: grant.clientId } };
  registerActionTools(server, async (name, args) => {
    let result: Record<string, unknown>;
    let failed = false;
    try {
      result = await callAction(name, args, actor, store, service, signal, testDependencies?.actionPorts);
    } catch (error) {
      failed = !(error instanceof ActionRefusal);
      result = { ok: false, code: error instanceof ActionRefusal ? error.code : "action_failed" };
    }
    actionAudit(call, name, args, result.ok ? "ok" : failed ? "failed" : "refused", result.code);
    return { isError: !result.ok, content: [{ type: "text" as const, text: JSON.stringify(redacted(result)) }] };
  });
}

export async function handleObserverMcpRequest(request: Request): Promise<Response> {
  const origin = oauthOrigin(request);
  if (!origin) return oauthNotFound();
  const now = oauthNow();
  const bearer = verifyObserverBearer(request, origin, now);
  if (!bearer.ok) return bearer.response;
  const { store, records, grant, member, tokenHash } = bearer;
  const manage = scopeIncludes(grant.scope, MANAGE_SCOPE);
  const act = scopeIncludes(grant.scope, ACT_SCOPE);
  const call = { store, records, grant, origin };

  const body = await readRequestBody(request, MCP_MAX_REQUEST_BODY_BYTES);
  if (body.tooLarge) return refusal(413, -32000, requestBodyTooLargeMessage(MCP_MAX_REQUEST_BODY_BYTES));
  let parsed: unknown;
  try { parsed = JSON.parse(body.text); } catch { return refusal(400, -32700, "Parse error: the request body is not JSON."); }
  const messages = jsonRpcMessages(parsed);
  const tools = messages.flatMap(message => {
    if (message.method !== "tools/call") return [];
    const params = message.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
    return typeof params?.name === "string" ? [{ name: params.name, args: params.arguments ?? {} }] : [];
  });
  const denied = (code: string) => {
    // Bound audit writes for oversized batches refused before dispatch.
    for (const { name, args } of tools.slice(0, perMinute)) if (isAction(name)) actionAudit(call, name, args, "refused", code);
  };

  /* Calls a minute per access token, counted in the team store, so a restart
     or a second Viewer process shares the same budget. Every request message
     counts; notifications are free. A management grant gets more, because an
     agent steering the board reads and writes in parallel bursts. */
  const perMinute = manage ? MANAGE_CALLS_PER_MINUTE : OBSERVER_CALLS_PER_MINUTE;
  const weight = Math.max(1, messages.filter((message) => message.method === "tools/call" || message.id !== undefined && message.id !== null).length);
  const calls = records.countCall(tokenHash, now, RATE_WINDOW_MS, weight);
  if (calls > perMinute) {
    denied("rate_limited");
    if (calls - weight <= perMinute) records.audit("rate_limited", now, { grantId: grant.id, clientId: grant.clientId, memberId: member.id });
    return refusal(429, -32000, `Rate limit: at most ${perMinute} calls a minute per access token.`, { "retry-after": "60" });
  }
  records.touchGrant(grant.id, now);

  const forbidden = tools.find(({ name }) => isAction(name) ? !act && !(manage && VIEWER_TOOL_NAMES.has(name))
    : !manage && VIEWER_TOOL_NAMES.has(name));
  if (forbidden) {
    denied("insufficient_scope");
    const required = isAction(forbidden.name) ? ACT_SCOPE : MANAGE_SCOPE;
    if (!isAction(forbidden.name)) records.audit("call", now, { grantId: grant.id, clientId: grant.clientId, memberId: member.id,
      detail: { tool: forbidden.name, outcome: "refused", code: "insufficient_scope" } });
    return insufficientScope(origin, `${forbidden.name} needs the ${required} scope; reconnect and grant the requested permission`);
  }
  // The SDK refuses malformed arguments before the callback. Audit the
  // refusal here and keep a mixed batch from partially executing.
  if (act && tools.some(({ name, args }) => isAction(name) && !ACTIONS[name].input.safeParse(args).success)) {
    denied("invalid_arguments");
    return refusal(400, -32602, "Invalid action arguments. Check tools/list for the allowed fields and actions.");
  }

  const principal = (testDependencies?.principal ?? observerPrincipal)(store, member.id);
  const server = observerServer(principal, sources(), (name, outcome, ms) => {
    records.audit("call", oauthNow(), { grantId: grant.id, clientId: grant.clientId, memberId: member.id, detail: { tool: name, outcome, ms: Math.round(ms) } });
  }, manage, act);
  try {
    if (manage || act) {
      let service: McpToolService;
      try { service = await viewerService(); }
      catch { denied("service_unavailable"); return refusal(503, -32002, `The ${PRODUCT_NAME} tool service is not available yet; retry the call.`, { "retry-after": "1" }); }
      if (act) registerActions(server, call, tokenHash, service, request.signal);
      else registerViewerMcpTools(server, managedService(service, call), TEXT_ONLY_MCP_TOOL_NAMES,
        mcpTextResultClient(request.headers.get("user-agent")?.split("/", 1)[0]));
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
    await server.connect(transport);
    const response = await transport.handleRequest(request, {
      parsedBody: parsed,
      /* The caller every Delegatus tool resolves: the member behind the grant,
         with no launch capability, conversation or process to stand for it. */
      ...(manage ? { authInfo: { token: `oauth:${grant.id}`, clientId: MCP_HTTP_CLIENT_ID, scopes: grant.scope.split(" "),
        extra: { oauthMember: { memberId: member.id, grantId: grant.id }, cancelSignal: () => request.signal } } } : {}),
    });
    return withOAuthCors(response);
  } finally {
    await server.close().catch(() => undefined);
  }
}
