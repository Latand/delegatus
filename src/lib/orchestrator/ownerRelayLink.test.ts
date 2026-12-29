/** Owner relay over links (docs/design/clone-telegram-hands.md §3, slice D5):
 * a live owner-tier relay run reaches the linked seat of its target's project
 * through the real MCP binding and HTTP route; every other relay caller is
 * refused, and the remote seat's answer reaches this install's seat. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

// Isolate before importing any state-resolving module graph.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-owner-link-relay-"));
const previous = { ...process.env };
for (const [key, folder] of Object.entries({ HOME: "home", TMPDIR: "tmp", LLV_STATE_DIR: "state", XDG_CONFIG_HOME: "config" })) {
  process.env[key] = path.join(root, folder); fs.mkdirSync(process.env[key]!, { recursive: true });
}
// A closed port: nothing here may reach a running Viewer.
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:9";
delete process.env.LLV_ROOT_CONVERSATION_ID;
delete process.env.LLV_SPAWN_CAPABILITY;

const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("./seats");
const { POST: orchestratorPOST } = await import("@/app/api/orchestrator/message/route");
const { viewerMcpBindings, viewerMcpRecoverableTools, viewerMcpToolPolicy } = await import("@/lib/mcp/bindings");
const { createMcpToolService, MemoryMcpReceiptStore, McpDispatchUncertainError } = await import("@/lib/mcp/server");
const { procBackend } = await import("@/lib/proc");
const { reserveRun, changeRun, dropRun, readRunLedger, updateRelayStore } = await import("@/lib/externalRelay/store");
const { ownerTierFor } = await import("@/lib/externalRelay/profile");
const { requestSchema } = await import("@/lib/externalRelay/protocol");
const { contextRequest } = await import("@/lib/externalRelay/request.fixture");
const { LINKED_OWNER_RELAY_DIRECTIVE, OWNER_RELAY_DIRECTIVE, hasRequesterRelayCustody, linkedOwnerRelayAllowed, liveOwnerRelayConversation, liveOwnerRelayRequest, markGuestOwnerHandoffAttempt, ownerRelayHandoff, ownerRelayTargetMatches, ownerRelayTurnOpen } = await import("@/lib/externalRelay/ownerAuthority");
const { openRequesterLease, requesterLeaseWriter } = await import("@/lib/externalRelay/requesterLease");
const { projectIdentityFromRemote } = await import("@/lib/projects/identity");
const { recordProjectRemote } = await import("@/lib/projects/aliases");
const { atomicWrite, linkFile, setShared } = await import("@/lib/links/state");
const { updateRemoteProjects, recordSeatMessages } = await import("@/lib/links/boardLinks");
const { acceptSeatMessages, drainSeatMessages, seatMessagesPart, seatMessageReceipt } = await import("@/lib/links/seatMessages");
const { linkedContext } = await import("@/lib/links/linked");
const { setLinkedSeatEnqueueForTests } = await import("@/lib/links/seatMessageDelivery");
import type { ViewerControlDependencies, ViewerMcpDomainDependencies } from "@/lib/mcp/bindings";
import type { StructuredMessageRequest, StructuredMessageResult } from "@/lib/runtime/structuredMessageDelivery";

const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "registry.json"));
setAgentRegistryForTests(registry);

const runs: string[] = [];
afterEach(() => {
  for (const requestId of runs.splice(0)) dropRun(requestId);
  setLinkedSeatEnqueueForTests(null);
});
afterAll(() => {
  setLinkedSeatEnqueueForTests(null);
  registry.close();
  setAgentRegistryForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
  fs.rmSync(root, { recursive: true, force: true });
});

// This install shares both projects; the linked install "Other" shares only `project`.
const project = projectIdentityFromRemote("https://code.example.test/acme/widget", root)!;
const unshared = projectIdentityFromRemote("https://code.example.test/acme/unshared", root)!;
recordProjectRemote(project);
recordProjectRemote(unshared);
setShared({ v: 1, all: false, projects: [project.project, unshared.project] });
const selfId = ["11223344", "5566", "4777", "8899", "aabbccddeeff"].join("-");
const install = ["00112233", "4455", "4677", "8899", "aabbccddeeff"].join("-");
const peerStore = ["22334455", "6677", "4899", "8aab", "bccddeeff001"].join("-");
const peerToken = "fixture-peer-token";
const relayCredential = "fixture-relay-credential";
atomicWrite(path.join(process.env.LLV_STATE_DIR!, "links/self.json"), { v: 1, installId: selfId, label: "Here", publicUrl: null });
atomicWrite(linkFile("peers"), { v: 1, peers: [{ id: install, install, grantId: ["33445566", "7788", "4aab", "8bcc", "ddeeff001122"].join("-"),
  token: peerToken, label: "Other", url: "http://127.0.0.1:1", store: peerStore, state: "active", lastCall: Date.now(), error: null }] });
updateRemoteProjects(install, [{ key: project.project, name: "widget" }], peerStore);
recordSeatMessages(`peer:${install}`, true);
const link = () => linkedContext().links.find(candidate => candidate.install === install)!;

function actor(seatProject?: string) {
  const spawn = registry.beginSpawnRequest({ engine: "codex", cwd: root, explicitProject: seatProject,
    launchProfile: { cwd: root, title: "Owner link fixture conversation", role: "worker" } });
  if (spawn.kind !== "created") throw new Error("fixture spawn was not created");
  const receipt = spawn.receipt;
  registry.completeSpawn(receipt.launchId, {
    key: { engine: "codex", sessionId: receipt.conversationId.slice("conversation_".length) },
    artifactPath: path.join(root, `${receipt.conversationId}.jsonl`), cwd: root, accountId: null,
    status: "starting", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn",
  });
  const capability = registry.rotateSpawnCapabilityForReceipt(receipt.launchId);
  const id = receipt.conversationId;
  if (seatProject) {
    const key = `fixture-seat-${id}`;
    beginOrchestratorSeatIntent({ project: seatProject, mandate: "fixture mandate", clientRequestId: key, mode: "spawn" });
    completeOrchestratorSeatIntent({ project: seatProject, clientRequestId: key, conversationId: id, path: null });
  }
  return { id, capability };
}
const localSeat = actor(project.project);
actor(unshared.project);

const ownerWords = "Ask the linked machine to hold the release lock.";
function ownerRun(sender: ReturnType<typeof actor>, requestId: string, targetProject: string | null = project.project) {
  const request = requestSchema.parse({ ...contextRequest, input: { ...contextRequest.input,
    requester: { ...contextRequest.input.requester, is_owner: true },
    conversation: contextRequest.input.conversation.map(message => ({ ...message, text: ownerWords })),
  } });
  const owner = ownerTierFor({ ownerTier: true }, request)!;
  updateRelayStore(store => ({ ...store, relays: [{
    id: "paired", api_base: "http://127.0.0.1:1/v1", credential: relayCredential, name: "Relay", origin: "http://127.0.0.1:1", description: "Fixture", pairedAt: "2026-10-01T00:00:00Z", paused: false,
    owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    targets: [{ id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true, ownerTier: true, engine: "codex", model: "auto", effort: "low", project: targetProject, concurrency: 1, hardCapMinutes: 3 }],
  }] }));
  reserveRun({ requestId, leaseId: "lease", relayId: "paired", targetId: "target",
    conversationId: sender.id, childPid: null, childIdentity: null, ownerPid: process.pid,
    ownerIdentity: procBackend.processIdentity(process.pid), runDir: root, startedAt: new Date().toISOString(),
    ownerTurn: { clientAttemptId: `attempt-${requestId}`, request: { text: owner.text, requestText: owner.requestText } },
  });
  runs.push(requestId);
}

async function requesterRun(sender: ReturnType<typeof actor>, requestId: string) {
  ownerRun(sender, requestId);
  const entry = { id: "requester", kind: "requester" as const, key: "u1", project: project.project,
    label: "Trusted person", addedAt: "2026-10-01T00:00:00.000Z", source: "board" as const };
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, targets: relay.targets.map(target => ({
    ...target, ownerTier: undefined, requesters: { revision: 1, entries: [entry] },
  })) })) }));
  const deadlineAt = Date.now() + 60_000;
  const runDir = await fs.promises.mkdtemp(path.join(root, "requester-lease-"));
  const lease = { requestId, leaseId: "lease", relayId: "paired", targetId: "target", runDir, deadlineAt, stallMs: 45_000 };
  await openRequesterLease(lease);
  requesterLeaseWriter(lease).acknowledge(Date.now());
  changeRun(requestId, row => ({ ...row, runDir, ownerTurn: { ...row.ownerTurn!, leaseDeadlineAt: deadlineAt, entry: {
    id: entry.id, kind: entry.kind, project: entry.project, label: entry.label, tier: "requester",
  } } }));
}

function routeRequest(capability: string | undefined, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest("http://127.0.0.1/api/orchestrator/message", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json", ...(capability ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability } : {}), ...headers },
    body: JSON.stringify(body),
  });
}

type Post = (body: Record<string, unknown>, headers: Record<string, string>) => Promise<Record<string, unknown>>;
/** The real HTTP route behind the MCP binding; `around` may lose an answer. */
function toolsFor(sender: ReturnType<typeof actor>, around?: (post: Post, body: Record<string, unknown>, headers: Record<string, string>) => Promise<Record<string, unknown>>) {
  process.env.LLV_SPAWN_CAPABILITY = sender.capability;
  const domain: Partial<ViewerMcpDomainDependencies> = {
    registrySnapshot: () => registry.readOnlySnapshot(),
    attentionAuthority: () => ({ kind: "worker", conversationId: sender.id, role: null }),
    recoveryPredecessors: () => [],
    callerAttribution: () => ({ kind: "agent", conversationId: sender.id, role: "orchestrator" }),
  };
  const bodies: Record<string, unknown>[] = [];
  const post: Post = async (body, headers) => {
    const response = await orchestratorPOST(routeRequest(undefined, body, headers));
    const result = await response.json();
    if (!response.ok) throw new Error(String(result.error));
    return result;
  };
  const transport: ViewerControlDependencies = {
    post: async (pathname, body, headers) => {
      expect(pathname).toBe("/api/orchestrator/message");
      bodies.push(body);
      return around ? around(post, body, headers ?? {}) : post(body, headers ?? {});
    },
  };
  const receipts = new MemoryMcpReceiptStore();
  // A fresh service over the same receipts stands in for a restarted MCP server.
  const create = () => {
    const bindings = viewerMcpBindings(undefined, transport, domain as ViewerMcpDomainDependencies);
    return createMcpToolService(bindings, receipts, viewerMcpToolPolicy(domain as ViewerMcpDomainDependencies),
      { recovery: viewerMcpRecoverableTools(domain as ViewerMcpDomainDependencies) });
  };
  return { bodies, receipts, create, service: create() };
}

