import { NextResponse, type NextRequest } from "next/server";

import { rejectForeignHost } from "@/lib/sameOrigin";
import { OPERATOR_COOKIE, soloBrowserSession } from "@/lib/agent/operatorSession";

import { agentCapabilityClaim, internalServiceClaim } from "@/lib/agent/callerClaims";
import { isOAuthPublicPath, OAUTH_AUTHORIZE_PATH, oauthOrigin } from "@/lib/oauth/config";

import { MEMBER_REQUIRED_CODE } from "./contract";
import { MEMBER_COOKIE, verifySessionValue } from "./sessions";
import { existingTeamStore } from "./store";
import { hasWorkspaceMembership } from "./workspaceAccess";
import { workspaceRouteDecision } from "./workspaceRoutes";

/*
 * The identity gate (§4.2): called by `src/proxy.ts` after the perimeter has
 * admitted the connection. Solo page entry establishes a session cookie.
 * In team mode a browser without a live member session is sent to /sign-in,
 * and any other request is answered 401 member_required.
 *
 * It sets no header for anything downstream to trust: a route that needs the
 * member reads the same cookie again (`teamActor`).
 */

/* What a signed-out person needs, in two kinds. The sign-in endpoints each
   check what they need themselves, so any method reaches them, and so does the
   frame path the perimeter already exempts. The pages, and the static assets
   they load, are only ever read: Next runs a server action on whatever page
   path a `Next-Action` POST arrives at, so a page exemption that admitted a
   write would open every "use server" function to anyone who can reach the
   address.

   The endpoints are matched as the routes they are, never as a prefix: a
   path under a prefix that no route serves falls through to the not-found
   page, and Next runs a form action posted there with no header at all, from
   the `$ACTION_ID_…` field of a multipart body. The frame path is one
   catch-all route, so every path under it is that route. */
const SIGN_IN_ENDPOINTS = /^\/api\/team\/(?:public|session\/(?:approve|passkey|handoff|sign-out|(?:approval|telegram)(?:\/[^/]+)?)|join\/[^/]+)$/;
/* The observer endpoint's OAuth surface (docs/design/observer-mcp-oauth.md),
   beside the sign-in endpoints and for the same reason: each handler checks
   what it needs itself. The public paths (discovery, registration, token,
   revocation and the MCP endpoint, which reads its own bearer) admit a
   signed-out client; the consent page reads the member's session itself, so
   only the identity gate lets it through. All of them are exact paths and
   only on the configured public origin: on any other Host the request is
   judged like every other route, and the handlers answer 404 there anyway. */
function isOAuthPublicEndpoint(request: ExemptRequest): boolean {
  return isOAuthPublicPath(request.nextUrl.pathname) && oauthOrigin(request) !== null;
}

/** Whether this request is the observer's OAuth surface on the public origin,
    the consent page included. Its write-origin rule is each handler's own. */
export function isOAuthEndpoint(request: ExemptRequest): boolean {
  if (request.headers.has("next-action")) return false;
  return (isOAuthPublicPath(request.nextUrl.pathname) || request.nextUrl.pathname === OAUTH_AUTHORIZE_PATH) && oauthOrigin(request) !== null;
}

const FRAME_ENDPOINT_PREFIX = "/api/artifact/frame/";
const EXEMPT_PAGE_PREFIXES = ["/sign-in", "/join/", "/_next/", "/brand/"] as const;
const EXEMPT_EXACT = new Set(["/favicon.ico", "/icon.svg", "/apple-icon", "/manifest.webmanifest", "/robots.txt"]);

/** The pages a signed-out person is shown (the proxy forbids framing them). */
export function isTeamAuthPage(pathname: string): boolean {
  return pathname === "/sign-in" || pathname.startsWith("/join/");
}

type ExemptRequest = Pick<NextRequest, "method" | "headers" | "nextUrl">;

/* A server action names itself with this header; no exemption covers one. */
function carriesServerAction(request: ExemptRequest): boolean {
  return request.headers.has("next-action");
}

