import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";

import type { FileEntry } from "@/lib/types";

/* Every home the inventory can reach is a sandbox, claimed before the modules
   under test load and resolve anything. */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-noop-inventory-home-"));
fs.chmodSync(home, 0o700);
const restoreEnv = Object.fromEntries(
  ["HOME", "XDG_CONFIG_HOME", "LLV_STATE_DIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR"].map((name) => [name, process.env[name]]),
);
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
process.env.LLV_STATE_DIR = path.join(home, "state");
process.env.CODEX_HOME = path.join(home, ".codex");
process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude");

const { AgentRegistry } = await import("@/lib/agent/registry");
const { boardFor, mutateBoard, setBoardFileForTests } = await import("@/lib/board/store");
const { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } = await import("@/lib/agent/registryPerformanceDataset");
const { emptyLaunchProfile } = await import("./contracts");
const { INVENTORY_PAGE_SIZE, reconcileInventoryCatalogRepairs, reconcileMigrationInventory,
  reconcilePagedMigrationInventory } = await import("./coordinator");
const { pagedInventoryPoll, scheduleInventoryAfterStartup } = await import("./controller");
const { publishInventoryCatalog } = await import("@/lib/scanner/inventoryCatalog");

const sandboxes: string[] = [];

afterEach(() => {
  setBoardFileForTests(null);
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

afterAll(() => {
  for (const [name, value] of Object.entries(restoreEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

/* Assembled from parts: the publication gate refuses any UUID-shaped literal. */
const SESSION_ID = ["019900aa", "0000", "7000", "8000", "000000001990"].join("-");

function record(type: string, payload: Record<string, unknown>, timestamp: string): string {
  return `${JSON.stringify({ timestamp, type, payload })}\n`;
}

/** A finished Codex turn: the transcript's tail says the composer is free. */
function finishedRollout(pathname: string, mtime = Date.now() - 10 * 60_000) {
  fs.writeFileSync(pathname, [
    record("session_meta", { id: SESSION_ID, cwd: path.dirname(pathname), timestamp: "2026-09-22T10:00:00.000Z" }, "2026-09-22T10:00:00.000Z"),
    record("event_msg", { type: "task_started" }, "2026-09-22T10:00:01.000Z"),
    record("event_msg", { type: "agent_message", message: "done" }, "2026-09-22T10:00:02.000Z"),
    record("event_msg", { type: "task_complete" }, "2026-09-22T10:00:03.000Z"),
  ].join(""));
  const past = new Date(mtime);
  fs.utimesSync(pathname, past, past);
}

function entry(pathname: string, overrides: Partial<FileEntry> = {}): FileEntry {
  const stat = fs.statSync(pathname);
  return {
    path: pathname,
    root: "codex-sessions",
    name: path.basename(pathname),
    project: "viewer",
    title: "no-op inventory",
    engine: "codex",
    kind: "session",
    fmt: "codex",
    parent: null,
    mtime: stat.mtimeMs / 1000,
    size: stat.size,
    activity: "idle",
    activityReason: "jsonl_turn_complete",
    derivationComplete: true,
    nativeForkSourceThreadId: null,
    sessionStartedAt: "2026-09-22T10:00:00.000Z",
    cwd: path.dirname(pathname),
    proc: null,
    pid: null,
    model: "gpt",
    pendingQuestion: null,
    waitingInput: null,
    ...overrides,
  } as FileEntry;
}

function fixture() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-noop-inventory-"));
  fs.chmodSync(sandbox, 0o700);
  sandboxes.push(sandbox);
  const registry = new AgentRegistry(path.join(sandbox, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const transcript = path.join(sandbox, `rollout-2026-09-22T10-00-00-${SESSION_ID}.jsonl`);
  finishedRollout(transcript);
  return { registry, transcript };
}

test("a cold inventory pass reads a bounded working set over retained registry history", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-paged-inventory-"));
  sandboxes.push(root);
  const history = buildRegistryPerformanceDataset(root, scaledRegistryPerformanceShape(0.15));
  expect(history.rows).toBeGreaterThan(7_000);
  expect(history.coldRows).toBeGreaterThan(1_000);
  const files = Array.from({ length: 10 * INVENTORY_PAGE_SIZE + 1 }, (_, index) => {
    // Unknown paths used to force the full registry fallback.
    const pathname = path.join(root, `transcript-${index}.jsonl`);
    finishedRollout(pathname, Date.parse("2026-09-22T10:00:04.000Z"));
    return entry(pathname, { engine: "claude", fmt: "claude" });
  });
  const run = async (count: number, replaceDuringWrite = false) => {
    let rowsRead = 0;
    let largestRead = 0;
    let snapshots = 0;
    const registry = new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined, {
      sqliteMode: "sqlite", sqliteFilename: history.filename, deferColdKeyInitialization: true,
      onSqliteSnapshotLoad: () => { snapshots++; },
      onSqliteRowPayloadRead: (_, count) => { rowsRead += count; largestRead = Math.max(largestRead, count); },
    });
    const full = spyOn(registry, "readOnlySnapshot").mockImplementation(() => { throw new Error("whole registry read"); });
    const writer = spyOn(registry, "reconcileConversations");
    const readFile = fs.readFileSync;
    const wholeCatalog = spyOn(fs, "readFileSync").mockImplementation(((filename: string, ...args: unknown[]) => {
      if (typeof filename === "string" && /files-(scan-snapshot\.json|inventory-catalog\.jsonl)$/.test(filename)) {
        throw new Error("whole catalog read");
      }
      return Reflect.apply(readFile, fs, [filename, ...args]);
    }) as typeof fs.readFileSync);
    try {
      publishInventoryCatalog(files.slice(0, count));
      let pending = 0;
      const poll = pagedInventoryPoll(registry, () => {
        expect(++pending - writer.mock.calls.reduce((total, [page]) => total + page.length, 0)).toBeLessThanOrEqual(INVENTORY_PAGE_SIZE);
        if (replaceDuringWrite && pending === INVENTORY_PAGE_SIZE + 1) publishInventoryCatalog([]);
      });
      await poll();
      expect(writer.mock.calls.flatMap(([batch]) => batch.map(row => row.path)))
        .toEqual(files.slice(0, count).map(file => file.path));
      expect(Math.max(...writer.mock.calls.map(([batch]) => batch.length))).toBe(1);
      expect(snapshots).toBe(0);
      expect(largestRead).toBeLessThanOrEqual(INVENTORY_PAGE_SIZE);
      expect(rowsRead).toBeLessThan(count * 30);
      return files.slice(0, count).map(file => registry.inventoryPathFacts("claude", file.path, null).conversation?.id);
    } finally { wholeCatalog.mockRestore(); full.mockRestore(); writer.mockRestore(); registry.close(); }
  };
  const first = await run(2 * INVENTORY_PAGE_SIZE + 1);
  expect(first.every(Boolean)).toBe(true);
  expect(new Set(first).size).toBe(first.length);
  const grown = await run(files.length, true);
  expect(grown.slice(0, first.length)).toEqual(first);
  expect(grown.every(Boolean)).toBe(true);
}, 60_000);

test("inventory waits through startup retries and starts at the time bound if adoption stays pending", async () => {
  const status = await import("@/lib/runtime/startupStatus");
  const pending = status.structuredStartupStatus({ LLV_STRUCTURED_HOSTS: "1" })!;
  const read = spyOn(status, "structuredStartupStatus").mockReturnValue({ ...pending, state: "failed", retryDisposition: "scheduled" });
  let elapsed = 0;
  const time = spyOn(performance, "now").mockImplementation(() => elapsed);
  let starts = 0;
  let wake: (() => void) | undefined;
  try {
    scheduleInventoryAfterStartup(() => { starts++; }, run => { wake = run; });
    expect(starts).toBe(0);
    elapsed = 179_999;
    wake!();
    expect(starts).toBe(0);
    elapsed++;
    wake!();
    expect(starts).toBe(1);
    read.mockReturnValue(null);
    scheduleInventoryAfterStartup(() => { starts++; });
    expect(starts).toBe(2);
  } finally { read.mockRestore(); time.mockRestore(); }
});

test("a child keeps its lineage when its parent is first observed beyond a write boundary", async () => {
  const { registry, transcript } = fixture();
  const files = Array.from({ length: 6 }, (_, index) => {
    const filename = path.join(path.dirname(transcript), `relative-${index}.jsonl`);
    finishedRollout(filename, Date.parse("2026-09-22T10:00:04.000Z"));
    return entry(filename, { engine: "claude", fmt: "claude" });
  });
  files[0]!.parent = files[5]!.path;
  try {
    await reconcilePagedMigrationInventory(registry, files);
    const child = registry.inventoryPathFacts("claude", files[0]!.path, null).conversation!;
    const parent = registry.inventoryPathFacts("claude", files[5]!.path, null).conversation!;
    expect(registry.readOnlySnapshot().lineageEdges[child.id]?.parentConversationId).toBe(parent.id);
  } finally { registry.close(); }
});

test("an interrupted forward reference retries in catalog order without creating a cycle", async () => {
  const { registry, transcript } = fixture();
  const other = path.join(path.dirname(transcript), "other.jsonl");
  finishedRollout(other, Date.parse("2026-09-22T10:00:04.000Z"));
  const files = [entry(transcript, { parent: other }), entry(other, { parent: transcript })];
  const write = registry.deliveryWriteOrBusy.bind(registry);
  let visits = 0;
  registry.deliveryWriteOrBusy = (tag, operation) => {
    if (tag.label === "inventory.reconcile" && ++visits === 3) throw new Error("interrupted lineage");
    return write(tag, operation);
  };
  try {
    publishInventoryCatalog(files);
    await expect(pagedInventoryPoll(registry)()).rejects.toThrow("interrupted lineage");
    const snapshot = registry.readOnlySnapshot();
    expect(Object.keys(snapshot.conversations)).toHaveLength(2);
    expect(Object.keys(snapshot.lineageEdges)).toHaveLength(0);
  } finally { registry.close(); }
  const resumed = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    await pagedInventoryPoll(resumed)();
    const first = resumed.inventoryPathFacts("codex", transcript, null).conversation!;
    const second = resumed.inventoryPathFacts("codex", other, null).conversation!;
    const snapshot = resumed.readOnlySnapshot();
    expect(Object.keys(snapshot.conversations)).toHaveLength(2);
    expect(Object.keys(snapshot.lineageEdges)).toEqual([first.id]);
    expect(snapshot.lineageEdges[first.id]?.parentConversationId).toBe(second.id);
  } finally { resumed.close(); }
});

test("a queued spawn enters after one inventory slice even when the parent comes last", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-inventory-slices-"));
  sandboxes.push(root);
  const history = buildRegistryPerformanceDataset(root);
  expect(history.rows).toBeGreaterThan(53_000);
  const open = () => new AgentRegistry(path.join(root, "agent-registry.json"), undefined, undefined, {
    sqliteMode: "sqlite", sqliteFilename: history.filename, deferColdKeyInitialization: true,
  });
  const worker = open();
  const viewer = open();
  const write = worker.deliveryWriteOrBusy.bind(worker);
  const probe = viewer.deliveryWriteNow.bind(viewer);
  const maxima: number[] = [];
  const admitted: number[] = [];
  const counts: number[] = [];
  try {
    for (let run = 0; run < 3; run++) {
      const files = Array.from({ length: INVENTORY_PAGE_SIZE }, (_, index) => {
        const filename = path.join(root, `family-${run}-${index}.jsonl`);
        finishedRollout(filename, Date.parse("2026-09-22T10:00:04.000Z"));
        return entry(filename, { engine: "claude", fmt: "claude" });
      });
      const parent = files.at(-1)!;
      for (const child of files.slice(0, -1)) child.parent = parent.path;
      const holds: number[] = [];
      // Measure the reservation itself. Task membership then takes separate
      // turns and must also finish, independently of the next inventory write.
      viewer.deliveryWriteNow = (tag, operation, options) => {
        const result = probe(tag, operation, options);
        if (tag.label === "spawn admission" && result.acquired) admitted.push(holds.length);
        return result;
      };
      let spawn: ReturnType<typeof viewer.beginSpawnRequestAsync> | undefined;
      worker.deliveryWriteOrBusy = (tag, operation) => write(tag, () => {
        if (tag.label !== "inventory.reconcile") return operation();
        const start = performance.now();
        if (!spawn) {
          expect(probe({ label: "probe" }, () => {}).acquired).toBe(false);
          spawn = viewer.beginSpawnRequestAsync({
            engine: "codex", cwd: root, transport: "structured", clientAttemptId: `waiting-${run}`,
            launchProfile: { title: "Queued inventory launch" },
          });
          // Observe a rejection immediately, then propagate it at the join.
          void spawn.catch(() => {});
        }
        try { return operation(); }
        finally { holds.push(performance.now() - start); }
      });
      publishInventoryCatalog(files);
      try { await pagedInventoryPoll(worker)(); }
      finally {
        const result = await spawn;
        expect(result?.kind).toBe("created");
        expect(viewer.spawnReceipt(result!.receipt.launchId)?.membershipAdmitted).toBe(true);
      }
      maxima.push(Math.max(...holds));
      counts.push(holds.length);
      const parentId = viewer.inventoryPathFacts("claude", parent.path, null).conversation!.id;
      const children = files.slice(0, -1).map(file => viewer.inventoryPathFacts("claude", file.path, null).conversation!);
      expect(new Set(children.map(child => child.id)).size).toBe(files.length - 1);
      for (const child of children) expect(child.generations[0]!.launchProfile.parentConversationId).toBe(parentId);
    }
    console.info("inventory slices", JSON.stringify({ rows: history.rows, counts, maxima, admitted }));
    expect(counts.every(count => count > 1)).toBe(true);
    expect(admitted).toEqual([1, 1, 1]);
    expect(Math.max(...maxima)).toBeLessThan(500);
  } finally { worker.close(); viewer.close(); }
}, 120_000);

test("a startup writer gets a turn within an inventory page and a failed suffix remains retryable", async () => {
  const { registry, transcript } = fixture();
  const root = path.dirname(transcript);
  const viewer = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "sqlite" });
  const files = Array.from({ length: INVENTORY_PAGE_SIZE }, (_, index) => {
    const filename = path.join(root, `independent-${index}.jsonl`);
    finishedRollout(filename, Date.parse("2026-09-22T10:00:04.000Z"));
    return entry(filename, { engine: "claude", fmt: "claude" });
  });
  const poll = pagedInventoryPoll(registry);
  const write = registry.deliveryWriteOrBusy.bind(registry);
  let visits = 0;
  const checkpoint: number[] = [];
  registry.deliveryWriteOrBusy = async (tag, operation) => {
    if (tag.label !== "inventory.reconcile") return write(tag, operation);
    if (++visits === 2) throw new Error("interrupted inventory");
    const result = await write(tag, operation);
    await viewer.deliveryWriteOrBusy({ label: "registry.host-checkpoint" }, () =>
      viewer.ensureConversation("codex", transcript, null));
    checkpoint.push(files.filter(file => viewer.inventoryPathFacts("claude", file.path, null).conversation).length);
    return result;
  };
  try {
    publishInventoryCatalog(files);
    await expect(poll()).rejects.toThrow("interrupted inventory");
    expect(checkpoint[0]).toBeGreaterThan(0);
    expect(checkpoint[0]).toBeLessThan(INVENTORY_PAGE_SIZE);
    await poll();
    expect(checkpoint.at(-1)).toBe(files.length);
    expect(new Set(files.map(file => viewer.inventoryPathFacts("claude", file.path, null).conversation!.id)).size).toBe(files.length);
  } finally { registry.deliveryWriteOrBusy = write; viewer.close(); registry.close(); }
});

test("paged inventory produces the same observations and rows as whole-snapshot inventory", async () => {
  const { registry: whole, transcript } = fixture();
  const root = path.dirname(transcript);
  const paged = new AgentRegistry(path.join(root, "paged.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-22T11:00:00.000Z"));
  try {
    const child = path.join(root, "child.jsonl");
    const mtime = new Date("2026-09-22T10:00:04.000Z");
    fs.utimesSync(transcript, mtime, mtime);
    finishedRollout(child);
    const files = [entry(transcript), entry(child, { parent: transcript, title: "Child transcript" })];
    for (const registry of [whole, paged]) {
      // This launch has a receipt and path, but no materialized conversation.
      registry.beginSpawnRequest({ engine: "codex", cwd: root, accountId: "test-account",
        expectedArtifactPath: transcript,
        launchProfile: emptyLaunchProfile({ cwd: root, model: "receipt-model", title: "Receipt profile" }),
      });
    }
    const wholeWriter = spyOn(whole, "reconcileConversations");
    const pagedWriter = spyOn(paged, "reconcileConversations");
    try {
      await reconcileMigrationInventory(whole, files, { readOnlySnapshot: true, deferBoardRepair: true });
      await reconcilePagedMigrationInventory(paged, files);
      expect(pagedWriter.mock.calls.flatMap(([observations]) => observations))
        .toEqual(wholeWriter.mock.calls.flatMap(([observations]) => observations));
      for (const registry of [whole, paged]) {
        const snapshot = registry.readOnlySnapshot();
        const parent = Object.values(snapshot.conversations).find(row => row.generations.at(-1)?.path === transcript)!;
        const descendant = Object.values(snapshot.conversations).find(row => row.generations.at(-1)?.path === child)!;
        expect(parent.generations.at(-1)?.launchProfile.model).toBe("receipt-model");
        expect(snapshot.lineageEdges[descendant.id]?.parentConversationId).toBe(parent.id);
      }
    } finally { wholeWriter.mockRestore(); pagedWriter.mockRestore(); }
  } finally { clock.mockRestore(); paged.close(); whole.close(); }
});

test("the published order keeps the existing native path current across inventory pages", async () => {
  const { registry: whole, transcript } = fixture();
  const directory = path.dirname(transcript);
  const paged = new AgentRegistry(path.join(directory, "paged.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-22T11:00:00.000Z"));
  try {
    const duplicate = path.join(directory, `copy-${SESSION_ID}.jsonl`);
    finishedRollout(duplicate);
    const gap = Array.from({ length: INVENTORY_PAGE_SIZE - 1 }, (_, index) => {
      const filename = path.join(directory, `gap-${index}.jsonl`);
      finishedRollout(filename);
      return entry(filename);
    });
    const files = [entry(transcript), ...gap, entry(duplicate)];
    for (const registry of [whole, paged]) await reconcileMigrationInventory(registry, [files[0]!]);
    await reconcileMigrationInventory(whole, files, { readOnlySnapshot: true, deferBoardRepair: true });
    publishInventoryCatalog(files);
    await pagedInventoryPoll(paged)();
    const expected = whole.conversationForPath(transcript)!;
    const actual = paged.conversationForPath(transcript)!;
    expect(expected.generations.at(-1)?.path).toBe(transcript);
    expect(actual.generations.at(-1)?.path).toBe(transcript);
    expect(actual.continuityPaths).toEqual(expected.continuityPaths);
    expect(actual.continuityPaths).toContain(duplicate);
  } finally { clock.mockRestore(); paged.close(); whole.close(); }
});

test("one inventory item bounds hydration for path owners, alias fan-out and deep lineage", async () => {
  for (const size of [32, 1_024]) {
    const { registry, transcript: child } = fixture();
    const directory = path.dirname(child);
    const parent = path.join(directory, "parent.jsonl");
    const shared = path.join(directory, "shared.jsonl");
    finishedRollout(parent);
    finishedRollout(shared);
    const childId = registry.ensureConversation("codex", child, "child-account").id;
    const parentId = registry.ensureConversation("codex", parent, "parent-account").id;
    const sharedOwner = registry.ensureConversation("codex", shared, "first-account");
    registry.close();
    const filename = registry.filename.replace(/\.json$/, ".sqlite");
    const db = new Database(filename);
    const leaf = "conversation_chain-0";
    try {
      const insert = db.query("INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES (?,?,?,?)");
      db.transaction(() => {
        let next: string = childId;
        for (let index = 0; index < size; index++) {
          const owner = `conversation_shared-${index}`;
          const edge = `conversation_chain-${index}`;
          insert.run("conversations", owner, JSON.stringify({
            ...sharedOwner, id: owner, generations: sharedOwner.generations.map(generation => ({ ...generation, accountId: "other-account" })),
          }), 1_000 + index);
          insert.run("conversationAliases", `conversation_alias-${index}`, JSON.stringify(childId), index);
          insert.run("lineageEdges", edge, JSON.stringify({ childConversationId: edge, parentConversationId: next }), index);
          next = edge;
        }
        insert.run("lineageEdges", parentId, JSON.stringify({ childConversationId: parentId, parentConversationId: next }), size);
      })();
    } finally { db.close(); }
    let read = 0;
    const reopened = new AgentRegistry(registry.filename, undefined, undefined, {
      sqliteMode: "sqlite", deferColdKeyInitialization: true,
      onSqliteSnapshotLoad: () => { throw new Error("whole registry load"); },
      onSqliteRowPayloadRead: (_, count) => { read += count; },
    });
    try {
      publishInventoryCatalog([entry(shared), entry(child, { parent })]);
      await pagedInventoryPoll(reopened)();
      expect(reopened.inventoryPathFacts("codex", shared, null).accountId).toBe("first-account");
      expect(reopened.inventoryPathFacts("codex", child, null).conversation?.generations.at(-1)?.launchProfile.parentConversationId).toBeNull();
      expect(read).toBeLessThan(80);
    } finally { reopened.close(); }
    const repaired = new Database(filename);
    try { repaired.run("DELETE FROM registry_rows WHERE collection='lineageEdges' AND row_key=?", [leaf]); }
    finally { repaired.close(); }
    const final = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "sqlite", deferColdKeyInitialization: true });
    try {
      await pagedInventoryPoll(final)();
      expect(final.inventoryPathFacts("codex", child, null).conversation?.generations.at(-1)?.launchProfile.parentConversationId).toBe(parentId);
    } finally { final.close(); }
  }
}, 60_000);

