import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import { seatRedirectKey, seatRedirectNote } from "@/lib/orchestrator/seatChannel";
import { initializeStateCollections } from "@/lib/state/sqliteStateStore";
import path from "node:path";
import { GET } from "@/app/api/runtime/delivery-progress/route";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { RuntimeJournal } from "@/runtime-host/journal";
import { FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import { encodeCodexStructuredUserText } from "./codexStructuredUserText.server";
import { deliveryDedupToken } from "./deliveryDedup";
import { DeliveryProgressStore, setDeliveryProgressStoreForTests } from "./deliveryProgress";
import { runtimeJournalPath } from "./deploymentLedger";
import { composeBatch } from "./inboxBatch";
import { operatorMessageDelivery } from "./operatorMessageDelivery";
import { SEND_LOST_REASON } from "./sendSettlement";
import { structuredContent, structuredContentDigest } from "./structuredContent";

const at = "2026-12-10T12:00:00Z";
const input = structuredContent("Check the queue", []);
const origin = { kind: "operator" } as const;
const uuid = (n: number) => [8, 4, 4, 4, 12].map(length => String(n).padStart(length, "0")).join("-");
const sessionId = uuid(1);
const prior = process.env.LLV_STATE_DIR;
let root: string, registry: AgentRegistry, history: string;
let progress: DeliveryProgressStore;
function open() {
  registry = new AgentRegistry(path.join(root, "registry.json"), () => false, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
}

beforeEach(() => {
  setSystemTime(new Date(at));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "operator-receipts-"));
  process.env.LLV_STATE_DIR = root;
  history = path.join(root, sessionId + ".jsonl");
  progress = new DeliveryProgressStore(null);
  setDeliveryProgressStoreForTests(progress);
  open();
});
afterEach(() => {
  setAgentRegistryForTests(null);
  setDeliveryProgressStoreForTests(null);
  registry.close();
  progress.close();
  if (prior === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = prior;
  setSystemTime();
  fs.rmSync(root, { force: true, recursive: true });
});

function reserve(operationId: string, engine: "claude" | "codex" = "claude", turnId?: string | null) {
  const { id } = registry.ensureConversation(engine, history, null);
  return registry.holdDelivery(id, input.content.text, "key-" + operationId, "text", [], input.contentDigest, {
    operationId, origin, policy: "queue", ...(turnId !== undefined ? { kind: "inject", turnId } : {}),
  });
}
async function read(...ids: string[]) {
  return operatorMessageDelivery(registry, ids.map(operationId => ({ operationId })));
}
const get = (params: string) => GET(new Request("http://localhost/api/runtime/delivery-progress?" + params));

test("an open claim belongs to its own queue and current turn wait, then expires without proof", async () => {
  const row = reserve("claim");
  registry.beginDeliveryAttempt(row.id, sessionId);
  expect(await read("claim")).toEqual([{ operationId: "claim", state: "accepted" }]);
  progress.note("claim", row.conversationId, { kind: "send", originalKey: row.clientMessageId, waitReason: "recovering-host" });
  expect(await read("claim")).toMatchObject([{ state: "accepted", wait: "recovering-host" }]);
  progress.note("claim", row.conversationId, { kind: "send", originalKey: row.clientMessageId, waitReason: "awaiting-turn" });
  expect(await read("claim")).toMatchObject([{ state: "accepted", wait: "awaiting-turn" }]);
  progress.deadline("claim", new Date(Date.parse(at) + 60_000).toISOString(), "settlement-window");
  setSystemTime(new Date(Date.parse(at) + 10_000));
  expect(await read("claim")).toEqual([{ operationId: "claim", state: "accepted" }]);
  progress.stalled("claim");
  expect(await read("claim")).toEqual([{ operationId: "claim", state: "accepted" }]);
  setSystemTime(new Date(Date.parse(at) + 3601_000));
  expect(await read("claim")).toMatchObject([{ state: "unknown" }]);
  expect(registry.heldDeliveryById(row.id)?.state).toBe("delivery-uncertain");
});

test("stored success and failure buckets require evidence, including copied fence reasons", async () => {
  const ledger = new FileClaudeDeliveryLedger();
  const reasons = ["live-context-placement-unavailable", "live-context-not-acknowledged", "host did not answer",
    SEND_LOST_REASON, "other failure", "delivery started", "unanswered host", null];
  const ids = reasons.map((reason, i) => {
    const id = "audit-" + i;
    const row = reserve(id);
    registry.recordDeliveryOutcome(row.id, i < 5 ? "failed" : "delivered", reason, i === 3 ? "lost" : undefined);
    ledger.recordQueued(sessionId, { id, origin, ...input }, "turn-started");
    return id;
  });
  const before = fs.readFileSync(registry.filename, "utf8");
  expect((await read(...ids)).map(r => r.state)).toEqual(ids.map(() => "unknown"));
  for (const [i, id] of ids.entries()) ledger.confirmDelivered(sessionId, id, uuid(i + 2), i === 4 ? "inferred" : "operation-bound");
  expect((await read(...ids)).map(r => r.state)).toEqual(ids.map((_, i) => i === 4 ? "unknown" : "confirmed"));
  expect(fs.readFileSync(registry.filename, "utf8")).toBe(before);
});

test("queued consumption survives interruption, requires its own canonical prompt and never claims turn completion", async () => {
  const row = reserve("queued");
  registry.recordDeliveryOutcome(row.id, "failed", "interrupted", "unverified");
  const ledger = new FileClaudeDeliveryLedger();
  const writer = { version: 1 as const, writerId: uuid(2), sessionId, process: { pid: 123, startIdentity: "writer" } };
  const inputUuid = uuid(3);
  await ledger.recordNativeIntent(sessionId, { id: "queued", ...input, origin }, "queued-next-turn",
    { ...writer, inputUuid, intent: "may-have-written" });
  const consumed = { ...writer, entryId: "queued", inputUuid, canonicalUuid: inputUuid, contentDigest: input.contentDigest, turnId: null };
  expect(await ledger.recordNativeConsumed(sessionId, { ...consumed, writerId: uuid(4) })).toBe("refused");
  expect(await ledger.recordNativeConsumed(sessionId, consumed)).toBe("accepted");
  const prompt = (source: string, text: string) => fs.writeFileSync(history, JSON.stringify({
    sessionId, type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", source_uuid: source, prompt: text },
  }) + "\n");
  prompt(uuid(4), input.content.text);
  expect(await read("queued")).toMatchObject([{ state: "unknown" }]);
  prompt(inputUuid, "Other input");
  expect(await read("queued")).toMatchObject([{ state: "unknown" }]);
  prompt(inputUuid, input.content.text);
  expect(await read("queued")).toEqual([{ operationId: "queued", state: "confirmed", proof: "claude-input" }]);
  expect(ledger.load(sessionId)[0]?.nativeConsumed?.turnId).toBeNull();
});

test("batch membership and retry links cannot borrow a different input's echo", async () => {
  const a = reserve("member"), b = reserve("missing");
  const ledger = new FileClaudeDeliveryLedger();
  const { entry } = composeBatch(["member", "other"].map((id, eventSeq) => ({
    eventSeq, admittedAt: at, priority: true, entry: { id, origin, ...input },
  })));
  expect(await registry.bindDeliveryBatchOffLoop(entry.id, ["member", "missing"], sessionId)).toBe(true);
  ledger.recordQueued(sessionId, entry, "turn-started");
  ledger.confirmDelivered(sessionId, entry.id, uuid(3));
  registry.recordDeliveryOutcome(a.id, "failed", "timeout", "unverified");
  registry.recordDeliveryOutcome(b.id, "failed", "timeout", "unverified");
  expect(await read("member", "missing")).toMatchObject([{ state: "confirmed" }, { state: "unknown" }]);
  expect(registry.recordDeliveryRetryAttempt("missing", "again")).toBe(true);
  registry.settleDeliveryRetryAttempt("again", "failed", SEND_LOST_REASON, "lost");
  expect(await read("again")).toMatchObject([{ state: "unknown" }]);
  ledger.recordQueued(sessionId, { id: "again", origin, ...input }, "turn-started");
  ledger.confirmDelivered(sessionId, "again", uuid(4));
  expect(await read("missing", "again")).toMatchObject([{ state: "confirmed" }, { state: "confirmed" }]);
});

test("both lookups survive reservation compaction and reopening, deny mismatches and expose only the requested key", async () => {
  const row = reserve("ordinary", "codex");
  const { conversationId } = row;
  for (const [id, turnId] of [["live", "another-turn"], ["idle", null]] as const) {
    const injection = reserve(id, "codex", turnId);
    registry.recordDeliveryOutcome(injection.id, "failed", "live-context-not-acknowledged", "unverified");
  }
  registry.recordDeliveryOutcome(row.id, "delivered");
  registry.close();
  const data = JSON.parse(fs.readFileSync(registry.filename, "utf8"));
  delete data.heldDeliveries[row.id];
  fs.writeFileSync(registry.filename, JSON.stringify(data));
  open();
  const key = "conversationId=" + conversationId + "&submissionId=key-ordinary";
  const keyed = async () => (await (await get(key)).json()).operatorMessages;
  expect(await keyed()).toEqual([{ conversationId, submissionId: "key-ordinary", state: "unknown" }]);
  for (const id of ["ordinary", "live", "idle"]) {
    const message = await encodeCodexStructuredUserText(input.content.text, input.contentDigest, null, origin, deliveryDedupToken(id));
    fs.appendFileSync(history, JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }) + "\n");
  }
  expect(await keyed()).toEqual([{ conversationId, submissionId: "key-ordinary", state: "confirmed", proof: "codex-rollout" }]);
  const body = await (await get("operationId=ordinary&operationId=live&operationId=idle")).json();
  expect(body.operatorMessages).toEqual([
    { operationId: "ordinary", state: "confirmed", proof: "codex-rollout" },
    { operationId: "live", state: "unknown" }, { operationId: "idle", state: "confirmed", proof: "codex-rollout" },
  ]);
  expect((await (await get(key + "&operationId=ordinary")).json()).operatorMessages).toMatchObject([{ state: "confirmed" }]);
  expect((await (await get(key + "&operationId=idle")).json()).operatorMessages).toMatchObject([{ state: "unknown" }]);
  expect((await get("operationId=__proto__")).status).toBe(400);
  expect((await get(key + "&conversationId=conversation_other")).status).toBe(400);
  expect((await get(key + "&submissionId=extra".repeat(64))).status).toBe(400);
  expect(await operatorMessageDelivery(registry, [{ operationId: "ordinary" }], { authorize: async () => false }))
    .toMatchObject([{ state: "unknown" }]);
  progress.note("ordinary", "conversation_other", { waitReason: "checking" });
  expect((await get("operationId=ordinary")).status).toBe(403);
  expect(await operatorMessageDelivery(registry, [{ operationId: "ordinary" }], {
    arrivals: async () => {
      registry.close();
      data.deliveryOperationOwners.ordinary.targetGenerationId = uuid(7);
      fs.writeFileSync(registry.filename, JSON.stringify(data));
      open();
      return new Map([["ordinary", "codex-rollout"]]);
    },
  })).toMatchObject([{ state: "unknown" }]);
});

