import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { AgentRegistry } from "@/lib/agent/registry";
import { FileClaudeDeliveryLedger } from "@/lib/runtime/claudeStreamBrokerHost";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { composeBatch } from "@/lib/runtime/inboxBatch";
import { SEND_DISCARDED_REASON } from "@/lib/runtime/sendSettlement";
import { RuntimeJournal } from "@/runtime-host/journal";

import { reconcileSeatUnconfirmedDeliveries } from "./seatDeliveryReconciliation";
import { seatRecoveryAlarmView, seatUnconfirmedMessages, UNCONFIRMED_ROWS } from "./seatRecoveryAlarmRead";
import type { SeatHostRecoveryAlarm } from "./seatHostRecovery";

/*
 * The review behind «N messages have no delivery confirmation» reads the very
 * delivery owners the count is kept from, in a real registry (its JSON and its
 * SQLite stores): the unverified ones, never the delivered, the lost or the
 * still-pending ones, each with its own operation id, sender and words.
 */

const dirs: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function registryFixture(mode: "off" | "dual-write" | "sqlite", engine: "claude" | "codex" = "claude") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-unconfirmed-review-"));
  dirs.push(dir);
  const registry = new AgentRegistry(path.join(dir, "agent-registry.json"), undefined, undefined, { sqliteMode: mode });
  const thread = ["00000000", "0000", "4000", "8000", "000000000001"].join("-");
  const transcript = engine === "claude" ? "seat.jsonl" : `rollout-${thread}.jsonl`;
  const conversation = registry.ensureConversation(engine, path.join(dir, transcript), "account-a");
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

    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
    expect(seatRecoveryAlarmView(input())?.unconfirmed).toBe(1);
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
    expect(open.mock.calls.filter(([file]) => file === generation.path)).toHaveLength(1);

    const later = registry.holdDelivery(conversationId, text, "later-delivery", "text", [], null, { operationId: "later-delivery" });
    registry.recordDeliveryOutcome(later.id, "delivered", null, "delivered");
    fs.appendFileSync(generation.path, row("user", text, laterAt).repeat(temperature === "cold" ? 1 : 2));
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
        return reconcile(...args);
      });
      try { await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null); }
      finally { replace.mockRestore(); }
      expect(seatRecoveryAlarmView(input())?.unconfirmed).toBe(1);
      fs.appendFileSync(generation.path, row("user", text, laterAt));
    }
    // The later send is known as delivered, so the one copy is its record.
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
    expect(seatRecoveryAlarmView(input())?.unconfirmed).toBe(1);
    fs.appendFileSync(generation.path, row("user", text, laterAt));
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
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

const ADMITTED = "2026-12-05T09:00:00.000Z";
const OBSERVED = "2026-12-05T09:04:00.000Z";
const OPERATION = "seat-evidence";
const TEXT = "alpha\nbeta";

function unconfirmedFixture(mode: "off" | "dual-write" | "sqlite" = "sqlite", engine: "claude" | "codex" = "claude",
  command: Parameters<AgentRegistry["holdDelivery"]>[6] = { operationId: OPERATION }) {
  setSystemTime(new Date(ADMITTED));
  const fixture = registryFixture(mode, engine);
  const { registry, conversationId, generation } = fixture;
  const delivery = registry.holdDelivery(conversationId, TEXT, OPERATION, "text", [], null, command);
  registry.beginDeliveryAttempt(delivery.id, generation.id);
  registry.recordDeliveryOutcome(delivery.id, "failed", "confirmation timed out", "unverified");
  setSystemTime(new Date(OBSERVED));
  const row = (value: Record<string, unknown>) => JSON.stringify({
    sessionId: generation.id, timestamp: OBSERVED, ...value,
  }) + "\n";
  const user = (content: unknown) => row({ type: "user", message: { role: "user", content } });
  return { ...fixture, delivery, row, user };
}

test("Claude evidence uses exact protocol text and only treats queued prompts as input", async () => {
  const { registry, conversationId, generation, row, user } = unconfirmedFixture();
  const queued = (commandMode: string, prompt: unknown) =>
    row({ type: "attachment", entrypoint: "sdk-cli", attachment: { type: "queued_command", commandMode, prompt } });
  const reconcile = () => reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
  try {
    const splitLookalike = [{ type: "text", text: "alpha" }, { type: "text", text: "beta" }];
    fs.writeFileSync(generation.path, user(splitLookalike) + queued("prompt", splitLookalike) + queued("task-notification", TEXT));
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
    const prompt = queued("prompt", [{ type: "text", text: "alpha\n" }, { type: "text", text: "beta" }]);
    fs.appendFileSync(generation.path, prompt.slice(0, -1));
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
    fs.appendFileSync(generation.path, "\n");
    await reconcile();
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(0);
    expect(registry.recentTerminalDeliveryOwners(conversationId)).toMatchObject([{ terminalState: "delivered" }]);
  } finally { registry.close(); }
});

