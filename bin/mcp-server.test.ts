import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { seatMcpHealth } from "../src/lib/monitor/seatMcpHealth";
import { mcpLauncherImports } from "../src/runtime-host/mcpRuntimeRelease";
import { appDirIn } from "./appDir.mjs";
import { headlessCodexThreadConfig } from "../src/lib/codexHeadlessConfig";

const sandboxes: string[] = [];

for (const runtime of ["node", "bun"]) {
  test(`${runtime} MCP EOF reaps a child that ignores EOF and TERM without touching a live session`, async () => {
    const { root, launcher } = installedPackage(`
      const fs = await import("node:fs");
      process.stdin.resume();
      process.on("SIGTERM", () => {});
      fs.writeFileSync(process.env.LLV_TEST_PID, String(process.pid));
      setInterval(() => {}, 1000);
    `);
    const pidFile = path.join(root, "child.pid");
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith("LLV_") && !key.startsWith("DELEGATUS_")));
    const launcherProcess = spawn(Bun.which(runtime)!, [launcher], {
      cwd: root,
      env: { ...environment, NODE_ENV: "test", HOME: root, XDG_CONFIG_HOME: root, LLV_STATE_DIR: path.join(root, "state"),
        LLV_BUN_EXECUTABLE: process.execPath, LLV_TEST_PID: pidFile },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let childPid: number | undefined;
    const alive = (pid: number) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    try {
      const readyDeadline = Date.now() + 5000;
      while (!fs.existsSync(pidFile) && Date.now() < readyDeadline) await Bun.sleep(10);
      childPid = Number(fs.readFileSync(pidFile, "utf8"));
      // Silence alone must never retire a connected client.
      await Bun.sleep(2500);
      expect(alive(childPid)).toBe(true);
      expect(launcherProcess.exitCode).toBeNull();
      launcherProcess.stdin.end();
      const deadline = Date.now() + 4000;
      while ((launcherProcess.exitCode === null || alive(childPid)) && Date.now() < deadline) await Bun.sleep(10);
      expect(alive(childPid)).toBe(false);
      expect(launcherProcess.exitCode).toBe(0);
    } finally {
      // Only the PIDs this fixture started and recorded are eligible.
      if (childPid && alive(childPid)) process.kill(childPid, "SIGKILL");
      if (launcherProcess.exitCode === null && launcherProcess.signalCode === null) launcherProcess.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        if (launcherProcess.exitCode !== null || launcherProcess.signalCode !== null) resolve();
        else launcherProcess.once("exit", () => resolve());
      });
    }
  }, 15_000);
}

// The keeper deliberately retains the MCP input writer after its agent dies.
// This exercises kernel/process ownership independently of transport EOF.
for (const runtime of ["node", "bun"]) {
  for (const mode of ["stdio", "native-hook"]) {
    for (const target of ["agent", "launcher"]) {
      test.skipIf(process.platform !== "linux")(`${runtime} ${mode} reaps its bundle after ${target} hard death with inherited stdin`, async () => {
        const { root, launcher } = installedPackage(`
          const fs = await import("node:fs");
          process.stdin.resume(); process.on("SIGTERM", () => {});
          fs.writeFileSync(process.env.LLV_TEST_PID, String(process.pid));
          setInterval(() => {}, 1000);
        `);
        const pidsFile = path.join(root, "owned.json");
        const bundleFile = path.join(root, "bundle.pid");
        const ownerFile = path.join(root, "owner.mjs");
        fs.writeFileSync(ownerFile, `
          import { spawn } from "node:child_process";
          import fs from "node:fs";
          const launcher = spawn(${JSON.stringify(Bun.which(runtime))}, ${JSON.stringify([launcher, ...(mode === "native-hook" ? ["--native-caller-hook"] : [])])}, { stdio: ["pipe", "ignore", "inherit"] });
          const keeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", launcher.stdin, "ignore"] });
          fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ launcher: launcher.pid, keeper: keeper.pid }));
          setInterval(() => {}, 1000);
        `);
        const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("LLV_") && !key.startsWith("DELEGATUS_")));
        const owner = spawn(process.execPath, [ownerFile], { cwd: root, env: {
          ...environment, NODE_ENV: "test", HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root,
          LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
          LLV_BUN_EXECUTABLE: process.execPath, LLV_TEST_PID: bundleFile,
        }, stdio: ["ignore", "ignore", "pipe"] });
        const identities = new Map<number, string>();
        const identity = (pid: number) => {
          try { const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ");
            return ["Z", "X"].includes(stat[0]!) ? null : stat[19]!;
          } catch { return null; }
        };
        const record = (pid: number) => { const value = identity(pid); if (value) identities.set(pid, value); return pid; };
        const alive = (pid: number) => identities.has(pid) && identity(pid) === identities.get(pid);
        const until = async (condition: () => boolean, ms: number) => {
          const end = Date.now() + ms;
          while (!condition() && Date.now() < end) await Bun.sleep(10);
          expect(condition()).toBe(true);
        };
        let diagnostics = "";
        owner.stderr?.on("data", chunk => { diagnostics += String(chunk); });
        record(owner.pid!);
        try {
          await until(() => fs.existsSync(pidsFile), 5_000);
          const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8")) as { launcher: number; keeper: number };
          record(pids.launcher); record(pids.keeper);
          await until(() => fs.existsSync(bundleFile), 5_000);
          const bundle = record(Number(fs.readFileSync(bundleFile, "utf8")));
          expect(alive(bundle)).toBe(true);
          // A stopped bundle cannot run a JavaScript parent-death timer.
          if (target === "launcher" && alive(bundle)) process.kill(bundle, "SIGSTOP");
          const doomed = target === "agent" ? owner.pid! : pids.launcher;
          if (alive(doomed)) process.kill(doomed, "SIGKILL");
          await until(() => !alive(pids.launcher) && !alive(bundle), 3_000);
          expect(alive(pids.keeper)).toBe(true);
          if (target === "launcher") expect(alive(owner.pid!)).toBe(true);
        } catch (error) { throw new Error(`${String(error)}\n${diagnostics}`); }
        finally {
          for (const pid of identities.keys()) if (alive(pid)) process.kill(pid, "SIGKILL");
          await until(() => [...identities.keys()].every(pid => !alive(pid)), 3_000);
        }
      }, 15_000);
    }
  }
}

/** Result fields consumed by these fixture-specific RPC assertions. */
interface TestRpcResponse {
  id?: number | string;
  error?: unknown;
  result: {
    serverInfo: { name: string };
    tools: { name: string }[];
    content: { text: string }[];
    isError?: boolean;
    thread: { id: string };
    data: { name: string; tools: Record<string, unknown> }[];
  };
}

function stdioSession(command: string, launcher: string, root: string, env: Record<string, string>) {
  const process = spawn(command, [launcher], { cwd: root, env: { ...globalThis.process.env, ...env, LLV_BUN_EXECUTABLE: env.LLV_BUN_EXECUTABLE ?? globalThis.process.execPath }, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  const messages: TestRpcResponse[] = [];
  const waiting = new Set<() => void>();
  process.stdout.setEncoding("utf8");
  process.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    while (buffer.includes("\n")) {
      const at = buffer.indexOf("\n");
      messages.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
    }
    for (const wake of waiting) wake();
  });
  async function responseFor(id: number, timeoutMs = 5_000): Promise<TestRpcResponse> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const at = messages.findIndex((message) => message.id === id);
      if (at >= 0) return messages.splice(at, 1)[0]!;
      if (process.exitCode !== null) throw new Error(`MCP launcher exited before response ${id}`);
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => { waiting.delete(wake); reject(new Error(`MCP response ${id} timed out`)); }, Math.max(1, until - Date.now()));
        const wake = () => { clearTimeout(timeout); waiting.delete(wake); resolve(); };
        waiting.add(wake);
      });
    }
    throw new Error(`MCP response ${id} timed out`);
  }
  function call(id: number, method: string, params: object = {}) {
    process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return responseFor(id);
  }
  return { process, call, responseFor };
}

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

function installedPackage(serverSource = `
  process.stdout.write(JSON.stringify({ bun: process.versions.bun ?? null }) + "\\n");
  process.stdin.pipe(process.stdout);
`): { root: string; launcher: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-installed-mcp-"));
  sandboxes.push(root);
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  // The module set the product publishes beside the stable launcher, and nothing else.
  for (const name of ["mcp-server.mjs", ...mcpLauncherImports(import.meta.dir)]) {
    fs.copyFileSync(path.join(import.meta.dir, name), path.join(root, "bin", name));
  }
  fs.writeFileSync(path.join(root, "dist", "mcp-server.mjs"), serverSource, "utf8");
  return { root, launcher: path.join(root, "bin", "mcp-server.mjs") };
}

