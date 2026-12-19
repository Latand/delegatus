import { Database } from "bun:sqlite";
import dns from "node:dns/promises";
import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  discoverRelay,
  ExternalRelayError,
  fetchRelayTargets,
  relayCall,
  readRelayBytesUrl,
  readRelayJsonUrl,
} from "./client";
import {
  startRelayPairing,
  checkRelayPairing,
  confirmRelayPairing,
} from "./pairing";
import { readRelayStore } from "./store";
import { startTestRelay } from "./testRelay";
const state = fs.mkdtempSync(path.join(os.tmpdir(), "relay-client-state-"));
process.env.LLV_STATE_DIR = state;
afterEach(() => {
  fs.rmSync(path.join(state, "external-relay"), {
    recursive: true,
    force: true,
  });
});
const secret = "a".repeat(43);
const owner = {
  namespace: "test",
  id: "owner_1",
  display_name: "Owner",
  handle: "@owner",
};
const target = {
  target_id: "target_1",
  name: "Helper",
  answered_by: "service" as const,
  fallback: "service" as const,
};
function descriptor(origin: string) {
  return {
    protocol: "delegatus-relay",
    versions: [1],
    name: "Test relay",
    description: "Test",
    api_base: `${origin}/v1`,
    kinds: ["answer"],
    liveness: {
      poll_freshness_s: 60,
      claim_window_s: 5,
      ack_window_s: 10,
      heartbeat_interval_s: 10,
      stall_window_s: 45,
    },
    limits: {
      max_response_bytes: 1048576,
      max_wait_s: 25,
      max_answer_chars: 4000,
    },
  };
}
test("pairing confirms the identity shown locally and stores credential privately", async () => {
  let origin = "";
  const server = await startTestRelay((req) => {
    if (req.url === "/.well-known/delegatus-relay.json")
      return { body: descriptor(origin) };
    if (req.url === "/v1/pairings" && req.method === "POST")
      return {
        status: 201,
        body: {
          pairing_id: "pair_1",
          poll_secret: secret,
          code: "1234-5678",
          verify_url: null,
          expires_at: "2099-09-28T12:10:00Z",
          poll_interval_s: 2,
        },
      };
    if (req.url === "/v1/pairings/pair_1" && req.method === "GET")
      return { body: { status: "awaiting_install", owner, targets: [target] } };
    if (req.url === "/v1/pairings/pair_1/confirm")
      return {
        body: { credential: secret, version: 1, owner, targets: [target] },
      };
    return {
      status: 404,
      body: { error: { code: "not_found", message: "missing" } },
    };
  });
  origin = server.origin;
  try {
    const pending = await startRelayPairing(origin);
    expect(JSON.stringify(pending)).not.toContain("poll_secret");
    expect((await checkRelayPairing(pending.id)).owner?.id).toBe(owner.id);
    await expect(
      confirmRelayPairing(pending.id, "other"),
    ).rejects.toMatchObject({ code: "owner_changed" });
    const relay = await confirmRelayPairing(pending.id, owner.id);
    expect(JSON.stringify(relay)).not.toContain("credential");
    expect(readRelayStore().relays[0]?.credential).toBe(secret);
    expect(
      fs.statSync(path.join(state, "external-relay", "relays.json")).mode &
        0o777,
    ).toBe(0o600);
  } finally {
    await server.close();
  }
});
test("descriptor refuses cross origin and public HTTP", async () => {
  let origin = "";
  const server = await startTestRelay(() => ({
    body: { ...descriptor(origin), api_base: "https://other.example/v1" },
  }));
  origin = server.origin;
  try {
    await expect(discoverRelay(origin)).rejects.toMatchObject({
      code: "cross_origin",
    });
    await expect(discoverRelay("http://example.com/")).rejects.toBeInstanceOf(
      ExternalRelayError,
    );
  } finally {
    await server.close();
  }
});

