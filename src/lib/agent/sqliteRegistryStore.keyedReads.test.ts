import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";

import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { deepFreeze } from "@/lib/deepFreeze";
import { AgentRegistry, normalizeRegistry, type RegistryFile } from "./registry";
import { SqliteAgentRegistryStore, type SqliteRegistryStoreOptions } from "./sqliteRegistryStore";

const directories: string[] = [];
const stores: SqliteAgentRegistryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(normalize: SqliteRegistryStoreOptions["normalize"] = normalizeRegistry) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-keyed-reads-"));
  directories.push(directory);
  const initial = normalizeRegistry({ version: 2, entries: {}, receipts: Object.fromEntries(
    ["first", "second", "third"].map(launchId => [launchId, {
      launchId, conversationId: `conversation_${launchId}`, engine: "codex", cwd: "/registry-fixture",
      createdAt: "2026-10-01T00:00:00.000Z", state: "starting", error: null,
      proactiveTaskIds: ["initial"],
      pathCorrelation: { cwd: "/registry-fixture", startedAt: "2026-10-01T00:00:00.000Z" },
      launchProfile: emptyLaunchProfile({ cwd: "/registry-fixture", title: "Exercise keyed registry reads", mcpServers: ["viewer"] }),
    }]),
  ) });
  const store = new SqliteAgentRegistryStore(path.join(directory, "registry.sqlite"), {
    initialSnapshot: initial, normalize,
  });
  stores.push(store);
  return { store, initial };
}

for (const cached of [false, true]) {
  for (const enumerate of [false, true]) {
    test(`keyed reads isolate nested values and preserve every field (cache=${cached}, enumerate=${enumerate})`, () => {
      const { store, initial } = fixture();
      const options = { skipColdKeyInitialization: !cached };
      const read = () => store.read(file => {
        // Enumeration exercises the unloaded siblings after a keyed read.
        const first = file.receipts.first!;
        expect(file.receipts.missing).toBeUndefined();
        return enumerate ? Object.values(file.receipts) : [first];
      }, options);
      const expected = JSON.stringify(enumerate ? Object.values(initial.receipts) : [initial.receipts.first]);
      // Warm the parsed-row cache before counting and mutating caller values.
      expect(JSON.stringify(read())).toBe(expected);
      const clones = spyOn(globalThis, "structuredClone");
      let rows: ReturnType<typeof read>;
      try {
        rows = read();
        expect(clones).not.toHaveBeenCalled();
      } finally { clones.mockRestore(); }
      expect(JSON.stringify(rows)).toBe(expected);
      for (const row of rows) row.pathCorrelation!.cwd = "/caller-mutation";
      expect(JSON.stringify(read())).toBe(expected);
    });
  }

  test(`a thrown reader leaves subsequent reads and writes intact (cache=${cached})`, () => {
    const { store, initial } = fixture();
    const options = { skipColdKeyInitialization: !cached };
    expect(() => store.read(file => {
      file.receipts.first!.pathCorrelation!.cwd = "/discarded-change";
      throw new Error("reader refused");
    }, options)).toThrow("reader refused");
    expect(store.read(file => file.receipts.first, options)).toEqual(initial.receipts.first);
    store.mutate(file => { file.receipts.first!.error = "committed"; }, false);
    expect(store.read(file => file.receipts.first!.error, options)).toBe("committed");
  });
}

test("keyed, enumerated and descriptor reads share one draft, even across a rollback", () => {
  const { store, initial } = fixture();
  const revision = store.revision();
  const retained = store.read(file => file.receipts.first!);
  expect(() => store.mutate(file => {
    const row = file.receipts.first!;
    const correlation = row.pathCorrelation!;
    const tasks = row.proactiveTaskIds!;
    correlation.cwd = "/discarded";
    tasks.push("discarded");
    expect(Object.values(file.receipts).find(r => r.launchId === "first")).toBe(row);
    expect(Object.getOwnPropertyDescriptor(file.receipts, "first")!.value).toBe(row);
    expect(Object.getOwnPropertyDescriptor(row, "pathCorrelation")!.value).toBe(correlation);
    expect(row.proactiveTaskIds).toEqual(["initial", "discarded"]);
    expect(store.read(inner => inner.receipts.first)).toEqual(initial.receipts.first);
    throw new Error("discard draft");
  }, false)).toThrow("discard draft");
  expect(store.revision()).toBe(revision);
  expect(store.read(file => file.receipts.first)).toEqual(initial.receipts.first);
  expect(retained).toEqual(initial.receipts.first);
});