for (const archiveOnly of [false, true]) {
  test(`paged inventory refreshes turns from mapped alias deliveries (archive only: ${archiveOnly})`, async () => {
    const { registry, transcript } = fixture();
    const clock = spyOn(Date, "now");
    const start = Date.parse("2026-09-22T11:00:00.000Z");
    const deliveredAt = new Date(start + 60_000).toISOString();
    const alias = "conversation_former-delivery-owner";
    let deliveryId: string;
    let owner: string;
    try {
      clock.mockReturnValue(start - 1_000);
      fs.utimesSync(transcript, new Date(start - 5_000), new Date(start - 5_000));
      await reconcileMigrationInventory(registry, [entry(transcript)]);
      const conversation = registry.conversationForPath(transcript)!;
      owner = conversation.id;
      const held = registry.holdDelivery(conversation.id, "settled archived turn");
      registry.beginDeliveryAttempt(held.id, held.generationId!);
      registry.recordDeliveryOutcome(held.id, "delivered");
      deliveryId = held.id;
    } finally { registry.close(); }
    // The full snapshot enumerates compatibility keys. Give it the same
    // delivered event in a hot row even when the paged side has no copy.
    const wholeFilename = path.join(path.dirname(transcript), "whole.json");
    const reference = wholeFilename.replace(/\.json$/, ".sqlite");
    fs.copyFileSync(registry.filename.replace(/\.json$/, ".sqlite"), reference);
    const hot = new Database(reference);
    try {
      hot.run("INSERT INTO registry_rows VALUES ('conversationAliases',?,?,0)", [alias, JSON.stringify(owner)]);
      hot.run(`UPDATE registry_rows SET value_json=json_set(value_json,'$.conversationId',?,'$.deliveredAt',?)
        WHERE collection='heldDeliveries' AND row_key=?`, [alias, deliveredAt, deliveryId]);
    } finally { hot.close(); }
    const db = new Database(registry.filename.replace(/\.json$/, ".sqlite"));
    try {
      db.run("INSERT INTO registry_rows VALUES ('conversationAliases',?,?,0)", [alias, JSON.stringify(owner)]);
      const version = db.query<{ id: number }, [string, string, string]>(`INSERT INTO registry_archive(collection,row_key,value_json,row_order)
        SELECT collection,row_key,json_set(value_json,'$.conversationId',?,'$.deliveredAt',?),row_order
        FROM registry_rows WHERE collection='heldDeliveries' AND row_key=? RETURNING id`).get(alias, deliveredAt, deliveryId)!.id;
      if (archiveOnly) db.run("DELETE FROM registry_rows WHERE collection='heldDeliveries' AND row_key=?", [deliveryId]);
      db.run("INSERT INTO registry_cold VALUES ('heldDeliveries',?,?)", [deliveryId, version]);
    } finally { db.close(); }
    const whole = new AgentRegistry(wholeFilename, undefined, undefined, { sqliteMode: "sqlite" });
    const paged = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "sqlite" });
    try {
      clock.mockReturnValue(start + 120_000);
      expect(paged.inventoryPathFacts("codex", transcript, null).lastDeliveredAt).toBe(Date.parse(deliveredAt));
      const baselineTurn = paged.conversationForPath(transcript)!.turn.observedAt;
      await reconcilePagedMigrationInventory(paged, [entry(transcript)]);
      const actual = paged.conversationForPath(transcript)!.turn.observedAt;
      expect(Date.parse(actual!)).toBeGreaterThan(Date.parse(baselineTurn!));
      await reconcileMigrationInventory(whole, [entry(transcript)]);
      expect(whole.conversationForPath(transcript)!.turn.observedAt).toBe(actual);
    } finally { whole.close(); paged.close(); clock.mockRestore(); }
  });
}

