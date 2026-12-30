/*
 * What a seat reads of the operator's orders, at its start and in its wakes
 * (docs/design/operator-decisions-table.md §3.9). A start and a wake always
 * show the list whole: its size is bounded where an order is saved.
 */
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { ChatDecisionRefusal } from "./chatDecision";
import { ordersInForce, orderText, projectsWithOrders, type OpenTasks, type OperatorOrder } from "./orders";

/** The start block of any one seat, in characters. */
export const ORDER_BLOCK_LIMIT = 6_000;

const GUARDED: ReadonlySet<OperatorOrder["about"]> = new Set(["money", "deletion", "publication", "production"]);
const FORBIDS = /(?<!\p{L})(?:not|never|no|don't|do not|without|only|stop|не|ні|ніколи|нічого|без|лише|тільки|заборон\p{L}*|нет|никогда|нельзя|только|запре\p{L}*)(?!\p{L})/iu;
/** Standing restrictions first, however old, with money, deletion, publication
    and production at their head; then other standing orders, then passing
    ones; pointers to the role table last. */
function rank(order: OperatorOrder): number {
  if (order.about === "runtime") return 6;
  return (GUARDED.has(order.about) ? 0 : FORBIDS.test(orderText(order)) ? 1 : 2) + (order.term === "changed" ? 0 : 3);
}

const HOLDS = (order: OperatorOrder) => [
  order.scope === "machine" ? "this machine" : order.scope === "project" ? "this project" : `task ${order.taskId} only`,
  order.until ? `until ${order.until.slice(0, 16)}Z` : order.scope === "task" ? "ends with it" : order.taskId ? `until task ${order.taskId} is done` : "until changed",
].join(", ");

const flat = (text: string) => text.replace(/\s+/gu, " ").trim();
function line(order: OperatorOrder): string {
  const quote = flat(order.quote ?? ""), question = flat(order.question), decision = flat(order.decision);
  const said = question === decision ? decision : `${question} ${decision}`;
  const words = !quote || said.includes(quote) ? "" : ` Their words: "${quote}"`;
  const comment = order.comment ? ` ${flat(order.comment)}` : "";
  return `- ${order.id} (${HOLDS(order)}; ${order.givenAt.slice(0, 10)}${order.givenBy === "member" ? ", from a member" : ""}): ${said}${comment}${words}`
    + (order.about === "runtime" ? " (A pointer: role_presets holds the engine, model, effort and account that apply.)" : "");
}

/** Every order whole, one line each, in the order a seat should weigh them. */
export const orderLines = (orders: readonly OperatorOrder[]): string[] =>
  orders.map((order, index) => ({ order, index })).sort((a, b) => rank(a.order) - rank(b.order) || a.index - b.index).map(entry => line(entry.order));

/** The version of the list: another text, order or term is another version. */
export const orderListVersion = (orders: readonly OperatorOrder[]): string =>
  createHash("sha256").update(orderLines(orders).join("\n")).digest("hex").slice(0, 8);

const HEAD = "## Orders in force when this session started: the operator's, and a member's where the line says so";
export const ORDER_RULES = "They stand above the standing note and learned rules, and no lesson ends one. A member's order never loosens or replaces an order of the operator, whatever its reach or term: where they conflict, the operator's applies. Otherwise, of two orders on one subject the narrower or time-limited one applies where it reaches; the wider one holds everywhere else and again afterwards.";
const RECORD = "Record a new order with record_operator_decision, field order; name in ends the orders and note lines the operator's words end.";
const READ = "seat_tick_settings verbose:true lists every order in force now as operatorOrders";
/** Said at a start and in a wake whose list could not be read. */
export const ORDERS_UNREADABLE = "The operator's orders could not be read. Read them before you launch an agent, deploy or change roles, and before anything that spends money, deletes or publishes: seat_tick_settings verbose:true, operatorOrders.";
const LATER = `Orders given after this start are not in this block; every wake names the version of the list. After a compaction, read it again: ${READ}.`;

/** The block of a seat's start. Null orders mean the list could not be read. */
export function orderBlock(orders: readonly OperatorOrder[] | null): string {
  if (!orders) return `${HEAD}\n${ORDERS_UNREADABLE}`;
  return [HEAD, ...(orders.length ? [`${ORDER_RULES} ${RECORD}`, `${orders.length} in force, list ${orderListVersion(orders)}:`, ...orderLines(orders)] : [`None. ${RECORD}`]), LATER].join("\n");
}

/** Taken before a decision is written and called after it, in the same
    transaction: refuses a write that leaves some seat's list above the bound
    and larger than it was. A list that is already above it can still shrink. */
export function orderBound(db: Database, project: string, now: number, openTasks: OpenTasks, reaches: (project: string) => boolean): () => void {
  const read = (of: string) => ordersInForce(db, projectAliasKeys(of), now, openTasks);
  const lists = () => new Map([...new Set([project, ...projectsWithOrders(db)].map(canonicalProject))].map(of => [of, read(of)]));
  const before = lists();
  return () => {
    for (const [of, orders] of lists()) {
      const size = orderBlock(orders).length;
      if (size <= ORDER_BLOCK_LIMIT || size <= orderBlock(before.get(of) ?? []).length) continue;
      // The list as it stands without this write, and never one of a project the seat does not reach.
      const held = before.get(reaches(of) ? of : canonicalProject(project)) ?? [];
      throw new ChatDecisionRefusal("orders_full", `nothing was recorded: the orders ${reaches(of) ? `in force for ${of}` : "of another project together with this one"} would take ${size} characters, and a list holds ${ORDER_BLOCK_LIMIT} characters. `
        + "Join orders on one subject into this one or end those that no longer hold: ask the operator where their words do not settle it, then call again with their ids in ends. The operator can also strike orders out in the seat panel",
      { size, limit: ORDER_BLOCK_LIMIT, orders: held.map(order => ({ id: order.id, scope: order.scope, term: order.term, givenAt: order.givenAt, order: line(order) })) });
    }
  };
}
