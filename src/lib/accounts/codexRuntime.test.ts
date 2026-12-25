import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, spyOn, test } from "bun:test";

import type { CodexAccount } from "./codex";
import type { CodexAppServerClient as CodexAppServerClientType } from "./codexAppServer";
import { foreignAccountHolder } from "./accountMutation.fixture";

const RUNTIME_SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-codex-runtime-suite-"));
const PREVIOUS_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(RUNTIME_SANDBOX, "state");

const { CodexAppServerClient } = await import("./codexAppServer");
const { ManagedCodexRuntime } = await import("./codexRuntime");
const { withAccountMutationLockAsync } = await import("./accountMutation");
const { clearAccountFixture, persistedCodexLoginAttempts, seedAccountRegistry } = await import("./accountsStoreFixture");
const { accountsCollectionRevision, CODEX_ACCOUNTS_SOURCE } = await import("./accountsStore");
const { SqliteStateCollection } = await import("@/lib/state/sqliteStateStore");

function fixtureRuntime(options: ConstructorParameters<typeof ManagedCodexRuntime>[0] = {}) {
  return new ManagedCodexRuntime({ observeSignedIn: async () => {}, ...options });
}

/** The persisted attempt state for one login store, since #1870 rows in the
    `accounts` collection of the state.sqlite beside `stateFile`. */
function persistedAttemptStates(stateFile: string): string[] {
  return Object.values(persistedCodexLoginAttempts(path.dirname(stateFile))).map((attempt) => attempt.state ?? "");
}

/** Refuse the next `count` durable state writes, the way a state store that
    will not take a write behaves. */
function denyStateWrites(count: number): () => void {
  const original = SqliteStateCollection.prototype.patchSync;
  let remaining = count;
  SqliteStateCollection.prototype.patchSync = function patchSync(this: unknown, ...args: unknown[]) {
    if (remaining > 0) {
      remaining -= 1;
      throw new Error("state store unavailable");
    }
    return (original as (...rest: unknown[]) => void).apply(this, args);
  } as typeof SqliteStateCollection.prototype.patchSync;
  return () => { SqliteStateCollection.prototype.patchSync = original; };
}