function linkArgs(key: string, extra: Record<string, unknown> = {}) {
  // Words unique to the key, so each test finds only its own queued row.
  return { clientRequestId: key, project: project.project, machine: "Other", text: `Hold the release lock until the deploy ends (${key}).`, ...extra };
}
/** Outbound words queued for the linked install, not yet acknowledged. */
const outbox = () => seatMessagesPart(link()).sm.out ?? [];

test("a live owner-tier run reaches the linked seat with the server-built owner quote and one operation id per send", async () => {
  const sender = actor(); ownerRun(sender, "owner-link");
  const tools = toolsFor(sender);
  const args = linkArgs("owner-link-send");
  const accepted = await tools.service.callTool("send_message_to_orchestrator", args);
  expect(accepted).toMatchObject({ ok: true, state: "queued" });
  if (!accepted.ok) throw new Error(accepted.error);
  expect(tools.bodies).toHaveLength(1);
  // The route receives the context words and rebuilds the owner quote itself.
  expect(tools.bodies[0]).toMatchObject({ project: project.project, machine: install, text: args.text });

  const queued = outbox().filter(message => message.t.includes(args.text));
  expect(queued).toHaveLength(1);
  expect(`seatmsg_${queued[0]!.id}`).toBe(String(accepted.operationId));
  expect(queued[0]!.p).toBe(project.project);
  expect(queued[0]!.t).toStartWith(ownerRelayHandoff(args.text, sender.id).linkedText!);
  // Operator authority stays on this install: the quote claims none over the link.
  expect(queued[0]!.t.startsWith(LINKED_OWNER_RELAY_DIRECTIVE)).toBe(true);
  expect(queued[0]!.t).not.toContain(OWNER_RELAY_DIRECTIVE);
  expect(queued[0]!.t).not.toMatch(/carries operator authority/i);
  expect(queued[0]!.t).toContain(JSON.stringify({ text: ownerWords, requestText: null }));
  expect(queued[0]!.t).toContain(args.text);
  // No credential of the pairing or the link leaves with the words.
  for (const secret of [relayCredential, peerToken]) expect(JSON.stringify(queued)).not.toContain(secret);
  expect(readRunLedger().runs.find(run => run.requestId === "owner-link")?.ownerTurn?.handoffOutcome)
    .toMatchObject({ status: "accepted", code: null });

  // The same key replays the same operation; a new key is a new operation.
  expect(await tools.service.callTool("send_message_to_orchestrator", args))
    .toMatchObject({ ok: true, replayed: true, operationId: accepted.operationId });
  expect(tools.bodies).toHaveLength(1);
  const second = await tools.service.callTool("send_message_to_orchestrator", linkArgs("owner-link-second", { text: "Then release the lock." }));
  expect(second).toMatchObject({ ok: true, state: "queued" });
  if (!second.ok) throw new Error(second.error);
  expect(second.operationId).not.toBe(accepted.operationId);
  expect(tools.bodies).toHaveLength(2);
  expect(seatMessageReceipt(String(accepted.operationId))).toMatchObject({ state: "queued" });
  expect(seatMessageReceipt(String(second.operationId))).toMatchObject({ state: "queued" });
});

