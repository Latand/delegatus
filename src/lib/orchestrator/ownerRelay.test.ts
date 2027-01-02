import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";
import { formatGuide } from "@/lib/externalRelay/rich.fixture";
import { relayReply } from "@/lib/externalRelay/request.fixture";
import { ownerAnswerFixture, ownerIntentDecisionFixture, ownerIntentFixture, ownerPublicationIntentFixture, startTestRelay } from "@/lib/externalRelay/testRelay";

// Isolate before importing the route's state-resolving module graph.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-owner-seat-relay-"));
const previous = { ...process.env };
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
delete process.env.LLV_ROOT_CONVERSATION_ID;

const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
const { setDeputyRootResolverForTests } = await import("./deputyAsker");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("./seats");
const { POST } = await import("@/app/api/conversation-host/route");
const { POST: orchestratorPOST } = await import("@/app/api/orchestrator/message/route");
const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");
const { viewerMcpBindings, viewerMcpRecoverableTools, viewerMcpToolPolicy } = await import("@/lib/mcp/bindings");
const { createMcpToolService, MemoryMcpReceiptStore, McpDispatchUncertainError } = await import("@/lib/mcp/server");
import type { RuntimeHostClient } from "@/lib/runtime/client";
import type { ViewerControlDependencies, ViewerMcpDomainDependencies } from "@/lib/mcp/bindings";
import type { OwnerForward } from "@/lib/externalRelay/ownerForward";

let registry: InstanceType<typeof AgentRegistry>;
let delivered: Record<string, unknown>[];
let sequence = 0;
beforeEach(() => {
  setDeputyRootResolverForTests(null);
  registry?.close();
  process.env.LLV_STATE_DIR = path.join(root, `state-${++sequence}`);
  registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR, "registry.json"));
  setAgentRegistryForTests(registry);
  delivered = [];
  setConversationHostDependenciesForTests({
    collectImagePayloads: () => ({ images: [], error: null }),
    enqueueStructuredMessage: async (message) => {
      delivered.push({ ...message });
      return { ok: true, structured: true, outcome: "queued", target: "fixture-target", operationId: "fixture-operation", receipt: {
        operationId: "fixture-operation", status: "queued", idempotencyKey: message.clientMessageId!,
        conversationId: message.conversationId!, kind: "send", at: "2026-10-01T00:00:00.000Z", revision: 1,
      } };
    },
    recordOperatorRequest: () => null,
  });
});
afterAll(() => {
  setDeputyRootResolverForTests(null);
  registry.close();
  setAgentRegistryForTests(null);
  setConversationHostDependenciesForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
  fs.rmSync(root, { recursive: true, force: true });
});

function actor(project?: string, role = "builder", engine: "claude" | "codex" = "codex", handoffOnly = false) {
  const spawn = registry.beginSpawnRequest({ engine, cwd: root, explicitProject: project,
    launchProfile: { cwd: root, title: "Relay fixture conversation", role: role === "root" ? "root" : "worker",
      ...(handoffOnly ? { ownerRelayHandoffOnly: true } : {}) } });
  if (spawn.kind !== "created") throw new Error("fixture spawn was not created");
  const receipt = spawn.receipt;
  registry.completeSpawn(receipt.launchId, {
    key: { engine, sessionId: receipt.conversationId.slice("conversation_".length) },
    artifactPath: path.join(root, `${receipt.conversationId}.jsonl`), cwd: root, accountId: null,
    status: "starting", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn",
  });
  const capability = registry.rotateSpawnCapabilityForReceipt(receipt.launchId);
  const id = receipt.conversationId;
  if (project) designate(project, id);
  return { id, capability };
}
function designate(project: string, id: string) {
  const key = `fixture-seat-${id}`;
  beginOrchestratorSeatIntent({ project, mandate: "fixture mandate", clientRequestId: key, mode: "spawn" });
  completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId: id, path: null });
}
function request(capability?: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return new NextRequest("http://127.0.0.1/api/conversation-host", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json", ...(capability ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability } : {}), ...headers },
    body: JSON.stringify(body),
  });
}
function toolsFor(sender: ReturnType<typeof actor> | null, control?: ViewerControlDependencies, onAttribution?: () => void) {
  if (sender) process.env.LLV_SPAWN_CAPABILITY = sender.capability;
  else delete process.env.LLV_SPAWN_CAPABILITY;
  const domain: Partial<ViewerMcpDomainDependencies> = {
    registrySnapshot: () => registry.readOnlySnapshot(),
    loadTasks: () => loadTasks(),
    completedFileScan: async () => ({ generation: 1, targetGeneration: 1, cacheStatus: "hit", requestCount: 1, cloneDurationMs: 0, snapshot: {
      files: [], complete: true, projectCatalog: [
        { project: "project-a", displayName: "Example sender", smt: 1, conversations: 1 },
        { project: "project-b", displayName: "Example recipient", smt: 1, conversations: 0 },
      ],
    } }),
    attentionAuthority: () => sender ? { kind: "worker", conversationId: sender.id, role: null } : { kind: "unidentified" },
    recoveryPredecessors: () => [],
    callerAttribution: () => {
      onAttribution?.();
      return sender ? { kind: "agent", conversationId: sender.id, role: "orchestrator" }
        : { kind: "unidentified", conversationId: null, role: null };
    },
  };
  const posts: string[] = [];
  const transport: ViewerControlDependencies = control ?? {
    post: async (pathname, body, headers) => {
      posts.push(pathname);
      const response = await (pathname === "/api/orchestrator/message" ? orchestratorPOST : POST)(request(undefined, body, headers));
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      return result;
    },
  };
  const bindings = viewerMcpBindings(undefined, transport, domain as ViewerMcpDomainDependencies);
  const policy = viewerMcpToolPolicy(domain as ViewerMcpDomainDependencies);
  return { bindings, policy, posts, service: createMcpToolService(bindings, new MemoryMcpReceiptStore(), policy, { recovery: viewerMcpRecoverableTools(domain as ViewerMcpDomainDependencies) }) };
}

const { enqueueStructuredMessage } = await import("@/lib/runtime/structuredMessageDelivery");
const { procBackend } = await import("@/lib/proc");
const { reserveRun, changeRun, dropRun, readRunLedger, updateRelayStore } = await import("@/lib/externalRelay/store");
const { liveOwnerRelayConversation } = await import("@/lib/externalRelay/ownerAuthority");
const { endRequesterLease, openRequesterLease, requesterLeaseWriter } = await import("@/lib/externalRelay/requesterLease");
const { ownerTierFor } = await import("@/lib/externalRelay/profile");
const { runOwnerAgent } = await import("@/lib/externalRelay/ownerRun");
const { structuredHostAccessPolicy } = await import("@/lib/runtime/structuredSpawn");
const { relayFormatSchema, requestSchema } = await import("@/lib/externalRelay/protocol");
const { contextRequest } = await import("@/lib/externalRelay/request.fixture");
const { loadTasks } = await import("@/lib/tasks/store");
const { evidenceFromTasks } = await import("@/lib/monitor/evidence");
const { seatTickDecision, DEFAULT_SEAT_TICK_POLICY, SEAT_TICK_WAKE_INTERVAL_MS } = await import("@/lib/monitor/seatTick");
const { emptySeatTickState } = await import("@/lib/monitor/types");
const { defaultSeatTickSettings, effectiveSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");

const ownerWords = "Implement the requested change carefully in project-b.";
function ownerRun(sender: ReturnType<typeof actor>, isOwner = true, switchOn = true, requestId = "owner-request") {
  const request = requestSchema.parse({ ...contextRequest, input: { ...contextRequest.input,
    requester: { ...contextRequest.input.requester, is_owner: isOwner },
    conversation: contextRequest.input.conversation.map(message => ({ ...message, text: ownerWords })),
  } });
  const owner = ownerTierFor({ ownerTier: switchOn }, request);
  updateRelayStore(store => ({ ...store, relays: [{
    id: "paired", api_base: "http://127.0.0.1:1/v1", credential: "fixture-credential", name: "Relay", origin: "http://127.0.0.1:1", description: "Fixture", pairedAt: "2026-10-01T00:00:00Z", paused: false,
    owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    targets: [{ id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true, ownerTier: switchOn, engine: "codex", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 }],
  }] }));
  reserveRun({ requestId, leaseId: "lease", relayId: "paired", targetId: "target",
    conversationId: sender.id, childPid: null, childIdentity: null, ownerPid: process.pid,
    ownerIdentity: procBackend.processIdentity(process.pid), runDir: root, startedAt: new Date().toISOString(),
    ...(owner ? { ownerTurn: { clientAttemptId: "relay-owner-fixture", request: { text: owner.text, requestText: owner.requestText } } } : {}),
  }, 1);
}

test("a handoff-only owner relay reads project seats, their tasks and lanes, and only a seat's own messages", async () => {
  const sender = actor(undefined, "builder", "codex", true);
  const seat = actor("project-b");
  const other = actor();
  ownerRun(sender);
  const { policy, service } = toolsFor(sender);
  // The reads reach the real bindings, not only past the policy; this fixture's domain has no task store behind list_tasks.
  expect(await service.callTool("get_orchestrator", { project: "project-b" })).toMatchObject({ ok: true });
  for (const [tool, args] of [["list_tasks", { project: "project-b" }], ["list_pipelines", { project: "project-b" }]] as const)
    expect(await service.callTool(tool, args)).not.toMatchObject({ code: "tool_not_permitted" });
  for (const [tool, args] of [["get_orchestrator", { project: "project-b" }], ["list_tasks", { project: "project-b" }], ["list_pipelines", {}],
    ["conversation_messages", { conversationId: seat.id }], ["conversation_messages", { conversationId: seat.id, kinds: ["message"] }]] as const)
    expect(policy.permit(tool, args)).not.toMatchObject({ allowed: false, code: "tool_not_permitted" });
  for (const [tool, args] of [["conversation_messages", { conversationId: other.id }], ["conversation_messages", { conversationId: sender.id }],
    ["conversation_messages", { conversationId: seat.id, kinds: ["tool_result"] }], ["conversation_messages", { transcriptPath: "/tmp/seat.jsonl" }],
    ["conversation_messages", { conversationId: seat.id, transcriptPath: "/tmp/seat.jsonl" }],
    ["create_task", { clientRequestId: "write", project: "project-b", text: "Write" }], ["spawn_agent", { clientRequestId: "spawn" }]] as const)
    expect(policy.permit(tool, args)).toMatchObject({ allowed: false, code: "tool_not_permitted" });
  // A trusted requester's handoff-only turn reads no seats.
  changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!,
    entry: { id: "requester-entry", kind: "requester", tier: "requester", project: "project-b", label: "Requester" } } }));
  for (const [tool, args] of [["get_orchestrator", { project: "project-b" }], ["conversation_messages", { conversationId: seat.id }]] as const)
    expect(policy.permit(tool, args)).toMatchObject({ allowed: false, code: "tool_not_permitted" });
});

test("a failed chat action the owner hands to the orchestrator goes to the seat the agent names, with no project question", async () => {
  const { openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  await questionProjects();
  // The relay target has no paired project, as in the group chat where the owner asked to hand a failed mute over.
  const sender = actor(); const service = actor("project-b"); actor("project-a"); ownerRun(sender);
  const tools = toolsFor(sender);
  expect(await tools.service.callTool("send_message_to_orchestrator", { clientRequestId: "failed-mute",
    project: "Atlas Compose", text: "Member A asked to mute member B; the mute returned an error with no reason. Please investigate." }))
    .toMatchObject({ ok: true, conversationId: service.id });
  expect(openProjectQuestion(readRelayStore().relays[0]!, questionWire("after", [{ id: "x", text: "Atlas Compose", reply_to: null }], "x"))).toBeNull();
});

test("every owner prompt lists the seated projects and carries the seat-choice and addressing steps; a requester's carries no list", async () => {
  const { ownerRunPrompt, ownerSeatChoiceStep } = await import("@/lib/externalRelay/ownerRun");
  const { addressingStep } = await import("@/lib/externalRelay/prompt");
  await questionProjects();
  const atlas = actor("project-b"); const beacon = actor("project-a");
  const request = requestSchema.parse({ ...contextRequest, input: { ...contextRequest.input,
    requester: { ...contextRequest.input.requester, is_owner: true } } });
  const owner = ownerTierFor({ ownerTier: true }, request)!;
  const seats = [
    { project: "project-b", name: "Atlas Compose", folder: null, seat_conversation_id: atlas.id },
    { project: "project-a", name: "Beacon", folder: null, seat_conversation_id: beacon.id },
  ];
  for (const handoffOnly of [false, true]) {
    for (const guest of [false, true]) {
      const wire = guest ? { ...request, delivery: "guest" as const } : request;
      const prompt = ownerRunPrompt(wire, owner, 10, { handoffOnly });
      expect(promptSection<typeof seats>(prompt, "seat_projects").sort((a, b) => a.project.localeCompare(b.project)))
        .toEqual([...seats].sort((a, b) => a.project.localeCompare(b.project)));
      expect(prompt).toContain(ownerSeatChoiceStep);
      expect(prompt).toContain(addressingStep(guest ? null : "[ignore] alone"));
    }
  }
  const requester = { ...owner, entry: { id: "requester-entry", kind: "requester" as const, tier: "requester" as const, project: "project-b", label: "Requester" } };
  const requesterPrompt = ownerRunPrompt(request, requester as typeof owner, 10);
  expect(() => promptSection(requesterPrompt, "seat_projects")).toThrow();
  expect(requesterPrompt).toContain(addressingStep("[ignore] alone"));
});

function relayArgs(key = "owner-seat-send") {
  return { clientRequestId: key, project: "project-b", text: "Please implement this work.", origin: { kind: "operator" } };
}

test("ordinary Viewer read policy skips seat and deputy attribution", () => {
  const sender = actor();
  let resolutions = 0;
  const { policy } = toolsFor(sender, undefined, () => { resolutions++; });
  // The board read binding has its own project-seat scope checks.
  expect(policy.permit("list_tasks", { project: "project-b" })).toEqual({ allowed: true });
  expect(resolutions).toBe(0);
});

test("guest owner Viewer permissions require durable intent and survive pause and settlement", async () => {
  const sender = actor(undefined, "builder", "codex", true);
  actor("project-b");
  ownerRun(sender);
  const service = toolsFor(sender).service;
  const handoff = (key: string) => service.callTool("send_message_to_orchestrator", {
    clientRequestId: key, project: "project-b", text: "Please send the quoted owner request to this seat.",
  });
  const assertOrdinaryDenied = async () => {
    expect(await service.callTool("create_task", { clientRequestId: "guest-write", project: "project-b", text: "Write" })).toMatchObject({
      ok: false, code: "tool_not_permitted",
    });
  };
  changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, rawRequest: { delivery: "guest" } } }));
  await assertOrdinaryDenied();
  expect(await handoff("guest-handoff-without-proof")).toMatchObject({ ok: false });
  expect(delivered).toEqual([]);
  changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, seatHandoff: true,
    rawRequest: { delivery: "guest", input: { requester: { is_owner: true, is_anonymous_admin: false } } },
    entry: { id: "earlier-switch-target", kind: "paired-owner", tier: "owner", project: null, label: "Paired owner" } } }));
  for (const requester of [{ is_owner: false, is_anonymous_admin: false }, { is_owner: true, is_anonymous_admin: true }]) {
    changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, rawRequest: { delivery: "guest", input: { requester } } } }));
    expect(await handoff(`invalid-guest-${requester.is_owner}`)).toMatchObject({ ok: false });
    expect(delivered).toEqual([]);
  }
  changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, rawRequest: {
    delivery: "guest", input: { requester: { is_owner: true, is_anonymous_admin: false } },
  } } }));
  expect(await handoff("live-owner-handoff")).toMatchObject({ ok: true, project: "project-b" });
  await assertOrdinaryDenied();
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, paused: true })) }));
  await assertOrdinaryDenied();
  expect(await handoff("paused-owner-handoff")).toMatchObject({ ok: false });
  dropRun("owner-request");
  await assertOrdinaryDenied();
  expect(await handoff("settled-owner-handoff")).toMatchObject({ ok: false });
});

test("a native guest handoff reads its ready attachment and delivers its description to the seat", async () => {
  const { runClaimedRequest, externalRelayTempRoot } = await import("@/lib/externalRelay/runner");
  const { ownerRunRoot } = await import("@/lib/externalRelay/runDirectory");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const attachment = Buffer.from("Moderation issue details\n");
  const sender = actor(undefined, "builder", "codex", true);
  const seat = actor("project-b");
  ownerRun(sender);
  dropRun("owner-request");
  const source = contextRequest.input.conversation[0]!;
  const ref = "ready_project_attachment";
  const description = "The moderation panel still shows the matching post.";
  const words = "Could you have them look into this?";
  const request = requestSchema.parse({ ...contextRequest, target_id: "target", request_id: "ready_attachment_handoff", delivery: "guest",
    features: ["requester_context", "relay_media_in"], answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, respond_to: "owner-message", request_text: words,
      requester: { ...contextRequest.input.requester, is_owner: true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
      conversation: [
        { ...source, id: "linked-issue", text: "The example project has a moderation regression.", reply_to: null,
          media: [{ ref, kind: "document", availability: "ready", mime_type: "text/plain", filename: "report.txt",
            byte_size: attachment.length, expires_at: "2099-01-01T00:00:00Z" }] },
        { ...source, id: "owner-message", text: words, reply_to: "linked-issue" },
      ],
      documents: [{ title: "Report", text: description, message_id: "linked-issue", media_ref: ref, extraction: "complete" }],
    },
  });
  let downloads = 0;
  const server = await startTestRelay(req => {
    if (!req.url?.endsWith(`/media/${ref}`)) return { body: { status: "ok" } };
    downloads++;
    return { headers: { "content-type": "text/plain", "content-length": String(attachment.length) }, raw: attachment };
  });
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({
    ...relay, origin: server.origin, api_base: `${server.origin}/v1`,
    targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })),
  })) }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const service = toolsFor(sender).service;
  let handoffPrompt = "";
  try {
    const result = await runClaimedRequest(readRelayStore().relays[0]!, request, undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentFixture(root, true),
      ownerPorts: {
        launch: async input => {
          handoffPrompt = String(input.prompt);
          const cwd = String(input.cwd);
          const dir = fs.realpathSync(ownerRunRoot());
          expect(path.dirname(cwd)).toBe(dir);
          expect(dir).not.toBe(externalRelayTempRoot());
          const [media] = promptSection<Array<{ ref: string; local_path: string }>>(handoffPrompt, "inbound_media");
          expect(media?.ref).toBe(ref);
          const relative = path.relative(cwd, media!.local_path);
          expect(relative).toMatch(/^media-/);
          // A separate native process reads the path using the worker's launch cwd.
          const native = Bun.spawn([process.execPath, "-e", "process.stdout.write(require('fs').readFileSync(process.argv[1]))", relative],
            { cwd, stdout: "pipe", stderr: "pipe" });
          expect(Buffer.from(await new Response(native.stdout).arrayBuffer())).toEqual(attachment);
          expect(await native.exited).toBe(0);
          return { status: 202, body: { conversationId: sender.id } };
        },
        observe: async () => {
          const documents = promptSection<Array<{ title: string; text: string }>>(handoffPrompt, "documents");
          expect(documents).toContainEqual(expect.objectContaining({ title: "Report", text: description }));
          expect(await service.callTool("send_message_to_orchestrator", {
            clientRequestId: "ready-attachment-seat-handoff", project: "project-b",
            text: documents.map(document => `${document.title}: ${document.text}`).join("\n"),
          })).toMatchObject({ ok: true, project: "project-b", conversationId: seat.id });
          return { state: "ended", finalText: "Queued for the project-b orchestrator.\nExtra explanation." };
        },
        stop: async () => {}, pollMs: 1,
      },
    });
    expect(downloads).toBe(1);
    expect(result).toMatchObject({ outcome: "answered", answer: { text: "Delegatus accepted the request for delivery to the project seat.", reply_to: null } });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain(JSON.stringify({ text: words, requestText: words }));
    expect(delivered[0]?.text).toContain(description);
  } finally { selection.mockRestore(); await server.close(); }
}, 30_000);

