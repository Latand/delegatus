import { ownFixtureChild, reapFixtureChildren } from "./ownedFixtureChildren";
import { awaitFixtureFile } from "./fixtureBarrier";
import { ROLE_MEMORY_BOUNDS } from "@/lib/memory/roleTypes";
import { scopeBound } from "@/lib/memory/roleScopes";
import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import { afterEach, beforeEach, expect, test, spyOn, setSystemTime } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST as roleMemoryPost } from "@/app/api/role-memory/route";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { shutdownTaskPageWorker } from "@/lib/links/taskPageWorker";
import { importCandidate, seedImport, IMPORT_AT, IMPORT_ID } from "@/lib/memory/fixtures/import";
import { lessonKnownValuesFile } from "@/lib/memory/roleStore";
import { AgentRegistry, setAgentRegistryForTests, type RegistryFile } from "@/lib/agent/registry";
import { newRuleId, roleMemoryCollection, roleScope } from "@/lib/memory/roleStore";
import { claimPass, patchPass, readPass, curationCollection } from "@/lib/memory/curation/store";
import { productionDomainDependencies, viewerMcpBindings, viewerMcpToolPolicy } from "./bindings";
import { createMcpToolService, MemoryMcpReceiptStore, McpToolTimingAggregate, requestDigest, TOOL_INPUT_SCHEMAS } from "./server";
import type { ViewerMcpDomainDependencies } from "./bindings";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
const ROLE_MEMORY_BOUND = ROLE_MEMORY_BOUNDS.roleHere;

let root: string, previous: string | undefined;
beforeEach(() => { previous = process.env.LLV_STATE_DIR; root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-curate-mcp-")); process.env.LLV_STATE_DIR = root; });
afterEach(async () => { await reapFixtureChildren(); setSystemTime(); await shutdownTaskPageWorker(); setAgentRegistryForTests(null); if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous; fs.rmSync(root, { recursive: true, force: true }); });

test("real MCP binding checks the live pass before dispatch and receipt replay", async () => {
  const scope = roleScope("mcp-fixture", "builder");
  const id = roleMemoryCollection(true)!.boundedPatch(8, tx => {
    const id = newRuleId(tx); const stamp = new Date().toISOString();
    tx.put({ kind: "rule", id, scope, rule: "Read the scope revision before proposing a stored change.", why: "A concurrent write had changed the guidance after its read.", state: "active", hints: [], source: { project: "mcp-fixture", pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: ["conversation", "fixture"].join("_") }, createdAt: stamp, changedAt: stamp });
    tx.put({ kind: "scope", scope, revision: 1, active: [id], history: [] }); return id;
  });
  const pass = claimPass({ project: "mcp-fixture", repoDir: root, now: Date.now() })!;
  const caller = ["conversation", "curator"].join("_") as `conversation_${string}`;
  const snapshot = structuredClone(new AgentRegistry(path.join(root, "registry.json")).readOnlySnapshot());
  snapshot.conversations[caller] = { id: caller, agentRole: "curator", projectOwnership: { project: "mcp-fixture" }, generations: [], continuityPaths: [] } as never;
  snapshot.receipts.fixture = { conversationId: caller, agentRole: "curator", clientAttemptId: pass.id, explicitProject: "mcp-fixture", state: "completed", launchId: "fixture", artifactPath: null } as never;
  const dependencies: ViewerMcpDomainDependencies = { ...productionDomainDependencies, registrySnapshot: () => snapshot, curatorSnapshot: () => snapshot, curatorAdmission: async () => {}, callerAttribution: () => ({ kind: "agent", conversationId: caller, role: snapshot.conversations[caller].agentRole ?? null }), attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: "curator" } as never) };
  let resolutions = 0;
  const resolveCaller = dependencies.callerAttribution!;
  dependencies.callerAttribution = () => { resolutions++; return resolveCaller(); };
  const policy = viewerMcpToolPolicy(dependencies, false, () => ({ registrySnapshot: () => snapshot } as never));
  expect(policy.permit("create_task", withTaskDue({}))).toHaveProperty("allowed", false);
  expect(policy.permit("curate_rules", { action: "apply" })).toHaveProperty("allowed", true);
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies), new MemoryMcpReceiptStore(), policy);
  const call = async (args: Parameters<typeof service.callTool>[1]) => {
    const before = resolutions;
    const result = await service.callTool("curate_rules", args);
    expect(resolutions - before).toBe(1);
    return result;
  };
  resolutions = 0;
  const read = await call({ clientRequestId: "read-fixture", action: "read", scope });
  expect(resolutions).toBe(1);
  expect(read.ok).toBe(true); expect(read).toHaveProperty("revision", 1);
  const args = { clientRequestId: "apply-fixture", action: "apply", scopes: [{ scope, revision: 1, order: [id] }] };
  const expired = await service.callTool("curate_rules", { ...args, clientRequestId: "expired-apply" }, { deadlineAt: 0 });
  expect(expired.ok).toBe(false);
  expect(readPass(pass.id)!.counts.calls).toBe(0);
  expect((await call(args)).ok).toBe(true);
  expect((await call(args)).ok).toBe(true);
  expect(readPass(pass.id)!.counts.calls).toBe(1);
  dependencies.curatorAdmission = async () => { throw new DeliveryAdmissionRefusedError("seat wake expired"); };
  const blocked = await call({ clientRequestId: "stale-seat-read", action: "read", scope });
  expect(blocked.ok).toBe(false); expect(blocked).toHaveProperty("details.code", "CURATE_CALLER");
  expect(readPass(pass.id)!.counts.calls).toBe(1);
  dependencies.curatorAdmission = async () => {
    let checks = 0;
    return () => { if (++checks > 1) throw new DeliveryAdmissionRefusedError("fixture host expired during read"); };
  };
  const unhosted = await call({ clientRequestId: "host-expired-during-read", action: "read", scope });
  expect(unhosted.ok).toBe(false); expect(unhosted).toHaveProperty("details.code", "CURATE_CALLER");
  expect(unhosted).not.toHaveProperty("rules");
  dependencies.curatorAdmission = async () => {};
  let reads = 0;
  dependencies.curatorSnapshot = () => {
    if (++reads === 2) queueMicrotask(() => patchPass(pass.id, { state: "succeeded", endedAt: "2026-10-17T12:00:00.000Z" }));
    return snapshot;
  };
  const revoked = await call({ clientRequestId: "revoked-during-read", action: "read", scope });
  expect(revoked.ok).toBe(false); expect(revoked).toHaveProperty("details.code", "CURATE_CALLER");
  expect(revoked).not.toHaveProperty("rules");
  const replay = await call(args);
  expect(replay.ok).toBe(false); expect(replay).toHaveProperty("details.code", "CURATE_CALLER");
});

test("curate_rules rewrites a working script-naming rule, refuses a file statement, and reads back the active text", async () => {
  const project = "mcp-script-curation", scope = `project:${project}`;
  const original = "Run every heavy check through scripts/gate-slot.sh.";
  const id = roleMemoryCollection(true)!.boundedPatch(8, tx => {
    const id = newRuleId(tx), stamp = new Date().toISOString();
    tx.put({ kind: "rule", id, scope, rule: original, why: "A direct run exceeded the available memory.", state: "active", hints: [], source: { project, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" }, createdAt: stamp, changedAt: stamp });
    tx.put({ kind: "scope", scope, revision: 1, active: [id], history: [] });
    return id;
  });
  const pass = claimPass({ project, repoDir: root, now: Date.now() })!;
  const caller = "conversation_script-curator" as const;
  const snapshot = structuredClone(new AgentRegistry(path.join(root, "script-registry.json")).readOnlySnapshot());
  snapshot.conversations[caller] = { id: caller, agentRole: "curator", projectOwnership: { project }, generations: [], continuityPaths: [] } as never;
  snapshot.receipts.fixture = { conversationId: caller, agentRole: "curator", clientAttemptId: pass.id, explicitProject: project, state: "completed", launchId: "fixture", artifactPath: null } as never;
  const dependencies: ViewerMcpDomainDependencies = { ...productionDomainDependencies, registrySnapshot: () => snapshot, curatorSnapshot: () => snapshot,
    curatorAdmission: async () => {}, callerAttribution: () => ({ kind: "agent", conversationId: caller, role: "curator" }), attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: "curator" } as never) };
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(dependencies, false, () => ({ registrySnapshot: () => snapshot } as never)));
  const call = (args: Record<string, unknown>) => service.callTool("curate_rules", args);
  let readCount = 0;
  const read = () => call({ clientRequestId: `script-read-${++readCount}`, action: "read", scope });
  const refused = await call({ clientRequestId: "script-file-statement", action: "apply", scopes: [{ scope, revision: 1, order: [id] }],
    rewrite: [{ id, rule: "scripts/gate-slot.sh gives each check its own memory scope.", note: "This describes the script itself." }] });
  expect(refused).toMatchObject({ ok: false, details: { code: "LESSON_IS_PROBLEM" } });
  expect(await read()).toMatchObject({ ok: true, revision: 1, rules: [{ id, rule: original }] });

  const rewritten = "Run every heavy check, including builds, through scripts/gate-slot.sh.";
  expect(await call({ clientRequestId: "script-working-rewrite", action: "apply", scopes: [{ scope, revision: 1, order: [id] }],
    rewrite: [{ id, rule: rewritten, note: "Keep the executable procedure as a working rule." }] })).toMatchObject({ ok: true, counts: { rewritten: 1 } });
  expect(await read()).toMatchObject({ ok: true, revision: 2, rules: [{ id, rule: rewritten }] });

  const layered = (requestId: string, layer: unknown) => call({ clientRequestId: requestId, action: "apply", scopes: [{ scope, revision: 2, order: [id] }], layer: [layer] });
  // A project scope holds no principles, and no parent exists yet.
  expect(await layered("layer-principle", { id, layer: "principle" })).toMatchObject({ ok: false, details: { code: "CURATE_LAYER" } });
  expect(await layered("layer-parent", { id, layer: "practice", parent: "r_ffffffffffffffff" })).toMatchObject({ ok: false, details: { code: "CURATE_LAYER" } });
  expect(await layered("layer-specific", { id, layer: "specific" })).toMatchObject({ ok: true });
  expect(await read()).toMatchObject({ ok: true, revision: 3, holdsPrinciples: false, principles: [], rules: [{ id, rule: rewritten, layer: "specific" }] });
});

