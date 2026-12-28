import { expect, test } from "bun:test";
import path from "node:path";
import { assertStateChildSuccess } from "./stateChildResult.fixture";

test("transaction timing cannot conceal errors or failed child exits", () => {
  const sample = { collection: "tasks", heldMs: 66, pid: 7, role: "unowned" };
  const line = (value: unknown) => `[state transaction-hold] ${JSON.stringify(value)}\n`;
  assertStateChildSuccess(0, line(sample));
  for (const value of [null, {}, { ...sample, error: "failed" }, { ...sample, heldMs: -1 },
    { ...sample, pid: 0 }, { ...sample, heldMs: "66" }]) expect(() => assertStateChildSuccess(0, line(value))).toThrow();
  expect(() => assertStateChildSuccess(0, line(sample) + "failed\n")).toThrow();
  expect(() => assertStateChildSuccess(1, line(sample))).toThrow();
});

test("a slow registry retry is timing while an exhausted one stays an error", () => {
  const retry = (name: string, elapsed: string) => `[registry] mutation ${name} retrying after ${elapsed}\n`;
  assertStateChildSuccess(0, retry("mutateHostExit", "1179ms") + retry("anonymous", "1000ms"));
  for (const stderr of [
    "[registry] mutation upsert reached its retry ceiling after 2 lost revision\n",
    retry("upsert", "999ms"), retry("upsert", "-1ms"), retry("upsert", "1200ms: failed"), retry("", "1200ms"),
    `failed ${retry("upsert", "1200ms")}`, `${retry("upsert", "1200ms")}failed\n`,
  ]) expect(() => assertStateChildSuccess(0, stderr)).toThrow();
  expect(() => assertStateChildSuccess(1, retry("upsert", "1200ms"))).toThrow();
});

test("a settled privacy job is timing while a failed, cancelled or timed out one stays an error", async () => {
  // The real recorder writes the line this helper reads.
  const child = Bun.spawn([process.execPath, "-e", `
    const { observePrivacyWorkerJob, withPrivacyWorkerOwner } = await import("./src/lib/memory/privacyDiagnostics.ts");
    withPrivacyWorkerOwner("fixture-lane", "build", 1, () => {
      const job = observePrivacyWorkerJob(60_000);
      job.emit("started"); job.emit("match"); job.emit("settled");
    });
    await Bun.sleep(100);
  `], { stdout: "ignore", stderr: "pipe" });
  const [code, line] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(line).toStartWith("[privacy-worker] ");
  assertStateChildSuccess(code, line);
  const row = JSON.parse(line.slice("[privacy-worker] ".length));
  for (const change of [{ failure: "worker-shutdown" }, { cancelled: true }, { phase: "timeout" }, { elapsedMs: -1 }, { text: "unexpected" }]) {
    expect(() => assertStateChildSuccess(0, `[privacy-worker] ${JSON.stringify({ ...row, ...change })}\n`)).toThrow();
  }
  expect(() => assertStateChildSuccess(0, "[privacy-worker] {\n")).toThrow();
  expect(() => assertStateChildSuccess(1, line)).toThrow();
});

test("task preparation counts retain errors, malformed counts and failed exits", () => {
  const sample = { changedRows: 0, effects: { doneAt: 0, doneAdmissions: 0, findingKey: 0, finding: 0,
    accounting: 0, proactive: 0, project: 0, machine: 0, sync: 0, projection: 0 } };
  const line = (value: unknown) => `[tasks preparation] ${JSON.stringify(value)}\n`;
  assertStateChildSuccess(0, line(sample));
  for (const value of [null, {}, { ...sample, error: "failed" }, { ...sample, changedRows: -1 },
    { ...sample, changedRows: 1.5 }, { ...sample, effects: {} },
    { ...sample, effects: { ...sample.effects, doneAt: 1 } },
    { ...sample, effects: { ...sample.effects, machine: -1 } },
    { ...sample, effects: { ...sample.effects, unexpected: 0 } }]) {
    expect(() => assertStateChildSuccess(0, line(value))).toThrow();
  }
  expect(() => assertStateChildSuccess(0, line(sample) + "failed\n")).toThrow();
  expect(() => assertStateChildSuccess(1, line(sample))).toThrow();
});

