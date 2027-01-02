import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, jest, spyOn, test } from "bun:test";

import type { RuntimeEvent } from "./engineHost";
import { drainRuntimeEventSyncs, durableRuntimeEventTailSeq, FileRuntimeEventStore, readCodexRetirementTurnLedger, readHostTurnRecord, reconcileRuntimeEventCursor } from "./eventStore";
import { streamingVoiceDelivery } from "./voiceDelivery";

test("runtime event store durably replays ordered events and ignores a partial tail", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-events-"));
  const store = new FileRuntimeEventStore(directory);
  store.append("thread/unsafe", { kind: "session-status", status: "idle", seq: 1 });
  store.append("thread/unsafe", { kind: "turn-started", turnId: "turn-1", seq: 2 });
  const filename = path.join(directory, "thread%2Funsafe.jsonl");
  fs.appendFileSync(filename, "{partial");
  store.append("thread/unsafe", { kind: "turn-ended", turnId: "turn-1", status: "completed", seq: 3 });

  expect(store.load("thread/unsafe")).toEqual([
    { kind: "session-status", status: "idle", seq: 1 },
    { kind: "turn-started", turnId: "turn-1", seq: 2 },
    { kind: "turn-ended", turnId: "turn-1", status: "completed", seq: 3 },
  ]);
  expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
});

test("runtime event store durably replays realtime delivery progress and acknowledgement", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-voice-delivery-"));
  const store = new FileRuntimeEventStore(directory);
  store.append("voice-thread", {
    kind: "realtime-delivery-progress",
    deliveryId: "delivery-one",
    digest: "digest-one",
    responseIndex: 1,
    offset: 17,
    seq: 1,
  });
  store.append("voice-thread", {
    kind: "realtime-delivery-acknowledged",
    deliveryId: "delivery-one",
    digest: "digest-one",
    seq: 2,
  });

  expect(new FileRuntimeEventStore(directory).load("voice-thread")).toEqual([
    {
      kind: "realtime-delivery-progress",
      deliveryId: "delivery-one",
      digest: "digest-one",
      responseIndex: 1,
      offset: 17,
      seq: 1,
    },
    {
      kind: "realtime-delivery-acknowledged",
      deliveryId: "delivery-one",
      digest: "digest-one",
      seq: 2,
    },
  ]);
});

test("a full native read retains voice receipt bodies and detects a missing prefix before the latest turn", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "native-boundaries-"));
  try {
    const store = new FileRuntimeEventStore(directory);
    const key = "voice-fixture";
    store.append(key, { seq: 1, kind: "turn-started", turnId: "first" });
    store.append(key, { seq: 2, kind: "realtime-delivery-acknowledged", deliveryId: "spoken", digest: "first-body" });
    store.append(key, { seq: 3, kind: "turn-started", turnId: "next" });
    store.append(key, { seq: 4, kind: "realtime-delivery-progress", deliveryId: "spoken", digest: "edited-body", responseIndex: 0, offset: 1 });
    const seen: string[] = [];
    const read = () => readHostTurnRecord(key, { directory, frames: false, visitNewestFirst(event) {
      if (event.kind === "realtime-delivery-acknowledged" || event.kind === "realtime-delivery-progress") seen.push(event.digest);
    } });
    expect(read()).toMatchObject({ state: "read", lastSeq: 4, complete: true, turn: { turnId: "next", closed: null } });
    expect(seen).toEqual(["edited-body", "first-body"]);
    const filename = path.join(directory, key + ".jsonl");
    const records = fs.readFileSync(filename, "utf8").split("\n");
    fs.writeFileSync(filename, records.slice(1).join("\n"));
    expect(read()).toMatchObject({ state: "read", lastSeq: 4, complete: false });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("runtime event store durably replays a bounded streaming voice chunk", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-voice-chunk-"));
  const store = new FileRuntimeEventStore(directory);
  const delivery = streamingVoiceDelivery({
    sourceTurnId: "turn-voice",
    chunkIndex: 0,
    startOffset: 0,
    endOffset: 18,
    text: "A complete phrase.",
  });

  store.append("voice-thread", {
    kind: "voice-chunk",
    turnId: "turn-voice",
    delivery,
    seq: 1,
  });

  expect(new FileRuntimeEventStore(directory).load("voice-thread")).toEqual([{
    kind: "voice-chunk",
    turnId: "turn-voice",
    delivery,
    seq: 1,
  }]);
});

test("runtime event store repairs a crash tail after the production 942-record contiguous prefix", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-crash-tail-"));
  const filename = path.join(directory, "crash-tail.jsonl");
  const prefix = Array.from({ length: 942 }, (_, index) => JSON.stringify({
    kind: "session-status",
    status: "idle",
    seq: index + 1,
  })).join("\n");
  fs.writeFileSync(filename, `${prefix}\n{\"kind\":\"session-status\",\"status\":`, { mode: 0o600 });
  const store = new FileRuntimeEventStore(directory);

  store.append("crash-tail", { kind: "turn-started", turnId: "recovered-turn", seq: 943 });

  const restored = store.load("crash-tail");
  expect(restored).toHaveLength(943);
  expect(restored.slice(-2)).toEqual([
    { kind: "session-status", status: "idle", seq: 942 },
    { kind: "turn-started", turnId: "recovered-turn", seq: 943 },
  ]);
  expect(fs.readFileSync(filename, "utf8").endsWith("\n")).toBeTrue();
});

test("runtime event store fails closed on gaps, duplicates, and malformed middle records", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-gaps-"));
  const filename = path.join(directory, "gap-thread.jsonl");
  fs.writeFileSync(filename, [
    JSON.stringify({ kind: "session-status", status: "idle", seq: 1 }),
    JSON.stringify({ kind: "turn-ended", turnId: "turn-1", status: "completed", seq: 3 }),
    "",
  ].join("\n"));
  const store = new FileRuntimeEventStore(directory);
  expect(() => store.load("gap-thread")).toThrow("sequence gap after 1");

  fs.writeFileSync(filename, [
    JSON.stringify({ kind: "session-status", status: "idle", seq: 1 }),
    JSON.stringify({ kind: "session-status", status: "active", seq: 1 }),
    "",
  ].join("\n"));
  expect(() => store.load("gap-thread")).toThrow("sequence gap after 1");

  fs.writeFileSync(filename, `${JSON.stringify({ kind: "session-status", status: "idle", seq: 1 })}\n{broken}\n`);
  expect(() => store.load("gap-thread")).toThrow("malformed JSON");
});

test("runtime event store appends without re-reading the owned ledger (#367 live-turn starvation)", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-hot-"));
  const store = new FileRuntimeEventStore(directory);
  store.append("hot-thread", { kind: "session-status", status: "idle", seq: 1 });

  const reads = spyOn(fs, "readFileSync");
  try {
    for (let seq = 2; seq <= 200; seq += 1) {
      store.append("hot-thread", { kind: "delta", turnId: "turn-1", text: "streamed structured output", seq });
    }
    expect(reads.mock.calls.length).toBe(0);
  } finally {
    reads.mockRestore();
  }
  const events = store.load("hot-thread");
  expect(events).toHaveLength(200);
  expect(events.at(-1)).toEqual({ kind: "delta", turnId: "turn-1", text: "streamed structured output", seq: 200 });
});

