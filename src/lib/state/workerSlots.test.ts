import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { rememberWorkerWait, workerWait, workerCandidatesSql, acquireWorker, activeWorkers, releaseWorker, workerGrant, workerOccupancy, type WorkerRequest } from "./workerSlots";
import { isWorkerGrant, isWorkerHold } from "./workerPolicy";
import { effectiveWorkerLimit, setProjectWorkerLimit } from "@/lib/operator/workerLimit";
import { directoryProjectId, localRepositoryProjectId } from "@/lib/projects/identity";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { projectWorkerCounts } from "@/lib/orchestrator/workerCount";
import { sharedStateReadonlyDatabase } from "./sqliteStateStore";

const original = process.env.LLV_STATE_DIR;
const actor = { kind: "operator", via: "test" } as const;
const project = "orchard";
const lane: WorkerRequest = { owner: "lane", project, kind: "local", generation: "design", readOnly: true,
  now: "2026-07-01T10:00:00.000Z" };
const helper: WorkerRequest = { ...lane, owner: "agent", generation: "prepare", kind: "helper", readOnly: false };
let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "worker-"));
  process.env.LLV_STATE_DIR = directory;
  setProjectWorkerLimit(project, 1, actor, null);
});
afterEach(() => {
  if (original === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = original;
  fs.rmSync(directory, { recursive: true, force: true });
});

for (const [first, second] of [[lane, helper], [helper, lane], [{ ...lane, kind: "cloud" as const }, helper],
  [helper, { ...helper, owner: "assistant" }], [lane, { ...lane, owner: "review" }]] as const) {
  test(`${first.kind} holds the final slot against ${second.kind}, including recovery and late release`, async () => {
    const { grant } = await acquireWorker({ ...first, dispatch: true });
    expect(grant).toMatchObject({ before: 0, after: 1, limit: 1, source: "project", delta: 1, readOnlyStages: Number(first.readOnly) });
    expect(isWorkerGrant(grant)).toBe(true);
    expect(await acquireWorker(first)).toEqual({ grant: grant! });
    expect((await acquireWorker({ ...first, generation: "successor" })).hold?.reason).toBe("predecessor");
    for (const ms of [119999, 120000, 120001, 3600000]) {
      const result = await acquireWorker({ ...second, now: new Date(Date.parse(lane.now!) + ms).toISOString() });
      expect(isWorkerHold(result.hold)).toBe(true);
      expect(result.hold).toMatchObject({ running: 1, limit: 1, reason: "capacity" });
      expect(result.grant).toBeUndefined();
      expect(projectWorkerCounts().byProject.get(project)).toBe(1);
    }
    expect(await releaseWorker(grant!.id, "unstarted")).toBe(false);
    expect(await releaseWorker(grant!.id, "verified-exit")).toBe(true);
    const next = await acquireWorker(second);
    expect(next.grant).toMatchObject({ before: 0, after: 1 });
    expect(await releaseWorker(grant!.id, "verified-exit")).toBe(false);
    expect((await acquireWorker({ ...first, expected: grant!.id })).hold?.reason).toBe("predecessor");
    expect(workerGrant(grant!.id)).toEqual(grant);
    expect(workerOccupancy().machine).toBe(1);
  });
}

test("a successor takes over an abandoned predecessor's slot in one write and never a slot it does not name", async () => {
  const cloud: WorkerRequest = { ...lane, kind: "cloud", generation: "review-1", readOnly: false, dispatch: true };
  const { grant: abandoned } = await acquireWorker(cloud);
  const successor: WorkerRequest = { ...lane, generation: "review-2", readOnly: false, origin: "retry" };
  expect((await acquireWorker(successor)).hold?.reason).toBe("predecessor");
  expect((await acquireWorker({ ...successor, supersedes: "another-grant" })).hold?.reason).toBe("predecessor");
  // A peer may never take over another owner's row.
  expect((await acquireWorker({ ...helper, supersedes: abandoned!.id })).hold?.reason).toBe("capacity");
  const { grant } = await acquireWorker({ ...successor, supersedes: abandoned!.id });
  expect(grant).toMatchObject({ replaces: abandoned!.id, before: 0, after: 1, limit: 1, origin: "retry", kind: "local" });
  expect(isWorkerGrant(grant)).toBe(true);
  expect(activeWorkers().map(row => row.grant_id)).toEqual([grant!.id]);
  expect(projectWorkerCounts().byProject.get(project)).toBe(1);
  // A replay of the same takeover reads the same grant, and the predecessor's
  // late settlement releases nothing it no longer holds.
  expect(await acquireWorker({ ...successor, supersedes: abandoned!.id })).toEqual({ grant: grant! });
  expect(await releaseWorker(abandoned!.id, "verified-exit")).toBe(false);
  expect(workerGrant(abandoned!.id)).toEqual(abandoned);
  expect((await acquireWorker(helper)).hold?.reason).toBe("capacity");
});

test("a takeover the limit no longer admits keeps the abandoned predecessor counted", async () => {
  setProjectWorkerLimit(project, 2, actor, null);
  const { grant: abandoned } = await acquireWorker({ ...lane, kind: "cloud", generation: "review-1", dispatch: true });
  expect((await acquireWorker({ ...helper, dispatch: true })).grant).toBeDefined();
  setProjectWorkerLimit(project, 1, actor, null);
  const result = await acquireWorker({ ...lane, generation: "review-2", supersedes: abandoned!.id });
  expect(result.hold).toMatchObject({ reason: "capacity", running: 2, limit: 1 });
  expect(activeWorkers().map(row => row.grant_id)).toContain(abandoned!.id);
  expect(projectWorkerCounts().byProject.get(project)).toBe(2);
});

test("a cold process and a peer contend for one grant and a restarted caller observes the winner", async () => {
  const seed = await acquireWorker({ ...lane, owner: "seed", project: "elsewhere" });
  expect(seed.grant).toBeDefined();
  const script = `import {acquireWorker} from "./src/lib/state/workerSlots";
    const result = await acquireWorker(JSON.parse(process.env.INPUT));
    console.log(JSON.stringify(result));`;
  const run = async (input: WorkerRequest) => {
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, INPUT: JSON.stringify(input) }, stdout: "pipe", stderr: "pipe",
    });
    const [exit, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exit) throw new Error(error);
    return JSON.parse(out.trim());
  };
  const observations = await Promise.allSettled([run(lane), run(helper)]);
  const results = observations.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  const granted = results.findIndex(item => item.grant);
  expect(results.filter(item => item.grant)).toHaveLength(1);
  expect(results[1 - granted].hold.reason).toBe("capacity");
  expect(await run(granted ? helper : lane)).toEqual(results[granted]);
  expect(workerOccupancy().machine).toBe(2);
}, 30000);

