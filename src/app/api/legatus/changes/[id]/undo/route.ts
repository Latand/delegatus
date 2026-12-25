import type { NextRequest } from "next/server";
import { keysJson, keysOwnerRequest } from "@/lib/keys/access";
import { legatusChangeView, LegatusUndoRefusal, undoLegatusChange, type LegatusUndoAuthor } from "@/lib/orchestrator/legatusChanges";
import { currentLegatusExecution, LegatusRefusal } from "@/lib/orchestrator/legatusExecution";
import { withLegatusHandoff } from "@/lib/orchestrator/legatusHandoff";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { runLegatusStep } from "../../steps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS: Record<LegatusUndoRefusal["code"], number> = { not_found: 404, already_undone: 409, not_undoable: 409, changed_since: 409, running: 409,
  // A gateway status would read as an answer that never came.
  failed: 409 };

/** Puts back the value from before one Legatus change: the operator's tap, or Legatus on its own grant. */
async function undo(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  const grant = currentLegatusExecution();
  if (!grant && !keysOwnerRequest(request)) return keysJson({ error: "operator_only", message: "only the operator may undo a Legatus change" }, 403);
  const { id } = await params;
  if (!/^chg_[a-f0-9]{40}$/.test(id)) return keysJson({ error: "invalid Legatus change id" }, 400);
  const by: LegatusUndoAuthor = grant ? { kind: "legatus", conversationId: grant.designation.conversationId } : { kind: "operator" };
  try {
    const change = await undoLegatusChange(id, by, async step => { await runLegatusStep(request, step); }, {
      assert: () => {
        if (grant) grant.assert();
        else if (!keysOwnerRequest(request)) throw new LegatusRefusal("Only the operator may undo a Legatus change.");
      },
    });
    return keysJson({ change: legatusChangeView(change) });
  } catch (error) {
    if (error instanceof LegatusUndoRefusal) return keysJson({ error: error.message, code: error.code }, STATUS[error.code]);
    if (error instanceof LegatusRefusal) return keysJson({ error: error.message, code: error.code }, 403);
    throw error;
  }
}

export const POST = withLegatusHandoff(undo);