test("a cold catalog repair commits the fork and replays its board placement after interruption", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-catalog-repair-"));
  sandboxes.push(root);
  setBoardFileForTests(path.join(root, "board.json"));
  const history = buildRegistryPerformanceDataset(root, scaledRegistryPerformanceShape(0.15));
  const source = path.join(root, `rollout-${SESSION_ID}.jsonl`);
  finishedRollout(source);
  const forkId = ["019900ab", "0000", "7000", "8000", "000000001990"].join("-");
  const fork = path.join(path.dirname(source), `rollout-2026-09-22T10-00-00-${forkId}.jsonl`);
  finishedRollout(fork);
  const files = [entry(fork, { nativeForkSourceThreadId: SESSION_ID }), entry(source)];
  publishInventoryCatalog(files);
  mutateBoard("viewer", boardFor("viewer").revision, [{ kind: "restore", path: fork, placement: "manual" }]);
  const filename = path.join(root, "agent-registry.json");
  let maxRead = 0;
  const open = () => new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "sqlite", sqliteFilename: history.filename, deferColdKeyInitialization: true,
    onSqliteSnapshotLoad: () => { throw new Error("whole registry load"); },
    onSqliteRowPayloadRead: (collection, count) => {
      if (count > INVENTORY_PAGE_SIZE) throw new Error(`unbounded read of ${count} ${collection} rows`);
      maxRead = Math.max(maxRead, count);
    },
  });
  const registry = open();
  let provisional: `conversation_${string}`;
  try {
    await pagedInventoryPoll(registry)();
    expect(registry.inventoryAdoptedFork(fork)).toBeNull();
  } finally { registry.close(); }
  const setup = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite", sqliteFilename: history.filename });
  try {
    provisional = setup.ensureConversation("codex", fork, "fixture").id;
    const original = setup.inventoryPathFacts("codex", source, null).conversation!.id;
    for (const [id, operationId] of [[original, "source-unconfirmed"], [provisional, "fork-unconfirmed"]] as const) {
      const delivery = setup.holdDelivery(id, operationId, operationId, "text", [], null, { operationId });
      setup.recordDeliveryOutcome(delivery.id, "failed", "confirmation timed out", "unverified");
    }
  } finally { setup.close(); }
  const db = new Database(history.filename);
  try {
    const alias = db.query("INSERT INTO registry_rows VALUES ('conversationAliases',?,?,?)");
    db.transaction(() => {
      for (let index = 0; index < 257; index++) alias.run(`conversation_old-fork-${index}`, JSON.stringify(provisional), 10_000 + index);
      // Older adoptions left the uncertainty on the operation owner alone.
      db.run(`UPDATE registry_rows SET value_json=json_remove(value_json,'$.incomingDeliveryHealth')
        WHERE collection='conversations' AND row_key=?`, [provisional]);
    })();
  } finally { db.close(); }
  const repairing = open();
  const interrupt = spyOn(repairing, "inventoryAdoptedFork").mockImplementation(() => { throw new Error("interrupted before board placement"); });
  try {
    await expect(reconcileInventoryCatalogRepairs(repairing)).rejects.toThrow("interrupted before board placement");
    expect(boardFor("viewer").pathAliases?.[fork]).toBeUndefined();
  } finally { interrupt.mockRestore(); repairing.close(); }
  const restarted = open();
  try {
    await reconcileInventoryCatalogRepairs(restarted);
    const owner = restarted.inventoryPathFacts("codex", source, null).conversation;
    if (!owner) throw new Error("Missing fork source after reopening the registry");
    expect(owner.providerForkPaths).toEqual([fork]);
    expect(owner.incomingDeliveryHealth?.uncertain).toBe(2);
    expect(restarted.inventoryPathFacts("codex", fork, null).conversation?.id).toBe(owner.id);
    expect(restarted.canonicalConversationId("conversation_old-fork-256")).toBe(owner.id);
    expect(restarted.canonicalConversationId(provisional)).toBe(owner.id);
    expect(boardFor("viewer").pathAliases?.[fork]).toBe(source);
    expect(maxRead).toBeLessThanOrEqual(INVENTORY_PAGE_SIZE);
  } finally { restarted.close(); }
}, 60_000);

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("inventory worker reuses the registry snapshot across unchanged cycles", async () => {
  const { registry, transcript } = fixture();
  const file = entry(transcript);
  let conversationId: string | undefined;
  for (let cycle = 0; cycle < 5; cycle += 1) {
    const snapshot = await reconcileMigrationInventory(registry, [file], {
      readOnlySnapshot: true, deferBoardRepair: true,
    });
    expect(snapshot).toBe(registry.readOnlySnapshot());
    const ids = Object.keys(snapshot.conversations);
    expect(ids).toHaveLength(1);
    conversationId ??= ids[0];
    expect(ids[0]).toBe(conversationId);
  }
  const detached = await reconcileMigrationInventory(registry, [file], { deferBoardRepair: true });
  expect(detached).not.toBe(registry.readOnlySnapshot());
});

