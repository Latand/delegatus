import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { legacyReportPictureFixture } from "@/lib/artifact/localFile.fixture";

import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

import { markTaskAlbumSeen, readTaskAlbum, readTaskAlbumImage, taskAlbumSummaries, type TaskAlbumDeps } from "./album";
import { fileAlbumSeenStore } from "./seen";
import type { TaskAlbumWorld } from "./sources";
import { indexTranscripts, resetTranscriptIndex, transcriptImages } from "./transcriptIndex";

/* A 1×1 PNG, as an agent's Read result carries it. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const OTHER_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-task-album-"));
const savedState = process.env.LLV_STATE_DIR;
const saved = { home: process.env.HOME, cache: process.env.XDG_CACHE_HOME, roots: process.env.LLV_EVIDENCE_ROOTS };
let home = "";
let evidence = "";
let elsewhere = "";
let transcripts = "";

beforeEach(() => {
  resetTranscriptIndex();
  const root = fs.mkdtempSync(path.join(sandbox, "case-"));
  home = path.join(root, "home");
  evidence = path.join(root, "evidence");
  elsewhere = path.join(root, "elsewhere");
  transcripts = path.join(home, ".claude", "projects", "p");
  for (const dir of [home, evidence, elsewhere, transcripts]) fs.mkdirSync(dir, { recursive: true });
  process.env.HOME = home;
  process.env.XDG_CACHE_HOME = path.join(root, "cache");
  process.env.LLV_STATE_DIR = path.join(home, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  const project = path.join(home, "project"); fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR, "project-catalog.json"), JSON.stringify({ files: { fixture: { cwd: project, projectRoot: project } } }));
  process.env.LLV_EVIDENCE_ROOTS = evidence;
});
afterEach(() => {
  if (savedState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = savedState;
  process.env.HOME = saved.home;
  if (saved.cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = saved.cache;
  if (saved.roots === undefined) delete process.env.LLV_EVIDENCE_ROOTS;
  else process.env.LLV_EVIDENCE_ROOTS = saved.roots;
});
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

function png(dir: string, name: string, addressed = true): string {
  const digest = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex");
  const file = path.join(dir === home ? path.join(home, "project") : dir, path.dirname(name),
    addressed ? digest + "-0-" + path.basename(name) : path.basename(name));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(PNG, "base64"));
  return file;
}

const at = (minute: number) => new Date(Date.UTC(2026, 8, 20, 10, minute)).toISOString();

/* Claude records: a Read of an image and its result with the bytes. */
function claudeRead(id: string, file: string, minute: number): string[] {
  return [
    JSON.stringify({ type: "assistant", timestamp: at(minute), message: { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: file } }] } }),
    JSON.stringify({ type: "user", timestamp: at(minute), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] }] } }),
  ];
}

function claudeSays(text: string, minute: number): string {
  return JSON.stringify({ type: "assistant", timestamp: at(minute), message: { role: "assistant", content: [{ type: "text", text }] } });
}

