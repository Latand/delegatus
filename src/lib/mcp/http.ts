import { requestWorkload } from "@/lib/requestWorkload";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { readRequestBody, requestBodyTooLargeMessage } from "@modelcontextprotocol/sdk/server/requestBody.js";
import crypto from "node:crypto";
import type { NextRequest } from "next/server";

import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { jsonRpcMessages, TASK_EXECUTOR_TOOLS, viewerTaskExecutor } from "./taskExecutor";
import { mcpHttpRefusal as refusal, MCP_REFUSAL_HEADER, MCP_CHECK_HEADER, MCP_CHECK_PATTERN } from "./httpResponse";
import { MCP_MAX_REQUEST_BODY_BYTES } from "./inputLimits";
import { logCallerIdentificationError } from "./callerIdentification";
import { SHOW_VISUAL } from "@/lib/visual/tool";

import {
  createProductionViewerMcpService,
  createViewerMcpServer,
  mcpTextResultClient,
  mcpToolResponse,
  MCP_HTTP_CLIENT_ID,
  MCP_TOOL_NAMES,
  taskExecutorFailure,
  taskExecutorReplyLost,
  isMutatingMcpTool,
  type McpToolName,
  type McpToolService,
} from "./server";

/**
 * The Viewer MCP tool surface over Streamable HTTP, served from the Viewer's
 * own process at `/api/mcp`.
 *
 * Every agent used to start its own `bin/mcp-server.mjs` over stdio, one Bun
 * process each. This endpoint serves the same tools, schemas, per-call policy
 * and receipts from one place. It is stateless: each POST builds a server and
 * a transport for that request alone, with no stored sessions. Initialization
 * returns an opaque Mcp-Session-Id that clients echo on calls and cancels; it
 * namespaces cancellation across connections and needs no session lookup after
 * a Viewer restart. Idempotency lives where it always has, in the
 * shared receipt store keyed by clientRequestId.
 *
 * Identity is the caller's spawn capability, presented in the
 * `x-llv-spawn-capability` header (never in Authorization, which the stable
 * listener rewrites when it vouches for loopback). The capability is the same
 * per-launch secret the stdio server reads from its inherited environment: the
 * registry holds only its digest, a relaunch rotates it and clears the old one,
 * and it resolves to exactly one conversation. A migration also keeps a pending
 * successor digest valid beside the predecessor's until commit. A presented
 * capability that is malformed, unknown or rotated away is refused before
 * dispatch. Without one, Linux adapters prove their kernel peer and exact
 * request body; compatibility adapters authenticate as the MCP service and
 * retain unidentified authority. The tool policy still resolves native proof
 * and operator approval before permitting an operation.
 *
 * The capability identifies. A keyed installation additionally requires the
 * access key or the purpose-separated local MCP credential at the perimeter.
 * The latter admits only loopback MCP, with the same per-call identity rules.
 */

const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CONNECTION_HEADER = "mcp-session-id";
const CONNECTION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

class McpBodyTooLargeError extends Error {}

// All three ingress paths parse locally for identity, cancellation and task
// routing. The transport's maxRequestBodySize is bypassed by parsedBody, so
// use its bounded reader before any local JSON.parse or native peer proof.
async function boundedBodyText(request: Request): Promise<string> {
  const body = await readRequestBody(request, MCP_MAX_REQUEST_BODY_BYTES);
  if (body.tooLarge) throw new McpBodyTooLargeError();
  return body.text;
}

function bodyTooLarge(): Response {
  return refusal(413, -32000, requestBodyTooLargeMessage(MCP_MAX_REQUEST_BODY_BYTES));
}

export interface McpHttpDependencies {
  service: () => Promise<McpToolService>;
  /** The conversation a capability belongs to, or null when none does. */
  conversationForCapability: (capability: string) => string | null;
  /** Whether the external relay launched the conversation; none when absent. */
  relayLaunched?: (conversationId: string) => boolean;
}

const SERVICE_KEY = Symbol.for("llv.mcp.httpService");

/** One tool service per Viewer process, shared by every request, including
    the external OAuth endpoint's (`./observer/http.ts`). Held on `globalThis`
    so every bundle that serves the route shares it. */
export function productionService(): Promise<McpToolService> {
  const holder = globalThis as typeof globalThis & { [SERVICE_KEY]?: Promise<McpToolService> };
  const existing = holder[SERVICE_KEY];
  if (existing) return existing;
  const created = createProductionViewerMcpService(false);
  holder[SERVICE_KEY] = created;
  /* A service that failed to build is not cached: the next request tries again. */
  created.catch(() => {
    if (holder[SERVICE_KEY] === created) delete holder[SERVICE_KEY];
  });
  return created;
}

