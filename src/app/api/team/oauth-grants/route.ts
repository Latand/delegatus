import { NextResponse, type NextRequest } from "next/server";

import { connectedApplications, oauthNow } from "@/lib/oauth/server";
import { crossOrigin, readJson, requireMember, teamErrorResponse, teamJson } from "@/lib/team/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Connected applications (docs/design/observer-mcp-oauth.md §6): the
    caller's own, and everyone's for the owner, like the Sessions list. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const rejection = crossOrigin(req);
  if (rejection) return rejection;
  const authed = requireMember(req);
  if (authed instanceof NextResponse) return authed;
  try {
    const { store, live } = authed;
    return teamJson({ applications: connectedApplications(store, live.member.role === "owner" ? null : live.member.id) });
  } catch (error) {
    return teamErrorResponse(error);
  }
}

/** `{ id }` disconnects one application: its grant and every token it holds
    end at once. A member ends their own; the owner ends anyone's. */
export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const rejection = crossOrigin(req);
  if (rejection) return rejection;
  const authed = requireMember(req);
  if (authed instanceof NextResponse) return authed;
  try {
    const { store, live } = authed;
    const body = await readJson(req);
    const records = store.oauth();
    const grant = typeof body.id === "string" ? records.grant(body.id) : null;
    const owner = live.member.role === "owner";
    if (!grant || grant.revokedAt !== null || (!owner && grant.memberId !== live.member.id)) {
      return teamJson({ error: "no such application", code: "application_gone" }, 404);
    }
    const now = oauthNow();
    records.revokeGrant(grant.id, now, grant.memberId === live.member.id ? "member_revoked" : "owner_revoked");
    records.audit("grant_revoked", now, { grantId: grant.id, clientId: grant.clientId, memberId: grant.memberId, detail: { by: live.member.id } });
    return teamJson({ ok: true });
  } catch (error) {
    return teamErrorResponse(error);
  }
}
