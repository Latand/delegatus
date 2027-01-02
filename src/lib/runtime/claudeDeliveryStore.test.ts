import { beforeEach, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "@/lib/configDir";
import { FileClaudeDeliveryLedger } from "./claudeStreamBrokerHost";
import { deliveryBusy, deliveryDatabase, deliveryIO, importClaudeDeliveries } from "./claudeDeliveryStore";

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
function sourceDirectory() {
  const directory = path.join(root, "claude-delivery-ledger");
  return fs.statSync(directory).isDirectory() ? directory : directory + ".preserved";
}

afterEach(() => {
  const directory = path.join(root, "claude-delivery-ledger");
  if (fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(directory, 0o700);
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
  expect(fs.readFileSync(path.join(sourceDirectory(), session + ".jsonl"))).toEqual(original);
  await importClaudeDeliveries(root);
  const reopened = new FileClaudeDeliveryLedger();
  expect(await reopened.loadDurable(session)).toMatchObject([{ entry: { id: "original" } }, { native: { intent: "may-have-written" } }]);
  const proof = { ...writer, version: 1 as const, turnId: "next", inputUuids: [uuid(3)], resultUuid: uuid(4), status: "completed" as const };
  expect(await reopened.confirmNativeResult(session, proof)).toBe("accepted");
  expect(await new FileClaudeDeliveryLedger().confirmNativeResult(session, proof)).toBe("already-confirmed");
  expect(fs.readFileSync(path.join(sourceDirectory(), session + ".jsonl"))).toEqual(original);
  const rollback = path.join(root, "rollback");
  fs.mkdirSync(rollback);
  fs.copyFileSync(path.join(sourceDirectory(), session + ".jsonl"), path.join(rollback, session + ".jsonl"));
  expect(new FileClaudeDeliveryLedger(rollback).load(session).map(row => row.entry.id)).toEqual(["original"]);
  await importClaudeDeliveries(root);
  expect(new FileClaudeDeliveryLedger().load(session).map(row => row.delivered)).toEqual([false, true]);
});

test("two imported retries that read the same revision cannot both claim stdin", async () => {
  const entry = { id: "shared-retry", text: "once" };
  new FileClaudeDeliveryLedger().recordQueued(session, entry, "turn-started");
  await importClaudeDeliveries(root);
  const db = new Database(filename);
  let waiting = 0;
  const release = (action: unknown) => {
    if (action === "append" && ++waiting === 2) db.exec("ROLLBACK");
  };
  deliveryBusy.subscribe(release);
  try {
    db.exec("BEGIN IMMEDIATE");
    const attempts = await Promise.allSettled([new FileClaudeDeliveryLedger(), new FileClaudeDeliveryLedger()]
      .map(ledger => ledger.queueDurable(session, entry, "turn-started")));
    expect(waiting).toBe(2);
    expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const refused = attempts.find(result => result.status === "rejected");
    // The loser reads the winner's claim. It never mistakes a lost revision
    // for a failed ledger, and never claims a second write.
    expect(String(refused?.reason)).toContain("input remains fenced");
  } finally { deliveryBusy.unsubscribe(release); db.close(); }
  const child = Bun.spawn([process.execPath, "-e", `
    import { FileClaudeDeliveryLedger } from "./src/lib/runtime/claudeStreamBrokerHost";
    const reason = await new FileClaudeDeliveryLedger().queueDurable("${session}", ${JSON.stringify(entry)}, "turn-started")
      .then(() => "second claim", error => String(error));
    process.exit(reason.includes("input remains fenced") ? 0 : 1);
  `], { stderr: "inherit" });
  expect(await child.exited).toBe(0);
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
    // The lock holder owns the watchdog. Start its clock on the reader's
    // signal so process startup never consumes the retry allowance.
    const child = Bun.spawn([process.execPath, "-e", `
      import { FileClaudeDeliveryLedger } from "./src/lib/runtime/claudeStreamBrokerHost";
      const ledger = new FileClaudeDeliveryLedger();
      process.send("reading");
      const start = performance.now();
      const reason = String(await ledger.loadDurable("busy").catch(error => error));
      process.send({ reason, elapsed: performance.now() - start });
      process.disconnect();
    `], { stderr: "inherit", ipc(message) {
      if (message === "reading") {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => child.kill(), 1500);
      } else result = message;
    } });
    let watchdog = setTimeout(() => child.kill(), 10000);
    let result: unknown;
    try {
      expect(await child.exited).toBe(0);
      expect(result).toMatchObject({ reason: expect.stringMatching(/locked|deadline|busy/i) });
      // Last backoff is at most 50 ms. Allow 250 ms scheduling jitter.
      const { elapsed } = result as { elapsed: number };
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(1250);
    } finally {
      clearTimeout(watchdog);
      db.exec("ROLLBACK");
      expect((await ledger.loadDurable("busy"))[0]?.entry.id).toBe("held");
    }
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
  fs.copyFileSync(path.join(sourceDirectory(), session + ".jsonl"), source);
  fs.chmodSync(source, 0o600);
  new FileClaudeDeliveryLedger(old).recordQueued(session, { id: "second", text: "second" }, "queued-next-turn");
  fs.renameSync(path.dirname(file), path.join(root, "prior"));
  if (fs.existsSync(path.dirname(file) + ".preserved")) fs.renameSync(path.dirname(file) + ".preserved", path.join(root, "archive"));
  else fs.chmodSync(path.join(root, "prior"), 0o700);
  fs.renameSync(old, path.dirname(file));
  await importClaudeDeliveries(root);
  await importClaudeDeliveries(root);
  const upgraded = new FileClaudeDeliveryLedger();
  expect((await upgraded.loadDurable(session)).map(row => row.entry.id)).toEqual(["first", "second"]);
  expect(await upgraded.confirmDurable(session, "first", "recipient")).toBe("accepted");
  const restored = path.join(sourceDirectory(), session + ".jsonl");
  fs.chmodSync(restored, 0o600);
  fs.appendFileSync(restored, "divergent\n");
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
  fs.chmodSync(sourceDirectory(), 0o700);
  fs.unlinkSync(path.join(sourceDirectory(), session + ".jsonl"));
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

const operation = { id: "shared", text: "once" };
const input = { ...writer, version: 1 as const, inputUuid: uuid(6), intent: "may-have-written" as const };
const other = { ...input, writerId: uuid(7), inputUuid: uuid(8) };

test("a file-era native cache cannot allocate again after cutover", async () => {
  const stale = new FileClaudeDeliveryLedger();
  await stale.loadDurable(session, true);
  await importClaudeDeliveries(root);
  await new FileClaudeDeliveryLedger().recordNativeIntent(session, operation, "turn-started", input);
  // A file read may finish just before activation, after the cache check.
  // The transaction must independently reject its missing revision.
  const unchecked = await deliveryIO({ filename, session, action: "append", expected: undefined,
    line: JSON.stringify({ kind: "queued", entry: operation, native: other }) + "\n" }).catch(error => String(error));
  expect(unchecked).toContain("changed before append");
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(String(await stale.recordNativeIntent(session, operation, "turn-started", other).catch(error => error))).toContain("allocation conflicts");
  }
  expect((await stale.loadDurable(session)).map(row => row.native?.inputUuid)).toEqual([input.inputUuid]);
  const db = new Database(filename, { readonly: true });
  try { expect(db.query("SELECT count(*) AS n FROM claude_delivery_records").get()).toEqual({ n: 1 }); }
  finally { db.close(); }
});

test("another writer's append leaves a cached native revision usable", async () => {
  await importClaudeDeliveries(root);
  const native = new FileClaudeDeliveryLedger(), elsewhere = new FileClaudeDeliveryLedger();
  await native.recordNativeIntent(session, operation, "turn-started", input);
  await elsewhere.queueDurable(session, { id: "legacy", text: "other" }, "queued-next-turn");
  await native.recordNativeIntent(session, { id: "next", text: "next" }, "queued-next-turn", { ...input, inputUuid: uuid(9) });
  await elsewhere.confirmDurable(session, "legacy", uuid(10));
  // The refreshed replay still decides: a conflicting allocation stays refused.
  expect(String(await native.recordNativeIntent(session, { id: "next", text: "next" }, "queued-next-turn", other).catch(error => error)))
    .toContain("allocation conflicts");
  expect((await native.loadDurable(session)).map(row => [row.entry.id, row.native?.inputUuid])).toEqual([
    ["shared", input.inputUuid], ["legacy", undefined], ["next", uuid(9)]]);
});

test("the documented export command feeds a previous release and imports back", async () => {
  await importClaudeDeliveries(root);
  const ledger = new FileClaudeDeliveryLedger();
  await ledger.queueDurable(session, { id: "confirmed", text: "done" }, "turn-started");
  expect(await ledger.confirmDurable(session, "confirmed", "echo")).toBe("accepted");
  await ledger.queueDurable(session, { id: "unconfirmed", text: "maybe" }, "turn-started");
  const exported = path.join(root, "export");
  const run = async () => {
    // Nothing preset: the operator runs this with the Viewer stopped.
    const env = { ...process.env, LLV_STATE_DIR: undefined, LLV_STATE_OWNER: undefined, LLV_RUNTIME_JOURNAL: undefined };
    const child = Bun.spawn([process.execPath, "scripts/export-claude-deliveries.ts", filename, exported], { env, stderr: "pipe" });
    return { stderr: await new Response(child.stderr).text(), code: await child.exited };
  };
  expect(await run()).toMatchObject({ code: 0 });
  expect((await run()).code).not.toBe(0);
  const previous = new FileClaudeDeliveryLedger(exported, false, "").load(session);
  expect(previous.map(row => [row.entry.id, row.delivered, row.engineMessageId, row.confirmation])).toEqual([
    ["confirmed", true, "echo", "inferred"], ["unconfirmed", true, null, "unverified"]]);

  const directory = path.join(root, "claude-delivery-ledger");
  fs.renameSync(directory, path.join(root, "prior-gate"));
  if (fs.existsSync(directory + ".preserved")) fs.renameSync(directory + ".preserved", path.join(root, "prior-archive"));
  fs.renameSync(exported, directory);
  new FileClaudeDeliveryLedger(directory, false, "").recordQueued(session, { id: "rolled-back", text: "later" }, "turn-started");
  await importClaudeDeliveries(root);
  expect((await new FileClaudeDeliveryLedger().loadDurable(session)).map(row => [row.entry.id, row.confirmation])).toEqual([
    ["confirmed", "inferred"], ["unconfirmed", "unverified"], ["rolled-back", undefined]]);
  expect(String(await new FileClaudeDeliveryLedger().queueDurable(session, { id: "unconfirmed", text: "maybe" }, "turn-started").catch(error => error)))
    .toContain("outcome changed before dispatch");
});

test("an already running file-only broker cannot dispatch after activation", async () => {
  const directory = path.join(root, "claude-delivery-ledger");
  new FileClaudeDeliveryLedger().recordQueued(session, { id: "prior", text: "prior" }, "turn-started");
  const ready = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "-e", `
    import { FileClaudeDeliveryLedger } from "./src/lib/runtime/claudeStreamBrokerHost";
    // Explicit file-only store, as in the predecessor.
    const ledger = new FileClaudeDeliveryLedger(${JSON.stringify(directory)}, false, "");
    await ledger.loadDurable("${session}", true);
    process.on("message", async () => {
      try {
        await ledger.recordNativeIntent("${session}", ${JSON.stringify(operation)}, "turn-started", ${JSON.stringify(other)});
        process.exit(2); // would reach stdin
      } catch (error) {
        process.exit(["EACCES", "EEXIST", "ENOTDIR", "EPERM"].includes(error.code) ? 0 : 3);
      }
    });
    process.send("ready");
  `], { stderr: "inherit", ipc(message) { if (message === "ready") ready.resolve(); } });
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    await Promise.race([ready.promise, child.exited.then(() => { throw new Error("file broker exited early"); })]);
    await importClaudeDeliveries(root);
    expect(() => new FileClaudeDeliveryLedger(directory, false, "").recordQueued("new-session", operation, "turn-started")).toThrow();
    child.send("append");
    expect(await child.exited).toBe(0);
    await new FileClaudeDeliveryLedger().recordNativeIntent(session, operation, "turn-started", input);
    await importClaudeDeliveries(root);
    const rollback = path.join(root, "export");
    (await import("../../../scripts/export-claude-deliveries")).exportClaudeDeliveries(filename, rollback);
    for (const ledger of [new FileClaudeDeliveryLedger(), new FileClaudeDeliveryLedger(rollback)]) {
      expect((await ledger.loadDurable(session)).map(row => row.native?.inputUuid)).toEqual([undefined, input.inputUuid]);
    }
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
});

test("an open file append prevents readiness until its descriptor closes", async () => {
  const dir = path.join(root, "claude-delivery-ledger");
  fs.mkdirSync(dir);
  const fd = fs.openSync(path.join(dir, session + ".jsonl"), "a+");
  try {
    expect(String(await importClaudeDeliveries(root).catch(error => error))).toContain("still open");
    const db = new Database(filename, { readonly: true });
    try { expect(db.query("SELECT 1 FROM sqlite_master WHERE name='claude_delivery_ready'").get()).toBeNull(); }
    finally { db.close(); }
    fs.writeSync(fd, JSON.stringify({ kind: "queued", entry: operation, disposition: "turn-started",
      queuedAt: "2026-01-01T00:00:00.000Z", native: input }) + "\n");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  await importClaudeDeliveries(root);
  expect((await new FileClaudeDeliveryLedger().loadDurable(session))[0]?.native).toEqual(input);
});
