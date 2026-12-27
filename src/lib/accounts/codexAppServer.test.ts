import { SOURCE_STATES, chooseSource, sourceTurnsEnginesOff } from "@/lib/memory/fixtures/source";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, spyOn, test } from "bun:test";

import { codexAccountBinary, CodexAppServerClient, type CodexAppServerOptions } from "./codexAppServer";

test("account status and sign-in find a desktop-only Codex CLI and preserve an explicit override", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dlg-account-binary-"));
  try {
    const binary = path.join(home, "Applications/Codex.app/Contents/Resources/codex");
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const lookup = { home, platform: "darwin", envPath: "", includeSystem: false };
    expect(codexAccountBinary({ NODE_ENV: "test" }, lookup)).toBe(binary);
    expect(codexAccountBinary({ NODE_ENV: "test", LLV_CODEX_BINARY: "/custom/codex" }, lookup)).toBe("/custom/codex");
    expect(codexAccountBinary({ NODE_ENV: "test", LLV_DOCKER_NSENTER_SHIMS: "1" }, lookup)).toBe("codex");
    expect(codexAccountBinary({ NODE_ENV: "test" }, { ...lookup, platform: "linux" })).toBe("codex");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly writes: string[] = [];
  readonly stdin = {
    write: (line: string) => {
      this.writes.push(line);
      this.onWrite?.(JSON.parse(line) as Record<string, unknown>);
      return true;
    },
    end: () => undefined,
  };
  readonly stdout = { on: (_event: string, listener: (chunk: string) => void) => this.on("stdout", listener) };
  readonly stderr = { on: (_event: string, listener: (chunk: string) => void) => this.on("stderr", listener) };
  killed = 0;
  signals: NodeJS.Signals[] = [];
  onWrite: ((message: Record<string, unknown>) => void) | null = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed += 1;
    this.signals.push(signal);
    return true;
  }

  output(value: string | Buffer): void {
    this.emit("stdout", value);
  }

  respond(id: number, result: unknown, headerless = false): void {
    this.output(JSON.stringify({ ...(headerless ? {} : { jsonrpc: "2.0" }), id, result }) + "\n");
  }

  failRequest(id: number, message: string): void {
    this.output(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }) + "\n");
  }

  exit(): void {
    this.emit("close", 1, null);
  }
}

class FakeClock {
  private next = 0;
  private readonly timers = new Map<number, () => void>();
  now(): number { return 0; }
  setTimeout(callback: () => void): ReturnType<typeof setTimeout> {
    const id = ++this.next;
    this.timers.set(id, callback);
    return id as unknown as ReturnType<typeof setTimeout>;
  }
  clearTimeout(timer: ReturnType<typeof setTimeout>): void { this.timers.delete(timer as unknown as number); }
  runAll(): void { for (const callback of [...this.timers.values()]) callback(); }
}

function requestId(message: Record<string, unknown>): number {
  expect(typeof message.id).toBe("number");
  return message.id as number;
}

function signalFakeGroup(): never {
  // Route lifecycle signals to FakeChild.kill.
  throw new Error("fake process group is absent");
}

function clientWith(handler: (child: FakeChild, message: Record<string, unknown>) => void): {
  child: FakeChild;
  start: (options?: Partial<CodexAppServerOptions>) => Promise<CodexAppServerClient>;
} {
  const child = new FakeChild();
  child.onWrite = (message) => handler(child, message);
  return {
    child,
    start: (options = {}) => CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", signalProcess: signalFakeGroup, home: "/fake/home", ...options, spawn: () => child as never }),
  };
}

test("mocked app-server launch uses its fixture binary and never touches an installed prefix", async () => {
  const original = fs.mkdirSync, updaterDirectories: string[] = [];
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation((directory, options) => {
    if (path.basename(String(directory)) === ".delegatus-codex") updaterDirectories.push(String(directory));
    return original(directory, options);
  });
  const f = clientWith((child, message) => { if (typeof message.id === "number") child.respond(requestId(message), {}); });
  try {
    const client = await f.start(); client.close();
    expect(updaterDirectories).toEqual([]);
  } finally { mkdir.mockRestore(); }
});

async function checkQuotaHomeAlias(replaceHome: boolean): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quota-home-alias-"));
  const home = path.join(root, "home"), alias = path.join(root, "alias");
  const binary = path.join(root, "codex"), target = path.join(root, "node_modules/@openai/codex/bin/codex.js");
  fs.mkdirSync(home);
  fs.symlinkSync(home, alias);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "fixture");
  fs.symlinkSync(target, binary);
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  let secondEntered = false;
  const first = clientWith((child, message) => {
    if (message.method !== "initialize") return;
    entered.resolve();
    void proceed.promise.then(() => child.respond(requestId(message), {}));
  });
  const second = clientWith((child, message) => {
    if (message.method !== "initialize") return;
    secondEntered = true;
    child.respond(requestId(message), {});
  });
  const pending = [first.start({ home, launchBinary: binary, protocolProfile: "quota" })];
  try {
    await entered.promise;
    if (replaceHome) {
      fs.renameSync(home, path.join(root, "previous"));
      fs.mkdirSync(home);
    }
    pending.push(second.start({ home: alias, launchBinary: binary, protocolProfile: "quota" }));
    const queue = path.join(root, ".delegatus-codex", "switch.write-locks");
    const deadline = Date.now() + 3_000;
    while (!secondEntered && fs.readdirSync(queue).length < 2 && Date.now() < deadline) await Bun.sleep(5);
    expect(secondEntered).toBe(false);
    expect(fs.readdirSync(queue)).toHaveLength(2);
  } finally {
    proceed.resolve();
    for (const client of await Promise.all(pending)) client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
  expect(secondEntered).toBe(true);
}

