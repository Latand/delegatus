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
const { operatorMessageDelivery } = await import("./operatorMessageDelivery");
const { StructuredDeliveryQueue } = await import("./structuredDeliveryQueue");
const { deliverHeldStructuredMessage, enqueueStructuredMessage } = await import("./structuredMessageDelivery");
const { recoverDeadStructuredConversation } = await import("./structuredRecovery");
const { DELIVERY_PHASE_HISTORY_LIMIT, deliveryProgressStore } = await import("./deliveryProgress");
const { FileClaudeDeliveryLedger } = await import("./claudeStreamBrokerHost");
const { cancelSendFailureNotice, pendingSendFailureNotices, readSendFailureNotice, recordSendFailureNotice, sweepSendFailureNotices } = await import("./sendFailureNotice");
const {
  OPERATOR_RESUME_LIMIT_MS,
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
function fixture(engine: "claude" | "codex" = "claude", sqliteMode: "off" | "sqlite" = "off") {
  const directory = fs.mkdtempSync(path.join(isolated, `case-${number += 1}-`));
  const registryPath = path.join(directory, "agent-registry.json");
  const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode });
  const priorJournal = process.env.LLV_RUNTIME_JOURNAL;
  process.env.LLV_RUNTIME_JOURNAL = path.join(directory, "runtime.sqlite");
  const journal = new RuntimeJournal(process.env.LLV_RUNTIME_JOURNAL, { structuredHosts: true });
  const launchProfile = emptyLaunchProfile({ cwd: directory });
  const member = (name: string) => {
    const transcriptPath = path.join(directory, `${name}.jsonl`);
    fs.writeFileSync(transcriptPath, "");
    registry.reconcileConversations([{ engine, path: transcriptPath, accountId: "fixture-account", launchProfile,
      turn: { state: "idle", source: "assistant", terminalAt: null }, observedAt: "2026-12-22T05:00:00.000Z" }]);
    const conversation = registry.conversationForPath(transcriptPath)!;
    const generationId = conversation.generations.at(-1)!.id;
    const publish = (host: "hosted" | "dead") => {
      registry.upsert({ key: { engine, sessionId: generationId }, artifactPath: transcriptPath, cwd: directory,
        accountId: "fixture-account", launchProfile, status: host === "dead" ? "dead" : "idle", host: null,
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
  const queue = (published = true, options: { deferTarget?: () => boolean; delivered?: () => void } = {}) =>
    new StructuredDeliveryQueue({
      deferTarget: options.deferTarget,
      progress: deliveryProgressStore(),
      effects: async (kinds, cursor) => journal.effectBatch(100, kinds, cursor),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      transition: async (id, status, details, guard) => {
        journal.transitionOperation(id, status, details, guard);
        if (status === "delivered") options.delivered?.();
      },
      settled: id => sendIsSettled(registry.readOnlySnapshot(), id),
    }, id => published && id === recipient.conversationId ? host : null);
  const drain = async (published = true) => {
    const pass = queue(published);
    try { await pass.drain(); } finally { pass.retire(); }
  };

  const text = "carry on from the last commit";
  /** The real send path and the real recovery; only the process start is the test's. */
  const send = (key: string, spawn: ResumeSpawn, operator = false) => enqueueStructuredMessage({
    path: recipient.transcriptPath, conversationId: recipient.conversationId, clientMessageId: key, text, hasImages: false,
    ...(operator ? { operationId: key, origin: { kind: "operator" as const }, policy: "interrupt-active" as const }
      : { origin: { kind: "agent" as const, role: "worker" as const, conversationId: sender.conversationId } }),
  }, {
    enabled: () => true, registry: () => registry, client: () => client,
    republish: async () => false, kick: () => {}, requestMigrationTick: () => {},
    recover: request => recoverDeadStructuredConversation(request, { registry, client, transportAvailable: () => true, park: () => null,
      resolveAccount: () => ({ engine, accountId: "fixture-account", kind: "legacy", home: directory, transcriptRoot: directory, env: { NODE_ENV: "test" } }),
      requestDeliveryDrain: () => {}, spawn }),
  });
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
  return { registry, registryPath, journal, client, recipient, sender, received, host, queue, drain, text, send, published, progress, ports,
    operationFor, notices, sweepNotices, receipt: (id: string) => sendReceiptFor(registry.readOnlySnapshot(), id),
    // The notice store is the state directory's, so no case may leave its own behind.
    close: () => {
      for (const row of pendingSendFailureNotices()) cancelSendFailureNotice(row.operationId);
      journal.close();
      registry.close();
      if (priorJournal === undefined) delete process.env.LLV_RUNTIME_JOURNAL;
      else process.env.LLV_RUNTIME_JOURNAL = priorJournal;
    } };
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

const minute = 60_000;
// Freeze admission on a known side of the process boundary, independent of
// the runner's calendar or how long the suite has already been running.
const boot = Math.floor(performance.timeOrigin);

for (const path of ["journal", "startup", "assigned"] as const) {
  for (const age of [14, 25]) {
    test(`restart age at first drain after ${age} minutes, via ${path}`, async () => {
      const active = fixture("codex", "sqlite");
      const { registry, recipient, client, progress, journal } = active;
      const { conversationId } = recipient;
      const id = `restart-${path}-${age}`;
      const admitted = path === "startup" ? boot + 1 : boot - minute;
      try {
        setSystemTime(admitted);
        recipient.publish("hosted");
        if (path === "assigned") {
          const { structuredContentDigest } = await import("./structuredContent");
          registry.holdDelivery(conversationId, active.text, id, "text", [],
            structuredContentDigest({ text: active.text, images: [] }),
            { operationId: id, kind: "send", origin: { kind: "operator" }, policy: "interrupt-active" });
        } else {
          expect(await active.send(id, async () => { throw new Error("already hosted"); }, true)).toMatchObject({ ok: true });
        }
        setSystemTime(admitted + age * minute);
        if (path === "startup") {
          const deferred = active.queue(true, { deferTarget: () => true });
          try { await deferred.drain(); } finally { deferred.retire(); }
          expect(progress.get(id)?.waitReason).toBe("startup");
        }
        if (age === 14) expect((await settleDueSends(active.ports)).settled).toEqual([]);
        if (path === "assigned") {
          const { drainHeldDeliveries } = await import("@/lib/accounts/migration/coordinator");
          if (age === 14) {
            await drainHeldDeliveries(conversationId, {
              deliver: async () => ({ outcome: "held", cause: "still registering" }),
            }, registry);
            expect(active.receipt(id)?.state).toBe("in-flight");
          }
          await drainHeldDeliveries(conversationId, {
            deliver: async input => await deliverHeldStructuredMessage({
              conversationId, path: input.path, deliveryId: input.delivery.id, clientMessageId: input.clientMessageId,
              text: input.delivery.text, command: input.delivery.command,
            }, { enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, progress }) ?? "held",
          }, registry);
        }
        await active.drain();
        await active.drain();
        expect(active.received).toEqual(age === 14 ? [active.text] : []);
        expect(await resolveSendReceipt(id, active.ports)).toMatchObject(age === 14
          ? { state: "delivered" } : { state: "failed", resend: "safe", duplicateRisk: false });
        if (age === 25) {
          if (path === "assigned") expect(journal.operationResult(id)).toBeNull();
          expect(await operatorMessageDelivery(registry, [{ operationId: id }])).toMatchObject([
            { state: "lost", proof: path === "assigned" ? "reservation-fence" : "journal-fence" },
          ]);
        }
      } finally { active.close(); }
    });
  }
}

for (const mode of ["written", "waiting", "ordinary"] as const) {
  test(`operator send during a 20-minute Claude tool call (${mode})`, async () => {
    const active = fixture();
    const id = `long-turn-${mode}`;
    const admitted = boot + 1;
    const boundary = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const queue = active.queue(true, { delivered: delivered.resolve });
    try {
      setSystemTime(admitted);
      if (mode === "ordinary") active.recipient.publish("hosted");
      const resume = heldResume(active);
      const sending = active.send(id, resume.spawn, true);
      if (mode !== "ordinary") await resume.started;
      resume.finish("publish");
      expect(await sending).toMatchObject({ ok: true });
      const idle = active.host.health.bind(active.host);
      const send = active.host.send.bind(active.host);
      Object.assign(active.host, { sendWaitsForRunningTurn: true, acceptsInputDuringTurn: mode === "written" });
      active.host.health = async () => ({ ...await idle(), status: "active", activeTurnRef: "ongoing" });
      active.host.send = async (...args) => {
        const receipt = await send(...args);
        await boundary.promise;
        return receipt;
      };
      for (let elapsed = 1; elapsed <= 20; elapsed++) {
        setSystemTime(admitted + elapsed * minute);
        await queue.drain();
        if (elapsed === 15 && mode === "written") expect((await settleDueSends(active.ports)).settled).toEqual([]);
        const receipt = await resolveSendReceipt(id, active.ports);
        if (mode === "waiting" && elapsed >= 15) {
          expect(receipt).toMatchObject({ state: "failed", resend: "safe" });
          break;
        }
        expect(receipt?.state).toBe("in-flight");
      }
      expect(active.received).toEqual(mode === "written" ? [active.text] : []);
      if (mode === "written") {
        expect(active.journal.operationResult(id)?.receipt.status).toBe("delivering");
        expect(await operatorMessageDelivery(active.registry, [{ operationId: id }])).toMatchObject([{ state: "accepted" }]);
      }
      boundary.resolve();
      active.host.health = idle;
      if (mode === "written") await delivered.promise;
      await queue.drain();
      expect(active.received).toEqual(mode === "waiting" ? [] : [active.text]);
      expect((await resolveSendReceipt(id, active.ports))?.state).toBe(mode === "waiting" ? "failed" : "delivered");
    } finally { boundary.resolve(); queue.retire(); active.close(); }
  });
}

for (const path of ["queue", "settlement"] as const) {
  test(`a competing handover wins the ${path} expiry fence`, async () => {
    const active = fixture();
    const id = `claim-race-${path}`;
    try {
      setSystemTime(boot + 1);
      const resume = heldResume(active);
      const sending = active.send(id, resume.spawn, true);
      await resume.started;
      resume.finish("publish");
      expect(await sending).toMatchObject({ ok: true });
      const transition = active.journal.transitionOperation.bind(active.journal);
      active.journal.transitionOperation = (...args) => {
        if (args[3]?.requirePristineAdmission) {
          transition(id, "delivering");
          active.progress.deadline(id, new Date(Date.now() + WINDOW_MS).toISOString(), "turn-boundary");
        }
        return transition(...args);
      };
      setSystemTime(boot + 1 + OPERATOR_RESUME_LIMIT_MS);
      if (path === "queue") await active.drain();
      else await resolveSendReceipt(id, active.ports);
      expect(active.received).toEqual([]);
      expect(active.journal.operationResult(id)?.receipt.status).toBe("delivering");
      transition(id, "delivered");
      expect(await resolveSendReceipt(id, active.ports)).toMatchObject({ state: "delivered" });
    } finally { active.close(); }
  });
}

test("an operator send survives the held drain during registration and reaches the resumed host once", async () => {
  const active = fixture("codex");
  const { registry, recipient, client, progress, journal } = active;
  const { conversationId, generationId, transcriptPath } = recipient;
  const clock = (time: string) => setSystemTime(Date.parse(`2026-12-25T${time}Z`));
  const operationId = "restart-registration";
  const resume = heldResume(active);
  try {
    clock("08:19:55.884");
    const sending = active.send(operationId, resume.spawn, true);
    await resume.started;
    expect(progress.get(operationId)?.waitReason).toBe("recovering-host");
    clock("08:19:58.910");
    journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: generationId }, hostKind: "codex-app-server",
      host: "registering", turn: "idle", provenance: "structured", artifactPath: transcriptPath } });
    const row = registry.openDeliveries(conversationId, ["assigned"])[0]!;
    const claimed = registry.beginDeliveryAttempt(row.id, generationId)!;
    let phase: string | undefined;
    const dispatch = client.command.bind(client);
    client.command = (...args) => {
      phase = progress.get(operationId)?.waitReason;
      return dispatch(...args);
    };
    const outcome = await deliverHeldStructuredMessage({
      conversationId, path: transcriptPath, deliveryId: row.id, clientMessageId: operationId,
      text: row.text, command: claimed.command,
    }, { enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, progress });
    const first = journal.operationResult(operationId)?.receipt.status;
    await active.drain(false);
    expect(active.received).toEqual([]);
    clock("08:20:00.340");
    const receipt = await resolveSendReceipt(operationId, active.ports);
    clock("08:20:13.593");
    resume.finish("publish");
    const result = await sending;
    await active.drain();
    await active.drain();
    expect(result).toMatchObject({ ok: true, operationId });
    expect({ phase, first, outcome, state: receipt?.state,
      attempts: registry.heldDeliveryById(row.id)?.attempts, received: active.received })
      .toMatchObject({ phase: "dispatching", first: "queued", outcome: "delivery-uncertain", state: "in-flight", attempts: 1, received: [active.text] });
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "delivered" });
  } finally { resume.finish("publish"); active.close(); }
});