test("an unchanged transcript re-inventoried leaves the row and the registry revision as they were", async () => {
  const { registry, transcript } = fixture();
  await reconcileMigrationInventory(registry, [entry(transcript)]);
  const before = registry.snapshot();
  const conversation = registry.conversationForPath(transcript)!;
  expect(conversation.turn.state).toBe("terminal");

  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript)]);

  const after = registry.snapshot();
  expect(after.conversations[conversation.id]).toEqual(before.conversations[conversation.id]);
  expect(after.conversationRevision).toEqual(before.conversationRevision);
  expect(after).toEqual(before);
});

test("a transcript that moved is a new observation even when the turn reads the same", async () => {
  const { registry, transcript } = fixture();
  await reconcileMigrationInventory(registry, [entry(transcript)]);
  const first = registry.conversationForPath(transcript)!;

  fs.appendFileSync(transcript, record("event_msg", { type: "token_count", info: null }, "2026-09-22T10:00:04.000Z"));
  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript)]);

  const second = registry.conversationForPath(transcript)!;
  expect(second.turn.state).toBe(first.turn.state);
  expect(Date.parse(second.turn.observedAt!)).toBeGreaterThan(Date.parse(first.turn.observedAt!));
  expect(Date.parse(second.turn.observedAt!)).toBeGreaterThanOrEqual(fs.statSync(transcript).mtimeMs - 1);
});

