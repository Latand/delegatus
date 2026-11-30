import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { NextRequest } from "next/server";
import { fs, path, NOW, MINUTE, harness, runSeatTickCheck } from "./seatTickController.fixture";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { internalServiceHeaders, setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { POST as messagePOST } from "@/app/api/orchestrator/message/route";
import { PUT as settingsPUT } from "@/app/api/monitor/seat-tick/settings/route";
import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { productionDomainDependencies, viewerMcpBindings } from "@/lib/mcp/bindings";
import { publishPrototype } from "@/lib/prototypeReview/store";
import { questions } from "@/lib/prototypeReview/questionnaire.fixture";
import { loadTasks, saveTasks } from "@/lib/tasks/store";
import { initializeStateCollectionsAsync } from "@/lib/state/sqliteStateStore";
import { withNativeRelayHandoff } from "@/lib/orchestrator/nativeRelayHandoff";
import { clearSeatRoundsForTests } from "@/lib/prototypeReview/seatRounds";
import { readSeatTickSettings, defaultSeatTickSettings } from "./seatTickSettings";
import { acknowledgeSeatAgenda, legatusMessageReceipt, pendingSeatAgenda, queueLegatusMessage } from "./seatAgenda";

const DESTINATION = "agenda-destination";
const WORKER = "conversation_agenda_destination";
let LEGATUS = "conversation_legatus_fixture";
let destinationWorker = WORKER;
let fixtureSequence = 0;
const AT = new Date(NOW).toISOString();

function designate(project: string, conversationId: string) {
  const clientRequestId = `designate-${conversationId}`;
  beginOrchestratorSeatIntent({ project, conversationId, clientRequestId, mandate: "Review the agenda", mode: "existing", now: AT });
  const result = completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, now: AT });
  if (result.kind !== "activated") throw new Error("fixture seat could not be designated");
  return { ...result.seat, conversationId };
}

async function isolated(run: (project: string) => Promise<void>) {
  fixtureSequence++;
  LEGATUS = `conversation_legatus_fixture_${fixtureSequence}`;
  destinationWorker = `conversation_agenda_destination_${fixtureSequence}`;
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
    setCallerConversationResolverForTests(null);
  }
}

function request(pathname: string, method: "POST" | "PUT", body: object) {
  return new NextRequest(`http://localhost${pathname}`, {
    method, body: JSON.stringify(body),
    headers: { host: "localhost", "x-llv-spawn-capability": "a".repeat(43) },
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
