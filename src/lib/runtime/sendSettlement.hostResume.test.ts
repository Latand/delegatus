import { spawn as spawnChild, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";

/* A send that raises its own recipient, on the clock of the 2026-12-22
   incidents. Isolated registry, journal and state directory only. */
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "llv-send-resume-"));
const isolatedEnvironment = {
  HOME: path.join(isolated, "home"),
  XDG_CONFIG_HOME: path.join(isolated, "config"),
  LLV_STATE_DIR: path.join(isolated, "state"),
};
const ambientEnvironment = Object.fromEntries(Object.keys(isolatedEnvironment).map(name => [name, process.env[name]]));
for (const [name, directory] of Object.entries(isolatedEnvironment)) {
  fs.mkdirSync(directory, { recursive: true });
  process.env[name] = directory;
}

const { AgentRegistry } = await import("@/lib/agent/registry");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { RuntimeJournal } = await import("@/runtime-host/journal");
const { StructuredDeliveryQueue } = await import("./structuredDeliveryQueue");
const { enqueueStructuredMessage } = await import("./structuredMessageDelivery");
const { recoverDeadStructuredConversation } = await import("./structuredRecovery");
const { deliverHeldStructuredMessage } = await import("./structuredMessageDelivery");
const { drainHeldDeliveries } = await import("@/lib/accounts/migration/coordinator");
const { holdRestartCutRow, releaseRestartCutRow } = await import("./restartCutHold");
const { deliveryProgressStore, DeliveryProgressStore, deliveryProgressPath } = await import("./deliveryProgress");
const { FileClaudeDeliveryLedger } = await import("./claudeStreamBrokerHost");
const { cancelSendFailureNotice, pendingSendFailureNotices, readSendFailureNotice, recordSendFailureNotice, sweepSendFailureNotices } = await import("./sendFailureNotice");
const {
  SEND_LOST_REASON,
  resolveSendReceipt,
  sendIsSettled,
  sendReceiptFor,
  settleDueSends,
  settleEchoedSend,
} = await import("./sendSettlement");
type RuntimeHostClient = import("./client").RuntimeHostClient;
type EngineHost = import("./engineHost").EngineHost;
type RecoveryDependencies = NonNullable<Parameters<typeof recoverDeadStructuredConversation>[1]>;
type ResumeSpawn = NonNullable<RecoveryDependencies["spawn"]>;

/** Two sends recorded that day, UTC: accepted, called failed, written to the
    engine, echoed in the transcript. The verdict came 2.7 to 3.1 s after
    acceptance, and the echo 7 s after the verdict. */
const INCIDENTS = [
  { accepted: "06:07:52.700", verdict: "06:07:55.804", written: "06:08:00.681", echoed: "06:08:02.623" },
  { accepted: "06:08:08.848", verdict: "06:08:11.568", written: "06:08:16.924", echoed: "06:08:18.968" },
];
const at = (clock: string) => Date.parse(`2026-12-22T${clock}Z`);
const ADMITTED = at("06:07:52.700");
const FALSE_FAILURE = at("06:07:55.804");
const WINDOW_MS = 10 * 60_000;

