import { keepReportPicturesSoon } from "@/lib/reportMedia/paths";
import { operatorTimeZone } from "@/lib/operator/settings";
import { requestWorkspaceScope, filterWorkspaceRows, workspaceRoute, assertWorkspaceProject, limitedImageReach } from "@/lib/team/workspaceRoute";
import fs from "node:fs";

import { NextRequest, NextResponse } from "next/server";

import { recordOperatorRequest } from "@/lib/activity/requestLedger";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { accessKeyWithheld, isHumanActor, recordTeamEvent, refuseAnonymous, teamActor } from "@/lib/team";
import { attachmentPath, attachmentWithinReach, sweepAttachments } from "@/lib/tasks/attachments";
import { workLinksForBoard } from "@/lib/forge/resolve";
import type { ResolvedWorkLinks } from "@/lib/forge/workLinks";
import { loadPipelinesForList } from "@/lib/pipelines/store";
import { projectTaskPipelineIds, type TaskPipelineReadModel } from "@/lib/pipelines/taskBinding";
import { taskSeatHoldingSnapshot } from "@/lib/tasks/seatHolding";
import { createTask, patchTask, type CreateTaskInput, type CreateTaskResult } from "@/lib/tasks/commands";
import { loadTasksByIds, loadTasksForList, mutateTasksFile } from "@/lib/tasks/store";
import { withoutOperatorQuote } from "@/lib/tasks/operatorRequest";
import type { BoardTask } from "@/lib/tasks/types";
import { decodeTaskCursor, encodeTaskCursor, ISO_INSTANT, newerFirst, newerThan, TASK_ID_LIMIT, TASK_PAGE_DEFAULT, TASK_PAGE_MAX } from "@/lib/tasks/pageCursor";
import { OPERATOR_PAUSE_RESUME_ACTOR } from "@/lib/pauseResumeActor";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ApiError } from "@/lib/types";
import { taskForResponse, withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The query parameters GET reads. */
const LIST_PARAMETERS = new Set(["project", "status", "id", "doneBefore", "limit", "cursor"]);
const TASK_STATUSES = new Set<string>(["inbox", "assigned", "blocked", "done"]);
type ListAnswer = { tasks: TaskPipelineReadModel[]; nextCursor?: string | null; workLinks?: Record<string, ResolvedWorkLinks> };

const refuse = (error: string) => NextResponse.json({ error }, { status: 400 });

/**
 * With no query, return every visible task. Repeated `id` parameters select
 * tasks in collection order. Project, status and workspace filters apply to
 * both the keyed and full reads.
 * A time bound, limit or cursor selects a page in descending finish
 * order. Older cards load their full records through the same id filter.
 */
async function workspaceGET(req: NextRequest): Promise<NextResponse<ListAnswer | ApiError>> {
  const params = req.nextUrl.searchParams;
  const unknown = [...new Set(params.keys())].filter((key) => !LIST_PARAMETERS.has(key));
  if (unknown.length > 0) {
    return refuse(`unsupported query parameter${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}; this route reads ${[...LIST_PARAMETERS].join(", ")}`);
  }
  const projects = new Set(params.getAll("project"));
  const statuses = new Set(params.getAll("status").flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean));
  const badStatus = [...statuses].filter((status) => !TASK_STATUSES.has(status));
  if (badStatus.length > 0) {
    return refuse(`unknown task status ${badStatus.join(", ")}; a status is one of ${[...TASK_STATUSES].join(", ")}`);
  }
  /* Exactly as written: the store keeps ids older writers minted, surrounding
     whitespace included, and a page hands them out, so a trimmed id would name
     another task or none. Only the empty one names nothing. */
  const ids = new Set(params.getAll("id"));
  if (ids.has("")) return refuse("an id is a task id; an empty id names no task");
  if (ids.size > TASK_ID_LIMIT) return refuse(`at most ${TASK_ID_LIMIT} ids in one read; this one named ${ids.size}`);
  for (const key of ["doneBefore", "limit", "cursor"]) {
    if (params.getAll(key).length > 1) return refuse(`${key} is named once`);
  }
  const doneBefore = params.get("doneBefore");
  if (doneBefore !== null && (!ISO_INSTANT.test(doneBefore) || !Number.isFinite(Date.parse(doneBefore)))) {
    return refuse("doneBefore is an ISO instant in UTC, such as 2026-12-01T00:00:00.000Z");
  }
  const limitText = params.get("limit");
  if (limitText !== null && !/^\d{1,3}$/.test(limitText)) return refuse(`limit is a whole number from 1 to ${TASK_PAGE_MAX}`);
  const limitValue = limitText === null ? null : Number(limitText);
  if (limitValue !== null && (limitValue < 1 || limitValue > TASK_PAGE_MAX)) return refuse(`limit is a whole number from 1 to ${TASK_PAGE_MAX}`);
  const cursorText = params.get("cursor");
  const cursor = cursorText === null ? null : decodeTaskCursor(cursorText);
  if (cursorText !== null && !cursor) return refuse("cursor is not one this route issued");
  const paged = doneBefore !== null || limitValue !== null || cursor !== null;
  const limit = limitValue ?? (paged ? TASK_PAGE_DEFAULT : null);
  try {
    /* Deliberately no migration here. This route serves the task LIST, which
       shows every task whatever its board flag, so it has nothing to migrate
       for — and a GET that writes surprises every caller. The board reads its
       tasks through /api/files, and that is where the one-time migration runs.
       Both reads are the shared list caches, never a copy of every stored row:
       the projection below copies each task it returns and only reads the
       pipelines. */
    const rows = ids.size ? loadTasksByIds(ids) : loadTasksForList();
    const before = doneBefore === null ? null : Date.parse(doneBefore);
    const scope = requestWorkspaceScope(req);
    let tasks = filterWorkspaceRows(scope, rows).filter((task) => (projects.size === 0 || projects.has(task.project))
      && (statuses.size === 0 || statuses.has(task.status))
      && (before === null || (task.status === "done" && Date.parse(task.doneAt ?? task.updatedAt) < before)));
    let nextCursor: string | null | undefined;
    if (paged) {
      tasks.sort(newerFirst);
      if (cursor) {
        tasks = tasks.filter((task) => newerThan(cursor, task));
      }
      const page = tasks.slice(0, limit!);
      nextCursor = tasks.length > page.length ? encodeTaskCursor(page.at(-1)!) : null;
      tasks = page;
    }
    /* A lane reaches a task by the task's id alone, and that binding outlives
       the task's move to another project. Only the lanes this caller could
       read themselves therefore answer here, once for both projections: the
       lane ids a task names and the links a lane carries to it. */
    const pipelines = filterWorkspaceRows(scope, loadPipelinesForList());
    const projected = withPrototypeReviewSummaries(projectTaskPipelineIds(tasks, pipelines)).map(withoutOperatorQuote);
    /* A keyed or paged read opens tasks the board summary left out: their
       resolved PR and issue links travel with them, for exactly the tasks this
       caller's scope let through. */
    const workLinks = ids.size || paged ? workLinksForBoard(pipelines, tasks).tasks : undefined;
    // Agents read prototype contents through the project-scoped review tool.
    if (req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) for (const task of projected) delete task.prototypeReview;
    return NextResponse.json({ tasks: projected, ...(nextCursor !== undefined ? { nextCursor } : {}), ...(workLinks && Object.keys(workLinks).length ? { workLinks } : {}) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "task read model unavailable" }, { status: 500 });
  }
}

