import { deliverUsageLimits } from "@/lib/monitor/usageLimit";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { migrationDeliveryFixture } from "@/test-helpers/migrationDelivery";
import { agentRegistry } from "@/lib/agent/registry";
import { enforceAccountCreditGuard } from "./accountCreditGuard";
import { registerPipelineTick } from "@/lib/pipelines/controllerSignal";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";
import { accountGuardObligationStore, interruptionObligationDirectory, interruptionObligationStore } from "./interruptionObligations";

const restorePipelineTick = registerPipelineTick(async () => {});
afterAll(restorePipelineTick);

afterEach(async () => {
  await bindStructuredDeliveryQueue([], { client: null });
});

function observe(registry: ReturnType<typeof agentRegistry>, accountId: string, usedPercent: number) {
  registry.recordQuotaObservation({ engine: "codex", accountId, authenticated: true,
    authCheckedAt: new Date().toISOString(), observedAt: new Date().toISOString(), bootId: "fixture",
    provenance: { source: "live", reason: null, staleSince: null },
    limits: { session: null, weekly: { usedPercent, resetsAt: null }, plan: "pro", capturedAt: Date.now() / 1000,
      credits: { hasCredits: true, balance: "10", unlimited: false } } });
}

test.each(["reconciliation", "record", "update"] as const)("guard %s yields while another process owns the obligation journal lock", async operation => {
  const f = migrationDeliveryFixture();
  const cuts = accountGuardObligationStore(interruptionObligationDirectory(f.registry.filename));
  const input = { conversationId: f.conversation.id, engine: "codex" as const, hostKey: `codex:${f.key.sessionId}`,
    path: f.conversation.generations[0]!.path, owner: null, claimEpoch: 1, turnRef: "contended-cut",
    boundary: "paid-credit-guard", reason: "account-guard" as const, checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null };
  const existing = operation === "update" ? await cuts.record(input) : null;
  await cuts.list();
  const pendingFile = `${interruptionObligationDirectory(f.registry.filename)}.pending.jsonl`;
  const child = spawn(process.execPath, ["-e", `
    import { withFileTransaction } from ${JSON.stringify(path.resolve("src/lib/state/fileTransaction.ts"))};
    await withFileTransaction(process.argv[1], "fixture busy", async () => {
      console.log("locked"); await Bun.sleep(700);
    });
  `, pendingFile], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise(resolve => child.once("exit", resolve));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once("data", () => resolve()); child.once("error", reject);
      child.once("exit", () => reject(new Error("lock holder exited before readiness")));
    });
    let fired = false;
    timer = setTimeout(() => { fired = true; }, 20);
    const started = performance.now();
    if (operation === "record") {
      const created = await cuts.record(input);
      expect(created.created).toBe(true);
      expect((await cuts.record(input)).created).toBe(false);
      const persisted = JSON.parse(fs.readFileSync(path.join(interruptionObligationDirectory(f.registry.filename), `${created.obligation.id}.json`), "utf8"));
      expect(persisted).toMatchObject({ id: created.obligation.id, state: "owed" });
    } else if (operation === "update") {
      await cuts.update(existing!.obligation.id, { state: "submitted", operationId: "same-continuation" });
      expect(await accountGuardObligationStore(interruptionObligationDirectory(f.registry.filename)).list())
        .toMatchObject([{ id: existing!.obligation.id, state: "submitted", operationId: "same-continuation" }]);
    } else await enforceAccountCreditGuard(f.registry, [], async () => true, async () => false);
    console.info(`[credit guard] contended ${operation} pass ${(performance.now() - started).toFixed(1)} ms, timer progressed: ${fired}`);
    expect(fired).toBe(true);
    await exited;
    expect(child.exitCode).toBe(0);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill();
    await exited;
    await f.cleanup();
  }
});