async function productionConversationForCapability(capability: string): Promise<string | null> {
  return viewerTaskExecutor().identifyCapability(capability);
}

/** Whether an answer depends on where the caller is read: what a session is told
    about the tools (`initialize` and the list), and the figure tool itself.
    Every other call is spared the lookup. */
function aboutFigures(message: { method?: unknown; params?: unknown }): boolean {
  return message.method === "initialize" || message.method === "tools/list"
    || (message.method === "tools/call" && (message.params as { name?: unknown } | undefined)?.name === SHOW_VISUAL);
}

/** Whether the caller's answers are read in Delegatus, which draws figures. The
    relay's own conversations answer in Telegram. */
async function drawsFigures(conversationId: string): Promise<boolean> {
  return !(testDependencies ? testDependencies.relayLaunched?.(conversationId) ?? false : await viewerTaskExecutor().relayLaunched(conversationId));
}

const INFLIGHT_KEY = Symbol.for("llv.mcp.httpInflight");

/**
 * The calls in progress over this endpoint, by caller, connection and JSON-RPC id, so a
 * client's `notifications/cancelled` can reach the call it names. Over stdio
 * the cancel and the call share one server; here each POST gets its own, and
 * the cancel always arrives on a later POST than the call. Keyed by the
 * capability too, so an agent can only ever cancel its own calls. Codex's
 * sibling threads share a capability and reuse ids; their cancel notifications
 * omit _meta, but carry the connection header negotiated at initialization.
 */
function inflightCalls(): Map<string, AbortController> {
  const holder = globalThis as typeof globalThis & { [INFLIGHT_KEY]?: Map<string, AbortController> };
  holder[INFLIGHT_KEY] ??= new Map();
  return holder[INFLIGHT_KEY];
}

function inflightKey(capability: string, connectionId: string, requestId: unknown): string {
  return JSON.stringify([capability, connectionId, requestId]);
}

let testDependencies: McpHttpDependencies | null = null;

/** Test seam: a Next route takes no dependency argument. */
export function setMcpHttpDependenciesForTests(dependencies: McpHttpDependencies | null): void {
  testDependencies = dependencies;
}

/** GET (a standalone server-to-client stream) and DELETE (ending a session)
    have nothing to act on in a stateless server; the transport spec answers
    both with 405. */
export function mcpHttpMethodNotAllowed(): Response {
  return refusal(405, -32000, "Method not allowed: this endpoint is stateless and accepts POST only.", { allow: "POST" });
}

