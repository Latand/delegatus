import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-delivery-team-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.HOME = path.join(root, "home");
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
process.env.LLV_STRUCTURED_HOSTS = "1";
const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
const { claimInstall, createInvite, redeemJoin } = await import("@/lib/team/members");
const { messageSenders } = await import("@/lib/team");
const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");
const { conversationHostPOST } = await import("@/app/api/conversation-host/handlers");
const { POST: mountedPOST } = await import("@/app/api/conversation-host/route");
const { CompanionStorage } = await import("./storage");
const { CompanionAdmission } = await import("./admission");
const { companionDeliveryPaths, sendCompanionMessage } = await import("./deliveryPaths");
const { runCompanionTool } = await import("./tools");
const { fixtureBoardReads } = await import("./boardReads.fixture");
let registry: InstanceType<typeof AgentRegistry>;
let count = 0;
let delivered: Record<string, unknown>[];
let heldTexts: string[];
let scan: () => void = () => {};
beforeEach(() => {
  resetTeamStoreForTests();
  registry?.close();
  process.env.LLV_STATE_DIR = path.join(root, `state-${++count}`);
  registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR, "registry.json"));
  setAgentRegistryForTests(registry);
  delivered = [];
  heldTexts = [];
  scan = () => {};
  setConversationHostDependenciesForTests({
    completedFileScan: async () => { scan(); return { snapshot: { files: [] } } as never; },
    recordOperatorRequest: () => null,
    collectImagePayloads: () => ({ images: [], error: null }),
    enqueueStructuredMessage: async message => {
      delivered.push({ ...message });
      const held = registry.holdDelivery(message.conversationId as never, message.text, message.clientMessageId ?? null, "text", [], null,
        { policy: message.policy, origin: message.origin });
      heldTexts.push(registry.snapshot().heldDeliveries[held.id].text);
      registry.recordDeliveryOutcome(held.id, "delivered", null, "delivered");
      return { ok: true, structured: true, outcome: "delivered", target: null, operationId: held.command.operationId } as never;
    },
  });
});
afterAll(() => {
  resetTeamStoreForTests();
  registry?.close();
  setAgentRegistryForTests(null);
  setConversationHostDependenciesForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});