async function workspacePOST(req: NextRequest): Promise<NextResponse<{ ok: true; task: BoardTask; matched?: boolean; notes?: string[] } | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;

  /* Who created it (sign-in-and-team §7.3): a person needs a member in team mode. */
  const actor = teamActor(req);
  const anonymous = refuseAnonymous(actor);
  if (anonymous) return anonymous;

  let body: CreateTaskInput;
  try {
    body = (await req.json()) as CreateTaskInput;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  /* The solo operator or the team's owner: only their assigned create is
     stamped as the operator's own request. */
  const owner = isHumanActor(actor) && !accessKeyWithheld(req);

  const result = mutateTasksFile<CreateTaskResult>((state) => {
    assertWorkspaceProject(req, typeof body.project === "string" ? body.project : null);
    const reach = limitedImageReach(req);
    let outcome = createTask(state.tasks, body, state.recentCreates, {
      /* An attachment ref only becomes task-owned once its bytes are actually
         in the store — a stale/forged ref is rejected loudly, never dangling.
         A teammate attaches the images of the tasks in their projects and
         their own uploads: any other answers as if it were not stored. */
      attachmentExists: (att) => fs.existsSync(attachmentPath(att)) && (!reach || attachmentWithinReach(att, reach, state.tasks)),
      defaultDue: true, dueTimeZone: operatorTimeZone() ?? undefined,
      explicit: true, seatHolding: taskSeatHoldingSnapshot(), statusActor: OPERATOR_PAUSE_RESUME_ACTOR,
    });
    if (outcome.ok && !outcome.replay && !outcome.matched && outcome.task.status === "inbox" && owner && body.status === "assigned") {
      /* A create answers Inbox; the owner's create in Assigned is the same
         move into that column, made in the same write. A hold that parks
         nothing travels with it: a status move alone would drop it. */
      const assigned = patchTask(outcome.tasks, outcome.task.id,
        { status: "assigned", ...(outcome.task.hold ? { hold: body.hold } : {}) }, outcome.task.createdAt,
        { actor: "operator", statusActor: OPERATOR_PAUSE_RESUME_ACTOR, operatorRequestStamp: () => ({ via: "board" }) });
      if (assigned.ok) outcome = { ...outcome, tasks: assigned.tasks, task: assigned.task };
    }
    if (outcome.ok) assertWorkspaceProject(req, outcome.task.project);
    /* Persist only a fresh create; a validation failure or a replay (which left
       the list and receipts untouched) skips the rewrite. */
    const persist = outcome.ok && !outcome.replay ? { tasks: outcome.tasks, recentCreates: outcome.recentCreates } : undefined;
    return { state: persist, result: outcome };
  });
  if (!result.ok) return NextResponse.json({ error: result.error, ...(body.findingKey !== undefined && result.code ? { code: result.code, field: result.field } : {}) }, { status: result.status });
  if (!result.replay) keepReportPicturesSoon([result.task.text, result.task.details]);
  /* Best-effort GC of stale, unreferenced staged uploads. A dangling reference
     is impossible by construction: `createTask` re-checks `attachmentExists`
     inside the same synchronous `mutateTasksFile` block that persists the task,
     with no `await` before the write — so a concurrent request cannot delete a
     referenced file between the check and the persist. The sweep additionally
     reads the freshest task list (not this request's snapshot), so it never
     evaluates references against stale state. */
  sweepAttachments(loadTasksForList(), Date.now());
  /* A replayed create answers the same task, so its id is the key. */
  if (directOperatorActivityAuthority(req).ok) {
    recordOperatorRequest(req, { kind: "task", idempotencyKey: `task-create:${result.task.id}`, project: result.task.project });
  }
  if (!result.replay) {
    recordTeamEvent({
      actor,
      action: result.matched ? "task.changed" : "task.created",
      project: result.task.project,
      subject: { kind: "task", id: result.task.id, title: result.task.text.split("\n")[0] ?? null },
    });
  }
  /* An icon that names no lucide icon, or a colour that is no task colour, was
     clamped to none, and says so (#2102). */
  return NextResponse.json({ ok: true, task: taskForResponse(req, result.task), ...(result.matched !== undefined ? { matched: result.matched } : {}), ...(result.notes ? { notes: result.notes } : {}) });
}

export const GET = workspaceRoute("/api/tasks", workspaceGET, true);

export const POST = workspaceRoute("/api/tasks", workspacePOST);
