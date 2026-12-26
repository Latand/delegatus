import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { heapStats } from "bun:jsc";
import { afterEach, expect, spyOn, test } from "bun:test";

import { normalizeRegistry, type RegistryFile } from "./registry";
import { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } from "./registryPerformanceDataset";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";
import { readAttribution } from "@/lib/readAttribution";
import * as sqliteReads from "@/lib/sqliteReadAttribution";

const directories: string[] = [];
const stores: SqliteAgentRegistryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(extraOpen = 0) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-generations-"));
  directories.push(directory);
  const shape = scaledRegistryPerformanceShape(0.05);
  shape.pendingDeliveries += extraOpen;
  shape.heldDeliveries += extraOpen;
  const dataset = buildRegistryPerformanceDataset(directory, shape);
  let completeLoads = 0;
  const counts = { reads: 0, parses: 0 };
  const open = (counted: boolean) => {
    const store = new SqliteAgentRegistryStore(dataset.filename, {
      normalize: normalizeRegistry,
      initialSnapshot: () => { throw new Error("the dataset must already exist"); },
      ...(counted ? {
        onSnapshotLoad: () => { completeLoads += 1; },
        onRowPayloadRead: (_collection: string, count: number) => { counts.reads += count; },
        onRowPayloadParse: (_collection: string, count: number) => { counts.parses += count; },
      } : {}),
    });
    stores.push(store);
    return store;
  };
  const reader = open(true);
  const writer = open(false);
  const judge = open(false);
  const receipt = dataset.grantSubjects.find(subject => subject.collection === "receipts")!.key;
  return { dataset, reader, writer, judge, receipt, counts, completeLoads: () => completeLoads };
}

function accessors(): number {
  Bun.gc(true);
  return (heapStats().objectTypeCounts as Record<string, number>).GetterSetter ?? 0;
}

test("loading a fully hot journal preserves row order without a point read per additional row", () => {
  const { reader, writer, dataset } = fixture();
  const before = reader.readOnlySnapshot().file;
  let lastRead = "", journalRows = 0, journalGets = 0;
  const fresh = new SqliteAgentRegistryStore(dataset.filename, {
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("the dataset must already exist"); },
    onRowPayloadRead: (collection, count) => {
      if (collection !== "agentStateJournal") return;
      journalRows += count;
      if (lastRead === "registry.get") journalGets += count;
    },
  });
  stores.push(fresh);
  const original = readAttribution.sync;
  readAttribution.sync = (name, work, ...args) => {
    const result = original(name, work, ...args);
    lastRead = name;
    return result;
  };
  try {
    const keys = Array.from({ length: 80 }, (_, index) => `journal-fixture-${79 - index}`);
    writer.mutate(file => {
      for (const [index, id] of keys.entries()) {
        file.agentStateJournal[id] = { version: 1, id, subject: "fixture", at: index, from: null, to: null,
          reason: "fixture", divergence: null, writer: { pid: 42, startIdentity: "fixture", bootEpoch: "fixture" },
          release: "fixture", evidence: [] };
      }
    }, false);
    const after = fresh.readOnlySnapshot().file;
    expect(Object.keys(after.agentStateJournal)).toEqual([...Object.keys(before.agentStateJournal), ...keys]);
    expect(keys.map(key => after.agentStateJournal[key]!.at)).toEqual(keys.map((_, index) => index));
    expect(before.agentStateJournal[keys[0]!]).toBeUndefined();
    expect(journalRows).toBe(Object.keys(after.agentStateJournal).length);
    expect(journalGets).toBe(0);
  } finally { readAttribution.sync = original; }
});

test("a peer write and archival at a page boundary leave the in-flight journal at its starting revision", () => {
  const { dataset, writer, receipt } = fixture();
  const keys = Array.from({ length: 36 }, (_, index) => `page-journal-${index}`);
  writer.mutate(file => {
    for (const [index, id] of keys.entries()) {
      file.agentStateJournal[id] = { version: 1, id, subject: "fixture", at: index, from: null, to: null,
        reason: `before-${index}`, divergence: null, writer: { pid: 42, startIdentity: "fixture", bootEpoch: "fixture" },
        release: "fixture", evidence: [] };
    }
    file.receipts["page-settled"] = { ...file.receipts[receipt]!, launchId: "page-settled", state: "failed", key: null, queuedPinnedSpawn: null };
  }, false);
  const startingRevision = writer.revision();
  let scanned = 0;
  let archived = 0;
  const reader = new SqliteAgentRegistryStore(dataset.filename, {
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("the dataset must already exist"); },
    onRowPayloadRead(collection, count) {
      if (collection !== "agentStateJournal") return;
      scanned += count;
      if (scanned !== 16) return;
      writer.mutate(file => { file.agentStateJournal[keys[30]!]!.reason = "after-30"; }, false);
      archived = writer.archiveInactive(1);
    },
  });
  stores.push(reader);
  const inFlight = reader.readOnlySnapshot();
  expect(archived).toBe(1);
  using peer = new Database(dataset.filename, { readonly: true });
  expect(peer.query("SELECT row_key FROM registry_cold WHERE collection='receipts' AND row_key='page-settled'").get())
    .toEqual({ row_key: "page-settled" });
  expect(inFlight.file.agentStateJournal[keys[30]!]!.reason).toBe("before-30");
  expect(inFlight.revision).toBe(startingRevision);
  const next = reader.readOnlySnapshot();
  expect(next.revision).toBe(writer.revision());
  expect(next.file.agentStateJournal[keys[30]!]!.reason).toBe("after-30");
});

