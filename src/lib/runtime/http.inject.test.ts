import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";

import { NextRequest, NextResponse } from "next/server";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry } from "@/lib/agent/registry";
import { RuntimeJournal } from "@/runtime-host/journal";

import type { RuntimeHostClient } from "./client";
import { FakeEngineHost, createFakeDeliveryLedger, type FakeDeliveryLedger } from "./fixtures/fakeEngineHost";
import { admissionInFlight, handleRuntimeAdmissionQuery, handleRuntimeOperationQuery, handleRuntimeCommand, type RuntimeHttpDependencies } from "./http";
import { resolveSendReceipt } from "./sendSettlement";
import { StructuredDeliveryQueue } from "./structuredDeliveryQueue";
import { setStructuredDeliveryKick } from "./structuredDeliverySignal";
import { enqueueStructuredMessage } from "./structuredMessageDelivery";

/**
 * The WHOLE chain for a native injection (#1560): the route the composer posts
 * to, the durable admission behind it, a real `RuntimeJournal`, the delivery
 * queue, and the engine boundary.
 *
 * This file exists because every layer of this feature passed its own tests
 * while the chain between them did not run once. Each layer's suite supplies
 * its own edges; only this one can catch a command that one layer builds and
 * the next refuses — which is exactly what happened: enqueue stamped an
 * `interrupt-active` policy onto every operation it forwarded, and the parser
 * refuses a policy on an injection, so every "Add to context" died at the
 * journal with `thread/inject_items` never called.
 */

const directories: string[] = [];
function scratch(name: string): string {
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), `llv-inject-http-${name}-`));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  while (directories.length) fs.rmSync(directories.pop()!, { recursive: true, force: true });
});

function request(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://127.0.0.1/api/runtime/inject", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ turnId: null, ...body }),
  });
}

interface Chain {
  dependencies: RuntimeHttpDependencies;
  registry: AgentRegistry;
  ledger: FakeDeliveryLedger;
  journal: RuntimeJournal;
  host: FakeEngineHost;
  conversationId: `conversation_${string}`;
  drain(): Promise<void>;
}

function chain(name: string, options: { activeTurnRef?: string | null; inject?: boolean } = {}): Chain {
  const directory = scratch(name);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const conversation = registry.ensureConversation("codex", path.join(directory, "recipient.jsonl"), "default");
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true, now: () => 1_800_000_000_000 });
  const activeTurnRef = options.activeTurnRef ?? null;
  journal.append({
    scope: { type: "session", id: conversation.id },
    kind: "session-status",
    payload: {
      conversationId: conversation.id,
      sessionKey: { engine: "codex", sessionId: "recipient-thread" },
      hostKind: "codex-app-server",
      host: "hosted",
      writerClaim: "owner:1",
      turn: activeTurnRef ? "running" : "idle",
      provenance: "structured",
      capabilities: { steer: true, structuredAttention: true, inject: options.inject ?? true },
      activeTurnId: activeTurnRef,
    },
  });
  const ledger = createFakeDeliveryLedger();
  const host = new FakeEngineHost(ledger, {
    status: activeTurnRef ? "active" : "idle",
    sessionKey: "recipient-thread",
    endpoint: "fake:inject",
    pid: 1,
    processStartIdentity: "fake:1",
    eventCursor: 0,
    protocolVersion: "0.154.0",
    activeTurnRef,
    pendingAttention: [],
    activeFlags: ["native-inject"],
    account: null,
  });
  const client = {
    snapshot: async () => journal.snapshot(),
    readSession: async (identity) => journal.readSession(identity),
    append: async (event: Parameters<RuntimeHostClient["append"]>[0]) => journal.append(event),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => journal.executeOperation(command),
    operationStatus: async (operationId: string) => journal.operationResult(operationId),
    effectBatch: async (kinds?: readonly string[], afterEventSeq?: number) => journal.effectBatch(100, kinds, afterEventSeq),
    transitionOperation: async (...args: Parameters<RuntimeHostClient["transitionOperation"]>) => journal.transitionOperation(...args),
  } as RuntimeHostClient;
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds, afterEventSeq) => journal.effectBatch(100, kinds, afterEventSeq),
    transition: async (id, status, details) => { journal.transitionOperation(id, status, details); },
    status: async (id) => journal.operationResult(id)?.receipt ?? null,
    settled: () => false,
    hostClaim: () => "owner:1",
    injectionBinding: () => ({ threadId: "recipient-thread", accountId: null, writerClaim: "owner:1" }),
  }, () => host);
  return {
    ledger,
    journal,
    host,
    registry,
    conversationId: conversation.id,
    drain: () => queue.drain().then(() => {}),
    dependencies: {
      enabled: () => true,
      client: () => client,
      structuredEnabled: () => true,
      registry: () => registry,
      enqueue: enqueueStructuredMessage,
      kick: () => {},
      injectionAck: async (conversationId, operationId) => queue.drainFreshAdmission(conversationId, operationId),
    } as RuntimeHttpDependencies,
  };
}