test("the text read answers an agent's whole message, and nothing for an operation it does not know", async () => {
  const { id: conversationId } = registry.ensureConversation("claude", history, null);
  const words = "A long report. ".repeat(40);
  const held = registry.holdDelivery(conversationId, words, "key-agent", "text", [], structuredContentDigest({ text: words, images: [] }), {
    operationId: "from-agent", origin: { kind: "agent" }, policy: "queue",
  });
  registry.recordDeliveryOutcome(held.id, "failed", "fixture receipt unreadable", "unverified");
  const texts = async (params: string) => (await (await get(params)).json()).texts;
  expect(await texts("operationId=from-agent&operationId=unrecorded&text=1")).toEqual([{ operationId: "from-agent", text: words }]);
  expect(await texts("operationId=from-agent")).toBeUndefined();
});

test("two claims replaying one pre-dispatch refusal still prove loss after restart", async () => {
  const journal = new RuntimeJournal(runtimeJournalPath(), { structuredHosts: true });
  const conversationId = registry.ensureConversation("codex", history, null).id;
  const operationId = "registration-refusal";
  const command = { operationId, origin, policy: "interrupt-active" as const, kind: "send" as const };
  const submit = () => registry.holdDelivery(conversationId, input.content.text, "same-send", "text", [], input.contentDigest, command);
  const admit = () => journal.executeOperation({ ...command, conversationId, text: input.content.text, idempotencyKey: "same-send" });
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      sessionKey: { engine: "codex", sessionId }, hostKind: "codex-app-server", host: "conflict", turn: "idle",
    } });
    const row = submit();
    expect(registry.beginDeliveryAttempt(row.id, sessionId)?.attempts).toBe(1);
    expect(admit().receipt).toMatchObject({ status: "rejected", reason: "no-claim" });
    registry.recordDeliveryOutcome(row.id, "failed", SEND_LOST_REASON, "lost");
    setSystemTime(Date.parse(at) + 15_000);
    expect(registry.beginDeliveryAttempt(submit().id, sessionId)?.attempts).toBe(2);
    expect(admit().replayed).toBe(true);
    registry.recordDeliveryOutcome(row.id, "failed", "no-claim", "lost", null, { status: "rejected", reason: "no-claim" });
  } finally { journal.close(); }
  registry.close();
  open();
  expect(await read(operationId)).toMatchObject([{ state: "lost", proof: "rejected" }]);
  expect(await operatorMessageDelivery(registry, [{ operationId }], {
    arrivals: async () => new Map([[operationId, "codex-rollout" as const]]),
  })).toMatchObject([{ state: "unknown" }]);
});

