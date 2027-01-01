import { expect, test, patchPipeline, path } from "./engine.fixture";
import { spawnSync } from "node:child_process";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { StateSnapshotChangedError, injectStateWriteFaultForTests } from "@/lib/state/sqliteStateStore";
import { createClaudeCloudStageClient } from "./cloudClaudeClient";
import { fakeClaudeCloud } from "./claudeCloud.fixture";
import { armedDeadlines, type Deadlines, lane, attempt, fixture, step, submitted } from "./engine.cloud.fixture";
import type { PipelineStageInput } from "./types";

// #5435: a failed read of a Claude Cloud session, or this controller's own store
// moving under the job, is retried on that session and never runs a second one.
const MINUTE = 60_000;
const after = (ms: number, base: string) => new Date(Date.parse(base) + ms).toISOString();
const reviewer: PipelineStageInput = { id: "review", kind: "run", runtime: "claude-cloud", role: { roleId: "reviewer" },
  engine: "claude", model: "opus", effort: "high", prompt: "Review {{task}}. {{prev.output}}", next: null };

/** The real client against the fake account. The session takes its whole
 * assignment and stays in that turn until `finish`. */
async function claude(options: Parameters<typeof fakeClaudeCloud>[0] = {}) {
  const f = await fixture({ stages: [reviewer] });
  const fake = fakeClaudeCloud({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last", message: { role: "user", content: text } });
    return { state: "queued" };
  }, ...options });
  const provider = { answer: null as null | ((init: RequestInit | undefined, target: string) => Response | Promise<Response>) };
  const session = { polls: 0, refusal: null as null | Error };
  const client = createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: () => {},
    fetch: (async (target, init) => provider.answer ? provider.answer(init, String(target)) : fake.dependencies.fetch!(target, init)) as typeof fetch });
  f.h.ports.claudeCloudClient = { ...client, poll: async input => {
    session.polls++;
    if (session.refusal) throw session.refusal;
    return client.poll(input);
  } };
  const stepAfter = async (ms: number) => { f.h.advanceWallClock(ms); await step(f.h); };
  const clear = () => { provider.answer = null; session.refusal = null; injectStateWriteFaultForTests(null); };
  /** The session answers: one pass reads it, the next applies the verdict. */
  const finish = async () => {
    clear();
    fake.assistant(fake.sessionId, [{ type: "text", text: `Receipt ${attempt().cloud!.thread!.turnId}\nDone.\n\n\`\`\`json\n{"status":"pass","findings":[]}\n\`\`\`` }]);
    fake.endTurn(fake.sessionId, "last");
    await stepAfter(2 * MINUTE);
    await step(f.h);
  };
  const stop = () => { clear(); fake.stop(); };
  return { ...f, fake, provider, session, client, stepAfter, clear, finish, stop };
}
type Claude = Awaited<ReturnType<typeof claude>>;

async function held() {
  const f = await claude();
  await submitted(f.h, f.fake.sessionId);
  return f;
}

function expectPolling(f: Claude) {
  expect({ lane: lane().state, phase: attempt().cloud!.phase, error: attempt().error }).toEqual({ lane: "running", phase: "polling", error: null });
  expect(attempt().cloud!.taskId).toBe(f.fake.sessionId);
  expect(f.fake.runCalls()).toBe(1);
}
function expectPassed(f: Claude) {
  expect({ state: attempt().state, error: attempt().error }).toEqual({ state: "passed", error: null });
  expect(attempt().n).toBe(1);
  expect(attempt().cloud!.taskId).toBe(f.fake.sessionId);
  expect(f.fake.runCalls()).toBe(1);
  expect(f.h.spawnInputs).toHaveLength(0);
}
function expectParked(f: Claude, reason: string) {
  expect(lane().state).toBe("needs_decision");
  expect(attempt().error).toContain(reason);
  expect(attempt().cloud!.taskId).toBe(f.fake.sessionId);
  expect(attempt().cloud!.fallback).toBeUndefined();
  expect(f.fake.runCalls()).toBe(1);
  expect(f.h.spawnInputs).toHaveLength(0);
}

type Fault = [name: string, reason: string, inject: (f: Claude, deadlines: Deadlines) => void];
const atCheckpoint: Fault = ["snapshot changed at the checkpoint", "controller snapshot changed", () => {
  injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: new StateSnapshotChangedError() });
}];
const whileReading: Fault = ["snapshot changed while reading", "controller snapshot changed", f => { f.session.refusal = new StateSnapshotChangedError(); }];
const busyStore: Fault = ["busy state file", "state file is busy", f => { f.session.refusal = new FileTransactionBusyError("state file is busy"); }];
const abortedRead: Fault = ["aborted read", "Claude Cloud operation timed out", (f, deadlines) => { f.provider.answer = init => deadlines.expire(init!.signal!); }];
const networkDown: Fault = ["network down", "Claude Cloud read failed", f => { f.provider.answer = () => { throw new TypeError("fetch failed"); }; }];

