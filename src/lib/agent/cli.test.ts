import { agentPublicationIdentityEnv } from "@/lib/git/agentPublicationIdentity";
import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { setCodexShellPolicyReaderForTest } from "@/lib/git/codexShellPolicy";

import { resolveAttachCommand } from "./attachCommand";
import { viewerMcpServerEnv } from "./spawnPolicy";
import { parseCodexFeatures, setCodexFeatureReaderForTest } from "./codexSpawnPolicy";
import type { FileEntry } from "@/lib/types";
import { sessionOriginFor } from "./pluginAllowlist";
import { headlessCodexThreadConfig } from "@/lib/codexHeadlessConfig";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-cli-account-test-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
const OLD_HOME = process.env.LLV_CODEX_HOME;
const OLD_CLAUDE_HOME = process.env.LLV_CLAUDE_HOME;
const restorePolicyReader = setCodexShellPolicyReaderForTest(() => ({}));
const restoreFeatures = setCodexFeatureReaderForTest(() => parseCodexFeatures("multi_agent stable true\nmulti_agent_v2 stable false\ndaemon_auto_start stable true\nfuture_worker stable true"));
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");
process.env.LLV_CODEX_HOME = path.join(SANDBOX, "legacy");
process.env.LLV_CLAUDE_HOME = path.join(SANDBOX, "legacy-claude");

const { claudeEnvPrefix, freshSpecFor, freshSpawnSpec, resumeSpecFor, resumeSpecForSession, withSpawnCapability, prepareAgentPublicationSpec } = await import("./cli");
const { createManagedCodexAccount } = await import("@/lib/accounts/codex");
const { createManagedClaudeAccount } = await import("@/lib/accounts/claude");
const { saveTelegramSession, telegramConnectorTokenPath, telegramSessionPath } = await import("@/lib/telegram/sessionStore");

test("delegated Codex specs omit skills in terminal and structured launches; operator specs inherit", async () => {
  const home = path.join(SANDBOX, "skills-home");
  fs.mkdirSync(home, { recursive: true });
  for (const origin of [
    {}, { origin: { kind: "operator" } }, { agentRole: "builder" },
    { agentRole: "reviewer" }, { parentConversationId: "conversation_parent" },
    { origin: { kind: "agent" } },
  ]) {
    const delegated = sessionOriginFor(origin) === "delegated";
    const options = { codexHome: home, omitSkillsInstructions: delegated };
    const fresh = freshSpecFor("codex", SANDBOX, options);
    const sessionId = ["11111111", "1111", "4111", "8111", "111111111111"].join("-");
    const resumed = (await resumeSpecForSession("codex", sessionId, SANDBOX, home, fresh.launchProfile!))!;
    for (const spec of [fresh, resumed, await prepareAgentPublicationSpec(fresh)]) {
      expect(spec.command.includes("skills.include_instructions=false")).toBe(delegated);
      const profile = spec.launchProfile!;
      const config = headlessCodexThreadConfig({ config: { mcp_servers: {}, skills: { include_instructions: true } } },
        profile.allowSubagents, profile.mcpServers, profile.plugins, "stdio", [], profile.cleanMemory, profile.omitSkillsInstructions);
      expect(config.skills).toEqual(delegated ? { include_instructions: false } : undefined);
      const inherited = headlessCodexThreadConfig({ config: { mcp_servers: {}, skills: { include_instructions: true } } },
        profile.allowSubagents, profile.mcpServers, profile.plugins, "stdio", [], profile.cleanMemory);
      expect(config).toEqual(delegated ? { ...inherited, skills: { include_instructions: false } } : inherited);
      expect(profile.omitSkillsInstructions === true).toBe(delegated);
    }
    const entry: FileEntry = { path: "skills-rollout.jsonl", engine: "codex", root: "codex-sessions",
      name: "skills-rollout.jsonl", project: "viewer", title: "Skills launch",
      kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1,
      activity: "idle", proc: null, pid: null, model: null,
      pendingQuestion: null, waitingInput: null,
      durableLineage: { kind: "spawn", role: null, parentConversationId: null,
        depth: delegated ? 1 : 0, reviewsConversationId: null, memberships: [] } };
    for (const profile of [fresh.launchProfile!, { ...fresh.launchProfile!, omitSkillsInstructions: undefined }]) {
      const attached = await resolveAttachCommand(entry.path, {
        files: [entry], launchProfileForPath: () => profile,
        accountIdForPath: () => "account-a", accountLabelFor: () => "Account A",
        resumeSpecFor: (_root, _pathname, input) => resumeSpecForSession("codex", sessionId, SANDBOX, home, input),
      });
      expect(attached.ok).toBe(true);
      if (attached.ok) expect(attached.value.command.includes("skills.include_instructions=false")).toBe(delegated);
    }
  }
});

test("fresh and resumed terminal launches deny all native agent routes and future features", async () => {
  const home = path.join(SANDBOX, "legacy");
  fs.mkdirSync(path.join(home, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), "[mcp_servers]\n");
  const sessionId = randomUUID();
  const transcript = path.join(home, "sessions", `rollout-${sessionId}.jsonl`);
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd: SANDBOX } }) + "\n");
  const binary = path.join(SANDBOX, "codex-policy-mcp-stub");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[{\"name\":\"viewer\"}]'\n");
  fs.chmodSync(binary, 0o755);
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
  for (const allowed of [false, true]) {
    for (const spec of [freshSpecFor("codex", SANDBOX, { codexHome: home, allowSubagents: allowed }), await resumeSpecFor("codex-sessions", transcript, { allowSubagents: allowed })]) {
      expect(spec?.command).toContain("--no-daemon");
      expect(spec?.command).toContain(`agents.enabled=${allowed}`);
      expect(spec?.command).toContain("features.hooks=true");
      expect(spec?.command).toContain("hooks.PreToolUse=");
      expect(spec?.command).toContain("LLV_MANAGED_PROCESS_CLEANUP_DENY=1");
      expect(spec?.command.replaceAll("'", "")).toContain('-c approvals_reviewer="user"');
      for (const feature of ["multi_agent", "multi_agent_v2", "future_worker"]) {
        const normalized = spec?.command.replace(/'/g, "");
        expect(normalized?.includes(`--disable ${feature}`)).toBe(!allowed);
      }
    }
  }
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("a granted terminal launch names its account's reviewer whenever it may ask", async () => {
  const sessionId = randomUUID();
  const project = path.join(SANDBOX, "reviewer-project");
  fs.mkdirSync(path.join(project, ".codex"), { recursive: true });
  const binary = path.join(SANDBOX, "codex-reviewer-stub");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[]'\n");
  fs.chmodSync(binary, 0o755);
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
  for (const [name, account, other] of [["reviewer-none", null, "auto_review"], ["reviewer-user", "user", "auto_review"], ["reviewer-auto", "auto_review", "user"]] as const) {
    const home = path.join(SANDBOX, name);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, "config.toml"), account ? `approvals_reviewer = "${account}"\n` : "");
    fs.writeFileSync(path.join(project, ".codex", "config.toml"), `approvals_reviewer = "${other}"\n`);
    const reviewers = (spec: { command: string } | null) => [...(spec?.command ?? "missing").matchAll(/ '?-c'? '(approvals_reviewer=[^']*)'/g)].map((match) => match[1]);
    const granted = [`approvals_reviewer="${account ?? "user"}"`];
    // A fresh terminal puts no approval policy on its command line, even read-only.
    for (const readOnly of [false, true]) {
      const spec = freshSpecFor("codex", project, { codexHome: home, allowSubagents: true, readOnly });
      expect(spec?.command).not.toContain("--ask-for-approval");
      expect(reviewers(spec)).toEqual(granted);
    }
    expect(reviewers(freshSpecFor("codex", project, { codexHome: home, allowSubagents: false }))).toEqual(['approvals_reviewer="user"']);
    // "default" is not a Codex policy, so the resumed terminal gets none.
    for (const permissionMode of ["on-request", "untrusted", "never", "default", undefined]) {
      expect(reviewers(await resumeSpecForSession("codex", sessionId, project, home, { allowSubagents: true, permissionMode })))
        .toEqual(permissionMode === "never" ? [] : granted);
      expect(reviewers(await resumeSpecForSession("codex", sessionId, project, home, { allowSubagents: false, permissionMode })))
        .toEqual(['approvals_reviewer="user"']);
    }
  }
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("an account reviewer value cannot leave its shell argument", async () => {
  const home = path.join(SANDBOX, "reviewer-quoting");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), `approvals_reviewer = "x'; echo injected; $(echo sub) '"\n`);
  // The real CLI refuses this config before a command exists; the stub does not.
  const binary = path.join(SANDBOX, "codex-reviewer-quoting-stub");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[]'\n");
  fs.chmodSync(binary, 0o755);
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  let spec: Awaited<ReturnType<typeof resumeSpecForSession>>;
  try { spec = await resumeSpecForSession("codex", randomUUID(), SANDBOX, home, { allowSubagents: true }); }
  finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
  const reviewer = spec!.command.slice(spec!.command.indexOf(" -c 'approvals_reviewer=")).trim();
  const printed = Bun.spawnSync(["bash", "-c", `( printf '%s\\n' ${reviewer}`]).stdout.toString().split("\n");
  expect(printed[1]).toBe(`approvals_reviewer="x'; echo injected; $(echo sub) '"`);
});

