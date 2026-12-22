/**
 * Starting a link to an address (docs/design/linked-installs.md M.14): the
 * connecting install's operator proposes, then confirms on the other install.
 * The same checks as connecting with a code.
 */
import { NextRequest, NextResponse } from "next/server";

import { LinkError, projectLinkStates } from "@/lib/links/client";
import { cancelProposal, listProposals, proposalView, startLinkProposal } from "@/lib/links/linkProposals";
import { peerRows } from "@/lib/links/protocol";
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
  return accessKeyWithheld(req) ? answer({ error: "owner-required" }, 403) : null;
}

export function GET(req: NextRequest): NextResponse {
  return refused(req) ?? answer({ proposals: listProposals(), peers: peerRows(), states: projectLinkStates() });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const denied = refused(req);
  if (denied) return denied;
  if (isStagingMode()) return answer({ error: "staging" }, 409);
  let body: { url?: unknown; name?: unknown; projects?: unknown };
  try { body = await req.json(); } catch { return answer({ error: "malformed" }, 400); }
  const projects = body?.projects ?? [];
  if (!body || typeof body.url !== "string" || (body.name !== undefined && typeof body.name !== "string")
    || !Array.isArray(projects) || !projects.every((key) => typeof key === "string")) return answer({ error: "malformed" }, 400);
  try {
    const proposal = await startLinkProposal({ url: body.url, name: body.name, projects: projects as string[], source: { kind: "operator" } });
    return answer({ proposal: proposalView(proposal) });
  } catch (error) {
    return answer({ error: error instanceof LinkError ? error.code : "unreachable", ...(error instanceof LinkError && error.detail ? { detail: error.detail } : {}) }, 409);
  }
}

export function DELETE(req: NextRequest): NextResponse {
  const denied = refused(req);
  if (denied) return denied;
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return answer({ error: "invalid-id" }, 400);
  return answer({ removed: !!cancelProposal(id) });
}
