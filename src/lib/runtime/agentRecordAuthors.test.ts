import { expect, test } from "bun:test";
import { fixtureInboxBatch } from "./fixtures/inboxBatch";
import { FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import { decodeCodexStructuredUserText, encodeCodexStructuredUserText } from "./codexStructuredUserText.server";
import { decodeCodexStructuredUserText as decodeCodexMarker } from "./codexStructuredUserText";
import { structuredContent } from "./structuredContent";
import { readStructuredUserProvenance } from "@/lib/selection/structuredUserMetadata";
import { linkedSeatRelayMessageText } from "@/lib/orchestrator/relayText";
import { parseMessageOrigin, sameMessageOrigin, type LinkedSeatOrigin, type MessageOrigin } from "./messageOrigin";
import type { AgentRecordAuthor } from "./agentRecordAuthors";

for (const direct of [false, true]) test("linked seat scope survives the Codex metadata and Claude delivery ledger, Legatus=" + direct, async () => {
  const { agentRecordAuthors } = await import("./agentRecordAuthors");
  const linkedSeat: LinkedSeatOrigin = {
    ...(direct ? { connectionId: "a".repeat(64) } : {}),
    project: direct ? "legatus" : `repo-${"1".repeat(32)}`, installationLabel: "Source fixture", decisionScope: "foreign-only",
    source: { installationId: ["11223344", "5566", "4777", "8899", "000000000001"].join("-"), seatEpoch: 17, seatId: "0123456789abcdef" },
  };
  const author: AgentRecordAuthor = { kind: "agent", role: direct ? "legatus" : "orchestrator", project: direct ? "Legatus on Source fixture" : "Fixture project on Source fixture", linkedSeat };
  const origin: MessageOrigin = author;
  const text = linkedSeatRelayMessageText("Legatus message: go.", author.project!, linkedSeat);
  // The frozen sender name already names the installation; it is not repeated.
  expect(text.startsWith(direct ? "Linked-seat relay from Legatus on Source fixture (installation " : "Linked-seat relay from the orchestrator of project Fixture project on Source fixture (installation ")).toBe(true);
  const encoded = await encodeCodexStructuredUserText(text, undefined, null, origin);
  expect(decodeCodexStructuredUserText(encoded)).toMatchObject({ text, origin });
  const ref = decodeCodexMarker(encoded).metadataRef!;
  expect(readStructuredUserProvenance([ref])[ref]).toMatchObject({ origin: "agent", linkedSeat });

  const sessionId = "linked-seat-author-" + direct;
  const records = [{ seq: 1, role: "user", ts: "2026-10-17T06:00:00Z", text, sourceId: "linked-seat-uuid" }];
  const ledger = new FileClaudeDeliveryLedger();
  ledger.recordQueued(sessionId, { id: "linked-seat-operation", ...structuredContent(text, []), origin }, "turn-started");
  ledger.confirmDelivered(sessionId, "linked-seat-operation", "linked-seat-uuid");
  for (const [engine, rows] of [["claude", records], ["codex", [{ ...records[0]!, sourceText: encoded }]]] as const) {
    expect(agentRecordAuthors(`/fixtures/${sessionId}.jsonl`, engine, rows).get(0)).toEqual(author);
  }
  const unverified = parseMessageOrigin({ ...origin, linkedSeat: { ...linkedSeat, source: { ...linkedSeat.source, seatEpoch: 0 } } });
  expect(unverified?.linkedSeat).toEqual({ ...linkedSeat, source: undefined });
  expect(sameMessageOrigin(origin, unverified ?? undefined)).toBe(false);
  expect(parseMessageOrigin({ ...origin, kind: "operator" })).toEqual({ kind: "operator" });
});


test("seat inbox conversation records keep per-part authors and no whole-row operator attribution", async () => {
  const subject = await import("./agentRecordAuthors");
  expect(subject.agentRecordPartAuthors).toBeFunction();
  const { agentRecordAuthors, agentRecordPartAuthors } = subject;
  const batch = fixtureInboxBatch([{ id: "author-one", text: "operator instruction", operator: true }, { id: "author-two", text: "reviewer result" }]);
  const ledger = new FileClaudeDeliveryLedger();
  ledger.recordQueued("inbox-author-session", batch, "turn-started");
  ledger.confirmDelivered("inbox-author-session", batch.id, "inbox-author-uuid");
  const records = [{ seq: 1, role: "user", ts: "2026-10-17T06:00:00Z", text: batch.content!.text, sourceId: "inbox-author-uuid" }];
  expect(agentRecordAuthors("/fixtures/inbox-author-session.jsonl", "claude", records).size).toBe(0);
  expect(agentRecordPartAuthors("/fixtures/inbox-author-session.jsonl", records).get(0)?.map(p => p.author))
    .toEqual([{ kind: "operator" }, { kind: "agent", role: "reviewer" }]);
});


test("seat inbox author ranges survive transcript trimming of the final part", async () => {
  const { agentRecordPartAuthors } = await import("./agentRecordAuthors");
  const transcriptPath = "/fixtures/inbox-trailing-session.jsonl";
  const batch = fixtureInboxBatch([{ id: "trim-one", text: "operator instruction", operator: true }, { id: "trim-two", text: "reviewer message   " }]);
  const ledger = new FileClaudeDeliveryLedger();
  ledger.recordQueued("inbox-trailing-session", batch, "turn-started");
  ledger.confirmDelivered("inbox-trailing-session", batch.id, "inbox-trailing-uuid");
  const [first, second] = batch.parts!;
  const blocks = [batch.content!.text.slice(0, first!.textStart), batch.content!.text.slice(first!.textStart, first!.textEnd),
    batch.content!.text.slice(first!.textEnd, second!.textStart), batch.content!.text.slice(second!.textStart, second!.textEnd)];
  const normalized = blocks.join("\n").trim();
  const records = [{ seq: 1, role: "user", ts: "2026-10-17T06:00:00Z", text: normalized, sourceText: normalized, sourceId: "inbox-trailing-uuid" }];
  const ranges = agentRecordPartAuthors(transcriptPath, records).get(0)!;
  expect(ranges.map(part => part.operationId)).toEqual(["trim-one", "trim-two"]);
  expect(ranges.map(part => normalized.slice(part.textStart, part.textEnd))).toEqual(["operator instruction", "reviewer message"]);
  expect(ranges.every(part => part.textStart >= 0 && part.textEnd <= normalized.length)).toBe(true);
});


test("seat inbox conversation_messages keeps one row and returns bounded part author ranges", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-records-"));
  const transcript = path.join(root, "inbox-tool-session.jsonl");
  const batch = fixtureInboxBatch([{ id: "tool-one", text: "operator words", operator: true }, { id: "tool-two", text: `agent reviewer ${"x".repeat(20000)}   ` }]);
  const ledger = new FileClaudeDeliveryLedger();
  ledger.recordQueued("inbox-tool-session", batch, "turn-started");
  ledger.confirmDelivered("inbox-tool-session", batch.id, "inbox-tool-uuid");
  const [first, second] = batch.parts!;
  const content = [
    batch.content!.text.slice(0, first!.textStart),
    batch.content!.text.slice(first!.textStart, first!.textEnd),
    batch.content!.text.slice(first!.textEnd, second!.textStart),
    batch.content!.text.slice(second!.textStart, second!.textEnd),
  ].map(text => ({ type: "text", text }));
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "inbox-tool-uuid", promptSource: "sdk", timestamp: "2026-10-17T06:00:00.000Z", message: { role: "user", content } }) + "\n");
  try {
    const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
    const bindings = viewerMcpBindings(undefined, undefined, {
      registrySnapshot: () => ({ entries: {}, conversations: {}, conversationAliases: {}, deliveryOperationOwners: {} }),
      selectedContext: { selectedConversation: () => ({ resolve: (id: string) => id === "conversation_inbox_tool"
        ? { conversationId: id, engine: "claude", path: transcript, project: "inbox-fixture" } : null }), pathAllowed: (candidate: string) => candidate === transcript },
      pinnedTranscript: (candidate: string) => {
        if (candidate !== transcript) return undefined;
        const descriptor = fs.openSync(candidate, "r");
        return { descriptor, stat: fs.fstatSync(descriptor), rootName: "claude-projects", root, sameIdentity: () => true };
      },
    } as never);
    const response = await bindings.conversation_messages({ conversationId: "conversation_inbox_tool", roles: ["user"], maxChars: 16000 }, {
      redactText: value => value.replace("operator words", "operator [redacted]"),
    }) as { records: Array<{ text: string; truncated?: boolean; author?: unknown; parts?: Array<{ operationId: string; author: { kind: string }; textStart: number; textEnd: number }> }> };
    expect(response.records).toHaveLength(1);
    expect(response.records[0]!.parts?.map(p => p.author.kind)).toEqual(["operator", "agent"]);
    expect(response.records[0]!.author).toBeUndefined();
    const row = response.records[0]!;
    expect(row.truncated).toBe(true);
    expect(row.parts?.map(p => row.text.slice(p.textStart, p.textEnd))).toEqual([
      "operator [redacted]", "agent reviewer " + "x".repeat(16000 - row.parts![1]!.textStart - "agent reviewer ".length),
    ]);
    expect(row.parts?.[0]?.operationId).toBe("tool-one");
    expect(row.parts?.[1]?.operationId).toBe("tool-two");
    expect(row.parts?.[1]?.textEnd).toBe(row.text.length);

    const secondBodyStart = content.slice(0, 3).reduce((total, block) => total + block!.text.length, 0) + 3;
    const clipped = await bindings.conversation_messages({ conversationId: "conversation_inbox_tool", roles: ["user"], maxChars: secondBodyStart + 10 }, {
      redactText: value => value.replace("operator words", "operator [redacted]"),
    }) as { records: Array<{ text: string; parts?: Array<{ operationId: string; textStart: number; textEnd: number }> }> };
    const clippedRow = clipped.records[0]!;
    expect(clippedRow.parts?.map(p => p.operationId)).toEqual(["tool-one", "tool-two"]);
    expect(clippedRow.parts?.map(p => clippedRow.text.slice(p.textStart, p.textEnd))).toEqual([
      "operator [redacted]", "agent",
    ]);
    expect(clippedRow.parts?.every(p => p.textStart >= 0 && p.textEnd <= clippedRow.text.length)).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