afterEach(() => { setSystemTime(); });
afterAll(() => {
  deliveryProgressStore().close();
  for (const [name, value] of Object.entries(ambientEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(isolated, { recursive: true, force: true });
});

let number = 0;
/** One recipient whose host died with the restart, and one agent that writes to it. */
function fixture(engine: "claude" | "codex" = "claude") {
  const directory = fs.mkdtempSync(path.join(isolated, `case-${number += 1}-`));
  const registryPath = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const launchProfile = emptyLaunchProfile({ cwd: directory });
  const member = (name: string) => {
    const transcriptPath = path.join(directory, `${name}.jsonl`);
    fs.writeFileSync(transcriptPath, "");
    registry.reconcileConversations([{ engine, path: transcriptPath, accountId: "fixture-account", launchProfile,
      turn: { state: "idle", source: "assistant", terminalAt: null }, observedAt: "2026-12-22T05:00:00.000Z" }]);
    const conversation = registry.conversationForPath(transcriptPath)!;
    const generationId = conversation.generations.at(-1)!.id;
    /** `registering`: a resume has published the session, and its host has not
        claimed it yet. */
    const publish = (host: "hosted" | "dead" | "registering") => {
      registry.upsert({ key: { engine, sessionId: generationId }, artifactPath: transcriptPath, cwd: directory,
        accountId: "fixture-account", launchProfile, status: host === "dead" ? "dead" : host === "registering" ? "starting" : "idle", host: null,
        structuredHost: host === "dead" ? null : { kind: engine === "claude" ? "claude-broker" : "codex-app-server",
          endpoint: "fixture:host", process: null, eventCursor: 0, protocolVersion: "fixture", writerClaimEpoch: 0,
          activeTurnRef: null, pendingAttention: [], activeFlags: [] },
        claimEpoch: 0, claimOwner: null, pendingAction: null });
      journal.append({ scope: { type: "session", id: conversation.id }, kind: "session-status", payload: {
        conversationId: conversation.id, sessionKey: { engine, sessionId: generationId },
        hostKind: engine === "claude" ? "claude-broker" : "codex-app-server", host, turn: "idle",
        provenance: "structured", artifactPath: transcriptPath, capabilities: { steer: true, structuredAttention: true } } });
    };
    return { conversationId: conversation.id, generationId, transcriptPath, publish };
  };
  const recipient = member("recipient");
  const sender = member("sender");
  sender.publish("hosted");
  recipient.publish("dead");
  const client = {
    readSession: async (identity: Parameters<NonNullable<RuntimeHostClient["readSession"]>>[0]) => journal.readSession(identity),
    command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => journal.executeOperation(command),
    operationStatus: async (id: string, options?: { currentRetryLeaf?: boolean }) =>
      options?.currentRetryLeaf ? journal.currentRetryResult(id) : journal.operationResult(id),
    transitionOperation: async (...transition: Parameters<RuntimeHostClient["transitionOperation"]>) => {
      const [id, status, details, options] = transition;
      return journal.transitionOperation(id, status, details, options);
    },
  } as unknown as RuntimeHostClient;

  const received: string[] = [];
  const host = {
    attach: () => ({ async *[Symbol.asyncIterator]() {} }),
    send: async (entry: { id: string; text?: string }) => { received.push(entry.text ?? ""); return { outcome: "turn-started", turnId: `turn-${entry.id}` }; },
    interrupt: async () => {}, answer: async () => {}, release: async () => {},
    health: async () => ({ status: "idle", sessionKey: recipient.generationId, endpoint: "fixture:host", pid: 1, processStartIdentity: "1",
      eventCursor: 0, protocolVersion: "fixture", activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null }),
  } as unknown as EngineHost;
  /** One pass of the production queue over whatever the journal holds. */
  const drain = async () => {
    const queue = new StructuredDeliveryQueue({
      effects: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
      settled: id => sendIsSettled(registry.readOnlySnapshot(), id),
    }, id => id === recipient.conversationId ? host : null);
    try { await queue.drain(); } finally { queue.retire(); }
  };

  const text = "carry on from the last commit";
  const recovery = (spawn: ResumeSpawn): RecoveryDependencies => ({ registry, client, transportAvailable: () => true, park: () => null,
    resolveAccount: () => ({ engine, accountId: "fixture-account", kind: "legacy", home: directory, transcriptRoot: directory, env: { NODE_ENV: "test" } }),
    requestDeliveryDrain: () => {}, spawn });
  /** The real send path and the real recovery; only the process start is the test's. */
  const send = (key: string, spawn: ResumeSpawn, message = text) => enqueueStructuredMessage({
    path: recipient.transcriptPath, conversationId: recipient.conversationId, clientMessageId: key, text: message, hasImages: false,
    origin: { kind: "agent", role: "worker", conversationId: sender.conversationId },
  }, {
    enabled: () => true, registry: () => registry, client: () => client,
    republish: async () => false, kick: () => {}, requestMigrationTick: () => {},
    recover: request => recoverDeadStructuredConversation(request, recovery(spawn)),
  });
  /** One pass of the drain that owns sends the journal does not hold yet. */
  const drainHeld = (spawn: ResumeSpawn) => drainHeldDeliveries(recipient.conversationId, {
    deliver: async ({ delivery, path: deliveryPath, clientMessageId }) => await deliverHeldStructuredMessage({
      conversationId: recipient.conversationId, path: deliveryPath, deliveryId: delivery.id, clientMessageId, text: delivery.text, command: delivery.command,
    }, { enabled: () => true, registry: () => registry, client: () => client, republish: async () => false, kick: async () => {},
      recover: request => recoverDeadStructuredConversation(request, recovery(spawn)) }) ?? "delivery-uncertain",
  }, registry);
  /** The successor publishes, as the production spawn does before it answers. */
  const published = (input: Parameters<ResumeSpawn>[0]) => {
    recipient.publish("hosted");
    const { updatedAt: _, ...entry } = registry.hostEntry({ engine, sessionId: recipient.generationId })!;
    registry.completeSpawn(input.receipt.launchId, entry);
    return { ok: true, target: null, path: recipient.transcriptPath, launchId: input.receipt.launchId, conversationId: recipient.conversationId,
      launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" } as Awaited<ReturnType<ResumeSpawn>>;
  };

  const progress = deliveryProgressStore();
  const ports = { registry, client, progress };
  const operationFor = (key: string) =>
    Object.values(registry.snapshot().heldDeliveries).find(row => row.clientMessageId === key)?.command.operationId ?? null;
  const notices: string[] = [];
  const sweepNotices = (receipt = (id: string) => resolveSendReceipt(id, ports)) => sweepSendFailureNotices({ registry, assertActive: () => {}, receipt,
    recipient: () => ({ kind: "deliver", conversationId: sender.conversationId, path: sender.transcriptPath }),
    deliver: async request => { notices.push(request.text); return { ok: true }; } });
  return { registry, registryPath, journal, client, recipient, sender, received, drain, drainHeld, text, send, published, progress, ports,
    operationFor, notices, sweepNotices, receipt: (id: string) => sendReceiptFor(registry.readOnlySnapshot(), id),
    // The notice store is the state directory's, so no case may leave its own behind.
    close: () => { for (const row of pendingSendFailureNotices()) cancelSendFailureNotice(row.operationId); journal.close(); registry.close(); } };
}

/** A resume held open by the test: `started` says the spawn was reached. */
function heldResume(active: ReturnType<typeof fixture>) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<"publish" | Error>();
  const spawn: ResumeSpawn = async input => {
    started.resolve();
    const outcome = await gate.promise;
    if (outcome === "publish") return active.published(input);
    active.registry.failSpawn(input.receipt.launchId, outcome.message);
    throw outcome;
  };
  return { started: started.promise, finish: gate.resolve, spawn };
}

for (const incident of INCIDENTS) {
  test(`the ${incident.accepted} incident: a send whose host is being resumed is never called failed, and arrives once`, async () => {
    const active = fixture();
    try {
      setSystemTime(at(incident.accepted));
      const key = `incident-${incident.accepted}`;
      const resume = heldResume(active);
      const sending = active.send(key, resume.spawn);
      await resume.started;
      const operationId = active.operationFor(key)!;

      /* The settlement sweep and a receipt read, while the host is coming up. */
      setSystemTime(at(incident.verdict));
      const deadlines: Array<string | null> = [];
      expect((await settleDueSends({ ...active.ports, onDeadline: (_id, _conversation, deadline) => deadlines.push(deadline?.deadlineAt ?? null) })).settled).toEqual([]);
      expect(deadlines).toEqual([new Date(at(incident.accepted) + WINDOW_MS).toISOString()]);
      expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight", resend: null });
      expect(readSendFailureNotice(operationId)).toBeNull();

      resume.finish("publish");
      expect(await sending).toMatchObject({ ok: true, operationId });
      setSystemTime(at(incident.written));
      await active.drain();
      setSystemTime(at(incident.echoed));
      active.progress.timing(operationId, { engineEchoAt: new Date().toISOString() });
      expect(await settleEchoedSend(operationId, { ...active.ports, delaysMs: [0] })).not.toMatchObject({ state: "failed" });
      expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "delivered", resend: "not-needed" });
      expect(active.progress.get(operationId)?.terminal?.state).not.toBe("failed");
      expect(readSendFailureNotice(operationId)).toBeNull();
      await active.sweepNotices();
      await active.drain();
      expect(active.received).toEqual([active.text]);
      expect(active.notices).toEqual([]);
    } finally { active.close(); }
  });
}

