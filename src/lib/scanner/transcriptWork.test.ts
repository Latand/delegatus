import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FileEntry } from "@/lib/types";
import { attemptWork } from "@/lib/board/attemptWork";
import { TRANSCRIPT_WORK_MAX_BYTES, TRANSCRIPT_WORK_CACHE_ENTRIES, rootVerdict, setTranscriptWorkCacheBoundForTests, transcriptWork, transcriptWorkCachedPaths, transcriptWorkForIdentities, transcriptWorkRead, type WorkRoot, type WorkSources } from "./transcriptWork";

let directory = "";
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-work-")); });
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 21, 9, 0) + minutes * 60_000).toISOString();
const user = (minutes: number, text = "go") => JSON.stringify({ type: "user", timestamp: at(minutes), message: { role: "user", content: text } });
const done = (minutes: number) => JSON.stringify({ type: "assistant", timestamp: at(minutes), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });
const tool = (minutes: number) => JSON.stringify({ type: "assistant", timestamp: at(minutes), message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] } });

function transcript(name: string, lines: string[], root: FileEntry["root"] = "claude-projects"): Pick<FileEntry, "path" | "root" | "size" | "mtime"> {
  const file = path.join(directory, name);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  const stat = fs.statSync(file);
  return { path: file, root, size: stat.size, mtime: stat.mtimeMs / 1000 };
}

test("a transcript read through yields one window per turn, with the gaps between turns left out", async () => {
  const entry = transcript("a.jsonl", [user(0), tool(5), done(20), user(600, "next"), tool(601), done(610), user(1500, "again"), tool(1503)]);
  const result = await transcriptWork(entry);
  const ms = (minutes: number) => Date.parse(at(minutes));
  expect(result).toEqual({ windows: [[ms(0), ms(20)], [ms(600), ms(610)], [ms(1500), null]], lastRecordAt: ms(1503), complete: true });
});

test("a long record, a torn line and blank lines are skipped without losing the turns around them", async () => {
  const huge = JSON.stringify({ type: "user", timestamp: at(30), message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(9 * 1024 * 1024) }] } });
  const entry = transcript("b.jsonl", [user(0), "", "{not json", huge, done(40)]);
  const result = await transcriptWork(entry);
  expect(result.complete).toBe(true);
  expect(result.windows).toEqual([[Date.parse(at(0)), Date.parse(at(40))]]);
});

test("a Codex transcript uses its own turn records", async () => {
  const stamp = (minutes: number, payload: Record<string, unknown>) => JSON.stringify({ timestamp: at(minutes), type: "event_msg", payload });
  const entry = transcript("c.jsonl", [stamp(0, { type: "user_message", message: "build" }), stamp(12, { type: "task_complete" })], "codex-sessions");
  expect((await transcriptWork(entry)).windows).toEqual([[Date.parse(at(0)), Date.parse(at(12))]]);
});

test("a transcript that changed since the scan, vanished or is too large is unread, never partial", async () => {
  const entry = transcript("d.jsonl", [user(0), done(5)]);
  expect((await transcriptWork({ ...entry, size: entry.size + 10 })).complete).toBe(false);
  expect((await transcriptWork({ ...entry, path: path.join(directory, "missing.jsonl") })).complete).toBe(false);
  expect((await transcriptWork({ ...entry, size: TRANSCRIPT_WORK_MAX_BYTES + 1 })).complete).toBe(false);
  expect((await transcriptWork({ ...entry, root: "other" as FileEntry["root"] })).complete).toBe(false);
});

test("a transcript that did not move is read once, and one that grew is read again", async () => {
  const entry = transcript("e.jsonl", [user(0), done(5)]);
  const first = await transcriptWork(entry);
  expect(await transcriptWork(entry)).toBe(first);
  const grown = transcript("e.jsonl", [user(0), done(5), user(50), done(60)]);
  expect((await transcriptWork(grown)).windows).toHaveLength(2);
});

test("a transcript that grew after the scan is read to the size it has now, and cached under that size", async () => {
  const entry = transcript("f.jsonl", [user(0), done(5)]);
  fs.appendFileSync(entry.path, [user(50), tool(52), done(60)].join("\n") + "\n");
  const ms = (minutes: number) => Date.parse(at(minutes));
  const grown = await transcriptWork(entry);
  expect(grown).toEqual({ windows: [[ms(0), ms(5)], [ms(50), ms(60)]], lastRecordAt: ms(60), complete: true });
  // The same stale scan entry asked again finds the cached read of the observed size, not a new one.
  expect(await transcriptWork(entry)).toBe(grown);
  fs.appendFileSync(entry.path, [user(90), done(95)].join("\n") + "\n");
  expect((await transcriptWork(entry)).windows).toHaveLength(3);
});

