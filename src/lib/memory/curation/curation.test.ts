import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { withTaskDue } from "@/lib/tasks/taskDue.fixture";
import * as pipelineStore from "@/lib/pipelines/store";
import * as admissionSources from "@/lib/monitor/seatTickAdmissionSources";
import { chooseSource } from "../fixtures/source";
import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, type AgentRegistryEntry, type RegistryFile } from "@/lib/agent/registry";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { stopWorktreeSweepWorker } from "@/lib/pipelines/worktreeSweepWorker";
import { defaultSeatTickSources } from "@/lib/monitor/seatTickSources";
import { input as tickInput } from "@/lib/boardMaintenance/testFixture";
import { roleIsClean } from "../eligibility";
import { ROLE_MEMORY_BOUNDS, CURATION_INTERVAL_MS, type RoleMemoryRule, type RuleSource } from "../roleTypes";
import { legacyAcceptedRules, legacySeatCopies, scopeChars } from "../roleConsolidate";
import { canonicalScope, joinMovedScopes, leaveLessons, newRuleId, projectView, recordLessonRequest, revertRule, learnedRulesBlock, learnedRulesSnapshot, roleMemoryCollection, roleScope, projectScope, restoreRule, deleteRule, storedLessonTexts } from "../roleStore";
import { applyCuration, revertCuratorPass, type CurationApply } from "./apply";
import { claimPass, curationCollection, readPassAuthority, currentPassAuthority, machinePassAuthority, passForConversationAuthority, currentPass, curationPanelRuns, curationStatus, curationStatusCooperatively, curationView, machinePass, patchPass, readPass, type CuratorPass } from "./store";
import { curatorCallerOf } from "./guard";
import { readCuration } from "./read";
import { curationForSweep, productionCurationController } from "./run";
import { permitCuratorTool } from "@/lib/mcp/toolAllowlist";
import { reconcileSeatTick, runSeatTickCheck } from "@/lib/monitor/seatTickController";
import { emptySeatTickState } from "@/lib/monitor/types";
import { SeatTickWork, seatTickWorkSignal } from "@/lib/monitor/seatTickWork";
import { writeSeatTickState } from "@/lib/monitor/seatTickState";
import type { AgentLivenessRecord } from "@/lib/lifecycle/liveness";
import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import type { RoleMemoryRow, RoleMemoryScopeRow } from "../roleTypes";
import { persistProjectAliases, resetProjectAliasesForTests } from "@/lib/projects/aliases";
import { seatTickWakeCommit, seatTickWakeCommitPlan } from "@/lib/monitor/seatTick";
import { recoverDeadStructuredConversation } from "@/lib/runtime/structuredRecovery";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { loadTasks } from "@/lib/tasks/store";
import { admitReservedLaunch } from "@/lib/tasks/launchMembership";
import { groupHideState } from "@/lib/tasks/groupHide";
import { commitTaskMembership } from "@/lib/tasks/membership";
import { confirmMemoryDelivery, recordMemoryDelivery } from "../deliveryLedger";
import { projectedScopeRows, projectViewRowsCooperatively } from "../roleViewSource";
const ROLE_MEMORY_BOUND = ROLE_MEMORY_BOUNDS.roleHere;

const PROJECT = "curation-fixture";
const NOW = Date.parse("2026-10-11T00:00:00Z");
const at = (delta = 0) => new Date(NOW + delta).toISOString();
const why = "An earlier attempt applied guidance at the wrong level.";
const text = "Inspect the requested scope before changing stored guidance.";
let dir: string, previous: string | undefined;
beforeEach(() => {
  resetProjectAliasesForTests();
  previous = process.env.LLV_STATE_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-curation-check-"));
  process.env.LLV_STATE_DIR = dir;
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "Run the repository checks before publication.\n");
});
async function cleanupFixture() {
  // The inherited disk-pressure source keeps a leased helper between reads.
  // End this fixture's helper before its state and lease record disappear.
  await stopWorktreeSweepWorker();
  process.env.LLV_STATE_DIR = previous;
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  resetProjectAliasesForTests();
}
afterEach(cleanupFixture);
function row(id: string): RoleMemoryRule {
  const held = roleMemoryCollection()!.get(`r:${id}`);
  if (held?.kind !== "rule") throw Error("rule missing");
  return held;
}
function fixture(scope = roleScope(PROJECT, "builder"), extra: Partial<RoleMemoryRule> = {}) {
  const source: RuleSource = { project: PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: ["conversation", "fixture"].join("_") };
  return roleMemoryCollection(true)!.boundedPatch(20, tx => {
    const id = extra.id ?? newRuleId(tx);
    tx.put({ kind: "rule", id, scope, rule: text, why, state: "active", hints: [], source, createdAt: at(), changedAt: at(), ...extra });
    const held = tx.get(`s:${scope}`);
    tx.put({ kind: "scope", scope, revision: held?.kind === "scope" ? held.revision + 1 : 1, history: held?.kind === "scope" ? held.history : [], active: [...(held?.kind === "scope" ? held.active : []), ...(extra.state && extra.state !== "active" ? [] : [id])] });
    return id;
  });
}
function pass(now = NOW, project = PROJECT) { return claimPass({ project, repoDir: dir, now })!; }
function input(scopes: Record<string, string[]>, edits: Partial<CurationApply> = {}): CurationApply {
  return { scopes: Object.entries(scopes).map(([scope, order]) => {
    const held = roleMemoryCollection()?.get(`s:${scope}`);
    return { scope, revision: held?.kind === "scope" ? held.revision : 0, order };
  }), ...edits };
}
const capacity = (id = "r_0000000000000000", ratio = 1, bound: number = ROLE_MEMORY_BOUND) => Math.floor((bound * ratio + 1) / (scopeChars([{ id, rule: "x".repeat(300), why }]) + 1));
/** What a curator that finds nothing to change does: the list, then each assigned scope to the end of its review. */
async function reviewEverything(id: string) {
  const live = readPassAuthority(id)!;
  for (const scope of (await readCuration(live)).reviewScopes) {
    let page = await readCuration(live, scope);
    while ("rules" in page && !page.reviewComplete && page.cursor) page = await readCuration(live, scope, page.cursor);
  }
}
function ended(p: CuratorPass, delta = 1000) { patchPass(p.id, { state: "succeeded", endedAt: at(delta) }); }

test("scope reads identify compressed active and budget rules without enforcing the hint", async () => {
  const scope = roleScope(PROJECT, "builder");
  const compressed = "Bind caller/owner/task IDs; read→validate→write; recheck proof; preserve receipts.";
  const active = fixture(scope, { id: "r_readability_active", rule: compressed, curatedAt: at() });
  const archived = fixture(scope, { id: "r_readability_archive", rule: compressed, state: "archived", reason: "budget" });
  const plain = fixture(scope, { id: "r_readability_plain", rule: "Check the caller and owner before writing the receipt." });
  const technical = fixture(scope, { id: "r_readability_technical", rule: "Read src/lib/memory/roleTypes.ts and https://example.invalid/a/b/c before editing `owner/task/id`." });
  const p = pass();
  const page = await readCuration(p, scope, undefined, NOW);
  if (!("rules" in page)) throw Error("expected a scope page");
  for (const id of [active, archived]) expect(page.rules.find(r => r.id === id)?.readabilityHint).toEqual({ needsRewrite: true, signals: ["slash-list", "arrow-chain", "fragment-chain"] });
  for (const id of [plain, technical]) expect(page.rules.find(r => r.id === id)).not.toHaveProperty("readabilityHint");
  // Keeping flagged text is permitted: the detector supplies evidence only.
  applyCuration(p, input({ [scope]: [active, plain, technical] }), at(100));
  expect(row(active).rule).toBe(compressed);
  const rewritten = "Bind the caller, owner and task identifiers to each operation. Validate them before writing and preserve the receipt.";
  applyCuration(p, input({ [scope]: [active, archived, plain, technical] }, { restore: [archived] }), at(200));
  applyCuration(p, input({ [scope]: [active, archived, plain, technical] }, {
    rewrite: [active, archived].map(id => ({ id, rule: rewritten, note: "Expand the conditions into complete sentences." })),
  }), at(300));
  const next = await readCuration(p, scope, undefined, NOW + 300);
  if (!("rules" in next)) throw Error("expected a scope page");
  for (const id of [active, archived]) {
    expect(next.rules.find(r => r.id === id)).not.toHaveProperty("readabilityHint");
    expect(row(id)).toMatchObject({ rule: rewritten, state: "active" });
  }
  expect(next.rules.find(r => r.id === active)?.earlierText).toHaveProperty("rule", compressed);
});

test("curation reads and applies the scope's own bound and refuses an overflow atomically", async () => {
  expect(ROLE_MEMORY_BOUND).toBe(20_000);
  const scope = roleScope(PROJECT, "builder"), ids: string[] = [];
  // Fixed identifiers and actual injected-line sizes fill the exact code-point bound.
  while (true) {
    const id = `r_bound_${String(ids.length).padStart(3, "0")}`;
    const used = scopeChars(ids.map(row));
    const available = ROLE_MEMORY_BOUND - used - (ids.length ? 1 : 0) - scopeChars([{ id, rule: "", why }]);
    if (available < 20) break;
    // Never leave a remainder too small to hold the last rule.
    const size = available > 300 && available < 360 ? 200 : Math.min(300, available);
    ids.push(fixture(scope, { id, rule: "Check the owner. ".repeat(20).slice(0, size) }));
  }
  expect(scopeChars(ids.map(row))).toBe(ROLE_MEMORY_BOUND);
  const extra = fixture(scope, { id: "r_bound_extra", state: "archived", reason: "budget" });
  const p = pass();
  expect((await readCuration(p, undefined, undefined, NOW)).scopes.find(s => s.scope === scope)?.bound).toBe(ROLE_MEMORY_BOUND);
  const page = await readCuration(p, scope, undefined, NOW);
  if (!("rules" in page)) throw Error("expected a scope page");
  expect(page.bound).toBe(ROLE_MEMORY_BOUND);
  applyCuration(p, input({ [scope]: ids }), at(100));
  const revision = projectView(PROJECT).scopes.find(s => s.scope === scope)!.revision;
  refusal(p, input({ [scope]: [...ids, extra] }, { restore: [extra] }), "CURATE_BOUND");
  expect(row(extra).state).toBe("archived");
  expect(projectView(PROJECT).scopes.find(s => s.scope === scope)).toMatchObject({ revision, chars: ROLE_MEMORY_BOUND, bound: ROLE_MEMORY_BOUND });
});

test("current curation selection and history ordering never copy the role archive", () => {
  fixture();
  const passes: CuratorPass[] = [];
  for (let i = 0; i < 8; i++) {
    const p = pass(NOW + i * (CURATION_INTERVAL_MS + 1000));
    passes.push(p);
    patchPass(p.id, { state: "succeeded", endedAt: at(i * (CURATION_INTERVAL_MS + 1000) + 1) });
  }
  const memory = roleMemoryCollection()!;
  memory.loadReadonly();
  const copied = spyOn(memory, "snapshot");
  try {
    expect(currentPass(PROJECT)).toBeNull();
    expect(curationView(PROJECT).passes.map(p => p.id)).toEqual(passes.map(p => p.id).reverse());
    const live = pass(NOW + 8 * (CURATION_INTERVAL_MS + 1000));
    copied.mockClear();
    expect(currentPass(PROJECT)?.id).toBe(live.id);
    expect(readPass(live.id)?.counts).toEqual(live.counts);
    expect(copied).not.toHaveBeenCalled();
    const selected = currentPass(PROJECT)!;
    selected.counts.calls = 999;
    selected.scopes.push("caller-only");
    expect(currentPass(PROJECT)?.counts.calls).toBe(0);
    expect(currentPass(PROJECT)?.scopes).not.toContain("caller-only");
    patchPass(live.id, { state: "succeeded", endedAt: at(9 * CURATION_INTERVAL_MS) });
    expect(currentPass(PROJECT)).toBeNull();
  } finally { copied.mockRestore(); }
});

test("the panel keeps the most recent completed pass beside a newer live pass", () => {
  fixture();
  const completed = pass();
  patchPass(completed.id, { state: "succeeded", endedAt: at(1000), conversationId: "conversation_previous" });
  const live = pass(NOW + CURATION_INTERVAL_MS + 2000);
  patchPass(live.id, { state: "running", conversationId: "conversation_live" });

  expect(curationPanelRuns(PROJECT)).toMatchObject({
    live: { id: live.id, state: "running", conversationId: "conversation_live" },
    last: { id: completed.id, state: "succeeded", conversationId: "conversation_previous" },
  });
});

test("status and panel counts do not decode retained undo payloads", () => {
  const id = fixture();
  const completed = pass();
  ended(completed);
  const rule = row(id);
  const retained = "retained-undo-body:" + "x".repeat(4 * 1024 * 1024);
  roleMemoryCollection()!.boundedPatch(4, tx => {
    const scope = tx.get(`s:${rule.scope}`);
    if (scope?.kind !== "scope") throw new Error("missing scope");
    tx.put({ ...scope, revision: 3, history: [
      { revision: 2, at: at(2000), by: "curator", pass: completed.id,
        counts: { ...completed.counts, calls: 3 }, added: [], merged: [], archived: [],
        prior: [{ id, version: null, fields: { ...rule, note: retained } }] },
      { revision: 3, at: at(3000), by: "agent", added: [id], merged: [], archived: [] },
    ] });
  });
  const parse = JSON.parse;
  let largestDecoded = 0;
  const decoded = spyOn(JSON, "parse").mockImplementation((value, reviver) => {
    largestDecoded = Math.max(largestDecoded, value.length);
    return parse(value, reviver);
  });
  try {
    expect(curationStatus(PROJECT, NOW + 4000)).toMatchObject({ active: true, newLessons: 1 });
    expect(curationPanelRuns(PROJECT).last?.counts.calls).toBe(3);
    expect(largestDecoded).toBeLessThan(100_000);
  } finally { decoded.mockRestore(); }
  const scope = roleMemoryCollection()!.get(`s:${rule.scope}`);
  expect(scope?.kind === "scope" && scope.history[0]?.prior?.[0]?.fields.note).toBe(retained);
});

test("projected curation scopes isolate callers and observe committed changes", () => {
  const id = fixture();
  const scope = row(id).scope, key = `s:${scope}`;
  const first = projectedScopeRows([key])[0]!;
  first.active.length = 0;
  first.history.push({ revision: 99, at: at(), by: "agent", added: ["caller-only"], merged: [], archived: [] });
  expect(projectedScopeRows([key])[0]).toMatchObject({ active: [id], history: [] });
  roleMemoryCollection()!.boundedPatch(4, tx => {
    const held = tx.get(key);
    if (held?.kind !== "scope") throw new Error("missing scope");
    tx.put({ ...held, revision: 2, history: [{ revision: 2, at: at(1000), by: "agent", added: [id], merged: [], archived: [] }] });
  });
  expect(projectedScopeRows([key])[0]).toMatchObject({ revision: 2, active: [id], history: [{ added: [id] }] });
});

test("status polling after an unrelated lesson does not decode unchanged scope histories", () => {
  const id = fixture(), scope = row(id).scope;
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const held = tx.get(`s:${scope}`);
    if (held?.kind !== "scope") throw new Error("missing scope");
    tx.put({ ...held, revision: 6001, history: Array.from({ length: 6000 }, (_, i) => ({
      revision: i + 2, at: at(i), by: "agent" as const,
      added: [id], merged: [], archived: [],
    })) });
  });
  const expected = curationStatus(PROJECT, NOW + 4000);
  fixture(roleScope("unrelated-project", "builder"));
  const parse = JSON.parse;
  let decodedBytes = 0;
  const decoded = spyOn(JSON, "parse").mockImplementation((value, reviver) => {
    decodedBytes += Buffer.byteLength(value);
    return parse(value, reviver);
  });
  try {
    expect(curationStatus(PROJECT, NOW + 4000)).toEqual(expected);
    expect(decodedBytes).toBeLessThan(100_000);
  } finally { decoded.mockRestore(); }
});

test("a warm status observes active rule edits even when the scope membership is unchanged", () => {
  const id = fixture();
  expect(curationStatus(PROJECT, NOW)).toMatchObject({ active: true, pressure: false });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const rule = tx.get(`r:${id}`);
    if (rule?.kind !== "rule") throw new Error("missing rule");
    tx.put({ ...rule, rule: "x".repeat(ROLE_MEMORY_BOUND + 1) });
  });
  expect(curationStatus(PROJECT, NOW)).toMatchObject({ active: true, pressure: true });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const rule = tx.get(`r:${id}`);
    if (rule?.kind !== "rule") throw new Error("missing rule");
    tx.put({ ...rule, state: "archived", reason: "deleted" });
  });
  expect(curationStatus(PROJECT, NOW)).toMatchObject({ active: false, pressure: false });
});

test("warm status does not inventory scope rows from unrelated projects", () => {
  fixture();
  roleMemoryCollection()!.boundedPatch(512, tx => {
    for (let i = 0; i < 400; i++) tx.put({ kind: "scope", scope: roleScope(`unrelated-${i}`, "builder"), revision: 1, active: [], history: [] });
  });
  const expected = curationStatus(PROJECT, NOW);
  const query = Database.prototype.query;
  let inventories = 0;
  const reads = spyOn(Database.prototype, "query").mockImplementation((function (this: Database, sql: string, ...args: unknown[]) {
    if (/SELECT\s+(?:\w+\.)?row_key[\s,]/i.test(sql) && sql.includes("state_rows") && sql.includes("'role_memory'")) inventories++;
    return query.call(this, sql, ...args as []);
  }) as typeof Database.prototype.query);
  try {
    expect(curationStatus(PROJECT, NOW)).toEqual(expected);
    expect(inventories).toBe(0);
  } finally { reads.mockRestore(); }
  fixture(roleScope(PROJECT, "reviewer"), { rule: "x".repeat(ROLE_MEMORY_BOUND + 1) });
  expect(curationStatus(PROJECT, NOW)).toMatchObject({ pressure: true, urgent: true });
});

test("curation status refuses malformed scope records", () => {
  const id = fixture(), scope = row(id).scope;
  const db = new Database(path.join(dir, "state.sqlite"));
  try {
    db.query("UPDATE state_rows SET value_json=?,row_revision=row_revision+1 WHERE collection='role_memory' AND row_key=?")
      .run(JSON.stringify({ kind: "invalid-kind", scope, active: [], history: [] }), `s:${scope}`);
    expect(() => curationStatus(PROJECT)).toThrow("invalid projected memory scope");
  } finally { db.close(); }
});

test("curation projection retries a peer commit between base and history reads", () => {
  const id = fixture(), scope = row(id).scope, key = `s:${scope}`;
  const db = new Database(path.join(dir, "state.sqlite"));
  const next = JSON.stringify({ kind: "scope", scope, revision: 2, active: ["peer"], history: [
    { revision: 2, at: at(1000), by: "agent", added: ["peer"], merged: [], archived: [] },
  ] });
  const parse = JSON.parse;
  let changed = false;
  const hook = spyOn(JSON, "parse").mockImplementation((value, reviver) => {
    const decoded = parse(value, reviver);
    if (!changed && Array.isArray(decoded) && decoded[0] === "scope" && decoded[1] === scope) {
      changed = true;
      db.query("UPDATE state_rows SET value_json=?,row_revision=row_revision+1 WHERE collection='role_memory' AND row_key=?").run(next, key);
    }
    return decoded;
  });
  try {
    expect(projectedScopeRows([key])[0]).toMatchObject({ revision: 2, active: ["peer"], history: [{ added: ["peer"] }] });
    expect(changed).toBe(true);
  } finally { hook.mockRestore(); db.close(); }
});

test("a reopened projection reader cannot reuse the replaced file's cache", () => {
  const id = fixture(), scope = row(id).scope, key = `s:${scope}`;
  expect(projectedScopeRows([key])[0]?.active).toEqual([id]);
  const filename = path.join(dir, "state.sqlite"), replacement = path.join(dir, "replacement.sqlite");
  const source = new Database(filename); source.exec("PRAGMA wal_checkpoint(TRUNCATE)"); source.close();
  const clone = new Database(replacement);
  clone.exec("CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,row_revision INTEGER)");
  clone.query("INSERT INTO state_rows VALUES ('role_memory',?,?,1)")
    .run(key, JSON.stringify({ kind: "scope", scope, revision: 1, active: ["replacement"], history: [] }));
  clone.close();
  const stat = fs.statSync;
  let swapped = false;
  const hook = spyOn(fs, "statSync").mockImplementation(((...args: unknown[]) => {
    const result = Reflect.apply(stat, fs, args);
    if (!swapped && String(args[0]) === filename) { swapped = true; fs.renameSync(replacement, filename); }
    return result;
  }) as typeof fs.statSync);
  try {
    expect(projectedScopeRows([key])[0]?.active).toEqual(["replacement"]);
    expect(swapped).toBe(true);
  } finally { hook.mockRestore(); }
});

test("a refused curation history read releases its SQLite cursor", () => {
  const id = fixture(), scope = row(id).scope;
  const db = new Database(path.join(dir, "state.sqlite"));
  try {
    expect(db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0);
    db.query("UPDATE state_rows SET value_json=?,row_revision=row_revision+1 WHERE collection='role_memory' AND row_key=?")
      .run(JSON.stringify({ kind: "scope", scope, revision: 2, active: [], history: [null] }), `s:${scope}`);
    expect(() => curationStatus(PROJECT)).toThrow();
    expect(db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0);
  } finally { db.close(); }
});

test("a successful no-op pass leaves pressure as the trigger but cannot claim again before the interval", () => {
  const scope = roleScope(PROJECT, "builder");
  Array.from({ length: capacity() }, (_, i) => fixture(scope, {
    rule: `Preserve the complete operational guidance for category ${i} before changing shared state. ${"additional guidance ".repeat(25)}`.slice(0, 300),
  }));
  const initial = pass();
  ended(initial);

  expect(curationStatus(PROJECT, NOW + 31 * 60_000)).toMatchObject({ due: false, trigger: "pressure", pressure: true, newLessons: 0 });
  expect(pass(NOW + 31 * 60_000)).toBeNull();
  expect(curationStatus(PROJECT, NOW + CURATION_INTERVAL_MS + 1001)).toMatchObject({ due: true, trigger: "pressure", pressure: true, newLessons: 0 });
});
function hostingFixture() {
  const registry = new AgentRegistry(path.join(dir, "registry.json"));
  const seats = new Map<string, { conversationId: string; seatEpoch: number; designatedAt: string; path: null }>();
  const lives = new Map<string, AgentLivenessRecord>();
  const bodies: Record<string, unknown>[] = [];
  const sources = { ...defaultSeatTickSources(), now: () => NOW, registry: () => registry,
    workerCounts: undefined,
    seatFor: (project: string) => ({ active: seats.get(project) ?? null, pending: null, history: [] }) as never,
    activeSeats: () => [...seats.keys()],
    pipelines: () => [...seats.keys()].map(project => ({ project, repoDir: dir }) as never),
    liveness: async ({ conversationId }: { conversationId?: string }) => lives.has(conversationId!) ? [lives.get(conversationId!)!] : [],
    latestDeployment: () => ({ state: "ok" as const, value: null }),
  };
  registry.conversation = () => ({ supersededBy: null, generations: [] }) as never;
  function seat(project = PROJECT, wakeAt = at(-1000)) {
    const conversationId = `conversation_seat_${project}`;
    seats.set(project, { conversationId, seatEpoch: seats.size + 1, designatedAt: at(-86_400_000), path: null });
    lives.set(conversationId, { conversationId, host: { state: "alive", pid: process.pid, kind: "structured" }, lifecycle: "waiting", reason: "host_alive_turn_idle" } as AgentLivenessRecord);
    writeSeatTickState(project, { ...emptySeatTickState(), seatEpoch: seats.get(project)!.seatEpoch, lastWakeAt: wakeAt });
    return conversationId;
  }
  const ports = { launch: async (body: Record<string, unknown>) => { bodies.push(body); return { status: 202, body: { state: "running", conversationId: "conversation_fixture_curator", launchId: "fixture" } }; },
    observe: async () => ({ state: "running" as const }), archive: () => {} };
  return { sources, seats, lives, bodies, seat, ports, controller: productionCurationController(sources, ports), tick: { ...tickInput(), project: PROJECT, now: NOW } };
}