test("a resume that outlives the window ends the send without calling a resend safe, and never dispatches it afterwards", async () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const resume = heldResume(active);
    const sending = active.send("outlived", resume.spawn);
    await resume.started;
    const operationId = active.operationFor("outlived")!;

    setSystemTime(ADMITTED + WINDOW_MS + 1);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "failed", duplicateRisk: true, resend: "verify-first" });
    expect(readSendFailureNotice(operationId)).toMatchObject({ state: "pending", resend: "verify-first" });

    resume.finish("publish");
    expect(await sending).toMatchObject({ ok: false, outcome: "failed" });
    await active.drain();
    expect(active.received).toEqual([]);
    expect(active.journal.operationResult(operationId)).toBeNull();
    expect(active.receipt(operationId)).toMatchObject({ state: "failed", resend: "verify-first" });
    await active.sweepNotices();
    expect(active.notices).toHaveLength(1);
    expect(active.notices[0]).not.toContain("A new send is safe.");
  } finally { active.close(); }
});

test("a recipient that is dead with no resume under way is answered on the first look", async () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const held = active.registry.holdDelivery(active.recipient.conversationId, active.text, "no-resume");
    active.progress.note(held.command.operationId, active.recipient.conversationId, { waitReason: "awaiting-host" });
    setSystemTime(ADMITTED + 1_000);
    expect((await settleDueSends(active.ports)).settled)
      .toEqual([{ operationId: held.command.operationId, state: "failed", duplicateRisk: false }]);
    expect(active.receipt(held.command.operationId)).toMatchObject({ state: "failed", resend: "safe" });
    expect(active.received).toEqual([]);
  } finally { active.close(); }
});

test("a resume that fails ends the wait at once, and nothing dispatches the send afterwards", async () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const resume = heldResume(active);
    const sending = active.send("resume-fails", resume.spawn);
    await resume.started;
    const operationId = active.operationFor("resume-fails")!;
    setSystemTime(FALSE_FAILURE);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight" });

    resume.finish(new Error("fixture host exited during start"));
    expect(await sending).toMatchObject({ ok: false, operationId });
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "failed", resend: "safe" });
    active.recipient.publish("hosted");
    await active.drain();
    expect(active.received).toEqual([]);
    await active.sweepNotices();
    expect(active.notices).toHaveLength(1);
  } finally { active.close(); }
});

test("a send whose first progress record is not written yet is not settled in that gap", async () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const { operationId } = active.registry.holdDelivery(active.recipient.conversationId, active.text, "first-note").command;
    setSystemTime(ADMITTED + 62);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight" });
    setSystemTime(ADMITTED + 5_000);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "failed", resend: "safe" });
  } finally { active.close(); }
});

test("a resume note left behind by a crash holds the answer for a minute, not for the window", async () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const { operationId } = active.registry.holdDelivery(active.recipient.conversationId, active.text, "stale-note").command;
    active.progress.note(operationId, active.recipient.conversationId, { waitReason: "recovering-host" });
    setSystemTime(ADMITTED + 59_000);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight" });
    setSystemTime(ADMITTED + 60_000);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "failed", resend: "safe" });
  } finally { active.close(); }
});