test.skipIf(process.platform === "win32")("quota launches for two aliases of one account home still serialize",
  () => checkQuotaHomeAlias(false));
test.skipIf(process.platform === "win32")("quota launches serialize after an active account home is replaced",
  () => checkQuotaHomeAlias(true));

test("an unsupported executable is refused before spawning an account app-server", async () => {
  let spawned = false;
  // Its generated schema lacks methods the newest pin has: not additive.
  const generateProtocolSchemas = async () => ({ stable: '{"definitions":{}}', experimental: '{"definitions":{}}' });
  await expect(CodexAppServerClient.start({
    home: "/fake/home",
    launchBinary: "/fixture/codex",
    readProtocolVersion: () => "0.999.0",
    generateProtocolSchemas,
    signalProcess: signalFakeGroup,
    spawn: () => { spawned = true; return new FakeChild() as never; },
  })).rejects.toThrow("CLI 0.999.0; Supported: 0.180.0, 0.179.0, 0.178.0; cause: not an additive extension of pin 0.180.0");
  await expect(CodexAppServerClient.start({
    home: "/fake/home",
    launchBinary: "/fixture/codex",
    readProtocolVersion: () => "0.150.0",
    signalProcess: signalFakeGroup,
    spawn: () => { spawned = true; return new FakeChild() as never; },
  })).rejects.toThrow("CLI 0.150.0; Supported: 0.180.0, 0.179.0, 0.178.0; cause: no older pin");
  expect(spawned).toBe(false);
});

test("account-management app-server retains zero-MCP process isolation", async () => {
  const child = new FakeChild();
  child.onWrite = (message) => {
    if (message.method === "initialize") child.respond(requestId(message), {});
  };
  let spawnArgs: unknown;
  const client = await CodexAppServerClient.start({
    readProtocolVersion: () => "0.162.1",
    launchBinary: "/fixture/codex",
    home: "/managed/home",
    signalProcess: signalFakeGroup,
    spawn: (...args: unknown[]) => {
      spawnArgs = args[1];
      return child as never;
    },
  });

  expect(spawnArgs).toEqual([
    "-c",
    "cli_auth_credentials_store=file",
    "-c",
    "mcp_servers={}",
    "app-server",
  ]);
  expect(JSON.parse(child.writes[0]!).params.capabilities).toEqual({ experimentalApi: false });
  client.close();
});

test.each(["0.154.0", "0.159.0", "0.162.1", "0.163.0", "0.164.0", "0.165.0", "0.166.0", "0.167.0", "0.168.0", "0.169.0", "0.170.0", "0.171.0", "0.172.0", "0.173.0", "0.174.0", "0.175.0", "0.177.1", "0.178.0", "0.179.0", "0.180.0"])("a voice caller can choose app-server arguments and send experimental requests (%s)", async version => {
  const child = new FakeChild();
  child.onWrite = message => { if (message.id) child.respond(requestId(message), {}); };
  let args: readonly string[] = [];
  const client = await CodexAppServerClient.start({ home: "/managed/home", launchBinary: "/fixture/codex", args: ["--enable", "realtime_conversation", "app-server"],
    protocolProfile: "voice", readProtocolVersion: () => version, signalProcess: signalFakeGroup,
    spawn: (_home, passed) => { args = passed; return child as never; } });
  try {
    expect(args).toEqual(["--enable", "realtime_conversation", "app-server"]);
    expect(JSON.parse(child.writes[0]!).params.capabilities).toEqual({ experimentalApi: true });
    expect(await client.request("thread/realtime/stop", { threadId: "fixture" })).toEqual({});
  } finally { client.close(); }
});

test("a server tool finishing after close writes nothing to the ended transport", async () => {
  const f = clientWith((child, message) => { if (message.method === "initialize") child.respond(requestId(message), {}); });
  const client = await f.start();
  let finish!: (value: unknown) => void;
  client.onRequest(() => new Promise(resolve => { finish = resolve; }));
  f.child.output(JSON.stringify({ id: "late-tool", method: "item/tool/call", params: {} }) + "\n");
  client.close();
  const writes = f.child.writes.length;
  finish({ contentItems: [{ type: "inputText", text: "Done" }], success: true });
  await Bun.sleep(5);
  expect(f.child.writes).toHaveLength(writes);
});

test("JSON-RPC initialization frames lines, correlates ids, and sends initialized", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), { serverInfo: { name: "codex" } });
    if (message.method === "account/read") fake.respond(requestId(message), { account: { type: "chatgpt", planType: "pro" }, requiresOpenaiAuth: false });
  });
  const client = await start();
  expect(JSON.parse(child.writes[1]!)).toEqual({ jsonrpc: "2.0", method: "initialized" });
  await expect(client.readAccount()).resolves.toEqual({ account: { type: "chatgpt", planType: "pro" }, requiresOpenaiAuth: false });
  client.close();
  expect(child.killed).toBe(1);
});