test("only an actual admission refusal or a closed pristine journal effect proves loss", async () => {
  const journal = new RuntimeJournal(runtimeJournalPath(), { structuredHosts: true, now: () => Date.parse(at) });
  const admit = (id: string) => {
    const row = reserve(id, "codex");
    registry.recordDeliveryOutcome(row.id, "failed", SEND_LOST_REASON, "lost");
    return journal.executeOperation({ operationId: id, conversationId: row.conversationId, kind: "send", origin,
      text: input.content.text, policy: "queue", idempotencyKey: row.clientMessageId! }).receipt;
  };
  try {
    const rejected = admit("refusal");
    expect(rejected.status).toBe("rejected");
    journal.append({ scope: { type: "session", id: rejected.conversationId }, kind: "session-status", payload: {
      sessionKey: { engine: "codex", sessionId }, hostKind: "codex-app-server", host: "hosted", turn: "idle",
      activeTurnId: null, provenance: "structured",
    } });
    for (const id of ["waiting", "claimed"]) {
      admit(id);
      if (id === "waiting") {
        journal.transitionOperation(id, "queued", { reason: "input-window-full" }, { fromStatuses: ["queued"] });
      } else {
        journal.transitionOperation(id, "delivering");
      }
      journal.transitionOperation(id, "failed", { reason: SEND_LOST_REASON });
    }
    expect(await read("waiting", "claimed")).toMatchObject([
      { state: "lost", proof: "journal-fence" }, { state: "unknown" },
    ]);
    for (const id of ["first", "second", "raced", "late"]) {
      admit(id);
      if (id === "raced" || id === "late") {
        journal.transitionOperation(id, "delivering");
        journal.transitionOperation(id, "queued", { reason: "delivery-auto-retry", deliveryUnverified: true });
        expect(() => journal.transitionOperation(id, "failed", { reason: SEND_LOST_REASON }, { requirePristineAdmission: true })).toThrow();
      }
      journal.transitionOperation(id, "failed", { reason: SEND_LOST_REASON });
    }
    const message = await encodeCodexStructuredUserText(input.content.text, input.contentDigest, null, origin, deliveryDedupToken("late"));
    fs.writeFileSync(history, JSON.stringify({ payload: { type: "user_message", message } }) + "\n");
    expect(await read("refusal", "first", "second", "raced", "late")).toMatchObject([
      { state: "lost", proof: "rejected" }, { state: "lost", proof: "journal-fence" },
      { state: "lost", proof: "journal-fence" }, { state: "unknown" }, { state: "confirmed" },
    ]);
    const conflict = await encodeCodexStructuredUserText(input.content.text, input.contentDigest, null, origin, deliveryDedupToken("first"));
    fs.appendFileSync(history, JSON.stringify({ payload: { type: "user_message", message: conflict } }) + "\n");
    expect(await read("first")).toMatchObject([{ state: "unknown" }]);
  } finally { journal.close(); }
});

