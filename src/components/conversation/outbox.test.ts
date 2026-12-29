import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";

import type { RuntimeReceipt } from "@/components/runtime/runtimeModel";

import {
  adoptOutbox,
  cancelOutbox,
  claimOutboxDispatch,
  compactOutboxQueue,
  editContextOutbox,
  enqueueContextOutbox,
  enqueueOutbox,
  markOutboxResponded,
  nextDispatch,
  OPERATION_RECONCILE_BATCH,
  OPERATION_RECONCILE_GRACE_MS,
  OPERATION_RECONCILE_INTERVAL_MS,
  OPERATION_RECONCILE_MOVING_AFTER_MS,
  OPERATION_READ_TIMEOUT_MS,
  operationReadDue,
  operationsToReconcile,
  outboxEntryUnresolved,
  releaseHeldOutbox,
  readOperationShared,
  outboxHistory,
  outboxStored,
  OUTBOX_DELIVERED_TTL_MS,
  OUTBOX_LIMIT,
  OUTBOX_MTIME_GRACE_MS,
  outboxCanAdmit,
  outboxStateForReceiptStatus,
  outboxReceiptPatch,
  publishTranscriptEchoes,
  readOutbox,
  resetOutboxForTests,
  restoreDeliveredSubmission,
  retireLaunchOutboxOnAdoption,
  retryOutbox,
  seedLaunchOutbox,
  settleLaunchOutboxDelivered,
  settleLaunchOutboxFailed,
  transcriptEchoBindings,
  transcriptEchoCount,
  transcriptEchoObservationId,
  updateOutbox,
  visibleOutbox,
  withdrawContextOutbox,
  type OutboxEntry,
  type TranscriptEchoObservation,
} from "./outbox";

const dom = new Window();
Object.assign(globalThis, { window: dom, sessionStorage: dom.sessionStorage });

/** Build a transcript-echo count map (finding 2): each listed text counted once,
    or with an explicit [text, count] pair for identical-message occurrences. */
function echoes(...entries: (string | [string, number])[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const [text, count] = typeof entry === "string" ? [entry, 1] : entry;
    counts.set(text, (counts.get(text) ?? 0) + count);
  }
  return counts;
}

beforeEach(() => {
  dom.sessionStorage.clear();
  resetOutboxForTests();
});
afterEach(() => {
  dom.sessionStorage.clear();
  resetOutboxForTests();
});

const submit = (cardId: string, id: string, text: string, images = 0) =>
  enqueueOutbox(cardId, { id, text, images, at: Date.now() });

test("a submitted draft becomes a queued entry immediately and survives a reload", () => {
  submit("conv", "k1", "first message");
  const queue = readOutbox("conv");
  expect(queue.map((entry) => [entry.id, entry.state])).toEqual([["k1", "queued"]]);

  /* A fresh module state (a page refresh) rehydrates the same queue. */
  resetOutboxForTests();
  expect(readOutbox("conv").map((entry) => entry.text)).toEqual(["first message"]);
});

/* 2026-11-09: a queue write refused by storage left the row in this page's
   memory only, said nothing, and the composer let go of the words. The queue
   now says whether a reload would find it. */
test("a queue write storage refuses is reported as not stored, and a reload does not find its row", async () => {
  const storage = dom.sessionStorage;
  const refusing = {
    getItem: (key: string) => storage.getItem(key),
    removeItem: (key: string) => storage.removeItem(key),
    setItem: () => { throw new Error("QuotaExceededError: the quota has been exceeded"); },
  };
  submit("conv-quota", "stored", "stored before the quota ran out");
  expect(outboxStored("conv-quota")).toBe(true);
  Object.assign(globalThis, { sessionStorage: refusing });
  try {
    expect(submit("conv-quota", "memory-only", "the words that must not vanish")?.state).toBe("queued");
    expect(outboxStored("conv-quota")).toBe(false);
    /* Another conversation's queue is its own. */
    expect(outboxStored("conv-other")).toBe(true);
  } finally {
    Object.assign(globalThis, { sessionStorage: storage });
  }
  /* A reload rehydrates what storage holds, and that is not the second row. */
  resetOutboxForTests();
  expect(readOutbox("conv-quota").map((entry) => entry.id)).toEqual(["stored"]);
  expect(outboxStored("conv-quota")).toBe(true);
  /* Once a write lands again, the queue is stored again. */
  submit("conv-quota", "after", "storage came back");
  expect(outboxStored("conv-quota")).toBe(true);
  resetOutboxForTests();
  expect(readOutbox("conv-quota").map((entry) => entry.id)).toEqual(["stored", "after"]);
});

test("the dispatcher is serial: one delivering entry at a time, oldest first", () => {
  submit("conv", "k1", "one");
  submit("conv", "k2", "two");
  submit("conv", "k3", "three");

  /* Nothing is on the wire yet → the oldest is next. */
  expect(nextDispatch(readOutbox("conv"))?.id).toBe("k1");

  updateOutbox("conv", "k1", { state: "delivering" });
  /* While one is delivering, the dispatcher yields nothing — no double-send. */
  expect(nextDispatch(readOutbox("conv"))).toBeNull();

  updateOutbox("conv", "k1", { state: "delivered", settledAt: Date.now() });
  expect(nextDispatch(readOutbox("conv"))?.id).toBe("k2");
});

test("three mid-turn sends reach the journal in order before any turn ends", () => {
  const at = Date.parse("2026-12-20T12:04:00Z");
  const keys = ["first", "second", "third"];
  for (const [index, id] of keys.entries()) {
    enqueueOutbox("conv", { id, text: id, images: 1, at: at + index });
  }
  for (const id of keys) {
    expect(nextDispatch(readOutbox("conv"))?.id).toBe(id);
    const claimed = claimOutboxDispatch("conv", id)!;
    expect(claimed.id).toBe(id);
    updateOutbox("conv", id, { dispatchedAt: at + 10 });
    const receipt: RuntimeReceipt = {
      operationId: "operation-" + id, conversationId: "conv", idempotencyKey: id,
      kind: "send", status: "pending", revision: 1, at: new Date(at + 20).toISOString(),
    };
    updateOutbox("conv", id, outboxReceiptPatch(claimed, "pending", receipt)!);
    expect(nextDispatch(readOutbox("conv"))).toBeNull();
    const pending = readOutbox("conv").find(entry => entry.id === id)!;
    const status = id === "second" ? "delivering" : "queued";
    updateOutbox("conv", id, outboxReceiptPatch(pending, status, { ...receipt, status, revision: 2 })!);
  }
  expect(readOutbox("conv").map(entry => entry.state)).toEqual(["delivering", "delivering", "delivering"]);
  resetOutboxForTests();
  expect(nextDispatch(readOutbox("conv"))).toBeNull();
  for (const entry of [...readOutbox("conv")].reverse()) {
    const status = entry.id === "second" ? "failed" : "delivered";
    const receipt = { ...entry.deliveryReceipt!, status, revision: 3 } as RuntimeReceipt;
    updateOutbox("conv", entry.id, outboxReceiptPatch(entry, status, receipt)!);
  }
  expect(readOutbox("conv").map(entry => entry.state)).toEqual(["delivered", "failed", "delivered"]);
});

test("a stale dispatch callback cannot pass an earlier picture still being saved", () => {
  enqueueOutbox("conv", { id: "picture", text: "one", images: 1, at: 1, preparing: true });
  enqueueOutbox("conv", { id: "words", text: "two", images: 0, at: 2 });
  expect(nextDispatch(readOutbox("conv"))).toBeNull();
  expect(claimOutboxDispatch("conv", "words")).toBeNull();
  updateOutbox("conv", "picture", { preparing: undefined });
  expect(claimOutboxDispatch("conv", "words")).toBeNull();
  cancelOutbox("conv", "picture");
  expect(claimOutboxDispatch("conv", "words")?.id).toBe("words");
});

test("a queued id can be claimed once per durable requeue", () => {
  submit("conv", "k1", "one");
  submit("conv", "k2", "two");

  const firstClaim = claimOutboxDispatch("conv", "k1");
  const firstClaimIdentity = firstClaim && { id: firstClaim.id, state: firstClaim.state };
  expect(firstClaimIdentity).toEqual({ id: "k1", state: "delivering" });
  expect(claimOutboxDispatch("conv", "k1")).toBeNull();
  expect(claimOutboxDispatch("conv", "k2")).toBeNull();

  updateOutbox("conv", "k1", { state: "failed" });
  updateOutbox("conv", "k1", { state: "queued" });
  const retryClaim = claimOutboxDispatch("conv", "k1");
  const retryClaimIdentity = retryClaim && { id: retryClaim.id, state: retryClaim.state };
  expect(retryClaimIdentity).toEqual({ id: "k1", state: "delivering" });
  expect(claimOutboxDispatch("conv", "k1")).toBeNull();
});

test("cancel removes a queued or failed message but the model never removes a delivering one", () => {
  submit("conv", "k1", "cancel me");
  cancelOutbox("conv", "k1");
  expect(readOutbox("conv")).toHaveLength(0);
});

test("empty-composer history lists queued messages ahead of sent, newest first, de-duped", () => {
  const t0 = Date.now();
  enqueueOutbox("conv", { id: "s1", text: "old sent", images: 0, at: t0 });
  updateOutbox("conv", "s1", { state: "delivered", settledAt: t0 });
  enqueueOutbox("conv", { id: "s2", text: "newer sent", images: 0, at: t0 + 10 });
  updateOutbox("conv", "s2", { state: "delivered", settledAt: t0 + 10 });
  enqueueOutbox("conv", { id: "q1", text: "still queued", images: 0, at: t0 + 20 });
  enqueueOutbox("conv", { id: "q2", text: "still queued", images: 0, at: t0 + 30 }); // consecutive dup

  expect(outboxHistory(readOutbox("conv"))).toEqual(["still queued", "newer sent", "old sent"]);
});

test("a bubble retires only on ITS OWN transcript echo, not on an unrelated mtime bump (P1#4)", () => {
  const at = 1_000_000;
  const entry: OutboxEntry = { id: "k1", text: "my message", images: 0, at, state: "delivered", settledAt: at };
  /* An unrelated earlier turn wrote to the transcript — the echo set carries
     someone else's text, NOT this bubble's. The bubble must stay. This is the
     exact premature-removal the mtime rule caused. */
  expect(visibleOutbox([entry], echoes("a reply from an earlier turn"), at + 3_000)).toHaveLength(1);
  /* This bubble's OWN text lands in the transcript → it retires. */
  expect(visibleOutbox([entry], echoes("my message"), at + 3_000)).toHaveLength(0);
  /* Trimming is applied so whitespace differences still match the echo. */
  expect(visibleOutbox([{ ...entry, text: "  my message  " }], echoes("my message"), at + 3_000)).toHaveLength(0);
});

test("a delivered message still owns its row beyond the launch TTL", () => {
  const at = 1_000_000;
  const entry: OutboxEntry = { id: "k1", text: "done", images: 0, at, state: "delivered", settledAt: at };
  expect(visibleOutbox([entry], echoes(), at + 3_000)).toHaveLength(1);
  expect(visibleOutbox([entry], echoes(), at + OUTBOX_DELIVERED_TTL_MS + 1)).toHaveLength(1);
});

test("a newer transcript record cannot replace the delivered message", () => {
  const at = 1_000_000;
  const entry: OutboxEntry = { id: "k1", text: "steer left", images: 0, at, state: "delivered", settledAt: at };
  /* No transcript evidence yet → the delivered bubble renders at the tail. */
  expect(visibleOutbox([entry], echoes(), at + 3_000)).toHaveLength(1);
  /* The newest rendered record still predates the delivery (plus grace): the
     bubble IS the newest thing in the conversation and keeps rendering. */
  expect(visibleOutbox([entry], echoes(), at + 3_000, undefined, at + OUTBOX_MTIME_GRACE_MS - 1))
    .toHaveLength(1);
  /* A transcript record newer than the delivery landed (a tool call, the
     reply) while the echo was missed. The operator still sees the send. */
  expect(visibleOutbox([entry], echoes(), at + 3_000, undefined, at + OUTBOX_MTIME_GRACE_MS))
    .toHaveLength(1);
});

test("transcript growth never retires queued, delivering, or failed bubbles", () => {
  const at = 1_000_000;
  const grown = at + OUTBOX_DELIVERED_TTL_MS;
  const queued: OutboxEntry = { id: "k1", text: "waiting", images: 0, at, state: "queued" };
  const delivering: OutboxEntry = { id: "k2", text: "in flight", images: 0, at, state: "delivering" };
  const failed: OutboxEntry = { id: "k3", text: "broken", images: 0, at, state: "failed" };
  expect(visibleOutbox([queued, delivering, failed], echoes(), at + 3_000, undefined, grown))
    .toHaveLength(3);
});

test("queued / delivering / launch-owned bubbles stay until their echo lands, never by TTL", () => {
  const queued: OutboxEntry = { id: "k1", text: "waiting", images: 0, at: 1_000, state: "queued" };
  const delivering: OutboxEntry = { id: "k2", text: "in flight", images: 0, at: 1_000, state: "delivering" };
  const launch: OutboxEntry = { id: "k3", text: "the launch prompt", images: 0, at: 1_000, state: "delivering", launchOwned: true };
  const far = 1_000 + OUTBOX_DELIVERED_TTL_MS * 10;
  expect(visibleOutbox([queued, delivering, launch], echoes(), far)).toHaveLength(3);
  /* Each retires only on its own echo. */
  expect(visibleOutbox([queued, delivering, launch], echoes("the launch prompt"), far).map((e) => e.id)).toEqual(["k1", "k2"]);
});

test("assistant reply evidence settles the row without hiding it", () => {
  const submittedAt = 1_000_000;
  enqueueOutbox("conv", { id: "key-replied", text: "please inspect this", images: 0, at: submittedAt });
  updateOutbox("conv", "key-replied", { state: "delivering" });

  markOutboxResponded("conv", "key-replied", submittedAt + 2_000);

  const [responded] = readOutbox("conv");
  expect(responded).toMatchObject({
    id: "key-replied",
    state: "delivered",
    settledAt: submittedAt + 2_000,
    responseStartedAt: submittedAt + 2_000,
  });
  expect(visibleOutbox([responded!], echoes(), submittedAt + 2_001)).toEqual([responded!]);
});

test("assistant reply evidence leaves an unrelated pending outbox bubble visible", () => {
  const submittedAt = 1_000_000;
  enqueueOutbox("conv", { id: "key-replied", text: "first turn", images: 0, at: submittedAt });
  updateOutbox("conv", "key-replied", { state: "delivering" });
  enqueueOutbox("conv", { id: "key-pending", text: "still waiting", images: 0, at: submittedAt + 1 });

  markOutboxResponded("conv", "key-replied", submittedAt + 2_000);

  expect(visibleOutbox(readOutbox("conv"), echoes(), submittedAt + 2_001).map((entry) => entry.id))
    .toEqual(["key-replied", "key-pending"]);
  expect(readOutbox("conv").find((entry) => entry.id === "key-pending")).toMatchObject({ state: "queued" });
});

test("finding 2: a pre-existing identical user message leaves a freshly queued bubble visible", () => {
  const at = 1_000_000;
  /* The operator earlier said "yes"; it is already an echo in the transcript.
     Now they queue a NEW "yes" — its baseline records that one pre-existing
     echo, so the new bubble (and its cancel affordance) must stay visible. */
  const fresh: OutboxEntry = { id: "k1", text: "yes", images: 0, at, state: "queued", echoBaseline: 1 };
  expect(visibleOutbox([fresh], echoes(["yes", 1]), at + 1_000)).toHaveLength(1);
  /* When the new message's OWN echo lands (a second occurrence), it retires. */
  expect(visibleOutbox([fresh], echoes(["yes", 2]), at + 1_000)).toHaveLength(0);
});

test("finding 2: each later echo retires exactly one matching queued entry, oldest first", () => {
  const at = 1_000_000;
  /* Two identical messages queued back-to-back, both watermarked at 0 echoes. */
  const first: OutboxEntry = { id: "k1", text: "go", images: 0, at, state: "delivering", echoBaseline: 0 };
  const second: OutboxEntry = { id: "k2", text: "go", images: 0, at: at + 1, state: "queued", echoBaseline: 0 };
  /* No echoes yet → both bubbles visible. */
  expect(visibleOutbox([first, second], echoes(), at + 1_000).map((e) => e.id)).toEqual(["k1", "k2"]);
  /* One echo lands → exactly the oldest retires, the newer stays. */
  expect(visibleOutbox([first, second], echoes(["go", 1]), at + 1_000).map((e) => e.id)).toEqual(["k2"]);
  /* A second echo lands → the second retires too. */
  expect(visibleOutbox([first, second], echoes(["go", 2]), at + 1_000)).toHaveLength(0);
});

test("finding 2: a reloaded entry with no watermark still retires once its text is present", () => {
  const at = 1_000_000;
  /* Legacy/reloaded entry — no echoBaseline field — preserves the prior reload
     retirement: the moment its text is in the transcript it is gone. */
  const legacy: OutboxEntry = { id: "k1", text: "done", images: 0, at, state: "delivered", settledAt: at };
  expect(visibleOutbox([legacy], echoes("done"), at + 1_000)).toHaveLength(0);
});

