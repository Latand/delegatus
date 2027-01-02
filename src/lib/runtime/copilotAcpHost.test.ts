import { terminateStructuredHostTree } from "./structuredHostControl";
import { idleWindowFixture } from "./fixtures/idleEventWindow";
import { readHostExit, withHostStopOrigin } from "./hostExit";
import { fakeAgentMemory, fakeHostMemory } from "./fixtures/agentMemory";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { afterAll, describe, expect, test } from "bun:test";

import {
  COPILOT_NATIVE_MULTI_AGENT_TOOLS,
  CopilotAcpHost,
  copilotChildEnv,
  copilotMcpConfig,
  copilotTranscriptPath,
  type CopilotAcpHostOptions,
} from "./copilotAcpHost";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { DELEGATUS_COAUTHOR } from "@/lib/git/repositoryCommitIdentity";
import { mcpHttpAccessToken, MCP_HTTP_ACCESS_HEADER } from "@/lib/mcp/httpAccess";
import { fixtureForgeAccount, fixtureNoreply, seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";

import { FileRuntimeEventStore, type RuntimeEventStore } from "./eventStore";
import type { RuntimeEvent } from "./engineHost";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-copilot-acp-"));
const previousStateDir = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
seedForgeCommitAccount();
afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

class MemoryEventStore implements RuntimeEventStore {
  readonly events = new Map<string, RuntimeEvent[]>();
  load(sessionId: string): RuntimeEvent[] { return structuredClone(this.events.get(sessionId) ?? []); }
  append(sessionId: string, event: RuntimeEvent): void {
    const events = this.events.get(sessionId) ?? [];
    events.push(structuredClone(event));
    this.events.set(sessionId, events);
  }
}

type Rpc = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };

/**
 * A scripted `copilot --acp`. It answers `initialize`, `session/new`,
 * `session/load` and `session/close` itself; a `session/prompt` stays open
 * until the test ends it, or until `session/cancel` arrives, which it answers
 * with `end_turn` exactly as CLI 1.0.87 does.
 */
class FakeCopilot extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 424242;
  readonly signals: NodeJS.Signals[] = [];
  readonly inputs: Rpc[] = [];
  readonly prompts: Rpc[] = [];
  sessionId: string = crypto.randomUUID();
  sessionNewResult: Record<string, unknown> = { sessionId: this.sessionId };
  answerCancel = true;
  holdClose = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    let buffer = "";
    this.stdin.on("data", (chunk) => {
      buffer += String(chunk);
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) this.accept(JSON.parse(line) as Rpc);
        newline = buffer.indexOf("\n");
      }
    });
  }

  private accept(message: Rpc): void {
    this.inputs.push(message);
    if (message.method === "initialize") return this.reply(message.id!, { protocolVersion: 1, agentInfo: { name: "Copilot", version: "1.0.87" } });
    if (message.method === "session/new") return this.reply(message.id!, this.sessionNewResult);
    if (message.method === "session/load") {
      this.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed history" } });
      this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed answer" } });
      this.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "replayed reasoning" } });
      return this.reply(message.id!, {});
    }
    if (message.method === "session/close" && !this.holdClose) return this.reply(message.id!, {});
    if (message.method === "session/prompt") { this.prompts.push(message); return; }
    if (message.method === "session/cancel" && this.answerCancel) {
      const open = this.prompts.at(-1);
      if (open) queueMicrotask(() => this.reply(open.id!, { stopReason: "end_turn" }));
    }
  }

  reply(id: number | string, result: unknown): void { this.send({ jsonrpc: "2.0", id, result }); }
  reject(id: number | string, code = -32000, message = "fixture ACP failure"): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }
  update(update: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: this.sessionId, update } });
  }
  send(value: unknown): void { this.stdout.write(`${JSON.stringify(value)}\n`); }

  finishPrompt(stopReason = "end_turn"): void {
    const open = this.prompts.at(-1);
    if (!open) throw new Error("no prompt is open");
    this.reply(open.id!, { stopReason });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(signal);
    this.signalCode = signal;
    queueMicrotask(() => this.emit("close", null, signal));
    return true;
  }
}

function spawnInto(child: FakeCopilot, captured: { command?: string; args?: string[]; options?: SpawnOptionsWithoutStdio }) {
  return (command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
    captured.command = command;
    captured.args = args;
    captured.options = options;
    return child as unknown as ChildProcessWithoutNullStreams;
  };
}

/** Never a real process: a group signal is refused, so the host falls back
    to the fake child's own `kill`. */
const signalled: Array<{ pid: number; signal: NodeJS.Signals | number | undefined }> = [];
const refuseGroupSignal = (pid: number, signal?: NodeJS.Signals | number) => {
  signalled.push({ pid, signal });
  throw Object.assign(new Error("no such process"), { code: "ESRCH" });
};