test("paired media refuses HTTPS when a cross-origin host also resolves to loopback", async () => {
  const relay = await startTestRelay(() => ({ status: 404 }));
  const lookup = spyOn(dns, "lookup").mockImplementation((async () => [
    { address: "127.0.0.1", family: 4 },
    { address: "93.184.216.34", family: 4 },
  ]) as unknown as typeof dns.lookup);
  try {
    const port = new URL(relay.origin).port;
    await expect(readRelayBytesUrl(`https://assets.example:${port}/portrait.jpg`, 1024, { pairedOrigin: relay.origin }))
      .rejects.toMatchObject({ code: "invalid_address" });
    expect(lookup).toHaveBeenCalledTimes(1);
  } finally {
    lookup.mockRestore();
    await relay.close();
  }
});

test("F4 discovery features are retained through pending pairing and confirmation", async () => {
  const features = ["requester_context", "relay_tool_calls", "relay_tool_actions", "relay_owner_tools"];
  const server = await startTestRelay((req) => {
    if (req.url === "/.well-known/delegatus-relay.json") return { body: { ...descriptor(server.origin), features } };
    if (req.url === "/v1/pairings") return { status: 201, body: { pairing_id: "pair_features", poll_secret: secret,
      code: "1234-5678", verify_url: null, expires_at: "2099-09-28T12:10:00Z", poll_interval_s: 2 } };
    if (req.url?.endsWith("/confirm")) return { body: { credential: secret, version: 1, owner, targets: [target] } };
    return { body: { status: "awaiting_install", owner, targets: [target] } };
  });
  try {
    const pending = await startRelayPairing(server.origin);
    expect(readRelayStore().pending[0]!.features).toEqual(features);
    await checkRelayPairing(pending.id);
    await confirmRelayPairing(pending.id, owner.id);
    expect(readRelayStore().relays[0]!.features).toEqual(features);
  } finally { await server.close(); }
});
test("a prefixed API pairs and carries claims and heartbeats under its prefix", async () => {
  let origin = "";
  const paths: string[] = [];
  const server = await startTestRelay((req) => {
    paths.push(req.url ?? "");
    if (req.url === "/.well-known/delegatus-relay.json")
      return { body: { ...descriptor(origin), api_base: `${origin}/relay/v1` } };
    if (req.url === "/relay/v1/pairings")
      return { status: 201, body: {
        pairing_id: "prefixed", poll_secret: secret, code: "1234-5678",
        verify_url: null, expires_at: "2099-09-28T12:10:00Z", poll_interval_s: 2,
      } };
    if (req.url === "/relay/v1/requests/claim") return { status: 204 };
    if (req.url === "/relay/v1/requests/request_1/heartbeat")
      return { body: { status: "ok" } };
    return { status: 404, body: { error: { code: "not_found", message: "missing" } } };
  });
  origin = server.origin;
  try {
    const pending = await startRelayPairing(origin);
    expect(pending.api_base).toBe(`${origin}/relay/v1`);
    await relayCall(pending.api_base, "/requests/claim", "POST", { wait_s: 0 });
    await relayCall(pending.api_base, "/requests/request_1/heartbeat", "POST", {
      lease_id: "lease_1", seq: 1, progress: null,
    });
    expect(paths).toContain("/relay/v1/pairings");
    expect(paths).toContain("/relay/v1/requests/claim");
    expect(paths).toContain("/relay/v1/requests/request_1/heartbeat");
  } finally {
    await server.close();
  }
});
test("descriptor reports a same-origin API path mismatch separately", async () => {
  let origin = "";
  let suffix = "/relay/v2";
  const server = await startTestRelay(() => ({
    body: { ...descriptor(origin), api_base: `${origin}${suffix}` },
  }));
  origin = server.origin;
  try {
    for (const [path, code] of [
      ["/relay/v2", "invalid_api_path"],
      ["/relay/v1?query=1", "invalid_address"],
      ["/relay/v1#fragment", "invalid_address"],
    ]) {
      suffix = path;
      await expect(discoverRelay(origin)).rejects.toMatchObject({ code });
    }
  } finally {
    await server.close();
  }
});
test("claim 204, redirect and oversized body", async () => {
  const server = await startTestRelay((req) =>
    req.url === "/v1/requests/claim"
      ? { status: 204 }
      : req.url === "/v1/redirect"
        ? { status: 302, headers: { location: "https://other.example/" } }
        : { body: { data: "x".repeat(1_048_576) } },
  );
  try {
    expect(
      (
        await relayCall(`${server.origin}/v1`, "/requests/claim", "POST", {
          wait_s: 0,
        })
      ).status,
    ).toBe(204);
    await expect(
      relayCall(`${server.origin}/v1`, "/redirect", "GET"),
    ).rejects.toMatchObject({ code: "unreachable" });
    await expect(
      relayCall(`${server.origin}/v1`, "/large", "GET"),
    ).rejects.toMatchObject({ code: "too_large" });
  } finally {
    await server.close();
  }
});
const limits = {
  max_response_bytes: 1048576,
  max_wait_s: 25,
  max_answer_chars: 4000,
};
test("targets are read with the credential and refused when the body fails the schema", async () => {
  let reply: { status?: number; body?: unknown; drop?: boolean } = {
    body: { targets: [target], extra: true },
  };
  const seen: { url?: string; method?: string; auth?: string }[] = [];
  const server = await startTestRelay((req) => {
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization });
    return reply;
  });
  const relay = { api_base: `${server.origin}/v1`, credential: secret, limits };
  try {
    expect(await fetchRelayTargets(relay)).toEqual([target]);
    expect(seen).toEqual([
      { url: "/v1/targets", method: "GET", auth: `Bearer ${secret}` },
    ]);
    for (const body of [
      { targets: [{ ...target, answered_by: "someone" }] },
      { targets: [target, { ...target, name: "Twice" }] },
      { targets: [{ ...target, name: "bad\u0007name" }] },
      { items: [target] },
      null,
    ]) {
      reply = { body };
      await expect(fetchRelayTargets(relay)).rejects.toMatchObject({
        code: "malformed",
      });
    }
    reply = { status: 204 };
    await expect(fetchRelayTargets(relay)).rejects.toMatchObject({
      code: "malformed",
    });
    reply = {
      status: 401,
      body: { error: { code: "unauthorized", message: "revoked" } },
    };
    await expect(fetchRelayTargets(relay)).rejects.toMatchObject({
      status: 401,
    });
    reply = { status: 503 };
    await expect(fetchRelayTargets(relay)).rejects.toMatchObject({
      code: "unreachable",
      status: 503,
    });
  } finally {
    await server.close();
  }
  // Nothing listens any more: a network error, never an empty list.
  await expect(fetchRelayTargets(relay)).rejects.toBeDefined();
});
test("a confirm that lists no targets reads them once from the service", async () => {
  let origin = "";
  let listed: unknown[] = [];
  let targetReads = 0;
  const server = await startTestRelay((req) => {
    if (req.url === "/.well-known/delegatus-relay.json")
      return { body: descriptor(origin) };
    if (req.url === "/v1/pairings" && req.method === "POST")
      return {
        status: 201,
        body: {
          pairing_id: "pair_2", poll_secret: secret, code: "1234-5678",
          verify_url: null, expires_at: "2099-09-28T12:10:00Z", poll_interval_s: 2,
        },
      };
    if (req.url === "/v1/pairings/pair_2" && req.method === "GET")
      return { body: { status: "awaiting_install", owner, targets: [] } };
    if (req.url === "/v1/pairings/pair_2/confirm")
      return { body: { credential: secret, version: 1, owner, targets: listed } };
    if (req.url === "/v1/targets")
      return (targetReads++, { body: { targets: [target] } });
    return { status: 404, body: { error: { code: "not_found", message: "missing" } } };
  });
  origin = server.origin;
  try {
    let pending = await startRelayPairing(origin);
    await checkRelayPairing(pending.id);
    const relay = await confirmRelayPairing(pending.id, owner.id);
    expect(targetReads).toBe(1);
    expect(relay.targets).toMatchObject([
      { id: target.target_id, name: target.name, engine: "codex-cloud", model: "gpt-6.2-sol" },
    ]);
    expect(readRelayStore().relays[0]?.targets.map((item) => item.id)).toEqual([
      target.target_id,
    ]);
    // A confirm that already carries targets needs no second read.
    listed = [{ ...target, target_id: "target_2" }];
    pending = await startRelayPairing(origin);
    await checkRelayPairing(pending.id);
    expect(
      (await confirmRelayPairing(pending.id, owner.id)).targets.map((item) => item.id),
    ).toEqual(["target_2"]);
    expect(targetReads).toBe(1);
  } finally {
    await server.close();
  }
});


