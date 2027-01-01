import { withoutOperatorCredentials } from "./operatorCredentials";
import { engineMemoryOff } from "@/lib/memory/source";
import { CodexLaunchError, diagnostic, runCodexProbe } from "./codexProbe";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Reviewed features that do not create agent threads. Everything else reported
 * by a denied launch's interpreter is disabled, including future features. */
export const CODEX_SINGLE_AGENT_FEATURES: ReadonlySet<string> = new Set([
  "code_mode", "code_mode_host", "code_mode_only", "compaction_image_budget",
  "computer_use", "content_item_kinds", "enable_request_compression", "fast_mode", "goals",
  "hooks", "image_generation", "mentions_v2", "network_proxy",
  "prevent_idle_sleep", "realtime_conversation", "secret_auth_storage",
  "shell_snapshot", "shell_tool", "skill_mcp_dependency_install", "skill_search",
  "sleep_tool", "system_proxy_fallback", "tool_call_mcp_elicitation",
  "unbounded_connection_retries", "unified_exec", "unified_exec_tty",
  "view_image", "workspace_dependencies", "write_stdin_approval",
]);

// Codex's legacy.rs aliases are absent from `features list`, but participate
// in the merged feature map and can override a canonical false value.
const CODEX_FEATURE_ALIASES: Readonly<Record<string, string>> = {
  connectors: "apps",
  enable_experimental_windows_sandbox: "experimental_windows_sandbox",
  experimental_use_unified_exec_tool: "unified_exec",
  request_permissions: "exec_permission_approvals",
  web_search: "web_search_request",
  imagegenext: "image_generation",
  collab: "multi_agent",
  memory_tool: "memories",
  telepathy: "chronicle",
  codex_hooks: "hooks",
};

function codexDeniedAliases(features: readonly CodexFeature[]): string[] {
  const denied = new Set(codexDeniedFeatures(features));
  return Object.entries(CODEX_FEATURE_ALIASES)
    .filter(([, canonical]) => denied.has(canonical)).map(([alias]) => alias);
}

export interface CodexFeature {
  name: string;
  stage: string;
  enabled: boolean;
}

export function parseCodexFeatures(output: string): CodexFeature[] {
  const features: CodexFeature[] = [];
  for (const line of output.trim().split(/\r?\n/)) {
    const match = /^([a-z][a-z0-9_.]*)\s+(stable|experimental|under development|deprecated|removed)\s+(true|false)$/.exec(line.trim());
    if (!match || features.some((feature) => feature.name === match[1])) {
      throw new Error("Codex features could not be enumerated safely; sub-agent policy refuses this launch");
    }
    features.push({ name: match[1], stage: match[2], enabled: match[3] === "true" });
  }
  if (!features.some((feature) => feature.name === "multi_agent")) {
    throw new Error("Codex features could not be enumerated safely; sub-agent policy refuses this launch");
  }
  return features;
}

type FeatureReader = (binary: string, env: NodeJS.ProcessEnv) => CodexFeature[];
let testReader: FeatureReader | undefined;

/** Scoped test override; undefined opts into the real interpreter probe. */
export function setCodexFeatureReaderForTest(reader: FeatureReader | undefined): () => void {
  if (process.env.NODE_ENV !== "test") throw new Error("Codex feature test reader is unavailable");
  const previous = testReader;
  testReader = reader;
  return () => { testReader = previous; };
}