function options(child: FakeCopilot, overrides: Partial<CopilotAcpHostOptions> = {}): CopilotAcpHostOptions & { captured: { command?: string; args?: string[]; options?: SpawnOptionsWithoutStdio } } {
  const captured: { command?: string; args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
  const home = fs.mkdtempSync(path.join(sandbox, "home-"));
  return {
    cwd: "/repo",
    copilotHome: home,
    binary: "copilot-fixture",
    eventStore: new MemoryEventStore(),
    viewerMcpServer: null,
    spawnProcess: spawnInto(child, captured),
    signalProcess: refuseGroupSignal as never,
    processIdentity: () => "fixture-start",
    shutdownGraceMs: 5,
    ...overrides,
    captured,
  };
}

async function until(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await predicate()) return;
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

test("invalid Copilot publication settings release the owned stage scratch before rejecting", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "llv-identity-scratch-"));
  let cleanups = 0;
  const setup = options(new FakeCopilot(), {
    env: { NODE_ENV: "test", LLV_PUBLICATION_EMAIL: "invalid" },
    releaseCleanup: () => { cleanups++; fs.rmSync(scratch, { recursive: true, force: true }); },
  });
  try {
    await expect(CopilotAcpHost.start(setup)).rejects.toThrow("Invalid agent publication identity");
    expect(setup.captured.options).toBeUndefined();
    expect(cleanups).toBe(1);
    expect(fs.existsSync(scratch)).toBe(false);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test.each(["fresh", "adopt"] as const)("Copilot %s binds repository authorship before child environment filtering", async launch => {
  const root = fs.mkdtempSync(path.join(sandbox, "copilot-repository-identity-"));
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const git = (args: string[], env: NodeJS.ProcessEnv = process.env) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const child = new FakeCopilot();
  try {
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.name", "Repository Fixture"]);
    git(["config", "user.email", "repo-fixture@example.invalid"]);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, NODE_ENV: "test", GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(root, "missing-global-config") };
    const opts = options(child, { cwd: repo, env });
    const host = launch === "fresh" ? await CopilotAcpHost.start(opts) : await CopilotAcpHost.adopt(child.sessionId, opts);
    const childEnv = opts.captured.options!.env as NodeJS.ProcessEnv;
    git(["commit", "--allow-empty", "-m", "copilot repository commit"], childEnv);
    expect(git(["log", "-1", "--format=%an%n%ae"])).toBe("Repository Fixture\n" + fixtureNoreply);
    const message = git(["log", "-1", "--format=%B"]);
    expect(message.split("\n").filter(line => line === DELEGATUS_COAUTHOR)).toHaveLength(1);
    await host.release();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("Copilot uses the owner login when Git has no name and preserves standalone machine privacy policy", async () => {
  const root = fs.mkdtempSync(path.join(sandbox, "copilot-machine-policy-"));
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const git = (args: string[], env: NodeJS.ProcessEnv = process.env) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  try {
    git(["init", "-q", "-b", "main"]);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, NODE_ENV: "test", GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: path.join(root, "missing-global-config") };
    const child = new FakeCopilot();
    const opts = options(child, { cwd: repo, env });
    const host = await CopilotAcpHost.start(opts);
    let childEnv = opts.captured.options!.env as NodeJS.ProcessEnv;
    expect(childEnv.GIT_AUTHOR_NAME).toBe(fixtureForgeAccount.login);
    git(["commit", "--allow-empty", "-m", "fallback commit"], childEnv);
    expect(git(["log", "-1", "--format=%an%n%ae"])).toBe([fixtureForgeAccount.login, fixtureNoreply].join("\n"));
    expect(git(["log", "-1", "--format=%B"]).split("\n").filter(line => line === DELEGATUS_COAUTHOR)).toHaveLength(1);
    await host.release();

    git(["config", "user.name", "Repository Fixture"]);
    git(["config", "user.email", "repo-fixture@example.invalid"]);
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { "privacy:check": "bun scripts/privacy-publication-gate.ts" } }));
    fs.mkdirSync(path.join(repo, "scripts"));
    fs.writeFileSync(path.join(repo, "scripts/privacy-known-value-fingerprints.json"), "{}\n");
    const privateChild = new FakeCopilot();
    const privateOpts = options(privateChild, { cwd: repo, env });
    const privateHost = await CopilotAcpHost.start(privateOpts);
    childEnv = privateOpts.captured.options!.env as NodeJS.ProcessEnv;
    expect(childEnv.GIT_AUTHOR_NAME).toBe(controllerCommitIdentityEnv().GIT_AUTHOR_NAME);
    git(["commit", "--allow-empty", "-m", "privacy policy commit"], childEnv);
    expect(git(["log", "-1", "--format=%an"])).toBe(controllerCommitIdentityEnv().GIT_AUTHOR_NAME!);
    expect(git(["log", "-1", "--format=%B"])).not.toContain(DELEGATUS_COAUTHOR);
    await privateHost.release();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function kinds(events: RuntimeEvent[] | undefined): string[] {
  return (events ?? []).map((event) => event.kind === "session-status" ? `status:${event.status}`
    : event.kind === "turn-ended" ? `turn-ended:${event.status}`
    : event.kind);
}

describe("CopilotAcpHost", () => {
  test("converts granted stdio MCP servers to local and preserves HTTP definitions", () => {
    const viewer = { command: "bun", args: ["viewer-mcp"], env: { LLV_STATE_DIR: "/isolated/state" } };
    expect(copilotMcpConfig(viewer, null, {
      telegram: { command: "bun", args: ["telegram-mcp"], env: { FIXTURE: "value" } },
    }, ["viewer", "telegram"]).mcpServers.telegram).toEqual({
      type: "local", command: "bun", args: ["telegram-mcp"], env: { FIXTURE: "value" }, tools: ["*"],
    });
    const http = { type: "http", url: "https://mcp.fixture.invalid/mcp", headers: { Authorization: "fixture" } };
    expect(copilotMcpConfig(viewer, null, { telegram: http }, ["viewer", "telegram"]).mcpServers.telegram).toEqual(http);
  });

  test("starts over ACP with the launch flags, strips credentials and attaches the Viewer MCP by file", async () => {
    const child = new FakeCopilot();
    const opts = options(child, {
      model: "gpt-5.4",
      effort: "xhigh",
      allowAll: true,
      viewerMcpServer: { command: "bun", args: ["/pkg/bin/mcp-server.mjs"], env: { LLV_STATE_DIR: "/state" } },
      env: {
        PATH: "/usr/bin",
        /* The launch writes its Git hooks under the home's cache. */
        HOME: fs.mkdtempSync(path.join(os.tmpdir(), "copilot-fixture-home-")),
        GH_TOKEN: "gh-token-must-not-pass",
        GITHUB_TOKEN: "github-token-must-not-pass",
        COPILOT_GITHUB_TOKEN: "copilot-token-must-not-pass",
        COPILOT_PROVIDER_BASE_URL: "http://provider.invalid",
        COPILOT_MODEL: "leaked-model",
        COPILOT_ALLOW_ALL: "true",
        LLV_SPAWN_CAPABILITY: "c".repeat(43),
      } as unknown as NodeJS.ProcessEnv,
    });
    const host = await CopilotAcpHost.start(opts);
    const args = opts.captured.args!;
    expect(opts.captured.command).toBe("copilot-fixture");
    expect(args.slice(0, 4)).toEqual(["--acp", "--no-auto-update", "-C", "/repo"]);
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "gpt-5.4"]);
    expect(args.slice(args.indexOf("--reasoning-effort"), args.indexOf("--reasoning-effort") + 2)).toEqual(["--reasoning-effort", "xhigh"]);
    expect(args).toContain("--disable-builtin-mcps");
    expect(args).toContain("--allow-all");
    expect(args).not.toContain("--session-id");
    const excluded = args.indexOf("--excluded-tools");
    expect(args.slice(excluded + 1, excluded + 1 + COPILOT_NATIVE_MULTI_AGENT_TOOLS.length)).toEqual([...COPILOT_NATIVE_MULTI_AGENT_TOOLS]);
    const env = opts.captured.options!.env!;
    expect(env.COPILOT_HOME).toBe(opts.copilotHome);
    expect(env.COPILOT_AUTO_UPDATE).toBe("false");
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "COPILOT_PROVIDER_BASE_URL", "COPILOT_MODEL", "COPILOT_ALLOW_ALL", "LLV_SPAWN_CAPABILITY"]) {
      expect(env[name]).toBeUndefined();
    }
    expect(opts.captured.options!.detached).toBe(true);
    /* The capability lives only in the 0600 file named by `@path`. */
    expect(args.join(" ")).not.toContain("c".repeat(43));
    const configArg = args[args.indexOf("--additional-mcp-config") + 1]!;
    expect(configArg.startsWith("@")).toBe(true);
    const configPath = configArg.slice(1);
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      mcpServers: {
        viewer: {
          type: "local",
          command: "bun",
          args: ["/pkg/bin/mcp-server.mjs"],
          tools: ["*"],
          env: { LLV_STATE_DIR: "/state", LLV_SPAWN_CAPABILITY: "c".repeat(43) },
        },
      },
    });
    expect(child.inputs.map((input) => input.method)).toEqual(["initialize", "session/new"]);
    expect(child.inputs[1]!.params).toEqual({ cwd: "/repo", mcpServers: [] });
    expect(host.identity).toEqual({
      sessionId: child.sessionId,
      path: copilotTranscriptPath(opts.copilotHome, child.sessionId),
    });
    expect(await host.health()).toMatchObject({ status: "idle", protocolVersion: "1.0.87", pid: child.pid, activeTurnRef: null });
    await host.release();
    expect(fs.existsSync(configPath)).toBe(false);
  });

  test("a catalogue persistence error does not fail session startup", async () => {
    const child = new FakeCopilot();
    child.sessionNewResult = {
      sessionId: child.sessionId,
      configOptions: [{ id: "model", category: "model", options: [{ value: "model.fixture" }] }],
    };
    const blockedState = path.join(sandbox, "state-is-a-file");
    fs.writeFileSync(blockedState, "fixture");
    const priorState = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = blockedState;
    const opts = options(child, { accountId: "fixture-account" });
    try {
      const host = await CopilotAcpHost.start(opts);
      expect((await host.health()).status).toBe("idle");
      await host.release();
    } finally {
      if (priorState === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = priorState;
    }
  });

  /* Runs the default Viewer attachment with the process environment and
     working directory a Docker install gives the Viewer, and hands back the
     document written for Copilot. */
  async function writtenViewerConfig(setup: { appRoot: string; home: string; env?: Record<string, string> }): Promise<Record<string, unknown>> {
    const names = ["HOME", "LLV_MCP_RUNTIME_ROOT", "LLV_MCP_TRANSPORT", "LLV_MCP_HTTP_URL", "LLV_TOKEN", "LLV_VIEWER_PORT", ...Object.keys(setup.env ?? {})];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const cwd = process.cwd();
    for (const name of names) delete process.env[name];
    Object.assign(process.env, { HOME: setup.home, LLV_MCP_TRANSPORT: "stdio", ...setup.env });
    process.chdir(setup.appRoot);
    try {
      const child = new FakeCopilot();
      const opts = options(child, {
        viewerMcpServer: undefined,
        env: { PATH: "/usr/bin", HOME: setup.home, LLV_SPAWN_CAPABILITY: "c".repeat(43) } as unknown as NodeJS.ProcessEnv,
      });
      const host = await CopilotAcpHost.start(opts);
      const args = opts.captured.args!;
      const written = JSON.parse(fs.readFileSync(args[args.indexOf("--additional-mcp-config") + 1]!.slice(1), "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
      await host.release();
      return written.mcpServers.viewer!;
    } finally {
      process.chdir(cwd);
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  function dockerShape(): { appRoot: string; home: string; hostLauncher: string } {
    const root = fs.mkdtempSync(path.join(sandbox, "docker-"));
    /* The image's package root, launcher included, as the Viewer sees it. */
    const appRoot = path.join(root, "app");
    fs.mkdirSync(path.join(appRoot, "bin"), { recursive: true });
    fs.writeFileSync(path.join(appRoot, "bin", "mcp-server.mjs"), "");
    /* The home the compose file mounts at the same path on both sides. */
    const home = path.join(root, "home");
    const hostLauncher = path.join(home, ".agents", "tools", "llv-mcp-runtime", "bin", "mcp-server.mjs");
    fs.mkdirSync(path.dirname(hostLauncher), { recursive: true });
    fs.writeFileSync(hostLauncher, "");
    return { appRoot, home, hostLauncher };
  }

  test("on a Docker install the stdio launcher is the host runtime, never the image's package root (#2052)", async () => {
    const shape = dockerShape();
    const viewer = await writtenViewerConfig(shape);
    expect(viewer).toMatchObject({ type: "local", command: "bun", args: [shape.hostLauncher], tools: ["*"] });
    expect(JSON.stringify(viewer.args)).not.toContain(shape.appRoot);
    expect((viewer.env as Record<string, string>).LLV_SPAWN_CAPABILITY).toBe("c".repeat(43));

    /* An explicit runtime root wins over the home default, as in install-mcp.sh. */
    const pinned = path.join(fs.mkdtempSync(path.join(sandbox, "runtime-")), "bin", "mcp-server.mjs");
    fs.mkdirSync(path.dirname(pinned), { recursive: true });
    fs.writeFileSync(pinned, "");
    const overridden = await writtenViewerConfig({ ...shape, env: { LLV_MCP_RUNTIME_ROOT: path.dirname(path.dirname(pinned)) } });
    expect(overridden.args).toEqual([pinned]);

    /* With no runtime published the package launcher is all there is. */
    fs.rmSync(shape.hostLauncher);
    const fallback = await writtenViewerConfig(shape);
    expect(fallback.args).toEqual([path.join(fs.realpathSync(shape.appRoot), "bin", "mcp-server.mjs")]);
  });

  test("with the default transport Copilot gets the shared endpoint and the capability header Claude sends", async () => {
    const viewer = await writtenViewerConfig({ ...dockerShape(), env: { LLV_MCP_TRANSPORT: "" } });
    expect(viewer).toEqual({
      type: "http",
      url: "http://127.0.0.1:8898/api/mcp",
      headers: { [VIEWER_SPAWN_CAPABILITY_HEADER]: "c".repeat(43) },
      tools: ["*"],
    });
    expect(viewer).not.toHaveProperty("command");
  });

  test("a keyed installation puts local MCP access only in Copilot's server definition", async () => {
    const key = crypto.randomBytes(32).toString("base64url");
    const viewer = await writtenViewerConfig({ ...dockerShape(), env: { LLV_MCP_TRANSPORT: "http", LLV_TOKEN: key, HOSTNAME: "127.0.0.1" } });
    const headers = viewer.headers as Record<string, string>;
    expect(headers[MCP_HTTP_ACCESS_HEADER] === mcpHttpAccessToken({ LLV_TOKEN: key })).toBe(true);
    expect(headers[VIEWER_SPAWN_CAPABILITY_HEADER]).toBe("c".repeat(43));
    expect(JSON.stringify(viewer).includes(key)).toBe(false);
    expect(viewer).not.toHaveProperty("env");
  });

  test.each(["0.0.0.0", "::", "192.0.2.10"])("a keyed %s bind keeps Copilot on stdio without an HTTP credential", async hostname => {
    const viewer = await writtenViewerConfig({ ...dockerShape(), env: {
      LLV_MCP_TRANSPORT: "http", LLV_TOKEN: crypto.randomBytes(32).toString("base64url"), HOSTNAME: hostname,
    } });
    expect(viewer).toMatchObject({ type: "local", command: "bun" });
    expect(viewer).not.toHaveProperty("url");
    expect(JSON.stringify(viewer)).not.toContain(MCP_HTTP_ACCESS_HEADER);
  });

  test("allowSubagents keeps the native sub-agent tools; a non-bypass profile omits --allow-all", async () => {
    const child = new FakeCopilot();
    const opts = options(child, { allowSubagents: true });
    const host = await CopilotAcpHost.start(opts);
    expect(opts.captured.args).not.toContain("--excluded-tools");
    expect(opts.captured.args).not.toContain("--allow-all");
    expect(opts.captured.args).not.toContain("--reasoning-effort");
    await host.release();
  });

  test("provider variables reach the child only through the explicit test instrument", () => {
    expect(() => copilotChildEnv({} as NodeJS.ProcessEnv, "/srv/copilot", { GH_TOKEN: "x" })).toThrow("not a provider variable");
    const env = copilotChildEnv({ COPILOT_PROVIDER_BASE_URL: "http://ignored" } as unknown as NodeJS.ProcessEnv, "/srv/copilot", {
      COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:1/v1",
      COPILOT_OFFLINE: "true",
    });
    expect(env.COPILOT_PROVIDER_BASE_URL).toBe("http://127.0.0.1:1/v1");
    expect(env.COPILOT_OFFLINE).toBe("true");
  });

  test("send starts a turn, maps updates to runtime events, and ends it on end_turn", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    await expect(host.send({ id: "entry-1", text: "hello" }, undefined, () => {
      throw new Error("fixture writer changed");
    })).rejects.toThrow("fixture writer changed");
    expect(child.prompts).toHaveLength(0);
    expect(host.agentControlState()).toMatchObject({ idle: true, turnId: null });
    const receipt = await host.send({ id: "entry-1", text: "hello" });
    expect(receipt.outcome).toBe("turn-started");
    const turnId = (receipt as { turnId: string }).turnId;
    expect(turnId.startsWith("copilot:")).toBe(true);
    await until(() => child.prompts.length === 1, "the prompt");
    expect(child.prompts[0]!.params).toEqual({ sessionId: child.sessionId, prompt: [{ type: "text", text: "hello" }] });
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
    /* A retried send of the same entry is idempotent and writes nothing. */
    expect(await host.send({ id: "entry-1", text: "hello" })).toEqual({ outcome: "turn-started", turnId });
    expect(child.prompts).toHaveLength(1);
    child.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi " } });
    child.update({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "bash", kind: "execute", status: "pending" });
    child.update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed" });
    child.update({ sessionUpdate: "usage_update", used: 10, size: 100 });
    child.finishPrompt("end_turn");
    await until(async () => (await host.health()).status === "idle", "idle");
    const events = (opts.eventStore as MemoryEventStore).events.get(child.sessionId);
    expect(kinds(events)).toEqual(["status:idle", "turn-started", "delta", "item", "item", "turn-ended:completed", "status:idle"]);
    expect(events!.find((event) => event.kind === "delta")).toMatchObject({ turnId, text: "Hi " });
    expect(events!.filter((event) => event.kind === "item").map((event) => (event as { phase: string }).phase)).toEqual(["started", "completed"]);
    await host.release();
  });

  test("quota rejection emits exhausted limits evidence and ends the turn as an error", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    try {
      await host.send({ id: "quota-failure", content: { text: "work", images: [] } } as never);
      await until(() => child.prompts.length === 1, "quota test prompt");
      const prompt = child.prompts[0]!;
      child.send({ jsonrpc: "2.0", id: prompt.id, error: { code: -32000, message: "Premium request quota exceeded" } });
      const store = opts.eventStore as MemoryEventStore;
      await until(() => store.events.get(child.sessionId)?.some((event) => event.kind === "turn-ended") ?? false, "quota error turn end");
      const events = store.events.get(child.sessionId) ?? [];
      expect(events.find((event) => event.kind === "limits")).toMatchObject({
        kind: "limits",
        snapshot: { engine: "copilot", exhausted: true, message: expect.stringMatching(/Premium request quota exceeded/) },
      });
      expect(events.find((event) => event.kind === "turn-ended")).toMatchObject({ kind: "turn-ended", status: "error" });
    } finally { await host.release(); }
  });

  test("a dispatch revoked during the start sync writes no prompt and releases the reservation", async () => {
    const child = new FakeCopilot();
    const store = new FileRuntimeEventStore(fs.mkdtempSync(path.join(sandbox, "start-")));
    const host = await CopilotAcpHost.start(options(child, { eventStore: store }));
    try {
      let allowed = true;
      const sending = host.send({ id: "revoked", text: "work" }, undefined, () => {
        if (!allowed) throw new Error("dispatch revoked");
      });
      allowed = false;
      await expect(sending).rejects.toThrow("dispatch revoked");
      expect(child.prompts).toHaveLength(0);
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(await host.send({ id: "next", text: "work" })).toMatchObject({ outcome: "turn-started" });
      expect(child.prompts).toHaveLength(1);
    } finally { await host.release(); }
  });

  test("a send while a prompt is in flight is refused stale-turn and writes nothing", async () => {
    const child = new FakeCopilot();
    const host = await CopilotAcpHost.start(options(child));
    await host.send({ id: "entry-1", text: "long task" });
    await until(() => child.prompts.length === 1, "the prompt");
    const written = child.inputs.length;
    expect(await host.send({ id: "entry-2", text: "second" })).toEqual({ outcome: "rejected", reason: "stale-turn" });
    await Bun.sleep(5);
    expect(child.inputs).toHaveLength(written);
    expect(child.prompts).toHaveLength(1);
    await host.release();
  });

  test("interrupt cancels and ends the turn interrupted even though the CLI answers end_turn", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    const receipt = await host.send({ id: "entry-1", text: "long task" }) as { turnId: string };
    await until(() => child.prompts.length === 1, "the prompt");
    await host.interrupt(receipt.turnId);
    expect(child.inputs.at(-1)).toMatchObject({ method: "session/cancel", params: { sessionId: child.sessionId } });
    expect(child.inputs.at(-1)!.id).toBeUndefined();
    expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
    const events = (opts.eventStore as MemoryEventStore).events.get(child.sessionId);
    expect(kinds(events)).toEqual(["status:idle", "turn-started", "turn-ended:interrupted", "status:idle"]);
    /* The interrupted host takes the next message at once. */
    expect((await host.send({ id: "entry-2", text: "new direction" })).outcome).toBe("turn-started");
    await until(() => child.prompts.length === 2, "the resent prompt");
    expect(child.prompts[1]!.params).toMatchObject({ prompt: [{ type: "text", text: "new direction" }] });
    await host.release();
  });

  test("interrupt past its bound throws and leaves the turn running", async () => {
    const child = new FakeCopilot();
    child.answerCancel = false;
    const host = await CopilotAcpHost.start(options(child, { interruptTimeoutMs: 20 }));
    const receipt = await host.send({ id: "entry-1", text: "long task" }) as { turnId: string };
    await until(() => child.prompts.length === 1, "the prompt");
    await expect(host.interrupt(receipt.turnId)).rejects.toThrow("did not stop within 20ms");
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: receipt.turnId });
    await host.release();
  });

  test("the third failed interrupt releases the host so recovery can adopt the session", async () => {
    const child = new FakeCopilot();
    child.answerCancel = false;
    const host = await CopilotAcpHost.start(options(child, { interruptTimeoutMs: 20 }));
    const receipt = await host.send({ id: "entry-1", text: "long task" }) as { turnId: string };
    await until(() => child.prompts.length === 1, "the prompt");
    await expect(host.interrupt(receipt.turnId)).rejects.toThrow("did not stop within 20ms");
    await expect(host.interrupt(receipt.turnId)).rejects.toThrow("did not stop within 20ms");
    await expect(host.interrupt(receipt.turnId)).rejects.toThrow("host released");
    expect(await host.health()).toMatchObject({ status: "dead", activeTurnRef: null });
    expect(child.signals).toContain("SIGTERM");
    expect(await host.send({ id: "entry-2", text: "retry after adoption" })).toEqual({ outcome: "rejected", reason: "dead-host" });
  });

  test("interrupt of a turn that is not running is a no-op", async () => {
    const child = new FakeCopilot();
    const host = await CopilotAcpHost.start(options(child));
    await host.interrupt("copilot:gone");
    expect(child.inputs.some((input) => input.method === "session/cancel")).toBe(false);
    await host.release();
  });

  test("interrupt during an open permission request answers it cancelled after session/cancel", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    const receipt = await host.send({ id: "entry-1", text: "run a command" }) as { turnId: string };
    await until(() => child.prompts.length === 1, "the prompt");
    child.send({ jsonrpc: "2.0", id: 9, method: "session/request_permission", params: { sessionId: child.sessionId, toolCall: { title: "rm -rf build" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });
    await until(async () => (await host.health()).status === "attention", "attention");
    await host.interrupt(receipt.turnId);
    const cancelAt = child.inputs.findIndex((input) => input.method === "session/cancel");
    const answerAt = child.inputs.findIndex((input) => input.id === 9 && input.method === undefined);
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(answerAt).toBeGreaterThan(cancelAt);
    expect(child.inputs[answerAt]).toEqual({ jsonrpc: "2.0", id: 9, result: { outcome: { outcome: "cancelled" } } });
    expect(await host.health()).toMatchObject({ status: "idle", pendingAttention: [], activeTurnRef: null });
    const events = (opts.eventStore as MemoryEventStore).events.get(child.sessionId)!;
    expect(events.filter((event) => event.kind === "attention-resolved")).toEqual([
      expect.objectContaining({ id: "copilot-permission:9", resolution: "turn-ended" }),
    ]);
    await host.release();
  });

  test("a permission request becomes attention and the answer carries the chosen option", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    await host.send({ id: "entry-1", text: "run a command" });
    await until(() => child.prompts.length === 1, "the prompt");
    child.send({
      jsonrpc: "2.0",
      id: 77,
      method: "session/request_permission",
      params: {
        sessionId: child.sessionId,
        toolCall: { title: "echo hi", kind: "execute" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow" },
          { optionId: "reject_once", kind: "reject_once", name: "Reject" },
        ],
      },
    });
    await until(async () => (await host.health()).status === "attention", "attention");
    const state = await host.health();
    expect(state.pendingAttention).toEqual(["copilot-permission:77"]);
    await expect(host.answer("copilot-permission:77", { optionId: "not-offered" })).rejects.toThrow("did not offer");
    await host.answer("copilot-permission:77", { decision: "accept" });
    expect(child.inputs.at(-1)).toEqual({ jsonrpc: "2.0", id: 77, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    expect(await host.health()).toMatchObject({ status: "active", pendingAttention: [] });
    child.finishPrompt();
    await until(async () => (await host.health()).status === "idle", "idle");
    const events = (opts.eventStore as MemoryEventStore).events.get(child.sessionId)!;
    expect(events.find((event) => event.kind === "attention")).toMatchObject({
      id: "copilot-permission:77",
      method: "session/request_permission",
      attention: { toolCall: { title: "echo hi", kind: "execute" } },
    });
    expect(events.find((event) => event.kind === "attention-resolved")).toMatchObject({ resolution: "answered" });
    await host.release();
  });

  test("a turn that ends with a permission still open resolves it as turn-ended", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    await host.send({ id: "entry-1", text: "run a command" });
    await until(() => child.prompts.length === 1, "the prompt");
    child.send({ jsonrpc: "2.0", id: 5, method: "session/request_permission", params: { sessionId: child.sessionId, toolCall: {}, options: [] } });
    await until(async () => (await host.health()).status === "attention", "attention");
    child.finishPrompt("end_turn");
    await until(async () => (await host.health()).status === "idle", "idle");
    const events = (opts.eventStore as MemoryEventStore).events.get(child.sessionId)!;
    expect(events.find((event) => event.kind === "attention-resolved")).toMatchObject({ id: "copilot-permission:5", resolution: "turn-ended" });
    await host.release();
  });

  test("adopt passes model and effort again, loads the session, and does not re-emit the replay", async () => {
    const child = new FakeCopilot();
    const store = new MemoryEventStore();
    store.append(child.sessionId, { kind: "session-status", status: "idle", seq: 1 });
    store.append(child.sessionId, { kind: "turn-started", turnId: "copilot:1-dead", seq: 2 });
    const opts = options(child, { model: "claude-sonnet-5", effort: "high", eventStore: store, initialEventCursor: 2 });
    const host = await CopilotAcpHost.adopt(child.sessionId, opts);
    expect(opts.captured.args).toContain("claude-sonnet-5");
    expect(opts.captured.args!.slice(opts.captured.args!.indexOf("--reasoning-effort"), opts.captured.args!.indexOf("--reasoning-effort") + 2)).toEqual(["--reasoning-effort", "high"]);
    expect(child.inputs.map((input) => input.method)).toEqual(["initialize", "session/load"]);
    expect(child.inputs[1]!.params).toEqual({ sessionId: child.sessionId, cwd: "/repo", mcpServers: [] });
    const events = store.events.get(child.sessionId)!;
    /* The turn the previous process left running ended with it; the replayed
       history produced no delta or item. */
    expect(kinds(events)).toEqual(["status:idle", "turn-started", "turn-ended:error", "status:idle"]);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(host.identity.sessionId).toBe(child.sessionId);
    await host.release();
  });

  test.each(["expiry", "delivery", "prompt"] as const)("a held close loses stop authority on %s", async change => {
    signalled.length = 0;
    const child = new FakeCopilot();
    child.holdClose = true;
    const host = await CopilotAcpHost.start(options(child));
    const deadline = new AbortController();
    const fallback: string[] = [];
    let delivery = false;
    const stop = terminateStructuredHostTree({ kind: "structured", pid: child.pid, startIdentity: "fixture-start",
      bootEpoch: "fixture-boot", engine: "copilot", sessionId: child.sessionId, conversationId: null,
      seat: false, turnBusy: false, owned: true, lastActiveAt: null }, {
      releaseSignal: deadline.signal, pidAlive: () => !child.signalCode, processIdentity: () => "fixture-start",
      bootEpoch: () => "fixture-boot", ppidMap: () => new Map(), processGroupId: () => null, protectedPids: () => new Set(),
      keepReleasedScopes: true, retireRegistryEntry: () => false, deadlineMs: 1,
      authorize: () => delivery ? { status: 409, error: "delivery assigned" } : null,
      terminateOwnedHost: (_key, expected, authorize) => host.releaseIfOwned(expected, authorize),
      signal: (_pid, signal) => { fallback.push(signal); },
    });
    try {
      await until(() => child.inputs.some(message => message.method === "session/close"), "held close");
      const close = child.inputs.find(message => message.method === "session/close")!;
      if (change === "expiry") deadline.abort();
      if (change === "delivery") delivery = true;
      else expect(await host.send({ id: "after-close", text: "new work" })).toMatchObject({ outcome: "turn-started" });
      child.reply(close.id!, {});
      expect(await stop).toMatchObject({ ok: false, status: 409 });
      expect(child.stdin.writableEnded).toBe(false);
      expect([child.signals, signalled, fallback]).toEqual([[], [], []]);
      if (!delivery) {
        expect((await host.health()).activeTurnRef).toBeTruthy();
        child.finishPrompt();
        await until(async () => (await host.health()).activeTurnRef === null, "normal prompt completion");
      }
    } finally {
      child.holdClose = false;
      await host.release();
    }
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  test("release closes the session, then signals the recorded process group", async () => {
    signalled.length = 0;
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    await host.release();
    expect(child.inputs.at(-1)).toMatchObject({ method: "session/close", params: { sessionId: child.sessionId } });
    expect(signalled[0]).toEqual({ pid: -child.pid, signal: "SIGTERM" });
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(await host.health()).toMatchObject({ status: "unhosted", pid: null });
    expect(await host.send({ id: "late", text: "x" })).toEqual({ outcome: "rejected", reason: "dead-host" });
  });

  test("a child that exits on its own reports the host dead and fails the running turn", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    await host.send({ id: "entry-1", text: "long" });
    await until(() => child.prompts.length === 1, "the prompt");
    child.emit("close", 1, null);
    await until(async () => (await host.health()).status === "dead", "dead");
    expect(kinds((opts.eventStore as MemoryEventStore).events.get(child.sessionId)).slice(-2)).toEqual(["turn-ended:error", "status:dead"]);
  });

  test("materialization evidence reads the first user.message from the transcript", async () => {
    const child = new FakeCopilot();
    const opts = options(child);
    const host = await CopilotAcpHost.start(opts);
    expect((await host.sessionMaterializationEvidence("spawn_message_x")).state).toBe("absent");
    fs.mkdirSync(path.dirname(host.identity.path), { recursive: true });
    fs.writeFileSync(host.identity.path, `${JSON.stringify({ type: "session.start", data: {} })}\n${JSON.stringify({ type: "user.message", data: { content: "hi" } })}\n`);
    expect(await host.sessionMaterializationEvidence("spawn_message_x")).toEqual({ state: "materialized" });
    await host.release();
  });
});

