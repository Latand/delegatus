import { afterEach, expect, spyOn, test } from "bun:test";
import { startTestRelay } from "./testRelay";
import { clonePairing, cloneReceipt } from "./clone.fixture";
import { classifyCloneFailure, cloneClientKey, clonePayloadSupported, sendAsClone, type CloneMethodInput, type CloneSendInput } from "./cloneSend";
import { publishedRelayReference } from "./publishedReferences";
import { ExternalRelayError } from "./client";

const servers: Array<Awaited<ReturnType<typeof startTestRelay>>> = [];
afterEach(async () => { for (const server of servers.splice(0)) await server.close(); });
async function server(handler: Parameters<typeof startTestRelay>[0]) { const s = await startTestRelay(handler); servers.push(s); return clonePairing(s.origin); }
const input = (overrides: Partial<CloneSendInput> = {}): CloneSendInput => ({ client_key: cloneClientKey("fixture", "caller", "request", 0),
  chat_id: -1000000000101, text: "Fixture report", parse_mode: null, silent: true, ...overrides });

test.each([
  [403, "not_enough_rights", "not_enough_rights"], [415, "unsupported_media_type", "document_type"], [413, "too_large", "document_too_large"],
] as const)("key_state unused maps %s/%s to %s", (status, code, expected) => {
  expect(classifyCloneFailure(new ExternalRelayError(code, status, null, { error: { code, key_state: "unused" } }), true))
    .toMatchObject({ kind: "refused", code: expected, fallback: true });
  for (const key_state of ["pending", "uncertain", "taken"])
    expect(classifyCloneFailure(new ExternalRelayError(code, status, null, { error: { code, key_state } }), true)).toMatchObject({ kind: "uncertain" });
  // Relay puts key_state on every send error, so only a 413 can arrive bare:
  // a front end refused the body unprocessed. Other bare answers stay unknown.
  expect(classifyCloneFailure(new ExternalRelayError(code, status), true)).toEqual(status === 413
    ? { kind: "refused", code: "document_too_large", fallback: true, frontEndRefused: true, keyUnreached: true } : null);
  expect(classifyCloneFailure(new ExternalRelayError(code, status, null, { error: { key_state: "pending" } }))).toMatchObject({ kind: "uncertain" });
});

test("an answer given before the upload body ended proves only that this request never reached Relay's ledger", () => {
  const early = (status: number, code = "unreachable", payload?: unknown) => classifyCloneFailure(new ExternalRelayError(code, status, null, payload, true), true);
  expect(early(400)).toEqual({ kind: "refused", code: "bad_request", fallback: true, keyUnreached: true });
  expect(early(403, "forbidden")).toEqual({ kind: "refused", code: "chat_not_allowed", fallback: true, keyUnreached: true });
  expect(early(413, "malformed")).toMatchObject({ kind: "refused", code: "document_too_large", keyUnreached: true });
  expect(early(400, "malformed", { error: { code: "malformed", key_state: "unused" } })).toMatchObject({ kind: "refused", unusedKeyStatus: 400, keyUnreached: true });
  // An earlier request's ledger state still wins over the early answer.
  for (const key_state of ["pending", "uncertain", "taken"])
    expect(early(409, "send_uncertain", { error: { key_state } })).toMatchObject({ kind: "uncertain" });
  // Server errors, redirects, bare rate limits and conflicts prove nothing.
  for (const status of [302, 409, 429, 500, 502, 504]) expect(early(status)).toBeNull();
  // The same bare 400 after the whole body was written is not proof either.
  expect(classifyCloneFailure(new ExternalRelayError("unreachable", 400), true)).toBeNull();
});

test("plain and HTML send preserve the contract and record both fresh and replayed references", async () => {
  let count = 0;
  const relay = await server((req, body) => {
    expect(req.url).toBe("/api/relay/v1/targets/fixture-clone/send");
    expect(req.headers["delegatus-relay-version"]).toBe("1");
    expect(req.headers.authorization).toBe(`Bearer ${relay.credential}`);
    expect(body).toEqual(input({ parse_mode: count ? "HTML" : null, reply_to_message_id: 17, message_thread_id: 12 }));
    return { body: cloneReceipt(101, count++ > 0) };
  });
  for (const parse_mode of [null, "HTML"] as const) {
    expect(await sendAsClone(relay, "fixture-clone", input({ parse_mode, reply_to_message_id: 17, message_thread_id: 12 })))
      .toMatchObject({ kind: "sent", messageId: 101, replayed: parse_mode === "HTML" });
  }
  expect(publishedRelayReference(relay.api_base, "fixture-clone", "fixture_message_101"))
    .toMatchObject({ chatId: String(input().chat_id), messageId: 101, topicId: 12 });
});

