import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { StructuredMessageRequest } from "@/lib/runtime/structuredMessageDelivery";
import type { BoardTask } from "@/lib/tasks/types";
import type { ExternalRelayAnswer, ExternalRelayCompletion } from "./protocol";
import type { PairedRelay } from "./store";
import dmTaskSchemas from "./fixtures/relay_v1/dm-task-schemas.json";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-dm-task-"));
const originalState = process.env.LLV_STATE_DIR;
const taskState = path.join(root, "initial");
process.env.LLV_STATE_DIR = taskState;
const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { accountManager } = await import("@/lib/accounts/manager");
const { selfFile } = await import("@/lib/links/self");
const { persistProjectAliases, recordProjectRemote } = await import("@/lib/projects/aliases");
const { setProjectPresentation } = await import("@/lib/projects/presentation");
const { legatusProjectKey } = await import("@/lib/projects/serviceProject");
const { isOpaqueProjectKey } = await import("@/lib/displayNames");
const { updateOperatorSettings } = await import("@/lib/operator/settings");
await import("@/lib/scanner/scanCache");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
const structured = await import("@/lib/runtime/structuredMessageDelivery");
const taskStore = await import("@/lib/tasks/store");
const { loadTasks, loadTasksFile, saveTasksFile } = taskStore;
const { runClaimedRequest } = await import("./runner");
const { DmTaskDeliveryRecovery, dmTaskTrigger } = await import("./dmTask");
const { ensureExternalRelayPollers, relayClaimBody, relayClaimCapabilities, stopExternalRelayPollers } = await import("./poller");
const { relayCall } = await import("./client");
const { RELAY_DM_TASK_CHOICES, requestSchema, relayChoiceButtonsSchema } = await import("./protocol");
const relayStore = await import("./store");
const { updateRelayStore, writeRelayFile } = relayStore;
const { UNPROVED_RELAY_TASK_HEADER } = await import("@/lib/bridge/directive");
const { ChatDecisionRefusal, findQuotedMessage } = await import("@/lib/decisions/chatDecision");
const { startTestRelay } = await import("./testRelay");
const { sampleRequest } = await import("./request.fixture");
const { formatGuide } = await import("./rich.fixture");

type WireClaim = { request_id: string; lease_id: string; chat: unknown };

const atlas = "project-atlas";
const beacon = "project-beacon";
const stamp = "2026-05-01T12:00:00.000Z";
const publicAddress = "https://board.example.invalid";
const chatKey = "private".repeat(3);
const secondChat = "another".repeat(3);
const feature = RELAY_DM_TASK_CHOICES;
const contextFeature = "requester_context";
const ajv = new Ajv2020({ strict: false });
addFormats(ajv);
ajv.addSchema(dmTaskSchemas);
function validateWire(definition: string, value: unknown) {
  const validate = ajv.getSchema(`${dmTaskSchemas.$id}#/$defs/${definition}`);
  if (!validate?.(value)) throw new Error(`${definition}: ${ajv.errorsText(validate?.errors)}`);
}
const owner = { key: "owner", is_admin: false, can_restrict_members: false, can_delete_messages: false, is_owner: true, is_anonymous_admin: false };
const trusted = { ...owner, key: "trusted", is_owner: false };
const guest = { ...trusted, key: "visitor" };
/** Whose words the seat's message carries: only the installation owner's are the operator's. */
const asOwner = { kind: "operator" as const }, asRequester = { kind: "agent" as const, role: "owner-relay" };
const grant = { id: "grant", kind: "requester" as const, key: trusted.key, project: atlas, label: "Trusted requester", addedAt: stamp, source: "board" as const };
let registry: InstanceType<typeof AgentRegistry>;
let index = 0;
let now = Date.parse(stamp);
let claims: number;
let directives: StructuredMessageRequest[];
let completions: ExternalRelayCompletion[];
let heartbeat: () => void;
let emptyClaim: (() => Promise<void>) | undefined;
let nextClaim: WireClaim | undefined;
let leaseCalls: { path: string; lease: string }[];
let claimBody: unknown;
let completionRefusal: 415 | 422 | null;
let service: Awaited<ReturnType<typeof startTestRelay>>;
let paired: PairedRelay;
let startingTasks: BoardTask[];
let send: ReturnType<typeof spyOn<typeof structured, "enqueueStructuredMessage">>;
let clock: ReturnType<typeof spyOn<typeof Date, "now">>;

function designate(project: string, conversationId: `conversation_${string}`) {
  const spawn = registry.beginSpawnRequest({ engine: "codex", cwd: root, explicitProject: project, conversationId,
    launchProfile: { cwd: root, title: "Test seat", role: "root" } });
  if (spawn.kind !== "created") throw new Error("fixture launch was refused");
  registry.completeSpawn(spawn.receipt.launchId, {
    key: { engine: "codex", sessionId: project }, artifactPath: path.join(root, `${project}.jsonl`),
    cwd: root, accountId: null, status: "starting", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn",
  });
  const key = `designate-${project}`;
  beginOrchestratorSeatIntent({ project, mandate: "Fixture mandate", clientRequestId: key, mode: "spawn" });
  completeOrchestratorSeatIntent({ project, clientRequestId: key, conversationId, path: null });
}

beforeEach(async () => {
  process.env.LLV_STATE_DIR = path.join(root, `test-${++index}`);
  registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR, "registry.json"));
  setAgentRegistryForTests(registry);
  saveTasksFile({ tasks: [], recentCreates: [] });
  expect(persistProjectAliases([
    { source: atlas, target: atlas, displayName: "Atlas" },
    { source: beacon, target: beacon, displayName: "Beacon" },
  ])).toBe(true);
  designate(atlas, "conversation_atlas");
  designate(beacon, "conversation_beacon");
  startingTasks = loadTasks();
  writeRelayFile(selfFile(), { v: 1, installId: "fixture", label: "Test board", publicUrl: publicAddress, check: null });
  now = Date.parse(stamp);
  clock = spyOn(Date, "now").mockImplementation(() => now);
  claims = 0;
  directives = [];
  completions = [];
  heartbeat = () => {};
  emptyClaim = undefined;
  nextClaim = undefined;
  claimBody = undefined;
  completionRefusal = null;
  send = spyOn(structured, "enqueueStructuredMessage").mockImplementation(async message => {
    message.admissionGuard?.();
    directives.push(message);
    return { ok: true, structured: true, target: message.conversationId ?? null, outcome: "held", operationId: "fixture-operation" };
  });
  const leases = new Map<string, { id: string; acknowledged: boolean }>();
  leaseCalls = [];
  service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/requests/claim") && nextClaim) {
      claimBody = body;
      const request = nextClaim;
      nextClaim = undefined;
      leases.set(request.request_id, { id: request.lease_id, acknowledged: false });
      return { body: { request } };
    }
    if (req.url?.endsWith("/requests/claim") && emptyClaim) return emptyClaim().then(() => ({ status: 204 }));
    const action = req.url?.match(/^\/v1\/requests\/([^/]+)\/(heartbeat|complete)$/);
    if (!action) return { status: 404 };
    const requestId = action[1]!;
    const isHeartbeat = action[2] === "heartbeat";
    if (claimBody !== undefined) {
      const lease = (body as { lease_id: string }).lease_id;
      leaseCalls.push({ path: action[0], lease });
      const active = leases.get(requestId);
      if (!active || active.id !== lease || (!isHeartbeat && !active.acknowledged))
        return { status: 409, body: { error: { code: "lease_lost" } } };
      if (isHeartbeat) active.acknowledged = true;
    }
    if (isHeartbeat) {
      heartbeat();
      return { body: { status: "ok" } };
    }
    const completion = body as ExternalRelayCompletion;
    validateWire("CompletionV2", completion);
    completions.push(completion);
    if (completionRefusal !== null) {
      const status = completionRefusal;
      completionRefusal = null;
      return { status, body: { error: { code: status === 422 ? "invalid_format" : "unsupported_media_type" } } };
    }
    leases.delete(requestId);
    return { body: { status: "accepted", duplicate: false } };
  });
  paired = {
    id: "relay", origin: service.origin, api_base: `${service.origin}/v1`, credential: "x".repeat(43),
    name: "Test relay", description: "", paused: false, pairedAt: stamp,
    owner: { namespace: "telegram", id: String(100 + 1), display_name: "Test owner", handle: null },
    limits: { max_response_bytes: 65536, max_wait_s: 5, max_answer_chars: 4000 },
    features: [feature, "relay_rich_messages"],
    targets: [{ id: sampleRequest.target_id, name: "Test target", answered_by: "install", fallback: "none",
      enabled: true, engine: "codex", model: "test-model", effort: "low", project: atlas, concurrency: 1, hardCapMinutes: 1,
      requesters: { revision: 1, entries: [grant] } }],
  };
  updateRelayStore(store => ({ ...store, relays: [paired] }));
});

