// Set the isolated state roots before project modules resolve state at import time.
import { childFixture, emptyLaunchProfile, emptySeatTickState, fs, hostedSeat, path, NOW, MINUTE, harness, pipelineRecord, readSeatTickState, realTransport, runSeatTickCheck, setAgentRegistryForTests, writeSeatTickState } from "./seatTickController.fixture";
import { resumeLegatusMessages } from "@/app/api/conversation-host/legatusSeatMessage";
import { legatusDispatchAllowed } from "./legatusRelay";
import { onLegatusRelayChange } from "@/lib/orchestrator/seatChannelSignal";
import { deliverHeldStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { NextRequest } from "next/server";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { internalServiceHeaders, setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { agentRegistry } from "@/lib/agent/registry";
import { POST as messagePOST } from "@/app/api/orchestrator/message/route";
import { GET as settingsGET, PUT as settingsPUT } from "@/app/api/monitor/seat-tick/settings/route";
import { setConversationHostDependenciesForTests } from "@/app/api/conversation-host/dependencies";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { productionDomainDependencies, viewerMcpBindings, viewerMcpRecoverableTools, type ViewerControlDependencies } from "@/lib/mcp/bindings";
import { runAsMcpHttpCaller } from "@/lib/mcp/callerContext";
import type { PrototypeRoundRead } from "@/lib/prototypeReview/types";
import { createMcpToolService, MemoryMcpReceiptStore } from "@/lib/mcp/server";
import { withWorkspaceMcpFence } from "@/lib/mcp/workspaceFence";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { findPrototypeRound, mutatePrototypeRound, publishPrototype } from "@/lib/prototypeReview/store";
import { questions } from "@/lib/prototypeReview/questionnaire.fixture";
import { loadLegatusTasks, loadTasks, mutateTasks, saveTasks } from "@/lib/tasks/store";
import { initializeStateCollectionsAsync, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { parseMessageOrigin } from "@/lib/runtime/messageOrigin";
import type { Pipeline } from "@/lib/pipelines/types";
import { cloneLegatusAnswers } from "@/lib/decisions/decisions.fixture";
import { legatusLogPage } from "@/lib/decisions/legatusLog";
import { recordChatDecision } from "@/lib/decisions/chatDecision";
import { orderBound } from "@/lib/decisions/orderBlock";
import { readOrdersInForce } from "@/lib/decisions/orderReads";
import { recordOrder } from "@/lib/decisions/orders";
import { learnedRulesForLaunchProfile } from "@/lib/memory/roleLaunch";
import { compactionMark } from "@/lib/orchestrator/compactionScan";
import { operatorDecisions } from "@/lib/prototypeReview/read";
import { dismissAttention } from "@/lib/attention/dismissals";
import { withNativeRelayHandoff } from "@/lib/orchestrator/nativeRelayHandoff";
import { clearSeatRoundsForTests } from "@/lib/prototypeReview/seatRounds";
import { readSeatTickSettings, defaultSeatTickSettings } from "./seatTickSettings";
import { defaultSeatTickSources } from "./seatTickSources";
import { acknowledgeSeatAgenda, agendaVersionFor, legatusAgendaItem, legatusMessageReceipt, pendingSeatAgenda, seatAgendaAuthorized, queueCapacityIncident, queueLegatusMessage, reconcileLegatusFormAgenda, SeatAgendaRefusal } from "./seatAgenda";
import { seatTickWakePayload } from "./report";
import { seatTickWakeCommitPlan } from "./seatTick";
import { requeueWaitingLegatusFormsSql, retireSupersededLegatusFormsSql } from "./seatAgendaSchema";
import { seatTickStatePath } from "./seatTickState";
import { teamStore, resetTeamStoreForTests } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { memberWorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { ensureOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { proxy } from "@/proxy";
import { GET as nativeMediaGET } from "@/app/api/prototype-reviews/media/route";
import { GET as imageGET } from "@/app/api/image/route";
import { POST as formReadPOST } from "@/app/api/prototype-reviews/read/route";
import { decisionsPOST, publishPOST } from "@/lib/prototypeReview/http";
import { prototypeWorld } from "@/lib/prototypeReview/world";
import { LEGATUS_REMOTE_SEAT_REFUSAL } from "@/lib/links/seatMessageContract";
import { prototypeDelivery } from "@/lib/prototypeReview/decision";
import { prototypeReviewReplica } from "@/lib/prototypeReview/model";
import { settlePrototypeDeliveriesForTests } from "@/lib/prototypeReview/deliveryWorker";
import { PUT as operatorSettingsPUT } from "@/app/api/operator/settings/route";
import { GET as legatusGET } from "@/app/api/legatus/route";
import { GET as decisionLogGET } from "@/app/api/legatus/decisions/route";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { readOperatorSettings, updateOperatorSettings } from "@/lib/operator/settings";

const DESTINATION = "agenda-destination";
const WORKER = "conversation_agenda_destination";
let LEGATUS = "conversation_legatus_fixture";
let destinationWorker = WORKER;
let fixtureSequence = 0;
const AT = new Date(NOW).toISOString();

function designate(project: string, conversationId: string, workspace?: { memberId: string; workspaceId: string | null }) {
  const clientRequestId = `designate-${conversationId}`;
  beginOrchestratorSeatIntent({ project, conversationId, clientRequestId, mandate: "Review the agenda", mode: "existing", now: AT, ...(workspace ? { workspace } : {}) });
  const result = completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, now: AT });
  if (result.kind !== "activated") throw new Error("fixture seat could not be designated");
  return { ...result.seat, conversationId };
}

async function isolated(run: (project: string) => Promise<void>) {
  fixtureSequence++;
  LEGATUS = `conversation_legatus_fixture_${fixtureSequence}`;
  destinationWorker = `conversation_agenda_destination_${fixtureSequence}`;
  const settingsFile = process.env.LLV_SEAT_TICK_SETTINGS_FILE;
  process.env.LLV_SEAT_TICK_SETTINGS_FILE = path.join(process.env.LLV_STATE_DIR!, `settings-${fixtureSequence}`, "tick.json");
  setCallerConversationResolverForTests(() => LEGATUS);
  try {
    const project = ensureLegatusProject();
    await initializeStateCollectionsAsync(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), []);
    saveTasks([]);
    clearSeatRoundsForTests();
    const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
    try { db.exec("DELETE FROM seat_agenda; DELETE FROM legatus_agenda_reconciliation"); }
    finally { db.close(); }
    updateOperatorSettings({ legatus: { enabled: true, changedBy: { kind: "operator" } } }, AT);
    await run(project);
  }
  finally {
    updateOperatorSettings({ legatus: { enabled: false, changedBy: { kind: "operator" } } }, AT);
    resetTeamStoreForTests();
    setCallerConversationResolverForTests(null);
    if (settingsFile === undefined) delete process.env.LLV_SEAT_TICK_SETTINGS_FILE;
    else process.env.LLV_SEAT_TICK_SETTINGS_FILE = settingsFile;
  }
}

function request(pathname: string, method: "POST" | "PUT", body: object) {
  return new NextRequest(`http://localhost${pathname}`, {
    method, body: JSON.stringify(body),
    headers: { host: "localhost", ...internalServiceHeaders("mcp"), "x-llv-spawn-capability": "a".repeat(43) },
  });
}

function formRouteControl(statuses: number[] = []): ViewerControlDependencies {
  return { async post(target, body, headers) {
    expect(target).toBe("/api/prototype-reviews/read");
    const result = await formReadPOST(new NextRequest(new URL(target, "http://localhost"), {
      method: "POST", body: JSON.stringify(body),
      headers: { host: "localhost", "content-type": "application/json", ...internalServiceHeaders("mcp"), ...headers },
    }));
    statuses.push(result.status);
    const payload = await result.json();
    if (!result.ok) throw new Error(payload.error);
    return payload;
  } };
}

function withAgenda(rig: ReturnType<typeof harness>) {
  rig.deps.sources!.seatAgenda = pendingSeatAgenda;
  rig.deps.sources!.acknowledgeAgenda = acknowledgeSeatAgenda;
  return rig;
}

function seedOperatorLaunch(project: string, conversationId: string) {
  using db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  db.query("INSERT OR IGNORE INTO seat_agenda(id, kind, target, source_project, ref, text) VALUES (?, 'operator-launch', '', ?, ?, '')")
    .run(`operator-launch:${conversationId}`, project, conversationId);
}

function memberSeat(project: string) {
  const store = teamStore();
  const owner = { id: "workspace-owner-fixture", name: "Owner", role: "owner" as const, status: "active" as const,
    color: "teal" as const, telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
  const member = { ...owner, id: "workspace-member-fixture", name: "Member", role: "member" as const };
  if (!store.member(owner.id)) store.insertMember(owner);
  if (!store.member(member.id)) store.insertMember(member);
  const workspace = `w_${"1".repeat(32)}`;
  if (!store.workspaceRows().length) {
    createWorkspace(store, owner, { id: workspace, name: "Reachable", projects: [DESTINATION] });
    createWorkspace(store, owner, { id: `w_${"2".repeat(32)}`, name: "Outside", projects: ["agenda-outside"] });
  }
  const grant = () => store.putWorkspaceMember(workspace, member.id, "member", owner.id, AT);
  const revoke = () => store.removeWorkspaceMember(workspace, member.id);
  grant();
  return { seat: designate(project, LEGATUS, memberWorkspacePrincipal(store, member.id, project)!), grant, revoke, workspace, member, owner, store };
}

test("HTTP settings use the Legatus member's live reach through the response", () => isolated(async project => {
  const { revoke } = memberSeat(project);
  const url = "/api/monitor/seat-tick/settings";
  const read = (target: string, summary = true) => settingsGET(new NextRequest(
    `http://localhost${url}?project=${encodeURIComponent(target)}${summary ? "&view=summary" : ""}`,
    { headers: { host: "localhost", "x-llv-spawn-capability": "a".repeat(43) } }));
  const write = (target: string, change = {}) => settingsPUT(request(`${url}?view=summary`, "PUT", { project: target, ...change }));
  expect((await read(DESTINATION)).status).toBe(200);
  expect((await write(DESTINATION, { wakeIntervalMinutes: 17 })).status).toBe(200);
  expect((await read("agenda-outside")).status).toBe(403);
  expect((await write("agenda-outside", { wakeIntervalMinutes: 19 })).status).toBe(403);
  expect((await write("agenda-outside")).status).toBe(403);
  expect(readSeatTickSettings("agenda-outside").wakeIntervalMinutes).toBeNull();

  const inFlight = read(DESTINATION, false);
  revoke();
  expect((await inFlight).status).toBe(403);
  expect((await read(DESTINATION)).status).toBe(403);
  expect((await write(DESTINATION, { wakeIntervalMinutes: 19 })).status).toBe(403);
  expect(readSeatTickSettings(DESTINATION).wakeIntervalMinutes).toBe(17);

  LEGATUS = "conversation_legatus_installation";
  designate(project, LEGATUS);
  expect((await read("agenda-outside")).status).toBe(200);
  expect((await write("agenda-outside", { wakeIntervalMinutes: 19 })).status).toBe(200);
}));

test("a designated Legatus writes an attributed schedule history row through HTTP", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const write = (body: object) => settingsPUT(request("/api/monitor/seat-tick/settings?view=summary", "PUT", { project: DESTINATION, ...body }));
  expect((await write({ wakeIntervalMinutes: 17, reason: "Attend to the current backlog" })).status).toBe(200);
  expect(readSeatTickSettings(DESTINATION)).toMatchObject({
    wakeIntervalMinutes: 17, reason: null,
    legatusScheduleHistory: [{ wakeIntervalMinutes: 17, why: "Attend to the current backlog",
      by: { kind: "legatus", project, conversationId: LEGATUS, seatEpoch: seat.seatEpoch } }],
  });
  const before = readSeatTickSettings(DESTINATION);
  expect((await write({ wakeIntervalMinutes: 25, monitorPrompt: "Overwrite the destination note" })).status).toBe(400);
  expect(readSeatTickSettings(DESTINATION)).toEqual(before);
  const own = await settingsPUT(request("/api/monitor/seat-tick/settings?view=summary", "PUT", { project, wakeIntervalMinutes: 4 }));
  expect(own.status).toBe(400);
  expect((await own.json()).error).toContain("5 minutes");

  const tick = viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    callerAttribution: () => ({ kind: "agent", conversationId: LEGATUS, role: "legatus" }),
  }).seat_tick_settings!;
  const report = await tick({ project, clientRequestId: "legatus-own-read" });
  expect(report.defaultWakeIntervalMinutes).toBe(30);
  expect(await tick({ clientRequestId: "legatus-implicit-project" })).toMatchObject({ project, defaultWakeIntervalMinutes: 30 });
  setCallerConversationResolverForTests(() => destinationWorker);
  expect((await write({ wakeIntervalMinutes: 19, reason: "New timing", actor: { kind: "legatus" } })).status).toBe(200);
  expect(readSeatTickSettings(DESTINATION).setBy?.kind).toBe("agent");
  expect(readSeatTickSettings(DESTINATION).legatusScheduleHistory).toHaveLength(1);
}));

test("native direct delivery checks the current Legatus grant at transport admission", () => isolated(async project => {
  const { revoke } = memberSeat(project);
  designate(DESTINATION, destinationWorker);
  // The relay looks up the original send using indexes prepared at Viewer startup.
  await agentRegistry().prepareRecoveryIndexes();
  const body = { conversationId: destinationWorker, clientMessageId: "native-legatus-send", text: "Check the destination backlog" };
  let transportCalls = 0;
  let admissions = 0;
  setConversationHostDependenciesForTests({ enqueueStructuredMessage: async message => {
    transportCalls++;
    expect(message).toMatchObject({ policy: "steer-or-queue", turnId: null, origin: { role: "legatus", conversationId: LEGATUS }, text: body.text });
    message.admissionGuard!();
    revoke();
    message.admissionGuard!();
    admissions++;
    throw new Error("revoked sender reached transport");
  } });
  try {
    const response = await withNativeRelayHandoff(body, () => LEGATUS, headers => conversationHostPOST(new NextRequest("http://localhost/api/conversation-host", {
      method: "POST", body: JSON.stringify(body), headers: { host: "localhost", ...internalServiceHeaders("mcp"), ...headers },
    })));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "legatus_seat_access_changed", admission: "refused" });
    expect(transportCalls).toBe(1);
    expect(admissions).toBe(0);
    expect(pendingSeatAgenda(DESTINATION, 10)).toEqual([]);
  } finally { setConversationHostDependenciesForTests(null); }
}));

test("an urgent relay checks fresh requester custody without reading unrelated run history", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  await agentRegistry().prepareRecoveryIndexes();
  const { externalRelayFile, writeRelayFile } = await import("@/lib/externalRelay/store");
  const file = externalRelayFile("runs");
  const history = Array.from({ length: 512 }, (_, index) => ({ conversationId: `conversation_unrelated_${index}`,
    requestId: "request-" + index, relayId: "relay", targetId: "target", ownerTurn: { clientAttemptId: "attempt-" + index } }));
  writeRelayFile(file, { v: 1, runs: history });
  const reads = spyOn(fs, "readFileSync");
  let admissions = 0;
  try {
    setConversationHostDependenciesForTests({ enqueueStructuredMessage: async message => {
      admissions++;
      message.admissionGuard!();
      writeRelayFile(file, { v: 1, runs: [...history, { ...history[0], conversationId: LEGATUS }] });
      message.admissionGuard!();
      throw new Error("changed custody reached transport");
    } });
    const response = await messagePOST(request("/api/orchestrator/message", "POST", { project: DESTINATION, urgent: true,
      clientMessageId: "indexed-custody", text: "Review the release" }));
    expect(await response.json()).toMatchObject({ error: "legatus_seat_access_changed", admission: "refused" });
    expect(admissions).toBe(1);
    expect(reads.mock.calls.filter(([name]) => name === file)).toHaveLength(0);
  } finally {
    reads.mockRestore();
    setConversationHostDependenciesForTests(null);
    writeRelayFile(file, { v: 1, runs: [] });
  }
}));

test("malformed action fields cannot route a Legatus text send around the seat agenda", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  for (const action of [null, "unsupported-action"]) {
    const response = await conversationHostPOST(request("/api/conversation-host", "POST", {
      conversationId: destinationWorker, clientMessageId: `malformed-action-${String(action)}`, text: "Bypass the agenda", action,
    }));
    expect(response.status).toBe(400);
  }
  expect(pendingSeatAgenda(DESTINATION, 10)).toEqual([]);
}));