const moduleUrl = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);

test("a resume another process is running holds the answer, and that process dying releases it", async () => {
  const active = fixture();
  const { registry, recipient } = active;
  const held = registry.holdDelivery(recipient.conversationId, active.text, "other-process");
  active.progress.note(held.command.operationId, recipient.conversationId, { waitReason: "awaiting-host" });
  const child = spawnChild(process.execPath, ["--eval", `
    const { AgentRegistry } = await import(${moduleUrl("../agent/registry.ts")});
    const { recoverDeadStructuredConversation } = await import(${moduleUrl("./structuredRecovery.ts")});
    const registry = new AgentRegistry(${JSON.stringify(active.registryPath)}, undefined, undefined, { sqliteMode: "off" });
    const home = ${JSON.stringify(path.dirname(active.registryPath))};
    setInterval(() => {}, 1000);
    await recoverDeadStructuredConversation({ path: ${JSON.stringify(recipient.transcriptPath)}, conversationId: ${JSON.stringify(recipient.conversationId)} }, {
      registry, transportAvailable: () => true, park: () => null, requestDeliveryDrain: () => {},
      client: { readSession: async () => null },
      resolveAccount: () => ({ engine: "claude", accountId: "fixture-account", kind: "legacy", home, transcriptRoot: home, env: { NODE_ENV: "test" } }),
      spawn: async () => { console.log("resuming"); return new Promise(() => {}); },
    });
  `], { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  try {
    let errors = "";
    child.stderr.on("data", chunk => { errors += chunk; });
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    await Promise.race([new Promise<void>(resolve => child.stdout.on("data", chunk => { if (String(chunk).includes("resuming")) resolve(); })),
      exited.then(() => { throw new Error(`the resuming process ended early: ${errors}`); })]);
    expect((await settleDueSends(active.ports)).settled).toEqual([]);
    expect(active.receipt(held.command.operationId)).toMatchObject({ state: "in-flight" });
    child.kill("SIGKILL");
    await exited;
    expect((await settleDueSends(active.ports)).settled)
      .toEqual([{ operationId: held.command.operationId, state: "failed", duplicateRisk: false }]);
  } finally { child.kill("SIGKILL"); active.close(); }
});

/** A send its sender is about to hear about: ended in the record and in the
    journal, with its progress record still open. */
function endedSend(active: ReturnType<typeof fixture>, key: string, ending: "lost" | "unverified") {
  const { registry, journal, recipient, sender, text, progress } = active;
  recipient.publish("hosted");
  const operationId = `op_${key}`;
  const held = registry.holdDelivery(recipient.conversationId, text, key, "text", [], null,
    { operationId, kind: "send", policy: "queue", origin: { kind: "agent", role: "worker", conversationId: sender.conversationId } });
  registry.beginDeliveryAttempt(held.id, recipient.generationId);
  journal.executeOperation({ kind: "send", operationId, conversationId: recipient.conversationId, idempotencyKey: key, text, policy: "queue" });
  progress.note(operationId, recipient.conversationId, { waitReason: "checking" });
  journal.transitionOperation(operationId, "delivering");
  const reason = ending === "lost" ? SEND_LOST_REASON : "the host did not confirm this send";
  journal.transitionOperation(operationId, "uncertain", { reason });
  registry.recordDeliveryOutcome(held.id, "failed", reason, ending);
  return operationId;
}

for (const ending of ["lost", "unverified"] as const) {
  test(`an echo that arrives before the notice went out cancels it and corrects the ${ending} receipt`, async () => {
    const active = fixture();
    try {
      const operationId = endedSend(active, `late-echo-${ending}`, ending);
      recordSendFailureNotice(active.registry, operationId, ending === "lost" ? "failed" : "uncertain", active.receipt(operationId)!.reason);
      active.progress.settle(operationId, ending === "lost" ? "failed" : "uncertain", active.receipt(operationId)!.reason);
      expect(readSendFailureNotice(operationId)).toMatchObject({ state: "pending", resend: ending === "lost" ? "safe" : "verify-first" });

      const ledger = new FileClaudeDeliveryLedger();
      ledger.recordQueued(active.recipient.generationId, { id: operationId, text: active.text }, "turn-started");
      expect(ledger.confirmDelivered(active.recipient.generationId, operationId, `echo-${ending}`)).toBe("accepted");
      active.progress.timing(operationId, { engineEchoAt: new Date().toISOString() });
      expect(await settleEchoedSend(operationId, { ...active.ports, delaysMs: [0] })).toMatchObject({ state: "delivered", resend: "not-needed" });
      expect(active.receipt(operationId)).toMatchObject({ state: "delivered" });
      if (ending === "unverified") expect(active.progress.get(operationId)?.terminal).toMatchObject({ state: "delivered" });
      expect(readSendFailureNotice(operationId)).toMatchObject({ state: "cancelled" });
      await active.sweepNotices();
      expect(active.notices).toEqual([]);
      expect(active.received).toEqual([]);
    } finally { active.close(); }
  });
}

test("an echo without any other evidence still cancels the notice and leaves the ending as it is", async () => {
  const active = fixture();
  try {
    const operationId = endedSend(active, "echo-alone", "lost");
    recordSendFailureNotice(active.registry, operationId, "failed", SEND_LOST_REASON);
    expect(await settleEchoedSend(operationId, { ...active.ports, delaysMs: [0] })).toMatchObject({ state: "failed" });
    expect(readSendFailureNotice(operationId)).toMatchObject({ state: "cancelled" });
  } finally { active.close(); }
});

test("an echo that lands while the notice is being prepared stops it", async () => {
  const active = fixture();
  try {
    const operationId = endedSend(active, "echo-mid-sweep", "lost");
    recordSendFailureNotice(active.registry, operationId, "failed", SEND_LOST_REASON);
    await active.sweepNotices(async id => {
      const receipt = active.receipt(id);
      active.progress.timing(id, { engineEchoAt: new Date().toISOString() });
      return receipt;
    });
    expect(active.notices).toEqual([]);
    expect(readSendFailureNotice(operationId)).toMatchObject({ state: "cancelled" });
  } finally { active.close(); }
});

test("a safe notice waiting to go out is corrected when a repeat under the same key ended without proof", async () => {
  const active = fixture();
  try {
    active.recipient.publish("hosted");
    const { registry, recipient, sender, text } = active;
    const command = { operationId: "op_repeated", kind: "send" as const, policy: "queue" as const,
      origin: { kind: "agent" as const, role: "worker", conversationId: sender.conversationId } };
    const held = registry.holdDelivery(recipient.conversationId, text, "repeated", "text", [], null, command);
    registry.recordDeliveryOutcome(held.id, "failed", SEND_LOST_REASON, "lost");
    recordSendFailureNotice(registry, "op_repeated", "failed", SEND_LOST_REASON);
    registry.holdDelivery(recipient.conversationId, text, "repeated", "text", [], null, command);
    await active.sweepNotices(async id => active.receipt(id));
    expect(active.notices).toEqual([]);

    registry.beginDeliveryAttempt(held.id, recipient.generationId);
    registry.recordDeliveryOutcome(held.id, "failed", "the host did not confirm this send", "unverified");
    await active.sweepNotices(async id => active.receipt(id));
    expect(active.notices).toHaveLength(1);
    expect(active.notices[0]).not.toContain("A new send is safe.");
    expect(readSendFailureNotice("op_repeated")).toMatchObject({ resend: "verify-first" });
  } finally { active.close(); }
});

/** A Viewer that starts over the same files: it mirrors the endings it finds,
    then runs two notice passes. Answers the texts it admitted to the sender. */
function restartedViewer(active: ReturnType<typeof fixture>, drain = false): string[] {
  active.progress.flush();
  const child = spawnSync(process.execPath, ["--eval", `
    const { AgentRegistry } = await import(${moduleUrl("../agent/registry.ts")});
    const { deliveryProgressStore } = await import(${moduleUrl("./deliveryProgress.ts")});
    const { mirrorSettledReceiptsAsync, resolveSendReceipt } = await import(${moduleUrl("./sendSettlement.ts")});
    const { sweepSendFailureNotices } = await import(${moduleUrl("./sendFailureNotice.ts")});
    const registry = new AgentRegistry(${JSON.stringify(active.registryPath)}, undefined, undefined, { sqliteMode: "off" });
    const progress = deliveryProgressStore();
    await mirrorSettledReceiptsAsync(registry, progress, Date.now(), () => {}, performance.now() + 30000);
    const sender = ${JSON.stringify({ conversationId: active.sender.conversationId, path: active.sender.transcriptPath })};
    const admitted = [];
    if (${drain}) {
      const { RuntimeJournal } = await import(${moduleUrl("../../runtime-host/journal.ts")});
      const { deliverHeldStructuredMessage } = await import(${moduleUrl("./structuredMessageDelivery.ts")});
      const { drainHeldDeliveries } = await import(${moduleUrl("../accounts/migration/coordinator.ts")});
      const journal = new RuntimeJournal(${JSON.stringify(path.join(path.dirname(active.registryPath), "runtime.sqlite"))}, { structuredHosts: true });
      const client = {
        readSession: async identity => journal.readSession(identity),
        command: async command => journal.executeOperation(command),
        operationStatus: async id => journal.operationResult(id),
      };
      await drainHeldDeliveries(${JSON.stringify(active.recipient.conversationId)}, {
        deliver: async ({delivery, path, clientMessageId}) => deliverHeldStructuredMessage({
          conversationId: delivery.conversationId, path, clientMessageId, deliveryId: delivery.id,
          command: delivery.command, text: delivery.text,
        }, { enabled: () => true, registry: () => registry, client: () => client, kick: () => {},
          recover: async () => { throw new Error("unexpected resume"); } }),
      }, registry);
      journal.close();
    }
    for (let pass = 0; pass < 2; pass += 1) await sweepSendFailureNotices({ registry, assertActive: () => {},
      receipt: id => resolveSendReceipt(id, { registry, client: null, progress }),
      recipient: () => ({ kind: "deliver", ...sender }),
      deliver: async request => {
        registry.holdDelivery(sender.conversationId, request.text, request.clientMessageId);
        admitted.push(request.text);
        return { ok: true };
      } });
    progress.close();
    registry.close();
    console.log("ADMITTED " + JSON.stringify(admitted));
  `], { cwd: process.cwd(), env: process.env, encoding: "utf8", timeout: 30_000 });
  const line = child.stdout.split("\n").find(entry => entry.startsWith("ADMITTED "));
  if (child.status !== 0 || !line) throw new Error(`the restarted process failed: ${child.stderr}`);
  return JSON.parse(line.slice("ADMITTED ".length));
}

test("a restart between the settlement and its notice still tells the sender, once", () => {
  const active = fixture();
  try {
    const operationId = endedSend(active, "restart-silent", "lost");
    expect(readSendFailureNotice(operationId)).toBeNull();
    const first = restartedViewer(active);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain(operationId);
    expect(restartedViewer(active)).toEqual([]);
  } finally { active.close(); }
});

for (const written of [false, true]) {
  test(`a restart sends no notice for a message the engine echoed before it, with the notice ${written ? "already written" : "not yet written"}`, () => {
    const active = fixture();
    try {
      const operationId = endedSend(active, `restart-echoed-${written}`, "lost");
      if (written) recordSendFailureNotice(active.registry, operationId, "failed", SEND_LOST_REASON);
      active.progress.timing(operationId, { engineEchoAt: new Date().toISOString() });
      expect(restartedViewer(active)).toEqual([]);
      expect(readSendFailureNotice(operationId)).toMatchObject({ state: "cancelled" });
    } finally { active.close(); }
  });
}

/* The Viewer restarted, and startup has not decided yet whether it cut the
   recipient's turn. */
test("a message to an agent whose restart evidence is undecided outlives every deadline, says why it waits, and goes out once after the release", async () => {
  const active = fixture();
  const hostKey = `claude:${active.recipient.generationId}`;
  let resumes = 0;
  const spawn: ResumeSpawn = async input => { resumes += 1; return active.published(input); };
  try {
    setSystemTime(ADMITTED);
    holdRestartCutRow(hostKey);
    const sent = await active.send("restart-check", spawn);
    expect(sent).toMatchObject({ ok: true, outcome: "held" });
    const operationId = active.operationFor("restart-check")!;
    expect(active.progress.get(operationId)).toMatchObject({ waitReason: "restart-check", terminal: null });

    /* 4 and 37 seconds are when the messages of 2026-12-22 were called failed. */
    for (const elapsed of [4_000, 37_000, WINDOW_MS + 1, 3 * WINDOW_MS]) {
      setSystemTime(ADMITTED + elapsed);
      expect((await settleDueSends(active.ports)).settled).toEqual([]);
      expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight", resend: null });
      await active.drainHeld(spawn);
      expect(active.progress.get(operationId)).toMatchObject({ waitReason: "restart-check", terminal: null });
    }
    expect(resumes).toBe(0);
    expect(readSendFailureNotice(operationId)).toBeNull();

    releaseRestartCutRow(hostKey);
    expect((await settleDueSends(active.ports)).settled).toEqual([]);
    await active.drainHeld(spawn);
    await active.drainHeld(spawn);
    await active.drain();
    expect(resumes).toBe(1);
    expect(active.received).toEqual([active.text]);
    expect(await resolveSendReceipt(operationId, active.ports)).not.toMatchObject({ state: "failed" });
  } finally { releaseRestartCutRow(hostKey); active.close(); }
});

test("a reader outside the serving process goes by the recorded wait, and a wait nobody renews ends", async () => {
  const active = fixture();
  const hostKey = `claude:${active.recipient.generationId}`;
  const spawn: ResumeSpawn = async () => { throw new Error("no resume may start"); };
  try {
    setSystemTime(ADMITTED);
    holdRestartCutRow(hostKey);
    await active.send("other-process", spawn);
    const operationId = active.operationFor("other-process")!;
    /* The hold lives in the Viewer; this reader never sees it. */
    releaseRestartCutRow(hostKey);
    setSystemTime(ADMITTED + 37_000);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight" });
    setSystemTime(ADMITTED + 5 * 60_000);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "failed" });
  } finally { releaseRestartCutRow(hostKey); active.close(); }
});

