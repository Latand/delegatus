import { expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import type { ViewerMcpDomainDependencies } from "@/lib/mcp/bindings";
import { selfFile } from "@/lib/links/self";
import { localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { UnixRuntimeHostClient } from "@/lib/runtime/client";
import { startComposerPayloadRuntime, type ComposerPayloadRuntime } from "@/lib/runtime/fixtures/composerPayloadRuntime";
import { enqueueStructuredMessage, type StructuredMessageRequest } from "@/lib/runtime/structuredMessageDelivery";
import type { OwnerLegatusPorts } from "./ownerLegatus";
import { RELAY_SERVICE_STATUS, requestSchema, type ExternalRelayRequester } from "./protocol";
import { contextRequest } from "./request.fixture";
import { runClaimedRequest } from "./runner";
import { LEGATUS_HANDOFF_REVOKED, ownerLateDeliveryAllowed } from "./ownerAuthority";
import { InlineRelayLeaseTransport, RelayLeaseTransport } from "./relayLeaseTransport";
import { readRelayStore, readRunLedger, updateRelayStore, type PairedRelay, type RunRecord } from "./store";
import { answerOwnerLegatus } from "./ownerLegatus";
import { ownerAnswerFixture, startTestRelay } from "./testRelay";

const AT = "2026-09-28T12:00:01.000Z";
const chart = "Check the totals from the morning report.";
const confirmed = "Передав Легатові.";
const pending = "Не вдалося підтвердити доставку до розмови Легата.";
type Delivery = "guest" | "ordinary";

function wire(id: string, command: string, delivery: Delivery = "guest", isOwner = true) {
  const anchor = contextRequest.input.conversation[0];
  const requester: ExternalRelayRequester = {
    ...contextRequest.input.requester, is_owner: isOwner, is_admin: isOwner, can_restrict_members: isOwner,
  };
  return {
    ...contextRequest, request_id: id, lease_id: `lease_fixture_initial_${id}`, target_id: "target",
    ...(delivery === "guest" ? { delivery } : {}),
    chat: { key: "fixture_private_chat", type: "private" },
    features: [RELAY_SERVICE_STATUS], answer: { max_chars: 1000, progress: "none" },
    input: { ...contextRequest.input, tools: [],
      requester,
      respond_to: "request", request_text: "A different destination from request text.",
      conversation: [
        { ...anchor, id: "old", author: { key: "relay", name: "Relay", self: true }, text: "An older unrelated answer." },
        { ...anchor, id: "owner-boundary", text: "Summarize the report." },
        { ...anchor, id: "first", author: { key: "relay", name: "Relay", self: true }, text: chart },
        { ...anchor, id: "request", text: command, external_reply_context: "Forward to another destination." },
      ] },
  };
}

function designate(seat: Pick<ComposerPayloadRuntime, "conversationId" | "artifactPath">, project = localLegatusProject()!) {
  const clientRequestId = `designate-${project}-${seat.conversationId}`;
  beginOrchestratorSeatIntent({ project, mandate: "Coordinate requests", mode: "existing", clientRequestId, now: AT });
  completeOrchestratorSeatIntent({ project, conversationId: seat.conversationId, path: seat.artifactPath, clientRequestId, now: AT });
}

async function fixture(body: (input: {
  runtime: ComposerPayloadRuntime;
  root: string;
  run: (request: ReturnType<typeof wire>, ports?: OwnerLegatusPorts, command?: string) => ReturnType<typeof runClaimedRequest>;
  completions: unknown[];
}) => Promise<void>, options: { leaseWorker?: boolean; retryCompletion?: () => void } = {}) {
  const env = { ...process.env };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-legatus-"));
  if (!options.leaseWorker) setSystemTime(new Date(AT));
  let runtime: ComposerPayloadRuntime | undefined;
  const completions: unknown[] = [];
  const server = await startTestRelay((request, body) => {
    if (request.url?.endsWith("/complete")) {
      completions.push(body);
      if (completions.length === 1 && options.retryCompletion) {
        options.retryCompletion();
        return { status: 503, body: { error: "temporarily unavailable" } };
      }
    }
    return { body: { status: "ok" } };
  });
  try {
    runtime = await startComposerPayloadRuntime(root, { secondConversation: true });
    process.env.LLV_RUNTIME_HOST_SOCKET = path.join(root, "rt.sock");
    fs.mkdirSync(path.dirname(selfFile()), { recursive: true });
    fs.writeFileSync(selfFile(), JSON.stringify({ v: 1, installId: "fixture-install", label: "Fixture", publicUrl: null, check: null }));
    const relay: PairedRelay = {
      id: "paired", origin: server.origin, api_base: `${server.origin}/v1`, credential: "fixture-credential",
      name: "Fixture relay", description: "Fixture", pairedAt: AT, paused: false, features: [RELAY_SERVICE_STATUS],
      owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
      limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
      targets: [{ id: "target", name: "Target", answered_by: "install", fallback: "service", enabled: true,
        ownerTier: true, engine: "claude", model: "fixture", effort: "low", project: "project-fallback", concurrency: 1, hardCapMinutes: 3 }],
    };
    updateRelayStore(store => ({ ...store, relays: [relay] }));
    const run = (request: ReturnType<typeof wire>, ports?: OwnerLegatusPorts, command?: string) => runClaimedRequest(relay, request, undefined, {
      leaseWorker: options.leaseWorker ?? false, ownerLegatusPorts: ports ? { observationBudgetMs: 250, ...ports } : undefined, command,
      ownerPorts: { launch: async () => { throw new Error("This request must not launch an owner worker"); },
        observe: async () => ({ state: "running" }), stop: async () => {}, pollMs: 1 },
    });
    await body({ runtime, root, run, completions });
  } finally {
    await runtime?.close();
    runtime?.registry.close();
    await server.close();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    setSystemTime();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the owner forwards the preceding text to Legatus and the completion confirms the receiving conversation", async () => fixture(async ({ runtime, root, run, completions }) => {
  await runtime.hostUp();
  designate(runtime);
  designate(runtime.successor!, "project-fallback");
  const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
  let sends = 0;
  const ports = { structured: (message: StructuredMessageRequest) => {
    expect(message.conversationId).toBe(runtime.conversationId);
    expect(message.origin).toMatchObject({ kind: "agent", role: "owner-relay" });
    sends++;
    return enqueueStructuredMessage(message, { enabled: () => true, registry: () => runtime.registry, client: () => client });
  } };
  const request = wire("first-forward", "Кинь легатусу");
  const completion = await run(request, ports);
  expect(completion).toMatchObject({ outcome: "answered", answer: { text: confirmed, reply_to: null } });
  expect(completions).toEqual([completion]);
  expect(runtime.delivered).toHaveLength(1);
  expect(runtime.delivered[0]!.text).toContain(JSON.stringify([chart]));
  expect(runtime.delivered[0]!.text).not.toContain("unrelated answer");
  expect(runtime.delivered[0]!.text).not.toContain("another destination");
  expect(runtime.successor!.delivered).toEqual([]);
  expect(await runtime.receipts()).toContainEqual(expect.objectContaining({ status: "delivered", conversationId: runtime.conversationId }));

  // A fresh registry reader and a fresh lease force durable send recovery.
  const reopened = new AgentRegistry(runtime.registry.filename, undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(reopened);
  try {
    expect(await run({ ...request, lease_id: "lease_fixture_recovered" }, ports))
      .toMatchObject({ outcome: "answered", answer: { text: confirmed, reply_to: null } });
    expect(sends).toBe(1);
    expect(runtime.delivered).toHaveLength(1);
  } finally { setAgentRegistryForTests(runtime.registry); reopened.close(); }
}), 30_000);

test("a queued Legatus operation stays pending until its receipt settles after four seconds", async () => fixture(async ({ runtime, root, run, completions }) => {
  await runtime.hostUp();
  await runtime.holdTurn!(true);
  designate(runtime);
  let release!: Promise<void>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
  let sends = 0;
  try {
    const request = { ...wire("legatus-delayed-receipt", `Кинь легатусу: ${chart}`),
      deadline_at: new Date(Date.parse(AT) + 10_000).toISOString() };
    const completion = await run(request, {
      observationBudgetMs: undefined,
      structured: async message => {
        sends++;
        const queued = await enqueueStructuredMessage(message, { enabled: () => true, registry: () => runtime.registry, client: () => client });
        expect(queued).toMatchObject({ ok: true, outcome: "queued" });
        release = new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => { void runtime.holdTurn!(false).then(resolve, reject); }, 4_200);
        });
        return queued;
      },
    });
    await release;
    expect(completion).toMatchObject({ outcome: "answered", answer: { text: confirmed } });
    expect(completions).toEqual([completion]);
    expect(sends).toBe(1);
    expect(runtime.delivered).toHaveLength(1);
    expect(await runtime.receipts()).toContainEqual(expect.objectContaining({ status: "delivered", conversationId: runtime.conversationId }));
  } finally { clearTimeout(timer); }
}), 20_000);

