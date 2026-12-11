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

function logRow(db: Database, n: number, answeredAt: string, author: unknown, answerList: unknown, questions: unknown = fixtureRound(n).questions): void {
  db.query(`INSERT INTO legatus_decision_log(review_id, at, project, task_id, subject, author, answers, questions) VALUES (?, ?, 'project-a', NULL, ?, ?, ?, ?)`)
    .run(roundId(n), answeredAt, `Synthetic form ${n}`, JSON.stringify(author), typeof answerList === "string" ? answerList : JSON.stringify(answerList),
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

test("the dry run leaves the source database byte for byte unchanged and reports what it would import", async () => {
  const { root, file, db } = scratchState(roots);
  seedSources(db);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  closeStateWriterConnections();
  resetStateReadonlyReaderForTests();
  const digest = () => new Bun.CryptoHasher("sha256").update(fs.readFileSync(file)).digest("hex");
  const before = digest();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decisions-dry-run-test-"));
  roots.push(scratch);
  const report = await dryRunInto({ source: file, snapshots: emptyDir(), transcriptIndex: path.join(root, "absent.sqlite") }, scratch);
  expect(digest()).toBe(before);
  expect(bySource(report.sources, "task").run.decisions.inserted).toBe(2);
  expect(bySource(report.sources, "snapshot").skipped).toBe("no-snapshots");
  // No evicted rounds: the transcript source finishes without opening an index.
  expect(bySource(report.sources, "transcript")).toMatchObject({ completed: true, scanned: 0 });
  const source = new Database(file, { readonly: true });
  try { expect(count(source, "operator_decisions")).toBe(0); } finally { source.close(); }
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
    const report = await run(file, { snapshotDir: snapshots });
    const snap = bySource(report.sources, "snapshot");
    // File 1: 10 is live B's (present), 11 and 13 are new; file 2: 11's later answer is new, 13 is present.
    expect(counts(snap)).toEqual({
      decisions: { candidates: 10, inserted: 4, present: 6 }, revisions: { candidates: 10, inserted: 6, present: 4 },
      excluded: { "unreadable-file": 1 },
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
  const rounds = new Map([20, 21, 22, 23, 24, 25, 26].map(n => [n, fixtureRound(n, { title: `Synthetic question ${n}` })]));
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
      // The same message indexed again is one message; an agent's echo is none.
      { path: "transcripts/seat-a-resumed.jsonl", project: "project-a", line: 3, at: at(32), body: decisionText(r(20), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 11, at: at(33), speaker: "assistant", body: decisionText(r(20), operatorAnswer, "operator") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 12, at: at(30), body: decisionText(r(21), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 13, at: at(34), body: decisionText(r(21), operatorAnswer, "operator") },
      { path: "transcripts/seat-b.jsonl", project: "project-b", line: 1, at: at(30), body: decisionText(r(23), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 14, at: "2026-11-30T09:00:00.000Z", body: decisionText(r(24), legatusAnswer, "legatus") },
      { path: "transcripts/seat-a.jsonl", project: "project-a", line: 15, at: at(31), body: decisionText(r(26), operatorAnswer, "operator") },
    ]);
    const transcript = bySource((await run(file, { snapshotDir: snapshots, transcriptIndex: index })).sources, "transcript");
    expect(transcript).toMatchObject({ scanned: 7, completed: true });
    expect(transcript.excluded).toEqual({ "already-recorded": 1, "ambiguous-message": 1, "no-title": 1, "project-mismatch": 1, "no-message": 1 });
    expect(transcript.run.decisions).toEqual({ candidates: 4, inserted: 4, present: 0 });

    expect(decisionRows(db, r(20).id).map(row => [row.question_id, row.question, row.source, row.answered_by, row.answered_via, row.outcome,
      row.choice_json, row.recommendation, row.chose_recommended, row.message_ref, row.answered_at, row.asked_at])).toEqual([
      ["transcript-1", "Where should this live?", "migrated-transcript", "legatus", "legatus", "chosen", '["Existing review"]', "Existing review", 1, "transcripts/seat-a.jsonl:10", at(30), CREATED],
      ["transcript-2", "Which surfaces?", "migrated-transcript", "legatus", "legatus", "chosen", '["Phone"]', null, null, "transcripts/seat-a.jsonl:10", at(30), CREATED],
    ]);
    expect(decisionRows(db, r(26).id).map(row => [row.answered_by, row.answered_via, row.outcome, row.choice_json, row.comment, row.form_comment])).toEqual([
      ["operator", "unknown", "other", "[]", "Somewhere else.", "Synthetic comment."],
      ["operator", "unknown", "chosen", '["Desktop"]', null, "Synthetic comment."],
    ]);
    expect(decisionRows(db, r(25).id).every(row => row.source === "migrated-snapshot")).toBe(true);
    for (const n of [21, 22, 23, 24]) expect(decisionRows(db, r(n).id)).toEqual([]);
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