function isPageRead(request: ExemptRequest): boolean {
  return (request.method === "GET" || request.method === "HEAD") && !carriesServerAction(request);
}

export function isNativeFormMediaRead(request: ExemptRequest): boolean {
  return isPageRead(request) && request.nextUrl.pathname === "/api/prototype-reviews/media";
}

export function isGateExempt(request: ExemptRequest): boolean {
  const pathname = request.nextUrl.pathname;
  if (carriesServerAction(request)) return false;
  if (isNativeFormMediaRead(request) || SIGN_IN_ENDPOINTS.test(pathname) || pathname.startsWith(FRAME_ENDPOINT_PREFIX) || isOAuthEndpoint(request)) return true;
  return isPageRead(request) && (EXEMPT_EXACT.has(pathname) || EXEMPT_PAGE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix)));
}

/* What a signed-out person needs to reach without the access key, on a team
   install: the sign-in and join pages and their endpoints, and the icons those
   pages draw. Narrower than the gate's list on purpose: `/_next/` (the image
   optimizer, HMR) stays behind the key, and the build's static files never
   reach the proxy at all (its matcher skips `/_next/static`). */
const PERIMETER_PAGE_PREFIXES = ["/sign-in/", "/join/", "/brand/"] as const;

function isPerimeterExempt(request: ExemptRequest): boolean {
  const pathname = request.nextUrl.pathname;
  if (carriesServerAction(request)) return false;
  if (SIGN_IN_ENDPOINTS.test(pathname) || isOAuthPublicEndpoint(request)) return true;
  return isPageRead(request) && (pathname === "/sign-in" || EXEMPT_EXACT.has(pathname) || PERIMETER_PAGE_PREFIXES.some((prefix) => pathname.startsWith(prefix)));
}

function isNavigation(request: NextRequest): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.get("sec-fetch-mode") === "navigate") return true;
  if (request.nextUrl.pathname.startsWith("/api/")) return false;
  return (request.headers.get("accept") ?? "").includes("text/html");
}

export interface TeamGateContext {
  /** The perimeter admitted this request by `Authorization: Bearer`. */
  bearerAuthenticated: boolean;
}

/**
 * The perimeter's question on a team install, asked only for a request that
 * presented no access key: "admit" for the sign-in surface and for a browser
 * with a live member session, and otherwise the answer a signed-out person
 * gets from the identity gate (sign in, or 401 member_required, which every
 * open tab already turns into the sign-in prompt). null means this is not a
 * team install, and the key is required exactly as before.
 *
 * This is what keeps the key away from teammates (§9). A member reaches the
 * Viewer by their session, so no invite or hand-off link has to carry `?k=`,
 * and no link or reply a teammate is given outlives their membership. The key
 * stays with the operator — scripts, the trusted local entry, the owner's own
 * phone — where a bearer read is a read of the operator's own install. An
 * agent a member directed runs as the operator's user and could read the key
 * file, which is why removing someone untrusted also rotates the key.
 */
export function teamPerimeter(request: NextRequest, nowMs = Date.now()): "admit" | NextResponse | null {
  let store;
  try {
    store = existingTeamStore();
    if (!store || !store.hasActiveOwner()) return null;
  } catch {
    return null;
  }
  if (isPerimeterExempt(request)) return "admit";
  try {
    if (verifySessionValue(store, request.cookies.get(MEMBER_COOKIE)?.value, nowMs)) return "admit";
  } catch {
    return null;
  }
  return signedOut(request);
}

function signedOut(request: NextRequest): NextResponse {
  if (isNavigation(request)) {
    const url = request.nextUrl.clone();
    const next = `${request.nextUrl.pathname}${request.nextUrl.search}`;
    url.pathname = "/sign-in";
    url.search = "";
    if (next !== "/") url.searchParams.set("next", next);
    return NextResponse.redirect(url, 307);
  }
  return NextResponse.json({ error: "sign in required", code: MEMBER_REQUIRED_CODE }, { status: 401 });
}