test("Copilot host records injected OOM SIGKILL on its terminal row", async () => {
  const memory = fakeAgentMemory();
  const child = new FakeCopilot();
  const config = options(child);
  const host = await CopilotAcpHost.start({ ...config, memoryCell: memory.cell, spawnProcess: config.spawnProcess });
  try {
    expect(config.captured.args).toContain("OOMPolicy=continue");
    memory.kill();
    child.emit("exit", null, "SIGKILL");
    expect((await host.health()).status).toBe("dead");
    expect((await host.health()).memory?.lastKill?.fatal).toBe(true);
    child.emit("close", null, "SIGKILL");
    expect((await host.health()).status).toBe("dead");
    expect((await host.health()).memory?.lastKill?.fatal).toBe(true);
  } finally { await host.release(); memory.dispose(); }
});


test("forced scope preserves Copilot admission diagnostics before initialize", async () => {
  const memory = fakeAgentMemory({ mode: "scope", admissionFailure: true });
  const child = new FakeCopilot();
  child.stdin.removeAllListeners("data");
  const config = options(child, { memoryCell: memory.cell });
  const base = config.spawnProcess!;
  config.spawnProcess = (...args) => {
    const process = base(...args);
    setTimeout(() => { child.stderr.write("Failed to create bus connection: Connection refused"); child.emit("exit", 1, null); child.emit("close", 1, null); }, 1);
    return process;
  };
  try { await expect(CopilotAcpHost.start(config)).rejects.toThrow("Failed to create bus connection: Connection refused"); }
  finally { memory.dispose(); }
});

