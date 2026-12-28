import { expect } from "bun:test";
import fs from "node:fs";
import crypto from "node:crypto";
import type { ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentRegistry, normalizeRegistry } from "@/lib/agent/registry";
import { defaultRegistrySqliteFilename } from "@/lib/agent/registryBackendIdentity";
import { SqliteAgentRegistryStore } from "@/lib/agent/sqliteRegistryStore";
import { setMachineWorkerLimit } from "@/lib/operator/workerLimit";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { ownExternalFixtureChild, ownFixtureChild, reapFixtureChildren } from "./ownedFixtureChildren";

export const downstream = (tool: string, key: string) => `mcp_${tool === "send_message" ? "send" : "spawn"}_${crypto.createHash("sha256").update(key).digest("hex")}`;

export class OwnedStdioClientTransport extends StdioClientTransport {
  override async start(): Promise<void> {
    await super.start();
    const child = (this as unknown as { _process?: ChildProcess })._process;
    if (!child) throw new Error("stdio fixture transport did not retain its child");
    ownExternalFixtureChild(child, () => this.close());
  }
}

/* Every process these tests start — the packaged MCP server, the controlled
   Viewer host — runs against a sandbox of its own: state, home, config, temp
   and provider homes all point inside it, and nothing this session's own
   environment carries (a spawn capability, a control URL, a deploy target)
   reaches a child. */
const sandboxes: string[] = [];
/** Each test file registers this for afterEach and afterAll. */
export async function cleanupStdioFixtures(): Promise<void> {
  await reapFixtureChildren();
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
}

export function sandboxDir(prefix: string): string {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(sandbox);
  return sandbox;
}

export function isolatedEnvironment(sandbox: string, extra: Record<string, string> = {}): Record<string, string> {
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string"
      && !entry[0].startsWith("LLV_")
      && !entry[0].startsWith("DELEGATUS_")
      && !entry[0].startsWith("NEXT_PUBLIC_")));
  const directories = {
    HOME: path.join(sandbox, "home"),
    XDG_CONFIG_HOME: path.join(sandbox, "config"),
    TMPDIR: sandbox,
    LLV_STATE_DIR: path.join(sandbox, "state"),
    LLV_CLAUDE_HOME: path.join(sandbox, "claude-home"),
    LLV_CODEX_HOME: path.join(sandbox, "codex-home"),
  };
  for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
  return { ...environment, ...directories, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", ...extra };
}

/**
 * A calling conversation the packaged MCP server can present: a launch
 * receipt in the sandbox registry and the spawn capability minted for it.
 * Since #1490 a recoverable mutation from a caller the server cannot identify
 * is refused before anything is claimed, so every test that dispatches one
 * speaks as this conversation.
 */