for (const engine of ["claude", "codex"] as const) for (const mode of ["fresh", "resume"] as const) test(`admitted ${engine} ${mode} terminal installs separate memory context with the receipt capability`, async () => {
  const previousCapability = process.env.LLV_SPAWN_CAPABILITY;
  delete process.env.LLV_SPAWN_CAPABILITY;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    expect(request.headers.get("x-llv-spawn-capability")).toBe("a".repeat(43));
    const input = await request.json();
    return Response.json({ block: input.delegatus_confirm ? "" : "Synthetic terminal memory context" });
  } });
  try {
  const home = path.join(SANDBOX, `memory-${engine}-${mode}`); fs.mkdirSync(home, { recursive: true });
  const native = engine === "claude" ? "CLAUDE.md" : "memory.md";
  fs.writeFileSync(path.join(home, native), "Synthetic native memory stays intact.");
  const { resumeSpecForSession } = await import("./cli");
  const spec = mode === "fresh" ? freshSpecFor(engine, SANDBOX, { claudeConfigDir: home, codexHome: home, deferClaudeSpawnPolicy: true })
    : (await resumeSpecForSession(engine, ["12345678", "1234", "1234", "1234", "123456789abc"].join("-"), SANDBOX, home))!;
  const admitted = withSpawnCapability(spec, "a".repeat(43), { ...process.env, LLV_VIEWER_PORT: String(server.port) });
  let hook: { command: string; additionalContextLimit: number };
  if (engine === "codex") {
    expect(fs.existsSync(path.join(home, "hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(home, "config.toml"))).toBe(false);
    const script = [...new Bun.Glob(".llv/hooks/memory-launch-*.mjs").scanSync({ cwd: home, absolute: true, dot: true })][0];
    expect(script).toBeDefined();
    hook = { command: `bun ${JSON.stringify(script)}`, additionalContextLimit: 40000 };
    expect(admitted.command).toContain("hooks.UserPromptSubmit=");
    expect(admitted.command).toContain("/<session-flags>/config.toml:user_prompt_submit:0:0");
  } else {
    const settings = (await import("./spawnPolicy")).claudeSpawnPolicyPaths(home, mode === "fresh" ? path.basename(spec.transcript!, ".jsonl") : "resume-12345678-1234-1234-1234-123456789abc").settingsPath;
    hook = JSON.parse(fs.readFileSync(settings, "utf8")).hooks.UserPromptSubmit.flatMap((g: { hooks: Array<{ command: string }> }) => g.hooks).find((h: { command: string }) => h.command.includes("shared-memory"));
  }
  expect(hook).toBeDefined();
  expect(hook.additionalContextLimit).toBe(40000);
  expect(admitted.command).toContain("LLV_SPAWN_CAPABILITY");
  const proc = Bun.spawn(["bash", "-c", hook.command], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, LLV_SPAWN_CAPABILITY: "a".repeat(43) } });
  proc.stdin.write(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "synthetic-session", prompt: "Synthetic terminal operator prompt" })); proc.stdin.end();
  expect(await proc.exited).toBe(0);
  expect(JSON.parse(await new Response(proc.stdout).text())).toEqual({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "Synthetic terminal memory context" } });
  expect(fs.readFileSync(path.join(home, native), "utf8")).toBe("Synthetic native memory stays intact.");
  } finally { server.stop(true); if (previousCapability === undefined) delete process.env.LLV_SPAWN_CAPABILITY; else process.env.LLV_SPAWN_CAPABILITY = previousCapability; }
});