test("a tick already dispatching the old urgent item fences a newer handoff", () => isolated(async project => {
  designate(project, LEGATUS);
  const seat = designate(DESTINATION, destinationWorker);
  const old = await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, text: "First", urgent: true, clientMessageId: "tick-first" });
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const writes: string[] = [];
  const previous = process.env.LLV_SEAT_TICK_STATE_FILE;
  const stateFile = path.join(process.env.LLV_STATE_DIR!, "racing-tick.json");
  process.env.LLV_SEAT_TICK_STATE_FILE = stateFile;
  writeSeatTickState(DESTINATION, { ...emptySeatTickState(), seatEpoch: seat.seatEpoch, accounting: undefined }, stateFile);
  const options: Parameters<typeof harness>[0] = { seat, stateFile, turn: "idle", now: NOW + MINUTE, settings: defaultSeatTickSettings(DESTINATION),
    deliverWith: async message => {
      entered.resolve();
      await finish.promise;
      message.admissionGuard?.();
      expect(message.text).toContain("First");
      writes.push("First");
      return { ok: true, target: destinationWorker, outcome: "queued", structured: true, operationId: "older-tick-send" };
    } };
  const rig = withAgenda(harness(options));
  setConversationHostDependenciesForTests({ enqueueStructuredMessage: async message => {
    message.admissionGuard?.();
    writes.push(message.text);
    return { ok: true, structured: true, target: destinationWorker, outcome: "held", operationId: message.operationId! };
  } });
  const send = () => messagePOST(request("/api/orchestrator/message", "POST", { project: DESTINATION, urgent: true, text: "Second", clientMessageId: "tick-second" }));
  const woken: string[] = [];
  onLegatusRelayChange(project => { woken.push(project); });
  const tick = runSeatTickCheck(DESTINATION, rig.deps);
  try {
    await entered.promise;
    expect(await (await send()).json()).toMatchObject({ state: "queued", operationId: expect.any(String) });
    expect(await resumeLegatusMessages(() => true, new Set([DESTINATION]))).toEqual(new Set());
    expect(writes).toEqual([]);
    expect(woken).toEqual([]);
    finish.resolve();
    await tick;
    await runSeatTickCheck(DESTINATION, rig.deps);
    expect(writes).toEqual(["First"]);
    expect(woken).toEqual([]);
    options.wakeState = "landed";
    await runSeatTickCheck(DESTINATION, rig.deps);
    expect(woken).toEqual([DESTINATION]);
    await resumeLegatusMessages(() => true, new Set(woken));
    expect(writes).toEqual(["First", "Second"]);
    expect(legatusMessageReceipt(old.operationId)?.state).toBe("delivered");
  } finally {
    finish.resolve();
    await tick;
    onLegatusRelayChange();
    setConversationHostDependenciesForTests(null);
    if (previous === undefined) delete process.env.LLV_SEAT_TICK_STATE_FILE;
    else process.env.LLV_SEAT_TICK_STATE_FILE = previous;
  }
}));

test("a tick-owned urgent send is refused at dispatch when its project grant is revoked", () => isolated(async project => {
  const { revoke } = memberSeat(project);
  const fixture = childFixture("revoked-tick-urgent");
  const seat = designate(DESTINATION, fixture.seat.conversationId);
  const { journal, client } = hostedSeat(fixture);
  const previous = process.env.LLV_SEAT_TICK_STATE_FILE;
  process.env.LLV_SEAT_TICK_STATE_FILE = fixture.stateFile;
  setAgentRegistryForTests(fixture.registry);
  try {
    writeSeatTickState(DESTINATION, { ...emptySeatTickState(), seatEpoch: seat.seatEpoch }, fixture.stateFile);
    const agenda = await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, text: "Wait behind the active turn",
      urgent: true, clientMessageId: "tick-revoked-grant" });
    const rig = withAgenda(harness({ seat: { ...seat, path: fixture.seat.path }, stateFile: fixture.stateFile, turn: "busy",
      now: NOW + MINUTE, settings: defaultSeatTickSettings(DESTINATION), registry: fixture.registry,
      deliverWith: realTransport(fixture, client) }));
    await runSeatTickCheck(DESTINATION, rig.deps);
    const wake = readSeatTickState(DESTINATION, fixture.stateFile).outstandingWake!;
    const operationId = wake.operationId!;
    const held = Object.values(fixture.registry.deliverySnapshotForOperation(operationId).heldDeliveries)[0]!;
    expect(held.command.origin).toMatchObject({ role: "legatus", conversationId: LEGATUS });
    expect(legatusDispatchAllowed(operationId, held.command.origin, seat.conversationId, fixture.registry)).toBe(true);
    revoke();
    expect(legatusDispatchAllowed(operationId, held.command.origin, seat.conversationId, fixture.registry)).toBe(false);
    expect(await deliverHeldStructuredMessage({ conversationId: seat.conversationId, path: fixture.seat.path!,
      deliveryId: held.id, clientMessageId: wake.clientMessageId, text: held.text, command: held.command },
    { enabled: () => true, registry: () => fixture.registry, client: () => client })).toBe("failed");
    expect(fixture.registry.heldDeliveryById(held.id)?.error).toBe("legatus_seat_access_changed");
    expect(journal.operationResult(operationId)?.receipt.status).not.toBe("delivered");
    expect(legatusMessageReceipt(agenda.operationId)).toMatchObject({ state: "failed", reason: "legatus_seat_access_changed" });
  } finally {
    journal.close();
    setAgentRegistryForTests(null);
    if (previous === undefined) delete process.env.LLV_SEAT_TICK_STATE_FILE;
    else process.env.LLV_SEAT_TICK_STATE_FILE = previous;
  }
}));

const longMessage = "Review 🧭 first.\r\n".padEnd(2_991, "ї") + " end here";

function checkLinkedMessage(text: string) {
  expect(text).toContain("Review 🧭 first.");
  const file = /^full text: (.+)$/m.exec(text)?.[1];
  expect(path.dirname(file!)).toBe(path.join(process.env.LLV_STATE_DIR!, "seat-text"));
  expect(fs.readFileSync(file!)).toEqual(Buffer.from(longMessage));
  return file!;
}

test("a 3000-character ordinary message survives agenda delivery and acknowledgement", () => isolated(async project => {
  designate(project, LEGATUS);
  const seat = designate(DESTINATION, destinationWorker);
  const bindings = viewerMcpBindings(undefined, { post: async (target, body) => {
    const response = await messagePOST(request(target, "POST", body));
    expect(response.status).toBe(202);
    return response.json();
  } }, { ...productionDomainDependencies,
    callerAttribution: () => ({ kind: "agent", conversationId: LEGATUS, role: "legatus" }),
    attentionAuthority: () => ({ kind: "worker", conversationId: LEGATUS, role: "legatus" }),
  });
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore());
  expect(longMessage.length).toBe(3_000);
  const result = await service.callTool("send_message_to_orchestrator",
    { clientRequestId: "ordinary-long", project: DESTINATION, text: longMessage });
  expect(result).toMatchObject({ ok: true, state: "queued" });
  const rig = withAgenda(harness({ seat, turn: "idle", now: NOW + 65 * MINUTE,
    settings: defaultSeatTickSettings(DESTINATION),
    delivery: { ok: true, target: "structured", outcome: "delivered", structured: true } }));
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(rig.sent).toHaveLength(1);
  const file = checkLinkedMessage(rig.sent[0]!.text);
  // The next check reconciles landed credits before reading its agenda.
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(pendingSeatAgenda(DESTINATION, 10)).toHaveLength(0);
  const reader = createMcpToolService(viewerMcpBindings(undefined, undefined, { ...productionDomainDependencies,
    workspaceProject: () => DESTINATION,
    callerAttribution: () => ({ kind: "agent", conversationId: destinationWorker, role: "orchestrator" }),
  }), new MemoryMcpReceiptStore());
  expect(await reader.callTool("get_orchestrator", { project: DESTINATION, seatTextPath: file }))
    .toMatchObject({ ok: true, text: longMessage, nextByteOffset: null });
}));

test("a failed file write leaves no agenda item and the original key can retry", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  const { seatTextPath } = await import("@/lib/orchestrator/seatText");
  const { legatusMessageDigest } = await import("./seatAgenda");
  const input = { conversationId: LEGATUS, project: DESTINATION, clientMessageId: "blocked-file", text: "z".repeat(1_201), urgent: false };
  const file = seatTextPath(DESTINATION, legatusMessageDigest(input));
  fs.mkdirSync(file, { recursive: true });
  try {
    await expect(queueLegatusMessage(input)).rejects.toThrow();
    expect(pendingSeatAgenda(DESTINATION, 10)).toHaveLength(0);
  } finally { fs.rmdirSync(file); }
  expect((await queueLegatusMessage(input)).state).toBe("queued");
  expect(fs.readFileSync(file, "utf8")).toBe(input.text);
}));

test("a redacted inline message still links the original and a conflicting replay cannot replace it", () => isolated(async project => {
  designate(project, LEGATUS);
  const seat = designate(DESTINATION, destinationWorker);
  const location = path.join(process.env.LLV_STATE_DIR!, "private", "note");
  const text = `Read ${location} before deciding.`;
  const input = { conversationId: LEGATUS, project: DESTINATION, clientMessageId: "redacted-message", text, urgent: false };
  const queued = await queueLegatusMessage(input);
  expect(await queueLegatusMessage(input)).toEqual(queued);
  await expect(queueLegatusMessage({ ...input, text: text + " changed" })).rejects.toThrow(SeatAgendaRefusal);
  const rig = withAgenda(harness({ seat, turn: "idle", now: NOW + 65 * MINUTE,
    settings: defaultSeatTickSettings(DESTINATION),
    delivery: { ok: true, target: "structured", outcome: "delivered", structured: true } }));
  await runSeatTickCheck(DESTINATION, rig.deps);
  const wake = rig.sent[0]!.text;
  expect(wake).not.toContain(location);
  expect(fs.readFileSync(/^full text: (.+)$/m.exec(wake)![1]!, "utf8")).toBe(text);
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(legatusMessageReceipt(queued.operationId)?.state).toBe("delivered");
}));

test("only the current seat can page its project’s linked text, including across a rename", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  const body = "opening" + "🧭".repeat(4_000) + "\r\nend";
  const { saveSeatText } = await import("@/lib/orchestrator/seatText");
  const predecessor = "agenda-before-text-rename";
  const file = await saveSeatText(predecessor, body);
  const outside = await saveSeatText(project, body);
  let caller = destinationWorker;
  const reader = createMcpToolService(viewerMcpBindings(undefined, undefined, { ...productionDomainDependencies,
    workspaceProject: () => DESTINATION,
    callerAttribution: () => ({ kind: "agent", conversationId: caller, role: "orchestrator" }),
  }), new MemoryMcpReceiptStore());
  const read = (seatTextPath: string, byteOffset = 0) => reader.callTool("get_orchestrator",
    { project: DESTINATION, seatTextPath, byteOffset, clientRequestId: "seat-text-page" });
  const denied = { ok: false, code: "seat_text_unavailable" };
  expect(await read(file)).toMatchObject(denied);
  expect(persistProjectAliases([{ source: predecessor, target: DESTINATION, displayName: "Destination" }])).toBe(true);
  const page = await read(file);
  if (!page.ok) throw new Error(page.error);
  expect(page.nextByteOffset).toBe(8_191);
  const rest = await read(file, Number(page.nextByteOffset));
  if (!rest.ok) throw new Error(rest.error);
  expect(rest.nextByteOffset).toBeNull();
  expect(String(page.text) + rest.text).toBe(body);
  expect(await read(file, 8_192)).toMatchObject(denied);
  expect(await read(outside)).toMatchObject(denied);
  expect(await read(file + "/../" + path.basename(file))).toMatchObject(denied);
  expect(await read(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"))).toMatchObject(denied);
  caller = "conversation_restricted_reader";
  expect(await read(file)).toMatchObject(denied);
  caller = destinationWorker;
  fs.unlinkSync(file);
  expect(await read(file)).toMatchObject(denied);
  if (process.platform !== "win32") {
    fs.symlinkSync(outside, file);
    expect(await read(file)).toMatchObject(denied);
  }
}));

test("the urgent relay persists the same complete original and rejects a different tail under its key", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  await agentRegistry().prepareRecoveryIndexes();
  const writes: string[] = [];
  setConversationHostDependenciesForTests({ enqueueStructuredMessage: async message => {
    message.admissionGuard?.();
    writes.push(message.text);
    return { ok: true, structured: true, target: destinationWorker, outcome: "held", operationId: message.operationId! };
  } });
  try {
    const send = (text: string) => messagePOST(request("/api/orchestrator/message", "POST",
      { project: DESTINATION, urgent: true, clientMessageId: "urgent-long", text }));
    expect((await send(longMessage)).status).toBe(202);
    expect(writes).toHaveLength(1);
    const file = checkLinkedMessage(writes[0]!);
    expect((await send(longMessage + "changed")).status).toBe(409);
    expect(writes).toHaveLength(1);
    expect(fs.readFileSync(file)).toEqual(Buffer.from(longMessage));
  } finally { setConversationHostDependenciesForTests(null); }
}));

test("the same 1100-character message fits alone and stays intact behind four earlier items", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  const body = "Fifth message ".padEnd(1_095, "ї") + " end ";
  const messages = [...Array.from({ length: 4 }, (_, i) => `Earlier ${i} `.padEnd(700, "x")), body];
  for (const [index, text] of messages.entries()) {
    await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: `order-${index}`, text, urgent: false });
  }
  const items = pendingSeatAgenda(DESTINATION, 5).map(entry => ({
    kind: "agenda" as const, id: entry.id, itemVersion: agendaVersionFor(entry), ...legatusAgendaItem(entry),
  }));
  const last = items[4]!;
  const wake = { kind: "wake" as const, project: DESTINATION, items, signals: [], deferred: 0,
    gaps: [], skippedChildren: { stale: 0, unreadable: 0, unchanged: 0 },
    reasons: [{ kind: "legatus-message" as const, detail: "queued" }], mandateCarriesContract: true };
  const crowded = seatTickWakePayload(wake);
  for (const earlier of messages.slice(0, 4)) expect(crowded.text).toContain(earlier);
  expect(crowded.text).not.toContain("Fifth message");
  const commit = seatTickWakeCommitPlan(wake, { fingerprint: "order", eventsThrough: 0, frozenText: crowded.text });
  expect(commit?.itemsShown).toEqual(items.slice(0, 4).map(item => item.itemVersion));
  const next = seatTickWakePayload({ ...wake, items: [last] });
  expect(next.text).toContain(JSON.stringify(body));
  expect(next.text).not.toContain("full text: ");
}));

test("crowded wakes defer complete messages without showing an uncredited fragment", () => isolated(async project => {
  designate(project, LEGATUS);
  const seat = designate(DESTINATION, destinationWorker);
  const bodies = Array.from({ length: 5 }, (_, i) => `item-${i} `.padEnd(1_100, "x"));
  for (const [index, text] of bodies.entries()) {
    await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: `crowded-${index}`, text, urgent: false });
  }
  const options: Parameters<typeof harness>[0] = { seat, turn: "idle", now: NOW + 65 * MINUTE,
    settings: defaultSeatTickSettings(DESTINATION),
    delivery: { ok: true, target: "structured", outcome: "delivered", structured: true } };
  const rig = withAgenda(harness(options));
  const delivered: string[] = [];
  for (let i = 0; i < bodies.length && delivered.length < bodies.length; i++) {
    await runSeatTickCheck(DESTINATION, rig.deps);
    const wake = rig.sent[i]!.text;
    expect(wake).not.toContain("full text: ");
    for (const body of bodies) {
      if (!wake.includes(body.slice(0, 7))) continue;
      expect(wake).toContain(body);
      delivered.push(body);
    }
    // Reconcile on a check before the next ordinary wake is due.
    await runSeatTickCheck(DESTINATION, rig.deps);
    expect(rig.sent).toHaveLength(i + 1);
    expect(pendingSeatAgenda(DESTINATION, 10).map(item => item.text)).toEqual(bodies.slice(delivered.length));
    options.now! += 65 * MINUTE;
  }
  expect(rig.sent.length).toBeGreaterThan(1);
  expect(delivered).toEqual(bodies);
}));

test("ordinary messages and existing urgent agenda receipts keep their tick wake", () => isolated(async project => {
  designate(project, LEGATUS);
  const destination = designate(DESTINATION, destinationWorker);
  const send = async (clientMessageId: string, text: string, urgent: boolean) => {
    const response = await messagePOST(request("/api/orchestrator/message", "POST", { project: DESTINATION, clientMessageId, text, urgent }));
    expect(response.status).toBe(202);
    return await response.json() as { operationId: string };
  };
  const options: Parameters<typeof harness>[0] = { seat: destination, turn: "busy",
    seatActivity: { lifecycle: "running" }, now: NOW + 65 * MINUTE,
    settings: defaultSeatTickSettings(DESTINATION) };
  const rig = withAgenda(harness(options));
  const ordinary = await send("ordinary-message", "Review the approved plan.", false);
  expect(await send("ordinary-message", "Review the approved plan.", false)).toEqual(ordinary);
  expect((await runSeatTickCheck(DESTINATION, rig.deps))?.verdict).toBe("skipped");
  expect(rig.sent).toHaveLength(0);
  expect(legatusMessageReceipt(ordinary.operationId)).toMatchObject({ state: "queued", reason: expect.stringContaining("ordinary wake") });

  const urgent = await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: "urgent-message",
    text: "Review the release hold.", urgent: true });
  options.delivery = { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "fixture-urgent" };
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(rig.sent).toHaveLength(1);
  expect(rig.sent[0]).toMatchObject({ policy: "queue", origin: { role: "legatus", conversationId: LEGATUS } });
  expect(rig.sent[0]!.text).toContain("Review the release hold.");
  expect(legatusMessageReceipt(urgent.operationId)?.state).toBe("queued");
  options.wakeState = "landed";
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(rig.sent).toHaveLength(1);
  expect(legatusMessageReceipt(urgent.operationId)?.state).toBe("delivered");
  expect(legatusMessageReceipt(ordinary.operationId)?.state).toBe("queued");

  options.turn = "idle";
  options.now! += 60 * MINUTE;
  options.delivery = { ok: true, target: "structured", outcome: "delivered", structured: true };
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(rig.sent).toHaveLength(2);
  expect(rig.sent[1]!.text).toContain("Review the approved plan.");
}));

