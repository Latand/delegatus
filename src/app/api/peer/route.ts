import { NextRequest, NextResponse } from "next/server";
import { browserOriginForRequest } from "@/lib/sameOrigin";
import { authorizePeer } from "@/lib/links/protocol";
import { unauthorizedPeer } from "@/lib/links/peerResponse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function guarded(req: NextRequest): Promise<NextResponse> {
  const valid = await authorizePeer(req.headers.get("x-delegatus-peer"), browserOriginForRequest(req));
  return valid ? NextResponse.json({ error: "not found" }, { status: 404, headers: { "cache-control": "no-store" } }) : unauthorizedPeer();
}
export const GET = guarded;
export const POST = guarded;
export const PUT = guarded;
export const PATCH = guarded;
export const DELETE = guarded;
export const HEAD = guarded;
export const OPTIONS = guarded;
