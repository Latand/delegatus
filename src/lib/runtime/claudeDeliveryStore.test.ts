import { beforeEach, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "@/lib/configDir";
import { FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import { deliveryBusy, deliveryDatabase, importClaudeDeliveries } from "./claudeDeliveryStore";

const uuid = (n: number) => ["00000000", "0000", "4000", "8000", String(n).padStart(12, "0")].join("-");
const writer = { sessionId: uuid(1), writerId: uuid(2), process: { pid: 4100, startIdentity: "4100:fixture" } };
const session = writer.sessionId;
const parent = stateDir();
let root: string, filename: string;
beforeEach(() => {
  fs.mkdirSync(parent, { recursive: true });
  root = process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(parent, "delivery-"));
  filename = deliveryDatabase(root);
});
afterEach(() => {
  process.env.LLV_STATE_DIR = parent;
  fs.rmSync(root, { force: true, recursive: true });
});

test("upgrade, process exit after intent, proof and rollback preserve one allocation", async () => {
  const file = path.join(root, "claude-delivery-ledger", session + ".jsonl");
  const legacy = new FileClaudeDeliveryLedger();
  legacy.recordQueued(session, { id: "original", text: "once" }, "turn-started");
  const original = fs.readFileSync(file);
  await importClaudeDeliveries(root);
  const child = Bun.spawn([process.execPath, "-e", `
    import { FileClaudeDeliveryLedger } from "./src/lib/runtime/claudeStreamBrokerHost";
    await new FileClaudeDeliveryLedger().recordNativeIntent("${session}", {id:"next", text:"pending"}, "turn-started",
      ${JSON.stringify({ ...writer, version: 1, inputUuid: uuid(3), intent: "may-have-written" })});
    process.exit(0);
  `], { stderr: "inherit" });
  expect(await child.exited).toBe(0);
  expect(fs.readFileSync(file)).toEqual(original);
  await importClaudeDeliveries(root);
  const reopened = new FileClaudeDeliveryLedger();
  expect(await reopened.loadDurable(session)).toMatchObject([{ entry: { id: "original" } }, { native: { intent: "may-have-written" } }]);
  const proof = { ...writer, version: 1 as const, turnId: "next", inputUuids: [uuid(3)], resultUuid: uuid(4), status: "completed" as const };
  expect(await reopened.confirmNativeResult(session, proof)).toBe("accepted");
  expect(await new FileClaudeDeliveryLedger().confirmNativeResult(session, proof)).toBe("already-confirmed");
  expect(fs.readFileSync(file)).toEqual(original);
  const rollback = path.join(root, "rollback");
  fs.mkdirSync(rollback);
  fs.copyFileSync(file, path.join(rollback, session + ".jsonl"));
  expect(new FileClaudeDeliveryLedger(rollback).load(session).map(row => row.entry.id)).toEqual(["original"]);
  await importClaudeDeliveries(root);
  expect(new FileClaudeDeliveryLedger().load(session).map(row => row.delivered)).toEqual([false, true]);
});

test("exclusive reader contention yields, expires explicitly and recovers the entry", async () => {
  await importClaudeDeliveries(root);
  const ledger = new FileClaudeDeliveryLedger();
  ledger.recordQueued("busy", { id: "held", text: "wait" }, "turn-started");
  const db = new Database(filename);
  try {
    db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
    let observed = false;
    const unlock = (action: unknown) => {
      if (action !== "read" || observed) return;
      observed = true;
      db.exec("ROLLBACK");
    };
    deliveryBusy.subscribe(unlock);
    try { expect((await ledger.loadDurable("busy"))[0]?.entry.id).toBe("held"); }
    finally { deliveryBusy.unsubscribe(unlock); }
    expect(observed).toBeTrue();
    db.exec("BEGIN EXCLUSIVE");
    const start = performance.now();
    expect(String(await ledger.loadDurable("busy").catch(error => error))).toMatch(/locked|deadline|busy/i);
    expect(performance.now() - start).toBeLessThan(2500);
    db.exec("ROLLBACK");
    expect((await ledger.loadDurable("busy"))[0]?.entry.id).toBe("held");
  } finally { db.close(); }
});

test("image reachability and legacy proof follow SQLite after the file stops changing", async () => {
  const { collectRuntimeImageReachableDigests } = await import("./runtimeImageStore");
  await importClaudeDeliveries(root);
  const ledger = new FileClaudeDeliveryLedger();
  const image = { sha256: "a".repeat(64), bytes: 42, mime: "image/png" as const };
  await ledger.queueDurable("images", { id: "image", text: "view", images: [image] }, "turn-started");
  expect(collectRuntimeImageReachableDigests(root).has(image.sha256)).toBeTrue();
  expect(await ledger.confirmDurable("images", "image", "echo")).toBe("accepted");
  expect(await ledger.confirmDurable("images", "image", "another")).toBe("refused");
  expect(collectRuntimeImageReachableDigests(root, { now: Number.MAX_SAFE_INTEGER }).has(image.sha256)).toBeFalse();
});

test("a rollback append imports once and divergent history cannot overwrite new proof", async () => {
  const legacy = new FileClaudeDeliveryLedger();
  legacy.recordQueued(session, { id: "first", text: "first" }, "turn-started");
  await importClaudeDeliveries(root);
  const old = path.join(root, "old");
  fs.mkdirSync(old);
  const file = path.join(root, "claude-delivery-ledger", session + ".jsonl");
  const source = path.join(old, session + ".jsonl");
  fs.copyFileSync(file, source);
  new FileClaudeDeliveryLedger(old).recordQueued(session, { id: "second", text: "second" }, "queued-next-turn");
  fs.copyFileSync(source, file);
  await importClaudeDeliveries(root);
  await importClaudeDeliveries(root);
  const upgraded = new FileClaudeDeliveryLedger();
  expect((await upgraded.loadDurable(session)).map(row => row.entry.id)).toEqual(["first", "second"]);
  expect(await upgraded.confirmDurable(session, "first", "recipient")).toBe("accepted");
  fs.appendFileSync(file, "divergent\n");
  expect(String(await importClaudeDeliveries(root).catch(error => error))).toContain("Divergent");
  expect((await upgraded.loadDurable(session))[0]?.engineMessageId).toBe("recipient");
});

test("import retains the native torn-tail fence even after removal of the source", async () => {
  const legacy = new FileClaudeDeliveryLedger();
  const native = { ...writer, version: 1 as const, inputUuid: uuid(5), intent: "may-have-written" as const };
  await legacy.recordNativeIntent(session, { id: "pending", text: "once" }, "turn-started", native);
  const file = path.join(root, "claude-delivery-ledger", session + ".jsonl");
  fs.appendFileSync(file, '{"kind":"native-result"');
  await importClaudeDeliveries(root);
  fs.unlinkSync(file);
  const db = new Database(filename, { readonly: true });
  try { expect(db.query("SELECT count(*) AS n FROM claude_delivery_records").get()).toEqual({ n: 1 }); }
  finally { db.close(); }
  const reopened = new FileClaudeDeliveryLedger();
  expect((await reopened.loadDurable(session))[0]?.native?.inputUuid).toBe(native.inputUuid);
  expect(String(await reopened.recordNativeNoWrite(session, "pending", native.inputUuid).catch(error => error))).toContain("partial record");
  expect((await reopened.loadDurable(session))[0]?.nativeNoWrite).toBeFalsy();
});

test("an allocation checked before another writer's commit cannot claim the same echo", async () => {
  await importClaudeDeliveries(root);
  const a = new FileClaudeDeliveryLedger(undefined, true);
  const b = new FileClaudeDeliveryLedger();
  await a.queueDurable(session, { id: "first", text: "same" }, "turn-started");
  const checked = await a.loadForConfirmation(session);
  await b.queueDurable(session, { id: "second", text: "same" }, "queued-next-turn");
  expect(await b.confirmDurable(session, "second", "shared")).toBe("accepted");
  expect(String(await a.confirmDurable(session, "first", "shared", checked).catch(error => error))).toContain("changed before append");
  expect((await a.loadForConfirmation(session)).map(state => state.delivered)).toEqual([false, true]);
  expect(await a.confirmDurable(session, "first", "shared")).toBe("refused");
});

test("the serving thread releases a contended writer after observing SQLite busy", async () => {
  await importClaudeDeliveries(root);
  const ledger = new FileClaudeDeliveryLedger();
  const db = new Database(filename);
  let observed = false;
  const unlock = (action: unknown) => {
    if (action !== "append" || observed) return;
    observed = true;
    db.exec("ROLLBACK");
  };
  deliveryBusy.subscribe(unlock);
  try {
    db.exec("BEGIN IMMEDIATE");
    await ledger.queueDurable(session, { id: "request", text: "once" }, "turn-started");
    expect(observed).toBeTrue();
    expect((await new FileClaudeDeliveryLedger().loadDurable(session)).map(row => row.entry.id)).toEqual(["request"]);
  } finally { deliveryBusy.unsubscribe(unlock); db.close(); }
});