test("an ordinary startup wait keeps its deadline, though the restart check is stored under the same reason", async () => {
  const active = fixture();
  const hostKey = `claude:${active.recipient.generationId}`;
  const spawn: ResumeSpawn = async () => { throw new Error("no resume may start"); };
  try {
    setSystemTime(ADMITTED);
    holdRestartCutRow(hostKey);
    await active.send("ordinary-startup", spawn);
    const operationId = active.operationFor("ordinary-startup")!;
    releaseRestartCutRow(hostKey);
    setSystemTime(ADMITTED + WINDOW_MS + 1);
    active.progress.note(operationId, active.recipient.conversationId, { waitReason: "restart-check", detail: "still asking" });
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight" });
    active.progress.note(operationId, active.recipient.conversationId, { waitReason: "startup" });
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "failed" });
  } finally { releaseRestartCutRow(hostKey); active.close(); }
});

test("an explicit cut-off ends a message that waits for the restart check", async () => {
  const active = fixture();
  const hostKey = `claude:${active.recipient.generationId}`;
  try {
    setSystemTime(ADMITTED);
    holdRestartCutRow(hostKey);
    await active.send("cut-off", async () => { throw new Error("no resume may start"); });
    const operationId = active.operationFor("cut-off")!;
    setSystemTime(ADMITTED + 5_000);
    expect(await resolveSendReceipt(operationId, { ...active.ports, absoluteDeadline: Date.now() })).toMatchObject({ state: "failed" });
  } finally { releaseRestartCutRow(hostKey); active.close(); }
});

