import { withMaterialFixture } from "@/lib/artifact/materialFixture";
import { mediaFilename, sniffPrototype } from "./copy";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { saveTasks, loadTasks } from "@/lib/tasks/store";
import { patchTask } from "@/lib/tasks/commands";
import { publishPOST as gatedPublishPOST, reviewGET, reviewPOST, reviewReadPOST, resendTelegramPOST } from "./http";
import { viewerMcpBindings } from "@/lib/mcp/bindings";
import { VIEWER_SPAWN_CAPABILITY_ENV, VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { GET as imageGET } from "@/app/api/image/route";
import { prototypeMediaGET } from "./media";
import { PROTOTYPE_LIMITS } from "./input";
import { prototypeReviewNotices, prototypeReviewSummary, readPrototypeReviews, withPrototypeReviewSummaries } from "./read";
import { prototypeReviewReplica } from "./model";
import { isPrototypeReplica } from "./replica";
import { migrateWaitingFormRefsAtStartup } from "@/lib/tasks/waitingFormRefMigration";
import { encodeTask, decodeWireRow, isWireTask } from "@/lib/links/taskWire";
import { injectStateWriteFaultForTests } from "@/lib/state/sqliteStateStore";
import { roundDirectory, roundMedia, mutatePrototypeRound } from "./store";
import { buildPipeline, savePipelines } from "@/lib/pipelines/store";
import { prototypeWorld } from "./world";
import { settlePrototypeDeliveriesForTests } from "./deliveryWorker";
import { GET as tasksGET } from "@/app/api/tasks/route";
import { PATCH as taskPATCH } from "@/app/api/tasks/[id]/route";
import { DELETE as assignmentDELETE, PATCH as assignmentPATCH } from "@/app/api/tasks/[id]/assignment/route";
import { taskAcknowledgement } from "@/lib/mcp/listAnswers";
import type { PrototypeWorld } from "./world";
import type { PublishPrototypeInput, PrototypeReviewRead } from "./types";
import { MCP_TOOL_NAMES, TOOL_INPUT_SCHEMAS, createMcpToolService, MemoryMcpReceiptStore } from "@/lib/mcp/server";

import * as prototypeHttp from "./http";
import { PrototypeError } from "./input";
import { clearSeatRoundsForTests, insertSeatRound } from "./seatRounds";

import { questions } from "./questionnaire.fixture";

import { criticLane, criticAttempt } from "./criticGate.fixture";
const reviewedWorld: PrototypeWorld = {
  ...prototypeWorld, caller: () => ({ conversationId: "conversation_publisher", project: "project-a" }),
  stage: () => ({ taskIds: ["task-prototype"], project: "project-a", source: { conversationId: "conversation_publisher", pipelineId: "prototype-lane", stageId: "publish", attempt: 1 } }),
  pipeline: () => criticLane(),
};
const publishPOST = (req: NextRequest, world: PrototypeWorld = reviewedWorld) => gatedPublishPOST(req, world);

const roots: string[] = [];
const PNG = Buffer.from([137,80,78,71,13,10,26,10]);
const MP4 = Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from("ftypisom"),Buffer.alloc(12)]);
const WEBM = Buffer.concat([Buffer.from([0x1a,0x45,0xdf,0xa3,0x42,0x82,0x84]),Buffer.from("webm")]);
beforeEach(() => saveTasks([task()]));
function task() { return { id: "task-prototype", project: "project-a", status: "inbox" as const, placement: "unplaced" as const, text: "Review layout", assignments: [], sources: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z" }; }
afterEach(async () => { await settlePrototypeDeliveriesForTests(); injectStateWriteFaultForTests(null); for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
function request(url: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, { headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
}
async function source() { const root = await fs.mkdtemp(path.join(process.env.HOME!, "prototype-source-")); roots.push(root); return root; }
async function fullInput(key = "full"): Promise<PublishPrototypeInput & { variants: NonNullable<PublishPrototypeInput["variants"]> }> {
  const root = await source();
  await fs.writeFile(path.join(root,"new.png"),PNG); await fs.writeFile(path.join(root,"original.png"),Buffer.concat([PNG,Buffer.from("original")]));
  await fs.writeFile(path.join(root,"clip.mp4"),MP4); await fs.writeFile(path.join(root,"clip.webm"),WEBM);
  return { clientRequestId: key, taskId: "task-prototype", title: "Review layout", variants: [
    { number: 1, name: "Compact", description: "Keeps the controls together.", frames: [{ path: path.join(root,"new.png"), originalPath: path.join(root,"original.png"),caption: "Changed controls" }],videos: [{ path: path.join(root,"clip.mp4"),caption: "Transition" },{ path: path.join(root,"clip.webm"),caption: "Scroll" }] },
    { number: 2,name: "Roomy",description: "Leaves space around the controls.",frames: [{ path: path.join(root,"new.png"),caption: "New layout" }] },
  ] };
}
async function publish(input: PublishPrototypeInput,world?: PrototypeWorld) { const response = await publishPOST(request("/api/prototype-reviews",input),world); expect(response.status).toBe(200); return (await response.json()).reviewId as string; }
async function read() { return (await (await reviewGET(request("/api/tasks/task-prototype/prototypes"),"task-prototype")).json()) as PrototypeReviewRead; }
test("publication copies a task's prototype before its worktree disappears", async () => {
  saveTasks([task()]);
  const root = await fs.mkdtemp(path.join(process.env.HOME!, "prototype-source-")); roots.push(root);
  await fs.writeFile(path.join(root, "variant-1-desktop-1440-en-open.png"), Buffer.from([137,80,78,71,13,10,26,10]));
  const response = await publishPOST(request("/api/prototype-reviews", {
    clientRequestId: "publish-first", taskId: "task-prototype", title: "Review layout", dir: root,
    variants: [{ number: 1, name: "Compact", description: "Keeps the controls together." }],
  }));
  expect(response.status).toBe(200);
  await fs.rm(root, { recursive: true });
  const read = await reviewGET(request("/api/tasks/task-prototype/prototypes"), "task-prototype");
  const body = await read.json();
  expect(body.rounds[0].variants[0].frames[0].image.available).toBe(true);
  expect(body.waitingReviewId).toBe(body.rounds[0].id);
  expect(loadTasks()[0]!.prototypeReviews).toHaveLength(1);
});

test("a hold write reads a published unanswered form from stored task history, then releases after its answer", async () => {
  const reviewId = await publish(await fullInput("stored-form-hold"));
  const pending = patchTask(loadTasks(), "task-prototype", { status: "blocked", hold: { kind: "operator", note: "" } }, "2026-10-01T00:01:00Z", { actor: "operator" });
  expect(pending).toMatchObject({ ok: true, task: { status: "blocked", hold: { kind: "operator", note: "" } } });
  const answered = await reviewPOST(request("/review", { reviewId, chosen: [1], comment: "Use the compact layout." }), "task-prototype");
  expect(answered.status).toBe(200);
  const released = patchTask(loadTasks(), "task-prototype", { status: "blocked", hold: { kind: "operator", note: "" } }, "2026-10-01T00:02:00Z", { actor: "operator" });
  expect(released).toMatchObject({ ok: true, task: { status: "inbox" } });
});

test("the agent surface exposes a publishing tool and a decision read", () => {
  expect(MCP_TOOL_NAMES).toContain("publish_prototype_review");
  expect(MCP_TOOL_NAMES).toContain("read_prototype_review");
  expect(TOOL_INPUT_SCHEMAS.publish_prototype_review.safeParse({ clientRequestId: "agent",title: "Layout",dir: "/var/tmp/frames",variants: [{number: 1,name: "Compact",description: "Keeps controls together."}] }).success).toBe(true);
});
test("the full form keeps originals, captions and videos; safe routes serve copied bytes and ranges", async () => {
  const input = await fullInput(); const id = await publish(input); const review = (await read()).rounds[0]!;
  const frame = review.variants[0]!.frames[0]!;
  expect(frame.caption).toBe("Changed controls"); expect(frame.original?.available).toBe(true);
  const shortRound = id.slice(0, 11);
  const image = await imageGET(request(`/api/image?taskId=task-prototype&prototype=${shortRound}&media=${frame.image.id.slice(0, 8)}`)); expect(image.status, image.status === 200 ? "" : JSON.stringify(await image.clone().json())).toBe(200); expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG);
  const original = await imageGET(request(`/api/image?taskId=task-prototype&prototype=${shortRound}&media=${frame.original!.id.slice(0, 8)}`)); expect(original.status).toBe(200); expect(Buffer.from(await original.arrayBuffer())).toEqual(Buffer.concat([PNG,Buffer.from("original")]));
  const media = review.variants[0]!.videos[0]!.media;
  const rangeRequest = request(media.url!); rangeRequest.headers.set("range","bytes=4-11");
  const video = await prototypeMediaGET(rangeRequest,"task-prototype",shortRound,media.id.slice(0, 8),"video");
  expect(video.status).toBe(206); expect(video.headers.get("content-range")).toBe(`bytes 4-11/${MP4.length}`); expect(Buffer.from(await video.arrayBuffer())).toEqual(Buffer.from("ftypisom"));
  rangeRequest.headers.set("range","bytes=999-"); expect((await prototypeMediaGET(rangeRequest,"task-prototype",id,media.id,"video")).status).toBe(416);
  rangeRequest.headers.set("range","bytes=-4"); const suffix = await prototypeMediaGET(rangeRequest,"task-prototype",id,media.id,"video"); expect(suffix.status).toBe(206); await suffix.arrayBuffer();
  expect((await prototypeMediaGET(request(media.url!),"task-prototype",id,"f".repeat(64),"video")).status).toBe(404);
  expect(JSON.stringify(review)).not.toContain(process.env.HOME!);
});
test("short prototype media references refuse colliding review and media prefixes", async () => {
  const id = await publish(await fullInput("media-prefix-collision"));
  const review = (await read()).rounds[0]!;
  const imageId = review.variants[0]!.frames[0]!.image.id;
  const videoId = review.variants[0]!.videos[0]!.media.id;
  const collidingReview = `${id.slice(0, 11)}${id[11] === "a" ? "b" : "a"}${id.slice(12)}`;
  mutatePrototypeRound("task-prototype", id, round => {
    const frame = round.variants[0]!.frames[0]!;
    frame.original = { ...frame.image, id: `${imageId.slice(0, 8)}${imageId[8] === "a" ? "b" : "a"}${imageId.slice(9)}` };
    const otherVideo = round.variants[0]!.videos[1]!.media;
    round.variants[0]!.videos[1]!.media = { ...otherVideo, id: `${videoId.slice(0, 8)}${videoId[8] === "a" ? "b" : "a"}${videoId.slice(9)}` };
  });
  const imageCollision = await imageGET(request(`/api/image?taskId=task-prototype&prototype=${id.slice(0, 11)}&media=${imageId.slice(0, 8)}`));
  expect(imageCollision.status).toBe(409);
  const videoCollision = await prototypeMediaGET(request("/api/prototypes/media"), "task-prototype", id, videoId.slice(0, 8), "video");
  expect(videoCollision.status).toBe(409);

  mutatePrototypeRound("task-prototype", id, (round, taskRow) => {
    if (!taskRow?.prototypeReviews) throw new Error("published round is missing from its task");
    const original = structuredClone(round);
    round.id = collidingReview;
    taskRow.prototypeReviews.push(original);
  });
  const reviewCollision = await imageGET(request(`/api/image?taskId=task-prototype&prototype=${id.slice(0, 11)}&media=${imageId}`));
  expect(reviewCollision.status).toBe(409);
});
test("directory convention pairs original and changed pictures and skips subdirectories", async () => {
  const dir = await source(); await fs.mkdir(path.join(dir,"bundle"));
  await fs.writeFile(path.join(dir,"variant-1-layout-1440-en-original.png"),PNG);
  await fs.writeFile(path.join(dir,"variant-1-layout-1440-en-changed.png"),Buffer.concat([PNG,Buffer.from("changed")]));
  await fs.writeFile(path.join(dir,"bundle","variant-1-390-uk.png"),PNG);
  await publish({ clientRequestId: "directory-pair",taskId: "task-prototype",title: "Pair",dir,variants: [{ number: 1,name: "Compact",description: "A closer layout." }] });
  const variant = (await read()).rounds[0]!.variants[0]!;
  expect(variant.frames).toHaveLength(1); expect(variant.frames[0]!.original?.available).toBe(true);
  expect(variant.frames[0]!.width).toBe(1440); expect(variant.frames[0]!.lang).toBe("en");
});
test("unreadable directories, escaping links, spoofed types and count/size overflow publish nothing", async () => {
  const input = await fullInput("invalid");
  const badDir = await publishPOST(request("/api/prototype-reviews",{ ...input,dir: "/etc/absent-prototype-frames",variants: [{ number: 1,name: "One",description: "One." }] }));
  expect(badDir.status).toBe(403); const refusal = (await badDir.json()).error;
  expect(refusal).toContain("Nothing was published."); expect(refusal).toContain("cp -r");
  const frames = input.variants[0]!.frames!; frames[0]!.path = path.join(await source(),"escape.png"); await fs.symlink("/etc/passwd",frames[0]!.path);
  expect((await publishPOST(request("/api/prototype-reviews",input))).status).toBe(403);
  await fs.unlink(frames[0]!.path); await fs.writeFile(frames[0]!.path,"<html>pretending</html>");
  expect((await publishPOST(request("/api/prototype-reviews",input))).status).toBe(415);
  await fs.writeFile(frames[0]!.path,Buffer.alloc(PROTOTYPE_LIMITS.imageBytes+1));
  expect((await publishPOST(request("/api/prototype-reviews",input))).status).toBe(400);
  input.variants[0]!.frames = Array.from({ length: 121 },() => frames[0]!);
  expect((await publishPOST(request("/api/prototype-reviews",input))).status).toBe(400);
  expect(loadTasks()[0]!.prototypeReviews).toBeUndefined();
});
test("a pipeline caller inherits its task; another project's caller cannot read or publish; workers cannot decide", async () => {
  const world: PrototypeWorld = { ...reviewedWorld, caller: () => ({ conversationId: "conversation_worker",project: "project-a" }),
    stage: () => ({ taskIds: ["task-prototype"],project: "project-a",source: { conversationId: "conversation_worker",pipelineId: "prototype-lane",stageId: "publish",attempt: 2 } }),orchestrator: () => null };
  const input = await fullInput("pipeline"); delete input.taskId;
  const id = await publish(input,world); expect(loadTasks()[0]!.prototypeReviews![0]!.source.stageId).toBe("publish");
  expect((await reviewPOST(request("/review",{ reviewId: id,chosen: [1],comment: "Choose" }),"task-prototype",world)).status).toBe(403);
  const foreign = { ...world,caller: () => ({ conversationId: "conversation_other",project: "project-b" }) };
  expect((await reviewGET(request("/review"),"task-prototype",foreign)).status).toBe(403);
  expect((await publishPOST(request("/publish",{ ...input,clientRequestId: "foreign" }),foreign)).status).toBe(403);
  expect((await publishPOST(request("/publish",{ ...input,taskId: "task-other",clientRequestId: "wrong-task" }),world)).status).toBe(403);
});
test("no orchestrator keeps the decision, combination, exact comment and history; a newer round waits", async () => {
  expect((await read()).rounds).toEqual([]);
  const id = await publish(await fullInput("round-one")); const comment = "  Keep 1 + 2.\nAdd a button.  ";
  expect(prototypeReviewNotices(loadTasks())).toHaveLength(1);
  const save = await reviewPOST(request("/review",{ reviewId: id,chosen: [2,1],comment }),"task-prototype");
  expect(save.status).toBe(200); expect((await read()).rounds[0]!.decision).toMatchObject({ chosen: [1,2],comment,delivery: { state: "no-orchestrator" } });
  expect(prototypeReviewNotices(loadTasks())).toHaveLength(0);
  expect(prototypeReviewSummary(loadTasks()[0]!.prototypeReviews!)?.decision?.chosen).toEqual([{number: 1,name: "Compact"},{number: 2,name: "Roomy"}]);
  const next = await publish(await fullInput("round-two")); expect((await read()).waitingReviewId).toBe(next); expect((await read()).rounds).toHaveLength(2);
  expect(prototypeReviewNotices(loadTasks())).toHaveLength(1);
  // Nothing was ever handed to a seat, so a changed decision replaces the first one.
  const changed = await reviewPOST(request("/review",{ reviewId: id,chosen: [1],comment: "Changed decision" }),"task-prototype"); expect(changed.status).toBe(200);
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toMatchObject({ chosen: [1],comment: "Changed decision",revision: 2,delivery: { state: "no-orchestrator",clientMessageId: `prototype-decision:${id}:2` } });
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision!.delivery.text).not.toContain("amended");
});

test("task Waiting writes follow the stored decision form before and after its answer", async () => {
  const { waitingRoute, waitingRouteIndex } = await import("@/lib/tasks/waitingRoute");
  const reviewId = await publish(await fullInput("stored-form-hold"));
  let stored = loadTasks()[0]!;
  const write = patchTask([stored], stored.id, { status: "blocked", hold: { kind: "operator", note: "" } }, "2026-10-01T01:00:00Z", { actor: "operator" });
  expect(write.ok).toBe(true);
  if (!write.ok) throw new Error(write.error);
  saveTasks(write.tasks);
  stored = loadTasks()[0]!;
  expect(stored.status).toBe("blocked");
  expect(waitingRoute(stored, waitingRouteIndex([stored], []), Date.parse("2026-10-01T01:00:00Z"))).toMatchObject({ owner: "operator", rule: "form" });

  const answer = await reviewPOST(request("/review", { reviewId, chosen: [1], comment: "Approved" }), "task-prototype");
  expect(answer.status).toBe(200);
  stored = loadTasks()[0]!;
  const afterAnswer = patchTask([stored], stored.id, { status: "blocked", hold: { kind: "operator", note: "" } }, "2026-10-01T02:00:00Z", { actor: "operator" });
  expect(afterAnswer).toMatchObject({ ok: true, task: { status: "inbox" } });
  if (!afterAnswer.ok) throw new Error(afterAnswer.error);
  expect(waitingRoute(afterAnswer.task, waitingRouteIndex([afterAnswer.task], []), Date.parse("2026-10-01T02:00:00Z"))).toMatchObject({ owner: "seat", rule: "form-answered" });
});

test("a decision on the newer of two rounds retires the older undecided one: nothing waits, history keeps it as superseded", async () => {
  const older = await publish(await fullInput("design-round")); const newer = await publish(await fullInput("revise-round"));
  expect((await read()).waitingReviewId).toBe(newer);
  const save = await reviewPOST(request("/review",{ reviewId: newer,chosen: [2],comment: "Two." }),"task-prototype"); expect(save.status).toBe(200);
  const body = await read();
  expect(body.waitingReviewId).toBeNull(); expect(body.summary?.waitingReviewId).toBeNull();
  expect(body.rounds.map(round => [round.id, round.supersededBy ?? null])).toEqual([[older, newer], [newer, null]]);
  expect(prototypeReviewNotices(loadTasks())).toEqual([]);
  expect(withPrototypeReviewSummaries(loadTasks())[0]!.prototypeReview?.waitingReviewId).toBeNull();
  const replica = prototypeReviewReplica(loadTasks()[0]!)!;
  expect(isPrototypeReplica(replica, "task-prototype", "project-a")).toBe(true); expect(replica.rounds[0]).not.toHaveProperty("supersededBy");
  /* The superseded round keeps its own history and can still be decided by hand. */
  expect((await reviewPOST(request("/review",{ reviewId: older,chosen: [1],comment: "" }),"task-prototype")).status).toBe(200);
});

test("publication replay survives source removal; changed payload refuses reuse", async () => {
  const input = await fullInput("replay"); const id = await publish(input);
  await fs.rm(path.dirname(input.variants[0]!.frames![0]!.path), { recursive: true });
  expect(await publish(input)).toBe(id);
  expect(loadTasks()[0]!.prototypeReviews).toHaveLength(1);
  expect((await publishPOST(request("/publish", { ...input, title: "Different" }))).status).toBe(409);
});

test("failed task commits leave no publication or decision and no dispatch", async () => {
  const input = await fullInput("commit-fault");
  injectStateWriteFaultForTests({ site: "commit", collection: "tasks", times: 1, error: new Error("write refused") });
  expect((await publishPOST(request("/publish", input))).status).toBe(503);
  expect(loadTasks()[0]!.prototypeReviews).toBeUndefined();
  injectStateWriteFaultForTests(null);
  const id = await publish(input);
  let sends = 0;
  const delivery = { recover: async () => null, send: async () => { sends++; return { state: "sent" as const }; }, retry: async () => ({ state: "sent" as const }) };
  injectStateWriteFaultForTests({ site: "commit", collection: "tasks", times: 1, error: new Error("write refused") });
  expect((await reviewPOST(request("/review", { reviewId: id, chosen: [1], comment: "Keep it" }), "task-prototype", undefined, delivery)).status).toBe(503);
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined(); expect(sends).toBe(0);
});

test("retention removes old copies while decisions and round history remain", async () => {
  const id = await publish(await fullInput("retention-old"));
  await reviewPOST(request("/review", { reviewId: id, chosen: [1], comment: "Keep the compact layout" }), "task-prototype",
    { ...prototypeWorld, orchestrator: () => "conversation_seat" },
    { recover: async () => null, send: async () => ({ state: "sent" }), retry: async () => ({ state: "sent" }) });
  await settlePrototypeDeliveriesForTests();
  const stored = loadTasks()[0]!;
  expect(stored.prototypeReviews![0]!.decision!.delivery.state).toBe("sent");
  stored.status = "done"; stored.doneAt = "2020-01-01T00:00:00Z"; stored.updatedAt = stored.doneAt;
  saveTasks([stored]);
  await publish(await fullInput("retention-new"));
  expect(await fs.stat(roundDirectory(id)).then(() => true, () => false)).toBe(false);
  const review = await read(); expect(review.rounds).toHaveLength(2);
  expect(review.rounds[0]!.mediaRemovedAt).toBeDefined(); expect(review.rounds[0]!.variants[0]!.frames[0]!.image).toMatchObject({ available: false, url: null });
  expect(review.rounds[0]!.decision?.comment).toBe("Keep the compact layout");
});

test("linked metadata exposes variants and history without local bytes, URLs or delivery secrets", async () => {
  await publish(await fullInput("linked"));
  const stored = loadTasks()[0]!;
  const replica = prototypeReviewReplica(stored)!;
  expect(isPrototypeReplica(replica, stored.id, stored.project)).toBe(true);
  const remote = { ...task(), prototypeReviewReplica: replica };
  expect(readPrototypeReviews(remote)).toMatchObject({ unavailable: "another-installation", waitingReviewId: replica.summary.waitingReviewId });
  expect(readPrototypeReviews(remote).rounds[0]!.variants[0]!.frames[0]!.image).toMatchObject({ available: false, url: null });
  expect(withPrototypeReviewSummaries([remote])[0]!.prototypeReview?.waitingReviewId).toBe(replica.summary.waitingReviewId);
  const publicTask = withPrototypeReviewSummaries([{ ...stored, prototypeReviewEvictions: [{ id: `pr_${"a".repeat(32)}`, project: stored.project, createdAt: stored.createdAt }], prototypeReviewHistoryTruncated: true }])[0]!;
  for (const field of ["prototypeReviews", "prototypeReviewEvictions", "prototypeReviewHistoryTruncated"]) expect(publicTask).not.toHaveProperty(field);
  expect(prototypeReviewNotices([remote])).toHaveLength(1);
  expect(JSON.stringify(replica)).not.toContain("publicationKey"); expect(JSON.stringify(replica)).not.toContain("clientMessageId");
  const wireTask = { ...stored, id: randomUUID(), project: `repo-${"a".repeat(32)}` };
  wireTask.prototypeReviews = wireTask.prototypeReviews!.map(r => ({ ...r, taskId: wireTask.id, project: wireTask.project }));
  const self = { id: randomUUID(), prefix: "aaaaaaaa" };
  const row = encodeTask(wireTask, self).row;
  expect(isWireTask(row)).toBe(true); expect(decodeWireRow(row)).toEqual(row);
  expect(encodeTask(wireTask, self, { includePrototypeReview: false }).row).not.toHaveProperty("prototypeReviewReplica");
  if (isWireTask(row)) {
    row.prototypeReviewReplica!.rounds[0]!.variants[0]!.frames[0]!.image.url = "/private";
    expect(() => decodeWireRow(row)).toThrow("prototypeReviewReplica");
  }
  const large = wireTask.prototypeReviews![0]!;
  large.variants[0]!.frames = Array.from({ length: 200 }, () => ({ caption: "View ".repeat(40), image: large.variants[0]!.frames[0]!.image }));
  large.variants[1]!.frames = [];
  wireTask.prototypeReviews = Array.from({ length: 3 }, (_, n) => ({ ...large, id: `pr_${String(n).repeat(32)}` }));
  const bounded = encodeTask(wireTask, self);
  expect(bounded.bytes).toBeLessThanOrEqual(170000); expect(isWireTask(bounded.row)).toBe(true);
  if (isWireTask(bounded.row)) {
    expect(bounded.row.prototypeReviewReplica?.historyTruncated).toBe(true);
    expect(bounded.row.prototypeReviewReplica?.summary.rounds).toBe(3);
    expect(decodeWireRow(bounded.row)).toEqual(bounded.row);
  }
});

test("cross-origin reads and writes and spoofed worker decisions are refused", async () => {
  const id = await publish(await fullInput("origin"));
  const req = request("/review", { reviewId: id, chosen: [1], comment: "Keep" }); req.headers.set("origin", "https://elsewhere.example.test");
  expect((await reviewPOST(req, "task-prototype")).status).toBe(403);
  expect((await reviewGET(req, "task-prototype")).status).toBe(403);
  const worker = request("/review", { reviewId: id, chosen: [1], comment: "Keep" }); worker.headers.set("x-llv-spawn-capability", "untrusted");
  expect((await reviewPOST(worker, "task-prototype")).status).toBe(403);
});

test("MCP publication and decision reads forward caller identity through the Viewer routes", async () => {
  const input = await fullInput("mcp-production"); delete input.taskId;
  const world: PrototypeWorld = { ...reviewedWorld, caller: req => {
    expect(req.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)).toBe("a".repeat(43));
    return { conversationId: "conversation_worker", project: "project-a" };
  }, stage: () => ({ taskIds: ["task-prototype"], project: "project-a", source: { conversationId: "conversation_worker", pipelineId: "prototype-lane", stageId: "publish" } }), orchestrator: () => null };
  const prior = process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  process.env[VIEWER_SPAWN_CAPABILITY_ENV] = "a".repeat(43);
  try {
    const control = { post: async (url: string, body: Record<string, unknown>, headers?: Record<string, string>) => {
      const req = request(url, body); for (const [key, value] of Object.entries(headers ?? {})) req.headers.set(key, value);
      const response = url.endsWith("/read") ? await reviewReadPOST(req, world) : await publishPOST(req, world);
      expect(response.status).toBe(200); return response.json();
    } };
    const bindings = viewerMcpBindings(undefined, control);
    const published = await bindings.publish_prototype_review(input as unknown as Record<string, unknown>);
    expect(published.taskId).toBe("task-prototype");
    const result = await bindings.read_prototype_review({});
    expect((result.rounds as unknown[])).toHaveLength(1);
  } finally {
    if (prior === undefined) delete process.env[VIEWER_SPAWN_CAPABILITY_ENV]; else process.env[VIEWER_SPAWN_CAPABILITY_ENV] = prior;
  }
});

test("publication resolves the caller's task from the production pipeline store", async () => {
  const role = { roleId: "builder" as const, engine: "codex" as const, model: null, effort: null, access: "read-write" as const, promptScaffold: "Build" };
  const pipeline = buildPipeline({ id: "prototype-binding", task: "Layout", taskIds: ["task-prototype"], project: "project-a", repoDir: "/repo",
    stages: [{ id: "critic", kind: "run", role: { roleId: "visual-critic" }, prompt: "Judge", next: "design", effectiveRole: { ...role, roleId: "visual-critic" } }, { id: "design", kind: "run", role: { roleId: "builder" }, prompt: "Design", next: null, effectiveRole: role }], srcPath: null, srcConversationId: null, now: new Date().toISOString() });
  pipeline.runs.find(r => r.stageId === "design")!.attempts.push({ n: 1, state: "running", conversationId: "conversation_bound", launchId: "launch_bound", effectiveRole: role,
    sessionId: null, agentPath: null, paneId: null, flowId: null, expectedReviewHeadSha: null, reviewHeadSha: null,
    startedAt: new Date().toISOString(), completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null });
  const criticRole = pipeline.stages.find(s => s.id === "critic")!.effectiveRole;
  pipeline.runs.find(r => r.stageId === "critic")!.attempts = [{ ...pipeline.runs.find(r => r.stageId === "design")!.attempts[0]!, n: 1, state: "passed", effectiveRole: criticRole, conversationId: "conversation_critic", completedAt: new Date().toISOString(), output: "All frames inspected", verdict: { status: "pass", findings: [] } }];
  savePipelines([pipeline]);
  try {
    const input = await fullInput("production-binding"); delete input.taskId;
    const world = { ...prototypeWorld, caller: () => ({ conversationId: "conversation_bound", project: "project-a" }) };
    const id = await publish(input, world);
    expect(loadTasks()[0]!.prototypeReviews![0]!.source).toMatchObject({ pipelineId: pipeline.id, stageId: "design", attempt: 1 });
    expect((await (await reviewReadPOST(request("/read", {}), world)).json()).waitingReviewId).toBe(id);
  } finally { savePipelines([]); }
});

test("forty pictures retain captions; video and aggregate image byte bounds refuse publication", async () => {
  const input = await fullInput("forty");
  const frame = input.variants[0]!.frames![0]!;
  input.variants = [{ number: 1, name: "Compact", description: "Compact layout", frames: Array.from({ length: 40 }, (_, n) => ({ path: frame.path, caption: `Picture ${n + 1}` })) }];
  await publish(input);
  expect((await read()).rounds[0]!.variants[0]!.frames).toHaveLength(40);
  expect((await read()).rounds[0]!.variants[0]!.frames[39]!.caption).toBe("Picture 40");
  const oversized = path.join(await source(), "oversized.mp4");
  const video = await fs.open(oversized, "w"); await video.write(MP4); await video.truncate(PROTOTYPE_LIMITS.videoBytes + 1); await video.close();
  const badVideo = { ...input, clientRequestId: "oversized-video", variants: [{ number: 1, name: "One", description: "Video", videos: [{ path: oversized, caption: "Video" }] }] };
  expect((await publishPOST(request("/publish", badVideo))).status).toBe(400);
  const image = await fs.open(frame.path, "w"); await image.write(PNG); await image.truncate(PROTOTYPE_LIMITS.imageBytes); await image.close();
  const bigImages = { ...input, clientRequestId: "aggregate-images", variants: [{ number: 1, name: "One", description: "Images", frames: Array.from({ length: 13 }, () => ({ path: frame.path, caption: "Image" })) }] };
  expect((await publishPOST(request("/publish", bigImages))).status).toBe(400);
  expect(loadTasks()[0]!.prototypeReviews).toHaveLength(1);
});

test("the next publication removes owned copies whose task was deleted", async () => {
  const old = await publish(await fullInput("deleted-task"));
  saveTasks([]); saveTasks([task()]);
  await publish(await fullInput("after-task-deletion"));
  expect(await fs.stat(roundDirectory(old)).then(() => true, () => false)).toBe(false);
});

test("the byte and round ceilings evict oldest owned copies and preserve history", async () => {
  const input = await fullInput("quota-first");
  const originalBytes = PROTOTYPE_LIMITS.storeBytes, originalRounds = PROTOTYPE_LIMITS.storedRounds;
  try {
    const first = await publish(input);
    const bytes = roundMedia(loadTasks()[0]!.prototypeReviews![0]!).reduce((n, m) => n + m.bytes, 0);
    // Exercise the production eviction path with small private fixture quotas.
    Reflect.set(PROTOTYPE_LIMITS, "storeBytes", bytes * 2);
    const second = await publish({ ...input, clientRequestId: "quota-second" });
    await publish({ ...input, clientRequestId: "quota-third" });
    expect(await fs.stat(roundDirectory(first)).then(() => true, () => false)).toBe(false);
    expect(await fs.stat(roundDirectory(second)).then(() => true, () => false)).toBe(true);
    Reflect.set(PROTOTYPE_LIMITS, "storeBytes", originalBytes);
    Reflect.set(PROTOTYPE_LIMITS, "storedRounds", 1);
    await publish({ ...input, clientRequestId: "quota-fourth" });
    expect(await fs.stat(roundDirectory(second)).then(() => true, () => false)).toBe(false);
    const rounds = loadTasks()[0]!.prototypeReviews!;
    expect(rounds).toHaveLength(4); expect(rounds.filter(r => !r.mediaRemovedAt)).toHaveLength(1);
  } finally {
    Reflect.set(PROTOTYPE_LIMITS, "storeBytes", originalBytes); Reflect.set(PROTOTYPE_LIMITS, "storedRounds", originalRounds);
  }
});

test("task round retention preserves identity evidence before dropping old form metadata", async () => {
  const originalLimit = PROTOTYPE_LIMITS.taskRounds;
  try {
    const firstId = await publish(await fullInput("task-history-first"));
    Reflect.set(PROTOTYPE_LIMITS, "taskRounds", 1);
    const secondId = await publish(await fullInput("task-history-second"));
    const task = loadTasks()[0]!;
    expect(task.prototypeReviews?.map(round => round.id)).toEqual([secondId]);
    expect(task.prototypeReviewEvictions).toContainEqual(expect.objectContaining({ id: firstId, project: "project-a" }));
    const laterCarrier = { ...task.prototypeReviews![0]!, id: `${firstId.slice(0, 11)}${"b".repeat(24)}` };
    const holdSince = new Date(Date.parse(laterCarrier.createdAt) + 60_000).toISOString();
    saveTasks([{ ...task, prototypeReviews: [laterCarrier], hold: { kind: "operator", note: "Choose a follow-up", by: "agent", since: holdSince, ref: firstId.slice(0, 11) } }]);
    const warn = spyOn(console, "warn");
    try {
      expect(await migrateWaitingFormRefsAtStartup(holdSince)).toBe(0);
      expect(loadTasks()[0]!.hold?.ref).toBe(firstId.slice(0, 11));
      expect(warn.mock.calls.map(([, detail]) => detail)).toContainEqual({ taskId: "task-prototype", reason: "evicted-form-history" });
    } finally { warn.mockRestore(); }
  } finally { Reflect.set(PROTOTYPE_LIMITS, "taskRounds", originalLimit); }
});

test("generic task reads and write acknowledgements do not bypass prototype access", async () => {
  const id = await publish(await fullInput("private-decision"));
  await reviewPOST(request("/review", { reviewId: id, chosen: [1], comment: "Private review comment" }), "task-prototype");
  const req = request("/api/tasks"); req.headers.set(VIEWER_SPAWN_CAPABILITY_HEADER, "a".repeat(43));
  const list = await (await tasksGET(req)).json(); expect(list.tasks[0]).not.toHaveProperty("prototypeReview");
  const patch = request("/api/tasks/task-prototype", { color: "teal" }); patch.headers.set(VIEWER_SPAWN_CAPABILITY_HEADER, "a".repeat(43));
  const result = await (await taskPATCH(patch, { params: Promise.resolve({ id: "task-prototype" }) })).json();
  expect(result).toMatchObject({ ok: true }); expect(result.task).not.toHaveProperty("prototypeReviews"); expect(result.task).not.toHaveProperty("prototypeReview");
  const acknowledgement = taskAcknowledgement(loadTasks()[0]!, { full: true }, ["color"]);
  expect(acknowledgement.task).not.toHaveProperty("prototypeReviews");
  expect(JSON.stringify(acknowledgement)).not.toContain("Private review comment");
  const service = createMcpToolService({ ...viewerMcpBindings(), board_snapshot: async () => ({ tasks: loadTasks() }) }, new MemoryMcpReceiptStore());
  const snapshot = await service.callTool("board_snapshot", { clientRequestId: "prototype-board-read" });
  expect(snapshot.ok).toBe(true); expect(JSON.stringify(snapshot)).not.toContain("Private review comment");
});

test("no task answer hands a review to a capability caller: an assignment that changes nothing and a dismissal", async () => {
  saveTasks([{ ...task(), assignments: [{ launchId: "launch-ghost", conversationId: "conversation_ghost", path: null, panePid: null, state: "linked" as const, error: null, at: "2026-10-01T00:00:00Z", engine: "codex" as const }] }]);
  const id = await publish(await fullInput("private-assignment"));
  await reviewPOST(request("/review", { reviewId: id, chosen: [1], comment: "Private review comment" }), "task-prototype");
  expect(JSON.stringify(loadTasks()[0])).toContain("Private review comment");
  const context = { params: Promise.resolve({ id: "task-prototype" }) };
  const call = (method: string, body: unknown, agent: boolean) => new NextRequest("http://localhost/api/tasks/task-prototype/assignment", { method, body: JSON.stringify(body),
    headers: { host: "localhost", "sec-fetch-site": "same-origin", ...(agent ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) } : {}) } });
  const answers = [
    await assignmentDELETE(call("DELETE", { launchId: "nothing-to-remove" }, true), context),
    await assignmentPATCH(call("PATCH", { launchId: "launch-ghost", conversationId: "conversation_ghost", dismiss: "launch-did-not-start" }, true), context),
  ];
  for (const answer of answers) {
    expect(answer.status).toBe(200);
    const body = await answer.json();
    for (const field of ["prototypeReviews", "prototypeReviewReplica", "prototypeReview", "prototypeReviewEvictions", "prototypeReviewHistoryTruncated"]) expect(body.task).not.toHaveProperty(field);
    expect(JSON.stringify(body)).not.toContain("Private review comment");
    expect(JSON.stringify(body)).not.toContain("prototype-decision:");
  }
  // The operator's interface redraws the card from the same answer: the summary, and no round.
  const operator = await (await assignmentDELETE(call("DELETE", { launchId: "nothing-to-remove" }, false), context)).json();
  expect(operator.task.prototypeReview).toMatchObject({ rounds: 1 });
  expect(operator.task).not.toHaveProperty("prototypeReviews");
  expect(JSON.stringify(operator)).not.toContain("prototype-decision:");
  // The review's own read is untouched.
  expect((await read()).rounds[0]!.decision!.comment).toBe("Private review comment");
});