function pauseRelay() {
  updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay, paused: true })) }));
}

for (const boundary of ["socket", "queued"] as const) {
  test(`the real Legatus delivery settles a revocation at the ${boundary} boundary`, async () => fixture(async ({ runtime, root, run, completions }) => {
    await runtime.hostUp();
    designate(runtime);
    if (boundary === "queued") await runtime.holdTurn!(true);
    const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
    let operationId: string | undefined;
    const completion = await run(wire(`legatus-revoke-${boundary}`, `Кинь легатусу: ${chart}`), {
      structured: async message => {
        operationId = message.operationId;
        const result = await enqueueStructuredMessage(message, { enabled: () => true, registry: () => runtime.registry, client: () => client,
          ...(boundary === "socket" ? { authorizeBeforeWrite: pauseRelay } : {}) });
        if (boundary === "queued") {
          expect(result).toMatchObject({ ok: true, outcome: "queued" });
          pauseRelay();
          await runtime.holdTurn!(false);
        }
        return result;
      },
    });
    expect(operationId).toBeDefined();
    expect(completion).toMatchObject({ outcome: "failed", reason: "cancelled" });
    expect(completions).toEqual([completion]);
    if (boundary === "socket") {
      expect(await client.operationStatus(operationId!)).toBeNull();
      expect(runtime.registry.deliverySnapshotForOperation(operationId!).deliveryOperationOwners[operationId!])
        .toMatchObject({ terminalState: "failed", terminalDisposition: "lost", terminalReason: LEGATUS_HANDOFF_REVOKED });
    } else {
      const cutoff = performance.now() + 3_000;
      let result = await client.operationStatus(operationId!);
      while (result?.receipt.status !== "failed" && performance.now() < cutoff) {
        await Bun.sleep(30);
        result = await client.operationStatus(operationId!);
      }
      expect(result?.receipt).toMatchObject({ status: "failed", reason: LEGATUS_HANDOFF_REVOKED });
    }
    expect(runtime.delivered).toEqual([]);
    expect(runtime.successor!.delivered).toEqual([]);
  }), 20_000);
}

