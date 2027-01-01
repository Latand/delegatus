import { afterAll, beforeEach, expect, test, setSystemTime, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stateLockWaitsInFlight } from "@/lib/state/lockWait";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { learnedRulesForLaunchProfile } from "./roleLaunch";
import { confirmMemoryDelivery, deliveredRuleIds, deliveredRuleToConversation, DELIVERY_LEDGER_STARTS, engineMemoryVersion, memoryDeliveries, prepareDeliveryLedgerIndexes, type MemoryDeliveryReceipt, type MemoryEngineStart } from "./deliveryLedger";
import { learnedRulesSnapshot, leaveLessons, recordLessonRequest, roleMemoryCollection } from "./roleStore";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "memory-delivery-test-"));
let draw = 0;
const random = spyOn(crypto, "randomBytes").mockImplementation(((size: number) => { const bytes = Buffer.alloc(size); bytes.writeBigUInt64BE(BigInt(++draw), size - 8); return bytes; }) as typeof crypto.randomBytes);
afterAll(() => { random.mockRestore(); setSystemTime(); fs.rmSync(root, { recursive: true, force: true }); });
let n = 0;
beforeEach(() => { setSystemTime(new Date("2026-10-16T00:00:00.000Z")); process.env.LLV_STATE_DIR = path.join(root, `state-${++n}`); });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const profile = { learnedRules: { project: "ledger-project", roleId: "builder" } };
const start = (engine: "codex" | "claude" = "codex"): MemoryEngineStart => ({ engine, conversationId: "conversation_ledger", cwd: root, home: path.join(root, `home-${n}`), attempt: { pipelineId: "ledger-pipeline", stageId: "build", attempt: 2 } });
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
async function runChild(script: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", script], { env: process.env, stdout: "pipe", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { child.kill("SIGKILL"); void child.exited.then(() => reject(Error("memory-ledger child exceeded its deadline"))); }, 30_000); });
    const result = Promise.all([child.exited, new Response(child.stderr).text()]);
    const [code, stderr] = await Promise.race([result, timeout]);
    assertStateChildSuccess(code, stderr);
  } finally { if (timer) clearTimeout(timer); }
}

test("an upgrade builds delivery indexes off-loop before the first writer", async () => {
  const directory = path.join(process.env.LLV_STATE_DIR!, "role-memory");
  fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, "delivery.sqlite");
  const db = new Database(filename);
  try {
    db.exec("CREATE TABLE deliveries (sequence INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL); CREATE TABLE versions (hash TEXT PRIMARY KEY, content BLOB NOT NULL); CREATE TABLE files (sequence INTEGER REFERENCES deliveries(sequence) ON DELETE CASCADE, hash TEXT REFERENCES versions(hash), PRIMARY KEY(sequence, hash)); BEGIN IMMEDIATE");
    const insert = db.query("INSERT INTO deliveries(body) VALUES (?)");
    const body = JSON.stringify({ attempt: { pipelineId: "prior-pipeline", stageId: "build", attempt: 1 }, conversationId: "prior-conversation", retained: "history".repeat(128) });
    for (let i = 0; i < 4_000; i++) insert.run(body);
    db.exec("COMMIT");
  } finally { db.close(); }

  const barrier = path.join(directory, "worker-barrier");
  fs.mkdirSync(barrier, { recursive: true });
  let progressed = false;
  let closeWorkerWatch = () => {};
  const workerReady = new Promise<void>((resolve, reject) => {
    const readyFile = path.join(barrier, "worker-ready");
    const watcher = fs.watch(barrier, () => {
      if (fs.existsSync(readyFile)) { watcher.close(); resolve(); }
    });
    closeWorkerWatch = () => watcher.close();
    watcher.once("error", reject);
    if (fs.existsSync(readyFile)) { watcher.close(); resolve(); }
  });
  const preparing = prepareDeliveryLedgerIndexes({ workerStartedBarrierForTest: barrier });
  try {
    await Promise.race([workerReady, preparing.then(() => { throw Error("delivery index worker completed before its start barrier"); })]);
    await new Promise<void>(resolve => setImmediate(() => {
      progressed = true;
      fs.writeFileSync(path.join(barrier, "continue"), "continue");
      resolve();
    }));
    await preparing;
  } finally {
    closeWorkerWatch();
    fs.writeFileSync(path.join(barrier, "continue"), "continue");
    if (!progressed) await preparing.catch(() => {});
  }
  const check = new Database(filename, { readonly: true });
  try {
    expect(check.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM deliveries").get()!.count).toBe(4_000);
    expect(check.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name)).toEqual(expect.arrayContaining(["files_hash", "deliveries_attempt", "deliveries_conversation"]));
    expect(progressed).toBe(true);
  } finally { check.close(); }
});
test("starting a Claude process alone cannot certify the learned rules it was offered", async () => {
  const held = lesson("Check the owner and target scope before resubmitting a delayed delivery.");
  const input = { ...start("claude"), nativeMemoryEnabled: false, captureContext: true };
  let receipt: MemoryDeliveryReceipt | undefined;
  const block = await learnedRulesForLaunchProfile(profile, input, r => { receipt = r; });
  expect(block).toContain(held.id);
  expect(receipt).toBeDefined();
  await confirmMemoryDelivery(receipt);
  const delivered = memoryDeliveries().at(-1)!.delivery;
  expect(delivered).toMatchObject({ confirmed: false, pendingObservation: "claude-input" });
  await confirmMemoryDelivery({ sequence: receipt!.sequence, token: receipt!.token });
  expect(receipt?.contextDelivery).toBeUndefined();
  expect(deliveredRuleIds(input.attempt!, input.conversationId)).toEqual(new Set());
  const offered = delivered.rules.find(rule => rule.id === held.id)!;
  expect(deliveredRuleToConversation(input.conversationId, offered.id, offered.hash)).toBe(false);
});

