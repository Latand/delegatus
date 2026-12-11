/* Synthetic rounds, decisions and scratch databases for the operator
   decisions tests (docs/design/operator-decisions-table.md §4, S2). Every
   text here is invented; nothing comes from a real form. */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initializeStateCollections } from "@/lib/state/sqliteStateStore";
import type { PrototypeDecision, PrototypeQuestion, PrototypeReviewRound } from "@/lib/prototypeReview/types";

export const CREATED = "2026-12-01T10:00:00.000Z";
export const at = (minutes: number) => new Date(Date.parse(CREATED) + minutes * 60_000).toISOString();

export const QUESTIONS: PrototypeQuestion[] = [
  { id: "place", text: "Where should this live?", options: [{ label: "Existing review", recommended: true }, { label: "New window" }] },
  { id: "scope", text: "Which surfaces?", multiple: true, options: [{ label: "Desktop", recommended: true }, { label: "Phone" }] },
];

export const roundId = (n: number) => `pr_${n.toString(16).padStart(32, "0")}`;

export function fixtureRound(n: number, extra: Partial<PrototypeReviewRound> = {}): PrototypeReviewRound {
  return {
    id: roundId(n), title: `Synthetic form ${n}`, taskId: null, project: "project-a", createdAt: CREATED,
    source: { conversationId: "conversation_seat" }, publicationKey: `fixture-${n}`, inputDigest: "digest",
    variants: [], questions: QUESTIONS, ...extra,
  };
}

export function fixtureDecision(answeredAt: string, decidedBy: PrototypeDecision["decidedBy"], answers: PrototypeDecision["answers"],
  extra: Partial<PrototypeDecision> = {}): PrototypeDecision {
  return {
    chosen: [], comment: "", at: answeredAt, ...(answers ? { answers } : {}), ...(decidedBy ? { decidedBy } : {}), revision: 1,
    delivery: { state: "sent", clientMessageId: "fixture-message", conversationId: "conversation_seat", text: "fixture" }, ...extra,
  };
}

/** A fresh state.sqlite with the full schema, in a directory the caller removes. */
export function scratchState(roots: string[]): { root: string; file: string; db: Database } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-decisions-"));
  roots.push(root);
  const file = path.join(root, "state.sqlite");
  initializeStateCollections(file, []);
  const db = new Database(file);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(`INSERT OR IGNORE INTO state_collections(collection, schema_version, revision, migration_id, imported_at) VALUES
    ('tasks', 1, 0, 'fixture', '${CREATED}'), ('seat-decisions', 1, 0, 'fixture', '${CREATED}'),
    ('seat-decision-history', 1, 0, 'fixture', '${CREATED}')`);
  return { root, file, db };
}

/** A raw row write, as a release that knows nothing of the decisions table
    makes it: no TypeScript of this change runs. */
export function putRow(db: Database, collection: string, key: string, value: unknown): void {
  db.query(`INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active) VALUES (?, ?, ?, 0, 1, 0)
    ON CONFLICT(collection, row_key) DO UPDATE SET value_json = excluded.value_json, row_revision = row_revision + 1`)
    .run(collection, key, typeof value === "string" ? value : JSON.stringify(value));
}

export interface DecisionRow {
  decision_key: string; question_id: string; question: string; options_json: string | null; recommendation: string | null;
  project: string; task_id: string | null; asked_in: string | null; asked_at: string;
  revision_key: string; source: string; form_revision: number | null; answered_by: string; answered_via: string; outcome: string;
  choice_json: string; chose_recommended: number | null; comment: string | null; form_comment: string | null; quote: string | null;
  message_ref: string | null; cited_rule_id: string | null; answered_at: string;
}

/** Every revision with its decision, in a fixed order. */
export function decisionRows(db: Database, reviewId?: string): DecisionRow[] {
  return db.query<DecisionRow, string[]>(`SELECT d.decision_key, d.question_id, d.question, d.options_json, d.recommendation, d.project,
      d.task_id, d.asked_in, d.asked_at, r.revision_key, r.source, r.form_revision, r.answered_by, r.answered_via, r.outcome,
      r.choice_json, r.chose_recommended, r.comment, r.form_comment, r.quote, r.message_ref, r.cited_rule_id, r.answered_at
    FROM operator_decisions d JOIN operator_decision_revisions r ON r.decision_id = d.id
    ${reviewId ? "WHERE d.review_id = ?" : ""} ORDER BY d.decision_key, r.answered_at, r.revision_key`).all(...(reviewId ? [reviewId] : []));
}

export function count(db: Database, table: "operator_decisions" | "operator_decision_revisions"): number {
  return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
}
