import { expect, test } from "bun:test";
import { deepFreeze } from "@/lib/deepFreeze";
import { NextRequest } from "next/server";

import type { Pipeline } from "@/lib/pipelines/types";
import { applyAssignmentPatches, removeAssignment } from "@/lib/tasks/commands";
import type { BoardTask } from "@/lib/tasks/types";

import { DELETE, PATCH, POST } from "./route";

test("POST ensures a pipeline from the attached conversation profile", async () => {
  let tasks: BoardTask[] = [{
    id: "task-1",
    project: "viewer",
    status: "inbox",
    text: "Attach existing builder",
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  }];
  const bindingCalls: unknown[] = [];
  const dependencies = {
    loadTasks: () => deepFreeze(structuredClone(tasks)),
    mutateTasks: (mutator: (current: BoardTask[]) => { tasks?: BoardTask[]; result: unknown }) => {
      const mutation = mutator(tasks);
      if (mutation.tasks) tasks = mutation.tasks;
      return mutation.result;
    },
    spawnParamsForPath: () => ({ repoDir: "/repo", engine: "codex" as const, model: "gpt-5.6-sol", effort: "high", srcPath: "/sessions/builder.jsonl" }),
    ensureTaskPipelineForAssignment: async (task: BoardTask, spawnParams: unknown) => {
      bindingCalls.push({ taskId: task.id, spawnParams });
      return { pipeline: { id: "pipeline-test" } as Pipeline };
    },
  } as Parameters<typeof POST.withDependencies>[2];
  const response = await POST.withDependencies(new NextRequest("http://127.0.0.1/api/tasks/task-1/assignment", {
    method: "POST",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ path: "/sessions/builder.jsonl" }),
  }), { params: Promise.resolve({ id: "task-1" }) }, dependencies);

  expect(response.status).toBe(200);
  expect(bindingCalls).toEqual([{
    taskId: "task-1",
    spawnParams: { repoDir: "/repo", engine: "codex", model: "gpt-5.6-sol", effort: "high", srcPath: "/sessions/builder.jsonl" },
  }]);
  expect(tasks[0]!.assignments).toEqual([expect.objectContaining({ path: "/sessions/builder.jsonl", state: "handoff" })]);

  const replay = await POST.withDependencies(new NextRequest("http://127.0.0.1/api/tasks/task-1/assignment", {
    method: "POST",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ path: "/sessions/builder.jsonl" }),
  }), { params: Promise.resolve({ id: "task-1" }) }, dependencies);
  expect(replay.status).toBe(200);
  expect(bindingCalls).toHaveLength(1);
});

test("DELETE rejects a body without a stable assignment handle", async () => {
  const request = new NextRequest("http://127.0.0.1/api/tasks/task-1/assignment", {
    method: "DELETE",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ path: " ", conversationId: "", panePid: null }),
  });
  const response = await DELETE(request, { params: Promise.resolve({ id: "task-1" }) });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "launchId, path, conversationId or panePid is required" });
});

function ghostTask(extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id: "ghost",
    project: "viewer",
    status: "assigned",
    text: "Exercise legacy spawn fixture",
    placement: "unplaced",
    origin: { kind: "launch", key: "launch-ghost", refinement: "pending" },
    assignments: [{ launchId: "launch-ghost", conversationId: "conversation_ghost", path: null, panePid: null, state: "linked", error: null, at: "2026-09-23T16:17:59.900Z", engine: "codex" }],
    createdAt: "2026-09-23T16:17:59.900Z",
    updatedAt: "2026-09-23T16:17:59.900Z",
    ...extra,
  } as BoardTask;
}