test("nested changes persist once, retain their JSON order and leave earlier readers alone", () => {
  const { store, initial } = fixture();
  const retained = store.read(file => file.receipts.first!);
  const revision = store.revision();
  const db = new Database(store.filename, { readonly: true });
  try {
    const cursor = db.query<{ seq: number }, []>("SELECT MAX(seq) AS seq FROM registry_changes").get()!.seq;
    const mutation = store.mutate(file => {
      const row = file.receipts.first!;
      const tasks = row.proactiveTaskIds!;
      const descriptor = Object.getOwnPropertyDescriptor(row, "pathCorrelation")!;
      descriptor.value.cwd = "/changed";
      tasks.push("added");
      expect(tasks).toBe(row.proactiveTaskIds!);
      expect(Object.keys(tasks)).toEqual(["0", "1"]);
      expect(tasks.length).toBe(2);
      expect(Object.values(file.receipts).find(r => r.launchId === "first")).toBe(row);
      return row;
    }, false);
    expect(mutation.revision).toBe(revision + 1);
    const expected = structuredClone(initial.receipts.first!);
    expected.pathCorrelation!.cwd = "/changed";
    expected.proactiveTaskIds!.push("added");
    expect(db.query<{ value_json: string }, []>(
      "SELECT value_json FROM registry_rows WHERE collection='receipts' AND row_key='first'",
    ).get()!.value_json).toBe(JSON.stringify(expected));
    expect(db.query("SELECT row_key FROM registry_changes WHERE collection='receipts' AND seq>?").all(cursor))
      .toEqual([{ row_key: "first" }]);
    expect(retained).toEqual(initial.receipts.first);
    mutation.result.proactiveTaskIds!.pop();
    expect(store.read(file => file.receipts.first)).toEqual(expected);
    store.mutate(file => {
      const row = file.receipts.first!;
      Object.defineProperty(row.pathCorrelation!, "cwd", { value: "/later" });
      delete row.proactiveTaskIds;
    }, false);
    expect(mutation.result.pathCorrelation!.cwd).toBe("/changed");
    expect(store.read(file => file.receipts.first!.pathCorrelation!.cwd)).toBe("/later");
    expect(store.read(file => file.receipts.first!.proactiveTaskIds)).toBeUndefined();
  } finally { db.close(); }
});

function storedReceipt(store: SqliteAgentRegistryStore) {
  const db = new Database(store.filename, { readonly: true });
  try {
    return db.query<{ value_json: string }, []>(
      "SELECT value_json FROM registry_rows WHERE collection='receipts' AND row_key='first'",
    ).get()!.value_json;
  } finally { db.close(); }
}

for (const mode of ["key", "enumerate", "mutate"]) {
  test(`a retained ${mode} row survives edits to a later retention snapshot`, () => {
    const { store, initial } = fixture();
    const held = mode === "mutate" ? store.mutate(file => file.receipts.first!, false).result :
      store.read(file => mode === "key" ? file.receipts.first! :
        Object.values(file.receipts).find(row => row.launchId === "first")!);
    const snapshot = store.conversationRetentionSnapshot("conversation_first").receipts.first!;
    snapshot.pathCorrelation!.cwd = "/retention";
    snapshot.proactiveTaskIds!.push("foreign");
    expect(held).toEqual(initial.receipts.first);
    expect(store.read(file => file.receipts.first)).toEqual(initial.receipts.first);
    expect(storedReceipt(store)).toBe(JSON.stringify(initial.receipts.first));
  });
}

