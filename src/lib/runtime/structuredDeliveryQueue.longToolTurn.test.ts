import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { afterEach, expect, test } from "bun:test";

import { RuntimeJournal } from "@/runtime-host/journal";
import { ClaudeStreamBrokerHost, FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import { importClaudeDeliveries } from "./claudeDeliveryStore";
import { DeliveryProgressStore } from "./deliveryProgress";
import type { RuntimeEvent } from "./engineHost";
import { projectEngineHostEvent } from "./engineHostEvents";
import { NO_RUNNING_TURN_REASON, StructuredDeliveryQueue } from "./structuredDeliveryQueue";

/*
 * 2026-12-17: a Claude builder ran one turn for 94 minutes, most of it in
 * Bash wait loops of three to four minutes. Its seat sent nine messages and
 * two interrupts. Each interrupt stopped the running tool within a second, but
 * the caller was answered `pending` and had nothing to read afterwards, and
 * the seat's messages waited for the end of the turn because the installed
 * CLI was outside the native-delivery version set. These cases drive the real
 * delivery queue and the real Claude broker against a CLI whose turn is
 * inside a tool call that does not end on its own.
 */

/** A CLI outside the verified native-delivery set, as in the incident. */
const UNVERIFIED_CLI_VERSION = "2.1.341";
const conversationId = "conversation-long-tool";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

class FakeClaude extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4243;
  readonly inputs: Array<Record<string, unknown>> = [];

  constructor() {
    super();
    let buffer = "";
    this.stdin.on("data", (chunk) => {
      buffer += String(chunk);
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const input = JSON.parse(line) as Record<string, unknown>;
        this.inputs.push(input);
        const subtype = (input.request as { subtype?: string } | undefined)?.subtype;
        if (input.type === "control_request" && (subtype === "initialize" || subtype === "mcp_status")) {
          this.emitJson({ type: "control_response", response: { subtype: "success", request_id: input.request_id,
            response: subtype === "mcp_status" ? { mcpServers: [] } : {} } });
        }
      }
    });
  }

  emitJson(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  kill(): boolean {
    queueMicrotask(() => this.emit("close", 0, "SIGTERM"));
    return true;
  }

  userTexts(): string[] {
    return this.inputs.filter(frame => frame.type === "user").map(frame =>
      ((frame.message as { content?: Array<{ text?: string }> } | undefined)?.content ?? []).map(block => block.text ?? "").join(""));
  }

  interrupts(): Array<Record<string, unknown>> {
    return this.inputs.filter(frame => frame.type === "control_request"
      && (frame.request as { subtype?: string } | undefined)?.subtype === "interrupt");
  }
}

