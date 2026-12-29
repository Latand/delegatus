import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-standby-test-"));
process.env.LLV_STATE_DIR = root;
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const { RESTART_BUSY_DETAIL, UPDATE_BUSY_DETAIL } = await import("./busyDetail");
const { ExternalRelayError } = await import("./errors");
const { STANDBY_MAX_GAP_MS, runRelayStandby, standbyGate, standbySlots } = await import("./standby");
type StandbyPorts = import("./standby").StandbyPorts;
type ClaimerMarker = import("./claimers").ClaimerMarker;
type PairedRelay = import("./store").PairedRelay;

const T0 = Date.parse("2026-01-01T00:00:00Z");
const relay = (id: string, overrides: Partial<PairedRelay> = {}): PairedRelay => ({
  id, origin: "https://relay.invalid", api_base: "https://relay.invalid/v1", name: "Test", description: "",
  credential: "x".repeat(43),
  owner: { namespace: "test", id: "owner", display_name: "Owner", handle: null },
  pairedAt: new Date(T0).toISOString(), paused: false,
  limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
  targets: [
    { id: "target_1", name: "One", answered_by: "install", fallback: "service", enabled: true,
      engine: "codex", model: "gpt-6-sol", effort: "low", project: "repo-x", concurrency: 2, hardCapMinutes: 7 },
    { id: "target_off", name: "Off", answered_by: "install", fallback: "service", enabled: false,
      engine: "codex", model: "gpt-6-sol", effort: "low", project: "repo-x", concurrency: 2, hardCapMinutes: 7 },
  ],
  ...overrides,
});
const marker = (pid: number, state: ClaimerMarker["state"], at: number, identity = `id-${pid}`): ClaimerMarker =>
  ({ v: 1, pid, identity, state, at });
const request = (id: string, deadlineAt = T0 + 120_000) => ({
  request_id: id, lease_id: `ls_${id}`, kind: "answer", target_id: "target_1", deadline_at: new Date(deadlineAt).toISOString(),
});

/* A scripted relay service and clock. Each claim takes the next scripted
   answer; `stopAfterClaims` aborts the standby once that many claims ran, so
   every run ends without a timer. Sleeping advances the fake clock. */
function harness(options: {
  markers: () => ClaimerMarker[];
  relays?: PairedRelay[];
  claims?: ((body: unknown) => Promise<{ status: number; body: { request?: unknown } | null }> | { status: number; body: { request?: unknown } | null })[];
  stopAfterClaims?: number;
  stopAfterSleeps?: number;
  drainHeld?: boolean;
  complete?: StandbyPorts["complete"];
}) {
  let now = T0;
  const controller = new AbortController();
  const claimBodies: unknown[] = [];
  const claimTimes: number[] = [];
  const completions: { requestId: string; body: unknown; at: number; until: number }[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const script = [...(options.claims ?? [])];
  const ports: StandbyPorts = {
    now: () => now,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      now += ms;
      if (options.stopAfterSleeps !== undefined && sleeps.length >= options.stopAfterSleeps) controller.abort();
      await Promise.resolve();
      void signal;
    },
    relays: async () => options.relays ?? [relay("relay_a")],
    markers: options.markers,
    drainHeld: () => options.drainHeld ?? false,
    claim: async (_relay, body) => {
      claimBodies.push(body);
      claimTimes.push(now);
      const next = script.shift();
      // An empty claim is a long poll the service held for its wait.
      const result = next ? await next(body) : (now += 5_000, { status: 204, body: null });
      if (options.stopAfterClaims !== undefined && claimBodies.length >= options.stopAfterClaims) controller.abort();
      return result;
    },
    complete: options.complete ?? (async (_relay, requestId, body, until) => {
      completions.push({ requestId, body, at: now, until: until() });
      return { delivery: "accepted" };
    }),
    prune: () => {},
    log: event => { logs.push(event); },
  };
  return {
    ports, controller, claimBodies, claimTimes, completions, sleeps, logs,
    advance: (ms: number) => { now += ms; },
    now: () => now,
    run: () => runRelayStandby(controller.signal, ports),
  };
}

test("the gate claims only in a gap a Viewer left, and never beside a live Viewer or without any marker", () => {
  expect(standbyGate([], T0)).toBe("unknown");
  expect(standbyGate([marker(10, "claiming", T0 - 60_000)], T0)).toBe("viewer");
  expect(standbyGate([marker(10, "stopped", T0 - 5_000)], T0)).toBe("gap");
  expect(standbyGate([marker(10, "stopped", T0 - 5_000), marker(11, "claiming", T0)], T0)).toBe("viewer");
  expect(standbyGate([marker(10, "stopped", T0 - STANDBY_MAX_GAP_MS - 1)], T0)).toBe("expired");
});