test("an injection posted to the route reaches the engine as an injection", async () => {
  const link = chain("idle");
  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "read the migration notes too",
    idempotencyKey: "inject-e2e-idle",
  }), "inject", link.dependencies);

  /* ACCEPTED. A 503 here is the whole defect this file was written for: the
     command enqueue builds must be one the journal will admit. */
  expect(response.status).toBe(200);
  const body = await response.json() as { operationId: string; receipt?: { kind: string; status: string } };
  expect(body.receipt).toBeDefined();
  expect(body.receipt!.kind).toBe("inject");
  expect(["delivering", "delivered"]).toContain(body.receipt!.status);

  await link.drain();

  /* AND IT ARRIVED AS AN INJECTION. Not as a send, which would have started a
     turn, and not as a steer. */
  expect(link.ledger.injections).toHaveLength(1);
  expect(link.ledger.injections[0]).toMatchObject({
    text: "read the migration notes too",
    threadId: "recipient-thread",
  });
  expect(link.ledger.writes).toEqual([]);
  expect(link.journal.operationResult(body.operationId)?.receipt.status).toBe("delivered");
  link.journal.close();
});

test("a held registry claim and an unreadable same-key status never return injection success", async () => {
  const link = chain("inject-claim-held");
  link.registry.beginDeliveryAttemptOffLoop = async () => ({ acquired: false });
  const body = {
    conversationId: link.conversationId,
    text: "keep this synthetic injection pending",
    idempotencyKey: "inject-claim-held-key",
  };
  const first = await handleRuntimeCommand(request(body), "inject", link.dependencies);
  expect(first.status).toBe(503);
  expect(await first.json()).toMatchObject({ delivery: "uncertain", error: expect.stringContaining("writer acknowledgement") });

  const client = link.dependencies.client!();
  if (!client) throw new Error("synthetic runtime client is unavailable");
  link.dependencies.client = () => ({
    ...client,
    operationStatus: async () => { throw new Error("synthetic unreadable journal status"); },
  } as RuntimeHostClient);
  const replay = await handleRuntimeCommand(request(body), "inject", link.dependencies);
  expect(replay.status).toBe(503);
  expect(await replay.json()).toMatchObject({ delivery: "uncertain", error: expect.stringContaining("writer acknowledgement") });
  expect(link.ledger.injections).toEqual([]);
  link.journal.close();
});

test("a missing delivery controller cannot acknowledge a queued injection", async () => {
  const link = chain("inject-no-controller");
  setStructuredDeliveryKick(null);
  link.dependencies.injectionAck = undefined;
  try {
    const response = await handleRuntimeCommand(request({
      conversationId: link.conversationId,
      text: "stay open until a writer exists",
      idempotencyKey: "inject-no-controller-key",
    }), "inject", link.dependencies);
    expect(response.status).toBe(409);
    const body = await response.json() as { operationId: string; error: string };
    expect(body.error).toEqual(expect.any(String));
    const receipt = link.journal.operationResult(body.operationId);
    expect(receipt?.receipt.status).toBe("failed");
    expect(link.ledger.injections).toEqual([]);
  } finally {
    setStructuredDeliveryKick(null);
    link.journal.close();
  }
});

