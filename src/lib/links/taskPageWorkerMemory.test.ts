import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-worker-memory-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
const { TaskPageWorker } = await import("./taskPageWorker");
const { captureProcessIdentity, processIdentityMayRun } = await import("@/lib/processIdentity");
const { signalFixtureIdentity } = await import("@/lib/testing/fixtureProcess");
const { privacyFailureOf } = await import("@/lib/memory/privacyFailure");
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const LESSON = "Keep the amber ledger readable for every later reader of the fixture";
roleMemoryCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "rule", id: "r_00000000000000aa", scope: "machine", rule: LESSON, why: "", state: "active", hints: [],
  source: { project: "worker-memory-fixture", pipelineId: "p", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "c" },
  createdAt: "2026-10-11T00:00:00.000Z", changedAt: "2026-10-11T00:00:00.000Z" }));
const filter = (worker: InstanceType<typeof TaskPageWorker>, index: number) => worker.privacy({ kind: "filter", value: `job ${index}: ${LESSON}` });
/** Every worker process is over a limit of one megabyte, at any age. */
const overLimit = { LLV_RESIDENT_WORKER_RSS_LIMIT_MB: "1", LLV_RESIDENT_WORKER_MEMORY_MIN_AGE_SEC: "0" };

test("a worker under its memory limit keeps serving from one process", async () => {
  const worker = new TaskPageWorker({ timeoutMs: 30_000 });
  try {
    for (let index = 0; index < 3; index++) expect((await filter(worker, index)).value).toBe(`job ${index}: [learned rule]`);
    expect(worker.starts).toBe(1);
    expect(worker.memoryRetirements).toBe(0);
  } finally { await worker.shutdown(); }
}, 60_000);

test("a worker over its memory limit is retired after its job, and jobs sent back to back are all answered", async () => {
  const worker = new TaskPageWorker({ timeoutMs: 30_000, env: overLimit });
  try {
    // Six jobs are queued at once: each next one is already waiting when the worker before it is retired.
    const answers = await Promise.all(Array.from({ length: 6 }, (_, index) => filter(worker, index)));
    expect(answers.map(answer => answer.value)).toEqual(Array.from({ length: 6 }, (_, index) => `job ${index}: [learned rule]`));
    expect(worker.starts).toBe(6);
    expect(worker.memoryRetirements).toBe(6);
    // A job sent the moment the last answer arrives still gets a fresh process and an answer.
    const first = filter(worker, 6);
    const second = first.then(() => filter(worker, 7));
    expect((await first).value).toBe("job 6: [learned rule]");
    expect((await second).value).toBe("job 7: [learned rule]");
    expect(worker.starts).toBe(8);
  } finally { await worker.shutdown(); }
}, 120_000);

test("a young worker is not retired for memory, so a steady size above the limit cannot restart it on every job", async () => {
  const worker = new TaskPageWorker({ timeoutMs: 30_000, env: { LLV_RESIDENT_WORKER_RSS_LIMIT_MB: "1" } });
  try {
    for (let index = 0; index < 3; index++) expect((await filter(worker, index)).value).toBe(`job ${index}: [learned rule]`);
    expect(worker.starts).toBe(1);
    expect(worker.memoryRetirements).toBe(0);
  } finally { await worker.shutdown(); }
}, 60_000);

test("a job that adds much resident memory is named in the journal by kind and size alone", async () => {
  const worker = new TaskPageWorker({ timeoutMs: 30_000, memoryStepBytes: Number.NEGATIVE_INFINITY });
  const log = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await filter(worker, 0);
    await filter(worker, 1);
    const lines = log.mock.calls.flat().filter(line => String(line).startsWith("[task-page-worker] memory step "));
    // The first job of a process is measured too, from the size the worker had when it took the job.
    expect(lines).toHaveLength(2);
    expect(lines.map(line => JSON.parse(String(line).slice("[task-page-worker] memory step ".length)))).toEqual([1, 2].map(served => ({ kind: "filter", addedBytes: expect.any(Number), rssBytes: expect.any(Number), served })));
    expect(lines.join("")).not.toContain("amber");
  } finally { log.mockRestore(); await worker.shutdown(); }
}, 60_000);