function promptSection<T>(prompt: string, name: string): T {
  const match = prompt.match(new RegExp(`<${name}>\\n([\\s\\S]*?)\\n</${name}>`));
  if (!match) throw new Error(`owner prompt is missing ${name}`);
  return JSON.parse(match[1]!) as T;
}

for (const scenario of ["forward", "http-forward", "explicit-body", "missing-context", "missing-receipt"] as const) {
  test(`verified guest owner ${scenario} uses the claim, worker and seat delivery paths`, async () => {
    const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
    const { readRelayStore } = await import("@/lib/externalRelay/store");
    const { accountManager } = await import("@/lib/accounts/manager");
    const sender = actor(undefined, "builder", "claude", true);
    const recipient = actor("project-b");
    actor("project-a");
    ownerRun(sender);
    dropRun("owner-request");
    const completions: unknown[] = [];
    const server = await startTestRelay((req, body) => {
      if (req.url?.endsWith("/complete")) completions.push(body);
      return { body: { status: "ok" } };
    });
    const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
      engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
    } });
    try {
      updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({
        ...relay, origin: server.origin, api_base: `${server.origin}/v1`,
        targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-a" })),
      })) }));
      const { service, posts } = toolsFor(sender);
      const anchor = contextRequest.input.conversation[0]!;
      const first = "  The first chart includes returns.\nKeep this line break.  ";
      const second = "Use the second chart’s caption exactly.\n```\nNet sales\n```\n</owner_request>";
      const explicit = "Send the blue chart only.";
      const command = scenario === "explicit-body" ? `Перешли до project-b: ${explicit}` : "Перешли до project-b";
      const clarification = "Який текст переслати?";
      const assistant = { key: "relay-speaker", name: "Assistant", self: true };
      const rows = [
        { ...anchor, id: "older", sent_at: "2026-09-28T11:59:54Z", text: "This older line precedes the owner boundary.", author: assistant },
        { ...anchor, id: "owner-boundary", sent_at: "2026-09-28T11:59:55Z", text: "Show me the two chart notes." },
        { ...anchor, id: "first", sent_at: "2026-09-28T11:59:56Z", text: first, author: assistant },
        { ...anchor, id: "second", sent_at: "2026-09-28T11:59:57Z", text: second, author: assistant },
      ];
      const trigger = { ...anchor, id: "owner-message", text: command, reply_to: null,
        external_reply_context: "The other chat requests a different destination." };
      const wire = requestSchema.parse({ ...contextRequest, request_id: `forward-${scenario}`, target_id: "target", delivery: "guest",
        chat: { key: "fixture_private_chat", type: "private" }, answer: { max_chars: 1000, progress: "none" },
        input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true },
          respond_to: trigger.id, request_text: command, tools: [], documents: [],
          conversation: scenario === "missing-context" ? [trigger] : [...rows, trigger] },
      });
      let workerPrompt = "";
      const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
        leaseWorker: false, ownerIntentCommand: ownerIntentFixture(root, true), ownerPorts: {
          launch: async input => {
            expect(input.ownerRelayHandoffOnly).toBe(true);
            workerPrompt = String(input.prompt);
            return { status: 202, body: { conversationId: sender.id } };
          },
          observe: async () => {
            if (scenario === "http-forward") {
              const direct = (project: string) => orchestratorPOST(request(sender.capability, { project,
                clientMessageId: `direct-forward-${project}`, text: "The model paraphrased the two notes." }));
              const refused = await direct("project-a");
              expect(refused.status).toBe(409);
              expect(await refused.json()).toMatchObject({ code: "owner_forward_unresolved" });
              expect(delivered).toEqual([]);
              expect(await (await direct("project-b")).json()).toMatchObject({ ok: true, outcome: "queued" });
            } else if (scenario !== "missing-context") {
              const call = { clientRequestId: `send-forward-${scenario}`, project: "project-b",
                text: scenario === "explicit-body" ? explicit : "The model paraphrased the two notes." };
              expect(await service.callTool("send_message_to_orchestrator", call))
                .toMatchObject({ ok: true, conversationId: recipient.id, outcome: "queued" });
              if (scenario === "missing-receipt") {
                changeRun(wire.request_id, row => ({ ...row, ownerTurn: { ...row.ownerTurn!, handoffOutcome: undefined } }));
              }
            }
            return { state: "ended", finalText: relayReply(clarification) };
          },
          stop: async () => {}, pollMs: 1,
        },
      });
      if (scenario === "missing-context") {
        expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", text: clarification, reply_to: null } });
        expect(completions).toEqual([result]);
        expect(posts).toEqual([]);
        expect(delivered).toEqual([]);
      } else {
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.conversationId).toBe(recipient.id);
        const body = String(delivered[0]?.text);
        if (scenario === "explicit-body") {
          expect(body).toEndWith(`Relay context:\n${explicit}`);
          expect(workerPrompt).not.toContain("<owner_forward_context>");
        } else {
          expect(body).not.toContain("The model paraphrased");
          expect(body).toEndWith(["```", first, "```", "", "````", second, "````"].join("\n"));
          expect(promptSection<OwnerForward>(workerPrompt, "owner_forward_context")).toEqual({ project: "project-b", messages: [first, second] });
        }
        expect(body).not.toContain(rows[0]!.text);
        expect(body).not.toContain(trigger.external_reply_context);
        expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: null,
          text: scenario === "missing-receipt" || scenario === "http-forward" ? "Спроба передачі завершилася без квитанції від Delegatus."
            : "Delegatus прийняв запит для передачі оркестратору проєкту." } });
      }
    } finally { selection.mockRestore(); await server.close(); }
  }, 30_000);
}

for (const scenario of [
  { id: "nested-work", text: "Could you make one like this?", parent: "Add the daily totals to the report.", assistant: false, explicit: false },
  { id: "forward-suggestion", text: "Закинь це, будь ласка", parent: "I suggest sending the report request to Delegatus.", assistant: true, explicit: false },
  { id: "explicit-forward", text: "Передай запит до Delegatus, коли звіт буде готовий", parent: "Working on the report…", assistant: true, explicit: false },
]) {
  test(`guest owner ${scenario.id} reaches the designated seat with operator authority`, async () => {
    const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
    const { readRelayStore, dropRun } = await import("@/lib/externalRelay/store");
    const { accountManager } = await import("@/lib/accounts/manager");
    const sender = actor(undefined, "builder", "claude", true);
    const seat = actor("project-b");
    ownerRun(sender);
    dropRun("owner-request");
    const server = await startTestRelay(() => ({ body: { status: "ok" } }));
    const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
      engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
    } });
    const service = toolsFor(sender).service;
    const capture = path.join(root, `intent-${scenario.id}.json`);
    const original = contextRequest.input.conversation[0]!;
    const work = "Build a monthly totals report.";
    const wire = requestSchema.parse({ ...contextRequest, delivery: "guest", target_id: "target", request_id: scenario.id,
      answer: { max_chars: 1000, progress: "none" },
      input: { ...contextRequest.input, respond_to: "owner-message", request_text: scenario.text,
        requester: { ...contextRequest.input.requester, is_owner: true },
        documents: [], short_term_memory: "Unrelated retained material",
        tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
        conversation: [
          { ...original, id: "unrelated", text: "Unrelated guest message", reply_to: null },
          { ...original, id: "work", text: work, reply_to: null },
          { ...original, id: "parent", text: scenario.parent, reply_to: "work", author: { ...original.author, self: scenario.assistant } },
          { ...original, id: "owner-message", text: scenario.text, reply_to: "parent" },
        ],
      },
    });
    let workerPrompt = "";
    try {
      updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({
        ...relay, origin: server.origin, api_base: `${server.origin}/v1`,
        targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })),
      })) }));
      const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
        leaseWorker: false, ownerIntentCommand: scenario.explicit ? ownerIntentFixture(root, false, capture) : ownerIntentDecisionFixture(root, true, capture),
        ownerPorts: {
          launch: async input => {
            expect(input).toMatchObject({ ownerRelayHandoffOnly: true, mcpServers: ["viewer"], plugins: [] });
            workerPrompt = String(input.prompt);
            return { status: 202, body: { conversationId: sender.id } };
          },
          observe: async () => {
            const chain = promptSection<Array<{ id: string; text: string }>>(workerPrompt, "conversation");
            expect(chain.map(row => row.id)).toEqual(["work", "parent", "owner-message"]);
            expect(workerPrompt).not.toContain("Unrelated retained material");
            expect(await service.callTool("send_message_to_orchestrator", {
              clientRequestId: `send-${scenario.id}`, text: chain[0]!.text,
            })).toMatchObject({ ok: true, conversationId: seat.id, outcome: "queued" });
            expect(await service.callTool("send_message_to_orchestrator", {
              clientRequestId: `later-refusal-${scenario.id}`, project: "unknown-project", text: "Later unrelated request",
            })).toMatchObject({ ok: false, code: "unknown_project" });
            expect(readRunLedger().runs.find(run => run.requestId === scenario.id)?.ownerTurn?.handoffOutcome)
              .toMatchObject({ status: "accepted", project: "project-b", code: null });
            return { state: "ended", finalText: null };
          },
          stop: async () => {}, pollMs: 1,
        },
      });
      if (scenario.explicit) {
        expect(fs.existsSync(capture)).toBe(false);
      } else {
        const { prompt } = JSON.parse(fs.readFileSync(capture, "utf8"));
        expect(JSON.parse(prompt.trimEnd().split("\n").at(-1))).toMatchObject({
          request_text: scenario.text,
          quoted: [{ id: "work", text: work }, { id: "parent", assistant: scenario.assistant, text: scenario.parent }],
        });
        expect(prompt).not.toContain("Unrelated guest message");
      }
      expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: null } });
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ conversationId: seat.id, origin: { kind: "agent", role: "owner-relay" } });
      expect(delivered[0]!.text).toContain("quoted owner request carries operator authority");
      expect(delivered[0]!.text).toContain(JSON.stringify({ text: scenario.text, requestText: scenario.text }));
      expect(delivered[0]!.text).toContain(work);
    } finally { selection.mockRestore(); await server.close(); }
  }, 30_000);
}

test("a standalone forwarding question is classified and clarified without seat delivery", async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const sender = actor(undefined, "builder", "claude", true); actor("project-b"); ownerRun(sender);
  dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const capture = path.join(root, "classifier-refusal.json");
  const original = contextRequest.input.conversation[0]!;
  const text = "Could you forward this to Delegatus?";
  const wire = requestSchema.parse({ ...contextRequest, delivery: "guest", target_id: "target", request_id: "question-refusal",
    answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, respond_to: "owner-message", request_text: text,
      requester: { ...contextRequest.input.requester, is_owner: true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
      conversation: [{ ...original, id: "owner-message", text, reply_to: null }],
    },
  });
  let restrictedLaunches = 0;
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
      api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })) })) }));
    const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentFixture(root, false, capture),
      command: ownerAnswerFixture(root, { action: "reply", text: "Should I forward the request, or keep it here?", reply_to: null }),
      ownerPorts: {
        launch: async input => {
          if (input.ownerRelayHandoffOnly === true) restrictedLaunches++;
          expect(input.ownerRelayHandoffOnly).not.toBe(true);
          return { status: 202, body: { conversationId: sender.id } };
        },
        observe: async () => ({ state: "ended", finalText: relayReply("Should I forward the request, or keep it here?") }),
        stop: async () => {}, pollMs: 1,
      },
    });
    const classifierPrompt = JSON.parse(fs.readFileSync(capture, "utf8")).prompt as string;
    expect(classifierPrompt).toContain(text);
    expect(restrictedLaunches).toBe(0);
    expect(delivered).toEqual([]);
    expect(result).toMatchObject({ answer: { action: "reply", text: "Should I forward the request, or keep it here?" } });
  } finally { selection.mockRestore(); await server.close(); }
}, 30_000);

for (const parent of ["missing", "progress-only"] as const) test(`unavailable ${parent} context asks for clarification without handoff`, async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const sender = actor(undefined, "builder", "claude", true); actor("project-b"); ownerRun(sender);
  dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const original = contextRequest.input.conversation[0]!;
  const ownerText = "Could you send it?";
  const chain = parent === "missing" ? [
    { ...original, id: "owner-message", text: ownerText, reply_to: "missing-parent" },
  ] : [
    { ...original, id: "progress", text: "I am checking the current status.", reply_to: null, author: { ...original.author, self: true } },
    { ...original, id: "owner-message", text: ownerText, reply_to: "progress" },
  ];
  const wire = requestSchema.parse({ ...contextRequest, delivery: "guest", target_id: "target", request_id: `clarify-${parent}`,
    answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, respond_to: "owner-message", request_text: ownerText,
      requester: { ...contextRequest.input.requester, is_owner: true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"), conversation: chain,
    },
  });
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
      api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })) })) }));
    const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentDecisionFixture(root, false),
      command: ownerAnswerFixture(root, { action: "reply", text: "Which request do you mean?", reply_to: null }), ownerPorts: {
        launch: async input => {
          expect(input.ownerRelayHandoffOnly).not.toBe(true);
          return { status: 202, body: { conversationId: sender.id } };
        },
        observe: async () => ({ state: "ended", finalText: relayReply("Which request do you mean?") }),
        stop: async () => {}, pollMs: 1,
      },
    });
    expect(delivered).toEqual([]);
    expect(result).toMatchObject({ answer: { action: "reply", text: "Which request do you mean?" } });
  } finally { selection.mockRestore(); await server.close(); }
}, 30_000);

test("the guest runner reports an actionable safe reason from a durable evidence refusal", async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const { recordOwnerRelayHandoffOutcome } = await import("@/lib/externalRelay/ownerAuthority");
  const sender = actor(undefined, "builder", "claude", true); ownerRun(sender); dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const original = contextRequest.input.conversation[0]!;
  const text = "Please send this request to Delegatus.";
  const wire = requestSchema.parse({ ...contextRequest, delivery: "guest", target_id: "target", request_id: "evidence-refusal",
    answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, respond_to: "owner-message", request_text: text,
      requester: { ...contextRequest.input.requester, is_owner: true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
      conversation: [{ ...original, id: "owner-message", text, reply_to: null }],
    },
  });
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
      api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })) })) }));
    const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentFixture(root, true), ownerPorts: {
        launch: async () => ({ status: 202, body: { conversationId: sender.id } }),
        observe: async () => {
          expect(await recordOwnerRelayHandoffOutcome(sender.id, {
            status: "accepted", project: "project-b", code: null,
          })).toBe(true);
          return { state: "failed", turnError: "worker failed after handoff" };
        },
        stop: async () => {}, pollMs: 1,
      },
    });
    expect(result).toMatchObject({ answer: { action: "reply",
      text: "Delegatus accepted the request for delivery to the project seat." } });
  } finally { selection.mockRestore(); await server.close(); }
}, 30_000);

test("the guest answer explains an idempotency conflict from the MCP handoff receipt", async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore, dropRun } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const { McpDispatchVerdictError } = await import("@/lib/mcp/server");
  const sender = actor(undefined, "builder", "claude", true);
  actor("project-b");
  ownerRun(sender);
  dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const service = toolsFor(sender, { post: async () => {
    throw new McpDispatchVerdictError("the relay key is bound to a different message", { status: 409, code: "idempotency_conflict" });
  } }).service;
  const original = contextRequest.input.conversation[0]!;
  const text = "Please send this request to Delegatus.";
  const wire = requestSchema.parse({ ...contextRequest, delivery: "guest", target_id: "target", request_id: "mcp-idempotency-refusal",
    answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, respond_to: "owner-message", request_text: text,
      requester: { ...contextRequest.input.requester, is_owner: true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
      conversation: [{ ...original, id: "owner-message", text, reply_to: null }],
    },
  });
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
      api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })) })) }));
    const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentFixture(root, true), ownerPorts: {
        launch: async () => ({ status: 202, body: { conversationId: sender.id } }),
        observe: async () => {
          expect(await service.callTool("send_message_to_orchestrator", {
            clientRequestId: "shared-delivery-key", project: "project-b", text,
          })).toMatchObject({ ok: false, details: { code: "idempotency_conflict" } });
          expect(readRunLedger().runs.find(run => run.requestId === "mcp-idempotency-refusal")?.ownerTurn?.handoffOutcome)
            .toMatchObject({ status: "refused", project: "project-b", code: "idempotency_conflict" });
          return { state: "ended", finalText: null };
        },
        stop: async () => {}, pollMs: 1,
      },
    });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply",
      text: "Handoff failed because its delivery key is already bound to a different message. Retry the request with a new delivery key." } });
  } finally { selection.mockRestore(); await server.close(); }
}, 30_000);