function transcript(name: string, lines: string[]): string {
  const file = path.join(transcripts, `${name}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

function task(id: string, paths: string[]): BoardTask {
  return {
    id,
    project: "p",
    status: "assigned",
    text: id,
    placement: "unplaced",
    assignments: paths.map((p) => ({ path: p, panePid: null, state: "linked", error: null, at: at(0) })),
    createdAt: at(0),
    updatedAt: at(0),
  } as BoardTask;
}

function deps(tasks: BoardTask[], pipelines: Pipeline[] = []): TaskAlbumDeps {
  const world: TaskAlbumWorld = {
    task: (id) => tasks.find((entry) => entry.id === id) ?? null,
    pipelines: () => pipelines,
    flow: () => null,
    conversationPaths: () => [],
    transcriptAllowed: () => true,
  };
  return { world, seen: fileAlbumSeenStore(path.join(home, "seen.json")) };
}

test("an image a task's agent Read appears in that task's album and not in another's", async () => {
  const render = png(evidence, "lane/after.png", false);
  const mine = transcript("mine", [claudeSays("starting", 1), ...claudeRead("toolu_1", render, 2)]);
  const theirs = transcript("theirs", [claudeSays("nothing to see", 3)]);
  const world = deps([task("task-a", [mine]), task("task-b", [theirs])]);

  const a = await readTaskAlbum("task-a", {}, world);
  expect(a.items.map((item) => item.name)).toEqual(["after.png"]);
  expect(a.items[0]!.src).toBe("/api/tasks/task-a/album/image?id=" + a.items[0]!.id);
  expect(a.items[0]!.via).toBe("read");
  expect(a.items[0]!.source.path).toBe(mine);
  expect(a.items[0]!.ts).toBe(Date.parse(at(2)));

  const b = await readTaskAlbum("task-b", {}, world);
  expect(b.items).toEqual([]);
  expect(b.total).toBe(0);
});

test("a stage's conversation is named by its pipeline stage and attempt", async () => {
  const render = png(home, "Pictures/delegatus-review/topic/card.png");
  const stageTranscript = transcript("stage", [claudeSays(`Rendered ${render} for review.`, 4)]);
  const pipeline = { id: "pipe-1", taskIds: ["task-a"], runs: [{ stageId: "implement", attempts: [{ n: 2, conversationId: null, agentPath: stageTranscript, flowId: null }] }] } as unknown as Pipeline;
  const page = await readTaskAlbum("task-a", {}, deps([task("task-a", [stageTranscript])], [pipeline]));
  expect(page.items).toHaveLength(1);
  expect(page.items[0]!.via).toBe("named");
  expect(page.items[0]!.source.stage).toEqual({ pipelineId: "pipe-1", stageId: "implement", attempt: 2 });
});

test("a named file outside the served roots, or one that does not exist, is left out", async () => {
  const outside = png(elsewhere, "secret.png");
  const inside = png(evidence, "kept.png");
  const doc = path.join(evidence, "notes.txt");
  fs.writeFileSync(doc, "text");
  const lines = [claudeSays(`See ${outside}, ${path.join(evidence, "missing.png")} and ${inside}.`, 5)];
  const page = await readTaskAlbum("task-a", {}, deps([task("task-a", [transcript("t", lines)])]));
  expect(page.items.map((item) => item.name)).toEqual(["kept.png"]);
});

test("a picture a report named is drawn from its kept copy once it is gone from its own path", async () => {
  const { keepReportPictures } = await import("@/lib/reportMedia/store");
  const { NextRequest } = await import("next/server");
  const { GET: artifact } = await import("@/app/api/artifact/route");
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { mintSession } = await import("@/lib/team/sessions");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const savedTemp = process.env.LLV_REPORT_MEDIA_TEMP_ROOTS;
  process.env.LLV_REPORT_MEDIA_TEMP_ROOTS = elsewhere;
  const named = png(elsewhere, "repo-pipeline-ab12cd34/.artifacts/after.png");
  const lost = path.join(elsewhere, "repo-pipeline-ab12cd34", ".artifacts", "lost.png");
  /* The picture is recorded under the fixture's own project. */
  const { projectForCwd } = await import("@/lib/scanner/describe");
  const project = projectForCwd(path.join(home, "project"))!;
  try { await keepReportPictures([`Verified: ${named}`], { projectOf: () => project }); }
  finally { if (savedTemp === undefined) delete process.env.LLV_REPORT_MEDIA_TEMP_ROOTS; else process.env.LLV_REPORT_MEDIA_TEMP_ROOTS = savedTemp; }
  fs.rmSync(path.join(elsewhere, "repo-pipeline-ab12cd34"), { recursive: true, force: true });
  const file = transcript("retired", [claudeSays(`![after](${named}) and ![lost](${lost})`, 1)]);
  const album = await readTaskAlbum("task-a", {}, deps([task("task-a", [file])]));
  /* The address carries the picture's own path, never the store's. */
  expect(album.items.map((item) => item.src)).toEqual([`/api/artifact?${new URLSearchParams({ path: named, taskId: "task-a" })}`]);
  expect(album.items[0]!.name).toBe("after.png");

  /* A workspace member loads it when the member may read the project the
     picture lay in; a member of another workspace is refused. The address
     names its task, which the gate reads from the board. */
  const { saveTasks } = await import("@/lib/tasks/store");
  saveTasks([{ ...task("task-a", [file]), project }]);
  resetTeamStoreForTests();
  const at = new Date().toISOString();
  const [owner, inside, outside] = ["a", "b", "c"].map((letter) => `m_${letter.repeat(32)}`);
  for (const [id, role] of [[owner, "owner"], [inside, "member"], [outside, "member"]] as const) {
    teamStore().insertMember({ id, name: id, role, status: "active", color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null });
  }
  const workspaces = { a: `w_${"d".repeat(32)}`, b: `w_${"e".repeat(32)}` };
  createWorkspace(teamStore(), teamStore().member(owner)!, { id: workspaces.a, name: "Project A", projects: [project] });
  createWorkspace(teamStore(), teamStore().member(owner)!, { id: workspaces.b, name: "Project B", projects: ["project-b"] });
  teamStore().putWorkspaceMember(workspaces.a, inside, "member", owner, at);
  teamStore().putWorkspaceMember(workspaces.b, outside, "member", owner, at);
  const load = async (member: string) => {
    const cookie = `llv_member=${mintSession(teamStore(), member, "claim", { surface: "desktop", browser: "chrome" }, Date.now()).value}`;
    const response = await artifact(new NextRequest(`http://127.0.0.1:8898${album.items[0]!.src}`, { headers: { host: "127.0.0.1", cookie } }));
    await response.body?.cancel();
    return response.status;
  };
  /* A workspace reads only projects the catalog knows. */
  const { replaceConversationCatalog } = await import("@/lib/scanner/conversationCatalog");
  replaceConversationCatalog([{ path: path.join(transcripts, "known.jsonl"), project } as never]);
  try {
    expect(await load(owner)).toBe(200);
    expect(await load(inside)).toBe(200);
    expect(await load(outside)).toBe(403);
  } finally { replaceConversationCatalog([]); resetTeamStoreForTests(); }
});

