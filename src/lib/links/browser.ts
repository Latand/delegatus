import type { NextRequest } from "next/server";

import { INTERNAL_SERVICE_HEADER } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { OPERATOR_COOKIE, verifySoloBrowserSession } from "@/lib/agent/operatorSession";
import { browserOriginForRequest, rejectCrossOrigin } from "@/lib/sameOrigin";
import { requestSession, teamMode, sha256Hex } from "@/lib/team/sessions";

export const LINK_OWNER_COOKIE = "llv_link_owner";

/** Both presses require a browser session. A key, service or conversation
 * capability cannot stand in for it. Bind a preview to the same sign-in. */
export function linkOwner(req: NextRequest): string | null {
  const origin = browserOriginForRequest(req);
  const from = req.headers.get("origin");
  const dest = req.headers.get("sec-fetch-dest");
  if (rejectCrossOrigin(req) || (from && from !== origin) || (dest && dest !== "empty") ||
    req.headers.has(INTERNAL_SERVICE_HEADER) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) ||
    !operatorBrowserRequest(req)) return null;
  if (teamMode() === "team") {
    const live = requestSession(req);
    return live?.member.role === "owner" ? `${origin}:${live.session.id}` : null;
  }
  // A bearer-authenticated navigation also gets a normal solo cookie.
  // Keyed installs need the separate sign-in from the host terminal.
  const keyed = Boolean(process.env.LLV_TOKEN);
  const session = req.cookies.get(keyed ? LINK_OWNER_COOKIE : OPERATOR_COOKIE)?.value;
  return session && verifySoloBrowserSession(session, Date.now(), keyed ? "link-owner" : undefined) ? `${origin}:solo:${sha256Hex(session)}` : null;
}
