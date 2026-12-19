import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { statePath } from "@/lib/configDir";
import { viewerMcpBindings } from "@/lib/mcp/bindings";
import { runAsMcpHttpCaller } from "@/lib/mcp/callerContext";
import { createMcpToolService, MemoryMcpReceiptStore } from "@/lib/mcp/server";
import { reviewScopePOST } from "@/lib/prototypeReview/http";
import { loadPrototypeTask, saveTasks } from "@/lib/tasks/store";
import { PROJECT, SOURCE, TASK_ID, draftRequest, draftTask, draftWorld } from "./fixtures";
import { publishLivePOST } from "./http";

const callerCapability = "p".repeat(43);
const requestArgs = { clientRequestId: "draft", taskId: TASK_ID, title: "Draft",
  files: [{ path: "index.html", text: "<p>First</p>" }] };
const elsewhere = "elsewhere-task";
const linked = "linked-task";
const sibling = "sibling-task";

beforeEach(() => saveTasks([draftTask(), draftTask({ id: sibling }),
  draftTask({ id: elsewhere, project: "different-project" }),
  draftTask({ id: linked, machine: "remote-installation" })]));
afterEach(() => fs.rm(statePath("live-prototypes"), { force: true, recursive: true }));

function tool(world = draftWorld()) {
  const calls: string[] = [];
  const notifications: string[] = [];
  const bindings = viewerMcpBindings(undefined, { post: async (route, args, headers) => {
    expect(headers?.[VIEWER_SPAWN_CAPABILITY_HEADER]).toBe(callerCapability);
    calls.push(route);
    const request = draftRequest(route, "POST", headers, args);
    const response = route.endsWith("/scope") ? await reviewScopePOST(request, world) : await publishLivePOST(request, world, async round => {
      notifications.push(round.id);
      return undefined;
    });
    const body = await response.json() as Record<string, unknown>;
    if (!response.ok) throw new Error(String(body.error));
    return body;
  } });
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore());
  return { calls, notifications, call: (args: Record<string, unknown>, capability: string | null = callerCapability) =>
    runAsMcpHttpCaller(capability ? { capability } : {}, () => service.callTool("publish_live_prototype", args)) };
}

test("a worker and a seat can each publish for a local task in their own project", async () => {
  const worker = tool();
  const first = await worker.call(requestArgs);
  if (!first.ok) throw new Error(first.error);
  expect(first).toMatchObject({ revision: 1 });
  expect(typeof first.prototypeId).toBe("string");
  expect(worker.calls).toEqual(["/api/prototype-reviews/scope", "/api/live-prototypes"]);
  const replay = await worker.call(requestArgs);
  expect(replay).toMatchObject({ ok: true, replayed: true, prototypeId: first.prototypeId });
  const seat = tool(draftWorld({ caller: () => ({ conversationId: "conversation_seat", project: PROJECT }) }));
  expect(await seat.call({ ...requestArgs, clientRequestId: "seat-update", prototypeId: first.prototypeId,
    files: [{ path: "index.html", text: "<p>Second</p>" }] })).toMatchObject({ ok: true, reviewId: first.reviewId, revision: 2 });
  expect(worker.notifications).toEqual([String(first.reviewId)]);
  expect(seat.notifications).toEqual([]);
  expect(loadPrototypeTask(TASK_ID)?.prototypeReviews?.[0]?.critic).toBeUndefined();
});

test("a pipeline inherits exactly one task and cannot name a different one in the same project", async () => {
  const world = draftWorld({ stage: () => ({ project: PROJECT, taskIds: [TASK_ID], source: { ...SOURCE, pipelineId: "draft-lane", stageId: "draft", attempt: 1 } }) });
  const bound = tool(world);
  expect(await bound.call({ ...requestArgs, clientRequestId: "switched", taskId: sibling })).toMatchObject({ ok: false });
  expect(await bound.call({ ...requestArgs, taskId: undefined })).toMatchObject({ ok: true, revision: 1 });
  expect(loadPrototypeTask(sibling)?.prototypeReviews ?? []).toHaveLength(0);
  expect(loadPrototypeTask(TASK_ID)?.prototypeReviews?.[0]?.source).toMatchObject({ stageId: "draft", pipelineId: "draft-lane" });
  world.stage = () => ({ project: PROJECT, taskIds: [TASK_ID, sibling], source: SOURCE });
  expect(await bound.call({ ...requestArgs, taskId: undefined })).toMatchObject({ ok: false });
});

test("taskless, anonymous, foreign and linked targets cannot publish or recover a receipt", async () => {
  const world = draftWorld();
  const agent = tool(world);
  for (const [key, taskId] of [["no-task", undefined], ["other-project", elsewhere], ["linked", linked]] as const) {
    expect(await agent.call({ ...requestArgs, taskId, clientRequestId: key })).toMatchObject({ ok: false });
  }
  expect(await agent.call(requestArgs, null)).toMatchObject({ ok: false });
  const started = await agent.call(requestArgs);
  if (!started.ok) throw new Error(started.error);
  expect(await agent.call({ ...requestArgs, clientRequestId: "wrong-task", taskId: sibling, prototypeId: started.prototypeId })).toMatchObject({ ok: false });
  world.caller = () => ({ ...SOURCE, project: "different-project" });
  expect(await agent.call(requestArgs)).toMatchObject({ ok: false });
  for (const id of [elsewhere, linked, sibling]) expect(loadPrototypeTask(id)?.prototypeReviews ?? []).toHaveLength(0);
  const browser = draftWorld({ caller: () => ({ conversationId: null, project: null }) });
  expect((await publishLivePOST(draftRequest("/api/live-prototypes", "POST", {}, requestArgs), browser)).status).toBe(403);
});