test.each([
  { mapped: "codex", claude: "connected", codex: "signed-out", expected: "claude" },
  { mapped: "claude", claude: "signed-out", codex: "connected", expected: "codex" },
  { mapped: "codex", claude: "connected", codex: "cli-missing", expected: "claude" },
  { mapped: "claude", claude: "connected", codex: "connected", expected: "claude" },
  { mapped: "codex", claude: "signed-out", codex: "signed-out", expected: "codex" },
  { mapped: "codex", claude: "signed-out", codex: "connected", expected: "codex" },
] as const)("curator runtime follows engine availability %j", async scenario => {
  const { saveRoleOverrides, loadRoleOverrides } = await import("@/lib/roles/store");
  const { resolveSpawnRole } = await import("@/lib/roles/registry");
  const { defaultModelFor } = await import("@/lib/agent/models");
  saveRoleOverrides({ curator: { config: { engine: scenario.mapped, model: defaultModelFor(scenario.mapped), effort: "medium" } } });
  const before = loadRoleOverrides();
  fixture();
  const f = hostingFixture(); f.seat();
  const ports = { ...f.ports, engineReadiness: (engine: "claude" | "codex" | "antigravity", project: string | null) => {
    expect(project).toBe(PROJECT);
    return engine === "antigravity" ? "signed-out" as const : scenario[engine];
  } };
  expect(await productionCurationController(f.sources, ports).launchIfDue(f.tick)).toContain("launched");
  expect(f.bodies).toHaveLength(1);
  const body = f.bodies[0];
  const runtime = { engine: scenario.expected, model: defaultModelFor(scenario.expected), effort: scenario.expected === scenario.mapped ? "medium" : "high" };
  const resolved = resolveSpawnRole(body);
  expect(resolved.ok).toBe(true);
  expect(resolved.ok && resolved.value?.config).toMatchObject(runtime);
  expect(loadRoleOverrides()).toEqual(before);
  const persisted = resolveSpawnRole(readPass(machinePass()!.id)!.launchBody!);
  expect(persisted.ok && persisted.value?.config).toMatchObject(runtime);
});

test.each(["ENGINE_NOT_CONNECTED", "project_account_refused"])("curator selected engine refusal releases its pass: %s", async code => {
  const { defaultModelFor } = await import("@/lib/agent/models");
  fixture();
  const f = hostingFixture(); f.seat();
  const ports = { ...f.ports,
    engineReadiness: (engine: "claude" | "codex" | "antigravity") => engine === "claude" ? "connected" as const : "signed-out" as const,
    launch: async (body: Record<string, unknown>) => {
      f.bodies.push(body);
      // Credentials or account admission can change after runtime selection.
      return { status: 409, body: { code } };
    },
  };
  expect(await productionCurationController(f.sources, ports).launchIfDue(f.tick)).toContain("failed, no-account");
  expect(f.bodies).toHaveLength(1);
  expect(f.bodies[0]).toMatchObject({ engine: "claude", model: defaultModelFor("claude"), effort: "high" });
  expect(readPass(String(f.bodies[0].clientAttemptId))).toMatchObject({ state: "failed", failure: "no-account", endedAt: at() });
  expect(machinePass()).toBeNull();
});

test("curator recovery replays its persisted engine after connection changes", async () => {
  const { defaultModelFor } = await import("@/lib/agent/models");
  fixture();
  const f = hostingFixture(); f.seat();
  const firstPorts = { ...f.ports,
    engineReadiness: (engine: "claude" | "codex" | "antigravity") => engine === "claude" ? "connected" as const : "signed-out" as const,
    launch: async (body: Record<string, unknown>) => { f.bodies.push(body); return { status: 503, body: { code: "AUTO_UPDATE_DRAIN" } }; },
  };
  expect(await productionCurationController(f.sources, firstPorts).launchIfDue(f.tick)).toContain("held for the automatic update");
  const saved = machinePass()!;
  expect(saved.launchBody).toMatchObject({ engine: "claude", model: defaultModelFor("claude"), effort: "high" });
  const code = `import {readPassAuthority} from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify(readPassAuthority(${JSON.stringify(saved.id)}).launchBody));`;
  const child = Bun.spawn([process.execPath, "--eval", code], { env: process.env, stdout: "pipe", stderr: "pipe" });
  const [output, errors, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit, errors).toBe(0);
  expect(JSON.parse(output)).toEqual(saved.launchBody);
  const restarted = productionCurationController(f.sources, { ...f.ports,
    engineReadiness: () => { throw Error("a persisted attempt must retain its runtime"); },
  });
  expect(await restarted.reconcile(PROJECT)).toContain("launched");
  expect(f.bodies).toHaveLength(2);
  expect(f.bodies[1]).toEqual(f.bodies[0]);
  expect(machinePass()).toMatchObject({ id: saved.id, state: "running" });
});

test("one sweep shares in-flight and settled machine choices, with N host admissions", async () => {
  const f = hostingFixture();
  const projects = Array.from({ length: 8 }, (_, i) => `quiet-seat-${i}`);
  for (const project of projects) f.seat(project);
  const liveness = spyOn(f.sources, "liveness");
  const sweep = curationForSweep(f.controller);
  const inputs = projects.map(project => ({ ...f.tick, project }));
  await Promise.all(inputs.map(input => sweep.launchIfDue(input)));
  expect(liveness).toHaveBeenCalledTimes(projects.length);
  await sweep.launchIfDue(inputs[0]);
  expect(liveness).toHaveBeenCalledTimes(projects.length);
  // New sweeps own a new choice; no durable eligibility cache can outlive it.
  await curationForSweep(f.controller).launchIfDue(inputs[0]);
  expect(liveness).toHaveBeenCalledTimes(2 * projects.length);
  expect(f.bodies).toHaveLength(0);
});

test("review: a due project whose wake lands later in the sweep still launches", async () => {
  let dueProject: string | null = null, choices = 0;
  const controller = {
    reconcile: async () => null,
    launchIfDue: async () => { choices++; return dueProject ? `launched ${dueProject}` : null; },
  };
  const sweep = curationForSweep(controller, ["quiet-seat", PROJECT]);
  const early = sweep.launchIfDue({ ...tickInput(), project: "quiet-seat" });
  await Promise.resolve();
  expect(choices).toBe(0);
  // Eligibility changes after the early project requested the sweep's choice.
  dueProject = PROJECT;
  const due = sweep.launchIfDue({ ...tickInput(), project: PROJECT });
  expect(await Promise.all([early, due])).toEqual([`launched ${PROJECT}`, `launched ${PROJECT}`]);
  expect(choices).toBe(1);
});

test("review: a canceled first check cannot cancel the shared due curator admission", async () => {
  fixture(); const f = hostingFixture();
  f.seat("quiet-seat", at(86_400_000));
  f.seat(PROJECT, at(-1_000));
  const observedSignals: (AbortSignal | undefined)[] = [];
  const liveness = f.sources.liveness;
  f.sources.liveness = async (...args) => {
    observedSignals.push(seatTickWorkSignal());
    return liveness(...args);
  };
  const sweep = curationForSweep(f.controller, ["quiet-seat", PROJECT]);
  const quietWork = new SeatTickWork("quiet-seat", 1_000);
  let quietChoice!: Promise<string | null>;
  await quietWork.run(async () => {
    quietChoice = sweep.launchIfDue({ ...f.tick, project: "quiet-seat" });
    quietWork.close();
  });
  const dueWork = new SeatTickWork(PROJECT, 1_000);
  const dueChoice = await dueWork.run(() => sweep.launchIfDue(f.tick));
  await quietChoice;
  dueWork.close();
  expect(dueChoice).toContain("launched");
  expect(f.bodies).toHaveLength(1);
  expect(f.bodies[0]!.project).toBe(PROJECT);
  expect(observedSignals).toEqual([undefined]);
});

test.each([false, true])("shared incumbent recovery survives first-check cancellation: %s", async cancelFirst => {
  fixture(); const f = hostingFixture(); f.seat();
  const incumbent = pass();
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve: () => resolve() };
  };
  const entered = deferred(), unblock = deferred();
  const rawLiveness = f.sources.liveness;
  let reads = 0;
  f.sources.liveness = async request => {
    const signal = seatTickWorkSignal();
    if (++reads === 1) {
      entered.resolve();
      await unblock.promise;
    }
    signal?.throwIfAborted();
    return rawLiveness(request);
  };
  const controller = productionCurationController(f.sources, {
    ...f.ports,
    launch: async (body, authorize) => { authorize(); return f.ports.launch(body); },
  });
  const sweep = curationForSweep(controller, ["quiet-seat", PROJECT]);
  const firstWork = new SeatTickWork("quiet-seat", 60_000);
  const secondWork = new SeatTickWork(PROJECT, 60_000);
  const first = firstWork.run(() => sweep.reconcile("quiet-seat"));
  let second: Promise<string | null> | undefined;
  try {
    await entered.promise;
    expect(f.bodies).toHaveLength(0);
    expect(readPass(incumbent.id)?.state).toBe("claimed");
    if (cancelFirst) firstWork.close();
    second = secondWork.run(() => sweep.reconcile(PROJECT));
    expect(second).toBe(first);
    unblock.resolve();
    const results = await Promise.all([first, second]);
    expect(f.bodies).toHaveLength(1);
    expect(results[0]).toContain("launched");
    expect(results[1]).toBe(results[0]);
    expect(readPass(incumbent.id)).toMatchObject({ state: "running", failure: null });
    expect(machinePass()?.id).toBe(incumbent.id);
    expect(await sweep.reconcile(PROJECT)).toBe(results[0]);
    expect(f.bodies).toHaveLength(1);
  } finally {
    unblock.resolve();
    await Promise.allSettled([first, ...(second ? [second] : [])]);
    firstWork.close(); secondWork.close();
  }
});

for (const boundary of ["liveness", "observation", "dispatch"] as const) {
  test.each(["demotion", "replacement"] as const)(`shared incumbent recovery refuses %s during ${boundary}`, async change => {
    fixture(); const f = hostingFixture(); f.seat();
    const incumbent = pass();
    if (boundary === "observation") patchPass(incumbent.id, { state: "launching", launchedAt: at(-1_000) });
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { promise, resolve: () => resolve() };
    };
    const entered = deferred(), unblock = deferred();
    const hold = async () => { entered.resolve(); await unblock.promise; };
    const rawLiveness = f.sources.liveness;
    let reads = 0, current = true;
    f.sources.liveness = async request => {
      if (++reads === 1 && boundary === "liveness") await hold();
      return rawLiveness(request);
    };
    const controller = productionCurationController(f.sources, {
      ...f.ports,
      observe: async () => {
        if (boundary === "observation") await hold();
        return { state: "ended", conversationId: "conversation_recovered_curator", finalText: "Checked the fixture scopes." };
      },
      launch: async (body, authorize) => {
        if (boundary === "dispatch") await hold();
        authorize();
        return f.ports.launch(body);
      },
    });
    const sweep = curationForSweep(controller, [PROJECT], () => current);
    const work = new SeatTickWork(PROJECT, 60_000);
    const recovery = work.run(() => sweep.reconcile(PROJECT));
    try {
      await entered.promise;
      expect(f.bodies).toHaveLength(0);
      const held = readPass(incumbent.id);
      work.close();
      if (change === "demotion") current = false; else f.seat(PROJECT);
      unblock.resolve();
      if (boundary === "dispatch") {
        await expect(recovery).rejects.toThrow(change === "demotion" ? "curation sweep ended" : "curation admission held");
      } else if (change === "demotion") {
        expect(await recovery).toBeNull();
      } else {
        expect(await recovery).toContain("abandoned");
      }
      expect(f.bodies).toHaveLength(0);
      if (change === "demotion") {
        expect(readPass(incumbent.id)).toEqual(held);
        // The promoted sweep may recover the pass the old release left intact.
        expect(await curationForSweep(f.controller).reconcile(PROJECT)).toContain("launched");
        expect(f.bodies).toHaveLength(1);
      } else {
        expect(readPass(incumbent.id)?.failure).toContain("abandoned");
      }
    } finally {
      unblock.resolve();
      await Promise.allSettled([recovery]);
      work.close();
    }
  });
}

test("release demotion fences the shared curator launch after project checks stop", async () => {
  const { seatTickWorkSignal } = await import("@/lib/monitor/seatTickWork");
  fixture(); const f = hostingFixture(); f.seat();
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve: () => resolve() };
  };
  const launchEntered = deferred(), unblockLaunch = deferred();
  const controller = productionCurationController(f.sources, {
    ...f.ports,
    launch: async (body, authorize) => {
      launchEntered.resolve();
      await unblockLaunch.promise;
      authorize();
      return f.ports.launch(body);
    },
  });
  const entered = deferred(), unblock = deferred(), completed = deferred();
  const rawLiveness = f.sources.liveness;
  f.sources.liveness = async request => {
    const signal = seatTickWorkSignal();
    entered.resolve();
    await unblock.promise;
    signal?.throwIfAborted();
    return rawLiveness(request);
  };
  let state = emptySeatTickState();
  const sources = {
    ...f.sources,
    prepareRead: async () => {},
    seatFor: () => ({ active: null, pending: null, history: [] }),
    activeSeats: () => [PROJECT], pipelines: () => [], archivedPipelines: () => [], tasks: () => [],
    liveness: async () => [], lifecycleJournal: () => ({ version: 1 as const, lastSeq: 0, events: [], retired: [] }),
    retirementReport: () => null, reports: undefined, maintenanceRuns: () => [], recordRuleReports: undefined,
    recordDeploySnapshots: undefined, workerCounts: undefined,
  };
  const dependencies = {
    sources, policy: tickInput().policy, reconcileSeat: () => null,
    readState: () => state, writeState: (_project: string, next: typeof state) => { state = next; },
    appendRecord: () => {}, readRecords: () => [], ensureCard: () => true,
    curation: {
      reconcile: controller.reconcile,
      launchIfDue: async (input: Parameters<typeof controller.launchIfDue>[0]) => {
        try { return await controller.launchIfDue(input); }
        finally { completed.resolve(); }
      },
    },
    release: null, maintenance: null, turbo: () => {}, recordSuccessions: () => [],
  };
  const running = reconcileSeatTick({ ...dependencies, ownsTraffic: () => true });
  try {
    await entered.promise;
    unblock.resolve();
    await launchEntered.promise;
    await reconcileSeatTick({ ...dependencies, ownsTraffic: () => false });
    unblockLaunch.resolve();
    await running;
    await completed.promise;
    expect(f.bodies).toHaveLength(0);
    expect(machinePass()?.state).not.toBe("running");
  } finally {
    unblock.resolve();
    unblockLaunch.resolve();
    await running;
  }
});

test("a sweep starting at a disabled project still launches a due eligible project", async () => {
  fixture(); const f = hostingFixture(); f.seat();
  const sweep = curationForSweep(f.controller);
  await sweep.launchIfDue({ ...f.tick, project: "disabled-seat", settings: { ...f.tick.settings, enabled: false } });
  expect(await sweep.launchIfDue(f.tick)).toContain("launched");
  expect(f.bodies).toHaveLength(1);
  expect(f.bodies[0].project).toBe(PROJECT);
});
// Helper lease records carry kernel identities on Linux.
test.skipIf(process.platform !== "linux")("curation fixture cleanup stops its recorded disk-pressure helper", async () => {
  const f = hostingFixture();
  await f.sources.diskPressure!();
  const records = fs.readdirSync(path.join(dir, "helpers")).filter(file => file.endsWith(".json"))
    .map(file => JSON.parse(fs.readFileSync(path.join(dir, "helpers", file), "utf8")))
    .filter(record => record.name === "worktree-sweep" && record.ownerPid === process.pid);
  expect(records).toHaveLength(1);
  const [record] = records;
  expect(record.ownerIdentity).toBe(captureProcessIdentity(process.pid).startIdentity);
  const identities = [captureProcessIdentity(record.pid, undefined, record.identity),
    captureProcessIdentity(record.group, undefined, record.groupIdentity)];
  for (const identity of identities) expect(processIdentityStatus(identity)).toBe("alive");

  await cleanupFixture();

  for (const identity of identities) expect(processIdentityStatus(identity)).toBe("dead");
  expect(fs.existsSync(dir)).toBe(false);
}, 15_000);

test("curator admission joins a hidden system task without an open board task", async () => {
  fixture(); const f = hostingFixture(); f.seat();
  expect(await f.controller.launchIfDue(f.tick)).toContain("launched");
  const body = f.bodies[0];
  expect(body.taskId).toBeString();
  // Exercise the real shared reservation membership prerequisite, including
  // the conversation which makes board:hidden alone insufficient.
  admitReservedLaunch({ engine: "codex", cwd: dir, explicitProject: PROJECT, clientAttemptId: String(body.clientAttemptId), role: "curator", taskIds: [String(body.taskId)] },
    { conversationId: "conversation_fixture_curator", launchId: "launch_fixture_curator" }, reason => { throw new Error(reason); }, {
      commit: input => commitTaskMembership(input, path.join(dir, "tasks.json")), pipelineContext: () => null, projectForCwd: () => PROJECT,
    });
  const tasks = loadTasks(path.join(dir, "tasks.json"));
  expect(tasks).toHaveLength(1);
  expect(tasks.filter(task => task.status !== "done")).toHaveLength(0);
  expect(tasks[0].assignments[0].conversationId).toBe("conversation_fixture_curator");
  expect(groupHideState(tasks[0], { members: [], pipelines: [] }).hidden).toBe(true);
  expect(readPass(String(body.clientAttemptId))?.conversationId).toBe("conversation_fixture_curator");
  expect(await f.controller.reconcile(PROJECT)).toBeNull();
  expect(loadTasks(path.join(dir, "tasks.json"))).toHaveLength(1);
});
test("the engines memory source pauses curator admission and preserves its store", async () => {
  fixture(); const f = hostingFixture(); f.seat();
  chooseSource("engines");
  const before = machinePass();
  expect(await f.controller.launchIfDue(f.tick)).toContain("paused, memory off");
  expect(f.bodies).toHaveLength(0); expect(machinePass()).toEqual(before);
  chooseSource("unchosen");
});

test("enabled settings with a gone designated host never launch or resume curation", async () => {
  fixture(); const f = hostingFixture(), id = f.seat();
  f.lives.set(id, { ...f.lives.get(id)!, host: { state: "gone", kind: "none", pid: null }, lifecycle: "gone" });
  expect(await f.controller.launchIfDue(f.tick)).toContain("seat");
  expect(f.bodies).toHaveLength(0); expect(machinePass()).toBeNull();
  const p = pass();
  expect(await f.controller.reconcile(PROJECT)).toContain("abandoned");
  expect(f.bodies).toHaveLength(0);
  expect(readPass(p.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("abandoned") });
  expect(machinePass()).toBeNull();
});
test("a live seat needs a delivered wake within two configured intervals", async () => {
  fixture(); const f = hostingFixture();
  const interval = f.tick.settings.wakeIntervalMs;
  f.seat(PROJECT, at(-2 * interval - 1));
  expect(await f.controller.launchIfDue(f.tick)).toContain("wake");
  expect(f.bodies).toHaveLength(0); expect(machinePass()).toBeNull();
  writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 1, lastWakeAt: at(-2 * interval) });
  expect(await f.controller.launchIfDue(f.tick)).toContain("launched");
  expect(f.bodies).toHaveLength(1);
});
test("scheduled custody crosses the wake boundary without a replacement launch", async () => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("./custody.fixture");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    const { pass: initial } = await f.start();
    f.setNow(CUSTODY_NOW + 20 * 60_000);
    expect(await f.controller.reconcile(CUSTODY_PROJECT)).toBeNull();
    f.setNow(CUSTODY_NOW + 20 * 60_000 + 1);
    expect(await f.controller.reconcile(CUSTODY_PROJECT)).toBeNull();
    expect(machinePass()).toMatchObject({ id: initial.id, conversationId: initial.conversationId, state: "running" });
    expect(f.launches).toBe(1);
    expect(initial.admittedHost).toEqual({ conversationId: f.seatId, seatEpoch: f.seat.seatEpoch, designatedAt: f.seat.designatedAt });
    patchPass(initial.id, { admittedHost: { ...initial.admittedHost!, seatEpoch: 99 } });
    expect(readPassAuthority(initial.id)?.admittedHost).toEqual(initial.admittedHost);
    await reviewEverything(initial.id);
    const completed = productionCurationController(f.sources, { ...f.ports, observe: async () => ({ state: "ended", finalText: "Checked the fixture scopes and retained the guidance." }) });
    expect(await completed.reconcile(CUSTODY_PROJECT)).toContain("settled");
    expect(readPass(initial.id)).toMatchObject({ state: "succeeded", counts: { calls: 0, changed: 0 } });
    expect(machinePass()).toBeNull();
  } finally { f.registry.close(); }
});

test("scheduled custody survives a process restart and retains the original finite timeout", async () => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT } = await import("./custody.fixture");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    const { pass: initial } = await f.start();
    const restart = async (delta: number) => {
      const script = `
        import { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } from ${JSON.stringify(path.join(import.meta.dir, "custody.fixture.ts"))};
        import { curatorRecoveryGuard } from ${JSON.stringify(path.join(import.meta.dir, "admission.ts"))};
        import { readPass, machinePass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
        const f = scheduledCustodyFixture(${JSON.stringify(dir)}, { seatId: ${JSON.stringify(f.seatId)}, now: CUSTODY_NOW + ${delta} });
        let refused = null;
        try { const guard = await curatorRecoveryGuard(${JSON.stringify(initial.conversationId)}, f.sources); guard(); }
        catch (error) { refused = error.message; }
        const detail = await f.controller.reconcile(CUSTODY_PROJECT);
        console.log(JSON.stringify({ refused, detail, pass: readPass(${JSON.stringify(initial.id)}), machine: machinePass()?.id ?? null, launches: f.launches }));
        f.registry.close();
      `;
      const child = Bun.spawn([process.execPath, "--eval", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
      const [exit, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      assertStateChildSuccess(exit, error);
      return JSON.parse(output);
    };
    const recovered = await restart(20 * 60_000 + 1);
    expect(recovered).toMatchObject({ refused: null, detail: null, launches: 0, machine: initial.id,
      pass: { id: initial.id, project: initial.project, conversationId: initial.conversationId, launchId: initial.launchId, claimedAt: initial.claimedAt, launchedAt: initial.launchedAt, state: "running" } });
    const expired = await restart(60 * 60_000);
    expect(expired).toMatchObject({ refused: expect.stringContaining("timed-out"), launches: 0, machine: null, pass: { state: "failed", outcome: "unread", failure: "timed-out" } });
  } finally { f.registry.close(); }
}, 20_000);

test("a curator permission check sees a receipt revoked by a second registry connection", async () => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT } = await import("./custody.fixture");
  const { curatorRecoveryGuard } = await import("./admission");
  const previousBackend = process.env.LLV_AGENT_REGISTRY_SQLITE;
  process.env.LLV_AGENT_REGISTRY_SQLITE = "sqlite";
  let peer: AgentRegistry | undefined, registry: AgentRegistry | undefined;
  try {
    fixture(roleScope(CUSTODY_PROJECT, "builder"));
    const f = scheduledCustodyFixture(dir);
    registry = f.registry;
    const { pass } = await f.start();
    const check = await curatorRecoveryGuard(pass.conversationId!, f.sources);
    expect(check().id).toBe(pass.id);
    peer = new AgentRegistry(path.join(dir, "custody-registry.json"));
    peer.agentStateWrite(file => { file.receipts[pass.launchId!]!.state = "failed"; });
    expect(check).toThrow();
  } finally {
    peer?.close();
    registry?.close();
    if (previousBackend === undefined) delete process.env.LLV_AGENT_REGISTRY_SQLITE;
    else process.env.LLV_AGENT_REGISTRY_SQLITE = previousBackend;
  }
});

test.each(["seat-epoch", "seat-conversation", "designation", "host-gone", "wakes-off", "curator-off", "deployment", "memory-off", "receipt-failed", "wrong-conversation", "machine-claim-lost"] as const)("scheduled custody still refuses %s after wake expiry", async kind => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("./custody.fixture");
  const { curatorRecoveryGuard } = await import("./admission");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    const { pass: initial } = await f.start(kind === "receipt-failed");
    f.setNow(CUSTODY_NOW + 20 * 60_000 + 1);
    // Positive control proves the same production recovery guard admits this pass.
    const guard = await curatorRecoveryGuard(initial.conversationId!, f.sources); guard();
    if (kind === "seat-epoch") {
      f.seat.seatEpoch++;
      writeSeatTickState(CUSTODY_PROJECT, { ...emptySeatTickState(), seatEpoch: f.seat.seatEpoch, lastWakeAt: new Date(CUSTODY_NOW + 20 * 60_000 + 1).toISOString() });
    }
    if (kind === "seat-conversation") f.seat.conversationId = initial.conversationId as typeof f.seat.conversationId;
    if (kind === "designation") f.seat.designatedAt = new Date(CUSTODY_NOW + 1).toISOString();
    if (kind === "host-gone") f.policy({ seatAlive: false });
    if (kind === "wakes-off") f.policy({ enabled: false });
    if (kind === "curator-off") f.policy({ curatorEnabled: false });
    if (kind === "deployment") f.policy({ deployment: true });
    if (kind === "memory-off") chooseSource("engines");
    if (kind === "receipt-failed") expect(f.registry.failSpawn(initial.launchId!, "fixture launch refused")).toBe(true);
    if (kind === "wrong-conversation") patchPass(initial.id, { conversationId: "conversation_other" });
    if (kind === "machine-claim-lost") patchPass(initial.id, { state: "succeeded", endedAt: new Date(CUSTODY_NOW + 20 * 60_000).toISOString() });
    await expect(curatorRecoveryGuard(initial.conversationId!, f.sources)).rejects.toThrow();
    expect(f.launches).toBe(1);
  } finally { chooseSource("unchosen"); f.registry.close(); }
});

