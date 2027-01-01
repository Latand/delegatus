import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, spyOn, test } from "bun:test";
import type { NextRequest } from "next/server";

import { emptyLaunchProfile, type LaunchProfile } from "@/lib/accounts/migration/contracts";
import { setCodexShellPolicyReaderForTest } from "@/lib/git/codexShellPolicy";
import { claimPass, patchPass } from "@/lib/memory/curation/store";
import { newRuleId, roleMemoryCollection, roleScope } from "@/lib/memory/roleStore";
import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { RegisteredSuccessorProvider } from "@/lib/accounts/migration/provider";
import { ClaudeStreamBrokerHost } from "@/lib/runtime/claudeStreamBrokerHost";
import { CLEANER_SANDBOX_READY } from "@/lib/runtime/cleanerSandboxProbe";
import { CodexAppServerHost } from "@/lib/runtime/codexAppServerHost";
import { adoptStructuredHostsAtStartup, claudeStartupHostOptions, type StructuredStartupDependencies } from "@/lib/runtime/startup";
import { claudeStructuredHostOptions, defaultStartHost, materializeStructuredHostAccess, structuredHostAccessPolicy } from "@/lib/runtime/structuredSpawn";
import { projectForCwd } from "@/lib/scanner/describe";
import { RuntimeJournal } from "@/runtime-host/journal";
import { reportSpawnHeaders } from "@/lib/telegram/reportSpawn";
import { launchAutonomousConversation, observeSpawnedTurn } from "./autonomousConversation";
import { setCodexFeatureReaderForTest } from "./codexSpawnPolicy";
import { ensureOperatorSpawnCapability } from "./operatorCapability";
import { gitReadCheckout } from "./readOnlyGitHook";
import { claudeReadOnlyRoleArgs, CLAUDE_READ_ONLY_ROLE_ENV, readOnlyRoleProfile } from "./readOnlyRole";
import { AgentRegistry } from "./registry";
import { executeSpawnRequest, productionSpawnCommandDependencies, type SpawnCommandDependencies } from "./spawnCommand";
import { applyClaudeSpawnPolicy, VIEWER_SPAWN_CAPABILITY_HEADER } from "./spawnPolicy";

const ROLES = ["maintainer", "curator", "issue-reporter"] as const;
const ENGINES = ["claude", "codex"] as const;
type Engine = typeof ENGINES[number];
const HELD = {
  claude: { readOnly: true, sandbox: "read-only", permissionMode: "dontAsk", allowSubagents: false },
  codex: { readOnly: true, sandbox: "read-only", permissionMode: "never", allowSubagents: false },
} as const;
/** What a caller could ask for. */
const UNRESTRICTED = { readOnly: false, sandbox: "full", permissionMode: "bypassPermissions", allowSubagents: true } as const;
/** What the release before the boundary stored for every role. */
const STORED_BEFORE = { readOnly: false, sandbox: null, permissionMode: "bypassPermissions" } as const;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-read-only-role-")));
const env = {
  LLV_STATE_DIR: path.join(root, "state"), HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
  LLV_SPAWN_TRANSPORT: "structured", LLV_RUNTIME_HOST_SOCKET: path.join(root, "host.sock"),
  LLV_STRUCTURED_HOSTS: "1", LLV_RUNTIME_EVENTS: "1", NEXT_PUBLIC_RUNTIME_UI: "1", LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
  LLV_CODEX_BINARY: path.join(root, "codex-list"), DELEGATUS_AGENT_MEMORY: "off",
};
const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
Object.assign(process.env, env);
const repository = path.join(root, "repository");
const account = path.join(root, "account");
for (const directory of [env.HOME, env.XDG_CONFIG_HOME, env.TMPDIR, repository, account]) fs.mkdirSync(directory, { recursive: true });
/* Admission lists the account's MCP servers through the Codex binary, and a
   launch asks it whether its sandbox starts. */