test("publication cancellation settles while DNS is held and late DNS cannot emit", async () => {
  let release!: (addresses: Array<{ address: string; family: number }>) => void;
  const held = new Promise<Array<{ address: string; family: number }>>(resolve => { release = resolve; });
  const lookup = spyOn(dns, "lookup").mockImplementation((() => held) as unknown as typeof dns.lookup);
  const controller = new AbortController();
  let prepared = false;
  try {
    const pending = relayCall("https://fixture.invalid/v1", "/targets/first/messages", "POST", {}, undefined,
      { signal: controller.signal, prepareBody: () => { prepared = true; return {}; } });
    const refused = pending.then(() => null, error => error);
    controller.abort(new Error("fixture deadline"));
    expect(await refused).toMatchObject({ message: "fixture deadline" });
    release([{ address: "127.0.0.1", family: 4 }]);
    await Promise.resolve();
    expect(prepared).toBe(false);
  } finally { release([]); lookup.mockRestore(); }
});

test("descriptor cancellation covers held DNS and prevents a late request", async () => {
  let release!: (addresses: Array<{ address: string; family: number }>) => void;
  const held = new Promise<Array<{ address: string; family: number }>>(resolve => { release = resolve; });
  const lookup = spyOn(dns, "lookup").mockImplementation((() => held) as unknown as typeof dns.lookup);
  const controller = new AbortController();
  try {
    const read = readRelayJsonUrl("https://fixture.invalid/.well-known/delegatus-relay.json", { signal: controller.signal }).catch(error => error);
    controller.abort(new Error("descriptor deadline"));
    expect(await read).toMatchObject({ message: "descriptor deadline" });
    release([{ address: "127.0.0.1", family: 4 }]);
    await Promise.resolve();
  } finally { release([]); lookup.mockRestore(); }
});


