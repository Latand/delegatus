import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";

import { RuntimeJournal } from "@/runtime-host/journal";
import { claudeTranscriptPath } from "@/lib/agent/transcript";
import { FileClaudeDeliveryLedger, type ClaudeStreamBrokerHost } from "./claudeStreamBrokerHost";
import { admissionFixture } from "./fixtures/claudeNativeAdmission";
import { StructuredDeliveryQueue } from "./structuredDeliveryQueue";

/*
 * A message handed to a working Claude agent is confirmed from the recipient
 * transcript's own records. The broker, its ledger, the queue and the journal
 * are the production ones; a controlled process stands in for the CLI and the
 * test writes the records the CLI writes (shapes recorded from 2.1.354, all
 * text synthetic).
 */

const uuid = (ordinal: number) => ["00000000", "0000", "4000", "8000", String(ordinal).padStart(12, "0")].join("-");
const CHECK_MS = 20;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Record_ = Record<string, unknown>;
const attachment = (source: string, text: string, commandMode = "prompt"): Record_ => ({ type: "attachment", uuid: uuid(900), entrypoint: "sdk-cli",
  attachment: { type: "queued_command", commandMode, prompt: [{ type: "text", text }], source_uuid: source } });
const removal = (source: string, content: string, reason = "absorbed_mid_turn"): Record_ =>
  ({ type: "queue-operation", operation: "remove", reason, commandUuid: source, content });
const userRecord = (source: string, content: unknown, extra: Record_ = {}): Record_ =>
  ({ type: "user", uuid: source, message: { role: "user", content }, ...extra });
const enqueue: Record_ = { type: "queue-operation", operation: "enqueue" };
const assistant = (text: string): Record_ => ({ type: "assistant", uuid: uuid(901), message: { role: "assistant", content: [{ type: "text", text }] } });

async function working(session: number, timing: { queuedConfirmationMs?: number } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-arrival-"));
  const sessionId = uuid(session);
  const fixture = await admissionFixture(directory, sessionId, undefined, { arrivalCheckMs: CHECK_MS, ...timing });
  const transcript = claudeTranscriptPath(directory, sessionId, path.join(directory, "transcripts"));
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const write = (...records: Record_[]) => fs.appendFileSync(transcript, records.map(record =>
    JSON.stringify({ sessionId, timestamp: new Date().toISOString(), ...record }) + "\n").join(""));
  const host: ClaudeStreamBrokerHost = await fixture.open(false);
  cleanups.push(async () => { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); });
  const handOver = async (id: string, text: string) => {
    const before = fixture.wire.length;
    const receipt = host.send({ id, text });
    void receipt.catch(() => {});
    await fixture.until(() => fixture.wire.length === before + 1);
    return { receipt, uuid: String(fixture.wire.at(-1)!.uuid) };
  };
  expect(await host.send({ id: "running", text: "fixture running turn" })).toMatchObject({ outcome: "turn-started" });
  write(assistant("fixture tool call"));
  const rows = () => new FileClaudeDeliveryLedger(fixture.ledgerDirectory).load(sessionId);
  return { ...fixture, host, directory, sessionId, transcript, write, handOver, rows };
}

/** The receipt's state after enough checks to have read the transcript. */
async function settled(receipt: Promise<unknown>, withinMs = CHECK_MS * 15): Promise<unknown> {
  return Promise.race([receipt.catch(error => ({ error: String(error) })), Bun.sleep(withinMs).then(() => "waiting")]);
}

test.each(["attachment", "removal"] as const)("a mid-turn input settles from the %s record while its turn still runs", async kind => {
  const f = await working(1);
  const text = "fixture follow-up\nwith a second line";
  const sent = await f.handOver("follow", text);
  f.write(enqueue);
  expect(await settled(sent.receipt)).toBe("waiting");

  f.write(kind === "attachment" ? attachment(sent.uuid, text) : removal(sent.uuid, text));
  expect(await settled(sent.receipt, 5_000)).toEqual({ outcome: "steered", turnId: "running" });
  expect(await f.host.health()).toMatchObject({ activeTurnRef: "running" });
  // A repeated send is answered from the proof and writes nothing.
  expect(await f.host.send({ id: "follow", text })).toEqual({ outcome: "steered", turnId: "running" });
  expect(f.wire).toHaveLength(2);
  // The result still decides which turn consumed the input.
  expect(f.rows()[1]).toMatchObject({ delivered: false });
  expect(f.rows()[1]!.nativeResult).toBeUndefined();
  await f.finish(f.host, ["running", "follow"]);
  expect(f.rows()[1]).toMatchObject({ delivered: true, nativeResult: { turnId: "running" } });
  expect(f.wire).toHaveLength(2);
});

