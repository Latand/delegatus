/** A refusal before tool dispatch carries no JSON-RPC request identity. */
export function mcpHttpRefusal(status: number, code: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

export const MCP_REFUSAL_HEADER = "x-delegatus-mcp-refusal";
export const MCP_CHECK_HEADER = "x-delegatus-mcp-check";
export const MCP_REFUSAL_LABELS: readonly string[] = ["caller-identification", "tool-service", "capability-unknown"];
export const MCP_CHECK_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Every answer on the agents' MCP endpoint ends its connection.
 *
 * Agent CLIs keep their fetch connections in a keep-alive pool, and the
 * Viewer's `node:http` server closes a connection after it has idled for its
 * keep-alive timeout (5 s by default; Bun closes it at about 6 s). When the
 * agent's next tool call takes a pooled connection just as the Viewer closes
 * it, the call is lost before any handler sees it, and the agent receives a
 * bare "ECONNRESET: The socket connection was closed unexpectedly" with no
 * outcome. In the transcripts from 15 to 19 December 2026, 62 of 89 such resets
 * followed 4–7 s of idleness on the agent's connection, at the Viewer's idle
 * close.
 *
 * Closing after the answer leaves no idle connection for that race: the client
 * reads the whole answer, sees `Connection: close` and opens a fresh connection
 * for its next call. A new loopback connection costs far less than one lost
 * write. Only the route can do this: Next drops `connection` from answers the
 * perimeter (`src/proxy.ts`) returns itself, as one of its forbidden headers.
 */
export function closingMcpConnection<T extends Response>(response: T): T {
  try {
    response.headers.set("connection", "close");
    return response;
  } catch {
    // An immutable header list (a forwarded fetch answer) is copied once.
    const copy = new Response(response.body, response);
    copy.headers.set("connection", "close");
    return copy as T;
  }
}