test("directory succession joins occupancy and the override before alias persistence", async () => {
  const cwd = fs.mkdtempSync(path.join(directory, "checkout-"));
  const old = directoryProjectId(cwd);
  setProjectWorkerLimit(old, 1, actor, null);
  const started = await acquireWorker({ ...lane, project: old, directory: cwd });
  expect(started.grant).toBeDefined();
  const git = Bun.spawnSync(["git", "init", "-q", cwd]);
  expect(git.exitCode).toBe(0);
  const key = localRepositoryProjectId(cwd)!;
  expect(workerOccupancy().byProject.get(key)).toBe(1);
  expect(effectiveWorkerLimit(key).value).toBe(1);
  expect((await acquireWorker({ ...helper, project: key, directory: cwd })).hold?.limit).toBe(1);
});

test("merging occupied projects withdraws only the undispatched reservation and preserves grant history", async () => {
  const first = await acquireWorker({ ...lane, dispatch: true });
  const other = { ...helper, project: "garden" };
  const pending = await acquireWorker(other);
  expect(pending.grant?.before).toBe(0);
  expect(persistProjectAliases([{ source: project, target: other.project, displayName: "Garden" }])).toBe(true);
  expect(projectWorkerCounts().byProject.get(other.project)).toBe(2);
  expect((await acquireWorker(lane)).grant).toEqual(first.grant);
  expect((await acquireWorker({ ...other, expected: pending.grant!.id, dispatch: true })).hold)
    .toMatchObject({ running: 1, limit: 1, reason: "capacity" });
  expect(await releaseWorker(first.grant!.id, "verified-exit")).toBe(true);
  expect((await acquireWorker({ ...other, expected: pending.grant!.id, dispatch: true })).hold?.reason).toBe("predecessor");
  const next = await acquireWorker({ ...other, dispatch: true });
  expect(next.grant).toMatchObject({ before: 0, after: 1, limit: 1, source: "project" });
  expect(next.grant!.id).not.toBe(pending.grant!.id);
  expect(workerGrant(pending.grant!.id)).toEqual(pending.grant!);
});