test("finding 2: the composer watermark reads the feed-published echo count", () => {
  /* The feed publishes the transcript's user-echo counts; the composer stamps a
     new submission's baseline from them, so occurrence consumption is causal. */
  publishTranscriptEchoes("conv-wm", echoes(["ping", 2], "other"));
  expect(transcriptEchoCount("conv-wm", "ping")).toBe(2);
  expect(transcriptEchoCount("conv-wm", "  ping  ")).toBe(2); // trimmed key
  expect(transcriptEchoCount("conv-wm", "other")).toBe(1);
  expect(transcriptEchoCount("conv-wm", "absent")).toBe(0);
  expect(transcriptEchoCount("unknown-conv", "ping")).toBe(0);
});

test("issue 626: canonical echo retirement survives eviction, filters, identity adoption, refresh, and repeated text", () => {
  const launch = "spawn:launch_626";
  const conversation = "conversation_626";
  const repeated = "repeat this prompt";

  /* One historical occurrence is visible before the next identical submission.
     Its stable feed anchor becomes the new entry's occurrence baseline. */
  publishTranscriptEchoes(launch, [{ id: "row:4:0", text: repeated }]);
  enqueueOutbox(launch, {
    id: "repeat-1",
    text: repeated,
    images: 0,
    at: 1_000,
    echoBaseline: transcriptEchoCount(launch, repeated),
  });
  enqueueOutbox(launch, {
    id: "unrelated",
    text: "keep me queued",
    images: 0,
    at: 1_001,
    echoBaseline: transcriptEchoCount(launch, "keep me queued"),
  });

  /* Re-publishing the historical row after a filter toggle cannot retire the
     fresh occurrence. Its later canonical echo retires only that entry. */
  publishTranscriptEchoes(launch, [{ id: "row:4:0", text: repeated }]);
  expect(visibleOutbox(readOutbox(launch), echoes([repeated, 1]), 2_000).map((entry) => entry.id))
    .toEqual(["repeat-1", "unrelated"]);
  publishTranscriptEchoes(launch, [
    { id: "row:4:0", text: repeated },
    { id: "row:40:0", text: repeated },
  ]);
  expect(readOutbox(launch).find((entry) => entry.id === "repeat-1")).toMatchObject({
    retiredEchoId: "row:40:0",
  });

  /* The first echo leaves the capped tail, the filter temporarily hides every
     user row, and the launch adopts its canonical identity. Retirement remains
     monotonic while the unrelated queued entry stays visible. */
  publishTranscriptEchoes(launch, []);
  adoptOutbox(launch, conversation);
  resetOutboxForTests();
  expect(visibleOutbox(readOutbox(conversation), echoes(), 3_000).map((entry) => entry.id))
    .toEqual(["unrelated"]);
  expect(transcriptEchoCount(conversation, repeated)).toBe(2);
});

test("issue 626: successor transcript paths disambiguate identical row anchors across adoption and refresh", () => {
  type GenerationEcho = TranscriptEchoObservation & { generation: string };
  const echo = (generation: string, text: string): GenerationEcho => ({
    generation,
    id: "row:0:0",
    text,
  });
  const provisional = "spawn:launch_626_generation";
  const conversation = "conversation_626_generation";
  const firstPath = "/transcripts/626-generation-1.jsonl";
  const secondPath = "/transcripts/626-generation-2.jsonl";
  const repeated = "same row anchor in two transcript generations";

  publishTranscriptEchoes(provisional, [echo(firstPath, repeated)]);
  enqueueOutbox(provisional, {
    id: "second-generation-submission",
    text: repeated,
    images: 0,
    at: 1_000,
  });

  adoptOutbox(provisional, conversation);
  publishTranscriptEchoes(conversation, []);
  resetOutboxForTests();
  publishTranscriptEchoes(conversation, [echo(secondPath, repeated)]);

  const repaired = readOutbox(conversation).find((entry) => entry.id === "second-generation-submission");
  expect(repaired?.retiredEchoId).toBeDefined();
  expect(repaired?.retiredEchoId).not.toBe("row:0:0");
  expect(transcriptEchoCount(conversation, repeated)).toBe(2);

  publishTranscriptEchoes(conversation, []);
  resetOutboxForTests();
  expect(visibleOutbox(readOutbox(conversation), echoes(), 2_000)).toEqual([]);
});

test("issue 626: a refresh that observes the launch echo before seeding persists retirement", () => {
  const conversation = "conversation_626_refresh";
  const text = "canonical launch prompt";
  publishTranscriptEchoes(conversation, [{ id: "row:12:0", text }]);
  seedLaunchOutbox(conversation, {
    id: "launch_626_refresh",
    text,
    images: 0,
    at: 1_000,
  });
  expect(readOutbox(conversation)[0]).toMatchObject({ retiredEchoId: "row:12:0" });

  publishTranscriptEchoes(conversation, []);
  resetOutboxForTests();
  expect(visibleOutbox(readOutbox(conversation), echoes(), 2_000)).toEqual([]);
});

test("issue 626: adopting an echo ledger immediately retires a queue already on the canonical identity", () => {
  const provisional = "spawn:launch_626_split";
  const conversation = "conversation_626_split";
  const text = "queue and transcript began on different identities";

  enqueueOutbox(conversation, {
    id: "split-identity-entry",
    text,
    images: 0,
    at: 1_000,
  });
  publishTranscriptEchoes(provisional, [{ id: "row:18:0", text }]);

  adoptOutbox(provisional, conversation);

  expect(readOutbox(conversation)[0]).toMatchObject({
    retiredEchoId: "row:18:0",
  });
  expect(visibleOutbox(readOutbox(conversation), echoes(), 2_000)).toEqual([]);
});

test("issue 626: response evidence still reserves the first later identical user echo", () => {
  const conversation = "conversation_626_response_occurrence";
  const text = "repeat while the first response starts";

  enqueueOutbox(conversation, {
    id: "response-first",
    text,
    images: 0,
    at: 1_000,
  });
  enqueueOutbox(conversation, {
    id: "response-second",
    text,
    images: 0,
    at: 1_001,
  });
  markOutboxResponded(conversation, "response-first", 1_100);

  publishTranscriptEchoes(conversation, [{ id: "row:20:0", text }]);
  expect(readOutbox(conversation).find((entry) => entry.id === "response-first"))
    .toMatchObject({ retiredEchoId: "row:20:0" });
  expect(readOutbox(conversation).find((entry) => entry.id === "response-second")?.retiredEchoId)
    .toBeUndefined();
  expect(visibleOutbox(readOutbox(conversation), echoes([text, 1]), 1_200).map((entry) => entry.id))
    .toEqual(["response-second"]);

  publishTranscriptEchoes(conversation, [
    { id: "row:20:0", text },
    { id: "row:30:0", text },
  ]);
  expect(readOutbox(conversation).find((entry) => entry.id === "response-second"))
    .toMatchObject({ retiredEchoId: "row:30:0" });
});

test("issue 626: compacted response ownership reserves its delayed echo above the outbox limit across refresh", () => {
  const provisional = "spawn:launch_626_occurrence_tombstone";
  const conversation = "conversation_626_occurrence_tombstone";
  const generation = "/transcripts/626-occurrence-tombstone.jsonl";
  const repeated = "same text before delayed transcript publication";

  enqueueOutbox(provisional, {
    id: "older-response-settled",
    text: repeated,
    images: 0,
    at: 1_000,
  });
  markOutboxResponded(provisional, "older-response-settled", 1_100);
  enqueueOutbox(provisional, {
    id: "newer-still-pending",
    text: repeated,
    images: 0,
    at: 1_200,
  });
  for (let index = 0; index < OUTBOX_LIMIT - 1; index += 1) {
    enqueueOutbox(provisional, {
      id: `filler-${index}`,
      text: `filler ${index}`,
      images: 0,
      at: 2_000 + index,
    });
  }

  expect(readOutbox(provisional)).toHaveLength(OUTBOX_LIMIT);
  expect(readOutbox(provisional).some((entry) => entry.id === "older-response-settled")).toBe(false);
  adoptOutbox(provisional, conversation);
  resetOutboxForTests();

  const olderEcho = { generation, id: "row:10:0", text: repeated };
  publishTranscriptEchoes(conversation, [olderEcho]);
  let queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "newer-still-pending")?.retiredEchoId).toBeUndefined();
  expect(visibleOutbox(queue, echoes([repeated, 1]), 3_000).some((entry) => entry.id === "newer-still-pending"))
    .toBe(true);

  resetOutboxForTests();
  publishTranscriptEchoes(conversation, [olderEcho]);
  queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "newer-still-pending")?.retiredEchoId).toBeUndefined();

  publishTranscriptEchoes(conversation, [
    olderEcho,
    { generation, id: "row:20:0", text: repeated },
  ]);
  expect(readOutbox(conversation).find((entry) => entry.id === "newer-still-pending")?.retiredEchoId)
    .toBeDefined();
});

test("issue 626: compacted receipt delivery owns its delayed repeated-text echo across lifecycle churn", () => {
  const provisional = "spawn:launch_626_delivered_tombstone";
  const conversation = "conversation_626_delivered_tombstone";
  const generation = "/transcripts/626-delivered-tombstone.jsonl";
  const repeated = "same delivered text before delayed transcript publication";

  enqueueOutbox(provisional, {
    id: "older-receipt-delivered",
    text: repeated,
    images: 0,
    at: 1_000,
  });
  updateOutbox(provisional, "older-receipt-delivered", {
    state: outboxStateForReceiptStatus("delivered"),
    settledAt: 1_100,
  });
  const older = readOutbox(provisional).find((entry) => entry.id === "older-receipt-delivered");
  expect(older?.state).toBe("delivered");
  expect(older?.responseStartedAt).toBeUndefined();
  expect(older?.retiredEchoId).toBeUndefined();
  enqueueOutbox(provisional, {
    id: "newer-still-pending",
    text: repeated,
    images: 0,
    at: 1_200,
  });
  for (let index = 0; index < OUTBOX_LIMIT - 1; index += 1) {
    enqueueOutbox(provisional, {
      id: `delivered-filler-${index}`,
      text: `delivered filler ${index}`,
      images: 0,
      at: 2_000 + index,
    });
  }

  expect(readOutbox(provisional)).toHaveLength(OUTBOX_LIMIT);
  expect(readOutbox(provisional).some((entry) => entry.id === "older-receipt-delivered")).toBe(false);
  adoptOutbox(provisional, conversation);
  resetOutboxForTests();

  /* Empty publications model filters and capped-tail eviction. They cannot
     release the compacted occurrence reservation before its echo arrives. */
  publishTranscriptEchoes(conversation, []);
  const olderEcho = { generation, id: "row:10:0", text: repeated };
  publishTranscriptEchoes(conversation, [olderEcho]);
  let queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "newer-still-pending")?.retiredEchoId).toBeUndefined();
  expect(visibleOutbox(queue, echoes([repeated, 1]), 3_000).some((entry) => entry.id === "newer-still-pending"))
    .toBe(true);

  publishTranscriptEchoes(conversation, []);
  resetOutboxForTests();
  publishTranscriptEchoes(conversation, [olderEcho]);
  queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "newer-still-pending")?.retiredEchoId).toBeUndefined();

  publishTranscriptEchoes(conversation, [
    olderEcho,
    { generation, id: "row:20:0", text: repeated },
  ]);
  expect(readOutbox(conversation).find((entry) => entry.id === "newer-still-pending")?.retiredEchoId)
    .toBeDefined();
});

test("issue 626: unresolved delivery ownership survives completed history beyond 512 entries", () => {
  const provisional = "spawn:launch_626_priority_retention";
  const conversation = "conversation_626_priority_retention";
  const firstGeneration = "/transcripts/626-priority-retention-1.jsonl";
  const secondGeneration = "/transcripts/626-priority-retention-2.jsonl";
  const repeated = "same delayed text beyond the completed-history bound";

  enqueueOutbox(provisional, {
    id: "older-unresolved-delivery",
    text: repeated,
    images: 0,
    at: 1_000,
  });
  updateOutbox(provisional, "older-unresolved-delivery", {
    state: outboxStateForReceiptStatus("delivered"),
    settledAt: 1_100,
  });

  const completedChurn = 512 + OUTBOX_LIMIT + 1;
  for (let index = 0; index < completedChurn; index += 1) {
    const id = `completed-churn-${index}`;
    const text = `completed churn ${index}`;
    enqueueOutbox(provisional, {
      id,
      text,
      images: 0,
      at: 2_000 + index,
    });
    updateOutbox(provisional, id, {
      state: outboxStateForReceiptStatus("delivered"),
      settledAt: 2_000 + index,
    });
    publishTranscriptEchoes(provisional, [{
      generation: index < 256 ? firstGeneration : secondGeneration,
      id: `row:${index}:0`,
      text,
    }]);
  }

  adoptOutbox(provisional, conversation);
  publishTranscriptEchoes(conversation, []);
  resetOutboxForTests();

  enqueueOutbox(conversation, {
    id: "newer-identical-pending",
    text: repeated,
    images: 0,
    at: 10_000,
  });
  enqueueOutbox(conversation, {
    id: "unrelated-pending",
    text: "keep this unrelated pending entry",
    images: 0,
    at: 10_001,
  });
  resetOutboxForTests();

  const delayedEcho = {
    generation: secondGeneration,
    id: "row:9000:0",
    text: repeated,
  };
  publishTranscriptEchoes(conversation, [delayedEcho]);

  let queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "newer-identical-pending")?.retiredEchoId)
    .toBeUndefined();
  expect(queue.find((entry) => entry.id === "unrelated-pending")?.state).toBe("queued");
  expect(queue.find((entry) => entry.id === "unrelated-pending")?.retiredEchoId)
    .toBeUndefined();
  expect(visibleOutbox(queue, echoes([repeated, 1]), 11_000).map((entry) => entry.id))
    .toEqual(["newer-identical-pending", "unrelated-pending"]);

  publishTranscriptEchoes(conversation, []);
  resetOutboxForTests();
  publishTranscriptEchoes(conversation, [delayedEcho]);
  queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "newer-identical-pending")?.retiredEchoId)
    .toBeUndefined();
  expect(queue.find((entry) => entry.id === "unrelated-pending")?.retiredEchoId)
    .toBeUndefined();
});

test("issue 626: the unresolved-owner cap deterministically preserves the oldest 512 occurrences", () => {
  const conversation = "conversation_626_active_tier_cap";
  const generation = "/transcripts/626-active-tier-cap.jsonl";
  const activeOwnerCount = 513;

  for (let index = 0; index < activeOwnerCount; index += 1) {
    const id = `active-owner-${index}`;
    enqueueOutbox(conversation, {
      id,
      text: `active owner text ${index}`,
      images: 0,
      at: 1_000 + index,
    });
    updateOutbox(conversation, id, {
      state: outboxStateForReceiptStatus("delivered"),
      settledAt: 2_000 + index,
    });
  }
  for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
    /* Settled filler: compaction retires delivered history only (#1538), so the
       rows that push older entries out are delivered. */
    enqueueOutbox(conversation, {
      id: `active-cap-filler-${index}`,
      text: `active cap filler ${index}`,
      images: 0,
      at: 10_000 + index,
    });
    updateOutbox(conversation, `active-cap-filler-${index}`, { state: "delivered", settledAt: 10_000 + index });
  }

  enqueueOutbox(conversation, {
    id: "pending-oldest-active-text",
    text: "active owner text 0",
    images: 0,
    at: 20_000,
  });
  enqueueOutbox(conversation, {
    id: "pending-newest-active-text",
    text: "active owner text 512",
    images: 0,
    at: 20_001,
  });
  resetOutboxForTests();

  publishTranscriptEchoes(conversation, [
    { generation, id: "row:oldest:0", text: "active owner text 0" },
    { generation, id: "row:newest:0", text: "active owner text 512" },
  ]);

  const queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "pending-oldest-active-text")?.retiredEchoId)
    .toBeUndefined();
  expect(queue.find((entry) => entry.id === "pending-newest-active-text")?.retiredEchoId)
    .toBeDefined();
});

test("issue 626: the completed-owner cap deterministically preserves the newest 512 occurrences", () => {
  const conversation = "conversation_626_completed_tier_cap";
  const generation = "/transcripts/626-completed-tier-cap.jsonl";
  const completedOwnerCount = 513;

  for (let index = 0; index < completedOwnerCount; index += 1) {
    const id = `completed-owner-${index}`;
    const text = `completed owner text ${index}`;
    enqueueOutbox(conversation, {
      id,
      text,
      images: 0,
      at: 1_000 + index,
    });
    updateOutbox(conversation, id, {
      state: outboxStateForReceiptStatus("delivered"),
      settledAt: 2_000 + index,
    });
    publishTranscriptEchoes(conversation, [{
      generation,
      id: `row:completed:${index}`,
      text,
    }]);
  }
  for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
    /* Settled filler: compaction retires delivered history only (#1538), so the
       rows that push older entries out are delivered. */
    enqueueOutbox(conversation, {
      id: `completed-cap-filler-${index}`,
      text: `completed cap filler ${index}`,
      images: 0,
      at: 10_000 + index,
    });
    updateOutbox(conversation, `completed-cap-filler-${index}`, { state: "delivered", settledAt: 10_000 + index });
  }

  publishTranscriptEchoes(conversation, Array.from({ length: 513 }, (_, index) => ({
    generation: "/transcripts/626-completed-ledger-churn.jsonl",
    id: `row:ledger-churn:${index}`,
    text: `ledger churn text ${index}`,
  })));
  enqueueOutbox(conversation, {
    id: "pending-oldest-completed-text",
    text: "completed owner text 0",
    images: 0,
    at: 20_000,
  });
  enqueueOutbox(conversation, {
    id: "pending-newest-completed-text",
    text: "completed owner text 512",
    images: 0,
    at: 20_001,
  });
  resetOutboxForTests();

  publishTranscriptEchoes(conversation, [
    { generation, id: "row:completed:0", text: "completed owner text 0" },
    { generation, id: "row:completed:512", text: "completed owner text 512" },
  ]);

  const queue = readOutbox(conversation);
  expect(queue.find((entry) => entry.id === "pending-oldest-completed-text")?.retiredEchoId)
    .toBeDefined();
  expect(queue.find((entry) => entry.id === "pending-newest-completed-text")?.retiredEchoId)
    .toBeUndefined();
});