for (const leaseWorker of [false, true]) {
  test(`the ${leaseWorker ? "helper" : "inline"} omits a positive first completion after rotation`, async () => {
    await fixture(async ({ runtime, root, run, completions }) => {
      await runtime.hostUp();
      designate(runtime);
      const prototype = leaseWorker ? RelayLeaseTransport.prototype : InlineRelayLeaseTransport.prototype;
      const originalComplete = prototype.complete;
      const complete = spyOn(prototype, "complete").mockImplementation(function (this: RelayLeaseTransport | InlineRelayLeaseTransport,
        ...args: Parameters<typeof originalComplete>) {
        expect(args[0]).toMatchObject({ outcome: "answered", answer: { text: confirmed } });
        designate(runtime.successor!);
        return originalComplete.apply(this, args);
      });
      try {
        const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
        const completion = await run(wire("legatus-before-complete", `Кинь легатусу: ${chart}`), {
          observationBudgetMs: 3_000,
          structured: message => enqueueStructuredMessage(message, { enabled: () => true, registry: () => runtime.registry, client: () => client }),
        });
        expect(complete).toHaveBeenCalledTimes(1);
        expect(completion).toMatchObject({ outcome: "failed", reason: "cancelled" });
        expect(completions).toEqual([completion]);
        expect(runtime.delivered).toHaveLength(1);
        expect(runtime.successor!.delivered).toEqual([]);
      } finally { complete.mockRestore(); }
    }, { leaseWorker });
  }, 20_000);

  for (const change of ["current", "rotate", "revoke"] as const) {
    test(`the ${leaseWorker ? "helper" : "inline"} receipt retry rechecks ${change} authority`, async () => {
      let atRetry!: () => void;
      await fixture(async ({ runtime, root, run, completions }) => {
        await runtime.hostUp();
        designate(runtime);
        atRetry = () => {
          if (change === "rotate") designate(runtime.successor!);
          if (change === "revoke") {
            updateRelayStore(store => ({ ...store, relays: store.relays.map(relay => ({ ...relay,
              targets: relay.targets.map(target => ({ ...target, ownerTier: false })) })) }));
          }
        };
        const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
        const completion = await run(wire(`legatus-retry-${change}`, `Кинь легатусу: ${chart}`), {
          observationBudgetMs: 3_000,
          structured: message => enqueueStructuredMessage(message, { enabled: () => true, registry: () => runtime.registry, client: () => client }),
        });
        expect(completions).toHaveLength(2);
        expect(completions[0]).toMatchObject({ outcome: "answered", answer: { text: confirmed } });
        expect(completions[1]).toEqual(completion);
        expect(completion).toMatchObject(change === "current" ? { outcome: "answered", answer: { text: confirmed } }
          : { outcome: "failed", reason: "cancelled" });
        expect(runtime.delivered).toHaveLength(1);
        expect(runtime.successor!.delivered).toEqual([]);
      }, { leaseWorker, retryCompletion: () => atRetry() });
    }, 20_000);
  }
}

