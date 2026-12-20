import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { z } from "zod";

import { actionGrantActive, type ActionCaller } from "@/lib/oauth/actionAuthority";
import { canonicalProject } from "@/lib/projects/aliases";
import { workspaceScope } from "@/lib/team/workspaceAccess";
import type { TeamStore } from "@/lib/team/store";
import { runAsMcpHttpCaller } from "../callerContext";
import { TOOL_INPUT_SCHEMAS, type McpToolService } from "../server";

const project = z.string().trim().min(1).max(512).describe("Project key from list_projects.");
const id = z.string().trim().min(1).max(128);
const clientRequestId = z.string().trim().min(1).max(200).describe("Reuse only for an identical retry.");
const create = TOOL_INPUT_SCHEMAS.create_task.shape;
const update = TOOL_INPUT_SCHEMAS.update_task.shape;
const retry = TOOL_INPUT_SCHEMAS.pipeline_action.shape;
const decision = z.strictObject({
  project, taskId: id.nullable().optional().describe("Omit for a form without a task."),
  reviewId: z.string().regex(/^pr_[a-f0-9]{32}$/),
  chosen: z.array(z.number().int()).max(9).describe("Variant numbers, empty for a form or rejection."),
  comment: z.string().max(20000), reject: z.literal(true).optional(), skip: z.literal(true).optional(),
  answers: z.array(z.strictObject({ questionId: id, options: z.array(z.number().int()),
    other: z.literal(true).optional(), skipped: z.literal(true).optional(), customText: z.string().optional() })).optional(),
});

/** Closed schemas. The Viewer registry also includes launch, graph editing,
    account and machine controls. No future field or tool is inherited here. */
export const ACTIONS = {
  send_message_to_orchestrator: {
    description: "Send text to the project's designated orchestrator.",
    input: z.strictObject({ project, clientRequestId, text: z.string().trim().min(1) }),
  },
  create_task: {
    description: "Create a project task with a future due date.",
    input: z.strictObject({ project, clientRequestId, text: create.text, dueAt: create.dueAt, dueTz: create.dueTz,
      hold: create.hold, note: update.note, status: z.literal("blocked").optional() }),
  },
  update_task: {
    description: "Edit a task. Include dueReason when moving a deadline.",
    input: z.strictObject({ clientRequestId, taskId: id, text: update.text, status: update.status,
      dueAt: update.dueAt, dueTz: update.dueTz, dueReason: update.dueReason, hold: update.hold, note: update.note }),
  },
  answer_decision: { description: "Answer an operator decision form or prototype review. Identical answers are deduplicated.", input: decision },
  pipeline_action: {
    description: "Pause, resume, retry a stage, close or publish a pipeline.",
    input: z.strictObject({ clientRequestId, pipelineId: id, action: z.enum(["pause", "resume", "retry-stage", "close", "publish"]),
      stageId: id.optional(), expectedStageId: id.optional(), expectedAttempt: retry.expectedAttempt, launchId: retry.launchId }),
  },
  rotate_orchestrator: {
    description: "Request a successor for a project's current orchestrator.",
    input: z.strictObject({ project, clientRequestId }),
  },
};

export type ActionName = keyof typeof ACTIONS;
export function isAction(name: string): name is ActionName { return Object.hasOwn(ACTIONS, name); }

export interface ActionPorts {
  rotate: typeof import("@/lib/orchestrator/seatCommand").executeOrchestratorRotation;
}

export class ActionRefusal extends Error {
  constructor(readonly code: string) { super(code); }
}

export async function callAction(name: ActionName, args: Record<string, unknown>, actor: ActionCaller,
  store: TeamStore, service: McpToolService, signal: AbortSignal, ports?: Partial<ActionPorts>): Promise<Record<string, unknown>> {
  const target = typeof args.project === "string" ? canonicalProject(args.project) : undefined;
  const authorize = (actual?: string) => {
    signal.throwIfAborted();
    if (!actionGrantActive(store, actor)) throw new ActionRefusal("oauth_grant_inactive");
    if (target !== undefined && ((actual !== undefined && canonicalProject(actual) !== target)
      || canonicalProject(target) !== target || !workspaceScope(store, actor.memberId).canAct(target))) throw new ActionRefusal("workspace_forbidden");
  };
  authorize();
  // Downstream receipts include global namespaces (task creation, seat
  // transitions and message delivery). Bind the key before any of them sees it.
  const key = createHash("sha256").update(JSON.stringify([actor.grantId, name, args.clientRequestId])).digest("hex");
  const member = { kind: "member" as const, memberId: actor.memberId };
  let result: Record<string, unknown>;
  switch (name) {
    case "send_message_to_orchestrator": {
      const { conversationHostPOST } = await import("@/app/api/conversation-host/handlers");
      authorize();
      // Same in-process delivery as the voice companion. The relay recovers
      // the original recipient before choosing the current seat.
      const request = new NextRequest("http://localhost/api/conversation-host", {
        method: "POST", headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ orchestratorRelayProject: target, text: args.text, clientMessageId: key, policy: "steer-or-queue" }),
      });
      const response = await conversationHostPOST(request, { actor: member, assertAuthority: authorize });
      const body = await response.json() as Record<string, unknown>;
      result = { ok: response.ok && body.ok !== false, code: body.code, outcome: body.outcome, operationId: body.operationId };
      break;
    }
    case "rotate_orchestrator": {
      const rotate = ports?.rotate ?? (await import("@/lib/orchestrator/seatCommand")).executeOrchestratorRotation;
      authorize();
      const { status, body } = await rotate({ project: target, clientRequestId: key }, undefined,
        { kind: "operator", conversationId: null }, { workspaceMemberId: member.memberId, assertOwner: authorize,
          replacementHold: () => { authorize(); return null; } });
      result = { ok: status >= 200 && status < 300, code: body.code, replayed: body.replayed, conversationId: body.conversationId };
      break;
    }
    case "answer_decision": {
      const { decidePrototype } = await import("@/lib/prototypeReview/decision");
      const { withPrototypeState } = await import("@/lib/prototypeReview/store");
      const { deliverPrototypeDecision } = await import("@/lib/prototypeReview/deliveryWorker");
      const { taskId = null, ...input } = decision.parse(args);
      const { PrototypeError } = await import("@/lib/prototypeReview/input");
      const changed = await withPrototypeState(() => decidePrototype({ kind: "oauth-member", memberId: member.memberId, authorize }, taskId, input))
        .catch(error => {
          if (!(error instanceof PrototypeError)) throw error;
          throw new ActionRefusal(error.status === 403 ? "decision_forbidden" : error.status === 409 ? "decision_conflict" : "invalid_decision");
        });
      if (changed) void deliverPrototypeDecision(taskId, input.reviewId);
      result = { ok: true, reviewId: input.reviewId, changed };
      break;
    }
    default: {
      // The service checks the stored task or pipeline project before receipts
      // and again under the write lock, including in the task executor.
      const answer = await runAsMcpHttpCaller({ oauthMember: actor }, () => service.callTool(name,
        { ...args, clientRequestId: key }, { signal, deadlineAt: Date.now() + 30_000 }));
      result = { ...answer, clientRequestId: args.clientRequestId };
    }
  }
  authorize();
  return result;
}
