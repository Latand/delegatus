import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* leave_lesson for the operator's own root conversation (slice 4 of
   docs/design/memory-source-switch.md), through the MCP service with the
   server's attribution and registry proof stubbed; state is private. */
const previousStateDir = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "operator-lesson-"));
let state = 0;
beforeEach(() => { process.env.LLV_STATE_DIR = path.join(sandbox, `state-${++state}`); fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true }); });
afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});
const { viewerMcpBindings, operatorConversationFromSnapshot } = await import("./bindings");
const { AgentRegistry } = await import("@/lib/agent/registry");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { createMcpToolService, MemoryMcpReceiptStore } = await import("./server");
const { roleMemoryCollection, projectView, learnedRulesBlock } = await import("@/lib/memory/roleStore");
const { chooseSource, SOURCE_STATES, sourceTurnsEnginesOff } = await import("@/lib/memory/fixtures/source");
type Pipeline = import("@/lib/pipelines/types").Pipeline;

const project = "operator-lessons";
const conversationId = "conversation_operator";
const rule = "Check the pinned acceptance criteria before reporting completed work.";
const why = "The operator corrected a result that skipped one acceptance item.";
const lesson = (scope: string, text = rule, role?: string) => ({ lesson: { scope, rule: text, why, ...(role ? { role } : {}) } });

function service(options: { kind?: string; role?: string | null; operator?: boolean; pipelines?: Pipeline[]; seats?: unknown[] } = {}) {
  return createMcpToolService(viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind: options.kind ?? "agent", conversationId, role: options.role ?? null }),
    authorizedSeats: () => options.seats ?? [],
    operatorConversation: (id: string) => options.operator === false || id !== conversationId ? null : { project },
    listPipelineRecords: () => options.pipelines ?? [],
  } as never), new MemoryMcpReceiptStore());
}
let request = 0;
const call = (args: Record<string, unknown>, api = service()) => api.callTool("leave_lesson", { clientRequestId: `operator-${++request}`, ...args });

test("in Delegatus mode the operator's root conversation leaves project and machine rules with origin operator", async () => {
  chooseSource("active");
  expect(await call(lesson("project"))).toMatchObject({ ok: true, project, roleId: null, left: [{ scope: `project:${project}`, state: "active" }] });
  const machineRule = "Pin a closed control port before running any suite on this machine.";
  expect(await call(lesson("machine", machineRule))).toMatchObject({ ok: true, left: [{ scope: "machine" }] });
  const rules = (roleMemoryCollection()?.snapshot() ?? []).filter(row => row.kind === "rule");
  expect(rules.map(row => row.kind === "rule" ? row.source : null)).toEqual([
    { origin: "operator", project, roleId: null, fixRound: false, conversationId },
    { origin: "operator", project, roleId: null, fixRound: false, conversationId },
  ]);
  expect((roleMemoryCollection()?.snapshot() ?? []).filter(row => row.kind === "request")).toEqual([]);
  expect(learnedRulesBlock(project, null)).toContain(rule);
  expect(projectView(project).scopes.find(scope => scope.scope === `project:${project}`)?.active[0]?.stageId).toBe("operator");
});

test("an operator correction in the operator's own conversation carries the curator's correction marker", async () => {
  chooseSource("active");
  expect(await call({ correction: true, ...lesson("project") })).toMatchObject({ ok: true, left: [{ scope: `project:${project}`, state: "active" }] });
  expect(projectView(project).scopes.find(scope => scope.scope === `project:${project}`)?.active[0]).toMatchObject({ operatorCorrection: true, stageId: "operator", awaitingCuration: true });
});

test("the operator's conversation is refused at role scope, for declines, problems and usage", async () => {
  chooseSource("draining");
  const before = roleMemoryCollection()?.snapshot() ?? [];
  for (const [args, code] of [
    [lesson("role"), "LESSON_WRONG_LEVEL"],
    [lesson("role", rule, "builder"), "LESSON_WRONG_LEVEL"],
    [{ none: "Nothing new to keep." }, "LESSON_INVALID"],
    [{ problem: { statement: "The activity signal is broken.", evidence: "A working transcript was reported stalled." } }, "LESSON_IS_PROBLEM"],
    [{ ...lesson("project"), applied: ["r_00000000000000a1"] }, "RULE_NOT_DELIVERED"],
    [lesson("project", "Before reporting issue 42, inspect recent transcript activity."), "LESSON_ABOUT_ONE_TASK"],
  ] as const) expect(await call(args)).toMatchObject({ ok: false, details: { code } });
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual(before);
});

