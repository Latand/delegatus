import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { curationCollection, type CuratorPass } from "@/lib/memory/curation/store";
import type { ImportOccurrence } from "@/lib/memory/importTypes";
import { applyCuration } from "@/lib/memory/curation/apply";
import { claimPass, patchPass } from "@/lib/memory/curation/store";
import { ROLE_PANEL_BYTES, ROLE_PANEL_RULE_IDS, type PanelActivePage, type PanelLocatedRule, type PanelPage, type PanelRule, type PanelVersion, type RoleMemoryPanelView } from "@/lib/memory/rolePanel";
import { deleteRule, leaveLessons, projectView, recordLessonRequest, revertRule, roleMemoryCollection } from "@/lib/memory/roleStore";
import type { RoleMemoryRule, RoleMemoryScopeRow } from "@/lib/memory/roleTypes";
import * as cooperative from "@/lib/cooperative";
import * as currentDatabase from "@/lib/state/currentDatabase";
import { persistProjectAliases } from "@/lib/projects/aliases";
import { readAttribution } from "@/lib/readAttribution";
import { closeStateWriterConnections, initializeStateCollections } from "@/lib/state/sqliteStateStore";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { proxy } from "@/proxy";
import { GET, POST } from "./route";

const PROJECT = "panel-project";
const ALIAS = "panel-before-rename";
const FOREIGN = PROJECT + ":other";
const SCOPE = "role:" + PROJECT + ":builder";
const ALIAS_SCOPE = "role:" + ALIAS + ":builder";
const FOREIGN_SCOPE = "role:" + FOREIGN + ":builder";
const AT = "2026-10-07T12:00:00.000Z";
const LATER = "2026-10-07T12:01:00.000Z";
const ROLE_PANEL_SCHEMA = "SELECT name, type FROM sqlite_master WHERE name GLOB 'role_memory_panel_*'";
const id = (n: number) => "r_" + n.toString(16).padStart(16, "0");
const range = (count: number, start: number) => Array.from({ length: count }, (_, index) => start + index);
const source = { origin: "decision", project: PROJECT, roleId: null, fixRound: false, author: "typed", reviewId: "fixture-review" } as const;