/* 2026-12-22, 13:38:51Z and 13:39:59Z: the recipient's resume had published
   its session and not its host, and the journal refused both sends. */
test("a send to a host that is still registering waits for it and is delivered once, without a second send", async () => {
  const active = fixture();
  const spawn: ResumeSpawn = async () => { throw new Error("the running resume is not repeated"); };
  try {
    setSystemTime(ADMITTED);
    active.recipient.publish("registering");
    expect(await active.send("registering", spawn)).toMatchObject({ ok: true, outcome: "held" });
    const operationId = active.operationFor("registering")!;
    expect(active.journal.operationResult(operationId)).toBeNull();
    expect(active.progress.get(operationId)).toMatchObject({ waitReason: "recovering-host", terminal: null });

    await active.drainHeld(spawn);
    expect(active.journal.operationResult(operationId)).toBeNull();
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight" });

    active.recipient.publish("hosted");
    await active.drainHeld(spawn);
    await active.drainHeld(spawn);
    await active.drain();
    expect(active.received).toEqual([active.text]);
    expect(await resolveSendReceipt(operationId, active.ports)).not.toMatchObject({ state: "failed" });
  } finally { active.close(); }
});

test("a message already waiting in the drain is not spent on a host that is still registering", async () => {
  const active = fixture();
  const hostKey = `claude:${active.recipient.generationId}`;
  const spawn: ResumeSpawn = async () => { throw new Error("the running resume is not repeated"); };
  try {
    setSystemTime(ADMITTED);
    holdRestartCutRow(hostKey);
    await active.send("drained", spawn);
    releaseRestartCutRow(hostKey);
    active.recipient.publish("registering");
    await active.drainHeld(spawn);
    const operationId = active.operationFor("drained")!;
    expect(active.journal.operationResult(operationId)).toBeNull();
    expect(active.registry.snapshot().heldDeliveries).not.toEqual({});
    active.recipient.publish("hosted");
    await active.drainHeld(spawn);
    await active.drain();
    expect(active.received).toEqual([active.text]);
  } finally { releaseRestartCutRow(hostKey); active.close(); }
});