test.each(["coalesced", "bytewise", "strings"])("JSON-RPC preserves text across %s stdout reads", async (reads) => {
  const f = clientWith((child, message) => {
    if (message.method === "initialize") child.respond(requestId(message), {});
  });
  const client = await f.start({ protocolProfile: "voice" });
  const received: unknown[] = [];
  client.onNotification(notification => received.push(notification.params));
  try {
    // The provider's flat transcript notifications carry literal UTF-8 and
    // JSON-escaped whitespace on the same stdio transport as account replies.
    const params = [
      { threadId: "fixture", role: "assistant", delta: "Hello " },
      { threadId: "fixture", role: "assistant", delta: " " },
      { threadId: "fixture", role: "assistant", delta: "world Привіт ї😀\t\n`a  b`\u200b " },
      { threadId: "fixture", role: "assistant", text: "Hello  world Привіт ї😀\t\n`a  b`\u200b " },
    ];
    const wire = params.map((value, index) => JSON.stringify({
      method: `thread/realtime/transcript/${index === 3 ? "done" : "delta"}`, params: value,
    }) + "\n").join("");
    if (reads === "bytewise") {
      const bytes = Buffer.from(wire, "utf8");
      for (let index = 0; index < bytes.length; index++) f.child.output(bytes.subarray(index, index + 1));
    } else f.child.output(reads === "strings" ? wire : Buffer.from(wire, "utf8"));
    expect(received).toEqual([
      { threadId: "fixture", role: "assistant", delta: "Hello " },
      { threadId: "fixture", role: "assistant", delta: " " },
      { threadId: "fixture", role: "assistant", delta: "world Привіт ї😀\t\n`a  b`\u200b " },
      { threadId: "fixture", role: "assistant", text: "Hello  world Привіт ї😀\t\n`a  b`\u200b " },
    ]);
    const deltas = received.slice(0, 3) as { delta: string }[];
    expect(deltas.map(value => value.delta).join("")).toBe("Hello  world Привіт ї😀\t\n`a  b`\u200b ");
    expect(Buffer.from(deltas[2]!.delta).equals(Buffer.from("world Привіт ї😀\t\n`a  b`\u200b "))).toBe(true);
  } finally { client.close(); }
});

test("a child closing mid-codepoint rejects its pending response without publishing partial text", async () => {
  const f = clientWith((child, message) => {
    if (message.method === "initialize") child.respond(requestId(message), {});
    if (message.method === "thread/read") {
      const bytes = Buffer.from(`{"id":${requestId(message)},"result":{"text":"ї`);
      child.output(bytes.subarray(0, bytes.length - 1));
      child.exit();
    }
  });
  const client = await f.start({ protocolProfile: "thread-control" });
  try {
    await expect(client.request("thread/read", { threadId: "fixture" })).rejects.toThrow("exited");
  } finally { client.close(); }
});

test("headerless app-server responses, notifications, and requests keep the client healthy", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {}, true);
    if (message.method === "account/read") fake.respond(requestId(message), { account: { type: "chatgpt" }, requiresOpenaiAuth: true }, true);
  });
  const client = await start();
  const notifications: string[] = [];
  client.onNotification((message) => notifications.push(message.method));
  client.onRequest(() => ({ answers: {} }));
  child.output('{"method":"account/rateLimits/updated","params":{}}\n');
  child.output('{"id":"request-1","method":"item/tool/requestUserInput","params":{}}\n');
  await expect(client.readAccount()).resolves.toEqual({ account: { type: "chatgpt" }, requiresOpenaiAuth: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(notifications).toEqual(["account/rateLimits/updated"]);
  expect(JSON.parse(child.writes.at(-1)!)).toEqual({ jsonrpc: "2.0", id: "request-1", result: { answers: {} } });
  client.close();
});

test("out-of-order responses stay attached to their request ids", async () => {
  const pending: Record<string, number> = {};
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/read") pending.account = requestId(message);
    if (message.method === "account/rateLimits/read") {
      pending.limits = requestId(message);
      fake.respond(pending.limits, { rateLimits: { primary: { usedPercent: 12, resetsAt: 42 } } });
      fake.respond(pending.account!, { account: null, requiresOpenaiAuth: true });
    }
  });
  const client = await start();
  const account = client.readAccount();
  const limits = client.readRateLimits();
  await expect(account).resolves.toEqual({ account: null, requiresOpenaiAuth: true });
  await expect(limits).resolves.toEqual({ rateLimits: { primary: { usedPercent: 12, resetsAt: 42, windowDurationMins: null }, secondary: null, planType: null }, resetCredits: null });
  expect(child.writes.map((line) => JSON.parse(line)).find((message) => message.method === "account/rateLimits/read")).toEqual({ jsonrpc: "2.0", id: pending.limits, method: "account/rateLimits/read" });
  client.close();
});

test("the daily usage read asks account/usage/read alone, with no thread, and takes the provider's days", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/usage/read") fake.respond(requestId(message), { summary: { lifetimeTokens: 7 }, threadUsage: null,
      dailyUsageBuckets: [{ startDate: "2026-12-21", tokens: 1_000 }, { startDate: "2026-12-22", tokens: 0 }, { startDate: "2026-12-21", tokens: 5 }] });
  });
  const client = await start({ protocolProfile: "quota", readProtocolVersion: () => "0.178.0" });
  await expect(client.readDailyUsage()).resolves.toEqual(new Map([["2026-12-21", 1_005], ["2026-12-22", 0]]));
  client.close();
  const sent = child.writes.map((line) => JSON.parse(line) as { method: string; params?: unknown });
  expect(sent.map((message) => message.method)).toEqual(["initialize", "initialized", "account/usage/read"]);
  expect(sent.at(-1)).not.toHaveProperty("params");
});

