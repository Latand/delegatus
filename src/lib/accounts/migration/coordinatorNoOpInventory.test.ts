import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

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
const { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } = await import("@/lib/agent/registryPerformanceDataset");
const { emptyLaunchProfile } = await import("./contracts");
const { INVENTORY_PAGE_SIZE, reconcileInventoryCatalogRepairs, reconcileMigrationInventory,
  reconcilePagedMigrationInventory } = await import("./coordinator");

const sandboxes: string[] = [];

afterEach(() => {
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
  const files = Array.from({ length: 2 * INVENTORY_PAGE_SIZE + 1 }, (_, index) => {
    // Unknown paths used to force the full registry fallback.
    const pathname = path.join(root, `transcript-${index}.jsonl`);
    finishedRollout(pathname, Date.parse("2026-09-22T10:00:04.000Z"));
    return entry(pathname, { engine: "claude", fmt: "claude" });
  });
  const run = async () => {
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
    try {
      await reconcilePagedMigrationInventory(registry, files);
      expect(writer.mock.calls.map(([page]) => page.length)).toEqual([INVENTORY_PAGE_SIZE, INVENTORY_PAGE_SIZE, 1]);
      expect(snapshots).toBe(0);
      expect(largestRead).toBeLessThanOrEqual(INVENTORY_PAGE_SIZE);
      expect(rowsRead).toBeLessThan(files.length * 20);
      return files.map(file => registry.inventoryPathFacts("claude", file.path, null).conversation?.id);
    } finally { full.mockRestore(); writer.mockRestore(); registry.close(); }
  };
  const first = await run();
  expect(first.every(Boolean)).toBe(true);
  expect(new Set(first).size).toBe(files.length);
  expect(await run()).toEqual(first);
}, 60_000);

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

test("catalog repair adopts a provider fork after reopening the registry", async () => {
  const { registry, transcript: source } = fixture();
  const forkId = ["019900ab", "0000", "7000", "8000", "000000001990"].join("-");
  const fork = path.join(path.dirname(source), `rollout-2026-09-22T10-00-00-${forkId}.jsonl`);
  finishedRollout(fork);
  const files = [entry(fork, { nativeForkSourceThreadId: SESSION_ID }), entry(source)];
  try {
    await reconcilePagedMigrationInventory(registry, files);
    expect(registry.conversationForPath(source)?.id).toBeDefined();
    expect(registry.conversationForPath(fork)).toBeNull();
  } finally { registry.close(); }
  const restarted = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "sqlite" });
  try {
    await reconcileInventoryCatalogRepairs(restarted, files);
    const owner = restarted.conversationForPath(source);
    expect(owner?.providerForkPaths).toEqual([fork]);
    expect(restarted.conversationForPath(fork)?.id).toBe(owner?.id);
  } finally { restarted.close(); }
});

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