test("questions-only publication and answers round trip through operator and agent reads", async () => {
  const input = { clientRequestId: "questions-roundtrip", taskId: "task-prototype", title: "Before work", questions };
  expect(TOOL_INPUT_SCHEMAS.publish_prototype_review.safeParse(input).success).toBe(true);
  const published = await publishPOST(request("/publish", input));
  expect(published.status).toBe(200);
  const body = await published.json();
  expect(body).toMatchObject({ questions: 3, variants: 0, frames: 0, videos: 0 });
  expect((await read()).rounds[0]!.questions).toEqual(questions);
  const agentRead = async () => (await (await reviewReadPOST(request("/read", { taskId: "task-prototype" }))).json()) as PrototypeReviewRead;
  expect((await agentRead()).rounds[0]!.questions).toEqual(questions);
  const answers = [{ questionId: "place", options: [1] }, { questionId: "scope", options: [1,0] }, { questionId: "timing", options: [], other: true }];
  const comment = "  Use the existing path.\nStart immediately.  ";
  const answer = { reviewId: body.reviewId, chosen: [], answers, comment };
  expect((await reviewPOST(request("/review", answer), "task-prototype")).status).toBe(200);
  const expected = [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0,1] }, { questionId: "timing", options: [], other: true }];
  for (const result of [await read(), await agentRead()]) {
    expect(result.rounds[0]!.decision).toMatchObject({ answers: expected, chosen: [], comment });
    expect(result.rounds[0]!.decision).not.toHaveProperty("skipped");
    expect(result.waitingReviewId).toBeNull();
  }
  expect(prototypeReviewNotices(loadTasks())).toEqual([]);
  expect((await reviewPOST(request("/review", answer), "task-prototype")).status).toBe(200);
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision!.revision).toBe(1);
  const changed = expected.map(a => a.questionId === "place" ? { ...a, options: [0] } : a);
  expect((await reviewPOST(request("/review", { ...answer, answers: changed }), "task-prototype")).status).toBe(200);
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toMatchObject({ answers: changed, revision: 2 });
});