test("a seat child page owns both the lineage evidence and the raw receipt", () => {
  const { store, initial } = fixture();
  const child = initial.receipts.first!.conversationId;
  store.mutate(file => {
    file.lineageEdges[child] = {
      childConversationId: child, parentConversationId: initial.receipts.second!.conversationId,
      childSessionKey: null, parentSessionKey: null, childArtifactPath: null, parentArtifactPath: null,
      kind: "spawn", role: null, reviewsConversationId: null, source: "viewer-spawn",
      evidence: { launchId: "first", clientAttemptId: null }, createdAt: initial.receipts.first!.createdAt,
    };
  }, false);
  const held = store.read(file => [file.lineageEdges[child]!.evidence, file.receipts.first!.pathCorrelation] as const);
  const page = () => store.pageSeatChildren(initial.receipts.second!.conversationId, null, 1).file;
  const rows = page();
  rows.lineageEdges[child]!.evidence.launchId = null;
  rows.receipts.first!.pathCorrelation!.cwd = "/page";
  expect(held[0].launchId).toBe("first");
  expect(held[1]!.cwd).toBe("/registry-fixture");
  expect(page().receipts.first!.pathCorrelation!.cwd).toBe("/registry-fixture");
});

for (const enumerate of [false, true]) {
  test(`in-place normalization cannot change the cache on rollback (enumerate=${enumerate})`, () => {
    let normalizeCwd = false;
    const { store, initial } = fixture((input, mode) => {
      const row = (input as Partial<RegistryFile>).receipts?.first;
      if (normalizeCwd && mode && row) row.pathCorrelation!.cwd = "/normalized";
      return normalizeRegistry(input, mode);
    });
    const read = () => store.read(file => file.receipts.first!.pathCorrelation!.cwd);
    expect(read()).toBe("/registry-fixture");
    const revision = store.revision();
    normalizeCwd = true;
    expect(() => store.mutate(file => {
      if (enumerate) Object.values(file.receipts);
      expect(file.receipts.first!.pathCorrelation!.cwd).toBe("/normalized");
      throw new Error("cancel");
    }, false)).toThrow("cancel");
    normalizeCwd = false;
    expect(store.revision()).toBe(revision);
    expect(storedReceipt(store)).toBe(JSON.stringify(initial.receipts.first));
    expect(read()).toBe("/registry-fixture");
  });
}

for (const editParent of [false, true]) {
  test(`a nested toJSON change reaches storage and the change log (edit parent=${editParent})`, () => {
    const { store } = fixture();
    const before = store.revision();
    const db = new Database(store.filename, { readonly: true });
    try {
      const cursor = db.query<{ seq: number }, []>("SELECT MAX(seq) AS seq FROM registry_changes").get()!.seq;
      const mutation = store.mutate(file => {
        const row = file.receipts.first!;
        if (editParent) row.error = "error";
        Object.defineProperty(row.pathCorrelation!, "toJSON", {
          value(this: { startedAt: string }) { return { cwd: "/changed", startedAt: this.startedAt }; },
          configurable: true,
        });
        const json = JSON.stringify(row);
        expect(JSON.parse(json).pathCorrelation.cwd).toBe("/changed");
        return json;
      }, false);
      expect(storedReceipt(store)).toBe(mutation.result);
      expect(mutation.revision).toBe(before + 1);
      expect(db.query("SELECT row_key FROM registry_changes WHERE collection='receipts' AND seq>?").all(cursor))
        .toEqual([{ row_key: "first" }]);
      expect(store.read(file => file.receipts.first!.pathCorrelation!.cwd)).toBe("/changed");
    } finally { db.close(); }
  });
}

