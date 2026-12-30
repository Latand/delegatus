import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { claudeSignIn } from "@/lib/accounts/claudeSignIn.fixture";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-accounts-route-test-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
const OLD_HOME = process.env.LLV_CODEX_HOME;
const OLD_CLAUDE_HOME = process.env.LLV_CLAUDE_HOME;

process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");
process.env.LLV_CODEX_HOME = path.join(SANDBOX, "legacy");
process.env.LLV_CLAUDE_HOME = path.join(SANDBOX, "legacy-claude");

const { GET } = await import("./route");
const { BINDINGS_SOURCE, CODEX_ACCOUNTS_SOURCE, resetAccountCollectionsForTests } = await import("@/lib/accounts/accountsStore");
const { persistedAccountRegistry, persistedAccountSource, seedAccountRegistry, seedAccountSource } = await import("@/lib/accounts/accountsStoreFixture");
const { POST } = await import("./codex/active/route");
const { POST: setClaudeActive } = await import("./claude/active/route");
const { POST: createClaude } = await import("./claude/route");
const { updateMigrationAction } = await import("../account-migrations/[intentId]/action");
const { activeClaudeAccountId, createManagedClaudeAccount, setActiveClaudeAccount } = await import("@/lib/accounts/claude");
const { activeCodexAccountId, createManagedCodexAccount, listCodexAccounts, setActiveCodexAccount, setCodexAccountLoginPane } = await import("@/lib/accounts/codex");
const { createManagedCopilotAccount } = await import("@/lib/accounts/copilot");
const { selectAccount } = await import("@/lib/accounts/manager");
const { CodexAppServerClient } = await import("@/lib/accounts/codexAppServer");
const { ManagedCodexRuntime, setManagedCodexRuntimeForTests } = await import("@/lib/accounts/codexRuntime");
const { setClaudeLoginSupervisorForTests } = await import("@/lib/accounts/claudeLogin");
const { AgentRegistry, agentRegistry, closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { bindAccountToProject } = await import("@/lib/accounts/projectBindings");
const credentialStore = await import("@/lib/accounts/claudeCredentials");

class FakeChild extends EventEmitter {
  authenticated = false;
  readonly stdin = { write: (line: string) => { this.handle(JSON.parse(line) as Record<string, unknown>); return true; }, end: () => undefined };
  readonly stdout = { on: (_event: string, listener: (chunk: string) => void) => this.on("stdout", listener) };
  readonly stderr = { on: (_event: string, listener: (chunk: string) => void) => this.on("stderr", listener) };
  kill(): boolean { return true; }
  handle(message: Record<string, unknown>): void {
    if (typeof message.id !== "number") return;
    if (message.method === "initialize") this.respond(message.id, {});
    if (message.method === "account/read") this.respond(message.id, this.authenticated ? { account: { type: "chatgpt" }, requiresOpenaiAuth: false } : { account: null, requiresOpenaiAuth: true });
  }
  respond(id: number, result: unknown): void { this.emit("stdout", JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"); }
}

function installRuntime(authenticated: boolean): void {
  setManagedCodexRuntimeForTests(new ManagedCodexRuntime({ startClient: async (home) => {
    const child = new FakeChild();
    child.authenticated = authenticated;
    return CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", home, spawn: () => child as never });
  } }));
}

beforeEach(() => {
  /* Close the process-wide registry's SQLite store before its directory goes;
     macOS answers the next query on a removed store with SQLITE_IOERR_VNODE. */
  closeAgentRegistryForTests();
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
  resetAccountCollectionsForTests();
  installRuntime(false);
});
afterAll(() => {
  setClaudeLoginSupervisorForTests(null);
  setManagedCodexRuntimeForTests(null);
  closeAgentRegistryForTests();
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  if (OLD_HOME === undefined) delete process.env.LLV_CODEX_HOME;
  else process.env.LLV_CODEX_HOME = OLD_HOME;
  if (OLD_CLAUDE_HOME === undefined) delete process.env.LLV_CLAUDE_HOME;
  else process.env.LLV_CLAUDE_HOME = OLD_CLAUDE_HOME;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function request(id: unknown, headers: HeadersInit = { host: "127.0.0.1" }): NextRequest {
  return new NextRequest("http://127.0.0.1/api/accounts/codex/active", { method: "POST", headers, body: JSON.stringify({ id }) });
}

function activeRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://127.0.0.1/api/accounts/codex/active", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function authenticateCodex(account: { home: string }): void {
  fs.writeFileSync(path.join(account.home, "auth.json"), "{}", { mode: 0o600 });
}

function authenticateClaude(account: { home: string }, plan: string | null = "max"): void {
  fs.writeFileSync(path.join(account.home, ".credentials.json"), claudeSignIn({ subscriptionType: plan }), { mode: 0o600 });
}

for (const kind of ["legacy", "managed"] as const) {
  test("Claude " + kind + " refresh and status preserve unknown through production callers", async () => {
    const { POST: refresh } = await import("./claude/limits/route");
    const { GET: status } = await import("./claude/[id]/status/route");
    const { realClaudeLoginPorts } = await import("@/lib/accounts/claudeLogin");
    const account = createManagedClaudeAccount("Account A");
    const id = kind === "legacy" ? "default" : account.id;
    const read = spyOn(credentialStore, "readClaudeCredentials").mockReturnValue({ state: "unknown" });
    const providerStatus = spyOn(realClaudeLoginPorts, "status").mockResolvedValue({ loggedIn: true, method: "oauth", email: null, plan: "max" });
    const statusRequest = (fresh = false) => new NextRequest("http://127.0.0.1/api/accounts/claude/" + id + "/status" + (fresh ? "?fresh=1" : ""));
    try {
      const response = await refresh(new NextRequest("http://127.0.0.1/api/accounts/claude/limits", {
        method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ id }),
      }));
      expect(response.status).toBe(200);
      expect((await response.json()).account.auth.state).toBe("unknown");
      expect(providerStatus).toHaveBeenCalledTimes(1);
      const listed = await (await GET()).json();
      expect(listed.claude.accounts.find((row: { id: string }) => row.id === id).auth.state).toBe("unknown");
      expect((await (await status(statusRequest(), { params: Promise.resolve({ id }) })).json()).auth.state).toBe("unknown");
      expect(providerStatus).toHaveBeenCalledTimes(1);
      for (const loggedIn of [true, false]) {
        providerStatus.mockResolvedValue({ loggedIn, method: "oauth", email: null, plan: "max" });
        expect((await (await status(statusRequest(true), { params: Promise.resolve({ id }) })).json()).auth.state)
          .toBe(loggedIn ? "authenticated" : "signed_out");
      }
      providerStatus.mockResolvedValue({ loggedIn: false, method: null, email: null, plan: null, indeterminate: true });
      const uncertain = await (await status(statusRequest(true), { params: Promise.resolve({ id }) })).json();
      expect(uncertain.auth.state).toBe("unknown");
      expect(uncertain.auth.checkedAt).toBeNull();
      providerStatus.mockRejectedValue(new Error("status unavailable"));
      expect((await (await status(statusRequest(true), { params: Promise.resolve({ id }) })).json()).auth.state).toBe("error");
    } finally { read.mockRestore(); providerStatus.mockRestore(); }
  });

  test("Claude " + kind + " refresh preserves authoritative quota evidence over an unknown store", async () => {
    const { POST: refresh } = await import("./claude/limits/route");
    const { realClaudeLoginPorts } = await import("@/lib/accounts/claudeLogin");
    const limits = await import("@/lib/limits");
    const account = createManagedClaudeAccount("Account A");
    const id = kind === "legacy" ? "default" : account.id;
    const read = spyOn(credentialStore, "readClaudeCredentials").mockReturnValue({ state: "unknown" });
    const providerStatus = spyOn(realClaudeLoginPorts, "status").mockResolvedValue({ loggedIn: true, method: "oauth", email: null, plan: "max" });
    // The quota probe reads Claude usage through the shared snapshot (#1849).
    const providerLimits = spyOn(limits, "readClaudeAccountLimits");
    try {
      for (const authenticated of [true, false]) {
        providerLimits.mockResolvedValue({
          data: null, observedAt: null,
          provenance: { source: authenticated ? "live" : "unavailable", reason: authenticated ? null : "oauth-reauthentication-required", staleSince: null },
        });
        const response = await refresh(new NextRequest("http://127.0.0.1/api/accounts/claude/limits", {
          method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ id }),
        }));
        const expected = authenticated ? "authenticated" : "signed_out";
        expect(response.status).toBe(200);
        expect((await response.json()).account.auth.state).toBe(expected);
        const listed = await (await GET()).json();
        expect(listed.claude.accounts.find((row: { id: string }) => row.id === id).auth.state).toBe(expected);
      }
      expect(providerLimits).toHaveBeenCalledTimes(2);
    } finally { read.mockRestore(); providerStatus.mockRestore(); providerLimits.mockRestore(); }
  });
}

