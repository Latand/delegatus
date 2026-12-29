import { repositoryRootForPath } from "@/lib/projects/identity";
import { engineMemoryOff } from "@/lib/memory/source";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { installMemoryHook } from "@/lib/memory/hook";
import { agentPublicationIdentityEnv } from "@/lib/git/agentPublicationIdentity";

import { viewerControlOrigin, viewerControlToken, VIEWER_CONTROL_TOKEN_ENV } from "@/lib/mcp/controlEndpoint";
import { mcpHttpAccessToken, mcpHttpLoopbackBound, MCP_HTTP_ACCESS_HEADER, MCP_HTTP_ACCESS_ENV } from "@/lib/mcp/httpAccess";
import { stableMcpRuntimeRoot } from "@/runtime-host/mcpRuntimeRelease";
import { MCP_INITIALIZE_DEADLINE_ENV } from "@/lib/mcp/initializeDeadline";

import { installIdFor, releaseInstallId, viewerMcpStateContext } from "../../../bin/mcp-state-paths.mjs";

import type { AgentEngine } from "./cli";
import { grantedMcpServers } from "./mcpAllowlist";
import { operatorTelegramClaudeEntry } from "@/lib/runtime/telegramConnectorEnv";
import { installProcessCleanupHook, PROCESS_CLEANUP_HOOK_PREFIX } from "./processCleanupPolicy";

type JsonObject = Record<string, unknown>;

function normalizeMcpEnvironmentOverrides(overrides: JsonObject): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(overrides)) {
    if (typeof value === "string" && !name.startsWith("DELEGATUS_")) normalized[name] = value;
  }
  // Match bin/envAlias.mjs: the documented prefix wins whenever both forms
  // are registered, and the child receives only the folded LLV_ spelling.
  for (const [name, value] of Object.entries(overrides)) {
    if (typeof value === "string" && name.startsWith("DELEGATUS_") && name.length > "DELEGATUS_".length) {
      normalized[`LLV_${name.slice("DELEGATUS_".length)}`] = value;
    }
  }
  return normalized;
}

const MANAGED_HOOK_PREFIX = "LLV_MANAGED_NATIVE_SUBAGENT_DENY=1 ";
const MANAGED_DIR = ".llv";
const MANAGED_HOOK = "deny-native-subagents.sh";
const MCP_APPROVAL_SETTINGS = [
  "enableAllProjectMcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
] as const;

/** Claude Code asks an MCP server for protocol 2026-07-28 before `initialize`,
    under its own 5 s deadline. The Viewer's server speaks up to 2025-11-25, so
    the question can only cost a launch time: when it times out and the
    `initialize` after it fails too, the CLI reports the question's timeout,
    drops the real failure, and `assertViewerMcpTools` ends the launch with it.
    `legacy` asks nothing: `initialize` has the whole `MCP_TIMEOUT` and a
    refusal keeps the server's own text. The CLI retries a transient refusal,
    and the stream host waits for those retries (`viewerMcpRetryMs`). */
const CLAUDE_MCP_NEGOTIATION_ENV = "MCP_PROTOCOL_NEGOTIATION";

/** Every native multi-agent entry point in the installed Claude CLI (#381 audit,
    CLI 2.1.214): subagent spawns (Task, Agent), Workflow orchestration scripts,
    and the agent-team surface (TeamCreate, TeamDelete, SendMessage). Swarm
    views are UI wrappers that launch through these same tools. Background
    shells and task-list tools (TaskOutput, TaskStop, TaskCreate…) never create
    child agents and stay allowed alongside full Bash/filesystem access. */
export const NATIVE_MULTI_AGENT_TOOLS: readonly string[] = Object.freeze([
  "Task", "Agent", "Workflow", "TeamCreate", "TeamDelete", "SendMessage",
]);
export const NATIVE_MULTI_AGENT_HOOK_MATCHER = NATIVE_MULTI_AGENT_TOOLS.join("|");

export const VIEWER_SPAWN_ENDPOINT = "http://127.0.0.1:8898/api/spawn";
export const VIEWER_SPAWN_CAPABILITY_ENV = "LLV_SPAWN_CAPABILITY";
/* Defined in an import-free module so client bundles can use it too; re-exported
   here so every existing importer is unaffected. */
