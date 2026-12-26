import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { setFormDeadline } from "@/lib/prototypeReview/formDeadlines";
import { McpToolRefusal, type McpToolArgs, type McpToolBinding, type McpToolCallContext } from "./server";
import { assertWorkspaceMcpCall } from "./workspaceFence";

/*
 * set_form_deadline (build plan, slice 5): the current Legatus seat of this
 * installation sets the answer deadline on a form it can settle. The caller
 * is resolved by the server, never taken from the arguments, and is checked
 * again inside the round's decision lock just before the write.
 */

function refused(): McpToolRefusal {
  return new McpToolRefusal("only the current local Legatus seat can set a form's answer deadline", { code: "legatus_seat_required", status: 403, retryable: false });
}

function formDeadlineCaller(authority: () => AttentionCallerAuthority, context?: McpToolCallContext) {
  const caller = authority();
  const conversationId = caller.kind === "unidentified" ? null : caller.conversationId;
  const seat = currentLegatusSeat(conversationId);
  if (!conversationId || !seat || caller.kind === "unidentified") throw refused();
  const assert = (project?: string) => {
    context?.assertCaller?.();
    context?.signal?.throwIfAborted();
    assertWorkspaceMcpCall(project);
    const current = authority();
    const live = currentLegatusSeat(conversationId);
    if (current.kind !== caller.kind || current.conversationId !== conversationId || current.evidence !== caller.evidence
      || current.nativeProof !== caller.nativeProof || live?.seatEpoch !== seat.seatEpoch) throw refused();
    if (project !== undefined && !legatusSeatProjectAccess(live)(project)) {
      throw new McpToolRefusal("this Legatus seat cannot reach the form's project", { code: "cross_project_refused", status: 403, retryable: false });
    }
  };
  assert();
  return { conversationId, assert };
}

export function setFormDeadlineBinding(authority: () => AttentionCallerAuthority): McpToolBinding {
  return Object.assign(async (args: McpToolArgs, context?: McpToolCallContext) => {
    const { conversationId, assert } = formDeadlineCaller(authority, context);
    try {
      const record = await setFormDeadline({ reviewId: String(args.reviewId), at: args.at, basis: args.basis, conversationId, assertCaller: assert });
      return { reviewId: record.reviewId, state: record.state, at: record.at, extendedMs: record.extendedMs };
    } catch (error) {
      if (error instanceof PrototypeError) {
        throw new McpToolRefusal(error.message, { code: "form_deadline_refused", status: error.status, retryable: false });
      }
      throw error;
    }
  }, {
    authorizeReceipt: (_args: McpToolArgs, context?: McpToolCallContext) => formDeadlineCaller(authority, context).assert,
  });
}
