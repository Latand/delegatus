import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { buildPipeline } from "@/lib/pipelines/store";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { seatDecisionNotices } from "@/lib/prototypeReview/read";
import { clearSeatRoundsForTests, insertSeatRound, loadSeatRounds, mutateSeatRound, SEAT_DECISIONS_COLLECTION,
  SEAT_DECISION_HISTORY_COLLECTION, SEAT_ROUNDS_LIMIT } from "@/lib/prototypeReview/seatRounds";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import * as durability from "@/lib/state/durability";
import { readStateCollectionRows, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import * as ownership from "@/lib/stateOwnership";
import { readTaskHold } from "./hold";
import { seatRoundLookup } from "./holdEvidence";
import { taskRevision } from "./revision";
import { isTask, loadTasksFile, prepareTaskRows, saveTasksFile } from "./store";
import type { BoardTask } from "./types";
import { migrateWaitingFormRefsAtStartup, WAITING_FORM_REF_MIGRATION } from "./waitingFormRefMigration";
import { waitingRoute, waitingRouteIndex } from "./waitingRoute";

const PROJECT = "waiting-fixture";
const FORM_AT = "2026-10-01T01:00:00.000Z";
const HOLD_AT = "2026-10-01T02:00:00.000Z";
const RUN_AT = "2026-10-01T03:00:00.000Z";
const prefix = (digit: string) => `pr_${digit.repeat(8)}`;
function form(digit: string, options: Partial<PrototypeReviewRound> = {}): PrototypeReviewRound {
  const id = `${prefix(digit)}${"a".repeat(24)}`;
  return { id, taskId: null, project: PROJECT, createdAt: FORM_AT, title: "Choose a follow-up", source: { conversationId: null },
    publicationKey: id, inputDigest: "fixture", questions: [{ id: "choose", text: "Proceed?", options: [{ label: "Proceed" }] }], variants: [], ...options };
}
function card(id: string, ref: string, options: Partial<BoardTask> = {}): BoardTask {
  return { id, text: "Continue fixture work", project: PROJECT, status: "blocked", placement: "unplaced", assignments: [],
    createdAt: HOLD_AT, updatedAt: HOLD_AT, hold: { kind: "operator", note: "Choose a follow-up", by: "agent", since: HOLD_AT, ref }, ...options };
}
function route(tasks: readonly BoardTask[], task: BoardTask) {
  const lane = { ...buildPipeline({ id: `lane-${task.id}`, project: PROJECT, taskIds: [task.id], task: "Work",
    repoDir: "/fixture/repo", stages: [], srcPath: null, srcConversationId: "fixture-seat", now: FORM_AT }),
    state: "needs_decision" as const, dismissedAt: HOLD_AT };
  return waitingRoute(task, waitingRouteIndex(tasks, [lane], new Set(), {}, undefined, seatRoundLookup(seatDecisionNotices(PROJECT))), Date.parse(RUN_AT));
}
const save = (tasks: BoardTask[]) => saveTasksFile({ tasks, recentCreates: [], migrations: {} });
const backupDir = () => statePath(durability.BACKUP_DIRECTORY);
const backupNames = () => fs.existsSync(backupDir()) ? fs.readdirSync(backupDir()).sort() : [];
const startWorker = () => durability.migrateWaitingFormRefsInWorker(path.dirname(statePath("state.sqlite")), AbortSignal.timeout(20_000));

beforeEach(() => {
  save([]);
  clearSeatRoundsForTests();
  prepareTaskRows();
  using db = new Database(statePath("state.sqlite"));
  db.exec("PRAGMA foreign_keys = ON");
  db.query("DELETE FROM state_collections WHERE collection IN (?, ?)").run(SEAT_DECISIONS_COLLECTION, SEAT_DECISION_HISTORY_COLLECTION);
  fs.rmSync(backupDir(), { recursive: true, force: true });
});
afterEach(() => fs.rmSync(backupDir(), { recursive: true, force: true }));

test("startup repairs seven abbreviated Waiting cards from the persisted forms and backs up the original refs", async () => {
  const forms = [form("1"), form("2")];
  const roundsByCard = Array.from({ length: 7 }, (_, index) => forms[index % 2]!);
  const cards = roundsByCard.map((round, index) => card(`waiting-${index + 1}`, round.id.slice(0, 11)));
  for (const round of forms) insertSeatRound(round);
  save(cards);
  const before = loadTasksFile().tasks;
  for (const task of before) expect(route(before, task)).toMatchObject({ owner: "seat", rule: "unowned" });

  await startWorker();
  const after = loadTasksFile();
  expect(after.migrations?.[WAITING_FORM_REF_MIGRATION]).toBeDefined();
  expect(after.tasks.map(task => task.hold?.ref)).toEqual(roundsByCard.map(round => round.id));
  for (const [index, task] of after.tasks.entries()) {
    const original = before[index];
    if (!original?.hold) throw new Error(`missing original hold for ${task.id}`);
    expect(task.hold).toEqual({ ...original.hold, ref: roundsByCard[index]!.id });
    expect(task.updatedAt).toBe(original.updatedAt);
    expect(taskRevision(task)).not.toBe(taskRevision(original));
    expect(route(after.tasks, task)).toEqual({ owner: "operator", rule: "operator-hold" });
  }
  expect(backupNames()).toHaveLength(1);
  const backup = readStateCollectionRows(path.join(backupDir(), backupNames()[0]!), "tasks");
  if (!backup) throw new Error("missing task collection in backup");
  expect(backup.filter(isTask).map(row => row.hold?.ref)).toEqual(cards.map(task => task.hold?.ref));
  expect(backup.some(row => row !== null && typeof row === "object" && "name" in row && row.name === WAITING_FORM_REF_MIGRATION)).toBe(false);

  await startWorker();
  expect(loadTasksFile()).toEqual(after);
  expect(backupNames()).toHaveLength(1);
  mutateSeatRound(forms[0]!.id, round => {
    round.decision = { chosen: [], comment: "Continue", at: RUN_AT,
      delivery: { state: "sent", conversationId: null, clientMessageId: "answer-fixture", text: "Continue" } };
  });
  expect(route(after.tasks, after.tasks[0]!)).toMatchObject({ owner: "seat", rule: "form-answered", action: expect.stringContaining(forms[0]!.id) });
});

test("startup requires a unique older form in scope and preserves exact checklist refs", async () => {
  const own = form("a", { taskId: "own-form", project: "old-waiting-fixture" });
  expect(persistProjectAliases([{ source: own.project, target: PROJECT, displayName: "Waiting fixture" }])).toBe(true);
  const aliased = form("6", { project: own.project });
  const ambiguous = form("b");
  const later = form("c", { createdAt: RUN_AT });
  const sameTime = form("7", { createdAt: HOLD_AT });
  const foreign = form("d", { project: "foreign-fixture" });
  const stepForm = form("e");
  const otherCard = form("f", { taskId: "carrier" });
  const mismatched = form("8", { taskId: "deleted-carrier" });
  const missing = form("0", { taskId: "missing-history", project: PROJECT });
  for (const round of [aliased, ambiguous, { ...ambiguous, id: `${prefix("b")}${"b".repeat(24)}` }, later, sameTime, foreign, stepForm]) insertSeatRound(round);
  const cases = [
    card("aliased-project", prefix("6")),
    card("own-form", prefix("a"), { prototypeReviews: [own] }),
    card("ambiguous", prefix("b")),
    card("later", prefix("c")),
    card("same-time", prefix("7")),
    card("foreign", prefix("d")),
    card("checklist", prefix("e"), { steps: [{ id: prefix("e"), text: "Exact step", state: "open" }] }),
    card("other-task", prefix("f")),
    card("wrong-carrier", prefix("8"), { prototypeReviews: [mismatched], status: "inbox" }),
    card("missing-history", prefix("0"), { prototypeReview: { latestReviewId: missing.id, waitingReviewId: null, createdAt: FORM_AT, title: missing.title, rounds: 1 } }),
    card("carrier", "", { hold: undefined, status: "inbox", prototypeReviews: [otherCard] }),
  ];
  save(cases);
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(1);
    const after = loadTasksFile();
    expect(after.migrations?.[WAITING_FORM_REF_MIGRATION]).toBe(RUN_AT);
    expect(after.tasks.map(task => task.hold?.ref)).toEqual([aliased.id, ...cases.slice(1).map(task => task.hold?.ref)]);
    const unowned = after.tasks.filter(task => ["ambiguous", "later", "same-time", "foreign", "other-task", "missing-history"].includes(task.id));
    for (const task of unowned) expect(route(after.tasks, task)).toMatchObject({ owner: "seat", rule: "unowned" });
    expect(route(after.tasks, after.tasks.find(task => task.id === "checklist")!)).toEqual({ owner: "operator", rule: "operator-hold" });
    const kept = warn.mock.calls.filter(([message]) => message === "[tasks waiting-form-refs] kept reference").map(([, detail]) => detail);
    expect(kept).toHaveLength(9);
    expect(kept).toEqual(expect.arrayContaining([
      { taskId: "own-form", reason: "unproven-task-retention-history" },
      { taskId: "ambiguous", reason: "ambiguous" },
      { taskId: "later", reason: "form-not-older-than-hold" },
      { taskId: "same-time", reason: "form-not-older-than-hold" },
      { taskId: "foreign", reason: "no-matching-form" },
      { taskId: "checklist", reason: "exact-checklist-step" },
      { taskId: "other-task", reason: "no-matching-form" },
      { taskId: "wrong-carrier", reason: "task-form-binding" },
      { taskId: "missing-history", reason: "incomplete-task-history" },
    ]));
    clearSeatRoundsForTests();
    insertSeatRound(ambiguous);
    await startWorker();
    expect(loadTasksFile()).toEqual(after);
  } finally {
    warn.mockRestore();
  }
});

