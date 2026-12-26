import { blockingWaitRole } from "@/lib/blockingWaits";
import { logMcpLifecycle } from "../../../bin/mcp-lifecycle.mjs";
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { stateDir } from "@/lib/configDir";
import { endLeasedHelper, leasedHelperInput, spawnLeasedHelper, unrefLeasedHelper } from "@/lib/helperLease";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { waitForStateLock } from "@/lib/state/lockWait";
import { OperationLease } from "@/lib/operationLease";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { currentMcpHttpCaller, type McpHttpCaller } from "./callerContext";
import { decodeTaskChannel, TASK_CHANNEL_CALLS, TASK_CHANNEL_HEADER, TASK_CHANNEL_REQUEST_HEADER, TASK_CHANNEL_TOOLS, TASK_CHANNEL_INPUT_BYTES, TASK_CHANNEL_REPLY_BYTES } from "./taskChannel";
import type { McpToolArgs, McpToolCallContext, McpToolResult } from "./server";

// Team membership writes can wait on SQLite; keep them off the Viewer loop.
export const TASK_EXECUTOR_TOOLS = new Set([...TASK_CHANNEL_TOOLS, "grant_agent_browser_access"]);
const MAX_PENDING = TASK_CHANNEL_CALLS;
const MAX_INPUT_BYTES = TASK_CHANNEL_INPUT_BYTES;
export const TASK_EXECUTOR_FRAME_BYTES = 32 * 1024 * 1024;
// Legacy HTTP clients still receive structuredContent and its text copy.
export const TASK_EXECUTOR_HTTP_FRAME_BYTES = TASK_CHANNEL_REPLY_BYTES;
export type ExecutorHttpResponse = { status: number; headers: [string, string][]; body: ReadableStream<Uint8Array> };
type ExecutorResult = McpToolResult | { conversationId: string | null } | { relayLaunched: boolean } | { http: ExecutorHttpResponse };
type ExecutorReply = { id: number; result?: ExecutorResult; error?: string; http?: ExecutorHttpResponse; control?: { ready?: string | null; heartbeat?: boolean; retiring?: boolean; memory?: boolean; prepareTasks?: { id: number; deadlineAt: number } } };
type ExecutorWireReply = Omit<ExecutorReply, "http"> & { http?: Omit<ExecutorHttpResponse, "body"> };
type Pending = { tool: string; claim: string; bytes: number; bufferHttpReply: boolean; finish: (error?: Error, result?: ExecutorResult) => void; dispose: () => void; dispatch: () => void };
export type TaskExecutorRequest = { id: number; name: string; args: McpToolArgs; caller: McpHttpCaller; deadlineAt: number; nativeWork?: McpToolCallContext["nativeWork"] };
type ReplyFailureSource = "reply" | "output-ended" | "output-error";
// Only real system codes may leave this boundary; error.code is caller data.
const STREAM_ERRNOS = new Set(["EPIPE", "ECONNRESET", "ECONNABORTED", "ENOTCONN", "EBADF", "EIO", "EINVAL", "ENOSPC", "ENOMEM", "EAGAIN", "EWOULDBLOCK", "ETIMEDOUT"]);
function streamFailureClass(kind: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return `${kind}${typeof code === "string" && STREAM_ERRNOS.has(code) ? `:${code}` : ""}`;
}

export function jsonRpcMessages(body: unknown): Record<string, unknown>[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter((message): message is Record<string, unknown> => Boolean(message) && typeof message === "object");
}

/** HTTP bodies cross the pipe as bytes. Only their small header is decoded on
 * the Viewer; a slow network consumer pauses the pipe. Cancelled bodies drain
 * through their existing frame so replies for other callers stay aligned. */
export class TaskExecutorReplies {
  private parts: Buffer[] = [];
  private bytes = 0;
  private output?: {
    id: number;
    bytes: number;
    controller?: ReadableStreamDefaultController<Uint8Array>;
    buffered?: { header: NonNullable<ExecutorWireReply["http"]>; parts: Buffer[] };
  };
  private closed = false;
  private ended = false;
  private queued?: Buffer;
  private continuation?: ReturnType<typeof setImmediate>;

