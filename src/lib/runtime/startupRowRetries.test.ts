import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { BOARD_TASKS_PER_PROJECT_LIMIT, deleteTask, patchTask, TASK_TEXT_LIMIT } from "@/lib/tasks/commands";
import { orphanedHostNotice, StartupRowRetries, startupRowNotice, startupRowReason } from "./startupRowRetries";
import { AgentRegistry } from "@/lib/agent/registry";
import { countBoardTasks } from "@/lib/tasks/boardVisibility";
import { loadTasks, loadTasksForList, mutateTasks } from "@/lib/tasks/store";
import { projectInfoFromCwd } from "@/lib/scanner/describe";
import { statePath } from "@/lib/configDir";

const KEY = "codex:25300000-0000-0000-0000-000000000071";

test("backoff, quarantine and the missing-rollout reason survive real process restarts", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-retry-restart-"));
  const retryModule = path.join(import.meta.dir, "startupRowRetries.ts");
  const run = async (now: number) => {
    const child = Bun.spawn([process.execPath, "-e", `
      const { StartupRowRetries } = await import(${JSON.stringify(retryModule)});
      const store = new StartupRowRetries(${JSON.stringify(directory)});
      await store.load([${JSON.stringify(KEY)}]);
      const before = store.get(${JSON.stringify(KEY)});
      if (!store.due(${JSON.stringify(KEY)}, ${now})) console.log(JSON.stringify(before));
      else console.log(JSON.stringify(await store.failed(${JSON.stringify(KEY)}, "missing-rollout", ${now})));
    `], { cwd: process.cwd(), env: { ...process.env, LLV_STATE_OWNER: undefined }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, stderr).toBe(0);
    return JSON.parse(stdout);
  };
  try {
    expect(await run(1000)).toMatchObject({ attempts: 1, nextAt: 2000, quarantined: false });
    expect(await run(1500)).toMatchObject({ attempts: 1, nextAt: 2000 });
    expect(await run(2000)).toMatchObject({ attempts: 2, nextAt: 4000, quarantined: false });
    expect(await run(4000)).toMatchObject({ attempts: 3, nextAt: 64000, reason: "missing-rollout", quarantined: true });
    const store = new StartupRowRetries(directory);
    await store.load([KEY]);
    await store.notified(store.get(KEY)!);
    expect(store.get(KEY)?.noticePending).toBe(false);
    let now = 64000;
    for (let attempt = 4; attempt <= 11; attempt++) {
      const row = await store.failed(KEY, "incumbent-owned", now);
      expect(row.reason).toBe("missing-rollout");
      expect(row.noticePending).toBe(true);
      await store.notified(row);
      expect(row.nextAt - now).toBeLessThanOrEqual(900000);
      now = row.nextAt;
    }
    await store.clear(KEY);
    const restarted = new StartupRowRetries(directory); await restarted.load([KEY]);
    expect(restarted.get(KEY)).toBeUndefined();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("failure classification retains a fixed cause without persisting exception payloads", () => {
  expect(startupRowReason(new Error("no rollout found for thread id private-thread"))).toBe("missing-rollout");
  expect(startupRowReason(new Error("sensitive payload"))).toBe("adoption-failed");
  expect(startupRowReason(null)).toBe("adoption-failed");
});

test("a failed durable write leaves no in-memory budget and revoked ownership cannot publish", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-retry-refusal-"));
  const blocked = path.join(directory, "blocked"); fs.writeFileSync(blocked, "sentinel");
  try {
    const refused = new StartupRowRetries(blocked);
    await expect(refused.failed(KEY, "adoption-failed", 0)).rejects.toThrow();
    expect(refused.get(KEY)).toBeUndefined();
    expect(fs.readFileSync(blocked, "utf8")).toBe("sentinel");
    const store = new StartupRowRetries(path.join(directory, "rows"));
    await expect(store.failed(KEY, "adoption-failed", 0, () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
    expect(store.get(KEY)).toBeUndefined();
    expect(fs.readdirSync(path.join(directory, "rows"))).toEqual([]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("quarantine creates one seat-readable task, waits asynchronously for a peer writer and resolves it", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-retry-notice-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const entry = { key: { engine: "codex", sessionId: KEY.slice(6) }, cwd: directory } as never;
  const store = new StartupRowRetries(path.join(directory, "rows"));
  try {
    let row = await store.failed(KEY, "missing-rollout", 1000);
    row = await store.failed(KEY, "missing-rollout", row.nextAt);
    row = await store.failed(KEY, "missing-rollout", row.nextAt);
    // Initialize the task collection before its peer acquires the writer lock.
    await startupRowNotice(entry, row);
    const file = statePath("tasks.json");
    const original = loadTasks(file).find(task => task.text.includes(KEY))!;
    const peer = new Database(statePath("state.sqlite"));
    peer.exec("BEGIN IMMEDIATE");
    let timerAdvanced = false;
    // Commit the edit and its change-log revision while the notice waits.
    const timer = setTimeout(() => {
      peer.exec("UPDATE state_collections SET revision = revision + 1 WHERE collection = 'tasks'");
      peer.query(`UPDATE state_rows SET value_json = json_set(value_json, '$.text', 'Peer edit'),
        row_revision = (SELECT revision FROM state_collections WHERE collection = 'tasks')
        WHERE collection = 'tasks' AND row_key = ?`).run(`t:${original.id}`);
      peer.query(`INSERT INTO state_changes(collection, revision, row_key, operation)
        SELECT collection, revision, ?, 'upsert' FROM state_collections WHERE collection = 'tasks'`).run(`t:${original.id}`);
      peer.exec("COMMIT");
      timerAdvanced = true;
    }, 25);
    try { await startupRowNotice(entry, row); } finally { clearTimeout(timer); if (!timerAdvanced) peer.exec("ROLLBACK"); peer.close(); }
    expect(timerAdvanced).toBe(true);
    expect(loadTasks(file).find(task => task.id === original.id)?.text).toBe("Peer edit");
    const tasks = loadTasks(file).filter(task => task.text.includes(KEY));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(tasks[0]!.text).toContain("missing-rollout");
    await startupRowNotice(entry, null);
    expect(loadTasks(file).find(task => task.id === tasks[0]!.id)?.status).toBe("done");
    await expect(startupRowNotice(entry, row, () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
    expect(loadTasks(file).find(task => task.id === tasks[0]!.id)?.status).toBe("done");
  } finally { registry.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("two due rows each run once, serialize their work and discard a cleared timer", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-retry-fair-"));
  const store = new StartupRowRetries(directory);
  const other = "claude:25300000-0000-0000-0000-000000000075";
  const timers: (() => void)[] = [];
  const seen: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    await store.failed(KEY, "incumbent-owned", 1000); await store.failed(other, "incumbent-owned", 1000);
    const schedule = (callback: () => void) => { timers.push(callback); return {}; };
    store.schedule(KEY, schedule, async () => { seen.push(KEY); await held; });
    store.schedule(KEY, schedule, async () => { throw new Error("duplicate timer"); });
    store.schedule(other, schedule, async () => { seen.push(other); });
    expect(timers).toHaveLength(2);
    timers[0]!(); timers[1]!();
    const deadline = performance.now() + 1000;
    while (seen.length === 0 && performance.now() < deadline) await Bun.sleep(1);
    expect(seen).toEqual([KEY]);
    release();
    while (seen.length < 2 && performance.now() < deadline) await Bun.sleep(1);
    expect(seen).toEqual([KEY, other]);
    store.schedule(KEY, schedule, async () => { seen.push("obsolete"); });
    await store.clear(KEY); timers[2]!();
    await Bun.sleep(1);
    expect(seen).toEqual([KEY, other]);
  } finally { release(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("reason changes, orphan alarms and recovery leave claimed quarantine cards intact", async () => {
  const key = "codex:25300000-0000-0000-0000-000000000082";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: os.tmpdir() };
  const file = statePath("tasks.json");
  const at = "2026-10-17T00:00:00.000Z";
  const row = { key, attempts: 3, reason: "adoption-failed" as const, nextAt: 60000, quarantined: true };
  const cards = () => loadTasks(file).filter(task => task.text.includes(key));
  const read = (id: string) => loadTasks(file).find(task => task.id === id)!;
  const claim = (id: string, text: string) => {
    mutateTasks(tasks => {
      const edited = patchTask(tasks, id, {
        text, details: "Keep the working notes", note: "Waiting for confirmation",
        status: "blocked", hold: { kind: "operator", note: "Confirm the next step", ref: "decision" },
      }, at, { actor: "operator", explicit: true });
      if (!edited.ok) throw new Error(edited.error);
      edited.task.assignments = [{ path: null, panePid: null, state: "linked", error: null, at,
        conversationId: "conversation_25300000-0000-4000-8000-000000000082" }];
      return { tasks: edited.tasks, result: undefined };
    }, file);
    const saved = read(id);
    expect(saved).toMatchObject({ text, status: "blocked", details: "Keep the working notes",
      note: { text: "Waiting for confirmation" }, assignments: [{ state: "linked" }],
      hold: { kind: "operator", by: "operator", since: at, note: "Confirm the next step", ref: "decision" } });
    return saved;
  };
  setSystemTime(new Date(at));
  try {
    await startupRowNotice(entry, row);
    expect(cards()).toHaveLength(1);
    const original = claim(cards()[0]!.id, "Review the change");
    await startupRowNotice(entry, null);
    expect(read(original.id)).toEqual(original);
    await startupRowNotice(entry, row);
    expect(cards()).toHaveLength(1);
    const noticeId = cards()[0]!.id;
    for (const reason of ["adoption-failed", "incumbent-owned", "incumbent-owned", "adoption-failed"] as const) {
      await startupRowNotice(entry, { ...row, reason });
      expect(read(original.id)).toEqual(original);
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toMatchObject({ id: noticeId, status: "inbox", text: expect.stringContaining(reason) });
    }
    const restored = claim(noticeId, "Restored description");
    await startupRowNotice(entry, row);
    expect(cards()).toHaveLength(1);
    const alarmId = cards()[0]!.id;
    await orphanedHostNotice(entry, [original.assignments[0]!.conversationId!], undefined, "stop refused");
    expect(cards()).toHaveLength(1);
    expect(read(alarmId)).toMatchObject({ status: "assigned", text: expect.stringContaining("stop refused") });
    await startupRowNotice(entry, row);
    expect(read(alarmId).status).toBe("inbox");
    await startupRowNotice(entry, null);
    await startupRowNotice(entry, null);
    expect(read(alarmId).status).toBe("done");
    await startupRowNotice(entry, row);
    expect(cards()).toHaveLength(1);
    expect(read(alarmId).status).toBe("inbox");
    expect(read(original.id)).toEqual(original);
    expect(read(restored.id)).toEqual(restored);
  } finally { setSystemTime(); }
});

test.each([false, true])("a restart finds the latest notice across a deletion (direct recovery: %p)", async direct => {
  const key = `codex:25300000-0000-0000-0000-0000000000${direct ? "89" : "90"}`;
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: os.tmpdir() };
  const row = { key, attempts: 3, reason: "adoption-failed" as const, nextAt: 60000, quarantined: true };
  const file = statePath("tasks.json");
  const cards = () => loadTasks(file).filter(task => task.text.includes(key));
  const claim = (actor: "operator" | "agent") => {
    const id = cards().find(task => task.status === "inbox")!.id;
    mutateTasks(tasks => {
      const statusActor = actor === "operator" ? { kind: "operator" as const }
        : { kind: "agent" as const, role: null, conversationId: null };
      const edit = patchTask(tasks, id, { status: actor === "operator" ? "done" : "assigned" },
        "2026-10-17T00:00:00.000Z", { actor, statusActor, explicit: true });
      if (!edit.ok) throw new Error(edit.error);
      return { tasks: edit.tasks, result: undefined };
    }, file);
    const saved = cards().find(task => task.id === id)!;
    expect(saved.statusBy?.actor.kind).toBe(actor);
    return saved;
  };
  await startupRowNotice(entry, row);
  const original = claim("operator");
  await startupRowNotice(entry, row);
  const middle = claim("agent");
  await startupRowNotice(entry, null);
  expect(cards().find(task => task.id === middle.id)).toEqual(middle);
  await startupRowNotice(entry, row);
  expect(cards().find(task => task.id === middle.id)).toEqual(middle);
  const surviving = cards().find(task => task.status === "inbox")!;
  expect(cards()).toHaveLength(3);
  mutateTasks(tasks => {
    const removed = deleteTask(tasks, middle.id);
    if (!removed.ok) throw new Error(removed.error);
    return { tasks: removed.tasks, result: undefined };
  }, file);
  const child = Bun.spawn([process.execPath, "-e", `
    const { startupRowNotice } = await import(${JSON.stringify(path.join(import.meta.dir, "startupRowRetries.ts"))});
    await startupRowNotice(${JSON.stringify(entry)}, ${JSON.stringify(direct ? null : row)});
  `], { env: { ...process.env, LLV_STATE_OWNER: undefined, LLV_STATE_DIR: path.dirname(file) }, stderr: "pipe" });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(exit, stderr).toBe(0);
  expect(cards()).toHaveLength(2);
  expect(cards().find(task => task.id === surviving.id)?.status).toBe(direct ? "done" : "inbox");
  await startupRowNotice(entry, null);
  expect(cards().find(task => task.id === surviving.id)?.status).toBe("done");
  expect(cards().find(task => task.id === original.id)).toEqual(original);
});

test("direct recovery and retries preserve an actionable task form", async () => {
  const { publishPrototype } = await import("@/lib/prototypeReview/store");
  const { prototypeReviewNotices } = await import("@/lib/prototypeReview/model");
  const key = "codex:25300000-0000-0000-0000-000000000093";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: os.tmpdir() };
  const row = { key, attempts: 3, reason: "adoption-failed" as const, nextAt: 60000, quarantined: true };
  const cards = () => loadTasks(statePath("tasks.json")).filter(task => task.text.includes(key));
  setSystemTime(new Date("2026-10-17T00:00:00Z"));
  try {
    await startupRowNotice(entry, row);
    const original = cards()[0]!;
    const round = await publishPrototype({
      clientRequestId: "quarantine-question", title: "Review recovery",
      questions: ["Retry startup?", "Keep diagnostics?", "Notify the seat?"].map((text, index) => ({
        id: `choice${index}`, text, options: [{ label: "Yes", recommended: true }, { label: "No" }],
      })),
    }, original.id, { conversationId: null }, original.project);
    const saved = cards()[0]!;
    const waiting = prototypeReviewNotices([saved]);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ taskId: original.id, reviewId: round.id, asks: "questions" });
    const checkForm = () => {
      expect(cards().find(task => task.id === saved.id)).toEqual(saved);
      expect(prototypeReviewNotices(cards())).toEqual(waiting);
    };
    setSystemTime(new Date("2026-10-17T00:01:00Z"));
    await startupRowNotice(entry, null);
    expect(cards()).toHaveLength(1);
    checkForm();
    let alarmId: string | undefined;
    for (const reason of ["adoption-failed", "incumbent-owned", "incumbent-owned", "adoption-failed"] as const) {
      await startupRowNotice(entry, { ...row, reason });
      expect(cards()).toHaveLength(2);
      const alarm = cards().find(task => task.id !== original.id)!;
      alarmId ??= alarm.id;
      expect(alarm).toMatchObject({ id: alarmId, status: "inbox", text: expect.stringContaining(reason) });
      checkForm();
    }
    await startupRowNotice(entry, null);
    expect(cards().find(task => task.id === alarmId)?.status).toBe("done");
    checkForm();
  } finally { setSystemTime(); }
});

test.each([false, true])("a surviving pipeline reserves a deleted unlinked notice (replacement %p)", async replacement => {
  const { buildPipeline, findPipelineRecord, savePipelines } = await import("@/lib/pipelines/store");
  const { projectTaskPipelineIds } = await import("@/lib/pipelines/taskBinding");
  const previous = process.env.LLV_STATE_DIR;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "quarantine-binding-"));
  process.env.LLV_STATE_DIR = directory;
  const key = "codex:25300000-0000-0000-0000-000000000094";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: directory };
  const row = { key, attempts: 3, reason: "adoption-failed" as const, nextAt: 60000, quarantined: true };
  const file = statePath("tasks.json");
  const cards = () => loadTasks(file).filter(task => task.text.includes(key));
  const now = "2026-10-17T00:00:00.000Z";
  setSystemTime(new Date(now));
  try {
    await startupRowNotice(entry, row);
    if (replacement) {
      const original = cards()[0]!;
      mutateTasks(tasks => {
        const edited = patchTask(tasks, original.id, { text: "Preserve investigation" }, now, { explicit: true });
        if (!edited.ok) throw new Error(edited.error);
        return { tasks: edited.tasks, result: undefined };
      }, file);
      await startupRowNotice(entry, row);
    }
    const removed = cards()[0]!;
    expect(removed.machine).toBeUndefined();
    const lane = buildPipeline({ id: "alarm-binding", task: "Investigate startup", project: removed.project,
      taskIds: [removed.id], repoDir: directory, state: "draft", stages: [], srcPath: null, srcConversationId: null, now });
    savePipelines([lane]);
    const saved = findPipelineRecord(lane.id)!;
    expect(saved.taskIds).toEqual([removed.id]);
    mutateTasks(tasks => {
      const deleted = deleteTask(tasks, removed.id);
      if (!deleted.ok) throw new Error(deleted.error);
      return { tasks: deleted.tasks, result: undefined };
    }, file);
    expect(cards()).toHaveLength(0);
    await startupRowNotice(entry, row);
    expect(cards()).toHaveLength(1);
    const alarm = cards()[0]!;
    expect(alarm.id).not.toBe(removed.id);
    expect(projectTaskPipelineIds(cards(), [saved])[0]?.pipelineIds).toEqual([]);
    await startupRowNotice(entry, row);
    expect(cards()).toEqual([alarm]);
    await startupRowNotice(entry, null);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({ id: alarm.id, status: "done" });
    expect(findPipelineRecord(lane.id)).toEqual(saved);
  } finally {
    setSystemTime();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an unattributed column change protects an otherwise untouched alarm", async () => {
  const key = "codex:25300000-0000-0000-0000-000000000092";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: os.tmpdir() };
  const file = statePath("tasks.json");
  const cards = () => loadTasks(file).filter(task => task.text.includes(key));
  await orphanedHostNotice(entry, []);
  const id = cards()[0]!.id;
  mutateTasks(tasks => {
    const moved = patchTask(tasks, id, { status: "inbox" }, "2026-10-17T00:00:00.000Z");
    if (!moved.ok) throw new Error(moved.error);
    return { tasks: moved.tasks, result: undefined };
  }, file);
  const saved = cards()[0]!;
  expect(saved.statusBy).toBeUndefined();
  await startupRowNotice(entry, null);
  await orphanedHostNotice(entry, []);
  await startupRowNotice(entry, null);
  expect(cards()).toHaveLength(2);
  expect(cards().find(task => task.id === id)).toEqual(saved);
  expect(cards().find(task => task.id !== id)?.status).toBe("done");
});

test("a full board keeps a held task and admits one assigned alarm to the seat list", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "full-quarantine-"));
  const key = "codex:25300000-0000-0000-0000-000000000091";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: directory };
  const row = { key, attempts: 3, reason: "incumbent-owned" as const, nextAt: 60000, quarantined: true };
  const file = statePath("tasks.json");
  const at = "2026-10-17T00:00:00.000Z";
  setSystemTime(new Date(at));
  try {
    await startupRowNotice(entry, row);
    const original = loadTasks(file).find(task => task.text.includes(key))!;
    const project = original.project;
    mutateTasks(tasks => {
      const held = patchTask(tasks, original.id, { text: "Keep the investigation",
        hold: { kind: "operator", note: "Wait for approval" } }, at, { actor: "agent", explicit: true });
      if (!held.ok) throw new Error(held.error);
      const bands = Array.from({ length: BOARD_TASKS_PER_PROJECT_LIMIT - 1 }, (_, index) => ({
        id: `fixture-band-${index}`, project, status: "inbox" as const, placement: "unplaced" as const,
        text: "Visible band", assignments: [], createdAt: at, updatedAt: at,
      }));
      return { tasks: [...held.tasks, ...bands], result: undefined };
    }, file);
    const list = () => loadTasksForList(file).filter(task => task.project === project);
    const saved = list().find(task => task.id === original.id)!;
    expect(saved).toMatchObject({ status: "blocked", hold: { kind: "operator", by: "agent" } });
    expect(countBoardTasks(list(), project, () => false)).toBe(BOARD_TASKS_PER_PROJECT_LIMIT);
    await expect(orphanedHostNotice(entry, [], undefined, "x".repeat(TASK_TEXT_LIMIT))).rejects.toThrow();
    expect(list()).toHaveLength(BOARD_TASKS_PER_PROJECT_LIMIT);
    await startupRowNotice(entry, { ...row, reason: "adoption-failed" }, undefined, { orphaned: true });
    await orphanedHostNotice(entry, []);
    await orphanedHostNotice(entry, []);
    const assigned = list().filter(task => task.status === "assigned");
    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toMatchObject({ board: "hidden", text: expect.stringContaining(key) });
    expect(list()).toHaveLength(BOARD_TASKS_PER_PROJECT_LIMIT + 1);
    expect(countBoardTasks(list(), project, () => false)).toBe(BOARD_TASKS_PER_PROJECT_LIMIT);
    await startupRowNotice(entry, null);
    expect(list().find(task => task.id === assigned[0]!.id)?.status).toBe("done");
    expect(list().find(task => task.id === original.id)).toEqual(saved);
  } finally { setSystemTime(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test("an operator hold alone protects even unchanged generated text", async () => {
  const key = "codex:25300000-0000-0000-0000-000000000084";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: os.tmpdir() };
  const file = statePath("tasks.json");
  const row = { key, attempts: 3, reason: "incumbent-owned" as const, nextAt: 60000, quarantined: true };
  const cards = () => loadTasks(file).filter(task => task.text.includes(key));
  await startupRowNotice(entry, row);
  const id = cards()[0]!.id;
  mutateTasks(tasks => {
    const held = patchTask(tasks, id, { hold: { kind: "operator", note: "Review before resuming" } },
      "2026-10-17T00:00:00.000Z");
    if (!held.ok) throw new Error(held.error);
    return { tasks: held.tasks, result: undefined };
  }, file);
  const before = cards()[0]!;
  expect(before.status).toBe("blocked");
  await startupRowNotice(entry, row);
  await startupRowNotice(entry, row);
  await startupRowNotice(entry, null);
  expect(cards()).toHaveLength(2);
  expect(cards().find(task => task.id === id)).toEqual(before);
  const replacement = cards().find(task => task.id !== id)!;
  expect(replacement.status).toBe("done");
  mutateTasks(tasks => {
    const released = patchTask(tasks, id, { hold: null }, "2026-10-18T00:00:00.000Z");
    if (!released.ok) throw new Error(released.error);
    return { tasks: released.tasks, result: undefined };
  }, file);
  const released = cards().find(task => task.id === id);
  await startupRowNotice(entry, { ...row, reason: "adoption-failed" });
  expect(cards()).toHaveLength(2);
  expect(cards().find(task => task.id === id)).toEqual(released);
  expect(cards().find(task => task.id === replacement.id)?.status).toBe("inbox");
});

test("an unmarked legacy id with edited text is never reclaimed, even on recovery", async () => {
  const key = "codex:25300000-0000-0000-0000-000000000083";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd: os.tmpdir() };
  const file = statePath("tasks.json");
  const at = "2026-10-17T00:00:00.000Z";
  const id = `startup-quarantine-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
  const text = `Structured host startup quarantine\n\n${key}\nKeep my investigation here`;
  mutateTasks(tasks => ({ tasks: [...tasks, { id, project: "dir-fixture", text, status: "inbox",
    placement: "unplaced", assignments: [], createdAt: at, updatedAt: at }], result: undefined }), file);
  const before = loadTasks(file).find(task => task.id === id)!;
  await startupRowNotice(entry, null);
  for (const reason of ["incumbent-owned", "adoption-failed"] as const) {
    await startupRowNotice(entry, { key, attempts: 3, reason, nextAt: 60000, quarantined: true });
  }
  await startupRowNotice(entry, null);
  const cards = loadTasks(file).filter(task => task.text.includes(key));
  expect(cards).toHaveLength(2);
  expect(cards.find(task => task.id === id)).toEqual(before);
  expect(cards.find(task => task.id !== id)).toMatchObject({ status: "done", text: expect.stringContaining("adoption-failed") });
});

test("legacy quarantine notices are reused, reopened and resolved under their original id", async () => {
  const key = "codex:25300000-0000-0000-0000-000000000076";
  const taskId = `startup-quarantine-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-retry-legacy-"));
  const entry = { key: { engine: "codex", sessionId: key.slice(6) }, cwd: directory } as never;
  const file = statePath("tasks.json");
  const at = "2026-10-17T00:00:00.000Z";
  try {
    mutateTasks(tasks => ({ tasks: [...tasks, { id: taskId, project: "dir-fixture", text: `Structured host startup quarantine\n\n${key}\nReason: adoption-failed. Only this row retries with bounded backoff.`, status: "done", placement: "unplaced", assignments: [], createdAt: at, updatedAt: at }], result: undefined }), file);
    const row = { key, attempts: 3, reason: "adoption-failed" as const, nextAt: 60000, quarantined: true };
    await startupRowNotice(entry, row);
    await startupRowNotice(entry, row);
    expect(loadTasks(file).filter(task => task.id === taskId || task.text.includes(key))).toHaveLength(1);
    expect(loadTasks(file).find(task => task.id === taskId)?.status).toBe("inbox");
    await startupRowNotice(entry, null);
    expect(loadTasks(file).find(task => task.id === taskId)?.status).toBe("done");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

/* A host that outlived the Viewer owning it, and that
   startup could not re-adopt, is an alarm for the seat that owns the project,
   naming the conversation. An inbox card wakes no seat; an assigned one does. */
test("a quarantined orphan raises an assigned card naming its conversation, and resolves it", async () => {
  const key = "claude:25300000-0000-0000-0000-000000000081";
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-retry-orphan-"));
  const entry = { key: { engine: "claude", sessionId: key.slice(7) }, cwd: directory } as never;
  const file = statePath("tasks.json");
  const conversationId = "conversation_25300000-0000-4000-8000-000000000081";
  try {
    const row = { key, attempts: 3, reason: "incumbent-owned" as const, nextAt: 60000, quarantined: true };
    await startupRowNotice(entry, row, () => {}, { orphaned: true, conversationIds: [conversationId] });
    const tasks = loadTasks(file).filter(task => task.text.includes(key));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe("assigned");
    expect(tasks[0]!.text).toContain(conversationId);
    expect(tasks[0]!.text).toContain("incumbent-owned");
    await startupRowNotice(entry, row, () => {}, { orphaned: true, conversationIds: [conversationId] });
    expect(loadTasks(file).filter(task => task.text.includes(key))).toHaveLength(1);
    await startupRowNotice(entry, null);
    expect(loadTasks(file).find(task => task.id === tasks[0]!.id)?.status).toBe("done");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("a full board keeps one assigned orphan alarm off the board through retries and closure", async () => {
  const { orphanedHostNotice } = await import("./startupRowRetries");
  const { BOARD_TASKS_PER_PROJECT_LIMIT } = await import("@/lib/tasks/commands");
  const { projectInfoFromCwd } = await import("@/lib/scanner/describe");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "full-board-"));
  const project = projectInfoFromCwd(cwd)!.project;
  const entry = { key: { engine: "claude" as const, sessionId: "orphan-full-board" }, cwd };
  const file = statePath("tasks.json");
  const at = "2026-12-01T00:00:00Z";
  try {
    mutateTasks(tasks => ({ tasks: [...tasks, ...Array.from({ length: BOARD_TASKS_PER_PROJECT_LIMIT }, (_, i) => ({
      id: `band-${i}`, project, text: `Task ${i}`, status: "assigned" as const, placement: "unplaced" as const,
      assignments: [], createdAt: at, updatedAt: at,
    }))], result: undefined }), file);
    const alarms = () => loadTasks(file).filter(task => task.text.includes(entry.key.sessionId));
    await orphanedHostNotice(entry, []);
    await orphanedHostNotice(entry, [], () => {}, "stop refused");
    expect(alarms()).toMatchObject([{ board: "hidden", status: "assigned", text: expect.stringContaining("stop refused") }]);
    await startupRowNotice(entry, null);
    expect(alarms()).toMatchObject([{ board: "hidden", status: "done" }]);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("a full board keeps one inbox quarantine notice off the board through retries and closure", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "full-board-inbox-"));
  const project = projectInfoFromCwd(cwd)!.project;
  const key = "codex:25300000-0000-0000-0000-000000000095";
  const entry = { key: { engine: "codex" as const, sessionId: key.slice(6) }, cwd };
  const row = { key, attempts: 3, reason: "adoption-failed" as const, nextAt: 60000, quarantined: true };
  const file = statePath("tasks.json");
  const at = "2026-12-01T00:00:00Z";
  try {
    mutateTasks(tasks => ({ tasks: [...tasks, ...Array.from({ length: BOARD_TASKS_PER_PROJECT_LIMIT }, (_, i) => ({
      id: `inbox-band-${i}`, project, text: `Task ${i}`, status: "assigned" as const, placement: "unplaced" as const,
      assignments: [], createdAt: at, updatedAt: at,
    }))], result: undefined }), file);
    const notices = () => loadTasks(file).filter(task => task.text.includes(key));
    await startupRowNotice(entry, row);
    await startupRowNotice(entry, { ...row, reason: "incumbent-owned" });
    expect(notices()).toMatchObject([{ board: "hidden", status: "inbox", text: expect.stringContaining("incumbent-owned") }]);
    await startupRowNotice(entry, null);
    expect(notices()).toMatchObject([{ board: "hidden", status: "done" }]);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("retry discovery loads only durable records and forgets a cleared row on restart", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-retry-discovery-"));
  try {
    const writer = new StartupRowRetries(directory);
    await writer.failed(KEY, "adoption-failed", 1000);
    fs.writeFileSync(path.join(directory, "unfinished.tmp"), "partial");
    const recovered = new StartupRowRetries(directory);
    expect(await recovered.discover()).toEqual([KEY]);
    expect(recovered.get(KEY)).toMatchObject({ reason: "adoption-failed", nextAt: 2000 });
    await recovered.clear(KEY);
    expect(await new StartupRowRetries(directory).discover()).toEqual([]);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