test("Codex response items match the exact wire payload of a user message", async () => {
  const { registry, conversationId, generation, row } = unconfirmedFixture("sqlite", "codex");
  const response = (role: string, ...text: string[]) => row({ type: "response_item", payload: {
    type: "message", role, content: text.map(part => ({ type: "input_text", text: part })),
  } });
  const reconcile = () => reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
  try {
    fs.writeFileSync(generation.path, response("user", "alpha", "beta") + response("assistant", TEXT));
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
    fs.appendFileSync(generation.path, response("user", "<!-- llv:structured-user -->\nalpha\n", "beta"));
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(0);
  } finally { registry.close(); }
});

const WRITER = { writerId: ["00000000", "0000", "4000", "9000", "000000000001"].join("-"), process: { pid: 4100, startIdentity: "4100:fixture" } };
const inputUuid = (ordinal: number) => ["00000000", "0000", "4000", "8000", String(ordinal).padStart(12, "0")].join("-");

/** A seat's sends as the live broker left them: written, each under its own UUID, and never confirmed. */
async function handedOver(texts: readonly string[]) {
  setSystemTime(new Date(ADMITTED));
  const previous = process.env.LLV_STATE_DIR;
  const fixture = registryFixture("sqlite");
  const { registry, conversationId } = fixture;
  process.env.LLV_STATE_DIR = path.dirname(registry.filename);
  const generation = registry.conversation(conversationId)!.generations.at(-1)!;
  const sessionId = generation.id;
  const members = texts.map((text, index) => {
    const id = `handed-${index}`;
    const held = registry.holdDelivery(conversationId, text, id, "text", [], null, { operationId: id });
    registry.beginDeliveryAttempt(held.id, sessionId);
    return { id, held, text, uuid: inputUuid(index + 1) };
  });
  const ledger = new FileClaudeDeliveryLedger();
  for (const member of members) await ledger.recordNativeIntent(sessionId, { id: member.id, text: member.text }, "queued-next-turn",
    { version: 1, sessionId, ...WRITER, inputUuid: member.uuid, intent: "may-have-written" });
  for (const { held } of members) registry.recordDeliveryOutcome(held.id, "failed", "confirmation timed out", "unverified");
  setSystemTime(new Date(OBSERVED));
  const write = (...records: Record<string, unknown>[]) => fs.appendFileSync(generation.path,
    records.map(record => JSON.stringify({ sessionId, timestamp: OBSERVED, ...record }) + "\n").join(""));
  const attachment = (source: string, prompt: string, commandMode = "prompt") =>
    ({ type: "attachment", entrypoint: "sdk-cli", attachment: { type: "queued_command", commandMode, prompt, source_uuid: source } });
  const removal = (commandUuid: string, content: string, reason = "absorbed_mid_turn") =>
    ({ type: "queue-operation", operation: "remove", reason, commandUuid, content });
  const unconfirmed = async () => {
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
    return registry.unconfirmedDeliveryOwners(conversationId).map(owner => owner.command.operationId);
  };
  const close = () => {
    registry.close();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  };
  return { ...fixture, generation, members, write, attachment, removal, unconfirmed, close };
}

test.each(["attachment", "removal"] as const)("the %s record naming a seat message takes it off the unconfirmed count", async (kind) => {
  const f = await handedOver(["fixture seat message", "fixture never read"]);
  try {
    const [read] = f.members;
    f.write({ type: "queue-operation", operation: "enqueue" }, f.removal(read!.uuid, read!.text, "user_cancelled"),
      f.attachment(read!.uuid, read!.text, "task-notification"));
    expect(await f.unconfirmed()).toEqual(["handed-0", "handed-1"]);
    f.write(kind === "attachment" ? f.attachment(read!.uuid, read!.text) : f.removal(read!.uuid, read!.text));
    expect(await f.unconfirmed()).toEqual(["handed-1"]);
    expect(f.registry.incomingDeliveryHealth(f.conversationId)?.uncertain).toBe(1);
    expect(f.registry.heldDeliveryById(read!.held.id)).toMatchObject({ state: "delivered", attempts: 1 });
  } finally { f.close(); }
});