afterAll(() => {
  if (PREVIOUS_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = PREVIOUS_STATE;
  fs.rmSync(RUNTIME_SANDBOX, { recursive: true, force: true });
});

class FakeChild extends EventEmitter {
  readonly stdin = { write: (line: string) => { this.onWrite(JSON.parse(line) as Record<string, unknown>); return true; }, end: () => undefined };
  readonly stdout = { on: (_event: string, listener: (chunk: string) => void) => this.on("stdout", listener) };
  readonly stderr = { on: (_event: string, listener: (chunk: string) => void) => this.on("stderr", listener) };
  readonly methods: string[] = [];
  kills = 0;
  authenticated = false;
  requiresOpenaiAuth = false;
  readFailure = false;
  onWrite(message: Record<string, unknown>): void {
    if (typeof message.method === "string") this.methods.push(message.method);
    if (message.method === "initialize") this.respond(message.id as number, {});
    if (message.method === "account/login/start") this.respond(message.id as number, { type: "chatgptDeviceCode", loginId: "login-" + this.methods.length, verificationUrl: "https://auth.openai.com/device", userCode: "ABCD-1234" });
    if (message.method === "account/login/cancel") this.respond(message.id as number, { status: "canceled" });
    if (message.method === "account/read") {
      if (this.readFailure) this.emit("stdout", JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { message: "offline" } }) + "\n");
      else this.respond(message.id as number, this.authenticated ? { account: { type: "chatgpt" }, requiresOpenaiAuth: this.requiresOpenaiAuth } : { account: null, requiresOpenaiAuth: true });
    }
    if (message.method === "account/rateLimits/read") this.respond(message.id as number, { rateLimits: { primary: { usedPercent: 7, resetsAt: 99 }, secondary: { usedPercent: 31, resetsAt: 199 }, planType: "pro" } });
  }
  respond(id: number, result: unknown): void { this.emit("stdout", JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"); }
  completed(loginId: string | null, success = true): void { this.emit("stdout", JSON.stringify({ jsonrpc: "2.0", method: "account/login/completed", params: { loginId, success } }) + "\n"); }
  exit(): void { this.emit("close", 1, null); }
  kill(): boolean { this.kills += 1; return true; }
}

function account(id: string, home: string): CodexAccount {
  return { id, label: id, kind: "managed", home, sessionsDir: home + "/sessions", authPresent: false, loginPane: null, createdAt: 0 };
}

test.skipIf(process.platform === "win32")("cold quota clients initialize together and give a queued CLI switch its turn", async () => {
  const root = fs.mkdtempSync(path.join(RUNTIME_SANDBOX, "quota-launch-"));
  const binary = path.join(root, "codex");
  const target = (name: string) => path.join(root, name, "node_modules/@openai/codex/bin/codex.js");
  for (const name of ["old", "new"]) {
    fs.mkdirSync(path.dirname(target(name)), { recursive: true });
    fs.writeFileSync(target(name), name);
  }
  fs.symlinkSync(target("old"), binary);
  const next = path.join(root, "next");
  fs.symlinkSync(target("new"), next);
  const gates = new Map(["first", "second", "late"].map(id => [id, Promise.withResolvers<void>()]));
  for (const id of gates.keys()) fs.mkdirSync(path.join(root, id));
  const started = new Map<string, string>();
  const start = CodexAppServerClient.start.bind(CodexAppServerClient);
  const clients = spyOn(CodexAppServerClient, "start").mockImplementation(options => {
    const id = path.basename(options.home), child = new FakeChild();
    child.authenticated = true;
    const respond = child.onWrite.bind(child);
    child.onWrite = msg => {
      if (msg.method !== "initialize") return respond(msg);
      started.set(id, fs.realpathSync(binary));
      void gates.get(id)!.promise.then(() => {
        if (id === "second") child.exit();
        else respond(msg);
      });
    };
    return start({ ...options, launchBinary: binary, readProtocolVersion: () => "0.162.1", spawn: () => child as never });
  });
  const runtime = fixtureRuntime();
  const probe = (id: string) => runtime.probeQuota(account(id, path.join(root, id)));
  const pending: Promise<unknown>[] = [];
  const lock = path.join(root, ".delegatus-codex", "switch");
  const queue = `${lock}.write-locks`;
  const tickets = () => fs.readdirSync(queue).filter(name => name.endsWith(".json")).length;
  async function until(condition: () => boolean) {
    const deadline = Date.now() + 5_000;
    while (!condition() && Date.now() < deadline) await Bun.sleep(5);
    expect(condition()).toBe(true);
  }
  try {
    const first = probe("first");
    pending.push(first);
    await until(() => started.has("first"));
    const second = probe("second").then(() => "unexpected success", () => "failed");
    pending.push(second);
    await until(() => started.has("second") || tickets() > 1);
    expect(started.get("second")).toBe(target("old"));
    expect(tickets()).toBe(1);

    // An independent writer uses the existing on-disk protocol.
    const writer = Bun.spawn([process.execPath, "-e", `
      import fs from "node:fs";
      import { withFileTransaction } from ${JSON.stringify(path.resolve(import.meta.dir, "../state/fileTransaction.ts"))};
      await withFileTransaction(process.argv[1], "fixture switch", () => fs.renameSync(process.argv[2], process.argv[3]));
    `, lock, next, binary], { stdout: "ignore", stderr: "pipe" });
    const switched = writer.exited;
    pending.push(switched);
    await until(() => tickets() === 2);
    // The legacy queue sorts ticket names by millisecond, then process id.
    await until(() => fs.readdirSync(queue).every(name => Number(name.split("-")[0]) < Date.now()));
    const late = probe("late");
    pending.push(late);
    await until(() => tickets() === 3 || started.has("late"));
    expect(started.has("late")).toBe(false);
    gates.get("first")!.resolve();
    expect((await first).authenticated).toBe(true);
    expect(fs.realpathSync(binary)).toBe(target("old"));
    gates.get("second")!.resolve();
    expect(await second).toBe("failed");
    expect(await switched).toBe(0);
    gates.get("late")!.resolve();
    expect((await late).rateLimits.primary?.usedPercent).toBe(7);
    expect(started.get("late")).toBe(target("new"));
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await Promise.allSettled(pending);
    clients.mockRestore();
  }
}, 15_000);

test("ManagedCodexRuntime.record commits a completion behind a short foreign holder before returning", async () => {
  const dir = path.join(RUNTIME_SANDBOX, "foreign-completion");
  const stateFile = path.join(dir, "attempts.json");
  const child = new FakeChild();
  const runtime = fixtureRuntime({ stateFile, startClient: async home => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }) });
  const login = await runtime.startLogin(account("short-holder", path.join(dir, "account")));
  const holder = await foreignAccountHolder();
  try {
    holder.releaseAfter(8);
    child.completed(login.loginId);
    await Promise.resolve(); await Promise.resolve();
    expect(persistedAttemptStates(stateFile)).toContain("completed");
    expect(child.kills).toBe(1);
  } finally { await holder.close(); }
});