test("Claude store uncertainty stays unknown for legacy and managed accounts", async () => {
  const account = createManagedClaudeAccount("Store uncertainty");
  const read = spyOn(credentialStore, "readClaudeCredentials");
  try {
    for (const state of ["unknown", "absent", "unsafe"] as const) {
      read.mockReturnValue({ state });
      const body = await (await GET()).json();
      for (const id of ["default", account.id]) {
        expect(body.claude.accounts.find((item: { id: string }) => item.id === id)).toMatchObject({
          authPresent: false,
          loginState: "idle",
          auth: { state: state === "unknown" ? "unknown" : "signed_out" },
        });
      }
    }
  } finally { read.mockRestore(); }
});

test("Claude store uncertainty preserves authoritative live authentication results", async () => {
  const account = createManagedClaudeAccount("Live evidence");
  const read = spyOn(credentialStore, "readClaudeCredentials").mockReturnValue({ state: "unknown" });
  try {
    for (const authenticated of [true, false]) {
      const observedAt = new Date().toISOString();
      agentRegistry().recordQuotaEvaluation({
        engine: "claude",
        observations: [{
          engine: "claude", accountId: account.id, authenticated, authCheckedAt: observedAt,
          limits: null, provenance: { source: "live", reason: null, staleSince: null },
          observedAt, bootId: "store-route-test",
        }],
        signature: null, bootId: "store-route-test", now: observedAt, minimumGapMs: 0,
      });
      const body = await (await GET()).json();
      expect(body.claude.accounts.find((item: { id: string }) => item.id === account.id).auth.state)
        .toBe(authenticated ? "authenticated" : "signed_out");
    }
  } finally { read.mockRestore(); }
});

test("accounts GET is secret-free and leaves login reconciliation to the controller", async () => {
  const account = createManagedCodexAccount("Work");
  setCodexAccountLoginPane(account.id, { paneId: "%does-not-exist", windowName: "codex-login", startedAt: 0 });

  const response = await GET();
  const body = await response.json() as { codex: { accounts: { id: string; loginPending: boolean; loginState: string; deviceAuth: unknown }[] } };

  expect(JSON.stringify(body)).not.toContain("token");
  expect(body.codex.accounts.find((item) => item.id === account.id)?.loginPending).toBe(true);
  expect(body.codex.accounts.find((item) => item.id === account.id)).toEqual(expect.objectContaining({ loginState: "pending", deviceAuth: null }));
  expect(listCodexAccounts().find((item) => item.id === account.id)?.loginPane).not.toBeNull();
});

test("accounts GET carries Antigravity's recorded sign-in beside Claude and Codex, and never reads a model", async () => {
  const body = await (await GET()).json() as { antigravity: { cli: string; active: string; accounts: { id: string; auth: string; plan: string | null; authPresent: boolean }[] } };
  expect(["found", "missing"]).toContain(body.antigravity.cli);
  expect(body.antigravity.active).toBe("default");
  expect(body.antigravity.accounts).toHaveLength(1);
  /* Nothing recorded in this sandbox: unknown, which the setup guide does not count as connected. */
  expect(body.antigravity.accounts[0]).toMatchObject({ id: "default", auth: "unknown", plan: null, authPresent: false });
});