test("the composer route waits for the operation-scoped writer acknowledgement", async () => {
  const link = chain("inject-ack-wait");
  let releaseAck!: () => void;
  let writerEntered!: () => void;
  const entered = new Promise<void>(resolve => { writerEntered = resolve; });
  const heldAck = new Promise<void>(resolve => { releaseAck = resolve; });
  const originalInject = link.host.inject.bind(link.host);
  link.host.inject = async request => {
    writerEntered();
    await heldAck;
    return originalInject(request);
  };
  let responseReady = false;
  const pending = handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "wait for writer decision",
    idempotencyKey: "inject-ack-wait-key",
  }), "inject", link.dependencies).then(response => { responseReady = true; return response; });
  await entered;
  expect(responseReady).toBe(false);
  releaseAck();
  const response = await pending;
  expect(response.status).toBe(200);
  expect(link.ledger.injections).toHaveLength(1);
  link.journal.close();
});

test("an injection posted while a turn is running joins it without interrupting", async () => {
  const link = chain("active", { activeTurnRef: "turn-live" });
  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "one more constraint",
    idempotencyKey: "inject-e2e-active", turnId: "turn-live",
  }), "inject", link.dependencies);

  expect(response.status).toBe(200);
  const body = await response.json() as { operationId: string };
  await link.drain();

  expect(link.ledger.injections).toHaveLength(1);
  /* The running turn was never written to as a message. */
  expect(link.ledger.writes).toEqual([]);
  const receipt = link.journal.operationResult(body.operationId)?.receipt;
  expect(receipt?.status).toBe("delivered");
  expect(receipt?.turnId).toBe("turn-live");
  link.journal.close();
});

for (const conflict of ["turn", "operation", "key"] as const) {
  test(`an incompatible ${conflict} in a context readback stays uncertain on intake and replay`, async () => {
    const link = chain(`conflict-${conflict}`, { activeTurnRef: "turn-live" });
    const client = link.dependencies.client()!;
    const body = { conversationId: link.conversationId, text: "same input",
      idempotencyKey: "context-readback-key", operationId: "context-readback-operator", turnId: "turn-live" };
    let original = "";
    link.dependencies.client = () => ({
      ...client,
      operationStatus: async (id: string) => {
        const result = await client.operationStatus(id);
        if (!result) return null;
        original = id;
        const mismatch = conflict === "operation" ? { operationId: "another-operation" }
          : conflict === "turn" ? { turnId: "turn-b" } : { idempotencyKey: "another-key" };
        return { ...result, receipt: { ...result.receipt, status: "delivered" as const, ...mismatch } };
      },
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await handleRuntimeCommand(request(body), "inject", link.dependencies);
        expect(original).toBeTruthy();
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ delivery: "uncertain", operationId: original });
      }
      for (const available of [true, false]) {
        const answer = await handleRuntimeOperationQuery(original, {
          rolledBack: () => false, client: () => available ? link.dependencies.client() : null,
          settle: (id, reader) => resolveSendReceipt(id, { registry: link.registry, client: reader }),
        });
        expect(answer.status).toBe(503);
        expect(await answer.json()).toMatchObject({ operationId: original, delivery: "uncertain" });
      }
      expect(link.ledger.injections).toHaveLength(1);
      expect(link.ledger.writes).toEqual([]);
    } finally { link.journal.close(); }
  });
}

test("a file attachment rides the injection as a path in the text", async () => {
  const link = chain("files");
  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "use the attached spec",
    idempotencyKey: "inject-e2e-files",
    files: [{ name: "spec.md", base64: Buffer.from("# spec\n").toString("base64") }],
  }), "inject", link.dependencies);

  expect(response.status).toBe(200);
  await link.drain();

  expect(link.ledger.injections).toHaveLength(1);
  /* The route writes the bytes to the conversation inbox and names the path in
     the text, so a document reaches the thread without any engine image
     capability — exactly as it does on a send. */
  expect(link.ledger.injections[0]!.text).toContain("spec.md");
  expect(link.ledger.injections[0]!.text).toContain("use the attached spec");
  link.journal.close();
});