export async function handleMcpHttpRequest(request: NextRequest): Promise<Response> {
  /* The proxy authenticates access with the Viewer key or its local MCP
     credential; this gate also refuses a browser's cross-site request.
     Neither access credential replaces the launch identity checked below. */
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;
  const suppliedCheck = request.headers.get(MCP_CHECK_HEADER);
  const check = suppliedCheck?.length === 36 && MCP_CHECK_PATTERN.test(suppliedCheck) ? suppliedCheck : undefined;

  let body: unknown;
  let nativePeer: import("@/lib/processIdentity").ProcessIdentity | undefined;
  let unidentified = false;
  const nativeHeader = request.headers.get("x-delegatus-mcp-peer");
  let capability = request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)?.trim() ?? "";
  if (nativeHeader && !request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) {
    try {
      const raw = await boundedBodyText(request);
      const { verifyNativePeer } = await import("./nativePeer");
      nativePeer = await verifyNativePeer(nativeHeader, raw);
      body = JSON.parse(raw);
      capability = `native:${nativePeer.pid}:${nativePeer.startIdentity}:${nativePeer.bootEpoch}`;
    } catch (error) {
      if (error instanceof McpBodyTooLargeError) return bodyTooLarge();
      return refusal(403, -32001, "The native MCP peer could not be authenticated.");
    }
  }
  if (!nativeHeader && !request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) && request.headers.get("x-delegatus-mcp-unattributed") === "1") {
    const { internalServiceClaim } = await import("@/lib/agent/callerClaims");
    const claim = internalServiceClaim(request, { readOnly: true });
    unidentified = claim.claim === "valid" && claim.service === "mcp";
    if (unidentified) capability = "unidentified-local-mcp";
  }
  if (!nativePeer && !unidentified && !CAPABILITY_PATTERN.test(capability)) {
    return refusal(403, -32001, `The Viewer MCP endpoint requires the ${VIEWER_SPAWN_CAPABILITY_HEADER} header carrying this agent's launch capability.`);
  }
  // Small framed bodies can combine authentication and task dispatch in one
  // executor request. Larger or unframed bodies keep authentication first.
  const length = request.headers.get("content-length");
  let bodyRead = !!nativePeer;
  let parseFailed = false;
  if (!bodyRead && !testDependencies && length !== null && /^\d{1,5}$/.test(length) && Number(length) <= 16_384) {
    bodyRead = true;
    try { body = JSON.parse(await boundedBodyText(request)); }
    catch (error) {
      if (error instanceof McpBodyTooLargeError) return bodyTooLarge();
      parseFailed = true;
    }
  }
  const earlyMessages = bodyRead && !parseFailed ? jsonRpcMessages(body) : [];
  const earlyTool = earlyMessages.length === 1 && earlyMessages[0]?.method === "tools/call"
    ? (earlyMessages[0].params as { name?: unknown } | undefined)?.name : undefined;
  const executorAuthenticates = !testDependencies && typeof earlyTool === "string" && TASK_EXECUTOR_TOOLS.has(earlyTool);
  let conversationId: string | null;
  try {
    // Native identity and approval are resolved by the full tool policy using
    // this authenticated peer's ancestry. A PID alone grants no tool access.
    conversationId = executorAuthenticates ? null : nativePeer || unidentified ? "local-peer" : testDependencies
      ? testDependencies.conversationForCapability(capability)
      : await productionConversationForCapability(capability);
  } catch (error) {
    logCallerIdentificationError(error, capability, "failed", { check });
    return refusal(503, -32002, "The Viewer could not read its agent registry to identify this caller; retry the call.", { "retry-after": "1", [MCP_REFUSAL_HEADER]: "caller-identification" });
  }
  if (!executorAuthenticates && !conversationId) {
    return refusal(403, -32001, "This launch capability names no current agent: it is unknown or was rotated by a later launch.", { [MCP_REFUSAL_HEADER]: "capability-unknown" });
  }

  let service: McpToolService;
  try {
    service = await (testDependencies ? testDependencies.service() : productionService());
  } catch (error) {
    logCallerIdentificationError(error, capability, "failed", { check, phase: "tool-service" });
    return refusal(503, -32002, "The Viewer MCP tool service is not available yet; retry the call.", { [MCP_REFUSAL_HEADER]: "tool-service" });
  }

  try {
    if (parseFailed) throw new Error("invalid JSON");
    if (!bodyRead) body = JSON.parse(await boundedBodyText(request));
  } catch (error) {
    if (error instanceof McpBodyTooLargeError) return bodyTooLarge();
    return refusal(400, -32700, "Parse error: the request body is not JSON.");
  }
  const messages = jsonRpcMessages(body);
  if (messages.length > 1 && messages.some(message => {
    if (message.method !== "tools/call") return false;
    const params = message.params as { name?: unknown; arguments?: { action?: unknown } } | undefined;
    return params?.name === "recorded_check" && params.arguments?.action === "read";
  })) {
    return refusal(400, -32600, "recorded_check receipt reads must be sent outside a JSON-RPC batch.");
  }
  let figures = true;
  if (conversationId && conversationId !== "local-peer" && messages.some(aboutFigures)) {
    try { figures = await drawsFigures(conversationId); }
    catch (error) {
      logCallerIdentificationError(error, capability, "failed", { check });
      return refusal(503, -32002, "The Viewer could not read its agent registry to identify this caller; retry the call.", { "retry-after": "1", [MCP_REFUSAL_HEADER]: "caller-identification" });
    }
  }
  const connectionId = request.headers.get(CONNECTION_HEADER) ?? "";
  if (connectionId && !CONNECTION_PATTERN.test(connectionId)) {
    return refusal(400, -32600, "The MCP connection identifier is malformed.");
  }
  // Both shipped native HTTP clients send their MCP client name here. This
  // selects presentation only, including for connections opened before deploy.
  const textOnly = mcpTextResultClient(request.headers.get("user-agent")?.split("/", 1)[0]);
  const inflight = inflightCalls();
  /* Reserve each id only once. This also protects clients that connected
     before connection headers were negotiated and still share the legacy
     namespace. Never overwrite the controller of work already admitted. */
  const registered = new Map<string, AbortController>();
  for (const message of messages) {
    /* Initialization cannot be cancelled and has not negotiated a connection
       yet. Sibling clients may initialize concurrently with the same id. */
    if (typeof message.method !== "string" || message.method === "initialize" || message.id === undefined || message.id === null) continue;
    const key = inflightKey(capability, connectionId, message.id);
    if (inflight.has(key) || registered.has(key)) {
      return refusal(409, -32600, "A request with this id is already in progress on this connection; use a distinct id.");
    }
    registered.set(key, new AbortController());
  }
  for (const [key, controller] of registered) inflight.set(key, controller);
  for (const message of messages) {
    if (message.method !== "notifications/cancelled") continue;
    const requestId = (message.params as { requestId?: unknown } | undefined)?.requestId;
    if (requestId !== undefined) inflight.get(inflightKey(capability, connectionId, requestId))?.abort(new Error("cancelled by the client"));
  }
  /* Each call in this POST can be ended by the client's later cancel, and all
     of them by the client walking away from this request. */
  const abandon = () => { for (const controller of registered.values()) controller.abort(new Error("the client closed the request")); };
  request.signal.addEventListener("abort", abandon, { once: true });
  if (request.signal.aborted) abandon();

  for (const message of messages) {
    if (message.method !== "tools/call") continue;
    const params = message.params as { name?: unknown; arguments?: { conversationId?: unknown } } | undefined;
    if (typeof params?.name === "string" && (MCP_TOOL_NAMES as readonly string[]).includes(params.name)) {
      requestWorkload.receivedTool(params.name as McpToolName, nativePeer, conversationId, params.arguments?.conversationId);
    }
  }
  // A stateless single-tool POST cannot observe registrations for other tools.
  // Discovery, batches and unknown names keep the SDK catalog.
  const requested = messages.length === 1 && messages[0]?.method === "tools/call"
    ? (messages[0].params as { name?: unknown } | undefined)?.name : undefined;
  const tools = typeof requested === "string" && (MCP_TOOL_NAMES as readonly string[]).includes(requested)
    ? [requested as McpToolName] : undefined;
  let server: ReturnType<typeof createViewerMcpServer> | undefined;
  try {
    if (!testDependencies && typeof requested === "string" && TASK_EXECUTOR_TOOLS.has(requested)) {
      try {
        // Keep ingress parsing and executor admission on separate loop turns.
        await new Promise<void>(resolve => setImmediate(resolve));
        const signal = registered.get(inflightKey(capability, connectionId, messages[0]?.id))?.signal ?? request.signal;
        const taskCaller = nativePeer ? { nativePeer } : unidentified ? { paginationIdentity: connectionId || crypto.randomUUID() } : { capability };
        const callOnce = () => requestWorkload.withTool(requested as McpToolName, () => viewerTaskExecutor().callHttpTool(requested, body, request, taskCaller, { signal }));
        try { return await callOnce(); }
        catch (error) {
          /* The executor stopped before its reply. The receipt under the
             caller's own key answers the same call once more (#3757). */
          const keyed = typeof (messages[0]?.params as { arguments?: { clientRequestId?: unknown } } | undefined)?.arguments?.clientRequestId === "string";
          if (!taskExecutorReplyLost(error) || !isMutatingMcpTool(requested as McpToolName) || !keyed || signal.aborted) throw error;
          return await callOnce();
        }
      } catch (error) {
        const args = (messages[0]?.params as { arguments?: unknown } | undefined)?.arguments;
        const result = taskExecutorFailure(requested, args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {}, error);
        return Response.json({ jsonrpc: "2.0", id: messages[0]?.id, result: mcpToolResponse(result, textOnly) });
      }
    }
    server = createViewerMcpServer({ callTool: (name, args, context) =>
      (MCP_TOOL_NAMES as readonly string[]).includes(name)
        ? requestWorkload.withTool(name as McpToolName, () => service.callTool(name, args, context))
        : service.callTool(name, args, context) }, tools, textOnly, figures);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true,
      maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
    await server.connect(transport);
    const response = await transport.handleRequest(request, {
      parsedBody: body,
      authInfo: {
        token: capability,
        clientId: MCP_HTTP_CLIENT_ID,
        scopes: [],
        extra: { nativePeer, unidentified, paginationIdentity: unidentified ? connectionId || crypto.randomUUID() : undefined,
          cancelSignal: (requestId: unknown) => registered.get(inflightKey(capability, connectionId, requestId))?.signal ?? null },
      },
    });
    if (response.ok && messages.length === 1 && messages[0]?.method === "initialize") {
      response.headers.set(CONNECTION_HEADER, crypto.randomUUID());
    }
    return response;
  } finally {
    request.signal.removeEventListener("abort", abandon);
    for (const [key, controller] of registered) {
      if (inflight.get(key) === controller) inflight.delete(key);
    }
    /* JSON-response mode answers only once every response is ready, so the
       request is complete here and nothing is left to stream. */
    await server?.close().catch(() => undefined);
  }
}
