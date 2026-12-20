import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { hostExitText } from "./hostExit";
import { test, expect } from "bun:test";
import { captureCodexSocketSetupCleanupEvidence, CodexSocketTransport, verifiedCodexSocketOwner } from "./codexSocketTransport";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";

const binary = process.env.LLV_CODEX_BINARY ?? "codex";
const version = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 5_000 }).stdout?.trim();

test.skipIf(process.platform !== "linux")("un-sandboxed setup cleanup snapshots detached descendants before the root exits", async () => {
  const root = Bun.spawn([process.execPath, "-e", "const child=Bun.spawn([process.execPath,'-e','setInterval(() => {},1000)'],{detached:true}); console.log(child.pid); setInterval(() => {},1000)"],
    { stdout: "pipe", stderr: "ignore" });
  const rootIdentity = captureProcessIdentity(root.pid);
  let descendant: ReturnType<typeof captureProcessIdentity> | null = null;
  try {
    const stdout = root.stdout;
    if (!stdout || typeof stdout === "number") throw new Error("cleanup fixture root has no readable stdout");
    const reader = stdout.getReader();
    const line = await reader.read();
    descendant = captureProcessIdentity(Number(new TextDecoder().decode(line.value).trim()));
    await reader.cancel();
    const evidence = captureCodexSocketSetupCleanupEvidence(root.pid);
    expect(evidence.cleanupIncomplete).toBeUndefined();
    expect(evidence.cleanupSurvivors).toContainEqual(descendant);
    expect(processIdentityStatus(rootIdentity)).toBe("alive");
    expect(processIdentityStatus(descendant)).toBe("alive");
  } finally {
    if (root.exitCode === null && root.signalCode === null) root.kill("SIGKILL");
    await root.exited;
    if (descendant && processIdentityStatus(descendant) === "alive") process.kill(descendant.pid, "SIGKILL");
    if (descendant) {
      const deadline = Date.now() + 2_000;
      while (processIdentityStatus(descendant) !== "dead" && Date.now() < deadline) await Bun.sleep(10);
      expect(processIdentityStatus(descendant)).toBe("dead");
    }
  }
});

test.skipIf(process.platform !== "linux")("a replacement Viewer receives native SIGKILL evidence after the launching Viewer exited", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "callback-replace-"));
  const directory = fs.openSync(root, "r");
  let owner: { process: ReturnType<typeof captureProcessIdentity>; supportProcesses: ReturnType<typeof captureProcessIdentity>[] } | undefined;
  const run = async (mode: string) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "codexSocketTransport.fixture.ts"), root, mode], {
      env: { ...process.env, HOST_EXIT_TEST_HOME: `/proc/${process.pid}/fd/${directory}`, LLV_STATE_DIR: path.join(root, "state") }, stdout: "pipe", stderr: "pipe",
    });
    const output = new Response(child.stdout).text();
    const errors = new Response(child.stderr).text();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([child.exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("replacement fixture did not finish")), 10_000);
      })]);
      expect(child.exitCode, await errors).toBe(0);
      return JSON.parse(await output);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  };
  try {
    owner = await run("replacement-launch");
    expect(processIdentityStatus(owner!.process)).toBe("alive");
    expect(owner!.supportProcesses).toHaveLength(2);
    expect(owner!.supportProcesses.map(identity => processIdentityStatus(identity))).toEqual(["alive", "alive"]);
    const evidence = await run("replacement-read");
    expect(evidence.exit).toMatchObject({ code: null, signal: "SIGKILL" });
    expect(Number.isFinite(Date.parse(evidence.exit.at))).toBeTrue();
    expect(hostExitText(evidence)).toBe("exit: signal SIGKILL; no Delegatus stop recorded");
  } finally {
    if (owner && processIdentityStatus(owner.process) === "alive") process.kill(owner.process.pid, "SIGKILL");
    if (owner) for (const helper of owner.supportProcesses) {
      const deadline = Date.now() + 2_000;
      while (processIdentityStatus(helper) === "alive" && Date.now() < deadline) await Bun.sleep(10);
      expect(processIdentityStatus(helper)).toBe("dead");
    }
    fs.closeSync(directory);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 25_000);