test("an evicted seat form remains collision evidence for an unresolved Waiting hold", async () => {
  const original = form("b", { createdAt: "2026-09-01T00:00:00.000Z", decision: { chosen: [], comment: "Done", at: FORM_AT,
    delivery: { state: "sent", conversationId: null, clientMessageId: "delivered-original", text: "Done" } } });
  insertSeatRound(original);
  const collision = { ...form("b"), id: `${prefix("b")}${"b".repeat(24)}`, publicationKey: "collision-round" };
  insertSeatRound(collision);
  for (let index = 0; index < 199; index++) {
    const id = `pr_${(index + 1).toString(16).padStart(32, "0")}`;
    insertSeatRound({ ...form("c"), id, publicationKey: `filler-${index}`, createdAt: new Date(Date.parse(FORM_AT) + index * 1000).toISOString(),
      decision: { chosen: [], comment: "Done", at: FORM_AT, delivery: { state: "sent", conversationId: null, clientMessageId: `filler-${index}`, text: "Done" } } });
  }
  expect((await import("@/lib/prototypeReview/seatRounds")).loadSeatRounds()).not.toContainEqual(expect.objectContaining({ id: original.id }));
  save([card("evicted-collision", prefix("b"))]);
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
    const task = loadTasksFile().tasks[0]!;
    expect(task.hold?.ref).toBe(prefix("b"));
    expect(route(loadTasksFile().tasks, task)).toMatchObject({ owner: "seat", rule: "unowned" });
    expect(warn.mock.calls.map(([, detail]) => detail)).toContainEqual({ taskId: task.id, reason: "evicted-form-history" });
  } finally { warn.mockRestore(); }
});

