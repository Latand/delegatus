/**
 * The confirm page's API (docs/design/linked-installs.md M.14): the operator
 * of the accepting install reads one link request and answers it. Granting a
 * connection stays the operator's alone: the same checks as "Allow connection",
 * and a signed-in browser page besides, so no key holder or agent can answer.
 */
import { NextRequest, NextResponse } from "next/server";

import { operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { decideLinkRequest, readLinkRequest } from "@/lib/links/linkRequests";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isStagingMode } from "@/lib/staging";
import { accessKeyWithheld } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };
const answer = (body: object, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

function refused(req: NextRequest): NextResponse | null {
  const denied = rejectCrossOrigin(req);
  if (denied) return denied;
  return !operatorBrowserRequest(req) || accessKeyWithheld(req) ? answer({ error: "owner-required" }, 403) : null;
}

export function GET(req: NextRequest): NextResponse {
  const denied = refused(req);
  if (denied) return denied;
  const view = readLinkRequest(req.nextUrl.searchParams.get("request") ?? "");
  return view ? answer(view) : answer({ error: "not-found" }, 404);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const denied = refused(req);
  if (denied) return denied;
  if (isStagingMode()) return answer({ error: "staging" }, 409);
  let body: { request?: unknown; decision?: unknown; share?: unknown };
  try { body = await req.json(); } catch { return answer({ error: "malformed" }, 400); }
  const share = body?.share ?? [];
  if (!body || typeof body.request !== "string" || (body.decision !== "link" && body.decision !== "refuse")
    || !Array.isArray(share) || !share.every((key) => typeof key === "string")) return answer({ error: "malformed" }, 400);
  // The body arrived after the check above; the session is read again.
  const later = refused(req);
  if (later) return later;
  const result = await decideLinkRequest(body.request, body.decision, share as string[]);
  return result.ok ? answer(result.view) : answer({ error: result.error }, result.status);
}