test("an input kept for the next turn settles from the user record that opens it", async () => {
  const f = await working(2);
  const first = await f.handOver("next-first", "fixture first");
  const second = await f.handOver("next-second", "fixture second");
  await f.finish(f.host, ["running"], false);
  expect(await settled(Promise.race([first.receipt, second.receipt]))).toBe("waiting");
  f.write(userRecord(second.uuid, [{ type: "text", text: "fixture first\n" }, { type: "text", text: "fixture second" }], { mergedSendUuids: [first.uuid] }));
  expect(await settled(first.receipt, 5_000)).toMatchObject({ turnId: "next-first" });
  expect(await settled(second.receipt, 5_000)).toEqual({ outcome: "steered", turnId: "next-first" });
  await f.finish(f.host, ["next-first", "next-second"]);
  expect(f.rows().every(row => row.nativeResult)).toBe(true);
  expect(f.wire).toHaveLength(3);
});

test("an input read during a later turn names that turn", async () => {
  const f = await working(8);
  const next = await f.handOver("next", "fixture next");
  const last = await f.handOver("last", "fixture last");
  await f.finish(f.host, ["running"], false);
  f.write(userRecord(next.uuid, "fixture next"));
  expect(await settled(next.receipt, 5_000)).toMatchObject({ turnId: "next" });
  f.write(attachment(last.uuid, "fixture last"));
  expect(await settled(last.receipt, 5_000)).toEqual({ outcome: "steered", turnId: "next" });
  expect(f.wire).toHaveLength(3);
});

const TEXT = "fixture unproven";
test.each<[string, (source: string) => Record_[]]>([
  ["only the enqueue record", () => [enqueue]],
  ["a removal for another reason", source => [removal(source, TEXT, "user_cancelled")]],
  ["a removal without a reason", source => [{ ...removal(source, TEXT), reason: undefined }]],
  ["a removal that names no input", source => [{ ...removal(source, TEXT), commandUuid: undefined }]],
  ["the same text under another identity", () => [attachment(uuid(800), TEXT), removal(uuid(800), TEXT), userRecord(uuid(801), TEXT)]],
  ["the identity with other content", source => [attachment(source, TEXT + "."), removal(source, TEXT + "."), userRecord(source, "other")]],
  ["records of another session", source => [{ ...attachment(source, TEXT), sessionId: uuid(802) }, { ...removal(source, TEXT), sessionId: uuid(802) }]],
  ["a background task's notification", source => [attachment(source, TEXT, "task-notification")]],
  ["an assistant quoting the identity", source => [assistant(`${source} ${TEXT}`)]],
])("%s proves nothing, and the send ends unconfirmed once", async (_name, records) => {
  const f = await working(3, { queuedConfirmationMs: 250 });
  const sent = await f.handOver("unproven", TEXT);
  f.write(...records(sent.uuid));
  // Longer than the window: the running turn alone keeps the wait open.
  expect(await settled(sent.receipt, 700)).toBe("waiting");
  await f.finish(f.host, ["running"], false);
  await expect(sent.receipt).rejects.toThrow("Claude delivery confirmation timed out; outcome is uncertain");
  // The text is never written again, and a later record still settles nothing here.
  await expect(f.host.send({ id: "unproven", text: TEXT })).rejects.toThrow("outcome is uncertain");
  expect(f.wire).toHaveLength(2);
  expect(f.rows()[1]).toMatchObject({ delivered: false });
}, 15_000);