test("an old restriction and a fresh order hold on urgent wakes: whole when new, changed or compacted, else one line", () => isolated(async project => {
  const { LLV_ROLE_MEMORY: memory } = process.env;
  process.env.LLV_ROLE_MEMORY = "off"; // No learning, no curator pass and no selection takes part.
  const database = path.join(process.env.LLV_STATE_DIR!, "state.sqlite");
  const transcript = path.join(process.env.LLV_STATE_DIR!, `orders-seat-${fixtureSequence}.jsonl`);
  fs.writeFileSync(transcript, "");
  designate(project, LEGATUS);
  const options: Parameters<typeof harness>[0] = { seat: designate(DESTINATION, destinationWorker), turn: "busy", seatActivity: { lifecycle: "running" },
    now: NOW + 65 * MINUTE, settings: { ...defaultSeatTickSettings(DESTINATION), reason: "Read the incoming chat.",
      instructionLines: [{ text: "Read the incoming chat.", author: { kind: "gateway", conversationId: null, project: null, seatEpoch: null }, at: AT }] }, stateFile: path.join(process.env.LLV_STATE_DIR!, `orders-${fixtureSequence}.json`) };
  let sequence = 0;
  const give = (words: string, minutesAgo: number, of = DESTINATION, until: string | null = null) => {
    const at = new Date(options.now! - minutesAgo * MINUTE).toISOString();
    using db = new Database(database);
    db.transaction(() => {
      const withinBound = orderBound(db, of, options.now!, ids => ids, () => true);
      const { decisionId } = recordChatDecision(db, { project: of, conversationId: destinationWorker, answeredBy: "operator", question: words, decision: words,
        message: { messageRef: `orders-${fixtureSequence}-${++sequence}`, clientMessageId: "fixture", at, quote: words, voice: false } }, at);
      recordOrder(db, { decisionId, givenBy: "operator", recordedAt: at, ends: [], endedNotes: [], reaches: () => true,
        terms: { scope: "project", project: of, taskId: null, term: until ? "date" : "changed", until, about: null } });
      withinBound();
    })();
  };
  let readable = true, rig!: ReturnType<typeof harness>;
  const seatRig = () => {
    rig = withAgenda(harness(options));
    rig.deps.sources!.operatorOrders = of => { if (!readable) throw new Error("fixture database is busy"); return readOrdersInForce(of, options.now!); };
    rig.deps.sources!.seatCompaction = () => compactionMark(transcript);
  };
  const urgentWake = async (text: string) => {
    options.now! += 5 * MINUTE;
    options.wakeState = undefined;
    options.delivery = { ok: true, target: "structured", outcome: "queued", structured: true, operationId: `fixture-${++sequence}` };
    await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: `urgent-orders-${fixtureSequence}-${sequence}`, text, urgent: true });
    const before = rig.sent.length;
    await runSeatTickCheck(DESTINATION, rig.deps);
    expect(rig.sent).toHaveLength(before + 1);
    options.wakeState = "landed";
    await runSeatTickCheck(DESTINATION, rig.deps);
    const sent = rig.sent.at(-1)!.text;
    expect(sent).toContain(text);
    // The operator's instructions for every wake reach this one too.
    expect(sent).toContain("Operator instructions for every wake:\nRead the incoming chat.");
    return sent;
  };
  const start = async () => await learnedRulesForLaunchProfile({ learnedRules: { project: DESTINATION, roleId: "orchestrator" } }) ?? "";
  const old = "Never delete customer backups.", fresh = "Answer in short sentences.";
  try {
    setSystemTime(new Date(options.now!));
    give(old, 9 * 24 * 60);
    give("Work through the weekend.", 8 * 24 * 60, DESTINATION, new Date(options.now! - 60 * MINUTE).toISOString());
    give("Never call the other customer.", 60, "agenda-outside");
    // Fill the list to its bound; the last one is refused.
    expect(() => { for (let n = 1; n <= 40; n += 1) give(`Send report ${n} on Monday ${"with every number it rests on ".repeat(8)}`, 30); }).toThrow("6000 characters");
    seatRig();
    const holds = (text: string) => { for (const words of [old, "Send report 1 on Monday"]) expect(text).toContain(words); for (const gone of ["weekend", "other customer"]) expect(text).not.toContain(gone); };
    holds(await start());
    const first = await urgentWake("Review the release hold.");
    holds(first);
    const count = readOrdersInForce(DESTINATION, options.now!).length;
    expect(first.match(/^- o_/gmu)).toHaveLength(count);
    const line = `Orders in force: ${count}, list `;
    expect(first).toContain(line);

    // Shown already: the number and the version alone.
    const second = await urgentWake("Look at the queue.");
    expect(second).toContain(line);
    expect(second).not.toContain(old);
    const version = (text: string) => /in force: \d+, list ([0-9a-f]{8})/u.exec(text)![1];
    expect(version(second)).toBe(version(first));

    // The chat was compacted, so the list is said again.
    fs.appendFileSync(transcript, `${JSON.stringify({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "manual" } })}\n`);
    holds(await urgentWake("Look at the queue again."));
    expect(await urgentWake("Look at it once more.")).not.toContain(old);

    // Unreadable: the wake says so, and the next one tells no less than before.
    readable = false;
    const blind = await urgentWake("Check the deploy.");
    expect(blind).toContain("The operator's orders could not be read.");
    readable = true;

    // One order struck out and one given a minute ago: another version, whole.
    { using db = new Database(database);
      db.query("UPDATE operator_decisions SET order_struck_at = ? WHERE question LIKE 'Send report 2 %' OR question LIKE 'Send report 3 %'").run(new Date(options.now!).toISOString()); }
    give(fresh, 1);
    const changed = await urgentWake("Start the next task.");
    for (const words of [old, fresh]) expect(changed).toContain(words);
    expect(changed).not.toContain("Send report 2 ");
    expect(version(changed)).not.toBe(version(first));

    // Another seat starts with the list and is shown it by its own first wake.
    destinationWorker = `${destinationWorker}_next`;
    options.seat = designate(DESTINATION, destinationWorker);
    seatRig();
    setSystemTime(new Date(options.now!));
    for (const text of [await start(), await urgentWake("Take over.")]) for (const words of [old, fresh]) expect(text).toContain(words);
  } finally {
    setSystemTime();
    if (memory === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = memory;
  }
}));

test("an urgent Legatus message queues while a delivered wake still owes its response", () => isolated(async project => {
  designate(project, LEGATUS);
  const destination = designate(DESTINATION, destinationWorker);
  const send = async (clientMessageId: string, text: string, urgent: boolean) => {
    const response = await messagePOST(request("/api/orchestrator/message", "POST", { project: DESTINATION, clientMessageId, text, urgent }));
    expect(response.status).toBe(202);
    return await response.json() as { operationId: string };
  };
  const priorResponse = { clientMessageId: "prior-delivered-wake", operationId: "prior-operation",
    conversationId: destinationWorker, seatEpoch: destination.seatEpoch,
    deliveredAt: new Date(NOW + 60 * MINUTE).toISOString(), progressAt: new Date(NOW + 64 * MINUTE).toISOString(),
    boundMs: 20 * MINUTE, action: "pending" as const };
  const stateFile = path.join(process.env.LLV_STATE_DIR!, "legatus-existing-wake.json");
  const options: Parameters<typeof harness>[0] = { seat: destination, stateFile, turn: "busy",
    seatActivity: { lifecycle: "running" }, now: NOW + 65 * MINUTE,
    state: { wakeResponse: priorResponse }, settings: defaultSeatTickSettings(DESTINATION) };
  writeSeatTickState(DESTINATION, { ...emptySeatTickState(), seatEpoch: destination.seatEpoch, wakeResponse: priorResponse }, stateFile);
  const rig = withAgenda(harness(options));
  rig.deps.sources!.wakeResponse = async () => ({ answered: false });
  const ordinary = await send("pending-ordinary-message", "Review the approved plan.", false);
  const urgent = await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: "pending-urgent-message",
    text: "Review the release hold.", urgent: true });

  options.delivery = { ok: false, outcome: "failed", status: 503, error: "temporarily unavailable", admission: "refused" };
  options.wakeState = "absent";
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(rig.sent).toHaveLength(1);
  expect(readSeatTickState(DESTINATION, stateFile).outstandingWake?.dispatch?.state).toBe("refused");
  expect(legatusMessageReceipt(urgent.operationId)?.state).toBe("queued");

  options.now! += 5 * MINUTE;
  options.delivery = { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "fixture-pending-urgent" };
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(rig.sent).toHaveLength(2);
  expect(rig.sent[1]).toMatchObject({ clientMessageId: rig.sent[0]!.clientMessageId, text: rig.sent[0]!.text,
    policy: "queue", origin: { role: "legatus", conversationId: LEGATUS } });
  expect(rig.sent[1]!.text).toContain("Review the release hold.");
  expect(readSeatTickState(DESTINATION, stateFile).wakeResponse).toEqual(priorResponse);
  expect(legatusMessageReceipt(urgent.operationId)?.state).toBe("queued");
  expect(legatusMessageReceipt(ordinary.operationId)?.state).toBe("queued");

  options.wakeState = "landed";
  await runSeatTickCheck(DESTINATION, rig.deps);
  expect(rig.sent).toHaveLength(2);
  expect(legatusMessageReceipt(urgent.operationId)?.state).toBe("delivered");
  expect(legatusMessageReceipt(ordinary.operationId)?.state).toBe("queued");
  expect(pendingSeatAgenda(DESTINATION, 10).map(row => row.id)).toContain(ordinary.operationId);
  expect(readSeatTickState(DESTINATION, stateFile).wakeResponse).toEqual(priorResponse);
}));

