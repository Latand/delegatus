import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { decidePrototype } from "@/lib/prototypeReview/decision";
import { loadPrototypeTask, saveTasks } from "@/lib/tasks/store";
import { AT, PROJECT, SOURCE, TASK_ID, draftTask, draftWorld } from "./fixtures";
import { LIVE_LIMITS, livePrototypeSchema, type LiveInput } from "./input";
import { liveAssetPath, liveRoot, publishLivePrototype, readLiveMeta } from "./store";

const title = "Layout draft";
const asset = { path: "assets/app.js", text: "document.title = 'Draft';" };
const input = (key: string, content = "First", prototypeId?: string): LiveInput => ({
  clientRequestId: key, title, ...(prototypeId ? { prototypeId } : {}),
  files: [{ path: "index.html", text: `<h1>${content}</h1>` }, asset],
});
const target = { taskId: TASK_ID, project: PROJECT, source: SOURCE };
const publish = (value: LiveInput, now = AT) => publishLivePrototype(livePrototypeSchema.parse(value), target, () => {}, now);
const task = () => loadPrototypeTask(TASK_ID)!;
const directory = async (id: string) => path.join(await liveRoot(), id);

beforeEach(() => saveTasks([draftTask()]));
afterEach(async () => {
  await fs.rm(statePath("live-prototypes"), { force: true, recursive: true });
  await fs.rm(statePath("scratch"), { force: true, recursive: true });
});

test("copies folder inputs, hard-links unchanged assets and replays after source deletion", async () => {
  await fs.mkdir(statePath("scratch", "draft"), { recursive: true });
  const dir = await fs.realpath(statePath("scratch", "draft"));
  await fs.mkdir(path.join(dir, "assets"));
  await fs.writeFile(path.join(dir, asset.path), asset.text);
  await fs.writeFile(path.join(dir, "index.html"), '<script src="assets/app.js"></script>');
  const original = { clientRequestId: "folder", title, dir };
  const first = await publish(original);
  await fs.rm(dir, { recursive: true });
  expect(await publish(original)).toEqual(first);
  await expect(publish({ ...original, title: "Different" })).rejects.toThrow("another task or payload");
  const place = await directory(first.prototypeId);
  expect(await fs.readFile(liveAssetPath(place, 1, asset.path), "utf8")).toBe(asset.text);
  const second = await publish(input("changed", "Second", first.prototypeId));
  expect(second).toMatchObject({ reviewId: first.reviewId, revision: 2 });
  const held = await fs.stat(liveAssetPath(place, 1, asset.path));
  expect((await fs.stat(liveAssetPath(place, 2, asset.path))).ino).toBe(held.ino);
  expect(held.mode & 0o777).toBe(0o400);
  expect(await fs.readFile(liveAssetPath(place, 1, "index.html"), "utf8")).toContain("assets/app.js");
  expect(await publish(input("unchanged", "Second", first.prototypeId))).toMatchObject({ revision: 2, unchanged: true });
  expect(task().prototypeReviews).toHaveLength(1);
});

test("only a decision opens the next round and pins its immutable revision through eviction", async () => {
  const first = await publish(input("first"));
  const second = await publish(input("second", "Second", first.prototypeId));
  const decision = { kind: "operator-in-process", authorize: () => {} } as const;
  expect(decidePrototype(decision, TASK_ID, { reviewId: second.reviewId, chosen: [], reject: true, comment: "Change the layout." }, draftWorld())).toBe(true);
  for (let revision = 3; revision <= 9; revision++) {
    await publish(input(`revision-${revision}`, String(revision), first.prototypeId), AT + revision);
  }
  const rounds = task().prototypeReviews!;
  expect(rounds).toHaveLength(2);
  expect(rounds[0]).toMatchObject({ id: first.reviewId, live: { revision: 2 }, decision: { liveRevision: 2 } });
  expect(rounds[1]!.id).not.toBe(first.reviewId);
  expect(rounds[1]).toMatchObject({ live: { revision: 9 } });
  const place = await directory(first.prototypeId);
  expect((await readLiveMeta(place))?.revisions.map(item => item.revision)).toEqual([2, 5, 6, 7, 8, 9]);
  await expect(fs.stat(liveAssetPath(place, 1, "index.html"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(liveAssetPath(place, 2, "index.html"), "utf8")).toBe("<h1>Second</h1>");
});

test("lifetime eviction removes code and marks the task's rounds, including decided ones", async () => {
  const first = await publish(input("expired"));
  const doneAt = new Date(AT).toISOString();
  const nextTask = draftTask({ id: "another-draft" });
  saveTasks([{ ...task(), status: "done", doneAt }, nextTask]);
  const nextAt = AT + LIVE_LIMITS.lifetime;
  await publishLivePrototype(input("other"), { ...target, taskId: nextTask.id }, () => {}, nextAt);
  expect(task().prototypeReviews?.[0]?.mediaRemovedAt).toBe(new Date(nextAt).toISOString());
  await expect(fs.stat(await directory(first.prototypeId))).rejects.toMatchObject({ code: "ENOENT" });
});

test("a refusal after copying leaves no round or occupied revision number", async () => {
  const first = await publish(input("seed"));
  const updated = input("update", "Second", first.prototypeId);
  let checks = 0;
  await expect(publishLivePrototype(updated, target, () => {
    if (++checks === 2) throw new Error("authority revoked");
  }, AT)).rejects.toThrow("authority revoked");
  expect(task().prototypeReviews?.[0]?.live?.revision).toBe(1);
  await expect(fs.stat(liveAssetPath(await directory(first.prototypeId), 2, "index.html"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await publish(updated)).toMatchObject({ revision: 2, reviewId: first.reviewId });
});

test("an interrupted metadata finalization recovers the round and original receipt", async () => {
  const first = await publish(input("first"));
  decidePrototype({ kind: "operator-in-process", authorize: () => {} }, TASK_ID,
    { reviewId: first.reviewId, chosen: [1], comment: "" }, draftWorld());
  const second = input("after-decision", "Second", first.prototypeId);
  const rename = fs.rename.bind(fs);
  const cut = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (String(to).endsWith("/meta.json")) throw new Error("metadata write interrupted");
    return rename(from, to);
  });
  try { await expect(publish(second)).rejects.toThrow("metadata write interrupted"); }
  finally { cut.mockRestore(); }
  const rounds = task().prototypeReviews!;
  expect(rounds).toHaveLength(2);
  expect(await publish(second)).toMatchObject({ revision: 2, reviewId: rounds[1]!.id });
  expect(task().prototypeReviews).toHaveLength(2);
});

test("the quota refuses a new latest revision when no byte can be reclaimed", async () => {
  const savedLimit = LIVE_LIMITS.storeBytes;
  LIVE_LIMITS.storeBytes = 64;
  try {
    const first = await publish(input("quota"));
    // The second revision shares the script inode, so the two revisions fit.
    expect(await publish(input("shared", "Second", first.prototypeId))).toMatchObject({ revision: 2 });
    await expect(publish(input("does-not-fit", "x".repeat(100), first.prototypeId))).rejects.toThrow("store is full");
    expect(task().prototypeReviews?.[0]?.live?.revision).toBe(2);
  } finally { LIVE_LIMITS.storeBytes = savedLimit; }
});
