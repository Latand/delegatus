/* The orders section of an ordinary wake and of a proposal: docs/design/operator-decisions-table.md §3.9. */
import { expect, test } from "bun:test";
import { ORDER_RULES } from "@/lib/decisions/orderBlock";
import type { OperatorOrder } from "@/lib/decisions/orders";
import { seatTickProposalMessage, seatTickWakePayload } from "./report";
import { seatTickOrders } from "./seatTickOrders";

const order = (n: number, words: string, over: Partial<OperatorOrder> = {}): OperatorOrder => ({ id: `o_${String(n).padStart(12, "0")}`, decisionId: `chat:${n}`, scope: "project", project: "project-a", taskId: null,
  term: "changed", until: null, about: "other", givenBy: "operator", givenAt: `2026-11-${String(n % 28 + 1).padStart(2, "0")}T10:00:00.000Z`, question: words, decision: words, comment: null, quote: words, ...over });
const read = (orders: readonly OperatorOrder[], shown?: string, compaction: string | null = "0") =>
  seatTickOrders({ operatorOrders: () => orders, seatCompaction: () => compaction }, "project-a", "conversation_seat", shown)!;
const wake = (orders: readonly string[], items = 5) => seatTickWakePayload({ project: "project-a", now: Date.parse("2026-12-01T10:00:00.000Z"), reasons: [{ kind: "interval", detail: "the interval passed" }],
  items: Array.from({ length: items }, (_, n) => ({ kind: "task" as const, id: `task-${n}`, label: `Fixture task ${n}` })), deferred: 0, signals: [], orders } as unknown as Parameters<typeof seatTickWakePayload>[0]).text;

test("an ordinary wake and a proposal carry a long list whole, and it costs the agenda nothing", () => {
  const orders = Array.from({ length: 40 }, (_, n) => order(n, `Never spend money on tool ${n} ${"without asking first ".repeat(8)}`));
  const { lines } = read(orders);
  const plain = wake([]);
  const full = wake(lines);
  const proposal = seatTickProposalMessage({ project: "project-a", issues: [], signals: [], items: 5, slot: "1", orders: lines });
  expect(lines.join("\n").length).toBeGreaterThan(9_000);
  for (const text of [full, proposal]) for (const held of orders) expect(text).toContain(held.decision.trim());
  for (const line of plain.split("\n")) expect(full.split("\n")).toContain(line);
});

test("standing restrictions come first however old, then standing orders, then passing ones", () => {
  const lines = read([
    order(1, "Post one more note today.", { term: "date", until: "2026-12-02T00:00:00.000Z" }), order(2, "Send the report on Monday."), order(3, "Use the small model.", { about: "runtime" }),
    order(4, "Never merge on Friday."), order(5, "Never delete a backup.", { about: "deletion", givenAt: "2026-01-01T10:00:00.000Z" }),
  ]).lines.slice(1);
  expect(lines.map(line => /^- o_0*(\d)/u.exec(line)![1])).toEqual(["5", "4", "2", "1", "3"]);
});

test("the version follows the words, the term and the number of orders, and an empty list is named too", () => {
  const one = read([order(1, "Never merge on Friday.")]);
  expect(read([order(1, "Never merge on Friday.")], one.shown).lines).toHaveLength(1);
  for (const other of [[order(1, "Never merge on Sunday.")], [order(1, "Never merge on Friday.", { term: "date", until: "2026-12-24T00:00:00.000Z" })], [order(1, "Never merge on Friday."), order(2, "Never merge on Sunday.")]]) {
    expect(read(other, one.shown).lines).toHaveLength(other.length + 1);
  }
  expect(read([], one.shown).lines).toEqual([expect.stringMatching(/^Orders in force: 0, list [0-9a-f]{8}\.$/u)]);
});

test("a member's order is counted as a member's, and the wake says that the operator's restriction applies", () => {
  const { lines: [head, ...held], shown } = read([order(1, "Paid credits are fine on this project.", { about: "money", givenBy: "member" }), order(2, "Never spend paid credits.", { about: "money", scope: "machine" })]);
  expect(head).toContain("Orders in force: 2, ");
  expect(head).toContain("1 of them from a member");
  expect(head).toContain(ORDER_RULES);
  expect(head).not.toContain("Operator's orders");
  expect(held.map(line => line.includes("from a member"))).toEqual([true, false]);
  expect(read([order(1, "Paid credits are fine on this project.", { about: "money", givenBy: "member" }), order(2, "Never spend paid credits.", { about: "money", scope: "machine" })], shown).lines).toEqual([expect.stringContaining("1 of them from a member")]);
});

test("an order that names a path says that a wake hides part of it", () => {
  const path = ["", "srv", "fixture", "backups"].join("/");
  const [, hidden, whole] = read([order(1, `Never delete ${path} without asking.`), order(2, "Never merge on Friday.")]).lines;
  expect(wake([hidden!])).not.toContain(path);
  expect(hidden).toContain("operatorOrders");
  expect(whole).not.toContain("operatorOrders");
});

test("a chat whose compactions cannot be told is shown the list whole every time", () => {
  const orders = [order(1, "Never merge on Friday.")];
  const first = read(orders, undefined, null);
  expect(read(orders, first.shown, null).lines).toHaveLength(2);
  expect(seatTickOrders({}, "project-a", "conversation_seat", undefined)).toBeUndefined();
});