test("two seat messages of the same words leave the count one record at a time", async () => {
  const f = await handedOver(["fixture same words", "fixture same words"]);
  try {
    const [first, second] = f.members;
    f.write(f.removal(second!.uuid, second!.text), f.attachment(second!.uuid, second!.text), f.attachment(inputUuid(50), first!.text));
    expect(await f.unconfirmed()).toEqual(["handed-0"]);
    f.write(f.attachment(first!.uuid, first!.text));
    expect(await f.unconfirmed()).toEqual([]);
  } finally { f.close(); }
});

test("a composed batch that was read takes every member off the count", async () => {
  const f = await handedOver([]);
  try {
    const members = ["fixture part one", "fixture part two"].map((text, index) => {
      const id = `part-${index}`;
      const held = f.registry.holdDelivery(f.conversationId, text, id, "text", [], null, { operationId: id });
      f.registry.beginDeliveryAttempt(held.id, f.generation.id);
      return { held, id, member: { entry: { id, text }, admittedAt: ADMITTED, eventSeq: index + 1, priority: false } };
    });
    const { entry } = composeBatch(members.map(({ member }) => member));
    expect(await f.registry.bindDeliveryBatchOffLoop(entry.id, members.map(({ id }) => id), f.generation.id)).toBe(true);
    await new FileClaudeDeliveryLedger().recordNativeIntent(f.generation.id, entry, "queued-next-turn",
      { version: 1, sessionId: f.generation.id, ...WRITER, inputUuid: inputUuid(60), intent: "may-have-written" });
    for (const { held } of members) f.registry.recordDeliveryOutcome(held.id, "failed", "confirmation timed out", "unverified");
    // The words of one member alone are not the input that was handed over.
    f.write(f.attachment(inputUuid(60), "fixture part one"));
    expect(await f.unconfirmed()).toEqual(["part-0", "part-1"]);
    f.write(f.attachment(inputUuid(60), entry.content!.text));
    expect(await f.unconfirmed()).toEqual([]);
  } finally { f.close(); }
});

const PAGE = 512 * 1024;

test.each(["without a journal", "without a retained operation"] as const)("repeated words never confirm targeted Codex input %s", async (branch) => {
  const { registry, conversationId, generation, row } = unconfirmedFixture("sqlite", "codex",
    { operationId: OPERATION, kind: "steer", policy: "steer-if-active", turnId: "turn-a" });
  const response = (role: string, ...text: string[]) => row({ type: "response_item", payload: {
    type: "message", role, content: text.map(part => ({ type: "input_text", text: part })),
  } });
  const transitions: string[] = [];
  const journal = branch === "without a journal" ? null : {
    operationStatus: async () => null,
    transitionOperation: async (id: string) => { transitions.push(id); return null; },
    acknowledgeTerminalProjection: async () => [],
  } as unknown as RuntimeHostClient;
  try {
    // The same words arrive again (on turn B), which says nothing about the first operation's turn.
    fs.writeFileSync(generation.path, response("user", "alpha", "beta"));
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, journal);
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, journal);
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
    expect(registry.recentTerminalDeliveryOwners(conversationId)).toMatchObject([{ terminalState: "failed", terminalDisposition: "unverified" }]);
    expect(transitions).toEqual([]);
  } finally { registry.close(); }
});

test("an idle transcript is backfilled across a long record and a page-spanning prompt", async () => {
  const { registry, conversationId, generation, row, user } = unconfirmedFixture();
  const input = user(TEXT);
  const line = row({ type: "assistant", message: { role: "assistant", content: "" } });
  const output = row({ type: "assistant", message: { role: "assistant", content: "x".repeat(16 * PAGE - Math.floor(input.length / 2) - line.length) } });
  const reconcile = () => reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
  try {
    // The first check ends inside the prompt and the second completes it.
    // The file stays unchanged throughout.
    fs.writeFileSync(generation.path, input + output);
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(0);
  } finally { registry.close(); }
});

