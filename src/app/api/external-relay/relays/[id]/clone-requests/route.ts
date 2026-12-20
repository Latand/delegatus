import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { assertRelayCloneCaller, cloneRouteError, guardRelayRoute, refusedHere } from "@/lib/externalRelay/routeGuard";
import { createCloneRequest } from "@/lib/externalRelay/cloneCreate";
import { readBoundedJson } from "@/lib/keys/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };
const input = z.strictObject({
  name: z.string().max(128).optional(),
  username: z.string().max(32).optional(),
  photo: z.null().optional(),
});

export async function POST(req: NextRequest, context: Context) {
  const denied = guardRelayRoute(req, { seats: true });
  if (denied) return denied;
  try {
    const body = input.safeParse(await readBoundedJson(req, 2048));
    if (!body.success) return refusedHere();
    const request = await createCloneRequest((await context.params).id, body.data, () => assertRelayCloneCaller(req));
    return NextResponse.json({ request }, { status: 201 });
  } catch (error) {
    return cloneRouteError(error);
  }
}
