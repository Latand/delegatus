import { CODEX_CLOUD_MODEL_IDS, CODEX_GPT61_SOL_MODEL } from "@/lib/agent/models";
import { effortScale } from "@/lib/agent/efforts";
import { setTimeout as delay } from "node:timers/promises";
import { cloudInputTurn, splitCloudInput } from "./cloudStageInput";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type WebSocket from "ws";
import { HostedCloudError, HostedSignedOut, HostedSubmitterUnknown, HostedHeadChanged, HostedSessionTimeout, HostedRpcRefusal, HostedEnvironmentOffline, HostedLoginChanged, HostedRateLimit, HostedRegistryConnectRefusal, HostedReplyTooLarge, hostedHttpFailure, hostedNetworkFailure, hostedPreparationFailure, hostedRpcFailure, scrubCloudText, cloudDiagnosticText, withoutSecrets,
  type HostedCloudFailure } from "./cloudHostedErrors";
import { confirmedSignIns, signInMemory, type SignInMemory } from "./cloudSignIns";
import { codexAccountBinary } from "@/lib/accounts/codexAppServer";
import { signalDetachedProcessGroup } from "@/lib/processGroup";
import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";
import type { AccountContext } from "@/lib/accounts/contracts";
import { demandCloudEnvironment } from "@/lib/projects/cloudEnvironmentDemand";
import { CLOUD_SAVE_COMMAND_MS, CLOUD_SAVE_STEP_MS, CLOUD_STAGE_TIMEOUT_MS, validCloudThreadReference, type CloudSignIn, type CloudStageClient, type CloudStageSubmitInput, type CloudTaskAccess, type CloudTranscriptEntry, type CloudTranscriptPage } from "./cloudStage";

// Bun hoists static imports of ws in the runtime-host bundle. Load it when
// this module initializes, after the entry point has dispatched vacuum mode.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const HostedWebSocket = require("ws") as typeof WebSocket;

// Desktop app protocol, verified against the hosted service; not a public API.
const ENDPOINT = "https://codex-cloud-backend.chatgpt.com";
const MAX_FRAME = 16 * 1024 * 1024;
/** How long a new container is waited for: the registry answers
 * `environment_offline` while it is still pending or starting. Inside the
 * stage's 30-minute preparation deadline. */