test("a linked seat gets the publication reference without this machine's form withdrawal; a local seat gets both", () => {
  const sender = actor(); ownerRun(sender, "owner-link-publication");
  const publication = (review: string, key: string) => ({ message_id: review, relation: "replied_to" as const, kind: "decision_form" as const,
    project: { key, name: "widget" }, task_id: "task-widget", source_seat: null, pipeline_id: null, review_id: review, state: "open" as const,
    pr: { number: 27, url: "https://code.example.test/acme/widget/pull/27", state: null }, link: null, checked_revision: null });
  changeRun("owner-link-publication", row => ({ ...row, ownerTurn: { ...row.ownerTurn!,
    publications: [publication("pr_widget", project.project), publication("pr_unshared", unshared.project)] } }));
  const withdrawal = JSON.stringify({ kind: "prototype", taskId: "task-widget", reviewId: "pr_widget" });
  const handoff = ownerRelayHandoff("context", sender.id).forProject!(project.project);
  for (const text of [handoff.linkedText!, handoff.payload.text]) {
    expect(text).toContain('"review_id":"pr_widget"');
    expect(text).toContain("https://code.example.test/acme/widget/pull/27");
    // Another project's item never travels to this seat.
    expect(text).not.toContain("pr_unshared");
  }
  expect(handoff.payload.text).toContain(withdrawal);
  expect(handoff.linkedText).not.toContain(withdrawal);
  // A send that names no project carries no other seat's items.
  expect(ownerRelayHandoff("context", sender.id).payload!.text).not.toContain("pr_widget");
});

