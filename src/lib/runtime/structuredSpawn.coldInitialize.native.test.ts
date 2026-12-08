import { expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { AgentRegistry } from "@/lib/agent/registry";
import { ownFixtureTree, stopFixtureTree } from "@/lib/testing/fixtureProcess";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { SessionKey } from "@/lib/agent/sessionKey";
import type { RuntimeHostClient } from "./client";
import { interruptionObligationDirectory } from "./interruptionObligations";
import { defaultStartHost, reconcileStructuredSpawnReplay, spawnStructuredConversation } from "./structuredSpawn";
import { bindStructuredDeliveryQueue, releaseStructuredDeliveryHost } from "./structuredDeliveryController";

const binary = process.env.LLV_NATIVE_CODEX_BINARY ?? process.env.NATIVE_CODEX_QUEUE_TEST_BINARY;

type NativeFrame = { id?: number; method?: string; result?: unknown; params?: {
  threadId?: string; turn?: { id: string; status: string };
} };

test.skipIf(!binary)("cold stdio recovery reaches one native Codex turn under the original launch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cold-initialize-"));
  const home = path.join(root, "account");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  const log = path.join(root, "control.jsonl");
  const registryFile = path.join(root, "registry.json");
  fs.mkdirSync(interruptionObligationDirectory(registryFile));
  const registry = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
  const journal = new RuntimeJournal(path.join(root, "journal.sqlite"), { structuredHosts: true });
  // This model endpoint is deliberately closed. A native turn receipt and
  // rollout can be checked without running a server or an authenticated model.
  const preload = path.resolve(import.meta.dir, "../mcp/coldInitializeControl.fixture.ts");
  const launcher = path.resolve(import.meta.dir, "../../../bin/mcp-server.mjs");
  fs.writeFileSync(path.join(home, "config.toml"), `
model = "fixture-model"
model_provider = "fixture"
web_search = "disabled"
[model_providers.fixture]
name = "Offline test model"
base_url = "http://127.0.0.1:0/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
[mcp_servers.viewer]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(launcher)}]
[mcp_servers.viewer.env]
BUN_OPTIONS = ${JSON.stringify(`--preload=${preload}`)}
LLV_COLD_INITIALIZE_FIXTURE_LOG = ${JSON.stringify(log)}
LLV_COLD_INITIALIZE_FIXTURE_REGISTRY = ${JSON.stringify(registryFile)}
`);
  const client = {
    readSession: async identity => journal.readSession(identity),
    snapshot: async () => journal.snapshot(),
    events: async after => journal.replay(after),
    waitEvents: async after => journal.replay(after),
    append: async event => journal.append(event),
    appendSessionFenced: async event => journal.append(event),
    operation: async event => journal.append(event),
    command: async command => journal.executeOperation(command),
    operationStatus: async (id, options) => options?.currentRetryLeaf ? journal.currentRetryResult(id) : journal.operationResult(id),
    producerCursor: async (kind, prefix) => journal.producerCursor(kind, prefix),
    effectBatch: async (kinds, after) => journal.effectBatch(100, kinds, after),
    transitionOperation: async (id, status, details) => journal.transitionOperation(id, status, details),
  } as RuntimeHostClient;
  const env = {} as NodeJS.ProcessEnv;
  for (const [name, value] of Object.entries({
    NODE_ENV: "test", PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    LLV_STATE_DIR: process.env.LLV_STATE_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  })) {
    if (value !== undefined) env[name] = value;
  }
  const settings = { LLV_AGENT_MEMORY: "off", DELEGATUS_AGENT_MEMORY: undefined, LLV_CODEX_BINARY: binary, LLV_MCP_TRANSPORT: "stdio" };
  const original = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const starts: ChildProcessWithoutNullStreams[] = [];
  const requests: NativeFrame[] = [];
  const events: NativeFrame[] = [];
  const firstTurn = Promise.withResolvers<NativeFrame>();
  const turnReplies: unknown[] = [];
  const profile = emptyLaunchProfile({ cwd, title: "Exercise cold MCP recovery", model: "fixture-model", mcpServers: ["viewer"], cleanMemory: true });
  const prompt = "Deliver this first turn exactly once.";
  const request = { engine: "codex" as const, cwd, accountId: "fixture", transport: "structured" as const,
    clientAttemptId: "cold-initialize-original", launchProfile: profile, ownStartingActuation: true, prompt };
  let key: SessionKey | null = null;
  try {
    await bindStructuredDeliveryQueue([], { registry, client, watchdogIntervalMs: 0, hostlessSettleIntervalMs: 0 });
    const begun = registry.beginSpawnRequest(request);
    if (begun.kind !== "created") throw new Error(`fixture admission failed (${begun.kind})`);
    let initializeDeadline: number | undefined;
    const response = await spawnStructuredConversation({
      ...request,
      receipt: begun.receipt,
      spec: { command: binary!, cwd, windowName: "cold-initialize", engine: "codex", launchProfile: profile },
      account: { engine: "codex", accountId: "fixture", kind: "managed", home, transcriptRoot: path.join(home, "sessions"), env },
      registry, client,
    }, {
      startHost: (input, capability, deadline) => {
        initializeDeadline = deadline;
        return defaultStartHost(input, capability, { codex: { spawnProcess: (_command, args, options) => {
          const child = ownFixtureTree(spawn(binary!, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }));
          starts.push(child);
          const stdin = new PassThrough(), stdout = new PassThrough();
          const inputLines = createInterface({ input: stdin });
          inputLines.on("line", line => {
            requests.push(JSON.parse(line));
            child.stdin.write(line + "\n");
          });
          stdin.on("finish", () => child.stdin.end());
          const outputLines = createInterface({ input: child.stdout });
          outputLines.on("line", line => {
            const reply = JSON.parse(line) as NativeFrame;
            const method = requests.find(frame => frame.id !== undefined && frame.id === reply.id)?.method;
            // Supply the account and model metadata expected by the host.
            // Native thread, MCP discovery, and turn frames pass through.
            if (method === "account/read") reply.result = { account: { type: "chatgpt", planType: "fixture" } };
            if (method === "model/list") reply.result = { data: [{ id: "fixture-model", model: "fixture-model", isDefault: true,
              inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }] };
            if (method === "turn/start") turnReplies.push(reply.result);
            if (reply.method) events.push(reply);
            if (reply.method === "turn/started") firstTurn.resolve(reply);
            stdout.write(JSON.stringify(reply) + "\n");
          });
          child.once("close", () => { inputLines.close(); outputLines.close(); stdout.end(); });
          return new Proxy(child, { get(target, property) {
            if (property === "stdin") return stdin;
            if (property === "stdout") return stdout;
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          } });
        } } }, undefined, deadline);
      },
    }).catch(error => {
      const attempts = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim() : "no Viewer control attempts";
      throw new Error(`Cold launch failed: ${String(error)}\n${attempts}`, { cause: error });
    });
    const { launchId, conversationId } = begun.receipt;
    const receipt = registry.spawnReceipt(launchId)!;
    key = receipt.key;
    expect(response).toMatchObject({ launchId, conversationId, launched: true, initialMessage: "delivered" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = await Promise.race([firstTurn.promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("native Codex did not emit a first turn receipt")), 5_000);
    })]).finally(() => clearTimeout(timer));
    expect(receipt).toMatchObject({ state: "completed", viewerMcpTransport: "stdio" });
    expect(started.params!.threadId).toBe(receipt.key!.sessionId);
    const nativeTurnId = started.params!.turn!.id;
    expect(nativeTurnId).toBeTruthy();
    expect(turnReplies).toMatchObject([{ turn: { id: nativeTurnId } }]);
    expect(requests.filter(frame => frame.method === "turn/start")).toMatchObject([{
      params: { threadId: receipt.key!.sessionId, input: [{ type: "text", text: expect.stringContaining(prompt) }] },
    }]);
    const rolloutHeader = fs.readFileSync(response.path!, "utf8").split("\n", 1)[0]!;
    expect(JSON.parse(rolloutHeader)).toMatchObject({ type: "session_meta", payload: { id: receipt.key!.sessionId } });
    expect(journal.operationResult(`spawn_message_${launchId}`)?.receipt).toMatchObject({ conversationId, status: "delivered" });
    expect(journal.launchDispatchEvidence(conversationId, launchId, `spawn_message_${launchId}`)).toMatchObject({
      messageSeen: true, nativeTurnSeen: true,
    });
    const probes = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(initializeDeadline).toBeGreaterThan(0);
    expect(probes.slice(0, 2)).toMatchObject([
      { outage: true, method: "initialize", deadline: initializeDeadline },
      { outage: false, method: "initialize", deadline: initializeDeadline },
    ]);
    expect(new Set(probes.map(probe => probe.pid)).size).toBe(1);
    expect(new Set(probes.map(probe => probe.check)).size).toBe(probes.length);

    const reopened = new AgentRegistry(registryFile, undefined, undefined, { sqliteMode: "off" });
    try {
      expect(reopened.beginSpawnRequest(request)).toMatchObject({ kind: "replay", receipt: { launchId, conversationId } });
      expect(await reconcileStructuredSpawnReplay(launchId, reopened, client)).toMatchObject({
        launchId, conversationId, key: receipt.key, state: "completed", initialMessage: "delivered",
      });
      expect(Object.keys(reopened.snapshot().receipts)).toEqual([launchId]);
    } finally { reopened.close(); }
    expect(starts).toHaveLength(1);
    expect(fs.readFileSync(`${log}.initialize`, "utf8").trim().split("\n")).toHaveLength(1);
    for (const method of ["thread/start", "mcpServerStatus/list", "turn/start"]) {
      expect(requests.filter(frame => frame.method === method)).toHaveLength(1);
    }
    expect(events.filter(frame => frame.method === "turn/started")).toHaveLength(1);
  } finally {
    try { if (key) await releaseStructuredDeliveryHost(key); }
    finally {
      await bindStructuredDeliveryQueue([], { client: null });
      try { for (const child of starts) await stopFixtureTree(child); }
      finally {
        registry.close();
        journal.close();
        for (const [name, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
}, 60_000);