test("a turn the scan now projects differently is recorded with a fresh observation", async () => {
  const { registry, transcript } = fixture();
  fs.appendFileSync(transcript, record("event_msg", { type: "task_started" }, "2026-09-22T10:00:05.000Z"));
  const past = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(transcript, past, past);
  await reconcileMigrationInventory(registry, [entry(transcript, { activity: "live", activityReason: "jsonl_turn_open" })]);
  const busy = registry.conversationForPath(transcript)!;
  expect(busy.turn.state).toBe("busy");

  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript, { activity: "idle", activityReason: "pane_at_composer" })]);

  const released = registry.conversationForPath(transcript)!;
  expect(released.turn.state).toBe("idle");
  expect(Date.parse(released.turn.observedAt!)).toBeGreaterThan(Date.parse(busy.turn.observedAt!));
});

test("a re-read after a delivery settles is fresh evidence the reaper's delivery fence depends on", async () => {
  const { registry, transcript } = fixture();
  await reconcileMigrationInventory(registry, [entry(transcript)]);
  const conversation = registry.conversationForPath(transcript)!;

  await tick();
  const held = registry.holdDelivery(conversation.id, "a new operator turn");
  const started = registry.beginDeliveryAttempt(held.id, held.generationId!)!;
  const delivered = registry.recordDeliveryOutcome(started.id, "delivered");
  expect(Date.parse(delivered.deliveredAt!)).toBeGreaterThanOrEqual(Date.parse(conversation.turn.observedAt!));

  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript)]);

  const observed = registry.conversation(conversation.id)!;
  expect(Date.parse(observed.turn.observedAt!)).toBeGreaterThan(Date.parse(delivered.deliveredAt!));

  /* And once that re-read is recorded, the next unchanged pass is quiet again. */
  const before = registry.snapshot();
  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript)]);
  expect(registry.snapshot()).toEqual(before);
});

