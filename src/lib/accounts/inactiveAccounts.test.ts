import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";

/* Every account, binding and sign-in below lives in this sandbox. */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-inactive-accounts-"));
const PREVIOUS_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
afterAll(() => {
  if (PREVIOUS_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = PREVIOUS_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

const { createManagedClaudeAccount, claudeInactiveAccountIds, listClaudeAccounts } = await import("./claude");
const { createManagedCodexAccount, codexInactiveAccountIds, listCodexAccounts } = await import("./codex");
const { DefaultAccountHideRefusedError, InactiveAccountChoiceError, showAccountAfterSignIn } = await import("./inactiveAccounts");
const { selectAccount, setEngineAccountInactive } = await import("./manager");
const { selectProjectAccount } = await import("./projectSelection");
const { accountProjectBindings } = await import("./projectBindings");
const { BINDINGS_SOURCE, CLAUDE_ACCOUNTS_SOURCE, CODEX_ACCOUNTS_SOURCE } = await import("./accountsStore");
const { clearAccountFixture, seedAccountSource } = await import("./accountsStoreFixture");
const { CodexAppServerClient } = await import("./codexAppServer");
const { ManagedCodexRuntime } = await import("./codexRuntime");

const PROJECT = "project-atlas";
const AT = "2026-12-18T10:00:00.000Z";
type Routing = Parameters<typeof setEngineAccountInactive>[3];
const routedTo = (accountId: string | null) => ({ engineRouting: () => ({ activeAccountId: accountId }) }) as unknown as Routing;

beforeEach(() => {
  clearAccountFixture(CLAUDE_ACCOUNTS_SOURCE);
  clearAccountFixture(CODEX_ACCOUNTS_SOURCE);
  clearAccountFixture(BINDINGS_SOURCE);
  fs.rmSync(path.join(SANDBOX, "accounts"), { recursive: true, force: true });
});

function seedBindings(engine: "claude" | "codex", accountId: string) {
  const bindings = [{ engine, accountId, project: PROJECT, createdAt: AT, fallback: false }];
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings });
  return bindings;
}

/** A fresh process reads the durable record, the way the Viewer does after a restart or a deploy. */
function inactiveInFreshProcess(engine: "claude" | "codex"): string[] {
  const store = path.join(import.meta.dir, "accountsStore.ts");
  const script = `const { readInactiveAccountIds } = await import(${JSON.stringify(store)}); console.log(JSON.stringify([...readInactiveAccountIds(${JSON.stringify(engine)})]));`;
  const child = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, LLV_STATE_DIR: process.env.LLV_STATE_DIR }, cwd: path.join(import.meta.dir, "..", "..", "..") });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!) as string[];
}

test.each(["claude", "codex"] as const)("a hidden %s account stays hidden across a restart and keeps its home and bindings", async engine => {
  const account = engine === "claude" ? createManagedClaudeAccount("Account B") : createManagedCodexAccount("Account B");
  const bindings = seedBindings(engine, account.id);
  await setEngineAccountInactive(engine, account.id, true, routedTo(null));

  expect([...(engine === "claude" ? claudeInactiveAccountIds() : codexInactiveAccountIds())]).toEqual([account.id]);
  expect(inactiveInFreshProcess(engine)).toEqual([account.id]);
  /* Still an account: listed, its home on disk, its bindings untouched. */
  expect((engine === "claude" ? listClaudeAccounts() : listCodexAccounts()).some(item => item.id === account.id)).toBe(true);
  expect(fs.existsSync(account.home)).toBe(true);
  expect(accountProjectBindings()).toEqual(bindings);
  /* The selection rule reads the same record when its caller passes none. */
  expect(selectProjectAccount({ project: PROJECT, engine, accounts: [{ id: account.id, authPresent: true }], observations: [], bindings, requestedId: account.id }))
    .toEqual({ kind: "inactive", accountId: account.id, allowedAccountIds: [account.id] });
  expect(selectProjectAccount({ project: PROJECT, engine, accounts: [{ id: account.id, authPresent: true }], observations: [], bindings }).kind)
    .toBe("unavailable");

  await setEngineAccountInactive(engine, account.id, false, routedTo(null));
  expect(inactiveInFreshProcess(engine)).toEqual([]);
  expect(accountProjectBindings()).toEqual(bindings);
});

