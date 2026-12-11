import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { AgentRegistry } from "@/lib/agent/registry";
import { translate } from "@/lib/i18n/core";

import { reconcileSeatUnconfirmedDeliveries, seatRecoveryAlarmView, seatUnconfirmedMessages, UNCONFIRMED_ROWS } from "./seatRecoveryAlarmRead";
import type { SeatHostRecoveryAlarm } from "./seatHostRecovery";

/*
 * The review behind «N messages have no delivery confirmation» reads the very
 * delivery owners the count is kept from, in a real registry (its JSON and its
 * SQLite stores): the unverified ones, never the delivered, the lost or the
 * still-pending ones, each with its own operation id, sender and words.
 */

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function registryFixture(mode: "off" | "sqlite") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-unconfirmed-review-"));
  dirs.push(dir);
  const registry = new AgentRegistry(path.join(dir, "agent-registry.json"), () => false, undefined, { sqliteMode: mode });
  const conversation = registry.ensureConversation("claude", path.join(dir, "seat.jsonl"), "account-a");
  return { registry, conversationId: conversation.id as ViewerConversationId, generation: conversation.generations[0]! };
}

const alarmFor = (conversationId: string, seatEpoch = 3): SeatHostRecoveryAlarm => ({
  conversationId, seatEpoch, reason: "unverified-delivery", since: "2026-12-05T09:00:00.000Z",
  lostAt: "2026-12-05T08:40:00.000Z", recoveredAt: "2026-12-05T09:10:00.000Z",
});

test.each(["cold", "warm"] as const)("a later copy in the recipient transcript clears the alarm on a %s registry", async (temperature) => {
  const admittedAt = "2026-12-05T09:00:00.000Z";
  const laterAt = "2026-12-05T09:03:00.000Z";
  setSystemTime(new Date(admittedAt));
  const fixture = registryFixture("sqlite");
  let { registry } = fixture;
  const { conversationId, generation } = fixture;
  const open = spyOn(fs.promises, "open");
  try {
    const text = "Review the release.";
    const original = registry.holdDelivery(conversationId, text, "first-delivery", "text", [], null,
      { operationId: "first-delivery" });
    expect(registry.beginDeliveryAttempt(original.id, generation.id)?.state).toBe("delivery-uncertain");
    registry.recordDeliveryOutcome(original.id, "failed", "confirmation timed out", "unverified");
    setSystemTime(new Date(laterAt));
    const other = registry.holdDelivery(conversationId, "Unrelated delivery.", "unrelated-delivery");
    registry.recordDeliveryOutcome(other.id, "delivered", null, "delivered");
    const input = () => ({ project: "atlas", state: { hostRecoveryAlarm: alarmFor(conversationId) },
      seat: { conversationId, seatEpoch: 3 }, registry, projectName: "Atlas", now: Date.parse(laterAt) });
    const row = (type: string, content: string, timestamp: string, sessionId = generation.id) =>
      JSON.stringify({ type, sessionId, timestamp, message: { role: type, content } }) + "\n";
    fs.writeFileSync(generation.path, row("user", text, "2026-12-05T08:59:00.000Z")
      + row("assistant", text, laterAt) + row("user", text, laterAt, "other-generation")
      + row("user", text + " Extra words.", laterAt));

    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true);
    expect(seatRecoveryAlarmView(input())?.unconfirmed).toBe(1);
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true);
    expect(open.mock.calls.filter(([file]) => file === generation.path)).toHaveLength(1);

    const later = registry.holdDelivery(conversationId, text, "later-delivery", "text", [], null, { operationId: "later-delivery" });
    registry.recordDeliveryOutcome(later.id, "delivered", null, "delivered");
    fs.appendFileSync(generation.path, row("user", text, laterAt));
    if (temperature === "cold") {
      const filename = registry.filename;
      registry.close();
      registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
    } else {
      // The writer must refuse the cached proof if the transcript is replaced
      // after the matching user record was read and before it can settle.
      const reconcile = registry.reconcileUnconfirmedDeliveries.bind(registry);
      const replace = spyOn(registry, "reconcileUnconfirmedDeliveries").mockImplementation(async (...args) => {
        fs.writeFileSync(generation.path + ".new", row("assistant", text, laterAt));
        fs.renameSync(generation.path + ".new", generation.path);
        await reconcile(...args);
      });
      try { await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true); }
      finally { replace.mockRestore(); }
      expect(seatRecoveryAlarmView(input())?.unconfirmed).toBe(1);
      fs.appendFileSync(generation.path, row("user", text, laterAt));
    }
    expect(seatRecoveryAlarmView(input())?.unconfirmed).toBe(1);
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true);
    expect(seatRecoveryAlarmView(input())).toBeNull();
    expect(seatUnconfirmedMessages(input())).toBeNull();
    expect(registry.recentTerminalDeliveryOwners(conversationId).find(owner => owner.command.operationId === "first-delivery"))
      .toMatchObject({ terminalState: "delivered", terminalDisposition: "delivered" });
    expect(registry.heldDeliveryById(original.id)).toMatchObject({ state: "delivered", attempts: 1 });
    expect(registry.incomingDeliveryHealth(conversationId)).toMatchObject({
      uncertain: 0, lastDeliveredAdmissionSeq: later.admissionSeq, lastOperationId: later.command.operationId,
    });
  } finally { open.mockRestore(); registry.close(); setSystemTime(); }
});

