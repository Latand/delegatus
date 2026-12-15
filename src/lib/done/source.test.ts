import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { doneMediaGET } from "./media";
import { albumImageId } from "@/lib/taskAlbum/album";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const GIF = "R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
test("a content-bound album URL recovers its exact transcript bytes in a fresh process after scratch is gone",async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"done-legacy-"));
  const prior = process.env.LLV_STATE_DIR;
  try {
    const filename = path.join(root,"swept-stage","result.png");
    const transcript = path.join(root,"critic.jsonl");
    await fs.writeFile(transcript,[
      {type:"assistant",timestamp:"2026-10-16T12:00:00Z",message:{role:"assistant",content:[{type:"tool_use",id:"read-frame",name:"Read",input:{file_path:filename}}]}},
      {type:"user",timestamp:"2026-10-16T12:00:01Z",message:{role:"user",content:[{type:"tool_result",tool_use_id:"read-frame",content:[{type:"image",source:{type:"base64",media_type:"image/png",data:PNG}}]}]}},
    ].map(row=>JSON.stringify(row)).join("\n")+"\n");
    const url = `/api/tasks/task-legacy/album/image?id=${albumImageId(JSON.stringify([filename, createHash("sha256").update("image/png\0").update(PNG).digest("hex")]))}`;
    process.env.LLV_STATE_DIR=path.join(root,"state");
    const run=Bun.spawn([process.execPath,path.join(import.meta.dir,"mediaChild.fixture.ts"),"restore",url,transcript],{env:{...process.env},stdout:"pipe",stderr:"pipe"});
    const [out,err,exit]=await Promise.all([new Response(run.stdout).text(),new Response(run.stderr).text(),run.exited]);
    expect(exit,err).toBe(0);
    const frame=JSON.parse(out); expect(frame.unavailable).toBeUndefined(); expect(frame.src).toStartWith("/api/image?done=");
    const request=new NextRequest(`http://localhost${frame.src}`,{headers:{host:"localhost"}});
    const response=await doneMediaGET(request,"task:legacy",request.nextUrl.searchParams.get("media")!);
    expect(response.status).toBe(200); expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(PNG,"base64"));
    await fs.rm(transcript);
    const held=await doneMediaGET(request,"task:legacy",request.nextUrl.searchParams.get("media")!);
    expect(held.status).toBe(200); await held.arrayBuffer();
  } finally { process.env.LLV_STATE_DIR=prior; await fs.rm(root,{recursive:true,force:true}); }
});

test("an inline album GIF is copied and served after its transcript is removed",async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"done-legacy-gif-"));
  const prior = process.env.LLV_STATE_DIR;
  try {
    const filename = path.join(root,"swept-stage","result.gif");
    const transcript = path.join(root,"critic.jsonl");
    await fs.writeFile(transcript,[
      {type:"assistant",timestamp:"2026-10-16T12:00:00Z",message:{role:"assistant",content:[{type:"tool_use",id:"read-frame",name:"Read",input:{file_path:filename}}]}},
      {type:"user",timestamp:"2026-10-16T12:00:01Z",message:{role:"user",content:[{type:"tool_result",tool_use_id:"read-frame",content:[{type:"image",source:{type:"base64",media_type:"image/gif",data:GIF}}]}]}},
    ].map(row=>JSON.stringify(row)).join("\n")+"\n");
    const url = `/api/tasks/task-legacy-gif/album/image?id=${albumImageId(JSON.stringify([filename, createHash("sha256").update("image/gif\0").update(GIF).digest("hex")]))}`;
    process.env.LLV_STATE_DIR=path.join(root,"state");
    const run=Bun.spawn([process.execPath,path.join(import.meta.dir,"mediaChild.fixture.ts"),"restore",url,transcript,"","task:legacy-gif"],{env:{...process.env},stdout:"pipe",stderr:"pipe"});
    const [out,err,exit]=await Promise.all([new Response(run.stdout).text(),new Response(run.stderr).text(),run.exited]);
    expect(exit,err).toBe(0);
    const frame=JSON.parse(out); expect(frame.unavailable).toBeUndefined();
    const request=new NextRequest(`http://localhost${frame.src}`,{headers:{host:"localhost"}});
    const response=await doneMediaGET(request,"task:legacy-gif",request.nextUrl.searchParams.get("media")!);
    expect(response.status).toBe(200); expect(response.headers.get("content-type")).toBe("image/gif");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(GIF,"base64"));
    await fs.rm(transcript);
    const held=await doneMediaGET(request,"task:legacy-gif",request.nextUrl.searchParams.get("media")!);
    expect(held.status).toBe(200); await held.arrayBuffer();
  } finally { process.env.LLV_STATE_DIR=prior; await fs.rm(root,{recursive:true,force:true}); }
});