export { VIEWER_SPAWN_CAPABILITY_HEADER } from "./capabilityHeader";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "./capabilityHeader";
/* docs/design/agent-prompt-contract.md §2.10 D: agent-facing text names the
   Delegatus tool, never this install's port or endpoint. The fence keeps its
   "Viewer spawn policy:" label while the review-flow tests pin it; the task
   that removes flows renames it with them. */
export const NATIVE_SUBAGENT_DENY_MESSAGE = "Sub-agents are disabled on this surface. Launch a helper with the Delegatus spawn_agent tool; it then appears on the board with correct lineage.";
export const VIEWER_SPAWN_PROMPT_FENCE = "Viewer spawn policy: do not start helpers with your engine's own sub-agent, collaboration or background-agent features. When you need a helper, launch it with the Delegatus spawn_agent tool so it appears on the board with its lineage.";

export const CODEX_VIEWER_SPAWN_FEATURES = {
  plugins: false,
  apps: false,
  multi_agent: false,
} as const;

export interface ViewerMcpServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * What the Viewer MCP launcher needs to find this machine's Viewer, written
 * into the server definition rather than left to the agent's environment.
 *
 * A spawned agent now runs under its own throw-away config and state root
 * (#1905), and the launcher resolves the current release and the stable
 * listener from exactly these values. Pinning them here is what keeps the MCP
 * link pointed at the real Viewer while everything else the agent runs stays
 * in its sandbox.
 */
export function viewerMcpServerEnv(source: McpEnvironment = process.env, overrides: JsonObject = {}): Record<string, string> {
  const { configRoot, stateDirectory } = viewerMcpStateContext(source, path.join(os.homedir(), ".config"));
  const env: Record<string, string> = {
    XDG_CONFIG_HOME: configRoot,
    LLV_STATE_DIR: stateDirectory,
  };
  /* PATH and HOME are restated rather than assumed: a CLI that treats a
     server's `env` table as the whole environment instead of as additions to
     it would otherwise launch the server without an interpreter to find. Where
     the table is additive — Claude's `.mcp.json` is — these are the values the
     server would have inherited anyway. */
  for (const name of ["PATH", "HOME", "LLV_VIEWER_DEPLOY_TARGET", "LLV_VIEWER_PORT", "LLV_VIEWER_CONTROL_URL"] as const) {
    const value = source[name]?.trim();
    if (value) env[name] = value;
  }
  // Resolve the inherited credential against the parent endpoint before a
  // registered server can replace that endpoint.
  const parentEnvironment = { ...source, ...env };
  const parentOrigin = viewerControlOrigin(parentEnvironment);
  const inheritedToken = viewerControlToken(parentEnvironment, parentOrigin);
  const normalizedOverrides = normalizeMcpEnvironmentOverrides(overrides);
  for (const [name, value] of Object.entries(normalizedOverrides)) {
    // The launching installation owns these paths. Account registrations can
    // outlive an installation or retain an agent's throw-away config root.
    if (["LLV_STATE_DIR", "XDG_CONFIG_HOME", "LLV_VIEWER_DEPLOY_TARGET", "LLV_STRUCTURED_HOST", MCP_INITIALIZE_DEADLINE_ENV].includes(name)) continue;
    if (name !== "LLV_TOKEN" && name !== VIEWER_CONTROL_TOKEN_ENV) env[name] = value;
  }
  const effective = { ...source, ...env };
  const childOrigin = viewerControlOrigin(effective);
  const registeredToken = normalizedOverrides[VIEWER_CONTROL_TOKEN_ENV] ?? normalizedOverrides.LLV_TOKEN;
  const token = typeof registeredToken === "string"
    ? viewerControlToken({ [VIEWER_CONTROL_TOKEN_ENV]: registeredToken }, childOrigin)
    : childOrigin === parentOrigin ? inheritedToken : null;
  delete env.LLV_TOKEN;
  delete env[VIEWER_CONTROL_TOKEN_ENV];
  if (token) env[VIEWER_CONTROL_TOKEN_ENV] = token;
  return env;
}

/** The launcher packaged with the code that is running: a checkout root, or
 * the standalone server directory of a build. */
export function packagedMcpLauncher(packageCwd = process.cwd()): string | null {
  return [["bin"], ["..", "..", "bin"]].map(parts => path.resolve(packageCwd, ...parts, "mcp-server.mjs"))
    .find(candidate => fs.existsSync(candidate)) ?? null;
}

/**
 * A registered stdio definition, starting this release's launcher when it
 * names the install root this release was built for, or another of its
 * releases. A release never refreshes the install root's files, so an entry
 * written once would start that launcher for as long as the account exists.
 * The account's own file stays as it is. Any other launcher is the operator's
 * choice and is returned unchanged, and so is every entry when the running
 * code is no self-update release.
 */
export function withReleaseLauncher(definition: JsonObject, packageCwd = process.cwd()): JsonObject {
  const own = packagedMcpLauncher(packageCwd);
  const installId = own && releaseInstallId(own);
  if (!own || !installId || !Array.isArray(definition.args)) return definition;
  const sameInstall = (value: unknown): boolean => {
    if (typeof value !== "string" || !path.isAbsolute(value)
      || path.basename(value) !== "mcp-server.mjs" || path.basename(path.dirname(value)) !== "bin") return false;
    const root = path.dirname(path.dirname(value));
    const roots = [root];
    try { roots.push(fs.realpathSync(root)); } catch { /* A removed root is judged by its path. */ }
    return releaseInstallId(value) === installId || roots.some(candidate => installIdFor(candidate) === installId);
  };
  return definition.args.some(sameInstall)
    ? { ...definition, args: definition.args.map(value => sameInstall(value) ? own : value) } : definition;
}

/**
 * The Viewer server an agent launches when its account registers none. A
 * self-update release names its own launcher. Otherwise the stable runtime
 * comes first, as in `install-mcp.sh`: it lives under the home
 * directory the Docker image mounts at the same path, so the agent CLI, which
 * runs on the host through the nsenter shim, can start it. The package's own
 * launcher (a checkout root, or the standalone server directory of the
 * published CLI) is the fallback; inside the image that is `/app`, which does
 * not exist on the host (#2052).
 */
export function viewerMcpServerEntry(
  packageCwd = process.cwd(),
  source: McpEnvironment = process.env,
): ViewerMcpServerEntry {
  const stable = path.join(stableMcpRuntimeRoot(source), "bin", "mcp-server.mjs");
  const own = packagedMcpLauncher(packageCwd);
  const launcher = own && releaseInstallId(own) || !fs.existsSync(stable) ? own : stable;
  if (!launcher) throw new Error(`Viewer MCP launcher could not be resolved from package cwd: ${packageCwd}`);
  return {
    command: "bun",
    args: [launcher],
    env: viewerMcpServerEnv(source),
  };
}

/**
 * How a newly spawned agent reaches the Viewer MCP tools (`LLV_MCP_TRANSPORT`).
 *
 * `stdio` starts `bin/mcp-server.mjs` beside an agent. `http` (the default
 * preference) points the agent at the Viewer's own shared endpoint,
 * `/api/mcp`, so no per-agent server process exists at all. The flag is read
 * when a spawn's configuration is written, so it moves NEW spawns only: an
 * agent already running keeps the transport it was launched with, and stdio
 * keeps working for it whatever the flag says now.
 */
export const VIEWER_MCP_TRANSPORT_ENV = "LLV_MCP_TRANSPORT";
type McpEnvironment = Readonly<Record<string, string | undefined>>;
export type ViewerMcpTransport = "stdio" | "http";

export function viewerMcpTransport(source: McpEnvironment = process.env): ViewerMcpTransport {
  const configured = source[VIEWER_MCP_TRANSPORT_ENV]?.trim().toLowerCase();
  return !configured || configured === "http" ? "http" : "stdio";
}

/**
 * The transport for ONE launch, decided from the environment its agent will
 * actually run with. The shared endpoint identifies a caller only by the spawn
 * capability that environment carries, so a launch without one — a successor
 * host started with none, a command pasted into a terminal — keeps the stdio
 * launcher, which identifies it by process ancestry as it always has. A launch
 * whose environment is not known here passes nothing and gets stdio.
 */
export function viewerMcpTransportForLaunch(
  launchEnv: McpEnvironment,
  flag: McpEnvironment = process.env,
): ViewerMcpTransport {
  const capability = launchEnv[VIEWER_SPAWN_CAPABILITY_ENV]?.trim() ?? "";
  return viewerMcpTransport(flag) === "http"
    && /^[A-Za-z0-9_-]{43}$/.test(capability)
    && viewerMcpHttpAdmitted(flag)
    ? "http"
    : "stdio";
}

function stableViewerPort(source: McpEnvironment): string {
  const port = source.LLV_VIEWER_PORT?.trim();
  return port && /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65_535 ? port : "8898";
}

/**
 * Whether an agent can reach the endpoint through the Viewer's access gate.
 * A keyed installation issues a separate credential in the MCP definition.
 * It travels only to the installation's own explicitly loopback-bound listener. An override
 * naming another port keeps stdio rather than sending it to another service.
 */
function viewerMcpHttpAdmitted(source: McpEnvironment): boolean {
  if (!source.LLV_TOKEN) return true;
  return mcpHttpLoopbackBound(source)
    && new URL(viewerMcpHttpUrl(source)).port === stableViewerPort(source);
}

const LOOPBACK_MCP_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The shared endpoint's URL: `LLV_MCP_HTTP_URL` when it names a loopback
    http URL, else the stable listener (`LLV_VIEWER_PORT`, default 8898) that
    stays put across deploys while the release behind it changes. */
export function viewerMcpHttpUrl(source: McpEnvironment = process.env): string {
  const configured = source.LLV_MCP_HTTP_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "http:" && LOOPBACK_MCP_HOSTS.has(url.hostname) && url.port
        && url.pathname === "/api/mcp" && !url.username && !url.password && !url.search && !url.hash) return url.href;
    } catch { /* an unusable override falls back to the stable listener */ }
  }
  return `http://127.0.0.1:${stableViewerPort(source)}/api/mcp`;
}