for (const [name, reason, inject] of [atCheckpoint, whileReading, busyStore, abortedRead, networkDown]) {
  test(`one failed poll keeps the session and its result is collected: ${name}`, async () => {
    const f = await held(), deadlines = armedDeadlines();
    try {
      inject(f, deadlines);
      await f.stepAfter(MINUTE);
      expectPolling(f);
      expect(attempt().cloud).toMatchObject({ failures: 1, error: expect.stringContaining(reason) });
      expect(attempt().cloud!.nextPollAt).toBe(after(30_000, f.h.ports.now()));
      f.clear();
      const polls = f.session.polls;
      await f.stepAfter(29_999);
      expect(f.session.polls).toBe(polls);
      await f.stepAfter(1);
      expect(f.session.polls).toBe(polls + 1);
      expectPolling(f);
      expect(attempt().cloud!.failures).toBeUndefined();
      expect(attempt().cloud!.error).toBeUndefined();
      await f.finish();
      expectPassed(f);
    } finally { deadlines.restore(); f.stop(); }
  });
}

for (const [name, reason, inject] of [atCheckpoint, networkDown]) {
  test(`the third consecutive failure parks, and retry-stage reads the same session: ${name}`, async () => {
    const f = await held(), deadlines = armedDeadlines();
    try {
      const polls = f.session.polls;
      for (const [wait, reads] of [[MINUTE, 1], [30_000, 2], [119_999, 2], [1, 3]] as const) {
        inject(f, deadlines);
        await f.stepAfter(wait);
        expect(f.session.polls - polls).toBe(reads);
      }
      f.clear();
      await step(f.h);
      expectParked(f, reason);
      expect(attempt().cloud!.failures).toBe(3);
      expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
      await f.finish();
      expectPassed(f);
    } finally { deadlines.restore(); f.stop(); }
  });
}

for (const [name, , inject] of [whileReading, networkDown]) {
  test(`failures separated by successful reads never park: ${name}`, async () => {
    const f = await held(), deadlines = armedDeadlines();
    try {
      for (let round = 0; round < 5; round++) {
        inject(f, deadlines);
        await f.stepAfter(2 * MINUTE);
        expect(attempt().cloud!.failures).toBe(1);
        f.clear();
        await f.stepAfter(MINUTE);
        expectPolling(f);
      }
      await f.finish();
      expectPassed(f);
    } finally { deadlines.restore(); f.stop(); }
  });
}

test("a controller restart between failures keeps the count, and a restarted read clears it", async () => {
  const f = await held();
  const restartedRead = (answer: "pending" | "unavailable" | "conflict") => {
    f.h.advanceWallClock(3 * MINUTE);
    const child = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/fixtures/cloudStageRestart.ts"), lane().id,
      "held-read", f.h.ports.now(), answer], { env: { ...process.env, LLV_CLOUD_RESTART_PROBE: "1" }, encoding: "utf8" });
    expect({ status: child.status, error: child.stderr }).toMatchObject({ status: 0 });
    expect(JSON.parse(child.stdout)).toEqual({ reads: 1, submissions: 0 });
  };
  try {
    for (const [answer, failures, delay] of [["conflict", 1, 30_000], ["unavailable", 2, 120_000]] as const) {
      restartedRead(answer);
      expectPolling(f);
      expect(attempt().cloud!.failures).toBe(failures);
      expect(attempt().cloud!.nextPollAt).toBe(after(delay, f.h.ports.now()));
    }
    restartedRead("pending");
    expectPolling(f);
    expect(attempt().cloud!.failures).toBeUndefined();
    for (let failure = 0; failure < 3; failure++) restartedRead("conflict");
    await step(f.h);
    expectParked(f, "controller snapshot changed");
  } finally { f.stop(); }
});

test("a store conflict before the run call retries the submission and runs one session", async () => {
  const f = await claude();
  const resolve = f.h.ports.resolveProjectSpawn!;
  let refused = false;
  f.h.ports.resolveProjectSpawn = (engine, request) => {
    if (!refused && attempt()?.cloud?.phase === "submitting") { refused = true; throw new StateSnapshotChangedError(); }
    return resolve(engine, request);
  };
  try {
    for (let i = 0; i < 4 && !refused; i++) await step(f.h);
    expect(f.fake.runCalls()).toBe(0);
    expect(attempt().cloud).toMatchObject({ phase: "reserved", taskId: null, failures: 1, submissionUnresolved: false });
    f.h.advanceWallClock(2_000);
    await submitted(f.h, f.fake.sessionId);
    expect(f.fake.runCalls()).toBe(1);
    await f.finish();
    expectPassed(f);
  } finally { f.stop(); }
});