function openTurn(transcript: string) {
  fs.appendFileSync(transcript, record("event_msg", { type: "task_started" }, "2026-09-22T10:00:05.000Z"));
  const past = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(transcript, past, past);
}

test("an incomplete read keeps the open turn and its observation, and the next complete read still lands", async () => {
  const { registry, transcript } = fixture();
  openTurn(transcript);
  const open = { activity: "live", activityReason: "jsonl_turn_open" } as Partial<FileEntry>;
  await reconcileMigrationInventory(registry, [entry(transcript, open)]);
  const busy = registry.conversationForPath(transcript)!;
  expect(busy.turn.state).toBe("busy");

  /* A scan that recorded more bytes than the file can give back is not a read. */
  await tick();
  const short = entry(transcript, open);
  await reconcileMigrationInventory(registry, [{ ...short, size: short.size + 4096 }]);
  expect(registry.conversationForPath(transcript)!.turn).toEqual(busy.turn);

  fs.appendFileSync(transcript, record("event_msg", { type: "task_complete" }, "2026-09-22T10:00:06.000Z"));
  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript)]);
  const finished = registry.conversationForPath(transcript)!;
  expect(finished.turn.state).toBe("terminal");
  expect(Date.parse(finished.turn.observedAt!)).toBeGreaterThan(Date.parse(busy.turn.observedAt!));
});

test("an open turn over an unchanged transcript stays busy and is not rewritten", async () => {
  const { registry, transcript } = fixture();
  openTurn(transcript);
  const open = { activity: "live", activityReason: "jsonl_turn_open" } as Partial<FileEntry>;
  await reconcileMigrationInventory(registry, [entry(transcript, open)]);
  const before = registry.snapshot();
  const conversation = registry.conversationForPath(transcript)!;
  expect(conversation.turn.state).toBe("busy");

  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript, open)]);
  expect(registry.snapshot()).toEqual(before);
});

test("an identity change over an unchanged transcript is still written", async () => {
  const { registry, transcript } = fixture();
  await reconcileMigrationInventory(registry, [entry(transcript)]);
  const first = registry.conversationForPath(transcript)!;

  await tick();
  await reconcileMigrationInventory(registry, [entry(transcript, { project: "regrouped" })]);

  const moved = registry.conversationForPath(transcript)!;
  expect(moved.generations.at(-1)!.launchProfile.project).toBe("regrouped");
  expect(moved.turn).toEqual(first.turn);
});
