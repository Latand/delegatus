import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AgentRegistry } from "@/lib/agent/registry";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import { initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { startComposerPayloadRuntime, type ComposerPayloadRuntime } from "@/lib/runtime/fixtures/composerPayloadRuntime";
import { UnixRuntimeHostClient, type RuntimeHostClient } from "@/lib/runtime/client";
import { deliverHeldStructuredMessage, enqueueStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";
import { lookupOriginalSend, resolveSendReceipt } from "@/lib/runtime/sendSettlement";
import { deliverConversationMessage } from "@/lib/delivery";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorRevocations, readOrchestratorSeatFile, readOrchestratorSeatFileOrNull } from "./seats";
import { writeStoredSeatRecord } from "./seatStoreFixture";
import { currentSeat, reconcileSeatChannel, seatChannelRecord, seatDeliveryDisposition, seatRecipientVerdictAsync, withdrawRuntimeWake, SEND_SEAT_REVOKED_REASON, type SeatChannelPorts } from "./seatChannel";
import { boardReportMessageId } from "./boardReportRun";
import { deputyNoteKey } from "./deputySweep";
import { bridgeDirectiveId } from "@/lib/bridge/directive";
import { spawnNoticeMessageId } from "@/lib/spawnNotice/sweep";
import { legatusSend, sender as legatusSender } from "./legatusSeatMessage.fixture";
import { queueLegatusMessage, pendingSeatAgenda, seatAgendaAuthorized, agendaVersionFor, legatusSeatOperationId } from "@/lib/monitor/seatAgenda";
import { bindLegatusRelay, claimLegacyUrgent, legatusDispatchAllowed, relayBinding, relayPayload } from "@/lib/monitor/legatusRelay";
import { ensureLegatusProject } from "./legatusSeat";
import { DEFAULT_SEAT_TICK_POLICY } from "@/lib/monitor/seatTick";
import { emptySeatTickState } from "@/lib/monitor/types";
import { readSeatTickState, writeSeatTickState } from "@/lib/monitor/seatTickState";
import { startSeatTick, stopSeatTick, seatTickIdle } from "@/lib/monitor/seatTickController";
import { readDeliveryProgress } from "@/lib/runtime/deliveryProgress";
import { waitFor } from "@/lib/runtime/startupRecipient.fixture";
import { viewerMcpBindings } from "@/lib/mcp/bindings";
import { onSeatChannelChange } from "./seatChannelSignal";
import { noticeRetiredSeat, type SeatRetirementNoticePorts } from "./seatRetirement";
import { seatRetirementNoticeId } from "./seatDeliveryKeys";
import { abandonStillbornOrchestratorSeat } from "./seats";

const environment = { ...process.env };
afterEach(() => {
  setSystemTime();
  for (const key of Object.keys(process.env)) if (!(key in environment)) delete process.env[key];
  Object.assign(process.env, environment);
});
const AT = "2026-10-16T12:06:32.000Z";
let fixtureSequence = 0;
function designate(runtime: ComposerPayloadRuntime, next = false, project = "channel-project", at = AT) {
  const target = next ? runtime.successor! : runtime;
  const key = next ? "channel-next" : "channel-first";
  beginOrchestratorSeatIntent({ project, mandate: "coordinate", mode: "existing", clientRequestId: key, now: at });
  completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId: target.conversationId, path: target.artifactPath, now: at });
}
async function fixture(run: (runtime: ComposerPayloadRuntime, ports: SeatChannelPorts) => Promise<void>, options: { sourceInitiallyUnavailable?: boolean; pauseDeliveryQueue?: boolean } = {}) {
  // These cases drive reconciliation explicitly. Keep any process-wide startup
  // listener from racing the fixture's controlled pass after designation.
  onSeatChannelChange(() => {});
  setSystemTime(new Date(AT));
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "seat-channel-fixture-"));
  const runtime = await startComposerPayloadRuntime(root, { secondConversation: true, holdFirstTurn: true, sqliteRegistry: true });
  const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
  process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "rt.sock");
  const fixtureId = ++fixtureSequence;
  let operation = 0;
  const ports: SeatChannelPorts = { registry: runtime.registry, client, now: () => Date.parse(AT), ownsTraffic: () => true,
    enqueue: request => enqueueStructuredMessage({ operationId: `seat_fixture_${fixtureId}_${++operation}`, ...request }, {
      enabled: () => true, registry: () => runtime.registry, client: () => client,
      ...(options.pauseDeliveryQueue ? { kick: async () => {} } : {}),
    }),
    withdrawNative: async (conversationId, operationId) => {
      const entry = (await client.nativeQueueRead?.(conversationId))?.find(item => item.entryId === operationId);
      if (!entry || entry.nativeSubmissionId || !client.nativeQueueTransition) return false;
      await client.nativeQueueTransition(operationId, { phase: "refused", reason: SEND_SEAT_REVOKED_REASON });
      return (await client.nativeQueueRead?.(conversationId))?.find(item => item.entryId === operationId)?.state === "refused";
    },
  };
  try { if (!options.sourceInitiallyUnavailable) await runtime.hostUp(); await run(runtime, ports); }
  finally { await runtime.close(); fs.rmSync(root, { recursive: true, force: true }); }
}
function designateLegatus() {
  const project = ensureLegatusProject();
  const intent = { project, clientRequestId: "legatus-channel-seat", now: AT };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Coordinate", mode: "existing" });
  completeOrchestratorSeatIntent({ ...intent, conversationId: legatusSender, path: null });
}

test("urgent and direct sends reach an idle engine during an unfinished seat sweep", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  await runtime.holdTurn!(false);
  const seat = currentSeat("channel-project")!;
  const wake = { conversationId: runtime.conversationId, seatEpoch: seat.seatEpoch, operationId: "outstanding-board-wake",
    clientMessageId: "seat-tick:outstanding-board-wake", preparedAt: AT,
    commit: { proposal: false, reasons: [], fingerprint: "board-wake", eventsThrough: 1, children: [] } };
  writeSeatTickState("channel-project", { ...emptySeatTickState(), seatEpoch: seat.seatEpoch, outstandingWake: wake });
  let finish!: () => void;
  expect(startSeatTick({ policy: DEFAULT_SEAT_TICK_POLICY, recordSuccessions: () => [], drainHeld: () => false,
    handoffHeld: () => false, scheduleInterval: () => ({ unref() {} }) as never,
    sweep: () => new Promise<void>(resolve => { finish = resolve; }) })).toBe(true);
  try {
    expect(seatTickIdle()).toBe(false);
    const ordinary = await legatusSend(runtime.conversationId, "ordinary", "For the next wake", "ordinary");
    const receipt = viewerMcpBindings().message_receipt!;
    expect(await receipt({ operationId: ordinary })).toMatchObject({ state: "queued", reason: expect.stringContaining("ordinary wake") });
    await legatusSend(runtime.conversationId, "first", "First instruction", "urgent");
    await legatusSend(runtime.conversationId, "second", "Second instruction", "direct");
    await runtime.waitForDelivery(runtime.conversationId, 2);
    expect(runtime.delivered.map(entry => entry.text)).toEqual(["First instruction", "Second instruction"]);
    expect(readSeatTickState("channel-project").outstandingWake?.clientMessageId).toBe(wake.clientMessageId);
    await runtime.holdTurn!(true);
    const busy = await legatusSend(runtime.conversationId, "third", "At the turn boundary", "urgent");
    await waitFor(() => readDeliveryProgress([busy]).get(busy)?.waitReason === "awaiting-turn", 2000);
    expect(await receipt({ operationId: busy })).toMatchObject({ state: "in-flight", progress: { waitReason: "awaiting-turn" } });
    expect(runtime.delivered).toHaveLength(2);
    await runtime.holdTurn!(false);
    await runtime.waitForDelivery(runtime.conversationId, 3);
    expect(runtime.delivered[2]?.text).toBe("At the turn boundary");
    expect(seatTickIdle()).toBe(false);
  } finally { finish(); stopSeatTick(); }
}), 15_000);