  constructor(private source: Readable, private reply: (value: ExecutorReply) => void,
    private complete: (id: number) => void, private failed: (error: Error, source: ReplyFailureSource) => void,
    private shouldBufferHttpReply: (id: number) => boolean = () => false) {
    source.on("data", (chunk: Buffer) => withViewerOperation("mcp.tasks.executor", () => {
      if (this.closed) return;
      this.source.pause();
      try { this.accept(chunk); }
      catch (error) { this.close(error as Error); failed(error as Error, "reply"); }
    }));
    source.on("error", error => { this.close(error); failed(error, "output-error"); });
    source.once("end", () => {
      this.ended = true;
      this.defer();
    });
  }

  /** At most one pipe chunk is held outside the stream queue. Header delivery
   * and each 16 KiB body slice run on separate turns, including while draining
   * a cancelled reply. A consumer's pull cannot resume past that held chunk. */
  private defer(chunk?: Buffer): void {
    if (this.closed) return;
    if (chunk?.length) this.queued = chunk;
    if (this.continuation || (this.output?.controller?.desiredSize ?? 1) <= 0) return;
    this.continuation = setImmediate(() => withViewerOperation("mcp.tasks.executor", () => {
      this.continuation = undefined;
      if (this.closed) return;
      const queued = this.queued; this.queued = undefined;
      let failureSource: ReplyFailureSource = "reply";
      try {
        if (queued) this.accept(queued);
        else if (this.ended) {
          failureSource = "output-ended";
          throw new Error("task executor output ended");
        }
        else this.source.resume();
      } catch (error) { this.close(error as Error); this.failed(error as Error, failureSource); }
    }));
  }

  private accept(chunk: Buffer): void {
    while (chunk.length && !this.closed) {
      if (this.output) {
        const output = this.output;
        const slice = chunk.subarray(0, 16_384);
        const end = slice.indexOf(10);
        const body = end < 0 ? slice : slice.subarray(0, end);
        output.bytes += body.length;
        if (output.bytes > TASK_EXECUTOR_HTTP_FRAME_BYTES) throw new Error("task executor HTTP frame exceeds its bound");
        if (body.length) {
          if (output.buffered) output.buffered.parts.push(body);
          else output.controller?.enqueue(body);
        }
        if (end < 0) { this.defer(chunk.subarray(body.length)); return; }
        output.controller?.close();
        this.output = undefined;
        if (output.buffered) {
          const { header, parts } = output.buffered;
          const chunks = parts.values();
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              const next = chunks.next();
              if (next.done) controller.close();
              else controller.enqueue(next.value);
            },
          });
          this.reply({ id: output.id, http: { ...header, body } });
        }
        this.complete(output.id);
        this.defer(chunk.subarray(end + 1)); return;
      }
      const tab = chunk.indexOf(9);
      const newline = chunk.subarray(0, tab < 0 ? chunk.length : tab).indexOf(10);
      const http = tab >= 0 && (newline < 0 || tab < newline);
      const end = http ? tab : newline;
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      this.parts.push(part); this.bytes += part.length;
      if (this.bytes + 1 > TASK_EXECUTOR_FRAME_BYTES) throw new Error("task executor frame exceeds its bound");
      if (end < 0) { this.defer(); return; }
      if (http && this.bytes > 16_384) throw new Error("task executor HTTP header exceeds its bound");
      const value = JSON.parse(Buffer.concat(this.parts, this.bytes).toString("utf8")) as ExecutorWireReply;
      const headerBytes = this.bytes;
      this.parts = []; this.bytes = 0;
      if (http) {
        if (!value.http) throw new Error("task executor HTTP header is missing");
        const output: NonNullable<TaskExecutorReplies["output"]> = { id: value.id, bytes: headerBytes + 2 };
        this.output = output;
        if (this.shouldBufferHttpReply(value.id)) {
          // A keyed append can recover its receipt only while it is still
          // waiting for a reply. Keep the headers pending until the frame ends.
          output.buffered = { header: value.http, parts: [] };
          this.defer(chunk.subarray(end + 1)); return;
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) { output.controller = controller; },
          pull: () => { if (this.output === output) this.defer(); },
          cancel: () => { output.controller = undefined; if (this.output === output) this.defer(); },
        }, { highWaterMark: 65_536, size: value => value?.byteLength ?? 0 });
        this.reply({ id: value.id, http: { ...value.http, body } });
        this.defer(chunk.subarray(end + 1)); return;
      } else {
        if (value.http) throw new Error("task executor HTTP frame is missing its body delimiter");
        this.reply({ id: value.id, result: value.result, error: value.error, control: value.control }); this.complete(value.id);
      }
      chunk = chunk.subarray(end + 1);
    }
    this.defer();
  }

  close(error = new Error("task executor reply ended before its frame completed")): void {
    if (this.closed) return;
    this.closed = true; this.parts = []; this.bytes = 0;
    clearImmediate(this.continuation); this.continuation = undefined; this.queued = undefined;
    this.output?.controller?.error(error); this.output = undefined;
  }
}