test.each(["user", "queued"] as const)("a delivered %s message deep in a transcript that grows before every check leaves the alarm", async (kind) => {
  const { registry, conversationId, generation, delivery, row, user } = unconfirmedFixture();
  const reconcile = () => reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
  const reply = row({ type: "assistant", message: { role: "assistant", content: "x".repeat(64 * 1024) } });
  try {
    fs.writeFileSync(generation.path, kind === "user" ? user(TEXT)
      : row({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: TEXT } }));
    for (let written = 0; written < 40 * PAGE; written += 16 * reply.length) fs.appendFileSync(generation.path, reply.repeat(16));
    /* 20 MiB of later work, more of it before every check, and one more
       message each time that never reaches the recipient. */
    const unproven: string[] = [];
    let checks = 0;
    while (checks < 5 && registry.heldDeliveryById(delivery.id)?.state !== "delivered") {
      const held = registry.holdDelivery(conversationId, `never arrived ${checks}`, `unproven-${checks}`);
      registry.recordDeliveryOutcome(held.id, "failed", "confirmation timed out", "unverified");
      unproven.push(held.command.operationId);
      fs.appendFileSync(generation.path, reply.repeat(8));
      await reconcile();
      checks += 1;
    }
    expect(registry.heldDeliveryById(delivery.id)).toMatchObject({ state: "delivered", attempts: 1 });
    expect(checks).toBe(3);
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(unproven.length);
    expect(registry.unconfirmedDeliveryOwners(conversationId).map(owner => owner.command.operationId)).toEqual(unproven);

    /* What was already read stays read: a message that became unconfirmed only
       now is recognised at the next check, wherever its copy sits. */
    const late = registry.holdDelivery(conversationId, "arrived meanwhile", "late-uncertain");
    fs.appendFileSync(generation.path, user("arrived meanwhile") + reply.repeat(8));
    await reconcile();
    registry.recordDeliveryOutcome(late.id, "failed", "confirmation timed out", "unverified");
    await reconcile();
    expect(registry.heldDeliveryById(late.id)?.state).toBe("delivered");
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(unproven.length);
  } finally { registry.close(); }
});

test.each(["appended", "rewritten"] as const)("proof found in a transcript that is %s before the write", async (change) => {
  const { registry, conversationId, generation, row, user } = unconfirmedFixture();
  try {
    fs.writeFileSync(generation.path, user(TEXT));
    const reconcile = registry.reconcileUnconfirmedDeliveries.bind(registry);
    const write = spyOn(registry, "reconcileUnconfirmedDeliveries").mockImplementation(async (...args) => {
      const reply = row({ type: "assistant", message: { role: "assistant", content: "x".repeat(4096) } });
      if (change === "appended") fs.appendFileSync(generation.path, reply);
      else fs.writeFileSync(generation.path, reply);
      return reconcile(...args);
    });
    try { await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null); }
    finally { write.mockRestore(); }
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(change === "appended" ? 0 : 1);
  } finally { registry.close(); }
});

test("a transcript rewritten in place is read again from its end", async () => {
  const { registry, conversationId, generation, row, user } = unconfirmedFixture();
  const reconcile = () => reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, null);
  const reply = (content: string) => row({ type: "assistant", message: { role: "assistant", content } });
  try {
    fs.writeFileSync(generation.path, reply("before"));
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
    fs.writeFileSync(generation.path, user(TEXT) + reply("after the rewrite"));
    await reconcile();
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(0);
  } finally { registry.close(); }
});