test("unchanged guard polls read no settled interruption history", async () => {
  const f = migrationDeliveryFixture();
  const directory = interruptionObligationDirectory(f.registry.filename);
  const store = interruptionObligationStore(directory);
  const settled = store.record({ conversationId: f.conversation.id, engine: "codex", hostKey: "codex:history",
    path: f.conversation.generations[0]!.path, owner: null, claimEpoch: null, turnRef: "history", boundary: "restart",
    reason: "viewer-restart", checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null,
    answeredBy: "already continued" }).obligation;
  const poll = () => enforceAccountCreditGuard(f.registry, [], async () => true, async () => false);
  try {
    // Finish the one-time upgrade backfill before measuring steady polls.
    await poll();
    for (let count = 0; count < 2_000; count++) fs.writeFileSync(path.join(directory, `${settled.id}-${count}.json`), JSON.stringify(settled));
    let reads = 0;
    const read = fs.readFileSync;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((filename: unknown, ...args: unknown[]) => {
      if (String(filename).startsWith(directory + path.sep)) reads++;
      return Reflect.apply(read, fs, [filename, ...args]);
    }) as typeof read);
    try {
      const times: number[] = [];
      for (let pass = 0; pass < 3; pass++) {
        const started = performance.now(); await poll(); times.push(performance.now() - started);
      }
      console.info(`[credit guard] 2,001 settled records, reads ${reads}, passes ms ${times.map(ms => ms.toFixed(1)).join(", ")}`);
      expect(reads).toBe(0);
    } finally { spy.mockRestore(); }
  } finally { await f.cleanup(); }
});


test("the guard persists one cut before attempting to stop its source host", async () => {
  const f = migrationDeliveryFixture();
  const directory = interruptionObligationDirectory(f.registry.filename);
  observe(f.registry, "account-a", 99);
  const health = f.host.health.bind(f.host);
  f.host.health = async () => ({ ...await health(), status: "active", activeTurnRef: "guarded-turn" });
  const keys: string[] = [];
  const stop = async () => {
    const records = fs.readdirSync(directory).filter(name => name.endsWith(".json"));
    expect(records).toHaveLength(1);
    const cut = JSON.parse(fs.readFileSync(path.join(directory, records[0]!), "utf8"));
    expect(cut).toMatchObject({ reason: "account-guard", state: "owed", turnRef: "guarded-turn" });
    keys.push(cut.id);
    // Refusal must retain the durable cut and prevent any continuation.
    return false;
  };
  try {
    for (let pass = 0; pass < 2; pass++) await expect(enforceAccountCreditGuard(f.registry, [{ key: f.key, host: f.host }], stop,
      async () => { throw new Error("failed termination cannot recover"); }))
      .rejects.toThrow("termination remains pending");
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  } finally { await f.cleanup(); }
});


test("guard recovery advances past a page of unreadable receipts to reach healthy work", async () => {
  const f = migrationDeliveryFixture();
  const directory = interruptionObligationDirectory(f.registry.filename);
  const cuts = accountGuardObligationStore(directory);
  try {
    const cut = (await cuts.record({ conversationId: f.conversation.id, engine: "codex", hostKey: `codex:${f.key.sessionId}`,
      path: f.conversation.generations[0]!.path, owner: null, claimEpoch: 1, turnRef: "healthy-cut",
      boundary: "paid-credit-guard", reason: "account-guard", checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null })).obligation;
    for (let count = 0; count < 65; count++) {
      const id = `interruption-continuation-${count.toString(16).padStart(32, "0")}`;
      expect(id < cut.id).toBe(true);
      fs.writeFileSync(path.join(directory, `${id}.json`), "{}");
      fs.writeFileSync(path.join(`${directory}.account-guard-pending`, `${id}.json`), JSON.stringify({ id }));
    }
    let visited = 0;
    for (let pass = 0; pass < 3; pass++) await enforceAccountCreditGuard(f.registry, [], async () => true,
      async () => { visited++; return true; });
    expect(visited).toBe(1);
    const persisted = JSON.parse(fs.readFileSync(path.join(directory, `${cut.id}.json`), "utf8"));
    expect(persisted).toMatchObject({ state: "discharged", resolution: "operator stopped the conversation after the guard" });
  } finally { await f.cleanup(); }
});