test("an evicted seat form without a retained carrier cannot bind a hold", async () => {
  const original = form("a", { createdAt: "2026-09-01T00:00:00.000Z", decision: { chosen: [], comment: "Done", at: FORM_AT,
    delivery: { state: "sent", conversationId: null, clientMessageId: "delivered-alone", text: "Done" } } });
  insertSeatRound(original);
  for (let index = 0; index < 200; index++) {
    const id = `pr_${(index + 1).toString(16).padStart(32, "0")}`;
    insertSeatRound({ ...form("c"), id, publicationKey: `alone-filler-${index}`, createdAt: new Date(Date.parse(FORM_AT) + index * 1000).toISOString(),
      decision: { chosen: [], comment: "Done", at: FORM_AT, delivery: { state: "sent", conversationId: null, clientMessageId: `alone-filler-${index}`, text: "Done" } } });
  }
  expect((await import("@/lib/prototypeReview/seatRounds")).loadSeatRounds()).not.toContainEqual(expect.objectContaining({ id: original.id }));
  save([card("evicted-seat-only", prefix("a"))]);
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
    const task = loadTasksFile().tasks[0]!;
    expect(task.hold?.ref).toBe(prefix("a"));
    expect(route(loadTasksFile().tasks, task)).toMatchObject({ owner: "seat", rule: "unowned" });
    expect(warn.mock.calls.map(([, detail]) => detail)).toContainEqual({ taskId: task.id, reason: "evicted-form-history" });
  } finally { warn.mockRestore(); }
});

