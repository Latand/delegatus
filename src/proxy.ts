import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { installMessages } from "../bin/install-messages.mjs";
import { tokensMatch } from "@/lib/authToken";
import { isNativeFormMediaRead, isOAuthEndpoint, isTeamAuthPage, teamGate, teamPerimeter } from "@/lib/team/gate";
import { statePath } from "@/lib/configDir";
import { activeRestartGate } from "@/lib/selfUpdate/restartGate";
import { rejectCrossOrigin, rejectForeignHost } from "@/lib/sameOrigin";
import { admitsMcpHttpAccess } from "@/lib/mcp/httpAccess";
import { isAlertRouteRequest } from "@/lib/telegram/bot/alertRoute";
import { DIAGRAM_FRAME_BASE } from "@/diagram-frame/protocol";

const AUTH_COOKIE = "llv_auth";
const FRAME_PREFIX = "/api/artifact/frame/";
const DIAGRAM_FRAME_PREFIX = DIAGRAM_FRAME_BASE;
const PEER_ROOT = "/api/peer";
const isPeerRoute = (pathname: string) => pathname === PEER_ROOT || pathname.startsWith(`${PEER_ROOT}/`);
const COOKIE_MAX_AGE_SECONDS = 2_592_000;

function tokenMatches(candidate: string | undefined, token: string): boolean {
  if (candidate === undefined) {
    return false;
  }

  return tokensMatch(candidate, token);
}

function redirectWithCookie(request: NextRequest, token: string): NextResponse {
  const url = request.nextUrl.clone();
  url.searchParams.delete("k");

  const response = NextResponse.redirect(url, 307);
  response.cookies.set({
    name: AUTH_COOKIE,
    value: token,
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: COOKIE_MAX_AGE_SECONDS,
    secure: request.headers.get("x-forwarded-proto") === "https",
  });
  return response;
}

function forbidden(request: NextRequest): NextResponse {
  if (request.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "access denied: key required" }, { status: 403 });
  }

  return new NextResponse(
    "Access denied. Open the link with the key from the terminal where the viewer is running (bunx agent-log-viewer --tailscale).",
    {
      status: 403,
      headers: { "content-type": "text/html; charset=utf-8" },
    },
  );
}

function handoffBlock(request: NextRequest): NextResponse | null {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)
    || (request.method === "POST" && request.nextUrl.pathname === "/api/view/presence")
    || !activeRestartGate(statePath("self-update", "auto-admission.json"))) return null;
  return NextResponse.json({ error: "Automatic update handoff in progress. Retry shortly." }, { status: 503, headers: { "Retry-After": "2" } });
}

/**
 * Two layers, kept apart (docs/design/sign-in-and-team.md D1). The perimeter
 * below decides whether this connection may reach the Viewer at all; the
 * identity gate after it decides which member a browser is, and only on an
 * install that has set up a team — a solo install answers "pass" after one
 * `stat`, exactly as before.
 */