afterEach(async () => {
  clock.mockRestore();
  send.mockRestore();
  await service.close();
  registry.close();
  setAgentRegistryForTests(null);
});

afterAll(() => {
  if (originalState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = originalState;
  fs.rmSync(root, { recursive: true, force: true });
});

function nextClaimIds() {
  const sequence = ++claims;
  return { request_id: `request-${sequence}`, lease_id: `lease_${String(sequence).padStart(20, "0")}` };
}

function claim(author = owner, text = "Fix Atlas build output", message = "trigger") {
  return {
    ...sampleRequest, ...nextClaimIds(), claimed_at: stamp,
    chat: { key: chatKey, type: "private" }, features: [contextFeature, feature, "relay_rich_messages"],
    input: {
      ...sampleRequest.input, format: formatGuide, requester: author, respond_to: message,
      conversation: [{ ...sampleRequest.input.conversation[0], id: message, author: { key: author.key, name: "Fixture", self: false }, text }],
    },
    answer: { max_chars: 4000, progress: "none" },
  };
}

async function reply(request: unknown, leaseWorker = false) {
  const result = await runClaimedRequest(paired, request, undefined, { leaseWorker });
  expect(result).toMatchObject({ outcome: "answered" });
  if (result?.outcome !== "answered") throw new Error("fixture expected a reply");
  expect(completions.at(-1)).toEqual(result);
  return result.answer;
}

function button(answer: ExternalRelayAnswer, label: string, author = owner) {
  const { rows, message_id, expires_at } = relayChoiceButtonsSchema.parse(answer.choice_buttons);
  const value = rows.flat().find(button => button.text === label)?.value;
  if (!value) throw new Error("fixture project choice is absent");
  const event = { sender_key: author.key, chat_key: chatKey, message_id, value, expires_at };
  validateWire("RelayButtonChoice", event);
  return event;
}

async function claimThroughRelay<T extends WireClaim>(request: T) {
  validateWire("RequestChat", request.chat);
  if ("button_choice" in request) validateWire("RelayButtonChoice", request.button_choice);
  nextClaim = request;
  const result = await relayCall<{ request: T }>(paired.api_base, "/requests/claim", "POST",
    relayClaimBody(paired), paired.credential, { timeoutMs: 1000 });
  expect(result.status).toBe(200);
  validateWire("Claimed", result.body);
  validateWire("ClaimRequest", claimBody);
  const { features } = claimBody as { features: string[] };
  expect(features).toContain(contextFeature);
  expect(features.includes(feature)).toBe(paired.features?.includes(feature) === true);
  expect(result.body).toEqual({ request });
  return result.body!.request;
}

async function wireReply<T extends WireClaim>(request: T) {
  return reply(await claimThroughRelay(request));
}

function choicePrompt(author: typeof owner, message: string, rich = true) {
  const original = claim(author, "Fix the build output", message);
  const { format, ...input } = original.input;
  const richPrompt = rich && author.is_owner;
  return { ...original, features: richPrompt ? original.features : [contextFeature, feature],
    answer: { max_chars: richPrompt ? 32000 : 4000, progress: "notes" },
    input: { ...input, ...(richPrompt ? { format } : {}), conversation: [{ ...input.conversation[0]!, sent_at: stamp }] } };
}

function choicePress(dm: ReturnType<typeof choicePrompt>, event: ReturnType<typeof button>, rich = true) {
  return { ...dm, ...nextClaimIds(), button_choice: event,
    features: rich ? [contextFeature, feature, "relay_rich_messages"] : [contextFeature, feature],
    answer: { ...dm.answer, max_chars: rich ? 32000 : 4000 },
    input: { ...dm.input, ...(rich ? { format: formatGuide } : {}), owner_instructions: null, documents: [], request_text: null } };
}

const choiceLeases = [[owner, false], [trusted, false], [owner, true], [trusted, true]] as const;
for (const [author, rich] of choiceLeases) test(`${rich ? "Rich and choice" : "Choice-only"} claims round-trip for ${author.key}`, async () => {
  const richFeature = "relay_rich_messages";
  paired = { ...paired, features: rich ? [feature, richFeature] : [feature] };
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const dm = choicePrompt(author, "original-dm", rich);
  const offered = await wireReply(dm);
  expect((claimBody as { features: string[] }).features.includes(richFeature)).toBe(rich);
  expect(offered.choice_buttons?.rows.flat().map(item => item.text)).toEqual(author.is_owner ? ["Atlas", "Beacon"] : ["Atlas"]);
  expect(offered.format).toBe(rich && author.is_owner ? "plain" : undefined);
  expect(newTasks()).toEqual([]);
  expect(send).toHaveBeenCalledTimes(0);

  const event = button(offered, "Atlas", author);
  const press = choicePress(dm, event, rich);
  await reply(await claimThroughRelay(press), !author.is_owner);
  const [task] = newTasks();
  const url = `${publicAddress}/#task=${task!.id}`;
  expect(task).toMatchObject({ project: atlas, status: "assigned" });
  expect(completions.at(-1)).toEqual({
    lease_id: press.lease_id, outcome: "answered", duration_ms: 0,
    answer: { action: "reply", reply_to: null, text: `Task created and submitted to the orchestrator.\n${url}`,
      ...(rich ? { format: "plain" } : {}), buttons: [[{ text: "Open board card", url }]] },
  });
  expect(directives).toMatchObject([{ conversationId: "conversation_atlas", origin: author.is_owner ? asOwner : asRequester }]);
  expect(directives[0]?.text).toContain(task!.id);
  expect(leaseCalls).toEqual([dm, press].flatMap(request => ["heartbeat", "complete"].map(action => ({
    path: `/v1/requests/${request.request_id}/${action}`, lease: request.lease_id,
  }))));

  const done = completions.length;
  expect(await runClaimedRequest(paired, press, undefined, { leaseWorker: false })).toEqual(completions.at(-1) ?? null);
  expect(completions).toHaveLength(done);
  const replay = await reply(await claimThroughRelay({ ...press, ...nextClaimIds() }));
  expect(replay.text).toBe("This project choice was already used.");
  expect(replay.buttons).toEqual(rich ? [] : undefined);
  expect(newTasks()).toEqual([task!]);
  expect(send).toHaveBeenCalledTimes(1);
});

function newTasks() {
  const tasks = loadTasks();
  expect(tasks.filter(task => startingTasks.some(row => row.id === task.id))).toEqual(startingTasks);
  return tasks.filter(task => !startingTasks.some(row => row.id === task.id));
}

function dmFiles(directory: "dm-tasks" | "dm-task-pending") {
  const dir = path.join(process.env.LLV_STATE_DIR!, "external-relay", directory);
  try { return fs.readdirSync(dir).filter(name => name.endsWith(".json")).sort().map(name => path.join(dir, name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

test("an owner gets one assigned card and one owner directive on the inferred project across claim IDs and a process restart", async () => {
  const first = claim(owner, "Fix Beacon build output");
  const duplicates = [{ ...first, request_id: "replay-one" }, { ...first, request_id: "replay-two" }];
  const answers = await Promise.all([first, ...duplicates].map(request =>
    runClaimedRequest(paired, request, undefined, { leaseWorker: false })));
  const tasks = newTasks();
  const [task] = tasks;
  expect(tasks).toHaveLength(1);
  expect(task).toMatchObject({ project: beacon, status: "assigned", text: "Fix Beacon build output\n\nFix Beacon build output" });
  const expectedLink = `${publicAddress}/#task=${task!.id}`;
  for (const result of answers) expect(result).toMatchObject({ outcome: "answered", answer: { buttons: [[{ url: expectedLink }]] } });
  expect(directives).toHaveLength(1);
  expect(directives[0]).toMatchObject({ conversationId: "conversation_beacon", origin: { kind: "operator" },
    policy: "steer-or-queue" });
  expect(directives[0]!.text).toContain(task!.id);
  expect(directives[0]!.text).toContain(first.input.conversation[0]!.text);

  const request = { ...first, request_id: "replay-after-restart" };
  const child = Bun.spawn([process.execPath, "-e", `
    const { paired, request, now, taskState } = await Bun.stdin.json();
    const state = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = taskState;
    const { runClaimedRequest } = await import("./src/lib/externalRelay/runner");
    process.env.LLV_STATE_DIR = state;
    Date.now = () => now;
    const result = await runClaimedRequest(paired, request, undefined, { leaseWorker: false });
    if (result?.outcome !== "answered" || !result.answer.buttons?.length) process.exitCode = 1;
  `], { stdin: new Blob([JSON.stringify({ paired, request, now, taskState })]), stdout: "pipe", stderr: "pipe" });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(`Restarted relay exited with ${exit}\n${stdout}\n${stderr}`);
  expect(completions.at(-1)).toMatchObject({ answer: { buttons: [[{ url: expectedLink }]] } });
  expect(newTasks()).toHaveLength(1);
});

test("a trusted requester's card link belongs to the acknowledged button claim", async () => {
  const dm = choicePrompt(trusted, "trusted-dm");
  const offered = await wireReply(dm);
  const press = choicePress(dm, button(offered, "Atlas", trusted));
  const callsBeforePress = leaseCalls.length;
  const callback = await claimThroughRelay(press);
  expect((claimBody as { features: string[] }).features).toEqual(expect.arrayContaining([contextFeature, feature, "relay_rich_messages"]));
  expect(callback.request_id).not.toBe(dm.request_id);
  expect(callback.lease_id).not.toBe(dm.lease_id);
  expect(await runClaimedRequest(paired, { ...callback, lease_id: dm.lease_id }, undefined, { leaseWorker: false })).toBeNull();
  expect(leaseCalls.slice(callsBeforePress)).toEqual([{ path: `/v1/requests/${press.request_id}/heartbeat`, lease: dm.lease_id }]);
  expect(completions).toHaveLength(1);
  expect(newTasks()).toEqual([]);
  expect(directives).toEqual([]);

  const answer = await reply(callback, true);
  const [card] = newTasks();
  expect(answer).toMatchObject({ reply_to: null, buttons: [[{ url: `${publicAddress}/#task=${card!.id}` }]] });
  expect(completions.slice(1)).toEqual([{ lease_id: callback.lease_id, outcome: "answered", duration_ms: 0, answer }]);
  expect(leaseCalls.slice(callsBeforePress)).toEqual([
    { path: `/v1/requests/${press.request_id}/heartbeat`, lease: dm.lease_id },
    { path: `/v1/requests/${press.request_id}/heartbeat`, lease: press.lease_id },
    { path: `/v1/requests/${press.request_id}/complete`, lease: press.lease_id },
  ]);
  const repeatedDm = await reply(await claimThroughRelay({ ...dm, ...nextClaimIds() }));
  expect(repeatedDm.text).toBe("This project choice is unavailable. Resend the task request.");
  expect(repeatedDm.buttons).toBeUndefined();
  expect(newTasks()).toEqual([card!]);
  expect(directives).toMatchObject([{ conversationId: "conversation_atlas", origin: asRequester }]);
});

test("a requester without a project cannot create a card or obtain owner choices", async () => {
  const { addTrustedRequester } = await import("./trustedRequesterStore");
  const target = { ...paired.targets[0]!, project: null, requesters: undefined };
  updateRelayStore(store => ({ ...store, relays: [{ ...paired, targets: [target] }] }));
  await addTrustedRequester(paired.id, target.id, 0, grant, { surface: "board", approvedBy: "operator" });
  paired = relayStore.readRelayStore().relays[0]!;
  for (const [index, text] of ["Fix Atlas build output", "/task Fix build output"].entries()) {
    const answer = await reply(claim(trusted, text, `message-${index}`));
    expect(answer.text).toBe("This chat cannot create that board task.");
    expect(answer.buttons).toEqual([]);
  }
  expect(newTasks()).toEqual([]);
  expect(directives).toEqual([]);
});

test("a live trusted requester reaches only the granted project, and never as the owner", async () => {
  const denied = await reply(claim(trusted, "Fix Beacon build output", "outside"));
  expect(denied.buttons).toEqual([]);
  expect(newTasks()).toEqual([]);
  const allowed = await reply(claim(trusted));
  expect(allowed.buttons?.[0]?.[0]?.url).toContain("#task=");
  expect(newTasks()).toMatchObject([{ project: atlas, status: "assigned" }]);
  expect(directives).toMatchObject([{ conversationId: "conversation_atlas", origin: asRequester }]);
  expect(directives[0]!.text).not.toMatch(/^(?:Owner request|Request of the installation's owner)/u);
});

const refusedOnce = async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }) as const;
/** Whether the seat can record the words of what was sent as the operator's. */
function operatorSaid({ conversationId, text, clientMessageId, origin }: StructuredMessageRequest, quote: string): boolean {
  const recipient = conversationId as `conversation_${string}`;
  const delivery = registry.holdDelivery(recipient, text, clientMessageId!, "text", [], null, { operationId: `op-${clientMessageId}`, origin });
  registry.recordDeliveryOutcome(delivery.id, "delivered");
  try { return findQuotedMessage(registry.recentTerminalDeliveryOwners(recipient), quote).clientMessageId === clientMessageId; }
  catch (error) { if (error instanceof ChatDecisionRefusal) return false; throw error; }
}
async function recover() {
  const recovery = new DmTaskDeliveryRecovery(() => true);
  try { await recovery.run(); } finally { await recovery.close(); }
}
/** Another pairing with another owner: the installation has no proved owner any more, and this one keeps one project. */
const ownerTierGone = () => updateRelayStore(store => ({ ...store, relays: [
  { ...paired, targets: [{ ...paired.targets[0]!, requesters: { revision: 2, entries: [{ id: "paired", kind: "paired-owner" as const, project: atlas, label: "Paired owner", addedAt: stamp, source: "board" as const }] } }] },
  { ...paired, id: "other-relay", owner: { ...paired.owner, id: String(200 + 1) }, targets: [] }] }));

for (const [name, author, recovered] of [["the owner", owner, false], ["the owner", owner, true], ["a requester", trusted, false], ["a requester", trusted, true]] as const) {
  test(`words of ${name} ${recovered ? "sent by recovery" : "sent at once"} are the operator's only when the owner wrote them`, async () => {
    if (recovered) send.mockImplementationOnce(refusedOnce).mockImplementationOnce(refusedOnce);
    await reply(claim(author));
    if (recovered) { expect(directives).toEqual([]); await recover(); }
    expect(directives).toMatchObject([{ origin: author.is_owner ? asOwner : asRequester }]);
    expect(operatorSaid(directives[0]!, "Fix Atlas build output")).toBe(author.is_owner);
  });
}

test("a paired owner whose owner tier is gone is sent as a requester, also when it goes just before admission", async () => {
  send.mockImplementationOnce(async message => {
    ownerTierGone();
    expect(() => message.admissionGuard?.()).toThrow();
    return await refusedOnce();
  });
  await reply(claim(owner));
  expect(directives).toMatchObject([{ origin: asRequester }]);
  expect(operatorSaid(directives[0]!, "Fix Atlas build output")).toBe(false);
});

test("a request an earlier release already handed to a seat is not sent again in the new form", async () => {
  let first: StructuredMessageRequest | undefined;
  send.mockImplementationOnce(async message => { first = message; return await refusedOnce(); }).mockImplementationOnce(refusedOnce);
  await reply(claim(trusted));
  const old = `${UNPROVED_RELAY_TASK_HEADER}${newTasks()[0]!.id}.\n\nRequest: "Fix Atlas build output"`;
  registry.holdDelivery("conversation_atlas", old, first!.clientMessageId!, "text", [], null, { operationId: "op-earlier", origin: asOwner });
  await recover();
  expect(dmFiles("dm-task-pending")).toEqual([]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(directives).toEqual([]);
});

test("seat delivery retries a temporary refusal with one durable directive identity", async () => {
  let initial: StructuredMessageRequest | undefined;
  send.mockImplementationOnce(async message => {
    initial = message;
    return { ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" };
  });
  const original = claim();
  const pending = await reply(original);
  expect(pending.text).toContain("submitted");
  expect(newTasks()).toHaveLength(1);
  if (!initial) throw new Error("Expected the first directive delivery attempt");
  const completed = await reply({ ...original, request_id: "duplicate-after-delivery" });
  expect(completed.text).toContain("submitted");
  expect(newTasks()).toHaveLength(1);
  expect(directives).toHaveLength(1);
  expect(directives[0]?.clientMessageId).toBe(initial.clientMessageId);
  expect(directives[0]?.text).toBe(initial.text);
});

test("a receipt-only replay requires durable intent and can recover after a post-commit receipt failure", async () => {
  const original = claim(owner, "Fix Atlas build output", "receipt-only-replay");
  const rename = fs.renameSync;
  const write = spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (path.basename(path.dirname(String(destination))) === "dm-task-pending") throw new Error("Fixture outbox refusal");
    return rename(source, destination);
  });
  try {
    for (const request_id of [original.request_id, "outbox-still-unavailable"]) {
      expect(await runClaimedRequest(paired, { ...original, request_id }, undefined, { leaseWorker: false }))
        .toMatchObject({ outcome: "failed" });
      const [receipt] = dmFiles("dm-tasks");
      expect(JSON.parse(fs.readFileSync(receipt!, "utf8"))).toMatchObject({ phase: "creating" });
      expect(dmFiles("dm-task-pending")).toEqual([]);
      expect(newTasks()).toEqual([]);
      expect(directives).toEqual([]);
    }
    write.mockImplementation((source, destination) => {
      if (path.basename(path.dirname(String(destination))) === "dm-tasks"
        && JSON.parse(fs.readFileSync(source, "utf8")).phase === "created") throw new Error("Fixture receipt refusal after commit");
      return rename(source, destination);
    });
    expect(await runClaimedRequest(paired, { ...original, request_id: "commit-without-receipt-update" }, undefined, { leaseWorker: false }))
      .toMatchObject({ outcome: "failed" });
    expect(newTasks()).toMatchObject([{ project: atlas, status: "assigned" }]);
    const [pending] = dmFiles("dm-task-pending");
    expect(JSON.parse(fs.readFileSync(pending!, "utf8"))).toMatchObject({ receipt: { phase: "creating" } });
    expect(directives).toEqual([]);
  } finally { write.mockRestore(); }

  const recovery = new DmTaskDeliveryRecovery(() => true);
  try {
    await recovery.run();
    await recovery.run();
    expect(newTasks()).toHaveLength(1);
    expect(directives).toHaveLength(1);
    expect(directives[0]?.text).toContain(newTasks()[0]!.id);
    expect(dmFiles("dm-task-pending")).toEqual([]);
  } finally { await recovery.close(); }
});

test("the bounded worker retires four refused board writes and delivers the fifth intent once", async () => {
  const messages = ["attempt-one", "attempt-two", "attempt-three", "attempt-four", "attempt-five"]
    .map(message => ({ message, hash: createHash("sha256").update(JSON.stringify([paired.id, sampleRequest.target_id, chatKey, message])).digest("hex") }))
    .sort((a, b) => a.hash.localeCompare(b.hash));
  const refuseBoard = spyOn(taskStore, "mutateTasksFile").mockImplementation(() => { throw new Error("Fixture board refusal"); });
  try {
    for (const { message } of messages.slice(0, 4)) {
      const request = claim(owner, "Fix Atlas build output", message);
      expect(await runClaimedRequest(paired, request, undefined, { leaseWorker: false })).toMatchObject({ outcome: "failed" });
    }
    expect(refuseBoard).toHaveBeenCalledTimes(4);
    expect(newTasks()).toEqual([]);
    expect(directives).toEqual([]);
  } finally { refuseBoard.mockRestore(); }

  const [eligible] = messages.slice(4);
  send.mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }))
    .mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }));
  expect((await reply(claim(owner, "Fix Beacon build output", eligible!.message))).text).toContain("unconfirmed");
  const cards = newTasks();
  expect(cards).toMatchObject([{ project: beacon, status: "assigned" }]);
  expect(dmFiles("dm-task-pending").map(file => path.basename(file, ".json"))).toEqual(messages.map(row => row.hash));
  expect(directives).toEqual([]);

  const recovery = new DmTaskDeliveryRecovery(() => true);
  try {
    await recovery.run();
    expect(dmFiles("dm-task-pending")).toHaveLength(1);
    await recovery.run();
    expect(dmFiles("dm-task-pending")).toEqual([]);
    await recovery.run();
    expect(newTasks()).toEqual(cards);
    expect(directives).toHaveLength(1);
    expect(directives[0]).toMatchObject({ conversationId: "conversation_beacon" });
    expect(directives[0]?.text).toContain(cards[0]!.id);
  } finally { await recovery.close(); }
});

