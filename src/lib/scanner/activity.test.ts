import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  activityVerdict,
  primeTranscriptTurnEvidence,
  readStableTailRecords,
  recordTranscriptComposerRelease,
  tailRecords,
  tailRecordsResult,
  transcriptTurnResult,
  turnStateFromRecords,
} from "./activity";
import { OAUTH_FAILURE_AT, oauthFailureWithRecoveryTail } from "@/lib/accounts/migration/fixtures/claudeRecoveryTail";
import { cacheSizes } from "@/lib/cacheTelemetry";
import { globalCache } from "./caches";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-activity-test-"));

afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

test("activity tail rejects an unterminated or malformed newest JSONL row", () => {
  for (const [name, content] of [["partial", '{"type":"user","timestamp":"2026-10-12T05:45:29Z","payload":'], ["malformed", '{broken}\n']] as const) {
    const pathname = path.join(sandbox, `${name}-activity.jsonl`);
    fs.writeFileSync(pathname, content);
    const stat = fs.statSync(pathname);
    expect(tailRecordsResult(pathname, stat.size, stat.mtimeMs)).toMatchObject({ complete: false, records: [] });
  }
});

test("activity tail accepts a complete final JSON object without a line ending", () => {
  const pathname = path.join(sandbox, "complete-no-lf-activity.jsonl");
  const record = { type: "user", timestamp: "2026-10-12T05:45:29Z" };
  fs.writeFileSync(pathname, JSON.stringify(record));
  const stat = fs.statSync(pathname);
  expect(tailRecordsResult(pathname, stat.size, stat.mtimeMs)).toMatchObject({ complete: true, records: [record] });
});

test("a multibyte partial prefix is trimmed before decoding the complete activity tail", () => {
  const pathname = path.join(sandbox, "utf8-split-prefix-activity.jsonl");
  const task = (idLength: number) => JSON.stringify({
    type: "event_msg", timestamp: "2026-10-12T05:45:19Z", payload: { type: "task_started", turn_id: "t".repeat(idLength) },
  });
  const prefix = `${JSON.stringify({ padding: "ї".repeat(100_000) })}\n`;
  let content = "";
  let idLength = 1;
  do {
    content = `${prefix}${task(idLength)}\n`;
    const bytes = Buffer.from(content);
    const seek = bytes.length - 128 * 1024;
    if ((bytes[seek]! & 0xc0) === 0x80) break;
    idLength++;
  } while (idLength < 8);
  fs.writeFileSync(pathname, content);
  const stat = fs.statSync(pathname);
  const result = tailRecordsResult(pathname, stat.size, stat.mtimeMs);
  expect(result.complete).toBe(true);
  expect(result.prefixTruncated).toBe(true);
  expect(result.records).toHaveLength(1);
  expect(result.records[0]).toMatchObject({ payload: { type: "task_started" } });
  expect(turnStateFromRecords(result.records, "codex")).toBe("busy");
  expect(activityVerdict("codex-sessions", pathname, stat.mtimeMs / 1000, stat.size)).toMatchObject({ state: "live", reason: "jsonl_turn_open" });
});

test("fatal UTF-8 validation still rejects malformed bytes inside retained rows", () => {
  const pathname = path.join(sandbox, "utf8-invalid-retained-activity.jsonl");
  const prefix = Buffer.from(`${JSON.stringify({ padding: "x".repeat(140_000) })}\n{"type":"event_msg","payload":{"type":"task_started","turn_id":"`);
  const content = Buffer.concat([prefix, Buffer.from([0xff]), Buffer.from('"}}\n')]);
  fs.writeFileSync(pathname, content);
  const stat = fs.statSync(pathname);
  expect(tailRecordsResult(pathname, stat.size, stat.mtimeMs)).toMatchObject({ complete: false, records: [] });
});

const assistant = (stop: string | null, ...kinds: string[]) => ({
  type: "assistant",
  message: {
    stop_reason: stop,
    content: kinds.map((kind) => (kind === "text" ? { type: "text", text: "Now let me rewrite the file." } : { type: kind })),
  },
});