test("native queue observation alone leaves the add open until the exact dispatched revision is proven", async () => {
  const { parseRuntimeCommand } = await import("./commands");
  const { handOffRequestText } = await import("./nativeQueueContracts");
  const journal = new RuntimeJournal(runtimeJournalPath(), { structuredHosts: true, now: () => Date.parse(at) });
  const conversationId = registry.ensureConversation("codex", history, null).id;
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId }, hostKind: "codex-app-server", host: "hosted", turn: "idle",
      writerClaim: "writer:1", capabilities: { nativeQueue: true, steer: true, structuredAttention: true },
    } });
    for (const id of ["direct", "reserved"]) {
      const command = parseRuntimeCommand("native-queue", { conversationId, operationId: id, action: "add",
        binding: { threadId: sessionId, accountId: null }, idempotencyKey: "key-" + id, origin, text: input.content.text });
      if (id === "direct") {
        registry.recordDirectAdmission({ handOff: {
          conversationId, clientMessageId: command.idempotencyKey, command: { operationId: id, origin, policy: "queue", kind: "send" },
          text: handOffRequestText({ ...command }), evidenceText: input.content.text, evidenceImageCount: 0, contentDigest: null,
        } });
        journal.executeOperation(command);
      } else {
        reserve(id, "codex");
        journal.executeOperation({ conversationId, operationId: id, policy: "queue", kind: "send",
          idempotencyKey: command.idempotencyKey, text: input.content.text, origin });
      }
      const frozen = [{ type: "text" as const, text: input.content.text }];
      journal.nativeQueueTransition(id, { phase: "prepared", input: frozen });
      journal.nativeQueueTransition(id, { phase: "observed-queued", submission: {
        id: "native-" + id, clientUserMessageId: id, input: frozen,
      } });
      const message = await encodeCodexStructuredUserText(input.content.text, input.contentDigest, null, origin, deliveryDedupToken(id));
      fs.writeFileSync(history, JSON.stringify({ payload: { type: "user_message", message } }) + "\n");
      expect(await read(id)).toMatchObject([{ state: "accepted" }]);
      const proof = { threadId: sessionId, clientUserMessageId: id, revision: 1, turnId: "turn", itemId: "item", input: frozen };
      expect(() => journal.nativeQueueTransition(id, { phase: "proven", proof: { ...proof, revision: 2 } })).toThrow();
      journal.nativeQueueTransition(id, { phase: "proven", proof });
      expect(await read(id)).toMatchObject([{ state: "confirmed", proof: "codex-queue" }]);
    }
  } finally { journal.close(); }
});

test("the native result must contain the writer's ordered input and the original turn", async () => {
  const ledger = new FileClaudeDeliveryLedger();
  const writer = { version: 1 as const, writerId: uuid(2), sessionId, process: { pid: 123, startIdentity: "writer" } };
  const ids = ["first-input", "queued-input"];
  for (const [i, id] of ids.entries()) {
    registry.recordDeliveryOutcome(reserve(id).id, "failed", "interrupted", "unverified");
    await ledger.recordNativeIntent(sessionId, { id, ...input, origin }, i ? "queued-next-turn" : "turn-started",
      { ...writer, inputUuid: uuid(3 + i), intent: "may-have-written" });
  }
  const proof = { ...writer, resultUuid: uuid(5), turnId: ids[0]!, inputUuids: [uuid(3), uuid(4)], status: "completed" as const };
  expect(await ledger.confirmNativeResult(sessionId, { ...proof, inputUuids: [uuid(4)] })).toBe("refused");
  expect(await ledger.confirmNativeResult(sessionId, { ...proof, turnId: ids[1]! })).toBe("refused");
  expect(await read(...ids)).toMatchObject([{ state: "unknown" }, { state: "unknown" }]);
  expect(await ledger.confirmNativeResult(sessionId, proof)).toBe("accepted");
  expect(await read(...ids)).toMatchObject([{ proof: "claude-result" }, { proof: "claude-result" }]);
});