test("Codex provider probes wait behind account deletion mutations", async () => {
  const children: FakeChild[] = [];
  const runtime = fixtureRuntime({
    startClient: async (home) => {
      const child = new FakeChild();
      child.authenticated = true;
      children.push(child);
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    },
  });
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const acquired = new Promise<void>((resolve) => { entered = resolve; });
  const holder = withAccountMutationLockAsync(async () => { entered(); await held; });
  await acquired;

  const probe = runtime.readRateLimits(account("fenced", "/accounts/fenced"));
  await Bun.sleep(10);
  expect(children).toHaveLength(0);
  release();
  await holder;
  await expect(probe).resolves.toMatchObject({ primary: { usedPercent: 7 } });
  expect(children).toHaveLength(1);
});

test("provider probes re-resolve a waiting account after deletion wins the fence", async () => {
  const home = path.join(path.dirname(process.env.LLV_STATE_DIR!), "accounts", "codex", "stale");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  const activeRegistry = { version: 1, active: "default", accounts: [{ id: "stale", label: "Stale", kind: "managed", createdAt: 1, loginPane: null }], retired: [] };
  const retiredRegistry = { version: 1, active: "default", accounts: [], retired: [{ id: "stale", label: "Stale", retiredAt: 2 }] };
  seedAccountRegistry("codex", activeRegistry);
  let starts = 0;
  const runtime = fixtureRuntime({ startClient: async () => { starts += 1; throw new Error("must stay fenced"); } });
  const stale = account("stale", home);
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const acquired = new Promise<void>((resolve) => { entered = resolve; });
  const holder = withAccountMutationLockAsync(async () => {
    entered();
    await held;
    seedAccountRegistry("codex", retiredRegistry);
  });
  await acquired;

  const quota = runtime.probeQuota(stale).then(() => null, (error: unknown) => error);
  await Bun.sleep(10);
  expect(starts).toBe(0);
  release();
  await holder;
  expect(await quota).toBeInstanceOf(Error);
  await expect(runtime.loginSnapshot(stale)).rejects.toThrow("unknown Codex account: stale");
  expect(starts).toBe(0);
  clearAccountFixture(CODEX_ACCOUNTS_SOURCE);
  fs.rmSync(path.join(path.dirname(process.env.LLV_STATE_DIR!), "accounts"), { recursive: true, force: true });
});

test("managed login keeps one per-home child until completion and returns only challenge metadata", async () => {
  const children: FakeChild[] = [];
  const runtime = fixtureRuntime({
    startClient: async (home) => {
      const child = new FakeChild();
      children.push(child);
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    },
    now: () => 123,
  });
  const work = account("work", "/accounts/work");
  const attempt = await runtime.startLogin(work);
  expect(attempt).toEqual({ accountId: "work", loginId: "login-3", verificationUrl: "https://auth.openai.com/device", userCode: "ABCD-1234", startedAt: 123 });
  await expect(runtime.loginSnapshot(work)).resolves.toEqual({ state: "pending", attemptState: "pending", deviceAuth: { url: "https://auth.openai.com/device", code: "ABCD-1234" } });
  children[0]!.completed("login-3");
  await expect(runtime.loginSnapshot(work)).resolves.toEqual({ state: "completed", attemptState: "completed", deviceAuth: null });
  expect(children[0]!.kills).toBe(1);
});

test("login observation closes its child after releasing the account lease", async () => {
  const home = path.join(RUNTIME_SANDBOX, "close-outside-lease");
  const child = new FakeChild();
  const held: boolean[] = [];
  child.kill = () => { held.push(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "account-selection.lock"))); return true; };
  const runtime = fixtureRuntime({ startClient: async () => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }) });
  const work = account("close-outside-lease", home);
  await runtime.startLogin(work);
  child.authenticated = true;
  expect((await runtime.loginSnapshot(work)).state).toBe("authenticated");
  expect(held).toEqual([false]);
});

