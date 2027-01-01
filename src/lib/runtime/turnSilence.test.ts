import { expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { statePath } from "@/lib/configDir";
import { CODEX_SLEEP_GRACE_MS, CODEX_SLEEP_MAX_MS, TurnSilence, TURN_SILENCE_MS, turnSilenceProgress, UNVERIFIED_TURN_READS, UNVERIFIED_TURN_RETRY_MS, type SilentTurnVerdict } from "./turnSilence";
import type { HostState, RuntimeEvent } from "./engineHost";

const CLOCK_START = Date.parse("2026-11-01T00:00:00Z");

function fixture(session: string, engine = "fixture", artifact: string | null = null, stillWorking?: () => Promise<SilentTurnVerdict>) {
  let now = CLOCK_START;
  let scheduled: (() => Promise<void>) | undefined;
  let dueAt = Infinity;
  let current = true;
  const expired: string[] = [], holds: string[] = [];
  const expiredWith: { at: number; lastItemKind: string | null }[] = [];
  const state = { sessionKey: session, activeTurnRef: "turn", status: "active", pendingAttention: [] } as unknown as HostState;
  const watchdog = new TurnSilence({ engine, artifactPath: () => artifact, state: () => state, current: () => current,
    expire: (turn, lastItemKind) => { expired.push(turn); expiredWith.push({ at: now - CLOCK_START, lastItemKind }); },
    hold: (_turn, reason) => holds.push(reason), stillWorking }, {
    now: () => now, schedule: (callback, delay) => {
      scheduled = callback;
      dueAt = now + delay;
      return () => { if (scheduled === callback) { scheduled = undefined; dueAt = Infinity; } };
    },
  });
  const emit = (event: Omit<Extract<RuntimeEvent, { kind: "item" }>, "seq">) => watchdog.observe(event);
  const runUntil = async (ms: number) => {
    const target = CLOCK_START + ms;
    while (scheduled && dueAt <= target) {
      now = dueAt;
      await scheduled();
      expect(dueAt).toBeGreaterThan(now);
    }
    now = target;
  };
  return { watchdog, state, expired, expiredWith, holds, emit, runUntil, start: () => watchdog.observe({ kind: "turn-started", turnId: "turn" }),
    advance: (ms: number) => { now += ms; }, expire: async () => { expect(scheduled).toBeFunction(); await scheduled!(); }, revoke: () => { current = false; } };
}

function sleepItem(id: string, start: number, durationMs: number, end?: number) {
  return { type: "sleep", id, startedAtMs: CLOCK_START + start, durationMs, completedAtMs: end === undefined ? null : CLOCK_START + end };
}

test("true silence expires at 900 seconds with no last item", async () => {
  const f = fixture("codex-silent", "codex");
  f.start();
  await f.runUntil(899_999);
  expect(f.expired).toEqual([]);
  await f.runUntil(900_000);
  expect(f.expiredWith).toEqual([{ at: 900_000, lastItemKind: null }]);
});

test("a short sleep start and completion each checkpoint progress", async () => {
  const f = fixture("codex-short-sleep", "codex");
  f.start();
  const start = TURN_SILENCE_MS - 1_000, end = start + 60_000;
  await f.runUntil(start);
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: sleepItem("short", start, 60_000) });
  expect(turnSilenceProgress("codex", "codex-short-sleep", "turn")).toBe(CLOCK_START + start);
  await f.runUntil(end);
  expect(f.expired).toEqual([]);
  f.emit({ kind: "item", turnId: "turn", phase: "completed", item: sleepItem("short", start, 60_000, end) });
  expect(turnSilenceProgress("codex", "codex-short-sleep", "turn")).toBe(CLOCK_START + end);
  await f.runUntil(end + TURN_SILENCE_MS - 1);
  expect(f.expired).toEqual([]);
  await f.runUntil(end + TURN_SILENCE_MS);
  expect(f.expiredWith).toEqual([{ at: end + TURN_SILENCE_MS, lastItemKind: "sleep" }]);
});

test.each([1_500_000, CODEX_SLEEP_MAX_MS * 10])("a stalled sleep of %d ms expires at its bounded deadline plus grace", async duration => {
  const f = fixture(`codex-stalled-sleep-${duration}`, "codex");
  f.start();
  const start = 1_000;
  const item = sleepItem("stalled", start, duration);
  await f.runUntil(start);
  f.emit({ kind: "item", turnId: "turn", phase: "started", item });
  await f.runUntil(start + TURN_SILENCE_MS);
  f.emit({ kind: "item", turnId: "turn", phase: "started", item });
  const deadline = start + Math.min(duration, CODEX_SLEEP_MAX_MS) + CODEX_SLEEP_GRACE_MS;
  await f.runUntil(deadline - 1);
  expect(f.expired).toEqual([]);
  await f.runUntil(deadline);
  expect(f.expiredWith).toEqual([{ at: deadline, lastItemKind: "sleep" }]);
});