describe("turnStateFromRecords (claude)", () => {
  test("scanner activity keeps Claude end_turn compatibility", () => {
    const pathname = path.join(sandbox, "claude-end-turn.jsonl");
    fs.writeFileSync(pathname, [
      JSON.stringify({ type: "user", message: { content: "Ship" } }),
      JSON.stringify(assistant("end_turn", "text")),
      "",
    ].join("\n"));
    const stat = fs.statSync(pathname);

    expect(activityVerdict("claude-projects", pathname, stat.mtimeMs / 1000, stat.size)).toMatchObject({
      state: "recent",
      reason: "jsonl_turn_completed",
      complete: true,
    });
  });

  test("bounded projection churn preserves complete composer evidence", () => {
    const pathname = path.join(sandbox, "claude-composer-release.jsonl");
    fs.writeFileSync(pathname, [
      JSON.stringify({ type: "user", message: { content: "Ship" } }),
      JSON.stringify(assistant("tool_use", "tool_use")),
      "",
    ].join("\n"));
    const stat = fs.statSync(pathname);
    const unknown = { state: "unknown" as const, source: "empty" as const, terminalAt: null };
    const evidenceCacheCapacity = 4_096;
    for (let index = 0; index < evidenceCacheCapacity + 904; index += 1) {
      primeTranscriptTurnEvidence(`/cache-primer-${index}.jsonl`, 1, 1, "claude", unknown);
    }
    transcriptTurnResult(pathname, stat.size, stat.mtimeMs, "claude", false);
    recordTranscriptComposerRelease(pathname, stat.size, stat.mtimeMs, "claude");
    for (let index = 0; index < evidenceCacheCapacity - 2; index += 1) {
      primeTranscriptTurnEvidence(`/cache-churn-${index}.jsonl`, 1, 1, "claude", unknown);
    }
    expect(transcriptTurnResult(pathname, stat.size, stat.mtimeMs, "claude").composerReleased).toBe(true);
    primeTranscriptTurnEvidence("/cache-churn-final.jsonl", 1, 1, "claude", unknown);

    transcriptTurnResult(pathname, stat.size, stat.mtimeMs, "claude", false);

    expect(transcriptTurnResult(pathname, stat.size, stat.mtimeMs, "claude").composerReleased).toBe(true);
  });

  test("mid-turn narration — text record before its tool_use lands — keeps the turn open", () => {
    /* The exact window that mislabeled working subagents as «returned with
       result»: Claude appends the narration record first, then the tool_use. */
    const records = [{ type: "user" }, assistant(null, "thinking"), assistant(null, "text")];
    expect(turnStateFromRecords(records, "claude")).toBe("busy");
  });

  test("end_turn closes the turn", () => {
    const records = [{ type: "user" }, assistant("end_turn", "text")];
    expect(turnStateFromRecords(records, "claude")).toBe("done");
  });

  test("stop_sequence closes the turn", () => {
    expect(turnStateFromRecords([assistant("stop_sequence", "text")], "claude")).toBe("done");
  });

  test("tool_use stop_reason keeps the turn open", () => {
    expect(turnStateFromRecords([assistant("tool_use", "tool_use")], "claude")).toBe("busy");
  });

  test("trailing user record (tool result pending) keeps the turn open", () => {
    const records = [assistant("tool_use", "tool_use"), { type: "user" }];
    expect(turnStateFromRecords(records, "claude")).toBe("busy");
  });

  test("no assistant/user records yields no verdict", () => {
    expect(turnStateFromRecords([{ type: "summary" }], "claude")).toBeNull();
  });

  test("a restart prime cannot disable the recovery-release host fence", () => {
    const pathname = path.join(sandbox, "claude-recovery-restart.jsonl");
    fs.writeFileSync(
      pathname,
      oauthFailureWithRecoveryTail().map((record) => JSON.stringify(record)).join("\n") + "\n",
    );
    const stat = fs.statSync(pathname);
    const terminal = { state: "terminal" as const, source: "lifecycle" as const, terminalAt: OAUTH_FAILURE_AT };
    primeTranscriptTurnEvidence(pathname, stat.size, stat.mtimeMs, "claude", terminal);

    expect(transcriptTurnResult(pathname, stat.size, stat.mtimeMs, "claude").recoveryReleased).toBe(true);
  });
});

