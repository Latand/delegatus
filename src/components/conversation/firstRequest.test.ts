import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HISTORY_MAX_BYTES, historyReadBytes, readHistoryChunk } from "@/lib/logRead";
import { encodeCodexStructuredUserText, structuredUserReference } from "@/lib/runtime/codexStructuredUserText";
import { transcriptLineage, type ConversationFiles } from "@/lib/session/transcriptLineage";

import { readFirstRequest } from "./firstRequest";

/* The reader over the real history and lineage reads the route serves, on real files. */

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-first-request-"));
const realFetch = globalThis.fetch;
let reads: string[] = [];
let conversation: ConversationFiles | null = null;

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

const ENVIRONMENT = "<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>";
const codexUser = (text: string, more: readonly unknown[] = []) => JSON.stringify({
  timestamp: "2026-12-20T09:00:00.000Z", type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }, ...more] },
});
const codexEcho = (message: string) => JSON.stringify({ timestamp: "2026-12-20T09:00:00.000Z", type: "event_msg", payload: { type: "user_message", message } });
const codexAnswer = (text: string) => JSON.stringify({
  timestamp: "2026-12-20T09:01:00.000Z", type: "response_item",
  payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
});
const codex = (name: string, lines: readonly string[]) => {
  const file = path.join(directory, `${name}.jsonl`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return { path: file, engine: "codex" as const, fmt: "codex" as const };
};

beforeEach(() => {
  reads = [];
  conversation = null;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const query = new URL(String(input), "http://localhost").searchParams;
    const allowed = (file: string) => file.startsWith(directory);
    if (query.has("lineage")) return Response.json(await transcriptLineage(query.get("path")!, allowed, () => conversation));
    reads.push(query.get("before")!);
    const chunk = await readHistoryChunk(query.get("path")!, Number(query.get("before")), historyReadBytes(query.get("bytes")), allowed);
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
  expect(await readFirstRequest(codex("codex", [codexUser(ENVIRONMENT), codexUser(REQUEST), codexAnswer("Done.")]))).toBe(REQUEST);
});

/* A user record shaped like a harness envelope is judged by the records after it, which can lie past the page's edge. */
const picture = (bytes: number) => [{ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(bytes)}` }];

test("a page that ends inside the first Codex request does not pass the environment block for it", async () => {
  const rows = [codexUser(ENVIRONMENT), codexUser(REQUEST, picture(800_000)), codexAnswer("Done.")];
  expect(await readFirstRequest(codex("picture", rows))).toBe(REQUEST);
  expect(reads).toHaveLength(2);
});

test("a message somebody did send in an envelope's shape is the request, echoed after the page's edge or marked at delivery", async () => {
  const sent = "<environment_context> is in every session. Why?";
  const rows = [codexUser(sent), codexUser(REQUEST, picture(800_000)), codexEcho(sent), codexAnswer("Done.")];
  expect(await readFirstRequest(codex("echoed", rows))).toBe(sent);
  expect(reads).toHaveLength(2);
  expect(await readFirstRequest(codex("marked", [codexUser(encodeCodexStructuredUserText(sent, structuredUserReference("a".repeat(64), true))), codexAnswer("Done.")]))).toBe(sent);
});

test("an environment block nobody vouches for by the end is no request", async () => {
  expect(await readFirstRequest(codex("started", [codexUser(ENVIRONMENT)]))).toBeNull();
});

/* An account switch: the successor's file holds its own turns and names its parent. The registry owns every file. */
describe("a conversation moved to another account", () => {
  const meta = (id: string, parent?: string, mode: string | null = "paginated") => JSON.stringify({ type: "session_meta", payload: { id, ...(parent ? { forked_from_id: parent } : {}), ...(mode ? { history_mode: mode } : {}) } });
  const generation = (id: string, file: { path: string }) => ({ id, path: file.path });

  for (const [name, turns] of [["has turns of its own", [codexUser("Continue"), codexAnswer("On it.")]], ["has only its metadata", []]] as const) {
    test(`Codex: the request comes from the first file when the successor ${name}`, async () => {
      const a = codex("account-a", [meta("thread-a"), codexUser(ENVIRONMENT), codexUser(REQUEST), codexAnswer("Done.")]);
      const b = codex("account-b", [meta("thread-b", "thread-a"), ...turns]);
      conversation = { engine: "codex", generations: [generation("thread-a", a), generation("thread-b", b)], continuityPaths: [] };
      expect(await readFirstRequest(b)).toBe(REQUEST);
    });
  }

  test("Codex: after several moves the oldest file answers, from the copy an account kept", async () => {
    const copy = codex("copy-thread-a", [meta("thread-a"), codexUser(REQUEST), codexAnswer("Done.")]);
    const b = codex("move-b", [meta("thread-b", "thread-a"), codexUser("Continue")]);
    const c = codex("move-c", [meta("thread-c", "thread-b"), codexUser("And now?")]);
    conversation = { engine: "codex", generations: [{ id: "thread-a", path: path.join(directory, "removed-account", "thread-a.jsonl") }, generation("thread-b", b), generation("thread-c", c)], continuityPaths: [copy.path] };
    expect(await readFirstRequest(c)).toBe(REQUEST);
  });

  test("Codex: a new thread with no parent of its own follows the generation before it", async () => {
    const a = codex("fresh-a", [meta("thread-a"), codexUser(REQUEST), codexAnswer("Done.")]);
    const b = codex("fresh-b", [meta("thread-b"), codexUser("Continue")]);
    conversation = { engine: "codex", generations: [generation("thread-a", a), generation("thread-b", b)], continuityPaths: [] };
    expect(await readFirstRequest(b)).toBe(REQUEST);
  });

  test("Codex: a lost first file is a failure, never the successor's opening; a copied history answers alone", async () => {
    const gone = { id: "thread-a", path: path.join(directory, "gone", "thread-a.jsonl") };
    const paged = codex("lost-b", [meta("thread-b", "thread-a"), codexUser("Continue")]);
    conversation = { engine: "codex", generations: [gone, generation("thread-b", paged)], continuityPaths: [] };
    await expect(readFirstRequest(paged)).rejects.toThrow();
    const whole = codex("whole-b", [meta("thread-b", "thread-a", "legacy"), codexUser(REQUEST), codexAnswer("Done."), codexUser("Continue")]);
    conversation = { engine: "codex", generations: [gone, generation("thread-b", whole)], continuityPaths: [] };
    expect(await readFirstRequest(whole)).toBe(REQUEST);
  });

  test("Codex: a parent in another conversation, and files that name each other, end the walk", async () => {
    const fork = codex("branch", [meta("thread-b", "thread-elsewhere"), codexUser(REQUEST)]);
    conversation = { engine: "codex", generations: [generation("thread-b", fork)], continuityPaths: [] };
    expect(await readFirstRequest(fork)).toBe(REQUEST);
    const a = codex("loop-a", [meta("thread-a", "thread-b"), codexUser("Continue")]);
    const b = codex("loop-b", [meta("thread-b", "thread-a"), codexUser("Continue")]);
    conversation = { engine: "codex", generations: [generation("thread-a", a), generation("thread-b", b)], continuityPaths: [] };
    await expect(readFirstRequest(b)).rejects.toThrow();
  });

  test("Claude: the successor carries the history, so a removed first file changes nothing", async () => {
    const b = claude("claude-b", [user(REQUEST), answer("Done."), user("Continue")]);
    conversation = { engine: "claude", generations: [{ id: "session-a", path: path.join(directory, "gone.jsonl") }, generation("session-b", b)], continuityPaths: [] };
    expect(await readFirstRequest(b)).toBe(REQUEST);
  });
});

test("a Claude message of several text blocks is one request; the next record is another send", async () => {
  const blocks = [{ type: "text", text: "Compare the files." }, { type: "text", text: "Leave both intact." }];
  const file = (name: string, extra: Record<string, unknown>) => claude(name, [user("<local-command-caveat>Caveat</local-command-caveat>", { isMeta: true }), user(blocks, extra), user("Hurry."), answer("On it.")]);
  expect(await readFirstRequest(file("blocks", {}))).toBe("Compare the files.\nLeave both intact.");
  expect(await readFirstRequest(file("blocks-delivered", { promptSource: "sdk" }))).toBe("Compare the files.\nLeave both intact.");
});

test("a request with dense JSON is read whole, past what its chip in the feed keeps", async () => {
  for (const count of [5_000, 60_000]) {
    const dense = `Validate this JSON\n${JSON.stringify(Array.from({ length: count }, (_, index) => index))}`;
    expect(await readFirstRequest(claude(`dense-${count}`, [user(dense), answer("Valid."), user("And now?")]))).toBe(dense);
  }
  /* Dense text the agent wrote is no request. */
  expect(await readFirstRequest(claude("dense-answer", [answer(`[${"1,".repeat(12_000)}1]`), user(REQUEST)]))).toBe(REQUEST);
});

test("a request that quotes a review keeps the review's words", async () => {
  const text = "VERDICT: REQUEST_CHANGES\n- P1 — src/a.ts:1 loses the row";
  expect(await readFirstRequest(claude("review", [user(text), answer("Fixing.")]))).toBe(text);
});

test("a history without a message answers null; one that cannot be read rejects", async () => {
  expect(await readFirstRequest(claude("empty", []))).toBeNull();
  expect(await readFirstRequest(claude("silent", [answer("Hello.")]))).toBeNull();
  await expect(readFirstRequest({ path: "/outside/file.jsonl", engine: "claude", fmt: "claude" })).rejects.toThrow();
});
