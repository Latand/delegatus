/* The Legatus log over the decisions table after an upgrade from the release
   that kept its own log: docs/design/operator-decisions-table.md §3.8. The
   database, forms and rules here are synthetic. */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { closeStateWriterConnections, initializeStateCollections, resetStateReadonlyReaderForTests } from "@/lib/state/sqliteStateStore";
import { fixtureDecision, fixtureRound, at, count, decisionRows, putRow, roundId, scratchState } from "./decisions.fixture";
import { importOperatorDecisions } from "./import";
import { legatusAdoption, legatusAnswers, legatusLogPage, legatusLogReadable } from "./legatusLog";
import { OPERATOR_DECISION_PROJECTION_TRIGGERS } from "./schema";

const roots: string[] = [];
afterEach(() => {
  closeStateWriterConnections();
  resetStateReadonlyReaderForTests();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const LEGATUS = { kind: "legatus" as const, conversationId: "conversation_legatus", ruleId: "r_fixture", ruleHash: "hash-of-the-wording" };
const answers = [{ questionId: "place", options: [1] }, { questionId: "scope", options: [0] }];

/** The tables and triggers as the previous release left them, holding one answered and adopted form. */
function previousRelease(db: Database): void {
  for (const name of OPERATOR_DECISION_PROJECTION_TRIGGERS) db.exec(`DROP TRIGGER ${name}`);
  db.exec(`ALTER TABLE operator_decisions DROP COLUMN form_title; ALTER TABLE operator_decisions DROP COLUMN question_index;
    ALTER TABLE operator_decision_revisions DROP COLUMN answered_by_conversation_id; ALTER TABLE operator_decision_revisions DROP COLUMN cited_rule_hash;
    ALTER TABLE operator_decision_revisions DROP COLUMN adopted_by_member_id;`);
  for (const name of OPERATOR_DECISION_PROJECTION_TRIGGERS) db.exec(`CREATE TRIGGER ${name} AFTER UPDATE ON state_rows WHEN 0 BEGIN SELECT 1; END`);
  // The questions are stored out of the form's order, so only the log knows it.
  for (const [question, choice] of [["scope", "Desktop"], ["place", "New window"]] as const) {
    const key = `form:${roundId(1)}/${question}`;
    db.query(`INSERT INTO operator_decisions(id, decision_key, kind, project, review_id, question_id, question, options_json, asked_at)
      VALUES (?1, ?1, 'form', 'project-a', ?2, ?3, 'Synthetic question', '[]', ?4)`).run(key, roundId(1), question, at(0));
    db.query(`INSERT INTO operator_decision_revisions(revision_key, decision_id, source, form_revision, answered_by, answered_via, outcome, choice_json, cited_rule_id, answered_at, recorded_at)
      VALUES (?1 || '@' || ?2, ?1, 'form', 1, 'legatus', 'legatus', 'chosen', ?3, 'r_fixture', ?2, ?2)`).run(key, at(5), JSON.stringify([choice]));
  }
  db.query("INSERT INTO legatus_decision_log(review_id, at, project, task_id, subject, author, answers, questions) VALUES (?, ?, 'project-a', NULL, 'Synthetic form 1', ?, ?, ?)")
    .run(roundId(1), at(5), JSON.stringify(LEGATUS), JSON.stringify(answers), JSON.stringify(fixtureRound(1).questions));
  db.query("INSERT INTO legatus_decision_marks(review_id, mine_at, mine_by) VALUES (?, ?, ?)").run(roundId(1), at(7), JSON.stringify({ kind: "member", memberId: "m_fixture" }));
}

const startupImport = (file: string) => importOperatorDecisions({ filename: file, now: () => new Date(at(60)),
  snapshotDir: path.join(path.dirname(file), "no-snapshots"), transcriptIndex: path.join(path.dirname(file), "no-transcripts") });

test("an upgrade carries the previous release's title, order, author and adoption into the table once, and keeps its log written", async () => {
  const { file, db } = scratchState(roots);
  try {
    putRow(db, "seat-decisions", roundId(2), fixtureRound(2));
    previousRelease(db);
    closeStateWriterConnections();
    expect(legatusLogReadable(db)).toBe(false);

    initializeStateCollections(file, []);
    await startupImport(file);
    const [entry] = legatusLogPage(db, at(0), undefined, 10);
    expect(entry).toEqual({ review_id: roundId(1), at: at(5) });
    expect(legatusAnswers(db, entry!).map(row => [row.question_id, row.choice_json, row.form_title, row.answered_by_conversation_id, row.cited_rule_id, row.cited_rule_hash])).toEqual([
      ["place", '["New window"]', "Synthetic form 1", LEGATUS.conversationId, LEGATUS.ruleId, LEGATUS.ruleHash],
      ["scope", '["Desktop"]', "Synthetic form 1", LEGATUS.conversationId, LEGATUS.ruleId, LEGATUS.ruleHash],
    ]);
    expect(legatusAdoption(db, roundId(1))).toEqual({ at: at(7), by: { kind: "member", memberId: "m_fixture" } });
    // The table stays append-only after the carry-over.
    expect(() => db.exec("UPDATE operator_decision_revisions SET comment = 'rewritten'")).toThrow("append-only");

    const held = count(db, "operator_decision_revisions");
    await startupImport(file);
    expect(count(db, "operator_decision_revisions")).toBe(held);

    // A new Legatus answer goes to the table with its metadata, and to the log a rollback reads.
    putRow(db, "seat-decisions", roundId(2), { ...fixtureRound(2), decision: fixtureDecision(at(61), LEGATUS, answers) });
    expect(legatusLogPage(db, at(0), undefined, 10).map(row => row.review_id)).toEqual([roundId(2), roundId(1)]);
    expect(legatusAnswers(db, { review_id: roundId(2), at: at(61) })[0]).toMatchObject({ form_title: "Synthetic form 2", answered_by_conversation_id: LEGATUS.conversationId, cited_rule_hash: LEGATUS.ruleHash });
    expect(db.query("SELECT review_id, at, subject FROM legatus_decision_log ORDER BY at").all()).toEqual([
      { review_id: roundId(1), at: at(5), subject: "Synthetic form 1" }, { review_id: roundId(2), at: at(61), subject: "Synthetic form 2" }]);
  } finally { db.close(); }
});

test("every mark of the previous release is carried with its time and author, also after a later answer and after a rollback", async () => {
  const { file, db } = scratchState(roots);
  const decide = (n: number, minute: number, by: Parameters<typeof fixtureDecision>[1], revision = 1) =>
    putRow(db, "seat-decisions", roundId(n), { ...fixtureRound(n), decision: fixtureDecision(at(minute), by, answers, { revision }) });
  const mark = (n: number, minute: number, by: object) => db.query("INSERT INTO legatus_decision_marks(review_id, mine_at, mine_by) VALUES (?, ?, ?)").run(roundId(n), at(minute), JSON.stringify(by));
  const read = () => legatusLogPage(db, at(0), undefined, 10).map(entry => [entry.review_id, legatusAdoption(db, entry.review_id)]);
  try {
    for (const n of [1, 2, 3]) { putRow(db, "seat-decisions", roundId(n), fixtureRound(n)); decide(n, n, LEGATUS); }
    decide(1, 10, { kind: "operator" }, 2);
    mark(1, 20, { kind: "operator" });
    mark(2, 21, { kind: "member", memberId: "m_fixture" });
    await startupImport(file);
    const first: ReturnType<typeof read> = [[roundId(3), null], [roundId(2), { at: at(21), by: { kind: "member", memberId: "m_fixture" } }], [roundId(1), { at: at(20), by: { kind: "operator" } }]];
    expect(read()).toEqual(first);
    // The previous release ran again and took a mark; the next start brings it over and repeats nothing.
    mark(3, 30, { kind: "member", memberId: "m_other" });
    await startupImport(file);
    const held = decisionRows(db);
    expect(read()).toEqual([[roundId(3), { at: at(30), by: { kind: "member", memberId: "m_other" } }], ...first.slice(1)]);
    await startupImport(file);
    expect(decisionRows(db)).toEqual(held);
  } finally { db.close(); }
});

test("the log leaves out answers of anyone but Legatus and an amendment Legatus did not give first", () => {
  const { db } = scratchState(roots);
  try {
    const decide = (n: number, decision: ReturnType<typeof fixtureDecision>) => {
      putRow(db, "seat-decisions", roundId(n), fixtureRound(n));
      putRow(db, "seat-decisions", roundId(n), { ...fixtureRound(n), decision });
    };
    decide(1, fixtureDecision(at(1), { kind: "operator" }, answers));
    decide(2, fixtureDecision(at(2), LEGATUS, answers));
    decide(3, fixtureDecision(at(3), LEGATUS, answers, { revision: 2 }));
    expect(decisionRows(db)).toHaveLength(6);
    expect(legatusLogPage(db, at(0), undefined, 10)).toEqual([{ review_id: roundId(2), at: at(2) }]);
  } finally { db.close(); }
});