export function taskExecutorLaunch(cwd = process.cwd()) {
  const source = path.join(cwd, "src/lib/mcpTask.worker.ts");
  const bundled = path.join(cwd, ".next/server/mcp-task-worker.js");
  const containerBun = "/usr/local/bin/bun-container";
  /* A checkout runs the worker from source, so it never meets a stale bundle.
     The packaged standalone tree also carries `src/lib/mcpTask.worker.ts`
     (file tracing copies it) but not the modules the bundles already hold,
     which the worker imports at run time: there the bundle is the worker.
     This module's own source tells the two trees apart. */
  const checkout = fs.existsSync(source) && fs.existsSync(path.join(cwd, "src/lib/mcp/taskExecutor.ts"));
  return {
    executable: fs.existsSync(containerBun) ? containerBun : process.versions.bun ? process.execPath : process.env.LLV_BUN_EXECUTABLE || "bun",
    workerPath: checkout ? source : fs.existsSync(bundled) || !fs.existsSync(source) ? bundled : source,
  };
}

/** One task service per Viewer, shared across Next bundles. A timed-out caller
 * keeps its slot until the executor settles: cancellation cannot create an
 * unbounded queue of work whose replies nobody is waiting for. */
type ExecutorRuntime = {
  launch?: ReturnType<typeof taskExecutorLaunch>;
  env?: Partial<NodeJS.ProcessEnv>;
  idleMs?: number;
  drainMs?: number;
  schedule?: (callback: () => void, delayMs: number) => () => void;
  now?: () => number;
};

export class McpTaskExecutor {
  private child: ChildProcess | null = null;
  private closing: Promise<void> = Promise.resolve();
  private draining?: Promise<void>;
  private pending = new Map<number, Pending>();
  private endedInputs = new WeakSet<ChildProcess>();
  private inputBytes = 0;
  private nextId = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private cancelWatchdog?: () => void;
  private channel?: string;
  private workerManagesIdle = false;
  private replies?: TaskExecutorReplies;
  private preparation?: { child: ChildProcess; id: number; abort: AbortController; done: Promise<void> };

  constructor(private runtime: ExecutorRuntime = {}) {}

  private schedule(callback: () => void, delayMs: number): () => void {
    if (this.runtime.schedule) return this.runtime.schedule(callback, delayMs);
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  }

  private now(): number { return this.runtime.now?.() ?? Date.now(); }

  async identifyCapability(capability: string, context: McpToolCallContext = {}): Promise<string | null> {
    const result = await this.request("identifyCapability", {}, { capability }, context);
    if (!("conversationId" in result) || (result.conversationId !== null && typeof result.conversationId !== "string")) {
      throw new Error("invalid task executor identity reply");
    }
    return result.conversationId;
  }

  /** Whether the external relay launched this conversation, so its answers are read in Telegram. */
  async relayLaunched(conversationId: string, context: McpToolCallContext = {}): Promise<boolean> {
    const result = await this.request("relayLaunched", { conversationId }, {}, context);
    if (!("relayLaunched" in result) || typeof result.relayLaunched !== "boolean") throw new Error("invalid task executor launch reply");
    return result.relayLaunched;
  }

  async callTool(name: string, args: McpToolArgs, context: McpToolCallContext = {}): Promise<McpToolResult> {
    const caller = currentMcpHttpCaller();
    if (!caller || !TASK_EXECUTOR_TOOLS.has(name)) throw new Error("task executor requires an authenticated Viewer call");
    return await this.request(name, args, caller, context) as McpToolResult;
  }

  async callHttpTool(toolName: string, body: unknown, request: Request, caller: McpHttpCaller, context: McpToolCallContext): Promise<Response> {
    if (!TASK_EXECUTOR_TOOLS.has(toolName)) throw new Error("unsupported task HTTP tool");
    const result = await this.request("httpTaskCall", {
      toolName, body, url: request.url,
      headers: [...request.headers].filter(([name]) => ["accept", "content-type", "mcp-protocol-version", "mcp-session-id", "user-agent"].includes(name)),
    }, caller, context);
    if (!("http" in result) || !result.http || typeof result.http !== "object") throw new Error("invalid task executor HTTP reply");
    const response = result.http as ExecutorHttpResponse;
    const answer = new Response(response.body, { status: response.status, headers: response.headers });
    if (this.channel && caller.capability && response.status === 200 && request.headers.get(TASK_CHANNEL_REQUEST_HEADER) === "1") {
      answer.headers.set(TASK_CHANNEL_HEADER, this.channel);
    }
    return answer;
  }