test.each(["claude", "codex"] as const)("the %s default account, routed or catalogued, cannot be hidden; an unknown one is refused", async engine => {
  const account = engine === "claude" ? createManagedClaudeAccount("Account C") : createManagedCodexAccount("Account C");
  /* Main is the catalogue's default while it is listed. */
  await expect(setEngineAccountInactive(engine, "default", true, routedTo(null))).rejects.toBeInstanceOf(DefaultAccountHideRefusedError);
  await expect(setEngineAccountInactive(engine, account.id, true, routedTo(account.id))).rejects.toBeInstanceOf(DefaultAccountHideRefusedError);
  await expect(setEngineAccountInactive(engine, "no-such-account", true, routedTo(null))).rejects.toThrow(/unknown/i);
  expect(inactiveInFreshProcess(engine)).toEqual([]);
});

test.each(["claude", "codex"] as const)("a hidden %s account cannot be made the default", async engine => {
  const account = engine === "claude" ? createManagedClaudeAccount("Account D") : createManagedCodexAccount("Account D");
  await setEngineAccountInactive(engine, account.id, true, routedTo(null));
  const routing = { engineRouting: () => ({ activeAccountId: null }), setEngineRouting: () => { throw new Error("routing must not move"); } };
  await expect(selectAccount(engine, account.id, routing as never)).rejects.toBeInstanceOf(InactiveAccountChoiceError);
});

test("a sign-in that completes shows the account again; one that was never hidden is left alone", async () => {
  const account = createManagedClaudeAccount("Account E");
  const bindings = seedBindings("claude", account.id);
  expect(await showAccountAfterSignIn("claude", account.id)).toBe(false);
  await setEngineAccountInactive("claude", account.id, true, routedTo(null));
  expect(await showAccountAfterSignIn("claude", account.id)).toBe(true);
  expect(inactiveInFreshProcess("claude")).toEqual([]);
  expect(accountProjectBindings()).toEqual(bindings);
});

class FakeChild extends EventEmitter {
  readonly stdin = { write: (line: string) => { this.onWrite(JSON.parse(line) as Record<string, unknown>); return true; }, end: () => undefined };
  readonly stdout = { on: (_event: string, listener: (chunk: string) => void) => this.on("stdout", listener) };
  readonly stderr = { on: (_event: string, listener: (chunk: string) => void) => this.on("stderr", listener) };
  authenticated = false;
  kill() { return true; }
  onWrite(message: Record<string, unknown>): void {
    if (message.method === "initialize") this.respond(message.id as number, {});
    if (message.method === "account/login/cancel") this.respond(message.id as number, { status: "canceled" });
    if (message.method === "account/read") this.respond(message.id as number, this.authenticated ? { account: { type: "chatgpt" }, requiresOpenaiAuth: false } : { account: null, requiresOpenaiAuth: true });
    if (message.method === "account/rateLimits/read") this.respond(message.id as number, { rateLimits: { primary: { usedPercent: 7, resetsAt: 99 }, secondary: { usedPercent: 31, resetsAt: 199 }, planType: "pro" } });
    if (message.method === "account/login/start") this.respond(message.id as number, { type: "chatgptDeviceCode", loginId: "login-hidden", verificationUrl: "https://auth.openai.com/device", userCode: "ABCD-1234" });
  }
  respond(id: number, result: unknown): void { this.emit("stdout", JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"); }
  completed(success: boolean): void { this.authenticated = success; this.emit("stdout", JSON.stringify({ jsonrpc: "2.0", method: "account/login/completed", params: { loginId: "login-hidden", success } }) + "\n"); }
}

test.each([true, false])("a Codex device sign-in from the inactive group (success %p) shows the account only when it succeeds", async success => {
  const account = createManagedCodexAccount("Account F");
  const bindings = seedBindings("codex", account.id);
  await setEngineAccountInactive("codex", account.id, true, routedTo(null));
  const child = new FakeChild();
  const runtime = new ManagedCodexRuntime({
    observeSignedIn: async () => {},
    stateFile: path.join(SANDBOX, `attempts-${success}.json`),
    startClient: async home => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never }),
  });
  await runtime.startLogin(account);
  child.completed(success);
  const want = success ? "completed" : "failed";
  for (let i = 0; i < 100 && (await runtime.loginSnapshot(account)).attemptState !== want; i++) await Bun.sleep(10);
  expect((await runtime.loginSnapshot(account)).attemptState).toBe(want);
  expect(inactiveInFreshProcess("codex")).toEqual(success ? [] : [account.id]);
  expect(accountProjectBindings()).toEqual(bindings);
});