let root: string;
const previous = process.env.LLV_STATE_DIR;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "role-panel-"));
  process.env.LLV_STATE_DIR = root;
});
afterEach(() => {
  closeStateWriterConnections();
  resetTeamStoreForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function rule(n: number, scope = SCOPE, extra: Partial<RoleMemoryRule> = {}): RoleMemoryRule {
  return { kind: "rule", id: id(n), scope, rule: "Review persisted rule " + n + " before reusing its wording.",
    why: "This fixture exercises the saved rule wording.", hints: [], source, state: "active", createdAt: AT, changedAt: AT, ...extra };
}

function scope(key: string, active: string[] = []): RoleMemoryScopeRow {
  return { kind: "scope", scope: key, revision: 1, active, history: [] };
}

/** A lesson request of one task that left these rules. */
function asked(taskId: string, ruleIds: string[], extra: Record<string, unknown> = {}) {
  return { kind: "request", id: "request-" + taskId, project: PROJECT, roleId: "builder", taskId, pipelineId: "lane-" + taskId,
    stageId: "build", attempt: 1, conversationId: "conversation_fixture", at: AT, ruleIds, ...extra } as never;
}

function request(project: string, panel?: string, target = "", cursor = "", cookie?: string) {
  const query = new URLSearchParams({ project });
  if (panel) query.set("panel", panel);
  if (target) query.set("target", target);
  if (cursor) query.set("cursor", cursor);
  return new NextRequest("http://localhost/api/role-memory?" + query, {
    headers: { host: "localhost", ...(cookie ? { cookie } : {}) },
  });
}
const panel = (kind: string, target = "", cursor = "", project = PROJECT) => GET(request(project, kind, target, cursor));

async function json<T>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const body = await response.text();
  return JSON.parse(body) as T;
}

async function collect<T>(read: (cursor: string) => Promise<Response>, initial = "", limit = 10) {
  const results: T[] = [];
  let cursor = initial;
  for (let i = 0; i < limit; i++) {
    const response = await read(cursor);
    expect((await response.clone().arrayBuffer()).byteLength).toBeLessThanOrEqual(ROLE_PANEL_BYTES);
    const { items, next } = await json<PanelPage<T>>(response);
    results.push(...items);
    if (next === null) return results;
    expect(next).not.toBe(cursor);
    cursor = next;
  }
  throw new Error("Continuation did not finish");
}

test("cold same-scope and alias reads perform one decode while a different project gets its own read", async () => {
  roleMemoryCollection(true)!.boundedPatch(4, tx => {
    tx.put(rule(1, SCOPE, { source: {
      origin: "import", project: PROJECT, roleId: "builder", fixRound: false,
      candidate: "fixture-candidate", engine: "claude", sha256: "a".repeat(64), importId: "fixture-import",
      occurrences: range(200, 0).map((index): ImportOccurrence => ({
        id: "occurrence-" + index, file: "fixture.md", sha256: "a".repeat(64), type: "project",
        writtenAt: AT, writer: { kind: "stage", roleId: "builder" }, project: PROJECT,
      })),
    } }));
    tx.put(rule(2, FOREIGN_SCOPE));
    tx.put({ ...scope(SCOPE, [id(1)]), history: [
      { at: AT, revision: 1, by: "agent", added: [], archived: [], merged: [], prior: [
        { id: id(1), version: null, fields: { ...rule(1), note: "Synthetic retained history. ".repeat(2000) } },
      ] },
    ] });
    tx.put(scope(FOREIGN_SCOPE, [id(2)]));
  });
  expect(persistProjectAliases([{ source: ALIAS, target: PROJECT, displayName: "Fixture" }])).toBe(true);
  readAttribution.clear();
  const same = Array.from({ length: 10 }, (_, index) =>
    index % 2 ? panel("active", SCOPE) : panel("active", ALIAS_SCOPE, "", ALIAS));
  const responses = await Promise.all([...same, panel("active", FOREIGN_SCOPE, "", FOREIGN)]);
  const bodies = await Promise.all(responses.map(response => json<PanelPage<PanelRule>>(response)));
  for (const body of bodies.slice(0, 10)) expect(body.items.map(row => row.id)).toEqual([id(1)]);
  expect(bodies[0]!.items[0]!.importSource).toEqual({
    candidate: "fixture-candidate", engine: "claude", sha256: "a".repeat(64), importId: "fixture-import", occurrenceCount: 200,
  });
  expect(bodies.at(-1)!.items.map(row => row.id)).toEqual([id(2)]);
  const reads = readAttribution.snapshot(1000).top.find(row => row.operation === "role-memory.panel" && row.reader === "memory.panel.json");
  /* A rule and the few fields its task count follows, once for each project. */
  expect(reads?.calls).toBe(4);
  expect(reads!.decodedJsonBytes).toBeLessThan(4096);
});

test("active, archived, version and pass pages traverse every retained entry across ties and byte boundaries", async () => {
  const active = range(72, 1);
  const old = range(71, 101);
  const versions = range(70, 301);
  const store = roleMemoryCollection(true)!;
  store.boundedPatch(300, tx => {
    for (const n of active.slice(1)) {
      // Escaped characters make these rows exceed the preview's byte
      // allocation before its row limit.
      tx.put(rule(n, SCOPE, { why: "\"".repeat(200), note: "\\".repeat(1200) }));
    }
    tx.put(rule(1, SCOPE, { versions: [id(999), ...versions.map(id)] }));
    for (const n of versions) tx.put(rule(n, SCOPE, { versionOf: id(1), state: "archived", reason: "rewritten" }));
    tx.put(rule(999, FOREIGN_SCOPE, { versionOf: id(2), state: "archived", reason: "rewritten" }));
    for (const n of old) tx.put(rule(n, n % 2 ? SCOPE : ALIAS_SCOPE, { state: "archived", reason: "deleted" }));
    tx.put(scope(SCOPE, active.map(id)));
    tx.put(scope(ALIAS_SCOPE));
  });
  expect(persistProjectAliases([{ source: ALIAS, target: PROJECT, displayName: "Fixture" }])).toBe(true);
  const passIds = range(105, 1).map(n => "curate_" + n.toString(16).padStart(24, "0"));
  curationCollection(true)!.boundedPatch(110, tx => {
    for (const [index, id] of passIds.entries()) {
      const pass: CuratorPass = {
        kind: "pass", project: index % 2 ? ALIAS : PROJECT, id, state: "succeeded", claimedAt: AT, endedAt: LATER, failure: null,
        counts: { calls: 1, changed: 0, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 },
        repoDir: null, scopes: [SCOPE], clientAttemptId: "fixture", conversationId: null, launchId: null, transcriptPath: null, launchedAt: null,
      };
      tx.put(pass);
    }
  });

  const overview = await json<RoleMemoryPanelView>(await panel("overview"));
  const builder = overview.scopes.find(row => row.scope === SCOPE)!;
  expect(builder).toMatchObject({ activeCount: active.length, leftCount: old.length });
  const first = await json<PanelActivePage>(await panel("active", SCOPE));
  expect([first.count, first.revision, typeof first.next, typeof first.chars]).toEqual([active.length, 1, "string", "number"]);
  const remainder = await collect<PanelRule>(cursor => panel("active", SCOPE, cursor), first.next!);
  expect([...first.items, ...remainder].map(row => row.id)).toEqual(active.map(id).reverse());
  expect((await json<PanelActivePage>(await panel("active", SCOPE, first.next!))).chars).toBeUndefined();
  const left = await collect<PanelRule>(cursor => panel("left", ALIAS_SCOPE, cursor));
  expect(left.map(row => row.id)).toEqual(old.map(id).reverse());
  const held = await collect<PanelVersion>(cursor => panel("versions", id(1), cursor));
  expect(held.map(row => row.id)).toEqual(versions.map(id).reverse());
  expect(held[0]?.decisionAuthor).toBe("typed");
  const remainingPasses = await collect<{ id: string }>(cursor => panel("passes", "", cursor), overview.curation.next!);
  expect([...overview.curation.passes, ...remainingPasses].map(pass => pass.id)).toEqual(passIds.reverse());
  expect(overview.curation.passes[0]).toMatchObject({ counts: { calls: 1, changed: 0 }, skippedCount: 0 });
  expect((await panel("left", SCOPE, first.next!)).status).toBe(400);
  expect((await panel("active", FOREIGN_SCOPE, first.next!, FOREIGN)).status).toBe(400);
  store.boundedPatch(1, tx => tx.put({ ...scope(SCOPE, active.slice(1).map(id)), revision: 2 }));
  expect((await panel("active", SCOPE, first.next!)).status).toBe(400);
  const updated = await collect<PanelRule>(cursor => panel("active", SCOPE, cursor));
  expect(updated.map(row => row.id)).toEqual(active.slice(1).map(id).reverse());
});

test("role scope pages keep the local and cross-project roles together across exact project prefixes", async () => {
  const roles = range(133, 0).map(num => "role-" + String(num).padStart(3, "0"));
  roleMemoryCollection(true)!.boundedPatch(420, tx => {
    for (const role of roles) {
      tx.put(scope("role:" + PROJECT + ":" + role));
      tx.put(scope("role:*:" + role));
      tx.put(scope("role:" + FOREIGN + ":" + role));
    }
  });
  const first = await json<RoleMemoryPanelView>(await panel("overview"));
  expect(first.scopeNext).toBeString();
  const second = await json<RoleMemoryPanelView>(await panel("overview", "", first.scopeNext!));
  expect(second.scopeNext).toBeNull();
  const roleScopes = [...first.scopes, ...second.scopes].filter(row => row.kind === "role");
  expect(roleScopes.map(row => row.scope)).toEqual(roles.flatMap(role => ["role:" + PROJECT + ":" + role, "role:*:" + role]));
});

test("existing reads and operator writes preserve history, and a queued page sees the committed write", async () => {
  const store = roleMemoryCollection(true)!;
  store.boundedPatch(2, tx => {
    tx.put(rule(1));
    tx.put(scope(SCOPE, [id(1)]));
  });
  expect((await json<PanelPage<PanelRule>>(await panel("active", SCOPE))).items.map(row => row.id)).toEqual([id(1)]);
  const dispatch = (action: string, headers: Record<string, string>) => POST(new NextRequest("http://localhost/api/role-memory", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers },
    body: JSON.stringify({ project: PROJECT, ruleId: id(1), action }),
  }));
  expect((await dispatch("delete", { origin: "http://localhost" })).status).toBe(403);
  const cookie = "llv_operator=" + soloBrowserSession();
  expect((await dispatch("delete", { cookie, origin: "https://example.invalid" })).status).toBe(403);
  const removed = await json<{ rule: { id: string; state: string } }>(await dispatch("delete", { cookie, origin: "http://localhost" }));
  expect(removed).toEqual({ rule: { id: id(1), state: "archived", changedAt: expect.any(String) } } as never);
  const left = await json<PanelPage<PanelRule>>(await panel("left", SCOPE));
  expect(left.items.map(row => row.id)).toEqual([id(1)]);

  const queued = panel("active", SCOPE);
  const peer = new Database(path.join(root, "state.sqlite"));
  // Another process can commit between admission and the snapshot.
  try {
    peer.transaction(() => {
      const replace = peer.query("UPDATE state_rows SET value_json=?, row_revision=row_revision+1 WHERE collection='role_memory' AND row_key=?");
      replace.run(JSON.stringify(rule(1, SCOPE, { changedAt: LATER })), "r:" + id(1));
      replace.run(JSON.stringify({ ...scope(SCOPE, [id(1)]), revision: 3 }), "s:" + SCOPE);
      peer.exec("UPDATE state_collections SET revision=revision+1 WHERE collection='role_memory'");
    })();
  } finally {
    peer.close(false);
  }
  const fresh = await json<PanelPage<PanelRule>>(await panel("active", SCOPE));
  expect(fresh.items.map(row => row.changedAt)).toEqual([LATER]);
  expect(await json<PanelPage<PanelRule>>(await queued)).toEqual(fresh);

  /* The whole-project answer is gone: every read names one bounded page. */
  expect((await GET(request(PROJECT))).status).toBe(400);
  expect((await panel("rule", id(1), "", FOREIGN)).status).toBe(200);
  expect((await json<PanelPage<unknown>>(await panel("rule", id(1), "", FOREIGN))).items).toEqual([]);
  expect((await json<PanelPage<unknown>>(await panel("versions", id(1), "", FOREIGN))).items).toEqual([]);
  expect((await panel("active", SCOPE, "", FOREIGN)).status).toBe(400);
  expect((await panel("left", SCOPE, "", FOREIGN)).status).toBe(400);
  expect((await panel("active", SCOPE, "invalid_cursor")).status).toBe(400);
});

