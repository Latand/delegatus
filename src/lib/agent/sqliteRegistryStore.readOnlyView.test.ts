import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as sqliteReads from "@/lib/sqliteReadAttribution";

import { AgentRegistry, normalizeRegistry, type RegistryFile } from "./registry";
import { registryHasLookupIndex, registryRowProjection, registryRowsMatching, SqliteAgentRegistryStore } from "./sqliteRegistryStore";
import { DatabaseReplacedError } from "@/lib/state/currentDatabase";
import { viewerLoopMonitor } from "@/lib/viewerLoopMonitor";
import { performanceSites, performanceSpans } from "@/lib/performanceSpans";
import { cacheSizes } from "@/lib/cacheTelemetry";
import { registryLockHolder } from "./registryLockHolderFixture";
import { RegistryTransactionError } from "./registryTransaction";

/* The shared read-only registry view (viewer-hot-path-clones): every reader of
   `readOnlySnapshot` holds the same objects, so none may change them, and every
   write must reach the next read. Each case owns a mkdtemp directory. */

const directories: string[] = [];
const stores: SqliteAgentRegistryStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** Drop every journal entry but the newest, as retention does to a reader that fell behind. */
function trimJournal(filename: string): void {
  const db = new Database(filename);
  try {
    const last = db.query<{ seq: number }, []>("SELECT MAX(seq) AS seq FROM registry_changes").get()!.seq;
    db.query("DELETE FROM registry_changes WHERE seq < ?").run(last);
  } finally { db.close(); }
}

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-readonly-view-"));
  directories.push(directory);
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/sessions/readonly-view.jsonl", "default");
  const delivery = seed.holdDelivery(conversation.id, "held for the view", "readonly-view");
  const kept = seed.beginSpawn("codex", "/repo/kept", { title: "Kept receipt" });
  const removed = seed.beginSpawn("codex", "/repo/removed", { title: "Removed receipt" });
  const initial = seed.snapshot();
  seed.close();
  const filename = path.join(directory, "agent-registry.sqlite");
  const open = (options: { onSnapshotLoad?: () => void; onRowPayloadRead?: (collection: string, count: number) => void } = {}) => {
    const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry, ...options });
    stores.push(store);
    return store;
  };
  return { filename, open, initial, conversation, delivery, kept: kept.launchId, removed: removed.launchId };
}

// Observe ownership without changing admission or replacing the real reader.
function transactionState(store: SqliteAgentRegistryStore) {
  return store as unknown as { db: Database; writerHeld: boolean };
}

test("a synchronous all-hot snapshot bounds receipt batches by rows and text size", () => {
  const { initial, kept, open, filename } = fixture();
  const template = initial.receipts[kept]!;
  const keys = Array.from({ length: 36 }, (_, index) => `page-receipt-${35 - index}`);
  const receipts = Object.fromEntries(keys.map((id, index) => [id, {
    launchId: id, engine: template.engine, cwd: template.cwd, conversationId: template.conversationId,
    createdAt: template.createdAt, state: template.state, title: index === 19 ? "x".repeat(20_000) : id,
  }]));
  initial.conversationRevision.codex = 37;
  const expected = normalizeRegistry({ ...initial, receipts });
  const reader = open();
  const peer = new Database(filename);
  try {
    expect(peer.query("SELECT COUNT(*) AS n FROM registry_cold").get()).toEqual({ n: 0 });
    // Compact stored receipts reach the row limit. One large title reaches the text limit.
    peer.transaction(() => {
      peer.run("DELETE FROM registry_rows WHERE collection='receipts'");
      const insert = peer.query("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES ('receipts',?,?,?)");
      keys.forEach((key, index) => insert.run(key, JSON.stringify(receipts[key]), index));
    })();
  } finally { peer.close(); }
  const batches = spyOn(sqliteReads, "nextSqliteRows");
  try {
    const snapshot = reader.readOnlySnapshot();
    expect(Object.keys(snapshot.file.receipts)).toEqual(keys);
    expect(snapshot.file.receipts).toEqual(expected.receipts);
    expect(snapshot.file.conversationRevision).toEqual(expected.conversationRevision);
    const pages = batches.mock.results.map(r => r.value as { row_key: string; value_json: string }[])
      .filter(rows => Array.isArray(rows) && rows[0]?.row_key?.startsWith("page-receipt-") && typeof rows[0].value_json === "string");
    expect(pages.flatMap(rows => rows.map(row => row.row_key))).toEqual(keys);
    expect(pages.some(rows => rows.length === 16)).toBe(true);
    expect(pages.some(rows => rows.length < 16 && rows.at(-1)!.value_json.length >= 16_384)).toBe(true);
    for (const rows of pages) {
      expect(rows.length).toBeLessThanOrEqual(16);
      expect(rows.slice(0, -1).reduce((n, row) => n + row.value_json.length, 0)).toBeLessThan(16_384);
    }
  } finally { batches.mockRestore(); }
});

test("a nested snapshot during stepwise journal replay borrows the open read transaction", () => {
  const { open, kept } = fixture();
  const reader = open(), peer = open();
  reader.readOnlySnapshot();
  peer.mutate(file => { file.receipts[kept]!.error = "peer replay"; }, false);
  const replay = (reader as unknown as { refreshSnapshotSteps(): Generator<void, unknown> }).refreshSnapshotSteps();
  try {
    expect(replay.next().done).toBe(false);
    expect(transactionState(reader).db.inTransaction).toBe(true);
    expect(transactionState(reader).writerHeld).toBe(false);
    peer.mutate(file => { file.receipts[kept]!.error = "later peer commit"; }, false);
    expect(reader.snapshot().file.receipts[kept]!.error).toBe("peer replay");
    expect(reader.readOnlySnapshot().file.receipts[kept]!.error).toBe("peer replay");
    expect(transactionState(reader).db.inTransaction).toBe(true);
    while (!replay.next().done) { /* Resume the real cooperative reader. */ }
    expect(transactionState(reader).db.inTransaction).toBe(false);
  } finally {
    replay.return(undefined);
  }
  expect(reader.readOnlySnapshot().file.receipts[kept]!.error).toBe("later peer commit");
  expect(open().read(file => file.receipts[kept]!.error)).toBe("later peer commit");
});

test.each(["snapshot", "readOnlySnapshot", "worktreeProtectionSnapshot", "mcpCallerSnapshot", "spawnDiagnosticAttempt",
  "conversationRetentionSnapshot", "snapshotSpawns", "pageSeatChildren", "liveWorkerChildren", "workerSeatContexts",
  "retirementSubject", "snapshotTitleConversations"] as const)("stepwise replay keeps ownership through nested %s and its failure", method => {
  const { open, kept, conversation } = fixture();
  const reader = open(), peer = open();
  reader.readOnlySnapshot();
  peer.mutate(file => { file.receipts[kept]!.error = "journal change"; }, false);
  const replay = (reader as unknown as { refreshSnapshotSteps(): Generator<void, unknown> }).refreshSnapshotSteps();
  expect(replay.next().done).toBe(false);
  const args: Record<string, unknown[]> = {
    mcpCallerSnapshot: [conversation.id, [], null], spawnDiagnosticAttempt: [kept],
    conversationRetentionSnapshot: [conversation.id], snapshotSpawns: [[kept]],
    pageSeatChildren: [conversation.id, null, 10], workerSeatContexts: [[conversation.id]],
    retirementSubject: [conversation.id, "codex:missing"], snapshotTitleConversations: [[conversation.id]],
  };
  try {
    Reflect.apply(reader[method], reader, args[method] ?? []);
    expect(transactionState(reader).db.inTransaction).toBe(true);
    expect(() => reader.read(() => { throw new Error("nested failure"); })).toThrow("nested failure");
    expect(transactionState(reader).db.inTransaction).toBe(true);
    let writes = 0;
    expect(() => reader.mutate(() => { writes++; }, false)).toThrow(RegistryTransactionError);
    expect(reader.tryWriter(() => { writes++; })).toEqual({ acquired: false });
    expect(writes).toBe(0);
    expect(transactionState(reader).db.inTransaction).toBe(true);
  } finally { replay.return(undefined); }
  expect(transactionState(reader).db.inTransaction).toBe(false);
  expect(open().read(file => file.receipts[kept]!.error)).toBe("journal change");
});

test.each([false, true])("aborting cooperative preparation preserves a borrowed transaction: %s", async borrowed => {
  const { open, kept } = fixture();
  const reader = open(), peer = open();
  reader.readOnlySnapshot();
  peer.mutate(file => { file.receipts[kept]!.error = "before abort"; }, false);
  const state = transactionState(reader);
  if (borrowed) state.db.exec("BEGIN");
  const abort = new AbortController();
  abort.abort(new Error("preparation cancelled"));
  const prepare = reader as unknown as { refreshSnapshotForPreparation(signal: AbortSignal): Promise<unknown> };
  await expect(prepare.refreshSnapshotForPreparation(abort.signal)).rejects.toThrow("preparation cancelled");
  expect(state.db.inTransaction).toBe(borrowed);
  if (borrowed) state.db.exec("ROLLBACK");
  expect(reader.read(file => file.receipts[kept]!.error)).toBe("before abort");
});

test("the cooperative full reload admits a nested read and releases its own transaction", async () => {
  const { open, kept } = fixture();
  let enabled = false, inside = false, nested = 0;
  const reader = open({ onRowPayloadRead: () => {
    if (!enabled || inside) return;
    inside = true;
    try {
      expect(transactionState(reader).db.inTransaction).toBe(true);
      expect(reader.read(file => file.receipts[kept]!.error)).toBeNull();
      expect(transactionState(reader).db.inTransaction).toBe(true);
      nested++;
    } finally { inside = false; }
  } });
  enabled = true;
  const prepare = reader as unknown as { refreshSnapshotForPreparation(): Promise<unknown> };
  await prepare.refreshSnapshotForPreparation();
  expect(nested).toBeGreaterThan(1);
  expect(transactionState(reader).db.inTransaction).toBe(false);
  expect(reader.readOnlySnapshot().file.receipts[kept]!.error).toBeNull();
});

test.each([false, true])("a cooperative full reload permits nested reads and preserves ownership, borrowed=%s", async borrowed => {
  const { open, kept } = fixture();
  let enabled = false, nested = 0;
  const reader = open({ onRowPayloadRead: () => {
    if (!enabled) return;
    enabled = false;
    nested++;
    expect(transactionState(reader).db.inTransaction).toBe(true);
    expect(reader.snapshot().file.receipts[kept]!.error).toBeNull();
    expect(transactionState(reader).db.inTransaction).toBe(true);
  } });
  const state = transactionState(reader);
  if (borrowed) state.db.exec("BEGIN");
  enabled = true;
  const prepare = reader as unknown as { refreshSnapshotForPreparation(): Promise<{ file: RegistryFile }> };
  expect((await prepare.refreshSnapshotForPreparation()).file.receipts[kept]!.error).toBeNull();
  expect(nested).toBe(1);
  expect(state.db.inTransaction).toBe(borrowed);
  if (borrowed) state.db.exec("ROLLBACK");
});

for (const prepared of [false, true]) {
  for (const admission of ["optimistic", "async", "immediate"] as const) {
    test(`nested keyed read preserves ${admission} mutation ownership, prepared=${prepared}`, async () => {
      const { open, kept } = fixture();
      const store = open();
      if (prepared) await store.prepareReadOnlySnapshot();
      const state = transactionState(store);
      const write = (fail: boolean) => store.mutate(file => {
        expect(state.db.inTransaction).toBe(true);
        expect(state.writerHeld).toBe(false);
        expect(store.read(inner => inner.receipts[kept]!.error)).toBeNull();
        const failure = new Error("nested reader refused");
        expect(() => store.read(() => { throw failure; })).toThrow(failure);
        expect(state.db.inTransaction).toBe(true);
        file.receipts[kept]!.error = "committed by parent";
        if (fail) throw failure;
      }, false);
      const run = async (fail: boolean) => {
        if (admission === "async") return store.withWriter(() => write(fail));
        if (admission === "immediate") return store.tryWriter(() => write(fail));
        return write(fail);
      };
      await expect(run(true)).rejects.toThrow("nested reader refused");
      expect(state.db.inTransaction).toBe(false);
      expect(state.writerHeld).toBe(false);
      expect(store.read(file => file.receipts[kept]!.error)).toBeNull();
      await run(false);
      expect(state.db.inTransaction).toBe(false);
      expect(state.writerHeld).toBe(false);
      expect(open().read(file => file.receipts[kept]!.error)).toBe("committed by parent");
      expect(await store.withWriter(() => store.read(file => file.receipts[kept]!.error)))
        .toEqual({ acquired: true, value: "committed by parent" });
      expect(state.db.inTransaction).toBe(false);
      expect(state.writerHeld).toBe(false);
    });
  }

  test(`nested readers share one revision across a peer commit, prepared=${prepared}`, async () => {
    const { open, kept } = fixture();
    const reader = open(), peer = open();
    if (prepared) await reader.prepareReadOnlySnapshot();
    reader.read(outer => {
      expect(outer.receipts[kept]!.error).toBeNull();
      peer.mutate(file => { file.receipts[kept]!.error = "peer commit"; }, false);
      expect(reader.read(inner => inner.receipts[kept]!.error)).toBeNull();
      expect(outer.receipts[kept]!.error).toBeNull();
    });
    expect(reader.read(file => file.receipts[kept]!.error)).toBe("peer commit");
    expect(transactionState(reader).db.inTransaction).toBe(false);
  });
}

test("nested read-only errors leave the parent open and standalone errors close it", () => {
  const { filename, open, kept } = fixture();
  const initial = open().snapshot().file;
  const reader = new SqliteAgentRegistryStore(filename, { readOnly: true, initialSnapshot: initial, normalize: normalizeRegistry });
  stores.push(reader);
  const state = transactionState(reader);
  const refusal = new Error("read refused");
  reader.read(() => {
    expect(() => reader.read(() => { throw refusal; })).toThrow(refusal);
    expect(state.db.inTransaction).toBe(true);
    expect(reader.read(file => file.receipts[kept]!.error)).toBeNull();
  });
  expect(state.db.inTransaction).toBe(false);
  expect(() => reader.read(() => reader.read(() => { throw refusal; }))).toThrow(refusal);
  expect(state.db.inTransaction).toBe(false);
  expect(state.writerHeld).toBe(false);
  expect(() => reader.mutate(file => { file.receipts[kept]!.error = "forbidden"; }, false)).toThrow();
  expect(reader.read(file => file.receipts[kept]!.error)).toBeNull();
});

