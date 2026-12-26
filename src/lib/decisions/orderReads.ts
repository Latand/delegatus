import type { Database } from "bun:sqlite";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import { loadOrdinaryTasksByIds } from "@/lib/tasks/store";
import { clipped, ordersInForce, ordersReadable, strikeOrders, type OperatorOrder } from "./orders";
import type { OrderView } from "./orderTypes";

/* The orders of the running installation (orders.ts holds the rules). */

const openTasks = (ids: ReadonlySet<string>) => new Set(loadOrdinaryTasksByIds(ids, statePath("tasks.json")).filter(task => task.status !== "done").map(task => task.id));

export function orderTask(id: string): { project: string; done: boolean } | null {
  const task = loadOrdinaryTasksByIds(new Set([id]), statePath("tasks.json"))[0];
  return task ? { project: task.project, done: task.status === "done" } : null;
}

/** Every order in force for a project, from the decisions table alone. An
    installation without a state database has none; a table without the order
    columns, or a failed read, throws: the reader says that it does not know. */
export function readOrdersInForce(project: string, now = Date.now()): OperatorOrder[] {
  const filename = statePath("state.sqlite");
  if (!fs.existsSync(filename)) return [];
  const db = sharedStateReadonlyDatabase(filename);
  if (!ordersReadable(db)) throw new Error("the decisions table holds no order columns yet");
  return ordersInForce(db, projectAliasKeys(project), now, openTasks);
}

/** For the write that must see the tasks as its transaction does. */
export const openOrderTasks = openTasks;

export const orderView = (order: OperatorOrder, task?: string): OrderView => ({ id: order.id, scope: order.scope, ...(order.taskId ? { taskId: order.taskId } : {}), ...(task ? { task } : {}),
  term: order.term, ...(order.until ? { until: order.until } : {}), about: order.about, givenAt: order.givenAt, givenBy: order.givenBy,
  question: order.question, decision: order.decision, ...(order.comment ? { comment: order.comment } : {}), ...(order.quote ? { quote: order.quote } : {}) });

/** The whole list for a seat that asks; null when it could not be read. */
export function seatOrders(project: string): OrderView[] | null {
  try { return readOrdersInForce(project).map(order => orderView(order)); } catch { return null; }
}

/** The seat panel's list. An unreadable one is said to be, so that an empty
    section never claims there are no orders. */
export function panelOrders(project: string): { items: OrderView[] | null } {
  try {
    const orders = readOrdersInForce(project);
    const tasks = new Map(loadOrdinaryTasksByIds(new Set(orders.flatMap(order => order.taskId ? [order.taskId] : [])), statePath("tasks.json"))
      .map(task => [task.id, clipped(task.text.split("\n", 1)[0]!, 80)]));
    return { items: orders.map(order => orderView(order, order.taskId ? tasks.get(order.taskId) : undefined)) };
  } catch {
    return { items: null };
  }
}

/** Strikes orders out for the operator, alone or beside a settings change. */
export const strikeOrdersOf = (project: string, ids: readonly string[], at: string) => (db: Database) => strikeOrders(db, ids, projectAliasKeys(project), at);
