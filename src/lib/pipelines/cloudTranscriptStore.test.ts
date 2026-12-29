import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLOUD_TRANSCRIPT_LIMITS, cloudConversationFile, createCloudTranscriptStore, keptStretch, runCloudTranscriptRetention, type CloudPageToKeep, type CloudTranscriptLimits, type KeptConversation } from "./cloudTranscriptStore";
import type { CloudTranscriptStep } from "./cloudTranscriptContract";

/* The files alone: what a store wrote is read by another one that knows nothing
 * of the first, as the next Viewer does. */

const WHO = "a".repeat(64), KEY = { pipeline: "lane-1", stage: "build", attempt: 1, task: "cse_1", thread: "cse_1", turn: "t" };
let folder: string, said: string[];
beforeEach(() => { folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cloud-store-")), "cloud-conversations"); said = []; });
afterEach(() => { fs.rmSync(path.dirname(folder), { recursive: true, force: true }); });
let clock = 1_000_000;
const store = (over: { limits?: Partial<CloudTranscriptLimits>; owns?: () => boolean } = {}) => createCloudTranscriptStore({ directory: () => folder, owns: over.owns ?? (() => true), now: () => clock, limits: { ...CLOUD_TRANSCRIPT_LIMITS, ...over.limits }, log: message => said.push(message) });
type Store = ReturnType<typeof store>;
const file = (key = KEY) => path.join(folder, cloudConversationFile(key));
const step = (id: string | number, words = `words of ${id}`, open = false): CloudTranscriptStep => ({ id: String(id), kind: "step", lines: [words], ...(open ? { open: true } : {}) });
const steps = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => step(from + index));
const put = (s: Store, page: Partial<CloudPageToKeep>, key = KEY) => s.keep(key, { who: WHO, turn: s.begin(), after: null, steps: [], start: false, at: clock, ...page });
const shape = (kept: KeptConversation | null) => kept?.steps.map(({ step: { id }, edge }) => `${edge === "joined" ? "" : edge === "start" ? "^" : "?"}${id}`).join(" ");

test("pages join by the steps they share, a stretch nobody read is marked, and reading it takes the mark away", async () => {
  const s = store();
  await put(s, { steps: steps(4, 6), before: "c4" });
  await put(s, { steps: steps(5, 8), before: "c5" });
  expect(shape(await s.load(KEY))).toBe("?4 5 6 7 8");
  await put(s, { steps: steps(20, 21), before: "c20" });
  expect(shape(await s.load(KEY))).toBe("?4 5 6 7 8 ?20 21");
  await put(s, { after: "20", steps: steps(12, 19), before: "c12" });
  await put(s, { after: "12", steps: steps(7, 11), before: "c7" });
  await put(s, { after: "4", steps: steps(1, 3), start: true });
  const known = await s.load(KEY);
  expect(shape(known)).toBe(["^1", ...steps(2, 21).map(({ id }) => id)].join(" "));
  // Another process has only the file, and reads the same out of it.
  expect((await store().load(KEY))!.steps.map(({ p, step: held, edge }) => ({ p, held, edge }))).toEqual(known!.steps.map(({ p, step: held, edge }) => ({ p, held, edge })));
  expect(keptStretch(known!, null, 3).map(({ step: { id } }) => id)).toEqual(["19", "20", "21"]);
  expect(keptStretch(known!, "3", 100).map(({ step: { id } }) => id)).toEqual(["1", "2"]);
});

test("a command that ended is not put back to running, a step that came late finds its place, and nothing new writes nothing", async () => {
  const s = store();
  await put(s, { steps: [step(1), step("cmd", "running", true), step(3)], start: true });
  await put(s, { steps: [step("cmd", "ended"), step(3), step(4)], before: "c" });
  await put(s, { steps: [step("cmd", "running", true), step("late"), step(3), step(4)], before: "c" });
  const kept = await store().load(KEY), size = fs.statSync(file()).size;
  expect(shape(kept)).toBe("^1 cmd late 3 4");
  expect(kept!.steps[1]!.step).toEqual(step("cmd", "ended"));
  for (let times = 0; times < 20; times++) { clock += 5_000; await put(s, { steps: [step(3), step(4)], before: `sealed-${times}` }); }
  // Only the time of the answer, once a minute.
  expect(fs.statSync(file()).size - size).toBeLessThan(60);
  expect((await store().load(KEY))!.at).toBeGreaterThan(clock - 60_000);
});

test("several steps that came late are never half there without a mark, wherever the write was cut off", async () => {
  const s = store();
  await put(s, { steps: [step(1), step(5)], start: true });
  const before = fs.statSync(file()).size;
  await put(s, { steps: steps(1, 5), start: true });
  const whole = fs.readFileSync(file()), seen = new Set<string>();
  expect(shape(await store().load(KEY))).toBe("^1 2 3 4 5");
  for (let at = before; at < whole.length; at++) { fs.writeFileSync(file(), whole.subarray(0, at)); seen.add(shape(await store().load(KEY))!); }
  expect([...seen]).toEqual(["^1 5", "^1 ?5", "^1 2 ?5", "^1 2 3 ?5", "^1 2 3 4 ?5", "^1 2 3 4 5"]);
});

test("a newest page asked for before one that is stored is not stored, and neither is a page whose end is not here", async () => {
  const s = store(), early = s.begin(), late = s.begin();
  expect(await put(s, { turn: late, steps: steps(1, 9), start: true })).toBe("stored");
  expect(await put(s, { turn: early, steps: steps(1, 7), start: true })).toBe("stale");
  expect(await put(s, { after: "77", steps: steps(70, 76) })).toBe("detached");
  expect(await put(s, { who: "b".repeat(64), steps: steps(10, 11) })).toBe("off");
  expect(shape(await store().load(KEY))).toBe("^1 2 3 4 5 6 7 8 9");
});

/** A session that grows, read by windows in any order, against what the file says of it. */
function random(seed: number) { let state = seed; return (below: number) => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state % below; }; }
/** Order, no doubles, and every place where steps are missing marked. */
function faults(kept: KeptConversation, last: number): string[] {
  return kept.steps.flatMap(({ step: { id }, edge }, index) => {
    const previous = kept.steps[index - 1], n = Number(id);
    return [...(n < 1 || n > last || previous && Number(previous.step.id) >= n ? [`order at ${id}`] : []), ...(edge === "joined" && Number(previous?.step.id) !== n - 1 ? [`unmarked gap before ${id}`] : []), ...(edge === "start" && n !== 1 ? [`false start ${id}`] : [])];
  });
}
async function session(seed: number, s: Store, turns: number): Promise<number> {
  const pick = random(seed);
  let last = 1 + pick(40);
  for (let turn = 0; turn < turns; turn++) {
    if (pick(2)) last += pick(60);
    const kept = await s.load(KEY), unread = kept?.steps.filter(({ edge }) => edge === "unread") ?? [], limit = 1 + pick(30);
    const from = unread.length && pick(3) ? unread[pick(unread.length)]! : null;
    const end = from ? Number(from.step.id) - 1 : last, begin = Math.max(1, end - limit + 1);
    await put(s, { after: from?.step.id ?? null, steps: steps(begin, end), start: begin === 1, ...(begin === 1 ? {} : { before: `c${begin}` }) });
  }
  return last;
}