function dismissRequest(body: unknown): NextRequest {
  return new NextRequest("http://127.0.0.1/api/tasks/ghost/assignment", {
    method: "PATCH",
    headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("PATCH dismisses a launch that never started: its row is kept as failed and the ghost placeholder is done", async () => {
  let tasks = [ghostTask()];
  const dependencies = {
    mutateTasks: (mutator: (current: BoardTask[]) => { tasks?: BoardTask[]; result: unknown }) => {
      const mutation = mutator(tasks);
      if (mutation.tasks) tasks = mutation.tasks;
      return mutation.result;
    },
    transcriptExists: () => false,
    linkedPipeline: () => false,
  } as unknown as Parameters<typeof PATCH.withDependencies>[2];
  const response = await PATCH.withDependencies(dismissRequest({ launchId: "launch-ghost", conversationId: "conversation_ghost", dismiss: "launch-did-not-start" }), { params: Promise.resolve({ id: "ghost" }) }, dependencies);
  expect(response.status).toBe(200);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]!.status).toBe("done");
  expect(tasks[0]!.fieldEdits?.status?.by).toBe("operator");
  expect(tasks[0]!.assignments).toEqual([expect.objectContaining({ launchId: "launch-ghost", state: "failed", error: "launch did not start (dismissed)" })]);
});

test("PATCH refuses a launch whose conversation has a transcript, and a body that names nothing", async () => {
  let tasks = [ghostTask()];
  const dependencies = {
    mutateTasks: (mutator: (current: BoardTask[]) => { tasks?: BoardTask[]; result: unknown }) => {
      const mutation = mutator(tasks);
      if (mutation.tasks) tasks = mutation.tasks;
      return mutation.result;
    },
    transcriptExists: () => true,
    linkedPipeline: () => false,
  } as unknown as Parameters<typeof PATCH.withDependencies>[2];
  const started = await PATCH.withDependencies(dismissRequest({ conversationId: "conversation_ghost", dismiss: "launch-did-not-start" }), { params: Promise.resolve({ id: "ghost" }) }, dependencies);
  expect(started.status).toBe(409);
  const nothing = await PATCH.withDependencies(dismissRequest({ dismiss: "launch-did-not-start" }), { params: Promise.resolve({ id: "ghost" }) }, dependencies);
  expect(nothing.status).toBe(400);
  const unknown = await PATCH.withDependencies(dismissRequest({ conversationId: "conversation_ghost" }), { params: Promise.resolve({ id: "ghost" }) }, dependencies);
  expect(unknown.status).toBe(400);
  expect(tasks[0]!.assignments[0]!.state).toBe("linked");
});

test("PATCH dismisses a launch its own failure already marked failed, and clears the Needs-you item it raised (#2170)", async () => {
  let tasks = [ghostTask({ status: "inbox", origin: undefined, assignments: [{ launchId: "launch-ghost", conversationId: "conversation_ghost", path: null, panePid: null, state: "failed", error: "No healthy Claude account is available.", at: "2026-09-23T16:17:59.900Z" }] })];
  const cleared: unknown[] = [];
  const dependencies = {
    mutateTasks: (mutator: (current: BoardTask[]) => { tasks?: BoardTask[]; result: unknown }) => {
      const mutation = mutator(tasks);
      if (mutation.tasks) tasks = mutation.tasks;
      return mutation.result;
    },
    transcriptExists: () => false,
    linkedPipeline: () => false,
    clearAttention: async (ref: unknown) => { cleared.push(ref); },
  } as unknown as Parameters<typeof PATCH.withDependencies>[2];
  const response = await PATCH.withDependencies(dismissRequest({ launchId: "launch-ghost", conversationId: "conversation_ghost", dismiss: "launch-did-not-start" }), { params: Promise.resolve({ id: "ghost" }) }, dependencies);
  expect(response.status).toBe(200);
  expect(tasks[0]).toMatchObject({ status: "inbox", assignments: [{ state: "failed", error: "launch did not start (dismissed)" }] });
  expect(cleared).toEqual([expect.objectContaining({ launchId: "launch-ghost", conversationId: "conversation_ghost" })]);
});

test("a Legatus task is refused through every ordinary assignment write, before a pipeline or a response", async () => {
  const task = ghostTask({ project: "legatus:fixture", text: "Service reminder" });
  let writes = 0, bindings = 0, cleared = 0;
  const mutateTasks = (mutator: (current: BoardTask[]) => { tasks?: BoardTask[]; result: unknown }) => {
    const mutation = mutator([task]);
    if (mutation.tasks) writes++;
    return mutation.result;
  };
  const request = (method: string, body: unknown) => new NextRequest("http://127.0.0.1/api/tasks/ghost/assignment", {
    method, headers: { origin: "http://127.0.0.1", host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const context = { params: Promise.resolve({ id: task.id }) };
  const attached = await POST.withDependencies(request("POST", { path: "/sessions/builder.jsonl" }), context, {
    loadTasks: () => [task], mutateTasks,
    spawnParamsForPath: () => ({ repoDir: "/repo", engine: "codex" as const, model: null, effort: null, srcPath: "/sessions/builder.jsonl" }),
    ensureTaskPipelineForAssignment: async () => { bindings++; return { pipeline: { id: "pipeline-test" } as Pipeline }; },
  } as unknown as Parameters<typeof POST.withDependencies>[2]);
  const dismissed = await PATCH.withDependencies(request("PATCH", { launchId: task.assignments[0]!.launchId, dismiss: "launch-did-not-start" }), context, {
    mutateTasks, transcriptExists: () => false, linkedPipeline: () => false, clearAttention: async () => { cleared++; },
  } as unknown as Parameters<typeof PATCH.withDependencies>[2]);
  for (const response of [attached, dismissed]) {
    expect(response.status).toBe(403);
    expect(JSON.stringify(await response.json())).not.toContain("Service reminder");
  }
  expect({ writes, bindings, cleared }).toEqual({ writes: 0, bindings: 0, cleared: 0 });
  // An unmatched handle used to answer with the whole task.
  expect(removeAssignment([task], task.id, { path: "/sessions/unrelated.jsonl" })).toMatchObject({ ok: false, status: 403, code: "TASK_PROJECT_REFUSED" });
  expect(applyAssignmentPatches([task], task.id, [], undefined, { legatusProject: "legatus:other" })).toMatchObject({ ok: false, status: 403 });
  expect(applyAssignmentPatches([task], task.id, [], undefined, { legatusProject: task.project }).ok).toBe(true);
});