test("question answer validation refuses incomplete and forged payloads without a save or send", async () => {
  const id = await publish({ clientRequestId: "validation", taskId: "task-prototype", title: "Before work", questions });
  let sends = 0;
  const delivery = { recover: async () => null, send: async () => { sends++; return { state: "sent" as const }; }, retry: async () => ({ state: "sent" as const }) };
  const answers = questions.map(q => ({ questionId: q.id, options: [0] }));
  const invalid = [
    { answers: answers.slice(0,2) },
    { answers: answers.map(a => a.questionId === "place" ? { ...a, options: [0,1] } : a) },
    { answers: answers.map(a => ({ ...a, options: [9] })) },
    { answers: [answers[0],answers[0],answers[2]] },
    { answers: answers.map(a => a.questionId === "place" ? { ...a, options: [], other: true } : a), comment: "Other" },
    { answers: answers.map(a => a.questionId === "timing" ? { ...a, options: [], other: true } : a) },
    { answers, skip: true }, { skip: false },
  ];
  for (const patch of invalid) {
    expect((await reviewPOST(request("/review", { reviewId: id, chosen: [], comment: "", ...patch }), "task-prototype", undefined, delivery)).status).toBe(400);
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
  }
  const variantId = await publish(await fullInput("no-questions"));
  expect((await reviewPOST(request("/review", { reviewId: variantId, chosen: [1], comment: "", answers }), "task-prototype", undefined, delivery)).status).toBe(400);
  expect(sends).toBe(0);
});