test("a dead Viewer's gap survives a host restart and expires once", async () => {
  const { readClaimerMarkers, pruneClaimerMarkers } = await import("./claimers");
  const child = (body: string) => Bun.spawn([process.execPath, "-e", body], {
    cwd: import.meta.dir, env: { ...process.env, LLV_STATE_DIR: root }, stdout: "pipe", stderr: "pipe",
  });
  const write = child('import { markViewerClaiming } from "./claimers"; markViewerClaiming(1);');
  const [code, errors] = await Promise.all([write.exited, new Response(write.stderr).text(), new Response(write.stdout).text()]);
  expect({ code, errors }).toEqual({ code: 0, errors: "" });
  expect(standbyGate(await readClaimerMarkers(T0), T0)).toBe("gap");
  await pruneClaimerMarkers(T0, STANDBY_MAX_GAP_MS);
  const later = T0 + STANDBY_MAX_GAP_MS + 1;
  const restarted = child(`import { readClaimerMarkers } from "./claimers"; console.log(JSON.stringify(await readClaimerMarkers(${later})))`);
  const [status, stderr, output] = await Promise.all([restarted.exited, new Response(restarted.stderr).text(), new Response(restarted.stdout).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  expect(standbyGate(JSON.parse(output), later)).toBe("expired");
  await pruneClaimerMarkers(later, STANDBY_MAX_GAP_MS);
  expect(await readClaimerMarkers(later)).toEqual([]);
});

test("a Viewer starting during a settings read prevents a new standby claim", async () => {
  let armed = false;
  const h = harness({ markers: () => [marker(10, armed ? "claiming" : "stopped", T0)], stopAfterSleeps: 1 });
  h.ports.relays = async () => { armed = true; return [relay("relay_a")]; };
  await h.run();
  expect(h.claimBodies).toEqual([]);
});

test("slots offer every enabled, configured target at its concurrency", () => {
  expect(standbySlots(relay("relay_a"))).toEqual([{ target_id: "target_1", free: 2 }]);
  expect(standbySlots(relay("relay_b", { targets: [] }))).toEqual([]);
});

for (const drainHeld of [true, false])
test(`in a gap each claimed request is declined busy once with the ${drainHeld ? "update" : "restart"} reason before its deadline`, async () => {
  const h = harness({
    markers: () => [marker(10, "stopped", T0)],
    drainHeld,
    claims: [() => ({ status: 200, body: { request: request("rq_one") } }), () => ({ status: 200, body: { request: request("rq_two") } })],
    stopAfterClaims: 3,
  });
  await h.run();
  expect(h.completions.map(c => c.requestId)).toEqual(["rq_one", "rq_two"]);
  for (const completion of h.completions) {
    expect(completion.body).toEqual({ lease_id: `ls_${completion.requestId}`, outcome: "declined", reason: "busy",
      detail: drainHeld ? UPDATE_BUSY_DETAIL : RESTART_BUSY_DETAIL, retry_after_s: null });
    expect(completion.at).toBeLessThan(T0 + 120_000);
    expect(completion.until).toBe(T0 + 120_000);
  }
  expect(h.claimBodies[0]).toMatchObject({ wait_s: 5, slots: [{ target_id: "target_1", free: 2 }] });
  expect((h.claimBodies[0] as { features: string[] }).features).toContain("request_deadline");
});

test("a live Viewer or no marker at all keeps the standby from claiming", async () => {
  for (const markers of [[], [marker(10, "claiming", T0)]]) {
    const h = harness({ markers: () => markers, stopAfterSleeps: 5 });
    await h.run();
    expect(h.claimBodies).toEqual([]);
    expect(h.completions).toEqual([]);
  }
});

test("a Viewer arming while the standby's claim is open still gets that request declined once, then the standby goes idle", async () => {
  let armed = false;
  const h = harness({
    markers: () => armed ? [marker(11, "claiming", T0)] : [marker(10, "stopped", T0)],
    claims: [() => { armed = true; return { status: 200, body: { request: request("rq_race") } }; }],
    stopAfterSleeps: 4,
  });
  await h.run();
  expect(h.claimBodies).toHaveLength(1);
  expect(h.completions.map(c => c.requestId)).toEqual(["rq_race"]);
  expect(h.logs).toContain("idle");
});

test("the standby stops claiming once the gap outlives its bound", async () => {
  const h = harness({ markers: () => [marker(10, "stopped", T0)], stopAfterSleeps: 300 });
  await h.run();
  expect(h.claimTimes.length).toBeGreaterThan(100);
  expect(h.claimTimes.every(at => at <= T0 + STANDBY_MAX_GAP_MS)).toBe(true);
  // The run went on well past the bound, sleeping idle without another claim.
  expect(h.now()).toBeGreaterThan(T0 + STANDBY_MAX_GAP_MS + 60_000);
  expect(h.logs.at(-1)).toBe("idle");
});

test("a paused relay or a relay without configured targets is never claimed for", async () => {
  const h = harness({ markers: () => [marker(10, "stopped", T0)], relays: [relay("paused", { paused: true }), relay("empty", { targets: [] })], stopAfterSleeps: 3 });
  await h.run();
  expect(h.claimBodies).toEqual([]);
});

for (const [status, wait] of [[401, 60_000], [426, 60_000], [503, 5_000]] as const)
test(`a claim refused with ${status} backs off ${wait / 1000} s instead of spinning`, async () => {
  const h = harness({
    markers: () => [marker(10, "stopped", T0)],
    claims: [() => { throw new ExternalRelayError("refused", status); }],
    stopAfterSleeps: 1,
  });
  await h.run();
  expect(h.sleeps).toEqual([wait]);
  expect(h.logs).toContain("claim failed");
});

test("a rate-limited claim waits the service's retry hint", async () => {
  const h = harness({
    markers: () => [marker(10, "stopped", T0)],
    claims: [() => { throw new ExternalRelayError("rate_limited", 429, 7); }],
    stopAfterSleeps: 1,
  });
  await h.run();
  expect(h.sleeps).toEqual([7_000]);
});

test("a claim without a lease is logged and never completed; a failed completion is logged and the loop goes on", async () => {
  let completes = 0;
  const h = harness({
    markers: () => [marker(10, "stopped", T0)],
    claims: [
      () => ({ status: 200, body: { request: { request_id: "rq_nolease" } } }),
      () => ({ status: 200, body: { request: request("rq_fails") } }),
      () => ({ status: 200, body: { request: request("rq_after") } }),
    ],
    complete: async (_relay, requestId) => {
      completes++;
      if (requestId === "rq_fails") throw new Error("network");
      return { delivery: "accepted" };
    },
    stopAfterClaims: 3,
  });
  await h.run();
  expect(completes).toBe(2);
  expect(h.logs).toEqual(expect.arrayContaining(["claim without a lease", "decline failed", "declined busy"]));
});

test("a marker or relay read that throws is logged and retried after a pause", async () => {
  let reads = 0;
  const h = harness({ markers: () => { reads++; throw new Error("unreadable"); }, stopAfterSleeps: 2 });
  await h.run();
  expect(reads).toBe(2);
  expect(h.sleeps).toEqual([5_000, 5_000]);
  expect(h.logs).toEqual(["pass failed", "pass failed"]);
});

test("the HTTP standby reads an assignment delivered after the five-second wait", async () => {
  const { startTestRelay } = await import("./testRelay");
  const { defaultStandbyPorts } = await import("./standby");
  const controller = new AbortController();
  const completions: unknown[] = [];
  let claims = 0;
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/claim")) {
      claims++;
      await Bun.sleep(4900);
      const assigned = request("slow_wire", Date.now() + 120_000);
      await Bun.sleep(250);
      return { body: { request: assigned } };
    }
    completions.push(body);
    return { body: { status: "accepted", duplicate: false } };
  });
  const events: string[] = [];
  try {
    await runRelayStandby(controller.signal, { ...defaultStandbyPorts(),
      markers: () => [marker(10, "stopped", Date.now())], prune: () => {},
      relays: async () => [relay("slow", { api_base: server.origin + "/v1" })],
      log: (event, fields) => {
        if (event === "claim failed" || event.startsWith("decline")) {
          events.push(String(fields?.delivery ?? event));
          controller.abort();
        }
      },
    });
    expect(claims).toBe(1);
    expect(events).toEqual(["accepted"]);
    expect(completions).toEqual([expect.objectContaining({ lease_id: "ls_slow_wire", outcome: "declined", reason: "busy" })]);
  } finally { controller.abort(); await server.close(); }
}, 30_000);