type QueuePass = {
  result: { updated: number; inserted: number };
  attempts: string[];
  searches: string[];
  indexedBytes: number;
  checked: Record<string, string | null>;
  frames: Record<string, import("./types").DoneFrame>;
  indexed: number;
  owners: string[];
};

async function queue(root: string, urls: string[] | null, passes: number, mode = "migration"): Promise<QueuePass[]> {
  const tmp = path.join(root, "tmp");
  await fs.mkdir(tmp, { recursive: true });
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "mediaChild.fixture.ts"),
    "queue", urls ? JSON.stringify(urls) : "resume", String(passes), PNG, mode], {
    env: { ...process.env, HOME: root, TMPDIR: tmp, LLV_STATE_DIR: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache") },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  const snapshots = JSON.parse(out);
  expect(snapshots).toHaveLength(passes);
  for (const pass of snapshots as QueuePass[]) {
    expect(pass.searches.length).toBeLessThanOrEqual(4);
    expect(pass.attempts.length).toBeLessThanOrEqual(4);
    expect(pass.indexedBytes).toBeLessThanOrEqual(pass.searches.length * 64 * 1024 * 1024);
  }
  return snapshots;
}

async function queueTranscript(root: string, padding = 0) {
  const directory = path.join(root, "shared", "claude", "projects");
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, "queue.jsonl");
  const line = JSON.stringify({ type: "user", timestamp: "2026-12-14T11:00:00Z",
    message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] } }) + "\n";
  await fs.writeFile(file, "");
  if (padding) {
    // One oversized, skipped line ends exactly at the real pass budget.
    await fs.truncate(file, padding - 1);
    await fs.appendFile(file, "\n");
  }
  await fs.appendFile(file, line);
  await fs.writeFile(path.join(root, "refused.jsonl"), line);
  const id = albumImageId("i:" + createHash("sha1").update(PNG).digest("hex").slice(0, 24));
  return { file, id, url: "/api/tasks/allowed/album/image?id=" + id };
}

const key = (n: number) => "task:queue-" + n;
const saved = (n: number) => "/api/image?" + new URLSearchParams({
  done: key(n), media: createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex"),
});