test("skip takes server recommendations and delivers one durable answer message", async () => {
  const world = { ...prototypeWorld, orchestrator: () => "conversation_seat" };
  const id = await publish({ clientRequestId: "skip", taskId: "task-prototype", title: "Before work", questions }, world);
  const sent: string[] = [];
  const delivery = { recover: async () => null, send: async (decision: import("./types").PrototypeDecision) => { sent.push(decision.delivery.text); return { state: "sent" as const }; }, retry: async () => ({ state: "sent" as const }) };
  const payload = { reviewId: id, chosen: [], comment: "", skip: true };
  expect((await reviewPOST(request("/review", payload), "task-prototype", world, delivery)).status).toBe(200);
  await settlePrototypeDeliveriesForTests();
  expect((await read()).rounds[0]!.decision).toMatchObject({ skipped: true, answers: questions.map(q => ({ questionId: q.id, options: [0] })), delivery: { state: "sent" } });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Answers: skipped, use your recommendations.");
  for (const q of questions) expect(sent[0]).toContain(q.options[0]!.label + " (recommended)");
  expect((await reviewPOST(request("/review", payload), "task-prototype", world, delivery)).status).toBe(200);
  await settlePrototypeDeliveriesForTests();
  expect(sent).toHaveLength(1);
});

test("oversized questionnaire answers are refused before saving or dispatching", async () => {
  const longQuestions = Array.from({ length: 7 }, (_, i) => ({ id: `q${i}`, text: "П".repeat(300), options: [{ label: "А".repeat(120), recommended: true }, { label: "Б".repeat(120) }] }));
  const id = await publish({ clientRequestId: "oversized", taskId: "task-prototype", title: "Before work", questions: longQuestions });
  const result = await reviewPOST(request("/review", { reviewId: id, chosen: [], answers: longQuestions.map(q => ({ questionId: q.id, options: [0] })), comment: "Я".repeat(16000) }), "task-prototype");
  expect(result.status).toBe(400);
  expect((await result.json()).error).toContain("shorten the comment");
  expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
});


