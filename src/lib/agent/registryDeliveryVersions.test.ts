import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { enqueueStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";
import { hostlessConversations } from "@/lib/runtime/hostlessRegistryEvidence";
import { registryAdmissionEvidence } from "@/lib/selfUpdate/quiet";
import { lookupOriginalSend } from "@/lib/runtime/sendSettlement";
import { AgentRegistry, normalizeRegistry } from "./registry";
import { deliveryVersionSql } from "./registryDeliveryVersions";
import { hotRegistryRows, unindexedEndingOwnerKeys, registryRowKeys, SqliteAgentRegistryStore } from "./sqliteRegistryStore";

let root: string, scratch: string;
beforeEach(() => {
  scratch = root = fs.mkdtempSync(path.join(os.tmpdir(), "registry-history-"));
  setSystemTime(new Date("2025-01-01T00:00:00Z"));
});
afterEach(() => {
  setSystemTime();
  fs.rmSync(scratch, { recursive: true, force: true });
});

function open() {
  return new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
}

function restart(code: string, env: Record<string, string> = {}) {
  const temp = fs.mkdtempSync(path.join(root, "reader-"));
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { AgentRegistry } from "./src/lib/agent/registry";
    import { hotRegistryRows } from "./src/lib/agent/sqliteRegistryStore";
    import { cacheSizes } from "./src/lib/cacheTelemetry";
    import { lookupOriginalSend } from "./src/lib/runtime/sendSettlement";
    const reads = {};
    const registry = new AgentRegistry(process.env.FILE, undefined, undefined, {
      sqliteMode: "sqlite",
      onSqliteRowPayloadRead(c,n) { reads[c] = (reads[c] ?? 0) + n; }
    });
    try {
      const file = await registry.prepareReadOnlySnapshot();
      ${code}
    } finally { registry.close(); }
  `], { env: { ...process.env, HOME: temp, TMPDIR: temp, LLV_STATE_DIR: path.join(temp, "state"),
    XDG_CONFIG_HOME: path.join(temp, "config"), XDG_CACHE_HOME: path.join(temp, "cache"),
    XDG_STATE_HOME: path.join(temp, "xdg"), XDG_DATA_HOME: path.join(temp, "data"),
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", FILE: path.join(root, "agent-registry.json"), ...env } });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
}

test("same-key admission permits a single dispatch while open and after a year of settlement", async () => {
  const registry = open();
  try {
    const conversation = registry.ensureConversation("codex", "/sessions/target.jsonl", null);
    const send = () => registry.holdDelivery(conversation.id, "message", "same-key", "text", [], null, { operationId: "original" });
    const first = send();
    expect(send().id).toBe(first.id);
    expect(registry.beginDeliveryAttempt(first.id, first.generationId!)?.attempts).toBe(1);
    expect(registry.beginDeliveryAttempt(send().id, first.generationId!)).toBeNull();
    registry.recordDeliveryOutcome(first.id, "delivered");
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const view = await registry.prepareReadOnlySnapshot();
    expect(send()).toMatchObject({ id: first.id, state: "delivered" });
    expect(registry.beginDeliveryAttempt(first.id, first.generationId!)).toBeNull();
    expect(() => registry.holdDelivery(conversation.id, "changed", "same-key")).toThrow();
    expect(registryRowKeys(registry.readOnlySnapshot().heldDeliveries)).toEqual([first.id]);
    expect(lookupOriginalSend(view, { conversationId: conversation.id, clientMessageId: "same-key" }))
      .toMatchObject({ kind: "found", operationId: "original", receipt: { state: "delivered" } });
    expect(hotRegistryRows(view, "heldDeliveries")).toHaveLength(0);
  } finally { registry.close(); }
});

test("a fresh process finds the uncertain send by original key and resumes the complete open queue", () => {
  const registry = open();
  const conversation = registry.ensureConversation("codex", "/sessions/restart.jsonl", null);
  const single = registry.ensureConversation("codex", "/sessions/only.jsonl", null);
  const keys = ["uncertain", "next", "last", "only"];
  try {
    for (const key of keys) {
      const held = registry.holdDelivery(key === "only" ? single.id : conversation.id, key, key, "text", [], null, { operationId: "op-" + key });
      if (key === "uncertain") expect(registry.beginDeliveryAttempt(held.id, held.generationId!)?.state).toBe("delivery-uncertain");
    }
  } finally { registry.close(); }
  expect(restart(`
    const conversationId = process.env.RECIPIENT;
    const startup = hotRegistryRows(file, "heldDeliveries").map(([, row]) =>
      [row.clientMessageId, row.command.operationId, row.state, file.deliveryOperationOwners[row.command.operationId]?.deliveryId === row.id]).sort();
    const recipients = [conversationId, process.env.SINGLE];
    const queue = recipients.flatMap(id => registry.openDeliveries(id));
    const recovered = lookupOriginalSend(file, { conversationId, clientMessageId: "uncertain" });
    const attempts = [];
    for (const delivery of queue) {
      const claim = registry.beginDeliveryAttempt(delivery.id, delivery.generationId);
      attempts.push(claim?.attempts ?? null);
      registry.recordDeliveryOutcome(delivery.id, "delivered");
    }
    console.log(JSON.stringify({ startup, recovered, ids: queue.map(d => d.command.operationId), attempts,
      remaining: recipients.flatMap(id => registry.openDeliveries(id)).length }));
  `, { RECIPIENT: conversation.id, SINGLE: single.id })).toMatchObject({
    startup: keys.map(key => [key, "op-" + key, key === "uncertain" ? "delivery-uncertain" : "assigned", true]).sort(),
    ids: keys.map(key => "op-" + key), attempts: [null, 1, 1, 1], remaining: 0,
    recovered: { kind: "found", operationId: "op-uncertain", receipt: { state: "in-flight" } },
  });
});

function history(count: number) {
  const seed = new AgentRegistry(path.join(root, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/sessions/history.jsonl", null);
  const receipt = seed.beginSpawn("codex", "/repo", { title: "fixture" });
  const pending = seed.holdDelivery(conversation.id, "open", "open", "text", [], null, { operationId: "open" });
  const file = seed.snapshot();
  seed.close();
  const owner = file.deliveryOperationOwners.open!;
  const at = new Date().toISOString();
  for (let i = 0; i < count; ++i) {
    const id = "history-" + i;
    const command = { ...pending.command, operationId: id };
    file.heldDeliveries[id] = { ...pending, command, id, clientMessageId: id, state: "delivered", deliveredAt: at };
    file.deliveryOperationOwners[id] = { ...owner, command, deliveryId: id, clientMessageId: id,
      terminalState: "delivered", terminalDisposition: "delivered", settledAt: at };
    file.receipts[id] = { ...receipt, launchId: id, clientAttemptId: id, state: "failed", error: "old failure" };
  }
  const filename = path.join(root, "agent-registry.sqlite");
  const create = () => new SqliteAgentRegistryStore(filename, { initialSnapshot: file, normalize: normalizeRegistry });
  create().close();
  return { filename, create };
}

const sample = `
  const before = { ...reads };
  const id = "history-3";
  const owner = file.deliveryOperationOwners[id];
  const receipt = file.receipts[id];
  const replay = registry.spawnReceiptForClientAttempt(id);
  const holders = cacheSizes().caches.filter(c => ["hot", "archive", "frozen.receipts", "frozen.deliveryOperationOwners",
    "frozen.heldDeliveries"].includes(c.name)).map(c => [c.name, c.count, c.bytes]).sort();
  console.log(JSON.stringify({ before, reads, owner, receipt, replay, holders,
    totals: [file.heldDeliveries, file.deliveryOperationOwners, file.receipts].map(rows => Object.keys(rows).length) }));
`;

test("old receipts and owners match eager answers with one indexed lookup per payload", () => {
  const { filename } = history(200);
  const result = restart(sample);
  const eager = restart(sample, { LLV_REGISTRY_EAGER_DELIVERIES: "1" });
  expect(result.owner).toMatchObject({ clientMessageId: "history-3", terminalState: "delivered" });
  expect(result.receipt).toMatchObject({ error: "old failure" });
  for (const field of ["owner", "receipt", "replay", "totals"]) expect(result[field]).toEqual(eager[field]);
  expect(result.replay.launchId).toBe("history-3");
  for (const kind of ["heldDeliveries", "deliveryOperationOwners", "receipts"]) {
    expect(result.before[kind]).toBeLessThanOrEqual(2);
    expect(result.reads[kind] - result.before[kind]).toBeWithin(1, 3);
    expect(eager.before[kind]).toBeGreaterThanOrEqual(200);
  }
  const db = new Database(filename, { readonly: true });
  try {
    const plan = db.query<{ detail: string }, [string, string, number]>("EXPLAIN QUERY PLAN " + deliveryVersionSql)
      .all("receipts", "history-3", 1).map(row => row.detail).join("\n");
    expect(plan).toContain("SEARCH registry_delivery_before");
    expect(plan).toContain("SEARCH registry_rows");
    expect(plan).not.toContain("SCAN registry_");
  } finally { db.close(); }
});

test("ten times the settled history retains the same open payloads and exposes every row", () => {
  const results = [100, 1000].map(count => {
    root = fs.mkdtempSync(path.join(scratch, "scale-"));
    history(count);
    const result = restart(sample);
    expect(result.totals).toEqual([count + 1, count + 1, count + 1]);
    return result.holders;
  });
  expect(results[0].map(([name, count]: [string, number]) => [name, count])).toEqual([
    ["archive", 0], ["frozen.deliveryOperationOwners", 1], ["frozen.heldDeliveries", 1], ["frozen.receipts", 1], ["hot", 0],
  ]);
  expect(results[1]).toEqual(results[0]);
  console.log("Delivery history retained at 100 and 1000 settled rows", JSON.stringify(results));
});

test("unread settled rows remain pinned through peer edits, replacement and deletion", async () => {
  const { create } = history(8);
  const reader = create(), writer = create();
  try {
    const old = (await reader.prepareReadOnlySnapshot()).file;
    const key = "history-3";
    writer.mutate(file => {
      file.receipts[key]!.error = "updated";
      file.deliveryOperationOwners[key]!.terminalReason = "changed";
      delete file.heldDeliveries[key];
    }, false);
    const changed = reader.readOnlySnapshot().file;
    writer.mutate(file => { delete file.receipts[key]; }, false);
    expect(reader.readOnlySnapshot().file.receipts[key]).toBeUndefined();
    expect(changed.receipts[key]?.error).toBe("updated");
    expect(changed.heldDeliveries[key]).toBeUndefined();
    expect(changed.deliveryOperationOwners[key]?.terminalReason).toBe("changed");
    expect(old.receipts[key]?.error).toBe("old failure");
    expect(old.heldDeliveries[key]?.id).toBe(key);
    expect(old.deliveryOperationOwners[key]?.terminalReason).toBeNull();
  } finally { reader.close(); writer.close(); }
});

test("replacement pins the prior value until journal expiry and a new view still sees every key", () => {
  const { filename, create } = history(8);
  const reader = create();
  const db = new Database(filename);
  try {
    const held = reader.readOnlySnapshot().file;
    const replacement = db.prepare(`INSERT OR REPLACE INTO registry_rows
      SELECT collection,row_key,json_set(value_json,'$.error',?),row_order
      FROM registry_rows WHERE collection='receipts' AND row_key=?`);
    replacement.run("first rewrite", "history-1");
    replacement.run("second rewrite", "history-2");
    expect(held.receipts["history-1"]?.error).toBe("old failure");
    db.run("DELETE FROM registry_changes WHERE seq < (SELECT MAX(seq) FROM registry_changes)");
    expect(() => held.receipts["history-2"]).toThrow("fresh snapshot");
    const fresh = reader.readOnlySnapshot().file;
    expect(registryRowKeys(fresh.receipts)).toHaveLength(9);
    expect(fresh.receipts["history-1"]?.error).toBe("first rewrite");
    expect(fresh.receipts["history-2"]?.error).toBe("second rewrite");
    expect(db.query("SELECT COUNT(*) AS n FROM registry_delivery_before").get()).toEqual({ n: 1 });
  } finally { db.close(); reader.close(); }
});

test.each(["0", "1"])("a client key survives reservation and journal expiry (eager=%s)", async eager => {
  const prior = process.env.LLV_REGISTRY_EAGER_DELIVERIES;
  process.env.LLV_REGISTRY_EAGER_DELIVERIES = eager;
  let clock = Date.now();
  const connect = () => new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined,
    { sqliteMode: "sqlite", now: () => clock });
  const journal = () => new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  let registry = connect(), log = journal();
  try {
    const artifactPath = "/sessions/delivery.jsonl";
    const conversation = registry.ensureConversation("codex", artifactPath, "default");
    const conversationId = conversation.id;
    const publish = () => log.append({ scope: { type: "session", id: conversationId }, kind: "session-status",
      payload: { conversationId, artifactPath, sessionKey: { engine: "codex", sessionId: conversation.generations.at(-1)!.id },
        provenance: "structured", hostKind: "codex-app-server", host: "hosted", turn: "idle",
        capabilities: { steer: true, structuredAttention: true } } });
    publish();
    const effects: string[] = [];
    const client = {
      readSession: async () => log.readSession({ conversationId }),
      operationStatus: async (id: string) => log.operationResult(id),
      command: async (command: Parameters<RuntimeHostClient["command"]>[0]) => {
        const admitted = log.executeOperation(command);
        if (!admitted.replayed) for (const effect of log.effectBatch(100)) {
          if (effect.kind === "runtime.send" && effect.payload.operationId === admitted.operationId) effects.push(admitted.operationId);
        }
        return admitted;
      },
    } as unknown as RuntimeHostClient;
    const send = () => enqueueStructuredMessage({ conversationId, path: artifactPath, text: "repeat",
      clientMessageId: "same-key", policy: "queue" }, { enabled: () => true, registry: () => registry,
      client: () => client, progress: null, kick: () => {}, requestMigrationTick: () => {} });
    const first = await send();
    const held = Object.values(registry.readOnlySnapshot().heldDeliveries)[0]!;
    const operationId = held.command.operationId;
    expect(first).toMatchObject({ outcome: "queued", operationId });
    expect(await send()).toMatchObject({ operationId });
    log.transitionOperation(operationId, "delivered", {}, { awaitProjection: true });
    setSystemTime(clock + 2000);
    registry.recordDeliveryOutcome(held.id, "delivered");
    expect(log.acknowledgeTerminalProjection([operationId])).toBe(1);
    const recent = await send();
    expect(recent).toMatchObject({ outcome: "delivered", receipt: { operationId, status: "delivered" } });
    clock += 365 * 86400000;
    expect(registry.compactDeliveryReservations()).toBe(1);
    publish();
    log.compact(1);
    log.maintainProducerReceipts();
    log.close();
    registry.close();
    registry = connect();
    log = journal();
    expect(log.operationResult(operationId)).toBeNull();
    expect(await send()).toEqual(recent);
    expect(effects).toEqual([operationId]);
    expect(() => registry.holdDelivery(conversationId, "changed", "same-key", "text", [], null, { operationId })).toThrow();
    expect(registry.holdDelivery(conversationId, "repeat", "same-key", "text", [], null, held.command))
      .toMatchObject({ id: held.id, state: "delivered" });
    expect(registryRowKeys(registry.readOnlySnapshot().heldDeliveries)).toEqual([]);
    expect(registry.holdDelivery(conversationId, "changed", "same-key").state).toBe("assigned");
  } finally {
    registry.close();
    log.close();
    if (prior === undefined) delete process.env.LLV_REGISTRY_EAGER_DELIVERIES;
    else process.env.LLV_REGISTRY_EAGER_DELIVERIES = prior;
  }
});

test("peer edits preserve implicit operation owners and their ending enumeration", async () => {
  const { filename, create } = history(1);
  const peer = new Database(filename);
  const reader = create();
  const key = "history-0";
  try {
    peer.run("DELETE FROM registry_rows WHERE collection='deliveryOperationOwners' AND row_key=?", [key]);
    peer.run("UPDATE registry_rows SET value_json=json_remove(value_json,'$.command.operationId') WHERE collection='heldDeliveries' AND row_key=?", [key]);
    const initial = (await reader.prepareReadOnlySnapshot()).file;
    peer.run("UPDATE registry_rows SET value_json=json_set(value_json,'$.error','changed') WHERE collection='heldDeliveries' AND row_key=?", [key]);
    const reopened = create();
    try {
      for (const file of [initial, reader.readOnlySnapshot().file, (await reader.prepareReadOnlySnapshot()).file, reopened.readOnlySnapshot().file]) {
        expect(file.deliveryOperationOwners[key]?.terminalState).toBe("delivered");
        expect([...unindexedEndingOwnerKeys(file)]).toContain(key);
        expect(registryRowKeys(file.deliveryOperationOwners)).toContain(key);
      }
    } finally { reopened.close(); }
  } finally { peer.close(); reader.close(); }
});

test.each([100, 1000])("legacy owners inherit validated embedded and referenced settlements at %i rows", count => {
  const { filename } = history(count);
  const db = new Database(filename);
  try {
    db.run(`UPDATE registry_rows SET value_json=json_remove(value_json,'$.terminalState')
      WHERE collection='deliveryOperationOwners' AND row_key LIKE 'history-%'`);
    db.run(`UPDATE registry_rows AS o SET value_json=json_set(value_json,'$.settledDelivery',
      json((SELECT value_json FROM registry_rows d WHERE d.collection='heldDeliveries' AND d.row_key=o.row_key)))
      WHERE o.collection='deliveryOperationOwners' AND CAST(substr(o.row_key,9) AS INTEGER)%2=1`);
    db.run(`DELETE FROM registry_rows WHERE collection='heldDeliveries' AND CAST(substr(row_key,9) AS INTEGER)%2=1`);
    db.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.settledDelivery.requestDigest','wrong')
      WHERE collection='deliveryOperationOwners' AND row_key='history-1'`);
  } finally { db.close(); }
  const probe = `
    const rows = file.deliveryOperationOwners;
    console.log(JSON.stringify({ hot: hotRegistryRows(file, "deliveryOperationOwners").map(([key]) => key).sort(),
      before: reads.deliveryOperationOwners, answers: [rows["history-1"], rows["history-2"], rows["history-3"]],
      retained: cacheSizes().caches.find(c => c.name === "frozen.deliveryOperationOwners")?.count }));`;
  const result = restart(probe);
  expect(result.answers).toEqual(restart(probe, { LLV_REGISTRY_EAGER_DELIVERIES: "1" }).answers);
  expect(result.hot).toEqual(["history-1", "open"]);
  expect(result.retained).toBe(2);
  expect(result.before).toBeLessThanOrEqual(4);
});

