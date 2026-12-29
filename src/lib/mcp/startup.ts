import type { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { setTimeout as pause } from "node:timers/promises";
import { controlFetch } from "./controlTransport";
import { existingInternalServiceHeaders } from "@/lib/agent/callerClaims";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { stateDir } from "@/lib/configDir";
import { deadlineSignal } from "@/lib/deadline";
import { viewerControlOrigin, viewerControlToken } from "./controlEndpoint";
import { MCP_CHECK_HEADER, MCP_REFUSAL_HEADER, MCP_REFUSAL_LABELS } from "./httpResponse";
import { SHOW_VISUAL } from "@/lib/visual/tool";
import { MCP_INITIALIZE_DEADLINE_ENV } from "./initializeDeadline";
import { MCP_TOOL_CATALOG_CAPABILITY } from "./toolCatalog";

/** What the Viewer says to a session whose answers are read where no figure is
 * drawn: its instructions leave figures out, and so does its catalog. */
type PlainSurface = { instructions: string };

function plainSurface(result: { capabilities?: { experimental?: Record<string, unknown> }; instructions?: unknown }): PlainSurface | null {
  const catalog = result.capabilities?.experimental?.[MCP_TOOL_CATALOG_CAPABILITY] as { tools?: unknown } | undefined;
  return Array.isArray(catalog?.tools) && !catalog.tools.includes(SHOW_VISUAL) && typeof result.instructions === "string"
    ? { instructions: result.instructions } : null;
}

/** The id prefix `bin/mcp-server.mjs` gives an initialize it replays into a
 * new child after its client already has the first answer. */
const REPLAYED_INITIALIZE = "llv-reinitialize-";

/** The Viewer authenticates the launch capability, including successor
 * generations. No registry import, tool execution or local identity cache. */
async function checkCapability(method: "initialize" | "tools/list", signal: AbortSignal, request: typeof controlFetch, remaining = Infinity): Promise<PlainSurface | null> {
  const capability = process.env.LLV_SPAWN_CAPABILITY;
  // Interactive clients without a launch capability retain native attribution.
  if (capability === undefined) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(capability)) throw new Error("spawn capability is malformed");
  const origin = viewerControlOrigin();
  const endpoint = new URL("/api/mcp", origin);
  if (endpoint.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
    throw new Error("spawn capability requires a loopback Viewer control endpoint");
  }
  const check = crypto.randomUUID();
  const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", [MCP_CHECK_HEADER]: check,
    origin: endpoint.origin, "sec-fetch-site": "same-origin", [VIEWER_SPAWN_CAPABILITY_HEADER]: capability, ...existingInternalServiceHeaders("mcp") });
  const token = viewerControlToken(process.env, origin);
  if (token) headers.set("authorization", `Bearer ${token}`);
  const deadline = deadlineSignal(Math.min(10_000, remaining), { signal });
  let failure = "Viewer control is unavailable";
  let retryable = true;
  try {
    const response = await request(endpoint, { method: "POST", redirect: "error", headers, signal: deadline.signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: "viewer-mcp-startup", method: "initialize",
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "delegatus-stdio", version: "1" } } }) });
    if (!response.ok) {
      retryable = [502, 503, 504].includes(response.status);
      const supplied = response.headers.get(MCP_REFUSAL_HEADER);
      const label = supplied && MCP_REFUSAL_LABELS.includes(supplied) ? supplied : "unlabelled";
      failure = `spawn capability could not be resolved by the Viewer (HTTP ${response.status}, ${label})`;
      await response.body?.cancel();
      throw new Error(failure);
    }
    retryable = false;
    failure = "Viewer initialization could not be decoded";
    const result = await response.json() as { result?: { capabilities?: { tools?: unknown; experimental?: Record<string, unknown> }; instructions?: unknown } };
    failure = "Viewer initialization is missing the tool capability";
    if (!result.result?.capabilities?.tools) throw new Error(failure);
    return plainSurface(result.result);
  } catch (error) {
    // A reset can also arrive after HTTP headers, while decoding the body.
    // Invalid JSON stays decisive; a failed stream or deadline is transient.
    if (failure === "Viewer initialization could not be decoded"
      && ((error instanceof Error && !(error instanceof SyntaxError)) || deadline.signal.aborted)) retryable = true;
    // Do not retain a response body or credentials from a failed endpoint.
    throw Object.assign(new Error(`spawn capability verification failed: ${failure}; ${method} check ${check}`), { retryable });
  } finally { deadline.release(); }
}