test("successful state admission telemetry does not fail a child result", async () => {
  const child = Bun.spawn([process.execPath, "--eval", `
    const { recordBlockingWait } = await import(${JSON.stringify(path.join(import.meta.dir, "../blockingWaits.ts"))});
    for (const synchronous of [false, true]) {
      if (!synchronous) recordBlockingWait({
        site: "state-write-lock", durationMs: 75, synchronous,
        stateWait: { callSite: "state.schema", reason: "sqlite", outcome: "waiting", attempts: 1,
          maxSliceMs: 0, backoffMs: 0, synchronousSleepMs: 0, release: null, pid: process.pid, processKind: "embedded" },
      });
      recordBlockingWait({
      site: "state-write-lock", durationMs: 75, synchronous,
      stateWait: { callSite: "state.schema", reason: "sqlite", outcome: "success", attempts: 1,
        maxSliceMs: 75, backoffMs: 0, synchronousSleepMs: 0, release: null, pid: process.pid, processKind: "embedded" },
      });
    }
    console.log(JSON.stringify({ retained: 1 }));
  `], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(stderr.split("\n").filter(Boolean)).toHaveLength(3);
  assertStateChildSuccess(code, stderr);
  expect(JSON.parse(stdout)).toEqual({ retained: 1 });
  assertStateChildSuccess(0, "");
});

test("child result checks retain failure exits, refusals and unexpected stderr", () => {
  const sample = { site: "state-write-lock", durationMs: 75, synchronous: false,
    role: "unowned", subject: null, label: null, operationId: null, at: "2026-01-01T00:00:00.000Z",
    stateWait: { callSite: "state.schema", reason: "sqlite", outcome: "success", pid: 7,
      attempts: 1, maxSliceMs: 75, backoffMs: 0, synchronousSleepMs: 0, release: null, processKind: "embedded" } };
  const waiting = { ...sample, stateWait: { ...sample.stateWait, outcome: "waiting" } };
  const line = (value: unknown) => `[blocking-wait] ${JSON.stringify(value)}\n`;
  for (const stderr of [
    "unexpected warning\n", "[blocking-wait] invalid json\n", line(null), line({}),
    line({ ...sample, site: "registry-lock" }), line({ ...sample, refused: true }),
    ...["error", "deferred", "timeout", "waiting", "cancelled"].map(outcome => line({ ...sample, stateWait: { ...sample.stateWait, outcome } })),
    line({ ...sample, durationMs: null }), line(sample) + "unexpected warning\n",
    ...[49, -1, "75"].map(durationMs => line({ ...sample, durationMs })),
    ...[null, "bad-date"].map(at => line({ ...sample, at })),
    line({ ...sample, error: "failed" }), line({ ...sample, deferred: true }),
    line({ ...sample, stateWait: { ...sample.stateWait, error: "failed" } }),
    line({ ...sample, stateWait: { callSite: "state.schema", outcome: "success", pid: 7 } }),
    ...[0, -1, 1.5, "7"].map(pid => line({ ...sample, stateWait: { ...sample.stateWait, pid } })),
    line({ ...sample, stateWait: { ...sample.stateWait, attempts: -1 } }),
    line({ ...sample, stateWait: { ...sample.stateWait, maxSliceMs: -1 } }),
    line({ ...sample, stateWait: { ...sample.stateWait, processKind: "unknown" } }),
    " \n", "\n", line(sample) + "\n", line(sample).trimEnd() + " trailing error\n",
    line(sample) + line(waiting),
    ...[
      { ...waiting, stateWait: { ...waiting.stateWait, pid: 8 } },
      { ...waiting, stateWait: { ...waiting.stateWait, callSite: "state.other" } },
      { ...waiting, subject: "other" }, { ...waiting, operationId: "other" },
      { ...waiting, synchronous: true },
    ].map(value => line(value) + line(sample)),
  ]) expect(() => assertStateChildSuccess(0, stderr)).toThrow();
  for (const code of [1, null]) expect(() => assertStateChildSuccess(code, line(sample))).toThrow();
});

test("explicitly correlated async retries retain their identity across blocked call sites", () => {
  const operationId = "delivery-fixture";
  const sample = { site: "state-write-lock", durationMs: 75, synchronous: false, subject: "pipelines",
    role: "unowned", label: null, operationId, at: "2026-01-01T00:00:00.000Z",
    stateWait: { callSite: "state.lease.sqlite", reason: "sqlite", outcome: "waiting", pid: 7,
      attempts: 1, maxSliceMs: 50, backoffMs: 0, synchronousSleepMs: 0, release: null, processKind: "embedded" } };
  const completed = { ...sample, durationMs: 150, stateWait: {
    ...sample.stateWait, callSite: "state.transaction.pipelines", outcome: "success", attempts: 2,
  } };
  const line = (value: unknown) => `[blocking-wait] ${JSON.stringify(value)}\n`;
  const waiting = line(sample);
  const options = { correlatedOperationId: operationId };
  assertStateChildSuccess(0, waiting + line(completed), options);
  expect(() => assertStateChildSuccess(0, waiting + line(completed))).toThrow();
  for (const result of [null, { ...completed, operationId: "other" }, { ...completed, subject: "other" },
    { ...completed, stateWait: { ...completed.stateWait, pid: 8 } }, { ...completed, synchronous: true },
    { ...completed, stateWait: { ...completed.stateWait, outcome: "timeout" } }]) {
    expect(() => assertStateChildSuccess(0, waiting + (result ? line(result) : ""), options)).toThrow();
  }
});

test.each([
  ["real error", "Error: child write failed\n"],
  ["malformed diagnostic", "[blocking-wait] invalid json\n"],
])(
  "%s from a child fails even with a successful exit", async (_name, stderr) => {
    const child = Bun.spawn([process.execPath, "--eval", `process.stderr.write(${JSON.stringify(stderr)})`], {
      stdout: "pipe", stderr: "pipe",
    });
    const [code, output, error] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(code).toBe(0);
    expect(output).toBe("");
    expect(error).toBe(stderr);
    expect(() => assertStateChildSuccess(code, error)).toThrow();
  },
);

test("complete MCP timing diagnostics pass while malformed timing and mixed errors fail", () => {
  const timing = "[mcp slow] pid=7 role=unowned tool=list_tasks callerMs=0 httpMs=0 claimMs=0 bindingMs=2000 completionMs=0 serializationMs=0 serviceTotalMs=2000 replayMs=0";
  assertStateChildSuccess(0, timing + "\n");
  assertStateChildSuccess(0, timing + "\r\n");
  for (const stderr of [
    "[mcp slow] invalid\n", timing + " Error: failed\n", timing + "\nError: failed\n",
    timing.replace("pid=7", "pid=0"), timing.replace("pid=7", "pid=9007199254740992"),
    timing.replace("bindingMs=2000", "bindingMs=-1"), timing.replace("completionMs=0 ", ""),
    timing.replace("serviceTotalMs=2000", "serviceTotalMs=1999"),
  ]) expect(() => assertStateChildSuccess(0, stderr)).toThrow();
  expect(() => assertStateChildSuccess(1, timing)).toThrow();
});

test("a child emitting the service's real MCP timing format passes", async () => {
  const child = Bun.spawn([process.execPath, "--eval", `
    const { createMcpToolService, MemoryMcpReceiptStore, MCP_TOOL_NAMES } = await import(${JSON.stringify(path.join(import.meta.dir, "../mcp/server.ts"))});
    const bindings = Object.fromEntries(MCP_TOOL_NAMES.map(name => [name, async () => ({})]));
    let clock = 0;
    const realNow = performance.now;
    performance.now = () => clock;
    try {
      bindings.list_tasks = async () => { clock = 2100; return {}; };
      const service = createMcpToolService(bindings, new MemoryMcpReceiptStore(), { permit: () => ({ allowed: true }) });
      const result = await service.callTool("list_tasks", { clientRequestId: "fixture-timing" });
      if (!result.ok) throw new Error("fixture call failed");
    } finally { performance.now = realNow; }
  `], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(stdout).toBe("");
  expect(stderr.split("\n").filter(line => line.startsWith("[mcp slow] "))).toHaveLength(1);
  expect(stderr).toContain("[mcp slow] ");
  expect(stderr).toContain("serviceTotalMs=2100");
  assertStateChildSuccess(code, stderr);
});


test("complete registry wait diagnostics from the real recorder pass after a successful child exit", async () => {
  const child = Bun.spawn([process.execPath, "--eval", `
    const { recordBlockingWait, BLOCKING_WAIT_LOG_MS } = await import(${JSON.stringify(path.join(import.meta.dir, "../blockingWaits.ts"))});
    for (const site of ["registry-lock", "registry-revision-retry", "registry-lock-async"]) {
      recordBlockingWait({ site, durationMs: BLOCKING_WAIT_LOG_MS,
        synchronous: site !== "registry-lock-async", subject: "registry-fixture" });
    }
    process.stdout.write(JSON.stringify({ completedWrites: 1 }));
  `], { stdout: "pipe", stderr: "pipe" });
  const [code, output, errors] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(errors.split("\n").filter(Boolean)).toHaveLength(3);
  assertStateChildSuccess(code, errors);
  expect(JSON.parse(output)).toEqual({ completedWrites: 1 });
});

test("registry timing cannot conceal refusal, malformed records, unexpected output or failed exits", () => {
  const sample = { site: "registry-lock", callSite: "src/lib/agent/registry.sqliteChild.ts:1:1",
    durationMs: 250, synchronous: true, role: "unowned", subject: "registry-fixture",
    label: null, operationId: null, at: "2026-01-01T00:00:00.000Z" };
  const line = (value: unknown) => `[blocking-wait] ${JSON.stringify(value)}\n`;
  assertStateChildSuccess(0, line(sample));
  for (const value of [
    { ...sample, refused: true }, { ...sample, deferred: true }, { ...sample, error: "failed" },
    { ...sample, site: "snapshot-collect" }, { ...sample, durationMs: 249 },
    { ...sample, durationMs: -1 }, { ...sample, durationMs: "250" },
    { ...sample, callSite: "" }, { ...sample, callSite: null },
    { ...sample, at: "invalid" }, { ...sample, synchronous: "true" },
  ]) expect(() => assertStateChildSuccess(0, line(value))).toThrow();
  expect(() => assertStateChildSuccess(0, line(sample) + "unexpected warning\n")).toThrow();
  expect(() => assertStateChildSuccess(1, line(sample))).toThrow();
  expect(() => assertStateChildSuccess(null, line(sample))).toThrow();
});