test("reducing a limit withdraws a pending permit, unreadable settings never grant", async () => {
  setProjectWorkerLimit(project, 2, actor, null);
  await acquireWorker({ ...lane, dispatch: true });
  const { grant } = await acquireWorker(helper);
  expect(grant).toMatchObject({ stages: 1, helpers: 1, retained: 1, before: 1, after: 2 });
  setProjectWorkerLimit(project, 1, actor, null);
  expect((await acquireWorker({ ...helper, dispatch: true, expected: grant!.id })).hold?.reason).toBe("capacity");
  expect(activeWorkers()).toHaveLength(1);
  fs.writeFileSync(path.join(directory, "worker-limit.json"), "{");
  expect((await acquireWorker(helper)).hold?.reason).toBe("unavailable");
  const db = sharedStateReadonlyDatabase(path.join(directory, "state.sqlite"));
  expect(JSON.stringify(db.query("EXPLAIN QUERY PLAN SELECT count(*) FROM worker_active WHERE project=?").all(project))).toContain("worker_project");
});

test("the active-owner query uses indexed keys independently of registry history", async () => {
  const started = await acquireWorker(lane);
  expect(started.grant).toBeDefined();
  const db = new Database(path.join(directory, "state.sqlite"));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS registry_rows (collection TEXT NOT NULL, row_key TEXT NOT NULL,
      value_json TEXT NOT NULL, row_order INTEGER NOT NULL, PRIMARY KEY(collection, row_key));
      WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<50000)
      INSERT INTO registry_rows SELECT 'entries','old-'||n,'{"status":"dead"}',n FROM seq;
      INSERT INTO registry_rows SELECT 'receipts',row_key,json_object('launchId',row_key,'state','completed'),row_order
        FROM registry_rows WHERE collection='entries' AND row_order<=40000`);
    expect(db.query("SELECT count(*) AS n FROM registry_rows WHERE collection='receipts'").get()).toEqual({ n: 40000 });
    const plan = db.query("EXPLAIN QUERY PLAN " + workerCandidatesSql)
      .all(JSON.stringify([project]), "new", null, null) as { detail: string }[];
    expect(plan.filter(step => step.detail.startsWith("SEARCH worker_active"))).toHaveLength(4);
    expect(plan.some(step => step.detail.includes("worker_project"))).toBe(true);
    expect(plan.some(step => /registry_rows|state_rows|SCAN worker_active/.test(step.detail))).toBe(false);
    const holders: string[] = [];
    for (let n = 0; n < 64; n++) {
      const cwd = path.join(directory, "active-" + n);
      fs.mkdirSync(cwd);
      const result = await acquireWorker({ ...helper, project: directoryProjectId(cwd), directory: cwd,
        owner: "holder-" + n, dispatch: true });
      holders.push(result.grant!.id);
    }
    for (let round = 0; round < 2; round++) {
      let ticks = 0;
      const prefixes: number[] = [], pauses: number[] = [], elapsed: number[] = [];
      for (let n = 0; n <= 32; n++) {
        let longest = 0, last = performance.now();
        const sample = () => {
          const now = performance.now();
          longest = Math.max(longest, now - last);
          last = now;
          ticks++;
        };
        // Include all later turns up to settlement, excluding release.
        const heartbeat = setInterval(sample, 1);
        const start = last = performance.now();
        const pending = acquireWorker({ ...helper, project: "probe", generation: String(n) });
        const prefix = performance.now() - start;
        const result = await pending;
        clearInterval(heartbeat);
        sample();
        if (n) {
          prefixes.push(prefix);
          pauses.push(longest);
          elapsed.push(last - start);
        }
        expect(result.grant?.after).toBe(1);
        expect(await releaseWorker(result.grant!.id, "unstarted")).toBeTrue();
      }
      expect(ticks).toBeGreaterThan(33);
      const stats = (times: number[]) => ({ median: times.sort((a, b) => a - b)[16], max: times.at(-1),
        over20: times.filter(ms => ms > 20).length });
      console.log("reservation measurement", JSON.stringify({ round, receipts: 40000, paths: holders.length, samples: pauses.length,
        prefix: stats(prefixes), pause: stats(pauses), elapsed: stats(elapsed), load: os.loadavg() }));
    }
    for (const id of holders) await releaseWorker(id, "verified-exit");
    expect((await acquireWorker(helper)).hold?.running).toBe(1);
    expect((await acquireWorker({ ...helper, project: "other" })).grant?.before).toBe(0);
    setProjectWorkerLimit(project, 2, actor, null);
    expect((await acquireWorker({ ...helper, owner: "other-helper" })).grant?.before).toBe(1);
    expect(projectWorkerCounts().machine).toBe(3);
  } finally { db.close(); }
});

test("revoked controller authority cannot commit a queued reservation after the writer unlocks", async () => {
  const { OperationLease } = await import("@/lib/operationLease");
  const warm = await acquireWorker({ ...lane, project: "elsewhere" });
  const db = new Database(path.join(directory, "state.sqlite"));
  const lease = new OperationLease();
  try {
    db.exec("BEGIN IMMEDIATE");
    const pending = lease.run(() => acquireWorker(helper));
    await new Promise(resolve => setImmediate(resolve));
    lease.expire();
    expect((await pending).hold?.reason).toBe("unavailable");
  } finally {
    db.exec("ROLLBACK");
    db.close();
  }
  expect(await releaseWorker(warm.grant!.id, "unstarted")).toBeTrue();
  expect((await acquireWorker(lane)).grant?.before).toBe(0);
  expect(activeWorkers().map(row => row.owner)).toEqual([lane.owner]);
});

for (const failure of ["missing", "crashed"]) {
  test(`a ${failure} reservation thread on first use persists the hold and retries in process`, async () => {
    const cwd = process.cwd();
    const source = path.join(directory, "src/lib/state");
    fs.mkdirSync(source, { recursive: true });
    if (failure === "crashed") fs.writeFileSync(path.join(source, "reservation.worker.ts"), 'throw new Error("fixture crash")');
    try {
      process.chdir(directory);
      const { hold } = await acquireWorker(helper);
      expect(hold?.reason).toBe("unavailable");
      await rememberWorkerWait(helper.owner, helper.generation, hold);
      expect(workerWait(helper.owner, helper.generation)).toEqual(hold);
      expect(activeWorkers()).toHaveLength(0);
    } finally { process.chdir(cwd); }
    expect((await acquireWorker(helper)).grant).toMatchObject({ before: 0, after: 1 });
    expect((await acquireWorker(lane)).hold?.reason).toBe("capacity");
    await rememberWorkerWait(helper.owner, helper.generation);
    expect(workerWait(helper.owner, helper.generation)).toBeUndefined();
  });
}