test("a symlink under an evidence root that leads out of the roots is left out", async () => {
  const target = png(elsewhere, "target.png");
  const link = path.join(evidence, path.basename(target));
  fs.symlinkSync(target, link);
  const page = await readTaskAlbum("task-a", {}, deps([task("task-a", [transcript("t", [claudeSays(`Look at ${link}`, 1)])])]));
  expect(page.items).toEqual([]);
});

test("a .png link in an evidence root to a home file that is no image is left out", async () => {
  const notes = path.join(home, ".env");
  fs.writeFileSync(notes, "private home notes\n");
  const link = path.join(evidence, createHash("sha256").update("private home notes").digest("hex") + "-0-leak.png");
  fs.symlinkSync(notes, link);
  const page = await readTaskAlbum("task-a", {}, deps([task("task-a", [transcript("t", [claudeSays(`Look at ${link}`, 1)])])]));
  expect(page.items).toEqual([]);
});

test("pasted bytes and a Read whose file is gone are served from the transcript", async () => {
  const gone = path.join(evidence, "deleted.png");
  const lines = [
    JSON.stringify({ type: "user", timestamp: at(1), message: { role: "user", content: [{ type: "text", text: "here" }, { type: "image", source: { type: "base64", media_type: "image/png", data: OTHER_PNG } }] } }),
    ...claudeRead("toolu_9", gone, 2),
  ];
  const world = deps([task("task-a", [transcript("t", lines)])]);
  const page = await readTaskAlbum("task-a", {}, world);
  expect(page.items.map((item) => [item.via, item.name])).toEqual([["read", "deleted.png"], ["pasted", null]]);
  for (const item of page.items) expect(item.src).toBe(`/api/tasks/task-a/album/image?id=${item.id}`);

  const pasted = await readTaskAlbumImage("task-a", page.items[1]!.id, world);
  expect(pasted?.media).toBe("image/png");
  expect(pasted?.data.equals(Buffer.from(OTHER_PNG, "base64"))).toBe(true);
  const read = await readTaskAlbumImage("task-a", page.items[0]!.id, world);
  expect(read?.data.equals(Buffer.from(PNG, "base64"))).toBe(true);
  /* Another task cannot reach a picture by an id its own album never gave. */
  expect(await readTaskAlbumImage("task-b", page.items[1]!.id, deps([task("task-b", [])]))).toBeNull();
});