test("whatever order windows read a growing session in, its steps stand once, in order, with every gap marked", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    fs.rmSync(folder, { recursive: true, force: true });
    const s = store(), last = await session(seed, s, 25);
    expect({ seed, faults: faults((await store().load(KEY))!, last) }).toEqual({ seed, faults: [] });
  }
}, 30_000);

test("a file cut off at any byte says nothing false, and the next write goes on from its last whole line", async () => {
  const last = await session(7, store(), 25), whole = fs.readFileSync(file()), pick = random(11);
  const cuts = Array.from({ length: 150 }, () => pick(whole.length));
  for (const at of cuts) {
    fs.writeFileSync(file(), whole.subarray(0, at));
    const s = store(), kept = await s.load(KEY);
    if (kept) expect({ at, faults: faults(kept, last) }).toEqual({ at, faults: [] });
    expect(await put(s, { steps: steps(last, last + 2), before: "c" })).toBe("stored");
    const after = await store().load(KEY);
    expect({ at, faults: faults(after!, last + 2), newest: after!.steps.at(-1)!.step.id }).toEqual({ at, faults: [], newest: String(last + 2) });
  }
}, 30_000);

test.each([
  ["a line that is no JSON", (lines: string[]) => lines.with(3, "{\"p\":1,")],
  ["a step without its lines", (lines: string[]) => lines.with(3, "{\"p\":1,\"step\":{\"id\":\"x\",\"kind\":\"step\"},\"edge\":\"joined\"}")],
  ["an edge of a step that is not there", (lines: string[]) => lines.with(3, "{\"id\":\"nobody\",\"edge\":\"joined\"}")],
  ["a head of another kind", (lines: string[]) => lines.with(0, "{\"v\":2,\"who\":\"x\"}")],
  ["an empty line", (lines: string[]) => lines.with(3, "")],
])("%s costs that attempt its own steps and no other attempt anything", async (_name, damage) => {
  const other = { ...KEY, attempt: 2 }, s = store();
  for (const key of [KEY, other]) await put(s, { steps: steps(1, 9), start: true }, key);
  fs.writeFileSync(file(), damage(fs.readFileSync(file(), "utf8").split("\n")).join("\n"));
  const next = store();
  expect(await next.load(KEY)).toBeNull();
  expect(fs.existsSync(file())).toBe(false);
  expect((await next.load(other))!.steps).toHaveLength(9);
  expect(await put(next, { steps: steps(8, 12), before: "c" })).toBe("stored");
  expect(shape(await store().load(KEY))).toBe("?8 9 10 11 12");
  // The log names the kind of trouble and no path, id or step.
  expect(said).toEqual(["[cloud conversations] could not be read: damaged file discarded"]);
});