function sweepWithDeadlines(active: ReturnType<typeof fixture>, progress = active.progress) {
  return settleDueSends({ ...active.ports, progress,
    onDeadline: (id, _, deadline) => progress.deadline(id, deadline?.deadlineAt ?? null, deadline?.policy ?? null) });
}

test("deadline writes cannot renew an abandoned restart observation across store reopen", async () => {
  const active = fixture();
  const hostKey = `claude:${active.recipient.generationId}`;
  let reopened: InstanceType<typeof DeliveryProgressStore> | undefined;
  try {
    setSystemTime(ADMITTED);
    holdRestartCutRow(hostKey);
    await active.send("abandoned", async () => { throw new Error("unexpected resume"); });
    const id = active.operationFor("abandoned")!;
    releaseRestartCutRow(hostKey);
    const settled = [];
    for (let pass = 1; pass <= 80; pass++) {
      setSystemTime(ADMITTED + pass * 15_000);
      if (pass === 6) {
        expect(active.progress.flush()).toBe(true);
        reopened = new DeliveryProgressStore(deliveryProgressPath());
        expect(reopened.get(id)?.waitReason).toBe("restart-check");
      }
      settled.push(...(await sweepWithDeadlines(active, reopened)).settled);
    }
    expect(settled).toMatchObject([{ operationId: id, state: "failed" }]);
    expect(active.receipt(id)?.state).toBe("failed");
  } finally { reopened?.close(); releaseRestartCutRow(hostKey); active.close(); }
});

for (const wait of ["restart-check", "registration"]) {
  test(`two messages survive repeated ${wait} drains and restart in order`, async () => {
    const active = fixture();
    const hostKey = `claude:${active.recipient.generationId}`;
    let launches = 0;
    const spawn: ResumeSpawn = async input => { launches++; return active.published(input); };
    try {
      setSystemTime(ADMITTED);
      if (wait === "registration") active.recipient.publish("registering");
      else holdRestartCutRow(hostKey);
      for (const [index, key] of ["first", "second"].entries()) {
        setSystemTime(ADMITTED + 100 * index);
        expect(await active.send(key, spawn, key)).toMatchObject({ ok: true, outcome: "held" });
      }
      const first = active.operationFor("first")!;
      const before = active.progress.get(first)!.attempt;
      for (let pass = 1; pass <= 13; pass++) {
        setSystemTime(ADMITTED + pass * 5_000);
        await active.drainHeld(spawn);
      }
      expect(active.progress.get(first)?.attempt).toBe(before);
      const reservations = Object.values(active.registry.snapshot().heldDeliveries);
      expect(reservations.find(item => item.command.operationId === first)?.attempts).toBe(0);
      for (const key of ["first", "second"]) {
        const id = active.operationFor(key)!;
        expect(active.journal.operationResult(id)).toBeNull();
        expect(active.receipt(id)?.state).toBe("in-flight");
        expect(readSendFailureNotice(id)).toBeNull();
      }
      expect(restartedViewer(active)).toEqual([]);
      releaseRestartCutRow(hostKey);
      active.recipient.publish("hosted");
      expect(restartedViewer(active, true)).toEqual([]);
      expect(active.journal.operationResult(active.operationFor("first")!)?.receipt.status).toBe("queued");
      for (let pass = 0; pass < 3; pass++) { await active.drainHeld(spawn); await active.drain(); }
      expect(active.received).toEqual(["first", "second"]);
      expect(launches).toBe(0);
      expect(restartedViewer(active)).toEqual([]);
    } finally { releaseRestartCutRow(hostKey); active.close(); }
  }, 30_000);
}

