import { collectProviderOpen, type ProviderOpen } from "@/lib/externalRelay/providerOpens";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { OwnerTurnDiagnostic } from "@/lib/externalRelay/diagnostic";
import { resolveBinary } from "@/lib/agent/cli";
import { codexSubagentArgs } from "./codexSpawnPolicy";
import { agentCodexPublicationArgs, agentPublicationIdentityEnv } from "@/lib/git/agentPublicationIdentity";
import {
  claudeManagedEnvironment,
  claudeProviderForHome,
} from "@/lib/accounts/claude";
import type { AccountContext } from "@/lib/accounts/contracts";
import { statePath } from "@/lib/configDir";
import {
  launchDetached,
  headlessRuns,
  reviewerEnvironment,
  terminateHeadlessReviewerGroup,
  terminateHeadlessReviewerGroupAndWait,
  type HeadlessReviewRuntime,
  type LiveRun,
} from "./headless";
import {
  mapAgentLine,
  type EphemeralAgentEvent,
} from "@/lib/externalRelay/progress";

export class EphemeralProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EphemeralProfileError";
  }
}
export type EphemeralAgentRequest = {
  /** Guest context has no shared native history, hooks or memory. */
  privateContext?: boolean;
  session?: { mode: "start" | "resume"; id: string | null; cwd: string; codexHome?: string };
  key: string;
  engine: "claude" | "codex";
  model: string;
  effort: string | null;
  account: AccountContext;
  ["prompt"]: string;
  schema: object;
  runDir: string;
  hardCapMs: number;
  /** The engine's own native web search, the one tool a relay answer may use (relay.md §B.6). */
  webSearch?: boolean;
  authorizeLaunch?(): void;
  inputImages?: readonly string[];
  inputFile?: string;
  imageGeneration?: { readableRoot: string; readableMediaRoot?: string };
  onEvent?: (event: EphemeralAgentEvent) => void;
  /** A test runtime may shorten the timer without weakening the configured cap. */
  runtime?: HeadlessReviewRuntime & { timeoutMs?: number };
};
/**
 * Whether one `codex exec --json` line is the provider's refusal of the turn
 * for a spent usage window. Only an error record counts (`error` or
 * `turn.failed`), never an agent message that happens to quote the wording.
 */
export function codexUsageLimitRecord(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as { type?: unknown; message?: unknown; codex_error_info?: unknown; error?: unknown };
  if (record.type !== "error" && record.type !== "turn.failed") return false;
  const error = record.error && typeof record.error === "object"
    ? record.error as { message?: unknown; codex_error_info?: unknown } : null;
  const code = [record.codex_error_info, error?.codex_error_info].find(value => typeof value === "string");
  if (code === "usage_limit" || code === "usage_limit_exceeded") return true;
  const message = typeof record.message === "string" ? record.message : typeof error?.message === "string" ? error.message : "";
  return /^You['’]ve (?:hit|reached) your (?:[\w-]+ )?usage limit\b/i.test(message.trim());
}

export type EphemeralAgentResult = {
  /** The run failed because the provider refused it for a spent usage window. */
  usageLimited?: true;
  providerOpens?: ProviderOpen[];
  diagnostic?: OwnerTurnDiagnostic;
  threadId?: string | null;
  imageHome?: string;
  sessionId?: string | null;
  promptTokens?: number | null;
  compacted?: boolean;
  status: "done" | "failed" | "timeout" | "violation" | "cancelled";
  answer: unknown;
  durationMs: number;
  code: number | null;
  signal: NodeJS.Signals | null;
};
export type EphemeralAgentRun = {
  pid: number | null;
  identity: string | null;
  done: Promise<EphemeralAgentResult>;
  cancel(): void;
  /** Owner runs only: adopt a failure the caller already journaled, before it cancels. */
  diagnose?(diagnostic: OwnerTurnDiagnostic): void;
};
export type EphemeralCommand = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  stdin: string;
  stdinFile?: string;
  outputPath: string | null;
  sessionId: null;
  reviewerPath: null;
};
const answerEnvironment = (base: NodeJS.ProcessEnv) =>
  reviewerEnvironment(base, undefined, ["LLV_SPAWN_CAPABILITY", "LLV_RELAY_CREDENTIAL"]);