test("pending owner delivery recovers after restart without Telegram replay and rechecks live authorization", async () => {
  let first: StructuredMessageRequest | undefined;
  send.mockImplementation(async message => {
    first ??= message;
    return { ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" };
  });
  send.mockImplementationOnce(async message => {
    first = message;
    return { ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" };
  }).mockImplementationOnce(async message => {
    first = message;
    return { ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" };
  });
  const incoming = claim(trusted, "Fix Atlas build output", "durable-pending");
  expect((await reply(incoming)).text).toContain("unconfirmed");
  expect(newTasks()).toHaveLength(1);
  expect(directives).toEqual([]);

  // Model interruption after the board commit and receipt write, while the
  // outbox still contains the pre-commit creating phase.
  const receiptDirectory = path.join(process.env.LLV_STATE_DIR!, "external-relay", "dm-tasks");
  const receiptFile = fs.readdirSync(receiptDirectory).map(name => path.join(receiptDirectory, name))
    .find(file => JSON.parse(fs.readFileSync(file, "utf8")).phase === "created");
  if (!receiptFile) throw new Error("Expected a durable task receipt");
  const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
  fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, phase: "creating" }));
  const pendingFile = path.join(process.env.LLV_STATE_DIR!, "external-relay", "dm-task-pending", path.basename(receiptFile));
  const pending = JSON.parse(fs.readFileSync(pendingFile, "utf8"));
  fs.writeFileSync(pendingFile, JSON.stringify({ ...pending, receipt: { ...pending.receipt, phase: "creating" } }));
  // This test module captured the shared task-store path before beforeEach
  // selects its per-case relay state; mirror the persisted snapshot into the
  // child process's isolated state root for restart recovery.
  saveTasksFile(loadTasksFile(), path.join(process.env.LLV_STATE_DIR!, "tasks.json"));

  updateRelayStore(store => ({ ...store, relays: [{ ...paired,
    targets: [{ ...paired.targets[0]!, requesters: { revision: 2, entries: [] } }],
  }] }));
  const recoveryOutput = path.join(root, `recovery-${index}.jsonl`);
  const recoverInNewProcess = async () => {
    const child = Bun.spawn([process.execPath, "-e", `
      const { state, output } = await Bun.stdin.json();
      process.env.LLV_STATE_DIR = state;
      const { AgentRegistry, setAgentRegistryForTests } = await import("./src/lib/agent/registry");
      setAgentRegistryForTests(new AgentRegistry(state + "/registry.json"));
      const { DmTaskDeliveryRecovery } = await import("./src/lib/externalRelay/dmTask");
      const recovery = new DmTaskDeliveryRecovery(() => true);
      try {
        await recovery.run(async (project, key, text, allowed, origin) => {
          if (!allowed()) return false;
          await Bun.write(output, JSON.stringify({ project, key, text, origin }) + "\\n");
          return true;
        });
      } finally { await recovery.close(); }
    `], { stdin: new Blob([JSON.stringify({ state: process.env.LLV_STATE_DIR, output: recoveryOutput })]), stdout: "pipe", stderr: "pipe" });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (exit !== 0) throw new Error(`Recovery process exited with ${exit}\n${stdout}\n${stderr}`);
  };
  await recoverInNewProcess();
  expect(fs.existsSync(recoveryOutput)).toBe(false);

  updateRelayStore(store => ({ ...store, relays: [paired] }));
  await recoverInNewProcess();
  const recovered = fs.readFileSync(recoveryOutput, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(recovered).toHaveLength(1);
  expect(recovered[0]).toMatchObject({ project: atlas, key: first?.clientMessageId, text: first?.text, origin: asRequester });
  expect(newTasks()).toHaveLength(1);
  await recoverInNewProcess();
  expect(fs.readFileSync(recoveryOutput, "utf8").trim().split("\n")).toHaveLength(1);
});

test("committed delivery resumes after choice expiry with its original directive identity", async () => {
  let originalDirective: StructuredMessageRequest | undefined;
  send.mockImplementationOnce(async message => {
    originalDirective = message;
    return { ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" };
  }).mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }));
  const original = claim(owner, "Fix the build output", "expired-delivery");
  const offered = await reply(original);
  const selection = button(offered, "Atlas");
  const selected = await reply({ ...original, request_id: "select-atlas", button_choice: selection });
  expect(selected.text).toContain("unconfirmed");
  expect(newTasks()).toMatchObject([{ project: atlas }]);
  expect(directives).toEqual([]);
  if (!originalDirective) throw new Error("Expected the refused directive to be recorded");
  now = Date.parse(selection.expires_at);
  const retried = await reply({ ...original, request_id: "retry-after-expiry", button_choice: selection });
  expect(retried.text).toBe("This project choice expired. Resend the task request.");
  expect(directives).toEqual([]);
  const recovery = new DmTaskDeliveryRecovery(() => true);
  try { await recovery.run(); }
  finally { await recovery.close(); }
  expect(newTasks()).toHaveLength(1);
  expect(directives).toHaveLength(1);
  expect(directives[0]?.clientMessageId).toBe(originalDirective.clientMessageId);
  expect(directives[0]?.text).toBe(originalDirective.text);
});