test("an input read after a tool call longer than the window is still confirmed", async () => {
  const f = await working(4, { queuedConfirmationMs: 100 });
  const sent = await f.handOver("late", "fixture late");
  f.write(enqueue);
  expect(await settled(sent.receipt, 600)).toBe("waiting");
  // Work of other kinds goes on in the transcript meanwhile.
  f.write(attachment(uuid(803), "<task-notification>fixture monitor event</task-notification>", "task-notification"), assistant("fixture progress"));
  expect(await settled(sent.receipt, 200)).toBe("waiting");
  f.write(attachment(sent.uuid, "fixture late"), removal(sent.uuid, "fixture late"));
  expect(await settled(sent.receipt, 5_000)).toEqual({ outcome: "steered", turnId: "running" });
  expect(f.wire).toHaveLength(2);
});

test("two sends of the same words need a record each", async () => {
  const f = await working(5);
  const first = await f.handOver("twin-first", "fixture twin");
  const second = await f.handOver("twin-second", "fixture twin");
  // One absorption writes both records; together they prove one send.
  f.write(removal(second.uuid, "fixture twin"), attachment(second.uuid, "fixture twin"));
  expect(await settled(second.receipt, 5_000)).toMatchObject({ turnId: "running" });
  expect(await settled(first.receipt)).toBe("waiting");
  f.write(attachment(first.uuid, "fixture twin"));
  expect(await settled(first.receipt, 5_000)).toMatchObject({ turnId: "running" });
  expect(f.wire).toHaveLength(3);
});

test("the queue stops asking for a message as soon as the transcript proves it", async () => {
  const f = await working(6);
  const conversationId = "arrival-queue-fixture";
  const journal = new RuntimeJournal(path.join(f.directory, "runtime.sqlite"), { structuredHosts: true });
  cleanups.push(() => journal.close());
  journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "claude", sessionId: f.sessionId }, hostKind: "claude-broker",
    host: "hosted", turn: "running", activeTurnId: "running", capabilities: { steer: false, structuredAttention: true },
  } });
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    hostClaim: async () => "fixture-owner",
    coalescesConversation: () => false, bindDeliveryBatch: async () => true,
    transition: async (...args) => { journal.transitionOperation(...args); },
  }, () => f.host, undefined, undefined, undefined, undefined, undefined, undefined, { passBudgetMs: 20 });
  journal.executeOperation({ kind: "send", operationId: "queued-send", idempotencyKey: "queued-send", conversationId,
    text: "fixture queued send", images: [], policy: "interrupt-active", origin: { kind: "operator" } });
  await queue.drain();
  await f.until(() => f.wire.length === 2);
  f.write(enqueue);
  for (let pass = 0; pass < 3; pass++) await queue.drain();
  expect(journal.operationResult("queued-send")?.receipt.status).toBe("delivering");
  expect(journal.effectBatch(100)).toHaveLength(1);

  f.write(attachment(String(f.wire[1]!.uuid), "fixture queued send"));
  await f.until(() => journal.operationResult("queued-send")?.receipt.status === "delivered");
  expect(journal.operationResult("queued-send")?.receipt.turnId).toBe("running");
  expect(journal.effectBatch(100)).toEqual([]);
  await queue.drain();
  expect(f.wire).toHaveLength(2);
});