test("runtime event store reuses a stable ledger across repeated host instances", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-adoption-"));
  const filename = path.join(directory, "adopted-thread.jsonl");
  fs.writeFileSync(filename, [
    JSON.stringify({ kind: "session-status", status: "idle", seq: 1 }),
    JSON.stringify({ kind: "turn-started", turnId: "turn-1", seq: 2 }),
    "",
  ].join("\n"), { mode: 0o600 });

  const reads = spyOn(fs, "readFileSync");
  try {
    expect(new FileRuntimeEventStore(directory).load("adopted-thread")).toHaveLength(2);
    expect(new FileRuntimeEventStore(directory).load("adopted-thread")).toHaveLength(2);
    new FileRuntimeEventStore(directory).append("adopted-thread", {
      kind: "turn-ended",
      turnId: "turn-1",
      status: "completed",
      seq: 3,
    });
    expect(reads.mock.calls.filter(([target]) => target === filename)).toHaveLength(1);
  } finally {
    reads.mockRestore();
  }
});

test("runtime event store derives its durable tail once and re-reconciles only on external divergence", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-tail-"));
  const filename = path.join(directory, "owned-thread.jsonl");
  fs.writeFileSync(filename, [
    JSON.stringify({ kind: "session-status", status: "idle", seq: 1 }),
    JSON.stringify({ kind: "turn-started", turnId: "turn-1", seq: 2 }),
    "",
  ].join("\n"), { mode: 0o600 });

  const store = new FileRuntimeEventStore(directory);
  expect(() => store.append("owned-thread", { kind: "turn-ended", turnId: "turn-1", status: "completed", seq: 4 }))
    .toThrow("sequence gap after 2");
  store.append("owned-thread", { kind: "turn-ended", turnId: "turn-1", status: "completed", seq: 3 });

  fs.writeFileSync(filename, `${JSON.stringify({ kind: "session-status", status: "idle", seq: 1 })}\n`, { mode: 0o600 });
  store.append("owned-thread", { kind: "turn-started", turnId: "turn-2", seq: 2 });

  expect(store.load("owned-thread")).toEqual([
    { kind: "session-status", status: "idle", seq: 1 },
    { kind: "turn-started", turnId: "turn-2", seq: 2 },
  ]);
});

test("runtime event store rejects a non-contiguous append", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-append-"));
  const store = new FileRuntimeEventStore(directory);
  store.append("append-thread", { kind: "session-status", status: "idle", seq: 1 });
  expect(() => store.append("append-thread", { kind: "turn-started", turnId: "turn-3", seq: 3 }))
    .toThrow("sequence gap after 1");
  expect(store.load("append-thread")).toEqual([{ kind: "session-status", status: "idle", seq: 1 }]);
});

test.each([2_906, 2_908])("runtime cursor recovery diagnoses registry cursor %i against durable tail 2907", (registryCursor) => {
  const diagnostics: unknown[] = [];
  const cursor = reconcileRuntimeEventCursor(
    "019f64a8-cfee-\x37b20-9a5a-259f13192ed1",
    2_907,
    registryCursor,
    (diagnostic) => diagnostics.push(diagnostic),
  );

  expect(cursor).toBe(2_907);
  expect(diagnostics).toEqual([{
    kind: "runtime-event-cursor-recovery",
    sessionId: "019f64a8-cfee-\x37b20-9a5a-259f13192ed1",
    durableTailSeq: 2_907,
    registryCursor,
    chosenNextSeq: 2_908,
    action: "use-durable-tail",
    relation: registryCursor < 2_907 ? "registry-behind" : "registry-ahead",
  }]);
});

test("runtime cursor recovery retains an established registry watermark when the durable ledger is empty", () => {
  const diagnostics: unknown[] = [];

  expect(reconcileRuntimeEventCursor("legacy-session", 0, 12, (diagnostic) => diagnostics.push(diagnostic))).toBe(12);
  expect(diagnostics).toEqual([expect.objectContaining({
    sessionId: "legacy-session",
    durableTailSeq: 0,
    registryCursor: 12,
    chosenNextSeq: 13,
    action: "use-registry-cursor",
    relation: "durable-ledger-empty",
  })]);
});

test("runtime cursor diagnostics stay bounded and cannot fail ledger recovery", () => {
  const diagnostics: Array<{ sessionId: string }> = [];
  const cursor = reconcileRuntimeEventCursor("s".repeat(500), 2_907, 2_908, (value) => {
    diagnostics.push(value);
    throw new Error("diagnostic sink unavailable");
  });

  expect(cursor).toBe(2_907);
  expect(diagnostics[0]?.sessionId).toHaveLength(160);
});

test.each([
  { durableTailSeq: Number.MAX_SAFE_INTEGER, registryCursor: Number.MAX_SAFE_INTEGER },
  { durableTailSeq: 0, registryCursor: Number.MAX_SAFE_INTEGER },
])("runtime cursor recovery rejects an exhausted authoritative cursor", ({ durableTailSeq, registryCursor }) => {
  expect(() => reconcileRuntimeEventCursor("exhausted-session", durableTailSeq, registryCursor))
    .toThrow("runtime event cursor cannot advance safely");
});

test.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "runtime cursor recovery rejects invalid registry cursor %p",
  (registryCursor) => {
    expect(() => reconcileRuntimeEventCursor("invalid-cursor", 0, registryCursor))
      .toThrow("runtime event registry cursor is invalid");
  },
);

test.each([1.5, Number.MAX_SAFE_INTEGER + 1])("runtime event store rejects unsafe append sequence %p", (seq) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-unsafe-append-"));
  const store = new FileRuntimeEventStore(directory);
  expect(() => store.append("unsafe-append", { kind: "session-status", status: "idle", seq } as RuntimeEvent))
    .toThrow("runtime event ledger append event is invalid");
  expect(store.load("unsafe-append")).toEqual([]);
});

test("runtime event store rejects every structurally invalid event variant", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-shapes-"));
  const filename = path.join(directory, "shape-thread.jsonl");
  const store = new FileRuntimeEventStore(directory);
  const invalid = [
    { kind: "unknown", seq: 1 },
    { kind: "turn-started", seq: 1 },
    { kind: "turn-started", turnId: "", seq: 1 },
    { kind: "delta", turnId: "turn-1", seq: 1 },
    { kind: "delta", turnId: "", text: "chunk", seq: 1 },
    { kind: "item", turnId: "turn-1", phase: "completed", seq: 1 },
    { kind: "item", turnId: "", item: {}, phase: "completed", seq: 1 },
    { kind: "voice-chunk", turnId: "turn-1", delivery: {}, seq: 1 },
    {
      kind: "voice-chunk",
      turnId: "turn-other",
      delivery: streamingVoiceDelivery({
        sourceTurnId: "turn-1",
        chunkIndex: 0,
        startOffset: 0,
        endOffset: 5,
        text: "hello",
      }),
      seq: 1,
    },
    { kind: "turn-ended", turnId: "turn-1", status: "success", seq: 1 },
    { kind: "attention", id: "approval-1", attention: {}, seq: 1 },
    { kind: "attention", id: "", method: "approval", attention: {}, seq: 1 },
    { kind: "attention-resolved", id: "approval-1", resolution: "unknown", seq: 1 },
    { kind: "limits", seq: 1 },
    { kind: "session-status", status: "active", activeFlags: [42], seq: 1 },
    { kind: "session-status", status: "active", activeFlags: [""], seq: 1 },
  ];
  for (const event of invalid) {
    fs.writeFileSync(filename, `${JSON.stringify(event)}\n`);
    expect(() => store.load("shape-thread")).toThrow("invalid event");
  }
});