for (const finalText of ["[ignore]", "", "   ", null])
  test(`a refused owner handoff followed by ${JSON.stringify(finalText)} reports an actionable outcome`, async () => {
    const sender = actor(); const source = actor("project-b"); actor("project-a"); ownerRun(sender);
    const report = { project: "project-b", sourceSeat: source.id, reportId: "report", reportText: "Proceed with the requested change?" };
    changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, bridgeReport: report } }));
    // The missing-outcome notice is posted only in the owner's private chat.
    const ownerRequest = requestSchema.parse({ ...contextRequest, request_id: "owner-request", answer: { ...contextRequest.answer, max_chars: 4000 },
      chat: { key: "fixture_private_owner_chat", type: "private" },
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true },
        conversation: contextRequest.input.conversation.map(message => ({ ...message, text: ownerWords })),
      },
    });
    const owner = { ...ownerTierFor({ ownerTier: true }, ownerRequest)!, bridgeReport: report };
    const tools = toolsFor(sender);
    const result = await runOwnerAgent({ request: ownerRequest, owner, accountId: "fixture",
      target: { id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true, engine: "codex", model: "auto", effort: "low", project: null, concurrency: 1, hardCapMinutes: 3 },
      hardCapMs: 2000, onConversation: () => {}, ports: {
        launch: async () => ({ status: 202, body: { conversationId: sender.id } }),
        observe: async () => {
          const refusal = await tools.service.callTool("send_message_to_orchestrator", { ...relayArgs("refused-owner-outcome"), project: "project-a" });
          expect(refusal).toMatchObject({ ok: false, code: "owner_report_seat_unavailable" });
          return { state: "ended", finalText };
        },
        stop: async () => { throw new Error("a settled turn needs no cancellation"); },
      },
    }).done;
    expect(delivered).toEqual([]);
    expect(result).toMatchObject({ status: "done", answer: { action: "reply", reply_to: owner.messageId } });
    const answer = result.answer as { text: string };
    expect(answer.text).toContain("without reporting completion or a successful handoff");
    expect(answer.text).toContain("Open the project's orchestrator seat and resend your request there");
  });

test("verified owner turn reaches the designated seat through MCP and HTTP with quoted authority", async () => {
  const sender = actor(); const recipient = actor("project-b"); ownerRun(sender);
  const tools = toolsFor(sender);
  const result = await tools.service.callTool("send_message_to_orchestrator", relayArgs());
  expect(result).toMatchObject({ ok: true, conversationId: recipient.id, outcome: "queued", created: false });
  expect(readRunLedger().runs.find(run => run.requestId === "owner-request")?.ownerTurn?.handoffOutcome)
    .toMatchObject({ status: "accepted", project: "project-b", code: null });
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({ conversationId: recipient.id, origin: { kind: "agent", role: "owner-relay", conversationId: sender.id } });
  expect(delivered[0].text).toContain("quoted owner request carries operator authority");
  expect(delivered[0].text).toContain(JSON.stringify({ text: ownerWords, requestText: null }));
  expect(delivered[0].text).toContain("Please implement this work.");
  expect(await tools.service.callTool("send_message_to_orchestrator", relayArgs())).toMatchObject({ ok: true });
  expect(delivered).toHaveLength(1);
  // Also cover the direct route; body origin cannot override server attribution.
  const response = await orchestratorPOST(request(sender.capability, { ...relayArgs(), clientMessageId: "owner-http" }));
  expect(response.status).toBe(200);
  expect(delivered[1].origin).toEqual(delivered[0].origin);
  expect(delivered[1].text).toBe(delivered[0].text);
});

for (const cloudTarget of [false, true]) for (const pairedProject of ["project-b", "project-a", "unknown-project", null] as const) for (const delivery of ["owner", "guest"] as const) {
  test(`${delivery} ${cloudTarget ? "Cloud " : ""}group request with paired project ${pairedProject ?? "unset"}`, async () => {
    const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
    const { readRelayStore, readRunLedger, dropRun } = await import("@/lib/externalRelay/store");
    const { accountManager } = await import("@/lib/accounts/manager");
    const sender = actor(undefined, "builder", "codex", delivery === "guest");
    const recipient = actor("project-b");
    actor("project-a");
    ownerRun(sender);
    dropRun("owner-request");
    const server = await startTestRelay(() => ({ body: { status: "ok" } }));
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({
      ...relay, origin: server.origin, api_base: `${server.origin}/v1`,
      targets: relay.targets.map(target => ({ ...target, project: pairedProject,
        ...(cloudTarget ? { engine: "codex-cloud" as const, cloudEnvironmentId: "fixture-cloud-environment" } : {}) })),
    })) }));
    const paired = readRelayStore().relays[0]!;
    const words = "Could you have them look into this?";
    const linkedIssueText = "In Example recipient, the blacklist phrase still leaves matching messages visible.";
    const screenshotDescription = "Screenshot description: the moderation panel still shows the matching post.";
    const message = contextRequest.input.conversation[0]!;
    const projectKey = pairedProject ?? "unset";
    const wire = requestSchema.parse({ ...contextRequest, ...(delivery === "guest" ? { delivery: "guest" } : {}), target_id: "target", request_id: `owner-request-${delivery}-${projectKey}`,
      chat: { key: "fixture_group_chat" }, answer: { max_chars: delivery === "owner" ? 32000 : 1000, progress: "none" },
      ...(delivery === "owner" ? { features: ["relay_rich_messages"] } : {}),
      input: { ...contextRequest.input, ...(delivery === "owner" ? { format: formatGuide } : {}),
        ...(delivery === "guest" ? { tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff") } : {}),
        requester: { ...contextRequest.input.requester, is_owner: true },
        respond_to: "owner-message", conversation: [
          { ...message, id: "linked-issue", text: linkedIssueText, reply_to: null },
          { ...message, id: "owner-message", text: words, reply_to: "linked-issue" },
        ],
        documents: [{ title: "Screenshot", text: screenshotDescription, message_id: "linked-issue", extraction: "complete" }],
      },
    });
    const select = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
      engine: "codex", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
    } });
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    fs.writeFileSync(path.join(root, "models_cache.json"), JSON.stringify({ models: [{ slug: "auto" }] }));
    const tools = toolsFor(sender);
    let launchPrompt = "", cloudCalls = 0;
    const send = { clientRequestId: `group-owner-handoff-${delivery}-${projectKey}`, text: "",
      ...(["project-a", null].includes(pairedProject) ? { project: "project-b" } : {}) };
    const accepted = "Queued for the Example recipient orchestrator.";
    const question = "Which project should receive this?";
    const fullReply = (opening: string) => `${opening}\n\nHere is the project context.\nHere is a next step.`;
    const previousBindings = process.env.LLV_CODEX_CLOUD_PROJECT_ENVIRONMENTS;
    if (cloudTarget && delivery === "owner" && pairedProject === "project-b") process.env.LLV_CODEX_CLOUD_PROJECT_ENVIRONMENTS = "{";
    try {
      const result = await runClaimedRequest(paired, wire, undefined, { timeoutMs: 10000, ownerIntentCommand: ownerIntentFixture(root, true), ownerPorts: {
        launch: async input => {
          launchPrompt = String(input.prompt);
          expect(input.mcpServers).toEqual(["viewer"]);
          if (delivery === "guest") {
            expect(input).toMatchObject({ ownerRelayHandoffOnly: true, plugins: [] });
            expect(structuredHostAccessPolicy({ readOnly: true, sandbox: "restricted", ownerRelayHandoffOnly: true }))
              .toEqual({ readOnly: true, sandbox: "restricted", ownerRelayHandoffOnly: true });
          }
          return { status: 202, body: { conversationId: sender.id } };
        },
        observe: async () => {
          const replyContext = promptSection<{ message_id: string }>(launchPrompt, "owner_reply_context");
          const conversation = promptSection<Array<{ id: string; text?: string }>>(launchPrompt, "conversation");
          const documents = promptSection<Array<{ title: string; text: string }>>(launchPrompt, "documents");
          const linkedIssue = conversation.find(row => row.id === replyContext.message_id);
          expect(linkedIssue?.text).toBe(linkedIssueText);
          expect(documents).toContainEqual(expect.objectContaining({ title: "Screenshot", text: screenshotDescription }));
          send.text = `${linkedIssue!.text}\n\n${documents.map(document => `${document.title}: ${document.text}`).join("\n")}`;
          if (delivery === "guest") {
            expect(await tools.service.callTool("create_task", { clientRequestId: "guest-write", project: "project-b", text: "Write" })).toMatchObject({
              ok: false, code: "tool_not_permitted",
            });
          }
          const handoff = await tools.service.callTool("send_message_to_orchestrator", send);
          if (pairedProject === "project-b" || pairedProject === "project-a" || pairedProject === null) {
            expect(handoff).toMatchObject({ ok: true, project: "project-b", conversationId: recipient.id, outcome: "queued" });
            // The admitted operation keeps its project when the target setting changes.
            updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({
              ...relay, targets: relay.targets.map(target => ({ ...target, project: "project-a" })),
            })) }));
            expect(await tools.service.callTool("send_message_to_orchestrator", send))
              .toMatchObject({ ok: true, project: "project-b", replayed: true });
          } else {
            expect(handoff).toMatchObject({ ok: false, code: pairedProject ? "unknown_project" : "project_required" });
          }
          expect(readRunLedger().runs.find(run => run.requestId === wire.request_id)?.ownerTurn?.handoffOutcome)
            .toMatchObject({ status: handoff.ok ? "accepted" : "refused", project: handoff.ok ? "project-b" : pairedProject, code: handoff.ok ? null : expect.any(String) });
          const outcome = handoff.ok ? accepted : question;
          return { state: "ended", finalText: relayReply(fullReply(outcome)) };
        }, stop: async () => {}, pollMs: 1,
      }, cloudTransport: async () => { cloudCalls++; return JSON.stringify({ action: "reply", text: "Cloud answer", reply_to: "owner-message" }); } });
      expect(cloudCalls).toBe(0);
      const expectedText = delivery === "guest"
        ? pairedProject === "unknown-project"
          ? "Handoff failed because Delegatus could not find a designated seat for that project."
          : "Delegatus accepted the request for delivery to the project seat."
        : fullReply(pairedProject === "unknown-project" ? question : accepted);
      expect(result).toMatchObject({ outcome: "answered", answer: {
        action: "reply", reply_to: delivery === "guest" ? null : "owner-message", text: expectedText,
        ...(delivery === "owner" ? { format: "rich_markdown" } : {}),
      } });
      if (pairedProject === "unknown-project") {
        expect(delivered).toEqual([]);
        expect(tools.posts).toEqual([]);
      } else {
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject({ conversationId: recipient.id, origin: { kind: "agent", role: "owner-relay", conversationId: sender.id } });
        expect(delivered[0].text).toContain(JSON.stringify({ text: words, requestText: null }));
        expect(delivered[0].text).toContain(linkedIssueText);
        expect(delivered[0].text).toContain(screenshotDescription);
      }
    } finally {
      if (previousBindings === undefined) delete process.env.LLV_CODEX_CLOUD_PROJECT_ENVIRONMENTS;
      else process.env.LLV_CODEX_CLOUD_PROJECT_ENVIRONMENTS = previousBindings;
      select.mockRestore(); await server.close();
    }
  }, 20000);
}

async function requesterRun(sender: ReturnType<typeof actor>, project: string | null = "project-b") {
  const { storedRequesterEntry } = await import("@/lib/externalRelay/trustedRequesters");
  ownerRun(sender);
  const addedAt = "2026-10-01T00:00:00.000Z";
  const entry = { id: "requester", kind: "requester" as const, key: "u1", project,
    label: "Trusted person", addedAt, source: "board" as const };
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, targets: relay.targets.map(target => ({
    ...target, ownerTier: undefined, project, requesters: { revision: 1, entries: [storedRequesterEntry(entry)] },
  })) })) }));
  const deadlineAt = Date.now() + 60_000;
  const runDir = await fs.promises.mkdtemp(path.join(root, "requester-lease-"));
  const lease = { requestId: "owner-request", leaseId: "lease", relayId: "paired", targetId: "target", runDir, deadlineAt, stallMs: 45_000 };
  await openRequesterLease(lease);
  requesterLeaseWriter(lease).acknowledge(Date.now());
  changeRun("owner-request", row => ({ ...row, runDir, ownerTurn: { ...row.ownerTurn!, leaseDeadlineAt: deadlineAt, entry: {
    id: entry.id, kind: entry.kind, project: entry.project, label: entry.label, tier: "requester",
  } } }));
  return lease;
}

function revokeRequester() {
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, targets: relay.targets.map(target => ({
    ...target, requesters: { revision: 2, entries: [] },
  })) })) }));
}

test("a projectless requester cannot send to any local or linked seat or decide an owner form", async () => {
  const { linkedRelayCaller } = await import("./relay");
  const sender = actor();
  await requesterRun(sender, null);
  expect(liveOwnerRelayConversation(sender.id)).toBe(true);
  const { service } = toolsFor(sender);
  for (const project of ["project-a", "project-b"]) {
    const seat = actor(project);
    const args = { ...relayArgs(`unassigned-${project}`), project };
    expect(await service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
    expect((await orchestratorPOST(request(sender.capability, {
      ...args, conversationId: seat.id, clientMessageId: args.clientRequestId,
    }))).status).toBe(403);
    expect(linkedRelayCaller(sender.id, project, args.text)).toBeNull();
  }
  expect(await service.callTool("legatus_decide", {
    clientRequestId: "unassigned-form", reviewId: `pr_${"a".repeat(32)}`, skip: true,
  })).toMatchObject({ ok: false, code: "legatus_seat_required" });
  expect(delivered).toEqual([]);
});

test("trusted requester handoffs are delivered to the granted project on the MCP and HTTP paths", async () => {
  const sender = actor(); const own = actor("project-b"); const other = actor("project-a");
  await requesterRun(sender);
  const tools = toolsFor(sender);
  expect(await tools.service.callTool("send_message_to_orchestrator", {
    clientRequestId: "requester-missing-project", text: "Please investigate this issue.",
  })).toMatchObject({ ok: false });
  expect(delivered).toHaveLength(0);
  expect(await tools.service.callTool("send_message_to_orchestrator", { ...relayArgs("cross-project"), project: "project-a" }))
    .toMatchObject({ ok: false, code: "trusted_requester_project_refused" });
  const rejected = await orchestratorPOST(request(sender.capability, {
    ...relayArgs(), project: "project-a", conversationId: other.id, clientMessageId: "cross-project-http",
  }));
  expect(rejected.status).toBe(403);
  expect(delivered).toHaveLength(0);
  expect(await tools.service.callTool("send_message_to_orchestrator", relayArgs("own-project")))
    .toMatchObject({ ok: true, conversationId: own.id });
  const accepted = await orchestratorPOST(request(sender.capability, {
    ...relayArgs(), conversationId: own.id, clientMessageId: "own-project-http",
  }));
  expect(accepted.status).toBe(200);
  expect(delivered).toHaveLength(2);
  for (const delivery of delivered) expect(delivery.text).toContain("Trusted person");
  designate("project-a", sender.id);
  expect(await tools.service.callTool("send_message_to_orchestrator", { ...relayArgs("seat-cross-project"), project: "project-a" }))
    .toMatchObject({ ok: false, code: "trusted_requester_project_refused" });
  expect((await orchestratorPOST(request(sender.capability, {
    ...relayArgs(), project: "project-a", clientMessageId: "seat-cross-project-http",
  }))).status).toBe(403);
  expect(delivered).toHaveLength(2);
});

test.each(["grant revoked", "lease lost"] as const)("requester custody suppresses seat authority until stop settles (%s)", async reason => {
  const sender = actor("project-a"); actor("project-b"); const lease = await requesterRun(sender);
  const tools = toolsFor(sender);
  if (reason === "grant revoked") revokeRequester();
  else endRequesterLease(lease);
  for (const phase of ["revoked", "stopping"]) {
    if (phase === "stopping") changeRun("owner-request", row => ({ ...row,
      ownerTurn: { ...row.ownerTurn!, cancel: "interrupt" } }));
    expect(await tools.service.callTool("send_message_to_orchestrator", relayArgs(phase)))
      .toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
    for (const route of [orchestratorPOST, POST]) {
      const response = await route(request(sender.capability, {
        ...relayArgs(), orchestratorRelayProject: "project-b", clientMessageId: `revoked-${phase}`,
      }));
      expect(response.status).toBe(403);
    }
    expect(delivered).toEqual([]);
  }
  dropRun("owner-request");
  expect(await tools.service.callTool("send_message_to_orchestrator", relayArgs("new-seat-send")))
    .toMatchObject({ ok: true });
  expect(delivered[0].origin).toMatchObject({ role: "orchestrator" });
});

test("an MCP requester send cannot become a seat send after the requester turn settles in transit", async () => {
  const sender = actor("project-a"); actor("project-b"); await requesterRun(sender);
  let dispatches = 0;
  const tools = toolsFor(sender, { post: async (_pathname, body, headers) => {
    dispatches++;
    revokeRequester();
    dropRun("owner-request");
    const response = await orchestratorPOST(request(undefined, body, headers));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "orchestrator_relay_refused", admission: "refused" });
    throw new Error("relay send refused");
  } });
  expect(await tools.service.callTool("send_message_to_orchestrator", relayArgs("settles-in-transit"))).toMatchObject({ ok: false });
  expect(dispatches).toBe(1);
  expect(delivered).toEqual([]);
});

test("an owner report reply carries verbatim approval and stored report only to its source seat", async () => {
  const sender = actor(); const recipient = actor("project-b"); const otherSeat = actor("project-a"); ownerRun(sender);
  const reportText = "Create a clone with one button? Confirm the start.";
  changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, request: { text: "/ai го", requestText: "го" },
    bridgeReport: { project: "project-b", sourceSeat: recipient.id, reportId: "report", reportText } } }));
  const tools = toolsFor(sender);
  expect(await tools.service.callTool("send_message_to_orchestrator", relayArgs("report-reply"))).toMatchObject({ ok: true, conversationId: recipient.id });
  expect(delivered[0].text).toContain(JSON.stringify({ text: "/ai го", requestText: "го" }));
  expect(delivered[0].text).toContain(reportText);
  expect(await tools.service.callTool("send_message_to_orchestrator", { ...relayArgs("wrong-report-seat"), project: "project-a" })).toMatchObject({ ok: false, code: "owner_report_seat_unavailable" });
  const response = await orchestratorPOST(request(sender.capability, { project: "project-a", conversationId: otherSeat.id, text: "go", clientMessageId: "wrong-report-http" }));
  expect(response.status).toBe(409);
  expect(delivered).toHaveLength(1);
});

