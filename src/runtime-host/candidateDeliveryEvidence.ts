/* The candidate performance gate's delivery evidence (#2761,
   docs/design/candidate-performance-gate.md, "Evidence"): the retained
   delivery rows and pending launch receipts of the synthetic registry must
   leave the release run as they entered it, and an open delivery must stay
   hot. Speed bought by dropping evidence is a regression no latency bound sees.

   One write is the product's own and is accepted: settlement ends an open
   delivery whose recipient is proven dead
   (docs/design/delivery-terminal-waits.md: "A proven target death also makes
   settlement due"). Its background sweep writes `state: "failed"` with one of
   its own terminal reasons and nothing else, and the archive pass may then
   archive the terminal row. Every other change, and that same write on a
   delivery whose recipient was not proven dead in the seeded registry, is
   still lost evidence. */

import type { Database } from "bun:sqlite";

import type { RegistryFile } from "@/lib/agent/registry";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import {
  SEND_LOST_REASON,
  SEND_UNRECORDED_REASON,
  SEND_UNSETTLEABLE_REASON,
  SEND_UNVERIFIED_REASON,
} from "@/lib/runtime/sendSettlement";

/** A registry row as the gate reads it, with whether `registry_cold` maps it. */
export interface StoredRegistryRow {
  json: string;
  cold: boolean;
}

/** The reasons send settlement writes when it ends a wait on its own deadline. */
const SETTLEMENT_TERMINAL_REASONS: ReadonlySet<string> = new Set([
  SEND_LOST_REASON,
  SEND_UNVERIFIED_REASON,
  SEND_UNRECORDED_REASON,
  SEND_UNSETTLEABLE_REASON,
]);
const OPEN_DELIVERY_STATES: ReadonlySet<string> = new Set(["held", "assigned", "delivery-uncertain"]);

/**
 * The deliveries among `ids` whose recipient the registry holds proven dead:
 * the entry of the conversation's current generation is `dead` and records no
 * process, which is how settlement's `recipientProvenDead` reads a row without
 * a process identity. A recorded process is never counted, so its deliveries
 * stay under the byte-identical comparison.
 */
export function deadRecipientDeliveryIds(db: Database, ids: readonly string[]): Set<string> {
  // The census runs on the previous release's schema. Joining its compound
  // registry_records view can scan cold history on a miss for a live recipient.
  const query = db.query<{ value_json: string }, [string, string]>(`
    SELECT value_json FROM registry_hot_rows WHERE collection=?1 AND row_key=?2
    UNION ALL
    SELECT a.value_json FROM registry_cold c CROSS JOIN registry_archive a ON a.id=c.archive_id
    WHERE c.collection=?1 AND c.row_key=?2`);
  const read = <C extends "heldDeliveries" | "conversations" | "entries">(
    collection: C, key: string,
  ): RegistryFile[C][string] | undefined => {
    const row = query.get(collection, key);
    return row ? JSON.parse(row.value_json) as RegistryFile[C][string] : undefined;
  };
  return new Set(ids.filter((id) => {
    const delivery = read("heldDeliveries", id);
    if (!delivery) return false;
    const conversation = read("conversations", delivery.conversationId);
    const generation = conversation?.generations.at(-1);
    if (!conversation || !generation) return false;
    const entry = read("entries", sessionKeyId({ engine: conversation.engine, sessionId: generation.id }));
    return entry?.status === "dead" && entry.structuredHost?.process == null;
  }));
}

/** Settlement's terminal write on an open delivery, and no other change. */
function settledByDeadline(before: string, after: string): boolean {
  const seeded = JSON.parse(before) as Record<string, unknown>;
  const current = JSON.parse(after) as Record<string, unknown>;
  if (typeof seeded.state !== "string" || !OPEN_DELIVERY_STATES.has(seeded.state)) return false;
  if (current.state !== "failed" || typeof current.error !== "string" || !SETTLEMENT_TERMINAL_REASONS.has(current.error)) return false;
  const rest = (row: Record<string, unknown>) => JSON.stringify({ ...row, state: undefined, error: undefined });
  return rest(seeded) === rest(current);
}

export interface DeliveryEvidenceInput {
  /** Pending and uncertain deliveries: identical and hot, or settled on a dead recipient. */
  openIds: readonly string[];
  /** Every delivery row of the registry: identical, or settled on a dead recipient. */
  retainedIds: readonly string[];
  /** Pending launch receipts: identical. */
  launchIds: readonly string[];
  /** Open deliveries whose recipient was proven dead before the run. */
  deadRecipientIds: ReadonlySet<string>;
  deliveriesBefore: ReadonlyMap<string, StoredRegistryRow>;
  deliveriesAfter: ReadonlyMap<string, StoredRegistryRow>;
  launchesBefore: ReadonlyMap<string, StoredRegistryRow>;
  launchesAfter: ReadonlyMap<string, StoredRegistryRow>;
}

export interface DeliveryEvidenceVerdict {
  preserved: boolean;
  /** Open deliveries ended by settlement because their recipient was dead. */
  settledOnDeadRecipients: number;
  /** Rows that changed in any other way, by collection and key. */
  changed: string[];
}

export function deliveryEvidenceVerdict(input: DeliveryEvidenceInput): DeliveryEvidenceVerdict {
  const changed: string[] = [];
  const settled = new Set<string>();
  const delivery = (id: string, open: boolean) => {
    const before = input.deliveriesBefore.get(id);
    const after = input.deliveriesAfter.get(id);
    if (!before || !after) return false;
    if (before.json === after.json) return !open || !after.cold;
    if (input.deadRecipientIds.has(id) && settledByDeadline(before.json, after.json)) {
      settled.add(id);
      return true;
    }
    return false;
  };
  for (const id of input.openIds) if (!delivery(id, true)) changed.push(`heldDeliveries/${id}`);
  for (const id of input.retainedIds) if (!delivery(id, false) && !changed.includes(`heldDeliveries/${id}`)) changed.push(`heldDeliveries/${id}`);
  for (const id of input.launchIds) {
    const before = input.launchesBefore.get(id);
    if (!before || before.json !== input.launchesAfter.get(id)?.json) changed.push(`receipts/${id}`);
  }
  return { preserved: changed.length === 0, settledOnDeadRecipients: settled.size, changed };
}
