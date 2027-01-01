import { afterEach, expect, spyOn, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { taskBoardStatus } from "@/lib/tasks/boardStatus";
import { taskRevision } from "@/lib/tasks/revision";
import type { TaskWithRevision } from "@/lib/tasks/revision";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { deleteTask, patchTask, createTask } from "@/lib/tasks/commands";
import { loadTasks, loadTasksForList, loadTasksFile, mutateTasksFile, mutateTasks, mutateLinkedTasks, taskFeedSource, mutateTaskPrototypeRound } from "@/lib/tasks/store";
import { BOARD_TASKS_PER_PROJECT_LIMIT } from "@/lib/tasks/commands";
import { countBoardTasks, DONE_TASK_BOARD_RETENTION_MS } from "@/lib/tasks/boardVisibility";
import { type BoardTask } from "@/lib/tasks/types";
import { initializeStateCollections, readStateCollectionRevision, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { HOT_STATE_BACKEND, HOT_STATE_RELEASE_REVISION_ENV, hotStateSqliteWriterReady, publishHotStateAuthority } from "@/lib/state/hotStateAuthority";
import { noteStateCommit, setStateFreeBytesProbeForTests, stateWriteHealth } from "@/lib/state/diskFull";
import { readSeatTickState, writeSeatTickState } from "@/lib/monitor/seatTickState";
import { buildPipeline, findPipelineRecord, savePipelines, withPipelineMutation } from "@/lib/pipelines/store";

import { projectTaskPipelineIds } from "@/lib/pipelines/taskBinding";
import { TaskExchange } from "./taskExchange";
import { shutdownTaskPageWorker } from "./taskPageWorker";
import { serveTasks } from "./taskServe";
import { writeGrants, type Grant } from "./state";
import { updateRemoteProjects, writeTaskCursor } from "./boardLinks";
import { linkedContext, runsElsewhere } from "./linked";
import { installPrefix, nextStamp, STAMP_PATTERN } from "./stamp";
import { applyTaskRows, resetRowBudgetsForTests } from "./taskApply";
import { readLogPage, readScanPage, PAGE_BYTES } from "./taskFeed";
import { encodeTask, decodeWireRow, MAX_WIRE_ROW_BYTES, type WireRow, type WireTask } from "./taskWire";
import { tombstoneCollection } from "./tombstones";
import { prototypeReviewReplica } from "@/lib/prototypeReview/model";
import { readPrototypeReviews, withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";

const remote = "code.example.test/acme/widget";
const key = projectIdentityFromRemote(`https://${remote}`, "/")!.project;
const SELF = ["0a0a0a0a", "1111", "4111", "8111", "111111111111"].join("-");
const PEER = ["0b0b0b0b", "2222", "4222", "8222", "222222222222"].join("-");
const THIRD = ["0c0c0c0c", "3333", "4333", "8333", "333333333333"].join("-");
const peerLink = { key: `peer:${PEER}`, install: PEER, prefix: installPrefix(PEER), projects: new Set([key]) };
const original = { state: process.env.LLV_STATE_DIR, config: process.env.XDG_CONFIG_HOME };
const roots: string[] = [];

afterEach(() => {
  if (original.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = original.state;
  if (original.config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = original.config;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  resetRowBudgetsForTests();
  setSystemTime();
});

/** An install that shares `key` with one linked peer, without any network. */
function linkedInstall(options: { link?: boolean; reverse?: boolean } = {}) {
  const [self, peer] = options.reverse ? [PEER, SELF] : [SELF, PEER];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-task-sync-"));
  roots.push(root);
  const state = path.join(root, "state");
  function activate() {
    process.env.LLV_STATE_DIR = state;
    process.env.XDG_CONFIG_HOME = path.join(root, "config");
  }
  activate();
  fs.mkdirSync(path.join(state, "links"), { recursive: true });
  fs.writeFileSync(path.join(state, "project-remotes.json"), JSON.stringify({ schemaVersion: 1, remotes: { [key]: remote } }));
  fs.writeFileSync(path.join(state, "links/self.json"), JSON.stringify({ v: 1, installId: self, label: "alpha", publicUrl: null, check: null }));
  fs.writeFileSync(path.join(state, "links/shared.json"), JSON.stringify({ v: 1, all: false, projects: [key] }));
  fs.writeFileSync(path.join(state, "links/peers.json"), JSON.stringify({ v: 1, peers: [{ id: peer, url: "https://beta.example.test", token: "t".repeat(43), grantId: randomUUID(), install: peer, label: "beta", store: randomUUID(), state: "active", lastCall: null, error: null }] }));
  const file = path.join(state, "tasks.json");
  // Establish ownership before the first task write. Changing it later would
  // require a second preparation backup at the same frozen instant.
  if (options.link !== false) updateRemoteProjects(peer, [{ key, name: "widget" }], randomUUID());
  mutateTasks(() => ({ tasks: [], result: null }), file);
  return { activate, state, file, db: path.join(state, "state.sqlite") };
}

function alarmEntry(state: string) {
  const cwd = path.join(state, "widget");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(cwd, ".git", "config"), `[remote "origin"]\n  url = https://${remote}\n`);
  const entry = { cwd, key: { engine: "codex" as const, sessionId: "25300000-0000-0000-0000-000000000088" } };
  setSystemTime(new Date("2026-10-17T00:00:00Z"));
  return entry;
}

test("linked host alarms reuse and close only the local machine's notice", async () => {
  const { orphanedHostNotice, startupRowNotice } = await import("@/lib/runtime/startupRowRetries");
  const { state, file } = linkedInstall();
  const entry = alarmEntry(state);
  await orphanedHostNotice(entry, []);
  const initial = loadTasks(file)[0]!;
  expect(initial).toMatchObject({ project: key, machine: SELF, status: "assigned" });
  await orphanedHostNotice(entry, []);
  expect(loadTasks(file)).toEqual([initial]);
  mutateTasks(tasks => ({ tasks: tasks.map(task => ({ ...task, machine: PEER })), result: null }), file);
  const foreign = find(file, initial.id)!;
  expect(foreign.machine).toBe(PEER);
  await orphanedHostNotice(entry, []);
  const local = loadTasks(file).find(task => task.machine === SELF)!;
  expect(local.status).toBe("assigned");
  for (const reason of ["adoption-failed", "incumbent-owned", "incumbent-owned"] as const) {
    await startupRowNotice(entry, { key: `codex:${entry.key.sessionId}`, attempts: 3, nextAt: 60000, quarantined: true, reason },
      undefined, { orphaned: true });
    expect(loadTasks(file)).toHaveLength(2);
    expect(find(file, local.id)).toMatchObject({ machine: SELF, status: "assigned", text: expect.stringContaining(reason) });
  }
  await startupRowNotice(entry, null);
  expect(find(file, local.id)?.status).toBe("done");
  expect(find(file, initial.id)).toEqual(foreign);
});

test("a link-only pipeline commit during admission leaves a separate assigned alarm for the seat", async () => {
  const { startupRowNotice, orphanedHostNotice } = await import("@/lib/runtime/startupRowRetries");
  const { state, file, db } = linkedInstall();
  const entry = alarmEntry(state);
  const row = { key: `codex:${entry.key.sessionId}`, attempts: 3, nextAt: 60000, quarantined: true, reason: "adoption-failed" as const };
  await startupRowNotice(entry, row);
  const initial = loadTasks(file)[0]!;
  expect(initial.assignments).toEqual([]);
  expect(initial.workLinks ?? []).toEqual([]);
  const lane = buildPipeline({ id: "alarm-link", task: "Investigate startup", project: key, repoDir: entry.cwd,
    state: "draft", stages: [], srcPath: null, srcConversationId: null, now: new Date().toISOString() });
  savePipelines([lane]);
  const writer = new Database(db);
  writer.exec("BEGIN IMMEDIATE");
  let committed = false;
  const timer = setTimeout(() => {
    writer.exec("UPDATE state_collections SET revision = revision + 1 WHERE collection = 'pipelines'");
    writer.query(`UPDATE state_rows SET value_json = json_set(value_json, '$.taskIds', json_array(?)),
      row_revision = (SELECT revision FROM state_collections WHERE collection = 'pipelines')
      WHERE collection = 'pipelines' AND row_key = ?`).run(initial.id, lane.id);
    writer.query(`INSERT INTO state_changes(collection, revision, row_key, operation)
      SELECT collection, revision, ?, 'upsert' FROM state_collections WHERE collection = 'pipelines'`).run(lane.id);
    writer.exec("COMMIT");
    committed = true;
  }, 25);
  try {
    await startupRowNotice(entry, { ...row, reason: "incumbent-owned" });
  } finally {
    clearTimeout(timer);
    if (!committed) writer.exec("ROLLBACK");
    writer.close();
  }
  expect(committed).toBe(true);
  expect(find(file, initial.id)).toEqual(initial);
  const alarm = loadTasks(file).find(task => task.id !== initial.id)!;
  expect(alarm.text).toContain("incumbent-owned");
  await startupRowNotice(entry, row);
  await orphanedHostNotice(entry, []);
  await orphanedHostNotice(entry, []);
  const board = projectTaskPipelineIds(loadTasksForList(file), [findPipelineRecord(lane.id)!]);
  expect(board).toHaveLength(2);
  expect(board.find(task => task.id === initial.id)?.pipelineIds).toEqual([lane.id]);
  const assigned = board.find(task => task.id === alarm.id)!;
  expect(assigned.chosen).toBeFalsy();
  expect(assigned.hold).toBeUndefined();
  expect(assigned.updatedAt).toBe(new Date().toISOString());
  expect(assigned).toMatchObject({
    status: "assigned", machine: SELF, assignments: [], pipelineIds: [],
  });
  await startupRowNotice(entry, null);
  expect(find(file, initial.id)).toEqual(initial);
  expect(find(file, alarm.id)?.status).toBe("done");
});

async function alarmPair() {
  const { startupRowNotice } = await import("@/lib/runtime/startupRowRetries");
  const owner = linkedInstall();
  const entry = alarmEntry(owner.state);
  const row = { key: `codex:${entry.key.sessionId}`, attempts: 3, nextAt: 60000, quarantined: true, reason: "adoption-failed" as const };
  const peer = linkedInstall({ reverse: true });
  const send = (from: typeof owner, id: string) => {
    const install = from === owner ? SELF : PEER;
    const to = from === owner ? peer : owner;
    from.activate();
    const task = find(from.file, id);
    const prefix = installPrefix(install);
    const tomb = task ? null : tombstoneCollection(from.db, false)!.get(`g:${id}`);
    const message = task ? encodeTask(task, { id: install, prefix }).row
      : tomb && "gone" in tomb ? { id, project: tomb.project, gone: tomb.gone } : null;
    if (!message) throw new Error("missing task or deletion");
    to.activate();
    const link = { ...peerLink, key: `peer:${install}`, install, prefix };
    expect(applyTaskRows([decodeWireRow(message)], link, { filePath: to.file }).changed).toBe(1);
  };
  owner.activate();
  return { owner, peer, entry, row, send, startupRowNotice };
}

async function sharedAlarm() {
  const pair = await alarmPair();
  const { owner, entry, row, send, startupRowNotice } = pair;
  await startupRowNotice(entry, row);
  const initial = loadTasks(owner.file)[0]!;
  send(owner, initial.id);
  return { ...pair, initial };
}

async function restartAlarm(entry: ReturnType<typeof alarmEntry>, row: import("@/lib/runtime/startupRowRetries").StartupRowRetry | null) {
  const child = Bun.spawn([process.execPath, "-e", `
    Date.now = () => ${Date.now()};
    const { startupRowNotice } = await import(${JSON.stringify(path.join(import.meta.dir, "../runtime/startupRowRetries.ts"))});
    await startupRowNotice(${JSON.stringify(entry)}, ${JSON.stringify(row)});
  `], { env: { ...process.env, LLV_STATE_OWNER: undefined }, stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(exit, stderr).toBe(0);
}

test.each([false, true])("linked startup reuses pre-installation UUIDs (replacement %p)", async replacement => {
  const { startupRowNotice } = await import("@/lib/runtime/startupRowRetries");
  const { state, file } = linkedInstall();
  const entry = alarmEntry(state);
  const session = `codex:${entry.key.sessionId}`;
  const digest = createHash("sha256").update(replacement ? `startup-quarantine:${session}` : session).digest("hex");
  const oldId = [digest.slice(0, 8), digest.slice(8, 12), `8${digest.slice(13, 16)}`, `8${digest.slice(17, 20)}`,
    replacement ? digest.slice(20, 24) + "00000001" : digest.slice(20, 32)].join("-");
  create(file, `Structured host startup quarantine\n\n${session}\nReason: adoption-failed. Only this row retries with bounded backoff.`,
    key, false, () => oldId);
  await startupRowNotice(entry, { key: session, attempts: 3, nextAt: 60000, quarantined: true, reason: "incumbent-owned" });
  expect(loadTasks(file)).toHaveLength(1);
  expect(find(file, oldId)?.text).toContain("incumbent-owned");
  await startupRowNotice(entry, null);
  expect(find(file, oldId)?.status).toBe("done");
});

test("notices of another machine under older ids are neither rewritten nor hide the local one", async () => {
  const { startupRowNotice } = await import("@/lib/runtime/startupRowRetries");
  const { state, file } = linkedInstall();
  const entry = alarmEntry(state);
  const session = `codex:${entry.key.sessionId}`;
  const row = { key: session, attempts: 3, nextAt: 60000, quarantined: true, reason: "incumbent-owned" as const };
  const text = `Structured host startup quarantine\n\n${session}\nReason: adoption-failed. Only this row retries with bounded backoff.`;
  const olderId = (value: string, tail?: string) => {
    const digest = createHash("sha256").update(value).digest("hex");
    return [digest.slice(0, 8), digest.slice(8, 12), `8${digest.slice(13, 16)}`, `8${digest.slice(17, 20)}`,
      tail ? digest.slice(20, 24) + tail : digest.slice(20, 32)].join("-");
  };
  const plant = (id: string, machine: string) => {
    create(file, text, key, false, () => id);
    mutateTasks(tasks => ({ tasks: tasks.map(task => task.id === id ? { ...task, machine } : task), result: null }), file);
    return find(file, id)!;
  };
  const original = plant(olderId(session), PEER);
  await startupRowNotice(entry, null);
  expect(loadTasks(file)).toEqual([original]);
  const local = plant(olderId(`startup-quarantine:${session}`, "00000001"), SELF);
  const later = plant(olderId(`startup-quarantine:${session}`, "00000002"), PEER);
  await startupRowNotice(entry, row);
  expect(loadTasks(file)).toHaveLength(3);
  expect(find(file, local.id)?.text).toContain("incumbent-owned");
  await startupRowNotice(entry, null);
  expect(find(file, local.id)?.status).toBe("done");
  expect(find(file, original.id)).toEqual(original);
  expect(find(file, later.id)).toEqual(later);
});

test.each([false, true])("independent linked alarms survive delayed exchange and restart (replacement %p)", async replacement => {
  const { owner, peer, entry, row, send, startupRowNotice } = await alarmPair();
  if (replacement) {
    await startupRowNotice(entry, row);
    const initial = loadTasks(owner.file)[0]!;
    edit(owner.file, initial.id, { text: "Shared investigation" });
    send(owner, initial.id);
    owner.activate();
  }
  await startupRowNotice(entry, row);
  const a = loadTasks(owner.file).find(task => task.text.includes(row.key))!;
  setSystemTime(new Date("2026-10-17T00:01:00Z"));
  edit(owner.file, a.id, { text: "Keep my investigation", details: "Keep the evidence",
    status: "blocked", hold: { kind: "operator", note: "Confirm before proceeding" } });
  const saved = find(owner.file, a.id)!;
  expect(saved).toMatchObject({ status: "blocked", hold: { kind: "operator" }, details: "Keep the evidence" });
  peer.activate();
  setSystemTime(new Date("2026-10-17T00:02:00Z"));
  await startupRowNotice(entry, row);
  const b = loadTasks(peer.file).find(task => task.machine === PEER)!;
  send(peer, b.id);
  expect(find(owner.file, a.id)).toEqual(saved);
  expect(b.id).not.toBe(a.id);
  send(owner, a.id);
  expect(find(peer.file, a.id)?.text).toBe(saved.text);
  owner.activate();
  await startupRowNotice(entry, row);
  const local = loadTasks(owner.file).find(task => task.machine === SELF && task.text.includes(row.key))!;
  send(owner, local.id);
  for (const [site, own, other] of [[owner, local, b], [peer, b, local]] as const) {
    site.activate();
    const foreign = find(site.file, other.id);
    const held = find(site.file, a.id);
    await restartAlarm(entry, { ...row, reason: "incumbent-owned" });
    expect(find(site.file, own.id)?.text).toContain("incumbent-owned");
    await startupRowNotice(entry, row);
    expect(find(site.file, own.id)?.text).toContain(row.reason);
    await restartAlarm(entry, null);
    expect(find(site.file, own.id)?.status).toBe("done");
    expect(find(site.file, other.id)).toEqual(foreign);
    expect(find(site.file, a.id)).toEqual(held);
    expect(loadTasks(site.file)).toHaveLength(replacement ? 4 : 3);
  }
  send(owner, local.id);
  send(peer, b.id);
  expect(find(owner.file, a.id)).toEqual(saved);
  for (const site of [owner, peer]) {
    site.activate();
    expect(find(site.file, local.id)?.status).toBe("done");
    expect(find(site.file, b.id)?.status).toBe("done");
  }
}, 20000);

test("a peer's status-only completion survives both quarantine reasons and recovery", async () => {
  const { owner, peer, initial, send, entry, row, startupRowNotice } = await sharedAlarm();
  edit(peer.file, initial.id, { status: "done" });
  send(peer, initial.id);
  const saved = find(owner.file, initial.id)!;
  expect(saved.sync?.s.status?.endsWith(peerLink.prefix)).toBe(true);
  expect(saved.sync?.s.text).toBe(initial.sync?.s.text);
  expect(saved.statusBy).toBeUndefined();
  expect(saved.chosen).toBeFalsy();
  expect(saved.doneAt).toBeDefined();
  await startupRowNotice(entry, row);
  const alarm = loadTasks(owner.file).find(task => task.id !== initial.id)!;
  for (const reason of ["incumbent-owned", "adoption-failed", "adoption-failed"] as const) {
    await startupRowNotice(entry, { ...row, reason });
    expect(loadTasks(owner.file)).toHaveLength(2);
    expect(find(owner.file, alarm.id)).toMatchObject({ status: "inbox", text: expect.stringContaining(reason) });
    expect(find(owner.file, initial.id)).toEqual(saved);
  }
  await startupRowNotice(entry, null);
  expect(find(owner.file, alarm.id)?.status).toBe("done");
  await startupRowNotice(entry, row);
  expect(find(owner.file, alarm.id)?.status).toBe("inbox");
  await startupRowNotice(entry, null);
  expect(find(owner.file, initial.id)).toEqual(saved);
  expect(loadTasks(owner.file)).toHaveLength(2);
});

test.each([true, false])("foreign generations do not mask local alarms after restart (direct recovery %p)", async direct => {
  const { owner, peer, initial, send, entry, row, startupRowNotice } = await sharedAlarm();
  const replica = find(peer.file, initial.id)!;
  await startupRowNotice(entry, row);
  const second = loadTasks(peer.file).find(task => task.machine === PEER)!;
  send(peer, second.id);
  const foreign = find(owner.file, second.id)!;
  await restartAlarm(entry, direct ? null : row);
  expect(find(owner.file, initial.id)?.status).toBe(direct ? "done" : "inbox");
  for (const [site, local, other] of [[peer, second, replica], [owner, initial, foreign]] as const) {
    site.activate();
    if (!direct) {
      await startupRowNotice(entry, { ...row, reason: "incumbent-owned" });
      await startupRowNotice(entry, row);
      expect(find(site.file, local.id)?.status).toBe("inbox");
    }
    await startupRowNotice(entry, null);
    expect(loadTasks(site.file)).toHaveLength(2);
    expect(find(site.file, local.id)?.status).toBe("done");
    expect(find(site.file, other.id)).toEqual(other);
  }
  send(owner, initial.id);
  send(peer, second.id);
  for (const site of [owner, peer]) {
    site.activate();
    expect(loadTasks(site.file).map(task => task.status)).toEqual(["done", "done"]);
  }
});

test.each([true, false])("synced deletion reserves the latest alarm ID (original %p)", async original => {
  const { owner, peer, initial, send, entry, row, startupRowNotice } = await sharedAlarm();
  owner.activate();
  if (!original) {
    edit(owner.file, initial.id, { text: "Keep this investigation" });
    send(owner, initial.id);
    owner.activate();
    await startupRowNotice(entry, row);
  }
  const claimed = find(owner.file, initial.id);
  const removed = loadTasks(owner.file).find(task => task.text.includes(row.key))!;
  if (!original) send(owner, removed.id);
  owner.activate();
  mutateTasks(tasks => {
    const result = deleteTask(tasks, removed.id);
    if (!result.ok) throw new Error(result.error);
    return { tasks: result.tasks, result: null };
  }, owner.file);
  send(owner, removed.id);
  expect(find(peer.file, removed.id)).toBeUndefined();
  owner.activate();
  await startupRowNotice(entry, row);
  const fresh = loadTasks(owner.file).find(task => task.text.includes(row.key))!;
  expect(fresh.id).not.toBe(removed.id);
  send(owner, fresh.id);
  expect(find(peer.file, fresh.id)?.status).toBe("inbox");
  owner.activate();
  await startupRowNotice(entry, row);
  expect(find(owner.file, fresh.id)).toEqual(fresh);
  await startupRowNotice(entry, null);
  if (!original) expect(find(owner.file, initial.id)).toEqual(claimed);
  send(owner, fresh.id);
  for (const site of [owner, peer]) {
    site.activate();
    expect(find(site.file, removed.id)).toBeUndefined();
    expect(find(site.file, fresh.id)?.status).toBe("done");
    expect(loadTasks(site.file)).toHaveLength(original ? 1 : 2);
  }
});

function create(file: string, text: string, project = key, explicit = true, id?: () => string): BoardTask {
  return mutateTasks((tasks) => {
    const outcome = createTask(tasks, { project, text, placement: "unplaced" }, [], { explicit, id });
    if (!outcome.ok) throw new Error(outcome.error);
    return { tasks: outcome.tasks, result: outcome.task };
  }, file);
}

function edit(file: string, id: string, input: Record<string, unknown>): BoardTask {
  return mutateTasks((tasks) => {
    const outcome = patchTask(tasks, id, input, undefined, { explicit: true });
    if (!outcome.ok) throw new Error(outcome.error);
    return { tasks: outcome.tasks, result: outcome.task };
  }, file);
}

const find = (file: string, id: string) => loadTasks(file).find((task) => task.id === id);
const wire = (task: BoardTask) => encodeTask(task, { id: SELF, prefix: installPrefix(SELF) }).row as WireTask;
function peerRow(base: Partial<WireTask> & { id: string }, stampMs: number, prefix = installPrefix(PEER)): WireTask {
  const stamp = `${String(stampMs).padStart(13, "0")}.000.${prefix}`;
  return { project: key, text: "from peer", status: "inbox", placement: "unplaced", machine: PEER,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    s: { text: stamp, status: stamp, look: stamp, place: stamp, links: stamp, machine: stamp, handover: stamp }, ...base };
}

test("finding identity and occurrence history stay local across linked task exchange", () => {
  const { file } = linkedInstall();
  const local = create(file, "Recurring error");
  const keyed = edit(file, local.id, { findingKey: "local-reporter:key" });
  const published = wire(keyed);
  expect(Object.hasOwn(published, "findingKey")).toBe(false);
  expect(Object.hasOwn(published, "finding")).toBe(false);
  const { s: _stamps, ...fields } = published;
  const remoteId = randomUUID();
  const arriving = peerRow({ ...fields, id: remoteId, machine: PEER }, Date.now() + 1000);
  applyTaskRows([arriving], peerLink, { filePath: file });
  expect(find(file, remoteId)).toMatchObject({ text: published.text });
  expect(find(file, remoteId)?.dueAt).toBeUndefined(); expect(find(file, remoteId)?.dueTz).toBeUndefined();
  expect(find(file, remoteId)?.findingKey).toBeUndefined();
  expect(find(file, remoteId)?.finding).toBeUndefined();
  // A linked edit to the original task retains this install's reporter state.
  const edited = peerRow({ ...fields, text: "Peer corrected the title" }, Date.now() + 2000);
  applyTaskRows([edited], peerLink, { filePath: file });
  expect(find(file, local.id)).toMatchObject({ text: edited.text, findingKey: keyed.findingKey, finding: keyed.finding });
});

test("peer reopening keeps a keyed Done task closed while its open successor holds the key", () => {
  const { file } = linkedInstall();
  const body = { project: key, text: "Recurring error", placement: "unplaced", findingKey: "local-reporter:key" };
  const observe = () => mutateTasks(tasks => {
    const outcome = createTask(tasks, body, [], { explicit: true });
    if (!outcome.ok) throw new Error(outcome.error);
    return { tasks: outcome.tasks, result: outcome };
  }, file);
  const initial = observe().task;
  const done = edit(file, initial.id, { status: "done" });
  const successor = observe().task;
  expect(successor.finding?.previousTaskId).toBe(initial.id);
  const at = Date.now() + 1000;
  const reopening = peerRow({ ...wire(done), status: "inbox" }, at);
  reopening.s = { ...wire(done).s, status: nextStamp(done.sync!.s.status!, at, peerLink.prefix) };
  expect(applyTaskRows([reopening], peerLink, { filePath: file }).changed).toBe(1);
  const rejected = find(file, initial.id)!;
  expect(rejected).toMatchObject({ status: "done", findingKey: body.findingKey, finding: done.finding });
  expect(rejected.sync!.s.status! > reopening.s.status).toBe(true);
  expect(loadTasks(file).filter(task => task.findingKey === body.findingKey && task.status !== "done")).toHaveLength(1);

  // Independent peer edits still merge while the conflicting status stays held.
  const edited = { ...reopening, text: "Peer corrected the completed title", s: { ...reopening.s, text: nextStamp(reopening.s.text, at + 1, peerLink.prefix) } };
  expect(applyTaskRows([edited], peerLink, { filePath: file }).changed).toBe(1);
  expect(find(file, initial.id)).toMatchObject({ status: "done", text: edited.text, findingKey: body.findingKey, finding: done.finding, sync: { s: { status: rejected.sync!.s.status } } });
  expect(applyTaskRows([edited], peerLink, { filePath: file }).changed).toBe(0);
  expect(observe()).toMatchObject({ matched: true, task: { id: successor.id, finding: { count: 2 } } });

  // A refused reopen stays refused. A fresh peer decision can reopen once
  // the successor finishes; stale acknowledgements cannot resurrect it.
  edit(file, successor.id, { status: "done" });
  expect(applyTaskRows([edited], peerLink, { filePath: file }).changed).toBe(0);
  const fresh = { ...edited, s: { ...edited.s, status: nextStamp(rejected.sync!.s.status!, at + 2, peerLink.prefix) } };
  expect(applyTaskRows([fresh], peerLink, { filePath: file }).changed).toBe(1);
  expect(find(file, initial.id)).toMatchObject({ status: "inbox", findingKey: body.findingKey });
  expect(observe()).toMatchObject({ matched: true, task: { id: initial.id, finding: { count: 2 } } });
});

test("a peer can still reopen a keyless Done task", () => {
  const { file } = linkedInstall();
  const done = edit(file, create(file, "Ordinary task").id, { status: "done" });
  const at = Date.now() + 1000;
  const reopening = peerRow({ ...wire(done), status: "inbox" }, at);
  reopening.s = { ...wire(done).s, status: nextStamp(done.sync!.s.status!, at, peerLink.prefix) };
  expect(applyTaskRows([reopening], peerLink, { filePath: file }).changed).toBe(1);
  expect(find(file, done.id)).toMatchObject({ status: "inbox" });
  expect(find(file, done.id)?.findingKey).toBeUndefined();
});

test("prototype metadata is stamped, replicated and preserved across an older peer's text edit", () => {
  const { file } = linkedInstall();
  const local = create(file, "Prototype task");
  const round: PrototypeReviewRound = { id: `pr_${"a".repeat(32)}`, taskId: local.id, project: key, title: "Layout", createdAt: new Date().toISOString(),
    source: { conversationId: null }, publicationKey: "private-key", inputDigest: "private-digest",
    variants: [{ number: 1, name: "Compact", description: "Controls together", frames: [{ caption: "Controls", image: { id: "a".repeat(64), mime: "image/png", bytes: 8 } }], videos: [] }] };
  mutateTasks(tasks => { tasks.find(t => t.id === local.id)!.prototypeReviews = [round]; return { tasks, result: undefined }; }, file);
  const published = find(file, local.id)!;
  expect(published.sync!.s.text! > local.sync!.s.text!).toBe(true);
  const id = randomUUID();
  const replica = prototypeReviewReplica(published)!;
  replica.rounds[0]!.taskId = id;
  const incoming = peerRow({ id, prototypeReviewReplica: replica }, Date.now());
  expect(applyTaskRows([decodeWireRow(incoming)], peerLink, { filePath: file }).changed).toBe(1);
  const received = find(file, id)!;
  expect(received.sync!.o).toBe(peerLink.prefix);
  expect(received.prototypeReviews).toBeUndefined();
  expect(readPrototypeReviews(received)).toMatchObject({ unavailable: "another-installation", waitingReviewId: round.id });
  expect(readPrototypeReviews(received).rounds[0]!.variants[0]!.frames[0]!.image.url).toBeNull();
  expect(JSON.stringify(wire(published))).not.toContain("private-key");
  const legacyEdit = peerRow({ id, text: "Older peer edited the title" }, Date.now() + 100);
  applyTaskRows([legacyEdit], peerLink, { filePath: file });
  expect(find(file, id)!.prototypeReviewReplica).toEqual(replica);
});

test("stamps keep their width and rise strictly: 1 000 quick edits after a stamp 7 minutes ahead roll the counter into ms", () => {
  const now = Date.parse("2026-09-28T10:00:00Z");
  let mark = nextStamp(null, now + 420_000, "bbbbbbbb");
  const seen: string[] = [];
  for (let i = 0; i < 1_000; i++) { mark = nextStamp(mark, now, "aaaaaaaa"); seen.push(mark); }
  expect(seen.every((stamp) => STAMP_PATTERN.test(stamp) && stamp.length === 26)).toBe(true);
  for (let i = 1; i < seen.length; i++) expect(seen[i]! > seen[i - 1]!).toBe(true);
  expect(Number(seen.at(-1)!.slice(0, 13))).toBe(now + 420_000 + 1);
  // A wall clock stepped back never yields a smaller stamp.
  expect(nextStamp(mark, now - 3_600_000, "aaaaaaaa") > mark).toBe(true);
});

test("the stamp step stamps linked tasks only, per changed group, and leaves every other project untouched", () => {
  const { file } = linkedInstall();
  const linkedTask = create(file, "Linked task");
  const other = create(file, "Private project task", "repo-00000000000000000000000000000000");
  expect(linkedTask.machine).toBe(SELF);
  expect(Object.keys(linkedTask.sync!.s).sort()).toEqual(["handover", "links", "look", "machine", "place", "status", "text"]);
  expect(linkedTask.sync!.o).toBe(installPrefix(SELF));
  expect(other.machine).toBeUndefined();
  expect(other.sync).toBeUndefined();
  const before = find(file, linkedTask.id)!.sync!.s;
  const moved = edit(file, linkedTask.id, { status: "blocked", hold: { kind: "operator", note: "Choose an option" } });
  expect(moved.sync!.s.status! > before.status!).toBe(true);
  for (const group of ["text", "look", "place", "links", "machine", "handover"] as const) expect(moved.sync!.s[group]).toBe(before[group]);
  // An assignment-only write is not a group change.
  const assigned = mutateTasks((tasks) => {
    const index = tasks.findIndex((task) => task.id === linkedTask.id);
    tasks[index] = { ...tasks[index]!, assignments: [{ path: "/tmp/x.jsonl", panePid: null, state: "linked", error: null, at: "2026-09-28T00:00:00.000Z" }] };
    return { tasks, result: tasks[index]! };
  }, file);
  expect(assigned.sync!.s).toEqual(moved.sync!.s);
  const reworded = edit(file, linkedTask.id, { hold: { kind: "operator", note: "Choose a new option" } });
  expect(reworded.sync!.s.status).toBe(moved.sync!.s.status);
  const released = mutateTasks(tasks => {
    const task = tasks.find(row => row.id === linkedTask.id)!;
    delete task.hold;
    return { tasks, result: task };
  }, file);
  expect(released.status).toBe("blocked");
  expect(released.sync!.s.status! > reworded.sync!.s.status!).toBe(true);
  expect(wire(released)).not.toHaveProperty("operatorWait");
});

test("a pre-task-index database upgrades on reopen before a linked task write", () => {
  setSystemTime(new Date("2026-10-17T00:00:00.000Z"));
  const { file, db: filename } = linkedInstall();
  const db = new Database(filename);
  try {
    const taskIndexes = () => db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'state_rows_task_*' ORDER BY name",
    ).all().map(row => row.name);
    const expected = taskIndexes();
    expect(expected).toContain("state_rows_task_due");
    expect(expected).toContain("state_rows_task_project");
    expect(expected).toContain("state_rows_task_legacy_stamp");
    expect(expected).toContain("state_rows_task_stamp_text");
    for (const name of expected) db.exec(`DROP INDEX "${name}"`);
    // A read-only connection leaves schema repair to the writable open path.
    expect(readStateCollectionRevision(filename, "tasks")).not.toBeNull();
    expect(taskIndexes()).toEqual([]);
    const source = `import { mutateTasks, loadTasks } from "./src/lib/tasks/store";
      import { patchTask } from "./src/lib/tasks/commands";
      Date.now = () => 1792195200000;
      const file = process.argv[1], project = process.argv[2];
      const at = "2026-10-17T00:00:00.000Z";
      mutateTasks(tasks => ({ tasks: [...tasks, { id: "upgrade-task", project,
        text: "Created after upgrade", status: "inbox", placement: "unplaced",
        assignments: [], createdAt: at, updatedAt: at }], result: null }), file);
      mutateTasks(tasks => {
        const outcome = patchTask(tasks, "upgrade-task", { details: "Saved after upgrade" }, at, { explicit: true });
        if (!outcome.ok) throw new Error(outcome.error);
        return { tasks: outcome.tasks, result: null };
      }, file);
      console.log(JSON.stringify(loadTasks(file).find(task => task.id === "upgrade-task")));`;
    // A real restart drops the task collection cache held by the old writer.
    const child = spawnSync(process.execPath, ["-e", source, file, key], {
      cwd: path.resolve(import.meta.dir, "../../.."), env: { ...process.env,
        LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, encoding: "utf8", timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({ id: "upgrade-task", details: "Saved after upgrade",
      sync: { s: { text: expect.stringMatching(STAMP_PATTERN) } } });
    expect(taskIndexes()).toEqual(expected);
  } finally { db.close(); }
});

test("a retired release cannot repair task indexes before authorization", () => {
  const { file, db: filename, state } = linkedInstall();
  const fixtureSeed = [{ collection: "fixture", schemaVersion: 1, migrationId: "fixture",
    key: (row: { id: string }) => row.id, loadRecords: () => [] }];
  initializeStateCollections(filename, fixtureSeed);
  const oldRevision = process.env[HOT_STATE_RELEASE_REVISION_ENV];
  const acceptedRevision = "a".repeat(40);
  const retiredRevision = "b".repeat(40);
  const database = new Database(filename);
  try {
    const taskIndexes = () => database.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name GLOB 'state_rows_task_*' ORDER BY name",
    ).all().map(row => row.name);
    const expected = taskIndexes();
    expect(expected).toContain("state_rows_task_due");
    expect(expected).toContain("state_rows_task_project");
    expect(expected).toContain("state_rows_task_legacy_stamp");
    expect(expected).toContain("state_rows_task_stamp_text");
    for (const name of expected) database.exec(`DROP INDEX "${name}"`);
    const schemaAfterDrop = database.query<{ type: string; name: string; tableName: string }, []>(
      "SELECT type, name, tbl_name AS tableName FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY type, name",
    ).all();
    fs.writeFileSync(path.join(state, "viewer-release.json"), JSON.stringify({
      endpoint: "http://127.0.0.1:19101", revision: acceptedRevision, hotStateBackend: HOT_STATE_BACKEND,
    }));
    publishHotStateAuthority(state, "sqlite", acceptedRevision);
    process.env[HOT_STATE_RELEASE_REVISION_ENV] = retiredRevision;
    expect(hotStateSqliteWriterReady(state)).toBe(false);

    expect(() => new SqliteStateCollection(filename, {
      collection: "fixture", schemaVersion: 1, busyMessage: "fixture is busy",
      key: (row: { id: string }) => row.id, decode: row => row as { id: string }, clone: row => ({ ...row }),
    })).toThrow("waiting for release promotion");
    expect(() => initializeStateCollections(filename, fixtureSeed)).toThrow("waiting for release promotion");
    expect(taskIndexes()).toEqual([]);
    expect(database.query<{ type: string; name: string; tableName: string }, []>(
      "SELECT type, name, tbl_name AS tableName FROM sqlite_master WHERE type IN ('table','index','trigger') ORDER BY type, name",
    ).all()).toEqual(schemaAfterDrop);

    const source = `import { mutateTasks, loadTasks } from "./src/lib/tasks/store";
      const file = process.argv[1], project = process.argv[2];
      const at = "2026-10-17T00:00:00.000Z";
      mutateTasks(tasks => ({ tasks: [...tasks, { id: "authorized-upgrade-task", project,
        text: "Created after authorized upgrade", status: "inbox", placement: "unplaced",
        assignments: [], createdAt: at, updatedAt: at }], result: null }), file);
      console.log(JSON.stringify(loadTasks(file).find(task => task.id === "authorized-upgrade-task")));`;
    process.env[HOT_STATE_RELEASE_REVISION_ENV] = acceptedRevision;
    expect(hotStateSqliteWriterReady(state)).toBe(true);
    const child = spawnSync(process.execPath, ["-e", source, file, key], {
      cwd: path.resolve(import.meta.dir, "../../.."), env: { ...process.env }, encoding: "utf8", timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({ id: "authorized-upgrade-task", project: key });
    expect(taskIndexes()).toEqual(expected);
  } finally {
    database.close();
    if (oldRevision === undefined) delete process.env[HOT_STATE_RELEASE_REVISION_ENV];
    else process.env[HOT_STATE_RELEASE_REVISION_ENV] = oldRevision;
  }
});

test("a linked prototype semantic write stamps one row with the indexed project watermark", () => {
  setSystemTime(new Date("2026-10-17T00:00:00.000Z"));
  const { file, db } = linkedInstall();
  const review = "pr_00000000000000000000000000000001";
  const peerStamp = `9999999999000.000.${installPrefix(PEER)}`;
  const sync = { o: installPrefix(PEER), s: { text: peerStamp, status: peerStamp, look: peerStamp,
    place: peerStamp, links: peerStamp, machine: peerStamp, handover: peerStamp } };
  mutateTasks(() => ({ tasks: Array.from({ length: 1025 }, (_, index) => {
    const id = `linked-${String(index).padStart(4, "0")}`;
    return { id, project: key, machine: PEER, sync, status: "inbox" as const, text: `peer task ${index}`,
      placement: "unplaced" as const, assignments: [], createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z",
      ...(index === 0 ? { prototypeReviews: [{ id: review, taskId: id, project: key, title: "Before", createdAt: "2026-10-01T00:00:00.000Z",
        publicationKey: "prototype-watermark", inputDigest: "fixture", source: { conversationId: null }, variants: [] }] } : {}) };
  }), result: null }), file);
  expect(find(file, "linked-0000")!.prototypeReviews?.map(round => round.id)).toEqual([review]);
  expect(taskFeedSource(file)!.get("linked-0000")?.prototypeReviews?.map(round => round.id)).toEqual([review]);
  const stringify = JSON.stringify;
  let taskFingerprints = 0;
  const spy = spyOn(JSON, "stringify").mockImplementation((...args) => {
    if (new Error().stack?.includes("taskFingerprint")) taskFingerprints++;
    return Reflect.apply(stringify, JSON, args) as string;
  });
  try {
    mutateTaskPrototypeRound("linked-0000", review, round => { round!.title = "After"; }, file);
  } finally { spy.mockRestore(); }
  expect(taskFingerprints).toBeLessThanOrEqual(4);
  expect(find(file, "linked-0000")!.sync!.s.text).toBe("9999999999000.001." + installPrefix(SELF));
  const database = new Database(db);
  const stampedPlan = database.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN SELECT json_extract(value_json,'$.sync.s.text')
    FROM state_rows INDEXED BY state_rows_task_stamp_text WHERE collection='tasks' AND json_valid(value_json)
      AND json_extract(value_json,'$.project')=? AND json_type(value_json,'$.sync.s.text')='text'
    ORDER BY json_extract(value_json,'$.sync.s.text') DESC LIMIT 1`).all(key).map(row => row.detail).join(" ");
  const legacyPlan = database.query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN SELECT task_updated_ms
    FROM state_rows INDEXED BY state_rows_task_legacy_stamp WHERE collection='tasks' AND json_valid(value_json)
      AND json_extract(value_json,'$.project')=? AND json_type(value_json,'$.sync.s.text') IS NULL
    ORDER BY task_updated_ms DESC LIMIT 1`).all(key)
    .map(row => row.detail).join(" ");
  database.close();
  expect(stampedPlan).toContain("state_rows_task_stamp_text");
  expect(stampedPlan).not.toContain("TEMP B-TREE");
  expect(legacyPlan).toContain("state_rows_task_legacy_stamp");
  expect(legacyPlan).not.toContain("TEMP B-TREE");
});

test("linked task edits drain compatibility time work before taking their writer lock", () => {
  const { file, db } = linkedInstall();
  const original = create(file, "Starting title");
  const database = new Database(db);
  const legacy = { ...original, updatedAt: "2026-10-11T04:58:01.001Z" };
  database.query("UPDATE state_rows SET value_json=? WHERE collection='tasks' AND row_key=?")
    .run(JSON.stringify(legacy), `t:${original.id}`);
  expect(database.query<{ n: number }, []>("SELECT count(*) AS n FROM task_time_pending").get()!.n).toBe(1);
  database.close();

  // Each edit used to start a second BEGIN IMMEDIATE from the patch callback,
  // block behind its own transaction, and leave the queued projection intact.
  const first = edit(file, original.id, { text: "First edit" });
  const second = edit(file, original.id, { text: "Second edit" });
  expect(first.text).toBe("First edit");
  expect(second.text).toBe("Second edit");
  expect(first.sync!.s.text! > original.sync!.s.text!).toBe(true);
  expect(second.sync!.s.text! > first.sync!.s.text!).toBe(true);

  const finalDb = new Database(db);
  try {
    expect(finalDb.query<{ n: number }, []>("SELECT count(*) AS n FROM task_time_pending").get()!.n).toBe(0);
  } finally { finalDb.close(); }
});

test("deleting a linked task writes its tombstone and the project floor in the same commit; a refused write writes neither", () => {
  const { file, db } = linkedInstall();
  const task = create(file, "Goes away");
  const tombstones = tombstoneCollection(db, true)!;
  const tasksBefore = readStateCollectionRevision(db, "tasks")!;
  const graveBefore = readStateCollectionRevision(db, "task_tombstones") ?? 0;
  expect(() => mutateTasks((tasks) => {
    const removed = deleteTask(tasks, task.id);
    if (!removed.ok) throw new Error(removed.error);
    throw new Error("writer refused after deciding");
  }, file)).toThrow("writer refused");
  expect(readStateCollectionRevision(db, "tasks")).toBe(tasksBefore);
  expect(readStateCollectionRevision(db, "task_tombstones") ?? 0).toBe(graveBefore);
  mutateTasks((tasks) => {
    const removed = deleteTask(tasks, task.id);
    if (!removed.ok) throw new Error(removed.error);
    return { tasks: removed.tasks, result: null };
  }, file);
  const tomb = tombstones.get(`g:${task.id}`) as { gone: string; last?: string; o: string } | null;
  expect(tomb?.o).toBe(installPrefix(SELF));
  // `gone` is above every stamp the row held, so `last` is not stored.
  expect(tomb!.last).toBeUndefined();
  expect((tombstones.get(`floor:${key}`) as { floor: string }).floor).toBe(tomb!.gone);
  expect(readStateCollectionRevision(db, "tasks")).toBe(tasksBefore + 1);
  // A later row of the deleted id is dropped whatever its stamp.
  expect(applyTaskRows([peerRow({ id: task.id }, Date.now())], peerLink, { filePath: file }).changed).toBe(0);
  expect(find(file, task.id)).toBeUndefined();
});

test("linked tasks, pipelines and seat ticks resume after ENOSPC leaves their leases held", async () => {
  const firstCheck = "2026-10-01T14:45:00.000Z";
  const nextCheck = "2026-10-01T14:46:00.000Z";
  setSystemTime(new Date(firstCheck));
  const { state, file, db } = linkedInstall();
  const firstTask = "linked-task-before-recovery";
  const nextTask = "linked-task-after-recovery";
  for (const id of [firstTask, nextTask]) {
    mutateTasks(tasks => {
      const created = createTask(tasks, { project: key, text: "Linked task", placement: "unplaced" }, [], { id: () => id, explicit: true });
      if (!created.ok) throw new Error(created.error);
      return { tasks: created.tasks, result: undefined };
    }, file);
  }
  const remove = (id: string) => mutateTasks(tasks => {
    const removed = deleteTask(tasks, id);
    if (!removed.ok) throw new Error(removed.error);
    return { tasks: removed.tasks, result: id };
  }, file);
  const lane = buildPipeline({ id: "disk-recovery", task: "Recover state writes", project: key, repoDir: path.join(state, "repo"),
    stages: [], srcPath: null, srcConversationId: null, now: firstCheck, state: "draft" });
  savePipelines([lane]);
  const updateLane = (detail: string) => withPipelineMutation(async (lanes, persist) => {
    const current = lanes.find(row => row.id === lane.id)!;
    current.stateDetail = detail;
    await persist();
    return current.id;
  });
  const tombstones = tombstoneCollection(db, true)!;
  const database = new Database(db);
  const previousTickFile = process.env.LLV_SEAT_TICK_STATE_FILE;
  const tickFile = path.join(state, "seat-tick.json");
  process.env.LLV_SEAT_TICK_STATE_FILE = tickFile;
  try {
    readSeatTickState(key, tickFile);
    const updateTick = (lastCheckAt: string, eventsThrough: number) =>
      writeSeatTickState(key, { ...readSeatTickState(key, tickFile), lastCheckAt, eventsThrough }, tickFile);
    const leases = database.query<{ collection: string; owner_pid: number }, []>(
      "SELECT collection, owner_pid FROM state_leases ORDER BY collection");
    // Fail the real release DELETEs while allowing the three data commits.
    database.exec(`CREATE TRIGGER fail_release BEFORE DELETE ON state_leases
      WHEN OLD.collection IN ('task_tombstones', 'pipelines', 'seat-tick-v3')
      BEGIN SELECT RAISE(FAIL, 'ENOSPC: no space left on device'); END`);
    setStateFreeBytesProbeForTests(() => 0);
    expect(remove(firstTask)).toBe(firstTask);
    expect(await updateLane("Before recovery")).toBe(lane.id);
    updateTick(firstCheck, 1);
    expect(leases.all()).toEqual(["pipelines", "seat-tick-v3", "task_tombstones"]
      .map(collection => ({ collection, owner_pid: process.pid })));
    expect(find(file, firstTask)).toBeUndefined();
    expect(find(file, nextTask)?.text).toBe("Linked task");
    const firstTombstone = tombstones.get(`g:${firstTask}`);
    expect(firstTombstone).toMatchObject({ id: firstTask, project: key });
    expect(findPipelineRecord(lane.id)?.stateDetail).toBe("Before recovery");
    expect(readSeatTickState(key, tickFile)).toMatchObject({ lastCheckAt: firstCheck, eventsThrough: 1 });
    expect(stateWriteHealth(state)).toEqual({ state: "disk-full", freeBytes: 0, since: firstCheck });

    database.exec("DROP TRIGGER fail_release");
    setStateFreeBytesProbeForTests(() => 1024 ** 3);
    setSystemTime(new Date(nextCheck));
    expect(stateWriteHealth(state).state).toBe("disk-full");
    expect(remove(nextTask)).toBe(nextTask);
    expect(await updateLane("After recovery")).toBe(lane.id);
    updateTick(nextCheck, 2);

    expect(leases.all()).toEqual([]);
    expect(find(file, nextTask)).toBeUndefined();
    expect(tombstones.get(`g:${firstTask}`)).toEqual(firstTombstone);
    expect(tombstones.get(`g:${nextTask}`)).toMatchObject({ id: nextTask, project: key });
    expect(findPipelineRecord(lane.id)).toMatchObject({ stateDetail: "After recovery", createdAt: firstCheck });
    expect(readSeatTickState(key, tickFile)).toMatchObject({ lastCheckAt: nextCheck, eventsThrough: 2 });
    expect(stateWriteHealth(state).state).toBe("ok");
  } finally {
    if (previousTickFile === undefined) delete process.env.LLV_SEAT_TICK_STATE_FILE;
    else process.env.LLV_SEAT_TICK_STATE_FILE = previousTickFile;
    database.close();
    setStateFreeBytesProbeForTests(null);
    noteStateCommit();
  }
});

test("apply: the larger stamp wins per group, an equal stamp keeps the local value, and a replay or an echo raises no revision", () => {
  const { file, db } = linkedInstall();
  const id = randomUUID();
  const at = Date.now();
  expect(applyTaskRows([peerRow({ id, text: "Peer title", status: "assigned" }, at)], peerLink, { filePath: file }).changed).toBe(1);
  const received = find(file, id)!;
  expect(received.text).toBe("Peer title");
  expect(received.chosen).toBe(true);
  expect(received.machine).toBe(PEER);
  expect(received.sync!.o).toBe(installPrefix(PEER));
  const revision = readStateCollectionRevision(db, "tasks");
  expect(applyTaskRows([peerRow({ id, text: "Peer title", status: "assigned" }, at)], peerLink, { filePath: file }).changed).toBe(0);
  // Same stamp, different value: the local copy stays.
  expect(applyTaskRows([peerRow({ id, text: "Other words", status: "assigned" }, at)], peerLink, { filePath: file }).changed).toBe(0);
  expect(readStateCollectionRevision(db, "tasks")).toBe(revision);
  // Different groups edited on both sides both survive.
  edit(file, id, { color: "sky" });
  const newer = peerRow({ id, text: "Peer title", status: "done" }, at);
  newer.s.status = `${String(at + 5).padStart(13, "0")}.000.${installPrefix(PEER)}`;
  applyTaskRows([newer], peerLink, { filePath: file });
  const merged = find(file, id)!;
  expect(merged.status).toBe("done");
  expect(merged.color).toBe("sky");
  // Local look won, so the merged row differs from what the peer sent and goes back.
  expect(merged.sync!.o).toBe(installPrefix(SELF));
});

test("apply: machine is taken only from the owner's link, a handover must name the sender, and a stamp 2 hours ahead pauses with clock", () => {
  const { file } = linkedInstall();
  const own = create(file, "Runs here");
  const at = Date.now();
  // The peer claims the task with a newer stamp ending in any prefix: dropped.
  const forged = { ...peerRow({ id: own.id, text: own.text }, at + 60_000, installPrefix(SELF)), machine: PEER, handover: { to: THIRD } };
  forged.s.text = own.sync!.s.text!;
  applyTaskRows([forged], peerLink, { filePath: file });
  const after = find(file, own.id)!;
  expect(after.machine).toBe(SELF);
  expect(after.handover).toBeUndefined();
  expect(runsElsewhere(after)).toBeNull();
  // A task the peer runs, sent by the peer that runs it, may be handed on by it.
  const theirs = randomUUID();
  applyTaskRows([peerRow({ id: theirs }, at)], peerLink, { filePath: file });
  expect(runsElsewhere(find(file, theirs)!)?.code).toBe("TASK_RUNS_ELSEWHERE");
  const handed = { ...peerRow({ id: theirs }, at), machine: SELF };
  handed.s.machine = `${String(at + 1).padStart(13, "0")}.000.${installPrefix(PEER)}`;
  applyTaskRows([handed], peerLink, { filePath: file });
  expect(find(file, theirs)!.machine).toBe(SELF);
  // From here on only this machine may move it: the peer's later claim is dropped.
  const back = { ...peerRow({ id: theirs }, at), machine: PEER };
  back.s.machine = `${String(at + 2).padStart(13, "0")}.000.${installPrefix(PEER)}`;
  applyTaskRows([back], peerLink, { filePath: file });
  expect(find(file, theirs)!.machine).toBe(SELF);
  const ahead = applyTaskRows([peerRow({ id: randomUUID() }, Date.now() + 7_200_000)], peerLink, { filePath: file });
  expect(ahead).toEqual({ changed: 0, refused: "clock" });
});

test("shared project text crosses with or without an explicit chosen flag", () => {
  const { file } = linkedInstall();
  const placeholder = create(file, "CANARY-first-prompt secret words", key, false);
  expect(wire(find(file, placeholder.id)!).text).toBe("CANARY-first-prompt secret words");
  const before = find(file, placeholder.id)!.sync!.s.text!;
  edit(file, placeholder.id, { text: "CANARY-first-prompt secret words" });
  const named = find(file, placeholder.id)!;
  expect(named.chosen).toBe(true);
  expect(named.sync!.s.text! > before).toBe(true);
  expect(wire(named).text).toBe("CANARY-first-prompt secret words");
  // Later automatic titles cross under the same project consent.
  mutateTasks((tasks) => {
    const outcome = patchTask(tasks, placeholder.id, { text: "Automatic retitle" });
    if (!outcome.ok) throw new Error(outcome.error);
    return { tasks: outcome.tasks, result: null };
  }, file);
  expect(wire(find(file, placeholder.id)!).text).toBe("Automatic retitle");
});

test("wire bounds: a stored 530 000-character repository is withheld as a stub, and the largest valid row stays under 170 KB", () => {
  const { file } = linkedInstall();
  const task = create(file, "Old link");
  const oversize = mutateTasks((tasks) => {
    const index = tasks.findIndex((row) => row.id === task.id);
    tasks[index] = { ...tasks[index]!, workLinks: [{ repository: `acme/${"r".repeat(530_000)}`, number: 1, kind: "pr", addedAt: "2026-09-28T00:00:00.000Z", addedBy: "operator" }] };
    return { tasks, result: tasks[index]! };
  }, file);
  const encoded = encodeTask(oversize, { id: SELF, prefix: installPrefix(SELF) });
  expect("withheld" in encoded.row).toBe(true);
  expect(encoded.bytes).toBeLessThan(200);
  expect(() => decodeWireRow({ ...peerRow({ id: randomUUID() }, Date.now()), workLinks: [{ repository: `acme/${"r".repeat(101)}`, number: 1, kind: "pr", addedAt: "2026-09-28T00:00:00.000Z", addedBy: "operator" }] })).toThrow();
  const largest: BoardTask = { ...find(file, task.id)!, chosen: true, text: "\u0001".repeat(6_000), details: "\u0001".repeat(20_000),
    workLinks: Array.from({ length: 20 }, (_, index) => ({ repository: `${"o".repeat(39)}/${"r".repeat(100)}`, number: index + 1, kind: "pr" as const, addedAt: "2026-09-28T00:00:00.000Z", addedBy: "operator" as const })) };
  const big = encodeTask(largest, { id: SELF, prefix: installPrefix(SELF) });
  expect("withheld" in big.row).toBe(false);
  expect(big.bytes).toBeLessThanOrEqual(MAX_WIRE_ROW_BYTES);
  expect(big.bytes).toBeLessThan(PAGE_BYTES);
});

test("log and scan exports share the board's strict done expiry and preserve manual board preferences", () => {
  const { file, db } = linkedInstall();
  const self = linkedContext().self!;
  const at = Date.now();
  const recent = edit(file, create(file, "Recent completion").id, { status: "done" });
  const boundary = edit(file, create(file, "Exactly three days").id, { status: "done" });
  const old = edit(file, create(file, "Expired completion").id, { status: "done" });
  const hidden = edit(file, create(file, "Hidden active task").id, { board: "hidden" });
  mutateTasks((tasks) => ({ tasks: tasks.map((task) => ({ ...task,
    ...(task.id === recent.id ? { board: "hidden" as const } : {}),
    ...(task.id === boundary.id ? { doneAt: new Date(at - DONE_TASK_BOARD_RETENTION_MS).toISOString() } : {}),
    ...(task.id === old.id ? { doneAt: new Date(at - DONE_TASK_BOARD_RETENTION_MS - 1).toISOString() } : {}),
  })), result: null }), file);
  const filter = { self, projects: new Set([key]), skipPrefix: installPrefix(PEER), filePath: file };
  const now = spyOn(Date, "now").mockReturnValue(at);
  try {
    const log = readLogPage([0], filter);
    if (log.kind !== "page") throw new Error("resync");
    const expected = [recent.id, boundary.id, hidden.id].sort();
    expect(log.rows.map((row) => row.id).sort()).toEqual(expected);
    expect(log.cursor).toEqual([taskFeedSource(file)!.revision()]);
    expect(readLogPage(log.cursor, filter)).toMatchObject({ rows: [], more: false });
    expect(readScanPage("", filter).rows.map((row) => row.id).sort()).toEqual(expected);
    expect(loadTasks(file)).toHaveLength(4);
    expect(tombstoneCollection(db, false)?.keyRange("g:", "g:\uffff", 10) ?? []).toEqual([]);
  } finally { now.mockRestore(); }
});

test("a transaction of 201 linked tasks pages in two inside one revision, and cap-sized rows split before 200 on the byte bound; nothing repeats or is skipped", () => {
  const { file } = linkedInstall();
  const self = linkedContext().self!;
  const start = taskFeedSource(file)!.revision();
  mutateTasks((tasks) => {
    const next = tasks.slice();
    for (let i = 0; i < 201; i++) {
      const outcome = createTask(next, { project: key, text: `bulk ${i}`, placement: "unplaced", board: "hidden" }, [], { explicit: true });
      if (!outcome.ok) throw new Error(outcome.error);
      next.push(outcome.task);
    }
    return { tasks: next, result: null };
  }, file);
  const filter = { self, projects: new Set([key]), skipPrefix: installPrefix(PEER), filePath: file };
  const first = readLogPage([start], filter);
  if (first.kind !== "page") throw new Error("resync");
  expect(first.rows).toHaveLength(200);
  expect(first.more).toBe(true);
  expect(first.cursor).toHaveLength(2);
  const second = readLogPage(first.cursor, filter);
  if (second.kind !== "page") throw new Error("resync");
  expect(second.rows).toHaveLength(1);
  expect(second.more).toBe(false);
  const ids = [...first.rows, ...second.rows].map((row) => row.id);
  expect(new Set(ids).size).toBe(201);
  // Echo rule: rows whose copy equals the peer's are not served to it.
  const echo = readLogPage([start], { ...filter, skipPrefix: installPrefix(SELF) });
  expect(echo.kind === "page" && echo.rows.length).toBe(0);

  const bigStart = taskFeedSource(file)!.revision();
  mutateTasks((tasks) => {
    const next = tasks.slice();
    for (let i = 0; i < 12; i++) {
      const outcome = createTask(next, { project: key, text: "Ю".repeat(6_000), details: "Ї".repeat(20_000), placement: "unplaced", board: "hidden" }, [], { explicit: true });
      if (!outcome.ok) throw new Error(outcome.error);
      next.push(outcome.task);
    }
    return { tasks: next, result: null };
  }, file);
  const pages: string[][] = [];
  let cursor: [number] | [number, string] = [bigStart];
  for (let guard = 0; guard < 10; guard++) {
    const page = readLogPage(cursor, filter);
    if (page.kind !== "page") throw new Error("resync");
    expect(Buffer.byteLength(JSON.stringify(page.rows))).toBeLessThanOrEqual(PAGE_BYTES);
    pages.push(page.rows.map((row) => row.id));
    cursor = page.cursor;
    if (!page.more) break;
  }
  expect(pages.length).toBeGreaterThan(1);
  expect(new Set(pages.flat()).size).toBe(12);
  expect(pages.flat()).toHaveLength(12);

  // A scan of the project by key reaches every row once as well.
  const scanned: string[] = [];
  let after = "";
  for (let guard = 0; guard < 20; guard++) {
    const page = readScanPage(after, { ...filter, skipPrefix: null });
    scanned.push(...page.rows.map((row) => row.id));
    if (page.next === null) break;
    after = page.next;
  }
  expect(new Set(scanned).size).toBe(213);
});

test("tombstones apply through deleteTask, and a row arriving for a tombstoned id stays dropped", () => {
  const { file } = linkedInstall();
  const id = randomUUID();
  const at = Date.now();
  applyTaskRows([peerRow({ id }, at)], peerLink, { filePath: file });
  const gone = `${String(at + 10).padStart(13, "0")}.000.${installPrefix(PEER)}`;
  expect(applyTaskRows([{ id, project: key, gone }], peerLink, { filePath: file }).changed).toBe(1);
  expect(find(file, id)).toBeUndefined();
  expect(applyTaskRows([peerRow({ id, text: "edit after delete" }, at + 999_999)], peerLink, { filePath: file }).changed).toBe(0);
  expect(find(file, id)).toBeUndefined();
  // The tombstone is served onward from the log, not back to the peer it came from.
  const self = linkedContext().self!;
  const back = readLogPage([0], { self, projects: new Set([key]), skipPrefix: installPrefix(PEER), filePath: file });
  expect(back.kind === "page" && back.rows.some((row) => row.id === id)).toBe(false);
});

test("a linked deletion cannot erase invented provenance or commit a tombstone", async () => {
  const { admitProactiveTask, readProactiveAllowance } = await import("@/lib/tasks/proactive");
  const { candidate, context, NOW, authority } = await import("@/lib/tasks/proactive.fixture");
  const { repairLinkedTasks } = await import("./taskRepair");
  setSystemTime(NOW);
  const { file, db } = linkedInstall();
  const episode = { ...context(), project: key };
  const { task } = await admitProactiveTask({ ...candidate("linked-deletion"), project: key }, episode, file, authority());
  repairLinkedTasks(file);
  const tombstones = tombstoneCollection(db, true)!;
  const before = loadTasks(file), graves = tombstones.snapshot();
  const taskRevision = readStateCollectionRevision(db, "tasks"), graveRevision = readStateCollectionRevision(db, "task_tombstones");
  const gone = `${String(NOW + 10).padStart(13, "0")}.000.${installPrefix(PEER)}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(() => applyTaskRows([{ id: task.id, project: key, gone }], peerLink, { filePath: file, now: NOW })).toThrow("retains its provenance");
    expect(loadTasks(file)).toEqual(before);
    expect(tombstones.snapshot()).toEqual(graves);
    expect(readStateCollectionRevision(db, "tasks")).toBe(taskRevision);
    expect(readStateCollectionRevision(db, "task_tombstones")).toBe(graveRevision);
    expect(readProactiveAllowance(key, episode.startedAt, NOW, file)).toEqual({ episodeUsed: 1, rollingUsed: 1 });
  }
});

test("with no project linked nothing is stamped and no tombstone collection is created", () => {
  const { file, db } = linkedInstall({ link: false });
  const task = create(file, "Shared on one side only");
  expect(task.sync).toBeUndefined();
  mutateLinkedTasks((tasks, sync) => {
    expect(sync).toBeNull();
    return { tasks: tasks.filter((row) => row.id !== task.id), result: null };
  }, file);
  expect(readStateCollectionRevision(db, "task_tombstones")).toBeNull();
});

test("shared admission titles cross while their sources and assignments stay local", async () => {
  const { file } = linkedInstall();
  const { ensureTaskMembership } = await import("@/lib/tasks/membership");
  const made = mutateTasks((tasks) => {
    const launch = ensureTaskMembership(tasks, { project: key, origin: { kind: "launch", key: "attempt-canary" }, title: "CANARY-launch-prompt", identity: { launchId: "launch-canary", conversationId: "conversation_canary" } });
    if (!launch.ok) throw new Error(launch.error);
    const pipeline = ensureTaskMembership(launch.tasks, { project: key, origin: { kind: "pipeline", key: "lane-canary" }, title: "CANARY-pipeline-goal", identity: { launchId: "launch-stage", conversationId: "conversation_stage" }, titled: true });
    if (!pipeline.ok) throw new Error(pipeline.error);
    const curator = createTask(pipeline.tasks, { project: key, text: "CANARY-curator-line", placement: "unplaced", source: { path: "/sessions/x.jsonl", ts: null, text: "CANARY-curator-line", fingerprint: "f", engine: "claude" } });
    if (!curator.ok) throw new Error(curator.error);
    return { tasks: curator.tasks, result: [...launch.created, ...pipeline.created, curator.task.id] };
  }, file);
  expect(made).toHaveLength(3);
  for (const id of made) {
    const row = wire(find(file, id)!);
    expect(row.text).toBe(find(file, id)!.text);
    expect(row).not.toHaveProperty("source");
    expect(row).not.toHaveProperty("assignments");
  }
});

/* The rollback check: a release from before this change reads the same
   database. Its store is taken from the merge base with main and loaded
   beside the current modules. */
const mergeBase = (() => {
  const base = spawnSync("git", ["merge-base", "HEAD", "origin/main"], { encoding: "utf8" });
  if (base.status !== 0) return null;
  const source = spawnSync("git", ["show", `${base.stdout.trim()}:src/lib/tasks/store.ts`], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return source.status === 0 && !source.stdout.includes("taskSyncWrite") ? source.stdout : null;
})();
test.skipIf(mergeBase === null)("a release reading the database without the change still loads the task list", async () => {
  const { file } = linkedInstall();
  const kept = create(file, "Kept");
  const gone = create(file, "Deleted");
  mutateTasks((tasks) => {
    const removed = deleteTask(tasks, gone.id);
    if (!removed.ok) throw new Error(removed.error);
    return { tasks: removed.tasks, result: null };
  }, file);
  applyTaskRows([peerRow({ id: randomUUID(), text: "From the peer" }, Date.now())], peerLink, { filePath: file });
  const older = path.join(import.meta.dir, "../tasks", `rollbackStore.${process.pid}.tmp.ts`);
  fs.writeFileSync(older, mergeBase!);
  try {
    const store = await import(older) as typeof import("@/lib/tasks/store");
    const loaded = store.loadTasks(file);
    expect(loaded.map((task) => task.text).sort()).toEqual(["From the peer", "Kept"]);
    expect(loaded.find((task) => task.id === kept.id)?.machine).toBe(SELF);
  } finally {
    fs.rmSync(older, { force: true });
  }
});


test("peer arrivals preserve membership, bound bands, and repair legacy done arrivals once without losing fields", () => {
  const { file, db } = linkedInstall();
  const at = Date.now();
  const legacy = peerRow({ id: randomUUID(), status: "done", details: "Keep the evidence" }, at);
  // The pre-fix receiver stored this shape, with no board field.
  mutateTasks(() => ({ tasks: [{ ...legacy, assignments: [], chosen: true, sync: { s: legacy.s, o: installPrefix(PEER) } }], result: null }), file);
  mutateTasksFile((state) => ({ state: { ...state, recentCreates: [{ clientRequestId: "legacy-arrival-receipt", taskId: legacy.id }] }, result: null }), file);
  const receipts = loadTasksFile(file).recentCreates;
  const before = find(file, legacy.id)!;
  const privateTask = create(file, "Local completed task");
  edit(file, privateTask.id, { status: "done" });
  const done = peerRow({ id: randomUUID(), status: "done" }, at);
  const hidden = peerRow({ id: randomUUID(), board: "hidden" }, at);
  const shown = peerRow({ id: randomUUID(), status: "done", board: "shown" }, at);
  const decode = (row: WireTask) => decodeWireRow(row);
  // Encoding and decoding must carry membership, including hidden open tasks.
  const hiddenWire = encodeTask({ ...before, id: hidden.id, status: "inbox", board: "hidden" }, { id: PEER, prefix: installPrefix(PEER) }).row;
  applyTaskRows([done, decode(hiddenWire as WireTask), decode(shown)], peerLink, { filePath: file });
  expect(find(file, done.id)!.board).toBe("hidden");
  expect(find(file, hidden.id)!.board).toBe("hidden");
  expect(find(file, shown.id)!.board).toBe("shown");
  const repaired = find(file, legacy.id)!;
  const { board: _board, boardAutoHidden: _automatic, revision: _revision, ...rest } = repaired as TaskWithRevision;
  const { revision: _oldRevision, ...originalFields } = before as TaskWithRevision;
  expect(rest).toEqual(originalFields);
  expect(repaired.board).toBe("hidden");
  expect(repaired.boardAutoHidden).toBe(true);
  expect(loadTasksFile(file).recentCreates).toEqual(receipts);
  expect(find(file, privateTask.id)!.board).toBeUndefined();
  const marker = loadTasksFile(file).migrations;
  expect(Object.keys(marker ?? {}).some((name) => name.includes("linkedArrivals"))).toBe(true);
  // Fill the shown band allowance, then keep every overflow task off-board.
  mutateTasks((tasks) => {
    let next = tasks;
    while (countBoardTasks(next, key, () => false) < BOARD_TASKS_PER_PROJECT_LIMIT) {
      const result = createTask(next, { project: key, text: "Local band", placement: "unplaced" });
      if (!result.ok) throw new Error(result.error);
      next = result.tasks;
    }
    return { tasks: next, result: null };
  }, file);
  const overflow = [peerRow({ id: randomUUID(), board: "shown" }, at), peerRow({ id: randomUUID() }, at)];
  applyTaskRows(overflow, peerLink, { filePath: file });
  expect(countBoardTasks(loadTasks(file), key, () => false)).toBe(BOARD_TASKS_PER_PROJECT_LIMIT);
  for (const row of overflow) expect(find(file, row.id)!.board).toBe("hidden");
  // A later local choice is preserved; replaying the repair changes no revision.
  edit(file, shown.id, { board: "hidden" });
  edit(file, legacy.id, { board: "shown" });
  const revision = readStateCollectionRevision(db, "tasks");
  applyTaskRows([], peerLink, { filePath: file });
  expect(readStateCollectionRevision(db, "tasks")).toBe(revision);
  expect(find(file, legacy.id)!.board).toBe("shown");
  expect(loadTasksFile(file).migrations).toEqual(marker);
  expect(loadTasks(file)).toHaveLength(BOARD_TASKS_PER_PROJECT_LIMIT + 5);
  // A new process has no in-memory guard: the durable marker must still win.
  mutateTasks((tasks) => {
    for (const task of tasks) if (task.id === legacy.id) delete task.board;
    return { tasks, result: null };
  }, file);
  const afterChoice = readStateCollectionRevision(db, "tasks");
  const replay = spawnSync(process.execPath, ["-e", 'import { repairLinkedTasks } from "./src/lib/links/taskRepair.ts"; repairLinkedTasks(process.argv[1]);', file], {
    cwd: process.cwd(), env: { ...process.env }, encoding: "utf8", timeout: 15_000,
  });
  expect(replay.status).toBe(0);
  expect(readStateCollectionRevision(db, "tasks")).toBe(afterChoice);
  expect(find(file, legacy.id)!.board).toBeUndefined();
  expect(loadTasksFile(file).recentCreates).toEqual(receipts);
});


test("a bounded prototype write retains linked watermarks, no-op revisions and peer rows", () => {
  setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
  const { file } = linkedInstall();
  const task = create(file, "Prototype task");
  const round: PrototypeReviewRound = { id: `pr_${"c".repeat(32)}`, taskId: task.id, project: key, title: "Layout",
    createdAt: "2026-10-01T00:00:00.000Z", source: { conversationId: null }, publicationKey: "fixture", inputDigest: "fixture", variants: [] };
  mutateTasks(tasks => { tasks.find(t => t.id === task.id)!.prototypeReviews = [round]; return { tasks, result: undefined }; }, file);
  const future = peerRow({ id: THIRD, text: "Future peer" }, Date.parse("2026-10-01T00:00:01.000Z"));
  expect(applyTaskRows([decodeWireRow(future)], peerLink, { filePath: file }).changed).toBe(1);
  const peer = find(file, future.id)!;
  const initial = find(file, task.id)!;
  mutateTaskPrototypeRound(task.id, round.id, held => { held!.title = "Updated layout"; }, file);
  const changed = find(file, task.id)!;
  expect(changed.prototypeReviews![0]!.title).toBe("Updated layout");
  expect(changed.sync!.s.text! > peer.sync!.s.text!).toBe(true);
  expect(taskRevision(changed)).not.toBe(taskRevision(initial));
  expect(find(file, peer.id)).toEqual(peer);
  mutateTaskPrototypeRound(task.id, round.id, () => {}, file);
  expect(find(file, task.id)).toEqual(changed);
  expect(() => mutateTaskPrototypeRound(task.id, round.id, held => { held!.title = "Discarded"; throw new Error("refused"); }, file)).toThrow("refused");
  expect(find(file, task.id)).toEqual(changed);
  mutateTaskPrototypeRound(task.id, round.id, held => {
    held!.telegramPost = { key: "fixture-post", state: "sent", at: "2026-10-01T00:00:00.000Z" };
  }, file);
  const bookkeeping = find(file, task.id)!;
  expect(bookkeeping.sync!.s).toEqual(changed.sync!.s);
  expect(find(file, peer.id)).toEqual(peer);
});

test("linked prototype stamps include aliased peer rows and preserve exact legacy milliseconds", () => {
  setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
  const { file, db } = linkedInstall();
  const task = create(file, "Prototype task");
  const peer = create(file, "Legacy peer");
  const round: PrototypeReviewRound = { id: `pr_${"d".repeat(32)}`, taskId: task.id, project: key, title: "Before",
    createdAt: "2026-10-01T00:00:00.000Z", source: { conversationId: null }, publicationKey: "alias-watermark", inputDigest: "fixture", variants: [] };
  mutateTasks(tasks => { tasks.find(t => t.id === task.id)!.prototypeReviews = [round]; return { tasks, result: undefined }; }, file);
  const database = new Database(db);
  const legacy = { id: peer.id, project: "old-project", machine: PEER, text: "Legacy peer", status: "inbox", placement: "unplaced",
    assignments: [], createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.004Z" };
  database.query("UPDATE state_rows SET value_json=? WHERE collection='tasks' AND row_key=?").run(JSON.stringify(legacy), `t:${peer.id}`);
  database.close();
  try {
    expect(persistProjectAliases([
      { source: "old-project", target: "middle-project", displayName: "Widget" },
      { source: "middle-project", target: key, displayName: "Widget" },
    ])).toBe(true);
    mutateTaskPrototypeRound(task.id, round.id, held => { held!.title = "After"; }, file);
    expect(find(file, task.id)!.sync!.s.text).toBe("1790812800004.001." + installPrefix(SELF));
    const peerDatabase = new Database(db);
    const unchanged = peerDatabase.query<{ value_json: string }, [string]>("SELECT value_json FROM state_rows WHERE collection='tasks' AND row_key=?").get(`t:${peer.id}`)!;
    peerDatabase.close();
    expect(JSON.parse(unchanged.value_json)).toEqual(legacy);
  } finally { resetProjectAliasesForTests(); }
});

test("an owner replay fills Waiting without echoing, changing status or accepting a third party's wait", () => {
  setSystemTime(new Date("2026-10-17T00:00:00Z"));
  const { file } = linkedInstall();
  const id = ["abcd1234", "0000", "4000", "8000", "000000000001"].join("-");
  const peer = { id: PEER, prefix: peerLink.prefix };
  const held: BoardTask = { id, project: key, text: "Peer work", status: "blocked", placement: "unplaced", machine: PEER,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), assignments: [],
    hold: { kind: "operator", note: "Choose a format", since: new Date().toISOString(), by: "agent" } };
  const row = (peerTaskWireVersion: number) => decodeWireRow(encodeTask(held, peer, { peerTaskWireVersion }).row);
  const old = row(7);
  const current = row(8);
  const apply = (incoming: typeof old, link = peerLink) => applyTaskRows([incoming], link, { filePath: file }).changed;
  expect(apply(old)).toBe(1);
  const legacy = find(file, id)!;
  expect(legacy.operatorWait).toBeUndefined();
  expect(withPrototypeReviewSummaries([legacy])[0]).toMatchObject({ runsHere: false, machine: PEER, status: "blocked" });
  expect(apply(current, { ...peerLink, install: THIRD, prefix: installPrefix(THIRD) })).toBe(0);
  const revision = taskFeedSource(file)!.revision();
  expect(apply(current)).toBe(1);
  expect(readLogPage([revision], { filePath: file, self: { id: SELF, prefix: installPrefix(SELF) },
    projects: peerLink.projects, skipPrefix: peerLink.prefix, peerTaskWireVersion: 8 })).toMatchObject({ kind: "page", rows: [] });
  const marked = find(file, id)!;
  expect(marked.hold).toBeUndefined();
  expect(marked.sync).toEqual(legacy.sync);
  expect(marked.sync!.o).toBe(peerLink.prefix);
  expect(withPrototypeReviewSummaries([marked])[0]).toMatchObject({ operatorWait: true, runsHere: false, status: "blocked" });
  expect(apply(current)).toBe(0);
  expect(taskRevision(find(file, id)!)).toBe(taskRevision(marked));
  const edited = edit(file, id, { text: "Revised work" });
  expect(edited.sync!.o).toBe(installPrefix(SELF));
  const acknowledged = wire(edited);
  expect(acknowledged).not.toHaveProperty("operatorWait");
  expect(apply(acknowledged)).toBe(1);
  expect(find(file, id)!.sync!.o).toBe(peerLink.prefix);
  expect(apply({ ...acknowledged, operatorWait: true })).toBe(1);
  const fresh = peerRow({ id: THIRD, status: "blocked", operatorWait: true }, Date.now() + 50);
  expect(apply({ ...fresh, id: SELF, machine: THIRD })).toBe(1);
  expect(find(file, SELF)!.operatorWait).toBeUndefined();
  expect(apply(fresh)).toBe(1);
  expect(find(file, THIRD)).toMatchObject({ machine: PEER, status: "blocked", operatorWait: true });
  const later = peerRow({ id, status: "blocked" }, Date.now() + 100);
  expect(apply(later)).toBe(1);
  expect(apply(current)).toBe(0);
  expect(find(file, id)!.operatorWait).toBeUndefined();
  expect(apply({ ...later, operatorWait: true })).toBe(1);
  expect(apply(peerRow({ id, machine: SELF, status: "blocked" }, Date.now() + 200))).toBe(1);
  const local = find(file, id)!;
  expect(local.operatorWait).toBeUndefined();
  expect(withPrototypeReviewSummaries([local])[0]).toMatchObject({ runsHere: true, status: "blocked" });
});

for (const [scenario, version] of [["return to Waiting", 8], ["concurrent holds", 8], ["return to Waiting", 7]] as const) {
  test(`owner answers a peer status change once after ${scenario} (v${version})`, () => {
    const now = Date.parse("2026-10-17T00:00:00Z");
    setSystemTime(now);
    const owner = linkedInstall();
    const id = create(owner.file, "Check the schedule", key, true, () => THIRD).id;
    const hold = { kind: "operator", note: "Choose a time" };
    const concurrent = scenario === "concurrent holds";
    if (!concurrent) edit(owner.file, id, { hold });
    const self = { id: SELF, prefix: installPrefix(SELF) };
    const ownerLink = { ...peerLink, key: `peer:${SELF}`, install: SELF, prefix: self.prefix };
    const filter = { filePath: owner.file, self, projects: peerLink.projects, skipPrefix: peerLink.prefix, peerTaskWireVersion: version };
    const initial = encodeTask(find(owner.file, id)!, self, filter).row;
    const peer = linkedInstall({ reverse: true });
    const receive = (row: WireRow) => applyTaskRows([decodeWireRow(row)], ownerLink, { filePath: peer.file }).changed;
    expect(receive(initial)).toBe(1);
    const remote = { id: PEER, prefix: peerLink.prefix };
    const send = (task: BoardTask) => {
      const row = encodeTask(task, remote, { peerTaskWireVersion: version }).row;
      expect(row).not.toHaveProperty("operatorWait");
      owner.activate();
      expect(applyTaskRows([decodeWireRow(row)], peerLink, { filePath: owner.file }).changed).toBe(1);
    };
    if (concurrent) {
      owner.activate();
      edit(owner.file, id, { hold });
    } else {
      expect(find(peer.file, id)!.operatorWait).toBe(version === 8 ? true : undefined);
      send(edit(peer.file, id, { status: "assigned" }));
      expect(find(owner.file, id)!.status).toBe("assigned");
    }
    const before = taskFeedSource(owner.file)!.revision();
    peer.activate();
    setSystemTime(now + 1000);
    const blocked = edit(peer.file, id, { status: "blocked", hold: { ...hold, note: "Confirm the time" } });
    expect(blocked.operatorWait).toBeUndefined();
    const sent = taskFeedSource(peer.file)!.revision();
    send(blocked);
    expect(find(owner.file, id)).toMatchObject({ status: "blocked", hold, sync: { s: blocked.sync!.s } });
    const response = readLogPage([before], filter);
    if (response.kind !== "page") throw new Error("Expected an incremental answer");
    expect(response.rows).toHaveLength(1);
    const answer = response.rows[0]!;
    if (version === 8) expect(answer).toHaveProperty("operatorWait", true);
    else expect(answer).not.toHaveProperty("operatorWait");
    expect(readLogPage(response.cursor, filter)).toMatchObject({ kind: "page", rows: [], more: false });

    peer.activate();
    expect(receive(answer)).toBe(version === 8 ? 1 : 0);
    const updated = find(peer.file, id)!;
    expect(updated.sync!.s).toEqual(blocked.sync!.s);
    expect(taskBoardStatus(withPrototypeReviewSummaries([updated])[0]!)).toBe(version === 8 ? "blocked" : "inbox");
    expect(receive(answer)).toBe(0);
    expect(readLogPage([sent], { ...filter, filePath: peer.file, self: remote, skipPrefix: self.prefix }))
      .toMatchObject({ kind: "page", rows: [], more: false });
  });
}

test("push and pull negotiate operator waits across upgrades, saved cursors and rollback", async () => {
  setSystemTime(new Date("2026-10-17T00:00:00Z"));
  const { file } = linkedInstall();
  const self = { id: SELF, prefix: installPrefix(SELF) };
  const link = { id: PEER, install: PEER, store: THIRD };
  const grant: Grant = { id: PEER, install: PEER, label: "Peer", hash: "", scopes: [], created: Date.now(),
    lastUsed: null, requests: 0, movedAt: null, flushedAt: null };
  writeGrants({ v: 1, codes: [], grants: [grant] });
  const held = edit(file, create(file, "Check the schedule").id, { hold: { kind: "operator", note: "Choose a time" } });
  const projects = new Set([key]);
  const tasks = { after: null, scan: { p: [key], after: "" } };
  try {
    for (const version of [7, 8, 7]) {
      const answer = await serveTasks(grant, { taskWireVersion: version, tasks }, true);
      if ("error" in answer) throw new Error(answer.error);
      expect((answer.parts.tasks as { rows: WireRow[] }).rows).toEqual([encodeTask(held, self, { peerTaskWireVersion: version }).row]);
    }
    const client = new TaskExchange(link, self);
    const first = await client.request(projects);
    expect(first.push?.rows).toEqual([encodeTask(held, self, { peerTaskWireVersion: 0 }).row]);
    await client.accept({ taskWireVersion: 7, ack: { push: null } }, projects);
    const legacy = await client.request(projects);
    expect(legacy.push?.rows).toEqual([encodeTask(held, self, { peerTaskWireVersion: 7 }).row]);
    await client.accept({ taskWireVersion: 8, ack: { push: null } }, projects);
    expect((await client.request(projects)).push?.rows).toEqual([wire(held)]);
    // The old initiator had already seen the v8 advertisement.
    writeTaskCursor(PEER, THIRD, { pull: [0], pushed: [0], pullCovered: [key], pushCovered: [key], boardReplayVersion: 1 }, 8);
    const upgraded = new TaskExchange(link, self);
    await upgraded.accept({ taskWireVersion: 8 }, projects);
    expect(await upgraded.request(projects)).toMatchObject({ tasks, push: { rows: [wire(held)] } });
    upgraded.save();
    const restarted = new TaskExchange(link, self);
    restarted.begin();
    expect((await restarted.request(projects)).push).toBeUndefined();
    expect(restarted.pending()).toBe(true);
    await restarted.accept({ taskWireVersion: 7 }, projects);
    expect((await restarted.request(projects)).push?.rows).toEqual([encodeTask(held, self, { peerTaskWireVersion: 7 }).row]);
  } finally { await shutdownTaskPageWorker(); }
});