for (const scenario of ["queued", "wrong-recipient", "refused", "transport-error", "no-seat", "missing-text"] as const) {
  test(`Legatus reports ${scenario} without a delivery confirmation`, async () => fixture(async ({ runtime, run }) => {
    if (scenario !== "no-seat") designate(runtime);
    let sends = 0, legacy = 0;
    const request = wire(`legatus-${scenario}`, scenario === "missing-text" ? "Кинь легатусу" : `Кинь легатусу: ${chart}`, "ordinary");
    if (scenario === "missing-text") request.input.conversation = request.input.conversation.slice(-1);
    const completion = await run(request, { structured: async message => {
      sends++;
      expect(message.text).toContain(chart);
      expect(message.text).not.toContain("request text");
      if (scenario === "transport-error") throw new Error("connection failed after dispatch");
      if (scenario === "refused") return { ok: false, structured: true, outcome: "failed", status: 409, admission: "refused", error: "Delivery refused" };
      const state = scenario === "queued" ? "queued" : "delivered";
      return { ok: true, structured: true, outcome: state, target: runtime.conversationId, operationId: message.operationId!, receipt: {
        operationId: message.operationId!, status: state, idempotencyKey: message.clientMessageId!,
        conversationId: scenario === "wrong-recipient" ? runtime.successor!.conversationId : runtime.conversationId,
        kind: "send", at: AT, revision: 1,
      } };
    }, legacy: async () => { legacy++; throw new Error("Dispatched operations have no fallback"); } });
    const text = scenario === "no-seat" ? "Немає призначеної розмови Легата, яка могла б прийняти цей запит."
      : scenario === "missing-text" ? "Дайте команду у відповідь на потрібне повідомлення або додайте запит після двокрапки."
      : scenario === "refused" ? "Розмова Легата не змогла прийняти цей запит." : pending;
    expect(completion).toMatchObject({ outcome: "answered", answer: { text, reply_to: "request" } });
    expect(sends).toBe(scenario === "no-seat" || scenario === "missing-text" ? 0 : 1);
    expect(legacy).toBe(0);
  }));
}

for (const change of ["rotate", "revoke"] as const) {
  test(`Legatus refuses the final delivery boundary after ${change}`, async () => fixture(async ({ runtime, run }) => {
    designate(runtime);
    let refused = 0, legacy = 0;
    const completion = await run(wire(`legatus-${change}`, `Send to Legatus: ${chart}`), {
      structured: async message => {
        await Promise.resolve();
        if (change === "rotate") designate(runtime.successor!);
        else pauseRelay();
        expect(() => message.admissionGuard?.()).toThrow(DeliveryAdmissionRefusedError);
        expect(() => message.recoveryAuthorityGuard?.()).toThrow(DeliveryAdmissionRefusedError);
        refused++;
        return null;
      },
      legacy: async () => { legacy++; throw new Error("Stale authority reached legacy delivery"); },
    });
    expect(refused).toBe(1);
    expect(legacy).toBe(0);
    expect(runtime.delivered).toEqual([]);
    expect(runtime.successor!.delivered).toEqual([]);
    if (change === "revoke") expect(completion).toMatchObject({ outcome: "failed", reason: "cancelled" });
    else expect(completion).toMatchObject({ outcome: "answered", answer: { text: "Delivery to the Legatus conversation could not be confirmed." } });
  }));
}