test("recovery after a lost answer reads the outbox and never sends twice", async () => {
  const sender = actor(); ownerRun(sender, "owner-lost-answer");
  let lost = true;
  const tools = toolsFor(sender, async (post, body, headers) => {
    const result = await post(body, headers);
    if (lost) { lost = false; throw new McpDispatchUncertainError("fixture answer was lost"); }
    return result;
  });
  const args = linkArgs("owner-lost-answer");
  await tools.create().callTool("send_message_to_orchestrator", args);
  const recovered = await tools.create().callTool("send_message_to_orchestrator", args);
  const queued = outbox().filter(message => message.t.includes(args.text));
  expect(queued).toHaveLength(1);
  expect(recovered).toMatchObject({ outcome: "accepted", state: "queued", operationId: `seatmsg_${queued[0]!.id}` });
  expect(await tools.create().callTool("send_message_to_orchestrator", args)).toMatchObject({ operationId: `seatmsg_${queued[0]!.id}` });
  expect(tools.bodies).toHaveLength(1);
  expect(await tools.create().callTool("send_message_to_orchestrator", { ...args, text: "Different words" }))
    .toMatchObject({ ok: false, code: "idempotency_conflict" });
  expect(tools.bodies).toHaveLength(1);
});

test("an answer lost before the outbox is fenced, and the same-key retry is the only send", async () => {
  const sender = actor(); ownerRun(sender, "owner-fenced");
  let reachRoute = false;
  const tools = toolsFor(sender, async (post, body, headers) => {
    if (!reachRoute) throw new McpDispatchUncertainError("connection lost before outbox admission");
    return post(body, headers);
  });
  const args = linkArgs("owner-fenced");
  expect(await tools.create().callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: false, code: "outcome_unknown" });
  const claimed = (await tools.receipts.lookup(`send_message_to_orchestrator:${args.clientRequestId}`))!;
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse(claimed.binding!.claimedAt) + 30_000);
  let answer: unknown;
  try { answer = await tools.create().callTool("send_message_to_orchestrator", { ...args, recoveryOnly: true }); }
  finally { clock.mockRestore(); }
  expect(answer).toMatchObject({ ok: false, code: "not_executed", details: { state: "not-delivered", resend: "safe", duplicateRisk: false } });
  // The original request arriving late cannot queue the words past the fence.
  const late = { ...tools.bodies[0]! };
  const fenced = await orchestratorPOST(routeRequest(sender.capability, late));
  expect(fenced.status).toBe(409);
  expect(await fenced.json()).toMatchObject({ code: "seat_message_fenced" });
  expect(outbox().filter(message => message.t.includes(args.text))).toHaveLength(0);

  reachRoute = true;
  const retry = await tools.create().callTool("send_message_to_orchestrator", args);
  expect(retry).toMatchObject({ ok: true, state: "queued" });
  if (!retry.ok) throw new Error(retry.error);
  expect(tools.bodies).toHaveLength(2);
  expect(tools.bodies[1]!.seatMessageFence).toBeString();
  // A late original after the retry resolves to the same operation.
  const replay = await orchestratorPOST(routeRequest(sender.capability, late));
  expect(await replay.json()).toMatchObject({ operationId: retry.operationId });
  expect(outbox().filter(message => message.t.includes(args.text)).map(message => `seatmsg_${message.id}`)).toEqual([String(retry.operationId)]);
});