test("nested reads preserve mutation-batch savepoints and earlier committed members", async () => {
  const { open, kept, removed } = fixture();
  const store = open();
  await store.withWriter(() => store.withMutationBatch(() => {
    store.mutate(file => { file.receipts[kept]!.error = "first member"; }, false);
    expect(() => store.mutate(file => {
      expect(store.read(inner => inner.receipts[kept]!.error)).toBe("first member");
      file.receipts[removed]!.error = "rolled back";
      store.read(() => { throw new Error("member refused"); });
    }, false)).toThrow("member refused");
    expect(transactionState(store).writerHeld).toBe(true);
    expect(transactionState(store).db.inTransaction).toBe(true);
    store.mutate(file => { file.receipts[removed]!.error = "last member"; }, false);
  }));
  expect(transactionState(store).writerHeld).toBe(false);
  expect(transactionState(store).db.inTransaction).toBe(false);
  const reopened = open();
  expect(reopened.read(file => [file.receipts[kept]!.error, file.receipts[removed]!.error]))
    .toEqual(["first member", "last member"]);
});

test("nested reservation guards enforce the total deadline without blocking and preserve FIFO", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nested-reservation-bound-"));
  directories.push(directory);
  const filename = path.join(directory, "registry.json");
  const registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
  const conversation = registry.ensureConversation("claude", path.join(directory, "session.jsonl"), null);
  const store = (registry as unknown as { sqliteStore: SqliteAgentRegistryStore }).sqliteStore;
  const holder = registryLockHolder(store.filename);
  // The parent owns the real SQLite lock and observes the child's event loop.
  // Only time and timers are controlled; admission, leases, reads and writes
  // all run through production. Wall time bounds the harness, never the budget.
  const script = `
    const { AgentRegistry } = await import(process.argv[1]);
    const { runtimeSwitchRetirementReason } = await import(process.argv[2]);
    const registry = new AgentRegistry(process.argv[3], () => false, undefined,
      { sqliteMode: "sqlite", sqliteWriterDeadlineMs: 80 });
    const conversationId = process.argv[4];
    let clock = 0;
    const timers = new Map();
    performance.now = () => clock;
    Math.random = () => 0.5;
    globalThis.setTimeout = (callback, delay = 0, ...args) => {
      const timer = { at: clock + delay, run: () => callback(...args), unref() { return this; } };
      timers.set(timer, timer);
      return timer;
    };
    globalThis.clearTimeout = timer => timers.delete(timer);
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const admitted = [];
    let results = null;
    let completedAt = null;
    let pending = 0;
    const reserve = key => registry.holdDeliveryOffLoop(conversationId, "wake", key, "text", [], null, {}, {
      admissionGuard: () => {
        const reason = runtimeSwitchRetirementReason(conversationId, registry);
        if (reason !== null) throw new Error(reason);
        admitted.push(key);
      },
    });
    process.on("message", async ({ command, at }) => {
      try {
        if (command === "start" || command === "accept") {
          const keys = command === "start" ? ["expired-one", "expired-two"] : ["first", "second"];
          pending = keys.length;
          results = null;
          void Promise.all(keys.map(key => reserve(key).finally(() => pending--)))
            .then(value => { results = value.map(item => item?.state ?? null); completedAt = clock; })
            .catch(error => process.send({ error: String(error) }));
        }
        await flush();
        if (command === "advance") {
          for (;;) {
            const next = [...timers.values()].filter(timer => timer.at <= at).sort((a, b) => a.at - b.at)[0];
            if (!next) break;
            clock = Math.max(clock, next.at);
            timers.delete(next);
            next.run();
            await flush();
          }
        }
        if (command === "advance" || command === "elapse") clock = at;
        const state = registry.sqliteStore;
        process.send({ command, clock, pending, results, completedAt, admitted,
          reservations: Object.keys(registry.snapshot().heldDeliveries).length,
          writerHeld: state.writerHeld, inTransaction: state.db.inTransaction });
      } catch (error) { process.send({ error: String(error) }); }
    });
    process.send({ command: "ready" });
  `;
  type Observation = {
    command: string; clock: number; pending: number; results: Array<string | null> | null;
    completedAt: number | null; admitted: string[]; reservations: number;
    writerHeld: boolean; inTransaction: boolean; error?: string;
  };
  let receive: ((message: Observation) => void) | undefined;
  const ready = new Promise<Observation>(resolve => { receive = resolve; });
  const child = Bun.spawn([process.execPath, "-e", script,
    new URL("./registry.ts", import.meta.url).href,
    new URL("../pipelines/runtimeSwitchFence.ts", import.meta.url).href, filename, conversation.id], {
    stdin: "pipe", stdout: "ignore", stderr: "inherit",
    ipc(message: Observation) { receive?.(message); },
  });
  const bounded = async (reply: Promise<Observation>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const message = await Promise.race([reply, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("reservation child did not answer the parent handshake")), 5_000);
      })]);
      expect(message.error).toBeUndefined();
      return message;
    } finally { clearTimeout(timer); }
  };
  const request = async (command: string, at?: number) => {
    const reply = new Promise<Observation>(resolve => { receive = resolve; });
    child.send({ command, at });
    const message = await bounded(reply);
    expect(message.command).toBe(command);
    return message;
  };
  try {
    expect((await bounded(ready)).command).toBe("ready");
    await holder.hold();
    expect((await request("start")).pending).toBe(2);
    // This round trip is observed outside the process waiting for SQLite.
    expect((await request("ping")).pending).toBe(2);
    const beforeDeadline = await request("advance", 79);
    expect(beforeDeadline).toMatchObject({ clock: 79, pending: 2, results: null, reservations: 0 });
    // Release after the cutoff, before the caller can run its overdue retry.
    expect((await request("elapse", 81)).pending).toBe(2);
    await holder.release();
    const expired = await request("advance", 81);
    const expiredKeys = Object.values(registry.snapshot().heldDeliveries).map(row => row.clientMessageId);

    await holder.hold();
    const queued = await request("accept");
    await holder.release();
    const accepted = await request("advance", 86);
    const acceptedKeys = Object.values(registry.snapshot().heldDeliveries)
      .sort((left, right) => left.admissionSeq! - right.admissionSeq!)
      .map(row => row.clientMessageId);
    console.info(JSON.stringify({ case: "nested-reservation-bound", beforeDeadline, expired, expiredKeys,
      queued, accepted, acceptedKeys }));
    expect(expired).toMatchObject({
      clock: 81, pending: 0, results: [null, null], completedAt: 81,
      admitted: [], reservations: 0, writerHeld: false, inTransaction: false,
    });
    expect(expiredKeys).toEqual([]);
    expect(queued).toMatchObject({ pending: 2, results: null, reservations: 0 });
    expect(accepted).toMatchObject({
      pending: 0, results: ["assigned", "assigned"], admitted: ["first", "second"],
      reservations: 2, writerHeld: false, inTransaction: false,
    });
    expect(acceptedKeys).toEqual(["first", "second"]);
  } finally {
    // Kill only this recorded child, including a mutant stuck in synchronous SQLite.
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await holder.close();
    registry.close();
  }
});

test("real registry parse-cache counters follow replacement, deletion and retained owner lifetime", () => {
  const { open, conversation } = fixture();
  const reader = open();
  const totals = () => cacheSizes().caches.filter(row => row.owner === "agent/sqliteRegistryStore" && row.name.startsWith("rows."))
    .reduce((total, row) => ({ count: total.count + row.count, bytes: total.bytes + row.bytes }), { count: 0, bytes: 0 });
  const initial = totals();
  reader.readOnlySnapshot();
  const loaded = totals();
  expect(loaded.count).toBeGreaterThan(initial.count);
  expect(loaded.bytes).toBeGreaterThan(initial.bytes);
  reader.mutate(file => { file.conversations[conversation.id]!.continuityPaths.push("/sessions/telemetry-extra.jsonl"); }, false);
  reader.readOnlySnapshot();
  expect(totals().count).toBe(loaded.count);
  expect(totals().bytes).toBeGreaterThan(loaded.bytes);
  reader.mutate(file => { delete file.conversations[conversation.id]; }, false);
  reader.readOnlySnapshot();
  expect(totals().count).toBeLessThan(loaded.count);
  reader.close();
  // Retaining the closed store must not pin its mutable parse cache.
  expect(totals()).toEqual(initial);
});

test("JSON views equal the mutable reader, keep prior results immutable, and recover after a refused read", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-json-readonly-view-"));
  directories.push(directory);
  const filename = path.join(directory, "registry.json");
  fs.writeFileSync(filename, JSON.stringify({ version: 2, entries: {}, receipts: {}, conversations: {
    conversation_fixed: { id: "conversation_fixed", engine: "codex", generations: [{ id: "session-fixed", path: "/sessions/fixed.jsonl", accountId: "default" }] },
  } }));
  const reader = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
  try {
    const expected = structuredClone(reader.snapshot());
    const first = reader.readOnlySnapshot();
    expect(first).toEqual(expected);
    expect(Object.isFrozen(first.conversations.conversation_fixed!.generations)).toBe(true);
    expected.conversations.conversation_fixed!.generations[0]!.path = "/sessions/changed.jsonl";
    expect(first.conversations.conversation_fixed!.generations[0]!.path).toBe("/sessions/fixed.jsonl");
    const replacement = `${filename}.next`;
    fs.writeFileSync(replacement, JSON.stringify(expected));
    fs.renameSync(replacement, filename);
    expect(reader.readOnlySnapshot()).toEqual(reader.snapshot());
    expect(reader.readOnlySnapshot().conversations.conversation_fixed!.generations[0]!.path).toBe("/sessions/changed.jsonl");
    expect(first.conversations.conversation_fixed!.generations[0]!.path).toBe("/sessions/fixed.jsonl");
    fs.writeFileSync(filename, "{");
    expect(() => reader.readOnlySnapshot()).toThrow();
    fs.writeFileSync(filename, JSON.stringify(expected));
    expect(reader.readOnlySnapshot()).toEqual(reader.snapshot());
  } finally { reader.close(); }
});

test("metadata refresh shares immutable history and equals a fresh full read, including the next row change", () => {
  const { filename, open, kept } = fixture();
  const reader = open();
  const writer = open();
  const before = reader.readOnlySnapshot().file;
  const beforeRevision = before.engineRouting.codex.revision;
  for (let index = 1; index <= 3; index++) {
    writer.mutate(file => { file.engineRouting.codex = { activeAccountId: `account-${index}`, revision: index }; }, false);
    const query = Database.prototype.query;
    const historyReads: string[] = [];
    const reads = spyOn(Database.prototype, "query").mockImplementation((function (this: Database, sql: string, ...args: unknown[]) {
      if (/\bregistry_(?:rows|cold|archive)\b/.test(sql)) historyReads.push(sql);
      return query.call(this, sql, ...args as []);
    }) as typeof Database.prototype.query);
    let after!: RegistryFile;
    let revision!: number;
    try {
      const refreshed = reader.readOnlySnapshot();
      after = refreshed.file;
      revision = refreshed.revision;
      expect(reads).toHaveBeenCalled();
      expect(historyReads).toEqual([]);
    } finally { reads.mockRestore(); }
    expect(revision).toBe(writer.readOnlySnapshot().revision);
    expect(registryHasLookupIndex(after)).toBe(true);
    expect(registryRowsMatching(after, "receipts", "launchId", kept)).toEqual([before.receipts[kept]!]);
    const fresh = open();
    expect(after).toEqual(fresh.readOnlySnapshot().file);
    expect(after.receipts).toBe(before.receipts);
    expect(after.conversations).toBe(before.conversations);
    expect(Object.isFrozen(after.engineRouting.codex)).toBe(true);
    expect(before.engineRouting.codex.revision).toBe(beforeRevision);
  }
  writer.mutate(file => { file.receipts[kept]!.error = "row after metadata"; }, false);
  const fresh = open();
  expect(reader.readOnlySnapshot().file).toEqual(fresh.readOnlySnapshot().file);
  expect(reader.readOnlySnapshot().file.receipts[kept]?.error).toBe("row after metadata");
  writer.mutate(file => { file.receipts.engineRouting = { ...file.receipts[kept]!, launchId: "engineRouting", error: "metadata-named receipt" }; }, false);
  expect(reader.readOnlySnapshot().file.receipts.engineRouting?.error).toBe("metadata-named receipt");
  expect(reader.readOnlySnapshot().file).toEqual(open().readOnlySnapshot().file);
  const peer = new Database(filename);
  try { peer.run("INSERT INTO registry_meta(key,value) VALUES ('future_metadata','true')"); }
  finally { peer.close(); }
  expect(Object.hasOwn(reader.readOnlySnapshot().file, "future_metadata")).toBe(false);
  expect(reader.readOnlySnapshot().file).toEqual(open().readOnlySnapshot().file);
});

function attempt(write: () => void): boolean {
  try {
    write();
    return true;
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    return false;
  }
}

