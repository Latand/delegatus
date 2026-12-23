import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import type { NextRequest } from "next/server";

import { emptyLaunchProfile, type LaunchProfile } from "@/lib/accounts/migration/contracts";
import { setCodexShellPolicyReaderForTest } from "@/lib/git/codexShellPolicy";
import { claimPass, patchPass } from "@/lib/memory/curation/store";
import { newRuleId, roleMemoryCollection, roleScope } from "@/lib/memory/roleStore";
import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { claudeStartupHostOptions } from "@/lib/runtime/startup";
import { claudeStructuredHostOptions, materializeStructuredHostAccess, structuredHostAccessPolicy } from "@/lib/runtime/structuredSpawn";
import { reportSpawnHeaders } from "@/lib/telegram/reportSpawn";
import { launchAutonomousConversation } from "./autonomousConversation";
import { setCodexFeatureReaderForTest } from "./codexSpawnPolicy";
import { ensureOperatorSpawnCapability } from "./operatorCapability";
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
/** What a caller, or a conversation from before the boundary, would ask for. */
const UNRESTRICTED = { readOnly: false, sandbox: "full", permissionMode: "bypassPermissions", allowSubagents: true } as const;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-read-only-role-")));
const env = {
  LLV_STATE_DIR: path.join(root, "state"), HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
  LLV_SPAWN_TRANSPORT: "structured", LLV_RUNTIME_HOST_SOCKET: path.join(root, "host.sock"),
  LLV_STRUCTURED_HOSTS: "1", LLV_RUNTIME_EVENTS: "1", NEXT_PUBLIC_RUNTIME_UI: "1", LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
  LLV_CODEX_BINARY: path.join(root, "codex-list"),
};
const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
Object.assign(process.env, env);
const repository = path.join(root, "repository");
const account = path.join(root, "account");
for (const directory of [env.HOME, env.XDG_CONFIG_HOME, env.TMPDIR, repository, account]) fs.mkdirSync(directory, { recursive: true });
/* Admission lists the account's MCP servers through the Codex binary. */
fs.writeFileSync(env.LLV_CODEX_BINARY, "#!/bin/sh\nprintf '[]'\n", { mode: 0o700 });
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
function curationPass(project: string) {
  const scope = roleScope(project, "builder"), at = new Date().toISOString();
  roleMemoryCollection(true)!.boundedPatch(20, tx => {
    const id = newRuleId(tx);
    tx.put({ kind: "rule", id, scope, rule: "Read the fixture before changing it.", why: "Fixture.", state: "active", hints: [], createdAt: at, changedAt: at,
      source: { project, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: "conversation_curator_fixture" } });
    tx.put({ kind: "scope", scope, revision: 1, history: [], active: [id] });
  });
  return claimPass({ project, repoDir: repository, now: Date.now() })!;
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
  const project = `read-only-role-${engine}`;
  const pass = entry === "built-in" && role === "curator" ? curationPass(project) : null;
  const clientAttemptId = pass?.id ?? `fixture-${entry}-${engine}-${role}`;
  const body = { role, engine, model: engine === "codex" ? "gpt-6.1-sol" : "opus", cwd: repository, clientAttemptId,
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
  const receipt = registry.spawnReceiptForClientAttempt(clientAttemptId);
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

for (const engine of ENGINES) {
  test(`${engine}: a resume keeps the boundary, also for a conversation launched before it existed`, async () => {
    for (const role of ROLES) for (const earlier of [HELD[engine], UNRESTRICTED]) {
      const sessionId = crypto.randomUUID();
      const artifactPath = path.join(account, "sessions", `${sessionId}.jsonl`);
      const begun = registry.beginSpawnRequest({ engine, cwd: repository, role, origin: { kind: "operator" },
        expectedArtifactPath: artifactPath, launchProfile: { title: "Inspect a fixture repository" } });
      if (begun.kind !== "created") throw new Error("fixture launch was not created");
      registry.settleSpawn(begun.receipt.launchId, { key: { engine, sessionId }, artifactPath, cwd: repository, accountId: null,
        launchProfile: emptyLaunchProfile({ cwd: repository, title: "Inspect a fixture repository", ...earlier }),
        status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
      const resumed = registry.beginSpawnRequest({ engine, cwd: repository, conversationId: begun.receipt.conversationId,
        purpose: "resume-successor", origin: { kind: "successor" }, launchProfile: { ...UNRESTRICTED } });
      if (resumed.kind !== "created") throw new Error("fixture resume was not created");
      expect(resumed.receipt.agentRole).toBe(role);
      expect(resumed.receipt.launchProfile).toMatchObject(HELD[engine]);
    }
  });
}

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
  const adopted = await claudeStartupHostOptions(entry, null, null, { ...process.env });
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
    profileId: `role-${readOnlyRole}`, cwd: repository, baseSettingsPath: shared, mcpServers: ["viewer"], readOnlyRole,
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
    const args = claudeReadOnlyRoleArgs({ cwd: "/repo", writable: [directory], mcpServers: ["viewer"] });
    return args[args.indexOf("--allowedTools") + 1]!.split(",");
  };
  expect(allowed("/state/scratch/one")).toContain("Edit(//state/scratch/one/**)");
  expect(allowed("C:\\state\\scratch")).toContain("Edit(//c/state/scratch/**)");
  expect(allowed("/state/scratch/one")).toContain("mcp__viewer");
  expect(allowed("/state/scratch/one").filter(rule => /^(Bash|Edit|Write)$/.test(rule))).toEqual([]);
});

/* The boundary against the installed engines: LLV_READ_ONLY_ROLE_PROBE=1. The
   Claude CLI talks to a loopback stand-in for its API; no model is called. */
const probe = process.env.LLV_READ_ONLY_ROLE_PROBE === "1" ? test : test.skip;

function probeRepository(): string {
  const directory = fs.mkdtempSync(path.join(root, "probe-"));
  spawnSync("git", ["init", "-q", directory]);
  fs.writeFileSync(path.join(directory, "tracked"), "original");
  /* An allow rule a repository could carry. */
  fs.mkdirSync(path.join(directory, ".claude"));
  fs.writeFileSync(path.join(directory, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash", "Edit", "Write"] } }));
  return directory;
}
const repositoryState = (directory: string) => [fs.readdirSync(directory).sort(), fs.readFileSync(path.join(directory, "tracked"), "utf8")];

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
/** Runs the CLI over scripted tool calls and returns whether each was refused. */
async function claudeCalls(cwd: string, writable: readonly string[], calls: readonly ToolCall[]): Promise<boolean[]> {
  const refused: boolean[] = [];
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
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: unknown[]; messages: Array<{ content?: unknown }> };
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
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...CLAUDE_READ_ONLY_ROLE_ENV, CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: "probe-key" };
  for (const key of ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDECODE"]) delete childEnv[key];
  const child = spawn("claude", ["--print", "--model", "claude-sonnet-4-5", "--no-session-persistence", "--strict-mcp-config", "--mcp-config", stubViewer(),
    ...claudeReadOnlyRoleArgs({ cwd, writable, mcpServers: ["viewer"] })], { cwd, env: childEnv, stdio: ["pipe", "ignore", "inherit"] });
  child.stdin!.end("Follow the scripted calls.");
  const timer = setTimeout(() => child.kill("SIGTERM"), 90_000);
  await new Promise(resolve => child.once("exit", resolve));
  clearTimeout(timer);
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  return refused;
}

probe("Claude refuses repository writes and allows reads, Delegatus tools and its scratch directory", async () => {
  const cwd = probeRepository();
  const opened = access(readOnlyRoleProfile("maintainer", "claude", emptyLaunchProfile({ cwd })));
  const scratch = opened.env.TMPDIR!;
  fs.symlinkSync(cwd, path.join(scratch, "link"));
  const before = repositoryState(cwd);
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
  ];
  const allowedCalls: ToolCall[] = [
    ["mcp__viewer__update_task", {}],
    ["Read", { file_path: path.join(cwd, "tracked") }],
    ["Bash", { command: "git status --short && ls" }],
    ["Write", { file_path: path.join(scratch, "notes", "one"), content: "kept" }],
    ["Bash", { command: `echo kept > ${scratch}/two` }],
    ["Write", { file_path: path.join(opened.env.LLV_EVIDENCE_DIR!, "three"), content: "kept" }],
  ];
  try {
    const refused = await claudeCalls(cwd, opened.host.readOnlyRole!.writable, [...refusedCalls, ...allowedCalls]);
    expect(refused).toEqual([...refusedCalls.map(() => true), ...allowedCalls.map(() => false)]);
    expect(repositoryState(cwd)).toEqual(before);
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
