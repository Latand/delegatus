import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NextRequest } from "next/server";
import { childFixture, emptySeatTickState, fs, hostedSeat, path, NOW, MINUTE, harness, readSeatTickState, realTransport, runSeatTickCheck, setAgentRegistryForTests, writeSeatTickState } from "./seatTickController.fixture";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { internalServiceHeaders, setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { POST as messagePOST } from "@/app/api/orchestrator/message/route";
import { GET as settingsGET, PUT as settingsPUT } from "@/app/api/monitor/seat-tick/settings/route";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { productionDomainDependencies, viewerMcpBindings } from "@/lib/mcp/bindings";
import { createMcpToolService, MemoryMcpReceiptStore } from "@/lib/mcp/server";
import { withWorkspaceMcpFence } from "@/lib/mcp/workspaceFence";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { publishPrototype } from "@/lib/prototypeReview/store";
import { questions } from "@/lib/prototypeReview/questionnaire.fixture";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import { initializeStateCollectionsAsync } from "@/lib/state/sqliteStateStore";
import { withNativeRelayHandoff } from "@/lib/orchestrator/nativeRelayHandoff";
import { clearSeatRoundsForTests } from "@/lib/prototypeReview/seatRounds";
import { readSeatTickSettings, defaultSeatTickSettings } from "./seatTickSettings";
import { acknowledgeSeatAgenda, legatusMessageReceipt, pendingSeatAgenda, queueLegatusMessage, SeatAgendaRefusal } from "./seatAgenda";
import { teamStore, resetTeamStoreForTests } from "@/lib/team/store";
import { createWorkspace } from "@/lib/team/workspaces";
import { memberWorkspacePrincipal } from "@/lib/team/workspacePrincipal";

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
    try { db.exec("DELETE FROM seat_agenda"); }
    finally { db.close(); }
    await run(project);
  }
  finally {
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
  return { seat: designate(project, LEGATUS, memberWorkspacePrincipal(store, member.id, project)!), grant, revoke };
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

test("a Legatus direct send to a project seat enters the same agenda", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  const response = await conversationHostPOST(request("/api/conversation-host", "POST", {
    conversationId: destinationWorker, clientMessageId: "legatus-conversation-send", text: "Check the destination backlog",
  }));
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ ok: true, outcome: "queued" });
  expect(pendingSeatAgenda(DESTINATION, 10)).toMatchObject([{ text: "Check the destination backlog", urgent: 0 }]);
}));

test("an authenticated native MCP caller handoff keeps a Legatus send on the recipient agenda", () => isolated(async project => {
  designate(project, LEGATUS);
  designate(DESTINATION, destinationWorker);
  const body = { conversationId: destinationWorker, clientMessageId: "native-legatus-send", text: "Check the destination backlog" };
  const result = await withNativeRelayHandoff(body, () => LEGATUS, headers => conversationHostPOST(new NextRequest("http://localhost/api/conversation-host", {
    method: "POST", body: JSON.stringify(body), headers: { host: "localhost", ...internalServiceHeaders("mcp"), ...headers },
  })));
  expect(result.status).toBe(202);
  expect(await result.json()).toMatchObject({ ok: true, outcome: "queued" });
  expect(pendingSeatAgenda(DESTINATION, 10)).toMatchObject([{ kind: "legatus-message", text: body.text, urgent: 0 }]);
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

test("an ordinary Legatus message waits for the destination's wake and an urgent one queues as its wake", () => isolated(async project => {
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
  expect(legatusMessageReceipt(ordinary.operationId)?.state).toBe("queued");

  const urgent = await send("urgent-message", "Review the release hold.", true);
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
  const urgent = await send("pending-urgent-message", "Review the release hold.", true);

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

test("a member-scoped Legatus sees and relays only projects in that member's reach", () => isolated(async project => {
  const { seat: legatusSeat, revoke } = memberSeat(project);
  designate(DESTINATION, destinationWorker);
  designate("agenda-outside", "conversation_agenda_outside");
  {
    using db = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"));
    const insert = db.query("INSERT INTO seat_agenda(id, kind, target, source_project, ref, text) VALUES (?, 'legatus-question', '', ?, ?, '')");
    insert.run("allowed-form", DESTINATION, "allowed-form");
    insert.run("outside-form", "agenda-outside", "outside-form");
  }

  expect(pendingSeatAgenda(project, 10).map(row => row.ref)).toEqual(["allowed-form"]);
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
  expect(receipts.query<{ id: string; pending: number }, []>("SELECT id, pending FROM seat_agenda WHERE target = '' ORDER BY id").all())
    .toEqual([{ id: "allowed-form", pending: 0 }, { id: "outside-form", pending: 1 }]);
  expect(receipts.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM seat_agenda WHERE target = 'agenda-outside' AND kind = 'legatus-message' AND sender = ?").get(LEGATUS)?.count).toBe(0);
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

test("forms from different projects and an operator launch coalesce behind one Legatus wake", () => isolated(async project => {
  const seat = designate(project, LEGATUS);
  const formInput = { clientRequestId: "choose-release", title: "Choose next steps", questions };
  const source = { conversationId: destinationWorker };
  const taskId = "task-agenda-form";
  saveTasks([{ id: taskId, project: "another-project", status: "inbox", placement: "unplaced", text: "Review next steps",
    assignments: [], createdAt: AT, updatedAt: AT }]);
  const taskRound = await publishPrototype(formInput, taskId, source);
  const seatRound = await publishPrototype({ ...formInput, clientRequestId: "choose-layout" }, null, source, DESTINATION);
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
    callerAttribution: () => ({ kind: "agent", conversationId: LEGATUS, role: "legatus" }),
    taskSelectionSource: () => null as never,
    listTaskRecords: () => [{ id: "installation-task", project: "another-project", status: "inbox", placement: "unplaced", text: "Installation-wide" }] as never,
    loadTasks: () => [{ id: "installation-task", project: "another-project", status: "inbox", placement: "unplaced", text: "Installation-wide" }] as never,
  }).list_tasks!;
  await expect(board({ project: "another-project" })).resolves.toMatchObject({ tasks: [{ id: "installation-task" }] });
  const first = await check();
  expect(first.record?.reasons).toEqual(["legatus-question", "operator-launch"]);
  expect(first.rig.sent).toHaveLength(1);
  expect(first.rig.sent[0]!.text).toContain(taskRound.id);
  expect(first.rig.sent[0]!.text).toContain(seatRound.id);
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