const decidedRound = (digit: string) => form(digit, {
  createdAt: "2026-09-01T00:00:00.000Z",
  decision: { chosen: [], comment: "Done", at: FORM_AT,
    delivery: { state: "sent", conversationId: null, clientMessageId: "original-answer", text: "Done" } },
});
const collisionWith = (round: PrototypeReviewRound, createdAt = FORM_AT) => {
  const id = `${round.id.slice(0, 11)}${"b".repeat(24)}`;
  return { ...form(round.id[3]!), id, publicationKey: id, createdAt };
};

test("an eviction written by the pre-upgrade retention path cannot bind to the surviving collision", async () => {
  const original = decidedRound("b");
  const survivor = collisionWith(original);
  insertSeatRound(original);
  insertSeatRound(survivor);
  const items = Array.from({ length: SEAT_ROUNDS_LIMIT - 1 }, (_, index) =>
    form("c", { id: `pr_${(index + 1).toString(16).padStart(32, "0")}`, publicationKey: `legacy-fill-${index}` }));
  for (const round of items.slice(0, -1)) insertSeatRound(round);
  // The old retention writer removed the old round and inserted the new one
  // in a normal collection patch, without an eviction-identity collection.
  const legacy = new SqliteStateCollection<PrototypeReviewRound>(statePath("state.sqlite"), {
    collection: SEAT_DECISIONS_COLLECTION, schemaVersion: 1, busyMessage: "fixture seat store is busy",
    key: round => round.id, decode: raw => raw as PrototypeReviewRound, clone: structuredClone,
  });
  try {
    legacy.boundedPatch(3, tx => { tx.delete(original.id); tx.put(items.at(-1)!); });
  } finally { legacy.close(); }
  expect(loadSeatRounds()).toHaveLength(SEAT_ROUNDS_LIMIT);
  expect(loadSeatRounds().some(round => round.id === original.id)).toBe(false);
  expect(readStateCollectionRows(statePath("state.sqlite"), SEAT_DECISION_HISTORY_COLLECTION)).toBeNull();
  const held = card("upgraded-eviction", prefix("b"));
  save([held]);
  expect(route([held], held)).toMatchObject({ owner: "seat", rule: "unowned" });
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
    const [after] = loadTasksFile().tasks;
    expect(after?.hold?.ref).toBe(prefix("b"));
    expect(route([after!], after!)).toMatchObject({ owner: "seat", rule: "unowned" });
    expect(warn).toHaveBeenCalledWith("[tasks waiting-form-refs] kept reference", { taskId: held.id, reason: "unscoped-seat-eviction" });
  } finally { warn.mockRestore(); }
});

test("a pruned legacy seat change log cannot prove prefix uniqueness", async () => {
  const round = form("b");
  insertSeatRound(round);
  using db = new Database(statePath("state.sqlite"));
  db.query("DELETE FROM state_changes WHERE collection=?").run(SEAT_DECISIONS_COLLECTION);
  db.query("UPDATE state_collections SET change_floor=revision WHERE collection=?").run(SEAT_DECISIONS_COLLECTION);
  const held = card("pruned-seat-log", prefix("b"));
  save([held]);
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
    expect(loadTasksFile().tasks[0]?.hold?.ref).toBe(prefix("b"));
    expect(warn).toHaveBeenCalledWith("[tasks waiting-form-refs] kept reference", { taskId: held.id, reason: "incomplete-seat-history" });
  } finally { warn.mockRestore(); }
});