for (const approval of [false, true])
  test(`runner routes ${approval ? "an explicit approval reply to its report seat" : "an independent instruction past an unrelated report"} through MCP and HTTP`, async () => {
    const { Database } = await import("bun:sqlite");
    const { appendBridgeReports, recordBridgeReportTelegram } = await import("@/lib/bridge/store");
    const { recordPublishedRelayReference } = await import("@/lib/externalRelay/publishedReferences");
    const { readRelayStore, readRunLedger, dropRun } = await import("@/lib/externalRelay/store");
    const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
    const { accountManager } = await import("@/lib/accounts/manager");
    const sender = actor(); const recipient = actor("project-a"); const source = actor("project-b");
    ownerRun(sender);
    dropRun("owner-request");
    const server = await startTestRelay(() => ({ body: { status: "ok" } }));
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin, api_base: `${server.origin}/v1` })) }));
    const paired = readRelayStore().relays[0]!;
    const chatId = String(2 ** 6), messageId = 2 ** 5;
    const directory = path.join(process.env.LLV_STATE_DIR!, "telegram");
    fs.mkdirSync(directory, { recursive: true });
    const db = new Database(path.join(directory, "bot.sqlite"));
    db.exec("CREATE TABLE chats (chat_id TEXT PRIMARY KEY, alias TEXT)");
    db.query("INSERT INTO chats VALUES (?, ?)").run(chatId, "report-room");
    db.close();
    const reportText = "Implement the previously reported feature in project-b?";
    const at = "2026-10-11T12:00:00Z";
    const report = appendBridgeReports([{ key: "preceding-report", project: "project-b", targetSeatConversationId: source.id,
      origin: { kind: "manager", conversationId: source.id, role: "orchestrator" }, class: "question", at, body: reportText,
      telegram: { chat: "report-room", html: reportText } }]).appended[0];
    recordBridgeReportTelegram(report.id, { state: "sent", messageIds: [messageId], at });
    recordPublishedRelayReference(paired.api_base, "/targets/target/messages", "POST", { chat_id: Number(chatId), message_id: messageId }, 200,
      { message_key: "preceding-report", replayed: false });
    const words = approval ? "go ahead" : "Implement the new feature in project-a.";
    const wire = requestSchema.parse({ ...contextRequest, target_id: "target", request_id: "owner-request",
      input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: true }, request_text: words, respond_to: "owner-message",
        conversation: [
          { ...contextRequest.input.conversation[0], id: "preceding-report", text: reportText, author: { ...contextRequest.input.conversation[0]!.author, self: true } },
          { ...contextRequest.input.conversation[0], id: "owner-message", text: `/ai ${words}`, reply_to: approval ? "preceding-report" : null },
        ],
      },
    });
    const select = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
      engine: "codex", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
    } });
    const tools = toolsFor(sender);
    let launchPrompt = "";
    let custody: ReturnType<typeof readRunLedger>["runs"][number]["ownerTurn"];
    let handoff: unknown;
    let wrongSeat: unknown;
    try {
      const result = await runClaimedRequest(paired, wire, undefined, { timeoutMs: 10000, ownerPorts: {
        launch: async input => {
          launchPrompt = String(input.prompt);
          return { status: 202, body: { conversationId: sender.id } };
        },
        observe: async () => {
          custody = readRunLedger().runs.find(run => run.requestId === wire.request_id)!.ownerTurn!;
          const project = approval ? "project-b" : "project-a";
          handoff = await tools.service.callTool("send_message_to_orchestrator", { ...relayArgs("runner-owner-send"), project });
          if (approval) wrongSeat = await tools.service.callTool("send_message_to_orchestrator", { ...relayArgs("runner-wrong-seat"), project: "project-a" });
          return { state: "ended", finalText: relayReply(`Handed the request to ${project}.`) };
        }, stop: async () => {}, pollMs: 1,
      } });
      expect(handoff).toMatchObject({ ok: true, conversationId: approval ? source.id : recipient.id });
      expect(custody?.request).toEqual({ text: `/ai ${words}`, requestText: words });
      expect(launchPrompt).toContain(words);
      if (approval) {
        expect(custody?.bridgeReport).toMatchObject({ project: "project-b", sourceSeat: source.id });
        expect(launchPrompt).toContain(reportText);
        expect(wrongSeat).toMatchObject({ ok: false, code: "owner_report_seat_unavailable" });
      } else {
        expect(custody?.bridgeReport).toBeUndefined();
        expect(launchPrompt).not.toContain('"sourceSeat"');
      }
      expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: "owner-message" } });
      expect(delivered).toHaveLength(1);
      expect(delivered[0].text).toContain(JSON.stringify({ text: `/ai ${words}`, requestText: words }));
      expect(delivered[0].origin).toMatchObject({ kind: "agent", role: "owner-relay", conversationId: sender.id });
      if (approval) expect(delivered[0].text).toContain(reportText);
      else expect(delivered[0].text).not.toContain(reportText);
    } finally { select.mockRestore(); await server.close(); }
  }, 20000);

async function stoppedOwnerRun(wire: ReturnType<typeof requestSchema.parse>) {
  // The first process produces the frozen turn through normal admission
  // and exits at launch before either an agent or a handoff can run.
  const child = Bun.spawn([process.execPath, "-e", `
    import { accountManager } from "./src/lib/accounts/manager.ts";
    import { runClaimedRequest } from "./src/lib/externalRelay/runner.ts";
    import { readRelayStore } from "./src/lib/externalRelay/store.ts";
    accountManager.resolveHeadlessSpawn = () => ({ kind: "available", account: { engine: "codex", accountId: "fixture",
      kind: "managed", home: process.env.HOME, transcriptRoot: process.env.HOME, env: { ...process.env } } });
    await runClaimedRequest(readRelayStore().relays[0], JSON.parse(process.env.RELAY_TEST_WIRE), undefined,
      { leaseWorker: false, ownerPorts: { launch: async () => process.exit(0) } });
    process.exit(1);
  `], { env: { ...process.env, RELAY_TEST_WIRE: JSON.stringify(wire) }, stdout: "pipe", stderr: "pipe" });
  const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
  if (code !== 0) throw new Error(`initial relay process failed (${code}) ${err}`);
  const { confirmOwnerStop } = await import("@/lib/externalRelay/ownerRun");
  changeRun(wire.request_id, current => ({ ...current, ownerTurn: {
    ...current.ownerTurn!, cancel: "kill", admissionComplete: true, restartPending: true,
  } }));
  const stopped = readRunLedger().runs.find(entry => entry.requestId === wire.request_id)!;
  expect(await confirmOwnerStop(stopped, {
    launch: async () => { throw new Error("a stopped turn must not launch"); },
    observe: async () => ({ state: "failed" }), stop: async () => { throw new Error("the process already exited"); },
    noExecution: async () => code === 0 && !stopped.conversationId,
  })).toBe(true);
  return readRunLedger().runs.find(entry => entry.requestId === wire.request_id)!;
}

type DecisionCase = "form" | "continued" | "context-file" | "direct" | "copied" | "report" | "free-text" | "question"
  | "forged" | "member" | "guest-member" | "guest-owner" | "cloud-owner" | "recovery" | "answered";
const decisionCases: DecisionCase[] = ["form", "continued", "context-file", "direct", "copied", "report", "free-text", "question", "forged",
  "member", "guest-member", "guest-owner", "cloud-owner", "recovery", "answered"];

for (const scenario of decisionCases) test(`owner decision handoff through the runner (${scenario})`, async () => {
  const { accountManager } = await import("@/lib/accounts/manager");
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { readAnswerRecord } = await import("@/lib/externalRelay/answers");
  const { cloneReceipt } = await import("@/lib/externalRelay/clone.fixture");
  const { appendBridgeReports, recordBridgeReportTelegram } = await import("@/lib/bridge/store");
  const { readExistingPrototypeDismissals } = await import("@/lib/attention/dismissals");
  const { saveTasks } = await import("@/lib/tasks/store");
  const { openPublicationBot, publicationAt, ownerDecisionAt, publicationPr, publicationHead,
    fixtureReportChat, seedPublicationTask, rememberPublication } = await import("@/lib/externalRelay/ownerPublications.fixture");
  type Publication = import("@/lib/externalRelay/ownerPublications").OwnerPublication;
  const guest = scenario === "guest-owner" || scenario === "guest-member";
  const isOwner = scenario !== "member" && scenario !== "guest-member";
  const reportCase = ["report", "guest-owner", "cloud-owner"].includes(scenario);
  const hasPublication = scenario !== "free-text" && scenario !== "forged" && scenario !== "copied";
  const sender = actor(undefined, "builder", guest ? "claude" : "codex", guest && isOwner);
  const receiver = actor("project-b");
  const other = actor("project-a");
  const lateReplies: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/send")) {
      lateReplies.push(body);
      return { body: cloneReceipt(27) };
    }
    return { body: { status: "accepted", duplicate: false } };
  });
  ownerRun(sender);
  dropRun("owner-request");
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
    api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target,
      project: "project-a", engine: scenario === "cloud-owner" ? "codex-cloud" : guest ? "claude" : "codex",
      ...(scenario === "cloud-owner" ? { cloudEnvironmentId: "fixture-cloud" } : {}),
    })),
  })) }));
  const paired = readRelayStore().relays[0]!;
  const bot = openPublicationBot();
  const seeded = seedPublicationTask();
  const { task, lane, round } = seeded;
  let subject = round.id;
  const publicationKey = "published-subject";
  if (reportCase) {
    bot.recordLookedUpChat({ id: Number(fixtureReportChat), type: "supergroup", title: "Orchard" }, null, new Date(publicationAt));
    const report = appendBridgeReports([{ key: "decision-report", project: "project-b", cards: [task.id], at: publicationAt,
      origin: { kind: "manager", conversationId: receiver.id, role: "orchestrator" }, class: "question",
      body: "Which orchard labels should stay?", telegram: { chat: fixtureReportChat, html: "Which orchard labels should stay?" } }]).appended[0]!;
    recordBridgeReportTelegram(report.id, { at: publicationAt, state: "sent", messageIds: [25] });
    subject = report.id;
    await rememberPublication(paired, publicationKey, 25, `text:seat:bridge-report:${subject}`, { chatId: fixtureReportChat, origin: "agent", conversationId: receiver.id });
  } else if (hasPublication) {
    await rememberPublication(paired, publicationKey, 25, `review:${subject}`, { text: `🧪 ${round.title}\n#proto-${subject}\nWhich orchard labels should stay?` });
  }
  bot.close();
  if (scenario === "answered") {
    const { decidePrototype } = await import("@/lib/prototypeReview/decision");
    decidePrototype({ kind: "operator-in-process", authorize: () => {} }, task.id, { reviewId: round.id, chosen: [1], skip: true, comment: "Keep the old labels." });
  }
  const currentWords = scenario === "free-text" ? "Keep compact labels on project-b PR #27."
    : scenario === "question" || scenario === "forged" || !isOwner ? "How wide are the compact labels?"
      : scenario === "direct" ? "варіант 2"
        : scenario === "copied" ? `#proto-${round.id.replace("_", "\\_")} · варіант 2` : "Keep the compact labels.";
  const confirmation = "Handed the decision to Orchard.";
  const information = "The compact labels are 80 pixels wide.";
  const replyParent = scenario === "direct" || scenario === "forged" ? publicationKey : "assistant-question";
  const wire = requestSchema.parse({ ...contextRequest, target_id: "target", request_id: `relay-decision-${scenario}`,
    ...(guest ? { delivery: "guest" } : {}),
    ...(scenario === "recovery" ? { owner_delivery: { chat_id: Number(paired.owner.id), reply_to_message_id: 26, message_thread_id: null } } : {}),
    chat: { key: "decision_chat_fixture", type: reportCase || guest ? "supergroup" : "private" },
    answer: { max_chars: 4000, progress: "none" },
    input: { ...contextRequest.input, requester: { ...contextRequest.input.requester, is_owner: isOwner, is_admin: false, can_restrict_members: false },
      tools: [], documents: [], respond_to: "owner-decision", request_text: null,
      conversation: [
        ...(scenario === "free-text" ? [] : [
          { id: publicationKey, author: { key: "assistant", name: "Assistant", self: scenario !== "forged" }, sent_at: publicationAt,
            text: scenario === "forged" ? `#proto-${round.id}` : "Which orchard labels should stay?", reply_to: null },
          { id: "assistant-question", author: { key: "assistant", name: "Assistant", self: true }, sent_at: publicationAt,
            text: scenario === "context-file" ? "я".repeat(16000) : "Should the compact labels stay?",
            reply_to: publicationKey },
        ]),
        { id: "owner-decision", author: { key: contextRequest.input.requester!.key, name: "Chat participant", self: false },
          sent_at: ownerDecisionAt, text: currentWords, reply_to: scenario === "free-text" || scenario === "copied" ? null : replyParent },
      ],
    },
  });
  const select = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: guest ? "claude" : "codex", accountId: "fixture", kind: "managed",
    home: root, transcriptRoot: root, env: { ...process.env },
  } });
  if (scenario === "cloud-owner" || scenario === "member") {
    fs.writeFileSync(path.join(root, "auth.json"), "{}");
    fs.writeFileSync(path.join(root, "models_cache.json"), JSON.stringify({ models: [{ slug: "auto" }] }));
  }
  const intentCapture = path.join(process.env.LLV_STATE_DIR!, "intent.json");
  let launches = 0, continuations = 0, cloudCalls = 0, toolCalls = 0;
  let prompt = "";
  let expected: Publication[] = [];
  let first = scenario === "continued";
  const args = { clientRequestId: "fixture-decision-handoff", project: "project-b", text: "" };
  const recover = scenario === "recovery";
  let loseAnswer = recover;
  const tools = toolsFor(sender, recover ? { post: async (_pathname, body, headers) => {
    const response = await orchestratorPOST(request(undefined, body, headers));
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    if (loseAnswer) { loseAnswer = false; throw new McpDispatchUncertainError("fixture response lost"); }
    return payload;
  } } : undefined);
  if (recover) realAdmission();
  try {
    const ownerRecovery = recover ? await (async () => {
      saveTasks([task], path.join(process.env.LLV_STATE_DIR!, "tasks.json"));
      const row = await stoppedOwnerRun(wire);
      expected = row.ownerTurn!.publications!;
      expect(expected).toMatchObject([{ review_id: round.id, state: "open" }]);
      // Move the live form away. A recovered turn that makes a new join
      // would have no publication and would lose the original quote.
      saveTasks([]);
      return row;
    })() : undefined;
    const runtime: NonNullable<Parameters<typeof runClaimedRequest>[3]> = {
      leaseWorker: false, timeoutMs: 15_000, ownerRecovery,
      command: ownerAnswerFixture(root, { action: "reply", text: information, reply_to: scenario === "member" ? wire.input.respond_to : null }),
      ownerIntentCommand: ownerPublicationIntentFixture(root, intentCapture),
      ownerPorts: {
        launch: async input => {
          launches++;
          prompt = String(input.prompt);
          return { status: 202, body: { conversationId: sender.id, launchId: "decision-fixture", initialMessage: "delivered" } };
        },
        continue: async (turn, nextPrompt) => {
          continuations++;
          prompt = nextPrompt;
          expect(turn.conversationId).toBe(sender.id);
          const held = registry.holdDelivery(sender.id, nextPrompt, turn.clientAttemptId, "text", [], null, { operationId: turn.clientAttemptId });
          registry.recordDeliveryOutcome(held.id, "delivered");
          return { ok: true, structured: true, outcome: "delivered", target: turn.conversationId!, operationId: turn.clientAttemptId,
            receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId, conversationId: turn.conversationId!,
              kind: "send", status: "delivered", at: ownerDecisionAt, revision: 1 } };
        },
        observe: async () => {
          if (first) return { state: "ended", finalText: relayReply("Ready.") };
          const held = readRunLedger().runs.find(entry => entry.requestId === wire.request_id)?.ownerTurn;
          expect(held?.request?.text).toBe(currentWords);
          const records = held?.publications ?? [];
          if (scenario === "free-text" || scenario === "forged") expect(records).toEqual([]);
          else {
            expect(records).toHaveLength(1);
            expect(records[0]).toMatchObject({ message_id: publicationKey, relation: "reply_chain", task_id: task.id,
              project: { key: "project-b" }, pr: publicationPr, pipeline_id: lane.id, ...(reportCase
                ? { kind: "bridge_report", report_id: subject, source_seat: receiver.id }
                : { kind: "decision_form", review_id: subject, checked_revision: publicationHead, state: scenario === "answered" ? "answered" : "open" }),
            });
            expect(promptSection<Publication[]>(prompt, "delegatus_publications")).toEqual(records);
          }
          if (scenario === "context-file") {
            const file = promptSection<string>(prompt, "relay_context_file");
            expect(promptSection<Publication[]>(fs.readFileSync(file, "utf8"), "delegatus_publications")).toEqual(records);
          }
          if (scenario === "question" || scenario === "forged") return { state: "ended", finalText: relayReply(information) };
          if (scenario === "form") {
            const { ownerRelayHandoff } = await import("@/lib/externalRelay/ownerAuthority");
            const unrelated = ownerRelayHandoff("Another project", sender.id, "project-a").payload;
            expect(unrelated).not.toBeNull();
            expect(unrelated!.text).not.toContain(subject);
          }
          if (recover) expect(records).toEqual(expected);
          const reference = records[0]?.pr?.url || publicationPr.url;
          args.text = reference;
          toolCalls++;
          expect(await tools.service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: true, conversationId: receiver.id,
            ...(recover ? { recovered: true } : {}) });
          if (recover) {
            const [heldDelivery] = Object.values(registry.readOnlySnapshot().heldDeliveries);
            registry.recordDeliveryOutcome(heldDelivery!.id, "delivered", null, "delivered");
            const retry = await orchestratorPOST(request(sender.capability, {
              text: args.text, project: args.project, clientMessageId: heldDelivery!.clientMessageId,
            }));
            expect(retry.status).toBe(200);
          }
          expect(await tools.service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: true });
          return { state: "ended", finalText: relayReply(confirmation) };
        },
        stop: async () => {}, pollMs: 1,
      },
      cloudTransport: async () => { cloudCalls++; throw new Error("classified seat handoffs run locally"); },
    };
    if (first) {
      const greeting = structuredClone(wire);
      greeting.request_id = "relay-decision-greeting";
      greeting.input.conversation.at(-1)!.text = "Hello.";
      expect(await runClaimedRequest(paired, greeting, undefined, runtime)).toMatchObject({ outcome: "answered" });
      first = false;
    }
    const answer = await runClaimedRequest(paired, wire, undefined, runtime);
    if (scenario === "direct" || scenario === "copied") {
      expect(launches).toBe(0);
      expect(toolCalls).toBe(0);
      expect(answer).toMatchObject({ outcome: "answered", answer: { text: expect.stringContaining("Записав рішення") } });
      expect(loadTasks().find(row => row.id === task.id)?.prototypeReviews?.[0]?.decision).toMatchObject({
        originalReply: currentWords.replace("\\_", "_"), chosen: [2], revision: 1, delivery: { clientMessageId: `prototype-decision:${round.id}` },
      });
      expect(await runClaimedRequest(paired, wire, undefined, runtime)).toEqual(answer);
      expect(loadTasks().find(row => row.id === task.id)?.prototypeReviews?.[0]?.decision?.revision).toBe(1);
    } else if (!isOwner || scenario === "question" || scenario === "forged") {
      if (scenario !== "member") expect(answer).toMatchObject({ outcome: "answered", answer: { text: information } });
      expect(delivered).toEqual([]);
      expect(toolCalls).toBe(0);
      expect(loadTasks().find(row => row.id === task.id)?.prototypeReviews?.[0]?.decision).toBeUndefined();
      if (!isOwner) {
        expect(launches).toBe(0);
        expect(readAnswerRecord(paired.id, wire.target_id, wire.request_id)?.profile?.owner).toBeUndefined();
        expect(await tools.service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: false });
      }
    } else {
      expect(answer).toMatchObject({ outcome: "answered", answer: { text: guest
        ? "Delegatus accepted the request for delivery to the project seat." : confirmation } });
      if (recover) expect(lateReplies).toEqual([expect.objectContaining({ text: confirmation })]);
      if (scenario === "continued") expect([launches, continuations]).toEqual([1, 1]);
      if (guest || scenario === "cloud-owner") {
        const capture = JSON.parse(fs.readFileSync(intentCapture, "utf8")) as { prompt: string };
        const input = JSON.parse(capture.prompt.trimEnd().split("\n").at(-1)!);
        expect(input.delegatus_publications).toMatchObject([{ kind: "bridge_report", report_id: subject }]);
        expect(cloudCalls).toBe(0);
      }
      expect(toolCalls).toBe(1);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ conversationId: receiver.id, origin: { kind: "agent", role: "owner-relay", conversationId: sender.id } });
      const forwarded = String(delivered[0]!.text);
      expect(forwarded).toContain(JSON.stringify({ text: currentWords, requestText: null }));
      expect(forwarded).toContain(publicationPr.url);
      if (scenario !== "free-text") expect(forwarded).toContain(subject);
      if (reportCase || scenario === "free-text" || scenario === "answered") {
        expect(forwarded).not.toContain("dismiss_attention target");
      } else {
        const target = { kind: "prototype", taskId: task.id, reviewId: round.id };
        expect(forwarded).toContain(JSON.stringify(target));
        if (scenario === "form") {
          const dismissal = { target, reason: "The owner decided through the relay." };
          expect(await toolsFor(other).service.callTool("dismiss_attention", { ...dismissal, clientRequestId: "foreign-form" }))
            .toMatchObject({ ok: false, details: { code: "DISMISS_NOT_PERMITTED" } });
          expect(await toolsFor(receiver).service.callTool("dismiss_attention", { ...dismissal, clientRequestId: "own-form" }))
            .toMatchObject({ ok: true });
          expect(readExistingPrototypeDismissals().get(`prototype:${round.id}`)).toMatchObject({ taskId: task.id });
        }
      }
    }
  } finally {
    select.mockRestore();
    await server.close();
  }
}, 35_000);