test("a check of a large growing transcript reads only what was written since", async () => {
  const { readClaudeArrivals } = await import("./claudeTranscriptArrival");
  const f = await working(7);
  const wanted = uuid(700);
  const since = Date.now();
  const old = JSON.stringify({ sessionId: f.sessionId, timestamp: new Date(since - 3_600_000).toISOString(), ...assistant("x".repeat(64 * 1024)) }) + "\n";
  fs.writeFileSync(f.transcript, old.repeat(400));
  let bytes = 0;
  const open = fs.promises.open.bind(fs.promises);
  const counted = spyOn(fs.promises, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle) as (...input: unknown[]) => Promise<{ bytesRead: number }>;
    Object.assign(handle, { read: async (...input: unknown[]) => { const result = await read(...input); bytes += result.bytesRead; return result; } });
    return handle;
  });
  try {
    // A record longer than a page, then an unfinished line.
    f.write(attachment(uuid(701), "y".repeat(1_300_000)), attachment(wanted, "fixture wanted"), assistant("z".repeat(700_000)));
    const finished = fs.statSync(f.transcript).size;
    const partial = JSON.stringify({ sessionId: f.sessionId, timestamp: new Date().toISOString(), ...removal(wanted, "fixture wanted") });
    fs.appendFileSync(f.transcript, partial);
    const first = await readClaudeArrivals(f.transcript, new Set([wanted]), since);
    expect(first.arrivals).toMatchObject([{ uuid: wanted, midTurn: true }]);
    expect(first.end.offset).toBe(finished);
    expect(bytes).toBeLessThan(4 * 1024 * 1024);

    bytes = 0;
    fs.appendFileSync(f.transcript, "\n");
    const second = await readClaudeArrivals(f.transcript, new Set([wanted]), since, first.end);
    expect(second.arrivals).toMatchObject([{ uuid: wanted, input: null }]);
    expect(bytes).toBe(partial.length + 1);

    // The polled receipt read resumes too, and still finds a later proof.
    const { claudeInputArrived } = await import("./claudeTranscriptArrival");
    const state = f.rows()[0]!;
    fs.appendFileSync(f.transcript, old.replaceAll(new Date(since - 3_600_000).toISOString(), new Date().toISOString()).repeat(100));
    const arrived = () => claudeInputArrived(f.transcript, [state], state, f.sessionId);
    expect(await arrived()).toBe(false);
    bytes = 0;
    expect(await arrived()).toBe(false);
    expect(bytes).toBe(0);
    f.write(removal(state.native!.inputUuid, "fixture running turn"));
    expect(await arrived()).toBe(true);
    expect(await arrived()).toBe(true);

    const long = await readClaudeArrivals(f.transcript, new Set([uuid(701)]), since);
    expect(long.arrivals).toMatchObject([{ uuid: uuid(701) }]);
  } finally { counted.mockRestore(); }
});

async function fullWindow(session: number, peer?: Awaited<ReturnType<typeof working>>) {
  let now = Date.parse("2026-01-01T00:00:00Z");
  const f = await working(session);
  const first = await f.handOver("first", "fixture first");
  const second = await f.handOver("second", "fixture second");
  await f.until(() => f.rows().filter(row => row.nativeConsumed).length === 3);
  const conversationId = "window-fixture";
  const journal = new RuntimeJournal(path.join(f.directory, "runtime.sqlite"), { structuredHosts: true, now: () => now });
  cleanups.push(() => journal.close());
  const register = (conversationId: string, sessionId: string) => journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "claude", sessionId }, hostKind: "claude-broker",
    host: "hosted", turn: "running", activeTurnId: "running", capabilities: { steer: false, structuredAttention: true },
  } });

  register(conversationId, f.sessionId);
  if (peer) register("peer", peer.sessionId);
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    hostClaim: async () => "fixture-owner",
    transition: async (...args) => { journal.transitionOperation(...args); },
  }, id => id === "peer" && peer ? peer.host : f.host, undefined, undefined, undefined, undefined, undefined, undefined, { now: () => now });
  cleanups.push(() => { queue.retire(); });
  const admit = (id: string, recipient = conversationId) => journal.executeOperation({ kind: "send", operationId: id, idempotencyKey: id, conversationId: recipient,
    text: id, images: [], policy: "interrupt-active", origin: { kind: "operator" } });
  const receipt = (id: string) => journal.operationResult(id)?.receipt;
  return { ...f, journal, queue, first, second, admit, receipt, conversationId, advance(ms: number) { now += ms; } };
}

test("a full window keeps a queued reason without writes over twenty three-second retries", async () => {
  const f = await fullWindow(31);
  f.admit("waiting");
  const pass = async () => {
    await f.queue.drain();
    await f.until(() => f.receipt("waiting")?.status === "queued");
  };
  await pass();
  const initial = f.receipt("waiting");
  const start = f.journal.publishedSeq();
  for (let i = 0; i < 20; i++) { f.advance(3000); await pass(); }
  const writes = f.journal.publishedSeq() - start;
  console.info("waiting-send", JSON.stringify({ seconds: 60, writes }));
  expect(initial).toMatchObject({ status: "queued", reason: "input-window-full" });
  expect(initial?.inputWindowOverdue).toBeUndefined();
  expect(writes).toBe(0);
  expect(f.receipt("waiting")).toMatchObject({ status: "queued", reason: "input-window-full", inputWindowOverdue: true });
  expect(f.wire).toHaveLength(3);
});