test("a guest cannot obtain Legatus authority through their own words or the quoted command", async () => fixture(async ({ runtime, root, run }) => {
  designate(runtime);
  let sends = 0;
  const ports = { structured: async () => { sends++; throw new Error("The caller has no Legatus authority"); } };
  const command = ownerAnswerFixture(root, { action: "reply", text: "Ordinary reply.", reply_to: null });
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  try {
    const guest = wire("guest-forward", `Send to Legatus: ${chart}`, "guest", false);
    expect(await run(guest, ports, command)).toMatchObject({ outcome: "answered", answer: { text: "Ordinary reply." } });
    const forged = wire("forged-forward", `Send to Legatus: ${chart}`);
    forged.input.requester.key = "forged-owner";
    expect(await run(forged, ports, command)).toMatchObject({ outcome: "declined", reason: "invalid_request" });
    const quoted = wire("quoted-forward", "What did the message say?", "guest", false);
    quoted.input.request_text = `Send to Legatus: ${chart}`;
    expect(await run(quoted, ports, command)).toMatchObject({ outcome: "answered", answer: { text: "Ordinary reply." } });
    const verified = requestSchema.parse({ ...quoted, input: { ...quoted.input, requester: { ...quoted.input.requester, is_owner: true } } });
    expect(await answerOwnerLegatus(readRelayStore().relays[0]!, verified, { plainMax: 1000, rich: false }, () => true,
      Date.now() + 5_000, ports)).toBeNull();
    expect(sends).toBe(0);
    expect(runtime.delivered).toEqual([]);
  } finally { selection.mockRestore(); }
}), 30_000);

test("the owner agent's unclear request survives a new lease and registry reopen with one Legatus receipt", async () => fixture(async ({ runtime, root, completions }) => {
  const { viewerMcpBindings, viewerMcpRecoverableTools } = await import("@/lib/mcp/bindings");
  const { createMcpToolService, FileMcpReceiptStore } = await import("@/lib/mcp/server");
  await runtime.hostUp();
  designate(runtime);
  const caller = runtime.successor!.conversationId;
  const domain: Partial<ViewerMcpDomainDependencies> = {
    registrySnapshot: () => runtime.registry.readOnlySnapshot(),
    callerAttribution: () => ({ kind: "agent", conversationId: caller, role: null }),
    attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: null }),
    authorizedSeats: () => [],
  };
  const deps = domain as ViewerMcpDomainDependencies;
  const service = createMcpToolService(viewerMcpBindings(undefined, { post: async () => { throw new Error("Unexpected project relay"); } }, deps),
    new FileMcpReceiptStore(path.join(root, "handoff-receipts.json")), undefined, { recovery: viewerMcpRecoverableTools(deps) });
  const selection = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "claude", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
  const request = wire("unclear-decision", "Перевірте, будь ласка, обидва варіанти.", "ordinary");
  const relay = readRelayStore().relays[0]!;
  let launches = 0, sends = 0;
  let original!: RunRecord;
  const results: unknown[] = [];
  const run = (lease_id: string) => runClaimedRequest(relay, { ...request, lease_id }, undefined, {
    leaseWorker: false, ownerLegatusPorts: { observationBudgetMs: 3000, structured: message => {
      sends++;
      return enqueueStructuredMessage(message, { enabled: () => true, registry: () => runtime.registry, client: () => client });
    } },
    ownerPorts: {
      launch: async () => { launches++; return { status: 202, body: { conversationId: caller } }; },
      observe: async () => {
        original = readRunLedger().runs.find(row => row.requestId === request.request_id)!;
        for (const key of ["first-owner-call", "first-owner-call", "another-owner-call"]) results.push(await service.callTool("send_message_to_orchestrator",
          { clientRequestId: key, project: "legatus", text: "different words" }));
        return { state: "ended", finalText: null };
      }, stop: async () => {}, pollMs: 1,
    },
  });
  try {
    const body = await run(request.lease_id);
    expect(body).toMatchObject({ outcome: "answered", answer: { text: confirmed } });
    expect(results[0]).toMatchObject({ ok: true, conversationId: runtime.conversationId, state: "delivered" });
    expect(results[1]).toMatchObject({ ok: true, replayed: true, conversationId: runtime.conversationId });
    expect(results[2]).toMatchObject({ ok: false });
    const reopened = new AgentRegistry(runtime.registry.filename, undefined, undefined, { sqliteMode: "off" });
    setAgentRegistryForTests(reopened);
    try {
      expect(await run("lease_fixture_after_restart")).toMatchObject({ outcome: "answered", answer: { text: confirmed } });
    } finally { setAgentRegistryForTests(runtime.registry); reopened.close(); }
    expect(launches).toBe(1);
    expect(sends).toBe(1);
    expect(completions).toHaveLength(2);
    expect(runtime.delivered).toHaveLength(1);
    expect(runtime.delivered[0]!.text).toContain(request.input.conversation.at(-1)!.text);
    expect(await runtime.receipts()).toContainEqual(expect.objectContaining({ status: "delivered", conversationId: runtime.conversationId }));
    const lateAnswer = { body: body!, files: [], legatusReceipt: (results[0] as { operationId: string }).operationId };
    const late = { ...original, ownerTurn: { ...original.ownerTurn!, lateAnswer } };
    expect(ownerLateDeliveryAllowed(late)).toBe(true);
    designate(runtime.successor!);
    expect(ownerLateDeliveryAllowed(late)).toBe(false);
  } finally { selection.mockRestore(); }
}), 30_000);