test("a pending completion leaves another pairing its whole claim window", async () => {
  const slow = relay("slow"), fast = relay("fast");
  const h = harness({ markers: () => [marker(10, "stopped", T0)], relays: [slow, fast] });
  const gate = Promise.withResolvers<void>();
  const polls: string[] = [], accepted: string[] = [];
  h.ports.claim = async pairing => {
    polls.push(pairing.id);
    if (pairing === fast && polls.filter(id => id === fast.id).length === 1) {
      h.advance(1000);
      return { status: 204, body: null };
    }
    if (h.now() >= T0 + 121_000 || polls.length > 3) { h.controller.abort(); return { status: 204, body: null }; }
    return { status: 200, body: { request: request(pairing.id, T0 + (pairing === slow ? 300_000 : 121_000)) } };
  };
  h.ports.complete = async pairing => {
    if (pairing === slow) await gate.promise;
    accepted.push(pairing.id);
    if (pairing === fast) { fast.paused = true; gate.resolve(); }
    return { delivery: "accepted" };
  };
  const log = h.ports.log;
  h.ports.log = (event, fields) => { log(event, fields); if (accepted.length === 2) h.controller.abort(); };
  // Advance past expiry if the fast pairing cannot poll until the slow one settles.
  const fallback = setImmediate(() => { h.advance(130_000); gate.resolve(); });
  try {
    await h.run();
    expect(polls).toEqual(["slow", "fast", "fast"]);
    expect(accepted).toEqual(["fast", "slow"]);
  } finally { clearImmediate(fallback); gate.resolve(); h.controller.abort(); }
});

