import fs from "node:fs";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { startTestRelay } from "./testRelay";
import { clonePairing, cloneReceipt } from "./clone.fixture";
import { deliverOwnerLateAnswer, ownerRecoveryRequest } from "./ownerLateDelivery";
import { changeRun, dropRun, readRunLedger, reserveRun, updateRelayStore } from "./store";
import { liveOwnerRelayRequest, ownerRelayAuthorized, ownerRelayHandoff } from "./ownerAuthority";
import { completeRelayRequest } from "./relayCompletion";
import { sweepExternalRelayOrphans } from "./poller";
import { procBackend } from "@/lib/proc";
import { requestSchema } from "./protocol";
import { contextRequest } from "./request.fixture";
import { relayRequestDeadline, remainingMs } from "./deadline";
import { endRequesterLease, openRequesterLease, requesterLeaseWriter } from "./requesterLease";

const context = { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: 12 };
const body = { lease_id: "fixture", outcome: "answered" as const,
  answer: { action: "reply" as const, text: "Answer <with> & text", reply_to: "opaque_trigger" }, duration_ms: 121000 };
/** Relay's documented proof that it refused the send without using the key.
 * Without it a refusal is unproven, and the clone send retries it in-call. */
const unusedKey = (code: string) => ({ error: { code, key_state: "unused" } });

// A test that times out never reaches its own `finally`; a frozen Date.now
// left behind would stall every later deadline in this file.
afterEach(() => { mock.restore(); });

for (const delivery of [undefined, "guest"] as const)
test(`owner recovery requires the saved claim to identify the same owner trigger (${delivery ?? "ordinary"})`, () => {
  const raw = requestSchema.parse({ ...contextRequest, delivery,
    answer: { ...contextRequest.answer, progress: "none" },
    input: { ...contextRequest.input, tools: [], requester: { ...contextRequest.input.requester, is_owner: true } },
  });
  const relay = clonePairing("http://127.0.0.1:1");
  const run = {
    requestId: raw.request_id, leaseId: raw.lease_id, targetId: raw.target_id, relayId: relay.id,
    ownerPid: process.pid, ownerIdentity: null, childPid: null, childIdentity: null,
    startedAt: raw.claimed_at, runDir: "", ownerTurn: { clientAttemptId: "relay-owner-recovery", rawRequest: raw },
  };
  expect(ownerRecoveryRequest(run, relay)).toEqual(raw);
  raw.input.conversation[0]!.author.key = "different_author";
  expect(ownerRecoveryRequest(run, relay)).toBeNull();
});

async function fixture(id: string, delivery: unknown = context, owner = true,
  handler: Parameters<typeof startTestRelay>[0] = () => ({ body: cloneReceipt() })) {
  const server = await startTestRelay(handler);
  const relay = clonePairing(server.origin);
  relay.targets[0] = { ...relay.targets[0]!, ownerTier: true, enabled: true };
  updateRelayStore(store => ({ ...store, relays: [...store.relays, relay] }));
  const directory = await fs.promises.mkdtemp(`${process.env.TMPDIR}/owner-late-send-`);
  reserveRun({ requestId: id, leaseId: "fixture", relayId: relay.id, targetId: "fixture-clone",
    ownerPid: process.pid, ownerIdentity: "fixture", childPid: null, childIdentity: null,
    startedAt: "2026-10-24T15:00:00Z", runDir: directory,
    ...(owner ? { ownerTurn: { clientAttemptId: `relay-owner-${id}`, delivery: delivery as typeof context } } : {}) }, 1);
  return { relay, pending: () => readRunLedger().runs.find(row => row.requestId === id)?.ownerTurn?.lateAnswer,
    send: (authorize = () => true) => deliverOwnerLateAnswer(relay, id, body, [], authorize),
    close: async () => {
      dropRun(id);
      updateRelayStore(store => ({ ...store, relays: store.relays.filter(item => item.id !== relay.id) }));
      await server.close();
      await fs.promises.rm(directory, { recursive: true, force: true });
    } };
}