test.each([100, 1000])("settled extra-server claims use narrow authority evidence at %i rows", async count => {
  const { filename } = history(count);
  const db = new Database(filename);
  let reads = 0;
  const grant = ["viewer", "test-connector"];
  const policy = { grantable: grant, operatorRoot: grant, delegated: ["viewer"] };
  const reader = new SqliteAgentRegistryStore(filename, {
    initialSnapshot: () => { throw new Error("expected existing registry"); },
    normalize: (value, mode) => normalizeRegistry(value, policy, mode), mcpGrantPolicy: policy,
    onRowPayloadRead(c, n) { if (c === "receipts") reads += n; } });
  try {
    db.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.launchProfile.mcpServers',
      json_array('viewer','test-connector'),'$.delegationDepth',0,'$.parentConversationId',NULL,
      '$.agentRole','orchestrator') WHERE collection='receipts' AND row_key LIKE 'history-%'`);
    const old = (await reader.prepareReadOnlySnapshot()).file;
    expect(reads).toBe(1);
    db.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.error','revised','$.delegationDepth',1,
      '$.parentConversationId','conversation_parent') WHERE collection='receipts' AND row_key='history-3'`);
    const current = reader.readOnlySnapshot().file;
    expect(old.receipts["history-3"]!.error).toBe("old failure");
    expect(old.receipts["history-3"]!.launchProfile.mcpServers).toEqual(grant);
    expect(current.receipts["history-3"]!.error).toBe("revised");
    expect(current.receipts["history-3"]!.launchProfile.mcpServers).toEqual(["viewer"]);
    expect(reads).toBeLessThan(6);
  } finally { reader.close(); db.close(); }
});

