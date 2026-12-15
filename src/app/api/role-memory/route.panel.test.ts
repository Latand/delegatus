import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { curationCollection, type CuratorPass } from "@/lib/memory/curation/store";
import type { ImportOccurrence } from "@/lib/memory/importTypes";
import { ROLE_PANEL_BYTES, type PanelPage, type PanelRule, type RoleMemoryPanelView } from "@/lib/memory/rolePanel";
import { roleMemoryCollection } from "@/lib/memory/roleStore";
import type { RoleMemoryProjectView, RoleMemoryRule, RoleMemoryScopeRow } from "@/lib/memory/roleTypes";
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
  expect(reads?.calls).toBe(2);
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
  expect(builder.activeCount).toBe(active.length);
  expect(builder.activeNext).toBeString();
  expect(builder.hasLeft).toBe(true);
  const remainder = await collect<PanelRule>(cursor => panel("active", SCOPE, cursor), builder.activeNext!);
  expect([...builder.active, ...remainder].map(row => row.id)).toEqual(active.map(id).reverse());
  const left = await collect<PanelRule>(cursor => panel("left", ALIAS_SCOPE, cursor));
  expect(left.map(row => row.id)).toEqual(old.map(id).reverse());
  const held = await collect<NonNullable<PanelRule["versions"]>[number]>(cursor => panel("versions", id(1), cursor));
  expect(held.map(row => row.id)).toEqual(versions.map(id).reverse());
  expect(held[0]?.decisionAuthor).toBe("typed");
  const remainingPasses = await collect<{ id: string }>(cursor => panel("passes", "", cursor), overview.curation.next!);
  expect([...overview.curation.passes, ...remainingPasses].map(pass => pass.id)).toEqual(passIds.reverse());
  expect(overview.curation.passes[0]).toMatchObject({ counts: { calls: 1, changed: 0 }, skippedCount: 0 });
  expect((await panel("left", SCOPE, builder.activeNext!)).status).toBe(400);
  expect((await panel("active", FOREIGN_SCOPE, builder.activeNext!, FOREIGN)).status).toBe(400);
  store.boundedPatch(1, tx => tx.put({ ...scope(SCOPE, active.slice(1).map(id)), revision: 2 }));
  expect((await panel("active", SCOPE, builder.activeNext!)).status).toBe(400);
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
  const first = await json<RoleMemoryPanelView>(await panel("overview"));
  expect(first.scopes.find(row => row.scope === SCOPE)?.active.map(row => row.id)).toEqual([id(1)]);
  const dispatch = (action: string, headers: Record<string, string>) => POST(new NextRequest("http://localhost/api/role-memory", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json", ...headers },
    body: JSON.stringify({ project: PROJECT, ruleId: id(1), action }),
  }));
  expect((await dispatch("delete", { origin: "http://localhost" })).status).toBe(403);
  const cookie = "llv_operator=" + soloBrowserSession();
  expect((await dispatch("delete", { cookie, origin: "https://example.invalid" })).status).toBe(403);
  const removed = await json<RoleMemoryProjectView>(await dispatch("delete", { cookie, origin: "http://localhost" }));
  expect(removed.scopes.find(row => row.scope === SCOPE)?.left.map(row => row.id)).toEqual([id(1)]);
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

  const legacy = await json<RoleMemoryProjectView>(await GET(request(PROJECT)));
  expect(legacy.scopes.find(row => row.scope === SCOPE)?.active[0]).toMatchObject({ id: id(1), changedAt: LATER, tasks: 0 });
  expect((await panel("rule", id(1), "", FOREIGN)).status).toBe(200);
  expect((await json<PanelPage<unknown>>(await panel("rule", id(1), "", FOREIGN))).items).toEqual([]);
  expect((await json<PanelPage<unknown>>(await panel("versions", id(1), "", FOREIGN))).items).toEqual([]);
  expect((await panel("active", SCOPE, "", FOREIGN)).status).toBe(400);
  expect((await panel("left", SCOPE, "", FOREIGN)).status).toBe(400);
  expect((await panel("active", SCOPE, "invalid_cursor")).status).toBe(400);
});

test("a cold schema upgrade backfills existing rows and a refused read clears the shared entry", async () => {
  roleMemoryCollection(true)!.boundedPatch(2, tx => {
    tx.put(rule(1));
    tx.put(scope(SCOPE, [id(1)]));
  });
  const file = path.join(root, "state.sqlite");
  closeStateWriterConnections();
  using peer = new Database(file);
  const objects = peer.query<{ name: string; type: string }, []>(ROLE_PANEL_SCHEMA).all();
  for (const { name, type } of objects.filter(row => row.type !== "table")) peer.exec("DROP " + type + " " + name);
  for (const { name } of objects.filter(row => row.type === "table")) peer.exec("DROP TABLE " + name);

  const refused = await Promise.all([panel("active", SCOPE), panel("active", SCOPE)]);
  expect(refused.map(response => response.status)).toEqual([503, 503]);
  initializeStateCollections(file, []);
  expect((await json<PanelPage<PanelRule>>(await panel("active", SCOPE))).items.map(row => row.id)).toEqual([id(1)]);

  // A writer using REPLACE may leave recursive triggers disabled.
  peer.exec("PRAGMA recursive_triggers=OFF");
  peer.query(`INSERT OR REPLACE INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
    VALUES ('role_memory',?,?,1,2,0)`).run("s:" + SCOPE, JSON.stringify(scope(SCOPE)));
  expect((await json<PanelPage<PanelRule>>(await panel("active", SCOPE))).items).toEqual([]);
  peer.query("DELETE FROM state_rows WHERE collection='role_memory' AND row_key=?").run("s:" + SCOPE);
  const overview = await json<RoleMemoryPanelView>(await panel("overview"));
  expect(overview.scopes.some(row => row.scope === SCOPE)).toBe(false);
});

test("the existing request perimeter denies unprivileged team sessions for both read shapes", () => {
  const store = teamStore();
  const session = (role: "member" | "owner") => {
    const member = "fixture-" + role;
    store.insertMember({ id: member, name: member, role, status: "active", color: "teal", telegram: null, createdAt: AT, createdBy: "claim", revokedAt: null });
    return MEMBER_COOKIE + "=" + mintSession(store, member, "claim", { surface: "desktop", browser: "chrome" }, Date.now()).value;
  };
  const owner = session("owner");
  const member = session("member");
  for (const shape of [undefined, "overview", "rule"]) {
    expect(proxy(request(PROJECT, shape, id(1), "", member)).status).toBe(403);
    expect(proxy(request(PROJECT, shape, id(1), "", owner)).headers.get("x-middleware-next")).toBe("1");
  }
});