async function waitFor(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Where the broker keeps its deliveries: plain files, files beside a journal
    that is not activated yet, or the activated SQLite journal. */
type DeliveryStore = "files" | "inactive-journal" | "sqlite";

async function fixture(store: DeliveryStore = "files") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-long-tool-turn-"));
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const progress = new DeliveryProgressStore(path.join(directory, "progress.sqlite"));
  const deliveries = path.join(directory, "claude-delivery-ledger");
  const database = path.join(directory, "runtime.sqlite");
  if (store === "sqlite") await importClaudeDeliveries(directory, database);
  const openLedger = () => store === "files" ? new FileClaudeDeliveryLedger(deliveries)
    : new FileClaudeDeliveryLedger(deliveries, false, database);
  const ledger = openLedger();
  const child = new FakeClaude();
  const events = new Map<string, RuntimeEvent[]>();
  const host = await ClaudeStreamBrokerHost.start({
    cwd: directory,
    deliveryLedger: ledger,
    readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: UNVERIFIED_CLI_VERSION }),
    /* A fixture never signals a process: the fake child's own kill is the
       fallback, and no pid on this machine is touched. */
    signalProcess: () => { throw new Error("fixture has no process group"); },
    processIdentity: () => "fixture-identity",
    spawnProcess: (() => child as unknown as ChildProcessWithoutNullStreams),
    eventStore: {
      load: id => structuredClone(events.get(id) ?? []),
      append: (id, event) => {
        events.set(id, [...events.get(id) ?? [], structuredClone(event)]);
        const projected = projectEngineHostEvent(conversationId, `claude:${id}`, event);
        if (projected) journal.append(projected);
      },
    },
  });
  cleanups.push(async () => {
    await host.release();
    journal.close();
    progress.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "claude", sessionId: host.identity.sessionId }, hostKind: "claude-broker",
    host: "hosted", turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
  } });
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds?: readonly string[], after?: number) => journal.effectBatch(100, kinds, after),
    status: async (id: string) => journal.operationResult(id)?.receipt ?? null,
    hostClaim: async () => "fixture-owner",
    transition: async (...args: Parameters<RuntimeJournal["transitionOperation"]>) => { journal.transitionOperation(...args); },
    progress,
  }, () => host);
  cleanups.push(() => queue.retire());
  const receipt = (operationId: string) => journal.operationResult(operationId)?.receipt;
  /** A seat's message as it reached the journal on 2026-12-17: steer-or-queue, no origin. */
  const seatSend = (operationId: string, text: string, extra: Record<string, unknown> = {}) => {
    journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId, text, images: [],
      policy: "steer-or-queue", ...extra } as Parameters<RuntimeJournal["executeOperation"]>[0]);
  };
  const echo = (uuid: string, text: string) => child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId,
    uuid, message: { role: "user", content: [{ type: "text", text }] } });
  /** The turn starts and enters a Bash call that does not end on its own. */
  const startLongToolTurn = async () => {
    journal.executeOperation({ kind: "send", operationId: "stage-turn", idempotencyKey: "stage-turn", conversationId,
      text: "Run the stage", images: [], policy: "interrupt-active", origin: { kind: "operator" } });
    await Promise.all([queue.drain(), (async () => {
      await waitFor(() => child.userTexts().includes("Run the stage"), "the stage prompt write");
      echo("stage-user", "Run the stage");
    })()]);
    await waitFor(() => receipt("stage-turn")?.status === "delivered", "the stage turn to start");
    child.emitJson({ type: "assistant", session_id: host.identity.sessionId, message: { id: "msg-wait", role: "assistant",
      content: [{ type: "tool_use", id: "toolu-wait", name: "Bash", input: { command: "until false; do sleep 15; done" } }] } });
    await Bun.sleep(0);
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "stage-turn" });
  };
  /** Another broker of the same session and the same delivery records. */
  const openBroker = async () => {
    const child = new FakeClaude();
    const broker = await ClaudeStreamBrokerHost.start({
      cwd: directory, sessionId: host.identity.sessionId, deliveryLedger: openLedger(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: UNVERIFIED_CLI_VERSION }),
      signalProcess: () => { throw new Error("fixture has no process group"); },
      processIdentity: () => "fixture-identity",
      spawnProcess: (() => child as unknown as ChildProcessWithoutNullStreams),
      eventStore: { load: () => [], append: () => {} },
    });
    cleanups.push(() => broker.release());
    return { host: broker, child };
  };
  return { journal, progress, child, host, queue, ledger, openLedger, openBroker, receipt, seatSend, echo, startLongToolTurn };
}