test.each(["completed", "cancelled"])("a %s sleep and replayed start leave the ordinary silence deadline", async outcome => {
  const f = fixture(`codex-terminal-sleep-${outcome}`, "codex");
  f.start();
  const item = sleepItem("long", 0, 3_100_000);
  f.emit({ kind: "item", turnId: "turn", phase: "started", item });
  await f.runUntil(60_000);
  f.emit({ kind: "item", turnId: "turn", phase: "completed", item: {
    ...item, completedAtMs: outcome === "completed" ? CLOCK_START + 60_000 : null,
  } });
  f.emit({ kind: "item", turnId: "turn", phase: "started", item });
  await f.runUntil(60_000 + TURN_SILENCE_MS);
  expect(f.expiredWith).toEqual([{ at: 60_000 + TURN_SILENCE_MS, lastItemKind: "sleep" }]);
});

test("malformed sleeps and items for another turn leave the silence checkpoint alone", async () => {
  const f = fixture("codex-invalid-sleep", "codex");
  f.start();
  await f.runUntil(800_000);
  const item = sleepItem("invalid", 800_000, 1_500_000);
  for (const fields of [{ durationMs: undefined }, { durationMs: NaN }, { durationMs: -1 }, { durationMs: Infinity },
    { durationMs: "1500000" }, { startedAtMs: NaN }, { completedAtMs: CLOCK_START }, { id: "" }]) {
    f.emit({ kind: "item", turnId: "turn", phase: "started", item: { ...item, ...fields } });
  }
  f.emit({ kind: "item", turnId: "elsewhere", phase: "started", item });
  await f.runUntil(TURN_SILENCE_MS);
  expect(f.expiredWith).toEqual([{ at: TURN_SILENCE_MS, lastItemKind: null }]);
});

test("pending permission still protects a turn after the sleep deadline", async () => {
  const f = fixture("codex-sleep-permission", "codex");
  f.start();
  const duration = 1_500_000;
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: sleepItem("sleep", 0, duration) });
  f.state.pendingAttention = ["permission"];
  const heldAt = duration + CODEX_SLEEP_GRACE_MS;
  await f.runUntil(heldAt);
  expect(f.expired).toEqual([]);
  expect(f.holds).toEqual(["permission or question pending"]);
  f.state.pendingAttention = [];
  f.watchdog.observe({ kind: "attention-resolved", id: "permission", resolution: "answered" });
  await f.runUntil(heldAt + TURN_SILENCE_MS);
  expect(f.expiredWith).toEqual([{ at: heldAt + TURN_SILENCE_MS, lastItemKind: "sleep" }]);
});

test.each(["completion", "revocation"])("sleep expiry rechecks eligibility after async ownership reads: %s", async change => {
  const f = fixture(`codex-sleep-race-${change}`, "codex", statePath("absent-sleep-race-rollout"));
  f.start();
  const duration = 1_500_000;
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: sleepItem("sleep", 0, duration) });
  const deadline = duration + CODEX_SLEEP_GRACE_MS;
  f.advance(deadline);
  const pending = f.expire();
  if (change === "revocation") f.revoke();
  else f.emit({ kind: "item", turnId: "turn", phase: "completed", item: sleepItem("sleep", 0, duration, deadline) });
  await pending;
  expect(f.expired).toEqual([]);
  f.watchdog.stop();
});