test("an empty tools/list is a protocol error naming the selected state directory", async () => {
  const { root, launcher } = installedPackage(`
    const { createInterface } = await import("node:readline");
    createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      const result = request.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } }
        : { tools: [] };
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
    });
  `);
  const state = path.join(root, "state");
  const session = stdioSession(process.execPath, launcher, root, { HOME: root, XDG_CONFIG_HOME: root,
    LLV_STATE_DIR: state, LLV_STRUCTURED_HOST: "", LLV_SPAWN_CAPABILITY: "", LLV_VIEWER_DEPLOY_TARGET: "" });
  try {
    expect((await session.call(1, "initialize")).error).toBeUndefined();
    const listed = await session.call(2, "tools/list");
    expect(listed.result).toBeUndefined();
    expect(JSON.stringify(listed.error)).toContain("empty tools/list");
    expect(listed.error).toMatchObject({ code: -32002, message: expect.stringContaining(state) });
  } finally {
    session.process.stdin.end();
    await new Promise<void>(resolve => session.process.once("close", () => resolve()));
  }
});

test.each([
  ["linux", (root: string) => path.join(root, "tmp", "llv-spawn-sandbox", ".claude", "config")],
  ["darwin", (root: string) => path.join(root, "private", "var", "folders", "tmp", "llv-spawn-sandbox", ".claude", "config")],
])("%s: the packaged MCP launcher preserves an explicit state beside sandboxed config", async (_layout, sandboxConfig) => {
  const { root, launcher } = installedPackage(`
    const { createInterface } = await import("node:readline");
    createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      const result = request.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: process.env.LLV_STATE_DIR, version: "1" } }
        : { tools: [{ name: "probe", inputSchema: { type: "object" } }] };
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
    });
  `);
  const explicitState = path.join(root, "isolated-state");
  const session = stdioSession(process.execPath, launcher, root, {
    HOME: root,
    XDG_CONFIG_HOME: sandboxConfig(root),
    LLV_STATE_DIR: explicitState,
    LLV_STRUCTURED_HOST: path.join(root, "real-install", "delegatus", "state"),
    LLV_SPAWN_CAPABILITY: "",
    LLV_VIEWER_DEPLOY_TARGET: "",
  });
  try {
    expect((await session.call(1, "initialize")).result.serverInfo.name).toBe(explicitState);
  } finally {
    session.process.stdin.end();
    await new Promise<void>(resolve => session.process.once("close", () => resolve()));
  }
});

test.each(["node", "bun"])("%s: an explicit missing release target fails initialize after startup with the state directory and missing path", async runtime => {
  const { root, launcher } = installedPackage();
  const target = path.join(root, "missing-release.json");
  const state = path.join(root, "state");
  const session = stdioSession(Bun.which(runtime)!, launcher, root, { HOME: root, XDG_CONFIG_HOME: root, LLV_STATE_DIR: state,
    LLV_STRUCTURED_HOST: "", LLV_SPAWN_CAPABILITY: "", LLV_VIEWER_DEPLOY_TARGET: target });
  let stderr = "";
  let sawStartup!: () => void;
  const startup = new Promise<void>(resolve => { sawStartup = resolve; });
  session.process.stderr.on("data", chunk => {
    stderr += String(chunk);
    if (stderr.includes(target) && stderr.includes("missing")) sawStartup();
  });
  try {
    // The request cannot itself satisfy this barrier: the launcher has already
    // selected and diagnosed its target before the client initializes.
    await startup;
    const response = await session.call(1, "initialize");
    expect((response.error as { message: string }).message).toContain(state);
    expect((response.error as { message: string }).message).toContain(target);
    expect(response.result).toBeUndefined();
  } finally {
    session.process.stdin.end();
    if (session.process.exitCode === null && session.process.signalCode === null) {
      await new Promise<void>(resolve => session.process.once("close", () => resolve()));
    }
  }
});

test.each(["linux", "darwin"])("a direct %s sandbox launcher uses the real host state stamp", async layout => {
  const { root, launcher } = installedPackage(`
    const { createInterface } = await import("node:readline");
    createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
        protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: process.env.LLV_STATE_DIR, version: "1" },
      } }));
    });
  `);
  const state = path.join(root, "operator", "state");
  const config = path.join(root, layout === "darwin" ? "private/var/folders/example/T" : "tmp", "llv-spawn-sandbox/.claude/config");
  const session = stdioSession(process.execPath, launcher, root, { HOME: root, XDG_CONFIG_HOME: config,
    LLV_STATE_DIR: path.join(config, "agent-log-viewer/state"), LLV_STRUCTURED_HOST: state, LLV_SPAWN_CAPABILITY: "", LLV_VIEWER_DEPLOY_TARGET: "" });
  try {
    expect((await session.call(1, "initialize")).result.serverInfo.name).toBe(state);
    expect(fs.existsSync(config)).toBe(false);
  } finally {
    session.process.stdin.end();
    await new Promise<void>(resolve => session.process.once("close", () => resolve()));
  }
});

test.each(["linux", "darwin"])("the %s sandbox launcher authenticates initialize from the stamped install config", async layout => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-authenticated-mcp-"));
  sandboxes.push(root);
  const realConfig = path.join(root, "operator", "config");
  const realApp = path.join(realConfig, "agent-log-viewer");
  const state = path.join(realApp, "state");
  const sandboxConfig = path.join(root, layout === "darwin" ? "private/var/folders/example/T" : "tmp", "llv-spawn-sandbox/.claude/config");
  fs.mkdirSync(state, { recursive: true });
  const key = "isolated-install-key";
  fs.writeFileSync(path.join(realApp, "token"), key);
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request =>
    request.headers.get("authorization") === `Bearer ${key}` ? new Response("initialized") : new Response("credential required", { status: 403 }),
  });
  const { launcher } = installedPackage(`
    import fs from "node:fs";
    import path from "node:path";
    import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", async line => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      if (request.method === "initialize") {
        const token = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME, "agent-log-viewer", "token"), "utf8");
        const response = await fetch("http://127.0.0.1:${control.port}", { headers: { authorization: "Bearer " + token } });
        if (!response.ok) return console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32002, message: "authenticated initialize refused" } }));
        return console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } } }));
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "stage_report" }] } }));
    });
  `);
  const session = stdioSession(process.execPath, launcher, root, { HOME: root, XDG_CONFIG_HOME: sandboxConfig,
    LLV_STATE_DIR: path.join(sandboxConfig, "agent-log-viewer", "state"), LLV_STRUCTURED_HOST: state,
    LLV_VIEWER_PORT: String(control.port), LLV_SPAWN_CAPABILITY: "", LLV_VIEWER_DEPLOY_TARGET: "" });
  try {
    expect((await session.call(1, "initialize")).result.serverInfo.name).toBe("viewer");
    expect(fs.existsSync(sandboxConfig)).toBe(false);
  } finally {
    control.stop(true);
    session.process.stdin.end();
    await new Promise<void>(resolve => session.process.once("close", () => resolve()));
  }
});

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=noreply", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function selfUpdateFixture(checkoutBundle: string) {
  const { root, launcher } = installedPackage(checkoutBundle);
  const stateDir = path.join(root, "state");
  const cacheDir = path.join(root, "cache");
  const home = path.join(root, "home");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(cacheDir);
  fs.mkdirSync(home);
  git(root, "init", "--initial-branch=main");
  git(root, "add", "bin", "dist");
  git(root, "commit", "-m", "checkout");
  const checkoutHead = git(root, "rev-parse", "HEAD");
  const installId = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  const pointer = path.join(stateDir, "self-update", `release-${installId}.json`);
  const releasesDir = path.join(appDirIn(cacheDir), "self-update", installId, "releases");
  fs.mkdirSync(path.dirname(pointer), { recursive: true });
  fs.mkdirSync(releasesDir, { recursive: true });
  function release(name: string, bundle: string) {
    const dir = path.join(releasesDir, name);
    git(root, "worktree", "add", "-b", name, dir);
    fs.mkdirSync(path.join(dir, ".next"));
    fs.writeFileSync(path.join(dir, ".next", "BUILD_ID"), "built\n");
    fs.writeFileSync(path.join(dir, "dist", "mcp-server.mjs"), bundle);
    git(dir, "add", ".next", "dist");
    git(dir, "commit", "-m", name);
    const sha = git(dir, "rev-parse", "HEAD");
    return { dir, sha, checkoutHead };
  }
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), XDG_CACHE_HOME: cacheDir, LLV_STATE_DIR: stateDir };
  return { root, launcher, stateDir, pointer, release, env };
}

function mcpBundle(label: string) {
  return `
    process.stdin.setEncoding("utf8");
    let input = "";
    process.stdin.on("data", chunk => {
      input += chunk;
      while (input.includes("\\n")) {
        const at = input.indexOf("\\n");
        const request = JSON.parse(input.slice(0, at)); input = input.slice(at + 1);
        if (request.id === undefined) continue;
        const result = request.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } }
          : request.method === "tools/list"
            ? { tools: [{ name: "release", inputSchema: { type: "object" } }] }
            : request.method === "tools/call" ? { content: [{ type: "text", text: "${label}" }] } : undefined;
        const answer = result ? { result } : { error: { code: -32601, message: "Method not found: " + request.method } };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...answer }) + "\\n");
      }
    });
  `;
}