for (const mechanism of ["scope", "watchdog"] as const) for (const platform of ["linux", "darwin"] as const) for (const reused of [false, true]) test(`Copilot fatal ${mechanism} exit on ${platform} skips group cleanup after root ${reused ? "reuse" : "disappearance"}`, async () => {
  const child = new FakeCopilot();
  const memory = fakeHostMemory(child.pid, platform, mechanism);
  const groupSignals: number[] = [];
  const host = await CopilotAcpHost.start(options(child, { memoryCell: memory.cell, processIdentity: memory.processIdentity,
    shutdownGraceMs: 2, signalProcess: (pid) => { groupSignals.push(pid); } }));
  try {
    memory.kill();
    memory.rootExit(reused);
    child.signalCode = "SIGKILL";
    child.emit("exit", null, "SIGKILL");
    expect((await host.health()).memory?.lastKill?.fatal).toBe(true);
    await host.release();
    await Bun.sleep(5);
    child.emit("close", null, "SIGKILL");
    expect(memory.signals).toEqual(mechanism === "watchdog"
      ? platform === "linux" ? [child.pid + 2, child.pid + 1] : [child.pid + 2, child.pid + 1, child.pid]
      : []);
    expect(memory.scopeReaps).toHaveLength(mechanism === "scope" ? 1 : 0);
    expect(groupSignals).toEqual([]);
    expect(child.signals).toEqual([]);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
  } finally { child.emit("close", null, "SIGKILL"); await host.release(); memory.dispose(); }
});