test("scheduled custody does not extend an unadmitted launch or transfer to a replacement seat", async () => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("./custody.fixture");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    let observed = false;
    const controller = productionCurationController(f.sources, { ...f.ports,
      launch: async (_body, authorize) => { authorize(); return { status: 202, body: { state: "starting" } }; },
      observe: async () => { observed = true; return { state: "running" }; },
    });
    const { effectiveSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
    const settings = effectiveSeatTickSettings(f.sources.settings(CUSTODY_PROJECT), CUSTODY_NOW, 600_000);
    await controller.launchIfDue({ project: CUSTODY_PROJECT, now: CUSTODY_NOW, settings } as never);
    const initial = machinePass()!;
    expect(initial.state).toBe("launching");
    expect(f.registry.spawnReceiptForClientAttempt(initial.id)).toBeNull();
    f.setNow(CUSTODY_NOW + 20 * 60_000 + 1);
    expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("no delivered seat wake");
    expect(observed).toBe(false); expect(machinePass()).toBeNull();
  } finally { f.registry.close(); }
});

test("scheduled custody rechecks the original seat after observation", async () => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("./custody.fixture");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    const { pass: initial } = await f.start();
    f.setNow(CUSTODY_NOW + 20 * 60_000 + 1);
    let observed = false;
    const controller = productionCurationController(f.sources, { ...f.ports, observe: async () => {
      observed = true;
      f.seat.seatEpoch++;
      writeSeatTickState(CUSTODY_PROJECT, { ...emptySeatTickState(), seatEpoch: f.seat.seatEpoch, lastWakeAt: new Date(CUSTODY_NOW + 20 * 60_000 + 1).toISOString() });
      return { state: "running" };
    } });
    expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("abandoned");
    expect(observed).toBe(true);
    expect(readPass(initial.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("designated seat changed") });
    expect(machinePass()).toBeNull();
  } finally { f.registry.close(); }
});

test.each(["memory-off", "deployment"] as const)("scheduled custody retains terminal observation during %s", async kind => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("./custody.fixture");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    const { pass: initial } = await f.start();
    f.setNow(CUSTODY_NOW + 20 * 60_000 + 1);
    await reviewEverything(initial.id);
    if (kind === "memory-off") chooseSource("engines"); else f.policy({ deployment: true });
    // Terminal observation retains existing settlement behavior during a hold.
    const controller = productionCurationController(f.sources, { ...f.ports,
      observe: async () => ({ state: "ended", finalText: "The fixture turn ended." }),
    });
    expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("settled");
    expect(readPass(initial.id)).toMatchObject({ state: "succeeded", failure: null });
    expect(machinePass()).toBeNull();
  } finally { chooseSource("unchosen"); f.registry.close(); }
});

test("a curation launch that failed records its reason", async () => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("./custody.fixture");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    const { pass: initial } = await f.start();
    f.setNow(CUSTODY_NOW + 20 * 60_000 + 1);
    const controller = productionCurationController(f.sources, { ...f.ports,
      observe: async () => ({ state: "failed", failure: { kind: "launch-failed", detail: "Codex cannot start its sandbox on this host.\nCause: fixture" } }) });
    expect(await controller.reconcile(CUSTODY_PROJECT)).toContain("curation: failed, launch-failed: Codex cannot start");
    expect(readPass(initial.id)).toMatchObject({ state: "failed", failure: "launch-failed", launchDetail: "Codex cannot start its sandbox on this host. Cause: fixture" });
    expect(machinePass()).toBeNull();
  } finally { f.registry.close(); }
});

test("scheduled recovery keeps the timeout when launch time is absent", async () => {
  const { scheduledCustodyFixture, CUSTODY_PROJECT, CUSTODY_NOW } = await import("./custody.fixture");
  const { curatorRecoveryGuard } = await import("./admission");
  fixture(roleScope(CUSTODY_PROJECT, "builder"));
  const f = scheduledCustodyFixture(dir);
  try {
    const { pass: initial } = await f.start();
    patchPass(initial.id, { launchedAt: null });
    f.setNow(CUSTODY_NOW + 60 * 60_000);
    writeSeatTickState(CUSTODY_PROJECT, { ...emptySeatTickState(), seatEpoch: f.seat.seatEpoch, lastWakeAt: new Date(CUSTODY_NOW + 60 * 60_000).toISOString() });
    await expect(curatorRecoveryGuard(initial.conversationId!, f.sources)).rejects.toThrow("timed-out");
    expect(readPass(initial.id)).toMatchObject({ state: "failed", outcome: "unread", failure: "timed-out" });
    expect(machinePass()).toBeNull();
  } finally { f.registry.close(); }
});

test("delayed confirmation keeps the delivery time for curator freshness", async () => {
  fixture(); const f = hostingFixture();
  const interval = f.tick.settings.wakeIntervalMs;
  f.seat(PROJECT, at(-interval - 1));
  const reachedAt = at(-2 * interval - 1);
  const commit = seatTickWakeCommitPlan({ kind: "wake", reasons: [{ kind: "interval", detail: "fixture" }], items: [], deferred: 0 } as never,
    { fingerprint: "fixture", eventsThrough: 0 })!;
  const delivered = seatTickWakeCommit(emptySeatTickState(), {
    ...commit,
  }, NOW, reachedAt);
  writeSeatTickState(PROJECT, { ...delivered, seatEpoch: 1 });
  expect(delivered.lastWakeAt).toBe(reachedAt);
  expect(await f.controller.launchIfDue(f.tick)).toContain("no eligible project");
  expect(f.bodies).toHaveLength(0);
  expect(machinePass()).toBeNull();
});
test("the machine pass chooses the most recently woken eligible project", async () => {
  fixture("machine"); const f = hostingFixture();
  f.seat(PROJECT, at(-20_000)); f.seat("newer-fixture", at(-1000));
  const gone = f.seat("gone-fixture", at());
  f.lives.set(gone, { ...f.lives.get(gone)!, host: { state: "gone", kind: "none", pid: null }, lifecycle: "gone" });
  expect(await f.controller.launchIfDue(f.tick)).toContain("launched");
  expect(f.bodies).toHaveLength(1);
  expect(f.bodies[0].project).toBe("newer-fixture");
  expect(machinePass()?.project).toBe("newer-fixture");
});
test("project-only rules are curated in their eligible project", async () => {
  fixture(); const f = hostingFixture(); f.seat(PROJECT, at(-20_000)); f.seat("empty-fixture", at());
  expect(await f.controller.launchIfDue(f.tick)).toContain("launched");
  expect(machinePass()?.project).toBe(PROJECT);
});
test("equal delivered wakes choose by project key regardless of sweep order", async () => {
  fixture("machine"); const f = hostingFixture(); f.seat("z-fixture"); f.seat("a-fixture");
  expect(await f.controller.launchIfDue({ ...f.tick, project: "z-fixture" })).toContain("launched");
  expect(machinePass()?.project).toBe("a-fixture");
});
test.each(["missing", "retired", "never-woken", "predecessor-epoch", "predecessor-time", "future-wake", "disabled", "shorter-interval", "unreadable-liveness"] as const)("%s seat evidence never hosts curation", async kind => {
  fixture(); const f = hostingFixture(); f.seat();
  if (kind === "missing") f.seats.clear();
  if (kind === "retired") f.sources.registry().conversation = () => ({ supersededBy: { conversationId: "conversation_successor" }, generations: [] }) as never;
  if (kind === "never-woken") writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 1 });
  if (kind === "predecessor-epoch") writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 2, lastWakeAt: at(-1000) });
  if (kind === "predecessor-time") f.seats.get(PROJECT)!.designatedAt = at();
  if (kind === "future-wake") writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 1, lastWakeAt: at(1) });
  if (kind === "disabled") { const read = f.sources.settings; f.sources.settings = project => ({ ...read(project), enabled: false }); }
  if (kind === "shorter-interval") {
    const read = f.sources.settings; f.sources.settings = project => ({ ...read(project), wakeIntervalMinutes: 10 });
    writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 1, lastWakeAt: at(-20 * 60_000 - 1) });
  }
  if (kind === "unreadable-liveness") f.sources.liveness = async () => { throw Error("fixture liveness unreadable"); };
  expect(await f.controller.launchIfDue(f.tick)).toContain("no eligible project");
  expect(f.bodies).toHaveLength(0); expect(machinePass()).toBeNull();
  const p = pass();
  expect(await f.controller.reconcile("another-fixture")).toContain("abandoned");
  expect(f.bodies).toHaveLength(0); expect(readPass(p.id)?.state).toBe("failed");
});
test("an incumbent that loses its host is abandoned from another project's restart sweep", async () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), f = hostingFixture();
  f.seat(); f.seat("other-fixture", at());
  const p = pass();
  applyCuration(p, input({ [scope]: [one] }, { rewrite: [{ id: one, rule: text + " Read its revision.", note: "Retain the revision check." }] }), at(100));
  patchPass(p.id, { state: "running", launchedAt: at(), conversationId: "conversation_fixture_curator", launchBody: { project: PROJECT, clientAttemptId: p.id } });
  let observations = 0;
  const controller = productionCurationController(f.sources, { ...f.ports, observe: async () => {
    observations++; f.seats.delete(PROJECT);
    return { state: "running" };
  } });
  expect(await controller.reconcile("other-fixture")).toContain("abandoned");
  expect(observations).toBe(1); expect(f.bodies).toHaveLength(0);
  expect(readPass(p.id)).toMatchObject({ state: "partial", outcome: "partial", failure: expect.stringContaining("abandoned"), counts: { rewritten: 1 } });
  expect(machinePass()).toBeNull();
  expect(row(one).rule).toBe(text + " Read its revision.");
  expect(await productionCurationController(f.sources, f.ports).reconcile("other-fixture")).toBeNull();
  revertCuratorPass(p.id, at(2000)); expect(row(one).rule).toBe(text);
});
test("deferred curator spawn rechecks host eligibility before admission", async () => {
  fixture(); const f = hostingFixture(); f.seat();
  let refused = false;
  const controller = productionCurationController(f.sources, { ...f.ports,
    launch: async (_body, ...args: unknown[]) => {
      f.seats.delete(PROJECT);
      try { (args[0] as (() => void) | undefined)?.(); }
      catch { refused = true; }
      return { status: refused ? 409 : 202, body: { state: "starting" } };
    },
  });
  expect(await controller.launchIfDue(f.tick)).toContain("abandoned");
  expect(refused).toBe(true);
  expect(machinePass()).toBeNull();
  expect(curationView(PROJECT).passes[0].failure).toContain("abandoned");
});
test("abandonment reason survives failed archive placement", async () => {
  fixture(); const f = hostingFixture(), p = pass();
  const controller = productionCurationController(f.sources, { ...f.ports, archive: () => { throw Error("fixture placement unavailable"); } });
  const detail = await controller.reconcile(PROJECT);
  expect(detail).toContain("abandoned: no designated seat"); expect(detail).toContain("archive placement pending");
  expect(readPass(p.id)?.failure).toBe("abandoned: no designated seat"); expect(machinePass()).toBeNull();
});
test("restart sweep settles an ineligible incumbent even without seats or open work", async () => {
  fixture(); const f = hostingFixture(), p = pass();
  const records = await reconcileSeatTick({ sources: { ...f.sources, tasks: () => [], archivedPipelines: () => [],
    lifecycleJournal: () => ({ version: 1, lastSeq: 0, events: [], retired: [] }),
    reports: undefined, recordDeploySnapshots: undefined, recordRuleReports: undefined, maintenanceRuns: () => [],
  }, curation: f.controller, maintenance: null, release: null, ownsTraffic: async () => true,
    recordSuccessions: () => [], reconcileSeat: () => null, appendRecord: () => {}, ensureCard: () => true });
  expect(records.some(record => record.project === PROJECT && record.detail?.includes("abandoned"))).toBe(true);
  expect(readPass(p.id)?.failure).toContain("abandoned");
  expect(machinePass()).toBeNull(); expect(f.bodies).toHaveLength(0);
});
function refusal(p: CuratorPass, edit: CurationApply, code: string) {
  const before = JSON.stringify(roleMemoryCollection()!.snapshot());
  try { applyCuration(p, edit, at(100)); throw Error("accepted invalid apply"); }
  catch (error) { expect((error as { code?: string }).code).toBe(code); }
  expect(JSON.stringify(roleMemoryCollection()!.snapshot())).toBe(before);
}

test("first pass, timed quiet pass, ten lessons and failed passes share the interval", () => {
  expect(curationStatus(PROJECT, NOW).due).toBe(false);
  fixture(); const p = pass(); expect(p).not.toBeNull(); expect(pass()).toBeNull();
  ended(p);
  expect(curationStatus(PROJECT, NOW + 1000 + CURATION_INTERVAL_MS - 1).due).toBe(false);
  expect(curationStatus(PROJECT, NOW + 1000 + CURATION_INTERVAL_MS).due).toBe(true);
  for (let n = 0; n < 10; n++) {
    const source: RuleSource = { project: PROJECT, pipelineId: "early", stageId: "build", attempt: n, roleId: "builder", fixRound: false, conversationId: ["conversation", "early"].join("_") };
    recordLessonRequest({ ...source, at: at(2000 + n) });
    leaveLessons({ request: source, source, lessons: [{ scope: "role", rule: `Inspect scope guidance before changing stored item ${n}.`, why }], none: null, now: at(2000 + n) });
    expect(curationStatus(PROJECT, NOW + 3000).due).toBe(false);
  }
  expect(pass(NOW + 3000)).toBeNull();
  const early = pass(NOW + CURATION_INTERVAL_MS + 1000); expect(early).not.toBeNull();
  patchPass(early.id, { state: "failed", endedAt: at(CURATION_INTERVAL_MS + 2000), failure: "no-account" });
  expect(curationStatus(PROJECT, NOW + 33 * 60_000).due).toBe(false);
  expect(curationStatus(PROJECT, NOW + 2 * CURATION_INTERVAL_MS + 2000).due).toBe(true);
});
test("claims serialize projects sharing a machine, with no live rules there is no pass", () => {
  fixture(); const first = pass();
  fixture(roleScope("other", "builder"));
  expect(claimPass({ project: "other", repoDir: dir, now: NOW })).toBeNull();
  expect(machinePass()?.id).toBe(first.id);
  ended(first);
  expect(claimPass({ project: "other", repoDir: dir, now: NOW })).not.toBeNull();
});
test.each(["succeeded", "failed"] as const)("a %s pass counts later lessons and rewrites at the same clock instant", state => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  if (state === "succeeded") applyCuration(p, input({ [scope]: [one] }), at());
  patchPass(p.id, { state, endedAt: at(1000), ...(state === "failed" ? { failure: "no-account" } : {}) });
  expect(curationStatus(PROJECT, NOW + 2000).newLessons).toBe(0);
  for (let n = 0; n < 10; n++) {
    const source: RuleSource = { project: PROJECT, pipelineId: "clock-boundary", stageId: "build", attempt: n, roleId: "builder", fixRound: false, conversationId: "clock-conversation" };
    recordLessonRequest({ ...source, at: at() });
    leaveLessons({ request: source, source, lessons: n % 2 ? [] : [{ scope: "role", rule: `Inspect stored guidance before applying condition ${n}.`, why }],
      ...(n % 2 ? { rewrite: { id: one, rule: `Inspect the current scope before applying condition ${n}.`, why } } : {}), none: null, now: at() });
    const status = curationStatus(PROJECT, NOW + 2000);
    expect(status.newLessons).toBe(n + 1);
    expect(status.due).toBe(false);
  }
  expect(pass(NOW + 2000)).toBeNull();
  expect(pass(NOW + CURATION_INTERVAL_MS + 1000)).not.toBeNull();
  expect(curationStatus(PROJECT, NOW + CURATION_INTERVAL_MS + 1000).newLessons).toBe(0);
});
test("curator reads and the window distinguish rewrites across the same clock instant", async () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  const shown = () => projectView(PROJECT).scopes.find(item => item.scope === scope)!.active.find(item => item.id === one)!;
  expect(shown().awaitingCuration).toBe(true);
  applyCuration(p, input({ [scope]: [one] }), at());
  expect(shown().awaitingCuration).toBe(false);
  const source: RuleSource = { project: PROJECT, pipelineId: "clock-read", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "clock-reader" };
  recordLessonRequest({ ...source, at: at() });
  leaveLessons({ request: source, source, lessons: [], rewrite: { id: one, rule: "Inspect the current readers before changing stored guidance.", why }, none: null, now: at() });
  expect(shown().awaitingCuration).toBe(true);
  const page = await readCuration(p, scope);
  expect("rules" in page && page.rules.find(item => item.id === one)?.newSincePass).toBe(true);
  ended(p);
  const next = pass(NOW + CURATION_INTERVAL_MS + 1000);
  applyCuration(next, input({ [scope]: [one] }), at());
  expect(shown().awaitingCuration).toBe(false);
  const reread = await readCuration(next, scope);
  expect("rules" in reread && reread.rules.find(item => item.id === one)?.newSincePass).toBe(false);
});
test.each([roleScope(PROJECT, "builder"), "role:*:builder"])("only project-local rules accept a later agent rewrite at the same clock instant in %s", to => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: to === scope ? [one] : [], ...(to === scope ? {} : { [to]: [one] }) }, {
    rewrite: [{ id: one, rule: "Inspect the scope readers before changing stored guidance.", note: why }], ...(to === scope ? {} : { move: [{ id: one, to, note: "The target scope has the same readers." }] }),
  }), at());
  const source: RuleSource = { project: PROJECT, pipelineId: "clock-undo", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "clock-writer" };
  recordLessonRequest({ ...source, at: at() });
  const later = "Inspect current readers and scope ownership before changing stored guidance.";
  if (to !== scope) {
    expect(() => leaveLessons({ request: source, source, lessons: [], rewrite: { id: one, rule: later, why }, none: null, now: at() })).toThrow("only the curator");
    expect(row(one).rule).toBe("Inspect the scope readers before changing stored guidance.");
    ended(p);
    expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
    expect(row(one).scope).toBe(scope);
    return;
  }
  leaveLessons({ request: source, source, lessons: [], rewrite: { id: one, rule: later, why }, none: null, now: at() });
  ended(p);
  expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([one]);
  expect(row(one).rule).toBe(later);
  expect(row(one).scope).toBe(to);
});
test("pass undo preserves another curator's ranking at the same clock instant", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), two = fixture(scope), three = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: [one, two, three] }), at());
  ended(p);
  const next = pass(NOW + CURATION_INTERVAL_MS + 1000);
  applyCuration(next, input({ [scope]: [two, one, three] }), at());
  ended(next, CURATION_INTERVAL_MS + 2000);
  expect(revertCuratorPass(p.id, at(CURATION_INTERVAL_MS + 3000)).skipped.sort()).toEqual([one, two, three].sort());
  expect(projectView(PROJECT).scopes.find(item => item.scope === scope)!.active.map(item => item.id)).toEqual([three, one, two]);
});
test("scope rereads retain departures from every call of the current pass", async () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), two = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: [two] }, { archive: [{ id: one, reason: "stale", note: "The first old command was replaced." }] }), at(100));
  applyCuration(p, input({ [scope]: [] }, { archive: [{ id: two, reason: "task-specific", note: "The second row records one completed task." }] }), at(200));
  const page = await readCuration(p, scope);
  expect("rules" in page && page.rules.map(r => r.id).sort()).toEqual([one, two].sort());
});
test("read pages are revision bound and include scaffold, budget archives and prior text", async () => {
  const scope = roleScope(PROJECT, "builder");
  for (let n = 0; n < 80; n++) fixture(scope, { id: `r_page_${String(n).padStart(3, "0")}`, rule: `${text} Check owner/task/receipt identifiers; preserve proof; verify state; retain evidence. ${n}` });
  const archive = fixture(scope, { state: "archived", reason: "budget" });
  const p = pass(); const first = await readCuration(p, scope);
  if (!("cursor" in first)) throw Error("expected a scope page");
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(24_000);
  expect(first).toHaveProperty("scaffold"); expect(first.cursor).toBeTruthy();
  let cursor = first.cursor; const entries = [...first.rules];
  while (cursor) { const next = await readCuration(p, scope, cursor); if (!("rules" in next)) throw Error("expected a scope page"); expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(24_000); entries.push(...next.rules); cursor = next.cursor; }
  const ids = entries.map(r => r.id);
  expect(entries.filter(r => r.kind === "active")).toHaveLength(80);
  for (const entry of entries.filter(r => r.kind === "active")) expect(entry.readabilityHint).toHaveProperty("needsRewrite", true);
  expect(ids).toContain(archive); expect(new Set(ids).size).toBe(ids.length);
  fixture(scope);
  await expect(readCuration(p, scope, first.cursor!)).rejects.toThrow(/changed/);
});
test("a wide survivor can be read through scope cursors, merged and restored", async () => {
  const sources = Array.from({ length: 4097 }, (_, index) => `r_${index.toString(16).padStart(16, "0")}`);
  const into = fixture("machine", { id: "r_wide_target", mergedFrom: sources });
  const from = fixture("machine", { id: "r_new_source", rule: "Count independent observations before calculating the mean." });
  const seed = row(from);
  roleMemoryCollection()!.patchSync(() => ({ records: sources.map((id, i): RoleMemoryRule => ({
    ...seed, id, state: "merged", mergedInto: into, reason: "duplicate",
    scope: i < 80 ? "machine" : projectScope("archived-samples"),
  })) }));
  const p = pass();
  let cursor: string | undefined, pages = 0;
  const active: Record<string, unknown>[] = [];
  let revision = 0;
  do {
    const page = await readCuration(p, "machine", cursor, NOW);
    if (!("rules" in page)) throw Error("expected a scope page");
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(24_000);
    revision = page.revision;
    active.push(...page.rules.filter(entry => entry.kind === "active"));
    cursor = page.cursor ?? undefined;
    pages++;
  } while (cursor);
  expect(pages).toBeGreaterThan(1);
  const target = active.find(rule => rule.mergedFromCount === sources.length)!;
  const source = active.find(rule => rule.id !== target.id)!;
  expect(target.mergedFrom).toEqual(sources.slice(-16));
  applyCuration(p, { scopes: [{ scope: "machine", revision, order: [String(target.id)] }],
    merge: [{ into: String(target.id), from: [String(source.id)], rule: "Count the observations before comparing sample groups.", note: why }] }, at(10));
  expect(row(into).mergedFrom).toEqual([...sources, from]);
  ended(p);
  expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
  expect(row(into)).toMatchObject({ rule: text, mergedFrom: sources });
  expect(row(from)).toMatchObject({ rule: seed.rule, state: "active" });
}, 30_000);

test("stale revisions and total-partition failures refuse atomically", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), two = fixture(scope), p = pass();
  refusal(p, input({ [scope]: [one] }), "CURATE_PARTITION");
  refusal(p, input({ [scope]: [one, one, two] }), "CURATE_PARTITION");
  const stale = input({ [scope]: [one, two] }); fixture(scope);
  refusal(p, stale, "CURATE_STALE");
  refusal(p, input({ [roleScope("other", "builder")]: [] }), "CURATE_SCOPE");
});
test.each(["task-specific", "stale", "in-code", "in-instructions", "no-reader", "contradicted", "duplicate"] as const)("archive %s retains text and an operator can return it", reason => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), two = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: [two] }, { archive: [{ id: one, reason, note: "Current repository evidence makes this rule redundant.", ...(reason === "in-code" || reason === "in-instructions" ? { where: "AGENTS.md:1" } : {}), ...(reason === "contradicted" || reason === "duplicate" ? { against: two } : {}) }] }), at(100));
  expect(row(one).reason).toBe(reason); expect(storedLessonTexts()).toContain(text);
  restoreRule(one, at(200)); expect(row(one).state).toBe("active"); expect(row(one).keptByOperatorAt).toBe(at(200));
});
test("archive evidence, notes and active counterparts are required", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  refusal(p, input({ [scope]: [] }, { archive: [{ id: one, reason: "stale", note: "" }] }), "CURATE_INVALID");
  for (const where of [undefined, "missing.ts", "../elsewhere.ts"]) refusal(p, input({ [scope]: [] }, { archive: [{ id: one, reason: "in-code", note: "The test enforces the same condition.", where }] }), "CURATE_EVIDENCE");
  refusal(p, input({ [scope]: [] }, { archive: [{ id: one, reason: "contradicted", note: "The current instructions support its counterpart.", against: one }] }), "CURATE_INVALID");
});
test.each(["in-code", "in-instructions", "stale"] as const)("foreign recovery rejects host repository evidence for %s and preserves the archive", reason => {
  const foreign = roleScope("recovery-other", "builder");
  const id = fixture(foreign, { state: "archived", reason: "budget" });
  const p = pass();
  expect(p.scopes).toContain(foreign);
  const before = row(id);
  refusal(p, input({ [foreign]: [] }, { restore: [id], archive: [{ id, reason, where: "AGENTS.md:1", note: "This instruction file exists only in the sweep host." }] }), "CURATE_EVIDENCE");
  expect(row(id)).toEqual(before);
  ended(p);
  expect(claimPass({ project: "empty-foreign-project", repoDir: dir, now: NOW + 2000 })).toBeNull();
  const ownerRepo = path.join(dir, "owner-repository");
  fs.mkdirSync(ownerRepo);
  fs.writeFileSync(path.join(ownerRepo, "AGENTS.md"), "Check the owning project's repository before retiring guidance.\n");
  const owner = claimPass({ project: "recovery-other", repoDir: ownerRepo, now: NOW + 2000 })!;
  expect(owner.budgetSweepCandidates?.[foreign]).toEqual([id]);
  applyCuration(owner, input({ [foreign]: [] }, { restore: [id], archive: [{ id, reason, where: "AGENTS.md:1", note: "The owning project's admitted repository supplies this evidence." }] }), at(3000));
  expect(row(id)).toMatchObject({ state: "archived", reason, where: "AGENTS.md:1" });
});