const ms = (minutes: number) => Date.parse(at(minutes));

/** Sources over fixture files: `known` maps an identity to its transcript paths, `roots` are the conversation roots. */
function sources(known: Record<string, string[]>, roots: Array<readonly [WorkRoot, string]> = [["claude-projects", directory]]): WorkSources {
  return { paths: identity => known[identity] ?? null, rootOf: candidate => rootVerdict(candidate, roots) };
}

test("an identity resolves through the registry's paths, with no scan snapshot anywhere, and a path names itself", async () => {
  const mine = transcript("mine.jsonl", [user(0), done(7)]);
  const answer = await transcriptWorkForIdentities(["conversation_mine", mine.path, "conversation_unknown"], sources({ conversation_mine: [mine.path], [mine.path]: [mine.path] }));
  expect(answer["conversation_mine"]?.windows).toEqual([[ms(0), ms(7)]]);
  expect(answer["conversation_mine"]?.complete).toBe(true);
  expect(answer[mine.path]).toBe(answer["conversation_mine"]);
  expect(answer["conversation_unknown"]).toBeNull();
});

test("an identity the caller may not read answers null, as one that does not exist", async () => {
  const hidden = transcript("hidden.jsonl", [user(0), done(9)]);
  const mine = transcript("visible.jsonl", [user(0), done(3)]);
  const answer = await transcriptWorkForIdentities(["conversation_hidden", "conversation_mine"], sources({ conversation_hidden: [hidden.path], conversation_mine: [mine.path] }),
    identity => identity === "conversation_mine");
  expect(answer["conversation_hidden"]).toBeNull();
  expect(answer["conversation_mine"]?.complete).toBe(true);
});