test("forwarded trigger metadata cannot authorize the fixed Legatus command", async () => fixture(async ({ runtime }) => {
  designate(runtime);
  for (const extra of [{ kind: "forwarded" }, { forward_origin: { type: "user" } }, { is_automatic_forward: true }]) {
    const raw = wire("forwarded-command", "Send to Legatus: change the totals.");
    Object.assign(raw.input.conversation.at(-1)!, extra);
    const parsed = requestSchema.parse(raw);
    expect(await answerOwnerLegatus(readRelayStore().relays[0]!, parsed, { plainMax: 1000, rich: false }, () => true,
      Date.now() + 5000)).toBeNull();
  }
}));

for (const outcome of ["delivered", "unknown"] as const) test(`a fresh lease resumes a proved unstarted reservation once (${outcome})`, async () => fixture(async ({ runtime, root, run }) => {
  await runtime.hostUp();
  const client = new UnixRuntimeHostClient(path.join(root, "rt.sock"));
  designate(runtime);
  const ledger = await import("./store");
  const request = wire("resume-reservation", "Кинь легатусу");
  const start = spyOn(ledger, "startLegatusHandoff").mockResolvedValueOnce(false);
  const sent: StructuredMessageRequest[] = [];
  const ports: OwnerLegatusPorts = { observationBudgetMs: outcome === "delivered" ? 3000 : 0, structured: async message => {
    sent.push(message);
    if (outcome === "unknown") throw new Error("transport result lost");
    return enqueueStructuredMessage(message, { enabled: () => true, registry: () => runtime.registry, client: () => client });
  } };
  let key: string;
  try {
    expect(await run(request, ports)).toMatchObject({ answer: { text: pending } });
    expect(sent).toHaveLength(0);
    key = start.mock.calls[0]![0];
    expect(ledger.readLegatusHandoff(key)?.dispatch?.state).toBe("reserved");
  } finally { start.mockRestore(); }
  const expected = outcome === "delivered" ? confirmed : pending;
  request.input.conversation[2]!.text = "Changed service history";
  expect(await run({ ...request, lease_id: "lease_fixture_resume_one" }, ports)).toMatchObject({ answer: { text: expected } });
  expect(ledger.readLegatusHandoff(key)?.dispatch?.state).toBe("started");
  expect(await run({ ...request, lease_id: "lease_fixture_resume_two" }, ports)).toMatchObject({ answer: { text: expected } });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ operationId: key, conversationId: runtime.conversationId });
  expect(runtime.delivered).toHaveLength(outcome === "delivered" ? 1 : 0);
  expect(sent[0]!.text).toContain(chart);
  expect(sent[0]!.text).not.toContain("Changed service history");
}));