test.each([-3_600_000, 3_600_000])("same-boot watchdog restarts retain the sleep deadline after a %d ms wall-clock step", async step => {
  const duration = 1_500_000;
  const deadline = duration + CODEX_SLEEP_GRACE_MS;
  for (const elapsed of [0, 300_000, deadline - 1, deadline]) {
    const code = `
      import { TurnSilence } from ${JSON.stringify(import.meta.dir + "/turnSilence.ts")};
      const base = ${CLOCK_START}, elapsed = ${elapsed}, now = base + elapsed + (elapsed ? ${step} : 0);
      const state = { sessionKey: "codex-sleep-process-restart-${step}", activeTurnRef: "turn", status: "active", pendingAttention: [] };
      const stops = [];
      let delay;
      const watchdog = new TurnSilence({ engine: "codex", artifactPath: () => null, state: () => state,
        current: () => true, expire: (turn, kind) => stops.push([turn, kind]), hold: () => {} }, {
        now: () => now, elapsedClock: { bootEpoch: "fixture-boot", now: () => 10_000 + elapsed },
        schedule: (_callback, ms) => { delay = ms; return () => {}; },
      });
      watchdog.observe({ kind: "turn-started", turnId: "turn" });
      if (elapsed === 0) watchdog.observe({ kind: "item", turnId: "turn", phase: "started",
        item: { type: "sleep", id: "sleep", startedAtMs: base, durationMs: ${duration}, completedAtMs: null } });
      await watchdog.check();
      const expected = elapsed === ${deadline} ? [["turn", "sleep"]] : [];
      if (JSON.stringify(stops) !== JSON.stringify(expected)) throw new Error("sleep deadline or diagnostic lost on restart");
      if (!stops.length && delay !== ${deadline} - elapsed) throw new Error("remaining sleep protection changed");
      watchdog.stop();`;
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
  }
});

test.skipIf(process.platform !== "linux")("the default Codex clock retains sleep protection across real Viewer processes", async () => {
  for (const restore of [false, true]) {
    const code = `
      import { TurnSilence } from ${JSON.stringify(import.meta.dir + "/turnSilence.ts")};
      const state = { sessionKey: "codex-sleep-default-boot-clock", activeTurnRef: "turn", status: "active", pendingAttention: [] };
      const duration = 1_800_000;
      const wall = Date.now();
      if (${restore}) Date.now = () => wall + 3_600_000;
      let delay;
      const watchdog = new TurnSilence({ engine: "codex", artifactPath: () => null, state: () => state,
        current: () => true, expire: () => { throw new Error("sleep expired after a wall-clock step"); }, hold: () => {} }, {
        schedule: (_callback, ms) => { delay = ms; return () => {}; },
      });
      watchdog.observe({ kind: "turn-started", turnId: "turn" });
      if (!${restore}) watchdog.observe({ kind: "item", turnId: "turn", phase: "started",
        item: { type: "sleep", id: "sleep", startedAtMs: wall, durationMs: duration, completedAtMs: null } });
      await watchdog.check();
      if (delay < duration) throw new Error("remaining sleep protection was lost across processes");
      watchdog.stop();`;
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
  }
});

test("overlapping sleeps retain only their own extension", async () => {
  const f = fixture("codex-overlapping-sleeps", "codex");
  f.start();
  const first = sleepItem("first", 0, 1_500_000);
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: first });
  f.advance(60_000);
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: sleepItem("longer", 60_000, 3_100_000) });
  f.advance(60_000);
  f.emit({ kind: "item", turnId: "turn", phase: "completed", item: sleepItem("longer", 60_000, 3_100_000, 120_000) });
  await f.runUntil(first.durationMs + CODEX_SLEEP_GRACE_MS - 1);
  expect(f.expired).toEqual([]);
  await f.runUntil(first.durationMs + CODEX_SLEEP_GRACE_MS);
  expect(f.expiredWith).toEqual([{ at: first.durationMs + CODEX_SLEEP_GRACE_MS, lastItemKind: "sleep" }]);
});

// Relative millisecond offsets from the five audit checkpoints.
const auditedSleeps = [
  { started: 71_059, duration: 1_800_000, oldStop: 901_187, prior: { start: 3_771, end: 63_777 } },
  { started: 144_591, duration: 9_270_000, oldStop: 901_986, prior: { start: 70_856, end: 130_876 } },
  { started: 7_136, duration: 1_500_000, oldStop: 901_377 },
  { started: 7_001, duration: 3_100_000, oldStop: 902_986 },
  { started: 882_259, duration: 60_000, oldStop: 901_323, prior: { start: 820_720, end: 880_834 } },
];
for (const { started, duration, oldStop, prior } of auditedSleeps) test(`audit replay survives the original stop at ${oldStop} ms`, async () => {
  const f = fixture(`codex-audit-sleep-${duration}`, "codex");
  f.start();
  if (prior) {
    await f.runUntil(prior.start);
    f.emit({ kind: "item", turnId: "turn", phase: "started", item: sleepItem("prior", prior.start, 60_000) });
    await f.runUntil(prior.end);
    f.emit({ kind: "item", turnId: "turn", phase: "completed", item: sleepItem("prior", prior.start, 60_000, prior.end) });
  }
  await f.runUntil(started);
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: sleepItem("audit", started, duration) });
  await f.runUntil(oldStop);
  expect(f.expired).toEqual([]);
  f.watchdog.stop();
});