test("a guarded stop discharges every older owed cut in bounded pages before its first effect", async () => {
  const f = migrationDeliveryFixture();
  const directory = interruptionObligationDirectory(f.registry.filename);
  const store = accountGuardObligationStore(directory);
  observe(f.registry, "account-a", 99);
  const health = f.host.health.bind(f.host);
  f.host.health = async () => ({ ...await health(), status: "active", activeTurnRef: "current-guard-turn" });
  const older: string[] = [];
  const base = { conversationId: f.conversation.id, engine: "codex" as const, hostKey: `codex:${f.key.sessionId}`,
    path: f.conversation.generations[0]!.path, owner: null, claimEpoch: 1, boundary: "paid-credit-guard",
    reason: "account-guard" as const, checkpoint: { lastEventKind: null, lastEventAt: null }, seat: null };
  try {
    for (let n = 0; n < 130; n++) older.push((await store.record({ ...base, turnRef: `older-${n}` })).obligation.id);
    const submitted = (await store.record({ ...base, turnRef: "submitted-turn" })).obligation;
    await store.update(submitted.id, { state: "submitted", operationId: "existing-continuation" });
    let loopTurns = 0;
    let progress = setImmediate(function advance() { loopTurns++; progress = setImmediate(advance); });
    const atStop: { older: string[]; submitted: unknown; loopTurns: number }[] = [];
    let continuations = 0;
    let failure: unknown;
    try {
      await enforceAccountCreditGuard(f.registry, [{ key: f.key, host: f.host }], async () => {
        atStop.push({
          older: older.map(id => JSON.parse(fs.readFileSync(path.join(directory, `${id}.json`), "utf8")).state),
          submitted: JSON.parse(fs.readFileSync(path.join(directory, `${submitted.id}.json`), "utf8")),
          loopTurns,
        });
        return false;
      }, async () => { continuations++; return false; })
        .catch(error => { failure = error; });
    } finally { clearImmediate(progress); }
    expect(atStop).toHaveLength(1);
    expect(atStop[0]!.older).toEqual(older.map(() => "discharged"));
    expect(atStop[0]!.submitted).toMatchObject({ state: "submitted", operationId: "existing-continuation" });
    // The independent check-phase barrier advances between cleanup pages,
    // regardless of how quickly the filesystem completes each write.
    expect(atStop[0]!.loopTurns).toBeGreaterThan(1);
    expect(continuations).toBe(0);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors.map(error => error.message))
      .toEqual(["paid-credit guard could not confirm host termination"]);
  } finally { await f.cleanup(); }
});

test("a spent subscription stops its active turn and reports once even after a reset", async () => {
  const f = migrationDeliveryFixture();
  const at = Date.parse("2026-12-15T10:00:00Z");
  const clock = spyOn(Date, "now").mockReturnValue(at);
  try {
    const sample = (accountId: string, usedPercent: number) => f.registry.recordQuotaObservation({
      engine: "codex", accountId, authenticated: true, authCheckedAt: new Date(at).toISOString(),
      observedAt: new Date(at).toISOString(), bootId: "fixture", provenance: { source: "live", reason: null, staleSince: null },
      limits: { session: null, weekly: { usedPercent, resetsAt: at / 1000 + 60 }, plan: "pro", capturedAt: at / 1000 },
    });
    sample("account-a", 100);
    sample("account-b", 10);
    const health = f.host.health.bind(f.host);
    f.host.health = async () => ({ ...await health(), status: "active", activeTurnRef: "limited-turn" });
    const notices: string[] = [];
    let stops = 0;
    const project = conversationProjectKey(f.conversation.projectOwnership, f.conversation.generations[0]!.launchProfile)!;
    const poll = async () => {
      await enforceAccountCreditGuard(f.registry, stops ? [] : [{ key: f.key, host: f.host }], async () => {
        stops++;
        f.registry.upsert({ ...f.registry.hostEntry(f.key)!, status: "dead", structuredHost: null });
        return true;
      }, async () => false);
      await deliverUsageLimits(project, async (_key, text) => { notices.push(text); return true; });
    };
    await poll();
    await poll();
    clock.mockReturnValue(at + 120_000);
    sample("account-a", 1);
    await poll();
    expect(stops).toBe(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("2026-12-15T10:01:00.000Z");
    expect(f.registry.conversation(f.conversation.id)?.generations).toHaveLength(1);
    expect(f.registry.conversation(f.conversation.id)?.migration).toBeNull();
    expect(fs.existsSync(f.conversation.generations[0]!.path)).toBe(true);
  } finally { clock.mockRestore(); await f.cleanup(); }
});