test("archived receipts with identical claim JSON isolate mutations to their own projection", () => {
  const { reader, dataset } = fixture();
  const db = new Database(dataset.filename, { readonly: true });
  let keys: string[];
  try {
    keys = db.query<{ row_key: string }, []>(`SELECT a.row_key FROM registry_cold c
      JOIN registry_archive a ON a.id = c.archive_id WHERE c.collection = 'receipts'
      AND json_extract(a.value_json, '$.launchProfile.mcpServers') = '["viewer"]'
      ORDER BY a.row_order LIMIT 2`).all().map(row => row.row_key);
  } finally { db.close(); }
  expect(keys).toHaveLength(2);
  const [left, right] = keys as [string, string];
  const held = reader.readOnlySnapshot().file.receipts;
  const mutable = reader.snapshot().file.receipts;
  const expected = ["viewer"];
  expect(mutable[left]!.launchProfile.mcpServers).toEqual(expected);
  expect(mutable[right]!.launchProfile.mcpServers).toEqual(expected);
  mutable[left]!.launchProfile.mcpServers.length = 0;
  expect(mutable[left]!.launchProfile.mcpServers).toEqual([]);
  expect(mutable[right]!.launchProfile.mcpServers).toEqual(expected);
  expect(held[left]!.launchProfile.mcpServers).toEqual(expected);
  const changed = Reflect.set(held[left]!.launchProfile.mcpServers, "length", 0);
  expect(held[right]!.launchProfile.mcpServers).toEqual(expected);
  expect(changed).toBe(false);
});

test("a cold projection page decodes repeated claim text once and keeps each operation's delivery", () => {
  const { reader, dataset } = fixture();
  const parse = spyOn(sqliteReads, "parseSqliteJson");
  const projections = new Map<string, number>();
  let file: RegistryFile;
  try {
    file = reader.readOnlySnapshot().file;
    for (const [json] of parse.mock.calls) {
      if (json.startsWith('{"launchProfile":{"mcpServers":') && json.includes(',"generations":')) {
        projections.set(json, (projections.get(json) ?? 0) + 1);
      }
    }
  } finally { parse.mockRestore(); }
  expect(dataset.coldOperationIds.length).toBeGreaterThanOrEqual(4);
  expect(projections.size).toBeGreaterThan(1);
  for (const count of projections.values()) expect(count).toBeLessThanOrEqual(Math.ceil(dataset.coldRows / 64));
  for (const id of dataset.coldOperationIds.slice(0, 4)) {
    const owner = file.deliveryOperationOwners[id]!;
    expect(file.heldDeliveries[owner.deliveryId]?.command.operationId).toBe(id);
  }
});

test("a preparation after a few commits replays them and assembles no new view of the whole registry", async () => {
  const { dataset, reader, writer, judge, receipt, completeLoads } = fixture();
  const first = (await reader.prepareReadOnlySnapshot()).file;
  const loaded = completeLoads();
  expect(loaded).toBeGreaterThan(0);
  const held: RegistryFile[] = [];
  const before = accessors();
  const rounds = 10;
  for (let round = 1; round <= rounds; round++) {
    writer.mutate((file) => { file.receipts[receipt]!.clientAttemptId = `attempt-${round}`; }, false);
    const prepared = await reader.prepareReadOnlySnapshot();
    expect(prepared.revision).toBe(judge.snapshot().revision);
    held.push(prepared.file);
  }
  // Every held view is a view a caller may still be reading: before the
  // change each one kept its own reader and one accessor per archived row.
  expect(completeLoads()).toBe(loaded);
  expect((accessors() - before) / rounds).toBeLessThan(dataset.coldRows / 2);
  held.forEach((view, index) => {
    expect(view.receipts[receipt]!.clientAttemptId).toBe(`attempt-${index + 1}`);
    expect(Object.keys(view.receipts)).toEqual(Object.keys(first.receipts));
  });
  expect(first.receipts[receipt]!.clientAttemptId).not.toBe("attempt-1");
  expect(held.at(-1)!.receipts[receipt]).toEqual(judge.snapshot().file.receipts[receipt]!);
  expect(reader.readOnlySnapshot().file).toBe(held.at(-1)!);
});