test("issue 626: an active claim advances pending ownership when the completed tier is full", () => {
  const originalDateNow = Date.now;
  Date.now = () => 50_000;
  try {
    const conversation = "conversation_626_full_completed_transition";
    const generation = "/transcripts/626-full-completed-transition.jsonl";
    const repeated = "same text while the completed tier is full";

    enqueueOutbox(conversation, {
      id: "active-owner-before-full-completed-tier",
      text: repeated,
      images: 0,
      at: 1_000,
    });
    updateOutbox(conversation, "active-owner-before-full-completed-tier", {
      state: outboxStateForReceiptStatus("delivered"),
      settledAt: 1_001,
    });
    for (let index = 0; index < 512 + OUTBOX_LIMIT; index += 1) {
      const id = `full-completed-owner-${index}`;
      const text = `full completed owner text ${index}`;
      enqueueOutbox(conversation, {
        id,
        text,
        images: 0,
        at: 2_000 + index,
      });
      updateOutbox(conversation, id, {
        state: outboxStateForReceiptStatus("delivered"),
        settledAt: 2_000 + index,
      });
      publishTranscriptEchoes(conversation, [{
        generation,
        id: `row:full-completed:${index}`,
        text,
      }]);
    }
    enqueueOutbox(conversation, {
      id: "pending-after-full-completed-tier",
      text: repeated,
      images: 0,
      at: 10_000,
    });

    const delayedEcho = {
      generation,
      id: "row:delayed-active-owner:0",
      text: repeated,
    };
    publishTranscriptEchoes(conversation, [delayedEcho]);
    expect(readOutbox(conversation).find(
      (entry) => entry.id === "pending-after-full-completed-tier",
    )?.retiredEchoId).toBeUndefined();

    resetOutboxForTests();
    publishTranscriptEchoes(conversation, [delayedEcho]);
    const refreshed = readOutbox(conversation).find(
      (entry) => entry.id === "pending-after-full-completed-tier",
    );
    expect(refreshed?.retiredEchoId).toBeUndefined();
    expect(refreshed?.echoBaselineIds).toContain(
      JSON.stringify([generation, delayedEcho.id]),
    );
  } finally {
    Date.now = originalDateNow;
  }
});

test("issue 626: identity adoption preserves submission order for identical occurrences", () => {
  const provisional = "spawn:launch_626_order";
  const conversation = "conversation_626_order";
  const text = "same text across identity adoption";

  enqueueOutbox(provisional, {
    id: "older-provisional",
    text,
    images: 0,
    at: 1_000,
  });
  enqueueOutbox(conversation, {
    id: "newer-canonical",
    text,
    images: 0,
    at: 2_000,
  });

  adoptOutbox(provisional, conversation);
  expect(readOutbox(conversation).map((entry) => entry.id))
    .toEqual(["older-provisional", "newer-canonical"]);

  publishTranscriptEchoes(conversation, [{ id: "row:40:0", text }]);
  expect(readOutbox(conversation).find((entry) => entry.id === "older-provisional"))
    .toMatchObject({ retiredEchoId: "row:40:0" });
  expect(readOutbox(conversation).find((entry) => entry.id === "newer-canonical")?.retiredEchoId)
    .toBeUndefined();
});

describe("outboxStateForReceiptStatus (P1#4)", () => {
  test("admitted-but-not-delivered stays delivering; only a delivered receipt reads delivered", () => {
    expect(outboxStateForReceiptStatus("queued")).toBe("delivering");
    expect(outboxStateForReceiptStatus("delivering")).toBe("delivering");
    expect(outboxStateForReceiptStatus("delivered")).toBe("delivered");
    expect(outboxStateForReceiptStatus("applied")).toBe("delivered");
    expect(outboxStateForReceiptStatus("rejected")).toBe("failed");
    expect(outboxStateForReceiptStatus("failed")).toBe("failed");
  });
});