test.skipIf(process.env.LLV_CODEX_MCP_ENV_TEST !== "1")("native Codex forwards the seat capability to its Viewer launcher", async () => {
  const { root, launcher } = installedPackage(mcpBundle("seat-tools-available"));
  const stateDir = path.join(root, "state");
  const capability = "S".repeat(43);
  fs.mkdirSync(path.join(root, ".codex"));
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "viewer-release.json"), JSON.stringify({
    revision: "4".repeat(40), image: "viewer:fixture", container: "viewer-fixture", endpoint: "http://127.0.0.1:1",
  }));
  const digest = createHash("sha256").update(capability).digest("hex");
  const receipt = { spawnCapabilityDigest: digest, createdAt: new Date(Date.now() - 30 * 60_000).toISOString() };
  const previousState = process.env.LLV_STATE_DIR;
  let config: Record<string, unknown>;
  try {
    process.env.LLV_STATE_DIR = stateDir;
    config = headlessCodexThreadConfig({ config: { mcp_servers: {
      viewer: { command: process.execPath, args: [launcher], env: { LLV_STATE_DIR: stateDir } },
    } } });
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  }
  const session = stdioSession(process.env.LLV_CODEX_BINARY ?? "codex", "app-server", root, {
    HOME: root, CODEX_HOME: path.join(root, ".codex"), XDG_CONFIG_HOME: path.join(root, "config"),
    LLV_STATE_DIR: stateDir, LLV_SPAWN_CAPABILITY: capability,
    LLV_VIEWER_DEPLOY_TARGET: path.join(stateDir, "viewer-release.json"), OPENAI_API_KEY: "",
  });
  let diagnostics = "";
  session.process.stderr.on("data", (chunk) => { diagnostics += String(chunk); });
  try {
    expect((await session.call(1, "initialize", { clientInfo: { name: "seat-mcp-test", version: "1" } })).error).toBeUndefined();
    session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
    const thread = await session.call(2, "thread/start", { cwd: root, config });
    expect(thread.error).toBeUndefined();
    let available = false;
    for (let id = 3; id < 23; id++) {
      const status = await session.call(id, "mcpServerStatus/list", { threadId: thread.result.thread.id, serverName: "viewer" });
      available = status.result?.data?.some((server: { name: string; tools: Record<string, unknown> }) =>
        server.name === "viewer" && Object.keys(server.tools).length > 0) ?? false;
      if (available) break;
      await Bun.sleep(100);
    }
    expect(available).toBe(true);
    const call = await session.call(23, "mcpServer/tool/call", {
      threadId: thread.result.thread.id, server: "viewer", tool: "release", arguments: {},
    });
    expect(call.error).toBeUndefined();
    expect(call.result.content[0].text).toBe("seat-tools-available");
    expect(seatMcpHealth(receipt, null, stateDir, Date.now())).toMatchObject({ status: "healthy" });
  } catch (error) {
    throw new Error(`${String(error)}\n${diagnostics}`);
  } finally {
    session.process.stdin.end();
    if (session.process.exitCode === null) await new Promise<void>((resolve) => session.process.once("close", () => resolve()));
  }
}, 30_000);

test("self-update pointer selects the installed MCP bundle and falls back only as installedRelease decides", async () => {
  const fixture = selfUpdateFixture("process.stdout.write('checkout:' + (process.env.LLV_HOT_STATE_RELEASE_REVISION || 'none') + '\\n');");
  const { root, launcher, stateDir, pointer, release, env } = fixture;
  const installed = release("first", "process.stdout.write('release\\n');");
  const run = () => launchFrom(root, launcher, env, "", "bun");
  expect(await run()).toMatchObject({ exitCode: 0, stdout: "checkout:none\n", stderr: expect.stringContaining("[mcp lifecycle]") });
  fs.writeFileSync(pointer, "{invalid json");
  expect(await run()).toMatchObject({ exitCode: 0, stdout: "checkout:none\n", stderr: expect.stringContaining("[mcp lifecycle]") });
  fs.writeFileSync(pointer, JSON.stringify(installed));
  expect(await run()).toMatchObject({ exitCode: 0, stdout: "release\n", stderr: expect.stringContaining("[mcp lifecycle]") });

  const revision = "7".repeat(40);
  const releaseId = `deploy-${revision}`;
  const managedBundle = "process.stdout.write('managed:' + process.env.LLV_HOT_STATE_RELEASE_REVISION + '\\n');";
  const managedRoot = path.join(stateDir, "mcp-runtime", "releases", releaseId, "dist");
  fs.mkdirSync(managedRoot, { recursive: true });
  fs.writeFileSync(path.join(managedRoot, "mcp-server.mjs"), managedBundle);
  fs.writeFileSync(path.join(stateDir, "viewer-release.json"), JSON.stringify({
    revision, image: "viewer:managed", container: "viewer-managed", endpoint: "http://127.0.0.1:1",
    mcpRuntime: { source: "managed", revision, releaseId, artifactDigest: createHash("sha256").update(managedBundle).digest("hex"), stagedAt: "2026-07-23T08:00:00.000Z" },
  }));
  expect(await run()).toMatchObject({ exitCode: 0, stdout: `managed:${revision}\n`, stderr: expect.stringContaining("[mcp lifecycle]") });
  fs.writeFileSync(path.join(stateDir, "viewer-release.json"), JSON.stringify({
    revision, image: "viewer:managed", container: "viewer-managed", endpoint: "http://127.0.0.1:1",
  }));
  expect(await run()).toMatchObject({ exitCode: 0, stdout: `checkout:${revision}\n`, stderr: expect.stringContaining("[mcp lifecycle]") });

  fs.unlinkSync(path.join(stateDir, "viewer-release.json"));
  git(root, "commit", "--allow-empty", "-m", "checkout moved");
  expect(await run()).toMatchObject({ exitCode: 0, stdout: "checkout:none\n", stderr: expect.stringContaining("[mcp lifecycle]") });
}, 15_000);

test("one MCP session starts the next installed release when the self-update pointer changes", async () => {
  const { root, launcher, pointer, release, env } = selfUpdateFixture(mcpBundle("checkout"));
  const retiredPidFile = path.join(root, "retired.pid");
  const first = release("first", `
    import fs from "node:fs";
    fs.writeFileSync(process.env.LLV_TEST_RETIRED_PID, String(process.pid));
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    ${mcpBundle("first")}
  `);
  const second = release("second", mcpBundle("second"));
  fs.writeFileSync(pointer, JSON.stringify(first));
  const session = stdioSession(process.execPath, launcher, root, { ...env, LLV_TEST_RETIRED_PID: retiredPidFile });
  let retiredPid: number | undefined;
  const retiredAlive = () => {
    if (!retiredPid) return false;
    try { process.kill(retiredPid, 0); return true; } catch { return false; }
  };
  try {
    expect((await session.call(1, "initialize")).result.serverInfo.name).toBe("viewer");
    retiredPid = Number(fs.readFileSync(retiredPidFile, "utf8"));
    session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    expect((await session.call(2, "tools/call", { name: "release", arguments: {} })).result.content[0].text).toBe("first");
    fs.writeFileSync(pointer, JSON.stringify(second));
    let switched = false;
    for (let id = 3; id < 23; id++) {
      const answer = await session.call(id, "tools/call", { name: "release", arguments: {} });
      if (answer.result?.content?.[0]?.text === "second") { switched = true; break; }
      expect(answer.result?.isError).toBe(true);
      await Bun.sleep(50);
    }
    expect(switched).toBe(true);
    const reapDeadline = Date.now() + 3000;
    while (retiredAlive() && Date.now() < reapDeadline) await Bun.sleep(10);
    expect(retiredAlive()).toBe(false);
    expect((await session.call(30, "tools/call", { name: "release", arguments: {} })).result.content[0].text).toBe("second");
    expect(session.process.exitCode).toBeNull();
  } finally {
    if (retiredAlive()) process.kill(retiredPid!, "SIGKILL");
    session.process.stdin.end();
    if (session.process.exitCode === null) await new Promise<void>((resolve) => session.process.once("close", () => resolve()));
  }
}, 15_000);

const LAUNCH_GUARD = "  if (initializationComplete) delete env.LLV_MCP_INITIALIZE_DEADLINE_MS;\n";

/** The published release's own server, started from its source, and a control
    server that answers the launch capability the way Delegatus does. */