for (const ending of ["release", "external"] as const) test(`Copilot host exit observer retains ${ending} source during cleanup`, async () => {
  const child = new FakeCopilot();
  const host = await CopilotAcpHost.start(options(child, { processIdentity: () => `fixture-copilot-exit-${ending}` }));
  const process = (await host.health()).exitProcess!;
  try {
    if (ending === "release") await withHostStopOrigin({ path: "kill-action", operationId: "kill-fixture-operation" }, () => host.release());
    else { child.emit("exit", null, "SIGKILL"); child.emit("close", null, "SIGKILL"); }
    expect(readHostExit(process)?.exit?.signal).toBe(ending === "release" ? "SIGTERM" : "SIGKILL");
    expect(readHostExit(process)?.stop?.operationId ?? null).toBe(ending === "release" ? "kill-fixture-operation" : null);
    expect((await host.health()).exitProcess).toEqual(process);
  } finally { await host.release(); }
});


test("Copilot child environments keep the production scratch and evidence allocations", async () => {
  const { materializeStructuredHostAccess } = await import("./structuredSpawn");
  const access = materializeStructuredHostAccess(false, { ...process.env }, null, sandbox);
  try {
    const env = copilotChildEnv(access.env, path.join(sandbox, "home"));
    expect(env.TMPDIR).toBe(path.join(access.scratchDirectory!, "tmp"));
    expect(env.LLV_EVIDENCE_DIR).toBe(access.env.LLV_EVIDENCE_DIR);
    expect(fs.statSync(env.LLV_EVIDENCE_DIR!).isDirectory()).toBeTrue();
  } finally { access.cleanup(); }
});


