import type { NextRequest } from "next/server";
import { keysJson, keysOwnerRequest } from "@/lib/keys/access";
import { readLegatusDecisions } from "@/lib/prototypeReview/legatusDecisions";
import { withPrototypeState } from "@/lib/prototypeReview/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const refused = () => keysJson({ error: "operator_only", message: "only the operator may read Legatus decisions" }, 403);
  if (!keysOwnerRequest(request)) return refused();
  const limit = Number(request.nextUrl.searchParams.get("limit") ?? 50);
  const cursor = request.nextUrl.searchParams.get("before");
  const before = cursor?.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\/(pr_[a-f0-9]{32})$/);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (cursor !== null && !before)) {
    return keysJson({ error: "invalid Legatus decision log page" }, 400);
  }
  return withPrototypeState(() => keysOwnerRequest(request)
    ? keysJson(readLegatusDecisions(limit, before ? { at: before[1]!, reviewId: before[2]! } : undefined))
    : refused());
}