test("a store conflict while saving the receipt keeps the session and never runs another", async () => {
  const f = await claude();
  const port = f.h.ports.claudeCloudClient!;
  f.h.ports.claudeCloudClient = { ...port, submit: async input => {
    const receipt = await f.client.submit(input);
    injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: new StateSnapshotChangedError() });
    return receipt;
  } };
  try {
    for (let i = 0; i < 4 && !f.fake.runCalls(); i++) await step(f.h);
    expectPolling(f);
    expect(attempt().cloud).toMatchObject({ failures: 1, submissionUnresolved: false });
    await f.finish();
    expectPassed(f);
  } finally { f.stop(); }
});

/** The run call was sent and its session journaled, then the store moved before
 * the receipt was saved: the submission is ambiguous until recovery reads it. */
async function lostReceipt() {
  const f = await claude();
  const port = f.h.ports.claudeCloudClient!;
  f.h.ports.claudeCloudClient = { ...port, submit: async input => {
    await f.client.submit(input);
    throw new StateSnapshotChangedError();
  } };
  for (let i = 0; i < 4 && !f.fake.runCalls(); i++) await step(f.h);
  expect(lane().state).toBe("running");
  expect(attempt().cloud).toMatchObject({ phase: "submitting", taskId: null, submissionUnresolved: true });
  return f;
}

test("a store conflict while saving a recovered receipt keeps it", async () => {
  const f = await lostReceipt();
  const port = f.h.ports.claudeCloudClient!;
  f.h.ports.claudeCloudClient = { ...port, recoverSubmission: async input => {
    const found = await f.client.recoverSubmission!(input);
    injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: new StateSnapshotChangedError() });
    return found;
  } };
  try {
    await f.stepAfter(MINUTE);
    expectPolling(f);
    expect(attempt().cloud).toMatchObject({ submissionUnresolved: false, submissionRecovery: { state: "found" } });
    await f.finish();
    expectPassed(f);
  } finally { f.stop(); }
});

test("a store conflict during recovery of an unknown run leaves it unresolved and runs nothing", async () => {
  const f = await claude({ runAnswer: () => new Response("{}", { status: 503 }) });
  const resolve = f.h.ports.resolveProjectSpawn!;
  let refused = false;
  f.h.ports.resolveProjectSpawn = (engine, request) => {
    if (!refused && attempt()?.cloud?.submissionRecovery) { refused = true; throw new StateSnapshotChangedError(); }
    return resolve(engine, request);
  };
  try {
    for (let i = 0; i < 6 && lane().state !== "needs_decision"; i++) await f.stepAfter(MINUTE);
    expect(refused).toBe(true);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud).toMatchObject({ phase: "failed", taskId: null, submissionUnresolved: true, submissionRecovery: { state: "unknown" } });
    // It ends here: an unresolved recovery is never one of the retried reads.
    expect(attempt().error).toContain("could not be reconciled within its bound");
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toContain("submission outcome unknown");
    expect(f.fake.runCalls()).toBe(1);
    expect(f.h.spawnInputs).toHaveLength(0);
  } finally { f.stop(); }
});

test.each([
  ["a refused login", "Claude Cloud login was refused", MINUTE, () => new Response("{}", { status: 401 })],
  ["an invalid answer", "Claude Cloud read answered 404", MINUTE, () => new Response("{}", { status: 404 })],
  ["the observation limit", "Claude Cloud stage reached its observation limit", 4 * 60 * MINUTE, null],
])("%s still fails the attempt at once and keeps the session", async (_name, reason, wait, answer) => {
  const f = await held();
  try {
    f.provider.answer = answer;
    await f.stepAfter(wait);
    await step(f.h);
    expectParked(f, reason);
  } finally { f.stop(); }
});