function launchKeyFixture(checkoutBundle: string) {
  const fixture = selfUpdateFixture(checkoutBundle);
  const initializes: number[] = [];
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/mcp") return new Response(null, { status: 404 });
    const body = await request.json() as { id: string; method: string };
    if (body.method !== "initialize") return new Response(null, { status: 400 });
    initializes.push(Date.now());
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } } });
  } });
  const real = `await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/mcp/entry.ts"))});`;
  const env = {
    ...fixture.env, NODE_ENV: "test", LLV_STRUCTURED_HOST: "", LLV_VIEWER_DEPLOY_TARGET: "", LLV_TOKEN: "",
    LLV_SPAWN_CAPABILITY: "L".repeat(43), LLV_VIEWER_CONTROL_URL: `http://127.0.0.1:${control.port}`,
    // Already past: only a later child of an initialized session may ignore it.
    LLV_MCP_INITIALIZE_DEADLINE_MS: String(Date.now() - 60_000),
  };
  const installId = path.basename(fixture.pointer).slice("release-".length, -".json".length);
  const record = path.join(path.dirname(fixture.pointer), `launcher-${installId}.json`);
  return { ...fixture, env, real, record, initializes, stop: () => control.stop(true) };
}

async function endSession(session: ReturnType<typeof stdioSession>) {
  session.process.stdin.end();
  if (session.process.exitCode === null && session.process.signalCode === null) await new Promise<void>(resolve => session.process.once("close", () => resolve()));
}

test.each(["install root", "install root before the launch guard", "serving release"])(
  "an agent started through the %s launcher keeps its tools across a release change after its launch deadline", async started => {
    const fixture = launchKeyFixture(mcpBundle("checkout"));
    const { root, launcher, pointer, release, env, record, real } = fixture;
    const first = release("first", mcpBundle("first"));
    const second = release("second", real);
    fs.writeFileSync(pointer, JSON.stringify(first));
    fs.writeFileSync(record, JSON.stringify({ installRoot: root }));
    if (started === "install root before the launch guard") {
      const source = fs.readFileSync(launcher, "utf8");
      expect(source).toContain(LAUNCH_GUARD);
      fs.writeFileSync(launcher, source.replace(LAUNCH_GUARD, ""));
    }
    const session = stdioSession(process.execPath, started === "serving release" ? path.join(first.dir, "bin", "mcp-server.mjs") : launcher, root, env);
    let diagnostics = "";
    session.process.stderr.on("data", chunk => { diagnostics += String(chunk); });
    try {
      expect((await session.call(1, "initialize", {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "release-change-test", version: "1" },
      })).result.serverInfo.name).toBe("viewer");
      session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      expect((await session.call(2, "tools/call", { name: "release", arguments: {} })).result.content[0]!.text).toBe("first");
      expect(fixture.initializes).toHaveLength(0);
      fs.writeFileSync(pointer, JSON.stringify(second));
      // The first bundle offers one tool named "release"; the real server never does.
      let tools: string[] = [];
      const until = Date.now() + 30_000;
      for (let id = 3; Date.now() < until && (!tools.length || tools.includes("release")); id++) {
        tools = (await session.call(id, "tools/list")).result?.tools?.map(tool => tool.name) ?? [];
        await Bun.sleep(100);
      }
      expect(tools).toContain("list_tasks");
      expect(fixture.initializes.length).toBeGreaterThan(0);
      expect(diagnostics).not.toContain("initialization failed");
      expect(session.process.exitCode).toBeNull();
    } catch (error) { throw new Error(`${String(error)}\n${diagnostics}`); }
    finally {
      await endSession(session);
      fixture.stop();
    }
  }, 60_000);

test("a release launcher stays on its own release until the supervisor's record names the install root", async () => {
  const { root, pointer, release, env, stateDir } = selfUpdateFixture(mcpBundle("checkout"));
  const first = release("first", mcpBundle("first"));
  const second = release("second", mcpBundle("second"));
  const installId = path.basename(pointer).slice("release-".length, -".json".length);
  fs.writeFileSync(pointer, JSON.stringify(second));
  const session = stdioSession(process.execPath, path.join(first.dir, "bin", "mcp-server.mjs"), root, env);
  try {
    await session.call(1, "initialize");
    expect((await session.call(2, "tools/call", { name: "release", arguments: {} })).result.content[0]!.text).toBe("first");
    fs.writeFileSync(path.join(stateDir, "self-update", `launcher-${installId}.json`), JSON.stringify({ checkout: root }));
    let served = "first";
    for (let id = 3; id < 60 && served !== "second"; id++) {
      served = (await session.call(id, "tools/call", { name: "release", arguments: {} })).result.content[0]!.text;
      await Bun.sleep(50);
    }
    expect(served).toBe("second");
  } finally { await endSession(session); }
}, 15_000);

test("a refused initialization stops the restart loop, answers calls with the reason and recovers on a later call", async () => {
  const { root, launcher, pointer, release, env } = selfUpdateFixture(mcpBundle("checkout"));
  const starts = path.join(root, "starts");
  const reason = "spawn capability could not be resolved by the Viewer (HTTP 403, capability-unknown)";
  const healthy = release("healthy", mcpBundle("healthy"));
  const refusing = release("refusing", `
    import fs from "node:fs";
    fs.appendFileSync(process.env.LLV_TEST_STARTS, process.pid + "\\n");
    const { createInterface } = await import("node:readline");
    createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.id === undefined) return;
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32002, message: ${JSON.stringify(reason)} } }));
    });
  `);
  const count = () => { try { return fs.readFileSync(starts, "utf8").trim().split("\n").length; } catch { return 0; } };
  fs.writeFileSync(pointer, JSON.stringify(healthy));
  const session = stdioSession(process.execPath, launcher, root, { ...env, LLV_TEST_STARTS: starts });
  let diagnostics = "";
  session.process.stderr.on("data", chunk => { diagnostics += String(chunk); });
  const call = (id: number) => session.call(id, "tools/call", { name: "release", arguments: {} });
  try {
    await session.call(1, "initialize");
    expect((await call(2)).result.content[0]!.text).toBe("healthy");
    fs.writeFileSync(pointer, JSON.stringify(refusing));
    expect((await call(3)).result.isError).toBe(true);
    const held = Date.now() + 40_000;
    while (!diagnostics.includes("initialization-held") && Date.now() < held) await Bun.sleep(50);
    const reached = count();
    expect(diagnostics.match(/"reason":"initialization-held"/g)).toHaveLength(1);
    expect(reached).toBe(6);
    // Longer than the 5-second ceiling a refused session used to restart at.
    await Bun.sleep(7_000);
    expect(count()).toBe(reached);
    expect(session.process.exitCode).toBeNull();

    // The next call names the refusal and asks once more; a burst asks no further.
    const refused = await call(4);
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0]!.text).toContain(reason);
    const retried = Date.now() + 5_000;
    while (count() === reached && Date.now() < retried) await Bun.sleep(20);
    for (let id = 5; id < 15; id++) expect((await call(id)).result.content[0]!.text).toContain(reason);
    expect(count()).toBe(reached + 1);
    expect(diagnostics.match(/"reason":"initialization-held"/g)).toHaveLength(1);

    fs.writeFileSync(pointer, JSON.stringify(healthy));
    let served = "";
    const repaired = Date.now() + 20_000;
    for (let id = 20; served !== "healthy" && Date.now() < repaired; id++) {
      served = (await call(id)).result.content[0]!.text;
      await Bun.sleep(200);
    }
    expect(served).toBe("healthy");
  } catch (error) { throw new Error(`${String(error)}\n${diagnostics}`); }
  finally { await endSession(session); }
}, 90_000);

test("a first initialize nobody answers is refused with the reason after the bounded attempts", async () => {
  const { root, launcher } = installedPackage("process.exit(1);");
  const session = stdioSession(process.execPath, launcher, root, { HOME: root, XDG_CONFIG_HOME: root,
    LLV_STATE_DIR: path.join(root, "state"), LLV_STRUCTURED_HOST: "", LLV_SPAWN_CAPABILITY: "", LLV_VIEWER_DEPLOY_TARGET: "" });
  try {
    session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    const answer = await session.responseFor(1, 40_000);
    expect(answer.error).toMatchObject({ code: -32002, message: expect.stringContaining("Viewer MCP child exited") });
    expect(session.process.exitCode).toBeNull();
  } finally { await endSession(session); }
}, 60_000);

async function launchInstalled(env: Record<string, string>): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { root, launcher } = installedPackage();
  return launchFrom(root, launcher, env, "initialize-handshake\n");
}