test("cooperative preparation publishes one complete frozen view and follows peer writes", async () => {
  const { open, filename, kept, delivery } = fixture();
  const store = open();
  const peer = open();
  const preparation = store.prepareReadOnlySnapshot();
  const concurrent = store.prepareReadOnlySnapshot();
  const prepared = await preparation;
  expect((await concurrent).file).toBe(prepared.file);
  expect(prepared.file).toEqual(peer.readOnlySnapshot().file);
  expect(store.readOnlySnapshot().file).toBe(prepared.file);
  expect(Object.isFrozen(prepared.file.receipts[kept])).toBe(true);
  expect(Object.isFrozen(prepared.file.heldDeliveries[delivery.id]?.command)).toBe(true);
  peer.mutate(file => { file.receipts[kept]!.error = "peer changed after preparation"; }, false);
  expect(store.readOnlySnapshot().file.receipts[kept]?.error).toBe("peer changed after preparation");
  expect(prepared.file.receipts[kept]?.error).toBeNull();
  const db = new Database(filename, { readonly: true });
  try {
    expect(db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM sqlite_master WHERE name IN
      ('registry_lookup_requestDigest','registry_lookup_supersedes_conversationId','registry_archive_request_digest','registry_archive_supersedes',
       'registry_lookup_structuredHost_kind','registry_archive_structured_host_kind')`).get()?.count).toBe(6);
  } finally { db.close(); }
});

test("a caller joining snapshot preparation sees its completed slices", async () => {
  const { open } = fixture();
  const store = open();
  let slices = 0;
  const preparation = store.prepareReadOnlySnapshot(undefined, { recoveryIndexes: false });
  const concurrent = store.prepareReadOnlySnapshot(undefined, {
    recoveryIndexes: false, onSlice: () => { slices++; },
  });
  expect((await concurrent).file).toBe((await preparation).file);
  expect(slices).toBeGreaterThan(0);
});

test("a prepared reader cooperatively rebuilds its view after a peer archives a row", async () => {
  const { open, kept } = fixture();
  const reader = open();
  const writer = open();
  const initial = await reader.prepareReadOnlySnapshot();
  const template = initial.file.receipts[kept]!;
  // Four header batches exercise the same cancellation, ordering and yield
  // contract without making synchronous fixture seeding dominate the test.
  writer.mutate(file => {
    for (let index = 0; index < 512; index++) {
      const id = `archived-receipt-${index}`;
      file.receipts[id] = { ...template, launchId: id, state: "failed", error: "archived history", createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(writer.archiveInactive(1)).toBe(1);
  const controller = new AbortController();
  const canceled = reader.prepareReadOnlySnapshot(controller.signal);
  setImmediate(() => controller.abort(new Error("retired warm refresh")));
  await expect(canceled).rejects.toThrow("retired warm refresh");
  for (let pass = 0; pass < 3; pass++) {
    expect(writer.archiveInactive(1)).toBe(1);
    const syncSnapshot = spyOn(SqliteAgentRegistryStore.prototype, "readOnlySnapshot");
    let yielded = false;
    const turn = new Promise<boolean>(resolve => setImmediate(() => { yielded = true; resolve(true); }));
    const started = performance.now();
    const refreshed = reader.prepareReadOnlySnapshot();
    let snapshot!: Awaited<typeof refreshed>;
    try {
      expect(await Promise.race([refreshed.then(() => false), turn])).toBe(true);
      expect(yielded).toBe(true);
      snapshot = await refreshed;
      expect(syncSnapshot).not.toHaveBeenCalled();
    } finally { syncSnapshot.mockRestore(); }
    const preparationSlices = performanceSpans.snapshot(started).records.filter(record =>
      record.kind === "sync" && ["registry.prepare.slice", "registry.headers"].includes(performanceSites[record.site]!));
    /* It yielded before its first slice (above); the replay of one archive
       move can then finish within a single measured slice. */
    expect(preparationSlices.length).toBeGreaterThan(0);
    expect(Object.keys(snapshot.file.receipts).filter(id => id.startsWith("archived-receipt-"))).toHaveLength(512);
    expect(Object.keys(snapshot.file.receipts).filter(id => id.startsWith("archived-receipt-")))
      .toEqual(Array.from({ length: 512 }, (_, index) => `archived-receipt-${index}`));
  }
  const snapshot = await reader.prepareReadOnlySnapshot();
  expect(Object.keys(snapshot.file.receipts)).toContain("archived-receipt-0");
  expect(snapshot.file.receipts["archived-receipt-0"]?.state).toBe("failed");
}, 30_000);

test("held prepared views keep lazy archived payloads and indexes alive across repeated refreshes", async () => {
  const { open, kept } = fixture();
  const reader = open();
  const writer = open();
  const seeded = reader.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let index = 0; index < 4; index++) {
      const id = `held-archive-${index}`;
      file.receipts[id] = { ...seeded, launchId: id, state: "failed", error: `original-${index}`, createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(writer.archiveInactive(2)).toBe(2);
  const held = await reader.prepareReadOnlySnapshot();

  for (let index = 0; index < 3; index++) {
    writer.mutate(file => { file.receipts[kept]!.error = `peer-${index}`; }, false);
    await reader.prepareReadOnlySnapshot();
  }

  expect(held.file.receipts["held-archive-0"]?.error).toBe("original-0");
  expect(registryRowsMatching(held.file, "receipts", "launchId", "held-archive-0").map(row => row.error))
    .toEqual(["original-0"]);
  expect((await reader.prepareReadOnlySnapshot()).file.receipts[kept]?.error).toBe("peer-2");
});

test("a retained archived collection keeps its retired reader alive after its root is collected", async () => {
  const { open, kept } = fixture();
  const reader = open();
  const writer = open();
  const seed = reader.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let index = 0; index < 8; index++) {
      const id = `retained-collection-${index}`;
      file.receipts[id] = { ...seed, launchId: id, state: "failed", error: `receipt-${index}`, createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(writer.archiveInactive(8)).toBeGreaterThan(0);
  // Reading a WeakRef keeps its target alive until the task ends, so a
  // collection in the same task could never release the root. The test sees
  // the root only through its own finalization callback.
  let rootCollected = false;
  const observer = new FinalizationRegistry<void>(() => { rootCollected = true; });
  const retained = await (async () => {
    const view = await reader.prepareReadOnlySnapshot();
    observer.register(view.file, undefined);
    return { collection: view.file.receipts };
  })();
  writer.mutate(file => { file.receipts[kept]!.error = "new generation"; }, false);
  await reader.prepareReadOnlySnapshot();
  const nextTask = () => new Promise<void>(resolve => setImmediate(resolve));
  // An unreferenced root can stay marked across any number of immediate turns
  // and is released by the collection after a timer turn, so each round takes
  // both, under a deadline that names the rounds it reached.
  const deadline = performance.now() + 10_000;
  let rounds = 0;
  while (!rootCollected && performance.now() < deadline) {
    rounds++;
    await nextTask();
    await new Promise<void>(resolve => setTimeout(resolve, 1));
    Bun.gc(true);
    await nextTask();
  }
  expect({ rootCollected, rounds }).toEqual({ rootCollected: true, rounds: expect.any(Number) });
  // The store's finalizer for the same root is queued by the same collection.
  for (let turn = 0; turn < 3; turn++) await nextTask();
  expect(retained.collection["retained-collection-0"]?.error).toBe("receipt-0");
}, 30_000);

test.skipIf(process.platform !== "linux")("retired prepared readers release their connections after peer writes", async () => {
  const { open, kept, filename } = fixture();
  const reader = open();
  const writer = open();
  const handles = () => fs.readdirSync("/proc/self/fd").filter(fd => {
    try { return fs.readlinkSync(`/proc/self/fd/${fd}`) === filename; } catch { return false; }
  }).length;
  const collect = async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 1));
    Bun.gc(true);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await reader.prepareReadOnlySnapshot();
  const baseline = handles();
  for (let index = 0; index < 3; index++) {
    // The second mutable snapshot installs the writer snapshot cache on the
    // prepared reader; that cache must not pin a retired view either.
    reader.snapshot();
    reader.snapshot();
    writer.mutate(file => { file.receipts[kept]!.error = `peer-write-${index}`; }, false);
    await reader.prepareReadOnlySnapshot();
    await collect();
  }
  // The async call's most recent view may still be held until its job ends.
  // Earlier generations must all release their connections.
  const deadline = performance.now() + 5_000;
  do { await collect(); } while (handles() > baseline + 1 && performance.now() < deadline);
  expect(handles()).toBeLessThanOrEqual(baseline + 1);
}, 30_000);

test("a held mutable snapshot survives retirement of its prepared reader", async () => {
  const { open, kept } = fixture();
  const reader = open();
  const writer = open();
  await reader.prepareReadOnlySnapshot();
  const held = reader.snapshot().file;
  reader.snapshot();
  writer.mutate(file => { file.receipts[kept]!.error = "peer updated"; }, false);
  const refreshed = await reader.prepareReadOnlySnapshot();
  expect(refreshed.file.receipts[kept]?.error).toBe("peer updated");
  expect(held.receipts[kept]?.error).toBeNull();
  held.receipts[kept]!.error = "local edit";
  expect(held.receipts[kept]?.error).toBe("local edit");
  expect(reader.readOnlySnapshot().file.receipts[kept]?.error).toBe("peer updated");
});

test("retired prepared readers release hydrated archive rows after their views are dropped", async () => {
  const { open, kept } = fixture();
  const reader = open(), writer = open();
  const seed = writer.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let i = 0; i < 32; i++) {
      const id = `hydrated-archive-${i}`;
      file.receipts[id] = { ...seed, launchId: id, state: "failed", error: "x".repeat(32_768), createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(writer.archiveInactive(32)).toBe(32);
  const count = () => cacheSizes().caches.filter(row => row.owner === "agent/sqliteRegistryStore" && row.name === "cold-stable")
    .reduce((sum, row) => sum + row.count, 0);
  const initial = count();
  for (let generation = 0; generation < 6; generation++) {
    await (async () => {
      const view = await reader.prepareReadOnlySnapshot();
      for (let i = 0; i < 32; i++) expect(view.file.receipts[`hydrated-archive-${i}`]?.error?.length).toBe(32_768);
    })();
    writer.mutate(file => { file.receipts[kept]!.error = `generation-${generation}`; }, false);
  }
  await reader.prepareReadOnlySnapshot();
  const deadline = performance.now() + 5_000;
  do {
    await new Promise(resolve => setTimeout(resolve, 1));
    Bun.gc(true);
    await new Promise(resolve => setImmediate(resolve));
  } while (count() > initial + 32 && performance.now() < deadline);
  expect(count() - initial).toBeLessThanOrEqual(32);
}, 30_000);

test("held prepared generations share a bounded cache of unchanged archived payloads", async () => {
  const { open, kept } = fixture();
  const reader = open(), writer = open();
  const seed = writer.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let i = 0; i < 32; i++) {
      const id = `shared-archive-${i}`;
      file.receipts[id] = { ...seed, launchId: id, state: "failed", error: "x".repeat(32_768), createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(writer.archiveInactive(32)).toBe(32);
  const count = () => cacheSizes().caches.filter(row => row.owner === "agent/sqliteRegistryStore" && row.name === "cold-stable")
    .reduce((sum, row) => sum + row.count, 0);
  const initial = count(), held: RegistryFile[] = [];
  for (let generation = 0; generation < 6; generation++) {
    const view = (await reader.prepareReadOnlySnapshot()).file;
    held.push(view);
    for (let i = 0; i < 32; i++) expect(view.receipts[`shared-archive-${i}`]?.error?.length).toBe(32_768);
    writer.mutate(file => { file.receipts[kept]!.error = `generation-${generation}`; }, false);
  }
  expect(count() - initial).toBeLessThanOrEqual(32);
  for (const [generation, view] of held.entries()) {
    expect(view.receipts[kept]?.error).toBe(generation === 0 ? null : `generation-${generation - 1}`);
    expect(view.receipts["shared-archive-0"]?.error?.length).toBe(32_768);
  }
});

test("held prepared generations share unchanged hot rows and release retired parse caches", async () => {
  const { open, kept, removed } = fixture();
  const writer = open(), reader = open();
  writer.mutate(file => { file.receipts[removed]!.error = "x".repeat(32_768); }, false);
  const count = () => cacheSizes().caches.filter(row => row.owner === "agent/sqliteRegistryStore" && row.name.startsWith("rows."))
    .reduce((sum, row) => sum + row.count, 0);
  const held: RegistryFile[] = [];
  let firstCount = 0;
  for (let generation = 0; generation < 6; generation++) {
    const view = (await reader.prepareReadOnlySnapshot()).file;
    held.push(view);
    writer.mutate(file => { file.receipts[kept]!.error = `generation-${generation}`; }, false);
    if (!generation) firstCount = count();
  }
  // Old immutable results stay readable without owning another parse cache
  // or another frozen copy of every unchanged hot row.
  expect(count()).toBeLessThanOrEqual(firstCount);
  for (const [generation, view] of held.entries()) {
    expect(view.receipts[kept]?.error).toBe(generation ? `generation-${generation - 1}` : null);
    expect(view.receipts[removed]).toBe(held[0]!.receipts[removed]);
    expect(view.receipts[removed]?.error?.length).toBe(32_768);
    expect(Object.isFrozen(view.receipts[removed])).toBe(true);
  }
});

test("prepared hot-row reuse observes receipt backfill when only its conversation changes", async () => {
  const { open, kept, conversation, filename } = fixture();
  const writer = open(), reader = open();
  const snapshot = writer.readOnlySnapshot().file;
  const receipt = { ...snapshot.receipts[kept]!, conversationId: conversation.id,
    transport: "structured", state: "completed", artifactLifecycle: "pending",
    artifactPath: "/sessions/backfill-later.jsonl", completionMode: "observed-completed" };
  const original = structuredClone(snapshot.conversations[conversation.id]!);
  const db = new Database(filename);
  try {
    const update = db.query("UPDATE registry_rows SET value_json=? WHERE collection=? AND row_key=?");
    update.run(JSON.stringify(receipt), "receipts", kept);
    const before = (await reader.prepareReadOnlySnapshot()).file;
    expect(before.receipts[kept]?.artifactLifecycle).toBe("pending");
    const changed = structuredClone(original);
    changed.generations[0]!.path = receipt.artifactPath;
    update.run(JSON.stringify(changed), "conversations", conversation.id);
    const after = (await reader.prepareReadOnlySnapshot()).file;
    expect(after.receipts[kept]?.artifactLifecycle).toBe("materialized");
    expect(before.receipts[kept]?.artifactLifecycle).toBe("pending");
    update.run(JSON.stringify(original), "conversations", conversation.id);
    expect((await reader.prepareReadOnlySnapshot()).file.receipts[kept]?.artifactLifecycle).toBe("pending");
    expect(after.receipts[kept]?.artifactLifecycle).toBe("materialized");
  } finally { db.close(); }
});

test("prepared readers reuse immutable archive projections and refresh a new archive version", async () => {
  const { open, kept, removed } = fixture();
  const writer = open(), reader = open();
  writer.mutate(file => {
    file.receipts[removed]!.state = "failed";
    file.receipts[removed]!.createdAt = "2020-01-01T00:00:00Z";
  }, false);
  expect(writer.archiveInactive(32)).toBeGreaterThan(0);
  const held = (await reader.prepareReadOnlySnapshot()).file;
  const query = Database.prototype.query;
  let projections = 0;
  const observed = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
    if (sql.includes("AS claims,")) projections++;
    return query.call(this, sql);
  } as typeof query);
  try {
    writer.mutate(file => { file.receipts[kept]!.error = "changed hot receipt"; }, false);
    projections = 0;
    const next = (await reader.prepareReadOnlySnapshot()).file;
    expect(projections).toBe(0);
    expect(next.receipts[kept]?.error).toBe("changed hot receipt");
    expect(held.receipts[kept]?.error).toBeNull();
    writer.mutate(file => { file.receipts[removed]!.error = "new archived version"; }, false);
    expect(writer.archiveInactive(32)).toBeGreaterThan(0);
    projections = 0;
    const updated = (await reader.prepareReadOnlySnapshot()).file;
    expect(projections).toBeGreaterThan(0);
    expect(updated.receipts[removed]?.error).toBe("new archived version");
    expect(held.receipts[removed]?.error).toBeNull();
  } finally { observed.mockRestore(); }
});

test("projection handoff stops within a slice when its last caller cancels", async () => {
  const { open, kept, filename } = fixture();
  const writer = open(), reader = open();
  const seed = writer.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let index = 0; index < 512; index++) {
      const launchId = `cancel-history-${index}`;
      file.receipts[launchId] = { ...structuredClone(seed), launchId,
        state: "failed", createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(writer.archiveInactive(1000)).toBeGreaterThanOrEqual(512);
  await reader.prepareReadOnlySnapshot();
  const internal = reader as unknown as { preparedReader: { coldRowProjections: Map<number, unknown> } };
  const projections = internal.preparedReader.coldRowProjections;
  const controller = new AbortController();
  let copied = 0;
  Object.defineProperty(projections, Symbol.iterator, { configurable: true, value: function* (this: Map<number, unknown>) {
    for (const item of Map.prototype.entries.call(this)) {
      if (++copied === 1) controller.abort(new Error("projection caller cancelled"));
      yield item;
    }
  } });
  // A journal that no longer reaches the published view hands the
  // projections to a new reader. (A burst the journal still names is
  // replayed on the published reader and copies nothing.)
  for (let commit = 0; commit < 256; commit++) {
    writer.mutate(file => {
      const launchId = `cancel-burst-${commit}`;
      file.receipts[launchId] = { ...structuredClone(seed), launchId, error: `generation ${commit}` };
    }, false);
  }
  writer.mutate(file => { file.receipts[kept]!.error = "next generation"; }, false);
  trimJournal(filename);
  try {
    await expect(reader.prepareReadOnlySnapshot(controller.signal)).rejects.toThrow("projection caller cancelled");
    expect(copied).toBeGreaterThan(0);
    expect(copied - 1).toBeLessThanOrEqual(128);
  } finally { Reflect.deleteProperty(projections, Symbol.iterator); }
  expect((await reader.prepareReadOnlySnapshot()).file.receipts[kept]?.error).toBe("next generation");
});

test("the first keyed archived read visits only its requested payload", async () => {
  const { open, kept, filename } = fixture();
  const reads: Array<[string, number]> = [];
  const writer = open();
  const seed = writer.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let index = 0; index < 128; index++) {
      const id = `keyed-archive-${index}`;
      file.receipts[id] = { ...seed, launchId: id, state: "failed", error: `payload-${index}`, createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(writer.archiveInactive(128)).toBeGreaterThan(0);
  const coldReader = new SqliteAgentRegistryStore(filename,
    { readOnly: true, normalize: normalizeRegistry,
      initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
      onRowPayloadRead: (collection,count) => reads.push([collection,count]) });
  stores.push(coldReader);
  const view = await coldReader.prepareReadOnlySnapshot();
  reads.length = 0;
  expect(view.file.receipts["keyed-archive-73"]?.error).toBe("payload-73");
  expect(reads).toEqual([["receipts",1]]);
});

test("deferred cold-key initialization moves the first session view onto cooperative preparation", async () => {
  const { open, filename, kept } = fixture();
  const seed = open();
  const template = seed.readOnlySnapshot().file.receipts[kept]!;
  seed.mutate(file => {
    for (let index = 0; index < 640; index++) {
      const id = `cold-session-receipt-${index}`;
      file.receipts[id] = { ...template, launchId: id, state: "failed", error: "cold session history", createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(seed.archiveInactive(1)).toBe(1);
  seed.close();
  stores.splice(stores.indexOf(seed), 1);
  const deferred = new SqliteAgentRegistryStore(filename, {
    deferColdKeyInitialization: true, normalize: normalizeRegistry,
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
  });
  stores.push(deferred);
  expect((deferred as unknown as { db: Database }).db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(0);
  let yielded = false;
  const turn = new Promise<boolean>(resolve => setImmediate(() => { yielded = true; resolve(true); }));
  const preparation = deferred.prepareReadOnlySnapshot();
  expect(await Promise.race([preparation.then(() => false), turn])).toBe(true);
  const snapshot = await preparation;
  expect(snapshot.file.receipts["cold-session-receipt-0"]?.state).toBe("failed");
  expect(yielded).toBe(true);
});

test("hot operation owners normalize in bounded batches and retain hydrated values", async () => {
  const { open } = fixture();
  const reader = open();
  const template = Object.values(reader.readOnlySnapshot().file.deliveryOperationOwners)[0]!;
  reader.mutate(file => {
    for (let index = 0; index < 128; index++) {
      const operationId = `batch-owner-${index}`;
      file.deliveryOperationOwners[operationId] = {
        ...template,
        deliveryId: `batch-missing-delivery-${index}`,
        requestDigest: `batch-digest-${index}`,
        command: { ...template.command, operationId },
      };
    }
  }, false);
  const started = performance.now();
  const prepared = await reader.prepareReadOnlySnapshot();
  const normalized = performanceSpans.snapshot(started).records.filter(record =>
    record.kind === "sync" && performanceSites[record.site] === "registry.prepare.normalize");
  expect(normalized.reduce((count, record) => count + record.count, 0)).toBeGreaterThanOrEqual(3);
  expect(normalized.reduce((rows, record) => rows + record.rows, 0)).toBe(129);
  expect(Object.keys(prepared.file.deliveryOperationOwners).filter(id => id.startsWith("batch-owner-")).length).toBe(128);
  expect(prepared.file.deliveryOperationOwners["batch-owner-127"]?.command.operationId).toBe("batch-owner-127");
});

test("cooperative cold headers use an iterator and retain ordered rows after restart", async () => {
  const { open, filename, kept } = fixture();
  const store = open();
  const template = store.readOnlySnapshot().file.receipts[kept]!;
  store.mutate(file => {
    for (let index = 0; index < 750; index++) {
      const id = `ordered-receipt-${index}`;
      file.receipts[id] = { ...template, launchId: id, state: "failed", error: "synthetic terminal history", createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  expect(store.archiveInactive(1024)).toBeGreaterThan(128);
  const expected = new Database(filename, { readonly: true });
  let keys: string[];
  try {
    keys = expected.query<{ row_key: string }, []>("SELECT row_key FROM registry_records WHERE collection='receipts' ORDER BY row_order").all().map(row => row.row_key);
    const plan = expected.query<{ detail: string }, []>("EXPLAIN QUERY PLAN SELECT c.collection,c.row_key,c.archive_id,a.row_order FROM registry_cold c JOIN registry_archive a ON a.id=c.archive_id").all();
    expect(plan.some(row => row.detail.includes("TEMP B-TREE"))).toBe(false);
    expect(plan.some(row => row.detail.includes("SEARCH a USING INTEGER PRIMARY KEY"))).toBe(true);
  }
  finally { expected.close(); }
  const query = Database.prototype.prepare;
  let iterations = 0;
  const probe = spyOn(Database.prototype, "prepare").mockImplementation(function(this: Database, sql: string) {
    const statement = query.call(this, sql);
    if (sql.startsWith("SELECT c.collection,c.row_key,c.archive_id")) {
      expect(sql).not.toContain("ORDER BY");
      const iterate = statement.iterate.bind(statement);
      statement.all = () => { throw Error("unbounded cold header materialization"); };
      statement.iterate = (...args: never[]) => { iterations++; return iterate(...args); };
    }
    return statement;
  } as typeof query);
  try {
    const view = await store.prepareReadOnlySnapshot();
    expect(Object.keys(view.file.receipts)).toEqual(keys);
    expect(iterations).toBe(1);
    const reopened = new SqliteAgentRegistryStore(filename, { readOnly: true, normalize: normalizeRegistry, initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }) });
    stores.push(reopened);
    expect((await reopened.prepareReadOnlySnapshot()).file).toEqual(view.file);
    expect(iterations).toBe(2);
  } finally { probe.mockRestore(); }
});

test("registry reads label cold loads and resumed preparation, including a failed preparation and retry", async () => {
  const { open, filename } = fixture();
  open();
  const labels: Array<string | undefined> = [];
  let refuse = false;
  const reader = new SqliteAgentRegistryStore(filename, { readOnly: true, normalize: normalizeRegistry, initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {} }),
    onSnapshotLoad: () => { labels.push(viewerLoopMonitor.current()); if (refuse) throw Error("refused read"); } });
  stores.push(reader);
  reader.readOnlySnapshot();
  refuse = true;
  await expect(reader.prepareReadOnlySnapshot()).rejects.toThrow("refused read");
  refuse = false;
  await reader.prepareReadOnlySnapshot();
  expect(labels).toEqual(["registry.read", "registry.prepare", "registry.prepare"]);
});

test("recovery index preparation yields while a peer owns the writer", async () => {
  const { open, filename } = fixture();
  const store = open();
  const peer = new Database(filename);
  peer.exec("BEGIN IMMEDIATE");
  let settled = false;
  const preparing = store.prepareRecoveryIndexes().finally(() => { settled = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(settled).toBe(false);
  } finally {
    peer.exec("ROLLBACK");
    peer.close();
    await preparing;
  }
  expect(settled).toBe(true);
});

test("an aborted preparation leaves keyed reads and the next preparation usable", async () => {
  const { open, kept } = fixture();
  const store = open();
  const controller = new AbortController();
  controller.abort(new Error("retired preparation"));
  await expect(store.prepareReadOnlySnapshot(controller.signal)).rejects.toThrow("retired preparation");
  expect(store.read(file => file.receipts[kept]?.launchId)).toBe(kept);
  expect((await store.prepareReadOnlySnapshot()).file.receipts[kept]?.launchId).toBe(kept);
});

/* Startup, restoration and settlement share one preparation, each under its
   own deadline. A background reader whose deadline passes leaves it; the work
   stops only once every reader waiting on it has left. 512 receipts keep the
   shared work in flight across several yielded slices. */
async function sharedPreparationFixture() {
  const { open, kept } = fixture();
  const seed = open();
  seed.mutate(file => {
    for (let index = 0; index < 512; index++) {
      file.receipts[`bulk-${index}`] = { ...file.receipts[kept]!, launchId: `bulk-${index}` };
    }
  }, false);
  let loads = 0;
  let started!: () => void;
  const loadStarted = new Promise<void>(resolve => { started = resolve; });
  const store = open({ onSnapshotLoad: () => { loads++; started(); } });
  loads = 0;
  const drainMicrotasks = async () => { for (let turn = 0; turn < 3; turn++) await Promise.resolve(); };
  return { store, loadStarted, loads: () => loads, drainMicrotasks };
}

for (const order of ["expired reader started first", "expired reader joined second"] as const) {
  test(`an expired reader leaves the shared preparation and the unexpired reader completes it (${order})`, async () => {
    const { store, loadStarted, loads, drainMicrotasks } = await sharedPreparationFixture();
    const expired = new AbortController();
    const unexpired = new AbortController();
    const prepare = (signal: AbortSignal) => store.prepareReadOnlySnapshot(signal, { recoveryIndexes: false });
    let expiredRead: Promise<unknown>, unexpiredRead: Promise<Awaited<ReturnType<typeof prepare>>>;
    if (order === "expired reader started first") {
      expiredRead = prepare(expired.signal);
      await loadStarted;
      unexpiredRead = prepare(unexpired.signal);
    } else {
      unexpiredRead = prepare(unexpired.signal);
      await loadStarted;
      expiredRead = prepare(expired.signal);
    }
    let unexpiredSettled = false;
    void unexpiredRead.then(() => { unexpiredSettled = true; }, () => { unexpiredSettled = true; });
    await drainMicrotasks();
    expired.abort(new Error("restoration owner expired"));
    await expect(expiredRead).rejects.toThrow("restoration owner expired");
    // The expired reader left while the shared work was still in flight.
    expect(unexpiredSettled).toBe(false);
    const prepared = await unexpiredRead;
    expect(prepared.file.receipts["bulk-511"]?.launchId).toBe("bulk-511");
    expect(loads()).toBe(1);
  });
}

test("when every reader of a shared preparation expires, the work stops unpublished and the next reader prepares afresh", async () => {
  const { store, loadStarted, loads, drainMicrotasks } = await sharedPreparationFixture();
  const first = new AbortController();
  const second = new AbortController();
  const firstRead = store.prepareReadOnlySnapshot(first.signal, { recoveryIndexes: false });
  await loadStarted;
  const secondRead = store.prepareReadOnlySnapshot(second.signal, { recoveryIndexes: false });
  await drainMicrotasks();
  second.abort(new Error("second reader expired"));
  await expect(secondRead).rejects.toThrow("second reader expired");
  first.abort(new Error("first reader expired"));
  await expect(firstRead).rejects.toThrow("first reader expired");
  expect(loads()).toBe(1);
  const fresh = await store.prepareReadOnlySnapshot(undefined, { recoveryIndexes: false });
  expect(fresh.file.receipts["bulk-0"]?.launchId).toBe("bulk-0");
  expect(loads()).toBe(2);
});

test("closing the owner during asynchronous preparation refuses publication", async () => {
  const { open } = fixture();
  const store = open();
  const preparing = store.prepareReadOnlySnapshot();
  store.close();
  await expect(preparing).rejects.toThrow();
  const replacement = open();
  expect((await replacement.prepareReadOnlySnapshot()).file.version).toBe(2);
});

test("structured host lookup keeps a held view through peer deletion and replacement", async () => {
  const { open } = fixture();
  const store = open();
  const peer = open();
  await store.prepareRecoveryIndexes();
  const entry: RegistryFile["entries"][string] = {
    key: { engine: "codex", sessionId: "indexed-host" }, artifactPath: "/sessions/indexed-host.jsonl",
    cwd: "/repo", accountId: null, status: "dead", host: null, claimOwner: null, claimEpoch: 0, pendingAction: null,
    updatedAt: "2020-01-01T00:00:00Z",
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:released", process: null, eventCursor: 0,
      protocolVersion: null, writerClaimEpoch: 0, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
  };
  store.mutate(file => { file.entries["codex:indexed-host"] = entry; }, false);
  const held = store.readOnlySnapshot().file;
  const hosts = (file: RegistryFile) => registryRowsMatching(file, "entries", "structuredHost.kind", "codex-app-server")
    .map(row => row.key.sessionId);
  peer.mutate(file => {
    delete file.entries["codex:indexed-host"];
    file.entries["codex:replacement-host"] = { ...entry, key: { engine: "codex", sessionId: "replacement-host" } };
  }, false);
  expect(hosts(held)).toEqual(["indexed-host"]);
  expect(hosts(store.readOnlySnapshot().file)).toEqual(["replacement-host"]);
  peer.mutate(file => { file.entries["codex:replacement-host"]!.structuredHost = undefined; }, false);
  expect(hosts(store.readOnlySnapshot().file)).toEqual([]);
  expect(hosts(held)).toEqual(["indexed-host"]);
});

test("preparation applies a peer commit and never publishes the stale transaction", async () => {
  const { open, filename, kept } = fixture();
  const writer = open();
  let changed = false;
  const reader = new SqliteAgentRegistryStore(filename, {
    normalize: normalizeRegistry, readOnly: true,
    initialSnapshot: () => { throw new Error("existing fixture required"); },
    onRowPayloadRead: () => {
      if (changed) return;
      changed = true;
      writer.mutate(file => { file.receipts[kept]!.error = "peer committed during preparation"; }, false);
    },
  });
  stores.push(reader);
  const prepared = await reader.prepareReadOnlySnapshot();
  expect(changed).toBe(true);
  expect(prepared.file.receipts[kept]?.error).toBe("peer committed during preparation");
  const abort = new AbortController(); abort.abort(new Error("retired cached reader"));
  await expect(reader.prepareReadOnlySnapshot(abort.signal)).rejects.toThrow("retired cached reader");
});

test("preparation completes under sustained peer commits and refreshes from their journal", async () => {
  const { open, filename, kept } = fixture();
  const writer = open();
  let writing = true, writes = 0, loads = 0;
  const reader = new SqliteAgentRegistryStore(filename, {
    normalize: normalizeRegistry, readOnly: true,
    initialSnapshot: () => { throw new Error("existing fixture required"); },
    onSnapshotLoad: () => { loads++; },
    onRowPayloadRead: (_collection, count) => {
      if (!writing || !count) return;
      writes++;
      writer.mutate(file => { file.receipts[kept]!.error = `peer revision ${writes}`; }, false);
    },
  });
  stores.push(reader);
  try { await reader.prepareReadOnlySnapshot(); }
  finally { writing = false; }
  expect(writes).toBeGreaterThan(1);
  expect(loads).toBe(1);
  expect(reader.readOnlySnapshot().file.receipts[kept]?.error).toBe(`peer revision ${writes}`);
});

test("a reader cannot replace a collection of the shared view, even through the loader's accessor", () => {
  const { open, kept } = fixture();
  const store = open();
  const view = store.readOnlySnapshot().file;
  /* The regression: a frozen loaded file still ran its accessor's setter. */
  expect(attempt(() => { (view as { receipts: RegistryFile["receipts"] }).receipts = {}; })).toBe(false);
  expect(attempt(() => { (view as { conversationRevision: unknown }).conversationRevision = {}; })).toBe(false);
  expect(Object.getOwnPropertyDescriptor(view, "receipts")).toMatchObject({ writable: false, configurable: false });
  expect(store.readOnlySnapshot().file.receipts[kept]).toBeDefined();
});

test("a reader cannot add, replace or delete a row, or change a meta value, of the shared view", () => {
  const { open, kept, conversation } = fixture();
  const store = open();
  const view = store.readOnlySnapshot().file;
  const receipt = view.receipts[kept]!;
  expect(attempt(() => { view.receipts["receipt-added-by-a-reader"] = receipt; })).toBe(false);
  expect(attempt(() => { view.receipts[kept] = { ...receipt, error: "replaced by a reader" }; })).toBe(false);
  expect(attempt(() => { delete view.receipts[kept]; })).toBe(false);
  expect(attempt(() => { delete view.conversations[conversation.id]; })).toBe(false);
  expect(attempt(() => { view.engineRouting.codex.revision += 1; })).toBe(false);
  expect(attempt(() => { view.conversationRevision.codex += 1; })).toBe(false);

  const next = store.readOnlySnapshot().file;
  expect(next).toBe(view);
  expect(Object.keys(next.receipts)).not.toContain("receipt-added-by-a-reader");
  expect(next.receipts[kept]).toBe(receipt);
  expect(next.conversations[conversation.id]).toBeDefined();
  expect(next.engineRouting.codex.revision).toBe(store.snapshot().file.engineRouting.codex.revision);
});

test("a reader cannot change a row's own fields or anything nested in it, and the next reader keeps the originals", () => {
  const { open, kept, conversation, delivery } = fixture();
  const store = open();
  const view = store.readOnlySnapshot().file;
  const receipt = view.receipts[kept]!;
  const row = view.conversations[conversation.id]!;
  const held = view.heldDeliveries[delivery.id]!;
  const originalPath = row.generations[0]!.path;
  const originalOperation = held.command.operationId;

  /* The review's reproduction: each of these used to land in the next read. */
  expect(attempt(() => { receipt.error = "reader-corruption"; })).toBe(false);
  expect(attempt(() => { row.generations[0]!.path = "/sessions/reader-corruption.jsonl"; })).toBe(false);
  expect(attempt(() => { held.command.operationId = "reader-corruption"; })).toBe(false);
  expect(attempt(() => { (held.command as { text?: string }).text = "reader-corruption"; })).toBe(false);
  expect(attempt(() => { held.text = "reader-corruption"; })).toBe(false);
  expect(attempt(() => { row.generations.push(row.generations[0]!); })).toBe(false);
  expect(attempt(() => { row.continuityPaths.push("/sessions/reader-corruption.jsonl"); })).toBe(false);
  expect(attempt(() => { row.generations.splice(0, 1); })).toBe(false);
  expect(attempt(() => { delete (held.command as { kind?: string }).kind; })).toBe(false);
  for (const value of [receipt, row, row.generations, row.generations[0], held, held.command]) {
    expect(Object.isFrozen(value)).toBe(true);
  }

  const next = store.readOnlySnapshot().file;
  expect(next.receipts[kept]?.error).toBeNull();
  expect(next.conversations[conversation.id]?.generations).toHaveLength(1);
  expect(next.conversations[conversation.id]?.generations[0]?.path).toBe(originalPath);
  expect(next.heldDeliveries[delivery.id]?.command).toEqual(store.snapshot().file.heldDeliveries[delivery.id]!.command);
  expect(next.heldDeliveries[delivery.id]?.command.operationId).toBe(originalOperation);
  expect(next.heldDeliveries[delivery.id]?.text).toBe("held for the view");
});

test("the store's parse cache stays its own: the view shares no object with it, and a write still edits the row", () => {
  const { open, kept, conversation } = fixture();
  const store = open();
  const view = store.readOnlySnapshot().file;
  const viewObjects = new Set<unknown>();
  const walk = (value: unknown) => {
    if (value === null || typeof value !== "object" || viewObjects.has(value)) return;
    viewObjects.add(value);
    for (const child of Object.values(value)) walk(child);
  };
  walk(view);
  const parsed = (store as unknown as { rowCache: Map<string, Map<string, { parsed: unknown }>> }).rowCache;
  for (const rows of parsed.values()) {
    for (const { parsed: row } of rows.values()) {
      const shared: unknown[] = [];
      const visit = (value: unknown) => {
        if (value === null || typeof value !== "object") return;
        if (viewObjects.has(value)) shared.push(value);
        /* Freezing the view freezes none of these. (Under test the cache
           freezes its own parses, to prove nothing writes to them.) */
        for (const child of Object.values(value)) visit(child);
      };
      visit(row);
      expect(shared).toEqual([]);
    }
  }

  store.mutate((file) => {
    file.receipts[kept]!.error = "written after a read";
    file.conversations[conversation.id]!.continuityPaths.push("/sessions/written-after-a-read.jsonl");
  }, false);
  const next = store.readOnlySnapshot().file;
  expect(next.receipts[kept]?.error).toBe("written after a read");
  expect(next.conversations[conversation.id]?.continuityPaths).toContain("/sessions/written-after-a-read.jsonl");
  expect(Object.isFrozen(next.conversations[conversation.id]?.continuityPaths)).toBe(true);
  expect(view.receipts[kept]?.error).toBeNull();
  expect(view.conversations[conversation.id]?.continuityPaths).not.toContain("/sessions/written-after-a-read.jsonl");
});

test("a write built from a view row can still be edited inside its mutation, and the view stays as it was", () => {
  const { open, kept, conversation } = fixture();
  const store = open();
  const view = store.readOnlySnapshot().file;
  const row = view.conversations[conversation.id]!;
  const path = row.generations[0]!.path;
  const revision = view.engineRouting.codex.revision;

  /* `upsert({ ...view.entries[id], … })` is how a writer reaches this: the
     spread is new, everything nested in it is the view's own frozen object. */
  store.mutate((file) => {
    file.conversations[conversation.id] = { ...row, pinnedAccountId: "spread-from-the-view" };
    file.conversations[conversation.id]!.generations[0]!.path = "/sessions/edited-in-the-mutation.jsonl";
    file.conversations[conversation.id]!.continuityPaths.push("/sessions/pushed-in-the-mutation.jsonl");
    file.receipts[kept]!.launchProfile = view.receipts[kept]!.launchProfile;
    file.receipts[kept]!.launchProfile!.title = "edited in the mutation";
    file.engineRouting = view.engineRouting;
    file.engineRouting.codex.revision += 1;
  }, false);

  const next = store.readOnlySnapshot().file;
  expect(next.conversations[conversation.id]?.pinnedAccountId).toBe("spread-from-the-view");
  expect(next.conversations[conversation.id]?.generations[0]?.path).toBe("/sessions/edited-in-the-mutation.jsonl");
  expect(next.conversations[conversation.id]?.continuityPaths).toContain("/sessions/pushed-in-the-mutation.jsonl");
  expect(next.receipts[kept]?.launchProfile?.title).toBe("edited in the mutation");
  expect(next.engineRouting.codex.revision).toBe(revision + 1);
  expect(row.generations[0]!.path).toBe(path);
  expect(row.continuityPaths).not.toContain("/sessions/pushed-in-the-mutation.jsonl");
  expect(view.receipts[kept]?.launchProfile?.title).toBe("Kept receipt");
  expect(view.engineRouting.codex.revision).toBe(revision);
});

test("a reload copies only the rows whose decided value changed", () => {
  const { open, kept, removed, conversation, delivery } = fixture();
  const reader = open();
  const writer = open();
  const before = reader.readOnlySnapshot().file;

  writer.mutate((file) => { file.receipts[kept]!.error = "written elsewhere"; }, false);
  const after = reader.readOnlySnapshot().file;
  expect(after).not.toBe(before);
  expect(after.receipts[kept]).not.toBe(before.receipts[kept]);
  expect(after.receipts[kept]?.error).toBe("written elsewhere");
  expect(after.receipts[removed]).toBe(before.receipts[removed]);
  expect(after.conversations[conversation.id]).toBe(before.conversations[conversation.id]);
  expect(after.heldDeliveries[delivery.id]).toBe(before.heldDeliveries[delivery.id]);
  expect(before.receipts[kept]?.error).toBeNull();
});

test("interleaved external revisions read only changed payloads, including unversioned writes", () => {
  const { open, filename, kept, removed } = fixture();
  const reader = open();
  const writer = open();
  reader.readOnlySnapshot();
  let reads = 0;
  let loads = 0;
  const observed = reader as unknown as { onRowPayloadRead: (_collection: string, count: number) => void; onSnapshotLoad: () => void };
  observed.onRowPayloadRead = (_collection, count) => { reads += count; };
  observed.onSnapshotLoad = () => { loads += 1; };
  writer.mutate(file => { file.receipts[kept]!.error = "first external revision"; }, false);
  writer.mutate(file => { file.receipts[removed]!.error = "second external revision"; }, false);
  const db = new Database(filename);
  try {
    db.query("UPDATE registry_rows SET value_json = json_set(value_json, '$.error', ?) WHERE collection='receipts' AND row_key=?")
      .run("external write without a revision", kept);
  } finally { db.close(); }
  const next = reader.readOnlySnapshot();
  expect(next.file.receipts[kept]?.error).toBe("external write without a revision");
  expect(next.file.receipts[removed]?.error).toBe("second external revision");
  expect(loads).toBe(0);
  expect(reads).toBeLessThanOrEqual(2);
});

test("two readers share one view and neither can corrupt the other; a detached snapshot stays mutable", () => {
  const { open, kept } = fixture();
  const store = open();
  const first = store.readOnlySnapshot().file;
  const second = store.readOnlySnapshot().file;
  expect(second).toBe(first);
  expect(attempt(() => { delete first.receipts[kept]; })).toBe(false);
  expect(second.receipts[kept]).toBeDefined();

  const detached = store.snapshot().file;
  expect(Object.isFrozen(detached)).toBe(false);
  detached.receipts = {};
  expect(Object.keys(detached.receipts)).toHaveLength(0);
  expect(store.readOnlySnapshot().file.receipts[kept]).toBeDefined();
});

test("every local write reaches the next read, and the view a reader already holds stays as it was", () => {
  const { open, kept, removed } = fixture();
  const store = open();
  const before = store.readOnlySnapshot().file;
  const template = before.receipts[kept]!;

  store.mutate((file) => { file.receipts[kept]!.error = "updated locally"; }, false);
  const updated = store.readOnlySnapshot().file;
  expect(updated.receipts[kept]?.error).toBe("updated locally");
  expect(before.receipts[kept]?.error).toBeNull();
  /* The view a local commit patches in place of a reload is frozen too. */
  expect(Object.isFrozen(updated)).toBe(true);
  expect(Object.isFrozen(updated.receipts)).toBe(true);

  store.mutate((file) => { file.receipts["receipt-added-locally"] = { ...structuredClone(template), launchId: "receipt-added-locally" }; }, false);
  expect(store.readOnlySnapshot().file.receipts["receipt-added-locally"]?.launchId).toBe("receipt-added-locally");

  store.mutate((file) => { delete file.receipts[removed]; }, false);
  expect(store.readOnlySnapshot().file.receipts[removed]).toBeUndefined();
  expect(before.receipts[removed]).toBeDefined();

  store.mutate((file) => { file.engineRouting.codex.revision += 7; }, false);
  const meta = store.readOnlySnapshot().file;
  expect(meta.engineRouting.codex.revision).toBe(before.engineRouting.codex.revision + 7);
  expect(Object.isFrozen(meta.engineRouting.codex)).toBe(true);
});

test("a write by another connection reaches the next read, with or without a revision", () => {
  const { open, filename, kept } = fixture();
  const reader = open();
  const writer = open();
  const before = reader.readOnlySnapshot().file;

  writer.mutate((file) => { file.receipts[kept]!.error = "written elsewhere"; }, false);
  expect(reader.readOnlySnapshot().file.receipts[kept]?.error).toBe("written elsewhere");

  /* A commit that rewrites a row without advancing the revision. */
  const db = new Database(filename);
  try {
    db.query("UPDATE registry_rows SET value_json = json_set(value_json, '$.error', ?) WHERE collection = 'receipts' AND row_key = ?")
      .run("written without a revision", kept);
  } finally {
    db.close();
  }
  const after = reader.readOnlySnapshot().file;
  expect(after.receipts[kept]?.error).toBe("written without a revision");
  expect(Object.isFrozen(after.receipts)).toBe(true);
  expect(before.receipts[kept]?.error).toBeNull();
});

test("the view keeps the keyed readers of the loaded file, and a complete read forgets deleted rows", () => {
  const { open, conversation, delivery, removed } = fixture();
  const reader = open();
  const writer = open();
  const view = reader.readOnlySnapshot().file;
  expect(registryRowsMatching(view, "heldDeliveries", "conversationId", conversation.id).map((row) => row.id)).toEqual([delivery.id]);

  const parsed = (store: SqliteAgentRegistryStore) =>
    (store as unknown as { rowCache: Map<string, Map<string, unknown>> }).rowCache.get("receipts")!;
  expect(parsed(reader).has(removed)).toBe(true);
  writer.mutate((file) => { delete file.receipts[removed]; }, false);
  expect(reader.readOnlySnapshot().file.receipts[removed]).toBeUndefined();
  expect(parsed(reader).has(removed)).toBe(false);
});

test("a reader cannot replace, delete or restamp the envelope the shared view comes in", () => {
  const { open, kept } = fixture();
  const store = open();
  const envelope = store.readOnlySnapshot() as { file?: RegistryFile; revision: number; stamp?: string };
  const { file, revision, stamp } = envelope;
  expect(Object.isFrozen(envelope)).toBe(true);
  /* The regression: the file was frozen and the envelope every reader gets was not. */
  expect(attempt(() => { envelope.file = { ...file!, receipts: {} }; })).toBe(false);
  expect(attempt(() => { delete envelope.file; })).toBe(false);
  expect(attempt(() => { envelope.revision = revision + 100; })).toBe(false);
  expect(attempt(() => { envelope.stamp = "restamped by a reader"; })).toBe(false);

  const next = store.readOnlySnapshot() as typeof envelope;
  expect(next.file).toBe(file);
  expect(next.revision).toBe(revision);
  expect(next.stamp).toBe(stamp);
  expect(next.file!.receipts[kept]).toBeDefined();

  /* The envelope a local commit patches in is frozen too, and the write is in it. */
  store.mutate((written) => { written.receipts[kept]!.error = "updated locally"; }, false);
  const patched = store.readOnlySnapshot();
  expect(Object.isFrozen(patched)).toBe(true);
  expect(patched.revision).toBe(revision + 1);
  expect(patched.file.receipts[kept]?.error).toBe("updated locally");

  const detached = store.snapshot() as { file: RegistryFile; revision: number };
  expect(Object.isFrozen(detached)).toBe(false);
  detached.file = { ...detached.file, receipts: {} };
  detached.revision += 100;
  expect(store.readOnlySnapshot().file.receipts[kept]).toBeDefined();
  expect(store.readOnlySnapshot().revision).toBe(revision + 1);
});

for (const mode of ["off", "dual-write"] as const) {
  const jsonFixture = () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-readonly-json-"));
    directories.push(directory);
    const filename = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: mode });
    const conversation = registry.ensureConversation("codex", "/sessions/readonly-json.jsonl", "default");
    const kept = registry.beginSpawn("codex", "/repo/kept", { title: "Kept receipt" }).launchId;
    return { registry, conversation, kept };
  };

  test(`${mode}: a reader cannot change the shared JSON view, directly or in anything nested`, () => {
    const { registry, conversation, kept } = jsonFixture();
    try {
      const view = registry.readOnlySnapshot();
      expect(registry.readOnlySnapshot()).toBe(view);
      /* The regression: the parsed file was cached as it was and every row stayed writable. */
      expect(attempt(() => { view.receipts[kept]!.error = "reader-corruption"; })).toBe(false);
      expect(attempt(() => { view.receipts[kept]!.launchProfile!.cwd = "/reader/corruption"; })).toBe(false);
      expect(attempt(() => { view.conversations[conversation.id]!.generations.push(view.conversations[conversation.id]!.generations[0]!); })).toBe(false);
      expect(attempt(() => { delete view.receipts[kept]; })).toBe(false);
      expect(attempt(() => { view.receipts["receipt-added-by-a-reader"] = view.receipts[kept]!; })).toBe(false);
      expect(attempt(() => { (view as { receipts: RegistryFile["receipts"] }).receipts = {}; })).toBe(false);
      expect(attempt(() => { view.engineRouting.codex.revision += 1; })).toBe(false);

      const next = registry.readOnlySnapshot();
      expect(next).toBe(view);
      expect(next.receipts[kept]?.error).toBeNull();
      expect(next.receipts[kept]?.launchProfile?.cwd).toBe("/repo/kept");
      expect(next.conversations[conversation.id]?.generations).toHaveLength(1);
      expect(registry.snapshot().receipts[kept]?.error).toBeNull();
    } finally {
      registry.close();
    }
  });

  test(`${mode}: a write reaches the next read of the JSON view, and a detached snapshot stays mutable`, () => {
    const { registry, kept } = jsonFixture();
    try {
      const failed = registry.beginSpawn("codex", "/repo/failed", { title: "Failed receipt" }).launchId;
      const before = registry.readOnlySnapshot();

      expect(registry.failSpawn(failed, "written locally")).toBe(true);
      const local = registry.readOnlySnapshot();
      expect(local).not.toBe(before);
      expect(local.receipts[failed]?.error).toBe("written locally");
      expect(Object.isFrozen(local.receipts[failed])).toBe(true);
      expect(before.receipts[failed]?.error).toBeNull();

      /* A write by another registry over the same files. */
      const other = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: mode });
      try {
        expect(other.failSpawn(kept, "written elsewhere")).toBe(true);
      } finally {
        other.close();
      }
      const foreign = registry.readOnlySnapshot();
      expect(foreign.receipts[kept]?.error).toBe("written elsewhere");
      expect(Object.isFrozen(foreign.receipts[kept])).toBe(true);
      expect(local.receipts[kept]?.error).toBeNull();

      const detached = registry.snapshot();
      expect(Object.isFrozen(detached)).toBe(false);
      detached.receipts[kept]!.error = "edited on a private copy";
      detached.receipts = {};
      expect(registry.readOnlySnapshot().receipts[kept]?.error).toBe("written elsewhere");
    } finally {
      registry.close();
    }
  });
}

test("warm recovery index proof is invalidated by an external schema edit", async () => {
  const { open, filename, kept } = fixture();
  const reader = open();
  const first = await reader.prepareReadOnlySnapshot();
  const db = new Database(filename);
  try {
    db.run("DROP INDEX registry_lookup_launchId");
    expect(db.query("SELECT name FROM sqlite_master WHERE name='registry_lookup_launchId'").get()).toBeNull();
    const next = await reader.prepareReadOnlySnapshot();
    expect(next.file.receipts[kept]?.launchId).toBe(first.file.receipts[kept]?.launchId);
    expect(db.query("SELECT name FROM sqlite_master WHERE name='registry_lookup_launchId'").get()).not.toBeNull();
  } finally { db.close(); }
});

test("a schema edit during yielded recovery verification cannot publish an index proof", async () => {
  const { open, filename } = fixture();
  const reader = open();
  await reader.prepareReadOnlySnapshot();
  const db = new Database(filename);
  let edit: ReturnType<typeof setImmediate> | undefined;
  try {
    // A missing final index guarantees a second yield after the first index
    // was checked, so the peer edit lands behind that verified boundary.
    db.run("DROP INDEX registry_archive_structured_host_kind");
    const preparing = reader.prepareRecoveryIndexes();
    edit = setImmediate(() => { edit = setImmediate(() => db.run("DROP INDEX registry_lookup_clientMessageId_heldDeliveries")); });
    await expect(preparing).rejects.toThrow("indexes changed during preparation");
    await reader.prepareRecoveryIndexes();
    expect(db.query("SELECT name FROM sqlite_master WHERE name='registry_lookup_clientMessageId_heldDeliveries'").get()).not.toBeNull();
  } finally { if (edit) clearImmediate(edit); db.close(); }
});

test("cooperative preparation normalizes hot rows in bounded batches and keeps the receipt backfill", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-readonly-batches-"));
  directories.push(directory);
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const template = seed.ensureConversation("codex", "/sessions/batch-template.jsonl", "default");
  const spawn = seed.beginSpawn("codex", "/repo/batch-template", { title: "Batch template" });
  const initial = seed.snapshot();
  seed.close();
  type ConversationId = RegistryFile["receipts"][string]["conversationId"] & string;
  const conversationTemplate = initial.conversations[template.id]!;
  const receiptTemplate = initial.receipts[spawn.launchId]!;
  const rows = 200;
  for (let index = 0; index < rows; index++) {
    const id = `conversation_batch-${index}` as ConversationId;
    const artifactPath = `/sessions/batch-${index}.jsonl`;
    initial.conversations[id] = {
      ...conversationTemplate, id, engine: index === 1 ? "claude" : "codex",
      generations: conversationTemplate.generations.map(generation => ({ ...generation, path: artifactPath })),
    };
    // Every third receipt reaches its conversation through a two-link alias chain.
    let conversationId = id;
    if (index % 3 === 0) {
      const near = `conversation_batch-alias-${index}` as ConversationId;
      const far = `conversation_batch-alias-far-${index}` as ConversationId;
      initial.conversationAliases[far] = near;
      initial.conversationAliases[near] = id;
      conversationId = far;
    }
    const launchId = `batch-receipt-${index}`;
    initial.receipts[launchId] = {
      ...receiptTemplate, launchId, conversationId, engine: "codex", transport: "structured", state: "completed",
      artifactPath, artifactLifecycle: "pending", completionMode: "observed-completed",
    };
  }
  let largest = 0;
  let counting = false;
  const normalize = ((value: unknown, mode?: Parameters<typeof normalizeRegistry>[1]) => {
    if (counting) {
      for (const collection of ["entries", "receipts", "conversations", "conversationAliases", "lineageEdges", "heldDeliveries"]) {
        largest = Math.max(largest, Object.keys(((value as Record<string, unknown>)[collection] ?? {}) as object).length);
      }
    }
    return normalizeRegistry(value, mode);
  }) as typeof normalizeRegistry;
  const store = new SqliteAgentRegistryStore(path.join(directory, "agent-registry.sqlite"), { initialSnapshot: initial, normalize });
  stores.push(store);
  counting = true;
  const prepared = await store.prepareReadOnlySnapshot();
  counting = false;
  // One normalization call over every hot row was a 372 ms slice on the
  // retained-history copy; each call now sees at most one batch.
  expect(largest).toBeGreaterThan(0);
  expect(largest).toBeLessThanOrEqual(64);
  const batch = Object.keys(prepared.file.receipts).filter(id => id.startsWith("batch-receipt-"));
  expect(batch).toEqual(Array.from({ length: rows }, (_, index) => `batch-receipt-${index}`));
  expect(batch.filter(id => prepared.file.receipts[id]!.artifactLifecycle === "materialized"))
    .toEqual(batch.filter(id => id !== "batch-receipt-1"));
  // An engine mismatch keeps the receipt pending, as the complete normalization does.
  expect(prepared.file.receipts["batch-receipt-1"]!.artifactLifecycle).toBe("pending");
  expect(prepared.file.receipts["batch-receipt-0"]!.conversationId).toBe("conversation_batch-alias-far-0");
  expect(Object.keys(prepared.file.conversations).filter(id => id.startsWith("conversation_batch-")))
    .toEqual(Array.from({ length: rows }, (_, index) => `conversation_batch-${index}`));
  expect(prepared.file.conversationAliases["conversation_batch-alias-far-0"]).toBe("conversation_batch-alias-0");
  const complete = normalizeRegistry(structuredClone(initial));
  for (const id of batch) expect(prepared.file.receipts[id]!.artifactLifecycle).toBe(complete.receipts[id]!.artifactLifecycle);
  for (const collection of ["entries", "receipts", "conversations", "conversationAliases", "heldDeliveries", "deliveryOperationOwners"] as const) {
    expect(Object.keys(prepared.file[collection])).toEqual(Object.keys(complete[collection]));
  }
  expect(prepared.file.deliveryOperationOwners).toEqual(complete.deliveryOperationOwners);
}, 30_000);

test.each([256, 257, 512])("a %i row hot journal batch retains the validated cold projection", count => {
  const { open, kept } = fixture();
  const writer = open(), reader = open();
  const template = writer.snapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let i = 0; i < count; i++) {
      const id = `hot-batch-${i}`;
      file.receipts[id] = { ...template, launchId: id };
    }
    file.receipts["cold-batch"] = { ...template, launchId: "cold-batch", state: "failed",
      createdAt: "2020-01-01T00:00:00Z", error: "retained history" };
  }, false);
  expect(writer.archiveInactive(1)).toBe(1);
  const held = reader.readOnlySnapshot();
  writer.mutate(file => {
    for (let i = 0; i < count; i++) file.receipts[`hot-batch-${i}`]!.error = "updated";
  }, false);
  const started = performance.now();
  const updated = reader.readOnlySnapshot();
  for (let i = 0; i < count; i++) {
    expect(updated.file.receipts[`hot-batch-${i}`]!.error).toBe("updated");
    expect(held.file.receipts[`hot-batch-${i}`]!.error).toBeNull();
  }
  expect(updated.file.receipts["cold-batch"]!.error).toBe("retained history");
  // A hot-only batch must never walk the cold headers, at any batch size.
  expect(performanceSpans.snapshot(started).records.filter(record =>
    performanceSites[record.site] === "registry.headers")).toHaveLength(0);
  writer.mutate(file => { file.receipts["cold-batch"]!.error = "archive changed"; }, false);
  expect((reader.readOnlySnapshot()).file.receipts["cold-batch"]!.error).toBe("archive changed");
  expect(held.file.receipts["cold-batch"]!.error).toBe("retained history");
});

test("a complete header read measures its rows in batches", async () => {
  const { open, kept } = fixture();
  const writer = open();
  const template = writer.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let index = 0; index < 600; index++) {
      const id = `batched-receipt-${index}`;
      file.receipts[id] = { ...template, launchId: id, state: "failed", error: "retained history", createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  while (writer.archiveInactive(1024) > 0) { /* archive the retained fixture */ }
  const reader = open();
  const started = performance.now();
  const view = await reader.prepareReadOnlySnapshot();
  const measurements = performanceSpans.snapshot(started).records
    .filter(record => record.kind === "sync" && performanceSites[record.site] === "registry.headers")
    .reduce((total, record) => total + record.count, 0);
  expect(Object.keys(view.file.receipts).filter(id => id.startsWith("batched-receipt-")))
    .toEqual(Array.from({ length: 600 }, (_, index) => `batched-receipt-${index}`));
  // 600 archived headers and the keys of their collection, a row at a time,
  // are more than 1,200 measurements.
  expect(measurements).toBeGreaterThan(0);
  expect(measurements).toBeLessThan(60);
}, 30_000);

test("a peer's appended and removed rows keep the kept collection order", () => {
  const { open, kept, removed } = fixture();
  const writer = open(), reader = open();
  const template = writer.snapshot().file.receipts[kept]!;
  writer.mutate(file => {
    file.receipts["cold-order"] = { ...template, launchId: "cold-order", state: "failed",
      createdAt: "2020-01-01T00:00:00Z", error: "retained history" };
  }, false);
  expect(writer.archiveInactive(1)).toBe(1);
  const before = Object.keys(reader.readOnlySnapshot().file.receipts);
  const headerReads = (started: number) => performanceSpans.snapshot(started).records
    .filter(record => performanceSites[record.site] === "registry.headers").length;

  writer.mutate(file => {
    file.receipts["appended-one"] = { ...template, launchId: "appended-one" };
    file.receipts["appended-two"] = { ...template, launchId: "appended-two" };
  }, false);
  let started = performance.now();
  const appended = reader.readOnlySnapshot().file;
  expect(headerReads(started)).toBe(0);
  expect(Object.keys(appended.receipts)).toEqual([...before, "appended-one", "appended-two"]);

  writer.mutate(file => { delete file.receipts[removed]; }, false);
  started = performance.now();
  const shortened = reader.readOnlySnapshot().file;
  expect(headerReads(started)).toBe(0);
  expect(Object.keys(shortened.receipts)).toEqual([...before, "appended-one", "appended-two"].filter(key => key !== removed));
  // The view the reader held keeps the order it was built with.
  expect(Object.keys(appended.receipts)).toEqual([...before, "appended-one", "appended-two"]);
  // A store that reads the order whole agrees.
  expect(Object.keys(open().readOnlySnapshot().file.receipts)).toEqual(Object.keys(shortened.receipts));
});

test("a peer's archive changes refresh the view from the journal", () => {
  const { open, kept } = fixture();
  const writer = open(), reader = open();
  const template = writer.snapshot().file.receipts[kept]!;
  const retained = (id: string) => ({ ...template, launchId: id, state: "failed" as const,
    createdAt: "2020-01-01T00:00:00Z", error: "retained history" });
  writer.mutate(file => {
    for (let index = 0; index < 40; index++) file.receipts[`cold-${index}`] = retained(`cold-${index}`);
  }, false);
  while (writer.archiveInactive(1024) > 0) { /* archive the retained fixture */ }
  const held = reader.readOnlySnapshot().file;
  const heldKeys = Object.keys(held.receipts);
  const collections = ["entries", "receipts", "conversations", "conversationAliases", "heldDeliveries", "deliveryOperationOwners", "lineageEdges", "memberships"] as const;
  const refreshed = () => {
    const started = performance.now();
    const view = reader.readOnlySnapshot().file;
    const headerReads = performanceSpans.snapshot(started).records
      .filter(record => performanceSites[record.site] === "registry.headers").length;
    const complete = open().readOnlySnapshot().file;
    for (const collection of collections) {
      expect(Object.keys(view[collection])).toEqual(Object.keys(complete[collection]));
      expect(view[collection]).toEqual(complete[collection]);
    }
    return { view, headerReads };
  };

  // A rewritten archived row leaves the archive.
  writer.mutate(file => { file.receipts["cold-3"]!.error = "rewritten"; }, false);
  const rewritten = refreshed();
  expect(rewritten.view.receipts["cold-3"]!.error).toBe("rewritten");
  expect(rewritten.headerReads).toBe(0);

  // A peer's archive pass takes it back, with rows the view never held.
  writer.mutate(file => {
    for (let index = 40; index < 48; index++) file.receipts[`cold-${index}`] = retained(`cold-${index}`);
  }, false);
  reader.readOnlySnapshot();
  while (writer.archiveInactive(1024) > 0) { /* archive the new rows */ }
  const archived = refreshed();
  expect(archived.view.receipts["cold-47"]!.error).toBe("retained history");
  expect(archived.view.receipts["cold-3"]!.error).toBe("rewritten");
  expect(archived.headerReads).toBe(0);

  // An archived row is removed.
  writer.mutate(file => { delete file.receipts["cold-5"]; }, false);
  const removed = refreshed();
  expect(removed.view.receipts["cold-5"]).toBeUndefined();
  expect(removed.headerReads).toBe(0);

  // The view held from before every change still reads its own versions.
  expect(Object.keys(held.receipts)).toEqual(heldKeys);
  expect(held.receipts["cold-3"]!.error).toBe("retained history");
  expect(held.receipts["cold-5"]!.error).toBe("retained history");
});

test("a traversal of archived rows asks the filesystem for the file identity once", async () => {
  const { open, filename, kept } = fixture();
  const writer = open();
  const template = writer.readOnlySnapshot().file.receipts[kept]!;
  writer.mutate(file => {
    for (let index = 0; index < 300; index++) {
      const id = `identity-receipt-${index}`;
      file.receipts[id] = { ...template, launchId: id, state: "failed", error: "retained history", createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  while (writer.archiveInactive(1024) > 0) { /* archive the retained fixture */ }
  const view = writer.readOnlySnapshot().file;
  const traverse = () => Object.values(view.receipts).filter(receipt => receipt.error === "retained history").length;
  expect(traverse()).toBe(300);
  await Promise.resolve();
  const stat = spyOn(fs, "statSync");
  try {
    expect(traverse()).toBe(300);
    const asked = stat.mock.calls.filter(call => call[0] === filename).length;
    // One answer covers the run; a row at a time it was asked 300 times.
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThan(5);
    // The next run asks again, so a replaced file is still refused.
    await Promise.resolve();
    stat.mockClear();
    expect(traverse()).toBe(300);
    expect(stat.mock.calls.filter(call => call[0] === filename).length).toBeGreaterThan(0);
  } finally { stat.mockRestore(); }
});

test("the first prepared read after a same-counter database replacement sees the new rows", async () => {
  const { open, filename, kept } = fixture();
  let loads = 0;
  const store = open({ onSnapshotLoad: () => { loads++; } });
  const archived = "archived-replacement-receipt";
  store.mutate(file => {
    file.receipts[archived] = {
      ...file.receipts[kept]!, launchId: archived, state: "failed", error: "original archive",
      createdAt: "2020-01-01T00:00:00Z",
    };
  }, false);
  expect(store.archiveInactive(1024)).toBeGreaterThan(0);
  {
    using checkpoint = new Database(filename);
    checkpoint.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  const original = await store.prepareReadOnlySnapshot();
  expect(original.file.receipts[archived]?.error).toBe("original archive");
  const initialLoads = loads;
  expect(await store.prepareReadOnlySnapshot()).toBe(original);
  expect(loads).toBe(initialLoads);

  // Replace one immutable payload in the copy, keeping the revision, journal
  // counters and archive version IDs from the original database.
  const replacement = `${filename}.replacement`;
  fs.copyFileSync(filename, replacement);
  {
    using edited = new Database(replacement);
    edited.exec("DROP TRIGGER registry_archive_immutable_update");
    edited.query("UPDATE registry_archive SET value_json = replace(value_json, ?, ?)").run("original archive", "replacement archive");
  }
  const counters = (file: string) => {
    using db = new Database(file, { readonly: true });
    return db.query("SELECT (SELECT data_version FROM pragma_data_version) AS version, total_changes() AS changes").get();
  };
  expect(counters(replacement)).toEqual(counters(filename));
  fs.renameSync(replacement, filename);

  const first = await store.prepareReadOnlySnapshot();
  expect(first.file.receipts[archived]?.error).toBe("replacement archive");
  expect(() => original.file.receipts[archived]).toThrow(DatabaseReplacedError);
  expect(first.revision).toBe(original.revision);
  expect(loads - initialLoads).toBe(1);
  expect(await store.prepareReadOnlySnapshot()).toBe(first);
  expect(loads - initialLoads).toBe(1);
});

function stageReceiptReplacement({ filename, initial, kept }: ReturnType<typeof fixture>) {
  const replacement = `${filename}.replacement`;
  const next = new SqliteAgentRegistryStore(replacement, { initialSnapshot: initial, normalize: normalizeRegistry });
  try {
    next.mutate(file => { file.receipts[kept]!.error = "replacement receipt"; }, false);
  } finally { next.close(); }
  return () => {
    const previous = `${filename}.old`;
    fs.renameSync(filename, previous);
    for (const suffix of ["-wal", "-shm"]) fs.renameSync(filename + suffix, previous + suffix);
    fs.renameSync(replacement, filename);
    return previous;
  };
}

test("a database replaced inside prepared reading refuses the in-flight snapshot", async () => {
  const setup = fixture();
  const swap = stageReceiptReplacement(setup);
  let replaced = false;
  const store = setup.open({ onRowPayloadRead: (collection, count) => {
    if (replaced || collection !== "receipts" || count === 0) return;
    swap();
    replaced = true;
  } });
  const prepare = () => store.prepareReadOnlySnapshot(undefined, { recoveryIndexes: false });
  await expect(prepare()).rejects.toMatchObject({ code: "LLV_DATABASE_REPLACED" });
  expect(replaced).toBe(true);
  expect((await prepare()).file.receipts[setup.kept]?.error).toBe("replacement receipt");
});

test("a database replaced during an admitted mutation rolls back the moved writer", () => {
  const setup = fixture();
  const swap = stageReceiptReplacement(setup);
  const store = setup.open();
  const { filename, kept } = setup;
  let previous: string | undefined;
  expect(() => store.tryWriter(() => store.mutate(file => {
    file.receipts[kept]!.error = "refused write";
    previous = swap();
  }, false))).toThrow(DatabaseReplacedError);
  expect(previous).toBeDefined();

  const receiptError = (file: string) => {
    using db = new Database(file, { readonly: true });
    return db.query<{ error: string | null }, [string]>(
      "SELECT json_extract(value_json, '$.error') AS error FROM registry_rows WHERE collection='receipts' AND row_key=?",
    ).get(kept)?.error;
  };
  expect(receiptError(previous!)).toBeNull();
  expect(receiptError(filename)).toBe("replacement receipt");
  store.mutate(file => { file.receipts[kept]!.error = "current write"; }, false);
  expect(receiptError(filename)).toBe("current write");
  expect(receiptError(previous!)).toBeNull();
});

for (const replacement of ["other payloads under the same version ids", "no archived versions"] as const) {
  test(`a file replaced inside one synchronous run refuses the held view's archived rows: ${replacement}`, async () => {
    const { open, filename, initial, kept } = fixture();
    const store = open();
    const template = store.readOnlySnapshot().file.receipts[kept]!;
    store.mutate(file => {
      for (let index = 0; index < 4; index++) {
        const id = `cold-${index}`;
        file.receipts[id] = { ...template, launchId: id, state: "failed", error: `original-${index}`, createdAt: "2020-01-01T00:00:00Z" };
      }
    }, false);
    while (store.archiveInactive(1024) > 0) { /* archive the retained fixture */ }
    const view = store.readOnlySnapshot().file;
    const raw = new Database(filename);
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    raw.close();
    const other = `${filename}.replacement`;
    if (replacement === "no archived versions") {
      new SqliteAgentRegistryStore(other, { initialSnapshot: initial, normalize: normalizeRegistry }).close();
    } else {
      fs.copyFileSync(filename, other);
      const edited = new Database(other);
      edited.exec("DROP TRIGGER registry_archive_immutable_update");
      edited.exec("UPDATE registry_archive SET value_json=replace(value_json,'original-','other-database-')");
      edited.close();
    }
    await Promise.resolve();
    // This read keeps the file identity for the rest of the synchronous run.
    expect(view.receipts["cold-0"]!.error).toBe("original-0");
    fs.renameSync(other, filename);
    // The connection moves to the new file on its next statement. Nothing read
    // from that file may answer for, or be remembered under, the held view.
    expect(() => view.receipts["cold-1"]).toThrow(DatabaseReplacedError);
    expect(() => view.receipts["cold-1"]).toThrow(DatabaseReplacedError);
    expect(() => view.receipts["cold-2"]).toThrow(DatabaseReplacedError);
    await Promise.resolve();
    expect(() => view.receipts["cold-3"]).toThrow(DatabaseReplacedError);
    const fresh = store.readOnlySnapshot().file;
    expect(fresh.receipts["cold-1"]?.error ?? null).toBe(replacement === "no archived versions" ? null : "other-database-1");
  });
}

test("a fresh preparation keeps the projections of unchanged archived versions", async () => {
  const { open, kept } = fixture();
  let reads = 0;
  const store = open({ onRowPayloadRead: (collection, count) => { if (collection === "receipts") reads += count; } });
  const peer = open();
  const template = store.readOnlySnapshot().file.receipts[kept]!;
  store.mutate(file => {
    for (let index = 0; index < 200; index++) {
      const id = `cold-${index}`;
      file.receipts[id] = { ...template, launchId: id, state: "failed", error: "retained history", createdAt: "2020-01-01T00:00:00Z" };
    }
  }, false);
  while (store.archiveInactive(1024) > 0) { /* archive the retained fixture */ }
  const projector = { id: "fresh-preparation-state", collection: "receipts" as const, project: (row: { state: string }) => row.state };
  const project = (file: RegistryFile) => {
    const before = reads;
    const states = registryRowProjection(file, projector);
    return { read: reads - before, failed: states.filter(([, state]) => state === "failed").length };
  };
  expect(project((await store.prepareReadOnlySnapshot()).file)).toEqual({ read: 200, failed: 200 });
  peer.mutate(file => { file.receipts[kept]!.error = "peer commit"; }, false);
  // Every archived version is the one already projected: nothing is read again.
  expect(project((await store.prepareReadOnlySnapshot()).file)).toEqual({ read: 0, failed: 200 });
  // A version that entered the archive since is the only one read.
  peer.mutate(file => {
    file.receipts["cold-new"] = { ...template, launchId: "cold-new", state: "failed", error: "retained history", createdAt: "2020-01-01T00:00:00Z" };
  }, false);
  while (peer.archiveInactive(1024) > 0) { /* archive the new row */ }
  expect(project((await store.prepareReadOnlySnapshot()).file)).toEqual({ read: 1, failed: 201 });
});

test("a hot row a peer deletes and adds again with the same content takes its new place among archived rows", () => {
  const { open, kept } = fixture();
  const writer = open(), reader = open();
  const template = writer.readOnlySnapshot().file.receipts[kept]!;
  const moving = { ...template, launchId: "moving" };
  writer.mutate(file => {
    file.receipts.moving = moving;
    file.receipts.archived = { ...template, launchId: "archived", state: "failed", error: "retained history", createdAt: "2020-01-01T00:00:00Z" };
  }, false);
  while (writer.archiveInactive(1024) > 0) { /* archive the retained row */ }
  const before = Object.keys(reader.readOnlySnapshot().file.receipts);
  expect(before.indexOf("moving")).toBeLessThan(before.indexOf("archived"));
  writer.mutate(file => { delete file.receipts.moving; }, false);
  writer.mutate(file => { file.receipts.moving = moving; }, false);
  const refreshed = Object.keys(reader.readOnlySnapshot().file.receipts);
  expect(refreshed).toEqual(Object.keys(open().readOnlySnapshot().file.receipts));
  expect(refreshed.indexOf("archived")).toBeLessThan(refreshed.indexOf("moving"));
});

test("a refresh lists an owner synthesized from a delivery in the order a whole load gives it", () => {
  const { open, delivery } = fixture();
  const writer = open(), reader = open();
  const template = writer.readOnlySnapshot().file.heldDeliveries[delivery.id]!;
  const held = (id: string, delivered: boolean) => ({ ...template, id, clientMessageId: `message-${id}`,
    command: { ...template.command, operationId: `operation-${id}` },
    ...(delivered ? { state: "delivered", deliveredAt: "2020-01-01T00:00:00Z" } : {}) }) as typeof template;
  writer.mutate(file => { file.heldDeliveries.first = held("first", true); }, false);
  while (writer.archiveInactive(1024) > 0) { /* archive the delivered row */ }
  writer.mutate(file => {
    file.heldDeliveries.second = held("second", false);
    file.heldDeliveries.third = held("third", false);
  }, false);
  reader.readOnlySnapshot();
  // The archived delivery returns to the hot rows; its owner is synthesized again.
  writer.mutate(file => { file.heldDeliveries.first!.error = "rewritten"; }, false);
  const refreshed = Object.keys(reader.readOnlySnapshot().file.deliveryOperationOwners);
  expect(refreshed).toEqual(Object.keys(open().readOnlySnapshot().file.deliveryOperationOwners));
  expect(refreshed.indexOf("operation-first")).toBeLessThan(refreshed.indexOf("operation-second"));
});

test("owner replay discards raw keys even if a held delivery still synthesizes the owner", () => {
  const { open, filename, delivery } = fixture();
  const reader = open();
  const key = delivery.command.operationId;
  const before = reader.readOnlySnapshot().file;
  const raw = (reader as unknown as { rowCache: Map<string, Map<string, unknown>> }).rowCache.get("deliveryOperationOwners")!;
  expect(raw.has(key)).toBe(true);
  const peer = new Database(filename);
  try {
    peer.query("DELETE FROM registry_rows WHERE collection='deliveryOperationOwners' AND row_key=?").run(key);
    const synthesized = reader.readOnlySnapshot().file;
    expect(synthesized.deliveryOperationOwners[key]?.deliveryId).toBe(delivery.id);
    expect(raw.has(key)).toBe(false);
    peer.query("DELETE FROM registry_rows WHERE collection='heldDeliveries' AND row_key=?").run(delivery.id);
    expect(reader.readOnlySnapshot().file.deliveryOperationOwners[key]).toBeUndefined();
    expect(before.deliveryOperationOwners[key]?.deliveryId).toBe(delivery.id);
    expect(synthesized.deliveryOperationOwners[key]?.deliveryId).toBe(delivery.id);
    expect(open().readOnlySnapshot().file.deliveryOperationOwners[key]).toBeUndefined();
  } finally { peer.close(); }
});

test("bulk reads bound mutable parses while retaining frozen receipts and evicting oversized replacements", () => {
  const { open, kept, initial, filename } = fixture();
  for (let i = 0; i < 300; i++) {
    const launchId = `bulk-${i}`;
    initial.receipts[launchId] = { ...initial.receipts[kept]!, launchId };
  }
  const store = open();
  const before = store.readOnlySnapshot().file;
  const cache = (store as unknown as { rowCache: Map<string, Map<string, unknown>> }).rowCache.get("receipts")!;
  expect(cache.size).toBeLessThanOrEqual(256);
  expect(cache.has("bulk-299")).toBe(true);
  expect(Object.isFrozen(before.receipts["bulk-0"])).toBe(true);
  const peer = new Database(filename);
  try {
    peer.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.error',?) WHERE collection='receipts' AND row_key='bulk-299'")
      .run("x".repeat(2 ** 21));
    const after = store.readOnlySnapshot().file;
    expect(after.receipts["bulk-299"]?.error?.length).toBe(2 ** 21);
    expect(after.receipts["bulk-0"]).toBe(before.receipts["bulk-0"]);
    expect(cache.has("bulk-299")).toBe(false);
    const frozen = cacheSizes().caches.find(entry => entry.name === "frozen.receipts");
    expect(frozen?.count).toBeGreaterThanOrEqual(300);
    expect(frozen?.bytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(open().readOnlySnapshot().file.receipts["bulk-299"]).toEqual(after.receipts["bulk-299"]);
  } finally { peer.close(); }
});

test("startup claims revalidate the last pending send under the writer and preserve independent work", async () => {
  const { structuredStartupAdoptionFilter } = await import("@/lib/runtime/startup");
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "startup-claim-"));
  directories.push(directory);
  const filename = path.join(directory, "registry.json");
  const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  const peer = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const artifactPath = path.join(directory, "idle.jsonl");
    const conversation = registry.ensureConversation("codex", artifactPath, null);
    const key = { engine: "codex" as const, sessionId: conversation.generations[0]!.id };
    registry.upsert({ key, artifactPath, cwd: directory, accountId: null,
      launchProfile: emptyLaunchProfile({ cwd: directory }), status: "idle", host: null,
      structuredHost: { kind: "codex-app-server", endpoint: "fake:idle", process: null,
        eventCursor: 0, protocolVersion: "test", writerClaimEpoch: 0, activeTurnRef: null,
        pendingAttention: [], activeFlags: [] },
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    const send = registry.holdDelivery(conversation.id, "pending", "pending-send");
    const signals = { hostedRunningConversationIds: new Set<string>(),
      pendingOperationConversationIds: new Set<string>(),
      pendingCodexContinuationConversationIds: new Set<string>(), admittedMessages: new Map() };
    const snapshot = registry.readOnlySnapshot();
    const entry = snapshot.entries["codex:" + key.sessionId]!;
    const eligible = await structuredStartupAdoptionFilter(registry, signals, snapshot);
    expect(eligible(entry)).toBe(true);
    const requiredDelivery = eligible.requiredDelivery(entry, false);
    expect(requiredDelivery).toBe(conversation.id);
    expect(peer.recordDeliveryOutcome(send.id, "delivered", null, "delivered").state).toBe("delivered");
    const owner = { pid: process.pid, startIdentity: null };
    expect(registry.claimStructuredHost(key, owner, { requiredDelivery })).toBeNull();
    expect(registry.readOnlySnapshot().entries["codex:" + key.sessionId]?.claimEpoch).toBe(0);
    signals.pendingOperationConversationIds.add(conversation.id);
    expect(eligible.requiredDelivery(entry, false)).toBeUndefined();
    peer.holdDelivery(conversation.id, "new", "another-send");
    expect(registry.claimStructuredHost(key, owner, { requiredDelivery })?.claimEpoch).toBe(1);
  } finally { peer.close(); registry.close(); }
});

test.each([0, false])("a legacy operation %j replays by delivery id and leaves later owners readable", value => {
  const { open, filename, delivery, initial } = fixture();
  const next = structuredClone(initial.deliveryOperationOwners[delivery.command.operationId]!);
  next.command.operationId = "later";
  initial.deliveryOperationOwners.later = next;
  const reader = open();
  const first = reader.readOnlySnapshot().file;
  const db = new Database(filename);
  try {
    db.query("DELETE FROM registry_rows WHERE collection='deliveryOperationOwners' AND row_key=?").run(delivery.command.operationId);
    db.query("UPDATE registry_rows SET value_json=json_set(value_json,'$.command.operationId',json(?)) WHERE collection='heldDeliveries' AND row_key=?")
      .run(JSON.stringify(value), delivery.id);
    const replay = reader.readOnlySnapshot().file;
    expect(replay.heldDeliveries[delivery.id]?.command.operationId).toBe(delivery.id);
    expect(replay.deliveryOperationOwners[delivery.id]?.deliveryId).toBe(delivery.id);
    expect(replay.deliveryOperationOwners.later).toEqual(first.deliveryOperationOwners.later);
    expect(replay.deliveryOperationOwners).toEqual(open().readOnlySnapshot().file.deliveryOperationOwners);
  } finally { db.close(); }
});

test("root lookup reads only the selected conversation across ties, rotation and a missing override", () => {
  const { initial, open, conversation } = fixture();
  for (let i = 0; i < 250; i++) {
    const id = `conversation_history-${i}` as const;
    const row = structuredClone(conversation);
    row.id = id;
    row.updatedAt = "2026-01-02T00:00:00.000Z";
    row.generations[0]!.path = `/sessions/history-${i}.jsonl`;
    row.generations[0]!.launchProfile.role = i < 2 ? "root" : "worker";
    initial.conversations[id] = row;
  }
  let reads = 0;
  const writer = open();
  writer.archiveInactive(1000);
  const reader = open({ onRowPayloadRead: (_, n) => { reads += n; } });
  reads = 0;
  expect(reader.liveRootSession("missing")).toEqual({ conversationId: "conversation_history-1", path: "/sessions/history-1.jsonl" });
  expect(reader.liveRootSession(conversation.id)?.conversationId).toBe(conversation.id);
  expect(reads).toBe(2);
  writer.mutate(file => { file.conversations["conversation_history-1"]!.generations[0]!.launchProfile.role = "worker"; });
  expect(reader.liveRootSession(null)?.conversationId).toBe("conversation_history-0");
  writer.mutate(file => { file.conversations["conversation_history-0"]!.generations[0]!.launchProfile.role = "worker"; });
  expect(reader.liveRootSession(null)).toBeNull();
  expect(reads).toBe(3);
});