test.each(["owner", "unverifiable", "expired", "valid"] as const)("legacy handoff and delivery with %s authority", async lease => {
  const requestId = "retained_legacy_reply";
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-24T15:00:00Z"));
  const completions: unknown[] = [];
  let sends = 0;
  const f = await fixture(requestId, context, true, (req, payload) => {
    if (req.url?.endsWith("/complete")) {
      completions.push(payload);
      return { body: { status: "ok" } };
    }
    sends++;
    return { body: cloneReceipt() };
  });
  const second = { ...f.relay, id: "different_pairing", owner: { ...f.relay.owner, id: "202" }, targets: [] };
  if (lease !== "owner") updateRelayStore(store => ({ ...store, relays: [...store.relays, second] }));
  const conversation = "conversation_retained_reply";
  changeRun(requestId, row => ({
    ...row, ownerIdentity: procBackend.processIdentity(process.pid), conversationId: conversation,
    ownerTurn: { ...row.ownerTurn!, request: { text: "Do the work", requestText: null }, lateAnswer: { body, files: [] },
      ...(lease === "expired" || lease === "valid" ? { leaseDeadlineAt: Date.now() + (lease === "expired" ? 0 : 20_000) } : {}) },
  }));
  try {
    if (lease === "valid") {
      const run = readRunLedger().runs.find(row => row.requestId === requestId)!;
      const custody = { ...run, stallMs: 45_000, deadlineAt: run.ownerTurn!.leaseDeadlineAt! };
      await openRequesterLease(custody);
      requesterLeaseWriter(custody).acknowledge(Date.now());
    }
    const authorized = lease === "owner" || lease === "valid";
    expect(liveOwnerRelayRequest(conversation)?.tier).toBe(lease === "owner" ? "owner" : authorized ? "requester" : undefined);
    const handoff = ownerRelayHandoff("Work context", conversation);
    expect(handoff.requester).toBe(lease !== "owner");
    expect(!!handoff.payload).toBe(lease === "owner");
    const authorize = () => ownerRelayAuthorized(f.relay.id, "fixture-clone", requestId);
    expect(await completeRelayRequest(f.relay, requestId, body, () => Date.now() + 5000, authorize))
      .toMatchObject({ delivery: "accepted" });
    expect(completions).toEqual([authorized ? body : { lease_id: body.lease_id, outcome: "failed", reason: "cancelled", detail: null }]);
    if (lease === "valid") {
      const run = readRunLedger().runs.find(row => row.requestId === requestId)!;
      const handedOff = await completeRelayRequest(f.relay, requestId, { lease_id: body.lease_id, outcome: "declined",
        reason: "handoff", retry_after_s: null, detail: null }, () => Date.now() + 5000, () => {
        const allowed = authorize();
        endRequesterLease(run);
        return allowed;
      });
      const cancelled = { lease_id: body.lease_id, outcome: "failed" as const, reason: "cancelled", detail: null };
      expect(handedOff).toEqual({ body: cancelled, delivery: "accepted" });
      expect(completions).toEqual([body, cancelled]);
    }
    if (lease !== "owner") expect(await f.send()).toMatchObject({ delivery: "refused" });
    await sweepExternalRelayOrphans();
    if (lease === "owner") {
      expect(sends).toBe(1);
      expect(f.pending()).toBeUndefined();
    } else {
      expect(sends).toBe(0);
      expect(f.pending()?.status).toBe("refused");
      expect(readRunLedger().runs.find(row => row.requestId === requestId)?.capacityReleased).toBe(true);
    }
  } finally {
    clock.mockRestore();
    updateRelayStore(store => ({ ...store, relays: store.relays.filter(item => item.id !== second.id) }));
    await f.close();
  }
});

test("lost send ACK and repeated delivery use the persisted key and payload", async () => {
  const payloads: unknown[] = [], messages = new Set<string>();
  const f = await fixture("stable_send", context, true, (req, payload) => {
    const input = payload as { client_key: string };
    const saved = f.pending();
    expect(input.client_key).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(saved?.clientKey).toBe(input.client_key);
    expect(payload).toEqual(saved?.payload);
    expect(req.url).toBe("/api/relay/v1/targets/fixture-clone/send");
    expect(req.headers.authorization).toBe(`Bearer ${f.relay.credential}`);
    expect(req.headers["delegatus-relay-version"]).toBe("1");
    expect(req.headers["content-type"]).toBe("application/json");
    payloads.push(payload); messages.add(input.client_key);
    return payloads.length === 1 ? { drop: true } : { body: cloneReceipt(101, true) };
  });
  try {
    expect(await f.send()).toMatchObject({ delivery: "accepted" });
    changeRun("stable_send", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, lateAnswer: { ...row.ownerTurn!.lateAnswer!, nextAttemptAt: 0 } } }));
    expect(await f.send()).toMatchObject({ delivery: "accepted" });
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toEqual(payloads[1]);
    expect(f.pending()?.parts?.[0]?.receipt).toMatchObject({ kind: "sent", messageId: 101 });
    expect(messages.size).toBe(1);
    expect(payloads[0]).toMatchObject({ ...context, text: "Answer <with> & text", parse_mode: null, silent: false });
  } finally { await f.close(); }
});

