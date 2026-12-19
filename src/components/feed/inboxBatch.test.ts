import { describe, expect, test } from "bun:test";
import { fixtureInboxBatch } from "@/lib/runtime/fixtures/inboxBatch";
import { claudeMessageProvenance } from "@/lib/runtime/claudeMessageProvenance";
import type { ClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import type { RegistryFile } from "@/lib/agent/registry";
import { composeBatch } from "@/lib/runtime/inboxBatch";
import { structuredContent } from "@/lib/runtime/structuredContent";
import { createFeedSession, splitInboxBatchFeed } from "./parse";

test("seat inbox parser splits a combined row only from its part evidence", async () => {
  const subject = await import("./parse");
  expect(subject.splitInboxBatchFeed).toBeFunction();
  const batch = fixtureInboxBatch([{ id: "one", text: "exact operator", operator: true }, { id: "two", text: "exact relay" }]);
  const ledger = { load: () => [{ entry: batch, delivered: true, engineMessageId: "batch-uuid", disposition: "turn-started" }] } as unknown as ClaudeDeliveryLedger;
  const messages = claudeMessageProvenance("/fixtures/session.jsonl", { ledger, registrySnapshot: () => ({ deliveryOperationOwners: {} } as RegistryFile) });
  const feed = createFeedSession({ engine: "claude", fmt: "claude", showSvc: true, lineFilter: "" }).feed([JSON.stringify({ type: "user", uuid: "batch-uuid", promptSource: "sdk", timestamp: "2026-10-17T06:00:00Z", message: { role: "user", content: batch.content!.text } })], 0, false);
  const split = subject.splitInboxBatchFeed(feed, id => messages[id]);
  expect(split.items.map(e => e.item.kind === "sysmsg" ? e.item.text : "unexpected")).toEqual(["exact operator", "exact relay"]);
  expect(subject.splitInboxBatchFeed(feed, () => undefined)).toBe(feed);
});

/* Whose side a delivered Claude picture sits on is the ledger's answer, the
   same evidence that resolves the record's words: an agent's picture never
   lands on the operator's side because the record arrived through the SDK. */
describe("a delivered Claude picture follows its ledger author", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
  const ref = (n: number) => ({ sha256: String(n).repeat(64), mime: "image/png" as const, bytes: 1 });
  const record = (uuid: string, text: string, pictures: number) => JSON.stringify({
    type: "user", uuid, promptSource: "sdk", timestamp: "2026-10-17T06:00:00Z",
    message: { role: "user", content: [{ type: "text", text }, ...Array.from({ length: pictures }, () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }))] },
  });
  const parsed = (line: string) => createFeedSession({ engine: "claude", fmt: "claude", showSvc: true, lineFilter: "" }).feed([line], 0, false);
  const ledgerOf = (states: unknown[]) => ({ load: () => states }) as unknown as ClaudeDeliveryLedger;
  /* For every picture in the split feed: the message it follows, and whether it is the operator's. */
  const pictures = (feed: ReturnType<typeof parsed>) => {
    let message = "";
    const out: Array<[string, boolean]> = [];
    for (const { item } of feed.items) {
      if (item.kind === "sysmsg") message = item.text;
      if (item.kind === "image") out.push([message, item.own === true]);
    }
    return out;
  };

  test("a spawn launched by an agent draws its picture on the agent's side; the operator's own launch on theirs", () => {
    for (const [depth, own] of [[1, false], [0, true]] as const) {
      const entry = { id: "spawn_message_launch-1", ...structuredContent("look at this", [ref(1)]) };
      const registry = { receipts: { "launch-1": { delegationDepth: depth, parentConversationId: "parent-1" } }, conversations: {}, deliveryOperationOwners: {} } as unknown as RegistryFile;
      const messages = claudeMessageProvenance("/fixtures/session.jsonl", {
        ledger: ledgerOf([{ entry, delivered: true, engineMessageId: "spawn-uuid", disposition: "turn-started" }]),
        registrySnapshot: () => registry, orchestratorSeats: () => ({ seats: {} }) as never,
      });
      expect(messages["spawn-uuid"]?.origin).toBe(own ? "operator" : "agent");
      const feed = parsed(record("spawn-uuid", "look at this", 1));
      expect(pictures(splitInboxBatchFeed(feed, id => messages[id]))).toEqual([["look at this", own]]);
    }
  });

  test("in a batch, only the operator's part keeps its picture on the operator's side", () => {
    const member = (id: string, text: string, image: number, operator: boolean, eventSeq: number) => ({
      entry: { id, ...structuredContent(text, [ref(image)]), origin: operator ? { kind: "operator" as const } : { kind: "agent" as const, role: "reviewer" } },
      admittedAt: "2026-10-17T06:00:00.000Z", eventSeq, priority: operator,
    });
    const batch = composeBatch([member("relay-1", "the reviewer's frame", 1, false, 1), member("chat-2", "my screenshot", 2, true, 2)]).entry;
    const messages = claudeMessageProvenance("/fixtures/session.jsonl", {
      ledger: ledgerOf([{ entry: batch, delivered: true, engineMessageId: "batch-uuid", disposition: "turn-started" }]),
      registrySnapshot: () => ({ deliveryOperationOwners: {} } as RegistryFile), orchestratorSeats: () => ({ seats: {} }) as never,
    });
    const feed = parsed(record("batch-uuid", batch.content!.text, 2));
    expect(pictures(splitInboxBatchFeed(feed, id => messages[id]))).toEqual([["the reviewer's frame", false], ["my screenshot", true]]);
  });

  test("an SDK picture with no ledger evidence stays off the operator's side; a typed one is theirs", () => {
    expect(pictures(splitInboxBatchFeed(parsed(record("unknown-uuid", "look", 1)), () => undefined))).toEqual([["look", false]]);
    const typed = parsed(record("typed-uuid", "look", 1).replace('"promptSource":"sdk",', ""));
    expect(typed.items.filter(e => e.item.kind === "image").map(e => (e.item as { own?: true }).own)).toEqual([true]);
    /* Evidence naming an agent takes a typed record's picture back too. */
    const relayed = splitInboxBatchFeed(typed, () => ({ origin: "agent" }));
    expect(relayed.items.filter(e => e.item.kind === "image").map(e => (e.item as { own?: true }).own)).toEqual([undefined]);
  });
});