test("preparing a snapshot after a peer write seeks the journal bounds without scanning retained changes", async () => {
  const { dataset, reader, writer, receipt } = fixture();
  const initial = await reader.prepareReadOnlySnapshot();
  writer.mutate(file => { file.receipts[receipt]!.clientAttemptId = "journal-bounds"; }, false);
  const queries = spyOn(Database.prototype, "query");
  let bounds: string[];
  try {
    const next = await reader.prepareReadOnlySnapshot();
    expect(next.file.receipts[receipt]!.clientAttemptId).toBe("journal-bounds");
    expect(initial.file.receipts[receipt]!.clientAttemptId).not.toBe("journal-bounds");
    bounds = queries.mock.calls.map(([sql]) => sql)
      .filter(sql => /FROM registry_changes/i.test(sql) && /(?:MIN|MAX)\(seq\)/i.test(sql));
  } finally { queries.mockRestore(); }
  const db = new Database(dataset.filename, { readonly: true });
  try {
    expect(bounds.length).toBeGreaterThan(0);
    for (const sql of new Set(bounds)) {
      const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
      expect(plan.map(row => row.detail).filter(detail => /SCAN registry_changes/i.test(detail))).toEqual([]);
    }
  } finally { db.close(); }
});

test("a short journal yields between pages and a cancelled waiter leaves its peer a complete view", async () => {
  const { reader, writer, receipt, completeLoads } = fixture();
  const initial = await reader.prepareReadOnlySnapshot();
  const loaded = completeLoads();
  const template = initial.file.receipts[receipt]!;
  const keys = Array.from({ length: 192 }, (_, index) => `short-replay-${index}`);
  writer.mutate(file => {
    for (const launchId of keys) file.receipts[launchId] = { ...template, launchId };
  }, false);

  const controller = new AbortController();
  const cancelled = reader.prepareReadOnlySnapshot(controller.signal, { recoveryIndexes: false });
  let pages = 0;
  let between = false;
  const peer = reader.prepareReadOnlySnapshot(undefined, { recoveryIndexes: false, onSlice: () => {
    if (++pages === 1) {
      controller.abort(new Error("reader withdrew"));
      setImmediate(() => { between = true; });
    }
  } });
  await expect(cancelled).rejects.toThrow("reader withdrew");
  const current = await peer;
  expect(pages).toBeGreaterThan(1);
  expect(between).toBe(true);
  expect(completeLoads()).toBe(loaded);
  expect(current.revision).toBe(writer.revision());
  expect(Object.keys(current.file.receipts)).toEqual([...Object.keys(initial.file.receipts), ...keys]);
  expect(initial.file.receipts[keys[0]!]).toBeUndefined();
  expect(current.file.receipts[keys.at(-1)!]).toEqual(writer.snapshot().file.receipts[keys.at(-1)!]);
});

/* Agents rewrite the same few rows (agent state, metrics, the revision) about
   ten times a second, so the half minute between two preparations journals
   some 300 entries on a few dozen rows. The replay folds them into one change per row. */
test("a preparation after many commits to a few rows replays them without a whole load", async () => {
  const { reader, writer, judge, receipt, completeLoads } = fixture();
  await reader.prepareReadOnlySnapshot();
  const loaded = completeLoads();
  for (let round = 1; round <= 300; round++) {
    writer.mutate((file) => { file.receipts[receipt]!.clientAttemptId = `attempt-${round}`; }, false);
  }
  const prepared = await reader.prepareReadOnlySnapshot();
  expect(completeLoads()).toBe(loaded);
  expect(prepared.file.receipts[receipt]!.clientAttemptId).toBe("attempt-300");
  expect(prepared.revision).toBe(judge.snapshot().revision);
  expect(prepared.file.receipts[receipt]).toEqual(judge.snapshot().file.receipts[receipt]!);
}, 60_000);

/* A whole preparation reads, parses and normalizes every hot row; on an
   installed registry that is 305 MB, and a controller that rewrites a few
   hundred rows at once used to send the next preparation through it. */