test("an image payload is refused by the route before any durable admission", async () => {
  const link = chain("images");
  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "look at this",
    idempotencyKey: "inject-e2e-images",
    images: [{ base64: Buffer.from("not-really-a-png").toString("base64"), mime: "image/png" }],
  }), "inject", link.dependencies);

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: expect.stringContaining("cannot carry images") });
  await link.drain();
  expect(link.ledger.injections).toEqual([]);
  expect(link.ledger.writes).toEqual([]);
  link.journal.close();
});

test("a host without the capability is refused at admission, with no engine write", async () => {
  const link = chain("uncapable", { inject: false });
  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "nowhere to go",
    idempotencyKey: "inject-e2e-uncapable",
  }), "inject", link.dependencies);

  expect(response.status).toBeGreaterThanOrEqual(400);
  await link.drain();
  expect(link.ledger.injections).toEqual([]);
  expect(link.ledger.writes).toEqual([]);
  link.journal.close();
});

test("replaying the same key returns the first operation and injects once", async () => {
  const link = chain("replay");
  const body = {
    conversationId: link.conversationId,
    text: "exactly once",
    idempotencyKey: "inject-e2e-replay",
  };
  const first = await handleRuntimeCommand(request(body), "inject", link.dependencies);
  const second = await handleRuntimeCommand(request(body), "inject", link.dependencies);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  const firstBody = await first.json() as { operationId: string };
  const secondBody = await second.json() as { operationId: string };
  expect(secondBody.operationId).toBe(firstBody.operationId);

  await link.drain();
  expect(link.ledger.injections).toHaveLength(1);
  link.journal.close();
});

/**
 * A conversation with a PERSISTED structured owner but no live runtime client.
 *
 * That combination is what reaches `holdDuringRuntimeSynchronization`'s
 * reservation-creating path — the one whose reservations only the migration
 * coordinator drains, against a successor generation.
 */
function ownedButUnreachable(name: string) {
  const directory = scratch(name);
  const sessionId = "dddddddd-dddd-0ddd-0ddd-dddddddddddd";
  const artifactPath = path.join(directory, `${sessionId}.jsonl`);
  const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
  const launchProfile = emptyLaunchProfile({ cwd: directory });
  registry.reconcileConversations([{
    engine: "codex",
    path: artifactPath,
    accountId: "account-one",
    launchProfile,
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-09-11T12:00:00.000Z",
  }]);
  const conversation = registry.conversationForPath(artifactPath)!;
  registry.upsert({
    key: { engine: "codex", sessionId },
    artifactPath,
    cwd: directory,
    accountId: "account-one",
    launchProfile,
    status: "idle",
    host: null,
    structuredHost: {
      kind: "codex-app-server",
      endpoint: "fake:inject-unreachable",
      process: null,
      eventCursor: 0,
      protocolVersion: "0.154.0",
      writerClaimEpoch: 0,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    },
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  return {
    registry,
    conversationId: conversation.id,
    dependencies: {
      enabled: () => true,
      /* THE CONDITION: the runtime host socket is unavailable at admission. */
      client: () => null,
      structuredEnabled: () => true,
      registry: () => registry,
      enqueue: enqueueStructuredMessage,
      kick: () => {},
    } as RuntimeHttpDependencies,
  };
}

test("an ordinary send IS held when the runtime host is unreachable", async () => {
  /* The control for the test below: this fixture really does reach the hold,
     so the injection's refusal there is a refusal and not a fixture that never
     got that far. */
  const link = ownedButUnreachable("held-send");
  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "a message that may wait for the successor",
    idempotencyKey: "send-unreachable",
  }), "send", link.dependencies);

  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ held: true });
  const held = Object.values(link.registry.readOnlySnapshot().heldDeliveries);
  expect(held.map((delivery) => delivery.command?.kind)).toEqual(["send"]);
});