test("lock contention defers Codex completion persistence and still closes the client", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-contention-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(dir, "state");
  const stateFile = path.join(dir, "attempts.json");
  const child = new FakeChild();
  try {
    const runtime = fixtureRuntime({
      stateFile,
      startClient: async (home) => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }),
      now: () => 123,
    });
    const work = account("contended", path.join(dir, "account"));
    const login = await runtime.startLogin(work);
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const holder = withAccountMutationLockAsync(async () => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    });
    await ready;

    child.completed(login.loginId);
    await Promise.resolve(); await Promise.resolve();
    const killsAfterCompletion = child.kills;
    release();
    await holder;

    expect(killsAfterCompletion).toBe(1);
    let persisted: string[] = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      persisted = persistedAttemptStates(stateFile);
      if (persisted.includes("completed")) break;
      await Bun.sleep(10);
    }
    expect(persisted).toContain("completed");
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex completion write failures log with backoff and eventually persist", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-retry-"));
  const stateFile = path.join(dir, "attempts.json");
  const child = new FakeChild();
  const runtime = fixtureRuntime({
    stateFile,
    startClient: async (home) => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }),
    now: () => 123,
  });
  const work = account("retry-write", path.join(dir, "account"));
  const login = await runtime.startLogin(work);
  const originalError = console.error;
  const messages: string[] = [];
  const restoreWrites = denyStateWrites(2);
  console.error = (message?: unknown) => { messages.push(String(message)); };
  try {
    child.completed(login.loginId);
    await Promise.resolve(); await Promise.resolve();
    await Bun.sleep(25);
  } finally {
    restoreWrites();
    console.error = originalError;
  }

  expect(messages).toEqual([expect.stringContaining("Codex login outcome persistence failed")]);
  for (let attempt = 0; attempt < 30 && !persistedAttemptStates(stateFile).includes("completed"); attempt += 1) await Bun.sleep(10);
  expect(persistedAttemptStates(stateFile)).toContain("completed");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("#2166: Main, the legacy home, signs in with the same device login and can cancel it", async () => {
  const homes: string[] = [];
  const children: FakeChild[] = [];
  const runtime = fixtureRuntime({
    startClient: async (home) => {
      homes.push(home);
      const child = new FakeChild();
      children.push(child);
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    },
    now: () => 456,
  });
  const main: CodexAccount = { id: "default", label: "Main", kind: "legacy", home: "/accounts/legacy-main", sessionsDir: "/accounts/legacy-main/sessions", authPresent: false, loginPane: null, createdAt: 0 };
  /* Without an attempt of its own Main reads its credential file, as before. */
  expect(runtime.peekLogin(main)).toEqual({ state: "idle", attemptState: null, deviceAuth: null });

  const attempt = await runtime.retryLogin(main);
  expect(attempt).toMatchObject({ accountId: "default", verificationUrl: "https://auth.openai.com/device", userCode: "ABCD-1234" });
  expect(homes).toEqual(["/accounts/legacy-main"]);
  expect(runtime.peekLogin(main)).toEqual({ state: "pending", attemptState: "pending", deviceAuth: { url: "https://auth.openai.com/device", code: "ABCD-1234" } });

  await expect(runtime.cancelLogin("default")).resolves.toBe(true);
  expect(children[0]!.methods).toContain("account/login/cancel");
  expect(children[0]!.kills).toBe(1);
  expect(runtime.peekLogin(main)).toMatchObject({ state: "cancelled", deviceAuth: null });

  /* A second sign-in completes into Main's own home. */
  await runtime.retryLogin(main);
  children[1]!.completed("login-3");
  await expect(runtime.loginSnapshot(main)).resolves.toEqual({ state: "completed", attemptState: "completed", deviceAuth: null });
  /* Every child, the snapshot's own account read included, ran in Main's home. */
  expect(new Set(homes)).toEqual(new Set(["/accounts/legacy-main"]));
});

test("cancellation and independent homes never share a managed app-server child", async () => {
  const homes: string[] = [];
  const children: FakeChild[] = [];
  const runtime = fixtureRuntime({
    startClient: async (home) => {
      homes.push(home);
      const child = new FakeChild();
      children.push(child);
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    },
  });
  const first = account("first", "/accounts/first");
  const second = account("second", "/accounts/second");
  await runtime.startLogin(first);
  await runtime.startLogin(second);
  await expect(runtime.cancelLogin("first")).resolves.toBe(true);
  expect(homes).toEqual(["/accounts/first", "/accounts/second"]);
  expect(children[0]!.methods).toContain("account/login/cancel");
  expect(children[0]!.kills).toBe(1);
  expect(children[1]!.kills).toBe(0);
});