describe("seedLaunchOutbox (P1#2)", () => {
  test("seeds the initial launch prompt as a launch-owned delivering bubble, idempotently", () => {
    seedLaunchOutbox("conversation_live", { id: "launch_1", text: "the launch prompt", images: 0, at: 1_000 });
    const queue = readOutbox("conversation_live");
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ id: "launch_1", text: "the launch prompt", state: "delivering", launchOwned: true });
    /* A re-seed (re-render / reload replay) is a no-op — the state is preserved. */
    updateOutbox("conversation_live", "launch_1", { state: "delivered" });
    seedLaunchOutbox("conversation_live", { id: "launch_1", text: "the launch prompt", images: 0, at: 2_000 });
    expect(readOutbox("conversation_live")[0]!.state).toBe("delivered");
  });

  test("a launch-owned bubble never dispatches and never blocks the operator's follow-up messages", () => {
    seedLaunchOutbox("conv", { id: "launch_1", text: "the launch prompt", images: 0, at: 1_000 });
    // The dispatcher ignores the launch-owned entry entirely.
    expect(nextDispatch(readOutbox("conv"))).toBeNull();
    // A follow-up the operator queues dispatches immediately, despite the
    // launch-owned bubble still being "delivering".
    submit("conv", "k2", "follow-up message");
    expect(nextDispatch(readOutbox("conv"))?.id).toBe("k2");
  });

  test("a launch-owned bubble survives a refresh unchanged (never re-queued or re-dispatched)", () => {
    seedLaunchOutbox("conv", { id: "launch_1", text: "the launch prompt", images: 0, at: 1_000 });
    resetOutboxForTests();
    const restored = readOutbox("conv");
    expect(restored[0]).toMatchObject({ state: "delivering", launchOwned: true });
    expect(nextDispatch(restored)).toBeNull();
  });

  test("issue 626: a compacted terminal launch cannot be reseeded after adoption and refresh", () => {
    const provisional = "spawn:launch_626_terminal";
    const conversation = "conversation_626_terminal";
    const text = "terminal launch prompt";
    const echo = {
      generation: "/transcripts/626-terminal-launch.jsonl",
      id: "row:0:0",
      text,
    };

    seedLaunchOutbox(provisional, {
      id: "launch_626_terminal",
      text,
      images: 0,
      at: 1_000,
    });
    publishTranscriptEchoes(provisional, [echo]);
    expect(readOutbox(provisional)[0]?.id).toBe("launch_626_terminal");
    expect(typeof readOutbox(provisional)[0]?.retiredEchoId).toBe("string");

    for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
      /* Settled filler: compaction retires delivered history only (#1538), so the
         rows that push older entries out are delivered. */
      enqueueOutbox(provisional, {
        id: `terminal-launch-filler-${index}`,
        text: `terminal launch filler ${index}`,
        images: 0,
        at: 2_000 + index,
      });
      updateOutbox(provisional, `terminal-launch-filler-${index}`, { state: "delivered", settledAt: 2_000 + index });
    }
    expect(readOutbox(provisional).some((entry) => entry.id === "launch_626_terminal")).toBe(false);

    adoptOutbox(provisional, conversation);
    resetOutboxForTests();
    publishTranscriptEchoes(conversation, []);
    seedLaunchOutbox(conversation, {
      id: "launch_626_terminal",
      text,
      images: 0,
      at: 1_000,
    });

    const refreshed = readOutbox(conversation);
    expect(refreshed).toHaveLength(OUTBOX_LIMIT);
    expect(refreshed.some((entry) => entry.id === "launch_626_terminal")).toBe(false);
    expect(refreshed[0]?.id).toBe("terminal-launch-filler-0");
  });

  test("issue 626: response-started launch retirement survives ledger rollover, adoption, and recurring seeds", () => {
    const provisional = "spawn:launch_626_response_terminal";
    const conversation = "conversation_626_response_terminal";
    const launchId = "launch_626_response_terminal";
    const text = "response-started launch without a transcript echo";

    seedLaunchOutbox(provisional, {
      id: launchId,
      text,
      images: 0,
      at: 1_000,
    });
    markOutboxResponded(provisional, launchId, 1_100);
    expect(visibleOutbox(readOutbox(provisional), echoes(), 1_101)).toEqual([]);

    for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
      /* Settled filler: compaction retires delivered history only (#1538), so the
         rows that push older entries out are delivered. */
      enqueueOutbox(provisional, {
        id: `response-terminal-warm-${index}`,
        text: `response terminal warm ${index}`,
        images: 0,
        at: 2_000 + index,
      });
      updateOutbox(provisional, `response-terminal-warm-${index}`, { state: "delivered", settledAt: 2_000 + index });
    }
    expect(readOutbox(provisional).some((entry) => entry.id === launchId)).toBe(false);

    adoptOutbox(provisional, conversation);
    for (let index = 0; index < 512 + OUTBOX_LIMIT + 1; index += 1) {
      const id = `response-terminal-churn-${index}`;
      const churnText = `response terminal churn ${index}`;
      enqueueOutbox(conversation, {
        id,
        text: churnText,
        images: 0,
        at: 3_000 + index,
      });
      updateOutbox(conversation, id, {
        state: outboxStateForReceiptStatus("delivered"),
        settledAt: 3_000 + index,
      });
      publishTranscriptEchoes(conversation, [{
        generation: index < 256
          ? "/transcripts/626-response-terminal-1.jsonl"
          : "/transcripts/626-response-terminal-2.jsonl",
        id: `row:response-terminal:${index}`,
        text: churnText,
      }]);
    }
    enqueueOutbox(conversation, {
      id: "response-terminal-unrelated-pending",
      text: "unrelated pending survives response terminal churn",
      images: 0,
      at: 10_000,
    });

    resetOutboxForTests();
    seedLaunchOutbox(conversation, {
      id: launchId,
      text,
      images: 0,
      at: 1_000,
    });
    resetOutboxForTests();
    seedLaunchOutbox(conversation, {
      id: launchId,
      text,
      images: 0,
      at: 1_000,
    });

    const refreshed = readOutbox(conversation);
    expect(refreshed.some((entry) => entry.id === launchId)).toBe(false);
    expect(refreshed.find((entry) => entry.id === "response-terminal-unrelated-pending")?.state)
      .toBe("queued");
    expect(visibleOutbox(refreshed, echoes(), 11_000).some((entry) => entry.id === launchId))
      .toBe(false);
  });

  test("issue 626: delivered-TTL launch retirement survives ledger rollover, adoption, and recurring seeds", () => {
    const originalDateNow = Date.now;
    const settledAt = 1_100;
    Date.now = () => settledAt + OUTBOX_DELIVERED_TTL_MS;
    try {
      const provisional = "spawn:launch_626_ttl_terminal";
      const conversation = "conversation_626_ttl_terminal";
      const launchId = "launch_626_ttl_terminal";
      const text = "delivered launch whose transcript echo never arrives";

      seedLaunchOutbox(provisional, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });
      updateOutbox(provisional, launchId, {
        state: outboxStateForReceiptStatus("delivered"),
        settledAt,
      });
      expect(visibleOutbox(readOutbox(provisional), echoes(), Date.now())).toEqual([]);

      for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
        /* Settled filler: compaction retires delivered history only (#1538), so the
           rows that push older entries out are delivered. */
        enqueueOutbox(provisional, {
          id: `ttl-terminal-warm-${index}`,
          text: `ttl terminal warm ${index}`,
          images: 0,
          at: 2_000 + index,
        });
        updateOutbox(provisional, `ttl-terminal-warm-${index}`, { state: "delivered", settledAt: 2_000 + index });
      }
      expect(readOutbox(provisional).some((entry) => entry.id === launchId)).toBe(false);

      adoptOutbox(provisional, conversation);
      for (let index = 0; index < 512 + OUTBOX_LIMIT + 1; index += 1) {
        const id = `ttl-terminal-churn-${index}`;
        const churnText = `ttl terminal churn ${index}`;
        enqueueOutbox(conversation, {
          id,
          text: churnText,
          images: 0,
          at: 3_000 + index,
        });
        updateOutbox(conversation, id, {
          state: outboxStateForReceiptStatus("delivered"),
          settledAt: 3_000 + index,
        });
        publishTranscriptEchoes(conversation, [{
          generation: index < 256
            ? "/transcripts/626-ttl-terminal-1.jsonl"
            : "/transcripts/626-ttl-terminal-2.jsonl",
          id: `row:ttl-terminal:${index}`,
          text: churnText,
        }]);
      }
      enqueueOutbox(conversation, {
        id: "ttl-terminal-unrelated-pending",
        text: "unrelated pending survives TTL terminal churn",
        images: 0,
        at: 10_000,
      });

      resetOutboxForTests();
      seedLaunchOutbox(conversation, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });
      resetOutboxForTests();
      seedLaunchOutbox(conversation, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });

      const refreshed = readOutbox(conversation);
      expect(refreshed.some((entry) => entry.id === launchId)).toBe(false);
      expect(refreshed.find((entry) => entry.id === "ttl-terminal-unrelated-pending")?.state)
        .toBe("queued");
      expect(visibleOutbox(refreshed, echoes(), Date.now()).some((entry) => entry.id === launchId))
        .toBe(false);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("issue 626: a delivered launch compacted inside the TTL reseeds as delivered and still retires at the TTL", () => {
    const originalDateNow = Date.now;
    const settledAt = 1_100;
    /* Inside the TTL window: the launch settled recently and its echo has not
       arrived yet. */
    let now = settledAt + 60_000;
    Date.now = () => now;
    try {
      const provisional = "spawn:launch_626_ttl_reseed";
      const conversation = "conversation_626_ttl_reseed";
      const launchId = "launch_626_ttl_reseed";
      const text = "delivered launch compacted before its TTL elapses";

      seedLaunchOutbox(provisional, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });
      updateOutbox(provisional, launchId, {
        state: outboxStateForReceiptStatus("delivered"),
        settledAt,
      });
      expect(visibleOutbox(readOutbox(provisional), echoes(), now).map((entry) => entry.id))
        .toEqual([launchId]);

      /* Compaction evicts the delivered entry from the recent queue BEFORE the
         TTL elapses; its settlement survives only in the current-launch slot. */
      for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
        /* Settled filler: compaction retires delivered history only (#1538), so the
           rows that push older entries out are delivered. */
        enqueueOutbox(provisional, {
          id: `ttl-reseed-warm-${index}`,
          text: `ttl reseed warm ${index}`,
          images: 0,
          at: 2_000 + index,
        });
        updateOutbox(provisional, `ttl-reseed-warm-${index}`, { state: "delivered", settledAt: 2_000 + index });
      }
      expect(readOutbox(provisional).some((entry) => entry.id === launchId)).toBe(false);

      /* The recurring LogFeed seed fires once inside the TTL window. The bubble
         must come back visibly DELIVERED with its original settlement — never as
         a fresh delivering entry that no echo or TTL could ever retire. */
      seedLaunchOutbox(provisional, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });
      const reseeded = readOutbox(provisional).find((entry) => entry.id === launchId);
      expect(reseeded?.state).toBe("delivered");
      expect(reseeded?.settledAt).toBe(settledAt);
      expect(visibleOutbox(readOutbox(provisional), echoes(), now).some((entry) => entry.id === launchId))
        .toBe(true);

      /* Past the TTL the launch retires and a recurring seed cannot revive it. */
      now = settledAt + OUTBOX_DELIVERED_TTL_MS;
      expect(visibleOutbox(readOutbox(provisional), echoes(), now).some((entry) => entry.id === launchId))
        .toBe(false);
      seedLaunchOutbox(provisional, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });
      expect(visibleOutbox(readOutbox(provisional), echoes(), now).some((entry) => entry.id === launchId))
        .toBe(false);

      /* Adoption, generation rollover past both retention bounds, and tail
         eviction leave the launch retired. */
      adoptOutbox(provisional, conversation);
      for (let index = 0; index < 512 + OUTBOX_LIMIT + 1; index += 1) {
        const id = `ttl-reseed-churn-${index}`;
        const churnText = `ttl reseed churn ${index}`;
        enqueueOutbox(conversation, {
          id,
          text: churnText,
          images: 0,
          at: 3_000 + index,
        });
        updateOutbox(conversation, id, {
          state: outboxStateForReceiptStatus("delivered"),
          settledAt: 3_000 + index,
        });
        publishTranscriptEchoes(conversation, [{
          generation: index < 256
            ? "/transcripts/626-ttl-reseed-1.jsonl"
            : "/transcripts/626-ttl-reseed-2.jsonl",
          id: `row:ttl-reseed:${index}`,
          text: churnText,
        }]);
      }
      enqueueOutbox(conversation, {
        id: "ttl-reseed-unrelated-pending",
        text: "unrelated pending survives the TTL reseed retirement",
        images: 0,
        at: 10_000,
      });

      /* Refresh/reconnect plus further recurring seeds never resurrect it. */
      resetOutboxForTests();
      publishTranscriptEchoes(conversation, []);
      seedLaunchOutbox(conversation, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });
      resetOutboxForTests();
      seedLaunchOutbox(conversation, {
        id: launchId,
        text,
        images: 0,
        at: 1_000,
      });

      const refreshed = readOutbox(conversation);
      expect(refreshed.some((entry) => entry.id === launchId)).toBe(false);
      expect(refreshed.find((entry) => entry.id === "ttl-reseed-unrelated-pending")?.state)
        .toBe("queued");
      expect(visibleOutbox(refreshed, echoes(), now).some((entry) => entry.id === launchId))
        .toBe(false);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("issue 648: a delivered receipt settles a launch bubble whose transcript echo never matches, and it retires on the TTL", () => {
    const originalDateNow = Date.now;
    Date.now = () => 5_000;
    try {
      const provisional = "spawn:launch_648_structured";
      const conversation = "conversation_648_structured";
      const launchId = "launch_648_structured";
      const displayed = "Прочитай синтетичну розмову у файлі-фікстурі та підсумуй її";
      const echo = displayed;
      const deliveredAt = 4_240;

      /* The launch prompt seeds as a delivering, launch-owned bubble. */
      seedLaunchOutbox(provisional, {
        id: launchId,
        text: displayed,
        images: 0,
        at: 4_000,
        echoText: echo,
      });
      expect(readOutbox(provisional)[0]).toMatchObject({ state: "delivering", launchOwned: true });

      /* The structured spawn's replayed user record is journaled with SDK / agent
         provenance, so the transcript renders it as a SYSTEM row — it never lands
         as a user echo that text-matches the bubble's identity. Simulate exactly
         that: a transcript whose only user-classified rows carry unrelated text. */
      publishTranscriptEchoes(provisional, [{
        generation: "/transcripts/648-structured.jsonl",
        id: "row:0:0",
        text: "some unrelated user row that does not match the launch echo",
      }]);

      /* Without consuming the delivered receipt the bubble is stranded: a
         launch-owned `delivering` entry has no TTL, so even far past the delivered
         TTL it is STILL visible — the eternal "Доставляється" ghost of #648. */
      const wayPastTtl = deliveredAt + OUTBOX_DELIVERED_TTL_MS + 60_000;
      expect(visibleOutbox(readOutbox(provisional), echoes(), wayPastTtl)
        .some((entry) => entry.id === launchId)).toBe(true);
      expect(readOutbox(provisional).find((entry) => entry.id === launchId)?.state).toBe("delivering");

      /* The server-projected delivered receipt settles it to `delivered` with the
         receipt time as `settledAt`, INDEPENDENT of any echo match. */
      settleLaunchOutboxDelivered(provisional, { id: launchId, at: 4_000, settledAt: deliveredAt });
      const settled = readOutbox(provisional).find((entry) => entry.id === launchId);
      expect(settled?.state).toBe("delivered");
      expect(settled?.settledAt).toBe(deliveredAt);

      /* Inside the delivered TTL it renders (as delivered); past it, it retires. */
      expect(visibleOutbox(readOutbox(provisional), echoes(), deliveredAt + 60_000)
        .some((entry) => entry.id === launchId)).toBe(true);
      expect(visibleOutbox(readOutbox(provisional), echoes(), wayPastTtl)
        .some((entry) => entry.id === launchId)).toBe(false);

      /* The settlement is idempotent and monotonic — a re-projected receipt keeps
         the original settledAt and never revives a fresh delivering entry. */
      settleLaunchOutboxDelivered(provisional, { id: launchId, at: 4_000, settledAt: deliveredAt + 999 });
      expect(readOutbox(provisional).find((entry) => entry.id === launchId)?.settledAt).toBe(deliveredAt);

      /* The settlement survives adoption, refresh, and a recurring reseed inside
         the TTL: the bubble comes back visibly DELIVERED, not delivering. */
      adoptOutbox(provisional, conversation);
      resetOutboxForTests();
      Date.now = () => deliveredAt + 30_000;
      seedLaunchOutbox(conversation, { id: launchId, text: displayed, images: 0, at: 4_000, echoText: echo });
      const reseeded = readOutbox(conversation).find((entry) => entry.id === launchId);
      expect(reseeded?.state).toBe("delivered");
      expect(reseeded?.settledAt).toBe(deliveredAt);

      /* Past the TTL the launch retires for good and a reseed cannot revive it. */
      resetOutboxForTests();
      Date.now = () => deliveredAt + OUTBOX_DELIVERED_TTL_MS;
      seedLaunchOutbox(conversation, { id: launchId, text: displayed, images: 0, at: 4_000, echoText: echo });
      expect(visibleOutbox(readOutbox(conversation), echoes(), deliveredAt + OUTBOX_DELIVERED_TTL_MS)
        .some((entry) => entry.id === launchId)).toBe(false);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("issue 648: a delivered receipt for one launch never settles an unrelated launch's slot", () => {
    const conversation = "conversation_648_isolation";
    seedLaunchOutbox(conversation, { id: "launch_a", text: "launch A prompt", images: 0, at: 1_000 });
    /* A receipt addressed to a DIFFERENT launch id must not touch the live slot
       or the visible bubble — the current launch stays delivering. */
    settleLaunchOutboxDelivered(conversation, { id: "launch_b", at: 900, settledAt: 950 });
    expect(readOutbox(conversation).find((entry) => entry.id === "launch_a")?.state).toBe("delivering");
  });

  test("issue 922: a pathless failed launch settles its optimistic bubble and stamps exact ownership", () => {
    const conversation = "conversation_922_failed_launch";
    const owner = { conversationId: conversation, generation: 1 };
    seedLaunchOutbox(conversation, {
      id: "launch_922_failed", text: "synthetic kickoff", images: 0, at: 1_000,
    });
    settleLaunchOutboxFailed(conversation, {
      id: "launch_922_failed", at: 1_000, error: "runtime admission timed out", owner,
    });
    expect(readOutbox(conversation)[0]).toMatchObject({
      state: "failed",
      error: "runtime admission timed out",
      owner,
    });
    expect(visibleOutbox(readOutbox(conversation), echoes(), 2_000, owner)).toHaveLength(1);
    expect(visibleOutbox(
      readOutbox(conversation),
      echoes(),
      2_000,
      { conversationId: "conversation_922_other", generation: 1 },
    )).toEqual([]);
  });

  test("issue 648: an echo match still wins when it lands before the delivered receipt is consumed", () => {
    const provisional = "spawn:launch_648_echo_first";
    const text = "launch prompt that DOES echo as a user row";
    seedLaunchOutbox(provisional, { id: "launch_echo_first", text, images: 0, at: 1_000 });
    publishTranscriptEchoes(provisional, [{
      generation: "/transcripts/648-echo-first.jsonl",
      id: "row:echo:0",
      text,
    }]);
    const retired = readOutbox(provisional).find((entry) => entry.id === "launch_echo_first");
    expect(typeof retired?.retiredEchoId).toBe("string");
    /* A delayed delivered receipt is a no-op on an already echo-retired bubble. */
    settleLaunchOutboxDelivered(provisional, { id: "launch_echo_first", at: 1_000, settledAt: 2_000 });
    const after = readOutbox(provisional).find((entry) => entry.id === "launch_echo_first");
    expect(after?.retiredEchoId).toBe(retired?.retiredEchoId);
    expect(visibleOutbox(readOutbox(provisional), echoes([text, 1]), 3_000)
      .some((entry) => entry.id === "launch_echo_first")).toBe(false);
  });

  test("issue 626: terminal launch retirement survives both ledgers churning beyond 512 entries", () => {
    const provisional = "spawn:launch_626_terminal_priority";
    const conversation = "conversation_626_terminal_priority";
    const launchId = "launch_626_terminal_priority";
    const text = "terminal launch prompt beyond both retention bounds";
    const firstGeneration = "/transcripts/626-terminal-priority-1.jsonl";
    const secondGeneration = "/transcripts/626-terminal-priority-2.jsonl";

    seedLaunchOutbox(provisional, {
      id: launchId,
      text,
      images: 0,
      at: 1_000,
    });
    publishTranscriptEchoes(provisional, [{
      generation: firstGeneration,
      id: "row:launch:0",
      text,
    }]);
    expect(readOutbox(provisional)[0]?.retiredEchoId).toBeDefined();

    for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
      const id = `terminal-priority-warm-${index}`;
      const churnText = `terminal priority warm ${index}`;
      enqueueOutbox(provisional, {
        id,
        text: churnText,
        images: 0,
        at: 2_000 + index,
      });
      updateOutbox(provisional, id, {
        state: outboxStateForReceiptStatus("delivered"),
        settledAt: 2_000 + index,
      });
      publishTranscriptEchoes(provisional, [{
        generation: firstGeneration,
        id: `row:warm:${index}`,
        text: churnText,
      }]);
    }
    expect(readOutbox(provisional).some((entry) => entry.id === launchId)).toBe(false);

    adoptOutbox(provisional, conversation);
    publishTranscriptEchoes(conversation, []);
    resetOutboxForTests();

    for (let index = 0; index < 512 + OUTBOX_LIMIT + 1; index += 1) {
      const id = `terminal-priority-churn-${index}`;
      const churnText = `terminal priority churn ${index}`;
      enqueueOutbox(conversation, {
        id,
        text: churnText,
        images: 0,
        at: 3_000 + index,
      });
      updateOutbox(conversation, id, {
        state: outboxStateForReceiptStatus("delivered"),
        settledAt: 3_000 + index,
      });
      publishTranscriptEchoes(conversation, [{
        generation: index < 256 ? firstGeneration : secondGeneration,
        id: `row:churn:${index}`,
        text: churnText,
      }]);
    }
    enqueueOutbox(conversation, {
      id: "terminal-priority-unrelated-pending",
      text: "keep unrelated pending after launch retirement",
      images: 0,
      at: 10_000,
    });
    publishTranscriptEchoes(conversation, []);
    resetOutboxForTests();

    seedLaunchOutbox(conversation, {
      id: launchId,
      text,
      images: 0,
      at: 1_000,
    });
    let refreshed = readOutbox(conversation);
    expect(refreshed.some((entry) => entry.id === launchId)).toBe(false);
    expect(refreshed.find((entry) => entry.id === "terminal-priority-unrelated-pending")?.state)
      .toBe("queued");

    resetOutboxForTests();
    seedLaunchOutbox(conversation, {
      id: launchId,
      text,
      images: 0,
      at: 1_000,
    });
    refreshed = readOutbox(conversation);
    expect(refreshed.some((entry) => entry.id === launchId)).toBe(false);
    expect(visibleOutbox(refreshed, echoes(), 11_000).some((entry) => entry.id === launchId))
      .toBe(false);
  });

  test("issue 626: the current-launch slot deterministically preserves the newest terminal launch", () => {
    const conversation = "conversation_626_current_launch_cap";
    const generation = "/transcripts/626-current-launch-cap.jsonl";

    seedLaunchOutbox(conversation, {
      id: "older-terminal-launch",
      text: "older terminal launch text",
      images: 0,
      at: 1_000,
    });
    publishTranscriptEchoes(conversation, [{
      generation,
      id: "row:older-launch:0",
      text: "older terminal launch text",
    }]);
    for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
      /* Settled filler: compaction retires delivered history only (#1538), so the
         rows that push older entries out are delivered. */
      enqueueOutbox(conversation, {
        id: `current-launch-filler-${index}`,
        text: `current launch filler ${index}`,
        images: 0,
        at: 2_000 + index,
      });
      updateOutbox(conversation, `current-launch-filler-${index}`, { state: "delivered", settledAt: 2_000 + index });
    }

    seedLaunchOutbox(conversation, {
      id: "newer-terminal-launch",
      text: "newer terminal launch text",
      images: 0,
      at: 3_000,
    });
    publishTranscriptEchoes(conversation, [{
      generation,
      id: "row:newer-launch:0",
      text: "newer terminal launch text",
    }]);

    for (let index = 0; index < 512 + OUTBOX_LIMIT + 1; index += 1) {
      const id = `current-launch-churn-${index}`;
      const text = `current launch churn ${index}`;
      enqueueOutbox(conversation, {
        id,
        text,
        images: 0,
        at: 4_000 + index,
      });
      updateOutbox(conversation, id, {
        state: outboxStateForReceiptStatus("delivered"),
        settledAt: 4_000 + index,
      });
      publishTranscriptEchoes(conversation, [{
        generation,
        id: `row:current-launch-churn:${index}`,
        text,
      }]);
    }
    publishTranscriptEchoes(conversation, []);
    resetOutboxForTests();

    seedLaunchOutbox(conversation, {
      id: "older-terminal-launch",
      text: "older terminal launch text",
      images: 0,
      at: 1_000,
    });
    seedLaunchOutbox(conversation, {
      id: "newer-terminal-launch",
      text: "newer terminal launch text",
      images: 0,
      at: 3_000,
    });

    const queue = readOutbox(conversation);
    expect(queue.some((entry) => entry.id === "older-terminal-launch")).toBe(true);
    expect(queue.some((entry) => entry.id === "newer-terminal-launch")).toBe(false);
  });

  test("issue 626: delayed-echo and no-echo terminal reasons coexist for one current launch", () => {
    const originalDateNow = Date.now;
    const conversation = "conversation_626_current_launch_reasons";
    Date.now = () => 1_100;
    try {
      seedLaunchOutbox(conversation, {
        id: "launch-with-both-terminal-reasons",
        text: "launch with delayed echo and response evidence",
        images: 0,
        at: 1_000,
      });
      publishTranscriptEchoes(conversation, [{
        generation: "/transcripts/626-current-launch-reasons.jsonl",
        id: "row:launch:0",
        text: "launch with delayed echo and response evidence",
      }]);
      markOutboxResponded(conversation, "launch-with-both-terminal-reasons", 1_200);

      expect(JSON.parse(
        dom.sessionStorage.getItem(`llvOutboxCurrentLaunch:${conversation}`) ?? "null",
      )).toMatchObject({
        retiredEchoId: expect.any(String),
        terminalReason: "response-started",
      });
    } finally {
      Date.now = originalDateNow;
    }
  });

  test.each(["response-started", "delivered-ttl"] as const)(
    "issue 626: the current-launch slot deterministically replaces an older %s retirement",
    (reason) => {
      const originalDateNow = Date.now;
      Date.now = () => 1_000_000;
      try {
        const conversation = `conversation_626_current_launch_${reason}`;
        const retire = (id: string, at: number) => {
          if (reason === "response-started") {
            markOutboxResponded(conversation, id, at);
            return;
          }
          updateOutbox(conversation, id, {
            state: outboxStateForReceiptStatus("delivered"),
            settledAt: at,
          });
        };

        seedLaunchOutbox(conversation, {
          id: "older-no-echo-launch",
          text: "older no-echo launch text",
          images: 0,
          at: 1_000,
        });
        retire("older-no-echo-launch", 1_100);
        for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
          /* Settled filler: compaction retires delivered history only (#1538), so the
             rows that push older entries out are delivered. */
          enqueueOutbox(conversation, {
            id: `older-no-echo-filler-${reason}-${index}`,
            text: `older no-echo filler ${reason} ${index}`,
            images: 0,
            at: 2_000 + index,
          });
          updateOutbox(conversation, `older-no-echo-filler-${reason}-${index}`, { state: "delivered", settledAt: 2_000 + index });
        }

        seedLaunchOutbox(conversation, {
          id: "newer-no-echo-launch",
          text: "newer no-echo launch text",
          images: 0,
          at: 3_000,
        });
        retire("newer-no-echo-launch", 3_100);
        for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
          /* Settled filler: compaction retires delivered history only (#1538), so the
             rows that push older entries out are delivered. */
          enqueueOutbox(conversation, {
            id: `newer-no-echo-filler-${reason}-${index}`,
            text: `newer no-echo filler ${reason} ${index}`,
            images: 0,
            at: 4_000 + index,
          });
          updateOutbox(conversation, `newer-no-echo-filler-${reason}-${index}`, { state: "delivered", settledAt: 4_000 + index });
        }

        resetOutboxForTests();
        seedLaunchOutbox(conversation, {
          id: "older-no-echo-launch",
          text: "older no-echo launch text",
          images: 0,
          at: 1_000,
        });
        seedLaunchOutbox(conversation, {
          id: "newer-no-echo-launch",
          text: "newer no-echo launch text",
          images: 0,
          at: 3_000,
        });

        const queue = readOutbox(conversation);
        expect(queue.some((entry) => entry.id === "older-no-echo-launch")).toBe(true);
        expect(queue.some((entry) => entry.id === "newer-no-echo-launch")).toBe(false);
      } finally {
        Date.now = originalDateNow;
      }
    },
  );

  test("the seeded launch bubble is adopted into the materialized conversation identity", () => {
    // Seeded under the launch placeholder, then the composer adopts it forward.
    seedLaunchOutbox("spawn:launch_1", { id: "launch_1", text: "the launch prompt", images: 0, at: 1_000 });
    adoptOutbox("spawn:launch_1", "conversation_live");
    expect(readOutbox("spawn:launch_1")).toHaveLength(0);
    expect(readOutbox("conversation_live")[0]).toMatchObject({ id: "launch_1", launchOwned: true });
  });

  test.each([
    ["builder", "You are a Builder in TDD mode.\n\nLLV615_RAW_PROMPT"],
    ["reviewer", "You are a Reviewer.\nSafety fences:\n- stay in scope\n\nLLV615_RAW_PROMPT"],
  ])("issue 615 HIGH2: a %s role launch displays the raw draft but retires on the canonical scaffolded echo", (_role, scaffolded) => {
    const raw = "LLV615_RAW_PROMPT";
    /* The composer seeds the RAW operator draft (no scaffold — the server adds
       it), so the bubble is user-facing. Its canonical echo identity is the
       delivered scaffolded text the transcript will actually record. */
    seedLaunchOutbox("conversation_615", { id: "launch_615", text: raw, images: 1, at: 1_000, echoText: scaffolded });
    const queue = readOutbox("conversation_615");
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ text: raw, echoText: scaffolded, launchOwned: true });

    /* Exact-text matching on the RAW draft can NEVER retire it — the transcript
       echoes the scaffolded text, not the raw draft. The bubble stays visible. */
    expect(visibleOutbox(queue, echoes(raw), 5_000).map((e) => e.id)).toEqual(["launch_615"]);
    /* The canonical scaffolded echo landing in the transcript retires it. */
    expect(visibleOutbox(queue, echoes(scaffolded), 5_000)).toEqual([]);
  });

  test("issue 615 HIGH2: identical launch id reconciliation attaches the canonical echo identity while preserving the raw draft; refresh, images and zero duplicate hold", () => {
    const raw = "LLV615_RAW_PROMPT";
    const scaffolded = "You are a Builder in TDD mode.\n\nLLV615_RAW_PROMPT";
    /* DraftAgentPane seeds first, immediately, with the RAW draft and no echo
       identity (the client never composes the scaffold). */
    seedLaunchOutbox("conversation_615", { id: "launch_615", text: raw, images: 3, at: 1_000 });
    expect(readOutbox("conversation_615")[0]).toMatchObject({ text: raw, images: 3, launchOwned: true });
    /* Exact-text matching cannot retire it yet — this is the reported bug. */
    expect(visibleOutbox(readOutbox("conversation_615"), echoes(scaffolded), 5_000).map((e) => e.id)).toEqual(["launch_615"]);

    /* The next /api/files poll carries the server-projected launch: LogFeed
       re-seeds the SAME launch id WITH the canonical echo identity. Reconciliation
       attaches it to the existing bubble — one bubble, RAW draft preserved. */
    seedLaunchOutbox("conversation_615", { id: "launch_615", text: raw, images: 3, at: 2_000, echoText: scaffolded });
    const merged = readOutbox("conversation_615");
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ text: raw, images: 3, echoText: scaffolded, launchOwned: true });

    /* A refresh rehydrates the one reconciled bubble, echo identity intact. */
    resetOutboxForTests();
    const refreshed = readOutbox("conversation_615");
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatchObject({ text: raw, images: 3, echoText: scaffolded });

    /* The live scaffolded echo retires it — zero duplicate, zero lingering. */
    expect(visibleOutbox(refreshed, echoes(scaffolded), 5_000)).toEqual([]);
  });

  test("issue 614: a server-projected seed and the composer's own seed (identical launch id and text) are ONE bubble that survives a refresh and retires on its own echo — never a duplicate", () => {
    const identical = "LLV614_CANONICAL_PROBE_20260723";
    /* The board that ran the composer seeds under the canonical identity. */
    seedLaunchOutbox("conversation_614", { id: "launch_614", text: identical, images: 0, at: 1_000 });
    /* A later /api/files poll carries the server-projected launch prompt; LogFeed
       re-seeds by the SAME launch id with the SAME text — idempotent, no second
       bubble. This is also the ONLY seed a surface that never ran the composer
       (an MCP spawn observer, a second tab) receives. */
    seedLaunchOutbox("conversation_614", { id: "launch_614", text: identical, images: 0, at: 2_000 });
    expect(readOutbox("conversation_614")).toHaveLength(1);

    /* A page refresh (fresh module state) rehydrates exactly one launch-owned
       bubble from sessionStorage — the prompt is preserved, never re-queued. */
    resetOutboxForTests();
    const refreshed = readOutbox("conversation_614");
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatchObject({ id: "launch_614", text: identical, state: "delivering", launchOwned: true });

    /* Before the transcript flush the bubble is the only representation of the
       prompt (visible). */
    expect(visibleOutbox(refreshed, echoes(), 5_000).map((entry) => entry.id)).toEqual(["launch_614"]);
    /* Transcript adoption: the flushed transcript echoes the prompt exactly once,
       which retires the launch-owned bubble — one window, zero duplicate. */
    expect(visibleOutbox(refreshed, echoes(identical), 5_000)).toEqual([]);
  });

  test("issue 617: live adoption hides a role launch while preserving its delayed scaffold echo for occurrence ordering", () => {
    const scaffold = "You are a Builder in plain mode.";
    const owner = { conversationId: "conversation_617", generation: 1 };
    seedLaunchOutbox("conversation_617", {
      id: "launch_617",
      text: "",
      images: 1,
      at: 1_000,
      echoText: scaffold,
      owner,
    });
    retireLaunchOutboxOnAdoption("conversation_617", {
      id: "launch_617",
      adoptedAt: 2_000,
      owner,
    });
    enqueueOutbox("conversation_617", {
      id: "younger-identical",
      text: scaffold,
      images: 0,
      at: 3_000,
    });

    publishTranscriptEchoes("conversation_617", [{
      generation: "generation-live",
      id: "launch-scaffold-row",
      text: scaffold,
    }]);

    const queue = readOutbox("conversation_617");
    expect(queue.find((entry) => entry.id === "launch_617")).toMatchObject({
      state: "delivering",
      adoptedAt: 2_000,
      retiredEchoId: expect.any(String),
    });
    expect(visibleOutbox(queue, echoes(scaffold), 2_001, owner).map((entry) => entry.id))
      .toEqual(["younger-identical"]);
  });
});

