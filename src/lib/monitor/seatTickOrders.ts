/*
 * The operator's orders in a seat's wake
 * (docs/design/operator-decisions-table.md §3.9): one line with their number
 * and the version of the list, and the whole list when this seat was not shown
 * that version yet or its chat was compacted since.
 */
import { orderLines, orderListVersion, ORDER_RULES, ORDERS_UNREADABLE } from "@/lib/decisions/orderBlock";
import type { OperatorOrder } from "@/lib/decisions/orders";
import { redactMonitorText } from "./redact";

export interface SeatOrderPorts {
  /** The orders in force for a project; throws when they cannot be read. Absent: this wake has no such source. */
  operatorOrders?: (project: string) => readonly OperatorOrder[];
  /** What tells one compaction of the seat's chat from the next; null when the transcript cannot say. */
  seatCompaction?: (conversationId: string) => string | null;
}
export interface SeatTickOrders {
  lines: readonly string[];
  /** Recorded once the wake reached the seat. Absent when nothing was shown whole. */
  shown?: string;
}

/** A wake hides paths and addresses, sometimes with the words after them. An
    order that lost words this way says where they are. */
const wakeLine = (line: string) => {
  const shown = redactMonitorText(line);
  return shown === line ? line : `${shown} (Part of it is hidden in a wake; operatorOrders holds the exact words.)`;
};

export function seatTickOrders(ports: SeatOrderPorts, project: string, conversationId: string, shownBefore: string | undefined): SeatTickOrders | undefined {
  if (!ports.operatorOrders) return undefined;
  let orders: readonly OperatorOrder[];
  try { orders = ports.operatorOrders(project); }
  catch { return { lines: [ORDERS_UNREADABLE] }; }
  let compaction: string | null = null;
  try { compaction = ports.seatCompaction?.(conversationId) ?? null; }
  catch { /* Not knowing shows the list whole. */ }
  const version = orderListVersion(orders);
  const members = orders.filter(order => order.givenBy === "member").length;
  const count = `Orders in force: ${orders.length}, list ${version}${members ? `, ${members} of them from a member and not the operator` : ""}`;
  const shown = `${version}:${compaction ?? "unknown"}`;
  if (!orders.length) return { lines: [`${count}.`], shown };
  return compaction !== null && shown === shownBefore
    ? { lines: [`${count}, unchanged since you last got it whole (seat_tick_settings verbose:true, operatorOrders).`], shown }
    : { lines: [`${count}. ${ORDER_RULES}`, ...orderLines(orders).map(wakeLine)], shown };
}