test("Codex records: a viewed image, a data-URL part and a path in a tool call", async () => {
  const viewed = png(evidence, "viewed.png");
  const shot = png(evidence, "shot.png");
  const lines = [
    JSON.stringify({ timestamp: at(1), type: "response_item", payload: { type: "function_call", name: "view_image", arguments: JSON.stringify({ path: viewed }), call_id: "c1" } }),
    JSON.stringify({ timestamp: at(2), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${OTHER_PNG}` }] } }),
    JSON.stringify({ timestamp: at(3), type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: `chrome --headless --screenshot=${shot} http://127.0.0.1:1/` }), call_id: "c2" } }),
  ];
  const page = await readTaskAlbum("task-a", {}, deps([task("task-a", [transcript("codex", lines)])]));
  expect(page.items.map((item) => [item.via, item.name])).toEqual([["named", "shot.png"], ["pasted", null], ["read", "viewed.png"]]);
});

test("reading again indexes only what was appended, and a byte budget finishes over several reads", async () => {
  const first = png(evidence, "one.png");
  const second = png(evidence, "two.png");
  const file = transcript("t", [claudeSays(`first ${first}`, 1), claudeSays("x".repeat(4096), 2)]);
  const world = deps([task("task-a", [file])]);

  const partial = await readTaskAlbum("task-a", { budget: 100 }, world);
  expect(partial.indexing).toBe(true);
  const done = await readTaskAlbum("task-a", {}, world);
  expect(done.indexing).toBe(false);
  expect(done.items.map((item) => item.name)).toEqual(["one.png"]);

  /* The earlier lines are not read again: rewriting them in place (same
     length, same inode) is invisible, while the appended line is indexed. */
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, original.replace(`first ${first}`, `first ${first.replace(/one\.png$/, "xxx.png")}`) + claudeSays(`then ${second}`, 3) + "\n");
  const appended = await readTaskAlbum("task-a", {}, world);
  expect(appended.items.map((item) => item.name)).toEqual(["two.png", "one.png"]);
});

test("pages newest first and continues from the cursor", async () => {
  const lines = Array.from({ length: 5 }, (_, i) => claudeSays(`render ${png(evidence, `r${i}.png`)}`, i + 1));
  const world = deps([task("task-a", [transcript("t", lines)])]);
  const first = await readTaskAlbum("task-a", { limit: 2 }, world);
  expect(first.items.map((item) => item.name)).toEqual(["r4.png", "r3.png"]);
  expect(first.total).toBe(5);
  const second = await readTaskAlbum("task-a", { limit: 2, cursor: first.nextCursor }, world);
  expect(second.items.map((item) => item.name)).toEqual(["r2.png", "r1.png"]);
  const last = await readTaskAlbum("task-a", { limit: 2, cursor: second.nextCursor }, world);
  expect(last.items.map((item) => item.name)).toEqual(["r0.png"]);
  expect(last.nextCursor).toBeNull();
});

test("the new marker clears after the album is opened and returns for a newer picture", async () => {
  const file = transcript("t", [claudeSays(`render ${png(evidence, "a.png")}`, 1)]);
  const world = deps([task("task-a", [file])]);

  expect((await taskAlbumSummaries(["task-a"], world))["task-a"]).toEqual({ count: 1, newCount: 1, newestAt: Date.parse(at(1)) });
  expect((await readTaskAlbum("task-a", {}, world)).items[0]!.isNew).toBe(true);

  world.seen.markOpened("task-a", Date.parse(at(30)));
  expect((await taskAlbumSummaries(["task-a"], world))["task-a"]).toEqual({ count: 1, newCount: 0, newestAt: Date.parse(at(1)) });
  const opened = await readTaskAlbum("task-a", {}, world);
  expect(opened.newCount).toBe(0);
  expect(opened.items[0]!.isNew).toBe(false);

  fs.appendFileSync(file, claudeSays(`again ${png(evidence, "b.png")}`, 45) + "\n");
  expect((await taskAlbumSummaries(["task-a"], world))["task-a"]).toMatchObject({ count: 2, newCount: 1 });
  /* A late write from an older tab never moves the mark back. */
  expect(world.seen.markOpened("task-a", Date.parse(at(10)))).toBe(Date.parse(at(30)));
});

test("a picture indexed after the album was opened, older than the open, is still new on the next open", async () => {
  /* Two conversations; the budget of the first read covers only the first. */
  const early = transcript("early", [claudeSays(`render ${png(evidence, "early.png")}`, 20), claudeSays("x".repeat(4096), 21)]);
  const late = transcript("late", [claudeSays("y".repeat(4096), 22), claudeSays(`render ${png(evidence, "late.png")}`, 25)]);
  const world = deps([task("task-a", [early, late])]);
  world.seen.markOpened("task-a", Date.parse(at(10)));

  const opening = await readTaskAlbum("task-a", { budget: 4096 + 512 }, world);
  expect(opening.indexing).toBe(true);
  expect(opening.items.map((item) => item.name)).toEqual(["early.png"]);
  /* The album is opened at minute 40 and marks what it showed. */
  markTaskAlbumSeen("task-a", opening.items[0]!.ts, world, Date.parse(at(40)));

  const next = await readTaskAlbum("task-a", {}, world);
  expect(next.indexing).toBe(false);
  expect(next.items.map((item) => [item.name, item.isNew])).toEqual([["late.png", true], ["early.png", false]]);
  expect(next.newCount).toBe(1);

  /* An open album keeps judging against the mark it opened with. */
  const stillOpen = await readTaskAlbum("task-a", { since: Date.parse(at(10)) }, world);
  expect(stillOpen.items.map((item) => item.isNew)).toEqual([true, true]);
});

test("the seen mark is clamped to now, and a missing one falls back to it", () => {
  const world = deps([task("task-a", [])]);
  const now = Date.parse(at(30));
  expect(markTaskAlbumSeen("task-a", Date.parse(at(50)), world, now)).toBe(now);
  expect(markTaskAlbumSeen("task-b", "soon", world, now)).toBe(now);
  expect(markTaskAlbumSeen("task-c", undefined, world, now)).toBe(now);
});

test("two index passes at once over a Read split across a chunk index its picture once", async () => {
  const shot = png(evidence, "shot.png");
  const [use, result] = claudeRead("toolu_split", shot, 2);
  /* The padding puts the end of the Read's tool_use a few bytes before the
     1 MiB chunk boundary, so its tool_result is paired in the next chunk. */
  const chunk = 1024 * 1024;
  const padding = claudeSays("x".repeat(chunk - use!.length - 16 - claudeSays("", 1).length), 1);
  expect(padding.length + 1 + use!.length + 1).toBeLessThan(chunk);
  expect(padding.length + 1 + use!.length + 1).toBeGreaterThan(chunk - 32);
  const file = transcript("split", [padding, use!, result!]);

  const sequential = await indexTranscripts([file], 64 * chunk);
  expect(sequential.complete).toBe(true);
  const once = transcriptImages(file).map((image) => image.key);
  expect(once).toEqual([JSON.stringify([shot, createHash("sha256").update("image/png\0").update(PNG).digest("hex")])]);

  resetTranscriptIndex();
  const both = await Promise.all([indexTranscripts([file], 64 * chunk), indexTranscripts([file], 64 * chunk)]);
  expect(both.every((pass) => pass.complete)).toBe(true);
  expect(transcriptImages(file).map((image) => image.key)).toEqual(once);
});

test("an inline picture request reads no transcript bytes the album has not indexed", async () => {
  const lines = [JSON.stringify({ type: "user", timestamp: at(1), message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: OTHER_PNG } }] } })];
  const world = deps([task("task-a", [transcript("t", lines)])]);
  const id = (await readTaskAlbum("task-a", {}, world)).items[0]!.id;

  resetTranscriptIndex();
  expect(await readTaskAlbumImage("task-a", id, world)).toBeNull();
  const untouched = await readTaskAlbum("task-a", { budget: 0 }, world);
  expect(untouched.indexing).toBe(true);
  expect(untouched.items).toEqual([]);

  expect((await readTaskAlbum("task-a", {}, world)).items.map((item) => item.id)).toEqual([id]);
  expect((await readTaskAlbumImage("task-a", id, world))?.data.equals(Buffer.from(OTHER_PNG, "base64"))).toBe(true);
});

