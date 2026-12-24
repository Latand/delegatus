import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cpuAdmissionFile } from "@/lib/runtime/cpuAdmission";
import { maintenanceQueries, queuedRankQuery, readWorkQueue, readWorkQueueAsync, recentHistoryQuery, WORK_QUEUE_READ_BATCH_SIZE, WORK_RETENTION_MS, WorkQueueStore, workMutationReceipt, workQueueFile,
  type WorkActor, type WorkRequest } from "./store";

const now = Date.UTC(2026, 11, 8, 12);
const minute = 60_000;
const seat: WorkActor = { role: "seat", project: "alpha", conversationId: "conversation_seat" };
const legatus: WorkActor = { role: "legatus", project: null, conversationId: "conversation_legatus" };
const stage: WorkActor = { role: "stage", project: "alpha", conversationId: "conversation_stage" };
const operator: WorkActor = { role: "operator", project: null, conversationId: null };
const binding = { conversationId: "conversation_stage", attempt: 1, launchId: "launch_stage", capabilityDigest: "a".repeat(64), scopeUnit: "delegatus-agent-fixture.scope", scopeBoot: "boot-fixture" };
const id = (n: number) => "wq_" + n.toString(16).padStart(12, "0");
const allowed = () => true;
let directory: string;
let filename: string;
let store: WorkQueueStore;
let previousGateLockDir: string | undefined;