test("cancellation waits for an in-flight client startup to be reaped", async () => {
  let release!: (client: CodexAppServerClientType) => void;
  const starting = new Promise<CodexAppServerClientType>((resolve) => { release = resolve; });
  const child = new FakeChild();
  const runtime = fixtureRuntime({ startClient: () => starting });
  const work = account("starting", "/accounts/starting");
  const launch = runtime.startLogin(work).catch(() => null);
  let cancelled = false;
  const cancel = runtime.cancelLogin(work.id).then((value) => { cancelled = value; });

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(cancelled).toBe(false);
  release(await CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home: work.home, spawn: () => child as never }));
  await cancel;
  await launch;
  expect(cancelled).toBe(true);
  expect(child.kills).toBeGreaterThan(0);
});

test("child death, false completion, and account-read failure become recoverable states", async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-state-")), "attempts.json");
  const children: FakeChild[] = [];
  let nextReadFails = false;
  const runtime = fixtureRuntime({
    stateFile,
    startClient: async (home) => {
      const child = new FakeChild();
      child.readFailure = nextReadFails;
      nextReadFails = false;
      children.push(child);
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    },
  });
  const work = account("work", "/accounts/work");
  await runtime.startLogin(work);
  children[0]!.exit();
  expect(runtime.peekLogin(work)).toMatchObject({ reason: "child-died" });
  expect(fixtureRuntime({ stateFile }).peekLogin(work)).toMatchObject({ reason: "child-died" });
  await expect(runtime.loginSnapshot(work)).resolves.toEqual({ state: "failed", attemptState: "failed", deviceAuth: null });

  await runtime.retryLogin(work);
  children[2]!.completed("login-3", false);
  expect(runtime.peekLogin(work)).toMatchObject({ reason: "login-unsuccessful" });
  await expect(runtime.loginSnapshot(work)).resolves.toEqual({ state: "failed", attemptState: "failed", deviceAuth: null });

  await runtime.retryLogin(work);
  children[4]!.completed("login-3");
  await Promise.resolve(); await Promise.resolve();
  // The completion closes its child. The replacement account/read failure must
  // remain explicitly recoverable instead of claiming file-based auth.
  nextReadFails = true;
  await expect(runtime.loginSnapshot(work)).resolves.toEqual({ state: "stale", attemptState: "stale", deviceAuth: null });
});

test("observing a finished, authenticated login again writes nothing and leaves the accounts revision alone", async () => {
  const children: FakeChild[] = [];
  const runtime = fixtureRuntime({
    startClient: async (home) => {
      const child = new FakeChild();
      child.authenticated = true;
      children.push(child);
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    },
  });
  const finished = account("finished", "/accounts/finished");
  await runtime.startLogin(finished);
  expect(runtime.loginUnsettled(finished)).toBe(true);
  // The first observation is the real transition: pending settles as completed.
  await expect(runtime.loginSnapshot(finished)).resolves.toEqual({ state: "authenticated", attemptState: "completed", deviceAuth: null });
  expect(runtime.loginUnsettled(finished)).toBe(false);

  const settled = accountsCollectionRevision();
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await expect(runtime.loginSnapshot(finished)).resolves.toEqual({ state: "authenticated", attemptState: "completed", deviceAuth: null });
    expect(accountsCollectionRevision()).toBe(settled);
  }
  // Each of those observations did read the account; only the write is gone.
  expect(children).toHaveLength(4);
});

test("a login whose account read keeps failing is recorded stale once", async () => {
  let readFails = false;
  const runtime = fixtureRuntime({
    startClient: async (home) => {
      const child = new FakeChild();
      child.readFailure = readFails;
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    },
  });
  const offline = account("offline", "/accounts/offline");
  await runtime.startLogin(offline);
  await runtime.cancelLogin("offline");
  readFails = true;
  await expect(runtime.loginSnapshot(offline)).resolves.toEqual({ state: "stale", attemptState: "stale", deviceAuth: null });
  expect(runtime.loginUnsettled(offline)).toBe(true);

  const stale = accountsCollectionRevision();
  for (let cycle = 0; cycle < 2; cycle += 1) {
    await expect(runtime.loginSnapshot(offline)).resolves.toEqual({ state: "stale", attemptState: "stale", deviceAuth: null });
    expect(accountsCollectionRevision()).toBe(stale);
  }
});