export function identifiedEnvironment(sandbox: string, extra: Record<string, string> = {}): Record<string, string> {
  const environment = isolatedEnvironment(sandbox, extra);
  const registry = new AgentRegistry(path.join(environment.LLV_STATE_DIR!, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const caller = registry.beginSpawn("codex", sandbox, { cwd: sandbox, title: "Packaged MCP caller" });
  return { ...environment, LLV_SPAWN_CAPABILITY: registry.rotateSpawnCapabilityForReceipt(caller.launchId) };
}

/** What a Viewer answers when the stdio server verifies its launch capability
 * before discovery, or null for a tool call the stand-in answers itself. */
export function capabilityAnswer(body: { id: string; method?: string }): Response | null {
  return body.method === "initialize"
    ? Response.json({ jsonrpc: "2.0", id: body.id, result: { capabilities: { tools: {} } } }) : null;
}

export interface McpSession {
  client: Client;
  transport: StdioClientTransport;
  stderr(): string;
  close(): Promise<void>;
  nativeHook?(tool: string, args: Record<string, unknown>): Promise<string>;
}

export async function startMcp(environment: Record<string, string>, name: string): Promise<McpSession> {
  const transport = new OwnedStdioClientTransport({
    command: process.execPath,
    args: [path.join(process.cwd(), "bin", "mcp-server.mjs")],
    cwd: process.cwd(),
    env: environment,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += String(chunk); });
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    stderr: () => stderr,
    close: async () => {
      await Promise.race([client.close().catch(() => {}), Bun.sleep(1_000)]);
      await Promise.race([transport.close().catch(() => {}), Bun.sleep(1_000)]);
    },
  };
}

export async function viewerBridge(environment: Record<string, string>, diagnostics = { text: "" }): Promise<Record<string, string>> {
  const viewer = ownFixtureChild(Bun.spawn([process.execPath, "-e", `
    const { NextRequest } = await import("next/server");
    const { handleMcpHttpRequest } = await import("./src/lib/mcp/http");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch: request => handleMcpHttpRequest(new NextRequest(request)) });
    console.log(server.url.origin);
    for await (const chunk of Bun.stdin.stream()) break;
    server.stop(true); process.exit(0);
  `], { cwd: process.cwd(), env: environment, stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
  const stderr = (async () => {
    const decoder = new TextDecoder();
    const reader = viewer.stderr.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        diagnostics.text += decoder.decode(value, { stream: true });
      }
      diagnostics.text += decoder.decode();
    } finally { reader.releaseLock(); }
  })();
  void stderr.catch(() => {});
  const reader = viewer.stdout.getReader();
  const answer = await Promise.race([reader.read(), Bun.sleep(5_000).then(() => { throw new Error("fixture Viewer did not start"); })]);
  reader.releaseLock();
  if (answer.done) { await stderr; throw new Error(diagnostics.text); }
  return { ...environment, LLV_VIEWER_CONTROL_URL: new TextDecoder().decode(answer.value).trim(),
    // This fixture explicitly selects its own port-0 endpoint.
    LLV_VIEWER_DEPLOY_TARGET: "", LLV_VIEWER_PORT: "" };
}

/* ── CAUSAL PROOF (#1490) ─────────────────────────────────────────────────
   The packaged MCP server, over its production control transport, against
   the PRODUCTION `/api/conversation-host` and `/api/spawn` handlers served by the
   controlled Viewer role of `receiptStoreProbeChild.ts`. The three processes
   share one isolated registry and one isolated receipt store; the recipient
   and the writer are fixtures that log every actual effect. */

export interface HostProcess {
  process: ReturnType<typeof Bun.spawn>;
  origin: string;
  stderr(): Promise<string>;
  stop(): Promise<void>;
  kill(): Promise<void>;
}

export interface CausalFixture {
  sandbox: string;
  state: string;
  environment: Record<string, string>;
  registry: AgentRegistry;
  recipient: { conversationId: string; generationId: string; transcriptPath: string };
  caller: { conversationId: string; capability: string };
  effects(): Record<string, unknown>[];
  responses(): { pathname: string; status: number; body: string }[];
  control(value: Record<string, unknown>): void;
  marker(name: string, timeoutMs?: number): Promise<void>;
  release(): void;
  /** Releases the execution barrier: admitted effects run from here on. */
  execute(): void;
  resetMarkers(): void;
  startHost(): Promise<HostProcess>;
  /** `caller: "other"` speaks as a second authenticated conversation — a
      launch receipt of its own with its own capability. */
  mcp(options?: { identified?: boolean; name?: string; caller?: "owner" | "other"; capability?: string }): Promise<McpSession>;
  registryFile(): ReturnType<AgentRegistry["readOnlySnapshot"]>;
}

export async function causalFixture(prefix: string, admittedCaller = false): Promise<CausalFixture> {
  const sandbox = sandboxDir(prefix);
  const environment = isolatedEnvironment(sandbox);
  const state = environment.LLV_STATE_DIR!;
  const markerDir = path.join(sandbox, "markers");
  const transcriptRoot = path.join(sandbox, "transcripts");
  fs.mkdirSync(markerDir, { recursive: true });
  fs.mkdirSync(transcriptRoot, { recursive: true });
  const effectsPath = path.join(sandbox, "effects.ndjson");
  const responsesPath = path.join(sandbox, "responses.ndjson");
  const controlPath = path.join(sandbox, "control.json");
  fs.writeFileSync(controlPath, JSON.stringify({ mode: "respond" }));

  // These launches never end, and each holds a worker slot of the project.
  // Recovery is under test here; admission has its own suites.
  fixtureState({ state }, () => setMachineWorkerLimit(64, { kind: "operator", via: "test" }, null));

  // #1870: parent and restarted children share the authoritative SQLite store.
  const registry = new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  const transcriptPath = path.join(transcriptRoot, "recipient.jsonl");
  fs.writeFileSync(transcriptPath, "{}\n");
  registry.reconcileConversations([{
    engine: "codex",
    path: transcriptPath,
    accountId: "fixture-recipient-account",
    launchProfile: emptyLaunchProfile({ cwd: sandbox }),
    turn: { state: "idle", source: "assistant", terminalAt: null },
    observedAt: "2026-09-05T08:00:00.000Z",
  }]);
  const recipientConversation = Object.values(registry.snapshot().conversations)[0]!;
  const recipient = {
    conversationId: recipientConversation.id,
    generationId: recipientConversation.generations.at(-1)!.id,
    transcriptPath,
  };
  /* The calling conversation: a launch receipt of its own, whose capability is
     what the MCP process presents. That is the identity the recovery contract
     binds to — server-derived, never something the arguments could say. */
  const callerReceipt = registry.beginSpawn("codex", sandbox, { cwd: sandbox, title: "Causal proof caller" });
  if (admittedCaller) {
    const callerPath = path.join(transcriptRoot, "caller.jsonl");
    fs.writeFileSync(callerPath, "{}\n");
    registry.completeSpawn(callerReceipt.launchId, { key: { engine: "codex", sessionId: "fixture-caller" },
      artifactPath: callerPath, cwd: sandbox, accountId: null, status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
  }
  const capability = registry.rotateSpawnCapabilityForReceipt(callerReceipt.launchId);
  const otherReceipt = registry.beginSpawn("codex", sandbox, { cwd: sandbox, title: "Causal proof other caller" });
  const otherCapability = registry.rotateSpawnCapabilityForReceipt(otherReceipt.launchId);

  /* One stable port for every generation of the controlled host, as the
     production Viewer has: an MCP process keeps its endpoint across a host
     restart, so a call after the restart reaches the production route rather
     than a dead port. */
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port;
  await probe.stop(true);
  const config = {
    portFile: path.join(sandbox, "host.port"),
    port,
    effectsPath,
    responsesPath,
    controlPath,
    markerDir,
    recipientGenerationId: recipient.generationId,
    transcriptRoot,
  };
  const configPath = path.join(sandbox, "host.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  /* The production spawn route enumerates the launch account's MCP servers by
     running the engine binary; the controlled runtime answers with none. */
  const codexBinary = path.join(sandbox, "codex");
  fs.writeFileSync(codexBinary, "#!/bin/sh\necho '[]'\n", { mode: 0o755 });

  let hosts = 0;
  const fixture: CausalFixture = {
    sandbox,
    state,
    environment,
    registry,
    recipient,
    caller: { conversationId: callerReceipt.conversationId, capability },
    effects: () => (fs.existsSync(effectsPath)
      ? fs.readFileSync(effectsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
      : []),
    responses: () => (fs.existsSync(responsesPath)
      ? fs.readFileSync(responsesPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { pathname: string; status: number; body: string })
      : []),
    control: (value) => fs.writeFileSync(controlPath, JSON.stringify(value)),
    marker: async (name, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      const file = path.join(markerDir, name);
      while (!fs.existsSync(file)) {
        if (Date.now() > deadline) throw new Error(`marker ${name} never appeared`);
        await Bun.sleep(5);
      }
    },
    release: () => fs.writeFileSync(path.join(markerDir, "release"), "1"),
    execute: () => fs.writeFileSync(path.join(markerDir, "execute"), "1"),
    resetMarkers: () => {
      for (const entry of fs.readdirSync(markerDir)) fs.rmSync(path.join(markerDir, entry), { force: true });
    },
    startHost: async () => {
      hosts += 1;
      fs.rmSync(config.portFile, { force: true });
      const child = ownFixtureChild(Bun.spawn([
        process.execPath,
        path.join(process.cwd(), "src", "lib", "mcp", "receiptStoreProbeChild.ts"),
        "http-host",
        configPath,
      ], {
        cwd: process.cwd(),
        env: {
          ...environment,
          LLV_SPAWN_TRANSPORT: "structured",
          LLV_RUNTIME_HOST_SOCKET: path.join(state, "runtime-host.sock"),
          LLV_CODEX_BINARY: codexBinary,
          NODE_ENV: "test",
        },
        stdout: "ignore",
        stderr: "pipe",
      }));
      const deadline = Date.now() + 20_000;
      while (!fs.existsSync(config.portFile)) {
        if (child.exitCode !== null) throw new Error(`host ${hosts} exited: ${await new Response(child.stderr).text()}`);
        if (Date.now() > deadline) { child.kill(9); throw new Error(`host ${hosts} never published its port`); }
        await Bun.sleep(10);
      }
      const port = Number(fs.readFileSync(config.portFile, "utf8"));
      return {
        process: child,
        origin: `http://127.0.0.1:${port}`,
        stderr: () => new Response(child.stderr).text(),
        stop: async () => { child.kill(); await Promise.race([child.exited, Bun.sleep(2_000)]); },
        kill: async () => { child.kill(9); await Promise.race([child.exited, Bun.sleep(2_000)]); },
      };
    },
    mcp: (options = {}) => startMcp({
      ...environment,
      LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${Number(fs.readFileSync(config.portFile, "utf8"))}`,
      ...(options.identified === false ? {} : { LLV_SPAWN_CAPABILITY: options.capability ?? (options.caller === "other" ? otherCapability : capability) }),
    }, options.name ?? "viewer-causal-proof"),
    registryFile: () => new AgentRegistry(path.join(state, "agent-registry.json"), undefined, undefined, { resolveBackendIdentity: true }).readOnlySnapshot(),
  };
  return fixture;
}

export function sendArguments(fixture: CausalFixture, clientRequestId: string, extra: Record<string, unknown> = {}) {
  return { clientRequestId, conversationId: fixture.recipient.conversationId, text: "hold the cutover until I say go", ...extra };
}

export function spawnArguments(fixture: CausalFixture, clientRequestId: string, extra: Record<string, unknown> = {}) {
  return { clientRequestId, cwd: fixture.sandbox, "prompt": "Inspect the fixture checkout.", title: "Causal proof launch", engine: "codex", ...extra };
}

export async function call(session: McpSession, name: "send_message" | "spawn_agent" | "list_unknown_launch_claims", args: Record<string, unknown>) {
  const input = session.nativeHook ? { ...args, nativeCallerProof: await session.nativeHook(name, args) } : args;
  const result = await session.client.callTool({ name, arguments: input });
  return result.structuredContent as Record<string, unknown> & { details?: Record<string, unknown> };
}

/** Erase just this fixture's downstream evidence while keeping caller authority
    and the independent MCP receipt. JSON is a rollback mirror since #1870. */
export function removeDownstreamEvidence(fixture: CausalFixture, tool: "send_message" | "spawn_agent", effect: Record<string, unknown>): void {
  const store = new SqliteAgentRegistryStore(defaultRegistrySqliteFilename(path.join(fixture.state, "agent-registry.json")), {
    initialSnapshot: () => fixture.registryFile(),
    normalize: normalizeRegistry,
  });
  try {
    store.mutate(registry => {
      if (tool === "send_message") {
        const operationId = String(effect.operationId);
        for (const [id, delivery] of Object.entries(registry.heldDeliveries)) {
          if (delivery.command.operationId === operationId) delete registry.heldDeliveries[id];
        }
        delete registry.deliveryOperationOwners[operationId];
      } else delete registry.receipts[String(effect.launchId)];
    });
  } finally {
    store.close();
  }
  const snapshot = fixture.registryFile();
  if (tool === "send_message") {
    expect(Object.values(snapshot.heldDeliveries).some(delivery => delivery.command.operationId === effect.operationId)).toBe(false);
    expect(snapshot.deliveryOperationOwners[String(effect.operationId)]).toBeUndefined();
  } else expect(snapshot.receipts[String(effect.launchId)]).toBeUndefined();
  expect(snapshot.receipts).not.toEqual({});
}

export function fixtureState<T>(fixture: Pick<CausalFixture, "state">, operation: () => T): T {
  const previous = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = fixture.state;
  try { return operation(); } finally { process.env.LLV_STATE_DIR = previous; }
}