for (const phase of ["claim", "complete"] as const)
test.skipIf(process.platform === "win32")(`the runtime host keeps the fence through a standby ${phase} on shutdown`, async () => {
  const { startTestRelay } = await import("./testRelay");
  const { updateRelayStore } = await import("./store");
  const { markViewerClaiming, markViewerStopped } = await import("./claimers");
  const { RuntimeHostFence } = await import("../../runtime-host/runtimeHostFence");
  const gate = Promise.withResolvers<void>();
  let entered = false;
  const completions: unknown[] = [];
  let claims = 0;
  const server = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/claim")) {
      claims++;
      const assigned = request("handoff", Date.now() + 120_000);
      if (phase === "claim") { entered = true; await gate.promise; }
      return { body: { request: assigned } };
    }
    completions.push(body);
    if (phase === "complete") { entered = true; await gate.promise; }
    return { body: { status: "accepted", duplicate: false } };
  });
  const directory = fs.mkdtempSync(path.join(root, "host-"));
  const fence = path.join(directory, "fence");
  const socket = path.join(directory, "socket");
  const predecessor = path.resolve(import.meta.dir, "../../runtime-host/main.ts");
  // Observe the close callback after main has had a chance to release its fence.
  const child = Bun.spawn([process.execPath, "-e", `
    const { Server } = require("node:net"), fs = require("node:fs");
    const close = Server.prototype.close;
    Server.prototype.close = function (...args) {
      const result = close.apply(this, args);
      this.once("close", () => setImmediate(() => fs.writeFileSync("closed", "")));
      return result;
    };
    await import(${JSON.stringify(predecessor)});
    fs.writeFileSync("ready", "");`], {
    cwd: directory, env: { ...process.env, LLV_STATE_DIR: root, LLV_RUNTIME_HOST_FENCE: fence,
      LLV_RUNTIME_HOST_SOCKET: "socket", LLV_RUNTIME_JOURNAL: path.join(directory, "journal.sqlite") },
    stderr: "pipe", stdout: "pipe",
  });
  const finished = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const deadline = AbortSignal.timeout(15_000);
  async function until(predicate: () => boolean) {
    while (!predicate()) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error((await finished)[2]);
      deadline.throwIfAborted();
      await Bun.sleep(10);
    }
  }
  try {
    await until(() => fs.existsSync(path.join(directory, "ready")));
    updateRelayStore(store => ({ ...store, relays: [relay("handoff", { api_base: server.origin + "/v1" })] }));
    markViewerClaiming(); markViewerStopped();
    await until(() => entered);
    expect(fs.existsSync(socket)).toBe(true);
    child.kill("SIGTERM");
    await until(() => fs.existsSync(path.join(directory, "closed")));
    const contender = new RuntimeHostFence(fence);
    try { expect(() => contender.acquire()).toThrow(); } finally { contender.release(); }
    gate.resolve();
    const [exit, output] = await finished;
    expect(exit).toBe(0);
    expect(output).toContain("accepted");
    expect(claims).toBe(1);
    expect(completions).toEqual([expect.objectContaining({ lease_id: "ls_handoff", reason: "busy" })]);
  } finally {
    gate.resolve();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await finished;
    updateRelayStore(store => ({ ...store, relays: [] }));
    await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 25_000);