test("a row retained verbatim by normalization is isolated through its collection descriptor", () => {
  const { store } = fixture();
  const at = "2026-10-01T00:00:00.000Z";
  store.mutate(file => {
    file.migrationIntents.intent = { id: "intent", engine: "codex", targetId: "target", origin: "manual",
      revision: 1, state: "draining", createdAt: at, updatedAt: at, requestIds: ["first"], evidence: null, stoppedAt: null };
  }, false);
  const old = store.read(file => file.migrationIntents.intent!);
  const before = store.revision();
  const clones = spyOn(globalThis, "structuredClone");
  try {
    store.mutate(file => {
      expect(file.migrationIntents.intent!.requestIds[0]).toBe("first");
    }, false);
    expect(clones).not.toHaveBeenCalled();
  } finally { clones.mockRestore(); }
  expect(store.revision()).toBe(before);
  store.mutate(file => {
    const row = Object.getOwnPropertyDescriptor(file.migrationIntents, "intent")!.value as typeof old;
    const ids = row.requestIds;
    row.revision++;
    ids.push("second");
    expect(row.requestIds).toBe(ids);
    expect(store.read(inner => inner.migrationIntents.intent!.revision)).toBe(1);
  }, false);
  expect(store.read(file => file.migrationIntents.intent)).toEqual({ ...old, revision: 2, requestIds: ["first", "second"] });
  expect(old.revision).toBe(1);
  expect(old.requestIds).toEqual(["first"]);
});

test("a rejected replacement keeps the loaded row isolated and its pending changes intact", () => {
  const { store, initial } = fixture();
  const invalid = Object.defineProperty(structuredClone(initial.receipts.first!), "error", {
    enumerable: true, get() { throw new Error("unreadable field"); },
  });
  store.mutate(file => {
    const row = file.receipts.first!;
    row.error = "pending";
    expect(() => { file.receipts.first = invalid; }).toThrow("unreadable field");
    expect(() => Object.defineProperty(file.receipts, "first", { value: invalid })).toThrow("unreadable field");
    expect(file.receipts.first).toBe(row);
    file.receipts.first!.pathCorrelation!.cwd = "/changed";
    expect(store.read(inner => inner.receipts.first)).toEqual(initial.receipts.first);
  }, false);
  expect(store.read(file => file.receipts.first!.error)).toBe("pending");
});

test("a replacement and its children remain the writer's own objects", () => {
  const { store, initial } = fixture();
  const replacement = structuredClone(initial.receipts.first!);
  const added = ["added"];
  store.mutate(file => {
    file.receipts.first = replacement;
    file.receipts.first.pathCorrelation!.cwd = "/replacement";
    expect(replacement.pathCorrelation!.cwd).toBe("/replacement");
    const second = file.receipts.second!;
    const detached = second.proactiveTaskIds!;
    second.proactiveTaskIds = added;
    second.proactiveTaskIds.push("pushed");
    detached.push("discarded");
    expect(added).toEqual(["added", "pushed"]);
    expect(second.proactiveTaskIds).toEqual(added);
  }, false);
  expect(store.read(file => file.receipts.first)).toEqual(replacement);
  expect(store.read(file => file.receipts.second!.proactiveTaskIds)).toEqual(added);
});