test("MCP schema keeps read and apply fields separate and requires widening notes at apply", () => {
  const schema = TOOL_INPUT_SCHEMAS.curate_rules;
  expect(schema.safeParse({ clientRequestId: "fixture", action: "read" }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "fixture", action: "apply" }).success).toBe(false);
  expect(schema.safeParse({ clientRequestId: "fixture", action: "read", restore: ["one"] }).success).toBe(false);
  expect(schema.safeParse({ clientRequestId: "fixture", action: "apply", scopes: [{ scope: "machine", revision: -1, order: [] }] }).success).toBe(false);
  const scopes = [{ scope: "role:fixture:builder", revision: 1, order: [] }];
  expect(schema.safeParse({ clientRequestId: "fixture", action: "apply", scopes, move: [{ id: "rule-one", to: "role:*:builder" }] }).success).toBe(false);
  expect(schema.safeParse({ clientRequestId: "fixture", action: "apply", scopes, move: [{ id: "rule-one", to: "role:*:builder", note: "Builders in every project use this." }] }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "fixture", action: "read", layer: [{ id: "rule-one", layer: "practice" }] }).success).toBe(false);
  expect(schema.safeParse({ clientRequestId: "fixture", action: "apply", scopes, layer: [{ id: "rule-one", layer: "rule" }] }).success).toBe(false);
  const note = "The two rules were read side by side.", ids = ["rule-one", "rule-two"];
  const accepts = (edits: object) => schema.safeParse({ clientRequestId: "fixture", action: "apply", scopes, ...edits }).success;
  for (const edits of [{ conflict: [{ ids, note }] }, { conflict: [{ ids, note, statement: "Opposite.", evidence: "Both are from forms.", stricter: "rule-one" }] },
    { link: [{ ids, note }] }, { temporary: [{ id: "rule-one", until: "2026-12-31T00:00:00Z", covers: ["rule-two"], note }] }]) expect(accepts(edits)).toBe(true);
  for (const edits of [{ conflict: [{ ids: ["rule-one"], note }] }, { link: [{ ids }] }, { temporary: [{ id: "rule-one", until: "soon", note }] }]) expect(accepts(edits)).toBe(false);
  expect(schema.safeParse({ clientRequestId: "fixture", action: "read", conflict: [{ ids, note }] }).success).toBe(false);
});

test("the real import binding refreshes known values through the worker and operator Undo is durable and replayable", async () => {
  const project = "mcp-import", candidate = importCandidate(1, { suggestedScope: `project:${project}` });
  candidate.occurrences[0].project = project;
  await seedImport([candidate], project);
  const pass = claimPass({ project, repoDir: null, now: Date.parse(IMPORT_AT) })!;
  const caller = "conversation_import-curator" as const;
  const registry = new AgentRegistry(path.join(root, "fixture-registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  try {
    const snapshot = structuredClone(registry.readOnlySnapshot());
    snapshot.conversations[caller] = { id: caller, agentRole: "curator", projectOwnership: { project }, generations: [], continuityPaths: [] } as never;
    snapshot.receipts.fixture = { conversationId: caller, agentRole: "curator", clientAttemptId: pass.id, explicitProject: project, state: "completed", launchId: "fixture", artifactPath: null } as never;
    const dependencies: ViewerMcpDomainDependencies = { ...productionDomainDependencies, registrySnapshot: () => snapshot, curatorSnapshot: () => snapshot,
      curatorAdmission: async () => () => {}, callerAttribution: () => ({ kind: "agent", conversationId: caller, role: "curator" }), attentionAuthority: () => ({ kind: "worker", conversationId: caller, role: "curator" } as never) };
    const service = createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(dependencies, false, () => ({ registrySnapshot: () => snapshot } as never)));
    expect((await service.callTool("curate_rules", { clientRequestId: "import-read", action: "read", scope: "imports" })).ok).toBe(true);
    const rule = "Inspect current ownership before changing a shared worker.";
    const result = await service.callTool("curate_rules", { clientRequestId: "import-adopt", action: "apply", scopes: [{ scope: candidate.suggestedScope, revision: 0, order: [`adopt:${candidate.id}:0`] }], adopt: [{ candidate: candidate.id, occurrences: candidate.occurrences.map(o => o.id), parts: [{ to: candidate.suggestedScope, rule, why: "An imported note records a recurring ownership check." }], note: "Retain this check with its project readers." }] });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(lessonKnownValuesFile(), "utf8")).toContain(rule);
    const request = (origin = "http://localhost") => new NextRequest("http://localhost/api/role-memory", { method: "POST", headers: { Cookie: `llv_operator=${soloBrowserSession()}`, Origin: origin, host: "localhost", "Content-Type": "application/json" }, body: JSON.stringify({ project, action: "revert-pass", ruleId: pass.id }) });
    const live = await roleMemoryPost(request());
    expect(live.status).toBe(409); expect(await live.json()).toEqual({ error: "CURATE_LIVE" });
    patchPass(pass.id, { state: "succeeded", endedAt: "2026-10-19T00:00:01.000Z" });
    expect((await roleMemoryPost(request("https://other.example"))).status).toBe(403);
    expect(readPass(pass.id)?.revertedAt).toBeUndefined();
    // Discard the first acknowledgement; the same operator action reconciles it.
    expect((await roleMemoryPost(request())).status).toBe(200);
    const replay = await roleMemoryPost(request());
    expect(replay.status).toBe(200);
    const body = await replay.json();
    expect(body.undo).toMatchObject({ skipped: [], importUndo: { state: "undone", kept: 0, candidates: [{ candidate: candidate.id, state: "pending" }] } });
    expect(readPass(pass.id)?.revertedAt).toBeDefined();
    const { readImportCandidates } = await import("@/lib/memory/importStore");
    expect(readImportCandidates(IMPORT_ID).candidates[0].dispositions).toHaveLength(1);
  } finally { setAgentRegistryForTests(null); registry.close(); }
});