test("a cold schema upgrade backfills existing rows and a refused read clears the shared entry", async () => {
  roleMemoryCollection(true)!.boundedPatch(4, tx => {
    tx.put(rule(1));
    tx.put(scope(SCOPE, [id(1)]));
  });
  for (const taskId of ["first", "second"]) roleMemoryCollection()!.boundedPatch(1, tx => tx.put(asked(taskId, [id(1)])));
  const file = path.join(root, "state.sqlite");
  closeStateWriterConnections();
  using peer = new Database(file);
  const objects = peer.query<{ name: string; type: string }, []>(ROLE_PANEL_SCHEMA).all();
  for (const { name, type } of objects.filter(row => row.type !== "table")) peer.exec("DROP " + type + " " + name);
  for (const { name } of objects.filter(row => row.type === "table")) peer.exec("DROP TABLE " + name);

  const refused = await Promise.all([panel("active", SCOPE), panel("active", SCOPE)]);
  expect(refused.map(response => response.status)).toEqual([503, 503]);
  initializeStateCollections(file, []);
  expect((await json<PanelPage<PanelRule>>(await panel("active", SCOPE))).items).toEqual([expect.objectContaining({ id: id(1), tasks: 2 })]);

  // A writer using REPLACE may leave recursive triggers disabled.
  peer.exec("PRAGMA recursive_triggers=OFF");
  peer.query(`INSERT OR REPLACE INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
    VALUES ('role_memory',?,?,1,2,0)`).run("s:" + SCOPE, JSON.stringify(scope(SCOPE)));
  expect((await json<PanelPage<PanelRule>>(await panel("active", SCOPE))).items).toEqual([]);
  peer.query("DELETE FROM state_rows WHERE collection='role_memory' AND row_key=?").run("s:" + SCOPE);
  const overview = await json<RoleMemoryPanelView>(await panel("overview"));
  expect(overview.scopes.some(row => row.scope === SCOPE)).toBe(false);
});

