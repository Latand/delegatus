import { hostControlFacts } from "@/lib/agentState/control";
import { TurnSilence, TURN_SILENCE_REASON, type TurnSilenceOptions } from "./turnSilence";
import { readNativePromptAnchor } from "@/lib/agentState/transcript";
import type { NativePromptAnchor } from "@/lib/agentState/model";
import { releaseIdleHostEventWindow } from "./idleHostEventWindow";
import { heapAttribution } from "@/lib/heapAttribution";
import { hostExitProcess, observeHostExit, recordHostStop, withHostStopOrigin } from "./hostExit";
import { nativeProcessId, signalDomain, signalAgentDomain, signalBoundaryOff, spawnManagedEngine } from "./agentSignalSandbox";
import { memoryField, memoryKillText } from "./agentMemoryState";
import type { AgentMemoryCell } from "./agentMemory";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";

import type { ProcessIdentity } from "@/lib/agent/registry";
import {
  resolveClaudeMcpServers,
  viewerMcpHttpUrl,
  viewerMcpServerEntry,
  viewerMcpTransportForLaunch,
  VIEWER_SPAWN_CAPABILITY_ENV,
  VIEWER_SPAWN_CAPABILITY_HEADER,
  type ViewerMcpServerEntry,
} from "@/lib/agent/spawnPolicy";
import { grantedMcpServers } from "@/lib/agent/mcpAllowlist";
import { mcpHttpAccessToken, MCP_HTTP_ACCESS_HEADER } from "@/lib/mcp/httpAccess";
import { procBackend } from "@/lib/proc";
import { signalDetachedProcessGroup, type ProcessSignal } from "@/lib/processGroup";
import { STRUCTURED_HOST_STAMP_ENV, structuredHostStamp } from "@/lib/scanner/process";

import type {
  DeliveryReceipt,
  EngineHost,
  FirstDispatchEvidence,
  HostState,
  QueueEntry,
  RuntimeEvent,
  SessionMaterializationEvidence,
} from "./engineHost";
import { authorizeRelease, normalizeQueueEntry, type ReleaseGuard, StructuredHostAdoptionCleanupError, StructuredReleaseRefusedError } from "./engineHost";
import { attachRuntimeEvents, boundMap, HostEventSync, HostEventWindow, refillBeforeSend, type RuntimeEventSubscriber } from "./hostEventWindow";
import {
  FileRuntimeEventStore,
  nextRuntimeEventSequence,
  reconcileRuntimeEventCursor,
  type RuntimeEventCursorRecoveryReporter,
  type RuntimeEventStore,
} from "./eventStore";
import { withAgentConfigSandbox } from "./agentConfigSandbox";
import { repositoryPublicationSource } from "@/lib/git/repositoryCommitIdentity";
import { readCopilotTranscriptQuotaSnapshot } from "@/lib/limits/copilotTranscriptLimits";
import { MAX_STRUCTURED_IMAGE_ENCODED_BYTES, runtimeImageStore } from "./runtimeImageStore";
import { copilotModelsFromConfigOptions, writeCopilotModelCatalog } from "@/lib/agent/copilotModels";
import { STRUCTURED_IMAGE_CAPABILITY, type StructuredImageRef } from "./structuredContent";

/**
 * GitHub Copilot CLI hosted over ACP (Agent Client Protocol) on stdio
 * (docs/design/copilot-engine.md, section 3).
 *
 * One `copilot --acp` child per conversation. Model, effort and the MCP
 * servers are fixed per process by flags in CLI 1.0.87, so a shared process
 * could not give two conversations different settings.
 *
 * ACP has no steer. A message for a running turn is delivered by
 * interrupt-and-resend: the delivery queue calls {@link CopilotAcpHost.interrupt},
 * which sends `session/cancel` and waits a bounded time for the running
 * `session/prompt` to return, then calls {@link CopilotAcpHost.send} on the
 * idle host. `steerFallback = "interrupt"` is how the queue learns to take that
 * path for a steer as well.
 */

type JsonObject = Record<string, unknown>;
type Subscriber = RuntimeEventSubscriber;
const COPILOT_SENT_ENTRY_MEMORY = 4096;
type UnsequencedEvent = RuntimeEvent extends infer Event
  ? Event extends RuntimeEvent ? Omit<Event, "seq"> : never
  : never;
type PendingRequest = {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout> | null;
};
type RunningPrompt = {
  sent: boolean;
  turnId: string;
  entryId: string;
  /** Settles after the turn-ended event for this prompt was emitted. */
  settled: Promise<void>;
};

export interface CopilotSessionIdentity {
  sessionId: string;
  /** `$COPILOT_HOME/session-state/<id>/events.jsonl`, the transcript the CLI writes. */
  path: string;
}

export interface CopilotAcpHostOptions {
  turnSilence?: TurnSilenceOptions;
  assertCurrent?: () => void;
  cwd: string;
  /** The account home, exported to the child as `COPILOT_HOME`. */
  copilotHome: string;
  accountId?: string;
  /** `auto` or a model id; omitted leaves the CLI's own default. */
  model?: string;
  /** `--reasoning-effort` tier; omitted leaves the CLI's default. */
  effort?: string;
  /** Bypass launch profiles only: `--allow-all` grants tool, path and URL
      permission without trusting the folder. */
  allowAll?: boolean;
  allowSubagents?: boolean;
  /** Granted MCP servers from the launch profile; `viewer` is attached
      through `--additional-mcp-config`. */
  mcpServers?: readonly string[];
  binary?: string;
  env?: NodeJS.ProcessEnv;
  /** Test instrument only: provider variables (`COPILOT_PROVIDER_*`,
      `COPILOT_OFFLINE`) applied after the environment was filtered. No
      production caller passes it, so a provider in the Viewer's own
      environment can never reach a spawned Copilot. */
  providerEnv?: Record<string, string>;
  /** The Viewer MCP server definition; null attaches none. Defaults to the
      shared endpoint when this launch takes the HTTP transport, else to the
      launcher `viewerMcpServerEntry` resolves. */
  viewerMcpServer?: CopilotViewerMcpServer | null;
  releaseCleanup?: () => void;
  requestTimeoutMs?: number;
  /** Bound on the wait for a cancelled `session/prompt` to return. */
  interruptTimeoutMs?: number;
  shutdownGraceMs?: number;
  initialEventCursor?: number;
  onEventCursorRecovery?: RuntimeEventCursorRecoveryReporter;
  memoryCell?: AgentMemoryCell | null;
  spawnProcess?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
  signalProcess?: ProcessSignal;
  processIdentity?: (pid: number) => string | null;
  eventStore?: RuntimeEventStore;
  readImage?: (ref: StructuredImageRef) => Buffer;
}

