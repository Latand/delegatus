import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-turn-mode-"));
const previous = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CODEX_HOME: process.env.LLV_CODEX_HOME, LLV_CLAUDE_HOME: process.env.LLV_CLAUDE_HOME };
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
process.env.LLV_CODEX_HOME = path.join(sandbox, "codex");
process.env.LLV_CLAUDE_HOME = path.join(sandbox, "claude");

const { codexModeOf, codexTurnMode, codexTurnReadsSettled, findCodexTurn, knownCodexTurn, windowCodexTurn } = await import("./codexTurnMode");
const { observedEffortChoice } = await import("@/lib/agent/efforts");
const { listFiles } = await import("./index");
const { readLivenessTranscriptEvidence } = await import("@/lib/lifecycle/transcript");
const { classifyAgentActivity } = await import("@/lib/lifecycle/agentActivity");

const sessions = path.join(process.env.LLV_CODEX_HOME!, "sessions");
fs.mkdirSync(sessions, { recursive: true });
afterAll(() => {
  for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const START = Date.now() - 5 * 3_600_000;
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
const event = (type: string, id: string, seconds: number) => ({ type: "event_msg", timestamp: at(seconds), payload: { type, turn_id: id } });
const context = (id: string, effort: string, seconds: number) => ({ type: "turn_context", timestamp: at(seconds), payload: { turn_id: id, effort } });
const filler = (bytes: number, seconds: number) => ({ type: "response_item", timestamp: at(seconds), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(bytes) }] } });

test("a context belongs to the turn whose id it carries, and the mode ends with that turn", () => {
  expect(codexTurnMode([event("task_started", "one", 0), context("one", "persistent", 0)])).toBe("persistent");
  expect(codexTurnMode([context("one", "persistent", 0), event("task_started", "one", 0)])).toBe("persistent");
  expect(codexTurnMode([context("one", "persistent", 0), event("task_started", "two", 1)])).toBe("ordinary");
  expect(codexTurnMode([event("task_started", "one", 0), context("one", "persistent", 0), event("task_complete", "one", 1)])).toBe("closed");
  expect(codexTurnMode([context("one", "persistent", 0), event("turn_aborted", "one", 1), { type: "event_msg", payload: { type: "user_message" } }])).toBe("ordinary");
  // A steer is a message inside the turn.
  expect(codexTurnMode([context("one", "persistent", 0), { type: "event_msg", payload: { type: "user_message" } }])).toBe("persistent");
  expect(codexTurnMode([filler(1, 0)])).toBeNull();
  // The end of an earlier turn that arrives late says nothing about the one that runs.
  const late = [event("task_started", "one", 0), context("one", "high", 0), event("task_started", "two", 1), context("two", "persistent", 1), event("turn_aborted", "one", 2)];
  expect(codexTurnMode(late)).toBe("persistent");
  expect(codexTurnMode([...late, { type: "event_msg", payload: { type: "user_message" } }])).toBe("persistent");
  expect(codexTurnMode([...late, event("task_complete", "two", 3)])).toBe("closed");
});