test("a preparation after changes to more rows than one step replays replays them in slices on the published reader", async () => {
  const { reader, writer, receipt, counts, completeLoads, dataset } = fixture();
  await reader.prepareReadOnlySnapshot();
  const loaded = completeLoads();
  const template = writer.snapshot().file.receipts[receipt]!;
  for (let round = 0; round < 300; round++) {
    writer.mutate((file) => { file.receipts[`replay-bound-${round}`] = { ...template, launchId: `replay-bound-${round}` }; }, false);
  }
  counts.reads = 0;
  let slices = 0;
  const prepared = await reader.prepareReadOnlySnapshot(undefined, { onSlice: () => { slices += 1; } });
  expect(completeLoads()).toBe(loaded);
  expect(slices).toBeGreaterThan(0);
  /* The rows the journal names and the attestors their decisions read: a few
     keyed reads per row, never the hot set a whole load reads. */
  expect(counts.reads).toBeGreaterThanOrEqual(300);
  expect(counts.reads).toBeLessThanOrEqual(300 * 6);
  const whole = wholeLoad(dataset.filename);
  const wholeFile = (await whole.prepareReadOnlySnapshot()).file;
  expect(prepared.revision).toBe(whole.revision());
  expect(Object.keys(prepared.file.receipts)).toEqual(Object.keys(wholeFile.receipts));
  for (let round = 0; round < 300; round++) {
    expect(prepared.file.receipts[`replay-bound-${round}`]).toEqual(wholeFile.receipts[`replay-bound-${round}`]!);
  }
}, 60_000);

function wholeLoad(filename: string): SqliteAgentRegistryStore {
  const store = new SqliteAgentRegistryStore(filename, {
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("the dataset must already exist"); },
  });
  stores.push(store);
  return store;
}

type SliceProbe = { preparingReader: { sliced?: true } | null; preparedReader: { sliceReplay: unknown } | null };
const sliceProbe = (store: SqliteAgentRegistryStore) => store as unknown as SliceProbe;

/* A replay held half-applied across a slice boundary must never be what a
   synchronous read sees: the read finishes it, then sees every commit. */
test("a synchronous read during a sliced replay finishes the replay and reads its own writes", async () => {
  const { reader, writer, receipt, completeLoads, dataset } = fixture();
  await reader.prepareReadOnlySnapshot();
  const loaded = completeLoads();
  const template = writer.snapshot().file.receipts[receipt]!;
  writer.mutate((file) => {
    for (let index = 0; index < 3_000; index++) file.receipts[`sliced-${index}`] = { ...template, launchId: `sliced-${index}` };
  }, false);
  let midReplay: RegistryFile | null = null;
  let stillReplaying = false;
  const pending = reader.prepareReadOnlySnapshot(undefined, { onSlice: () => {
    const probe = sliceProbe(reader);
    if (midReplay || !probe.preparingReader?.sliced || !probe.preparedReader?.sliceReplay) return;
    stillReplaying = true;
    writer.mutate((file) => { file.receipts[receipt]!.clientAttemptId = "written-during-the-replay"; }, false);
    midReplay = reader.readOnlySnapshot().file;
    expect(probe.preparedReader.sliceReplay).toBeNull();
  } });
  const prepared = await pending;
  expect(stillReplaying).toBe(true);
  expect(midReplay!.receipts["sliced-2999"]?.launchId).toBe("sliced-2999");
  expect(midReplay!.receipts[receipt]!.clientAttemptId).toBe("written-during-the-replay");
  expect(prepared.file.receipts["sliced-2999"]?.launchId).toBe("sliced-2999");
  expect(completeLoads()).toBe(loaded);
  const whole = wholeLoad(dataset.filename);
  const wholeFile = (await whole.prepareReadOnlySnapshot()).file;
  const latest = reader.readOnlySnapshot();
  expect(latest.revision).toBe(whole.revision());
  expect(Object.keys(latest.file.receipts)).toEqual(Object.keys(wholeFile.receipts));
  expect(latest.file.receipts[receipt]).toEqual(wholeFile.receipts[receipt]!);
}, 60_000);

test("closing the store during a sliced replay refuses the preparation and leaves no transaction open", async () => {
  const { reader, writer, receipt } = fixture();
  await reader.prepareReadOnlySnapshot();
  const template = writer.snapshot().file.receipts[receipt]!;
  writer.mutate((file) => {
    for (let index = 0; index < 3_000; index++) file.receipts[`closing-${index}`] = { ...template, launchId: `closing-${index}` };
  }, false);
  let closed = false;
  const pending = reader.prepareReadOnlySnapshot(undefined, { onSlice: () => {
    const probe = sliceProbe(reader);
    if (closed || !probe.preparedReader?.sliceReplay) return;
    closed = true;
    reader.close();
  } });
  await expect(pending).rejects.toThrow(/closed/);
  expect(closed).toBe(true);
  stores.splice(stores.indexOf(reader), 1);
  /* The reader's read transaction rolled back: a writer can still checkpoint and commit. */
  writer.mutate((file) => { file.receipts[receipt]!.clientAttemptId = "after-close"; }, false);
  expect(writer.snapshot().file.receipts[receipt]!.clientAttemptId).toBe("after-close");
}, 60_000);

