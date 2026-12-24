/*
 * Orders (docs/design/operator-decisions-table.md §3.9): a chat decision that
 * stands beyond the turn it was given in. An order has a scope (one task, one
 * project, this machine) and a term (the task, a date, until changed). It ends
 * in three ways only: its term passes, the operator's later words end it
 * by name, or the operator strikes it out. Nothing an agent learned ends one,
 * and an older order nobody named stays in force.
 *
 * Pure over an open database. orderReads.ts reads the running installation.
 */
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { canonicalProject } from "@/lib/projects/aliases";
import { ChatDecisionRefusal } from "./chatDecision";
import type { OrderScope, OrderSubject, OrderTerm } from "./orderTypes";

export interface OrderRequest { scope: OrderScope; term?: OrderTerm; until?: string; taskId?: string; about?: OrderSubject }
export interface OrderTerms { scope: OrderScope; project: string; taskId: string | null; term: OrderTerm; until: string | null; about: OrderSubject | null }
export interface OperatorOrder {
  id: string; decisionId: string; scope: OrderScope; project: string; taskId: string | null; term: OrderTerm; until: string | null;
  about: OrderSubject; givenBy: "operator" | "member"; givenAt: string;
  question: string; decision: string; comment: string | null; quote: string | null;
}

export const orderId = (decisionId: string) => `o_${createHash("sha256").update(decisionId).digest("hex").slice(0, 12)}`;
/** One line of a project's standing note, named by its text: an edited line has another id. */
export const noteLineId = (project: string, line: string) => `note:${createHash("sha256").update(`${project}\0${line}`).digest("hex").slice(0, 12)}`;

export const ordersReadable = (db: Database) => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'operator_orders'").get());

/** A date alone means through that day, by this machine's clock. */
function orderInstant(until: string): number {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(until);
  if (!day) return Date.parse(until);
  const [year, month, date] = [Number(day[1]), Number(day[2]) - 1, Number(day[3])];
  const last = new Date(year, month, date, 23, 59, 59, 999);
  return last.getMonth() === month && last.getDate() === date ? last.getTime() : Number.NaN;
}

const refuse = (code: string, message: string, details: Record<string, unknown> = {}) => new ChatDecisionRefusal(code, message, details);

/** The scope and term as stored. Nothing is guessed towards longer: an order
    that should outlive its task has to say so. */
export function orderTerms(request: OrderRequest, context: { project: string; now: number; task(id: string): { project: string; done: boolean } | null }): OrderTerms {
  const { scope, taskId } = request;
  const term = request.term ?? (request.until ? "date" : scope === "task" || taskId ? "task" : null);
  if (!term) {
    throw refuse("order_term_required", "say how long the order holds: term changed when the operator meant it until they say otherwise, until with a date, or scope task with taskId when they spoke about the present work (\"quickly\", \"check everything\")");
  }
  if ((term === "date") !== (request.until !== undefined)) throw refuse("order_term_invalid", "until goes with term date, and term date needs until");
  if (scope === "task" && term === "changed") throw refuse("order_term_invalid", "an order for one task ends with the task; use scope project or machine when it outlives it");
  if (scope === "machine" && term === "task") throw refuse("order_term_invalid", "an order for the whole machine cannot end with one task; use scope task or project");
  const bound = scope === "task" || term === "task";
  if (bound !== (taskId !== undefined)) {
    throw refuse("order_task_required", bound ? "name the task the operator spoke about in taskId" : "taskId goes with scope task or term task only");
  }
  if (taskId) {
    const task = context.task(taskId);
    if (!task || canonicalProject(task.project) !== canonicalProject(context.project)) throw refuse("order_task_not_found", "taskId must be a task of the order's project");
    if (task.done) throw refuse("order_task_done", "that task is done, so an order that ends with it would end at once");
  }
  let until: string | null = null;
  if (request.until !== undefined) {
    const at = orderInstant(request.until);
    if (!Number.isFinite(at)) throw refuse("order_term_invalid", "until must be a date (2027-01-15, through that day) or an ISO 8601 instant");
    if (at <= context.now) throw refuse("order_term_invalid", "until has already passed");
    until = new Date(at).toISOString();
  }
  return { scope, project: context.project, taskId: taskId ?? null, term, until, about: request.about ?? null };
}