test("moving a foreign recovery rule to a shared scope cannot borrow the host's evidence", () => {
  const foreign = roleScope("recovery-other", "builder");
  const id = fixture(foreign, { state: "archived", reason: "budget" });
  const p = pass();
  applyCuration(p, input({ [foreign]: [], machine: [id] }, { restore: [id], move: [{ id, to: "machine", note: "Broaden the recovered condition to every project." }] }), at(100));
  refusal(p, input({ machine: [] }, { archive: [{ id, reason: "in-instructions", where: "AGENTS.md", note: "Attempt to use the host's file after a move." }] }), "CURATE_EVIDENCE");
  // Its original project remains part of the rule's provenance after a prior call.
  // Shared guidance can still be judged from its text without repository evidence.
  applyCuration(p, input({ machine: [] }, { archive: [{ id, reason: "stale", note: "The condition no longer applies across projects." }] }), at(200));
  expect(row(id)).toMatchObject({ state: "archived", reason: "stale" });
});

test("a shared part split from foreign recovery keeps its repository provenance", () => {
  const foreign = roleScope("recovery-other", "builder");
  const id = fixture(foreign, { state: "archived", reason: "budget", source: {
    project: "recovery-other", pipelineId: "foreign-fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_foreign",
  } });
  const p = pass();
  const result = applyCuration(p, input({ [foreign]: [], machine: [id, `split:${id}:1`] }, { restore: [id], split: [{
    id, note: "Preserve both obligations in shared guidance.", parts: [
      { to: "machine", rule: "Check ownership before writing shared state." },
      { to: "machine", rule: "Check the revision before writing shared state." },
    ],
  }] }), at(100));
  const child = result.placeholders[`split:${id}:1`];
  refusal(p, input({ machine: [id] }, { archive: [{ id: child, reason: "in-code", where: "AGENTS.md", note: "Attempt to retire a foreign condition using the host file." }] }), "CURATE_EVIDENCE");
  expect(row(child).state).toBe("active");
});
test.each([roleScope(PROJECT, "visual-critic"), "role:*:builder", projectScope(PROJECT), "machine"])("move to %s and undo restores both scope lists", to => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: [], [to]: [one] }, { move: [{ id: one, to, note: "Every role at the target level acts on this guidance." }] }), at(100));
  expect(row(one).scope).toBe(to);
  if (to === "role:*:builder") {
    expect(learnedRulesBlock("other", "builder")).toContain(text);
    expect(learnedRulesBlock(PROJECT, "builder").split(text)).toHaveLength(2);
    expect(learnedRulesBlock(PROJECT, "visual-critic")).not.toContain(text);
  }
  ended(p); expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
  const view = projectView(PROJECT);
  expect(view.scopes.find(s => s.scope === scope)!.active.map(r => r.id)).toEqual([one]);
  expect(view.scopes.find(s => s.scope === to)!.active).toEqual([]);
  expect(row(one).scope).toBe(scope);
});
test("moves and split parts refuse clean roles and foreign projects; widening needs a note", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  for (const to of [roleScope(PROJECT, "reviewer"), "role:*:curator", roleScope("other", "builder")]) {
    refusal(p, input({ [scope]: [], [to]: [one] }, { move: [{ id: one, to }] }), to.includes("other") ? "CURATE_SCOPE" : "CURATE_NO_READER");
    refusal(p, input({ [scope]: [one], [to]: [`split:${one}:1`] }, { split: [{ id: one, note: "Separate the readers at their levels.", parts: [{ to: scope, rule: text }, { to, rule: text }] }] }), to.includes("other") ? "CURATE_SCOPE" : "CURATE_NO_READER");
  }
  refusal(p, input({ [scope]: [], machine: [one] }, { move: [{ id: one, to: "machine" }] }), "CURATE_INVALID");
});
test("every pure move requires and retains its editorial reason", () => {
  const source = roleScope(PROJECT, "builder"), target = "role:*:builder", one = fixture(source), p = pass();
  refusal(p, input({ [source]: [], [target]: [one] }, { move: [{ id: one, to: target }] }), "CURATE_INVALID");
  applyCuration(p, input({ [source]: [], [target]: [one] }, { move: [{ id: one, to: target, note: "This applies to builders across every project." }] }), at(100));
  expect(row(one).scope).toBe(target);
  expect(row(one).note).toBe("This applies to builders across every project.");
  expect(projectView(PROJECT).scopes.find(scope => scope.scope === target)?.active.find(rule => rule.id === one)?.note).toBe("This applies to builders across every project.");
});
test("merge and move across scopes widens, saves versions and keeps the source recoverable", () => {
  const builder = roleScope(PROJECT, "builder"), critic = roleScope(PROJECT, "visual-critic"), project = projectScope(PROJECT);
  const one = fixture(builder), two = fixture(critic), p = pass();
  refusal(p, input({ [builder]: [one], [critic]: [] }, { merge: [{ into: one, from: [two], rule: text, note: "These two rules cover one class." }] }), "CURATE_NARROWS");
  const merged = "Inspect the scope and its current readers before changing stored guidance.";
  applyCuration(p, input({ [builder]: [], [critic]: [], [project]: [one] }, { move: [{ id: one, to: project, note: "Every role here uses this guidance." }], merge: [{ into: one, from: [two], rule: merged, note: "Every role here uses the combined condition." }] }), at(100));
  expect(row(one).rule).toBe(merged); expect(row(one).versions).toHaveLength(1);
  expect(row(two).mergedInto).toBe(one); expect(row(two).state).toBe("merged");
  ended(p); revertCuratorPass(p.id, at(2000));
  expect(row(one).rule).toBe(text); expect(row(two).state).toBe("active");
  expect(storedLessonTexts()).toContain(merged);
});
test("a merge target must survive every merge in the same call", () => {
  const scope = roleScope(PROJECT, "builder");
  const one = fixture(scope), two = fixture(scope), three = fixture(scope), p = pass();
  refusal(p, input({ [scope]: [three] }, { merge: [
    { into: two, from: [one], rule: text, note: "Combine the first two conditions." },
    { into: three, from: [two], rule: text, note: "Combine the remaining conditions." },
  ] }), "CURATE_PARTITION");
});
test.each([roleScope(PROJECT, "visual-critic"), projectScope(PROJECT)])("split under %s can be undone as one pass", to => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  const changed = "Inspect role-specific guidance before changing its stored scope.";
  const result = applyCuration(p, input({ [scope]: [one], [to]: [`split:${one}:1`] }, { split: [{ id: one, note: "Each part has its own readers; every role uses the project part.", parts: [{ to: scope, rule: changed }, { to, rule: text }] }] }), at(100));
  const part = result.placeholders[`split:${one}:1`];
  expect(row(part).splitFrom).toBe(one);
  const history = roleMemoryCollection()!.get(`s:${scope}`);
  expect(history?.kind === "scope" && history.history.at(-1)?.split).toEqual([{ id: one, parts: [one, part] }]);
  expect(history?.kind === "scope" && history.history.at(-1)?.rewritten).toEqual([{ id: one, version: row(one).versions![0] }]);
  ended(p); revertCuratorPass(p.id, at(2000));
  expect(row(one).rule).toBe(text); expect(row(part).reason).toBe("undone");
  expect(projectView(PROJECT).scopes.find(s => s.scope === to)!.active).toEqual([]);
});
test("a pass layers rules and links them to a principle, and its undo restores what they were", async () => {
  const scope = roleScope(PROJECT, "builder"), everywhere = "role:*:builder";
  const principle = fixture(everywhere), practice = fixture(scope), specific = fixture(scope, { layer: "practice" }), p = pass();
  const listed = async () => (await readCuration(p, undefined, undefined, NOW)).scopes.filter(s => [scope, everywhere].includes(s.scope)).map(s => [s.scope, (s as { unlayered?: number }).unlayered]);
  expect(new Map(await listed() as [string, number][])).toEqual(new Map([[scope, 1], [everywhere, 1]]));
  applyCuration(p, input({ [scope]: [practice, specific], [everywhere]: [principle] }, { layer: [
    { id: principle, layer: "principle" }, { id: practice, layer: "practice", parent: principle }, { id: specific, layer: "specific", parent: principle },
  ] }), at(100));
  expect([principle, practice, specific].map(id => [row(id).layer, row(id).parent])).toEqual([["principle", undefined], ["practice", principle], ["specific", principle]]);
  expect([principle, practice, specific].map(id => [row(id).rule, row(id).versions])).toEqual(Array(3).fill([text, undefined]));
  expect(new Map(await listed() as [string, number][])).toEqual(new Map([[scope, 0], [everywhere, 0]]));
  const page = await readCuration(p, scope, undefined, NOW);
  expect(page).toMatchObject({ holdsPrinciples: false, principles: [{ id: principle, scope: everywhere, rule: text }] });
  // The parent is part of the same word: leaving it out unlinks the rule.
  applyCuration(p, input({ [scope]: [practice, specific] }, { layer: [{ id: practice, layer: "specific" }] }), at(200));
  expect([row(practice).layer, row(practice).parent]).toEqual(["specific", undefined]);
  expect(row(specific).parent).toBe(principle);
  ended(p); expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
  expect([principle, practice, specific].map(id => [row(id).layer, row(id).parent])).toEqual([[undefined, undefined], [undefined, undefined], ["practice", undefined]]);
});
test("curation counts distinct effective layer and parent changes in the result and the stored pass", () => {
  const scope = "role:*:builder";
  const id = fixture(scope, { id: "r_0000000000000001" }), p = pass();
  const order = { [scope]: [id] };
  const layer = [{ id, layer: "principle" as const }];
  expect(applyCuration(p, input(order, { layer }), at(100)).counts.changed).toBe(1);
  expect(readPass(p.id)!.counts.changed).toBe(1);
  expect(applyCuration(p, input(order, { layer }), at(200)).counts.changed).toBe(0);
  expect(readPass(p.id)!.counts.changed).toBe(1);
  const parent = fixture(scope, { id: "r_0000000000000002", layer: "principle" });
  const both = { [scope]: [id, parent] };
  const rewrite = [{ id, rule: "Read the current scope before applying stored guidance.", note: "Clarify the check." }];
  expect(applyCuration(p, input(both, { rewrite, layer: [{ id, layer: "practice", parent }] }), at(300)).counts.changed).toBe(1);
  expect(readPass(p.id)!.counts.changed).toBe(2);
  expect(applyCuration(p, input(both, { layer: [{ id, layer: "practice" }] }), at(400)).counts.changed).toBe(1);
  expect(readPass(p.id)!.counts.changed).toBe(3);
});

test("reverting wording after a move restores only metadata valid in the current scope", () => {
  const wide = "role:*:builder", local = projectScope(PROJECT);
  const principle = fixture(wide, { id: "r_0000000000000001", layer: "principle" });
  const id = fixture(wide, { id: "r_0000000000000002", layer: "specific", parent: principle });
  const p = pass();
  applyCuration(p, input({ [wide]: [], [local]: [id, principle] }, {
    move: [id, principle].map(id => ({ id, to: local, note: "The condition applies to this project." })),
    rewrite: [id, principle].map(id => ({ id, rule: "Read the current scope before applying stored guidance.", note: "Clarify the check." })),
    layer: [id, principle].map(id => ({ id, layer: "practice" as const })),
  }), at(100));
  const restored = revertRule(row(principle).versions![0], at(200));
  expect(restored.layer).toBeUndefined();
  expect(restored.scope).toBe(local);
  const child = revertRule(row(id).versions![0], at(300));
  expect(child.layer).toBe("specific");
  expect(child.parent).toBeUndefined();
});

