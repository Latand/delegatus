import type { NextRequest } from "next/server";
import { keysJson, keysOwnerRequest } from "@/lib/keys/access";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isHumanActor, teamActor } from "@/lib/team";
import { LegatusDecisionNotFound, LegatusDecisionReplaced, markLegatusDecisionMine } from "@/lib/prototypeReview/legatusDecisionMarks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

class AdoptionForbidden extends Error {}
const forbidden = () => keysJson({ error: "operator_only", message: "only the operator may adopt a Legatus decision" }, 403);

/** «It's mine»: the operator adopts one of Legatus's decisions. The record keeps Legatus as its author. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  if (!keysOwnerRequest(request)) return forbidden();
  const { id } = await params;
  if (!/^pr_[a-f0-9]{32}$/.test(id)) return keysJson({ error: "invalid Legatus decision id" }, 400);
  try {
    return keysJson(await markLegatusDecisionMine(id, () => {
      if (!keysOwnerRequest(request)) throw new AdoptionForbidden();
      const actor = teamActor(request);
      if (!isHumanActor(actor)) throw new AdoptionForbidden();
      return actor;
    }));
  } catch (error) {
    if (error instanceof AdoptionForbidden) return forbidden();
    if (error instanceof LegatusDecisionNotFound) return keysJson({ error: error.message }, 404);
    if (error instanceof LegatusDecisionReplaced) return keysJson({ error: error.message }, 409);
    throw error;
  }
}
