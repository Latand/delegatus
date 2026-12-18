import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentRegistry, ROTATED_UNCONFIRMED_DELIVERY_TTL_MS } from "@/lib/agent/registry";
import { rotationPredecessorsOf, type RotationRecord } from "@/lib/orchestrator/authority";
import { sendReceiptFor } from "@/lib/runtime/sendSettlement";

import { closeRotatedPredecessorDeliveries } from "./seatDeliveryReconciliation";

/*
 * 16.12: attention cards for sends to a Legatus conversation a rotation had
 * replaced the day before stayed open, because nobody reads that conversation
 * again and only its own seat could acknowledge them. A day after admission
 * they close as «superseded by rotation», never as delivered. The registry is
 * real and writes into a sandboxed state directory; the rotation record is
 * supplied.
 */

let sandbox = "";
let previousStateDir: string | undefined;
beforeEach(() => {
  previousStateDir = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rotated-close-"));
  process.env.LLV_STATE_DIR = sandbox;
});
afterEach(() => {
  setSystemTime();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const LEGATUS = "legatus:fixture";
const ADMITTED_OLD = Date.parse("2026-12-15T16:59:00.000Z");
const ADMITTED_RECENT = Date.parse("2026-12-16T20:00:00.000Z");
const NOW = Date.parse("2026-12-16T21:43:00.000Z");

test.each(["off", "sqlite"] as const)("a day-old unconfirmed send to a rotated-out seat closes as superseded by rotation, never delivered (%s)", async mode => {
  const at = (ms: number) => { setSystemTime(new Date(ms)); return ms; };
  let now = at(ADMITTED_OLD);
  const filename = path.join(sandbox, "registry.json");
  let registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: mode });
  try {
    const predecessor = registry.ensureConversation("codex", path.join(sandbox, "predecessor.jsonl"), null);
    const successor = registry.ensureConversation("claude", path.join(sandbox, "successor.jsonl"), null);
    const elsewhere = registry.ensureConversation("claude", path.join(sandbox, "elsewhere.jsonl"), null);
    const old = registry.holdDelivery(predecessor.id, "Handled on 15.12", "old-card", "text", [], null, { operationId: "old-card" });
    registry.recordDeliveryOutcome(old.id, "failed", "confirmation timed out", "unverified");
    const foreign = registry.holdDelivery(elsewhere.id, "Another project", "foreign-card", "text", [], null, { operationId: "foreign-card" });
    registry.recordDeliveryOutcome(foreign.id, "failed", "confirmation timed out", "unverified");
    now = at(ADMITTED_RECENT);
    const recent = registry.holdDelivery(predecessor.id, "Sent this evening", "recent-card", "text", [], null, { operationId: "recent-card" });
    registry.recordDeliveryOutcome(recent.id, "failed", "confirmation timed out", "unverified");
    now = at(NOW);
    expect(registry.incomingDeliveryHealth(predecessor.id)?.uncertain).toBe(2);

    const record: RotationRecord = {
      revocations: [
        { project: LEGATUS, conversationId: predecessor.id, seatEpoch: 863, revokedAt: "2026-12-14T20:42:43.601Z", successorConversationId: successor.id },
        { project: "foreign", conversationId: elsewhere.id, seatEpoch: 5, revokedAt: "2026-12-14T00:00:00.000Z", successorConversationId: "conversation_foreign_seat" },
      ],
      activeSeat: project => project === LEGATUS ? { conversationId: successor.id } : project === "foreign" ? { conversationId: "conversation_foreign_seat" } : null,
      revoked: new Set([predecessor.id, elsewhere.id]),
    };
    const seat = { project: LEGATUS, conversationId: successor.id };
    const predecessors = rotationPredecessorsOf(seat, record);
    expect(predecessors).toEqual([predecessor.id]);
    const close = (at: number, current = () => true) => closeRotatedPredecessorDeliveries(registry, successor.id, predecessors, at, current);

    // A check that lost its seat before the write closes nothing.
    expect(await close(NOW, () => false)).toEqual([]);
    expect(await closeRotatedPredecessorDeliveries(registry, successor.id, null, NOW, () => true)).toEqual([]);
    expect(registry.incomingDeliveryHealth(predecessor.id)?.uncertain).toBe(2);

    expect(await close(NOW)).toEqual(["old-card"]);
    expect(registry.incomingDeliveryHealth(predecessor.id)?.uncertain).toBe(1);
    expect(registry.unconfirmedDeliveryOwners(predecessor.id).map(owner => owner.command.operationId)).toEqual(["recent-card"]);
    expect(registry.incomingDeliveryHealth(elsewhere.id)?.uncertain).toBe(1);
    expect(await close(NOW)).toEqual([]);

    // The record survives a restart, and the sender's receipt says how it closed.
    registry.close();
    registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: mode });
    const receipt = sendReceiptFor(registry.deliverySnapshotForOperation("old-card"), "old-card");
    expect(receipt).toMatchObject({ state: "failed", duplicateRisk: true,
      closedAs: { outcome: "superseded-by-rotation", at: new Date(NOW).toISOString(), successorConversationId: successor.id } });
    expect(sendReceiptFor(registry.deliverySnapshotForOperation("recent-card"), "recent-card")?.closedAs).toBeUndefined();
    expect(registry.heldDeliveryById(old.id)?.state).toBe("failed");

    // A day later the evening send closes too.
    now = at(ADMITTED_RECENT + ROTATED_UNCONFIRMED_DELIVERY_TTL_MS + 1);
    expect(await close(now)).toEqual(["recent-card"]);
    expect(registry.incomingDeliveryHealth(predecessor.id)?.uncertain).toBe(0);
  } finally { registry.close(); }
});