test("a small album's summary settles without waiting behind other work on the event loop", async () => {
  /* #2761: eight board views at once kept the server's event loop full, and
     every await of the index queued behind it; five tiny transcripts took ten
     seconds. A macrotask queued before the read must still be waiting when it
     settles, so the summary never waits on anything else the server is doing. */
  const named = png(evidence, "named.png");
  const read = png(home, "read.png");
  const files = [
    transcript("one", [claudeSays(`see ${named}`, 1)]),
    transcript("two", claudeRead("toolu_small", read, 2)),
    transcript("three", [claudeSays("nothing", 3)]),
    transcript("four", [claudeSays("nothing", 4)]),
    transcript("five", [claudeSays("nothing", 5)]),
  ];
  const world = deps([task("task-a", files)]);
  let other = false;
  setImmediate(() => { other = true; });
  const summaries = await taskAlbumSummaries(["task-a"], world);
  expect(other).toBe(false);
  expect(summaries["task-a"]).toMatchObject({ count: 2, newCount: 2, newestAt: Date.parse(at(2)) });
});

test("a long index pass lets other work run and still indexes a split Read once", async () => {
  const shot = png(evidence, "long.png");
  const [use, result] = claudeRead("toolu_long", shot, 2);
  const chunk = 1024 * 1024;
  const padding = claudeSays("x".repeat(chunk - use!.length - 16 - claudeSays("", 1).length), 1);
  const file = transcript("long", [padding, use!, result!, claudeSays("y".repeat(chunk), 3)]);
  /* Every look at the clock finds a slice used up, so the pass yields at
     each point it may. */
  const realNow = performance.now.bind(performance);
  let clock = realNow();
  performance.now = () => (clock += 30);
  let ran = 0;
  const tick = () => {
    ran += 1;
    if (ran < 1000) setImmediate(tick);
  };
  try {
    setImmediate(tick);
    const pass = await indexTranscripts([file], 64 * chunk);
    expect(pass.complete).toBe(true);
  } finally {
    performance.now = realNow;
    ran = 1000;
  }
  expect(ran).toBeGreaterThan(1);
  expect(transcriptImages(file).map((image) => image.key)).toEqual([JSON.stringify([shot, createHash("sha256").update("image/png\0").update(PNG).digest("hex")])]);
});