test("registration only queues an untargeted operator send", () => {
  const active = fixture("codex");
  const { conversationId, generationId } = active.recipient;
  try {
    setSystemTime(ADMITTED);
    active.journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
      conversationId, sessionKey: { engine: "codex", sessionId: generationId }, hostKind: "codex-app-server",
      host: "recovering", turn: "idle", provenance: "structured" } });
    for (const id of ["agent", "targeted", "operator"]) {
      const result = active.journal.executeOperation({ conversationId, kind: "send", text: active.text,
        operationId: id, idempotencyKey: id, policy: "interrupt-active", ...(id === "targeted" ? { turnId: "previous" } : {}),
        origin: id === "agent" ? { kind: "agent", role: "worker", conversationId: active.sender.conversationId }
          : { kind: "operator" } });
      expect(result.receipt).toMatchObject(id === "operator" ? { status: "queued" } : { status: "rejected", reason: "no-claim" });
    }
  } finally { active.close(); }
});

test("a recent resume survives a change of progress phase before the launch is visible", async () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const { conversationId } = active.recipient;
    const { operationId } = active.registry.holdDelivery(conversationId, active.text, "publication-gap", "text", [], null,
      { operationId: "publication-gap", origin: { kind: "operator" }, policy: "interrupt-active" }).command;
    active.progress.note(operationId, conversationId, { waitReason: "recovering-host" });
    setSystemTime(ADMITTED + 2660);
    active.progress.note(operationId, conversationId, { waitReason: "dispatching" });
    setSystemTime(ADMITTED + 4090);
    expect(await resolveSendReceipt(operationId, active.ports)).toMatchObject({ state: "in-flight" });
  } finally { active.close(); }
});