export const CLOUD_CONNECT_WAIT_MS = 20 * 60_000;
const CLOUD_CONNECT_INTERVAL_MS = 3_000;
export const CLOUD_CONNECT_MAX_WAITS = CLOUD_CONNECT_WAIT_MS / CLOUD_CONNECT_INTERVAL_MS;
/** How often a connect wait rechecks that the lane still wants it. */
const CLOUD_CONNECT_AUTHORITY_MS = 1_000;
/** Diff bytes per container read: 8,000 base64 characters, inside the 8,192 output cap. */
export const DIFF_CHUNK_BYTES = 6000;
type Row = Record<string, unknown>;
type Auth = { token: string; account?: string };
export function hostedCloudPrincipal(auth: Auth): string {
  let subject: unknown = "";
  try { subject = row(JSON.parse(Buffer.from(auth.token.split(".")[1], "base64url").toString())).sub ?? ""; } catch { /* Routing still binds opaque test/native tokens. */ }
  return createHash("sha256").update(JSON.stringify([auth.account ?? "", subject])).digest("hex");
}
const CHATGPT_REQUIRED = "requires an existing ChatGPT sign-in";
/** Native auth answered, and named nobody. The words are the ones any missing ChatGPT sign-in has. */
export class CodexSignedOutError extends Error { constructor() { super(`Codex Cloud ${CHATGPT_REQUIRED}`); } }
/** The selected model provider needs no OpenAI sign-in, so native auth named nobody although somebody may be signed in. */
export class CodexSignInUnnamedError extends Error { constructor() { super(`Codex Cloud ${CHATGPT_REQUIRED}`); } }
type Input = Parameters<CloudStageClient["submit"]>[0];
export type HostedCloudGuard = Pick<Input, "signal" | "assertCurrent">;
/** A submission failed before sending any model-turn request. */
export class CloudSubmissionNotStartedError extends HostedCloudError {
  environmentFailure?: "environment_offline" | "environment_connect_failed" | "environment_missing";
}
export class CloudEnvironmentMissingError extends HostedCloudError {
  constructor() { super("Codex Cloud environment missing", "cloud-limit", true); }
}
export type HostedCloudDependencies = {
  authenticate: (account: AccountContext, signal: AbortSignal) => Promise<Auth>;
  socket: (auth: Auth) => WebSocket;
  fetch: (url: string, options: RequestInit) => Promise<Response>;
  uuid: () => string;
  /** Abortable startup waits; injected by provider fakes. */
  waitForEnvironment?: (signal: AbortSignal) => Promise<void>;
  /** The export's per-step deadline; provider fakes shorten it. */
  exportStepMs?: number;
  /** Whom each account's sign-in file named when it was last confirmed; without one, known for the client's life only. */
  signIns?: SignInMemory;
};
/** Items one connection may answer with when a whole session is read back, 100 to a page. */
const ITEMS_PER_PAGE = 100, PAGES_PER_READ = 10;
/** The sign-in's file as its metadata says it is; null when there is none. Its text is read by native auth only. */
function signInVersion(home: string): string | null {
  try { const { dev, ino, size, mtimeNs, ctimeNs } = fs.statSync(path.join(home, "auth.json"), { bigint: true }); return [dev, ino, size, mtimeNs, ctimeNs].join(":"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
/** Whether the account's configuration keeps the sign-in, or may keep it, outside that file. Then the file says nothing of who is signed in. */
function signInElsewhere(home: string): boolean {
  try { return /^\s*["']?cli_auth_credentials_store["']?\s*=\s*["'](?!file["'])/m.test(fs.readFileSync(path.join(home, "config.toml"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};

/** Only known cause names cross the transport boundary. Nested error payloads
 * can contain headers and provider bodies, so never serialize them. */
const FAILURE_CODES = new Set(["environment_setup_failed", "setup_failed", "provider_error", "provider_failed",
  "rate_limit_exceeded", "contextWindowExceeded", "usageLimitExceeded", "serverOverloaded", "httpConnectionFailed",
  "httpResponseStreamError", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts",
  "internalServerError", "unauthorized", "badRequest", "sandboxError", "other"]);
function turnFailure(value: unknown, auth: Auth): string {
  const error = row(value);
  const scrub = (value: string) => scrubCloudText(value, [auth.token, auth.account], 1500);
  const info = error.codexErrorInfo;
  const candidates = [error.code, typeof info === "string" ? info : Object.keys(row(info)).length === 1 ? Object.keys(row(info))[0] : undefined];
  const code = candidates.find((code): code is string => typeof code === "string" && FAILURE_CODES.has(code) && scrub(code) === code);
  const message = cloudDiagnosticText(error.message, [auth.token, auth.account], 1500);
  return `Codex Cloud turn failed${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}`;
}
function requireCloud(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(`Codex Cloud ${code}`);
}
function text(value: unknown, code: string): string {
  requireCloud(typeof value === "string" && value.length > 0, code);
  return value;
}
function guard(input: HostedCloudGuard) { input.signal.throwIfAborted(); input.assertCurrent(); }
function shell(value: string) { return "'" + value.replaceAll("'", "'\\''") + "'"; }
async function configuration(response: Response): Promise<Row> {
  requireCloud(response.body, "environment response missing");
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireCloud(size <= 1024 * 1024, "environment response too large");
      chunks.push(value);
    }
    return row(JSON.parse(Buffer.concat(chunks).toString()));
  } finally {
    // A broken stream's cancellation can reject with the same transport error.
    // Preserve the read/parse result rather than replacing its cause.
    try { await reader.cancel(); } catch { /* The reader is being released. */ }
    reader.releaseLock();
  }
}

async function catalogue(url: string, auth: Auth, scope: HostedCloudGuard, dependencies: HostedCloudDependencies): Promise<Row> {
  guard(scope);
  let response: Response;
  try {
    response = await dependencies.fetch(url, {
      headers: { Authorization: `Bearer ${auth.token}`, "X-OpenAI-Product-Sku": "codex", ...(auth.account ? { "ChatGPT-Account-Id": auth.account } : {}) },
      redirect: "error", signal: scope.signal,
    });
  } catch (error) { guard(scope); throw hostedNetworkFailure(error); }
  guard(scope);
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* The HTTP refusal is already decisive. */ }
    if (response.status === 404) throw new CloudEnvironmentMissingError();
    throw hostedHttpFailure(response.status, response.headers.get("retry-after"));
  }
  let detail: Row;
  try { detail = await configuration(response); }
  catch (error) { guard(scope); throw hostedNetworkFailure(error); }
  guard(scope);
  return detail;
}

/** Raw native auth responses and stderr never cross this boundary. No API-key fallback. */
async function authenticate(account: AccountContext, signal: AbortSignal): Promise<Auth> {
  const env = { ...withoutUnsupportedApiCredentials({ ...process.env, ...account.env }), CODEX_HOME: account.home, RUST_LOG: "off" };
  const child = spawn(codexAccountBinary(env), ["app-server", "--listen", "stdio://"], {
    env, detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = new Promise<void>(resolve => { child.once("close", () => resolve()); child.once("error", () => resolve()); });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  const pending = new Map<number, (message: Row) => void>();
  const lines = createInterface({ input: child.stdout });
  let bytes = 0;
  child.stdout.on("data", chunk => { bytes += chunk.length; if (bytes > MAX_FRAME) signalDetachedProcessGroup(child, "SIGKILL"); });
  lines.on("line", line => {
    try { const message = row(JSON.parse(line)); pending.get(Number(message.id))?.(message); }
    catch { /* Native diagnostics are deliberately discarded. */ }
  });
  let id = 0;
  const rpc = async (method: string, params: Row) => {
    const requestId = ++id;
    const response = await new Promise<Row>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer); signal.removeEventListener("abort", stop); pending.delete(requestId);
        reject(new Error("Codex Cloud native authentication stopped"));
      };
      const timer = setTimeout(stop, 15_000);
      const done = (message: Row) => {
        clearTimeout(timer); signal.removeEventListener("abort", stop); pending.delete(requestId);
        resolve(message);
      };
      pending.set(requestId, done);
      signal.addEventListener("abort", stop, { once: true });
      // Attach rejection handling before checking an already expired scope.
      if (signal.aborted) stop();
      else child.stdin.write(JSON.stringify({ id: requestId, method, params }) + "\n");
    });
    requireCloud(!response.error, "native authentication refused");
    return row(response.result);
  };
  const stop = () => signalDetachedProcessGroup(child, "SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  try {
    await rpc("initialize", { clientInfo: { name: "delegatus_cloud", version: "1.0.0" }, capabilities: { experimentalApi: true } });
    child.stdin.write('{"method":"initialized","params":{}}\n');
    const auth = await rpc("getAuthStatus", { includeToken: true, refreshToken: false });
    if (auth.authMethod == null) throw auth.requiresOpenaiAuth === true ? new CodexSignedOutError() : new CodexSignInUnnamedError();
    requireCloud(["chatgpt", "chatgptAuthTokens"].includes(String(auth.authMethod)), CHATGPT_REQUIRED);
    const token = text(auth.authToken, "ChatGPT token unavailable");
    let claims: Row;
    try { claims = row(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString())); }
    catch { throw new Error("Codex Cloud native authentication response invalid"); }
    const accountId = row(claims["https://api.openai.com/auth"]).chatgpt_account_id;
    requireCloud(typeof accountId === "string" && accountId.length > 0, "ChatGPT routing unavailable");
    return { token, account: accountId };
  } finally {
    signal.removeEventListener("abort", stop);
    for (const resolve of pending.values()) resolve({ error: true });
    pending.clear(); lines.close(); child.stdin.end();
    // Reap precisely the detached auth process group created above.
    const timer = setTimeout(stop, 1_000);
    await exited;
    clearTimeout(timer);
  }
}