test("an injection is REFUSED where a send is held, so nothing can replay it into a successor", async () => {
  /* Held reservations are drained only by the migration coordinator, against
     the SUCCESSOR generation — a different thread. A message belongs there; an
     injection's whole meaning is the thread it was aimed at, so it is refused
     before any reservation exists rather than replayed elsewhere or dropped. */
  const link = ownedButUnreachable("refused-inject");
  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "context for this thread only",
    idempotencyKey: "inject-unreachable",
  }), "inject", link.dependencies);

  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(await response.json()).toMatchObject({
    error: expect.stringContaining("cannot be held"),
    delivery: "refused",
  });
  expect(Object.values(link.registry.readOnlySnapshot().heldDeliveries)).toEqual([]);
});

test("an injection is refused rather than held when the runtime host is unreachable", async () => {
  /* The other way into a held reservation (#1560). With no runtime client the
     admission falls to the synchronization hold, whose reservations are drained
     only by the migration coordinator — against the SUCCESSOR generation, which
     is a different thread. An injection replayed there would write the
     operator's context into a thread they never aimed at, so it is refused
     before any reservation exists. A SEND takes the hold as it always has. */
  const link = chain("unreachable");
  const withoutClient = { ...link.dependencies, client: () => null } as RuntimeHttpDependencies;

  const response = await handleRuntimeCommand(request({
    conversationId: link.conversationId,
    text: "context for this thread only",
    idempotencyKey: "inject-e2e-unreachable",
  }), "inject", withoutClient);

  expect(response.status).toBeGreaterThanOrEqual(400);
  /* THE INVARIANT, whichever refusal fires first: no reservation carrying
     `kind: "inject"` exists, so the migration coordinator has nothing to replay
     into a successor thread. */
  const held = Object.values(link.registry.readOnlySnapshot().heldDeliveries);
  expect(held.filter((delivery) => delivery.command?.kind === "inject")).toEqual([]);
  await link.drain();
  expect(link.ledger.injections).toEqual([]);
  expect(link.ledger.writes).toEqual([]);
  link.journal.close();
});


test("a lost injection response is resolved through its original admission key without reinjecting", async () => {
  const link = chain("lookup");
  const key = "inject-lost-response";
  const lookup = () => handleRuntimeAdmissionQuery(new NextRequest(
    `http://127.0.0.1/api/runtime/send?conversationId=${link.conversationId}&clientMessageId=${key}`,
    { headers: { host: "127.0.0.1" } },
  ), {
    enabled: () => true,
    registry: () => link.registry,
    sendInFlight: admissionInFlight,
    query: async operationId => NextResponse.json(link.journal.operationResult(operationId)),
  });
  expect(await (await lookup()).json()).toMatchObject({ outcome: "not-executed" });
  let duringAdmission: unknown;
  const enqueue = link.dependencies.enqueue!;
  // The production route's claim must cover injection admission as well as send.
  await handleRuntimeCommand(request({ conversationId: link.conversationId, text: "read these notes", idempotencyKey: key }), "inject", {
    ...link.dependencies,
    enqueue: async (...args) => {
      duringAdmission = await (await lookup()).json();
      return enqueue(...args);
    },
  });
  expect(duringAdmission).toMatchObject({ outcome: "unknown" });
  expect(await (await lookup()).json()).toMatchObject({ outcome: "admitted", receipt: { kind: "inject", idempotencyKey: key } });
  await link.drain();
  expect(await (await lookup()).json()).toMatchObject({ outcome: "admitted", receipt: { kind: "inject", status: "delivered" } });
  expect(link.ledger.injections).toHaveLength(1);
});