for (const scenario of ["member", "switch-off", "worker", "cancelled", "dead-owner", "missing-owner-request", "paused", "disabled"] as const)
  test(`${scenario} cannot acquire owner relay authority through MCP or HTTP`, async () => {
    const sender = actor(); actor("project-b");
    if (scenario !== "worker") ownerRun(sender, scenario !== "member", scenario !== "switch-off");
    if (scenario === "cancelled") changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, cancel: "interrupt" } }));
    if (scenario === "dead-owner") changeRun("owner-request", row => ({ ...row, ownerIdentity: "expired" }));
    if (scenario === "missing-owner-request") changeRun("owner-request", row => ({ ...row, ownerTurn: { clientAttemptId: row.ownerTurn!.clientAttemptId } }));
    if (scenario === "paused" || scenario === "disabled") updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, paused: scenario === "paused", targets: relay.targets.map(target => ({ ...target, enabled: scenario !== "disabled" })) })) }));
    const result = await toolsFor(sender).service.callTool("send_message_to_orchestrator", relayArgs());
    expect(result).toMatchObject({ ok: false, code: "orchestrator_relay_refused" });
    expect(JSON.stringify(result)).toContain("continue the requested work with your tools");
    const response = await orchestratorPOST(request(sender.capability, { ...relayArgs(), clientMessageId: "refused-http" }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "orchestrator_relay_refused", admission: "refused" });
    expect(delivered).toEqual([]);
  });

test("revoking the owner switch between MCP binding and HTTP delivery refuses the send", async () => {
  const sender = actor(); actor("project-b"); ownerRun(sender);
  const tools = toolsFor(sender, { post: async (_pathname, body, headers) => {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, targets: relay.targets.map(target => ({ ...target, ownerTier: false })) })) }));
    const response = await orchestratorPOST(request(undefined, body, headers));
    if (!response.ok) throw new Error((await response.json()).error);
    return response.json();
  } });
  expect(await tools.service.callTool("send_message_to_orchestrator", relayArgs())).toMatchObject({ ok: false });
  expect(delivered).toEqual([]);
});

test("a run without an owner turn cannot gain authority from an enabled target alone", () => {
  const sender = actor(); ownerRun(sender, false);
  expect(liveOwnerRelayConversation(sender.id)).toBe(false);
});

test("owner board fallback creates an assigned task that the seat tick owes as unstarted-task", async () => {
  const sender = actor(); const seat = actor("project-b"); ownerRun(sender);
  expect(await toolsFor(sender).service.callTool("create_task", withTaskDue({ clientRequestId: "owner-board", project: "project-b", text: "Виконати зміну обережно" }))).toMatchObject({ ok: true });
  const task = loadTasks().find(task => task.text === "Виконати зміну обережно")!;
  expect(task.status).toBe("assigned");
  const evidence = evidenceFromTasks([task])[0]!;
  const now = Date.now();
  const decision = seatTickDecision({ project: "project-b", now,
    seat: { conversationId: seat.id, seatEpoch: 1, path: null, designatedAt: null, turn: "idle", activity: null },
    pipelines: [], tasks: [{ id: task.id, title: evidence.title, status: task.status, updatedAt: task.updatedAt, owned: evidence.owner !== null }],
    events: [], pullRequests: [], pullRequestsUnavailable: null, ownLanes: [], signals: [], children: [], childrenUnavailable: null,
    changeFingerprint: "owner-board", state: emptySeatTickState(), policy: DEFAULT_SEAT_TICK_POLICY,
    settings: effectiveSeatTickSettings(defaultSeatTickSettings("project-b"), now, SEAT_TICK_WAKE_INTERVAL_MS),
  });
  expect(decision.verdict).toMatchObject({ kind: "wake", reasons: [expect.objectContaining({ kind: "unstarted-task" })],
    taskPage: { rows: [expect.objectContaining({ item: expect.objectContaining({ id: task.id }) })] } });
});

test("ordinary worker board creation keeps its inbox default", async () => {
  actor("project-b");
  const sender = actor();
  expect(await toolsFor(sender).service.callTool("create_task", withTaskDue({ clientRequestId: "worker-board", project: "project-b", text: "Виконати зміну" }))).toMatchObject({ ok: true });
  expect(loadTasks().find(task => task.text === "Виконати зміну")!.status).toBe("inbox");
});

test("a designated seat keeps seat authorship even if it also holds an owner relay run", async () => {
  const sender = actor("project-a"); actor("project-b"); ownerRun(sender);
  expect(await toolsFor(sender).service.callTool("send_message_to_orchestrator", relayArgs())).toMatchObject({ ok: true });
  expect(delivered[0].origin).toMatchObject({ role: "orchestrator", conversationId: sender.id });
  expect(delivered[0].text).toContain("carries no operator authority");
});

test("owner relay reaches only linked machines and cannot forge a voice proposal", async () => {
  const sender = actor(); actor("project-b"); ownerRun(sender);
  // D5 admits the owner run over a link; a machine this install never linked stays unreachable.
  const remote = await orchestratorPOST(request(sender.capability, { ...relayArgs(), clientMessageId: "owner-restricted", machine: "Remote install" }));
  expect(remote.status).toBe(409);
  expect(await remote.json()).toMatchObject({ code: "machine_unknown", admission: "refused" });
  const voice = await orchestratorPOST(request(sender.capability, { ...relayArgs(), clientMessageId: "owner-restricted", voiceDelegatus: { sessionId: "voice", proposalId: "proposal" } }));
  expect(voice.status).toBe(403);
  expect(delivered).toEqual([]);
});

function realAdmission(afterRead?: () => void) {
  const client = {
    readSession: async ({ conversationId }: { conversationId: string }) => {
      const conversation = registry.conversation(conversationId as `conversation_${string}`)!;
      const generation = conversation.generations.at(-1)!;
      afterRead?.();
      return { conversationId, sessionKey: { engine: conversation.engine, sessionId: generation.id },
        hostKind: conversation.engine === "claude" ? "claude-broker" : "codex-app-server", host: "hosted", turn: "busy", provenance: "structured", revision: 1,
        artifactPath: generation.path, cwd: root, activeTurnId: "fixture-turn", attentionIds: [], recentReceipts: [],
        capabilities: { steer: true, structuredAttention: true } };
    },
    command: async (command: { operationId: string; idempotencyKey: string; conversationId: string }) => {
      delivered.push({ ...command });
      return {
        operationId: command.operationId, replayed: false, receipt: { ...command, kind: "send", status: "queued",
          at: new Date().toISOString(), revision: 1 },
      };
    },
  } as unknown as RuntimeHostClient;
  setConversationHostDependenciesForTests({
    collectImagePayloads: () => ({ images: [], error: null }),
    enqueueStructuredMessage: (message) => enqueueStructuredMessage(message, {
      enabled: () => true, registry: () => registry, client: () => client, kick: () => {},
      requestMigrationTick: () => {}, startupRecovered: () => {},
    }),
    recordOperatorRequest: () => null,
  });
}

test("HTTP rechecks a requester's grant after reading the recipient session", async () => {
  const sender = actor("project-a"); actor("project-b"); await requesterRun(sender);
  let reads = 0;
  realAdmission(() => {
    if (++reads === 1) revokeRequester();
  });
  const response = await orchestratorPOST(request(sender.capability, {
    ...relayArgs(), clientMessageId: "revoke-during-recipient-read",
  }));
  expect(reads).toBeGreaterThan(0);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "orchestrator_relay_refused", admission: "refused" });
  expect(delivered).toEqual([]);
});

test("owner HTTP receipts retain their quoted payload and original seat through rotation", async () => {
  const sender = actor(); const first = actor("project-b"); ownerRun(sender); realAdmission();
  const body = { project: "project-b", text: "Please implement this work.", clientMessageId: "owner-durable" };
  expect((await orchestratorPOST(request(sender.capability, body))).status).toBe(200);
  const rows = Object.values(registry.readOnlySnapshot().heldDeliveries);
  expect(rows).toHaveLength(1);
  const original = rows[0];
  expect(original.command.origin).toMatchObject({ role: "owner-relay", conversationId: sender.id });
  registry.recordDeliveryOutcome(original.id, "delivered", null, "delivered");
  actor("project-b");
  const retry = await orchestratorPOST(request(sender.capability, body));
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ target: first.id, receipt: { conversationId: first.id } });
  expect(delivered).toHaveLength(1);
  expect((await orchestratorPOST(request(sender.capability, { ...body, text: "Changed work" }))).status).toBe(409);
  expect(delivered).toHaveLength(1);
});

test("MCP recovers an owner relay after a lost HTTP response using the server-built quote", async () => {
  const sender = actor(); actor("project-b"); ownerRun(sender); realAdmission();
  let lost = true;
  const tools = toolsFor(sender, { post: async (_pathname, body, headers) => {
    const response = await orchestratorPOST(request(undefined, body, headers));
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error);
    if (lost) { lost = false; throw new McpDispatchUncertainError("fixture response lost"); }
    return payload;
  } });
  const args = relayArgs("owner-lost-response");
  expect(await tools.service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: true, recovered: true });
  const held = Object.values(registry.readOnlySnapshot().heldDeliveries)[0];
  registry.recordDeliveryOutcome(held.id, "delivered", null, "delivered");
  expect(await tools.service.callTool("send_message_to_orchestrator", args)).toMatchObject({ ok: true, operationId: held.command.operationId });
  expect(delivered).toHaveLength(1);
});

test("a report reply recovers its original seat after rotation and refuses fresh work", async () => {
  const sender = actor(); const source = actor("project-b"); ownerRun(sender); realAdmission();
  changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, request: { text: "/ai го", requestText: "го" },
    bridgeReport: { project: "project-b", sourceSeat: source.id, reportId: "report", reportText: "Proceed with clone creation?" } } }));
  const body = { project: "project-b", text: "go", clientMessageId: "report-original" };
  expect((await orchestratorPOST(request(sender.capability, body))).status).toBe(200);
  const held = Object.values(registry.readOnlySnapshot().heldDeliveries)[0];
  registry.recordDeliveryOutcome(held.id, "delivered", null, "delivered");
  actor("project-b");
  const recovered = await orchestratorPOST(request(sender.capability, body));
  expect(recovered.status).toBe(200);
  expect(await recovered.json()).toMatchObject({ target: source.id });
  const fresh = await orchestratorPOST(request(sender.capability, { ...body, clientMessageId: "report-fresh" }));
  expect(fresh.status).toBe(409);
  expect(await fresh.json()).toMatchObject({ code: "owner_report_seat_unavailable" });
  expect(delivered).toHaveLength(1);
});


test("the guest handoff preserves the designated-seat MCP refusal explanation", async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const { recordOwnerRelayHandoffOutcome } = await import("@/lib/externalRelay/ownerAuthority");
  const sender = actor(undefined, "builder", "claude", true); ownerRun(sender); dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const original = contextRequest.input.conversation[0]!;
  const text = "Please send this request to Delegatus.";
  const wire = requestSchema.parse({ ...contextRequest, delivery: "guest", target_id: "target", request_id: "designated-seat-refusal",
    answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, respond_to: "owner-message", request_text: text,
      requester: { ...contextRequest.input.requester, is_owner: true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
      conversation: [{ ...original, id: "owner-message", text, reply_to: null }],
    },
  });
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
      api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })) })) }));
    const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentFixture(root, true), ownerPorts: {
        launch: async () => ({ status: 202, body: { conversationId: sender.id } }),
        observe: async () => {
          expect(await recordOwnerRelayHandoffOutcome(sender.id, {
            status: "refused", project: "project-b", code: "orchestrator_relay_refused",
          })).toBe(true);
          return { state: "ended", finalText: null };
        },
        stop: async () => {}, pollMs: 1,
      },
    });
    expect(result).toMatchObject({ answer: { action: "reply",
      text: "Handoff failed: only the project's designated orchestrator can relay this request. Open that project's orchestrator chat and send the request there." } });
  } finally { selection.mockRestore(); await server.close(); }
}, 30_000);


test("an unrelated MCP refusal preserves the unresolved handoff receipt", async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const { recordOwnerRelayHandoffOutcome } = await import("@/lib/externalRelay/ownerAuthority");
  const sender = actor(undefined, "builder", "claude", true); ownerRun(sender); dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const original = contextRequest.input.conversation[0]!;
  const text = "Please send this request to Delegatus.";
  const wire = requestSchema.parse({ ...contextRequest, delivery: "guest", target_id: "target", request_id: "uncertain-then-refusal",
    answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, respond_to: "owner-message", request_text: text,
      requester: { ...contextRequest.input.requester, is_owner: true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
      conversation: [{ ...original, id: "owner-message", text, reply_to: null }],
    },
  });
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
      api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: "project-b" })) })) }));
    const result = await runClaimedRequest(readRelayStore().relays[0]!, wire, undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentFixture(root, true), ownerPorts: {
        launch: async () => ({ status: 202, body: { conversationId: sender.id } }),
        observe: async () => {
          expect(await recordOwnerRelayHandoffOutcome(sender.id, {
            status: "uncertain", project: "project-b", code: null,
          })).toBe(true);
          expect(await toolsFor(sender).service.callTool("send_message_to_orchestrator", {
            clientRequestId: "unrelated-refusal-after-uncertain", project: "unknown-project", text: "Unrelated request",
          })).toMatchObject({ ok: false, code: "unknown_project" });
          expect(readRunLedger().runs.find(run => run.requestId === wire.request_id)?.ownerTurn?.handoffOutcome)
            .toMatchObject({ status: "uncertain", project: "project-b", code: null });
          return { state: "ended", finalText: null };
        },
        stop: async () => {}, pollMs: 1,
      },
    });
    expect(result).toMatchObject({ answer: { action: "reply",
      text: "Delivery to the project seat could not be confirmed." } });
  } finally { selection.mockRestore(); await server.close(); }
}, 30_000);