test("heap counters observe events and subscriber queues without consuming them", async () => {
  const host = await CopilotAcpHost.start(options(new FakeCopilot()));
  const before = host.heapAttribution();
  const stop = host.onStateChange(() => {});
  const stream = host.attach(0)[Symbol.asyncIterator]();
  try {
    expect(before.engine).toBe("copilot");
    expect(before.events).toBeGreaterThan(0);
    expect(host.heapAttribution()).toMatchObject({ events: before.events,
      eventSubscribers: before.eventSubscribers + 1, stateSubscribers: before.stateSubscribers + 1,
      queuedEvents: before.queuedEvents + before.events });
    await stream.next();
    expect(host.heapAttribution().queuedEvents).toBe(before.queuedEvents + before.events - 1);
    await stream.return?.();
    stop();
    expect(host.heapAttribution()).toMatchObject({ eventSubscribers: before.eventSubscribers, stateSubscribers: before.stateSubscribers });
  } finally { stop(); await stream.return?.(); await host.release(); }
});

test("native Copilot completion keeps ACP request custody until the original response", async () => {
  const child = new FakeCopilot();
  const host = await CopilotAcpHost.start(options(child));
  try {
    await host.send({ id: "central-first", text: "first" });
    const first = host.agentStateMemory().activeTurnRef!;
    expect(host.reconcileAgentStateTerminal("older-ref", null, 1000)).toBe(false);
    expect(host.reconcileAgentStateTerminal(first, "native-prompt", 1000)).toBe(true);
    expect(host.agentStateMemory().activeTurnRef).toBeNull();
    expect(await host.send({ id: "central-second", text: "second" })).toMatchObject({ outcome: "rejected", reason: "stale-turn" });
    expect(child.prompts).toHaveLength(1);
    child.reply(child.prompts[0]!.id!, { stopReason: "end_turn" });
    let secondReceipt: Awaited<ReturnType<typeof host.send>> | undefined;
    await until(async () => {
      secondReceipt = await host.send({ id: "central-second", text: "second" });
      return secondReceipt.outcome === "turn-started";
    }, "original ACP response to release prompt custody");
    expect(secondReceipt).toMatchObject({ outcome: "turn-started" });
    const second = host.agentStateMemory().activeTurnRef;
    expect(second).not.toBe(first);
    expect(child.prompts).toHaveLength(2);
    expect(host.reconcileAgentStateTerminal(first, "native-prompt", 1000)).toBe(false);
  } finally { await host.release(); }
});