test("a lookup while the first POST waits on its session read answers unknown, then admitted after one write", async () => {
  const link = chain("blocked-session-read", { activeTurnRef: "turn-a" });
  const key = "inject-blocked-read";
  const client = link.dependencies.client()!;
  let reads = 0;
  let readStarted!: () => void;
  const started = new Promise<void>(resolve => { readStarted = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const lookup = () => handleRuntimeAdmissionQuery(new NextRequest(
    `http://127.0.0.1/api/runtime/send?conversationId=${link.conversationId}&clientMessageId=${key}`,
    { headers: { host: "127.0.0.1" } },
  ), {
    enabled: () => true,
    registry: () => link.registry,
    sendInFlight: admissionInFlight,
    query: async operationId => NextResponse.json(link.journal.operationResult(operationId)),
  });
  const blocked = {
    ...link.dependencies,
    client: () => ({ ...client, readSession: async (identity: Parameters<NonNullable<typeof client.readSession>>[0]) => {
      if (++reads === 1) { readStarted(); await gate; }
      return client.readSession!(identity);
    } }),
  } as RuntimeHttpDependencies;
  try {
    const post = handleRuntimeCommand(request({ conversationId: link.conversationId, turnId: "turn-a",
      text: "context for the running turn", idempotencyKey: key }), "inject", blocked);
    await started;
    expect(await (await lookup()).json()).toMatchObject({ outcome: "unknown" });
    expect(link.ledger.injections).toEqual([]);
    release();
    const response = await post;
    expect(response.status).toBe(200);
    expect(admissionInFlight(link.conversationId, key)).toBe(false);
    expect(await (await lookup()).json()).toMatchObject({ outcome: "admitted" });
    await link.drain();
    expect(link.ledger.injections).toHaveLength(1);
  } finally { release(); link.journal.close(); }
});

test.each([null, "turn-b"])("ordinary send keeps its idle fence when a dead host returns with %s", async active => {
  const link = chain("recover-idle", { activeTurnRef: active });
  const client = link.dependencies.client()!;
  let recoveries = 0;
  try {
    const deps = {
      ...link.dependencies,
      client: () => ({ ...client, readSession: async identity => {
        const session = await client.readSession!(identity);
        return session && !recoveries
          ? { ...session, host: "dead" as const, turn: "idle" as const, activeTurnId: null } : session;
      } }),
      enqueue: (input, ports) => enqueueStructuredMessage(input, { ...ports, recover: async () => {
        recoveries++;
        return { target: null, path: "", conversationId: link.conversationId, spawned: true };
      } }),
    } satisfies RuntimeHttpDependencies;
    const context = await handleRuntimeCommand(request({ conversationId: link.conversationId,
      idempotencyKey: "dead-context", text: "context" }), "inject", deps);
    expect(context.status).toBe(409);
    expect(recoveries).toBe(0);
    expect(link.registry.pendingDeliveries(link.conversationId)).toHaveLength(0);
    const send = await handleRuntimeCommand(request({ conversationId: link.conversationId,
      idempotencyKey: "recover-idle", policy: "idle-only", turnId: null, text: "ordinary message" }), "send", deps);
    expect(recoveries).toBe(1);
    expect(send.status).toBe(active ? 409 : 202);
    await link.drain();
    expect(link.ledger.injections).toEqual([]);
    expect(link.ledger.writes).toHaveLength(active ? 0 : 1);
  } finally { link.journal.close(); }
});

test("no reservation or host action for absent and changed Codex click targets", async () => {
  const link = chain("wrong-target", { activeTurnRef: "turn-b" });
  try {
    for (const [index, body] of [
      { turnId: undefined }, { turnId: "turn-a" }, { turnId: null },
      { policy: "steer-if-active", turnId: undefined }, { policy: "steer-if-active", turnId: "turn-a" },
      { policy: "idle-only", turnId: null }, { policy: "replace-turn", turnId: "turn-a" },
    ].entries()) {
      const response = await handleRuntimeCommand(request({ ...body, conversationId: link.conversationId,
        idempotencyKey: `target-${index}`, text: "additional input" }), "policy" in body ? "send" : "inject", link.dependencies);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ delivery: "refused" });
    }
    expect(Object.keys(link.registry.readOnlySnapshot().heldDeliveries)).toEqual([]);
    expect(link.journal.effectBatch(100)).toEqual([]);
    expect(link.ledger.injections).toEqual([]);
    expect(link.ledger.writes).toEqual([]);
  } finally { link.journal.close(); }
});