const desktop = { surface: "desktop" as const, browser: "chrome" as const };
function fixture() {
  const store = teamStore();
  const owner = claimInstall(store, "Owner", desktop);
  const human = redeemJoin(store, createInvite(store, owner.member, null).code, "Member", desktop);
  const project = "team-project";
  const spawn = registry.beginSpawnRequest({ engine: "codex", cwd: root, explicitProject: project, launchProfile: { cwd: root, title: "Manager fixture", role: "worker" } });
  if (spawn.kind !== "created") throw new Error("fixture spawn refused");
  const receipt = spawn.receipt;
  registry.completeSpawn(receipt.launchId, { key: { engine: "codex", sessionId: receipt.conversationId.slice("conversation_".length) },
    artifactPath: path.join(root, `${receipt.conversationId}.jsonl`), cwd: root, accountId: null, status: "starting", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  beginOrchestratorSeatIntent({ project, mandate: "Fixture mandate", clientRequestId: "fixture-seat", mode: "spawn" });
  completeOrchestratorSeatIntent({ project, clientRequestId: "fixture-seat", conversationId: receipt.conversationId, path: null });
  const admission = new CompanionAdmission(new CompanionStorage(), companionDeliveryPaths);
  const session = admission.create({ project, locale: "en", authority: "live-model", startedBy: { memberId: human.member.id } });
  return { store, owner, human, admission, session };
}
function request(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("http://127.0.0.1/api/conversation-host", { method: "POST", headers: { host: "127.0.0.1", "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) });
}

test("losing the relay session after browser verification never attributes a member to the owner", async () => {
  const { human, session } = fixture();
  const { MEMBER_COOKIE } = await import("@/lib/team/sessions");
  const { admitOrchestratorRelay } = await import("@/lib/orchestrator/relay");
  const { conversationId } = companionDeliveryPaths.recipient(session.project)!;
  const req = request({}, { cookie: `${MEMBER_COOKIE}=${human.cookie}` });
  const uncertain = { headers: req.headers, cookies: request({}).cookies };
  expect(admitOrchestratorRelay(uncertain, session.project, conversationId, "Review", "retry")).toMatchObject({
    ok: false, reason: "authority_unreadable",
  });
  expect(admitOrchestratorRelay(req, session.project, conversationId, "Review", "retry")).toMatchObject({
    ok: true, origin: { kind: "operator", teammateId: human.member.id },
  });
});

test.each(["browser", "connector"] as const)("the %s relay takes its author from the verified caller", async via => {
  const { human, owner, session } = fixture();
  const { MEMBER_COOKIE } = await import("@/lib/team/sessions");
  const { grantQueueWorkspace } = await import("@/test-helpers/queueWorkspace");
  grantQueueWorkspace(root, owner.member.id, human.member.id);
  teamStore().insertWorkspaceProject({ project: session.project, workspaceId: "w_queue", addedBy: owner.member.id, addedAt: "2026-01-02T00:00:00.000Z" });
  const { conversationId } = companionDeliveryPaths.recipient(session.project)!;
  const body = { conversationId, orchestratorRelayProject: session.project, clientMessageId: "relay-test",
    text: "Review", origin: { kind: "operator" }, memberId: owner.member.id };
  const response = via === "browser"
    ? await mountedPOST(request(body, { "content-type": "application/json", cookie: `${MEMBER_COOKIE}=${human.cookie}` }))
    : await conversationHostPOST(request(body), { actor: { kind: "member", memberId: human.member.id } });
  if (!response.ok) throw new Error(await response.text());
  expect(delivered.map(row => row.origin)).toEqual([{ kind: "operator", teammate: true, teammateId: human.member.id }]);
});

test("the actual host handler stamps the stored starting member, sends once, and keeps voice origin and steer-or-queue", async () => {
  const f = fixture();
  expect(await f.admission.delegate(f.session.id, "voice-call", "live-turn", "Review the plan")).toEqual({ state: "sent", status: "delivered" });
  const held = Object.values(f.admission.session(f.session.id).proposals)[0];
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({ origin: { kind: "operator", channel: "voice-delegatus", teammate: true, teammateId: f.human.member.id }, policy: "steer-or-queue" });
  expect(messageSenders([held.delivery!.clientMessageId])[held.delivery!.clientMessageId]).toMatchObject({ memberId: f.human.member.id, name: "Member" });
  expect(f.store.events({ actions: ["message.sent"], limit: 10 })).toMatchObject([{ actor: { kind: "member", memberId: f.human.member.id } }]);
  await f.admission.confirm(f.session.id, { proposalId: held.proposal.proposalId, decision: "send", via: "tap" });
  expect(delivered).toHaveLength(1);
  const persisted = fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "voice-companion.json"), "utf8");
  expect(persisted).not.toContain(f.human.cookie);
  expect(persisted).not.toContain(f.owner.cookie);
});

test("an HTTP body or header cannot select the in-process actor, and cookie-less HTTP is refused", async () => {
  const f = fixture();
  const proposal = f.admission.propose(f.session.id, "call", "turn", "Review", { autosend: true })!;
  const row = f.admission.session(f.session.id).proposals[proposal.proposalId];
  const body = { orchestratorRelayProject: row.proposal.recipient.project, conversationId: row.proposal.recipient.conversationId,
    clientMessageId: row.delivery!.clientMessageId, text: row.text, voiceDelegatus: { sessionId: f.session.id, proposalId: proposal.proposalId },
    actor: { kind: "member", memberId: f.human.member.id } };
  const response = await mountedPOST(request(body, { "x-member-id": f.human.member.id }));
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: "member_required" });
  expect(delivered).toEqual([]);
  const denied = await conversationHostPOST(request({ text: "Review", conversationId: row.proposal.recipient.conversationId }), { actor: { kind: "operator" } });
  expect(denied.status).toBe(401);
});

for (const duringScan of [false, true]) test(`starter revocation ${duringScan ? "during the handler await" : "before send"} prevents dispatch and author stamping`, async () => {
    const f = fixture();
    const revoke = () => f.store.updateMember({ ...f.human.member, status: "revoked", revokedAt: new Date().toISOString() });
    if (duringScan) scan = revoke; else revoke();
    const outcome = await f.admission.delegate(f.session.id, `call-${duringScan}`, `turn-${duringScan}`, "Review");
    expect(outcome).toEqual({ state: "sent", status: "failed", failureCode: "member_required" });
    const held = Object.values(f.admission.session(f.session.id).proposals)[0];
    expect(delivered).toEqual([]);
    expect(messageSenders([held.delivery!.clientMessageId])).toEqual({});
    f.admission.retire(f.session.id);
});

test("a solo starter cannot send after the installation enters team mode", async () => {
  const f = fixture();
  const proposal = f.admission.propose(f.session.id, "solo-call", "solo-turn", "Review", { autosend: true })!;
  const row = f.admission.session(f.session.id).proposals[proposal.proposalId];
  const result = await sendCompanionMessage({ sessionId: f.session.id, proposalId: proposal.proposalId, delivery: row.delivery!, text: row.text!, startedBy: { operator: true } });
  expect(result).toEqual({ status: "failed", operationId: null, code: "member_required" });
  expect(delivered).toEqual([]);
});

test("an error response that names an operation retains its unknown fate and original operation", async () => {
  const f = fixture();
  const proposal = f.admission.propose(f.session.id, "call-operation", "turn-operation", "Review", { autosend: true })!;
  const held = f.admission.session(f.session.id).proposals[proposal.proposalId];
  const result = await sendCompanionMessage({ sessionId: f.session.id, proposalId: proposal.proposalId, delivery: held.delivery!, text: held.text!, startedBy: f.session.startedBy },
    async () => new Response(JSON.stringify({ code: "voice_seat_changed", operationId: "op-already-admitted" }), { status: 409, headers: { "content-type": "application/json" } }));
  expect(result).toEqual({ status: "unknown", operationId: "op-already-admitted", code: "voice_seat_changed" });
});


for (const unit of ["ї", "🎙"]) for (const confirm of [false, true]) test(`composed 4000-scalar task reaches the real handler intact (unit=${unit}, confirmation=${confirm})`, async () => {
  const f = fixture();
  const instruction = "Перевір задачу. " + unit.repeat(4000 - [..."Перевір задачу. "].length);
  const context = { project: f.session.project, sessionId: f.session.id, callId: "long-call", delegationId: "long-turn", admission: f.admission,
    reads: fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] }), endConversation() {} };
  const result = await runCompanionTool(context, "request_orchestrator_delegation", { instruction, confirmation_reason: confirm ? "Confirm this task." : null });
  expect(result).toMatchObject({ status: confirm ? "awaiting_confirmation" : "sent" });
  const held = Object.values(f.admission.session(f.session.id).proposals)[0];
  if (confirm) {
    expect(delivered).toHaveLength(0);
    await f.admission.confirm(f.session.id, { proposalId: held.proposal.proposalId, decision: "send", via: "tap" });
  }
  expect(delivered).toHaveLength(1);
  expect(delivered[0].text).toBe(f.admission.session(f.session.id).proposals[held.proposal.proposalId].text!);
  expect(heldTexts).toEqual([delivered[0].text as string]);
  expect(delivered[0].filePaths).toBeUndefined();
  expect(String(delivered[0].text)).toStartWith(instruction + "\n\n[Voice Delegatus wrote this request");
  expect(delivered[0].images).toEqual([]);
  expect(held.proposal.instruction).toBe(instruction);
  expect(f.admission.session(f.session.id).events.filter(event => event.type === "delegation.tool.called")).toMatchObject([{ instruction }]);
  expect(await runCompanionTool({ ...context, callId: "overflow" }, "request_orchestrator_delegation", { instruction: unit.repeat(4001) })).toMatchObject({ status: "too_long" });
  await expect(runCompanionTool({ ...context, callId: "envelope-overflow" }, "request_orchestrator_delegation", { instruction: unit.repeat(6001) })).rejects.toThrow("INVALID_TOOL_ARGUMENTS");
  expect(delivered).toHaveLength(1);
});