export function proxy(request: NextRequest): NextResponse {
  // Host is a perimeter boundary even on keyless installs, peer routes and
  // signed frames. Credentials never authorize an attacker-chosen DNS name.
  const foreignHost = rejectForeignHost(request);
  if (foreignHost) return foreignHost;
  // Enforce the shared write-origin rule for every API mutation, including
  // handlers whose own authorization is a cookie or bearer token.
  // The observer MCP endpoint is the one API route exempt: it is authorized
  // by an OAuth bearer only, never a cookie, so a cross-site page gains
  // nothing, and a browser-based MCP client calls it from its own origin.
  if (request.nextUrl.pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method) && !isOAuthEndpoint(request)) {
    const crossOrigin = rejectCrossOrigin(request);
    if (crossOrigin) return crossOrigin;
  }
  if (process.env.LLV_PACKAGED_WORKER_FAILED === "1") {
    // Even an unauthenticated readiness probe can see this static message.
    // No routes, API handlers, state, paths or child diagnostics are exposed.
    const language = request.headers.get("accept-language") || process.env.LLV_LANG || "en";
    const lang = /^uk\b/i.test(language) ? "uk" : "en";
    return new NextResponse(installMessages[lang].worker, {
      status: 503,
      headers: {
        "cache-control": "no-store", "content-type": "text/plain; charset=utf-8",
        "content-language": lang, "x-delegatus-failed-component": "mcp-task-worker",
      },
    });
  }
  // The readiness route discloses only this process's public build revision.
  // Its handler still requires the launcher's exact revision, and the normal
  // host check above remains in force. Let it reach the handler even when an
  // install key cannot be represented in an HTTP header.
  if (request.nextUrl.pathname === "/api/ready") return NextResponse.next();
  // These assets previously bypassed the proxy matcher. Keep them loadable
  // without credentials, after checking Host like every other route.
  if (request.nextUrl.pathname.startsWith("/_next/static/") || request.nextUrl.pathname === "/favicon.ico") return NextResponse.next();
  // The diagram render frame's renderer (docs/investigations/intelligent-ui.md,
  // section 3). The sandboxed frame has an opaque origin and fetches it as an
  // anonymous ES module, which is a CORS request: it carries no credential, so
  // it is admitted like the build's other public files, and answers to any
  // origin without allowing credentials.
  if (request.nextUrl.pathname.startsWith(DIAGRAM_FRAME_PREFIX)) {
    const response = NextResponse.next();
    response.headers.set("Access-Control-Allow-Origin", "*");
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  }
  const perimeter = perimeterCheck(request);
  if (perimeter.response) return perimeter.response;
  // The peer family and the host alert route carry their own guards, so the
  // identity gate does not judge them; the restart handoff still does.
  if (isPeerRoute(request.nextUrl.pathname) || isAlertRouteRequest(request)) return handoffBlock(request) ?? NextResponse.next();
  const gated = teamGate(request, { bearerAuthenticated: perimeter.bearer });
  if (gated) return gated;
  const held = handoffBlock(request);
  if (held) return held;
  const response = NextResponse.next();
  /* The sign-in and join pages are never framed: a page that asks a person
     to approve something must not be drawn under someone else's. The OAuth
     consent page sets the same headers on its own answers. */
  if (isTeamAuthPage(request.nextUrl.pathname)) {
    response.headers.set("X-Frame-Options", "DENY");
    response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    response.headers.set("Referrer-Policy", "no-referrer");
  }
  /* The link confirmation grants another install access. Its own press has to
     carry a real Origin, and under `no-referrer` the Fetch standard lets a
     browser send "null", which the origin rule refuses. */
  if (request.nextUrl.pathname === "/links/authorize") {
    response.headers.set("X-Frame-Options", "DENY");
    response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
    response.headers.set("Referrer-Policy", "same-origin");
  }
  return response;
}

type PerimeterResult = { response: NextResponse | null; bearer: boolean };
const PASS: PerimeterResult = { response: null, bearer: false };

function perimeterCheck(request: NextRequest): PerimeterResult {
  if (isPeerRoute(request.nextUrl.pathname)) {
    // Every peer handler has its own uniform token guard; operator credentials
    // and team cookies have no authority on this route family.
    return PASS;
  }
  // A host's alert key is the whole credential of exactly this POST
  // (src/lib/telegram/bot/alertRoute.ts); it opens no other path, and the
  // access key or a member session opens nothing on this one.
  if (isAlertRouteRequest(request)) return PASS;
  const token = process.env.LLV_TOKEN;
  if (!token) {
    return PASS;
  }

  // The report frame is loaded from a sandboxed, origin-less document, so its
  // subresource requests are cross-site and never carry the SameSite cookie.
  // The route authorizes each request by the signed directory scope in its
  // path, which only an authenticated meta read can mint (frameScope.ts).
  if (request.nextUrl.pathname.startsWith(FRAME_PREFIX) || isNativeFormMediaRead(request)) {
    return PASS;
  }

  // LLV_TOKEN is the explicit access-control switch. Once configured, every
  // connection authenticates because loopback is shared by every OS account.

  const cookieToken = request.cookies.get(AUTH_COOKIE)?.value;
  const authorizationHeader = request.headers.get("authorization");
  const bearer = authorizationHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
  const bearerMatches = tokenMatches(bearer, token);
  if (tokenMatches(cookieToken, token) || bearerMatches) {
    return { response: null, bearer: bearerMatches };
  }

  // Local MCP access confers no operator identity. Team and tool policy still
  // verify the launch capability independently.
  if (admitsMcpHttpAccess(request)) return PASS;

  const queryToken = request.nextUrl.searchParams.get("k");
  if (queryToken !== null && tokensMatch(queryToken, token)) {
    return { response: redirectWithCookie(request, token), bearer: false };
  }

  // On a team install a member's session is their way past the perimeter,
  // and the sign-in pages are reachable without the key, so no link handed
  // to a teammate carries it (docs/design/sign-in-and-team.md §9).
  const team = teamPerimeter(request);
  if (team === "admit") return PASS;
  if (team) return { response: team, bearer: false };

  return { response: forbidden(request), bearer: false };
}

/* These routes run this proxy themselves so their request bodies are not
   cloned and buffered before their handlers can enforce their limits. */
export const config = { matcher: ["/((?!api/streams$|api/composer-upload$).*)"] };