afterAll(() => {
  restorePolicyReader();
  restoreFeatures();
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  if (OLD_HOME === undefined) delete process.env.LLV_CODEX_HOME;
  else process.env.LLV_CODEX_HOME = OLD_HOME;
  if (OLD_CLAUDE_HOME === undefined) delete process.env.LLV_CLAUDE_HOME;
  else process.env.LLV_CLAUDE_HOME = OLD_CLAUDE_HOME;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function replaceCodexLaunch(command: string, replacement: string): string {
  const start = command.indexOf("env -u LLV_TOKEN");
  if (start === -1) throw new Error("Codex launch boundary is missing");
  const suffix = command.slice(start).match(/(?:\s+\))+\s*$/)?.[0] ?? "";
  return command.slice(0, start) + replacement + suffix;
}

test("fresh Codex commands fix CODEX_HOME in the typed shell command", () => {
  const home = path.join(SANDBOX, "account with space");
  fs.mkdirSync(home, { recursive: true });
  const spec = freshSpecFor("codex", SANDBOX, { codexHome: home });

  expect(spec.command).toStartWith(`( unset LLV_TELEGRAM_MCP_TOKEN; env -u LLV_TOKEN -u LLV_TELEGRAM_MCP_TOKEN -u DELEGATUS_TOKEN -u LLV_OPERATOR_TOKEN -u DELEGATUS_OPERATOR_TOKEN CODEX_HOME='${home}' `);
  expect(spec.command).toContain("codex");
  expect(spec.command).toContain("'--disable' 'multi_agent'");
  expect(spec.launchProfile?.allowSubagents).toBe(false);
});

test("plain Codex launch flags preserve restrictive shell policy and pin the Git identity", async () => {
  let probes = 0;
  const restore = setCodexShellPolicyReaderForTest(() => {
    probes += 1;
    return { include_only: ["PATH", "HOME"], set: { GIT_AUTHOR_EMAIL: "unsafe" } };
  });
  const binary = path.join(SANDBOX, "publication-codex-list");
  fs.writeFileSync(binary, '#!/bin/sh\nprintf "[]"\n', { mode: 0o700 });
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const unprepared = freshSpecFor("codex", SANDBOX, { codexHome: path.join(SANDBOX, "legacy") });
    expect(probes).toBe(0);
    const spec = await prepareAgentPublicationSpec(unprepared);
    expect(probes).toBe(1);
    for (const [key, value] of Object.entries(controllerCommitIdentityEnv())) {
      expect(spec.command).toContain(`shell_environment_policy.set.${key}=${JSON.stringify(value)}`);
    }
    const storageKeys = ["TMPDIR", "LLV_EVIDENCE_DIR"].filter(key => process.env[key] !== undefined);
    expect(spec.command).toContain(`shell_environment_policy.include_only=${JSON.stringify([...new Set(["PATH", "HOME", ...Object.keys(agentPublicationIdentityEnv(process.env)), ...storageKeys])])}`);
  } finally {
    restore();
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("Telegram grants load the connector token only into granted CLI processes", () => {
  const codexHome = path.join(SANDBOX, "telegram-token-codex");
  const claudeHome = path.join(SANDBOX, "telegram-token-claude");
  const binary = path.join(SANDBOX, "codex-telegram-list");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(claudeHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "config.toml"), [
    "[mcp_servers.viewer]",
    'command = "viewer-mcp"',
    "[mcp_servers.telegram]",
    'url = "http://127.0.0.1:8809/mcp"',
    'bearer_token_env_var = "LLV_TELEGRAM_MCP_TOKEN"',
    "",
  ].join("\n"));
  fs.writeFileSync(path.join(claudeHome, ".claude.json"), JSON.stringify({
    mcpServers: {
      viewer: { type: "stdio", command: "viewer-mcp" },
      telegram: {
        type: "http",
        url: "http://127.0.0.1:8809/mcp",
        headers: { [["Author", "ization"].join("")]: ["Bear", "er ${LLV_TELEGRAM_MCP_TOKEN}"].join("") },
      },
    },
  }));
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[{\"name\":\"viewer\"},{\"name\":\"telegram\"}]'\n");
  fs.chmodSync(binary, 0o755);
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const codexGranted = freshSpecFor("codex", SANDBOX, { codexHome, mcpServers: ["telegram"] });
    const claudeGranted = freshSpecFor("claude", SANDBOX, { claudeConfigDir: claudeHome, mcpServers: ["telegram"] });
    const codexDelegated = freshSpecFor("codex", SANDBOX, { codexHome });
    const claudeDelegated = freshSpecFor("claude", SANDBOX, { claudeConfigDir: claudeHome });

    for (const spec of [codexGranted, claudeGranted]) {
      expect(spec.command).toContain('LLV_TELEGRAM_MCP_TOKEN="$(');
      expect(spec.command).toContain("telegram-session-reader.mjs");
      expect(spec.launchProfile?.mcpServers).toEqual(["viewer", "telegram"]);
    }
    for (const spec of [codexDelegated, claudeDelegated]) {
      expect(spec.command).toContain("unset LLV_TELEGRAM_MCP_TOKEN");
      expect(spec.command).not.toContain("telegram-session-reader.mjs");
      expect(spec.launchProfile?.mcpServers).toEqual(["viewer"]);
    }

    const tokenPrefix = replaceCodexLaunch(codexGranted.command, "true");
    const beforeEnrollment = Bun.spawnSync(["sh", "-c", tokenPrefix], {
      cwd: SANDBOX,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(beforeEnrollment.stderr.toString()).toBe("");
    expect(beforeEnrollment.exitCode).toBe(0);

    const tokenIsExported = () => {
      const probe = `${JSON.stringify(process.execPath)} -e 'process.exit(process.env.LLV_TELEGRAM_MCP_TOKEN ? 42 : 0)'`;
      const command = replaceCodexLaunch(codexGranted.command, probe);
      return Bun.spawnSync(["sh", "-c", command], { cwd: SANDBOX, env: process.env, stdout: "pipe", stderr: "pipe" }).exitCode === 42;
    };

    fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
    const capability = "D".repeat(43);
    const wrapped = withSpawnCapability(codexGranted, capability);
    const capabilityOnlyProbe = `${JSON.stringify(process.execPath)} -e 'process.exit(!process.env.LLV_TELEGRAM_MCP_TOKEN && process.env.LLV_SPAWN_CAPABILITY === ${JSON.stringify(capability)} ? 0 : 1)'`;
    const capabilityOnlyCommand = replaceCodexLaunch(wrapped.command, capabilityOnlyProbe);
    expect(Bun.spawnSync(["sh", "-c", capabilityOnlyCommand], { cwd: SANDBOX, env: {}, stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0);

    saveTelegramSession("1ApWapzMBu4placeholder-not-a-real-session");
    expect(tokenIsExported()).toBe(true);

    const environmentProbe = `${JSON.stringify(process.execPath)} -e 'process.exit(process.env.LLV_TELEGRAM_MCP_TOKEN && process.env.LLV_SPAWN_CAPABILITY === ${JSON.stringify(capability)} ? 0 : 1)'`;
    const wrappedCommand = replaceCodexLaunch(wrapped.command, environmentProbe);
    const wrappedResult = Bun.spawnSync(["sh", "-c", wrappedCommand], { cwd: SANDBOX, env: {}, stdout: "pipe", stderr: "pipe" });
    expect(wrappedResult.exitCode).toBe(0);
    const clearedProbe = `${JSON.stringify(process.execPath)} -e 'process.exit(!process.env.LLV_TELEGRAM_MCP_TOKEN && !process.env.LLV_SPAWN_CAPABILITY ? 0 : 1)'`;
    const scopedResult = Bun.spawnSync(["sh", "-c", `${wrappedCommand}; ${clearedProbe}`], { cwd: SANDBOX, env: {}, stdout: "pipe", stderr: "pipe" });
    expect(scopedResult.exitCode).toBe(0);

    const validSession = fs.readFileSync(telegramSessionPath());
    fs.rmSync(telegramSessionPath());
    expect(tokenIsExported()).toBe(false);

    fs.writeFileSync(telegramSessionPath(), "{broken", { mode: 0o600 });
    expect(tokenIsExported()).toBe(false);

    const externalSession = path.join(SANDBOX, "external-session.json");
    fs.writeFileSync(externalSession, validSession, { mode: 0o600 });
    fs.rmSync(telegramSessionPath());
    fs.symlinkSync(externalSession, telegramSessionPath());
    expect(tokenIsExported()).toBe(false);

    fs.rmSync(telegramSessionPath());
    fs.writeFileSync(telegramSessionPath(), validSession, { mode: 0o644 });
    fs.chmodSync(telegramSessionPath(), 0o644);
    expect(fs.statSync(telegramSessionPath()).mode & 0o777).toBe(0o644);
    expect(tokenIsExported()).toBe(false);

    fs.chmodSync(telegramSessionPath(), 0o600);
    fs.writeFileSync(telegramConnectorTokenPath(), "C".repeat(43) + "\n", { mode: 0o600 });
    expect(tokenIsExported()).toBe(false);
  } finally {
    fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("fresh tmux Codex commands enable only servers inside the grant bound", () => {
  const home = path.join(SANDBOX, "codex-mcp-runtime");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), [
    "[mcp_servers.viewer]",
    'command = "viewer-mcp"',
    "[mcp_servers.agent-browser]",
    'command = "browser-mcp"',
    "[mcp_servers.unrelated]",
    'command = "unrelated-mcp"',
    "",
  ].join("\n"));

  const spec = freshSpecFor("codex", SANDBOX, {
    codexHome: home,
    mcpServers: ["agent-browser"],
  });

  /* A configured server outside the grant bound stays disabled however the
     allowlist names it (issue #739); Viewer is the only enabled surface. */
  expect(spec.command).toContain("'mcp_servers.viewer.enabled=true'");
  expect(spec.command).toContain("'mcp_servers.agent-browser.enabled=false'");
  expect(spec.command).toContain("'mcp_servers.unrelated.enabled=false'");
  expect(spec.launchProfile?.mcpServers).toEqual(["viewer"]);
});

test("fresh tmux Codex defaults disable every configured server outside Viewer", () => {
  const home = path.join(SANDBOX, "codex-mcp-default");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), [
    "[mcp_servers.viewer]",
    'command = "viewer-mcp"',
    "[mcp_servers.agent-browser]",
    'command = "browser-mcp"',
    "",
  ].join("\n"));

  const spec = freshSpecFor("codex", SANDBOX, { codexHome: home });

  expect(spec.command).toContain("'mcp_servers.viewer.enabled=true'");
  expect(spec.command).toContain("'mcp_servers.agent-browser.enabled=false'");
  expect(spec.launchProfile?.mcpServers).toEqual(["viewer"]);
});

test("tmux Codex enumerates MCP servers from the launched working directory", () => {
  const home = path.join(SANDBOX, "codex-mcp-cwd");
  const cwd = path.join(SANDBOX, "codex-project");
  const binary = path.join(SANDBOX, "codex-mcp-list-cwd");
  const marker = path.join(SANDBOX, "codex-mcp-list.pwd");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), "[mcp_servers.viewer]\ncommand = \"viewer-mcp\"\n");
  fs.writeFileSync(binary, `#!/bin/sh\npwd > ${JSON.stringify(marker)}\nprintf '[{"name":"viewer"},{"name":"project-sentinel"}]'\n`);
  fs.chmodSync(binary, 0o755);
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const spec = freshSpecFor("codex", cwd, { codexHome: home });
    expect(fs.readFileSync(marker, "utf8").trim()).toBe(cwd);
    expect(spec.command).toContain("'mcp_servers.project-sentinel.enabled=false'");
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("fresh and resumed tmux Codex enumerate project and system MCP servers when user config is absent", async () => {
  const home = process.env.LLV_CODEX_HOME!;
  const cwd = path.join(SANDBOX, "codex-project-only");
  const binary = path.join(SANDBOX, "codex-mcp-list-project-only");
  const marker = path.join(SANDBOX, "codex-mcp-list-project-only.called");
  fs.mkdirSync(home, { recursive: true });
  fs.rmSync(path.join(home, "config.toml"), { force: true });
  fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), [
    "[mcp_servers.project-sentinel]",
    'command = "project-mcp"',
    "",
  ].join("\n"));
  const transcript = path.join(home, "sessions", "2026", "07", "23", "rollout-019fa1b2-c3d4-0567-8899-aabbccddeeff.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");
  fs.writeFileSync(binary, `#!/bin/sh\nprintf called > ${JSON.stringify(marker)}\nprintf '[{"name":"project-sentinel"},{"name":"system-sentinel"}]'\n`);
  fs.chmodSync(binary, 0o755);
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const spec = freshSpecFor("codex", cwd, { codexHome: home });
    expect(fs.existsSync(marker)).toBeTrue();
    expect(spec.command).toContain("'mcp_servers.project-sentinel.enabled=false'");
    expect(spec.command).toContain("'mcp_servers.system-sentinel.enabled=false'");
    const resumed = await resumeSpecFor("codex-sessions", transcript);
    expect(resumed?.command).toContain("'mcp_servers.project-sentinel.enabled=false'");
    expect(resumed?.command).toContain("'mcp_servers.system-sentinel.enabled=false'");
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("finding 1: attach enumerates MCP servers at the RECORDED project cwd even when the transcript head sniffs to $HOME", async () => {
  const home = process.env.LLV_CODEX_HOME!;
  const project = path.join(SANDBOX, "finding1-recorded-project");
  const binary = path.join(SANDBOX, "codex-mcp-list-finding1");
  const marker = path.join(SANDBOX, "codex-mcp-list-finding1.pwd");
  fs.mkdirSync(home, { recursive: true });
  fs.rmSync(path.join(home, "config.toml"), { force: true });
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(home, "sessions", "2026", "07", "24", "rollout-019fa1b2-c3d4-0567-8899-aabbccddef01.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  /* EMPTY transcript head — no recorded cwd — so the resume spec's own sniff
     falls back to $HOME. The recorded project cwd must still drive enumeration. */
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: {} }) + "\n");
  /* The stub records the directory `codex mcp list` actually ran in, and reports
     one project-scoped server beyond viewer. */
  fs.writeFileSync(binary, `#!/bin/sh\npwd > ${JSON.stringify(marker)}\nprintf '[{"name":"viewer"},{"name":"project-sentinel"}]'\n`);
  fs.chmodSync(binary, 0o755);
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const file = {
      path: transcript, root: "codex-sessions", name: path.basename(transcript), project: "proj", title: "t",
      engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1, size: 1, activity: "idle",
      proc: null, pid: null, model: null, effort: null, fast: false, pendingQuestion: null, waitingInput: null,
      cwd: project,
    } as unknown as FileEntry;
    const res = await resolveAttachCommand(transcript, {
      files: [file],
      resumeSpecFor,
      accountIdForPath: () => "terra",
      accountLabelFor: (engine, id) => `${id} · ${engine}`,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      /* Enumeration ran in the RECORDED project dir (finding 1). */
      expect(fs.realpathSync(fs.readFileSync(marker, "utf8").trim())).toBe(fs.realpathSync(project));
      expect(res.value.cwd).toBe(project);
      /* Every enumerated project server gets an explicit allowlist override: the
         default allowlist is viewer-only, so viewer is enabled and the project
         server is disabled — computed against the recorded-cwd enumeration. */
      expect(res.value.command).toContain("'mcp_servers.viewer.enabled=true'");
      expect(res.value.command).toContain("'mcp_servers.project-sentinel.enabled=false'");
    }
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

function mcpProbe(binary: string, listing: string, table: unknown) {
  fs.writeFileSync(binary, `#!${process.execPath}
import { createInterface } from "node:readline";
if (process.argv.includes("list")) { ${listing} }
if (!process.argv.includes("features.plugins=false") || !process.argv.includes("app-server")) process.exit(2);
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (!request.id) continue;
  const config = { mcp_servers: ${JSON.stringify(table)} };
  const result = request.method === "initialize" ? {} :
    request.method === "config/read" && request.params.cwd === process.cwd() ? { config } : {};
  console.log(JSON.stringify({ id: request.id, result }));
}
`, { mode: 0o700 });
}

test("noisy listing and a rejected native configuration keep only safe diagnostics", async () => {
  const binary = path.join(SANDBOX, "reject-config");
  fs.writeFileSync(binary, `#!${process.execPath}
import { createInterface } from "node:readline";
if (process.argv.includes("list")) { console.log("noise []"); process.exit(0); }
console.error(process.cwd() + " private-setting");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id) console.log(JSON.stringify(method === "initialize" ? { id, result: {} } :
    { id, error: { code: -32603, message: "invalid config.toml private-setting" } }));
}
`, { mode: 0o700 });
  const previous = process.env.LLV_CODEX_BINARY;
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  process.env.LLV_CODEX_BINARY = binary;
  try {
    await expect(freshSpawnSpec("codex", SANDBOX, { codexHome: SANDBOX })).rejects.toMatchObject({ reason: "config" });
    const output = warnings.mock.calls.flat().join(" ");
    expect(output).toContain("reason=config stderr=[redacted] native exit=");
    expect(output).not.toContain(SANDBOX);
    expect(output).not.toContain("private-setting");
  } finally {
    warnings.mockRestore();
    if (previous === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previous;
  }
});

test("listing, native recovery and feature timeouts leave concurrent requests responsive", async () => {
  const binary = path.join(SANDBOX, "slow-probes");
  const home = process.env.LLV_CODEX_HOME!;
  const session = ["11111111", "2222", "4333", "8444", "555555555555"].join("-");
  const transcript = path.join(home, "sessions", "rollout-" + session + ".jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd: home } }));
  for (const dir of ["listing", "bridge", "features"]) fs.mkdirSync(path.join(SANDBOX, dir));
  fs.writeFileSync(binary, `#!${process.execPath}
import { createInterface } from "node:readline";
const slow = process.argv.includes("features") || process.cwd().endsWith("listing") && process.argv.includes("list") ||
  process.cwd().endsWith("bridge") && process.argv.includes("app-server");
if (slow) await Bun.sleep(20000);
if (process.cwd().endsWith("listing")) process.exit(1);
if (process.argv.includes("list")) { console.log("noise []"); process.exit(0); }
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id) console.log(JSON.stringify({ id, result: method === "initialize" ? {} : { config: { mcp_servers: {} } } }));
}
`, { mode: 0o700 });
  const previous = process.env.LLV_CODEX_BINARY;
  const restore = setCodexFeatureReaderForTest(undefined);
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const started = performance.now();
    let last = started, longest = 0;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    };
    const timer = setInterval(tick, 25);
    const results = await Promise.allSettled([
      resumeSpecFor("codex-sessions", transcript, { cwd: path.join(SANDBOX, "bridge") }),
      resumeSpecForSession("codex", session, path.join(SANDBOX, "listing"), home),
      freshSpawnSpec("codex", path.join(SANDBOX, "features"), { codexHome: home }),
    ]);
    clearInterval(timer);
    tick();
    expect(longest).toBeLessThan(2000);
    for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { reason: "timeout" } });
  } finally {
    restore();
    if (previous === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previous;
  }
}, 30000);

test("fresh and resumed Codex recover project servers through config/read after a listing failure", async () => {
  const home = process.env.LLV_CODEX_HOME!;
  const cwd = path.join(SANDBOX, "codex-enumeration-failure");
  const binary = path.join(SANDBOX, "codex-mcp-list-no-user-failure");
  const transcript = path.join(home, "sessions", "2026", "07", "23", "rollout-019fa1b2-c3d4-0567-8899-aabbccddee00.jsonl");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.rmSync(path.join(home, "config.toml"), { force: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd } }) + "\n");
  mcpProbe(binary, 'console.error("Error: failed to load config private-value"); process.exit(9)', { viewer: {}, project: {}, "other.one": { command: "private-program" }, "other.two": { url: "private-address" } });
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const options = { codexHome: home, mcpServers: ["project"] };
    for (const spec of [freshSpecFor("codex", cwd, options), await freshSpawnSpec("codex", cwd, options),
      await resumeSpecFor("codex-sessions", transcript, options)]) {
      expect(spec?.command).toContain("mcp_servers.viewer.enabled=true");
      expect(spec?.command).toContain("mcp_servers.project.enabled=false");
      expect(spec?.command).toContain('mcp_servers={"other.one"={enabled=false,command="false"},"other.two"={enabled=false,url="http://127.0.0.1:1"}}');
      expect(spec?.command).not.toContain("private-program");
      expect(spec?.command).not.toContain("private-address");
    }
    for (const directory of [cwd, SANDBOX]) {
      const resumed = await resumeSpecFor("codex-sessions", transcript, { ...options, cwd: directory });
      expect(resumed?.command).toContain(" --cd '" + directory + "'");
      expect(resumed?.command).toContain("mcp_servers.project.enabled=false");
    }
    const log = warnings.mock.calls.flat().join(" ");
    expect(log).toContain("exit=9");
    expect(log).toContain("failed to load config");
    expect(log).not.toContain("private-value");
  } finally {
    warnings.mockRestore();
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("invalid JSON uses all native layers and an unreadable second source never grants access", () => {
  const home = path.join(SANDBOX, "codex-mcp-invalid-native-output");
  const binary = path.join(SANDBOX, "codex-mcp-list-invalid-output");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), [
    "[mcp_servers.viewer]",
    'command = "viewer-mcp"',
    "[mcp_servers.unrelated]",
    'command = "unrelated-mcp"',
    "",
  ].join("\n"));
  mcpProbe(binary, 'console.log("banner []"); process.exit(0)', { viewer: {}, unrelated: {}, project: {} });
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const command = freshSpecFor("codex", SANDBOX, { codexHome: home }).command;
    expect(command).toContain("mcp_servers.project.enabled=false");
    expect(command).toContain("mcp_servers.unrelated.enabled=false");
    mcpProbe(binary, "process.exit(1)", null);
    expect(() => freshSpecFor("codex", SANDBOX, { codexHome: home })).toThrow("Codex launch check failed");
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

test("fresh tmux Claude uses its exclusive native MCP file", () => {
  const home = path.join(SANDBOX, "claude-mcp-runtime");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
    mcpServers: {
      viewer: { type: "stdio", command: "viewer-mcp" },
      "agent-browser": { type: "stdio", command: "browser-mcp" },
      unrelated: { type: "stdio", command: "unrelated-mcp" },
    },
  }));

  const spec = freshSpecFor("claude", "/repo", {
    claudeConfigDir: home,
    claudeProjectsDir: path.join(home, "projects"),
    mcpServers: ["agent-browser"],
  });
  const sessionId = path.basename(spec.transcript!, ".jsonl");
  const mcpConfigPath = path.join(home, ".llv", "spawn-mcp", `${sessionId}.json`);

  /* The per-spawn file carries exactly the granted surface; a configured
     server the allowlist names but the bound excludes is not copied (#739). */
  expect(spec.command).toContain(`'--strict-mcp-config' '--mcp-config' '${mcpConfigPath}'`);
  expect(JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"))).toEqual({ mcpServers: {
    viewer: { type: "stdio", command: "viewer-mcp", env: viewerMcpServerEnv() },
  } });
  expect(spec.launchProfile?.mcpServers).toEqual(["viewer"]);
});