test("the outbox reconciles a committed card while expired and foreign callbacks leave it untouched", async () => {
  send.mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }))
    .mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }));
  const original = claim(owner, "Fix the build output", "commit-before-receipt");
  const offered = await reply(original);
  const selection = button(offered, "Atlas");
  const chosen = { ...original, request_id: "create-then-interrupt", button_choice: selection };
  expect((await reply(chosen)).text).toContain("unconfirmed");
  expect(newTasks()).toHaveLength(1);

  const receipts = path.join(process.env.LLV_STATE_DIR!, "external-relay", "dm-tasks");
  const receiptFile = fs.readdirSync(receipts).map(name => path.join(receipts, name)).find(file => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")).phase === "created"; } catch { return false; }
  });
  if (!receiptFile) throw new Error("Expected the committed task receipt");
  const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
  fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, phase: "creating" }));
  now = Date.parse(selection.expires_at);
  expect((await reply({ ...chosen, request_id: "expired-replay" })).text).toContain("expired");
  expect((await reply({ ...chosen, request_id: "foreign-keyboard", button_choice: { ...selection, message_id: "foreign" } })).text)
    .toBe("This project choice does not match this request.");
  expect(JSON.parse(fs.readFileSync(receiptFile, "utf8")).phase).toBe("creating");
  expect(newTasks()).toHaveLength(1);
  expect(directives).toEqual([]);
  const recovery = new DmTaskDeliveryRecovery(() => true);
  try { await recovery.run(); }
  finally { await recovery.close(); }
  expect(directives).toHaveLength(1);
  expect(JSON.parse(fs.readFileSync(receiptFile, "utf8")).phase).toBe("submitted");
});

