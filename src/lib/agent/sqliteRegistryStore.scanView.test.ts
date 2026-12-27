import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { AgentRegistry, normalizeRegistry, type RegistryFile } from "./registry";
import {
  registryConversationsForPath,
  registryRowProjection,
  registryRowsMatching,
  SqliteAgentRegistryStore,
  type RegistryRowProjector,
} from "./sqliteRegistryStore";

/* The file scan worker's registry view (15.12): rows are read when asked for
   and projections stream stored rows, so the worker never materializes the
   hot registry. Whatever it answers must equal the complete snapshot. */

const directories: string[] = [];
const stores: SqliteAgentRegistryStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const COMPARED = [
  "agentStates", "agentStateJournal", "agentStateMetrics", "entries", "receipts", "lineageEdges", "memberships",
  "conversations", "conversationAliases", "migrationIntents", "heldDeliveries", "deliveryEvidenceCompactions",
  "pendingSuccessorCleanups", "pendingSupersedence",
] as const satisfies ReadonlyArray<keyof RegistryFile>;

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-registry-scan-view-"));
  directories.push(directory);
  const seed = new AgentRegistry(path.join(directory, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const first = seed.ensureConversation("codex", "/sessions/scan-view-first.jsonl", "default");
  const second = seed.ensureConversation("claude", "/sessions/scan-view-second.jsonl", "default");
  for (let index = 0; index < 40; index++) seed.holdDelivery(first.id, `held ${index} ${"x".repeat(2_000)}`, `scan-view-${index}`);
  const spawn = seed.beginSpawn("codex", "/repo/scan-view", { title: "Scan view receipt" });
  const initial = seed.snapshot();
  seed.close();
  initial.conversationAliases["conversation_retired-scan-view" as keyof RegistryFile["conversationAliases"]] = second.id;
  const filename = path.join(directory, "agent-registry.sqlite");
  const open = (options: { onSnapshotLoad?: () => void; readOnly?: boolean } = {}) => {
    const store = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry, ...options });
    stores.push(store);
    return store;
  };
  return { filename, open, first, second, spawn };
}

const PATHS: RegistryRowProjector<"conversations", string[]> = {
  id: "scan-view.test.paths",
  collection: "conversations",
  project: conversation => conversation.generations.map(generation => generation.path),
};

test("the scan view answers every row, projection and index as the complete snapshot does, without loading it", () => {
  const { open, first, second, spawn } = fixture();
  const complete = open().readOnlySnapshot().file;
  let loads = 0;
  const scanning = open({ onSnapshotLoad: () => { loads++; } });
  const view = scanning.scanViewSnapshot().file;

  expect(registryRowProjection(view, PATHS)).toEqual(registryRowProjection(complete, PATHS));
  expect(registryConversationsForPath(view, "/sessions/scan-view-first.jsonl").map(row => row.id)).toEqual([first.id]);
  expect(registryRowsMatching(view, "receipts", "launchId", spawn.launchId)).toEqual(
    registryRowsMatching(complete, "receipts", "launchId", spawn.launchId));
  expect(view.conversations[second.id]).toEqual(complete.conversations[second.id]);
  expect(view.conversations["conversation_missing" as keyof RegistryFile["conversations"]]).toBeUndefined();
  expect(Object.hasOwn(view.conversations, first.id)).toBe(true);
  expect(first.id in view.conversations).toBe(true);
  expect(view.conversationRevision).toEqual(complete.conversationRevision);
  expect(loads).toBe(0);

  // Enumeration reads every row afresh and equals the materialized collection.
  for (const collection of COMPARED) {
    expect([collection, Object.keys(view[collection]).sort()]).toEqual([collection, Object.keys(complete[collection]).sort()]);
    expect([collection, { ...view[collection] }]).toEqual([collection, { ...complete[collection] }]);
  }
  expect(Object.keys(view.heldDeliveries)).toHaveLength(40);
  expect(loads).toBe(0);
});

test("the scan view refuses writes and operation owners, and a peer commit gives a new view", () => {
  const { open, filename, first } = fixture();
  const store = open();
  const view = store.scanViewSnapshot().file;
  expect(store.scanViewSnapshot().file).toBe(view);
  expect(() => { (view.conversations as Record<string, unknown>)[first.id] = null; }).toThrow(TypeError);
  expect(() => { delete (view.conversations as Record<string, unknown>)[first.id]; }).toThrow(TypeError);
  expect(() => Object.keys(view.deliveryOperationOwners)).toThrow("does not read delivery operation owners");

  const peer = new Database(filename);
  try {
    peer.run("DELETE FROM registry_rows WHERE collection='conversations' AND row_key=?", [first.id]);
  } finally { peer.close(); }
  const next = store.scanViewSnapshot().file;
  expect(next).not.toBe(view);
  expect(next.conversations[first.id]).toBeUndefined();
  expect(registryRowProjection(next, PATHS).map(([key]) => key)).not.toContain(first.id);
});

test("the scanner drops cached rows when a restored registry has the same revision", () => {
  const { open, filename, first } = fixture();
  const writer = open();
  stores.pop();
  writer.close();
  const replacement = filename + ".replacement";
  fs.copyFileSync(filename, replacement);
  const peer = new Database(replacement);
  try {
    peer.query("DELETE FROM registry_rows WHERE collection='conversations' AND row_key=?").run(first.id);
  } finally { peer.close(); }

  const reader = open({ readOnly: true });
  const before = reader.scanViewSnapshot();
  expect(before.file.conversations[first.id]).toBeDefined();
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(filename + suffix)) fs.renameSync(filename + suffix, filename + ".old" + suffix);
  }
  fs.renameSync(replacement, filename);
  const after = reader.scanViewSnapshot();
  expect(after.revision).toBe(before.revision);
  expect(after.file.conversations[first.id]).toBeUndefined();
});
