import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { cancelCloneRequest, checkCloneRequest, cloneId, createCloneRequest, listRelayClones, resolveCloneRelay, setClonePhoto } from "@/lib/externalRelay/cloneCreate";
import { assertRelayCloneCaller, cloneRouteError, guardRelayRoute, refusedHere } from "@/lib/externalRelay/routeGuard";
import { readBoundedJson } from "@/lib/keys/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const relay = z.string().min(1).max(128).optional();
const input = z.union([
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("create"), relay, name: z.string().max(128).optional(), username: z.string().max(32).optional() }),
  z.strictObject({ action: z.enum(["status", "cancel"]), relay, requestId: cloneId }),
  z.strictObject({ action: z.literal("set_photo"), relay, requestId: cloneId, file: z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal("set_photo"), relay, requestId: cloneId, none: z.literal(true) }),
]);

/** The MCP control endpoint returns a compact, allowlisted view of the pairing. */
export async function POST(req: NextRequest) {
  const denied = guardRelayRoute(req, { seats: true });
  if (denied) return denied;
  const assertCaller = () => assertRelayCloneCaller(req);
  try {
    const parsed = input.safeParse(await readBoundedJson(req, 24_576));
    if (!parsed.success) return refusedHere();
    const args = parsed.data;
    assertCaller();
    if (args.action === "list") return NextResponse.json({ relays: listRelayClones() });
    const id = resolveCloneRelay(args.relay, "requestId" in args ? args.requestId : undefined);
    switch (args.action) {
      case "create": {
        const request = await createCloneRequest(id, args, assertCaller);
        return NextResponse.json({
          requestId: request.request_id, createUrl: request.create_url, expiresAt: request.expires_at,
          next: "Set a photo first if wanted. Give the Telegram link to the owner to confirm, then call status.",
        }, { status: 201 });
      }
      case "status":
        return NextResponse.json({ requestId: args.requestId, ...await checkCloneRequest(id, args.requestId, assertCaller) });
      case "cancel":
        {
          const result = await cancelCloneRequest(id, args.requestId, assertCaller);
          return NextResponse.json({ requestId: args.requestId, ...result });
        }
      case "set_photo":
        return NextResponse.json(await setClonePhoto(id, args.requestId, "file" in args ? args.file : null, assertCaller));
    }
  } catch (error) {
    return cloneRouteError(error);
  }
}
