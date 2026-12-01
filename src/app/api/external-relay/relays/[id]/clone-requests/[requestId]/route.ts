import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { assertRelayCloneCaller, cloneRouteError, guardRelayRoute, refusedHere } from "@/lib/externalRelay/routeGuard";
import { cancelCloneRequest, checkCloneRequest, cloneId, setClonePhoto } from "@/lib/externalRelay/cloneCreate";
import { cloneCandidateId } from "@/lib/externalRelay/cloneAvatar";
import { readBoundedJson } from "@/lib/keys/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string; requestId: string }> };
const photo = z.union([
  z.strictObject({ file: z.string().min(1).max(4096) }),
  z.strictObject({ candidate: cloneCandidateId }),
  z.strictObject({ none: z.literal(true) }),
]);

export async function GET(req: NextRequest, context: Context) {
  const denied = guardRelayRoute(req, { seats: true });
  if (denied) return denied;
  try {
    const { id, requestId } = await context.params;
    if (!cloneId.safeParse(requestId).success) return refusedHere();
    return NextResponse.json({ request: await checkCloneRequest(id, requestId, () => assertRelayCloneCaller(req)) });
  } catch (error) {
    return cloneRouteError(error);
  }
}

export async function PATCH(req: NextRequest, context: Context) {
  const denied = guardRelayRoute(req, { seats: true });
  if (denied) return denied;
  try {
    const { id, requestId } = await context.params;
    const body = photo.safeParse(await readBoundedJson(req, 24_576));
    if (!body.success || !cloneId.safeParse(requestId).success) return refusedHere();
    return NextResponse.json(await setClonePhoto(id, requestId, body.data, () => assertRelayCloneCaller(req)));
  } catch (error) {
    return cloneRouteError(error);
  }
}

export async function DELETE(req: NextRequest, context: Context) {
  const denied = guardRelayRoute(req, { seats: true });
  if (denied) return denied;
  try {
    const { id, requestId } = await context.params;
    if (!cloneId.safeParse(requestId).success) return refusedHere();
    const result = await cancelCloneRequest(id, requestId, () => assertRelayCloneCaller(req));
    return result.cancelled ? new NextResponse(null, { status: 204 }) : NextResponse.json(result);
  } catch (error) {
    return cloneRouteError(error);
  }
}