for (const storage of ["settled", "archived"]) {
  test.each(["completed", "failed", "conflicted"])(`${storage} %s receipt snapshots respect workspace Telegram limits after reopen`, state => {
    const workspace = { memberId: "m_teammate", workspaceId: `w_${"e".repeat(32)}` };
    const selected = ["viewer", "telegram"];
    const writer = open();
    const db = new Database(path.join(root, "agent-registry.sqlite"));
    const launch = (member: boolean) => {
      const sessionId = `00000000-0000-4000-8000-${String(member ? 1 : 2).padStart(12, "0")}`;
      const receipt = writer.beginSpawn("claude", "/repo", {
        title: member ? "Member launch" : "Owner launch", mcpServers: selected, ...(member ? { workspace } : {}),
      });
      expect(receipt.launchProfile.mcpServers).toEqual(member ? ["viewer"] : selected);
      if (state === "failed") {
        expect(writer.failSpawn(receipt.launchId, "Launch failed")).toBe(true);
      } else {
        const outcome = writer.settleSpawn(receipt.launchId, {
          key: { engine: "claude", sessionId }, artifactPath: `/sessions/${sessionId}.jsonl`,
          cwd: state === "conflicted" ? "/other" : "/repo", accountId: null, status: "dead",
          host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
        });
        expect(outcome.kind).toBe(state === "conflicted" ? "conflict" : "settled");
      }
      return receipt.launchId;
    };
    let teammate: string, owner: string;
    try {
      teammate = launch(true);
      owner = launch(false);
      // Older versions stored the installation's connector list even on a member's receipt.
      const updated = db.query(`UPDATE registry_rows SET value_json=json_set(value_json,'$.launchProfile.mcpServers',
        json_array('viewer','telegram')) WHERE collection='receipts' AND row_key=?
        RETURNING value_json->'$.launchProfile.mcpServers' AS servers`).get(teammate);
      expect(updated).toEqual({ servers: JSON.stringify(selected) });
      if (storage === "archived") writer.archiveInactiveRows();
      for (const id of [teammate, owner]) {
        const archived = db.query("SELECT 1 FROM registry_cold WHERE collection='receipts' AND row_key=?").get(id);
        expect(Boolean(archived)).toBe(storage === "archived");
      }
    } finally { db.close(); writer.close(); }

    const reader = open();
    try {
      const readOnly = reader.readOnlySnapshot();
      const snapshot = reader.snapshot();
      for (const id of [teammate, owner]) {
        const keyed = reader.spawnReceipt(id)!;
        expect(keyed.state).toBe(state);
        expect(keyed.launchProfile.workspace).toEqual(id === teammate ? workspace : undefined);
        expect(keyed.launchProfile.mcpServers).toEqual(id === teammate ? ["viewer"] : selected);
        expect(readOnly.receipts[id]!.launchProfile).toEqual(keyed.launchProfile);
        expect(snapshot.receipts[id]!.launchProfile).toEqual(keyed.launchProfile);
      }
    } finally { reader.close(); }
  });
}