test("merged queued inputs require exact membership, order and content", async () => {
  const ledger = new FileClaudeDeliveryLedger();
  const writer = { version: 1 as const, writerId: uuid(2), sessionId, process: { pid: 123, startIdentity: "writer" } };
  const ids = ["early", "last"];
  for (const [i, id] of ids.entries()) {
    registry.recordDeliveryOutcome(reserve(id).id, "failed", "interrupted", "unverified");
    await ledger.recordNativeIntent(sessionId, { id, ...input, origin }, "queued-next-turn",
      { ...writer, inputUuid: uuid(3 + i), intent: "may-have-written" });
  }
  const combined = structuredContent([input.content.text, input.content.text].join("\n"), []);
  expect(await ledger.recordNativeConsumed(sessionId, { ...writer, entryId: "last", inputUuid: uuid(4), canonicalUuid: uuid(4),
    contentDigest: input.contentDigest, turnId: null, mergedInputUuids: [uuid(3), uuid(4)], mergedContentDigest: combined.contentDigest,
  })).toBe("accepted");
  const write = (mergedSendUuids: string[]) => fs.writeFileSync(history, JSON.stringify({
    sessionId, type: "user", uuid: uuid(4), mergedSendUuids, message: { role: "user", content: combined.content.text },
  }) + "\n");
  write([uuid(5)]);
  expect(await read(...ids)).toMatchObject([{ state: "unknown" }, { state: "unknown" }]);
  write([uuid(3)]);
  expect(await read(...ids)).toMatchObject([{ proof: "claude-input" }, { proof: "claude-input" }]);
});

test("a committed reservation fence needs a stored zero and no competing dispatch", async () => {
  registry.close();
  const { Database } = await import("bun:sqlite");
  const { defaultRegistrySqliteFilename } = await import("@/lib/agent/registryBackendIdentity");
  registry = new AgentRegistry(path.join(root, "primary.json"), () => false, undefined, { sqliteMode: "sqlite" });
  setAgentRegistryForTests(registry);
  const journal = new RuntimeJournal(runtimeJournalPath(), { structuredHosts: true, now: () => Date.parse(at) });
  try {
    const row = reserve("unclaimed", "codex");
    registry.recordDeliveryOutcome(row.id, "failed", SEND_LOST_REASON, "lost");
    expect(registry.beginDeliveryAttempt(row.id, sessionId)).toBeNull();
    const claimed = reserve("claimed", "codex");
    expect(registry.beginDeliveryAttempt(claimed.id, sessionId)?.attempts).toBe(1);
    registry.recordDeliveryOutcome(claimed.id, "failed", SEND_LOST_REASON, "lost");
    expect(await read("unclaimed", "claimed")).toMatchObject([{ state: "lost", proof: "reservation-fence" }, { state: "unknown" }]);
    const db = new Database(defaultRegistrySqliteFilename(registry.filename));
    try {
      db.query("UPDATE registry_rows SET value_json = json_remove(value_json, '$.attempts') WHERE collection = 'heldDeliveries' AND row_key = ?").run(row.id);
    } finally { db.close(); }
    expect(await read("unclaimed")).toMatchObject([{ state: "unknown" }]);
  } finally { journal.close(); }
});

test("a marker cannot borrow an operator origin, and polling an open send never scans the rollout", async () => {
  const row = reserve("origin", "codex");
  let scans = 0;
  expect(await operatorMessageDelivery(registry, [{ operationId: "origin" }], {
    poll: true, arrivals: async () => { scans++; return new Map(); },
  })).toMatchObject([{ state: "accepted" }]);
  expect(scans).toBe(0);
  registry.recordDeliveryOutcome(row.id, "delivered");
  const message = await encodeCodexStructuredUserText(input.content.text, input.contentDigest, null, { kind: "agent" }, deliveryDedupToken("origin"));
  fs.writeFileSync(history, JSON.stringify({ payload: { type: "user_message", message } }) + "\n");
  expect(await read("origin")).toMatchObject([{ state: "unknown" }]);
});

test("a second recipient needs its own authority even when both sends use the same submission key", async () => {
  const first = reserve("first");
  const second = registry.ensureConversation("claude", path.join(root, uuid(2) + ".jsonl"), null).id;
  registry.holdDelivery(second, input.content.text, first.clientMessageId, "text", [], input.contentDigest,
    { operationId: "second", origin, policy: "queue" });
  const refs = [first.conversationId, second].map(conversationId => ({ conversationId, submissionId: first.clientMessageId! }));
  let scans = 0;
  expect(await operatorMessageDelivery(registry, refs, {
    authorize: async id => id === first.conversationId,
    arrivals: async () => { scans++; return new Map(); },
  })).toEqual(refs.map(ref => ({ ...ref, state: "unknown" })));
  expect(scans).toBe(0);
  expect(await operatorMessageDelivery(registry, [{ ...refs[0]!, operationId: "second" }]))
    .toMatchObject([{ state: "unknown" }]);
  const ledger = new FileClaudeDeliveryLedger();
  ledger.recordQueued(sessionId, { id: "first", origin, ...input }, "turn-started");
  ledger.confirmDelivered(sessionId, "first", uuid(3));
  expect(await operatorMessageDelivery(registry, refs)).toMatchObject([{ state: "confirmed" }, { state: "accepted" }]);
  let granted = true;
  expect(await operatorMessageDelivery(registry, [refs[0]!], {
    authorize: async () => granted,
    arrivals: async () => { granted = false; return new Map([["first", "claude-echo"]]); },
  })).toMatchObject([{ state: "unknown" }]);
});

