import { parseCodexFeatures, setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { EventEmitter } from "node:events";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { chmodSync, existsSync, mkdtempSync, readFileSync, appendFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { beforeEach, afterEach, expect, spyOn, test } from "bun:test";
import * as io from "node:fs/promises";

import {
  CodexAppServerHost,
  CODEX_DELIVERY_CONFIRMATION_TIMEOUT_MS,
  DEFAULT_INJECT_OBSERVATION_TIMEOUT_MS,
} from "./codexAppServerHost";
import { StructuredInjectError, StructuredSendRefusedError } from "./engineHost";
import type { RuntimeEvent } from "./engineHost";
import type { RuntimeEventStore } from "./eventStore";
import { structuredContent } from "./structuredContent";
import { TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE } from "./telegramConnectorEnv";
import { clearTelegramConnection, saveTelegramSession, writeTelegramConnection } from "@/lib/telegram/sessionStore";
import { RuntimeJournal } from "@/runtime-host/journal";
import { parseRuntimeCommand } from "./commands";
import { StructuredDeliveryQueue } from "./structuredDeliveryQueue";

// Command/control tests use a fake interpreter and its explicit inventory.
let restoreFeatureReader: () => void;
beforeEach(() => {
  restoreFeatureReader = setCodexFeatureReaderForTest(() => parseCodexFeatures(
    "multi_agent stable true\nmulti_agent_v2 stable true\nfuture_worker experimental true",
  ));
});
afterEach(() => restoreFeatureReader());

/* An isolated, short scratch root. Nothing here reads or writes the operator's
   own state: the rollout each test uses is created under it and removed after. */
const roots: string[] = [];
function scratchRoot(): string {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "llv-inj-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

/* An INVENTED thread identity, assembled from parts so no real session id is
   ever written into this public repository. Only its shape matters: the code
   under test treats it as an opaque string. */
const INVENTED_THREAD_ID = ["01a0", "0000"].join("") + "-" + "0000-7000-8000-" + "0".repeat(12);

class MemoryEventStore implements RuntimeEventStore {
  private readonly events = new Map<string, RuntimeEvent[]>();
  load(threadId: string): RuntimeEvent[] { return structuredClone(this.events.get(threadId) ?? []); }
  append(threadId: string, event: RuntimeEvent): void {
    const events = this.events.get(threadId) ?? [];
    events.push(structuredClone(event));
    this.events.set(threadId, events);
  }
}

/**
 * A credential-free Codex 0.154 app-server double.
 *
 * Two things about it are load-bearing and both are copied from the real thing
 * rather than invented:
 *
 * - `thread/inject_items` answers with `{}` and answers it IMMEDIATELY. The
 *   persistence is a separate step the test drives, because that separation is
 *   the defect the honest-receipt requirement exists for: on the active path
 *   the engine can acknowledge while the items are still only pending input.
 * - When it does persist, it writes the raw Responses record shape codex 0.154
 *   actually writes — `{"type":"response_item","payload":{"type":"message",
 *   "role":"user","content":[{"type":"input_text","text":…}]}}` — into a real
 *   rollout file on disk, which is the same file the production scan reads.
 */
class InjectAppServer extends EventEmitter {
  accountInstructions = "";
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 6161;
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  /** Set to a JSON-RPC error code to make injection fail; -32601 is the
      method-not-found that proves this engine lacks the capability. */
  injectErrorCode: number | null = null;
  injectErrorMessage = "boom";
  /** When false, the ack is returned and nothing is written — the active path
      whose flush has not happened yet. */
  persistOnInject = true;
  resumeIdle = false;
  retained: { id: string; clientUserMessageId: string; input: { type: "text"; text: string }[] }[] = [];
  /** When true the request is never answered at all, which is what a lost
      answer looks like: no JSON-RPC error, so nothing proves a refusal. */
  swallowInject = false;
  readonly rolloutPath: string;
  private ordinal = 0;
  private turn = 0;
  private activeTurnId: string | null = null;

  constructor(root: string, readonly threadId = INVENTED_THREAD_ID, readonly protocol = "0.154.0") {
    super();
    this.rolloutPath = join(root, `rollout-${this.threadId}.jsonl`);
    /* A SECOND GENERATION REOPENS THE SAME ROLLOUT, it does not start one.
       Truncating here would erase the very history the restart case is about,
       and would make the dedup check pass for the wrong reason. */
    if (!existsSync(this.rolloutPath)) {
      writeFileSync(this.rolloutPath, `${JSON.stringify({
        timestamp: new Date().toISOString(),
        ordinal: this.ordinal++,
        type: "session_meta",
        payload: { session_id: this.threadId, id: this.threadId, cwd: root },
      })}\n`);
    } else {
      this.ordinal = readFileSync(this.rolloutPath, "utf8").trimEnd().split("\n").length;
    }
    let buffer = "";
    this.stdin.on("data", (chunk) => {
      buffer += String(chunk);
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) this.accept(JSON.parse(line) as Record<string, unknown>);
        newline = buffer.indexOf("\n");
      }
    });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    queueMicrotask(() => this.emit("close", 0, "SIGTERM"));
    return true;
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  /** Start a turn the way the engine does, so the host's turn axis is real. */
  startTurn(): string {
    const turnId = `turn-${++this.turn}`;
    this.activeTurnId = turnId;
    this.notify("turn/started", { threadId: this.threadId, turn: { id: turnId } });
    return turnId;
  }

  /** End the turn the way the engine does, so the host's turn axis moves. */
  endTurn(turnId: string): void {
    this.activeTurnId = null;
    this.notify("turn/ended", { threadId: this.threadId, turn: { id: turnId, status: "completed" } });
  }

  /** The deferred flush: what the active path does at its own pace. */
  flushInjected(): void {
    for (const pending of this.pendingItems.splice(0)) this.writeResponseItem(pending);
  }

  readonly injectedItems: unknown[][] = [];
  private readonly pendingItems: Array<Record<string, unknown>> = [];

  private writeResponseItem(item: Record<string, unknown>): void {
    appendFileSync(this.rolloutPath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      ordinal: this.ordinal++,
      type: "response_item",
      payload: { ...item, id: `msg_${this.ordinal}` },
    })}\n`);
  }

  private accept(message: Record<string, unknown>): void {
    if (typeof message.id !== "number") return;
    const method = message.method;
    if (typeof method !== "string") return;
    const params = (message.params ?? {}) as Record<string, unknown>;
    this.requests.push({ method, params });
    if (method === "initialize") return this.respond(message.id, { userAgent: `codex_cli_rs/${this.protocol} (Linux)` });
    if (method === "account/read") {
      return this.respond(message.id, { account: { type: "chatgpt", planType: "pro" }, requiresOpenaiAuth: false });
    }
    if (method === "model/list") {
      return this.respond(message.id, { data: [{ id: "gpt-6-astra", isDefault: true, inputModalities: ["text"] }] });
    }
    if (method === "modelProvider/capabilities/read") return this.respond(message.id, { webSearch: false, imageGeneration: false });
    if (method === "config/read") return this.respond(message.id, { config: { mcp_servers: {}, developer_instructions: this.accountInstructions } });
    if (method === "mcpServerStatus/list") return this.respond(message.id, { data: [{ name: "viewer", tools: { stage_report: {} } }], nextCursor: null });
    if (method === "thread/start" || method === "thread/resume") {
      if (this.resumeIdle) return this.respond(message.id, { thread: { id: this.threadId, path: this.rolloutPath, status: { type: "idle" }, turns: [] } });
      return this.respond(message.id, { thread: { id: this.threadId, path: this.rolloutPath, turns: [] } });
    }
    if (method === "thread/read") {
      return this.respond(message.id, { thread: { id: this.threadId, path: this.rolloutPath, turns: [] } });
    }
    if (method === "thread/queue/list") return this.respond(message.id, this.resumeIdle
      ? { data: this.retained, nextCursor: null } : { items: [] });
    if (method === "thread/queue/start") {
      const entry = this.retained.shift();
      if (!entry) return this.respondError(message.id, "queue is empty");
      const turn = { id: "resumed-turn", status: "inProgress", items: [] };
      this.notify("turn/started", { threadId: this.threadId, turn });
      return this.respond(message.id, { turn });
    }
    if (method === "thread/turns/list") return this.respond(message.id, { data: [], nextCursor: null });
    if (method === "turn/start") {
      const turn = { id: `turn-${++this.turn}` };
      if (this.resumeIdle) {
        this.notify("turn/started", { threadId: this.threadId, turn });
        this.notify("item/completed", { threadId: this.threadId, turnId: turn.id,
          item: { type: "userMessage", clientId: params.clientUserMessageId, content: params.input } });
      }
      return this.respond(message.id, { turn });
    }
    if (method === "thread/inject_items") {
      if (this.swallowInject) return;
      if (this.injectErrorCode !== null) {
        return this.respondError(message.id, this.injectErrorMessage, this.injectErrorCode);
      }
      const items = Array.isArray(params.items) ? params.items : [];
      this.injectedItems.push(items);
      for (const item of items) {
        const record = item as Record<string, unknown>;
        if (this.persistOnInject) this.writeResponseItem(record);
        else this.pendingItems.push(record);
      }
      /* The real acknowledgement: an empty object, and nothing else. */
      return this.respond(message.id, {});
    }
  }

  private respond(id: number, result: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  private respondError(id: number, message: string, code = -32000): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
  }
}

function startHost(server: InjectAppServer, options: Record<string, unknown> = {}, resume = false) {
  const launch = {
    cwd: "/repo",
    readProtocolVersion: () => server.protocol,
    requestTimeoutMs: 500,
    injectObservationTimeoutMs: 400,
    eventStore: new MemoryEventStore(),
    spawnProcess: (() => server as unknown as ChildProcessWithoutNullStreams),
    pidAlive: () => true,
    processIdentity: () => "6161:owned",
    ...options,
  };
  return resume ? CodexAppServerHost.adopt(server.threadId, launch) : CodexAppServerHost.start(launch);
}

test("start and resume add learned rules after account instructions in the developer channel", async () => {
  clearTelegramConnection();
  for (const resume of [false, true]) for (const cleanMemory of [false, true]) {
    const server = new InjectAppServer(scratchRoot());
    server.accountInstructions = "Keep the account's own developer guidance.";
    const block = "Learned rules for this synthetic fixture.";
    const host = await startHost(server, { developerInstructions: block, cleanMemory, mcpServers: ["viewer", "telegram"] }, resume);
    try {
      const instructions = server.requests.find(request => request.method === (resume ? "thread/resume" : "thread/start"))?.params.developerInstructions;
      if (resume && cleanMemory) expect(instructions).toBeUndefined(); // The existing notice goes to history.
      else expect(instructions).toBe([server.accountInstructions, ...(cleanMemory ? [] : [block]), TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE].join("\n\n"));
    } finally { await host.release(); }
  }
});

function digestOf(text: string): string {
  return structuredContent(text, []).contentDigest;
}

/** Every RPC that would touch the turn. None of them may appear. */
const TURN_MUTATIONS = ["turn/start", "turn/steer", "turn/interrupt"];

const memoryForResume = "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Current fixture practice.";

function writeTurn(server: InjectAppServer, messages: { role: string; text: string }[] = []) {
  const rows = messages.map(({ role, text }) => ({ type: "response_item",
    payload: { type: "message", role, content: [{ type: "input_text", text }] } }));
  appendFileSync(server.rolloutPath, [...rows, { type: "turn_context", payload: {} }].map(row => JSON.stringify(row) + "\n").join(""));
}

// A retained process keeps its native queue across Viewer connections.
// Simulate an acknowledged developer update that never reached the rollout,
// followed by the next connection receiving the very same queue head.
for (const retry of ["manual", "queued", "queued after re-enable", "queued after confirmed withdrawal"]) {
  test.skipIf(process.platform === "win32")(`retained socket verifies withdrawal before ${retry} dispatch`, async () => {
    const queued = retry !== "manual";
    const restore = retry === "queued after confirmed withdrawal";
    const reenable = restore || retry === "queued after re-enable";
    const root = scratchRoot();
    chmodSync(root, 0o700);
    const socket = join(root, "rpc.sock");
    const server = new InjectAppServer(root, INVENTED_THREAD_ID, "0.180.0");
    writeTurn(server, [{ role: "developer", text: memoryForResume }]);
    server.persistOnInject = restore;
    server.resumeIdle = true;
    if (queued && !restore) server.retained.push({ id: "head", clientUserMessageId: "same-client", input: [{ type: "text", text: "continue" }] });
    const listener = Bun.serve({
      unix: socket,
      fetch(request, http) { return http.upgrade(request) ? undefined : new Response(null, { status: 400 }); },
      websocket: {
        open(connection) {
          server.stdout.removeAllListeners("data");
          server.stdout.on("data", chunk => { connection.send(String(chunk).trimEnd()); });
        },
        message(_connection, message) { server.stdin.write(String(message) + "\n"); },
      },
    });
    chmodSync(socket, 0o600);
    const original = process.env.LLV_ROLE_MEMORY;
    process.env.LLV_ROLE_MEMORY = "off";
    const signals: NodeJS.Signals[] = [];
    let receiptReads = 0;
    const adopt = () => startHost(server, {
      priorCodexRules: () => { receiptReads++; return true; },
      cwd: root,
      socketOwner: { endpoint: `codex-unix:${socket}`, process: captureProcessIdentity(process.pid) },
      signalProcess: (_pid: number, signal: NodeJS.Signals) => { signals.push(signal); },
      // Test both a stale option and the ordinary reconnect without a new profile.
      ...(queued ? {} : { developerInstructions: memoryForResume }),
      ...(restore && !process.env.LLV_ROLE_MEMORY ? { roleMemoryBlock: memoryForResume,
        developerInstructions: "Latest standing order.\n\n" + memoryForResume } : {}),
    }, true);
    let host: CodexAppServerHost | undefined;
    const starts = () => server.requests.filter(r => r.method === "turn/start" || r.method === "thread/queue/start");
    try {
      const failure = await adopt().then(open => { host = open; return null; }, error => error);
      if (!queued && host) await host.send({ id: "manual", text: "continue" });
      expect(starts().map(r => r.method)).toEqual([]);
      if (restore) {
        expect(failure).toBeNull();
        expect(readFileSync(server.rolloutPath, "utf8")).toContain("No learned rules are in force");
        await host!.detachForViewerRestart();
        server.retained.push({ id: "head", clientUserMessageId: "same-client", input: [{ type: "text", text: "continue" }] });
      } else {
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).toContain("could not verify removal of previous learned rules");
      }
      expect(server.retained.map(r => r.id)).toEqual(queued ? ["head"] : []);
      expect(signals).toEqual([]);
      server.persistOnInject = true;
      if (reenable) delete process.env.LLV_ROLE_MEMORY;
      host = await adopt();
      if (!queued) await host.send({ id: "manual", text: "continue" });
      expect(starts().map(r => r.method)).toEqual([queued ? "thread/queue/start" : "turn/start"]);
      const methods = server.requests.map(request => request.method);
      expect(receiptReads).toBe(0);
      expect(methods.filter(name => name === "thread/inject_items")).toHaveLength(reenable && !restore ? 1 : 2);
      if (restore) {
        const history = readFileSync(server.rolloutPath, "utf8");
        expect(history.split("Current fixture practice.")).toHaveLength(2);
        expect(history.lastIndexOf("Restore the earlier Delegatus learned rules")).toBeGreaterThan(history.lastIndexOf("No learned rules are in force"));
        expect(history).toContain("Latest standing order.");
        expect(host.roleMemoryUnconfirmed).toBe(true);
      }
      expect(methods.lastIndexOf("thread/inject_items")).toBeLessThan(methods.indexOf(starts()[0].method));
      if (queued) expect(starts()[0].params.queuedSubmissionId).toBe("head");
      expect(server.retained).toHaveLength(0);
      expect(server.requests.some(r => r.method === "thread/queue/add")).toBe(false);
      expect(signals).toEqual([]);
    } finally {
      if (original === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = original;
      host?.setWriterFence(() => false);
      host?.detachAfterStartupCustodyLoss();
      await host?.release();
      listener.stop(true);
    }
  }, 10_000);
}

test("only the latest developer role snapshot proves delivery after adoption", async () => {
  const root = scratchRoot();
  const server = new InjectAppServer(root);
  writeTurn(server, [
    { role: "developer", text: memoryForResume },
    { role: "developer", text: memoryForResume.replace("Current", "Superseded") },
    { role: "user", text: memoryForResume },
  ]);
  server.accountInstructions = "Account guidance stays separate.";
  const options = { developerInstructions: memoryForResume, runtimeInstructions: "Launch details stay separate." };
  const first = await startHost(server, options, true);
  try {
    const writes = server.requests.filter(r => r.method === "thread/inject_items");
    expect(writes).toHaveLength(1);
    const inserted = JSON.stringify(writes[0].params);
    expect(inserted).toContain("Restore the earlier Delegatus learned rules");
    expect(inserted).not.toContain("Current fixture practice.");
    expect(inserted).not.toContain("Account guidance");
    expect(inserted).not.toContain("Launch details");
    expect(first.roleMemoryUnconfirmed).toBe(true);
    expect(server.requests.some(r => TURN_MUTATIONS.includes(r.method))).toBe(false);
  } finally { await first.release(); }
  const next = new InjectAppServer(root);
  const second = await startHost(next, options, true);
  try {
    expect(second.roleMemoryUnconfirmed).toBe(true);
    expect(next.requests.some(r => r.method === "thread/inject_items")).toBe(false);
  } finally { await second.release(); }
});

test.each(["refused", "unflushed"] as const)("required refresh refuses %s updates before queue recovery", async mode => {
  const server = new InjectAppServer(scratchRoot(), INVENTED_THREAD_ID, "0.180.0");
  writeTurn(server);
  server.resumeIdle = true;
  server.retained.push({ id: "head", clientUserMessageId: "same-client", input: [{ type: "text", text: "continue" }] });
  if (mode === "refused") server.injectErrorCode = -32601;
  else server.persistOnInject = false;
  const outcome = await startHost(server, { developerInstructions: memoryForResume }, true)
    .then(async host => { await host.release(); return "opened"; }, error => String(error));
  expect(server.requests.filter(r => r.method === "thread/inject_items")).toHaveLength(1);
  expect(server.requests.filter(r => r.method === "thread/queue/start")).toHaveLength(0);
  expect(server.retained.map(item => item.id)).toEqual(["head"]);
  expect(outcome).toContain("could not verify the required learned rules");
});

test("a withdrawn final block stops admission when the empty directive cannot be verified", async () => {
  const server = new InjectAppServer(scratchRoot());
  writeTurn(server, [{ role: "developer", text: memoryForResume }]);
  server.persistOnInject = false;
  await expect(startHost(server, {}, true)).rejects.toThrow("could not verify removal of previous learned rules");
  const injected = server.requests.filter(r => r.method === "thread/inject_items");
  expect(injected).toHaveLength(1);
  expect(JSON.stringify(injected)).not.toContain("Current fixture practice.");
  expect(server.requests.some(r => TURN_MUTATIONS.includes(r.method))).toBe(false);
});

test("a clean resume never appends role memory and a new thread never gets two copies", async () => {
  for (const clean of [false, true]) {
    const server = new InjectAppServer(scratchRoot());
    if (clean) writeTurn(server);
    const host = await startHost(server, { developerInstructions: memoryForResume, cleanMemory: clean }, clean);
    try {
      expect(server.requests.some(r => r.method === "thread/inject_items" && JSON.stringify(r.params).includes("Current fixture practice."))).toBe(false);
    } finally { await host.release(); }
  }
});

test("a queued seat context policy waits for idle when Codex cannot bind live context", async () => {
  const root = scratchRoot();
  const server = new InjectAppServer(root);
  const host = await startHost(server);
  const turnId = server.startTurn();
  let sends = 0;
  const journal = new RuntimeJournal(join(root, "context.sqlite"), { structuredHosts: true, now: () => 1_000 });
  try {
    expect(await host.health()).toMatchObject({ activeTurnRef: turnId });
    journal.append({ scope: { type: "session", id: "conv-native-context" }, kind: "session-status", payload: {
      conversationId: "conv-native-context", sessionKey: { engine: "codex", sessionId: server.threadId },
      hostKind: "codex-app-server", host: "hosted", turn: "running", activeTurnId: turnId,
      writerClaim: "native-owner", provenance: "structured",
      capabilities: { steer: true, inject: true, nativeQueue: true, structuredAttention: true },
    } });
    const command = parseRuntimeCommand("send", { conversationId: "conv-native-context", operationId: "op-native-context",
      idempotencyKey: "key-native-context", policy: "context-or-queue", text: "worker update for the current turn" });
    journal.executeOperation(command);
    const queue = new StructuredDeliveryQueue({
      effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
      hostClaim: () => "native-owner",
      injectionBinding: () => ({ threadId: server.threadId, accountId: null, writerClaim: "native-owner" }),
    }, () => host);
    await queue.drain();
    expect(journal.operationResult("op-native-context")?.receipt.status).toBe("queued");
    expect(server.injectedItems).toEqual([]);
    expect(server.requests.some(request => request.method === "thread/inject_items")).toBe(false);
    const activeHealth = await host.health();
    host.health = async () => ({ ...activeHealth, status: "idle", activeTurnRef: null });
    host.send = async () => { sends += 1; return { outcome: "turn-started", turnId: "next-turn" }; };
    server.notify("turn/completed", { threadId: server.threadId, turn: { id: turnId, status: "completed" } });
    server.endTurn(turnId);
    await queue.drain();
    const deadline = performance.now() + 2_000;
    while (journal.operationResult("op-native-context")?.receipt.status === "delivering" && performance.now() < deadline) await Bun.sleep(5);
    expect(journal.operationResult("op-native-context")?.receipt.status).toBe("delivered");
    expect(server.injectedItems).toEqual([]);
    expect(server.requests.some(request => request.method === "thread/inject_items")).toBe(false);
    expect(journal.executeOperation(command).replayed).toBe(true);
    await queue.drain();
    expect(sends).toBe(1);
  } finally { await host.release(); journal.close(); }
});

test("injection rechecks caller authority after metadata publication and before the native write", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  let ready!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { ready = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const original = io.open;
  const open = spyOn(io, "open").mockImplementation(async (...args) => {
    const handle = await original(...args);
    if (String(args[0]).endsWith(".tmp")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { ready(); await held; await sync(); };
    }
    return handle;
  });
  let current = true;
  const outcome = host.inject({ operationId: "authority-loss", threadId: server.threadId,
    text: "worker update", contentDigest: digestOf("worker update") }, () => {
    if (!current) throw new StructuredSendRefusedError("seat retired");
  }).catch((error: unknown) => error);
  try {
    await Promise.race([entered, outcome.then(() => { throw new Error("injection ended before metadata publication"); })]);
    current = false;
    release();
    expect(await outcome).toBeInstanceOf(StructuredSendRefusedError);
    expect(server.requests.filter(request => request.method === "thread/inject_items")).toEqual([]);
  } finally {
    release();
    await outcome;
    open.mockRestore();
    await host.release();
  }
});


function blockInjection(server: InjectAppServer, turnId: string) {
  server.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "approval-context", method: "item/commandExecution/requestApproval",
    params: { threadId: server.threadId, turnId, itemId: "approval-item", command: "echo fixture" } })}\n`);
}