describe("issue 653: pane ownership by durable conversation id", () => {
  const owner = (conversationId: string, generation = 1) => ({ conversationId, generation });
  const withOwner = (over: Partial<OutboxEntry>): OutboxEntry => ({
    id: "ccb088d2", text: "Round 2 review PR #618", images: 0, at: 1_000,
    state: "delivering", launchOwned: true, ...over,
  });

  test("a foreign-owned launch bubble is never rendered in an unrelated pane", () => {
    const queue = [withOwner({ owner: owner("conversation_A") })];
    /* Conversation B's pane (dead structured entry): the leaked bubble owned by A
       must not render. */
    expect(visibleOutbox(queue, echoes(), 5_000, owner("conversation_B"))).toEqual([]);
    /* A's own pane still shows it. */
    expect(visibleOutbox(queue, echoes(), 5_000, owner("conversation_A")).map((entry) => entry.id)).toEqual(["ccb088d2"]);
  });

  test("owner-less composer sends and same-owner launches still render", () => {
    const composer = { id: "k1", text: "hi", images: 0, at: 1, state: "queued" as const };
    const own = withOwner({ owner: owner("conversation_B") });
    expect(visibleOutbox([composer, own], echoes(), 5_000, owner("conversation_B")).map((entry) => entry.id))
      .toEqual(["k1", "ccb088d2"]);
    /* No pane owner supplied (legacy call sites) → no filtering at all. */
    expect(visibleOutbox([withOwner({ owner: owner("conversation_A") })], echoes(), 5_000).map((entry) => entry.id))
      .toEqual(["ccb088d2"]);
  });

  test("seedLaunchOutbox stamps the owner and the foreign pane filters it durably", () => {
    /* A prior mis-seed (or a payload that carried a foreign launch) left A's
       launch bubble in B's queue. */
    seedLaunchOutbox("conversation_B", {
      id: "ccb088d2", text: "Round 2 review PR #618", images: 0, at: 1_000, owner: owner("conversation_A"),
    });
    const queue = readOutbox("conversation_B");
    expect(queue[0]!.owner).toEqual(owner("conversation_A"));
    /* B's pane renders nothing; the entry is durably filtered by owner. */
    expect(visibleOutbox(queue, echoes(), 5_000, owner("conversation_B"))).toEqual([]);
  });

  test("issue 922: the render join requires canonical conversation and generation, and upgrades a settled optimistic row", () => {
    const text = "synthetic kickoff for conversation B";
    seedLaunchOutbox("conversation_B", {
      id: "launch_B", text, images: 0, at: 1_000,
    });
    /* The browser seed has no canonical owner yet. Production rendering fails
       closed, so it cannot appear on A or on another generation of B. */
    expect(visibleOutbox(readOutbox("conversation_B"), echoes(), 1_500, owner("conversation_A"))).toEqual([]);
    expect(visibleOutbox(readOutbox("conversation_B"), echoes(), 1_500, owner("conversation_B", 2))).toEqual([]);

    /* The server-projected delivered receipt joins the same launch id, stamps
       exact ownership, and settles it atomically. */
    seedLaunchOutbox("conversation_B", {
      id: "launch_B", text, images: 0, at: 1_000,
      owner: owner("conversation_B", 1), state: "delivered", settledAt: 1_400,
    });
    const [settled] = visibleOutbox(readOutbox("conversation_B"), echoes(), 1_500, owner("conversation_B", 1));
    expect(settled).toMatchObject({
      id: "launch_B",
      state: "delivered",
      settledAt: 1_400,
      owner: owner("conversation_B", 1),
    });
    expect(visibleOutbox(readOutbox("conversation_B"), echoes(), 1_500, owner("conversation_A", 1))).toEqual([]);
  });
});

test("adoption moves a queue onto the materialized conversation identity idempotently", () => {
  submit("spawn:launch", "k1", "queued into the launch window");
  /* The launch materializes into its conversation; the queue rides along. */
  adoptOutbox("spawn:launch", "conversation_live");
  expect(readOutbox("spawn:launch")).toHaveLength(0);
  expect(readOutbox("conversation_live").map((entry) => entry.id)).toEqual(["k1"]);
  /* A second adoption is a no-op — records already under the new id win. */
  adoptOutbox("spawn:launch", "conversation_live");
  expect(readOutbox("conversation_live")).toHaveLength(1);
});

test("an image-bearing entry claimed but never handed to the wire is held for re-attachment, not sent blind", () => {
  enqueueOutbox("conv", { id: "k1", text: "see screenshot", images: 2, at: Date.now() });
  updateOutbox("conv", "k1", { state: "delivering" });
  /* A refresh: module state is gone, only sessionStorage remains. */
  resetOutboxForTests();
  const restored = readOutbox("conv");
  expect(restored[0]!.state).toBe("failed");
  expect(restored[0]!.needsReattach).toBe(true);
  /* It is NOT re-dispatched (that would send text with no image). */
  expect(nextDispatch(restored)).toBeNull();
});

test("a file-bearing entry claimed but never handed to the wire is held for re-attachment too, not delivered without its document", () => {
  /* #1224: a document's bytes are memory-only for the same reason an image's
     are. An entry that carried one must not be replayed as bare text, and an
     attachment-only submission must not be cancelled out of the queue —
     either way the operator would never learn the file did not go. */
  enqueueOutbox("conv", { id: "k1", text: "read this", images: 0, files: 1, at: Date.now() });
  updateOutbox("conv", "k1", { state: "delivering" });
  resetOutboxForTests();
  const restored = readOutbox("conv");
  expect(restored[0]!.state).toBe("failed");
  expect(restored[0]!.needsReattach).toBe(true);
  expect(nextDispatch(restored)).toBeNull();
});

test("a text-only entry claimed but never handed to the wire returns to the queue for replay after a refresh", () => {
  submit("conv", "k1", "text only");
  updateOutbox("conv", "k1", { state: "delivering" });
  resetOutboxForTests();
  const restored = readOutbox("conv");
  expect(restored[0]!.state).toBe("queued");
  expect(nextDispatch(restored)?.id).toBe("k1");
});


describe("issue 1538: possible dispatch survives a refresh", () => {
  const onWire = (images = 0, files = 0) => {
    enqueueOutbox("conv", { id: "k1", text: "handed to the wire", images, ...(files ? { files } : {}), at: Date.now() });
    updateOutbox("conv", "k1", { state: "delivering", dispatchedAt: Date.now() });
    resetOutboxForTests();
    return readOutbox("conv")[0]!;
  };

  test.each([[0, 0], [2, 0], [0, 1], [1, 1]])("an entry handed to the wire hydrates as unknown, never replayed or held (images=%i files=%i)", (images, files) => {
    const restored = onWire(images, files);
    expect(restored).toMatchObject({ id: "k1", text: "handed to the wire", images, state: "delivering", deliveryUncertain: true });
    expect(restored.files ?? 0).toBe(files);
    expect(restored.needsReattach).toBeUndefined();
    /* The serial slot stays taken: nothing dispatches until the original settles. */
    expect(nextDispatch(readOutbox("conv"))).toBeNull();
    retryOutbox("conv", "k1");
    cancelOutbox("conv", "k1");
    expect(readOutbox("conv")[0]).toEqual(restored);
  });

  test("a genuinely unsent entry behind the possible dispatch keeps its queue place and cancel", () => {
    enqueueOutbox("conv", { id: "k1", text: "handed to the wire", images: 0, at: 1_000 });
    updateOutbox("conv", "k1", { state: "delivering", dispatchedAt: 1_001 });
    enqueueOutbox("conv", { id: "k2", text: "still local", images: 0, at: 1_002 });
    resetOutboxForTests();
    expect(readOutbox("conv").map((entry) => [entry.id, entry.state])).toEqual([["k1", "delivering"], ["k2", "queued"]]);
    /* k1 keeps its place, its key and its unknown fate — it is never replayed
       and never presented as settled. What it does NOT keep is this browser's
       wire fence. Holding it bounds nothing: a request that died before
       admission has no operation, so no receipt can ever arrive to settle k1,
       and every message the operator writes afterwards would queue behind it
       for the rest of the conversation. k2 stays sendable. */
    expect(nextDispatch(readOutbox("conv"))?.id).toBe("k2");
    expect(readOutbox("conv")[0]).toMatchObject({ id: "k1", state: "delivering", deliveryUncertain: true });
    updateOutbox("conv", "k1", outboxReceiptPatch(readOutbox("conv")[0]!, "delivered", { at: new Date(1_500).toISOString(), operationId: "operation-k1", idempotencyKey: "k1" }, 2_000)!);
    /* A genuine late receipt still settles the original. */
    expect(readOutbox("conv")[0]!.state).toBe("delivered");
    expect(nextDispatch(readOutbox("conv"))?.id).toBe("k2");
    cancelOutbox("conv", "k2");
    expect(readOutbox("conv").some((entry) => entry.id === "k2")).toBe(false);
  });

  test("a claim takes the wire fence of an earlier attempt with it", () => {
    enqueueOutbox("conv", { id: "k1", text: "second attempt", images: 0, at: Date.now() });
    updateOutbox("conv", "k1", { state: "failed", dispatchedAt: Date.now(), error: "500" });
    retryOutbox("conv", "k1");
    const claimed = claimOutboxDispatch("conv", "k1")!;
    expect(claimed.state).toBe("delivering");
    expect(claimed.dispatchedAt).toBeUndefined();
    /* Claimed but not yet on the wire when the refresh hit: replay is safe. */
    resetOutboxForTests();
    expect(readOutbox("conv")[0]).toMatchObject({ id: "k1", state: "queued" });
    expect(readOutbox("conv")[0]!.deliveryUncertain).toBeUndefined();
  });

  test("a switch-held entry keeps its level-triggered release across a refresh", () => {
    enqueueOutbox("conv", { id: "k1", text: "held for the successor", images: 0, at: Date.now() });
    updateOutbox("conv", "k1", { state: "delivering", dispatchedAt: Date.now(), heldForSwitch: true });
    resetOutboxForTests();
    expect(readOutbox("conv")[0]).toMatchObject({ id: "k1", state: "queued", heldForSwitch: true });
    expect(readOutbox("conv")[0]!.deliveryUncertain).toBeUndefined();
  });
});