  private request(name: string, args: McpToolArgs, caller: McpHttpCaller, context: McpToolCallContext): Promise<ExecutorResult> {
    return withViewerOperation("mcp.tasks.executor", async () => {
      const now = this.now();
      const deadlineAt = Math.min(context.deadlineAt ?? Infinity, now + 30_000);
      if (this.draining || context.signal?.aborted || deadlineAt <= now) throw new Error("task executor call ended before dispatch");
      const id = ++this.nextId;
      const frame = JSON.stringify({ id, name, args, caller, deadlineAt, nativeWork: context.nativeWork } satisfies TaskExecutorRequest) + "\n";
      const bytes = Buffer.byteLength(frame);
      if (this.pending.size >= MAX_PENDING || this.inputBytes + bytes > MAX_INPUT_BYTES) throw new Error("task executor admission is full; retry the original request key");
      // Reserve before waiting for an old guardian to close.
      return await new Promise<ExecutorResult>((resolve, reject) => {
        let settled = false;
        let dispatched: ChildProcess | undefined;
        const finish: Pending["finish"] = (error, result) => {
          if (settled) return;
          settled = true;
          if (error) reject(error);
          else resolve(result!);
        };
        const cancel = () => {
          finish(new Error("task executor reply was cancelled or timed out; look up the original request key"));
          if (dispatched && this.child === dispatched && !this.endedInputs.has(dispatched)) {
            const input = leasedHelperInput(dispatched);
            if (!input.writableEnded && !input.destroyed) input.write(JSON.stringify({ cancel: id }) + "\n");
            // The slot stays owned until settlement. Killing the shared worker
            // here also killed unrelated mutations while they were committing.
          }
        };
        const cancelDeadline = this.schedule(cancel, Math.max(1, deadlineAt - this.now()));
        context.signal?.addEventListener("abort", cancel, { once: true });
        const [httpMessage] = name === "httpTaskCall" ? jsonRpcMessages(args.body) : [];
        const httpArgs = (httpMessage?.params as { arguments?: McpToolArgs } | undefined)?.arguments;
        const tool = name === "httpTaskCall" && typeof args.toolName === "string" && TASK_EXECUTOR_TOOLS.has(args.toolName) ? args.toolName : name;
        const requestKey = (httpArgs ?? args).clientRequestId;
        const bufferHttpReply = tool === "update_task" && typeof httpArgs?.appendLine === "string"
          && typeof requestKey === "string" && requestKey.trim().length > 0;
        const claim = createHash("sha256").update(`${tool}:${typeof requestKey === "string" ? requestKey : "unkeyed"}`).digest("hex");
        const pending: Pending = { tool, claim, bytes, bufferHttpReply, finish, dispose: () => {
          if (this.pending.get(id) !== pending) return;
          cancelDeadline(); context.signal?.removeEventListener("abort", cancel);
          this.pending.delete(id); this.inputBytes -= bytes;
        }, dispatch: () => {
          dispatched = undefined;
          void this.closing.then(() => {
            if (settled) { pending.dispose(); return; }
            if (this.draining) throw new Error("task executor is draining before dispatch; retry the original key");
            clearTimeout(this.idle);
            const child = this.child ?? this.start();
            dispatched = child;
            leasedHelperInput(child).write(frame, error => { if (error) this.retire(child, `stopped (${streamFailureClass("input-write-failed", error)})`); });
          }).catch(error => { finish(error); pending.dispose(); });
        } };
        this.pending.set(id, pending); this.inputBytes += bytes;
        pending.dispatch();
      });
    });
  }

