/* The startup import of existing decisions: docs/design/operator-decisions-table.md
   §3.5 and the S2 test list of §4, plus the snapshot and transcript sources
   added to S2. Every database, snapshot and transcript here is synthetic and
   lives in this test's own temporary directories. */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeStateWriterConnections, resetStateReadonlyReaderForTests } from "@/lib/state/sqliteStateStore";
import { prototypeDecisionText } from "@/lib/prototypeReview/decision";
import type { PrototypeDecision, PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { dryRunInto } from "../../../scripts/operator-decisions-import";
import { importOperatorDecisions, type OperatorDecisionImportOptions, type OperatorDecisionSourceReport } from "./import";
import { OPERATOR_DECISION_PROJECTION_TRIGGERS, operatorDecisionSchema } from "./schema";
import { CREATED, at, count, decisionRows, fixtureDecision, fixtureRound, putRow, roundId, scratchState } from "./decisions.fixture";

const roots: string[] = [];
const NOW = "2026-12-11T12:00:00.000Z";
afterEach(() => {
  closeStateWriterConnections();
  resetStateReadonlyReaderForTests();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const answers = (place: number, scope: number) => [{ questionId: "place", options: [place] }, { questionId: "scope", options: [scope] }];
const decided = (n: number, decision: PrototypeDecision, extra: Partial<PrototypeReviewRound> = {}): PrototypeReviewRound => ({ ...fixtureRound(n, extra), decision });
const legatus = { kind: "legatus" as const, conversationId: "conversation_legatus" };

/** Rows that existed before this release: written with the projection triggers absent. */
function beforeTriggers(db: Database, seed: () => void): void {
  for (const name of OPERATOR_DECISION_PROJECTION_TRIGGERS) db.exec(`DROP TRIGGER ${name}`);
  try { seed(); }
  finally { for (const sql of operatorDecisionSchema) db.exec(sql); }
}

function logRow(db: Database, n: number, answeredAt: string, author: unknown, answerList: unknown, questions: unknown = fixtureRound(n).questions, taskId: string | null = null): void {
  db.query(`INSERT INTO legatus_decision_log(review_id, at, project, task_id, subject, author, answers, questions) VALUES (?, ?, 'project-a', ?, ?, ?, ?, ?)`)
    .run(roundId(n), answeredAt, taskId, `Synthetic form ${n}`, JSON.stringify(author), typeof answerList === "string" ? answerList : JSON.stringify(answerList),
      typeof questions === "string" ? questions : JSON.stringify(questions));
}

function history(db: Database, round: { id: string; project: string; createdAt: string }): void {
  const recordKey = JSON.stringify([round.project, round.id]);
  putRow(db, "seat-decision-history", recordKey, { id: round.id, project: round.project, createdAt: round.createdAt, taskId: null, recordKey });
}

function emptyDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decisions-empty-"));
  roots.push(root);
  return path.join(root, "absent");
}

function run(file: string, options: OperatorDecisionImportOptions = {}) {
  return importOperatorDecisions({ filename: file, now: () => new Date(NOW), snapshotDir: emptyDir(), transcriptIndex: emptyDir(), ...options });
}
const bySource = (sources: OperatorDecisionSourceReport[], source: string) => sources.find(item => item.source === source)!;
const counts = (report: OperatorDecisionSourceReport) => ({ decisions: report.run.decisions, revisions: report.run.revisions, excluded: report.excluded });

/** A, B and C as they stood before the triggers, with every overlap §3.5 names. */
function seedSources(db: Database): void {
  beforeTriggers(db, () => {
    putRow(db, "tasks", "t:task-a", { id: "task-a", project: "project-a", prototypeReviews: [
      decided(1, fixtureDecision(at(1), { kind: "operator" }, answers(0, 1)), { taskId: "task-a" }),
      decided(2, fixtureDecision(at(2), { kind: "operator" }, undefined), { taskId: "task-a" }),
      fixtureRound(3, { taskId: "task-a" }),
    ], prototypeReviewReplica: { rounds: [fixtureRound(90), fixtureRound(91)] } });
    // Legatus's answer is still current on 4; the operator replaced it on 5.
    putRow(db, "seat-decisions", roundId(4), decided(4, fixtureDecision(at(4), legatus, answers(0, 0))));
    putRow(db, "seat-decisions", roundId(5), decided(5, fixtureDecision(at(6), { kind: "operator" }, answers(1, 1), { revision: 2 })));
    putRow(db, "seat-decisions", roundId(6), decided(6, fixtureDecision(at(6), { kind: "operator" }, undefined)));
    logRow(db, 4, at(4), legatus, answers(0, 0));
    logRow(db, 5, at(5), { ...legatus, ruleId: "r_log" }, answers(0, 0));
    logRow(db, 7, at(7), legatus, answers(1, 0));
    logRow(db, 8, at(8), legatus, answers(0, 0), "not json");
  });
}

test("each source imports under its own provenance and counts what it leaves out", async () => {
  const { file, db } = scratchState(roots);
  try {
    seedSources(db);
    expect(count(db, "operator_decision_revisions")).toBe(0);
    const report = await run(file);
    expect(counts(bySource(report.sources, "task"))).toEqual({
      decisions: { candidates: 2, inserted: 2, present: 0 }, revisions: { candidates: 2, inserted: 2, present: 0 },
      excluded: { closure: 1, "replica-round": 2 },
    });
    expect(counts(bySource(report.sources, "seat"))).toEqual({
      decisions: { candidates: 4, inserted: 4, present: 0 }, revisions: { candidates: 4, inserted: 4, present: 0 },
      excluded: { closure: 1 },
    });
    expect(bySource(report.sources, "task")).toMatchObject({ scanned: 1, completed: true });
    expect(bySource(report.sources, "seat")).toMatchObject({ scanned: 3, completed: true });
    const rows = decisionRows(db);
    expect(rows.filter(row => row.decision_key.includes(roundId(1))).map(row => [row.source, row.task_id, row.choice_json])).toEqual([
      ["migrated-task", "task-a", '["Existing review"]'], ["migrated-task", "task-a", '["Phone"]'],
    ]);
    expect(rows.filter(row => row.decision_key.includes(roundId(4))).every(row => row.source === "migrated-seat" && row.answered_by === "legatus")).toBe(true);
    expect(rows.some(row => [2, 3, 6, 90, 91].some(n => row.decision_key.includes(roundId(n))))).toBe(false);
  } finally { db.close(); }
});

test("the Legatus log adds only what A and B do not hold: a replaced first answer and an evicted round", async () => {
  const { file, db } = scratchState(roots);
  try {
    seedSources(db);
    const log = bySource((await run(file)).sources, "legatus-log");
    // 4 is still current in B (present); 5's first answer was replaced (new revision); 7 left B (new decision).
    expect(counts(log)).toEqual({
      decisions: { candidates: 6, inserted: 2, present: 4 }, revisions: { candidates: 6, inserted: 4, present: 2 },
      excluded: { unparsable: 1 },
    });
    expect(decisionRows(db, roundId(5)).filter(row => row.question_id === "place").map(row => [row.source, row.answered_by, row.answered_via, row.cited_rule_id, row.answered_at])).toEqual([
      ["migrated-legatus-log", "legatus", "legatus", "r_log", at(5)],
      ["migrated-seat", "operator", "viewer", null, at(6)],
    ]);
    expect(decisionRows(db, roundId(7)).map(row => [row.source, row.asked_at, row.choice_json])).toEqual([
      ["migrated-legatus-log", at(7), '["New window"]'], ["migrated-legatus-log", at(7), '["Desktop"]'],
    ]);
  } finally { db.close(); }
});

test("the Legatus log over task rounds: a current answer dedups at the same time, and an amended one keeps Legatus's first revision", async () => {
  const { file, db } = scratchState(roots);
  const task = (rounds: PrototypeReviewRound[]) => ({ id: "task-l", project: "project-a", prototypeReviews: rounds });
  const first = (n: number) => decided(n, fixtureDecision(at(n), legatus, answers(0, 0)), { taskId: "task-l" });
  const amended = (n: number) => decided(n, fixtureDecision(at(n + 10), { kind: "operator" }, answers(1, 1), { revision: 2 }), { taskId: "task-l" });
  try {
    beforeTriggers(db, () => {
      // 70 is still Legatus's; 71 was amended before this release; 72 is amended below, after it.
      putRow(db, "tasks", "t:task-l", task([first(70), amended(71), first(72)]));
      for (const n of [70, 71, 72]) logRow(db, n, at(n), legatus, answers(0, 0), undefined, "task-l");
    });
    putRow(db, "tasks", "t:task-l", task([first(70), amended(71), amended(72)]));
    const log = bySource((await run(file)).sources, "legatus-log");
    expect(counts(log)).toEqual({
      decisions: { candidates: 6, inserted: 0, present: 6 }, revisions: { candidates: 6, inserted: 2, present: 4 }, excluded: {},
    });
    const shape = (n: number) => decisionRows(db, roundId(n)).filter(row => row.question_id === "place")
      .map(row => [row.source, row.task_id, row.answered_by, row.choice_json, row.answered_at]);
    expect(shape(70)).toEqual([["migrated-task", "task-l", "legatus", '["Existing review"]', at(70)]]);
    expect(shape(71)).toEqual([
      ["migrated-legatus-log", "task-l", "legatus", '["Existing review"]', at(71)],
      ["migrated-task", "task-l", "operator", '["New window"]', at(81)],
    ]);
    // The amendment kept the answer it replaced (cutover trigger); the log adds nothing more.
    expect(shape(72)).toEqual([
      ["form", "task-l", "legatus", '["Existing review"]', at(72)],
      ["form", "task-l", "operator", '["New window"]', at(82)],
    ]);
  } finally { db.close(); }
});

test("a deadline answer kept only in the Legatus log is a whole-form skip through the deadline, as the live projection records it", async () => {
  const { file, db } = scratchState(roots);
  const deadline = { ...legatus, via: "deadline" as const, ruleId: "r_deadline" };
  try {
    beforeTriggers(db, () => logRow(db, 75, at(75), deadline, answers(0, 0)));
    putRow(db, "seat-decisions", roundId(76), decided(76, fixtureDecision(at(76), deadline, answers(0, 0), { skipped: true })));
    await run(file);
    const shape = (n: number) => decisionRows(db, roundId(n))
      .map(row => [row.question_id, row.answered_by, row.answered_via, row.outcome, row.choice_json, row.chose_recommended, row.cited_rule_id]);
    expect(shape(75)).toEqual(shape(76));
    expect(shape(75)).toEqual([
      ["place", "legatus", "deadline", "form-skipped", '["Existing review"]', 1, "r_deadline"],
      ["scope", "legatus", "deadline", "form-skipped", '["Desktop"]', 1, "r_deadline"],
    ]);
    expect(decisionRows(db, roundId(75)).every(row => row.source === "migrated-legatus-log")).toBe(true);
  } finally { db.close(); }
});

test("a re-run inserts nothing, whether the sources are marked complete or read again from the start", async () => {
  const { file, db } = scratchState(roots);
  try {
    seedSources(db);
    await run(file);
    const before = { decisions: count(db, "operator_decisions"), revisions: count(db, "operator_decision_revisions") };
    const again = await run(file);
    expect(again.sources.filter(item => ["task", "seat", "legatus-log"].includes(item.source)).map(item => item.skipped)).toEqual(["complete", "complete", "complete"]);
    db.exec("DELETE FROM operator_decision_imports");
    const fresh = await run(file);
    for (const source of ["task", "seat", "legatus-log"]) {
      expect(bySource(fresh.sources, source).run.decisions.inserted).toBe(0);
      expect(bySource(fresh.sources, source).run.revisions.inserted).toBe(0);
    }
    expect({ decisions: count(db, "operator_decisions"), revisions: count(db, "operator_decision_revisions") }).toEqual(before);
  } finally { db.close(); }
});

test("a failed page leaves the cursor at the last committed page and the next run resumes there", async () => {
  const { file, db } = scratchState(roots);
  try {
    beforeTriggers(db, () => {
      for (let n = 1; n <= 5; n += 1) {
        putRow(db, "tasks", `t:task-${n}`, { id: `task-${n}`, project: "project-a",
          prototypeReviews: [decided(n, fixtureDecision(at(n), { kind: "operator" }, answers(0, 0)), { taskId: `task-${n}` })] });
      }
    });
    await expect(run(file, { pageSize: 2, beforeCommit: (source, page) => { if (source === "task" && page === 1) throw new Error("injected page failure"); } }))
      .rejects.toThrow();
    expect(db.query("SELECT cursor, scanned, heads, completed_at FROM operator_decision_imports WHERE source = 'task'").get())
      .toEqual({ cursor: "t:task-2", scanned: 2, heads: 4, completed_at: null });
    expect(count(db, "operator_decisions")).toBe(4);
    const resumed = bySource((await run(file, { pageSize: 2 })).sources, "task");
    expect(resumed).toMatchObject({ scanned: 5, heads: 10, revisions: 10, completed: true });
    expect(resumed.run.scanned).toBe(3);
    expect(count(db, "operator_decisions")).toBe(10);
  } finally { db.close(); }
});

test("a version-2 import deletes only imported rows, keeps live answers and imports again", async () => {
  const { file, db } = scratchState(roots);
  try {
    seedSources(db);
    await run(file);
    const imported = db.query<{ n: number }, []>("SELECT count(*) AS n FROM operator_decision_revisions WHERE source GLOB 'migrated-*'").get()!.n;
    // A live answer after the deploy, projected by the trigger.
    putRow(db, "seat-decisions", roundId(9), decided(9, fixtureDecision(at(9), { kind: "operator" }, answers(0, 0))));
    const live = decisionRows(db, roundId(9));
    expect(live.map(row => row.source)).toEqual(["form", "form"]);
    const report = await run(file, { version: 2 });
    expect(report.rolledBack).toEqual({ revisions: imported, decisions: expect.any(Number) });
    expect(report.version).toBe(2);
    expect(decisionRows(db, roundId(9))).toEqual(live);
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM operator_decision_revisions WHERE source GLOB 'migrated-*'").get()!.n).toBe(imported);
    expect(db.query("SELECT DISTINCT version FROM operator_decision_imports").all()).toEqual([{ version: 2 }]);
    /* An older import version never undoes a newer one. */
    expect(bySource((await run(file, { version: 1 })).sources, "task").skipped).toBe("newer-version");
  } finally { db.close(); }
});

test("an answer written before this release survives an amendment or a removal that lands before its page is read", async () => {
  const { file, db } = scratchState(roots);
  const operator = { kind: "operator" as const };
  const taskRow = (name: string, round: PrototypeReviewRound) => ({ id: name, project: "project-a", prototypeReviews: [round] });
  try {
    beforeTriggers(db, () => {
      putRow(db, "tasks", "t:task-1", taskRow("task-1", decided(50, fixtureDecision(at(1), operator, answers(0, 0)), { taskId: "task-1" })));
      putRow(db, "tasks", "t:task-2", taskRow("task-2", decided(51, fixtureDecision(at(2), operator, answers(0, 0)), { taskId: "task-2" })));
      putRow(db, "tasks", "t:task-3", taskRow("task-3", decided(54, fixtureDecision(at(5), operator, answers(0, 0)), { taskId: "task-3" })));
      putRow(db, "seat-decisions", roundId(52), decided(52, fixtureDecision(at(3), operator, answers(0, 0))));
      putRow(db, "seat-decisions", roundId(53), decided(53, fixtureDecision(at(4), operator, answers(0, 0))));
    });
    const deleteRow = (collection: string, key: string) => db.query("DELETE FROM state_rows WHERE collection = ? AND row_key = ?").run(collection, key);
    const report = await run(file, { pageSize: 1, beforePage: (source, page) => {
      // task-1 is imported; task-2 is amended and task-3 deleted before their pages.
      if (source === "task" && page === 1) {
        putRow(db, "tasks", "t:task-2", taskRow("task-2", decided(51, fixtureDecision(at(12), operator, answers(1, 1), { revision: 2 }), { taskId: "task-2" })));
        deleteRow("tasks", "t:task-3");
      }
      // Before any seat page: 52 is amended, 53 evicted.
      if (source === "seat" && page === 0) {
        putRow(db, "seat-decisions", roundId(52), decided(52, fixtureDecision(at(13), operator, answers(1, 1), { revision: 2 })));
        deleteRow("seat-decisions", roundId(53));
      }
    } });
    expect(bySource(report.sources, "task")).toMatchObject({ completed: true, scanned: 2 });
    // No fallback took part: no Legatus log rows, no snapshots, no transcript.
    expect(db.query("SELECT count(*) AS n FROM legatus_decision_log").get()).toEqual({ n: 0 });
    const shape = (n: number) => decisionRows(db, roundId(n)).filter(row => row.question_id === "place").map(row => [row.source, row.choice_json, row.answered_at]);
    expect(shape(50)).toEqual([["migrated-task", '["Existing review"]', at(1)]]);
    expect(shape(51)).toEqual([["form", '["Existing review"]', at(2)], ["form", '["New window"]', at(12)]]);
    expect(shape(54)).toEqual([["form", '["Existing review"]', at(5)]]);
    expect(shape(52)).toEqual([["form", '["Existing review"]', at(3)], ["form", '["New window"]', at(13)]]);
    expect(shape(53)).toEqual([["form", '["Existing review"]', at(4)]]);
  } finally { db.close(); }
});

test("a page or a version reset queued behind another writer commits nothing once release authority is gone", async () => {
  const { file, db } = scratchState(roots);
  try {
    beforeTriggers(db, () => {
      for (let n = 1; n <= 3; n += 1) {
        putRow(db, "tasks", `t:task-${n}`, { id: `task-${n}`, project: "project-a",
          prototypeReviews: [decided(n, fixtureDecision(at(n), { kind: "operator" }, answers(0, 0)), { taskId: `task-${n}` })] });
      }
    });
    let stale = false;
    const assertActive = () => { if (stale) throw new Error("lost release authority"); };
    /* Another connection holds the SQLite write lock; while the import waits
       for it, the release fence revokes authority, then the lock is freed. */
    const queueBehindWriter = () => {
      db.exec("BEGIN IMMEDIATE");
      setTimeout(() => { stale = true; db.exec("COMMIT"); }, 50);
    };
    const state = () => ({
      imports: db.query("SELECT source, version, cursor, scanned, completed_at FROM operator_decision_imports ORDER BY source").all(),
      rows: decisionRows(db),
      archive: db.query("SELECT count(*) AS n FROM operator_decision_import_archive").get(),
    });

    const queued: { state?: ReturnType<typeof state> } = {};
    await expect(run(file, { pageSize: 1, assertActive, beforePage: (source, page) => {
      if (source === "task" && page === 1) { queued.state = state(); queueBehindWriter(); }
    } })).rejects.toThrow("lost release authority");
    expect(queued.state!.imports).toEqual([{ source: "task", version: 1, cursor: "t:task-1", scanned: 1, completed_at: null }]);
    expect(state()).toEqual(queued.state!);

    stale = false;
    await run(file);
    const complete = state();
    expect(complete.rows.length).toBe(6);
    queueBehindWriter();
    await expect(run(file, { version: 2, assertActive })).rejects.toThrow("lost release authority");
    expect(state()).toEqual(complete);
  } finally { db.close(); }
});

test("a version change archives every imported row it deletes, so an answer whose source is gone stays recoverable", async () => {
  const { file, db } = scratchState(roots);
  try {
    beforeTriggers(db, () => {
      putRow(db, "tasks", "t:task-a", { id: "task-a", project: "project-a",
        prototypeReviews: [decided(1, fixtureDecision(at(1), { kind: "operator" }, answers(0, 1)), { taskId: "task-a" })] });
      putRow(db, "seat-decisions", roundId(2), decided(2, fixtureDecision(at(2), legatus, answers(1, 0))));
    });
    await run(file);
    const imported = decisionRows(db);
    expect(imported.map(row => row.source)).toEqual(["migrated-task", "migrated-task", "migrated-seat", "migrated-seat"]);
    // Both sources go: the task is deleted and the seat round evicted. The table keeps the answers.
    db.query("DELETE FROM state_rows WHERE row_key IN ('t:task-a', ?)").run(roundId(2));
    expect(decisionRows(db)).toEqual(imported);
    putRow(db, "seat-decisions", roundId(3), decided(3, fixtureDecision(at(3), { kind: "operator" }, answers(0, 0))));
    const live = decisionRows(db, roundId(3));

    const archive = () => db.query<{ kind: string; row_key: string; archived_version: number; source: string | null; choice: string | null }, []>(`SELECT kind, row_key, archived_version,
        json_extract(row_json, '$.source') AS source, json_extract(row_json, '$.choice_json') AS choice
      FROM operator_decision_import_archive ORDER BY kind, row_key`).all();
    const expected = [
      ...imported.map(row => ({ kind: "decision", row_key: row.decision_key, archived_version: 1, source: null, choice: null })),
      ...imported.map(row => ({ kind: "revision", row_key: row.revision_key, archived_version: 1, source: row.source, choice: row.choice_json })),
    ].sort((a, b) => a.kind.localeCompare(b.kind) || a.row_key.localeCompare(b.row_key));
    /* A rebuild that fails after the reset: the copies are already kept. */
    await expect(run(file, { version: 2, beforeCommit: source => { if (source === "task") throw new Error("injected rebuild failure"); } }))
      .rejects.toThrow("injected rebuild failure");
    expect(archive()).toEqual(expected);
    expect(decisionRows(db, roundId(1))).toEqual([]);
    expect(decisionRows(db, roundId(3))).toEqual(live);
    const archivedDecision = db.query<{ row_json: string }, [string]>("SELECT row_json FROM operator_decision_import_archive WHERE row_key = ?")
      .get(`form:${roundId(1)}/place`)!;
    expect(JSON.parse(archivedDecision.row_json)).toMatchObject({ question: "Where should this live?", task_id: "task-a", project: "project-a" });
    /* The completed rebuild keeps them too, and the live answer. */
    const report = await run(file, { version: 2 });
    expect(report.rolledBack).toBeNull();
    expect(archive()).toEqual(expected);
    expect(decisionRows(db, roundId(3))).toEqual(live);
  } finally { db.close(); }
});

test("the dry run reads committed WAL content and leaves the source, its -wal and its -shm byte for byte unchanged", async () => {
  const { root, file, db } = scratchState(roots);
  try {
    // Only this connection stays open, so SQLite keeps the WAL beside the source.
    closeStateWriterConnections();
    resetStateReadonlyReaderForTests();
    expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("PRAGMA wal_autocheckpoint = 0");
    seedSources(db);
    const sidecars = ["", "-wal", "-shm"].map(suffix => `${file}${suffix}`);
    const digest = () => sidecars.map(name => fs.existsSync(name) ? new Bun.CryptoHasher("sha256").update(fs.readFileSync(name)).digest("hex") : null);
    const listing = () => fs.readdirSync(root).sort();
    const before = { digest: digest(), listing: listing() };
    expect(before.digest.every(Boolean)).toBe(true);
    /* The seeded rows are only in the WAL: the main file alone holds no task row. */
    const mainOnly = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decisions-main-only-"));
    roots.push(mainOnly);
    fs.copyFileSync(file, path.join(mainOnly, "state.sqlite"));
    const bare = new Database(path.join(mainOnly, "state.sqlite"));
    try { expect(bare.query("SELECT count(*) AS n FROM state_rows WHERE collection = 'tasks'").get()).toEqual({ n: 0 }); } finally { bare.close(); }

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decisions-dry-run-test-"));
    roots.push(scratch);
    const report = await dryRunInto({ source: file, snapshots: emptyDir(), transcriptIndex: path.join(root, "absent.sqlite") }, scratch);
    expect({ digest: digest(), listing: listing() }).toEqual(before);
    expect(bySource(report.sources, "task").run.decisions.inserted).toBe(2);
    expect(bySource(report.sources, "legatus-log").run.revisions.inserted).toBe(4);
    expect(bySource(report.sources, "snapshot").skipped).toBe("no-snapshots");
    // No evicted rounds: the transcript source finishes without opening an index.
    expect(bySource(report.sources, "transcript")).toMatchObject({ completed: true, scanned: 0 });
    expect(count(db, "operator_decisions")).toBe(0);
  } finally { db.close(); }
});

/* Snapshot files, as the pre-deploy job writes them. */
function snapshot(directory: string, name: string, rounds: PrototypeReviewRound[]): void {
  fs.mkdirSync(directory, { recursive: true });
  const collections = { "seat-decisions": rounds.map(round => ({ rowKey: round.id, rowRevision: 1, value: JSON.stringify(round) })), "seat-decision-history": [] };
  fs.writeFileSync(path.join(directory, `seat-decisions-${name}.json`), JSON.stringify({
    takenAt: name, sha256: "synthetic", counts: { "seat-decisions": rounds.length, "seat-decision-history": 0 },
    decided: rounds.filter(round => round.decision).length, collections,
  }), { mode: 0o600 });
}

test("snapshots import evicted rounds, dedup against live B and across files, and add a later answer without overwriting", async () => {
  const { root, file, db } = scratchState(roots);
  const snapshots = path.join(root, "snapshots");
  try {
    beforeTriggers(db, () => {
      putRow(db, "seat-decisions", roundId(10), decided(10, fixtureDecision(at(1), { kind: "operator" }, answers(0, 0))));
    });
    snapshot(snapshots, "2026-12-11T10-00-00Z", [
      decided(10, fixtureDecision(at(1), { kind: "operator" }, answers(0, 0))),
      decided(11, fixtureDecision(at(2), legatus, answers(0, 0))),
      decided(13, fixtureDecision(at(3), { kind: "operator" }, answers(1, 1))),
      fixtureRound(14),
    ]);
    snapshot(snapshots, "2026-12-11T10-15-00Z", [
      decided(11, fixtureDecision(at(8), { kind: "operator" }, answers(1, 0), { revision: 2 })),
      decided(13, fixtureDecision(at(3), { kind: "operator" }, answers(1, 1))),
    ]);
    fs.writeFileSync(path.join(snapshots, "seat-decisions-2026-12-11T10-20-00Z.json"), "{ not json", { mode: 0o600 });
    // The job's temporary file is not a snapshot.
    fs.writeFileSync(path.join(snapshots, "seat-decisions-2026-12-11T10-25-00Z.json.tmp"), "{ partial", { mode: 0o600 });
    const report = await run(file, { snapshotDir: snapshots });
    const snap = bySource(report.sources, "snapshot");
    // File 1: 10 is live B's (present), 11 and 13 are new; file 2: 11's later answer is new, 13 is present.
    expect(counts(snap)).toEqual({
      decisions: { candidates: 10, inserted: 4, present: 6 }, revisions: { candidates: 10, inserted: 6, present: 4 },
      excluded: { "malformed-file": 1 },
    });
    expect(decisionRows(db, roundId(10)).map(row => row.source)).toEqual(["migrated-seat", "migrated-seat"]);
    expect(decisionRows(db, roundId(13)).map(row => row.source)).toEqual(["migrated-snapshot", "migrated-snapshot"]);
    expect(decisionRows(db, roundId(11)).filter(row => row.question_id === "place").map(row => [row.answered_by, row.choice_json, row.answered_at])).toEqual([
      ["legatus", '["Existing review"]', at(2)], ["operator", '["New window"]', at(8)],
    ]);

    /* A later file with the stale first answer adds nothing; the latest answer stays the operator's. */
    snapshot(snapshots, "2026-12-11T10-30-00Z", [decided(11, fixtureDecision(at(2), legatus, answers(0, 0)))]);
    const later = bySource((await run(file, { snapshotDir: snapshots })).sources, "snapshot");
    expect(later.run).toMatchObject({ scanned: 1, revisions: { inserted: 0, present: 2 } });
    const latest = db.query<{ answered_by: string }, [string]>(`SELECT r.answered_by FROM operator_decision_revisions r
      WHERE r.decision_id = ? ORDER BY r.answered_at DESC, r.revision_key DESC LIMIT 1`).get(`form:${roundId(11)}/place`);
    expect(latest).toEqual({ answered_by: "operator" });
    /* Nothing new: no page runs. */
    expect(bySource((await run(file, { snapshotDir: snapshots })).sources, "snapshot").run.pages).toBe(0);
  } finally { db.close(); }
});

test("a snapshot that cannot be read now keeps the cursor before it, and the next start imports it", async () => {
  // Root reads a file whatever its mode; the case needs an ordinary account.
  if (process.getuid?.() === 0) return;
  const { root, file, db } = scratchState(roots);
  const snapshots = path.join(root, "snapshots");
  const blocked = path.join(snapshots, "seat-decisions-2026-12-11T10-15-00Z.json");
  try {
    snapshot(snapshots, "2026-12-11T10-00-00Z", [decided(80, fixtureDecision(at(1), { kind: "operator" }, answers(0, 0)))]);
    // The only copy of 81's answer: the round has left B.
    snapshot(snapshots, "2026-12-11T10-15-00Z", [decided(81, fixtureDecision(at(2), { kind: "operator" }, answers(1, 1)))]);
    fs.chmodSync(blocked, 0o000);
    const first = await run(file, { snapshotDir: snapshots });
    expect(bySource(first.sources, "snapshot")).toMatchObject({ skipped: "snapshot-unreadable", completed: false });
    expect(bySource(first.sources, "snapshot").excluded).toEqual({});
    expect(db.query("SELECT cursor FROM operator_decision_imports WHERE source = 'snapshot'").get()).toEqual({ cursor: "seat-decisions-2026-12-11T10-00-00Z.json" });
    expect(decisionRows(db, roundId(81))).toEqual([]);
    // The sources after it still ran.
    expect(bySource(first.sources, "legatus-log").completed).toBe(true);

    fs.chmodSync(blocked, 0o600);
    const second = bySource((await run(file, { snapshotDir: snapshots })).sources, "snapshot");
    expect(second).toMatchObject({ completed: true });
    expect(second.excluded).toEqual({});
    expect(second.skipped).toBeUndefined();
    expect(decisionRows(db, roundId(81)).map(row => [row.source, row.choice_json])).toEqual([
      ["migrated-snapshot", '["New window"]'], ["migrated-snapshot", '["Phone"]'],
    ]);
  } finally {
    if (fs.existsSync(blocked)) fs.chmodSync(blocked, 0o600);
    db.close();
  }
});

/* The transcript search index, as transcriptSearch.ts lays out the columns read here. */
function transcriptIndex(root: string, messages: Array<{ path: string; project: string; line: number; at: string; body: string; speaker?: string }>): string {
  const file = path.join(root, "transcript-search.sqlite");
  const db = new Database(file);
  try {
    db.exec(`CREATE TABLE transcript_files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, project TEXT NOT NULL,
        engine TEXT NOT NULL, messages_count INTEGER NOT NULL, indexed_at INTEGER NOT NULL);
      CREATE TABLE transcript_messages (id INTEGER PRIMARY KEY, transcript_path TEXT NOT NULL, message_index INTEGER NOT NULL,
        speaker TEXT NOT NULL, timestamp INTEGER, byte_offset INTEGER NOT NULL, line_number INTEGER NOT NULL, body TEXT NOT NULL, body_hash TEXT NOT NULL)`);
    for (const [index, message] of messages.entries()) {
      db.query("INSERT OR IGNORE INTO transcript_files VALUES (?, 0, 0, ?, 'claude', 0, 0)").run(message.path, message.project);
      db.query("INSERT INTO transcript_messages(transcript_path, message_index, speaker, timestamp, byte_offset, line_number, body, body_hash) VALUES (?, ?, ?, ?, 0, ?, ?, '')")
        .run(message.path, index, message.speaker ?? "user", Math.floor(Date.parse(message.at) / 1000), message.line, message.body);
    }
  } finally { db.close(); }
  return file;
}
const agenda = (round: PrototypeReviewRound) => `Open decision forms: 1 waiting on the operator.\n- prototype ${round.id} | seat form | asked 2h ago | current | ${round.title}`;
const decisionText = (round: PrototypeReviewRound, decision: PrototypeDecision, actor: "operator" | "legatus") => prototypeDecisionText(null, round, decision, undefined, actor);

test("transcript recovery takes exactly one decision message per evicted round and skips everything else, counted", async () => {
  const { root, file, db } = scratchState(roots);
  const rounds = new Map([20, 21, 22, 23, 24, 25, 26, 27, 28].map(n => [n, fixtureRound(n, { title: `Synthetic question ${n}` })]));
  const r = (n: number) => rounds.get(n)!;
  try {
    for (const round of rounds.values()) history(db, round);
    const snapshots = path.join(root, "snapshots");
    snapshot(snapshots, "2026-12-11T10-00-00Z", [{ ...r(25), decision: fixtureDecision(at(5), { kind: "operator" }, answers(0, 0)) }]);
    const legatusAnswer = fixtureDecision(at(30), legatus, answers(0, 1));
    const operatorAnswer = fixtureDecision(at(31), { kind: "operator" },
      [{ questionId: "place", options: [], other: true, customText: "Somewhere else." }, { questionId: "scope", options: [0] }], { comment: "Synthetic comment." });
    const index = transcriptIndex(root, [
      ...[20, 21, 23, 24, 25, 26].map((n, line) => ({ path: "transcripts/seat-a.jsonl", project: "project-a", line: line + 1, at: at(1), body: agenda(r(n)) })),
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 10, at: at(30), body: decisionText(r(20), legatusAnswer, "legatus") },
      // The same message replayed into a resumed transcript, with its own time, is one message; an agent's echo is none.
      { path: "transcripts/seat-a-resumed.jsonl", project: "project-a", line: 3, at: at(30), body: decisionText(r(20), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 11, at: at(33), speaker: "assistant", body: decisionText(r(20), operatorAnswer, "operator") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 12, at: at(30), body: decisionText(r(21), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 13, at: at(34), body: decisionText(r(21), operatorAnswer, "operator") },
      { path: "transcripts/seat-b.jsonl", project: "project-b", line: 1, at: at(30), body: decisionText(r(23), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 14, at: "2026-11-30T09:00:00.000Z", body: decisionText(r(24), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 15, at: at(31), body: decisionText(r(26), operatorAnswer, "operator") },
      // Two turns of one transcript with the same text are two messages, even in the same second.
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 7, at: at(1), body: agenda(r(27)) },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 16, at: at(35), body: decisionText(r(27), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 17, at: at(35), body: decisionText(r(27), legatusAnswer, "legatus") },
      // Identical text at another time in another transcript is another message too.
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 8, at: at(1), body: agenda(r(28)) },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 18, at: at(36), body: decisionText(r(28), legatusAnswer, "legatus") },
      { path: "transcripts/seat-c.jsonl", project: "project-a", line: 1, at: at(37), body: decisionText(r(28), legatusAnswer, "legatus") },
    ]);
    const transcript = bySource((await run(file, { snapshotDir: snapshots, transcriptIndex: index })).sources, "transcript");
    expect(transcript).toMatchObject({ scanned: 9, completed: true });
    expect(transcript.excluded).toEqual({ "already-recorded": 1, "ambiguous-message": 3, "no-title": 1, "project-mismatch": 1, "no-message": 1 });
    expect(transcript.run.decisions).toEqual({ candidates: 4, inserted: 4, present: 0 });

    expect(decisionRows(db, r(20).id).map(row => [row.question_id, row.question, row.source, row.answered_by, row.answered_via, row.outcome,
      row.choice_json, row.recommendation, row.chose_recommended, row.message_ref, row.answered_at, row.asked_at])).toEqual([
      ["transcript-1", "Where should this live?", "migrated-transcript", "legatus", "legatus", "chosen", '["Existing review"]', "Existing review", 1, "transcripts/seat-a-resumed.jsonl:3", at(30), CREATED],
      ["transcript-2", "Which surfaces?", "migrated-transcript", "legatus", "legatus", "chosen", '["Phone"]', null, null, "transcripts/seat-a-resumed.jsonl:3", at(30), CREATED],
    ]);
    expect(decisionRows(db, r(26).id).map(row => [row.answered_by, row.answered_via, row.outcome, row.choice_json, row.comment, row.form_comment])).toEqual([
      ["operator", "unknown", "other", "[]", "Somewhere else.", "Synthetic comment."],
      ["operator", "unknown", "chosen", '["Desktop"]', null, "Synthetic comment."],
    ]);
    expect(decisionRows(db, r(25).id).every(row => row.source === "migrated-snapshot")).toBe(true);
    for (const n of [21, 22, 23, 24, 27, 28]) expect(decisionRows(db, r(n).id)).toEqual([]);
  } finally { db.close(); }
});

test("a snapshot read on a later start replaces the rows recovered from the transcript", async () => {
  const { root, file, db } = scratchState(roots);
  const round = fixtureRound(60, { title: "Synthetic question 60" });
  const answer = fixtureDecision(at(30), legatus, answers(0, 1));
  try {
    history(db, round);
    const index = transcriptIndex(root, [
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 1, at: at(1), body: agenda(round) },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 2, at: at(30), body: decisionText(round, answer, "legatus") },
    ]);
    const snapshots = path.join(root, "snapshots");
    await run(file, { snapshotDir: snapshots, transcriptIndex: index });
    expect(decisionRows(db, round.id).map(row => [row.question_id, row.source])).toEqual([
      ["transcript-1", "migrated-transcript"], ["transcript-2", "migrated-transcript"],
    ]);
    /* A snapshot of the same round turns up before the next start. */
    snapshot(snapshots, "2026-12-11T10-00-00Z", [{ ...round, decision: answer }]);
    const second = bySource((await run(file, { snapshotDir: snapshots, transcriptIndex: index })).sources, "snapshot");
    expect(second.excluded).toEqual({ "replaced-transcript-revision": 2 });
    expect(decisionRows(db, round.id).map(row => [row.question_id, row.source, row.choice_json, row.answered_at])).toEqual([
      ["place", "migrated-snapshot", '["Existing review"]', at(30)], ["scope", "migrated-snapshot", '["Phone"]', at(30)],
    ]);
    expect(db.query("SELECT count(*) AS n FROM operator_decisions WHERE question_id GLOB 'transcript-*'").get()).toEqual({ n: 0 });
    /* A third start changes nothing. */
    await run(file, { snapshotDir: snapshots, transcriptIndex: index });
    expect(decisionRows(db, round.id)).toHaveLength(2);
  } finally { db.close(); }
});

test("without a transcript index the transcript source waits for the next start", async () => {
  const { file, db } = scratchState(roots);
  try {
    history(db, fixtureRound(40));
    const report = bySource((await run(file)).sources, "transcript");
    expect(report).toMatchObject({ skipped: "no-transcript-index", completed: false });
    expect(db.query("SELECT source FROM operator_decision_imports WHERE source = 'transcript'").all()).toEqual([]);
  } finally { db.close(); }
});