for (const skew of [-1, 1]) {
  test(`the resumed operator send is checked at handover, ${skew} ms from the age limit`, async () => {
    const active = fixture("codex");
    const id = `handover-${skew}`;
    try {
      setSystemTime(ADMITTED);
      const resume = heldResume(active);
      const sending = active.send(id, resume.spawn, true);
      await resume.started;
      for (let turn = 0; turn <= DELIVERY_PHASE_HISTORY_LIMIT; turn++) {
        setSystemTime(ADMITTED + 1000 + turn);
        active.progress.note(id, active.recipient.conversationId, { waitReason: turn % 2 ? "checking" : "dispatching" });
      }
      setSystemTime(ADMITTED + OPERATOR_RESUME_LIMIT_MS - 2);
      expect(await resolveSendReceipt(id, active.ports)).toMatchObject({ state: "in-flight" });
      resume.finish("publish");
      expect(await sending).toMatchObject({ ok: true });
      setSystemTime(ADMITTED + OPERATOR_RESUME_LIMIT_MS + skew);
      await active.drain();
      await active.drain();
      expect(active.received).toEqual(skew < 0 ? [active.text] : []);
      expect(await resolveSendReceipt(id, active.ports)).toMatchObject(skew < 0
        ? { state: "delivered" } : { state: "failed", resend: "safe" });
    } finally { active.close(); }
  });
}