async function launchFrom(
  root: string,
  launcher: string,
  env: Record<string, string>,
  input: string,
  runtime: "node" | "bun" = "node",
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const node = Bun.which("node");
  const bun = Bun.which("bun");
  if (!node || !bun) throw new Error("Node and Bun are required for the launcher test");
  const child = Bun.spawn({
    cmd: [runtime === "bun" ? bun : node, launcher],
    cwd: root,
    env: { ...process.env, ...env, LLV_BUN_EXECUTABLE: bun },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(input);
  child.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test("fresh Claude and Codex hosts load the exact MCP runtime named by the promoted release", async () => {
  const previousRevision = "8".repeat(40);
  const candidateRevision = "7".repeat(40);
  const { root, launcher } = installedPackage(`
    process.stdout.write(JSON.stringify({
      revision: "${previousRevision}",
      tools: ["deploy_exact_sha", "get_pipeline"],
      host: process.env.LLV_TEST_HOST,
    }) + "\\n");
    process.stdin.pipe(process.stdout);
  `);
  const stateDir = path.join(root, "state");
  const releaseId = `deploy-${candidateRevision}`;
  const releaseRoot = path.join(stateDir, "mcp-runtime", "releases", releaseId);
  const candidateBundle = `
    process.stdout.write(JSON.stringify({
      revision: "${candidateRevision}",
      tools: ["deployment_status", "board_snapshot"],
      host: process.env.LLV_TEST_HOST,
      hotStateRevision: process.env.LLV_HOT_STATE_RELEASE_REVISION,
    }) + "\\n");
    process.stdin.pipe(process.stdout);
  `;
  fs.mkdirSync(path.join(releaseRoot, "dist"), { recursive: true });
  fs.writeFileSync(path.join(releaseRoot, "dist", "mcp-server.mjs"), candidateBundle, "utf8");
  const targetFile = path.join(root, "targets", "viewer-release.json");
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, JSON.stringify({
    revision: candidateRevision,
    image: `viewer:${candidateRevision}`,
    container: "viewer-candidate",
    endpoint: "http://127.0.0.1:18001",
    mcpRuntime: {
      source: "managed",
      revision: candidateRevision,
      releaseId,
      artifactDigest: createHash("sha256").update(candidateBundle).digest("hex"),
      stagedAt: "2026-07-23T08:00:00.000Z",
    },
  }), "utf8");

  for (const host of ["claude", "codex"]) {
    const result = await launchFrom(root, launcher, {
      LLV_TEST_HOST: host,
      LLV_STATE_DIR: stateDir,
      LLV_VIEWER_DEPLOY_TARGET: targetFile,
    }, `${host}-initialize\n`, "bun");
    expect(result).toMatchObject({ exitCode: 0, stderr: expect.stringContaining("[mcp lifecycle]") });
    const [runtime, handshake] = result.stdout.trim().split("\n");
    expect(JSON.parse(runtime!)).toEqual({
      revision: candidateRevision,
      tools: ["deployment_status", "board_snapshot"],
      host,
      hotStateRevision: candidateRevision,
    });
    expect(handshake).toBe(`${host}-initialize`);
  }
}, 15_000);

test("a fresh host rejects a managed MCP runtime whose bundle differs from the published digest", async () => {
  const revision = "7".repeat(40);
  const { root, launcher } = installedPackage();
  const stateDir = path.join(root, "state");
  const releaseId = `deploy-${revision}`;
  const releaseRoot = path.join(stateDir, "mcp-runtime", "releases", releaseId);
  fs.mkdirSync(path.join(releaseRoot, "dist"), { recursive: true });
  fs.writeFileSync(path.join(releaseRoot, "dist", "mcp-server.mjs"), "process.stdout.write('tampered\\n');", "utf8");
  const targetFile = path.join(stateDir, "viewer-release.json");
  fs.writeFileSync(targetFile, JSON.stringify({
    revision,
    image: `viewer:${revision}`,
    container: "viewer-candidate",
    endpoint: "http://127.0.0.1:18001",
    mcpRuntime: {
      source: "managed",
      revision,
      releaseId,
      artifactDigest: "a".repeat(64),
      stagedAt: "2026-07-23T08:00:00.000Z",
    },
  }), "utf8");

  const result = await launchFrom(root, launcher, {
    LLV_STATE_DIR: stateDir,
    LLV_VIEWER_DEPLOY_TARGET: targetFile,
  }, "", "bun");
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("MCP runtime bundle digest does not match the active release");
});

test("an existing malformed release target fails closed instead of loading the legacy runtime", async () => {
  const { root, launcher } = installedPackage("process.stdout.write('legacy\\n');");
  const stateDir = path.join(root, "state");
  const targetFile = path.join(stateDir, "viewer-release.json");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(targetFile, "{}\n", "utf8");

  const result = await launchFrom(root, launcher, {
    LLV_STATE_DIR: stateDir,
    LLV_VIEWER_DEPLOY_TARGET: targetFile,
  }, "", "bun");
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("active Viewer release target is invalid");
});

test("a missing published bundle recovers initialization on the original Node and Bun stdio pipes", async () => {
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required for the launcher test");
  const bundle = `
    process.stdin.setEncoding("utf8");
    let input = "";
    process.stdin.on("data", chunk => {
      input += chunk;
      while (input.includes("\\n")) {
        const at = input.indexOf("\\n");
        const request = JSON.parse(input.slice(0, at)); input = input.slice(at + 1);
        if (request.id === undefined) continue;
        const result = request.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } }
          : request.method === "tools/list"
            ? { tools: [{ name: "release", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "published" }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
      }
    });
  `;
  for (const command of [node, process.execPath]) {
    const { root, launcher } = installedPackage();
    const stateDir = path.join(root, "state");
    const revision = "4".repeat(40);
    const releaseId = `deploy-${revision}`;
    const targetFile = path.join(stateDir, "viewer-release.json");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(targetFile, JSON.stringify({
      revision, image: `viewer:${revision}`, container: "viewer-candidate", endpoint: "http://127.0.0.1:18001",
      mcpRuntime: { source: "managed", revision, releaseId, artifactDigest: createHash("sha256").update(bundle).digest("hex"), stagedAt: new Date().toISOString() },
    }));
    const session = stdioSession(command, launcher, root, { LLV_STATE_DIR: stateDir, LLV_VIEWER_DEPLOY_TARGET: targetFile });
    try {
      session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n");
      await Bun.sleep(300);
      expect(session.process.exitCode).toBeNull();
      const releaseRoot = path.join(stateDir, "mcp-runtime", "releases", releaseId, "dist");
      fs.mkdirSync(releaseRoot, { recursive: true });
      fs.writeFileSync(path.join(releaseRoot, "mcp-server.mjs"), bundle);
      expect((await session.responseFor(1)).result.serverInfo.name).toBe("viewer");
      session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      expect((await session.call(2, "tools/list")).result.tools[0].name).toBe("release");
      expect((await session.call(3, "tools/call", { name: "release", arguments: {} })).result.content[0].text).toBe("published");
      expect(session.process.exitCode).toBeNull();
    } finally {
      session.process.stdin.end();
      await new Promise<void>((resolve) => session.process.once("close", () => resolve()));
    }
  }
}, 15_000);

test("a buffered child pipe failure keeps the original stdio session and call identity through a release switch", async () => {
  const node = Bun.which("node");
  if (!node) throw new Error("Node is required for the launcher test");
  const crashingBundle = `
    let input = "", exitOnNextChunk = false;
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      if (exitOnNextChunk) process.exit(7);
      input += chunk;
      while (input.includes("\\n")) {
        const at = input.indexOf("\\n");
        const request = JSON.parse(input.slice(0, at)); input = input.slice(at + 1);
        if (request.id === undefined) continue;
        const result = request.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } }
          : { tools: [{ name: "check", inputSchema: { type: "object" } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
        if (request.method === "tools/list") exitOnNextChunk = true;
      }
    });
  `;
  const recoveredBundle = `
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      input += chunk;
      while (input.includes("\\n")) {
        const at = input.indexOf("\\n");
        const request = JSON.parse(input.slice(0, at)); input = input.slice(at + 1);
        if (request.id === undefined) continue;
        const result = request.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "2" } }
          : request.method === "tools/list"
            ? { tools: [{ name: "check", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "recovered" }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
      }
    });
  `;
  for (const command of [node, process.execPath]) {
    const { root, launcher } = installedPackage();
    const stateDir = path.join(root, "state");
    const targetFile = path.join(stateDir, "viewer-release.json");
    const capability = "C".repeat(43);
    const heartbeatFile = path.join(stateDir, "mcp-runtime", "sessions", `${createHash("sha256").update(capability).digest("hex")}.json`);
    function publish(revision: string, bundle: string) {
      const releaseId = `deploy-${revision}`;
      const releaseRoot = path.join(stateDir, "mcp-runtime", "releases", releaseId, "dist");
      fs.mkdirSync(releaseRoot, { recursive: true });
      fs.writeFileSync(path.join(releaseRoot, "mcp-server.mjs"), bundle);
      fs.writeFileSync(targetFile, JSON.stringify({
        revision, image: `viewer:${revision}`, container: "viewer-candidate", endpoint: "http://127.0.0.1:1",
        mcpRuntime: { source: "managed", revision, releaseId, artifactDigest: createHash("sha256").update(bundle).digest("hex"), stagedAt: new Date().toISOString() },
      }));
    }
    publish("5".repeat(40), crashingBundle);
    const session = stdioSession(command, launcher, root, { LLV_STATE_DIR: stateDir, LLV_VIEWER_DEPLOY_TARGET: targetFile, LLV_SPAWN_CAPABILITY: capability });
    try {
      expect((await session.call(1, "initialize")).result.serverInfo.name).toBe("viewer");
      expect((await session.call(2, "tools/list")).result.tools[0].name).toBe("check");
      const failed = await session.call(3, "tools/call", { name: "check", arguments: { payload: "x".repeat(1024 * 1024) } });
      expect(failed.id).toBe(3);
      expect(failed.result.isError).toBe(true);
      expect(failed.result.content[0].text).toContain("retry");
      expect(session.process.exitCode).toBeNull();
      expect(JSON.parse(fs.readFileSync(heartbeatFile, "utf8")).failedCalls).toBe(1);
      publish("6".repeat(40), recoveredBundle);
      let recovered = false;
      for (let id = 4; id < 24; id++) {
        const answer = await session.call(id, "tools/call", { name: "check", arguments: {} });
        if (answer.result?.content?.[0]?.text === "recovered") { recovered = true; break; }
        expect(answer.result.isError).toBe(true);
        await Bun.sleep(50);
      }
      expect(recovered).toBe(true);
      expect((await session.call(24, "tools/list")).result.tools[0].name).toBe("check");
      expect(session.process.exitCode).toBeNull();
      expect(JSON.parse(fs.readFileSync(heartbeatFile, "utf8")).failedCalls).toBe(0);
    } finally {
      session.process.stdin.end();
      if (session.process.exitCode === null) await new Promise<void>((resolve) => session.process.once("close", () => resolve()));
    }
  }
}, 20_000);

test("the production launcher records transport failure, excludes business refusals, and clears on a recovered call", async () => {
  const { root, launcher } = installedPackage(`
    const fs = await import("node:fs");
    process.stdin.setEncoding("utf8");
    let input = "";
    process.stdin.on("data", async chunk => {
      input += chunk;
      while (input.includes("\\n")) {
        const at = input.indexOf("\\n");
        const request = JSON.parse(input.slice(0, at)); input = input.slice(at + 1);
        if (request.id === undefined) continue;
        let result;
        if (request.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } };
        else if (request.method === "tools/list") result = { tools: [{ name: "check", inputSchema: { type: "object" } }] };
        else if (request.method === "ping") result = {};
        else if (request.params.name === "invalid") result = { isError: true, structuredContent: { ok: false, code: "TASK_INVALID_FIELD", error: "invalid field" }, content: [{ type: "text", text: "invalid field" }] };
        else if (request.params.name === "unstructured") result = { isError: true, content: [{ type: "text", text: "ECONNREFUSED while contacting Viewer" }] };
        else {
          try {
            const endpoint = fs.readFileSync(process.env.LLV_TEST_ENDPOINT_FILE, "utf8");
            await fetch(endpoint);
            result = { content: [{ type: "text", text: "connected" }] };
          } catch {
            result = { isError: true, structuredContent: { ok: false, code: "tool_failed", error: "Viewer control did not reconnect after 3 attempts (connection failed)" }, content: [{ type: "text", text: "Viewer control did not reconnect" }] };
          }
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
      }
    });
  `);
  const stateDir = path.join(root, "state");
  const endpointFile = path.join(root, "endpoint.txt");
  fs.writeFileSync(endpointFile, "http://127.0.0.1:1/");
  const capability = "A".repeat(43);
  const digest = createHash("sha256").update(capability).digest("hex");
  const heartbeatFile = path.join(stateDir, "mcp-runtime", "sessions", `${digest}.json`);
  const session = stdioSession(process.execPath, launcher, root, { LLV_STATE_DIR: stateDir, LLV_SPAWN_CAPABILITY: capability, LLV_TEST_ENDPOINT_FILE: endpointFile });
  const receipt = { spawnCapabilityDigest: digest, createdAt: new Date(Date.now() - 30 * 60_000).toISOString() };
  const designatedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  try {
    expect((await session.call(1, "initialize")).result.serverInfo.name).toBe("viewer");
    for (let id = 2; id <= 3; id++) expect((await session.call(id, "tools/call", { name: "check" })).result.isError).toBe(true);
    expect(JSON.parse(fs.readFileSync(heartbeatFile, "utf8")).failedCalls).toBe(2);
    expect(seatMcpHealth(receipt, designatedAt, stateDir, Date.now()).status).toBe("healthy");
    expect((await session.call(4, "tools/call", { name: "invalid" })).result.isError).toBe(true);
    expect(JSON.parse(fs.readFileSync(heartbeatFile, "utf8")).failedCalls).toBe(0);
    for (let id = 5; id <= 7; id++) expect((await session.call(id, "tools/call", { name: id === 6 ? "unstructured" : "check" })).result.isError).toBe(true);
    expect(JSON.parse(fs.readFileSync(heartbeatFile, "utf8")).failedCalls).toBe(3);
    expect(seatMcpHealth(receipt, designatedAt, stateDir, Date.now()).status).toBe("dead");
    const endpoint = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      fs.writeFileSync(endpointFile, `http://127.0.0.1:${endpoint.port}/`);
      expect((await session.call(8, "tools/call", { name: "check" })).result.content[0].text).toBe("connected");
      expect(seatMcpHealth(receipt, designatedAt, stateDir, Date.now()).status).toBe("healthy");
    } finally { endpoint.stop(true); }
  } finally {
    session.process.stdin.end();
    if (session.process.exitCode === null) await new Promise<void>((resolve) => session.process.once("close", () => resolve()));
  }
}, 15_000);

test("a silent child fails the protocol probe, blocks an old seat, and reconnects after it exits", async () => {
  const { root, launcher } = installedPackage(`
    const fs = await import("node:fs");
    let hung = false;
    setInterval(() => { if (hung && !fs.existsSync(process.env.LLV_TEST_HANG_FLAG)) process.exit(0); }, 50).unref();
    process.stdin.setEncoding("utf8");
    let input = "";
    process.stdin.on("data", chunk => {
      input += chunk;
      while (input.includes("\\n")) {
        const at = input.indexOf("\\n");
        const request = JSON.parse(input.slice(0, at)); input = input.slice(at + 1);
        if (request.id === undefined) continue;
        if (fs.existsSync(process.env.LLV_TEST_HANG_FLAG)) { hung = true; continue; }
        const result = request.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } }
          : request.method === "tools/list" ? { tools: [{ name: "check", inputSchema: { type: "object" } }] }
          : request.method === "ping" ? {} : { content: [{ type: "text", text: "recovered" }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
      }
    });
  `);
  const stateDir = path.join(root, "state");
  const flag = path.join(root, "hang.flag");
  const capability = "B".repeat(43);
  const digest = createHash("sha256").update(capability).digest("hex");
  const heartbeatFile = path.join(stateDir, "mcp-runtime", "sessions", `${digest}.json`);
  const session = stdioSession(process.execPath, launcher, root, { LLV_STATE_DIR: stateDir, LLV_SPAWN_CAPABILITY: capability, LLV_TEST_HANG_FLAG: flag });
  const receipt = { spawnCapabilityDigest: digest, createdAt: new Date(Date.now() - 30 * 60_000).toISOString() };
  const designatedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  try {
    expect((await session.call(1, "initialize")).result.serverInfo.name).toBe("viewer");
    fs.writeFileSync(flag, "hang");
    session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "check" } }) + "\n");
    expect((await session.responseFor(2, 50_000)).result.isError).toBe(true);
    const heartbeatDeadline = Date.now() + 2_000;
    let heartbeat = JSON.parse(fs.readFileSync(heartbeatFile, "utf8"));
    while (heartbeat.ready && Date.now() < heartbeatDeadline) {
      await Bun.sleep(10);
      heartbeat = JSON.parse(fs.readFileSync(heartbeatFile, "utf8"));
    }
    expect(heartbeat.ready).toBe(false);
    const thresholdNow = Date.parse(heartbeat.unreadySince) + 2 * 60_000 + 1;
    fs.writeFileSync(heartbeatFile, JSON.stringify({ ...heartbeat, checkedAt: new Date(thresholdNow).toISOString() }));
    expect(seatMcpHealth(receipt, designatedAt, stateDir, thresholdNow).status).toBe("dead");
    fs.unlinkSync(flag);
    let recovered = false;
    for (let id = 3; id < 25; id++) {
      const response = await session.call(id, "tools/call", { name: "check" });
      if (response.result?.content?.[0]?.text === "recovered") { recovered = true; break; }
      await Bun.sleep(100);
    }
    expect(recovered).toBe(true);
    expect(seatMcpHealth(receipt, designatedAt, stateDir, Date.now()).status).toBe("healthy");
  } finally {
    if (fs.existsSync(flag)) fs.unlinkSync(flag);
    session.process.stdin.end();
    if (session.process.exitCode === null) await new Promise<void>((resolve) => session.process.once("close", () => resolve()));
  }
}, 65_000);