for (const mode of ["exit", "wrapped", "large", "boundary", "secret", "signal", "wrappedsignal", "missing", "timeout", "ownership", "success", "chatty", "managedexit", "shimexit", "managedsecret", "throwkey", "throwclipped", "observedexit", "observedsignal", "observedreclaimed", "observedmemory"] as const) {
  // The throw modes refuse inside the signal launcher, which a root process
  // never starts ("managed signal domains require a non-root user"); the test
  // machine's container runs as root, and the hosted runs cover them.
  const launcherUnreachable = mode.startsWith("throw") && process.getuid?.() === 0;
  test.skipIf(process.platform !== "linux" || launcherUnreachable)(`callback startup ${mode} preserves a bounded redacted cause on repeated launches`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "callback-"));
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        fs.rmSync(path.join(root, "ready"), { force: true });
        fs.rmSync(path.join(root, "ready.release"), { force: true });
        const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "codexSocketTransport.fixture.ts"), root, mode], {
          env: { ...process.env, DELEGATUS_CPU_PRESSURE: "off", LLV_STATE_DIR: path.join(root, "state") }, stdout: "pipe", stderr: "pipe",
        });
        const output = new Response(child.stdout).text();
        const stderr = new Response(child.stderr).text();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([child.exited, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("owned callback fixture exceeded its parent deadline")), 15_000);
          })]);
          expect(child.exitCode, await stderr).toBe(0);
          const result = JSON.parse(await output);
          const message = result.error as string;
          if (!mode.startsWith("observed") && mode !== "success" && mode !== "chatty") expect(result.orphanReceipts).toBe(0);
          if (mode === "observedreclaimed") {
            const { before, evidence } = JSON.parse(message);
            expect(before.exit).toMatchObject({ code: null, signal: "SIGKILL" });
            expect(evidence.exit).toBeNull();
            expect(evidence.stop).toBeNull();
            continue;
          }
          if (mode === "observedexit" || mode === "observedsignal" || mode === "observedmemory") {
            const { observed, evidence } = JSON.parse(message);
            const expected = mode === "observedexit" ? { code: 23, signal: null } : { code: null, signal: "SIGKILL" };
            expect(observed).toEqual(expected);
            expect(evidence.exit).toMatchObject(expected);
            if (mode === "observedmemory") expect(evidence.stop).toMatchObject({ path: "agent-memory-enforcement", signal: "SIGKILL" });
            else expect(evidence.stop).toBeNull();
            continue;
          }
          if (mode === "success") {
            expect(message).toBe("connected: probe");
            continue;
          }
          if (mode === "chatty") {
            // Writes before and after readiness and after the Viewer disconnected stay bounded.
            expect(message).toMatch(/^connected: probe; flooded; sink \d+\/\d+$/);
            const [afterConnected, final] = message.match(/\d+/g)!.map(Number);
            expect(afterConnected).toBeLessThanOrEqual(16 * 1024);
            expect(final).toBeLessThanOrEqual(16 * 1024);
            continue;
          }
          if (mode === "missing") {
            expect(message).toContain("ENOENT");
            expect(message).not.toContain(root);
            expect(message).toStartWith("Codex callback listener failed before dispatch: ");
            continue;
          }
          if (mode.startsWith("throw")) {
            // A refusing wrapper keeps its structural detail beside the redacted cause.
            expect(message).toStartWith("agent signal sandbox unavailable: ");
            expect(message).toContain("EADDRINUSE: callback bind refused");
            expect(message).toContain("; exit: code 9; no Delegatus stop recorded at ");
            expect(message).not.toContain("setup cleanup did not settle");
            expect(message).not.toContain("private".repeat(8));
            expect(message).not.toContain(root);
            expect(message).not.toContain("KEYPAYLOAD");
            expect(message).not.toContain("PRIVATE KEY");
            expect(message).toContain("[redacted]");
            expect(message.length).toBeLessThanOrEqual(2400);
            continue;
          }
          expect(message).toContain(mode === "ownership" ? "ownership could not be verified"
            : mode === "timeout" ? "timed out after 10000ms" : mode === "signal" || mode === "wrappedsignal" ? "exited on signal SIGTERM" : "exited with code 23");
          expect(message).toContain("EADDRINUSE: callback bind refused");
          expect(message).not.toContain("private".repeat(8));
          expect(message).not.toContain(root);
          if (mode === "large" || mode === "boundary") expect(message).toContain("[stderr clipped]");
          if (mode === "secret" || mode === "managedsecret" || mode.startsWith("throw")) {
            expect(message).not.toContain("KEYPAYLOAD");
            expect(message).not.toContain("PRIVATE KEY");
            expect(message).toContain("[redacted]");
          }
          expect(message.length).toBeLessThanOrEqual(2400);
          expect(message.startsWith("Codex callback listener failed before dispatch: ")).toBe(mode !== "ownership");
        } finally {
          if (timer) clearTimeout(timer);
          if (child.exitCode === null) child.kill("SIGKILL");
          await child.exited;
        }
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }, 40_000);
}