test.each(["hostless", "admission"])("%s reads no settled receipt payloads on first use, repeat or refresh", async mode => {
  const { filename } = history(1000);
  let reads = 0;
  const reader = new SqliteAgentRegistryStore(filename, {
    initialSnapshot: () => { throw new Error("expected existing registry"); }, normalize: normalizeRegistry,
    onRowPayloadRead(c, n) { if (c === "receipts") reads += n; } });
  const peer = new Database(filename);
  try {
    const old = (await reader.prepareReadOnlySnapshot()).file;
    const inspect = (view: typeof old) => mode === "hostless" ? [...hostlessConversations(view)] : registryAdmissionEvidence(view)[1];
    const expected = inspect(reader.snapshot().file);
    reads = 0;
    expect(inspect(old)).toEqual(expected);
    expect(inspect(old)).toEqual(expected);
    expect(reads).toBe(0);
    peer.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.admissionOwner',json_object('pid',99))
      WHERE collection='receipts' AND row_key='history-3'`);
    const updated = reader.readOnlySnapshot().file;
    reads = 0;
    const result = inspect(updated);
    expect(inspect(old)).toEqual(expected);
    expect(reads).toBe(0);
    expect(result).toEqual(inspect(reader.snapshot().file));
    if (mode === "admission") expect(result).not.toEqual(expected);
  } finally { peer.close(); reader.close(); }
});

test.each(["hot", "archive"])("startup pages and late confirmation stay keyed on one recipient (%s)", async storage => {
  const count = 1000;
  const { filename, create } = history(count);
  const peer = new Database(filename);
  try {
    peer.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.state','failed','$.deliveredAt',NULL,
      '$.createdAt','2024-01-01T00:00:00Z','$.error','unverified') WHERE collection='heldDeliveries' AND row_key LIKE 'history-%'`);
    peer.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.terminalState','failed','$.terminalDisposition','unverified',
      '$.settledAt',CASE row_key WHEN 'history-0' THEN NULL WHEN 'history-1' THEN '2024-12-31T12:00:00Z'
      ELSE '2024-01-02T00:00:00Z' END) WHERE collection='deliveryOperationOwners' AND row_key LIKE 'history-%'`);
    peer.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.state','delivery-uncertain','$.createdAt','2024-01-01T00:00:00Z')
      WHERE collection='heldDeliveries' AND row_key NOT LIKE 'history-%'`);
  } finally { peer.close(); }
  if (storage === "archive") {
    const store = create();
    try { expect(store.archiveInactive(10000)).toBeGreaterThan(0); } finally { store.close(); }
  }
  let reads = 0;
  const registry = new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite",
    onSqliteRowPayloadRead(c, n) { if (c === "heldDeliveries" || c === "deliveryOperationOwners") reads += n; } });
  const cutoff = Date.parse("2024-12-31T00:00:00Z");
  const operationId = "history-3";
  try {
    await registry.prepareReadOnlySnapshot();
    reads = 0;
    const ready: string[] = [];
    const deferred: string[] = [];
    let after = "";
    for (;;) {
      const page = registry.terminalDeliveryCandidates(after, 16);
      if (!page.length) break;
      expect(page.length).toBeLessThanOrEqual(16);
      for (const row of page) {
        expect(row.id > after).toBe(true);
        after = row.id;
        if (row.state === "failed" && Date.parse(row.settledAt ?? "") < cutoff) deferred.push(row.operationId);
        else ready.push(row.operationId);
      }
    }
    expect(reads).toBe(0);
    expect(ready.sort()).toEqual(["history-0", "history-1", "open"]);
    expect(deferred.sort()).toEqual(Array.from({ length: count - 2 }, (_, i) => "history-" + (i + 2)).sort());
    for (let offset = 0; offset < deferred.length; offset += 16) {
      reads = 0;
      for (const id of deferred.slice(offset, offset + 16)) {
        const view = registry.deliverySnapshotForOperation(id);
        expect(view.heldDeliveries[id]?.command.operationId).toBe(id);
        expect(view.deliveryOperationOwners[id]?.settledAt).toBe("2024-01-02T00:00:00Z");
      }
      expect(reads).toBeLessThanOrEqual(32);
    }
    reads = 0;
    const retry = registry.deliverySnapshotForOperation(operationId);
    expect(Object.keys(retry.heldDeliveries)).toEqual([operationId]);
    expect(reads).toBeLessThan(6);
    const conversationId = retry.heldDeliveries[operationId]!.conversationId;
    reads = 0;
    const [confirmed] = registry.recordDeliveryOutcomesForOperations([{ conversationId, operationId, state: "delivered", disposition: "delivered" }]);
    expect(confirmed?.state).toBe("delivered");
    expect(reads).toBeLessThan(12);
  } finally { registry.close(); }
  const reopened = open();
  try {
    const view = reopened.deliverySnapshotForOperation(operationId);
    expect(view.heldDeliveries[operationId]?.state).toBe("delivered");
    expect(view.deliveryOperationOwners[operationId]).toMatchObject({ terminalState: "delivered", settledAt: new Date().toISOString() });
    expect(registryRowKeys(reopened.readOnlySnapshot().heldDeliveries)).toHaveLength(count + 1);
  } finally { reopened.close(); }
}, 60000);