for (const caller of ["requester", "guest", "stage", "worker"] as const) {
  test(`a ${caller} gets orchestrator_relay_refused over a link through MCP and HTTP`, async () => {
    const sender = actor();
    const requestId = `refused-${caller}`;
    if (caller === "requester") await requesterRun(sender, requestId);
    if (caller === "guest") {
      ownerRun(sender, requestId);
      // A verified guest handoff still has its owner run; it hands over only to this install's seat.
      changeRun(requestId, row => ({ ...row, ownerTurn: { ...row.ownerTurn!, seatHandoff: true,
        rawRequest: { delivery: "guest", input: { requester: { is_owner: true, is_anonymous_admin: false } } },
        entry: { id: "earlier-switch-target", kind: "paired-owner", tier: "owner", project: project.project, label: "Paired owner" } } }));
    }
    if (caller === "stage") registry.rememberMembership(sender.id as `conversation_${string}`, { kind: "pipeline", containerId: "pipeline-fixture",
      stageId: "build", role: "builder", slot: "build", parentConversationId: null, stageOrder: 0, round: 1 });
    const before = outbox().length;
    const tools = toolsFor(sender);
    expect(await tools.service.callTool("send_message_to_orchestrator", linkArgs(`refused-${caller}`)))
      .toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
    expect(tools.bodies).toEqual([]);
    const response = await orchestratorPOST(routeRequest(sender.capability, { project: project.project, machine: install,
      text: "Hold the release lock.", clientMessageId: `refused-${caller}-http` }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "orchestrator_relay_refused", admission: "refused" });
    expect(outbox()).toHaveLength(before);
  });
}