test.each(["off", "sqlite"] as const)("the review lists exactly the unverified deliveries of the designated seat (%s store)", (mode) => {
  const { registry, conversationId } = registryFixture(mode);
  try {
    const unverifiedOperator = registry.holdDelivery(conversationId, "Перевір нічний деплой.\n\nДеталі нижче.", "review-operator");
    registry.recordDeliveryOutcome(unverifiedOperator.id, "failed", "fixture receipt unreadable", "unverified");
    const unverifiedAgent = registry.holdDelivery(conversationId, "Рев’ю готове.", "review-agent", "text", [], null,
      { origin: { kind: "agent", role: "reviewer", project: "atlas", conversationId: "conversation_reviewer" } });
    registry.recordDeliveryOutcome(unverifiedAgent.id, "failed", "fixture receipt unreadable", "unverified");
    const lost = registry.holdDelivery(conversationId, "lost for certain", "review-lost");
    registry.recordDeliveryOutcome(lost.id, "failed", "fixture proved lost", "lost");
    const delivered = registry.holdDelivery(conversationId, "delivered", "review-delivered");
    registry.recordDeliveryOutcome(delivered.id, "delivered", null, "delivered");
    registry.holdDelivery(conversationId, "still pending", "review-pending");
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(2);

    const read = (seat: { conversationId: string; seatEpoch: number }, alarm = alarmFor(conversationId)) => seatUnconfirmedMessages({
      project: "atlas", state: { hostRecoveryAlarm: alarm }, seat, registry, projectName: "Atlas", now: Date.parse("2026-12-05T10:00:00.000Z"),
    });
    const view = read({ conversationId, seatEpoch: 3 })!;
    expect(view).toMatchObject({ conversationId, seatEpoch: 3, total: 2, notListed: 0, notKept: 0 });
    expect(view.rows.map((row) => row.operationId)).toEqual([unverifiedOperator.command.operationId, unverifiedAgent.command.operationId]);
    expect(view.rows[0]).toMatchObject({ sender: { kind: "operator" }, text: "Перевір нічний деплой. Деталі нижче.", images: 0, settled: true, admittedAt: unverifiedOperator.createdAt });
    expect(view.rows[1]).toMatchObject({ sender: { kind: "agent", role: "reviewer", project: "atlas" }, text: "Рев’ю готове.", settled: true });

    /* Another epoch or another conversation than the alarm's reads nothing. */
    expect(read({ conversationId, seatEpoch: 4 })).toBeNull();
    expect(read({ conversationId: "conversation_successor", seatEpoch: 3 })).toBeNull();
    expect(read({ conversationId, seatEpoch: 3 }, alarmFor("conversation_successor"))).toBeNull();

    /* Reading changed nothing: the same owners, the same count, no new attempt. */
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(2);
    expect(registry.heldDeliveryById(unverifiedOperator.id)?.attempts).toBe(unverifiedOperator.attempts);
  } finally { registry.close(); }
});