test("a file of a newer format is never opened, a link is not followed, and a folder that is no folder stops nothing", async () => {
  const s = store();
  await put(s, { steps: steps(1, 2), start: true });
  const newer = file().replace(".v1.", ".v2."), outside = path.join(path.dirname(folder), "outside.jsonl");
  fs.writeFileSync(newer, "not ours");
  fs.renameSync(file(), outside); fs.symlinkSync(outside, file());
  expect(await store().load(KEY)).toBeNull();
  expect([fs.readFileSync(newer, "utf8"), fs.readFileSync(outside, "utf8").split("\n").length]).toEqual(["not ours", 5]);
  fs.rmSync(folder, { recursive: true }); fs.writeFileSync(folder, "a file");
  const blocked = store();
  expect(await blocked.load(KEY)).toBeNull();
  expect(await put(blocked, { steps: steps(1, 2) })).toBe("off");
  expect(await blocked.mark(KEY)).toBeNull();
});

test("a write the disk refuses leaves the file as it was and is not remembered as kept", async () => {
  const s = store();
  await put(s, { steps: steps(1, 5), start: true });
  const before = fs.readFileSync(file(), "utf8"), probe = await fs.promises.open(file(), "r"), handles = Object.getPrototypeOf(probe) as { appendFile: (text: string) => Promise<void> };
  await probe.close();
  const { appendFile } = handles;
  // Half of it reaches the disk before there is no room left.
  handles.appendFile = async function (this: unknown, text: string) { await appendFile.call(this, text.slice(0, text.length / 2)); throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
  try { expect(await put(s, { steps: steps(4, 9), before: "c" })).toBe("off"); } finally { handles.appendFile = appendFile; }
  expect(fs.readFileSync(file(), "utf8")).toBe(before);
  expect(shape(await s.load(KEY))).toBe("^1 2 3 4 5");
  expect(said).toEqual(["[cloud conversations] could not be written: ENOSPC"]);
  expect(await put(s, { steps: steps(4, 9), before: "c" })).toBe("stored");
});

test("folder and files are the owner's alone, and only the Viewer that owns traffic writes", async () => {
  expect(await put(store({ owns: () => false }), { steps: steps(1, 2), start: true })).toBe("off");
  expect(fs.existsSync(folder)).toBe(false);
  fs.mkdirSync(folder, { recursive: true, mode: 0o755 });
  await put(store(), { steps: steps(1, 2), start: true });
  expect([fs.statSync(folder).mode & 0o777, fs.statSync(file()).mode & 0o777]).toEqual([0o700, 0o600]);
  expect(path.basename(file())).toMatch(/^[a-f0-9]{64}\.v1\.jsonl$/);
  // What the present Viewer added is seen by one that had the attempt in memory.
  const waiting = store({ owns: () => false });
  expect(shape(await waiting.load(KEY))).toBe("^1 2");
  await put(store(), { steps: steps(2, 3), before: "c" });
  expect(shape(await waiting.load(KEY))).toBe("^1 2 3");
});

test("a running stage past its limit lets the oldest steps go, back to one the provider continues from, and a page further back is not kept", async () => {
  const s = store({ limits: { attemptBytes: 40_000 } }), big = (n: number) => step(n, "w".repeat(900));
  for (let n = 1; n <= 200; n += 5) await put(s, { steps: Array.from({ length: 10 }, (_, index) => big(n + index)), ...(n === 1 ? { start: true } : { before: `c${n}` }) });
  const kept = (await store().load(KEY))!;
  expect(fs.statSync(file()).size).toBeLessThanOrEqual(40_000);
  expect(kept.steps.at(-1)!.step.id).toBe("205");
  expect(kept.steps[0]).toMatchObject({ edge: "unread", before: expect.stringMatching(/^c\d+$/) });
  expect(faults(kept, 205)).toEqual([]);
  expect(await put(s, { after: kept.steps[0]!.step.id, steps: Array.from({ length: 30 }, (_, index) => big(Number(kept.steps[0]!.step.id) - 30 + index)), before: "c" })).toBe("full");
  expect(faults((await store().load(KEY))!, 205)).toEqual([]);
});

test("past the total the oldest attempts go at once, without the maintenance pass", async () => {
  const s = store({ limits: { totalBytes: 60_000 } }), keys = Array.from({ length: 12 }, (_, attempt) => ({ ...KEY, attempt }));
  clock = Date.now() + 3_600_000;
  for (const [index, key] of keys.entries()) {
    await put(s, { steps: [step(1, "w".repeat(9_000))], start: true }, key);
    fs.utimesSync(file(key), new Date(clock / 1), new Date(1_700_000_000_000 + index * 1_000));
  }
  clock = 1_000_000;
  const left = keys.map(key => fs.existsSync(file(key)));
  expect(left.lastIndexOf(false)).toBeLessThan(left.indexOf(true));
  expect(fs.readdirSync(folder).reduce((total, name) => total + fs.statSync(path.join(folder, name)).size, 0)).toBeLessThanOrEqual(60_000);
  expect((await s.load(keys.at(-1)!))!.steps).toHaveLength(1);
});

test("the maintenance pass removes what nobody wrote for thirty days, then the oldest beyond the total", async () => {
  const s = store(), keys = [1, 2, 3, 4].map(attempt => ({ ...KEY, attempt })), day = 86_400_000, now = Date.now();
  for (const [index, key] of keys.entries()) { await put(s, { steps: [step(1, "w".repeat(1_000))], start: true }, key); const at = new Date(now - [31, 20, 10, 1][index]! * day); fs.utimesSync(file(key), at, at); }
  const left = () => keys.map(key => fs.existsSync(file(key)));
  runCloudTranscriptRetention(folder, "dry-run", now + 60_000, now);
  expect(left()).toEqual([true, true, true, true]);
  runCloudTranscriptRetention(folder, "on", now + 60_000, now);
  expect(left()).toEqual([false, true, true, true]);
  runCloudTranscriptRetention(folder, "on", now + 60_000, now, { maxAgeMs: 30 * day, totalBytes: 2_500 });
  expect(left()).toEqual([false, false, true, true]);
  expect(await s.load(keys[1]!)).toBeNull();
});

test("memory holds what was used last, and the end of a file answers whether it was collected", async () => {
  const s = store({ limits: { memoryBytes: 25_000 } }), keys = [1, 2, 3, 4].map(attempt => ({ ...KEY, attempt }));
  for (const key of keys) await put(s, { steps: [step(1, "w".repeat(9_000))], start: true }, key);
  for (const key of keys) expect((await s.load(key))!.steps).toHaveLength(1);
  expect(await s.mark(KEY)).toBeNull();
  expect(await s.collected(KEY, { at: 7, polls: 3, end: "known" })).toBe(true);
  expect(await store().mark(KEY)).toEqual({ at: 7, polls: 3, end: "known", steps: 1 });
  expect((await store().load(KEY))!.collected).toEqual({ at: 7, polls: 3, end: "known", steps: 1 });
  expect(await s.collected({ ...KEY, attempt: 9 }, { at: 7, polls: 3, end: "known" })).toBe(false);
  await s.claim(KEY, "b".repeat(64));
  expect(await store().load(KEY)).toMatchObject({ who: "b".repeat(64), steps: [], collected: null });
});

test("a page with something new brings its own way back to a step that had an older one", async () => {
  const s = store();
  await put(s, { steps: steps(4, 6), before: "old" });
  await put(s, { steps: steps(4, 7), before: "new" });
  expect((await store().load(KEY))!.steps[0]).toMatchObject({ edge: "unread", before: "new" });
});