test("losing the confirmation read after a resumed host took the message cannot cause a second send", async () => {
  const active = fixture("codex");
  try {
    setSystemTime(ADMITTED);
    const resume = heldResume(active);
    const sending = active.send("lost-confirmation", resume.spawn, true);
    await resume.started;
    resume.finish("publish");
    expect(await sending).toMatchObject({ ok: true });
    const send = active.host.send.bind(active.host);
    active.host.send = async (...args) => {
      await send(...args);
      throw new Error("Codex app-server request timed out: thread/read");
    };
    await active.drain();
    await active.drain();
    expect(active.received).toEqual([active.text]);
    expect(active.journal.operationResult("lost-confirmation")?.receipt.status).toBe("uncertain");
  } finally { active.close(); }
});

test("a polling drain cannot exhaust delivery claims while the original request resumes the host", async () => {
  const { drainHeldDeliveries } = await import("@/lib/accounts/migration/coordinator");
  const { DELIVERY_ATTEMPT_LIMIT } = await import("@/lib/accounts/migration/contracts");
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const resume = heldResume(active);
    const sending = active.send("poll-resume", resume.spawn, true);
    await resume.started;
    let attempts = 0;
    for (let i = 0; i <= DELIVERY_ATTEMPT_LIMIT; i++) {
      await drainHeldDeliveries(active.recipient.conversationId, {
        deliver: async () => { attempts++; return "held"; },
      }, active.registry);
    }
    resume.finish("publish");
    expect(await sending).toMatchObject({ ok: true });
    await active.drain();
    expect(attempts).toBe(0);
    expect(active.received).toEqual([active.text]);
  } finally { active.close(); }
});