/**
 * The Claude `--mcp-config` entry for the shared endpoint. The capability is
 * written as a reference Claude expands from the agent's own environment, so
 * it stays correct when a relaunch rotates the capability. A keyed install
 * also writes its local MCP access credential to this owner-only definition.
 * Authorization remains the stable listener's.
 */
export function viewerMcpHttpClaudeEntry(source: McpEnvironment = process.env): JsonObject {
  const access = viewerMcpHttpAdmitted(source) ? mcpHttpAccessToken(source) : null;
  return {
    type: "http",
    url: viewerMcpHttpUrl(source),
    headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: `\${${VIEWER_SPAWN_CAPABILITY_ENV}}`, ...(access ? { [MCP_HTTP_ACCESS_HEADER]: access } : {}) },
  };
}

/** The Codex `mcp_servers.viewer` table for the shared endpoint.
    `env_http_headers` maps a header to the environment variable Codex reads
    its value from (codex-cli 0.155.1). */
export function viewerMcpHttpCodexEntry(source: McpEnvironment = process.env, accessFromEnv = false): JsonObject {
  const access = viewerMcpHttpAdmitted(source) ? mcpHttpAccessToken(source) : null;
  return {
    url: viewerMcpHttpUrl(source),
    env_http_headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: VIEWER_SPAWN_CAPABILITY_ENV,
      ...(access && accessFromEnv ? { [MCP_HTTP_ACCESS_HEADER]: MCP_HTTP_ACCESS_ENV } : {}) },
    ...(access && !accessFromEnv ? { http_headers: { [MCP_HTTP_ACCESS_HEADER]: access } } : {}),
  };
}

