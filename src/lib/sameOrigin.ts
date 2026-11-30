import { NextRequest, NextResponse } from "next/server";
import { isIP } from "node:net";

import type { ApiError } from "@/lib/types";
import { pendingSelfProbeHost } from "@/lib/links/selfProbe";
import { configuredPublicOrigin, publicOriginForRequest } from "@/lib/publicOrigin";

/**
 * CSRF gate for mutating API routes. The server binds to localhost, but any
 * web page open in the user's browser can still fire a drive-by fetch at
 * 127.0.0.1 and reach /api/proc (kill) or /api/conversation-host (deliver a
 * message to a conversation, resuming or respawning its host). Browsers
 * attach Origin and Sec-Fetch-Site to such requests, so a cross-origin caller
 * is rejected here; non-browser clients (curl, scripts) send neither header
 * and pass through.
 *
 * Returns the 403 response to send, or null when the request may proceed.
 * Every POST handler must call this before reading the body:
 *
 *   const rejection = rejectCrossOrigin(req);
 *   if (rejection) return rejection;
 */
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];

/** Parse an authority before comparing names. A malformed port or bracket
 * must never turn an attacker-controlled header into an allowed name. Ports
 * stay independent: stable entries and reverse proxies forward to a different
 * serving port, and linked addresses may use the default HTTP(S) port. */
function hostWithoutPort(host: string): string {
  const match = /^(\[[\da-fA-F:.]+\]|[a-zA-Z\d.-]+)(?::(\d{1,5}))?$/.exec(host);
  if (!match || (match[2] !== undefined && (Number(match[2]) < 1 || Number(match[2]) > 65535))) return "";
  return match[1]!.replace(/^\[|\]$/g, "").toLowerCase();
}

/** `DELEGATUS_ALLOWED_HOSTS` (legacy `LLV_ALLOWED_HOSTS`): extra Host names,
 * separated by commas, semicolons or spaces. Each entry is one literal name or
 * address; there are no wildcards. */
export function configuredAllowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.DELEGATUS_ALLOWED_HOSTS ?? env.LLV_ALLOWED_HOSTS ?? "";
  return raw.split(/[\s,;]+/).map((entry) => entry.trim()).filter((entry) => entry && !entry.includes("*"));
}

function configuredHostName(host: string): string {
  return isIP(host) === 6 ? host.toLowerCase() : hostWithoutPort(host);
}

function isOperatorAllowedHost(name: string): boolean {
  return Boolean(name && process.env.LLV_TOKEN)
    && configuredAllowedHosts().some(host => configuredHostName(host) === name);
}

function allowedHostNames(): Set<string> {
  const allowedHosts = new Set(LOOPBACK_HOSTS);
  const add = (host: string | undefined) => {
    const name = configuredHostName(host ?? "");
    // Even a wildcard bind adds only its literal address, never other names.
    if (name) allowedHosts.add(name);
  };
  // The launcher pins HOSTNAME to its explicit --hostname value in both the
  // Next start and standalone paths (bin/cli.mjs buildChildEnv).
  add(process.env.HOSTNAME);
  const tailnetHost = process.env.LLV_TS_HOST;
  add(tailnetHost);
  const publicHost = process.env.LLV_PUBLIC_HOST;
  if (process.env.LLV_TOKEN) add(publicHost);
  add(configuredPublicOrigin()?.hostname);
  return allowedHosts;
}

/** Every request passes this perimeter, including reads, streams, peer routes
 * and signed frames. Origin and Sec-Fetch-Site remain write-route checks. */
export function rejectForeignHost(req: NextRequest): NextResponse<ApiError> | null {
  const host = req.headers.get("host");
  const name = hostWithoutPort(host ?? "");
  // The new public address pins the whole authority. Keep existing listener,
  // tailnet and linked-install port handling for their established callers.
  if (name && name === configuredPublicOrigin()?.hostname) {
    return publicOriginForRequest(req) ? null : forbidden();
  }
  if (name && (allowedHostNames().has(name) || isOperatorAllowedHost(name))) return null;
  // An operator's address Save probes the proposed Host before committing it.
  // Only that outstanding nonce's self-check POST may use the proposed name;
  // the nonce grants no reads, other peer actions or lasting Host permission.
  if (name && process.env.LLV_TOKEN && req.method === "POST" && req.nextUrl.pathname === "/api/peer/v1/self-check") {
    const proposed = pendingSelfProbeHost(req.headers.get("x-delegatus-self") ?? "");
    if (proposed && name === hostWithoutPort(proposed)) return null;
  }
  return forbidden();
}

export function rejectCrossOrigin(req: NextRequest): NextResponse<ApiError> | null {
  // DNS rebinding: an attacker's public DNS name can resolve to 127.0.0.1 after
  // the browser's same-origin checks pass, carrying a Host header the attacker
  // controls. Pin Host to known names regardless of Origin/Sec-Fetch-Site; the
  // optional tailnet hostname is pinned explicitly, preserving the allowlist.
  const hostRejection = rejectForeignHost(req);
  if (hostRejection) return hostRejection;

  const origin = req.headers.get("origin");
  if (origin !== null) {
    try {
      const parsedOrigin = new URL(origin);
      const publicOrigin = configuredPublicOrigin();
      const requestPublicOrigin = publicOrigin && publicOriginForRequest(req);
      if (requestPublicOrigin || parsedOrigin.hostname === publicOrigin?.hostname) {
        // The configured public HTTPS origin is pinned to its own authority.
        if (origin !== requestPublicOrigin?.origin) return forbidden();
      } else {
        const host = req.headers.get("host") ?? "";
        const originName = hostWithoutPort(parsedOrigin.host);
        if (isOperatorAllowedHost(hostWithoutPort(host)) || isOperatorAllowedHost(originName)) {
          // Use the actual Host authority, including its port, for extra names.
          if (origin !== new URL(`${req.nextUrl.protocol}//${host}`).origin) return forbidden();
        } else if (!allowedHostNames().has(originName)) return forbidden();
      }
    } catch {
      // Covers the literal "null" opaque origin (sandboxed iframe, file://).
      return forbidden();
    }
  }
  const site = req.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return forbidden();
  return null;
}

function forbidden(): NextResponse<ApiError> {
  return NextResponse.json({ error: "forbidden: cross-origin request" }, { status: 403 });
}