test("the existing request perimeter denies unprivileged team sessions for every read shape", () => {
  const store = teamStore();
  const session = (role: "member" | "owner") => {
    const member = "fixture-" + role;
    store.insertMember({ id: member, name: member, role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null });
    return MEMBER_COOKIE + "=" + mintSession(store, member, "claim", { surface: "desktop", browser: "chrome" }, Date.now()).value;
  };
  const owner = session("owner");
  const member = session("member");
  for (const shape of ["overview", "rule", "schedule"]) {
    expect(proxy(request(PROJECT, shape, id(1), "", member)).status).toBe(403);
    expect(proxy(request(PROJECT, shape, id(1), "", owner)).headers.get("x-middleware-next")).toBe("1");
  }
});

/* The full project view is the reference: whatever a page draws from history
   has to equal it, over merges, splits, rewrites, repeats, returns and undone passes. */
test("bounded pages report the same tasks, curation marks, texts, sizes and counterparts as the full view", async () => {
  const project = "panel-lineage";
  let turn = 0;
  const leave = (rule: string, extra: { taskId?: string; rewrite?: string } = {}) => {
    const from = { project, pipelineId: "lane-" + ++turn, stageId: "build", attempt: 1, roleId: "builder", fixRound: false,
      conversationId: "conversation_" + turn, ...(extra.taskId ? { taskId: extra.taskId } : {}) };
    recordLessonRequest({ ...from, at: new Date(Date.UTC(2026, 9, 11, 0, turn)).toISOString() });
    const why = "An earlier change was accepted without this observation.";
    return leaveLessons({ request: from, source: from, none: null, lessons: extra.rewrite ? [] : [{ scope: "role", rule, why }],
      ...(extra.rewrite ? { rewrite: { id: extra.rewrite, rule, why } } : {}) }).left[0]!;
  };
  const one = leave("Open the recorded sample before comparing its totals.", { taskId: "task-a" });
  const two = leave("Read the saved receipt before replaying an acknowledgement.", { taskId: "task-b" });
  const three = leave("Name the measured revision beside every reported duration.", { taskId: "task-c" });
  const four = leave("Close the temporary browser when the last frame is written.", { taskId: "task-d" });
  const five = leave("Check the calendar zone before grouping events by day.");
  leave("Open the recorded sample before comparing its totals.", { taskId: "task-e" });
  leave("Read the saved receipt and its owner before replaying an acknowledgement.", { taskId: "task-f", rewrite: two.id });
  const compare = async () => {
    const full = projectView(project);
    const overview = await json<RoleMemoryPanelView>(await panel("overview", "", "", project));
    for (const level of full.scopes.filter(level => level.kind !== "swarm")) {
      const header = overview.scopes.find(row => row.scope === level.scope)!;
      expect(header).toMatchObject({ activeCount: level.active.length, leftCount: level.left.length, revision: level.revision, bound: level.bound });
      const page = await json<PanelActivePage>(await panel("active", level.scope, "", project));
      const left = await json<PanelPage<PanelRule>>(await panel("left", level.scope, "", project));
      expect(page.chars).toBe(level.chars);
      const drawn = (row: PanelRule) => [row.id, row.rule, row.tasks, row.awaitingCuration, row.versionCount, row.mergedCount];
      expect(page.items.map(drawn)).toEqual([...level.active].reverse().map(row =>
        [row.id, row.rule, row.tasks, row.awaitingCuration, row.versions?.length ?? 0, row.mergedFrom?.length ?? 0]));
      expect(left.items.map(row => row.id).sort()).toEqual(level.left.map(row => row.id).sort());
      for (const row of left.items) {
        const other = level.left.find(held => held.id === row.id)!, kept = other.against ?? other.mergedInto;
        const active = full.scopes.flatMap(held => held.active).find(held => held.id === kept);
        expect(row.counterpart).toEqual(active && { id: active.id, rule: active.rule });
      }
      for (const row of level.active.filter(row => row.versions?.length)) {
        const texts = await collect<PanelVersion>(cursor => panel("versions", row.id, cursor, project));
        expect(texts.map(text => text.id).sort()).toEqual(row.versions!.map(text => text.id).sort());
      }
    }
    return full.scopes.find(level => level.scope === one.scope)!;
  };
  const before = await compare();
  expect(before.active.find(row => row.id === one.id)!.tasks).toBe(2);
  const pass = claimPass({ project, repoDir: root, now: Date.now() })!;
  const note = "Both observations need the same evidence.";
  applyCuration(pass, {
    scopes: [{ scope: before.scope, revision: before.revision, order: [one.id, three.id, `split:${three.id}:1`, five.id] }],
    merge: [{ into: one.id, from: [two.id], rule: "Open the recorded sample and its receipt before comparing or replaying.", note }],
    split: [{ id: three.id, note, parts: [{ to: before.scope, rule: "Name the measured revision beside a duration." }, { to: before.scope, rule: "Name the measured machine beside a duration." }] }],
    archive: [{ id: four.id, reason: "duplicate", against: one.id, note }],
  });
  patchPass(pass.id, { state: "succeeded", endedAt: new Date().toISOString() });
  const curated = await compare();
  expect(curated.active.find(row => row.id === one.id)!.tasks).toBe(4);
  /* A return to an earlier text no longer lists the text now in force. */
  revertRule(curated.active.find(row => row.id === one.id)!.versions![0]!.id);
  deleteRule(five.id);
  leave("Check the calendar zone before grouping events by day.", { taskId: "task-g" });
  await compare();
});