test("the history of retired agent phrases stays isolated although normalization keeps its object", () => {
  const { store } = fixture();
  const id = "conversation_phrases" as const;
  const words = "a".repeat(43), later = "b".repeat(43);
  const input = { version: 2, entries: {}, receipts: {}, conversations: {
    [id]: { id, engine: "codex", generations: [], continuityPaths: [], createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z", retiredAgentPhrases: { first: { [words]: 1 } } },
  } };
  // The cached parse goes to the normalizer directly, so it must survive being read-only.
  const initial = normalizeRegistry(deepFreeze(input));
  store.mutate(file => { file.conversations[id] = initial.conversations[id]!; }, false);
  const phrases = () => store.read(file => file.conversations[id]!.retiredAgentPhrases);
  const held = phrases()!;
  const before = store.revision();
  expect(() => store.mutate(file => {
    file.conversations[id]!.retiredAgentPhrases!.first[later] = 2;
    throw new Error("cancel");
  }, false)).toThrow("cancel");
  expect(store.revision()).toBe(before);
  expect(phrases()).toEqual({ first: { [words]: 1 } });
  store.mutate(file => { file.conversations[id]!.retiredAgentPhrases!.first[later] = 2; }, false);
  expect(store.revision()).toBe(before + 1);
  expect(phrases()).toEqual({ first: { [words]: 1, [later]: 2 } });
  expect(held).toEqual({ first: { [words]: 1 } });
});

test("terminal delivery owners leave the read as the caller's own plain rows", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "registry-terminal-owners-"));
  directories.push(directory);
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  try {
    const { id } = registry.ensureConversation("codex", "/sessions/terminal-owners.jsonl", null);
    const delivery = registry.holdDelivery(id, "Keep the toolbar", "typed", "text", [], null,
      { operationId: "typed", origin: { kind: "operator" } });
    registry.recordDeliveryOutcome(delivery.id, "delivered");
    const [owner] = registry.recentTerminalDeliveryOwners(id);
    // structuredClone refuses a transaction draft.
    expect(structuredClone(owner)).toEqual(owner);
    expect(owner!.command.origin?.kind).toBe("operator");
    owner!.command.operationId = "foreign";
    owner!.evidenceText = "foreign";
    expect(registry.recentTerminalDeliveryOwners(id)).toMatchObject([
      { evidenceText: "Keep the toolbar", command: { operationId: "typed" } },
    ]);
  } finally { registry.close(); }
});

test("synthesized owners stay separate from the held delivery and survive enumeration", () => {
  const { store } = fixture();
  const initial = normalizeRegistry({ version: 2, entries: {}, receipts: {}, heldDeliveries: {
    delivery: { id: "delivery", conversationId: "conversation_fixture", state: "held",
      createdAt: "2026-10-01T00:00:00.000Z", text: "pending", requestDigest: "fixture",
      command: { operationId: "operation", kind: "send", policy: "queue" } },
  } });
  store.mutate(file => { file.heldDeliveries.delivery = initial.heldDeliveries.delivery!; }, false);
  const owner = store.read(file => file.deliveryOperationOwners.operation!);
  owner.command.policy = "interrupt-active";
  store.mutate(file => {
    const draft = file.deliveryOperationOwners.operation!;
    expect(draft.command.policy).toBe("queue");
    draft.command.policy = "context-or-queue";
    expect(Object.values(file.deliveryOperationOwners)).toEqual([draft]);
    expect(file.heldDeliveries.delivery!.command.policy).toBe("queue");
  }, false);
  expect(owner.command.policy).toBe("interrupt-active");
  expect(store.read(file => file.deliveryOperationOwners.operation!.command.policy)).toBe("context-or-queue");
  expect(store.read(file => file.heldDeliveries.delivery!.command.policy)).toBe("queue");
});

test("the newest change outside a set of collections skips them and the revision, and counts what was trimmed unseen", () => {
  const { store } = fixture();
  const outside = () => store.latestChangeOutside(["agentStates", "agentStateMetrics"]);
  const peer = new Database(store.filename);
  const journal = () => peer.query<{ seq: number }, []>("SELECT MAX(seq) AS seq FROM registry_changes").get()!.seq;
  const metrics = (revision: number) => store.mutate(file => { file.agentStateMetrics.current = { revision } as never; }, false, { operationName: "test" });
  const receipt = (error: string) => store.mutate(file => { file.receipts.first!.error = error; }, false, { operationName: "test" });
  receipt("one");
  const first = outside();
  metrics(1);
  metrics(2);
  expect(journal()).toBeGreaterThan(first!);
  expect(outside()).toBe(first);
  // Another set of collections has its own answer.
  expect(store.latestChangeOutside([])).toBeGreaterThan(first!);
  receipt("two");
  metrics(3);
  const second = outside();
  expect(second).toBeGreaterThan(first!);
  expect(second).toBeLessThan(journal());
  metrics(4);
  expect(outside()).toBe(second);
  // The receipt's row is trimmed before this reader saw it.
  receipt("three");
  metrics(5);
  peer.exec("DELETE FROM registry_changes WHERE seq<(SELECT MAX(seq) FROM registry_changes)");
  expect(outside()).toBe(journal());
  peer.close();
});