test("the album omits legacy hidden-source copies named by deleted aliases or hash paths", async () => {
  const legacy = legacyReportPictureFixture(path.join(home, "project"));
  const file = transcript("legacy-hidden", [claudeSays(`![alias](${legacy.alias}) ![copy](${legacy.copy})`, 1)]);
  const album = await readTaskAlbum("task-a", {}, deps([task("task-a", [file])]));
  expect(album.items).toEqual([]);
  expect(album.total).toBe(0);
});

test("album and finished copy keep distinct item bindings when an imageView reuses a reported path", async () => {
  const { keepReportPictures } = await import("@/lib/reportMedia/store");
  const { chatMention } = await import("@/lib/reportMedia/mention");
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  const { preserveDoneFrame, doneMediaGET } = await import("@/lib/done/media");
  const { NextRequest } = await import("next/server");
  const { MATERIAL_HEADER, confirmedPicture } = await import("@/lib/artifact/materialSource");
  const conversationId = "conversation_album";
  const file = png(evidence, "panel.png", false);
  const source = transcript("album-items", [
    JSON.stringify({ type: "response_item", timestamp: at(1), payload: { item: { type: "agentMessage", id: "first", text: "![tile](" + file + ")" } } }),
    JSON.stringify({ type: "response_item", timestamp: at(2), payload: { item: { type: "imageView", id: "second", path: file } } }),
  ]);
  const pipeline = { id: "ab12cd34", taskIds: ["task-a"], runs: [{ stageId: "design",
    attempts: [{ n: 1, conversationId, agentPath: source, flowId: null }] }] } as unknown as Pipeline;
  const world = deps([task("task-a", [])], [pipeline]);
  const keep = (id: string, n: number) => keepReportPictures([file], { mention: chatMention(conversationId, id),
    now: Date.parse(at(n)), laneFinishedAt: () => null, projectOf: () => "p" });
  await keep("first", 1);
  fs.writeFileSync(file, Buffer.from(OTHER_PNG, "base64"));
  await keep("second", 2);
  fs.unlinkSync(file);
  const album = await readTaskAlbum("task-a", {}, world);
  expect(album.items.map(item => new URL(item.src, "http://localhost").searchParams.get("mention")))
    .toEqual(["second", "first"].map(id => chatMention(conversationId, id)));
  expect(new Set(album.items.map(item => item.id)).size).toBe(2);
  const frame = await preserveDoneFrame("task:album", { src: album.items[0]!.src, before: album.items[1]!.src,
    caption: "Panel" }, copyDoneFrameSource, Date.parse(at(3)));
  expect(frame.unavailable).toBeUndefined();
  expect(frame.source).toEqual({ kind: "unknown" });
  expect(frame.beforeSource).toEqual({ kind: "unknown" });
  for (const [url, expected] of [[frame.src, OTHER_PNG], [frame.before!, PNG]] as const) {
    const req = new NextRequest("http://localhost" + url, { headers: { host: "localhost", [MATERIAL_HEADER]: "1" } });
    const answer = await doneMediaGET(req, "task:album", req.nextUrl.searchParams.get("media")!);
    const blob = await answer.blob();
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(Buffer.from(expected, "base64"));
    expect(await confirmedPicture(answer, blob)).toEqual({ source: { kind: "unknown" } });
  }
});