test("a long message is quoted by its opening words and the list keeps its bound", () => {
  const { registry, conversationId } = registryFixture("off");
  try {
    const ids: string[] = [];
    for (let index = 0; index < UNCONFIRMED_ROWS + 2; index += 1) {
      const held = registry.holdDelivery(conversationId, index === UNCONFIRMED_ROWS + 1 ? "x".repeat(600) : `message ${index}`, `bound-${index}`);
      registry.recordDeliveryOutcome(held.id, "failed", "fixture receipt unreadable", "unverified");
      ids.push(held.command.operationId);
    }
    const view = seatUnconfirmedMessages({ project: "atlas", state: { hostRecoveryAlarm: alarmFor(conversationId) }, seat: { conversationId, seatEpoch: 3 },
      registry, projectName: "Atlas", now: Date.parse("2026-12-05T10:00:00.000Z") })!;
    expect(view.total).toBe(UNCONFIRMED_ROWS + 2);
    expect(view.rows).toHaveLength(UNCONFIRMED_ROWS);
    /* Both oldest messages are still retained: they are beyond the list's
       bound, and nothing claims they are gone. */
    expect(view.notListed).toBe(2);
    expect(view.notKept).toBe(0);
    expect(translate("uk", "seatAlarm.list.notListed", { count: view.notListed })).toBe("Ще 2 старіші повідомлення збережено, але тут їх не показано.");
    expect(translate("en", "seatAlarm.list.notListed", { count: view.notListed })).toBe("2 older messages are kept but not listed here.");
    /* The newest are listed: the oldest two are the ones not shown. */
    expect(view.rows.map((row) => row.operationId)).toEqual(ids.slice(2));
    expect(view.rows.at(-1)!.text).toHaveLength(280);
    expect(view.rows.at(-1)!.text.endsWith("…")).toBe(true);
  } finally { registry.close(); }
});

test("a counted message whose record is gone reads as not kept, apart from the retained ones past the bound", () => {
  const { registry, conversationId } = registryFixture("off");
  try {
    for (let index = 0; index < UNCONFIRMED_ROWS + 2; index += 1) {
      const held = registry.holdDelivery(conversationId, `message ${index}`, `gone-${index}`);
      registry.recordDeliveryOutcome(held.id, "failed", "fixture receipt unreadable", "unverified");
    }
    /* The count still holds 52, while the oldest owner's record is no longer retained. */
    const pruned = {
      incomingDeliveryHealth: (id: ViewerConversationId) => registry.incomingDeliveryHealth(id),
      openDeliveries: registry.openDeliveries.bind(registry),
      unconfirmedDeliveryOwners: (id: ViewerConversationId) => registry.unconfirmedDeliveryOwners(id).slice(1),
    };
    const view = seatUnconfirmedMessages({ project: "atlas", state: { hostRecoveryAlarm: alarmFor(conversationId) }, seat: { conversationId, seatEpoch: 3 },
      registry: pruned, projectName: "Atlas", now: Date.parse("2026-12-05T10:00:00.000Z") })!;
    expect(view).toMatchObject({ total: UNCONFIRMED_ROWS + 2, notListed: 1, notKept: 1 });
    expect(view.rows).toHaveLength(UNCONFIRMED_ROWS);
    /* An unreadable count claims nothing gone; the retained rest is still named. */
    const unreadable = { ...pruned, incomingDeliveryHealth: () => { throw new Error("fixture count unreadable"); } };
    expect(seatUnconfirmedMessages({ project: "atlas", state: { hostRecoveryAlarm: alarmFor(conversationId) }, seat: { conversationId, seatEpoch: 3 },
      registry: unreadable, projectName: "Atlas", now: Date.parse("2026-12-05T10:00:00.000Z") })).toMatchObject({ total: null, notListed: 1, notKept: 0 });
  } finally { registry.close(); }
});