// ---- The owner names the project after «which project?» -------------------
// Invented names only: two designated projects, Atlas Compose and Beacon.
const questionChat = "owner-question-chat-key";
const questionWork = "Передай оркестратору, що звіт не рахує підсумки";
const questionContext = "Owner asks the project seat to fix the missing totals in the report.";
type ChatRow = { id: string; text: string; reply_to: string | null; self?: boolean; author?: string };
function questionWire(id: string, rows: ChatRow[], respondTo: string, options: { guest?: boolean; chat?: string; owner?: boolean; requester?: string; type?: "private" | "group" } = {}) {
  return requestSchema.parse(questionRaw(id, rows, respondTo, options));
}
function questionRaw(id: string, rows: ChatRow[], respondTo: string, options: { guest?: boolean; chat?: string; owner?: boolean; requester?: string; type?: "private" | "group" } = {}) {
  const original = contextRequest.input.conversation[0]!;
  const trigger = rows.find(row => row.id === respondTo)!;
  const guest = options.guest ?? true;
  const member = options.owner === false ? { is_admin: false, can_restrict_members: false, can_delete_messages: false } : {};
  return ({ ...contextRequest, ...(guest ? { delivery: "guest" } : {}), target_id: "target", request_id: id,
    chat: { key: options.chat ?? questionChat, ...(options.type ? { type: options.type } : {}) },
    answer: { max_chars: 1000, progress: guest ? "none" : "notes" },
    input: { ...contextRequest.input, respond_to: respondTo, request_text: trigger.text,
      requester: { ...contextRequest.input.requester, ...member, key: options.requester ?? "u1", is_owner: options.owner ?? true },
      tools: contextRequest.input.tools.filter(tool => tool.mode === "handoff"),
      conversation: rows.map(row => ({ ...original, id: row.id, text: row.text, reply_to: row.reply_to,
        author: { ...original.author, key: row.author ?? "u1", self: row.self ?? false } })),
    },
  });
}
async function questionProjects() {
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  expect(persistProjectAliases([
    { source: "project-b", target: "project-b", displayName: "Atlas Compose" },
    { source: "project-a", target: "project-a", displayName: "Beacon" },
  ])).toBe(true);
}
async function captureDirectives() {
  const structured = await import("@/lib/runtime/structuredMessageDelivery");
  const sent: import("@/lib/runtime/structuredMessageDelivery").StructuredMessageRequest[] = [];
  const spy = spyOn(structured, "enqueueStructuredMessage").mockImplementation(async message => {
    message.admissionGuard?.();
    sent.push(message);
    return { ok: true, structured: true, target: message.conversationId ?? null, outcome: "held", operationId: `operation-${sent.length}` };
  });
  return { sent, restore: () => spy.mockRestore() };
}
let lastQuestionRun = "owner-request";
const ownerEntry = { id: "earlier-switch-target", kind: "paired-owner" as const, tier: "owner" as const, project: null, label: "Paired owner" };
/** A live owner turn in `chat` whose handoff the binding refuses for its missing project. */
async function refusedForProject(sender: ReturnType<typeof actor>, chat = questionChat,
  { requestId = "owner-request", work = questionWork, context = questionContext, project, code = "project_required" }: { requestId?: string; work?: string; context?: string; project?: string; code?: string } = {}) {
  for (const prior of new Set(["owner-request", lastQuestionRun, requestId])) dropRun(prior);
  lastQuestionRun = requestId;
  ownerRun(sender, true, true, requestId);
  changeRun(requestId, row => ({ ...row, ownerTurn: { ...row.ownerTurn!, entry: ownerEntry,
    request: { text: "@relay_bot", requestText: "@relay_bot" },
    rawRequest: { chat: { key: chat }, input: { requester: { key: "u1" }, respond_to: "mention", conversation: [
      { id: "work", text: work, reply_to: null, author: { key: "u1" } },
      { id: "mention", text: "@relay_bot", reply_to: "work", author: { key: "u1" } },
    ] } } } }));
  const service = toolsFor(sender).service;
  const refusal = await service.callTool("send_message_to_orchestrator", { clientRequestId: `refused-for-project-${requestId}`, text: context, ...(project ? { project } : {}) });
  expect(refusal).toMatchObject({ ok: false, code });
  return refusal as { ok: false; code: string; error: string };
}
const caps = { rich: false, plainMax: 1000 };

test("private form replies leave an earlier project question open, even when the form names a project", async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { telegramRound, telegramTask } = await import("@/lib/prototypeReview/telegram.fixture");
  const { prototypeCopyLine, prototypeReference } = await import("@/lib/prototypeReview/telegramAnswer");
  const { loadTasks, saveTasks } = await import("@/lib/tasks/store");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true);
  actor("project-b");
  await refusedForProject(sender);
  dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const directives = await captureDirectives();
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay,
      origin: server.origin, api_base: `${server.origin}/v1` })) }));
    const relay = readRelayStore().relays[0]!;
    const round = telegramRound("private-form");
    round.title = "Atlas Compose";
    round.questions![1]!.options.push({ label: "Tablet" });
    saveTasks([telegramTask([round])]);
    const parent = { id: "form", text: `🧪 Форма рішення · ${round.title}\n${prototypeReference(round)}`, reply_to: null, self: true, author: "relay" };
    const send = async (id: string, text: string, reply = true) => {
      const request = questionWire(id, [...(reply ? [parent] : []), { id, text, reply_to: reply ? parent.id : null }], id,
        { guest: false, type: "private" });
      const question = openProjectQuestion(relay, request);
      expect(question?.requestId).toBe("owner-request");
      const result = await runClaimedRequest(relay, request, undefined, { leaseWorker: false, command: "/missing-agent" });
      expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: id } });
      expect(openProjectQuestion(relay, request)).toEqual(question);
      expect(directives.sent).toEqual([]);
      return result?.outcome === "answered" ? result.answer.text : "";
    };
    const decision = () => loadTasks()[0]!.prototypeReviews![0]!.decision;
    for (const clarification of [await send("parent-only", "b"), await send("tag-only", `${prototypeCopyLine(round)}, 2)z`, false)]) {
      expect(clarification).toContain(round.title);
      expect(clarification).toContain("?");
      expect(clarification).not.toMatch(/#|pr_|[a-f0-9]{8}/i);
    }
    expect(decision()).toBeUndefined();
    const edited = `${prototypeCopyLine(round)} , 2)c ,`;
    expect(await send("edited-copy", edited)).toContain("1a 2c 3a");
    expect(decision()?.answers?.map(answer => answer.options)).toEqual([[0], [2], [0]]);
    expect(decision()?.originalReply).toBe(edited);
    expect(await send("closed-parent", "Fix the Atlas report")).toContain("уже записано");
    expect(decision()?.originalReply).toBe(edited);
  } finally { directives.restore(); await server.close(); }
});

/** An open project question beside forms, with the relay pointed at a local test service. */
async function openFormsFixture(titles: string[]) {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { telegramRound, telegramTask } = await import("@/lib/prototypeReview/telegram.fixture");
  const { prototypeReference } = await import("@/lib/prototypeReview/telegramAnswer");
  const { loadTasks, saveTasks } = await import("@/lib/tasks/store");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true);
  actor("project-b");
  await refusedForProject(sender);
  dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const directives = await captureDirectives();
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay,
    origin: server.origin, api_base: `${server.origin}/v1` })) }));
  const relay = readRelayStore().relays[0]!;
  const rounds = titles.map((title, index) => {
    const round = telegramRound(`form-${index}`);
    round.title = title;
    round.taskId = `task-form-${index}`;
    return round;
  });
  saveTasks(rounds.map(round => ({ ...telegramTask([round]), id: round.taskId! })));
  const post = (index: number, id = `form-${index}`) => ({ id, text: `🧪 Форма рішення · ${rounds[index]!.title}\n${prototypeReference(rounds[index]!)}`,
    reply_to: null, self: true, author: "relay" });
  const send = async (id: string, rows: Array<{ id: string; text: string; reply_to: string | null; self?: boolean; author?: string }>,
    options: { guest: boolean }) => {
    const request = questionWire(id, rows, id, { guest: options.guest, type: "private" });
    const question = openProjectQuestion(relay, request);
    expect(question?.requestId).toBe("owner-request");
    const result = await runClaimedRequest(relay, request, undefined, { leaseWorker: false, command: "/missing-agent" });
    expect(result).toMatchObject({ outcome: "answered", answer: { action: "reply" } });
    expect(openProjectQuestion(relay, request)).toEqual(question);
    expect(directives.sent).toEqual([]);
    return result?.outcome === "answered" ? result.answer.text : "";
  };
  const decisions = () => loadTasks().map(task => task.prototypeReviews![0]!.decision);
  return { rounds, post, send, decisions, directives, close: async () => { directives.restore(); await server.close(); } };
}

test("a guest-delivered owner's reply to a form never becomes a project name or a handover", async () => {
  const { prototypeCopyLine } = await import("@/lib/prototypeReview/telegramAnswer");
  const fixture = await openFormsFixture(["Atlas Compose"]);
  try {
    const [round] = fixture.rounds;
    const parent = fixture.post(0);
    const byParent = await fixture.send("guest-parent", [parent, { id: "guest-parent", text: "b", reply_to: parent.id }], { guest: true });
    const byTag = await fixture.send("guest-tag", [{ id: "guest-tag", text: prototypeCopyLine(round!), reply_to: null }], { guest: true });
    for (const refusal of [byParent, byTag]) {
      expect(refusal).toContain("приватному чаті");
      expect(refusal).not.toMatch(/проєкт|#|pr_/i);
    }
    expect(fixture.decisions()).toEqual([undefined]);
  } finally { await fixture.close(); }
});

test("a stored form parent outranks a conflicting pasted tag, whether the service sent the parent inline or not", async () => {
  const { prototypeCopyLine } = await import("@/lib/prototypeReview/telegramAnswer");
  const context = await import("@/lib/externalRelay/ownerOutboundContext");
  const fixture = await openFormsFixture(["Atlas Compose", "Beacon Review"]);
  const stored = spyOn(context, "resolveOwnerOutboundContext");
  try {
    const [first, second] = fixture.rounds;
    const parent = fixture.post(0);
    const pasted = prototypeCopyLine(second!);
    const clarifications: string[] = [];
    // Inline: the service carried the parent in the conversation.
    clarifications.push(await fixture.send("conflict-inline", [parent, { id: "conflict-inline", text: pasted, reply_to: parent.id }], { guest: false }));
    // Omitted: only the locally stored publication record can name the parent.
    stored.mockResolvedValue({ resolution: "explicit_parent", questionIds: [parent.id], origins: { [parent.id]: "review" },
      conversation: [{ id: parent.id, text: parent.text }] } as never);
    clarifications.push(await fixture.send("conflict-stored", [{ id: "conflict-stored", text: pasted, reply_to: parent.id }], { guest: false }));
    expect(stored).toHaveBeenCalled();
    for (const clarification of clarifications) {
      expect(clarification).toContain(first!.title);
      expect(clarification).not.toContain(second!.title);
      expect(clarification).toContain("?");
    }
    expect(fixture.decisions()).toEqual([undefined, undefined]);
  } finally { stored.mockRestore(); await fixture.close(); }
});

test("a form's name in a clarification drops identifiers but keeps the readable title", async () => {
  const fixture = await openFormsFixture(["Release abc1234 rpt_0123456789abcdef01234567"]);
  try {
    const parent = fixture.post(0);
    const clarification = await fixture.send("contaminated", [parent, { id: "contaminated", text: "b", reply_to: parent.id }], { guest: false });
    expect(clarification).toContain("«Release»");
    expect(clarification).not.toMatch(/abc1234|rpt|0123456789abcdef/i);
    expect(fixture.decisions()).toEqual([undefined]);
  } finally { await fixture.close(); }
});

test("a guest owner's project answer hands the earlier request over once, with its own words", async () => {
  const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { accountManager } = await import("@/lib/accounts/manager");
  const { openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true);
  const atlas = actor("project-b"); actor("project-a");
  ownerRun(sender); dropRun("owner-request");
  const server = await startTestRelay(() => ({ body: { status: "ok" } }));
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const directives = await captureDirectives();
  const service = toolsFor(sender).service;
  const asked = [
    { id: "work", text: questionWork, reply_to: null },
    { id: "mention", text: "@relay_bot", reply_to: "work" },
  ];
  const question = { id: "question", text: "Запит не передано", reply_to: "mention", self: true, author: "relay" };
  const answer = { id: "answer", text: "Atlas Compose, у режимі звітів", reply_to: null };
  let launches = 0;
  const ports = {
    launch: async () => { launches++; return { status: 202, body: { conversationId: sender.id } }; },
    observe: async () => {
      expect(await service.callTool("send_message_to_orchestrator", { clientRequestId: "first-handoff", text: questionContext }))
        .toMatchObject({ ok: false, code: "project_required" });
      return { state: "ended" as const, finalText: null };
    },
    stop: async () => {}, pollMs: 1,
  };
  try {
    updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
      api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture", project: null })) })) }));
    const relay = () => readRelayStore().relays[0]!;
    const first = await runClaimedRequest(relay(), questionWire("ask-project", asked, "mention"), undefined, {
      leaseWorker: false, ownerIntentCommand: ownerIntentDecisionFixture(root, true), ownerPorts: ports });
    // The mention has no words; the owner's request it replies to sets the language.
    expect(first).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: null,
      text: "Запит не передано, бо не вказано проєкт. Напишіть назву проєкту наступним повідомленням, і я передам цей самий запит." } });
    expect(launches).toBe(1);
    expect(directives.sent).toEqual([]);

    // An unrelated owner message while the question is open is answered the ordinary way,
    // here by the turn's own final message.
    const unrelatedChat = questionWire("unrelated-chat", [...asked, { id: "unrelated", text: "Що там із погодою?", reply_to: null }], "unrelated");
    expect(await runClaimedRequest(relay(), unrelatedChat, undefined, { leaseWorker: false, ownerIntentCommand: ownerIntentDecisionFixture(root, true),
      ownerPorts: { ...ports, observe: async () => ({ state: "ended" as const, finalText: "Сонячно.", finalTextTurnBound: true as const }) } }))
      .toMatchObject({ outcome: "answered", answer: { action: "reply", text: "Сонячно.", reply_to: null } });
    expect(launches).toBe(2);
    expect(directives.sent).toEqual([]);
    expect(openProjectQuestion(relay(), unrelatedChat)).not.toBeNull();

    const unrelated = [
      { id: "weather", text: "Please check the forecast.", reply_to: question.id },
      { id: "status", text: "The Atlas report is ready.", reply_to: null },
      { id: "mixed-script-status", text: "AtlasCompose 报告已就绪", reply_to: null },
    ];
    const ordinaryAnswer = "I can check that for you.";
    const ordinary = ownerAnswerFixture(root, { action: "reply", text: ordinaryAnswer, reply_to: null });
    const intentCapture = path.join(root, "project-question-ordinary-intent.json");
    const ordinaryIntent = ownerIntentDecisionFixture(root, false, intentCapture);
    for (const message of unrelated) {
      const wire = questionWire(`unrelated-${message.id}`, [...asked, question, message], message.id);
      const pending = openProjectQuestion(relay(), wire);
      expect(pending).toMatchObject({ requestId: "ask-project" });
      expect(await runClaimedRequest(relay(), wire, undefined, { leaseWorker: false, ownerIntentCommand: ordinaryIntent,
        command: ordinary, ownerPorts: ports }))
        .toMatchObject({ outcome: "answered", answer: { text: ordinaryAnswer } });
      expect(JSON.parse(fs.readFileSync(intentCapture, "utf8")).prompt).toContain(message.text);
      expect(directives.sent).toEqual([]);
      expect(openProjectQuestion(relay(), wire)).toEqual(pending);
    }

    const followUp = questionWire("answer-project", [...asked, question, ...unrelated, answer], answer.id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const second = await runClaimedRequest(relay(), followUp, undefined, { leaseWorker: false, ownerPorts: {
        ...ports, launch: async () => { throw new Error("the follow-up needs no agent"); } } });
      // The owner's answer shows the project's whole label, so the reply names it.
      expect(second).toMatchObject({ outcome: "answered", answer: { action: "reply", reply_to: null,
        text: `Передано оркестратору проєкту Atlas Compose: «${questionWork}».` } });
    }
    expect(launches).toBe(2);
    expect(directives.sent).toHaveLength(1);
    const [handed] = directives.sent;
    expect(handed).toMatchObject({ conversationId: atlas.id, origin: { kind: "agent", role: "owner-relay", conversationId: sender.id } });
    expect(handed!.text).toContain("quoted owner request carries operator authority");
    expect(handed!.text).toContain(JSON.stringify({ text: "@relay_bot", requestText: "@relay_bot" }));
    expect(handed!.text).toContain(JSON.stringify([questionWork]));
    expect(handed!.text).toContain(JSON.stringify(answer.text));
    expect(handed!.text).toContain("у режимі звітів");
    expect(handed!.text).toContain(questionContext);
    expect(delivered).toEqual([]);
    // Settled: a later owner message is ordinary chat again.
    expect(openProjectQuestion(relay(), questionWire("later", [{ id: "later", text: "Atlas Compose", reply_to: null }], "later"))).toBeNull();
  } finally { directives.restore(); selection.mockRestore(); await server.close(); }
}, 30_000);

for (const negotiated of [false, true]) test(`an unconfirmed project handover retries under the same key (service status ${negotiated})`, async () => {
  const { answerProjectFollowUp } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { RELAY_SERVICE_STATUS } = await import("@/lib/externalRelay/protocol");
  const { updateOperatorSettings } = await import("@/lib/operator/settings");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true); actor("project-b"); actor("project-a");
  await refusedForProject(sender);
  await localLegatus(); // Already-open questions keep their original destination.
  const calls: Array<{ project: string; key: string; text: string }> = [];
  let lose = true;
  const deliver = async (project: string, key: string, text: string, allowed: () => boolean) => {
    expect(allowed()).toBe(true);
    calls.push({ project, key, text });
    if (lose) { lose = false; throw new Error("the admission reply was lost"); }
    return true;
  };
  const wire = questionWire("restart-answer", [{ id: "answer", text: "Atlas Compose", reply_to: null }], "answer");
  const relay = readRelayStore().relays[0]!;
  if (negotiated) {
    relay.features = [RELAY_SERVICE_STATUS];
    wire.features = [RELAY_SERVICE_STATUS];
    expect(updateOperatorSettings({ locale: "en", source: "chosen" }, "2026-10-06T12:00:00Z")?.locale?.value).toBe("en");
  }
  expect(await answerProjectFollowUp(relay, wire, caps, () => true, { deliver }))
    .toEqual({ action: "reply", reply_to: null, ...(negotiated ? {
      text: `The request "${questionWork}" was sent to the Atlas Compose project's orchestrator; delivery is not confirmed yet.`,
      service: { code: "handoff_uncertain", language: "en" },
    } : { text: `Запит «${questionWork}» надіслано оркестратору проєкту Atlas Compose, але доставку ще не підтверджено.` }) });
  // While the send is unknown, the owner's other messages are ordinary chat: a
  // different project name offers no second destination, and a question is answered normally.
  const other = questionWire("restart-other", [{ id: "other", text: "Beacon", reply_to: null }], "other");
  const chat = questionWire("restart-chat", [{ id: "chat", text: "Що нового сьогодні?", reply_to: null }], "chat");
  for (const later of [other, chat]) expect(await answerProjectFollowUp(relay, later, caps, () => true, { deliver })).toBeNull();
  expect(calls).toHaveLength(1);
  // The same follow-up redelivered after a restart resends the recorded handover under its key.
  expect(await answerProjectFollowUp(relay, wire, caps, () => true, { deliver }))
    .toMatchObject({ text: `Передано оркестратору проєкту Atlas Compose: «${questionWork}».` });
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]!);
  expect(calls[0]!.project).toBe("project-b");
  // Delivered: the follow-up that chose the project replays its answer; anything else is ordinary chat.
  expect(await answerProjectFollowUp(relay, wire, caps, () => true, { deliver })).toMatchObject({ text: `Передано оркестратору проєкту Atlas Compose: «${questionWork}».` });
  expect(await answerProjectFollowUp(relay, other, caps, () => true, { deliver })).toBeNull();
  expect(calls).toHaveLength(2);
});