describe("turnStateFromRecords (codex)", () => {
  const payload = (type: string, extra: Record<string, unknown> = {}) => ({ type: "event_msg", payload: { type, ...extra } });

  test("lifecycle events are authoritative", () => {
    expect(turnStateFromRecords([payload("task_started")], "codex")).toBe("busy");
    expect(turnStateFromRecords([payload("task_started"), payload("task_complete")], "codex")).toBe("done");
  });

  test("interim agent_message after tool activity falls back to done only without newer lifecycle", () => {
    const records = [payload("task_started"), payload("function_call"), payload("agent_message")];
    expect(turnStateFromRecords(records, "codex")).toBe("busy");
  });

  test("token_count and reasoning records are ignored", () => {
    const records = [payload("task_complete"), payload("token_count"), payload("reasoning")];
    expect(turnStateFromRecords(records, "codex")).toBe("done");
  });

  test("a tool call cut off before the continuation turn no longer holds the projection open (#1589)", () => {
    /* The incident tail: a function_call the restart severed, then the
       re-hosted continuation's own completed turn. `agent_activity` reads
       turnState off this same projection, so `done` here is what makes it
       report idle instead of a stage that never settles. */
    const pathname = path.join(sandbox, "codex-rehosted-continuation.jsonl");
    const records = [
      { type: "response_item", timestamp: "2026-09-09T05:36:42.000Z", payload: { type: "function_call", call_id: "cut-off-by-the-restart" } },
      { type: "event_msg", timestamp: "2026-09-09T05:38:45.000Z", payload: { type: "task_started", turn_id: "continued-turn" } },
      { type: "event_msg", timestamp: "2026-09-09T05:40:17.000Z", payload: { type: "agent_message", message: "finished" } },
      { type: "event_msg", timestamp: "2026-09-09T05:40:18.000Z", payload: { type: "task_complete", turn_id: "continued-turn" } },
    ];
    fs.writeFileSync(pathname, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const aged = Date.now() / 1000 - 3_600;
    fs.utimesSync(pathname, aged, aged);
    const stat = fs.statSync(pathname);

    expect(turnStateFromRecords(records, "codex")).toBe("done");
    expect(activityVerdict("codex-sessions", pathname, stat.mtimeMs / 1000, stat.size)).toMatchObject({
      state: "idle",
      reason: "jsonl_turn_completed",
      complete: true,
    });
  });

  test("a truncated window whose only tool evidence is an unmatched output stays open (#1589)", () => {
    /* The other half of the same guard: nothing in this window is a boundary,
       so the projection must keep the turn open rather than fall through to
       the mtime heuristics. */
    const pathname = path.join(sandbox, "codex-truncated-tool-output.jsonl");
    const records = [
      { type: "response_item", timestamp: "2026-09-09T07:00:00.000Z", payload: { type: "custom_tool_call_output", call_id: "call-above-the-window", output: "x" } },
      { type: "event_msg", timestamp: "2026-09-09T07:00:01.000Z", payload: { type: "token_count" } },
    ];
    fs.writeFileSync(pathname, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const stat = fs.statSync(pathname);

    expect(turnStateFromRecords(records, "codex")).toBe("busy");
    expect(activityVerdict("codex-sessions", pathname, stat.mtimeMs / 1000, stat.size)).toMatchObject({
      state: "live",
      reason: "jsonl_turn_open",
    });
  });
});

describe("readStableTailRecords", () => {
  test("preserves a Codex terminal record aligned to the 128 KiB tail boundary", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-aligned-codex-"));
    const transcript = path.join(directory, "transcript.jsonl");
    const record = { timestamp: "2026-07-15T10:00:00.000Z", payload: { type: "task_complete" } };
    const line = JSON.stringify(record);
    const tailBytes = 128 * 1024;
    fs.writeFileSync(transcript, `${JSON.stringify({ padding: "before-window" })}\n${line}${" ".repeat(tailBytes - line.length)}`);

    expect(await readStableTailRecords(transcript)).toEqual({ integrity: "complete", prefixTruncated: true, records: [record] });

    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("preserves a Claude terminal record aligned to the 128 KiB tail boundary", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-aligned-claude-"));
    const transcript = path.join(directory, "transcript.jsonl");
    const record = { type: "result", timestamp: "2026-07-15T10:00:00.000Z", subtype: "success" };
    const line = JSON.stringify(record);
    const tailBytes = 128 * 1024;
    fs.writeFileSync(transcript, `${JSON.stringify({ padding: "before-window" })}\n${line}${" ".repeat(tailBytes - line.length)}`);

    expect(await readStableTailRecords(transcript)).toEqual({ integrity: "complete", prefixTruncated: true, records: [record] });

    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("rejects corrupt and truncated JSONL rows", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-invalid-"));
    const corrupt = path.join(directory, "corrupt.jsonl");
    const truncated = path.join(directory, "truncated.jsonl");
    fs.writeFileSync(corrupt, '{"type":"result"}\nnot-json\n');
    fs.writeFileSync(truncated, '{"type":"result"}\n{"type":');

    expect(await readStableTailRecords(corrupt)).toEqual({ integrity: "uncertain", records: [] });
    expect(await readStableTailRecords(truncated)).toEqual({ integrity: "uncertain", records: [] });

    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("accepts a valid final JSON record without a trailing newline", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-final-record-"));
    const transcript = path.join(directory, "transcript.jsonl");
    const record = { type: "result", subtype: "success" };
    fs.writeFileSync(transcript, JSON.stringify(record));

    expect(await readStableTailRecords(transcript)).toEqual({ integrity: "complete", prefixTruncated: false, records: [record] });

    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("discards only the first partial line created by a bounded tail seek", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-bounded-"));
    const transcript = path.join(directory, "transcript.jsonl");
    const finalRecord = { type: "result", subtype: "success" };
    const finalLine = JSON.stringify(finalRecord);
    fs.writeFileSync(transcript, `${JSON.stringify({ padding: "x".repeat(256) })}\n${finalLine}`);

    expect(await readStableTailRecords(transcript, finalLine.length + 12)).toEqual({
      integrity: "complete",
      prefixTruncated: true,
      records: [finalRecord],
    });

    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("discards an incomplete UTF-8 character inside the bounded seek prefix", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-utf8-prefix-"));
    const transcript = path.join(directory, "transcript.jsonl");
    const prefix = JSON.stringify({ padding: "😀".repeat(64) });
    const finalRecord = { type: "result", subtype: "success" };
    const content = Buffer.from(`${prefix}\n${JSON.stringify(finalRecord)}`);
    const seek = content.indexOf(Buffer.from("😀")) + 1;
    fs.writeFileSync(transcript, content);

    expect(await readStableTailRecords(transcript, content.length - seek)).toEqual({
      integrity: "complete",
      prefixTruncated: true,
      records: [finalRecord],
    });

    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("reports missing and unreadable transcript paths as uncertain", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-unreadable-"));
    const missing = path.join(directory, "missing.jsonl");
    const unreadable = path.join(directory, "unreadable.jsonl");
    fs.writeFileSync(unreadable, '{"type":"result"}');
    fs.chmodSync(unreadable, 0o000);

    expect(await readStableTailRecords(missing)).toEqual({ integrity: "uncertain", records: [] });
    expect(await readStableTailRecords(unreadable)).toEqual({ integrity: "uncertain", records: [] });

    fs.chmodSync(unreadable, 0o600);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("bypasses size-keyed scanner cache entries after a same-size rewrite", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stable-tail-cache-"));
    const transcript = path.join(directory, "transcript.jsonl");
    const terminal = { payload: { type: "task_complete" } };
    const active = { payload: { type: "task_started_" } };
    const terminalText = `${JSON.stringify(terminal)}\n`;
    const activeText = `${JSON.stringify(active)}\n`;
    expect(activeText.length).toBe(terminalText.length);
    fs.writeFileSync(transcript, terminalText);
    const cachedMtimeMs = fs.statSync(transcript).mtimeMs;
    expect(tailRecords(transcript, terminalText.length, cachedMtimeMs)).toEqual([terminal]);
    fs.writeFileSync(transcript, activeText);

    expect(await readStableTailRecords(transcript)).toEqual({ integrity: "complete", prefixTruncated: false, records: [active] });
    expect(tailRecords(transcript, activeText.length, cachedMtimeMs)).toEqual([terminal]);

    fs.rmSync(directory, { recursive: true, force: true });
  });

  test.each(["replace", "truncate"] as const)(
    "reports a transcript %s during the bounded read as uncertain",
    async (mutation) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), `llv-stable-tail-${mutation}-`));
      const transcript = path.join(directory, "transcript.jsonl");
      const replacement = path.join(directory, "replacement.jsonl");
      fs.writeFileSync(transcript, '{"type":"result","subtype":"success"}');
      const realOpen = fs.promises.open.bind(fs.promises);
      const open = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        const realRead = handle.read.bind(handle);
        handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
          const result = await realRead(...readArgs);
          if (mutation === "replace") {
            fs.writeFileSync(replacement, '{"type":"user"}');
            fs.renameSync(replacement, transcript);
          } else {
            fs.truncateSync(transcript, 0);
          }
          return result;
        }) as typeof handle.read;
        return handle;
      });

      try {
        expect(await readStableTailRecords(transcript)).toEqual({ integrity: "uncertain", records: [] });
      } finally {
        open.mockRestore();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("tail record cache weight budget", () => {
  /* The weight is the decoded tail's UTF-16 estimate (`sourceBytes`). These
     figures restate the budget in activity.ts: a default window weighs at most
     256 KiB, one entry at most 16.25 MiB, all of them at most 48.5 MiB. */
  const KiB = 1024;
  const MiB = 1024 * KiB;
  const NORMAL = 128 * KiB;
  const MEDIUM = 2 * MiB;
  const WIDE = 8 * MiB + 128 * KiB;
  const ENTRY_CAP = 2 * WIDE;
  const TOTAL_CAP = 64 * 2 * NORMAL + 2 * ENTRY_CAP;
  type Entry = { size: number; mtimeMs: number; nbytes: number; prefixTruncated: boolean; sourceBytes: number };
  const cache = globalCache<Entry>("tail-v3");
  const directory = fs.mkdtempSync(path.join(sandbox, "tail-budget-"));
  let clock = 1_700_000_000;
  type Fixture = { file: string; size: number; mtimeMs: number; rows: number; tag: number };

  /** Writes `bytes` of ASCII JSONL in rows of about 64 KiB and pins the mtime. */
  function write(name: string, bytes: number, tag = 0): Fixture {
    const file = path.join(directory, `${name}.jsonl`);
    const rows = Math.ceil(bytes / (64 * KiB));
    const lines: string[] = [];
    for (let index = 0; index < rows; index++) {
      const width = Math.floor(bytes / rows) + (index < bytes % rows ? 1 : 0);
      const empty = JSON.stringify({ t: tag, i: index, p: "" });
      lines.push(`${JSON.stringify({ t: tag, i: index, p: "x".repeat(width - 1 - empty.length) })}\n`);
    }
    fs.writeFileSync(file, lines.join(""));
    clock += 1;
    fs.utimesSync(file, clock, clock);
    const stat = fs.statSync(file);
    expect(stat.size).toBe(bytes);
    return { file, size: stat.size, mtimeMs: stat.mtimeMs, rows, tag };
  }
  const read = (fixture: Fixture, nbytes?: number) => tailRecordsResult(fixture.file, fixture.size, fixture.mtimeMs, nbytes);
  function expectWhole(result: ReturnType<typeof tailRecordsResult>, fixture: Fixture) {
    expect(result.complete).toBe(true);
    expect(result.prefixTruncated).toBe(false);
    expect(result.failure).toBeUndefined();
    expect(result.records.map((record) => record.i)).toEqual(Array.from({ length: fixture.rows }, (_, index) => index));
    expect(result.records.every((record) => record.t === fixture.tag)).toBe(true);
  }
  /** The weights the cache holds, checked against its own telemetry row. */
  function retained() {
    let bytes = 0;
    let keyBytes = 0;
    for (const [key, entry] of cache) {
      bytes += entry.sourceBytes;
      keyBytes += key.length * 2;
    }
    const row = cacheSizes().caches.find((candidate) => candidate.owner === "scanner/caches" && candidate.name === "tail-v3");
    expect(row).toMatchObject({ count: cache.size, bytes: bytes + keyBytes, unmeasured: 0 });
    expect(cache.size).toBeLessThanOrEqual(64);
    expect(bytes).toBeLessThanOrEqual(TOTAL_CAP);
    return { count: cache.size, bytes };
  }
  /** Counts the disk reads (one open per miss) and the rows parsed by `run`. */
  function work<T>(run: () => T): { value: T; opens: number; parses: number } {
    const open = spyOn(fs, "openSync");
    const parse = spyOn(JSON, "parse");
    try {
      const value = run();
      return { value, opens: open.mock.calls.length, parses: parse.mock.calls.length };
    } finally {
      parse.mockRestore();
      open.mockRestore();
    }
  }

  beforeEach(() => cache.clear());
  afterAll(() => cache.clear());

  test("a wide read leaves 64 default windows of other files in place and is returned whole each time", () => {
    const normals = Array.from({ length: 64 }, (_, index) => write(`normal-${index}`, NORMAL, index));
    for (const fixture of normals) expectWhole(read(fixture), fixture);
    expect(retained()).toEqual({ count: 64, bytes: 64 * 2 * NORMAL });
    const keys = [...cache.keys()];

    const wide = write("wide", WIDE, 99);
    const results: Record<string, unknown>[][] = [];
    for (let pass = 0; pass < 3; pass++) {
      const { value, opens, parses } = work(() => read(wide, WIDE));
      expectWhole(value, wide);
      // Uncached, every repeat costs exactly one read and one parse per row.
      expect({ opens, parses }).toEqual({ opens: 1, parses: wide.rows });
      results.push(value.records);
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[1]).not.toBe(results[0]);
    expect([...cache.keys()]).toEqual(keys);
    expect(retained()).toEqual({ count: 64, bytes: 64 * 2 * NORMAL });

    const hits = work(() => normals.map((fixture) => read(fixture)));
    expect({ opens: hits.opens, parses: hits.parses }).toEqual({ opens: 0, parses: 0 });
    hits.value.forEach((result, index) => expectWhole(result, normals[index]!));
    // A hit hands out its own array; reversing it leaves the cached order intact.
    hits.value[0]!.records.reverse();
    expectWhole(read(normals[0]!), normals[0]!);

    // Default windows still evict each other oldest first, as before.
    const next = write("normal-64", NORMAL, 64);
    read(next);
    expect([...cache.keys()]).toEqual([...keys.slice(1), next.file]);
    expect(retained()).toEqual({ count: 64, bytes: 64 * 2 * NORMAL });
  }, 30_000);

  test("the total weight evicts the oldest wide entries first and the per-entry cap is inclusive", () => {
    const normals = Array.from({ length: 4 }, (_, index) => write(`total-normal-${index}`, NORMAL, index));
    for (const fixture of normals) read(fixture);
    const mediums = Array.from({ length: 8 }, (_, index) => write(`total-medium-${index}`, MEDIUM, 10 + index));
    for (const fixture of mediums) expectWhole(read(fixture, MEDIUM), fixture);
    // Eight 2 MiB windows still fit beside the default ones and hit.
    expect(retained()).toEqual({ count: 12, bytes: 4 * 2 * NORMAL + 8 * 2 * MEDIUM });
    expect(work(() => mediums.forEach((fixture) => read(fixture, MEDIUM))).opens).toBe(0);

    const first = write("total-wide-0", WIDE, 20);
    expectWhole(read(first, WIDE), first);
    expect(cache.get(first.file)?.sourceBytes).toBe(ENTRY_CAP);
    expect([...cache.keys()]).toEqual([...normals, ...mediums.slice(1), first].map((fixture) => fixture.file));

    const second = write("total-wide-1", WIDE, 21);
    expectWhole(read(second, WIDE), second);
    expect([...cache.keys()]).toEqual([...normals, ...mediums.slice(5), first, second].map((fixture) => fixture.file));
    expect(retained()).toEqual({ count: 9, bytes: 4 * 2 * NORMAL + 3 * 2 * MEDIUM + 2 * ENTRY_CAP });

    // One code unit over the cap is returned whole and evicts nothing.
    const over = write("total-over", WIDE + 1, 22);
    const bypass = work(() => read(over, WIDE + 1));
    expectWhole(bypass.value, over);
    expect(bypass.opens).toBe(1);
    expect(cache.has(over.file)).toBe(false);
    expect(retained()).toEqual({ count: 9, bytes: 4 * 2 * NORMAL + 3 * 2 * MEDIUM + 2 * ENTRY_CAP });
    expect(work(() => [...normals, first, second].forEach((fixture) => read(fixture, cache.get(fixture.file)!.nbytes))).opens).toBe(0);
  }, 30_000);

  test("a default window at the count bound evicts the oldest wide entry before any default window", () => {
    const head = write("count-normal-head", NORMAL);
    const older = write("count-medium-0", MEDIUM);
    const middle = Array.from({ length: 61 }, (_, index) => write(`count-normal-${index}`, NORMAL, index));
    const newer = write("count-medium-1", MEDIUM);
    read(head);
    read(older, MEDIUM);
    for (const fixture of middle) read(fixture);
    read(newer, MEDIUM);
    expect(cache.size).toBe(64);

    const arrivals = Array.from({ length: 3 }, (_, index) => write(`count-arrival-${index}`, NORMAL, 100 + index));
    read(arrivals[0]!);
    expect(cache.has(older.file)).toBe(false);
    expect(cache.has(head.file)).toBe(true);
    read(arrivals[1]!);
    expect(cache.has(newer.file)).toBe(false);
    expect(cache.has(head.file)).toBe(true);
    read(arrivals[2]!);
    expect([...cache.keys()]).toEqual([...middle, ...arrivals].map((fixture) => fixture.file));
    expect(retained()).toEqual({ count: 64, bytes: 64 * 2 * NORMAL });
  }, 30_000);

  test("an entry kept without a recorded weight counts as the widest and is evicted first", () => {
    const normal = write("legacy-normal", NORMAL);
    read(normal);
    const legacy = { ...cache.get(normal.file)! };
    Reflect.deleteProperty(legacy, "sourceBytes");
    const legacyPath = path.join(directory, "legacy-unweighed.jsonl");
    cache.set(legacyPath, legacy);
    const first = write("legacy-wide-0", WIDE, 1);
    const second = write("legacy-wide-1", WIDE, 2);
    read(first, WIDE);
    expect(cache.has(legacyPath)).toBe(true);
    read(second, WIDE);
    expect([...cache.keys()]).toEqual([normal.file, first.file, second.file]);
    expect(retained()).toEqual({ count: 3, bytes: 2 * NORMAL + 2 * ENTRY_CAP });
  }, 30_000);

  test("a replacement is charged once and an uncached read drops only an older revision of the same file", () => {
    const before = write("replace-before", NORMAL, 1);
    const after = write("replace-after", NORMAL, 2);
    let target = write("replace-target", MEDIUM, 3);
    read(before);
    read(target, MEDIUM);
    read(after);
    const order = [before.file, target.file, after.file];
    expect(retained()).toEqual({ count: 3, bytes: 4 * NORMAL + 2 * MEDIUM });

    // A grown revision replaces the entry in place and releases the old weight.
    target = write("replace-target", WIDE, 4);
    expectWhole(read(target, WIDE), target);
    expect([...cache.keys()]).toEqual(order);
    expect(retained()).toEqual({ count: 3, bytes: 4 * NORMAL + ENTRY_CAP });

    // Another window of the same revision replaces it with its own weight.
    const narrow = read(target);
    expect(narrow).toMatchObject({ complete: true, prefixTruncated: true });
    expect(narrow.records.map((record) => record.i)).toEqual([target.rows - 1]);
    expect(retained()).toEqual({ count: 3, bytes: 4 * NORMAL + cache.get(target.file)!.sourceBytes });
    expect(cache.get(target.file)?.sourceBytes).toBe(2 * 64 * KiB);

    // An oversized read of this revision keeps that window and returns whole.
    const wider = write("replace-target", WIDE + 1, 5);
    read(wider);
    const narrowWeight = cache.get(target.file)!.sourceBytes;
    expectWhole(read(wider, WIDE + 1), wider);
    expect(cache.get(target.file)).toMatchObject({ size: wider.size, mtimeMs: wider.mtimeMs, nbytes: 131_072, sourceBytes: narrowWeight });
    expect(work(() => read(wider)).opens).toBe(0);

    // An oversized read of a newer revision drops the entry that can no longer hit.
    const newest = write("replace-target", WIDE + 1, 6);
    expectWhole(read(newest, WIDE + 1), newest);
    expect([...cache.keys()]).toEqual([before.file, after.file]);
    expect(retained()).toEqual({ count: 2, bytes: 4 * NORMAL });

    // A failed read is returned unchanged and leaves the cache alone.
    read(before);
    fs.writeFileSync(before.file, "{broken}\n");
    const broken = fs.statSync(before.file);
    expect(tailRecordsResult(before.file, broken.size, broken.mtimeMs, WIDE)).toEqual({ records: [], complete: false, prefixTruncated: false, failure: "content" });
    expect([...cache.keys()]).toEqual([before.file, after.file]);
    expect(retained()).toEqual({ count: 2, bytes: 4 * NORMAL });
  }, 30_000);
});