test("ACP error and cancelled replies release only their own outstanding request", async () => {
  const child = new FakeCopilot();
  child.answerCancel = false;
  const host = await CopilotAcpHost.start(options(child, { interruptTimeoutMs: 20 }));
  try {
    await host.send({ id: "error-first", text: "first" });
    const first = child.prompts[0]!;
    child.reject(first.id!);
    await until(() => host.agentStateMemory().activeTurnRef === null, "failed prompt settlement");
    expect(await host.send({ id: "error-second", text: "second" })).toMatchObject({ outcome: "turn-started" });
    const second = child.prompts[1]!;
    await expect(host.interrupt(host.agentStateMemory().activeTurnRef!)).rejects.toThrow("did not stop");
    expect(await host.send({ id: "blocked-after-cancel", text: "blocked" })).toMatchObject({ outcome: "rejected", reason: "stale-turn" });
    expect(child.prompts).toHaveLength(2);
    child.reply(second.id!, { stopReason: "cancelled" });
    let thirdReceipt: Awaited<ReturnType<typeof host.send>> | undefined;
    await until(async () => {
      thirdReceipt = await host.send({ id: "after-cancel", text: "third" });
      return thirdReceipt.outcome === "turn-started";
    }, "cancelled ACP response to release prompt custody");
    expect(thirdReceipt).toMatchObject({ outcome: "turn-started" });
    expect(child.prompts).toHaveLength(3);
  } finally { await host.release(); }
});

test.each(["memory", "file"])("a settled host releases idle events, replays to subscribers and refills on its next turn (%s)", async kind => {
  const directory = kind === "file" ? fs.mkdtempSync(path.join(os.tmpdir(), "host-refill-")) : undefined;
  const fileStore = directory ? new class extends FileRuntimeEventStore {
    scanCalls = 0;
    override async scan(threadId: string, visit: (event: RuntimeEvent) => void): Promise<number> {
      this.scanCalls += 1;
      return super.scan(threadId, visit);
    }
  }(directory) : undefined;
  const eventStore = fileStore ?? new MemoryEventStore();
  const host = await CopilotAcpHost.start(options(new FakeCopilot(), { eventStore }));
  const idle = idleWindowFixture(host);
  try {
    const count = host.heapAttribution().events;
    expect(count).toBeGreaterThan(0);
    expect(await host.releaseIdleEventWindow(() => false)).toBeFalse();
    expect(await host.releaseIdleEventWindow(() => true)).toBeTrue();
    expect(host.heapAttribution().events).toBe(0);
    const stream = host.attach(0)[Symbol.asyncIterator]();
    try {
      for (let index = 0; index < count; index++) expect((await stream.next()).done).toBeFalse();
      expect(host.heapAttribution().events).toBeGreaterThan(0);
    } finally { await stream.return?.(); }
    if (kind === "file") expect(fileStore?.scanCalls).toBe(1);
    expect(await host.releaseIdleEventWindow(() => true)).toBeTrue();
    await host.send({ id: "next-idle-turn", text: "continue" });
    expect(host.heapAttribution().events).toBeGreaterThan(0);
    if (kind === "file") expect(fileStore?.scanCalls).toBe(2);
  } finally {
    idle.cleanup(); await host.release();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("ACP output is previewed only in the retained window and replay keeps its terminal outcome", async () => {
  const child = new FakeCopilot();
  const eventStore = new MemoryEventStore();
  const host = await CopilotAcpHost.start(options(child, { eventStore }));
  try {
    child.update({ sessionUpdate: "tool_call_update", toolCallId: "large-output", status: "failed", rawOutput: "output".repeat(10_000) });
    const stored = eventStore.load(child.sessionId);
    expect(JSON.stringify(stored)).toContain("output".repeat(10_000));
    const stream = host.attach(0)[Symbol.asyncIterator]();
    try {
      const replay: RuntimeEvent[] = [];
      for (let index = 0; index < stored.length; index++) replay.push((await stream.next()).value as RuntimeEvent);
      expect(replay.at(-1)).toMatchObject({ phase: "completed", item: { status: "failed", toolCallId: "large-output", rawOutput: expect.stringContaining("[truncated; original UTF-8 bytes: 60000;") } });
      expect(host.heapAttribution()).toMatchObject({ trimmedEvents: 1 });
    } finally { await stream.return?.(); }
  } finally { await host.release(); }
});


test.each(["start", "adopt"])("live reasoning refreshes Copilot silence without answering after %s", async mode => {
  let now = Date.parse("2026-11-01T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
  const child = new FakeCopilot(); child.sessionId = `reasoning-${mode}`; child.sessionNewResult = { sessionId: child.sessionId };
  const store = new MemoryEventStore();
  const opts = options(child, { eventStore: store, turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } });
  const host = mode === "adopt" ? await CopilotAcpHost.adopt(child.sessionId, opts) : await CopilotAcpHost.start(opts);
  try {
    await host.send({ id: "reasoning-request", text: "reason through the request" });
    now += 14 * 60_000;
    child.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Fresh reasoning" } });
    await Promise.resolve();
    now += 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "active" });
    expect(store.load(child.sessionId).filter(event => event.kind === "delta" || event.kind === "turn-ended")).toEqual([]);
    now += 14 * 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "dead" });
    expect(store.load(child.sessionId).some(event => event.kind === "item" && (event.item as { reason?: string }).reason === "turn-silence-timeout")).toBe(true);
  } finally { await host.release(); }
});