test("the scanner keeps a silent persistent turn's mode past the window and drops it at the turn's end", async () => {
  const pathname = path.join(sessions, "rollout-persistent.jsonl");
  const write = (...rows: unknown[]) => fs.writeFileSync(pathname, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const append = (...rows: unknown[]) => { fs.appendFileSync(pathname, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const quiet = new Date(START + 60_000); fs.utimesSync(pathname, quiet, quiet); };
  const scan = async () => {
    // No process runs this transcript, so its scan asks for the turn and does not wait for it.
    await listFiles({ pin: pathname });
    await codexTurnReadsSettled();
    const activity = (await listFiles({ pin: pathname })).find(entry => entry.path === pathname)!.agentActivity!;
    const liveness = (await readLivenessTranscriptEvidence("codex", pathname))!.activityFacts!;
    expect(liveness.persistent).toBe(activity.persistent);
    return { persistent: activity.persistent === true, state: classifyAgentActivity(activity, Date.now()).state };
  };
  write({ type: "session_meta", timestamp: at(0), payload: { cwd: "/repo" } }, event("task_started", "one", 0), context("one", "persistent", 0));
  append(filler(1, 1));
  expect(await scan()).toMatchObject({ persistent: true, state: "working" });
  // Two hours of work pushed the context far outside what one scan reads.
  append(filler(3 * 1024 * 1024, 2), filler(1, 3));
  expect(await scan()).toMatchObject({ persistent: true, state: "working" });
  append(filler(700 * 1024, 4), filler(1, 5));
  expect(await scan()).toMatchObject({ persistent: true });
  append(event("task_complete", "one", 6));
  expect(await scan()).toMatchObject({ persistent: false });
  append(event("task_started", "two", 7), context("two", "high", 7), filler(3 * 1024 * 1024, 8), filler(1, 9));
  expect(await scan()).toMatchObject({ persistent: false });
});

const MB = 1024 * 1024;
const text = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const transcript = (name: string, ...rows: unknown[]) => { const pathname = path.join(sessions, `rollout-${name}.jsonl`); fs.writeFileSync(pathname, text(...rows)); return pathname; };
const past = async (pathname: string) => codexModeOf(await findCodexTurn(pathname, [], true));
/** Many ordinary records, as a turn that works for hours leaves them. */
const work = (pathname: string, bytes: number) => { const block = text(...Array.from({ length: 64 }, (_, i) => filler(16 * 1024, i))); for (let left = bytes; left > 0; left -= block.length) fs.appendFileSync(pathname, block); };

test("a context the window cut off from its turn's start is looked up", async () => {
  // The window opens between the two records, whichever way round Codex wrote them.
  const rows = [event("task_started", "one", 1), filler(10, 2)];
  expect(windowCodexTurn(rows, true)).toMatchObject({ id: "one", open: true, resolved: false });
  const pathname = transcript("split", context("one", "persistent", 0), ...rows);
  expect(codexModeOf(await findCodexTurn(pathname, rows, true))).toBe("persistent");
  // The same split at each byte around a read chunk's edge, with late ends of the earlier turn behind it.
  for (const shift of [0, 40, 90, 140, 200, 260, 320]) {
    const tail = text(event("task_started", "two", 1), event("task_complete", "one", 2));
    const pad = MB - Buffer.byteLength(tail) - Buffer.byteLength(text(filler(0, 3))) + shift - 160;
    const edge = transcript(`edge-${shift}`, event("task_started", "one", 0), context("one", "high", 0), context("two", "persistent", 1));
    fs.appendFileSync(edge, tail + text(filler(pad, 3)));
    expect(await past(edge)).toBe("persistent");
  }
});

test("a running turn is followed to its start at any length, past one oversized record, without holding the event loop", async () => {
  const pathname = transcript("long", event("task_started", "one", 0), context("one", "persistent", 0), filler(24 * MB, 1));
  work(pathname, 80 * MB);
  let longest = 0, last = performance.now();
  const beat = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
  try {
    const reads = await Promise.all(Array.from({ length: 4 }, () => past(pathname)));
    expect(reads).toEqual(Array(4).fill("persistent"));
    await new Promise(resolve => setTimeout(resolve, 5));
  } finally { clearInterval(beat); }
  // One synchronous read of these 104 MB takes several hundred milliseconds.
  expect(longest).toBeLessThan(150);
  // From here on only what was appended is read.
  const open = fs.promises.open;
  let bytes = 0;
  fs.promises.open = (async (...args: Parameters<typeof open>) => { const file = await open(...args); const read = file.read.bind(file) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
    (file as unknown as { read: unknown }).read = async (...a: unknown[]) => { const result = await read(...a); bytes += result.bytesRead; return result; }; return file; }) as typeof open;
  try {
    fs.appendFileSync(pathname, text(filler(100, 2)).slice(0, -20));
    expect(await past(pathname)).toBe("persistent");
    fs.appendFileSync(pathname, text(filler(100, 2)).slice(-20) + text(event("task_complete", "one", 3)));
    expect(await past(pathname)).toBe("closed");
  } finally { fs.promises.open = open; }
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(4096);
  // A file replaced under the same name is read anew.
  fs.rmSync(pathname); transcript("long", event("task_started", "two", 0), context("two", "low", 0), filler(10, 1));
  expect(await past(pathname)).toBe("ordinary");
}, 60_000);

test("a finished persistent turn shows its effort at every length, and no launch takes it over", async () => {
  const earlier = [event("task_started", "one", 0), context("one", "high", 0), event("task_complete", "one", 1), event("task_started", "two", 2), context("two", "persistent", 2)];
  const short = transcript("closed-short", ...earlier, filler(10, 3), event("task_complete", "two", 4));
  const long = transcript("closed-long", ...earlier, filler(3 * MB, 3), filler(200 * 1024, 3), event("task_complete", "two", 4));
  const effort = async (pathname: string) => { const entry = (await listFiles({ pin: pathname })).find(row => row.path === pathname)!; expect(entry.agentActivity!.persistent).toBeUndefined(); return entry.effort ?? null; };
  expect(await effort(short)).toBe("persistent");
  await effort(long);
  // Nobody waited for the idle transcript; the next scan shows what was found.
  await codexTurnReadsSettled();
  expect(await effort(long)).toBe("persistent");
  expect(knownCodexTurn(long, fs.statSync(long).size)).toMatchObject({ open: false, effort: "persistent" });
  expect(observedEffortChoice("persistent")).toBeNull();
});