async function contextDispatchFixture(active: boolean, kind: "send" | "inject" = "send") {
  const root = scratchRoot();
  const server = new InjectAppServer(root);
  const host = await startHost(server);
  const turnId = active ? server.startTurn() : null;
  expect((await host.health()).activeTurnRef).toBe(turnId);
  const journal = new RuntimeJournal(join(root, "context-race.sqlite"), { structuredHosts: true, now: () => 1_000 });
  journal.append({ scope: { type: "session", id: "conv-context-race" }, kind: "session-status", payload: {
    conversationId: "conv-context-race", sessionKey: { engine: "codex", sessionId: server.threadId },
    hostKind: "codex-app-server", host: "hosted", turn: active ? "running" : "idle", activeTurnId: turnId,
    writerClaim: "context-owner", provenance: "structured",
    capabilities: { steer: true, inject: true, nativeQueue: true, structuredAttention: true },
  } });
  const command = parseRuntimeCommand(kind, { conversationId: "conv-context-race", operationId: "op-context-race",
    idempotencyKey: "key-context-race", text: "worker update at the native boundary",
    ...(kind === "send" ? { policy: "context-or-queue" } : {}) });
  journal.executeOperation(command);
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    transition: async (id, status, details, options) => { journal.transitionOperation(id, status, details, options); },
    hostClaim: () => "context-owner",
    injectionBinding: () => ({ threadId: server.threadId, accountId: null, writerClaim: "context-owner" }),
  }, () => host);
  const receipt = () => journal.operationResult("op-context-race")!.receipt;
  const observe = async () => {
    const deadline = performance.now() + 2_000;
    while (receipt().status === "delivering" && performance.now() < deadline) await Bun.sleep(5);
    return receipt();
  };
  const resolveAttention = async () => {
    server.notify("serverRequest/resolved", { threadId: server.threadId, requestId: "approval-context" });
    expect((await host.health()).status).toBe("active");
  };
  return { server, host, journal, command, turnId, queue, receipt, observe, resolveAttention,
    close: async () => { await host.release(); journal.close(); } };
}

