import { ownFixtureTree, stopFixtureTree, stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { CODEX_SINGLE_AGENT_FEATURES, codexAppServerFeatureArgs, codexApprovalReviewer, codexSubagentArgs, codexSubagentConfig, codexVideoAppArgs, codexVideoAppModel, codexVideoAppThreadConfig, parseCodexFeatures, readCodexFeatures, setCodexFeatureReaderForTest } from "./codexSpawnPolicy";
import { reviewerCommand, prepareHeadlessPublication } from "./headless";
import { buildEphemeralCommand } from "./ephemeral";
import type { AccountContext } from "@/lib/accounts/contracts";
import { headlessCodexThreadConfig } from "@/lib/codexHeadlessConfig";

let restoreFeatureReader: () => void;
beforeEach(() => { restoreFeatureReader = setCodexFeatureReaderForTest(undefined); });
afterEach(() => restoreFeatureReader());

test("every agent-spawning feature of the installed CLI is classified by the policy", () => {
  const binary = process.env.LLV_CODEX_BINARY ?? "codex";
  const installed = readCodexFeatures(binary);
  const agentFeatures = installed.filter((feature) => /agent|collab|fanout|guardian|memories|daemon/.test(feature.name));
  expect(agentFeatures.length).toBeGreaterThan(0);
  // The native parser proves every emitted flag is accepted, without a turn,
  // subscription credentials, tools, or a real sub-agent.
  const effective = spawnSync(binary, [...codexSubagentArgs(binary), "features", "list"], { encoding: "utf8", timeout: 10_000 });
  expect(effective.status).toBe(0);
  const actual = parseCodexFeatures(effective.stdout);
  expect(actual.map((feature) => feature.name)).toEqual(installed.map((feature) => feature.name));
  for (const feature of actual) {
    if (feature.stage !== "removed" && !CODEX_SINGLE_AGENT_FEATURES.has(feature.name)) expect(feature.enabled).toBe(false);
  }
});

test("unknown features default off regardless of their spelling or default", () => {
  const features = parseCodexFeatures("multi_agent stable true\nmulti_agent_v2 stable false\nfuture_worker stable true\nfuture_branch experimental false\nshell_tool stable true");
  const restore = setCodexFeatureReaderForTest(() => features);
  try {
    const args = codexSubagentArgs("fixture");
    expect(args).toContain("agents.enabled=false");
    expect(args).toContain('approvals_reviewer="user"');
    for (const name of ["multi_agent", "multi_agent_v2", "future_worker", "future_branch"]) {
      expect(args[args.indexOf(name) - 1]).toBe("--disable");
    }
    expect(args).not.toContain("shell_tool");
    expect(codexSubagentArgs("fixture", true)).toEqual(["-c", "agents.enabled=true"]);
  } finally { restore(); }
});

test("native CLI denial overrides legacy aliases in account and trusted project config", () => {
  const binary = process.env.LLV_CODEX_BINARY ?? "codex";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-alias-policy-test-"));
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  const project = path.join(root, "project");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.join(root, "tmp"));
  fs.mkdirSync(path.join(project, ".codex"), { recursive: true });
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome,
    XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
    LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
  const hostile = "[features]\nmemory_tool=true\ntelepathy=true\nconnectors=true\ncollab=true\n";
  try {
    expect(spawnSync("git", ["init", project], { env }).status).toBe(0);
    for (const layer of ["account", "project"]) {
      fs.writeFileSync(path.join(codexHome, "config.toml"), layer === "account" ? hostile
        : `[projects.${JSON.stringify(project)}]\ntrust_level="trusted"\n`);
      fs.writeFileSync(path.join(project, ".codex", "config.toml"), layer === "project" ? hostile : "");
      const inventory = (args: string[]) => {
        const result = spawnSync(binary, [...args, "features", "list"], { env, cwd: project, encoding: "utf8", timeout: 10_000 });
        expect(result.status).toBe(0);
        return parseCodexFeatures(result.stdout);
      };
      const before = inventory([]);
      const after = inventory(codexSubagentArgs(binary, false, env, { codexHome }));
      const granted = inventory(codexSubagentArgs(binary, true, env, { codexHome }));
      for (const name of ["memories", "chronicle", "apps", "multi_agent"]) {
        expect(before.find((feature) => feature.name === name)?.enabled).toBe(true);
        expect(after.find((feature) => feature.name === name)?.enabled).toBe(false);
        expect(granted.find((feature) => feature.name === name)?.enabled).toBe(true);
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("an explicit synchronous Guardian reviewer is overridden only for denied launches", async () => {
  const binary = process.env.LLV_CODEX_BINARY ?? "codex";
  for (const allowed of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reviewer-policy-test-"));
    const home = path.join(root, "home");
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(path.join(root, "tmp"));
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'approvals_reviewer="auto_review"\n[features]\nguardian_approval=false\nguardianv2=false\napps=false\nplugins=false\n[analytics]\nenabled=false\n');
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome,
      XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
      LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
    const child = spawn(binary, [...codexSubagentArgs(binary, allowed, env), "app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout });
    let reaped = false;
    const done = new Promise<void>((resolve) => { child.once("close", () => { reaped = true; resolve(); }); });
    const timer = setTimeout(() => { if (!reaped) child.kill("SIGKILL"); }, 10_000);
    child.stderr.resume();
    let observed = false;
    try {
      child.stdin.write(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "policy-fixture", version: "1" }, capabilities: { experimentalApi: true } } }) + "\n");
      for await (const line of lines) {
        const response = JSON.parse(line);
        if (response.id === 1) {
          expect(response.error).toBeUndefined();
          child.stdin.write(JSON.stringify({ id: 2, method: "config/read", params: { includeLayers: false } }) + "\n");
        }
        if (response.id === 2) {
          expect(response.error).toBeUndefined();
          expect(response.result.config.approvals_reviewer).toBe(allowed ? "auto_review" : "user");
          observed = true;
          break;
        }
      }
      expect(observed).toBe(true);
    } finally {
      lines.close();
      child.stdin.end();
      await stopFixtureProcess(child);
      await done;
      clearTimeout(timer);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}, 30_000);

test("an approval-capable granted launch names the account's reviewer, or a person", () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reviewer-choice-test-"));
  const file = path.join(codexHome, "config.toml");
  const restore = setCodexFeatureReaderForTest(() => []);
  const reviewerArg = (allowed: boolean, approvalPolicy?: string | null) =>
    codexSubagentArgs("fixture", allowed, process.env, { codexHome, approvalPolicy }).filter((arg) => arg.startsWith("approvals_reviewer="));
  const check = (reviewer: string) => {
    // An omitted terminal policy leaves the choice to Codex, which may ask.
    for (const policy of ["on-request", "untrusted", null, undefined]) {
      expect(codexApprovalReviewer(codexHome, true, policy)).toBe(reviewer);
      expect(reviewerArg(true, policy)).toEqual([`approvals_reviewer="${reviewer}"`]);
    }
    expect(codexApprovalReviewer(codexHome, true, "never")).toBeNull();
    expect(reviewerArg(true, "never")).toEqual([]);
    for (const policy of ["on-request", "never", undefined]) {
      expect(codexApprovalReviewer(codexHome, false, policy)).toBe("user");
      expect(reviewerArg(false, policy)).toEqual(['approvals_reviewer="user"']);
    }
  };
  try {
    check("user");
    for (const [config, reviewer] of [
      ["", "user"],
      ['approval_policy="on-request"\nsandbox_mode="workspace-write"\n', "user"],
      // A project or a later switch in the terminal can still turn asking on.
      ['approval_policy="never"\n', "user"],
      ['approvals_reviewer="auto_review"\n', "auto_review"],
      ['approvals_reviewer="guardian_subagent"\n', "guardian_subagent"],
      ['approvals_reviewer="user"\n', "user"],
      // A key of the same name inside a table belongs to that table.
      ['[notice]\napprovals_reviewer="auto_review"\n', "user"],
      ['# approvals_reviewer="auto_review"\n', "user"],
      ['approvals_reviewer="auto_review"\n[broken', "user"],
    ] as const) {
      fs.writeFileSync(file, config);
      check(reviewer);
    }
  } finally { restore(); fs.rmSync(codexHome, { recursive: true, force: true }); }
});

test("the installed Codex keeps the account's reviewer over a trusted project's, fresh and resumed", async () => {
  const binary = process.env.LLV_CODEX_BINARY ?? "codex";
  /* `named: false` drops the launch's reviewer and shows that the project
     setting is really in force in this fixture. */
  await Promise.all(([
    { account: "", project: "", named: true, expected: "user" },
    { account: "user", project: "", named: true, expected: "user" },
    { account: "auto_review", project: "", named: true, expected: "auto_review" },
    { account: "", project: "auto_review", named: true, expected: "user" },
    { account: "user", project: "auto_review", named: true, expected: "user" },
    { account: "auto_review", project: "user", named: true, expected: "auto_review" },
    { account: "user", project: "auto_review", named: false, expected: "auto_review" },
    { account: "auto_review", project: "user", named: false, expected: "user" },
  ] as const).map(async ({ account, project, named, expected }) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-reviewer-thread-test-")));
    const codexHome = path.join(root, "home", ".codex");
    const cwd = path.join(root, "project");
    for (const directory of [codexHome, path.join(root, "tmp"), path.join(cwd, ".codex"), path.join(cwd, ".git")]) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
    if (project) fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), `approvals_reviewer="${project}"\n`);
    fs.writeFileSync(path.join(codexHome, "config.toml"),
      `${account ? `approvals_reviewer="${account}"\n` : ""}[projects.${JSON.stringify(cwd)}]\ntrust_level="trusted"\n`);
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: path.join(root, "home"), CODEX_HOME: codexHome,
      XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
      LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
    const args = named
      ? codexSubagentArgs(binary, true, env, { codexHome, approvalPolicy: "on-request" }).filter((arg) => arg !== "--no-daemon")
      : ["-c", "agents.enabled=true"];
    const child = spawn(binary, [...args, "app-server"], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const done = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.stderr.resume();
    const waiting = new Map<number, (message: { error?: unknown; result?: unknown }) => void>();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => { const message = JSON.parse(line); waiting.get(message.id)?.(message); });
    let id = 0;
    const rpc = async (method: string, params: unknown) => {
      const request = ++id;
      const message = await new Promise<{ error?: unknown; result?: unknown }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 15_000);
        waiting.set(request, (value) => { clearTimeout(timer); resolve(value); });
        child.stdin.write(JSON.stringify({ id: request, method, params }) + "\n");
      });
      expect(message.error).toBeUndefined();
      return message.result as { thread: { id: string }; approvalsReviewer: string };
    };
    const access = { cwd, sandbox: "workspace-write", approvalPolicy: "on-request" };
    try {
      await rpc("initialize", { clientInfo: { name: "policy-fixture", version: "1" }, capabilities: { experimentalApi: true } });
      const started = await rpc("thread/start", access);
      await rpc("thread/inject_items", { threadId: started.thread.id, items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "fixture" }] }] });
      const resumed = await rpc("thread/resume", { threadId: started.thread.id, ...access });
      expect({ account, project, named, started: started.approvalsReviewer, resumed: resumed.approvalsReviewer })
        .toEqual({ account, project, named, started: expected, resumed: expected });
    } finally {
      lines.close();
      child.stdin.end();
      await stopFixtureProcess(child);
      await done;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }));
}, 30_000);