test.each(["read", "apply"] as const)("scheduled custody keeps SDK HTTP %s past the delivered wake boundary", async action => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("@/lib/memory/curation/custody.fixture");
  const { curatorRecoveryGuard } = await import("@/lib/memory/curation/admission");
  const admission = await import("@/lib/monitor/seatTickAdmissionSources");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { setMcpHttpDependenciesForTests } = await import("./http");
  const { POST } = await import("@/app/api/mcp/route");
  const { createHash } = await import("node:crypto");
  setSystemTime(new Date(CUSTODY_NOW));
  const f = scheduledCustodyFixture(root);
  setAgentRegistryForTests(f.registry);
  const scope = roleScope(CUSTODY_PROJECT, "builder");
  const id = roleMemoryCollection(true)!.boundedPatch(8, tx => {
    const id = newRuleId(tx), stamp = new Date(CUSTODY_NOW).toISOString();
    tx.put({ kind: "rule", id, scope, rule: "Read caller/owner/task identifiers before changing stored guidance.", why: "A previous edit used stale ownership evidence.", state: "active", hints: [], source: { project: CUSTODY_PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" }, createdAt: stamp, changedAt: stamp });
    tx.put({ kind: "scope", scope, revision: 1, active: [id], history: [] }); return id;
  });
  const clock = spyOn(admission, "defaultSeatTickAdmissionSources").mockImplementation(() => f.sources);
  let client: InstanceType<typeof Client> | undefined;
  let listener: ReturnType<typeof Bun.serve> | undefined;
  try {
    const { pass, capability } = await f.start();
    expect(f.launches).toBe(1);
    // Production attribution resolves the registry-minted capability. No caller
    // or curator-admission override is installed in the MCP domain dependencies.
    const service = createMcpToolService(viewerMcpBindings(), new MemoryMcpReceiptStore(), viewerMcpToolPolicy());
    setMcpHttpDependenciesForTests({ service: async () => service,
      conversationForCapability: value => f.registry.conversationIdForSpawnCapabilityDigest(createHash("sha256").update(value).digest("hex")) });
    listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => POST(new NextRequest(request)) });
    client = new Client({ name: "scheduled-custody", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listener.port}/api/mcp`), { requestInit: { headers: { "x-llv-spawn-capability": capability } } }));
    const call = async (args: Record<string, unknown>) => (await client!.callTool({ name: "curate_rules", arguments: args })).structuredContent;
    expect(await call({ action: "read", scope, clientRequestId: "fresh-read" })).toMatchObject({ ok: true, revision: 1, bound: ROLE_MEMORY_BOUND, rules: [{ id, readabilityHint: { needsRewrite: true, signals: ["slash-list"] } }] });
    f.setNow(CUSTODY_NOW + 20 * 60_000 + 1);
    if (action === "read") expect(await call({ action: "read", scope, clientRequestId: "aged-read" })).toMatchObject({ ok: true, revision: 1 });
    const args = { action: "apply", scopes: [{ scope, revision: 1, order: [id] }], rewrite: [{ id, rule: "Read current scope ownership before every stored edit.", note: "Retain the ownership check on each edit." }], clientRequestId: "aged-apply" };
    expect(await call(args)).toMatchObject({ ok: true });
    expect(await call(args)).toMatchObject({ ok: true, replayed: true });
    expect(readPass(pass.id)).toMatchObject({ state: "running", counts: { calls: 1, changed: 1, rewritten: 1 } });
    expect(await f.controller.reconcile(CUSTODY_PROJECT)).toBeNull();
    const guard = await curatorRecoveryGuard(pass.conversationId!, f.sources);
    guard();
    f.policy({ deployment: true });
    expect(await call({ action: "read", scope, clientRequestId: "policy-held-read" })).toMatchObject({ ok: false, details: { code: "CURATE_CALLER" } });
    expect(await call({ ...args, scopes: [{ scope, revision: 2, order: [id] }], clientRequestId: "policy-held-apply" })).toMatchObject({ ok: false, details: { code: "CURATE_CALLER" } });
    f.policy({ deployment: false });
    const rewritten = await call({ action: "read", scope, clientRequestId: "policy-cleared-read" });
    expect(rewritten).toMatchObject({ ok: true, revision: 2, bound: ROLE_MEMORY_BOUND, rules: [{ id, rule: "Read current scope ownership before every stored edit." }] });
    expect((rewritten as { rules: Record<string, unknown>[] }).rules[0]).not.toHaveProperty("readabilityHint");
    const { chooseSource } = await import("@/lib/memory/fixtures/source");
    chooseSource("engines");
    try {
      expect(await call({ action: "read", scope, clientRequestId: "memory-off-read" })).toMatchObject({ ok: false });
    } finally { chooseSource("unchosen"); }
    f.setNow(CUSTODY_NOW + 60 * 60_000);
    expect(await call(args)).toMatchObject({ ok: false, details: { code: "CURATE_CALLER" } });
    expect(readPass(pass.id)).toMatchObject({ state: "partial", failure: null, counts: { calls: 1, changed: 1 } });
  } finally {
    await client?.close(); listener?.stop(true);
    setMcpHttpDependenciesForTests(null); clock.mockRestore(); f.registry.close();
  }
});


/** All new cases use the exported HTTP route, SDK schema, production policy
 * and bindings with a registry-minted capability and the real custody guard. */
async function committedSdkFixture(store = new MemoryMcpReceiptStore(), seed?: (scope: string, id: string, project: string) => void) {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("@/lib/memory/curation/custody.fixture");
  const admission = await import("@/lib/monitor/seatTickAdmissionSources");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { setMcpHttpDependenciesForTests } = await import("./http");
  const { POST } = await import("@/app/api/mcp/route");
  const { createHash } = await import("node:crypto");
  setSystemTime(new Date(CUSTODY_NOW));
  const f = scheduledCustodyFixture(root);
  setAgentRegistryForTests(f.registry);
  const scope = roleScope(CUSTODY_PROJECT, "builder"), id = "r_sdk-commit-source";
  roleMemoryCollection(true)!.boundedPatch(8, tx => {
    const stamp = new Date(CUSTODY_NOW).toISOString();
    tx.put({ kind: "rule", id, scope, rule: "Inspect the current scope before committing stored guidance.", why: "A previous change used an obsolete scope revision.", state: "active", hints: [], source: { project: CUSTODY_PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" }, createdAt: stamp, changedAt: stamp });
    tx.put({ kind: "scope", scope, revision: 1, active: [id], history: [] });
  });
  seed?.(scope, id, CUSTODY_PROJECT);
  const clock = spyOn(admission, "defaultSeatTickAdmissionSources").mockImplementation(() => f.sources);
  const { pass, capability } = await f.start();
  const service = createMcpToolService(viewerMcpBindings(), store, viewerMcpToolPolicy());
  let afterAnswer: (() => void) | undefined;
  setMcpHttpDependenciesForTests({ service: async () => ({ async callTool(tool, args, context) {
    const result = await service.callTool(tool, args, context); afterAnswer?.(); return result;
  } }), conversationForCapability: value => f.registry.conversationIdForSpawnCapabilityDigest(createHash("sha256").update(value).digest("hex")) });
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => POST(new NextRequest(request)) });
  const client = new Client({ name: "curator-commit", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listener.port}/api/mcp`), { requestInit: { headers: { "x-llv-spawn-capability": capability } } }));
  } catch (error) { await client.close(); listener.stop(true); clock.mockRestore(); f.registry.close(); throw error; }
  const call = async (args: Record<string, unknown>) => {
    const answer = await client.callTool({ name: "curate_rules", arguments: args });
    if (!answer.structuredContent) throw new Error(JSON.stringify(answer));
    return answer.structuredContent as Record<string, unknown>;
  };
  const args = { action: "apply", clientRequestId: "committed-apply", scopes: [{ scope, revision: 1, order: [id] }],
    rewrite: [{ id, rule: "Check the current owner and scope before committing guidance.", note: "Keep the ownership check before the write." }] };
  return { f, pass, capability, id, scope, call, args, store, afterAnswer: (callback?: () => void) => { afterAnswer = callback; }, close: async () => {
    await client.close(); listener.stop(true); setMcpHttpDependenciesForTests(null); clock.mockRestore(); f.registry.close();
  } };
}

test("SDK curator can retain and layer all 513 active rules in one role-wide scope", async () => {
  const scope = "role:*:builder";
  const order = Array.from({ length: 513 }, (_, i) => `r_${i.toString(16).padStart(16, "0")}`);
  const f = await committedSdkFixture(undefined, (_, seedId) => {
    roleMemoryCollection()!.boundedPatch(600, tx => {
      const seed = tx.get(`r:${seedId}`);
      if (seed?.kind !== "rule") throw Error("missing fixture rule");
      order.forEach((id, i) => tx.put({ ...seed, id, scope, rule: `Check the ledger for record ${String(i).padStart(3, "0")}.` }));
      tx.put({ kind: "scope", scope, revision: 1, active: order.slice().reverse(), history: [] });
    });
  });
  try {
    const layer = [{ id: order[0], layer: "principle" }];
    const scopes = [{ scope, revision: 1, order }];
    const args = { action: "apply", clientRequestId: "full-role-order", scopes, layer };
    const schema = TOOL_INPUT_SCHEMAS.curate_rules;
    expect(schema.safeParse({ ...args, layer: order.map(id => ({ id, layer: "practice" })) }).success).toBe(true);
    expect(schema.safeParse({ ...args, scopes: [{ scope, revision: 1, order: order.concat(order, order) }] }).success).toBe(false);
    expect(schema.safeParse({ ...args, layer: Array(2000).fill(layer[0]) }).success).toBe(false);
    expect(await f.call({ ...args, clientRequestId: "incomplete-role-order", scopes: [{ scope, revision: 1, order: order.slice(1) }] }))
      .toMatchObject({ ok: false, details: { code: "CURATE_PARTITION" } });
    expect(await f.call(args)).toMatchObject({ ok: true, counts: { changed: 1, archived: 0 } });
    expect(readPass(f.pass.id)!.counts.changed).toBe(1);
    expect(roleMemoryCollection()!.get(`s:${scope}`)).toMatchObject({ revision: 2, active: order.slice().reverse() });
    expect(roleMemoryCollection()!.get(`r:${order[0]}`)).toMatchObject({ layer: "principle" });
  } finally { await f.close(); }
});