/* A journal that no longer reaches the published view takes the whole
   preparation, and that preparation parses only what changed: the writer
   and every reader share one parse per stored row. */
test("a trimmed journal takes the whole preparation, which reuses the shared parse of every unchanged row", async () => {
  // Settled grant checks now parse only authority fields. Keep the
  // original minimum workload of 500 full payload parses.
  const { reader, writer, receipt, counts, completeLoads, dataset } = fixture(100);
  const first = await reader.prepareReadOnlySnapshot();
  const hotRows = counts.reads;
  const firstParses = counts.parses;
  expect(hotRows).toBeGreaterThan(500);
  expect(firstParses).toBeGreaterThan(500);
  const cachedParses = [...(reader as unknown as { rowCache: Map<string, Map<string, unknown>> }).rowCache.values()]
    .reduce((sum, cache) => sum + cache.size, 0);
  expect(cachedParses).toBeGreaterThan(100);
  const loaded = completeLoads();
  const template = writer.snapshot().file.receipts[receipt]!;
  for (let round = 0; round < 3; round++) {
    writer.mutate((file) => { file.receipts[`trimmed-${round}`] = { ...template, launchId: `trimmed-${round}` }; }, false);
  }
  const journal = new Database(dataset.filename);
  try {
    const last = journal.query<{ seq: number }, []>("SELECT MAX(seq) AS seq FROM registry_changes").get()!.seq;
    journal.query("DELETE FROM registry_changes WHERE seq < ?").run(last);
  } finally { journal.close(); }
  counts.reads = 0;
  counts.parses = 0;
  const prepared = await reader.prepareReadOnlySnapshot();
  expect(completeLoads()).toBe(loaded + 1);
  expect(counts.reads).toBeGreaterThanOrEqual(hotRows);
  /* A reader with a cache of its own parsed every hot row again here. What
     remains is archived rows, which are never cached, and the new rows: none
     of the parses the shared cache held is repeated. */
  expect(counts.parses).toBeLessThanOrEqual(firstParses - cachedParses + 3);
  expect(prepared.file.receipts["trimmed-2"]?.launchId).toBe("trimmed-2");
  expect(Object.keys(prepared.file.receipts)).toEqual([...Object.keys(first.file.receipts), "trimmed-0", "trimmed-1", "trimmed-2"]);
}, 60_000);

/* About three conversation rows change a minute on an installed registry, and
   each one used to send the next preparation through a whole load of every
   hot row (305 MB there). A receipt's artifact state is derived from its
   conversation, so the replay re-derives exactly the receipts that reach it. */