test.each(["commandExecution", "mcpToolCall", "webSearch", "imageGeneration", "tool_call", "tool_call_update"])("%s remains owned until its matching result", async type => {
  const f = fixture(`tool-${type}`); f.start();
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: { type, id: "tool", toolCallId: "tool" } });
  f.advance(TURN_SILENCE_MS * 2); await f.expire(); expect(f.expired).toEqual([]); expect(f.holds).toHaveLength(1);
  f.emit({ kind: "item", turnId: "turn", phase: "completed", item: { type, id: "tool", toolCallId: "tool" } });
  f.advance(TURN_SILENCE_MS - 1); await f.expire(); expect(f.expired).toEqual([]);
  f.advance(1); await f.expire(); expect(f.expired).toEqual(["turn"]);
});

test("echoes, heartbeats, unrelated turns and synthetic provider envelopes do not refresh silence", async () => {
  const f = fixture("echoes"); f.start(); f.advance(TURN_SILENCE_MS);
  for (const item of [{ type: "user", message: { content: "wake" } }, { type: "system", subtype: "heartbeat" },
    { type: "assistant", isApiErrorMessage: true, error: "rate_limit", message: { content: [{ type: "text", text: "capacity unavailable" }] } }])
    f.emit({ kind: "item", turnId: "turn", phase: "completed", item });
  f.watchdog.observe({ kind: "delta", turnId: "other", text: "unrelated" });
  await f.expire(); expect(f.expired).toEqual(["turn"]);
});

test("durable deadline survives a new watchdog owner and a lost fence prevents termination", async () => {
  const session = "silence-restart";
  const first = fixture(session); first.start(); first.watchdog.stop();
  const next = fixture(session); next.advance(TURN_SILENCE_MS + 30_000); next.start(); await next.expire();
  expect(next.expired).toEqual(["turn"]);
  const revoked = fixture("revoked"); revoked.start(); revoked.advance(TURN_SILENCE_MS); revoked.revoke(); await revoked.expire();
  expect(revoked.expired).toEqual([]);
});

test("provider retry expiry and attention resolution return the turn to bounded eligibility", async () => {
  const f = fixture("provider-retry"); f.start(); f.state.pendingAttention = ["question"];
  const activity = turnSilenceProgress("fixture", "provider-retry", "turn");
  f.advance(TURN_SILENCE_MS); await f.expire(); expect(f.expired).toEqual([]);
  expect(turnSilenceProgress("fixture", "provider-retry", "turn")).toBe(activity);
  f.state.pendingAttention = []; f.state.providerRetry = { at: "2026-11-01T00:15:00Z", retryAt: "2026-11-01T00:30:00Z", status: 503, error: null };
  f.advance(60_000); await f.expire(); expect(f.expired).toEqual([]);
  f.advance(14 * 60_000); await f.expire(); expect(f.expired).toEqual([]);
  f.advance(TURN_SILENCE_MS); await f.expire(); expect(f.expired).toEqual(["turn"]);
});


test("two real processes retain the same eligible silence deadline", async () => {
  for (const elapsed of [0, TURN_SILENCE_MS + 30_000]) {
    const code = `
      import { TurnSilence } from ${JSON.stringify(import.meta.dir + "/turnSilence.ts")};
      let ended = 0;
      const state = { sessionKey: "process-restart", activeTurnRef: "turn", status: "active", pendingAttention: [] };
      const watchdog = new TurnSilence({ engine: "fixture", artifactPath: () => null, state: () => state,
        current: () => true, expire: () => ended++, hold: () => {} }, {
        now: () => Date.parse("2026-11-01T00:00:00Z") + ${elapsed}, schedule: () => () => {},
      });
      watchdog.observe({ kind: "turn-started", turnId: "turn" });
      await watchdog.check();
      if (ended !== ${elapsed === 0 ? 0 : 1}) throw new Error("durable silence deadline was renewed");
      watchdog.stop();`;
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
  }
});