test("confirmed publication waits asynchronously for its reference transaction", async () => {
  const server = await startTestRelay(() => ({ body: { message_key: "lock_reference", replayed: false } }));
  const peer = new Database(path.join(state, "state.sqlite"), { create: true });
  let advanced = false;
  peer.exec("PRAGMA busy_timeout = 0");
  peer.exec("BEGIN IMMEDIATE");
  const timer = setTimeout(() => { advanced = true; peer.exec("ROLLBACK"); }, 20);
  try {
    expect((await relayCall(`${server.origin}/v1`, "/targets/first/messages", "POST",
      { chat_id: 41, message_id: 17, message_thread_id: 7 })).status).toBe(200);
    expect(advanced).toBe(true);
  } finally {
    clearTimeout(timer);
    if (peer.inTransaction) peer.exec("ROLLBACK");
    peer.close(); await server.close();
  }
});


test("lease-bound binary PUT preserves bytes and refuses redirects and error envelopes", async () => {
  const { relayPutBytes } = await import("./client");
  const payload = Buffer.from([0, 255, 3, 10]);
  const seen: { body: unknown; lease: unknown }[] = [];
  const server = await startTestRelay((req, body) => {
    seen.push({ body, lease: req.headers["delegatus-relay-lease"] });
    if (req.url?.endsWith("/redirect")) return { status: 302, headers: { location: "/other" } };
    if (req.url?.endsWith("/busy")) return { status: 429, body: { error: { code: "rate_limited", retry_after_s: 2 } } };
    return { status: 201, body: { ok: true } };
  });
  try {
    const headers = { "Content-Type": "image/png", "Delegatus-Relay-Lease": "lease" };
    expect((await relayPutBytes(`${server.origin}/v1`, "/bytes", payload, headers, "x".repeat(43))).status).toBe(201);
    expect(seen[0]).toEqual({ body: payload, lease: "lease" });
    await expect(relayPutBytes(`${server.origin}/v1`, "/redirect", payload, headers)).rejects.toMatchObject({ status: 302 });
    await expect(relayPutBytes(`${server.origin}/v1`, "/busy", payload, headers)).rejects.toMatchObject({ status: 429, code: "rate_limited", retryAfterSeconds: 2 });
    await expect(relayPutBytes(`${server.origin}/v1`, "/bytes", payload, headers, undefined, { signal: AbortSignal.abort() })).rejects.toThrow();
    expect(seen).toHaveLength(3);
  } finally { await server.close(); }
});

