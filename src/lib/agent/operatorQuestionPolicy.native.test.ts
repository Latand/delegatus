import { afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NativeCodexToolHost, type NativeToolCall } from "@/lib/runtime/fixtures/nativeCodexToolHost";
import { setCodexFeatureReaderForTest } from "./codexSpawnPolicy";
import { codexProcessCleanupArgs } from "./processCleanupPolicy";

/* The gate runs this file once per supported Codex. A machine without Codex
   has nothing to verify here. */
const binary = process.env.LLV_CODEX_BINARY ?? Bun.which("codex") ?? "";
const nativeTest = test.skipIf(!binary);
nativeTest("native Codex denies async seat questions and preserves worker questions", async () => {
  const { codexOperatorQuestionPolicy } = await import("./operatorQuestionPolicy");
  for (const seat of [false, true]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-question-native-"));
    const home = path.join(root, "home"), codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(path.join(root, "tmp"));
    let requests = 0;
    const inputs: string[] = [];
    let offered: string[] = [];
    const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const body = await request.json() as { input: Array<{ type: string; output?: string }>; tools?: Array<{ name?: string }> };
      if (requests === 0) offered = (body.tools ?? []).flatMap(tool => tool.name && /request_user_input|send_user_message/.test(tool.name) ? [tool.name] : []);
      inputs.push(...body.input.filter(item => item.type === "function_call_output").map(item => item.output ?? ""));
      requests++;
      const output = requests === 1
        ? { type: "function_call", id: "question-call", call_id: "question-call", name: "request_user_input_async",
          arguments: JSON.stringify({ questions: [{ title: "Proceed with the fixture?", options: ["Proceed", "Hold"] }] }) }
        : { type: "message", id: "fixture-message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Fixture complete", annotations: [] }] };
      const events = [
        { type: "response.created", response: { id: `response-${requests}` } },
        { type: "response.output_item.done", output_index: 0, item: output },
        { type: "response.completed", response: { id: `response-${requests}`, status: "completed", output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ];
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    } });
    const catalog = path.join(root, "models.json");
    fs.writeFileSync(catalog, JSON.stringify({ models: [{
      slug: "question-fixture", display_name: "Question fixture", description: null,
      base_instructions: "Run the synthetic question.", supported_reasoning_levels: [],
      shell_type: "shell_command", visibility: "list", supported_in_api: true, priority: 0,
      availability_nux: null, upgrade: null, support_verbosity: false, default_verbosity: null,
      apply_patch_tool_type: "freeform", truncation_policy: { mode: "tokens", limit: 10000 },
      experimental_supported_tools: ["request_user_input_async"], tool_mode: "direct", context_window: 32000, prefer_websockets: false,
    }] }));
    fs.writeFileSync(path.join(codexHome, "config.toml"), [
      'model="question-fixture"', 'model_provider="fixture"', `model_catalog_json=${JSON.stringify(catalog)}`,
      'web_search="disabled"', "[model_providers.fixture]", 'name="fixture"',
      `base_url="http://127.0.0.1:${provider.port}/v1"`, 'wire_api="responses"',
      "requires_openai_auth=false", "supports_websockets=false", "[analytics]", "enabled=false",
    ].join("\n"));
    const env = { PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome,
      XDG_CONFIG_HOME: path.join(root, "config"), XDG_CACHE_HOME: path.join(root, "cache"),
      LLV_STATE_DIR: path.join(root, "state"), TMPDIR: path.join(root, "tmp"), CLAUDE_CODE_TMPDIR: path.join(root, "tmp"),
      LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
    const args = codexProcessCleanupArgs(codexHome);
    if (seat) args.push(...codexOperatorQuestionPolicy(codexHome).args);
    const child = Bun.spawn([binary, "exec", ...args,
      "--disable", "enable_request_compression", "--disable", "apps", "--disable", "plugins",
      "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--json", "Run the fixture."],
    { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const finished = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const [code, , stderr] = await Promise.race([finished, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Native question fixture timed out")), 15_000);
      })]);
      expect(code, stderr).toBe(0);
      expect(requests).toBe(2);
      if (seat && !offered.length) {
        // 0.163.0 removes every question tool from a seat's surface; the forced call never runs.
        expect(inputs.join("\n")).toBe("unsupported call: request_user_input_async");
      } else if (seat) {
        // 0.162.1 still offers the async tool; the PreToolUse hook denies it with the form guidance.
        expect(offered).toEqual(["request_user_input_async"]);
      } else {
        expect(offered).toContain("request_user_input_async");
        expect(inputs.join("\n")).toContain('"accepted":true');
      }
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill();
      await child.exited;
      provider.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}, 40_000);

/* The real interpreter refuses `app-server --disable` for a feature it does
   not report, so its launches read its own inventory. */
let restoreFeatureReader = () => {};
beforeEach(() => { restoreFeatureReader = setCodexFeatureReaderForTest(undefined); });
afterEach(() => restoreFeatureReader());

const MESSAGE_TOOL = "send_message_to_user_async", QUESTION_TOOL = "request_user_input_async";
const REPORT = "Synthetic report for the launching conversation";
const report: NativeToolCall = { name: MESSAGE_TOOL, arguments: { message: REPORT } };
const question: NativeToolCall = { name: QUESTION_TOOL, arguments: { questions: [{ title: "Proceed with the fixture?", options: ["Proceed", "Hold"] }] } };
const launchedBy = (launcherConversationId: string | null, agentRole: string | null = null) => ({ launchedWorker: { launcherConversationId, agentRole } });

