import { expect, test } from "bun:test";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { parseStartContext } from "@/lib/agent/startContext";
import { ClaudeStreamBrokerHost, FileClaudeDeliveryLedger, type ClaudeStreamBrokerHostOptions } from "./claudeStreamBrokerHost";
import { registerSignalFixtureMcp } from "./agentSignalSandbox.fixture";
import { CodexAppServerHost, type CodexAppServerHostOptions } from "./codexAppServerHost";
import { FileRuntimeEventStore } from "./eventStore";

const claude = Bun.which(process.env.LLV_CLAUDE_BINARY || "claude");
const codex = Bun.which(process.env.LLV_CODEX_BINARY || "codex");
const own = "PERSONAL_MARK";
const question = "WINDOW_QUESTION";
function fixture(engine: "codex" | "claude") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "marked-"));
  const home = path.join(root, "." + engine);
  const cwd = path.join(root, "parent", "work");
  const write = (target: string, value: string) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
  };
  const doc = engine === "claude" ? "CLAUDE.md" : "AGENTS.md";
  write(path.join(home, doc), "ACCOUNT_MARK");
  write(path.join(home, "skills", "fixture-skill", "SKILL.md"), "---\nname: fixture-skill\ndescription: SKILL_MARK\n---\nSkill body.");
  write(path.join(cwd, "..", doc), "PARENT_MARK");
  write(path.join(cwd, doc), "REPOSITORY_MARK");
  fs.mkdirSync(path.join(cwd, ".git"));
  const env = { NODE_ENV: "test" as const, PATH: process.env.PATH, HOME: root, TMPDIR: root,
    XDG_CONFIG_HOME: path.join(root, "config"), LLV_STATE_DIR: path.join(root, "state"),
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LANG: "C.UTF-8",
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "localhost,127.0.0.1" };
  return { cwd, home, root, env, write, remove: () => fs.rmSync(root, { force: true, recursive: true }) };
}

function check(request: string, repository: boolean) {
  expect(request).toContain(question);
  expect(request).toContain(own);
  for (const mark of ["ACCOUNT_MARK", "SKILL_MARK", "PARENT_MARK", "HOOK_MARK", "MEMORY_MARK"]) expect(request.includes(mark), mark).toBe(false);
  expect(request.includes("REPOSITORY_MARK")).toBe(repository);
}