export interface ClaudeSpawnPolicyResult {
  settingsPath: string;
  mcpConfigPath: string;
  hookPath: string;
  command: string;
}

export function claudeSpawnPolicyPaths(home: string, profileId: string): ClaudeSpawnPolicyResult {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(profileId)) throw new Error("Claude spawn policy profile id is invalid");
  const hookPath = path.join(home, MANAGED_DIR, "hooks", MANAGED_HOOK);
  return {
    settingsPath: path.join(home, MANAGED_DIR, "spawn-settings", `${profileId}.json`),
    mcpConfigPath: path.join(home, MANAGED_DIR, "spawn-mcp", `${profileId}.json`),
    hookPath,
    command: `${MANAGED_HOOK_PREFIX}${shellQuote(hookPath)}`,
  };
}

function record(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function atomicWrite(pathname: string, contents: string, mode: number): void {
  fs.mkdirSync(path.dirname(pathname), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(pathname), `.${path.basename(pathname)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, contents, { mode });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, pathname);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readSettings(pathname: string): JsonObject {
  if (!fs.existsSync(pathname)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pathname, "utf8"));
  } catch {
    throw new Error(`Claude settings are invalid JSON: ${pathname}`);
  }
  const settings = record(parsed);
  if (!settings) throw new Error(`Claude settings must contain a JSON object: ${pathname}`);
  return settings;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function claudeProjectMcpServers(cwd: string | undefined): JsonObject {
  if (!cwd) return {};
  const launchDirectory = path.resolve(cwd);
  let projectRoot = launchDirectory;
  for (let directory = launchDirectory; ; directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, ".git"))) {
      projectRoot = directory;
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
  }
  const configPath = path.join(projectRoot, ".mcp.json");
  if (!fs.existsSync(configPath)) return {};
  return record(readSettings(configPath).mcpServers) ?? {};
}

/** Resolves Claude's registered MCP definitions with the same scope precedence
    used when a structured spawn builds its strict per-spawn config. */
export function resolveClaudeMcpServers(
  home: string,
  cwd: string | undefined,
  mcpStatePath = path.join(home, ".claude.json"),
): JsonObject {
  const state = fs.existsSync(mcpStatePath) ? readSettings(mcpStatePath) : {};
  const rootServers = record(state.mcpServers) ?? {};
  const projects = record(state.projects);
  const project = cwd && projects ? record(projects[cwd]) : null;
  const sharedProjectServers = claudeProjectMcpServers(cwd);
  const localProjectServers = record(project?.mcpServers) ?? {};
  return { ...rootServers, ...sharedProjectServers, ...localProjectServers };
}

export function viewerMcpRegistered(
  home: string,
  cwd: string | undefined,
  mcpStatePath?: string,
): boolean {
  return record(resolveClaudeMcpServers(home, cwd, mcpStatePath).viewer) !== null;
}

function claudeMcpServers(
  home: string,
  cwd: string | undefined,
  allowlist: readonly string[] | undefined,
  mcpStatePath: string | undefined,
  viewerTransport: ViewerMcpTransport,
): JsonObject {
  const registered = resolveClaudeMcpServers(home, cwd, mcpStatePath);
  /* The grant bound is enforced again here (issue #739): the per-spawn
     `--strict-mcp-config` file is copied from the re-validated list, so a
     server the Viewer cannot grant is never written into it. */
  const names = grantedMcpServers(allowlist);
  const http = viewerTransport === "http";
  return Object.fromEntries(names.flatMap((name) => {
    if (name === "telegram") return [[name, operatorTelegramClaudeEntry()]];
    /* Over HTTP the Viewer owns the whole definition: a registered stdio
       launcher is replaced, never merged into. */
    if (name === "viewer" && http) return [[name, viewerMcpHttpClaudeEntry()]];
    const definition = record(registered[name])
      ?? (name === "viewer" ? { type: "stdio", ...viewerMcpServerEntry() } : null);
    if (!definition) return [];
    /* The agent runs under its own config and state root (#1905), so the
       Viewer server — however it was registered — carries the real ones
       itself. Registered state paths cannot replace the launching install. */
    const pinned = name === "viewer"
      ? { ...withReleaseLauncher(definition), env: viewerMcpServerEnv(process.env, record(definition.env) ?? {}) }
      : definition;
    return [[name, pinned]];
  }));
}

/** Seeds the mutable Claude home state before a managed bypass launch. */
export function prepareManagedClaudeSpawnHome(home: string, cwd: string): void {
  const pathname = path.join(home, ".claude.json");
  try {
    const stat = fs.lstatSync(pathname);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Claude state path is unsafe: ${pathname}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let state: JsonObject = {};
  if (fs.existsSync(pathname)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(pathname, "utf8"));
    } catch {
      throw new Error(`Claude state is invalid JSON: ${pathname}`);
    }
    const value = record(parsed);
    if (!value) throw new Error(`Claude state must contain a JSON object: ${pathname}`);
    state = value;
  }
  const projects = state.projects === undefined ? {} : record(state.projects);
  if (!projects) throw new Error(`Claude state projects must contain a JSON object: ${pathname}`);
  const existingProject = projects[cwd] === undefined ? {} : record(projects[cwd]);
  if (!existingProject) throw new Error(`Claude project state must contain a JSON object: ${cwd}`);
  atomicWrite(pathname, JSON.stringify({
    ...state,
    hasCompletedOnboarding: true,
    bypassPermissionsModeAccepted: true,
    projects: {
      ...projects,
      [cwd]: {
        ...existingProject,
        hasTrustDialogAccepted: true,
        hasCompletedProjectOnboarding: true,
      },
    },
  }, null, 2) + "\n", 0o600);
}

function managedCommand(command: unknown): boolean {
  return typeof command === "string" && (command.startsWith(MANAGED_HOOK_PREFIX)
    || command.startsWith(PROCESS_CLEANUP_HOOK_PREFIX));
}

function withoutManagedHandlers(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("Claude settings hooks.PreToolUse must be an array");
  return value.flatMap((candidate) => {
    const group = record(candidate);
    if (!group || !Array.isArray(group.hooks)) return [candidate];
    const handlers = group.hooks.filter((handler) => !managedCommand(record(handler)?.command));
    return handlers.length ? [{ ...group, hooks: handlers }] : [];
  });
}

// A single slash in a file rule belongs to its settings source. Claude
// interprets // as the filesystem root. Directory grants are ordinary paths.
function anchorClaudeRule(rule: string, directory: string): string {
  return rule.replace(/^(Read|Edit|Write|MultiEdit|NotebookEdit|Glob|Grep|LS)\(\/(?!\/)/, (_, tool) => {
    const base = directory.split(path.sep).join("/").replace(/^\/|\/$/g, "");
    return tool + "(//" + (base ? base + "/" : "");
  });
}

/** Only read permissions and tool guards from disabled project sources.
 * Keep account defaults, except settings that select additional prompt sources. */
function cleanClaudeSettings(account: JsonObject, accountPath: string, cwd: string, repository: boolean): JsonObject {
  const canonical = fs.realpathSync(cwd);
  const root = repositoryRootForPath(canonical) ?? canonical;
  const settings = { ...account };
  for (const key of ["agent", "outputStyle", "enabledPlugins", "extraKnownMarketplaces", "autoMemoryDirectory", "userInstructions"]) delete settings[key];
  const excludes = new Set(stringArray(account.claudeMdExcludes));
  if (repository) {
    for (let parent = path.dirname(root); parent !== root; parent = path.dirname(parent)) {
      for (const name of ["CLAUDE.md", ".claude/CLAUDE.md", ".claude/rules/**"]) {
        excludes.add(path.join(parent, name).split(path.sep).join("/"));
      }
      if (parent === path.dirname(parent)) break;
    }
  }
  const sources = [{ source: account, directory: path.dirname(accountPath) }];
  // Claude's project source follows the launch directory, even at HOME
  // or inside a repository. The local source is disabled in both modes.
  for (const directory of new Set([root, canonical])) {
    for (const name of ["settings.json", "settings.local.json"]) {
      if (repository && directory === canonical && name === "settings.json") continue;
      const file = path.join(directory, ".claude", name);
      if (file !== accountPath) sources.push({ source: readSettings(file), directory });
    }
  }
  const permissions: JsonObject = {};
  const guards: Record<string, unknown[]> = {};
  for (const { source, directory } of sources) {
    const rules = record(source.permissions);
    if (source.permissions !== undefined && !rules) throw Error("Invalid Claude permissions");
    for (const [key, value] of Object.entries(rules ?? {})) {
      if (["allow", "deny", "ask", "additionalDirectories"].includes(key)) {
        if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) throw Error("Invalid Claude permission list");
        const entries = key === "additionalDirectories" ? value : value.map(rule => anchorClaudeRule(rule, directory));
        permissions[key] = [...new Set([...stringArray(permissions[key]), ...entries])];
      } else permissions[key] = value;
    }
    const hooks = record(source.hooks);
    if (source.hooks !== undefined && !hooks) throw Error("Invalid Claude hooks");
    for (const event of ["PreToolUse", "PermissionRequest"]) {
      const entries = hooks?.[event];
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) throw Error("Invalid Claude tool guards");
      (guards[event] ??= []).push(...entries);
    }
  }
  return { ...settings, permissions, hooks: guards, claudeMdExcludes: [...excludes] };
}

export function claudeSettingSourceArgs(cleanRepository: boolean | undefined, provider?: boolean): string[] {
  return cleanRepository !== undefined || provider ? ["--setting-sources", cleanRepository ? "project" : ""] : [];
}

/** Reconciles the Viewer-owned Claude hook while preserving every user key and handler. */
export function applyClaudeSpawnPolicy(
  home: string,
  options: {
    allowSubagents?: boolean;
    /** A clean launch (src/lib/memory/eligibility.ts): no shared-memory hook,
        and Claude's own auto memory off in the settings and their env. */
    cleanMemory?: boolean;
    /** Presence selects clean sources. False excludes the repository too. */
    cleanRepository?: boolean;
    baseSettingsPath?: string | null;
    providerAccount?: boolean;
    /** Installation publication settings from the launch's original env. */
    publicationEnv?: NodeJS.ProcessEnv;
    memoryQueuePath?: string;
    profileId?: string;
    cwd?: string;
    mcpServers?: readonly string[];
    mcpStatePath?: string;
    /** How this launch reaches the Viewer tools; see
        {@link viewerMcpTransportForLaunch}. Absent means stdio. */
    viewerTransport?: ViewerMcpTransport;
  } = {},
): ClaudeSpawnPolicyResult {
  const publicationIdentity = agentPublicationIdentityEnv(options.publicationEnv ?? process.env);
  const sourceSettingsPath = path.join(home, "settings.json");
  const profileId = options.profileId ?? crypto.randomUUID();
  const result = claudeSpawnPolicyPaths(home, profileId);
  const sourceExists = fs.existsSync(sourceSettingsPath);
  const accountPath = sourceExists ? sourceSettingsPath : options.baseSettingsPath ?? sourceSettingsPath;
  const accountSettings = readSettings(accountPath);
  const clean = options.cleanRepository !== undefined;
  if (clean && !options.cwd) throw Error("A clean Claude launch requires a working directory");
  const sourceSettings = clean ? cleanClaudeSettings(accountSettings, path.resolve(accountPath), options.cwd!, options.cleanRepository!) : accountSettings;
  const settings = sourceExists && !clean ? {} : { ...sourceSettings };
  if (options.providerAccount) {
    // --settings outranks process env. Keep the owner's hooks and UI settings,
    // while refusing endpoint, credential and model overrides from shared JSON.
    const sourceEnv = record(settings.env);
    if (sourceEnv) {
      settings.env = Object.fromEntries(Object.entries(sourceEnv).filter(([name]) =>
        !name.startsWith("ANTHROPIC_") && name !== "CLAUDE_CODE_OAUTH_TOKEN"));
    }
    delete settings.apiKeyHelper;
    delete settings.model;
  }
  if (sourceSettings.disableAllHooks === true) {
    throw new Error("Claude settings disableAllHooks prevents the Viewer spawn policy from enforcing process cleanup");
  }
  if (sourceSettings.allowManagedHooksOnly === true) {
    throw new Error("Claude settings allowManagedHooksOnly prevents the Viewer spawn policy from enforcing process cleanup");
  }
  const hooks = sourceSettings.hooks === undefined ? {} : record(sourceSettings.hooks);
  if (!hooks) throw new Error("Claude settings hooks must contain a JSON object");

  const preToolUse = withoutManagedHandlers(hooks.PreToolUse);
  preToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: installProcessCleanupHook(home) }] });
  let memoryHook: ReturnType<typeof installMemoryHook> = null;
  try { if (!clean && !options.cleanMemory) memoryHook = installMemoryHook(home, options.publicationEnv ?? process.env, options.memoryQueuePath ?? null); } catch { /* optional memory must never stop a launch */ }
  const promptHooks = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [];
  if (!options.allowSubagents) {
    const script = `#!/bin/sh\nprintf '%s\\n' ${shellQuote(NATIVE_SUBAGENT_DENY_MESSAGE)} >&2\nexit 2\n`;
    atomicWrite(result.hookPath, script, 0o700);
    preToolUse.push({
      matcher: NATIVE_MULTI_AGENT_HOOK_MATCHER,
      hooks: [{ type: "command", command: result.command }],
    });
  }

  const enforcedSettings = { ...settings, disableAllHooks: false, allowManagedHooksOnly: false };
  const mcpServers = claudeMcpServers(
    home,
    options.cwd,
    options.mcpServers,
    options.mcpStatePath,
    options.viewerTransport ?? "stdio",
  );
  const includedMcpServers = new Set(Object.keys(mcpServers));
  const excludedProjectMcpServers = Object.keys(claudeProjectMcpServers(options.cwd))
    .filter((name) => !includedMcpServers.has(name));
  const settingsWithoutMcp = Object.fromEntries(
    Object.entries(enforcedSettings).filter(([key]) => key !== "mcpServers"),
  );
  const approvalSettings: JsonObject = Object.fromEntries(MCP_APPROVAL_SETTINGS.flatMap((key) => (
    sourceSettings[key] === undefined ? [] : [[key, sourceSettings[key]]]
  )));
  if (sourceSettings.enabledMcpjsonServers !== undefined) {
    approvalSettings.enabledMcpjsonServers = stringArray(sourceSettings.enabledMcpjsonServers)
      .filter((name) => includedMcpServers.has(name));
  }
  const disabledMcpjsonServers = [...new Set([
    ...stringArray(sourceSettings.disabledMcpjsonServers),
    ...excludedProjectMcpServers,
  ])];
  if (disabledMcpjsonServers.length > 0) approvalSettings.disabledMcpjsonServers = disabledMcpjsonServers;
  const memoryOff = clean || engineMemoryOff(options);
  /* `--settings` outranks the launch env and the account's own settings, which
     a provider launch never reads, so it carries the value they name. */
  const mcpNegotiation = record(sourceSettings.env)?.[CLAUDE_MCP_NEGOTIATION_ENV]
    ?? ((options.publicationEnv ?? process.env)[CLAUDE_MCP_NEGOTIATION_ENV] || "legacy");
  atomicWrite(result.settingsPath, JSON.stringify({
    ...settingsWithoutMcp,
    ...approvalSettings,
    ...(memoryOff ? { autoMemoryEnabled: false } : {}),
    // Claude reapplies settings.env after startup, over the child's launch env.
    env: { ...(record(settingsWithoutMcp.env) ?? {}), ...publicationIdentity,
      [CLAUDE_MCP_NEGOTIATION_ENV]: mcpNegotiation,
      ...(memoryOff ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}) },
    hooks: { ...hooks, PreToolUse: preToolUse,
      ...(memoryHook ? { UserPromptSubmit: [...promptHooks, { hooks: [memoryHook] }] } : {}) },
  }, null, 2) + "\n", 0o600);
  atomicWrite(result.mcpConfigPath, JSON.stringify({ mcpServers }, null, 2) + "\n", 0o600);
  return result;
}

export function fenceViewerSpawnPrompt(engine: AgentEngine, prompt: string): string {
  if (engine !== "codex") return prompt;
  return [prompt.trim(), VIEWER_SPAWN_PROMPT_FENCE].filter(Boolean).join("\n\n");
}