async function withNativeHost(run: (host: NativeCodexToolHost, root: string) => Promise<void>) {
  // A short root keeps Codex's own socket paths within bounds.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "m-"));
  const host = new NativeCodexToolHost(root, binary, [MESSAGE_TOOL, QUESTION_TOOL]);
  try { await run(host, root); }
  finally { host.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

nativeTest("native Codex refuses a launched worker's message to the user, fresh and resumed", async () => {
  await withNativeHost(async host => {
    const fresh = await host.run([report, question], launchedBy("conversation_launcher"));
    expect(host.offered.has(MESSAGE_TOOL)).toBe(true);
    const resumed = await host.run([report], launchedBy("conversation_launcher"), fresh.threadId);
    expect(resumed.threadId).toBe(fresh.threadId);
    for (const run of [fresh, resumed]) {
      expect(run.outputs[0]).not.toContain("accepted");
      // The refusal names the launcher and the three tools of the working path.
      expect(run.outputs[0]).toContain("conversation_launcher");
      expect(new Set(run.outputs[0]!.match(/\b(?:send_message|message_receipt|stage_report)\b/g))).toEqual(new Set(["send_message", "message_receipt", "stage_report"]));
      expect(run.userMessages).not.toContain(REPORT);
    }
    // Every other native tool still runs.
    expect(fresh.outputs[1]).toBe('{"accepted":true}');
    // A stage records no launcher; its call is refused as well.
    const stage = await host.run([report], launchedBy(null));
    expect(stage.outputs[0]).not.toContain("accepted");
    expect(stage.userMessages).not.toContain(REPORT);
    // A role Delegatus refuses send_message is refused here too, without being sent there.
    const reporter = await host.run([report], launchedBy("conversation_launcher", "issue-reporter"));
    const reporterResumed = await host.run([report], launchedBy("conversation_launcher", "issue-reporter"), reporter.threadId);
    for (const run of [reporter, reporterResumed]) {
      expect(run.outputs[0]).not.toContain("accepted");
      expect(run.outputs[0]).toContain("issue_report");
      expect(run.outputs[0]).not.toMatch(/\b(?:send_message|message_receipt|stage_report)\b/);
      expect(run.userMessages).not.toContain(REPORT);
    }
  });
}, 90_000);

nativeTest("native Codex keeps the message tool in a conversation a person talks to, seats included", async () => {
  await withNativeHost(async host => {
    for (const options of [{ launchedWorker: null }, { operatorDecisionForms: true, ...launchedBy("conversation_previous_seat") }]) {
      const fresh = await host.run([report], options);
      const resumed = await host.run([report], options, fresh.threadId);
      for (const run of [fresh, resumed]) {
        expect(run.outputs).toEqual(['{"accepted":true}']);
        expect(run.userMessages).toContain(REPORT);
      }
    }
  });
}, 90_000);

nativeTest("the worker refusal joins configured hooks and keeps their order", async () => {
  await withNativeHost(async (host, root) => {
    const log = (name: string) => path.join(root, `${name}.jsonl`);
    const account = (["config", "file"] as const).map(name => {
      const command = `cat >> '${log(name)}'; printf '\\n' >> '${log(name)}'`;
      const hash = "sha256:" + crypto.createHash("sha256").update(JSON.stringify({ event_name: "pre_tool_use",
        hooks: [{ async: false, command, timeout: 10, type: "command" }], matcher: ".*" })).digest("hex");
      const source = path.join(host.codexHome, name === "config" ? "config.toml" : "hooks.json");
      return { name, command, state: `[hooks.state.${JSON.stringify(`${source}:pre_tool_use:0:0`)}]\nenabled=true\ntrusted_hash="${hash}"\n` };
    });
    fs.writeFileSync(path.join(host.codexHome, "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [
      { matcher: ".*", hooks: [{ type: "command", command: account[1]!.command, timeout: 10 }] }] } }));
    fs.appendFileSync(path.join(host.codexHome, "config.toml"),
      `[[hooks.PreToolUse]]\nmatcher=".*"\nhooks=[{type="command",command=${JSON.stringify(account[0]!.command)},timeout=10}]\n${account.map(hook => hook.state).join("")}`);
    const cleanup: NativeToolCall = { name: "exec_command", arguments: { cmd: "pkill synthetic-fixture-name", login: false } };

    const person = await host.run([report, question, cleanup], { launchedWorker: null });
    const seen = () => account.map(({ name }) => {
      const names = fs.readFileSync(log(name), "utf8").split("\n").filter(Boolean).map(line => (JSON.parse(line) as { tool_name: string }).tool_name);
      fs.rmSync(log(name));
      return names;
    });
    const before = seen();
    expect(before[0]).toHaveLength(3);
    expect(before[1]).toEqual(before[0]!);

    let threadId: string | undefined;
    for (const resumed of [false, true]) {
      const worker = await host.run([report, question, cleanup], launchedBy("conversation_launcher"), threadId);
      threadId = worker.threadId;
      const added = worker.hooks.filter(hook => hook.matcher === MESSAGE_TOOL);
      expect(added, `resumed=${resumed}`).toHaveLength(1);
      expect(worker.hooks.every(hook => hook.trustStatus === "trusted")).toBe(true);
      expect(worker.hooks.filter(hook => hook !== added[0]).map(hook => hook.key)).toEqual(person.hooks.map(hook => hook.key));
      expect(worker.hooks.filter(hook => hook !== added[0]).map(hook => hook.command)).toEqual(person.hooks.map(hook => hook.command));
      expect(seen()).toEqual(before);
      expect(worker.outputs[0]).toContain("conversation_launcher");
      expect(worker.outputs.slice(1)).toEqual(person.outputs.slice(1));
      expect(worker.outputs[2]).toContain("PID-only");
    }
    expect(person.hooks.map(hook => hook.source)).toEqual(expect.arrayContaining(["user", "sessionFlags"]));
  });
}, 90_000);