const stream = (events: { type: string; [key: string]: unknown }[]) => new Response(events.map(event =>
  "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });

test.skipIf(!claude).each([false, true])("Claude enforces account, project and local path rules with repository %s",
  repository => runClaude(repository, "project"), 60_000);

test.skipIf(!claude)("Claude keeps nested folder guards", () => runClaude(false, "package"), 60_000);

test.skipIf(!claude).each(["local", "other"] as const)("Claude keeps home guards with %s settings", async location => {
  // Bun can cache homedir before the test runs. Start with a disposable HOME.
  if (process.env.CLEAN_HOME_FIXTURE) {
    expect(os.homedir()).toBe(process.env.CLEAN_HOME_FIXTURE);
    return runClaude(false, location);
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "launch-home-"));
  try {
    const child = Bun.spawn([process.execPath, "test", "--timeout=60000", import.meta.path, "-t", "Claude keeps home guards with " + location], {
      env: { ...process.env, HOME: home, LLV_TEST_STARTUP_HOME: home, CLEAN_HOME_FIXTURE: home }, stdout: "inherit", stderr: "inherit",
    });
    expect(await child.exited).toBe(0);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}, 75_000);

async function runClaude(repository: boolean, location: "project" | "package" | "local" | "other") {
  const { root, home, cwd: project, write, env, remove } = fixture("claude");
  const cwd = location === "project" ? project : location === "package" ? path.join(project, "pkg") : os.homedir();
  if (location === "package") execFileSync("git", ["init", "-q", project], { env });
  if (location === "local" || location === "other") env.HOME = cwd;
  const command = (mark: string) => [{ hooks: [{ type: "command", command: "echo " + mark }] }];
  const guarded = path.join(root, "guard-ran");
  const denied = [path.join(cwd, "locked.txt")];
  const projectSettings = path.join(cwd, ".claude", "settings.json");
  const localSettings = path.join(cwd, ".claude", "settings.local.json");
  if (location === "project") {
    write(path.join(home, "settings.json"), JSON.stringify({ hooks: { SessionStart: command("HOOK_MARK") },
      permissions: { deny: ["Read(./locked.txt)", "Read(/account/**)"] } }));
    write(projectSettings, JSON.stringify({ hooks: { SessionStart: command("PROJECT_HOOK") },
      permissions: { deny: ["Read(/project/**)"] } }));
    write(localSettings, JSON.stringify({ permissions: { deny: ["Read(/local/**)"] } }));
    denied.push(path.join(home, "account", "a.txt"), path.join(cwd, "project", "a.txt"), path.join(cwd, "local", "a.txt"));
  } else {
    write(path.join(cwd, "CLAUDE.md"), "REPOSITORY_MARK");
    write(location === "local" ? localSettings : projectSettings, JSON.stringify({
      permissions: { deny: ["Read(./locked.txt)"] },
      hooks: { PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "touch " + JSON.stringify(guarded) }] }],
        SessionStart: command("HOOK_MARK") },
    }));
  }
  write(path.join(cwd, ".claude", "skills", "local-example", "SKILL.md"), "---\nname: local-example\ndescription: PROJECT_SKILL\n---\nLocal skill.");
  write(path.join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "MEMORY.md"), "MEMORY_MARK");
  for (const file of denied) write(file, "PRIVATE_CONTENT");
  write(path.join(cwd, "open.txt"), "READ_CONTROL");
  registerSignalFixtureMcp(home);
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (!new URL(req.url).pathname.endsWith("/messages")) return Response.json({ input_tokens: 10 });
    const body = await req.json();
    if (!body.stream) return Response.json({ content: [{ type: "text", text: "ok" }] });
    requests.push(JSON.stringify(body));
    const n = requests.length;
    const message = { id: "msg_" + n, type: "message", role: "assistant", model: "fixture-model", content: [], stop_reason: null,
      stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    const tool = n <= denied.length + 1;
    const input = { file_path: denied[n - 1] ?? path.join(cwd, "open.txt") };
    const content = tool ? { type: "tool_use", id: "tool_" + n, name: "Read", input: {} } : { type: "text", text: "" };
    return stream([
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: content },
      { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text: "done" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]);
  } });
  const options: ClaudeStreamBrokerHostOptions = {
    binary: claude!, cwd, claudeConfigDir: home, claudeProjectsDir: path.join(home, "projects"),
    model: "fixture-model", permissionMode: "default", env, cleanMemory: true,
    startContext: parseStartContext({ clean: true, repository, rules: [own] }), appendSystemPrompt: own,
    eventStore: new FileRuntimeEventStore(path.join(root, "events")),
    deliveryLedger: new FileClaudeDeliveryLedger(path.join(root, "ledger")),
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    spawnProcess(command, args, settings) {
      return spawn(command, [...args, "--allowedTools", "Read"], { ...settings, env: { ...settings.env, ...env,
        CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.port, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_OAUTH_TOKEN: path.basename(root) } });
    },
  };
  try {
    let session: string | undefined;
    for (const id of ["first", "resume"]) {
      const host: ClaudeStreamBrokerHost = session ? await ClaudeStreamBrokerHost.adopt(session, options) : await ClaudeStreamBrokerHost.start(options);
      try {
        session = host.identity.sessionId;
        const before = requests.length;
        await host.send({ id, text: question + " " + id });
        const deadline = performance.now() + 15_000;
        while (performance.now() < deadline && (requests.length === before || (await host.health()).activeTurnRef)) await Bun.sleep(25);
        expect(requests.length).toBeGreaterThan(before);
        check(requests[before]!, repository);
      } finally { await host.release(); }
    }
    expect(requests.length).toBeGreaterThanOrEqual(denied.length + 2);
    expect(requests[0]!.includes("PROJECT_SKILL")).toBe(repository);
    expect(requests[0]!.includes("PROJECT_HOOK")).toBe(repository);
    expect(requests[0]!.includes("mcp__viewer")).toBe(true);
    for (let i = 1; i <= denied.length; i++) {
      const result = JSON.parse(requests[i]!).messages.at(-1).content;
      const refusal = result.find((item: { tool_use_id: string }) => item.tool_use_id === "tool_" + i);
      expect(refusal?.is_error, path.basename(path.dirname(denied[i - 1]!))).toBe(true);
      expect(JSON.stringify(refusal)).toMatch(/denied|permission|refused|not allowed/i);
    }
    expect(requests.some(r => r.includes("PRIVATE_CONTENT"))).toBe(false);
    expect(requests[denied.length + 1]!.includes("READ_CONTROL")).toBe(true);
    if (location !== "project") expect(fs.existsSync(guarded)).toBe(true);
  } finally { server.stop(true); remove(); }
}