test("restart reconstruction marks a pending child stale and retry owns a fresh generation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-restart-"));
  const stateFile = path.join(dir, "attempts.json");
  const firstChildren: FakeChild[] = [];
  const work = account("work", path.join(dir, "home"));
  const first = fixtureRuntime({ stateFile, startClient: async (home) => {
    const child = new FakeChild(); firstChildren.push(child);
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } });
  await first.startLogin(work);
  const secondChildren: FakeChild[] = [];
  const second = fixtureRuntime({ stateFile, startClient: async (home) => {
    const child = new FakeChild(); secondChildren.push(child);
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } });
  await expect(second.loginSnapshot(work)).resolves.toEqual({ state: "stale", attemptState: "stale", deviceAuth: null });
  await expect(second.retryLogin(work)).resolves.toEqual(expect.objectContaining({ accountId: "work" }));
  expect(secondChildren).toHaveLength(2);
});

test("concurrent starts reserve one canonical-home supervisor before awaiting startup", async () => {
  let resolveStart: ((client: CodexAppServerClientType) => void) | null = null;
  let starts = 0;
  const child = new FakeChild();
  const runtime = fixtureRuntime({
    startClient: async () => {
      starts += 1;
      return new Promise<CodexAppServerClientType>((resolve) => { resolveStart = resolve; });
    },
  });
  const work = account("work", "/accounts/work");
  const one = runtime.startLogin(work);
  const two = runtime.startLogin(work);
  expect(starts).toBe(1);
  resolveStart!(await CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home: work.home, spawn: () => child as never }));
  const [first, second] = await Promise.all([one, two]);
  expect(first).toEqual(second);
  expect(starts).toBe(1);
});

test("account/read owns authentication independently from auth.json diagnostics", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-auth-"));
  const work = account("work", dir);
  fs.writeFileSync(path.join(dir, "auth.json"), "invalid credentials");
  const unavailable = fixtureRuntime({ startClient: async (home) => {
    const child = new FakeChild();
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } });
  await expect(unavailable.loginSnapshot(work)).resolves.toEqual({ state: "idle", attemptState: null, deviceAuth: null });
  const valid = fixtureRuntime({ startClient: async (home) => {
    const child = new FakeChild(); child.authenticated = true;
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } });
  const missingFile = { ...work, authPresent: false };
  await expect(valid.loginSnapshot(missingFile)).resolves.toEqual({ state: "authenticated", attemptState: "completed", deviceAuth: null });
});

test("batched Codex login projection reads durable state once", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-runtime-batch-"));
  const stateFile = path.join(dir, "attempts.json");
  const runtime = fixtureRuntime({ stateFile });
  /* Since #1870 the durable read is a collection snapshot rather than a file
     read, so the projection is measured the way it matters: the number of
     durable reads does not grow with the batch. */
  const original = SqliteStateCollection.prototype.snapshot;
  const reads = (accounts: number): number => {
    let count = 0;
    SqliteStateCollection.prototype.snapshot = function snapshot(this: never, ...args: never[]) {
      count += 1;
      return (original as (...rest: never[]) => never[]).apply(this, args);
    } as typeof SqliteStateCollection.prototype.snapshot;
    try {
      const names = Array.from({ length: accounts }, (_value, index) => `account-${index}`);
      const snapshots = runtime.peekLogins(names.map((name) => account(name, path.join(dir, name))));
      expect([...snapshots.keys()]).toEqual(names);
      return count;
    } finally {
      SqliteStateCollection.prototype.snapshot = original;
    }
  };
  try {
    expect(reads(6)).toBe(reads(2));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy Main and managed homes use the read-only account-plus-limits probe", async () => {
  const children: FakeChild[] = [];
  const runtime = fixtureRuntime({ startClient: async (home) => {
    const child = new FakeChild();
    child.authenticated = true;
    child.requiresOpenaiAuth = true;
    children.push(child);
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } });
  const main: CodexAccount = { id: "default", label: "Main", kind: "legacy", home: "/accounts/main", sessionsDir: "/accounts/main/sessions", authPresent: true, loginPane: null, createdAt: 0 };
  const managed = account("managed", "/accounts/managed");

  await expect(runtime.probeQuota(main)).resolves.toMatchObject({ authenticated: true, rateLimits: { primary: { usedPercent: 7 } } });
  await expect(runtime.probeQuota(managed)).resolves.toMatchObject({ authenticated: true, rateLimits: { secondary: { usedPercent: 31 } } });

  for (const child of children) {
    expect(child.methods).toEqual(["initialize", "initialized", "account/read", "account/rateLimits/read"]);
    expect(child.methods).not.toContain("account/rateLimitResetCredit/consume");
    expect(child.methods).not.toContain("account/login/start");
    expect(child.methods).not.toContain("account/login/cancel");
  }
});