test("streamed sends retain length, authority, redirect refusal and error key state", async () => {
  const bytes = Buffer.from([0, 255, 3, 10]); let calls = 0, opened = 0;
  const server = await startTestRelay((req, body) => {
    calls++; expect(body).toEqual(bytes); expect(req.headers["content-length"]).toBe(String(bytes.length));
    if (req.url?.endsWith("/redirect")) return { status: 302, headers: { location: "/other" } };
    return { status: 409, body: { error: { code: "send_in_progress", key_state: "pending", retry_after_s: 120 } } };
  });
  const upload = { byteLength: bytes.length, contentType: "application/octet-stream", body: async function* () { opened++; yield bytes.subarray(0, 2); yield bytes.subarray(2); } };
  try {
    await expect(relayCall(`${server.origin}/v1`, "/send", "POST", undefined, undefined, { upload }))
      .rejects.toMatchObject({ code: "send_in_progress", retryAfterSeconds: 120, payload: { error: { key_state: "pending" } } });
    await expect(relayCall(`${server.origin}/v1`, "/redirect", "POST", undefined, undefined, { upload })).rejects.toMatchObject({ status: 302 });
    await expect(relayCall(`${server.origin}/v1`, "/send", "POST", undefined, undefined, { upload, beforeSend: () => { throw new Error("withdrawn"); } })).rejects.toThrow("withdrawn");
    expect(calls).toBe(2); expect(opened).toBe(2);
    await expect(relayCall(`${server.origin}/v1`, "/send", "POST", undefined, undefined, { upload, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(calls).toBe(2); expect(opened).toBe(2);
  } finally { await server.close(); }
});

test("an upload answered mid-body keeps the status and marks the answer as given before the body ended", async () => {
  // A raw port-0 front end: read the headers and a little of the body,
  // answer without Relay's envelope and close the connection.
  let answered: () => void = () => {};
  const served = new Promise<void>(resolve => { answered = resolve; });
  const status = { value: 400 }, sockets = new Set<net.Socket>();
  const front = net.createServer(socket => {
    sockets.add(socket);
    let seen = Buffer.alloc(0), done = false;
    socket.on("error", () => {});
    socket.on("data", chunk => {
      if (done) return;
      seen = Buffer.concat([seen, typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk]);
      const head = seen.indexOf("\r\n\r\n");
      if (head < 0 || seen.length - head - 4 < 1024) return;
      done = true;
      const html = "<html>refused</html>";
      socket.end(`HTTP/1.1 ${status.value} Refused\r\nContent-Type: text/html\r\nContent-Length: ${html.length}\r\nConnection: close\r\n\r\n${html}`,
        () => { socket.destroy(); answered(); });
    });
  });
  await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(front.address() as net.AddressInfo).port}`;
  const chunk = Buffer.alloc(16384, 1);
  // The upload withholds its last chunk until the call has settled, so the
  // answer necessarily arrives while the body is still being produced.
  let settle!: () => void;
  const settled = new Promise<void>(resolve => { settle = resolve; });
  const upload = () => ({ byteLength: chunk.length * 3, contentType: "application/octet-stream",
    body: async function* () { yield chunk; yield chunk; await settled; yield chunk; } });
  try {
    const early = await relayCall(`${origin}/v1`, "/send", "POST", undefined, undefined, { upload: upload() })
      .then(() => null, (error: unknown) => error);
    settle();
    await served;
    expect(early).toBeInstanceOf(ExternalRelayError);
    expect({ status: (early as ExternalRelayError).status, beforeBodyEnd: (early as ExternalRelayError).beforeBodyEnd })
      .toEqual({ status: 400, beforeBodyEnd: true });
    // A request whose whole body was out before the answer carries no such mark.
    status.value = 400;
    const small = Buffer.alloc(2048, 2);
    await expect(relayCall(`${origin}/v1`, "/send", "POST", undefined, undefined,
      { upload: { byteLength: small.length, contentType: "application/octet-stream", body: async function* () { yield small; } } }))
      .rejects.toMatchObject({ status: 400, beforeBodyEnd: false });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => front.close(() => resolve()));
  }
});

test("detailed claim errors preserve timeout and DNS classes without copying transport details", async () => {
  const server = await startTestRelay(async () => { await Bun.sleep(80); return { status: 204 }; });
  try {
    await expect(relayCall(`${server.origin}/v1`, "/requests/claim", "POST", {}, secret,
      { detailedErrors: true, timeoutMs: 10 })).rejects.toMatchObject({ code: "timeout", status: 0 });
    // Existing callers retain the generic timeout contract.
    await expect(relayCall(`${server.origin}/v1`, "/requests/claim", "POST", {}, secret,
      { timeoutMs: 10 })).rejects.toMatchObject({ code: "unreachable", status: 0 });
  } finally { await server.close(); }
  const lookup = spyOn(dns, "lookup").mockRejectedValue(new Error("private DNS detail"));
  try {
    await expect(relayCall("https://relay.invalid/v1", "/requests/claim", "POST", {}, secret,
      { detailedErrors: true })).rejects.toMatchObject({ code: "dns_error", status: 0 });
  } finally { lookup.mockRestore(); }
});


test("claim, heartbeat and completion refusals retain 409 and only allowlisted body reasons", async () => {
  const { relayHttpRefusal } = await import("./httpDiagnostics");
  let payload: unknown = { error: { code: "lease_lost", message: "private response detail" } };
  const server = await startTestRelay(() => ({ status: 409, body: payload }));
  try {
    for (const route of ["/requests/claim", "/requests/private-request/heartbeat", "/requests/private-request/complete"]) {
      for (const [body, expected] of [[{ error: { code: "lease_lost", message: "private response detail" } }, "lease_lost"],
        [{ error: [{ code: "lease_lost" }] }, "lease_lost"], [{ reason: "lease_lost" }, "lease_lost"],
        [{ error: { code: "private_response_detail" } }, "other"]] as const) {
        payload = body;
        const records: unknown[] = [];
        const pending = relayCall(`${server.origin}/v1`, route, "POST", {}, secret,
          { onHttpRefusal: record => { records.push(record); } });
        await expect(pending).rejects.toMatchObject({ status: 409 });
        expect(records).toEqual([relayHttpRefusal(route, 409, body)]);
        const text = JSON.stringify(records);
        for (const excluded of [server.origin, "private-request", "private response detail", "private_response_detail", secret]) expect(text).not.toContain(excluded);
        expect(records[0]).toMatchObject({ status: 409, reason: expected });
      }
    }
  } finally { await server.close(); }
});