test("the ordinary task tools follow the current designation through creation, replay and succession", () => isolated(async project => {
  let caller = LEGATUS;
  const { grant, revoke, owner, member, store } = memberSeat(project);
  const domain = { ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: caller, role: "legatus" as const }),
    callerAttribution: () => ({ kind: "agent" as const, conversationId: caller, role: "legatus" }),
  };
  const openService = () => withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, domain), new MemoryMcpReceiptStore()), domain);
  const service = openService();
  const create = { clientRequestId: "seat-own-work", full: true, text: "Check the next run",
    dueAt: new Date(NOW + 60 * MINUTE).toISOString(), dueTz: "UTC" };
  setSystemTime(NOW);
  const changedBy = { kind: "operator" as const };
  try {
    expect(updateOperatorSettings({ legatus: { enabled: true, changedBy } }, AT)).toBeTruthy();
    const { admitReservedLaunch } = await import("@/lib/tasks/launchMembership");
    expect(() => admitReservedLaunch({ role: "legatus", engine: "codex", cwd: undefined, explicitProject: project, clientAttemptId: "forged" },
      { launchId: "forged", conversationId: "conversation_stranger" }, () => {})).toThrow("service task");
    const created = await service.callTool("create_task", create);
    expect(created).toMatchObject({ ok: true, task: { project, text: create.text } });
    if (!created.ok) throw new Error(created.error);
    const taskId = String(created.taskId);
    expect(await service.callTool("create_task", create)).toMatchObject({ ok: true, taskId, replayed: true });
    expect(await openService().callTool("create_task", create)).toMatchObject({ ok: true, taskId, replay: true, replayed: false });
    const read = { taskId, full: true, clientRequestId: "read-own-work" };
    expect(await service.callTool("get_task", read)).toMatchObject({ ok: true, task: { id: taskId, project } });
    for (const scope of [{}, { project }]) {
      expect(await service.callTool("list_tasks", { ...scope, full: true })).toMatchObject({ ok: true, tasks: [{ id: taskId }] });
    }
    const change = { taskId, full: true, clientRequestId: "hold-own-work", hold: { kind: "postponed", note: "Wait for the next run", until: create.dueAt } };
    expect(await service.callTool("update_task", change)).toMatchObject({ ok: true, task: { hold: change.hold } });
    const screen = async (id: string) => {
      const session = mintSession(store, id, "passkey", { surface: "desktop", browser: "other" });
      const response = await legatusGET(new NextRequest("http://localhost/api/legatus", {
        headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${session.value}` },
      }));
      expect(response.status).toBe(200);
      return (await response.json()).tasks;
    };
    expect(await screen(owner.id)).toMatchObject([{ id: taskId, project, hold: change.hold }]);
    expect(await screen(member.id)).toEqual([]);
    const { taskFilesDependencies } = await import("@/lib/taskFiles/dependencies");
    const { pipelineTaskLinkError } = await import("@/lib/pipelines/store");
    const { spawnTaskProjectError } = await import("@/lib/agent/spawnAdmission");
    const { loadPrototypeTask } = await import("@/lib/tasks/store");
    const { orderTask } = await import("@/lib/decisions/orderReads");
    expect(orderTask(taskId)).toBeNull();
    expect(taskFilesDependencies().task(taskId)).toBeNull();
    expect(loadPrototypeTask(taskId)).toBeNull();
    expect(spawnTaskProjectError(taskId, "/work")).toEqual(spawnTaskProjectError("absent", "/work"));
    expect(pipelineTaskLinkError({ project: DESTINATION }, [taskId], loadTasks()))
      .toEqual(pipelineTaskLinkError({ project: DESTINATION }, [taskId], []));
    const { productionObserverSources } = await import("@/lib/mcp/observer/sources");
    expect(await productionObserverSources().legatusScreen(() => true, true)).toMatchObject({ tasks: [] });
    revoke();
    expect((await service.callTool("get_task", read)).ok).toBe(false);
    expect((await service.callTool("update_task", change)).ok).toBe(false);
    expect(seatAgendaAuthorized(project, caller, ["reminder:waiting:fixture"])).toBe(false);
    grant();
    const successor = "conversation_service_tasks_successor";
    designate(project, successor);
    expect((await service.callTool("get_task", read)).ok).toBe(false);
    expect((await service.callTool("update_task", change)).ok).toBe(false);
    expect((await service.callTool("create_task", create)).ok).toBe(false);
    caller = successor;
    expect(await service.callTool("get_task", read)).toMatchObject({ ok: true, task: { id: taskId, hold: change.hold } });
    const successorCreate = { ...create, text: "Check the successor's run" };
    const createdBySuccessor = await service.callTool("create_task", successorCreate);
    expect(createdBySuccessor).toMatchObject({ ok: true, task: { project, text: successorCreate.text }, replay: false });
    if (!createdBySuccessor.ok) throw new Error(createdBySuccessor.error);
    const successorTaskId = String(createdBySuccessor.taskId);
    expect(successorTaskId).not.toBe(taskId);
    expect(await service.callTool("update_task", { taskId, clientRequestId: "finish-inherited", status: "done", full: true }))
      .toMatchObject({ ok: true, task: { id: taskId, status: "done" } });
    expect(await screen(owner.id)).toEqual(expect.arrayContaining([expect.objectContaining({ id: taskId, status: "done" })]));
    expect(await openService().callTool("create_task", successorCreate)).toMatchObject({ ok: true, taskId: successorTaskId, replay: true });
    expect(new Set(loadLegatusTasks(project).map(row => row.id))).toEqual(new Set([taskId, successorTaskId]));
  } finally {
    updateOperatorSettings({ legatus: { enabled: false, changedBy } }, AT);
    setSystemTime();
  }
}));

test.each([true, false])("the installation switch fences task reads, receipts and writes (member-bound: %s)", bound => isolated(async project => {
  if (bound) memberSeat(project);
  else designate(project, LEGATUS);
  const domain = { ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: LEGATUS, role: "legatus" as const }),
    callerAttribution: () => ({ kind: "agent" as const, conversationId: LEGATUS, role: "legatus" }),
  };
  const receipts = new MemoryMcpReceiptStore();
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, domain), receipts), domain);
  const changedBy = { kind: "operator" as const };
  const switchTo = (enabled: boolean) => {
    expect(updateOperatorSettings({ legatus: { enabled, changedBy } }, AT)?.legatus?.enabled).toBe(enabled);
  };
  const create = { clientRequestId: "create-before-switch", full: true, text: "Review the run",
    dueAt: new Date(NOW + 60 * MINUTE).toISOString(), dueTz: "UTC" };
  setSystemTime(NOW);
  try {
    switchTo(true);
    const created = await service.callTool("create_task", create);
    if (!created.ok) throw new Error(created.error);
    const taskId = String(created.taskId);
    const read = { taskId, full: true, clientRequestId: "read-before-switch" };
    const update = { taskId, full: true, clientRequestId: "update-after-switch", text: "Change the task" };
    const newCreate = { ...create, clientRequestId: "fresh-after-switch" };
    expect(await service.callTool("get_task", read)).toMatchObject({ ok: true });
    const before = loadLegatusTasks(project);
    switchTo(false);
    expect(await service.callTool("get_task", read)).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(await service.callTool("get_task", { taskId })).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(await service.callTool("list_tasks", {})).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(await service.callTool("create_task", newCreate)).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(await service.callTool("update_task", update)).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(loadLegatusTasks(project)).toEqual(before);
    switchTo(true);
    const originalClaim = receipts.claim.bind(receipts);
    for (const [tool, args] of [["get_task", read], ["create_task", newCreate], ["update_task", update]] as const) {
      const claim = spyOn(receipts, "claim").mockImplementationOnce((...claimArgs) => {
        const answer = originalClaim(...claimArgs);
        switchTo(false);
        switchTo(true);
        return answer;
      });
      try {
        expect(await service.callTool(tool, args)).toMatchObject({ ok: false, code: "workspace_forbidden" });
        expect(claim).toHaveBeenCalledTimes(1);
        expect(loadLegatusTasks(project)).toEqual(before);
      } finally { claim.mockRestore(); }
    }
    expect(await service.callTool("get_task", read)).toMatchObject({ ok: true, replayed: true });
    expect(await service.callTool("create_task", newCreate)).toMatchObject({ ok: true });
    expect(await service.callTool("update_task", update)).toMatchObject({ ok: true, task: { text: update.text } });
    expect(loadLegatusTasks(project)).toHaveLength(2);
  } finally {
    switchTo(false);
    setSystemTime();
  }
}));

test.each([true, false])("link_task_to_pipeline protects service tasks and their receipts (member-bound: %s)", bound => isolated(async project => {
  if (bound) memberSeat(project);
  else designate(project, LEGATUS);
  let caller = "conversation_assignment_worker";
  const pipeline = pipelineRecord({ id: "fixture-assignment-pipeline", state: "running",
    createdAt: AT, movedAt: null, project: DESTINATION, src: destinationWorker }) as unknown as Pipeline;
  const domain = { ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: caller, role: caller === LEGATUS ? "legatus" as const : "builder" as const }),
    callerAttribution: () => ({ kind: "agent" as const, conversationId: caller, role: caller === LEGATUS ? "legatus" as const : "builder" as const }),
    workspaceProject: () => DESTINATION,
    pipelineSelectionSource: undefined,
    readPipelineRecord: (id: string) => id === pipeline.id ? pipeline : null,
  };
  const changedBy = { kind: "operator" as const };
  const switchTo = (enabled: boolean) => updateOperatorSettings({ legatus: { enabled, changedBy } }, AT);
  let changeBeforeWrite = false;
  const receipts = new MemoryMcpReceiptStore();
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings({
    getPipelines: () => {
      if (changeBeforeWrite) { switchTo(false); switchTo(true); }
      return { pipelines: [pipeline] };
    },
    mutateTasks,
    isoNow: () => AT,
  }, undefined, domain), receipts), domain);
  const privateTask = { id: "service-assignment-fixture", project, status: "inbox" as const, placement: "unplaced" as const,
    assignments: [], text: "Service assignment fixture", createdAt: AT, updatedAt: AT };
  const ordinaryTask = { ...privateTask, id: "ordinary-assignment-fixture", project: DESTINATION, text: "Ordinary assignment fixture" };
  const args = { taskId: privateTask.id, pipelineId: pipeline.id, clientRequestId: "service-assignment-receipt", full: true };
  const link = (request = args) => service.callTool("link_task_to_pipeline", request);
  const refuse = async (result: ReturnType<typeof link>) => {
    const reply = await result;
    expect(reply).toMatchObject({ ok: false });
    expect(reply).not.toHaveProperty("task");
    expect(reply).not.toHaveProperty("revision");
    expect(reply).not.toHaveProperty("conversationId");
    expect(reply).not.toHaveProperty("transcriptPath");
    expect(JSON.stringify(reply)).not.toContain(privateTask.text);
  };
  setSystemTime(NOW);
  try {
    switchTo(true);
    saveTasks([privateTask, ordinaryTask]);
    const before = loadLegatusTasks(project);
    for (const [tool, input] of [
      ["get_task", { full: true }],
      ["update_task", { text: "Forged edit" }],
      ["link_task_to_pipeline", { pipelineId: pipeline.id, full: true }],
    ] as const) {
      const probe = async (taskId: string) => {
        const response = await service.callTool(tool, { ...input, taskId, clientRequestId: "probe-" + tool + "-" + taskId });
        if (response.ok) throw new Error("private task access");
        return [response.error, response.code, response.details, response.retryable];
      };
      expect(await probe(privateTask.id)).toEqual(await probe("missing"));
    }
    await refuse(service.callTool("get_task", { taskId: privateTask.id, full: true }));
    await refuse(link());
    expect(loadLegatusTasks(project)).toEqual(before);
    expect(await link({ ...args, taskId: ordinaryTask.id, clientRequestId: "ordinary-assignment-receipt" }))
      .toMatchObject({ ok: true, task: { status: "assigned" } });

    caller = LEGATUS;
    changeBeforeWrite = true;
    await refuse(link());
    changeBeforeWrite = false;
    expect(loadLegatusTasks(project)).toEqual(before);
    expect(await link()).toMatchObject({ ok: true, task: { status: "assigned", assignments: [{ state: "handoff", conversationId: destinationWorker }] } });
    expect(await link()).toMatchObject({ ok: true, replayed: true });
    const linked = loadLegatusTasks(project);
    caller = "conversation_assignment_worker";
    await refuse(link());
    caller = LEGATUS;
    switchTo(false);
    await refuse(link());
    await refuse(link({ ...args, clientRequestId: "service-assignment-switch-off" }));
    switchTo(true);
    const claim = receipts.claim.bind(receipts);
    const duringReplay = spyOn(receipts, "claim").mockImplementationOnce((...claimArgs) => {
      const answer = claim(...claimArgs);
      switchTo(false);
      switchTo(true);
      return answer;
    });
    try { await refuse(link()); }
    finally { duringReplay.mockRestore(); }
    expect(loadLegatusTasks(project)).toEqual(linked);
    expect(await link()).toMatchObject({ ok: true, replayed: true });

    const complete = receipts.complete.bind(receipts);
    const duringCompletion = spyOn(receipts, "complete").mockImplementationOnce((...completeArgs) => {
      const answer = complete(...completeArgs);
      switchTo(false);
      return answer;
    });
    const completionRequest = { ...args, clientRequestId: "service-assignment-completion" };
    try { await refuse(link(completionRequest)); }
    finally { duringCompletion.mockRestore(); }
    switchTo(true);
    expect(await link(completionRequest)).toMatchObject({ ok: true, replayed: true });
  } finally {
    switchTo(false);
    setSystemTime();
  }
}));

test("service task reminders wait for the installation switch and withdraw stale queued wakes", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const changedBy = { kind: "operator" as const };
  const switchTo = (enabled: boolean) => updateOperatorSettings({ legatus: { enabled, changedBy } }, AT);
  const title = "Service reminder fixture";
  saveTasks([{ id: "service-reminder-fixture", project, status: "inbox", placement: "unplaced",
    assignments: [], text: title, createdAt: AT, updatedAt: AT, dueAt: new Date(NOW + MINUTE).toISOString(), dueTz: "UTC" }]);
  let submissions = 0;
  const options: Parameters<typeof harness>[0] & { stateFile: string; now: number } = {
    seat, stateFile: path.join(process.env.LLV_STATE_DIR!, "task-switch-wake.json"),
    now: NOW + 2 * MINUTE, settings: defaultSeatTickSettings(project),
    deliverWith: async () => ({ ok: true, target: "structured", outcome: "queued", structured: true,
      operationId: `service-reminder-operation-${++submissions}` }),
  };
  writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: seat.seatEpoch, lastWakeAt: AT }, options.stateFile);
  const rig = harness(options);
  rig.deps.sources!.legatusTasks = defaultSeatTickSources().legatusTasks;
  const wake = () => readSeatTickState(project, options.stateFile).outstandingWake;
  setSystemTime(NOW);
  try {
    switchTo(false);
    await runSeatTickCheck(project, rig.deps);
    expect(rig.sent).toEqual([]);
    expect(wake()).toBeNull();
    switchTo(true);
    await runSeatTickCheck(project, rig.deps);
    expect(rig.sent).toHaveLength(1);
    expect(rig.sent[0]!.text).toContain(title);
    const queued = wake()!;
    const grant = queued.commit.legatusTaskAuthority;
    expect(typeof grant).toBe("string");
    const origin = parseMessageOrigin(rig.sent[0]!.origin);
    expect(origin?.legatusTaskAuthority).toBe(grant);
    expect(seatAgendaAuthorized(project, LEGATUS, queued.commit.itemsShown!, grant)).toBe(true);

    switchTo(false);
    expect(seatAgendaAuthorized(project, LEGATUS, queued.commit.itemsShown!, grant)).toBe(false);
    switchTo(true);
    expect(seatAgendaAuthorized(project, LEGATUS, queued.commit.itemsShown!, grant)).toBe(false);
    options.now += MINUTE;
    await runSeatTickCheck(project, rig.deps);
    expect(rig.withdrawn.map(row => row.wake.clientMessageId)).toEqual([queued.clientMessageId]);
    expect(readSeatTickState(project, options.stateFile).itemsShown ?? []).toEqual([]);
    if (rig.sent.length === 1) {
      options.now += MINUTE;
      await runSeatTickCheck(project, rig.deps);
    }
    expect(rig.sent).toHaveLength(2);
    expect(rig.sent[1]!.text).toContain(title);
    expect(wake()?.clientMessageId).not.toBe(queued.clientMessageId);
    expect(wake()?.commit.legatusTaskAuthority).not.toBe(grant);
  } finally {
    switchTo(false);
    setSystemTime();
  }
}));

test.each(["admissionGuard", "recoveryAuthorityGuard"] as const)("a switch cycle fences a prepared service wake at %s", boundary => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const changedBy = { kind: "operator" as const };
  const switchTo = (enabled: boolean) => updateOperatorSettings({ legatus: { enabled, changedBy } }, AT);
  const title = "Service wake dispatch fixture";
  saveTasks([{ id: "service-dispatch-fixture", project, status: "inbox", placement: "unplaced",
    assignments: [], text: title, createdAt: AT, updatedAt: AT, dueAt: AT, dueTz: "UTC" }]);
  const options: Parameters<typeof harness>[0] = { seat,
    stateFile: path.join(process.env.LLV_STATE_DIR!, "task-dispatch-switch.json"),
    now: NOW + MINUTE, settings: defaultSeatTickSettings(project), wakeState: "absent" };
  writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: seat.seatEpoch, lastWakeAt: AT }, options.stateFile!);
  let dispatches = 0;
  const rig = harness({ ...options, deliverWith: async message => {
    await Promise.resolve();
    switchTo(false);
    switchTo(true);
    message[boundary]!();
    dispatches++;
    return { ok: true, target: "structured", outcome: "delivered", structured: true };
  } });
  rig.deps.sources!.legatusTasks = defaultSeatTickSources().legatusTasks;
  setSystemTime(NOW);
  try {
    switchTo(true);
    const refused = await runSeatTickCheck(project, rig.deps);
    expect(refused?.delivery?.outcome).toBe("legatus-project-scope-changed");
    expect(rig.sent).toHaveLength(1);
    expect(dispatches).toBe(0);
    expect(readSeatTickState(project, options.stateFile).itemsShown ?? []).toEqual([]);
  } finally {
    switchTo(false);
    setSystemTime();
  }
}));

test("Legatus decodes bounded reminder candidates and advances both queues on delivery", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const changedBy = { kind: "operator" as const };
  updateOperatorSettings({ legatus: { enabled: true, changedBy } }, AT);
  const size = 68;
  const numbered = (n: number) => String(n).padStart(3, "0");
  const common = { project, status: "inbox" as const, placement: "unplaced" as const, assignments: [],
    text: "Reminder backlog fixture", createdAt: AT, updatedAt: AT, dueTz: "UTC" };
  const overdue = Array.from({ length: size }, (_, n) => ({
    ...common, id: `overdue-${numbered(n)}`, ...(n === size - 1 ? { priority: "high" as const } : {}),
    dueAt: new Date(NOW - (size - n) * MINUTE).toISOString(),
    hold: { kind: "postponed" as const, by: "agent" as const, note: "Different release order",
      since: new Date(NOW - 120 * MINUTE).toISOString(), until: new Date(NOW - n * 1000).toISOString() },
  }));
  const holds = Array.from({ length: size }, (_, n) => ({
    ...common, id: `hold-${numbered(n)}`, dueAt: new Date(NOW + 60 * MINUTE).toISOString(),
    hold: { kind: "postponed" as const, by: "agent" as const, note: "Wait for the fixture",
      until: AT, since: new Date(NOW - (size - n) * MINUTE).toISOString() },
  }));
  saveTasks([...overdue, ...holds].reverse());
  const options = { seat, stateFile: path.join(process.env.LLV_STATE_DIR!, "bounded-task-wakes.json"),
    now: NOW + MINUTE, settings: defaultSeatTickSettings(project) };
  writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: seat.seatEpoch, lastWakeAt: AT }, options.stateFile);
  const rig = harness(options);
  const select = defaultSeatTickSources().legatusTasks!;
  const reads = spyOn(SqliteStateCollection.prototype, "get");
  rig.deps.sources!.legatusTasks = (...args) => {
    reads.mockClear();
    const rows = select(...args);
    expect(rows.filter(row => row.id.startsWith("overdue-")).length).toBeLessThanOrEqual(51);
    expect(rows.filter(row => row.id.startsWith("hold-")).length).toBeLessThanOrEqual(51);
    expect(reads.mock.calls.filter(([key]) => key.startsWith("t:")).length).toBeLessThanOrEqual(102);
    return rows;
  };
  const dueOrder: string[] = [];
  const holdOrder: string[] = [];
  try {
    for (let page = 0; page < size && (dueOrder.length < size || holdOrder.length < size); page++) {
      const before = rig.sent.length;
      await runSeatTickCheck(project, rig.deps);
      expect(rig.sent).toHaveLength(before + 1);
      const text = rig.sent.at(-1)!.text;
      dueOrder.push(...Array.from(text.matchAll(/^- (overdue-\d{3}) \|/gm), match => match[1]!));
      holdOrder.push(...Array.from(text.matchAll(/^- (hold-\d{3}) \|/gm), match => match[1]!));
      options.now += 1_000;
    }
    expect(dueOrder).toEqual([overdue.at(-1)!.id, ...overdue.slice(0, -1).map(row => row.id)]);
    expect(holdOrder).toEqual(holds.map(row => row.id));
    // A renewed hold that elapses again is a new reminder inside the repeat window.
    const renewedUntil = new Date(options.now - 1_000).toISOString();
    mutateTasks(tasks => ({ tasks: tasks.map(task => task.id === holds[0]!.id
      ? { ...task, hold: { ...task.hold!, until: renewedUntil } } : task), result: null }));
    const beforeRenewal = rig.sent.length;
    await runSeatTickCheck(project, rig.deps);
    expect(rig.sent).toHaveLength(beforeRenewal + 1);
    expect(Array.from(rig.sent.at(-1)!.text.matchAll(/^- (hold-\d{3}) \|/gm), match => match[1])).toEqual([holds[0]!.id]);
  } finally {
    reads.mockRestore();
    updateOperatorSettings({ legatus: { enabled: false, changedBy } }, AT);
  }
}));

test("a successor receives overdue work, released holds and unstarted work before its deadline", () => isolated(async project => {
  const changedBy = { kind: "operator" as const };
  updateOperatorSettings({ legatus: { enabled: true, changedBy } }, AT);
  try {
    designate(project, LEGATUS);
    const task = { project, status: "inbox" as const, placement: "unplaced" as const, assignments: [],
      text: "Follow up", createdAt: AT, updatedAt: AT, dueAt: AT, dueTz: "UTC" };
    const hold = { by: "agent" as const, kind: "postponed" as const, since: AT, note: "Wait for the run", until: new Date(NOW + 2 * MINUTE).toISOString() };
    saveTasks([{ ...task, id: "due-work" }, { ...task, id: "held-work", hold, dueAt: new Date(NOW + 600 * MINUTE).toISOString() },
      { ...task, id: "unstarted-work", chosen: true, dueAt: new Date(NOW + 600 * MINUTE).toISOString() },
      { ...task, id: "other-seat-work", project: DESTINATION }]);
    const successor = designate(project, "conversation_task_successor");
    const options = { seat: successor, stateFile: path.join(process.env.LLV_STATE_DIR!, "task-wake-state.json"),
      now: NOW + MINUTE, settings: defaultSeatTickSettings(project) };
    writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: successor.seatEpoch, lastWakeAt: AT }, options.stateFile);
    const rig = harness(options);
    rig.deps.sources!.legatusTasks = defaultSeatTickSources().legatusTasks;
    await runSeatTickCheck(project, rig.deps);
    expect(rig.sent).toHaveLength(1);
    expect(rig.sent[0]!.text).toContain("due-work");
    expect(rig.sent[0]!.text).not.toContain("held-work");
    expect(rig.sent[0]!.text).not.toContain("unstarted-work");
    expect(rig.sent[0]!.text).not.toContain("other-seat-work");
    options.now = NOW + 2 * MINUTE;
    await runSeatTickCheck(project, rig.deps);
    expect(rig.sent).toHaveLength(2);
    expect(rig.sent[1]!.text).toContain("held-work");
    expect(rig.sent[1]!.text).not.toContain("due-work");
    options.now = NOW + 120 * MINUTE;
    await runSeatTickCheck(project, rig.deps);
    expect(rig.sent).toHaveLength(3);
    expect(rig.sent[2]!.text).toContain("unstarted-work | unstarted 2h");
    expect(rig.sent[2]!.text).not.toContain("due-work");
    expect(rig.sent[2]!.text).not.toContain("held-work");
    const shown = readSeatTickState(project, options.stateFile).itemsShown ?? [];
    expect(rig.deps.sources!.legatusTasks!(project, options.now, successor.conversationId, shown).map(row => row.id)).not.toContain("unstarted-work");
  } finally {
    updateOperatorSettings({ legatus: { enabled: false, changedBy } }, AT);
  }
}));

test("a member-scoped Legatus sees and relays only projects in that member's reach", () => isolated(async project => {
  const { seat: legatusSeat, revoke } = memberSeat(project);
  designate(DESTINATION, destinationWorker);
  designate("agenda-outside", "conversation_agenda_outside");
  const publish = (target: string) => publishPrototype({ clientRequestId: target, title: "Choose a layout", questions },
    null, { conversationId: destinationWorker }, target);
  const outside = await publish("agenda-outside");
  const dismissed = await publish(DESTINATION);
  const [selected] = pendingSeatAgenda(project, 1);
  expect(selected?.ref).toBe(dismissed.id);
  await dismissAttention({ kind: "prototype", taskId: null, reviewId: dismissed.id }, { kind: "operator", surface: "desktop" });
  expect(seatAgendaAuthorized(project, LEGATUS, [agendaVersionFor(selected!)])).toBe(false);
  const reserved = await publishPrototype({ clientRequestId: "operator-choice", title: "Operator choice", questions },
    null, { conversationId: destinationWorker }, DESTINATION);
  mutatePrototypeRound(null, reserved.id, round => { round.questions![0]!.skippable = false; });
  const allowed = await publishPrototype({ clientRequestId: "next-layout", title: "Choose the next layout", questions },
    null, { conversationId: destinationWorker }, DESTINATION);
  expect(pendingSeatAgenda(project, 1).map(row => row.ref)).toEqual([allowed.id]);
  const stateFile = path.join(process.env.LLV_STATE_DIR!, "member-legatus-state.json");
  writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: legatusSeat.seatEpoch }, stateFile);
  const options: Parameters<typeof harness>[0] = { seat: legatusSeat, stateFile, turn: "idle", now: NOW + MINUTE,
    settings: defaultSeatTickSettings(project) };
  const rig = withAgenda(harness(options));
  const tick = await runSeatTickCheck(project, rig.deps);
  expect(tick?.delivery?.outcome).toBe("delivered");
  expect(tick?.verdict).toBe("wake");
  expect(rig.sent).toHaveLength(1);
  expect(rig.sent[0]!.text).toContain(DESTINATION);
  expect(rig.sent[0]!.text).not.toContain("agenda-outside");
  expect(rig.sent[0]!.text).toContain(allowed.id);
  expect(rig.sent[0]!.text).not.toContain(dismissed.id);
  expect(rig.sent[0]!.text).not.toContain(reserved.id);
  await runSeatTickCheck(project, rig.deps);
  expect(rig.sent).toHaveLength(1);

  await expect(queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: "member-legatus-allowed",
    text: "Reachable request", urgent: false })).resolves.toMatchObject({ outcome: "accepted" });
  await expect(queueLegatusMessage({ conversationId: LEGATUS, project: "agenda-outside", clientMessageId: "member-legatus-outside",
    text: "Outside request", urgent: false })).rejects.toBeInstanceOf(SeatAgendaRefusal);
  expect(pendingSeatAgenda("agenda-outside", 10)).toEqual([]);
  const settings = viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    callerAttribution: () => ({ kind: "agent", conversationId: LEGATUS, role: "legatus" }),
  }).seat_tick_settings!;
  await expect(settings({ project: "agenda-outside", clientRequestId: "scoped-seat-settings" })).rejects.toThrow("outside its member");
  const taskRows = [
    { id: "reachable-task", project: DESTINATION, status: "inbox", placement: "unplaced", text: "Reachable" },
    { id: "outside-task", project: "agenda-outside", status: "inbox", placement: "unplaced", text: "Outside" },
  ];
  const dependencies = {
    ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: LEGATUS, role: "legatus" as const }),
    callerAttribution: () => ({ kind: "agent" as const, conversationId: LEGATUS, role: "legatus" as const }),
    workspaceProject: (id: string) => id === LEGATUS ? project : id === destinationWorker ? DESTINATION : null,
    taskSelectionSource: () => null as never,
    listTaskRecords: () => taskRows as never,
    loadTasks: () => taskRows as never,
  };
  const bindings = viewerMcpBindings(undefined, { post: async (target, body) => {
    const response = await messagePOST(request(target, "POST", body));
    expect(response.status).toBe(202);
    return response.json();
  } }, dependencies);
  const service = withWorkspaceMcpFence(createMcpToolService(bindings, new MemoryMcpReceiptStore()), dependencies);
  const board = (target: string) => service.callTool("list_tasks", { project: target });
  const relay = (target: string, key: string) => service.callTool("send_message_to_orchestrator",
    { project: target, text: "Check the approved plan.", clientRequestId: key });
  await expect(board(DESTINATION)).resolves.toMatchObject({ ok: true, tasks: [{ id: "reachable-task" }] });
  await expect(board("agenda-outside")).resolves.toMatchObject({ ok: false, code: "workspace_forbidden" });
  await expect(relay(DESTINATION, "reachable-relay")).resolves.toMatchObject({ ok: true, state: "queued", operationId: expect.any(String) });
  await expect(relay("agenda-outside", "outside-relay")).resolves.toMatchObject({ ok: false, code: "workspace_forbidden" });
  revoke();
  await expect(board(DESTINATION)).resolves.toMatchObject({ ok: false, code: "workspace_forbidden" });
  await expect(relay(DESTINATION, "revoked-relay")).resolves.toMatchObject({ ok: false, code: "workspace_forbidden" });
  using receipts = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  const pending = receipts.query<{ pending: number }, [string]>("SELECT pending FROM seat_agenda WHERE ref = ?");
  expect(pending.get(allowed.id)?.pending).toBe(0);
  expect(pending.get(outside.id)?.pending).toBe(1);
  expect(receipts.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM seat_agenda WHERE target = 'agenda-outside' AND kind = 'legatus-message' AND sender = ?").get(LEGATUS)?.count).toBe(0);
}));

test("an installation designation preserves the adopted conversation's form reach through delivery", () => isolated(async project => {
  const { workspace, member, revoke } = memberSeat(project);
  const fixture = childFixture("adopted-legatus");
  setAgentRegistryForTests(fixture.registry);
  try {
    fixture.registry.reconcileConversations([{ engine: "claude", path: fixture.seat.path!, accountId: null,
      launchProfile: emptyLaunchProfile({ cwd: fixture.cwd, workspace: { memberId: member.id, workspaceId: workspace } }),
      turn: { state: "idle", source: "empty", terminalAt: null }, observedAt: AT }]);
    LEGATUS = fixture.seat.conversationId;
    const seat = designate(project, LEGATUS);
    const publish = (target: string) => publishPrototype({ title: "Choose a layout", clientRequestId: target, questions },
      null, { conversationId: destinationWorker }, target);
    const outside = await publish("agenda-outside");
    const allowed = await publish(DESTINATION);
    const dependencies = { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker" as const, conversationId: LEGATUS, role: null }) };
    const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, formRouteControl(), dependencies),
      new MemoryMcpReceiptStore()), dependencies);
    expect(await service.callTool("read_prototype_review", { reviewId: outside.id })).toMatchObject({ ok: false });
    expect(pendingSeatAgenda(project, 1)).toMatchObject([{ ref: allowed.id, text: expect.stringContaining(questions[0]!.text) }]);
    const rig = withAgenda(harness({ seat, stateFile: fixture.stateFile, turn: "idle", now: NOW + MINUTE, settings: defaultSeatTickSettings(project) }));
    let admissions = 0;
    rig.deps.ownsTraffic = async () => { admissions++; revoke(); return true; };
    await runSeatTickCheck(project, rig.deps);
    expect(admissions).toBe(1);
    expect(rig.sent).toHaveLength(0);
    expect(pendingSeatAgenda(project, 10)).toEqual([]);
  } finally {
    setAgentRegistryForTests(null);
    fixture.registry.close();
  }
}));

test("an oversized leading form lands its full review pointer and advances the pending agenda", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const taskId = `task-${"long-".repeat(1200)}`;
  saveTasks([{ id: taskId, project: DESTINATION, text: "Choose", status: "inbox", placement: "unplaced",
    assignments: [], createdAt: AT, updatedAt: AT }]);
  const publish = (key: string, task: string | null) => publishPrototype({ clientRequestId: key, title: "Choose", questions },
    task, { conversationId: destinationWorker }, DESTINATION);
  const first = await publish("long-first", taskId);
  const second = await publish("short-second", null);
  const entries = pendingSeatAgenda(project, 2);
  expect(entries.map(entry => entry.ref)).toEqual([first.id, second.id]);
  const stateFile = path.join(process.env.LLV_STATE_DIR!, "long-task-agenda.json");
  const options: Parameters<typeof harness>[0] = { seat, stateFile, now: NOW + MINUTE, settings: defaultSeatTickSettings(project),
    delivery: { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "long-first-wake" } };
  const rig = withAgenda(harness(options));
  const landed = new Set<string>();
  rig.deps.sources!.wakeState = async wake => wake.operationId && landed.has(wake.operationId) ? "landed" : "retained";
  await runSeatTickCheck(project, rig.deps);
  expect(rig.sent).toHaveLength(1);
  const message = rig.sent[0]!.text;
  expect(message.split("\n").find(line => line.includes(first.id))).toContain("read_prototype_review");
  expect(message).not.toContain(taskId);
  expect(message).not.toContain(second.id);
  expect(message.length).toBeLessThanOrEqual(4000);
  expect(readSeatTickState(project, stateFile).outstandingWake!.commit.itemsShown).toEqual([agendaVersionFor(entries[0]!)]);
  expect(pendingSeatAgenda(project, 2).map(entry => entry.ref)).toEqual([first.id, second.id]);

  landed.add("long-first-wake");
  options.delivery = { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "short-second-wake" };
  await runSeatTickCheck(project, rig.deps);
  expect(pendingSeatAgenda(project, 2).map(entry => entry.ref)).toEqual([second.id]);
  expect(rig.sent).toHaveLength(2);
  expect(rig.sent[1]!.text).toContain(second.id);
  expect(rig.sent[1]!.text).not.toContain(first.id);
  expect(readSeatTickState(project, stateFile).outstandingWake!.commit.itemsShown).toEqual([agendaVersionFor(entries[1]!)]);

  landed.add("short-second-wake");
  await runSeatTickCheck(project, rig.deps);
  expect(pendingSeatAgenda(project, 2)).toEqual([]);
  expect(rig.sent).toHaveLength(2);
}));

test("a crowded Legatus wake credits and rechecks every form line it sends", () => isolated(async project => {
  const { seat, workspace, member, owner, store } = memberSeat(project);
  const outsideWorkspace = `w_${"2".repeat(32)}`;
  store.putWorkspaceMember(outsideWorkspace, member.id, "member", owner.id, AT);
  try {
    const tasks = Array.from({ length: 5 }, (_, i) => ({
      id: `task-${i}-${"form-".repeat(80)}`, project: i % 2 ? "agenda-outside" : DESTINATION,
      status: "inbox" as const, placement: "unplaced" as const, text: "Choose the next steps", assignments: [], createdAt: AT, updatedAt: AT,
    }));
    saveTasks(tasks);
    for (const [i, task] of tasks.entries()) {
      await publishPrototype({ clientRequestId: `form-${i}`, title: "Choose next steps", questions },
        task.id, { conversationId: destinationWorker });
    }
    const entries = pendingSeatAgenda(project, 10);
    expect(entries).toHaveLength(tasks.length);
    const stateFile = path.join(process.env.LLV_STATE_DIR!, "crowded-forms.json");
    const rig = withAgenda(harness({ seat, stateFile, now: NOW + MINUTE,
      settings: { ...defaultSeatTickSettings(project), reason: "instruction ".repeat(40), monitorPrompt: "standing ".repeat(110) },
      delivery: { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "crowded-forms" } }));
    await runSeatTickCheck(project, rig.deps);
    const text = rig.sent[0]!.text;
    const shown = readSeatTickState(project, stateFile).outstandingWake!.commit.itemsShown!;
    expect(shown.length).toBeGreaterThanOrEqual(2);
    expect(shown.length).toBeLessThan(entries.length);
    for (const entry of entries) {
      if (shown.includes(agendaVersionFor(entry))) expect(text.split("\n")).toContain(
        `- [agenda] ${entry.ref} — Form in ${entry.source_project}, task ${entry.task_id} — ${entry.text}`);
      else expect(text).not.toContain(entry.ref);
    }
    for (const id of [workspace, outsideWorkspace]) {
      store.removeWorkspaceMember(id, member.id);
      expect(seatAgendaAuthorized(project, LEGATUS, shown)).toBe(false);
      store.putWorkspaceMember(id, member.id, "member", owner.id, AT);
      expect(seatAgendaAuthorized(project, LEGATUS, shown)).toBe(true);
    }
  } finally { store.removeWorkspaceMember(outsideWorkspace, member.id); }
}));

for (const direction of ["incoming", "ordinary", "recovered urgent"] as const) {
  test(`a queued ${direction} agenda payload is fenced when membership changes after selection`, () => isolated(async project => {
    const { seat, grant, revoke } = memberSeat(project);
    const destination = designate(DESTINATION, destinationWorker);
    const target = direction === "incoming" ? project : DESTINATION;
    if (direction === "incoming") seedOperatorLaunch(DESTINATION, destinationWorker);
    else await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: "member-in-flight",
      text: "Review the member backlog.", urgent: direction === "recovered urgent" });
    const recipient = direction === "incoming" ? seat : destination;
    const stateFile = path.join(process.env.LLV_STATE_DIR!, "scope-race.json");
    const options: Parameters<typeof harness>[0] = { seat: recipient, stateFile, turn: "idle", now: NOW + 65 * MINUTE,
      settings: defaultSeatTickSettings(target) };
    const rig = withAgenda(harness(options));
    if (direction === "recovered urgent") {
      options.delivery = { ok: false, outcome: "failed", status: 503, error: "temporarily unavailable", admission: "refused" };
      options.wakeState = "absent";
      await runSeatTickCheck(target, rig.deps);
      expect(rig.sent).toHaveLength(1);
      expect(readSeatTickState(target, stateFile).outstandingWake?.dispatch?.state).toBe("refused");
      options.delivery = undefined;
      options.now! += 5 * MINUTE;
    }
    let revocations = 0;
    rig.deps.ownsTraffic = async () => { revocations++; revoke(); return true; };
    const calls = rig.sent.length;
    expect(pendingSeatAgenda(target, 10)).toHaveLength(1);
    await runSeatTickCheck(target, rig.deps);
    expect(revocations).toBe(1);
    expect(rig.sent).toHaveLength(calls);
    expect(pendingSeatAgenda(target, 10)).toHaveLength(0);

    grant();
    rig.deps.ownsTraffic = undefined;
    options.wakeState = "absent";
    options.now! += 5 * MINUTE;
    await runSeatTickCheck(target, rig.deps);
    expect(rig.sent).toHaveLength(calls + 1);
    expect(rig.sent.at(-1)!.text).toContain(direction === "incoming" ? destinationWorker : "Review the member backlog.");
  }));
}

test("a retired urgent operation settles its original receipt across a project alias", () => isolated(async project => {
  designate(project, LEGATUS);
  const fixture = childFixture("urgent-agenda-retirement");
  const predecessor = "agenda-before-key-change";
  const designation = designate(predecessor, fixture.seat.conversationId);
  const outgoing = await queueLegatusMessage({ conversationId: LEGATUS, project: predecessor,
    clientMessageId: "urgent-rename", text: "Review the current hold.", urgent: true });
  expect(persistProjectAliases([{ source: predecessor, target: fixture.project, displayName: "Destination" }])).toBe(true);
  expect(pendingSeatAgenda(fixture.project, 10).map(row => row.id)).toEqual([outgoing.operationId]);

  const hosted = hostedSeat(fixture);
  setAgentRegistryForTests(fixture.registry);
  try {
    const seat = { ...fixture.seat, seatEpoch: designation.seatEpoch };
    const deliveredAt = new Date(fixture.now - MINUTE).toISOString();
    const priorResponse = { clientMessageId: "earlier-wake", operationId: "earlier-operation", conversationId: seat.conversationId,
      seatEpoch: seat.seatEpoch, deliveredAt, progressAt: deliveredAt, boundMs: 20 * MINUTE, action: "pending" as const };
    fixture.seed({ seatEpoch: seat.seatEpoch, lastWakeAt: deliveredAt, wakeResponse: priorResponse });
    const options: Parameters<typeof harness>[0] = { seat, registry: fixture.registry, stateFile: fixture.stateFile, now: fixture.now,
      turn: "busy", seatActivity: { lifecycle: "running" }, realWakeState: true, journal: { client: hosted.client },
      deliverWith: realTransport(fixture, hosted.client) };
    const rig = withAgenda(harness(options));
    rig.deps.sources!.wakeResponse = async () => ({ answered: false, wait: "The seat is still working." });
    const holder = rig.deps.sources!.wakeState;
    let confirm = false;
    rig.deps.sources!.wakeState = wake => confirm ? holder(wake) : Promise.resolve({ state: "uncertain",
      evidence: { operationId: wake.operationId, record: null, journal: { status: "uncertain", reason: null } } });
    expect(await runSeatTickCheck(fixture.project, rig.deps)).toMatchObject({ delivery: { outcome: "queued" } });
    const original = fixture.row().outstandingWake!;
    expect(original.operationId).toBeTruthy();

    options.now! += 180 * MINUTE;
    await runSeatTickCheck(fixture.project, rig.deps);
    expect(fixture.row().outstandingWake).toBeNull();
    expect(fixture.row().retiredWakes).toMatchObject([{ wake: { operationId: original.operationId, clientMessageId: original.clientMessageId } }]);
    expect(rig.sent).toHaveLength(1);
    expect(legatusMessageReceipt(outgoing.operationId)?.state).toBe("queued");
    expect(hosted.journal.operationResult(original.operationId!)?.receipt.status).toBe("queued");

    hosted.journal.transitionOperation(original.operationId!, "delivered");
    confirm = true;
    await runSeatTickCheck(fixture.project, rig.deps);
    expect(fixture.row().retiredWakes).toEqual([]);
    expect(fixture.row().wakeResponse).toEqual(priorResponse);
    expect(legatusMessageReceipt(outgoing.operationId)?.state).toBe("delivered");
    writeSeatTickState(fixture.project, { ...fixture.row(), itemsShown: [] }, fixture.stateFile);
    await runSeatTickCheck(fixture.project, rig.deps);
    expect(pendingSeatAgenda(fixture.project, 10)).toEqual([]);
    expect(rig.sent).toHaveLength(1);
    expect(hosted.journal.snapshot().recentOperations.filter(operation => operation.kind === "send")
      .map(operation => operation.operationId)).toEqual([original.operationId!]);
  } finally {
    setAgentRegistryForTests(null);
    hosted.journal.close();
    fixture.registry.close();
  }
}));

test("Legatus reads a reachable form by id, including media, and loses both the read and its receipt on revocation", () => isolated(async project => {
  const { grant, revoke } = memberSeat(project);
  let caller = LEGATUS;
  let routeCaller = caller;
  setCallerConversationResolverForTests(() => routeCaller);
  const dependencies = { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker" as const, conversationId: caller, role: null }) };
  const receipts = new MemoryMcpReceiptStore();
  const statuses: number[] = [];
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, formRouteControl(statuses), dependencies), receipts), dependencies);
  const source = { conversationId: destinationWorker };
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const frame = path.join(process.env.TMPDIR!, "legatus-form.png");
  fs.writeFileSync(frame, png);
  const input = { title: "Choose a layout", questions, clientRequestId: "read-layout",
    variants: [{ number: 1, name: "Layout", description: "Preview", frames: [{ path: frame, caption: "Preview" }] }] };
  const form = await publishPrototype(input, null, source, DESTINATION);
  const outside = await publishPrototype({ ...input, clientRequestId: "outside-layout" }, null, source, "agenda-outside");
  const capability = ensureOperatorSpawnCapability();
  const read = (reviewId: string) => runAsMcpHttpCaller({ capability }, () =>
    service.callTool("read_prototype_review", { reviewId, clientRequestId: "read-form" }));
  const result = await read(form.id);
  expect(result).toMatchObject({ ok: true, rounds: [{ id: form.id, questions }] });
  expect(statuses).toEqual([200]);
  if (!result.ok) throw new Error(result.error);
  const rounds = result.rounds as PrototypeRoundRead[];
  const url = rounds[0]!.variants[0]!.frames[0]!.image.url!;
  const image = () => imageGET(new NextRequest(new URL(url, "http://localhost"), {
    headers: { host: "localhost", "x-llv-spawn-capability": capability },
  }));
  expect(Buffer.from(await (await image()).arrayBuffer())).toEqual(png);
  expect(await read(form.id)).toMatchObject({ ok: true, replayed: true });
  routeCaller = destinationWorker;
  expect(await read(form.id)).toMatchObject({ ok: false });
  expect(statuses.at(-1)).toBe(403);
  routeCaller = caller;
  expect(await read(outside.id)).toMatchObject({ ok: false });
  const claim = receipts.claim.bind(receipts);
  const duringReplay = spyOn(receipts, "claim").mockImplementationOnce((...args) => {
    const held = claim(...args);
    revoke();
    return held;
  });
  try {
    expect(await read(form.id)).toMatchObject({ ok: false });
    expect(duringReplay).toHaveBeenCalledTimes(1);
  } finally { duringReplay.mockRestore(); }
  expect(await read(form.id)).toMatchObject({ ok: false });
  expect((await image()).status).toBe(403);
  grant();
  caller = destinationWorker;
  expect(await read(form.id)).toMatchObject({ ok: false });
  caller = LEGATUS;
  designate(project, "conversation_form_successor");
  expect(await read(form.id)).toMatchObject({ ok: false });
  expect((await image()).status).toBe(403);
}));

test("Legatus reads its own taskless form before and after the operator answers, with the route and the tool in agreement", () => isolated(async project => {
  designate(project, LEGATUS);
  let caller = LEGATUS;
  setCallerConversationResolverForTests(() => caller);
  const dependencies = { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker" as const, conversationId: caller, role: null }) };
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, formRouteControl(), dependencies), new MemoryMcpReceiptStore()), dependencies);
  const viaTool = (reviewId: string, clientRequestId?: string) => runAsMcpHttpCaller({ capability: "a".repeat(43) }, () =>
    service.callTool("read_prototype_review", { reviewId, ...(clientRequestId ? { clientRequestId } : {}) }));
  const viaRoute = async (reviewId: string) => {
    const response = await formReadPOST(request("/api/prototype-reviews/read", "POST", { reviewId }));
    return { status: response.status, body: await response.json() };
  };
  const readable = async (reviewId: string) => {
    const [tool, route] = [await viaTool(reviewId), await viaRoute(reviewId)];
    expect(route.status).toBe(200);
    expect(tool).toMatchObject({ ok: true, ...route.body });
    return route.body as { taskId: null; waitingReviewId: string | null; rounds: PrototypeRoundRead[] };
  };
  const refused = async (reviewId: string) => {
    const [tool, route] = [await viaTool(reviewId), await viaRoute(reviewId)];
    expect(route.status).toBe(403);
    expect(tool.ok).toBe(false);
    return { tool, route };
  };

  // The publication route itself stores the identity the read is matched against.
  const world = { ...prototypeWorld, caller: () => ({ conversationId: caller, project }), stage: () => null, orchestrator: () => LEGATUS };
  const published = await publishPOST(request("/api/prototype-reviews", "POST", { title: "Choose a window", clientRequestId: "own-form", questions }), world);
  expect(published.status).toBe(200);
  const own = (await published.json()).reviewId as string;
  expect(findPrototypeRound(null, own)).toMatchObject({ project, taskId: null, source: { conversationId: LEGATUS } });
  expect(await readable(own)).toMatchObject({ taskId: null, waitingReviewId: own, rounds: [{ id: own, questions }] });
  expect(await viaTool(own, "own-replay")).toMatchObject({ ok: true, replayed: false });

  const form = (key: string, source: string | null, target = project, submitted = questions, taskId: string | null = null) =>
    publishPrototype({ title: key, clientRequestId: key, questions: submitted }, taskId, { conversationId: source }, target);
  const operatorOnly = await form("Operator approval", LEGATUS, project, questions.map((question, index) => index ? question : { ...question, skippable: false }));
  expect(await readable(operatorOnly.id)).toMatchObject({ waitingReviewId: operatorOnly.id });

  saveTasks([{ id: "agenda-task", project: DESTINATION, text: "Choose next steps", status: "inbox", placement: "unplaced", assignments: [], createdAt: AT, updatedAt: AT }]);
  const bound = await form("Bound to a task", LEGATUS, DESTINATION, questions, "agenda-task");
  // Restore a historical association that new publications refuse.
  saveTasks(loadTasks().map(task => ({ ...task, project,
    prototypeReviews: task.prototypeReviews?.map(round => ({ ...round, project })) })));
  await expect(form("New association", LEGATUS, project, questions, "agenda-task")).rejects.toThrow("task not found");
  const native = await form("Native association", LEGATUS);
  mutatePrototypeRound(null, native.id, held => { held.nativeAssociation = {} as NonNullable<typeof held.nativeAssociation>; });
  const foreign = [
    await form("Neighbour in the agenda project", "conversation_agenda_neighbour"),
    await form("No recorded publisher", null),
    await form("Agenda project of another installation", LEGATUS, "legatus:another-installation"),
    bound,
    native,
  ];
  for (const round of foreign) {
    const { tool, route } = await refused(round.id);
    expect(tool).toMatchObject({ code: "workspace_forbidden", error: route.body.error, details: { status: 403 } });
  }

  const operator = { kind: "operator" as const };
  expect(updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } }, AT)).toBeTruthy();
  const send = spyOn(prototypeDelivery, "send").mockResolvedValue({ state: "sent" });
  try {
    // Its own question waits on the operator: readable, and never a wake for Legatus.
    expect(pendingSeatAgenda(project, 10).map(entry => entry.ref)).not.toContain(own);
    expect(await readable(own)).toMatchObject({ waitingReviewId: own });
    expect(await runAsMcpHttpCaller({ capability: "a".repeat(43) }, () => service.callTool("legatus_decide",
      { reviewId: own, clientRequestId: "own-decision", skip: true }))).toMatchObject({ ok: false, code: "legatus_decision_refused" });
    expect(findPrototypeRound(null, own)?.decision).toBeUndefined();

    const team = teamStore();
    const owner = { id: "workspace-owner-fixture", name: "Owner", role: "owner" as const, status: "active" as const,
      color: "teal" as const, telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null };
    if (!team.member(owner.id)) team.insertMember(owner);
    const answers = questions.map(question => ({ questionId: question.id, options: [0] }));
    const answered = await decisionsPOST(new NextRequest("http://localhost/api/projects/decisions", { method: "POST",
      headers: { host: "localhost", cookie: `${MEMBER_COOKIE}=${mintSession(team, owner.id, "passkey", { surface: "desktop", browser: "other" }).value}` },
      body: JSON.stringify({ project, reviewId: own, chosen: [], comment: "", answers }) }));
    expect(answered.status).toBe(200);
    await settlePrototypeDeliveriesForTests();
    expect(await readable(own)).toMatchObject({ taskId: null, waitingReviewId: null, rounds: [{ id: own, decision: { answers } }] });

    // An ordinary seat, then the publisher once a successor holds the seat, then that successor.
    caller = destinationWorker;
    designate(DESTINATION, destinationWorker);
    await refused(own);
    caller = LEGATUS;
    await readable(own);
    const successor = `conversation_own_form_successor_${fixtureSequence}`;
    designate(project, successor);
    await refused(own);
    expect(await viaTool(own, "own-replay")).toMatchObject({ ok: false });
    caller = successor;
    await refused(own);
  } finally {
    updateOperatorSettings({ legatus: { enabled: false, changedBy: operator } }, AT);
    await settlePrototypeDeliveriesForTests();
    send.mockRestore();
  }
}));

test("a member-bound Legatus gains no reach from having published an agenda form", () => isolated(async project => {
  memberSeat(project);
  const dependencies = { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker" as const, conversationId: LEGATUS, role: null }) };
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, formRouteControl(), dependencies), new MemoryMcpReceiptStore()), dependencies);
  const own = await publishPrototype({ title: "Choose a window", clientRequestId: "member-own-form", questions }, null, { conversationId: LEGATUS }, project);
  expect(await runAsMcpHttpCaller({ capability: "a".repeat(43) }, () => service.callTool("read_prototype_review", { reviewId: own.id })))
    .toMatchObject({ ok: false, code: "workspace_forbidden" });
  expect((await formReadPOST(request("/api/prototype-reviews/read", "POST", { reviewId: own.id }))).status).toBe(403);
}));

test("a Legatus send to another machine is refused with the local-seat route at the tool, the fence and the HTTP route", () => isolated(async project => {
  designate(DESTINATION, destinationWorker);
  const posts: string[] = [];
  const dependencies = { ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker" as const, conversationId: LEGATUS, role: null }),
    callerAttribution: () => ({ kind: "agent" as const, conversationId: LEGATUS, role: "legatus" as const }) };
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, { post: async target => {
    posts.push(target);
    throw new Error("Unexpected dispatch");
  } }, dependencies), new MemoryMcpReceiptStore(), undefined, { recovery: viewerMcpRecoverableTools(dependencies) }), dependencies);
  const body = { project: DESTINATION, machine: "Other", text: "Hold the release window." };
  const send = (urgent: boolean, key: string) => service.callTool("send_message_to_orchestrator", { ...body, urgent, clientRequestId: key });
  const refusal = { code: "orchestrator_relay_refused", error: LEGATUS_REMOTE_SEAT_REFUSAL.message };
  designate(project, LEGATUS);
  for (const urgent of [false, true]) expect(await send(urgent, `installation-${urgent}`)).toMatchObject({ ok: false, ...refusal });
  LEGATUS = `conversation_legatus_member_bound_${fixtureSequence}`;
  memberSeat(project);
  for (const urgent of [false, true]) expect(await send(urgent, `member-${urgent}`)).toMatchObject({ ok: false, ...refusal });
  const direct = await messagePOST(request("/api/orchestrator/message", "POST", { ...body, clientMessageId: "remote-direct" }));
  expect(direct.status).toBe(400);
  expect(await direct.json()).toMatchObject({ ...refusal, admission: "refused" });
  expect(posts).toEqual([]);
  expect(pendingSeatAgenda(DESTINATION, 10)).toEqual([]);
}));

test("native form media authorizes one file through the team perimeter and rechecks the seat and membership", () => isolated(async project => {
  const { grant, revoke } = memberSeat(project);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(256 * 1024)]);
  const frame = path.join(process.env.TMPDIR!, "native-form-frame.png");
  fs.writeFileSync(frame, png);
  const form = await publishPrototype({ title: "Choose a layout", questions, clientRequestId: "native-layout",
    variants: [{ number: 1, name: "Layout", description: "Preview", frames: [{ path: frame, caption: "Preview" }] }] },
    null, { conversationId: destinationWorker }, DESTINATION);
  const dependencies = { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker" as const, conversationId: LEGATUS, role: null }) };
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, formRouteControl(), dependencies), new MemoryMcpReceiptStore()), dependencies);
  const read = () => runAsMcpHttpCaller({ nativePeer: { pid: 321, startIdentity: "form-reader" } }, () =>
    service.callTool("read_prototype_review", { reviewId: form.id, clientRequestId: "native-media-replay" }));
  const urlFrom = (result: Awaited<ReturnType<typeof read>>) => {
    if (!result.ok) throw new Error(result.error);
    const image = (result.rounds as PrototypeRoundRead[])[0]!.variants[0]!.frames[0]!.image;
    return new URL(image.url!, "http://localhost");
  };
  const fetchImage = (target: URL) => {
    const req = new NextRequest(target, { headers: { host: "localhost" } });
    expect(proxy(req).headers.get("x-middleware-next")).toBe("1");
    return nativeMediaGET(req);
  };
  setSystemTime(NOW);
  try {
    const original = await read();
    const url = urlFrom(original);
    expect(Buffer.from(await (await fetchImage(url)).arrayBuffer())).toEqual(png);
    for (const field of ["review", "media", "kind", "caller", "epoch", "task", "project", "until", "authority", "proof"]) {
      const altered = new URL(url);
      altered.searchParams.set(field, "different");
      expect((await fetchImage(altered)).status).toBe(403);
    }

    setSystemTime(NOW + 5 * MINUTE);
    expect((await fetchImage(url)).status).toBe(403);
    const replay = await read();
    expect(replay).toMatchObject({ ok: true, replayed: true, waitingReviewId: form.id });
    const renewed = urlFrom(replay);
    expect(renewed.toString()).not.toBe(url.toString());
    expect(Buffer.from(await (await fetchImage(renewed)).arrayBuffer())).toEqual(png);

    const inFlight = await fetchImage(renewed);
    revoke();
    await expect(inFlight.arrayBuffer()).rejects.toThrow();
    expect((await fetchImage(renewed)).status).toBe(403);
    expect(await read()).toMatchObject({ ok: false });
    grant();
    expect((await fetchImage(renewed)).status).toBe(403);
    const restored = await read();
    expect(restored).toMatchObject({ ok: true, replayed: true });
    const restoredUrl = urlFrom(restored);
    expect(Buffer.from(await (await fetchImage(restoredUrl)).arrayBuffer())).toEqual(png);
    designate(project, "conversation_native_form_successor");
    expect((await fetchImage(restoredUrl)).status).toBe(403);
  } finally { setSystemTime(); }
}));

test("forms from different projects and an operator launch coalesce behind one Legatus wake", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const longQuestions = Array.from({ length: 7 }, (_, index) => ({
    id: `choice-${index}`, text: `Question ${index}\n"Items:" ${"detail ".repeat(35)}`,
    options: [{ label: "Later" }, { label: `Choice ${index} ${"recommended ".repeat(8)}`, recommended: true }],
  }));
  const formInput = { clientRequestId: "choose-release", title: "Choose next steps", questions: longQuestions };
  const source = { conversationId: destinationWorker };
  const taskId = "task-agenda-form";
  saveTasks([{ id: taskId, project: "another-project", status: "inbox", placement: "unplaced", text: "Review next steps",
    assignments: [], createdAt: AT, updatedAt: AT }]);
  const taskRound = await publishPrototype(formInput, taskId, source);
  const seatRound = await publishPrototype({ ...formInput, questions, clientRequestId: "choose-layout" }, null, source, DESTINATION);
  expect((await publishPrototype(formInput, taskId, source)).id).toBe(taskRound.id);
  seedOperatorLaunch(DESTINATION, destinationWorker);
  expect(pendingSeatAgenda(project, 10).map(row => row.kind)).toEqual(["legatus-question", "legatus-question", "operator-launch"]);

  const stateFile = path.join(process.env.LLV_STATE_DIR!, "legatus-tick.json");
  const options: Parameters<typeof harness>[0] = { seat, stateFile, now: NOW + MINUTE,
    settings: defaultSeatTickSettings(project), delivery: { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "fixture-legatus" } };
  const check = () => {
    const rig = withAgenda(harness(options));
    return runSeatTickCheck(project, rig.deps).then(record => ({ rig, record }));
  };
  const board = viewerMcpBindings(undefined, undefined, {
    ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker", conversationId: LEGATUS, role: "legatus" }),
    callerAttribution: () => ({ kind: "agent", conversationId: LEGATUS, role: "legatus" }),
    taskSelectionSource: () => null as never,
    listTaskRecords: () => [{ id: "installation-task", project: "another-project", status: "inbox", placement: "unplaced", text: "Installation-wide" }] as never,
    loadTasks: () => [{ id: "installation-task", project: "another-project", status: "inbox", placement: "unplaced", text: "Installation-wide" }] as never,
  }).list_tasks!;
  expect(await board({ project: "another-project" })).toMatchObject({ tasks: [{ id: "installation-task" }] });
  const first = await check();
  expect(first.record?.reasons).toEqual(["legatus-question", "operator-launch"]);
  expect(first.rig.sent).toHaveLength(1);
  expect(first.rig.sent[0]!.text).toContain(taskRound.id);
  expect(first.rig.sent[0]!.text).toContain(seatRound.id);
  const wake = first.rig.sent[0]!.text;
  const preview = wake.split("\n").find(line => line.includes(taskRound.id))!;
  for (const [index] of longQuestions.entries()) {
    expect(preview).toContain(`question "Question ${index}`);
    expect(preview).toContain(`recommended "Choice ${index}`);
  }
  expect(preview).toContain("Form content (shortened; read_prototype_review");
  expect(preview.length).toBeLessThan(1600);
  expect(wake).not.toContain('\n"Items:"');
  expect(first.rig.sent[0]!.text).toContain(destinationWorker);
  expect((await check()).rig.sent).toHaveLength(0);

  options.wakeState = "landed";
  expect((await check()).rig.sent).toHaveLength(0);
  expect(pendingSeatAgenda(project, 10)).toEqual([]);
  options.now! += 29 * MINUTE;
  expect((await check()).rig.sent).toHaveLength(0);
  options.now! += MINUTE;
  expect((await check()).record?.reasons).toEqual(["interval"]);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    const plan = db.query<{ detail: string }, [string]>("EXPLAIN QUERY PLAN UPDATE seat_agenda SET pending=0 WHERE ref=? AND kind='legatus-question' AND pending=1").all(taskRound.id).map(row => row.detail).join(" ");
    expect(plan).toContain("seat_agenda_pending_form_ref");
    expect(plan).not.toContain("SCAN seat_agenda");
  } finally { db.close(); }
}));