test("expiry while a resume is still running cannot be undone by publication", async () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const resume = heldResume(active);
    const sending = active.send("slow-restart", resume.spawn, true);
    await resume.started;
    setSystemTime(ADMITTED + OPERATOR_RESUME_LIMIT_MS + 1);
    expect(await resolveSendReceipt("slow-restart", active.ports)).toMatchObject({ state: "failed", resend: "safe" });
    resume.finish("publish");
    expect(await sending).toMatchObject({ ok: false });
    await active.drain();
    expect(active.journal.operationResult("slow-restart")).toBeNull();
    expect(active.received).toEqual([]);
  } finally { active.close(); }
});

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

test("a replacement process expires a reservation before taking its first claim", () => {
  const active = fixture("codex");
  try {
    const admitted = boot + 1;
    setSystemTime(admitted);
    active.recipient.publish("hosted");
    const id = "unclaimed-after-restart";
    const row = active.registry.holdDelivery(active.recipient.conversationId, active.text, id, "text", [], null,
      { operationId: id, origin: { kind: "operator" } });
    const child = spawnSync(process.execPath, ["--eval", `
      const { AgentRegistry } = await import(${moduleUrl("../agent/registry.ts")});
      const { drainHeldDeliveries } = await import(${moduleUrl("../accounts/migration/coordinator.ts")});
      const registry = new AgentRegistry(${JSON.stringify(active.registryPath)}, undefined, undefined, { sqliteMode: "off" });
      let dispatched = 0;
      await drainHeldDeliveries(${JSON.stringify(row.conversationId)}, {
        deliver: async () => { dispatched++; return "delivered"; },
      }, registry, { now: () => ${admitted + OPERATOR_RESUME_LIMIT_MS} });
      const row = registry.heldDeliveryById(${JSON.stringify(row.id)});
      console.log("OUTCOME", dispatched, row.state, row.attempts);
      registry.close();
    `], { encoding: "utf8", timeout: 30_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain("OUTCOME 0 failed 0");
  } finally { active.close(); }
});

test("upgrading and restarting with a weeks-old operator loss never reenqueues it or an uncertain send", () => {
  const active = fixture();
  try {
    setSystemTime(ADMITTED);
    const { registry, recipient, journal } = active;
    recipient.publish("hosted");
    for (const id of ["legacy-loss", "legacy-unknown"]) {
      const command = { operationId: id, origin: { kind: "operator" as const }, kind: "send" as const, policy: "interrupt-active" as const };
      const row = registry.holdDelivery(recipient.conversationId, active.text, id, "text", [], null, command);
      registry.beginDeliveryAttempt(row.id, recipient.generationId);
      journal.executeOperation({ ...command, conversationId: recipient.conversationId, idempotencyKey: id, text: active.text });
      if (id === "legacy-unknown") journal.transitionOperation(id, "delivering");
      journal.transitionOperation(id, "failed", { reason: SEND_LOST_REASON });
      registry.recordDeliveryOutcome(row.id, "failed", SEND_LOST_REASON, id === "legacy-loss" ? "lost" : "unverified");
    }
    const script = `
      Date.now = () => ${ADMITTED + 28 * 86400_000};
      const { AgentRegistry } = await import(${moduleUrl("../agent/registry.ts")});
      const { RuntimeJournal } = await import(${moduleUrl("../../runtime-host/journal.ts")});
      const { settleDueSends } = await import(${moduleUrl("./sendSettlement.ts")});
      const { drainHeldDeliveries } = await import(${moduleUrl("../accounts/migration/coordinator.ts")});
      const registry = new AgentRegistry(${JSON.stringify(active.registryPath)}, undefined, undefined, { sqliteMode: "off" });
      const journal = new RuntimeJournal(${JSON.stringify(path.join(path.dirname(active.registryPath), "runtime.sqlite"))}, { structuredHosts: true });
      await settleDueSends({ registry, client: null, now: () => ${ADMITTED + 28 * 86400_000} });
      let dispatched = 0;
      const deliver = async () => { dispatched++; return "delivered"; };
      await drainHeldDeliveries(${JSON.stringify(recipient.conversationId)}, { deliver, reconcileUncertain: deliver }, registry);
      // Retention can compact the old reservations. The journal must
      // still hold both failures and neither store may have work to run.
      const states = ["legacy-loss", "legacy-unknown"].map(id => journal.operationResult(id)?.receipt.status);
      const open = Object.values(registry.snapshot().heldDeliveries).filter(r => r.state !== "failed");
      console.log("OUTCOME", dispatched, journal.effectBatch().length, open.length, states.join(","));
      journal.close();
      registry.close();
    `;
    for (let restart = 0; restart < 2; restart++) {
      const child = spawnSync(process.execPath, ["--eval", script], { encoding: "utf8", timeout: 30_000 });
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toContain("OUTCOME 0 0 0 failed,failed");
    }
  } finally { active.close(); }
});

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
function restartedViewer(active: ReturnType<typeof fixture>): string[] {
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

for (const [sender, stop] of [
  ["agent", "retry"], ["operator", "exit"], ["agent", "expired"], ["operator", "cold"],
  ["operator", "lag"], ["agent", "missing"], ["operator", "direct exit"], ["agent", "late admission"],
  ["agent", "claimed"], ["agent", "journaled"],
] as const) {
  test(`restart with an orphaned seat and ${sender} sends (${stop})`, async () => {
    const { captureProcessIdentity } = await import("@/lib/processIdentity");
    const { ownFixtureTree, stopFixtureTree } = await import("@/lib/testing/fixtureProcess");
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
    const { drainHeldDeliveries } = await import("@/lib/accounts/migration/coordinator");
    const { structuredContentDigest } = await import("./structuredContent");
    const { createMigrationDeliveryPort } = await import("@/lib/accounts/migration/deliveryPort");
    const active = fixture("claude", "sqlite");
    const { registry, recipient, client, progress } = active;
    const { conversationId, generationId, transcriptPath } = recipient;
    const child = () => ownFixtureTree(spawnChild(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }));
    const engine = child();
    const viewer = child();
    const project = `seat-replay-${sender}-${stop.replaceAll(" ", "-")}`;
    const clock = (minutes: number) => setSystemTime(boot + 1 + minutes * minute);
    let refused = false;
    let resumed = 0;
    const recover = (request: Parameters<typeof recoverDeadStructuredConversation>[0]) =>
      recoverDeadStructuredConversation(request, {
        registry, client, transportAvailable: () => true, park: () => null, deliverCutNotice: async () => {},
        orphanStop: { graceMs: 200, deadlineMs: 3000, protectedPids: () => {
          if (refused && stop !== "expired") return new Set<number>();
          refused = true;
          return new Set([engine.pid!]);
        } },
        resolveAccount: () => ({ engine: "claude", accountId: "fixture-account", kind: "legacy",
          home: isolated, transcriptRoot: isolated, env: { NODE_ENV: "test" } }),
        spawn: async input => { resumed++; return active.published(input); },
      });
    const dependencies = {
      enabled: () => true, registry: () => registry, client: () => client, kick: () => {}, progress, recover,
      republish: async () => false, requestMigrationTick: () => {},
    };
    const port = createMigrationDeliveryPort({
      progress, structuredDelivery: request => deliverHeldStructuredMessage(request, dependencies),
    });
    const drain = () => drainHeldDeliveries(conversationId, port, registry, { orphanedDeliveryReason: () => "no host owns this conversation" });
    const send = (text: string) => {
      const id = `${project}-${text}`;
      registry.holdDelivery(conversationId, text, id, "text", [], structuredContentDigest({ text, images: [] }),
        { operationId: id, kind: "send", origin: sender === "operator" ? { kind: "operator" }
          : { kind: "agent", role: "worker", conversationId: active.sender.conversationId } });
      return id;
    };
    try {
      clock(0);
      beginOrchestratorSeatIntent({ project, clientRequestId: project, mandate: "coordinate work", mode: "existing" });
      completeOrchestratorSeatIntent({ project, clientRequestId: project, conversationId, path: transcriptPath });
      recipient.publish("hosted");
      const entry = registry.hostEntry({ engine: "claude", sessionId: generationId })!;
      registry.upsert({ ...entry, status: "live", claimOwner: `structured-host:${JSON.stringify(captureProcessIdentity(viewer.pid!))}`,
        structuredHost: { ...entry.structuredHost!, process: captureProcessIdentity(engine.pid!), activeTurnRef: stop === "lag" || stop === "missing" ? null : "open" } });
      const append = (message: object) => fs.appendFileSync(transcriptPath, JSON.stringify({
        type: "assistant", timestamp: new Date().toISOString(), message: { role: "assistant", model: "claude", ...message },
      }) + "\n");
      append({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "work", name: "Read", input: {} }] });
      await stopFixtureTree(viewer);
      active.journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
        conversationId, sessionKey: entry.key, hostKind: "claude-broker", host: "dead", turn: "idle",
        provenance: "structured", artifactPath: transcriptPath } });
      if (stop === "missing") {
        fs.writeFileSync(transcriptPath, "broken record\n");
        const id = send("unreadable");
        for (const t of [0, 2, 4, 6, 8, 10, 62, 124]) {
          clock(t);
          await settleDueSends(active.ports);
          await drain();
          if (t >= 10) expect(active.receipt(id)).toMatchObject({ state: "failed", reason: expect.stringContaining("cannot be read") });
        }
        expect(engine.exitCode).toBeNull();
        expect(engine.signalCode).toBeNull();
        expect(registry.openDeliveries(conversationId)).toHaveLength(0);
        expect(active.received).toEqual([]);
        return;
      }
      if (stop === "direct exit" || stop === "late admission") {
        const direct = async (text: string) => {
          const id = project + "-" + text;
          const result = await enqueueStructuredMessage({
            path: transcriptPath, conversationId, clientMessageId: id, operationId: id, text, hasImages: false,
            ...(sender === "operator" ? { origin: { kind: "operator" as const }, policy: "interrupt-active" as const }
              : { origin: { kind: "agent" as const, role: "worker" as const, conversationId: active.sender.conversationId },
                policy: "steer-or-queue" as const }),
          }, dependencies);
          expect(result).toMatchObject({ ok: true, outcome: "held" });
          const operation = result!.operationId!;
          expect(registry.openDeliveries(conversationId).find(row => row.command.operationId === operation)?.recoveryIntent)
            .toBe("reclaimed-host");
          return operation;
        };
        const first = await direct("first");
        if (stop === "late admission") await drain();
        clock(1);
        const second = await direct("second");
        append({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
        await stopFixtureTree(engine);
        recipient.publish("dead");
        clock(2);
        for (let pass = 0; pass < 5; pass++) { await drain(); await active.drain(); }
        expect(active.received).toEqual(["first", "second"]);
        for (const id of [first, second]) expect(await resolveSendReceipt(id, active.ports)).toMatchObject({ state: "delivered" });
        return;
      }
      if (stop === "cold") clock(-1);
      const first = send("first");
      if (stop === "cold") {
        clock(16);
        expect(progress.get(first)).toBeNull();
        await drain();
        expect(active.receipt(first)).toMatchObject({ state: "in-flight" });
        expect(progress.get(first)?.waitReason).toBe("awaiting-orchestrator");
        return;
      }
      await drain();
      clock(11);
      const second = send("second");
      await drain();
      expect(active.receipt(first)).toMatchObject({ state: "in-flight" });
      clock(16);
      await settleDueSends(active.ports);
      expect(active.receipt(first)).toMatchObject({ state: "in-flight" });
      // The operator case also loses a complete polling window.
      if (sender === "operator") clock(27);
      if (stop === "lag") append({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "fresh", name: "Read", input: {} }] });
      // A replacement process must reach the same verdict from the saved
      // admission and progress alone, before its first recovery pass.
      expect(progress.flush()).toBe(true);
      const successor = spawnSync(process.execPath, ["--eval", `
        const { AgentRegistry } = await import(${moduleUrl("../agent/registry.ts")});
        const { resolveSendReceipt } = await import(${moduleUrl("./sendSettlement.ts")});
        const registry = new AgentRegistry(${JSON.stringify(active.registryPath)}, undefined, undefined, { sqliteMode: "sqlite" });
        const receipt = await resolveSendReceipt(${JSON.stringify(first)}, { registry, client: null, now: () => ${Date.now()} });
        console.log("RECEIPT", receipt.state);
        registry.close();
      `], { encoding: "utf8", timeout: 30_000 });
      expect(successor.status, successor.stderr).toBe(0);
      expect(successor.stdout).toContain("RECEIPT in-flight");
      await settleDueSends(active.ports);
      await drain();
      expect(await resolveSendReceipt(first, active.ports)).toMatchObject({ state: "in-flight" });
      expect(active.received).toEqual([]);
      for (const id of [first, second]) expect(progress.get(id)?.waitReason).toBe("awaiting-orchestrator");
      if (sender === "operator") {
        expect(await operatorMessageDelivery(registry, [{ operationId: first }, { operationId: second }])).toMatchObject([
          { state: "accepted", wait: "awaiting-orchestrator" }, { state: "accepted", wait: "awaiting-orchestrator" },
        ]);
      }
      append({ stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] });
      await drain();
      expect(refused).toBe(true);
      expect(resumed).toBe(0);
      if (stop === "expired") {
        clock(18);
        await drain();
        expect(active.receipt(first)).toMatchObject({ state: "failed", reason: expect.stringContaining("could not be stopped") });
        expect(resumed).toBe(0);
        expect(active.received).toEqual([]);
        return;
      }
      if (stop === "claimed") {
        const row = registry.openDeliveries(conversationId).find(item => item.command.operationId === first)!;
        expect(registry.beginDeliveryAttempt(row.id, generationId)?.state).toBe("delivery-uncertain");
        expect(active.journal.operationResult(first)).toBeNull();
      }
      if (stop === "exit" || stop === "claimed" || stop === "journaled") {
        // The orphan exits before the next drain, leaving no owner or pending launch.
        await stopFixtureTree(engine);
        recipient.publish("dead");
      }
      clock(sender === "operator" ? 28 : 17);
      await drain();
      expect(resumed).toBe(1);
      if (stop === "claimed") expect(active.journal.operationResult(second)).toBeNull();
      if (stop === "journaled") {
        const row = registry.openDeliveries(conversationId).find(item => item.command.operationId === first)!;
        const claimed = registry.beginDeliveryAttempt(row.id, generationId)!;
        await port.deliver({ delivery: claimed, path: transcriptPath, clientMessageId: claimed.clientMessageId! });
        expect(active.journal.operationResult(first)?.receipt.status).toBe("queued");
        const read = client.operationStatus;
        client.operationStatus = async (id, options) => {
          const result = await read(id, options);
          return id === first && result
            ? { ...result, receipt: { ...result.receipt, idempotencyKey: "unrelated" } } : result;
        };
        try {
          await drain();
          expect(active.journal.operationResult(second)).toBeNull();
        } finally { client.operationStatus = read; }
        await drain();
        expect(active.journal.operationResult(second)).not.toBeNull();
      }
      for (let pass = 0; pass < 4; pass++) {
        await drain();
        await active.drain();
        for (const id of [first, second]) await resolveSendReceipt(id, active.ports);
      }
      expect(active.received).toEqual(["first", "second"]);
      for (const id of [first, second]) expect(active.receipt(id)).toMatchObject({ state: "delivered" });
    } finally {
      active.close();
      for (const proc of [viewer, engine]) if (proc.exitCode === null && proc.signalCode === null) await stopFixtureTree(proc);
    }
  });
}