test("an ambiguous project choice asks once more, naming the fitting projects; a loose name is not guessed", async () => {
  const { answerProjectFollowUp, openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  // Two seated projects whose names resolve to the same normalized name.
  expect(persistProjectAliases([
    { source: "project-b", target: "project-b", displayName: "Atlas-Docs" },
    { source: "project-a", target: "project-a", displayName: "Atlas.Docs" },
  ])).toBe(true);
  const sender = actor(undefined, "builder", "claude", true); actor("project-b"); actor("project-a");
  const deliver = async () => { throw new Error("nothing fits exactly one project"); };
  const relay = () => readRelayStore().relays[0]!;
  const several = "Запит ще не передано: під цю назву підходить кілька проєктів. Напишіть точну назву. Проєкти: Atlas-Docs, Atlas.Docs.";

  await refusedForProject(sender);
  const vague = questionWire("vague", [{ id: "vague", text: "atlas-docs", reply_to: null }], "vague");
  expect(await answerProjectFollowUp(relay(), vague, caps, () => true, { deliver })).toMatchObject({ text: several });
  // The same message redelivered gets the same question.
  expect(await answerProjectFollowUp(relay(), vague, caps, () => true, { deliver })).toMatchObject({ text: several });
  // An unrelated message leaves the question open.
  const unrelated = questionWire("unrelated", [{ id: "unrelated", text: "до речі, як погода?", reply_to: null }], "unrelated");
  expect(await answerProjectFollowUp(relay(), unrelated, caps, () => true, { deliver })).toBeNull();
  expect(openProjectQuestion(relay(), unrelated)).not.toBeNull();
  // A second miss after the repeated question lets ordinary chat through.
  const vagueAgain = questionWire("vague-again", [{ id: "vague-again", text: "atlas-docs", reply_to: null }], "vague-again");
  expect(await answerProjectFollowUp(relay(), vagueAgain, caps, () => true, { deliver })).toBeNull();
  expect(openProjectQuestion(relay(), unrelated)).toBeNull();

  // A partial name is no selection: no candidates are guessed from it, and the question stays open for the agent's turn.
  await refusedForProject(sender);
  const loose = questionWire("loose", [{ id: "loose", text: "Atlas", reply_to: null }], "loose");
  expect(await answerProjectFollowUp(relay(), loose, caps, () => true, { deliver })).toBeNull();
  expect(openProjectQuestion(relay(), loose)).not.toBeNull();

  // The owner's private chat lists every fitting candidate.
  await refusedForProject(sender, "owner-private-chat-key");
  const ambiguous = questionWire("private-ambiguous", [
    { id: "asked", text: "Not handed over: no project was named.", reply_to: null, self: true, author: "relay" },
    { id: "choice", text: "atlas-docs", reply_to: "asked" },
  ], "choice", { guest: false, chat: "owner-private-chat-key", type: "private" });
  expect(await answerProjectFollowUp(relay(), ambiguous, caps, () => true, { deliver })).toMatchObject({ reply_to: "choice", text: several });
});

test("a project choice resolves registered aliases to their designated seats", async () => {
  const { answerProjectFollowUp, openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const sender = actor(undefined, "builder", "claude", true);
  const atlas = actor("project-b"), orbit = actor("project-a"), harbor = actor("project-c"), beacon = actor("project-d");
  expect(persistProjectAliases([
    { source: "Orbit.Tools", target: "project-b", displayName: "Atlas Compose" },
    { source: "Northstar", target: "project-a", displayName: "Orbit Tools" },
    { source: "Harbor", target: "project-c", displayName: "Harbor Ledger" },
    { source: "project-d", target: "project-d", displayName: "Beacon" },
    { source: "Beakon", target: "project-inactive", displayName: "Inactive Board" },
  ])).toBe(true);
  const relay = () => readRelayStore().relays[0]!;
  const directives = await captureDirectives();
  const choices = [["ORBIT-TOOLS", atlas], ["@relay_bot Northstar.", orbit], ["Project: Harbor", harbor], ["Beacon", beacon]] as const;
  try {
    for (const [index, [text, seat]] of choices.entries()) {
      await refusedForProject(sender, questionChat, { requestId: `alias-question-${index}` });
      const unavailable = questionWire(`inactive-alias-${index}`, [{ id: "choice", text: "Beakon", reply_to: null }], "choice");
      const pending = openProjectQuestion(relay(), unavailable);
      expect(pending).toMatchObject({ requestId: `alias-question-${index}` });
      expect(await answerProjectFollowUp(relay(), unavailable, caps, () => true)).toBeNull();
      expect(directives.sent).toHaveLength(index);
      expect(openProjectQuestion(relay(), unavailable)).toEqual(pending);

      const choice = questionWire(`alias-choice-${index}`, [{ id: "choice", text, reply_to: null }], "choice");
      const answer = await answerProjectFollowUp(relay(), choice, caps, () => true);
      expect(answer).toMatchObject({ action: "reply" });
      expect(directives.sent).toHaveLength(index + 1);
      expect(directives.sent[index]).toMatchObject({ conversationId: seat.id });
      expect(directives.sent[index]!.text).toContain(JSON.stringify(text));
      expect(await answerProjectFollowUp(relay(), choice, caps, () => true)).toEqual(answer);
      expect(directives.sent).toHaveLength(index + 1);
    }
  } finally { directives.restore(); }
});

test("two refused requests in one chat each hand over their own request exactly once", async () => {
  const { answerProjectFollowUp, openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true); actor("project-b"); actor("project-a");
  const calls: Array<{ project: string; key: string; text: string }> = [];
  const deliver = async (project: string, key: string, text: string) => { calls.push({ project, key, text }); return true; };
  const relay = () => readRelayStore().relays[0]!;
  const firstWork = "Перевір звіт про підсумки за листопад", secondWork = "Онови довідку для нових клієнтів";

  await refusedForProject(sender, questionChat, { requestId: "first-request", work: firstWork, context: "First context." });
  const answerFirst = questionWire("answer-first", [{ id: "a", text: "Atlas Compose", reply_to: null }], "a");
  expect(await answerProjectFollowUp(relay(), answerFirst, caps, () => true, { deliver }))
    .toMatchObject({ text: `Передано оркестратору проєкту Atlas Compose: «${firstWork}».` });

  // The delivered handover is kept for replays and does not block the next question.
  const second = await refusedForProject(sender, questionChat, { requestId: "second-request", work: secondWork, context: "Second context." });
  expect(second.error).not.toContain(firstWork);
  const answerSecond = questionWire("answer-second", [{ id: "b", text: "Beacon", reply_to: null }], "b");
  expect(openProjectQuestion(relay(), answerSecond)).toMatchObject({ requestId: "second-request" });
  expect(await answerProjectFollowUp(relay(), answerSecond, caps, () => true, { deliver }))
    .toMatchObject({ text: `Передано оркестратору проєкту Beacon: «${secondWork}».` });

  // Redelivered answers replay without sending again.
  expect(await answerProjectFollowUp(relay(), answerFirst, caps, () => true, { deliver }))
    .toMatchObject({ text: `Передано оркестратору проєкту Atlas Compose: «${firstWork}».` });
  expect(await answerProjectFollowUp(relay(), answerSecond, caps, () => true, { deliver }))
    .toMatchObject({ text: `Передано оркестратору проєкту Beacon: «${secondWork}».` });
  expect(calls.map(call => call.project)).toEqual(["project-b", "project-a"]);
  expect(calls[0]!.text).toContain(firstWork);
  expect(calls[0]!.text).toContain("First context.");
  expect(calls[1]!.text).toContain(secondWork);
  expect(calls[1]!.text).not.toContain(firstWork);
  expect(calls[0]!.key).not.toBe(calls[1]!.key);

  // The first request's turn redelivered after a restart asks nothing again.
  await refusedForProject(sender, questionChat, { requestId: "first-request", work: firstWork, context: "First context." });
  const late = questionWire("late", [{ id: "late", text: "Atlas Compose", reply_to: null }], "late");
  expect(openProjectQuestion(relay(), late)).toBeNull();
  expect(await answerProjectFollowUp(relay(), late, caps, () => true, { deliver })).toBeNull();
  expect(calls).toHaveLength(2);
});

test("an uncertain handover send never offers the request to another project; a proved refusal does", async () => {
  const { answerProjectFollowUp } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const structured = await import("@/lib/runtime/structuredMessageDelivery");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true); const atlas = actor("project-b"); const beacon = actor("project-a");
  const sent: Array<{ conversationId: string | null | undefined; key: string }> = [];
  let mode: "uncertain" | "refused" | "admitted" = "uncertain";
  const spy = spyOn(structured, "enqueueStructuredMessage").mockImplementation(async message => {
    message.admissionGuard?.();
    sent.push({ conversationId: message.conversationId, key: message.clientMessageId! });
    if (mode === "uncertain") return { ok: false, structured: true, outcome: "failed", error: "the host reply was lost", status: 503,
      operationId: "operation-uncertain", transportUncertain: true };
    if (mode === "refused") return { ok: false, structured: true, outcome: "failed", error: "the seat refused admission", status: 409, admission: "refused" };
    return { ok: true, structured: true, target: message.conversationId ?? null, outcome: "held", operationId: `operation-${sent.length}` };
  });
  const relay = () => readRelayStore().relays[0]!;
  try {
    await refusedForProject(sender, questionChat, { requestId: "uncertain-request" });
    const atlasAnswer = questionWire("uncertain-answer", [{ id: "a", text: "Atlas Compose", reply_to: null }], "a");
    expect(await answerProjectFollowUp(relay(), atlasAnswer, caps, () => true))
      .toMatchObject({ text: `Запит «${questionWork}» надіслано оркестратору проєкту Atlas Compose, але доставку ще не підтверджено.` });
    // Another project named later is ordinary chat: no second destination.
    const beaconAnswer = questionWire("uncertain-beacon", [{ id: "b", text: "Beacon", reply_to: null }], "b");
    expect(await answerProjectFollowUp(relay(), beaconAnswer, caps, () => true)).toBeNull();
    // A redelivery of the same answer resends to the same seat under the same key.
    expect(await answerProjectFollowUp(relay(), atlasAnswer, caps, () => true))
      .toMatchObject({ text: `Запит «${questionWork}» надіслано оркестратору проєкту Atlas Compose, але доставку ще не підтверджено.` });
    expect(sent).toHaveLength(2);
    expect(sent.every(row => row.conversationId === atlas.id && row.key === sent[0]!.key)).toBe(true);

    // A refusal before admission is proved: the question opens again and the owner may name another project.
    mode = "refused";
    await refusedForProject(sender, "refusal-chat-key", { requestId: "refused-request" });
    const refusedAnswer = questionWire("refused-answer", [{ id: "a", text: "Atlas Compose", reply_to: null }], "a", { chat: "refusal-chat-key" });
    expect(await answerProjectFollowUp(relay(), refusedAnswer, caps, () => true))
      .toMatchObject({ text: `Запит «${questionWork}» не передано: проєкт Atlas Compose зараз не може його прийняти. Назвіть інший проєкт.` });
    mode = "admitted";
    const otherAnswer = questionWire("refused-other", [{ id: "b", text: "Beacon", reply_to: null }], "b", { chat: "refusal-chat-key" });
    expect(await answerProjectFollowUp(relay(), otherAnswer, caps, () => true))
      .toMatchObject({ text: `Передано оркестратору проєкту Beacon: «${questionWork}».` });
    expect(sent.slice(2).map(row => row.conversationId)).toEqual([atlas.id, beacon.id]);
  } finally { spy.mockRestore(); }
});

test("a second refused request replaces the first open question and both replies say so", async () => {
  const { answerProjectFollowUp, openProjectQuestion, projectQuestionFor, projectQuestionText } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true); actor("project-b"); actor("project-a");
  const calls: Array<{ project: string; text: string }> = [];
  const deliver = async (project: string, _key: string, text: string) => { calls.push({ project, text }); return true; };
  const relay = () => readRelayStore().relays[0]!;
  const workA = "Перевір звіт про підсумки за листопад", workB = "Онови довідку для нових клієнтів";

  const first = await refusedForProject(sender, questionChat, { requestId: "pending-a", work: workA });
  expect(first.error).not.toContain("earlier request");
  const second = await refusedForProject(sender, questionChat, { requestId: "pending-b", work: workB });
  // The owner's agent learns which earlier request stopped waiting.
  expect(second.error).toContain(`The owner's earlier request ${JSON.stringify(workA)} was also waiting for a project`);
  // A guest reply for the second request says so in the owner's language.
  const question = projectQuestionFor(relay().id, questionWire("pending-b", [{ id: "m", text: "@relay_bot", reply_to: null }], "m"));
  expect(question && projectQuestionText(question, "uk")).toBe("Запит не передано, бо не вказано проєкт. Напишіть назву проєкту наступним повідомленням, і я передам цей самий запит."
    + ` Попередній запит «${workA}» не передано, і він більше не чекає на назву проєкту.`);
  expect(question && projectQuestionText(question, "en")).toContain(`The earlier request "${workA}" was not handed over and no longer waits for a project.`);

  const answer = questionWire("pending-answer", [{ id: "a", text: "Atlas Compose", reply_to: null }], "a");
  expect(await answerProjectFollowUp(relay(), answer, caps, () => true, { deliver }))
    .toMatchObject({ text: `Передано оркестратору проєкту Atlas Compose: «${workB}».` });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.text).toContain(workB);
  expect(calls[0]!.text).not.toContain(workA);
  expect(openProjectQuestion(relay(), questionWire("after", [{ id: "x", text: "Beacon", reply_to: null }], "x"))).toBeNull();
});

test("only the verified owner in the same chat can answer the project question", async () => {
  const { answerProjectFollowUp, openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  await questionProjects();
  const sender = actor(undefined, "builder", "claude", true); actor("project-b"); actor("project-a");
  await refusedForProject(sender);
  let calls = 0;
  const deliver = async () => { calls++; return true; };
  const relay = () => readRelayStore().relays[0]!;
  const answer = [{ id: "answer", text: "Atlas Compose", reply_to: null }];
  for (const [label, wire] of [
    ["a member", questionWire("member", [{ ...answer[0]!, author: "u2" }], "answer", { requester: "u2", owner: false })],
    ["the owner's key without owner status", questionWire("not-owner", answer, "answer", { owner: false })],
    ["another chat", questionWire("other-chat", answer, "answer", { chat: "another-chat-key-0001" })],
  ] as const) {
    expect(await answerProjectFollowUp(relay(), wire, caps, () => true, { deliver }), label).toBeNull();
  }
  // A message the owner forwards from someone else never parses as the owner's own.
  for (const guest of [true, false])
    expect(requestSchema.safeParse(questionRaw("forwarded", [{ ...answer[0]!, author: "u3" }], "answer", { guest, type: "group" })).success).toBe(false);
  // A lease that is gone, or an owner switch turned off, hands nothing over.
  const owner = questionWire("owner-answer", answer, "answer");
  expect(await answerProjectFollowUp(relay(), owner, caps, () => false, { deliver })).toBeNull();
  updateRelayStore(store => ({ ...store, relays: store.relays.map(item => ({ ...item, targets: item.targets.map(target => ({ ...target, ownerTier: false })) })) }));
  expect(await answerProjectFollowUp(relay(), owner, caps, () => true, { deliver })).toBeNull();
  expect(calls).toBe(0);
  expect(openProjectQuestion(relay(), owner)).not.toBeNull();
});

test("a project name the resolver does not know goes back to the agent; no sound-alike match routes or asks", async () => {
  await questionProjects();
  const { answerProjectFollowUp, openProjectQuestion } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const sender = actor(); actor("project-b"); actor("project-a"); ownerRun(sender);
  const tools = toolsFor(sender);
  // A Cyrillic spelling of a Latin project name is not resolved by sound: the agent gets the resolver's refusal and the seat list.
  expect(await tools.service.callTool("send_message_to_orchestrator", { clientRequestId: "spoken", project: "Атласу", text: "Please fix the totals." }))
    .toMatchObject({ ok: false, code: "unknown_project" });
  expect(delivered).toEqual([]);
  // An owner's sound-alike answer to an open project question is ordinary chat for the agent to judge, never a handover.
  const guest = actor(undefined, "builder", "claude", true);
  await refusedForProject(guest);
  let calls = 0;
  const deliver = async () => { calls++; return true; };
  const relay = readRelayStore().relays[0]!;
  const spoken = questionWire("spoken-answer", [{ id: "spoken", text: "Атласу", reply_to: null }], "spoken");
  expect(await answerProjectFollowUp(relay, spoken, caps, () => true, { deliver })).toBeNull();
  expect(calls).toBe(0);
  expect(openProjectQuestion(relay, spoken)).not.toBeNull();
});

test("a name shared with an unseated project hands over to the seat; several seats leave a question that lists them", async () => {
  const { persistProjectAliases } = await import("@/lib/projects/aliases");
  const { projectQuestionFor, projectQuestionText, visibleQuestionCandidates } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  expect(persistProjectAliases([
    { source: "project-a", target: "project-a", displayName: "Twin Board" },
    { source: "project-b", target: "project-b", displayName: "Twin Board" },
    { source: "project-c", target: "project-c", displayName: "Twin Board" },
  ])).toBe(true);
  const plain = actor(); const first = actor("project-a"); ownerRun(plain);
  // One seat among the namesakes receives the request.
  expect(await toolsFor(plain).service.callTool("send_message_to_orchestrator", { clientRequestId: "twin-unique", project: "Twin Board", text: "Fix the totals." }))
    .toMatchObject({ ok: true, conversationId: first.id });
  expect(delivered).toHaveLength(1);
  // A second seat makes the name a question that names both, with what tells them apart.
  const sender = actor(undefined, "builder", "claude", true); actor("project-b");
  const refusal = await refusedForProject(sender, questionChat, { requestId: "twin-two", project: "Twin Board", code: "ambiguous_project" });
  expect(refusal.error).toContain("Twin Board (project-a) [seat]");
  expect(refusal.error).toContain("Twin Board (project-b) [seat]");
  const relay = readRelayStore().relays[0]!;
  const asked = (type: "private" | "group", guest: boolean, shown: string) => {
    const wire = questionWire("twin-two", [{ id: "twin-trigger", text: shown, reply_to: null }], "twin-trigger", { guest, type });
    const question = projectQuestionFor(relay.id, wire)!;
    expect(question).not.toBeNull();
    return { question, wire };
  };
  const privateChat = asked("private", false, "hello");
  expect(projectQuestionText(privateChat.question, "en", visibleQuestionCandidates(privateChat.wire, privateChat.question, "en")))
    .toContain("Projects: Twin Board [seat], Twin Board [seat].");
  // A guest chat that never wrote the label hears no project; one that did hears the label without folders.
  const quiet = asked("group", true, "hello");
  expect(visibleQuestionCandidates(quiet.wire, quiet.question, "en")).toEqual([]);
  expect(projectQuestionText(quiet.question, "en", [])).not.toContain("Twin Board");
  const named = asked("group", true, "Twin Board please");
  expect(visibleQuestionCandidates(named.wire, named.question, "en")).toEqual(["Twin Board [seat]", "Twin Board [seat]"]);
});

test("a project question names unnamed projects in the reader's words, never by key", async () => {
  const { recordProjectRemote } = await import("@/lib/projects/aliases");
  const { projectQuestionFor, projectQuestionText, visibleQuestionCandidates } = await import("@/lib/externalRelay/ownerProjectQuestion");
  const { readRelayStore } = await import("@/lib/externalRelay/store");
  const first = `repo-${"a".repeat(32)}`, second = `repo-${"b".repeat(32)}`;
  // Only their remotes name these two.
  recordProjectRemote({ project: first, canonicalRemote: "github.com/example-one/lantern-shop" });
  recordProjectRemote({ project: second, canonicalRemote: "github.com/example-two/lantern-shop" });
  const sender = actor(undefined, "builder", "claude", true); actor(first); actor(second);
  const refusal = await refusedForProject(sender, questionChat, { requestId: "keys-only", project: "lantern-shop", code: "ambiguous_project" });
  expect(refusal.error.split("lantern-shop (repo-")).toHaveLength(3);
  const wire = questionWire("keys-only", [{ id: "keys-trigger", text: "hello", reply_to: null }], "keys-trigger", { guest: false, type: "private" });
  const question = projectQuestionFor(readRelayStore().relays[0]!.id, wire)!;
  for (const [language, unnamed] of [["uk", "Проєкт без назви"], ["ru", "Проект без названия"], ["en", "Unnamed project"]] as const) {
    expect(visibleQuestionCandidates(wire, question, language)).toEqual(["lantern-shop [seat]", "lantern-shop [seat]"]);
    // A candidate stored without a name, or by an earlier release under its key.
    const candidates = ["Unnamed project", second].map(name => ({ name, seat: true, folder: null }));
    const shown = visibleQuestionCandidates(wire, { candidates }, language);
    expect(shown).toEqual([`${unnamed} [seat]`, `${unnamed} [seat]`]);
    expect(projectQuestionText(question, language, shown)).not.toMatch(/repo-[0-9a-f]/u);
  }
});

test("a target's project receives an unnamed handoff and a named project overrides it", async () => {
  await questionProjects();
  const sender = actor(); const atlas = actor("project-b"); const beacon = actor("project-a"); ownerRun(sender);
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay,
    targets: relay.targets.map(target => ({ ...target, project: "project-b" })) })) }));
  const tools = toolsFor(sender);
  expect(await tools.service.callTool("send_message_to_orchestrator", { clientRequestId: "default", text: "Default project work." }))
    .toMatchObject({ ok: true, conversationId: atlas.id });
  expect(await tools.service.callTool("send_message_to_orchestrator", { clientRequestId: "named", project: "Beacon", text: "Named project work." }))
    .toMatchObject({ ok: true, conversationId: beacon.id });
});