test("the operator rewrites only the project and machine rules it reads", async () => {
  chooseSource("active");
  await call(lesson("project"));
  const id = projectView(project).scopes.find(scope => scope.scope === `project:${project}`)!.active[0]!.id;
  expect(await call({ rewrite: { id, rule: "Check every pinned acceptance criterion before reporting completed work.", why } })).toMatchObject({ ok: true, left: [{ id, action: "rewrite" }] });
  roleMemoryCollection(true)!.boundedPatch(4, tx => {
    tx.put({ kind: "rule", id: "r_00000000000000b1", scope: `role:${project}:builder`, rule: "Write the failing test before changing the code.", why, state: "active", hints: [],
      source: { project, pipelineId: "seed", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "seed" }, createdAt: "2026-10-22T00:00:00.000Z", changedAt: "2026-10-22T00:00:00.000Z" });
    tx.put({ kind: "scope", scope: `role:${project}:builder`, revision: 1, active: ["r_00000000000000b1"], history: [] });
  });
  expect(await call({ rewrite: { id: "r_00000000000000b1", rule, why } })).toMatchObject({ ok: false, details: { code: "RULE_NOT_READABLE" } });
});

test.each([...SOURCE_STATES])("in %s the operator path admits only Delegatus mode", async source => {
  chooseSource(source);
  const result = await call(lesson("project"));
  if (sourceTurnsEnginesOff(source)) expect(result).toMatchObject({ ok: true });
  else {
    expect(result).toMatchObject({ ok: false, details: { code: "LESSON_NOT_AN_ATTEMPT" } });
    expect(roleMemoryCollection()?.snapshot() ?? []).toEqual([]);
  }
});

