import type { NextRequest } from "next/server";
import { keysJson, keysOwnerRequest } from "@/lib/keys/access";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { teamActor } from "@/lib/team";
import { LegatusDecisionNotFound, markLegatusDecisionMine } from "@/lib/prototypeReview/legatusDecisionMarks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** «It's mine»: the operator adopts one of Legatus's decisions. The record keeps Legatus as its author. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  if (!keysOwnerRequest(request)) return keysJson({ error: "operator_only", message: "only the operator may adopt a Legatus decision" }, 403);
  const { id } = await params;
  if (!/^pr_[a-f0-9]{32}$/.test(id)) return keysJson({ error: "invalid Legatus decision id" }, 400);
  const actor = teamActor(request);
  try {
    return keysJson(await markLegatusDecisionMine(id, actor.kind === "member" ? { kind: "member", memberId: actor.memberId } : { kind: "operator" }));
  } catch (error) {
    if (error instanceof LegatusDecisionNotFound) return keysJson({ error: error.message }, 404);
    throw error;
  }
}