test("a Codex rollout that keeps growing during the read still proves arrival; a replaced or truncated one does not", async () => {
  const { operatorArrivals } = await import("./operatorMessageArrival");
  const row = reserve("growing", "codex");
  registry.recordDeliveryOutcome(row.id, "delivered");
  let captured: Parameters<typeof operatorArrivals> | undefined;
  await operatorMessageDelivery(registry, [{ operationId: "growing" }], {
    arrivals: async (...args) => { captured = args; return new Map(); },
  });
  const [target, owners] = captured!;
  expect(target.path).toBe(history);
  const message = await encodeCodexStructuredUserText(input.content.text, input.contentDigest, null, origin, deliveryDedupToken("growing"));
  const marker = JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }) + "\n";
  const padding = (n: number) => JSON.stringify({ type: "response_item", payload: { type: "reasoning", n, summary: [] } }) + "\n";
  const base = marker + Array.from({ length: 2000 }, (_, n) => padding(n)).join("");
  const scan = () => operatorArrivals(target, owners, new AbortController().signal);
  fs.writeFileSync(history, base);
  expect([...await scan()]).toEqual([["growing", "codex-rollout"]]);

  // Change the history right after the scan measured it, before the read opens.
  const realStat = fs.promises.stat;
  const afterFirstStat = async (change: () => void, run: () => Promise<Map<string, unknown>>) => {
    let calls = 0;
    fs.promises.stat = (async (...args: Parameters<typeof realStat>) => {
      const result = await realStat(...args);
      if (++calls === 1) change();
      return result;
    }) as typeof realStat;
    try { return [...await run()]; } finally { fs.promises.stat = realStat; }
  };

  // Whole records appended while the read runs.
  let appended = 0;
  const append = () => fs.appendFileSync(history, padding(10_000 + appended++));
  const writer = setInterval(append, 0);
  try {
    for (let attempt = 0; attempt < 5; attempt++)
      expect(await afterFirstStat(append, scan)).toEqual([["growing", "codex-rollout"]]);
  } finally { clearInterval(writer); }
  expect(appended).toBeGreaterThan(5);

  // A record still being written at the measured end is left for the next check.
  fs.writeFileSync(history, base + marker.slice(0, -12));
  expect([...await scan()]).toEqual([["growing", "codex-rollout"]]);

  // A history truncated after it was measured is shorter at the end: no proof.
  fs.writeFileSync(history, base);
  expect(await afterFirstStat(() => fs.truncateSync(history, marker.length), scan)).toEqual([]);

  // A rotated history is another inode, even when it is longer: no proof.
  fs.writeFileSync(history, base);
  expect(await afterFirstStat(() => {
    fs.writeFileSync(history + ".next", base + padding(-1));
    fs.renameSync(history + ".next", history);
  }, scan)).toEqual([]);
});

test("a delivered Claude send settled by its inferred echo is confirmed by that exact transcript record and nothing weaker", async () => {
  /* Incident 2026-12-19: every ordinary Claude broker delivery is recorded
     `inferred`, so a message delivery-progress called delivered still read
     «Delivery unconfirmed» on its bubble. */
  const ledger = new FileClaudeDeliveryLedger();
  const later = new Date(Date.parse(at) + 1_000).toISOString();
  const earlier = new Date(Date.parse(at) - 1_000).toISOString();
  const user = (id: string, text: string, timestamp = later) => JSON.stringify({
    type: "user", sessionId, uuid: id, timestamp, message: { role: "user", content: text },
  });
  const deliver = (operationId: string, echo: string) => {
    const row = reserve(operationId);
    registry.recordDeliveryOutcome(row.id, "delivered", null);
    ledger.recordQueued(sessionId, { id: operationId, origin, ...input }, "turn-started");
    expect(ledger.confirmDelivered(sessionId, operationId, echo, "inferred")).toBe("accepted");
    return row;
  };
  const exact = deliver("exact", uuid(10));
  const wrongText = deliver("wrong-text", uuid(11));
  const beforeQueue = deliver("before-queue", uuid(12));
  const duplicated = deliver("duplicated", uuid(13));
  const ids = ["exact", "wrong-text", "before-queue", "duplicated"];
  // No history yet: an allocation alone proves nothing.
  expect((await read(...ids)).map(r => r.state)).toEqual(ids.map(() => "unknown"));
  fs.writeFileSync(history, [
    user(uuid(10), input.content.text),
    user(uuid(11), "Some other words"),
    user(uuid(12), input.content.text, earlier),
    user(uuid(13), input.content.text),
    user(uuid(13), input.content.text),
  ].join("\n") + "\n");
  const before = fs.readFileSync(registry.filename, "utf8");
  expect(await read(...ids)).toEqual([
    { operationId: "exact", state: "confirmed", proof: "claude-transcript" },
    { operationId: "wrong-text", state: "unknown" },
    { operationId: "before-queue", state: "unknown" },
    { operationId: "duplicated", state: "unknown" },
  ]);
  // The bubble asks by conversation and submission key, without an operation id.
  const params = new URLSearchParams({ conversationId: exact.conversationId });
  params.append("submissionId", exact.clientMessageId!);
  params.append("submissionId", wrongText.clientMessageId!);
  const response = await get(params.toString());
  expect((await response.json()).operatorMessages).toEqual([
    { conversationId: exact.conversationId, submissionId: exact.clientMessageId, state: "confirmed", proof: "claude-transcript" },
    { conversationId: wrongText.conversationId, submissionId: wrongText.clientMessageId, state: "unknown" },
  ]);
  void beforeQueue; void duplicated;
  expect(fs.readFileSync(registry.filename, "utf8")).toBe(before);
});