for (const [status, code, mapped, fallback] of [
  [400,"malformed","bad_request",true], [400,"format_invalid","format_invalid",true], [400,"text_too_long","text_too_long",true],
  [401,"unauthorized","chat_not_allowed",true], [403,"chat_not_allowed","chat_not_allowed",true], [404,"not_found","bot_not_in_chat",true],
  [409,"clone_inactive","bot_not_in_chat",true], [409,"clone_not_in_chat","bot_not_in_chat",true], [413,"too_large","document_too_large",true],
  [422,"telegram_rejected","bad_request",true], [426,"unsupported_version","telegram_failed",true], [503,"telegram_unavailable","telegram_failed",true],
  [429,"rate_limited","rate_limited",false],
] as const) test(`unused key ${status}/${code} has explicit fallback=${fallback}`, async () => {
  const relay = await server(() => ({ status, body: { error: { code, key_state: "unused", retry_after_s: 7 } } }));
  expect(await sendAsClone(relay, "fixture-clone", input(), { now: () => 0, deadline: 7000 })).toMatchObject({ kind: "refused", code: mapped, fallback,
    ...(status === 429 ? { retryAfterSeconds: 7 } : {}) });
});
test("repeated limits wait for each refusal and stop when the next wait reaches the deadline", async () => {
  let now = 0;
  const times: number[] = [];
  const relay = await server(() => {
    times.push(now);
    return { status: 429, headers: { "Retry-After": "3" }, body: { error: { code: "rate_limited" } } };
  });
  const result = await sendAsClone(relay, "fixture-clone", input(), { now: () => now, deadline: 9000,
    sleep: async ms => { now += ms; } });
  expect(times).toEqual([0, 3000, 6000]);
  expect(result).toMatchObject({ kind: "refused", code: "rate_limited", retryAfterSeconds: 3, fallback: false });
});
test.each([
  ["abort", 1, 1, 2000, "rate_limited"],
  ["revoke", 2, 1, 2000, "chat_not_allowed"],
  ["late", 1, 1, 5000, "rate_limited"],
  ["lost", 3, 3, 2100, "uncertain"],
  ["malformed", 2, 2, 2000, "uncertain"],
] as const)("rate limit followed by %s cannot switch senders", async (mode, expectedChecks, expectedSends, elapsed, code) => {
  let now = 0, checks = 0, sends = 0;
  const controller = new AbortController();
  const relay = await server(() => {
    if (++sends === 2) return mode === "lost" ? { drop: true } : { body: {} };
    return { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after: 2 } } };
  });
  const result = await sendAsClone(relay, "fixture-clone", input(), {
    now: () => now, deadline: 5000, signal: controller.signal,
    beforeSend: () => { if (++checks > 1 && mode === "revoke") throw new Error("revoked"); },
    sleep: async ms => { now += ms; if (mode === "abort") controller.abort(); if (mode === "late") now = 5000; },
  });
  expect(checks).toBe(expectedChecks);
  expect(sends).toBe(expectedSends);
  expect(now).toBe(elapsed);
  expect(result).toMatchObject(code === "uncertain" ? { kind: "uncertain" } : { kind: "refused", code, fallback: false });
});
test("ambiguous rate limits cannot authorize retry or fallback", () => {
  const unused = { code: "rate_limited", key_state: "unused" };
  expect(classifyCloneFailure(new ExternalRelayError("other", 429, 1, { error: { key_state: "unused" } }))).toBeNull();
  expect(classifyCloneFailure(new ExternalRelayError("rate_limited", 429, 1,
    { error: [unused, { key_state: "pending" }] }))).toBeNull();
});
test.each(["taken", "uncertain", "pending", "unknown"] as const)("a 429 with key state %s never starts a resend", async key_state => {
  let sends = 0;
  const relay = await server(() => {
    sends++;
    return { status: 429, body: { error: [{ code: "rate_limited", key_state, retry_after: 1 }] } };
  });
  const result = await sendAsClone(relay, "fixture-clone", input(), { sleep: async () => { throw new Error("unexpected retry"); } });
  expect(result.kind).toBe("uncertain");
  expect(sends).toBe(1);
});
for (const code of ["send_uncertain", "idempotency_conflict", "unrecognised"] as const)
  test(`409/${code} stops without fallback`, async () => {
    const relay = await server(() => ({ status: 409, body: { error: { code } } }));
    expect(await sendAsClone(relay, "fixture-clone", input())).toEqual({ kind: "uncertain", ...(code === "unrecognised" ? {} : { cause: code }) });
  });