test("explicit live injection refuses before any native write", async () => {
  const r = await contextDispatchFixture(true, "inject");
  try {
    await r.queue.drain();
    expect(r.receipt()).toMatchObject({ status: "failed", reason: "live-context-placement-unavailable" });
    expect(r.server.injectedItems).toEqual([]);
    expect(r.server.requests.filter(request => request.method === "thread/inject_items")).toEqual([]);
  } finally { await r.close(); }
});

test("context-or-queue waits for idle and makes one send without injection retries", async () => {
  const r = await contextDispatchFixture(true);
  let sends = 0;
  try {
    await r.queue.drain();
    expect(r.receipt().status).toBe("queued");
    expect(r.server.injectedItems).toEqual([]);
    expect(r.server.requests.filter(request => request.method === "thread/inject_items")).toEqual([]);
    const activeHealth = await r.host.health();
    r.host.health = async () => ({ ...activeHealth, status: "idle", activeTurnRef: null });
    r.host.send = async () => { sends += 1; return { outcome: "turn-started", turnId: "next-turn" }; };
    r.server.notify("turn/completed", { threadId: r.server.threadId, turn: { id: r.turnId, status: "completed" } });
    r.server.endTurn(r.turnId!);
    await r.queue.drain();
    expect(await r.observe()).toMatchObject({ status: "delivered" });
    expect(r.server.injectedItems).toEqual([]);
    expect(r.server.requests.filter(request => request.method === "thread/inject_items")).toEqual([]);
    expect(sends).toBe(1);
    expect(r.journal.executeOperation(r.command).replayed).toBe(true);
    await r.queue.drain();
    expect(sends).toBe(1);
  } finally { await r.close(); }
});