test("reopening a completed task creates one new waiting-form episode", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  const taskId = "task-reopened-form";
  saveTasks([{ id: taskId, project: "another-project", status: "inbox", placement: "unplaced", text: "Review the reopened form",
    assignments: [], createdAt: AT, updatedAt: AT }]);
  const round = await publishPrototype({ clientRequestId: "reopen-form", title: "Choose a path", questions }, taskId, { conversationId: destinationWorker });
  expect(pendingSeatAgenda(project, 10)).toHaveLength(1);
  await queueLegatusMessage({ conversationId: LEGATUS, project: DESTINATION, clientMessageId: "keep-message", text: "Keep this pending", urgent: false });
  seedOperatorLaunch(DESTINATION, destinationWorker);

  const waiting = loadTasks()[0]!;
  const doneAt = new Date(Date.parse(round.createdAt) + 60_000).toISOString();
  saveTasks([{ ...waiting, status: "done", doneAt, updatedAt: doneAt }]);
  expect(pendingSeatAgenda(project, 10).map(row => row.kind)).toEqual(["operator-launch"]);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  try {
    expect(db.query<{ kind: string; pending: number }, []>("SELECT kind, pending FROM seat_agenda WHERE pending = 1 ORDER BY kind").all())
      .toEqual([{ kind: "legatus-message", pending: 1 }, { kind: "operator-launch", pending: 1 }]);
  } finally { db.close(); }

  const completed = loadTasks()[0]!;
  const reopened = { ...completed, status: "inbox" as const, updatedAt: new Date(Date.parse(round.createdAt) + 120_000).toISOString() };
  delete reopened.doneAt;
  saveTasks([reopened]);
  const episode = pendingSeatAgenda(project, 10);
  expect(episode.filter(row => row.kind === "legatus-question")).toHaveLength(1);
  expect(episode.find(row => row.kind === "legatus-question")).toMatchObject({ ref: round.id, task_id: taskId });
  const reopenedAgain = loadTasks()[0]!;
  saveTasks([reopenedAgain]);
  expect(pendingSeatAgenda(project, 10).map(row => row.id).sort()).toEqual(episode.map(row => row.id).sort());
}));