test("a layer is refused where it cannot hold, and nothing is stored", () => {
  const scope = roleScope(PROJECT, "builder"), everywhere = "role:*:builder", project = projectScope(PROJECT);
  const principle = fixture(everywhere, { layer: "principle" }), long = fixture(everywhere, { rule: `${text} ${"Then read the owner again. ".repeat(6)}`.trim() });
  const own = fixture(scope), shared = fixture(project), archived = fixture(scope, { state: "archived", reason: "stale", note: "The check it named is gone." }), p = pass();
  const orders = { [scope]: [own], [everywhere]: [principle, long], [project]: [shared] };
  for (const layer of [
    [{ id: own, layer: "principle" as const }],
    [{ id: long, layer: "principle" as const }],
    [{ id: principle, layer: "principle" as const, parent: principle }],
    [{ id: own, layer: "practice" as const, parent: own }],
    [{ id: own, layer: "practice" as const, parent: long }],
    [{ id: own, layer: "practice" as const, parent: "r_ffffffffffffffff" }],
    // Other roles read the project's rules and never see a builder principle.
    [{ id: shared, layer: "practice" as const, parent: principle }],
    [{ id: archived, layer: "practice" as const }],
    [{ id: own, layer: "practice" as const }, { id: own, layer: "specific" as const }],
    [{ id: own, layer: "rule" as never }],
  ]) refusal(p, input(orders, { layer }), "CURATE_LAYER");
  // Moving or lengthening a principle must name its new layer in the same call.
  const move = { move: [{ id: principle, to: scope, note: "Only this project's builders use it." }] };
  const moved = { [scope]: [own, principle], [everywhere]: [long] };
  refusal(p, input(moved, move), "CURATE_LAYER");
  applyCuration(p, input(moved, { ...move, layer: [{ id: principle, layer: "practice" }] }), at(200));
  expect(row(principle)).toMatchObject({ scope, layer: "practice" });
});
test("links follow a merged principle and drop when their principle goes away", () => {
  const scope = roleScope(PROJECT, "builder"), everywhere = "role:*:builder";
  const kept = fixture(everywhere, { layer: "principle" }), folded = fixture(everywhere, { layer: "principle" }), stale = fixture(everywhere, { layer: "principle" });
  const child = fixture(scope, { layer: "practice", parent: folded }), orphan = fixture(scope, { layer: "specific", parent: stale }), p = pass();
  applyCuration(p, input({ [everywhere]: [kept], [scope]: [child, orphan] }, {
    merge: [{ into: kept, from: [folded], rule: text, note: "Both principles name one condition." }],
    archive: [{ id: stale, reason: "stale", note: "The condition it named no longer exists.", where: "AGENTS.md" }],
  }), at(100));
  expect([row(child).parent, row(orphan).parent]).toEqual([kept, undefined]);
  expect([row(child).layer, row(orphan).layer]).toEqual(["practice", "specific"]);
});
test("a new part and its principle can be layered in the call that splits them", () => {
  const scope = roleScope(PROJECT, "builder"), everywhere = "role:*:builder";
  const one = fixture(everywhere, { layer: "principle" }), p = pass();
  const detail = "Inspect the requested scope through its stored revision before a second write.";
  const part = `split:${one}:1`;
  const parts = { split: [{ id: one, note: "Separate the principle from its local detail.", parts: [{ to: everywhere, rule: text }, { to: scope, rule: detail }] }] };
  const result = applyCuration(p, input({ [everywhere]: [one], [scope]: [part] }, { ...parts, layer: [{ id: part, layer: "specific", parent: one }] }), at(100));
  expect(result.counts.changed).toBe(2);
  expect(row(one).layer).toBe("principle");
  expect(row(result.placeholders[part])).toMatchObject({ layer: "specific", parent: one, rule: detail });
});
test("curator edits accept generic Node.js and Next.js guidance", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  const rule = "Before changing Node.js or Next.js streaming behavior, test errors after the first write.";
  applyCuration(p, input({ [scope]: [one] }, { rewrite: [{ id: one, rule, note: "This validation applies to both runtime boundaries." }] }), at(100));
  expect(row(one).rule).toBe(rule);
});
test("operator-kept rules cannot be archived, split or merged away", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope, { keptByOperatorAt: at() }), two = fixture(scope), p = pass();
  refusal(p, input({ [scope]: [one, two] }, { rewrite: [{ id: one, rule: text + " Check the result.", note: why }] }), "CURATE_KEPT");
  refusal(p, input({ [scope]: [two], machine: [one] }, { move: [{ id: one, to: "machine", note: why }] }), "CURATE_KEPT");
  refusal(p, input({ [scope]: [two] }, { archive: [{ id: one, reason: "stale", note: "The command was removed." }] }), "CURATE_KEPT");
  refusal(p, input({ [scope]: [two] }, { merge: [{ into: two, from: [one], rule: text, note: "One class covers both." }] }), "CURATE_KEPT");
  refusal(p, input({ [scope]: [one, two] }, { split: [{ id: one, note: "Two roles need different parts.", parts: [{ to: scope, rule: text }, { to: scope, rule: text }] }] }), "CURATE_KEPT");
});
test("large pass undo exceeds a small patch budget while preserving every rule and history", () => {
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: 50 }, (_, n) => fixture(scope, { rule: `${text} Condition ${n}.` }));
  const p = pass();
  for (let n = 0; n < 50; n++) applyCuration(p, input({ [scope]: ids }), at(100 + n));
  ended(p);
  expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
  const held = roleMemoryCollection()!.get(`s:${scope}`);
  expect(held?.kind === "scope" && held.active).toEqual(ids);
  expect(held?.kind === "scope" && held.history.filter(h => h.pass === p.id).every(h => h.revertedAt === at(2000))).toBe(true);
  expect(ids.every(id => row(id).state === "active" && !row(id).curatedAt)).toBe(true);
}, 30_000);
test("identifier text, invalid lengths, deleted restores and versions are refused", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), removed = fixture(scope, { state: "archived", reason: "deleted" }), p = pass();
  for (const rule of ["Read the guidance for PR " + 17 + " before editing.", "short", "x".repeat(301)]) refusal(p, input({ [scope]: [one] }, { rewrite: [{ id: one, rule, note: "Make its condition clear." }] }), rule.includes("PR") ? "LESSON_ABOUT_ONE_TASK" : "CURATE_INVALID");
  refusal(p, input({ [scope]: [one, removed] }, { restore: [removed] }), "CURATE_RESTORE");
  applyCuration(p, input({ [scope]: [one] }, { rewrite: [{ id: one, rule: text + " Read its current revision.", note: "Make its condition clear." }] }), at(100));
  const version = row(one).versions![0];
  refusal(p, input({ [scope]: [one, version] }, { restore: [version] }), "CURATE_RESTORE");
});
test("restoring a budget archive participates in the order and cannot exceed the bound", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), restored = fixture(scope, { state: "archived", reason: "budget" }), p = pass();
  applyCuration(p, input({ [scope]: [restored, one] }, { restore: [restored] }), at(100));
  expect(row(restored).state).toBe("active");
  expect(projectView(PROJECT).scopes.find(s => s.scope === scope)!.active.map(r => r.id)).toEqual([one, restored]);
  const candidates = Array.from({ length: capacity() + 3 }, () => fixture(scope, { state: "archived", reason: "budget", rule: "General guidance applies before writing stored scope records. ".repeat(5) }));
  refusal(p, input({ [scope]: [one, restored, ...candidates] }, { restore: candidates }), "CURATE_BOUND");
  expect(ROLE_MEMORY_BOUND).toBe(20_000);
});
test("pass undo skips a later writer, keeps new arrivals and reverses several calls", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), two = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: [one, two] }, { rewrite: [{ id: one, rule: text + " Read the current revision.", note: "The revision also matters." }] }), at(100));
  applyCuration(p, input({ [scope]: [two] }, { archive: [{ id: one, reason: "stale", note: "The repository now enforces this condition." }] }), at(100));
  ended(p);
  deleteRule(two, at(2000)); const added = fixture(scope);
  const result = revertCuratorPass(p.id, at(3000));
  expect(result.skipped).toEqual([two]); expect(row(two).reason).toBe("deleted"); expect(row(one).rule).toBe(text); expect(row(one).state).toBe("active");
  expect(projectView(PROJECT).scopes.find(s => s.scope === scope)!.active.map(r => r.id)).toContain(added);
  expect(revertCuratorPass(p.id, at(4000))).toEqual(result);
  expect(readPass(p.id)!.counts.calls).toBe(2);
  patchPass(p.id, { revertedAt: undefined, skipped: undefined });
  expect(revertCuratorPass(p.id, at(5000))).toEqual(result);
});
test("pass undo crosses project succession without treating scope bookkeeping as a later edit", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  const originalScope = row(one).scope;
  applyCuration(p, input({ [scope]: [one] }, { rewrite: [{ id: one, rule: text + " Check the current revision.", note: "The revision identifies the current record." }] }), at(100));
  const curatedVersion = row(one).versions![0]!;
  ended(p);
  expect(persistProjectAliases([{ source: PROJECT, target: "curation-renamed", displayName: "curation-renamed" }])).toBe(true);
  expect(projectView("curation-renamed").scopes.flatMap(item => item.active).some(rule => rule.id === one)).toBe(true);

  expect(revertCuratorPass(p.id, at(2000))).toEqual({ skipped: [] });
  expect(row(one).rule).toBe(text);
  expect(row(one).scope).toBe(originalScope);
  expect(row(one).versions).toContain(curatedVersion);
  expect(row(one).versions).toHaveLength(2);
  const restoredScope = projectView("curation-renamed").scopes.find(item => item.scope === canonicalScope(originalScope));
  expect(restoredScope?.active.some(rule => rule.id === one)).toBe(true);
});
test("project succession keeps completed pass history, undo and the next-run cooldown under both names", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: [one] }, { rewrite: [{ id: one, rule: text + " Check the current revision.", note: "The revision identifies the current record." }] }), at(100));
  ended(p);
  const laterSource: RuleSource = { project: PROJECT, pipelineId: "after-curation", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_after_curation" };
  recordLessonRequest({ ...laterSource, at: at(100) });
  leaveLessons({ request: laterSource, source: laterSource, lessons: [{ scope: "role", rule: "Check stored guidance against each newly observed condition.", why },], none: null, now: at(100) });
  expect(curationStatus(PROJECT, NOW + 200).newLessons).toBe(1);
  expect(persistProjectAliases([{ source: PROJECT, target: "curation-renamed", displayName: "curation-renamed" }])).toBe(true);

  const oldView = curationView(PROJECT, NOW + 1000);
  const newView = curationView("curation-renamed", NOW + 1000);
  expect(oldView.passes).toEqual(newView.passes);
  expect(oldView.passes.map(item => item.id)).toContain(p.id);
  expect(oldView.lastAt).toBe(at(1000));
  expect(newView.lastAt).toBe(oldView.lastAt);
  expect(newView.nextAt).toBe(oldView.nextAt);
  expect(curationStatus("curation-renamed", NOW + 200).newLessons).toBe(1);
  expect(curationStatus("curation-renamed", NOW + 1000 + CURATION_INTERVAL_MS - 1).due).toBe(false);
  expect(claimPass({ project: "curation-renamed", repoDir: dir, now: NOW + 1000 + CURATION_INTERVAL_MS - 1 })).toBeNull();
  projectView("curation-renamed");
  for (let attempt = 2; attempt <= 10; attempt += 1) {
    const source: RuleSource = { ...laterSource, project: "curation-renamed", attempt, pipelineId: "after-curation" };
    recordLessonRequest({ ...source, at: at(100) });
    leaveLessons({ request: source, source, lessons: [{ scope: "role", rule: `Check stored guidance before changing condition ${attempt}.`, why }], none: null, now: at(100) });
  }
  expect(curationStatus("curation-renamed", NOW + 20 * 60_000).due).toBe(false);
  expect(claimPass({ project: "curation-renamed", repoDir: dir, now: NOW + 20 * 60_000 })).toBeNull();
  expect(revertCuratorPass(p.id, at(2000))).toEqual({ skipped: [] });
});
test("project succession keeps a live pass visible and owned through either project name", () => {
  fixture(); const p = pass();
  expect(persistProjectAliases([{ source: PROJECT, target: "curation-renamed", displayName: "curation-renamed" }])).toBe(true);
  expect(claimPass({ project: "curation-renamed", repoDir: dir, now: NOW + 1 })).toBeNull();
  expect(projectView(PROJECT).curation?.passes[0]?.id).toBe(p.id);
  expect(projectView("curation-renamed").curation?.passes[0]?.id).toBe(p.id);
  expect(machinePass()?.id).toBe(p.id);
  ended(p);
  expect(projectView(PROJECT).curation?.passes[0]?.state).toBe("succeeded");
  expect(projectView("curation-renamed").curation?.passes[0]?.state).toBe("succeeded");
  expect(projectView("curation-renamed").curation?.lastAt).toBe(at(1000));
});
test("project succession preserves undo ordering between independently numbered scopes", () => {
  const sourceScope = roleScope(PROJECT, "builder"), targetProject = "curation-renamed";
  const sourceRules = Array.from({ length: 50 }, () => fixture(sourceScope));
  const sourcePass = pass();
  applyCuration(sourcePass, input({ [sourceScope]: sourceRules }), at(100));
  applyCuration(sourcePass, input({ [sourceScope]: sourceRules }), at(101));
  ended(sourcePass);

  const targetScope = roleScope(targetProject, "builder"), targetRule = fixture(targetScope);
  const targetPass = pass(NOW + 1, targetProject);
  const rewritten = "Inspect current scope history before changing stored rule guidance.";
  applyCuration(targetPass, input({ [targetScope]: [targetRule] }, {
    rewrite: [{ id: targetRule, rule: rewritten, note: "Clarify the condition for this scope." }],
  }), at(200));
  ended(targetPass, 200);

  expect(persistProjectAliases([{ source: PROJECT, target: targetProject, displayName: targetProject }])).toBe(true);
  projectView(targetProject);

  expect(revertCuratorPass(targetPass.id, at(3000))).toEqual({ skipped: [] });
  expect(row(targetRule).rule).toBe(text);
  expect(row(targetRule).why).toBe(why);
  expect(row(targetRule).scope).toBe(targetScope);
  expect(projectView(targetProject).scopes.find(scope => scope.scope === targetScope)!.active.map(rule => rule.id)).toContain(targetRule);
});
test("project succession counts destination lessons against their own claim history", () => {
  const sourceScope = roleScope(PROJECT, "builder"), targetProject = "curation-renamed";
  const sourceRules = Array.from({ length: 50 }, () => fixture(sourceScope));
  const sourcePass = pass();
  applyCuration(sourcePass, input({ [sourceScope]: sourceRules }), at(100));
  applyCuration(sourcePass, input({ [sourceScope]: sourceRules }), at(101));
  ended(sourcePass);

  const targetScope = roleScope(targetProject, "builder"), targetRule = fixture(targetScope);
  const targetPass = pass(NOW + 1, targetProject);
  applyCuration(targetPass, input({ [targetScope]: [targetRule] }), at(200));
  ended(targetPass, 200);
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const source: RuleSource = { project: targetProject, pipelineId: "succession-lessons", stageId: "build", attempt, roleId: "builder", fixRound: false, conversationId: "succession-reader" };
    recordLessonRequest({ ...source, at: at(300 + attempt) });
    leaveLessons({ request: source, source, lessons: [{ scope: "role", rule: `Inspect destination scope history before changing condition ${attempt}.`, why }], none: null, now: at(300 + attempt) });
  }

  expect(persistProjectAliases([{ source: PROJECT, target: targetProject, displayName: targetProject }])).toBe(true);
  projectView(targetProject);

  const status = curationStatus(targetProject, NOW + 31 * 60_000);
  expect(status.newLessons).toBe(10);
  expect(status.due).toBe(false);
});
test("post-succession same-time curator rankings remain a later undo guard", () => {
  const sourceScope = roleScope(PROJECT, "builder"), targetProject = "curation-renamed";
  const sourceRules = Array.from({ length: 50 }, () => fixture(sourceScope));
  const sourcePass = pass();
  applyCuration(sourcePass, input({ [sourceScope]: sourceRules }), at(100));
  applyCuration(sourcePass, input({ [sourceScope]: sourceRules }), at(101));
  ended(sourcePass);

  const targetScope = roleScope(targetProject, "builder"), targetRule = fixture(targetScope);
  const targetPass = pass(NOW + 1, targetProject);
  const rewritten = "Inspect current scope history before changing stored rule guidance.";
  applyCuration(targetPass, input({ [targetScope]: [targetRule] }, {
    rewrite: [{ id: targetRule, rule: rewritten, note: "Clarify the condition for this scope." }],
  }), at(200));
  ended(targetPass, 200);

  expect(persistProjectAliases([{ source: PROJECT, target: targetProject, displayName: targetProject }])).toBe(true);
  projectView(targetProject);
  const laterPass = pass(NOW + CURATION_INTERVAL_MS + 5000, targetProject);
  const joinedOrder = projectView(targetProject).scopes.find(scope => scope.scope === targetScope)!.active.map(rule => rule.id);
  applyCuration(laterPass, input({ [targetScope]: joinedOrder }), at(200));
  ended(laterPass, CURATION_INTERVAL_MS + 6000);

  expect(revertCuratorPass(targetPass.id, at(CURATION_INTERVAL_MS + 7000))).toEqual({ skipped: [targetRule] });
  expect(row(targetRule).rule).toBe(rewritten);
});
test("a live pass reads and applies canonical scopes after project succession", async () => {
  const originalScope = roleScope(PROJECT, "builder"), one = fixture(originalScope), p = pass();
  const staleCursor = Buffer.from(JSON.stringify({ scope: originalScope, revision: 1, offset: 0 })).toString("base64url");
  expect(persistProjectAliases([{ source: PROJECT, target: "curation-renamed", displayName: "curation-renamed" }])).toBe(true);

  const renamedScope = roleScope("curation-renamed", "builder");
  const overview = await readCuration(p);
  if (!("scopes" in overview) || !overview.scopes) throw Error("expected the pass scope list");
  const listed = overview.scopes.find(item => item.scope === renamedScope);
  if (!listed) throw Error("successor scope is missing from the live pass");
  const current = roleMemoryCollection()?.get(`s:${renamedScope}`);
  expect(listed.revision).toBe(current?.kind === "scope" ? current.revision : -1);
  const read = await readCuration(p, renamedScope);
  if (!("rules" in read)) throw Error("expected the successor scope rules");
  expect(read.rules.some(rule => rule.kind === "active" && rule.id === one)).toBe(true);
  try { await readCuration(p, originalScope, staleCursor); throw Error("accepted a cursor from before succession"); }
  catch (error) { expect((error as { code?: string }).code).toBe("CURATE_STALE"); }

  const edit = input({ [renamedScope]: [one] }, { rewrite: [{ id: one, rule: text + " Follow the current scope revision.", note: "This remains useful to builders in every task." }] });
  expect(() => applyCuration(p, edit, at(100))).not.toThrow();
  const versionId = row(one).versions![0];
  expect(roleMemoryCollection()?.get(`r:${versionId}`)).toMatchObject({ kind: "rule", rule: text, versionOf: one });
  ended(p);
  expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
  expect(row(one).rule).toBe(text);
  expect(row(one).versions).toHaveLength(2);
});
test("the v1 row kinds and optional metadata survive an apply, and clean curator has no injected rules", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  applyCuration(p, input({ [scope]: [], "role:*:builder": [one] }, { move: [{ id: one, to: "role:*:builder", note: "Builders across projects use this guidance." }], rewrite: [{ id: one, rule: text + " Read its revision.", note: "The revision identifies the current record." }] }), at(100));
  const legacy = new SqliteStateCollection<RoleMemoryRow>(path.join(dir, "state.sqlite"), {
    collection: "role_memory", schemaVersion: 1, busyMessage: "fixture busy", clone: structuredClone,
    key: r => r.kind === "rule" ? `r:${r.id}` : r.kind === "scope" ? `s:${r.scope}` : `q:${r.pipelineId}:${r.stageId}:${r.attempt}`,
    decode: value => { const r = value as RoleMemoryRow; return ["rule", "scope", "request"].includes(r.kind) ? r : null; }, strictDecode: true,
  });
  const rows = legacy.snapshot();
  expect(rows.some(r => r.kind === "rule" && r.versionOf === one)).toBe(true);
  expect(rows.some(r => r.kind === "scope" && r.scope === "role:*:builder" && r.active.includes(one))).toBe(true);
  expect(roleIsClean("curator")).toBe(true);
});
test("a direct health check has no curator; tick hooks run around gathering and failures reach the journal", async () => {
  fixture(); const registry = new AgentRegistry(path.join(dir, "registry.json"));
  const events: string[] = [];
  let state = emptySeatTickState();
  const sources = { ...defaultSeatTickSources(), now: () => NOW, registry: () => registry,
    seatFor: () => ({ active: null, pending: null, history: [] }), activeSeats: () => [], pipelines: () => [], archivedPipelines: () => [],
    tasks: () => { events.push("gather"); return []; }, liveness: async () => [],
    lifecycleJournal: () => ({ version: 1 as const, lastSeq: 0, events: [], retired: [] }), latestDeployment: () => ({ state: "ok" as const, value: null }),
    retirementReport: () => null, reports: undefined, maintenanceRuns: () => [], recordRuleReports: undefined, recordDeploySnapshots: undefined,
    workerCounts: undefined,
  };
  const deps = { sources, policy: tickInput().policy, reconcileSeat: () => null,
    readState: () => state, writeState: (_project: string, value: typeof state) => { state = value; }, appendRecord: () => {}, ensureCard: () => true };
  await runSeatTickCheck(PROJECT, deps);
  expect(machinePass()).toBeNull();
  events.length = 0;
  const record = await runSeatTickCheck(PROJECT, { ...deps, curation: {
    reconcile: async () => { events.push("reconcile"); throw Error("fixture reconcile failed"); },
    launchIfDue: async () => { events.push("launch"); throw Error("fixture launch failed"); },
  } });
  expect(record?.detail).not.toContain("the check failed");
  expect(events[0]).toBe("reconcile");
  expect(events.indexOf("gather")).toBeLessThan(events.indexOf("launch"));
  expect(record?.detail).toContain("curation reconcile: fixture reconcile failed");
  expect(record?.detail).toContain("curation launch: fixture launch failed");
});
test("separate scope calls at one clock instant retain distinct counts and undo records", () => {
  const builder = roleScope(PROJECT, "builder"), project = projectScope(PROJECT);
  const one = fixture(builder), two = fixture(project), p = pass();
  for (const [scope, id] of [[builder, one], [project, two]]) applyCuration(p, input({ [scope]: [id] }, { rewrite: [{ id, rule: text + " Read its current revision.", note: "Retain the revision condition." }] }), at(100));
  expect(readPass(p.id)!.counts.calls).toBe(2);
  expect(readPass(p.id)!.counts.rewritten).toBe(2);
  ended(p); revertCuratorPass(p.id, at(2000));
  expect(row(one).rule).toBe(text); expect(row(two).rule).toBe(text);
});
test("a late launch answer cannot revive a completed pass or reopen mutation", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  ended(p);
  patchPass(p.id, { state: "running", conversationId: "conversation_late" });
  expect(readPass(p.id)!.state).toBe("succeeded");
  expect(machinePass()).toBeNull();
  refusal(p, input({ [scope]: [one] }), "CURATE_ENDED");
});
test("guard binds an early receipt and admits only the machine's live curator conversation", () => {
  fixture(); const p = pass(); const registry = new AgentRegistry(path.join(dir, "registry.json"));
  const snapshot = structuredClone(registry.readOnlySnapshot());
  const id = ["conversation", "curator"].join("_") as `conversation_${string}`;
  snapshot.conversations[id] = { id, agentRole: "curator", projectOwnership: { project: PROJECT }, generations: [], continuityPaths: [] } as never;
  snapshot.receipts.fixture = { conversationId: id, agentRole: "curator", clientAttemptId: p.id, explicitProject: PROJECT, state: "completed", launchId: "fixture", artifactPath: null } as never;
  expect(curatorCallerOf(id, snapshot).id).toBe(p.id);
  expect(() => curatorCallerOf(null, snapshot)).toThrow(/live curator/);
  snapshot.conversations[id].agentRole = "builder";
  expect(() => curatorCallerOf(id, snapshot)).toThrow(/not a curator/);
  snapshot.conversations[id].agentRole = "curator"; ended(p);
  expect(() => curatorCallerOf(id, snapshot)).toThrow(/live pass/);
  expect(permitCuratorTool("create_task", withTaskDue({}))).toHaveProperty("allowed", false);
  expect(permitCuratorTool("curate_rules", { action: "apply" })).toHaveProperty("allowed", true);
  expect(permitCuratorTool("role_presets", {})).toHaveProperty("allowed", true);
  expect(permitCuratorTool("role_presets", { overrides: [] })).toHaveProperty("allowed", false);
});
test("the evaluation fixture receipt carries the claimed pass project", () => {
  fixture(); const p = pass(); const registry = new AgentRegistry(path.join(dir, "evaluation-registry.json"));
  const snapshot = structuredClone(registry.readOnlySnapshot());
  const id = ["conversation", "evaluation"].join("_") as `conversation_${string}`;
  snapshot.conversations[id] = { id, agentRole: "curator", projectOwnership: { project: p.project }, generations: [], continuityPaths: [] } as never;
  snapshot.receipts.fixture = { conversationId: id, agentRole: "curator", clientAttemptId: p.id, explicitProject: p.project,
    launchProfile: { project: p.project }, state: "completed", launchId: "fixture", artifactPath: null } as never;
  expect(curatorCallerOf(id, snapshot).id).toBe(p.id);
});
test("a curator receipt from another project cannot claim or authorize the pass", () => {
  fixture(); const p = pass(); const registry = new AgentRegistry(path.join(dir, "registry.json"));
  const snapshot = structuredClone(registry.readOnlySnapshot());
  const id = ["conversation", "foreign-curator"].join("_") as `conversation_${string}`;
  snapshot.conversations[id] = { id, agentRole: "curator", projectOwnership: { project: "foreign-project" }, generations: [], continuityPaths: [] } as never;
  snapshot.receipts.fixture = { conversationId: id, agentRole: "curator", clientAttemptId: p.id, explicitProject: "foreign-project", state: "completed", launchId: "fixture", artifactPath: null } as never;
  expect(() => curatorCallerOf(id, snapshot)).toThrow();
  expect(readPass(p.id)?.conversationId).toBeNull();
});
test("ordinary structured recovery cannot continue a curator pass after its seat disappears", async () => {
  fixture(); const f = hostingFixture(), p = pass(); const registry = f.sources.registry();
  const sessionId = "curator-recovery-fixture";
  const artifactPath = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, "");
  const conversation = registry.ensureConversation("codex", artifactPath, "codex-test");
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: dir, accountId: "codex-test", role: "curator" as never,
    clientAttemptId: p.id, explicitProject: PROJECT, transport: "structured", conversationId: conversation.id,
    launchProfile: { cwd: dir, project: PROJECT, role: "curator" as never, title: "Role memory curation" } });
  if (begun.kind !== "created") throw new Error("curator fixture receipt did not materialize");
  const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId }, artifactPath, cwd: dir,
    accountId: "codex-test", launchProfile: begun.receipt.launchProfile, status: "dead", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("curator fixture spawn did not settle");
  const conversationId = conversation.id;
  registry.conversation = AgentRegistry.prototype.conversation.bind(registry);
  expect(registry.conversation(conversationId)?.generations.at(-1)?.path).toBe(artifactPath);
  expect(registry.readOnlySnapshot().entries[`codex:${sessionId}`]?.status).toBe("dead");
  patchPass(p.id, { state: "running", launchedAt: at(), conversationId, launchId: begun.receipt.launchId });
  let spawns = 0;
  await expect(recoverDeadStructuredConversation({ path: artifactPath, conversationId }, {
    registry: registry as never, client: {} as RuntimeHostClient, transportAvailable: () => true, park: () => null,
    resolveAccount: () => ({ engine: "codex", accountId: "codex-test", kind: "managed", home: dir, transcriptRoot: dir, env: { NODE_ENV: "test" } }),
    spawn: async () => { spawns++; throw new Error("ineligible curator recovery spawned"); },
  })).rejects.toThrow(/curation pass abandoned/);
  expect(spawns).toBe(0);
  expect(readPass(p.id)).toMatchObject({ state: "failed", failure: expect.stringContaining("abandoned") });
  expect(machinePass()).toBeNull();
});
test("stubbed launch, restart reconcile and settle keep no board card", async () => {
  fixture(); let now = NOW, endedTurn = false; const bodies: Record<string, unknown>[] = [], archived: string[] = [];
  const f = hostingFixture(); f.seat();
  const sources = { ...f.sources, now: () => now };
  const controller = productionCurationController(sources, { launch: async body => { bodies.push(body); return { status: 202, body: { state: "running", conversationId: "fixture-curator", launchId: "fixture" } }; }, observe: async () => ({ state: endedTurn ? "ended" : "running", finalText: "Checked scopes; retained current rules." }), archive: p => { archived.push(p.id); } });
  const tick = { ...tickInput(), project: PROJECT };
  await controller.launchIfDue({ ...tick, settings: { ...tick.settings, enabled: false } }); expect(bodies).toHaveLength(0);
  sources.latestDeployment = () => ({ state: "ok", value: { terminal: false } as never });
  expect(await controller.launchIfDue(tick)).toContain("deployment"); expect(machinePass()).toBeNull();
  sources.latestDeployment = () => ({ state: "ok", value: null });
  expect(await controller.launchIfDue(tick)).toContain("launched"); await controller.launchIfDue(tick); expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ role: "curator", cwd: dir, mcpServers: ["viewer"] }); expect(bodies[0].taskId).toBeString();
  expect(loadTasks(path.join(dir, "tasks.json")).find(task => task.id === bodies[0].taskId)).toMatchObject({ status: "done", board: "hidden" });
  await reviewEverything(machinePass()!.id);
  now += 1000; endedTurn = true; expect(await controller.reconcile(PROJECT)).toContain("settled"); expect(archived).toHaveLength(1); expect(machinePass()).toBeNull();
  expect(projectView(PROJECT).curation?.passes[0].state).toBe("succeeded");
});

test("pressure survives a failed pass, and the durable interval bounds retries after restart", async () => {
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: capacity(undefined, 0.9) - 1 }, (_, i) => fixture(scope, { rule: `Check ownership category ${i} before publication. ${"guidance ".repeat(29)}`.slice(0, 300), curatedAt: at() }));
  const initial = pass(); ended(initial);
  expect(curationStatus(PROJECT, NOW + 31 * 60_000).due).toBe(false);
  const added: string[] = [];
  for (let i = 0; i < 10; i++) {
    const source: RuleSource = { project: PROJECT, pipelineId: "pressure", stageId: "build", attempt: i + 1, roleId: "builder", fixRound: false, conversationId: "conversation_pressure" };
    recordLessonRequest({ ...source, at: at(2000 + i) });
    const lesson = leaveLessons({ request: source, source, lessons: [{ scope: "role", rule: `Inspect pending ownership category ${i} before writing. ${"guidance ".repeat(29)}`.slice(0, 300), why }], none: null, now: at(2000 + i) }).left[0]!;
    added.push(lesson.id);
    expect(lesson.archived.some(id => added.includes(id))).toBe(false);
    if (i === 0) expect(curationStatus(PROJECT, NOW + 31 * 60_000).due).toBe(false);
    if (i === 1) expect(curationStatus(PROJECT, NOW + 31 * 60_000)).toMatchObject({ due: false, pressure: true });
  }
  // Available curation integrates every lesson before any budget archive.
  expect(roleMemoryCollection()!.snapshot().filter(row => row.kind === "rule" && row.reason === "budget" && !row.curatedAt)).toEqual([]);
  const early = pass(NOW + CURATION_INTERVAL_MS + 1000);
  expect(early).not.toBeNull();
  patchPass(early.id, { state: "failed", endedAt: at(CURATION_INTERVAL_MS + 2000), failure: "fixture failure" });
  for (const id of added) expect(row(id).state).toBe("active");
  expect(pass(NOW + CURATION_INTERVAL_MS + 33 * 60_000)).toBeNull();
  const script = `import { curationStatus, claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify({ due: curationStatus(${JSON.stringify(PROJECT)}, ${NOW + CURATION_INTERVAL_MS + 33 * 60_000}).due, claimed: !!claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 33 * 60_000} }) }));`;
  const restarted = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [exit, output, error] = await Promise.all([restarted.exited, new Response(restarted.stdout).text(), new Response(restarted.stderr).text()]);
  expect(exit).toBe(0); expect(error).toBe("");
  expect(JSON.parse(output)).toEqual({ due: false, claimed: false });
  const retried = pass(NOW + 2 * CURATION_INTERVAL_MS + 2000);
  expect(retried).not.toBeNull();
  const active = [...ids, ...added].filter(id => row(id).state === "active");
  applyCuration(retried, input({ [scope]: active.filter(id => !ids.slice(0, 6).includes(id)) }, {
    merge: [{ into: added[0], from: ids.slice(0, 6), rule: "Check ownership and pending guidance before publication or writing shared state.", note: "Integrate the shared ownership conditions before reducing the scope." }],
  }), at(2 * CURATION_INTERVAL_MS + 3000));
  for (const id of added) expect(row(id).curatedAt).toBeTruthy();
  expect(curationStatus(PROJECT, NOW + 2 * CURATION_INTERVAL_MS + 63 * 60_000).due).toBe(false);
});

test("aliased physical scopes share the pressure threshold within the interval", () => {
  const oldScope = roleScope(PROJECT, "builder");
  const currentProject = "curation-pressure-renamed";
  const currentScope = roleScope(currentProject, "builder");
  const rulesFor = (scope: string, prefix: string) => Array.from({ length: Math.ceil(capacity(undefined, 0.9) / 2) }, (_, i) => fixture(scope, {
    rule: `${prefix} ${i}: ${"preserve the scoped operational guidance and verify ownership before applying changes. ".repeat(4)}`.slice(0, 300),
    curatedAt: at(),
  }));
  const oldRules = rulesFor(oldScope, "Retained prior rule");
  const currentRules = rulesFor(currentScope, "Current canonical rule");
  const priorPass = pass();
  ended(priorPass);

  const newLesson: RuleSource = { project: PROJECT, pipelineId: "alias-pressure", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_alias_pressure" };
  recordLessonRequest({ ...newLesson, at: at(2000) });
  leaveLessons({ request: newLesson, source: newLesson, lessons: [{ scope: "role", rule: "Inspect the merged role scope before the next write.", why }], none: null, now: at(2000) });

  expect(persistProjectAliases([{ source: PROJECT, target: currentProject, displayName: currentProject }])).toBe(true);
  const collection = roleMemoryCollection()!;
  const oldActive = collection.get(`s:${oldScope}`);
  const currentActive = collection.get(`s:${currentScope}`);
  if (oldActive?.kind !== "scope" || currentActive?.kind !== "scope") throw Error("aliased scope rows missing");
  const merged = [...oldActive.active, ...currentActive.active];
  expect(merged).toHaveLength(oldRules.length + currentRules.length + 1);
  expect(scopeChars(oldActive.active.map(id => row(id)))).toBeLessThan(ROLE_MEMORY_BOUND * 0.9);
  expect(scopeChars(currentActive.active.map(id => row(id)))).toBeLessThan(ROLE_MEMORY_BOUND * 0.9);
  expect(scopeChars(merged.map(id => row(id)))).toBeGreaterThanOrEqual(ROLE_MEMORY_BOUND * 0.9);
  expect(oldRules.every(id => row(id).state === "active")).toBe(true);
  expect(currentRules.every(id => row(id).state === "active")).toBe(true);
  expect(curationStatus(currentProject, NOW + 31 * 60_000)).toMatchObject({ due: false, pressure: true, newLessons: 1 });
});

test("a scope containing only unseen lessons may exceed budget until a bounded curator partition commits", () => {
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: capacity() }, (_, i) => fixture(scope, { rule: `Check pending category ${i} before publication. ${"guidance ".repeat(30)}`.slice(0, 300) }));
  const source: RuleSource = { project: PROJECT, pipelineId: "at-bound", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_bound" };
  recordLessonRequest({ ...source, at: at(2000) });
  const added = leaveLessons({ request: source, source, none: null, lessons: [{ scope: "role", rule: `Inspect new pending categories before writing. ${"guidance ".repeat(30)}`.slice(0, 300), why }], now: at(2000) }).left[0]!;
  expect(added.archived).toEqual([]);
  expect(added.scopeChars).toBeGreaterThan(ROLE_MEMORY_BOUND);
  const p = pass();
  refusal(p, input({ [scope]: [...ids, added.id] }), "CURATE_BOUND");
  expect(row(added.id).curatedAt).toBeUndefined();
  applyCuration(p, input({ [scope]: ids.slice(1).concat(added.id) }, { archive: [{ id: ids[0], reason: "stale", note: "An older obligation no longer applies to current readers." }] }));
  expect(projectView(PROJECT).scopes.find(s => s.scope === scope)!.chars).toBeLessThanOrEqual(ROLE_MEMORY_BOUND);
});