test("a peer can reopen and settle an inherited owner without rewriting it, preserving the prior cut", async () => {
  const { filename, create } = history(1);
  const peer = new Database(filename);
  const reader = create();
  const id = "history-0";
  try {
    peer.run(`UPDATE registry_rows SET value_json=json_remove(value_json,'$.terminalState','$.settledAt')
      WHERE collection='deliveryOperationOwners' AND row_key=?`, [id]);
    const old = (await reader.prepareReadOnlySnapshot()).file;
    const change = peer.prepare(`UPDATE registry_rows SET value_json=json_set(value_json,'$.state',?)
      WHERE collection='heldDeliveries' AND row_key=?`);
    change.run("assigned", id);
    const reopened = reader.readOnlySnapshot().file;
    expect(hotRegistryRows(reopened, "deliveryOperationOwners").map(([key]) => key)).toContain(id);
    expect(reopened.deliveryOperationOwners[id]?.terminalState).toBeNull();
    change.run("failed", id);
    const failed = reader.readOnlySnapshot().file;
    expect(hotRegistryRows(failed, "deliveryOperationOwners").map(([key]) => key)).toEqual(["open"]);
    peer.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.terminalReason','changed')
      WHERE collection='deliveryOperationOwners' AND row_key=?`, [id]);
    expect(reader.readOnlySnapshot().file.deliveryOperationOwners[id]?.terminalReason).toBe("changed");
    expect(failed.deliveryOperationOwners[id]).toMatchObject({ terminalState: "failed", terminalReason: null });
    expect(old.deliveryOperationOwners[id]).toMatchObject({ terminalState: "delivered", terminalReason: null });
  } finally { peer.close(); reader.close(); }
});

test("expired unverified sends retain their author and original operation across a restart", () => {
  let registry = open();
  try {
    const target = registry.ensureConversation("codex", "/sessions/relay.jsonl", null);
    const other = registry.ensureConversation("codex", "/sessions/other.jsonl", null);
    const origin = { kind: "agent" as const, role: "gateway", conversationId: "conversation_sender" };
    const send = (conversation = target, author = origin) => registry.holdDelivery(conversation.id, "relay", "relay-key",
      "text", [], null, { origin: author });
    const first = send();
    registry.beginDeliveryAttempt(first.id, first.generationId!);
    registry.recordDeliveryOutcome(first.id, "failed", "unconfirmed", "unverified");
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(registry.compactDeliveryReservations()).toBe(1);
    registry.close();
    registry = open();
    expect(() => send(target, { ...origin, conversationId: "conversation_foreign" })).toThrow();
    expect(send()).toMatchObject({ id: first.id, state: "failed", error: "unconfirmed" });
    expect(send(other).state).toBe("assigned");
    expect(registry.openDeliveries(target.id)).toEqual([]);
  } finally { registry.close(); }
});