describe("authoritative receipt settlement", () => {
  const origin = Date.parse("2026-01-01T00:00:00.000Z");
  const terminalAt = origin + 40_000;
  const now = origin + 120_000;
  const receipt = { at: new Date(terminalAt).toISOString(), admittedAt: new Date(origin).toISOString() };
  const entry: OutboxEntry = { id: "receipt-key", text: "Inspect queued work.", images: 0, at: origin, state: "delivering" };

  test("terminal receipt time is stable across repeated, incomplete and stale projections", () => {
    const patch = outboxReceiptPatch(entry, "delivered", receipt, now)!;
    expect(patch).toMatchObject({ state: "delivered", settledAt: terminalAt, receiptSettlement: "known" });
    const settled = { ...entry, ...patch };
    for (const at of [receipt.at, "", new Date(now).toISOString()]) {
      expect(outboxReceiptPatch(settled, "delivered", { at }, now + 60_000)).toBeNull();
    }
    for (const status of ["queued", "delivering", "uncertain", "pending", "failed"] as const) {
      expect(outboxReceiptPatch(settled, status, receipt, now)).toBeNull();
    }
  });

  test("unknown settlement survives persistence without using admission for retirement", () => {
    enqueueOutbox("conv", entry);
    updateOutbox("conv", entry.id, outboxReceiptPatch(entry, "delivered", { at: "" }, now)!);
    resetOutboxForTests();
    const restored = readOutbox("conv");
    expect(restored[0]).toMatchObject({ state: "delivered", receiptSettlement: "unknown" });
    expect(restored[0]?.settledAt).toBeUndefined();
    expect(visibleOutbox(restored, echoes(), now + OUTBOX_DELIVERED_TTL_MS, null, now)).toHaveLength(1);
    expect(visibleOutbox(restored, echoes(entry.text), now)).toHaveLength(0);
    updateOutbox("conv", entry.id, outboxReceiptPatch(restored[0]!, "delivered", receipt, now)!);
    resetOutboxForTests();
    expect(readOutbox("conv")[0]?.settledAt).toBe(terminalAt);
    expect(visibleOutbox(readOutbox("conv"), echoes(), now, null, origin + 60_000)).toHaveLength(1);
  });

  test("legacy persisted deliveries wait for a matching record", () => {
    enqueueOutbox("conv", entry);
    updateOutbox("conv", entry.id, { state: "delivered" });
    resetOutboxForTests();
    expect(visibleOutbox(readOutbox("conv"), echoes(), now, null, now)).toHaveLength(1);
    // A fresh authoritative receipt also repairs a legacy browser-time stamp.
    const old = { ...entry, state: "delivered" as const, settledAt: now };
    expect(outboxReceiptPatch(old, "delivered", receipt, now)?.settledAt).toBe(terminalAt);
  });

  test("an exact scaffolded echo consumes only its own identical submission", () => {
    const scaffold = "Context for this request.\n\nInspect queued work.";
    const first = { ...entry, echoText: scaffold, ...outboxReceiptPatch(entry, "delivered", { at: "" }, now) };
    const second = { ...entry, id: "next-key", echoText: scaffold, echoBaseline: 1 };
    expect(visibleOutbox([first, second], echoes([scaffold, 1]), now)).toEqual([second]);
  });

  test.each(["queued", "delivering", "uncertain", "pending"] as const)("%s never establishes a delivery clock", (status) => {
    const patch = outboxReceiptPatch(entry, status, receipt, now);
    expect(patch?.settledAt).toBeUndefined();
    expect(patch?.receiptSettlement).toBeUndefined();
    expect(visibleOutbox([{ ...entry, ...patch }], echoes(), now + OUTBOX_DELIVERED_TTL_MS, null, now)).toHaveLength(1);
  });
});


test("authoritative success overrides contradictory retry guidance and keeps its original clock", () => {
  const at = 1_800_000_000_000;
  const entry: OutboxEntry = { id: "key", text: "message", images: 0, at, state: "delivering", deliveryUncertain: true };
  const receipt = { at: new Date(at + 100).toISOString(), resend: "verify-first" as const };
  const patch = outboxReceiptPatch(entry, "delivered", receipt, at + 1000)!;
  expect(patch.state).toBe("delivered");
  expect(patch.deliveryUncertain).toBeUndefined();
  expect(patch.settledAt).toBe(at + 100);
  expect(outboxReceiptPatch({ ...entry, ...patch }, "uncertain", receipt, at + 2000)).toBeNull();
});

test.each(["failed", "rejected"] as const)("an unchanged safe %s cannot undo the operator's explicit same-key retry", (status) => {
  const receipt = { operationId: "operation-safe", idempotencyKey: "key", conversationId: "conversation", kind: "send" as const, status, resend: "safe" as const, revision: 1, at: "2026-09-05T08:00:00.000Z" };
  expect(outboxReceiptPatch({ state: "queued", deliveryReceipt: receipt }, status, receipt)).toBeNull();
});


test("validated safe evidence crosses revision domains only through its observed journal boundary", () => {
  const unknown = { operationId: "original", idempotencyKey: "key", conversationId: "conversation", kind: "send" as const,
    status: "failed" as const, resend: "verify-first" as const, revision: 4, at: "2026-09-05T08:00:00.000Z" };
  const entry = { id: "key", state: "delivering" as const, deliveryUncertain: true as const, deliveryReceipt: unknown };
  const safe = { ...unknown, revision: 1, resend: "safe" as const };
  // An unmarked lower journal revision remains stale.
  expect(outboxReceiptPatch(entry, "failed", safe)).toBeNull();
  const observed = { ...safe, observedJournalRevision: 4, observationOrder: 1 };
  const patch = outboxReceiptPatch(entry, "failed", observed)!;
  expect(patch.state).toBe("failed");
  expect(patch.deliveryUncertain).toBeUndefined();
  expect(patch.deliveryReceipt?.revision).toBe(1);
  expect(outboxReceiptPatch({ ...entry, ...patch }, "failed", unknown)).toBeNull();
  expect(outboxReceiptPatch({ ...entry, ...patch }, "failed", { ...unknown, revision: 5 })?.deliveryUncertain).toBe(true);
});

describe("issue 1538: bounded compaction preserves unresolved operations", () => {
  const unknownReceipt = {
    operationId: "operation-original", idempotencyKey: "key-original", conversationId: "conversation_1538",
    kind: "send" as const, status: "failed" as const, resend: "verify-first" as const, revision: 4,
    at: "2026-09-05T08:00:01.000Z", admittedAt: "2026-09-05T08:00:00.000Z",
    reason: "Dispatch began; arrival unverified",
  };

  test("settled history is compacted first, in order; unresolved rows keep identity and payload across restore", () => {
    const conversation = "conversation_1538_mixed";
    enqueueOutbox(conversation, { id: "key-original", text: "Check the release status", images: 0, at: 1_000 });
    updateOutbox(conversation, "key-original", { state: "delivering", deliveryUncertain: true, deliveryReceipt: unknownReceipt });
    // A textless image submission that never left the queue and an ordinary failed row are unresolved too.
    enqueueOutbox(conversation, { id: "key-textless", text: "", images: 2, at: 1_001 });
    enqueueOutbox(conversation, { id: "key-failed", text: "Check the release status", images: 0, at: 1_002 });
    updateOutbox(conversation, "key-failed", { state: "failed", settledAt: 1_003, error: "500" });
    // A discarded operation is absorbing history: it compacts like a delivered row.
    enqueueOutbox(conversation, { id: "key-discarded", text: "discard me", images: 0, at: 1_004 });
    updateOutbox(conversation, "key-discarded", { state: "failed", settledAt: 1_005,
      deliveryReceipt: { ...unknownReceipt, operationId: "operation-discarded", idempotencyKey: "key-discarded", resend: "not-needed", reason: "delivery-discarded" } });
    for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
      const id = `later-${index}`;
      expect(enqueueOutbox(conversation, { id, text: `later ${index}`, images: 0, at: 2_000 + index })).not.toBeNull();
      updateOutbox(conversation, id, { state: "delivered", settledAt: 2_500 + index });
    }
    const queue = readOutbox(conversation);
    expect(queue).toHaveLength(OUTBOX_LIMIT);
    expect(queue.slice(0, 3).map((entry) => entry.id)).toEqual(["key-original", "key-textless", "key-failed"]);
    expect(queue.some((entry) => entry.id === "key-discarded")).toBe(false);
    expect(queue.some((entry) => entry.id === "later-0")).toBe(false);
    expect(queue.slice(3).map((entry) => entry.id)).toEqual(Array.from({ length: OUTBOX_LIMIT - 3 }, (_, index) => `later-${index + 3}`));

    resetOutboxForTests();
    const restored = readOutbox(conversation);
    expect(restored.map((entry) => entry.id)).toEqual(queue.map((entry) => entry.id));
    const original = restored.find((entry) => entry.id === "key-original")!;
    expect(original).toMatchObject({ text: "Check the release status", images: 0, deliveryUncertain: true, state: "delivering" });
    expect(original.deliveryReceipt).toEqual(unknownReceipt);
    expect(restored.find((entry) => entry.id === "key-textless")).toMatchObject({ text: "", images: 2, state: "failed", needsReattach: true });
  });

  test("admission is refused while every slot is unresolved and resumes once one resolves", () => {
    const conversation = "conversation_1538_exhausted";
    for (let index = 0; index < OUTBOX_LIMIT; index += 1) {
      expect(enqueueOutbox(conversation, { id: `pending-${index}`, text: `pending ${index}`, images: 0, at: 1_000 + index })).not.toBeNull();
    }
    updateOutbox(conversation, "pending-0", { state: "delivering", deliveryUncertain: true, deliveryReceipt: { ...unknownReceipt, idempotencyKey: "pending-0" } });
    const before = readOutbox(conversation);
    expect(outboxCanAdmit(before)).toBe(false);
    expect(enqueueOutbox(conversation, { id: "refused", text: "one too many", images: 1, at: 5_000 })).toBeNull();
    expect(readOutbox(conversation)).toBe(before);
    expect(readOutbox(conversation).map((entry) => entry.id)).not.toContain("refused");
    // Re-submitting an entry that already holds a slot is not a new admission.
    expect(enqueueOutbox(conversation, { id: "pending-5", text: "pending 5", images: 0, at: 1_005 })).not.toBeNull();
    expect(readOutbox(conversation)).toHaveLength(OUTBOX_LIMIT);

    // Existing recovery still works at capacity, and settles a slot.
    cancelOutbox(conversation, "pending-7");
    expect(outboxCanAdmit(readOutbox(conversation))).toBe(true);
    expect(enqueueOutbox(conversation, { id: "admitted-after-cancel", text: "fits now", images: 0, at: 5_001 })?.state).toBe("queued");
    expect(outboxCanAdmit(readOutbox(conversation))).toBe(false);
    updateOutbox(conversation, "pending-8", { state: "delivered", settledAt: 6_000 });
    expect(outboxCanAdmit(readOutbox(conversation))).toBe(true);
    expect(enqueueOutbox(conversation, { id: "admitted-after-delivery", text: "fits again", images: 0, at: 5_002 })).not.toBeNull();
    const after = readOutbox(conversation);
    expect(after).toHaveLength(OUTBOX_LIMIT);
    expect(after.some((entry) => entry.id === "pending-8")).toBe(false);
    expect(after[0]?.id).toBe("pending-0");
    expect(after[0]?.deliveryReceipt?.operationId).toBe(unknownReceipt.operationId);
  });

  test("a persisted queue above the limit restores every unresolved row before the newest history", () => {
    const conversation = "conversation_1538_persisted";
    const entries: OutboxEntry[] = [
      { id: "old-unknown", text: "Check the release status", images: 0, at: 100, state: "delivering", deliveryUncertain: true, deliveryReceipt: unknownReceipt },
      { id: "old-held", text: "", images: 1, at: 101, state: "delivering", acceptedHeld: true, operationId: "operation-held" },
      ...Array.from({ length: OUTBOX_LIMIT + 3 }, (_, index): OutboxEntry => ({
        id: `delivered-${index}`, text: `delivered ${index}`, images: 0, at: 200 + index, state: "delivered", settledAt: 300 + index,
      })),
    ];
    sessionStorage.setItem("llvOutbox:" + conversation, JSON.stringify(entries));
    const restored = readOutbox(conversation);
    expect(restored).toHaveLength(OUTBOX_LIMIT);
    expect(restored.slice(0, 2).map((entry) => entry.id)).toEqual(["old-unknown", "old-held"]);
    expect(restored[2]?.id).toBe("delivered-5");
    expect(restored.at(-1)?.id).toBe(`delivered-${OUTBOX_LIMIT + 2}`);
    expect(compactOutboxQueue(entries).evicted.map((entry) => entry.id)).toEqual(["delivered-0", "delivered-1", "delivered-2", "delivered-3", "delivered-4"]);
  });
});

test("explicit original-operation fence survives hydration and blocks dispatch without receipt metadata", () => {
  const card = "pending-fence";
  sessionStorage.setItem(`llvOutbox:${card}`, JSON.stringify([
    { id: "pending-key", text: "pending request", images: 0, at: Date.now(), state: "delivering", originalOperationOnly: true },
  ]));
  expect(readOutbox(card)[0]?.state).toBe("delivering");
  updateOutbox(card, "pending-key", { state: "queued" });
  expect(nextDispatch(readOutbox(card))).toBeNull();
  expect(claimOutboxDispatch(card, "pending-key")).toBeNull();
  expect(readOutbox(card)[0]?.state).toBe("queued");
});


test("pending then queued observations preserve a server-reported unknown delivery", () => {
  const receipt = { operationId: "operation-unknown", idempotencyKey: "key-unknown", conversationId: "conversation",
    kind: "send" as const, status: "uncertain" as const, at: "2026-01-01T00:00:00.000Z", revision: 1 };
  const original = { id: receipt.idempotencyKey, state: "delivering" as const, deliveryUncertain: true as const, deliveryReceipt: receipt };
  const pending = { ...original, ...outboxReceiptPatch(original, "pending", { ...receipt, status: "pending", revision: 2 }) };
  const queued = { ...pending, ...outboxReceiptPatch(pending, "queued", { ...receipt, status: "queued", revision: 3 }) };
  expect(queued.deliveryUncertain).toBe(true);
  expect(queued.awaitingTurn).toBeUndefined();
});

test("an unknown outcome owns the record that NAMES it, and only that one", () => {
  /* Round-4 P1 and round-2 P1, together. A submission whose acknowledgement
     never came back used to be excluded from echo ownership, so the
     transcript's own record of it could not be recognised as belonging to the
     row the operator already had — and the feed mounted the canonical row
     beside the spinning one. It owns records now.

     What it does NOT own is a record that merely repeats its words. An
     outcome nobody could establish is not established by somebody else's
     message saying the same thing, so the claim rests on the identity the
     delivery path recorded: the client message id the record was written
     under, which is this row's own id. */
  const conversation = "conv-unknown-echo";
  const text = "Check the release status";
  enqueueOutbox(conversation, { id: "key-unknown", text, images: 0, at: 1_000 });
  updateOutbox(conversation, "key-unknown", { state: "failed", deliveryUncertain: true, error: "lost response" });
  enqueueOutbox(conversation, { id: "key-later", text, images: 0, at: 2_000 });
  updateOutbox(conversation, "key-later", { state: "delivering" });

  const unrelated: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text };
  const own: TranscriptEchoObservation = { generation: "gen-1", id: "row:1:0", text, submissionId: "key-unknown" };
  /* An arrival that names nobody is nobody's proof. It does not settle the
     unknown submission, and it does not get consumed on its behalf either —
     the submission that CAN be recognised by its words takes it. */
  expect([...transcriptEchoBindings(conversation, [unrelated])])
    .toEqual([[transcriptEchoObservationId(unrelated), "key-later"]]);
  /* The record that names the unknown submission binds it, and binds it
     alone: the later submission keeps its own. */
  expect([...transcriptEchoBindings(conversation, [unrelated, own])]).toEqual([
    [transcriptEchoObservationId(own), "key-unknown"],
    [transcriptEchoObservationId(unrelated), "key-later"],
  ]);

  /* And the named record retires the row it answers for, exactly once: the
     unknown entry leaves the tail for its canonical record while the later
     submission keeps waiting. The payload and the unknown fate stay in the
     queue. */
  publishTranscriptEchoes(conversation, [own]);
  expect(visibleOutbox(readOutbox(conversation), echoes(text), Date.now()).map((entry) => entry.id))
    .toEqual(["key-later"]);
  expect(readOutbox(conversation).find((entry) => entry.id === "key-unknown"))
    .toMatchObject({ text, deliveryUncertain: true });
  /* Replaying the same record changes nothing: one record, one adoption. */
  publishTranscriptEchoes(conversation, [own, own]);
  expect(visibleOutbox(readOutbox(conversation), echoes(text), Date.now()).map((entry) => entry.id))
    .toEqual(["key-later"]);
});

test("an unrelated arrival never settles a submission whose outcome is unknown", () => {
  /* Round-2 P1: another sender's identical words used to flip the row from
     pending to confirmed and take its Check status away, while the entry was
     still marked uncertain. */
  const conversation = "conv-unknown-unrelated";
  const text = "Deploy the release";
  enqueueOutbox(conversation, { id: "key-unknown", text, images: 0, at: 1_000 });
  updateOutbox(conversation, "key-unknown", { state: "delivering", deliveryUncertain: true });
  const somebodyElse: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text };
  publishTranscriptEchoes(conversation, [somebodyElse]);
  expect([...transcriptEchoBindings(conversation, [somebodyElse])]).toEqual([]);
  expect(visibleOutbox(readOutbox(conversation), echoes(text), Date.now()).map((entry) => entry.id))
    .toEqual(["key-unknown"]);
  expect(readOutbox(conversation)[0]).toMatchObject({ deliveryUncertain: true });
});

test("a record that arrives out of order stays with the submission it names", () => {
  /* Two sends of the same words, the second one's record first. The unknown
     first send must not consume it — it belongs to the second, and saying so
     is the whole of what an identity is for. */
  const conversation = "conv-out-of-order";
  const text = "Run it again";
  enqueueOutbox(conversation, { id: "key-first", text, images: 0, at: 1_000 });
  updateOutbox(conversation, "key-first", { state: "delivering", deliveryUncertain: true });
  enqueueOutbox(conversation, { id: "key-second", text, images: 0, at: 2_000 });
  const secondRecord: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text, submissionId: "key-second" };
  expect([...transcriptEchoBindings(conversation, [secondRecord])])
    .toEqual([[transcriptEchoObservationId(secondRecord), "key-second"]]);
  publishTranscriptEchoes(conversation, [secondRecord]);
  expect(visibleOutbox(readOutbox(conversation), echoes(text), Date.now()).map((entry) => entry.id))
    .toEqual(["key-first"]);
});