for (const mode of ["delayedexit", "delayedcontrol", "shortlive", "unlinked", "scheduler"]) {
  for (const wc of ["gnu", "bsd"]) test.skipIf(process.platform !== "linux")(
    `startup drain retains its bounded diagnostic across ${mode}/${wc} wc semantics`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "callback-drain-"));
    try {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "codexSocketTransport.fixture.ts"), root, mode], {
        env: { ...process.env, DELEGATUS_CPU_PRESSURE: "off", STDERR_WC_SEMANTICS: wc, LLV_STATE_DIR: path.join(root, "state") }, stdout: "pipe", stderr: "pipe",
      });
      const output = new Response(child.stdout).text();
      const errors = new Response(child.stderr).text();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([child.exited, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("owned drain fixture exceeded its parent deadline")), 40_000);
        })]);
        expect(child.exitCode, await errors).toBe(0);
        const result = JSON.parse(await output);
        expect(result.orphanReceipts).toBe(0);
        expect(result.collection.pipe.capacity).toBe(Math.max(4096, result.collection.pipe.pageSize));
        expect(result.collection.children).toHaveLength(2);
        expect(result.collection.childrenDead).toBeTrue();
        if (mode !== "shortlive") {
          const [, expectedStart, observedStart] = result.collection.ownerIdentityCheck.trim().split(":");
          expect(observedStart).toBe(expectedStart);
        }
        if (mode === "delayedexit" || mode === "delayedcontrol" || mode === "unlinked" || mode === "scheduler") {
          if (wc === "bsd") expect(fs.existsSync(path.join(root, "wc-regular"))).toBeFalse();
          expect(fs.existsSync(path.join(root, "wc-stream"))).toBeTrue();
        }
        if (mode === "delayedexit" || mode === "delayedcontrol" || mode === "unlinked" || mode === "scheduler") {
          expect(result.collection.nativeCompleted).toBeTrue();
          expect(result.collection.waiterLive).toBeTrue();
          expect(result.collection.initialSize).toBe(34);
        }
        expect(result.error).toContain("EADDRINUSE: callback bind refused");
        expect(result.error).not.toContain("private".repeat(8));
        expect(result.error).not.toContain(root);
        expect(result.error.length).toBeLessThanOrEqual(2400);
        if (mode === "shortlive") {
          expect(result.error).toContain("timed out after 10000ms");
          expect(result.error).not.toContain("[stderr clipped]");
        } else {
          expect(result.collection.size, JSON.stringify(result.collection)).toBe(16 * 1024);
          expect(result.error).toContain("exited with code 23");
          expect(result.error).toContain("[stderr clipped]");
          expect(result.collection.writes).toHaveLength(4);
          for (const write of result.collection.writes) expect(write.written).toBe(write.requested);
          expect(result.collection.writes.at(-1).written).toBe(20001);
        }
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }, 60_000,
  );
}