/** Preserve the SDK's initialize handler and tool schemas. Refuse discovery
 * before it reaches that handler when the launch cannot identify itself. Each
 * discovery rechecks authority, so rotation also invalidates a connected pipe. */
export function guardViewerMcpStartup(transport: StdioServerTransport, request = controlFetch): void {
  let verified = false;
  let plain: PlainSurface | null = null;
  /** The discovery requests in progress, whose answers this surface may shorten. */
  const discovery = new Map<string | number, string>();
  const lifetime = new AbortController();
  const close = transport.close.bind(transport);
  transport.close = async () => { lifetime.abort(); await close(); };
  const launchDeadline = Number(process.env[MCP_INITIALIZE_DEADLINE_ENV]);
  const check = async (method: "initialize" | "tools/list", id: string | number) => {
    // The launch deadline bounds the first start. A launcher older than this
    // release still passes it to every later child, long after it expired.
    const replayed = typeof id === "string" && id.startsWith(REPLAYED_INITIALIZE);
    const coldLaunch = !verified && !replayed && method === "initialize" && process.env.LLV_SPAWN_CAPABILITY !== undefined
      && Number.isSafeInteger(launchDeadline) && launchDeadline > 0;
    if (!verified && !coldLaunch) {
      plain = await checkCapability(method, lifetime.signal, request);
      verified = true;
      return;
    }
    const remaining = () => coldLaunch ? Math.max(0, launchDeadline - Date.now()) : Infinity;
    // A running CLI rediscovers after a release change. A transient discovery
    // error can retire its MCP registration permanently. Keep that request
    // pending through the relaunch, below the SDK's 60-second request timeout.
    // A cold launch instead spends the time left by its setup owner. Both
    // paths recheck authority through the Viewer on every attempt.
    const recoveryMs = coldLaunch ? remaining() : 55_000;
    const expired = () => new Error("Viewer MCP initialize exceeded the structured launch deadline");
    if (recoveryMs === 0) throw expired();
    const recovery = deadlineSignal(recoveryMs, { signal: lifetime.signal });
    try {
      let delay = 200;
      for (;;) {
        try {
          const attemptMs = remaining();
          if (attemptMs === 0) throw expired();
          plain = await checkCapability(method, recovery.signal, request, attemptMs);
          if (coldLaunch) {
            if (remaining() === 0) throw expired();
            recovery.signal.throwIfAborted();
            verified = true;
          }
          return;
        }
        catch (error) {
          if (recovery.signal.aborted || !(error instanceof Error) || !("retryable" in error) || !error.retryable) throw error;
          const wait = Math.min(delay, remaining());
          if (wait <= 0) throw error;
          try { await pause(wait, undefined, { signal: recovery.signal }); }
          catch { throw error; } // Keep the safe failure class and check correlation on deadline/close.
          if (remaining() === 0 || recovery.signal.aborted) throw error;
          delay = Math.min(delay * 2, 1_000);
        }
      }
    } finally { recovery.release(); }
  };
  const send = transport.send.bind(transport);
  transport.send = message => {
    const method = "id" in message && message.id !== undefined ? discovery.get(message.id) : undefined;
    if (method === undefined) return send(message);
    discovery.delete((message as { id: string | number }).id);
    if (!plain || !("result" in message)) return send(message);
    const result = message.result as { tools?: { name: string }[] };
    return send({ ...message, result: method === "initialize" ? { ...result, instructions: plain.instructions }
      : { ...result, tools: result.tools?.filter(tool => tool.name !== SHOW_VISUAL) } });
  };
  const start = transport.start.bind(transport);
  transport.start = async () => {
    const receive = transport.onmessage;
    transport.onmessage = message => {
      if (!("method" in message) || !["initialize", "tools/list"].includes(message.method) || !("id" in message)) {
        receive?.(message);
        return;
      }
      discovery.set(message.id, message.method);
      void check(message.method as "initialize" | "tools/list", message.id).then(() => receive?.(message), error => transport.send({ jsonrpc: "2.0", id: message.id,
        error: { code: -32002, message: `Viewer MCP: ${error instanceof Error ? error.message : "startup failed"}; state directory ${stateDir()}` } }))
        .catch(error => transport.onerror?.(error instanceof Error ? error : new Error("MCP startup reply failed")));
    };
    await start();
  };
}