  private start(): ChildProcess {
    const launch = this.runtime.launch ?? taskExecutorLaunch();
    const child = spawnLeasedHelper("mcp-tasks", {
      command: launch.executable, args: [launch.workerPath], cwd: process.cwd(),
      env: { ...process.env, ...this.runtime.env, LLV_STATE_DIR: this.runtime.env?.LLV_STATE_DIR ?? stateDir(), LLV_STATE_OWNER: "mcp",
        LLV_MCP_TASK_IDLE_MS: String(this.runtime.idleMs ?? 60_000), LLV_MCP_TASK_VIEWER_PORT: this.runtime.env?.PORT ?? process.env.PORT ?? "" },
    }, this.runtime.env?.LLV_STATE_DIR ?? stateDir(), { input: true, stdout: "pipe", stderr: "inherit", followRelease: false });
    this.child = child;
    this.workerManagesIdle = false;
    const heartbeat = () => {
      this.cancelWatchdog?.(); this.cancelWatchdog = undefined;
      clearTimeout(this.watchdog); this.watchdog = undefined;
      const retire = () => this.retire(child, "stopped its heartbeat");
      if (this.runtime.schedule) this.cancelWatchdog = this.runtime.schedule(retire, 31_000);
      else { this.watchdog = setTimeout(retire, 31_000); this.watchdog.unref(); }
    };
    this.replies = new TaskExecutorReplies(child.stdout!, reply => {
      if (reply.id === 0) {
        withViewerOperation("mcp.tasks.executor", () => {
          if (!reply.control) throw new Error("invalid task executor control frame");
          if (reply.control.prepareTasks !== undefined) {
            this.prepareTasks(child, reply.control.prepareTasks);
            heartbeat(); return;
          }
          // The worker announces retirement only with no admitted call and
          // every reply written, and it admits nothing afterwards. A call
          // still waiting here was therefore never started: its successor runs it.
          if (reply.control.retiring === true) { this.retire(child, reply.control.memory === true ? "memory limit" : "idle", true); return; }
          if (reply.control.ready !== undefined) {
            const description = reply.control.ready;
            if (description !== null && !decodeTaskChannel(description)) throw new Error("invalid task executor channel");
            this.channel = description ?? undefined;
            this.workerManagesIdle = true; clearTimeout(this.idle);
          } else if (reply.control.heartbeat !== true) throw new Error("invalid task executor heartbeat");
          heartbeat();
        });
        return;
      }
      const job = this.pending.get(reply.id);
      const result = reply.http ? { http: reply.http } : reply.result;
      if (!job || (!result && !reply.error)) throw new Error("invalid task executor reply");
      // A completed call proves liveness even when heartbeats queue behind replies.
      heartbeat();
      job.finish(reply.error ? new Error(reply.error) : undefined, result);
    }, id => {
      if (id === 0) return;
      this.pending.get(id)?.dispose();
      if (!this.pending.size && !this.workerManagesIdle) {
        this.idle = setTimeout(() => this.retire(child, "stopped (viewer-idle)"), this.runtime.idleMs ?? 60_000);
        this.idle.unref();
      }
    }, (error, source) => this.retire(child, `stopped (${source === "reply"
      ? error instanceof SyntaxError ? "reply-unparseable" : "reply-invalid"
      : source === "output-error" ? streamFailureClass(source, error) : source})`),
    id => this.pending.get(id)?.bufferHttpReply === true);
    leasedHelperInput(child).on("error", error => this.retire(child, `stopped (${streamFailureClass("input-error", error)})`));
    child.once("error", () => this.retire(child, "could not start"));
    child.once("close", (code, signal) => this.retire(child, `exited (${signal ?? code})`));
    unrefLeasedHelper(child);
    return child;
  }

