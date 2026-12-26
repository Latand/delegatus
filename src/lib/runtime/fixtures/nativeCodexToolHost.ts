import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { CodexAppServerHost, type CodexAppServerHostOptions } from "../codexAppServerHost";
import { MemoryEventStore } from "../codexAppServerHost.fixture";

export type NativeToolCall = { name: string; arguments: Record<string, unknown> };
type Frame = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown };
export type NativeHook = { key: string; source: string; command: string; matcher: string | null; trustStatus: string };

/** The production host over the installed Codex. The model is a loopback
 * fixture that plays the calls a test queues; the subscription and the model
 * catalog answers are the only rewritten frames. */
export class NativeCodexToolHost {
  readonly codexHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly offered = new Set<string>();
  readonly outputs: string[] = [];
  readonly userMessages: string[] = [];
  private readonly calls: NativeToolCall[] = [];
  private readonly provider: ReturnType<typeof Bun.serve>;
  private turns = 0;
  private asked = 0;
  private request: ((method: string, params: unknown) => Promise<unknown>) | null = null;

  constructor(private readonly root: string, private readonly binary: string, supportedTools: string[]) {
    this.env = { PATH: process.env.PATH, NODE_ENV: "test", LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
    for (const key of ["HOME", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "LLV_STATE_DIR", "TMPDIR"]) {
      this.env[key] = path.join(root, key.toLowerCase());
      fs.mkdirSync(this.env[key]!, { recursive: true });
    }
    this.codexHome = this.env.CODEX_HOME!;
    this.provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => this.answer(request) });
    const catalog = path.join(root, "models.json");
    fs.writeFileSync(catalog, JSON.stringify({ models: [{
      slug: "tool-fixture", display_name: "Tool fixture", description: null,
      base_instructions: "Run the synthetic call.", supported_reasoning_levels: [],
      shell_type: "shell_command", visibility: "list", supported_in_api: true, priority: 0,
      availability_nux: null, upgrade: null, support_verbosity: false, default_verbosity: null,
      apply_patch_tool_type: "freeform", truncation_policy: { mode: "tokens", limit: 10000 },
      experimental_supported_tools: supportedTools, tool_mode: "direct", context_window: 32000, prefer_websockets: false,
    }] }));
    fs.writeFileSync(path.join(this.codexHome, "config.toml"), [
      'model="tool-fixture"', 'model_provider="fixture"', `model_catalog_json=${JSON.stringify(catalog)}`, 'web_search="disabled"',
      "[model_providers.fixture]", 'name="fixture"', `base_url="http://127.0.0.1:${this.provider.port}/v1"`, 'wire_api="responses"',
      "requires_openai_auth=false", "supports_websockets=false", "[analytics]", "enabled=false",
      "[features]", "apps=false", "plugins=false", "enable_request_compression=false", "",
    ].join("\n"));
  }

  private async answer(request: Request): Promise<Response> {
    const body = await request.json() as { input: Array<{ type: string; output?: unknown }>; tools?: Array<{ name?: string }> };
    for (const tool of body.tools ?? []) if (tool.name) this.offered.add(tool.name);
    const last = body.input.at(-1);
    if (last?.type === "function_call_output") this.outputs.push(typeof last.output === "string" ? last.output : JSON.stringify(last.output));
    const id = `fixture-${++this.asked}`, call = this.calls.shift();
    const item = call
      ? { type: "function_call", id, call_id: id, name: call.name, arguments: JSON.stringify(call.arguments) }
      : { type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text: "Fixture complete", annotations: [] }] };
    const events = [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }

  private spawn(args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
    const child = spawn(this.binary, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume();
    const input = new PassThrough(), output = new PassThrough();
    const methods = new Map<number | string, string>();
    const asked = new Map<string, (result: unknown) => void>();
    const inbound = createInterface({ input });
    inbound.on("line", line => {
      const frame = JSON.parse(line) as Frame;
      if (frame.id !== undefined && frame.method) methods.set(frame.id, frame.method);
      child.stdin.write(line + "\n");
    });
    input.on("finish", () => child.stdin.end());
    const outbound = createInterface({ input: child.stdout });
    outbound.on("line", line => {
      const frame = JSON.parse(line) as Frame;
      const own = typeof frame.id === "string" ? asked.get(frame.id) : undefined;
      if (own) { asked.delete(frame.id as string); own(frame.result); return; }
      const method = frame.id === undefined ? undefined : methods.get(frame.id);
      if (method === "account/read") frame.result = { account: { type: "chatgpt", planType: "fixture" }, requiresOpenaiAuth: false };
      if (method === "model/list") frame.result = { data: [{ id: "tool-fixture", model: "tool-fixture", isDefault: true, inputModalities: ["text"] }] };
      const item = frame.params?.item as { type?: string; text?: string } | undefined;
      if (frame.method === "item/completed" && item?.type === "agentMessage") this.userMessages.push(item.text ?? "");
      if (frame.method === "turn/completed") this.turns++;
      output.write(JSON.stringify(frame) + "\n");
    });
    this.request = (method, params) => new Promise(resolve => {
      const id = `fixture-${crypto.randomUUID()}`;
      asked.set(id, resolve);
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
    child.once("close", () => { inbound.close(); outbound.close(); output.end(); });
    return new Proxy(child, { get(target, property) {
      if (property === "stdin") return input;
      if (property === "stdout") return output;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } }) as ChildProcessWithoutNullStreams;
  }

  /** Starts a fresh thread, or adopts one, plays the calls in one turn and
   * releases the host. */
  async run(calls: NativeToolCall[], options: Pick<CodexAppServerHostOptions, "launchedWorker" | "operatorDecisionForms">, threadId?: string) {
    this.outputs.length = 0; this.userMessages.length = 0;
    this.calls.push(...calls);
    const settled = this.turns + 1;
    const hostOptions: CodexAppServerHostOptions = { cwd: this.root, codexHome: this.codexHome, env: this.env, binary: this.binary,
      model: "tool-fixture", sandbox: "danger-full-access", approvalPolicy: "never", mcpServers: [], eventStore: new MemoryEventStore(),
      spawnProcess: ((_command: string, args: string[], spawned: { cwd: string; env: NodeJS.ProcessEnv }) =>
        this.spawn(args, spawned.cwd, spawned.env)) as CodexAppServerHostOptions["spawnProcess"], ...options };
    const host = threadId ? await CodexAppServerHost.adopt(threadId, hostOptions) : await CodexAppServerHost.start(hostOptions);
    try {
      const listed = await this.request!("hooks/list", { cwds: [this.root] }) as { data: Array<{ hooks: NativeHook[] }> };
      await host.send({ id: `turn-${settled}`, text: "Run the fixture.", origin: { kind: "operator" } });
      const deadline = Date.now() + 20_000;
      while (this.turns < settled) {
        if (Date.now() > deadline) throw new Error("the native tool turn did not settle");
        await Bun.sleep(10);
      }
      return { threadId: host.identity.threadId, hooks: listed.data.flatMap(row => row.hooks),
        outputs: [...this.outputs], userMessages: [...this.userMessages] };
    } finally { await host.release(); }
  }

  close(): void { this.provider.stop(true); }
}