test("explicit live injection preserves attention refusal after canonical lookup", async () => {
  const r = await contextDispatchFixture(true);
  const request = { operationId: "op-lookup-attention", threadId: r.server.threadId,
    text: "worker update", contentDigest: digestOf("worker update") };
  try {
    // The synchronous lookup has returned, and inject is suspended at its await.
    const pending = r.host.inject(request).catch((error: unknown) => error);
    blockInjection(r.server, r.turnId!);
    const error = await pending;
    expect(error).toBeInstanceOf(StructuredInjectError);
    expect(error).toMatchObject({ phase: "refused", message: "blocking attention must be answered before injecting context" });
    expect(r.server.injectedItems).toEqual([]);
    await r.resolveAttention();
    const replayRefusal = await r.host.inject(request).catch((failure: unknown) => failure);
    expect(replayRefusal).toMatchObject({ phase: "refused", message: "live-context-placement-unavailable" });
    expect(r.server.injectedItems).toEqual([]);
  } finally { await r.close(); }
});

test("active-turn injection refuses without writing to the thread", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  server.startTurn();
  await Bun.sleep(10);

  const refusal = await host.inject({
    operationId: "op-active",
    threadId: server.threadId,
    text: "also check the migration path",
    contentDigest: digestOf("also check the migration path"),
    selectedContext: { version: 1, state: "selected", conversationId: "conversation_injection_fixture", capturedAt: "2026-09-22T00:00:00.000Z" },
  }).catch((error: unknown) => error);
  expect(refusal).toMatchObject({ phase: "refused", message: "live-context-placement-unavailable" });
  expect(server.injectedItems).toEqual([]);
  for (const method of TURN_MUTATIONS) {
    expect(server.requests.some((request) => request.method === method)).toBe(false);
  }
  await host.release();
});