test("an account total the provider does not send or sends broken is not read as zero days", async () => {
  const answer = async (response: unknown) => {
    const { start } = clientWith((fake, message) => {
      if (message.method === "initialize") fake.respond(requestId(message), {});
      if (message.method === "account/usage/read") fake.respond(requestId(message), response);
    });
    const client = await start({ readProtocolVersion: () => "0.178.0" });
    try { return await client.readDailyUsage(); } finally { client.close(); }
  };
  await expect(answer({ summary: {}, dailyUsageBuckets: null })).resolves.toBeNull();
  await expect(answer({ summary: {} })).resolves.toBeNull();
  for (const response of [{}, { summary: {}, dailyUsageBuckets: {} }, { summary: {}, dailyUsageBuckets: [{ startDate: "21.12.2026", tokens: 1 }] },
    { summary: {}, dailyUsageBuckets: [{ startDate: "2026-12-21", tokens: -1 }] }, { summary: {}, dailyUsageBuckets: [{ startDate: "2026-12-21" }] }]) {
    await expect(answer(response)).rejects.toThrow("account/usage/read response");
  }
});

test("rejects impossible calendar days", async () => {
  const answer = async (startDate: string) => {
    const { start } = clientWith((fake, message) => {
      if (message.method === "initialize") fake.respond(requestId(message), {});
      if (message.method === "account/usage/read") fake.respond(requestId(message), { summary: {}, dailyUsageBuckets: [{ startDate: "2026-11-30", tokens: 1 }, { startDate, tokens: 2 }] });
    });
    const client = await start({ readProtocolVersion: () => "0.178.0" });
    try { return await client.readDailyUsage(); } finally { client.close(); }
  };
  for (const date of ["2026-11-31", "2026-11-32", "2026-02-29", "2026-13-01", "2026-00-10", "2026-11-00"]) {
    await expect(answer(date)).rejects.toThrow("invalid daily bucket");
  }
  await expect(answer("2028-02-29")).resolves.toEqual(new Map([["2026-11-30", 1], ["2028-02-29", 2]]));
});

test("response ids require exact correlation while unknown and duplicate replies are quarantined", async () => {
  const mismatched = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/read") {
      fake.output(JSON.stringify({ id: String(requestId(message)), result: { account: { type: "wrong-id" }, requiresOpenaiAuth: false } }) + "\n");
      fake.respond(requestId(message), { account: null, requiresOpenaiAuth: true });
    }
  });
  const first = await mismatched.start();
  await expect(first.readAccount()).resolves.toEqual({ account: null, requiresOpenaiAuth: true });
  expect(mismatched.child.signals).toEqual([]);
  first.close();

  const duplicate = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/read") {
      const id = requestId(message);
      fake.respond(id, { account: null, requiresOpenaiAuth: true }, true);
      fake.respond(id, { account: null, requiresOpenaiAuth: true }, true);
    }
  });
  const second = await duplicate.start();
  await expect(second.readAccount()).resolves.toEqual({ account: null, requiresOpenaiAuth: true });
  expect(duplicate.child.signals).toEqual([]);
  await expect(second.readAccount()).resolves.toEqual({ account: null, requiresOpenaiAuth: true });
  second.close();
});

test("device-code login validates official challenge fields and forwards completion notifications safely", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/login/start") fake.respond(requestId(message), { type: "chatgptDeviceCode", loginId: "login-1", verificationUrl: "https://auth.openai.com/device", userCode: "ABCD-1234" });
  });
  const client = await start();
  const seen: string[] = [];
  client.onNotification((notification) => seen.push(notification.method));
  await expect(client.startDeviceLogin()).resolves.toEqual({ loginId: "login-1", verificationUrl: "https://auth.openai.com/device", userCode: "ABCD-1234" });
  child.output('{"jsonrpc":"2.0","method":"account/login/completed","params":{"loginId":"login-1","success":true}}\n');
  expect(seen).toEqual(["account/login/completed"]);
  client.close();
});

test("successor thread methods use the structured fork, resume, read, name, and goal ports", async () => {
  const methods: Array<{ method: string; params: unknown }> = [];
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") return fake.respond(requestId(message), {});
    if (message.method === "initialized") return;
    if (typeof message.method !== "string") return;
    methods.push({ method: message.method, params: message.params });
    if (message.method === "thread/fork") fake.respond(requestId(message), { thread: { id: "fork-1", path: "/source/fork-1.jsonl" } });
    else if (message.method === "config/read") fake.respond(requestId(message), { config: { mcp_servers: { playwright: {}, "telegram-readonly": {} } } });
    else if (message.method === "thread/resume") fake.respond(requestId(message), { thread: { id: "fork-1" } });
    else if (message.method === "thread/read") fake.respond(requestId(message), { thread: { id: "fork-1", path: "/target/fork-1.jsonl" } });
    else fake.respond(requestId(message), {});
  });
  const client = await start({ protocolProfile: "thread-control" });
  await expect(client.forkThread("source-1")).resolves.toEqual({ id: "fork-1", path: "/source/fork-1.jsonl" });
  await expect(client.resumeThread("fork-1", { path: "/target/fork-1.jsonl", cwd: "/repo", model: "gpt-5.6-terra", effort: "high", fast: true, serviceTier: "ultrafast", approvalPolicy: "never", sandbox: "read-only" }))
    .resolves.toEqual({ id: "fork-1", path: null });
  await expect(client.readThread("fork-1")).resolves.toEqual({ id: "fork-1", path: "/target/fork-1.jsonl" });
  await client.setThreadName("fork-1", "Title");
  await client.setThreadGoal("fork-1", "Ship");
  expect(methods.map((item) => item.method)).toEqual(["thread/fork", "config/read", "thread/resume", "thread/read", "thread/name/set", "thread/goal/set"]);
  expect(methods.find((item) => item.method === "thread/resume")?.params).toMatchObject({
    threadId: "fork-1",
    path: "/target/fork-1.jsonl",
    cwd: "/repo",
    model: "gpt-5.6-terra",
    serviceTier: "ultrafast",
    approvalPolicy: "never",
    sandbox: "read-only",
    config: {
      mcp_servers: { playwright: { enabled: false }, "telegram-readonly": { enabled: false } },
      features: { apps: false, plugins: false, multi_agent: false, realtime_conversation: true },
      include_apps_instructions: false,
      model_reasoning_effort: "high",
    },
  });
  client.close();
});