/** Copilot's native sub-agent tools, excluded unless subagents are allowed.
    The Copilot equivalent of `NATIVE_MULTI_AGENT_TOOLS` for Claude. */
export const COPILOT_NATIVE_MULTI_AGENT_TOOLS = ["task", "read_agent", "write_agent", "list_agents"] as const;

/** The ACP bound the design measured at 6–8 ms, kept more than a thousand
    times wider so load cannot trip it. */
export const COPILOT_INTERRUPT_TIMEOUT_MS = 10_000;

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
const SESSION_CLOSE_TIMEOUT_MS = 1_000;
const MAX_LINE_BYTES = MAX_STRUCTURED_IMAGE_ENCODED_BYTES + 256 * 1024;
const ACP_PROTOCOL_VERSION = 1;

/** The only variables a Copilot child inherits. Everything else, including
    `GH_TOKEN`, `GITHUB_TOKEN`, `COPILOT_GITHUB_TOKEN` (which outrank the
    account's stored login), `COPILOT_PROVIDER_*`, `COPILOT_MODEL` and
    `COPILOT_ALLOW_ALL` (which would trust the folder), is dropped. */
const CHILD_ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG",
  "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "NO_COLOR", "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  VIEWER_SPAWN_CAPABILITY_ENV,
  "LLV_EVIDENCE_DIR",
  "LLV_STATE_DIR", "LLV_VIEWER_DEPLOY_TARGET", "LLV_VIEWER_PORT",
] as const;

const PROVIDER_ENV = /^(COPILOT_PROVIDER_[A-Z_]+|COPILOT_OFFLINE)$/;

export function copilotTranscriptPath(copilotHome: string, sessionId: string): string {
  return path.join(copilotHome, "session-state", sessionId, "events.jsonl");
}

/** The environment a Copilot child runs under. Pure over its inputs. */
export function copilotChildEnv(
  source: NodeJS.ProcessEnv,
  copilotHome: string,
  providerEnv: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: source.NODE_ENV };
  for (const name of CHILD_ENV_ALLOWLIST) if (source[name] !== undefined) env[name] = source[name];
  withAgentConfigSandbox(env, source, copilotHome);
  env.COPILOT_HOME = copilotHome;
  env.COPILOT_AUTO_UPDATE = "false";
  env[STRUCTURED_HOST_STAMP_ENV] = structuredHostStamp();
  for (const [name, value] of Object.entries(providerEnv)) {
    if (!PROVIDER_ENV.test(name)) throw new Error(`Copilot provider override ${name} is not a provider variable`);
    env[name] = value;
  }
  return env;
}

/** A stdio launcher, or the Viewer's shared HTTP endpoint. */
export type CopilotViewerMcpServer = ViewerMcpServerEntry | { url: string; headers?: Record<string, string> };

/** The Viewer server for one launch, from the environment its agent runs
    with: the shared endpoint when `viewerMcpTransportForLaunch` admits HTTP,
    the resolved stdio launcher otherwise. */
export function copilotViewerMcpServer(launchEnv: Readonly<Record<string, string | undefined>>): CopilotViewerMcpServer {
  const access = mcpHttpAccessToken();
  return viewerMcpTransportForLaunch(launchEnv) === "http"
    ? { url: viewerMcpHttpUrl(), ...(access ? { headers: { [MCP_HTTP_ACCESS_HEADER]: access } } : {}) }
    : viewerMcpServerEntry();
}

/** The `--additional-mcp-config` document. ACP `session/new` rejects stdio
    servers, so the Viewer MCP attaches at process start instead. The spawn
    capability rides the server's own `env` table, never a command line; over
    HTTP it rides the same header Claude sends. The value is written into the
    0600 file itself, because the capability is removed from the child's
    environment and no reference to it could resolve there. */
export function copilotMcpConfig(
  viewer: CopilotViewerMcpServer | null,
  capability: string | null,
  registered: Record<string, unknown> = {},
  allowlist: readonly string[] = ["viewer"],
): { mcpServers: Record<string, JsonObject> } {
  const granted = new Set(grantedMcpServers(allowlist));
  const mcpServers: Record<string, JsonObject> = {};
  for (const [name, raw] of Object.entries(registered)) {
    if (!granted.has(name) || name === "viewer") continue;
    const definition = record(raw);
    if (!definition) continue;
    const type = definition.type;
    if (type === "stdio" || type === "local" || (type === undefined && typeof definition.command === "string")) {
      if (typeof definition.command !== "string") continue;
      mcpServers[name] = {
        type: "local",
        command: definition.command,
        ...(Array.isArray(definition.args) ? { args: definition.args } : {}),
        ...(record(definition.env) ? { env: record(definition.env)! } : {}),
        tools: ["*"],
      };
    } else if (type === "http" || type === "sse") {
      mcpServers[name] = definition;
    }
  }
  if (!viewer || !granted.has("viewer")) return { mcpServers };
  mcpServers.viewer = "url" in viewer
    ? {
        type: "http",
        url: viewer.url,
        headers: { ...viewer.headers, ...(capability ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability } : {}) },
        tools: ["*"],
      }
    : {
        type: "local",
        command: viewer.command,
        args: viewer.args,
        tools: ["*"],
        env: { ...viewer.env, ...(capability ? { [VIEWER_SPAWN_CAPABILITY_ENV]: capability } : {}) },
      };
  return { mcpServers };
}

/** The launch argv after the binary. Pure, so the flag set is asserted
    without a child. */
export function copilotLaunchArgs(
  options: Pick<CopilotAcpHostOptions, "cwd" | "model" | "effort" | "allowAll" | "allowSubagents">,
  mcpConfigPath: string | null,
): string[] {
  const args = ["--acp", "--no-auto-update", "-C", options.cwd];
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--reasoning-effort", options.effort);
  if (mcpConfigPath) args.push("--additional-mcp-config", `@${mcpConfigPath}`);
  args.push("--disable-builtin-mcps");
  if (!options.allowSubagents) args.push("--excluded-tools", ...COPILOT_NATIVE_MULTI_AGENT_TOOLS);
  if (options.allowAll) args.push("--allow-all");
  return args;
}

function record(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringField(value: unknown, key: string): string | null {
  const object = record(value);
  return object && typeof object[key] === "string" ? object[key] as string : null;
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/(gh[opsu]_|github_pat_)[A-Za-z0-9_]+/g, "$1[redacted]").slice(0, 500);
}