test("four invalid selectors settle before the fifth owner, with one durable copy across restarts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-queue-"));
  try {
    const { file, url, id } = await queueTranscript(root);
    const invalid = [url + "&id=" + id, url + "&media=x", url + "&id=", url + "&other=x"];
    const denied = url.replace("/allowed/", "/refused/");
    const [first] = await queue(root, [...invalid, url, denied], 1);
    expect(first!.attempts).toEqual([0,1,2,3].map(key));
    expect(first!.searches).toEqual([]);
    expect(first!.result).toMatchObject({ updated: 4, inserted: 0 });
    for (const i of [0,1,2,3]) {
      expect(first!.frames[key(i)]).toMatchObject({ unavailable: true });
      expect(first!.checked[key(i)]).toBe("2026-12-14T12:00:00.000Z");
    }
    expect(first!.checked[key(4)]).toBeNull();
    expect(first!.frames[key(4)]).toEqual({ src: url, caption: "Frame" });
    expect(first!.indexed).toBe(0);
    expect(first!.owners).toEqual([]);
    const [next, idle] = await queue(root, null, 2);
    expect(next!.attempts).toEqual([key(4), key(5)]);
    expect(next!.indexed).toBe(1);
    expect(next!.frames[key(4)]).toEqual({ src: saved(4), caption: "Frame" });
    expect(next!.frames[key(5)]).toMatchObject({ unavailable: true });
    expect(next!.owners).toEqual([key(4)]);
    await fs.unlink(file);
    const [cold] = await queue(root, null, 1);
    for (const pass of [idle!, cold!]) {
      expect(pass.attempts).toEqual([]);
      expect(pass.result).toMatchObject({ updated: 0, inserted: 0 });
      expect(pass.frames).toEqual(next!.frames);
      expect(pass.checked).toEqual(next!.checked);
      expect(pass.owners).toEqual([key(4)]);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30_000);

test("only incomplete indexing defers a valid album URL, then one pass owns the bytes", async () => {
  const { ALBUM_INDEX_BUDGET } = await import("@/lib/taskAlbum/album");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-index-"));
  try {
    const { url } = await queueTranscript(root, ALBUM_INDEX_BUDGET);
    const [first] = await queue(root, [url], 1);
    expect(first!.indexedBytes).toBe(64 * 1024 * 1024);
    const [next, idle] = await queue(root, null, 2);
    expect(next!.indexedBytes).toBeGreaterThan(0);
    expect(next!.indexedBytes).toBeLessThan(1024);
    expect(first!.attempts).toEqual([key(0)]);
    expect(first!.frames[key(0)]).toEqual({ src: url, caption: "Frame" });
    expect(first!.checked[key(0)]).toBeNull();
    expect(first!.owners).toEqual([]);
    expect(first!.indexed).toBe(0);
    expect(next!.attempts).toEqual([key(0)]);
    expect(next!.indexed).toBe(1);
    expect(next!.frames[key(0)]).toEqual({ src: saved(0), caption: "Frame" });
    expect(next!.owners).toEqual([key(0)]);
    expect(idle!.attempts).toEqual([]);
    const [cold] = await queue(root, null, 1);
    expect(cold!.attempts).toEqual([]);
    expect(cold!.frames).toEqual(next!.frames);
    expect(cold!.owners).toEqual([key(0)]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30_000);

const laneKey = (n: number) => "pipeline:p" + String(n).padStart(7, "0") + ":done";

test.each(["old", "active"])("%s terminal refusals release the queue and stay settled after restart", async mode => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-terminal-"));
  try {
    const { file, url } = await queueTranscript(root);
    const id = mode === "old" ? key : laneKey;
    const urls = Array(4).fill(url);
    if (mode === "old") urls.push(url);
    const [first] = await queue(root, urls, 1, mode);
    for (const n of [0,1,2,3]) {
      expect(first!.checked[id(n)]).toBe("2026-12-14T12:00:00.000Z");
      expect(first!.frames[id(n)]?.unavailable).toBe(true);
    }
    expect(first!.attempts).toEqual([id(4)]);
    expect(first!.searches).toEqual([mode === "old" ? "allowed" : "subject-4"]);
    expect(first!.owners).toEqual([id(4)]);
    await fs.unlink(file);
    const passes = await queue(root, null, 2, mode);
    for (const pass of passes) {
      expect(pass.frames).toEqual(first!.frames);
      expect(pass.attempts).toEqual([]);
      expect(pass.searches).toEqual([]);
      expect(pass.owners).toEqual([id(4)]);
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30_000);

test("one live lane resumes with its fifth task on a cold pass", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-many-"));
  try {
    const [first] = await queue(root, [], 1, "multi");
    expect(first!.searches).toEqual(["subject-0", "subject-1", "subject-2", "subject-3"]);
    expect(first!.checked[laneKey(0)]).toBeNull();
    const [next] = await queue(root, null, 1, "multi");
    expect(next!.searches).toEqual(["subject-4"]);
    expect(next!.checked[laneKey(0)]).toBeTruthy();
    const [idle] = await queue(root, null, 1, "multi");
    expect(idle!.searches).toEqual([]);
    expect(idle!.attempts).toEqual([]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30_000);

test("a deferred migration gets the first search after a lane used the album allowance", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-mixed-"));
  try {
    const { url } = await queueTranscript(root);
    const [first] = await queue(root, [url], 1, "mixed");
    expect(first!.searches).toEqual(["subject-0", "subject-1", "subject-2", "subject-3"]);
    expect(first!.frames[key(0)]?.src).toBe(url);
    expect(first!.owners).toEqual([]);
    const [second] = await queue(root, null, 1, "mixed");
    expect(second!.searches).toEqual(["allowed", "subject-4"]);
    expect(second!.owners).toEqual([key(0)]);
    expect(second!.checked[laneKey(0)]).toBeTruthy();
    const [idle] = await queue(root, null, 1, "mixed");
    expect(idle!.searches).toEqual([]);
    expect(idle!.attempts).toEqual([]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30_000);

test("an active lane finishes indexing after restart and never recopies the resulting frame", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-live-"));
  try {
    const { file } = await queueTranscript(root, 64 * 1024 * 1024);
    const [first] = await queue(root, [], 1, "index");
    expect(first!.indexedBytes).toBe(64 * 1024 * 1024);
    expect(first!.checked[laneKey(0)]).toBeNull();
    expect(first!.attempts).toEqual([]);
    const [next] = await queue(root, null, 1, "index");
    expect(next!.searches).toEqual(["subject-0"]);
    expect(next!.attempts).toEqual([laneKey(0)]);
    expect(next!.owners).toEqual([laneKey(0)]);
    expect(next!.indexedBytes).toBeGreaterThan(0);
    expect(next!.indexedBytes).toBeLessThan(1024);
    await fs.unlink(file);
    const [idle] = await queue(root, null, 1, "index");
    expect(idle!.searches).toEqual([]);
    expect(idle!.attempts).toEqual([]);
    expect(idle!.frames).toEqual(next!.frames);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30_000);

test("the fifth owner gets the next turn while four large albums are unfinished", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-turn-"));
  try {
    const { file, url } = await queueTranscript(root);
    const line = await fs.readFile(file);
    const urls = [];
    for (let i = 0; i < 4; i++) {
      const id = "pending-" + i;
      const transcript = path.join(path.dirname(file), id + ".jsonl");
      await fs.writeFile(transcript, "");
      // The oversized line crosses the boundary. Its tail is not a new line.
      await fs.truncate(transcript, 64 * 1024 * 1024 + 8);
      await fs.appendFile(transcript, "\n");
      await fs.appendFile(transcript, line);
      urls.push(url.replace("/allowed/", "/" + id + "/"));
    }
    const [first] = await queue(root, [...urls, url], 1, "backlog");
    expect(first!.indexedBytes).toBe(4 * 64 * 1024 * 1024);
    expect(first!.owners).toEqual([]);
    const [second] = await queue(root, null, 1, "backlog");
    expect(second!.searches[0]).toBe("allowed");
    expect(second!.attempts[0]).toBe(key(4));
    expect(second!.owners).toContain(key(4));
    expect(second!.indexedBytes).toBeLessThan(4096);
    const [third, idle] = await queue(root, null, 2, "backlog");
    expect([...second!.attempts, ...third!.attempts].sort()).toEqual([0,1,2,3,4].map(key));
    expect(third!.owners.slice().sort()).toEqual([0,1,2,3,4].map(key));
    expect(idle!.attempts).toEqual([]);
    expect(idle!.searches).toEqual([]);
    expect(idle!.indexedBytes).toBe(0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 60_000);

test.each(["corrupt", "replace"])("cold indexing discards a %s checkpoint", async change => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "done-checkpoint-"));
  try {
    const { file, url } = await queueTranscript(root, 64 * 1024 * 1024);
    const [first] = await queue(root, [url], 1);
    expect(first!.owners).toEqual([]);
    const directory = path.join(root, "state", "done-media", "album-progress");
    const names = await fs.readdir(directory);
    expect(names).toHaveLength(1);
    if (change === "corrupt") {
      await fs.writeFile(path.join(directory, names[0]!), "broken");
      const [again] = await queue(root, null, 1);
      expect(again!.indexedBytes).toBe(64 * 1024 * 1024);
      expect(again!.owners).toEqual([]);
      const [saved] = await queue(root, null, 1);
      expect(saved!.owners).toEqual([key(0)]);
    } else {
      await fs.rename(file, file + ".old");
      await fs.writeFile(file, "{}\n");
      const [again] = await queue(root, null, 1);
      expect(again!.indexedBytes).toBe(3);
      expect(again!.frames[key(0)]?.unavailable).toBe(true);
      expect(again!.owners).toEqual([]);
    }
    expect(await fs.readdir(directory)).toEqual([]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30_000);