test("a rule is found by its id at every level, active or removed, and a request that changes moves its task", async () => {
  const store = roleMemoryCollection(true)!;
  store.boundedPatch(8, tx => {
    tx.put(rule(1)); tx.put(rule(2, "machine")); tx.put(rule(5, FOREIGN_SCOPE));
    tx.put(rule(3, SCOPE, { state: "archived", reason: "duplicate", against: id(1) }));
    tx.put(scope(SCOPE, [id(1)])); tx.put(scope("machine", [id(2)])); tx.put(scope(FOREIGN_SCOPE, [id(5)]));
  });
  const located = async (...rules: number[]) => (await json<PanelPage<PanelLocatedRule>>(await panel("rule", rules.map(id).join(",")))).items;
  const found = await located(3, 5, 2, 1, 4);
  expect(found.map(({ scope, rule }) => [scope, rule.id, rule.state])).toEqual([[SCOPE, id(3), "archived"], ["machine", id(2), "active"], [SCOPE, id(1), "active"]]);
  expect(found[0]!.rule.counterpart).toEqual({ id: id(1), rule: rule(1).rule });
  const tasks = async () => (await located(1, 2)).map(({ rule }) => rule.tasks);
  expect(await tasks()).toEqual([0, 0]);
  store.boundedPatch(1, tx => tx.put(asked("first", [id(1)], { rewrote: id(2) })));
  expect(await tasks()).toEqual([1, 1]);
  store.boundedPatch(1, tx => tx.put(asked("first", [id(2)])));
  expect(await tasks()).toEqual([0, 1]);
  expect((await panel("rule", range(ROLE_PANEL_RULE_IDS + 1, 1).map(id).join(","))).status).toBe(400);
  expect((await panel("rule", id(1) + ",")).status).toBe(400);
});

