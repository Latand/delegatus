import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { normalizeRegistry } from "./registry";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";
import { receiptReadFixture as fixture, closeReceiptReadFixtures, observeReceiptSelections } from "./receiptRead.fixture";

afterEach(closeReceiptReadFixtures);

function wakeFixture() {
  const f = fixture(7);
  f.store.mutate(file => {
    for (const [i, state] of (["pending", "recorded", "pending", "reserved", "pending", "pending"] as const).entries()) {
      const receipt = file.receipts[`receipt-0000${i}`]!;
      receipt.operatorLaunchWake = { state, project: `project-${i}` };
      if (i === 4) receipt.createdAt = "2026-09-01T00:00:00.000Z";
    }
  }, false);
  const db = (f.store as unknown as { db: Database }).db;
  // A legacy receipt sorts first. The same payload outside receipts must never qualify.
  db.run(`UPDATE registry_rows SET value_json=json_remove(value_json,'$.createdAt')
    WHERE collection='receipts' AND row_key='receipt-00005'`);
  db.run(`INSERT INTO registry_rows SELECT 'entries','foreign',value_json,0 FROM registry_rows
    WHERE collection='receipts' AND row_key='receipt-00005'`);
  return { ...f, db };
}

const orderedWakes = [5, 4, 0, 2].map(i => ({
  launchId: `receipt-0000${i}`, conversationId: `conversation_history_${i}`, project: `project-${i}`,
}));

test("pending launch wakes use the partial index and match the unhinted order across the limit", () => {
  const { store, db } = wakeFixture();
  const queries = spyOn(Database.prototype, "query");
  let sql: string;
  try {
    expect(store.pendingOperatorLaunchWakes(3)).toEqual(orderedWakes.slice(0, 3));
    sql = queries.mock.calls.find(([query]) => query.includes("$.operatorLaunchWake.project"))![0];
  } finally { queries.mockRestore(); }
  const plan = db.query<{ detail: string }, [number]>(`EXPLAIN QUERY PLAN ${sql}`).all(3);
  expect(plan.map(row => row.detail)).toEqual([expect.stringContaining("registry_operator_launch_wakes")]);
  const unhinted = db.query<typeof orderedWakes[number], [number]>(sql.replace(" INDEXED BY registry_operator_launch_wakes", ""));
  for (const limit of [1, 3, 8]) {
    const rows = store.pendingOperatorLaunchWakes(limit);
    expect(rows).toEqual(orderedWakes.slice(0, limit));
    expect(rows).toEqual(unhinted.all(limit));
  }
});

test("launch wakes survive a peer dropping the index after the first page", () => {
  const { store, filename } = wakeFixture();
  expect(store.pendingOperatorLaunchWakes(3)).toEqual(orderedWakes.slice(0, 3));
  const peer = new Database(filename);
  try { peer.run("DROP INDEX registry_operator_launch_wakes"); } finally { peer.close(); }
  expect(store.pendingOperatorLaunchWakes(3)).toEqual(orderedWakes.slice(0, 3));
  expect(store.pendingOperatorLaunchWakes(8)).toEqual(orderedWakes);
});

test.each(["absent", "incompatible"])("writer and read-only launch lookups agree with an %s index", kind => {
  const { store, db, filename, initial } = wakeFixture();
  db.run("DROP INDEX registry_operator_launch_wakes");
  if (kind === "incompatible") {
    db.run("CREATE INDEX registry_operator_launch_wakes ON registry_rows(row_key) WHERE collection='entries'");
  }
  expect(store.pendingOperatorLaunchWakes(3)).toEqual(orderedWakes.slice(0, 3));
  expect(store.pendingOperatorLaunchWakes(8)).toEqual(orderedWakes);
  store.close();
  const reader = new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry, readOnly: true });
  try {
    expect(reader.pendingOperatorLaunchWakes(3)).toEqual(orderedWakes.slice(0, 3));
    expect(reader.pendingOperatorLaunchWakes(8)).toEqual(orderedWakes);
  } finally { reader.close(); }
});

test("an empty launch outbox uses the wake index even with retained receipt history", () => {
  const { store } = fixture();
  const { plans } = observeReceiptSelections(store);
  expect(store.pendingOperatorLaunchWakes(32)).toEqual([]);
  expect(plans).toEqual([expect.stringContaining("registry_operator_launch_wakes")]);
});

test("launch wakes propagate unrelated SQLite failures without retrying", () => {
  const { store } = fixture(1);
  const failure = new Error("database is locked");
  const query = spyOn(Database.prototype, "query").mockImplementationOnce(() => { throw failure; });
  try {
    expect(() => store.pendingOperatorLaunchWakes(1)).toThrow(failure);
    expect(query).toHaveBeenCalledTimes(1);
  } finally { query.mockRestore(); }
});