test.skipIf(process.platform === "win32")("accounts GET answers with the last CLI version while a new check is still running", async () => {
  const { cliReport } = await import("@/lib/accounts/engineConnection");
  const previous = { bin: process.env.LLV_ANTIGRAVITY_BIN, shims: process.env.LLV_DOCKER_NSENTER_SHIMS };
  const dir = fs.mkdtempSync(path.join(SANDBOX, "cli-"));
  const agy = path.join(dir, "agy");
  const release = path.join(dir, "release");
  const shown = async () => ((await (await GET()).json()) as { cliInstalls: { antigravity: { version: string | null } } }).cliInstalls.antigravity.version;
  let checking: Promise<unknown> | undefined;
  try {
    process.env.LLV_ANTIGRAVITY_BIN = agy;
    delete process.env.LLV_DOCKER_NSENTER_SHIMS;
    fs.writeFileSync(agy, "#!/bin/sh\necho 'agy 1.5.17'\n", { mode: 0o755 });
    await cliReport("antigravity", { fresh: true });
    expect(await shown()).toBe("1.5.17");
    fs.writeFileSync(agy, `#!/bin/sh\nwhile [ ! -e '${release}' ]; do sleep 0.02; done\necho 'agy 1.6.0'\n`, { mode: 0o755 });
    let settled = false;
    checking = cliReport("antigravity", { fresh: true }).then(() => { settled = true; });
    expect(await shown()).toBe("1.5.17");
    expect(settled).toBe(false);
    fs.writeFileSync(release, "");
    await checking;
    expect(await shown()).toBe("1.6.0");
  } finally {
    fs.writeFileSync(release, "");
    await checking;
    for (const [name, value] of [["LLV_ANTIGRAVITY_BIN", previous.bin], ["LLV_DOCKER_NSENTER_SHIMS", previous.shims]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test.skipIf(process.platform === "win32")("accounts GET reads CLI presence and path from disk, whatever an expired check said", async () => {
  const { CLI_PROBE_TTL_MS, cliDisplayPath, cliReport } = await import("@/lib/accounts/engineConnection");
  const previous = { bin: process.env.LLV_ANTIGRAVITY_BIN, shims: process.env.LLV_DOCKER_NSENTER_SHIMS };
  const dir = fs.mkdtempSync(path.join(SANDBOX, "cli-presence-"));
  const agy = path.join(dir, "agy");
  const moved = path.join(dir, "moved-agy");
  const release = path.join(dir, "release");
  const shown = async () => {
    const body = await (await GET()).json() as { antigravity: { cli: string }; cliInstalls: { antigravity: { path: string | null; version: string | null } } };
    return { cli: body.antigravity.cli, ...body.cliInstalls.antigravity };
  };
  const expiredCheck = () => cliReport("antigravity", { fresh: true, now: Date.now() - 3 * 60 * CLI_PROBE_TTL_MS });
  try {
    process.env.LLV_ANTIGRAVITY_BIN = agy;
    delete process.env.LLV_DOCKER_NSENTER_SHIMS;

    /* The command appears after a check that found none. Its version check waits
       on the release file, so an answer before that proves GET did not wait. */
    expect((await expiredCheck()).presence).toBe("missing");
    fs.writeFileSync(agy, `#!/bin/sh\nwhile [ ! -e '${release}' ]; do sleep 0.02; done\necho 'agy 1.5.17'\n`, { mode: 0o755 });
    expect(await shown()).toEqual({ cli: "found", path: cliDisplayPath(agy), version: null });
    fs.writeFileSync(release, "");
    await cliReport("antigravity");
    expect(await shown()).toEqual({ cli: "found", path: cliDisplayPath(agy), version: "1.5.17" });

    /* A command found elsewhere does not take the old one's version. */
    fs.writeFileSync(moved, "#!/bin/sh\necho 'agy 1.6.0'\n", { mode: 0o755 });
    process.env.LLV_ANTIGRAVITY_BIN = moved;
    expect(await shown()).toEqual({ cli: "found", path: cliDisplayPath(moved), version: null });

    /* The command disappears after a check that found it. */
    process.env.LLV_ANTIGRAVITY_BIN = agy;
    expect(await expiredCheck()).toMatchObject({ presence: "found", version: "1.5.17" });
    fs.rmSync(agy);
    expect(await shown()).toEqual({ cli: "missing", path: null, version: null });
  } finally {
    fs.writeFileSync(release, "");
    await cliReport("antigravity");
    for (const [name, value] of [["LLV_ANTIGRAVITY_BIN", previous.bin], ["LLV_DOCKER_NSENTER_SHIMS", previous.shims]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test("retrying failed migrations requests one immediate reconciliation cycle", async () => {
  const registry = new AgentRegistry(path.join(SANDBOX, "retry-action-registry.json"));
  const conversation = registry.ensureConversation("codex", "/retry-now.jsonl", "source");
  const intent = registry.commitMigrationIntent({
    engine: "codex",
    targetId: "target",
    origin: "manual",
    requestId: "retry-now",
    expectedRevision: registry.engineRouting("codex").revision,
    scope: "all",
  });
  const migration = registry.conversation(conversation.id)!.migration!;
  registry.transitionConversationMigration(conversation.id, migration.revision, [migration.phase], {
    phase: "failed-recoverable",
    error: "retry",
    errorCode: "provider-failed",
  });
  let ticks = 0;
  const requestTick = () => { ticks += 1; };
  const response = await updateMigrationAction(new NextRequest(`http://127.0.0.1/api/account-migrations/${intent.id}`, {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ action: "retry-failed", expectedRevision: intent.revision }),
  }), { params: Promise.resolve({ intentId: intent.id }) }, registry, requestTick);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ retried: 1 });
  expect(ticks).toBe(1);

  const stale = await updateMigrationAction(new NextRequest(`http://127.0.0.1/api/account-migrations/${intent.id}`, {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    body: JSON.stringify({ action: "retry-failed", expectedRevision: intent.revision + 1 }),
  }), { params: Promise.resolve({ intentId: intent.id }) }, registry, requestTick);
  expect(stale.status).toBe(409);
  expect(ticks).toBe(1);
});

test("Codex reports API-key mode without exposing credentials and clears it after ChatGPT sign-in", async () => {
  const account = createManagedCodexAccount("Account A");
  const file = path.join(account.home, "auth.json");
  const field = "OPENAI_API_KEY";
  const sentinel = "private fixture value";
  const read = async (document: unknown) => {
    fs.writeFileSync(file, JSON.stringify(document), { mode: 0o600 });
    const body = await (await GET()).json();
    expect(JSON.stringify(body)).not.toContain(sentinel);
    return body.codex.accounts.find((row: { id: string }) => row.id === account.id);
  };
  expect(await read({ auth_mode: "apikey", [field]: sentinel })).toMatchObject({ authPresent: true, codexApiKey: true });
  expect(await read({ [field]: sentinel })).toHaveProperty("codexApiKey", true);
  expect(await read({ auth_mode: "chatgpt", [field]: null, tokens: {} })).not.toHaveProperty("codexApiKey");
  expect(await read({ [field]: null, tokens: {} })).not.toHaveProperty("codexApiKey");
  expect(await read({ auth_mode: sentinel })).not.toHaveProperty("codexApiKey");
});

test("managed authentication projects only a durable live controller observation", async () => {
  const account = createManagedCodexAccount("Done");
  fs.writeFileSync(path.join(account.home, "auth.json"), "credential sentinel");
  setCodexAccountLoginPane(account.id, { paneId: "%does-not-matter", windowName: "codex-login", startedAt: 0 });

  const response = await GET();
  const body = await response.json() as { codex: { accounts: { id: string; loginState: string; deviceAuth: unknown }[] } };
  expect(body.codex.accounts.find((item) => item.id === account.id)).toEqual(expect.objectContaining({ loginState: "pending", deviceAuth: null }));
  const observedAt = new Date().toISOString();
  agentRegistry().recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex",
      accountId: account.id,
      authenticated: true,
      authCheckedAt: observedAt,
      limits: { session: { usedPercent: 20, resetsAt: null }, weekly: null, plan: "pro", capturedAt: Math.floor(Date.now() / 1000) },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt,
      bootId: "route-test",
    }],
    signature: null,
    bootId: "route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });
  const valid = await GET();
  const validBody = await valid.json() as { codex: { accounts: { id: string; loginState: string; deviceAuth: unknown }[] } };

  expect(validBody.codex.accounts.find((item) => item.id === account.id)).toEqual(expect.objectContaining({ loginState: "authenticated", deviceAuth: null }));
  expect(listCodexAccounts().find((item) => item.id === account.id)?.loginPane).not.toBeNull();
});

test("credential-bearing accounts project a fresh negative auth observation as signed out", async () => {
  const account = createManagedCodexAccount("Signed out");
  authenticateCodex(account);
  const observedAt = new Date().toISOString();
  agentRegistry().recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex",
      accountId: account.id,
      authenticated: false,
      authCheckedAt: observedAt,
      limits: null,
      provenance: { source: "live", reason: "unsupported-account-type", staleSince: null },
      observedAt,
      bootId: "signed-out-route-test",
    }],
    signature: null,
    bootId: "signed-out-route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });

  const body = await (await GET()).json() as {
    codex: { accounts: Array<{ id: string; authPresent: boolean; auth: { state: string } }> };
  };
  expect(body.codex.accounts.find((item) => item.id === account.id)).toEqual(expect.objectContaining({
    authPresent: true,
    auth: expect.objectContaining({ state: "signed_out" }),
  }));
});

test("credential-bearing Codex accounts project a legacy failed quota check as unknown auth", async () => {
  const account = createManagedCodexAccount("Auth error");
  authenticateCodex(account);
  const observedAt = new Date().toISOString();
  agentRegistry().recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex",
      accountId: account.id,
      authenticated: false,
      authCheckedAt: observedAt,
      limits: null,
      provenance: { source: "unavailable", reason: "quota-probe-failed", staleSince: null },
      observedAt,
      bootId: "auth-error-route-test",
    }],
    signature: null,
    bootId: "auth-error-route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });

  const body = await (await GET()).json() as {
    codex: { accounts: Array<{ id: string; authPresent: boolean; auth: { state: string } }> };
  };
  expect(body.codex.accounts.find((item) => item.id === account.id)).toEqual(expect.objectContaining({
    authPresent: true,
    auth: expect.objectContaining({ state: "unknown", checkedAt: null }),
  }));
});