test("publication gate refuses unreviewed variants without storing a round and names a fresh request id", async () => {
  const lane = criticLane(); criticAttempt(lane).state = "running";
  const response = await gatedPublishPOST(request("/api/prototype-reviews", await fullInput("unreviewed")), { ...reviewedWorld, pipeline: () => lane });
  expect(response.status).toBe(409);
  const body = await response.json();
  expect(body.error).toContain("critic"); expect(body.error).toContain("running"); expect(body.error).toContain("new clientRequestId");
  expect(loadTasks()[0]!.prototypeReviews).toBeUndefined();
  const outside = await gatedPublishPOST(request("/api/prototype-reviews", await fullInput("outside")), prototypeWorld);
  expect(outside.status).toBe(409);
  expect((await outside.json()).error).toContain("not a stage");
});
test("publication refuses a builder pass after the critic stage is changed, until a visual-critic attempt passes", async () => {
  const lane = criticLane();
  criticAttempt(lane).effectiveRole = { ...lane.stages[1]!.effectiveRole, roleId: "builder" };
  const refused = await gatedPublishPOST(request("/api/prototype-reviews", await fullInput("builder-pass")), { ...reviewedWorld, pipeline: () => lane });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toContain("builder");
  expect(loadTasks()[0]!.prototypeReviews).toBeUndefined();

  lane.runs[0]!.attempts.push({ ...criticAttempt(lane), n: 2, state: "passed", effectiveRole: { ...lane.stages[1]!.effectiveRole }, verdict: { status: "pass" } });
  const published = await gatedPublishPOST(request("/api/prototype-reviews", await fullInput("critic-pass")), { ...reviewedWorld, pipeline: () => lane });
  expect(published.status).toBe(200);
  expect((await published.json()).critic).toEqual({ stageId: "critic", attempt: 2, outcome: "passed" });
});
test.each(["Layout ".repeat(17), "🌍".repeat(60)])("an operator-skipped critic publishes a review with a durable visible disclosure (%s)", async titleInput => {
  const lane = criticLane();
  Object.assign(criticAttempt(lane), { n: 3, state: "skipped", operatorCriticSkip: true });
  lane.runs[1]!.attempts[0]!.startedAt = "2026-10-12T09:00:00Z";
  const input = { ...await fullInput("operator-skipped-critic"), title: titleInput };
  const response = await gatedPublishPOST(request("/api/prototype-reviews", input), { ...reviewedWorld, pipeline: () => lane });
  expect(response.status).toBe(200);
  expect((await response.json()).critic).toEqual({ stageId: "critic", attempt: 3, outcome: "skipped-by-operator" });
  const title = (await read()).rounds[0]!.title;
  expect(title).toContain("Visual critic skipped by operator");
  expect(title.length).toBeLessThanOrEqual(120);
  expect(prototypeReviewReplica(loadTasks()[0]!)!.rounds[0]!.title).toBe(title);
  expect(isPrototypeReplica(prototypeReviewReplica(loadTasks()[0]!), "task-prototype", "project-a")).toBe(true);
});