test("the durable event tail reports the last complete record and separates unknown from empty", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-tail-"));
  const store = new FileRuntimeEventStore(directory);
  /* A ledger nobody has written is empty, and empty is a fact: a determined 0,
     never an undetermined answer. */
  expect(durableRuntimeEventTailSeq("thread-missing", directory)).toEqual({ determined: true, value: 0 });

  store.append("thread-tail", { kind: "session-status", status: "idle", seq: 1 });
  store.append("thread-tail", { kind: "turn-started", turnId: "turn-1", seq: 2 });
  expect(durableRuntimeEventTailSeq("thread-tail", directory)).toEqual({ determined: true, value: 2 });

  /* A torn append is not durable, so the tail is the last complete record. */
  fs.appendFileSync(path.join(directory, "thread-tail.jsonl"), '{"kind":"delta","turnId":"turn-1"');
  expect(durableRuntimeEventTailSeq("thread-tail", directory)).toEqual({ determined: true, value: 2 });

  /* A tail that is not an event at all is undetermined, and a caller deciding
     whether a host may be retired must not read that as nothing. */
  fs.writeFileSync(path.join(directory, "thread-broken.jsonl"), "not json\n");
  expect(durableRuntimeEventTailSeq("thread-broken", directory)).toMatchObject({ determined: false });

  /* A file holding only an unterminated append holds no complete record, and
     that too is a fact rather than an unknown. */
  fs.writeFileSync(path.join(directory, "thread-torn-only.jsonl"), '{"kind":"delta"');
  expect(durableRuntimeEventTailSeq("thread-torn-only", directory)).toEqual({ determined: true, value: 0 });
});

test("a final record larger than the probe's read step is still read, not reported unknown", () => {
  /* #747 round 3: the probe read a fixed 64 KiB window and gave up when it held
     no complete line, so a WELL-FORMED ledger whose last record was bigger than
     the window answered "unknown" — and unknown is an input the retirement
     predicate has to refuse on, permanently, for that ledger. The scan steps
     backwards to the record boundary instead, so record size is not a limit. */
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-event-tail-large-"));
  const store = new FileRuntimeEventStore(directory);
  store.append("thread-large", { kind: "session-status", status: "idle", seq: 1 });
  store.append("thread-large", {
    kind: "delta",
    turnId: "turn-1",
    /* 200 KiB, past the old window by more than three times. */
    text: "x".repeat(200 * 1024),
    seq: 2,
  });
  expect(fs.statSync(path.join(directory, "thread-large.jsonl")).size).toBeGreaterThan(200 * 1024);
  expect(durableRuntimeEventTailSeq("thread-large", directory)).toEqual({ determined: true, value: 2 });

  /* And when the big record is the only one, so the scan runs off the front of
     the file rather than finding a preceding boundary. */
  store.append("thread-only-large", { kind: "delta", turnId: "turn-1", text: "y".repeat(200 * 1024), seq: 1 });
  expect(durableRuntimeEventTailSeq("thread-only-large", directory)).toEqual({ determined: true, value: 1 });
});

/* The host's own turn record, as restart cut recognition reads it
   (docs/design/restart-cut-recognition.md). */
function turnLedger(events: Array<Record<string, unknown>>): { directory: string; filename: string; store: FileRuntimeEventStore } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-host-turn-record-"));
  const store = new FileRuntimeEventStore(directory);
  events.forEach((event, index) => store.append("session", { ...event, seq: index + 1 } as RuntimeEvent));
  return { directory, filename: path.join(directory, "session.jsonl"), store };
}

function frame(uuid: string, type: "user" | "assistant", turnId: string | null): Record<string, unknown> {
  return { kind: "item", turnId, phase: "completed", item: { type, uuid, timestamp: "2026-10-07T00:00:00.000Z", message: { content: "x" } } };
}

test.each(["idle-before-terminal", "idle-after-terminal"] as const)("Codex retirement correlates a large turn's %s checkpoint", async order => {
  const events = [
    { kind: "turn-started", turnId: "turn-one" },
    { kind: "delta", turnId: "turn-one", text: "x".repeat(256 * 1024) },
    ...(order === "idle-before-terminal" ? [{ kind: "session-status", status: "idle" }] : []),
    { kind: "turn-ended", turnId: "turn-one", status: "completed" },
    ...(order === "idle-after-terminal" ? [{ kind: "session-status", status: "idle" }] : []),
  ];
  const { directory } = turnLedger(events);
  expect(await readCodexRetirementTurnLedger("session", "turn-one", events.length, directory)).toMatchObject({ status: "completed" });
});

test("Codex retirement rejects a mismatched idle checkpoint and newer work", async () => {
  for (const events of [
    [
      { kind: "turn-started", turnId: "turn-one" },
      { kind: "session-status", status: "active" },
      { kind: "turn-ended", turnId: "turn-one", status: "completed" },
    ],
    [
      { kind: "turn-started", turnId: "turn-one" },
      { kind: "turn-ended", turnId: "turn-one", status: "completed" },
      { kind: "session-status", status: "idle" },
      { kind: "turn-started", turnId: "turn-two" },
    ],
  ]) {
    const { directory } = turnLedger(events);
    expect(await readCodexRetirementTurnLedger("session", "turn-one", events.length, directory)).toBeNull();
  }
});

test("the host turn record of a session with no ledger is absent", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-host-turn-record-"));
  expect(readHostTurnRecord("session", { directory })).toEqual({ state: "absent" });
});

test.each([
  { closed: "a turn-ended for it", events: [{ kind: "turn-ended", turnId: "T1", status: "completed" }], by: "turn-ended", status: "completed" },
  { closed: "an adopting host's error end", events: [{ kind: "turn-ended", turnId: "T1", status: "error" }], by: "turn-ended", status: "error" },
  { closed: "the host stopping hosting", events: [{ kind: "session-status", status: "unhosted" }], by: "session-status", status: null },
  { closed: "the host dying", events: [{ kind: "session-status", status: "dead" }], by: "session-status", status: null },
] as const)("the host turn record reads a turn closed by $closed", ({ events, by, status }) => {
  const { directory } = turnLedger([{ kind: "turn-started", turnId: "T1" }, ...events]);
  expect(readHostTurnRecord("session", { directory })).toMatchObject({
    state: "read", turn: { turnId: "T1", closed: { by, status } },
  });
});