test("a fresh process recovers one destination receipt after the ten-minute request window", async () => {
  const requestId = "late_restart_receipt";
  const receivedAt = Date.parse("2026-10-24T15:00:00Z");
  const deadline = relayRequestDeadline({}, receivedAt);
  expect(deadline.at - receivedAt).toBe(600_000);
  const requestBody = { ...body, duration_ms: deadline.at - receivedAt + 1 };
  const messages = new Map<string, unknown>();
  const committed = Promise.withResolvers<void>();
  let acknowledge = false;
  let requests = 0;
  const f = await fixture(requestId, context, true, (_request, payload) => {
    requests += 1;
    const key = (payload as { client_key: string }).client_key;
    if (messages.has(key)) expect(payload).toEqual(messages.get(key));
    messages.set(key, payload);
    committed.resolve();
    return acknowledge ? { body: cloneReceipt(101, true) } : { drop: true };
  });
  const startDelivery = (now: number) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { deliverOwnerLateAnswer } from './src/lib/externalRelay/ownerLateDelivery.ts';
      const { relay, requestId, requestBody, now } = JSON.parse(process.env.LATE_RECEIPT_FIXTURE);
      Date.now = () => now;
      const outcome = await deliverOwnerLateAnswer(relay, requestId, requestBody, [], () => true);
      process.stdout.write(outcome.delivery);
    `], {
      env: { ...process.env, LATE_RECEIPT_FIXTURE: JSON.stringify({ relay: f.relay, requestId, requestBody, now }) },
      stdout: "pipe", stderr: "pipe",
    });
    const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { child, result };
  };
  const deliver = async (now: number) => {
    const [status, output, diagnostics] = await startDelivery(now).result;
    if (status !== 0) throw new Error(`late delivery fixture exited ${status}: ${diagnostics}`);
    return output.trim().split("\n").at(-1);
  };
  try {
    expect(remainingMs(deadline, deadline.at + 1)).toBe(0);
    const first = startDelivery(deadline.at + 1);
    try {
      await Promise.race([committed.promise, first.result.then(() => { throw new Error("fixture exited before the destination committed"); })]);
    } finally {
      if (first.child.exitCode === null) first.child.kill();
      await first.result;
    }
    const saved = f.pending();
    expect(saved).toMatchObject({ status: "retry", payload: context, firstAttemptAt: deadline.at + 1 });
    expect(saved?.parts?.[0]?.receipt).toBeUndefined();
    acknowledge = true;
    expect(await deliver(saved!.nextAttemptAt!)).toBe("accepted");
    expect(f.pending()?.parts?.[0]?.receipt).toMatchObject({ kind: "sent", messageId: 101, replayed: true });
    expect([...messages.values()]).toEqual([saved?.payload]);
    const settledRequests = requests;
    expect(await deliver(saved!.nextAttemptAt! + 30_000)).toBe("accepted");
    expect(requests).toBe(settledRequests);
  } finally { await f.close(); }
}, 20_000);

for (const [name, delivery] of [
  ["absent", undefined], ["missing-trigger", { chat_id: context.chat_id, message_thread_id: 12 }],
  ["zero-chat", { ...context, chat_id: 0 }], ["unsafe-chat", { ...context, chat_id: Number.MAX_SAFE_INTEGER + 1 }],
  ["invalid-topic", { ...context, message_thread_id: 0 }], ["invalid-trigger", { ...context, reply_to_message_id: -1 }],
] as const) test(`${name} delivery context stays durable and sends nothing`, async () => {
  let calls = 0;
  // Explicitly remove default context for the absent case.
  const f = await fixture(`context_${name}`, delivery ?? null, true, () => { calls++; return { body: cloneReceipt() }; });
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(f.pending()).toMatchObject({ body, status: "pending-delivery-context" });
    expect(readRunLedger().runs.find(row => row.requestId === `context_${name}`)?.capacityReleased).toBe(true);
    expect(calls).toBe(0);
    expect(log.mock.calls.some(args => String(args[0]).includes("pending-delivery-context"))).toBe(true);
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(log.mock.calls).toHaveLength(1);
    expect(calls).toBe(0);
    expect(requestSchema.parse({ ...contextRequest, owner_delivery: delivery }).owner_delivery).toBeUndefined();
  } finally { log.mockRestore(); await f.close(); }
});

test("null topic omits the thread field and refuses member or revoked custody", async () => {
  const payloads: Record<string, unknown>[] = [];
  const f = await fixture("no_topic", { ...context, message_thread_id: null }, true, (_req, payload) => {
    payloads.push(payload as Record<string, unknown>); return { body: cloneReceipt() };
  });
  try { expect(await f.send()).toMatchObject({ delivery: "accepted" });
    expect(payloads).toHaveLength(1); expect(payloads[0]).not.toHaveProperty("message_thread_id");
    expect(await f.send(() => false)).toMatchObject({ delivery: "refused" }); expect(payloads).toHaveLength(1);
  } finally { await f.close(); }
  const member = await fixture("member_context", context, false, () => { throw Error("member sent"); });
  try { expect(await member.send()).toMatchObject({ delivery: "refused" }); expect(member.pending()).toBeUndefined(); }
  finally { await member.close(); }
});

for (const [status, error] of [[404, { code: "not_found" }],
  [503, { code: "telegram_unavailable", key_state: "unused" }]] as const)
test(`${status} keeps the exact answer queued for retry`, async () => {
  let calls = 0, now = Date.parse("2026-10-24T15:00:00Z");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const payloads: unknown[] = [];
  const f = await fixture(`retry_${status}`, context, true, (_req, payload) => {
    payloads.push(payload); return calls++ === 0 ? { status, body: { error } } : { body: cloneReceipt() };
  });
  try {
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(f.pending()).toMatchObject({ body, status: "retry" });
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" }); expect(calls).toBe(1);
    now += 30000;
    expect(await f.send()).toMatchObject({ delivery: "accepted" });
    expect(payloads).toHaveLength(2); expect(payloads[0]).toEqual(payloads[1]);
  } finally { clock.mockRestore(); await f.close(); }
});

test("503 without Relay's key proof is resolved in the same send under the same payload and key", async () => {
  const payloads: unknown[] = [];
  const f = await fixture("unproven_503", context, true, (_req, payload) => {
    payloads.push(payload);
    return payloads.length === 1 ? { status: 503, body: { error: { code: "telegram_unavailable" } } } : { body: cloneReceipt() };
  });
  try {
    expect(await f.send()).toMatchObject({ delivery: "accepted" });
    expect(payloads).toHaveLength(2); expect(payloads[1]).toEqual(payloads[0]);
  } finally { await f.close(); }
});

for (const code of ["send_uncertain", "idempotency_conflict"]) test(`${code} fences automatic retries`, async () => {
  let calls = 0, now = Date.parse("2026-10-24T15:00:00Z");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const f = await fixture(code, context, true, () => { calls++; return { status: 409, body: { error: { code } } }; });
  try {
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(f.pending()?.status).toBe("uncertain"); now += 86400000;
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" }); expect(calls).toBe(1);
  } finally { clock.mockRestore(); await f.close(); }
});

test("an unresolved key past service retention is kept without redispatch", async () => {
  let calls = 0;
  const f = await fixture("expired_key", context, true, () => { calls++; return { body: cloneReceipt() }; });
  changeRun("expired_key", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, lateAnswer: {
    body, files: [], firstAttemptAt: Date.now() - 86400000 } } }));
  try { expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(f.pending()?.status).toBe("retry-expired"); expect(calls).toBe(0);
  } finally { await f.close(); }
});

test("revocation after durable preparation refuses the actual HTTP dispatch", async () => {
  let calls = 0, checks = 0;
  const f = await fixture("revoked_at_dispatch", context, true, () => { calls++; return { body: cloneReceipt() }; });
  try {
    expect(await f.send(() => ++checks < 3)).toMatchObject({ delivery: "unconfirmed" });
    expect(checks).toBe(3); expect(calls).toBe(0); expect(f.pending()?.payload).toBeDefined();
  } finally { await f.close(); }
});

test("a later unused-key refusal cannot clear an earlier unresolved delivery fence", async () => {
  let calls = 0, now = Date.parse("2026-10-24T15:00:00Z");
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const f = await fixture("unresolved_then_refused", context, true, () => {
    calls++; return calls === 1 ? { status: 409, body: { error: { code: "unrecognised" } } }
      : { status: 503, body: unusedKey("telegram_unavailable") };
  });
  try {
    await f.send(); const firstAttempt = f.pending()?.firstAttemptAt;
    now += 30000; await f.send();
    expect(f.pending()?.firstAttemptAt).toBe(firstAttempt);
    now += 86400000; await f.send();
    expect(f.pending()?.status).toBe("retry-expired"); expect(calls).toBe(2);
  } finally { clock.mockRestore(); await f.close(); }
});

for (const text of ["x".repeat(5000), "`" + "x".repeat(4094) + "😀<&>".repeat(1100) + "`", "`" + "<&>".repeat(4000) + "`"])
test(`long rich answer fits plain Telegram parts (${text.length} UTF-16 units)`, async () => {
  const payloads: import("./cloneSend").CloneSendInput[] = [];
  const f = await fixture(`long_${text.length}`, context, true, (_req, payload) => {
    payloads.push(payload as import("./cloneSend").CloneSendInput);
    return { body: cloneReceipt(100 + payloads.length) };
  });
  const rich = { ...body, answer: { ...body.answer, text, format: "rich_markdown" as const } };
  const { checkedAnswerV2, answerCapabilities } = await import("./answerV2");
  try {
    const { richRequest } = await import("./rich.fixture");
    const request = richRequest(true);
    expect(checkedAnswerV2(rich.answer, request, answerCapabilities(request, "codex"))).not.toBeNull();
    expect(await deliverOwnerLateAnswer(f.relay, `long_${text.length}`, rich, [], () => true)).toMatchObject({ delivery: "accepted" });
    expect(payloads.length).toBeGreaterThan(1);
    expect(payloads.map(part => part.text).join("")).toBe(text);
    expect(new Set(payloads.map(part => part.client_key)).size).toBe(payloads.length);
    for (const part of payloads) {
      expect(part).toMatchObject({ ...context, parse_mode: null, silent: false });
      expect(part.text.length).toBeLessThanOrEqual(4096);
      expect(part.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    }
    expect(f.pending()?.parts?.every(part => part.receipt?.kind === "sent")).toBe(true);
  } finally { await f.close(); }
});

test("attachment omission note remains whole at the part boundary", async () => {
  const payloads: { text: string }[] = [];
  const f = await fixture("note_boundary", context, true, (_req, payload) => {
    payloads.push(payload as { text: string }); return { body: cloneReceipt() };
  });
  const withFiles = { ...body, answer: { ...body.answer, text: "x".repeat(4096),
    attachments: [{ attachment_id: "fixture_file", kind: "document" as const, caption: "" }] } };
  try {
    expect(await deliverOwnerLateAnswer(f.relay, "note_boundary", withFiles, [], () => true)).toMatchObject({ delivery: "accepted" });
    expect(payloads.map(part => part.text)).toEqual([withFiles.answer.text,
      "[Files were produced; late delivery supports text only, so files are omitted.]"]);
  } finally { await f.close(); }
});

test("a definite permanent text refusal is retained without automatic redispatch", async () => {
  let calls = 0;
  const f = await fixture("permanent_refusal", context, true, () => {
    calls++; return { status: 400, body: unusedKey("text_too_long") };
  });
  try {
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    changeRun("permanent_refusal", row => ({ ...row, ownerTurn: { ...row.ownerTurn!,
      lateAnswer: { ...row.ownerTurn!.lateAnswer!, nextAttemptAt: 0 } } }));
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(f.pending()?.status).toBe("refused"); expect(calls).toBe(1);
  } finally { await f.close(); }
});

test("a text refusal without Relay's key proof stays retryable under the same payload and key", async () => {
  const payloads: unknown[] = [];
  const f = await fixture("unproven_refusal", context, true, (_req, raw) => {
    payloads.push(raw);
    return payloads.length === 1 ? { status: 400, body: { error: { code: "text_too_long" } } } : { body: cloneReceipt() };
  });
  try {
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(f.pending()?.status).toBe("retry");
    changeRun("unproven_refusal", row => ({ ...row, ownerTurn: { ...row.ownerTurn!,
      lateAnswer: { ...row.ownerTurn!.lateAnswer!, nextAttemptAt: 0 } } }));
    expect(await f.send()).toMatchObject({ delivery: "accepted" });
    expect(payloads).toHaveLength(2); expect(payloads[1]).toEqual(payloads[0]);
  } finally { await f.close(); }
});

for (const [code, lostFirst] of [["already_completed", false], ["already_completed", true], ["lease_lost", true]] as const)
test(`${code} owner completion keeps delivery uncertain (lost ACK: ${lostFirst})`, async () => {
  const { completeRelayRequest } = await import("./relayCompletion");
  let calls = 0;
  const f = await fixture(`complete_uncertain_${code}_${lostFirst}`, context, true, () => {
    calls++;
    return lostFirst && calls === 1 ? { drop: true } : { status: 409, body: { error: { code } } };
  });
  try {
    const until = Date.now() + 10000;
    expect(await completeRelayRequest(f.relay, "complete_uncertain", body, () => until, () => true)).toEqual({ body, delivery: "unconfirmed",
      ...(code === "lease_lost" ? { refusalCode: code } : {}) });
    expect(calls).toBe(lostFirst ? 2 : 1);
  } finally { await f.close(); }
});

for (const unresolved of [false, true]) test(`legacy long HTML payload migration preserves delivery certainty (${unresolved})`, async () => {
  const { cloneClientKey } = await import("./cloneSend");
  const id = `legacy_long_${unresolved}`;
  const key = cloneClientKey("paired-clone-fixture", "owner-late-answer", id, 0);
  const payloads: import("./cloneSend").CloneSendInput[] = [];
  const f = await fixture(id, context, true, (_req, raw) => {
    const part = raw as typeof payloads[number]; payloads.push(part);
    return part.parse_mode === "HTML" ? { status: 400, body: unusedKey("text_too_long") }
      : { body: cloneReceipt(100 + payloads.length) };
  });
  const longBody = { ...body, answer: { ...body.answer, text: "x".repeat(5000) } };
  const payload = { ...context, client_key: key, text: "x".repeat(5000), parse_mode: "HTML" as const, silent: false };
  changeRun(id, row => ({ ...row, ownerTurn: { ...row.ownerTurn!, lateAnswer: { body: longBody, files: [],
    clientKey: key, payload, ...(unresolved ? { firstAttemptAt: Date.now() } : {}) } } }));
  try {
    const result = await f.send();
    if (unresolved) {
      // No changed payload is ever sent on a key which may already have landed.
      expect(result.delivery).toBe("unconfirmed"); expect(payloads).toEqual([payload]);
      expect(f.pending()?.status).toBe("refused");
    } else {
      expect(result.delivery).toBe("accepted"); expect(payloads).toHaveLength(2);
      expect(payloads.map(part => part.text).join("")).toBe(longBody.answer.text);
      expect(payloads[0]?.client_key).toBe(key);
    }
  } finally { await f.close(); }
});

test("a lost per-part receipt write retries the persisted payload without another visible message", async () => {
  const store = await import("./store");
  const messages = new Set<string>(), payloads: unknown[] = [];
  const f = await fixture("receipt_write_lost", context, true, (_req, raw) => {
    const input = raw as { client_key: string }; payloads.push(raw); messages.add(input.client_key);
    return { body: cloneReceipt(101, payloads.length > 1) };
  });
  const write = store.changeRunAsync;
  let refused = false;
  const writer = spyOn(store, "changeRunAsync").mockImplementation(async (id, update, until) => {
    const row = store.readRunLedger().runs.find(row => row.requestId === id);
    if (!refused && row && update(row).ownerTurn?.lateAnswer?.parts?.[0]?.receipt) {
      refused = true; throw new Error("fixture receipt write refused");
    }
    return write(id, update, until);
  });
  try {
    expect(await f.send()).toMatchObject({ delivery: "unconfirmed" });
    expect(refused).toBe(true);
    expect(f.pending()?.parts?.[0]?.receipt).toBeUndefined();
    writer.mockRestore();
    changeRun("receipt_write_lost", row => ({ ...row, ownerTurn: { ...row.ownerTurn!,
      lateAnswer: { ...row.ownerTurn!.lateAnswer!, nextAttemptAt: 0 } } }));
    expect(await f.send()).toMatchObject({ delivery: "accepted" });
    expect(payloads).toHaveLength(2); expect(payloads[0]).toEqual(payloads[1]); expect(messages.size).toBe(1);
  } finally { writer.mockRestore(); await f.close(); }
});