test("SDK curator reads a live-sized backlog of budget archives at a deliberate pace and commits the scope", async () => {
  const { CUSTODY_NOW } = await import("@/lib/memory/curation/custody.fixture");
  const { readAttribution } = await import("@/lib/readAttribution");
  const viewSource = await import("@/lib/memory/roleViewSource");
  const at = new Date(CUSTODY_NOW).toISOString();
  const archiveIds = Array.from({ length: 1_261 }, (_, i) => `r_archive-${String(i).padStart(4, "0")}`);
  const extraActive = Array.from({ length: 67 }, (_, i) => `r_active-${String(i).padStart(2, "0")}`);
  const baseRule = {
    kind: "rule" as const, rule: "Read the current scope before applying the recorded change. ".repeat(5).trim(),
    why: "The scope revision records the evidence used to authorize the change.", hints: [], createdAt: at, changedAt: at,
  };
  const f = await committedSdkFixture(undefined, (scope, id, project) => {
    roleMemoryCollection()!.boundedPatch(1_400, tx => {
      const source = { project, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_fixture" as const };
      for (const id of extraActive) tx.put({ ...baseRule, id, scope, source, state: "active" });
      for (const id of archiveIds) tx.put({ ...baseRule, id, scope, source, state: "archived", reason: "budget" });
      tx.put({ kind: "scope", scope, revision: 1, active: [id, ...extraActive], history: [] });
    });
  });
  const usageReads = spyOn(viewSource, "ruleUsageCounts");
  try {
    const started = performance.now();
    const inventory = await f.call({ action: "read", clientRequestId: "large-inventory" });
    const listed = (inventory.scopes as Array<{ scope: string; chars: number; revision: number }>).find(row => row.scope === f.scope)!;
    expect(listed).toMatchObject({ revision: 1, active: 68, left: archiveIds.length, bound: ROLE_MEMORY_BOUND });
    expect(listed.chars).toBeGreaterThan(ROLE_MEMORY_BOUND);
    expect(inventory.budgetSweep).toContainEqual({ scope: f.scope, candidates: 64 });

    const read = (clientRequestId: string, cursor?: string) =>
      f.call({ action: "read", scope: f.scope, clientRequestId, ...(cursor ? { cursor } : {}) });
    let page = await read("large-first-page"), pages = 0, reviewPages = 0;
    const firstCursor = page.cursor as string;
    const active: string[] = [], archived: string[] = [], candidates: string[] = [];
    const authorityBytes = () => readAttribution.snapshot(30_000).operations.find(row => row.name === "memory.curation-authority")?.decodedJsonBytes ?? 0;
    const before = authorityBytes();
    let now = CUSTODY_NOW + 6 * 60_000;
    for (;;) {
      expect(page).toMatchObject({ ok: true, pass: f.pass.id, scope: f.scope, revision: listed.revision });
      expect(page.cursorReset).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(24_000);
      for (const rule of page.rules as Array<{ id: string; kind: string; reason?: string; sweepCandidate?: boolean }>) {
        if (rule.sweepCandidate) candidates.push(rule.id);
        if (rule.kind === "active") active.push(rule.id);
        else {
          expect(rule).toMatchObject({ kind: "left", reason: "budget" });
          archived.push(rule.id);
        }
      }
      if (page.reviewComplete && !reviewPages) {
        expect(candidates).toEqual(archiveIds.slice(0, 64));
        reviewPages = pages + 1;
      }
      if (!page.cursor) break;
      if (++pages > 200) throw Error("scope pagination did not end");
      f.f.setNow(now);
      setSystemTime(new Date(now));
      now += 10_000;
      page = await read(`large-page-${pages}`, page.cursor as string);
    }
    expect(active).toEqual([...extraActive].reverse().concat(f.id));
    expect(archived).toEqual(archiveIds);
    expect(candidates).toEqual(archiveIds.slice(0, 64));
    const elapsed = performance.now() - started;
    console.info(`Curator inventory and ${pages + 1} pages in ${Math.round(elapsed)} ms, review complete after ${reviewPages} pages`);
    expect(elapsed).toBeLessThan(30_000);
    expect(reviewPages).toBeGreaterThan(0);
    expect(reviewPages).toBeLessThan(pages);
    expect(usageReads).toHaveBeenCalledTimes(1);
    expect(authorityBytes() - before).toBeLessThan(128 * 1024);

    roleMemoryCollection()!.boundedPatch(2, tx => tx.put({
      kind: "request", pipelineId: "usage-fixture", stageId: "build", attempt: 1, project: f.pass.project, roleId: "builder",
      conversationId: "conversation_fixture", at, ruleIds: [], none: "No new rule.", applied: [active[0]!],
    }));
    const refreshed = await read("refreshed-usage");
    expect((refreshed.rules as unknown[])[0]).toMatchObject({ id: active[0], applied: 1 });
    expect(await read("same-order-after-usage", firstCursor)).toMatchObject({ ok: true, revision: 1 });

    // Foreign comparisons can move the offset independently of the local revision.
    const foreign = roleScope("curator-comparison", "builder");
    roleMemoryCollection()!.boundedPatch(2, tx => {
      const source = tx.get(`r:${f.id}`);
      if (source?.kind !== "rule") throw Error("missing fixture rule");
      tx.put({ ...source, scope: foreign, id: "r_comparison" });
    });
    expect(await read("changed-comparisons", firstCursor)).toMatchObject({ ok: false, details: { code: "CURATE_STALE" } });

    const restored = candidates[0]!;
    expect(await f.call({ action: "apply", clientRequestId: "invalid-archive",
      scopes: [{ scope: f.scope, revision: listed.revision, order: active }],
      archive: [{ id: restored, reason: "stale", note: "The rule is already archived." }],
    })).toMatchObject({ ok: false, details: { code: "CURATE_INVALID" } });
    expect(await f.call({ action: "apply", clientRequestId: "large-dispositions",
      scopes: [{ scope: f.scope, revision: listed.revision, order: [...active.slice(0, 40), restored] }],
      archive: active.slice(40).map(id => ({ id, reason: "stale", note: "The retained guidance covers this scope check." })),
      restore: [restored],
      reviewArchive: candidates.slice(1).map(id => ({ id, reason: "stale", note: "The earlier procedure has been retired." })),
    })).toMatchObject({ ok: true, disposition: "committed", revisions: [{ scope: f.scope, input: 1, result: 2 }],
      counts: { calls: 1, archived: 28, restored: 1 } });
    const revised = await read("large-revised");
    expect(revised).toMatchObject({ ok: true, revision: 2 });
    expect(Number(revised.chars)).toBeLessThanOrEqual(ROLE_MEMORY_BOUND);
    expect(await read("stale-large-cursor", firstCursor)).toMatchObject({ ok: false, details: { code: "CURATE_STALE" } });
  } finally { usageReads.mockRestore(); await f.close(); }
}, 35_000);

test("SDK lost acknowledgement replays the immutable editorial disposition after a later write", async () => {
  const f = await committedSdkFixture();
  try {
    const first = await f.call(f.args);
    expect(first).toMatchObject({ ok: true, disposition: "committed", revisions: [{ scope: f.scope, input: 1, result: 2 }], placeholders: {}, counts: { calls: 1, rewritten: 1 }, maintenance: { counts: "complete", knownValues: "complete", cleanup: "complete" } });
    const held = roleMemoryCollection()!;
    const committed = held.snapshot();
    expect(await f.call(f.args)).toEqual({ ...first, replayed: true });
    expect(held.snapshot()).toEqual(committed);
    expect(await f.call({ ...f.args, clientRequestId: "later-apply", scopes: [{ scope: f.scope, revision: 2, order: [f.id] }], rewrite: [{ id: f.id, rule: "Verify scope membership again before changing stored guidance.", note: "Retain this subsequent scope membership check." }] })).toMatchObject({ ok: true });
    const later = held.snapshot();
    expect(await f.call(f.args)).toEqual({ ...first, replayed: true });
    expect(held.snapshot()).toEqual(later);
    expect(await f.call({ ...f.args, clientRequestId: "new-stale-plan" })).toMatchObject({ ok: false, details: { code: "CURATE_STALE" } });
    expect(readPass(f.pass.id)!.counts.calls).toBe(2);
  } finally { await f.close(); }
});

test.each(["text", "note", "revision", "order", "target", "operation"])("SDK same-key changed %s conflicts without an effect", async field => {
  const f = await committedSdkFixture();
  try {
    expect(await f.call(f.args)).toMatchObject({ ok: true, disposition: "committed" });
    const before = roleMemoryCollection()!.snapshot();
    const changed = structuredClone(f.args);
    if (field === "text") changed.rewrite[0].rule = "Check the current scope revision before every stored guidance edit.";
    if (field === "note") changed.rewrite[0].note = "Retain this guidance at the receiving boundary.";
    if (field === "revision") changed.scopes[0].revision++;
    if (field === "order") changed.scopes[0].order = [];
    if (field === "target") changed.scopes[0].scope = "machine";
    if (field === "operation") changed.rewrite = [];
    expect(await f.call(changed)).toMatchObject({ ok: false, code: "idempotency_conflict" });
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
  } finally { await f.close(); }
});

test.each(["counts", "known-values", "cleanup"])("SDK postcommit %s failure reports commit once with pending maintenance", async fault => {
  const f = await committedSdkFixture();
  const storeModule = await import("@/lib/memory/curation/store");
  const privacy = await import("@/lib/memory/privacy");
  const { StateLockDeferredError } = await import("@/lib/state/lockWait");
  let restore = () => {};
  try {
    if (fault === "counts") {
      const original = storeModule.patchPass;
      const mock = spyOn(storeModule, "patchPass").mockImplementation((id, patch) => {
        if (patch.counts && roleMemoryCollection()!.get(`s:${f.scope}`)?.kind === "scope") throw new StateLockDeferredError("fixture count persistence deferred");
        return original(id, patch);
      }); restore = () => mock.mockRestore();
    } else if (fault === "known-values") {
      fs.mkdirSync(path.dirname(lessonKnownValuesFile()), { recursive: true });
      fs.writeFileSync(lessonKnownValuesFile(), "The previous generated snapshot predates this editorial edit.\n");
      const mock = spyOn(privacy, "refreshCurationKnownValuesAsync").mockRejectedValue(new Error("fixture known-values unavailable"));
      restore = () => mock.mockRestore();
    } else {
      const held = roleMemoryCollection()! as unknown as { releaseLeaseSync(token: string): void };
      const original = held.releaseLeaseSync.bind(held);
      const mock = spyOn(held, "releaseLeaseSync").mockImplementation(token => { original(token); throw new Error("fixture postcommit cleanup refusal"); });
      restore = () => mock.mockRestore();
    }
    const first = await f.call(f.args);
    expect(first).toMatchObject({ ok: true, disposition: "committed", counts: { calls: 1, rewritten: 1 }, maintenance: { [fault === "known-values" ? "knownValues" : fault]: "pending" } });
    const snapshot = roleMemoryCollection()!.snapshot();
    restore(); restore = () => {};
    expect(await f.call(f.args)).toEqual({ ...first, replayed: true });
    expect(roleMemoryCollection()!.snapshot()).toEqual(snapshot);
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
    if (fault === "known-values") {
      expect(fs.existsSync(lessonKnownValuesFile())).toBe(false);
      const check = Bun.spawn([process.execPath, "scripts/privacy-publication-gate.ts", "--require-known-values", "--paths", "package.json"], {
        env: { ...process.env, LLV_PRIVACY_KNOWN_VALUES_FILE: lessonKnownValuesFile(), LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: path.resolve("scripts/privacy-known-value-fingerprints.json") }, stdout: "pipe", stderr: "pipe",
      });
      const [exit, output, errors] = await Promise.all([check.exited, new Response(check.stdout).text(), new Response(check.stderr).text()]);
      expect(exit).not.toBe(0); expect(output + errors).toMatch(/known|configuration|unavailable/i);
    }
  } finally { restore(); await f.close(); }
});

test("SDK authority lost after commit withholds contents, then original authority recovers the saved result", async () => {
  const f = await committedSdkFixture();
  const privacy = await import("@/lib/memory/privacy");
  const original = privacy.refreshCurationKnownValuesAsync;
  const refresh = spyOn(privacy, "refreshCurationKnownValuesAsync").mockImplementation(async () => {
    await original(); f.f.policy({ deployment: true });
  });
  try {
    const refused = await f.call(f.args);
    expect(refused).toMatchObject({ ok: false, details: { code: "CURATE_CALLER" } });
    expect(refused).not.toHaveProperty("operationId");
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
    expect(await f.call(f.args)).toMatchObject({ ok: false });
    f.f.policy({ deployment: false });
    refresh.mockRestore();
    expect(await f.call(f.args)).toMatchObject({ ok: true, replayed: true, disposition: "committed", counts: { calls: 1 } });
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
  } finally { refresh.mockRestore(); await f.close(); }
});

test("SDK legacy UNKNOWN and missing witnesses remain UNKNOWN without a new apply", async () => {
  const store = new MemoryMcpReceiptStore();
  const f = await committedSdkFixture(store);
  try {
    await store.claim(`curate_rules:${f.args.clientRequestId}`, requestDigest("curate_rules", f.args), "durable");
    const before = roleMemoryCollection()!.snapshot();
    expect(await f.call(f.args)).toMatchObject({ ok: false, code: "outcome_unknown", details: { outcome: "unknown" } });
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(readPass(f.pass.id)!.counts.calls).toBe(0);
    expect(await f.call({ ...f.args, clientRequestId: "fresh-independent" })).toMatchObject({ ok: true });
  } finally { await f.close(); }
});


test.each([
  ["before-complete", "split"], ["after-complete", "split"],
  ["before-complete", "adopt"], ["after-complete", "adopt"],
  ["after-commit", "split"], ["after-commit", "adopt"],
] as const)("SDK %s process loss recovers original %s ids after an actual service restart", async (crash, kind) => {
  const candidate = importCandidate(1, { suggestedScope: "project:scheduled-custody-fixture" });
  candidate.occurrences[0].project = "scheduled-custody-fixture";
  if (kind === "adopt") await seedImport([candidate], "scheduled-custody-fixture");
  const f = await committedSdkFixture();
  const { CUSTODY_NOW } = await import("@/lib/memory/curation/custody.fixture");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const clients: InstanceType<typeof Client>[] = [];
  const start = async (generation: string, phase?: typeof crash) => {
    const configPath = path.join(root, `curator-${generation}.json`), portFile = path.join(root, `port-${generation}`), marker = path.join(root, `commit-${generation}`);
    fs.writeFileSync(configPath, JSON.stringify({ root, seatId: f.f.seatId, now: CUSTODY_NOW, portFile, marker, crash: phase }));
    const child = ownFixtureChild(Bun.spawn([process.execPath, path.join(import.meta.dir, "receiptStoreProbeChild.ts"), "curator-http", configPath], { env: { ...process.env }, stdout: "ignore", stderr: "inherit" }));
    await awaitFixtureFile(portFile);
    const client = new Client({ name: "curator-restart", version: "1" }); clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${fs.readFileSync(portFile, "utf8")}/api/mcp`), { requestInit: { headers: { "x-llv-spawn-capability": f.capability } } }));
    return { child, client, marker };
  };
  try {
    if (kind === "adopt") expect(await f.call({ action: "read", scope: "imports", clientRequestId: "restart-import-read" })).toMatchObject({ ok: true });
    const args = kind === "adopt" ? { action: "apply", clientRequestId: "restart-adopt", scopes: [{ scope: candidate.suggestedScope, revision: 0, order: [`adopt:${candidate.id}:0`] }],
      adopt: [{ candidate: candidate.id, occurrences: candidate.occurrences.map(o => o.id), parts: [{ to: candidate.suggestedScope, rule: "Verify current ownership immediately before changing shared state.", why: "A retained import records a recurring ownership check." }], note: "Retain this check with its project readers." }] }
      : { action: "apply", clientRequestId: "restart-split", scopes: [{ scope: f.scope, revision: 1, order: [f.id, `split:${f.id}:1`] }], split: [{ id: f.id,
      parts: [{ to: f.scope, rule: "Read the current scope before preparing stored guidance." }, { to: f.scope, rule: "Recheck current ownership immediately before the stored edit." }], note: "Keep preparation and commit checks independently readable." }] };
    if (crash === "after-commit") {
      const { refreshLessonKnownValues } = await import("@/lib/memory/roleStore");
      refreshLessonKnownValues();
      expect(fs.existsSync(lessonKnownValuesFile())).toBe(true);
    }
    const first = await start("first", crash);
    const lost = first.client.callTool({ name: "curate_rules", arguments: args }).catch(() => null);
    await awaitFixtureFile(first.marker);
    expect(await first.child.exited).toBe(79);
    await lost;
    const saved = JSON.parse(fs.readFileSync(first.marker, "utf8"));
    const committed = crash === "after-commit" ? { ...saved, ok: true, toolName: "curate_rules", clientRequestId: args.clientRequestId, replayed: false } : saved;
    if (crash === "after-commit") {
      expect(committed).toMatchObject({ maintenance: { counts: "pending", knownValues: "pending", cleanup: "pending" } });
      expect(fs.existsSync(lessonKnownValuesFile())).toBe(false);
      const gate = ownFixtureChild(Bun.spawn([process.execPath, "scripts/privacy-publication-gate.ts", "--require-known-values", "--paths", "package.json"], {
        env: { ...process.env, LLV_PRIVACY_KNOWN_VALUES_FILE: lessonKnownValuesFile(), LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: path.resolve("scripts/privacy-known-value-fingerprints.json") }, stdout: "pipe", stderr: "pipe",
      }));
      const [exit, output, errors] = await Promise.all([gate.exited, new Response(gate.stdout).text(), new Response(gate.stderr).text()]);
      expect(exit).toBe(1); expect(output + errors).toContain("configuration_error");
    }
    expect(committed).toMatchObject({ ok: true, disposition: "committed", counts: { calls: 1, split: kind === "split" ? 1 : 0 } });
    const snapshot = roleMemoryCollection()!.snapshot();
    const second = await start("second");
    expect(second.child.pid).not.toBe(first.child.pid);
    const replay = (await second.client.callTool({ name: "curate_rules", arguments: args })).structuredContent;
    expect(replay).toEqual({ ...committed, replayed: true });
    expect(roleMemoryCollection()!.snapshot()).toEqual(snapshot);
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
    if (kind === "adopt") {
      const { candidateById } = await import("@/lib/memory/importCuration");
      expect(candidateById(IMPORT_ID, candidate.id)!.dispositions).toHaveLength(1);
    }
    expect((await second.client.callTool({ name: "curate_rules", arguments: { ...args, clientRequestId: "independent-stale" } })).structuredContent).toMatchObject({ ok: false, details: { code: "CURATE_STALE" } });
  } finally { for (const client of clients) await client.close(); await reapFixtureChildren(); await f.close(); }
}, 30_000);


test.each(["fresh", "replay", "read"])("SDK %s disclosure rechecks authority after the service await", async mode => {
  const f = await committedSdkFixture();
  try {
    if (mode === "replay") expect(await f.call(f.args)).toMatchObject({ ok: true });
    f.afterAnswer(() => f.f.policy({ deployment: true }));
    const args = mode === "read" ? { action: "read", scope: f.scope, clientRequestId: "late-read-authority" } : f.args;
    const refused = await f.call(args);
    expect(refused).toMatchObject({ ok: false, details: { code: "CURATE_CALLER" } });
    expect(refused).not.toHaveProperty("operationId"); expect(refused).not.toHaveProperty("rules");
    f.afterAnswer(); f.f.policy({ deployment: false });
    if (mode !== "read") {
      expect(await f.call(f.args)).toMatchObject({ ok: true, disposition: "committed" });
      expect(readPass(f.pass.id)!.counts.calls).toBe(1);
    }
  } finally { await f.close(); }
});

test("SDK authority replacement after receipt claim refuses before any editorial effect", async () => {
  const store = new MemoryMcpReceiptStore();
  const f = await committedSdkFixture(store);
  const original = store.claim.bind(store);
  const claim = spyOn(store, "claim").mockImplementation((...args) => {
    const result = original(...args); f.f.policy({ deployment: true }); return result;
  });
  try {
    const before = roleMemoryCollection()!.snapshot();
    expect(await f.call(f.args)).toMatchObject({ ok: false, details: { code: "CURATE_CALLER" } });
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    claim.mockRestore(); f.f.policy({ deployment: false });
    expect(await f.call(f.args)).toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(await f.call({ ...f.args, clientRequestId: "new-independent-owner" })).toMatchObject({ ok: true });
  } finally { claim.mockRestore(); await f.close(); }
});

test("SDK accepts four feasible scopes above the advisory aggregate and refuses a fitting budget archive", async () => {
  const f = await committedSdkFixture();
  try {
    const scopes = [f.scope, "role:*:builder", "project:scheduled-custody-fixture", "machine"];
    const ids = scopes.map((_, index) => `r_aggregate-${index}`);
    roleMemoryCollection()!.boundedPatch(16, tx => {
      for (const [index, scope] of scopes.entries()) {
        const source = roleMemoryCollection()!.get(`r:${f.id}`);
        if (source?.kind !== "rule") throw Error("missing source");
        tx.put({ ...source, id: ids[index], scope, rule: "Перевіряй поточного власника перед зміною збережених правил. ".repeat(70) });
        tx.put({ kind: "scope", scope, active: [ids[index]], revision: 1, history: [] });
      }
    });
    const { scopeChars } = await import("@/lib/memory/roleConsolidate");
    let aggregate = 0;
    for (const [index, scope] of scopes.entries()) {
      const read = await f.call({ action: "read", scope, clientRequestId: `aggregate-read-${index}` });
      expect(read).toMatchObject({ ok: true, bound: scopeBound(scope) });
      const rule = roleMemoryCollection()!.get(`r:${ids[index]}`);
      if (rule?.kind !== "rule") throw Error("missing aggregate rule");
      expect(scopeChars([rule])).toBeLessThan(scopeBound(scope));
      aggregate += Buffer.byteLength(rule.rule);
    }
    expect(aggregate).toBeGreaterThan(16_000);
    expect(await f.call({ action: "apply", clientRequestId: "feasible-scopes", scopes: scopes.map((scope, index) => ({ scope, revision: 1, order: [ids[index]] })) })).toMatchObject({ ok: true, disposition: "committed" });
    expect(await f.call({ action: "apply", clientRequestId: "fitting-archive", scopes: [{ scope: f.scope, revision: 2, order: [] }], archive: [{ id: ids[0], reason: "budget", note: "Try to reduce the combined advisory total." }] })).toMatchObject({ ok: false, details: { code: "CURATE_BUDGET" } });
  } finally { await f.close(); }
});


test.each(["conversation", "project", "pass", "role", "ended", "host", "policy", "memory"])("SDK saved result denies changed %s authority without editorial writes", async change => {
  const f = await committedSdkFixture();
  const { chooseSource } = await import("@/lib/memory/fixtures/source");
  try {
    expect(await f.call(f.args)).toMatchObject({ ok: true, disposition: "committed" });
    const before = roleMemoryCollection()!.snapshot();
    const writer = f.f.registry as unknown as { mutate<T>(write: (snapshot: RegistryFile) => T): T };
    if (["conversation", "project", "pass", "role"].includes(change)) writer.mutate(snapshot => {
      const receipt = Object.values(snapshot.receipts).find(row => row.clientAttemptId === f.pass.id)!;
      const conversation = snapshot.conversations[f.pass.conversationId!];
      if (change === "conversation") receipt.conversationId = f.f.seatId as `conversation_${string}`;
      if (change === "project") { receipt.explicitProject = "other-project"; conversation.projectOwnership = { project: "other-project" } as never; }
      if (change === "pass") receipt.clientAttemptId = "curate_other-pass";
      if (change === "role") conversation.agentRole = "builder";
    });
    if (change === "ended") patchPass(f.pass.id, { state: "succeeded", endedAt: "2026-10-20T12:00:01.000Z" });
    if (change === "host") f.f.seat.seatEpoch++;
    if (change === "policy") f.f.policy({ curatorEnabled: false });
    if (change === "memory") chooseSource("engines");
    const answer = await f.call(f.args);
    expect(answer).toMatchObject({ ok: false });
    expect(answer).not.toHaveProperty("operationId"); expect(answer).not.toHaveProperty("placeholders");
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  } finally { chooseSource("unchosen"); await f.close(); }
});


test.each(["first edit", "after a commit"])("SDK refused edit keeps its scope open even when a peer owns the writer afterwards (%s)", async scenario => {
  const f = await committedSdkFixture();
  const { Database } = await import("bun:sqlite");
  const { settle } = await import("@/lib/memory/curation/admission");
  const { SqliteStateCollection } = await import("@/lib/state/sqliteStateStore");
  const peer = new Database(path.join(root, "state.sqlite"));
  const original = SqliteStateCollection.commitPatchesSync;
  let locked = false, intervened = false;
  const release = () => { if (locked) { peer.exec("ROLLBACK"); locked = false; } };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const commit = spyOn(SqliteStateCollection, "commitPatchesSync").mockImplementation((patches, options) => {
    try { return original(patches, options); }
    catch (error) {
      if ((error as { code?: string }).code === "CURATE_STALE" && !intervened) {
        peer.exec("BEGIN IMMEDIATE");
        intervened = locked = true;
        timer = setTimeout(release, 80);
      }
      throw error;
    }
  });
  try {
    expect(await f.call({ clientRequestId: "edits-list", action: "read" })).toMatchObject({ ok: true, reviewScopes: [f.scope] });
    expect(await f.call({ clientRequestId: "edits-read", action: "read", scope: f.scope })).toMatchObject({ ok: true, reviewComplete: true });
    if (scenario === "after a commit") expect(await f.call(f.args)).toMatchObject({ ok: true, disposition: "committed" });
    const changed = await f.call({ ...f.args, clientRequestId: "edits-refused", scopes: [{ scope: f.scope, revision: 41, order: [f.id] }] });
    release();
    expect(changed).toMatchObject({ ok: false, details: { code: "CURATE_STALE" } });
    expect(intervened).toBe(true);
    settle(f.pass, { sources: f.f.sources, archive: () => {} }, null);
    const settled = readPass(f.pass.id)!;
    expect(settled.outcome).toBe("partial");
    expect(settled.unfinished).toEqual([f.scope]);
    expect(settled.checkpoint).toEqual({});
  } finally { clearTimeout(timer); release(); commit.mockRestore(); peer.close(); await f.close(); }
}, 30_000);

test("SDK refuses unavailable actions before recording edit intent and accepts an ordinary apply", async () => {
  const f = await committedSdkFixture();
  try {
    const before = roleMemoryCollection()!.snapshot(), pass = readPass(f.pass.id)!;
    const other = "r_0000000000000002", ids = [f.id, other], note = "The two examples mention different situations.";
    const cases = [
      { temporary: [{ id: f.id, until: "2027-10-12T12:00:00Z", covers: [other], note }] },
      { link: [{ ids, note }] },
      { conflict: [{ ids, note }] },
      { merge: [{ into: f.id, from: [other], rule: "Read the current rule before writing to either scope.", note,
        situations: [{ id: f.id, text: "Read the current rule" }, { id: other, text: "either scope" }] }] },
    ];
    for (const [i, change] of cases.entries()) {
      expect(await f.call({ action: "apply", clientRequestId: "closed-action-" + i, scopes: f.args.scopes, ...change }))
        .toMatchObject({ ok: false, details: { code: i === 0 ? "TEMPORARY_RULES_PAUSED" : "RULE_ACTION_PAUSED" } });
      expect(roleMemoryCollection()!.snapshot()).toEqual(before);
      expect(readPass(f.pass.id)!.evidence).toEqual(pass.evidence);
      expect(readPass(f.pass.id)!.counts).toEqual(pass.counts);
    }
    expect(await f.call(f.args)).toMatchObject({ ok: true, disposition: "committed", counts: { calls: 1 } });
  } finally { await f.close(); }
});

test("SDK pre-admission deferral retries safely and commits one editorial call", async () => {
  const f = await committedSdkFixture();
  const { SqliteStateCollection } = await import("@/lib/state/sqliteStateStore");
  const { StateLockDeferredError } = await import("@/lib/state/lockWait");
  const original = SqliteStateCollection.commitPatchesSync;
  let attempts = 0;
  const commit = spyOn(SqliteStateCollection, "commitPatchesSync").mockImplementation((patches, options) => {
    if (++attempts === 1) throw new StateLockDeferredError("fixture curator admission");
    return original(patches, options);
  });
  try {
    expect(await f.call(f.args)).toMatchObject({ ok: true, disposition: "committed", counts: { calls: 1 } });
    expect(attempts).toBe(2);
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
  } finally { commit.mockRestore(); await f.close(); }
});

test("SDK owner loss at final transaction admission rolls rules, history and witness back", async () => {
  const f = await committedSdkFixture();
  const { SqliteStateCollection } = await import("@/lib/state/sqliteStateStore");
  const original = SqliteStateCollection.commitPatchesSync;
  const commit = spyOn(SqliteStateCollection, "commitPatchesSync").mockImplementation((patches, options) => original(patches, { ...options,
    beforeCommit: () => { f.f.policy({ deployment: true }); options?.beforeCommit?.(); },
  }));
  try {
    const before = roleMemoryCollection()!.snapshot();
    expect(await f.call(f.args)).toMatchObject({ ok: false, details: { code: "CURATE_CALLER" } });
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(curationCollection()!.keyRange("o:", "o;", 2)).toEqual([]);
    commit.mockRestore(); f.f.policy({ deployment: false });
    expect(await f.call(f.args)).toMatchObject({ ok: false, code: "outcome_unknown" });
    expect(await f.call({ ...f.args, clientRequestId: "fresh-after-rollback" })).toMatchObject({ ok: true });
  } finally { commit.mockRestore(); await f.close(); }
});

test("SDK final admission sees a concurrent scope writer and refuses its stale new-key plan", async () => {
  const f = await committedSdkFixture();
  const { SqliteStateCollection } = await import("@/lib/state/sqliteStateStore");
  const original = SqliteStateCollection.commitPatchesSync;
  const held = roleMemoryCollection()!;
  let intervened = false;
  const commit = spyOn(SqliteStateCollection, "commitPatchesSync").mockImplementation((patches, options) => {
    if (!intervened) {
      intervened = true;
      held.boundedPatch(2, tx => {
        const row = tx.get(`s:${f.scope}`);
        if (row?.kind === "scope") tx.put({ ...row, revision: row.revision + 1 });
      });
    }
    return original(patches, options);
  });
  try {
    expect(await f.call(f.args)).toMatchObject({ ok: false, details: { code: "CURATE_STALE" } });
    const row = held.get(`r:${f.id}`);
    expect(row).toMatchObject({ rule: "Inspect the current scope before committing stored guidance." });
    expect(curationCollection()!.keyRange("o:", "o;", 2)).toEqual([]);
    expect(readPass(f.pass.id)!.counts.calls).toBe(0);
  } finally { commit.mockRestore(); await f.close(); }
});


test.each(["missing", "unreadable", "unbound"])("SDK %s witness keeps the MCP receipt and editorial state unchanged", async fault => {
  const store = new MemoryMcpReceiptStore();
  const f = await committedSdkFixture(store);
  let restore = () => {};
  try {
    const first = await f.call(f.args);
    expect(first).toMatchObject({ ok: true, disposition: "committed" });
    const key = `curate_rules:${f.args.clientRequestId}`, receipt = store.lookup(key);
    const before = roleMemoryCollection()!.snapshot();
    const collection = curationCollection()!, rowKey = `o:${first.operationId}`;
    const witness = collection.get(rowKey);
    expect(witness?.kind).toBe("operation");
    expect(JSON.stringify(witness)).not.toContain(f.args.rewrite[0].rule);
    expect(JSON.stringify(witness)).not.toContain(f.args.rewrite[0].note);
    if (fault === "missing") collection.patchSync(() => ({ records: [], deleteKeys: [rowKey] }));
    if (fault === "unbound" && witness?.kind === "operation") collection.boundedPatch(2, tx => tx.put({ ...witness, conversationId: "conversation_other-curator" }));
    if (fault === "unreadable") {
      const original = collection.get.bind(collection);
      const read = spyOn(collection, "get").mockImplementation(key => {
        if (key === rowKey) throw new Error("fixture witness storage unreadable");
        return original(key);
      }); restore = () => read.mockRestore();
    }
    const result = await f.call(f.args);
    expect(result).toMatchObject({ ok: false });
    if (fault !== "unbound") expect(result).toMatchObject({ code: "outcome_unknown", details: { outcome: "unknown" } });
    expect(result).not.toHaveProperty("operationId"); expect(result).not.toHaveProperty("placeholders");
    expect(store.lookup(key)).toEqual(receipt);
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
  } finally { restore(); await f.close(); }
});


test.each(["a", "ї", "😀"])("SDK enforces the rendered %s codepoint boundary on keyed apply", async char => {
  const f = await committedSdkFixture();
  try {
    const held = roleMemoryCollection()!;
    const source = held.get(`r:${f.id}`);
    if (source?.kind !== "rule") throw Error("missing boundary source");
    const overhead = Array.from(`- [${f.id}] `).length;
    held.boundedPatch(2, tx => tx.put({ ...source, rule: char.repeat(ROLE_MEMORY_BOUND - overhead) }));
    const plan = { action: "apply", clientRequestId: "boundary-exact", scopes: [{ scope: f.scope, revision: 1, order: [f.id] }] };
    expect(await f.call(plan)).toMatchObject({ ok: true, disposition: "committed", revisions: [{ scope: f.scope, input: 1, result: 2 }] });
    const current = held.get(`r:${f.id}`);
    if (current?.kind !== "rule") throw Error("missing committed boundary source");
    held.boundedPatch(2, tx => tx.put({ ...current, rule: current.rule + char }));
    expect(await f.call({ ...plan, clientRequestId: "boundary-overflow", scopes: [{ scope: f.scope, revision: 2, order: [f.id] }] })).toMatchObject({ ok: false, details: { code: "CURATE_BOUND" } });
    expect(await f.call(plan)).toMatchObject({ ok: true, replayed: true, revisions: [{ scope: f.scope, input: 1, result: 2 }] });
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
  } finally { await f.close(); }
});


test("SDK canonical project succession preserves the original operation without replaying editorial work", async () => {
  const f = await committedSdkFixture();
  const { persistProjectAliases, resetProjectAliasesForTests } = await import("@/lib/projects/aliases");
  try {
    const first = await f.call(f.args);
    expect(first).toMatchObject({ ok: true, disposition: "committed" });
    const before = roleMemoryCollection()!.snapshot();
    expect(persistProjectAliases([{ source: "scheduled-custody-fixture", target: "renamed-custody-fixture", displayName: "renamed-custody-fixture" }])).toBe(true);
    resetProjectAliasesForTests();
    expect(await f.call(f.args)).toEqual({ ...first, replayed: true });
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  } finally { resetProjectAliasesForTests(); await f.close(); }
});


test("SDK duplicate during held maintenance reads the commit without joining or redispatching the original", async () => {
  const f = await committedSdkFixture();
  const privacy = await import("@/lib/memory/privacy");
  const original = privacy.refreshCurationKnownValuesAsync;
  let reached!: () => void, release!: () => void;
  const maintenanceEntered = new Promise<void>(resolve => { reached = resolve; });
  const maintenanceRelease = new Promise<void>(resolve => { release = resolve; });
  const refresh = spyOn(privacy, "refreshCurationKnownValuesAsync").mockImplementation(async () => {
    reached(); await maintenanceRelease; await original();
  });
  let first: Promise<Record<string, unknown>> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    first = f.call(f.args);
    await maintenanceEntered;
    const before = roleMemoryCollection()!.snapshot();
    const duplicate = await Promise.race([f.call(f.args), new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("the duplicate joined held maintenance")), 2000);
    })]);
    expect(duplicate).toMatchObject({ ok: true, replayed: true, disposition: "committed", counts: { calls: 1 }, maintenance: { knownValues: "pending" } });
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(refresh).toHaveBeenCalledTimes(1);
    release();
    const completed = await first;
    expect(completed).toMatchObject({ ok: true, disposition: "committed", operationId: duplicate.operationId, revisions: duplicate.revisions, counts: duplicate.counts, placeholders: duplicate.placeholders, maintenance: { knownValues: "complete" } });
    expect(await f.call(f.args)).toEqual({ ...completed, replayed: true });
    expect(roleMemoryCollection()!.snapshot()).toEqual(before);
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
  } finally {
    if (deadline) clearTimeout(deadline);
    release(); await first?.catch(() => {});
    refresh.mockRestore(); await f.close();
  }
});


test("parallel snapshot publication yields while curator commit owns the collection", async () => {
  const f = await committedSdkFixture();
  const privacy = await import("@/lib/memory/privacy");
  const { SqliteStateCollection } = await import("@/lib/state/sqliteStateStore");
  const { execFileSync } = await import("node:child_process");
  const refresh = spyOn(privacy, "refreshCurationKnownValuesAsync").mockRejectedValue(new Error("fixture current refresh unavailable"));
  const original = SqliteStateCollection.commitPatchesSync;
  let parallelResult = "";
  const commit = spyOn(SqliteStateCollection, "commitPatchesSync").mockImplementation((patches, options) => original(patches, {
    ...options, beforeCommit: () => {
      options?.beforeCommit?.();
      parallelResult = execFileSync(process.execPath, ["-e", `
        import { refreshLessonKnownValues } from "./src/lib/memory/roleStore";
        try { refreshLessonKnownValues(); console.log("published"); }
        catch (error) { console.log(error.code); }
      `], { env: { ...process.env }, timeout: 10000, encoding: "utf8", stdio: "pipe" }).trim();
    },
  }));
  const publication = path.join(root, "publication");
  fs.mkdirSync(publication);
  fs.writeFileSync(path.join(publication, "guidance.txt"), f.args.rewrite[0].rule + "\n");
  fs.writeFileSync(path.join(publication, "clean.txt"), "A public description of the application.\n");
  const gate = async (file: string) => {
    const child = ownFixtureChild(Bun.spawn([process.execPath, "scripts/privacy-publication-gate.ts", "--repository", publication, "--require-known-values", "--paths", file], {
      env: { ...process.env, LLV_PRIVACY_KNOWN_VALUES_FILE: lessonKnownValuesFile(), LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: path.resolve("scripts/privacy-known-value-fingerprints.json") }, stdout: "pipe", stderr: "pipe",
    }));
    const [exit, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exit, output: output + errors };
  };
  try {
    const result = await f.call(f.args);
    expect(parallelResult).toBe("LESSON_PRIVACY_UNAVAILABLE");
    expect(result).toMatchObject({ ok: true, disposition: "committed", maintenance: { knownValues: "pending" } });
    expect(fs.existsSync(lessonKnownValuesFile())).toBe(false);
    expect(await gate("guidance.txt")).toMatchObject({ exit: 1, output: expect.stringContaining("configuration_error") });
    commit.mockRestore(); refresh.mockRestore();
    await privacy.refreshCurationKnownValuesAsync();
    expect(fs.readFileSync(lessonKnownValuesFile(), "utf8")).toContain(f.args.rewrite[0].rule);
    expect(await gate("guidance.txt")).toMatchObject({ exit: 1, output: expect.stringContaining("known_value: 1") });
    expect(await gate("clean.txt")).toMatchObject({ exit: 0 });
    expect(await f.call(f.args)).toEqual({ ...result, replayed: true });
    expect(readPass(f.pass.id)!.counts.calls).toBe(1);
  } finally { commit.mockRestore(); refresh.mockRestore(); await f.close(); }
});

test.each(["apply", "replay", "read"])("service %s disclosure rechecks authority after the page cursor await", async mode => {
  const f = await committedSdkFixture();
  const { runAsMcpHttpCaller } = await import("./callerContext");
  let armed = false;
  const timings = new McpToolTimingAggregate();
  timings.observe = () => {
    if (armed) queueMicrotask(() => queueMicrotask(() => f.f.policy({ deployment: true })));
  };
  const service = createMcpToolService(viewerMcpBindings(), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(), { timings });
  const call = (args: Record<string, unknown>) => runAsMcpHttpCaller({ capability: f.capability }, () => service.callTool("curate_rules", args));
  try {
    const first = mode === "replay" ? await call(f.args) : undefined;
    if (first) expect(first).toMatchObject({ ok: true, disposition: "committed" });
    armed = true;
    const args = mode === "read" ? { action: "read", clientRequestId: "late-page-read", scope: f.scope } : f.args;
    const result = await call(args);
    const { curatorRecoveryGuard } = await import("@/lib/memory/curation/admission");
    await expect(curatorRecoveryGuard(f.pass.conversationId!, f.f.sources)).rejects.toThrow();
    expect(result).toMatchObject({ ok: false, code: "CURATE_CALLER" });
    for (const field of ["operationId", "placeholders", "counts", "revisions", "rules"]) expect(result).not.toHaveProperty(field);
    const snapshot = roleMemoryCollection()!.snapshot();
    armed = false; f.f.policy({ deployment: false });
    const recovered = await call(args);
    if (mode === "read") expect(recovered).toMatchObject({ ok: true, revision: 1, rules: [{ id: f.id }] });
    else {
      expect(recovered).toMatchObject({ ok: true, replayed: true, disposition: "committed", counts: { calls: 1 }, revisions: [{ scope: f.scope, input: 1, result: 2 }] });
      if (first) expect(recovered).toEqual({ ...first, replayed: true });
      expect(await call(args)).toEqual(recovered);
    }
    expect(roleMemoryCollection()!.snapshot()).toEqual(snapshot);
    expect(readPass(f.pass.id)!.counts.calls).toBe(mode === "read" ? 0 : 1);
  } finally { f.f.policy({ deployment: false }); await f.close(); }
});