test("the host turn record reads the newest turn open, with the frames recorded before and after its start", () => {
  const { directory, filename } = turnLedger([
    { kind: "turn-started", turnId: "T1" },
    frame("u1", "user", "T1"),
    { kind: "delta", turnId: "T1", text: "thinking" },
    frame("a1", "assistant", "T1"),
    { kind: "turn-ended", turnId: "T1", status: "completed" },
    { kind: "session-status", status: "idle" },
    frame("a2", "assistant", null),
    { kind: "turn-started", turnId: "T2" },
    frame("u3", "user", "T2"),
  ]);
  const read = readHostTurnRecord("session", { directory });
  expect(read).toMatchObject({
    state: "read",
    turn: { turnId: "T2", closed: null },
    framesBefore: [
      { uuid: "u1", type: "user", turnId: "T1", timestamp: "2026-10-07T00:00:00.000Z" },
      { uuid: "a1", type: "assistant", turnId: "T1" },
      { uuid: "a2", type: "assistant", turnId: null },
    ],
    framesAfter: [{ uuid: "u3", type: "user", turnId: "T2" }],
  });
  if (read.state !== "read") throw new Error("the ledger was not read");
  expect(read.mtimeMs).toBe(fs.statSync(filename).mtimeMs);
});

test("a host turn record read without frames stops at the newest turn's start", () => {
  const { directory } = turnLedger([
    { kind: "turn-started", turnId: "T1" },
    frame("a1", "assistant", "T1"),
    { kind: "turn-ended", turnId: "T1", status: "completed" },
    { kind: "turn-started", turnId: "T2" },
    { kind: "delta", turnId: "T2", text: "thinking" },
  ]);
  expect(readHostTurnRecord("session", { directory, frames: false })).toMatchObject({
    state: "read", turn: { turnId: "T2", closed: null }, framesBefore: [], framesAfter: [],
  });
});

test("the host turn record splits frames at the event that closed the turn, and reads a ledger with no turn", () => {
  const closed = turnLedger([
    { kind: "turn-started", turnId: "T1" },
    frame("a1", "assistant", "T1"),
    { kind: "turn-ended", turnId: "T1", status: "completed" },
    frame("a2", "assistant", null),
  ]);
  expect(readHostTurnRecord("session", { directory: closed.directory })).toMatchObject({
    state: "read", turn: { turnId: "T1", closed: { by: "turn-ended", status: "completed" } },
    framesBefore: [{ uuid: "a1" }], framesAfter: [{ uuid: "a2", turnId: null }],
  });
  const none = turnLedger([{ kind: "session-status", status: "idle" }]);
  expect(readHostTurnRecord("session", { directory: none.directory })).toMatchObject({ state: "read", turn: null });
});

test("the host turn record ignores a torn final line and refuses a malformed complete record", () => {
  const torn = turnLedger([{ kind: "turn-started", turnId: "T1" }]);
  fs.appendFileSync(torn.filename, '{"kind":"turn-ended","turnId":"T1","sta');
  expect(readHostTurnRecord("session", { directory: torn.directory })).toMatchObject({
    state: "read", turn: { turnId: "T1", closed: null },
  });
  const malformed = turnLedger([{ kind: "turn-started", turnId: "T1" }]);
  fs.appendFileSync(malformed.filename, '{"kind":"turn-ended","turnId":\n');
  expect(readHostTurnRecord("session", { directory: malformed.directory }).state).toBe("unreadable");
});

test.each([
  { shape: "a gap where the turn's end could be", seqs: [1, 3], events: [{ kind: "turn-started", turnId: "T1" }, { kind: "session-status", status: "idle" }] },
  { shape: "a repeated sequence", seqs: [1, 2, 2], events: [{ kind: "turn-started", turnId: "T1" }, { kind: "session-status", status: "idle" }, { kind: "session-status", status: "idle" }] },
  { shape: "a gap among the skipped deltas", seqs: [1, 2, 4, 5], events: [{ kind: "turn-started", turnId: "T1" }, { kind: "delta", turnId: "T1", text: "a" }, { kind: "delta", turnId: "T1", text: "\"seq\":3}" }, { kind: "session-status", status: "idle" }] },
  { shape: "an invalid event", seqs: [1, 2], events: [{ kind: "turn-started", turnId: "T1" }, { kind: "session-status", status: "asleep" }] },
  { shape: "a record with no sequence", seqs: [1, null], events: [{ kind: "turn-started", turnId: "T1" }, { kind: "session-status", status: "idle" }] },
] as const)("a host turn record holding $shape is unreadable, as the store's own load refuses it", ({ seqs, events }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-host-turn-record-"));
  const filename = path.join(directory, "session.jsonl");
  fs.writeFileSync(filename, events.map((event, index) =>
    `${JSON.stringify(seqs[index] === null ? event : { ...event, seq: seqs[index] })}\n`).join(""));
  expect(readHostTurnRecord("session", { directory }).state).toBe("unreadable");
  expect(() => new FileRuntimeEventStore(directory).load("session")).toThrow();
  /* Repaired, the same file decides. */
  fs.writeFileSync(filename, events.slice(0, 1).map((event) => `${JSON.stringify({ ...event, seq: 1 })}\n`).join(""));
  expect(readHostTurnRecord("session", { directory })).toMatchObject({ state: "read", turn: { turnId: "T1", closed: null } });
});

test.each([
  { shape: "names no turn", line: '{"kind":"delta","text":"lost turn id","seq":2}' },
  { shape: "carries no text", line: '{"kind":"delta","turnId":"T1","text":27,"seq":2}' },
  { shape: "is not JSON", line: '{"kind":"delta","turnId":"T1","text":BROKEN,"seq":2}' },
] as const)("a host turn record holding a delta that $shape is unreadable, as the store's own load refuses it", ({ line }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-host-turn-record-"));
  fs.writeFileSync(path.join(directory, "session.jsonl"), [
    JSON.stringify({ kind: "turn-started", turnId: "T1", seq: 1 }),
    line,
    JSON.stringify({ kind: "session-status", status: "active", seq: 3 }),
  ].map((text) => `${text}\n`).join(""));
  expect(readHostTurnRecord("session", { directory }).state).toBe("unreadable");
  expect(() => new FileRuntimeEventStore(directory).load("session")).toThrow();
});

test("a host turn record checks the sequence of the deltas it skips, whatever their text holds", () => {
  const { directory } = turnLedger([
    { kind: "turn-started", turnId: "T1" },
    { kind: "delta", turnId: "T1", text: "quoted \"seq\":99} inside" },
    { kind: "delta", turnId: "T1", text: "more" },
  ]);
  expect(readHostTurnRecord("session", { directory })).toMatchObject({ state: "read", turn: { turnId: "T1", closed: null } });
});

test("a host turn record whose file was appended to or replaced between the read and the stat is unreadable", () => {
  const appended = turnLedger([
    { kind: "turn-started", turnId: "T1" },
    { kind: "turn-ended", turnId: "T1", status: "completed" },
  ]);
  expect(readHostTurnRecord("session", {
    directory: appended.directory,
    afterRead: () => appended.store.append("session", { kind: "turn-started", turnId: "T2", seq: 3 }),
  }).state).toBe("unreadable");
  /* The file reads still afterwards, and shows the turn the first read missed. */
  expect(readHostTurnRecord("session", { directory: appended.directory })).toMatchObject({
    state: "read", turn: { turnId: "T2", closed: null },
  });

  const replaced = turnLedger([{ kind: "turn-started", turnId: "T1" }]);
  expect(readHostTurnRecord("session", {
    directory: replaced.directory,
    afterRead: () => {
      const contents = fs.readFileSync(replaced.filename);
      fs.rmSync(replaced.filename);
      fs.writeFileSync(replaced.filename, contents);
    },
  }).state).toBe("unreadable");
});


