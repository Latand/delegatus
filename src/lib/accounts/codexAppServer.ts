import { withoutUnsupportedApiCredentials } from "../environmentIsolation";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { findAgentBinary } from "../../../bin/agent-binaries.mjs";
import { CodexPinnedProtocol, probeCodexVersion, resolveCodexProtocol, type CodexSchemaGenerator } from "./codexPinnedProtocol";
import { paidCredits } from "./creditGuard";

import {
  CodexAppServerProtocolError,
  parseAppServerMessage,
  redactAppServerDetail,
  type AppServerEnvelope,
  type AppServerRequestId,
} from "./codexAppServerProtocol";
import { signalDetachedProcessGroup, signalProcessGroup, type ProcessSignal } from "../processGroup";
import { cleanCodexArgs, openCleanCodexHome, type CleanCodexHome } from "../agent/cleanCodexHome";
import { headlessCodexThreadConfig } from "../codexHeadlessConfig";

export interface CodexAppServerChild {
  pid?: number;
  stdin: Pick<ChildProcessWithoutNullStreams["stdin"], "write" | "end">;
  stdout: Pick<ChildProcessWithoutNullStreams["stdout"], "on">;
  stderr?: Pick<ChildProcessWithoutNullStreams["stderr"], "on">;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type CodexAppServerSpawn = (home: string, args: readonly string[]) => CodexAppServerChild;

export interface CodexAppServerClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export interface CodexAppServerOptions {
  /** Local caller custody, checked after launch preparation and before spawn. */
  assertCurrent?: () => void;
  home: string;
  /** Executable used for launch admission; tests and embedded callers can pin a private fixture. */
  launchBinary?: string;
  /** Complete argv for a specialised app-server consumer. */
  args?: readonly string[];
  cleanRepository?: boolean;
  spawn?: CodexAppServerSpawn;
  clock?: CodexAppServerClock;
  requestTimeoutMs?: number;
  shutdownGraceMs?: number;
  maxStdoutBufferBytes?: number;
  signalProcess?: ProcessSignal;
  readProtocolVersion?: (binary: string, env: NodeJS.ProcessEnv) => string | Promise<string>;
  /** Schema generation for an unpinned executable's additive admission. */
  generateProtocolSchemas?: CodexSchemaGenerator;
  /** Thread migration and voice declare the methods and fields they need.
      Status/sign-in clients stay on the stable surface. */
  protocolProfile?: "account" | "quota" | "thread-control" | "voice";
}

export interface DeviceCodeChallenge {
  loginId: string;
  verificationUrl: string;
  userCode: string;
}

export interface AppServerAccount {
  type?: string;
  email?: string | null;
  planType?: string | null;
}

export interface AppServerAccountRead {
  account: AppServerAccount | null;
  requiresOpenaiAuth: boolean;
}

export interface AppServerRateLimitWindow {
  usedPercent: number;
  resetsAt: number | null;
  windowDurationMins: number | null;
}

export interface AppServerRateLimits {
  credits?: import("./creditGuard").PaidCredits;
  primary: AppServerRateLimitWindow | null;
  secondary: AppServerRateLimitWindow | null;
  planType: string | null;
}

export type AppServerResetCreditStatus = "available" | "redeeming" | "redeemed" | "unknown";

/** One usage-limit reset credit as `account/rateLimits/read` reports it
    (codex-cli 0.151.0, `rateLimitResetCredits.credits[]`). Timestamps are Unix
    seconds. The opaque backend `id` stays inside the server process. */
export interface AppServerResetCredit {
  id: string;
  status: AppServerResetCreditStatus;
  resetType: string;
  grantedAt: number;
  expiresAt: number | null;
  title: string | null;
  description: string | null;
}

/** `rateLimitResetCredits` summary: `credits` is null when the backend gave
    only the count, and may be capped below `availableCount`. */
export interface AppServerResetCredits {
  availableCount: number;
  credits: AppServerResetCredit[] | null;
}

export interface AppServerRateLimitsRead {
  rateLimits: AppServerRateLimits;
  /** Null when the app-server sent no summary (older codex, or a backend that
      omitted it); never a throw, so limits keep reading without it. */
  resetCredits: AppServerResetCredits | null;
  /** The snapshot's `rateLimitReachedType`: set means the account is out even
      when every window has room, null means it is not. Absent when the
      app-server did not send the field. */
  limitReached?: boolean;
}

/** Outcomes of `account/rateLimitResetCredit/consume` (codex-cli 0.151.0). */
export type AppServerResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
const RESET_CREDIT_OUTCOMES: ReadonlySet<string> = new Set<AppServerResetCreditOutcome>(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"]);

export interface AppServerThreadRef {
  id: string;
  path: string | null;
}

export interface AppServerNotification {
  method: string;
  params: unknown;
}

export interface AppServerRequest {
  id: string | number;
  method: string;
  params: unknown;
}

export interface CodexAppServerLifecycleEvent {
  type: "failed" | "closed" | "reaped";
  error?: CodexAppServerError;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
/* Resume/read responses can contain a whole long-running thread in one JSONL
   envelope. Keep the transport bounded while allowing realistic coordinator
   histories to cross the app-server boundary. */
const DEFAULT_MAX_STDOUT_BUFFER_BYTES = 64 * 1024 * 1024;
const CODEX_ACCOUNT_APP_SERVER_ARGS = [
  "-c",
  "cli_auth_credentials_store=file",
  "-c",
  "mcp_servers={}",
  "app-server",
] as const;
const defaultClock: CodexAppServerClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

/* A process that starts app-servers (the quota worker) can exit while a probe
   still waits: the client's own shutdown runs only when the probe settles, and
   the detached group outlives its starter. Such a process opts in, and every
   group it started and has not yet killed is ended as it exits. */
const exitReapedAppServers = new Set<CodexAppServerChild>();
let reapAppServersOnExit = false;

export function reapCodexAppServersOnExit(): void {
  if (reapAppServersOnExit) return;
  reapAppServersOnExit = true;
  process.on("exit", reapLiveCodexAppServers);
}

/** Synchronously SIGKILLs every app-server group this process still owns. */
export function reapLiveCodexAppServers(): void {
  for (const child of exitReapedAppServers) signalDetachedProcessGroup(child, "SIGKILL");
  exitReapedAppServers.clear();
}

export function codexAppServerEnvironment(home: string): NodeJS.ProcessEnv {
  return { ...withoutUnsupportedApiCredentials(process.env), CODEX_HOME: home };
}

/** Account status and sign-in use the same CLI locations as agent launches. */
export function codexAccountBinary(env: NodeJS.ProcessEnv = process.env, lookup = {}): string {
  if (env.LLV_CODEX_BINARY) return env.LLV_CODEX_BINARY;
  // In Docker the bare command resolves to the host's nsenter shim. Keep that
  // boundary instead of selecting a mounted host CLI inside the container.
  if (env.LLV_DOCKER_NSENTER_SHIMS === "1") return "codex";
  return findAgentBinary("codex", lookup) || "codex";
}

function spawnCodexAppServer(home: string, args: readonly string[], binary = codexAccountBinary()): CodexAppServerChild {
  const child = spawn(binary, [...args], {
    env: codexAppServerEnvironment(home),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  return child;
}

/** Errors crossing the app-server boundary are deliberately safe for logs and routes. */
export class CodexAppServerError extends Error {
  constructor(message: string, readonly outcome: "definite" | "unknown" = "definite") {
    super(redactAppServerDetail(message));
    this.name = "CodexAppServerError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function protocolError(message: string): CodexAppServerError {
  return new CodexAppServerError(`Codex app-server protocol error: ${message}`, "unknown");
}

function serverError(value: { code: number; message: string }): CodexAppServerError {
  const message = value.message;
  return new CodexAppServerError(`Codex app-server request failed: ${message}`);
}

function requiredString(value: Record<string, unknown>, key: string, method: string): string {
  if (typeof value[key] !== "string" || !value[key]) throw protocolError(`${method} response is missing ${key}`);
  return value[key] as string;
}

/** `YYYY-MM-DD` of a day that exists: `Date` rolls the 31st of a short month into the next one. */
function isCalendarDate(value: string): boolean {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

function optionalWindow(value: unknown, method: string): AppServerRateLimitWindow | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value) || typeof value.usedPercent !== "number" || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) throw protocolError(`${method} response has an invalid rate-limit window`);
  const resetsAt = value.resetsAt;
  const windowDurationMins = value.windowDurationMins;
  if (resetsAt !== null && resetsAt !== undefined && (typeof resetsAt !== "number" || !Number.isInteger(resetsAt) || resetsAt < 0)) {
    throw protocolError(`${method} response has an invalid reset timestamp`);
  }
  if (windowDurationMins !== null && windowDurationMins !== undefined && (typeof windowDurationMins !== "number" || !Number.isInteger(windowDurationMins) || windowDurationMins < 0)) {
    throw protocolError(`${method} response has an invalid window duration`);
  }
  return {
    usedPercent: value.usedPercent,
    resetsAt: typeof resetsAt === "number" ? resetsAt : null,
    windowDurationMins: typeof windowDurationMins === "number" ? windowDurationMins : null,
  };
}

function optionalResetCredits(value: unknown): AppServerResetCredits | null {
  if (!isRecord(value) || typeof value.availableCount !== "number" || !Number.isInteger(value.availableCount) || value.availableCount < 0) return null;
  const credits = Array.isArray(value.credits)
    ? value.credits.flatMap((item): AppServerResetCredit[] => {
        if (!isRecord(item) || typeof item.id !== "string" || typeof item.grantedAt !== "number") return [];
        const status = item.status === "available" || item.status === "redeeming" || item.status === "redeemed" ? item.status : "unknown";
        return [{
          id: item.id,
          status,
          resetType: typeof item.resetType === "string" ? item.resetType : "unknown",
          grantedAt: item.grantedAt,
          expiresAt: typeof item.expiresAt === "number" ? item.expiresAt : null,
          title: typeof item.title === "string" ? item.title : null,
          description: typeof item.description === "string" ? item.description : null,
        }];
      })
    : null;
  return { availableCount: value.availableCount, credits };
}

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(reason: Error): void;
  timeout: ReturnType<typeof setTimeout>;
}

/**
 * Small JSON-RPC owner for one `codex app-server` stdio child. The rest of the
 * account layer only sees account methods and never handles framing or pids.
 */
export class CodexAppServerClient {
  private protocol = new CodexPinnedProtocol();
  private experimentalApi = false;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationListeners = new Set<(notification: AppServerNotification) => void>();
  private readonly requestListeners = new Set<(request: AppServerRequest) => unknown | Promise<unknown>>();
  private readonly lifecycleListeners = new Set<(event: CodexAppServerLifecycleEvent) => void>();
  private nextId = 1;
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private stdoutChunks: string[] = [];
  private stdoutBufferBytes = 0;
  private stderrTail = "";
  private lastInboundEnvelope: AppServerEnvelope | null = null;
  private closed = false;
  private reaped = false;
  private shutdownTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(
    private readonly child: CodexAppServerChild,
    private readonly clock: CodexAppServerClock,
    private readonly requestTimeoutMs: number,
    private readonly shutdownGraceMs: number,
    private readonly maxStdoutBufferBytes: number,
    private readonly signalProcess: ProcessSignal,
    private readonly cleanHome?: CleanCodexHome,
  ) {
    if (reapAppServersOnExit) exitReapedAppServers.add(child);
    child.stdout.on("data", (chunk: Buffer | string) => this.acceptStdout(typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk)));
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrTail = redactAppServerDetail((this.stderrTail + String(chunk)).slice(-2_000));
    });
    child.on("error", (error) => this.fail(new CodexAppServerError(`Codex app-server child error: ${error.message}`, "unknown")));
    child.on("close", (code, signal) => {
      this.cleanHome?.close();
      this.reaped = true;
      this.emitLifecycle({ type: "reaped" });
      const detail = this.stderrTail ? `: ${this.stderrTail}` : "";
      if (!this.closed) this.fail(new CodexAppServerError(`Codex app-server exited (code ${code ?? "none"}, signal ${signal ?? "none"})${detail}`, "unknown"));
    });
  }