test("warm curation status skips payload reads and invalidates after a durable scope change", () => {
  const scope = roleScope(PROJECT, "builder");
  fixture(scope);
  curationStatus(PROJECT, NOW);
  const collection = roleMemoryCollection()!;
  const snapshot = spyOn(collection, "snapshot");
  const get = spyOn(collection, "get");
  try {
    curationStatus(PROJECT, NOW + 1);
    expect(snapshot).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
    const writer = new Database(path.join(dir, "state.sqlite"));
    try { writer.exec("CREATE TABLE unrelated_fixture (value INTEGER)"); writer.exec("INSERT INTO unrelated_fixture VALUES (1)"); } finally { writer.close(); }
    curationStatus(PROJECT, NOW + 2);
    expect(get).not.toHaveBeenCalled();
    fixture(scope, { rule: "x".repeat(ROLE_MEMORY_BOUND + 1) });
    get.mockClear();
    expect(curationStatus(PROJECT, NOW + 2)).toMatchObject({ pressure: true, urgent: true });
    expect(snapshot).not.toHaveBeenCalled(); expect(get).not.toHaveBeenCalled();
  } finally { snapshot.mockRestore(); get.mockRestore(); }
});


test("an interval-due pressured project is dispatched while a newer quiet project waits", async () => {
  const quiet = "quiet-fixture";
  fixture(roleScope(quiet, "builder"), { curatedAt: at() });
  ended(pass(NOW - 2 * 60 * 60_000, quiet), -60 * 60_000);
  const scope = roleScope(PROJECT, "builder");
  for (let i = 0; i < 26; i++) fixture(scope, { rule: `Inspect ownership category ${i}. ${"guidance ".repeat(35)}`.slice(0, 300), curatedAt: at() });
  ended(pass(NOW - 8 * 60 * 60_000), -7 * 60 * 60_000);
  for (let i = 0; i < 2; i++) fixture(scope, { rule: `Inspect pending category ${i}. ${"guidance ".repeat(35)}`.slice(0, 300) });
  expect(curationStatus(quiet, NOW).due).toBe(false);
  expect(curationStatus(PROJECT, NOW)).toMatchObject({ due: true, newLessons: 0 });
  const f = hostingFixture(); f.seat(PROJECT, at(-20_000)); f.seat(quiet, at(-1000));
  expect(await f.controller.launchIfDue(f.tick)).toContain("launched");
  expect(f.bodies).toHaveLength(1); expect(f.bodies[0].project).toBe(PROJECT);
});