test("a conversation change is replayed, re-deriving the receipts it materializes as a whole load does", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-conversation-replay-"));
  directories.push(directory);
  const dataset = buildRegistryPerformanceDataset(directory, scaledRegistryPerformanceShape(0.05));
  let loads = 0;
  let reads = 0;
  const open = (observed: boolean) => {
    const store = new SqliteAgentRegistryStore(dataset.filename, {
      normalize: normalizeRegistry,
      initialSnapshot: () => { throw new Error("the dataset must already exist"); },
      ...(observed ? { onSnapshotLoad: () => { loads += 1; }, onRowPayloadRead: (_collection: string, count: number) => { reads += count; } } : {}),
    });
    stores.push(store);
    return store;
  };
  const reader = open(true);
  const writer = open(false);
  const wholeLoad = async (key: string) => {
    const judge = open(false);
    const receipt = (await judge.prepareReadOnlySnapshot()).file.receipts[key];
    judge.close();
    stores.splice(stores.indexOf(judge), 1);
    return receipt;
  };
  const first = (await reader.prepareReadOnlySnapshot()).file;
  /* Hot rows only: writing an archived row moves its archive version, which
     the cooperative preparation handles by design. */
  const archive = new Database(dataset.filename, { readonly: true });
  const cold = new Set(archive.query<{ key: string }, []>(
    "SELECT collection || ':' || row_key AS key FROM registry_cold WHERE collection IN ('receipts','conversations')").all().map(row => row.key));
  archive.close();
  const key = Object.keys(first.receipts).find(candidate => {
    const receipt = first.receipts[candidate]!;
    const conversation = first.conversations[receipt.conversationId];
    return receipt.transport === "structured" && receipt.state === "completed"
      && !cold.has(`receipts:${candidate}`) && !cold.has(`conversations:${receipt.conversationId}`)
      && conversation?.engine === receipt.engine && conversation.generations.length > 0;
  })!;
  expect(key).toBeDefined();
  const conversationId = first.receipts[key]!.conversationId;
  const artifactPath = path.join(directory, "replayed-generation.jsonl");
  writer.mutate((file) => {
    Object.assign(file.receipts[key]!, { artifactLifecycle: "pending", completionMode: "observed-completed", artifactPath });
  }, false);
  const pending = await reader.prepareReadOnlySnapshot();
  expect(pending.file.receipts[key]!.artifactLifecycle).toBe("pending");
  const loaded = loads;

  reads = 0;
  writer.mutate((file) => {
    const conversation = file.conversations[conversationId]!;
    conversation.generations.push({ ...JSON.parse(JSON.stringify(conversation.generations[0]!)), id: "replayed-generation", path: artifactPath });
  }, false);
  /* The stored receipt still says pending: what the view shows is derived. */
  const stored = new Database(dataset.filename, { readonly: true });
  try {
    expect(stored.query<{ lifecycle: string }, [string]>(
      "SELECT json_extract(value_json,'$.artifactLifecycle') AS lifecycle FROM registry_hot_rows WHERE collection='receipts' AND row_key=?").get(key)?.lifecycle).toBe("pending");
  } finally { stored.close(); }
  const materialized = await reader.prepareReadOnlySnapshot();
  expect(loads).toBe(loaded);
  expect(reads).toBeLessThan(20);
  expect(materialized.file.receipts[key]!.artifactLifecycle).toBe("materialized");
  expect(materialized.file.receipts[key]).toEqual((await wholeLoad(key))!);
  expect(materialized.file.conversations[conversationId]).toEqual(open(false).snapshot().file.conversations[conversationId]!);

  writer.mutate((file) => {
    const conversation = file.conversations[conversationId]!;
    conversation.generations = conversation.generations.filter(generation => generation.path !== artifactPath);
  }, false);
  const withdrawn = await reader.prepareReadOnlySnapshot();
  expect(loads).toBe(loaded);
  expect(withdrawn.file.receipts[key]).toEqual((await wholeLoad(key))!);
  expect(withdrawn.revision).toBe(open(false).snapshot().revision);
}, 60_000);

/* The files projection worker reads the registry once per build. It keeps no
   parse of hot rows, and its views still equal a store's that does. */
test("a store that retains no row parses keeps none across preparations and replays, and reads the same view", async () => {
  const { dataset, writer, receipt } = fixture();
  const parses = { count: 0 };
  const lean = new SqliteAgentRegistryStore(dataset.filename, {
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("the dataset must already exist"); },
    retainRowParses: false,
    onRowPayloadParse: (_collection, count) => { parses.count += count; },
  });
  stores.push(lean);
  const held = (store: SqliteAgentRegistryStore) => {
    const internal = store as unknown as { rowCache: Map<string, Map<string, unknown>>; preparedReader: { rowCache: Map<string, Map<string, unknown>> } | null };
    return [internal.rowCache, internal.preparedReader?.rowCache].reduce((sum, cache) =>
      sum + [...(cache?.values() ?? [])].reduce((rows, collection) => rows + collection.size, 0), 0);
  };
  await lean.prepareReadOnlySnapshot();
  const template = writer.snapshot().file.receipts[receipt]!;
  writer.mutate((file) => { file.receipts[receipt]!.clientAttemptId = "lean-few"; }, false);
  await lean.prepareReadOnlySnapshot();
  writer.mutate((file) => {
    for (let index = 0; index < 400; index++) file.receipts[`lean-${index}`] = { ...template, launchId: `lean-${index}` };
  }, false);
  const replayed = await lean.prepareReadOnlySnapshot();
  writer.mutate((file) => { file.receipts["lean-7"]!.clientAttemptId = "lean-sync"; }, false);
  const synchronous = lean.readOnlySnapshot();
  expect(held(lean)).toBe(0);
  expect(parses.count).toBeGreaterThan(400);
  const whole = wholeLoad(dataset.filename);
  const wholeFile = (await whole.prepareReadOnlySnapshot()).file;
  expect(synchronous.revision).toBe(whole.revision());
  expect(Object.keys(synchronous.file.receipts)).toEqual(Object.keys(wholeFile.receipts));
  expect(synchronous.file.receipts["lean-7"]).toEqual(wholeFile.receipts["lean-7"]!);
  expect(synchronous.file.receipts[receipt]).toEqual(wholeFile.receipts[receipt]!);
  expect(replayed.file.receipts["lean-399"]?.launchId).toBe("lean-399");
}, 60_000);