test("a path outside every conversation root, a ../ path and a symlink inside a root that points out of it answer null", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-work-outside-"));
  try {
    const root = path.join(directory, "projects");
    fs.mkdirSync(root);
    const stray = path.join(outside, "stray.jsonl");
    fs.writeFileSync(stray, [user(0), done(5)].join("\n") + "\n");
    const inside = path.join(root, "inside.jsonl");
    fs.writeFileSync(inside, [user(0), done(5)].join("\n") + "\n");
    const link = path.join(root, "link.jsonl");
    fs.symlinkSync(stray, link);
    const dotted = `${root}${path.sep}..${path.sep}..${path.sep}${path.basename(outside)}${path.sep}stray.jsonl`;
    const notTranscript = path.join(root, "notes.txt");
    fs.writeFileSync(notTranscript, "plain");
    const known = Object.fromEntries([stray, link, dotted, inside, notTranscript, "/proc/self/environ"].map(item => [item, [item]]));
    const answer = await transcriptWorkForIdentities(Object.keys(known), sources(known, [["claude-projects", root]]));
    expect(answer[inside]?.windows).toEqual([[ms(0), ms(5)]]);
    for (const refused of [stray, link, dotted, notTranscript, "/proc/self/environ"]) expect(answer[refused]).toBeNull();
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

test("a Codex root labels its transcripts for the Codex turn rules", async () => {
  const codex = path.join(directory, "codex");
  fs.mkdirSync(codex);
  const file = path.join(codex, "rollout.jsonl");
  const stamp = (minutes: number, payload: Record<string, unknown>) => JSON.stringify({ timestamp: at(minutes), type: "event_msg", payload });
  fs.writeFileSync(file, [stamp(0, { type: "user_message", message: "build" }), stamp(12, { type: "task_complete" })].join("\n") + "\n");
  const answer = await transcriptWorkForIdentities([file], sources({ [file]: [file] }, [["codex-sessions", codex]]));
  expect(answer[file]?.windows).toEqual([[ms(0), ms(12)]]);
});

const generation = (name: string, lines: string[]): string => transcript(name, lines).path;

test("distinct turns of two generations are both counted, whichever order the registry lists them", async () => {
  const predecessor = generation("p.jsonl", [user(0), tool(30), done(60)]);
  const successor = generation("s.jsonl", [user(70), tool(100), done(130)]);
  for (const paths of [[successor, predecessor], [predecessor, successor]]) {
    const answer = await transcriptWorkForIdentities(["conversation_moved", predecessor, successor], sources({ conversation_moved: paths, [predecessor]: paths, [successor]: paths }));
    const work = answer["conversation_moved"]!;
    expect(answer[predecessor]).toBe(work);
    expect(answer[successor]).toBe(work);
    expect(work.windows).toEqual([[ms(0), ms(60)], [ms(70), ms(130)]]);
    expect(work.lastRecordAt).toBe(ms(130));
  }
  const work = (await transcriptWorkForIdentities(["conversation_moved"], sources({ conversation_moved: [predecessor, successor] })))["conversation_moved"]!;
  expect(attemptWork({ startedAtMs: ms(0), endAtMs: ms(140), live: false }, work, ms(200))).toEqual({ kind: "known", ms: 2 * 3_600_000 });
});

test("a successor that copies the predecessor's records with their timestamps counts them once", async () => {
  const history = [user(0), tool(30), done(60)];
  const predecessor = generation("c-old.jsonl", history);
  const successor = generation("c-new.jsonl", [...history, user(70), done(90)]);
  const work = (await transcriptWorkForIdentities(["conversation_moved"], sources({ conversation_moved: [predecessor, successor] })))["conversation_moved"]!;
  expect(work.windows).toEqual([[ms(0), ms(60)], [ms(70), ms(90)]]);
});

test("a predecessor turn left open ends at its own last record, while the newest generation may still be open", async () => {
  const predecessor = generation("o-old.jsonl", [user(0), tool(20)]);
  const successor = generation("o-new.jsonl", [user(50), tool(55)]);
  const work = (await transcriptWorkForIdentities(["conversation_moved"], sources({ conversation_moved: [predecessor, successor] })))["conversation_moved"]!;
  expect(work.windows).toEqual([[ms(0), ms(20)], [ms(50), null]]);
});

test("a generation that cannot be read leaves the conversation unread, and the others of the request are still answered", async () => {
  const vanished = generation("v-old.jsonl", [user(0), done(60)]);
  const successor = generation("v-new.jsonl", [user(70), done(130)]);
  const fine = generation("fine.jsonl", [user(0), done(4)]);
  fs.rmSync(vanished);
  const answer = await transcriptWorkForIdentities(["conversation_moved", "conversation_fine"], sources({ conversation_moved: [vanished, successor], conversation_fine: [fine] }));
  expect(answer["conversation_moved"]).toEqual({ windows: [], lastRecordAt: null, complete: false });
  expect(answer["conversation_fine"]?.windows).toEqual([[ms(0), ms(4)]]);
});

test("a read that throws for one identity is unread for that identity, never a failed request", async () => {
  const fine = generation("t-fine.jsonl", [user(0), done(4)]);
  const throwing: WorkSources = { paths: identity => { if (identity === "conversation_boom") throw new Error("registry unreadable"); return [fine]; }, rootOf: candidate => rootVerdict(candidate, [["claude-projects", directory]]) };
  const answer = await transcriptWorkForIdentities(["conversation_boom", "conversation_fine"], throwing);
  expect(answer["conversation_boom"]?.complete).toBe(false);
  expect(answer["conversation_fine"]?.complete).toBe(true);
});

test("a transcript that only grew is resumed: the re-ask parses the appended bytes and equals a full read", async () => {
  const entry = transcript("g.jsonl", [user(0), tool(3), done(5), user(50), tool(51)]);
  const first = await transcriptWork(entry);
  expect(first.windows).toEqual([[ms(0), ms(5)], [ms(50), null]]);
  const before = transcriptWorkRead.bytes;
  const appended = [tool(55), done(60), user(90), tool(91)].join("\n") + "\n";
  fs.appendFileSync(entry.path, appended);
  const resumed = await transcriptWork(entry);
  expect(transcriptWorkRead.bytes - before).toBe(Buffer.byteLength(appended));
  expect(resumed.windows).toEqual([[ms(0), ms(5)], [ms(50), ms(60)], [ms(90), null]]);
  // The same file read cold, from another path, gives the same windows.
  const cold = transcript("g-cold.jsonl", fs.readFileSync(entry.path, "utf8").trimEnd().split("\n"));
  expect(resumed).toEqual(await transcriptWork(cold));
});

test("a last line still being written counts toward the answer and is parsed whole once it completes", async () => {
  const entry = transcript("h.jsonl", [user(0)]);
  const finished = done(10);
  fs.appendFileSync(entry.path, finished.slice(0, 20));
  expect((await transcriptWork(entry)).windows).toEqual([[ms(0), null]]);
  fs.appendFileSync(entry.path, finished.slice(20));
  expect((await transcriptWork(entry)).windows).toEqual([[ms(0), ms(10)]]);
  fs.appendFileSync(entry.path, "\n" + user(20) + "\n");
  expect((await transcriptWork(entry)).windows).toEqual([[ms(0), ms(10)], [ms(20), null]]);
  // An unterminated final record is not committed: dropping it again changes nothing for the next resume.
  fs.appendFileSync(entry.path, done(25));
  expect((await transcriptWork(entry)).windows).toEqual([[ms(0), ms(10)], [ms(20), ms(25)]]);
  fs.appendFileSync(entry.path, "\n");
  expect((await transcriptWork(entry)).windows).toEqual([[ms(0), ms(10)], [ms(20), ms(25)]]);
});

test("a file rewritten in place under a longer size is read from its start, not resumed", async () => {
  const entry = transcript("r.jsonl", [user(0), tool(3), done(5)]);
  await transcriptWork(entry);
  fs.writeFileSync(entry.path, [user(400, "a much longer prompt that changes the bytes before the old end"), tool(402), done(410), user(500), done(505)].join("\n") + "\n");
  expect((await transcriptWork(entry)).windows).toEqual([[ms(400), ms(410)], [ms(500), ms(505)]]);
});

test("a long record that straddles a resume point is still skipped whole", async () => {
  const entry = transcript("l.jsonl", [user(0), done(5)]);
  await transcriptWork(entry);
  const huge = JSON.stringify({ type: "user", timestamp: at(30), message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(9 * 1024 * 1024) }] } });
  fs.appendFileSync(entry.path, huge.slice(0, 5 * 1024 * 1024));
  await transcriptWork(entry);
  fs.appendFileSync(entry.path, huge.slice(5 * 1024 * 1024) + "\n" + [user(40), done(45)].join("\n") + "\n");
  expect((await transcriptWork(entry)).windows).toEqual([[ms(0), ms(5)], [ms(40), ms(45)]]);
});

