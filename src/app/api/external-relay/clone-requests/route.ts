import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { cancelCloneRequest, checkCloneRequest, cloneId, createCloneRequest, listRelayClones,
  readCloneAvatar, resolveCloneRelay, setClonePhoto, startCloneAvatar } from "@/lib/externalRelay/cloneCreate";
import { cloneAvatarJobId, cloneCandidateId } from "@/lib/externalRelay/cloneAvatar";
import { ExternalRelayError } from "@/lib/externalRelay/errors";
import { assertRelayCloneCaller, cloneRouteError, guardRelayRoute, refusedHere } from "@/lib/externalRelay/routeGuard";
import { readBoundedJson } from "@/lib/keys/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const relay = z.string().min(1).max(128).optional();
const prompt = z.string().optional();
const file = z.string().min(1).max(4096);
const input = z.union([
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("create"), relay, name: z.string().max(128).optional(), username: z.string().max(32).optional() }),
  z.strictObject({ action: z.enum(["status", "cancel"]), relay, requestId: cloneId }),
  z.strictObject({ action: z.literal("avatar"), relay, requestId: cloneId, prompt, promptTruncated: z.literal(true).optional() }),
  z.strictObject({ action: z.literal("avatar"), relay, jobId: cloneAvatarJobId }),
  z.strictObject({ action: z.literal("avatar"), relay, clone: cloneId, prompt }),
  z.strictObject({ action: z.literal("set_photo"), relay, clone: cloneId, file }),
  z.strictObject({ action: z.literal("set_photo"), relay, clone: cloneId, candidate: cloneCandidateId }),
  z.strictObject({ action: z.literal("set_photo"), relay, requestId: cloneId, file }),
  z.strictObject({ action: z.literal("set_photo"), relay, requestId: cloneId, candidate: cloneCandidateId }),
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
    if ("clone" in args) throw new ExternalRelayError("photo_change_unsupported", 409);
    const id = resolveCloneRelay(args.relay, "requestId" in args ? args.requestId : undefined, "jobId" in args ? args.jobId : undefined);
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
      case "avatar":
        if ("jobId" in args) return NextResponse.json(readCloneAvatar(id, args.jobId));
        // Dispatch still checks the same caller after DNS. The accepted job owns its own deadline.
        return NextResponse.json(await startCloneAvatar(id, args.requestId, args.prompt, assertCaller,
          () => assertRelayCloneCaller(req, null), args.promptTruncated === true), { status: 202 });
      case "set_photo":
        return NextResponse.json(await setClonePhoto(id, args.requestId, args, assertCaller));
    }
  } catch (error) {
    return cloneRouteError(error);
  }
}