test.each([{ compact: false }, { compact: true }])("native replay frees only proven mid-turn inputs (compaction $compact)", async ({ compact }) => {
  const f = await fullWindow(compact ? 32 : 33);
  f.admit("third");
  f.admit("fourth");
  await f.queue.drain();
  expect(f.wire).toHaveLength(3);
  if (compact) {
    const observed = spyOn(f.host as unknown as { settlePendingCompactions(value: unknown): void }, "settlePendingCompactions");
    try {
      f.compact();
      f.write({ type: "system", subtype: "compact_boundary" });
      await f.until(() => observed.mock.calls.length === 1);
    } finally { observed.mockRestore(); }
    expect(f.wire).toHaveLength(3);
  }
  f.write(removal(f.first.uuid, "fixture first"), attachment(f.first.uuid, "fixture first"));
  expect(await settled(f.first.receipt, 5000)).toEqual({ outcome: "steered", turnId: "running" });
  await f.until(() => f.wire.length >= 4);
  expect(f.wire).toHaveLength(4);
  expect(f.rows().at(-1)?.entry.id).toBe("third");
  expect(await settled(f.second.receipt)).toBe("waiting");
  const dropped = spyOn(f.queue, "wakeConversation").mockResolvedValue(undefined);
  f.write(attachment(f.second.uuid, "fixture second"), removal(f.second.uuid, "fixture second"));
  expect(await settled(f.second.receipt, 5000)).toMatchObject({ turnId: "running" });
  expect(dropped).toHaveBeenCalledWith(f.conversationId);
  dropped.mockRestore();
  expect(f.wire).toHaveLength(4);
  // Drop the event wake. The periodic pass must notice the vacancy.
  f.advance(30_000);
  await f.queue.tick();
  await f.until(() => f.wire.length === 5);
  expect(f.rows().map(row => row.entry.id)).toEqual(["running", "first", "second", "third", "fourth"]);
  await f.finish(f.host, ["running", "first", "second", "third", "fourth"]);
  await f.until(() => f.receipt("fourth")?.status === "delivered");
  expect(f.rows().every(row => row.nativeResult?.turnId === "running")).toBe(true);
}, 20_000);

test("four waiting sends refill a new turn in order after interruption", async () => {
  const f = await fullWindow(34);
  const waiting = ["next", "join-one", "join-two", "last"];
  for (const id of waiting) f.admit(id);
  await f.queue.drain();
  f.advance(30_001);
  for (const id of waiting) {
    expect(f.receipt(id)).toMatchObject({ status: "queued", reason: "input-window-full", inputWindowOverdue: true });
  }
  await f.finish(f.host, ["running", "first", "second"], false, "interrupted");
  expect(await settled(f.first.receipt)).toMatchObject({ error: expect.stringContaining("uncertain") });
  expect(await settled(f.second.receipt)).toMatchObject({ error: expect.stringContaining("uncertain") });
  await f.until(() => f.receipt("next")?.status === "delivered");
  await f.until(() => f.wire.length >= 6);
  expect(f.rows().slice(3).map(row => row.entry.id)).toEqual(waiting.slice(0, 3));
  expect(f.receipt("last")?.status).toBe("queued");
  f.write(removal(String(f.wire[4]!.uuid), "join-one"));
  await f.until(() => f.receipt("join-one")?.status === "delivered");
  await f.until(() => f.wire.length === 7);
  expect(f.rows().slice(3).map(row => row.entry.id)).toEqual(waiting);
  await f.finish(f.host, waiting);
  await f.until(() => waiting.every(id => f.receipt(id)?.status === "delivered"));
}, 20_000);

test("a full window lets a peer proceed and wakes on normal turn completion", async () => {
  const peer = await working(35);
  const f = await fullWindow(36, peer);
  f.admit("blocked");
  f.admit("independent", "peer");
  await f.queue.drain();
  await peer.until(() => peer.wire.length === 2);
  peer.write(removal(String(peer.wire[1]!.uuid), "independent"));
  await f.until(() => f.receipt("independent")?.status === "delivered");
  expect(f.wire).toHaveLength(3);
  await f.finish(f.host, ["running", "first", "second"], false);
  await f.until(() => f.receipt("blocked")?.status === "delivered");
  expect(f.wire).toHaveLength(4);
  expect(f.rows().at(-1)?.entry.id).toBe("blocked");
}, 20_000);