test("a claimed private task consumes live authorization after the heartbeat, with no access for a guest or anonymous author", async () => {
  for (const author of [guest, { ...trusted, is_anonymous_admin: true }]) {
    const answer = await reply(await claimThroughRelay(claim(author, "Fix the build output", author.key)));
    expect(answer.text).toBe("This chat cannot create that board task.");
    expect(answer.buttons).toEqual([]);
    expect(answer.choice_buttons).toBeUndefined();
  }
  heartbeat = () => updateRelayStore(store => ({ ...store, relays: [{ ...paired,
    targets: [{ ...paired.targets[0]!, requesters: { revision: 2, entries: [] } }],
  }] }));
  const revoked = await wireReply(claim(trusted, "Fix Atlas build output", "revoked"));
  expect(revoked.buttons).toEqual([]);
  expect(revoked.choice_buttons).toBeUndefined();
  expect(newTasks()).toEqual([]);
  expect(directives).toEqual([]);
  expect(dmFiles("dm-tasks")).toEqual([]);
  expect(send).toHaveBeenCalledTimes(0);
});

test("ambiguity offers project choices and spends only a matching sender, chat, message, value and expiry", async () => {
  const original = claim(owner, "Fix the build output");
  const offered = await wireReply(original);
  expect(offered.choice_buttons?.rows.map(row => row[0]?.text)).toEqual(["Atlas", "Beacon"]);
  const choice = button(offered, "Beacon");
  expect(newTasks()).toEqual([]);
  const request = (event = choice) => ({ ...original, ...nextClaimIds(), button_choice: event });
  const foreignSender = { ...claim(trusted, original.input.conversation[0]!.text), button_choice: { ...choice, sender_key: trusted.key } };
  const foreignChat = { ...request({ ...choice, chat_key: secondChat }), chat: { key: secondChat, type: "private" } };
  for (const wrong of [foreignSender, foreignChat, request({ ...choice, message_id: "another-message" }),
    request({ ...choice, value: "wrong".repeat(8) }), request({ ...choice, expires_at: stamp })]) {
    expect((await reply(await claimThroughRelay(wrong))).text).toBe("This project choice does not match this request.");
    expect(newTasks()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(0);
  }
  expect((await wireReply(request())).buttons?.[0]?.[0]?.url).toContain("#task=");
  expect((await wireReply(request())).text).toBe("This project choice was already used.");
  expect((await wireReply(request(button(offered, "Atlas")))).text).toBe("This project choice was already used.");
  expect(newTasks()).toMatchObject([{ project: beacon }]);
  expect(directives).toHaveLength(1);
});

/** Holds a completed scan in memory the way the Viewer does, with no scan started. */
async function withRetainedCatalog<T>(projectCatalog: { project: string; displayName?: string; projectRoot?: string }[], run: () => Promise<T>): Promise<T> {
  const holder = globalThis as typeof globalThis & { __llvFilesRouteScans?: Map<string, unknown> };
  const scans = holder.__llvFilesRouteScans ??= new Map();
  const previous = scans.get("");
  scans.set("", { snapshot: { files: [], projectCatalog } });
  try { return await run(); }
  finally { if (previous === undefined) scans.delete(""); else scans.set("", previous); }
}
const buttonLabels = (answer: ExternalRelayAnswer) => answer.choice_buttons?.rows.flat().map(item => item.text) ?? [];

test("project buttons carry names from every source and never a key", async () => {
  const key = (digit: string, kind = "repo") => `${kind}-${digit.repeat(32)}`;
  const chosen = key("1"), scanned = key("2"), remote = key("3"), folder = key("4", "dir"), nameless = key("5"), alsoNameless = key("6");
  const pierWork = key("7", "dir"), quayWork = key("8", "dir"), service = legatusProjectKey("fixture-install");
  const seats = [chosen, scanned, remote, folder, nameless, alsoNameless, pierWork, quayWork, service];
  seats.forEach((project, index) => designate(project, `conversation_named_${index}`));
  startingTasks = loadTasks();
  await setProjectPresentation(chosen, { name: "Harbor Board" }, "operator");
  recordProjectRemote({ project: remote, canonicalRemote: "github.com/example/lantern-shop" });
  // The scanner names a project it cannot name after its key.
  const catalog = [
    { project: chosen, displayName: "harbor" }, { project: scanned, displayName: "Quarry Notes" }, { project: remote, displayName: remote },
    { project: folder, displayName: folder, projectRoot: "/srv/drafts/tide-tables" }, { project: nameless, displayName: nameless },
    { project: pierWork, displayName: "work", projectRoot: "/srv/pier/work" }, { project: quayWork, displayName: "work", projectRoot: "/srv/quay/work" },
  ];
  await withRetainedCatalog(catalog, async () => {
    const original = claim(owner, "Fix the build output", "named-buttons");
    const offered = await wireReply(original);
    const labels = buttonLabels(offered);
    expect(labels.filter(label => isOpaqueProjectKey(label) || /(repo|dir)-[0-9a-f]{4}|legatus:/iu.test(label))).toEqual([]);
    expect([...labels].sort()).toEqual(["Atlas", "Beacon", "Harbor Board", "Legatus", "lantern-shop", "Quarry Notes", "Unnamed project",
      "Unnamed project (2)", "tide-tables", "work · pier", "work · quay"].sort());
    // The button still selects the project its value names.
    await wireReply({ ...original, ...nextClaimIds(), button_choice: button(offered, "work · quay") });
    expect(newTasks()).toMatchObject([{ project: quayWork }]);
  });
});

test("just after a start, with no scan in memory, buttons are named from the stored sources in the operator's language", async () => {
  const remote = `repo-${"3".repeat(32)}`, nameless = `repo-${"5".repeat(32)}`;
  designate(remote, "conversation_remote"); designate(nameless, "conversation_nameless");
  startingTasks = loadTasks();
  recordProjectRemote({ project: remote, canonicalRemote: "github.com/example/lantern-shop" });
  expect(updateOperatorSettings({ locale: "uk" })).not.toBeNull();
  const offered = await wireReply(claim(owner, "Fix the build output", "cold-buttons"));
  expect(buttonLabels(offered).sort()).toEqual(["Atlas", "Beacon", "lantern-shop", "Проєкт без назви"]);
});

test("a retained scan never changes which project a message selects", async () => {
  // The scan calls Beacon "Atlas" and a third seat "Quarry": neither spelling joins the vocabulary.
  const quarry = `repo-${"2".repeat(32)}`;
  designate(quarry, "conversation_quarry");
  startingTasks = loadTasks();
  const catalog = [{ project: beacon, displayName: "Atlas" }, { project: quarry, displayName: "Quarry", projectRoot: "/srv/quarry" }];
  const outcomes = async (round: string) => {
    const rows: unknown[] = [];
    for (const [index, text] of ["Fix Atlas build output", "Fix Beacon build output", "Fix Quarry build output", "Fix the legatus build output"].entries()) {
      const before = new Set(loadTasks().map(task => task.id));
      const answer = await wireReply(claim(owner, text, `${round}-${index}`));
      rows.push([loadTasks().filter(task => !before.has(task.id)).map(task => task.project), answer.choice_buttons?.rows.length ?? 0]);
    }
    return rows;
  };
  const cold = await outcomes("cold");
  expect(cold).toEqual([[[atlas], 0], [[beacon], 0], [[], 3], [[], 3]]);
  expect(await withRetainedCatalog(catalog, () => outcomes("warm"))).toEqual(cold);
});

test("overlapping presses choose one project and dispatch one owner request", async () => {
  const original = claim(owner, "Fix the build output", "concurrent-presses");
  const offered = await wireReply(original);
  const atlasPress = { ...original, ...nextClaimIds(), button_choice: button(offered, "Atlas") };
  const beaconPress = { ...original, ...nextClaimIds(), button_choice: button(offered, "Beacon") };
  const firstAtSeat = Promise.withResolvers<void>();
  const releaseSeat = Promise.withResolvers<void>();
  const secondHeartbeat = Promise.withResolvers<void>();
  send.mockImplementationOnce(async message => {
    message.admissionGuard?.();
    directives.push(message);
    firstAtSeat.resolve();
    await releaseSeat.promise;
    return { ok: true, structured: true, target: message.conversationId ?? null, outcome: "held", operationId: "fixture-operation" };
  });
  const first = runClaimedRequest(paired, await claimThroughRelay(atlasPress), undefined, { leaseWorker: false });
  try {
    await Promise.race([firstAtSeat.promise, first.then(() => { throw new Error("The first press did not reach the seat"); })]);
    heartbeat = () => secondHeartbeat.resolve();
    const second = runClaimedRequest(paired, await claimThroughRelay(beaconPress), undefined, { leaseWorker: false });
    await Promise.race([secondHeartbeat.promise, second.then(() => { throw new Error("The second press did not acknowledge its lease"); })]);
    expect(newTasks()).toMatchObject([{ project: atlas, status: "assigned" }]);
    expect(send).toHaveBeenCalledTimes(1);
    releaseSeat.resolve();
    expect(await first).toMatchObject({ outcome: "answered", answer: { text: expect.stringContaining("#task=") } });
    expect(await second).toMatchObject({ outcome: "answered", answer: { text: "This project choice was already used." } });
    expect(newTasks()).toMatchObject([{ project: atlas }]);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { releaseSeat.resolve(); }
});

test("an expired or revoked choice leaves the board and seat untouched", async () => {
  const ownerClaim = choicePrompt(owner, "stale");
  const stale = button(await wireReply(ownerClaim), "Atlas");
  now = Date.parse(stale.expires_at);
  expect((await wireReply(choicePress(ownerClaim, stale))).text).toContain("expired");
  const trustedClaim = choicePrompt(trusted, "revoke");
  const live = button(await wireReply(trustedClaim), "Atlas", trusted);
  updateRelayStore(store => ({ ...store, relays: [{ ...paired,
    targets: [{ ...paired.targets[0]!, requesters: { revision: 2, entries: [] } }],
  }] }));
  expect((await wireReply(choicePress(trustedClaim, live))).text)
    .toBe("This chat cannot create that board task.");
  expect(newTasks()).toEqual([]);
  expect(directives).toEqual([]);
  expect(dmFiles("dm-task-pending")).toEqual([]);
  expect(send).toHaveBeenCalledTimes(0);
});

for (const change of ["expiry", "grant", "capability"] as const) test(`a choice rechecks ${change} at board admission`, async () => {
  const original = choicePrompt(trusted, "admission-dm");
  const selection = button(await wireReply(original), "Atlas", trusted);
  if (change === "expiry") now = Date.parse(selection.expires_at) - 1000;
  const mutate = taskStore.mutateTasksFile;
  const barrier = spyOn(taskStore, "mutateTasksFile").mockImplementationOnce(run => {
    if (change === "expiry") now = Date.parse(selection.expires_at);
    if (change === "grant") updateRelayStore(store => ({ ...store, relays: [{ ...paired,
      targets: [{ ...paired.targets[0]!, requesters: { revision: 2, entries: [] } }],
    }] }));
    if (change === "capability") updateRelayStore(store => ({ ...store, relays: [{ ...paired, features: [] }] }));
    return mutate(run);
  });
  try {
    const refused = await wireReply(choicePress(original, selection));
    expect(refused.text).toBe(change === "expiry" ? "This project choice expired. Resend the task request."
      : "This chat cannot create that board task.");
    expect(refused.choice_buttons).toBeUndefined();
    expect(barrier).toHaveBeenCalledTimes(1);
    expect(newTasks()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(0);
    if (change === "expiry") {
      const replay = await wireReply({ ...original, ...nextClaimIds() });
      expect(replay.text).toContain("unavailable");
      expect(barrier).toHaveBeenCalledTimes(1);
    }
  } finally { barrier.mockRestore(); }
});

for (const remainingMs of [1, 0]) test(`final choice authorization finishes ${remainingMs} ms before expiry`, async () => {
  const dm = choicePrompt(trusted, "expiry-dm");
  const selection = button(await wireReply(dm), "Atlas", trusted);
  const expiry = Date.parse(selection.expires_at);
  now = expiry - 1;
  const mutate = taskStore.mutateTasksFile;
  const read = relayStore.readRelayStore;
  let finalRead = false;
  const barrier = spyOn(taskStore, "mutateTasksFile").mockImplementationOnce((run, file) =>
    mutate(state => {
      const access = spyOn(relayStore, "readRelayStore").mockImplementationOnce(read).mockImplementationOnce(() => {
        const current = read();
        now = expiry - remainingMs;
        finalRead = true;
        return current;
      });
      try { return run(state); }
      finally { access.mockRestore(); }
    }, file));
  try {
    const answer = await wireReply(choicePress(dm, selection));
    expect(finalRead).toBe(true);
    if (remainingMs) {
      expect(newTasks()).toMatchObject([{ project: atlas, status: "assigned" }]);
      expect(answer.buttons?.[0]?.[0]?.url).toBe(`${publicAddress}/#task=${newTasks()[0]!.id}`);
      expect(directives).toHaveLength(1);
    } else {
      expect(answer.text).toBe("This project choice expired. Resend the task request.");
      expect(newTasks()).toEqual([]);
      expect(send).toHaveBeenCalledTimes(0);
    }
  } finally { barrier.mockRestore(); }
});

test("a foreign callback has no pending-delivery recovery effects; independent recovery still delivers", async () => {
  send.mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }))
    .mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }));
  const original = claim(owner, "Fix Atlas build output", "callback-pending-delivery");
  expect((await reply(original)).text).toContain("unconfirmed");
  expect(newTasks()).toHaveLength(1);
  expect(directives).toEqual([]);

  const invalid = { sender_key: owner.key, chat_key: chatKey, message_id: "foreign-keyboard",
    value: "v".repeat(32), expires_at: new Date(now + 60_000).toISOString() };
  expect((await reply({ ...original, request_id: "foreign-press", button_choice: invalid })).buttons).toEqual([]);
  expect(directives).toEqual([]);

  const recovery = new DmTaskDeliveryRecovery(() => true);
  try { await recovery.run(); }
  finally { await recovery.close(); }
  expect(directives).toHaveLength(1);
  expect(directives[0]?.text).toContain(newTasks()[0]!.id);
});

