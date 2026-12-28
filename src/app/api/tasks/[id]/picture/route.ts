import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { statePath } from "@/lib/configDir";
import { readDoneRowsReadonly } from "@/lib/done/store";
import { finishedPicture, taskPicture } from "@/lib/done/taskPicture";
import { loadPipelinesForTask } from "@/lib/pipelines/store";
import { renderedFrames } from "@/lib/pipelines/verdict";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { loadTasksByIds } from "@/lib/tasks/store";
import { assertWorkspaceReadProject, workspaceRoute } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Resolve the same media references as the task album and Finished, only
    for the requested task. The image handlers still authorize the bytes. */
async function workspaceGET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const { id } = await context.params;
  const task = loadTasksByIds(new Set([id]))[0];
  if (!task) return NextResponse.json({ error: "task not found" }, { status: 404 });
  assertWorkspaceReadProject(request, task.project);
  const projects = projectAliasKeys(task.project);
  const lanes = loadPipelinesForTask(id).filter(lane => projects.includes(lane.project));
  const source = (pipelineId: string, file: string) => `/api/artifact?${new URLSearchParams({
    taskId: id, path: path.join(statePath("evidence"), pipelineId, file),
  })}`;
  if (request.nextUrl.searchParams.get("stages") === "1") {
    // Only the opened task requests report pictures, including returned work.
    const frames = lanes.flatMap(lane => !/^[\w-]+$/.test(lane.id) ? [] : lane.runs.flatMap(run =>
      run.attempts.flatMap(attempt => {
        if (attempt.historical) return [];
        const parsed = renderedFrames.safeParse(attempt.verdict?.frames);
        return parsed.success ? parsed.data.map(frame => ({
          pipelineId: lane.id, stageId: run.stageId, attempt: attempt.n, src: source(lane.id, frame.path),
        })) : [];
      })));
    return NextResponse.json({ frames }, { headers: { "cache-control": "private, no-store" } });
  }
  const selected = taskPicture(lanes);
  const picture = selected && /^[\w-]+$/.test(selected.pipelineId) && renderedFrames.safeParse([selected.frame]).success
    ? { ...selected, src: source(selected.pipelineId, selected.frame.path) }
    : finishedPicture(id, projects, lanes, readDoneRowsReadonly());
  return NextResponse.json({ picture }, { headers: { "cache-control": "private, no-store" } });
}

export const GET = workspaceRoute("/api/tasks/[id]/picture", workspaceGET);
