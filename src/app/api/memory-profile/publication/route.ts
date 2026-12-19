import type { NextRequest } from "next/server";
import { keysJson, readBoundedJson } from "@/lib/keys/access";
import { ProfileError } from "@/lib/memory/localProfile/format";
import { owner, profileOwnerRefusal } from "@/lib/memory/localProfile/http";

export const dynamic = "force-dynamic";
export const POST = (req: NextRequest) => owner(req, async () => {
  const { actionSchema, publicationAction } = await import("@/lib/memory/publication/service");
  const action = actionSchema.safeParse(await readBoundedJson(req, 128 * 1024));
  if (!action.success) return keysJson({ code: "bad_request" }, 400);
  const response = await publicationAction(action.data, { assertOwner: () => {
    if (profileOwnerRefusal(req)) throw new ProfileError("owner_required", 403);
  } });
  response.headers.set("Cache-Control", "no-store");
  return response;
});

export const GET = (req: NextRequest) => owner(req, async () => {
  const { publicationStatus } = await import("@/lib/memory/publication/service");
  return keysJson(await publicationStatus());
});