test("an accepted DM retries on the release poller cadence while claims stay empty", async () => {
  send.mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }))
    .mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Fixture refusal" }));
  expect((await reply(claim(owner, "Fix Atlas build output", "idle-recovery-seed"))).text).toContain("unconfirmed");
  const [card] = newTasks();
  expect(card).toMatchObject({ project: atlas, status: "assigned" });
  expect(completions).toHaveLength(1);
  expect(dmFiles("dm-task-pending")).toHaveLength(1);
  expect(directives).toEqual([]);

  let claimCount = 0;
  const emptyPolls = Promise.withResolvers<void>();
  const stopClaiming = Promise.withResolvers<void>();
  emptyClaim = async () => {
    if (++claimCount === 3) emptyPolls.resolve();
    if (claimCount >= 3) await stopClaiming.promise;
  };
  // The startup pass leaves the original directive pending for the next
  // tick. Drive the registered timer directly with a frozen clock.
  send.mockImplementationOnce(async () => ({ ok: false, structured: true, status: 503, outcome: "failed", error: "Startup refusal" }));
  const timer = spyOn(globalThis, "setInterval");
  const recovery = spyOn(DmTaskDeliveryRecovery.prototype, "run");
  try {
    ensureExternalRelayPollers();
    const retry = timer.mock.calls.find(([, delay]) => delay === 60_000)?.[0];
    if (typeof retry !== "function") throw new Error("Expected a relay recovery timer");
    expect(recovery).toHaveBeenCalledTimes(1);
    await recovery.mock.results[0]!.value;
    await emptyPolls.promise;
    expect(send).toHaveBeenCalledTimes(3);
    expect(directives).toEqual([]);
    now += 60_000;
    retry();
    expect(recovery).toHaveBeenCalledTimes(2);
    await recovery.mock.results[1]!.value;
    expect(directives).toHaveLength(1);
    expect(directives[0]?.clientMessageId).toBe(send.mock.calls[0]![0].clientMessageId);
    expect(directives[0]?.text).toContain(card!.id);
    expect(dmFiles("dm-task-pending")).toEqual([]);
    retry();
    await recovery.mock.results[2]!.value;
    expect(directives).toHaveLength(1);
    expect(completions).toHaveLength(1);
  } finally {
    stopExternalRelayPollers();
    stopClaiming.resolve();
    recovery.mockRestore();
    timer.mockRestore();
  }
});