test("a resume rebuilds its command from the re-bounded grant, not the stored list", async () => {
  const home = process.env.LLV_CLAUDE_HOME!;
  const transcript = path.join(home, "projects", "-repo", "019fa1b2-c3d4-0567-8899-aabbccddef77.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ cwd: SANDBOX }) + "\n");
  /* A legacy home keeps its MCP state beside the home directory, which is where
     the resume path reads the registered definitions from. */
  fs.writeFileSync(path.join(path.dirname(home), ".claude.json"), JSON.stringify({
    mcpServers: {
      viewer: { type: "stdio", command: "viewer-mcp" },
      slack: { type: "stdio", command: "slack-mcp" },
    },
  }));

  /* Launch profiles are durable and editable by hand, so a resume renders from
     the re-validated grant instead of throwing or trusting storage (#739). */
  const resumed = await resumeSpecFor("claude-projects", transcript, {
    mcpServers: ["viewer", "slack"],
  });
  const mcpConfigPath = resumed!.command.match(/'--mcp-config' '([^']+)'/)![1]!;

  expect(resumed?.launchProfile?.mcpServers).toEqual(["viewer"]);
  expect(JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"))).toEqual({ mcpServers: {
    viewer: { type: "stdio", command: "viewer-mcp", env: viewerMcpServerEnv() },
  } });
});