test("Claude provider reauthentication projects stored credentials as signed out", async () => {
  const account = createManagedClaudeAccount("Expired Claude");
  authenticateClaude(account);
  const observedAt = new Date().toISOString();
  agentRegistry().recordQuotaEvaluation({
    engine: "claude",
    observations: [{
      engine: "claude",
      accountId: account.id,
      authenticated: true,
      authCheckedAt: observedAt,
      limits: null,
      provenance: { source: "unavailable", reason: "oauth-reauthentication-required", staleSince: null },
      observedAt,
      bootId: "claude-reauth-route-test",
    }],
    signature: null,
    bootId: "claude-reauth-route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });

  const body = await (await GET()).json() as {
    claude: { accounts: Array<{ id: string; authPresent: boolean; auth: { state: string } }> };
  };
  expect(body.claude.accounts.find((item) => item.id === account.id)).toEqual(expect.objectContaining({
    authPresent: true,
    auth: expect.objectContaining({ state: "signed_out" }),
  }));
});

test("legacy Main projects a fresh failed auth check as an error while keeping its credentials (issue #470)", async () => {
  fs.mkdirSync(process.env.LLV_CLAUDE_HOME!, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(process.env.LLV_CLAUDE_HOME!, ".credentials.json"), "{}", { mode: 0o600 });
  const observedAt = new Date().toISOString();
  agentRegistry().recordQuotaEvaluation({
    engine: "claude",
    observations: [{
      engine: "claude",
      accountId: "default",
      authenticated: false,
      authCheckedAt: observedAt,
      limits: null,
      provenance: { source: "unavailable", reason: "quota-probe-failed", staleSince: null },
      observedAt,
      bootId: "legacy-main-error-route-test",
    }],
    signature: null,
    bootId: "legacy-main-error-route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });

  const body = await (await GET()).json() as {
    claude: { accounts: Array<{ id: string; kind: string; authPresent: boolean; auth: { state: string } }> };
  };
  expect(body.claude.accounts.find((item) => item.id === "default")).toEqual(expect.objectContaining({
    kind: "legacy",
    authPresent: true,
    auth: expect.objectContaining({ state: "error" }),
  }));
});

test("future quota and auth observations remain ineligible", async () => {
  const account = createManagedCodexAccount("Future");
  setCodexAccountLoginPane(account.id, { paneId: "%future", windowName: "codex-login", startedAt: 0 });
  const observedAt = new Date(Date.now() + 60_000).toISOString();
  agentRegistry().recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex",
      accountId: account.id,
      authenticated: true,
      authCheckedAt: observedAt,
      limits: { session: { usedPercent: 1, resetsAt: null }, weekly: null, plan: "pro", capturedAt: Math.floor(Date.now() / 1000) },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt,
      bootId: "future-route-test",
    }],
    signature: null,
    bootId: "future-route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });

  const body = await (await GET()).json() as { codex: { accounts: { id: string; loginState: string; effective: unknown }[] } };
  expect(body.codex.accounts.find((item) => item.id === account.id)).toEqual(expect.objectContaining({
    loginState: "pending",
    effective: null,
  }));
});

test("GET stays readable for a partially corrupt registry and leaves its rows untouched", async () => {
  // One retained valid account carrying a stale (dead-pane) login, plus one rejected
  // record that flips the store to mutation-locked. The GET must not attempt the
  // best-effort clear, so it neither 500s nor rewrites the record.
  const mixed = {
    version: 1,
    active: "default",
    accounts: [
      { id: "work", label: "Work", kind: "managed", createdAt: 1, loginPane: { paneId: "%dead", windowName: "codex-login", startedAt: 0 } },
      { id: "../escape", label: "Escape", kind: "managed", createdAt: 2 },
    ],
  };
  seedAccountRegistry("codex", mixed);

  const response = await GET();
  expect(response.status).toBe(200);
  const body = await response.json() as { codex: { active: string; accounts: { id: string }[] } };
  expect(body.codex.active).toBe("default");
  expect(body.codex.accounts.map((item) => item.id).sort()).toEqual(["default", "work"]);
  expect(persistedAccountSource(CODEX_ACCOUNTS_SOURCE)).toEqual(mixed);
});

test("active mutation rejects cross-origin, unknown, and corrupt catalogs", async () => {
  expect((await POST(request("default", { host: "evil.example", origin: "https://evil.example" }))).status).toBe(403);
  const routingBefore = agentRegistry().snapshot().engineRouting.codex;
  expect((await POST(request("missing"))).status).toBe(400);
  expect(agentRegistry().snapshot().engineRouting.codex).toEqual(routingBefore);

  const corrupt = { version: 1, active: "default", accounts: [{ id: "../escape", label: "Escape", kind: "managed", createdAt: 2 }] };
  seedAccountRegistry("codex", corrupt);
  const response = await POST(request("default"));
  expect(response.status).toBe(400);
  expect(persistedAccountSource(CODEX_ACCOUNTS_SOURCE)).toEqual(corrupt);
});

test("Codex selection changes routing while preserving every conversation record", async () => {
  const target = createManagedCodexAccount("Routing target");
  authenticateCodex(target);
  agentRegistry().reconcileConversations([{
    engine: "codex",
    path: "/root.jsonl",
    accountId: "default",
    launchProfile: emptyLaunchProfile({ role: "root", title: "Root" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-10T12:00:00.000Z",
  }]);
  const before = agentRegistry().snapshot();
  const response = await POST(activeRequest({ id: target.id, mode: "select" }));
  const after = agentRegistry().snapshot();

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ active: target.id, account: { id: target.id, active: true } });
  expect(after.engineRouting.codex.activeAccountId).toBe(target.id);
  expect(after.conversations).toEqual(before.conversations);
  expect(after.migrationIntents).toEqual(before.migrationIntents);
  expect(after.heldDeliveries).toEqual(before.heldDeliveries);
  setActiveCodexAccount("default");
  agentRegistry().setEngineRouting("codex", "default");
});

test("Claude selection also updates only routing and the account catalog", async () => {
  const target = createManagedClaudeAccount("Routing target");
  authenticateClaude(target);
  const before = agentRegistry().snapshot();
  const response = await setClaudeActive(activeRequest({ id: target.id, mode: "select" }));
  const after = agentRegistry().snapshot();

  expect(response.status).toBe(200);
  expect(after.engineRouting.claude.activeAccountId).toBe(target.id);
  expect(after.conversations).toEqual(before.conversations);
  expect(after.migrationIntents).toEqual(before.migrationIntents);
  setActiveClaudeAccount("default");
  agentRegistry().setEngineRouting("claude", "default");
});

test("active routes reject transcript migration modes", async () => {
  const codex = createManagedCodexAccount("Codex target");
  const claude = createManagedClaudeAccount("Claude target");
  const before = agentRegistry().snapshot();

  expect((await POST(activeRequest({ id: codex.id, mode: "migrate", previewRevision: 0 }))).status).toBe(400);
  expect((await setClaudeActive(activeRequest({ id: claude.id, mode: "preview" }))).status).toBe(400);
  expect(agentRegistry().snapshot()).toEqual(before);
});

test("active routes reject signed-out accounts before changing either routing store", async () => {
  const codex = createManagedCodexAccount("Signed-out Codex");
  const claude = createManagedClaudeAccount("Signed-out Claude");
  const before = agentRegistry().snapshot();

  const codexResponse = await POST(activeRequest({ id: codex.id, mode: "select" }));
  const claudeResponse = await setClaudeActive(activeRequest({ id: claude.id, mode: "select" }));

  expect(codexResponse.status).toBe(409);
  expect(await codexResponse.json()).toMatchObject({ code: "authentication_required" });
  expect(claudeResponse.status).toBe(409);
  expect(await claudeResponse.json()).toMatchObject({ code: "authentication_required" });
  expect(activeCodexAccountId()).toBe("default");
  expect(activeClaudeAccountId()).toBe("default");
  expect(agentRegistry().snapshot()).toEqual(before);
});

test("active routes reject authenticated accounts while login is in progress", async () => {
  const codex = createManagedCodexAccount("Logging-in Codex");
  const claude = createManagedClaudeAccount("Logging-in Claude");
  authenticateCodex(codex);
  authenticateClaude(claude);
  setCodexAccountLoginPane(codex.id, { paneId: "%login", windowName: "codex-login", startedAt: Date.now() });
  setClaudeLoginSupervisorForTests({
    forAccount: (accountId: string) => accountId === claude.id ? {
      operationId: "claude-login-pending",
      phase: "verifying",
      loginUrl: null,
      acceptsCode: false,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      result: null,
    } : null,
  } as never);
  const before = agentRegistry().snapshot();

  try {
    const codexResponse = await POST(activeRequest({ id: codex.id, mode: "select" }));
    const claudeResponse = await setClaudeActive(activeRequest({ id: claude.id, mode: "select" }));

    expect(codexResponse.status).toBe(409);
    expect(await codexResponse.json()).toMatchObject({ code: "login_pending" });
    expect(claudeResponse.status).toBe(409);
    expect(await claudeResponse.json()).toMatchObject({ code: "login_pending" });
    expect(activeCodexAccountId()).toBe("default");
    expect(activeClaudeAccountId()).toBe("default");
    expect(agentRegistry().snapshot()).toEqual(before);
  } finally {
    setCodexAccountLoginPane(codex.id, null);
    setClaudeLoginSupervisorForTests(null);
  }
});

test("a routing-store write failure restores both active-account values", async () => {
  const target = createManagedCodexAccount("Rollback target");
  authenticateCodex(target);
  let currentRoutingId: string | null = "default";
  let failTargetWrite = true;
  const routing = {
    engineRouting() { return { activeAccountId: currentRoutingId, revision: 0 }; },
    setEngineRouting(_engine: "claude" | "codex", accountId: string) {
      currentRoutingId = accountId;
      if (accountId === target.id && failTargetWrite) {
        failTargetWrite = false;
        throw new Error("injected routing write failure");
      }
      return 1;
    },
  };

  await expect(selectAccount("codex", target.id, routing)).rejects.toThrow("injected routing write failure");
  expect(activeCodexAccountId()).toBe("default");
  expect(currentRoutingId).toBe("default");
});

test("GET retains the latest completed intent with recoverable failures for bulk retry", async () => {
  const target = createManagedCodexAccount("Recovery target");
  for (const existing of Object.values(agentRegistry().snapshot().migrationIntents)) {
    if (existing.state === "draining") agentRegistry().setMigrationIntentState(existing.id, "stopped");
  }
  agentRegistry().reconcileConversations([{
    engine: "codex",
    path: "/recoverable.jsonl",
    accountId: "default",
    launchProfile: emptyLaunchProfile(),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-10T12:00:00.000Z",
  }]);
  const conversation = agentRegistry().conversationForPath("/recoverable.jsonl")!;
  const intent = agentRegistry().commitMigrationIntent({ engine: "codex", targetId: target.id, origin: "manual", requestId: "recoverable-projection", expectedRevision: agentRegistry().engineRouting("codex").revision });
  const revision = agentRegistry().conversation(conversation.id)!.migration!.revision;
  agentRegistry().transitionConversationMigration(conversation.id, revision, ["requested"], { phase: "failed-recoverable", error: "retry later", errorCode: "provider-failed" });
  agentRegistry().setMigrationIntentState(intent.id, "complete");

  const body = await (await GET()).json() as { codex: { migration: { intentId: string; state: string; counts: { failed: number; total: number } } | null } };

  expect(body.codex.migration).toEqual(expect.objectContaining({
    intentId: intent.id,
    state: "complete",
    counts: expect.objectContaining({ failed: 1 }),
  }));

  agentRegistry().retryConversationMigration(conversation.id, revision);
  agentRegistry().transitionConversationMigration(conversation.id, revision, ["requested"], { phase: "preparing" });
  agentRegistry().transitionConversationMigration(conversation.id, revision, ["preparing"], { phase: "successor-starting" });
  agentRegistry().transitionConversationMigration(conversation.id, revision, ["successor-starting"], {
    phase: "verifying",
    providerReceipt: {
      operationId: agentRegistry().conversation(conversation.id)!.migration!.operationId,
      nativeId: "recovered-successor",
      path: "/recovered-successor.jsonl",
      continuityPaths: [],
      historyHash: "recovered",
      host: { kind: "codex-app-server", identity: "recovered", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
    },
  });
  agentRegistry().commitSuccessor(conversation.id, {
    id: "recovered-successor",
    path: "/recovered-successor.jsonl",
    accountId: target.id,
    launchProfile: emptyLaunchProfile(),
    historyHash: "recovered",
    host: { kind: "codex-app-server", identity: "recovered", epoch: 1, verifiedAt: "2026-07-10T12:01:00.000Z" },
  }, revision,
  agentRegistry().conversation(conversation.id)!.migration!.operationId,
  agentRegistry().conversation(conversation.id)!.migration!.providerReceipt!);
  agentRegistry().setMigrationIntentState(intent.id, "complete");

  const afterRetry = await (await GET()).json() as { codex: { migration: unknown } };
  expect(afterRetry.codex.migration).toBeNull();
});

test("Claude DTOs remain secret-free and creation rejects cross-origin before any state change", async () => {
  const response = await GET();
  const body = await response.json() as { claude: { active: string; accounts: unknown[] } };
  expect(body.claude.active).toBe("default");
  expect(JSON.stringify(body)).not.toContain("credentials");
  const req = new NextRequest("http://127.0.0.1/api/accounts/claude", { method: "POST", headers: { host: "evil.example", origin: "https://evil.example" }, body: JSON.stringify({ label: "Work" }) });
  expect((await createClaude(req)).status).toBe(403);
  expect(persistedAccountRegistry("claude").accounts).toEqual([]);
});

test("GET projects the per-engine quick-switch catalog: active id plus secret-free {id,label,authPresent} rows", async () => {
  // The in-UI quick switch (issue #40) — the Switchboard triggers and the
  // draft pane's launch selector — reads exactly this contract for both
  // engines: which stored profile is active, and which rows can be picked.
  const codex = createManagedCodexAccount("Codex Work");
  authenticateCodex(codex);
  setActiveCodexAccount(codex.id);
  const claudeMain = createManagedClaudeAccount("Claude Main");
  const claudeSpare = createManagedClaudeAccount("Claude Spare");
  authenticateClaude(claudeMain);
  setActiveClaudeAccount(claudeMain.id);

  const body = await (await GET()).json() as {
    claude: { active: string; accounts: { id: string; label: string; authPresent: boolean }[] };
    codex: { active: string; accounts: { id: string; label: string; authPresent: boolean }[] };
  };
  expect(body.claude.active).toBe(claudeMain.id);
  expect(body.codex.active).toBe(codex.id);
  expect(body.codex.accounts.find((row) => row.id === codex.id)).toEqual(expect.objectContaining({ label: "Codex Work", authPresent: true }));
  expect(body.claude.accounts.find((row) => row.id === claudeMain.id)).toEqual(expect.objectContaining({ label: "Claude Main", authPresent: true }));
  // A signed-out profile stays listed (history preserved) but is marked, so the
  // UI can offer it for sign-in instead of dropping it.
  expect(body.claude.accounts.find((row) => row.id === claudeSpare.id)).toEqual(expect.objectContaining({ label: "Claude Spare", authPresent: false }));
});

test("accounts GET marks the same reset-aware next choice when it differs from active", async () => {
  const active = createManagedClaudeAccount("Account A");
  const next = createManagedClaudeAccount("Account B");
  authenticateClaude(active);
  authenticateClaude(next);
  setActiveClaudeAccount(active.id);
  const observedAt = new Date().toISOString();
  const nowS = Math.floor(Date.now() / 1000);
  agentRegistry().recordQuotaEvaluation({
    engine: "claude",
    observations: [
      { engine: "claude", accountId: active.id, authenticated: true, authCheckedAt: observedAt, observedAt, bootId: "route-test", provenance: { source: "live", reason: null, staleSince: null }, limits: { session: null, weekly: { usedPercent: 10, resetsAt: nowS + 2 * 86_400, windowMinutes: 10_080 }, tiers: [], plan: "max", capturedAt: nowS } },
      { engine: "claude", accountId: next.id, authenticated: true, authCheckedAt: observedAt, observedAt, bootId: "route-test", provenance: { source: "live", reason: null, staleSince: null }, limits: { session: null, weekly: { usedPercent: 50, resetsAt: nowS + 86_400, windowMinutes: 10_080 }, tiers: [], plan: "max", capturedAt: nowS } },
    ],
    signature: null,
    bootId: "route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });

  const body = await (await GET()).json() as { claude: { active: string; accounts: { id: string; nextChosen?: boolean }[] } };
  expect(body.claude.active).toBe(active.id);
  expect(body.claude.accounts.find((row) => row.id === active.id)?.nextChosen).toBe(false);
  expect(body.claude.accounts.find((row) => row.id === next.id)?.nextChosen).toBe(true);
  /* Without its plan the account takes no launch, so the mark moves to the other one. */
  authenticateClaude(next, null);
  const lapsed = await (await GET()).json() as typeof body;
  expect(lapsed.claude.accounts.find((row) => row.id === next.id)?.nextChosen).toBe(false);
  expect(lapsed.claude.accounts.find((row) => row.id === active.id)?.nextChosen).toBe(true);
});

test("Hide moves an account out of the list into the inactive rows, never as the next choice, and Show brings it back", async () => {
  const { PATCH: setInactive } = await import("./inactive/route");
  const { OPERATOR_COOKIE, soloBrowserSession } = await import("@/lib/agent/operatorSession");
  const operator = { host: "localhost", "content-type": "application/json", cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}` };
  const visibility = (body: Record<string, unknown>, headers: HeadersInit = operator) =>
    setInactive(new NextRequest("http://localhost/api/accounts/inactive", { method: "PATCH", headers, body: JSON.stringify(body) }));
  const active = createManagedClaudeAccount("Account A");
  const roomy = createManagedClaudeAccount("Account B");
  authenticateClaude(active);
  authenticateClaude(roomy);
  setActiveClaudeAccount(active.id);
  bindAccountToProject("claude", roomy.id, "project-atlas");
  const observedAt = new Date().toISOString();
  const nowS = Math.floor(Date.now() / 1000);
  const sample = (accountId: string, usedPercent: number) => ({ engine: "claude" as const, accountId, authenticated: true, authCheckedAt: observedAt, observedAt, bootId: "route-test",
    provenance: { source: "live" as const, reason: null, staleSince: null }, limits: { session: null, weekly: { usedPercent, resetsAt: nowS + 86_400, windowMinutes: 10_080 }, tiers: [], plan: "max", capturedAt: nowS } });
  agentRegistry().recordQuotaEvaluation({ engine: "claude", observations: [sample(active.id, 80), sample(roomy.id, 5)], signature: null, bootId: "route-test", now: observedAt, minimumGapMs: 60_000 });
  type Body = { claude: { accounts: { id: string; nextChosen?: boolean }[]; inactive: { id: string; nextChosen?: boolean; projects?: { project: string }[] }[] } };
  expect(((await (await GET()).json()) as Body).claude.accounts.find(row => row.id === roomy.id)?.nextChosen).toBe(true);

  expect((await visibility({ engine: "claude", accountId: roomy.id, inactive: true }, { ...operator, host: "evil.example", origin: "https://evil.example" })).status).toBe(403);
  expect((await visibility({ engine: "claude", accountId: roomy.id, inactive: true }, { host: "localhost", "content-type": "application/json" })).status).toBe(403);
  expect((await visibility({ engine: "claude", accountId: roomy.id })).status).toBe(400);
  expect((await visibility({ engine: "claude", accountId: "missing", inactive: true })).status).toBe(404);
  const refused = await visibility({ engine: "claude", accountId: active.id, inactive: true });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { code: string }).code).toBe("default_account");

  expect((await visibility({ engine: "claude", accountId: roomy.id, inactive: true })).status).toBe(200);
  const hidden = (await (await GET()).json()) as Body;
  expect(hidden.claude.accounts.map(row => row.id)).not.toContain(roomy.id);
  expect(hidden.claude.inactive.map(row => row.id)).toEqual([roomy.id]);
  /* Its bindings ride along untouched; the next choice moves to a visible account. */
  expect(hidden.claude.inactive[0]!.projects?.map(row => row.project)).toEqual(["project-atlas"]);
  expect(hidden.claude.inactive[0]!.nextChosen).not.toBe(true);
  expect(hidden.claude.accounts.find(row => row.id === active.id)?.nextChosen).toBe(true);

  expect((await visibility({ engine: "claude", accountId: roomy.id, inactive: false })).status).toBe(200);
  const shown = (await (await GET()).json()) as Body;
  expect(shown.claude.inactive).toEqual([]);
  expect(shown.claude.accounts.find(row => row.id === roomy.id)?.nextChosen).toBe(true);
});

test("Copilot accounts with unknown auth stay selectable until known signed out", async () => {
  const copilot = createManagedCopilotAccount("Auth state unknown");
  const body = await (await GET()).json() as { copilot: { accounts: Array<{ id: string; authPresent: boolean }> } };
  expect(body.copilot.accounts.find((row) => row.id === copilot.id)).toMatchObject({ id: copilot.id, authPresent: true });
});

test("a damaged binding record leaves the accounts panel readable, and never claims an account is bound to nothing", async () => {
  /* The one read of #1279's record on this route throws on damage, which is
     what every SELECTING caller needs. This route selects nothing, and it is
     where an operator goes to see their accounts — including on the way to
     repairing the record — so an unreadable record must not answer it as a
     server fault. */
  const claude = createManagedClaudeAccount("Claude Main");
  authenticateClaude(claude);
  const codex = createManagedCodexAccount("Codex Work");
  authenticateCodex(codex);
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [{ engine: "claude", accountId: "acct-reserved" }] });

  const response = await GET();
  expect(response.status).toBe(200);
  const body = await response.json() as {
    bindingsUnreadable?: string;
    claude: { accounts: { id: string; projects?: unknown }[] };
    codex: { accounts: { id: string; projects?: unknown }[] };
  };

  /* The answer says what is wrong and names the record to repair. */
  expect(body.bindingsUnreadable).toContain("account-project-bindings.json");
  expect(body.bindingsUnreadable).toContain("repaired or removed");
  /* And it makes no claim about what is bound: an empty list would say "this
     account is bound to no project", which is the display half of reading a
     damaged record as "nobody bound anything". */
  expect(body.claude.accounts.find((row) => row.id === claude.id)?.projects).toBeUndefined();
  expect(body.codex.accounts.find((row) => row.id === codex.id)?.projects).toBeUndefined();
});

test("a readable record still carries each account's bound projects, and says nothing about damage", async () => {
  const claude = createManagedClaudeAccount("Claude Main");
  authenticateClaude(claude);
  expect(bindAccountToProject("claude", claude.id, "project-atlas").ok).toBe(true);

  const body = await (await GET()).json() as {
    bindingsUnreadable?: string;
    claude: { accounts: { id: string; projects?: { project: string; displayName: string }[] }[] };
  };
  expect(body.bindingsUnreadable).toBeUndefined();
  expect(body.claude.accounts.find((row) => row.id === claude.id)?.projects)
    .toEqual([{ project: "project-atlas", displayName: "project-atlas" }]);
});

test("accounts GET projects each account's reset credits and tier weeklies from the durable observation (#1373, #1358)", async () => {
  const codex = createManagedCodexAccount("Credited");
  authenticateCodex(codex);
  const claude = createManagedClaudeAccount("Flagship");
  authenticateClaude(claude);
  const observedAt = new Date().toISOString();
  const nowS = Math.floor(Date.now() / 1000);
  agentRegistry().recordQuotaEvaluation({
    engine: "codex",
    observations: [{
      engine: "codex",
      accountId: codex.id,
      authenticated: true,
      authCheckedAt: observedAt,
      limits: { session: null, weekly: { usedPercent: 100, resetsAt: nowS + 5 * 86_400, windowMinutes: 10_080 }, plan: "pro", capturedAt: nowS },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt,
      bootId: "route-test",
      resetCredits: { availableCount: 1, expiresAt: nowS + 20 * 86_400 },
    }],
    signature: null,
    bootId: "route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });
  agentRegistry().recordQuotaEvaluation({
    engine: "claude",
    observations: [{
      engine: "claude",
      accountId: claude.id,
      authenticated: true,
      authCheckedAt: observedAt,
      limits: {
        session: { usedPercent: 12, resetsAt: nowS + 3_600, windowMinutes: 300 },
        weekly: { usedPercent: 40, resetsAt: nowS + 4 * 86_400, windowMinutes: 10_080 },
        tiers: [{ usedPercent: 63, resetsAt: nowS + 4 * 86_400, windowMinutes: 10_080, tier: "opus" }],
        plan: "max",
        capturedAt: null,
      },
      provenance: { source: "live", reason: null, staleSince: null },
      observedAt,
      bootId: "route-test",
    }],
    signature: null,
    bootId: "route-test",
    now: observedAt,
    minimumGapMs: 60_000,
  });

  const body = await (await GET()).json() as {
    codex: { accounts: { id: string; resetCredits: unknown; limits: { tiers: unknown } }[] };
    claude: { accounts: { id: string; resetCredits: unknown; limits: { tiers: unknown }; effective: { percent: number; window: string } | null }[] };
  };
  const credited = body.codex.accounts.find((item) => item.id === codex.id)!;
  expect(credited.resetCredits).toEqual({ availableCount: 1, expiresAt: nowS + 20 * 86_400 });
  expect(credited.limits.tiers).toEqual([]);
  const tiered = body.claude.accounts.find((item) => item.id === claude.id)!;
  expect(tiered.limits.tiers).toEqual([{ usedPercent: 63, resetsAt: nowS + 4 * 86_400, windowMinutes: 10_080, tier: "opus" }]);
  // The tighter Opus week binds the account's effective remaining.
  expect(tiered.effective).toMatchObject({ percent: 37, window: "tier:opus" });
  expect(tiered.resetCredits).toBeNull();
  // An account never read carries "not checked yet", never a zero.
  const unread = body.codex.accounts.find((item) => item.id === "default")!;
  expect(unread.resetCredits).toBeNull();
});

/* Task d7759de2: routing left on a removed account names nothing, so neither
   the panel nor the launch draft shows it active; a hidden Main is offered
   back instead of listed. */
test("GET never reports a removed account as active, and offers a hidden Main back", async () => {
  const { hideLegacyCodexAccount, removeManagedCodexAccount } = await import("@/lib/accounts/codex");
  const kept = createManagedCodexAccount("Invented kept");
  const gone = createManagedCodexAccount("Invented gone");
  hideLegacyCodexAccount();
  removeManagedCodexAccount(gone.id);

  for (const routed of ["default", gone.id]) {
    agentRegistry().setEngineRouting("codex", routed);
    const body = await (await GET()).json() as { codex: { active: string; accounts: { id: string }[]; hidden: { id: string; label: string }[] } };
    expect(body.codex.accounts.map((account) => account.id)).toEqual([kept.id]);
    expect(body.codex.active).toBe(kept.id);
    expect(body.codex.hidden).toEqual([{ id: "default", label: "Main" }]);
  }

  // With no account left at all, nothing is active, never the hidden Main.
  removeManagedCodexAccount(kept.id);
  agentRegistry().setEngineRouting("codex", "default");
  const empty = await (await GET()).json() as { codex: { active: string; accounts: unknown[] } };
  expect(empty.codex.accounts).toEqual([]);
  expect(empty.codex.active).toBe("");
});

test("failed Codex login exposes a safe reason without provider error text", async () => {
  const account = createManagedCodexAccount("Test");
  const runtime = new ManagedCodexRuntime({ startClient: async () => { throw new Error("private-provider-detail"); } });
  setManagedCodexRuntimeForTests(runtime);
  await expect(runtime.startLogin(account)).rejects.toThrow("private-provider-detail");
  const body = await (await GET()).json();
  expect(body.codex.accounts.find((row: { id: string }) => row.id === account.id)).toMatchObject({ loginState: "failed", loginReason: "start-failed" });
  expect(JSON.stringify(body)).not.toContain("private-provider-detail");
});

test("the panel keeps the last percentage and chooses an account again after its reset", async () => {
  const at = Date.UTC(2026, 11, 2, 3);
  const clock = spyOn(Date, "now").mockReturnValue(at);
  try {
    const account = createManagedCodexAccount("Account A");
    authenticateCodex(account);
    setActiveCodexAccount(account.id);
    const reset = at / 1000 + 60;
    const observedAt = new Date(at).toISOString();
    agentRegistry().setEngineRouting("codex", account.id);
    agentRegistry().recordQuotaObservation({ engine: "codex", accountId: account.id, authenticated: true,
      authCheckedAt: observedAt, observedAt, bootId: "fixture", provenance: { source: "live", reason: null, staleSince: null },
      limits: { session: null, weekly: { usedPercent: 100, resetsAt: reset }, plan: null, capturedAt: at / 1000 } });
    clock.mockReturnValue(reset * 1000);
    const { codex } = await (await GET()).json();
    expect(codex.accounts.find((row: { id: string }) => row.id === account.id)).toMatchObject({
      nextChosen: true, limits: { state: "stale", weekly: { usedPercent: 100 }, checkedAt: observedAt },
    });
  } finally { clock.mockRestore(); }
});