test("an explicit Ukrainian task directive creates one project card and owner directive", async () => {
  const explicit = claim(owner, "Постав задачу для Atlas: онови документацію", "uk-task");
  expect(dmTaskTrigger(requestSchema.parse(explicit))?.text).toBe("Постав задачу для Atlas: онови документацію");
  const explicitAnswer = await reply(explicit);
  expect(explicitAnswer.buttons?.[0]?.[0]?.url).toContain("#task=");
  expect(newTasks()).toMatchObject([{ project: atlas }]);
  expect(directives).toHaveLength(1);
});

test("polite explicit task wording enters the claim handler while status requests remain ordinary relay input", async () => {
  const status = claim(owner, "Update us on Atlas", "status-question");
  const explicit = claim(owner, "Could you create a task for Atlas to fix the build?", "polite-task");
  const investigate = claim(owner, "Investigate the failing Atlas build", "investigate");
  expect(dmTaskTrigger(requestSchema.parse(status))).toBeNull();
  expect(dmTaskTrigger(requestSchema.parse(claim(owner, "Перевір статус задачі в Atlas", "uk-status")))).toBeNull();
  expect(dmTaskTrigger(requestSchema.parse(claim(owner, "Проверь статус задачи в Atlas", "ru-status")))).toBeNull();
  expect(dmTaskTrigger(requestSchema.parse(investigate))?.text)
    .toBe("Investigate the failing Atlas build");
  expect(dmTaskTrigger(requestSchema.parse(explicit))?.text).toBe("Could you create a task for Atlas to fix the build?");
  const result = await reply(explicit);
  expect(result.buttons?.[0]?.[0]?.url).toContain("#task=");
  expect(newTasks()).toMatchObject([{ project: atlas, status: "assigned" }]);
  expect(directives).toHaveLength(1);
  const investigation = await reply(investigate);
  expect(investigation.buttons?.[0]?.[0]?.url).toContain("#task=");
  expect(newTasks()).toHaveLength(2);
  expect(directives).toHaveLength(2);
});

test("a task-list request uses ordinary relay routing and explicit card creation still works", async () => {
  const list = claim(owner, "Create a task list for Atlas so I can see what is already open.", "list-open");
  const select = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "exhausted", resetsAt: null });
  try {
    expect(await runClaimedRequest(paired, list, undefined, { leaseWorker: false }))
      .toMatchObject({ outcome: "declined", reason: "no_capacity" });
    expect(select).toHaveBeenCalledTimes(1);
    expect(completions.at(-1)).toMatchObject({ outcome: "declined", reason: "no_capacity" });
    expect(newTasks()).toEqual([]);
    expect(directives).toEqual([]);
  } finally { select.mockRestore(); }
  for (const text of ["Add a task list for Atlas", "File an issue summary for Atlas", "Створи список задач Atlas"]) {
    expect(dmTaskTrigger(requestSchema.parse(claim(owner, text)))).toBeNull();
  }
  const answer = await reply(claim(owner, "Create a task for Atlas to fix the build", "explicit-create"));
  expect(answer.text).toContain("#task=");
  expect(newTasks()).toMatchObject([{ project: atlas, status: "assigned" }]);
  expect(directives).toHaveLength(1);
});