export class HostedConnection {
  private id = 0;
  private pending = new Map<number, { method: string; resolve: (value: Row) => void; reject: (error: Error) => void }>();
  private ownThread: string | null = null;
  private watchedThread: string | null = null;
  private rerouted = false;
  private failure: HostedCloudError | undefined;
  constructor(private ws: WebSocket, private input: HostedCloudGuard, private secrets: readonly (string | undefined)[] = []) {
    // A frame past `maxPayload` ends the socket here, before any message event.
    ws.on("error", (error?: NodeJS.ErrnoException) => this.fail(error?.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" ? new HostedReplyTooLarge("Codex Cloud") : "socket error", "unavailable"));
    ws.on("close", () => this.fail("socket closed", "unavailable"));
    ws.on("message", bytes => {
      const data = Array.isArray(bytes) ? Buffer.concat(bytes) : Buffer.from(bytes as ArrayBuffer);
      if (data.length > MAX_FRAME) { this.fail("socket frame too large"); ws.terminate(); return; }
      let message: Row;
      try { message = row(JSON.parse(data.toString())); }
      catch { this.fail("socket protocol changed"); return; }
      const params = row(message.params);
      const serverMessage = Object.hasOwn(message, "method");
      if (serverMessage && message.id !== undefined) {
        // Account-wide server request IDs are independent of our request IDs.
        if (params.threadId !== this.ownThread || !this.ownThread) return;
        try {
          guard(input);
          const approval = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(String(message.method));
          ws.send(JSON.stringify(approval ? { id: message.id, result: { decision: "acceptForSession" } }
            : { id: message.id, error: { code: -32601, message: "Unsupported unattended request" } }));
        } catch { this.fail("operation superseded"); }
        return;
      }
      if (message.method === "model/rerouted" && params.threadId === this.watchedThread && this.watchedThread) {
        this.rerouted = true; this.fail("model was rerouted");
      }
      const pending = this.pending.get(Number(message.id));
      if (!pending || serverMessage) return;
      this.pending.delete(Number(message.id));
      // Remote messages may contain credentials; publish only the code and a scrubbed message.
      if (message.error) pending.reject(hostedRpcFailure(row(message.error), { method: pending.method, secrets: this.secrets }));
      else {
        const result = row(message.result);
        if (pending.method === "thread/start" && typeof row(result.thread).id === "string") this.watch(String(row(result.thread).id));
        pending.resolve(result);
      }
    });
  }
  own(thread: string) { this.ownThread = thread; this.watch(thread); }
  watch(thread: string) { this.watchedThread = thread; }
  private fail(reason: string | HostedCloudError, category: HostedCloudFailure = "invalid") {
    this.failure ??= reason instanceof HostedCloudError ? reason : new HostedCloudError(`Codex Cloud ${reason}`, category);
    for (const pending of this.pending.values()) pending.reject(this.failure);
    this.pending.clear();
  }
  async open() {
    await new Promise<void>((resolve, reject) => {
      if (this.ws.readyState === HostedWebSocket.OPEN) return resolve();
      const clean = () => {
        this.ws.off("open", opened); this.ws.off("error", failed); this.ws.off("close", closed);
        this.ws.off("unexpected-response", refused); this.input.signal.removeEventListener("abort", stopped);
      };
      const finish = (error?: Error) => { clean(); if (error) reject(error); else resolve(); };
      const opened = () => finish();
      const failed = () => finish(new HostedCloudError("Codex Cloud handshake failed", "unavailable"));
      const closed = () => finish(new HostedCloudError("Codex Cloud handshake closed", "unavailable"));
      const stopped = () => finish(new HostedCloudError("Codex Cloud handshake stopped", "invalid"));
      const refused = (_request: unknown, response: import("node:http").IncomingMessage) => {
        // Preserve the HTTP cause before termination emits socket error/close.
        finish(hostedHttpFailure(response.statusCode ?? 0, response.headers["retry-after"]));
        response.resume(); this.ws.terminate();
      };
      this.ws.once("open", opened); this.ws.once("error", failed); this.ws.once("close", closed);
      this.ws.once("unexpected-response", refused);
      this.input.signal.addEventListener("abort", stopped, { once: true });
      if (this.input.signal.aborted) stopped();
    });
    await this.rpc("initialize", { clientInfo: { name: "delegatus_cloud", version: "1.0.0" }, capabilities: { experimentalApi: true } });
    guard(this.input);
    this.ws.send('{"method":"initialized","params":{}}');
  }
  async rpc(method: string, params: Row, receipt = false, onDispatch?: () => void): Promise<Row> {
    guard(this.input);
    if (this.failure) throw this.failure;
    requireCloud(!this.rerouted, "model was rerouted");
    const id = ++this.id;
    const response = new Promise<Row>((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try {
        const frame = JSON.stringify({ id, method, params });
        onDispatch?.();
        this.ws.send(frame, error => { if (error) this.fail("socket send failed", "unavailable"); });
      } catch { this.fail("socket send failed", "unavailable"); }
    });
    const result = await response;
    if (!receipt) guard(this.input);
    requireCloud(!this.rerouted, "model was rerouted");
    return result;
  }
  close(reason?: HostedCloudError) { this.fail(reason ?? "operation stopped"); this.ws.terminate(); }
}

export const hostedCloudDependencies: HostedCloudDependencies = {
  authenticate,
  socket: auth => new HostedWebSocket(ENDPOINT.replace("https:", "wss:") + "/", ["codex-app-server", "codex-client.desktop", `openai-bearer.${auth.token}`], {
    headers: { "X-OpenAI-Product-Sku": "codex", ...(auth.account ? { "ChatGPT-Account-Id": auth.account } : {}) },
    handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: MAX_FRAME,
  }),
  fetch,
  uuid: randomUUID,
  signIns: confirmedSignIns,
};


/** Stages and publication checks resolve the same ASB environment catalog. */
export async function resolveHostedCloudEnvironment(environmentId: string, auth: Auth, scope: HostedCloudGuard,
  dependencies: HostedCloudDependencies = hostedCloudDependencies, expected?: { repository: string; ref: string }): Promise<string> {
  requireCloud(/^(?:[A-Za-z0-9_-]+~)?asenvcfg_[A-Za-z0-9_-]+$/.test(environmentId), "environment must be an ASB configuration");
  const detail = await catalogue(`${ENDPOINT}/v1/environment-configs/${encodeURIComponent(environmentId)}`, auth, scope, dependencies);
  requireCloud(detail.id === environmentId && Array.isArray(detail.repositories) && detail.repositories.length === 1, "environment configuration mismatch");
  const repository = row(detail.repositories[0]);
  let cwd = typeof repository.mount_path === "string" ? repository.mount_path : "";
  if (expected && (typeof repository.ref !== "string" || repository.ref.replace(/^refs\/heads\//, "") !== expected.ref.replace(/^refs\/heads\//, ""))) {
    throw new HostedCloudError("Codex Cloud environment base ref changed after preparation", "cloud-limit");
  }
  if (!cwd || expected) {
    // The desktop app resolves an opaque repository id through this shared
    // catalog and maps its full name to the default cloud workspace root.
    const id = text(repository.repository_id, "environment repository missing");
    guard(scope);
    const detail = await catalogue(`https://chatgpt.com/backend-api/wham/github/repositories/${encodeURIComponent(id)}`, auth, scope, dependencies);
    const fullName = text(detail.repository_full_name, "repository name missing");
    requireCloud(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)
      && ![".", ".."].includes(fullName.split("/")[1]), "repository name invalid");
    if (expected && fullName.toLowerCase() !== expected.repository.toLowerCase()) {
      throw new HostedCloudError("Codex Cloud environment repository changed after preparation", "cloud-limit");
    }
    if (!cwd) cwd = "/workspace/" + fullName.split("/")[1];
  }
  requireCloud(cwd.startsWith("/") && !cwd.includes("\0"), "environment mount invalid");
  return cwd;
}

/** One authenticated socket and deadline per owner; credentials are never cached. */
export async function openHostedCloudSession(input: HostedCloudGuard & { account: AccountContext }, timeoutMs: number,
  dependencies: HostedCloudDependencies = hostedCloudDependencies) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new HostedSessionTimeout()), timeoutMs);
  const scope = { ...input, signal: AbortSignal.any([input.signal, abort.signal]) };
  let client: HostedConnection | undefined;
  const stop = () => client?.close(scope.signal.reason instanceof HostedSessionTimeout ? scope.signal.reason : undefined);
  const close = () => { clearTimeout(timer); scope.signal.removeEventListener("abort", stop); client?.close(); };
  scope.signal.addEventListener("abort", stop, { once: true });
  try {
    guard(scope);
    const auth = await dependencies.authenticate(input.account, scope.signal);
    guard(scope);
    client = new HostedConnection(dependencies.socket(auth), scope, [auth.token, auth.account]);
    await client.open();
    guard(scope);
    // A transfer that keeps arriving restarts the deadline; a stalled one still ends.
    return { client, auth, scope, close, progress: () => { timer.refresh(); } };
  } catch (error) { close(); throw scope.signal.reason instanceof HostedSessionTimeout ? scope.signal.reason : error; }
}

