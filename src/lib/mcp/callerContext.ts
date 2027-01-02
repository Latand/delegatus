import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Who is calling, for a tool call that arrived over the Viewer's shared HTTP
 * endpoint (`/api/mcp`).
 *
 * The stdio server runs one process per agent, so its caller is a fact about
 * the PROCESS: the spawn capability in its inherited environment and the
 * process tree it hangs under. The shared endpoint serves every agent from the
 * Viewer's own process, where neither exists — the Viewer's environment names
 * no agent and its ancestry leads to no agent host. So the identity travels
 * with the request instead: the capability the agent presented, authenticated
 * by the route before the call started, is bound to the call's async context
 * here, and the resolvers that read the environment and the process tree for a
 * stdio call read this in its place.
 *
 * Kept on `globalThis` because a Next route and the modules it imports can be
 * split across bundles, and a module-level instance would not be shared.
 */
export interface McpHttpCaller {
  /** The per-agent spawn capability the request presented. Never logged. */
  capability?: string;
  /** Kernel-authenticated native stdio peer; checked again before each use. */
  nativePeer?: import("@/lib/processIdentity").ProcessIdentity;
  /** Connection identity for authenticated compatibility adapters without agent identity. */
  paginationIdentity?: string;
  /** The team member who consented to an OAuth grant on the external MCP
      endpoint (`src/lib/mcp/observer/http.ts`). Set only by that route after
      it verified the bearer, the grant and the member; never by a header. The
      call runs with that member's authority: the owner's is installation-wide,
      another member's is held to their workspaces by `withWorkspaceMcpFence`. */
  oauthMember?: { memberId: string; grantId: string; action?: never } | import("@/lib/oauth/actionAuthority").ActionCaller;
}

const STORE_KEY = Symbol.for("llv.mcp.httpCaller");

function store(): AsyncLocalStorage<McpHttpCaller> {
  const holder = globalThis as typeof globalThis & { [STORE_KEY]?: AsyncLocalStorage<McpHttpCaller> };
  holder[STORE_KEY] ??= new AsyncLocalStorage<McpHttpCaller>();
  return holder[STORE_KEY];
}

/** Run one tool call as the authenticated HTTP caller. */
export function runAsMcpHttpCaller<T>(caller: McpHttpCaller, operation: () => T): T {
  return store().run(caller, operation);
}

/** The HTTP caller of the call in progress, or null for a stdio call. */
export function currentMcpHttpCaller(): McpHttpCaller | null {
  return store().getStore() ?? null;
}

/** One lazy resolution per dependency owner and tool call. The async scope is
 * discarded with the call, so parallel callers and receipt replays never share it. */
const RESOLUTION_KEY = Symbol.for("llv.mcp.callerResolution");
type Resolutions = Map<object, Map<string, unknown>>;
function resolutions(): AsyncLocalStorage<Resolutions> {
  const holder = globalThis as typeof globalThis & { [RESOLUTION_KEY]?: AsyncLocalStorage<Resolutions> };
  return holder[RESOLUTION_KEY] ??= new AsyncLocalStorage<Resolutions>();
}
export function runWithMcpCallerResolution<T>(operation: () => T): T {
  return resolutions().run(new Map(), operation);
}
export function resolveMcpCallerValue<T>(owner: object, key: string, resolve: () => T): T {
  const scope = resolutions().getStore();
  if (!scope) return resolve();
  let values = scope.get(owner);
  if (!values) scope.set(owner, values = new Map());
  if (!values.has(key)) values.set(key, resolve());
  return values.get(key) as T;
}