test("concurrent asks for one file share one read", async () => {
  const entry = transcript("k.jsonl", [user(0), tool(3), done(5)]);
  const before = transcriptWorkRead.bytes;
  const [first, second] = await Promise.all([transcriptWork(entry), transcriptWork(entry)]);
  expect(second).toBe(first);
  expect(transcriptWorkRead.bytes - before).toBe(entry.size);
});

test("a second ask of an unchanged file parses no bytes; a file replaced under a new inode is read from its start", async () => {
  const entry = transcript("m.jsonl", [user(0), tool(3), done(5)]);
  const first = await transcriptWork(entry);
  const before = transcriptWorkRead.bytes;
  expect(await transcriptWork(entry)).toBe(first);
  expect(transcriptWorkRead.bytes - before).toBe(0);
  // The same size and a different file: a new inode, so nothing of the old read is trusted.
  const replacement = [user(200), tool(203), done(205)].join("\n") + "\n";
  expect(Buffer.byteLength(replacement)).toBe(entry.size);
  const original = fs.statSync(entry.path).ino;
  // Written beside the old file while that one still exists, then renamed over it, so the inode is new on every filesystem:
  // a remove before the write lets a filesystem hand the freed inode straight back within one timestamp tick.
  fs.writeFileSync(`${entry.path}.next`, replacement);
  fs.renameSync(`${entry.path}.next`, entry.path);
  expect(fs.statSync(entry.path).ino).not.toBe(original);
  const stat = fs.statSync(entry.path);
  const replaced = await transcriptWork({ ...entry, mtime: stat.mtimeMs / 1000 });
  expect(replaced.windows).toEqual([[ms(200), ms(205)]]);
  expect(transcriptWorkRead.bytes - before).toBe(entry.size);
});

test("the cache is bounded at 512 entries and drops the least recently used first: a hit keeps an entry, the oldest untouched one goes", async () => {
  expect(TRANSCRIPT_WORK_CACHE_ENTRIES).toBe(512);
  setTranscriptWorkCacheBoundForTests(3);
  try {
    const entries = ["a", "b", "c"].map(name => transcript(`lru-${name}.jsonl`, [user(0), done(5)]));
    for (const entry of entries) await transcriptWork(entry);
    const held = () => transcriptWorkCachedPaths().filter(held => entries.some(entry => entry.path === held)).map(held => path.basename(held));
    expect(held()).toEqual(["lru-a.jsonl", "lru-b.jsonl", "lru-c.jsonl"]);
    // A hit on "a" makes it the newest; the fourth file then evicts "b", the oldest one nobody touched.
    await transcriptWork(entries[0]!);
    const fourth = transcript("lru-d.jsonl", [user(0), done(5)]);
    await transcriptWork(fourth);
    expect(held()).toEqual(["lru-c.jsonl", "lru-a.jsonl"]);
    expect(transcriptWorkCachedPaths().length).toBeLessThanOrEqual(3);
    // The evicted file is parsed again; the kept one is not.
    const before = transcriptWorkRead.bytes;
    await transcriptWork(entries[0]!);
    expect(transcriptWorkRead.bytes - before).toBe(0);
    await transcriptWork(entries[1]!);
    expect(transcriptWorkRead.bytes - before).toBe(entries[1]!.size);
  } finally { setTranscriptWorkCacheBoundForTests(null); }
});