test("a seat message reaches a Claude turn inside a long tool call, and an interrupt stops that tool and settles", async () => {
  const f = await fixture();
  await f.startLongToolTurn();

  f.seatSend("seat-one", "Direction change: stop the guest runs");
  f.seatSend("seat-two", "Read every message in order");
  await f.queue.drain();
  /* The first message is written while the Bash call still runs; the engine
     reads it at the next tool boundary. Nothing interrupts the tool for it. */
  await waitFor(() => f.child.userTexts().includes("Direction change: stop the guest runs"), "the mid-turn write");
  expect(f.child.interrupts()).toHaveLength(0);
  expect(f.receipt("seat-one")?.status).toBe("delivering");
  /* One input waits behind a running turn at a time, so the second keeps its
     place and says why. */
  expect(f.receipt("seat-two")?.status).toBe("queued");
  expect(f.progress.get("seat-two")).toMatchObject({ waitReason: "conversation-busy" });

  /* The seat stops the turn. The interrupt reaches the CLI's control channel
     for the running turn and its receipt settles, with the tool still running. */
  const started = performance.now();
  f.journal.executeOperation({ kind: "interrupt", operationId: "seat-interrupt", idempotencyKey: "seat-interrupt",
    conversationId, turnId: "stage-turn" });
  await Promise.all([f.queue.drain(), (async () => {
    await waitFor(() => f.child.interrupts().length === 1, "the interrupt control request");
    const request = f.child.interrupts()[0]!;
    f.child.emitJson({ type: "control_response", response: { subtype: "success", request_id: request.request_id } });
  })()]);
  await waitFor(() => f.receipt("seat-interrupt")?.status === "interrupted", "the interrupt receipt");
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(f.receipt("seat-interrupt")).toMatchObject({ status: "interrupted", turnId: "stage-turn" });
  expect(f.child.interrupts()).toHaveLength(1);

  /* The CLI rejects the running tool call and ends the turn. The message it
     never read starts the next turn, and the next one joins that turn. */
  f.child.emitJson({ type: "user", session_id: f.host.identity.sessionId, message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "toolu-wait", is_error: true, content: "The user doesn't want to proceed with this tool use." }] } });
  f.child.emitJson({ type: "result", subtype: "error_during_execution", session_id: f.host.identity.sessionId });
  f.echo("seat-one-user", "Direction change: stop the guest runs");
  await waitFor(() => f.receipt("seat-one")?.status === "delivered", "the first seat message to arrive");
  expect(await f.host.health()).toMatchObject({ status: "active", activeTurnRef: "seat-one" });

  await f.queue.drain();
  await waitFor(() => f.child.userTexts().includes("Read every message in order"), "the second message write");
  f.echo("seat-two-user", "Read every message in order");
  await waitFor(() => f.receipt("seat-two")?.status === "delivered", "the second seat message to arrive");
  expect(f.child.interrupts()).toHaveLength(1);
  expect(f.child.userTexts().filter(text => text.startsWith("Direction change"))).toHaveLength(1);
  expect(f.child.userTexts().filter(text => text.startsWith("Read every message"))).toHaveLength(1);
});

test("a message that cannot join the running turn waits with its reason and the turn it waits for", async () => {
  const f = await fixture();
  await f.startLongToolTurn();
  /* An explicit next-turn fence and a Legatus relay keep their hold. */
  f.seatSend("next-turn", "After this turn", { turnId: null });
  await f.queue.drain();
  expect(f.child.userTexts()).not.toContain("After this turn");
  expect(f.receipt("next-turn")?.status).toBe("queued");
  expect(f.progress.get("next-turn")).toMatchObject({
    waitReason: "awaiting-turn",
    detail: "waits for running turn stage-turn to end: the sender asked for the next turn; an interrupt ends the turn sooner",
  });
  expect(f.child.interrupts()).toHaveLength(0);
});

test("a Legatus relay to a running Claude turn keeps its hold", async () => {
  const f = await fixture();
  await f.startLongToolTurn();
  f.seatSend("legatus-relay", "Relayed decision", { origin: { kind: "agent", role: "legatus", project: "legatus-project" } });
  await f.queue.drain();
  expect(f.child.userTexts()).not.toContain("Relayed decision");
  expect(f.progress.get("legatus-relay")).toMatchObject({
    waitReason: "awaiting-turn",
    detail: "waits for running turn stage-turn to end: a relayed message keeps its hold until the turn ends; an interrupt ends the turn sooner",
  });
});