test.each([false, true])("account fork and validation resume preserve skills policy (delegated=%s)", async (delegated) => {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialized") return;
    if (message.method === "config/read") return fake.respond(requestId(message), { config: { mcp_servers: {} } });
    if (message.method === "initialize") return fake.respond(requestId(message), {});
    requests.push(message as typeof requests[number]);
    fake.respond(requestId(message), { thread: { id: "skills-thread" } });
  });
  const client = await start({ protocolProfile: "thread-control" });
  try {
    const options = { omitSkillsInstructions: delegated };
    await client.forkThread("source", options);
    await client.resumeThread("skills-thread", options);
    expect(requests.map(row => row.method)).toEqual(["thread/fork", "thread/resume"]);
    for (const row of requests) expect((row.params.config as Record<string, unknown> | undefined)?.skills)
      .toEqual(delegated ? { include_instructions: false } : undefined);
  } finally { client.close(); }
});

test("account thread resume reads all five memory states on the same client", async () => {
  const previous = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "account-memory-source-")); process.env.LLV_STATE_DIR = root;
  const configs: Array<{ features: { memories?: boolean } }> = [];
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    else if (message.method === "config/read") fake.respond(requestId(message), { config: { mcp_servers: {} } });
    else if (message.method === "thread/resume") {
      configs.push((message.params as { config: typeof configs[number] }).config);
      fake.respond(requestId(message), { thread: { id: "fixture-thread" } });
    }
  });
  const client = await start({ protocolProfile: "thread-control" });
  try {
    for (const state of SOURCE_STATES) {
      chooseSource(state);
      await client.resumeThread("fixture-thread", { cwd: root });
      expect(configs.at(-1)!.features.memories).toBe(sourceTurnsEnginesOff(state) ? false : undefined);
    }
    expect(configs[1]).toEqual(configs[0]);
  } finally {
    client.close();
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("post-dispatch fork protocol failures have an unknown outcome", async () => {
  const malformedFrame = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "thread/fork") fake.output("not json\n");
  });
  const malformedClient = await malformedFrame.start();
  const malformedError = await malformedClient.forkThread("source-1").catch((error: unknown) => error);
  expect(malformedError).toMatchObject({ outcome: "unknown" });

  const malformedPayload = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "thread/fork") fake.respond(requestId(message), { thread: { path: "/source/fork-1.jsonl" } });
  });
  const payloadClient = await malformedPayload.start();
  const payloadError = await payloadClient.forkThread("source-1").catch((error: unknown) => error);
  expect(payloadError).toMatchObject({ outcome: "unknown" });
  payloadClient.close();
});

test("malformed output and protocol errors reject safely with redacted details", async () => {
  const malformed = clientWith((fake, message) => {
    if (message.method === "initialize") fake.output("not json\n");
  });
  await expect(malformed.start()).rejects.toThrow("protocol error");
  expect(malformed.child.killed).toBe(1);

  const credentialLabel = ["access", "token"].join("_");
  const credentialValue = ["secret", "value"].join("-");
  const serverFailure = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/read") fake.failRequest(requestId(message), `${credentialLabel}=${credentialValue}`);
  });
  const client = await serverFailure.start();
  await expect(client.readAccount()).rejects.not.toThrow(credentialValue);
  client.close();
});

test("a child exit rejects an in-flight request and reaps the child", async () => {
  const child = new FakeChild();
  child.onWrite = (message) => {
    if (message.method === "initialize") child.respond(requestId(message), {});
  };
  const clock = new FakeClock();
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const client = await CodexAppServerClient.start({
    launchBinary: "/fixture/codex",
    readProtocolVersion: () => "0.162.1",
    home: "/fake/home",
    spawn: () => child as never,
    clock,
    signalProcess: (pid, signal) => { signals.push({ pid, signal }); },
  });
  const pending = client.readAccount();
  child.exit();
  await expect(pending).rejects.toThrow("exited");
  clock.runAll();
  expect(signals).toEqual([
    { pid: -4242, signal: "SIGTERM" },
    { pid: -4242, signal: "SIGKILL" },
  ]);
  expect(child.killed).toBe(0);
});

test("fragmented and coalesced JSONL messages preserve request and notification ordering", async () => {
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/read") {
      const line = JSON.stringify({ jsonrpc: "2.0", id: requestId(message), result: { account: null, requiresOpenaiAuth: true } }) + "\n";
      fake.output(line.slice(0, 17));
      fake.output(line.slice(17) + JSON.stringify({ jsonrpc: "2.0", method: "account/login/completed", params: { loginId: "one", success: true } }) + "\n");
    }
  });
  const client = await start();
  const seen: string[] = [];
  client.onNotification((notification) => seen.push(notification.method));
  await expect(client.readAccount()).resolves.toEqual({ account: null, requiresOpenaiAuth: true });
  expect(seen).toEqual(["account/login/completed"]);
  client.close();
});

test("coalesced bounded frames exceed no transport limit", async () => {
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/read") {
      const padding = "x".repeat(600_000);
      fake.output(JSON.stringify({ id: requestId(message), result: { account: null, requiresOpenaiAuth: true, padding } }) + "\n" +
        JSON.stringify({ method: "account/updated", params: { padding } }) + "\n");
    }
  });
  const client = await start();
  await expect(client.readAccount()).resolves.toEqual({ account: null, requiresOpenaiAuth: true });
  client.close();
});