/* Issue #1373: the redemption sequence on one app-server client. The child is
   scripted per read so the window and the credit count move across the calls. */
class RedeemChild extends FakeChild {
  reads = 0;
  consumeOutcome: string = "reset";
  available: number | null = 1;
  override onWrite(message: Record<string, unknown>): void {
    if (message.method === "account/rateLimits/read") {
      this.methods.push(message.method);
      this.reads += 1;
      const redeemed = this.reads > 1 && this.consumeOutcome === "reset";
      this.respond(message.id as number, {
        rateLimits: { primary: { usedPercent: redeemed ? 0 : 100, windowDurationMins: 10_080, resetsAt: redeemed ? 1_788_900_000 : 1_788_768_514 }, secondary: null, planType: "pro" },
        ...(this.available === null ? {} : { rateLimitResetCredits: { availableCount: redeemed ? this.available - 1 : this.available, credits: null } }),
      });
      return;
    }
    if (message.method === "account/rateLimitResetCredit/consume") {
      this.methods.push(message.method);
      this.respond(message.id as number, { outcome: this.consumeOutcome });
      return;
    }
    super.onWrite(message);
  }
}

test("a quota probe carries the reset-credit summary beside the limits (#1373)", async () => {
  const child = new RedeemChild();
  child.authenticated = true;
  const runtime = fixtureRuntime({ startClient: async (home) => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }) });
  const probe = await runtime.probeQuota(account("credited", "/accounts/credited"));
  expect(probe.resetCredits).toEqual({ availableCount: 1, credits: null });
  expect(probe.rateLimits.primary).toMatchObject({ usedPercent: 100 });
  expect(child.methods).not.toContain("account/rateLimitResetCredit/consume");
});

test("redeeming a reset credit reads, consumes once with the caller's key, and re-reads on one client (#1373)", async () => {
  const children: RedeemChild[] = [];
  const runtime = fixtureRuntime({ startClient: async (home) => {
    const child = new RedeemChild();
    child.authenticated = true;
    children.push(child);
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } });
  const redemption = await runtime.redeemResetCredit(account("credited", "/accounts/credited"), "attempt-one");
  expect(redemption.outcome).toBe("reset");
  expect(redemption.refusedLocally).toBeFalse();
  expect(redemption.before.rateLimits.primary).toMatchObject({ usedPercent: 100, resetsAt: 1_788_768_514 });
  expect(redemption.after!.rateLimits.primary).toMatchObject({ usedPercent: 0, resetsAt: 1_788_900_000 });
  expect(redemption.after!.resetCredits).toEqual({ availableCount: 0, credits: null });
  expect(children).toHaveLength(1);
  expect(children[0]!.methods).toEqual([
    "initialize", "initialized",
    "account/read", "account/rateLimits/read",
    "account/rateLimitResetCredit/consume",
    "account/read", "account/rateLimits/read",
  ]);
});

test("a pre-read that shows no credit refuses locally and sends no consume (#1373)", async () => {
  const child = new RedeemChild();
  child.authenticated = true;
  child.available = 0;
  const runtime = fixtureRuntime({ startClient: async (home) => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }) });
  const redemption = await runtime.redeemResetCredit(account("spent", "/accounts/spent"), "attempt-two");
  expect(redemption).toMatchObject({ outcome: "noCredit", refusedLocally: true });
  expect(redemption.after).toBe(redemption.before);
  expect(child.methods).not.toContain("account/rateLimitResetCredit/consume");
});

test("an unknown credit count is not a refusal: the backend answers, and its answer is kept (#1373)", async () => {
  const child = new RedeemChild();
  child.authenticated = true;
  child.available = null;
  child.consumeOutcome = "noCredit";
  const runtime = fixtureRuntime({ startClient: async (home) => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }) });
  const redemption = await runtime.redeemResetCredit(account("unknown-count", "/accounts/unknown-count"), "attempt-three");
  expect(redemption).toMatchObject({ outcome: "noCredit", refusedLocally: false });
  expect(child.methods.filter((method) => method === "account/rateLimitResetCredit/consume")).toHaveLength(1);
});