test("question-only forms bypass the gate and a reviewed publication stores local provenance", async () => {
  const questionnaire = await gatedPublishPOST(request("/api/prototype-reviews", { clientRequestId: "only-questions", taskId: "task-prototype", title: "Questions", questions }), prototypeWorld);
  expect(questionnaire.status).toBe(200);
  const published = await publishPOST(request("/api/prototype-reviews", await fullInput("reviewed")));
  expect(published.status).toBe(200);
  expect((await published.json()).critic).toEqual({ stageId: "critic", attempt: 1, outcome: "passed" });
  expect(loadTasks()[0]!.prototypeReviews!.at(-1)!.critic?.pipelineId).toBe("prototype-lane");
  expect(prototypeReviewReplica(loadTasks()[0]!)!.rounds.at(-1)).not.toHaveProperty("critic");
});
test("rejection is durable, explicitly shaped, amendable and requires corrections", async () => {
  const id = await publish(await fullInput("reject"));
  for (const [body, error] of [
    [{ reject: false, chosen: [], comment: "Redo" }, "invalid reject"],
    [{ reject: true, chosen: [1], comment: "Redo" }, "a rejection chooses no variant"],
    [{ reject: true, chosen: [], comment: "  " }, "write or dictate what to redo"],
  ] as const) {
    const response = await reviewPOST(request("/review", { reviewId: id, ...body }), "task-prototype", { ...prototypeWorld, orchestrator: () => null });
    expect(response.status).toBe(400); expect((await response.json()).error).toContain(error);
    expect(loadTasks()[0]!.prototypeReviews![0]!.decision).toBeUndefined();
  }
  const response = await reviewPOST(request("/review", { reviewId: id, reject: true, chosen: [], comment: "  Simplify every frame.  " }), "task-prototype", { ...prototypeWorld, orchestrator: () => null });
  expect(response.status).toBe(200);
  const decision = loadTasks()[0]!.prototypeReviews![0]!.decision!;
  expect({ chosen: decision.chosen, rejected: decision.rejected, comment: decision.comment }).toEqual({ chosen: [], rejected: true, comment: "  Simplify every frame.  " });
  expect(decision.delivery.text).toContain("Corrections:"); expect(decision.delivery.text).not.toContain("Chosen:");
  const taskRead = await read(); expect(taskRead.rounds[0]!.decision?.rejected).toBe(true); expect(taskRead.summary?.decision?.rejected).toBe(true);
  expect(isPrototypeReplica(prototypeReviewReplica(loadTasks()[0]!), "task-prototype", "project-a")).toBe(true);
});
test("a question-only round has no variants to reject", async () => {
  const id = await publish({ clientRequestId: "question-rejection", taskId: "task-prototype", title: "Questions", questions });
  const response = await reviewPOST(request("/review", { reviewId: id, reject: true, chosen: [], comment: "Redo", skip: true }), "task-prototype");
  expect(response.status).toBe(400); expect((await response.json()).error).toContain("no variants to reject");
});


test("a dispatched choice amended to rejection gets a new message identity and explicit rejection text", async () => {
  const id = await publish(await fullInput("choice-to-rejection"));
  await reviewPOST(request("/review", { reviewId: id, chosen: [1], comment: "Use compact." }), "task-prototype");
  mutatePrototypeRound("task-prototype", id, round => { round.decision!.delivery.dispatchedAt = "2026-10-12T10:00:00Z"; });
  const key = loadTasks()[0]!.prototypeReviews![0]!.decision!.delivery.clientMessageId;
  const rejected = await reviewPOST(request("/review", { reviewId: id, reject: true, chosen: [], comment: "Redo everything." }), "task-prototype");
  expect(rejected.status).toBe(200);
  const decision = loadTasks()[0]!.prototypeReviews![0]!.decision!;
  expect(decision.rejected).toBe(true); expect(decision.revision).toBe(2);
  expect(decision.delivery.clientMessageId).not.toBe(key); expect(decision.delivery.text).toContain("(amended)");
  expect(decision.delivery.text).not.toContain("Chosen:");
  const repeated = await reviewPOST(request("/review", { reviewId: id, reject: true, chosen: [], comment: "Redo everything." }), "task-prototype");
  expect(repeated.status).toBe(200); expect(loadTasks()[0]!.prototypeReviews![0]!.decision!.revision).toBe(2);
});

test("unexpected prototype failures log the cause and keep internal details out of the response", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const error of [null, undefined, "failure", "internal failure", new Error("internal detail"), new Error("no such index: state_rows_task_stamp_text")]) {
      const response = prototypeHttp.prototypeFailure(error, "POST /api/prototype-reviews");
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "prototype review is unavailable" });
      expect(log).toHaveBeenLastCalledWith("[prototype review] POST /api/prototype-reviews", error);
    }
    log.mockClear();
    const refused = prototypeHttp.prototypeFailure(new PrototypeError("review not found", 404), "GET /api/tasks/[id]/prototypes");
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: "review not found" });
    expect(log).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});

test("ambiguous short review IDs return retryable guidance and bounded candidates", async () => {
  const ambiguous = Object.assign(new PrototypeError("reviewId is ambiguous; pass more characters", 409), {
    code: "short_id_ambiguous",
    candidates: ["pr_00000001", "pr_00000002"],
  });
  const response = prototypeHttp.prototypeFailure(ambiguous, "POST /api/prototype-reviews/telegram");
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "reviewId is ambiguous; pass more characters",
    code: "short_id_ambiguous",
    field: "reviewId",
    retryable: false,
    candidates: ["pr_00000001", "pr_00000002"],
  });
});

