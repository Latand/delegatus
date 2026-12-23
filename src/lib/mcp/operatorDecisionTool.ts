import fs from "node:fs";
import type { DeliveryOperationOwner } from "@/lib/agent/registry";
import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { statePath } from "@/lib/configDir";
import { ChatDecisionRefusal, findQuotedMessage, recordChatDecision, type AgentText } from "@/lib/decisions/chatDecision";
import { currentLegatusSeat, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { canonicalProject } from "@/lib/projects/aliases";
import { stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { existingTeamStore } from "@/lib/team/store";
import { McpToolRefusal, McpUnadmittedRefusal, type McpToolArgs, type McpToolBinding, type McpToolCallContext } from "./server";
import { assertWorkspaceMcpCall } from "./workspaceFence";

/*
 * record_operator_decision (docs/design/operator-decisions-table.md §3.6): the
 * current Legatus seat or a project's designated seat records what the
 * operator decided in chat. The caller, its project and the message are
 * resolved by the server, and the caller's authority is checked again inside
 * the write and just before its commit.
 */

export interface OperatorDecisionPorts {
  authority(): AttentionCallerAuthority;
  /** The project of the designated seat this conversation holds now, or null. */
  seatProject(conversationId: string): string | null;
  conversationProject(conversationId: string): string | null;
  /** The conversation's settled deliveries, with the origin stamped at admission. */
  deliveries(conversationId: string): readonly DeliveryOperationOwner[];
  /** What the conversation's own agent wrote lately, from its transcript. */
  agentMessages(conversationId: string): readonly AgentText[];
  /** A project named by Legatus, resolved to its key and checked against its reach. */
  resolveProject(named: string): string;
}

const refusal = (code: string, message: string, status = 403) => new McpToolRefusal(message, { code, status, retryable: false });

function decisionCaller(ports: OperatorDecisionPorts, context?: McpToolCallContext) {
  const refused = () => refusal("decision_seat_required", "only the current Legatus seat or a project's designated orchestrator seat records operator decisions; tell your project's seat what the operator said and where");
  const caller = ports.authority();
  const conversationId = caller.kind === "unidentified" ? null : caller.conversationId;
  if (caller.kind === "unidentified" || !conversationId) throw refused();
  const hold = () => {
    const legatus = currentLegatusSeat(conversationId);
    if (legatus) return { project: legatus.project, reaches: legatusSeatProjectAccess(legatus), legatus: true, epoch: legatus.seatEpoch };
    const project = ports.seatProject(conversationId);
    return project ? { project, reaches: (target: string) => canonicalProject(target) === canonicalProject(project), legatus: false, epoch: null } : null;
  };
  const seat = hold();
  if (!seat) throw refused();
  const assert = (project?: string) => {
    context?.assertCaller?.();
    context?.signal?.throwIfAborted();
    assertWorkspaceMcpCall(project);
    const current = ports.authority();
    const live = hold();
    if (current.kind !== caller.kind || current.conversationId !== conversationId || current.evidence !== caller.evidence || current.nativeProof !== caller.nativeProof
      || !live || live.project !== seat.project || live.legatus !== seat.legatus || live.epoch !== seat.epoch) throw refused();
    if (project !== undefined && project !== live.project && !live.reaches(project)) throw refusal("cross_project_refused", "this seat cannot reach the decision's project");
  };
  assert();
  return { conversationId, seat, assert };
}

const optional = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

export function recordOperatorDecisionBinding(ports: OperatorDecisionPorts): McpToolBinding {
  return Object.assign(async (args: McpToolArgs, context?: McpToolCallContext) => {
    const { conversationId: own, seat, assert } = decisionCaller(ports, context);
    const conversationId = optional(args.conversationId) ?? own;
    const spokenIn = conversationId === own ? seat.project : ports.conversationProject(conversationId);
    // One answer for an unknown conversation and one of another project: neither is the caller's to probe.
    if (!spokenIn || (conversationId !== own && !seat.reaches(spokenIn))) {
      throw refusal("conversation_not_readable", "conversationId must be your own conversation or one of a project you may read; omit it for a message the operator sent you");
    }
    const named = optional(args.project);
    if (named && !seat.legatus && canonicalProject(named) !== canonicalProject(seat.project)) {
      throw refusal("cross_project_refused", "a project seat records decisions under its own project; omit project");
    }
    const project = named && seat.legatus ? ports.resolveProject(named) : seat.legatus ? spokenIn : seat.project;
    assert(project);
    try {
      const message = findQuotedMessage(ports.deliveries(conversationId), String(args.quote), optional(args.messageRef), () => ports.agentMessages(conversationId));
      const answeredBy = existingTeamStore()?.messageAuthors([message.clientMessageId]).has(message.clientMessageId) ? "member" : "operator";
      const filename = statePath("state.sqlite");
      if (!fs.existsSync(filename)) throw new ChatDecisionRefusal("decisions_table_unavailable", "Delegatus has not prepared the decisions table yet; retry shortly");
      const recorded = await stateTransactionAsync(filename, "operator-decisions.chat", db => {
        assert(project);
        return recordChatDecision(db, { project, conversationId, message, answeredBy, question: String(args.question), decision: String(args.decision),
          options: args.options as string[] | undefined, recommendation: optional(args.recommendation), comment: optional(args.comment), replaces: optional(args.replaces),
          separateFrom: args.separateFrom as string[] | undefined },
        new Date().toISOString());
      }, undefined, commit => { assert(project); commit(); });
      return { ...recorded, project, message: { conversationId, messageRef: message.messageRef, at: message.at } };
    } catch (error) {
      if (!(error instanceof ChatDecisionRefusal)) throw error;
      // The Viewer migrates the database moments after a release starts: the key stays free for the same call.
      if (error.code === "decisions_table_unavailable") throw new McpUnadmittedRefusal(error.message, { code: error.code, status: 503, retryable: true });
      throw new McpToolRefusal(error.message, { code: error.code, status: 409, retryable: false, ...error.details });
    }
  }, {
    authorizeReceipt: (_args: McpToolArgs, context?: McpToolCallContext) => decisionCaller(ports, context).assert,
  });
}