test("an old path-only reference cannot take B in the album or a completed frame", async () => {
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  const file = png(evidence, "legacy.png", false);
  const source = transcript("old", [claudeSays("![old](" + file + ")", 1)]);
  fs.writeFileSync(file, Buffer.from(OTHER_PNG, "base64"));
  const album = await readTaskAlbum("task-a", {}, deps([task("task-a", [source])]));
  expect(album.items).toEqual([]);
  for (const route of ["image", "artifact"]) {
    const url = "/api/" + route + "?path=" + encodeURIComponent(file);
    expect(await copyDoneFrameSource(url, home)).toBeNull();
    expect(await copyDoneFrameSource(url + "&live=1", home)).toBeNull();
  }
});

test("a Read cannot be replaced at the indexed offset or by a later Read at the same path", async () => {
  const file = png(evidence, "read.png", false);
  const input = transcript("read", claudeRead("read", file, 1));
  const world = deps([task("task-a", [input])]);
  const first = (await readTaskAlbum("task-a", {}, world)).items[0]!;
  const { albumImageId } = await import("./album");
  expect(await readTaskAlbumImage("task-a", albumImageId("f:" + file), world)).toBeNull();
  fs.writeFileSync(file, Buffer.from(OTHER_PNG, "base64"));
  expect((await readTaskAlbumImage("task-a", first.id, world))?.data).toEqual(Buffer.from(PNG, "base64"));
  fs.writeFileSync(input, fs.readFileSync(input, "utf8").replace(PNG, OTHER_PNG));
  expect(await readTaskAlbumImage("task-a", first.id, world)).toBeNull();
  resetTranscriptIndex();
  const second = (await readTaskAlbum("task-a", {}, world)).items[0]!;
  expect(second.id).not.toBe(first.id);
  expect(await readTaskAlbumImage("task-a", first.id, world)).toBeNull();
  expect((await readTaskAlbumImage("task-a", second.id, world))?.data).toEqual(Buffer.from(OTHER_PNG, "base64"));
});

test("album image and Done reject every extra selector before consulting the task", async () => {
  const { spyOn } = await import("bun:test");
  const { NextRequest } = await import("next/server");
  const { GET } = await import("@/app/api/tasks/[id]/album/image/route");
  const { doneFrameSource, prepareDoneFrameSource } = await import("@/lib/done/source");
  const production = await import("./world");
  const line = JSON.stringify({ type: "user", timestamp: at(1), message: { role: "user", content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
  ] } });
  const world = deps([task("task-a", [transcript("inline", [line])])]);
  const [tile] = (await readTaskAlbum("task-a", {}, world)).items;
  const lookup = spyOn(production, "productionAlbumDeps").mockReturnValue(world);
  const copy = doneFrameSource(production.productionAlbumDeps);
  const get = (src: string) => GET(new NextRequest("http://localhost" + src, { headers: { host: "localhost" } }),
    { params: Promise.resolve({ id: "task-a" }) });
  try {
    for (const suffix of ["&id=" + tile!.id, "&id=", "&media=x", "&mention=x", "&live=1", "&other=x"]) {
      expect((await get(tile!.src + suffix)).status).toBe(400);
      expect(await copy(tile!.src + suffix, home)).toBeNull();
    }
    for (const bad of [tile!.src + "&id=" + tile!.id, tile!.src + "&other=x",
      tile!.src.split("?")[0]!, tile!.src.replace("task-a", "%ZZ"), tile!.src.replace("task-a", "%E0%A4"),
      tile!.src + " ", tile!.src.replace("?", "??"), tile!.src.replace(tile!.id, "F".repeat(20))]) {
      expect(await prepareDoneFrameSource(bad)).toBe("invalid");
      expect(await copy(bad, home)).toBeNull();
    }
    expect(lookup).not.toHaveBeenCalled();
    const response = await get(tile!.src);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from(PNG, "base64"));
    expect((await copy(tile!.src, home))?.mime).toBe("image/png");
  } finally { lookup.mockRestore(); }
});