  /** Only this owned worker can request it, and the Viewer fixes the path.
   * Both the generation and cancellation are rechecked after asynchronous
   * module loading and lock admission, before the startup mutation. */
  private prepareTasks(child: ChildProcess, request: { id: number; deadlineAt: number }): void {
    const { id, deadlineAt } = request;
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isFinite(deadlineAt) || this.endedInputs.has(child)) throw new Error("invalid task preparation request");
    if (deadlineAt <= Date.now()) {
      leasedHelperInput(child).write(JSON.stringify({ preparedTasks: { id, error: "task preparation request expired", retryable: true } }) + "\n",
        error => { if (error) this.retire(child, "stopped (task-preparation-reply)"); });
      return;
    }
    if (this.preparation) {
      if (this.preparation.child === child) { this.preparation.id = Math.max(id, this.preparation.id); return; }
      throw new Error("task preparation request is already active");
    }
    const pending = { child, id, abort: new AbortController(), done: Promise.resolve() };
    this.preparation = pending;
    const lease = new OperationLease();
    const expire = () => lease.expire();
    pending.abort.signal.addEventListener("abort", expire, { once: true });
    const remaining = Math.min(30_000, deadlineAt - Date.now());
    const deadline = setTimeout(() => pending.abort.abort(new Error("task preparation deadline exceeded")), remaining);
    pending.done = lease.run(async () => {
      let error: string | undefined;
      let retryable = false;
      try {
        const { prepareTaskRows } = await import("@/lib/tasks/store");
        await waitForStateLock("tasks.prepare.owner", () => {
          pending.abort.signal.throwIfAborted();
          if (this.child !== child || this.endedInputs.has(child)) throw new Error("task preparation generation retired");
          prepareTaskRows(path.join(this.runtime.env?.LLV_STATE_DIR ?? stateDir(), "tasks.json"));
        }, { signal: pending.abort.signal, waitMs: remaining, subject: "tasks" });
      } catch (cause) {
        error = (cause instanceof Error ? cause.message : "task preparation failed").slice(0, 1024);
        retryable = cause instanceof FileTransactionBusyError;
      }
      try {
        if (this.preparation === pending) this.preparation = undefined;
        if (this.child === child && !this.endedInputs.has(child)) {
          const frame = JSON.stringify({ preparedTasks: { id: pending.id, ...(error ? { error, retryable } : {}) } }) + "\n";
          await new Promise<void>((resolve, reject) => leasedHelperInput(child).write(frame, failure => failure ? reject(failure) : resolve()));
        }
      } catch (failure) { this.retire(child, `stopped (${streamFailureClass("input-write-failed", failure)})`); }
      finally {
        clearTimeout(deadline); pending.abort.signal.removeEventListener("abort", expire);
        if (this.preparation === pending) this.preparation = undefined;
      }
    });
  }

  private retire(child: ChildProcess, reason: string, successorRunsPending = false): void {
    if (this.child !== child) return;
    logMcpLifecycle("task-executor-retire", { childPid: child.pid, childRole: "mcp-task-guardian",
      workerPid: this.channel ? decodeTaskChannel(this.channel)?.identity.pid : undefined,
      detail: reason, role: blockingWaitRole(), pendingCalls: this.pending.size,
      pendingClaims: [...this.pending.values()].map(job => ({ tool: job.tool, claim: job.claim })) });
    this.replies?.close(); this.replies = undefined;
    this.child = null; clearTimeout(this.idle); clearTimeout(this.watchdog); this.cancelWatchdog?.(); this.cancelWatchdog = undefined;
    this.channel = undefined; this.workerManagesIdle = false;
    const preparation = this.preparation?.child === child ? this.preparation : undefined;
    preparation?.abort.abort(new Error("task preparation generation retired"));
    if (preparation) this.preparation = undefined;
    const closed = child.exitCode !== null || child.signalCode !== null ? Promise.resolve()
      : new Promise<void>(resolve => child.once("close", () => resolve()));
    this.closing = Promise.all([closed, preparation?.done]).then(() => undefined);
    endLeasedHelper(child);
    for (const job of [...this.pending.values()]) {
      if (successorRunsPending) { job.dispatch(); continue; }
      job.finish(new Error(`task executor ${reason} before its reply; look up the original request key`)); job.dispose();
    }
  }

  async close(): Promise<void> {
    if (this.draining) return this.draining;
    const drain = (async () => {
      const child = this.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        // Withdraw new private admissions, then let existing calls commit receipts.
        const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
        const cancelDrainDeadline = this.schedule(() => this.retire(child, "drain deadline exceeded"), this.runtime.drainMs ?? 35_000);
        try {
          await this.preparation?.done;
          if (this.child === child) {
            this.endedInputs.add(child);
            leasedHelperInput(child).end();
          }
          await closed;
        } finally { cancelDrainDeadline(); }
      } else if (child) this.retire(child, "stopped (closed-after-exit)");
      await this.closing;
    })();
    this.draining = drain;
    try { await drain; } finally { if (this.draining === drain) this.draining = undefined; }
  }
}

const KEY = Symbol.for("llv.mcp.taskExecutor");
export function viewerTaskExecutor(): McpTaskExecutor {
  const holder = globalThis as typeof globalThis & { [KEY]?: McpTaskExecutor };
  return holder[KEY] ??= new McpTaskExecutor();
}

/** Withdraw every delegation from the previous HTTP access policy. New calls
 * await confirmed worker exit and inherit the Viewer's current perimeter. */
export async function retireViewerTaskExecutor(): Promise<void> {
  await (globalThis as typeof globalThis & { [KEY]?: McpTaskExecutor })[KEY]?.close();
}