test("the resend endpoint returns full IDs for colliding stored review rounds", async () => {
  const prefix = "pr_12345678";
  for (const suffix of ["a", "b"]) insertSeatRound({ id: `${prefix}${suffix}${"0".repeat(23)}`, taskId: null, project: "project-a", title: "Collision",
    createdAt: "2026-10-01T00:00:00.000Z", source: { conversationId: null }, publicationKey: `collision-${suffix}`, inputDigest: "fixture", variants: [] });
  try {
    const response = await resendTelegramPOST(request("/telegram", { reviewId: prefix, clientRequestId: "collision-endpoint" }), reviewedWorld);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "short_id_ambiguous", candidates: [`${prefix}a${"0".repeat(23)}`, `${prefix}b${"0".repeat(23)}`] });
  } finally { clearSeatRoundsForTests(); }
});

test("every prototype HTTP fallback identifies its route in the journal", async () => {
  const error = new Error("no such index: state_rows_task_stamp_text");
  const world: PrototypeWorld = { ...reviewedWorld, caller: () => { throw error; } };
  const log = spyOn(console, "error").mockImplementation(() => {});
  const cases: [string, () => Promise<Response>][] = [
    ["POST /api/prototype-reviews", () => publishPOST(request("/api/prototype-reviews", {
      clientRequestId: "failure-route", taskId: "task-prototype", title: "Choose", questions,
    }), world)],
    ["POST /api/prototype-reviews/scope", () => prototypeHttp.reviewScopePOST(request("/scope", { mode: "read", taskId: "task-prototype" }), world)],
    ["POST /api/prototype-reviews/telegram", () => prototypeHttp.resendTelegramPOST(request("/telegram", { reviewId: "pr_00000000000000000000000000000001" }), world)],
    ["POST /api/prototype-reviews/read", () => reviewReadPOST(request("/read", { taskId: "task-prototype" }), world)],
    ["GET /api/tasks/[id]/prototypes", () => reviewGET(request("/review"), "task-prototype", world)],
    ["POST /api/tasks/[id]/prototypes", () => reviewPOST(request("/review", {}), "task-prototype", world)],
    ["GET /api/projects/decisions", () => prototypeHttp.decisionsGET(request("/decisions"), "project-a", world)],
    ["POST /api/projects/decisions", () => prototypeHttp.decisionsPOST(request("/decisions", {}), world)],
  ];
  try {
    for (const [route, call] of cases) {
      log.mockClear();
      const response = await call();
      expect(response.status, route).toBe(503);
      expect(await response.json()).toEqual({ error: "prototype review is unavailable" });
      expect(log).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(`[prototype review] ${route}`, error);
    }
  } finally { log.mockRestore(); }
});

test("publication ignores caller labels on every item, replays saved observations and scopes ancestry reads", async () => {
  const input = await fullInput("material-source");
  const variant = input.variants[0]!;
  const label = { source: { kind: "checkout", lane: "ab12cd34", branch: "pipeline/layout-ab12cd34", revision: "b".repeat(40), tree: "clean" } };
  Object.assign(variant.frames![0]!, label);
  Object.assign(variant.videos![0]!, label);
  const review = await publish(input);
  const current = loadTasks()[0]!.prototypeReviews![0]!;
  expect(roundMedia(current).map(item => item.source)).toEqual(Array(5).fill({ kind: "unknown" }));
  await fs.rm(path.dirname(variant.frames![0]!.path), { recursive: true, force: true });
  expect(await publish(input)).toBe(review);
  const projected = (await read()).rounds[0]!.variants[0]!;
  expect([projected.frames[0]!.image, projected.frames[0]!.original!, ...projected.videos.map(item => item.media)]
    .map(item => item.source)).toEqual(Array(4).fill({ kind: "unknown" }));
  const url = "/api/tasks/task-prototype/prototypes?materialReach=";
  const response = await reviewGET(request(url + review + "&revision=" + label.source.revision), "task-prototype");
  expect(await response.json()).toEqual({ reach: {} });
  expect((await reviewGET(request(url + "missing"), "task-prototype")).status).toBe(404);
  const foreign = { ...reviewedWorld, caller: () => ({ conversationId: "conversation_other", project: "project-b" }) };
  expect((await reviewGET(request(url + review), "task-prototype", foreign)).status).toBe(403);
  expect((await reviewGET(request(url + review), "task-prototype", reviewedWorld)).status).toBe(200);
});

test("HTTP publication through the stage and critic retains captured image and video across a later commit", () =>
  withMaterialFixture(async ({ lane, revision, git, evidence, render, passReview }) => {
    saveTasks([{ ...task(), project: lane.project }]);
    const image = path.join(evidence, "image.png");
    const clip = path.join(evidence, "clip.mp4");
    const duplicate = path.join(evidence, "old.png");
    await render(image, PNG);
    await render(clip, MP4);
    passReview();
    git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "publication");
    await fs.copyFile(image, duplicate);
    const input = { clientRequestId: "observed", title: "Evidence", variants: [
      { number: 1, name: "One", description: "Preview", frames: [{ path: image, originalPath: duplicate, caption: "Pair" }],
        videos: [{ path: clip, caption: "Transition" }] },
    ] };
    const world = { ...prototypeWorld, caller: () => ({ conversationId: "conversation_publication", project: lane.project }) };
    const review = await publish(input, world);
    const current = (await read()).rounds[0]!;
    expect(current.id).toBe(review);
    const variant = current.variants[0]!;
    const pair = variant.frames[0]!;
    const video = variant.videos[0]!.media;
    for (const media of [pair.image, video]) {
      expect(media.source).toEqual({ kind: "checkout", revision, branch: lane.branch, lane: lane.id, tree: "clean", digest: media.id });
    }
    expect(pair.original!.source).toEqual({ kind: "unknown", lane: lane.id });
    const { refreshFormReceiptMedia } = await import("./read");
    const { lookupDoneFrame } = await import("@/lib/done/frames");
    const { copyDoneFrameSource } = await import("@/lib/done/source");
    const { preserveDoneFrame, doneMediaGET, removeDoneMedia } = await import("@/lib/done/media");
    const { MATERIAL_HEADER, confirmedPicture } = await import("@/lib/artifact/materialSource");
    const restored = refreshFormReceiptMedia([structuredClone(current)], [current]);
    const refreshed = restored[0]!.variants[0]!;
    expect(refreshed.frames[0]!.image.source).toEqual(pair.image.source);
    expect(refreshed.frames[0]!.original!.source).toEqual(pair.original!.source);
    expect(refreshed.videos[0]!.media.source).toEqual(video.source);
    const legacy = structuredClone(current);
    Reflect.deleteProperty(legacy.variants[0]!.frames[0]!.image.source!, "digest");
    expect(refreshFormReceiptMedia([legacy], [current])[0]!.variants[0]!.frames[0]!.image.source).toBeUndefined();
    const done = await lookupDoneFrame({ pipeline: lane, taskIds: lane.taskIds }, { rounds: () => restored,
      album: async () => { throw new Error("must use the waiting round"); } });
    const owner = "pipeline:" + lane.id;
    try {
      const frame = await preserveDoneFrame(owner, done.frame!, copyDoneFrameSource, Date.parse(lane.createdAt));
      expect(frame.src).not.toBe(frame.before);
      for (const [url, source] of [[frame.src, pair.image.source], [frame.before!, pair.original!.source]] as const) {
        const get = async (target: string) => {
          const req = request(target);
          req.headers.set(MATERIAL_HEADER, "1");
          return doneMediaGET(req, owner, pair.image.id);
        };
        const response = await get(url);
        const blob = await response.blob();
        expect(Buffer.from(await blob.arrayBuffer())).toEqual(PNG);
        expect((await confirmedPicture(response, blob, null))?.source).toEqual(source);
        expect((await get(url + "&side=before")).status).toBe(404);
        expect((await get(url.replace("binding=", "binding=invalid"))).status).toBe(404);
      }
    } finally { await removeDoneMedia([owner]); }
    const answer = await reviewGET(request("/review?materialReach=" + review), "task-prototype", world);
    expect((await answer.json()).reach[revision].contains).toBe(false);
    await fs.unlink(image);
    await fs.unlink(clip);
    expect(await publish(input, world)).toBe(review);
    expect((await read()).rounds[0]!.variants[0]!.frames[0]!.image.source).toEqual(pair.image.source);
  }), 15000);

test("same-length replacement of a published object fails even outside the requested range", async () => {
  const input = await fullInput("digest-bound");
  const original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const swapped = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  await fs.writeFile(input.variants[0]!.frames![0]!.originalPath!, original);
  await fs.appendFile(input.variants[0]!.videos![1]!.path, Buffer.from([0xec, 0x81, 0]));
  const id = await publish(input);
  const variant = (await read()).rounds[0]!.variants[0]!;
  for (const media of [variant.frames[0]!.original!, ...variant.videos.map(video => video.media)]) {
    const file = path.join(roundDirectory(id), mediaFilename(media));
    const replacement = await fs.readFile(file);
    if (media.mime === "image/png") swapped.copy(replacement);
    else replacement[media.mime === "video/mp4" ? 15 : replacement.length - 1] ^= 1;
    expect(replacement.length).toBe(media.bytes);
    expect(sniffPrototype(media.mime, replacement)).toBe(true);
    await fs.writeFile(file + ".next", replacement, { flag: "wx" });
    await fs.rename(file + ".next", file);
    for (const range of [null, "bytes=0-3", "bytes=-2"]) {
      const req = request(media.url!);
      if (range) req.headers.set("range", range);
      const response = media.mime.startsWith("image/") ? await imageGET(req)
        : await prototypeMediaGET(req, "task-prototype", id, media.id, "video");
      expect(response.status).toBe(404);
    }
  }
});

