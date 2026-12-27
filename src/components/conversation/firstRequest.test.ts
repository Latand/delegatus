import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HISTORY_MAX_BYTES, historyReadBytes, readHistoryChunk } from "@/lib/logRead";

import { readFirstRequest } from "./firstRequest";

/* The reader over the real history read the route serves, on real files. */

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-first-request-"));
const realFetch = globalThis.fetch;
let reads: string[] = [];

const user = (content: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
  type: "user", uuid: crypto.randomUUID(), timestamp: "2026-12-20T09:00:00.000Z", message: { role: "user", content }, ...extra,
});
const answer = (text: string) => JSON.stringify({
  type: "assistant", uuid: crypto.randomUUID(), timestamp: "2026-12-20T09:01:00.000Z",
  message: { role: "assistant", content: [{ type: "text", text }] },
});
const claude = (name: string, lines: readonly string[]) => {
  const file = path.join(directory, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return { path: file, engine: "claude" as const, fmt: "claude" as const };
};

beforeEach(() => {
  reads = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const query = new URL(String(input), "http://localhost").searchParams;
    reads.push(query.get("before")!);
    const chunk = await readHistoryChunk(query.get("path")!, Number(query.get("before")), historyReadBytes(query.get("bytes")), (file) => file.startsWith(directory));
    return chunk ? Response.json(chunk) : Response.json({ error: "path not allowed" }, { status: 403 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });
afterAll(() => { fs.rmSync(directory, { recursive: true, force: true }); });

const REQUEST = "Знайди, чому дошка відстає.\n\n  1. Перевір журнал — «as is».\n  2. Fix it 😀";

test("the first message of a long history comes back whole from one read of the file's start", async () => {
  const turns = Array.from({ length: 900 }, (_, index) => [user(`Turn ${index}`), answer("detail ".repeat(1_500))]).flat();
  const file = claude("long", [user(REQUEST), ...turns]);
  expect(fs.statSync(file.path).size).toBeGreaterThan(HISTORY_MAX_BYTES * 2);
  expect(await readFirstRequest(file)).toBe(REQUEST);
  expect(reads).toHaveLength(1);
});

test("a history shorter than one page is read once, up to its end", async () => {
  expect(await readFirstRequest(claude("short", [user(REQUEST), answer("Done.")]))).toBe(REQUEST);
  expect(reads).toHaveLength(1);
});

test("a first message larger than a page, in multi-byte text, survives the page edges", async () => {
  /* Three-byte characters behind an odd prefix: a page edge can fall inside one. */
  const long = `x${"€€€€€€€ ".repeat(260_000)}end`;
  expect(await readFirstRequest(claude("wide", [user(long), answer("Read.")]))).toBe(long);
  expect(reads.length).toBeGreaterThan(1);
});

test("a message behind more than a page of service records is found, and the last page repeats nothing", async () => {
  const noise = Array.from({ length: 1_200 }, (_, index) => JSON.stringify({ type: "progress", uuid: `p-${index}`, data: "z".repeat(1_000) }));
  expect(await readFirstRequest(claude("late", [...noise, user(REQUEST)]))).toBe(REQUEST);
  expect(reads).toHaveLength(2);
});

test("a harness record before the message is passed over", async () => {
  const file = claude("harness", [user("<local-command-caveat>Caveat</local-command-caveat>", { isMeta: true }), user(REQUEST)]);
  expect(await readFirstRequest(file)).toBe(REQUEST);
});

test("a message Delegatus delivered to Claude is the request", async () => {
  expect(await readFirstRequest(claude("delivered", [user(REQUEST, { promptSource: "sdk" }), answer("On it.")]))).toBe(REQUEST);
});

test("a Codex conversation starts with its message, past the environment block", async () => {
  const file = path.join(directory, "codex.jsonl");
  const item = (text: string) => JSON.stringify({
    timestamp: "2026-12-20T09:00:00.000Z", type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });
  fs.writeFileSync(file, `${[
    item("<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>"), item(REQUEST),
    JSON.stringify({ timestamp: "2026-12-20T09:01:00.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }),
  ].join("\n")}\n`);
  expect(await readFirstRequest({ path: file, engine: "codex", fmt: "codex" })).toBe(REQUEST);
});

test("a history without a message answers null; one that cannot be read rejects", async () => {
  expect(await readFirstRequest(claude("empty", []))).toBeNull();
  expect(await readFirstRequest(claude("silent", [answer("Hello.")]))).toBeNull();
  await expect(readFirstRequest({ path: "/outside/file.jsonl", engine: "claude", fmt: "claude" })).rejects.toThrow();
});