test("the install opt-in activates waiting forms and Legatus writes and delivers its own decisions", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const recipient = childFixture("legatus-decision-destination");
  const destination = recipient.project;
  const destinationSeat = recipient.seat.conversationId;
  designate(destination, destinationSeat);
  setAgentRegistryForTests(recipient.registry);
  let caller = LEGATUS;
  const dependencies = { ...productionDomainDependencies, attentionAuthority: () => ({ kind: "worker" as const, conversationId: caller, role: null }) };
  const service = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, formRouteControl(), dependencies), new MemoryMcpReceiptStore()), dependencies);
  const run = (reviewId: string, key: string, choice: { skip: true } | { answers: { questionId: string; options: number[] }[] } = { skip: true }) =>
    service.callTool("legatus_decide", { reviewId, clientRequestId: key, ...choice });
  const team = teamStore();
  const ownerId = "workspace-owner-fixture";
  if (!team.member(ownerId)) team.insertMember({ id: ownerId, name: "Owner", role: "owner", status: "active",
    color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null });
  const browser = (pathname: string, method = "GET", body?: object, headers?: Record<string, string>) =>
    new NextRequest(`http://localhost${pathname}`, { method, headers: { host: "localhost",
      cookie: `${MEMBER_COOKIE}=${mintSession(team, ownerId, "passkey", { surface: "desktop", browser: "other" }).value}`, ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}) });
  const switchTo = (enabled: boolean) => operatorSettingsPUT(browser("/api/operator/settings", "PUT", { legatusEnabled: enabled }));
  const log = async (query = "") => (await decisionLogGET(browser(`/api/legatus/decisions${query}`))).json();
  const formQuestions = questions.map((question, index) => index ? question : {
    ...question, id: "ab".repeat(20), options: [{ label: "cd".repeat(20), recommended: true }, { label: "Later" }],
  });
  const form = (clientRequestId: string, taskId: string | null = null, submitted = questions) =>
    publishPrototype({ clientRequestId, title: clientRequestId, questions: submitted }, taskId, { conversationId: destinationSeat }, destination);
  const send = spyOn(prototypeDelivery, "send").mockResolvedValue({ state: "sent" });
  const task = { id: "local-form", project: destination, text: "Choose next steps", status: "inbox" as const,
    placement: "unplaced" as const, assignments: [], createdAt: AT, updatedAt: AT };
  try {
    setSystemTime(new Date(AT));
    saveTasks([task, { ...task, id: "foreign-form", machine: "remote-install" }, { ...task, id: "closed-form" }]);
    const round = await form("Seat form");
    const taskRound = await form("Task form", task.id, formQuestions);
    const native = await form("Native association");
    mutatePrototypeRound(null, native.id, held => { held.nativeAssociation = {} as NonNullable<typeof held.nativeAssociation>; });
    const foreign = await form("Foreign form", "foreign-form");
    const closed = await form("Closed form", "closed-form");
    saveTasks(loadTasks().map(row => row.id === "closed-form" ? { ...row, status: "done", doneAt: AT } : row));
    const ownerFirst = await form("Operator answers first");

    expect((await switchTo(false)).status).toBe(200);
    expect(await run(round.id, "off")).toMatchObject({ ok: false, code: "legatus_decision_refused", error: expect.stringContaining("off") });
    expect(findPrototypeRound(null, round.id)?.decision).toBeUndefined();
    expect(await log()).toEqual({ decisions: [], nextBefore: null });
    expect(pendingSeatAgenda(project, 20)).toEqual([]);
    expect((await switchTo(true)).status).toBe(200);
    await reconcileLegatusFormAgenda();
    const waiting = pendingSeatAgenda(project, 20).map(row => row.ref);
    expect(waiting).toContain(round.id);
    expect(waiting).toContain(taskRound.id);
    expect(waiting).not.toContain(foreign.id);
    expect(waiting).not.toContain(native.id);
    expect(waiting).not.toContain(closed.id);

    const rig = withAgenda(harness({ seat, now: NOW + MINUTE, settings: defaultSeatTickSettings(project),
      stateFile: path.join(process.env.LLV_STATE_DIR!, "legatus-direct-tick.json"),
      delivery: { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "fixture-direct-legatus" } }));
    await runSeatTickCheck(project, rig.deps);
    expect(rig.sent[0]?.text).toContain(round.id);
    expect(rig.sent[0]?.text).toContain("legatus_decide");

    caller = destinationSeat;
    expect(await run(round.id, "ordinary-seat")).toMatchObject({ ok: false, code: "legatus_seat_required" });
    caller = LEGATUS;
    expect(await run(native.id, "native")).toMatchObject({ ok: false, code: "legatus_decision_refused" });
    expect(await run(foreign.id, "remote")).toMatchObject({ ok: false, code: "legatus_decision_refused" });
    expect(await run(closed.id, "closed")).toMatchObject({ ok: false, code: "legatus_decision_refused" });
    expect(await run(`sr_${"1".repeat(32)}`, "secret")).toMatchObject({ ok: false });
    expect(findPrototypeRound("foreign-form", foreign.id)?.decision).toBeUndefined();
    expect(findPrototypeRound("closed-form", closed.id)?.decision).toBeUndefined();
    expect(findPrototypeRound(null, native.id)?.decision).toBeUndefined();
    saveTasks(loadTasks().map(row => row.id === "foreign-form"
      ? { ...row, machine: undefined, prototypeReviews: undefined, prototypeReviewReplica: prototypeReviewReplica(row) }
      : row));
    expect(await run(foreign.id, "replica")).toMatchObject({ ok: false, error: expect.stringContaining("no local waiting form") });
    expect(loadTasks().find(row => row.id === "foreign-form")?.prototypeReviewReplica?.summary.waitingReviewId).toBe(foreign.id);
    const answer = { project: destination, chosen: [], comment: "", answers: questions.map(q => ({ questionId: q.id, options: [0] })) };
    expect((await decisionsPOST(browser("/api/projects/decisions", "POST", { ...answer, reviewId: ownerFirst.id }))).status).toBe(200);
    expect(await run(ownerFirst.id, "owner-first")).toMatchObject({ ok: false, error: expect.stringContaining("already decided") });
    expect(findPrototypeRound(null, ownerFirst.id)?.decision?.decidedBy).toEqual({ kind: "member", memberId: ownerId });
    expect(await log()).toEqual({ decisions: [], nextBefore: null });

    using db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
    db.exec(`CREATE TRIGGER refuse_legatus_log_fixture BEFORE INSERT ON operator_decision_revisions
      BEGIN SELECT RAISE(ABORT, 'fixture log write refused'); END`);
    try {
      expect(await run(round.id, "log-rollback")).toMatchObject({ ok: false });
      expect(findPrototypeRound(null, round.id)?.decision).toBeUndefined();
      expect(await log()).toEqual({ decisions: [], nextBefore: null });
    } finally { db.exec("DROP TRIGGER refuse_legatus_log_fixture"); }

    const seatForm = await runAsMcpHttpCaller({}, () => service.callTool("read_prototype_review", { reviewId: round.id }));
    expect(seatForm).toMatchObject({ ok: true, taskId: null, waitingReviewId: round.id, rounds: [{ id: round.id, questions }] });
    expect(await run(round.id, "legatus-seat-form")).toMatchObject({ ok: true });
    expect(await run(round.id, "legatus-seat-form")).toMatchObject({ ok: true, replayed: true });
    expect(await run(round.id, "legatus-already-decided")).toMatchObject({ ok: false, error: expect.stringContaining("already decided") });
    setSystemTime(new Date(Date.parse(AT) + 1_000));
    const readWaiting = () => runAsMcpHttpCaller({}, () => service.callTool("read_prototype_review",
      { reviewId: taskRound.id, clientRequestId: "read-before-choice" }));
    expect(await readWaiting()).toMatchObject({ ok: true, rounds: [{ questions: formQuestions }] });
    const replay = await readWaiting();
    expect(replay).toMatchObject({ ok: true, replayed: true, rounds: [{ questions: formQuestions }] });
    if (!replay.ok) throw new Error(replay.error);
    const displayed = (replay.rounds as PrototypeRoundRead[])[0]!.questions!;
    const answers = displayed.map(q => ({ questionId: q.id, options: [0] }));
    expect(await run(taskRound.id, "legatus-task-form", { answers })).toMatchObject({ ok: true });
    await settlePrototypeDeliveriesForTests();
    const author = { kind: "legatus", conversationId: LEGATUS };
    expect(findPrototypeRound(null, round.id)?.decision).toMatchObject({ decidedBy: author, skipped: true,
      delivery: { conversationId: destinationSeat, state: "sent", text: expect.stringContaining("Legatus decision") } });
    expect(findPrototypeRound(task.id, taskRound.id)?.decision).toMatchObject({ decidedBy: author, answers,
      delivery: { conversationId: destinationSeat, state: "sent", text: expect.stringContaining("Legatus decision") } });
    expect(send.mock.calls.filter(([decision]) => decision.decidedBy?.kind === "legatus")).toHaveLength(2);
    for (const headers of [{ "x-llv-spawn-capability": "unknown" }, { "x-llv-spawn-capability": "a".repeat(43) }]) {
      expect((await decisionLogGET(browser("/api/legatus/decisions", "GET", undefined, headers))).status).toBe(403);
    }
    await form("Next task form", task.id);
    const historical = await service.callTool("read_prototype_review", { reviewId: taskRound.id });
    expect(historical).toMatchObject({ ok: true, taskId: task.id, waitingReviewId: null,
      rounds: [{ id: taskRound.id, questions: formQuestions, decision: { answers, comment: "" } }] });
    for (const id of [native.id, foreign.id, closed.id, `sr_${"1".repeat(32)}`]) {
      expect(await service.callTool("read_prototype_review", { reviewId: id })).toMatchObject({ ok: false });
    }
    const page = await log("?limit=1");
    expect(page.decisions).toMatchObject([{ reviewId: taskRound.id, decidedBy: author }]);
    expect((await log(`?before=${encodeURIComponent(page.nextBefore)}`)).decisions).toMatchObject([{ reviewId: round.id, decidedBy: author }]);
    expect((await decisionsPOST(browser("/api/projects/decisions", "POST", { ...answer, reviewId: round.id }))).status).toBe(200);
    expect(findPrototypeRound(null, round.id)?.decision?.decidedBy).toEqual({ kind: "member", memberId: ownerId });
    expect((await log()).decisions.map((row: { decidedBy: unknown }) => row.decidedBy)).toEqual([author, author]);
    cloneLegatusAnswers(db, 2_000, { at: AT, project: destination, conversationId: LEGATUS });
    expect(await run((await form("Trim oldest decisions")).id, "trim-log")).toMatchObject({ ok: true });
    expect(legatusLogPage(db, AT, undefined, 5_000)).toHaveLength(2_000);
    expect((await switchTo(false)).status).toBe(200);
    expect(await run((await form("Switch off again")).id, "after-off")).toMatchObject({ ok: false, error: expect.stringContaining("off") });
    setSystemTime(new Date(Date.parse(AT) + 91 * 24 * 60 * 60 * 1000));
    expect(await log()).toEqual({ decisions: [], nextBefore: null });
  } finally {
    await switchTo(false);
    await settlePrototypeDeliveriesForTests();
    send.mockRestore();
    setAgentRegistryForTests(null);
    setSystemTime();
  }
}));