test("a delegated worker, a role-bearing caller and an unseated root without registry proof stay refused", async () => {
  chooseSource("active");
  expect(await call(lesson("project"), service({ operator: false }))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_AN_ATTEMPT" } });
  expect(await call(lesson("project"), service({ role: "builder" }))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_AN_ATTEMPT" } });
  expect(await call(lesson("project"), service({ kind: "gateway", operator: false }))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_A_SEAT" } });
  expect(await call(lesson("project"), service({ kind: "manager" }))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_A_SEAT" } });
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual([]);
  expect(await call(lesson("project"), service({ kind: "gateway" }))).toMatchObject({ ok: true, left: [{ scope: `project:${project}` }] });
});

function stagePipeline(roleId: string, stage: { kind: string; onFail?: unknown } = { kind: "run" }): Pipeline {
  return {
    id: `p-${roleId}`, project, taskIds: ["task"],
    stages: [{ id: "work", prompt: "Work", next: null, effectiveRole: { roleId }, ...stage }],
    runs: [{ stageId: "work", attempts: [{ n: 1, state: "running", conversationId, effectiveRole: { roleId }, verdict: null }] }],
  } as unknown as Pipeline;
}

test("a stage without a request and a clean stage are still refused in Delegatus mode", async () => {
  chooseSource("active");
  expect(await call(lesson("project"), service({ pipelines: [stagePipeline("builder")] }))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_REQUESTED" } });
  expect(await call(lesson("project"), service({ pipelines: [stagePipeline("reviewer")] }))).toMatchObject({ ok: false, details: { code: "LESSON_CLEAN_STAGE" } });
  expect(await call(lesson("project"), service({ pipelines: [stagePipeline("builder", { kind: "run", onFail: { to: "fix", maxRounds: 1 } })] }))).toMatchObject({ ok: false, details: { code: "LESSON_CLEAN_STAGE" } });
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual([]);
});

test("a designated seat keeps its own path in Delegatus mode", async () => {
  chooseSource("active");
  const api = service({ kind: "manager", role: "orchestrator", seats: [{ project, conversationId, path: null }] });
  expect(await call(lesson("role"), api)).toMatchObject({ ok: true, roleId: "orchestrator", left: [{ scope: `role:${project}:orchestrator` }] });
});

test("the registry's proof admits an operator-origin root and refuses an external root of the same shape", async () => {
  chooseSource("active");
  const registry = new AgentRegistry(path.join(sandbox, `registry-${state}.json`), undefined, undefined, { sqliteMode: "off" });
  const root = (origin: { kind: "operator" } | { kind: "external" }) => {
    const begun = registry.beginSpawnRequest({ engine: "codex", cwd: "/repo", origin, explicitProject: project,
      launchProfile: emptyLaunchProfile({ cwd: "/repo", title: "Root conversation" }) });
    if (begun.kind !== "created") throw new Error("expected a fresh admission");
    const sessionId = `${origin.kind}-session`;
    const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId }, artifactPath: `/sessions/${sessionId}.jsonl`, cwd: "/repo",
      accountId: "account", status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    if (settled.kind !== "settled") throw new Error("settlement conflict");
    return settled.conversation.id;
  };
  const external = root({ kind: "external" });
  const operator = root({ kind: "operator" });
  const caller = (id: string, kind = "agent") => createMcpToolService(viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind, conversationId: id, role: null }),
    authorizedSeats: () => [],
    operatorConversation: (asked: string) => operatorConversationFromSnapshot(registry.readOnlySnapshot(), asked),
    listPipelineRecords: () => [],
  } as never), new MemoryMcpReceiptStore());
  expect(await call(lesson("project"), caller(external))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_AN_ATTEMPT" } });
  expect(await call(lesson("machine"), caller(external, "gateway"))).toMatchObject({ ok: false, details: { code: "LESSON_NOT_A_SEAT" } });
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual([]);
  expect(await call(lesson("project"), caller(operator))).toMatchObject({ ok: true, left: [{ scope: `project:${project}` }] });
});

test("D6a: an owner relay run is the operator's root, launched with project and machine rules and leaving lessons there; requester and guest runs are refused", async () => {
  chooseSource("active");
  const { externalRelayFile } = await import("@/lib/externalRelay/store");
  const { learnedRulesForLaunchProfile } = await import("@/lib/memory/roleLaunch");
  const registry = new AgentRegistry(path.join(sandbox, `relay-registry-${state}.json`), undefined, undefined, { sqliteMode: "off" });
  // A relay run launches through the operator capability: an operator-origin root with the target's project (ownerRun.ts, autonomousConversation.ts).
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: "/repo", origin: { kind: "operator" }, explicitProject: project,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", title: "Relay · Fixture clone" }) });
  if (begun.kind !== "created") throw new Error("expected a fresh admission");
  expect(begun.receipt.launchProfile.learnedRules).toEqual({ project, roleId: null, reader: "operator" });
  const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: "relay-run" }, artifactPath: "/sessions/relay-run.jsonl",
    cwd: "/repo", accountId: "account", status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("settlement conflict");
  const relayRun = settled.conversation.id;
  const ledger = (turn: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(externalRelayFile("runs")), { recursive: true });
    fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 1, runs: [{ requestId: "relay-request", leaseId: "relay-lease", relayId: "paired",
      targetId: "clone", childPid: null, childIdentity: null, ownerPid: null, ownerIdentity: null, runDir: "", startedAt: "2026-12-10T12:00:00.000Z",
      conversationId: relayRun, ownerTurn: { clientAttemptId: "relay-attempt", ...turn } }] }));
  };
  const api = (kind: string) => createMcpToolService(viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind, conversationId: relayRun, role: null }),
    authorizedSeats: () => [],
    operatorConversation: (asked: string) => operatorConversationFromSnapshot(registry.readOnlySnapshot(), asked),
    listPipelineRecords: () => [],
  } as never), new MemoryMcpReceiptStore());
  const entry = (tier: "owner" | "requester") => ({ entry: { id: `${tier}-entry`, kind: tier === "owner" ? "paired-owner" : "requester", tier, project, label: "Fixture" } });

  for (const [name, turn] of [["requester", entry("requester")], ["guest", { rawRequest: { delivery: "guest" } }]] as const) {
    ledger(turn);
    for (const kind of ["gateway", "agent"]) for (const scope of ["project", "machine"])
      expect([name, kind, scope, await call(lesson(scope), api(kind))]).toMatchObject([name, kind, scope, { ok: false, details: { code: "LESSON_RELAY_REQUESTER" } }]);
  }
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual([]);

  ledger(entry("owner"));
  const machineRule = "Pin a closed control port before running any suite on this machine.";
  expect(await call(lesson("project"), api("gateway"))).toMatchObject({ ok: true, project, left: [{ scope: `project:${project}`, state: "active" }] });
  expect(await call(lesson("machine", machineRule), api("agent"))).toMatchObject({ ok: true, left: [{ scope: "machine", state: "active" }] });
  const rules = (roleMemoryCollection()?.snapshot() ?? []).filter(row => row.kind === "rule");
  expect(rules.map(row => row.kind === "rule" ? [row.scope, row.source] : null).sort((a, b) => String(a?.[0]).localeCompare(String(b?.[0])))).toEqual([
    ["machine", { origin: "operator", project, roleId: null, fixRound: false, conversationId: relayRun }],
    [`project:${project}`, { origin: "operator", project, roleId: null, fixRound: false, conversationId: relayRun }],
  ]);
  // The next run's launch selector receives both levels.
  const block = await learnedRulesForLaunchProfile(begun.receipt.launchProfile);
  expect(block).toContain(rule);
  expect(block).toContain(machineRule);
  expect(block).toContain("1 project · 1 machine");
});

