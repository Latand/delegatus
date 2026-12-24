/*
 * What a seat reads of the operator's orders when its engine starts
 * (docs/design/operator-decisions-table.md §3.9). The text goes into the
 * instructions the engine keeps through compaction, beside the learned rules
 * and outside their selection and their switch.
 */
import { clipped, orderText, type OperatorOrder } from "./orders";

/** The whole block, in characters: room for more than twenty shortened orders. */
export const ORDER_BLOCK_LIMIT = 6_000;
const FULL = { decision: 300, comment: 240, quote: 240 }, SHORT = { decision: 120, comment: 0, quote: 0 };

const GUARDED: ReadonlySet<OperatorOrder["about"]> = new Set(["money", "deletion", "publication", "production"]);
const FORBIDS = /(?<!\p{L})(?:not|never|no|don't|do not|without|only|stop|не|ні|ніколи|нічого|без|лише|тільки|заборон\p{L}*|нет|никогда|нельзя|только|запре\p{L}*)(?!\p{L})/iu;
/** Money, deletion, publication and production first, then other prohibitions,
    then the rest; standing before passing; runtime pointers last. */
function rank(order: OperatorOrder): number {
  if (order.about === "runtime") return 6;
  return (GUARDED.has(order.about) ? 0 : FORBIDS.test(orderText(order)) ? 2 : 4) + (order.term === "changed" ? 0 : 1);
}

const HOLDS = (order: OperatorOrder) => [
  order.scope === "machine" ? "this machine" : order.scope === "project" ? "this project" : `task ${order.taskId} only`,
  order.until ? `until ${order.until.slice(0, 16)}Z` : order.scope === "task" ? "ends with it" : order.taskId ? `until task ${order.taskId} is done` : "until changed",
].join(", ");

function line(order: OperatorOrder, size: typeof FULL): string {
  const head = `- ${order.id} (${HOLDS(order)}; ${order.givenAt.slice(0, 10)}${order.givenBy === "member" ? ", from a member" : ""})`;
  if (order.about === "runtime") return `${head}: ${clipped(order.question, 120)} This is a pointer: role_presets holds the engine, model, effort and account that apply.`;
  const words = order.quote && size.quote && !clipped(order.quote, 2_000).includes(clipped(order.decision, 2_000)) ? ` Their words: "${clipped(order.quote, size.quote)}"` : "";
  return `${head}: ${clipped(`${order.question} ${order.decision}`, size.decision)}${order.comment ? size.comment ? ` ${clipped(order.comment, size.comment)}` : " It has conditions." : ""}${words}`;
}

const HEAD = "## Orders of the operator in force when this session started";
const RULES = "They stand above the standing note and learned rules, and no lesson ends one. Of two orders on one subject the narrower or time-limited one applies where it reaches; the wider one holds everywhere else and again afterwards. Record a new order with record_operator_decision, field order; name in ends the orders and note lines the operator's words end.";
const READ = "seat_tick_settings verbose:true lists every order in force now as operatorOrders";
const SHORTENED = `The lines below are shortened to fit; the operator's words and conditions are in the full list: ${READ}.`;
const LATER = `Orders given after this start are not listed here. After a compaction, read them: ${READ}.`;

/** Null orders mean the list could not be read. */
export function orderBlock(orders: readonly OperatorOrder[] | null): string {
  if (!orders) return `${HEAD}\nThe list could not be read at this start. Read it before anything that spends money, deletes, publishes or touches production: ${READ}.`;
  if (!orders.length) return `${HEAD}\nNone. ${LATER} Record a new one with record_operator_decision, field order.`;
  const ranked = orders.map((order, index) => ({ order, index })).sort((a, b) => rank(a.order) - rank(b.order) || a.index - b.index).map(entry => entry.order);
  const left = (rest: readonly OperatorOrder[]) => {
    const forbidding = rest.filter(order => rank(order) < 4).length;
    return `NOT SHOWN: ${rest.length} more ${rest.length === 1 ? "order" : "orders"} in force, ${forbidding} of them ${forbidding === 1 ? "a restriction" : "restrictions"}. This list is limited to ${ORDER_BLOCK_LIMIT} characters. ${READ}; read it before you act on a subject this list does not settle.`;
  };
  const full = ranked.map(order => line(order, FULL));
  const whole = [HEAD, RULES, ...full, LATER].join("\n");
  if (whole.length <= ORDER_BLOCK_LIMIT) return whole;
  const compose = (shown: readonly string[], rest: readonly OperatorOrder[]) => [HEAD, RULES, SHORTENED, ...shown, ...(rest.length ? [left(rest)] : []), LATER].join("\n");
  const short = ranked.map(order => line(order, SHORT));
  let shown = short.length;
  while (compose(short.slice(0, shown), ranked.slice(shown)).length > ORDER_BLOCK_LIMIT) shown -= 1;
  return compose(short.slice(0, shown), ranked.slice(shown));
}