// #5649: a reply about a held session that cannot be read is retried like any
// other failed read. It says nothing about the remote turn.
const PROSE = "a harmless sentence about gardens";
const unreadable: [string, "session" | "events", string, () => Response][] = [
  ["an events page of null rows", "events", "events read returned an unreadable reply (HTTP 200, JSON object with keys data)", () => Response.json({ data: [null] })],
  ["an events page with one row lacking its sequence number", "events", "events read returned an unreadable reply (HTTP 200, JSON object with keys data)", () => Response.json({ data: [{ sequence_num: "1", payload: { type: "system" } }, { payload: { type: "system", subtype: "task_started" } }] })],
  ["an empty session status", "session", "session read returned an unreadable reply (HTTP 200, JSON object with keys status)", () => Response.json({ status: "" })],
  ["a session body that fails to arrive", "session", "session read failed while reading its body (HTTP 200)", () => new Response(new ReadableStream({ start(stream) { stream.error(new Error(PROSE)); } }))],
  ["an empty events body", "events", "events read returned an unreadable reply (HTTP 200, empty body)", () => new Response("")],
  ["a session body that is not JSON", "session", "session read returned an unreadable reply (HTTP 200, body is not JSON)", () => new Response(PROSE)],
  ["a session record of another shape", "session", "session read returned an unreadable reply (HTTP 200, JSON object with keys none named and 1 more)", () => Response.json({ notice: PROSE })],
  ["an events reply of another shape", "events", "events read returned an unreadable reply (HTTP 200, JSON object with keys none named and 1 more)", () => Response.json({ queued: PROSE })],
];

/** Replace the replies of one of the two reads a poll makes. */
function answering(f: Claude, read: "session" | "events", reply: () => Response) {
  const path = read === "events" ? /\/events\?/ : /\/sessions\/[^/?]+$/;
  f.provider.answer = (init, target) => path.test(target) ? reply() : f.fake.dependencies.fetch!(target, init);
}

test.each(unreadable)("one unreadable reply keeps the session running and its result is collected: %s", async (_name, read, reason, reply) => {
  const f = await held();
  try {
    await f.stepAfter(MINUTE);
    const observed = attempt().cloud!.observed;
    expect(observed?.state).toBe("pending");
    answering(f, read, reply);
    await f.stepAfter(MINUTE);
    expectPolling(f);
    expect(attempt().cloud).toMatchObject({ failures: 1, observed, error: `Claude Cloud ${reason}` });
    expect(attempt().cloud!.nextPollAt).toBe(after(30_000, f.h.ports.now()));
    f.clear();
    await f.stepAfter(MINUTE);
    expectPolling(f);
    expect(attempt().cloud!.failures).toBeUndefined();
    await f.finish();
    expectPassed(f);
  } finally { f.stop(); }
});

test.each(unreadable)("the third unreadable reply in a row parks with what was read, and retry-stage reads the same session: %s", async (_name, read, reason, reply) => {
  const f = await held();
  try {
    for (const wait of [MINUTE, 30_000, 2 * MINUTE]) { answering(f, read, reply); await f.stepAfter(wait); }
    f.clear();
    await step(f.h);
    expectParked(f, `Claude Cloud ${reason}`);
    expect(attempt().cloud!.failures).toBe(3);
    expect(JSON.stringify(lane())).not.toContain("gardens");
    expect((await patchPipeline(lane().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    await f.finish();
    expectPassed(f);
  } finally { f.stop(); }
});

test("unreadable replies separated by good reads never park", async () => {
  const f = await held();
  try {
    for (let round = 0; round < 5; round++) {
      answering(f, round % 2 ? "events" : "session", () => Response.json({ queued: true }));
      await f.stepAfter(2 * MINUTE);
      expect(attempt().cloud!.failures).toBe(1);
      f.clear();
      await f.stepAfter(MINUTE);
      expectPolling(f);
    }
    await f.finish();
    expectPassed(f);
  } finally { f.stop(); }
});

test("an unreadable read of a finished turn's final message is retried on the same session", async () => {
  const f = await held();
  try {
    await f.stepAfter(MINUTE);
    const read = f.h.ports.claudeCloudClient!.readFinalMessage;
    let reads = 0;
    f.h.ports.claudeCloudClient!.readFinalMessage = async input => {
      if (reads++) return read(input);
      answering(f, "events", () => new Response(""));
      try { return await read(input); } finally { f.clear(); }
    };
    await f.finish();
    await f.stepAfter(MINUTE);
    await step(f.h);
    expect(reads).toBe(2);
    expectPassed(f);
  } finally { f.stop(); }
});

test("an unreadable answer to the run call leaves the outcome unknown and is never sent again", async () => {
  const f = await claude({ runAnswer: () => new Response("") });
  try {
    for (let i = 0; i < 8; i++) await f.stepAfter(2 * MINUTE);
    expect(f.fake.runCalls()).toBe(1);
    expect(attempt().cloud!.submissionUnresolved).toBe(true);
    expect(f.fake.sent).toEqual([]);
    expect(f.h.spawnInputs).toHaveLength(0);
  } finally { f.stop(); }
});