test("allowSubagents enables Codex multi-agent for fresh and resumed launches", async () => {
  const transcript = path.join(SANDBOX, "legacy", "sessions", "2026", "07", "14", "rollout-019f5f2f-743a-7f23-7773-3cf2dd4b4168.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd: SANDBOX } }) + "\n");

  const fresh = freshSpecFor("codex", SANDBOX, { allowSubagents: true });
  const resumed = await resumeSpecFor("codex-sessions", transcript, { allowSubagents: true });

  expect(fresh.command).not.toContain("--disable");
  expect(fresh.launchProfile?.allowSubagents).toBe(true);
  expect(resumed?.command).not.toContain("--disable multi_agent");
  expect(resumed?.launchProfile?.allowSubagents).toBe(true);
});

test("Viewer spawn capability is scoped into the launched agent command", () => {
  const capability = "A".repeat(43);
  const spec = withSpawnCapability(freshSpecFor("claude", SANDBOX), capability);

  expect(spec.command).toStartWith(`( LLV_SPAWN_CAPABILITY='${capability}'; export LLV_SPAWN_CAPABILITY; `);
  expect(spec.launchProfile?.cwd).toBe(SANDBOX);
});

test.each([false, true])("plain spawned commands inherit the public-safe Git identity (configured: %s)", (configured) => {
  const email = [configured ? "no-reply" : "noreply", configured ? "build.example.invalid" : "delegatus.invalid"].join("@");
  const name = configured ? "Build Agent's Tools" : "Delegatus";
  const spec = withSpawnCapability({
    engine: "claude", cwd: SANDBOX, windowName: "fixture",
    command: "printf '%s\\n' \"$GIT_AUTHOR_NAME\" \"$GIT_AUTHOR_EMAIL\" \"$GIT_COMMITTER_NAME\" \"$GIT_COMMITTER_EMAIL\"",
  }, "A".repeat(43), { NODE_ENV: "test", ...(configured ? { DELEGATUS_PUBLICATION_NAME: name, DELEGATUS_PUBLICATION_EMAIL: email } : {}) });
  const result = Bun.spawnSync(["sh", "-c", spec.command], {
    env: { PATH: process.env.PATH, GIT_AUTHOR_NAME: "Inherited", GIT_AUTHOR_EMAIL: ["personal", "example.invalid"].join("@") },
    stdout: "pipe", stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe([name, email, name, email].join("\n"));
});

test("Claude commands do not gain Codex environment assignments", () => {
  const spec = freshSpecFor("claude", "/repo", { codexHome: path.join(SANDBOX, "unused") });

  expect(spec.command).not.toContain("CODEX_HOME=");
  expect(spec.command).toContain(`'--settings' '${JSON.stringify({ env: agentPublicationIdentityEnv(process.env) }).replaceAll("'", "'\\''")}'`);
});

test("fresh read-only Claude commands accept a non-interactive permission mode", () => {
  const spec = freshSpecFor("claude", "/repo", { readOnly: true, permissionMode: "dontAsk" });

  expect(spec.command).toContain("'--permission-mode' 'dontAsk'");
  expect(spec.command).toContain("'--disallowedTools' 'Edit,Write,NotebookEdit'");
  expect(spec.launchProfile).toMatchObject({ readOnly: true, permissionMode: "dontAsk" });
});

test("Codex resume derives its owning account home from the transcript path", async () => {
  const transcript = path.join(SANDBOX, "legacy", "sessions", "2026", "07", "09", "rollout-019f423a-d6e9-7903-7597-3e676b6ff3d4.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd: SANDBOX } }) + "\n");
  fs.writeFileSync(path.join(SANDBOX, "legacy", "config.toml"), [
    "[mcp_servers.viewer]",
    'command = "viewer-mcp"',
    "[mcp_servers.unrelated]",
    'command = "unrelated-mcp"',
    "",
  ].join("\n"));

  const spec = await resumeSpecFor("codex-sessions", transcript);

  expect(spec?.command).toStartWith(
    `( unset LLV_TELEGRAM_MCP_TOKEN; env -u LLV_TOKEN -u LLV_TELEGRAM_MCP_TOKEN -u DELEGATUS_TOKEN -u LLV_OPERATOR_TOKEN -u DELEGATUS_OPERATOR_TOKEN CODEX_HOME='${path.join(SANDBOX, "legacy")}' `,
  );
  expect(spec?.command).toContain("'mcp_servers.viewer.enabled=true'");
  expect(spec?.command).toContain("'mcp_servers.unrelated.enabled=false'");
  expect(spec?.command).toContain("--disable multi_agent");
  expect(spec?.command).toContain("resume 019f423a-d6e9-7903-7597-3e676b6ff3d4");
});

const PERMISSION_SESSION_ID = ["00000000", "0000", "0000", "0000", "000000000001"].join("-");

test.each([
  { name: "user confirmations", transcriptMode: "default", configuredMode: null, expected: "default" },
  { name: "unknown origin", transcriptMode: null, configuredMode: null, expected: "default" },
  { name: "Delegatus bypass launch", transcriptMode: "default", configuredMode: "bypassPermissions", expected: "bypassPermissions" },
  { name: "malformed stored mode", transcriptMode: "default", configuredMode: "invalid mode", expected: "default" },
])("Claude resume preserves $name permissions", async ({ name, transcriptMode, configuredMode, expected }) => {
  const transcript = path.join(process.env.LLV_CLAUDE_HOME!, "projects", name, `${PERMISSION_SESSION_ID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", cwd: SANDBOX, permissionMode: transcriptMode }) + "\n");
  const options = configuredMode ? { permissionMode: configuredMode } : {};
  const spec = (await resumeSpecFor("claude-projects", transcript, options))!;
  expect(spec).not.toBeNull();
  expect(spec.command.includes("--dangerously-skip-permissions")).toBe(expected === "bypassPermissions");
  if (expected !== "bypassPermissions") expect(spec.command).toContain(`'--permission-mode' '${expected}'`);
  expect(spec.launchProfile?.permissionMode).toBe(expected);
});

test.each([
  { name: "latest user mode", rows: [{ type: "user", permissionMode: "bypassPermissions" }, { type: "user", permissionMode: "acceptEdits" }], expected: "acceptEdits" },
  { name: "user bypass mode", rows: [{ type: "user", permissionMode: "bypassPermissions" }], expected: "bypassPermissions" },
  { name: "assistant cannot set mode", rows: [{ type: "user", permissionMode: "default" }, { type: "assistant", permissionMode: "bypassPermissions" }], expected: "default" },
  { name: "message content cannot set mode", rows: [{ type: "user", message: { permissionMode: "bypassPermissions" } }], expected: "default" },
  { name: "invalid latest mode", rows: [{ type: "user", permissionMode: "bypassPermissions" }, { type: "user", permissionMode: "unknown" }], expected: "default" },
  { name: "bounded tail", rows: [{ type: "assistant", message: "x".repeat(150_000) }, { type: "user", permissionMode: "acceptEdits" }], expected: "acceptEdits" },
])("Claude resume reads $name without broadening permissions", async ({ name, rows, expected }) => {
  const transcript = path.join(process.env.LLV_CLAUDE_HOME!, "projects", name, `${PERMISSION_SESSION_ID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const spec = (await resumeSpecFor("claude-projects", transcript, { cwd: SANDBOX }))!;
  expect(spec.launchProfile?.permissionMode).toBe(expected);
  expect(spec.command.includes("--dangerously-skip-permissions")).toBe(expected === "bypassPermissions");
  const { readClaudePermissionMode } = await import("./claudePermissionMode");
  expect(await readClaudePermissionMode(transcript) ?? "default").toBe(expected);
});

test("read-only Claude resume keeps plan mode when the transcript records bypass", async () => {
  const transcript = path.join(process.env.LLV_CLAUDE_HOME!, "projects", "readonly", `${PERMISSION_SESSION_ID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", permissionMode: "bypassPermissions" }) + "\n");
  const spec = (await resumeSpecFor("claude-projects", transcript, { cwd: SANDBOX, readOnly: true }))!;
  expect(spec.launchProfile?.permissionMode).toBe("plan");
  expect(spec.command).toContain("'--permission-mode' 'plan'");
  expect(spec.command).not.toContain("--dangerously-skip-permissions");
});

test("Claude resume uses confirmations for incomplete or unreadable mode evidence", async () => {
  const { resumeSpecForSession } = await import("./cli");
  const { readClaudePermissionMode, readClaudePermissionModeSync } = await import("./claudePermissionMode");
  const transcript = path.join(process.env.LLV_CLAUDE_HOME!, "projects", "incomplete", `${PERMISSION_SESSION_ID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", permissionMode: "bypassPermissions" }) + '\n{"type":');
  expect((await resumeSpecFor("claude-projects", transcript, { cwd: SANDBOX }))?.launchProfile?.permissionMode).toBe("default");
  for (const pathname of [transcript, `${transcript}.missing`, path.dirname(transcript)]) {
    expect(readClaudePermissionModeSync(pathname)).toBeNull();
    expect(await readClaudePermissionMode(pathname)).toBeNull();
  }
  const spec = (await resumeSpecForSession("claude", PERMISSION_SESSION_ID, SANDBOX, process.env.LLV_CLAUDE_HOME!))!;
  expect(spec.command).toContain("'--permission-mode' 'default'");
  expect(spec.command).not.toContain("--dangerously-skip-permissions");
});

test("resume preserves the transcript model and reasoning effort for both engines", async () => {
  const codexTranscript = path.join(SANDBOX, "legacy", "sessions", "2026", "07", "09", "rollout-019f423a-d6e9-7903-7597-3e676b6ff3d4.jsonl");
  const claudeTranscript = path.join(process.env.LLV_CLAUDE_HOME!, "projects", "-repo", "019f423a-d6e9-7903-7597-3e676b6ff3d4.jsonl");
  fs.mkdirSync(path.dirname(claudeTranscript), { recursive: true });
  fs.writeFileSync(claudeTranscript, JSON.stringify({ cwd: SANDBOX }) + "\n");
  const codex = await resumeSpecFor("codex-sessions", codexTranscript, { model: "gpt-5.6-terra", effort: "xhigh" });
  const claude = await resumeSpecFor("claude-projects", claudeTranscript, {
    model: "opus",
    effort: "max",
  });

  expect(codex?.command).toContain("-m 'gpt-5.6-terra'");
  expect(codex?.command).toContain("model_reasoning_effort=xhigh");
  expect(codex?.command).toContain("CODEX_HOME='");
  expect(claude?.command).toContain("'--model' 'opus'");
  expect(claude?.command).toContain("'--effort' 'max'");
  expect(claude?.command).toContain("'--permission-mode' 'default'");
  expect(claude?.launchProfile).toMatchObject({ permissionMode: "default" });
});

test("resume preserves read-only execution policy for both engines", async () => {
  const codexTranscript = path.join(SANDBOX, "legacy", "sessions", "2026", "07", "09", "rollout-019f423a-d6e9-7903-7597-3e676b6ff3d4.jsonl");
  const claudeTranscript = path.join(process.env.LLV_CLAUDE_HOME!, "projects", "-repo", "019f423a-d6e9-7903-7597-3e676b6ff3d4.jsonl");
  fs.mkdirSync(path.dirname(claudeTranscript), { recursive: true });
  fs.writeFileSync(claudeTranscript, JSON.stringify({ cwd: SANDBOX }) + "\n");

  const codex = await resumeSpecFor("codex-sessions", codexTranscript, { readOnly: true, permissionMode: "never" });
  const claude = await resumeSpecFor("claude-projects", claudeTranscript, { readOnly: true, permissionMode: "plan" });

  expect(codex?.command).toContain("--sandbox read-only");
  expect(codex?.command).toContain("--ask-for-approval 'never'");
  expect(codex?.launchProfile).toMatchObject({ readOnly: true, permissionMode: "never" });
  expect(claude?.command).toContain("'--permission-mode' 'plan' '--disallowedTools' 'Edit,Write,NotebookEdit'");
  expect(claude?.command).not.toContain("'--dangerously-skip-permissions'");
  expect(claude?.launchProfile).toMatchObject({ readOnly: true, permissionMode: "plan" });
});

test.each([
  { sandbox: "full" as const, permissionMode: "bypassPermissions", expected: "--dangerously-skip-permissions" },
  { sandbox: "restricted" as const, permissionMode: "auto", expected: "'--permission-mode' 'auto'" },
])("pipeline Claude resume keeps $sandbox execution mode beside read-only repository policy", async ({ sandbox, permissionMode, expected }) => {
  const spec = (await resumeSpecForSession("claude", PERMISSION_SESSION_ID, SANDBOX, process.env.LLV_CLAUDE_HOME!, {
    readOnly: true, sandbox, permissionMode,
  }))!;
  expect(spec.command).toContain(expected);
  expect(spec.command).not.toContain("'--permission-mode' 'plan'");
  expect(spec.launchProfile).toMatchObject({ readOnly: true, sandbox, permissionMode });
});

test.each([
  { sandbox: "full" as const, expected: "--sandbox danger-full-access" },
  { sandbox: "restricted" as const, expected: "--sandbox workspace-write" },
])("pipeline Codex resume keeps $sandbox execution boundary", async ({ sandbox, expected }) => {
  const spec = (await resumeSpecForSession("codex", PERMISSION_SESSION_ID, SANDBOX, SANDBOX, {
    readOnly: true, sandbox,
  }))!;
  expect(spec.command).toContain(expected);
  expect(spec.command).not.toContain("--sandbox read-only");
  expect(spec.launchProfile).toMatchObject({ readOnly: true, sandbox });
});

test("Claude resume normalizes transcript families and omits unknown model overrides", async () => {
  const transcript = path.join(process.env.LLV_CLAUDE_HOME!, "projects", "-repo", "019f423a-d6e9-7903-7597-3e676b6ff3d4.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ cwd: SANDBOX }) + "\n");

  expect((await resumeSpecFor("claude-projects", transcript, { model: "claude-fable-20260701" }))?.command)
    .toContain("'--model' 'fable'");
  /* A pinned release resumes as itself: the `fable` alias runs Fable 5.1 on the
     2.1.318 CLI runs Fable 5.1, so folding a Fable 5.2 conversation to it would switch it back. */
  expect((await resumeSpecFor("claude-projects", transcript, { model: "claude-fable-5-2" }))?.command)
    .toContain("'--model' 'claude-fable-5-2'");
  expect((await resumeSpecFor("claude-projects", transcript, { model: "claude-fable-5-1-20260901" }))?.command)
    .toContain("'--model' 'claude-fable-5-1'");
  expect((await resumeSpecFor("claude-projects", transcript, { model: "mythos-1" }))?.command)
    .not.toContain("'--model'");
});

test("managed Codex commands pin file-backed credential storage", async () => {
  const account = createManagedCodexAccount("Review");
  const fresh = freshSpecFor("codex", SANDBOX, { codexHome: account.home, model: "gpt-5" });
  const transcript = path.join(account.sessionsDir, "2026", "07", "09", "rollout-019f423a-d6e9-7903-7597-3e676b6ff3d4.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { cwd: SANDBOX } }) + "\n");

  expect(fresh.command).toContain("cli_auth_credentials_store=file");
  expect((await resumeSpecFor("codex-sessions", transcript))?.command).toContain("cli_auth_credentials_store=file");
  expect(fresh.command.indexOf("cli_auth_credentials_store=file")).toBeLessThan(fresh.command.indexOf("gpt-5"));
  const resumed = (await resumeSpecFor("codex-sessions", transcript))?.command ?? "";
  expect(resumed.indexOf("cli_auth_credentials_store=file")).toBeLessThan(resumed.indexOf(" resume "));
});

test("managed Claude fresh and resume commands pin the transcript owner and scrub shadowing env", async () => {
  const account = createManagedClaudeAccount("Claude Work");
  const fresh = freshSpecFor("claude", "/repo", { claudeConfigDir: account.home, claudeProjectsDir: account.projectsDir });
  const transcript = fresh.transcript!;
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ cwd: SANDBOX }) + "\n");
  expect(transcript.startsWith(account.projectsDir + path.sep)).toBe(true);
  expect(fresh.command).toContain("CLAUDE_CONFIG_DIR=");
  expect(fresh.command).toContain("-u ANTHROPIC_API_KEY");
  expect(fresh.command).toContain("-u CLAUDE_SECURESTORAGE_CONFIG_DIR");
  expect(fresh.command).toContain("-u LLV_TOKEN");
  const sid = path.basename(transcript, ".jsonl");
  const settingsPath = path.join(account.home, ".llv", "spawn-settings", `${sid}.json`);
  expect(fresh.command).toContain(`'--settings' '${settingsPath}'`);
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
    hooks: { PreToolUse: Array<{ matcher: string }> };
  };
  expect(settings.hooks.PreToolUse.some((group) => group.matcher === "Task|Agent|Workflow|TeamCreate|TeamDelete|SendMessage")).toBe(true);
  const resumed = (await resumeSpecFor("claude-projects", transcript))?.command ?? "";
  expect(resumed).toContain(`CLAUDE_CONFIG_DIR='${account.home}'`);
  expect(resumed).toContain(`'--strict-mcp-config' '--mcp-config' '${path.join(account.home, ".llv", "spawn-mcp", `resume-${sid}.json`)}'`);
  expect(resumed).toContain("--resume");
  expect(resumed).toContain("-u CLAUDE_SECURESTORAGE_CONFIG_DIR");
});

test("Claude child environment keeps each account home and removes the inherited store override", () => {
  for (const directory of [process.env.LLV_CLAUDE_HOME!, path.join(SANDBOX, "managed account")]) {
    for (const grants of [[], ["telegram"]]) {
      const probe = "test -z \"${CLAUDE_SECURESTORAGE_CONFIG_DIR+x}\" && test \"$CLAUDE_CONFIG_DIR\" = \"$EXPECTED_HOME\"";
      const child = Bun.spawnSync(["sh", "-c", `${claudeEnvPrefix(directory, grants)} sh -c '${probe}'`], {
        env: { ...process.env, CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(SANDBOX, "another-account"), EXPECTED_HOME: directory },
        stdout: "pipe", stderr: "pipe",
      });
      expect(child.stderr.toString()).toBe("");
      expect(child.exitCode).toBe(0);
    }
  }
});

test("legacy Claude fresh and resumed commands pin the same store as browser login", async () => {
  const home = process.env.LLV_CLAUDE_HOME!;
  const fresh = freshSpecFor("claude", SANDBOX);
  fs.mkdirSync(path.dirname(fresh.transcript!), { recursive: true });
  fs.writeFileSync(fresh.transcript!, JSON.stringify({ cwd: SANDBOX }) + "\n");
  const resumed = (await resumeSpecFor("claude-projects", fresh.transcript!))!;
  for (const spec of [fresh, resumed]) {
    expect(spec.command).toContain(`CLAUDE_CONFIG_DIR='${home}'`);
    expect(spec.command).toContain("-u CLAUDE_SECURESTORAGE_CONFIG_DIR");
  }
});

test("allowSubagents retains process cleanup on managed Claude fresh and resumed spawns", async () => {
  const account = createManagedClaudeAccount("Claude Orchestrator");

  const fresh = freshSpecFor("claude", "/repo", {
    claudeConfigDir: account.home,
    claudeProjectsDir: account.projectsDir,
    allowSubagents: true,
  });
  const sid = path.basename(fresh.transcript!, ".jsonl");
  const settings = JSON.parse(fs.readFileSync(path.join(account.home, ".llv", "spawn-settings", `${sid}.json`), "utf8")) as {
    hooks: { PreToolUse: unknown[] };
  };

  fs.mkdirSync(path.dirname(fresh.transcript!), { recursive: true });
  fs.writeFileSync(fresh.transcript!, JSON.stringify({ cwd: "/repo" }) + "\n");
  await resumeSpecFor("claude-projects", fresh.transcript!, { allowSubagents: true });
  const resumedSettings = JSON.parse(fs.readFileSync(
    path.join(account.home, ".llv", "spawn-settings", `resume-${sid}.json`),
    "utf8",
  )) as { hooks: { PreToolUse: unknown[] } };
  for (const profile of [settings, resumedSettings]) {
    expect(profile.hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [{
      type: "command", command: expect.stringContaining("LLV_MANAGED_PROCESS_CLEANUP_DENY=1 "),
    }] }]);
  }
});

test("deferred Claude policy planning leaves disk unchanged before route admission", () => {
  const account = createManagedClaudeAccount("Claude Deferred");

  const fresh = freshSpecFor("claude", "/repo", {
    claudeConfigDir: account.home,
    claudeProjectsDir: account.projectsDir,
    deferClaudeSpawnPolicy: true,
  });
  const sid = path.basename(fresh.transcript!, ".jsonl");

  expect(fresh.command).toContain(path.join(account.home, ".llv", "spawn-settings", `${sid}.json`));
  expect(fs.existsSync(path.join(account.home, ".llv"))).toBe(false);
});

test("resolveHostBinary never emits the container nsenter shim", async () => {
  const { resolveHostBinary } = await import("./cli");
  const previous = process.env.LLV_DOCKER_NSENTER_SHIMS;
  process.env.LLV_DOCKER_NSENTER_SHIMS = "1";
  try {
    const resolved = resolveHostBinary("claude");
    expect(resolved.startsWith("/usr/local/bin/")).toBe(false);
    expect(resolved.startsWith("/usr/bin/")).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.LLV_DOCKER_NSENTER_SHIMS;
    else process.env.LLV_DOCKER_NSENTER_SHIMS = previous;
  }
});

test("a host-terminal resume spec resolves the CLI as the host, not the container shim", async () => {
  const { resumeSpecForSession } = await import("./cli");
  const account = createManagedClaudeAccount("host-terminal-probe");
  const previous = process.env.LLV_DOCKER_NSENTER_SHIMS;
  process.env.LLV_DOCKER_NSENTER_SHIMS = "1";
  try {
    const sessionId = "12345678-1234-1234-1234-123456789abc";
    const inContainer = await resumeSpecForSession("claude", sessionId, SANDBOX, account.home, {});
    const forHost = await resumeSpecForSession("claude", sessionId, SANDBOX, account.home, { hostTerminal: true });
    expect(forHost).not.toBeNull();
    expect(inContainer).not.toBeNull();
    expect(forHost!.command.includes("/usr/local/bin/claude")).toBe(false);
    /* Same session, same flags — only the binary resolution differs. */
    expect(forHost!.command.includes(`--resume' '${sessionId}`)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.LLV_DOCKER_NSENTER_SHIMS;
    else process.env.LLV_DOCKER_NSENTER_SHIMS = previous;
  }
});

test("with the HTTP flag, a terminal attach/resume command keeps the stdio Viewer server", async () => {
  const { resumeSpecForSession } = await import("./cli");
  const account = createManagedClaudeAccount("attach-http-probe");
  const previous = { transport: process.env.LLV_MCP_TRANSPORT, capability: process.env.LLV_SPAWN_CAPABILITY, token: process.env.LLV_TOKEN };
  process.env.LLV_MCP_TRANSPORT = "http";
  /* Even with a capability in the Viewer's own environment: a command pasted
     into a terminal carries none, so the shared endpoint could name nobody. */
  process.env.LLV_SPAWN_CAPABILITY = "c".repeat(43);
  delete process.env.LLV_TOKEN;
  try {
    const sessionId = ["23456789", "2345", "4345", "8345", "23456789abcd"].join("-");
    const spec = await resumeSpecForSession("claude", sessionId, SANDBOX, account.home, { hostTerminal: true });
    const configPath = path.join(account.home, ".llv", "spawn-mcp", `resume-${sessionId}.json`);
    expect(spec!.command).toContain(configPath);
    const viewer = (JSON.parse(fs.readFileSync(configPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> }).mcpServers.viewer!;
    expect(viewer.type).toBe("stdio");
    expect(String((viewer.args as string[])[0])).toEndWith(path.join("bin", "mcp-server.mjs"));
    expect(viewer).not.toHaveProperty("url");
  } finally {
    for (const [name, value] of [["LLV_MCP_TRANSPORT", previous.transport], ["LLV_SPAWN_CAPABILITY", previous.capability], ["LLV_TOKEN", previous.token]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});


test("terminal seat launches deny native questions while worker launches stay unchanged", async () => {
  const { resumeSpecForSession } = await import("./cli");
  const home = path.join(SANDBOX, "seat-terminal-policy");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), "[mcp_servers]\n");
  for (const engine of ["claude", "codex"] as const) for (const seat of [false, true]) for (const readOnly of [false, true]) {
    const options = { operatorDecisionForms: seat, allowSubagents: true, readOnly, claudeConfigDir: home, codexHome: home };
    const specs = [freshSpecFor(engine, SANDBOX, options), (await resumeSpecForSession(engine, randomUUID(), SANDBOX, home, options))!];
    for (const spec of specs) {
      if (engine === "claude") {
        expect(spec.command.includes("AskUserQuestion")).toBe(seat);
        expect(spec.command.includes("ExitPlanMode")).toBe(seat);
        if (readOnly) expect(spec.command).toContain("Edit,Write,NotebookEdit");
      } else {
        expect(spec.command.includes("tools.experimental_request_user_input.enabled=false")).toBe(seat);
        expect(spec.command.includes("request_user_input_async")).toBe(seat);
      }
    }
  }
});


test("a terminal worker keeps its message refusal beside the cleanup and memory hooks", async () => {
  const home = path.join(SANDBOX, "worker-terminal-policy");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), "[mcp_servers]\n");
  const binary = path.join(SANDBOX, "codex-worker-mcp-stub");
  fs.writeFileSync(binary, "#!/bin/sh\nprintf '[{\"name\":\"viewer\"}]'\n", { mode: 0o755 });
  const previousBinary = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = binary;
  try {
    const options = { codexHome: home, launchedWorker: { launcherConversationId: "conversation_launcher", agentRole: null } };
    for (const spec of [freshSpecFor("codex", SANDBOX, options), (await resumeSpecForSession("codex", randomUUID(), SANDBOX, home, options))!]) {
      const command = withSpawnCapability(spec, "a".repeat(43), { ...process.env, LLV_VIEWER_PORT: "1" }).command;
      // Codex keeps the last value of a repeated setting, so that one must hold every hook.
      const last = (setting: string) => command.slice(command.lastIndexOf(`hooks.${setting}=`)).split(" '-c' ")[0]!;
      expect(last("PreToolUse")).toContain("exec_command");
      expect(last("PreToolUse")).toContain('matcher="send_message_to_user_async"');
      for (const key of ["pre_tool_use:0:0", "pre_tool_use:1:0", "user_prompt_submit:0:0"]) expect(last("state")).toContain(key);
    }
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY;
    else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

for (const engine of ["claude", "codex"] as const) test(`${engine} terminal boundaries remove operator credentials and preserve child input`, async () => {
  const { resolveBinary, shellQuote } = await import("./cli");
  const home = path.join(SANDBOX, `operator-credentials-${engine}`);
  fs.mkdirSync(home, { recursive: true });
  const previousBinary = process.env.LLV_CODEX_BINARY;
  if (engine === "codex") {
    const inventory = path.join(home, "inventory");
    fs.writeFileSync(inventory, "#!/bin/sh\nprintf '[]'\n", { mode: 0o700 });
    process.env.LLV_CODEX_BINARY = inventory;
  }
  try {
    const spec = freshSpecFor(engine, SANDBOX, { codexHome: home, claudeConfigDir: home, deferClaudeSpawnPolicy: true });
    // Codex launches embed LLV_CODEX_BINARY, which this case points at the inventory stub.
    const binary = engine === "codex" ? process.env.LLV_CODEX_BINARY! : resolveBinary(engine);
    const boundary = ` ${shellQuote(binary)} `;
    const index = spec.command.indexOf(boundary);
    expect(index).toBeGreaterThan(0);
    const names = ["LLV_TOKEN", "DELEGATUS_TOKEN", "LLV_OPERATOR_TOKEN", "DELEGATUS_OPERATOR_TOKEN"];
    const script = `console.log(JSON.stringify({present:${JSON.stringify(names)}.filter(name=>process.env[name]!==undefined),argv:process.argv.slice(1),input:await Bun.stdin.text()}))`;
    const command = spec.command.slice(0, index) + ` ${shellQuote(process.execPath)} -e ${shellQuote(script)} -- 'fixed argument' )`;
    const child = Bun.spawn(["sh", "-c", command], { cwd: SANDBOX, env: { ...process.env, ...Object.fromEntries(names.map(name => [name, "fixture"])) }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write("fixed input"); child.stdin.end();
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output)).toEqual({ present: [], argv: ["fixed argument"], input: "fixed input" });
  } finally {
    if (previousBinary === undefined) delete process.env.LLV_CODEX_BINARY; else process.env.LLV_CODEX_BINARY = previousBinary;
  }
});

for (const model of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(`${model} preserves all supported efforts in fresh and resumed Codex commands`, async () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra"]) {
      const fresh = freshSpecFor("codex", SANDBOX, { model, effort });
      expect(fresh.command).toContain(`model_reasoning_effort=${effort}`);
      expect(fresh.launchProfile).toMatchObject({ model, effort });
      const sessionId = ["11111111", "1111", "4111", "8111", "111111111111"].join("-");
      const resumed = (await resumeSpecForSession("codex", sessionId, SANDBOX, SANDBOX, fresh.launchProfile!))!;
      expect(resumed.command).toContain(`model_reasoning_effort=${effort}`);
      expect(resumed.launchProfile).toMatchObject({ model, effort });
    }
  });
}

test("the Viewer's Windows search for agy covers the folder its PowerShell installer writes", async () => {
  const { windowsBinaryCandidates } = await import("./cli");
  const home = path.join(SANDBOX, "windows-home");
  const usual = path.join(home, "AppData", "Local", "agy", "bin", "agy.exe");
  expect(windowsBinaryCandidates(home, "agy", "")).toContain(usual);
  const redirected = path.join(SANDBOX, "redirected-local");
  const candidates = windowsBinaryCandidates(home, "agy", redirected);
  expect(candidates.indexOf(path.join(redirected, "agy", "bin", "agy.exe"))).toBeGreaterThan(-1);
  expect(candidates.indexOf(path.join(redirected, "agy", "bin", "agy.exe"))).toBeLessThan(candidates.indexOf(usual));
  /* The folders every program is looked for in come first, in their order, and stay the whole list for the others. */
  expect(candidates.slice(0, 3)).toEqual(windowsBinaryCandidates(home, "claude", redirected).map((file) => file.replaceAll("claude", "agy")));
  expect(windowsBinaryCandidates(home, "claude", redirected)).toHaveLength(3);
});