test("native app-server threads deny hostile legacy aliases and never request a background memory agent", async () => {
  const binary = process.env.LLV_CODEX_BINARY ?? "codex";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-thread-alias-test-"));
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.join(root, "tmp"));
  const catalog = path.join(root, "models.json");
  fs.writeFileSync(catalog, JSON.stringify({ models: [{
    slug: "policy-fixture", display_name: "Policy fixture", description: null,
    base_instructions: "Return the synthetic fixture answer.", supported_reasoning_levels: [],
    shell_type: "shell_command", visibility: "list", supported_in_api: true, priority: 0,
    availability_nux: null, upgrade: null, support_verbosity: false, default_verbosity: null,
    apply_patch_tool_type: "freeform", truncation_policy: { mode: "tokens", limit: 10000 },
    experimental_supported_tools: [], tool_mode: "direct", multi_agent_version: "v2", context_window: 32000, prefer_websockets: false,
  }] }));
  const subagentHeaders: Array<string | null> = [];
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    await request.arrayBuffer();
    subagentHeaders.push(request.headers.get("x-openai-subagent"));
    const output = { id: "fixture-message", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Fixture complete", annotations: [] }] };
    const events = [
      { type: "response.created", response: { id: "fixture-response" } },
      { type: "response.output_item.done", output_index: 0, item: output },
      { type: "response.completed", response: { id: "fixture-response", status: "completed", output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  fs.writeFileSync(path.join(codexHome, "config.toml"), [
    'model="policy-fixture"', 'model_provider="fixture"', `model_catalog_json=${JSON.stringify(catalog)}`,
    'approval_policy="never"', 'sandbox_mode="read-only"', 'web_search="disabled"',
    "[model_providers.fixture]", 'name="fixture"', `base_url="http://127.0.0.1:${provider.port}/v1"`,
    'wire_api="responses"', "requires_openai_auth=false", "supports_websockets=false",
    "[features]", "memory_tool=true", "telepathy=true", "connectors=true", "plugins=false",
    "[analytics]", "enabled=false",
  ].join("\n"));
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome,
    XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
    LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
  const inventory = readCodexFeatures(binary, env);
  // The real host's process overrides, followed by its real thread builder.
  const featureArgs = codexAppServerFeatureArgs(codexSubagentConfig(inventory, false), inventory);
  const args = ["-c", "agents.enabled=false", "-c", 'approvals_reviewer="user"', ...featureArgs.config,
    "app-server", ...featureArgs.disable, "--enable", "realtime_conversation"];
  const child = spawn(binary, args, { env, cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  let reaped = false;
  const done = new Promise<void>((resolve) => child.once("close", () => { reaped = true; resolve(); }));
  const lines = createInterface({ input: child.stdout });
  let nextId = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let complete!: () => void;
  const turnDone = new Promise<void>((resolve) => { complete = resolve; });
  lines.on("line", (line) => {
    const response = JSON.parse(line);
    if (response.method === "turn/completed") complete();
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    if (response.error) request.reject(new Error("Native policy fixture RPC failed"));
    else request.resolve(response.result);
  });
  const rpc = (method: string, params: unknown): Promise<unknown> => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const run = async () => {
    await rpc("initialize", { clientInfo: { name: "policy-fixture", version: "1" }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
    const configRead = await rpc("config/read", { cwd: root, includeLayers: false });
    const config = headlessCodexThreadConfig(configRead, false, [], [], "stdio", inventory);
    const started = await rpc("thread/start", { cwd: root, config, approvalPolicy: "never", approvalsReviewer: "user", sandbox: "read-only" }) as { thread: { id: string } };
    const threadId = started.thread.id;
    // The inventory outgrew one page of 200 rows.
    const listed: Array<{ name: string; enabled: boolean }> = [];
    let cursor: string | null = null;
    do {
      const page = await rpc("experimentalFeature/list", { threadId, limit: 200, cursor }) as { data: typeof listed; nextCursor: string | null };
      listed.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(listed.length).toBe(inventory.length);
    for (const name of ["memories", "chronicle", "apps"]) expect(listed.find((feature) => feature.name === name)?.enabled).toBe(false);
    await rpc("turn/start", { threadId, input: [{ type: "text", text: "Return fixture complete." }] });
    await turnDone;
    expect(subagentHeaders).toHaveLength(1);
    expect(subagentHeaders.every((header) => header === null)).toBe(true);
  };
  try {
    await Promise.race([run(), done.then(() => { throw new Error("Native policy fixture exited before verification completed"); })]);
  } finally {
    lines.close();
    child.stdin.end();
    if (!reaped) await stopFixtureProcess(child);
    await done;
    clearTimeout(timer);
    provider.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 25_000);

test("feature discovery refuses empty, malformed, duplicate and failed inventories", () => {
  for (const text of ["", "multi_agent stable unknown", "multi_agent stable true\nunparsed row", "multi_agent stable true\nmulti_agent stable false"]) {
    expect(() => parseCodexFeatures(text)).toThrow("could not be enumerated safely");
  }
  expect(() => readCodexFeatures("missing-codex-policy-fixture")).toThrow("refuses this launch");
});

test("terminal launches use their own daemon when the interpreter supports it", () => {
  const restore = setCodexFeatureReaderForTest(() => parseCodexFeatures("multi_agent stable true\ndaemon_auto_start stable true"));
  try {
    expect(codexSubagentArgs("fixture", false, process.env, { codexHome: "/missing-codex-home" })).toContain("--no-daemon");
    expect(codexSubagentArgs("fixture", true, process.env, { codexHome: "/missing-codex-home" })).toEqual(["--no-daemon", "-c", "agents.enabled=true", "-c", 'approvals_reviewer="user"']);
  } finally { restore(); }
  const older = setCodexFeatureReaderForTest(() => parseCodexFeatures("multi_agent stable true"));
  try {
    const args = codexSubagentArgs("fixture", false, process.env, { codexHome: "/missing-codex-home" });
    expect(args).not.toContain("--no-daemon");
    expect(args).not.toContain("multi_agent_v2");
    expect(args).toContain("multi_agent");
  } finally { older(); }
});

test("host-namespace discovery keeps shim HOME and isolates config on the shared mount", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-shim-policy-test-"));
  try {
    const binary = path.join(root, "fixture-cli");
    fs.writeFileSync(binary, '#!/bin/sh\n[ "$PWD" = "$HOME" ] || exit 1\n[ -d "$CODEX_HOME" ] || exit 2\ncase "$CODEX_HOME" in "$HOME"/.cache/delegatus/codex-feature-probes/*) ;; *) exit 3 ;; esac\nprintf "multi_agent stable true\\n"\n', { mode: 0o700 });
    expect(readCodexFeatures(binary, { ...process.env, HOME: root, LLV_DOCKER_NSENTER_SHIMS: "1" })).toEqual([{ name: "multi_agent", stage: "stable", enabled: true }]);
    expect(fs.readdirSync(path.join(root, ".cache", "delegatus", "codex-feature-probes"))).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const policy of ["old", "denied", "allowed", "headless", "ephemeral"] as const) {
  test(`installed v2 router checks ${policy} with product launch arguments`, async () => {
  const binary = process.env.LLV_CODEX_BINARY ?? "codex";
  const prompt = "Return fixture complete.";
  // A synthetic model selects v2 just as the affected model catalog does.
  // The provider returns only a final message: no tool or agent is executed.
  const model = {
    slug: "policy-fixture", display_name: "Policy fixture", description: null,
    base_instructions: "Return the synthetic fixture answer.",
    supported_reasoning_levels: [], shell_type: "shell_command", visibility: "list",
    supported_in_api: true, priority: 0, availability_nux: null, upgrade: null,
    support_verbosity: false, default_verbosity: null, apply_patch_tool_type: "freeform",
    truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [],
    tool_mode: "direct", multi_agent_version: "v2", context_window: 32000, prefer_websockets: false,
  };
  const collaboration = ["followup_task", "interrupt_agent", "list_agents", "send_message", "spawn_agent", "wait_agent"];

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-router-policy-test-"));
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.join(root, "tmp"));
  const catalog = path.join(root, "models.json");
  fs.writeFileSync(catalog, JSON.stringify({ models: [model] }));
  const tools = new Set<string>();
  let requests = 0;
  const collectNames = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if ("name" in value && typeof value.name === "string") tools.add(value.name);
    for (const nested of Object.values(value)) collectNames(nested);
  };
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    let bytes = Buffer.from(await request.arrayBuffer());
    if (request.headers.get("content-encoding") === "gzip") bytes = zlib.gunzipSync(bytes);
    const body = JSON.parse(bytes.toString()) as { tools?: unknown };
    collectNames(body.tools);
    requests += 1;
    const output = { id: "fixture-message", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Fixture complete", annotations: [] }] };
    const events = [
      { type: "response.created", response: { id: "fixture-response" } },
      { type: "response.output_item.done", output_index: 0, item: output },
      { type: "response.completed", response: { id: "fixture-response", status: "completed", output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    fs.writeFileSync(path.join(codexHome, "config.toml"), [
      'model="policy-fixture"', 'model_provider="fixture"', `model_catalog_json=${JSON.stringify(catalog)}`,
      'approval_policy="never"', 'sandbox_mode="read-only"', 'web_search="disabled"',
      "[model_providers.fixture]", 'name="fixture"', `base_url="http://127.0.0.1:${provider.port}/v1"`,
      'wire_api="responses"', "requires_openai_auth=false", "supports_websockets=false",
      `[projects.${JSON.stringify(root)}]`, 'trust_level="trusted"',
      "[agents]", "enabled=true", '[features.multi_agent_v2]', "enabled=true",
      "[features]", "apps=false", "plugins=false", "[analytics]", "enabled=false",
    ].join("\n"));
    // No inherited credentials or account configuration can reach this child.
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome,
      XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
      LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
    };
    const args = policy === "old" ? ["--disable", "multi_agent"] : codexSubagentArgs(binary, policy === "allowed", env);
    // The fixture has no real credentials, and returns no tool calls.
    fs.writeFileSync(path.join(codexHome, "auth.json"), "{}");
    fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({ models: [model] }));
    let command = binary;
    let argv = [...args, "exec", "--skip-git-repo-check", "-C", root, "--json", "Return fixture complete."];
    const providerArgs = ["-c", 'model_provider="fixture"', "-c", `model_catalog_json=${JSON.stringify(catalog)}`,
      "-c", `model_providers.fixture={name="fixture",base_url="http://127.0.0.1:${provider.port}/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false}`];
    // Supply only provider plumbing alongside the builder's existing -c flags;
    // keep every permission/publication argument from the product unchanged.
    let childEnv = env;
    let stdin: string | null = null;
    const previous = { ...process.env };
    try {
      Object.assign(process.env, env, { LLV_CODEX_BINARY: binary, LLV_CODEX_HOME: codexHome });
      if (policy === "headless") {
        const built = await prepareHeadlessPublication(reviewerCommand({ engine: "codex", model: model.slug, effort: "high" },
          "Return fixture complete.", path.join(root, "answer.txt"), root, { home: codexHome, managed: true }, undefined, undefined,
          { sandbox: "read-only" }), root);
        command = built.command; argv = [...built.args, ...providerArgs]; childEnv = built.env; stdin = built.stdin;
      } else if (policy === "ephemeral") {
        const built = buildEphemeralCommand({ key: "fixture", engine: "codex", model: model.slug, effort: "high",
          account: { engine: "codex", accountId: "fixture", kind: "managed", home: codexHome, transcriptRoot: codexHome, env } as AccountContext,
          prompt, schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false },
          runDir: root, hardCapMs: 60000 });
        // Exercise the exact product argv with a hostile v2 catalog too. The
        // answer catalog normally strips v2, which must not mask policy loss.
        fs.writeFileSync(path.join(root, "catalog.json"), JSON.stringify({ models: [model] }));
        command = built.command; argv = [...built.args, ...providerArgs]; childEnv = built.env; stdin = built.stdin;
      }
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
      Object.assign(process.env, previous);
    }
    const child = ownFixtureTree(spawn(command, argv, { cwd: root, env: childEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] }));
    let terminalOutput = "";
    child.stdout.on("data", (bytes: Buffer) => {
      terminalOutput = (terminalOutput + bytes.toString()).slice(-4000);
      if (bytes.toString().includes("\x1b[6n")) child.stdin.write("\x1b[1;1R");
    });
    child.stdin.end(stdin ?? undefined);
    let diagnostic = "";
    child.stderr.on("data", (bytes: Buffer) => { diagnostic = (diagnostic + bytes.toString()).slice(-2000); });
    let reaped = false;
    const completed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => { reaped = true; resolve(code); });
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Codex ${policy} policy fixture exceeded 10000ms`)), 10_000);
    });
    try {
      const code = await Promise.race([completed, timeout]);
      if (code !== 0) throw new Error(`Codex ${policy} policy fixture exited ${code}: ${(diagnostic + terminalOutput).replaceAll(root, "<sandbox>")}`);
      expect(code).toBe(0);
      expect(requests).toBeGreaterThan(0);
      expect(requests).toBe(1);
      const allowed = ["old", "allowed"].includes(policy);
      for (const name of collaboration) expect(tools.has(name)).toBe(allowed);
      if (policy !== "ephemeral") expect(tools.has("exec_command")).toBe(true);
    } finally {
      clearTimeout(timer);
      if (!reaped) { await stopFixtureTree(child); await completed.catch(() => {}); }
    }
  } finally {
    provider.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
}


test("feature discovery excludes operator credentials from the real child", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-credential-probe-"));
  try {
    const binary = path.join(root, "probe.mjs");
    const names = ["LLV_TOKEN", "DELEGATUS_TOKEN", "LLV_OPERATOR_TOKEN", "DELEGATUS_OPERATOR_TOKEN"];
    fs.writeFileSync(binary, `#!${process.execPath}\nif (${JSON.stringify(names)}.some(name=>process.env[name]!==undefined)) process.exit(9);\nif(JSON.stringify(process.argv.slice(2))!==JSON.stringify(["features","list"])) process.exit(10);\nconsole.log("multi_agent stable true");\n`, { mode: 0o700 });
    expect(readCodexFeatures(binary, { ...process.env, ...Object.fromEntries(names.map(name => [name, "fixture"])) })).toEqual([{ name: "multi_agent", stage: "stable", enabled: true }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("app-server feature args send reported denials through --disable and keep config keys, aliases and enabled values in -c", () => {
  const reported = parseCodexFeatures("multi_agent stable true\nmulti_agent_v2 stable false\nmemories stable true\nchatgpt_account_switching under development false\npets stable true\nplugins stable true");
  expect(codexAppServerFeatureArgs({ multi_agent: false, multi_agent_v2: false, chatgpt_account_switching: false, pets: false, collab: false, plugins: true, memories: false }, reported)).toEqual({
    config: ["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false", "-c", "features.collab=false", "-c", "features.plugins=true", "-c", "features.memories=false"],
    disable: ["--disable", "chatgpt_account_switching", "--disable", "pets"],
  });
});

test("only GPT-6.3 Astra keeps the Video Understanding app, and every other app stays off", () => {
  expect([codexVideoAppModel("gpt-6.3-astra"), codexVideoAppModel("gpt-6.2-sol"), codexVideoAppModel(undefined)]).toEqual([true, false, false]);
  expect(codexVideoAppArgs()).toEqual(["-c", "features.apps=true", "-c", "features.connectors=true", "-c", "apps._default.enabled=false",
    "-c", "apps._default.destructive_enabled=false", "-c", "apps._default.open_world_enabled=false", "-c", "apps.connector_openai_video_tool.enabled=true"]);
  expect(codexVideoAppThreadConfig()).toEqual({
    features: { apps: true, connectors: true },
    apps: { _default: { enabled: false, destructive_enabled: false, open_world_enabled: false }, connector_openai_video_tool: { enabled: true } },
  });
});