test.each(["foreign-session", "empty", "writer"])("Copilot reasoning cannot renew silence from %s", async mode => {
  let now = Date.parse("2026-11-01T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
  const child = new FakeCopilot(); child.sessionId = `fenced-reasoning-${mode}`; child.sessionNewResult = { sessionId: child.sessionId };
  const store = new MemoryEventStore();
  const host = await CopilotAcpHost.start(options(child, { eventStore: store,
    turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } }));
  try {
    await host.send({ id: "reasoning-request", text: "reason through the request" });
    now += 14 * 60_000;
    if (mode === "writer") host.setWriterFence(() => false);
    child.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: mode === "foreign-session" ? "other-session" : child.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: mode === "empty" ? " " : "Unowned reasoning" } } } });
    await Promise.resolve();
    host.setWriterFence(() => true);
    now += 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "dead" });
  } finally { await host.release(); }
});


const updateFences = ["start", "adopt"].flatMap(mode => ["foreign-session", "missing-session", "writer"].map(fence => ({ mode, fence })));
for (const { mode, fence } of updateFences) test(`unowned Copilot text and tool starts leave silence unchanged: ${mode}/${fence}`, async () => {
  for (const kind of ["agent_message_chunk", "tool_call"] as const) {
    let now = Date.parse("2026-11-02T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
    const child = new FakeCopilot(); child.sessionId = "fenced-update"; child.sessionNewResult = { sessionId: child.sessionId };
    const store = new MemoryEventStore();
    const opts = options(child, { eventStore: store, turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } });
    const host = mode === "adopt" ? await CopilotAcpHost.adopt(child.sessionId, opts) : await CopilotAcpHost.start(opts);
    try {
      await host.send({ id: "owned-request", text: "current request" });
      const before = store.load(child.sessionId);
      now += 14 * 60_000;
      if (fence === "writer") host.setWriterFence(() => false);
      child.send({ jsonrpc: "2.0", method: "session/update", params: {
        ...(fence === "missing-session" ? {} : { sessionId: fence === "foreign-session" ? "foreign-session" : child.sessionId }),
        update: kind === "tool_call" ? { sessionUpdate: kind, toolCallId: "foreign-tool", status: "in_progress" }
          : { sessionUpdate: kind, content: { type: "text", text: "Unowned text" } } } });
      await Promise.resolve();
      host.setWriterFence(() => true);
      expect(store.load(child.sessionId)).toEqual(before);
      now += 60_000; await deadline!();
      expect(await host.health()).toMatchObject({ status: "dead" });
    } finally { await host.release(); }
  }
});

for (const { mode, fence } of updateFences) test(`unowned Copilot tool completion preserves the owned wait: ${mode}/${fence}`, async () => {
  let now = Date.parse("2026-11-02T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
  const child = new FakeCopilot(); child.sessionId = "owned-completion"; child.sessionNewResult = { sessionId: child.sessionId };
  const store = new MemoryEventStore();
  const opts = options(child, { eventStore: store, turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } });
  const host = mode === "adopt" ? await CopilotAcpHost.adopt(child.sessionId, opts) : await CopilotAcpHost.start(opts);
  try {
    await host.send({ id: "owned-request", text: "run a long tool" });
    child.update({ sessionUpdate: "tool_call", toolCallId: "owned-tool", status: "in_progress" });
    await Promise.resolve();
    const before = store.load(child.sessionId);
    now += 14 * 60_000;
    if (fence === "writer") host.setWriterFence(() => false);
    child.send({ jsonrpc: "2.0", method: "session/update", params: {
      ...(fence === "missing-session" ? {} : { sessionId: fence === "foreign-session" ? "foreign-session" : child.sessionId }),
      update: { sessionUpdate: "tool_call_update", toolCallId: "owned-tool", status: "completed" } } });
    await Promise.resolve();
    host.setWriterFence(() => true);
    expect(store.load(child.sessionId)).toEqual(before);
    now += 15 * 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "active" });
    child.update({ sessionUpdate: "tool_call_update", toolCallId: "owned-tool", status: "completed" });
    await Promise.resolve();
    expect(store.load(child.sessionId).at(-1)).toMatchObject({ kind: "item", phase: "completed", item: { toolCallId: "owned-tool" } });
    now += 15 * 60_000 - 1; await deadline!();
    expect(await host.health()).toMatchObject({ status: "active" });
    now++; await deadline!();
    expect(await host.health()).toMatchObject({ status: "dead" });
  } finally { await host.release(); }
});


for (const { mode, fence } of updateFences) test(`unowned Copilot permission cannot hold silence: ${mode}/${fence}`, async () => {
  let now = Date.parse("2026-11-02T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
  const child = new FakeCopilot(); child.sessionId = "owned-permission"; child.sessionNewResult = { sessionId: child.sessionId };
  const store = new MemoryEventStore();
  const opts = options(child, { eventStore: store, turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } });
  const host = mode === "adopt" ? await CopilotAcpHost.adopt(child.sessionId, opts) : await CopilotAcpHost.start(opts);
  try {
    await host.send({ id: "owned-request", text: "current request" });
    const before = store.load(child.sessionId);
    now += 14 * 60_000;
    if (fence === "writer") host.setWriterFence(() => false);
    child.send({ jsonrpc: "2.0", id: 91, method: "session/request_permission", params: {
      ...(fence === "missing-session" ? {} : { sessionId: fence === "foreign-session" ? "foreign-session" : child.sessionId }),
      toolCall: { toolCallId: "foreign-tool" }, options: [{ optionId: "allow_once", kind: "allow_once" }] } });
    await Promise.resolve();
    host.setWriterFence(() => true);
    if (fence === "writer") expect(child.inputs.find(input => input.id === 91)).toBeUndefined();
    else expect(child.inputs.find(input => input.id === 91)).toEqual({ jsonrpc: "2.0", id: 91, result: { outcome: { outcome: "cancelled" } } });
    expect(store.load(child.sessionId)).toEqual(before);
    expect((await host.health()).pendingAttention).toEqual([]);
    now += 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "dead" });
  } finally { await host.release(); }
});

test("an owned Copilot permission holds silence until its answer", async () => {
  let now = Date.parse("2026-11-02T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
  const child = new FakeCopilot(); child.sessionId = "live-permission"; child.sessionNewResult = { sessionId: child.sessionId };
  const host = await CopilotAcpHost.start(options(child, { turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } }));
  try {
    await host.send({ id: "owned-request", text: "current request" });
    child.send({ jsonrpc: "2.0", id: 92, method: "session/request_permission", params: { sessionId: child.sessionId,
      toolCall: {}, options: [{ optionId: "allow_once", kind: "allow_once" }] } });
    await Promise.resolve();
    now += 30 * 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "attention", pendingAttention: ["copilot-permission:92"] });
    await host.answer("copilot-permission:92", "allow_once");
    now += 15 * 60_000 - 1; await deadline!();
    expect(await host.health()).toMatchObject({ status: "active" });
    now++; await deadline!();
    expect(await host.health()).toMatchObject({ status: "dead" });
  } finally { await host.release(); }
});