test("a delivered document binds by identity though its record carries the inbox paths", () => {
  /* The route folds the attachment's inbox path into the text the agent
     receives, so the record NEVER carries the words the row shows. Text could
     not bind it and the feed painted the canonical copy beside the original;
     the identity binds it whatever the words are. */
  const conversation = "conv-document";
  const typed = "Read this and tell me what changed";
  const delivered = `${typed}\n/tmp/viewer-inbox/files/a1b2c3d4e5f6/release-notes.pdf`;
  enqueueOutbox(conversation, { id: "key-doc", text: typed, images: 0, files: 1, at: 1_000 });
  updateOutbox(conversation, "key-doc", { state: "delivering" });
  const record: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text: delivered, submissionId: "key-doc" };
  expect([...transcriptEchoBindings(conversation, [record])])
    .toEqual([[transcriptEchoObservationId(record), "key-doc"]]);
  publishTranscriptEchoes(conversation, [record]);
  expect(visibleOutbox(readOutbox(conversation), echoes(typed), Date.now())).toEqual([]);
});

test("a send that is nothing but an attachment binds to its textless record", () => {
  /* No words on either side. The record the engine journaled carries the
     picture and the delivery identity, and that identity is the only thing
     that can join it to the row the operator already has. */
  const conversation = "conv-image-only";
  enqueueOutbox(conversation, { id: "key-image", text: "", images: 1, at: 1_000 });
  updateOutbox(conversation, "key-image", { state: "delivering" });
  const record: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text: "", submissionId: "key-image" };
  expect([...transcriptEchoBindings(conversation, [record])])
    .toEqual([[transcriptEchoObservationId(record), "key-image"]]);
  publishTranscriptEchoes(conversation, [record]);
  expect(visibleOutbox(readOutbox(conversation), echoes(""), Date.now())).toEqual([]);
});

test("an unknown outcome with no record of its own keeps its row", () => {
  /* The other side of the same rule: without evidence, unknown is neither
     delivered nor lost, so the row stays whatever the failed request left
     behind on the local entry. */
  const conversation = "conv-unknown-alone";
  enqueueOutbox(conversation, { id: "key-unknown", text: "Nobody can say", images: 0, at: 1_000 });
  updateOutbox(conversation, "key-unknown", { state: "failed", deliveryUncertain: true, error: "lost response" });
  expect(visibleOutbox(readOutbox(conversation), echoes("something else"), Date.now()).map((entry) => entry.id))
    .toEqual(["key-unknown"]);
});

/* ── #1950 round 3: text never decides for a submission with an identity ── */

test("two admitted equal-text sends: the second's record hides only the second", () => {
  const conversation = "conv-admitted-reversed";
  const text = "Run it again";
  enqueueOutbox(conversation, { id: "key-first", text, images: 0, at: 1_000 });
  updateOutbox(conversation, "key-first", { state: "delivering", operationId: "operation-first" });
  enqueueOutbox(conversation, { id: "key-second", text, images: 0, at: 2_000 });
  updateOutbox(conversation, "key-second", { state: "delivering", operationId: "operation-second" });
  const secondRecord: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text, submissionId: "key-second" };
  const bindings = transcriptEchoBindings(conversation, [secondRecord]);
  expect([...bindings]).toEqual([[transcriptEchoObservationId(secondRecord), "key-second"]]);
  publishTranscriptEchoes(conversation, [secondRecord]);
  expect(visibleOutbox(readOutbox(conversation), echoes(text), Date.now(), undefined, undefined, new Set(bindings.values()))
    .map((entry) => entry.id)).toEqual(["key-first"]);
  expect(readOutbox(conversation).find((entry) => entry.id === "key-first")!.retiredEchoId).toBeUndefined();
});

test("an admitted submission is claimed by its own identity and never by equal text", () => {
  const conversation = "conv-admitted-foreign";
  const text = "Deploy the release";
  enqueueOutbox(conversation, { id: "key-admitted", text, images: 0, at: 1_000 });
  updateOutbox(conversation, "key-admitted", { state: "delivering", operationId: "operation-admitted" });
  /* A record naming a delivery nobody here can resolve, and one naming none. */
  const foreign: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text, unresolvedSubmission: true };
  const anonymous: TranscriptEchoObservation = { generation: "gen-1", id: "row:1:0", text };
  expect([...transcriptEchoBindings(conversation, [foreign, anonymous])]).toEqual([]);
  publishTranscriptEchoes(conversation, [foreign, anonymous]);
  expect(readOutbox(conversation)[0]!.retiredEchoId).toBeUndefined();
  expect(visibleOutbox(readOutbox(conversation), echoes([text, 2]), Date.now(), undefined, undefined, new Set())
    .map((entry) => entry.id)).toEqual(["key-admitted"]);
  /* Its own record does. */
  const own: TranscriptEchoObservation = { generation: "gen-1", id: "row:2:0", text, submissionId: "key-admitted" };
  const bindings = transcriptEchoBindings(conversation, [foreign, anonymous, own]);
  expect([...bindings]).toEqual([[transcriptEchoObservationId(own), "key-admitted"]]);
  publishTranscriptEchoes(conversation, [foreign, anonymous, own]);
  expect(readOutbox(conversation)[0]!.retiredEchoId).toBe(transcriptEchoObservationId(own));
});

test("an unresolved identity is never claimed by text, even by a submission without one", () => {
  const conversation = "conv-unadmitted-foreign";
  const text = "Deploy the release";
  enqueueOutbox(conversation, { id: "key-queued", text, images: 0, at: 1_000 });
  const foreign: TranscriptEchoObservation = { generation: "gen-1", id: "row:0:0", text, unresolvedSubmission: true };
  expect([...transcriptEchoBindings(conversation, [foreign])]).toEqual([]);
  publishTranscriptEchoes(conversation, [foreign]);
  expect(readOutbox(conversation)[0]!.retiredEchoId).toBeUndefined();
});

describe("operationsToReconcile", () => {
  const now = Date.parse("2026-09-22T05:00:00.000Z");
  const old = now - 9 * 60 * 60_000;
  const receipt = (operationId: string, overrides: Partial<RuntimeReceipt> = {}): RuntimeReceipt => ({
    operationId, idempotencyKey: `${operationId}-key`, conversationId: "conv", kind: "send",
    status: "delivering", at: new Date(old).toISOString(), admittedAt: new Date(old).toISOString(), revision: 2,
    ...overrides,
  });
  const row = (id: string, overrides: Partial<OutboxEntry> = {}): OutboxEntry => ({
    id, text: id, images: 0, at: old, state: "delivering", ...overrides,
  });

  test("an unsettled row whose receipt left the tail is read by its own operation id", () => {
    const stale = receipt("op-stale", { idempotencyKey: "row-a" });
    expect(operationsToReconcile([row("row-a", { deliveryReceipt: stale })], [], [], () => true, now))
      .toEqual([{ operationId: "op-stale", idempotencyKey: "row-a", original: stale }]);
    // An admitted row with only an operation id still names its key.
    expect(operationsToReconcile([row("row-b", { operationId: "op-b" })], [], [], () => true, now))
      .toMatchObject([{ operationId: "op-b", idempotencyKey: "row-b" }]);
    // A browser-local failure cannot settle an admitted operation after a restart.
    expect(operationsToReconcile([row("row-c", { state: "failed", operationId: "op-c" })], [], [], () => true, now))
      .toMatchObject([{ operationId: "op-c", idempotencyKey: "row-c" }]);
  });

  test("settled, local and fresh rows are not read", () => {
    const queue = [
      row("delivered", { deliveryReceipt: receipt("op-delivered", { status: "delivered" }) }),
      row("discarded", { deliveryReceipt: receipt("op-discarded", { status: "failed", reason: "delivery-discarded" }) }),
      row("safe-failure", { deliveryReceipt: receipt("op-safe", { status: "failed", resend: "safe" }) }),
      row("placeholder", { deliveryReceipt: receipt("composer-unconfirmed:placeholder") }),
      row("launch", { launchOwned: true, operationId: "op-launch" }),
      row("queued", { state: "queued", operationId: "op-queued" }),
      row("fresh", { at: now - 1_000, operationId: "op-fresh" }),
      row("no-operation"),
    ];
    expect(operationsToReconcile(queue, [], [], () => true, now)).toEqual([]);
    // A tail that already carries the arrival settles the row without a read.
    const arrived = receipt("op-arrived", { status: "delivered", revision: 1 });
    expect(operationsToReconcile([row("arrived", { deliveryReceipt: receipt("op-arrived") })], [arrived], [], () => true, now)).toEqual([]);
  });

  test("a moving receipt stays with the live tail until stale, while unknown terminal evidence is read back", () => {
    const uncertain = receipt("op-carried", { status: "uncertain" });
    expect(operationsToReconcile([], [uncertain], [uncertain], () => true, now)
      .map((item) => item.operationId)).toEqual(["op-carried"]);
    const verifyFirst = receipt("op-verify-carried", { status: "failed", resend: "verify-first" });
    expect(operationsToReconcile([], [verifyFirst], [verifyFirst], () => true, now)
      .map((item) => item.operationId)).toEqual(["op-verify-carried"]);
    const moving = receipt("op-moving", { admittedAt: new Date(now - OPERATION_RECONCILE_MOVING_AFTER_MS + 60_000).toISOString() });
    expect(operationsToReconcile([], [moving], [moving], () => true, now)).toEqual([]);
    const abandoned = receipt("op-abandoned");
    expect(operationsToReconcile([row("row-x", { deliveryReceipt: abandoned })], [abandoned], [abandoned], () => true, now)
      .map((item) => item.operationId)).toEqual(["op-abandoned"]);
  });

  test("an acknowledged operation of unknown fate is not read again, whichever source holds it", () => {
    const acknowledged = new Set(["op-held", "op-shown", "op-copy", "op-moving-ack"]);
    // Only the queue holds it: a parked uncertain send whose receipt left every other list.
    const held = row("row-held", { deliveryUncertain: true, deliveryReceipt: receipt("op-held", { idempotencyKey: "row-held", status: "uncertain" }) });
    // The queue flags it uncertain while its own receipt still reads as moving.
    const copy = row("row-copy", { deliveryUncertain: true, deliveryReceipt: receipt("op-copy", { idempotencyKey: "row-copy" }) });
    const shown = receipt("op-shown", { status: "failed", resend: "verify-first" });
    // An acknowledged operation whose shown receipt is still moving and not unknown is read as before.
    const moving = receipt("op-moving-ack");
    const read = (set?: ReadonlySet<string>) => operationsToReconcile([held, copy], [shown, moving], [], () => true, now, set)
      .map((item) => item.operationId).sort();
    expect(read(acknowledged)).toEqual(["op-moving-ack"]);
    // Without the acknowledgement every one of them is read.
    expect(read()).toEqual(["op-copy", "op-held", "op-moving-ack", "op-shown"]);
    // A queue row the composer also shows under its operation is skipped by the shown receipt's fate.
    const shownHeld = receipt("op-held", { idempotencyKey: "row-held", status: "failed", resend: "verify-first" });
    expect(operationsToReconcile([held], [shownHeld], [], () => true, now, acknowledged)).toEqual([]);
  });

  test("a shown receipt of unknown fate is read even without a local row", () => {
    const uncertain = receipt("op-uncertain", { status: "uncertain" });
    const verifyFirst = receipt("op-verify", { status: "failed", resend: "verify-first" });
    expect(operationsToReconcile([], [uncertain, verifyFirst, receipt("op-done", { status: "delivered" })], [], () => true, now)
      .map((item) => item.operationId)).toEqual(["op-uncertain", "op-verify"]);
  });

  test("an operation is read only when due, after the grace period, a bounded batch at a time", () => {
    const tail = receipt("op-tail");
    expect(operationsToReconcile([], [tail], [], () => false, now)).toEqual([]);
    expect(operationsToReconcile([], [tail], [], () => true, now)).toHaveLength(1);
    const recent = receipt("op-recent", { admittedAt: new Date(now - OPERATION_RECONCILE_GRACE_MS + 1).toISOString() });
    expect(operationsToReconcile([], [recent], [], () => true, now)).toEqual([]);
    const many = Array.from({ length: OPERATION_RECONCILE_BATCH + 3 }, (_, index) =>
      receipt(`op-${String(index).padStart(2, "0")}`, { admittedAt: new Date(old + index).toISOString() }));
    const batch = operationsToReconcile([], many.toReversed(), [], () => true, now);
    expect(batch.map((item) => item.operationId)).toEqual(many.slice(0, OPERATION_RECONCILE_BATCH).map((item) => item.operationId));
  });
});

describe("readOperationShared", () => {
  beforeEach(() => resetOutboxForTests());
  const now = Date.parse("2026-09-22T05:00:00.000Z");
  const delivered = (operationId: string): RuntimeReceipt => ({
    operationId, idempotencyKey: `${operationId}-key`, conversationId: "conv", kind: "send",
    status: "delivered", at: new Date(now).toISOString(), revision: 1,
  });
  function server(answer: (operationId: string) => Response | Promise<Response>) {
    const requests: { url: string; method: string; signal?: AbortSignal | null }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", signal: init?.signal });
      return answer(decodeURIComponent(url.split("/").at(-1)!));
    }) as typeof fetch;
    return { requests, fetchImpl };
  }

  test("holders of one operation share one read, and it is spaced by the interval", async () => {
    const { requests, fetchImpl } = server((operationId) => Response.json({ receipt: delivered(operationId) }));
    const first = readOperationShared("op-one", now, { fetchImpl })!;
    const second = readOperationShared("op-one", now, { fetchImpl })!;
    expect(await first.result).toMatchObject({ operationId: "op-one", status: "delivered" });
    expect(await second.result).toMatchObject({ operationId: "op-one", status: "delivered" });
    first.release();
    second.release();
    expect(requests).toEqual([{ url: "/api/runtime/operations/op-one", method: "GET", signal: expect.anything() }]);
    expect(readOperationShared("op-one", now + OPERATION_RECONCILE_INTERVAL_MS - 1, { fetchImpl })).toBeNull();
    expect(operationReadDue("op-one", now + OPERATION_RECONCILE_INTERVAL_MS)).toBe(true);
    // A distinct operation has its own read.
    readOperationShared("op-two", now, { fetchImpl })!.release();
    expect(requests.map((request) => request.url)).toEqual(["/api/runtime/operations/op-one", "/api/runtime/operations/op-two"]);
  });

  test("a read that learns nothing backs off, and only a terminal answer for the same operation counts", async () => {
    const answers: Response[] = [
      new Response("{}", { status: 503 }),
      Response.json({ receipt: { ...delivered("op-slow"), status: "delivering" } }),
      Response.json({ receipt: delivered("op-foreign") }),
    ];
    const { fetchImpl } = server(() => answers.shift()!);
    for (let failures = 1; failures <= 3; failures += 1) {
      const at = now + (failures - 1) * 10 * OPERATION_RECONCILE_INTERVAL_MS;
      const read = readOperationShared("op-slow", at, { fetchImpl })!;
      expect(await read.result).toBeNull();
      read.release();
      expect(operationReadDue("op-slow", at + OPERATION_RECONCILE_INTERVAL_MS * 2 ** failures - 1)).toBe(false);
    }
  });

  test("a readable unknown-fate answer is checked every 30 seconds for late canonical evidence", async () => {
    let answer: RuntimeReceipt = { ...delivered("op-unknown"), status: "failed", resend: "verify-first" };
    const { requests, fetchImpl } = server(() => Response.json({ receipt: answer }));
    let at = now;
    const spacings: number[] = [];
    for (let read = 0; read < 6; read += 1) {
      const shared = readOperationShared("op-unknown", at, { fetchImpl })!;
      expect(await shared.result).toMatchObject({ status: "failed", resend: "verify-first" });
      shared.release();
      let next = at + OPERATION_RECONCILE_INTERVAL_MS;
      while (!operationReadDue("op-unknown", next)) next += OPERATION_RECONCILE_INTERVAL_MS;
      spacings.push(next - at);
      at = next;
    }
    expect(spacings).toEqual([30_000, 30_000, 30_000, 30_000, 30_000, 30_000]);
    expect(requests).toHaveLength(6);
    // An arrival resets the spacing; the row then leaves the candidates anyway.
    answer = delivered("op-unknown");
    const arrived = readOperationShared("op-unknown", at, { fetchImpl })!;
    expect(await arrived.result).toMatchObject({ status: "delivered" });
    arrived.release();
    expect(operationReadDue("op-unknown", at + OPERATION_RECONCILE_INTERVAL_MS)).toBe(true);
  });

  test("an acknowledged unconfirmed delivery is answered in any state, with the record's acknowledgement time", async () => {
    const acknowledgedAt = new Date(now - 5_000).toISOString();
    const uncertain: RuntimeReceipt = { ...delivered("op-ack"), status: "uncertain" };
    const answers: Response[] = [
      // Before the acknowledgement: readable, unknown, nothing to settle.
      Response.json({ receipt: uncertain, send: { operationId: "op-ack", state: "in-flight" } }),
      Response.json({ receipt: uncertain, send: { operationId: "op-ack", state: "in-flight", acknowledgedAt } }),
      // An acknowledgement named for another operation settles nothing here.
      Response.json({ receipt: uncertain, send: { operationId: "op-other", acknowledgedAt } }),
      Response.json({ receipt: uncertain, send: { operationId: "op-ack", acknowledgedAt: "not a time" } }),
    ];
    const { fetchImpl } = server(() => answers.shift()!);
    const first = readOperationShared("op-ack", now, { fetchImpl })!;
    expect(await first.result).toBeNull();
    first.release();
    // A readable unknown answer is not a failure: the next read is due at the normal interval.
    expect(operationReadDue("op-ack", now + OPERATION_RECONCILE_INTERVAL_MS)).toBe(true);
    const second = readOperationShared("op-ack", now + OPERATION_RECONCILE_INTERVAL_MS, { fetchImpl })!;
    expect(await second.result).toEqual({ ...uncertain, acknowledgedAt });
    second.release();
    for (let read = 2; read <= 3; read += 1) {
      const at = now + read * OPERATION_RECONCILE_INTERVAL_MS;
      const shared = readOperationShared("op-ack", at, { fetchImpl })!;
      expect(await shared.result).toBeNull();
      shared.release();
    }
  });

  test("the last holder's release aborts the request, which is not counted as a failure", async () => {
    let signal: AbortSignal | null | undefined;
    const fetchImpl = ((_input: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }) as unknown as typeof fetch;
    const one = readOperationShared("op-held", now, { fetchImpl })!;
    const two = readOperationShared("op-held", now, { fetchImpl })!;
    one.release();
    expect(signal?.aborted).toBe(false);
    two.release();
    expect(signal?.aborted).toBe(true);
    expect(await one.result).toBeNull();
    expect(operationReadDue("op-held", now + 1)).toBe(true);
    expect(OPERATION_READ_TIMEOUT_MS).toBeGreaterThan(0);
  });

  test("a caller after the last release starts a fresh read instead of joining the cancelled one", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetchImpl = ((_input: string, init?: RequestInit) => {
      signals.push(init?.signal);
      if (signals.length === 1) {
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return Promise.resolve(Response.json({ receipt: delivered("op-rejoin") }));
    }) as unknown as typeof fetch;
    const first = readOperationShared("op-rejoin", now, { fetchImpl })!;
    first.release();
    // Same tick: the abort has not settled yet.
    const second = readOperationShared("op-rejoin", now, { fetchImpl })!;
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(await second.result).toMatchObject({ operationId: "op-rejoin", status: "delivered" });
    expect(await first.result).toBeNull();
    second.release();
    // The cancelled read counted as no failure; the arrival reset the spacing.
    expect(operationReadDue("op-rejoin", now + OPERATION_RECONCILE_INTERVAL_MS)).toBe(true);
  });
});