for (const expire of [false, true]) {
  test(`registration after a long hold ${expire ? "expires at" : "can deliver inside"} the renewed window`, async () => {
    const active = fixture();
    const hostKey = `claude:${active.recipient.generationId}`;
    const spawn: ResumeSpawn = async () => { throw new Error("unexpected resume"); };
    try {
      setSystemTime(ADMITTED);
      holdRestartCutRow(hostKey);
      await active.send("long-hold", spawn);
      const id = active.operationFor("long-hold")!;
      const release = ADMITTED + WINDOW_MS + 1;
      setSystemTime(release);
      await active.drainHeld(spawn);
      expect((await sweepWithDeadlines(active)).settled).toEqual([]);
      expect(active.progress.get(id)?.deadlineAt).toBe(new Date(release + WINDOW_MS).toISOString());
      releaseRestartCutRow(hostKey);
      active.recipient.publish("registering");
      await active.drainHeld(spawn);
      expect(active.receipt(id)?.state).toBe("in-flight");
      setSystemTime(release + WINDOW_MS - (expire ? 0 : 1));
      await active.drainHeld(spawn);
      expect(active.receipt(id)?.state).toBe(expire ? "failed" : "in-flight");
      active.recipient.publish("hosted");
      await active.drainHeld(spawn);
      await active.drain();
      expect(active.received).toEqual(expire ? [] : [active.text]);
    } finally { releaseRestartCutRow(hostKey); active.close(); }
  });
}

for (const route of ["direct", "held"]) {
  test(`registration at journal admission preserves one ${route} send`, async () => {
    const active = fixture();
    const spawn: ResumeSpawn = async () => { throw new Error("unexpected resume"); };
    try {
      setSystemTime(ADMITTED);
      if (route === "held") {
        active.recipient.publish("registering");
        expect(await active.send("racing", spawn)).toMatchObject({ ok: true, outcome: "held" });
      }
      active.recipient.publish("hosted");
      const forward = active.client.command;
      active.client.command = async (...args) => {
        active.recipient.publish("registering");
        return forward(...args);
      };
      if (route === "held") await active.drainHeld(spawn);
      else expect(await active.send("racing", spawn)).toMatchObject({ ok: true });
      const id = active.operationFor("racing")!;
      expect(active.journal.operationResult(id)?.receipt.status).toBe("queued");
      expect(readSendFailureNotice(id)).toBeNull();
      active.recipient.publish("hosted");
      await active.drainHeld(spawn);
      await active.drain();
      await active.drain();
      expect(active.received).toEqual([active.text]);
      expect(active.journal.operationResult(id)?.receipt.status).toBe("delivered");
    } finally { active.close(); }
  });
}

test("a lost journal reply during registration never refunds the uncertain claim", async () => {
  const active = fixture();
  const spawn: ResumeSpawn = async () => { throw new Error("unexpected resume"); };
  try {
    setSystemTime(ADMITTED);
    active.recipient.publish("hosted");
    const forward = active.client.command;
    let admissions = 0;
    active.client.command = async (...args) => {
      active.recipient.publish("registering");
      admissions++;
      await forward(...args);
      throw new Error("reply lost");
    };
    expect(await active.send("lost-reply", spawn)).toMatchObject({ transportUncertain: true });
    const id = active.operationFor("lost-reply")!;
    expect(active.journal.operationResult(id)?.receipt.status).toBe("queued");
    await drainHeldDeliveries(active.recipient.conversationId, {
      deliver: async () => { throw new Error("already claimed"); },
      reconcileUncertain: async ({ delivery, path, clientMessageId }) => await deliverHeldStructuredMessage({
        conversationId: delivery.conversationId, path, clientMessageId, deliveryId: delivery.id, reconcileUncertain: true,
        command: delivery.command, text: delivery.text,
      }, { enabled: () => true, registry: () => active.registry, client: () => active.client }) ?? "delivery-uncertain",
    }, active.registry);
    expect(Object.values(active.registry.snapshot().heldDeliveries)).toMatchObject([{ state: "delivery-uncertain", attempts: 1 }]);
    active.recipient.publish("hosted");
    await active.drainHeld(spawn);
    await active.drain();
    await active.drain();
    expect(admissions).toBe(1);
    expect(active.received).toEqual([active.text]);
  } finally { active.close(); }
});
