import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { CodexAppServerHost, type CodexAppServerHostOptions } from "./codexAppServerHost";
import { orderBlock } from "@/lib/decisions/orderBlock";
import { setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { FileRuntimeEventStore } from "./eventStore";
import { structuredContent } from "./structuredContent";
import { StructuredDeliveryQueue } from "./structuredDeliveryQueue";
import { TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE } from "./telegramConnectorEnv";
import { RuntimeJournal } from "@/runtime-host/journal";
import { clearTelegramConnection } from "@/lib/telegram/sessionStore";

/* The real interpreter refuses `app-server --disable` for a feature it does
   not report, so its launches read its own inventory, never the preload's
   fake one (codexSpawnPolicyTestFixtures.ts). */
let restoreFeatureReader = () => {};
beforeEach(() => { restoreFeatureReader = setCodexFeatureReaderForTest(undefined); });
afterEach(() => restoreFeatureReader());

// Real Codex protocol and real canonical history. Only account/read is shimmed:
// the Viewer requires a subscription account, while this local Responses
// provider deliberately has no credentials. No operator environment is copied.
const codexBinary = process.env.LLV_CODEX_BINARY ?? "codex";
// Real app-server startup shares the gate's CPU and I/O budget. Keep the
// production RPC deadline and add setup time to each case's assertion budget.
const STARTUP_ALLOWANCE_MS = 30_000;
async function until(predicate: () => boolean, timeout = 10_000) {
  const end = Date.now() + timeout;
  while (!predicate() && Date.now() < end) await Bun.sleep(20);
  expect(predicate()).toBe(true);
}
function sse(type: string, data: object) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}
async function fixture(developerInstructions?: string, memory: Pick<CodexAppServerHostOptions, "roleMemoryBlock" | "onRoleMemoryObserved" | "startContext"> = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "inj-real-"));
  const model = "fixture-model";
  const requests: Array<{ body: { input?: unknown[] } }> = [];
  let releaseFirst!: () => void;
  const held = new Promise<void>(resolve => { releaseFirst = resolve; });
  let dropInjectAck = false, refuseMemoryUpdate = false;
  let processChild: ChildProcessWithoutNullStreams | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const raw = new Uint8Array(await req.arrayBuffer());
    const encoding = req.headers.get("content-encoding");
    const data = encoding === "zstd" ? Bun.zstdDecompressSync(raw)
      : encoding === "gzip" ? Bun.gunzipSync(raw) : raw;
    requests.push({ body: JSON.parse(new TextDecoder().decode(data)) });
    const n = requests.length;
    return new Response(new ReadableStream({ async start(controller) {
      const encode = (s: string) => new TextEncoder().encode(s);
      controller.enqueue(encode(sse("response.created", { response: { id: `resp_${n}` } })));
      if (n === 1) await held;
      try {
        controller.enqueue(encode(sse("response.output_item.done", { output_index: 0, item: {
          type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text: `REPLY-${n}` }],
        } }) + sse("response.completed", { response: { id: `resp_${n}`, status: "completed", output: [],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })));
        controller.close();
      } catch { /* An interrupted turn closes its fixture response. */ }
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  const home = path.join(root, "home");
  const codexHome = path.join(root, "codex");
  const cwd = path.join(root, "workspace");
  for (const d of [home, codexHome, cwd, path.join(root, "events"), path.join(root, "t")]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(codexHome, "config.toml"), `model = "${model}"
model_provider = "fixture"
web_search = "disabled"
[model_providers.fixture]
name = "Local Responses fixture"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[analytics]
enabled = false
[features]
apps = false
plugins = false
`);
  const accountReadIds = new Set<unknown>();
  const rpcOut: { at: number; method: string; id?: unknown }[] = [];
  const notes: { at: number; method: string; params?: { turn?: { id?: string } } }[] = [];
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome, TMPDIR: path.join(root, "t"), LANG: "C.UTF-8" };

  const hostOptions: CodexAppServerHostOptions = {
    developerInstructions, ...memory,
    cwd,
    binary: codexBinary,
    codexHome,
    env,
    model,
    sandbox: "read-only",
    approvalPolicy: "never",
    deliveryConfirmationTimeoutMs: 20_000,
    injectObservationTimeoutMs: 30_000,
    eventStore: new FileRuntimeEventStore(path.join(root, "events")),
    spawnProcess: (command, args, options) => {
      // Clean starts get a separate home. Give that sandbox only our loopback provider.
      if (memory.startContext?.clean) {
        fs.copyFileSync(path.join(codexHome, "config.toml"), path.join(options.env!.CODEX_HOME!, "config.toml"));
      }
      const child = spawn(command, args, options);
      processChild = child;
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk: unknown, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
        for (const line of String(chunk).split("\n")) {
          if (!line.trim()) continue;
          try {
            const m = JSON.parse(line);
            if (m.method) rpcOut.push({ at: Date.now(), method: m.method, id: m.id });
            if (m.method === "account/read") accountReadIds.add(m.id);
            if (refuseMemoryUpdate && m.method === "thread/inject_items") {
              queueMicrotask(() => shimmed.write(JSON.stringify({ jsonrpc: "2.0", id: m.id,
                error: { code: -32601, message: "fixture does not support injection" } }) + "\n"));
              return true;
            }
          } catch {}
        }
        return typeof encoding === "string" ? write(chunk, encoding, callback) : write(chunk, encoding);
      };
      /* The host's account/read answer is rewritten to a chatgpt
         account (the local no-auth provider always reports account:null). Every
         other byte, except an explicitly refused injection, is the real
         app-server's. */
      const shimmed = new PassThrough();
      let shimBuf = "";
      child.stdout.on("data", (c: Buffer) => {
        shimBuf += c.toString("utf8");
        let j;
        while ((j = shimBuf.indexOf("\n")) >= 0) {
          let line = shimBuf.slice(0, j); shimBuf = shimBuf.slice(j + 1);
          try {
            const m = JSON.parse(line);
            if (dropInjectAck && rpcOut.some(r => r.method === "thread/inject_items" && r.id === m.id)) continue;
            if (m.id !== undefined && accountReadIds.has(m.id) && m.result && m.result.account === null) {
              m.result.account = { type: "chatgpt", planType: "pro" };
              line = JSON.stringify(m);
            }
          } catch {}
          shimmed.write(line + "\n");
        }
      });
      child.stdout.on("end", () => shimmed.end());
      Object.defineProperty(child, "stdout", { value: shimmed, configurable: true });
      let buf = "";
      shimmed.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          try { const m = JSON.parse(line); if (m.method && m.id === undefined) notes.push({ at: Date.now(), method: m.method, params: m.params }); } catch {}
        }
      });
      return child;
    },
  };
  const host = await CodexAppServerHost.start(hostOptions).catch(error => {
    releaseFirst();
    processChild?.kill("SIGKILL");
    server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  });

  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  const binding = { threadId: host.identity.threadId, accountId: null, writerClaim: "fixture-owner:1" };
  let currentBinding = { ...binding };
  journal.append({ scope: { type: "session", id: "fixture-conversation" }, kind: "session-status", payload: {
    conversationId: "fixture-conversation", sessionKey: { engine: "codex", sessionId: binding.threadId },
    hostKind: "codex-app-server", host: "hosted", turn: "idle", accountId: null, writerClaim: binding.writerClaim,
    capabilities: { inject: true, steer: true, structuredAttention: true }, activeTurnId: null,
  } });
  const queue = new StructuredDeliveryQueue({
    effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
    status: async id => journal.operationResult(id)?.receipt ?? null,
    transition: async (id, status, details) => { journal.transitionOperation(id, status, details); },
    hostClaim: () => currentBinding.writerClaim,
    injectionBinding: () => currentBinding,
  }, () => host);
  return {
    host, requests, rpcOut, notes, queue, releaseFirst,
    /** The same thread in a new app-server process, as a relaunch opens it. */
    resume: (extra: Partial<CodexAppServerHostOptions>) => CodexAppServerHost.adopt(host.identity.threadId, {
      ...hostOptions, eventStore: new FileRuntimeEventStore(fs.mkdtempSync(path.join(root, "events-"))), ...extra,
    }),
    async interrupt(turnId: string) {
      journal.append({ scope: { type: "session", id: "fixture-conversation" }, kind: "session-status",
        payload: { turn: "running", activeTurnId: turnId } });
      const result = journal.executeOperation({ kind: "interrupt", conversationId: "fixture-conversation", idempotencyKey: "interrupt-once", turnId });
      await queue.drainAfterAdmission();
      return journal.operationResult(result.operationId)!.receipt;
    },
    drift: () => { currentBinding = { ...currentBinding, writerClaim: "fixture-owner:2" }; },
    refuseMemory: () => { refuseMemoryUpdate = true; },
    dropAck: () => { dropInjectAck = true; },
    killChild: () => processChild!.kill("SIGKILL"),
    admit(text = "injected fixture context", turnId?: string | null) {
      const result = journal.executeOperation({ kind: "inject", conversationId: "fixture-conversation",
        idempotencyKey: "inject-once", text, contentDigest: structuredContent(text, []).contentDigest,
        ...(turnId !== undefined ? { turnId } : {}) });
      return () => journal.operationResult(result.operationId)!.receipt;
    },
    async stop() { releaseFirst(); await host.release(); journal.close(); server.stop(true); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

test("real Codex: active-turn injection is explicitly refused before the unbound RPC", async () => {
  const f = await fixture();
  try {
    expect(f.host.supportsActiveTurnInject).toBe(false);
    const send = await f.host.send({ id: "start-fixture-turn", text: "start fixture turn" });
    expect(send.outcome).toBe("turn-started");
    await until(() => f.requests.length === 1);
    const at = f.rpcOut.length;
    const receipt = f.admit("active turn context");
    await f.queue.drain();
    expect(receipt()).toMatchObject({ status: "failed", reason: "live-context-placement-unavailable" });
    expect(f.requests).toHaveLength(1);
    expect(f.rpcOut.slice(at).some(r => r.method === "thread/inject_items")).toBe(false);
    expect(f.notes.filter(n => n.method === "turn/started")).toHaveLength(1);
    expect(f.rpcOut.slice(at).some(r => r.method === "turn/steer" || r.method === "turn/start")).toBe(false);
  } finally { await f.stop(); }
}, 45_000 + STARTUP_ALLOWANCE_MS);

test("real Codex: idle injection persists with no generation", async () => {
  const f = await fixture();
  try {
    const at = f.rpcOut.length;
    const receipt = f.admit("explicit idle context", null);
    await f.queue.drain();
    await until(() => receipt().status === "delivered");
    expect(f.requests).toHaveLength(0);
    expect(f.notes.some(n => n.method === "turn/started")).toBe(false);
    expect(f.rpcOut.slice(at).map(r => r.method)).toEqual(["thread/inject_items"]);
  } finally { await f.stop(); }
}, 20_000 + STARTUP_ALLOWANCE_MS);

test("real Codex: live context refusal leaves interrupt independent and writes nothing", async () => {
  const f = await fixture();
  try {
    const send = await f.host.send({ id: "start-interrupted-turn", text: "start fixture turn" });
    await until(() => f.requests.length === 1);
    const receipt = f.admit();
    await f.queue.drain();
    expect(receipt()).toMatchObject({ status: "failed", reason: "live-context-placement-unavailable" });
    const interrupted = await f.interrupt((send as { turnId: string }).turnId);
    expect(interrupted.status).toBe("interrupted");
    await f.queue.drain();
    expect(f.rpcOut.filter(r => r.method === "thread/inject_items")).toHaveLength(0);
  } finally { await f.stop(); }
}, 20_000 + STARTUP_ALLOWANCE_MS);

test("real Codex: writer generation drift after admission produces zero injections", async () => {
  const f = await fixture();
  try {
    const receipt = f.admit();
    f.drift();
    await f.queue.drain();
    expect(receipt().status).toBe("failed");
    expect(receipt().reason).toBe("stale-generation");
    expect(f.rpcOut.some(r => r.method === "thread/inject_items")).toBe(false);
  } finally { await f.stop(); }
}, 20_000 + STARTUP_ALLOWANCE_MS);

for (const loss of ["child exit", "host release"] as const) {
  test(`real Codex: lost acknowledgement followed by ${loss} remains uncertain without replay`, async () => {
    const f = await fixture();
    try {
      f.dropAck();
      const receipt = f.admit();
      const pass = f.queue.drain();
      await until(() => f.rpcOut.some(r => r.method === "thread/inject_items"));
      if (loss === "child exit") f.killChild(); else await f.host.release();
      await pass;
      expect(receipt().status).toBe("uncertain");
      await f.queue.drain();
      expect(f.rpcOut.filter(r => r.method === "thread/inject_items")).toHaveLength(1);
    } finally { await f.stop(); }
  }, 20_000 + STARTUP_ALLOWANCE_MS);
}

test("real Codex: a resumed thread's next model request carries the Telegram notice once", async () => {
  const f = await fixture();
  let resumed: CodexAppServerHost | undefined;
  try {
    /* A thread with history: one finished turn before the relaunch. */
    f.releaseFirst();
    await f.host.send({ id: "turn-before-the-relaunch", text: "turn before the relaunch" });
    await until(() => f.requests.length === 1 && f.notes.some(note => note.method === "turn/completed"));
    await f.host.release();
    const modelInput = (index: number) => JSON.stringify(f.requests[index]!.body);
    const mentions = (text: string, phrase: string) => text.split(phrase).length - 1;

    /* The relaunch: a new app-server process resumes the thread while Telegram
       is disconnected, and the operator's message starts its first turn. */
    clearTelegramConnection();
    resumed = await f.resume({ mcpServers: ["viewer", "telegram"] });
    await resumed.send({ id: "first-message-of-the-run", text: "are you there?" });
    await until(() => f.requests.length === 2);
    expect(mentions(modelInput(1), TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE)).toBe(1);
    expect(mentions(modelInput(0), TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE)).toBe(0);
  } finally {
    await resumed?.release().catch(() => {});
    await f.stop();
  }
}, 60_000 + 2 * STARTUP_ALLOWANCE_MS);

test("real Codex supersedes old guidance with an empty directive on stop and restores it on enable", async () => {
  const previous = process.env.LLV_ROLE_MEMORY;
  const rule = "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Check the fixture display.";
  const stopped = "No learned rules are in force for this run.";
  const f = await fixture(rule);
  let host = f.host;
  try {
    f.releaseFirst();
    for (let n = 0; n < 4; n++) {
      const off = n === 1 || n === 2;
      if (n) {
        await host.release();
        if (off) process.env.LLV_ROLE_MEMORY = "off";
        else delete process.env.LLV_ROLE_MEMORY;
        host = await f.resume({ developerInstructions: off ? undefined : rule });
      }
      await host.send({ id: "memory-switch-" + n, text: "fixture turn " + n });
      await until(() => f.requests.length === n + 1 && f.notes.filter(note => note.method === "turn/completed").length >= n + 1);
      const body = JSON.stringify(f.requests[n]!.body);
      const marker = JSON.stringify(rule).slice(1, -1);
      expect(body.split(marker).length - 1).toBe(1);
      expect(body.split(stopped).length - 1).toBe(n ? 1 : 0);
      if (off) expect(body.lastIndexOf(stopped)).toBeGreaterThan(body.lastIndexOf(marker));
      else if (n === 3) {
        expect(body.lastIndexOf("Restore the earlier Delegatus learned rules")).toBeGreaterThan(body.lastIndexOf(stopped));
        expect(body).toContain("fixture turn 0");
      }
      await until(() => !host.roleMemoryUnconfirmed);
    }
    expect(f.rpcOut.filter(r => r.method === "thread/inject_items")).toHaveLength(2);
  } finally {
    if (previous === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = previous;
    await host.release().catch(() => {});
    await f.stop();
  }
}, 75_000 + 4 * STARTUP_ALLOWANCE_MS);

for (const retained of [false, true]) test(`real Codex refuses a stale resume before dispatch when an empty directive is rejected (old option ${retained})`, async () => {
  const previous = process.env.LLV_ROLE_MEMORY;
  const rule = "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Check the fixture display.";
  const f = await fixture(rule);
  try {
    f.releaseFirst();
    await f.host.send({ id: "known", text: "first fixture turn" });
    await until(() => f.requests.length === 1 && f.notes.some(note => note.method === "turn/completed"));
    expect(JSON.stringify(f.requests[0]!.body)).toContain("Check the fixture display.");
    await f.host.release();
    process.env.LLV_ROLE_MEMORY = "off";
    f.refuseMemory();
    const start = f.rpcOut.length;
    let rejected: unknown;
    try {
      const resumed = await f.resume(retained ? {} : { developerInstructions: undefined });
      try { await resumed.send({ id: "stale", text: "turn after stop" }); }
      finally { await resumed.release(); }
    } catch (error) { rejected = error; }
    expect(String(rejected)).toContain("could not verify removal of previous learned rules");
    expect(f.rpcOut.slice(start).some(row => ["turn/start", "turn/steer", "thread/queue/start"].includes(row.method))).toBe(false);
    expect(f.requests).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = previous;
    await f.stop();
  }
}, 75_000 + 2 * STARTUP_ALLOWANCE_MS);

test("real Codex credits a prepared fresh receipt only after matching native input", async () => {
  const { codexLaunchMemory } = await import("@/lib/memory/roleLaunch");
  const { leaveSeatLessons } = await import("@/lib/memory/roleStore");
  const { memoryDeliveries } = await import("@/lib/memory/deliveryLedger");
  const project = "native-delivery";
  const conversationId = "conversation_native_delivery";
  leaveSeatLessons({
    source: { origin: "seat", project, roleId: "orchestrator", fixRound: false, conversationId },
    lessons: [{ scope: "role", rule: "Check each record before using it.", why: "A stale record was used." }],
    now: "2026-10-16T00:00:00.000Z",
  });
  const memory = await codexLaunchMemory({ learnedRules: { project, roleId: "orchestrator" } },
    { engine: "codex", conversationId, cwd: process.cwd(), nativeMemoryEnabled: false });
  const confirmed = () => memoryDeliveries().find(row => row.delivery.conversationId === conversationId)?.delivery.confirmed;
  const f = await fixture(memory.roleMemoryBlock!, memory);
  try {
    expect(f.host.roleMemoryUnconfirmed).toBe(true);
    expect(confirmed()).toBe(false);
    f.releaseFirst();
    await f.host.send({ id: "first", text: "initial turn" });
    await until(() => f.requests.length === 1 && !f.host.roleMemoryUnconfirmed);
    expect(JSON.stringify(f.requests[0]!.body)).toContain("Check each record before using it.");
    expect(confirmed()).toBe(true);
  } finally { await f.stop(); }
}, 60_000 + STARTUP_ALLOWANCE_MS);

test.each([true, false])("real Codex keeps the same learned block once when adjacent guidance changes (separate section %s)", async separate => {
  const rule = "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Check each record.";
  const orders = (decision: string) => orderBlock([{
    id: "fixture-order", decisionId: "fixture", scope: "project", project: "native-orders", taskId: null,
    term: "changed", until: null, about: "other", givenBy: "operator", givenAt: "2026-10-12T00:00:00.000Z",
    question: decision, decision, comment: null, quote: null,
  }]);
  const f = await fixture(orders("Earlier standing order.") + "\n\n" + rule + "\n\nEarlier guidance.", separate ? { roleMemoryBlock: rule } : {});
  let host = f.host;
  try {
    f.releaseFirst();
    await host.send({ id: "first", text: "initial turn" });
    await until(() => f.requests.length === 1 && f.notes.some(note => note.method === "turn/completed"));
    await host.release();
    host = await f.resume({ developerInstructions: orders("Current standing order.") + "\n\n" + rule + "\n\nChanged guidance." });
    await host.send({ id: "second", text: "next turn" });
    await until(() => f.requests.length === 2);
    expect(JSON.stringify(f.requests[1]!.body).split(JSON.stringify(rule).slice(1, -1))).toHaveLength(2);
    const input = JSON.stringify(f.requests[1]!.body);
    expect(input).toContain("initial turn");
    expect(input.split("Current standing order.")).toHaveLength(2);
    expect(input.split("Changed guidance.")).toHaveLength(2);
    const replaces = input.lastIndexOf("These standing orders and launch instructions replace earlier versions");
    expect(replaces).toBeGreaterThan(input.indexOf("Earlier guidance."));
    expect(input.indexOf("Current standing order.")).toBeGreaterThan(replaces);
    expect(input.slice(replaces)).not.toContain("Earlier standing order.");
    expect(input.slice(replaces)).not.toContain("Earlier guidance.");
    expect(input).toContain(JSON.stringify(orders("Current standing order.")).slice(1, -1));
  } finally {
    await host.release().catch(() => {});
    await f.stop();
  }
}, 60_000 + 2 * STARTUP_ALLOWANCE_MS);

test("real Codex refuses a required refresh before manual dispatch on a previously empty thread", async () => {
  const f = await fixture();
  try {
    f.releaseFirst();
    await f.host.send({ id: "first", text: "initial turn" });
    await until(() => f.requests.length === 1 && f.notes.some(note => note.method === "turn/completed"));
    await f.host.release();
    f.refuseMemory();
    const outcome = await f.resume({ developerInstructions: "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Required." })
      .then(async host => {
        try { await host.send({ id: "second", text: "next turn" }); }
        finally { await host.release(); }
        return "opened";
      }, error => String(error));
    expect(f.rpcOut.filter(row => row.method === "turn/start")).toHaveLength(1);
    expect(f.requests).toHaveLength(1);
    expect(outcome).toContain("could not verify the required learned rules");
  } finally { await f.stop(); }
}, 60_000 + 2 * STARTUP_ALLOWANCE_MS);

test("real Codex starts with no automatic rule or historical withdrawal when memory is off", async () => {
  const previous = process.env.LLV_ROLE_MEMORY;
  process.env.LLV_ROLE_MEMORY = "off";
  try {
    const f = await fixture();
    try {
      f.releaseFirst();
      await f.host.send({ id: "memory-off", text: "fresh start" });
      await until(() => f.requests.length === 1);
      expect(JSON.stringify(f.requests[0]!.body)).not.toContain("Delegatus role memory");
      expect(f.rpcOut.filter(r => r.method === "thread/inject_items")).toHaveLength(0);
    } finally { await f.stop(); }
  } finally {
    if (previous === undefined) delete process.env.LLV_ROLE_MEMORY; else process.env.LLV_ROLE_MEMORY = previous;
  }
}, 30_000 + STARTUP_ALLOWANCE_MS);

for (const previous of ["absent", "shorter"] as const) test(`real Codex refreshes ${previous} role memory on the first resumed turn and keeps it once on the next launch`, async () => {
  const heading = "Learned rules (Delegatus role memory)";
  const earlier = heading + ": 1 role\n- [r_0000000000000001] Earlier practice.";
  const full = heading + ": 2 role\n- [r_0000000000000001] Current practice.\n- [r_0000000000000002] " + "確認 ".repeat(20_000);
  expect(Buffer.byteLength(full)).toBeGreaterThan(131_072);
  const f = await fixture(previous === "absent" ? undefined : earlier);
  let host = f.host;
  try {
    f.releaseFirst();
    for (let n = 0; n < 3; n++) {
      if (n > 0) {
        await host.release();
        host = await f.resume({ developerInstructions: full });
      }
      expect(host.roleMemoryUnconfirmed).toBe(n > 0 || previous === "shorter");
      expect(f.requests).toHaveLength(n);
      await host.send({ id: "read-instructions-" + n, text: "fixture turn " + n });
      await until(() => f.requests.length === n + 1 && f.notes.filter(note => note.method === "turn/completed").length >= n + 1);
      const body = JSON.stringify(f.requests[n]!.body);
      const occurrences = (value: string) => body.split(JSON.stringify(value).slice(1, -1)).length - 1;
      expect(occurrences(earlier)).toBe(previous === "absent" ? 0 : 1);
      expect(occurrences(full)).toBe(n > 0 ? 1 : 0);
      await until(() => !host.roleMemoryUnconfirmed);
    }
    expect(f.rpcOut.filter(r => r.method === "thread/inject_items")).toHaveLength(1);
  } finally {
    await host.release().catch(() => {});
    await f.stop();
  }
}, 60_000 + 3 * STARTUP_ALLOWANCE_MS);

test("real Codex preserves the learned section across pages of later rollout events", async () => {
  const block = "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Keep the earlier turn.";
  const f = await fixture(block);
  let host = f.host;
  try {
    f.releaseFirst();
    await host.send({ id: "before-pages", text: "original conversation" });
    await until(() => f.requests.length === 1 && f.notes.some(note => note.method === "turn/completed"));
    await host.release();
    const file = host.identity.path!;
    const rows = fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const event = rows.find(row => row.type === "event_msg" && row.payload.type === "token_count");
    expect(event).toBeDefined();
    const count = Math.ceil(2_430_000 / JSON.stringify(event).length);
    fs.appendFileSync(file, Array.from({ length: count }, (_, n) =>
      JSON.stringify({ ...event, ordinal: (rows.at(-1).ordinal ?? rows.length) + 1 + n }) + "\n").join(""));
    host = await f.resume({});
    await host.send({ id: "after-pages", text: "read the earlier turn" });
    await until(() => f.requests.length === 2);
    const input = JSON.stringify(f.requests[1]!.body);
    expect(input).toContain("original conversation");
    expect(input.split(JSON.stringify(block).slice(1, -1))).toHaveLength(2);
  } finally { await host.release().catch(() => {}); await f.stop(); }
}, 60_000 + 2 * STARTUP_ALLOWANCE_MS);

test("real Codex leaves abandoned placement pending and credits the next observed resume once", async () => {
  const block = "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Check the first input.";
  const f = await fixture();
  let host = f.host;
  const observed: number[] = [];
  try {
    f.releaseFirst();
    await host.send({ id: "before-placement", text: "original conversation" });
    await until(() => f.requests.length === 1 && f.notes.some(note => note.method === "turn/completed"));
    for (const n of [1, 2]) {
      await host.release();
      host = await f.resume({ developerInstructions: block, onRoleMemoryObserved: async () => { observed.push(n); } });
      expect(f.requests).toHaveLength(1);
      expect(observed).toEqual([]);
      expect(host.roleMemoryUnconfirmed).toBe(true);
    }
    await host.send({ id: "after-placement", text: "read the current rules" });
    await until(() => f.requests.length === 2 && !host.roleMemoryUnconfirmed);
    expect(JSON.stringify(f.requests[1]!.body).split(JSON.stringify(block).slice(1, -1))).toHaveLength(2);
    expect(observed).toEqual([2]);
  } finally { await host.release().catch(() => {}); await f.stop(); }
}, 60_000 + 3 * STARTUP_ALLOWANCE_MS);

test.each([true, false])("real Codex observes raw clean role input only for an explicit selection (%s)", async selected => {
  const { codexLaunchMemory } = await import("@/lib/memory/roleLaunch");
  const { roleMemoryCollection } = await import("@/lib/memory/roleStore");
  const { memoryDeliveries } = await import("@/lib/memory/deliveryLedger");
  const project = "native-clean-" + String(selected);
  const conversationId = "conversation_" + project;
  const startContext = { clean: true, repository: false, role: selected ? "builder" as const : null,
    rules: selected ? ["Extra launch instructions."] : [] };
  const raw = "Keep the fixture record.";
  const id = selected ? "r_00000000000000b1" : "r_00000000000000b2";
  const scope = "role:" + project + ":builder";
  const at = "2026-10-12T00:00:00.000Z";
  roleMemoryCollection(true)!.boundedPatch(2, tx => {
    tx.put({ kind: "rule", id, scope, rule: raw, state: "active", hints: [], why: "A fixture lost its input.",
      source: { project, roleId: "builder", pipelineId: "fixture", stageId: "build", attempt: 1, conversationId, fixRound: false },
      createdAt: at, changedAt: at });
    tx.put({ kind: "scope", scope, revision: 1, active: [id], history: [] });
  });
  const memory = await codexLaunchMemory({ cleanMemory: true, startContext,
    ...(selected ? { learnedRules: { project, roleId: "builder" } } : {}) },
    { engine: "codex", conversationId, cwd: process.cwd(), nativeMemoryEnabled: false });
  expect(memory.roleMemoryBlock).toBe(selected ? raw : null);
  if (!("onRoleMemoryObserved" in memory)) throw Error("missing fresh Codex receipt");
  const confirmed = () => memoryDeliveries().find(row => row.delivery.conversationId === conversationId)?.delivery.confirmed;
  let observations = 0;
  const f = await fixture(memory.developerInstructions, {
    roleMemoryBlock: memory.roleMemoryBlock, startContext,
    onRoleMemoryObserved: async () => { observations++; await memory.onRoleMemoryObserved(); },
  });
  try {
    expect(f.host.roleMemoryUnconfirmed).toBe(selected);
    f.releaseFirst();
    await f.host.send({ id: "clean-role", text: "clean conversation" });
    await until(() => f.requests.length === 1 && f.notes.some(note => note.method === "turn/completed"));
    const input = JSON.stringify(f.requests[0]!.body);
    expect(input.split(JSON.stringify(raw).slice(1, -1))).toHaveLength(selected ? 2 : 1);
    expect(input).not.toContain("Delegatus role memory");
    await until(() => !f.host.roleMemoryUnconfirmed, 2000);
    expect(observations).toBe(Number(selected));
    if (selected) expect(confirmed()).toBe(true);
  } finally { await f.stop(); }
}, 60_000 + STARTUP_ALLOWANCE_MS);