test("the next pass has its own read, which takes no target or cursor", async () => {
  roleMemoryCollection(true)!.boundedPatch(2, tx => { tx.put(rule(1)); tx.put(scope(SCOPE, [id(1)])); });
  const answer = await json<{ nextAt: string | null }>(await panel("schedule"));
  expect(Object.keys(answer)).toEqual(["nextAt"]);
  expect((await panel("schedule", SCOPE)).status).toBe(400);
  expect((await panel("schedule", "", "abc")).status).toBe(400);
});

/** One level with a history long enough that the schedule read has to yield. */
function longHistory() {
  const memory = roleMemoryCollection(true)!;
  memory.boundedPatch(2, tx => {
    tx.put(rule(1));
    tx.put({ ...scope(SCOPE, [id(1)]), revision: 1024,
      history: range(1024, 1).map(revision => ({ revision, at: AT, by: "agent" as const, added: [id(1)], merged: [], archived: [] })) });
  });
  return memory;
}
const reasonOf = async (response: Response) => [response.status, (await response.json() as { reason?: string }).reason];

test("the next pass is read while the loop is held between slices and every turn writes a rule", async () => {
  const memory = longHistory();
  let now = 0, turns = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const original = cooperative.yieldToRuntime;
  /* Other work holds each turn for two seconds, and an agent leaves a rule in it. */
  const busy = spyOn(cooperative, "yieldToRuntime").mockImplementation(async () => {
    await original(); turns++; now += 2_000;
    memory.boundedPatch(2, tx => {
      const row = tx.get("s:" + SCOPE) as RoleMemoryScopeRow;
      tx.put({ ...row, revision: row.revision + 1, history: [...row.history, { revision: row.revision + 1, at: AT, by: "agent", added: [id(1)], merged: [], archived: [] }] });
    });
  });
  try { expect((await json<{ nextAt: string | null }>(await panel("schedule"))).nextAt).toMatch(/^\d{4}-.*Z$/); }
  finally { busy.mockRestore(); clock.mockRestore(); }
  expect(now).toBeGreaterThan(5_000);
  // One pass over the rows: a turn per slice, no start over.
  expect(turns).toBeLessThan(15);
  // The read left no snapshot open behind it.
  const db = new Database(path.join(root, "state.sqlite"));
  try { expect(db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0); } finally { db.close(); }
});