test("the installed MCP launcher selects Bun for Bun-only Viewer configuration and preserves stdio", async () => {
  const configurations: Record<string, string>[] = [
    { LLV_AGENT_REGISTRY_SQLITE: "read" },
    { LLV_STRUCTURED_HOSTS: "1" },
  ];
  for (const env of configurations) {
    const result = await launchInstalled(env);
    expect(result).toMatchObject({ exitCode: 0, stderr: expect.stringContaining("[mcp lifecycle]") });
    const [runtime, handshake] = result.stdout.trim().split("\n");
    expect(JSON.parse(runtime!)).toMatchObject({ bun: expect.any(String) });
    expect(handshake).toBe("initialize-handshake");
  }
}, 15_000);

test("the installed MCP launcher forwards termination to its Bun child", async () => {
  const readyPath = path.join(os.tmpdir(), `llv-mcp-ready-${crypto.randomUUID()}`);
  const signalPath = path.join(os.tmpdir(), `llv-mcp-signal-${crypto.randomUUID()}`);
  sandboxes.push(readyPath, signalPath);
  const { root, launcher } = installedPackage(`
    const fs = await import("node:fs");
    fs.writeFileSync(process.env.LLV_TEST_READY, "ready\\n", "utf8");
    process.once("SIGTERM", () => {
      fs.writeFileSync(process.env.LLV_TEST_SIGNAL, "SIGTERM\\n", "utf8");
      process.exit(0);
    });
    setInterval(() => {}, 1_000);
  `);
  const node = Bun.which("node");
  const bun = Bun.which("bun");
  if (!node || !bun) throw new Error("Node and Bun are required for the launcher test");
  const child = Bun.spawn({
    cmd: [node, launcher],
    cwd: root,
    env: {
      ...process.env,
      LLV_STRUCTURED_HOSTS: "1",
      LLV_BUN_EXECUTABLE: bun,
      LLV_TEST_READY: readyPath,
      LLV_TEST_SIGNAL: signalPath,
    },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(readyPath)) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for the Bun MCP child");
    await Bun.sleep(5);
  }
  child.kill("SIGTERM");
  await child.exited;
  expect(fs.readFileSync(signalPath, "utf8")).toBe("SIGTERM\n");
}, 15_000);