test("a compacted operation requires matching delivered progress and recipient authority", async () => {
  const { conversationId } = reserve("other", "codex");
  const ref = { conversationId, submissionId: "typed", operationId: "old-send" };
  const { resolveSendReceipt } = await import("./sendSettlement");
  const receipt = () => resolveSendReceipt(ref.operationId, { registry, client: null });
  const window = () => operatorMessageDelivery(registry, [ref]);
  expect(await receipt()).toBeNull();
  for (const state of [null, "uncertain", "failed", "delivered"] as const) {
    progress.close();
    progress = new DeliveryProgressStore(null);
    setDeliveryProgressStoreForTests(progress);
    progress.note(ref.operationId, conversationId, { waitReason: "queued", originalKey: ref.submissionId, admittedAt: at });
    if (state) progress.settle(ref.operationId, state, null);
    if (state !== "delivered") {
      expect(await receipt()).toBeNull();
      expect(await window()).toMatchObject([{ state: "unknown" }]);
    }
  }
  expect(await receipt()).toMatchObject({ state: "delivered", conversationId, clientMessageId: "typed", resend: "not-needed" });
  expect(await window()).toMatchObject([{ state: "confirmed" }]);
  expect(await operatorMessageDelivery(registry, [ref], { authorize: async () => false })).toMatchObject([{ state: "unknown" }]);
  for (const mismatch of [{ operationId: "other" }, { submissionId: "other" }, { conversationId: "conversation_other" }]) {
    expect(await operatorMessageDelivery(registry, [{ ...ref, ...mismatch }])).toMatchObject([{ state: "unknown" }]);
  }
});

test("a compacted Codex add needs the original dispatch proof even with legacy delivered progress", async () => {
  const { parseRuntimeCommand } = await import("./commands");
  const { resolveSendReceipt } = await import("./sendSettlement");
  const journal = new RuntimeJournal(runtimeJournalPath(), { structuredHosts: true, now: () => Date.parse(at) });
  const conversationId = registry.ensureConversation("codex", history, null).id;
  const binding = { threadId: sessionId, accountId: null };
  const frozen = [{ type: "text" as const, text: input.content.text }];
  try {
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId }, hostKind: "codex-app-server", host: "hosted", turn: "idle",
      writerClaim: "writer:1", capabilities: { nativeQueue: true, steer: true, structuredAttention: true },
    } });
    for (const id of ["removed", "consumed", "edited"]) {
      const key = "key-" + id;
      const command = { conversationId, binding, origin, operationId: id, idempotencyKey: key, action: "add", text: input.content.text };
      journal.executeOperation(parseRuntimeCommand("native-queue", command));
      journal.nativeQueueTransition(id, { phase: "prepared", input: frozen });
      journal.nativeQueueTransition(id, { phase: "acknowledged", nativeSubmissionId: "native-" + id });
      progress.note(id, conversationId, { kind: "send", originalKey: key, waitReason: "awaiting-turn", admittedAt: at });
      progress.settle(id, "delivered", null);
      const outcomes = async () => [
        (await resolveSendReceipt(id, { registry, client: null }))?.state ?? "unknown",
        (await operatorMessageDelivery(registry, [{ operationId: id, conversationId, submissionId: key }]))[0]?.state,
      ];
      const queued = await outcomes();
      const edit = id === "edited";
      const changed = [{ type: "text" as const, text: "New input" }];
      if (id !== "consumed") {
        const mutation = "change-" + id;
        journal.executeOperation(parseRuntimeCommand("native-queue", { conversationId, binding, operationId: mutation,
          idempotencyKey: mutation, entryId: id, expectedRevision: 1, action: edit ? "update" : "delete",
          ...(edit ? { text: "New input" } : {}) }));
        if (edit) journal.nativeQueueTransition(mutation, { phase: "prepared", input: changed });
        journal.nativeQueueTransition(mutation, { phase: "acknowledged", ...(edit ? { nativeSubmissionId: "native-" + id } : { deleted: true }) });
      }
      if (id === "removed") journal.nativeQueueTransition(id, { phase: "removed" });
      else journal.nativeQueueTransition(id, { phase: "proven", proof: { threadId: sessionId, clientUserMessageId: id,
        revision: edit ? 2 : 1, turnId: "turn", itemId: "item", input: edit ? changed : frozen } });
      journal.compact(0, 0);
      expect({ queued, final: await outcomes() }).toEqual({ queued: ["unknown", "unknown"],
        final: id === "consumed" ? ["delivered", "confirmed"] : ["unknown", "unknown"] });
    }
  } finally { journal.close(); }
});