/** null = pass; otherwise the response to send instead. */
export function teamGate(request: NextRequest, context: TeamGateContext, nowMs = Date.now()): NextResponse | null {
  const pathname = request.nextUrl.pathname;
  if (isGateExempt(request)) return null;
  let store;
  try {
    store = existingTeamStore();
    if (!store || !store.hasActiveOwner()) {
      // Solo pages open a session after the perimeter admits them, including the trusted local gateway. APIs cannot mint it.
      if ((!process.env.LLV_TOKEN || context.bearerAuthenticated) && !request.nextUrl.pathname.startsWith("/api/") && isNavigation(request) && !request.headers.has("next-action") && !request.headers.has("x-llv-spawn-capability") && !rejectForeignHost(request)) {
        const response = NextResponse.next();
        response.cookies.set({ name: OPERATOR_COOKIE, value: soloBrowserSession(nowMs), httpOnly: true, sameSite: "strict", path: "/", secure: request.headers.get("x-forwarded-proto") === "https", maxAge: 30 * 24 * 60 * 60 });
        return response;
      }
      return null;
    }
  } catch {
    /* A team store that exists and cannot be read fails closed: letting every
       request through as the unnamed operator is exactly what a team install
       asked not to happen. */
    return pathname.startsWith("/api/")
      ? NextResponse.json({ error: "team sign-in is unavailable: the team store cannot be read", code: "team_store_unavailable" }, { status: 503 })
      : new NextResponse("Team sign-in is unavailable: the team store cannot be read. Run `delegatus team recover` on the host.", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
  }

  /* An agent names itself with its spawn capability and a Viewer process with
     its service tag. Both are VERIFIED here, never taken by shape: the
     capability against the operator's key and the registry, the tag against
     its HMAC. Most routes never ask who is acting, so a claim passed on its
     looks alone would reach them as the unnamed operator, and a revoked
     member could walk back in by writing 43 characters into a header. A
     claim that fails verification is ignored and the request is judged as a
     person below. */
  const reads = request.method === "GET" || request.method === "HEAD";
  if (agentCapabilityClaim(request) === "valid") return null;
  const service = internalServiceClaim(request, { readOnly: true });
  /* A readiness probe (candidate health, the self-update restart) reads the
     page it proves; its tag opens nothing else. */
  if (service.claim === "valid" && (service.service !== "probe" || reads)) return null;

  /* Operator scripts read with the perimeter key, and a browser on the
     runtime host's trusted local entry has it injected. None of them writes
     as a person, so reads pass and the first write asks. On a team install
     the key is the operator's alone: no link a teammate receives carries it
     (`teamPerimeter`), so this is never a teammate's way in (§9). */
  if (context.bearerAuthenticated && reads && !request.cookies.get(MEMBER_COOKIE)?.value) return null;

  try {
    const live = verifySessionValue(store, request.cookies.get(MEMBER_COOKIE)?.value, nowMs);
    if (live) {
      if (live.member.role === "owner") return null;
      const inWorkspace = hasWorkspaceMembership(store, live.member.id);
      if (!pathname.startsWith("/api/")) {
        if (!reads) return workspaceRefusal();
        if (pathname === "/team") return null;
        const workspaceId = /^\/team\/workspaces\/([^/]+)$/.exec(pathname)?.[1];
        if (workspaceId) {
          return store.workspaceExists(workspaceId) && store.workspaceMemberships(live.member.id).some(row => row.workspaceId === workspaceId) ? null : workspaceRefusal();
        }
        if (!inWorkspace) return NextResponse.redirect(new URL("/team", request.url), 307);
        return null;
      }
      const decision = workspaceRouteDecision(pathname);
      if (decision === "team") return null; // Each team handler checks its own member/owner/manager role.
      if ((decision === "project" || decision === "collection") && inWorkspace) return null;
      return workspaceRefusal();
    }
  } catch {
    return NextResponse.json({ error: "team sign-in is unavailable", code: "team_store_unavailable" }, { status: 503 });
  }

  return signedOut(request);
}

function workspaceRefusal(): NextResponse {
  return NextResponse.json({ error: "workspace access denied", code: "workspace_forbidden" }, { status: 403 });
}