test("rotation preserves delivered episodes and delivers unacknowledged and new forms once", () => isolated(async project => {
  const firstSeat = designate(project, LEGATUS);
  const form = (title: string) => publishPrototype({ clientRequestId: title, title, questions }, null, { conversationId: WORKER }, DESTINATION);
  const shown = await form("Already shown");
  const settled = await form("Closed before rotation");
  const taskId = "legacy-reopened-task";
  saveTasks([{ id: taskId, project: DESTINATION, status: "inbox", placement: "unplaced", text: "Reopen the waiting form",
    assignments: [], createdAt: AT, updatedAt: AT }]);
  const reopened = await publishPrototype({ clientRequestId: "reopen", title: "Reopened question", questions }, taskId,
    { conversationId: WORKER });
  using db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  const legacyReconcile = db.transaction((seat: ReturnType<typeof designate>) => {
    // A switch cycle in the same millisecond still gets a fresh grant.
    const generation = JSON.stringify([readOperatorSettings().legatus!.changedAt, seat.conversationId, seat.seatEpoch]);
    db.query(requeueWaitingLegatusFormsSql).run(generation);
    db.query(retireSupersededLegatusFormsSql).run(generation);
    db.query(`INSERT INTO legatus_agenda_reconciliation(singleton, generation) VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation`).run(generation);
    return generation;
  });
  legacyReconcile(firstSeat);
  const first = pendingSeatAgenda(project, 20);
  expect(new Set(first.map(row => row.ref))).toEqual(new Set([shown.id, settled.id, reopened.id]));
  const versions = first.map(agendaVersionFor);
  const stateFile = seatTickStatePath();
  writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: firstSeat.seatEpoch }, stateFile);
  const firstRig = withAgenda(harness({ seat: firstSeat, now: NOW + MINUTE, settings: defaultSeatTickSettings(project), stateFile }));
  expect((await runSeatTickCheck(project, firstRig.deps))?.delivery?.outcome).toBe("delivered");
  expect(readSeatTickState(project, stateFile).itemsShown).toEqual(expect.arrayContaining(versions));
  await runSeatTickCheck(project, firstRig.deps);
  expect(seatAgendaAuthorized(project, LEGATUS, versions)).toBe(false);
  mutatePrototypeRound(null, settled.id, round => {
    round.decision = { chosen: [], comment: "", at: AT, decidedBy: { kind: "operator" },
      delivery: { state: "no-orchestrator", conversationId: null, clientMessageId: "settled-fixture", text: "Operator decision" } };
  });
  const queued = await form("Published before rotation");
  const task = loadTasks().find(row => row.id === taskId)!;
  const doneAt = new Date(Date.parse(reopened.createdAt) + MINUTE).toISOString();
  saveTasks([{ ...task, status: "done", doneAt }]);
  saveTasks([{ ...task, updatedAt: doneAt }]);
  const legacySuccessor = designate(project, "conversation_legatus_legacy_successor");
  const legacyGeneration = legacyReconcile(legacySuccessor);
  const legacyPending = db.query<{ pending: number }, [string]>("SELECT pending FROM seat_agenda WHERE id = ?");
  for (const id of [shown.id, queued.id, reopened.id]) {
    expect(legacyPending.get(`legatus-question:${id}:${legacyGeneration}`)?.pending).toBe(1);
  }
  // The retired trigger row alone is ambiguous: this form has never been sent.
  expect(legacyPending.get(`legatus-question:${queued.id}`)?.pending).toBe(0);
  const successor = designate(project, "conversation_legatus_successor_forms");
  expect(successor.seatEpoch).toBeGreaterThan(legacySuccessor.seatEpoch);
  const fresh = await form("Published after rotation");
  await reconcileLegatusFormAgenda();
  expect(legacyPending.get(`legatus-question:${shown.id}:${legacyGeneration}`)?.pending).toBe(0);
  expect(new Set(pendingSeatAgenda(project, 20).map(row => row.ref))).toEqual(new Set([queued.id, reopened.id, fresh.id]));
  const rig = withAgenda(harness({ seat: successor, now: NOW + 2 * MINUTE, settings: defaultSeatTickSettings(project), stateFile }));
  const wake = await runSeatTickCheck(project, rig.deps);
  expect(wake?.reasons).toEqual(["legatus-question"]);
  expect(rig.sent[0]?.conversationId).toBe(successor.conversationId);
  for (const id of [queued.id, reopened.id, fresh.id]) expect(rig.sent[0]!.text).toContain(id);
  for (const id of [shown.id, settled.id]) expect(rig.sent[0]!.text).not.toContain(id);
  await runSeatTickCheck(project, rig.deps);
  expect(rig.sent).toHaveLength(1);
  await reconcileLegatusFormAgenda();
  expect(pendingSeatAgenda(project, 20)).toEqual([]);
  // Three forms still wait. A further rotation lists none of them again.
  const third = designate(project, "conversation_legatus_third_forms");
  await reconcileLegatusFormAgenda();
  const thirdRig = withAgenda(harness({ seat: third, now: NOW + 3 * MINUTE, settings: defaultSeatTickSettings(project), stateFile }));
  await runSeatTickCheck(project, thirdRig.deps);
  expect(thirdRig.sent).toHaveLength(0);
}));