for (const first of ["drop", "500", "in-progress"] as const) test(`${first} retries with the original key and accepts replay`, async () => {
  const keys: string[] = []; let now = 1000;
  const relay = await server((_req, body) => {
    keys.push((body as CloneSendInput).client_key);
    return keys.length > 1 ? { body: cloneReceipt(101, true) } : first === "drop" ? { drop: true }
      : { status: first === "500" ? 500 : 409, body: { error: { code: first === "500" ? "server_error" : "send_in_progress", retry_after_s: 1 } } };
  });
  expect(await sendAsClone(relay, "fixture-clone", input(), { now: () => now, sleep: async ms => { now += ms; } }))
    .toMatchObject({ kind: "sent", replayed: true });
  expect(keys).toEqual([input().client_key, input().client_key]);
});
test("unknown send outcomes exhaust the deadline and later connection failures cannot permit fallback", async () => {
  let now = 1000, count = 0;
  const relay = await server(() => { count++; return { drop: true }; });
  expect(await sendAsClone(relay, "fixture-clone", input(), { now: () => now, deadline: 1300, sleep: async ms => { now += ms; } }))
    .toEqual({ kind: "uncertain" });
  expect(count).toBe(3);
  expect(cloneClientKey("fixture", "caller", "request", 0)).not.toBe(cloneClientKey("fixture", "caller", "request", 1));
  let attempts = 0;
  const laterRefusal = await server(() => ++attempts === 1 ? { drop: true }
    : { status: 503, body: { error: { code: "telegram_unavailable" } } });
  expect(await sendAsClone(laterRefusal, "fixture-clone", input(), { now: () => now, deadline: now + 300,
    sleep: async ms => { now += ms; } })).toEqual({ kind: "uncertain" });
  expect(attempts).toBe(3);
});
test("an unused authentication refusal after a dropped request does not settle that request", async () => {
  let now = 1000, attempts = 0;
  const relay = await server(() => ++attempts === 1 ? { drop: true }
    : { status: 401, body: { error: { code: "unauthorized", key_state: "unused" } } });
  expect(await sendAsClone(relay, "fixture-clone", input(), { now: () => now, deadline: now + 500,
    sleep: async ms => { now += ms; } })).toEqual({ kind: "uncertain" });
  expect(attempts).toBe(2);
});
test("pre-ledger unused multipart refusal after a dropped request remains uncertain", async () => {
  let now = 1000, attempts = 0;
  const relay = await server(() => ++attempts === 1 ? { drop: true }
    : { status: 413, body: { error: { code: "too_large", key_state: "unused" } } });
  expect(await sendAsClone(relay, "fixture-clone", input(), { payload: { input: input(), files: [], method: "sendDocument" } as never,
    now: () => now, deadline: now + 500, sleep: async ms => { now += ms; } })).toEqual({ kind: "uncertain" });
  expect(attempts).toBe(2);
});
test("a lost marked request keeps its key and payload even after unused malformed", async () => {
  let now = 1000;
  const attempts: unknown[] = [];
  const relay = await server((_req, body) => {
    attempts.push(body);
    return attempts.length === 1 ? { drop: true } : { status: 400, body: { error: { code: "malformed", key_state: "unused" } } };
  });
  const marked = input({ chat_id: Number(relay.owner.id), publication_kind: "report" });
  expect(await sendAsClone(relay, "fixture-clone", marked, { now: () => now, sleep: async ms => { now += ms; } })).toEqual({ kind: "uncertain" });
  expect(attempts).toEqual([marked, marked]);
});
test("an unmarked rate-limited plan is persisted before dispatch and leads cooldown recovery", async () => {
  const attempts: CloneSendInput[] = [];
  let persisted: CloneMethodInput | undefined;
  const relay = await server((_req, body) => {
    const request = body as CloneSendInput;
    attempts.push(request);
    if (attempts.length === 1) return { status: 400, body: { error: { code: "malformed", key_state: "unused" } } };
    if (attempts.length === 2) {
      expect(persisted).toBeDefined();
      expect(persisted!).toEqual(request);
      return { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } };
    }
    return { body: cloneReceipt(101) };
  });
  const marked = input({ chat_id: Number(relay.owner.id), publication_kind: "report" });
  const first = await sendAsClone(relay, "fixture-clone", marked, {
    now: () => 0, deadline: 2000,
    onPublicationRefused: request => { persisted = request; },
  });
  expect(first).toMatchObject({ kind: "refused", code: "rate_limited" });
  const saved = persisted;
  if (!saved || typeof saved.text !== "string" || (saved.parse_mode !== "HTML" && saved.parse_mode !== null))
    throw new Error("the unmarked clone request was not persisted");
  const replay: CloneSendInput = { ...saved, text: saved.text, parse_mode: saved.parse_mode };
  expect(replay).toEqual({ ...input({ chat_id: Number(relay.owner.id) }),
    client_key: cloneClientKey(relay.id, "clone-publication-fallback", marked.client_key, 0) });
  expect(attempts[0]).toEqual(marked);
  expect(attempts[1]).toEqual(replay);

  expect(await sendAsClone(relay, "fixture-clone", replay)).toMatchObject({ kind: "sent", messageId: 101 });
  expect(attempts[2]).toEqual(attempts[1]);
});
test.each(["unused", "pending", "absent"] as const)("marked malformed with key state %s only downgrades on proof", async state => {
  const attempts: unknown[] = [];
  const relay = await server((_req, body) => {
    attempts.push(body);
    return { status: 400, body: { error: { code: "malformed", ...(state === "absent" ? {} : { key_state: state }) } } };
  });
  const plain = input({ chat_id: Number(relay.owner.id) });
  const marked = { ...plain, publication_kind: "report" as const };
  let checks = 0;
  const result = await sendAsClone(relay, "fixture-clone", marked, { beforeSend: () => { checks++; } });
  if (state === "unused") {
    expect(result).toMatchObject({ kind: "refused", code: "bad_request" });
    expect(attempts).toEqual([marked, { ...plain, client_key: expect.any(String) }]);
    expect((attempts[1] as CloneSendInput).client_key).not.toBe(plain.client_key);
    expect(checks).toBe(2);
  } else {
    // A pending key names the request Celestia still holds; an absent one names nothing.
    expect(result).toEqual(state === "pending" ? { kind: "uncertain", cause: "send_in_progress" } : { kind: "uncertain" });
    expect(attempts).toEqual([marked]);
    expect(checks).toBe(1);
  }
});
test.each([
  ["normal budget", undefined, true, false],
  ["caller budget", 30_000, true, false],
  ["short caller budget", 25_000, false, false],
  ["lost fallback receipt", undefined, true, true],
] as const)("a late marker refusal preserves unmarked delivery with %s", async (_label, callerBudget, retried, dropReceipt) => {
  let now = 1000;
  const attempts: Buffer[] = [];
  const delivered = new Map<string, Buffer>();
  const relay = await server((req, body, raw) => {
    expect(req.url).toBe("/api/relay/v1/targets/fixture-clone/send");
    if (!raw) throw new Error("Missing captured request bytes");
    const request = body as CloneSendInput;
    attempts.push(raw);
    if (request.publication_kind) {
      now += 24_950;
      return { status: 400, body: { error: { code: "malformed", key_state: "unused" } } };
    }
    if (attempts.length === 2 && !dropReceipt) return { status: 500, body: { error: { code: "server_error" } } };
    const previous = delivered.get(request.client_key);
    if (previous) expect(raw).toEqual(previous);
    else delivered.set(request.client_key, raw);
    if (attempts.length === 2 && dropReceipt) return { drop: true };
    return { body: cloneReceipt(101, previous !== undefined) };
  });
  const plain = input({ chat_id: Number(relay.owner.id) });
  const marked = { ...plain, publication_kind: "report" as const };
  const result = await sendAsClone(relay, "fixture-clone", marked, { now: () => now, sleep: async ms => { now += ms; },
    ...(callerBudget ? { deadline: now + callerBudget } : {}) });
  const fallback = { ...plain, client_key: cloneClientKey(relay.id, "clone-publication-fallback", plain.client_key, 0) };
  expect(result).toMatchObject(retried ? { kind: "sent", messageId: 101, replayed: dropReceipt } : { kind: "uncertain" });
  const fallbackBytes = Buffer.from(JSON.stringify(fallback));
  expect(attempts[0]).toEqual(Buffer.from(JSON.stringify(marked)));
  expect(attempts.slice(1)).toEqual(Array(retried ? 2 : 1).fill(fallbackBytes));
  expect([...delivered]).toEqual(retried ? [[fallback.client_key, fallbackBytes]] : []);
});
test.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])("local %s failure never authorizes Bot API fallback", code => {
  expect(classifyCloneFailure(Object.assign(new Error("local connectivity"), { code }))).toMatchObject({ kind: "uncertain" });
});
test("generic HTTP failures and malformed refusal envelopes do not prove non-delivery", () => {
  expect(classifyCloneFailure(new ExternalRelayError("telegram_unavailable", 503, null, { error: { code: "telegram_unavailable" } }))).toBeNull();
  expect(classifyCloneFailure(new ExternalRelayError("chat_not_allowed", 403, null, { error: { code: "chat_not_allowed" } }))).toBeNull();
  expect(classifyCloneFailure(new ExternalRelayError("telegram_unavailable", 503, null,
    { error: { code: "telegram_unavailable", key_state: "unused" } }))).toMatchObject({ kind: "refused", fallback: true });
});
test("a taken or pending key overrides a nominal refusal code", () => {
  for (const [status, code] of [[429, "rate_limited"], [409, "clone_not_in_chat"]] as const) {
    expect(classifyCloneFailure(new ExternalRelayError(code, status, null, { error: { code, key_state: "taken" } }), true))
      .toEqual({ kind: "uncertain", cause: "idempotency_conflict" });
    expect(classifyCloneFailure(new ExternalRelayError(code, status, null, { error: { code, key_state: "pending" } }), true))
      .toEqual({ kind: "uncertain", cause: "send_in_progress" });
  }
});
test("closed port remains uncertain; oversized payloads and withdrawn authority issue no request; logs contain only fixed metadata", async () => {
  let count = 0;
  const relay = await server(() => { count++; return { body: cloneReceipt() }; });
  const logs: string[] = [], log = spyOn(console, "info").mockImplementation(value => { logs.push(String(value)); });
  try {
    expect(await sendAsClone(relay, "fixture-clone", input({ text: "a".repeat(4097) }))).toMatchObject({ kind: "refused" });
    expect(clonePayloadSupported(input({ text: "😀".repeat(16385), parse_mode: "HTML" }))).toBe(false);
    expect(clonePayloadSupported(input({ text: "\u0000".repeat(12000), parse_mode: "HTML" }))).toBe(false);
    expect(await sendAsClone(relay, "fixture-clone", input(), { beforeSend: () => { throw new Error(relay.credential); } }))
      .toMatchObject({ kind: "refused", code: "chat_not_allowed", fallback: false });
    expect(count).toBe(0);
    await sendAsClone(relay, "fixture-clone", input());
    for (const secret of [relay.credential, input().text, String(input().chat_id), input().client_key, "fixture-clone"])
      expect(logs.join("\n")).not.toContain(secret);
    await servers[0]!.close(); servers.shift();
    expect(await sendAsClone(relay, "fixture-clone", input())).toEqual({ kind: "uncertain" });
  } finally { log.mockRestore(); }
});