test("resuming Claude cannot confirm a changed rule set or a withdrawal by acknowledging startup", async () => {
  const input = { ...start("claude"), resume: true, attempt: undefined, captureContext: true, nativeMemoryEnabled: false };
  const previous = process.env.LLV_ROLE_MEMORY;
  const resume = async (selector: typeof profile | null = profile) => {
    let receipt: MemoryDeliveryReceipt | undefined;
    const prompt = await learnedRulesForLaunchProfile(selector, input, value => { receipt = value; });
    expect(receipt).toBeDefined();
    await confirmMemoryDelivery(receipt);
    await confirmMemoryDelivery({ sequence: receipt!.sequence, token: receipt!.token });
    expect(receipt?.contextDelivery).toBeUndefined();
    return prompt;
  };
  try {
    delete process.env.LLV_ROLE_MEMORY;
    const a = lesson("Verify the receipt before resuming pending work.");
    expect(await resume()).toContain(a.id);
    const b = lesson("Check each dependency before resuming pending work.", 2);
    expect(await resume()).toContain(b.id);
    expect(await resume(null)).toBeUndefined();
    process.env.LLV_ROLE_MEMORY = "off";
    expect(await resume()).toBeUndefined();
    const rows = memoryDeliveries().map(row => row.delivery);
    expect(rows.map(row => row.rules.length)).toEqual([1, 2, 0, 0]);
    for (const row of rows) {
      expect(row).toMatchObject({ confirmed: false, pendingObservation: "claude-input" });
      for (const rule of row.rules) expect(deliveredRuleToConversation(input.conversationId, rule.id, rule.hash)).toBe(false);
    }
  } finally {
    if (previous === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = previous;
  }
});

test("both engines prepare and reopen all 2600 rules before a project alias joins and only observed input receives credit", async () => {
  const project = profile.learnedRules.project, old = "earlier-ledger-project";
  const at = new Date().toISOString();
  const source = { project, pipelineId: "earlier", stageId: "run", attempt: 1, roleId: "builder", fixRound: false, conversationId: "prior-writer" };
  const all = new Set<string>();
  roleMemoryCollection(true)!.boundedPatch(3000, tx => {
    for (const [scope, count] of [[`role:${project}:builder`, 450], [`role:${old}:builder`, 450],
      [`project:${project}`, 340], [`project:${old}`, 340], ["role:*:builder", 680], ["machine", 340]] as const) {
      const active: string[] = [];
      for (let i = 0; i < count; i++) {
        const id = "r_" + (all.size + 1).toString(16).padStart(16, "0");
        active.push(id); all.add(id);
        tx.put({ kind: "rule", id, rule: "Check condition " + String(all.size).padStart(4, "0"), scope, source, state: "active",
          why: "Verify each condition in the fixture.", hints: [], createdAt: at, changedAt: at });
      }
      tx.put({ kind: "scope", scope, active, revision: 1, history: [] });
    }
  });
  write(path.join(process.env.LLV_STATE_DIR!, "project-aliases.json"), JSON.stringify({ schemaVersion: 1, aliases: { [old]: project }, displayNames: {} }));
  expect(learnedRulesSnapshot(project, "builder").rules).toHaveLength(2600);
  for (const engine of ["codex", "claude"] as const) {
    const identity = { ...start(engine), conversationId: "large-memory-" + engine, nativeMemoryEnabled: false };
    let receipt: MemoryDeliveryReceipt | undefined;
    const launch = () => learnedRulesForLaunchProfile(profile, identity, value => { receipt = value; });
    const first = await launch();
    expect(first?.match(/^- \[r_/gm)).toHaveLength(2600);
    await confirmMemoryDelivery(receipt);
    expect(deliveredRuleIds(identity.attempt!, identity.conversationId)).toEqual(engine === "codex" ? all : new Set<string>());
    expect(await launch()).toBe(first);
    await confirmMemoryDelivery(receipt);
    expect(memoryDeliveries().at(-1)?.delivery.rules).toHaveLength(2600);
    expect(memoryDeliveries().at(-1)?.delivery.confirmed).toBe(engine === "codex");
  }
}, 30_000);

function lesson(rule: string, attempt = 1, rewrite?: string) {
  const source = { project: "ledger-project", pipelineId: "ledger-pipeline", stageId: "build", attempt, roleId: "builder", fixRound: false, conversationId: "conversation_ledger" };
  recordLessonRequest({ ...source, at: "2026-10-16T00:00:00.000Z" });
  return leaveLessons({ source, request: source, none: null, lessons: rewrite ? [] : [{ scope: "role", rule, why: "The prior delivery lost its recorded selection." }], ...(rewrite ? { rewrite: { id: rewrite, rule, why: "The prior wording omitted ownership checks." } } : {}), now: "2026-10-16T00:00:00.000Z" }).left[0]!;
}

test("each start records ordered ids, exact bytes and scope revisions without rule text", async () => {
  lesson("Verify durable acknowledgement ownership before replaying stored receipts.");
  lesson("Inspect both readers of a shared contract before changing its fields.", 2);
  const expected = learnedRulesSnapshot("ledger-project", "builder");
  const block = await learnedRulesForLaunchProfile(profile, start());
  const row = memoryDeliveries()[0]!.delivery;
  expect(block).toBe(expected.block);
  expect(row.rules).toEqual(expected.rules);
  expect(row.scopes).toEqual(expected.scopes);
  expect(row.bytes).toBe(Buffer.byteLength(block!));
  expect(row.at).toBe("2026-10-16T00:00:00.000Z");
  expect(row.attempt).toEqual(start().attempt);
  expect(row.conversationId).toBe(start().conversationId);
  expect(JSON.stringify(row)).not.toContain("Verify durable");
  await learnedRulesForLaunchProfile(profile, start());
  expect(memoryDeliveries()).toHaveLength(2);
  expect(fs.statSync(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite")).mode & 0o777).toBe(0o600);
  expect(() => memoryDeliveries(0, 101)).toThrow("page");
});

test("prepared selections cannot prove delivery until the successful host start confirms them", async () => {
  lesson("Verify durable acknowledgement ownership before replaying stored receipts.");
  const input = start();
  let receipt: MemoryDeliveryReceipt | undefined;
  await learnedRulesForLaunchProfile(profile, input, value => { receipt = value; });
  const selected = memoryDeliveries()[0]!.delivery.rules[0]!;
  expect(memoryDeliveries()[0]!.delivery.confirmed).toBe(false);
  expect(deliveredRuleToConversation(input.conversationId, selected.id, selected.hash)).toBe(false);
  await confirmMemoryDelivery(receipt!);
  expect(memoryDeliveries()[0]!.delivery.confirmed).toBe(true);
  expect(deliveredRuleToConversation(input.conversationId, selected.id, selected.hash)).toBe(true);
});

test("replaying the clean host receipt leaves an earlier undelivered rule ineligible", async () => {
  const id = lesson("Verify durable acknowledgement ownership before replaying stored receipts.").id;
  const input = start();
  await learnedRulesForLaunchProfile(profile, input);
  let receipt: MemoryDeliveryReceipt | undefined;
  await learnedRulesForLaunchProfile({ ...profile, cleanMemory: true }, input, value => { receipt = value; });
  const [failed, clean] = memoryDeliveries();
  expect(failed!.delivery.rules[0]?.id).toBe(id);
  expect(clean!.delivery.rules).toEqual([]);
  expect(receipt?.sequence).toBe(clean!.sequence);
  await confirmMemoryDelivery({ ...receipt!, sequence: failed!.sequence });
  await confirmMemoryDelivery(receipt);
  await confirmMemoryDelivery(receipt);
  expect(memoryDeliveries().map(row => row.delivery.confirmed)).toEqual([false, true]);
  expect(deliveredRuleIds(input.attempt!, input.conversationId)).toEqual(new Set());
  expect(deliveredRuleToConversation(input.conversationId, id, failed!.delivery.rules[0]!.hash)).toBe(false);
});

test("same-instant rewrites remain reconstructable from permanent rule versions", async () => {
  const first = "Verify durable acknowledgement ownership before replaying stored receipts.";
  const id = lesson(first).id;
  await learnedRulesForLaunchProfile(profile, start());
  lesson("Check current ownership before replaying any persisted acknowledgement.", 2, id);
  await learnedRulesForLaunchProfile(profile, start());
  const current = roleMemoryCollection()!.get(`r:${id}`);
  if (current?.kind !== "rule") throw Error("missing rule");
  const versions = [current, ...current.versions!.map(version => roleMemoryCollection()!.get(`r:${version}`))];
  const rows = memoryDeliveries();
  expect(rows[0]!.delivery.rules[0]!.hash).toBe(digest(first));
  for (const { delivery } of rows) for (const item of delivery.rules) expect(versions.some(version => version?.kind === "rule" && digest(version.rule) === item.hash)).toBe(true);
});

test.each(["codex", "claude"] as const)("%s stores distinct native index versions privately and deduplicates unchanged copies", async engine => {
  const input = start(engine);
  const file = engine === "codex" ? path.join(input.home!, "memories", "memory_summary.md") : path.join(input.home!, "projects", root.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "MEMORY.md");
  const original = "Private engine memory version one.\n";
  write(file, original);
  await learnedRulesForLaunchProfile(profile, input);
  await learnedRulesForLaunchProfile(profile, input);
  write(file, "Private engine memory version two.\n");
  await learnedRulesForLaunchProfile(profile, input);
  const entries = memoryDeliveries().map(row => row.delivery.engineMemory[0]!);
  expect(entries.map(entry => entry.hash)).toEqual([digest(original), digest(original), digest("Private engine memory version two.\n")]);
  fs.unlinkSync(file);
  expect(engineMemoryVersion(entries[0]!.hash)!.toString()).toBe(original);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"), { readonly: true });
  try { expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM versions").get()!.n).toBe(2); } finally { db.close(); }
});

test("clean, disabled and role-free starts record empty rule delivery and respect native memory switches", async () => {
  const input = start();
  write(path.join(input.home!, "memories", "memory_summary.md"), "Engine summary fixture.");
  expect(await learnedRulesForLaunchProfile({ ...profile, cleanMemory: true }, input)).toBeUndefined();
  write(path.join(input.home!, "config.toml"), "[features]\nmemories = false\n");
  expect(await learnedRulesForLaunchProfile(undefined, input)).toBeUndefined();
  process.env.LLV_ROLE_MEMORY = "off";
  try { expect(await learnedRulesForLaunchProfile(profile, input)).toBeUndefined(); } finally { delete process.env.LLV_ROLE_MEMORY; }
  for (const row of memoryDeliveries()) { expect(row.delivery.rules).toEqual([]); expect(row.delivery.engineMemory).toEqual([]); }
});

test("unreadable native memory and ledger failures refuse the start without claiming delivery", async () => {
  const input = start();
  const file = path.join(input.home!, "memories", "memory_summary.md");
  write(file, "x".repeat(1024 * 1024 + 1));
  await expect(learnedRulesForLaunchProfile(profile, input)).rejects.toThrow("snapshot limit");
  expect(memoryDeliveries()).toEqual([]);
  fs.unlinkSync(file);
  write(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"), "damaged database fixture");
  await expect(learnedRulesForLaunchProfile(profile, input)).rejects.toThrow();
});

test("retention survives a real process restart and removes only unreferenced file copies", async () => {
  const input = start();
  write(path.join(input.home!, "memories", "memory_summary.md"), "Retired engine version.");
  await learnedRulesForLaunchProfile(profile, input);
  const oldHash = memoryDeliveries()[0]!.delivery.engineMemory[0]!.hash;
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"));
  try { db.query("INSERT INTO deliveries(sequence,body) VALUES (?,?)").run(DELIVERY_LEDGER_STARTS, JSON.stringify(memoryDeliveries()[0]!.delivery)); } finally { db.close(); }
  write(path.join(input.home!, "memories", "memory_summary.md"), "Current engine version.");
  const script = `import { stateLockWaitsInFlight } from "@/lib/state/lockWait";
import { learnedRulesForLaunchProfile } from ${JSON.stringify(path.join(import.meta.dir, "roleLaunch.ts"))}; await learnedRulesForLaunchProfile(${JSON.stringify(profile)}, ${JSON.stringify(input)});`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, HOME: input.home, XDG_CONFIG_HOME: path.join(input.home!, "config") }, stdout: "pipe", stderr: "pipe" });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  assertStateChildSuccess(code, error);
  expect(memoryDeliveries()[0]!.sequence).toBe(DELIVERY_LEDGER_STARTS);
  expect(memoryDeliveries()[1]!.delivery.engineMemory[0]!.hash).toBe(digest("Current engine version."));
  expect(engineMemoryVersion(oldHash)).toBeNull();
});

test("contended delivery yields to the loop and captures rules and native input after admission retry", async () => {
  const input = start();
  const file = path.join(input.home!, "memories", "memory_summary.md");
  write(file, "Before admission.");
  const id = lesson("Verify ownership before replaying any persisted acknowledgement.").id;
  await learnedRulesForLaunchProfile(profile, input);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  // The held writer keeps admission retrying until this test releases it; a
  // delivery that settles first stopped retrying, whatever the runner's speed.
  let settled = false;
  const waitForAttempt = async (attempts: number) => {
    while (!stateLockWaitsInFlight().some(wait => wait.callSite === "memory.delivery" && wait.attempts >= attempts)) {
      if (settled) throw Error("delivery admission did not retry");
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  };
  let progressed = false;
  const pending = learnedRulesForLaunchProfile(profile, input);
  void pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await new Promise<void>(resolve => setImmediate(() => { progressed = true; resolve(); }));
    await waitForAttempt(2);
    write(file, "After admission.");
    lesson("Check current ownership before replaying stored operation acknowledgements.", 2, id);
    await waitForAttempt(3);
  } finally { db.exec("ROLLBACK"); db.close(); }
  const block = await pending;
  expect(progressed).toBe(true);
  const row = memoryDeliveries()[1]!.delivery;
  expect(row.engineMemory[0]!.hash).toBe(digest("After admission."));
  expect(row.rules[0]!.hash).toBe(digest("Verify ownership before replaying any persisted acknowledgement."));
  expect(row.bytes).toBe(Buffer.byteLength(block!));
});

test("a byte-limit eviction keeps newer starts and drops their predecessor copies atomically", async () => {
  const input = start();
  await learnedRulesForLaunchProfile(profile, input);
  const db = new Database(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"));
  const old = "a".repeat(64);
  try {
    db.query("INSERT INTO versions(hash,content) VALUES (?,zeroblob(?))").run(old, 64 * 1024 * 1024);
    db.query("INSERT INTO files(sequence,hash) VALUES (1,?)").run(old);
  } finally { db.close(); }
  write(path.join(input.home!, "memories", "memory_summary.md"), "A newer captured version.");
  await learnedRulesForLaunchProfile(profile, input);
  const rows = memoryDeliveries();
  expect(rows).toHaveLength(1); expect(rows[0].sequence).toBe(2);
  expect(engineMemoryVersion(old)).toBeNull();
  expect(engineMemoryVersion(rows[0].delivery.engineMemory[0].hash)!.toString()).toBe("A newer captured version.");
});

test("the 64 MiB archive bound survives a seed, fresh writer and fresh reader", async () => {
  const state = process.env.LLV_STATE_DIR!;
  const archive = path.join(state, "role-memory", "delivery.sqlite");
  const seedScript = `import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const filename = ${JSON.stringify(archive)};
fs.mkdirSync(path.dirname(filename), { recursive: true });
const db = new Database(filename);
db.exec("CREATE TABLE deliveries (sequence INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL); CREATE TABLE versions (hash TEXT PRIMARY KEY, content BLOB NOT NULL); CREATE TABLE files (sequence INTEGER REFERENCES deliveries(sequence) ON DELETE CASCADE, hash TEXT REFERENCES versions(hash), PRIMARY KEY(sequence, hash)); CREATE INDEX files_hash ON files(hash); BEGIN IMMEDIATE");
for (let i = 0; i < 64; i++) { const content = Buffer.alloc(1024 * 1024, i); const hash = createHash("sha256").update(content).digest("hex"); const row = { schemaVersion: 1, conversationId: "seed-" + i, engine: "codex", at: "2026-10-16T00:00:00.000Z", scopes: [], rules: [], bytes: 0, engineMemory: [{ kind: "codex-summary", hash, bytes: content.length, loadedBytes: content.length }] }; db.query("INSERT INTO deliveries(sequence,body) VALUES (?,?)").run(i + 1, JSON.stringify(row)); db.query("INSERT INTO versions(hash,content) VALUES (?,?)").run(hash, content); db.query("INSERT INTO files(sequence,hash) VALUES (?,?)").run(i + 1, hash); }
db.exec("COMMIT"); db.close();`;
  await runChild(seedScript);

  const summaryFile = path.join(root, `home-${n}`, "memories", "memory_summary.md");
  write(summaryFile, "z".repeat(1024 * 1024));
  const input: MemoryEngineStart = { engine: "codex", conversationId: "fresh-writer", cwd: root, home: path.dirname(path.dirname(summaryFile)), nativeMemoryEnabled: true };
  const writerScript = `import { learnedRulesForLaunchProfile } from ${JSON.stringify(path.join(import.meta.dir, "roleLaunch.ts"))};
await learnedRulesForLaunchProfile(undefined, ${JSON.stringify(input)});`;
  await runChild(writerScript);

  const readerScript = `import assert from "node:assert/strict";
import { DELIVERY_LEDGER_FILE_BYTES, engineMemoryVersion, memoryDeliveries } from ${JSON.stringify(path.join(import.meta.dir, "deliveryLedger.ts"))};
import { Database } from "bun:sqlite";
const rows = memoryDeliveries(); assert.equal(rows.length, 64);
assert.deepEqual(rows.map(row => row.sequence), Array.from({ length: 64 }, (_, i) => i + 2));
const db = new Database(${JSON.stringify(archive)}, { readonly: true });
const bytes = db.query("SELECT COALESCE(SUM(length(content)),0) AS bytes FROM versions").get().bytes;
assert.ok(bytes <= DELIVERY_LEDGER_FILE_BYTES); db.close();
for (const row of rows) for (const file of row.delivery.engineMemory) { const content = engineMemoryVersion(file.hash); assert.ok(content, "retained delivery must have its content copy"); assert.equal(content.length, file.bytes); }`;
  await runChild(readerScript);
});

test("Claude custom directories, disabled settings and linked checkout defaults resolve to the captured index", async () => {
  const input = start("claude");
  const repository = path.join(root, `repository-${n}`), checkout = path.join(root, `checkout-${n}`);
  const metadata = path.join(repository, ".git", "worktrees", "fixture");
  write(path.join(checkout, ".git"), `gitdir: ${metadata}\n`);
  write(path.join(metadata, "commondir"), "../..\n");
  input.cwd = checkout;
  const index = path.join(input.home!, "projects", repository.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "MEMORY.md");
  write(index, "Repository index.");
  await learnedRulesForLaunchProfile(profile, input);
  expect(memoryDeliveries()[0].delivery.engineMemory[0].hash).toBe(digest("Repository index."));
  const custom = path.join(root, `custom-${n}`);
  write(path.join(input.home!, "settings.json"), JSON.stringify({ autoMemoryDirectory: custom }));
  write(path.join(custom, "MEMORY.md"), "Custom index.");
  await learnedRulesForLaunchProfile(profile, input);
  expect(memoryDeliveries()[1].delivery.engineMemory[0].hash).toBe(digest("Custom index."));
  write(path.join(repository, ".claude", "settings.local.json"), JSON.stringify({ autoMemoryEnabled: false }));
  await learnedRulesForLaunchProfile(profile, input);
  expect(memoryDeliveries()[2].delivery.engineMemory).toEqual([]);
});


test("an ownerless start captures the native default home from the engine environment", async () => {
  const input = { ...start(), home: undefined, env: { NODE_ENV: "test" as const, HOME: path.join(root, `default-home-${n}`) } };
  const file = path.join(input.env.HOME, ".codex", "memories", "memory_summary.md");
  write(file, "Default home engine summary.");
  await learnedRulesForLaunchProfile(profile, input);
  expect(memoryDeliveries()[0].delivery.engineMemory[0].hash).toBe(digest("Default home engine summary."));
});

test("Claude fallback spawn settings and settings environment switches match native input selection", async () => {
  const input = { ...start("claude"), claudeSettingsPath: path.join(root, `base-settings-${n}.json`) };
  const custom = path.join(root, `base-memory-${n}`);
  write(path.join(custom, "MEMORY.md"), "Fallback settings engine index.");
  write(input.claudeSettingsPath, JSON.stringify({ autoMemoryDirectory: custom }));
  await learnedRulesForLaunchProfile(profile, input);
  expect(memoryDeliveries()[0].delivery.engineMemory[0].hash).toBe(digest("Fallback settings engine index."));
  write(path.join(input.home!, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } }));
  await learnedRulesForLaunchProfile(profile, input);
  expect(memoryDeliveries()[1].delivery.engineMemory).toEqual([]);
});

test("Claude tilde memory paths expand against engine HOME and provider launches use provider sources", async () => {
  const input = start("claude");
  const engineHome = path.join(root, `engine-home-${n}`);
  input.home = engineHome;
  const tildeRoot = path.join(engineHome, "custom-memory");
  write(path.join(engineHome, "settings.json"), JSON.stringify({ autoMemoryDirectory: "~/custom-memory" }));
  write(path.join(tildeRoot, "MEMORY.md"), "Provider native memory copy.");
  await learnedRulesForLaunchProfile(profile, input);
  expect(memoryDeliveries()[0]!.delivery.engineMemory).toEqual([{ kind: "claude-index", hash: digest("Provider native memory copy."), bytes: 28, loadedBytes: 28 }]);

  // Provider launches pass --setting-sources "". The account and project files
  // are therefore absent from Claude's effective settings and cannot suppress
  // the generated policy's native memory default or redirect its index.
  input.providerAccount = true;
  write(path.join(engineHome, "settings.json"), JSON.stringify({ autoMemoryEnabled: false, autoMemoryDirectory: path.join(root, "excluded") }));
  const project = path.join(input.cwd, ".claude");
  write(path.join(project, "settings.local.json"), JSON.stringify({ autoMemoryEnabled: false }));
  const defaultIndex = path.join(engineHome, "projects", input.cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "MEMORY.md");
  write(defaultIndex, "Provider default memory index.");
  await learnedRulesForLaunchProfile(profile, input);
  const providerExpected = { kind: "claude-index" as const, hash: digest("Provider default memory index."), bytes: 30, loadedBytes: 30 };
  expect(memoryDeliveries()[1]!.delivery.engineMemory).toEqual([providerExpected]);
});


test.each([false, true])("private copies refuse a state path inside a checkout, including a symlink: %s", async linked => {
  const checkout = path.join(root, `archive-checkout-${n}`);
  write(path.join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
  if (linked) {
    const target = path.join(checkout, "private-archive");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(process.env.LLV_STATE_DIR!, { recursive: true });
    fs.symlinkSync(target, path.join(process.env.LLV_STATE_DIR!, "role-memory"), "dir");
  } else process.env.LLV_STATE_DIR = path.join(checkout, "state");
  await expect(learnedRulesForLaunchProfile({ cleanMemory: true }, start())).rejects.toThrow("outside a checkout");
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"))).toBe(false);
});


test.each(["symlink", "hardlink"] as const)("an existing %s cannot redirect private database writes into a checkout", async kind => {
  const checkout = path.join(root, `linked-archive-checkout-${n}`);
  write(path.join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
  const target = path.join(checkout, "archive.sqlite");
  const db = new Database(target, { create: true }); db.exec("CREATE TABLE sentinel (value INTEGER)"); db.close();
  const before = fs.readFileSync(target);
  const directory = path.join(process.env.LLV_STATE_DIR!, "role-memory");
  fs.mkdirSync(directory, { recursive: true });
  if (kind === "symlink") fs.symlinkSync(target, path.join(directory, "delivery.sqlite"));
  else fs.linkSync(target, path.join(directory, "delivery.sqlite"));
  await expect(learnedRulesForLaunchProfile({ cleanMemory: true }, start())).rejects.toThrow("unlinked regular file");
  expect(fs.readFileSync(target)).toEqual(before);
});

test("an ordinary disabled Codex resume can prepare without a locked ledger", async () => {
  const prior = process.env.LLV_ROLE_MEMORY;
  await prepareDeliveryLedgerIndexes();
  const writer = new Database(path.join(process.env.LLV_STATE_DIR!, "role-memory", "delivery.sqlite"));
  try {
    writer.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
    process.env.LLV_ROLE_MEMORY = "off";
    const input = { ...start(), attempt: undefined, resume: true };
    const receipts: MemoryDeliveryReceipt[] = [];
    expect(await learnedRulesForLaunchProfile(profile, input, value => receipts.push(value))).toBeUndefined();
    expect(receipts).toHaveLength(0);
  } finally {
    writer.close();
    if (prior === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = prior;
  }
});

test.each(["codex", "claude"] as const)("%s accepts a 256 KiB learned block and refuses the next UTF-8 byte before freezing", async engine => {
  const at = "2026-10-16T00:00:00.000Z";
  const { project, roleId } = profile.learnedRules;
  const scope = "role:" + project + ":" + roleId;
  const source = { project, roleId, pipelineId: "earlier", stageId: "build", attempt: 1, fixRound: false, conversationId: "earlier" };
  const seed = (extra: number) => roleMemoryCollection(true)!.boundedPatch(400, tx => {
    const active: string[] = [];
    for (let i = 0; i < 320; i++) {
      const id = "r_" + i.toString(16).padStart(16, "0");
      active.push(id);
      const bytes = 740 + Math.floor(extra / 320) + Number(i < extra % 320);
      const prefix = String(i).padStart(3, "0");
      const rule = prefix + "語".repeat(Math.floor((bytes - 3) / 3)) + "x".repeat(bytes % 3);
      tx.put({ kind: "rule", id, rule, scope, source, state: "active", why: "Check each record.", hints: [], createdAt: at, changedAt: at });
    }
    tx.put({ kind: "scope", scope, active, revision: extra + 1, history: [] });
  });
  const size = () => Buffer.byteLength(learnedRulesSnapshot(project, roleId).block);
  seed(0);
  const extra = 262_144 - size();
  seed(extra);
  const input = start(engine);
  const block = await learnedRulesForLaunchProfile(profile, input);
  expect(Buffer.byteLength(block!)).toBe(262_144);
  expect(await learnedRulesForLaunchProfile(profile, input)).toBe(block);
  seed(extra + 1);
  expect(size()).toBe(262_145);
  const attempt = { ...input.attempt!, attempt: 3 };
  await expect(learnedRulesForLaunchProfile(profile, { ...input, attempt })).rejects.toThrow("262144");
  await expect(learnedRulesForLaunchProfile(profile, { ...input, attempt: undefined })).rejects.toThrow("262144");
  expect((await import("./roleSelection")).memorySelection(attempt)).toBeNull();
  expect(memoryDeliveries()).toHaveLength(2);
}, 20_000);