function featureProbe(source: NodeJS.ProcessEnv, probeSource: NodeJS.ProcessEnv) {
  // The Docker shim resolves the interpreter under HOME in the host mount
  // namespace. Its probe files must live on that shared mount as well.
  const hostShim = source.LLV_DOCKER_NSENTER_SHIMS === "1";
  const sharedHome = source.HOME ?? os.homedir();
  const base = hostShim ? path.join(sharedHome, ".cache", "delegatus", "codex-feature-probes") : os.tmpdir();
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(base, "delegatus-codex-features-"));
  try {
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    const temporary = path.join(root, "tmp");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(temporary);
    return { root, settings: {
      cwd: hostShim ? sharedHome : root,
      env: { ...probeSource, HOME: hostShim ? sharedHome : home, USERPROFILE: home, CODEX_HOME: codexHome,
        XDG_CONFIG_HOME: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache"),
        TMPDIR: temporary, TMP: temporary, TEMP: temporary,
        LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" },
      encoding: "utf8" as const, timeout: 10_000, maxBuffer: 1024 * 1024,
    } };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export async function readCodexFeaturesAsync(binary: string, source: NodeJS.ProcessEnv = process.env, deadline?: number): Promise<CodexFeature[]> {
  const env = withoutOperatorCredentials(source);
  if (testReader) return testReader(binary, env);
  const { root, settings } = featureProbe(source, env);
  try {
    const result = await runCodexProbe(binary, ["features", "list"], settings, deadline);
    if (result.status !== 0) throw new CodexLaunchError(diagnostic(result, "features list"));
    try { return parseCodexFeatures(result.stdout); }
    catch {
      const reason = diagnostic(result, "features list");
      throw new CodexLaunchError(reason === "unavailable" ? "too-old" : reason);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

/** Read the exact launch binary, without account configuration, auth or a turn.
 * No cache: replacing the interpreter must also replace its feature inventory. */
export function readCodexFeatures(binary: string, source: NodeJS.ProcessEnv = process.env): CodexFeature[] {
  const probeSource = withoutOperatorCredentials(source);
  if (testReader) return testReader(binary, probeSource);
  const { root, settings } = featureProbe(source, probeSource);
  try {
    // eslint-disable-next-line no-restricted-syntax -- Synchronous command builders only.
    const result = spawnSync(binary, ["features", "list"], settings);
    if (result.error || result.status !== 0) {
      throw new Error("Codex features could not be enumerated safely; sub-agent policy refuses this launch");
    }
    return parseCodexFeatures(result.stdout);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

/** Removed flags have no runtime effect. Grants for plugins remain separate. */
export function codexDeniedFeatures(features: readonly CodexFeature[]): string[] {
  return [...new Set(["multi_agent", "multi_agent_v2", ...features
    .filter((feature) => feature.stage !== "removed" && !CODEX_SINGLE_AGENT_FEATURES.has(feature.name))
    .map((feature) => feature.name)])];
}

/** The reviewer this launch names to Codex, or null when it names none.
 * With no reviewer configured, Codex 0.180.0 gives `on-request` approvals under
 * `workspace-write` to its own automatic reviewer. A launch that allows
 * sub-agents and may ask for approval names the reviewer of the account's own
 * config.toml, and a person when that file names none or cannot be read. The
 * value is always explicit: a trusted project's `.codex/config.toml` would
 * otherwise replace the account's choice. A launch that denies sub-agents
 * always names a person. `approvalPolicy` is the policy the launch passes to
 * Codex; without one Codex decides from configuration and may ask. */
export function codexApprovalReviewer(codexHome: string | undefined, allowSubagents = false, approvalPolicy?: string | null): string | null {
  if (!allowSubagents) return "user";
  if (approvalPolicy === "never") return null;
  try {
    const file = path.join(codexHome ?? path.join(os.homedir(), ".codex"), "config.toml");
    const configured = (Bun.TOML.parse(fs.readFileSync(file, "utf8")) as { approvals_reviewer?: unknown }).approvals_reviewer;
    return typeof configured === "string" ? configured : "user";
  } catch { return "user"; }
}

export function codexReviewerArgs(reviewer: string | null): string[] {
  return reviewer === null ? [] : ["-c", `approvals_reviewer=${JSON.stringify(reviewer)}`];
}

/** `terminal` carries the account home of an interactive launch and the
 * approval policy on its command line, if any. */
export function codexSubagentArgs(binary: string, allowSubagents = false, env: NodeJS.ProcessEnv = process.env, terminal?: { features?: CodexFeature[]; codexHome: string; approvalPolicy?: string | null }): string[] {
  const features = terminal?.features ?? (!allowSubagents || terminal ? readCodexFeatures(binary, env) : []);
  const isolation = terminal && features.some((feature) => feature.name === "daemon_auto_start") ? ["--no-daemon"] : [];
  if (allowSubagents) return [...isolation, "-c", "agents.enabled=true",
    ...(terminal ? codexReviewerArgs(codexApprovalReviewer(terminal.codexHome, true, terminal.approvalPolicy)) : [])];
  return [...isolation, ...singleAgentArgs(features)];
}

export function singleAgentArgs(features: CodexFeature[]): string[] {
  // Older supported interpreters reject --disable for a feature they do not
  // know. Their reported inventory still determines every emitted CLI flag.
  const reported = new Set(features.map((feature) => feature.name));
  return ["-c", "agents.enabled=false", ...codexReviewerArgs("user"),
    ...codexDeniedAliases(features).flatMap((alias) => ["-c", `features.${alias}=false`]),
    ...codexDeniedFeatures(features).filter((name) => reported.has(name))
    .flatMap((feature) => ["--disable", feature])];
}

export function codexSubagentConfig(features: readonly CodexFeature[], allowSubagents: boolean, configuredKeys: readonly string[] = []): Record<string, boolean> {
  return allowSubagents ? { multi_agent: true } : Object.fromEntries([
    ...codexDeniedFeatures(features), ...codexDeniedAliases(features),
    ...configuredKeys.filter((key) => !CODEX_SINGLE_AGENT_FEATURES.has(CODEX_FEATURE_ALIASES[key] ?? key)),
  ].map((name) => [name, false]));
}

/** Resolve the memory feature once for a launch and share it with both the
 * delivery ledger and app-server config. Codex's denied-subagent policy turns
 * off memories even when the account config enables them. */
export async function codexNativeMemoryEnabled(codexHome: string | undefined, allowSubagents: boolean | undefined, cleanMemory: boolean): Promise<boolean> {
  if (engineMemoryOff({ cleanMemory }) || allowSubagents !== true) return false;
  if (!codexHome) return true;
  let config: { features?: { memories?: boolean }; memories?: { use_memories?: boolean } } = {};
  try { config = Bun.TOML.parse(await fs.promises.readFile(path.join(codexHome, "config.toml"), "utf8")) as typeof config; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return !engineMemoryOff({ cleanMemory }) && config.features?.memories !== false && config.memories?.use_memories !== false;
}

/** The Video Understanding app (`video_understanding.get_metadata` and
 * `video_understanding.video_view` in `codex_apps`). Codex serves it through
 * the `apps` feature, which a single-agent launch otherwise disables with every
 * other unreviewed feature. */
export const CODEX_VIDEO_APP_CONNECTOR = "connector_openai_video_tool";
/** Models whose sessions get that one app: GPT-6.3 Astra reads video natively. */
export const CODEX_VIDEO_APP_MODELS: ReadonlySet<string> = new Set(["gpt-6.3-astra"]);

export function codexVideoAppModel(model: string | null | undefined): boolean {
  return typeof model === "string" && CODEX_VIDEO_APP_MODELS.has(model);
}

/**
 * Turning `apps` on would also expose every connector the account has
 * installed (mail, repositories, documents). These settings keep the rest of
 * the policy: every app is disabled by default, destructive and open-world
 * tools stay off, and only the Video Understanding connector is enabled.
 * `app/list` on Codex 0.178.0 reports exactly one enabled app under them.
 * The thread config restates them because its `features` table replaces the
 * app-server's (codexHeadlessConfig.ts), so the launch flags alone leave
 * `codex_apps` out of the thread.
 */
export function codexVideoAppThreadConfig(): { features: Record<string, boolean>; apps: Record<string, Record<string, boolean>> } {
  return {
    features: { apps: true, connectors: true },
    apps: {
      _default: { enabled: false, destructive_enabled: false, open_world_enabled: false },
      [CODEX_VIDEO_APP_CONNECTOR]: { enabled: true },
    },
  };
}

/** The same settings as app-server launch overrides. */
export function codexVideoAppArgs(): string[] {
  const { features, apps } = codexVideoAppThreadConfig();
  return [
    ...Object.entries(features).map(([name, value]) => `features.${name}=${value}`),
    ...Object.entries(apps).flatMap(([app, fields]) => Object.entries(fields).map(([field, value]) => `apps.${app}.${field}=${value}`)),
  ].flatMap((setting) => ["-c", setting]);
}

/* Feature keys other launch code and its tests read as `-c features.<key>`;
   every supported interpreter accepts them through `-c`. */
const CODEX_CONFIG_FEATURE_KEYS: ReadonlySet<string> = new Set(["multi_agent", "multi_agent_v2", "plugins", "memories", "apps", "connectors"]);

/**
 * Splits an app-server launch's feature settings. Codex 0.178.0's app-server
 * validates `-c` against its config schema and exits on a feature the
 * inventory lists but the schema lacks (`chatgpt_account_switching`, `pets`
 * and eighteen others), which 0.177.1 accepted. `app-server --disable <name>`
 * takes any name the interpreter reports, on every supported version. So a
 * reported feature turned off goes to `--disable`; aliases, the config keys
 * above and enabled values stay `-c features.<name>=<value>`.
 */
export function codexAppServerFeatureArgs(settings: Readonly<Record<string, boolean>>, reported: readonly CodexFeature[]): { config: string[]; disable: string[] } {
  const names = new Set(reported.map((feature) => feature.name));
  const config: string[] = [], disable: string[] = [];
  for (const [name, enabled] of Object.entries(settings)) {
    if (!enabled && names.has(name) && !CODEX_CONFIG_FEATURE_KEYS.has(name)) disable.push("--disable", name);
    else config.push("-c", `features.${name}=${enabled}`);
  }
  return { config, disable };
}