test("D6a: a settled requester or guest run stays refused after the ledger drops its row; unreadable relay records fail closed", async () => {
  chooseSource("active");
  const { dropRun, externalRelayFile, readRunLedger, updateRunLedger } = await import("@/lib/externalRelay/store");
  const { relayPrincipalsFile } = await import("@/lib/externalRelay/relayPrincipals");
  const registry = new AgentRegistry(path.join(sandbox, `settled-relay-registry-${state}.json`), undefined, undefined, { sqliteMode: "off" });
  // Relay runs and the operator's own root are all operator-origin roots with the project (ownerRun.ts).
  const root = (session: string, title: string) => {
    const begun = registry.beginSpawnRequest({ engine: "codex", cwd: "/repo", origin: { kind: "operator" }, explicitProject: project,
      launchProfile: emptyLaunchProfile({ cwd: "/repo", title }) });
    if (begun.kind !== "created") throw new Error("expected a fresh admission");
    const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: session }, artifactPath: `/sessions/${session}.jsonl`,
      cwd: "/repo", accountId: "account", status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    if (settled.kind !== "settled") throw new Error("settlement conflict");
    return settled.conversation.id;
  };
  const requesterRun = root("settled-requester", "Relay · Fixture clone · Fixture");
  const guestRun = root("settled-guest", "Relay · Fixture clone");
  const operatorRoot = root("operator-root", "Operator conversation");
  const row = (requestId: string, conversation: string, turn: Record<string, unknown>) => ({ requestId, leaseId: `${requestId}-lease`, relayId: "paired",
    targetId: "clone", childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: null, runDir: "", startedAt: "2026-12-10T12:00:00.000Z",
    conversationId: conversation, ownerTurn: { clientAttemptId: `relay-owner-${requestId}`, ...turn } }) as never;
  updateRunLedger(ledger => ({ ...ledger, runs: [
    row("requester-request", requesterRun, { entry: { id: "requester-entry", kind: "requester", tier: "requester", project, label: "Fixture" } }),
    row("guest-request", guestRun, { rawRequest: { delivery: "guest" } }),
  ] }));
  // The runs settle and the ledger forgets them, as runner.ts and poller.ts do.
  dropRun("requester-request");
  dropRun("guest-request");
  expect(readRunLedger().runs).toEqual([]);

  const api = (conversation: string, kind: string) => createMcpToolService(viewerMcpBindings(undefined, undefined, {
    callerAttribution: () => ({ kind, conversationId: conversation, role: null }),
    authorizedSeats: () => [],
    operatorConversation: (asked: string) => operatorConversationFromSnapshot(registry.readOnlySnapshot(), asked),
    listPipelineRecords: () => [],
  } as never), new MemoryMcpReceiptStore());
  const refusedRuns = async (code: string) => {
    for (const conversation of [requesterRun, guestRun]) for (const kind of ["gateway", "agent"]) for (const scope of ["project", "machine"])
      expect([conversation, kind, scope, await call(lesson(scope), api(conversation, kind))])
        .toMatchObject([conversation, kind, scope, { ok: false, details: { code } }]);
  };
  await refusedRuns("LESSON_RELAY_REQUESTER");
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual([]);

  // Stored principals still identify refused conversations. Operator writes require a readable custody ledger.
  const machineRule = "Pin a closed control port before running any suite on this machine.";
  fs.writeFileSync(externalRelayFile("runs"), "{not json");
  await refusedRuns("LESSON_RELAY_REQUESTER");
  expect(await call(lesson("project"), api(operatorRoot, "gateway"))).toMatchObject({ ok: false, details: { code: "LESSON_RELAY_UNVERIFIED" } });
  fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 2, runs: [] }));
  await refusedRuns("LESSON_RELAY_REQUESTER");
  expect(await call(lesson("machine", machineRule), api(operatorRoot, "agent"))).toMatchObject({ ok: false, details: { code: "LESSON_RELAY_UNVERIFIED" } });
  fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 1, runs: [] }));
  expect(await call(lesson("project"), api(operatorRoot, "gateway"))).toMatchObject({ ok: true, left: [{ scope: `project:${project}` }] });
  expect(await call(lesson("machine", machineRule), api(operatorRoot, "agent"))).toMatchObject({ ok: true, left: [{ scope: "machine" }] });
  const left = (roleMemoryCollection()?.snapshot() ?? []).filter(item => item.kind === "rule");
  expect(left.map(item => item.kind === "rule" ? item.source : null)).toEqual([
    { origin: "operator", project, roleId: null, fixRound: false, conversationId: operatorRoot },
    { origin: "operator", project, roleId: null, fixRound: false, conversationId: operatorRoot },
  ]);

  // Without a record, a corrupt ledger proves nothing about anyone; an unreadable record refuses everyone.
  const extra = "Before reporting, compare the final state with the acceptance list.";
  const before = roleMemoryCollection()?.snapshot() ?? [];
  const recorded = fs.readFileSync(relayPrincipalsFile(), "utf8");
  fs.rmSync(relayPrincipalsFile());
  fs.writeFileSync(externalRelayFile("runs"), "{not json");
  expect(await call(lesson("project", extra), api(operatorRoot, "gateway"))).toMatchObject({ ok: false, details: { code: "LESSON_RELAY_UNVERIFIED" } });
  fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 1, runs: [] }));
  fs.writeFileSync(relayPrincipalsFile(), JSON.stringify({ v: 1, conversations: { [requesterRun]: "visitor" } }));
  await refusedRuns("LESSON_RELAY_UNVERIFIED");
  expect(await call(lesson("project", extra), api(operatorRoot, "gateway"))).toMatchObject({ ok: false, details: { code: "LESSON_RELAY_UNVERIFIED" } });
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual(before);
  fs.writeFileSync(relayPrincipalsFile(), recorded);
  await refusedRuns("LESSON_RELAY_REQUESTER");
});

