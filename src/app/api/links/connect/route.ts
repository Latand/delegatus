/**
 * Starting a link to an address (docs/design/linked-installs.md M.14): the
 * connecting install's operator proposes, then confirms on the other install.
 * The same checks as connecting with a code.
 */
import { NextRequest, NextResponse } from "next/server";

import { z } from "zod";

import { linkOwner } from "@/lib/links/browser";
import { previewLink, consumePreview } from "@/lib/links/linkPreview";
import { LinkError, projectLinkStates } from "@/lib/links/client";
import { cancelProposal, listProposals, proposalView, startLinkProposal } from "@/lib/links/linkProposals";
import { peerRows } from "@/lib/links/protocol";
import { browserOriginForRequest } from "@/lib/sameOrigin";
import { isStagingMode } from "@/lib/staging";
const command = z.union([
  z.object({ action: z.literal("preview"), origin: z.string().max(2048) }).strict(),
  z.object({ action: z.literal("preview"), ticket: z.string(), conversation: z.string() }).strict(),
  z.object({ action: z.enum(["allow", "cancel"]), id: z.string(), legatus: z.boolean().optional() }).strict(),
]);

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };
const answer = (body: object, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

function refused(req: NextRequest): NextResponse | null {
  return !linkOwner(req) ? answer({ error: "owner-required" }, 403) : null;
}

export function GET(req: NextRequest): NextResponse {
  return refused(req) ?? answer({ proposals: listProposals(), peers: peerRows(), states: projectLinkStates() });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const owner = linkOwner(req);
  if (!owner) return answer({ error: "owner-required" }, 403);
  if (isStagingMode()) return answer({ error: "staging" }, 409);
  let body: { url?: unknown; name?: unknown; projects?: unknown; action?: unknown };
  try { body = await req.json(); } catch { return answer({ error: "malformed" }, 400); }
  const authorized = () => linkOwner(req) === owner;
  if (!authorized()) return answer({ error: "owner-required" }, 403);
  if (body?.action !== undefined) {
    const input = command.safeParse(body);
    if (!input.success) return answer({ error: "malformed" }, 400);
    const data = input.data;
    try {
      return answer(data.action === "preview" ? await previewLink(data, owner, browserOriginForRequest(req), authorized)
        : await consumePreview(data.id, owner, data.action === "cancel", authorized, data.legatus));
    } catch (error) {
      const code = error instanceof LinkError ? error.code : "unreachable";
      return answer({ error: code }, code === "rate-limited" ? 429 : 409);
    }
  }
  const projects = body?.projects ?? [];
  if (!body || typeof body.url !== "string" || (body.name !== undefined && typeof body.name !== "string")
    || !Array.isArray(projects) || !projects.every((key) => typeof key === "string")) return answer({ error: "malformed" }, 400);
  try {
    const proposal = await startLinkProposal({ url: body.url, name: body.name, projects: projects as string[], source: { kind: "operator" },
      validate() { if (!authorized()) throw new LinkError("owner-required"); } });
    return answer({ proposal: proposalView(proposal) });
  } catch (error) {
    return answer({ error: error instanceof LinkError ? error.code : "unreachable" }, 409);
  }
}

export function DELETE(req: NextRequest): NextResponse {
  const denied = refused(req);
  if (denied) return denied;
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return answer({ error: "invalid-id" }, 400);
  return answer({ removed: !!cancelProposal(id) });
}