  static async start(options: CodexAppServerOptions): Promise<CodexAppServerClient> {
    const { withCodexCliLaunch, withCodexQuotaLaunch } = await import("@/lib/codexUpdate/installation");
    const binary = options.launchBinary ?? codexAccountBinary();
    const start = () => this.startWithCliGuard(options);
    return options.protocolProfile === "quota"
      ? withCodexQuotaLaunch(binary, options.home, start)
      : withCodexCliLaunch(binary, start);
  }

  private static async startWithCliGuard(options: CodexAppServerOptions): Promise<CodexAppServerClient> {
    const binary = options.launchBinary ?? codexAccountBinary();
    const protocol = await resolveCodexProtocol(await (options.readProtocolVersion ?? probeCodexVersion)(binary, process.env), binary, process.env, options.generateProtocolSchemas);
    const capabilities = options.protocolProfile === "thread-control"
      ? protocol.initializeCapabilities(["thread/fork", "thread/resume", "thread/read", "thread/name/set", "thread/goal/set"], [{ method: "thread/resume", field: "path" }])
      : options.protocolProfile === "voice"
      ? protocol.initializeCapabilities(["account/read", "account/rateLimits/read", "thread/start", "thread/realtime/start", "thread/realtime/appendSpeech", "thread/realtime/stop"])
      : protocol.initializeCapabilities(["account/read", "account/rateLimits/read", "account/login/start"]);
    options.assertCurrent?.();
    const clean = options.cleanRepository === undefined ? undefined : await openCleanCodexHome(options.home);
    const home = clean?.home ?? options.home;
    const args = options.cleanRepository === undefined ? options.args ?? CODEX_ACCOUNT_APP_SERVER_ARGS
      : [...cleanCodexArgs(options.cleanRepository), "-c", "mcp_servers={}", "app-server"];
    let child: CodexAppServerChild;
    try {
      if (clean) options.assertCurrent?.();
      child = options.spawn ? options.spawn(home, args) : spawnCodexAppServer(home, args, binary);
    } catch (error) {
      clean?.close();
      throw error;
    }
    const client = new CodexAppServerClient(
      child,
      options.clock ?? defaultClock,
      options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
      options.maxStdoutBufferBytes ?? DEFAULT_MAX_STDOUT_BUFFER_BYTES,
      options.signalProcess ?? process.kill,
      clean,
    );
    client.protocol = protocol;
    client.experimentalApi = capabilities.experimentalApi;
    try {
      const response = await client.request("initialize", {
        clientInfo: { name: "agent-log-viewer", version: "0.11.7" },
        capabilities,
      });
      if (!isRecord(response)) throw protocolError("initialize response must be an object");
      options.assertCurrent?.();
      client.notify("initialized");
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  onNotification(listener: (notification: AppServerNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  hasRequestField(method: string, field: string): boolean {
    return this.protocol.hasRequestField(method, field, !this.experimentalApi);
  }

  /** Handles app-server approval and question requests without sacrificing the transport. */
  onRequest(listener: (request: AppServerRequest) => unknown | Promise<unknown>): () => void {
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  onLifecycle(listener: (event: CodexAppServerLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  inboundEnvelope(): AppServerEnvelope | null {
    return this.lastInboundEnvelope;
  }

  async readAccount(): Promise<AppServerAccountRead> {
    const response = await this.request("account/read", {});
    if (!isRecord(response) || typeof response.requiresOpenaiAuth !== "boolean") throw protocolError("account/read response is malformed");
    if (response.account !== null && response.account !== undefined && !isRecord(response.account)) throw protocolError("account/read response has an invalid account");
    const account = isRecord(response.account) ? {
      ...(typeof response.account.type === "string" ? { type: response.account.type } : {}),
      ...(typeof response.account.email === "string" || response.account.email === null ? { email: response.account.email } : {}),
      ...(typeof response.account.planType === "string" || response.account.planType === null ? { planType: response.account.planType } : {}),
    } : null;
    return { account, requiresOpenaiAuth: response.requiresOpenaiAuth };
  }

  async startDeviceLogin(): Promise<DeviceCodeChallenge> {
    const response = await this.request("account/login/start", { type: "chatgptDeviceCode" });
    if (!isRecord(response) || response.type !== "chatgptDeviceCode") throw protocolError("account/login/start response has an unexpected type");
    return {
      loginId: requiredString(response, "loginId", "account/login/start"),
      verificationUrl: requiredString(response, "verificationUrl", "account/login/start"),
      userCode: requiredString(response, "userCode", "account/login/start"),
    };
  }

  async cancelLogin(loginId: string): Promise<"canceled" | "notFound"> {
    const response = await this.request("account/login/cancel", { loginId });
    if (!isRecord(response) || (response.status !== "canceled" && response.status !== "notFound")) {
      throw protocolError("account/login/cancel response is malformed");
    }
    return response.status;
  }

  async readRateLimits(): Promise<AppServerRateLimitsRead> {
    const response = await this.request("account/rateLimits/read");
    if (!isRecord(response) || !isRecord(response.rateLimits)) throw protocolError("account/rateLimits/read response is malformed");
    const snapshot = response.rateLimits;
    return {
      rateLimits: {
        primary: optionalWindow(snapshot.primary, "account/rateLimits/read"),
        secondary: optionalWindow(snapshot.secondary, "account/rateLimits/read"),
        planType: typeof snapshot.planType === "string" ? snapshot.planType : null,
        ...(paidCredits(snapshot.credits) ? { credits: paidCredits(snapshot.credits, Date.now() / 1000) } : {}),
      },
      resetCredits: optionalResetCredits(response.rateLimitResetCredits),
      ...(typeof snapshot.rateLimitReachedType === "string" || snapshot.rateLimitReachedType === null
        ? { limitReached: typeof snapshot.rateLimitReachedType === "string" && snapshot.rateLimitReachedType.length > 0 } : {}),
    };
  }

  /** The account's own token totals per UTC day (`account/usage/read` without
      a thread id). It starts no turn. Null when the backend sent no daily
      figures, which is not the same as no usage. */
  async readDailyUsage(): Promise<Map<string, number> | null> {
    const response = await this.request("account/usage/read");
    if (!isRecord(response) || !isRecord(response.summary)) throw protocolError("account/usage/read response is malformed");
    const buckets = response.dailyUsageBuckets;
    if (buckets === null || buckets === undefined) return null;
    if (!Array.isArray(buckets)) throw protocolError("account/usage/read response has invalid daily buckets");
    const days = new Map<string, number>();
    for (const bucket of buckets) {
      if (!isRecord(bucket) || typeof bucket.startDate !== "string" || !isCalendarDate(bucket.startDate)
        || typeof bucket.tokens !== "number" || !Number.isSafeInteger(bucket.tokens) || bucket.tokens < 0) {
        throw protocolError("account/usage/read response has an invalid daily bucket");
      }
      days.set(bucket.startDate, (days.get(bucket.startDate) ?? 0) + bucket.tokens);
    }
    return days;
  }

  /** Redeems one usage-limit reset credit (issue #1373) — the spend the Codex
      TUI performs from `/usage`. The app-server carries the account's own
      stored token to the backend; the Viewer never handles it. Same
      `idempotencyKey` on a retry means the same logical attempt. */
  async consumeRateLimitResetCredit(params: { idempotencyKey: string; creditId?: string | null }): Promise<AppServerResetCreditOutcome> {
    const response = await this.request("account/rateLimitResetCredit/consume", {
      idempotencyKey: params.idempotencyKey,
      ...(params.creditId ? { creditId: params.creditId } : {}),
    });
    if (!isRecord(response) || typeof response.outcome !== "string" || !RESET_CREDIT_OUTCOMES.has(response.outcome)) {
      throw protocolError("account/rateLimitResetCredit/consume response is malformed");
    }
    return response.outcome as AppServerResetCreditOutcome;
  }

  async forkThread(threadId: string, options: { omitSkillsInstructions?: boolean } = {}): Promise<AppServerThreadRef> {
    const response = await this.request("thread/fork", { threadId,
      ...(this.cleanHome || options.omitSkillsInstructions ? { config: { skills: { include_instructions: false } } } : {}),
    });
    const thread = isRecord(response) && isRecord(response.thread) ? response.thread : response;
    if (!isRecord(thread)) throw protocolError("thread/fork response is malformed");
    return {
      id: requiredString(thread, "id", "thread/fork"),
      path: typeof thread.path === "string" ? this.cleanHome?.transcript(thread.path) ?? thread.path : null,
    };
  }

  async resumeThread(threadId: string, options: {
    omitSkillsInstructions?: boolean;
    path?: string | null;
    cwd?: string;
    model?: string | null;
    effort?: string | null;
    fast?: boolean | null;
    serviceTier?: string | null;
    approvalPolicy?: string | null;
    sandbox?: string | null;
    /** Local authority only; never serialized into the provider request. */
    assertCurrent?: () => void;
  } = {}): Promise<AppServerThreadRef> {
    const effectiveConfig = await this.request("config/read", {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      includeLayers: false,
    });
    const config = {
      ...headlessCodexThreadConfig(effectiveConfig, false, undefined, undefined, "stdio", [], !!this.cleanHome, !!this.cleanHome || options.omitSkillsInstructions === true),
      ...(options.effort ? { model_reasoning_effort: options.effort } : {}),
    };
    const resumeParams = {
      threadId,
      ...(options.path ? { path: options.path } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.serviceTier ? { serviceTier: options.serviceTier === "standard" ? "default" : options.serviceTier } : options.fast != null ? { serviceTier: options.fast ? "priority" : "standard" } : {}),
      ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
      ...(options.sandbox ? { sandbox: options.sandbox } : {}),
      config,
    };
    let response: unknown;
    options.assertCurrent?.();
    try {
      response = await this.request("thread/resume", resumeParams);
    } catch (error) {
      /* Paginated threads refuse full-history resume (#1332); this consumer
         only reads id and path, so metadata plus live state is enough. */
      if (!(error instanceof Error && /not supported/i.test(error.message))) throw error;
      options.assertCurrent?.();
      response = await this.request("thread/resume", { ...resumeParams, excludeTurns: true });
    }
    const thread = isRecord(response) && isRecord(response.thread) ? response.thread : response;
    if (!isRecord(thread)) throw protocolError("thread/resume response is malformed");
    return { id: requiredString(thread, "id", "thread/resume"), path: typeof thread.path === "string" ? this.cleanHome?.transcript(thread.path) ?? thread.path : null };
  }

  async readThread(threadId: string): Promise<AppServerThreadRef> {
    /* Metadata-only on purpose: this reader consumes id and path, and turns
       hydration is refused on codex 0.151+ paginated threads (#1332). */
    const response = await this.request("thread/read", { threadId });
    const thread = isRecord(response) && isRecord(response.thread) ? response.thread : response;
    if (!isRecord(thread)) throw protocolError("thread/read response is malformed");
    return { id: requiredString(thread, "id", "thread/read"), path: typeof thread.path === "string" ? this.cleanHome?.transcript(thread.path) ?? thread.path : null };
  }

  async setThreadName(threadId: string, name: string): Promise<void> {
    await this.request("thread/name/set", { threadId, name });
  }

  async setThreadGoal(threadId: string, objective: string, status?: "active" | "complete" | "blocked"): Promise<void> {
    await this.request("thread/goal/set", { threadId, objective, ...(status ? { status } : {}) });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stdoutChunks = [];
    this.stdoutBufferBytes = 0;
    for (const pending of this.pending.values()) {
      this.clock.clearTimeout(pending.timeout);
      pending.reject(new CodexAppServerError("Codex app-server client closed", "unknown"));
    }
    this.pending.clear();
    this.beginShutdown();
    this.emitLifecycle({ type: "closed" });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    this.protocol.assertNotification(method, params ?? {});
    this.write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new CodexAppServerError("Codex app-server client is closed"));
    try { this.protocol.assertRequest(method, params ?? {}, this.experimentalApi); } catch (error) { return Promise.reject(error); }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timeout = this.clock.setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const error = new CodexAppServerError(`Codex app-server request timed out: ${method}`, "unknown");
        reject(error);
        // A timed-out JSON-RPC id cannot be safely correlated with a later reply.
        // Reap the whole stdio transport so a late response cannot affect a new call.
        this.fail(error);
      }, this.requestTimeoutMs);
      this.pending.set(id, { method, resolve, reject, timeout });
      try {
        this.write({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
      } catch (error) {
        this.pending.delete(id);
        this.clock.clearTimeout(timeout);
        reject(error instanceof Error ? error : new CodexAppServerError(String(error)));
      }
    });
  }

  private write(message: Record<string, unknown>): void {
    // An asynchronous server tool may settle after close ended stdin.
    if (this.closed) return;
    try {
      this.child.stdin.write(JSON.stringify(message) + "\n");
    } catch (error) {
      throw new CodexAppServerError(`could not write to Codex app-server: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private acceptStdout(chunk: string): void {
    if (this.closed) return;
    let offset = 0;
    let newline = chunk.indexOf("\n", offset);
    while (newline >= 0) {
      const fragment = chunk.slice(offset, newline);
      const lineBytes = this.stdoutBufferBytes + Buffer.byteLength(fragment, "utf8");
      if (lineBytes > this.maxStdoutBufferBytes) {
        this.fail(protocolError("received an oversized JSONL line"));
        return;
      }
      const rawLine = this.stdoutChunks.length > 0
        ? this.stdoutChunks.join("") + fragment
        : fragment;
      this.stdoutChunks = [];
      this.stdoutBufferBytes = 0;
      const line = rawLine.trim();
      if (line) this.acceptMessage(line);
      if (this.closed) return;
      offset = newline + 1;
      newline = chunk.indexOf("\n", offset);
    }
    const remainder = chunk.slice(offset);
    if (!remainder) return;
    const remainderBytes = Buffer.byteLength(remainder, "utf8");
    if (this.stdoutBufferBytes + remainderBytes > this.maxStdoutBufferBytes) {
      this.fail(protocolError("received an oversized unterminated JSONL line"));
      return;
    }
    this.stdoutChunks.push(remainder);
    this.stdoutBufferBytes += remainderBytes;
  }

  private acceptMessage(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.fail(protocolError("received malformed JSON"));
      return;
    }
    let parsed;
    try {
      parsed = parseAppServerMessage(message);
    } catch (error) {
      const detail = error instanceof CodexAppServerProtocolError ? error.message : "received malformed JSON-RPC";
      this.fail(new CodexAppServerError(detail, "unknown"));
      return;
    }
    this.lastInboundEnvelope = parsed.envelope;
    if (parsed.kind === "request") {
        const listener = this.requestListeners.values().next().value as ((request: AppServerRequest) => unknown | Promise<unknown>) | undefined;
        if (!listener) {
          console.warn(`[codex app-server] rejected unhandled server request ${parsed.method}`);
          this.write({ jsonrpc: "2.0", id: parsed.id, error: { code: -32601, message: "Viewer has no handler for this request" } });
          return;
        }
        // Requests have one response owner. Additional listeners are observers
        // for notifications and never compete to answer a JSON-RPC request.
        Promise.resolve(listener({ id: parsed.id, method: parsed.method, params: parsed.params }))
          .then((result) => {
            this.protocol.assertServerResponse(parsed.method, result);
            this.write({ jsonrpc: "2.0", id: parsed.id, result });
          })
          .catch((error) => this.write({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: redactAppServerDetail(error instanceof Error ? error.message : "request handler failed") } }));
        return;
    }
    if (parsed.kind === "notification") {
      const notification = { method: parsed.method, params: parsed.params };
      for (const listener of this.notificationListeners) {
        try { listener(notification); } catch { /* one consumer cannot break the transport */ }
      }
      return;
    }
    const id: AppServerRequestId = parsed.id;
    if (typeof id !== "number") {
      console.warn("[codex app-server] quarantined unknown response id");
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      console.warn("[codex app-server] quarantined late or unknown response id");
      return;
    }
    this.pending.delete(id);
    this.clock.clearTimeout(pending.timeout);
    if (parsed.error) pending.reject(serverError(parsed.error));
    else pending.resolve(parsed.result);
  }

  private fail(error: CodexAppServerError): void {
    if (this.closed) return;
    this.closed = true;
    this.stdoutChunks = [];
    this.stdoutBufferBytes = 0;
    for (const pending of this.pending.values()) {
      this.clock.clearTimeout(pending.timeout);
      pending.reject(error);
    }
    this.pending.clear();
    this.beginShutdown();
    this.emitLifecycle({ type: "failed", error });
  }

  private beginShutdown(): void {
    try { this.child.stdin.end(); } catch { /* child already ended */ }
    if (this.reaped) signalProcessGroup(this.child.pid, "SIGTERM", this.signalProcess);
    else signalDetachedProcessGroup(this.child, "SIGTERM", this.signalProcess);
    if (!this.shutdownTimer) {
      this.shutdownTimer = this.clock.setTimeout(() => {
        this.shutdownTimer = null;
        exitReapedAppServers.delete(this.child);
        if (this.reaped) signalProcessGroup(this.child.pid, "SIGKILL", this.signalProcess);
        else signalDetachedProcessGroup(this.child, "SIGKILL", this.signalProcess);
      }, this.shutdownGraceMs);
    }
  }

  private emitLifecycle(event: CodexAppServerLifecycleEvent): void {
    for (const listener of this.lifecycleListeners) {
      try { listener(event); } catch { /* lifecycle consumers cannot break the transport */ }
    }
  }
}