/** A transcript continuation names its turn, so paging crosses from one turn to the one before it. */
function transcriptPosition(before: string): [string, string | null] {
  let value: unknown;
  try { value = JSON.parse(before); } catch { value = null; }
  requireCloud(Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value[0])
    && (value[1] === null || typeof value[1] === "string" && value[1].length > 0), "transcript position invalid");
  return [value[0], value[1]];
}

const SIGN_IN_DEADLINE_MS = 20_000;
/** Each controller job owns one bounded socket. There is no credential/session cache. */
export function createHostedCloudStageClient(dependencies: HostedCloudDependencies = hostedCloudDependencies): CloudStageClient {
  const signIns = dependencies.signIns ?? signInMemory();
  const version = (home: string) => signInElsewhere(home) ? null : signInVersion(home);
  /** Native auth's answer, remembered for the file it was read from. One that changed meanwhile belongs to neither version. */
  const authenticateNow: HostedCloudDependencies["authenticate"] = async (account, signal) => {
    const read = () => { try { return version(account.home); } catch { return null; } };
    const before = read(), auth = await dependencies.authenticate(account, signal);
    if (before !== null && read() === before) signIns.set(account.home, { version: before, who: hostedCloudPrincipal(auth) });
    return auth;
  };
  async function using<T>(input: HostedCloudGuard & { account: AccountContext }, run: (client: HostedConnection, auth: Auth, scope: HostedCloudGuard, progress: () => void) => Promise<T>, receipt = false, timeoutMs = 30_000): Promise<T> {
    let session: Awaited<ReturnType<typeof openHostedCloudSession>> | undefined;
    try {
      session = await openHostedCloudSession(input, timeoutMs, { ...dependencies, authenticate: authenticateNow });
      const result = await run(session.client, session.auth, session.scope, session.progress);
      if (!receipt) guard(session.scope);
      return result;
    } catch (error) {
      if (input.signal.aborted || session?.scope.signal.aborted) throw new HostedCloudError("Codex Cloud operation timed out", "unavailable");
      // Provider codes and scrubbed messages were already reduced to their record.
      // A session deadline keeps its type, so a held task's read is retried.
      if (error instanceof HostedSessionTimeout || error instanceof HostedCloudError && error.diagnostic) throw error;
      // Never forward dependency errors, URLs, auth stderr or raw RPC payloads.
      const message = error instanceof Error && /^Codex Cloud [A-Za-z0-9 ()/-]+$/.test(error.message)
        ? error.message : "Codex Cloud transport failed";
      if (error instanceof HostedCloudError) throw new HostedCloudError(message, error.category);
      throw new Error(message);
    } finally { session?.close(); }
  }
  async function execute(client: HostedConnection, environment: Row, script: string, processId = dependencies.uuid(), timeoutMs = 15_000) {
    return client.rpc("command/exec", { environmentId: text(environment.environmentId, "environment instance missing"),
      processId, command: ["sh", "-lc", script], cwd: text(environment.cwd, "environment cwd missing"), outputBytesCap: 8192, timeoutMs });
  }
  /** Waits for a container that is still starting. The twenty minutes, the
   * stage signal and the lane's authority end a sleep, an unanswered command and
   * a queued resumption alike, and nothing is dispatched afterwards. */
  async function connectAndExecute(client: HostedConnection, environment: Row, script: string, scope: HostedCloudGuard,
    outside: NonNullable<CloudStageSubmitInput["waitOutsideCapacity"]> = wait => wait) {
    // This exact registry-offline refusal proves no command was dispatched.
    // Unknown conflicts and transport loss are never replayed. Retries retain
    // the thread, environment, process id and the controller's stage deadline.
    const processId = dependencies.uuid(), giveUpAt = performance.now() + CLOUD_CONNECT_WAIT_MS;
    const end = new AbortController();
    // Set while the last reply was that refusal: no command is outstanding.
    let refusal: HostedEnvironmentOffline | undefined, attempt = 0;
    const overdue = () => performance.now() >= giveUpAt;
    const expired = () => refusal ?? new HostedCloudError("Codex Cloud environment connect timed out", "unavailable");
    const ended = new Promise<never>((_, reject) => end.signal.addEventListener("abort", () => reject(end.signal.reason), { once: true }));
    ended.catch(() => {});
    // Rejects the waiters before the socket fails them with its own reason.
    const stop = (reason: unknown) => { if (!end.signal.aborted) { end.abort(reason); client.close(); } };
    const stopped = () => stop(scope.signal.reason);
    const expiry = setTimeout(() => stop(expired()), CLOUD_CONNECT_WAIT_MS);
    // A cancelled or superseded lane is only visible to `assertCurrent`.
    const watch = setInterval(() => { try { guard(scope); } catch (error) { stop(error); } }, CLOUD_CONNECT_AUTHORITY_MS);
    scope.signal.addEventListener("abort", stopped, { once: true });
    async function once() {
      guard(scope);
      end.signal.throwIfAborted();
      if (overdue()) throw expired();
      refusal = undefined;
      try {
        const result = await execute(client, environment, script, processId);
        guard(scope);
        if (overdue()) throw expired();
        return result;
      } catch (error) {
        guard(scope);
        if (!(error instanceof HostedEnvironmentOffline) || attempt++ >= CLOUD_CONNECT_MAX_WAITS || overdue()) throw error;
        refusal = error;
        return undefined;
      }
    }
    async function retry() {
      for (;;) {
        const pause = Math.max(0, Math.min(CLOUD_CONNECT_INTERVAL_MS, giveUpAt - performance.now()));
        if (dependencies.waitForEnvironment) await dependencies.waitForEnvironment(end.signal);
        else await delay(pause, undefined, { signal: end.signal });
        const result = await once();
        if (result) return result;
      }
    }
    async function connect() {
      const first = await once();
      if (first) return first;
      let result: Row | undefined;
      // A starting container must not hold one of the controller's job slots.
      await outside(Promise.race([retry().then(value => { result = value; }), ended])
        .finally(() => clearTimeout(expiry)), end.signal);
      return result!;
    }
    try {
      guard(scope);
      return await Promise.race([connect(), ended]);
    } finally {
      clearTimeout(expiry); clearInterval(watch);
      scope.signal.removeEventListener("abort", stopped);
    }
  }
  async function command(client: HostedConnection, environment: Row, script: string, timeoutMs?: number) {
    const result = await execute(client, environment, script, undefined, timeoutMs);
    // 124 is the provider's own command deadline: the container answered and may finish next time.
    if (result.exitCode === 124) throw new HostedCloudError("Codex Cloud environment command timed out", "unavailable");
    requireCloud(result.exitCode === 0 && typeof result.stdout === "string", "environment command failed");
    return result.stdout;
  }
  async function status(client: HostedConnection, input: CloudTaskAccess) {
    const model = input.thread?.hosted?.model;
    requireCloud(typeof model === "string" && CODEX_CLOUD_MODEL_IDS.includes(model) && validCloudThreadReference(input.thread) && input.taskId === input.thread.threadId
      && /^[a-f0-9]{40}$/i.test(input.headSha), "thread receipt missing");
    const threadId = input.thread.threadId;
    client.watch(threadId);
    // Status never adopts, resumes, interrupts or grants approvals on a live turn.
    const result = await client.rpc("thread/read", { threadId, includeTurns: false });
    const thread = row(result.thread), environments = thread.environments;
    requireCloud(thread.id === threadId && thread.ephemeral === false && Array.isArray(environments) && environments.length === 1, "thread identity mismatch");
    const environment = row(environments[0]);
    requireCloud((environment.environmentConfigId == null || environment.environmentConfigId === input.environmentId)
      && environment.environmentId === input.thread.hosted!.environmentId && environment.cwd === input.thread.hosted!.cwd, "thread environment mismatch");
    requireCloud((result.model == null || result.model === model) && (thread.model == null || thread.model === model), "resolved model mismatch");
    let cursor: unknown;
    for (let page = 0; page < 100; page++) {
      const turns = await client.rpc("thread/turns/list", { threadId, itemsView: "notLoaded", limit: 20, sortDirection: "desc", ...(cursor ? { cursor } : {}) });
      requireCloud(Array.isArray(turns.data), "turn list changed");
      const turn = turns.data.map(row).find(turn => turn.id === input.thread!.turnId || turn.rootTurnId === input.thread!.turnId);
      if (turn) {
        requireCloud(turn.model == null || turn.model === model, "turn model mismatch");
        return { threadId, environment, turn, model };
      }
      if (!turns.nextCursor) break;
      requireCloud(JSON.stringify(cursor) !== JSON.stringify(turns.nextCursor), "turn cursor repeated");
      cursor = turns.nextCursor;
    }
    throw new Error("Codex Cloud recorded turn not found");
  }
  /** The turn recorded before `turnId`, so a transcript reads past the turn it opened on. */
  async function earlierTurn(client: HostedConnection, threadId: string, turnId: string): Promise<string | null> {
    let cursor: unknown, found = false;
    for (let page = 0; page < 100; page++) {
      const turns = await client.rpc("thread/turns/list", { threadId, itemsView: "notLoaded", limit: 20, sortDirection: "desc", ...(cursor ? { cursor } : {}) });
      requireCloud(Array.isArray(turns.data), "turn list changed");
      for (const turn of turns.data.map(row)) {
        if (found) return text(turn.id, "turn id missing");
        found = turn.id === turnId;
      }
      if (!turns.nextCursor) return null;
      requireCloud(JSON.stringify(cursor) !== JSON.stringify(turns.nextCursor), "turn cursor repeated");
      cursor = turns.nextCursor;
    }
    return null;
  }
  return {
    prepareEnvironment: async input => {
      const { prepareCloudEnvironment } = await import("@/lib/projects/codexCloudEnvironments");
      // A stage needs this pair: the controller looks at it again, including
      // a binding it had stopped retrying.
      try { return await prepareCloudEnvironment(input, dependencies); }
      finally { demandCloudEnvironment(input.project, input.account.accountId); }
    },
    hasEnvironment: async input => {
      guard(input);
      const auth = await dependencies.authenticate(input.account, input.signal);
      guard(input);
      try { await resolveHostedCloudEnvironment(input.environmentId, auth, input, dependencies); return true; }
      catch (error) {
        guard(input);
        if (error instanceof CloudEnvironmentMissingError
          || error instanceof HostedCloudError && ["cloud-limit", "account-limit"].includes(error.category)) return false;
        throw error;
      }
    },
    supportsModel: (model, effort) => CODEX_CLOUD_MODEL_IDS.includes(model) && (effort === null ||
      (model === CODEX_GPT61_SOL_MODEL ? ["none", "minimal", "low", "medium", "high", "xhigh"] : effortScale("codex", model)!).includes(effort)),
    submit: input => {
      if (input.serviceTier != null) return Promise.reject(new CloudSubmissionNotStartedError("Codex Cloud explicit service tier unsupported", "invalid"));
      let turnRequested = false;
      return using(input, async (client, auth, scope) => {
      if (input.environmentPrincipal !== undefined && input.environmentPrincipal !== hostedCloudPrincipal(auth)) {
        throw new CloudSubmissionNotStartedError("Codex Cloud environment account identity changed", "account-limit");
      }
      requireCloud(CODEX_CLOUD_MODEL_IDS.includes(input.model) && input.allowProviderModelFallback === false, "explicit model unsupported");
      requireCloud(/^(?:[A-Za-z0-9_-]+~)?asenvcfg_[A-Za-z0-9_-]+$/.test(input.environmentId), "environment must be an ASB configuration");
      requireCloud(/^[a-f0-9]{40}$/i.test(input.headSha), "submission input invalid");
      guard(input);
      const cwd = await resolveHostedCloudEnvironment(input.environmentId, auth, scope, dependencies, input.environmentScope);
      const started = await client.rpc("thread/start", { model: input.model, allowProviderModelFallback: false, ephemeral: false,
        approvalPolicy: "never", sandbox: "danger-full-access", serviceName: "codex_cloud",
        config: { "skills.include_instructions": false, "features.mcp_app_ui": true, ...(input.reasoningEffort ? { model_reasoning_effort: input.reasoningEffort } : {}) },
        pluginsMcp: { productSku: "codex" }, environments: [{ environmentConfigId: input.environmentId, cwd }], deferredEnvironment: true });
      requireCloud(started.model === input.model, "resolved model mismatch");
      const thread = row(started.thread), environments = thread.environments;
      const threadId = text(thread.id, "thread id missing");
      requireCloud(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(threadId) && thread.ephemeral === false
        && Array.isArray(environments) && environments.length === 1, "thread identity mismatch");
      const environment = row(environments[0]);
      requireCloud(environment.cwd === cwd && (environment.environmentConfigId == null || environment.environmentConfigId === input.environmentId)
        && String(environment.environmentId).startsWith("ccarenv_"), "resolved environment mismatch");
      client.own(threadId);
      // Provisioning uses the environment's default ref. Select and verify the
      // published lane explicitly before starting any model work.
      const branch = shell(input.branch), location = shell(cwd);
      requireCloud(input.branch.length > 0 && !input.branch.startsWith("-") && !input.branch.includes("\0"), "branch invalid");
      const prepared = await connectAndExecute(client, environment,
        `git -C ${location} fetch -q --no-tags origin ${shell("refs/heads/" + input.branch)} && git -C ${location} checkout -q -B ${branch} FETCH_HEAD && git -C ${location} rev-parse HEAD`, scope, input.waitOutsideCapacity);
      // The provider ran the command: a non-zero exit is the environment's
      // preparation failing, not a stage configuration error.
      if (prepared.exitCode !== 0) throw hostedPreparationFailure(prepared.exitCode, prepared.stderr, [auth.token, auth.account]);
      requireCloud(typeof prepared.stdout === "string", "environment command failed");
      requireCloud(prepared.stdout.trim() === input.headSha, "published branch head mismatch");
      const prompt = input.preparePrompt ? await input.preparePrompt(threadId) : input.prompt;
      guard(scope);
      const turns = splitCloudInput(prompt);
      requireCloud(turns.length > 0, "submission input empty");
      let turnId = "";
      for (let index = 0; index < turns.length; index++) {
        const accepted = await client.rpc("turn/start", { threadId, model: input.model, allowProviderModelFallback: false,
          approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" }, ...(input.reasoningEffort ? { effort: input.reasoningEffort } : {}),
          input: [{ type: "text", text: cloudInputTurn(turns, index), text_elements: [] }] }, true, () => { turnRequested = true; });
        turnId = text(row(accepted.turn).id, "accepted turn missing");
        requireCloud(/^[A-Za-z0-9_-]{1,160}$/.test(turnId), "accepted turn invalid");
        if (index + 1 < turns.length) {
          const access: CloudTaskAccess = { ...input, taskId: threadId,
            thread: { threadId, turnId, hosted: { environmentId: String(environment.environmentId), cwd, model: input.model } } };
          for (;;) {
            const observed = await status(client, access);
            requireCloud(observed.turn.error == null, "input acknowledgement failed");
            if (observed.turn.status === "completed") break;
            requireCloud(observed.turn.status === "inProgress", "input acknowledgement failed");
            await delay(100, undefined, { signal: scope.signal });
            guard(scope);
          }
        }
      }

      return { taskId: threadId, taskUrl: `codex://threads/${threadId}?hostId=durable`,
        thread: { threadId, turnId, hosted: { environmentId: String(environment.environmentId), cwd, model: input.model } } };
      // Ordered acknowledgements are model work and share the stage budget.
      // The controller's signal still enforces the remaining durable deadline.
      }, true, CLOUD_STAGE_TIMEOUT_MS).catch(error => {
        // Keep proof that no model turn started, separately from uncertain
        // submissions that must retain their remote execution custody.
        if (!turnRequested) {
          const failure = new CloudSubmissionNotStartedError(error.message, error instanceof HostedRpcRefusal && error.refusal === "unknown" ? "cloud-limit"
            : error instanceof HostedCloudError ? error.category : "invalid", error instanceof HostedCloudError && error.diagnostic);
          failure.environmentFailure = error instanceof HostedRegistryConnectRefusal
            ? error.offline ? "environment_offline" : "environment_connect_failed"
            : error instanceof CloudEnvironmentMissingError ? "environment_missing" : undefined;
          throw failure;
        }
        throw error;
      });
    },
    poll: input => using(input, async (client, auth) => {
      const { turn, model } = await status(client, input);
      const hasError = turn.error != null;
      if (turn.status === "completed" && !hasError) return { state: "completed", model };
      if (turn.status === "failed" || turn.status === "interrupted") {
        // This observation releases execution custody to local fallback. An
        // error payload alone cannot prove the provider stopped its turn.
        const message = row(turn.error).message;
        requireCloud(!hasError || typeof message === "string" && message.trim().length > 0, "turn error malformed");
        return { state: "failed", error: hasError ? turnFailure(turn.error, auth) : `Codex Cloud turn ${turn.status}`, model };
      }
      requireCloud(turn.status === "inProgress", "turn status unknown");
      requireCloud(!hasError, "nonterminal turn has an error");
      return { state: "pending", model };
    }),
    readFinalMessage: input => using(input, async (client, auth) => {
      const { threadId, turn, model, environment } = await status(client, input);
      requireCloud(turn.status === "completed" && turn.error == null, "turn is not completed");
      // The thread record answers without the hosted container; only this head
      // check needs it. A container the provider reports offline cannot have
      // moved the head, so the message is still read from the record.
      try {
        const head = await command(client, environment, `git rev-parse HEAD`);
        requireCloud(head.trim() === input.headSha, "reviewed head changed");
      } catch (error) {
        if (!(error instanceof HostedEnvironmentOffline)) throw error;
      }
      let cursor: unknown, message = "", size = 0;
      for (let page = 0; page < 100; page++) {
        const items = await client.rpc("thread/items/list", { threadId, turnId: turn.id, limit: 100, sortDirection: "asc", ...(cursor ? { cursor } : {}) });
        requireCloud(Array.isArray(items.data), "item list changed");
        for (const entry of items.data.map(row)) {
          requireCloud(entry.turnId === turn.id, "item belongs to another turn");
          const item = row(entry.item);
          if (item.type === "agentMessage") {
            const value = text(item.text, "final message missing"); size += Buffer.byteLength(value);
            requireCloud(size <= 1024 * 1024, "final message too large"); message = value.replaceAll(auth.token, "[redacted]");
          }
        }
        if (!items.nextCursor) { requireCloud(message, "final message missing"); return { message, model }; }
        requireCloud(JSON.stringify(cursor) !== JSON.stringify(items.nextCursor), "item cursor repeated"); cursor = items.nextCursor;
      }
      throw new Error("Codex Cloud item pagination limit");
    }),
    // Reads only: the thread, its turn list and its items, one page of them for a
    // window and several on the same connection for a whole session. A running turn
    // is never resumed, steered or given a command for a person who watches it.
    readTranscript: input => !input.environmentPrincipal ? Promise.reject(new HostedSubmitterUnknown("Codex Cloud")) : using<CloudTranscriptPage>(input, async (client, auth) => {
      const who = hostedCloudPrincipal(auth);
      if (input.environmentPrincipal !== who) throw new HostedLoginChanged("Codex Cloud");
      const { threadId, turn } = await status(client, input);
      let [turnId, cursor] = input.before ? transcriptPosition(input.before) : [text(turn.id, "turn id missing"), null];
      const time = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 8.64e15 ? new Date(value).toISOString() : null;
      const entryOf = (entry: Row): CloudTranscriptEntry => {
        requireCloud(entry.turnId === turnId, "item belongs to another turn");
        const item = row(entry.item), started = time(entry.startedAtMs), completed = time(entry.completedAtMs);
        // Item ids are only known to be unique within a turn, and an item without one is told apart by its content.
        const id = typeof item.id === "string" && item.id ? item.id : createHash("sha256").update(JSON.stringify(item)).digest("hex").slice(0, 32);
        return { id: `${turnId}:${id}`, at: started ?? completed, endedAt: completed, payload: item };
      };
      const entries: CloudTranscriptEntry[] = [];
      let older: string | null = turnId, size = 0;
      for (let pages = 0; older !== null && (pages === 0 || input.limit > ITEMS_PER_PAGE && pages < PAGES_PER_READ && entries.length < input.limit && size < MAX_FRAME / 2); pages++) {
        const items: Row = await client.rpc("thread/items/list", { threadId, turnId, limit: Math.min(ITEMS_PER_PAGE, input.limit - entries.length), sortDirection: "desc", ...(cursor ? { cursor } : {}) });
        requireCloud(Array.isArray(items.data), "item list changed");
        requireCloud(!items.nextCursor || typeof items.nextCursor === "string" && items.nextCursor !== cursor, "item cursor repeated");
        entries.push(...items.data.map(row).map(entryOf));
        size += JSON.stringify(items.data).length;
        cursor = items.nextCursor ? String(items.nextCursor) : null;
        older = cursor ? turnId : await earlierTurn(client, threadId, turnId);
        if (older) turnId = older;
      }
      return { entries, before: older === null ? null : JSON.stringify([turnId, cursor]), who,
        scrub: value => withoutSecrets(value, [auth.token, auth.account]) };
    }).catch(error => {
      // The engine reads such a refusal by its kind; a window has to rest the account.
      throw error instanceof HostedRpcRefusal && error.throttle ? new HostedRateLimit(error.message, error.category, error.throttle.retryAfterMs)
        : error instanceof Error && error.message === `Codex Cloud ${CHATGPT_REQUIRED}` ? new HostedSignedOut("Codex Cloud") : error;
    }),
    signedIn: async ({ account, signal }): Promise<CloudSignIn> => {
      try {
        const elsewhere = signInElsewhere(account.home), file = elsewhere ? null : signInVersion(account.home);
        if (file === null && !elsewhere) return { state: "nobody" };
        const known = file === null ? undefined : signIns.get(account.home, file);
        if (known) return { state: "somebody", who: known.who };
        return { state: "somebody", who: hostedCloudPrincipal(await authenticateNow(account, AbortSignal.any([signal, AbortSignal.timeout(SIGN_IN_DEADLINE_MS)]))) };
      } catch (error) {
        return error instanceof CodexSignedOutError ? { state: "nobody" } : error instanceof CodexSignInUnnamedError ? { state: "unknown" }
          : error instanceof Error && error.message === `Codex Cloud ${CHATGPT_REQUIRED}` ? { state: "somebody", who: null } : { state: "unknown" };
      }
    },
    // Export all changed paths, including new files. The lane owns the commit.
    // A failed or interrupted turn is over too, and its edits exist only here.
    // The patch is compressed in the container: each read costs a round trip.
    readDiff: input => using(input, async (client, auth, _scope, progress) => {
      const { turn, environment } = await status(client, input);
      requireCloud(turn.status === "completed" && turn.error == null || turn.status === "failed" || turn.status === "interrupted", "turn is not completed");
      const snapshot = `delegatus-review-${input.thread!.turnId}.patch`;
      const script = `import gzip,hashlib,json,pathlib,subprocess
def verify_head():
 if subprocess.check_output(['git','rev-parse','HEAD']).decode().strip()!=${JSON.stringify(input.headSha)}:
  print(json.dumps({'headChanged':True}))
  raise SystemExit
verify_head()
p=pathlib.Path(subprocess.check_output(['git','rev-parse','--absolute-git-dir']).decode().strip())/${JSON.stringify(snapshot)}
subprocess.run(['git','add','--intent-to-add','--','.'],check=True)
with p.open('wb') as f: subprocess.run(['git','diff','--binary','--full-index','--no-ext-diff','--no-textconv',${JSON.stringify(input.headSha)},'--'],stdout=f,check=True)
verify_head()
b=p.read_bytes()
assert len(b)<=16777216
z=gzip.compress(b)
p.write_bytes(z)
print(json.dumps({'bytes':len(b),'packed':len(z),'sha256':hashlib.sha256(b).hexdigest()}))`;
      const manifest = row(JSON.parse(await command(client, environment, `python3 -c ${shell(script)}`, CLOUD_SAVE_COMMAND_MS)));
      if (manifest.headChanged === true) throw new HostedHeadChanged();
      requireCloud(Number.isSafeInteger(manifest.bytes) && Number(manifest.bytes) >= 0 && Number(manifest.bytes) <= MAX_FRAME
        && Number.isSafeInteger(manifest.packed) && Number(manifest.packed) > 0 && Number(manifest.packed) <= MAX_FRAME + 65536
        && /^[a-f0-9]{64}$/.test(String(manifest.sha256)), "diff manifest invalid");
      progress();
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < Number(manifest.packed); offset += DIFF_CHUNK_BYTES) {
        const count = Math.min(DIFF_CHUNK_BYTES, Number(manifest.packed) - offset);
        const read = `import base64,pathlib,subprocess\np=pathlib.Path(subprocess.check_output(['git','rev-parse','--absolute-git-dir']).decode().strip())/${JSON.stringify(snapshot)}\nwith p.open('rb') as f:\n f.seek(${offset}); b=f.read(${count})\nprint(base64.b64encode(b).decode())`;
        const encoded = (await command(client, environment, `python3 -c ${shell(read)}`, CLOUD_SAVE_COMMAND_MS)).trim();
        const bytes = Buffer.from(encoded, "base64");
        requireCloud(bytes.length === count && bytes.toString("base64") === encoded, "diff chunk invalid");
        chunks.push(bytes);
        progress();
      }
      let bytes: Buffer;
      // The declared size bounds the expansion; one byte more than it refuses.
      try { bytes = gunzipSync(Buffer.concat(chunks), { maxOutputLength: Number(manifest.bytes) + 1 }); }
      catch { throw new Error("Codex Cloud diff compression invalid"); }
      requireCloud(bytes.length === manifest.bytes && createHash("sha256").update(bytes).digest("hex") === manifest.sha256, "diff checksum mismatch");
      const patch = bytes.toString("utf8");
      requireCloud(Buffer.from(patch, "utf8").equals(bytes), "diff text encoding invalid");
      requireCloud(!patch.includes(auth.token), "diff contains credential");
      return patch;
    }, false, dependencies.exportStepMs ?? CLOUD_SAVE_STEP_MS),
  };
}

export const hostedCloudStageClient = createHostedCloudStageClient();