const SUBJECT_WORDS: ReadonlyArray<readonly [OrderSubject, RegExp]> = [
  ["money", /(?<!\p{L})(?:money|pay|paid|spend|credits?|budget|cost|buy|purchas|billing|грош|кошт|витра|плат(?!ф)|сплат|оплат|купу|купів|бюджет|кредит|деньг|трат|покуп)/u],
  ["deletion", /(?<!\p{L})(?:delet|remov|wipe|erase|drop\b|видал|стир|знищ|удал|уничтож|очист)/u],
  ["publication", /(?<!\p{L})(?:publish|publication|announce|post\b|posts\b|posting|release|публік|опублік|оприлюдн|публик|опублик|реліз|релиз|викла(?:д|ст)|пост(?!\p{L}))/u],
  ["production", /(?<!\p{L})(?:production|prod\b|deploy|продакшн|продакшен|прод(?!\p{L})|деплой|розгорт|викот)/u],
];
const plain = (text: string) => text.normalize("NFC").replace(/\s+/gu, " ").trim();
/** What the words themselves are about, when the seat did not say. */
export function subjectOf(text: string): OrderSubject {
  const words = text.normalize("NFC").toLowerCase();
  return SUBJECT_WORDS.find(([, pattern]) => pattern.test(words))?.[0] ?? "other";
}

const COMMON = new Set(("about after again also always before could every from have into just more most must only other over same should some such than that their them then there these they this those under until very what when where which while will with without would your "
  + "його вона вони воно коли кожн лише може можна навіть немає після перед потім поки просто себе свої тепер того тому треба цього через щоб який якщо тільки завжди також бути було буде роби зроби "
  + "когда если только может можно надо нужно после перед потом пока просто себя свой теперь того этого через чтобы который всегда также быть было будет делай сдела "
  + "project task operator order проект проєкт задач оператор наказ приказ").split(" ").map(word => [...word].slice(0, 5).join("")));
/** Word beginnings long enough to survive a case ending. */
function stems(text: string): Set<string> {
  return new Set((text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => [...word].length >= 4)
    .map(word => [...word].slice(0, 5).join("")).filter(stem => !COMMON.has(stem) && !/^\d+$/u.test(stem)));
}
/** How strongly two texts speak of one subject; 0 is not at all. Only a hint
    for the seat, which reads both and decides. */
export function sameSubject(left: string, right: string): number {
  const other = stems(right);
  const shared = [...stems(left)].filter(stem => other.has(stem)).length;
  const about = subjectOf(left);
  return shared + (about !== "other" && about === subjectOf(right) ? 1 : 0);
}
export const orderText = (order: Pick<OperatorOrder, "question" | "decision" | "comment" | "quote">) =>
  [order.question, order.decision, order.comment, order.quote].filter(Boolean).join("\n");

interface OrderRow {
  id: string; decision_id: string; scope: OrderScope; project: string; task_id: string | null; term: OrderTerm; until: string | null; about: OrderSubject;
  given_by: OperatorOrder["givenBy"]; given_at: string; ended_at: string | null; ended_by_decision: string | null;
  question: string; choice: string; comment: string | null; quote: string | null;
}
const ORDER = `SELECT o.id, o.decision_id, o.scope, o.project, o.task_id, o.term, o.until, o.about, o.given_by, o.given_at, o.ended_at, o.ended_by_decision,
    d.question, r.choice_json AS choice, r.comment, r.quote
  FROM operator_orders o JOIN operator_decisions d ON d.id = o.decision_id JOIN operator_decision_revisions r ON r.revision_key =
    (SELECT revision_key FROM operator_decision_revisions WHERE decision_id = o.decision_id ORDER BY revision_key DESC LIMIT 1)`;