test("a next-pass read that cannot finish ends and says why", async () => {
  longHistory();
  let now = 0;
  const original = cooperative.yieldToRuntime;
  /* Turns that never come soon enough stop it below the window's own minute. */
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const held = spyOn(cooperative, "yieldToRuntime").mockImplementation(async () => { await original(); now += 46_000; });
  try {
    expect(await reasonOf(await panel("schedule"))).toEqual([503, "curation status read timed out"]);
    expect(now).toBe(46_000);
    held.mockRestore();
    /* Its own work stays bounded by five seconds. */
    now = 0; clock.mockImplementation(() => now += 100);
    expect(await reasonOf(await panel("schedule"))).toEqual([503, "curation status read timed out"]);
  } finally { held.mockRestore(); clock.mockRestore(); }
  expect(now).toBeLessThan(45_000);
  expect((await panel("schedule")).status).toBe(200);
});

test("a loop held past five seconds as the pages are asked for cancels none of them", async () => {
  longHistory();
  /* The same race at a hundredth of its length: the read's limit and the loop's next turn fall due together. */
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const limits = spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms / 100));
  try {
    for (const [kind, target] of [["overview", ""], ["active", SCOPE], ["left", SCOPE], ["passes", ""], ["rule", id(1)], ["versions", id(1)]] as const) for (let round = 0; round < 3; round++) {
      const answer = panel(kind, target);
      for (const until = performance.now() + 62; performance.now() < until;) { /* the loop, held */ }
      expect([kind, (await answer).status]).toEqual([kind, 200]);
    }
  } finally { limits.mockRestore(); }
});

/** Three levels whose histories make each a read of several slices, with every
 * connection this process opens to them counted. The caches and the long-lived
 * readers are warm, so each later `change` costs one history read per level. */