test("a fresh send ignores retired seats and unrelated outstanding relays", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  designate(runtime, true);
  const target = runtime.successor!.conversationId;
  const { Database } = await import("bun:sqlite");
  using db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<256)
    INSERT INTO legatus_relay(operation,sender,sender_epoch,project,recipient,recipient_epoch,digest,urgent)
    SELECT 'unrelated-' || i, CASE WHEN i%2=0 THEN 'unrelated-sender' ELSE 'conversation_legatus_channel' END,
      1, CASE WHEN i%2=0 THEN 'channel-project' ELSE 'unrelated-project' END, 'retired', 1, 'fixture', 1 FROM n`);
  const history = spyOn(runtime.registry, "revokedSeatDeliveries");
  try {
    const operation = await legatusSend(target, "fresh-target", "Current instruction", "urgent");
    expect(relayBinding(operation)?.recipient).toBe(target);
    expect(history).not.toHaveBeenCalled();
  } finally { history.mockRestore(); }
}));

test("the upgrade handoff consumes the oldest urgent item and fences a tick that selected it", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  const old = await queueLegatusMessage({ conversationId: legatusSender, project: "channel-project", clientMessageId: "older",
    text: "First instruction", urgent: true });
  const selected = pendingSeatAgenda("channel-project", 1).map(agendaVersionFor);
  expect(seatAgendaAuthorized("channel-project", runtime.conversationId, selected)).toBe(true);
  await runtime.holdTurn!(false);
  const newer = await legatusSend(runtime.conversationId, "newer", "Second instruction", "urgent");
  expect(seatAgendaAuthorized("channel-project", runtime.conversationId, selected)).toBe(false);
  expect(await legatusSend(runtime.conversationId, "older", "First instruction", "urgent")).toBe(old.operationId);
  expect(await legatusSend(runtime.conversationId, "newer", "Second instruction", "urgent")).toBe(newer);
  await runtime.waitForDelivery(runtime.conversationId, 2);
  expect(runtime.delivered.map(entry => entry.text)).toEqual(["First instruction", "Second instruction"]);
  expect(await viewerMcpBindings().message_receipt!({ operationId: old.operationId })).toMatchObject({
    operationId: old.operationId, state: "delivered",
  });
}));

test.each(["ordinary", "urgent", "concurrent"] as const)("urgency is immutable across both admission paths (%s first)", async first => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  const send = (route: "ordinary" | "urgent") => legatusSend(runtime.conversationId, "one-key", "One instruction", route);
  if (first === "concurrent") {
    const results = await Promise.allSettled([send("urgent"), send("ordinary")]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  } else {
    await send(first);
    await expect(send(first === "urgent" ? "ordinary" : "urgent")).rejects.toThrow();
  }
  const ordinary = pendingSeatAgenda("channel-project", 1);
  if (!ordinary.length) {
    await runtime.holdTurn!(false);
    await runtime.waitForDelivery(runtime.conversationId, 1);
    expect(runtime.delivered.map(entry => entry.text)).toEqual(["One instruction"]);
  } else {
    expect(ordinary.map(row => row.text)).toEqual(["One instruction"]);
    expect(runtime.delivered).toEqual([]);
  }
}));

test("journaled Legatus input loses dispatch authority when the sender rotates during a busy turn", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  const operation = await legatusSend(runtime.conversationId, "revoke-busy", "Wait for the boundary", "urgent");
  await waitFor(() => readDeliveryProgress([operation]).get(operation)?.waitReason === "awaiting-turn", 2000);
  const project = ensureLegatusProject();
  const intent = { project, clientRequestId: "replace-busy-sender", now: AT };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Coordinate", mode: "existing" });
  completeOrchestratorSeatIntent({ ...intent, conversationId: "conversation_replacement_legatus", path: null });
  await runtime.holdTurn!(false);
  await waitFor(() => runtime.journal.operationResult(operation)?.receipt.status === "failed", 2000);
  expect(runtime.journal.operationResult(operation)?.receipt.reason).toBe("legatus_seat_access_changed");
  expect(runtime.delivered).toEqual([]);
}));

test("the recovered held drain refuses a changed sender designation before a journal write", async () => fixture(async (runtime, ports) => {
  designateLegatus();
  designate(runtime);
  const operation = "legatus_held_recovery";
  const origin = { kind: "agent" as const, role: "legatus", project: ensureLegatusProject(), conversationId: legatusSender };
  const sender = currentSeat(origin.project)!;
  const target = currentSeat("channel-project")!;
  expect(await bindLegatusRelay({ operation, sender: legatusSender, sender_epoch: sender.seatEpoch, project: "channel-project",
    recipient: runtime.conversationId, recipient_epoch: target.seatEpoch, digest: "unchanged", urgent: 1 })).toBe(true);
  const held = runtime.registry.holdDelivery(runtime.conversationId as `conversation_${string}`, "Held instruction", "held-instruction", "text", [], null,
    { operationId: operation, kind: "send", policy: "steer-or-queue", turnId: null, origin });
  const retry = "retry_held_instruction";
  expect(runtime.registry.recordDeliveryRetryAttempt(operation, retry)).toBe(true);
  expect(legatusDispatchAllowed(retry, origin, runtime.conversationId, runtime.registry)).toBe(true);
  const intent = { project: origin.project, clientRequestId: "replace-held-sender", now: AT };
  beginOrchestratorSeatIntent({ ...intent, mandate: "Coordinate", mode: "existing" });
  completeOrchestratorSeatIntent({ ...intent, conversationId: "conversation_new_sender", path: null });
  expect(legatusDispatchAllowed(retry, origin, runtime.conversationId, runtime.registry)).toBe(false);
  expect(await deliverHeldStructuredMessage({ conversationId: runtime.conversationId, path: runtime.artifactPath,
    deliveryId: held.id, clientMessageId: "held-instruction", text: held.text, command: held.command },
    { enabled: () => true, registry: () => runtime.registry, client: () => ports.client })).toBe("failed");
  expect(runtime.registry.heldDeliveryById(held.id)?.error).toBe("legatus_seat_access_changed");
  expect(runtime.journal.operationResult(operation)).toBeNull();
  expect(runtime.delivered).toEqual([]);
}, { pauseDeliveryQueue: true }));

test.each(["journal", "registry"] as const)("native delivery proof from the %s closes a retained rotation before the next admission", async proof => fixture(async (runtime, ports) => {
  designateLegatus();
  const project = "channel-project";
  designate(runtime);
  const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
  await bindStructuredDeliveryQueue([], { registry: runtime.registry, client: null });
  const session = runtime.journal.readSession({ conversationId: runtime.conversationId })!;
  runtime.journal.append({ scope: { type: "session", id: runtime.conversationId }, kind: "session-status",
    payload: { ...session, capabilities: { ...session.capabilities, nativeQueue: true },
      diagnostics: { queueCapability: "supported", nativeQueue: true } } });
  const operation = "legatus_native_proof";
  const origin = { kind: "agent" as const, role: "legatus", project: ensureLegatusProject(), conversationId: legatusSender };
  expect(await bindLegatusRelay({ operation, sender: legatusSender, sender_epoch: currentSeat(origin.project)!.seatEpoch,
    project, recipient: runtime.conversationId, recipient_epoch: currentSeat(project)!.seatEpoch, digest: "native", urgent: 1 })).toBe(true);
  const text = "Native instruction";
  const source = runtime.conversationId as `conversation_${string}`;
  expect(await ports.enqueue({ conversationId: source, path: runtime.artifactPath, clientMessageId: "native-proof",
    operationId: operation, policy: "queue", text, origin })).toMatchObject({ ok: true, operationId: operation });
  const entry = runtime.journal.nativeQueueRead(source).find(row => row.entryId === operation)!;
  const input = [{ type: "text" as const, text }];
  runtime.journal.nativeQueueTransition(operation, { phase: "prepared", input });
  designate(runtime, true);
  const rotation = orchestratorRevocations().at(-1)!;
  ports.withdrawNative = async () => false;
  expect(await reconcileSeatChannel(rotation, ports)).toBe(false);
  expect(seatChannelRecord(operation)?.outcome).toBe("unknown");
  runtime.journal.nativeQueueTransition(operation, { phase: "acknowledged", nativeSubmissionId: "source-submission" });
  runtime.journal.nativeQueueTransition(operation, { phase: "proven", proof: { threadId: entry.binding.threadId,
    clientUserMessageId: entry.clientUserMessageId, revision: entry.revision, turnId: "native-turn", itemId: "native-item", input } });
  if (proof === "registry") {
    expect(runtime.registry.recordDeliveryOutcomeForOperation(source, operation, "delivered", null, "delivered"))
      .toMatchObject({ state: "delivered" });
    ports.client = new Proxy(ports.client, { get(client, key) {
      if (key === "nativeQueueRead" || key === "operationStatus") return () => { throw new Error("terminal proof already settled"); };
      return Reflect.get(client, key);
    } });
  }
  expect(await reconcileSeatChannel(rotation, ports)).toBe(true);
  expect(seatChannelRecord(operation)?.outcome).toBe("dropped");
  expect(await resolveSendReceipt(operation, { registry: runtime.registry, client: null })).toMatchObject({ state: "delivered" });
  const successor = runtime.successor!.conversationId;
  await legatusSend(successor, "after-native", "Next instruction", "urgent");
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(successor, 1);
  expect(runtime.successor!.delivered.map(entry => entry.text)).toEqual(["Next instruction"]);
}, { pauseDeliveryQueue: true }));

test("a fresh Viewer recovers the first urgent payload before admitting the second send", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  const first = legatusSeatOperationId(legatusSender, "before-reservation");
  const child = Bun.spawn([process.execPath, "-e", `
    import path from "node:path";
    import { AgentRegistry, setAgentRegistryForTests } from "./src/lib/agent/registry";
    import { setConversationHostDependenciesForTests } from "./src/app/api/conversation-host/dependencies";
    import { legatusSend } from "./src/lib/orchestrator/legatusSeatMessage.fixture";
    const state = process.env.LLV_STATE_DIR;
    setAgentRegistryForTests(new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined,
      { sqliteMode: "sqlite" }));
    setConversationHostDependenciesForTests({ enqueueStructuredMessage: async () => process.exit(0) });
    await legatusSend(process.argv[1], "before-reservation", "First after restart", "urgent");
    process.exit(2);
  `, runtime.conversationId], { env: { ...process.env }, stderr: "pipe", stdin: "ignore" });
  try {
    const [code, errors] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(errors || `child exit ${code}`);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
  expect(relayPayload(first)?.text).toBe("First after restart");
  expect(runtime.registry.hasDeliveryOperation(first)).toBe(false);
  expect(runtime.journal.operationResult(first)).toBeNull();

  await runtime.holdTurn!(false);
  await legatusSend(runtime.conversationId, "after-restart", "Second after restart", "urgent");
  await runtime.waitForDelivery(runtime.conversationId, 2);
  expect(runtime.delivered.map(entry => entry.text)).toEqual(["First after restart", "Second after restart"]);
  expect(relayPayload(first)?.text).toBeNull();
}), 15_000);

test("a tick cannot overtake the claimed head of the old urgent agenda", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  const a = await queueLegatusMessage({ conversationId: legatusSender, project: "channel-project", clientMessageId: "legacy-first",
    text: "First legacy message", urgent: true });
  const b = await queueLegatusMessage({ conversationId: legatusSender, project: "channel-project", clientMessageId: "legacy-second",
    text: "Second legacy message", urgent: true });
  expect(await claimLegacyUrgent(legatusSender, "channel-project")).toMatchObject({ id: a.operationId });
  expect(pendingSeatAgenda("channel-project", 2)).toEqual([]);
  expect(seatAgendaAuthorized("channel-project", runtime.conversationId, ["seat-agenda:" + b.operationId])).toBe(false);
  await runtime.holdTurn!(false);
  await legatusSend(runtime.conversationId, "legacy-second", "Second legacy message", "urgent");
  await runtime.waitForDelivery(runtime.conversationId, 2);
  expect(runtime.delivered.map(entry => entry.text)).toEqual(["First legacy message", "Second legacy message"]);
}));

test("the completed relay key survives compaction of both transport receipts and rotation", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  await runtime.holdTurn!(false);
  const original = await legatusSend(runtime.conversationId, "compact-original", "Already delivered", "urgent");
  await runtime.waitForDelivery(runtime.conversationId, 1);
  await waitFor(() => runtime.registry.deliverySnapshotForOperation(original).deliveryOperationOwners[original]?.terminalState === "delivered", 2000);
  const conversation = runtime.conversationId as `conversation_${string}`;
  setSystemTime(new Date(Date.parse(AT) + 8 * 24 * 60 * 60_000));
  for (let index = 0; index < 201; index++) {
    const id = "compact-fixture-" + index;
    const held = runtime.registry.holdDelivery(conversation, id, id, "text", [], null,
      { operationId: id, kind: "send", policy: "queue", turnId: null });
    runtime.registry.recordDeliveryOutcome(held.id, "delivered", null, "delivered");
  }
  runtime.registry.compactDeliveryReservations();
  runtime.journal.compact(0, 0);
  expect(runtime.registry.hasDeliveryOperation(original)).toBe(false);
  expect(runtime.journal.operationResult(original)).toBeNull();
  expect(runtime.registry.hasLegatusReservation(original)).toBe(true);
  // Recreate the agenda half of the crash boundary immediately after the
  // registry committed. Both normal transport receipts have since expired.
  const { Database } = await import("bun:sqlite");
  using agendaDb = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  agendaDb.query("UPDATE legatus_outbox SET text = 'Already delivered' WHERE operation = ?").run(original);
  expect(await resolveSendReceipt(original, { registry: runtime.registry, client: null })).toMatchObject({
    state: "failed", resend: "verify-first", duplicateRisk: true,
  });

  setSystemTime(new Date(AT));
  designate(runtime, true);
  await expect(legatusSend(runtime.successor!.conversationId, "compact-original", "Already delivered", "urgent"))
    .rejects.toThrow("delivery history expired");
  expect(runtime.delivered).toHaveLength(1);
  expect(runtime.successor!.delivered).toEqual([]);
}), 15_000);

test("source revocation keeps a receipt pending before the redirect row exists", async () => fixture(async (runtime, ports) => {
  designateLegatus();
  designate(runtime);
  const operation = await legatusSend(runtime.conversationId, "redirect-gap", "One redirected message", "urgent");
  const source = runtime.conversationId as `conversation_${string}`;
  designate(runtime, true);
  runtime.registry.recordDeliveryOutcomeForOperation(source, operation, "failed", SEND_SEAT_REVOKED_REASON, "lost");
  expect(seatChannelRecord(operation)).toBeNull();
  expect(await resolveSendReceipt(operation, { registry: runtime.registry, client: ports.client })).toMatchObject({
    state: "in-flight", resend: "verify-first", reason: "awaiting delivery to the current orchestrator",
  });
  expect(await legatusSend(runtime.successor!.conversationId, "redirect-gap", "One redirected message", "urgent")).toBe(operation);
  expect(await reconcileSeatChannel(orchestratorRevocations().at(-1)!, ports)).toBe(true);
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.successor!.conversationId, 1);
  expect(runtime.delivered).toEqual([]);
  expect(runtime.successor!.delivered.map(row => row.text.split("\n").at(-1))).toEqual(["One redirected message"]);
}, { pauseDeliveryQueue: true }));

test("an incident-era direct MCP binding recovers ahead of a new send and leaves scheduled agenda intact", async () => fixture(async runtime => {
  designateLegatus();
  designate(runtime);
  const { SqliteMcpReceiptStore } = await import("@/lib/mcp/server");
  const { sendDownstreamKey } = await import("@/lib/mcp/bindings");
  const key = "incident-direct";
  const downstreamKey = sendDownstreamKey(key);
  const legacy = await queueLegatusMessage({ conversationId: legatusSender, project: "channel-project", clientMessageId: downstreamKey,
    text: "Old direct send", urgent: false });
  await queueLegatusMessage({ conversationId: legatusSender, project: "channel-project", clientMessageId: "scheduled",
    text: "Scheduled item", urgent: false });
  const receipts = new SqliteMcpReceiptStore(path.join(process.env.LLV_STATE_DIR!, "mcp-receipts.sqlite"));
  try {
    receipts.claim("send_message:" + key, "fixture", "durable", { toolName: "send_message", downstreamKey,
      version: 1, clientRequestId: key, owner: { pid: process.pid, startIdentity: null }, claimedAt: AT,
      caller: { kind: "worker", conversationId: legatusSender, project: ensureLegatusProject() },
      target: { identity: runtime.conversationId, project: "channel-project" } });
    await runtime.holdTurn!(false);
    await legatusSend(runtime.conversationId, "incident-new", "New direct send", "direct");
    await runtime.waitForDelivery(runtime.conversationId, 2);
    expect(runtime.delivered.map(entry => entry.text)).toEqual(["Old direct send", "New direct send"]);
    expect(await viewerMcpBindings().message_receipt!({ operationId: legacy.operationId })).toMatchObject({ state: "delivered" });
    expect(pendingSeatAgenda("channel-project", 2).map(row => row.text)).toEqual(["Scheduled item"]);
  } finally { receipts.close(); }
}));

test("a fresh Viewer admits earlier Legatus redirects before a later send to the successor", async () => fixture(async (runtime, ports) => {
  designateLegatus();
  designate(runtime);
  const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
  await bindStructuredDeliveryQueue([], { registry: runtime.registry, client: null });
  // Only the child admits these sends. Its Viewer exits after the second reservation
  // commits, before its claim or journal write. Neither engine has run.
  const child = Bun.spawn([process.execPath, "-e", `
    import path from "node:path";
    import { AgentRegistry, setAgentRegistryForTests } from "./src/lib/agent/registry";
    import { legatusSend } from "./src/lib/orchestrator/legatusSeatMessage.fixture";
    setTimeout(() => { console.error("admission deadline expired"); process.exit(1); }, 12_000).unref();
    const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
    setAgentRegistryForTests(registry);
    const recipient = process.argv[1];
    const instant = Date.parse(process.argv[2]);
    globalThis.Date = new Proxy(Date, {
      construct(target, args) { return Reflect.construct(target, args.length ? args : [instant]); },
      get(target, key, receiver) { return key === "now" ? () => instant : Reflect.get(target, key, receiver); },
    });
    const first = await legatusSend(recipient, "first", "First instruction", "urgent");
    registry.beginDeliveryAttemptOffLoop = async operationId => {
      process.stdout.write(JSON.stringify([first, operationId]), () => process.exit(0));
      return new Promise(() => {});
    };
    await legatusSend(recipient, "second", "Second instruction", "direct");
    throw new Error("second send missed the crash boundary");
  `, runtime.conversationId, AT], { env: { ...process.env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let originals: string[];
  try {
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exit !== 0) throw new Error(err);
    originals = JSON.parse(out.trim().split("\n").at(-1)!);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }

  expect(originals).toHaveLength(2);
  expect(originals.map(id => runtime.journal.operationResult(id)?.receipt.status)).toEqual(["queued", undefined]);
  expect(runtime.delivered).toEqual([]);
  designate(runtime, true);
  const target = runtime.successor!.conversationId;
  expect(await legatusSend(target, "first", "First instruction", "urgent")).toBe(originals[0]);
  await expect(legatusSend(target, "first", "Changed instruction", "urgent")).rejects.toThrow("original send");
  const status = spyOn(ports.client, "operationStatus").mockResolvedValueOnce(null);
  try {
    expect(await reconcileSeatChannel(orchestratorRevocations().at(-1)!, ports)).toBe(false);
    expect(seatChannelRecord(originals[1]!)).toBeNull();
    expect(runtime.successor!.delivered).toEqual([]);
  } finally { status.mockRestore(); }
  const history = spyOn(runtime.registry, "revokedSeatDeliveries");
  let third: string;
  try {
    third = await legatusSend(target, "third", "Third instruction", "direct");
    expect(history).not.toHaveBeenCalled();
    expect(relayBinding(third)?.recipient).toBe(target);
  } finally { history.mockRestore(); }
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(target, 3);
  expect(runtime.delivered).toEqual([]);
  expect(runtime.successor!.delivered.map(entry => entry.text.split("\n").at(-1)))
    .toEqual(["First instruction", "Second instruction", "Third instruction"]);
  expect(new Set([...originals, third]).size).toBe(3);
  expect(await legatusSend(runtime.conversationId, "second", "Second instruction", "direct")).toBe(originals[1]);
  for (const id of originals) {
    expect(await resolveSendReceipt(id, { registry: runtime.registry, client: ports.client }))
      .toMatchObject({ state: "delivered", redirectedTo: { conversationId: target } });
  }
}, { sourceInitiallyUnavailable: true, pauseDeliveryQueue: true }), 20_000);

/* A seat whose resume is refused until the machine restarts (16.12) is
   replaced by the seat tick's own rotation: autonomous, bound to the lost
   incumbent and its epoch. What was sent to it while it could not take them
   (an operator message and two Legatus instructions, queued behind a turn the
   seat never finished) reaches the successor once each, in admission order,
   and nothing reaches the replaced seat. */
test("a lost seat's queued deliveries reach the seat tick's replacement once each, in admission order", async () => fixture(async (runtime, ports) => {
  designateLegatus();
  designate(runtime);
  const admit = async (clientMessageId: string, text: string, origin: MessageOrigin) => {
    const admitted = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
      clientMessageId, text, images: [], origin, policy: "queue" });
    if (!admitted?.ok) throw new Error("fixture admission failed");
    return admitted.operationId;
  };
  // Legatus instructions arrive through the relay, which binds each to its sender.
  const sources = [await admit("lost-seat-operator", "Operator instruction", { kind: "operator" }),
    await legatusSend(runtime.conversationId, "lost-seat-legatus-first", "First Legatus instruction", "direct"),
    await legatusSend(runtime.conversationId, "lost-seat-legatus-second", "Second Legatus instruction", "direct")];
  // Waiting behind the unfinished turn: admitted, never dispatched.
  for (const id of sources) expect(["queued", "pending"]).toContain(runtime.journal.operationResult(id)?.receipt.status ?? "missing");
  expect(runtime.delivered).toEqual([]);
  const incumbent = currentSeat("channel-project")!;
  expect(incumbent.conversationId).toBe(runtime.conversationId);
  const successor = runtime.successor!;
  const { executeOrchestratorRotation } = await import("./seatCommand");
  const spawned: Record<string, unknown>[] = [];
  const launchId = "launch_lost_seat_successor";
  // The tick replays the same key on its next check until the launch settles.
  // Its own key prefix also asks for the account capacity recheck, which needs
  // account evidence this fixture lacks; this key leaves that check out.
  const rotate = () => executeOrchestratorRotation({ project: "channel-project", clientRequestId: "lost-seat-replacement",
    expectedIncumbentSeatEpoch: incumbent.seatEpoch, handoffNotes: "The designated session could not publish a replacement host.",
    // Production resolves the project's recorded folder; this fixture project has none.
    cwd: path.dirname(runtime.artifactPath) }, {
    resolveProject: project => ({ project, displayName: project }),
    spawn: async body => { spawned.push(body); return { status: 200, body: { ok: true, launchId, conversationId: successor.conversationId, path: successor.artifactPath } }; },
    deliver: async () => ({ ok: true, outcome: "delivered" }), conversationTarget: () => null,
    summarizeHandoffs: async () => ({ kind: "fallback", reason: "unavailable" }),
    launchSettlement: () => spawned.length
      ? { kind: "settled", conversationId: successor.conversationId, path: successor.artifactPath, launchId }
      : { kind: "unknown" },
    stampRegistryIdentity: () => {},
    runtimeIdentity: () => ({ engine: "claude", model: "opus" }), resolvedConversation: () => null, now: () => AT,
  // The tick's admission, bound to the lost incumbent, without the headroom
  // recheck the quota rotation tests cover; carry-over does not depend on it.
  }, null, { autonomous: true, seatRecovery: true, replacementHold: () => null,
    automaticReplacement: { conversationId: runtime.conversationId, seatEpoch: incumbent.seatEpoch } });
  let result = await rotate();
  if (result.body.code === "rotation_launch_pending") result = await rotate();
  expect(result).toMatchObject({ status: 200 });
  expect(spawned).toHaveLength(1);
  expect(currentSeat("channel-project")?.conversationId).toBe(successor.conversationId);
  const revoked = orchestratorRevocations().at(-1)!;
  expect(revoked).toMatchObject({ conversationId: incumbent.conversationId, seatEpoch: incumbent.seatEpoch });
  // Same-sender Legatus redirects settle one after another; each pass is idempotent.
  let settled = false;
  for (let pass = 0; pass < 4 && !settled; pass++) settled = await reconcileSeatChannel(revoked, ports);
  expect(settled).toBe(true);
  // Each source is redirected once, its original withdrawn from the old seat.
  const redirected = sources.map(id => {
    const record = seatChannelRecord(id);
    expect(record).toMatchObject({ outcome: "redirected", toConversationId: successor.conversationId });
    expect(runtime.journal.operationResult(id)?.receipt).toMatchObject({ status: "failed", reason: SEND_SEAT_REVOKED_REASON });
    const snapshot = runtime.registry.deliverySnapshotForOperation(record!.toOperationId!);
    const owner = snapshot.deliveryOperationOwners[record!.toOperationId!]!;
    expect(owner.conversationId as string).toBe(successor.conversationId);
    return { owner, held: snapshot.heldDeliveries[owner.deliveryId]?.text };
  });
  // The successor is idle, so it may already have taken the first of them
  // (a dispatched delivery's held text is cleared); the rest wait for it.
  // Together they are the three texts, once each, in order.
  const lastLine = (text: string) => text.split("\n").at(-1);
  const reached = [...runtime.successor!.delivered.map(entry => lastLine(entry.text)),
    ...redirected.flatMap(({ held }) => held ? [lastLine(held)] : [])];
  expect(reached).toEqual(["Operator instruction", "First Legatus instruction", "Second Legatus instruction"]);
  // Admitted to the successor in the order they were first sent.
  const order = redirected.map(({ owner }) => owner.admissionSeq!);
  expect(order.every(Number.isInteger)).toBe(true);
  expect(new Set(order).size).toBe(3);
  expect([...order].sort((left, right) => left - right)).toEqual(order);
  const admitted = () => Object.values(runtime.registry.readOnlySnapshot().deliveryOperationOwners)
    .filter(owner => owner.conversationId === successor.conversationId).length;
  expect(admitted()).toBe(3);
  // Another pass admits nothing again, and the replaced seat, finishing its
  // turn, receives none of them.
  expect(await reconcileSeatChannel(revoked, ports)).toBe(true);
  expect(admitted()).toBe(3);
  await runtime.holdTurn!(false);
  expect(runtime.delivered).toEqual([]);
}), 30_000);

for (const [key, origin] of [
  ["composer-fixture", { kind: "operator" as const }],
  ["worker-fixture", { kind: "agent" as const, role: "worker", conversationId: "conversation_worker" }],
  [bridgeDirectiveId("turn_fixture", 0), { kind: "agent" as const, role: "gateway", conversationId: "conversation_gateway" }],
] as const) test(`queued ${key} redirects once and the original receipt follows it`, async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: key, text: "Check the saved instruction.", images: [], origin, policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const revoked = orchestratorRevocations().at(-1)!;
  const settled = await reconcileSeatChannel(revoked, ports);
  expect({ settled, outcome: seatChannelRecord(original.operationId)?.outcome,
    status: runtime.journal.operationResult(original.operationId)?.receipt.status }).toMatchObject({ settled: true });
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.successor!.conversationId, 1);
  expect(runtime.delivered).toHaveLength(0);
  expect(runtime.successor!.delivered[0]!.text).toMatch(/^\[Delegatus\] Redirected to you, the current orchestrator:/);
  expect(runtime.successor!.delivered[0]!.text).toEndWith("\nCheck the saved instruction.");
  expect(runtime.journal.operationResult(original.operationId)?.receipt).toMatchObject({ status: "failed", reason: SEND_SEAT_REVOKED_REASON });
  const record = seatChannelRecord(original.operationId)!;
  expect(record).toMatchObject({ outcome: "redirected", toConversationId: runtime.successor!.conversationId });
  expect(runtime.registry.deliverySnapshotForOperation(record.toOperationId!).deliveryOperationOwners[record.toOperationId!].command.origin).toEqual(origin);
  await reconcileSeatChannel(revoked, ports);
  expect(runtime.successor!.delivered).toHaveLength(1);
  expect(await resolveSendReceipt(original.operationId, { registry: runtime.registry, client: ports.client })).toMatchObject({
    state: "delivered", redirectedTo: { conversationId: runtime.successor!.conversationId, operationId: record.toOperationId }, resend: "not-needed",
  });
  expect(lookupOriginalSend(runtime.registry.readOnlySnapshot(), { conversationId: runtime.conversationId, clientMessageId: key, text: "Check the saved instruction.", origin }))
    .toMatchObject({ kind: "found", receipt: { state: "delivered", redirectedTo: { operationId: record.toOperationId } } });
}, { sourceInitiallyUnavailable: true, pauseDeliveryQueue: true }));

for (const revoked of [false, true]) test(`a member-directed seat redirect preserves authority or refuses revocation: ${revoked}`, async () => fixture(async (runtime, ports) => {
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { admitConversationMember } = await import("@/lib/team/authorship");
  const store = teamStore();
  const memberId = "m_member_redirect";
  store.insertMember({ id: memberId, name: "Member", role: "member", status: "active", color: "teal", telegram: null,
    createdAt: AT, createdBy: "claim", revokedAt: null });
  try {
    designate(runtime);
    admitConversationMember({ kind: "member", memberId }, runtime.conversationId);
    // No feed-author row: this authority came from server-side admission.
    const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
      clientMessageId: "reused-redirect-key", text: "Workspace request", images: [], origin: { kind: "operator" }, policy: "queue" });
    if (!original?.ok) throw new Error("fixture admission failed");
    designate(runtime, true);
    if (revoked) store.updateMember({ ...store.member(memberId)!, status: "revoked", revokedAt: AT });
    const enqueue = ports.enqueue;
    let redirects = 0;
    ports.enqueue = request => {
      redirects++;
      expect(store.latestConversationMember(runtime.successor!.conversationId)).toBe(memberId);
      return enqueue(request);
    };
    await reconcileSeatChannel(orchestratorRevocations().at(-1)!, ports);
    expect(redirects).toBe(revoked ? 0 : 1);
    expect(seatChannelRecord(original.operationId)?.outcome).toBe(revoked ? "dropped" : "redirected");
    resetTeamStoreForTests();
    expect(teamStore().latestConversationMember(runtime.successor!.conversationId)).toBe(revoked ? null : memberId);
  } finally { resetTeamStoreForTests(); }
}, { sourceInitiallyUnavailable: true, pauseDeliveryQueue: true }));

test("epoch-bound board reports are failed with a record and never redirected", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: boardReportMessageId("channel-project", 1), text: "Previous epoch report", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const revoked = orchestratorRevocations().at(-1)!;
  expect(await reconcileSeatChannel(revoked, ports)).toBe(true);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("dropped");
  await runtime.holdTurn!(false);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("dropped");
  expect(runtime.delivered).toHaveLength(0);
  expect(runtime.successor!.delivered).toHaveLength(0);
  expect(runtime.journal.operationResult(original.operationId)?.receipt.reason).toBe(SEND_SEAT_REVOKED_REASON);
}, { sourceInitiallyUnavailable: true, pauseDeliveryQueue: true }));

test("an older revocation leaves a re-designated seat's fresh mandate deliverable", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const secondAt = new Date(Date.parse(AT) + 1_000).toISOString();
  designate(runtime, true, "channel-project", secondAt);
  const firstRevocation = orchestratorRevocations().find(row => row.project === "channel-project" && row.conversationId === runtime.conversationId)!;
  const thirdAt = new Date(Date.parse(AT) + 2_000).toISOString();
  designate(runtime, false, "channel-project", thirdAt);
  setSystemTime(new Date(Date.parse(AT) + 3_000));

  const fresh = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "orchmandate_after_return", text: "Handle the current mandate", images: [], policy: "queue" });
  if (!fresh?.ok) throw new Error("fixture admission failed");

  expect(await reconcileSeatChannel(firstRevocation, ports)).toBe(true);
  expect(seatChannelRecord(fresh.operationId)).toBeNull();
  expect(runtime.journal.operationResult(fresh.operationId)?.receipt.status).toBe("queued");
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.conversationId, 1);
  expect(runtime.delivered[0]!.text).toBe("Handle the current mandate");
  expect(runtime.successor!.delivered).toHaveLength(0);
}));

test("legacy sends to a revoked id are refused while history and stop metadata remain intact", async () => fixture(async (runtime) => {
  designate(runtime); designate(runtime, true);
  let commands = 0;
  const result = await deliverConversationMessage({ pid: null, path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "legacy-revoked", text: "Old target", images: [] }, { registry: runtime.registry,
    enqueueStructuredMessage: async () => null, deliverToPid: async () => { commands++; throw new Error("revoked target actuated"); } } as never);
  expect(result).toMatchObject({ ok: false, status: 409, successorConversationId: runtime.successor!.conversationId });
  expect(commands).toBe(0);
  expect(runtime.registry.conversation(runtime.conversationId as `conversation_${string}`)?.supersededBy).toBeNull();
  expect(readOrchestratorSeatFileOrNull()?.revocations.at(-1)?.conversationId).toBe(runtime.conversationId);
  expect((await seatRecipientVerdictAsync([runtime.conversationId])).kind).toBe("revoked");
  expect(currentSeat("channel-project")?.conversationId).toBe(runtime.successor!.conversationId);
}));

test("a project temporarily without a seat keeps its withdrawn words until activation", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "await-seat", text: "Keep these words", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const revocation = orchestratorRevocations().at(-1)!;
  const file = readOrchestratorSeatFile();
  delete file.seats["channel-project"];
  writeStoredSeatRecord(file);
  expect(await reconcileSeatChannel(revocation, ports)).toBe(false);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("awaiting-seat");
  expect(await resolveSendReceipt(original.operationId, { registry: runtime.registry, client: ports.client })).toMatchObject({ state: "in-flight", resend: "verify-first" });
  beginOrchestratorSeatIntent({ project: "channel-project", mandate: "restored", mode: "existing", clientRequestId: "restore-seat", now: AT });
  completeOrchestratorSeatIntent({ project: "channel-project", clientRequestId: "restore-seat", conversationId: runtime.conversationId, path: runtime.artifactPath, now: AT });
  expect(await reconcileSeatChannel(revocation, ports)).toBe(true);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("redirected");
  await runtime.hostUp();
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.conversationId, 1);
  expect(runtime.successor!.delivered).toHaveLength(0);
  expect(runtime.delivered[0]!.text).toEndWith("\nKeep these words");
}, { sourceInitiallyUnavailable: true, pauseDeliveryQueue: true }));

test("withdrawn owner messages stay with their retry owner", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "prototype-decision:fixture", text: "Saved answer", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const revoked = orchestratorRevocations().at(-1)!;
  expect(await reconcileSeatChannel(revoked, ports)).toBe(true);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("owner");
  expect(runtime.successor!.delivered).toHaveLength(0);
}));

test("the disposition table includes every producer namespace and preserves unknown keys", () => {
  for (const key of ["prototype-decision:round", bridgeDirectiveId("telegram_reply", 0), "voice-fixture", spawnNoticeMessageId("child", "turn")])
    expect(seatDeliveryDisposition({ clientMessageId: key })).toBe("owner");
  for (const key of ["seat-tick:project:1", boardReportMessageId("project", 1), "seat-autorotate-nudge-fixture", deputyNoteKey("ask"), "orchmandate_fixture", "seat-quota-fixture"])
    expect(seatDeliveryDisposition({ clientMessageId: key })).toBe("epoch");
  for (const key of ["recorded-check:fixture", "composer", "mcp_orchestrator_fixture", bridgeDirectiveId("turn_fixture", 1), null])
    expect(seatDeliveryDisposition({ clientMessageId: key })).toBe("channel");
});

test("a redirect whose admission acknowledgement is lost keeps its bound successor across another rotation", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "redirect-ack-lost", text: "Review this work once", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const revoked = orchestratorRevocations().at(-1)!;
  const lostAck = { ...ports, enqueue: async (request: Parameters<SeatChannelPorts["enqueue"]>[0]) => {
    await ports.enqueue(request); throw new Error("admission acknowledgement lost");
  } };
  await expect(reconcileSeatChannel(revoked, lostAck)).rejects.toThrow("admission acknowledgement lost");
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.successor!.conversationId, 1);
  beginOrchestratorSeatIntent({ project: "channel-project", mandate: "return", mode: "existing", clientRequestId: "seat-return", now: AT });
  completeOrchestratorSeatIntent({ project: "channel-project", clientRequestId: "seat-return", conversationId: runtime.conversationId, path: runtime.artifactPath, now: AT });
  expect(await reconcileSeatChannel(revoked, ports)).toBe(true);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("redirected");
  await runtime.holdTurn!(false);
  expect(runtime.delivered).toHaveLength(0);
  expect(runtime.successor!.delivered).toHaveLength(1);
  expect(await resolveSendReceipt(original.operationId, { registry: runtime.registry, client: ports.client })).toMatchObject({ state: "delivered" });
}, { sourceInitiallyUnavailable: true, pauseDeliveryQueue: true }));

test("a deferred first reconciliation pass retries before one successor admission", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "deferred-reconcile-first-pass", text: "Deliver only to the successor", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const revoked = orchestratorRevocations().at(-1)!;
  let statusReads = 0;
  const delayedClient = { ...ports.client, operationStatus: async (id: string) => {
    const current = await ports.client.operationStatus(id);
    statusReads++;
    if (id === original.operationId && statusReads === 2 && current) {
      return { ...current, receipt: { ...current.receipt, status: "delivering" as const } };
    }
    return current;
  } } as typeof ports.client;
  const delayedPorts = { ...ports, client: delayedClient };

  expect(await reconcileSeatChannel(revoked, delayedPorts)).toBe(false);
  expect(runtime.delivered).toHaveLength(0);
  expect(runtime.successor!.delivered).toHaveLength(0);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("too-late");

  expect(await reconcileSeatChannel(revoked, ports)).toBe(true);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("redirected");
  expect(runtime.delivered).toHaveLength(0);
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.successor!.conversationId, 1);
  expect(runtime.delivered).toHaveLength(0);
  expect(runtime.successor!.delivered[0]!.text).toEndWith("\nDeliver only to the successor");
}, { sourceInitiallyUnavailable: true, pauseDeliveryQueue: true }));

test("withdrawal treats a lost acknowledgement after the same terminal transition as withdrawn", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  // Let reconciliation own the queued operation until its withdrawal is durable.
  const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
  await bindStructuredDeliveryQueue([], { registry: runtime.registry, client: null });
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "withdrawal-lost-ack", text: "Withdraw exactly once", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  expect(["queued", "pending"]).toContain(runtime.journal.operationResult(original.operationId)?.receipt.status ?? "absent");
  designate(runtime, true);
  const revoked = orchestratorRevocations().at(-1)!;
  let transitions = 0;
  const client = new Proxy(ports.client, { get(target, property) {
    const value = Reflect.get(target, property, target);
    if (property === "transitionOperation") return async (...args: Parameters<NonNullable<typeof target.transitionOperation>>) => {
      transitions++;
      await value.apply(target, args);
      throw new Error("withdrawal acknowledgement lost after commit");
    };
    return typeof value === "function" ? value.bind(target) : value;
  } }) as typeof ports.client;
  const result = await reconcileSeatChannel(revoked, { ...ports, client });
  expect(result).toBe(true);
  expect(transitions).toBe(1);
  expect(runtime.journal.operationResult(original.operationId)?.receipt).toMatchObject({ status: "failed", reason: SEND_SEAT_REVOKED_REASON });
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("redirected");
  expect(await reconcileSeatChannel(revoked, { ...ports, client })).toBe(true);
  expect(transitions).toBe(1);
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.successor!.conversationId, 1);
  expect(runtime.delivered).toHaveLength(0);
  expect(runtime.successor!.delivered).toHaveLength(1);
  expect(runtime.successor!.delivered[0]!.text).toEndWith("\nWithdraw exactly once");
}, { pauseDeliveryQueue: true }));

test("withdrawal cannot end a message that entered dispatch during its journal wait", async () => fixture(async (runtime, ports) => {
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "withdrawal-race", text: "Race the journal claim", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  const client = { ...ports.client, operationStatus: ports.client.operationStatus.bind(ports.client),
    transitionOperation: async (...args: Parameters<typeof ports.client.transitionOperation>) => {
      await ports.client.transitionOperation(original.operationId, "delivering");
      return ports.client.transitionOperation(...args);
    } } as typeof ports.client;
  expect(await withdrawRuntimeWake(original.operationId, SEND_SEAT_REVOKED_REASON, client)).toBe("too-late");
  expect(runtime.journal.operationResult(original.operationId)?.receipt.status).toBe("delivering");
}));

test("a retained unknown observes peer settlement during the journal read and resumes on new evidence", async () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR!, "seat-channel-peer-"));
  process.env.LLV_STATE_DIR = root;
  const filename = path.join(root, "registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const peer = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const conversation = registry.ensureConversation("codex", path.join(root, "former.jsonl"), null);
    const held = registry.holdDelivery(conversation.id, "fixture", "retained-send");
    const operationId = held.command.operationId;
    const revocation = { project: "channel-project", conversationId: conversation.id, seatEpoch: 1, revokedAt: AT };
    const record = { fromConversationId: conversation.id, fromOperationId: operationId, revokedSeatEpoch: 1,
      project: revocation.project, class: "channel", outcome: "unknown", at: AT, revokedAt: AT,
      payload: { text: held.text }, clientMessageId: held.clientMessageId, revision: 4 };
    initializeStateCollections(path.join(root, "state.sqlite"), [{ collection: "seat-channel", schemaVersion: 1,
      migrationId: "seat-channel-v1", key: () => operationId, controllerActive: () => true, loadRecords: () => [record] }]);
    let missing = true;
    const ports: SeatChannelPorts = { registry, ownsTraffic: () => true, now: () => Date.parse(AT),
      enqueue: async () => { throw Error("already delivered"); }, client: { operationStatus: async () => {
        if (!missing) return { operationId, receipt: { status: "failed", reason: "cancelled" } };
        peer.recordDeliveryOutcome(held.id, "delivered");
        return null;
      } } as unknown as RuntimeHostClient };
    expect(await reconcileSeatChannel(revocation, ports)).toBe(false);
    expect(seatChannelRecord(operationId)).toMatchObject({ revision: 4, outcome: "unknown" });
    missing = false;
    expect(await reconcileSeatChannel(revocation, ports)).toBe(true);
    expect(seatChannelRecord(operationId)?.outcome).toBe("dropped");
  } finally {
    peer.close();
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a held withdrawal that loses its registry race is never redirected", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "held-withdrawal-race", text: "This may already have arrived", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const snapshot = runtime.registry.deliverySnapshotForOperation(original.operationId);
  const owner = snapshot.deliveryOperationOwners[original.operationId]!;
  const delivery = snapshot.heldDeliveries[owner.deliveryId]!;
  const racingRegistry = new Proxy(runtime.registry, {
    get(target, key) {
      if (key === "heldDeliveryById") return (id: string) =>
        id === delivery.id ? { ...delivery, state: "held" } : target.heldDeliveryById(id);
      if (key === "deliveryWrite") return async (metadata: Parameters<typeof target.deliveryWrite>[0], write: () => unknown) => {
        if (metadata.label === "delivery.seat-channel") return { acquired: true, value: "too-late" as const };
        return target.deliveryWrite(metadata, write as never);
      };
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const client = { ...ports.client, operationStatus: async () => null } as typeof ports.client;
  let successorAdmissions = 0;
  const lostRace = { ...ports, registry: racingRegistry, client,
    enqueue: async (request: Parameters<SeatChannelPorts["enqueue"]>[0]) => { successorAdmissions++; return ports.enqueue(request); } };

  await reconcileSeatChannel(orchestratorRevocations().at(-1)!, lostRace);
  expect(successorAdmissions).toBe(0);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("too-late");
}));

test("channel state writes wait off the event loop while a peer owns the SQLite writer", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  await reconcileSeatChannel({ project: "channel-project", conversationId: runtime.successor!.conversationId, seatEpoch: 0, revokedAt: AT }, ports);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "contention-message", text: "Retain the message while storage is busy", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  // The authority file is independent of the state database and can rotate while its writer is held.
  designate(runtime, true);
  const child = Bun.spawn([process.execPath, "-e", 'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); db.exec("BEGIN IMMEDIATE"); process.stdout.write("held\\n"); await Bun.stdin.stream().getReader().read(); db.exec("ROLLBACK"); db.close();', path.join(process.env.LLV_STATE_DIR!, "state.sqlite")],
    { env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reader = child.stdout.getReader();
    const held = await reader.read(); expect(new TextDecoder().decode(held.value)).toContain("held");
    let completed = false;
    const pending = reconcileSeatChannel(orchestratorRevocations().at(-1)!, ports).finally(() => { completed = true; });
    await new Promise<void>(resolve => { timer = setTimeout(resolve, 40); });
    expect(completed).toBe(false);
    child.stdin.write("release\n"); child.stdin.end();
    await child.exited;
    await pending;
  } finally {
    if (timer) clearTimeout(timer);
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}));

test("a revoked seat's messages remain readable through the MCP reader", async () => fixture(async runtime => {
  designate(runtime); designate(runtime, true);
  fs.mkdirSync(path.dirname(runtime.artifactPath), { recursive: true });
  fs.writeFileSync(runtime.artifactPath, JSON.stringify({ type: "event_msg", timestamp: AT,
    payload: { type: "agent_message", message: "Historical handoff remains readable." } }) + "\n");
  const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
  const bindings = viewerMcpBindings(undefined, undefined, {
    registrySnapshot: () => runtime.registry.readOnlySnapshot(),
    selectedContext: { selectedConversation: () => ({ resolve: (id: string) => id === runtime.conversationId
      ? { conversationId: id, engine: "codex", path: runtime.artifactPath, project: "channel-project" } : null }),
      pathAllowed: (candidate: string) => candidate === runtime.artifactPath },
    pinnedTranscript: (candidate: string) => {
      if (candidate !== runtime.artifactPath) return undefined;
      const descriptor = fs.openSync(candidate, "r");
      return { descriptor, stat: fs.fstatSync(descriptor), rootName: "codex-sessions", root: path.dirname(candidate), sameIdentity: () => true };
    },
  } as never);
  expect(await bindings.conversation_messages({ conversationId: runtime.conversationId, roles: ["assistant"] }))
    .toMatchObject({ records: [{ role: "assistant", text: "Historical handoff remains readable." }] });
  expect(await bindings.conversation_deliverability({ conversationId: runtime.conversationId })).toMatchObject({ condition: "superseded" });
}));

test("a fresh process resumes open records outside the recent-rotation window", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const original = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    clientMessageId: "restart-seat-channel", text: "Keep the pending instruction", images: [], policy: "queue" });
  if (!original?.ok) throw new Error("fixture admission failed");
  designate(runtime, true);
  const revoked = { ...orchestratorRevocations().at(-1)!, revokedAt: "2020-01-01T00:00:00.000Z" };
  const file = readOrchestratorSeatFile();
  file.seats = {}; file.revocations = [];
  writeStoredSeatRecord(file);
  expect(await reconcileSeatChannel(revoked, { ...ports, now: () => Date.parse(revoked.revokedAt) })).toBe(false);
  expect(seatChannelRecord(original.operationId)?.outcome).toBe("awaiting-seat");
  const child = Bun.spawn([process.execPath, "-e", `
    import { startSeatChannel, seatChannelRecord } from "./src/lib/orchestrator/seatChannel";
    await startSeatChannel();
    for (let i = 0; i < 150; i++) {
      if (seatChannelRecord(process.argv[1])?.outcome === "dropped") process.exit(0);
      await Bun.sleep(20);
    }
    process.stderr.write("persisted channel record was not resumed\\n"); process.exit(1);
  `, original.operationId], { env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const errors = new Response(child.stderr).text();
    expect({ exit: await child.exited, errors: await errors }).toEqual({ exit: 0, errors: "" });
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}));


test("seat inbox revocation composes with channel, owner and epoch reconciliation", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  // This test owns a second executor. Retire the fixture's idle controller
  // before admission so only this executor can claim its three operations.
  const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
  await bindStructuredDeliveryQueue([], { registry: runtime.registry, client: null });
  const { StructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryQueue");
  const { seatRecipientVerdict } = await import("./seatChannel");
  const { isCurrentOrchestratorSeat } = await import("./seats");
  const keys = ["prototype-decision:inbox-fixture", "composer-inbox-fixture", "seat-tick:inbox-fixture"];
  const admitted: string[] = [];
  for (const [i, key] of keys.entries()) {
    const result = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
      operationId: `inbox-rotation-${i}`, clientMessageId: key, text: `inbox instruction ${i}`, images: [],
      origin: i === 1 ? { kind: "operator" } : { kind: "agent", role: "reviewer" }, policy: i === 1 ? "interrupt-active" : "queue" });
    if (!result?.ok) throw new Error("fixture admission failed");
    admitted.push(result.operationId);
  }
  await seatRecipientVerdictAsync([runtime.conversationId]);
  expect(isCurrentOrchestratorSeat).toBeFunction();
  expect(isCurrentOrchestratorSeat([runtime.conversationId])).toBe(true);
  let writes = 0;
  const engine: import("@/lib/runtime/engineHost").EngineHost = { coalescesQueuedInput: true, supportsSteer: false, supportsQueuedSend: false, sendWaitsForRunningTurn: true,
    attach: () => ({ async *[Symbol.asyncIterator]() {} }),
    health: async () => ({ status: "idle", sessionKey: "fixture-batch-generation", endpoint: "fixture:host", pid: null,
      processStartIdentity: null, eventCursor: 0, protocolVersion: null, activeTurnRef: null, pendingAttention: [], activeFlags: [], account: null }),
    send: async (_entry, _proof, authorize) => { authorize?.(); writes++; throw new Error("revoked batch wrote to engine"); },
    interrupt: async () => { throw new Error("batch interrupted"); }, answer: async () => {}, release: async () => {},
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => runtime.journal.effectBatch(100), status: async id => runtime.journal.operationResult(id)?.receipt ?? null,
    hostClaim: () => "fixture-owner", coalescesConversation: () => true,
    seatRecipient: id => seatRecipientVerdict([id]),
    transition: async (...args) => { runtime.journal.transitionOperation(...args); },
    bindDeliveryBatch: async () => {
      designate(runtime, true);
      const revocation = orchestratorRevocations().at(-1)!;
      await reconcileSeatChannel(revocation, ports);
      expect(admitted.map(id => seatChannelRecord(id)?.outcome)).toEqual(Array(3).fill("too-late"));
      return true;
    },
  }, () => engine);
  await queue.drain();
  expect(writes).toBe(0);
  expect(admitted.map(id => runtime.journal.operationResult(id)?.receipt)).toEqual(Array(3).fill(expect.objectContaining({ status: "failed", reason: SEND_SEAT_REVOKED_REASON })));
  expect(isCurrentOrchestratorSeat([runtime.conversationId])).toBe(false);
  const revocation = orchestratorRevocations().at(-1)!;
  await reconcileSeatChannel(revocation, ports); await reconcileSeatChannel(revocation, ports);
  expect(admitted.map(id => seatChannelRecord(id)?.outcome)).toEqual(["owner", "redirected", "dropped"]);
  const owner = await ports.enqueue({ path: runtime.successor!.artifactPath, conversationId: runtime.successor!.conversationId,
    operationId: "inbox-owner-retry", clientMessageId: keys[0]!, text: "inbox instruction 0", images: [], policy: "queue" });
  expect(owner?.ok).toBe(true);
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.successor!.conversationId, 2);
  expect(runtime.delivered).toHaveLength(0);
  expect(runtime.successor!.delivered).toHaveLength(2);
}, { pauseDeliveryQueue: true }));

const noticePorts = (ports: SeatChannelPorts, extra: Partial<SeatRetirementNoticePorts> = {}): SeatRetirementNoticePorts =>
  ({ registry: ports.registry, client: ports.client, enqueue: ports.enqueue, settleSuccessor: async () => {}, ...extra });

test.each(["idle", "busy"])("a replaced seat that is %s is told once, by whom", async state => fixture(async (runtime, ports) => {
  designate(runtime);
  await runtime.holdTurn!(state === "busy");
  designate(runtime, true);
  const revocation = orchestratorRevocations().at(-1)!;
  const notice = noticePorts(ports);
  expect(await noticeRetiredSeat(revocation, notice)).toBe(true);
  // The channel withdraws what the old seat was owed and leaves its notice.
  await reconcileSeatChannel(revocation, ports);
  await noticeRetiredSeat(revocation, notice);
  if (state === "busy") {
    expect(runtime.delivered).toHaveLength(0);
    await runtime.holdTurn!(false);
  }
  await runtime.waitForDelivery(runtime.conversationId, 1);
  // A Viewer restart replays the last day's revocations.
  await noticeRetiredSeat(revocation, notice);
  await reconcileSeatChannel(revocation, ports);
  await runtime.holdTurn!(false);
  expect(runtime.delivered.map(entry => entry.entryId)).toEqual([seatRetirementNoticeId(revocation.seatEpoch)]);
  expect(runtime.delivered[0]!.text).toContain(runtime.successor!.conversationId);
  expect(runtime.successor!.delivered).toHaveLength(0);
}));

test("the notice joins a running turn and starts no second one", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
  await bindStructuredDeliveryQueue([], { registry: runtime.registry, client: null });
  const { StructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryQueue");
  const { seatRecipientVerdict } = await import("./seatChannel");
  designate(runtime, true);
  const revocation = orchestratorRevocations().at(-1)!;
  expect(await noticeRetiredSeat(revocation, noticePorts(ports))).toBe(true);
  await seatRecipientVerdictAsync([runtime.conversationId]);
  const sends: { id: string; turn: string | null | undefined }[] = [];
  // A Claude host: no steer, input read at a tool boundary of the live turn.
  const engine: import("@/lib/runtime/engineHost").EngineHost = { coalescesQueuedInput: true, supportsSteer: false, supportsQueuedSend: false,
    sendWaitsForRunningTurn: true, acceptsInputDuringTurn: true,
    attach: () => ({ async *[Symbol.asyncIterator]() {} }),
    health: async () => ({ status: "active", sessionKey: "fixture-retired-generation", endpoint: "fixture:host", pid: null,
      processStartIdentity: null, eventCursor: 0, protocolVersion: null, activeTurnRef: "running-turn", pendingAttention: [], activeFlags: [], account: null }),
    send: async (entry, _proof, authorize) => { authorize?.(); sends.push({ id: entry.id, turn: entry.expectedTurnId });
      return { outcome: "turn-started", turnId: "running-turn" } as never; },
    interrupt: async () => { throw new Error("the running turn was interrupted"); }, answer: async () => {}, release: async () => {},
  };
  const queue = new StructuredDeliveryQueue({
    effects: async () => runtime.journal.effectBatch(100), status: async id => runtime.journal.operationResult(id)?.receipt ?? null,
    hostClaim: () => "fixture-owner", coalescesConversation: () => false,
    seatRecipient: (id, operationId) => seatRecipientVerdict([id], undefined, operationId),
    transition: async (...args) => { runtime.journal.transitionOperation(...args); },
  }, () => engine);
  await queue.drain();
  await queue.drain();
  expect(sends).toEqual([{ id: seatRetirementNoticeId(revocation.seatEpoch), turn: "running-turn" }]);
}, { pauseDeliveryQueue: true }));

test("a launching successor holds the notice, and its failure means there is none", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  await runtime.holdTurn!(false);
  const request = { project: "channel-project", clientRequestId: "provisional", now: AT };
  beginOrchestratorSeatIntent({ ...request, mandate: "coordinate", mode: "spawn" });
  completeOrchestratorSeatIntent({ ...request, conversationId: runtime.successor!.conversationId, path: null });
  const revocation = orchestratorRevocations().at(-1)!;
  let settles = 0;
  expect(await noticeRetiredSeat(revocation, noticePorts(ports, { settleSuccessor: async () => { settles++; } }))).toBe(false);
  expect(await noticeRetiredSeat(revocation, noticePorts(ports, { settleSuccessor: async project => {
    settles++;
    abandonStillbornOrchestratorSeat({ project, clientRequestId: "provisional", error: "launch failed", now: AT });
  }, enqueue: async () => { throw new Error("a restored seat was told it is replaced"); } }))).toBe(true);
  expect(settles).toBe(2);
  expect(currentSeat("channel-project")?.conversationId).toBe(runtime.conversationId);
  expect(runtime.delivered).toHaveLength(0);
}));

test("only the notice of the ended epoch passes the fence, and never from a request", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  await runtime.holdTurn!(false);
  designate(runtime, true);
  const epoch = orchestratorRevocations().at(-1)!.seatEpoch;
  const other = await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    operationId: seatRetirementNoticeId(epoch + 1), clientMessageId: "forged", text: "Keep working", images: [] });
  expect(other).toMatchObject({ ok: false, status: 409 });
  const response = await runtime.handle(new Request("http://localhost/api/runtime/send", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: runtime.conversationId,
      operationId: seatRetirementNoticeId(epoch), idempotencyKey: "forged-request", text: "Keep working", policy: "queue" }) }));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: "operationId is reserved" });
  expect(runtime.delivered).toHaveLength(0);
}));

test("a replaced seat with no live host is not started to be told", async () => fixture(async (runtime, ports) => {
  designate(runtime);
  designate(runtime, true);
  const client = new Proxy(ports.client, { get: (target, key) => key === "readSession" ? async () => ({ host: "unhosted" }) : Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key) });
  expect(await noticeRetiredSeat(orchestratorRevocations().at(-1)!, noticePorts(ports, { client,
    enqueue: async () => { throw new Error("a stopped seat was started"); } }))).toBe(true);
}));

test("a notice still queued when its seat is designated again is withdrawn", async () => fixture(async (runtime, ports) => {
  const back = (clientRequestId: string) => {
    const request = { project: "channel-project", clientRequestId, now: AT };
    beginOrchestratorSeatIntent({ ...request, mandate: "coordinate", mode: "existing" });
    completeOrchestratorSeatIntent({ ...request, conversationId: runtime.conversationId, path: runtime.artifactPath });
  };
  designate(runtime);
  await runtime.holdTurn!(true);
  designate(runtime, true);
  const revocation = orchestratorRevocations().at(-1)!;
  const notice = seatRetirementNoticeId(revocation.seatEpoch);
  expect(await noticeRetiredSeat(revocation, noticePorts(ports))).toBe(true);
  expect(await seatRecipientVerdictAsync([runtime.conversationId], undefined, notice)).toEqual({ kind: "open" });
  // The operator puts the first conversation back while its turn still runs.
  back("channel-back");
  expect(currentSeat("channel-project")?.conversationId).toBe(runtime.conversationId);
  expect(await seatRecipientVerdictAsync([runtime.conversationId])).toEqual({ kind: "open" });
  expect(await seatRecipientVerdictAsync([runtime.conversationId], undefined, notice)).toMatchObject({ kind: "revoked" });
  expect(await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    operationId: notice, clientMessageId: "late-notice", text: "Stop", images: [] })).toMatchObject({ ok: false, status: 409 });
  // Work queued behind the notice arrives without it.
  expect(await ports.enqueue({ path: runtime.artifactPath, conversationId: runtime.conversationId,
    operationId: "seat_work_after_notice", clientMessageId: "work", text: "Keep working", images: [] })).toMatchObject({ ok: true });
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.conversationId, 1);
  expect(runtime.delivered.map(entry => [entry.entryId, entry.text])).toEqual([["seat_work_after_notice", "Keep working"]]);
  // Replaced once more, it takes the notice of that replacement alone.
  const again = { project: "channel-project", clientRequestId: "channel-again", now: AT };
  beginOrchestratorSeatIntent({ ...again, mandate: "coordinate", mode: "existing" });
  completeOrchestratorSeatIntent({ ...again, conversationId: runtime.successor!.conversationId, path: runtime.successor!.artifactPath });
  const latest = orchestratorRevocations().at(-1)!;
  expect(await seatRecipientVerdictAsync([runtime.conversationId], undefined, notice)).toMatchObject({ kind: "revoked" });
  expect(await noticeRetiredSeat(latest, noticePorts(ports))).toBe(true);
  await runtime.holdTurn!(false);
  await runtime.waitForDelivery(runtime.conversationId, 2);
  expect(runtime.delivered[1]!.entryId).toBe(seatRetirementNoticeId(latest.seatEpoch));
}), 20_000);