/** Kernel child list of one process, across every thread. */
const childPids = (pid: number) => fs.readdirSync(`/proc/${pid}/task`).flatMap(tid =>
  fs.readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number));

test.skipIf(process.platform !== "linux")("shutdown waits for a guardian stalled past the retirement bound and leaves no helper process running", async () => {
  const worker = new TaskPageWorker({ timeoutMs: 30_000 });
  let guardian: ReturnType<typeof captureProcessIdentity> | undefined;
  try {
    expect((await filter(worker, 0)).value).toBe("job 0: [learned rule]");
    const guardians = childPids(process.pid).filter(pid => {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      return argv.some(arg => arg.endsWith("helper-lease.mjs")) && argv.includes("task-export");
    });
    expect(guardians).toHaveLength(1);
    guardian = captureProcessIdentity(guardians[0]!);
    const helpers = childPids(guardian.pid).map(pid => captureProcessIdentity(pid));
    expect(helpers).toHaveLength(1);
    // A starved guardian cannot act on its lease yet. Hold it past the
    // five-second bound a job waits for retirement; shutdown must keep waiting.
    expect(signalFixtureIdentity(guardian, "SIGSTOP")).toBe(true);
    let outcome = "pending" as "pending" | "closed" | "refused";
    const stopping = worker.shutdown().then(() => { outcome = "closed"; }, () => { outcome = "refused"; });
    await Bun.sleep(5_500);
    expect(outcome).toBe("pending");
    expect([guardian, ...helpers].every(identity => processIdentityMayRun(identity))).toBe(true);
    expect(signalFixtureIdentity(guardian, "SIGCONT")).toBe(true);
    await stopping;
    expect(outcome).toBe("closed");
    // The guardian ended the worker's group before it closed.
    expect([guardian, ...helpers].filter(identity => processIdentityMayRun(identity))).toEqual([]);
  } finally {
    if (guardian) signalFixtureIdentity(guardian, "SIGCONT");
    await worker.shutdown();
  }
}, 60_000);

/** task-export guardians this test process started, by verified identity. */
const taskExportGuardians = () => childPids(process.pid).filter(pid => {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return argv.some(arg => arg.endsWith("helper-lease.mjs")) && argv.includes("task-export");
  } catch { return false; }
}).map(pid => captureProcessIdentity(pid));

test.skipIf(process.platform !== "linux")("a privacy request that arrives while the shared worker shuts down is refused and leaves no helper process behind", async () => {
  const { runPrivacyWork, shutdownTaskPageWorker } = await import("./taskPageWorker");
  const before = taskExportGuardians();
  const startedHere = () => taskExportGuardians().filter(identity => !before.some(known => known.pid === identity.pid));
  try {
    expect((await runPrivacyWork({ kind: "filter", value: `warm: ${LESSON}` })).value).toBe("warm: [learned rule]");
    expect(taskExportGuardians()).toHaveLength(before.length + 1);
    // A suite's teardown stops the shared worker while work it started is still
    // running. That work reaches the pool during the wait for the old guardian.
    const stopping = shutdownTaskPageWorker();
    const late = runPrivacyWork({ kind: "filter", value: `late: ${LESSON}` }).then(() => "answered", error => privacyFailureOf(error));
    await stopping;
    expect(await late).toBe("worker-shutdown");
    expect(startedHere()).toEqual([]);
  } finally {
    // Only on a regression: end the guardians this case started; each ends its worker's group.
    const leaked = startedHere();
    for (const identity of leaked) signalFixtureIdentity(identity, "SIGTERM");
    for (const deadline = Date.now() + 10_000; leaked.some(identity => processIdentityMayRun(identity)) && Date.now() < deadline;) await Bun.sleep(50);
    await shutdownTaskPageWorker();
  }
}, 60_000);