const orderOf = (row: OrderRow): OperatorOrder => ({ id: row.id, decisionId: row.decision_id, scope: row.scope, project: row.project, taskId: row.task_id,
  term: row.term, until: row.until, about: row.about, givenBy: row.given_by, givenAt: row.given_at,
  question: row.question, decision: (JSON.parse(row.choice) as string[]).join(", "), comment: row.comment, quote: row.quote });

/** Orders nobody ended and whose date has not passed, newest first: those of
    the project (every key it had) and of the machine. A task's order holds
    while `openTasks` names the task, so a finished task takes its orders with
    it and a reopened one brings them back. */
export function ordersInForce(db: Database, projects: readonly string[], now: number, openTasks: (ids: ReadonlySet<string>) => ReadonlySet<string>): OperatorOrder[] {
  if (!ordersReadable(db)) return [];
  const orders = db.query<OrderRow, [string, string]>(`${ORDER} WHERE o.ended_at IS NULL AND (o.until IS NULL OR o.until > ?1)
      AND (o.scope = 'machine' OR o.project IN (SELECT value FROM json_each(?2))) ORDER BY o.given_at DESC, o.id`)
    .all(new Date(now).toISOString(), JSON.stringify(projects)).map(orderOf);
  const ids = new Set(orders.flatMap(order => order.taskId ? [order.taskId] : []));
  const open = ids.size ? openTasks(ids) : ids;
  return orders.filter(order => !order.taskId || open.has(order.taskId));
}

/** Whether `next` may end `held`: it reaches at least as far and holds at
    least as long. Otherwise the older order comes back when `next` passes. */
export function mayEnd(next: OrderTerms, held: Pick<OperatorOrder, "scope" | "project" | "taskId" | "term" | "until">): boolean {
  const covers = next.scope === "machine" || (canonicalProject(next.project) === canonicalProject(held.project)
    && (next.scope === "project" ? held.scope !== "machine" : held.scope === "task" && held.taskId === next.taskId));
  if (!covers) return false;
  if (next.term === "changed") return true;
  if (held.term === "changed") return false;
  if (next.taskId) return held.taskId === next.taskId && (!next.until || Boolean(held.until && held.until <= next.until));
  return Boolean(held.taskId) || Boolean(held.until && held.until <= next.until!);
}

export interface OrderWrite {
  decisionId: string; project: string; givenBy: OperatorOrder["givenBy"]; givenAt: string; recordedAt: string;
  /** Null when the operator's words only lift what `ends` names. */
  terms: OrderTerms | null;
  /** Orders the operator's words end, by id. */
  ends: readonly string[];
  /** The earlier decision these words replace; an order standing on it ends too. */
  replaces?: string;
  endedNotes: ReadonlyArray<{ project: string; line: string }>;
  reaches(project: string): boolean;
}
export interface OrderRecord { order: { id: string } & Omit<OrderTerms, "project" | "about"> & { about: OrderSubject } | null; ended: string[] }

/** The order part of one state transaction, after the decision itself. Any
    refusal leaves the decision, the orders and the note as they were. */