function request(n: number, patch: Partial<WorkRequest> = {}): WorkRequest {
  return { id: id(n), install: "install", project: "alpha", taskIds: ["task_alpha"], kind: "stage",
    pipelineId: "pipeline_alpha", stageId: "stage_" + n, manifestRef: "stage/work-queue/manifest.txt",
    manifestSha256: "a".repeat(64), manifestSummary: "Run the named tests", tree: null, estimateMs: 2 * minute,
    limitMs: 5 * minute, startWindowMs: 3 * minute, cpuSet: "16-19", workers: 4, priority: "normal",
    priorityReason: null, supersedes: null, ...patch };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "work-queue-store-"));
  previousGateLockDir = process.env.LLV_GATE_LOCK_DIR;
  // The publication comparator supplies one lock directory per file.
  process.env.LLV_GATE_LOCK_DIR = path.join(directory, "cpu-gate");
  filename = workQueueFile(directory);
  store = new WorkQueueStore(filename);
});
afterEach(() => {
  try { store.close(); }
  finally {
    if (previousGateLockDir === undefined) delete process.env.LLV_GATE_LOCK_DIR;
    else process.env.LLV_GATE_LOCK_DIR = previousGateLockDir;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("lives beside machine admission, reopens with WAL, binding, events and a receipt", () => {
  expect(filename).toBe(path.join(directory, "cpu-gate", "work-queue.sqlite"));
  expect(path.dirname(filename)).toBe(path.dirname(cpuAdmissionFile(directory)));
  expect(path.basename(filename)).toBe("work-queue.sqlite");
  expect(store.settings()).toMatchObject({ mode: "manual", enforcement: "off", unmanaged: "allow", concurrency: 1, revision: 0 });
  const queued = store.enqueue(request(1), seat, now);
  const amended = store.amend(queued.id, queued.revision, seat, now + 1, { estimateMs: minute, priority: "low" });
  expect(amended).toMatchObject({ priority: "low", estimateMs: minute, revision: 2 });
  const admitted = store.admit(amended.id, amended.revision, legatus, now + 2, { binding, reason: "Window open" });
  expect(admitted).toMatchObject({ status: "admitted", goAt: now + 2, goBy: legatus, admitBy: now + 2 + 3 * minute, ...binding });
  const running = store.start(admitted.id, admitted.revision, stage, now + 3, binding);
  expect(running).toMatchObject({ status: "running", startedAt: now + 3, endsBy: now + 3 + 5 * minute });
  const extended = store.extend(running.id, running.revision, legatus, now + 4, minute, "Keep the same run");
  expect(extended.endsBy).toBe(now + 3 + 6 * minute);
  expect(() => store.extend(extended.id, extended.revision, legatus, now + 5, minute, "Another extension")).toThrow("already used");
  const settled = store.release(extended.id, extended.revision, stage, now + 6, { exit: 0, summary: "Passed" });
  expect(settled).toMatchObject({ status: "settled", revision: 6, receipt: { exit: 0, by: "stage", releasedAt: now + 6, runs: [], summary: "Passed" } });
  store.close();
  store = new WorkQueueStore(filename);
  expect(store.get(queued.id, now + 7)).toEqual(settled);
  const raw = new Database(filename, { readonly: true });
  try {
    expect(raw.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(raw.query<{ transition: string }, []>("SELECT transition FROM work_events ORDER BY seq").all().map(row => row.transition))
      .toEqual(["requested", "amended", "admitted", "started", "extended", "settled"]);
  } finally { raw.close(); }
});

test("compare-and-set refuses a racing writer, illegal states and a second live stage", () => {
  const entry = store.enqueue(request(1), seat, now);
  const peer = new WorkQueueStore(filename);
  try {
    const seen = peer.get(entry.id, now)!;
    expect(() => store.enqueue(request(2, { stageId: entry.stageId }), seat, now)).toThrow("already has a live WORK entry");
    expect(() => peer.release(entry.id, 1, seat, now)).toThrow("entry is queued");
    store.admit(entry.id, entry.revision, legatus, now, {});
    expect(() => peer.refuse(seen.id, seen.revision, seat, now, { code: "withdrawn", text: "Withdraw" })).toThrow("changed");
    expect(() => peer.amend(seen.id, 2, seat, now, { limitMs: 1 })).toThrow("entry is admitted");
    expect(peer.get(entry.id, now)).toMatchObject({ status: "admitted", revision: 2 });
    const refused = peer.refuse(entry.id, 2, seat, now, { code: "withdrawn", text: "Withdraw" });
    expect(refused).toMatchObject({ status: "refused", revision: 3, reason: { code: "withdrawn" } });
    expect(() => peer.admit(entry.id, 3, legatus, now, {})).toThrow("entry is refused");
    expect(store.enqueue(request(2, { stageId: entry.stageId }), seat, now + 1).supersedes).toBe(entry.id);
  } finally { peer.close(); }
});

test("orders classes and FIFO, and reorders by the midpoint between neighbours", async () => {
  for (const [n, priority, offset] of [[1, "low", 1], [2, "normal", 2], [3, "normal", 6], [4, "normal", 6],
    [5, "operator-request", 7], [6, "incident", 8]] as const) store.enqueue(request(n, { priority }), seat, now + offset);
  const ordered = async () => (await store.read(now + 10)).queued.map(row => row.entry.id);
  expect(await ordered()).toEqual([6, 5, 2, 3, 4, 1].map(id));
  const moved = store.reorder(id(4), 1, legatus, now + 10, { before: id(3), reason: "Earlier dependency" }, allowed);
  expect(moved.rank).toBe(now + 4);
  expect(await ordered()).toEqual([6, 5, 2, 4, 3, 1].map(id));
  expect(() => store.reorder(id(4), 2, legatus, now + 10, { after: id(2), reason: "Foreign" }, () => false)).toThrow("neighbour");
  const promoted = store.reorder(id(1), 1, legatus, now + 10, { priority: "incident", after: id(6), reason: "Incident follow-up" }, allowed);
  expect(promoted.priority).toBe("incident");
  expect(await ordered()).toEqual([6, 1, 5, 2, 4, 3].map(id));
  expect(() => store.amend(id(2), 1, seat, now + 11, { priority: "incident" })).toThrow("only lower");
});

test("breaks equal timestamp ties at the requested adjacency", async () => {
  for (let n = 1; n <= 4; n++) store.enqueue(request(n), seat, now);
  store.reorder(id(4), 1, legatus, now, { before: id(2), reason: "Earlier dependency" }, allowed);
  expect((await store.read(now)).queued.map(row => row.entry.id)).toEqual([1, 4, 2, 3].map(id));
});

test("class changes preserve destination FIFO after rank compaction and neighbours still control explicit moves", async () => {
  for (const n of [1, 6, 2, 3, 4, 5]) store.enqueue(request(n, { priority: n === 3 || n === 6 ? "normal" : "low" }), seat, now);
  store.reorder(id(4), 1, legatus, now, { before: id(2), reason: "Earlier dependency" }, allowed);
  expect(store.get(id(1), now)?.rank).toBe(1);
  const ordered = async () => (await store.read(now)).queued.map(row => row.entry.id);
  expect(await ordered()).toEqual([6, 3, 1, 4, 2, 5].map(id));
  store.amend(id(3), 1, seat, now, { priority: "low" });
  expect(await ordered()).toEqual([6, 1, 4, 2, 3, 5].map(id));

  // An older arrival moving into the class also leaves the before-pair intact.
  store.reorder(id(6), 1, legatus, now, { priority: "low", reason: "Defer work" }, allowed);
  expect(await ordered()).toEqual([1, 6, 4, 2, 3, 5].map(id));
  store.reorder(id(5), 1, legatus, now, { after: id(2), reason: "Follow-up" }, allowed);
  store.enqueue(request(7), seat, now);
  store.amend(id(7), 1, seat, now, { priority: "low" });
  expect(await ordered()).toEqual([1, 6, 4, 2, 5, 3, 7].map(id));
});

test("computes position and ETA from the whole live order on one and two lanes", async () => {
  for (const n of [1, 2, 3, 4]) store.enqueue(request(n, n === 4 ? { project: "beta" } : {}), seat, now);
  store.admit(id(1), 1, legatus, now, {});
  store.start(id(1), 2, stage, now, binding);
  expect(() => store.admit(id(2), 1, legatus, now, {})).toThrow("no admission capacity");
  expect((await store.read(now, { projects: ["beta"] })).queued.map(({ position, etaStartAt, etaEndAt }) => ({ position, etaStartAt, etaEndAt })))
    .toEqual([{ position: 4, etaStartAt: now + 6 * minute, etaEndAt: now + 8 * minute }]);
  const settings = store.updateSettings(0, operator, now, { concurrency: 2 });
  expect(settings).toMatchObject({ concurrency: 2, changedBy: operator });
  expect(() => store.updateSettings(0, operator, now, { concurrency: 3 })).toThrow("changed");
  store.admit(id(2), 1, legatus, now, {});
  const two = (await store.read(now)).queued;
  expect(two[0]).toMatchObject({ position: 3, etaStartAt: now + 2 * minute, etaEndAt: now + 4 * minute });
  expect(two[1]).toMatchObject({ position: 4, etaStartAt: now + 4 * minute, etaEndAt: now + 6 * minute });
  expect(two[1]!.basis).toContain("waits for a go");
  store.updateSettings(settings.revision, operator, now, { mode: "auto" });
  expect((await store.read(now)).queued[0]!.basis).toContain("configured concurrency");
});

test("queue limits apply after filtering and late scoped rows retain their machine position", async () => {
  for (let n = 1; n <= 52; n++) store.enqueue(request(n, { project: n < 52 ? "alpha" : "beta" }), seat, now);
  expect((await store.read(now)).queued).toHaveLength(50);
  expect((await store.read(now, { projects: ["beta"] })).queued[0]).toMatchObject({ position: 52, etaStartAt: now + 102 * minute });
  expect((await store.read(now, { entryId: id(52) })).queued[0]!.entry.id).toBe(id(52));
});

test("a deep read pages the rank index, yields between pages and retains its two-lane snapshot", async () => {
  const tail = WORK_QUEUE_READ_BATCH_SIZE * 24 + 1;
  const queued = store.enqueue(request(1), seat, now);
  store.updateSettings(0, operator, now, { concurrency: 2 });
  const raw = new Database(filename);
  try {
    raw.query(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO work_entries(id,seq,install,project,task_ids,kind,pipeline_id,stage_id,manifest_ref,manifest_sha256,
        manifest_summary,estimate_ms,limit_ms,start_window_ms,priority,rank,requested_at,requested_by,status,revision,updated_at)
      SELECT printf('wq_%012x',i),i,install,project,task_ids,kind,pipeline_id,'stage_'||i,manifest_ref,manifest_sha256,
        manifest_summary,estimate_ms,limit_ms,start_window_ms,priority,rank,requested_at,requested_by,status,revision,updated_at
      FROM n CROSS JOIN work_entries WHERE id=?`).run(tail, queued.id);
    for (const resume of [false, true]) {
      const entries = raw.query<{ detail: string }, Record<string, string | number>>("EXPLAIN QUERY PLAN " + queuedRankQuery(resume, " AND id=$entryId"))
        .all({ $priority: "normal", $entryId: id(tail), ...(resume && { $rank: now, $seq: 128 }) });
      expect(entries.some(row => row.detail.includes("SEARCH") && row.detail.includes("work_entries_queued_rank"))).toBe(true);
      expect(entries.some(row => row.detail.includes("TEMP B-TREE"))).toBe(false);
    }
    const read = (entryId: string) => readWorkQueueAsync(async reader => {
      const snapshot = await reader!.read(now, { entryId });
      return { ...snapshot.queued[0], priorityBy: snapshot.priorityActors.get(entryId) };
    }, filename);
    expect(await read(id(1))).toMatchObject({ position: 1, etaStartAt: now, etaEndAt: now + 2 * minute, priorityBy: seat });
    const tailRead = read(id(tail));
    const otherTurn = new Promise<void>(resolve => setImmediate(resolve)).then(() => {
      store.amend(queued.id, 1, seat, now, { estimateMs: 6 * minute, limitMs: 6 * minute });
      store.reorder(id(tail), 1, legatus, now, { priority: "incident", reason: "Incident follow-up" }, allowed);
    });
    const first = await Promise.race([tailRead.then(() => "queue"), otherTurn.then(() => "event loop")]);
    const [snapshot] = await Promise.all([tailRead, otherTurn]);
    expect(first).toBe("event loop");
    const etaStartAt = now + (tail - 1) * minute;
    expect(snapshot).toMatchObject({ entry: { priority: "normal", revision: 1 }, priorityBy: seat,
      position: tail, etaStartAt, etaEndAt: etaStartAt + 2 * minute });
    expect(await read(id(tail))).toMatchObject({ entry: { priority: "incident", revision: 2 }, priorityBy: legatus,
      position: 1, etaStartAt: now, etaEndAt: now + 2 * minute });
  } finally { raw.close(); }
});

test("sparse recent history pages each index and merges stored and projected finishes by time and sequence", async () => {
  const end = now + 10 * minute;
  for (const n of [1, 2, 3]) store.enqueue(request(n, { project: "beta" }), seat, now);
  store.admit(id(1), 1, legatus, now, {});
  store.admit(id(2), 1, legatus, now + 3 * minute, {});
  store.start(id(2), 2, stage, now + 3 * minute, binding);
  store.cancel(id(3), 1, legatus, now + 8 * minute, "Finished separately");
  const raw = new Database(filename);
  try {
    raw.query(`WITH RECURSIVE n(i) AS (SELECT 10 UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO work_entries(id,seq,install,project,task_ids,kind,pipeline_id,stage_id,manifest_ref,manifest_sha256,
        manifest_summary,estimate_ms,limit_ms,start_window_ms,priority,rank,requested_at,requested_by,status,revision,updated_at,admit_by,ends_by)
      SELECT printf('wq_%012x',i),i,install,'alpha',task_ids,kind,pipeline_id,'stage_'||i,manifest_ref,manifest_sha256,
        manifest_summary,estimate_ms,limit_ms,start_window_ms,priority,rank,requested_at,requested_by,
        CASE i%3 WHEN 0 THEN 'refused' WHEN 1 THEN 'admitted' ELSE 'running' END,revision,?2,?2,?2
      FROM n CROSS JOIN work_entries WHERE id=?3`).run(WORK_QUEUE_READ_BATCH_SIZE * 24, end - minute, id(3));
    const streams = { finished: "work_entries_finished", admitted: "work_entries_admit_deadline", running: "work_entries_run_deadline" } as const;
    for (const kind of Object.keys(streams) as (keyof typeof streams)[]) {
      for (const resume of [false, true]) {
        const plan = raw.query<{ detail: string }, Record<string, string | number>>(
          "EXPLAIN QUERY PLAN " + recentHistoryQuery(kind, resume, " AND project=$project"))
          .all({ $project: "beta", ...(resume ? { $at: end, $seq: 500 } : kind === "finished" ? {} : { $now: end }) });
        expect(plan.some(row => row.detail.includes(streams[kind]) && (!resume || row.detail.includes("SEARCH")))).toBe(true);
        expect(plan.some(row => row.detail.includes("TEMP B-TREE"))).toBe(false);
      }
    }
    const read = (limit: number) => readWorkQueueAsync(reader => reader!.read(end, { projects: ["beta"] }, limit), filename);
    const pending = read(3);
    const turn = new Promise<string>(resolve => setImmediate(() => resolve("event loop")));
    expect(await Promise.race([pending.then(() => "queue"), turn])).toBe("event loop");
    const result = await pending;
    expect(result.settled.map(({ id, status }) => [id, status])).toEqual([[id(3), "refused"], [id(2), "expired"], [id(1), "expired"]]);
    expect((await read(1)).settled.map(entry => entry.id)).toEqual([id(3)]);
  } finally { raw.close(); }
});

test("expiry changes the read at each deadline and maintenance persists it once", async () => {
  store.enqueue(request(1), seat, now);
  store.enqueue(request(2), seat, now);
  store.admit(id(1), 1, legatus, now, {});
  expect(readWorkQueue(db => db?.get(id(1), now + 3 * minute - 1), filename)?.status).toBe("admitted");
  expect(readWorkQueue(db => db?.get(id(1), now + 3 * minute), filename)).toMatchObject({
    status: "expired", revision: 2, reason: { code: "start-window" },
  });
  const admitted = store.admit(id(2), 1, legatus, now + 3 * minute, {});
  const running = store.start(id(2), admitted.revision, stage, now + 3 * minute, binding);
  expect(store.get(id(2), running.endsBy!)).toMatchObject({ status: "expired", reason: { code: "hard-limit" } });
  expect((await store.read(running.endsBy!, {}, 20)).settled.map(entry => entry.id)).toEqual([id(2), id(1)]);
  expect(() => store.release(id(2), 3, stage, running.endsBy!)).toThrow("has expired");
  expect(store.maintain(running.endsBy!, 1)).toEqual({ expired: 1, settled: 0, removed: 0 });
  expect(store.maintain(running.endsBy!)).toEqual({ expired: 1, settled: 0, removed: 0 });
  expect(store.maintain(running.endsBy!)).toEqual({ expired: 0, settled: 0, removed: 0 });
  expect(store.get(id(1), running.endsBy!)?.revision).toBe(3);
  expect(store.get(id(2), running.endsBy!)?.revision).toBe(4);
});

test("recent history has the same deadline and tie order before and after persisting expiry", async () => {
  for (const n of [1, 2, 3]) store.enqueue(request(n), seat, now);
  const first = store.admit(id(1), 1, operator, now, { force: true });
  const second = store.admit(id(2), 1, operator, now, { force: true });
  store.admit(id(3), 1, operator, now, { force: true });
  store.start(id(3), 2, stage, now, binding);
  const deadline = first.admitBy!;
  store.release(id(3), 3, stage, deadline + 1);
  const observedAt = deadline + minute;
  const read = async (count: number) => (await store.read(observedAt, {}, count)).settled
    .map(entry => [entry.id, entry.updatedAt, entry.receipt?.releasedAt]);
  const expected = [[id(3), deadline + 1, deadline + 1], [second.id, deadline, deadline], [first.id, deadline, deadline]];
  expect(await read(3)).toEqual(expected);
  expect(await read(1)).toEqual(expected.slice(0, 1));
  expect(store.maintain(observedAt).expired).toBe(2);
  expect(await read(3)).toEqual(expected);
  expect(await read(1)).toEqual(expected.slice(0, 1));
});

test("maintenance seeks bounded candidates and visits released cancellations past a full live page", () => {
  const entry = store.enqueue(request(1), seat, now);
  store.admit(entry.id, 1, legatus, now, {});
  store.start(entry.id, 2, stage, now, binding);
  const raw = new Database(filename);
  try {
    const last = 12_500;
    const released = last + 1;
    raw.exec(`WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<=${last})
      INSERT INTO work_entries(id,seq,install,project,task_ids,kind,pipeline_id,stage_id,manifest_ref,manifest_sha256,
        manifest_summary,estimate_ms,limit_ms,start_window_ms,priority,rank,requested_at,requested_by,status,revision,updated_at,ends_by,reason)
      SELECT printf('wq_%012x',i),i,install,project,task_ids,kind,pipeline_id,'stage_'||i,manifest_ref,manifest_sha256,
        manifest_summary,estimate_ms,limit_ms,start_window_ms,priority,rank,requested_at,requested_by,
        'running',revision,updated_at,ends_by,CASE WHEN i>=${last - 49} THEN '{"code":"cancelled","text":"Finish the owned run"}' END
      FROM n CROSS JOIN work_entries WHERE seq=1`);
    raw.query(`INSERT INTO work_runs(entry,ticket,owner,caller,command_digest,bound_at,deadline_at)
      SELECT id,id,'{}','{}','digest',updated_at,ends_by FROM work_entries WHERE seq BETWEEN ? AND ?`).run(last - 49, last);
    raw.query("INSERT INTO work_events(entry,at,actor,transition,detail) VALUES (?,?,?,?,?)")
      .run(id(released), now, JSON.stringify(legatus), "cancelled", "{}");
    const plans = [
      [maintenanceQueries.admitted, "work_entries_admit_deadline", [now, 50]],
      [maintenanceQueries.running, "work_entries_run_deadline", [now, 50]],
      [maintenanceQueries.cancelled, "work_entries_cancelled", [0, 50]],
      [maintenanceQueries.targets, "work_entries_pending_target", ["install", 0, 50]],
    ] as const;
    for (const [query, index, bindings] of plans) {
      const plan = raw.query<{ detail: string }, (string | number)[]>("EXPLAIN QUERY PLAN " + query).all(...bindings);
      expect(plan.some(row => row.detail.includes("SEARCH") && row.detail.includes(index))).toBe(true);
      expect(plan.some(row => row.detail.includes("TEMP B-TREE"))).toBe(false);
    }
    const cursor = { cancelledAfter: 0 };
    expect(store.maintain(now + 1, 50, cursor)).toEqual({ expired: 0, settled: 0, removed: 0 });
    expect(cursor.cancelledAfter).toBe(last);
    expect(store.maintain(now + 2, 50, cursor)).toEqual({ expired: 0, settled: 1, removed: 0 });
    expect(store.get(id(released), now + 2)).toMatchObject({ status: "settled", receipt: { by: "legatus" } });
    expect(store.get(id(last), now + 2)).toMatchObject({ status: "running" });
    expect(cursor.cancelledAfter).toBe(0);
  } finally { raw.close(); }
});

test("enforces binding uniqueness, cancellation and receipt attribution", () => {
  store.enqueue(request(1), seat, now);
  store.enqueue(request(2), seat, now);
  store.admit(id(1), 1, legatus, now, { binding });
  expect(() => store.admit(id(2), 1, operator, now, { binding, force: true })).toThrow("already has a live WORK entry");
  expect(() => store.start(id(1), 2, stage, now, { ...binding, conversationId: "conversation_foreign" })).toThrow("bound to another launch");
  expect(() => store.start(id(1), 2, stage, now, { ...binding, attempt: 2 })).toThrow("bound to another launch");
  // The same attempt resumed after the go: the start records its current launch.
  const resumed = { ...binding, launchId: "launch_resumed", capabilityDigest: "b".repeat(64), scopeUnit: "delegatus-agent-resumed.scope" };
  expect(store.start(id(1), 2, stage, now, resumed)).toMatchObject({ status: "running", ...resumed });
  expect(() => store.admit(id(2), 1, operator, now, { binding, force: true })).toThrow("already has a live WORK entry");
  expect(() => store.release(id(1), 3, stage, now, { runIds: ["missing"] })).toThrow("not bound");
  const raw = new Database(filename);
  try {
    raw.query("INSERT INTO work_runs(entry,ticket,owner,caller,run_id,log,command_digest,bound_at,deadline_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id(1), "ticket", "{}", "{}", "run-one", "checks/run.log", "digest", now, now + minute);
    const cancelled = store.cancel(id(1), 3, legatus, now + 1, "Cancel pending runs");
    expect(cancelled).toMatchObject({ status: "running", reason: { code: "cancelled" } });
    expect(() => store.release(id(1), 4, legatus, now + 2)).toThrow("live run");
    raw.query("UPDATE work_runs SET exit=19, released_at=? WHERE ticket='ticket'").run(now + 2);
    expect(store.maintain(now + 3)).toEqual({ expired: 0, settled: 1, removed: 0 });
    expect(store.get(id(1), now + 3)).toMatchObject({
      status: "settled", receipt: { exit: 19, by: "legatus", runs: [{ runId: "run-one", exit: 19, releasedAt: now + 2 }] },
    });
    expect(store.cancel(id(2), 1, legatus, now + 4, "Cancel queued work")).toMatchObject({ status: "refused", reason: { code: "cancelled" } });
    expect(store.maintain(now + WORK_RETENTION_MS + 4, 1)).toEqual({ expired: 0, settled: 0, removed: 1 });
    expect(raw.query("SELECT COUNT(*) AS n FROM work_runs").get()).toEqual({ n: 0 });
    expect(raw.query("SELECT COUNT(*) AS n FROM work_events WHERE entry=?").get(id(1))).toEqual({ n: 0 });
    expect(store.get(id(2), now + WORK_RETENTION_MS + 4)?.status).toBe("refused");
  } finally { raw.close(); }
});

test("the event transaction deduplicates a retry across a process reopen", async () => {
  const operation = { key: "enqueue-request", digest: "request-arguments" };
  const result = store.perform(operation, () => workMutationReceipt(store.enqueue(request(1), seat, now)), () => {});
  store.close();
  store = new WorkQueueStore(filename);
  expect(store.perform(operation, () => { throw new Error("repeated writer"); }, () => {})).toEqual(result);
  expect(() => store.perform({ ...operation, digest: "changed-arguments" }, () => result, () => {})).toThrow("another operation");
  expect((await store.read(now)).queued).toHaveLength(1);
});