test("a login observation cannot settle credentials replaced during the read", async () => {
  const home = path.join(RUNTIME_SANDBOX, "login-read-race");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "auth.json"), "before");
  const child = new FakeChild(); child.authenticated = true;
  const runtime = fixtureRuntime({ stateFile: path.join(home, "attempts.json"), startClient: async () => {
    fs.writeFileSync(path.join(home, "auth.json"), "after-reauthentication");
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } });
  expect(await runtime.loginSnapshot(account("login-read", home))).toMatchObject({ state: "idle" });
  expect(persistedAttemptStates(path.join(home, "attempts.json"))).toEqual([]);
});

for (const phase of ["before-consume", "after-consume"] as const) {
  test(`credit redemption keeps no stale observation ${phase}`, async () => {
    const home = path.join(RUNTIME_SANDBOX, `credit-race-${phase}`);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "auth.json"), "before");
    const child = new RedeemChild(); child.authenticated = true;
    const onWrite = child.onWrite.bind(child);
    child.onWrite = (message) => {
      if (phase === "after-consume" && message.method === "account/rateLimitResetCredit/consume") {
        fs.writeFileSync(path.join(home, "auth.json"), "after-reauthentication");
      }
      onWrite(message);
    };
    const runtime = fixtureRuntime({ startClient: async () => {
      if (phase === "before-consume") fs.writeFileSync(path.join(home, "auth.json"), "after-reauthentication");
      return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
    } });
    const redeemed = runtime.redeemResetCredit(account("credit-race", home), "preserved-attempt-key");
    // Once the provider answered, only the reading after it is lost, never the answer.
    if (phase === "before-consume") await expect(redeemed).rejects.toThrow("account changed during credit redemption");
    else expect(await redeemed).toMatchObject({ outcome: "reset", after: null });
    expect(child.methods.filter((method) => method === "account/rateLimitResetCredit/consume")).toHaveLength(phase === "before-consume" ? 0 : 1);
  });
}


test("Codex completion keeps login pending until its fresh observation lands", async () => {
  const dir = path.join(RUNTIME_SANDBOX, "completion-observation");
  const child = new FakeChild();
  let release!: () => void;
  const observed: string[] = [];
  const runtime = new ManagedCodexRuntime({
    stateFile: path.join(dir, "attempts.json"),
    startClient: async (home) => CodexAppServerClient.start({ launchBinary: "/fixture/codex", home, readProtocolVersion: () => "0.162.1", spawn: () => child as never }),
    observeSignedIn: async (id: string) => { observed.push(id); await new Promise<void>((resolve) => { release = resolve; }); },
  });
  const candidate = account("one", path.join(dir, "account"));
  const login = await runtime.startLogin(candidate);
  child.authenticated = true;
  child.completed(login.loginId);
  try {
    expect(observed).toEqual(["one"]);
    expect(persistedAttemptStates(path.join(dir, "attempts.json"))).toEqual(["pending"]);
    expect((await runtime.loginSnapshot(candidate)).state).toBe("pending");
    expect(child.kills).toBe(0);
  } finally { release?.(); }
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(persistedAttemptStates(path.join(dir, "attempts.json"))).toEqual(["completed"]);
  expect(child.kills).toBe(1);
});


for (const outcome of ["failed", "cancelled", "replaced", "probe-refused"] as const) {
  test(`Codex completion observation respects ${outcome}`, async () => {
    const dir = path.join(RUNTIME_SANDBOX, `observation-${outcome}`);
    const children: FakeChild[] = [];
    let release!: () => void;
    let calls = 0;
    const stateFile = path.join(dir, "attempts.json");
    const runtime = new ManagedCodexRuntime({ stateFile,
      startClient: async (home) => { const child = new FakeChild(); children.push(child); return CodexAppServerClient.start({ launchBinary: "/fixture/codex", home, readProtocolVersion: () => "0.162.1", spawn: () => child as never }); },
      observeSignedIn: async () => { calls += 1; if (outcome === "probe-refused") throw new Error("fixture refusal"); await new Promise<void>((resolve) => { release = resolve; }); },
    });
    const candidate = account("one", path.join(dir, "account"));
    const login = await runtime.startLogin(candidate);
    children[0]!.completed(login.loginId, outcome !== "failed");
    if (outcome === "cancelled") await runtime.cancelLogin("one");
    if (outcome === "replaced") await runtime.retryLogin(candidate);
    release?.();
    for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
    expect(calls).toBe(outcome === "failed" ? 0 : 1);
    expect(persistedAttemptStates(stateFile)).toEqual([outcome === "replaced" ? "pending" : outcome === "probe-refused" ? "completed" : outcome]);
    if (outcome === "replaced") await runtime.cancelLogin("one");
  });
}