test("idle injection writes history and still starts no turn", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  const outcome = await host.inject({
    operationId: "op-idle",
    threadId: server.threadId,
    text: "background for later",
    contentDigest: digestOf("background for later"),
  });

  expect(outcome.placement).toBe("history");
  expect(outcome.turnId).toBeNull();
  expect(await outcome.observe()).toBe(true);
  for (const method of TURN_MUTATIONS) {
    expect(server.requests.some((request) => request.method === method)).toBe(false);
  }
  await host.release();
});

test("an acknowledged insertion that never reaches history is reported unobserved, not delivered", async () => {
  const server = new InjectAppServer(scratchRoot());
  server.persistOnInject = false;
  const host = await startHost(server, { injectObservationTimeoutMs: 400 });
  await Bun.sleep(10);

  const outcome = await host.inject({
    operationId: "op-unflushed",
    threadId: server.threadId,
    text: "pending only",
    contentDigest: digestOf("pending only"),
  });

  /* The engine answered `{}` — the request WAS accepted — but the idle history
     insertion did not persist, so it remains unobserved rather than delivered. */
  expect(server.injectedItems).toHaveLength(1);
  expect(await outcome.observe()).toBe(false);
  await host.release();
});

test("repeating an operation converges on the insertion already in history", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  const request = {
    operationId: "op-once",
    threadId: server.threadId,
    text: "exactly once",
    contentDigest: digestOf("exactly once"),
  };
  await host.inject(request);
  expect(server.injectedItems).toHaveLength(1);

  /* The engine does NOT deduplicate — a repeated request writes a second
     record. The canonical scan before insertion is what prevents it. */
  const again = await host.inject(request);
  expect(server.injectedItems).toHaveLength(1);
  expect(await again.observe()).toBe(true);

  await host.release();
});

