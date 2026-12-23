import { publicOriginForRequest } from "@/lib/publicOrigin";

/*
 * The observer endpoint's OAuth 2.1 surface (docs/design/observer-mcp-oauth.md).
 * Everything here answers only on the configured public origin
 * (`DELEGATUS_PUBLIC_ORIGIN`, legacy `LLV_PUBLIC_ORIGIN`; the Delegatus name
 * wins, see `src/lib/publicOrigin.ts`). Adding it takes a full service restart:
 * a deploy keeps the running service's environment. The runtime host's trusted
 * local entry rewrites `Authorization` for a loopback Host, so a bearer token is
 * only ever read from a request that named the public address.
 */

export const OBSERVER_MCP_PATH = "/api/observer/mcp";
export const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/api/observer/mcp";
export const AUTHORIZATION_SERVER_METADATA_PATH = "/.well-known/oauth-authorization-server";
export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const OAUTH_REVOKE_PATH = "/oauth/revoke";

/** Reads: the ten observer tools. Every grant carries it. */
export const OBSERVER_SCOPE = "delegatus.read";
/** Explicit project actions listed on the consent page. */
export const ACT_SCOPE = "delegatus.act";
/** Management: the whole Delegatus MCP tool surface, acting as the member. */
export const MANAGE_SCOPE = "delegatus.manage";
export const OFFLINE_SCOPE = "offline_access";
export const SUPPORTED_SCOPES = [OBSERVER_SCOPE, ACT_SCOPE, MANAGE_SCOPE, OFFLINE_SCOPE] as const;
/** What the endpoint asks a client to request: reads and management. */
export const REQUESTED_SCOPE = `${OBSERVER_SCOPE} ${ACT_SCOPE}`;

export const ACCESS_TOKEN_MS = 3_600_000;
export const REFRESH_IDLE_MS = 30 * 24 * 3_600_000;
export const GRANT_ABSOLUTE_MS = 180 * 24 * 3_600_000;
export const AUTHORIZATION_CODE_MS = 10 * 60_000;
export const OBSERVER_CALLS_PER_MINUTE = 60;
/** A managing agent works in bursts: a page of cards, then a get_task and an
    update_task for each, several in one parallel batch. Four calls a second
    over a minute covers that without slowing it, and still stops a runaway
    loop within a minute. */
export const MANAGE_CALLS_PER_MINUTE = 240;

export function scopeIncludes(scope: string, name: string): boolean {
  return scope.split(" ").includes(name);
}

/** Paths a signed-out client reaches: discovery, registration, the token and
    revocation endpoints and the MCP endpoint, which checks its own bearer. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  OBSERVER_MCP_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  AUTHORIZATION_SERVER_METADATA_PATH,
  OAUTH_TOKEN_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
]);

/** The exact public OAuth paths, matched whole. Never a prefix. */
export function isOAuthPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname);
}

/** Every path this surface serves, the consent page included. */
export function isOAuthPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname) || pathname === OAUTH_AUTHORIZE_PATH;
}

/** The public origin (`https://host[:port]`) when the request's Host names it, else null. */
export function oauthOrigin(request: { headers: Headers }): string | null {
  return publicOriginForRequest(request)?.origin ?? null;
}

export function observerResource(origin: string): string {
  return `${origin}${OBSERVER_MCP_PATH}`;
}

export function protectedResourceMetadataUrl(origin: string): string {
  return `${origin}${PROTECTED_RESOURCE_METADATA_PATH}`;
}

/** Redirect URIs a client may register: Claude's hosted callback, and a
    loopback callback on any port for desktop clients and the MCP Inspector. */
const LOOPBACK_CALLBACK_PATHS: ReadonlySet<string> = new Set(["/callback", "/oauth/callback"]);

export function allowedRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.hash || value.includes("#")) return false;
  if (url.protocol === "https:") return url.hostname === "claude.ai" && url.port === "" && url.pathname === "/api/mcp/auth_callback" && !url.search;
  if (url.protocol !== "http:") return false;
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return false;
  return LOOPBACK_CALLBACK_PATHS.has(url.pathname) && !url.search;
}

/** The registered redirect URI a requested one matches, or null. An https
    redirect matches only exactly. An http loopback redirect also matches a
    registered one with the same scheme, host and path on any port (RFC 8252
    §7.3): a native client such as Claude Code registers
    `http://localhost/callback` and listens on an ephemeral port. The requested
    URI must itself be allowed and written in its canonical form, so the code
    issued for it is redirected to exactly the string that was asked for. */
export function matchingRedirectUri(registered: readonly string[], requested: string): string | null {
  if (registered.includes(requested)) return requested;
  if (!allowedRedirectUri(requested)) return null;
  const asked = new URL(requested);
  if (asked.protocol !== "http:" || asked.href !== requested) return null;
  return registered.find((uri) => {
    const own = new URL(uri);
    return own.protocol === "http:" && own.hostname === asked.hostname && own.pathname === asked.pathname && own.search === asked.search;
  }) ?? null;
}

/** The scope a request asked for, or null when it names one we do not grant.
    No scope means the read scope, which every grant also carries, so a token
    issued before management existed keeps its tools. */
export function grantedScope(requested: unknown): string | null {
  if (requested === undefined || requested === null || requested === "") return OBSERVER_SCOPE;
  if (typeof requested !== "string") return null;
  const names = new Set(requested.split(" ").filter(Boolean));
  for (const name of names) if (!(SUPPORTED_SCOPES as readonly string[]).includes(name)) return null;
  // Never combine a limited grant with the unrestricted registry.
  if (names.has(ACT_SCOPE) && names.has(MANAGE_SCOPE)) return null;
  names.add(OBSERVER_SCOPE);
  return SUPPORTED_SCOPES.filter((name) => names.has(name)).join(" ");
}

/** Headers every public OAuth and MCP answer carries. Tokens travel in the
    Authorization header, never in a cookie, so any origin may call. */
export const OAUTH_CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-session-id",
  "access-control-max-age": "600",
};

export function withOAuthCors(response: Response): Response {
  for (const [name, value] of Object.entries(OAUTH_CORS_HEADERS)) response.headers.set(name, value);
  return response;
}

export function oauthPreflight(): Response {
  return withOAuthCors(new Response(null, { status: 204 }));
}

export function oauthNotFound(): Response {
  return Response.json({ error: "not_found" }, { status: 404, headers: { "cache-control": "no-store" } });
}
