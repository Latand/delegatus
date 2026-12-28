import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexAppServerHost } from "./codexAppServerHost";
import { setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { FileRuntimeEventStore } from "./eventStore";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { RuntimeHostClient } from "./client";
import type { NativeQueueCommand } from "./nativeQueueContracts";
import { NativeQueueExecutor } from "./nativeQueueExecutor";
import { StructuredSendRefusedError } from "./engineHost";
import type { NativeQueueSnapshot } from "./nativeCodexQueue";
import { StructuredDeliveryQueue } from "./structuredDeliveryQueue";
import { parseRuntimeCommand } from "./commands";
import { driveRuntimeSwitch, switchOperationKey } from "@/lib/pipelines/runtimeSwitch";
import type { PipelinePorts } from "@/lib/pipelines/engine";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";
import { gateCheckTool } from "./gateCheckTool";
import { cpuOwnerIdentity } from "./signalSandboxContext";
import { custodyClock, physical } from "../recordedChecks/wire";

/* The real interpreter refuses `app-server --disable` for a feature it does
   not report, so its launches read its own inventory, never the preload's
   fake one (codexSpawnPolicyTestFixtures.ts). */
let restoreFeatureReader = () => {};
beforeEach(() => { restoreFeatureReader = setCodexFeatureReaderForTest(undefined); });
afterEach(() => restoreFeatureReader());

const binary = process.env.NATIVE_CODEX_QUEUE_TEST_BINARY;

for (const scenario of ["small", "large", "two-image-turns", "runtime-switch", "runtime-switch-running", "guarded", "guarded-revoked", "dynamic-results"]) test.skipIf(!binary)(scenario === "dynamic-results"
  ? "native runtime: dynamic-results reach the model through the structured host"
  : `native runtime: queue edits, canonical dispatch, lost reply and cold recovery (${scenario})`, async () => {
  const largeImages = scenario === "large" || scenario === "two-image-turns";
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nh-"));
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", NODE_ENV: "test" };
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "LLV_STATE_DIR", "TMPDIR"]) {
    env[key] = path.join(base, key.toLowerCase()); fs.mkdirSync(env[key]!);
  }
  const cwd = path.join(base, "workspace"); fs.mkdirSync(cwd);
  const smallPng = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082", "hex");
  const png = largeImages ? Buffer.concat([smallPng, Buffer.alloc(3 * 1024 * 1024 - smallPng.length)]) : smallPng;
  const imagePath = path.join(base, "fixture.png"); fs.writeFileSync(imagePath, png);
  const imageRef = { sha256: createHash("sha256").update(png).digest("hex"), mime: "image/png" as const, bytes: png.length };
  const imagePaths = new Map([[imageRef.sha256, imagePath]]);
  const imageRefs = largeImages ? Array.from({length: 4}, (_, index) => {
    const bytes = Buffer.concat([smallPng, Buffer.alloc(3 * 1024 * 1024 - smallPng.length, index)]);
    const ref = {sha256: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length};
    const filename = path.join(base, `fixture-${index}.png`);
    fs.writeFileSync(filename, bytes);
    imagePaths.set(ref.sha256, filename);
    return ref;
  }) : [imageRef];
  const responses: ServerResponse[] = [];
  const providerInputs: string[] = [];
  const backend = createServer((request, response) => {
    if (scenario === "dynamic-results") {
      let input = "";
      request.setEncoding("utf8");
      request.on("data", chunk => { input += chunk; });
      request.on("end", () => { providerInputs.push(input); });
    }
    request.resume(); response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write('event: response.created\ndata: {"type":"response.created","response":{"id":"fixture-response"}}\n\n');
    responses.push(response);
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  const address = backend.address(); if (!address || typeof address === "string") throw new Error("fixture bind failed");
  fs.writeFileSync(path.join(env.CODEX_HOME!, "config.toml"), `model = "fixture-model"
model_provider = "fixture"
approval_policy = "never"
sandbox_mode = "danger-full-access"
web_search = "disabled"
[model_providers.fixture]
name = "Runtime integration fixture"
base_url = "http://127.0.0.1:${address.port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
[analytics]
enabled = false
[features]
apps = false
plugins = false
`);
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const dynamicRequests: Array<Record<string, unknown>> = [];
  /** What each spawned CLI did when it went away, for the wait that outlived it. */
  const exits: string[] = [];
  /** The tail of what each CLI said on the way out. Unread, this pipe fills at
   *  64 KiB and the child blocks inside a write — which is a fixture that stops
   *  the process it is testing, and a child exit with no reason to report. */
  const diagnostics: string[] = [];
  let liveChildren = 0;
  let dropAdd = false;
  let holdQueueChanges = false;
  const heldQueueChanges: string[] = [];
  let hideCanonicalClient: string | null = null;
  let coalescedNativeStarts = 0;
  let retainedIdleResumes = 0;
  // Only authentication/catalog projection is synthetic. Queue, history,
  // native IDs, dispatch and persistence execute in the real installed CLI.
  const spawnProcess = (_command: string, args: string[]) => {
    const child = spawn(binary!, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    liveChildren++;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      diagnostics.push(chunk);
      while (diagnostics.length > 64) diagnostics.shift();
    });
    const input = new PassThrough(); const output = new PassThrough();
    let heldResume: string | null = null;
    let bufferedFrames = "";
    let resumeStartObserved = false;
    const releaseResume = () => {
      if (heldResume === null) return;
      output.write(heldResume + bufferedFrames);
      heldResume = null;
      bufferedFrames = "";
    };
    const methods = new Map<number, string>();
    const inbound = createInterface({ input });
    inbound.on("line", line => {
      const message = JSON.parse(line);
      if (typeof message.id === "number" && typeof message.method === "string") methods.set(message.id, message.method);
      if (message.method) requests.push({ method: message.method, params: message.params ?? {} });
      child.stdin.write(line + "\n");
    });
    input.on("finish", () => child.stdin.end());
    const outbound = createInterface({ input: child.stdout });
    outbound.on("line", line => {
      const message = JSON.parse(line);
      // Only replies correlate with our requests. The app-server assigns
      // callback IDs independently of the IDs used by the host.
      const method = message.method ? undefined : methods.get(message.id);
      if (method) methods.delete(message.id);
      if (scenario === "dynamic-results" && message.method === "item/tool/call") dynamicRequests.push(message.params);
      if (message.id === -1) {
        // This read belongs to the fixture barrier, outside the host's RPCs.
        // An empty queue waits for the real auto-start; a retained queue
        // releases resume so the host can perform its recovery start.
        if (message.error || !Array.isArray(message.result?.data)) throw new Error("resume barrier queue read failed");
        if (message.result.data.length > 0) {
          retainedIdleResumes++;
          releaseResume();
        } else if (resumeStartObserved) releaseResume();
        return;
      }
      if (method === "account/read") message.result = { account: { type: "chatgpt", planType: "fixture" }, requiresOpenaiAuth: false };
      if (method === "model/list") message.result = { data: [{ id: "fixture-model", model: "fixture-model", isDefault: true, inputModalities: ["text", "image"], serviceTiers: [{ id: "priority" }], supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] };
      if (method === "thread/queue/add" && dropAdd) return;
      if (method === "thread/items/list" && hideCanonicalClient && Array.isArray(message.result?.data)) {
        message.result.data = message.result.data.filter((entry: { item?: { clientId?: string } }) => entry.item?.clientId !== hideCanonicalClient);
      }
      if (method === "thread/turns/list" && hideCanonicalClient && Array.isArray(message.result?.data)) {
        for (const turn of message.result.data) {
          if (Array.isArray(turn.items)) turn.items = turn.items.filter((item: {clientId?: string}) => item.clientId !== hideCanonicalClient);
        }
      }
      if (holdQueueChanges && message.method === "thread/queue/changed") {
        heldQueueChanges.push(JSON.stringify(message) + "\n");
        return;
      }
      const frame = JSON.stringify(message) + "\n";
      if (message.method === "turn/started") resumeStartObserved = true;
      if (method === "thread/resume" && scenario === "large") {
        heldResume = frame;
        if (resumeStartObserved) {
          coalescedNativeStarts++;
          releaseResume();
          return;
        }
        child.stdin.write(JSON.stringify({ id: -1, method: "thread/queue/list", params: { threadId: message.result.thread.id } }) + "\n");
        return;
      }
      if (heldResume !== null) {
        bufferedFrames += frame;
        if (message.method === "turn/started") {
          coalescedNativeStarts++;
          releaseResume();
        }
        return;
      }
      // Deliver real mutation notifications after each complete queue read,
      // forcing both bounded passes to observe the notification race.
      if (method === "thread/queue/list" && message.result?.nextCursor === null && heldQueueChanges.length) {
        output.write(heldQueueChanges.shift()!);
      }
      output.write(frame);
    });
    child.once("close", (code, signal) => {
      liveChildren--;
      exits.push(`pid ${child.pid ?? "?"} code=${code} signal=${signal}`);
      inbound.close(); outbound.close(); output.end();
    });
    return new Proxy(child, { get(target, property) {
      if (property === "stdin") return input;
      if (property === "stdout") return output;
      const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
    } }) as ChildProcessWithoutNullStreams;
  };
  /* The fixture CLI never runs a command: its model backend answers with a
     message and nothing else. Asking for a sandboxed thread anyway makes this
     case depend on a Linux sandbox helper the runner does not install, and the
     child exits when a path reaches for it (#1715) — a failure that has
     nothing to do with the contracts under test. The dependency is removed
     rather than satisfied, and the mode named here is the one the Viewer's own
     spawn path already asks for in production. */
  const options = { cwd, binary, codexHome: env.CODEX_HOME, env, model: "fixture-model", sandbox: "danger-full-access",
    ...(scenario.startsWith("runtime-switch") ? { serviceTier: "priority" } : {}),
    /* The background-history case uses the production timeout. The other two
       inject a lost acknowledgement, and the host's request budget is what
       ends that one deliberately unanswered request — it is spent exactly
       once per case. It has to be wide, because every other request under it
       is a legitimate reply from the real CLI: a 3 MiB queue add and a cold
       `thread/resume` come back in a small fraction of this budget on an idle
       machine and in a large multiple of that fraction on a contended one,
       and the old one second was near enough to the CLI's own cost that a
       slow runner could turn a delivered add into the injected fault. Nothing
       asserts how long any of this took; only a genuinely unanswered request
       reaches the budget below. */
    ...(scenario === "two-image-turns" ? {} : {requestTimeoutMs: 15_000}),
    eventStore: new FileRuntimeEventStore(path.join(base, "events")), resolveImagePath: (image: {sha256: string}) => imagePaths.get(image.sha256)!, spawnProcess };
  let host: CodexAppServerHost | undefined;
  const journal = new RuntimeJournal(path.join(base, "journal.sqlite"), { structuredHosts: true });
  /* Every wait below is on a real Codex CLI doing real work in another
     process, so this budget is real time and cannot be anything else. It is
     generous on purpose: nothing in this case asserts how long the CLI took,
     and the budget exists only so a wedge fails readably instead of hanging
     the job. The old five seconds was small enough that a loaded runner
     decided the verdict; this one names the wait and what the child did, so a
     failure here is a diagnosis rather than another unattributable red round. */
  const nativeWaitMs = 60_000;
  const cliSaid = () => diagnostics.length ? `\nwhat the CLI said:\n${diagnostics.join("")}` : "";
  async function until(predicate: () => boolean | Promise<boolean>) {
    /* The budget bounds the wait, not the gap between two polls. A predicate
       that drains the delivery queue against a host whose child has gone can
       hang inside a single call, and a deadline checked between calls is then
       never reached at all — which is how this case used to spend its whole
       test budget and report nothing about why. */
    let expire: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      expire = setTimeout(() => reject(new Error(
        `native fixture deadline: ${nativeWaitMs} ms waiting for ${predicate}`
        + (exits.length ? `; CLI exits: ${exits.join("; ")}` : "; no CLI has exited")
        + cliSaid())), nativeWaitMs);
    });
    const poll = (async () => {
      while (!await predicate()) {
        /* Every wait here is driven by a running CLI, and each one is entered
           with a generation started or adopted. None left alive means nothing
           can still move this predicate, so the budget is not worth spending. */
        if (liveChildren === 0) {
          throw new Error(`no Codex CLI is running under this fixture; exits: ${exits.join("; ") || "none recorded"}`
            + cliSaid());
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    })();
    try {
      await Promise.race([poll, deadline]);
    } finally {
      clearTimeout(expire);
      poll.catch(() => { /* a poll abandoned at the deadline reports through it */ });
    }
  }
  // Mutation notifications can trail their acknowledgements and invalidate
  // both bounded refresh passes. Poll reads within the fixture deadline; keep
  // every other read failure decisive and never repeat a mutation.
  async function stableQueueSnapshot() {
    let snapshot: NativeQueueSnapshot | undefined;
    await until(async () => {
      try {
        snapshot = await host!.nativeQueue!.queue.refresh();
        return true;
      } catch (error) {
        if (error instanceof Error && error.message === "Native queue changed during every bounded refresh pass") return false;
        throw error;
      }
    });
    return snapshot!;
  }
  try {
    host = await CodexAppServerHost.start(options);
    expect(host.nativeQueue).toBeDefined();
    const threadId = host.identity.threadId;
    const binding = { threadId, accountId: "fixture-account" };
    const conversationId = "conversation_fixture";
    const publish = async () => {
      const health = await host!.health();
      journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: { conversationId,
        sessionKey: { engine: "codex", sessionId: threadId }, hostKind: "codex-app-server", host: "hosted",
        turn: health.activeTurnRef ? "running" : "idle", activeTurnId: health.activeTurnRef, accountId: binding.accountId,
        capabilities: { steer: true, nativeQueue: true, structuredAttention: true } } });
    };
    const client = { operationStatus: async (id: string) => journal.operationResult(id),
      nativeQueueRead: async (id: string) => journal.nativeQueueRead(id),
      nativeQueueTransition: async (id: string, t: Parameters<RuntimeJournal["nativeQueueTransition"]>[1]) => journal.nativeQueueTransition(id, t),
    } as RuntimeHostClient;
    let authorized = true;
    const executor = new NativeQueueExecutor({ client, binding: () => binding, resolveHost: () => host!,
      requiresDispatchGuard: () => scenario.startsWith("guarded"),
      authorizeDispatch: () => { if (!authorized) throw new StructuredSendRefusedError("fixture authority revoked"); },
    });
    const admit = async (id: string, extra: Partial<NativeQueueCommand>) => {
      await publish();
      const command = parseRuntimeCommand("native-queue", { conversationId, operationId: id, idempotencyKey: id, binding, action: "add", text: "queued native input", ...extra }) as NativeQueueCommand & { operationId: string };
      expect(journal.executeOperation(command).receipt.status).toBe("queued");
      await executor.execute(command); return journal.nativeQueueRead(conversationId).find(e => e.entryId === (extra.entryId ?? id))!;
    };
    if (scenario === "dynamic-results") {
      const log = path.join(env.TMPDIR!, "check.log"), ticket = `${log}.gate`;
      fs.mkdirSync(ticket); fs.writeFileSync(log, "fixture check result\n");
      const recorder = cpuOwnerIdentity(process.pid);
      fs.writeFileSync(path.join(ticket, "owner.json"), JSON.stringify(recorder));
      fs.writeFileSync(path.join(ticket, "completion.json"), JSON.stringify({ recorder, directoryIdentity: physical(ticket), deadlineUptimeMs: custodyClock() + 60_000 }));
      fs.writeFileSync(path.join(ticket, "exit"), "37\n");
      const complete = (index: number, output: Array<Record<string, unknown>>) => {
        for (const [output_index, item] of output.entries()) {
          responses[index]!.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index, item })}\n\n`);
        }
        responses[index]!.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "fixture-response", status: "completed", output } })}\n\n`);
      };
      const call = (id: string, log: string) => ({
        id, call_id: id, type: "function_call", name: gateCheckTool.name, arguments: JSON.stringify({ log, reason: "fixture check" }),
      });
      expect(await host.send({ id: "gate-exchange", text: "Check the recorded verdict" })).toMatchObject({ outcome: "turn-started" });
      await until(() => providerInputs.length === 1);
      expect(providerInputs[0]).toContain(gateCheckTool.name);
      complete(0, [call("valid-wait", log)]);
      const nextInput = async (count: number) => {
        try { await until(() => providerInputs.length >= count); }
        catch (error) {
          const trail = options.eventStore.load(threadId).map(event => event.kind === "item" ? [event.kind, event.phase] : [event.kind]);
          throw new Error(`Provider requests: ${providerInputs.length}, dynamic callbacks: ${dynamicRequests.length}, events: ${JSON.stringify(trail)}`, { cause: error });
        }
      };
      await nextInput(2);
      expect(providerInputs[1]).toContain("fixture check result");
      complete(1, [call("refused-wait", "relative.log")]);
      await nextInput(3);
      expect(providerInputs[2]).toContain("absolute log");
      complete(2, []);
      await until(async () => (await host!.health()).activeTurnRef === null);
      const version = (await host.health()).protocolVersion;
      const structured = dynamicRequests[0]?.supportedResultFormat === "structuredContent";
      if (version === "0.175.0" || version === "0.177.1" || version === "0.178.0" || version === "0.179.0" || version === "0.180.0") expect(structured).toBe(true);
      if (version === "0.172.0" || version === "0.173.0") expect(structured).toBe(false);
      expect(dynamicRequests.map(request => request.supportedResultFormat)).toEqual(Array(2).fill(structured ? "structuredContent" : undefined));
      const replies = options.eventStore.load(threadId).flatMap(event =>
        event.kind === "attention-resolved" && event.codexReceipt?.gateWait?.result ? [event.codexReceipt.gateWait.result] : []);
      expect(replies).toEqual(structured
        ? [{ success: true, structuredContent: expect.objectContaining({ code: 37, terminal: true }) },
          { success: false, errorMessage: expect.stringContaining("absolute log") }]
        : [{ success: true, contentItems: [{ type: "inputText", text: expect.stringContaining('"code":37') }] },
          { success: false, contentItems: [{ type: "inputText", text: expect.stringContaining("absolute log") }] }]);
      return;
    }
    if (scenario.startsWith("guarded")) {
      const first = await admit("guarded-first", { images: imageRefs });
      expect(first.state).toBe("dispatching");
      await until(() => responses.length === 1);
      const pending = await admit("guarded-pending", { images: imageRefs });
      expect(pending.state).toBe("admitted");
      expect(pending.versions[0]!.images).toEqual(imageRefs);
      expect(requests.filter(r => r.method === "thread/queue/add")).toHaveLength(0);
      authorized = scenario === "guarded";
      const item = { id: "guarded-answer", type: "message", role: "assistant", status: "completed", content: [{type: "output_text", text: "Finished"}] };
      responses[0]!.end(`event: response.completed\ndata: ${JSON.stringify({type: "response.completed", response: {id: "fixture-response", status: "completed", output: [item]}})}\n\n`);
      await until(async () => (await host!.health()).activeTurnRef === null);
      const recovered = new NativeQueueExecutor({ client, binding: () => binding, resolveHost: () => host!, requiresDispatchGuard: () => true,
        authorizeDispatch: () => { if (!authorized) throw new StructuredSendRefusedError("fixture authority revoked"); },
      });
      await recovered.execute(parseRuntimeCommand("native-queue", { conversationId, operationId: "guarded-pending", idempotencyKey: "guarded-pending",
        action: "add", binding, text: "queued native input", images: imageRefs }) as NativeQueueCommand & { operationId: string });
      if (authorized) await until(() => responses.length === 2);
      if (authorized) await until(async () => {
        await recovered.reconcile(conversationId);
        return journal.nativeQueueRead(conversationId).find(entry => entry.entryId === pending.entryId)?.state === "delivered";
      });
      else await recovered.reconcile(conversationId);
      expect(journal.nativeQueueRead(conversationId).find(entry => entry.entryId === pending.entryId)?.state).toBe(authorized ? "delivered" : "refused");
      expect(requests.filter(r => r.method === "turn/start" && r.params.clientUserMessageId === "guarded-pending")).toHaveLength(authorized ? 1 : 0);
      expect(responses).toHaveLength(authorized ? 2 : 1);
      expect(requests.filter(r => r.method === "thread/queue/add")).toHaveLength(0);
      expect(journal.nativeQueueRead(conversationId).find(entry => entry.entryId === pending.entryId)?.versions[0]!.images).toEqual(imageRefs);
      return;
    }
    if (scenario.startsWith("runtime-switch")) {
      const runningAtAdmission = scenario === "runtime-switch-running";
      await admit("before-switch", {});
      await until(() => responses.length === 1);
      const other = structuredClone(await admit("other-queued-entry", {}));
      const now = () => new Date().toISOString();
      const seat = { engine: "codex" as const, model: "fixture-model", effort: "high", accountId: binding.accountId, serviceTier: "priority" };
      const record = { id: "idle-switch", seq: 1, mode: "fork" as const, phase: "requested" as const, requestedAt: now(),
        from: { ...seat, serviceTier: "standard", conversationId, sessionId: threadId, launchId: "fixture-launch", agentPath: host.identity.path! },
        to: { ...seat, accountPinned: false } };
      const attempt = { n: 1, state: "running", startedAt: now(), conversationId, agentPath: host.identity.path!,
        effectiveRole: { ...seat, serviceTier: "standard" }, runtimeSwitches: [record] } as unknown as PipelineStageAttempt;
      const pipeline = { state: "running", project: "fixture-project", worktreeDir: cwd } as Pipeline;
      const delivery = new StructuredDeliveryQueue({
        effects: async () => journal.effectBatch(100, ["runtime.send"]),
        status: async id => journal.operationResult(id)?.receipt ?? null,
        hostClaim: async () => "fixture-owner:1",
        transition: async (id, status, details) => { journal.transitionOperation(id, status, details); },
      }, () => host!);
      const ports: Partial<PipelinePorts> = { now,
        runtimeSwitchControl: async (_id, _path, action) => {
          if (action === "reconfigure") {
            if (runningAtAdmission) {
              await host!.send({ id: "pre-continuation-turn", text: "Already running work", expectedTurnId: null });
              await until(() => responses.length === 2);
            }
            return "already-current";
          }
          await host!.interrupt((await host!.health()).activeTurnRef!);
          await until(async () => (await host!.health()).activeTurnRef === null);
        },
        resumeSeveredTurn: async input => {
          await publish();
          journal.executeOperation(parseRuntimeCommand("send", { conversationId, operationId: input.clientMessageId,
            idempotencyKey: input.clientMessageId, policy: input.policy, turnId: input.turnId, text: input.text }));
          return true;
        },
        runtimeSwitchDelivery: async (_id, key) => {
          const receipt = journal.operationResult(key)?.receipt;
          return { state: receipt?.status === "delivered" ? "delivered" : receipt?.status === "failed" ? "failed" : "pending", at: receipt?.admittedAt };
        },
        conversationGeneration: () => ({ ...seat, sessionId: threadId, agentPath: host!.identity.path! }),
        durableTurnEvidence: async () => ({ turn: "busy", message: null, turnStartedAt: Date.now() }),
      };
      const drive = () => driveRuntimeSwitch(pipeline, {} as PipelineStage, attempt, ports as PipelinePorts, () => {}, async () => { throw new Error("no handoff expected"); });
      await drive();
      const key = switchOperationKey(record, "continue");
      if (runningAtAdmission) {
        await delivery.drain(); await delivery.drain(); await drive();
        expect(requests.filter(r => r.method === "turn/steer" && r.params.clientUserMessageId === key)).toHaveLength(0);
        expect(requests.filter(r => r.method === "turn/start" && r.params.clientUserMessageId === key)).toHaveLength(0);
        expect(journal.operationResult(key)?.receipt.status).toBe("queued");
        expect(attempt.runtimeSwitches![0]!.phase).toBe("continuing");
        expect(journal.nativeQueueRead(conversationId).find(entry => entry.entryId === other.entryId)).toEqual(other);
        await host.interrupt((await host.health()).activeTurnRef!);
        await until(async () => (await host!.health()).activeTurnRef === null);
      }
      await until(async () => {
        for (const effect of journal.effectBatch(100, ["runtime.native-queue"])) {
          await executor.execute(effect.payload as unknown as NativeQueueCommand & { operationId: string });
        }
        await executor.reconcile(conversationId);
        await delivery.drain();
        return journal.operationResult(key)?.receipt.status === "delivered";
      });
      await drive(); await drive(); await delivery.drain();
      expect(attempt.runtimeSwitches![0]!.phase).toBe("committed");
      expect(attempt).toMatchObject({ n: 1, conversationId, effectiveRole: { serviceTier: "priority" } });
      expect(requests.filter(r => r.method === "turn/start" && r.params.clientUserMessageId === key)).toHaveLength(1);
      expect(requests.find(r => r.method === "thread/start")?.params.serviceTier).toBe("priority");
      expect(requests.filter(r => r.method === "thread/queue/add" && r.params.clientUserMessageId === key)).toHaveLength(0);
      expect(journal.nativeQueueRead(conversationId).find(entry => entry.entryId === other.entryId)).toEqual(other);
      expect((await stableQueueSnapshot()).items?.map(item => item.id)).toEqual([other.nativeSubmissionId!]);
      await until(() => responses.length === (runningAtAdmission ? 3 : 2));
      expect(responses).toHaveLength(runningAtAdmission ? 3 : 2);
      return;
    }
    if (scenario === "two-image-turns") {
      for (const [index, id] of ["image-one", "image-two"].entries()) {
        await admit(id, {images: imageRefs});
        if (index === 1) await admit(`start-${id}`, {action: "start", entryId: id, expectedRevision: 1, turnId: null});
        await until(() => responses.length === index + 1);
        await host.interrupt((await host.health()).activeTurnRef!);
        await until(async () => (await host!.health()).activeTurnRef === null);
      }
      // Both accepted image turns exist before the first background read.
      // A full turns page would aggregate them into an oversized host frame.
      await until(async () => {
        await executor.reconcile(conversationId);
        return journal.nativeQueueRead(conversationId).every(entry => entry.state === "delivered");
      });
      expect((await host.health()).status).toBe("idle");
      expect(journal.nativeQueueRead(conversationId)).toHaveLength(2);
      expect(responses).toHaveLength(2);
      return;
    }
    // Idle add auto-dispatches under the native owner.
    const active = await admit("active-native", {});
    expect(active.state).toBe("queued");
    await until(() => responses.length === 1);
    await until(async () => { await executor.reconcile(conversationId); return journal.nativeQueueRead(conversationId)[0]?.state === "delivered"; });
    expect(active.proof).toBeNull(); // The mutation acknowledgement itself proves no delivery.
    holdQueueChanges = scenario === "large";
    const a = await admit("queued-native", { images: imageRefs });
    expect(a.reason).toBeNull();
    expect(a.nativeSubmissionId).toBeTruthy();
    if (largeImages) {
      if (scenario === "large") await until(() => heldQueueChanges.length >= 1);
      await admit("second-large-native", {images: imageRefs});
      if (scenario === "large") {
        await until(() => heldQueueChanges.length >= 2);
        holdQueueChanges = false;
      }
      const inventory = await stableQueueSnapshot();
      expect(inventory.items).toHaveLength(2);
      expect(heldQueueChanges).toHaveLength(0);
      expect((await host.health()).status).toBe("active");
      await admit("remove-second-large", {action: "delete", entryId: "second-large-native", expectedRevision: 1});
    }
    const edited = await admit("edit-native", { action: "update", entryId: a.entryId, expectedRevision: 1, text: "edited Привіт 🌍", images: imageRefs });
    expect(edited.versions.map(v => v.text)).toEqual(["queued native input", "edited Привіт 🌍"]);
    expect((await stableQueueSnapshot()).items?.find(i => i.id === a.nativeSubmissionId)?.input).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("edited Привіт") })]));
    const turn = (await host.health()).activeTurnRef!;
    await host.interrupt(turn); await until(async () => (await host!.health()).activeTurnRef === null);
    hideCanonicalClient = a.clientUserMessageId;
    await admit("start-native", { action: "start", entryId: a.entryId, expectedRevision: 2, turnId: null });
    await executor.reconcile(conversationId);
    expect(journal.nativeQueueRead(conversationId).find(e => e.entryId === a.entryId)?.state).toBe("dispatching");
    expect(journal.nativeQueueRead(conversationId).find(e => e.entryId === a.entryId)?.proof).toBeNull();
    hideCanonicalClient = null;
    await until(async () => { await executor.reconcile(conversationId); return journal.nativeQueueRead(conversationId).find(e => e.entryId === a.entryId)?.state === "delivered"; });
    expect(journal.nativeQueueRead(conversationId).find(e => e.entryId === a.entryId)?.dispatchedRevision).toBe(2);
    dropAdd = true;
    const lost = await admit("lost-native", largeImages ? {images: imageRefs} : {});
    expect(lost.state).toBe("uncertain");
    expect((await host.health()).status).toBe("active");
    const adds = requests.filter(r => r.method === "thread/queue/add").length;
    await host.release(); dropAdd = false;
    host = await CodexAppServerHost.adopt(threadId, options);
    // The large case coalesces resume with a real native auto-start when it
    // occurs. A read of a retained head releases the barrier without a start.
    if (scenario === "large") {
      expect(coalescedNativeStarts + retainedIdleResumes).toBe(1);
      console.info("native cold resume barrier", { coalescedNativeStarts, retainedIdleResumes });
    }
    await executor.reconcile(conversationId);
    expect(requests.filter(r => r.method === "thread/queue/add")).toHaveLength(adds);
    // A cold resume may dispatch the queued entry. A complete canonical read
    // must retain the original identity and never add it again.
    await until(async () => { await executor.reconcile(conversationId); return journal.nativeQueueRead(conversationId).find(e => e.entryId === lost.entryId)?.state === "delivered"; });
    const proof = journal.nativeQueueRead(conversationId).find(e => e.entryId === lost.entryId)?.proof;
    expect(proof?.clientUserMessageId).toBe("lost-native");
    expect(requests.some(r => r.method === "thread/turns/list")).toBeTrue();
    expect(requests.some(r => r.method === "thread/turns/list" && r.params.itemsView === "notLoaded")).toBeTrue();
    const recoveredState = await host.health();
    const recoveredTurn = recoveredState.activeTurnRef;
    if (!recoveredTurn) expect(recoveredState.status).toBe("idle");
    if (recoveredTurn) await host.interrupt(recoveredTurn);
    await until(async () => (await host!.health()).activeTurnRef === null);
    const delivery = new StructuredDeliveryQueue({
      effects: async () => journal.effectBatch(100, ["runtime.send"]),
      status: async id => journal.operationResult(id)?.receipt ?? null,
      hostClaim: async () => "fixture-owner:1",
      transition: async (id, status, details) => { journal.transitionOperation(id, status, details); },
    }, () => host!);
    const sendManaged = async (id: string, images = imageRefs, runtime?: NativeQueueCommand["runtime"]) => {
      await publish();
      const command = parseRuntimeCommand("send", {conversationId, operationId: id, idempotencyKey: id,
        text: "ordinary managed delivery", images, policy: "interrupt-active", ...(runtime ? {runtime} : {})});
      expect(journal.executeOperation(command).receipt.status).toBe("queued");
      const before = responses.length;
      await until(async () => {
        await delivery.drain();
        const receipt = journal.operationResult(id)?.receipt;
        if (receipt?.status === "failed" || receipt?.status === "uncertain") throw new Error(receipt.reason ?? receipt.status);
        return receipt?.status === "delivered";
      });
      expect(journal.operationResult(id)?.receipt.status).toBe("delivered");
      await until(() => responses.length === before + 1);
      await delivery.drain();
      expect(responses).toHaveLength(before + 1);
    };
    await sendManaged("profile-send", [], {model: "fixture-model", effort: "high", serviceTier: "default", serviceTierForTurn: "priority"});
    expect(requests.find(r => r.method === "turn/start" && r.params.clientUserMessageId === "profile-send")?.params).toMatchObject({ model: "fixture-model", effort: "high", serviceTier: "default", serviceTierForTurn: "priority" });
    if (largeImages) {
      await sendManaged("ordinary-images");
      expect(await host.sessionMaterializationEvidence("ordinary-images")).toEqual({state: "materialized"});
      // A new text send remains usable beyond the recovery read byte budget:
      // three distinct image turns now hold approximately 48 MiB of input.
      await sendManaged("fresh-after-images", []);
      expect((await host.health()).status).toBe("active");
    }
  } finally {
    await host?.release(); journal.close();
    for (const response of responses) response.end();
    backend.closeAllConnections(); await new Promise<void>(resolve => backend.close(() => resolve()));
  }
/* Three real Codex CLI generations, a real HTTP backend and up to 48 MiB of
   image input crossing them. The budget is explicit and generous for the same
   reason the wait above is: no assertion in this case is about elapsed time. */
}, 180_000);
