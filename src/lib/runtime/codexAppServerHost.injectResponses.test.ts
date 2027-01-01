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
const installed = Bun.which(codexBinary) !== null;
if (!installed) console.warn("Skipping native Responses tests because Codex is unavailable. Set LLV_CODEX_BINARY or install codex on PATH.");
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
async function fixture(initial: Partial<CodexAppServerHostOptions> = {}) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "inj-real-"));
  const model = "fixture-model";
  const requests: Array<{ body: { input?: unknown[] } }> = [];
  let releaseFirst!: () => void;
  const held = new Promise<void>(resolve => { releaseFirst = resolve; });
  let dropInjectAck = false;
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
    ...initial,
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
      const child = spawn(command, args, options);
      processChild = child;
      const write = child.stdin.write.bind(child.stdin);
      child.stdin.write = (chunk: unknown, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
        for (const line of String(chunk).split("\n")) {
          if (!line.trim()) continue;
          try { const m = JSON.parse(line); if (m.method) rpcOut.push({ at: Date.now(), method: m.method, id: m.id }); if (m.method === "account/read") accountReadIds.add(m.id); } catch {}
        }
        return typeof encoding === "string" ? write(chunk, encoding, callback) : write(chunk, encoding);
      };
      /* Gate shim: ONLY the host's account/read answer is rewritten to a chatgpt
         account (the local no-auth provider always reports account:null). Every
         other byte, including all thread/turn/inject traffic, is the real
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

test.skipIf(!installed)("real Codex: active-turn injection is explicitly refused before the unbound RPC", async () => {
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

test.skipIf(!installed)("real Codex: idle injection persists with no generation", async () => {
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

test.skipIf(!installed)("real Codex: live context refusal leaves interrupt independent and writes nothing", async () => {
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

test.skipIf(!installed)("real Codex: writer generation drift after admission produces zero injections", async () => {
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
  test.skipIf(!installed)(`real Codex: lost acknowledgement followed by ${loss} remains uncertain without replay`, async () => {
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

test.skipIf(!installed)("real Codex: a resumed thread's next model request carries the Telegram notice once", async () => {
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

test.skipIf(!installed)("real Codex refreshes changed standing orders and launch guidance once before the next request", async () => {
  const learned = "Learned fixture rule.";
  const options = (decision: string, guidance: string) => {
    const orders = orderBlock([{
      id: "fixture-order", decisionId: "fixture", scope: "project", project: "native-orders", taskId: null,
      term: "changed", until: null, about: "other", givenBy: "operator", givenAt: "2026-10-12T00:00:00.000Z",
      question: decision, decision, comment: null, quote: null,
    }]);
    return { developerInstructions: [orders, learned, guidance].join("\n\n"), launchGuidance: [orders, guidance].join("\n\n") };
  };
  const initial = options("Earlier standing order.", "Earlier guidance.");
  const current = options("Current standing order.", "Changed guidance.");
  const next = options("Second standing order.", "Changed guidance.");
  const guidanceOnly = options("Second standing order.", "Latest guidance.");
  const launches = [initial, initial, current, current, current, current, next, guidanceOnly];
  const f = await fixture(initial);
  let host = f.host;
  let updates = 0;
  try {
    f.releaseFirst();
    for (const [i, instructions] of launches.entries()) {
      if (i) {
        host = await f.resume(instructions);
        if (instructions !== launches[i - 1]) updates++;
      }
      await host.send({ id: `turn-${i}`, text: `fixture turn ${i}` });
      await until(() => f.requests.length === i + 1 && f.notes.filter(n => n.method === "turn/completed").length === i + 1);
      const input = JSON.stringify(f.requests[i]!.body.input);
      expect(input.split(learned)).toHaveLength(2);
      expect(f.rpcOut.filter(r => r.method === "thread/inject_items")).toHaveLength(updates);
      if (updates) {
        const replaces = input.lastIndexOf("These standing orders and launch instructions replace earlier versions");
        expect(replaces).toBeGreaterThan(input.indexOf("Earlier guidance."));
        const section = JSON.stringify(instructions.launchGuidance).slice(1, -1);
        expect(input.split(section)).toHaveLength(2);
        expect(input.slice(replaces)).toContain(section);
        expect(input.slice(replaces)).not.toContain("Earlier standing order.");
      }
      await host.release();
    }
  } finally {
    await host.release().catch(() => {});
    await f.stop();
  }
}, 60_000 + 8 * STARTUP_ALLOWANCE_MS);

for (const scenario of ["withdrawn", "unchanged", "ordinary", "interrupted save"] as const) {
  test.skipIf(!installed)(`real Codex resumes with missing or stale guidance digest: ${scenario}`, async () => {
    const cut = scenario === "interrupted save";
    const original = scenario === "ordinary" ? undefined : "Consult the original register.";
    const launchGuidance = cut ? "Consult the replacement register." : scenario === "unchanged" ? original! : "";
    const compose = (rule?: string) => [original && "Fixture learned rule.", rule].filter(Boolean).join("\n\n") || undefined;
    const current = { launchGuidance, developerInstructions: compose(launchGuidance) };
    // A pre-upgrade launch only supplied the composed developer instructions.
    const f = await fixture({ developerInstructions: compose(original), launchGuidance: cut ? original : undefined });
    let host = f.host;
    const calls = (method: string) => f.rpcOut.filter(row => row.method === method).length;
    try {
      const first = await host.send({ id: "seed", text: "First turn" });
      await until(() => f.requests.length === 1);
      if (cut) {
        if (first.outcome !== "turn-started") throw Error("missing seed turn");
        await host.nativeQueue!.queue.add("queued", [{ type: "text", text: "Queued follow-up" }]);
        await host.interrupt(first.turnId);
      }
      f.releaseFirst();
      await until(() => f.notes.some(n => n.method === "turn/completed"));
      await host.release();
      if (cut) {
        await expect(f.resume({ ...current, assertCurrent: () => {
          // The first authority check after the RPC runs before saving the digest.
          if (calls("thread/inject_items")) {
            f.killChild();
            throw Error("cut after injection");
          }
        } })).rejects.toThrow("cut after injection");
        expect(calls("thread/queue/start")).toBe(0);
        expect(fs.readFileSync(host.identity.path!, "utf8").split(launchGuidance)).toHaveLength(2);
      }
      host = await f.resume(current);
      if (!cut) await host.send({ id: "manual", text: "Manual follow-up" });
      await until(() => f.requests.length === 2 && f.notes.filter(n => n.method === "turn/completed").length === 2);
      const input = JSON.stringify(f.requests[1]!.body.input);
      expect(input.split(cut ? "Queued follow-up" : "Manual follow-up")).toHaveLength(2);
      expect(calls("thread/queue/start")).toBe(Number(cut));
      if (original) expect(input.split("Fixture learned rule.")).toHaveLength(2);
      if (cut || scenario === "withdrawn") {
        expect(input.split(launchGuidance || "No standing orders or launch instructions remain in force.")).toHaveLength(2);
      }
      await host.release();
      host = await f.resume(current);
      expect(calls("thread/inject_items")).toBe(Number(cut || scenario === "withdrawn"));
    } finally { await host.release(); await f.stop(); }
  }, 120_000);
}