test.each(["retained seat", "evicted seat", "retained task"] as const)(
  "a matching %s form with unknown creation time keeps and logs the short ref", async carrier => {
    const id = "unknown-created-at";
    const original = decidedRound("b");
    const survivor = collisionWith(original);
    insertSeatRound(survivor);
    let taskRounds: PrototypeReviewRound[] | undefined;
    if (carrier === "retained seat") insertSeatRound({ ...original, createdAt: "unknown" });
    else if (carrier === "retained task") taskRounds = [{ ...original, taskId: id, createdAt: "unknown" }];
    else {
      insertSeatRound(original);
      for (let index = 1; index < SEAT_ROUNDS_LIMIT; index++) {
        insertSeatRound(form("c", { id: `pr_${index.toString(16).padStart(32, "0")}`, publicationKey: `unknown-fill-${index}` }));
      }
      expect(loadSeatRounds().some(round => round.id === original.id)).toBe(false);
      using db = new Database(statePath("state.sqlite"));
      db.query("UPDATE state_rows SET value_json=json_set(value_json,'$.createdAt','unknown') WHERE collection=?")
        .run(SEAT_DECISION_HISTORY_COLLECTION);
    }
    save([card(id, prefix("b"), { prototypeReviews: taskRounds })]);
    const warn = spyOn(console, "warn");
    try {
      expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
      expect(loadTasksFile().tasks[0]?.hold?.ref).toBe(prefix("b"));
      expect(warn).toHaveBeenCalledWith("[tasks waiting-form-refs] kept reference", { taskId: id, reason: "unknown-form-creation-time" });
    } finally { warn.mockRestore(); }
});

test("an edited legacy ref with an older hold date cannot resolve across a later collision", async () => {
  const older = form("b");
  const intended = collisionWith(older, RUN_AT);
  const before = card("edited-ref", "initial-checklist-step");
  const editedAt = "2026-10-01T04:00:00.000Z";
  insertSeatRound(older);
  insertSeatRound(intended);
  // Replay the hold record produced by a legacy ref edit with an unchanged note.
  const edited = readTaskHold({ ...before.hold!, ref: intended.id.slice(0, 11) }, editedAt, "agent", before.hold);
  expect(edited?.since).toBe(HOLD_AT);
  save([{ ...before, updatedAt: editedAt, hold: edited }]);
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(editedAt)).toBe(0);
    const [after] = loadTasksFile().tasks;
    expect(after?.hold?.ref).toBe(prefix("b"));
    expect(route([after!], after!)).toMatchObject({ owner: "seat", rule: "unowned" });
    expect(warn).toHaveBeenCalledWith("[tasks waiting-form-refs] kept reference", { taskId: before.id, reason: "ambiguous" });
  } finally { warn.mockRestore(); }
});

test("a malformed retained seat row makes prefix uniqueness incomplete", async () => {
  const first = form("b");
  insertSeatRound(first);
  const collision = { ...first, id: `${prefix("b")}${"b".repeat(24)}`, publicationKey: "malformed-collision" };
  insertSeatRound(collision);
  const db = new Database(statePath("state.sqlite"));
  db.query("UPDATE state_rows SET value_json=json_set(value_json,'$.title',7) WHERE collection='seat-decisions' AND row_key=?").run(collision.id);
  db.query("UPDATE state_collections SET revision=revision+1 WHERE collection='seat-decisions'").run();
  db.close();
  save([card("malformed-collision", prefix("b"))]);
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
    const task = loadTasksFile().tasks[0]!;
    expect(task.hold?.ref).toBe(prefix("b"));
    expect(route(loadTasksFile().tasks, task)).toMatchObject({ owner: "seat", rule: "unowned" });
    expect(warn.mock.calls.map(([, detail]) => detail)).toContainEqual({ taskId: task.id, reason: "incomplete-seat-history" });
  } finally {
    warn.mockRestore();
    const restore = new Database(statePath("state.sqlite"));
    restore.query("UPDATE state_rows SET value_json=json_set(value_json,'$.title','Choose a follow-up') WHERE collection='seat-decisions' AND row_key=?").run(collision.id);
    restore.query("UPDATE state_collections SET revision=revision+1 WHERE collection='seat-decisions'").run();
    restore.close();
  }
});