test("an unshared project gets project_not_linked through MCP and HTTP", async () => {
  const sender = actor(); ownerRun(sender, "owner-unshared", unshared.project);
  const before = outbox().length;
  const tools = toolsFor(sender);
  expect(await tools.service.callTool("send_message_to_orchestrator", linkArgs("owner-unshared", { project: unshared.project })))
    .toMatchObject({ ok: false, code: "project_not_linked" });
  expect(tools.bodies).toEqual([]);
  const response = await orchestratorPOST(routeRequest(sender.capability, { project: unshared.project, machine: install,
    text: "Hold the release lock.", clientMessageId: "owner-unshared-http" }));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "project_not_linked", admission: "refused" });
  expect(outbox()).toHaveLength(before);
});

test("an owner run reaches a linked seat only for its target's project", async () => {
  const sender = actor(); ownerRun(sender, "owner-other-project", project.project);
  const tools = toolsFor(sender);
  expect(await tools.service.callTool("send_message_to_orchestrator", linkArgs("owner-other-project", { project: unshared.project })))
    .toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
  expect(tools.bodies).toEqual([]);
});

test("an owner run that settles between binding and HTTP admission queues nothing", async () => {
  const sender = actor(); ownerRun(sender, "owner-settles");
  const before = outbox().length;
  let refusal: Record<string, unknown> | undefined;
  const tools = toolsFor(sender, async (_post, body, headers) => {
    dropRun("owner-settles");
    const response = await orchestratorPOST(routeRequest(undefined, body, headers));
    refusal = { status: response.status, ...(await response.json()) };
    throw new Error(String(refusal?.error));
  });
  expect(await tools.service.callTool("send_message_to_orchestrator", linkArgs("owner-settles"))).toMatchObject({ ok: false });
  expect(tools.bodies).toHaveLength(1);
  // The route re-checks the run itself and refuses before any queue write.
  expect(refusal).toMatchObject({ status: 403, code: "orchestrator_relay_refused", admission: "refused" });
  expect(outbox()).toHaveLength(before);
});

test("an owner run whose lease the service ended before the stop is written queues nothing over a link", async () => {
  const sender = actor(); ownerRun(sender, "owner-lease-lost");
  const before = outbox().length;
  let refusal: Record<string, unknown> | undefined;
  const tools = toolsFor(sender, async (_post, body, headers) => {
    changeRun("owner-lease-lost", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, leaseLoss: { at: "2026-10-01T00:00:00.000Z", delivery: null } } }));
    const response = await orchestratorPOST(routeRequest(undefined, body, headers));
    refusal = { status: response.status, ...(await response.json()) };
    throw new Error(String(refusal?.error));
  });
  expect(await tools.service.callTool("send_message_to_orchestrator", linkArgs("owner-lease-lost"))).toMatchObject({ ok: false });
  expect(tools.bodies).toHaveLength(1);
  expect(refusal).toMatchObject({ status: 403, code: "orchestrator_relay_refused", admission: "refused" });
  expect(await tools.service.callTool("send_message_to_orchestrator", linkArgs("owner-lease-lost-retry")))
    .toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
  expect(tools.bodies).toHaveLength(1);
  expect(outbox()).toHaveLength(before);
});

test("an owner quote over the 8000-unit link limit is refused with what counts toward it", async () => {
  const sender = actor(); ownerRun(sender, "owner-too-long");
  const before = outbox().length;
  // Context within the limit by itself; the server-built quote around it is not.
  const response = await orchestratorPOST(routeRequest(sender.capability, { project: project.project, machine: install,
    text: "x".repeat(7_900), clientMessageId: "owner-too-long-http" }));
  expect(response.status).toBe(409);
  const body = await response.json();
  expect(body).toMatchObject({ code: "message_too_long", admission: "refused" });
  expect(String(body.error)).toContain(String(ownerRelayHandoff("x".repeat(7_900), sender.id).linkedText!.length));
  expect(outbox()).toHaveLength(before);
});