test("a successful no-op leaves pressure but cannot relaunch at the old cooldown", async () => {
  const scope = roleScope(PROJECT, "builder");
  const count = capacity() + 1;
  for (let i = 0; i < count; i++) fixture(scope, { rule: `Inspect retained category ${i}. ${"guidance ".repeat(35)}`.slice(0, 300) });
  const first = pass(); ended(first);
  // Ending a turn does not rank scopes: only applyCuration stamps curatedAt.
  expect(curationStatus(PROJECT, NOW + 31 * 60_000)).toMatchObject({ pressure: true, due: false });
  expect(pass(NOW + 31 * 60_000)).toBeNull();
  const script = `import { curationStatus, claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify({ before: !!claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS} }), at: !!claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 1000} }) }));`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [exit, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(exit).toBe(0); expect(error).toBe(""); expect(JSON.parse(output)).toEqual({ before: false, at: true });
});

test("curator off survives restart and is independent of board maintenance", async () => {
  const { defaultSeatTickSettings, writeSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  fixture();
  writeSeatTickSettings(PROJECT, { ...defaultSeatTickSettings(PROJECT), curation: { enabled: false, intervalHours: 12, updatedAt: at(), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } });
  const f = hostingFixture(); f.seat();
  expect(await f.controller.launchIfDue(f.tick)).toContain("curator off");
  expect(f.bodies).toHaveLength(0); expect(pass()).toBeNull();
  const script = `import { claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify(!!claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + 24 * 3600000} })));`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(exit).toBe(0); expect(JSON.parse(output)).toBe(false);
});

test("turning curator off while liveness is pending refuses deferred launch", async () => {
  const { defaultSeatTickSettings, writeSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  fixture(); const f = hostingFixture(); f.seat();
  const original = f.sources.liveness;
  f.sources.liveness = async input => {
    const records = await original(input);
    writeSeatTickSettings(PROJECT, { ...defaultSeatTickSettings(PROJECT), curation: { enabled: false, intervalHours: 6, updatedAt: at(), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } });
    return records;
  };
  expect(await f.controller.launchIfDue(f.tick)).toContain("curator off"); expect(f.bodies).toHaveLength(0);
});


test("the configured twelve-hour interval survives a fresh process", async () => {
  const { defaultSeatTickSettings, writeSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  fixture(); const first = pass(); ended(first);
  writeSeatTickSettings(PROJECT, { ...defaultSeatTickSettings(PROJECT), curation: { enabled: true, intervalHours: 12, updatedAt: at(), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } } });
  const script = `import { claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify({ six: !!claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 1000} }), twelve: !!claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + 2 * CURATION_INTERVAL_MS + 1000} }) }));`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [exit, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(exit).toBe(0); expect(error).toBe(""); expect(JSON.parse(output)).toEqual({ six: false, twelve: true });
});


test("the panel reads persisted conversation, counts, last result and next eligibility", async () => {
  const { curationAnswer } = await import("./answer");
  const { defaultSeatTickSettings, effectiveSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const id = fixture(); const p = pass();
  applyCuration(p, input({ [roleScope(PROJECT, "builder")]: [id] }), at(500));
  patchPass(p.id, { conversationId: "conversation_curator_result" }); ended(p);
  const settings = effectiveSeatTickSettings(defaultSeatTickSettings(PROJECT), NOW + 2000, 3600000);
  expect(curationAnswer(PROJECT, settings, NOW + 2000)).toMatchObject({ enabled: true, intervalHours: 6, live: null,
    lastRun: { id: p.id, state: "succeeded", conversationId: "conversation_curator_result", endedAt: at(1000), counts: { calls: 1 } },
    nextRunAt: at(1000 + CURATION_INTERVAL_MS), waitingOn: null });
  expect(curationAnswer(PROJECT, { ...settings, enabled: false }, NOW + 2000)).toMatchObject({ waitingOn: "wakes-off", nextRunAt: null });
});

test("an unreadable curation store keeps its timer controls and reports an error", async () => {
  const { curationAnswer } = await import("./answer");
  const store = await import("./store");
  const { defaultSeatTickSettings, effectiveSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
  const broken = spyOn(store, "curationPanelRuns").mockImplementation(() => { throw Error("fixture curation store unavailable"); });
  try {
    expect(curationAnswer(PROJECT, effectiveSeatTickSettings(defaultSeatTickSettings(PROJECT), NOW, 3600000), NOW)).toMatchObject({
      enabled: true, intervalHours: 6, nextRunAt: null, runsError: "fixture curation store unavailable" });
  } finally { broken.mockRestore(); }
});

test.each(["off","sqlite"] as const)("curator authority is equivalent through the keyed %s registry view", mode => {
  fixture(); const p = pass();
  const registry = new AgentRegistry(path.join(dir,"keyed-registry.json"),undefined,undefined,{sqliteMode:mode});
  const conversation = registry.ensureConversation("codex",path.join(dir,"curator.jsonl"),null);
  const begun = registry.beginSpawnRequest({engine:"codex",cwd:dir,accountId:null,role:"curator" as never,
    clientAttemptId:p.id,explicitProject:PROJECT,transport:"structured",conversationId:conversation.id,
    launchProfile:{cwd:dir,project:PROJECT,role:"curator" as never,title:"Role memory curation"}});
  if (begun.kind!=="created") throw new Error("fixture admission failed");
  const old = curatorCallerOf(conversation.id,registry.readOnlySnapshot());
  const full = spyOn(registry,"readOnlySnapshot");
  try {
    const narrowed = registry.curatorConversationSnapshot(conversation.id);
    expect(curatorCallerOf(conversation.id,narrowed).id).toBe(old.id);
    expect(Object.keys(narrowed.receipts)).toEqual([begun.receipt.launchId]);
    if (mode==="sqlite") expect(full).not.toHaveBeenCalled();
    narrowed.conversations[conversation.id].agentRole="builder";
    expect(()=>curatorCallerOf(conversation.id,narrowed)).toThrow(/not a curator/);
    expect(curatorCallerOf(conversation.id,registry.curatorConversationSnapshot(conversation.id)).id).toBe(old.id);
  } finally {full.mockRestore();}
});


test("a foreign read scope refuses before requesting pipeline history",async () => {
  fixture();const p=pass();
  const history=spyOn(pipelineStore,"pipelineSelectionSource").mockImplementation(()=>{throw new Error("history is unavailable");});
  try {
    await expect(readCuration(p,roleScope("foreign-project","builder"))).rejects.toMatchObject({code:"CURATE_SCOPE"});
    expect(history).not.toHaveBeenCalled();
  } finally {history.mockRestore();}
});


test("authority reads never decode scope history across tenfold growth and still see terminal transitions", async () => {
  fixture();
  const live = pass();
  patchPass(live.id, { state: "running", conversationId: "conversation_authority" });
  const memory = roleMemoryCollection()!;
  for (const count of [10, 100]) {
    memory.boundedPatch(2, tx => {
      const row = tx.get(`s:${roleScope(PROJECT, "builder")}`);
      if (row?.kind !== "scope") throw Error("missing scope");
      tx.put({ ...row, history: Array.from({ length: count }, (_, n) => ({ revision: n + 1, at: at(n), by: "curator" as const,
        pass: live.id, counts: { ...live.counts, calls: 1 }, before: [], added: [], merged: [], archived: [] })) });
    });
    const peer = new Database(path.join(dir, "state.sqlite"));
    try {
      const retained = Array.from({ length: count / 2 }, (_, n) => `curate_history_${n}`);
      for (const id of retained) peer.query("INSERT OR REPLACE INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES('role_memory_curation',?,?,100,1,0)")
        .run(`r:${id}`, JSON.stringify({ ...live, id, state: "succeeded", endedAt: at(1), conversationId: null }));
      peer.query("UPDATE state_rows SET value_json=json_set(value_json,'$.passes',json(?)),row_revision=row_revision+1 WHERE collection='role_memory_curation' AND row_key=?")
        .run(JSON.stringify([...retained, live.id]), `p:${PROJECT}`);
    } finally { peer.close(); }
    const get = spyOn(memory, "get"), range = spyOn(memory, "keyRange");
    const prototype = SqliteStateCollection.prototype as unknown as { decodeRow(json: string, db?: Database): unknown };
    const decode = prototype.decodeRow;
    let scopeDecodes = 0;
    const decoding = spyOn(prototype, "decodeRow").mockImplementation(function (this: typeof prototype, json, db) {
      if (JSON.parse(json)?.kind === "scope") scopeDecodes++;
      return decode.call(this, json, db);
    });
    try {
      expect(readPassAuthority(live.id)?.state).toBe("running");
      expect(currentPassAuthority(PROJECT)?.id).toBe(live.id);
      expect(machinePassAuthority()?.id).toBe(live.id);
      expect(passForConversationAuthority("conversation_authority")?.id).toBe(live.id);
      patchPass(live.id, { transcriptPath: "fixture-path" });
      expect(get).not.toHaveBeenCalled(); expect(range).not.toHaveBeenCalled();
      expect(scopeDecodes).toBe(0);
    } finally { get.mockRestore(); range.mockRestore(); decoding.mockRestore(); }
    expect(readPass(live.id)?.counts.calls).toBe(count);
    const cold = readPass(live.id)!;
    cold.counts.calls = -1;
    const scopes = spyOn(memory, "keyRange");
    try { expect(readPass(live.id)?.counts.calls).toBe(count); expect(scopes).not.toHaveBeenCalled(); }
    finally { scopes.mockRestore(); }
  }
  const child = Bun.spawn([process.execPath, "--eval", `import { readPass, readPassAuthority, machinePassAuthority } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify({ state: readPassAuthority(${JSON.stringify(live.id)})?.state, id: machinePassAuthority()?.id, calls: readPass(${JSON.stringify(live.id)})?.counts.calls }));`], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(JSON.parse(output)).toEqual({ state: "running", id: live.id, calls: 100 });
  patchPass(live.id, { state: "succeeded", endedAt: at(1000) });
  expect(readPassAuthority(live.id)?.state).toBe("succeeded");
  expect(machinePassAuthority()).toBeNull();
});
test("a curator archive, its undo and a split keep each rule's departure log for the weekly report", async () => {
  const { windowDepartures } = await import("../weeklyMetrics");
  const scope = roleScope(PROJECT, "builder");
  const kept = fixture(scope, { rule: `${text} Kept condition.` }), archived = fixture(scope, { rule: `${text} Archived condition.` }), split = fixture(scope, { rule: `${text} Split condition.`, departures: [{ at: at(-5000), reason: "stale", curated: true }] });
  const p = pass();
  const result = applyCuration(p, input({ [scope]: [kept, split, `split:${split}:1`] }, {
    archive: [{ id: archived, reason: "stale", note: "The named command was removed." }],
    split: [{ id: split, note: "Each part has its own condition.", parts: [{ to: scope, rule: `${text} First part.` }, { to: scope, rule: `${text} Second part.` }] }],
  }), at(100));
  expect(row(archived).departures).toEqual([{ at: at(100), reason: "stale", curated: true }]);
  expect(row(result.placeholders[`split:${split}:1`]).departures).toBeUndefined();
  const week = { from: at(0), to: at(1000) };
  const read = () => windowDepartures(roleMemoryCollection()!.snapshot() as never, week);
  expect(read()).toEqual({ evictions: { neverCurated: 0, curated: 0 }, adoptedArchived: 0, complete: true });
  // Undoing the pass after the week brings the rule back; the week's departure stays.
  ended(p); revertCuratorPass(p.id, at(2000));
  expect(row(archived).state).toBe("active");
  expect(row(archived).departures).toEqual([{ at: at(100), reason: "stale", curated: true }]);
  expect(read()).toEqual({ evictions: { neverCurated: 0, curated: 0 }, adoptedArchived: 0, complete: true });
  expect(windowDepartures(roleMemoryCollection()!.snapshot() as never, { from: at(1500), to: at(3000) }).complete).toBe(true);
});

test("an over-bound append requests a pass immediately and respects the machine claim", () => {
  const scope = roleScope(PROJECT, "builder");
  const count = capacity() + 1;
  for (let i = 0; i < count; i++) fixture(scope, { rule: `Preserve guidance category ${i}: ${"check durable evidence ".repeat(20)}`.slice(0, 300), curatedAt: at() });
  const initial = pass();
  ended(initial);
  const source: RuleSource = { project: PROJECT, pipelineId: "overflow", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_overflow" };
  recordLessonRequest({ ...source, at: at(2000) });
  const result = leaveLessons({ source, request: source, lessons: [{ scope: "role", rule: "Keep every condition when integrating a new operational lesson into existing guidance.", why }], none: null, now: at(2000) });
  expect(result.left[0].archived).toEqual([]);
  expect(projectView(PROJECT).scopes.find(s => s.scope === scope)!.active).toHaveLength(count + 1);
  expect(curationStatus(PROJECT, NOW + 2000)).toMatchObject({ due: true, pressure: true, trigger: "pressure" });
  const next = pass(NOW + 2000);
  expect(next).not.toBeNull();
  expect(pass(NOW + 3000)).toBeNull();
});

test("a pass restores a budget archive by integrating all its conditions", () => {
  const scope = roleScope(PROJECT, "builder");
  const active = fixture(scope, { rule: "Check ownership before writing shared state." });
  const archived = fixture(scope, { rule: "Check the revision before writing shared state.", state: "archived", reason: "budget" });
  const p = pass();
  const integrated = "Check ownership and the revision before writing shared state.";
  applyCuration(p, input({ [scope]: [active] }, { restore: [archived], merge: [{ into: active, from: [archived], rule: integrated, note: "Both preconditions govern shared writes." }] }), at(100));
  expect(row(active).rule).toBe(integrated);
  expect(row(archived)).toMatchObject({ state: "merged", mergedInto: active });
  expect(readPass(p.id)!.counts).toMatchObject({ restored: 1, merged: 1 });
});

for (const count of [capacity("r_host_000", 1.25) - 1, capacity("r_host_000", 1.25)]) test.each(["missing", "retired", "unwoken", "gone", "unproven", "live"] as const)(`retention checks host admission with ${count} existing rules: %s`, kind => {
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: count }, (_, i) => fixture(scope, {
    id: `r_host_${String(i).padStart(3, "0")}`, createdAt: at(i), curatedAt: at(),
    rule: `Preserve condition category ${i}: ${"check durable evidence ".repeat(20)}`.slice(0, 300),
    ...(i === 0 ? { keptByOperatorAt: at(), createdAt: at(-3000) } : {}),
  }));
  expect(scopeChars(ids.map(row))).toBeLessThan(ROLE_MEMORY_BOUND * 1.25);
  const f = hostingFixture();
  f.seat();
  const registry = f.sources.registry();
  const identity = captureProcessIdentity(process.pid);
  const entry = {
    key: { engine: "codex", sessionId: "retention-seat" }, artifactPath: path.join(dir, "seat.jsonl"),
    cwd: dir, status: "idle", host: null, claimOwner: null, claimEpoch: 1, updatedAt: at(),
    structuredHost: { kind: "codex-app-server", process: kind === "unproven" ? null : {
      pid: process.pid, startIdentity: kind === "gone" ? "retired-process-identity" : identity.startIdentity,
    }, writerClaimEpoch: 1 },
  } as AgentRegistryEntry;
  registry.livenessConversationSnapshot = () => ({ entries: { seat: entry } }) as unknown as RegistryFile;
  if (kind === "missing") f.seats.clear();
  if (kind === "retired") registry.conversation = () => ({ supersededBy: { conversationId: "conversation_successor" } }) as never;
  if (kind === "unwoken") writeSeatTickState(PROJECT, { ...emptySeatTickState(), seatEpoch: 1 });
  const sources = spyOn(admissionSources, "defaultSeatTickAdmissionSources").mockReturnValue(f.sources);
  try {
    const source: RuleSource = { project: PROJECT, pipelineId: "host-retention", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_host_retention" };
    recordLessonRequest({ ...source, at: at(2000) });
    const incoming = leaveLessons({ source, request: source, lessons: [{ scope: "role", rule: `Preserve new conditions: ${"check complete obligations ".repeat(20)}`.slice(0, 300), why }], none: null, now: at(2000) }).left[0];
    const emergency = count === capacity("r_host_000", 1.25) && kind !== "live";
    expect(incoming.archived).toEqual(emergency ? [ids[1]] : []);
    expect(row(ids[0]).state).toBe("active");
    expect(row(incoming.id).state).toBe("active");
    expect(row(ids[1]).state).toBe(emergency ? "archived" : "active");
    if (emergency) expect(incoming.scopeChars).toBeLessThanOrEqual(ROLE_MEMORY_BOUND * 1.25);
    if (count === capacity("r_host_000", 1.25) && kind === "live") expect(incoming.scopeChars).toBeGreaterThan(ROLE_MEMORY_BOUND * 1.25);
  } finally { sources.mockRestore(); }
});

describe("emergency retention asks every project whose pass reads the scope", () => {
  const OTHER = "curation-other-host";
  const bound = ROLE_MEMORY_BOUNDS.machine; // the project scope has the same one
  const cases: { name: string; scope: string; lesson: "machine" | "project"; seatOn: string | null; archived: boolean }[] = [
    { name: "machine rules count a live host on another project", scope: "machine", lesson: "machine", seatOn: OTHER, archived: false },
    { name: "machine rules with no live host anywhere evict", scope: "machine", lesson: "machine", seatOn: null, archived: true },
    { name: "a project's own rules are not hosted by another project", scope: projectScope(PROJECT), lesson: "project", seatOn: OTHER, archived: true },
    { name: "a project's own rules count its own host", scope: projectScope(PROJECT), lesson: "project", seatOn: PROJECT, archived: false },
  ];
  for (const { name, scope, lesson, seatOn, archived } of cases) test(name, () => {
    const ids = Array.from({ length: capacity("r_shared_00", 1.25, bound) }, (_, i) => fixture(scope, {
      id: `r_shared_${String(i).padStart(2, "0")}`, createdAt: at(i), curatedAt: at(),
      rule: `Preserve condition category ${i}: ${"check durable evidence ".repeat(20)}`.slice(0, 300),
    }));
    expect(scopeChars(ids.map(row))).toBeLessThan(bound * 1.25);
    const f = hostingFixture();
    if (seatOn) f.seat(seatOn);
    const entry = {
      key: { engine: "codex", sessionId: "retention-seat" }, artifactPath: path.join(dir, "seat.jsonl"),
      cwd: dir, status: "idle", host: null, claimOwner: null, claimEpoch: 1, updatedAt: at(),
      structuredHost: { kind: "codex-app-server", process: { pid: process.pid, startIdentity: captureProcessIdentity(process.pid).startIdentity }, writerClaimEpoch: 1 },
    } as AgentRegistryEntry;
    f.sources.registry().livenessConversationSnapshot = () => ({ entries: { seat: entry } }) as unknown as RegistryFile;
    const sources = spyOn(admissionSources, "defaultSeatTickAdmissionSources").mockReturnValue(f.sources);
    try {
      const source: RuleSource = { project: PROJECT, pipelineId: "shared-host", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_shared_host" };
      recordLessonRequest({ ...source, at: at(2000) });
      const incoming = leaveLessons({ source, request: source, lessons: [{ scope: lesson, rule: `Preserve new conditions: ${"check complete obligations ".repeat(20)}`.slice(0, 300), why }], none: null, now: at(2000) }).left[0];
      expect(incoming.archived).toEqual(archived ? [ids[0]] : []);
      expect(row(ids[0]).state).toBe(archived ? "archived" : "active");
      expect(row(incoming.id).state).toBe("active");
      if (archived) expect(incoming.scopeChars).toBeLessThanOrEqual(bound * 1.25);
      else expect(incoming.scopeChars).toBeGreaterThan(bound * 1.25);
    } finally { sources.mockRestore(); }
  });
});

test("a busy curator permits emergency eviction by evidence while keeping the returned and incoming rules", () => {
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: capacity("r_emergency_00", 1.25) }, (_, i) => fixture(scope, {
    id: `r_emergency_${String(i).padStart(2, "0")}`, createdAt: at(i),
    rule: `Preserve condition category ${i}: ${"check durable evidence ".repeat(20)}`.slice(0, 300),
    curatedAt: i === 1 ? undefined : at(),
    ...(i === 0 ? { keptByOperatorAt: at(), createdAt: at(-3000) } : {}),
  }));
  const source: RuleSource = { project: PROJECT, pipelineId: "evidence", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_evidence" };
  recordLessonRequest({ ...source, at: at() });
  roleMemoryCollection()!.boundedPatch(128, tx => {
    const request = tx.get("q:evidence:build:1");
    if (request?.kind !== "request") throw Error("request missing");
    tx.put({ ...request, ruleIds: ids.filter((_, index) => index !== 1) });
  });
  pass();
  const incomingSource = { ...source, pipelineId: "emergency" };
  recordLessonRequest({ ...incomingSource, at: at(2000) });
  const incoming = leaveLessons({ source: incomingSource, request: incomingSource, lessons: [{ scope: "role", rule: `Preserve new conditions: ${"check complete obligations ".repeat(20)}`.slice(0, 300), why }], none: null, now: at(2000) }).left[0];
  expect(incoming.archived).toEqual([ids[1]]);
  expect(row(ids[0]).state).toBe("active");
  expect(row(incoming.id).state).toBe("active");
  expect(row(ids[1])).toMatchObject({ state: "archived", reason: "budget" });
  expect(row(ids[2]).state).toBe("active");
});

test.each(["unapplied", "applied"])("emergency retention credits application marks reported with the new lesson: %s", async usage => {
  const applied = usage === "applied";
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: capacity(undefined, 1.25) }, (_, i) => fixture(scope, {
    id: `r_${i.toString(16).padStart(16, "0")}`, createdAt: at(i),
    rule: `Preserve condition category ${i}: ${"check durable evidence ".repeat(20)}`.slice(0, 300),
  }));
  const source: RuleSource = { project: PROJECT, pipelineId: "application-evidence", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_application" };
  recordLessonRequest({ ...source, at: at() });
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const request = tx.get("q:application-evidence:build:1");
    if (request?.kind !== "request") throw Error("request missing");
    tx.put({ ...request, ruleIds: ids });
  });
  pass();
  const incomingSource = { ...source, pipelineId: "application-append" };
  recordLessonRequest({ ...incomingSource, at: at(2000) });
  const { receipt } = await recordMemoryDelivery({ engine: "codex", conversationId: incomingSource.conversationId, attempt: incomingSource, cwd: dir, nativeMemoryEnabled: false }, false,
    () => learnedRulesSnapshot(PROJECT, "builder"));
  await confirmMemoryDelivery(receipt);
  const incoming = leaveLessons({ source: incomingSource, request: incomingSource, lessons: [{ scope: "role", rule: `Preserve new conditions: ${"check complete obligations ".repeat(20)}`.slice(0, 300), why }], none: null, applied: applied ? [ids[0]] : [], now: at(2000) }).left[0];
  expect(incoming.archived).toEqual([ids[applied ? 1 : 0]]);
  expect(row(ids[applied ? 0 : 1]).state).toBe("active");
  expect(row(ids[applied ? 1 : 0])).toMatchObject({ state: "archived", reason: "budget" });
});

test("the one-time sweep includes old archives across projects and keeps per-scope receipts across restart", async () => {
  const scope = roleScope(PROJECT, "builder"), foreign = roleScope("recovery-other", "builder");
  const active = fixture(scope, { id: "r_recovery_active", rule: "Check ownership before writing shared state." });
  const budget = fixture(scope, { id: "r_recovery_budget", rule: "Check the revision before writing shared state.", state: "archived", reason: "budget", changedAt: at(-1000) });
  const unexplained = fixture(foreign, { id: "r_recovery_unexplained", state: "archived", changedAt: at(-1000) });
  fixture(foreign, { id: "r_recovery_deleted", state: "archived", reason: "deleted" });
  fixture(foreign, { id: "r_recovery_version", state: "archived", reason: "budget", versionOf: unexplained });
  fixture(foreign, { id: "r_recovery_stale", state: "archived", reason: "stale" });
  const p = pass();
  expect(p.budgetSweepCandidates).toEqual({ [scope]: [budget], [foreign]: [unexplained] });
  const inventory = await readCuration(p);
  expect(inventory.budgetSweep).toEqual([{ scope, candidates: 1 }, { scope: foreign, candidates: 1 }]);
  expect(inventory.scopes.find(row => row.scope === foreign)).toMatchObject({ revision: 4, left: 3 });
  const page = await readCuration(p, foreign);
  if (!("rules" in page)) throw Error("scope page expected");
  expect(page.rules.some(row => row.id === unexplained && row.kind === "left")).toBe(true);
  const child = Bun.spawn([process.execPath, "--eval", `import { readPassAuthority } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify(readPassAuthority(${JSON.stringify(p.id)})?.budgetSweepCandidates));`], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toEqual(p.budgetSweepCandidates);
  applyCuration(p, input({ [scope]: [active] }, { restore: [budget], merge: [{ into: active, from: [budget], rule: "Check ownership and the revision before writing shared state.", note: "Integrate both shared-write preconditions." }] }), at(100));
  applyCuration(p, input({ [foreign]: [unexplained] }, { restore: [unexplained] }), at(200));
  ended(p);
  const expected = [{ scope, candidates: 1, restored: 0, integrated: 1, remaining: 0 }, { scope: foreign, candidates: 1, restored: 1, integrated: 0, remaining: 0 }];
  expect(readPass(p.id)?.budgetSweep).toEqual(expected);
  deleteRule(unexplained, at(2000));
  expect(readPass(p.id)?.budgetSweep).toEqual(expected);
  const restarted = Bun.spawn([process.execPath, "--eval", `import { claimPass, readPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; const next = claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 3000} }); console.log(JSON.stringify({ sweep: next?.budgetSweepCandidates ?? null, prior: readPass(${JSON.stringify(p.id)})?.budgetSweep }));`], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [nextOutput, nextError, nextExit] = await Promise.all([new Response(restarted.stdout).text(), new Response(restarted.stderr).text(), restarted.exited]);
  assertStateChildSuccess(nextExit, nextError);
  expect(JSON.parse(nextOutput)).toEqual({ sweep: null, prior: expected });
});

test("undo preserves the review date of a legacy form correction after restart", async () => {
  const scope = projectScope(PROJECT);
  const original = fixture(scope, { id: legacyAcceptedRules[0], operatorCorrection: true, changedAt: at(), curatedAt: at() });
  const copy = fixture(scope, { id: legacySeatCopies[0], rule: "Check each stored sample before grouping observations." });
  const p = pass();
  expect((await readCuration(p)).scopes.find(item => item.scope === scope)?.corrections).toBe(0);
  applyCuration(p, input({ [scope]: [original] }, { merge: [{ into: original, from: [copy], rule: text, note: why }] }), at(10));
  ended(p);
  expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
  const child = Bun.spawn([process.execPath, "--eval", `
    import { claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    import { readCuration } from ${JSON.stringify(path.join(import.meta.dir, "read.ts"))};
    import { leaveCorrectionLessons } from ${JSON.stringify(path.join(import.meta.dir, "../roleStore.ts"))};
    const next = claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 3000} });
    const agenda = async () => (await readCuration(next)).scopes.find(row => row.scope === ${JSON.stringify(scope)}).corrections;
    const before = await agenda();
    const corrected = leaveCorrectionLessons({ source: ${JSON.stringify(row(copy).source)}, lessons: [
      { scope: "project", rule: ${JSON.stringify(text)}, why: ${JSON.stringify(why)} }], now: ${JSON.stringify(at(CURATION_INTERVAL_MS + 3100))} });
    console.log(JSON.stringify({ before, after: await agenda(), into: corrected.left[0].mergedInto }));
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toEqual({ before: 0, after: 1, into: original });
});

test("deep legacy decision ancestry survives lesson append and curator apply across restart", async () => {
  const scope = projectScope(PROJECT);
  const id = (level: number) => `r_history_${level}`;
  const depth = 4097;
  const survivor = fixture(scope, { id: id(depth), mergedFrom: [id(depth - 1)] });
  const seed = row(survivor);
  const decision: RuleSource = { origin: "decision", author: "typed", project: PROJECT, reviewId: "fixture-deep", roleId: null, fixRound: false };
  roleMemoryCollection()!.patchSync(() => ({ records: Array.from({ length: depth }, (_, level): RoleMemoryRule => ({
    ...seed, id: id(level), state: "merged", reason: "duplicate", mergedInto: id(level + 1),
    source: level === 0 ? decision : seed.source, mergedFrom: level ? [id(level - 1)] : [],
  })) }));
  const p = pass();
  const before = roleMemoryCollection()!.revision();
  expect(() => applyCuration(p, input({ [scope]: [] }, { archive: [{ id: survivor, reason: "task-specific", note: why }] }), at(10)))
    .toThrow("keep the operator decision active");
  expect(roleMemoryCollection()!.revision()).toBe(before);
  const stage = { project: PROJECT, pipelineId: "fixture-deep", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "fixture-deep" };
  recordLessonRequest({ ...stage, at: at(20) });
  const added = leaveLessons({ source: stage, request: stage, lessons: [{ scope: "project", rule: "Count the samples before combining measurements.", why }], none: null, now: at(20) }).left[0]!;
  expect(row(survivor).acceptedDecisionIds).toEqual([id(0)]);
  const edit = input({ [scope]: [survivor, added.id] });
  const child = Bun.spawn([process.execPath, "--eval", `
    import { applyCuration } from ${JSON.stringify(path.join(import.meta.dir, "apply.ts"))};
    import { readPassAuthority } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    console.log(JSON.stringify(applyCuration(readPassAuthority(${JSON.stringify(p.id)}), ${JSON.stringify(edit)}, ${JSON.stringify(at(30))}).counts));
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toMatchObject({ calls: 1 });
  expect(row(survivor)).toMatchObject({ state: "active", curatedAt: at(30), acceptedDecisionIds: [id(0)] });
}, 30_000);

test("a known replacement with 4097 forward edges can be ordered and merged after restart", async () => {
  const scope = projectScope(PROJECT);
  const depth = 4097;
  const id = (level: number) => level ? `r_forward_${level}` : legacySeatCopies[0]!;
  const survivor = fixture(scope, { id: id(depth), mergedFrom: [id(depth - 1)] });
  const original = fixture(scope, { id: legacyAcceptedRules[0] });
  const other = fixture(scope, { id: "r_other_target" });
  const seed = row(survivor);
  roleMemoryCollection()!.patchSync(() => ({ records: Array.from({ length: depth }, (_, level): RoleMemoryRule => ({
    ...seed, id: id(level), state: "merged", reason: "duplicate", mergedInto: id(level + 1), mergedFrom: level ? [id(level - 1)] : [],
  })) }));
  const p = pass();
  expect(p.decisionRecoveryCopies).toEqual([id(0)]);
  refusal(p, input({ [scope]: [original, other] }, { merge: [{ into: other, from: [survivor], rule: text, note: why }] }), "CURATE_DECISION");
  const orderOnly = input({ [scope]: [survivor, other, original] });
  const merge = input({ [scope]: [original, other] }, { merge: [{ into: original, from: [survivor], rule: text, note: why }] });
  merge.scopes[0]!.revision++;
  const child = Bun.spawn([process.execPath, "--eval", `
    import { applyCuration } from ${JSON.stringify(path.join(import.meta.dir, "apply.ts"))};
    import { patchPass, readPassAuthority } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    const p = readPassAuthority(${JSON.stringify(p.id)});
    const ordered = applyCuration(p, ${JSON.stringify(orderOnly)}, ${JSON.stringify(at(20))});
    const merged = applyCuration(p, ${JSON.stringify(merge)}, ${JSON.stringify(at(30))});
    if (ordered.counts.calls !== 1 || merged.counts.merged !== 1) throw Error("incomplete forward-chain edit");
    console.log(patchPass(p.id, { state: "succeeded", endedAt: ${JSON.stringify(at(40))} }).state);
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(output.trim()).toBe("succeeded");
  expect(row(survivor)).toMatchObject({ state: "merged", mergedInto: original });
}, 30_000);

test("old merge chains protect active survivors under pressure and recover archived survivors after the old sweep", () => {
  curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "machine", current: null, budgetSweepCompletedAt: at(-1000) }));
  const scope = roleScope(PROJECT, "builder");
  const source: RuleSource = { origin: "decision", author: "typed", reviewId: "fixture-review", project: PROJECT, roleId: null, fixRound: false };
  for (const state of ["active", "archived"] as const) {
    const chainScope = state === "active" ? scope : "machine";
    const root = `r_root_${state}`, middle = `r_middle_${state}`, survivor = `r_survivor_${state}`;
    fixture(chainScope, { id: root, source, state: "merged", mergedInto: middle });
    fixture(chainScope, { id: middle, state: "merged", mergedFrom: [root], mergedInto: survivor });
    fixture(chainScope, { id: survivor, state, mergedFrom: [middle], createdAt: at(-2000), ...(state === "archived" ? { reason: "task-specific" as const } : {}) });
  }
  // A stale reverse link points at a source that belongs to a different survivor.
  fixture(scope, { id: "r_old_target", state: "archived", reason: "budget", mergedFrom: ["r_root_active"] });
  const fill = Array.from({ length: capacity(undefined, 1.25) + 1 }, (_, i) => fixture(scope, {
    id: `r_${i.toString(16).padStart(16, "0")}`, rule: `Count group ${i} before combining samples. `.repeat(10).slice(0, 300),
  }));
  const p = pass();
  expect(p.budgetSweepCandidates).toEqual({ machine: ["r_survivor_archived"] });
  refusal(p, input({ [scope]: fill }, { archive: [{ id: "r_survivor_active", reason: "budget", note: why }] }), "CURATE_DECISION");
  const stage = { project: PROJECT, pipelineId: "retention", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "fixture-retention" };
  recordLessonRequest({ ...stage, at: at(20) });
  const incoming = leaveLessons({ source: stage, request: stage, lessons: [{ scope: "role", rule: "Check the sample count before computing the average.", why }], none: null, now: at(20) });
  expect(incoming.left[0]!.archived.length).toBeGreaterThan(0);
  expect(row("r_survivor_active").state).toBe("active");
  applyCuration(p, input({ machine: ["r_survivor_archived"] }, { restore: ["r_survivor_archived"] }), at(40));
  expect(row("r_survivor_archived")).toMatchObject({ state: "active", acceptedDecisionIds: ["r_root_archived"] });
  ended(p);
  expect(readPassAuthority(p.id)?.state).toBe("succeeded");
});

test.each([false, true])("both archived endpoints must share a survivor after recovery (previous sweep %s)", completed => {
  if (completed) curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "machine", current: null, budgetSweepCompletedAt: at(-1000) }));
  const scope = projectScope(PROJECT);
  const original = fixture(scope, { id: legacyAcceptedRules[0], state: "archived", reason: "budget", rule: "Count all samples before grouping the observations." });
  const copy = fixture(scope, { id: legacySeatCopies[0], state: "archived", reason: "budget", rule: "Record the sample count before grouping observations." });
  const deleted = fixture(scope, { id: legacySeatCopies[1], state: "archived", reason: "deleted" });
  const unpaired = fixture(scope, { id: legacyAcceptedRules[1] });
  const first = pass();
  expect(first.decisionRecoveryCopies).toEqual([copy]);
  expect(first.budgetSweepCandidates?.[scope]?.sort()).toEqual([original, copy].sort());
  applyCuration(first, input({ [scope]: [original, copy, unpaired] }, { restore: [original, copy] }), at(10));
  if (completed) patchPass(first.id, { decisionRecoveryCopies: undefined });
  ended(first);
  expect(readPassAuthority(first.id)?.failure).toContain("decision-copy-merge-incomplete");
  const retry = pass(NOW + CURATION_INTERVAL_MS + 2000);
  applyCuration(retry, input({ [scope]: [original, unpaired] }, { merge: [
    { into: original, from: [copy], rule: "Count and record every sample before grouping observations.", note: why },
  ] }), at(CURATION_INTERVAL_MS + 2100));
  ended(retry, CURATION_INTERVAL_MS + 2200);
  expect(readPassAuthority(retry.id)?.state).toBe("succeeded");
  expect(row(copy)).toMatchObject({ state: "merged", mergedInto: original });
  expect(row(original).state).toBe("active");
  expect(revertCuratorPass(retry.id, at(CURATION_INTERVAL_MS + 2300)).skipped).toEqual([]);
  expect(revertCuratorPass(first.id, at(CURATION_INTERVAL_MS + 2400)).skipped).toEqual([]);
  expect(row(original)).toMatchObject({ state: "archived", reason: "budget", rule: "Count all samples before grouping the observations." });
  expect(row(copy)).toMatchObject({ state: "archived", reason: "budget", rule: "Record the sample count before grouping observations." });
  expect(row(deleted)).toMatchObject({ state: "archived", reason: "deleted" });
});

test.each([
  ["succeeded", "archived"], ["timed-out", "archived"], ["succeeded", "active"], ["timed-out", "active"],
] as const)("an older sweep retains its pair after %s settlement with an initially %s copy", async (outcome, initialCopyState) => {
  const scope = projectScope(PROJECT);
  const original = fixture(scope, { id: legacyAcceptedRules[0], state: "archived", reason: "budget", rule: "Count the samples before sorting the results." });
  const copy = fixture(scope, { id: legacySeatCopies[0], state: initialCopyState, ...(initialCopyState === "archived" ? { reason: "budget" as const } : {}), rule: "Record the sample count before sorting the results." });
  const initial = [row(original), row(copy)];
  fixture("machine", { id: legacyAcceptedRules[1] });
  const removed = fixture("machine", { id: legacySeatCopies[1], state: "archived", reason: "budget" });
  const first = pass();
  const listed = initialCopyState === "archived" ? [original, copy] : [original];
  expect(first.budgetSweepCandidates?.[scope]?.sort()).toEqual([...listed].sort());
  expect(first.budgetSweepCandidates?.machine).toEqual([removed]);
  restoreRule(removed, at(1));
  deleteRule(removed, at(2));
  patchPass(first.id, { decisionRecoveryCopies: undefined });
  const edit = input({ [scope]: [original] }, { restore: listed,
    archive: [{ id: copy, reason: "duplicate", against: original, note: why }] });
  refusal(first, edit, "CURATE_DECISION");
  // Replay the editorial receipt written before pair validation existed.
  patchPass(first.id, { decisionArchiveSweep: undefined });
  applyCuration(first, edit, at(10));
  expect(readPassAuthority(first.id)).not.toHaveProperty("decisionArchiveSweep");
  if (outcome === "timed-out") patchPass(first.id, { state: "failed", failure: outcome, endedAt: at(1000) });
  else ended(first);
  expect(readPassAuthority(first.id)?.failure).toContain(outcome === "timed-out" ? outcome : "decision-copy-merge-incomplete");
  expect(curationCollection()!.get("machine")).toMatchObject({ current: null, pendingDecisionCopies: [copy] });
  const child = Bun.spawn([process.execPath, "--eval", `import { claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    console.log(JSON.stringify(claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 2000} })));`],
    { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [out, diagnostic, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(status, diagnostic);
  const retry: CuratorPass = JSON.parse(out);
  expect(retry.decisionRecoveryCopies).toEqual([copy]);
  applyCuration(retry, input({ [scope]: [original] }, { restore: [copy],
    merge: [{ into: original, from: [copy], rule: text, note: why }] }), at(CURATION_INTERVAL_MS + 2100));
  ended(retry, CURATION_INTERVAL_MS + 2200);
  expect(readPassAuthority(retry.id)?.state).toBe("succeeded");
  expect(row(original).state).toBe("active");
  expect(row(copy)).toMatchObject({ state: "merged", mergedInto: original });
  expect(revertCuratorPass(retry.id, at(CURATION_INTERVAL_MS + 2300)).skipped).toEqual([]);
  expect(revertCuratorPass(first.id, at(CURATION_INTERVAL_MS + 2400)).skipped).toEqual([]);
  for (const { id, state, reason, rule, why } of initial) {
    expect(row(id)).toMatchObject({ state, rule, why });
    expect(row(id).reason).toBe(reason);
  }
  if (outcome === "timed-out") expect(readPassAuthority(first.id)?.failure).toBe(outcome);
  expect(row(removed)).toMatchObject({ state: "archived", reason: "deleted" });
});

test("a completed legacy sweep recovers accepted archives and merges replacement copies in a reversible pass", async () => {
  curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "machine", current: null, budgetSweepCompletedAt: at(-1000) }));
  const scopes = [projectScope(PROJECT), roleScope(PROJECT, "orchestrator"), "machine"];
  const reasons = ["budget", "task-specific", "budget"] as const;
  for (const [i, id] of legacyAcceptedRules.entries()) {
    fixture(scopes[i], { id, state: "archived", reason: reasons[i], rule: `Record the input count for the sample group ${i} before combining samples.` });
    fixture(scopes[i], { id: legacySeatCopies[i], rule: `Count the inputs for sample group ${i} before grouping samples together.` });
  }
  const scope = scopes[0]!;
  const source: RuleSource = { origin: "decision", author: "clicked", reviewId: "fixture-form", project: PROJECT, roleId: null, fixRound: false };
  const accepted = fixture(scope, { id: "r_form_fixture", source, state: "archived", reason: "task-specific" });
  const kept = fixture(scope, { id: "r_kept_fixture", rule: "Check fixture.ts before collecting a new sample.", keptByOperatorAt: at(-200), state: "archived", reason: "budget" });
  for (const [id, fields] of Object.entries({
    r_ordinary_budget: { reason: "budget" }, r_reviewed_correction: { reason: "task-specific", operatorCorrection: true },
    r_removed: { source, reason: "deleted" }, r_old_wording: { source, versionOf: accepted, reason: "budget" },
    r_stale: { source, reason: "stale" },
    r_message: { source: { origin: "decision", author: "voice", messageRef: "fixture-message", project: PROJECT, roleId: null, fixRound: false }, reason: "budget" },
  } satisfies Record<string, Partial<RoleMemoryRule>>)) fixture(scope, { id, state: "archived", ...fields });

  const p = pass();
  expect(p.decisionRecoveryCopies).toEqual([...legacySeatCopies]);
  expect(Object.values(p.budgetSweepCandidates!).flat().sort()).toEqual([...legacyAcceptedRules, accepted, kept].sort());
  // A third unrelated rule cannot absorb a recovery copy.
  const copy = legacySeatCopies[0];
  refusal(p, input({ [scope]: [accepted] }, { restore: [accepted], merge: [{ into: accepted, from: [copy], rule: text, note: why }] }), "CURATE_DECISION");
  for (const [i, original] of legacyAcceptedRules.entries()) {
    const included = i === 0 ? [accepted, kept] : [];
    const replacement = legacySeatCopies[i]!;
    const restore = [original, ...included];
    // Both permitted directions preserve the decision on the surviving rule.
    const into = i === 1 ? replacement : original;
    const from = i === 1 ? original : replacement;
    applyCuration(p, input({ [scopes[i]!]: [into, ...included] }, { restore, merge: [
      { into, from: [from], rule: `Count and record the inputs for sample group ${i} before combining any samples.`, note: why },
    ] }), at(100 + i));
    expect(row(from)).toMatchObject({ state: "merged", mergedInto: into });
    expect(row(into).versions).toHaveLength(1);
    if (into === replacement) expect(row(into).acceptedDecisionIds).toContain(original);
    refusal(p, input({ [scopes[i]!]: included }, { archive: [{ id: into, reason: "task-specific", note: why }] }), "CURATE_DECISION");
  }
  ended(p);
  expect(readPassAuthority(p.id)?.state).toBe("succeeded");
  const beforeUndo = roleMemoryCollection()!.revision();
  expect(revertCuratorPass(p.id, at(2000)).skipped).toEqual([]);
  expect(roleMemoryCollection()!.revision()).toBeGreaterThan(beforeUndo);
  for (const [i, id] of legacyAcceptedRules.entries()) {
    expect(row(id)).toMatchObject({ state: "archived", reason: reasons[i], rule: `Record the input count for the sample group ${i} before combining samples.` });
    expect(row(legacySeatCopies[i]!)).toMatchObject({ state: "active", rule: `Count the inputs for sample group ${i} before grouping samples together.` });
  }
  expect(row(accepted)).toMatchObject({ state: "archived", reason: "task-specific" });
  expect(row(kept)).toMatchObject({ state: "archived", reason: "budget" });
  // A fresh process still honors the completed sweep after the operator's undo.
  const child = Bun.spawn([process.execPath, "--eval", `import { claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    const pass = claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 3000} });
    console.log(JSON.stringify({ claimed: !!pass, recovery: !!pass?.decisionArchiveSweep }));`],
  { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toEqual({ claimed: true, recovery: false });
});

test.each([true, false])("an empty host claims a foreign pair after partial recovery %s", async partial => {
  curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "machine", current: null, budgetSweepCompletedAt: at(-1000) }));
  const scope = projectScope("foreign-forms");
  const original = fixture(scope, { id: legacyAcceptedRules[0], ...(partial ? { state: "archived", reason: "task-specific" } as const : {}) });
  const copy = fixture(scope, { id: legacySeatCopies[0], state: "archived", reason: "budget" });
  if (partial) {
    const first = pass();
    applyCuration(first, input({ [scope]: [original] }, { restore: [original] }), at(100));
    ended(first);
    expect(readPassAuthority(first.id)?.state).toBe("failed");
    expect(pass(NOW + 1001)).toBeNull();
  }
  const due = NOW + CURATION_INTERVAL_MS + 1000;
  expect(await curationStatusCooperatively(PROJECT, due)).toMatchObject({ active: true, due: true, urgent: true });
  const retry = pass(due);
  expect(retry.budgetSweepCandidates).toEqual({ [scope]: [copy] });
  expect(retry.decisionRecoveryCopies).toEqual([copy]);
  applyCuration(retry, input({ [scope]: [original] }, { restore: [copy], merge: [
    { into: original, from: [copy], rule: text, note: why },
  ] }), at(CURATION_INTERVAL_MS + 1100));
  ended(retry, CURATION_INTERVAL_MS + 1200);
  expect(readPassAuthority(retry.id)?.state).toBe("succeeded");
  expect(row(copy).mergedInto).toBe(original);
  expect(await curationStatusCooperatively(PROJECT, due + CURATION_INTERVAL_MS + 1000)).toMatchObject({ active: false, due: false });
});

test("a partial decision reconciliation retries the copy merges after the archives have been restored", async () => {
  const foreign = projectScope("sample-foreign");
  const initial = legacyAcceptedRules.flatMap((id, i) => {
    const reason = i === 1 ? "budget" : "task-specific";
    const original = { id, state: "archived" as const, reason, rule: `Measure sample group ${i} before comparing results.` } as const;
    const copy = { id: legacySeatCopies[i]!, state: "active" as const, rule: `Count the samples in group ${i} before comparing results.` };
    fixture(foreign, original);
    fixture("machine", copy);
    return [original, copy];
  });
  const first = pass();
  applyCuration(first, input({ [foreign]: [...legacyAcceptedRules] }, { restore: [...legacyAcceptedRules] }), at(100));
  ended(first);
  expect(readPassAuthority(first.id)).toMatchObject({ state: "failed", failure: "decision-copy-merge-incomplete: 3 copies" });
  const second = pass(NOW + CURATION_INTERVAL_MS + 2000);
  expect(second.scopes).toContain(foreign);
  expect(second.decisionRecoveryCopies).toEqual([...legacySeatCopies]);
  expect(second.budgetSweepCandidates).toEqual({});
  refusal(second, input({ [foreign]: [], machine: [...legacySeatCopies] }, {
    merge: legacySeatCopies.map((into, i) => ({ into, from: [legacyAcceptedRules[(i + 1) % legacyAcceptedRules.length]!], rule: text, note: why })),
  }), "CURATE_WIDENS");
  applyCuration(second, input({ [foreign]: [], machine: [...legacySeatCopies] }, {
    merge: legacySeatCopies.map((into, i) => ({ into, from: [legacyAcceptedRules[i]!], rule: text, note: why })),
  }), at(CURATION_INTERVAL_MS + 2100));
  ended(second, CURATION_INTERVAL_MS + 2200);
  expect(readPassAuthority(second.id)?.state).toBe("succeeded");
  for (const [i, copy] of legacySeatCopies.entries()) expect(row(copy).acceptedDecisionIds).toEqual([legacyAcceptedRules[i]]);
  expect(revertCuratorPass(second.id, at(CURATION_INTERVAL_MS + 2300)).skipped).toEqual([]);
  const child = Bun.spawn([process.execPath, "--eval", `import { revertCuratorPass } from ${JSON.stringify(path.join(import.meta.dir, "apply.ts"))};
    import { roleMemoryCollection } from ${JSON.stringify(path.join(import.meta.dir, "../roleStore.ts"))};
    const { skipped } = revertCuratorPass(${JSON.stringify(first.id)}, ${JSON.stringify(at(CURATION_INTERVAL_MS + 2400))});
    const rules = ${JSON.stringify(initial.map(rule => rule.id))}.map(key => {
      const { id, state, reason, rule } = roleMemoryCollection().get("r:" + key);
      return { id, state, reason, rule };
    });
    console.log(JSON.stringify({ skipped, rules }));`], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toEqual({ skipped: [], rules: initial });
});

test.each(["deleted", "missing"])("a %s original leaves the other recovery pairs eligible", missing => {
  const scope = projectScope(PROJECT);
  const [excluded, ...originals] = legacyAcceptedRules;
  const [unpaired, ...copies] = legacySeatCopies;
  if (missing === "deleted") deleteRule(fixture(scope, { id: excluded }), at(-100));
  for (const id of originals) fixture(scope, { id, state: "archived", reason: "budget" });
  for (const id of legacySeatCopies) fixture(scope, { id });
  const first = pass();
  expect(first.decisionRecoveryCopies).toEqual(copies);
  applyCuration(first, input({ [scope]: [...legacySeatCopies, originals[1]!] }, { restore: originals, merge: [
    { into: copies[0]!, from: [originals[0]!], rule: text, note: why },
  ] }), at(100));
  ended(first);
  expect(readPassAuthority(first.id)).toMatchObject({ state: "failed", failure: "decision-copy-merge-incomplete: 1 copies" });
  const retry = pass(NOW + CURATION_INTERVAL_MS + 2000);
  expect(retry.decisionRecoveryCopies).toEqual([copies[1]]);
  applyCuration(retry, input({ [scope]: [...legacySeatCopies] }, { merge: [
    { into: copies[1]!, from: [originals[1]!], rule: text, note: why },
  ] }), at(CURATION_INTERVAL_MS + 2100));
  ended(retry, CURATION_INTERVAL_MS + 2200);
  expect(readPassAuthority(retry.id)?.state).toBe("succeeded");
  expect(row(unpaired!).state).toBe("active");
  expect(roleMemoryCollection()!.get(`r:${excluded}`)).toEqual(missing === "deleted" ? expect.objectContaining({ state: "archived", reason: "deleted" }) : null);
  for (const [i, id] of originals.entries()) expect(row(id)).toMatchObject({ state: "merged", mergedInto: copies[i] });
});

test("restoring protected guidance may exceed the bound once only protected rules remain", async () => {
  const scope = projectScope(PROJECT);
  const ids = Array.from({ length: capacity() + 1 }, (_, i) => fixture(scope, {
    id: `r_${i.toString(16).padStart(16, "0")}`, keptByOperatorAt: at(), rule: "Record the sample range before comparing values. ".repeat(8).slice(0, 300),
  }));
  const recovered = fixture(scope, { id: "r_returned_decision", source: { origin: "decision", author: "typed", reviewId: "fixture", project: PROJECT, roleId: null, fixRound: false },
    state: "archived", reason: "budget" });
  const ordinary = fixture(scope, { id: "r_ordinary_sample" });
  const p = pass();
  refusal(p, input({ [scope]: [...ids, ordinary, recovered] }, { restore: [recovered] }), "CURATE_BOUND");
  applyCuration(p, input({ [scope]: [...ids, recovered] }, { restore: [recovered], archive: [
    { id: ordinary, reason: "budget", note: why },
  ] }), at(200));
  expect(row(recovered).state).toBe("active");
  expect(row(ordinary).reason).toBe("budget");
  ended(p);
  expect(readPassAuthority(p.id)?.state).toBe("succeeded");
  const child = Bun.spawn([process.execPath, "--eval", `import { claimPass, curationStatus } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    const args = { project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + 1001} };
    console.log(JSON.stringify({ claim: claimPass(args), later: curationStatus(args.project, args.now + ${CURATION_INTERVAL_MS}).due }));`],
  { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toEqual({ claim: null, later: true });
  fixture(scope, { id: "r_new_sample" });
  expect(curationStatus(PROJECT, NOW + 1002)).toMatchObject({ due: true, urgent: true });
});

test("an archive-only machine requests recovery and an incomplete pass retries without losing candidates", async () => {
  const scope = roleScope("recovery-only", "builder");
  const archived = fixture(scope, { id: "r_recovery_only", state: "archived", reason: "budget" });
  expect(curationStatus(PROJECT, NOW)).toMatchObject({ active: true, due: true });
  const first = pass();
  ended(first, CURATION_INTERVAL_MS + 1000);
  expect(readPassAuthority(first.id)).toMatchObject({ state: "failed", failure: "budget-sweep-incomplete: 1 scopes" });
  const child = Bun.spawn([process.execPath, "--eval", `import { claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))}; console.log(JSON.stringify(claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${NOW + CURATION_INTERVAL_MS + 2000} })));`], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  expect(JSON.parse(output)).toBeNull();
  const next = pass(NOW + 2 * CURATION_INTERVAL_MS + 2000);
  expect(next.budgetSweepCandidates).toEqual({ [scope]: [archived] });
  applyCuration(next, input({ [scope]: [] }, { restore: [archived], archive: [{ id: archived, reason: "stale", note: "The current implementation has removed the behavior behind this condition." }] }), at(2 * CURATION_INTERVAL_MS + 2100));
  ended(next, 2 * CURATION_INTERVAL_MS + 2200);
  expect(readPass(next.id)).toMatchObject({ state: "succeeded", budgetSweep: [{ scope, candidates: 1, restored: 0, integrated: 0, remaining: 1 }] });
  expect(pass(NOW + 3 * CURATION_INTERVAL_MS + 3000)).toBeNull();
});

test("curator budget archives require remaining pressure and keep a stated reason", () => {
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: capacity("r_budget_00") }, (_, i) => fixture(scope, { id: `r_budget_${String(i).padStart(2, "0")}`, rule: `Preserve guidance class ${i}: ${"check complete conditions ".repeat(15)}`.slice(0, 300) }));
  const last = fixture(scope, { id: "r_budget_last", rule: `Preserve final guidance: ${"check complete conditions ".repeat(15)}`.slice(0, 300) });
  const p = pass();
  const edit = { archive: [{ id: last, reason: "budget" as const, note: "After integrating related guidance, this condition still exceeds the scope budget and has the least task support." }] };
  applyCuration(p, input({ [scope]: ids }, edit), at(100));
  expect(row(last)).toMatchObject({ state: "archived", reason: "budget", note: edit.archive[0].note });
  restoreRule(last, at(200));
  refusal(p, input({ [scope]: [] }, { archive: ids.concat(last).map(id => ({ id, reason: "budget", note: "Remove all guidance for room." })) }), "CURATE_KEPT");
});

test("a curator cannot budget-archive guidance that fits after integration", () => {
  const scope = roleScope(PROJECT, "builder"), one = fixture(scope), p = pass();
  refusal(p, input({ [scope]: [] }, { archive: [{ id: one, reason: "budget", note: "Attempt to remove useful guidance despite available room." }] }), "CURATE_BUDGET");
  expect(row(one).state).toBe("active");
});

test("emergency succession ranks duplicate guidance by the tasks being combined in that write", () => {
  const scope = roleScope(PROJECT, "builder"), oldProject = "succession-before";
  const ids = Array.from({ length: capacity("r_succession_00", 1.25) + 1 }, (_, i) => fixture(scope, { id: `r_succession_${String(i).padStart(2, "0")}`, createdAt: at(-1000 + i), changedAt: at(i), rule: `Preserve guidance class ${i}: ${"check complete conditions ".repeat(15)}`.slice(0, 300) }));
  const duplicate = fixture(roleScope(oldProject, "builder"), { id: "r_succession_duplicate", rule: row(ids[0]).rule });
  for (const [pipelineId, project, ruleIds] of [["support-current", PROJECT, ids], ["support-old", oldProject, [duplicate]]] as const) {
    const source: RuleSource = { project, pipelineId, stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_succession" };
    recordLessonRequest({ ...source, at: at() });
    roleMemoryCollection()!.boundedPatch(2, tx => {
      const request = tx.get(`q:${pipelineId}:build:1`);
      if (request?.kind !== "request") throw Error("request missing");
      tx.put({ ...request, ruleIds: [...ruleIds] });
    });
  }
  pass();
  persistProjectAliases([{ source: oldProject, target: PROJECT, displayName: "Succession evidence" }]);
  joinMovedScopes(at(100));
  expect(row(duplicate)).toMatchObject({ state: "merged", mergedInto: ids[0] });
  expect(row(ids[0]).state).toBe("active");
  expect(row(ids[1])).toMatchObject({ state: "archived", reason: "budget" });
  const view = projectView(PROJECT).scopes.find(row => row.scope === scope)!;
  expect(view.active.find(row => row.id === ids[0])?.tasks).toBe(2);
});


function keyedOperation(p: CuratorPass, key = "editorial-request", digest = "a".repeat(64)) {
  const owned = patchPass(p.id, { conversationId: "conversation_curator-fixture" })!;
  return { owned, operation: { pass: owned.id, conversationId: owned.conversationId!, project: owned.project,
    requestId: key, digest, assertCurrent: () => {} } };
}

test("keyed apply returns its historical revisions after later writes and Undo without effects", async () => {
  const { readCurationOperation, curationOperationResult } = await import("./apply");
  const scope = roleScope(PROJECT, "builder"), id = fixture(scope, { id: "r_keyed-source" });
  const { owned, operation } = keyedOperation(pass());
  const plan = input({ [scope]: [id] }, { rewrite: [{ id, rule: "Verify the current owner before every stored guidance edit.", note: "Keep the ownership check at the edit boundary." }] });
  const first = applyCuration(owned, plan, at(1), { operation });
  expect(first).toMatchObject({ disposition: "committed", revisions: [{ scope, input: 1, result: 2 }], counts: { calls: 1, rewritten: 1 } });
  expect(curationOperationResult(readCurationOperation(operation)!)).toEqual(first);
  const before = roleMemoryCollection()!.snapshot();
  expect(applyCuration(owned, plan, at(2), { operation })).toEqual(first);
  expect(roleMemoryCollection()!.snapshot()).toEqual(before);
  applyCuration(owned, input({ [scope]: [id] }, { rewrite: [{ id, rule: "Recheck the target scope before committing any stored guidance edit.", note: "Retain the later writer's scope check." }] }), at(3));
  expect(() => applyCuration(owned, plan, at(4), { operation: { ...operation, requestId: "unrelated-stale" } })).toThrow(/now revision/);
  expect(applyCuration(owned, plan, at(4), { operation })).toEqual(first);
  patchPass(owned.id, { state: "succeeded", endedAt: at(5) });
  revertCuratorPass(owned.id, at(6));
  const undone = roleMemoryCollection()!.snapshot();
  // The trusted history reader can observe the saved disposition; ended-pass
  // admission stays closed and never re-enters the editorial apply path.
  expect(curationOperationResult(readCurationOperation(operation)!)).toEqual(first);
  expect(() => applyCuration(owned, plan, at(7), { operation })).toThrow(/pass has ended/);
  expect(roleMemoryCollection()!.snapshot()).toEqual(undone);
});

test.each(["role_memory", "role_memory_curation"])("%s write failure rolls editorial rows and witness back together", async collection => {
  const { readCurationOperation } = await import("./apply");
  const scope = roleScope(PROJECT, "builder"), id = fixture(scope, { id: "r_rollback-source" });
  const { owned, operation } = keyedOperation(pass());
  const plan = input({ [scope]: [id] }, { rewrite: [{ id, rule: "Check current scope ownership before committing stored guidance.", note: "Retain this scope check before writes." }] });
  const held = roleMemoryCollection()!, before = held.snapshot();
  const db = new Database(path.join(dir, "state.sqlite"));
  try {
    db.exec(`CREATE TRIGGER refuse_editorial BEFORE INSERT ON state_rows WHEN NEW.collection='${collection}' BEGIN SELECT RAISE(ABORT, 'fixture transaction refusal'); END`);
    expect(() => applyCuration(owned, plan, at(1), { operation })).toThrow(/fixture transaction refusal/);
    expect(held.snapshot()).toEqual(before);
    expect(readCurationOperation(operation)).toBeNull();
    db.exec("DROP TRIGGER refuse_editorial");
    expect(applyCuration(owned, plan, at(2), { operation })).toMatchObject({ disposition: "committed", counts: { calls: 1 } });
    expect(readPass(owned.id)!.counts.calls).toBe(1);
  } finally { db.close(); }
});

test("keyed acknowledgement bound is checked before every collection effect", async () => {
  const hugeScope = `project:${"x".repeat(140_000)}`;
  fixture();
  const { owned, operation } = keyedOperation(pass());
  const { curationCollection } = await import("./store");
  const withScope = { ...owned, scopes: [...owned.scopes, hugeScope] };
  curationCollection()!.boundedPatch(2, tx => tx.put(withScope));
  const held = roleMemoryCollection(true)!, before = held.snapshot();
  expect(() => applyCuration(withScope, { scopes: [{ scope: hugeScope, revision: 0, order: [] }] }, at(1), { operation })).toThrow(/bound/);
  expect(held.snapshot()).toEqual(before);
});

test.each(["a", "ї", "😀"])("rendered %s code points accept the exact scope bound and refuse overflow", char => {
  const scope = roleScope(PROJECT, "builder"), id = "r_boundary";
  // One rendered line includes bullet, brackets, identifier and spacing.
  const overhead = Array.from(`- [${id}] `).length;
  fixture(scope, { id, rule: char.repeat(ROLE_MEMORY_BOUND - overhead) });
  const p = pass();
  expect(scopeChars([row(id)])).toBe(ROLE_MEMORY_BOUND);
  expect(applyCuration(p, input({ [scope]: [id] }), at(1)).counts.calls).toBe(1);
  roleMemoryCollection()!.boundedPatch(2, tx => tx.put({ ...row(id), rule: row(id).rule + char }));
  expect(scopeChars([row(id)])).toBe(ROLE_MEMORY_BOUND + 1);
  expect(() => applyCuration(p, input({ [scope]: [id] }), at(2))).toThrow(/bound/);
});

test("an apply decodes the scopes it names and no other scope of the pass", () => {
  const named = roleScope(PROJECT, "builder"), others = [roleScope(PROJECT, "reviewer"), roleScope(PROJECT, "architect"), projectScope(PROJECT)];
  const one = fixture(named);
  for (const scope of others) fixture(scope);
  const p = pass();
  for (const scope of others) expect(p.scopes.map(canonicalScope)).toContain(scope);
  // An earlier call of this pass wrote to another scope; the next call still orders itself after it.
  const moved = fixture(others[0]);
  applyCuration(p, input({ [others[0]]: [] }, { archive: [
    { id: (roleMemoryCollection()!.get(`s:${others[0]}`) as { active: string[] }).active[0], reason: "stale", note: "The first command was replaced." },
    { id: moved, reason: "stale", note: "The second command was replaced." }] }), at(5_000));
  const decoded: string[] = [];
  const get = spyOn(SqliteStateCollection.prototype, "get");
  try {
    applyCuration(p, input({ [named]: [one] }), at(100));
  } finally {
    for (const [key] of get.mock.calls) if (typeof key === "string" && key.startsWith("s:")) decoded.push(key.slice(2));
    get.mockRestore();
  }
  expect(decoded).toContain(named);
  for (const scope of others) expect(decoded).not.toContain(scope);
  const entry = (roleMemoryCollection()!.get(`s:${named}`) as { history: { at: string; pass?: string }[] }).history.at(-1)!;
  expect(entry.pass).toBe(p.id);
  expect(Date.parse(entry.at)).toBeGreaterThan(Date.parse(at(5_000)));
});

test("an apply orders itself after an earlier call committed while a cooperative view read is suspended", async () => {
  const named = roleScope(PROJECT, "builder"), other = roleScope(PROJECT, "reviewer"), long = roleScope(PROJECT, "architect");
  const one = fixture(named), stale = fixture(other);
  fixture(long);
  roleMemoryCollection()!.boundedPatch(2, tx => {
    const row = tx.get(`s:${long}`) as RoleMemoryScopeRow;
    tx.put({ ...row, history: Array.from({ length: 60 }, (_, index) => ({ revision: index + 1, at: at(index), by: "agent" as const, added: [], merged: [], archived: [] })) });
  });
  const p = pass();
  // The view read yields with its history cursor open on the shared view connection.
  const view = projectViewRowsCooperatively(PROJECT);
  applyCuration(p, input({ [other]: [] }, { archive: [{ id: stale, reason: "stale", note: "The command was replaced." }] }), at(5_000));
  applyCuration(p, input({ [named]: [one] }), at(100));
  await view;
  const entry = (roleMemoryCollection()!.get(`s:${named}`) as { history: { at: string; pass?: string }[] }).history.at(-1)!;
  expect(entry.pass).toBe(p.id);
  expect(Date.parse(entry.at)).toBeGreaterThan(Date.parse(at(5_000)));
});

test("the turn deadline releases the claim and resumes only unfinished or revised scopes after restart", async () => {
  const { settle } = await import("./admission");
  const { CURATION_TURN_LIMIT_MS } = await import("../roleTypes");
  const a = roleScope(PROJECT, "builder"), b = projectScope(PROJECT);
  const first = fixture(a, { id: "r_first" }), second = fixture(b, { id: "r_second" });
  fixture("machine", { id: "r_pending" });
  const held = pass();
  const partition = input({ [a]: [first], [b]: [second] });
  applyCuration(held, partition, at(1));
  refusal(held, partition, "CURATE_STALE");
  const now = NOW + CURATION_TURN_LIMIT_MS;
  const ports = { sources: { ...defaultSeatTickSources(), now: () => now }, archive: () => {} };
  expect(settle(held, ports, "timed-out")).toContain("partial, resumable");
  expect(machinePassAuthority()).toBeNull();
  expect(readPass(held.id)).toMatchObject({ state: "partial", partialReason: "timed-out", failure: null,
    checkpoint: { [a]: 2, [b]: 2 }, counts: { calls: 1 } });
  expect(settle(held, ports, null)).toBeNull();
  refusal(held, input({ [a]: [first] }), "CURATE_ENDED");
  fixture(b, { id: "r_later" });
  const child = Bun.spawn([process.execPath, "--eval", `
    import { claimPass } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    import { readCuration } from ${JSON.stringify(path.join(import.meta.dir, "read.ts"))};
    const next = claimPass({ project: ${JSON.stringify(PROJECT)}, repoDir: null, now: ${now + CURATION_INTERVAL_MS + 1} });
    console.log(JSON.stringify(await readCuration(next)));
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assertStateChildSuccess(exit, error);
  const agenda = JSON.parse(output);
  expect(agenda.resumedFrom).toBe(held.id);
  expect(agenda.reviewScopes.sort()).toEqual([b, "machine"].sort());
  expect(agenda.scopes).toContainEqual(expect.objectContaining({ scope: a, committed: true }));
  expect(readPass(held.id)?.counts.calls).toBe(1);
});

test("a review of archived guidance creates no departure, restoration or false active-rule count", async () => {
  const scope = projectScope(PROJECT);
  const id = fixture(scope, { id: "r_old", state: "archived", reason: "budget" });
  const active = fixture(scope, { id: "r_current" });
  const held = pass();
  const decision = { id, reason: "stale" as const, note: why };
  refusal(held, input({ [scope]: [active] }, { archive: [decision] }), "CURATE_INVALID");
  refusal(held, input({ [scope]: [active] }, { reviewArchive: [{ ...decision, id: active }] }), "CURATE_PARTITION");
  refusal(held, input({ [scope]: [active] }, { reviewArchive: [decision], restore: [id] }), "CURATE_PARTITION");
  refusal(held, input({ [scope]: [active] }, { reviewArchive: [decision], rewrite: [{ id, rule: text, note: why }] }), "CURATE_PARTITION");
  const reviewed = applyCuration(held, input({ [scope]: [active] }, { reviewArchive: [decision] }), at(1));
  expect(reviewed.counts).toMatchObject({ archived: 0, restored: 0, changed: 1 });
  expect(row(id)).toMatchObject({ state: "archived", reason: "stale" });
  expect(row(id).departures).toBeUndefined();
  const scopeRow = roleMemoryCollection()!.get(`s:${scope}`);
  expect(scopeRow?.kind === "scope" && scopeRow.history.at(-1)).toMatchObject({ archived: [], restored: [] });
  ended(held);
  expect(readPass(held.id)?.state).toBe("succeeded");
  const next = pass(NOW + CURATION_INTERVAL_MS + 2000);
  const prior = row(id);
  const replay = applyCuration(next, input({ [scope]: [active] }, { archive: [decision], restore: [id] }), at(CURATION_INTERVAL_MS + 3000));
  expect(replay.counts).toMatchObject({ archived: 0, restored: 0, changed: 0 });
  expect(row(id)).toEqual(prior);
});

test("ordinary review rotates the archive window after a committed scope and never skips the active partition", async () => {
  const scope = roleScope(PROJECT, "builder");
  curationCollection(true)!.boundedPatch(1, tx => tx.put({ kind: "machine", current: null,
    budgetSweepCompletedAt: at(-1), decisionArchiveSweepCompletedAt: at(-1) }));
  const active = fixture(scope, { id: "r_window_active" });
  const archived = Array.from({ length: 40 }, (_, i) => fixture(scope, {
    id: `r_window_${i}`, state: "archived", reason: "budget", changedAt: at(-i - 1),
  }));
  const first = pass();
  const window = async (p: CuratorPass) => {
    const ids: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await readCuration(p, scope, cursor, NOW);
      if (!("rules" in page)) throw Error("expected a scope page");
      ids.push(...page.rules.map(rule => rule.id));
      if (page.reviewComplete) return ids;
      cursor = page.cursor ?? undefined;
    } while (cursor);
    throw Error("missing end of review");
  };
  expect(await window(first)).toEqual([active, ...archived.slice(0, 32)]);
  applyCuration(first, input({ [scope]: [active] }), at(10));
  ended(first);
  const next = pass(NOW + CURATION_INTERVAL_MS + 2000);
  expect(await window(next)).toEqual([active, ...archived.slice(32)]);
});