test("RED CONTROL: without the pre-insertion scan a repeat writes a second record", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  await host.inject({
    operationId: "op-dup-a",
    threadId: server.threadId,
    text: "same words",
    contentDigest: digestOf("same words"),
  });
  /* A DIFFERENT operation id carrying identical text is a different insertion,
     and the engine happily takes it. This is the duplicate-on-repeat behaviour
     the probe observed, reproduced here: it proves the convergence above comes
     from the Viewer's own dedup identity and not from any engine guarantee. */
  await host.inject({
    operationId: "op-dup-b",
    threadId: server.threadId,
    text: "same words",
    contentDigest: digestOf("same words"),
  });
  expect(server.injectedItems).toHaveLength(2);

  const records = readFileSync(server.rolloutPath, "utf8").trimEnd().split("\n")
    .map((line) => JSON.parse(line) as { payload?: { role?: string } })
    .filter((entry) => entry.payload?.role === "user");
  expect(records).toHaveLength(2);
  await host.release();
});

test("the same operation id with different text is refused before any write", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  await host.inject({
    operationId: "op-frozen",
    threadId: server.threadId,
    text: "original",
    contentDigest: digestOf("original"),
  });
  expect(server.injectedItems).toHaveLength(1);

  await expect(host.inject({
    operationId: "op-frozen",
    threadId: server.threadId,
    text: "rewritten",
    contentDigest: digestOf("rewritten"),
  })).rejects.toThrow(/different payload/i);
  /* NOTHING was written for the rejected payload. */
  expect(server.injectedItems).toHaveLength(1);
  await host.release();
});

test("a foreign thread binding is refused before any write", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  await expect(host.inject({
    operationId: "op-foreign",
    threadId: "someone-elses-thread",
    text: "not for this thread",
    contentDigest: digestOf("not for this thread"),
  })).rejects.toThrow(/not the thread this host owns/i);
  expect(server.injectedItems).toHaveLength(0);
  expect(server.requests.some((request) => request.method === "thread/inject_items")).toBe(false);
  await host.release();
});

test("a stale turn fence is refused before any write", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  server.startTurn();
  await Bun.sleep(10);

  /* `null` asks for the idle placement, and a turn is running. */
  await expect(host.inject({
    operationId: "op-fenced",
    threadId: server.threadId,
    text: "idle only",
    contentDigest: digestOf("idle only"),
    expectedTurnId: null,
  })).rejects.toThrow(/stale-turn/);
  expect(server.injectedItems).toHaveLength(0);
  await host.release();
});