test("structured server requests receive a response and leave the app-server transport healthy", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/read") fake.respond(requestId(message), { account: null, requiresOpenaiAuth: true });
  });
  const client = await start();
  client.onRequest((request) => {
    expect(request.method).toBe("item/tool/requestUserInput");
    return { answers: { size: { answers: ["small"] } } };
  });
  child.output('{"jsonrpc":"2.0","id":77,"method":"item/tool/requestUserInput","params":{"questions":[]}}\n');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(JSON.parse(child.writes.at(-1)!)).toEqual({ jsonrpc: "2.0", id: 77, result: { answers: { size: { answers: ["small"] } } } });
  await expect(client.readAccount()).resolves.toEqual({ account: null, requiresOpenaiAuth: true });
  client.close();
});

test("an ambiguous request timeout closes the transport and ignores later bytes", async () => {
  const clock = new FakeClock();
  const child = new FakeChild();
  child.onWrite = (message) => {
    if (message.method === "initialize") child.respond(requestId(message), {});
  };
  const client = await CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", signalProcess: signalFakeGroup, home: "/fake/home", spawn: () => child as never, clock, requestTimeoutMs: 1, shutdownGraceMs: 1 });
  const seen: string[] = [];
  client.onNotification((notification) => seen.push(notification.method));
  const pending = client.readAccount();
  clock.runAll();
  await expect(pending).rejects.toThrow("timed out");
  expect(child.signals).toContain("SIGTERM");
  child.respond(2, { account: { type: "chatgpt" }, requiresOpenaiAuth: false });
  child.output('{"jsonrpc":"2.0","method":"account/login/completed","params":{"loginId":"late","success":true}}\n');
  expect(seen).toEqual([]);
});

test("oversized unterminated JSONL fails with a bounded buffer", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
  });
  const client = await start({ maxStdoutBufferBytes: 128 });
  const pending = client.readAccount();
  child.output("x".repeat(129));
  await expect(pending).rejects.toThrow("oversized unterminated JSONL line");
  expect(child.signals).toContain("SIGTERM");
});

test("the default transport accepts a JSONL response larger than the legacy one-megabyte cap", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
  });
  const client = await start();
  const pending = client.readAccount();
  child.output(JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    result: {
      account: { type: "chatgpt", padding: "x".repeat(2 * 1024 * 1024) },
      requiresOpenaiAuth: true,
    },
  }) + "\n");
  await expect(pending).resolves.toEqual({ account: { type: "chatgpt" }, requiresOpenaiAuth: true });
  client.close();
});

test("a fragmented 25 MB JSONL response is accumulated without quadratic event-loop work", async () => {
  const { child, start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
  });
  const client = await start();
  const pending = client.readAccount();
  const frame = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    result: {
      account: { type: "chatgpt", padding: "x".repeat(25 * 1024 * 1024) },
      requiresOpenaiAuth: true,
    },
  }) + "\n";
  const byteLength = Buffer.byteLength.bind(Buffer);
  let bytesScanned = 0;
  const byteLengthSpy = spyOn(Buffer, "byteLength").mockImplementation((value, encoding) => {
    bytesScanned += typeof value === "string" ? value.length : value.byteLength;
    return byteLength(value, encoding);
  });
  try {
    for (let offset = 0; offset < frame.length; offset += 64 * 1024) {
      child.output(frame.slice(offset, offset + 64 * 1024));
    }
    await expect(pending).resolves.toEqual({ account: { type: "chatgpt" }, requiresOpenaiAuth: true });
    // Each fragment is measured once. Rebuilding and measuring the accumulated
    // line on every fragment makes this total quadratic in the response size.
    expect(bytesScanned).toBeLessThanOrEqual(frame.length * 2);
  } finally {
    byteLengthSpy.mockRestore();
    client.close();
  }
});

test("SIGTERM acknowledgement and escalation both end in a reaped child", async () => {
  const acknowledged = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
  });
  const client = await acknowledged.start();
  const acknowledgedReaped: string[] = [];
  client.onLifecycle((event) => { if (event.type === "reaped") acknowledgedReaped.push(event.type); });
  client.close();
  expect(acknowledged.child.signals).toEqual(["SIGTERM"]);
  acknowledged.child.emit("close", 0, "SIGTERM");
  expect(acknowledgedReaped).toEqual(["reaped"]);

  const clock = new FakeClock();
  const unacknowledged = new FakeChild();
  unacknowledged.onWrite = (message) => { if (message.method === "initialize") unacknowledged.respond(requestId(message), {}); };
  const reaped: string[] = [];
  const escalating = await CodexAppServerClient.start({ launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", signalProcess: signalFakeGroup, home: "/fake/home", spawn: () => unacknowledged as never, clock, shutdownGraceMs: 1 });
  escalating.onLifecycle((event) => { if (event.type === "reaped") reaped.push(event.type); });
  escalating.close();
  clock.runAll();
  expect(unacknowledged.signals).toEqual(["SIGTERM", "SIGKILL"]);
  unacknowledged.emit("close", null, "SIGKILL");
  expect(reaped).toEqual(["reaped"]);
});