describe("an injection into the thread's context (composer context mode)", () => {
  const CARD = "context-card";
  const inject = (id: string, text = "the schema is in db/schema.sql") =>
    enqueueContextOutbox(CARD, { id, text, images: 0, at: Date.now(), contextTurn: "running" });

  test("the row is filed delivering with the context intent, and nothing dispatches it", () => {
    const row = inject("ctx-1");
    expect(row).toMatchObject({ state: "delivering", intent: "context", contextTurn: "running" });
    expect(nextDispatch(readOutbox(CARD))).toBeNull();
    expect(claimOutboxDispatch(CARD, "ctx-1")).toBeNull();
    /* Even forced back to queued, the dispatcher passes it by. */
    updateOutbox(CARD, "ctx-1", { state: "queued" });
    expect(nextDispatch(readOutbox(CARD))).toBeNull();
    expect(claimOutboxDispatch(CARD, "ctx-1")).toBeNull();
  });

  test("a delivering context row does not hold the wire fence against ordinary sends", () => {
    inject("ctx-1");
    const ordinary = submit(CARD, "send-1", "a normal message");
    expect(nextDispatch(readOutbox(CARD))?.id).toBe(ordinary!.id);
    expect(claimOutboxDispatch(CARD, "send-1")?.id).toBe("send-1");
  });

  test("a failed row cannot be retried, and a held one cannot be released", () => {
    inject("ctx-1");
    updateOutbox(CARD, "ctx-1", { state: "failed", error: "boom" });
    retryOutbox(CARD, "ctx-1");
    expect(readOutbox(CARD).find((entry) => entry.id === "ctx-1")!.state).toBe("failed");

    inject("ctx-2");
    updateOutbox(CARD, "ctx-2", { heldForSwitch: true });
    expect(releaseHeldOutbox(CARD)).toEqual([]);
    expect(readOutbox(CARD).find((entry) => entry.id === "ctx-2")!.heldForSwitch).toBe(true);
  });

  test("a reloaded row is never dispatchable: an unanswered one reads unconfirmed, an answered one keeps its state", () => {
    inject("ctx-lost");
    inject("ctx-named");
    updateOutbox(CARD, "ctx-named", { operationId: "op-9" });
    resetOutboxForTests();
    const reloaded = readOutbox(CARD);
    const lost = reloaded.find((entry) => entry.id === "ctx-lost")!;
    const named = reloaded.find((entry) => entry.id === "ctx-named")!;
    expect(lost).toMatchObject({ state: "delivering", deliveryUncertain: true, text: "the schema is in db/schema.sql" });
    expect(named).toMatchObject({ state: "delivering", operationId: "op-9" });
    expect(named.deliveryUncertain).toBeUndefined();
    expect(nextDispatch(reloaded)).toBeNull();
  });

  test("a reloaded row that was queued comes back as delivering, never queued", () => {
    inject("ctx-1");
    updateOutbox(CARD, "ctx-1", { state: "queued", operationId: "op-1" });
    resetOutboxForTests();
    expect(readOutbox(CARD)[0]).toMatchObject({ state: "delivering", intent: "context" });
  });

  test("an unresolved row holds a slot only while the answer is awaited", () => {
    const row = inject("ctx-1")!;
    expect(outboxEntryUnresolved(row)).toBe(true);
    expect(outboxEntryUnresolved({ ...row, state: "failed" })).toBe(false);
    expect(outboxEntryUnresolved({ ...row, state: "delivered" })).toBe(false);
    expect(outboxEntryUnresolved({ ...row, deliveryUncertain: true })).toBe(false);
    expect(outboxEntryUnresolved({ ...row, state: "failed", deliveryUncertain: true })).toBe(false);
  });

  test("a full queue of unresolved sends refuses another injection", () => {
    for (let index = 0; index < OUTBOX_LIMIT; index += 1) submit(CARD, `pending-${index}`, `message ${index}`);
    expect(inject("ctx-full")).toBeNull();
    expect(readOutbox(CARD).some((entry) => entry.id === "ctx-full")).toBe(false);
  });

  test("withdrawing removes only a context row, and only by its id", () => {
    inject("ctx-1");
    const ordinary = submit(CARD, "send-1", "keep me");
    withdrawContextOutbox(CARD, "send-1");
    expect(readOutbox(CARD).map((entry) => entry.id)).toEqual(["ctx-1", ordinary!.id]);
    withdrawContextOutbox(CARD, "ctx-1");
    expect(readOutbox(CARD).map((entry) => entry.id)).toEqual([ordinary!.id]);
  });

  test("Edit takes a proven-failed row away and returns its words; anything else stays", () => {
    inject("ctx-fail", "words to edit");
    updateOutbox(CARD, "ctx-fail", { state: "failed", error: "refused" });
    inject("ctx-unsure");
    updateOutbox(CARD, "ctx-unsure", { state: "failed", deliveryUncertain: true });
    inject("ctx-live");
    const ordinary = submit(CARD, "send-1", "ordinary");
    updateOutbox(CARD, "send-1", { state: "failed" });

    expect(editContextOutbox(CARD, "ctx-unsure")).toBeNull();
    expect(editContextOutbox(CARD, "ctx-live")).toBeNull();
    expect(editContextOutbox(CARD, ordinary!.id)).toBeNull();
    expect(editContextOutbox(CARD, "ctx-fail")?.text).toBe("words to edit");
    expect(readOutbox(CARD).map((entry) => entry.id)).toEqual(["ctx-unsure", "ctx-live", ordinary!.id]);
  });
});


test("issue 641: a compacted launch and its reseed share one delayed echo across refresh and churn", () => {
  const provisional = "spawn:launch-delayed";
  const card = "conversation-delayed";
  const at = Date.now();
  const seed = { id: "launch-delayed", text: "Repeat this request", images: 0, at };
  seedLaunchOutbox(provisional, seed);
  updateOutbox(provisional, seed.id, { state: "delivered", settledAt: at });
  for (let i = 0; i < OUTBOX_LIMIT; i++) {
    enqueueOutbox(provisional, { id: `filler-${i}`, text: `Filler ${i}`, images: 0, at: at + i + 1 });
    updateOutbox(provisional, `filler-${i}`, { state: "delivered", settledAt: at + i + 1 });
  }
  expect(readOutbox(provisional).some(e => e.id === seed.id)).toBe(false);
  adoptOutbox(provisional, card);
  resetOutboxForTests();
  seedLaunchOutbox(card, seed);
  enqueueOutbox(card, { id: "other-submission", text: seed.text, images: 0, at: at + 100 });
  const echo = { generation: "/transcripts/delayed.jsonl", id: "launch-echo", text: seed.text };
  expect([...transcriptEchoBindings(card, [echo]).values()]).toEqual([seed.id]);
  publishTranscriptEchoes(card, [echo]);
  expect(readOutbox(card).find(e => e.id === seed.id)?.retiredEchoId).toBeDefined();
  expect(readOutbox(card).find(e => e.id === "other-submission")?.retiredEchoId).toBeUndefined();
  expect(visibleOutbox(readOutbox(card), echoes(seed.text), at + 200).map(e => e.id)).toContain("other-submission");
  expect(visibleOutbox(readOutbox(card), echoes(seed.text), at + 200).map(e => e.id)).not.toContain(seed.id);
  // A full ledger of unrelated echoes and a different transcript generation
  // cannot release the launch's retirement or steal its successor's echo.
  publishTranscriptEchoes(card, Array.from({ length: 520 }, (_, i) => ({
    generation: "/transcripts/new-generation.jsonl", id: `history-${i}`, text: `History ${i}`,
  })));
  resetOutboxForTests();
  seedLaunchOutbox(card, seed);
  expect(visibleOutbox(readOutbox(card), echoes(), at + 300).map(e => e.id)).not.toContain(seed.id);
  expect(readOutbox(card).find(e => e.id === "other-submission")?.retiredEchoId).toBeUndefined();
  publishTranscriptEchoes(card, [{ ...echo, generation: "/transcripts/new-generation.jsonl", id: "successor-echo" }]);
  expect(readOutbox(card).find(e => e.id === "other-submission")?.retiredEchoId).toBeDefined();
});


for (const unresolvedSubmission of [false, true]) test(`issue 641: a compacted launch accepts canonical echo text upgrades (${unresolvedSubmission})`, () => {
  const card = "conversation-upgraded";
  const at = Date.now();
  const seed = { id: "launch-upgraded", text: "Raw request", images: 0, at };
  const echoText = "Role instructions\n\nRaw request";
  seedLaunchOutbox(card, seed);
  updateOutbox(card, seed.id, { state: "delivered", settledAt: at });
  for (let i = 0; i < OUTBOX_LIMIT; i++) {
    enqueueOutbox(card, { id: `filler-${i}`, text: `Filler ${i}`, images: 0, at: at + i + 1 });
    updateOutbox(card, `filler-${i}`, { state: "delivered", settledAt: at });
  }
  seedLaunchOutbox(card, { ...seed, echoText });
  enqueueOutbox(card, { id: "successor", text: echoText, images: 0, at: at + 100 });
  const echo = { generation: "/transcripts/upgraded.jsonl", id: "upgraded-echo", text: echoText, ...(unresolvedSubmission ? { unresolvedSubmission: true as const } : {}) };
  expect([...transcriptEchoBindings(card, [echo]).values()]).toEqual([seed.id]);
  publishTranscriptEchoes(card, [echo]);
  expect(readOutbox(card).find(e => e.id === seed.id)?.retiredEchoId).toBeDefined();
  expect(readOutbox(card).find(e => e.id === "successor")?.retiredEchoId).toBeUndefined();
});

test("recovered delivery is visible through reload, never dispatches and yields to its own record", () => {
  const recovered = { id: "original", operationId: "operation", text: "same", images: 1, files: 1, at: 1000, settledAt: 2000 };
  restoreDeliveredSubmission("conv", recovered, { ...recovered, id: "alias" });
  resetOutboxForTests();
  const queue = readOutbox("conv");
  expect(queue).toHaveLength(1);
  expect(queue[0]).toMatchObject({ ...recovered, state: "delivered" });
  expect(nextDispatch(queue)).toBeNull();
  expect(visibleOutbox(queue, echoes("same"), 2001)).toHaveLength(1);
  publishTranscriptEchoes("conv", [{ id: "row", text: "same", submissionId: recovered.id }]);
  expect(visibleOutbox(readOutbox("conv"), echoes("same"), 2001)).toEqual([]);
});

test("recovery preserves the queue when every slot has a pending send", () => {
  for (let n = 0; n < OUTBOX_LIMIT; n++) enqueueOutbox("conv", { id: String(n), text: "wait", images: 0, at: n });
  const held = [...readOutbox("conv")];
  restoreDeliveredSubmission("conv", { id: "prior", operationId: "operation", text: "earlier", images: 0, at: 1000, settledAt: 2000 });
  resetOutboxForTests();
  const restored = readOutbox("conv");
  expect(restored.slice(0, OUTBOX_LIMIT)).toEqual(held);
  expect(outboxCanAdmit(restored)).toBe(false);
  expect(visibleOutbox(restored, echoes(), 900_000).at(-1)).toMatchObject({ id: "prior", state: "delivered" });
  publishTranscriptEchoes("conv", [{ id: "row", text: "earlier", submissionId: "prior" }]);
  expect(visibleOutbox(readOutbox("conv"), echoes(), 900_000)).toEqual(held);
});

test("admission preserves every identified delivery until its record arrives, across reload and replay", () => {
  const rows = Array.from({ length: OUTBOX_LIMIT * 2 }, (_, index) => ({
    id: "sent-" + index, text: "same message", images: 0, at: 1000 + index,
    operationId: "op-" + index, settledAt: 2000 + index,
  }));
  const visible = () => visibleOutbox(readOutbox("conv"), echoes(), 900_000).map(row => row.id);
  for (const { id, text, images, at, operationId, settledAt } of rows) {
    expect(enqueueOutbox("conv", { id, text, images, at })).not.toBeNull();
    updateOutbox("conv", id, { state: "delivered", operationId, settledAt });
  }
  const ids = rows.map(row => row.id);
  expect(visible()).toEqual(ids);
  const extra = { id: "next", text: "another message", images: 1, at: 4000 };
  for (const reload of [false, true]) {
    if (reload) resetOutboxForTests();
    expect(visible()).toEqual(ids);
    restoreDeliveredSubmission("conv", ...rows);
    expect(outboxCanAdmit(readOutbox("conv"))).toBe(false);
    expect(enqueueOutbox("conv", extra)).toBeNull();
    expect(visible()).toEqual(ids);
    expect(nextDispatch(readOutbox("conv"))).toBeNull();
  }
  publishTranscriptEchoes("conv", [{ id: "record", text: rows[0]!.text, submissionId: ids[0]! }]);
  expect(outboxCanAdmit(readOutbox("conv"))).toBe(true);
  expect(enqueueOutbox("conv", extra)).not.toBeNull();
  resetOutboxForTests();
  restoreDeliveredSubmission("conv", ...rows);
  expect(visible()).toEqual([...ids.slice(1), "next"]);
});

test("a legacy reservation without a record still accepts the confirmed receipt", () => {
  const row = { id: "sent", operationId: "original", text: "delayed", images: 0, at: 1000, settledAt: 2000 };
  sessionStorage.setItem("llvOutboxOccurrences:conv", JSON.stringify([{ id: row.id, key: row.text, at: row.at }]));
  restoreDeliveredSubmission("conv", row);
  expect(visibleOutbox(readOutbox("conv"), echoes(), 3000)).toMatchObject([row]);
  publishTranscriptEchoes("conv", [{ id: "record", text: row.text, submissionId: row.id }]);
  resetOutboxForTests();
  restoreDeliveredSubmission("conv", row);
  expect(visibleOutbox(readOutbox("conv"), echoes(), 3000)).toEqual([]);
});

test("confirmed history is bounded separately across reload and repeated receipt replay", () => {
  for (let n = 0; n < OUTBOX_LIMIT; n++) enqueueOutbox("conv", { id: String(n), text: "wait", images: 0, at: n });
  const held = readOutbox("conv");
  const history = Array.from({ length: OUTBOX_LIMIT + 1 }, (_, n) => ({
    id: "sent-" + n, operationId: "op-" + n, receiptSummary: true as const, text: "earlier", images: 0, at: 1000 + n, settledAt: 2000 + n,
  }));
  restoreDeliveredSubmission("conv", ...history);
  resetOutboxForTests();
  restoreDeliveredSubmission("conv", ...history);
  expect(readOutbox("conv").map(row => row.id)).toEqual([...held, ...history.slice(1)].map(row => row.id));
  expect(outboxCanAdmit(readOutbox("conv"))).toBe(false);
});