test.each(["discard", "confirm", "unavailable", "replaced"] as const)("the transcript honours the journal when it answers %s", async (decision) => {
  const { registry, conversationId, generation, delivery, user } = unconfirmedFixture();
  const journal = new RuntimeJournal(path.join(path.dirname(generation.path), "runtime.sqlite"), { structuredHosts: true });
  const acknowledged: string[] = [];
  try {
    fs.writeFileSync(generation.path, user(TEXT));
    journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "claude", sessionId: generation.id }, hostKind: "claude-broker", host: "hosted",
      turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
    } });
    expect(journal.executeOperation({ kind: "send", operationId: OPERATION, idempotencyKey: OPERATION, conversationId,
      text: TEXT, policy: "queue", origin: { kind: "operator" } }).receipt.status).toBe("queued");
    journal.transitionOperation(OPERATION, "delivering");
    journal.transitionOperation(OPERATION, "uncertain");
    const client = {
      operationStatus: async (id: string) => {
        if (decision === "unavailable") throw new Error("fixture journal unavailable");
        return journal.operationResult(id);
      },
      transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => {
        if (decision === "discard") expect(journal.claimDeliveryAction(OPERATION, "discard").winner).toBe("discard");
        if (decision === "replaced") {
          fs.writeFileSync(generation.path + ".new", user("replacement"));
          fs.renameSync(generation.path + ".new", generation.path);
        }
        args[3]?.authorizeBeforeWrite?.();
        return journal.transitionOperation(...args);
      },
      acknowledgeTerminalProjection: async (ids: readonly string[]) => {
        expect(registry.heldDeliveryById(delivery.id)?.state).toBe(decision === "confirm" ? "delivered" : "failed");
        acknowledged.push(...ids);
        return journal.acknowledgeTerminalProjection(ids);
      },
    };
    await reconcileSeatUnconfirmedDeliveries(registry, conversationId, () => true, client);
    const status = decision === "confirm" ? "delivered" : decision === "discard" ? "failed" : "uncertain";
    expect(journal.operationResult(OPERATION)?.receipt.status).toBe(status);
    expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(decision === "confirm" ? 0 : 1);
    expect(acknowledged).toEqual(decision === "confirm" || decision === "discard" ? [OPERATION] : []);
    if (decision === "discard") {
      expect(registry.heldDeliveryById(delivery.id)).toMatchObject({ state: "failed", error: SEND_DISCARDED_REASON });
      registry.discardDeliveryForOperation(conversationId, OPERATION, SEND_DISCARDED_REASON, "unverified");
      expect(registry.recentTerminalDeliveryOwners(conversationId)).toMatchObject([{
        terminalState: "failed", terminalReason: SEND_DISCARDED_REASON, incomingUncertaintyObserved: true,
      }]);
    }
  } finally { journal.close(); registry.close(); }
});

for (const mode of ["off", "dual-write", "sqlite"] as const) {
  test.each(["seat", "transcript"] as const)(`the ${mode} writer rechecks replaced %s evidence after contention`, async (subject) => {
    const { registry, conversationId, generation, user } = unconfirmedFixture(mode);
    const owner = registry.unconfirmedDeliveryOwners(conversationId)[0]!;
    const lock = `${registry.filename}.write-lock`;
    const peer = mode === "sqlite" ? new Database(registry.filename.replace(/\.json$/, ".sqlite")) : null;
    let active = true;
    const invalidate = () => {
      active = false;
      if (subject === "transcript") {
        fs.writeFileSync(generation.path + ".new", user("replacement"));
        fs.renameSync(generation.path + ".new", generation.path);
      }
    };
    const port = registry as unknown as { tryAcquireLock(...args: unknown[]): unknown };
    const acquire = port.tryAcquireLock.bind(registry);
    let restoreProbe: (() => void) | undefined;
    try {
      fs.writeFileSync(generation.path, user(TEXT));
      const observed = fs.statSync(generation.path, { bigint: true }).ino;
      if (peer) {
        peer.exec("BEGIN IMMEDIATE");
      } else {
        // An ownerless lock is a valid legacy writer claim. Keep it through
        // the first real admission probe and release it after invalidation.
        fs.mkdirSync(lock);
        const probe = spyOn(port, "tryAcquireLock").mockImplementation((...args) => {
          const claim = acquire(...args);
          if (active) {
            expect(claim).toBeNull();
            invalidate();
            fs.rmdirSync(lock);
          }
          return claim;
        });
        restoreProbe = () => probe.mockRestore();
      }
      const work = subject === "seat"
        ? registry.acknowledgeUnconfirmedDelivery(conversationId, OPERATION, () => {
          if (!active) throw new Error("fixture seat revoked");
          return { kind: "seat", conversationId };
        })
        : registry.reconcileUnconfirmedDeliveries(conversationId, [owner], {
          generationId: generation.id, path: generation.path, waitDeadlineAt: Date.now() + 1_000,
          current: () => fs.statSync(generation.path, { bigint: true }).ino === observed,
        });
      void work.catch(() => {});
      if (peer) await new Promise<void>(resolve => setImmediate(() => {
        invalidate();
        peer.exec("ROLLBACK");
        resolve();
      }));
      if (subject === "seat") await expect(work).rejects.toThrow("fixture seat revoked");
      else await expect(work).resolves.toEqual([]);
      expect(registry.incomingDeliveryHealth(conversationId)?.uncertain).toBe(1);
      expect(registry.unconfirmedDeliveryOwners(conversationId)).toEqual([owner]);
    } finally { restoreProbe?.(); peer?.close(); registry.close(); }
  });
}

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