for (const variant of ["caption", "image only", "reordered", "missing", "changed caption", "changed origin", "changed note", "wrong key", "source digest"] as const) {
  test(`only an exact image redirect with destination proof confirms the old message: ${variant}`, async () => {
    const source = registry.ensureConversation("claude", history, null).id;
    const destination = registry.ensureConversation("claude", path.join(root, uuid(2) + ".jsonl"), null).id;
    const images = ["a", "b"].map(hex => ({ sha256: hex.repeat(64), bytes: 42, mime: "image/png" as const }));
    const text = variant === "image only" ? "" : "Inspect these screenshots";
    const original = registry.holdDelivery(source, text, "submitted", "runtime-images", images,
      structuredContentDigest({ text, images: variant === "source digest" ? [] : images }), { operationId: "source", origin, policy: "queue" });
    registry.withdrawHeldDelivery(original.id, "source", "seat replaced", true);
    const targetOrigin = variant === "changed origin" ? { ...origin, channel: "voice-delegatus" as const } : origin;
    const note = seatRedirectNote(variant === "changed note" ? "2026-12-10T11:58:00Z" : at, at);
    const forwarded = structuredContent(note + "\n" + text + (variant === "changed caption" ? "!" : ""),
      variant === "reordered" ? images.toReversed() : variant === "missing" ? images.slice(1) : images);
    const target = registry.holdDelivery(destination, forwarded.content.text, seatRedirectKey("source"), "runtime-images",
      forwarded.content.images, forwarded.contentDigest, { operationId: "target", origin: targetOrigin, policy: "queue" });
    registry.recordDeliveryOutcome(target.id, "delivered", null);
    initializeStateCollections(path.join(root, "state.sqlite"), [{ collection: "seat-channel", schemaVersion: 1,
      migrationId: "seat-channel-v1", key: () => "source", controllerActive: () => false, loadRecords: () => [{
        class: "channel", outcome: "redirected", fromOperationId: "source", fromConversationId: source,
        toConversationId: destination, toOperationId: "target", clientMessageId: variant === "wrong key" ? "other" : "submitted", project: "fixture",
        revokedSeatEpoch: 1, at, revokedAt: at,
      }] }]);
    const { resolveSendReceipt } = await import("./sendSettlement");
    const settlement = () => resolveSendReceipt("source", { registry, client: null, progress });
    expect(await read("source")).toMatchObject([{ state: "unknown" }]);
    expect(await settlement()).toBeNull();
    const ledger = new FileClaudeDeliveryLedger();
    ledger.recordQueued(uuid(2), { id: "target", origin: targetOrigin, ...forwarded }, "turn-started");
    ledger.confirmDelivered(uuid(2), "target", uuid(3), "operation-bound");
    expect(await read("target")).toMatchObject([{ state: "confirmed" }]);
    expect(await operatorMessageDelivery(registry, [{ operationId: "source" }], { authorize: async id => id !== destination }))
      .toMatchObject([{ state: "unknown" }]);
    const expected = variant === "caption" || variant === "image only"
      ? { state: "confirmed", redirected: true } : { state: "unknown" };
    expect(await read("source")).toMatchObject([expected]);
    const operation = expected.state === "confirmed" ? expect.objectContaining({
      operationId: "source", state: "delivered", redirectedTo: { conversationId: destination, operationId: "target" },
    }) : null;
    expect(await settlement()).toEqual(operation);
    const { handleRuntimeOperationQuery } = await import("./http");
    const response = await handleRuntimeOperationQuery("source", {
      rolledBack: () => false, client: () => null, settle: settlement,
    });
    const body = await response.json();
    if (operation) expect(body.receipt).toMatchObject({ status: "delivered", idempotencyKey: "submitted",
      redirectedTo: { conversationId: destination, operationId: "target" } });
    else expect(body.receipt).toBeUndefined();
    // The successor's refs can also establish both digests. With neither
    // reservation left, even a genuine successor receipt is insufficient.
    for (const id of [original.id, target.id]) {
      registry.close();
      const data = JSON.parse(fs.readFileSync(registry.filename, "utf8"));
      delete data.heldDeliveries[id];
      fs.writeFileSync(registry.filename, JSON.stringify(data));
      open();
      expect(await operatorMessageDelivery(registry, [{ conversationId: source, submissionId: "submitted" }]))
        .toMatchObject([id === original.id ? expected : { state: "unknown" }]);
      expect(await settlement()).toEqual(id === original.id ? operation : null);
    }
  });
}