test("an interrupt that finds no running turn settles at once with that reason and writes nothing", async () => {
  const f = await fixture();
  expect(await f.host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
  /* After a restart the journal still held the turn open without naming it
     while the host ran none, so the interrupt was admitted with no turn id
     (lane fix2, 2026-12-17). */
  f.journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
    conversationId, sessionKey: { engine: "claude", sessionId: f.host.identity.sessionId }, hostKind: "claude-broker",
    host: "hosted", turn: "running", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
  } });
  f.journal.executeOperation({ kind: "interrupt", operationId: "idle-interrupt", idempotencyKey: "idle-interrupt",
    conversationId, turnId: null });
  expect(f.receipt("idle-interrupt")).toMatchObject({ status: "pending", turnId: null });
  await f.queue.drain();
  await waitFor(() => f.receipt("idle-interrupt")?.status === "failed", "the idle interrupt receipt");
  expect(f.receipt("idle-interrupt")?.reason).toBe(NO_RUNNING_TURN_REASON);
  expect(f.child.interrupts()).toHaveLength(0);
});

/** Ends the long tool turn as the first claim of the next input begins. */
function endTurnDuringClaim(f: Awaited<ReturnType<typeof fixture>>): unknown[] {
  const fences: unknown[] = [];
  const queueDurable = f.ledger.queueDurable.bind(f.ledger);
  f.ledger.queueDurable = (session, entry, ...rest) => {
    fences.push(entry.expectedTurnId);
    if (fences.length === 1) f.child.emitJson({ type: "result", subtype: "success", is_error: false, session_id: session,
      uuid: "turn-result", result: "done" });
    return queueDurable(session, entry, ...rest);
  };
  return fences;
}

test.each([
  ["steer-or-queue", "sqlite"], ["interrupt-active", "sqlite"], ["steer-or-queue", "inactive-journal"],
] as const)("a turn that ends while a %s message is claimed (%s) leaves one frame and a live host", async (policy, store) => {
  const f = await fixture(store);
  const competitor = await f.openBroker();
  await f.startLongToolTurn();
  const fences = endTurnDuringClaim(f);
  f.seatSend("late", "Direction change", policy === "interrupt-active" ? { policy, origin: { kind: "operator" } } : {});
  const late = () => f.child.userTexts().filter(text => text === "Direction change").length;
  const drains: Promise<unknown>[] = [];
  await waitFor(() => { drains.push(f.queue.drain()); return late() > 0; }, "the retried write");
  /* The turn fence belongs to the attempt: the running turn first, then idle. */
  expect(fences).toEqual(["stage-turn", null]);
  const stored = (await f.openLedger().loadDurable(f.host.identity.sessionId)).find(row => row.entry.id === "late");
  expect(stored).toMatchObject({ entry: { expectedTurnId: null }, disposition: "turn-started", legacyDispatch: true, delivered: false });
  const entry = { id: "late", text: "Direction change", expectedTurnId: null };
  const restarted = store === "sqlite" ? await f.openBroker() : null;
  if (restarted) for (const broker of [competitor, restarted]) {
    expect(String(await broker.host.send(entry).catch(error => error))).toContain("input remains fenced");
    expect((await broker.host.health()).status).not.toBe("dead");
  }
  f.echo("late-user", "Direction change");
  await waitFor(() => f.receipt("late")?.status === "delivered", "the message to arrive");
  await Promise.all(drains);
  expect(await f.host.health()).toMatchObject({ status: "active", activeTurnRef: "late" });
  const successor = await f.openBroker();
  expect(await successor.host.send(entry)).toEqual({ outcome: "turn-started", turnId: "late" });
  expect([late(), ...[competitor, restarted, successor].map(broker => broker?.child.userTexts().length ?? 0)]).toEqual([1, 0, 0, 0]);
});