test("heartbeats after repeated adoption cannot accumulate checkpoint allowance", async () => {
  const session = "repeated-adoption";
  const first = fixture(session); first.start(); first.watchdog.stop();
  const middle = fixture(session); middle.advance(60_000); middle.start(); middle.advance(30_000);
  middle.emit({ kind: "item", turnId: "turn", phase: "completed", item: { type: "system", subtype: "heartbeat" } });
  middle.watchdog.stop();
  const last = fixture(session); last.advance(TURN_SILENCE_MS + 30_000); last.start(); await last.expire();
  expect(last.expired).toEqual(["turn"]);
});


test("unreadable checkpoint retains the cause and ownership without overwriting evidence", async () => {
  const session = "invalid-checkpoint";
  const file = statePath("turn-silence", crypto.createHash("sha256").update(`fixture:${session}`).digest("hex") + ".json");
  fs.mkdirSync(statePath("turn-silence"), { recursive: true }); fs.writeFileSync(file, "invalid checkpoint");
  const f = fixture(session); f.start(); f.advance(TURN_SILENCE_MS); await f.expire();
  expect(f.expired).toEqual([]); expect(f.holds[0]).toContain("checkpoint unavailable");
  expect(fs.readFileSync(file, "utf8")).toBe("invalid checkpoint"); f.watchdog.stop();
});


test("a heartbeat cannot postpone checkpointing new model progress before adoption", async () => {
  const session = "progress-after-heartbeat";
  const first = fixture(session); first.start(); first.advance(30_000);
  first.emit({ kind: "item", turnId: "turn", phase: "completed", item: { type: "system", subtype: "heartbeat" } });
  first.advance(29_000); first.watchdog.observe({ kind: "delta", turnId: "turn", text: "model output" }); first.watchdog.stop();
  const restored = fixture(session); restored.advance(TURN_SILENCE_MS + 31_000); restored.start(); await restored.expire();
  expect(restored.expired).toEqual([]); restored.watchdog.stop();
});


test("new output immediately after adoption replaces an older durable deadline", async () => {
  const session = "progress-after-adoption";
  const first = fixture(session); first.start(); first.watchdog.stop();
  const middle = fixture(session); middle.advance(600_000); middle.start(); middle.advance(5_000);
  middle.watchdog.observe({ kind: "delta", turnId: "turn", text: "resumed output" }); middle.watchdog.stop();
  const last = fixture(session); last.advance(TURN_SILENCE_MS + 31_000); last.start(); await last.expire();
  expect(last.expired).toEqual([]); last.watchdog.stop();
});


test("a retired writer cannot update the checkpoint with late output or a new turn", () => {
  const session = "retired-writer";
  const file = statePath("turn-silence", crypto.createHash("sha256").update(`fixture:${session}`).digest("hex") + ".json");
  const f = fixture(session); f.start();
  const saved = fs.readFileSync(file, "utf8");
  f.advance(60_000); f.revoke();
  f.watchdog.observe({ kind: "delta", turnId: "turn", text: "late output" });
  f.watchdog.observe({ kind: "turn-started", turnId: "replacement" });
  expect(fs.readFileSync(file, "utf8")).toBe(saved);
  expect(f.expired).toEqual([]); f.watchdog.stop();
});


test("attention resolution persists fresh eligibility across adoption without inventing model activity", async () => {
  const session = "attention-adoption";
  const first = fixture(session); first.start(); first.advance(600_000);
  first.watchdog.observe({ kind: "attention-resolved", id: "permission", resolution: "answered" });
  expect(turnSilenceProgress("fixture", session, "turn")).toBe(Date.parse("2026-11-01T00:00:00Z"));
  first.watchdog.stop();
  const adopted = fixture(session); adopted.advance(TURN_SILENCE_MS + 31_000); adopted.start(); await adopted.expire();
  expect(adopted.expired).toEqual([]); adopted.watchdog.stop();
});