test.each(["restored", "replaced"])("a failed writer check leaves the read retryable with ownership %s", async owner => {
  const f = await fullWindow(owner === "restored" ? 37 : 38);
  f.admit("waiting");
  await f.queue.drain();
  let checks = 0;
  f.host.setWriterFence(() => {
    if (++checks === 1) throw new Error("writer check busy");
    return owner === "restored";
  });
  f.write(removal(f.first.uuid, "fixture first"));
  await f.until(() => checks >= 1);
  f.write(assistant("continued work"));
  if (owner === "replaced") {
    expect(await settled(f.first.receipt)).toBe("waiting");
    expect(f.host.inputWindowFull).toBe(true);
    expect(f.receipt("waiting")?.status).toBe("queued");
    expect(f.wire).toHaveLength(3);
    return;
  }
  expect(await settled(f.first.receipt, 5000)).toEqual({ outcome: "steered", turnId: "running" });
  await f.until(() => f.wire.length >= 4);
  await f.queue.drain();
  expect(f.wire).toHaveLength(4);
  expect(f.rows().at(-1)?.entry.id).toBe("waiting");
  await f.finish(f.host, ["running", "first", "second", "waiting"]);
}, 15_000);

test.each([{ merged: true }, { merged: false }])("an opening prompt frees only a proven follower (merged $merged)", async ({ merged }) => {
  const f = await fullWindow(merged ? 39 : 40);
  // Make both vacancies visible before the first refill writes. The fourth
  // input must wake from that write even when the vacancy wake has ended.
  const admitted = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  const send = f.host.send.bind(f.host);
  const held = spyOn(f.host, "send").mockImplementation(async (...args) => {
    if (args[0].id === "third" && merged) {
      admitted.resolve();
      await write.promise;
    }
    return send(...args);
  });
  cleanups.push(() => { write.resolve(); held.mockRestore(); });
  f.admit("third");
  f.admit("fourth");
  await f.queue.drain();
  await f.finish(f.host, ["running"], false);
  f.write(merged
    ? userRecord(f.second.uuid, "fixture first\nfixture second", { mergedSendUuids: [f.first.uuid] })
    : userRecord(f.first.uuid, "fixture first"));
  expect(await settled(f.first.receipt, 5000)).toMatchObject({ turnId: "first" });
  expect(await settled(f.second.receipt, merged ? 5000 : undefined)).toEqual(
    merged ? { outcome: "steered", turnId: "first" } : "waiting");
  if (merged) {
    await admitted.promise;
    await f.queue.drain();
    expect(f.receipt("fourth")?.status).toBe("queued");
    expect(f.wire).toHaveLength(3);
    write.resolve();
  }
  await f.until(() => f.wire.length >= (merged ? 5 : 4));
  await f.queue.drain();
  expect(f.host.inputWindowFull).toBe(true);
  expect(f.rows().slice(3).map(row => row.entry.id)).toEqual(merged ? ["third", "fourth"] : ["third"]);
  if (!merged) {
    expect(f.receipt("fourth")?.status).toBe("queued");
    return;
  }
  await f.finish(f.host, ["first", "second", "third", "fourth"]);
  await f.until(() => f.receipt("fourth")?.status === "delivered");
  expect(f.rows().slice(1).every(row => row.nativeResult?.turnId === "first")).toBe(true);
  expect(f.wire).toHaveLength(5);
}, 20_000);

test("the full window annotates the head and followers without claiming them", async () => {
  const f = await fullWindow(41);
  for (const id of ["head", "follower", "raced"]) f.admit(id);
  await f.queue.drain();
  expect(f.wire).toHaveLength(3);
  const fence = (id: string) => f.journal.transitionOperation(id, "failed", { reason: "recipient gone" },
    { fromStatuses: ["pending", "queued"], requirePristineAdmission: true });
  for (const id of ["head", "follower", "raced"]) {
    expect(f.receipt(id)).toMatchObject({ revision: 2, status: "queued", reason: "input-window-full" });
  }
  for (const id of ["head", "follower"]) {
    expect(fence(id).receipt.status).toBe("failed");
    expect(() => f.journal.transitionOperation(id, "delivering")).toThrow();
  }
  f.journal.transitionOperation("raced", "delivering");
  f.journal.transitionOperation("raced", "queued", { reason: "input-window-full" });
  expect(() => fence("raced")).toThrow("no longer a pristine admission");
});