test("an evicted task form prevents a short hold from binding to retained or recreated history", async () => {
  const evicted = form("d", { taskId: "task-evicted" });
  const taskForm = { ...evicted, createdAt: RUN_AT };
  save([
    card("task-evicted", prefix("d"), { prototypeReviews: [taskForm], prototypeReview: { latestReviewId: taskForm.id,
      waitingReviewId: null, createdAt: RUN_AT, title: taskForm.title, rounds: 1 },
      prototypeReviewEvictions: [{ id: evicted.id, project: PROJECT, createdAt: FORM_AT }] }),
    card("task-truncated", prefix("e"), { prototypeReviewHistoryTruncated: true }),
  ]);
  const warn = spyOn(console, "warn");
  try {
    expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
    const task = loadTasksFile().tasks[0]!;
    expect(task.hold?.ref).toBe(prefix("d"));
    expect(route(loadTasksFile().tasks, task)).toMatchObject({ owner: "seat", rule: "unowned" });
    const truncatedTask = loadTasksFile().tasks.find(row => row.id === "task-truncated")!;
    expect(truncatedTask.hold?.ref).toBe(prefix("e"));
    expect(route(loadTasksFile().tasks, truncatedTask)).toMatchObject({ owner: "seat", rule: "unowned" });
    expect(warn.mock.calls.map(([, detail]) => detail)).toContainEqual({ taskId: task.id, reason: "evicted-form-history" });
    expect(warn.mock.calls.map(([, detail]) => detail)).toContainEqual({ taskId: truncatedTask.id, reason: "incomplete-task-history" });
  } finally { warn.mockRestore(); }
});

test("startup refusal and backup failure both leave the old hold and migration receipt untouched", async () => {
  const round = form("9");
  insertSeatRound(round);
  save([card("waiting", prefix("9"))]);
  const before = loadTasksFile();
  const guard = spyOn(ownership, "assertStateStartupMutation").mockImplementation((directory, step, env = process.env) => {
    throw new ownership.StateStartupMutationRefused(step, directory, env);
  });
  try {
    await expect(migrateWaitingFormRefsAtStartup(RUN_AT)).rejects.toBeInstanceOf(ownership.StateStartupMutationRefused);
  } finally {
    guard.mockRestore();
  }
  expect(loadTasksFile()).toEqual(before);
  expect(backupNames()).toEqual([]);
  fs.mkdirSync(path.dirname(backupDir()), { recursive: true });
  fs.writeFileSync(backupDir(), "fixture blocks backup creation");
  await expect(migrateWaitingFormRefsAtStartup(RUN_AT)).rejects.toThrow(/Waiting form reference migration backup refused: failed: E\w+:/);
  const marker = statePath("tasks-row-preparation.json");
  fs.unlinkSync(marker);
  expect(() => prepareTaskRows()).toThrow(/task row preparation backup refused: failed: E\w+:/);
  expect(fs.existsSync(marker)).toBe(false);
  expect(loadTasksFile()).toEqual(before);
});

test("a matching form written after the backup invalidates the migration evidence", async () => {
  const round = form("9");
  insertSeatRound(round);
  save([card("waiting", prefix("9"))]);
  const before = loadTasksFile();
  const backup = durability.backupDatabase;
  const addCollision = spyOn(durability, "backupDatabase").mockImplementation((...args) => {
    const verdict = backup(...args);
    insertSeatRound({ ...round, id: `${prefix("9")}${"b".repeat(24)}` });
    return verdict;
  });
  try {
    await expect(migrateWaitingFormRefsAtStartup(RUN_AT)).rejects.toThrow("evidence changed");
    expect(loadTasksFile()).toEqual(before);
  } finally {
    addCollision.mockRestore();
  }
  expect(await migrateWaitingFormRefsAtStartup(RUN_AT)).toBe(0);
  expect(loadTasksFile().tasks).toEqual(before.tasks);
  expect(loadTasksFile().migrations?.[WAITING_FORM_REF_MIGRATION]).toBe(RUN_AT);
});