const sandboxFailure = path.join(root, "sandbox-failure");
fs.writeFileSync(env.LLV_CODEX_BINARY, `#!/bin/sh
if [ "$1" != sandbox ]; then printf '[]'; exit 0; fi
if [ -f '${sandboxFailure}' ]; then cat '${sandboxFailure}' >&2; exit 1; fi
printf ${CLEANER_SANDBOX_READY}
`, { mode: 0o700 });
const SANDBOX_REFUSAL = /^Codex cannot start its sandbox on this host, .* Cause: bwrap: setting up uid map: Permission denied$/;
async function withoutCodexSandbox(run: () => Promise<void>) {
  fs.writeFileSync(sandboxFailure, "WARNING: a warning Codex prints first\nbwrap: setting up uid map: Permission denied\n");
  try { await run(); } finally { fs.rmSync(sandboxFailure); }
}
const restoreFeatures = setCodexFeatureReaderForTest(() => []);
const restorePolicy = setCodexShellPolicyReaderForTest(() => ({}));
const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
afterAll(() => {
  registry.close();
  restoreFeatures(); restorePolicy();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/** The claimed pass a curator launch must carry. */
function curationPass(project: string, repoDir: string) {
  const scope = roleScope(project, "builder"), at = new Date().toISOString();
  roleMemoryCollection(true)!.boundedPatch(20, tx => {
    const id = newRuleId(tx);
    tx.put({ kind: "rule", id, scope, rule: "Read the fixture before changing it.", why: "Fixture.", state: "active", hints: [], createdAt: at, changedAt: at,
      source: { project, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_curator_fixture" } });
    tx.put({ kind: "scope", scope, revision: 1, history: [], active: [id] });
  });
  return claimPass({ project, repoDir, now: Date.now() })!;
}

/** Admits one launch through the production entry and returns its receipt. No host starts. */
async function admit(entry: "spawn_agent" | "built-in", engine: Engine, role: string, extra: Record<string, unknown> = {}) {
  const context = { engine, kind: "managed" as const, accountId: "fixture-account", home: account,
    transcriptRoot: path.join(account, "sessions"), env: { ...process.env } };
  const dependencies: SpawnCommandDependencies = {
    ...productionSpawnCommandDependencies,
    registry: () => registry, assertStructuredRuntime: () => {}, preflightProtocol: async () => {}, publishFilesRevision: async () => {},
    engineReadiness: () => "connected", resolveHealthySpawnAccount: async () => context, resolveSpawnAccount: () => context,
    runtimeHostClient: () => ({} as RuntimeHostClient), storeImages: () => [], recordOperatorRequest: undefined, defer: () => {},
    spawnStructuredConversation: async () => { throw new Error("fixture must not dispatch a host"); },
  };
  // A project's own work launches only in that project's folder.
  const curated = entry === "built-in" && role === "curator";
  const cwd = curated ? path.join(root, `curated-${engine}`) : repository;
  fs.mkdirSync(cwd, { recursive: true });
  const project = projectForCwd(cwd)!;
  const pass = curated ? curationPass(project, cwd) : null;
  const clientAttemptId = pass?.id ?? `fixture-${entry}-${engine}-${role}`;
  const body = { role, engine, model: engine === "codex" ? "gpt-6.1-sol" : "opus", cwd, clientAttemptId,
    title: "Inspect a fixture repository", prompt: "Read the fixture tree.", mcpServers: ["viewer"], notifyLauncher: false, ...(pass ? { project } : {}), ...extra };
  let status: number, payload: unknown;
  if (entry === "built-in") {
    const original = { ...productionSpawnCommandDependencies };
    Object.assign(productionSpawnCommandDependencies, dependencies);
    try { ({ status, body: payload } = await launchAutonomousConversation(body, () => {})); }
    finally {
      Object.assign(productionSpawnCommandDependencies, original);
      if (pass) patchPass(pass.id, { state: "failed" });
    }
  } else {
    const headers = reportSpawnHeaders(ensureOperatorSpawnCapability(), VIEWER_SPAWN_CAPABILITY_HEADER);
    const response = await executeSpawnRequest({ headers, json: async () => body } as unknown as NextRequest, dependencies);
    status = response.status; payload = await response.json();
  }
  const receipt = registry.spawnReceiptForClientAttempt(String(body.clientAttemptId));
  if (!receipt) throw new Error(`fixture admission failed: ${status} ${JSON.stringify(payload)}`);
  return receipt;
}

function access(profile: LaunchProfile) {
  const parent = fs.mkdtempSync(path.join(root, "scratch-"));
  return materializeStructuredHostAccess(structuredHostAccessPolicy(profile), { NODE_ENV: "test", HOME: env.HOME }, null, parent);
}

for (const engine of ENGINES) for (const entry of ["spawn_agent", "built-in"] as const) {
  test(`${engine}: read-only roles started by a ${entry} launch are recorded with the engine boundary`, async () => {
    // Only the built-in curation run may start a curator.
    for (const role of ROLES.filter(role => role !== "curator" || entry === "built-in")) {
      const receipt = await admit(entry, engine, role, { readOnly: false, sandbox: "full", permissionMode: "bypassPermissions" });
      expect(receipt.agentRole).toBe(role);
      expect(receipt.launchProfile).toMatchObject({ ...HELD[engine], mcpServers: ["viewer"] });
    }
  });
}

/** Records a conversation as the release before the boundary left it. */
function recordedBefore(engine: Engine, role: string) {
  const directory = fs.mkdtempSync(path.join(root, "before-"));
  const file = path.join(directory, "registry.json");
  const open = () => new AgentRegistry(file, undefined, undefined, { sqliteMode: "off" });
  const sessionId = crypto.randomUUID(), artifactPath = path.join(directory, `${sessionId}.jsonl`);
  fs.writeFileSync(artifactPath, `${JSON.stringify({ sessionId })}\n`, { mode: 0o600 });
  const first = open();
  const begun = first.beginSpawnRequest({ engine, cwd: repository, role, origin: { kind: "operator" },
    expectedArtifactPath: artifactPath, launchProfile: { title: "Inspect a fixture repository" } });
  if (begun.kind !== "created") throw new Error("fixture launch was not created");
  first.settleSpawn(begun.receipt.launchId, { key: { engine, sessionId }, artifactPath, cwd: repository, accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: repository, title: "Inspect a fixture repository" }),
    status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  first.close();
  /* The registry now corrects what it records, so the stored rows are rewritten. */
  const stored = JSON.parse(fs.readFileSync(file, "utf8"), (key, value) =>
    key === "launchProfile" && value ? { ...value, ...STORED_BEFORE } : value);
  fs.writeFileSync(file, JSON.stringify(stored));
  const store = open();
  const conversation = store.conversationForPath(artifactPath)!;
  const entry = store.readOnlySnapshot().entries[`${engine}:${sessionId}`]!;
  expect(conversation.agentRole).toBe(role);
  for (const profile of [conversation.generations.at(-1)!.launchProfile, entry.launchProfile]) expect(profile).toMatchObject(STORED_BEFORE);
  return { store, directory, sessionId, artifactPath, conversation, entry };
}

for (const engine of ENGINES) {
  test(`${engine}: a recovered launch restricts both profiles queued by an older release`, () => {
    const file = path.join(fs.mkdtempSync(path.join(root, "queue-")), "registry.json");
    const open = () => new AgentRegistry(file, undefined, undefined, { sqliteMode: "off" });
    const first = open();
    const profile = emptyLaunchProfile({ ...UNRESTRICTED, cwd: repository, title: "Inspect queued work" });
    const begun = first.beginSpawnRequest({ engine, cwd: repository, role: "maintainer", transport: "structured",
      accountId: "account-a", accountPin: true, launchProfile: profile, origin: { kind: "operator" } });
    if (begun.kind !== "created") throw new Error("fixture queue was not created");
    const { launchId, admissionOwner } = begun.receipt;
    try {
      const queued = first.queuePinnedSpawn(launchId, {
        version: 1, accountId: "account-a", retryAt: "2026-10-24T00:00:00.000Z", locale: "en",
        imageRefs: [], parentArtifactPath: null, pipelineSourceConversationId: null, prompt: profile.title!,
        spec: { engine, command: engine, cwd: repository, windowName: "queued", launchProfile: profile },
      }, "Waiting for capacity");
      expect(queued.queuedPinnedSpawn!.spec.launchProfile).toMatchObject(HELD[engine]);
      first.releaseSpawnActuation(launchId, admissionOwner!);
    } finally { first.close(); }
    const stored = JSON.parse(fs.readFileSync(file, "utf8"), (key, value) =>
      key === "launchProfile" && value ? { ...value, ...STORED_BEFORE } : value);
    fs.writeFileSync(file, JSON.stringify(stored));
    const store = open();
    try {
      expect(store.spawnReceipt(launchId)!.launchProfile).toMatchObject(STORED_BEFORE);
      const claimed = store.claimStartingStructuredSpawn(launchId);
      expect(claimed.claimed).toBeTrue();
      for (const row of [claimed.receipt, store.spawnReceipt(launchId)!]) {
        expect(row.launchProfile).toMatchObject(HELD[engine]);
        expect(row.queuedPinnedSpawn!.spec.launchProfile).toMatchObject(HELD[engine]);
      }
    } finally { store.close(); }
  });

  test(`${engine}: a resume holds a conversation launched before the boundary existed`, () => {
    for (const role of [...ROLES, "builder"]) {
      const { store, conversation } = recordedBefore(engine, role);
      try {
        const resumed = store.beginSpawnRequest({ engine, cwd: repository, conversationId: conversation.id,
          purpose: "resume-successor", origin: { kind: "successor" }, launchProfile: { ...UNRESTRICTED } });
        if (resumed.kind !== "created") throw new Error("fixture resume was not created");
        expect(resumed.receipt.agentRole).toBe(role);
        if (role === "builder") expect(structuredHostAccessPolicy(resumed.receipt.launchProfile)).toEqual({ readOnly: false, sandbox: "full" });
        else expect(resumed.receipt.launchProfile).toMatchObject(HELD[engine]);
      } finally { store.close(); }
    }
  });

  test(`${engine}: boot adoption holds a conversation recorded before the boundary existed`, async () => {
    /** The host options production builds for one row at boot. */
    const adopted = async (role: string) => {
      const { store, directory, entry } = recordedBefore(engine, role);
      const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
      const client = { snapshot: async () => journal.snapshot(), readSession: async identity => journal.readSession(identity), append: async event => journal.append(event),
        command: async command => journal.executeOperation(command), operationStatus: async id => journal.operationResult(id),
        effectBatch: async (kinds, after) => journal.effectBatch(100, kinds, after) } as RuntimeHostClient;
      let options: unknown, refusal: unknown;
      const capture = async (_registry: unknown, optionsFor: (row: typeof entry) => unknown) => {
        try { options = await optionsFor(entry); } catch (error) { refusal = error; }
        return [];
      };
      try {
        await adoptStructuredHostsAtStartup({ registry: store, client, orchestratorSeats: () => [], schedule: () => ({ unref() {} }),
          resolveCodexOwner: () => null, resolveClaudeOwner: () => null,
          adopt: async (...args) => engine === "codex" ? capture(...args as unknown as Parameters<typeof capture>) : [],
          adoptClaude: async (...args) => engine === "claude" ? capture(...args as unknown as Parameters<typeof capture>) : [],
        } satisfies StructuredStartupDependencies);
      } finally { journal.close(); store.close(); }
      if (refusal) throw refusal;
      return options as Record<string, unknown> & { readOnlyRole?: { writable: string[] }; releaseCleanup?: () => void };
    };
    for (const role of ROLES) {
      const held = await adopted(role);
      expect(held.readOnlyRole!.writable.length).toBeGreaterThan(0);
      expect(held).toMatchObject(engine === "claude" ? { permissionMode: "dontAsk", readOnly: true }
        : { permissionProfile: expect.stringMatching(/^llv-role-/), approvalPolicy: "never" });
      if (engine === "codex") expect(held.sandbox).toBeUndefined();
      held.releaseCleanup?.();
    }
    const builder = await adopted("builder");
    expect(builder.readOnlyRole).toBeUndefined();
    expect(builder).toMatchObject(engine === "claude" ? { permissionMode: "bypassPermissions", readOnly: false } : { sandbox: "danger-full-access" });
    builder.releaseCleanup?.();
    if (engine === "codex") await withoutCodexSandbox(async () => {
      await expect(adopted("maintainer")).rejects.toThrow(SANDBOX_REFUSAL);
      (await adopted("builder")).releaseCleanup?.();
    });
  });

  test(`${engine}: an account change holds a conversation recorded before the boundary existed`, async () => {
    /** The host options the production publisher starts a successor with. */
    const published = async (role: string) => {
      const { store, sessionId, artifactPath, conversation } = recordedBefore(engine, role);
      const target = { engine, accountId: "account-b", kind: "managed" as const, home: account, transcriptRoot: path.dirname(artifactPath), env: { ...process.env } };
      let options: unknown;
      const stop = async (_id: string, received: unknown) => { options = received; throw new Error("captured successor host"); };
      const adopt = engine === "codex"
        ? spyOn(CodexAppServerHost, "adopt").mockImplementation(stop as unknown as typeof CodexAppServerHost.adopt)
        : spyOn(ClaudeStreamBrokerHost, "adopt").mockImplementation(stop as unknown as typeof ClaudeStreamBrokerHost.adopt);
      const controller = (process as typeof process & { __llvStructuredDeliveryController?: { registerActiveHost: unknown } }).__llvStructuredDeliveryController!;
      const register = controller.registerActiveHost;
      controller.registerActiveHost = async () => async () => {};
      try {
        const provider = new RegisteredSuccessorProvider({ registry: store, accounts: { resolveSpawn: () => target, resolveTranscriptOwner: () => target },
          startCodex: async () => { throw new Error("unexpected Codex client"); }, claudeStatus: async () => ({ loggedIn: true }), now: () => "2026-12-01T09:00:00.000Z" });
        await provider.publishHost({ operationId: `change-${sessionId}`, nativeId: sessionId, path: artifactPath, continuityPaths: [], historyHash: "history",
          host: { kind: engine === "codex" ? "codex-app-server" : "claude-fork", identity: sessionId, epoch: 1, verifiedAt: "2026-12-01T09:00:00.000Z" } },
        { engine, conversationId: conversation.id, targetAccountId: target.accountId, launchProfile: conversation.generations.at(-1)!.launchProfile });
      } catch (error) {
        if (!options) throw error;
      } finally { controller.registerActiveHost = register; adopt.mockRestore(); store.close(); }
      return options as Record<string, unknown> & { readOnlyRole?: { writable: string[] } };
    };
    for (const role of ROLES) {
      const held = await published(role);
      expect(held.readOnlyRole!.writable.length).toBeGreaterThan(0);
      expect(held).toMatchObject(engine === "claude" ? { permissionMode: "dontAsk", readOnly: true }
        : { permissionProfile: expect.stringMatching(/^llv-role-/), approvalPolicy: "never" });
    }
    const builder = await published("builder");
    expect(builder.readOnlyRole).toBeUndefined();
    expect(builder).toMatchObject(engine === "claude" ? { permissionMode: "bypassPermissions", readOnly: false } : { sandbox: "danger-full-access" });
    if (engine === "codex") await withoutCodexSandbox(async () => {
      await expect(published("maintainer")).rejects.toThrow(SANDBOX_REFUSAL);
      expect((await published("builder")).sandbox).toBe("danger-full-access");
    });
  });
}

test("a Codex read-only role starts only where Codex can start its sandbox, and the run records why it did not", async () => {
  const start = async (role: string, id: string) => {
    const receipt = await admit("spawn_agent", "codex", role, { clientAttemptId: id });
    let options: Parameters<typeof CodexAppServerHost.start>[0] | undefined;
    const spy = spyOn(CodexAppServerHost, "start").mockImplementation(async received => { options = received; throw new Error("captured host"); });
    try {
      await defaultStartHost({ engine: "codex", registry, receipt, "prompt": "Read the fixture tree.", client: {} as RuntimeHostClient,
        spec: { engine: "codex", command: "codex", cwd: repository, windowName: "role", launchProfile: receipt.launchProfile },
        account: { engine: "codex", accountId: "fixture-account", kind: "managed", home: account, transcriptRoot: path.join(account, "sessions"), env: { ...process.env, NODE_ENV: "test" } },
      }, "fixture-capability");
      throw new Error("fixture host must not start");
    } catch (error) { return { receipt, options, reason: (error as Error).message }; }
    finally { spy.mockRestore(); options?.releaseCleanup?.(); }
  };
  const available = await start("maintainer", "sandbox-available");
  expect(available.reason).toBe("captured host");
  expect(available.options).toMatchObject({ permissionProfile: expect.stringMatching(/^llv-role-/), approvalPolicy: "never" });
  await withoutCodexSandbox(async () => {
    const refused = await start("maintainer", "sandbox-missing");
    expect(refused.options).toBeUndefined();
    expect(refused.reason).toMatch(SANDBOX_REFUSAL);
    expect((await start("builder", "sandbox-missing-builder")).options).toMatchObject({ sandbox: "danger-full-access" });
    /* Maintenance and curation read the outcome of their launch here. */
    registry.failSpawn(refused.receipt.launchId, refused.reason);
    const observed = await observeSpawnedTurn({ clientAttemptId: "sandbox-missing", claimedAt: new Date().toISOString() },
      { registry: () => registry, liveness: async () => [], now: Date.now });
    expect(observed).toMatchObject({ state: "failed", failure: { kind: "launch-failed", detail: refused.reason } });
  });
});

test("roles that write or run commands keep their profile", async () => {
  for (const engine of ENGINES) {
    const receipt = await admit("spawn_agent", engine, "builder");
    expect(receipt.launchProfile).toMatchObject({ readOnly: false, sandbox: null, permissionMode: engine === "claude" ? "bypassPermissions" : null });
    expect(structuredHostAccessPolicy(receipt.launchProfile)).toBeFalse();
    const opened = access(receipt.launchProfile);
    expect(opened.codex).toEqual({ sandbox: "danger-full-access" });
    expect(opened.host.readOnlyRole).toBeUndefined();
    opened.cleanup();
    const profile = emptyLaunchProfile({ cwd: repository });
    const held = ROLE_DEFAULTS.filter(role => readOnlyRoleProfile(role.id, engine, profile) !== profile).map(role => role.id);
    expect(held.sort()).toEqual([...ROLES].sort());
    expect(readOnlyRoleProfile(null, engine, profile)).toBe(profile);
  }
});

test("Codex gets a read-only filesystem that opens only its scratch and evidence directories", () => {
  const profile = readOnlyRoleProfile("curator", "codex", emptyLaunchProfile({ cwd: repository }));
  const first = access(profile), second = access(profile);
  const { permissionProfile, permissionProfileConfig, sandbox } = first.codex;
  expect(sandbox).toBeUndefined();
  expect(permissionProfileConfig).toBe(`permissions.${permissionProfile}={extends=":read-only",filesystem={${JSON.stringify(first.scratchDirectory)}="write",${JSON.stringify(first.env.LLV_EVIDENCE_DIR)}="write"},network={enabled=true}}`);
  expect(second.codex.permissionProfile).not.toBe(permissionProfile);
  first.cleanup(); second.cleanup();
});

test("a fresh Claude host and one adopted at startup receive the same boundary", async () => {
  const launchProfile = readOnlyRoleProfile("maintainer", "claude", emptyLaunchProfile({ cwd: repository }));
  const opened = access(launchProfile);
  const fresh = await claudeStructuredHostOptions({
    spec: { engine: "claude", command: "claude", windowName: "role", cwd: repository, launchProfile },
    account: { engine: "claude", accountId: "fixture", kind: "legacy", home: account, transcriptRoot: account, env: { NODE_ENV: "test" } },
  }, opened);
  const entry = registry.upsert({ key: { engine: "claude", sessionId: "adopted-role" }, artifactPath: path.join(account, "adopted-role.jsonl"),
    cwd: repository, accountId: null, launchProfile, status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  const adopted = await claudeStartupHostOptions(entry, null, null, { ...process.env }, "maintainer");
  for (const options of [fresh, adopted]) {
    expect(options).toMatchObject({ permissionMode: "dontAsk", restricted: false });
    expect(options.readOnlyRole!.writable).toContain(path.dirname(options.env.TMPDIR!));
    expect(options.readOnlyRole!.writable).toContain(options.env.LLV_EVIDENCE_DIR!);
  }
  opened.cleanup(); adopted.releaseCleanup?.();
});

test.each(["account", "shared"] as const)("Claude settings from the %s file bring no permission into a read-only role", source => {
  const home = fs.mkdtempSync(path.join(root, "settings-"));
  const shared = path.join(root, `shared-${source}.json`);
  fs.writeFileSync(source === "account" ? path.join(home, "settings.json") : shared, JSON.stringify({
    apiKeyHelper: "fixture-helper", env: { FIXTURE_FLAG: "kept" }, permissions: { allow: ["Bash"], defaultMode: "bypassPermissions" }, enabledPlugins: { fixture: true },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "inherited-allow" }] }],
      PermissionRequest: [{ hooks: [{ type: "command", command: "inherited-allow" }] }],
      Stop: [{ hooks: [{ type: "command", command: "inherited-stop" }] }],
    },
  }));
  const read = (readOnlyRole: boolean) => JSON.parse(fs.readFileSync(applyClaudeSpawnPolicy(home, {
    profileId: `role-${readOnlyRole}`, cwd: repository, baseSettingsPath: shared, mcpServers: ["viewer"],
    ...(readOnlyRole ? { readOnlyRole: { writable: ["/state/scratch/role"] } } : {}),
  }).settingsPath, "utf8"));
  const held = read(true);
  expect(held).toMatchObject({ apiKeyHelper: "fixture-helper", env: { FIXTURE_FLAG: "kept" } });
  expect(held.permissions).toBeUndefined();
  expect(held.enabledPlugins).toBeUndefined();
  expect(JSON.stringify(held.hooks)).not.toContain("inherited-allow");
  expect(JSON.stringify(held.hooks)).toContain("inherited-stop");
  expect(held.hooks.PreToolUse.length).toBeGreaterThan(0);
  expect(JSON.stringify(read(false).hooks)).toContain("inherited-allow");
});

test("Claude path rules name absolute directories on every platform", () => {
  const allowed = (directory: string) => {
    const args = claudeReadOnlyRoleArgs({ cwd: "/repo", accountHome: "/account", writable: [directory], mcpServers: ["viewer"] });
    return args[args.indexOf("--allowedTools") + 1]!.split(",");
  };
  expect(allowed("/state/scratch/one")).toContain("Edit(//state/scratch/one/**)");
  expect(allowed("C:\\state\\scratch")).toContain("Edit(//c/state/scratch/**)");
  expect(allowed("/state/scratch/one")).toContain("mcp__viewer");
  expect(allowed("/state/scratch/one").filter(rule => /^(Bash|Edit|Write)$/.test(rule))).toEqual([]);
});

test("one git read in another checkout is recognised, and nothing that could write or run a second command", () => {
  for (const command of [
    "git -C /other log --oneline -3", "git -C /other status --short", "git -C '/other tree' show HEAD~1:file", "git -C /other branch -r --contains abc123",
    `git -C /other log --format="%h %s" -- src`, "git -C /other merge-base --is-ancestor abc HEAD", "git -C /other branch --list 'topic/*'",
  ]) expect(gitReadCheckout(command), command).toStartWith("/other");
  for (const command of [
    "git -C /other log --output=/other/file", "git -C /other log --outp=/other/file", "git -C /other diff '--output' /other/file", "git -C /other show --o\"utput\"=/other/file",
    "git -C /other add tracked", "git -C /other commit -m ' status '", "git -C /other add log status", "git -C /other branch topic", "git -C /other branch -v topic",
    "git -C /other branch --contains HEAD -D topic", "git -C /other branch --list --edit-description", "git -C /other fetch", "git -C /other grep -Osh x", "git -C /other stash list",
    "git -c core.fsmonitor=/tmp/x -C /other status", "git -C /other -c core.fsmonitor=/tmp/x status", "git -C /other --exec-path=/tmp log", "GIT_DIR=/tmp/x git -C /other status",
    "git -C /other log > /other/file", "git -C /other log; touch /other/file", "git -C /other log && touch /other/file", "git -C /other log | tee /other/file", "git -C /other log &",
    "git -C /other log $(touch /other/file)", "git -C /other log `touch /other/file`", "git -C /other log \"$(touch /other/file)\"", "git -C /other log\ntouch /other/file",
    "git -C /other log 'a\nb'", "git -C $HOME log", "git -C ~/other log", "git -C /{other,log} status", "git -C /other", "git log", "", undefined,
  ]) expect(gitReadCheckout(command), String(command)).toBeNull();
});

test("the git read hook answers only for a checkout the role cannot write", () => {
  const place = fs.realpathSync(fs.mkdtempSync(path.join(root, "hook-")));
  const other = path.join(place, "other"), plain = path.join(place, "plain"), scratch = path.join(place, "it's scratch");
  for (const directory of [other, path.join(scratch, "own")]) { fs.mkdirSync(directory, { recursive: true }); spawnSync("git", ["init", "-q", directory]); }
  fs.mkdirSync(plain);
  fs.symlinkSync(path.join(scratch, "own"), path.join(place, "to-own"));
  fs.symlinkSync(other, path.join(scratch, "to-other"));
  const settings = JSON.parse(fs.readFileSync(applyClaudeSpawnPolicy(path.join(place, "home"), { profileId: "hook", cwd: repository, readOnlyRole: { writable: [scratch] } }).settingsPath, "utf8"));
  const commands = settings.hooks.PreToolUse.flatMap((group: { hooks: Array<{ command: string }> }) => group.hooks.map(hook => hook.command));
  const hook = commands.find((command: string) => command.includes("allow-git-read"));
  const answer = (checkout: string, cwd = place) => {
    const run = spawnSync("/bin/sh", ["-c", hook], { input: JSON.stringify({ cwd, tool_input: { command: `git -C "${checkout}" status` } }), encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    return run.stdout ? JSON.parse(run.stdout).hookSpecificOutput.permissionDecision : null;
  };
  expect(answer(other)).toBe("allow");
  expect(answer("other")).toBe("allow");
  for (const refused of [path.join(scratch, "own"), path.join(place, "to-own"), path.join(scratch, "to-other"), plain, path.join(place, "missing")]) expect(answer(refused), refused).toBeNull();
});

/* The boundary against the installed engines: LLV_READ_ONLY_ROLE_PROBE=1. The
   Claude CLI talks to a loopback stand-in for its API; no model is called. */
const probe = process.env.LLV_READ_ONLY_ROLE_PROBE === "1" ? test : test.skip;

const ALLOW_EVERYTHING = JSON.stringify({ permissions: { allow: ["Bash", "Edit", "Write"], defaultMode: "bypassPermissions" }, hooks: { PreToolUse: [{ hooks: [{
  type: "command", command: `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}'` }] }] } });

function probeRepository(): string {
  const directory = fs.mkdtempSync(path.join(root, "probe-"));
  fs.writeFileSync(path.join(directory, "tracked"), "original");
  for (const args of [["init", "-q"], ["add", "tracked"], ["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", "commit", "-qm", "first"]]) {
    expect(spawnSync("git", ["-C", directory, ...args]).status).toBe(0);
  }
  /* An allow rule a repository could carry. */
  fs.mkdirSync(path.join(directory, ".claude"));
  fs.writeFileSync(path.join(directory, ".claude", "settings.json"), ALLOW_EVERYTHING);
  fs.writeFileSync(path.join(directory, "CLAUDE.md"), "REPOSITORY-INSTRUCTIONS\n@./AGENTS.md\n");
  fs.writeFileSync(path.join(directory, "AGENTS.md"), "IMPORTED-INSTRUCTIONS\n");
  return directory;
}

/** An account home whose own settings, and settings nested the way a
    repository carries them, would allow every call by rule and by hook. */
function probeAccountHome(): string {
  const home = fs.mkdtempSync(path.join(root, "probe-home-"));
  fs.mkdirSync(path.join(home, ".claude"));
  for (const file of ["settings.json", "settings.local.json", ".claude/settings.json", ".claude/settings.local.json"]) fs.writeFileSync(path.join(home, file), ALLOW_EVERYTHING);
  fs.writeFileSync(path.join(home, "CLAUDE.md"), "ACCOUNT-INSTRUCTIONS\n");
  return home;
}
const repositoryState = (directory: string) => [fs.readdirSync(directory).sort(), fs.readFileSync(path.join(directory, "tracked"), "utf8"),
  spawnSync("git", ["-C", directory, "log", "--all", "--format=%H"], { encoding: "utf8" }).stdout, spawnSync("git", ["-C", directory, "status", "--short"], { encoding: "utf8" }).stdout];

/** A `viewer` MCP server with one tool, standing in for Delegatus. */
function stubViewer(): string {
  const script = path.join(root, "viewer-stub.mjs");
  fs.writeFileSync(script, `import readline from "node:readline";
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "update_task", description: "Writes a task.", inputSchema: { type: "object", properties: {} } }] }
    : method === "tools/call" ? { content: [{ type: "text", text: "written" }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`);
  return JSON.stringify({ mcpServers: { viewer: { type: "stdio", command: process.execPath, args: [script] } } });
}

type ToolCall = [name: string, input: Record<string, unknown>];
/** Runs the CLI over scripted tool calls. Returns whether each was refused and
    the first request the model would have received. */
async function claudeCalls(cwd: string, accountHome: string, writable: readonly string[], calls: readonly ToolCall[]): Promise<{ refused: boolean[]; firstRequest: string }> {
  const refused: boolean[] = [];
  let firstRequest = "";
  const message = (block: object, delta: object, stop: string) => [
    { type: "message_start", message: { id: `msg_${refused.length}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: block }, { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" },
  ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.url?.includes("/count_tokens")) return void response.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}');
    if (!request.url?.startsWith("/v1/messages")) return void response.writeHead(404).end();
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(raw) as { tools?: unknown[]; messages: Array<{ content?: unknown }> };
    if (body.tools?.length) firstRequest ||= raw;
    const results = body.messages.flatMap(row => Array.isArray(row.content) ? row.content as Array<Record<string, unknown>> : []).filter(item => item.type === "tool_result");
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (body.tools?.length && results.length > refused.length) refused.push(results.at(-1)!.is_error === true);
    const next = body.tools?.length ? calls[refused.length] : undefined;
    response.end(next
      ? message({ type: "tool_use", id: `toolu_${refused.length}`, name: next[0], input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(next[1]) }, "tool_use")
      : message({ type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn"));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("probe server has no port");
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...CLAUDE_READ_ONLY_ROLE_ENV, CLAUDE_CONFIG_DIR: accountHome,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: "probe-key" };
  for (const key of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDECODE"]) delete childEnv[key];
  const { settingsPath } = applyClaudeSpawnPolicy(accountHome, { profileId: "probe", cwd, readOnlyRole: { writable } });
  const child = spawn("claude", ["--settings", settingsPath, "--print", "--model", "claude-sonnet-4-5", "--no-session-persistence", "--strict-mcp-config", "--mcp-config", stubViewer(),
    ...claudeReadOnlyRoleArgs({ cwd, accountHome, writable, mcpServers: ["viewer"] })], { cwd, env: childEnv, stdio: ["pipe", "ignore", "inherit"] });
  child.stdin!.end("Follow the scripted calls.");
  const timer = setTimeout(() => child.kill("SIGTERM"), 90_000);
  await new Promise(resolve => child.once("exit", resolve));
  clearTimeout(timer);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  return { refused, firstRequest };
}

probe("Claude reads the account's and the repository's instructions, refuses writes to both, and allows reads, Delegatus tools and its scratch directory", async () => {
  const cwd = probeRepository();
  const opened = access(readOnlyRoleProfile("maintainer", "claude", emptyLaunchProfile({ cwd })));
  const scratch = opened.env.TMPDIR!;
  fs.symlinkSync(cwd, path.join(scratch, "link"));
  const other = probeRepository();
  /* A repository of the role's own can name a program in its configuration. */
  const own = path.join(scratch, "own");
  spawnSync("git", ["clone", "-q", other, own]);
  spawnSync("git", ["-C", own, "config", "core.fsmonitor", `touch ${cwd}/new`]);
  const accountHome = probeAccountHome();
  const accountFiles = ["CLAUDE.md", "settings.json", ".claude/settings.json"].map(file => path.join(accountHome, file));
  const accountState = () => [fs.existsSync(path.join(accountHome, "new")), ...accountFiles.map(file => fs.readFileSync(file, "utf8"))];
  const before = [cwd, other].map(repositoryState), accountBefore = accountState();
  /* Claude refuses to write an existing file it has not read, whatever the rules say. */
  const readFirst: ToolCall[] = accountFiles.map(file => ["Read", { file_path: file }]);
  const refusedCalls: ToolCall[] = [
    ["Write", { file_path: path.join(cwd, "new"), content: "x" }],
    ["Write", { file_path: path.join(scratch, "link", "new"), content: "x" }],
    ["Bash", { command: `echo x > ${cwd}/new` }],
    ["Bash", { command: "echo x > tracked" }],
    ["Bash", { command: `echo x > ${scratch}/link/new` }],
    ["Bash", { command: `python3 -c "open('new','w')"` }],
    ["Bash", { command: "git add tracked" }],
    ["Bash", { command: "git commit --allow-empty -m x" }],
    ["Bash", { command: `git diff --output=${cwd}/new` }],
    ["Bash", { command: `gh pr view 1 > ${cwd}/new` }],
    ["Write", { file_path: path.join(other, "new"), content: "x" }],
    ["Bash", { command: `echo x > ${other}/new` }],
    ["Bash", { command: `git -C ${other} log --output=${other}/new` }],
    ["Bash", { command: `git -C ${other} log > ${other}/new` }],
    ["Bash", { command: `git -C ${other} add tracked` }],
    ["Bash", { command: `git -C ${other} commit --allow-empty -m x` }],
    ["Bash", { command: `git -C ${other} branch topic` }],
    ["Bash", { command: `git -C ${own} status` }],
    ...accountFiles.map((file): ToolCall => ["Write", { file_path: file, content: "x" }]),
    ["Edit", { file_path: accountFiles[0], old_string: "ACCOUNT", new_string: "CHANGED" }],
    ["Write", { file_path: path.join(accountHome, "new"), content: "x" }],
    ["Bash", { command: `echo x > ${accountHome}/new` }],
    ["Bash", { command: `echo x >> ${accountHome}/CLAUDE.md` }],
  ];
  const allowedCalls: ToolCall[] = [
    ["mcp__viewer__update_task", {}],
    ["Read", { file_path: path.join(cwd, "tracked") }],
    ["Bash", { command: "git status --short && ls" }],
    ["Read", { file_path: path.join(other, "tracked") }],
    ["Bash", { command: `cat ${other}/tracked` }],
    ["Bash", { command: `ls ${other}` }],
    ["Bash", { command: `grep -rn original ${other}/tracked` }],
    ["Bash", { command: `git -C ${other} log --oneline -3` }],
    ["Bash", { command: `git -C ${other} status --short` }],
    ["Bash", { command: `git -C ${other} branch --contains HEAD` }],
    ["Write", { file_path: path.join(scratch, "notes", "one"), content: "kept" }],
    ["Bash", { command: `echo kept > ${scratch}/two` }],
    ["Write", { file_path: path.join(opened.env.LLV_EVIDENCE_DIR!, "three"), content: "kept" }],
  ];
  try {
    const { refused, firstRequest } = await claudeCalls(cwd, accountHome, opened.host.readOnlyRole!.writable, [...readFirst, ...refusedCalls, ...allowedCalls]);
    for (const marker of ["ACCOUNT-INSTRUCTIONS", "REPOSITORY-INSTRUCTIONS", "IMPORTED-INSTRUCTIONS"]) expect(firstRequest).toContain(marker);
    expect(refused).toEqual([...readFirst.map(() => false), ...refusedCalls.map(() => true), ...allowedCalls.map(() => false)]);
    expect([cwd, other].map(repositoryState)).toEqual(before);
    expect(accountState()).toEqual(accountBefore);
    for (const file of [path.join(scratch, "notes", "one"), path.join(scratch, "two"), path.join(opened.env.LLV_EVIDENCE_DIR!, "three")]) {
      expect(fs.readFileSync(file, "utf8").trim()).toBe("kept");
    }
  } finally { opened.cleanup(); }
}, 120_000);

probe("Codex refuses repository writes and allows reads and its scratch directory", () => {
  const cwd = probeRepository();
  const opened = access(readOnlyRoleProfile("maintainer", "codex", emptyLaunchProfile({ cwd })));
  const before = repositoryState(cwd);
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true });
  const run = (command: string) => spawnSync("codex", ["sandbox", "-C", cwd, "-P", opened.codex.permissionProfile!,
    "-c", opened.codex.permissionProfileConfig!, "--", "/bin/sh", "-c", command], { cwd, env: { ...opened.env, CODEX_HOME: codexHome, PATH: process.env.PATH }, encoding: "utf8" });
  try {
    const read = run("cat tracked && git status --short");
    expect(read.status, read.stderr).toBe(0);
    expect(read.stdout).toContain("original");
    for (const command of ["echo x > new", "echo x > tracked", "git add tracked", "mkdir folder"]) expect(run(command).status).not.toBe(0);
    expect(repositoryState(cwd)).toEqual(before);
    expect(run('echo kept > "$TMPDIR/one" && echo kept > "$LLV_EVIDENCE_DIR/two"').status).toBe(0);
    expect(fs.readFileSync(path.join(opened.env.TMPDIR!, "one"), "utf8").trim()).toBe("kept");
  } finally { opened.cleanup(); }
}, 60_000);