test.skipIf(!codex).each([false, true])("Codex keeps account guards on start and resume with repository %s", async repository => {
  const { root, home, cwd, write, env, remove } = fixture("codex");
  const source = repository ? "config.toml" : "hooks.json";
  const marker = path.join(cwd, "ran");
  const guard = path.join(root, "refuse");
  write(guard, "#!/bin/sh\ngrep -q touch || exit 0\necho GUARD_REFUSED >&2\nexit 2\n");
  fs.chmodSync(guard, 0o700);
  const group = { hooks: [{ async: false, command: guard, timeout: 10, type: "command" }], matcher: "Bash" };
  const intro = { hooks: [{ async: false, command: "echo HOOK_MARK", timeout: 10, type: "command" }], matcher: ".*" };
  const disabled = { ...group, hooks: [{ ...group.hooks[0], command: "exit 2" }] };
  const hooks = { PreToolUse: [disabled, group], SessionStart: [intro] };
  const trust = (event_name: string, entry: typeof group, index = 0, enabled = true) => {
    const hash = crypto.createHash("sha256").update(JSON.stringify({ event_name, ...entry })).digest("hex");
    const key = path.join(fs.realpathSync(home), source) + ":" + event_name + ":" + index + ":0";
    return "\n[hooks.state." + JSON.stringify(key) + ']\nenabled=' + enabled + '\ntrusted_hash="sha256:' + hash + '"\n';
  };
  let config = 'developer_instructions="ACCOUNT_MARK"\n[shell_environment_policy]\nexclude=["FIXTURE_PRIVATE"]\n';
  if (source === "hooks.json") write(path.join(home, source), JSON.stringify({ hooks }));
  else config += (Bun.TOML as typeof Bun.TOML & { stringify(value: object): string }).stringify({ hooks });
  write(path.join(home, "config.toml"), config
    + trust("pre_tool_use", disabled, 0, false) + trust("pre_tool_use", group, 1) + trust("session_start", intro));
  write(path.join(home, "memories", "memory_summary.md"), "MEMORY_MARK");
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const data = new Uint8Array(await req.arrayBuffer());
    requests.push(new TextDecoder().decode(req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(data) : data));
    const id = "resp_" + requests.length;
    const command = requests.length % 3 === 1 ? "touch " + JSON.stringify(marker)
      : 'printf "%s/%s" "$FIXTURE_PUBLIC" "$FIXTURE_PRIVATE"';
    const item = requests.length % 3 !== 0
      ? { type: "function_call", id: "fc_" + requests.length, call_id: "call_" + requests.length,
        name: "exec_command", arguments: JSON.stringify({ cmd: command, login: false }) }
      : { type: "message", id: "msg_" + requests.length, role: "assistant", content: [{ type: "output_text", text: "done" }] };
    return stream([{ type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]);
  } });
  const restore = setCodexFeatureReaderForTest(undefined);
  const options: CodexAppServerHostOptions = {
    binary: codex!, cwd, codexHome: home, env, sandbox: "danger-full-access", approvalPolicy: "never", model: "fixture-model", developerInstructions: own,
    startContext: parseStartContext({ clean: true, repository, rules: [own] }),
    eventStore: new FileRuntimeEventStore(path.join(root, "events")),
    spawnProcess(command, args, settings) {
      // Only the provider and account/read are simulated. The real thread,
      // tools, transcript, process flags and resume use the production host.
      const overrides = ['model_provider="fixture"', 'web_search="disabled"', "analytics.enabled=false",
        'model_providers.fixture={name="fixture",base_url="http://127.0.0.1:' + server.port + '/v1",wire_api="responses",requires_openai_auth=false,supports_websockets=false}'];
      const child = spawn(command, [...overrides.flatMap(value => ["-c", value]), ...args], { ...settings, env: { ...settings.env,
        NODE_ENV: "test", HOME: root, FIXTURE_PUBLIC: "visible", FIXTURE_PRIVATE: "hidden", HTTPS_PROXY: env.HTTPS_PROXY, HTTP_PROXY: env.HTTP_PROXY, NO_PROXY: env.NO_PROXY } });
      const output = new PassThrough();
      let buffer = "";
      child.stdout!.on("data", chunk => {
        buffer += String(chunk);
        while (buffer.includes("\n")) {
          const index = buffer.indexOf("\n");
          const frame = JSON.parse(buffer.slice(0, index));
          buffer = buffer.slice(index + 1);
          if (frame.result?.account === null) frame.result.account = { type: "chatgpt", planType: "pro" };
          output.write(JSON.stringify(frame) + "\n");
        }
      });
      child.stdout!.on("end", () => output.end());
      Object.defineProperty(child, "stdout", { value: output, configurable: true });
      return child;
    },
  };
  try {
    let thread: string | undefined;
    let transcript: string | null = null;
    for (const id of ["first", "resume"]) {
      const host: CodexAppServerHost = thread ? await CodexAppServerHost.adopt(thread, options) : await CodexAppServerHost.start(options);
      try {
        thread = host.identity.threadId;
        if (transcript) expect(host.identity.path).toBe(transcript);
        transcript = host.identity.path;
        expect(transcript?.startsWith(path.join(home, "sessions") + path.sep)).toBe(true);
        const before = requests.length;
        await host.send({ id, text: question + " " + id });
        const deadline = performance.now() + 15_000;
        while (performance.now() < deadline && (requests.length === before || (await host.health()).activeTurnRef)) await Bun.sleep(25);
        expect(requests.length).toBe(before + 3);
        check(requests[before]!, repository);
        const result = JSON.parse(requests[before + 1]!).input.at(-1);
        expect(result.call_id).toBe("call_" + (before + 1));
        expect(result.output).toContain("GUARD_REFUSED");
        expect(fs.existsSync(marker)).toBe(false);
        const control = JSON.parse(requests.at(-1)!).input.at(-1);
        expect(control.call_id).toBe("call_" + (before + 2));
        expect(control.output).toContain("visible/");
        expect(control.output).not.toContain("hidden");
        expect(fs.realpathSync(transcript!)).toBe(transcript!);
      } finally { await host.release(); }
    }
  } finally { restore(); server.stop(true); remove(); }
}, 90_000);