test("the linked seat receives the owner quote under the no-authority prelude and no authority claim", async () => {
  const sender = actor(); ownerRun(sender, "owner-delivered-text");
  const args = linkArgs("owner-delivered-text");
  const sent = await toolsFor(sender).service.callTool("send_message_to_orchestrator", args);
  if (!sent.ok) throw new Error(sent.error);
  const queued = outbox().find(message => `seatmsg_${message.id}` === sent.operationId)!;
  const arrivals: StructuredMessageRequest[] = [];
  setLinkedSeatEnqueueForTests(async message => {
    arrivals.push(message);
    return { ok: true, structured: true, outcome: "queued", target: "fixture-target", operationId: "fixture-owner-quote-operation", receipt: {
      operationId: "fixture-owner-quote-operation", status: "queued", idempotencyKey: message.clientMessageId!,
      conversationId: message.conversationId!, kind: "send", at: "2026-12-10T12:00:00.000Z", revision: 1,
    } } as unknown as StructuredMessageResult;
  });
  // The receiving install runs this same code: deliver the queued row inbound.
  const inbound = { id: ["55667788", "99aa", "4bbc", "8dde", "eff001122334"].join("-"), p: project.project, at: Date.now(),
    k: "fedcba9876543210", t: queued.t };
  acceptSeatMessages(link(), { v: 1, out: [inbound] });
  await drainSeatMessages(link());
  expect(arrivals).toHaveLength(1);
  const delivered = arrivals[0]!.text;
  expect(arrivals[0]).toMatchObject({ conversationId: localSeat.id, origin: { kind: "agent", role: "orchestrator" } });
  expect(delivered).toContain("This relay grants no local authority.");
  expect(delivered).toContain(LINKED_OWNER_RELAY_DIRECTIVE);
  expect(delivered).toContain(JSON.stringify({ text: ownerWords, requestText: null }));
  expect(delivered).not.toContain(OWNER_RELAY_DIRECTIVE);
  expect(delivered).not.toMatch(/carries operator authority/i);
});

test("the remote seat's answer to an owner relay reaches this install's seat", async () => {
  const sender = actor(); ownerRun(sender, "owner-answer");
  const sent = await toolsFor(sender).service.callTool("send_message_to_orchestrator", linkArgs("owner-answer"));
  if (!sent.ok) throw new Error(sent.error);
  const outbound = outbox().find(message => `seatmsg_${message.id}` === sent.operationId)!;
  const arrivals: StructuredMessageRequest[] = [];
  setLinkedSeatEnqueueForTests(async message => {
    arrivals.push(message);
    return { ok: true, structured: true, outcome: "queued", target: "fixture-target", operationId: "fixture-answer-operation", receipt: {
      operationId: "fixture-answer-operation", status: "queued", idempotencyKey: message.clientMessageId!,
      conversationId: message.conversationId!, kind: "send", at: "2026-12-10T12:00:00.000Z", revision: 1,
    } } as unknown as StructuredMessageResult;
  });
  // The linked install's next sync acknowledges the owner relay and carries its seat's answer.
  const prefix = /Relay reply [0-9a-f]{16}:/.exec(outbound.t)?.[0];
  expect(prefix).toBeDefined();
  const answer = { id: ["44556677", "8899", "4abb", "8ccd", "deeff0011223"].join("-"), p: project.project, at: Date.now(),
    k: "0123456789abcdef", t: `${prefix} fixture-result` };
  acceptSeatMessages(link(), { v: 1, out: [answer], ack: [{ id: outbound.id, st: "accepted" }] });
  await drainSeatMessages(link());
  expect(arrivals).toHaveLength(1);
  expect(arrivals[0]).toMatchObject({ conversationId: localSeat.id, origin: { kind: "agent", role: "orchestrator" } });
  expect(arrivals[0]!.text).toContain(answer.t);
  expect(seatMessageReceipt(String(sent.operationId))).toMatchObject({ state: "accepted" });
  const tools = toolsFor(sender);
  const receipt = () => tools.create().callTool("message_receipt", { operationId: sent.operationId, clientRequestId: "linked-read" });
  expect(await receipt()).toMatchObject({ reply: { text: "fixture-result" } });
  expect(await toolsFor(actor()).service.callTool("message_receipt", { operationId: sent.operationId })).not.toHaveProperty("reply");
  setShared({ v: 1, all: false, projects: [unshared.project] });
  try {
    expect(await receipt()).not.toHaveProperty("reply");
  } finally { setShared({ v: 1, all: false, projects: [project.project, unshared.project] }); }
  expect(await receipt()).toMatchObject({ reply: { text: "fixture-result" }, replayed: false });
  changeRun("owner-answer", row => ({ ...row, ownerTurn: { ...row.ownerTurn!,
    leaseLoss: { at: "2026-10-01T00:00:00.000Z", delivery: "unconfirmed" } } }));
  expect(await receipt()).not.toHaveProperty("reply");
  dropRun("owner-answer");
  ownerRun(sender, "owner-answer-next");
  expect(await receipt()).not.toHaveProperty("reply");
  // The answer is delivered once, even when the same sync part arrives again.
  acceptSeatMessages(link(), { v: 1, out: [answer] });
  await drainSeatMessages(link());
  expect(arrivals).toHaveLength(1);
});