export function recordOrder(db: Database, write: OrderWrite): OrderRecord {
  const { decisionId, terms } = write;
  const standing = write.replaces ? db.query<{ id: string }, [string]>("SELECT id FROM operator_orders WHERE decision_id = ? AND ended_at IS NULL").get(write.replaces)?.id : undefined;
  const ends = [...new Set([...write.ends, ...(standing ? [standing] : [])])];
  if (!terms && !ends.length && !write.endedNotes.length) return { order: null, ended: [] };
  const decision = db.query<{ question: string; superseded_by: string | null; choice: string; quote: string | null }, [string]>(`SELECT d.question, d.superseded_by, r.choice_json AS choice, r.quote
    FROM operator_decisions d JOIN operator_decision_revisions r ON r.decision_id = d.id WHERE d.id = ? ORDER BY r.revision_key DESC LIMIT 1`).get(decisionId)!;
  const id = orderId(decisionId);
  const held = db.query<{ ended_at: string | null }, [string]>("SELECT ended_at FROM operator_orders WHERE id = ?").get(id);
  if (decision.superseded_by || held?.ended_at) {
    throw refuse("order_ended", "this order already ended: a later decision replaced it or the operator struck it out. It holds again only when the operator says so in a new message");
  }
  if (terms?.scope === "machine" && write.givenBy === "member") throw refuse("order_scope_refused", "only the operator gives orders for the whole machine; record a member's words with scope project or task");
  if (ends.includes(id)) throw refuse("order_ends_itself", "ends names the order this call records; list only older orders");

  for (const ended of ends) {
    const row = db.query<OrderRow, [string]>(`${ORDER} WHERE o.id = ?`).get(ended);
    if (!row || (row.scope !== "machine" && !write.reaches(row.project))) throw refuse("order_not_found", `ends names ${ended}, which is no order this seat can see; take ids from related or from seat_tick_settings verbose:true`);
    if (row.ended_by_decision === decisionId) continue;
    if (row.ended_at) throw refuse("order_already_ended", `${ended} already ended; leave it out of ends`);
    if (row.given_by === "operator" && write.givenBy === "member") throw refuse("order_of_operator", `${ended} is the operator's own order; a member's words cannot end it`);
    if (terms && !mayEnd(terms, orderOf(row))) {
      throw refuse("order_outlives", `${ended} reaches further or holds longer than the new order, so it stays in force and holds again afterwards. Record the exception without it in ends${write.replaces === row.decision_id ? " and without replaces" : ""}`);
    }
    db.query("UPDATE operator_orders SET ended_at = ?, ended_by = 'decision', ended_by_decision = ? WHERE id = ?").run(write.recordedAt, decisionId, ended);
    if (canonicalProject(row.project) === canonicalProject(write.project)) {
      db.query("UPDATE operator_decisions SET superseded_by = ? WHERE id = ? AND superseded_by IS NULL").run(decisionId, row.decision_id);
    }
  }
  for (const { project, line } of write.endedNotes) {
    db.query("INSERT INTO operator_order_ended_notes(decision_id, project, line, ended_at) VALUES (?, ?, ?, ?)").run(decisionId, project, line, write.recordedAt);
  }
  if (!terms) return { order: null, ended: ends };
  const said = subjectOf([decision.question, ...(JSON.parse(decision.choice) as string[]), decision.quote ?? ""].join("\n"));
  // A pointer the seat named stays one; an order about money is never filed under "other".
  const about = terms.about === null || terms.about === "other" ? said : terms.about;
  db.query(`INSERT INTO operator_orders(id, decision_id, scope, project, task_id, term, until, about, given_by, given_at, recorded_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
    ON CONFLICT(id) DO UPDATE SET scope = excluded.scope, task_id = excluded.task_id, term = excluded.term, until = excluded.until, about = excluded.about`)
    .run(id, decisionId, terms.scope, terms.project, terms.taskId, terms.term, terms.until, about, write.givenBy, write.givenAt, write.recordedAt);
  return { order: { id, scope: terms.scope, taskId: terms.taskId, term: terms.term, until: terms.until, about }, ended: ends };
}

/** The operator strikes orders out of the seat panel. An order that ended
    meanwhile is no error; one of another project is. */
export function strikeOrders(db: Database, ids: readonly string[], projects: readonly string[], at: string): void {
  for (const id of new Set(ids)) {
    const row = ordersReadable(db) ? db.query<{ scope: string; project: string }, [string]>("SELECT scope, project FROM operator_orders WHERE id = ?").get(id) : null;
    if (!row || (row.scope !== "machine" && !projects.includes(row.project))) throw refuse("order_not_found", "an order to strike out is not in this project's list");
    db.query("UPDATE operator_orders SET ended_at = ?, ended_by = 'operator' WHERE id = ? AND ended_at IS NULL").run(at, id);
  }
}

/** One line of text for a list or a block: `limit` characters, and a visible mark when cut. */
export const clipped = (text: string, limit: number) => {
  const characters = [...plain(text)];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : characters.join("");
};
