import assert from "node:assert/strict";
import { preserveDoneFrame, doneMediaGET, doneMediaRoot } from "./media";
import { copyDoneFrameSource, doneFrameSource, prepareDoneFrameSource } from "./source";
import { NextRequest } from "next/server";
import { fileAlbumSeenStore } from "@/lib/taskAlbum/seen";
import type { BoardTask } from "@/lib/tasks/types";
import type { TaskAlbumDeps } from "@/lib/taskAlbum/album";

const [action, source, start, count, owner] = process.argv.slice(2);
if (action === "queue") {
  const { default: fs } = await import("node:fs/promises");
  const { default: path } = await import("node:path");
  const { productionDoneWorld } = await import("./world");
  const { projectDoneItems } = await import("./project");
  const { doneActivation, writeDoneProjection, readDoneRowsReadonly } = await import("./store");
  const { saveTasks } = await import("@/lib/tasks/store");
  const { sharedClaudeProjectsRoot } = await import("@/lib/accounts/claude");
  const { transcriptImages } = await import("@/lib/taskAlbum/transcriptIndex");
  const { pipelineCorpus } = await import("@/lib/pipelines/fixtures/corpus");
  const { savePipelines } = await import("@/lib/pipelines/store");
  const { setSystemTime, spyOn } = await import("bun:test");
  const albums = await import("@/lib/taskAlbum/album");
  const transcripts = await import("@/lib/taskAlbum/transcriptIndex");
  const expectedPng = count;
  const at = "2026-12-14T12:00:00Z";
  const now = Date.parse(at);
  setSystemTime(new Date(now));
  const root = process.env.HOME!;
  assert.equal(process.env.LLV_STATE_DIR, path.join(root, "state"));
  const file = path.join(sharedClaudeProjectsRoot(), "queue.jsonl");
  const outside = path.join(root, "refused.jsonl");
  if (source !== "resume") {
    const urls: string[] = JSON.parse(source!);
    const many = owner === "multi" || owner === "mixed";
    const lanes = owner === "active" ? 5 : many || owner === "index" ? 1 : 0;
    const ids = Array.from({ length: many ? 5 : lanes }, (_, i) => "subject-" + i);
    const pipelines = pipelineCorpus(lanes, 1);
    for (const [i, lane] of pipelines.entries()) {
      lane.repoDir = path.join(root, path.basename(lane.repoDir));
      lane.worktreeDir = path.join(root, path.basename(lane.worktreeDir));
      lane.state = "completed";
      lane.cursor = null;
      lane.closedAt = at;
      lane.taskIds = many ? ids : [ids[i]!];
      if (!many && i === lanes - 1) {
        lane.stages[0]!.role = { roleId: "visual-critic" };
        lane.stages[0]!.effectiveRole!.roleId = "visual-critic";
        lane.runs[0]!.attempts[0]!.agentPath = file;
      }
    }
    if (lanes) savePipelines(pipelines);
    const backlog = owner === "backlog" ? Array.from({ length: 4 }, (_, i) => "pending-" + i) : [];
    saveTasks([...backlog.map<BoardTask>(id => ({
      id, project: "queue", text: id, status: "assigned", placement: "unplaced",
      assignments: [{ path: path.join(path.dirname(file), id + ".jsonl"), state: "linked", panePid: null, error: null, at }],
      createdAt: at, updatedAt: at,
    })), ...ids.map<BoardTask>((id, i) => ({
      id, project: pipelines[many ? 0 : i]!.project, text: id, status: "assigned", placement: "unplaced",
      assignments: [], createdAt: at, updatedAt: at,
    })), ...[file, outside].map<BoardTask>((transcript, i) => ({
      id: i ? "refused" : "allowed", project: "queue", text: "Frame", status: "assigned", placement: "unplaced",
      assignments: [{ path: transcript, state: "linked", panePid: null, error: null, at }], createdAt: at, updatedAt: at,
    }))]);
    doneActivation(now);
    const upserts = urls.map((src, i) => ({
      key: owner === "active" ? "pipeline:" + pipelines[i]!.id + ":done" : "task:queue-" + i,
      kind: owner === "active" ? "pipeline" as const : "task" as const, look: "visible" as const,
      project: owner === "active" ? pipelines[i]!.project : "queue",
      at, createdAt: at, title: "Result", icon: null, refs: {}, frame: { src, caption: "Frame",
        ...((owner === "old" || owner === "active") && i < 4 ? { unavailable: true } : {}) },
      frameCheckedAt: null, acknowledgedAt: null, acknowledgedBy: null,
    }));
    assert.equal(writeDoneProjection({ upserts }, now).inserted, urls.length);
    assert.deepEqual(readDoneRowsReadonly().map(row => row.key).sort(), upserts.map(row => row.key).sort());
  }
  const snapshots = [];
  for (let pass = 0; pass < Number(start); pass++) {
    const searches: string[] = [];
    let indexedBytes = 0;
    const lookup = albums.readTaskAlbum;
    const advance = transcripts.indexTranscripts;
    const pages = spyOn(albums, "readTaskAlbum").mockImplementation(async (...args) => {
      assert(searches.length < 4, "fifth album search in one projection");
      searches.push(args[0]);
      return lookup(...args);
    });
    const chunks = spyOn(transcripts, "indexTranscripts").mockImplementation(async (...args) => {
      const result = await advance(...args);
      assert(result.read >= 0 && result.read <= 64 * 1024 * 1024);
      indexedBytes += result.read;
      return result;
    });
    const world = productionDoneWorld({ recover: true });
    const attempts: string[] = [];
    const result = await projectDoneItems({
      ...world,
      preserveFrame: (...args) => {
        assert(attempts.length < 4, "fifth copy in one projection");
        attempts.push(args[0]);
        return world.preserveFrame!(...args);
      },
    }, { force: true }).finally(() => {
      pages.mockRestore();
      chunks.mockRestore();
    });
    const rows = readDoneRowsReadonly();
    const frames = Object.fromEntries(rows.map(row => [row.key, row.frame] as const));
    const checked = Object.fromEntries(rows.map(row => [row.key, row.frameCheckedAt] as const));
    for (const [owner, frame] of Object.entries(frames)) {
      if (!frame?.src.startsWith("/api/image?done=")) continue;
      const request = new NextRequest("http://localhost" + frame.src, { headers: { host: "localhost" } });
      const response = await doneMediaGET(request, owner, request.nextUrl.searchParams.get("media")!);
      assert.equal(response.status, 200);
      assert.equal(Buffer.from(await response.arrayBuffer()).toString("base64"), expectedPng);
    }
    const index = await fs.readFile(path.join(doneMediaRoot(), "index.json"), "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "[]";
    });
    snapshots.push({ result, attempts, searches, indexedBytes, frames, checked, indexed: transcriptImages(file).length,
      owners: JSON.parse(index).map((entry: { owner: string }) => entry.owner) });
  }
  console.log(JSON.stringify(snapshots));
} else if (action === "restore") {
  const task = { id:"task-legacy",assignments:[{path:start}] } as BoardTask;
  const deps: TaskAlbumDeps = { world:{ task:()=>task,pipelines:()=>[],flow:()=>null,conversationPaths:()=>[],transcriptAllowed:()=>true },seen:fileAlbumSeenStore(`${process.env.LLV_STATE_DIR}/seen.json`) };
  if (await prepareDoneFrameSource(source!,deps) !== "ready") throw new Error("fixture did not finish indexing");
  const frame = await preserveDoneFrame(owner ?? "task:legacy",{src:source!,caption:"Original result"},doneFrameSource(()=>deps),1);
  console.log(JSON.stringify(frame));
} else if (action === "capture") {
  for (let i = Number(start); i < Number(start) + Number(count); i++) {
    const frame = await preserveDoneFrame(`task:frame-${i}`, { src: `/api/artifact?${new URLSearchParams({ path: source! })}`, caption: "Saved result" }, copyDoneFrameSource, i);
    if (frame.unavailable) throw new Error("capture failed");
  }
} else {
  const req = new NextRequest(`http://localhost${source}`, { headers: { host: "localhost" } });
  const response = await doneMediaGET(req,req.nextUrl.searchParams.get("done")!,req.nextUrl.searchParams.get("media")!);
  const bytes = await response.arrayBuffer();
  console.log(JSON.stringify({ status: response.status, bytes: bytes.byteLength }));
}