test("D6a: before the principal record exists, a settled requester's chain conversation cannot leave lessons and a corrupt chain refuses", async () => {
  chooseSource("active");
  const { externalRelayFile } = await import("@/lib/externalRelay/store");
  const { relayPrincipalsFile } = await import("@/lib/externalRelay/relayPrincipals");
  // Without any relay file the operator's root is admitted.
  expect(await call(lesson("project"))).toMatchObject({ ok: true, left: [{ scope: `project:${project}` }] });
  const chain = path.join(process.env.LLV_STATE_DIR!, "external-relay", "conversations.json");
  fs.mkdirSync(path.dirname(chain), { recursive: true });
  const extra = "Before reporting, compare the final state with the acceptance list.";
  const refused = async (code: string) => {
    for (const kind of ["gateway", "agent"]) for (const scope of ["project", "machine"])
      expect([kind, scope, await call(lesson(scope, extra), service({ kind }))]).toMatchObject([kind, scope, { ok: false, details: { code } }]);
  };
  const before = roleMemoryCollection()?.snapshot() ?? [];
  for (const ledger of [null, JSON.stringify({ v: 1, runs: [] })]) {
    if (ledger) fs.writeFileSync(externalRelayFile("runs"), ledger);
    fs.writeFileSync(chain, JSON.stringify({ v: 2, conversations: [{ conversationId, authority: "trusted:entry-one" }] }));
    await refused("LESSON_RELAY_REQUESTER");
    fs.writeFileSync(chain, "{not json");
    await refused("LESSON_RELAY_UNVERIFIED");
  }
  expect(fs.existsSync(relayPrincipalsFile())).toBe(false);
  expect(roleMemoryCollection()?.snapshot() ?? []).toEqual(before);
  fs.writeFileSync(chain, JSON.stringify({ v: 2, conversations: [{ conversationId: "conversation_other", authority: "trusted:entry-one" }] }));
  expect(await call(lesson("project", extra))).toMatchObject({ ok: true });
});