/* A reader that falls behind the trimmed change journal reloads every hot row.
   Its parse cache is shared with the writer and every prepared reader, and it
   must leave that reload holding the rows that exist, not every row it ever
   parsed: another store replacing 64 journal rows a pass grew it to 64, 128,
   192, 256 while 64 existed. */
type JournalCacheHolder = { rowCache: Map<string, Map<string, unknown>> };
const journalCacheKeys = (store: SqliteAgentRegistryStore) =>
  new Set((store as unknown as JournalCacheHolder).rowCache.get("agentStateJournal")?.keys() ?? []);
const journalRow = (id: string, at: number) => ({ version: 1 as const, id, subject: "generations", at, from: null, to: null,
  reason: `generation ${id}`, divergence: null, writer: { pid: 42, startIdentity: "fixture", bootEpoch: "fixture" },
  release: "fixture", evidence: [] });

/** Replace every journal row with `rows` new ones under generation `generation`. */
function replaceJournal(writer: SqliteAgentRegistryStore, generation: number, rows: number): string[] {
  const keys = Array.from({ length: rows }, (_, index) => `generation-${generation}-${index}`);
  writer.mutate(file => {
    for (const key of Object.keys(file.agentStateJournal)) delete file.agentStateJournal[key];
    for (const [index, key] of keys.entries()) file.agentStateJournal[key] = journalRow(key, generation * 1_000 + index);
  }, false);
  return keys;
}

/** Push the journal 100010 metadata events ahead, so the next commit's normal
    trim to 100000 entries leaves every earlier reader behind its window. */
function outrunJournal(filename: string): void {
  const db = new Database(filename);
  try {
    db.run("BEGIN IMMEDIATE");
    const insert = db.prepare("INSERT INTO registry_changes(collection,row_key) VALUES ('meta','revision')");
    for (let index = 0; index < 100_010; index++) insert.run();
    insert.finalize();
    db.run("COMMIT");
  } finally { db.close(); }
}

const journalFirst = (filename: string) => {
  const db = new Database(filename, { readonly: true });
  try { return db.query<{ seq: number }, []>("SELECT MIN(seq) AS seq FROM registry_changes").get()!.seq; }
  finally { db.close(); }
};

for (const { label, rows, gap, sameStore } of [
  { label: "a separate writer with the journal trimmed between generations", rows: 64, gap: true, sameStore: false },
  { label: "a separate writer with no gap at 64 rows", rows: 64, gap: false, sameStore: false },
  { label: "a separate writer with no gap at 65 rows", rows: 65, gap: false, sameStore: false },
  { label: "the same store writing with the journal trimmed between generations", rows: 64, gap: true, sameStore: true },
]) {
  test(`after a full reload the journal parse cache holds exactly the live rows: ${label}`, () => {
    const { dataset, reader, writer, completeLoads } = fixture();
    const author = sameStore ? reader : writer;
    reader.readOnlySnapshot();
    const loads = completeLoads();
    const held: { keys: string[]; snapshot: ReturnType<SqliteAgentRegistryStore["readOnlySnapshot"]> }[] = [];
    for (let generation = 0; generation < 4; generation++) {
      if (gap && generation > 0) outrunJournal(dataset.filename);
      const keys = replaceJournal(author, generation, rows);
      const snapshot = reader.readOnlySnapshot();
      expect(Object.keys(snapshot.file.agentStateJournal).sort()).toEqual([...keys].sort());
      const cached = journalCacheKeys(reader);
      expect([...cached].sort()).toEqual([...keys].sort());
      expect([...cached].filter(key => !keys.includes(key))).toEqual([]);
      held.push({ keys, snapshot });
    }
    /* The gap is real: the reader reloaded, and the journal no longer reaches its view. */
    if (gap && !sameStore) {
      expect(completeLoads()).toBe(loads + 3);
      expect(journalFirst(dataset.filename)).toBeGreaterThan(1);
    }
    if (!gap) expect(completeLoads()).toBe(loads);
    /* Snapshots handed out before each reload keep their rows. */
    for (const [generation, { keys, snapshot }] of held.entries()) {
      expect(Object.keys(snapshot.file.agentStateJournal).sort()).toEqual([...keys].sort());
      expect(snapshot.file.agentStateJournal[keys[0]!]!.at).toBe(generation * 1_000);
    }
  }, 120_000);
}

