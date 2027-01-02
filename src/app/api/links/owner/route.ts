import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";

import { INTERNAL_SERVICE_HEADER } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { statePath } from "@/lib/configDir";
import { LINK_OWNER_COOKIE } from "@/lib/links/browser";
import { safeEqual, sha } from "@/lib/links/state";
import { browserOriginForRequest, rejectCrossOrigin } from "@/lib/sameOrigin";
import { teamMode } from "@/lib/team/sessions";

export const runtime = "nodejs";

/** Only the local terminal writes this single-use proof. A normal page
 * navigation, including one with a bearer key, cannot issue it. */
export async function POST(req: NextRequest) {
  const denied = rejectCrossOrigin(req);
  if (denied) return denied;
  const proof: unknown = await req.json().catch(() => null);
  const origin = browserOriginForRequest(req);
  const refuse = () => NextResponse.json({ error: "owner-required" }, { status: 403 });
  if (!process.env.LLV_TOKEN || teamMode() !== "solo" || !operatorBrowserRequest(req)
    || req.headers.get("origin") !== origin || req.headers.has(INTERNAL_SERVICE_HEADER)
    || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) || typeof proof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return refuse();
  const file = statePath("links/owner-login.json");
  try {
    const ticket = JSON.parse(fs.readFileSync(file, "utf8"));
    if (ticket.origin !== origin || !Number.isSafeInteger(ticket.expires) || ticket.expires <= Date.now()
      || !safeEqual(ticket.digest, sha(proof))) return refuse();
    fs.unlinkSync(file);
  } catch { return refuse(); }
  const response = NextResponse.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  response.cookies.set({ name: LINK_OWNER_COOKIE, value: soloBrowserSession(Date.now(), "link-owner"), path: "/api/links",
    httpOnly: true, sameSite: "strict", secure: origin.startsWith("https:"), maxAge: 30 * 24 * 60 * 60 });
  return response;
}