test("shutdown escalates the detached process group after its leader exits during grace", async () => {
  const child = new FakeChild();
  child.onWrite = (message) => {
    if (message.method === "initialize") child.respond(requestId(message), {});
  };
  const clock = new FakeClock();
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const client = await CodexAppServerClient.start({
    launchBinary: "/fixture/codex",
    readProtocolVersion: () => "0.162.1",
    home: "/fake/home",
    spawn: () => child as never,
    clock,
    signalProcess: (pid, signal) => {
      signals.push({ pid, signal });
      if (signal === "SIGKILL") throw new Error("group exited");
    },
  });

  client.close();

  child.emit("close", 0, "SIGTERM");
  clock.runAll();

  expect(signals).toEqual([
    { pid: -4242, signal: "SIGTERM" },
    { pid: -4242, signal: "SIGKILL" },
  ]);
  expect(child.signals).toEqual([]);
});

test("unexpected leader exit still cleans its detached process group", async () => {
  const child = new FakeChild();
  child.onWrite = (message) => {
    if (message.method === "initialize") child.respond(requestId(message), {});
  };
  const clock = new FakeClock();
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  await CodexAppServerClient.start({
    launchBinary: "/fixture/codex",
    readProtocolVersion: () => "0.162.1",
    home: "/fake/home",
    spawn: () => child as never,
    clock,
    signalProcess: (pid, signal) => {
      signals.push({ pid, signal });
      if (signal === "SIGTERM") throw new Error("group exited");
    },
  });

  child.emit("close", 0, null);
  clock.runAll();

  expect(signals).toEqual([
    { pid: -4242, signal: "SIGTERM" },
    { pid: -4242, signal: "SIGKILL" },
  ]);
  expect(child.signals).toEqual([]);
});

test("account/rateLimits/read carries the reset-credit summary when the app-server sends one (#1373)", async () => {
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/rateLimits/read") {
      fake.respond(requestId(message), {
        rateLimits: { primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 1_788_768_514 }, secondary: null, planType: "pro" },
        rateLimitsByLimitId: { codex: { primary: { usedPercent: 100 } } },
        rateLimitResetCredits: {
          availableCount: 1,
          credits: [
            { id: "credit-one", resetType: "codexRateLimits", status: "available", grantedAt: 1_787_357_295, expiresAt: 1_789_949_295, title: "Full reset", description: "one free reset" },
            { id: "credit-two", resetType: "mystery", status: "later", grantedAt: 1_787_357_296, expiresAt: null },
            { notACredit: true },
          ],
        },
      });
    }
  });
  const client = await start();
  await expect(client.readRateLimits()).resolves.toEqual({
    rateLimits: { primary: { usedPercent: 100, resetsAt: 1_788_768_514, windowDurationMins: 10_080 }, secondary: null, planType: "pro" },
    resetCredits: {
      availableCount: 1,
      credits: [
        { id: "credit-one", resetType: "codexRateLimits", status: "available", grantedAt: 1_787_357_295, expiresAt: 1_789_949_295, title: "Full reset", description: "one free reset" },
        { id: "credit-two", resetType: "mystery", status: "unknown", grantedAt: 1_787_357_296, expiresAt: null, title: null, description: null },
      ],
    },
  });
  client.close();
});

test("account/rateLimits/read says whether the limit is reached even when every window has room", async () => {
  let reachedType: unknown = "workspace_member_usage_limit_reached";
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/rateLimits/read") fake.respond(requestId(message), { rateLimits: { primary: { usedPercent: 10 }, ...(reachedType === undefined ? {} : { rateLimitReachedType: reachedType }) } });
  });
  const client = await start();
  await expect(client.readRateLimits()).resolves.toMatchObject({ rateLimits: { primary: { usedPercent: 10 } }, limitReached: true });
  reachedType = null;
  await expect(client.readRateLimits()).resolves.toMatchObject({ limitReached: false });
  // An app-server that does not report the marker leaves the question open.
  reachedType = undefined;
  expect(await client.readRateLimits()).not.toHaveProperty("limitReached");
  client.close();
});

test("account/rateLimits/read retains paid balance separately from reset credits", async () => {
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/rateLimits/read") fake.respond(requestId(message), {
      rateLimits: { primary: { usedPercent: 99 }, credits: { hasCredits: true, balance: "12.50", unlimited: false } },
      rateLimitResetCredits: { availableCount: 1 },
    });
  });
  const client = await start();
  try {
    expect(await client.readRateLimits()).toMatchObject({ rateLimits: { credits: { hasCredits: true, balance: "12.50", unlimited: false } },
      resetCredits: { availableCount: 1 } });
  } finally { client.close(); }
});

test("a count-only or malformed reset-credit summary degrades to count-only or null, never a throw", async () => {
  let shape: unknown = { availableCount: 2, credits: null };
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/rateLimits/read") fake.respond(requestId(message), { rateLimits: { primary: { usedPercent: 5 } }, rateLimitResetCredits: shape });
  });
  const client = await start();
  await expect(client.readRateLimits()).resolves.toMatchObject({ resetCredits: { availableCount: 2, credits: null } });
  shape = { availableCount: -1 };
  await expect(client.readRateLimits()).resolves.toMatchObject({ resetCredits: null });
  shape = "nope";
  await expect(client.readRateLimits()).resolves.toMatchObject({ resetCredits: null });
  client.close();
});