const decideByOperator = (reviewId: string) => mutatePrototypeRound(null, reviewId, round => {
  round.decision = { chosen: [], comment: "", at: AT, decidedBy: { kind: "operator" },
    delivery: { state: "no-orchestrator", conversationId: null, clientMessageId: `decided-${reviewId}`, text: "Operator decision" } };
});
const hideForm = (reviewId: string) => dismissAttention({ kind: "prototype", taskId: null, reviewId }, { kind: "operator", surface: "desktop" });

test("closed, hidden and replaced forms wake nobody and a form that starts waiting is listed once", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const form = (title: string, taskId: string | null = null) => publishPrototype({ clientRequestId: title, title, questions },
    taskId, { conversationId: WORKER }, taskId ? undefined : DESTINATION);
  const closed = await form("Closed question");
  const hidden = await form("Hidden question");
  saveTasks([{ id: "replaced-form", project: DESTINATION, status: "inbox", placement: "unplaced", text: "Choose the layout",
    assignments: [], createdAt: AT, updatedAt: AT }]);
  const replaced = await form("First wording", "replaced-form");
  await reconcileLegatusFormAgenda();
  expect(new Set(pendingSeatAgenda(project, 20).map(row => row.ref))).toEqual(new Set([closed.id, hidden.id, replaced.id]));

  decideByOperator(closed.id);
  await hideForm(hidden.id);
  const replacement = await form("Second wording", "replaced-form");
  mutatePrototypeRound("replaced-form", replacement.id, round => {
    round.decision = { chosen: [], comment: "", at: AT, decidedBy: { kind: "operator" },
      delivery: { state: "no-orchestrator", conversationId: null, clientMessageId: "decided-replacement", text: "Operator decision" } };
  });
  const options: Parameters<typeof harness>[0] = { seat, now: NOW + MINUTE, settings: defaultSeatTickSettings(project),
    stateFile: path.join(process.env.LLV_STATE_DIR!, "closed-forms-tick.json") };
  const rig = withAgenda(harness(options));
  await runSeatTickCheck(project, rig.deps);
  expect(rig.sent).toHaveLength(0);

  const fresh = await form("New question");
  options.now! += MINUTE;
  await runSeatTickCheck(project, rig.deps);
  expect(rig.sent).toHaveLength(1);
  expect(rig.sent[0]!.text.split(fresh.id)).toHaveLength(2);
  for (const id of [closed.id, hidden.id, replaced.id, replacement.id]) expect(rig.sent[0]!.text).not.toContain(id);
  for (let check = 0; check < 2; check++) {
    options.now! += MINUTE;
    await runSeatTickCheck(project, rig.deps);
  }
  expect(rig.sent).toHaveLength(1);
}));

for (const remaining of [true, false]) {
  test(`a form dropped between selection and delivery costs no wake credit when ${remaining ? "another form still waits" : "it was the only form"}`, () => isolated(async project => {
    const seat = designate(project, LEGATUS);
    const form = (title: string) => publishPrototype({ clientRequestId: title, title, questions }, null, { conversationId: WORKER }, DESTINATION);
    // A round id derives from its request key, and a dismissal outlives one case.
    const dropped = await form(`Dropped question ${remaining}`);
    const kept = remaining ? await form("Kept question") : null;
    await reconcileLegatusFormAgenda();
    const versions = new Map(pendingSeatAgenda(project, 20).map(entry => [entry.ref, agendaVersionFor(entry)]));
    expect(versions.has(dropped.id)).toBe(true);
    const stateFile = path.join(process.env.LLV_STATE_DIR!, `dropped-form-${remaining}.json`);
    const options: Parameters<typeof harness>[0] = { seat, now: NOW + MINUTE, settings: defaultSeatTickSettings(project), stateFile };
    const rig = withAgenda(harness(options));
    let drops = 0;
    rig.deps.ownsTraffic = async () => { if (!drops++) await hideForm(dropped.id); return true; };
    await runSeatTickCheck(project, rig.deps);
    expect(drops).toBeGreaterThan(0);
    expect(rig.sent).toHaveLength(0);
    const refused = readSeatTickState(project, stateFile);
    expect(refused.lastWakeAt ?? null).toBeNull();
    expect(refused.itemsShown ?? []).toEqual([]);

    const late = kept ?? await form("Later question");
    options.wakeState = "absent";
    options.now! += 5 * MINUTE;
    await runSeatTickCheck(project, rig.deps);
    if (!rig.sent.length) { options.now! += 5 * MINUTE; await runSeatTickCheck(project, rig.deps); }
    expect(rig.sent).toHaveLength(1);
    expect(rig.sent[0]!.text).toContain(late.id);
    expect(rig.sent[0]!.text).not.toContain(dropped.id);
    const landed = readSeatTickState(project, stateFile);
    const credited = [...(landed.itemsShown ?? []), ...(landed.outstandingWake?.commit.itemsShown ?? [])];
    expect(credited).not.toContain(versions.get(dropped.id)!);
    if (kept) expect(credited).toContain(versions.get(kept.id)!);
  }));
}

test("the Legatus agenda filters stored variants before its bounded live checks and resumes past refusals", () => isolated(async project => {
  designate(project, LEGATUS);
  const template = await publishPrototype({ title: "Agenda fixture", clientRequestId: "agenda-template", questions }, null,
    { conversationId: WORKER }, DESTINATION);
  await acknowledgeSeatAgenda(project, pendingSeatAgenda(project, 1).map(agendaVersionFor));
  using db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
  db.query(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 112)
    INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
    SELECT collection, 'pr_' || printf('%032d', i),
      CASE WHEN i <= 80 THEN json_set(value_json, '$.id', 'pr_' || printf('%032d', i),
        '$.variants', json('[{"number":1,"name":"Variant","description":"Example","frames":[],"videos":[]}]'))
      ELSE json_set(value_json, '$.id', 'pr_' || printf('%032d', i), '$.source.conversationId', ?1) END,
      row_order + i, row_revision, controller_active
    FROM n, state_rows WHERE collection = 'seat-decisions' AND row_key = ?2 ORDER BY i`).run(LEGATUS, template.id);
  const fresh = await publishPrototype({ title: "New question", clientRequestId: "fresh-after-refusals", questions }, null,
    { conversationId: WORKER }, DESTINATION);
  expect(pendingSeatAgenda(project, 6)).toEqual([]);
  const selected = pendingSeatAgenda(project, 6);
  expect(selected.map(row => row.ref)).toEqual([fresh.id]);
  expect(pendingSeatAgenda(project, 6).map(row => row.ref)).toEqual([fresh.id]);
  const restarted = spawnSync(process.execPath, ["-e", `
    import { pendingSeatAgenda } from "./src/lib/monitor/seatAgenda";
    const read = () => pendingSeatAgenda(${JSON.stringify(project)}, 6).map(row => row.ref);
    console.log(JSON.stringify([read(), read()]));
  `], { env: { ...process.env }, encoding: "utf8", timeout: 10_000 });
  expect(restarted.status, restarted.stderr).toBe(0);
  expect(JSON.parse(restarted.stdout)).toEqual([[], [fresh.id]]);
  await acknowledgeSeatAgenda(project, selected.map(agendaVersionFor));
  expect(pendingSeatAgenda(project, 6)).toEqual([]);
  expect(db.query<{ count: number }, []>("SELECT count(*) AS count FROM seat_agenda WHERE pending = 1").get()?.count).toBe(112);
}));

test("a taskless question published by a Legatus seat waits for the operator through a rotation without a wake", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  let caller = LEGATUS;
  const service = createMcpToolService(viewerMcpBindings(undefined, formRouteControl(), {
    ...productionDomainDependencies,
    attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: "legatus" }),
  }), new MemoryMcpReceiptStore());
  const asked: string[] = [];
  for (const target of [project, DESTINATION]) {
    const round = await publishPrototype({ clientRequestId: target, title: "Operator choice", questions }, null, { conversationId: LEGATUS }, target);
    expect(await service.callTool("legatus_decide", { reviewId: round.id, skip: true, clientRequestId: target }))
      .toMatchObject({ ok: false, code: "legatus_decision_refused" });
    asked.push(round.id);
    expect(operatorDecisions(target).decisions.map(item => item.id)).toContain(round.id);
    expect(findPrototypeRound(null, round.id)?.decision).toBeUndefined();
  }
  await reconcileLegatusFormAgenda();
  expect(pendingSeatAgenda(project, 1)).toEqual([]);
  const rig = withAgenda(harness({ seat, now: NOW + MINUTE, settings: defaultSeatTickSettings(project),
    stateFile: path.join(process.env.LLV_STATE_DIR!, "operator-question-tick.json") }));
  await runSeatTickCheck(project, rig.deps);
  expect(rig.sent).toHaveLength(0);

  const successor = designate(project, "conversation_legatus_operator_question_successor");
  caller = successor.conversationId;
  await reconcileLegatusFormAgenda();
  const next = withAgenda(harness({ seat: successor, now: NOW + 2 * MINUTE, settings: defaultSeatTickSettings(project),
    stateFile: path.join(process.env.LLV_STATE_DIR!, "operator-question-successor-tick.json") }));
  await runSeatTickCheck(project, next.deps);
  expect(next.sent).toHaveLength(0);
  expect(await service.callTool("legatus_decide", { reviewId: asked[1]!, skip: true, clientRequestId: "successor" }))
    .toMatchObject({ ok: false, code: "legatus_decision_refused" });
  expect(operatorDecisions(DESTINATION).decisions.map(item => item.id)).toContain(asked[1]!);
}));

test("only the Legatus seat runs the capacity check, including a tick with no model wake due", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const checks: string[] = [];
  for (const active of [seat, designate(DESTINATION, destinationWorker)]) {
    const rig = harness({ seat: active, now: NOW + MINUTE, settings: defaultSeatTickSettings(active.project),
      stateFile: path.join(process.env.LLV_STATE_DIR!, `capacity-tick-${active.conversationId}.json`) });
    rig.deps.sources!.capacityGovernor = async (id, conversationId, epoch) => {
      checks.push(`${id}/${conversationId}/${epoch}`);
    };
    await runSeatTickCheck(active.project, rig.deps);
    if (active === seat) expect(rig.sent).toHaveLength(0);
  }
  expect(checks).toEqual([`${project}/${LEGATUS}/${seat.seatEpoch}`]);
}));

test("a governor storage failure leaves incident and launch delivery on the same check", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  await queueCapacityIncident(project, AT, NOW, "Temperature at or above 90 °C", () => true);
  const rig = withAgenda(harness({ seat, now: NOW + MINUTE, settings: defaultSeatTickSettings(project),
    stateFile: path.join(process.env.LLV_STATE_DIR!, "capacity-agenda.json"),
    delivery: { ok: true, target: "structured", outcome: "queued", structured: true, operationId: "capacity-agenda" } }));
  rig.deps.sources!.capacityGovernor = async () => { throw new Error("worker limit store is unreadable"); };
  rig.deps.sources!.reconcileOperatorLaunchAgenda = async () => seedOperatorLaunch(DESTINATION, destinationWorker);
  const record = await runSeatTickCheck(project, rig.deps);
  expect(record?.reasons).toEqual(["capacity-critical", "operator-launch"]);
  expect(rig.sent[0]?.text).toContain("Temperature at or above 90 °C");
  expect(rig.sent[0]?.text).toContain(destinationWorker);
}));