test("in-place change after validation cannot reach a later stream pull", async () => {
  const input = await fullInput("late-change");
  const clip = input.variants[0]!.videos![0]!.path;
  const bytes = Buffer.concat([MP4, Buffer.alloc(1024 * 1024)]);
  await fs.writeFile(clip, bytes);
  const review = await publish(input);
  const media = (await read()).rounds[0]!.variants[0]!.videos[0]!.media;
  const response = await prototypeMediaGET(request(media.url!), "task-prototype", review, media.id, "video");
  expect(response.status).toBe(200);
  const writer = await fs.open(path.join(roundDirectory(review), mediaFilename(media)), "r+");
  try { await writer.write(Buffer.from([1]), 0, 1, bytes.length - 1); }
  finally { await writer.close(); }
  await expect(response.arrayBuffer()).rejects.toThrow();
});

test.each([5, 6])("local forms, saved answers and replicas ignore %i-field claims on equal pixels", async fields => {
  const { refreshFormReceiptMedia } = await import("./read");
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  const input = await fullInput("legacy-material");
  const frame = input.variants[0]!.frames![0]!;
  await fs.copyFile(frame.path, frame.originalPath!);
  await publish(input);
  const task = structuredClone(loadTasks()[0]!);
  const round = task.prototypeReviews![0]!;
  const pair = round.variants[0]!.frames[0]!;
  const lane = "ab12cd34";
  round.source.pipelineId = lane;
  for (const [item, letter] of [[pair.image, "a"], [pair.original!, "b"]] as const) {
    item.source = { kind: "checkout", lane, tree: "clean", branch: "pipeline/layout-" + lane, revision: letter.repeat(40), digest: item.id };
    if (fields === 5) Reflect.deleteProperty(item.source, "digest");
  }
  const replica = prototypeReviewReplica(task)!;
  // Include the historical wire shape even when a new writer drops it.
  Object.assign(replica.rounds[0]!.variants[0]!.frames[0]!.image, { source: pair.image.source });
  const local = readPrototypeReviews(task);
  const reach = request("/review?materialReach=" + round.id + "&materialReach=" + round.id);
  expect((await reviewGET(reach, task.id, reviewedWorld)).status).toBe(400);
  const saved = structuredClone(local.rounds);
  Object.assign(saved[0]!.variants[0]!.frames[0]!.image, { source: pair.image.source });
  const remote = readPrototypeReviews({ ...task, prototypeReviews: undefined, prototypeReviewReplica: replica });
  for (const rounds of [local.rounds, remote.rounds, refreshFormReceiptMedia(saved, local.rounds)]) {
    const held = rounds[0]!.variants[0]!.frames[0]!;
    expect(held.image.id).toBe(held.original!.id);
    for (const side of [held.image, held.original!]) expect(side.source?.kind).not.toBe("checkout");
  }
  const url = local.rounds[0]!.variants[0]!.frames[0]!.image.url!;
  const stage = await source();
  const { nativeFormMediaUrl, verifyNativeFormMedia } = await import("./mediaGrant");
  const { setSystemTime } = await import("bun:test");
  setSystemTime(new Date("2026-12-14T10:00:00Z"));
  try {
    const link = nativeFormMediaUrl("conversation_form", { round, project: task.project, taskId: task.id, seatEpoch: 1,
      mediaAuthority: "fixture" }, pair.image.id, "image");
    const verify = (suffix: string) => verifyNativeFormMedia(new URL(link + suffix, "http://localhost").searchParams);
    expect(verify("").media).toBe(pair.image.id);
    for (const extra of ["&task=duplicate", "&taskId=other", "&media=" + pair.image.id, "&proof=extra"]) {
      expect(() => verify(extra)).toThrow("denied");
    }
    expect((await imageGET(request(url))).status).toBe(200);
    expect(await copyDoneFrameSource(url, stage)).toBeTruthy();
    for (const extra of ["&media=" + pair.image.id, "&taskId=" + task.id, "&side=after", "&live=1"]) {
      expect((await imageGET(request(url + extra))).status).toBe(404);
      expect(await copyDoneFrameSource(url + extra, stage)).toBeNull();
    }
  } finally { setSystemTime(); await fs.rm(stage, { recursive: true, force: true }); }
});

test("swapping genuine source and witness pairs cannot move provenance between equal sides", () =>
  withMaterialFixture(async ({ lane, git, revision, render, evidence, passReview }) => {
    saveTasks([{ ...task(), project: lane.project }]);
    const originalPath = path.join(evidence, "before.png");
    const changed = path.join(evidence, "after.png");
    await render(originalPath, PNG);
    git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "next");
    const second = git(lane.worktreeDir, "rev-parse", "HEAD");
    await render(changed, PNG);
    passReview();
    const world = { ...prototypeWorld, caller: () => ({ conversationId: "conversation_publication", project: lane.project }) };
    const input = { clientRequestId: "pair-swap", title: "Comparison", variants: [
      { number: 1, name: "Panel", description: "Preview", frames: [{ path: changed, originalPath, caption: "Pair" }] },
    ] };
    const review = await publish(input, world);
    const first = (await read()).rounds[0]!;
    const pair = first.variants[0]!.frames[0]!;
    expect(pair.image.id).toBe(pair.original!.id);
    expect(pair.image.source).toMatchObject({ revision: second });
    expect(pair.original!.source).toMatchObject({ revision });
    expect(pair.image.captureId).not.toBe(pair.original!.captureId);
    expect(Object.hasOwn(first, "captureKeys")).toBe(false);
    const { refreshFormReceiptMedia } = await import("./read");
    const { lookupDoneFrame } = await import("@/lib/done/frames");
    const { copyDoneFrameSource } = await import("@/lib/done/source");
    const { preserveDoneFrame, doneMediaRoot, removeDoneMedia } = await import("@/lib/done/media");
    const { MATERIAL_HEADER, confirmedPicture } = await import("@/lib/artifact/materialSource");
    const owner = "pipeline:" + lane.id;
    const frame = (await lookupDoneFrame({ pipeline: lane, taskIds: lane.taskIds }, {
      rounds: () => [first], album: async () => { throw new Error("unexpected album"); },
    })).frame!;
    try {
      const kept = await preserveDoneFrame(owner, frame, copyDoneFrameSource, Date.parse(lane.createdAt));
      expect(kept.source).toMatchObject({ revision: second });
      expect(kept.beforeSource).toMatchObject({ revision });
      const manifest = path.join(doneMediaRoot(), "index.json");
      const entries = JSON.parse(await fs.readFile(manifest, "utf8"));
      const entry = entries.find((item: { owner: string }) => item.owner === owner);
      [entry.frame.source, entry.frame.beforeSource] = [entry.frame.beforeSource, entry.frame.source];
      [entry.afterWitness, entry.beforeWitness] = [entry.beforeWitness, entry.afterWitness];
      await fs.writeFile(manifest, JSON.stringify(entries));
      for (const url of [kept.src, kept.before!]) {
        const get = request(url);
        get.headers.set(MATERIAL_HEADER, "1");
        const response = await imageGET(get);
        expect(response.status).toBe(200);
        expect(await confirmedPicture(response, await response.blob(), null)).toEqual({ source: { kind: "unknown" } });
      }
      mutatePrototypeRound(task().id, review, round => {
        const sides = round.variants[0]!.frames[0]!;
        const a = sides.image, b = sides.original!;
        [a.source, b.source] = [b.source, a.source];
        [a.witness, b.witness] = [b.witness, a.witness];
      });
      expect(await publish(input, world)).toBe(review);
      const current = (await read()).rounds;
      for (const rounds of [current, refreshFormReceiptMedia([first], current)]) {
        const view = rounds[0]!.variants[0]!.frames[0]!;
        for (const side of [view.image, view.original!]) {
          expect(side.available).toBe(true);
          expect(side.captureId).toBeUndefined();
          expect(side.source?.kind).not.toBe("checkout");
        }
      }
      const reach = await reviewGET(request("/review?materialReach=" + review), task().id, world);
      expect((await reach.json()).reach).toEqual({});
      const retried = await preserveDoneFrame(owner + "-retry", frame, copyDoneFrameSource, Date.parse(lane.createdAt));
      expect(retried.unavailable).toBeUndefined();
      expect(retried.source?.kind).not.toBe("checkout");
      expect(retried.beforeSource?.kind).not.toBe("checkout");
    } finally { await removeDoneMedia([owner, owner + "-retry"]); }
  }), 30000);