test("the host turn record exposes an idle checkpoint and its closing sequence without accepting a torn suffix", () => {
  const { directory, filename } = turnLedger([
    { kind: "turn-started", turnId: "closed-turn" },
    frame("last-tool-result", "user", "closed-turn"),
    { kind: "turn-ended", turnId: "closed-turn", status: "error" },
    { kind: "session-status", status: "idle" },
  ]);
  expect(readHostTurnRecord("session", { directory })).toMatchObject({
    state: "read", complete: true, lastSeq: 4, lastActivitySeq: 3, latestStatus: { status: "idle", seq: 4 },
    turn: { turnId: "closed-turn", closed: { by: "turn-ended", status: "error", seq: 3 } },
  });
  fs.appendFileSync(filename, '{"kind":"turn-started"');
  // Existing restart/drain callers still read the stable prefix; progression
  // can now distinguish it from a complete current-writer checkpoint.
  expect(readHostTurnRecord("session", { directory })).toMatchObject({
    state: "read", complete: false, lastSeq: 4, turn: { closed: { status: "error", seq: 3 } },
  });
});


test("Claude result correlation round-trips with legacy rows and repairs a torn tail", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-result-events-"));
  try {
    const store = new FileRuntimeEventStore(directory);
    const legacy: RuntimeEvent = { kind: "turn-ended", turnId: "legacy", status: "completed", seq: 1 };
    const current: RuntimeEvent = { kind: "turn-ended", turnId: "current", status: "error", claudeResultUuid: "result-one", seq: 2 };
    store.append("session", legacy);
    fs.appendFileSync(path.join(directory, "session.jsonl"), "{torn");
    store.append("session", current);
    expect(new FileRuntimeEventStore(directory).load("session")).toEqual([legacy, current]);
    for (const value of [null, 4, "", "r".repeat(129)]) {
      const malformed = { ...current, seq: 3, claudeResultUuid: value };
      fs.appendFileSync(path.join(directory, "session.jsonl"), JSON.stringify(malformed) + "\n");
      expect(() => new FileRuntimeEventStore(directory).load("session")).toThrow("runtime event ledger contains an invalid event");
      fs.writeFileSync(path.join(directory, "session.jsonl"), [legacy, current].map(e => JSON.stringify(e)).join("\n") + "\n");
    }
    const bounded: RuntimeEvent = { ...current, claudeResultUuid: "r".repeat(128), seq: 3 };
    store.append("session", bounded);
    expect(new FileRuntimeEventStore(directory).load("session").at(-1)).toEqual(bounded);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

function pinFixture(seeded: number, age = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pinned-tail-events-"));
  const threadId = `thread-${seeded}`;
  const store = new FileRuntimeEventStore(directory);
  for (let seq = 1; seq <= seeded; seq++) store.append(threadId, { kind: "session-status", status: "idle", seq });
  const file = store.ledgerPath(threadId);
  // A file modified moments ago may share its timestamps with a rewrite, so the
  // store proves it from bytes. An aged file is proven from its stat identity.
  if (age) { const old = new Date(Date.now() - 60_000); fs.utimesSync(file, old, old); }
  return { directory, threadId, store, file };
}
const idle = (seq: number) => ({ kind: "session-status", status: "idle", seq }) as const;
const cachedEvents = (store: FileRuntimeEventStore, threadId: string) =>
  (globalThis as { __llvRuntimeEventLedgers?: Map<string, { events: unknown[] }> })
    .__llvRuntimeEventLedgers?.get(store.ledgerPath(threadId))?.events.length ?? 0;

test("a pinned ledger frees its parsed records and appends without reading the file again", () => {
  const { directory, threadId, store } = pinFixture(5);
  try {
    store.load(threadId);
    expect(cachedEvents(store, threadId)).toBe(5);
    expect(store.loadPinned(threadId).map(event => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(cachedEvents(store, threadId)).toBe(0);
    const load = spyOn(store, "load");
    const read = spyOn(fs, "readFileSync");
    for (let seq = 6; seq <= 20; seq++) store.append(threadId, idle(seq));
    expect(load).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(cachedEvents(store, threadId)).toBe(0);
    // The appends were just made, so the proof reads the pinned bytes back once
    // through a descriptor; it never parses the ledger again.
    expect(() => store.verifyPinned(threadId)).not.toThrow();
    expect(new FileRuntimeEventStore(directory).load(threadId).map(event => event.seq)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    // The tail is the validated one: a gap is still refused without a replay.
    expect(() => store.append(threadId, idle(22))).toThrow("sequence gap after 20");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a pinned read parses the ledger once whether or not the file was just written", () => {
  for (const age of [true, false]) {
    const { directory, threadId, store } = pinFixture(4, age);
    try {
      const load = spyOn(store, "load");
      expect(store.loadPinned(threadId)).toHaveLength(4);
      store.append(threadId, idle(5));
      store.append(threadId, idle(6));
      store.verifyPinned(threadId);
      expect(load).not.toHaveBeenCalled();
      expect(cachedEvents(store, threadId)).toBe(0);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test.each([
  { name: "unlinked", damage: (file: string) => fs.unlinkSync(file), left: undefined },
  { name: "truncated to zero bytes", damage: (file: string) => fs.truncateSync(file, 0), left: "" },
  { name: "replaced by a shorter ledger", left: `${JSON.stringify(idle(1))}\n`,
    damage: (file: string) => fs.writeFileSync(file, `${JSON.stringify(idle(1))}\n`) },
  { name: "replaced by a shorter ledger with a torn final record", left: `${JSON.stringify(idle(1))}\n{"kind"`,
    damage: (file: string) => fs.writeFileSync(file, `${JSON.stringify(idle(1))}\n{"kind"`) },
  { name: "shortened at the start with the same tail", left: undefined,
    damage: (file: string) => fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n").slice(1).join("\n")) },
  { name: "rewritten in its first record with the same length and tail", left: undefined,
    damage: (file: string) => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/idle/, "dead")) },
  { name: "rewritten in its last record only", left: undefined,
    damage: (file: string) => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/idle","seq":3\}\n$/, 'dead","seq":3}\n')) },
])("a pinned ledger $name refuses the next append and leaves what is on disk untouched", ({ damage, left }) => {
  for (const age of [true, false]) {
    const { directory, threadId, store, file } = pinFixture(3, age);
    try {
      store.loadPinned(threadId);
      damage(file);
      const damaged = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
      if (left !== undefined || damaged === undefined) expect(damaged).toBe(left);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(() => store.append(threadId, idle(4))).toThrow("lost the records pinned through sequence 3");
        expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined).toBe(damaged);
      }
      expect(() => store.verifyPinned(threadId)).toThrow("lost the records pinned through sequence 3");
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test("a pinned ledger refuses records it did not append, before and after its own appends", () => {
  for (const age of [true, false]) {
    const { directory, threadId, store, file } = pinFixture(3, age);
    try {
      store.loadPinned(threadId);
      store.append(threadId, idle(4));
      expect(() => store.verifyPinned(threadId)).not.toThrow();
      // Another writer extends the file: the next append and the proof both refuse it.
      fs.appendFileSync(file, `${JSON.stringify(idle(5))}\n`);
      const extended = fs.readFileSync(file, "utf8");
      expect(() => store.append(threadId, idle(5))).toThrow("holds records this host did not append");
      expect(() => store.verifyPinned(threadId)).toThrow("holds records this host did not append");
      expect(fs.readFileSync(file, "utf8")).toBe(extended);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test("a record this store appended and another writer rewrote fails the proof", () => {
  for (const age of [true, false]) {
    const { directory, threadId, store, file } = pinFixture(3, age);
    try {
      store.loadPinned(threadId);
      store.append(threadId, idle(4));
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/idle","seq":4\}/, 'dead","seq":4}'));
      expect(() => store.verifyPinned(threadId)).toThrow("holds records this host did not append");
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test("an unpinned ledger accepts a replacement again", () => {
  const { directory, threadId, store, file } = pinFixture(3);
  try {
    store.loadPinned(threadId);
    store.unpin(threadId);
    fs.writeFileSync(file, `${JSON.stringify(idle(1))}\n`);
    store.append(threadId, idle(2));
    expect(store.load(threadId).map(event => event.seq)).toEqual([1, 2]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a pinned torn final record is repaired by the first append and becomes the pinned prefix", () => {
  const { directory, threadId, store, file } = pinFixture(3);
  try {
    fs.appendFileSync(file, '{"kind"');
    expect(store.loadPinned(threadId).map(event => event.seq)).toEqual([1, 2, 3]);
    store.append(threadId, idle(4));
    expect(store.load(threadId).map(event => event.seq)).toEqual([1, 2, 3, 4]);
    expect(cachedEvents(store, threadId)).toBe(4);
    store.verifyPinned(threadId);
    // A torn record that reads as a complete one is kept, not dropped.
    const kept = pinFixture(2);
    try {
      fs.appendFileSync(kept.file, JSON.stringify(idle(3)));
      expect(kept.store.loadPinned(kept.threadId).map(event => event.seq)).toEqual([1, 2, 3]);
      kept.store.append(kept.threadId, idle(4));
      expect(kept.store.load(kept.threadId).map(event => event.seq)).toEqual([1, 2, 3, 4]);
      kept.store.verifyPinned(kept.threadId);
    } finally { fs.rmSync(kept.directory, { recursive: true, force: true }); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a ledger pinned empty starts at any sequence and a later pin replaces the fence", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pinned-empty-events-"));
  try {
    const store = new FileRuntimeEventStore(directory);
    expect(store.loadPinned("thread")).toEqual([]);
    store.append("thread", idle(6));
    store.verifyPinned("thread");
    expect(store.loadPinned("thread").map(event => event.seq)).toEqual([6]);
    fs.unlinkSync(store.ledgerPath("thread"));
    expect(() => store.append("thread", idle(7))).toThrow("lost the records pinned through sequence 6");
    expect(store.loadPinned("thread")).toEqual([]);
    store.append("thread", idle(7));
    expect(store.load("thread").map(event => event.seq)).toEqual([7]);
    // A file another writer created while the ledger was pinned empty is not this store's to extend.
    expect(store.loadPinned("other")).toEqual([]);
    fs.writeFileSync(store.ledgerPath("other"), `${JSON.stringify(idle(1))}\n`);
    expect(() => store.append("other", idle(2))).toThrow("holds records this host did not append");
    expect(() => store.verifyPinned("other")).toThrow("holds records this host did not append");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("pinning a malformed or gapped ledger refuses it as load does", () => {
  const { directory, threadId, store, file } = pinFixture(2);
  try {
    fs.appendFileSync(file, `${JSON.stringify(idle(4))}\n`);
    expect(() => store.loadPinned(threadId)).toThrow("sequence gap after 2");
    fs.writeFileSync(file, "");
    expect(() => store.loadPinned(threadId)).toThrow("empty record");
    // A failed pin leaves nothing that fences a later writer.
    fs.writeFileSync(file, `${JSON.stringify(idle(1))}\n`);
    store.append(threadId, idle(2));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

/** Makes every stat of the ledger file report the timestamps it has now, as a rewrite within one clock tick would. */
function freezeTimestamps(file: string) {
  const frozen = fs.statSync(file);
  const original = fs.fstatSync.bind(fs);
  return spyOn(fs, "fstatSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
    const stats = (original as (...args: unknown[]) => fs.Stats)(fd, ...rest);
    if (stats.ino !== frozen.ino || stats.dev !== frozen.dev) return stats;
    return new Proxy(stats, { get: (target, key) => key === "mtimeMs" ? frozen.mtimeMs : key === "ctimeMs" ? frozen.ctimeMs : Reflect.get(target, key) });
  }) as typeof fs.fstatSync);
}

test("a same-size rewrite that shares its timestamps with the last append fails the proof", () => {
  const { directory, threadId, store, file } = pinFixture(3);
  const writer = fs.openSync(file, "r+");
  try {
    store.loadPinned(threadId);
    store.append(threadId, idle(4));
    const stat = freezeTimestamps(file);
    try {
      // A descriptor opened earlier rewrites the first record in place: same size, same timestamps.
      const original = fs.readFileSync(file);
      const rewritten = Buffer.from(original.toString("utf8").replace(/idle/, "dead"));
      expect(rewritten.length).toBe(original.length);
      fs.writeSync(writer, rewritten, 0, rewritten.length, 0);
      expect(() => store.append(threadId, idle(5))).toThrow("lost the records pinned through sequence 3");
      expect(() => store.appendPinnedBatch(threadId, [idle(5), idle(6)])).toThrow("lost the records pinned through sequence 3");
      expect(() => store.verifyPinned(threadId)).toThrow("lost the records pinned through sequence 3");
      expect(fs.readFileSync(file)).toEqual(rewritten);
    } finally { stat.mockRestore(); }
  } finally { fs.closeSync(writer); fs.rmSync(directory, { recursive: true, force: true }); }
});

/** Bytes read through descriptors while `run` executes: the cost of the proofs it makes. */
function bytesRead(run: () => void): number {
  const original = fs.readSync;
  let total = 0;
  const spy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
    const read = (original as (...inner: unknown[]) => number)(...args);
    total += read;
    return read;
  }) as typeof fs.readSync);
  try { run(); } finally { spy.mockRestore(); }
  return total;
}

/** A ledger of `count` records written in one piece, much longer than the two ends an append reads back. */
function longPinFixture(count: number, age = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pinned-long-events-"));
  const threadId = "thread-long";
  const store = new FileRuntimeEventStore(directory);
  const file = store.ledgerPath(threadId);
  fs.writeFileSync(file, Array.from({ length: count }, (_, index) => `${JSON.stringify(idle(index + 1))}\n`).join(""), { mode: 0o600 });
  if (age) { const old = new Date(Date.now() - 60_000); fs.utimesSync(file, old, old); }
  return { directory, threadId, store, file };
}
const PROBE_READ_LIMIT = 2 * 64 * 1024;

test("pinned appends after the first digest the prefix again only at the settle proof", () => {
  const { directory, threadId, store, file } = longPinFixture(40_000);
  try {
    const prefix = fs.statSync(file).size;
    expect(prefix).toBeGreaterThan(8 * PROBE_READ_LIMIT);
    store.loadPinned(threadId);
    let seq = 40_000;
    // The file was just written, so the first append proves the whole prefix from its bytes.
    expect(bytesRead(() => store.append(threadId, idle(++seq)))).toBeGreaterThanOrEqual(prefix);
    // Every later append follows this store's own, and reads back only the ends of the prefix.
    for (let write = 0; write < 20; write++) {
      expect(bytesRead(() => store.append(threadId, idle(++seq)))).toBeLessThanOrEqual(PROBE_READ_LIMIT);
    }
    expect(bytesRead(() => store.appendPinnedBatch(threadId, [idle(++seq), idle(++seq)]))).toBeLessThanOrEqual(PROBE_READ_LIMIT);
    // The settle proof is the one full pass.
    expect(bytesRead(() => store.verifyPinned(threadId))).toBeGreaterThanOrEqual(prefix);
    expect(new FileRuntimeEventStore(directory).load(threadId).map(event => event.seq)).toEqual(Array.from({ length: seq }, (_, index) => index + 1));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a same-size rewrite in the middle of a long prefix that shares the last append's timestamps fails the settle proof", () => {
  const { directory, threadId, store, file } = longPinFixture(40_000);
  const writer = fs.openSync(file, "r+");
  try {
    store.loadPinned(threadId);
    store.append(threadId, idle(40_001));
    const stat = freezeTimestamps(file);
    try {
      const original = fs.readFileSync(file);
      const middle = Math.floor(original.length / 2);
      const at = original.indexOf("idle", middle);
      expect(at).toBeGreaterThan(64 * 1024);
      expect(at).toBeLessThan(original.length - 64 * 1024);
      fs.writeSync(writer, Buffer.from("dead"), 0, 4, at);
      expect(fs.readFileSync(file).length).toBe(original.length);
      // Between full proofs an append reads back the ends only; the rewritten bytes are refused no later than the settle proof.
      expect(() => store.append(threadId, idle(40_002))).not.toThrow();
      expect(() => store.verifyPinned(threadId)).toThrow("lost the records pinned through sequence 40000");
    } finally { stat.mockRestore(); }
  } finally { fs.closeSync(writer); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a pinned batch checks every sequence before writing and survives reopen", () => {
  const { directory, threadId, store, file } = pinFixture(1, false);
  try {
    store.loadPinned(threadId);
    store.append(threadId, idle(2));
    const first = fs.readFileSync(file);
    expect(() => store.appendPinnedBatch(threadId, [idle(3), idle(5)])).toThrow("sequence gap after 3");
    expect(fs.readFileSync(file)).toEqual(first);
    store.appendPinnedBatch(threadId, [idle(3), idle(4)]);
    store.verifyPinned(threadId);
    store.unpin(threadId);
    expect(() => store.appendPinnedBatch(threadId, [idle(5)])).toThrow("no longer pinned");
    expect(new FileRuntimeEventStore(directory).load(threadId)).toEqual([1, 2, 3, 4].map(idle));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a proof that digests the prefix after an append keeps the validated tail for later appends", () => {
  const { directory, threadId, store, file } = pinFixture(3);
  try {
    store.loadPinned(threadId);
    store.append(threadId, idle(4));
    store.verifyPinned(threadId);
    store.unpin(threadId);
    const load = spyOn(store, "load");
    const read = spyOn(fs, "readFileSync");
    store.append(threadId, idle(5));
    store.append(threadId, idle(6));
    expect(load).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(new FileRuntimeEventStore(directory).load(threadId).map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(fs.existsSync(file)).toBe(true);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a pinned ledger with no append in the quiet period is proven from its stat identity alone", () => {
  const { directory, threadId, store } = pinFixture(3);
  try {
    store.loadPinned(threadId);
    const digest = spyOn(fs, "readSync");
    store.verifyPinned(threadId);
    expect(digest).not.toHaveBeenCalled();
    digest.mockRestore();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("only text and usage can wait for the next evidence sync", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-sync-"));
  const store = new FileRuntimeEventStore(directory);
  const synced = spyOn(fs, "fsync");
  try {
    const receipt = { wallAt: 1, elapsedAt: 1, bootEpoch: null };
    const events: RuntimeEvent[] = [
      { kind: "session-status", status: "active", seq: 1 },
      { kind: "turn-started", turnId: "turn", seq: 2 },
      { kind: "delta", turnId: "turn", text: "streamed", seq: 3 },
      { kind: "limits", snapshot: {}, seq: 4 },
      { kind: "delta", turnId: "turn", text: "evidence", codexSilence: receipt, seq: 5 },
      { kind: "item", turnId: "turn", phase: "completed", item: {}, seq: 6 },
      { kind: "attention", id: "ask", method: "ask", attention: {}, seq: 7 },
      { kind: "attention-resolved", id: "ask", resolution: "answered", seq: 8 },
      { kind: "realtime-delivery-progress", deliveryId: "delivery", digest: "digest", responseIndex: 0, offset: 1, seq: 9 },
      { kind: "realtime-delivery-acknowledged", deliveryId: "delivery", digest: "digest", seq: 10 },
      { kind: "native-queue-changed", threadId: "thread", seq: 11 },
      { kind: "voice-transcript", segmentId: "segment", role: "user", text: "said", final: true, realtimeSessionId: "voice", seq: 12 } as RuntimeEvent,
      { kind: "turn-ended", turnId: "turn", status: "completed", seq: 13 },
    ];
    for (const event of events) {
      const before = synced.mock.calls.length;
      store.append("thread", event);
      const deferred = event.seq === 3 || event.seq === 4;
      expect(synced.mock.calls.length - before).toBe(deferred ? 0 : 1);
      if (!deferred) await store.pendingSync("thread");
    }
    expect(new FileRuntimeEventStore(directory).load("thread")).toEqual(events);
  } finally { synced.mockRestore(); }
});

test("a power loss that drops unsynced text resumes from the last synced record", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-power-loss-"));
  const store = new FileRuntimeEventStore(directory);
  store.append("thread", { kind: "turn-started", turnId: "turn", seq: 1 });
  const durable = fs.statSync(path.join(directory, "thread.jsonl")).size;
  store.append("thread", { kind: "delta", turnId: "turn", text: "first", seq: 2 });
  store.append("thread", { kind: "delta", turnId: "turn", text: "second", seq: 3 });
  // The kernel had written part of the unsynced suffix when power was lost.
  fs.truncateSync(path.join(directory, "thread.jsonl"), durable + 20);

  const restarted = new FileRuntimeEventStore(directory);
  const tail = restarted.load("thread").at(-1)!.seq;
  const cursor = reconcileRuntimeEventCursor("thread", tail, 3, () => {});
  expect(cursor).toBe(1);
  restarted.append("thread", { kind: "session-status", status: "dead", seq: cursor + 1 });
  expect(restarted.load("thread").map(event => event.kind)).toEqual(["turn-started", "session-status"]);
});

test("an event reaches the kernel without waiting for a main-thread sync", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "event-sync-"));
  const store = new FileRuntimeEventStore(directory);
  const blocking = spyOn(fs, "fsyncSync");
  const dataBlocking = spyOn(fs, "fdatasyncSync");
  try {
    const event = { kind: "turn-started", turnId: "turn", seq: 1 } as const;
    store.append("thread", event);
    expect(new FileRuntimeEventStore(directory).load("thread")).toEqual([event]);
    expect(blocking).not.toHaveBeenCalled();
    expect(dataBlocking).not.toHaveBeenCalled();
    await store.pendingSync("thread");
  } finally {
    blocking.mockRestore();
    dataBlocking.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each(["success", "first failure", "second failure"])("one in-flight sync and one successor cover the ledger in order (%s)", async mode => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "event-batches-"));
  const store = new FileRuntimeEventStore(directory);
  const peer = new FileRuntimeEventStore(directory);
  const calls: { fd: number; done: (error: Error | null) => void }[] = [];
  const sync = spyOn(fs, "fsync").mockImplementation(((fd, done) => { calls.push({ fd, done }); }) as typeof fs.fsync);
  const result = (sync?: Promise<void>) => sync?.then(() => "saved", (error: Error) => error.message);
  try {
    store.append("thread", idle(1));
    const first = result(store.pendingSync("thread"));
    store.append("thread", idle(2));
    const second = peer.pendingSync("thread");
    for (let seq = 3; seq <= 64; seq++) store.append("thread", idle(seq));
    expect(store.pendingSync("thread")).toBe(second);
    expect(peer.load("thread")).toHaveLength(64);
    expect(calls).toHaveLength(1);
    let stopped = false;
    const drain = result(drainRuntimeEventSyncs().then(() => { stopped = true; }));
    calls[0]!.done(mode === "first failure" ? new Error(mode) : null);
    expect(() => fs.fstatSync(calls[0]!.fd)).toThrow();
    expect(await first).toBe(mode === "first failure" ? mode : "saved");
    expect(stopped).toBe(false);
    if (mode === "first failure") expect(calls).toHaveLength(1);
    else {
      expect(calls).toHaveLength(2);
      expect(peer.pendingSync("thread", 1)).toBeUndefined();
      expect(peer.pendingSync("thread", 2)).toBe(second);
      calls[1]!.done(mode === "second failure" ? new Error(mode) : null);
      expect(() => fs.fstatSync(calls[1]!.fd)).toThrow();
    }
    const expected = mode === "success" ? "saved" : mode;
    expect(await result(second)).toBe(expected);
    expect(await drain).toBe(expected);
    expect(stopped).toBe(mode === "success");
    if (!stopped) expect(await result(store.pendingSync("thread"))).toBe(mode);
  } finally {
    sync.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("streamed events flush on a fixed timer and a stalled sync cannot overlap or grant late credit", async () => {
  await drainRuntimeEventSyncs();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "event-deadline-"));
  const store = new FileRuntimeEventStore(directory);
  const calls: ((error: Error | null) => void)[] = [];
  const sync = spyOn(fs, "fsync").mockImplementation(((_fd, done) => { calls.push(done); }) as typeof fs.fsync);
  jest.useFakeTimers();
  try {
    store.append("stream", { kind: "delta", seq: 1, turnId: "turn", text: "hello" });
    jest.advanceTimersByTime(99);
    store.append("stream", { kind: "limits", seq: 2, snapshot: {} });
    expect(calls).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(calls).toHaveLength(1);
    store.append("stream", idle(3));
    const sync = store.pendingSync("stream")!;
    jest.advanceTimersByTime(250);
    let saved = false;
    void sync.then(() => { saved = true; }, () => {});
    expect(calls).toHaveLength(1);
    calls[0]!(null);
    expect(calls).toHaveLength(2);
    expect(saved).toBeFalse();
    calls[1]!(null);
    await sync;
    expect(saved).toBeTrue();
    store.append("other", idle(1));
    jest.advanceTimersByTime(30_000);
    await expect(store.pendingSync("other")!).rejects.toThrow("timed out");
    calls[2]!(null);
    await expect(store.pendingSync("other")!).rejects.toThrow("timed out");
  } finally {
    jest.useRealTimers();
    sync.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a replacement cannot receive sync credit for a displaced pending file", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "event-replacement-"));
  const store = new FileRuntimeEventStore(directory);
  const replacement = new FileRuntimeEventStore(directory);
  try {
    store.append("stream", { kind: "delta", seq: 1, turnId: "turn", text: "hello" });
    const displaced = store.pendingSync("stream")!;
    fs.renameSync(store.ledgerPath("stream"), path.join(directory, "old"));
    replacement.append("stream", idle(1));
    await expect(displaced).rejects.toThrow("changed before sync");
    await replacement.pendingSync("stream");
    expect(replacement.load("stream")).toEqual([idle(1)]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("continuous input submits text within budget without a timer tick", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "event-burst-"));
  const store = new FileRuntimeEventStore(directory);
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const started: number[] = [];
  const submit = fs.fsync.bind(fs);
  const sync = spyOn(fs, "fsync").mockImplementation(((fd, done) => {
    started.push(now);
    submit(fd, done);
  }) as typeof fs.fsync);
  try {
    for (let seq = 1; seq <= 301; seq++, now++) store.append("stream", { kind: "delta", seq, turnId: "turn", text: "a" });
    store.append("stream", idle(302));
    expect(started[0]).toBeLessThanOrEqual(250);
  } finally {
    clock.mockRestore();
    sync.mockRestore();
    await store.pendingSync("stream");
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const queued of [true, false]) test.each(["replace", "unlink", "truncate"])(
  `refuses %s of a ${queued ? "queued" : "submitted"} prefix without a later append`, async damage => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "event-prefix-"));
    const store = new FileRuntimeEventStore(directory);
    const file = store.ledgerPath("stream");
    const calls: Array<() => void> = [];
    const sync = spyOn(fs, "fsync").mockImplementation(((_fd, done) => { calls.push(() => done(null)); }) as typeof fs.fsync);
    const fstat = fs.fstatSync.bind(fs);
    const descriptor = spyOn(fs, "fstatSync");
    try {
      store.append("stream", idle(1));
      if (queued) store.append("stream", idle(2));
      const pending = store.pendingSync("stream")!;
      if (damage === "replace") {
        fs.renameSync(file, file + ".old");
        fs.copyFileSync(file + ".old", file);
      } else if (damage === "unlink") {
        // The descriptor still checks out when the path vanishes before stat.
        descriptor.mockImplementationOnce(((fd: number) => {
          const current = fstat(fd);
          fs.unlinkSync(file);
          return current;
        }) as typeof fs.fstatSync);
      } else fs.truncateSync(file, fs.statSync(file).size - 1);
      while (calls.length) calls.shift()!();
      if (damage === "unlink") {
        await expect(pending).rejects.toMatchObject({
          message: expect.stringContaining("runtime event ledger"),
          cause: { code: "ENOENT", syscall: "stat", path: file },
        });
      } else await expect(pending).rejects.toThrow("runtime event ledger changed during sync");
    } finally {
      descriptor.mockRestore();
      sync.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