test("the real deadline cancels a silent partner in an owned child without falling back", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  const relay = await server(async () => { requests++; await held; return { body: cloneReceipt() }; });
  const script = `import {sendAsClone} from './src/lib/externalRelay/cloneSend';
    console.log('clone-test-ready');
    const result = await sendAsClone(JSON.parse(process.env.CLONE_TEST_RELAY), 'fixture-clone', JSON.parse(process.env.CLONE_TEST_INPUT), {deadline: Date.now()+250});
    console.log('clone-test-result:'+JSON.stringify(result));`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env,
    CLONE_TEST_RELAY: JSON.stringify(relay), CLONE_TEST_INPUT: JSON.stringify(input()) }, stdout: "pipe", stderr: "pipe" });
  let ready!: () => void;
  const readiness = new Promise<void>(resolve => { ready = resolve; });
  let output = "";
  const reading = (async () => {
    const reader = child.stdout.getReader();
    try {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        output += Buffer.from(chunk.value).toString(); if (output.includes("clone-test-ready")) ready();
      }
    } finally { reader.releaseLock(); }
  })();
  const errors = new Response(child.stderr).text();
  const bounded = async <T,>(promise: Promise<T>, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("owned clone deadline probe exceeded its parent bound")), ms);
    })]); } finally { clearTimeout(timer); }
  };
  try {
    await bounded(readiness, 10000);
    expect(await bounded(child.exited, 5000)).toBe(0);
    await reading;
    expect(await errors).toBe("");
    expect(output).toContain('clone-test-result:{"kind":"uncertain"}');
    expect(requests).toBe(1);
  } finally {
    release();
    if (child.exitCode === null) child.kill();
    await child.exited; await reading; await errors;
  }
});