test("the installed MCP launcher forwards escalating signals until its Bun child exits", async () => {
  const readyPath = path.join(os.tmpdir(), `llv-mcp-ready-${crypto.randomUUID()}`);
  const signalPath = path.join(os.tmpdir(), `llv-mcp-signals-${crypto.randomUUID()}`);
  sandboxes.push(readyPath, signalPath);
  const { root, launcher } = installedPackage(`
    const fs = await import("node:fs");
    fs.writeFileSync(process.env.LLV_TEST_READY, "ready\\n", "utf8");
    process.on("SIGINT", () => fs.appendFileSync(process.env.LLV_TEST_SIGNAL, "SIGINT\\n", "utf8"));
    process.on("SIGTERM", () => {
      fs.appendFileSync(process.env.LLV_TEST_SIGNAL, "SIGTERM\\n", "utf8");
      process.exit(0);
    });
    setTimeout(() => process.exit(7), 1_500);
    setInterval(() => {}, 1_000);
  `);
  const node = Bun.which("node");
  const bun = Bun.which("bun");
  if (!node || !bun) throw new Error("Node and Bun are required for the launcher test");
  const child = Bun.spawn({
    cmd: [node, launcher],
    cwd: root,
    env: {
      ...process.env,
      LLV_STRUCTURED_HOSTS: "1",
      LLV_BUN_EXECUTABLE: bun,
      LLV_TEST_READY: readyPath,
      LLV_TEST_SIGNAL: signalPath,
    },
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(readyPath)) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for the Bun MCP child");
    await Bun.sleep(5);
  }
  child.kill("SIGINT");
  while (!fs.existsSync(signalPath) || !fs.readFileSync(signalPath, "utf8").includes("SIGINT\n")) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for SIGINT forwarding");
    await Bun.sleep(5);
  }
  child.kill("SIGTERM");
  const exitCode = await child.exited;
  const stderr = await new Response(child.stderr).text();
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: expect.stringContaining("[mcp lifecycle]") });
  expect(fs.readFileSync(signalPath, "utf8")).toBe("SIGINT\nSIGTERM\n");
}, 15_000);