/** Whether a transcript records the given engine-visible first message. */
function transcriptHasUserMessage(transcript: string): boolean | null {
  let text: string;
  try { text = fs.readFileSync(transcript, "utf8"); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
  for (const line of text.split("\n")) {
    if (!line.includes("\"user.message\"")) continue;
    try {
      if (record(JSON.parse(line))?.type === "user.message") return true;
    } catch { /* a partial trailing line */ }
  }
  return false;
}

export class CopilotAcpHost implements EngineHost {
  readonly supportsSteer = false;
  /** ACP has no steer: a steer takes the interrupt-and-resend path. */
  readonly steerFallback = "interrupt" as const;
  identity: CopilotSessionIdentity;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: CopilotAcpHostOptions;
  private readonly eventStore: RuntimeEventStore;
  private readonly eventSync = new HostEventSync(
    seq => this.eventStore.pendingSync?.(this.identity.sessionId, seq),
    error => {
      this.ledgerFailed = true;
      this.fail(error);
    },
    paused => paused ? this.child.stdout.pause() : this.child.stdout.resume(),
  );
  private readonly turnSilence: TurnSilence;
  private readonly readImage: (ref: StructuredImageRef) => Buffer;
  private readonly requestTimeoutMs: number;
  private readonly interruptTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly signalProcess: ProcessSignal;
  private readonly processIdentity: (pid: number) => string | null;
  private readonly childStartIdentity: string | null;
  private readonly exitProcess: import("@/lib/processIdentity").ProcessIdentity | null;

  /** Scalar reads only; independent of event-window retention policy. */
  heapAttribution() {
    let queuedEvents = 0;
    for (const subscriber of this.subscribers) queuedEvents += subscriber.queue.length;
    return { engine: "copilot", events: this.events.length, ...this.eventWindow.heapAttribution(), eventSubscribers: this.subscribers.size,
      stateSubscribers: this.stateListeners.size, queuedEvents };
  }

  private readonly subscribers = new Set<Subscriber>();
  private readonly eventWindow = new HostEventWindow();
  private readonly events = this.eventWindow.events;
  private eventWindowReleased = false;
  private eventWindowRevision = 0;
  /** Native completion settles the turn facts; ACP custody remains until the
      matching session/prompt response or transport teardown completes. */
  private outstandingPrompt: RunningPrompt | null = null;

  releaseIdleEventWindow(canRelease: () => boolean): Promise<boolean> {
    const transcriptPath = this.identity.path;
    return releaseIdleHostEventWindow({
      events: this.events,
      revision: () => this.eventWindowRevision,
      transcriptPath,
      eligible: () => this.identity.path === transcriptPath && !this.dead && !this.releasing && !this.released
        && this.outstandingPrompt === null && canRelease(),
      onRelease: () => { this.eventWindow.release(); this.eventWindowReleased = true; },
    });
  }

  private eventWindowRefill: Promise<void> | undefined;

  private refillEventWindow(): Promise<void> | undefined {
    if (!this.eventWindowReleased) return;
    return this.eventWindowRefill ??= this.eventWindow.refill(this.eventStore, this.identity.sessionId).then(() => {
      this.eventWindowReleased = false;
    }).finally(() => { this.eventWindowRefill = undefined; });
  }

  private readonly pending = new Map<number, PendingRequest>();
  /** Open `session/request_permission` requests by attention id, with the
      JSON-RPC id the answer has to carry. */
  private readonly attentions = new Map<string, { rpcId: number | string; request: JsonObject }>();
  /** Turns this host cancelled. A cancelled prompt answers `end_turn` in CLI
      1.0.87, so the host remembers the cancel instead of trusting the reply. */
  private readonly cancelledTurns = new Set<string>();
  private readonly failedInterrupts = new Map<string, number>();
  /** Entry id → turn started for it, so a retried send is idempotent. */
  private readonly sentEntries = new Map<string, string>();
  private readonly stateListeners = new Set<(state: HostState) => void>();
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly launchFlags: readonly string[];
  private stdoutBuffer = "";
  private nextRequestId = 1;
  private turnCounter = 0;
  private running: RunningPrompt | null = null;
  private firstPromptFailure: string | null = null;
  private cursor: number;
  private protocolVersion: string | null = null;
  private replaying = false;
  private dead = false;
  private readonly memoryCell: AgentMemoryCell | null;
  private releasing = false;
  private released = false;
  private reaped = false;
  private ledgerFailed = false;
  private writerFence: (() => boolean) | null = null;
  private releasePromise: Promise<void> | null = null;
  private releaseCleanup: (() => void) | null;
  private terminationTimer: ReturnType<typeof setTimeout> | null = null;
  private terminationStarted = false;
  private releaseGuard?: ReleaseGuard;
  private releaseFence: Readonly<ProcessIdentity> | null = null;
  private readonly reapedPromise: Promise<void>;
  private resolveReaped!: () => void;

  private constructor(child: ChildProcessWithoutNullStreams, options: CopilotAcpHostOptions) {
    heapAttribution.hosts.add(this, null);
    this.child = child;
    this.memoryCell = options.memoryCell ?? null;
    this.memoryCell?.onChange(() => this.notifyStateListeners());
    this.options = options;
    this.identity = { sessionId: "pending", path: "" };
    this.eventStore = options.eventStore ?? new FileRuntimeEventStore();
    this.turnSilence = new TurnSilence({
      engine: "copilot",
      artifactPath: () => this.identity.path || null,
      state: () => this.currentState(),
      current: () => !this.dead && !this.releasing && !this.released && this.writerFence?.() !== false,
      expire: turnId => {
        this.emit({ kind: "item", turnId, phase: "completed", item: { type: "system", reason: TURN_SILENCE_REASON,
          text: "The turn ended after 15 minutes without model output or tool activity. Owned process cleanup uses the existing host termination fence." } });
        this.fail(new Error(TURN_SILENCE_REASON));
      },
      hold: (turnId, reason) => this.emit({ kind: "item", turnId, phase: "completed", item: { type: "system", reason: "turn-silence-held", wait: reason, text: `Turn silence recovery is held: ${reason}.`, nextCheckAt: new Date(Date.now() + 30_000).toISOString() } }),
    }, options.turnSilence);
    this.readImage = options.readImage ?? ((ref) => runtimeImageStore().read(ref));
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.interruptTimeoutMs = options.interruptTimeoutMs ?? COPILOT_INTERRUPT_TIMEOUT_MS;
    this.shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.signalProcess = options.signalProcess ?? process.kill;
    this.processIdentity = options.processIdentity ?? ((pid) => procBackend.processIdentity(pid));
    this.childStartIdentity = nativeProcessId(child) ? this.processIdentity(nativeProcessId(child)!) : null;
    this.exitProcess = signalDomain(child)?.native ?? hostExitProcess(nativeProcessId(child), this.childStartIdentity);
    this.memoryCell?.setExitProcess(this.exitProcess);
    if (!signalDomain(child)) observeHostExit(child, this.exitProcess);
    this.releaseCleanup = options.releaseCleanup ?? null;
    this.cursor = options.initialEventCursor ?? 0;
    /* ACP advertises `promptCapabilities.image`; images ride `session/prompt`
       as image content blocks. */
    /* Native sub-agents are excluded by `--excluded-tools` at launch; the
       Claude deny flag names Claude's tools, so it is not advertised here. */
    this.launchFlags = [STRUCTURED_IMAGE_CAPABILITY];
    this.reapedPromise = new Promise((resolve) => { this.resolveReaped = resolve; });
    child.stdout.on("data", (chunk: Buffer | string) => {
      this.acceptStdout(typeof chunk === "string" ? chunk : this.stdoutDecoder.write(chunk));
    });
    child.stdout.on("end", () => {
      const tail = this.stdoutDecoder.end();
      if (tail) this.acceptStdout(tail);
    });
    /* The CLI's stderr may carry provider or GitHub diagnostics; none of it is
       retained. */
    child.stderr.on("data", () => {});
    child.stdin.on("error", (error) => {
      if (!this.releasing && !this.released) this.fail(new Error(`Copilot ACP stdin failed: ${safeError(error)}`));
    });
    child.on("error", (error) => this.fail(new Error(`Copilot child failed: ${safeError(error)}`)));
    // Exit arrives before inherited pipes close; reap OOM survivors immediately.
    child.on("exit", () => {
      const kill = this.memoryCell?.settleExit({ expected: this.releasing || this.released });
      if (kill?.fatal && !this.releasing && !this.released) this.fail(new Error(memoryKillText(kill)));
    });
    child.on("close", () => {
      this.memoryCell?.settleExit({ expected: this.releasing || this.released });
      this.reaped = true;
      if (this.terminationTimer) {
        clearTimeout(this.terminationTimer);
        this.terminationTimer = null;
      }
      this.resolveReaped();
      if (this.releasing) this.finishRelease();
      else if (this.dead) this.notifyStateListeners();
      else if (!this.released) this.fail(new Error(this.memoryCell?.launchFailure() ?? "Copilot child exited"));
    });
  }

  /** A fresh session: `session/new` mints the id (`--acp` refuses `--session-id`). */
  static async start(options: CopilotAcpHostOptions): Promise<CopilotAcpHost> {
    return this.open(null, options);
  }

  /** Resume from disk: a new child with the same launch flags, then `session/load`.
      Model and effort must be passed again — a restart without them silently
      runs the session at the CLI default. */
  static async adopt(sessionId: string, options: CopilotAcpHostOptions): Promise<CopilotAcpHost> {
    if (!sessionId) throw new Error("Copilot session id is required for adoption");
    return this.open(sessionId, options);
  }

  private static async open(resumeSessionId: string | null, options: CopilotAcpHostOptions): Promise<CopilotAcpHost> {
    const binary = options.binary ?? process.env.LLV_COPILOT_BIN ?? "copilot";
    let mcpConfigPath: string | null = null;
    const cleanups: Array<() => void> = [];
    if (options.releaseCleanup) cleanups.push(options.releaseCleanup);
    const releaseCleanup = () => { for (const cleanup of cleanups.splice(0)) { try { cleanup(); } catch { /* best effort */ } } };
    let child: ChildProcessWithoutNullStreams;
    try {
      // Resolve repository policy before the child environment allowlist drops
      // the identity binding. This path is shared by fresh starts and adopts.
      options = { ...options, env: await repositoryPublicationSource(options.cwd, options.env ?? process.env) };
      const env = copilotChildEnv(options.env ?? process.env, options.copilotHome, options.providerEnv);
      const viewer = options.viewerMcpServer === undefined
        ? (options.mcpServers ?? ["viewer"]).includes("viewer") ? copilotViewerMcpServer(options.env ?? {}) : null
        : options.viewerMcpServer;
      {
        const registered = resolveClaudeMcpServers(os.homedir(), options.cwd, path.join(os.homedir(), ".claude.json"));
        const capability = options.env?.[VIEWER_SPAWN_CAPABILITY_ENV] ?? null;
        const mcpConfig = copilotMcpConfig(viewer, capability, registered, options.mcpServers ?? ["viewer"]);
        if (Object.keys(mcpConfig.mcpServers).length > 0) {
        const directory = path.join(options.copilotHome, "llv-mcp");
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        mcpConfigPath = path.join(directory, `${crypto.randomUUID()}.json`);
        fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig), { mode: 0o600 });
        const written = mcpConfigPath;
        cleanups.push(() => fs.rmSync(written, { force: true }));
        }
      }
      /* Never the capability: it is in the 0600 file, not in the child env. */
      delete env[VIEWER_SPAWN_CAPABILITY_ENV];
      child = await spawnManagedEngine(binary, copilotLaunchArgs(options, mcpConfigPath), {
        cwd: options.cwd,
        env,
        detached: true,
      }, options.memoryCell, options.spawnProcess, options.env ?? process.env, undefined, options.assertCurrent);
    } catch (error) {
      releaseCleanup();
      throw error;
    }
    const host = new CopilotAcpHost(child, { ...options, releaseCleanup });
    try {
      await host.handshake(resumeSessionId);
      await host.eventSync.through();
      options.assertCurrent?.();
      return host;
    } catch (error) {
      try {
        await withHostStopOrigin({ path: "copilot-startup-cleanup", operationId: host.identity.sessionId }, () => host.release());
      } catch (cleanupError) {
        throw new StructuredHostAdoptionCleanupError(safeError(error), host, { cause: cleanupError });
      }
      throw new Error(safeError(error));
    }
  }

  private async handshake(resumeSessionId: string | null): Promise<void> {
    const initialized = record(await this.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {},
    }));
    const agentInfo = record(initialized?.agentInfo);
    this.protocolVersion = stringField(agentInfo, "version")
      ?? (initialized?.protocolVersion !== undefined ? String(initialized.protocolVersion) : null);
    let sessionId: string;
    if (resumeSessionId) {
      /* The history `session/load` replays is the engine proving it holds the
         session. The feed renders history from `events.jsonl`, so the replay
         is not re-emitted as new items. */
      this.replaying = true;
      try {
        await this.request("session/load", { sessionId: resumeSessionId, cwd: this.options.cwd, mcpServers: [] });
      } finally {
        this.replaying = false;
      }
      sessionId = resumeSessionId;
    } else {
      const created = record(await this.request("session/new", { cwd: this.options.cwd, mcpServers: [] }));
      const minted = stringField(created, "sessionId");
      if (!minted) throw new Error("Copilot session/new returned no session id");
      sessionId = minted;
      const modelOptions = copilotModelsFromConfigOptions(created?.configOptions);
      if (this.options.accountId && modelOptions.length) {
        try { writeCopilotModelCatalog(this.options.accountId, modelOptions, "acp-config"); }
        catch (error) { console.warn("[copilot] model catalogue could not be persisted", error); }
      }
    }
    this.identity = { sessionId, path: copilotTranscriptPath(this.options.copilotHome, sessionId) };
    this.agentStateNativePromptAnchor = await readNativePromptAnchor(this.identity.path, !resumeSessionId);
    this.options.assertCurrent?.();
    this.restore();
    this.emit({ kind: "session-status", status: "idle" });
  }

  attach(afterSeq: number): AsyncIterable<RuntimeEvent> {
    this.eventWindowRevision += 1;
    return attachRuntimeEvents(afterSeq, {
      window: () => this.events,
      ledger: () => this.eventStore.load(this.identity.sessionId),
      sync: this.eventSync,
      subscribers: this.subscribers,
    }, () => this.refillEventWindow());
  }

  /**
   * Starts a turn on an idle session.
   *
   * A second `session/prompt` during a running turn aborts that turn in CLI
   * 1.0.87 through an undocumented path, so a send while a prompt is in flight
   * is refused as `stale-turn` and writes nothing. Every interrupt is the
   * explicit, recorded one in {@link interrupt}.
   */
  async send(entry: QueueEntry, _firstDispatch?: FirstDispatchEvidence, authorizeDispatch?: () => void): Promise<DeliveryReceipt> {
    const refill = this.dead || this.releasing || this.released ? undefined : this.refillEventWindow();
    if (refill) await refillBeforeSend(refill, "copilot");
    if (this.unavailable()) return { outcome: "rejected", reason: "dead-host" };
    const normalized = normalizeQueueEntry(entry);
    const already = this.sentEntries.get(normalized.id);
    if (already) return this.eventSync.acknowledge({ outcome: "turn-started", turnId: already } as const);
    if (this.running || this.outstandingPrompt) return { outcome: "rejected", reason: "stale-turn" };
    if (typeof normalized.expectedTurnId === "string") return { outcome: "rejected", reason: "stale-turn" };
    const prompt: JsonObject[] = [];
    if (normalized.content.text) prompt.push({ type: "text", text: normalized.content.text });
    for (const image of normalized.content.images) {
      prompt.push({ type: "image", mimeType: image.mime, data: this.readImage(image).toString("base64") });
    }
    if (prompt.length === 0) prompt.push({ type: "text", text: "" });
    authorizeDispatch?.();
    this.turnCounter += 1;
    const turnId = `copilot:${this.turnCounter}-${crypto.randomBytes(4).toString("hex")}`;
    const firstPrompt = this.sentEntries.size === 0;
    let settle!: () => void;
    const running: RunningPrompt = { sent: false, turnId, entryId: normalized.id, settled: new Promise((resolve) => { settle = resolve; }) };
    this.agentStateTurnStartedAt = Date.now();
    this.running = running;
    this.outstandingPrompt = running;
    this.emit({ kind: "turn-started", turnId });
    // Reserve this turn through sync. Revalidate the original idle route
    // and writer immediately before crossing the native dispatch boundary.
    const sync = this.eventSync.through();
    try {
      if (sync) await sync;
      if (this.unavailable() || this.ledgerFailed || this.running !== running || this.outstandingPrompt !== running) {
        throw new Error("ACP prompt lost its writer before dispatch");
      }
      if (sync) authorizeDispatch?.();
    } catch (error) {
      if (this.outstandingPrompt === running) this.outstandingPrompt = null;
      settle();
      if (this.running !== running || this.releasing || this.ledgerFailed) throw error;
      if (this.unavailable()) {
        this.running = null;
        throw error;
      }
      this.finishTurn(running, "interrupted");
      await this.eventSync.through();
      throw error;
    }
    running.sent = true;
    this.sentEntries.set(normalized.id, turnId);
    boundMap(this.sentEntries, COPILOT_SENT_ENTRY_MEMORY);
    const request = this.request("session/prompt", { sessionId: this.identity.sessionId, prompt }, null);
    void request.then(
      (result) => {
        const stopReason = stringField(result, "stopReason");
        const status = this.cancelledTurns.has(turnId) || stopReason === "cancelled"
          ? "interrupted"
          : stopReason === "end_turn" || stopReason === "max_tokens" || stopReason === "max_turn_requests"
            ? "completed"
            : "error";
        this.finishTurn(running, status);
        if (this.outstandingPrompt === running) this.outstandingPrompt = null;
        settle();
      },
      (error) => {
        if (firstPrompt) this.firstPromptFailure = safeError(error);
        const message = safeError(error);
        // The CLI has not yet supplied a real exhaustion example; retain this
        // conservative match only as evidence capture, never as launch policy.
        if (/quota|rate.?limit|limit (reached|exceeded)|exhausted|premium request/i.test(message)) {
          this.emit({ kind: "limits", snapshot: { engine: "copilot", exhausted: true, message: message.slice(0, 300) } });
          const rpcCode = (error as Error & { rpcCode?: unknown }).rpcCode;
          const quotaSnapshots = readCopilotTranscriptQuotaSnapshot(path.join(this.options.copilotHome, "session-state"));
          console.warn("[copilot] possible quota rejection", JSON.stringify({
            code: typeof rpcCode === "number" ? rpcCode : null,
            message: message.slice(0, 300),
            quotaSnapshots,
          }));
        }
        this.finishTurn(running, this.cancelledTurns.has(turnId) ? "interrupted" : "error");
        if (this.outstandingPrompt === running) this.outstandingPrompt = null;
        settle();
      },
    );
    return { outcome: "turn-started", turnId };
  }

  /**
   * Ends the named running turn: `session/cancel`, then a bounded wait for its
   * `session/prompt` to return. The turn ends `interrupted` whatever stop
   * reason the CLI answered. Past the bound this throws, so the delivery queue
   * puts a waiting message back instead of sending on top of a live turn.
   */
  async interrupt(turnRef: string): Promise<void> {
    const running = this.running;
    if (!running?.sent || running.turnId !== turnRef) return;
    if (this.unavailable()) throw new Error("Copilot host is unavailable");
    this.cancelledTurns.add(running.turnId);
    this.notify("session/cancel", { sessionId: this.identity.sessionId });
    /* ACP: after `session/cancel` the client answers every pending
       `session/request_permission` with `cancelled`. The CLI returned without
       it in 1.0.87, but only the answer is what the protocol promises. One
       session runs one turn, so every open request belongs to this one. */
    for (const [attentionId, open] of this.attentions) {
      this.write({ jsonrpc: "2.0", id: open.rpcId, result: { outcome: { outcome: "cancelled" } } });
      this.emit({ kind: "attention-resolved", id: attentionId, resolution: "turn-ended" });
    }
    this.attentions.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = await Promise.race([
      running.settled.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), this.interruptTimeoutMs); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (!stopped) {
      const failures = (this.failedInterrupts.get(running.turnId) ?? 0) + 1;
      this.failedInterrupts.set(running.turnId, failures);
      if (failures >= 3) {
        const error = new Error(`Copilot turn did not stop after ${failures} session/cancel requests; host released`);
        this.fail(error);
        await this.release();
        throw error;
      }
      throw new Error(`Copilot turn did not stop within ${this.interruptTimeoutMs}ms of session/cancel`);
    }
    this.failedInterrupts.delete(running.turnId);
    await this.eventSync.through();
  }

  /** Answers an open `session/request_permission` with the chosen option. */
  async answer(attentionRef: string, value: unknown): Promise<void> {
    const open = this.attentions.get(attentionRef);
    if (!open) throw new Error("Copilot attention is not open");
    const optionId = typeof value === "string"
      ? value
      : stringField(value, "optionId") ?? stringField(record(record(value)?.outcome), "optionId");
    const options = Array.isArray(open.request.options) ? open.request.options.map(record).filter(Boolean) as JsonObject[] : [];
    const decision = stringField(value, "decision");
    const chosen = optionId
      ?? (decision === "accept" || decision === "approve" || decision === "allow"
        ? stringField(options.find((option) => stringField(option, "kind") === "allow_once"), "optionId")
        : decision === "decline" || decision === "deny" || decision === "reject"
          ? stringField(options.find((option) => stringField(option, "kind") === "reject_once"), "optionId")
          : null);
    if (!chosen) throw new Error("Copilot permission answer names no option");
    if (options.length > 0 && !options.some((option) => stringField(option, "optionId") === chosen)) {
      throw new Error("Copilot permission answer names an option the request did not offer");
    }
    this.write({ jsonrpc: "2.0", id: open.rpcId, result: { outcome: { outcome: "selected", optionId: chosen } } });
    this.attentions.delete(attentionRef);
    this.emit({ kind: "attention-resolved", id: attentionRef, resolution: "answered" });
    await this.eventSync.through();
  }

  async health(): Promise<HostState> { return this.eventSync.acknowledge(this.currentState()); }

  pendingEventSync(): Promise<void> | undefined { return this.eventSync.through(); }

  onStateChange(listener: (state: HostState) => void): () => void {
    this.stateListeners.add(listener);
    this.eventSync.publishState(this.stateListeners, this.currentState(), listener);
    return () => this.stateListeners.delete(listener);
  }

  setWriterFence(fence: () => boolean): void { this.writerFence = fence; }

  /** `materialized` once the transcript holds the first `user.message`;
      `failed` when the first prompt errored before writing one. */
  async sessionMaterializationEvidence(_clientMessageId: string): Promise<SessionMaterializationEvidence> {
    const present = transcriptHasUserMessage(this.identity.path);
    if (present === true) return { state: "materialized" };
    if (present === null) return { state: "unavailable", reason: "the Copilot transcript could not be read" };
    if (this.firstPromptFailure) return { state: "failed", reason: `Copilot rejected the first prompt: ${this.firstPromptFailure}` };
    if (this.dead) return { state: "failed", reason: "the Copilot host exited before writing the first message" };
    return { state: "absent", reason: "Copilot has not written the first message to its transcript yet" };
  }

  async release(): Promise<void> {
    if (this.released) return this.eventSync.through();
    if (!this.releasePromise) {
      const attempt = this.releaseAndReap();
      this.releasePromise = attempt;
      void attempt.catch(() => {
        if (this.releasePromise === attempt) this.releasePromise = null;
      });
    }
    await this.releasePromise;
    await this.eventSync.through();
  }

  /** Resource cleanup may release only the exact child the row authorized. */
  async releaseIfOwned(expected: Readonly<ProcessIdentity>, guard?: ReleaseGuard): Promise<boolean> {
    const pid = nativeProcessId(this.child);
    if (this.released || this.releasing || this.releasePromise !== null
      || !pid || expected.startIdentity === null
      || pid !== expected.pid
      || this.childStartIdentity !== expected.startIdentity
      || this.processIdentity(pid) !== expected.startIdentity) return false;
    this.releaseFence = expected;
    this.releaseGuard = guard;
    try {
      await this.release();
      return true;
    } finally {
      this.releaseGuard = undefined;
      if (this.releaseFence === expected) this.releaseFence = null;
    }
  }

  private finishTurn(running: RunningPrompt, status: "completed" | "interrupted" | "error"): void {
    if (this.running !== running) return;
    this.running = null;
    this.cancelledTurns.delete(running.turnId);
    this.failedInterrupts.delete(running.turnId);
    if (this.dead || this.released) return;
    if (this.releasing) {
      this.emit({ kind: "turn-ended", turnId: running.turnId, status: "interrupted" });
      return;
    }
    this.emit({ kind: "turn-ended", turnId: running.turnId, status });
    for (const attentionId of this.attentions.keys()) {
      this.emit({ kind: "attention-resolved", id: attentionId, resolution: "turn-ended" });
    }
    this.attentions.clear();
    this.emit({ kind: "session-status", status: "idle" });
  }

  private unavailable(): boolean {
    if (this.dead || this.releasing || this.released) return true;
    try { return this.writerFence?.() === false; } catch { return true; }
  }

  reconcileAgentStateTerminal(turnRef: string, _nativeId: string | null, _at: number, outcome: "completed" | "interrupted" | "error" = "completed"): boolean {
    const running = this.running;
    if (!running?.sent || running.turnId !== turnRef || this.writerFence?.() === false) return false;
    this.finishTurn(running, outcome);
    return this.running !== running;
  }

  agentStateMemory() {
    return { activeTurnRef: this.running?.turnId ?? null, pendingAttention: [...this.attentions.keys()], terminalPending: this.eventSync.waiting, eventCursor: this.cursor,
      promptOrdinal: this.agentStateNativePromptAnchor === null ? null : this.turnCounter, startedAt: this.agentStateTurnStartedAt };
  }

  private agentStateTurnStartedAt: number | null = null;
  private agentStateNativePromptAnchor: NativePromptAnchor | null = null;

  agentControlState() {
    return this.controlState(this.running?.sent ? this.running.turnId : null);
  }

  private controlState(turnId: string | null) {
    const facts = hostControlFacts(this.identity.sessionId,
      this.dead ? "dead" : this.released ? "unhosted" : "idle",
      turnId, this.attentions.size > 0, this.attentions.size > 0, this.launchFlags);
    const pid = this.reaped || this.released ? null : nativeProcessId(this.child) ?? null;
    return { ...facts, transport: pid ? { pid, startIdentity: this.childStartIdentity,
      endpoint: `stdio:${pid}` } : null };
  }

  agentAttentionRequest(id: string): object | undefined {
    return this.attentions.get(id);
  }

  private currentState(): HostState {
    const pid = this.reaped || this.released ? null : nativeProcessId(this.child) ?? null;
    const { status, turnId } = this.controlState(this.running?.turnId ?? null);
    return {
      status,
      sessionKey: this.identity.sessionId,
      endpoint: pid ? `stdio:${pid}` : "stdio:released",
      pid,
      processStartIdentity: pid ? this.processIdentity(pid) : null,
      ...(this.exitProcess ? { exitProcess: this.exitProcess } : {}),
      ...(signalDomain(this.child) ? { signalDomain: signalDomain(this.child) } : {}),
      ...(signalBoundaryOff(this.child) ? { signalBoundary: signalBoundaryOff(this.child) } : {}),
      eventCursor: this.cursor,
      protocolVersion: this.protocolVersion,
      activeTurnRef: turnId,
      agentStateTurnStartedAt: this.agentStateTurnStartedAt,
      agentStateNativePromptAnchor: this.agentStateNativePromptAnchor,
      agentStateNativePromptOrdinal: this.agentStateNativePromptAnchor === null ? null : this.turnCounter,
      agentStateAttention: { pending: [...this.attentions.keys()], unverified: false },
      pendingAttention: [...this.attentions.keys()],
      ...memoryField(this.memoryCell),
      activeFlags: [...this.launchFlags],
      account: null,
    };
  }

  private restore(): void {
    const stored = this.eventStore.load(this.identity.sessionId);
    /* The restore below reads the whole ledger once; only the window stays. */
    this.eventWindow.restore(stored);
    this.cursor = reconcileRuntimeEventCursor(
      this.identity.sessionId,
      stored.at(-1)?.seq ?? 0,
      this.cursor,
      this.options.onEventCursorRecovery,
    );
    let restoredTurn: string | null = null;
    const restoredAttention = new Set<string>();
    for (const event of stored) {
      if (event.kind === "turn-started") restoredTurn = event.turnId;
      if (event.kind === "turn-ended" && event.turnId === restoredTurn) restoredTurn = null;
      if (event.kind === "attention") restoredAttention.add(event.id);
      if (event.kind === "attention-resolved") restoredAttention.delete(event.id);
      if (event.kind === "session-status" && (event.status === "dead" || event.status === "unhosted")) {
        restoredTurn = null;
        restoredAttention.clear();
      }
    }
    /* A turn the previous process left running died with that process. */
    if (restoredTurn) this.emit({ kind: "turn-ended", turnId: restoredTurn, status: "error" });
    for (const attentionId of restoredAttention) {
      this.emit({ kind: "attention-resolved", id: attentionId, resolution: "host-restarted" });
    }
  }

  private emit(event: UnsequencedEvent): void {
    this.turnSilence?.observe(event);
    if (this.ledgerFailed || this.identity.sessionId === "pending") return;
    let nextCursor: number;
    try {
      nextCursor = nextRuntimeEventSequence(this.cursor);
    } catch (error) {
      this.ledgerFailed = true;
      this.fail(new Error(safeError(error)));
      return;
    }
    this.cursor = nextCursor;
    const sequenced = { ...event, seq: nextCursor } as RuntimeEvent;
    try { this.eventStore.append(this.identity.sessionId, sequenced); }
    catch (error) {
      this.cursor = this.events.at(-1)?.seq ?? Math.max(0, this.cursor - 1);
      this.ledgerFailed = true;
      this.fail(new Error(`runtime event ledger failed: ${safeError(error)}`));
      return;
    }
    this.eventSync.appended(nextCursor);
    this.eventWindowRevision += 1;
    this.eventWindow.append(sequenced);
    for (const subscriber of this.subscribers) {
      subscriber.queue.push(sequenced);
      subscriber.wake?.();
    }
    this.notifyStateListeners();
  }

  private request(method: string, params: JsonObject, timeoutMs: number | null = this.requestTimeoutMs): Promise<unknown> {
    if (this.dead || this.released) return Promise.reject(new Error("Copilot host is unavailable"));
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null ? null : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Copilot ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private notify(method: string, params: JsonObject): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: JsonObject): void {
    try { this.child.stdin.write(`${JSON.stringify(message)}\n`); }
    catch (error) {
      const failure = new Error(`Copilot ACP stdin failed: ${safeError(error)}`);
      this.fail(failure);
      throw failure;
    }
  }

  private acceptStdout(chunk: string): void {
    if (this.dead || this.released) return;
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) return this.fail(new Error("Copilot emitted an oversized ACP frame"));
      if (line.trim()) this.acceptMessage(line);
      if (this.dead) return;
      newline = this.stdoutBuffer.indexOf("\n");
    }
    if (Buffer.byteLength(this.stdoutBuffer) > MAX_LINE_BYTES) this.fail(new Error("Copilot emitted an oversized ACP frame"));
  }

  private acceptMessage(line: string): void {
    let message: JsonObject | null = null;
    try { message = record(JSON.parse(line)); } catch { /* not JSON-RPC */ }
    /* ACP owns stdout, but a stray diagnostic line is not a protocol failure. */
    if (!message) return;
    const method = stringField(message, "method");
    const id = message.id as number | string | undefined;
    if (!method && id !== undefined) {
      const pending = typeof id === "number" ? this.pending.get(id) : undefined;
      if (!pending) return;
      this.pending.delete(id as number);
      if (pending.timer) clearTimeout(pending.timer);
      const error = record(message.error);
      if (error) {
        const failure = new Error(`Copilot ${pending.method} failed: ${stringField(error, "message") ?? "error"}`) as Error & { rpcCode?: unknown };
        failure.rpcCode = error.code;
        pending.reject(failure);
      }
      else pending.resolve(message.result);
      return;
    }
    if (!method) return;
    if (method === "session/update") return this.acceptUpdate(record(message.params));
    if (method === "session/request_permission" && id !== undefined) {
      const params = record(message.params) ?? {};
      if (this.writerFence?.() === false) return;
      if (this.replaying || !this.running?.sent || params.sessionId !== this.identity.sessionId) {
        /* Nothing can answer a request no turn owns. */
        this.write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
        return;
      }
      const attentionId = `copilot-permission:${String(id)}`;
      this.attentions.set(attentionId, { rpcId: id, request: params });
      const toolCall = record(params.toolCall);
      this.emit({
        kind: "attention",
        id: attentionId,
        method: "session/request_permission",
        attention: {
          /* `title` and `tool` are what the attention projection reads for
             every engine; the raw ACP request stays beside them. */
          ...(stringField(toolCall, "title") ? { title: stringField(toolCall, "title") } : {}),
          ...(stringField(toolCall, "kind") ? { tool: stringField(toolCall, "kind") } : {}),
          toolCall: params.toolCall ?? null,
          options: params.options ?? [],
          turnId: this.running.turnId,
        },
      });
      return;
    }
    /* The client advertises no fs or terminal capability, so any other agent
       request is one this client does not implement. */
    if (id !== undefined) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not supported: ${method}` } });
    }
  }

  private acceptUpdate(params: JsonObject | null): void {
    if (this.replaying || params?.sessionId !== this.identity.sessionId || this.writerFence?.() === false) return;
    const update = record(params?.update);
    const kind = stringField(update, "sessionUpdate");
    if (!update || !kind) return;
    if (this.running && !this.running.sent) return;
    const turnId = this.running?.turnId ?? null;
    if (kind === "agent_thought_chunk") {
      const text = stringField(record(update.content), "text");
      if (turnId && text?.trim())
        this.emit({ kind: "item", turnId, item: update, phase: "started" });
      return;
    }
    if (kind === "agent_message_chunk") {
      const text = stringField(record(update.content), "text");
      if (text && turnId) this.emit({ kind: "delta", turnId, text });
      return;
    }
    if (kind === "tool_call") {
      this.emit({ kind: "item", turnId, item: update, phase: "started" });
      return;
    }
    if (kind === "tool_call_update") {
      const status = stringField(update, "status");
      this.emit({ kind: "item", turnId, item: update, phase: status === "completed" || status === "failed" ? "completed" : "started" });
    }
  }

  private async releaseAndReap(): Promise<void> {
    const turn = this.turnCounter;
    const guard = this.releaseGuard;
    const check = () => {
      const expected = this.releaseFence;
      if (guard?.signal?.aborted || turn !== this.turnCounter || expected &&
        (nativeProcessId(this.child) !== expected.pid || this.processIdentity(expected.pid) !== expected.startIdentity)) {
        throw new StructuredReleaseRefusedError("ACP host changed during release");
      }
    };
    if (guard) { await authorizeRelease(guard); check(); }
    if (!this.dead && !this.reaped && this.identity.sessionId !== "pending") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.request("session/close", { sessionId: this.identity.sessionId }, SESSION_CLOSE_TIMEOUT_MS).catch(() => {}),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, SESSION_CLOSE_TIMEOUT_MS); }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
    }
    // A close request can still be outstanding when a new prompt starts.
    // Refuse before rejecting any RPC, ending stdin or signalling the child.
    if (guard) await authorizeRelease(guard);
    if (this.releaseFence) check();
    this.turnSilence.stop();
    this.releasing = true;
    this.rejectPending(new Error("Copilot ACP host released"));
    if (!this.startTermination() && this.releaseFence) {
      this.releasing = false;
      throw new Error("Copilot child identity changed before signalling");
    }
    if (!await this.waitForReap(this.shutdownGraceMs * 2)) {
      if (!this.signalReleaseGroup("SIGKILL") && this.releaseFence) {
        this.releasing = false;
        throw new Error("Copilot child identity changed before signalling");
      }
      if (!await this.waitForReap(this.shutdownGraceMs)) {
        const leaderExited = nativeProcessId(this.child) === undefined
          || (this.child.exitCode ?? null) !== null
          || (this.child.signalCode ?? null) !== null;
        if (!leaderExited) throw new Error("Copilot child could not be reaped");
        for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
          try { stream?.destroy(); } catch { /* pipe already closed */ }
        }
        this.reaped = true;
        this.resolveReaped();
      }
    }
    this.finishRelease();
  }

  private finishRelease(): void {
    if (this.released) return;
    const running = this.running;
    this.running = null;
    this.outstandingPrompt = null;
    this.attentions.clear();
    if (running && !this.dead) this.emit({ kind: "turn-ended", turnId: running.turnId, status: "interrupted" });
    this.released = true;
    this.releasing = false;
    this.emit({ kind: "session-status", status: "unhosted" });
    this.closeSubscribers();
    this.memoryCell?.close();
    const cleanup = this.releaseCleanup;
    this.releaseCleanup = null;
    cleanup?.();
  }

  private async waitForReap(timeoutMs: number): Promise<boolean> {
    if (this.reaped) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.reapedPromise.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private fail(error: Error): void {
    if (this.dead || this.released) return;
    const running = this.running;
    this.running = null;
    this.attentions.clear();
    this.rejectPending(error);
    if (running) this.emit({ kind: "turn-ended", turnId: running.turnId, status: "error" });
    this.dead = true;
    this.emit({ kind: "session-status", status: "dead" });
    this.notifyStateListeners();
    this.closeSubscribers();
    this.startTermination();
  }

  private signalReleaseGroup(signal: NodeJS.Signals): boolean {
    if (this.releaseGuard?.signal?.aborted) return false;
    // The memory cell owns fatal OOM cleanup through its unit or verified tree.
    if (this.memoryCell?.fatalMemoryExit) return true;
    const expected = this.releaseFence;
    if (expected) {
      const pid = nativeProcessId(this.child);
      if (!pid || expected.startIdentity === null
        || pid !== expected.pid
        || this.childStartIdentity !== expected.startIdentity
        || this.processIdentity(pid) !== expected.startIdentity) return false;
    }
    const record = () => recordHostStop(this.exitProcess, signal, this.dead ? "copilot-host-fault" : "copilot-host-release");
    const protectedSignal = signalAgentDomain(this.child, signal, record);
    if (protectedSignal !== undefined) return protectedSignal;
    const withdraw = record();
    if (expected && this.processIdentity(expected.pid) !== expected.startIdentity) { withdraw?.(); return false; }
    const signalled = signalDetachedProcessGroup(this.child, signal, this.signalProcess);
    if (!signalled) withdraw?.();
    return signalled;
  }

  private startTermination(): boolean {
    if (this.memoryCell?.fatalMemoryExit) {
      if (this.terminationTimer) clearTimeout(this.terminationTimer);
      this.terminationTimer = null;
      for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) stream.destroy();
      this.reaped = true;
      this.resolveReaped();
      this.terminationStarted = true;
      return true;
    }
    if (this.terminationStarted || this.reaped) return true;
    let withdrawEof: (() => void) | undefined;
    if (!this.reaped && this.childStartIdentity !== null && this.processIdentity(nativeProcessId(this.child)!) === this.childStartIdentity
      && !procBackend.processExited(nativeProcessId(this.child)!)) withdrawEof = recordHostStop(this.exitProcess, "EOF", "copilot-host-release");
    try { this.child.stdin.end(); } catch { withdrawEof?.(); }
    if (!this.signalReleaseGroup("SIGTERM")) return false;
    this.terminationStarted = true;
    this.terminationTimer = setTimeout(() => {
      this.terminationTimer = null;
      if (this.reaped) return;
      this.signalReleaseGroup("SIGKILL");
    }, this.shutdownGraceMs);
    return true;
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(safeError(error)));
    }
    this.pending.clear();
  }

  private closeSubscribers(): void {
    for (const subscriber of this.subscribers) {
      subscriber.closed = true;
      subscriber.wake?.();
    }
  }

  private notifyStateListeners(): void {
    this.eventSync.publishState(this.stateListeners, this.currentState());
  }
}
