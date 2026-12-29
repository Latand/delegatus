import { afterAll, afterEach, expect, spyOn, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";

import type { RoleMemoryRule } from "@/lib/memory/roleTypes";
import type { BoardTask } from "@/lib/tasks/types";
import type { LogPage } from "../taskFeed";

const original = process.env.LLV_STATE_DIR;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-export-"));
process.env.LLV_STATE_DIR = root;
const roleViewSource = await import("@/lib/memory/roleViewSource");
const { mutateTasks } = await import("@/lib/tasks/store");
const { roleMemoryCollection, withoutStoredLessonsIn } = await import("@/lib/memory/roleStore");
const { persistProjectAliases } = await import("@/lib/projects/aliases");
const { TaskExchange } = await import("../taskExchange");
const { installPrefix } = await import("../stamp");
const { readScanPage } = await import("../taskFeed");
const fixtureId = (prefix: string, suffix: string) => [prefix, "0000", "4000", "8000", suffix].join("-");
const selfId = fixtureId("10000000", "000000000001");
const peerId = fixtureId("20000000", "000000000002");
const self = { id: selfId, prefix: installPrefix(selfId) };
const peer = { id: peerId, install: peerId, store: fixtureId("30000000", "000000000003") };
const project = `repo-${"a".repeat(32)}`;
const at = "2026-10-16T00:00:00.000Z";
const lesson = "Preserve the cobalt river fixture whenever the sample is renewed.";
afterEach(async () => {
  // A worker is scoped to this root and releases it before cleanup.
  const worker = await import("../taskPageWorker").catch(() => null);
  await worker?.shutdownTaskPageWorker();
  setSystemTime();
});
afterAll(() => {
  if (original === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = original;
  fs.rmSync(root, { recursive: true, force: true });
});
function fixture(count = 3) {
  const collection = roleMemoryCollection(true)!;
  collection.boundedPatch(1, tx => tx.put({ kind: "rule", id: "fixture", scope: "machine", rule: lesson,
    why: "Fixture provenance remains on this installation.", state: "active", hints: [], source: {} as RoleMemoryRule["source"], createdAt: at, changedAt: at }));
  const tasks: BoardTask[] = Array.from({ length: count }, (_, index) => ({
    id: `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`, project, text: `Sample ${index}: ${lesson}`,
    details: `Nested description: ${lesson}`, status: "inbox", placement: "unplaced", assignments: [], sources: [], createdAt: at, updatedAt: at,
  }));
  mutateTasks(() => ({ tasks, result: null }), path.join(root, "tasks.json"));
  return { root, collection, tasks, exchange: new TaskExchange(peer, self), projects: new Set([project]) };
}

test("export payload keeps the fixed fixture bytes and carries task text as written, learned rules included", async () => {
  const f = fixture();
  const expected = readScanPage("", { self, projects: f.projects, skipPrefix: null, includeBoard: false, includePrototypeReview: false, peerTaskWireVersion: 0 });
  const result = await f.exchange.request(f.projects);
  const bytes = JSON.stringify(result.push?.rows);
  expect(bytes).toBe(JSON.stringify(expected.rows));
  // A linked installation is the same operator's: nothing is withheld on this wire.
  expect(bytes).toContain(lesson);
  expect(bytes).not.toContain("[learned rule]");
  expect(createHash("sha256").update(bytes).digest("hex")).toBe("1a104e13d04020362b006c188d19e80bd47f7e98e6f5e4f9af1729874120764d");
});

test("unchanged failing exchange reuses its page without cloning memory per task", async () => {
  const f = fixture(40);
  const snapshot = spyOn(f.collection, "snapshot");
  try {
    const first = await f.exchange.request(f.projects);
    const calls = snapshot.mock.calls.length;
    const second = await f.exchange.request(f.projects); // no acknowledgement: failed/malformed peer
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(snapshot.mock.calls.length - calls).toBe(0);
    expect(calls).toBeLessThanOrEqual(1);
  } finally { snapshot.mockRestore(); }
});

test("an unacknowledged export retry observes alias-only project succession", async () => {
  const f = fixture(1);
  const source = "dir-alias-source";
  const target = `repo-${"b".repeat(32)}`;
  mutateTasks(() => ({ tasks: f.tasks.map(task => ({ ...task, project: source })), result: null }), path.join(root, "tasks.json"));
  const linked = new Set([target]);
  const first = await f.exchange.request(linked);
  expect(first.push?.rows).toEqual([]);

  expect(persistProjectAliases([{ source, target, displayName: "Alias fixture" }])).toBe(true);

  const retry = await f.exchange.request(linked);
  const fresh = readScanPage("", { self, projects: linked, skipPrefix: null, includeBoard: false, includePrototypeReview: false, peerTaskWireVersion: 0 });
  expect(retry.push?.rows).toEqual(fresh.rows);
  expect(retry.push?.rows).toHaveLength(1);
});

test("an unacknowledged export retry observes recovery-only project succession", async () => {
  const f = fixture(1);
  const source = "dir-recovery-source";
  const target = `repo-${"c".repeat(32)}`;
  mutateTasks(() => ({ tasks: f.tasks.map(task => ({ ...task, project: source })), result: null }), path.join(root, "tasks.json"));
  const linked = new Set([target]);
  const first = await f.exchange.request(linked);
  expect(first.push?.rows).toEqual([]);

  const { worktreeRecoveryCollection } = await import("@/lib/projects/worktreeRecoveryStore");
  worktreeRecoveryCollection().boundedPatch(1, tx => tx.put({ source, target, displayName: "Recovery fixture", cwd: "/fixture/worktree",
    repo: "/fixture/repo", worktree: "fixture", event: { type: "project_moved", id: "recovery-fixture", seq: 1,
      at, state: "completed", summary: "Fixture succession", project: target, pipelineId: null, stageId: null,
      attempt: null, conversationId: null, role: null } }));

  const retry = await f.exchange.request(linked);
  const fresh = readScanPage("", { self, projects: linked, skipPrefix: null, includeBoard: false, includePrototypeReview: false, peerTaskWireVersion: 0 });
  expect(retry.push?.rows).toEqual(fresh.rows);
  expect(retry.push?.rows).toHaveLength(1);
});

test("matcher reads the rule texts once per revision and refreshes after a rule write", () => {
  const f = fixture(); const snapshot = spyOn(f.collection, "snapshot"), texts = spyOn(roleViewSource, "storedRuleTexts");
  try {
    for (let index = 0; index < 10; index++) expect(withoutStoredLessonsIn({ text: lesson }).text).toBe("[learned rule].");
    expect(texts).toHaveBeenCalledTimes(1);
    f.collection.boundedPatch(2, tx => tx.put({ ...tx.get("r:fixture")!, rule: "Another fixture rule covers the silver orchard." } as RoleMemoryRule));
    expect(withoutStoredLessonsIn({ text: "Another fixture rule covers the silver orchard." }).text).toBe("[learned rule].");
    expect(texts).toHaveBeenCalledTimes(2);
    // The matcher takes rule rows alone: no whole read of the collection.
    expect(snapshot).not.toHaveBeenCalled();
  } finally { snapshot.mockRestore(); texts.mockRestore(); }
});

test("a replaced privacy database with unchanged size and mtime cannot reuse its old matcher", () => {
  const f = fixture();
  const directory = fs.mkdtempSync(path.join(root, "replacement-"));
  const filename = path.join(directory, "state.sqlite");
  const replacement = path.join(directory, "replacement.sqlite");
  const changedLesson = "Another fixture rule covers the silver orchard.";
  process.env.LLV_STATE_DIR = directory;
  try {
    const collection = roleMemoryCollection(true)!;
    collection.boundedPatch(1, tx => tx.put(f.collection.get("r:fixture")!));
    const database = new Database(filename);
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    database.close();
    // A compacted copy can have a different page count. Use the same image
    // to exercise a replacement with unchanged length and timestamp.
    fs.copyFileSync(filename, replacement);
    const other = new Database(replacement);
    const row = collection.get("r:fixture")!;
    other.query("UPDATE state_rows SET value_json = ? WHERE collection = ? AND row_key = ?")
      .run(JSON.stringify({ ...row, rule: changedLesson }), "role_memory", "r:fixture");
    other.close();
    expect(fs.statSync(replacement).size).toBe(fs.statSync(filename).size);
    const stamp = new Date(at);
    fs.utimesSync(filename, stamp, stamp);
    fs.utimesSync(replacement, stamp, stamp);
    expect(withoutStoredLessonsIn({ text: lesson }).text).toBe("[learned rule].");
    fs.renameSync(filename, path.join(directory, "previous.sqlite"));
    fs.renameSync(replacement, filename);
    expect(withoutStoredLessonsIn({ text: changedLesson }).text).toBe("[learned rule].");
  } finally { process.env.LLV_STATE_DIR = root; }
});

test("the worker reuses encoded pages, invalidates task and capability changes, and ignores a lesson change", async () => {
  const f = fixture();
  const { TaskPageWorker } = await import("../taskPageWorker");
  const worker = new TaskPageWorker();
  const filter = { self, projects: f.projects, skipPrefix: null, includeBoard: false, includePrototypeReview: false, peerTaskWireVersion: 0 };
  try {
    const first = await worker.build({ kind: "scan", after: "" }, filter);
    expect(first.builds).toBe(1);
    const retry = await worker.build({ kind: "scan", after: "" }, filter);
    expect(retry.builds).toBe(1);
    expect(JSON.stringify(retry.page)).toBe(JSON.stringify(first.page));
    mutateTasks(() => ({ tasks: f.tasks.map(task => ({ ...task, text: "Another fixture rule covers the silver orchard." })), result: null }));
    const changed = await worker.build({ kind: "scan", after: "" }, filter);
    expect(changed.builds).toBe(2);
    expect(JSON.stringify(changed.page)).toContain("silver orchard");
    f.collection.boundedPatch(2, tx => tx.put({ ...tx.get("r:fixture")!, rule: "Another fixture rule covers the silver orchard." } as RoleMemoryRule));
    // The page holds no lesson check, so a new lesson neither rebuilds nor rewrites it.
    const afterLesson = await worker.build({ kind: "scan", after: "" }, filter);
    expect(afterLesson.builds).toBe(2);
    expect(JSON.stringify(afterLesson.page)).toContain("silver orchard");
    expect((await worker.build({ kind: "scan", after: "" }, { ...filter, includeBoard: true })).builds).toBe(3);
  } finally { await worker.shutdown(); }
});

test("a failed worker withholds export and a fresh worker retries successfully", async () => {
  const f = fixture();
  const { TaskPageWorker, taskPageWorkerLaunch } = await import("../taskPageWorker");
  const runtime = { launch: { executable: process.execPath, workerPath: path.join(root, "absent-worker.ts") } };
  const worker = new TaskPageWorker(runtime);
  const filter = { self, projects: f.projects, skipPrefix: null };
  try {
    await expect(worker.build({ kind: "scan", after: "" }, filter)).rejects.toMatchObject({ code: "LESSON_PRIVACY_UNAVAILABLE" });
    runtime.launch = taskPageWorkerLaunch();
    const answer = await worker.build({ kind: "scan", after: "" }, filter);
    expect("rows" in answer.page && answer.page.rows.length).toBe(3);
    expect(JSON.stringify(answer.page)).toContain(lesson);
    await worker.shutdown();
    await expect(worker.build({ kind: "scan", after: "" }, filter)).rejects.toMatchObject({ failure: "worker-shutdown" });
    const fresh = new TaskPageWorker(runtime);
    try {
      const restarted = await fresh.build({ kind: "scan", after: "" }, filter);
      expect(restarted.builds).toBe(1);
      expect(restarted.page).toEqual(answer.page);
    } finally { await fresh.shutdown(); }
  } finally { await worker.shutdown(); }
});

test("scan and log payloads keep the same bytes through the worker", async () => {
  const f = fixture();
  const { taskFeedSource } = await import("@/lib/tasks/store");
  const { readLogPage } = await import("../taskFeed");
  const { readLogPageInWorker, readScanPageInWorker } = await import("../taskPageWorker");
  const start = taskFeedSource()!.revision();
  mutateTasks(() => ({ tasks: f.tasks.map(task => ({ ...task, text: `Changed: ${lesson}` })), result: null }));
  for (const peerTaskWireVersion of [0, 3, 7]) {
    const filter = { self, projects: f.projects, skipPrefix: null, peerTaskWireVersion };
    expect(JSON.stringify(await readScanPageInWorker("", filter))).toBe(JSON.stringify(readScanPage("", filter)));
    expect(JSON.stringify(await readLogPageInWorker([start], filter))).toBe(JSON.stringify(readLogPage([start], filter)));
  }
});

test("cached pages expire at the done deadline and the LRU evicts its oldest scope", async () => {
  const f = fixture();
  const { DONE_TASK_BOARD_RETENTION_MS } = await import("@/lib/tasks/boardVisibility");
  const { TaskPageBuilder } = await import("../taskPageBuild");
  const now = Date.parse(at) + DONE_TASK_BOARD_RETENTION_MS;
  setSystemTime(new Date(now));
  mutateTasks(() => ({ tasks: f.tasks.map(task => ({ ...task, status: "done" as const, doneAt: at, doneAdmissions: [] })), result: null }));
  const builder = new TaskPageBuilder();
  const filter = { self, projects: [project], skipPrefix: null };
  const first = builder.build({ kind: "scan", after: "", filter });
  expect("rows" in first.page && first.page.rows.length).toBe(3);
  expect(builder.build({ kind: "scan", after: "", filter }).builds).toBe(1);
  setSystemTime(new Date(now + 1));
  const expired = builder.build({ kind: "scan", after: "", filter });
  expect("rows" in expired.page && expired.page.rows).toEqual([]);
  // Empty, disjoint scopes still consume an entry and must evict deterministically.
  for (let index = 0; index < 17; index++) builder.build({ kind: "scan", after: "", filter: { ...filter, projects: [`repo-${String(index).padStart(32, "0")}`] } });
  const before = builder.build({ kind: "scan", after: "", filter: { ...filter, projects: ["repo-" + "0".repeat(32)] } });
  expect(before.builds).toBeGreaterThan(19);
});

test("worker eligibility follows the caller clock and unchanged scanner observations reuse pages", async () => {
  const f = fixture();
  const { TaskPageWorker } = await import("../taskPageWorker");
  const { DONE_TASK_BOARD_RETENTION_MS } = await import("@/lib/tasks/boardVisibility");
  const { TaskPageBuilder } = await import("../taskPageBuild");
  mutateTasks(() => ({ tasks: f.tasks.map(task => ({ ...task, status: "done" as const, doneAt: at, doneAdmissions: [] })), result: null }));
  const now = Date.parse(at) + DONE_TASK_BOARD_RETENTION_MS;
  const filter = { self, projects: f.projects, skipPrefix: null, now };
  const worker = new TaskPageWorker();
  try {
    const live = await worker.build({ kind: "scan", after: "" }, filter);
    expect("rows" in live.page && live.page.rows.length).toBe(3);
    const expired = await worker.build({ kind: "scan", after: "" }, { ...filter, now: now + 1 });
    expect("rows" in expired.page && expired.page.rows).toEqual([]);
  } finally { await worker.shutdown(); }
  const builder = new TaskPageBuilder();
  const request = { kind: "scan" as const, after: "", now, filter: { self, projects: [project], skipPrefix: null }, files: [] };
  const first = builder.build(request);
  expect(builder.build({ ...request, files: [] }).builds).toBe(first.builds);
});

test("pending omission sweeps advance across repeated unchanged log requests", async () => {
  const f = fixture(600);
  const { taskFeedSource } = await import("@/lib/tasks/store");
  const { DONE_TASK_BOARD_RETENTION_MS } = await import("@/lib/tasks/boardVisibility");
  const { TaskPageBuilder } = await import("../taskPageBuild");
  const now = Date.parse(at) + DONE_TASK_BOARD_RETENTION_MS + 2;
  const last = f.tasks.at(-1)!;
  const tasks = f.tasks.map(task => ({ ...task, status: "done" as const, doneAt: at, doneAdmissions: ["late"],
    assignments: task.id === last.id ? [{ conversationId: "late", path: "late", panePid: null, state: "linked" as const, error: null, at }] : [] }));
  mutateTasks(() => ({ tasks, result: null }));
  const builder = new TaskPageBuilder();
  const filter = { self, projects: [project], skipPrefix: null };
  builder.build({ kind: "scan", after: "", filter, now, files: [] });
  const after: [number] = [taskFeedSource()!.revision()];
  const { readLogPage } = await import("../taskFeed");
  const initial = { ...filter, projects: new Set(filter.projects), now, files: [] };
  readLogPage(after, initial);
  readLogPage(after, initial);
  const files = [{ path: "late", conversationId: "late", waitingInput: null, pendingQuestion: {
    kind: "question" as const, toolUseId: "late", transcriptPath: "late", pid: 0, askedAt: new Date(now + 1).toISOString(),
  } }];
  const first = builder.build({ kind: "log", after, filter, now, files });
  expect("rows" in first.page && first.page.rows).toEqual([]);
  const second = builder.build({ kind: "log", after, filter, now, files });
  expect("rows" in second.page && second.page.rows.map(row => row.id)).toEqual([last.id]);
}, 30_000);

test("a task page is built and served while role memory cannot be read", async () => {
  const f = fixture();
  const saved = f.collection.get("r:fixture")!;
  const db = new Database(path.join(f.root, "state.sqlite"));
  db.query("UPDATE state_rows SET value_json = ? WHERE collection = ? AND row_key = ?").run(JSON.stringify({ kind: "rule", id: 7, rule: lesson }), "role_memory", "r:fixture");
  db.query("UPDATE state_collections SET revision = revision + 1 WHERE collection = ?").run("role_memory"); db.close();
  try {
    const request = await f.exchange.request(f.projects);
    expect(request.push?.rows).toHaveLength(3);
  } finally {
    const restore = new Database(path.join(f.root, "state.sqlite"));
    restore.query("UPDATE state_rows SET value_json = ? WHERE collection = ? AND row_key = ?").run(JSON.stringify(saved), "role_memory", "r:fixture");
    restore.query("UPDATE state_collections SET revision = revision + 1 WHERE collection = ?").run("role_memory"); restore.close();
  }
});

test("a settled log skips worker jobs until the committed state changes", async () => {
  setSystemTime(new Date(at));
  const f = fixture(1);
  const { taskFeedSource } = await import("@/lib/tasks/store");
  const { updateRemoteProjects } = await import("../boardLinks");
  const { repairLinkedTasks } = await import("../taskRepair");
  const { setShared, sha, writePeers } = await import("../state");
  const { readLogPageInWorker, taskPageWorkerDiagnostics } = await import("../taskPageWorker");
  const tasksFile = path.join(root, "tasks.json");
  const remote = "code.example.test/acme/idle-export";
  const key = `repo-${sha(remote).slice(0, 32)}`;
  fs.mkdirSync(path.join(root, "links"), { recursive: true });
  fs.writeFileSync(path.join(root, "links/self.json"), JSON.stringify({ v: 1, installId: selfId }));
  fs.writeFileSync(path.join(root, "project-remotes.json"), JSON.stringify({ schemaVersion: 1, remotes: { [key]: remote } }));
  const link = { ...peer, url: "http://127.0.0.1:1", token: "A".repeat(43), grantId: peerId,
    label: "Fixture peer", state: "active" as const, lastCall: null, error: null };
  writePeers({ v: 1, peers: [link] });
  setShared({ v: 1, all: false, projects: [key] });
  updateRemoteProjects(peerId, [{ key, name: "idle-export" }], peer.store);
  mutateTasks(() => ({ tasks: f.tasks.map(task => ({ ...task, project: key })), result: null }), tasksFile);
  expect(repairLinkedTasks(tasksFile)).toBe(true);

  const after = [taskFeedSource(tasksFile)!.revision()] as [number];
  const filter = { self, projects: new Set([key]), skipPrefix: null };
  const pull = () => readLogPageInWorker(after, filter);
  const lastJob = () => taskPageWorkerDiagnostics().privacy.rows.at(-1)?.jobId;
  const idle: LogPage = { kind: "page", rows: [], cursor: after, more: false, withheld: [] };
  // The first worker call can initialize eligibility bookkeeping.
  expect(await pull()).toEqual(idle);
  expect(await pull()).toEqual(idle);
  const firstJob = lastJob();
  expect(firstJob).toBeDefined();
  expect(await pull()).toEqual(idle);
  expect(lastJob()).toBe(firstJob);

  // A commit can reach SQLite outside the collection's revision writers.
  const db = new Database(path.join(root, "state.sqlite"));
  try {
    db.query("UPDATE state_rows SET value_json = json_set(value_json, '$.why', ?) WHERE collection = ? AND row_key = ?")
      .run("Updated by a second database connection.", "role_memory", "r:fixture");
  } finally { db.close(); }
  expect(await pull()).toEqual(idle);
  expect(lastJob()).not.toBe(firstJob);

  mutateTasks(tasks => ({ tasks: tasks.map(task => ({ ...task, text: "Updated task", chosen: true })), result: null }), tasksFile);
  const changed = await pull();
  expect(changed.kind === "page" && changed.rows).toMatchObject([{ id: f.tasks[0]!.id, text: "Updated task" }]);
});

(process.env.LLV_TASK_PAGE_BUILT_TEST === "1" ? test : test.skip)("the compiled worker preserves payload bytes", async () => {
  const f = fixture();
  const { TaskPageWorker } = await import("../taskPageWorker");
  const worker = new TaskPageWorker({ launch: { executable: process.execPath, workerPath: path.join(process.cwd(), ".next/server/task-page-worker.js") } });
  const filter = { self, projects: f.projects, skipPrefix: null };
  try {
    const result = await worker.build({ kind: "scan", after: "" }, filter);
    expect(JSON.stringify(result.page)).toBe(JSON.stringify(readScanPage("", filter)));
    expect(JSON.stringify(result.page)).toContain(lesson);
  } finally { await worker.shutdown(); }
});

test("warm agent pages follow peer alias insertion and removal without another write", async () => {
  const { agentFeed } = await import("../agentFeed");
  const { canonicalProject } = await import("@/lib/projects/aliases");
  const { forgetStateStamps } = await import("@/lib/state/stateStamp");
  const { projectAliasStore } = await import("@/lib/projects/persistence");
  const { buildPipeline, savePipelines } = await import("@/lib/pipelines/store");
  const source = "dir-feed-source", key = "alias:" + source;
  const { tasks, projects } = fixture(1);
  setSystemTime(new Date(at));
  projectAliasStore.mutate(path.join(root, "project-aliases.json"), current => ({ next: current, result: null }));
  mutateTasks(() => ({ tasks: [{ ...tasks[0]!, project: source }], result: null }));
  const lane = buildPipeline({ id: "abcd1234", task: "Sample", taskIds: [tasks[0]!.id], project, repoDir: "/repo",
    srcPath: null, srcConversationId: null, now: at, spec: "Sample",
    stages: [{ id: "build", kind: "run", prompt: "Sample", next: null, effectiveRole: {
      roleId: null, engine: "codex", model: "gpt-6.1-sol", effort: "medium", access: "read-write", promptScaffold: null,
    } }] });
  lane.state = "running";
  savePipelines([lane]);
  const peer = new Database(path.join(root, "state.sqlite"));
  try {
    const commit = peer.transaction((insert: boolean) => {
      const { revision } = peer.query<{ revision: number }, []>(
        "UPDATE state_collections SET revision=revision+1 WHERE collection='project_aliases' RETURNING revision").get()!;
      if (insert) peer.run(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
        VALUES('project_aliases',?,?,0,?,0)`, [key, JSON.stringify({ key, value: project }), revision]);
      else peer.run("DELETE FROM state_rows WHERE collection='project_aliases' AND row_key=?", [key]);
      peer.run("INSERT INTO state_changes VALUES('project_aliases',?,?,?)", [revision, key, insert ? "upsert" : "delete"]);
    });
    const page = (id = "warm") => agentFeed(id).page(null, projects).rows?.map(row => row.k);
    expect(page()).toEqual([]);
    for (const insert of [true, false]) {
      await Promise.resolve();
      const clock = spyOn(performance, "now").mockReturnValue(0);
      let immediate;
      try {
        forgetStateStamps();
        expect(canonicalProject(source)).toBe(insert ? source : project);
        commit(insert);
        immediate = page();
      } finally { clock.mockRestore(); }
      await Promise.resolve();
      const expected = insert ? ["l:abcd1234"] : [];
      expect(page("fresh-" + insert)).toEqual(expected);
      expect(page()).toEqual(expected);
      expect(immediate).toEqual(expected);
    }
  } finally { peer.close(); }
});