test("an interrupted synchronous reload after a gap removes nothing and the next read holds exactly the live rows", () => {
  const { dataset, writer } = fixture();
  let interrupt = false;
  let journalReads = 0;
  const reader = new SqliteAgentRegistryStore(dataset.filename, {
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("the dataset must already exist"); },
    onRowPayloadRead: (collection, count) => {
      if (collection !== "agentStateJournal" || !interrupt) return;
      journalReads += count;
      if (journalReads >= 16) { interrupt = false; throw new Error("interrupted reload"); }
    },
  });
  stores.push(reader);
  const first = replaceJournal(writer, 0, 64);
  const before = reader.readOnlySnapshot();
  expect([...journalCacheKeys(reader)].sort()).toEqual([...first].sort());
  outrunJournal(dataset.filename);
  const second = replaceJournal(writer, 1, 64);
  interrupt = true;
  expect(() => reader.readOnlySnapshot()).toThrow("interrupted reload");
  expect(journalReads).toBe(16);
  /* Nothing the interrupted pass saw is taken out; it published no view. */
  const afterInterrupt = journalCacheKeys(reader);
  for (const key of first) expect(afterInterrupt.has(key)).toBe(true);
  const next = reader.readOnlySnapshot();
  expect(Object.keys(next.file.agentStateJournal).sort()).toEqual([...second].sort());
  expect([...journalCacheKeys(reader)].sort()).toEqual([...second].sort());
  expect(Object.keys(before.file.agentStateJournal).sort()).toEqual([...first].sort());
}, 120_000);

test("an aborted cooperative reload after a gap removes nothing and the next preparation holds exactly the live rows", async () => {
  const { dataset, writer } = fixture();
  const abort = new AbortController();
  let armed = false;
  const reader = new SqliteAgentRegistryStore(dataset.filename, {
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("the dataset must already exist"); },
    onRowPayloadRead: (collection) => {
      if (armed && collection === "agentStateJournal") { armed = false; abort.abort(new Error("interrupted preparation")); }
    },
  });
  stores.push(reader);
  const first = replaceJournal(writer, 0, 64);
  const before = await reader.prepareReadOnlySnapshot();
  expect([...journalCacheKeys(reader)].sort()).toEqual([...first].sort());
  outrunJournal(dataset.filename);
  const second = replaceJournal(writer, 1, 64);
  armed = true;
  await expect(reader.prepareReadOnlySnapshot(abort.signal)).rejects.toThrow("interrupted preparation");
  expect(armed).toBe(false);
  const afterInterrupt = journalCacheKeys(reader);
  for (const key of first) expect(afterInterrupt.has(key)).toBe(true);
  const next = await reader.prepareReadOnlySnapshot();
  expect(Object.keys(next.file.agentStateJournal).sort()).toEqual([...second].sort());
  expect([...journalCacheKeys(reader)].sort()).toEqual([...second].sort());
  expect(Object.keys(before.file.agentStateJournal).sort()).toEqual([...first].sort());
  /* The same holds for the cooperative reload of a published reader. */
  outrunJournal(dataset.filename);
  const third = replaceJournal(writer, 2, 64);
  const last = await reader.prepareReadOnlySnapshot();
  expect(Object.keys(last.file.agentStateJournal).sort()).toEqual([...third].sort());
  expect([...journalCacheKeys(reader)].sort()).toEqual([...third].sort());
}, 120_000);

test("an incremental read after a pruning reload reads only the journalled row", () => {
  const { dataset, writer } = fixture();
  let loads = 0;
  const reads = new Map<string, number>();
  const reader = new SqliteAgentRegistryStore(dataset.filename, {
    normalize: normalizeRegistry,
    initialSnapshot: () => { throw new Error("the dataset must already exist"); },
    onSnapshotLoad: () => { loads += 1; },
    onRowPayloadRead: (collection, count) => { if (count) reads.set(collection, (reads.get(collection) ?? 0) + count); },
  });
  stores.push(reader);
  replaceJournal(writer, 0, 64);
  reader.readOnlySnapshot();
  outrunJournal(dataset.filename);
  const keys = replaceJournal(writer, 1, 64);
  reader.readOnlySnapshot();
  expect(loads).toBe(2);
  writer.mutate(file => { file.agentStateJournal[keys[3]!]!.reason = "changed"; }, false);
  reads.clear();
  const next = reader.readOnlySnapshot();
  expect(loads).toBe(2);
  expect(next.file.agentStateJournal[keys[3]!]!.reason).toBe("changed");
  expect([...reads]).toEqual([["agentStateJournal", 1]]);
  expect([...journalCacheKeys(reader)].sort()).toEqual([...keys].sort());
}, 120_000);