function answerHome(account: AccountContext, sessionHome?: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(account.accountId))
    throw new EphemeralProfileError("invalid account id");
  const source = path.join(account.home, "auth.json");
  if (!fs.existsSync(source) || !fs.statSync(source).isFile())
    throw new EphemeralProfileError("auth file unavailable");
  const home = sessionHome ?? statePath(`external-relay/codex-homes/${account.accountId}`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const link = path.join(home, "auth.json");
  try {
    if (fs.readlinkSync(link) === source) return home;
  } catch {
    // A missing or non-symlink auth path is replaced atomically below.
  }
  const temporary = path.join(home, `.auth-${crypto.randomUUID()}`);
  try {
    fs.symlinkSync(source, temporary);
    fs.renameSync(temporary, link);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return home;
}
function writeCatalog(
  account: AccountContext,
  home: string,
  model: string,
  runDir: string,
): string {
  const caches = [
    path.join(home, "models_cache.json"),
    path.join(account.home, "models_cache.json"),
  ];
  let found: Record<string, unknown> | null = null;
  let sawCache = false;
  let validCache = false;
  for (const cache of caches) {
    if (!fs.existsSync(cache)) continue;
    sawCache = true;
    try {
      const models = JSON.parse(fs.readFileSync(cache, "utf8")).models;
      if (!Array.isArray(models)) continue;
      validCache = true;
      const entry = models.find(
        (item) => item && typeof item === "object" && item.slug === model,
      );
      if (entry) {
        found = entry;
        break;
      }
    } catch {
      // A stale or invalid answer-home cache must not hide the account cache.
    }
  }
  if (!sawCache) throw new EphemeralProfileError("model catalog unavailable");
  if (!validCache) throw new EphemeralProfileError("model catalog invalid");
  if (!found)
    throw new EphemeralProfileError("model absent from catalog");
  const {
    multi_agent_version: _agents,
    apply_patch_tool_type: _patch,
    ...entry
  } = found;
  const file = path.join(runDir, "catalog.json");
  fs.writeFileSync(file, JSON.stringify({ models: [entry] }), { mode: 0o600 });
  return file;
}
export function buildEphemeralCommand(
  request: EphemeralAgentRequest,
): EphemeralCommand {
  if (request.privateContext && request.session)
    throw new EphemeralProfileError("private context cannot resume or persist a session");
  if (
    !Number.isInteger(request.hardCapMs) ||
    request.hardCapMs < 60_000 ||
    request.hardCapMs > 14_400_000
  )
    throw new EphemeralProfileError("invalid hard cap");
  fs.mkdirSync(request.runDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(request.runDir, "cwd"), {
    recursive: true,
    mode: 0o700,
  });
  const schemaPath = path.join(request.runDir, "schema.json");
  fs.writeFileSync(schemaPath, JSON.stringify(request.schema), { mode: 0o600 });
  if (request.engine === "claude") {
    if (request.account.claudeProvider)
      throw new EphemeralProfileError("provider account answer profile unavailable");
    const provider = claudeProviderForHome(request.account.home);
    if (provider)
      throw new EphemeralProfileError("provider account answer profile unavailable");
    const baseEnv =
      request.account.kind === "managed"
        ? claudeManagedEnvironment(request.account.home, request.account.env)
        : { ...request.account.env };
    if (request.privateContext) {
      const home = path.join(request.runDir, "claude-home");
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      const credentials = path.join(request.account.home, ".credentials.json");
      if (fs.existsSync(credentials)) fs.copyFileSync(credentials, path.join(home, ".credentials.json"));
      baseEnv.CLAUDE_CONFIG_DIR = home;
      // Credential storage is independent of config/history. Pin the selected
      // account after managed-env sanitization, including Keychain-only accounts.
      baseEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR = request.account.home;
      baseEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
      // A request-local config and --no-session-persistence do not stop native
      // exporters or diagnostic paths inherited from the owner process.
      for (const key of Object.keys(baseEnv)) {
        if (key.startsWith("OTEL_") || [
          "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA", "ANTHROPIC_LOG", "DEBUG", "CLAUDE_DEBUG",
          "CLAUDE_CODE_DEBUG_LOG_LEVEL", "CLAUDE_CODE_DEBUG_LOGS_DIR", "CLAUDE_CODE_DIAGNOSTICS_FILE",
          "CLAUDE_CODE_SESSION_LOG", "CLAUDE_CODE_PERFETTO_TRACE", "CLAUDE_CODE_PROFILE_QUERY",
          "CLAUDE_CODE_PROFILE_STARTUP", "CLAUDE_CODE_FRAME_TIMING_LOG", "CLAUDE_CODE_TERMINAL_RECORDING",
          "CLAUDE_PTY_RECORD", "CLAUDE_RUNNER_DEBUG_LOG_PATH",
        ].includes(key)) delete baseEnv[key];
      }
      baseEnv.CLAUDE_CODE_ENABLE_TELEMETRY = "0";
      baseEnv.DISABLE_TELEMETRY = "1";
      baseEnv.DISABLE_ERROR_REPORTING = "1";
      baseEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    }
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      ...(request.inputFile ? ["--input-format", "stream-json"] : []),
      "--verbose",
      "--restricted",
      "--safe-mode",
      "--tools",
      request.webSearch ? "WebSearch" : "",
      ...(request.webSearch ? ["--allowedTools", "WebSearch"] : []),
      "--strict-mcp-config",
      "--settings",
      JSON.stringify({ env: agentPublicationIdentityEnv(baseEnv), ...(request.privateContext ? { autoMemoryEnabled: false, disableAllHooks: true } : {}) }),
      "--json-schema",
      JSON.stringify(request.schema),
      ...(request.session ? [request.session.mode === "resume" ? "--resume" : "--session-id", request.session.id!, "--autocompact", "auto"] : ["--no-session-persistence"]),
      "--model",
      request.model,
      ...(request.effort ? ["--effort", request.effort] : []),
    ];
    return {
      command: resolveBinary("claude"),
      args,
      env: answerEnvironment(baseEnv),
      stdin: request.inputFile ? "" : request.prompt,
      ...(request.inputFile ? { stdinFile: request.inputFile } : {}),
      outputPath: null,
      sessionId: null,
      reviewerPath: null,
    };
  }
  const home = answerHome(request.account, request.session?.codexHome ?? (request.privateContext || request.imageGeneration ? path.join(request.runDir, "codex-home") : undefined));
  const catalog = writeCatalog(
    request.account,
    home,
    request.model,
    request.runDir,
  );
  const output = path.join(request.runDir, "answer.json");
  // A rerun in the same directory never reads an earlier run's answer.
  fs.rmSync(output, { force: true });
  const binary = resolveBinary("codex");
  const args = [
    "exec",
    ...(request.session?.mode === "resume" ? ["resume", request.session.id!] : []),
    ...codexSubagentArgs(binary, false, request.account.env),
    ...(request.inputImages ?? []).flatMap(file => ["--image", file]),
    "--disable",
    "shell_tool",
    "--disable",
    "unified_exec",
    "--disable",
    "apps",
    "--disable",
    "plugins",
    "--disable",
    "goals",
    ...(request.imageGeneration ? [] : ["--disable", "image_generation"]),
    "--disable",
    "memories",
    "--disable",
    "browser_use",
    "--disable",
    "computer_use",
    "--disable",
    "sleep_tool",
    "--disable",
    "view_image",
    "-",
    ...(request.session ? [] : ["--ephemeral"]),
    "--ignore-user-config",
    "--ignore-rules",
    "--skip-git-repo-check",
    "--json",
    "--output-schema",
    schemaPath,
    "--output-last-message",
    output,
    ...(request.imageGeneration ? ["-c", 'default_permissions="relay"', "-c", `permissions.relay.filesystem={${JSON.stringify(request.imageGeneration.readableRoot)}="read"${request.imageGeneration.readableMediaRoot ? `,${JSON.stringify(request.imageGeneration.readableMediaRoot)}="read"` : ""}}`] : request.session?.mode === "resume" ? ["-c", 'sandbox_mode="read-only"'] : ["-s", "read-only"]),
    "-c",
    "cli_auth_credentials_store=file",
    "-c",
    `web_search=${request.webSearch ? "cached" : "disabled"}`,
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    "skills.include_instructions=false",
    "-c",
    "include_environment_context=false",
    "-c",
    "include_apps_instructions=false",
    "-c",
    "include_collaboration_mode_instructions=false",
    "-c",
    "include_permissions_instructions=false",
    "-c",
    "tools.experimental_request_user_input.enabled=false",
    "-c",
    `model_catalog_json=${JSON.stringify(catalog)}`,
    "-m",
    request.model,
    ...(request.effort
      ? ["-c", `model_reasoning_effort=${request.effort}`]
      : []),
  ];
  if (request.session) {
    const entry = JSON.parse(fs.readFileSync(catalog, "utf8")).models[0];
    if (!entry.auto_compact_token_limit && Number.isFinite(entry.context_window))
      args.push("-c", `model_auto_compact_token_limit=${Math.floor(entry.context_window * 0.9)}`);
  }
  args.push(...agentCodexPublicationArgs({}, request.account.env));
  const env: NodeJS.ProcessEnv = { ...request.account.env, CODEX_HOME: home };
  if (request.privateContext) {
    // --ephemeral only disables session history. Native diagnostics and SQLite
    // overrides can still write the entire model request outside CODEX_HOME.
    for (const key of Object.keys(env)) {
      if (key.startsWith("OTEL_") || ["CODEX_ROLLOUT_TRACE_ROOT", "CODEX_SQLITE_HOME",
        "CODEX_TUI_RECORD_SESSION", "CODEX_TUI_SESSION_LOG_PATH", "RUST_LOG"].includes(key)) delete env[key];
    }
  }
  return {
    command: binary,
    args,
    env: answerEnvironment(env),
    stdin: request.prompt,
    outputPath: output,
    sessionId: null,
    reviewerPath: null,
  };
}
export async function runEphemeralAgent(
  request: EphemeralAgentRequest,
): Promise<EphemeralAgentRun> {
  let built: EphemeralCommand;
  try {
    built = buildEphemeralCommand(request);
  } catch (error) {
    if (error instanceof EphemeralProfileError) throw error;
    throw new EphemeralProfileError("answer profile unavailable");
  }
  const stdout = path.join(request.runDir, "stdout.log");
  const stderr = path.join(request.runDir, "stderr.txt");
  let offset = 0;
  let remainder = "";
  const decoder = new StringDecoder("utf8");
  let resultEvent: Record<string, unknown> | null = null;
  let timedOut = false;
  let cancelled = false;
  let violation = false;
  let sawClaudeInit = false;
  let usageLimited = false;
  const providerOpens: ProviderOpen[] = [];
  let providerOpened = false;
  let sessionId: string | null = null;
  let compacted = false;
  let promptTokens: number | null = null;
  let pid: number | null = null;
  let identity: string | null = null;
  const cancel = () => {
    cancelled = true;
    if (pid)
      terminateHeadlessReviewerGroup(pid, identity, {
        ownedByLiveHandle: true,
      });
  };
  const tail = (final = false) => {
    let content: Buffer;
    try {
      const fd = fs.openSync(stdout, "r");
      try {
        const size = fs.fstatSync(fd).size;
        content = Buffer.alloc(Math.max(0, size - offset));
        fs.readSync(fd, content, 0, content.length, offset);
        offset = size;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }
    const lines = (remainder + decoder.write(content) + (final ? decoder.end() : "")).split("\n");
    remainder = lines.pop() ?? "";
    if (final && remainder) {
      lines.push(remainder);
      remainder = "";
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (item?.type === "result") resultEvent = item;
        if (request.engine === "codex" && codexUsageLimitRecord(item)) usageLimited = true;
        if ((request.session || request.imageGeneration) && item?.type === "thread.started" && typeof item.thread_id === "string" && (!request.imageGeneration || /^[A-Za-z0-9_-]{1,128}$/.test(item.thread_id))) sessionId = item.thread_id;
        if (request.session) {
          if (item?.type === "system" && item.subtype === "init" && typeof item.session_id === "string") sessionId = item.session_id;
          if (item?.type === "system" && item.subtype === "compact_boundary" || item?.item?.type === "context_compaction") compacted = true;
          const tokens = item?.usage?.input_tokens;
          if (typeof tokens === "number" && Number.isFinite(tokens)) promptTokens = tokens;
        }
        if (item?.type === "system" && item?.subtype === "init")
          sawClaudeInit = true;
      } catch {
        /* mapper ignores malformed lines */
      }
      for (const event of mapAgentLine(request.engine, line, { webSearch: request.webSearch === true, session: !!request.session, imageGeneration: request.imageGeneration !== undefined })) {
        if (event.type === "provider_open") { collectProviderOpen(providerOpens, event.open); if (!event.open.search) providerOpened = true; }
        if (event.type !== "note" || !providerOpened) request.onEvent?.(event);
        if (event.type === "violation") {
          violation = true;
          cancel();
        }
      }
    }
  };
  let finish!: (result: EphemeralAgentResult) => void;
  const done = new Promise<EphemeralAgentResult>((resolve) => {
    finish = resolve;
  });
  const ticker = setInterval(tail, 250);
  ticker.unref();
  const launch = () => launchDetached({
    key: request.key,
    built,
    cwd: request.session?.cwd ?? path.join(request.runDir, "cwd"),
    stdoutPath: stdout,
    stderrPath: stderr,
    timeoutMs: request.runtime?.timeoutMs ?? request.hardCapMs,
    runtime: request.runtime,
    onTimeout: () => {
      timedOut = true;
    },
    onExit: (run: LiveRun) => {
      clearInterval(ticker);
      tail(true);
      headlessRuns.delete(request.key);
      let answer: unknown = null;
      try {
        answer =
          request.engine === "codex"
            ? JSON.parse(fs.readFileSync(built.outputPath!, "utf8"))
            : resultEvent?.subtype === "success"
              ? resultEvent.structured_output
              : null;
      } catch {
        /* invalid answer */
      }
      const exit = run.exit;
      const status: EphemeralAgentResult["status"] =
        violation ||
        (request.engine === "claude" &&
          !sawClaudeInit &&
          exit?.code === 0 &&
          exit.signal === null)
          ? "violation"
          : timedOut
            ? "timeout"
            : cancelled
              ? "cancelled"
              : exit?.code === 0 &&
                  exit.signal === null &&
                  answer &&
                  typeof answer === "object"
                ? "done"
                : "failed";
      finish({
        ...(status === "failed" && usageLimited ? { usageLimited: true as const } : {}),
        providerOpens,
        ...(request.imageGeneration && request.engine === "codex" ? { threadId: sessionId, imageHome: built.env.CODEX_HOME } : {}),
        ...(request.session ? { sessionId, promptTokens, compacted } : {}),
        status,
        answer,
        durationMs: Date.now() - run.startedAt,
        code: exit?.code ?? null,
        signal: exit?.signal ?? null,
      });
    },
  });
  const launchAuthorized = () => {
    request.authorizeLaunch?.();
    return launch();
  };
  let launched: ReturnType<typeof launchDetached>;
  try {
    if (request.engine === "codex") {
      const { waitForCodexProcess, withCodexCliLaunch } = await import("@/lib/codexUpdate/installation");
      launched = await withCodexCliLaunch(request.runtime?.command ?? built.command, async () => launchAuthorized(), async result => {
        if (!result?.pid) return;
        try { await waitForCodexProcess(result.handle); }
        catch (error) {
          const run = headlessRuns.get(request.key);
          if (run) await terminateHeadlessReviewerGroupAndWait(result.pid, run.identity, { ownedByLiveHandle: true, graceMs: 0, killWaitMs: 1_000 });
          throw error;
        }
      });
    } else launched = launchAuthorized();
  } catch (error) {
    clearInterval(ticker);
    finish({ status: "failed", answer: null, durationMs: 0, code: null, signal: null });
    const run = headlessRuns.get(request.key);
    if (run?.child.pid) await terminateHeadlessReviewerGroupAndWait(run.child.pid, run.identity, { ownedByLiveHandle: true, graceMs: 0, killWaitMs: 1_000 });
    throw error;
  }
  if (!launched) {
    clearInterval(ticker);
    finish({
      status: "failed",
      answer: null,
      durationMs: 0,
      code: null,
      signal: null,
    });
  } else {
    pid = launched.pid;
    identity = launched.identity;
  }
  return { pid, identity, done, cancel };
}
