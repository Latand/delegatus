import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-turn-mode-"));
const previous = { LLV_STATE_DIR: process.env.LLV_STATE_DIR, LLV_CODEX_HOME: process.env.LLV_CODEX_HOME, LLV_CLAUDE_HOME: process.env.LLV_CLAUDE_HOME };
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
process.env.LLV_CODEX_HOME = path.join(sandbox, "codex");
process.env.LLV_CLAUDE_HOME = path.join(sandbox, "claude");

const { codexTurnMode } = await import("./codexTurnMode");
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
});

test("the scanner keeps a silent persistent turn's mode past the window and drops it at the turn's end", async () => {
  const pathname = path.join(sessions, "rollout-persistent.jsonl");
  const write = (...rows: unknown[]) => fs.writeFileSync(pathname, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const append = (...rows: unknown[]) => { fs.appendFileSync(pathname, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const quiet = new Date(START + 60_000); fs.utimesSync(pathname, quiet, quiet); };
  const scan = async () => {
    const activity = (await listFiles({ pin: pathname })).find(entry => entry.path === pathname)!.agentActivity!;
    const liveness = (await readLivenessTranscriptEvidence("codex", pathname))!.activityFacts!;
    expect(liveness.persistent).toBe(activity.persistent);
    return { persistent: activity.persistent === true, state: classifyAgentActivity({ ...activity, turnBoundaryVerified: true }, Date.now()).state };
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