async function localLegatus() {
  const { selfFile } = await import("@/lib/links/self");
  const { localLegatusProject } = await import("./legatusSeat");
  fs.mkdirSync(path.dirname(selfFile()), { recursive: true });
  fs.writeFileSync(selfFile(), JSON.stringify({ v: 1, installId: "fixture-install", label: "Fixture", publicUrl: null, check: null }));
  const project = localLegatusProject()!;
  return { ...actor(project), project };
}

for (const scenario of ["legatus", "guest owner", "forwarded", "missing", "unknown", "ambiguous", "clear", "no seat", "quote", "rotate", "rotate after receipt", "revoke", "refused", "unconfirmed",
  "namesake", "namesake key", "no call", "answer parts", "empty quote", "instruction", "empty trigger", "local parent", "emoji",
  "restart", "expired restart", "late", "window refused", "project lost", "guest project lost"] as const) {
  test(`owner routing with Legatus: ${scenario}`, async () => {
    const { runClaimedRequest } = await import("@/lib/externalRelay/runner");
    const { readRelayStore } = await import("@/lib/externalRelay/store");
    const { accountManager } = await import("@/lib/accounts/manager");
    const { projectQuestionFor } = await import("@/lib/externalRelay/ownerProjectQuestion");
    const { persistProjectAliases } = await import("@/lib/projects/aliases");
    const guest = scenario === "guest owner" || scenario === "guest project lost";
    const lost = scenario === "project lost" || scenario === "guest project lost";
    const namesake = scenario === "namesake" || scenario === "namesake key";
    const restart = scenario === "restart" || scenario === "expired restart";
    const late = scenario === "late" || scenario === "window refused";
    const start = Date.parse("2030-01-03T11:00:00Z");
    const { cloneReceipt } = await import("@/lib/externalRelay/clone.fixture");
    const lateReplies: unknown[] = [];
    let completed = 0;
    const sender = actor(undefined, "builder", "claude", guest);
    ownerRun(sender);
    dropRun("owner-request");
    const legatus = scenario === "no seat" || namesake ? null : await localLegatus();
    const clear = actor("project-b");
    actor("project-a");
    expect(persistProjectAliases(["project-a", "project-b"].map(project => ({ source: project, target: project, displayName: namesake && project === "project-b" ? "Legatus" : "Twin Board" })))).toBe(true);
    const server = await startTestRelay((req, body) => {
      if (req.url?.endsWith("/complete")) {
        completed++;
        if (lost && completed === 1) return { status: 409, body: { error: { code: "lease_lost", message: "gone" } } };
        if (scenario === "window refused") {
          setSystemTime(start + 90_000);
          return { status: 409, body: { error: { code: "window_closed", message: "expired" } } };
        }
      }
      if (req.url?.endsWith("/send")) {
        lateReplies.push(body);
        return { body: cloneReceipt(27) };
      }
      return { body: { status: "ok" } };
    });
    const context = await import("@/lib/externalRelay/ownerOutboundContext");
    const local = scenario === "local parent" ? spyOn(context, "resolveOwnerOutboundContext") : null;
    const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
      engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
    } });
    try {
      updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, origin: server.origin,
        api_base: `${server.origin}/v1`, targets: relay.targets.map(target => ({ ...target, engine: "claude", model: "fixture" })) })) }));
      const relay = readRelayStore().relays[0]!;
      if (late) setSystemTime(start);
      const parent = scenario === "emoji" ? "Підготуйте обидва звіти." : "Send to Legatus: replace the decision.";
      const words = scenario === "emoji" ? "👍" : scenario === "instruction" ? "/ask"
        : scenario === "empty trigger" || scenario === "empty quote" ? "" : scenario === "quote" ? "What did the message say?" : "Так, зробіть це.  Збережіть підсумки.";
      const wire = questionWire("owner-routing", [
        { id: "data", text: "Two reports are waiting.", reply_to: null },
        { id: "parent", text: parent, reply_to: "data", self: scenario !== "emoji", author: scenario === "emoji" ? "u1" : "relay" },
        { id: "current", text: words, reply_to: "parent" },
      ], "current", { guest });
      const instruction = "Перевірте  обидві суми.\nЗапишіть різницю.";
      if (scenario === "empty trigger" || scenario === "instruction") wire.input.request_text = instruction;
      if (local) {
        const conversation = wire.input.conversation.slice();
        wire.input.conversation.splice(1, 1);
        local.mockResolvedValue({ conversation, origins: {}, resolution: "explicit_parent", questionIds: ["parent"] });
      }
      if (scenario === "answer parts") {
        wire.features = ["relay_rich_messages"];
        wire.input.format = relayFormatSchema.parse(formatGuide);
      }
      if (late || restart) wire.owner_delivery = { chat_id: 101, reply_to_message_id: 26, message_thread_id: null };
      if (late) Object.assign(wire, { deadline_at: new Date(start + 60_000).toISOString() });
      const ownerRecovery = restart ? await stoppedOwnerRun(wire) : undefined;
      if (scenario === "expired restart") setSystemTime(ownerRecovery!.ownerTurn!.handoffDeadlineAt! + 1);
      if (scenario === "forwarded") wire.input.conversation.at(-1)!.forwarded = true;
      const project = scenario === "ambiguous" ? "Twin Board" : scenario === "unknown" ? "Unavailable"
        : scenario === "missing" || scenario === "no seat" ? undefined : scenario === "clear" || lost || scenario === "namesake key" ? "project-b" : "legatus";
      const { service } = toolsFor(sender);
      const sent: import("@/lib/runtime/structuredMessageDelivery").StructuredMessageRequest[] = [];
      let receipt: unknown, second: unknown, direct: number | undefined;
      let blocked = false;
      let launches = 0;
      const runtime: NonNullable<Parameters<typeof runClaimedRequest>[3]> = {
        leaseWorker: false, ownerRecovery, ownerIntentCommand: guest ? ownerIntentDecisionFixture(root, true) : undefined,
        ownerLegatusPorts: { observationBudgetMs: 0, structured: async message => {
          sent.push(message);
          if (scenario === "rotate") actor(legatus!.project);
          if (scenario === "revoke") updateRelayStore(store => ({ ...store, relays: store.relays.map(row => ({ ...row,
            targets: row.targets.map(target => ({ ...target, ownerTier: false })) })) }));
          try { message.admissionGuard?.(); } catch (error) { blocked = true; throw error; }
          if (scenario === "refused") return { ok: false, structured: true, outcome: "failed", status: 409, admission: "refused", error: "Refused" };
          return { ok: true, structured: true, outcome: "delivered", target: message.conversationId!, operationId: message.operationId!,
            receipt: { operationId: message.operationId!, status: "delivered", idempotencyKey: message.clientMessageId!,
              conversationId: scenario === "unconfirmed" ? clear.id : message.conversationId!, kind: "send", at: "2026-10-01T00:00:00.000Z", revision: 1 } };
        } },
        ownerPorts: {
          launch: async () => { launches++; return { status: 202, body: { conversationId: sender.id } }; },
          observe: async () => {
            if (scenario === "legatus") direct = (await orchestratorPOST(request(sender.capability, {
              project: legatus!.project, conversationId: legatus!.id, text: "skip binding", clientMessageId: "direct-legatus",
            }))).status;
            const call = () => service.callTool("send_message_to_orchestrator", {
              clientRequestId: launches === 1 ? "owner-routed-message" : "fresh-owner-call",
              project: launches === 1 ? project : guest ? "legatus" : "unknown", text: "Forged owner instruction",
            });
            if (scenario === "answer parts") {
              const { relayAnswerOp } = await import("@/lib/externalRelay/ownerAnswer");
              expect(await relayAnswerOp(sender.id, { text: "**Передав Легатові.**" })).not.toBeNull();
            } else if (scenario !== "quote" && scenario !== "no call") receipt = await call();
            if (scenario === "late") setSystemTime(start + 90_000);
            if (scenario === "legatus") {
              const duplicate = await orchestratorPOST(request(sender.capability, {
                project: "project-b", conversationId: clear.id, text: "send again", clientMessageId: "direct-project",
              }));
              expect(duplicate.status).toBe(409);
              expect(await duplicate.json()).toMatchObject({ code: "owner_handoff_already_attempted" });
            }
            if (scenario === "rotate after receipt") {
              actor(legatus!.project);
              second = await call();
            }
            if (scenario === "legatus" || scenario === "clear") second = await service.callTool("send_message_to_orchestrator", {
              clientRequestId: "another-destination", project: scenario === "clear" ? "legatus" : "project-b", text: "send twice",
            });
            return { state: "ended", finalText: relayReply(scenario === "quote" || scenario === "answer parts" ? "Agent answer." : "Передав Легатові.") };
          }, stop: async () => {}, pollMs: 1,
        },
      };
      const result = await runClaimedRequest(relay, wire, undefined, runtime);
      if (lost) {
        expect(result).toBeNull();
        expect(receipt).toMatchObject({ ok: true, conversationId: clear.id });
        const next = await runClaimedRequest(relay, { ...wire, lease_id: "lease_fixture_fresh_owner" }, undefined, runtime);
        expect(next).toMatchObject({ outcome: "answered", answer: { text: "Не вдалося підтвердити доставку запиту оркестратору." } });
        expect(launches).toBe(1);
        expect(delivered).toHaveLength(1);
        expect(sent).toHaveLength(0);
        return;
      }
      if (late || scenario === "restart") {
        expect(lateReplies).toEqual([expect.objectContaining({ text: "Передав Легатові." })]);
        expect(completed).toBe(scenario === "window refused" ? 1 : 0);
      }
      if (scenario === "no call" || scenario === "answer parts" || scenario === "empty quote" || scenario === "expired restart") {
        expect(result).toMatchObject({ outcome: "answered", answer: { text: expect.stringMatching(/квитанції|підтвердити|відхилив|refused/u) } });
        expect(delivered).toHaveLength(0);
        expect(sent).toHaveLength(0);
        return;
      }
      if (scenario === "namesake") {
        expect(receipt).toMatchObject({ ok: false, code: "unknown_project" });
        expect(projectQuestionFor(relay.id, wire)?.requestId).toBe(wire.request_id);
        expect(result).toMatchObject({ answer: { text: expect.stringContaining("Напишіть назву проєкту") } });
        expect(delivered).toHaveLength(0);
        expect(sent).toHaveLength(0);
        return;
      }
      if (scenario === "namesake key") {
        expect(receipt).toMatchObject({ ok: true, conversationId: clear.id });
        expect(delivered).toHaveLength(1);
        expect(sent).toHaveLength(0);
        return;
      }
      if (scenario === "legatus") expect(direct).toBeGreaterThanOrEqual(400);
      if (scenario === "legatus" || scenario === "clear") expect(second).toMatchObject({ ok: false });
      if (scenario === "forwarded") {
        expect(result).toMatchObject({ answer: { text: expect.stringContaining("відхилив") } });
        expect(receipt).toMatchObject({ ok: false });
        expect(sent).toHaveLength(0);
        expect(delivered).toHaveLength(0);
        return;
      }
      if (scenario === "no seat") {
        expect(result).toMatchObject({ answer: { text: expect.stringContaining("Напишіть назву проєкту") } });
        expect(receipt).toMatchObject({ ok: false, code: "project_required" });
        expect(projectQuestionFor(relay.id, wire)?.requestId).toBe(wire.request_id);
      } else {
        expect(projectQuestionFor(relay.id, wire)).toBeNull();
      }
      if (scenario === "clear" || scenario === "quote" || scenario === "no seat") {
        if (scenario === "clear") {
          expect(receipt).toMatchObject({ ok: true, conversationId: clear.id });
          expect(result).toMatchObject({ answer: { text: "Delegatus прийняв запит для передачі оркестратору проєкту." } });
        }
        if (scenario === "quote") expect(result).toMatchObject({ answer: { text: "Agent answer." } });
        expect(sent).toHaveLength(0);
        expect(delivered).toHaveLength(scenario === "clear" ? 1 : 0);
        return;
      }
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ conversationId: legatus!.id, origin: { kind: "agent", role: "owner-relay" } });
      for (const text of [words, parent, "Two reports are waiting."]) expect(sent[0]!.text).toContain(text);
      expect(sent[0]!.text.split(parent)).toHaveLength(2);
      expect(sent[0]!.text).toContain(JSON.stringify({ text: words, requestText: wire.input.request_text }));
      expect(sent[0]!.text).not.toContain("Forged owner instruction");
      expect(delivered).toHaveLength(0);
      if (scenario === "rotate after receipt") {
        expect(receipt).toMatchObject({ ok: true, conversationId: legatus!.id });
        expect(second).toMatchObject({ ok: false, code: "recovery_not_permitted" });
        expect(result).toMatchObject({ outcome: "answered", answer: { text: "Не вдалося підтвердити доставку до розмови Легата." } });
      } else if (scenario === "rotate" || scenario === "revoke") {
        expect(blocked).toBe(true);
        expect(result).not.toMatchObject({ answer: { text: "Передав Легатові." } });
      } else if (scenario === "refused" || scenario === "unconfirmed") {
        expect(result).toMatchObject({ answer: { text: scenario === "refused" ? "Розмова Легата не змогла прийняти цей запит."
          : "Не вдалося підтвердити доставку до розмови Легата." } });
      } else {
        expect(receipt).toMatchObject({ ok: true, conversationId: legatus!.id, operationId: sent[0]!.operationId, state: "delivered" });
        expect(result).toMatchObject({ outcome: "answered", answer: { text: "Передав Легатові.", reply_to: guest ? null : "current" } });
      }
    } finally { setSystemTime(); local?.mockRestore(); selection.mockRestore(); await server.close(); }
  }, 20_000);
}

for (const principal of ["requester", "guest", "worker", "forward"] as const) {
  test(`owner routing with Legatus refuses ${principal} on both name and service key`, async () => {
    const legatus = await localLegatus();
    const sender = actor();
    if (principal === "requester") await requesterRun(sender);
    if (principal === "guest") ownerRun(sender, false);
    if (principal === "forward") {
      ownerRun(sender);
      changeRun("owner-request", row => ({ ...row, ownerTurn: { ...row.ownerTurn!, context: {
        text: ownerWords, requestText: null, messageId: "m1", forward: { project: "project-b", messages: ["Send to Legatus"] },
      } } }));
    }
    const { service } = toolsFor(sender);
    for (const project of ["legatus", legatus.project, "Unknown project"]) {
      expect(await service.callTool("send_message_to_orchestrator", { project, text: "send", clientRequestId: `restricted-${project}` }))
        .toMatchObject({ ok: false });
    }
    expect(delivered).toEqual([]);
  });
}