test("three real processes retain a protected wait and grant fresh eligibility only once", async () => {
  for (const phase of ["hold", "recover", "expire"]) {
    const code = `
      import { TurnSilence, turnSilenceProgress } from ${JSON.stringify(import.meta.dir + "/turnSilence.ts")};
      const phase = ${JSON.stringify(phase)}, base = Date.parse("2026-11-01T00:00:00Z");
      let now = base + (phase === "expire" ? 2 * ${TURN_SILENCE_MS} + 60_000 : phase === "recover" ? ${TURN_SILENCE_MS} + 30_000 : 0), ended = 0, scheduledDelay = -1;
      const state = { sessionKey: "process-wait-restart", activeTurnRef: "turn", status: "active", pendingAttention: phase === "hold" ? ["permission"] : [] };
      const watchdog = new TurnSilence({ engine: "fixture", artifactPath: () => null, state: () => state,
        current: () => true, expire: () => ended++, hold: () => {} }, { now: () => now, schedule: (_callback, delay) => { scheduledDelay = delay; return () => {}; } });
      watchdog.observe({ kind: "turn-started", turnId: "turn" });
      if (phase === "recover" && scheduledDelay !== 0) throw new Error("restored wait verification was postponed");
      if (phase === "hold") now += ${TURN_SILENCE_MS};
      await watchdog.check();
      if (ended !== (phase === "expire" ? 1 : 0)) throw new Error("protected wait eligibility was lost or renewed");
      if (turnSilenceProgress("fixture", "process-wait-restart", "turn") !== base) throw new Error("wait was reported as model activity");
      watchdog.stop();`;
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: process.cwd(), env: process.env, stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
  }
});

test("tool boundaries checkpoint without a disk sync, and the next process adopts them", async () => {
  const flush = spyOn(fs, "fsyncSync");
  const first = fixture("unsynced-tools");
  try {
    first.start();
    first.emit({ kind: "item", turnId: "turn", phase: "started", item: { type: "commandExecution", id: "tool", status: "inProgress" } });
    expect(flush).not.toHaveBeenCalled();
  } finally { flush.mockRestore(); }
  first.watchdog.stop();
  const next = fixture("unsynced-tools"); next.start(); next.advance(TURN_SILENCE_MS); await next.expire();
  expect(next.expired).toEqual([]); expect(next.holds).toEqual(["foreground tool awaiting its result"]);
  next.watchdog.stop();
});

test("a checkpoint torn by a power loss before this boot does not hold a new turn", async () => {
  const session = "torn-checkpoint";
  const file = statePath("turn-silence", crypto.createHash("sha256").update(`fixture:${session}`).digest("hex") + ".json");
  fs.mkdirSync(statePath("turn-silence"), { recursive: true }); fs.writeFileSync(file, "\0\0\0\0");
  const beforeBoot = Date.now() / 1_000 - os.uptime() - 60;
  fs.utimesSync(file, beforeBoot, beforeBoot);
  const f = fixture(session); f.start(); f.advance(TURN_SILENCE_MS); await f.expire();
  expect(f.expired).toEqual(["turn"]); expect(f.holds).toEqual([]);
});

test("a silent turn the engine vouches for lives for a day, through a sleep past the cap, and ends once it stops answering", async () => {
  let alive = true;
  const DAY = 24 * 3_600_000;
  const f = fixture("codex-vouched", "codex", null, async () => alive ? "working" : "ended");
  f.start();
  f.emit({ kind: "item", turnId: "turn", phase: "started", item: sleepItem("long", 0, 10 * 3_600_000) });
  await f.runUntil(DAY);
  expect(f.expired).toEqual([]);
  expect(f.holds).toEqual([]);
  alive = false;
  await f.runUntil(DAY + TURN_SILENCE_MS);
  expect(f.expired).toEqual(["turn"]);
});

for (const change of ["turn ended", "output arrived"] as const) test(`a turn is not ended when ${change} while the engine was asked`, async () => {
  const f = fixture(`codex-asked-${change}`, "codex", null, async () => {
    if (change === "turn ended") f.watchdog.observe({ kind: "turn-ended", turnId: "turn", status: "completed" });
    else f.emit({ kind: "item", turnId: "turn", phase: "completed", item: { type: "agentMessage", id: "late", text: "still here" } });
    return "ended";
  });
  f.start();
  f.advance(TURN_SILENCE_MS);
  await f.expire();
  expect(f.expired).toEqual([]);
});

test("one unanswered read ends nothing, and a run of them ends the turn of a wedged engine", async () => {
  let asked = 0, answers = true;
  const f = fixture("codex-unverified", "codex", null, async () => { asked += 1; return answers && asked % 2 === 0 ? "working" : "unverified"; });
  f.start();
  // Every other read fails: the turn outlives a day of single failures.
  await f.runUntil(24 * 3_600_000);
  expect(f.expired).toEqual([]);
  answers = false;
  const wedgedFrom = asked;
  await f.runUntil(24 * 3_600_000 + 2 * TURN_SILENCE_MS + UNVERIFIED_TURN_READS * UNVERIFIED_TURN_RETRY_MS);
  expect(f.expired).toEqual(["turn"]);
  expect(asked - wedgedFrom).toBeGreaterThanOrEqual(UNVERIFIED_TURN_READS);
});