test("the one-time sweep resumes at the next archive batch and the ordinary agenda stays bounded", async () => {
  const scope = roleScope(PROJECT, "builder");
  const ids = Array.from({ length: 65 }, (_, i) => fixture(scope, { id: `r_batch_${String(i).padStart(2, "0")}`, state: "archived", reason: "budget" }));
  for (const role of ["architect", "builder", "merger", "cleaner", "orchestrator"]) fixture(roleScope(PROJECT, role), { id: `r_active_${role}` });
  const held = pass();
  expect((await readCuration(held)).reviewScopes).toHaveLength(4);
  expect(held.budgetSweepCandidates?.[scope]).toEqual(ids.slice(0, 64));
  applyCuration(held, input({ [scope]: ["r_active_builder"] }, {
    reviewArchive: ids.slice(0, 64).map(id => ({ id, reason: "stale", note: why })),
  }), at(10));
  ended(held);
  expect(readPass(held.id)).toMatchObject({ state: "partial", partialReason: "sweep-batch", counts: { archived: 0, restored: 0 } });
  const next = pass(NOW + CURATION_INTERVAL_MS + 2000);
  expect(next.budgetSweepCandidates?.[scope]).toEqual([ids[64]]);
  applyCuration(next, input({ [scope]: ["r_active_builder", ids[64]!] }, { restore: [ids[64]!] }), at(CURATION_INTERVAL_MS + 2100));
  ended(next, CURATION_INTERVAL_MS + 2200);
  expect(readPass(next.id)).toMatchObject({ state: "succeeded", counts: { restored: 1 } });
});