for (const runtime of ["node", "bun"] as const) {
  test(`${runtime} MCP launcher exits after SIGTERM with client stdin held open`, async () => {
    const { root, launcher } = installedPackage(`
      const fs = await import("node:fs");
      fs.appendFileSync(process.env.LLV_TEST_STARTS, "start\\n");
      process.once("SIGTERM", () => {
        fs.appendFileSync(process.env.LLV_TEST_SIGNALS, "SIGTERM\\n");
        process.exit(0);
      });
      setInterval(() => {}, 1_000);
    `);
    const starts = path.join(root, "starts");
    const signals = path.join(root, "signals");
    const node = Bun.which("node");
    const bun = Bun.which("bun");
    if (!node || !bun) throw new Error("Node and Bun are required for the launcher test");
    const launcherProcess = spawn(runtime === "node" ? node : bun, [launcher], {
      cwd: root,
      env: { ...process.env, LLV_BUN_EXECUTABLE: bun, LLV_TEST_STARTS: starts, LLV_TEST_SIGNALS: signals },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let outputClosed = false;
    launcherProcess.stdout.on("end", () => { outputClosed = true; });
    try {
      const readyDeadline = Date.now() + 5_000;
      while (!fs.existsSync(starts)) {
        if (Date.now() >= readyDeadline) throw new Error("timed out waiting for the MCP child");
        await Bun.sleep(5);
      }
      expect(launcherProcess.stdin.writableEnded).toBe(false);
      launcherProcess.kill("SIGTERM");
      const exited = new Promise<number | null>((resolve) => launcherProcess.once("close", resolve));
      const code = await Promise.race([
        exited,
        Bun.sleep(3_000).then(() => { throw new Error("MCP launcher did not exit after SIGTERM"); }),
      ]);
      expect(code).toBe(0);
      expect(outputClosed).toBe(true);
      expect(fs.readFileSync(signals, "utf8")).toBe("SIGTERM\n");
      expect(fs.readFileSync(starts, "utf8")).toBe("start\n");
    } finally {
      if (launcherProcess.exitCode === null && launcherProcess.signalCode === null) launcherProcess.kill("SIGKILL");
    }
  }, 10_000);
}

test("one stdio MCP session keeps its tools through endpoint loss and a newly published runtime", async () => {
  const { root, launcher } = installedPackage();
  const stateDir = path.join(root, "state");
  const targetFile = path.join(stateDir, "viewer-release.json");
  fs.mkdirSync(stateDir, { recursive: true });
  const endpoint = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
  const firstPort = endpoint.port!;
  const firstRevision = "1".repeat(40);
  const secondRevision = "2".repeat(40);
  function publish(revision: string, port: number) {
    const releaseId = `deploy-${revision}`;
    const bundle = `
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", async (chunk) => {
        buffer += chunk;
        while (buffer.includes("\\n")) {
          const at = buffer.indexOf("\\n");
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
          const request = JSON.parse(line);
          if (request.id === undefined) continue;
          let result;
          if (request.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } };
          else if (request.method === "tools/list") result = { tools: [{ name: "release", description: "active release", inputSchema: { type: "object" } }] };
          else if (request.method === "tools/call") {
            if (request.params.name === "crash") process.exit(7);
            try {
              const response = await fetch("http://127.0.0.1:${port}/health");
              if (!response.ok) throw new Error("endpoint unavailable");
              result = { content: [{ type: "text", text: "${revision}" }] };
            } catch { result = { content: [{ type: "text", text: "endpoint unavailable; retry" }], isError: true }; }
          } else result = {};
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
        }
      });
    `;
    const releaseRoot = path.join(stateDir, "mcp-runtime", "releases", releaseId);
    fs.mkdirSync(path.join(releaseRoot, "dist"), { recursive: true });
    fs.writeFileSync(path.join(releaseRoot, "dist", "mcp-server.mjs"), bundle);
    fs.writeFileSync(targetFile, JSON.stringify({
      revision, image: `viewer:${revision}`, container: "viewer-candidate", endpoint: `http://127.0.0.1:${port}`,
      mcpRuntime: { source: "managed", revision, releaseId, artifactDigest: createHash("sha256").update(bundle).digest("hex"), stagedAt: new Date().toISOString() },
    }));
  }
  publish(firstRevision, firstPort);
  const bun = process.execPath;
  const session = Bun.spawn({ cmd: [bun, launcher], cwd: root,
    env: { ...process.env, LLV_STATE_DIR: stateDir, LLV_VIEWER_DEPLOY_TARGET: targetFile, LLV_SPAWN_CAPABILITY: "A".repeat(43), LLV_BUN_EXECUTABLE: bun },
    stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = session.stdout.getReader();
  let buffered = "";
  async function responseFor(id: number): Promise<TestRpcResponse> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const at = buffered.indexOf("\n");
      if (at >= 0) {
        const line = buffered.slice(0, at); buffered = buffered.slice(at + 1);
        const message = JSON.parse(line);
        if (message.id === id) return message;
        continue;
      }
      const next = await Promise.race([reader.read(), Bun.sleep(5_000).then(() => { throw new Error("MCP response timed out"); })]);
      if (next.done) throw new Error("stdio MCP pipe closed");
      buffered += new TextDecoder().decode(next.value);
    }
    throw new Error("MCP response timed out");
  }
  function call(id: number, method: string, params: object = {}) {
    session.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return responseFor(id);
  }
  try {
    expect((await call(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result.serverInfo.name).toBe("viewer");
    session.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    expect((await call(2, "tools/list")).result.tools[0].name).toBe("release");
    expect((await call(3, "tools/call", { name: "release", arguments: {} })).result.content[0].text).toBe(firstRevision);
    endpoint.stop(true);
    expect((await call(4, "tools/call", { name: "release", arguments: {} })).result.isError).toBe(true);
    const successor = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
    try {
      publish(secondRevision, successor.port!);
      let recovered = false;
      for (let id = 5; id < 25; id++) {
        const answer = await call(id, "tools/call", { name: "release", arguments: {} });
        if (answer.result?.content?.[0]?.text === secondRevision) { recovered = true; break; }
        expect(answer.result?.isError).toBe(true);
        await Bun.sleep(50);
      }
      expect(recovered).toBe(true);
      expect((await call(25, "tools/list")).result.tools[0].name).toBe("release");
      expect((await call(26, "tools/call", { name: "crash", arguments: {} })).result.isError).toBe(true);
      let restarted = false;
      for (let id = 27; id < 47; id++) {
        const answer = await call(id, "tools/call", { name: "release", arguments: {} });
        if (answer.result?.content?.[0]?.text === secondRevision) { restarted = true; break; }
        expect(answer.result?.isError).toBe(true);
        await Bun.sleep(50);
      }
      expect(restarted).toBe(true);
      expect(session.exitCode).toBeNull();
    } finally { successor.stop(true); }
  } finally {
    session.stdin.end();
    await session.exited;
    reader.releaseLock();
  }
}, 20_000);

test("a child that exits on ECONNREFUSED reconnects without closing the seat's stdio session", async () => {
  const starts = "starts.txt";
  const { root, launcher } = installedPackage(`
    import fs from "node:fs";
    import { createInterface } from "node:readline";
    const starts = ${JSON.stringify(starts)};
    const attempt = fs.existsSync(starts) ? Number(fs.readFileSync(starts, "utf8")) + 1 : 1;
    fs.writeFileSync(starts, String(attempt));
    createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.id == null) return;
      if (request.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
          protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" }
        } }) + "\\n");
      } else if (request.method === "tools/list") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
          tools: [{ name: "board", inputSchema: { type: "object" } }]
        } }) + "\\n");
      } else if (request.method === "tools/call" && attempt === 1) {
        process.stderr.write("connect ECONNREFUSED 127.0.0.1\\n");
        process.exit(7);
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {
          content: [{ type: "text", text: "reconnected" }]
        } }) + "\\n");
      }
    });
  `);
  const stateDir = path.join(root, "state");
  const session = stdioSession(process.execPath, launcher, root, { LLV_STATE_DIR: stateDir });
  try {
    expect((await session.call(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } })).result.serverInfo.name).toBe("viewer");
    session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    expect((await session.call(2, "tools/list")).result.tools[0].name).toBe("board");
    expect((await session.call(3, "tools/call", { name: "board", arguments: {} })).result.isError).toBe(true);

    let recovered = false;
    for (let id = 4; id < 24; id++) {
      const answer = await session.call(id, "tools/call", { name: "board", arguments: {} });
      if (answer.result?.content?.[0]?.text === "reconnected") { recovered = true; break; }
      expect(answer.result?.isError).toBe(true);
      await Bun.sleep(50);
    }
    expect(recovered).toBe(true);
    expect((await session.call(24, "tools/list")).result.tools[0].name).toBe("board");
    expect(session.process.exitCode).toBeNull();
    expect(fs.readFileSync(path.join(root, starts), "utf8")).toBe("2");
  } finally {
    const exited = session.process.exitCode !== null || session.process.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>(resolve => session.process.once("close", () => resolve()));
    session.process.stdin.end();
    await exited;
  }
}, 10_000);

for (const teardown of ["release", "eof", "timeout"]) {
const runDrainTest = teardown === "eof" ? test.skipIf(process.platform === "win32") : test;
runDrainTest(`launcher drains an admitted call before ${teardown} teardown`, async () => {
  const fixture = selfUpdateFixture(`
    import fs from "node:fs";
    import { createInterface } from "node:readline";
    createInterface({ input: process.stdin }).on("line", async line => {
      const request = JSON.parse(line);
      if (request.id == null) return;
      if (request.method === "tools/call") {
        fs.writeFileSync(process.env.LLV_TEST_STARTED, "ready");
        while (!fs.existsSync(process.env.LLV_TEST_RELEASE)) await new Promise(resolve => setTimeout(resolve, 10));
      }
      const result = request.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "viewer", version: "1" } }
        : { content: [{ type: "text", text: "committed" }] };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
    });
  `);
  const started = path.join(fixture.root, "started"), release = path.join(fixture.root, "release");
  const runtime = teardown === "release" ? process.execPath : Bun.which("node")!;
  const timerArmed = path.join(fixture.root, "shutdown-timer-armed");
  const timerAdvanced = path.join(fixture.root, "shutdown-timer-advanced");
  const preload = path.join(fixture.root, "controlled-timers.mjs");
  if (teardown !== "release") fs.writeFileSync(preload, `
    import fs from "node:fs";
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const controlled = new Set();
    let stdinEnded = false;
    process.stdin.once("end", () => { stdinEnded = true; });
    globalThis.setTimeout = (callback, delay, ...args) => {
      if (process.argv[1] === ${JSON.stringify(fixture.launcher)} && stdinEnded
        && delay === Number(process.env.LLV_TEST_DRAIN_DELAY)
        && !fs.existsSync(${JSON.stringify(release)})) {
        const timer = { callback, args, cancelled: false };
        controlled.add(timer);
        fs.writeFileSync(${JSON.stringify(timerArmed)}, String(delay));
        return timer;
      }
      return originalSetTimeout(callback, delay, ...args);
    };
    globalThis.clearTimeout = timer => {
      if (controlled.has(timer)) { timer.cancelled = true; controlled.delete(timer); return; }
      return originalClearTimeout(timer);
    };
    process.on("SIGUSR2", () => {
      fs.writeFileSync(${JSON.stringify(timerAdvanced)}, "advanced");
      for (const timer of controlled) if (!timer.cancelled) timer.callback(...timer.args);
      controlled.clear();
    });
  `);
  const session = stdioSession(runtime, fixture.launcher, fixture.root, {
    ...fixture.env, TMPDIR: fixture.root, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
    LLV_TEST_STARTED: started, LLV_TEST_RELEASE: release,
    ...(teardown !== "release" ? {
      NODE_OPTIONS: `--import=${preload}`, LLV_BUN_EXECUTABLE: process.execPath,
      LLV_TEST_DRAIN_DELAY: teardown === "timeout" ? "35000" : "1000",
    } : {}),
  });
  let diagnostics = "";
  session.process.stderr?.on("data", chunk => { diagnostics += String(chunk); });
  const until = async (ready: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!ready() && Date.now() < deadline) await Bun.sleep(10);
    expect(ready()).toBe(true);
  };
  try {
    try { await session.call(1, "initialize"); }
    catch (error) { throw new Error(`${String(error)}\n${diagnostics}`); }
    session.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hold", arguments: {} } }) + "\n");
    const admitted = session.responseFor(2, 40_000);
    await until(() => fs.existsSync(started));
    if (teardown === "release") {
      const second = fixture.release("next", mcpBundle("next"));
      fs.writeFileSync(fixture.pointer, JSON.stringify(second));
      expect((await session.call(3, "tools/list")).result?.isError ?? true).toBe(true);
    } else {
      session.process.stdin.end();
      if (teardown === "timeout") {
        await until(() => fs.existsSync(timerArmed));
        expect(fs.readFileSync(timerArmed, "utf8")).toBe("35000");
        process.kill(session.process.pid!, "SIGUSR2");
        await until(() => fs.existsSync(timerAdvanced));
        expect((await admitted).result.content[0].text).toContain("did not drain before shutdown deadline");
        return;
      }
      await until(() => diagnostics.includes('"reason":"stdio-eof"'));
      if (fs.existsSync(timerArmed)) {
        process.kill(session.process.pid!, "SIGUSR2");
        await until(() => fs.existsSync(timerAdvanced));
      }
      expect(fs.existsSync(timerArmed)).toBe(false);
    }
    fs.writeFileSync(release, "go");
    expect((await admitted).result.content[0].text).toBe("committed");
  } finally {
    fs.writeFileSync(release, "go");
    session.process.stdin.end();
    if (session.process.exitCode === null) await new Promise<void>(resolve => session.process.once("close", () => resolve()));
  }
}, 45_000);
}
