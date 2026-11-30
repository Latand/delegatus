import { limitedUploader, workspaceRoute } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import { recordOperatorRequest } from "@/lib/activity/requestLedger";
import { agentRegistry } from "@/lib/agent/registry";
import { deliverConversationMessage, type DeliveryOutcome } from "@/lib/delivery";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { agentMessageOrigin, delegatusMessageOrigin } from "@/lib/runtime/agentMessageAuthor";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import { recordTeamEvent, refuseAnonymous, teamActor } from "@/lib/team";
import { admitConversationMember } from "@/lib/team/authorship";
import { taskForResponse } from "@/lib/prototypeReview/read";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { listFiles } from "@/lib/scanner";
import { attachmentPath, attachmentUploadedBy } from "@/lib/tasks/attachments";
import { ATTACHMENT_NOT_YOURS } from "@/lib/tasks/attachmentModel";
import { runsElsewhere } from "@/lib/links/linked";
import { applyAssignmentPatches } from "@/lib/tasks/commands";
import { isoNow, taskDeliveryText } from "@/lib/tasks/helpers";
import { assembleSendResults, type TaskSendTargetOutcome } from "@/lib/tasks/send";
import { loadTasksForList, mutateTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import type { ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type TaskRouteContext = {
  params: Promise<{ id: string }>;
};

interface SendResponse {
  ok: true;
  task: BoardTask;
  results: TaskSendTargetOutcome[];
  delivered: number;
  failed: number;
}

function pathsFromBody(body: unknown): string[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const paths = (body as { paths?: unknown }).paths;
  if (!Array.isArray(paths)) return null;
  const normalized = paths.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
  return normalized.length === paths.length && normalized.length > 0 ? [...new Set(normalized)] : null;
}

interface TaskSendDependencies {
  loadTasks: typeof loadTasksForList;
  listFiles: typeof listFiles;
  deliverConversationMessage: typeof deliverConversationMessage;
  mutateTasks: typeof mutateTasks;

  /** The activity dashboard's request ledger; never throws. */
  recordOperatorRequest?: typeof recordOperatorRequest;
}

const productionDependencies: TaskSendDependencies = {
  loadTasks: loadTasksForList,
  listFiles,
  deliverConversationMessage,
  mutateTasks,

  recordOperatorRequest,
};

async function postTaskSend(
  req: NextRequest,
  ctx: TaskRouteContext,
  dependencies: TaskSendDependencies = productionDependencies,
): Promise<NextResponse<SendResponse | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  /* Who sent the task to its agents (sign-in-and-team §7.1). */
  const actor = teamActor(req);
  const anonymous = refuseAnonymous(actor);
  if (anonymous) return anonymous;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const paths = pathsFromBody(body);
  if (!paths) return NextResponse.json({ error: "paths with conversations are required" }, { status: 400 });

  const { id } = await ctx.params;
  const task = dependencies.loadTasks().find((item) => item.id === id);
  if (!task) return NextResponse.json({ error: "task not found" }, { status: 404 });
  /* Handing a task to agents is work on it: only the machine it names does
     that (docs/design/linked-installs.md M.4 seam 3). */
  const elsewhere = runsElsewhere(task);
  if (elsewhere) return NextResponse.json({ error: elsewhere.error, code: elsewhere.code }, { status: elsewhere.status });
  /* The delivery names each stored image by path, so a teammate sends a task
     only when they uploaded every image on it. Judged before anything is
     recorded or delivered. */
  const uploader = limitedUploader(req);
  if (uploader !== null && (task.attachments ?? []).some((att) => !attachmentUploadedBy(att, uploader))) {
    return NextResponse.json({ error: "this task has an image someone else uploaded; only that person or the owner can send it", code: ATTACHMENT_NOT_YOURS }, { status: 403 });
  }

  const files = await dependencies.listFiles();
  const byPath = new Map(files.map((file) => [file.path, file]));
  const targetEntries = paths.flatMap((targetPath) => {
    const target = byPath.get(targetPath);
    return target && (target.engine === "claude" || target.engine === "codex") ? [target] : [];
  }).sort((left, right) => left.path.localeCompare(right.path));
  const clientRequestId = body && typeof body === "object" && !Array.isArray(body)
    && typeof (body as { clientRequestId?: unknown }).clientRequestId === "string"
    ? (body as { clientRequestId: string }).clientRequestId.trim().slice(0, 128)
    : "";
  if (clientRequestId && !/^[A-Za-z0-9_-]{8,128}$/.test(clientRequestId)) {
    return NextResponse.json({ error: "clientRequestId must be 8-128 URL-safe characters" }, { status: 400 });
  }
  // Admit the entire fan-out before the first delivery. A partial authority
  // write may retain a fence, but must never dispatch an unfenced target.
  try {
    for (const targetPath of paths) admitConversationMember(actor, null, targetPath);
  } catch {
    return NextResponse.json({ error: "conversation authority is unavailable", code: "team_store_unavailable" }, { status: 503 });
  }
  if (targetEntries[0] && directOperatorActivityAuthority(req).ok) {
    /* One request, however many agents it fans out to. */
    dependencies.recordOperatorRequest?.(req, {
      kind: "message",
      idempotencyKey: clientRequestId ? `task-send:${clientRequestId}` : null,
      project: task.project,
    });
  }
  if (targetEntries.length) {
    recordTeamEvent({
      actor,
      action: "message.sent",
      project: task.project,
      subject: { kind: "task", id: task.id, title: task.text.split("\n")[0] ?? null },
      detail: { agents: targetEntries.length },
    });
  }
  /* Durable attachment paths ride in the delivery text (the buildImagePayload
     convention: one path per line after the text). The bytes are task-owned
     from creation, so a failed delivery can never orphan or erase them — the
     old post-send base64 hop that silently dropped image-only tasks is gone. */
  const attachmentPaths = (task.attachments ?? []).map((att) => attachmentPath(att));
  const text = [taskDeliveryText(task.id, task.text), ...attachmentPaths].join("\n");
  let origin: MessageOrigin = { kind: "operator" };
  if (actor.kind === "agent") {
    try {
      origin = agentMessageOrigin(agentRegistry().readOnlySnapshot(), actor.conversationId);
    } catch {
      origin = { kind: "agent", role: "agent", conversationId: actor.conversationId };
    }
  } else if (actor.kind === "service") {
    origin = delegatusMessageOrigin("delegatus", task.project);
  }
  const outcomes: DeliveryOutcome[] = [];
  for (const targetPath of paths) {
    try { admitConversationMember(actor, null, targetPath); }
    catch {
      return NextResponse.json({ error: "conversation authority is unavailable", code: "team_store_unavailable" }, { status: 503 });
    }
    const entry = byPath.get(targetPath);
    outcomes.push(await dependencies.deliverConversationMessage({
      pid: entry?.pid ?? null,
      path: targetPath,
      text,
      images: [],
      origin,
    }));
  }

  const at = isoNow();
  const assembled = assembleSendResults(task, paths, outcomes, at);
  /* The deliveries above already happened; the serialized read-modify-write
     folds their outcome into the freshest snapshot (DELETE mid-send wins:
     the task is gone from that snapshot and nothing is resurrected). */
  const result = dependencies.mutateTasks((tasks) => {
    const outcome = applyAssignmentPatches(tasks, id, assembled.patches, at);
    return { tasks: outcome.ok ? outcome.tasks : undefined, result: outcome };
  });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({
    ok: true,
    task: taskForResponse(req, result.task),
    results: assembled.results,
    delivered: assembled.delivered,
    failed: assembled.failed,
  });
}

const workspacePOST = Object.assign(
  async (req: NextRequest, ctx: TaskRouteContext): Promise<NextResponse<SendResponse | ApiError>> => postTaskSend(req, ctx),
  { withDependencies: postTaskSend },
);

export const POST = workspaceRoute("/api/tasks/[id]/send", workspacePOST);