test.skipIf(process.platform !== "linux")("startup fixture barriers end after their recorded owner exits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "callback-owner-loss-"));
  const fixture = Bun.spawn([process.execPath, path.join(import.meta.dir, "codexSocketTransport.fixture.ts"), root, "ownerloss"], {
    env: { ...process.env, DELEGATUS_CPU_PRESSURE: "off", STDERR_WC_SEMANTICS: "gnu", LLV_STATE_DIR: path.join(root, "state") }, stdout: "pipe", stderr: "pipe",
  });
  const owner = captureProcessIdentity(fixture.pid);
  const output = new Response(fixture.stdout).text();
  const errors = new Response(fixture.stderr).text();
  const until = async (predicate: () => boolean, message: string, timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error(message);
      await Bun.sleep(10);
    }
  };
  let childIdentities: Array<ReturnType<typeof captureProcessIdentity>> = [];
  try {
    await until(() => fs.existsSync(path.join(root, "ownerloss-ready")), "owner-loss fixture did not arm both barriers", 20_000);
    childIdentities = JSON.parse(fs.readFileSync(path.join(root, "owned.json"), "utf8"));
    const pipe = JSON.parse(fs.readFileSync(path.join(root, "pipe-capacity.json"), "utf8"));
    expect(pipe.capacity).toBe(Math.max(4096, pipe.pageSize));
    expect(childIdentities).toHaveLength(2);
    for (const identity of childIdentities) expect(processIdentityStatus(identity)).toBe("alive");
    expect(fs.existsSync(path.join(root, "release-drain"))).toBeFalse();
    expect(fs.existsSync(path.join(root, "release-waiter"))).toBeFalse();
    fixture.kill("SIGKILL");
    await fixture.exited;
    expect(processIdentityStatus(owner)).toBe("dead");
    await until(() => childIdentities.every(identity => processIdentityStatus(identity) === "dead"), "drain and waiter did not stop after owner loss", 15_000);
    expect(fs.existsSync(path.join(root, "drain-owner-lost"))).toBeTrue();
    expect(fs.existsSync(path.join(root, "waiter-owner-lost"))).toBeTrue();
    expect(fs.existsSync(path.join(root, "release-drain"))).toBeFalse();
    expect(fs.existsSync(path.join(root, "release-waiter"))).toBeFalse();
  } finally {
    if (fixture.exitCode === null) fixture.kill("SIGKILL");
    await fixture.exited;
    const deadline = Date.now() + 10_000;
    while (childIdentities.some(identity => processIdentityStatus(identity) !== "dead") && Date.now() < deadline) await Bun.sleep(10);
    expect(childIdentities.every(identity => processIdentityStatus(identity) === "dead"), "owned fixture children must be dead before root cleanup").toBeTrue();
    await output;
    await errors;
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// Every reviewed pin exposes the native private socket transport.
test.skipIf(process.platform === "win32" || !["codex-cli 0.154.0", "codex-cli 0.159.0", "codex-cli 0.162.1", "codex-cli 0.163.0", "codex-cli 0.164.0", "codex-cli 0.165.0", "codex-cli 0.166.0", "codex-cli 0.167.0"].includes(version))("native Codex replays a pending approval on reconnect and resolves its answer once", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-native-"));
  // Nested gate homes exceed the Unix socket path limit on older pins.
  // This private home is used only while constructing the listener address.
  const listenerHome = fs.mkdtempSync(path.join(process.platform === "darwin" ? "/private/tmp" : "/tmp", "cb-home-"));
  const home = path.join(root, "home"); const codex = path.join(root, "codex");
  for (const directory of [home, codex]) fs.mkdirSync(directory, { recursive: true });
  let calls = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    await request.arrayBuffer();
    const first = calls++ === 0;
    const item = first ? { type: "function_call", name: "exec_command", call_id: "fixture-call", arguments: JSON.stringify({
      cmd: "printf callback-fixture", sandbox_permissions: "require_escalated", justification: "Approve the fixture command?",
    }) } : { type: "message", role: "assistant", id: "fixture-message", content: [{ type: "output_text", text: "Finished" }] };
    const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    return new Response(event("response.created", { response: { id: `response-${calls}` } })
      + event("response.output_item.done", { output_index: 0, item })
      + event("response.completed", { response: { id: `response-${calls}`, status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
    { headers: { "content-type": "text/event-stream" } });
  } });
  fs.writeFileSync(path.join(codex, "config.toml"), `model = "fixture-model"
model_provider = "fixture"
web_search = "disabled"
[model_providers.fixture]
name = "Local fixture"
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
  let transport: CodexSocketTransport | undefined;
  let drained: Promise<void> = Promise.resolve();
  let owner: ReturnType<typeof captureProcessIdentity> | undefined;
  const nativeFiles: Array<{ file: string; ino: number; dev: number }> = [];
  const connect = (socket: CodexSocketTransport) => {
    let nextId = 0, buffer = "";
    const received: Record<string, unknown>[] = [];
    const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
    socket.stdout.on("data", chunk => {
      buffer += String(chunk);
      for (;;) {
        const end = buffer.indexOf("\n"); if (end < 0) break;
        const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        received.push(message);
        const waiting = pending.get(message.id);
        if (waiting && !message.method) {
          pending.delete(message.id); clearTimeout(waiting.timer);
          if (message.error) waiting.reject(new Error(message.error.message)); else waiting.resolve(message.result);
        }
      }
    });
    return { received, rpc: (method: string, params: unknown) => new Promise<unknown>((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`native ${method} timed out`)); }, 10_000);
      pending.set(id, { resolve, reject, timer });
      socket.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    }) };
  };
  const until = async (predicate: () => boolean, detail: () => string) => {
    const end = Date.now() + 15_000;
    while (!predicate()) { if (Date.now() >= end) throw new Error(detail()); await Bun.sleep(20); }
  };
  try {
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = listenerHome;
      transport = await CodexSocketTransport.launch(binary, ["app-server"], { cwd: root, detached: true,
        env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, CODEX_HOME: codex, TMPDIR: root, LLV_STATE_DIR: root, XDG_CONFIG_HOME: path.join(root, "config") } });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
    drained = transport.stderrDrained;
    owner = captureProcessIdentity(transport.pid);
    const alias = transport.endpoint.slice("codex-unix:".length);
    if (fs.lstatSync(alias).isSymbolicLink()) {
      const physical = fs.readlinkSync(alias);
      for (const file of [physical, `${physical}.lock`]) {
        const entry = fs.lstatSync(file, { throwIfNoEntry: false });
        if (entry) nativeFiles.push({ file, ino: entry.ino, dev: entry.dev });
      }
    }
    expect(verifiedCodexSocketOwner({ endpoint: transport.endpoint, process: owner })).toBeTrue();
    expect(verifiedCodexSocketOwner({ endpoint: transport.endpoint, process: { ...owner, startIdentity: "another-process" } })).toBeFalse();
    const first = connect(transport);
    const initialize = { clientInfo: { name: "callback-fixture", version: "0" }, capabilities: { experimentalApi: true } };
    await first.rpc("initialize", initialize);
    transport.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
    const started = await first.rpc("thread/start", { cwd: root, sandbox: "read-only", approvalPolicy: "on-request" }) as { thread: { id: string } };
    await first.rpc("turn/start", { threadId: started.thread.id, input: [{ type: "text", text: "Run the fixture command" }] });
    await until(() => first.received.some(message => message.method === "item/commandExecution/requestApproval"), () => `native approval missing: ${JSON.stringify(first.received).slice(-3000)}`);
    const approval = first.received.find(message => message.method === "item/commandExecution/requestApproval")!;
    const endpoint = transport.endpoint;
    transport.disconnect();
    transport = await CodexSocketTransport.reconnect({ endpoint, process: owner });
    const second = connect(transport);
    await second.rpc("initialize", initialize);
    transport.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`);
    await second.rpc("thread/resume", { threadId: started.thread.id });
    await until(() => second.received.some(message => message.id === approval.id && message.method === approval.method), () => "native callback was not replayed");
    const replay = second.received.find(message => message.id === approval.id && message.method === approval.method)!;
    expect(replay.params).toEqual(approval.params);
    transport.stdin.write(`${JSON.stringify({ id: replay.id, result: { decision: "decline" } })}\n`);
    await until(() => second.received.some(message => message.method === "serverRequest/resolved"), () => "native answer was not resolved");
    await until(() => second.received.some(message => message.method === "turn/completed"), () => "native turn did not finish");
    expect(second.received.filter(message => message.method === "serverRequest/resolved")).toHaveLength(1);
  } finally {
    transport?.disconnect();
    if (owner && processIdentityStatus(owner) === "alive") {
      try { process.kill(-owner.pid, "SIGKILL"); } catch { /* already exited */ }
      await until(() => processIdentityStatus(owner!) === "dead", () => "native fixture process did not exit");
    }
    // The detached stderr drain ends a moment after its last writer; the runner's
    // teardown counts a drain still alive as a leaked child.
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([drained, new Promise<void>(resolve => { drainTimer = setTimeout(resolve, 5_000); })]);
    if (drainTimer) clearTimeout(drainTimer);
    for (const recorded of nativeFiles) {
      const entry = fs.lstatSync(recorded.file, { throwIfNoEntry: false });
      if (entry?.ino === recorded.ino && entry.dev === recorded.dev) fs.unlinkSync(recorded.file);
    }
    server.stop(true);
    fs.rmSync(listenerHome, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