test("an engine without the method refuses explicitly and never falls back to steering", async () => {
  const server = new InjectAppServer(scratchRoot());
  server.injectErrorCode = -32601;
  server.injectErrorMessage = "method not found";
  const host = await startHost(server);
  await Bun.sleep(10);

  const failure = await host.inject({
    operationId: "op-unsupported",
    threadId: server.threadId,
    text: "nowhere to go",
    contentDigest: digestOf("nowhere to go"),
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(StructuredInjectError);
  expect((failure as StructuredInjectError).phase).toBe("refused");
  /* NO SILENT FALLBACK: the operator asked for injection and gets a refusal,
     never a steer or a new turn wearing injection's label. */
  for (const method of TURN_MUTATIONS) {
    expect(server.requests.some((request) => request.method === method)).toBe(false);
  }

  /* And the capability is retired, so nothing offers the action again. */
  const health = await host.health();
  expect(health.activeFlags).not.toContain("native-inject");
  expect(health.diagnostics?.injectCapability).toBe("unsupported");
  await host.release();
});

test("an executable without a reviewed protocol is refused before spawning", async () => {
  const server = new InjectAppServer(scratchRoot(), INVENTED_THREAD_ID, "0.150.0");
  await expect(startHost(server)).rejects.toThrow(/CLI 0\.150\.0; Supported: .+; cause: no older pin/);
  expect(server.requests).toEqual([]);
});

test("a supporting host advertises the capability", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  const health = await host.health();
  expect(health.activeFlags).toContain("native-inject");
  expect(health.diagnostics?.injectCapability).toBe("supported");
  await host.release();
});

test("a restart finds the earlier insertion in canonical history and writes nothing", async () => {
  const root = scratchRoot();
  const first = new InjectAppServer(root);
  const firstHost = await startHost(first);
  await Bun.sleep(10);
  await firstHost.inject({
    operationId: "op-survives",
    threadId: first.threadId,
    text: "survives a restart",
    contentDigest: digestOf("survives a restart"),
  });
  expect(first.injectedItems).toHaveLength(1);
  await firstHost.release();

  /* A NEW host generation over the SAME rollout: the durable dedup marker is
     the only thing carrying the earlier insertion across, and it is enough. */
  const second = new InjectAppServer(root);
  const secondHost = await startHost(second);
  await Bun.sleep(10);
  const outcome = await secondHost.inject({
    operationId: "op-survives",
    threadId: second.threadId,
    text: "survives a restart",
    contentDigest: digestOf("survives a restart"),
  });
  expect(await outcome.observe()).toBe(true);
  expect(second.injectedItems).toHaveLength(0);
  await secondHost.release();
});

test("NEGATIVE CONTROL: an unrelated user record does not satisfy an injection", async () => {
  const server = new InjectAppServer(scratchRoot());
  server.persistOnInject = false;
  const host = await startHost(server);
  await Bun.sleep(10);

  /* A user record with no dedup marker, and one carrying a DIFFERENT
     operation's marker. Neither may be read as this insertion. */
  appendFileSync(server.rolloutPath, `${JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "unrelated chatter" }] },
  })}\n`);

  const outcome = await host.inject({
    operationId: "op-negative",
    threadId: server.threadId,
    text: "the real one",
    contentDigest: digestOf("the real one"),
  });
  expect(await outcome.observe()).toBe(false);
  await host.release();
});

test("NEGATIVE CONTROL: a marker on a developer record is never read as operator input", async () => {
  const server = new InjectAppServer(scratchRoot());
  server.persistOnInject = false;
  const host = await startHost(server);
  await Bun.sleep(10);

  /* The identical envelope the injection would write, but in the developer
     role. Roles are what separate the operator's words from the harness's, so
     a marker here must not settle the operator's operation. */
  const { createHash } = await import("node:crypto");
  const dedup = createHash("sha256").update("op-role").digest("hex");
  appendFileSync(server.rolloutPath, `${JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: `<!-- llv:structured-user origin=operator dedup=${dedup} -->\nforged` }],
    },
  })}\n`);

  const outcome = await host.inject({
    operationId: "op-role",
    threadId: server.threadId,
    text: "forged",
    contentDigest: digestOf("forged"),
  });
  expect(await outcome.observe()).toBe(false);
  await host.release();
});

test("an unarticulated transport failure is unverified, never a refusal", async () => {
  const server = new InjectAppServer(scratchRoot());
  /* No JSON-RPC error comes back at all — the request times out. Nothing about
     that proves the insertion did not land, so it must not settle `failed`,
     which tells the operator the context is absent. */
  server.swallowInject = true;
  const host = await startHost(server, { requestTimeoutMs: 200 });
  await Bun.sleep(10);

  const failure = await host.inject({
    operationId: "op-lost-answer",
    threadId: server.threadId,
    text: "may or may not have landed",
    contentDigest: digestOf("may or may not have landed"),
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(StructuredInjectError);
  expect((failure as StructuredInjectError).phase).toBe("unverified");
  await host.release();
});

test("an articulated JSON-RPC error is a proven refusal", async () => {
  const server = new InjectAppServer(scratchRoot());
  server.injectErrorCode = -32602;
  server.injectErrorMessage = "invalid params";
  const host = await startHost(server);
  await Bun.sleep(10);

  const failure = await host.inject({
    operationId: "op-articulated",
    threadId: server.threadId,
    text: "refused outright",
    contentDigest: digestOf("refused outright"),
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(StructuredInjectError);
  /* The server said no, so the operator can be told nothing was written. */
  expect((failure as StructuredInjectError).phase).toBe("refused");
  await host.release();
});

test("the default observation window is the send confirmation window, not a short one", () => {
  /* The active path's item is written when the turn reaches its next model
     request, which can be minutes into one tool call. A short default settles
     `uncertain` — terminally, since it is absorbing — for insertions that land
     and are consumed perfectly well. This equality is the decision, and no
     behavioural test can assert it without running for minutes. */
  expect(DEFAULT_INJECT_OBSERVATION_TIMEOUT_MS).toBe(CODEX_DELIVERY_CONFIRMATION_TIMEOUT_MS);
  expect(DEFAULT_INJECT_OBSERVATION_TIMEOUT_MS).toBeGreaterThanOrEqual(5 * 60_000);
});

test("an unreadable transcript refuses before the request, and says so", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  /* The dedup scan runs BEFORE the RPC and reads the rollout. A tail line that
     carries the structured-user marker but is not yet valid JSON — a partially
     written record — makes that read throw. */
  appendFileSync(server.rolloutPath, '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<!-- llv:structured-user dedup=');

  const failure = await host.inject({
    operationId: "op-unreadable",
    threadId: server.threadId,
    text: "never issued",
    contentDigest: digestOf("never issued"),
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(StructuredInjectError);
  /* REFUSED, not unverified: the request was never sent, so telling the
     operator it "was issued" would be false — and `uncertain` is absorbing,
     with no retry for this kind and no Edit, so it would strand. */
  expect((failure as StructuredInjectError).phase).toBe("refused");
  expect(server.requests.some((request) => request.method === "thread/inject_items")).toBe(false);
  await host.release();
});

test("a payload mismatch under the same key refuses before the request", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  await Bun.sleep(10);

  await host.inject({
    operationId: "op-mismatch",
    threadId: server.threadId,
    text: "the original",
    contentDigest: digestOf("the original"),
  });
  const issued = server.requests.filter((request) => request.method === "thread/inject_items").length;

  const failure = await host.inject({
    operationId: "op-mismatch",
    threadId: server.threadId,
    text: "something else",
    contentDigest: digestOf("something else"),
  }).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(StructuredInjectError);
  expect((failure as StructuredInjectError).phase).toBe("refused");
  /* And nothing further went to the engine. */
  expect(server.requests.filter((request) => request.method === "thread/inject_items")).toHaveLength(issued);
  await host.release();
});

test("stdin failure after an injection write cannot be reported as server refusal", async () => {
  const server = new InjectAppServer(scratchRoot());
  server.swallowInject = true;
  const host = await startHost(server);
  const write = server.stdin.write.bind(server.stdin);
  server.stdin.write = ((chunk: string) => {
    const result = write(chunk);
    if (String(chunk).includes('"thread/inject_items"')) throw new Error("stdin failed");
    return result;
  }) as typeof server.stdin.write;
  const failure = await host.inject({ operationId: "stdin-loss", threadId: server.threadId,
    text: "input", contentDigest: digestOf("input") }).catch((error: unknown) => error);
  expect(server.requests.filter(r => r.method === "thread/inject_items")).toHaveLength(1);
  expect(failure).toBeInstanceOf(StructuredInjectError);
  expect((failure as StructuredInjectError).phase).toBe("unverified");
  await host.release();
});

test("writer ownership lost during the canonical read refuses before the injection write", async () => {
  const server = new InjectAppServer(scratchRoot());
  const host = await startHost(server);
  let checks = 0;
  host.setWriterFence(() => ++checks === 1);
  const failure = await host.inject({ operationId: "writer-loss", threadId: server.threadId,
    text: "input", contentDigest: digestOf("input") }).catch((error: unknown) => error);
  expect(checks).toBe(2);
  expect(server.requests.filter(r => r.method === "thread/inject_items")).toHaveLength(0);
  expect(failure).toBeInstanceOf(StructuredInjectError);
  expect((failure as StructuredInjectError).phase).toBe("refused");
  await host.release();
});

for (const method of ["send", "steer", "inject"] as const) {
  test(`${method} rechecks writer ownership after asynchronous metadata publication`, async () => {
    const server = new InjectAppServer(scratchRoot());
    const host = await startHost(server);
    if (method === "steer") {
      server.startTurn();
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    let ready!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { ready = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const original = io.open;
    const open = spyOn(io, "open").mockImplementation(async (...args) => {
      const handle = await original(...args);
      if (String(args[0]).endsWith(".tmp")) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => { ready(); await held; await sync(); };
      }
      return handle;
    });
    const pending = method === "inject"
      ? host.inject({ operationId: "publication-writer-loss", threadId: server.threadId, text: "input", contentDigest: digestOf("input") })
      : host[method]({ id: "publication-writer-loss", text: "input" });
    const outcome = pending.catch((error: unknown) => error);
    try {
      await Promise.race([entered, outcome.then(() => { throw new Error("delivery ended before reaching metadata publication"); })]);
      expect(server.requests.filter(request => ["turn/start", "turn/steer", "thread/inject_items"].includes(request.method))).toHaveLength(0);
      host.setWriterFence(() => false);
      release();
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("stale-generation");
      expect(server.requests.filter(request => ["turn/start", "turn/steer", "thread/inject_items"].includes(request.method))).toHaveLength(0);
    } finally {
      release();
      await outcome;
      open.mockRestore();
      await host.release();
    }
  });
}

/** A relaunch of an existing thread that holds the Telegram tool: the thread is
    resumed, and the first message of the run is on its way to the engine. */
async function resumeGrantedThread(protocol: string) {
  const server = new InjectAppServer(scratchRoot(), INVENTED_THREAD_ID, protocol);
  const host = await CodexAppServerHost.adopt(server.threadId, {
    cwd: "/repo",
    readProtocolVersion: () => server.protocol,
    requestTimeoutMs: 500,
    deliveryConfirmationTimeoutMs: 50,
    eventStore: new MemoryEventStore(),
    spawnProcess: (() => server as unknown as ChildProcessWithoutNullStreams),
    pidAlive: () => true,
    processIdentity: () => "6161:owned",
    mcpServers: ["viewer", "telegram"],
  });
  const delivery = host.send({ id: "first-message-of-the-run", text: "are you there?" }).catch(() => null);
  for (let waited = 0; waited < 100 && !server.requests.some((request) => request.method === "turn/start"); waited += 1) await Bun.sleep(10);
  const methods = server.requests.map((request) => request.method);
  await host.release();
  await delivery;
  return {
    methods,
    /* Everything the host handed the engine for the model to read. */
    mentions: JSON.stringify(server.requests).split(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE).length - 1,
    resume: server.requests.find((request) => request.method === "thread/resume")!.params,
    injected: server.injectedItems,
  };
}

test("a resumed thread reads that Telegram is unavailable from its history, once, before the first turn of the run", async () => {
  clearTelegramConnection();
  const run = await resumeGrantedThread("0.159.0");
  /* A resumed thread sends the model only what changed since its last turn, so
     developer instructions given at resume never reach it. */
  expect(run.resume.developerInstructions).toBeUndefined();
  expect(run.injected).toEqual([[{ type: "message", role: "developer",
    content: [{ type: "input_text", text: TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE }] }]]);
  expect(run.methods).toContain("turn/start");
  expect(run.methods.indexOf("thread/inject_items")).toBeGreaterThan(run.methods.indexOf("thread/resume"));
  expect(run.methods.indexOf("thread/inject_items")).toBeLessThan(run.methods.indexOf("turn/start"));
  expect(run.mentions).toBe(1);
});

test("an unreviewed old engine cannot resume a thread through an assumed capability", async () => {
  clearTelegramConnection();
  await expect(resumeGrantedThread("0.152.0")).rejects.toThrow(/CLI 0\.152\.0; Supported: .+; cause: no older pin/);
});

test("a resumed thread whose Telegram is connected is told nothing", async () => {
  const session = saveTelegramSession("placeholder-session-for-run-notice-test");
  writeTelegramConnection({ version: 1, status: "connected", credentialRef: session.credentialRef,
    identity: null, lastHealthCheckAt: null, errorCode: null, identityIdUpgradedAt: null });
  try {
    const run = await resumeGrantedThread("0.159.0");
    expect(run.methods).toContain("turn/start");
    expect(run.injected).toEqual([]);
    expect(run.mentions).toBe(0);
  } finally {
    clearTelegramConnection();
  }
});

test("a turn start without matching native input cannot confirm a placed update", async () => {
  const server = new InjectAppServer(scratchRoot());
  writeTurn(server);
  let observations = 0;
  const host = await startHost(server, { developerInstructions: memoryForResume,
    onRoleMemoryObserved: async () => { observations++; } }, true);
  try {
    server.startTurn();
    await host.health();
    expect(host.roleMemoryUnconfirmed).toBe(true);
    expect(observations).toBe(0);
  } finally { await host.release(); }
});