test("starter revocation while the structured probe is held prevents legacy fallback", async () => {
  const f = fixture();
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const probing = new Promise<void>(resolve => { entered = resolve; });
  let legacyCalls = 0;
  setConversationHostDependenciesForTests({
    completedFileScan: async () => ({ snapshot: { files: [] } }) as never,
    recordOperatorRequest: () => null,
    collectImagePayloads: () => ({ images: [], error: null }),
    enqueueStructuredMessage: async () => { entered(); await held; return null; },
    deliverConversationMessage: async () => { legacyCalls++; throw new Error("revoked member reached legacy transport"); },
  });
  const pending = f.admission.delegate(f.session.id, "held-probe-call", "held-probe-turn", "Review");
  await probing;
  f.store.updateMember({ ...f.human.member, status: "revoked", revokedAt: new Date().toISOString() });
  release();
  expect(await pending).toEqual({ state: "sent", status: "failed", failureCode: "member_required" });
  expect(legacyCalls).toBe(0);
  expect(delivered).toEqual([]);
});

for (const backend of ["api", "codex"] as const) test(`slice 3: ${backend} adoption replays the real host relay once after a lost send reply and two lost starts`, async () => {
  const f = fixture(); f.admission.retire(f.session.id);
  const { CompanionLiveSessions } = await import("./liveSession");
  const { FakeLiveProvider } = await import("./fakeProvider");
  let now = Date.UTC(2026, 10, 11, 12), attempts = 0;
  const reports: import("@/lib/bridge/types").BridgeReportV1[] = [];
  const storage = new CompanionStorage(() => now); storage.updateSettings({ enabled: true, backend });
  const admission = new CompanionAdmission(storage, { ...companionDeliveryPaths, reports: () => reports,
    send: async binding => { const result = await companionDeliveryPaths.send(binding); if (++attempts === 1) throw new Error("lost send reply"); return result; } }, () => now);
  const provider = new FakeLiveProvider(); if (backend === "codex") Object.defineProperty(provider, "backend", { value: "codex" });
  const service = new CompanionLiveSessions(storage, admission, fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] }), provider,
    { now: () => now, key: () => "synthetic-credential", timers: false });
  const p = await service.start({ project: f.session.project, locale: "en", sdp: "v=0", startedBy: f.session.startedBy });
  provider.replay(p.providerId, { type: "session.input_transcript.delta", event_id: "operator", delta: "Review the plan", start_ms: 0, end_ms: 400 });
  await service.drain(p.sessionId);
  await admission.delegate(p.sessionId, "lost-call", "lost-turn", "Review the plan");
  const request = Object.values(admission.session(p.sessionId).proposals)[0];
  expect(request.status).toBe("unknown"); expect(delivered).toHaveLength(1);
  reports.push({ id: "relay-report", seq: 1, project: f.session.project, at: new Date(now).toISOString(), class: "completed", body: "RELAY_RESULT",
    origin: { kind: "manager", conversationId: request.delivery!.recipient.conversationId, role: "orchestrator" } });
  admission.pollReports(p.sessionId); await service.close(p.sessionId, "transport");
  for (let i = 0; i < 2; i++) {
    const input = { project: f.session.project, locale: "en" as const, sdp: `lost-${i}`, requestId: `lost-start-${i}`, startedBy: f.session.startedBy, resume: p.sessionId, cursor: {} };
    expect(await service.start(input)).toEqual(await service.start(input));
  }
  const n = await service.start({ project: f.session.project, locale: "en", sdp: "v=3", startedBy: f.session.startedBy, resume: p.sessionId, cursor: {} });
  await service.events(n.sessionId, 0); now += 15_001; await service.events(n.sessionId, 0); await service.events(n.sessionId, 0);
  expect(attempts).toBe(2); expect(delivered).toHaveLength(1); expect(Object.values(registry.snapshot().heldDeliveries)).toHaveLength(1);
  expect(admission.session(n.sessionId).proposals[request.proposal.proposalId]).toMatchObject({ status: "delivered", delivery: { clientMessageId: request.delivery!.clientMessageId } });
  expect(provider.commands.filter(row => row.type === "session.commentary.append" && String(row.content).includes("RELAY_RESULT"))).toHaveLength(1);
  await service.close(n.sessionId);
});