for (const refusal of [null, 415, 422] as const) test(`the card URL survives tight limits${refusal ? ` after HTTP ${refusal}` : " without URL buttons"}`, async () => {
  const request = claim(owner, "Fix Atlas build output", `tight-url-${refusal}`);
  request.answer.max_chars = 75;
  request.input.format = { ...request.input.format!, formats: { ...request.input.format!.formats, plain: 75 },
    buttons: { ...request.input.format!.buttons, allowed: refusal !== null } };
  if (refusal !== null) completionRefusal = refusal;
  const answer = await reply(request);
  const link = `${publicAddress}/#task=${newTasks()[0]!.id}`;
  expect(answer.text).toBe(link);
  expect(answer.text).toContain("board.example.invalid/#task=");
  expect(answer.buttons).toEqual([]);
  expect(newTasks()).toHaveLength(1);
});

for (const rich of [false, true]) test(`no card is created when a complete link cannot fit the plain fallback${rich ? " after rich downgrade" : " in plain-only mode"}`, async () => {
  const request = claim(owner, "Fix Atlas build output", `unusable-link-${rich}`);
  request.answer.max_chars = 24;
  request.input.format = { ...request.input.format!, formats: { ...request.input.format!.formats, plain: 24 },
    buttons: { ...request.input.format!.buttons, allowed: rich } };
  if (rich) completionRefusal = 415;
  const answer = await reply(request);
  expect(answer.text.length).toBeLessThanOrEqual(24);
  expect(answer.text).not.toContain("#task=");
  expect(newTasks()).toEqual([]);
  expect(directives).toEqual([]);
});

for (const refusal of [415, 422] as const) test(`project clarification keeps resend guidance after HTTP ${refusal} keyboard downgrade`, async () => {
  completionRefusal = refusal;
  const answer = await reply(claim(owner, "Fix the build output", `choice-downgrade-${refusal}`));
  expect(answer.text).toContain("Which project should receive this task?");
  expect(answer.text).toContain("Please resend the full request with the project name.");
  expect(answer.choice_buttons).toBeUndefined();
  expect(newTasks()).toEqual([]);
  expect(directives).toEqual([]);
});

test("a choice-only lease keeps the text fallback when the peer refuses either keyboard", async () => {
  const original = claim(owner, "Fix the build output");
  original.features = [contextFeature, feature];
  const { format: _format, ...input } = original.input;
  const dm = { ...original, input };
  completionRefusal = 422;
  const plain = await reply(await claimThroughRelay(dm));
  expect(plain.text).toContain("Please resend the full request with the project name.");
  expect(plain.choice_buttons).toBeUndefined();
  expect(completions).toHaveLength(2);
  const offered = completions[0]!;
  if (offered.outcome !== "answered") throw new Error("Expected the first completion to carry choices");
  expect(offered.answer.choice_buttons).toBeDefined();
  expect(newTasks()).toEqual([]);
  expect(send).toHaveBeenCalledTimes(0);

  const delivered = await reply(await claimThroughRelay({ ...dm, ...nextClaimIds() }));
  const press = { ...dm, ...nextClaimIds(), button_choice: button(delivered, "Atlas") };
  completionRefusal = 415;
  const answer = await reply(await claimThroughRelay(press));
  expect(answer).toMatchObject({ reply_to: null, text: expect.stringContaining("#task=") });
  expect(answer.buttons).toBeUndefined();
  expect(completions).toHaveLength(5);
  expect(completions[3]).toMatchObject({ answer: { buttons: [[{ text: "Open board card" }]] } });
  expect(newTasks()).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);
});

test("legacy, group, guest and ordinary chat claims keep the existing path, and unnegotiated ambiguity asks in plain text", async () => {
  const original = claim(owner, "Fix the build output");
  const { type: _type, ...legacyChat } = original.chat;
  for (const ordinary of [
    { ...original, chat: legacyChat },
    { ...original, chat: { ...original.chat, type: "group" } },
    { ...original, delivery: "guest", input: { ...original.input, format: undefined } },
    claim(owner, "How are things with Atlas?"),
    claim(owner, "Update me on Atlas"),
  ]) expect(dmTaskTrigger(requestSchema.parse(ordinary))).toBeNull();
  expect(relayClaimCapabilities(paired).features).toContain(feature);
  expect(relayClaimCapabilities({ features: [] }).features).not.toContain(feature);
  const withoutFeature = await reply(await claimThroughRelay({ ...original, features: [contextFeature, "relay_rich_messages"] }));
  expect(withoutFeature.text).toContain("project");
  expect(withoutFeature.choice_buttons).toBeUndefined();
  expect(withoutFeature.buttons).toEqual([]);
  const withoutContext = await reply(await claimThroughRelay({ ...original, ...nextClaimIds(),
    features: [feature, "relay_rich_messages"] }));
  expect(withoutContext).toEqual(withoutFeature);
  expect(newTasks()).toEqual([]);
  paired = { ...paired, features: ["relay_rich_messages"] };
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  // A stale peer can still attach choice fields after the install stops offering them.
  const unnegotiated = await wireReply({ ...original, ...nextClaimIds() });
  expect(unnegotiated.choice_buttons).toBeUndefined();
  expect(newTasks()).toEqual([]);
  const direct = await wireReply({ ...claim(owner, "Fix Atlas build output", "confident"), features: ["relay_rich_messages"] });
  expect(direct.buttons?.[0]?.[0]?.url).toContain("#task=");
  expect(direct.text).toContain("https://board.example.invalid/#task=");
});

test("groups, channels and legacy claims never enter the board task branch", async () => {
  const select = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "exhausted", resetsAt: null });
  try {
    for (const type of ["group", "supergroup", "channel", undefined]) {
      if (!type) {
        paired = { ...paired, features: ["relay_rich_messages"] };
        updateRelayStore(store => ({ ...store, relays: [paired] }));
      }
      const original = claim(owner, "Create a task to fix the build");
      const chat = { key: chatKey, ...(type ? { type } : {}) };
      const features = type ? original.features : [contextFeature, "relay_rich_messages"];
      const request = await claimThroughRelay({ ...original, chat, features });
      const result = await runClaimedRequest(paired, request, undefined, { leaseWorker: false });
      expect(result).toMatchObject({ outcome: "declined", reason: "no_capacity" });
      expect(result).toEqual(completions.at(-1) ?? null);
    }
    expect(select).toHaveBeenCalledTimes(4);
    expect(newTasks()).toEqual([]);
    expect(dmFiles("dm-tasks")).toEqual([]);
    expect(send).toHaveBeenCalledTimes(0);
  } finally { select.mockRestore(); }
});

test("the wire rejects malformed opt-in and callback claims and leaves legacy tolerant parsing intact", () => {
  const original = claim();
  const event = { sender_key: owner.key, chat_key: chatKey, message_id: "prompt", value: "choice".repeat(4), expires_at: stamp };
  expect(requestSchema.safeParse({ ...original, button_choice: event }).success).toBe(true);
  for (const bad of [
    { ...original, chat: { ...original.chat, type: true } },
    { ...original, chat: { type: "private" } },
    { ...original, chat: { ...original.chat, type: "group" }, button_choice: event },
    { ...original, features: [], button_choice: event },
    { ...original, features: [feature], button_choice: event },
    { ...original, button_choice: { ...event, expires_at: "later" } },
    { ...original, button_choice: { ...event, sender_key: trusted.key } },
    { ...original, button_choice: { ...event, chat_key: secondChat } },
    { ...original, button_choice: { ...event, extra: true } },
  ]) expect(requestSchema.safeParse(bad).success).toBe(false);
  expect(requestSchema.parse({ ...original, chat: { key: "invalid" } }).chat).toBeUndefined();
  expect(relayChoiceButtonsSchema.safeParse({ message_id: "prompt", expires_at: stamp, rows: [[{ text: "Atlas", url: publicAddress }]] }).success).toBe(false);
});