async function scheduleReads() {
  const LEVELS = ["builder", "reviewer", "merger"].map(role => "role:" + PROJECT + ":" + role);
  const memory = roleMemoryCollection(true)!;
  let revision = 1024;
  const change = () => {
    revision++;
    memory.boundedPatch(6, tx => {
      LEVELS.forEach((key, index) => {
        tx.put(rule(index + 1, key));
        tx.put({ ...scope(key, [id(index + 1)]), revision,
          history: range(revision, 1).map(revision => ({ revision, at: AT, by: "agent" as const, added: [id(index + 1)], merged: [], archived: [] })) });
      });
    });
  };
  change();
  expect(persistProjectAliases([{ source: ALIAS, target: PROJECT, displayName: "Fixture" }])).toBe(true);
  await json(await panel("schedule"));
  const opened = { total: 0, open: 0 };
  const original = currentDatabase.openCurrentDatabase;
  const connections = spyOn(currentDatabase, "openCurrentDatabase").mockImplementation(((file: string, open: () => Database, options?: object) => original(file, () => {
    const db = open(), close = db.close.bind(db);
    opened.total++; opened.open++;
    db.close = (...args) => { opened.open--; db.close = close; close(...args); };
    return db;
  }, options)) as typeof original);
  const pending = (globalThis as typeof globalThis & { __llvCurationNextReads: Map<string, unknown> }).__llvCurationNextReads;
  const ask = (signal?: AbortSignal, project = PROJECT) => GET(new NextRequest(request(project, "schedule"), { signal }));
  return { levels: LEVELS.length, change, opened, pending, ask, restore: () => connections.mockRestore() };
}
/** Lets the pending reads take turns until one holds a history connection. */
async function untilReading(opened: { open: number }) {
  for (let turn = 0; turn < 1_000 && !opened.open; turn++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(opened.open).toBe(1);
}

test("simultaneous next-pass requests of one project, by any alias, share one read", async () => {
  const { levels, change, opened, pending, ask, restore } = await scheduleReads();
  try {
    change();
    await json(await ask());
    expect(opened).toEqual({ total: levels, open: 0 });
    change();
    opened.total = 0;
    const answers = range(8, 0).map(index => ask(undefined, index === 3 ? ALIAS : PROJECT));
    expect(pending.size).toBe(1);
    const bodies = await Promise.all(answers.map(async answer => json<{ nextAt: string | null }>(await answer)));
    expect(bodies[0]!.nextAt).toMatch(/^\d{4}-.*Z$/);
    expect(new Set(bodies.map(body => body.nextAt)).size).toBe(1);
    expect(opened).toEqual({ total: levels, open: 0 });
    expect(pending.size).toBe(0);
  } finally { restore(); }
});

test("a next-pass request that leaves, the first one included, leaves the others their answer", async () => {
  const { levels, change, opened, pending, ask, restore } = await scheduleReads();
  try {
    change();
    const leaving = [new AbortController(), new AbortController()];
    const answers = [ask(leaving[0]!.signal), ask(), ask(leaving[1]!.signal), ask(undefined, ALIAS)];
    await untilReading(opened);
    leaving[0]!.abort(new Error("the first window closed"));
    leaving[1]!.abort(new Error("another window closed"));
    expect(await reasonOf(await answers[0]!)).toEqual([503, "the first window closed"]);
    expect(await reasonOf(await answers[2]!)).toEqual([503, "another window closed"]);
    expect(pending.size).toBe(1);
    await json(await answers[1]!);
    await json(await answers[3]!);
    expect(opened).toEqual({ total: levels, open: 0 });
    expect(pending.size).toBe(0);
  } finally { restore(); }
});

test("a next-pass read stops with its last request, and the next request starts a new one", async () => {
  const { levels, change, opened, pending, ask, restore } = await scheduleReads();
  try {
    change();
    const windows = range(3, 0).map(() => new AbortController());
    const answers = windows.map(window => ask(window.signal));
    await untilReading(opened);
    const stopped = [...pending.values()][0];
    for (const window of windows) window.abort(new Error("closed"));
    // Gone at once: a request made in this same turn cannot join the stopped read.
    expect(pending.size).toBe(0);
    const next = ask();
    expect(pending.size).toBe(1);
    expect([...pending.values()][0]).not.toBe(stopped);
    for (const answer of answers) expect(await reasonOf(await answer)).toEqual([503, "closed"]);
    await json(await next);
    expect(opened.open).toBe(0);
    expect(pending.size).toBe(0);
    /* With nobody else asking, the read ends before it reaches the other levels. */
    change();
    opened.total = 0;
    const last = new AbortController(), answer = ask(last.signal);
    await untilReading(opened);
    last.abort(new Error("closed"));
    expect((await answer).status).toBe(503);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setTimeout(resolve, 0));
    expect(opened).toEqual({ total: 1, open: 0 });
    expect(levels).toBeGreaterThan(1);
    /* One that had left before it asked starts nothing. */
    expect((await ask(AbortSignal.abort(new Error("closed")))).status).toBe(503);
    expect(pending.size).toBe(0);
    await json(await ask());
  } finally { restore(); }
});

test("a finished or failed next-pass read is not answered from again", async () => {
  const { levels, change, opened, pending, ask, restore } = await scheduleReads();
  try {
    change();
    await json(await ask());
    change();
    opened.total = 0;
    await json(await ask());
    expect(opened).toEqual({ total: levels, open: 0 });
    change();
    const failing = spyOn(cooperative, "yieldToRuntime").mockRejectedValue(new Error("history read failed"));
    try {
      for (const answer of await Promise.all([ask(), ask(undefined, ALIAS)])) expect(await reasonOf(answer)).toEqual([503, "history read failed"]);
    } finally { failing.mockRestore(); }
    expect(opened.open).toBe(0);
    expect(pending.size).toBe(0);
    await json(await ask());
  } finally { restore(); }
});

test("pending next-pass reads are capped across projects", async () => {
  const { change, pending, ask, restore } = await scheduleReads();
  try {
    change();
    /* Turns wait until every request is in. */
    const original = cooperative.yieldToRuntime;
    const gate = Promise.withResolvers<void>();
    const held = spyOn(cooperative, "yieldToRuntime").mockImplementation(async signal => { await gate.promise; await original(signal); });
    try {
      const window = new AbortController();
      const answer = ask(window.signal);
      for (const index of range(31, 0)) pending.set("other-project-" + index, {});
      expect(await reasonOf(await ask(undefined, FOREIGN))).toEqual([503, "too many curation status reads are pending"]);
      const joined = ask(undefined, ALIAS);
      gate.resolve();
      expect((await answer).status).toBe(200);
      expect((await joined).status).toBe(200);
    } finally { held.mockRestore(); for (const index of range(31, 0)) pending.delete("other-project-" + index); }
    expect(pending.size).toBe(0);
    await json(await ask(undefined, FOREIGN));
  } finally { restore(); }
});