test("consuming a reset credit sends the idempotency key and returns the backend's outcome (#1373)", async () => {
  const sent: Record<string, unknown>[] = [];
  let outcome: unknown = "reset";
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") fake.respond(requestId(message), {});
    if (message.method === "account/rateLimitResetCredit/consume") {
      sent.push(message.params as Record<string, unknown>);
      fake.respond(requestId(message), { outcome });
    }
  });
  const client = await start();
  await expect(client.consumeRateLimitResetCredit({ idempotencyKey: "attempt-one" })).resolves.toBe("reset");
  expect(sent[0]).toEqual({ idempotencyKey: "attempt-one" });
  outcome = "noCredit";
  await expect(client.consumeRateLimitResetCredit({ idempotencyKey: "attempt-two", creditId: "credit-one" })).resolves.toBe("noCredit");
  expect(sent[1]).toEqual({ idempotencyKey: "attempt-two", creditId: "credit-one" });
  outcome = "surprise";
  await expect(client.consumeRateLimitResetCredit({ idempotencyKey: "attempt-three" })).rejects.toThrow("rateLimitResetCredit/consume response is malformed");
});


test.each(["config", "fallback", "allowed"] as const)("resume authority after %s response", async (boundary) => {
  let allowed = true;
  let resumes = 0;
  const { start } = clientWith((fake, message) => {
    if (message.method === "initialize") return fake.respond(requestId(message), {});
    if (message.method === "initialized") return;
    if (message.method === "config/read") {
      if (boundary === "config") allowed = false;
      return fake.respond(requestId(message), { config: { mcp_servers: {} } });
    }
    if (message.method === "thread/resume") {
      resumes++;
      expect(message.params).not.toHaveProperty("assertCurrent");
      if (boundary === "fallback" && resumes === 1) {
        allowed = false;
        return fake.failRequest(requestId(message), "not supported");
      }
      return fake.respond(requestId(message), { thread: { id: "source" } });
    }
    throw new Error("unexpected fixture method");
  });
  const client = await start();
  try {
    const resume = client.resumeThread("source", { assertCurrent() { if (!allowed) throw new Error("ownership changed"); } });
    if (boundary === "allowed") await expect(resume).resolves.toEqual({ id: "source", path: null });
    else await expect(resume).rejects.toThrow("ownership changed");
    expect(resumes).toBe(boundary === "config" ? 0 : 1);
  } finally { client.close(); }
});


test("migration client rechecks caller custody after protocol preparation before spawn", async () => {
  let allowed = true;
  let spawned = false;
  await expect(CodexAppServerClient.start({ home: "/fixture/home", launchBinary: "/fixture/codex",
    readProtocolVersion: () => { allowed = false; return "0.162.1"; },
    assertCurrent() { if (!allowed) throw new Error("launch owner changed"); },
    spawn: () => { spawned = true; throw new Error("unexpected spawn"); },
  })).rejects.toThrow("launch owner changed");
  expect(spawned).toBe(false);
});

/** A killed process whose new parent has not reaped it yet is dead too. */
const pidAlive = (pid: number) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && fs.existsSync("/proc/self/stat")) return false;
  }
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test("a process that opted in ends a wedged app-server group as it exits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "app-server-reap-"));
  const pidFile = path.join(root, "app-server.pid");
  const appServer = JSON.stringify(fileURLToPath(new URL("./codexAppServer.ts", import.meta.url)));
  // Ignores stdin EOF and SIGTERM, and never answers initialize.
  const wedged = "process.on('SIGTERM', () => {}); process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 60000);";
  const owner = `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import { CodexAppServerClient, reapCodexAppServersOnExit } from ${appServer};
    reapCodexAppServersOnExit();
    void CodexAppServerClient.start({ home: ${JSON.stringify(root)}, launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1",
      requestTimeoutMs: 600000, protocolProfile: "quota",
      spawn: () => {
        const child = spawn(process.execPath, ["--eval", ${JSON.stringify(wedged)}], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        // The client owns the child once this returns.
        setTimeout(() => process.exit(75), 50);
        return child;
      } }).catch(() => {});
    setInterval(() => {}, 60000);
  `;
  const child = spawn(process.execPath, ["--eval", owner], { stdio: ["ignore", "ignore", "inherit"] });
  let pid = 0;
  try {
    expect((await once(child, "close"))[0]).toBe(75);
    pid = Number(fs.readFileSync(pidFile, "utf8"));
    const deadline = Date.now() + 10_000;
    while (pidAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    expect(pidAlive(pid)).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (pid && pidAlive(pid)) try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("migration forks and resumes in the clean account home and returns canonical session paths", async () => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), "migration-clean-"));
  const child = new FakeChild();
  let home = "";
  const commands: Record<string, unknown>[] = [];
  child.onWrite = message => {
    if (typeof message.id !== "number") return;
    if (String(message.method).startsWith("thread/")) commands.push(message);
    child.respond(message.id, { config: { mcp_servers: {} }, thread: { id: "fixture", path: path.join(home, "sessions", "example.jsonl") } });
  };
  try {
    const client = await CodexAppServerClient.start({
      launchBinary: "/fixture/codex", readProtocolVersion: () => "0.162.1", signalProcess: signalFakeGroup,
      home: account, protocolProfile: "thread-control", cleanRepository: false,
      spawn(directory, args) {
        home = directory;
        expect(args).toContain("project_doc_max_bytes=0");
        expect(args).toContain("skills.include_instructions=false");
        return child as never;
      },
    });
    try {
      expect(home).not.toBe(fs.realpathSync(account));
      for (const result of [await client.forkThread("original"), await client.resumeThread("fixture"), await client.readThread("fixture")]) {
        expect(result.path).toBe(path.join(fs.realpathSync(account), "sessions", "example.jsonl"));
      }
      for (const command of commands.slice(0, 2)) {
        expect(command.params).toMatchObject({ config: { skills: { include_instructions: false } } });
      }
    } finally { client.close(); child.exit(); }
  } finally { fs.rmSync(account, { recursive: true, force: true }); }
});