test("a run whose lease the service ended quotes nothing to a local seat and yields to the next run of its conversation", async () => {
  const sender = actor(); ownerRun(sender, "owner-lease-ended");
  const local = (key: string) => orchestratorPOST(routeRequest(sender.capability,
    { project: project.project, conversationId: localSeat.id, clientMessageId: key, text: "Local context." }));
  expect(ownerRelayHandoff("context", sender.id).payload?.text).toContain(OWNER_RELAY_DIRECTIVE);
  changeRun("owner-lease-ended", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, leaseLoss: { at: "2026-10-01T00:00:00.000Z", delivery: "unconfirmed" } } }));
  expect(ownerRelayHandoff("context", sender.id)).toEqual({ payload: null, requester: false });
  expect(ownerRelayTargetMatches(sender.id, project.project, localSeat.id)).toBe(false);
  expect(await markGuestOwnerHandoffAttempt(sender.id)).toBe(false);
  const refused = await local("lease-ended-local");
  expect([refused.status, (await refused.json()).code]).toEqual([403, "orchestrator_relay_refused"]);
  // It still counts as an open turn for the reads a relay reply is refused.
  expect(liveOwnerRelayConversation(sender.id)).toBe(false);
  expect(ownerRelayTurnOpen(sender.id)).toBe(true);
  // The ended row comes first in the ledger and still holds the conversation.
  const ended = readRunLedger().runs.find(row => row.requestId === "owner-lease-ended")!;
  runs.push("owner-next-turn");
  reserveRun({ ...ended, requestId: "owner-next-turn", leaseId: "next-lease",
    ownerTurn: { clientAttemptId: "attempt-owner-next-turn", request: { text: "The next instruction.", requestText: null } } });
  expect(liveOwnerRelayRequest(sender.id)?.requestId).toBe("owner-next-turn");
  expect(ownerRelayHandoff("context", sender.id).payload?.text).toContain("The next instruction.");
  expect(ownerRelayHandoff("context", sender.id).payload?.text).not.toContain(ownerWords);
  expect(linkedOwnerRelayAllowed(sender.id, project.project)).toBe(true);
});

test("a trusted requester's run whose lease the service ended keeps its conversation restricted", async () => {
  const sender = actor(); await requesterRun(sender, "requester-lease-ended");
  expect(ownerRelayHandoff("context", sender.id)).toMatchObject({ requester: true, payload: { requesterRequestId: "requester-lease-ended" } });
  changeRun("requester-lease-ended", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, leaseLoss: { at: "2026-10-01T00:00:00.000Z", delivery: null } } }));
  expect(ownerRelayHandoff("context", sender.id)).toEqual({ payload: null, requester: true });
  expect(hasRequesterRelayCustody(sender.id)).toBe(true);
  expect(linkedOwnerRelayAllowed(sender.id, project.project)).toBe(false);
});

test("link tools check the live owner turn and target project on the server", async () => {
  const { agentLinksPOST } = await import("@/lib/links/agentLinksHttp");
  const sender = actor();
  const post = (body: Record<string, unknown> = { action: "check" }) =>
    agentLinksPOST(routeRequest(sender.capability, body)).then(result => result.status);
  expect(await post()).toBe(403);
  ownerRun(sender, "link-check");
  expect(await post()).toBe(200);
  expect(await post({ action: "share", project: unshared.project, clientRequestId: "link-check-other" })).toBe(403);
  dropRun("link-check");
  expect(await post()).toBe(403);
  await requesterRun(sender, "link-check-requester");
  expect(await post()).toBe(403);
});