test("album page and summary consult the exact row before the shared file cache", async () => {
  const { keepReportPictures } = await import("@/lib/reportMedia/store");
  const { reportMediaRoot } = await import("@/lib/reportMedia/lookup");
  const left = png(evidence, "left.png"), right = png(evidence, "right.png");
  const world = deps([task("task-a", [transcript("pair", [claudeSays(left, 1), claudeSays(right, 2)])])]);
  await keepReportPictures([left, right], { now: Date.parse(at(1)), projectOf: () => "allowed", laneFinishedAt: () => null });
  fs.unlinkSync(left);
  fs.unlinkSync(right);
  expect((await readTaskAlbum("task-a", {}, world)).total).toBe(2);
  const index = path.join(reportMediaRoot(), "index.json");
  const rows = JSON.parse(fs.readFileSync(index, "utf8"));
  const row = rows.find((value: { path: string }) => value.path === left);
  row.hiddenPathPolicy = 1;
  delete row.source;
  fs.writeFileSync(index, JSON.stringify(rows));
  expect((await readTaskAlbum("task-a", {}, world)).items.map(item => item.name)).toEqual(["right.png"]);
  expect((await taskAlbumSummaries(["task-a"], world))["task-a"]?.count).toBe(1);
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  const url = (file: string) => "/api/artifact?" + new URLSearchParams({ path: file });
  expect(await copyDoneFrameSource(url(left), home)).toBeNull();
  expect((await copyDoneFrameSource(url(right), home))?.mime).toBe("image/png");
  row.hiddenPathPolicy = 2;
  row.project = "denied";
  fs.writeFileSync(index, JSON.stringify(rows));
  world.canReadFile = project => project === "allowed";
  expect((await readTaskAlbum("task-a", {}, world)).items.map(item => item.name)).toEqual(["right.png"]);
  // Done's production projection has no member session. Its authorization
  // is exercised through the saved queue and HTTP in taskAccess.fixture.ts.
  delete world.canReadFile;
  expect((await readTaskAlbum("task-a", {}, world)).total).toBe(2);
  expect((await copyDoneFrameSource(url(left), home))?.mime).toBe("image/png");
});

test.each(["copy", "proof"])("Done revalidates the selected row after %s independently of its neighbours", async boundary => {
  const { spyOn } = await import("bun:test");
  const { reportMediaRoot } = await import("@/lib/reportMedia/lookup");
  const { keepReportPictures } = await import("@/lib/reportMedia/store");
  const { stageMention } = await import("@/lib/reportMedia/mention");
  const { copyDoneFrameSource } = await import("@/lib/done/source");
  const copier = await import("@/lib/prototypeReview/copy");
  const proof = await import("@/lib/reportMedia/reading");
  const file = png(evidence, "target.png");
  const other = png(evidence, "neighbour.png");
  const mention = stageMention("fixture", 1);
  expect(await keepReportPictures([file], { mention, now: Date.parse(at(1)) })).toEqual([file]);
  const index = path.join(reportMediaRoot(), "index.json");
  const records = JSON.parse(fs.readFileSync(index, "utf8"));
  const src = "/api/image?" + new URLSearchParams({ path: file, mention });
  fs.unlinkSync(file);
  const replace = (rows: unknown[]) => {
    fs.writeFileSync(index + ".next", JSON.stringify(rows));
    fs.renameSync(index + ".next", index);
  };
  const copy = copier.copyMedia;
  const capture = proof.reportCapture;
  for (const change of [null, { project: "other" }, { hiddenPathPolicy: 1, source: undefined },
    { file: "a".repeat(64) + ".png" }, { bytes: 2 }, { stamp: "b".repeat(64) },
    { captureBinding: "c".repeat(64) }, { mention: "d".repeat(64) }, { taskPicture: true }]) {
    replace(records);
    let reached = false;
    const update = async () => {
      reached = true;
      if (change) replace(records.map((row: object) => ({ ...row, ...change })));
      else expect(await keepReportPictures([other], { now: Date.parse(at(2)) })).toEqual([other]);
    };
    const hook = boundary === "copy"
      ? spyOn(copier, "copyMedia").mockImplementation(async (...args) => {
        const saved = await copy(...args);
        await update();
        return saved;
      })
      : spyOn(proof, "reportCapture").mockImplementation(async (...args) => {
        const checked = await capture(...args);
        await update();
        return checked;
      });
    try {
      const result = await copyDoneFrameSource(src, home);
      expect(reached).toBe(true);
      if (change) expect(result).toBeNull();
      else expect(result?.mime).toBe("image/png");
    } finally { hook.mockRestore(); }
  }
});
