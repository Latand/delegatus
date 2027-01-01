import { defineVisualReplayCases } from "@/components/feed/visual/replayCases";
import { wakeResponseEvidenceFromEvents } from "../monitor/seatWakeResponse";
import { CODEX_SLEEP_GRACE_MS, CODEX_SLEEP_MAX_MS, TurnSilence, TURN_SILENCE_MS, TURN_SILENCE_REASON, turnSilenceProgress } from "./turnSilence";
import { idleWindowFixture } from "./fixtures/idleEventWindow";
import { readNativeTiming } from "./attemptTiming";
import { splitAttemptTime } from "@/lib/pipelines/accounting";
import * as publicationSource from "@/lib/git/repositoryCommitIdentity";
import * as telegramLaunch from "./telegramConnectorEnv";
import { hostExitText, readHostExit, withHostStopOrigin } from "./hostExit";
import { SOURCE_STATES, chooseSource, sourceTurnsEnginesOff } from "@/lib/memory/fixtures/source";
import { agentPublicationIdentityEnv } from "@/lib/git/agentPublicationIdentity";
import { packageCacheDefaults } from "@/lib/packageCacheEnv";
import { fakeAgentMemory, fakeHostMemory } from "./fixtures/agentMemory";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";

import { AgentRegistry } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { procBackend } from "@/lib/proc";
import { statePath } from "@/lib/configDir";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { STRUCTURED_HOST_STAMP_ENV, structuredHostStamp } from "@/lib/scanner/process";
import { clearTelegramConnection, saveTelegramSession, writeTelegramConnection, TELEGRAM_CONNECTOR_TOKEN_ENV } from "@/lib/telegram/sessionStore";

import { CodexAppServerHost, redactCodexHostDiagnostic, rolloutTurnsFromDisk } from "./codexAppServerHost";
import { CodexSocketTransport } from "./codexSocketTransport";
import { encodeCodexStructuredUserText, decodeCodexStructuredUserText as decodeStoredUser } from "./codexStructuredUserText.server";
import { decodeCodexStructuredUserText } from "./codexStructuredUserText";
import type { SelectedContextRef } from "@/lib/selection/selectedContext";

import { FileRuntimeEventStore, type RuntimeEventStore } from "./eventStore";
import { HOST_EVENT_WINDOW } from "./hostEventWindow";
import { projectEngineHostEvent } from "./engineHostEvents";
import type { DeliveryTimingMark, HostState, RuntimeEvent } from "./engineHost";
import { appendRuntimeLiveTurnDelta, runtimeLiveTurnItems, type RuntimeLiveTurn } from "./liveTurn";
import { adoptCodexRegistryHosts, bindCodexHostPersistence, codexHostColumns, persistCodexHost, startCodexStructuredHost, structuredHostsEnabled } from "./registry";
import { RuntimeJournal } from "@/runtime-host/journal";
import type { RuntimeHostClient } from "./client";
import { NativeQueueExecutor } from "./nativeQueueExecutor";
import { NativeCodexQueue } from "./nativeCodexQueue";
import { gateCheckTool, GATE_CHECK_ROOT_IDENTITY_ENV } from "./gateCheckTool";
import { GATE_CHECK_LAUNCH_ROOT_ENV, GATE_CHECK_ROOT_ENV, recorderGatePaths } from "./gateCheckRecord";
import { cpuOwnerIdentity } from "./signalSandboxContext";
import { ownFixtureTree, stopFixtureProcess } from "../testing/fixtureProcess";
import { custodyClock, physical } from "../recordedChecks/wire";
import { settleNativeQueueEntry } from "./nativeQueueSettlement";
import { STRUCTURED_IMAGE_CAPABILITY, structuredContent, type StructuredImageRef } from "./structuredContent";
import { materializeStructuredHostAccess, READ_ONLY_STAGE_PERMISSION_PROFILE } from "./structuredSpawn";
import { setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { codexProcessCleanupArgs } from "@/lib/agent/processCleanupPolicy";
import { normalizeVoiceDeliveries, type RuntimeVoiceDelivery } from "./voiceDelivery";
import { TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE } from "./telegramConnectorEnv";
import { observeCodexSubagentEvent } from "./codexSubagentDetection";
import { lifecycleEventId, queryLifecycleEvents } from "@/lib/lifecycle/journal";
import { projectVoiceDeliveryBodies } from "./voiceBodyProjection";
import type { NativeQueueRecord } from "./nativeQueueContracts";
import {
COORDINATOR_VOICE_PERSONA,
VOICE_PERSONA_FILE,
voiceSessionPersona,
} from "./voicePersona";
import { installCodexHostFixture, MemoryEventStore, FakeAppServer, fakeSpawn, waitForCondition } from "./codexAppServerHost.fixture";
import net from "node:net";
import { adoptStructuredHostsAtStartup } from "./startup";
import { bindStructuredDeliveryQueue } from "./structuredDeliveryController";
import { addStructuredRestartConversation, runtimeJournalClient } from "./startupRecipient.fixture";

const COMPACT_SELECTED: SelectedContextRef = { version: 1, state: "selected", conversationId: "conversation_marker_fixture", capturedAt: "2026-09-22T00:00:00.000Z" };
test.each([false, true])("launch observations reach fresh and adopted Codex requests with clean memory=%s", async cleanMemory => {
  const observation = JSON.stringify({ cleanerSandbox: { mode: "unsandboxed", reason: "fixture sandbox unavailable" } });
  for (const resumed of [false, true]) {
    const server = new FakeAppServer("cleaner-observation-thread");
    const options = { cwd: "/repo", cleanMemory, runtimeInstructions: observation,
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) };
    const host = resumed ? await CodexAppServerHost.adopt("cleaner-observation-thread", options) : await CodexAppServerHost.start(options);
    try {
      const params = server.requests.find(r => r.method === (resumed ? "thread/resume" : "thread/start"))!.params as { developerInstructions?: string };
      expect(params.developerInstructions).toContain(observation);
    } finally { await host.release(); }
  }
});

test("memory source table reaches fresh and adopted Codex argv and thread overrides", async () => {
  for (const cleanMemory of [false, true]) for (const resumed of [false, true]) {
    let original: { args: string[]; config: { features: { memories?: boolean } } } | undefined;
    for (const state of SOURCE_STATES) {
      chooseSource(state);
      const server = new FakeAppServer("memory-source-thread");
      const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
      const options = { cwd: "/repo", allowSubagents: true, cleanMemory, developerInstructions: "Synthetic Delegatus rules.",
        eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, captured) };
      const host = resumed ? await CodexAppServerHost.adopt("memory-source-thread", options) : await CodexAppServerHost.start(options);
      try {
        const params = server.requests.find(r => r.method === (resumed ? "thread/resume" : "thread/start"))!.params as { config: { features: { memories?: boolean } }; developerInstructions?: string };
        const off = cleanMemory || sourceTurnsEnginesOff(state);
        expect(captured.args?.includes("features.memories=false")).toBe(off);
        expect(params.config.features.memories).toBe(off ? false : undefined);
        if (!resumed && !cleanMemory) expect(params.developerInstructions).toContain("Synthetic Delegatus rules.");
        const output = { args: captured.args!, config: params.config };
        if (state === "unchosen") original = structuredClone(output);
        if (state === "importing" || state === "engines") expect(output).toEqual(original!);
      } finally { await host.release(); }
    }
  }
});

let metadataState: string;
installCodexHostFixture(directory => { metadataState = directory; });
const DENIED_FEATURE_ARGS = ["-c", "agents.enabled=false", "-c", 'approvals_reviewer="user"', "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false", "-c", "features.collab=false", "-c", "features.plugins=false"];
/* A reported feature the policy turns off goes to `app-server --disable`:
   Codex 0.178.0 refuses `-c features.<name>` for some listed features. */
const APP_SERVER_ARGS = ["app-server", "--disable", "future_worker", "--enable", "realtime_conversation"];

function deliveryDedup(operationId: string): string {
  return createHash("sha256").update(operationId).digest("hex");
}

test.each([
  { version: "0.173.0", format: undefined },
  { version: "0.174.0", format: undefined },
  { version: "0.174.0", format: "structuredContent" },
  { version: "0.175.0", format: "structuredContent" },
  { version: "0.177.1", format: "structuredContent" },
  { version: "0.178.0", format: "structuredContent" },
  { version: "0.179.0", format: "structuredContent" },
  { version: "0.180.0", format: "structuredContent" },
])("a native gate callback uses the offered result format without operator attention (%j)", async ({ version, format }) => {
  const server = new FakeAppServer("gate-wait-thread");
  server.autoResolveServerRequests = false;
  const eventStore = new MemoryEventStore();
  const host = await CodexAppServerHost.start({ cwd: metadataState, env: { ...process.env, TMPDIR: metadataState },
    readProtocolVersion: () => version, eventStore, spawnProcess: fakeSpawn(server) });
  try {
    expect((server.requests.find(row => row.method === "thread/start")!.params as { dynamicTools: unknown[] }).dynamicTools).toContainEqual(gateCheckTool);
    await host.send({ id: "gate-opening", text: "run a check" });
    const log = path.join(metadataState, "check.log"), dir = `${log}.gate`;
    fs.mkdirSync(dir); fs.writeFileSync(log, "work\n");
    const recorder = cpuOwnerIdentity(process.pid);
    fs.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(recorder));
    fs.writeFileSync(path.join(dir, "completion.json"), JSON.stringify({ recorder, directoryIdentity: physical(dir), deadlineUptimeMs: custodyClock() + 60_000 }));
    const params = { threadId: "gate-wait-thread", turnId: "turn-1", callId: "wait-call", tool: gateCheckTool.name,
      ...(format ? { supportedResultFormat: format } : {}), arguments: { log, reason: "fixture comparator" } };
    const reply = new Promise<Record<string, unknown>>(resolve => {
      const listener = (message: Record<string, unknown>) => { if (message.id === "gate-wait") { server.off("client-request", listener); resolve(message); } };
      server.on("client-request", listener);
    });
    server.request("gate-wait", "item/tool/call", params);
    server.request("gate-wait", "item/tool/call", params);
    expect((await host.health()).pendingAttention).toEqual([]);
    expect(server.requests.filter(row => row.id === "gate-wait")).toHaveLength(0);
    fs.writeFileSync(path.join(dir, "exit"), "37\n");
    expect((await reply).result).toMatchObject(format
      ? { success: true, structuredContent: { code: 37, terminal: true } }
      : { success: true, contentItems: [{ text: expect.stringContaining('"code":37') }] });
    expect(server.requests.filter(row => row.id === "gate-wait")).toHaveLength(1);
    const foreignReply = new Promise<Record<string, unknown>>(resolve => {
      const listener = (message: Record<string, unknown>) => { if (message.id === "foreign-wait") { server.off("client-request", listener); resolve(message); } };
      server.on("client-request", listener);
    });
    server.request("foreign-wait", "item/tool/call", { ...params, threadId: "foreign-thread" });
    expect((await foreignReply).result).toMatchObject({ success: false });
    expect((await host.health()).pendingAttention).toEqual([]);
    // Native Codex never sends serverRequest/resolved for a dynamic tool call
    // and this server sends none: the host's own reply settles each wait.
    const refusedReply = new Promise<Record<string, unknown>>(resolve => {
      const listener = (message: Record<string, unknown>) => { if (message.id === "refused-wait") { server.off("client-request", listener); resolve(message); } };
      server.on("client-request", listener);
    });
    server.request("refused-wait", "item/tool/call", { ...params, callId: "refused-call", arguments: { log: "relative.log", reason: "fixture comparator" } });
    expect((await refusedReply).result).toMatchObject(format
      ? { success: false, errorMessage: expect.stringContaining("absolute") }
      : { success: false, contentItems: [{ text: expect.stringContaining("absolute") }] });
    const invalidReply = new Promise<Record<string, unknown>>(resolve => {
      const listener = (message: Record<string, unknown>) => { if (message.id === "invalid-format") { server.off("client-request", listener); resolve(message); } };
      server.on("client-request", listener);
    });
    server.request("invalid-format", "item/tool/call", { ...params, supportedResultFormat: "future" });
    expect(await invalidReply).toMatchObject({ error: { code: -32602 } });
    const events = eventStore.load(host.identity.threadId!);
    const settled = events.filter(event => event.kind === "attention-resolved" && event.codexReceipt?.gateWait);
    expect(settled.map(event => event.kind === "attention-resolved" && [event.codexReceipt!.identity.requestId, event.resolution, event.codexReceipt!.serverResolution?.outcome]))
      .toEqual([["gate-wait", "answered", "answered"], ["foreign-wait", "answered", "answered"], ["refused-wait", "answered", "answered"]]);
    const refused = settled.at(-1);
    expect(refused?.kind === "attention-resolved" && refused.codexReceipt?.gateWait).toMatchObject({ result: { success: false } });
    expect(refused?.kind === "attention-resolved" && refused.codexReceipt?.gateWait?.runId).toBeUndefined();
    // None of it reaches the operator's attention projection.
    expect(events.filter(event => event.kind === "attention" || event.kind === "attention-resolved")
      .map(event => projectEngineHostEvent("conversation", "codex:gate-wait-thread", event))).toEqual(events.filter(event => event.kind === "attention" || event.kind === "attention-resolved").map(() => null));
  } finally { await host.release(); }
});

test.skipIf(process.platform !== "linux").each([false, true])("a second recorded check returns its verdict while the same turn already holds a wait (turn ends=%s)", async turnEnds => {
  const server = new FakeAppServer("overlapping-gates");
  const host = await CodexAppServerHost.start({ cwd: metadataState, env: { ...process.env, TMPDIR: metadataState },
    eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  let child: ReturnType<typeof spawn> | undefined;
  const reply = (id: string) => new Promise<Record<string, unknown>>(resolve => {
    const listener = (message: Record<string, unknown>) => {
      if (message.id === id) { server.off("client-request", listener); resolve(message); }
    };
    server.on("client-request", listener);
  });
  const call = (id: string, log: string, turnId = "turn-1") => server.request(id, "item/tool/call", {
    threadId: "overlapping-gates", turnId, callId: id, tool: gateCheckTool.name, arguments: { log, reason: "overlapping check" },
  });
  try {
    await host.send({ id: "opening", text: "check both results" });
    const firstLog = path.join(metadataState, "first.log"), firstDir = `${firstLog}.gate`;
    fs.mkdirSync(firstDir); fs.writeFileSync(firstLog, "first check\n");
    const recorder = cpuOwnerIdentity(process.pid);
    fs.writeFileSync(path.join(firstDir, "owner.json"), JSON.stringify(recorder));
    fs.writeFileSync(path.join(firstDir, "completion.json"), JSON.stringify({ recorder, directoryIdentity: physical(firstDir), deadlineUptimeMs: custodyClock() + 60_000 }));
    const firstReply = reply("first-wait");
    call("first-wait", firstLog);
    expect(server.requests.filter(row => row.id === "first-wait")).toHaveLength(0);

    // Run the actual recorder in its own private portable gate. The first
    // callback stays pending throughout this command's start and completion.
    const bin = path.join(metadataState, "bin"); fs.mkdirSync(bin);
    for (const name of ["bash", "date", "mkdir", "flock", "sleep", "dirname", "mktemp", "touch", "rm", "which", "true"])
      fs.symlinkSync(`/usr/bin/${name}`, path.join(bin, name));
    const log = path.join(metadataState, "second.log");
    child = spawn("/bin/bash", [path.resolve(import.meta.dir, "../../../scripts/gate-slot.sh"), "--record", log,
      "/bin/bash", "-c", 'printf "second verdict\\n"; exit 23'], { stdio: ["ignore", "pipe", "pipe"], env: {
      PATH: bin, HOME: metadataState, TMPDIR: metadataState, XDG_CONFIG_HOME: metadataState, LLV_STATE_DIR: metadataState,
      NODE_ENV: "test", LLV_GATE_BUN: process.execPath, LLV_GATE_LOCK_DIR: metadataState, LLV_GATE_SLOTS: "1",
      LLV_GATE_RUNNER: "off", DELEGATUS_CPU_PRESSURE: "off", DELEGATUS_AGENT_CPU: "off",
    } });
    let output = "";
    child.stdout!.on("data", data => { output += data; });
    child.stderr!.on("data", data => { output += data; });
    const code = await new Promise<number | null>((resolve, reject) => { child!.once("error", reject); child!.once("close", resolve); });
    expect(output).toContain("recording started");
    expect(code).toBe(23);
    const secondReply = reply("second-wait");
    call("second-wait", log);
    expect((await secondReply).result).toMatchObject({ success: true, contentItems: [{ text: expect.stringContaining('"code":23') }] });
    expect(server.requests.filter(row => row.id === "first-wait")).toHaveLength(0);

    const foreignReply = reply("foreign-wait");
    call("foreign-wait", log, "foreign-turn");
    expect((await foreignReply).result).toMatchObject({ success: false });
    if (turnEnds) server.notify("turn/completed", { threadId: "overlapping-gates", turn: { id: "turn-1", status: "completed" } });
    fs.writeFileSync(path.join(firstDir, "exit"), "37\n");
    expect((await firstReply).result).toMatchObject(turnEnds
      ? { success: false, contentItems: [{ text: expect.stringContaining("gate wait owner changed; result unknown") }] }
      : { success: true, contentItems: [{ text: expect.stringContaining('"code":37') }] });
    expect((await host.health()).pendingAttention).toEqual([]);
  } finally { if (child) await stopFixtureProcess(child); await host.release(); }
}, 30_000);

test.each(["allowed", "protocol", "publication", "telegram", "resume-retry", "initialize", "account/read", "model/list", "modelProvider/capabilities/read", "config/read", "thread/resume", "mcpServerStatus/list", "thread/queue/list", "thread/turns/list"] as const)("adoption stops after authority changes at %s", async boundary => {
  const server = new FakeAppServer("adoption-authority");
  let owned = true, reached = false, spawns = 0, writesAtRevocation = 0;
  const revoke = () => { if (reached) return; owned = false; reached = true; writesAtRevocation = server.requests.length; };
  server.paginatedResume = boundary === "resume-retry";
  server.on("client-request", message => { if (message.method === boundary || boundary === "resume-retry" && message.method === "thread/resume") revoke(); });
  const restore: Array<() => void> = [];
  if (boundary === "publication") {
    const original = publicationSource.repositoryPublicationSource;
    const wrapped = spyOn(publicationSource, "repositoryPublicationSource").mockImplementation(async (...args) => {
      const result = await original(...args); revoke(); return result;
    });
    restore.push(() => wrapped.mockRestore());
  }
  if (boundary === "telegram") {
    const original = telegramLaunch.resolveTelegramLaunchGrant;
    const wrapped = spyOn(telegramLaunch, "resolveTelegramLaunchGrant").mockImplementation(async (...args) => {
      const result = await original(...args); revoke(); return result;
    });
    restore.push(() => wrapped.mockRestore());
  }
  let host: CodexAppServerHost | undefined;
  try {
    const opening = CodexAppServerHost.adopt("adoption-authority", { cwd: metadataState, cleanMemory: true,
      readProtocolVersion: () => { if (boundary === "protocol") revoke(); return "0.162.1"; },
      assertCurrent: () => { if (!owned) throw new Error("adoption authority revoked"); },
      eventStore: new MemoryEventStore(), spawnProcess: (...args) => { spawns++; return fakeSpawn(server)(...args); },
    });
    if (boundary === "allowed") { host = await opening; expect(spawns).toBe(1); }
    else {
      await expect(opening).rejects.toThrow("adoption authority revoked");
      expect(reached).toBe(true);
      expect(spawns).toBe(["protocol", "publication", "telegram"].includes(boundary) ? 0 : 1);
      expect(server.requests).toHaveLength(writesAtRevocation);
    }
  } finally { for (const undo of restore.reverse()) undo(); await host?.release(); }
});

test.skipIf(process.platform !== "linux").each([false, true])("socket preparation rechecks launch authority after the drain wait (revoked=%s)", async revoked => {
  const previousHome = process.env.HOME;
  const directory = fs.openSync(metadataState, fs.constants.O_RDONLY);
  process.env.HOME = `/proc/${process.pid}/fd/${directory}`;
  let owned = true, reached = false, spawns = 0;
  const open = fs.openSync;
  const opening = spyOn(fs, "openSync").mockImplementation((file, ...args) => {
    const result = open(file, ...args);
    if (String(file).endsWith("startup.fifo")) { reached = true; if (revoked) owned = false; }
    return result;
  });
  try {
    await expect(CodexAppServerHost.adopt("socket-authority", { cwd: metadataState, cleanMemory: true,
      persistentCallbacks: true, readProtocolVersion: () => "0.162.1",
      assertCurrent: () => { if (!owned) throw new Error("socket authority revoked"); },
      spawnProcess: () => { spawns++; throw new Error("fixture native spawn boundary"); },
    })).rejects.toThrow(revoked ? "socket authority revoked" : "fixture native spawn boundary");
    expect(reached).toBe(true);
    expect(spawns).toBe(revoked ? 0 : 1);
  } finally {
    opening.mockRestore();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.closeSync(directory);
  }
});

test("mocked structured host keeps launch admission out of the installed CLI prefix", async () => {
  const original = fs.mkdirSync, updaterDirectories: string[] = [];
  const mkdir = spyOn(fs, "mkdirSync").mockImplementation((directory, options) => {
    if (path.basename(String(directory)) === ".delegatus-codex") updaterDirectories.push(String(directory));
    return original(directory, options);
  });
  const server = new FakeAppServer("private-launch-binary");
  try {
    const host = await CodexAppServerHost.start({ cwd: "/repo", readProtocolVersion: () => "0.162.1", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
    await host.release();
    expect(updaterDirectories).toEqual([]);
  } finally { mkdir.mockRestore(); }
});

test("rejects a command approval with the wrong decision before writing to Codex", async () => {
  const server = new FakeAppServer("typed-approval");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  try {
    server.request("typed-request", "item/commandExecution/requestApproval", { command: "echo approval" });
    const attention = (await host.health()).pendingAttention[0]!;
    const writes = server.requests.length;
    await expect(host.answer(attention, { decision: "approved" })).rejects.toThrow("decision");
    expect(server.requests).toHaveLength(writes);
    expect((await host.health()).pendingAttention).toEqual([attention]);
    await host.answer(attention, { decision: "accept" });
  } finally { await host.release(); }
});

test("negotiates provider and per-model capabilities independently of userAgent", async () => {
  const server = new FakeAppServer("capability-receipt");
  server.userAgent = "opaque future client identifier";
  server.modelList = [
    { id: "text-model", model: "text-model", isDefault: true, inputModalities: ["text"] },
    { id: "image-model", model: "image-model", isDefault: false, inputModalities: ["text", "image"] },
  ];
  const host = await CodexAppServerHost.start({ cwd: "/repo", readProtocolVersion: () => "0.159.0", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server), resolveImagePath: () => "/runtime-images/image.png" });
  try {
    expect((await host.health()).diagnostics?.protocol).toMatchObject({
      schemaVersion: "0.159.0", experimentalApi: true, provider: { webSearch: true, imageGeneration: false },
      models: [{ id: "text-model", inputModalities: ["text"] }, { id: "image-model", inputModalities: ["text", "image"] }],
    });
    const image = { sha256: "a".repeat(64), mime: "image/png" as const, bytes: 67 };
    await expect(host.send({ id: "text-image", text: "inspect", images: [image], runtime: { model: "text-model" } })).rejects.toThrow("does not advertise image input");
    expect(await host.send({ id: "switched-image", text: "inspect", images: [image], runtime: { model: "image-model" } })).toMatchObject({ outcome: "turn-started" });
    expect(await host.send({ id: "inherited-image", text: "inspect again", images: [image], expectedTurnId: "turn-1" })).toMatchObject({ outcome: "steered" });
    server.notify("model/rerouted", { threadId: "capability-receipt", turnId: "turn-1", fromModel: "image-model", toModel: "text-model", reason: "highRiskCyberActivity" });
    await expect(host.send({ id: "steer-cannot-switch-model", text: "inspect", images: [image], expectedTurnId: "turn-1", runtime: { model: "image-model" } })).rejects.toThrow("does not advertise image input");
  } finally { await host.release(); }
});

test.each(["0.162.7", "0.165.0", "0.166.0", "0.167.0", "0.168.0", "0.169.0", "0.170.0", "0.171.0", "0.172.0", "0.172.1", "0.173.0", "0.174.0", "0.175.0", "0.177.1", "0.178.0", "0.179.0", "0.180.0"])("compatible CLI %s reaches thread/start and turn/start under its reviewed pin", async version => {
  // Exact pins load their own schema; other CLIs stand on a newer real schema above their pin.
  const unpinned: Record<string, { pin: string; schema: string }> = { "0.162.7": { pin: "0.162.1", schema: "0.163.0" }, "0.172.1": { pin: "0.172.0", schema: "0.172.0" } };
  const pin = unpinned[version]?.pin ?? version;
  const schemaVersion = unpinned[version]?.schema ?? version;
  const server = new FakeAppServer("unpinned-cli");
  if (version === "0.172.1") server.threadResponseExtra = { futureHint: "available" };
  const schemas = (name: string) => {
    const raw = fs.readFileSync(path.join(import.meta.dir, `../accounts/protocol/${schemaVersion}`, `${name}.json`), "utf8");
    if (version !== "0.172.1") return raw;
    const bundle = JSON.parse(raw);
    bundle.definitions.v2.ThreadStartResponse.properties.futureHint = { type: ["string", "null"] };
    return JSON.stringify(bundle);
  };
  const generated: string[] = [];
  const writes = spyOn(server.stdout, "write");
  let host: CodexAppServerHost | undefined;
  try {
    host = await CodexAppServerHost.start({
      cwd: "/repo", binary: "codex-fixture", readProtocolVersion: () => version, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
      generateProtocolSchemas: async binary => { generated.push(binary); return { stable: schemas("stable"), experimental: schemas("experimental") }; },
    });
    const health = await host.health();
    // The registry keeps the pin, so a successor reconnects under the same reviewed contract.
    expect(health.protocolVersion).toBe(pin);
    expect(health.diagnostics?.version).toBe(version);
    expect(health.diagnostics?.protocol).toMatchObject({ schemaVersion: pin });
    if (version === pin) {
      expect(health.diagnostics?.protocol).not.toHaveProperty("unpinnedCli");
      expect(generated).toEqual([]);
    } else {
      expect(health.diagnostics?.protocol?.unpinnedCli).toEqual({
        cliVersion: version, cliSchemaDigest: createHash("sha256").update(schemas("experimental")).digest("hex"),
      });
      expect(generated).toEqual(["codex-fixture"]);
    }
    expect(await host.send({ id: "unpinned-turn", text: "continue" })).toMatchObject({ outcome: "turn-started" });
    if (version === "0.172.1") {
      expect(writes.mock.calls.some(([chunk]) => JSON.parse(String(chunk)).result?.futureHint === "available")).toBeTrue();
    }
  } finally {
    try { await host?.release(); } finally { writes.mockRestore(); }
  }
});

test("a self-updated CLI with a breaking schema is refused before spawning", async () => {
  const server = new FakeAppServer("breaking-cli");
  let spawned = false;
  await expect(CodexAppServerHost.start({
    cwd: "/repo", readProtocolVersion: () => "0.162.8", eventStore: new MemoryEventStore(),
    spawnProcess: (...args) => { spawned = true; return fakeSpawn(server)(...args); },
    generateProtocolSchemas: async () => ({ stable: '{"definitions":{}}', experimental: '{"definitions":{}}' }),
  })).rejects.toThrow("CLI 0.162.8; Supported: 0.180.0, 0.179.0, 0.178.0; cause: not an additive extension of pin 0.162.1");
  expect(spawned).toBe(false);
});

test("quarantines unknown notifications and late responses without killing a healthy host", async () => {
  const server = new FakeAppServer("protocol-anomaly");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  try {
    server.notify("future/notification", { threadId: "protocol-anomaly" });
    server.stdout.write(JSON.stringify({ id: "unknown-string-id", result: {} }) + "\n");
    server.stdout.write(JSON.stringify({ id: 99999, result: {} }) + "\n");
    expect((await host.health()).diagnostics?.protocol?.anomalies).toBe(3);
    expect(await host.send({ id: "still-healthy", text: "continue" })).toMatchObject({ outcome: "turn-started" });
    server.request("future-request", "future/requestApproval", {});
    const attention = (await host.health()).pendingAttention[0]!;
    await expect(host.answer(attention, {})).rejects.toThrow("raw answers are disabled");
  } finally { await host.release(); }
});

function modelNegotiationServer(threadId: string, defaultModel = "text-model") {
  const server = new FakeAppServer(threadId);
  server.modelList = ["text-model", "image-model"].map(id => ({ id, model: id, isDefault: id === defaultModel, inputModalities: id === "image-model" ? ["text", "image"] : ["text"] }));
  return server;
}
const MODEL_NEGOTIATION_IMAGE = { sha256: "a".repeat(64), mime: "image/png" as const, bytes: 67 };

test("model negotiation preserves a reroute received before the turn-start reply", async () => {
  const threadId = "early-model-route";
  const server = modelNegotiationServer(threadId);
  server.beforeTurnStartReply = turnId => server.notify("model/rerouted", { threadId, turnId, fromModel: "image-model", toModel: "text-model", reason: "highRiskCyberActivity" });
  const host = await CodexAppServerHost.start({ cwd: "/repo", model: "text-model", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server), resolveImagePath: () => "/runtime-images/image.png" });
  try {
    await host.send({ id: "first", text: "inspect", images: [MODEL_NEGOTIATION_IMAGE], runtime: { model: "image-model" } });
    await expect(host.send({ id: "second", text: "inspect again", images: [MODEL_NEGOTIATION_IMAGE], expectedTurnId: "turn-1" })).rejects.toThrow("does not advertise image input");
  } finally { await host.release(); }
});

test("model negotiation retains the protocol's model override for subsequent turns", async () => {
  const threadId = "default-model-route";
  const server = modelNegotiationServer(threadId);
  const host = await CodexAppServerHost.start({ cwd: "/repo", model: "text-model", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server), resolveImagePath: () => "/runtime-images/image.png" });
  try {
    await host.send({ id: "first", text: "inspect", runtime: { model: "image-model" } });
    server.notify("turn/completed", { threadId, turn: { id: "turn-1", status: "completed" } });
    await expect(host.send({ id: "default-image", text: "inspect again", images: [MODEL_NEGOTIATION_IMAGE] })).resolves.toMatchObject({ outcome: "turn-started" });
  } finally { await host.release(); }
});

for (const resumed of [false, true]) test(`model negotiation uses the ${resumed ? "resumed" : "new"} thread's selected-model receipt`, async () => {
  const threadId = "thread-model-receipt";
  const server = modelNegotiationServer(threadId, "image-model");
  server.threadModel = "text-model";
  const options = { cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server), resolveImagePath: () => "/runtime-images/image.png" };
  const host = resumed ? await CodexAppServerHost.adopt(threadId, options) : await CodexAppServerHost.start(options);
  try {
    expect((await host.health()).activeFlags).not.toContain("structured-image-v1");
    await expect(host.send({ id: "image", text: "inspect", images: [MODEL_NEGOTIATION_IMAGE] })).rejects.toThrow("does not advertise image input");
  } finally { await host.release(); }
});

test("model negotiation ignores a completed turn's late reroute during a newer turn", async () => {
  const threadId = "late-model-route";
  const server = modelNegotiationServer(threadId, "image-model");
  const host = await CodexAppServerHost.start({ cwd: "/repo", model: "image-model", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server), resolveImagePath: () => "/runtime-images/image.png" });
  try {
    await host.send({ id: "first", text: "inspect" });
    server.notify("turn/completed", { threadId, turn: { id: "turn-1", status: "completed" } });
    await host.send({ id: "second", text: "inspect again" });
    server.notify("model/rerouted", { threadId, turnId: "turn-1", fromModel: "image-model", toModel: "text-model", reason: "highRiskCyberActivity" });
    await expect(host.send({ id: "current-image", text: "inspect", images: [MODEL_NEGOTIATION_IMAGE], expectedTurnId: "turn-2" })).resolves.toMatchObject({ outcome: "steered" });
  } finally { await host.release(); }
});

test("bounds the capability receipt before publishing it into a journal event", async () => {
  const server = new FakeAppServer("bounded-receipt");
  server.modelList = Array.from({ length: 100 }, (_, index) => ({ id: `model-${index}-${"x".repeat(180)}`, inputModalities: ["text", "image", "audio"], isDefault: index === 0 }));
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  try {
    const receipt = (await host.health()).diagnostics?.protocol;
    expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(4096);
    expect(receipt?.modelsTruncated).toBe(true);
  } finally { await host.release(); }
});

test("keeps simultaneous string and numeric approval IDs distinct", async () => {
  const server = new FakeAppServer("typed-ids");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  try {
    server.request(42, "item/commandExecution/requestApproval", { command: "echo numeric" });
    server.request("42", "item/commandExecution/requestApproval", { command: "echo string" });
    const pending = (await host.health()).pendingAttention;
    expect(pending).toHaveLength(2);
    await host.answer(pending[0]!, { decision: "accept" });
    expect((await host.health()).pendingAttention).toEqual([pending[1]!]);
    await host.answer(pending[1]!, { decision: "decline" });
    expect(server.requests.filter(request => "result" in request).map(request => request.id)).toEqual([42, "42"]);
  } finally { await host.release(); }
});

test("read-only structured hosts receive one writable isolated scratch root", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-read-only-scratch-test-"));
  const stateDirectory = path.join(directory, "state");
  const previousStateDirectory = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = stateDirectory;
  try {
    const access = materializeStructuredHostAccess(
      true,
      {
        NODE_ENV: "test",
        HOME: "/shared/home",
        XDG_CONFIG_HOME: "/shared/config",
        XDG_CACHE_HOME: "/shared/cache",
        TMPDIR: "/container-private/tmp",
      },
      "capability",
    );

    expect(access.env).toMatchObject({
      NODE_ENV: "test",
      LLV_SPAWN_CAPABILITY: "capability",
      HOME: "/shared/home",
      XDG_CONFIG_HOME: "/shared/config",
      XDG_CACHE_HOME: "/shared/cache",
      TMPDIR: path.join(access.scratchDirectory!, "tmp"),
      GH_CONFIG_DIR: "/shared/config/gh",
    });
    expect(path.dirname(access.scratchDirectory!)).toBe(path.join(stateDirectory, "scratch"));
    expect(access.scratchDirectory!.startsWith(`${stateDirectory}${path.sep}`)).toBeTrue();
    expect(access.codex).toEqual({
      permissionProfile: READ_ONLY_STAGE_PERMISSION_PROFILE,
      permissionProfileConfig: `permissions.${READ_ONLY_STAGE_PERMISSION_PROFILE}={extends=":read-only",filesystem={${JSON.stringify(access.scratchDirectory)}="write",${JSON.stringify(access.env.LLV_EVIDENCE_DIR)}="write"}}`,
    });
    expect(access.host).toEqual({
      forwardGitHubConfig: true,
      releaseCleanup: expect.any(Function),
    });
    expect(fs.statSync(access.scratchDirectory!).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(access.scratchDirectory!, "tmp")).mode & 0o777).toBe(0o700);

    access.cleanup();
    expect(fs.existsSync(access.scratchDirectory!)).toBeFalse();

    const sourceEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", HOME: "/shared/home", TMPDIR: "/original/tmp" };
    const readWrite = materializeStructuredHostAccess(false, sourceEnv, "capability", directory);
    expect(readWrite).toMatchObject({
      env: { ...sourceEnv, TMPDIR: path.join(readWrite.scratchDirectory!, "tmp"), LLV_SPAWN_CAPABILITY: "capability" },
      codex: { sandbox: "danger-full-access" },
      scratchDirectory: expect.any(String),
    });
    readWrite.cleanup();
  } finally {
    if (previousStateDirectory === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousStateDirectory;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("fresh and adopted app-server hosts enforce native delegation with Telegram connected or left out", async () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reviewer-host-"));
  try { for (const connected of [false, true]) for (const allowed of [false, true]) for (const resumed of [false, true]) for (const configured of [null, "user", "auto_review"])
    for (const approvalPolicy of ["on-request", "never", undefined]) {
    fs.writeFileSync(path.join(codexHome, "config.toml"), configured ? `approvals_reviewer="${configured}"\n` : "");
    const reviewer = !allowed ? "user" : approvalPolicy === "on-request" ? configured ?? "user" : null;
    clearTelegramConnection();
    const session = connected ? saveTelegramSession("placeholder-session-for-policy-grant-test") : null;
    if (session) writeTelegramConnection({ version: 1, status: "connected", credentialRef: session.credentialRef,
      identity: null, lastHealthCheckAt: null, errorCode: null, identityIdUpgradedAt: null });
    const server = new FakeAppServer("policy-thread");
    server.features = { memory_tool: true, telepathy: true, connectors: true, unlisted_worker: true };
    server.mcpServers.telegram = { url: "http://127.0.0.1:8809/mcp", enabled: true };
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const options = { cwd: "/repo", codexHome, cleanMemory: true, sandbox: "workspace-write", approvalPolicy, allowSubagents: allowed, mcpServers: ["viewer", "telegram"],
      env: { NODE_ENV: "test" as const, [TELEGRAM_CONNECTOR_TOKEN_ENV]: "B".repeat(43) },
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, captured) };
    const host = resumed ? await CodexAppServerHost.adopt("policy-thread", options) : await CodexAppServerHost.start(options);
    try {
      expect(captured.args).toContain(`agents.enabled=${allowed}`);
      expect(captured.args).toContain("features.hooks=true");
      expect(captured.args?.some(arg => arg.startsWith("hooks.PreToolUse=["))).toBe(true);
      expect(captured.args?.filter((arg) => arg.startsWith("approvals_reviewer="))).toEqual(reviewer ? [`approvals_reviewer="${reviewer}"`] : []);
      const params = server.requests.find((request) => request.method === (resumed ? "thread/resume" : "thread/start"))?.params as Record<string, unknown> | undefined;
      const config = params?.config;
      const cleanup = config as { features: { hooks: boolean }; hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
      expect(cleanup.features.hooks).toBe(true);
      expect(cleanup.hooks.PreToolUse[0].hooks[0].command.startsWith("LLV_MANAGED_PROCESS_CLEANUP_DENY=1 ")).toBe(true);
      expect(config).toMatchObject({ agents: { enabled: allowed }, features: { multi_agent: allowed },
        mcp_servers: { viewer: { enabled: true }, telegram: { enabled: connected } } });
      expect(captured.options?.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]).toBe(session?.connectorToken);
      if (!connected) {
        if (resumed) expect(JSON.stringify(server.requests.find(request => request.method === "thread/inject_items")?.params)).toContain(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE);
        else expect(params?.developerInstructions).toBe(TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE);
      }
      if (!allowed) {
        expect(config).toMatchObject({ features: { memory_tool: false, telepathy: false, connectors: false, unlisted_worker: false } });
      }
      expect(params?.approvalPolicy).toBe(approvalPolicy ?? "never");
      if (reviewer) {
        expect(config).toMatchObject({ approvals_reviewer: reviewer });
        expect(params).toMatchObject({ approvalsReviewer: reviewer });
      } else {
        expect(config).not.toHaveProperty("approvals_reviewer");
        expect(params).not.toHaveProperty("approvalsReviewer");
      }
      /* multi_agent_v2 stays a `-c` key; any other reported feature is
         disabled after the subcommand, which Codex 0.178.0 still accepts. */
      expect(captured.args?.includes("features.multi_agent_v2=false")).toBe(!allowed);
      const disabled = captured.args?.some((arg, index) => arg === "--disable" && captured.args?.[index + 1] === "future_worker");
      expect(disabled).toBe(!allowed);
      for (const feature of ["multi_agent_v2", "future_worker"]) {
        if (!allowed) expect(config).toMatchObject({ features: { [feature]: false } });
      }
    } finally { await host.release(); }
  } } finally { fs.rmSync(codexHome, { recursive: true, force: true }); }
});

test("failed app-server feature discovery releases scratch and never starts a host", async () => {
  const restore = setCodexFeatureReaderForTest(() => { throw new Error("fixture inventory failure"); });
  let launches = 0;
  let releases = 0;
  try {
    await expect(CodexAppServerHost.start({ cwd: "/repo", releaseCleanup: () => { releases += 1; }, spawnProcess: () => { launches += 1; throw new Error("must not spawn"); } })).rejects.toThrow("fixture inventory failure");
    expect(launches).toBe(0);
    expect(releases).toBe(1);
  } finally { restore(); }
});

test("native Guardian review notifications enter the durable ledger without action contents", async () => {
  const server = new FakeAppServer("guardian-policy-thread");
  const eventStore = new MemoryEventStore();
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
  try {
    for (const threadId of ["another-thread", "guardian-policy-thread"]) {
      for (const phase of ["started", "completed"]) server.notify(`item/autoApprovalReview/${phase}`, {
        threadId, turnId: "guardian-policy-turn", reviewId: "guardian-review-fixture",
        action: "PRIVATE GUARDIAN ACTION", review: { status: "inProgress" }, startedAtMs: 0,
      });
    }
    const items = eventStore.load("guardian-policy-thread").filter((event) => event.kind === "item");
    expect(items).toMatchObject([
      { phase: "started", item: { type: "autoApprovalReview", id: "guardian-review-fixture" } },
      { phase: "completed", item: { type: "autoApprovalReview", id: "guardian-review-fixture" } },
    ]);
    expect(JSON.stringify(items)).not.toContain("PRIVATE GUARDIAN ACTION");
  } finally { await host.release(); }
});

test("adopted native history respects pre-admission and allowed times while denied activity alerts", async () => {
  const threadId = randomUUID();
  const artifactPath = path.join(metadataState, `rollout-${threadId}.jsonl`);
  const registry = new AgentRegistry(path.join(metadataState, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  function admit(allowSubagents: boolean) {
    const launchProfile = emptyLaunchProfile({ cwd: metadataState, title: "Exercise native history admission", allowSubagents });
    const begun = registry.beginSpawnRequest({ engine: "codex", cwd: metadataState, origin: { kind: "operator" }, launchProfile });
    if (begun.kind !== "created") throw new Error("expected launch receipt");
    const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: threadId },
      artifactPath, cwd: metadataState, accountId: null, launchProfile, status: "live", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    if (settled.kind !== "settled") throw new Error("expected settled launch");
    return settled.conversation;
  }
  admit(true);
  const allowedAt = new Date().toISOString();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const conversation = admit(false);
  const deniedAt = new Date().toISOString();
  const history = [
    { id: "pre-admission", at: "2000-01-01T00:00:00.000Z" },
    { id: "allowed-history", at: allowedAt },
    { id: "denied-history", at: deniedAt },
  ];
  fs.writeFileSync(artifactPath, history.map(({ id, at }) => JSON.stringify({ timestamp: at, type: "response_item",
    payload: { type: "function_call", namespace: "multi_agent_v1", name: "spawn_agent", call_id: id, arguments: "{}" } })).join("\n") + "\n");
  const native = (id: string) => ({ type: "collabAgentToolCall", id, tool: "spawnAgent", prompt: "PRIVATE NATIVE CONTENT" });
  const store = new FileRuntimeEventStore(path.join(metadataState, "events"));
  // Older durable ledgers had no activity timestamp.
  store.append(threadId, { kind: "item", turnId: "history-turn", item: native("pre-admission"), phase: "completed", seq: 1 });
  // Timestamped durable items must retain their original permission interval.
  store.append(threadId, { kind: "item", turnId: "history-turn", item: native("allowed-ledger"), phase: "completed", seq: 2,
    activityAt: allowedAt });
  const server = new FakeAppServer(threadId, threadId, false, [{ id: "history-turn", status: "completed",
    items: [...history.map(({ id }) => native(id)), native("unknown-history")] }], { type: "idle" });
  const host = await CodexAppServerHost.adopt(threadId, { cwd: metadataState, allowSubagents: false,
    eventStore: store, spawnProcess: fakeSpawn(server) });
  const reader = host.attach(0)[Symbol.asyncIterator]();
  try {
    for (let remaining = store.load(threadId).length; remaining > 0; remaining--) {
      const next = await reader.next();
      if (!next.done) observeCodexSubagentEvent(registry, artifactPath, next.value);
    }
    const replayed = queryLifecycleEvents({ conversationId: conversation.id }).events;
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.id).toBe(lifecycleEventId(`codex-subagent-policy:${conversation.id}`));
    server.notify("item/completed", { threadId, turnId: "current-turn", item: native("current-denied") });
    const current = await reader.next();
    expect(current.done).toBeFalse();
    if (!current.done) {
      observeCodexSubagentEvent(registry, artifactPath, current.value);
      observeCodexSubagentEvent(registry, artifactPath, current.value);
      expect(current.value).toMatchObject({ kind: "item", activityAt: expect.any(String), item: { id: "current-denied", type: "collabAgentToolCall" } });
    }
    const events = queryLifecycleEvents({ conversationId: conversation.id }).events;
    expect(events).toHaveLength(1);
    expect(events[0]?.at).toBe(deniedAt);
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
  } finally { await reader.return?.(); await host.release(); }
});

class FailingEventStore implements RuntimeEventStore {
  readonly stored: RuntimeEvent[] = [];
  appendAttempts = 0;

  load(): RuntimeEvent[] {
    return structuredClone(this.stored);
  }

  append(_threadId: string, event: RuntimeEvent): void {
    this.appendAttempts += 1;
    if (this.appendAttempts >= 2) throw new Error("ENOSPC oauth_token=must-stay-private");
    this.stored.push(structuredClone(event));
  }
}

test("Codex host persists a media-free copy while its live event retains the response", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-private-media-ledger-"));
  const threadId = "thread-private-media";
  const store = new FileRuntimeEventStore(path.join(directory, "events"));
  const server = new FakeAppServer(threadId);
  const host = await CodexAppServerHost.start({ cwd: directory, eventStore: store, spawnProcess: fakeSpawn(server) });
  try {
    const emit = (host as unknown as { emit(event: object): void }).emit.bind(host);
    const ref = `media_${"a".repeat(32)}`;
    const pixels = "cHJpdmF0ZS1waXhlbHM=";
    emit({ kind: "item", turnId: "turn-private", phase: "completed", item: {
      type: "mcpToolCall", tool: "relay_service_tools", result: { content: [{ type: "image", data: pixels }], ref },
    }, voiceResponse: { responseId: "voice-private", text: `spoken ${ref}` } });
    emit({ kind: "delta", turnId: "turn-private", text: `media_${"b".repeat(9)}` });
    emit({ kind: "delta", turnId: "turn-private", text: "b".repeat(23) });
    const stored = JSON.stringify(store.load(threadId));
    expect(stored).not.toContain(ref);
    expect(stored).not.toContain(pixels);
    expect(stored).not.toContain(`media_${"b".repeat(32)}`);
    expect(JSON.stringify((host as unknown as { events: RuntimeEvent[] }).events)).toContain(pixels);
  } finally {
    await host.release();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Codex refuses fresh and adopted launches with missing or empty Viewer tools before queue recovery", async () => {
  for (const resume of [false, true]) for (const status of [[], [{ name: "viewer", tools: {} }]]) {
    const child = new FakeAppServer();
    child.viewerStatus = status;
    const options = { cwd: "/repo", readProtocolVersion: () => "0.162.1", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(child) };
    let host: CodexAppServerHost | null = null;
    const error = await (resume ? CodexAppServerHost.adopt("thread-149", options) : CodexAppServerHost.start(options))
      .then(value => { host = value; return null; }, reason => reason);
    try {
      expect(String(error)).toContain("Viewer MCP launch failed");
      expect(child.requests.some(request => request.method === "thread/queue/start" || request.method === "turn/start")).toBe(false);
    } finally { if (host) await (host as CodexAppServerHost).release(); }
  }
});

test("Codex rejects its failed Viewer runtime status even with a cached catalog and retains toolsError", async () => {
  const cases = [
    { name: "viewer", runtimeStatus: "failed", tools: { stage_report: {} }, toolsError: null },
    { name: "viewer", runtimeStatus: "failed", tools: {}, toolsError: "Viewer release target is missing" },
  ];
  for (const viewer of cases) {
    const child = new FakeAppServer();
    child.viewerStatus = [viewer];
    const outcome = await CodexAppServerHost.start({ cwd: "/repo", readProtocolVersion: () => "0.162.1",
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(child) }).then(
      value => ({ host: value, error: null as unknown }), reason => ({ host: null, error: reason as unknown }));
    try {
      expect(String(outcome.error)).toContain("Viewer MCP launch failed");
      expect(String(outcome.error)).toContain(viewer.toolsError ?? "failed");
      expect(child.requests.some(request => request.method === "thread/queue/start" || request.method === "turn/start")).toBe(false);
    } finally { if (outcome.host) await outcome.host.release(); }
  }
});

test("Codex admits a cached Viewer catalog while its runtime connection is starting", async () => {
  const child = new FakeAppServer();
  child.viewerStatus = [{ name: "viewer", runtimeStatus: "starting", tools: { stage_report: {} }, toolsError: null }];
  const host = await CodexAppServerHost.start({ cwd: "/repo", readProtocolVersion: () => "0.162.1",
    eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(child) });
  try {
    expect((await host.health()).status).toBe("idle");
    expect(child.requests.some(request => request.method === "thread/queue/start" || request.method === "turn/start")).toBe(false);
  } finally { await host.release(); }
});

test("Codex verifies Viewer tools from the opened thread", async () => {
  const child = new FakeAppServer();
  child.requireViewerThread = true;
  child.viewerStatus = [{ name: "viewer", tools: {} }];
  let host: CodexAppServerHost | null = null;
  const error = await CodexAppServerHost.start({ cwd: "/repo", readProtocolVersion: () => "0.162.1",
    eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(child) })
    .then(value => { host = value; return null; }, reason => reason);
  try { expect(String(error)).toContain("viewer has no tools"); }
  finally { if (host) await (host as CodexAppServerHost).release(); }
});

test.each([false, true])("skills policy reaches fresh and resumed Codex threads (omit=%s)", async (omitSkillsInstructions) => {
  for (const resumed of [false, true]) {
    const server = new FakeAppServer();
    const options = { cwd: "/repo", omitSkillsInstructions,
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) };
    const host = resumed ? await CodexAppServerHost.adopt("thread-149", options) : await CodexAppServerHost.start(options);
    try {
      const params = server.requests.find(request => request.method === (resumed ? "thread/resume" : "thread/start"))!.params as { config: Record<string, unknown> };
      expect(params.config.skills).toEqual(omitSkillsInstructions ? { include_instructions: false } : undefined);
    } finally { await host.release(); }
  }
});

for (const stdioViewer of [false, true])
test.each([false, true])(`socket resume restores the delegated skills decision (stdio=${stdioViewer}, omitted=%s)`, async (omitSkillsInstructions) => {
  const server = new FakeAppServer();
  server.mcpServers = stdioViewer ? { viewer: { command: "fixture-viewer" } } : {};
  const reconnect = spyOn(CodexSocketTransport, "reconnect").mockResolvedValue(server as unknown as CodexSocketTransport);
  let host: CodexAppServerHost | undefined;
  try {
    host = await CodexAppServerHost.adopt("thread-149", { cwd: "/repo", omitSkillsInstructions,
      socketOwner: { endpoint: "codex-unix:/fixture/rpc.sock", process: { pid: 4242, startIdentity: "fixture" } },
      readProtocolVersion: () => "0.162.1", spawnProcess: fakeSpawn(server), eventStore: new MemoryEventStore() });
    const params = server.requests.find(request => request.method === "thread/resume")!.params as Record<string, unknown>;
    const config = params.config as Record<string, unknown> | undefined;
    expect(Object.keys(params).sort()).toEqual(stdioViewer || omitSkillsInstructions ? ["config", "threadId"] : ["threadId"]);
    expect(Object.keys(config ?? {}).sort()).toEqual([
      ...(stdioViewer ? ["mcp_servers"] : []), ...(omitSkillsInstructions ? ["skills"] : []),
    ]);
    expect(config?.skills).toEqual(omitSkillsInstructions ? { include_instructions: false } : undefined);
    if (stdioViewer) expect(config?.mcp_servers).toMatchObject({ viewer: { command: "fixture-viewer" } });
  } finally { await host?.release(); reconnect.mockRestore(); }
});

test.skipIf(process.platform === "win32")("a replaced startup adapter disconnects without signalling the native Codex listener", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const child = new FakeAppServer();
  const signals: NodeJS.Signals[] = [];
  const disconnected = Promise.withResolvers<void>();
  const listener = Bun.serve({
    unix: socket,
    fetch(request, server) { return server.upgrade(request) ? undefined : new Response(null, { status: 400 }); },
    websocket: {
      open(connection) { child.stdout.on("data", chunk => { connection.send(String(chunk).trimEnd()); }); },
      message(_connection, message) { child.stdin.write(String(message) + "\n"); },
      close() { disconnected.resolve(); },
    },
  });
  fs.chmodSync(socket, 0o600);
  let host: CodexAppServerHost | undefined;
  try {
    host = await CodexAppServerHost.adopt("thread-149", {
      cwd: directory, eventStore: new MemoryEventStore(),
      socketOwner: { endpoint: `codex-unix:${socket}`, process: captureProcessIdentity(process.pid) },
      signalProcess: (_pid, signal) => { signals.push(signal); },
      shutdownGraceMs: 25,
    });
    host.setWriterFence(() => false);
    host.detachAfterStartupCustodyLoss();
    await host.release();
    await disconnected.promise;
    expect(signals).toEqual([]);
    expect(fs.statSync(socket).isSocket()).toBe(true);
  } finally {
    listener.stop(true);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("Codex drains resume notifications before awaiting Viewer discovery", async () => {
  const child = new FakeAppServer();
  child.beforeViewerStatus = () => {
    for (let frame = 0; frame < 20; frame++) child.notify("thread/status/changed", {
      threadId: "thread-149", status: { type: "idle", activeFlags: [] }, padding: "x".repeat(256 * 1024),
    });
  };
  const host = await CodexAppServerHost.adopt("thread-149", { cwd: "/repo", readProtocolVersion: () => "0.162.1",
    eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(child) });
  try {
    expect((await host.health()).status).toBe("idle");
    expect(child.requests.some(request => request.method === "turn/start" || request.method === "thread/queue/start")).toBe(false);
  } finally { await host.release(); }
});

/** Control host deadlines while metadata I/O and the request barrier keep
 * using the real event loop. Install only after the host has booted. */
function controlHostTimeouts() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  const pending = new Map<ReturnType<typeof setTimeout>, { at: number; run: () => void }>();
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay = 0) => {
    const handle = realSetTimeout(run, 120_000);
    pending.set(handle, { at: now + delay, run });
    return handle;
  }) as typeof setTimeout);
  const cancellations = spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
    pending.delete(handle as ReturnType<typeof setTimeout>);
    realClearTimeout(handle as ReturnType<typeof setTimeout>);
  });
  return {
    pendingCount: () => pending.size,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...pending].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [handle, timer] = due;
        pending.delete(handle);
        realClearTimeout(handle);
        now = timer.at;
        timer.run();
      }
      now = target;
    },
    restore() {
      timers.mockRestore();
      cancellations.mockRestore();
      for (const handle of pending.keys()) realClearTimeout(handle);
      pending.clear();
    },
  };
}

const ownedFakeProcess = {
  pidAlive: () => true,
  processIdentity: () => "4242:owned",
};

async function nextEvent(iterable: AsyncIterable<unknown>): Promise<unknown> {
  return (await iterable[Symbol.asyncIterator]().next()).value;
}

describe("CodexAppServerHost", () => {
  for (const launchedWorker of [undefined, { launcherConversationId: "conversation_launcher", agentRole: null }])
  for (const resumed of [false, true]) test(`memory hook stays in ${resumed ? "resumed" : "fresh"} ${launchedWorker ? "worker" : "seat"} launch configuration`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "memory-launch-host-"));
    const server = new FakeAppServer("memory-launch-thread");
    const captured: { args?: string[] } = {};
    const options = { cwd: home, codexHome: home, ...(launchedWorker ? { launchedWorker } : { operatorDecisionForms: true }),
      env: { ...process.env, LLV_SPAWN_CAPABILITY: "synthetic-capability" },
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, captured) };
    const host = resumed ? await CodexAppServerHost.adopt("memory-launch-thread", options) : await CodexAppServerHost.start(options);
    try {
      expect(captured.args?.some(arg => arg.startsWith("hooks.UserPromptSubmit=["))).toBe(true);
      const config = (server.requests.find(r => r.method === (resumed ? "thread/resume" : "thread/start"))!.params as { config: { hooks: { PreToolUse: Array<{ matcher: string }>; UserPromptSubmit: unknown[]; state: Record<string, unknown> } } }).config;
      expect(config.hooks.PreToolUse.map(group => group.matcher.includes("send_message_to_user_async"))).toEqual([false, Boolean(launchedWorker)]);
      expect(JSON.stringify(config.hooks.UserPromptSubmit)).toContain("memory-launch-");
      expect(Object.keys(config.hooks.state)).toEqual(expect.arrayContaining([
        "/<session-flags>/config.toml:user_prompt_submit:0:0", "/<session-flags>/config.toml:pre_tool_use:0:0", "/<session-flags>/config.toml:pre_tool_use:1:0",
      ]));
      expect(server.requests.filter(r => r.method === "hooks/list" || r.method === "config/value/write")).toEqual([]);
      expect(fs.existsSync(path.join(home, "hooks.json"))).toBe(false);
      expect(fs.existsSync(path.join(home, "config.toml"))).toBe(false);
      expect(await host.send({ id: "operator-after-hook", text: "Synthetic operator prompt", origin: { kind: "operator" } })).toMatchObject({ outcome: "turn-started" });
    } finally { await host.release(); fs.rmSync(home, { recursive: true, force: true }); }
  });
  test("structured Codex loads Telegram auth only for the granted root host", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-codex-telegram-grant-"));
    const previousState = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = path.join(directory, "state");
    try {
      const stored = saveTelegramSession("1ApWapzMBu4placeholder-not-a-real-session");
      writeTelegramConnection({ version: 1, status: "connected", credentialRef: stored.credentialRef,
        identity: null, lastHealthCheckAt: null, errorCode: null, identityIdUpgradedAt: null });
      const rootServer = new FakeAppServer("telegram-root");
      rootServer.mcpServers = {
        viewer: { command: "viewer-mcp", enabled: true },
        telegram: { url: "http://127.0.0.1:8809/mcp", enabled: true },
      };
      const rootCapture: { options?: SpawnOptionsWithoutStdio } = {};
      const root = await CodexAppServerHost.start({
        cwd: "/repo",
        mcpServers: ["viewer", "telegram"],
        env: { NODE_ENV: "test", [TELEGRAM_CONNECTOR_TOKEN_ENV]: "B".repeat(43) },
        eventStore: new MemoryEventStore(),
        spawnProcess: fakeSpawn(rootServer, rootCapture),
      });
      expect(rootCapture.options?.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]).toBe(stored.connectorToken);
      await root.release();

      const delegatedServer = new FakeAppServer("telegram-delegated");
      const delegatedCapture: { options?: SpawnOptionsWithoutStdio } = {};
      const delegated = await CodexAppServerHost.start({
        cwd: "/repo",
        mcpServers: ["viewer"],
        env: { NODE_ENV: "test", [TELEGRAM_CONNECTOR_TOKEN_ENV]: stored.connectorToken },
        eventStore: new MemoryEventStore(),
        spawnProcess: fakeSpawn(delegatedServer, delegatedCapture),
      });
      expect(delegatedCapture.options?.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]).toBeUndefined();
      await delegated.release();
    } finally {
      if (previousState === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previousState;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("fresh structured threads discover account MCP configuration and allow only Viewer", async () => {
    const server = new FakeAppServer("viewer-thread");
    server.mcpServers = {
      viewer: { command: "agent-log-viewer-mcp", enabled: true, default_tools_approval_mode: "prompt" },
      playwright: { command: "npx", enabled: true, default_tools_approval_mode: "writes" },
    };
    const captured: { args?: string[] } = {};
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server, captured),
    });

    expect(captured.args).toEqual([...DENIED_FEATURE_ARGS, ...codexProcessCleanupArgs(), ...APP_SERVER_ARGS]);
    expect(server.requests.find((request) => request.method === "thread/start")?.params).toMatchObject({
      config: {
        mcp_servers: {
          viewer: { enabled: true, default_tools_approval_mode: "approve" },
          playwright: { enabled: false, default_tools_approval_mode: "writes" },
        },
      },
    });
    await host.release();
  });

  test("applies the isolated read-only-stage permission profile to fresh and adopted threads", async () => {
    const permissionProfile = "llv-read-only-stage";
    const permissionProfileConfig = 'permissions.llv-read-only-stage={extends=":read-only",filesystem={"/scratch"="write"}}';
    for (const threadId of [null, "scratch-thread"] as const) {
      const server = new FakeAppServer(threadId ?? "scratch-thread");
      const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
      const options = {
        cwd: "/repo",
        permissionProfile,
        permissionProfileConfig,
        forwardGitHubConfig: true,
        env: { NODE_ENV: "test" as const, GH_CONFIG_DIR: "/shared/config/gh" },
        eventStore: new MemoryEventStore(),
        spawnProcess: fakeSpawn(server, captured),
      };
      const host = threadId
        ? await CodexAppServerHost.adopt(threadId, options)
        : await CodexAppServerHost.start(options);

      expect(captured.args).toEqual([
        ...DENIED_FEATURE_ARGS,
        ...codexProcessCleanupArgs(),
        "-c", `default_permissions=${JSON.stringify(permissionProfile)}`,
        "-c", permissionProfileConfig,
        ...APP_SERVER_ARGS,
      ]);
      expect(captured.options?.env?.GH_CONFIG_DIR).toBe("/shared/config/gh");
      const method = threadId ? "thread/resume" : "thread/start";
      const params = server.requests.find((request) => request.method === method)?.params as Record<string, unknown>;
      expect(params).toMatchObject({ permissions: permissionProfile });
      expect(params).not.toHaveProperty("sandbox");
      await host.release();
    }

    const readWriteServer = new FakeAppServer("read-write-thread");
    const readWriteCapture: { options?: SpawnOptionsWithoutStdio } = {};
    const readWriteHost = await CodexAppServerHost.start({
      cwd: "/repo",
      sandbox: "danger-full-access",
      env: { NODE_ENV: "test", GH_CONFIG_DIR: "/shared/config/gh" },
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(readWriteServer, readWriteCapture),
    });
    /* The agent no longer inherits XDG_CONFIG_HOME, which is where `gh` found
       its configuration, so the boundary pins it instead of forwarding it
       (#1905). A source value still wins where the caller forwards one. */
    expect(readWriteCapture.options?.env?.GH_CONFIG_DIR).toBe(path.join(os.homedir(), ".config", "gh"));
    await readWriteHost.release();
  });

  test.each([
    { sandbox: "danger-full-access", approvalPolicy: "never" },
    { sandbox: "workspace-write", approvalPolicy: "on-request" },
    { sandbox: "read-only", approvalPolicy: "untrusted" },
  ])("succession resume replays sandbox=$sandbox and approval=$approvalPolicy, including hydration fallback", async ({ sandbox, approvalPolicy }) => {
    for (const paginated of [false, true]) {
      const threadId = "launch-access-thread";
      const firstServer = new FakeAppServer(threadId);
      const options = { cwd: process.cwd(), sandbox, approvalPolicy, eventStore: new MemoryEventStore() };
      const first = await CodexAppServerHost.start({ ...options, spawnProcess: fakeSpawn(firstServer) });
      await first.release();
      const successorServer = new FakeAppServer(threadId);
      successorServer.paginatedResume = paginated;
      const successor = await CodexAppServerHost.adopt(threadId, { ...options, spawnProcess: fakeSpawn(successorServer) });
      try {
        const fresh = firstServer.requests.find(request => request.method === "thread/start")!.params as Record<string, unknown>;
        const resumed = successorServer.requests.filter(request => request.method === "thread/resume");
        expect(resumed).toHaveLength(paginated ? 2 : 1);
        for (const request of resumed) {
          expect(request.params).toMatchObject({ sandbox: fresh.sandbox, approvalPolicy: fresh.approvalPolicy });
          expect(request.params).not.toHaveProperty("permissions");
        }
      } finally {
        await successor.release();
      }
    }
  });

  test("starts a client-managed V3 WebRTC call on the hosted thread", async () => {
    const server = new FakeAppServer("voice-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    const started = await host.startRealtimeWebRtc("v=0\r\noffer");
    const persona = voiceSessionPersona("modality");
    expect(started).toMatchObject({
      sdp: "v=0\r\nanswer",
      realtimeSessionId: "realtime-1",
      persona: { variant: "modality", personaId: persona.personaId },
    });
    // SDP requires a terminal CRLF; a missing one is healed, never trimmed —
    // OpenAI rejects an unterminated offer with "unmarshal SDP: EOF".
    /* The live model is named explicitly (#664): letting the backend choose
       gave `gpt-live-1-boulder-alpha`, whose calls were cut at ~9s even on an
       account at 5% of its window. */
    expect(server.requests.find((request) => request.method === "thread/realtime/start")?.params).toEqual({
      threadId: "voice-thread",
      version: "v3",
      model: "gpt-live-1-codex",
      outputModality: "audio",
      transport: { type: "webrtc", sdp: "v=0\r\noffer\r\n" },
      clientManagedHandoffs: true,
      codexResponsesAsItems: true,
      includeStartupContext: true,
      /* THE SPOKEN MODEL'S INSTRUCTIONS (#1629). Omitting this is what left the
         operator's orchestrator speaking as Codex's stock realtime assistant,
         with no role and no idea what the thread behind it can reach. */
      "prompt": persona.prompt,
      realtimeStartInstructions: persona.startInstructions,
      realtimeEndInstructions: persona.endInstructions,
      flushTranscriptTailOnSessionEnd: true,
    });

    /* AND NOTHING IS WRITTEN TO THE THREAD. The persona used to be a
       `thread/inject_items` developer row, which reached the backing model
       permanently and the spoken model never. */
    expect(server.requests.filter((request) => request.method === "thread/inject_items")).toEqual([]);

    await host.appendRealtimeSpeech("Worker inspected package.json");
    expect(server.requests.find((request) => request.method === "thread/realtime/appendSpeech")?.params).toEqual({
      threadId: "voice-thread",
      text: "Worker inspected package.json",
    });
    await host.stopRealtime();
    expect(server.requests.find((request) => request.method === "thread/realtime/stop")?.params).toEqual({
      threadId: "voice-thread",
    });
    await host.release();
  });

  test("the canonical realtime transcript leaves the host as runtime events", async () => {
    /* #1629. Until now the app-server's own `thread/realtime/*` transcript went
       nowhere: the panel could show only what one WebRTC data channel delivered,
       so a call whose channel dropped showed nothing of what the backend had
       actually committed. These are the notifications an installed app-server
       sends, driven through the real process boundary. */
    const server = new FakeAppServer("voice-thread");
    const store = new MemoryEventStore();
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: store,
      spawnProcess: fakeSpawn(server),
    });
    await host.startRealtimeWebRtc("v=0\r\noffer");

    server.notify("thread/realtime/transcript/delta", { threadId: "voice-thread", role: "user", delta: "look at " });
    server.notify("thread/realtime/transcript/delta", { threadId: "voice-thread", role: "user", delta: "that card" });
    server.notify("thread/realtime/transcript/done", { threadId: "voice-thread", role: "user", text: "look at that card" });
    server.notify("thread/realtime/item/started", {
      threadId: "voice-thread",
      item: { id: "seg-9", realtimeSessionId: "realtime-1", type: "transcriptSegment", role: "assistant", text: "" },
    });
    server.notify("thread/realtime/item/completed", {
      threadId: "voice-thread",
      item: { id: "seg-9", realtimeSessionId: "realtime-1", type: "transcriptSegment", role: "assistant", text: "Reading it now." },
    });
    /* A notification for another thread must never enter this host's ledger. */
    server.notify("thread/realtime/transcript/done", { threadId: "other-thread", role: "user", text: "not ours" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const published = store.load("voice-thread")
      .filter((event): event is Extract<RuntimeEvent, { kind: "voice-transcript" }> => event.kind === "voice-transcript")
      .map(({ seq: _seq, ...event }) => event);
    expect(published).toEqual([
      { kind: "voice-transcript", realtimeSessionId: "realtime-1", segmentId: published[0]!.segmentId, role: "user", text: "look at ", final: false },
      { kind: "voice-transcript", realtimeSessionId: "realtime-1", segmentId: published[0]!.segmentId, role: "user", text: "look at that card", final: false },
      { kind: "voice-transcript", realtimeSessionId: "realtime-1", segmentId: published[0]!.segmentId, role: "user", text: "look at that card", final: true },
      /* The empty `item/started` publishes nothing (#1658): a segment with no
         words must not take a line ahead of the words it is for. */
      { kind: "voice-transcript", realtimeSessionId: "realtime-1", segmentId: "seg-9", role: "assistant", text: "Reading it now.", final: true },
    ]);
    /* One id for the whole spoken segment, so the browser updates one line. */
    expect(new Set(published.map((event) => event.segmentId)).size).toBe(2);
    await host.release();
  });

  test("an override edit reaches the next call, and no call writes to the thread", async () => {
    /* The persona is a session parameter now, so it is resolved per call rather
       than once per thread: an operator edit applies to the next call instead of
       waiting for a new thread, and repeated calls — including across a host
       restart — leave the canonical transcript exactly as they found it. */
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "llv-voice-session-persona-"));
    const transcriptPath = path.join(isolated, "voice-thread.jsonl");
    fs.writeFileSync(transcriptPath, "");
    const configDirectory = path.join(isolated, "config");
    const overridePath = path.join(configDirectory, "agent-log-viewer", ...VOICE_PERSONA_FILE.split("/"));
    fs.mkdirSync(path.dirname(overridePath), { recursive: true });
    fs.writeFileSync(overridePath, "First resolved call persona.\n");

    const previousConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDirectory;
    let firstHost: CodexAppServerHost | null = null;
    let resumedHost: CodexAppServerHost | null = null;
    const offers = [
      "v=0\r\no=- 101 2 IN IP4 127.0.0.1\r\na=ice-ufrag:first\r\na=ice-pwd:first-password\r\na=fingerprint:sha-256 11:22\r\n",
      "v=0\r\no=- 202 2 IN IP4 127.0.0.1\r\na=ice-ufrag:second\r\na=ice-pwd:second-password\r\na=fingerprint:sha-256 33:44\r\n",
      "v=0\r\no=- 303 2 IN IP4 127.0.0.1\r\na=ice-ufrag:third\r\na=ice-pwd:third-password\r\na=fingerprint:sha-256 55:66\r\n",
    ] as const;
    const sentPrompt = (server: FakeAppServer, occurrence: number): unknown =>
      (server.requests.filter((request) => request.method === "thread/realtime/start")[occurrence]
        ?.params as { prompt?: unknown })?.prompt;
    try {
      const firstServer = new FakeAppServer("voice-thread");
      firstServer.threadPath = transcriptPath;
      firstHost = await CodexAppServerHost.start({
        cwd: "/repo",
        eventStore: new MemoryEventStore(),
        spawnProcess: fakeSpawn(firstServer),
      });
      const first = await firstHost.startRealtimeWebRtc(offers[0], "coordinator");
      expect(sentPrompt(firstServer, 0)).toBe("First resolved call persona.");
      await firstHost.stopRealtime();

      fs.writeFileSync(overridePath, "Changed after the first call.\n");
      const second = await firstHost.startRealtimeWebRtc(offers[1], "coordinator");
      expect(sentPrompt(firstServer, 1)).toBe("Changed after the first call.");
      /* A different persona is a different identity, which is what makes the
         reported one evidence rather than decoration. */
      expect(second.persona.personaId).not.toBe(first.persona.personaId);
      await firstHost.stopRealtime();
      await firstHost.release();
      firstHost = null;

      fs.writeFileSync(overridePath, "Changed again after host restart.\n");
      const resumedServer = new FakeAppServer("voice-thread");
      resumedServer.threadPath = transcriptPath;
      resumedHost = await CodexAppServerHost.adopt("voice-thread", {
        cwd: "/repo",
        eventStore: new MemoryEventStore(),
        spawnProcess: fakeSpawn(resumedServer),
      });
      await resumedHost.startRealtimeWebRtc(offers[2], "coordinator");
      expect(sentPrompt(resumedServer, 0)).toBe("Changed again after host restart.");

      /* Three calls, two hosts, nothing appended. */
      for (const server of [firstServer, resumedServer]) {
        expect(server.requests.filter((request) => request.method === "thread/inject_items")).toEqual([]);
      }
      expect(fs.readFileSync(transcriptPath, "utf8")).toBe("");
    } finally {
      if (firstHost) await firstHost.release();
      if (resumedHost) await resumedHost.release();
      if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousConfigHome;
      fs.rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("a thread already carrying a coordinator persona row still gets the modality correction", async () => {
    /* #1615, the half that cannot be undone. A thread demoted by a call taken
       before the persona moved out of the thread keeps that developer item
       forever — the transcript is append-only. What the correction can no longer
       do is append a rebuttal beside it; it now rides on the session's own
       start instructions, which are the most recent developer instruction the
       backing model receives and are withdrawn when the call ends. */
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "llv-voice-demoted-thread-"));
    const threadId = "demoted-voice-thread";
    const transcriptPath = path.join(isolated, "demoted.jsonl");
    const priorRow = `${JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        id: `msg_voice_persona_${"a".repeat(46)}`,
        role: "developer",
        content: [{ type: "input_text", text: COORDINATOR_VOICE_PERSONA }],
      },
    })}\n`;
    fs.writeFileSync(transcriptPath, priorRow);

    const server = new FakeAppServer(threadId);
    server.threadPath = transcriptPath;
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    try {
      const started = await host.startRealtimeWebRtc("v=0\r\na=ice-ufrag:correct\r\n", "modality");
      expect(started.persona.variant).toBe("modality");

      const start = server.requests.find((request) => request.method === "thread/realtime/start")
        ?.params as { prompt?: string; realtimeStartInstructions?: string; realtimeEndInstructions?: string };
      /* The correction. A second copy of the demotion would be the defect. */
      expect(start.realtimeStartInstructions).not.toBe(COORDINATOR_VOICE_PERSONA);
      expect(start.prompt).not.toBe(COORDINATOR_VOICE_PERSONA);

      /* And the history the demotion lives in is left exactly as it was. */
      expect(server.requests.filter((request) => request.method === "thread/inject_items")).toEqual([]);
      expect(fs.readFileSync(transcriptPath, "utf8")).toBe(priorRow);
      await host.stopRealtime();
    } finally {
      await host.release();
      fs.rmSync(isolated, { recursive: true, force: true });
    }
  });

  test("seeds a resumed realtime call with the interrupted duplex tail in canonical order", async () => {
    const threadId = "voice-context-thread";
    const turnId = "turn-overlap";
    const firstUser = {
      type: "userMessage",
      id: "user-first",
      content: [{ type: "text", text: await encodeCodexStructuredUserText("Give the first status.") }],
    };
    const followUpText = `<realtime_delegation>
  <input>Repeat the previous status.</input>
  <transcript_delta>[redacted incomplete duplex delta]</transcript_delta>
</realtime_delegation>`;
    const followUp = {
      type: "userMessage",
      id: "user-follow-up",
      content: [{ type: "text", text: await encodeCodexStructuredUserText(followUpText) }],
    };
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    eventStore.append(threadId, { kind: "item", turnId, item: firstUser, phase: "completed", seq: 2 });
    eventStore.append(threadId, { kind: "delta", turnId, text: "The first status is", seq: 3 });
    eventStore.append(threadId, { kind: "delta", turnId, text: " ready.", seq: 4 });
    eventStore.append(threadId, {
      kind: "item",
      turnId,
      item: { type: "contextCompaction", id: "compaction-one" },
      phase: "completed",
      seq: 5,
    });
    eventStore.append(threadId, { kind: "item", turnId, item: followUp, phase: "completed", seq: 6 });
    eventStore.append(threadId, { kind: "turn-ended", turnId, status: "interrupted", seq: 7 });
    eventStore.append(threadId, { kind: "session-status", status: "idle", seq: 8 });
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "interrupted",
      items: [firstUser, { type: "contextCompaction", id: "compaction-one" }, followUp],
    }], { type: "idle" });
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 8,
      spawnProcess: fakeSpawn(server),
    });
    const diagnostics: unknown[][] = [];
    const originalInfo = console.info;
    console.info = (...values: unknown[]) => { diagnostics.push(values); };
    try {
      await host.startRealtimeWebRtc("v=0\r\noffer");
    } finally {
      console.info = originalInfo;
    }

    expect(server.requests.find((request) => request.method === "thread/realtime/start")?.params)
      .toMatchObject({
        initialItems: [
          { role: "assistant", text: "The first status is ready." },
          { role: "user", text: followUpText },
        ],
      });
    expect(diagnostics).toEqual([["[realtime context] selected", {
      providerStartupContext: true,
      personaVariant: "modality",
      durableTail: [
        { role: "assistant", source: "durable-delta", bytes: 26 },
        { role: "user", source: "durable-item", bytes: Buffer.byteLength(followUpText, "utf8") },
      ],
      truncated: false,
    }]]);
    expect(JSON.stringify(diagnostics)).not.toContain("The first status");
    expect(JSON.stringify(diagnostics)).not.toContain("realtime_delegation");
    await host.release();
  });

  test("leaves committed assistant context with the provider startup selector", async () => {
    const server = new FakeAppServer("voice-committed-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    server.notify("turn/started", {
      threadId: "voice-committed-thread",
      turn: { id: "turn-committed" },
    });
    server.notify("item/agentMessage/delta", {
      threadId: "voice-committed-thread",
      turnId: "turn-committed",
      delta: "Committed status.",
    });
    server.notify("item/completed", {
      threadId: "voice-committed-thread",
      turnId: "turn-committed",
      item: { type: "agentMessage", id: "assistant-committed", text: "Committed status." },
    });
    await Bun.sleep(0);

    await host.startRealtimeWebRtc("v=0\r\noffer");

    const params = server.requests.find((request) => request.method === "thread/realtime/start")?.params;
    expect(params).toMatchObject({ includeStartupContext: true });
    expect((params as { initialItems?: unknown[] }).initialItems).toBeUndefined();
    await host.release();
  });

  test("publishes a semantic voice chunk before the assistant response completes", async () => {
    const threadId = "voice-semantic-stream-thread";
    const turnId = "turn-semantic-stream";
    const eventDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-voice-semantic-stream-"));
    const eventStore = new FileRuntimeEventStore(eventDirectory);
    const server = new FakeAppServer(threadId);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });
    await host.startRealtimeWebRtc("v=0\r\noffer");
    server.notify("turn/started", {
      threadId,
      turn: { id: turnId },
    });
    server.notify("item/agentMessage/delta", {
      threadId,
      turnId,
      delta: "The first substantial part is ready and can be spoken while the remaining investigation continues, while enough related detail stays together to preserve the meaning and keep the spoken reply natural. ",
    });
    server.notify("item/agentMessage/delta", {
      threadId,
      turnId,
      delta: "This second sentence starts the next semantic batch.",
    });
    await Bun.sleep(0);

    const streamed = eventStore.load(threadId).filter((event) =>
      (event as { kind: string }).kind === "voice-chunk");
    expect(streamed).toHaveLength(1);
    expect(streamed[0]).toMatchObject({
      kind: "voice-chunk",
      turnId,
      delivery: {
        sourceTurnId: turnId,
        streamChunk: { index: 0 },
      },
    });
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
    expect(eventStore.load(threadId).some((event) => event.kind === "item")).toBeFalse();

    const terminalText = "The first substantial part is ready and can be spoken while the remaining investigation continues, while enough related detail stays together to preserve the meaning and keep the spoken reply natural. This second sentence starts the next semantic batch.";
    server.notify("item/completed", {
      threadId,
      turnId,
      item: { type: "agentMessage", id: "assistant-semantic-stream", text: terminalText },
    });
    await Bun.sleep(0);
    const completedEvents = eventStore.load(threadId);
    const finalItem = completedEvents.findLast((event) => event.kind === "item");
    const voiceResponse = finalItem && "voiceResponse" in finalItem
      ? finalItem.voiceResponse
      : undefined;
    const streamedText = completedEvents
      .filter((event) => event.kind === "voice-chunk")
      .map((event) => event.delivery.responses[0]!.text)
      .join("");
    expect(streamedText + (voiceResponse?.text ?? "")).toBe(terminalText);
    await host.release();
    fs.rmSync(eventDirectory, { recursive: true, force: true });
  });

  test("bounds unacknowledged semantic chunks instead of forwarding every delta", async () => {
    const threadId = "voice-semantic-backpressure-thread";
    const turnId = "turn-semantic-backpressure";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });
    await host.startRealtimeWebRtc("v=0\r\noffer");
    server.notify("turn/started", { threadId, turn: { id: turnId } });
    for (let index = 0; index < 10; index += 1) {
      server.notify("item/agentMessage/delta", {
        threadId,
        turnId,
        delta: `${index}: ${"One cohesive explanation remains in a single speech request to keep quota use bounded and delivery natural. ".repeat(2)}`,
      });
    }
    await Bun.sleep(0);

    expect(eventStore.load(threadId).filter((event) => event.kind === "voice-chunk")).toHaveLength(6);
    await host.release();
  });

  test("bounds the unresolved realtime tail by UTF-8 bytes and item count", async () => {
    const server = new FakeAppServer("voice-bounded-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    server.notify("turn/started", {
      threadId: "voice-bounded-thread",
      turn: { id: "turn-bounded" },
    });
    server.notify("item/agentMessage/delta", {
      threadId: "voice-bounded-thread",
      turnId: "turn-bounded",
      delta: "🙂".repeat(3_000),
    });
    for (let index = 0; index < 20; index += 1) {
      server.notify("item/completed", {
        threadId: "voice-bounded-thread",
        turnId: "turn-bounded",
        item: {
          type: "userMessage",
          id: `user-${index}`,
          content: [{
            type: "text",
            text: await encodeCodexStructuredUserText(`${"界".repeat(3_000)} follow-up-${index}`),
          }],
        },
      });
    }
    await Bun.sleep(0);
    const window = host as unknown as { events: RuntimeEvent[]; eventWindowReleased: boolean };
    window.events.length = 0;
    window.eventWindowReleased = true;
    const diagnostics: unknown[][] = [];
    const originalInfo = console.info;
    console.info = (...values: unknown[]) => { diagnostics.push(values); };
    try {
      await host.startRealtimeWebRtc("v=0\r\noffer");
    } finally {
      console.info = originalInfo;
    }

    const params = server.requests.find((request) => request.method === "thread/realtime/start")?.params;
    const items = (params as { initialItems: Array<{ role: string; text: string }> }).initialItems;
    expect(items).toHaveLength(3);
    expect(items[0]?.text).toBe("🙂".repeat(2048));
    expect(items.map((item) => item.role)).toEqual(["assistant", "user", "user"]);
    expect(items[1]?.text.endsWith("follow-up-18")).toBeTrue();
    expect(items[2]?.text.endsWith("follow-up-19")).toBeTrue();
    expect(items.every((item) => Buffer.byteLength(item.text, "utf8") <= 8 * 1024)).toBeTrue();
    expect(items.reduce((total, item) => total + Buffer.byteLength(item.text, "utf8"), 0))
      .toBeLessThanOrEqual(24 * 1024);
    expect(items.every((item) => !item.text.includes("�"))).toBeTrue();
    expect(diagnostics).toMatchObject([["[realtime context] selected", { truncated: true }]]);
    expect(JSON.stringify(diagnostics)).not.toContain("follow-up-19");
    await host.release();
  });

  test("hydrated growing response sets reach the receiver in full before durable acknowledgment", async () => {
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer("voice-hydrated-thread");
    const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
    try {
      const responseA = { responseId: "response-a", text: "First canonical response. " };
      const responseB = { responseId: "response-b", text: "Second canonical response." };
      const recovered = normalizeVoiceDeliveries([{ turnId: "turn-hydrated", responses: [responseA], ready: false }]);
      const pending = normalizeVoiceDeliveries([{ turnId: "turn-hydrated", responses: [{ ...responseA, text: "" }, { ...responseB, text: "" }], ready: true }]);
      const unresolved = projectVoiceDeliveryBodies(pending, recovered, new Set());
      expect(unresolved.complete).toBe(false);
      for (const delivery of unresolved.deliveries) await host.deliverRealtimeWorkerResponse(delivery);
      expect(server.acceptedRealtimeSpeech).toEqual([]);
      expect(eventStore.load("voice-hydrated-thread").filter(event => event.kind === "realtime-delivery-acknowledged")).toHaveLength(0);

      const current = [{ ...pending[0]!, responses: [{ ...responseA, text: "" }, responseB] }];
      const complete = projectVoiceDeliveryBodies(current, recovered, new Set());
      expect(complete.complete).toBe(true);
      await expect(host.deliverRealtimeWorkerResponse(complete.deliveries[0]!)).resolves.toEqual({ deliveryId: current[0]!.deliveryId, acknowledged: true });
      expect(server.acceptedRealtimeSpeech.join("")).toBe(responseA.text + responseB.text);
      expect(eventStore.load("voice-hydrated-thread").at(-1)).toMatchObject({ kind: "realtime-delivery-acknowledged", deliveryId: current[0]!.deliveryId });
    } finally { await host.release(); }
  });

  test("delivers a large multi-item response exactly once and deduplicates after host recovery", async () => {
    const eventStore = new MemoryEventStore();
    const firstServer = new FakeAppServer("voice-delivery-thread");
    const firstHost = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(firstServer),
    });
    const firstText = `${"🙂界".repeat(20_000)}\n`;
    const secondText = `${"🫶🏽".repeat(5_000)}done`;
    const delivery: RuntimeVoiceDelivery = {
      deliveryId: 'voice:["turn-delivery",["response-one","response-two"]]',
      turnId: "turn-delivery",
      responses: [
        { responseId: "response-one", text: firstText },
        { responseId: "response-two", text: secondText },
      ],
      ready: true,
    };

    await expect(firstHost.deliverRealtimeWorkerResponse(delivery)).resolves.toEqual({
      deliveryId: delivery.deliveryId,
      acknowledged: true,
    });
    await firstHost.deliverRealtimeWorkerResponse(delivery);
    expect(firstServer.acceptedRealtimeSpeech.join("")).toBe(firstText + secondText);
    expect(firstServer.acceptedRealtimeSpeech.every((chunk) =>
      Buffer.byteLength(chunk, "utf8") <= 8 * 1024)).toBeTrue();
    expect(eventStore.load("voice-delivery-thread").at(-1)).toMatchObject({
      kind: "realtime-delivery-acknowledged",
      deliveryId: delivery.deliveryId,
    });
    await expect(firstHost.deliverRealtimeWorkerResponse({
      ...delivery,
      responses: [
        { responseId: "response-one", text: "different content" },
        { responseId: "response-two", text: secondText },
      ],
    })).rejects.toThrow("delivery id belongs to different content");
    await firstHost.release();

    const replacementServer = new FakeAppServer("voice-delivery-thread");
    const replacementHost = await CodexAppServerHost.adopt("voice-delivery-thread", {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(replacementServer),
    });
    await replacementHost.deliverRealtimeWorkerResponse(delivery);
    expect(replacementServer.acceptedRealtimeSpeech).toEqual([]);
    await replacementHost.release();
  });

  test("resumes the exact Unicode suffix after a partial realtime send", async () => {
    const eventStore = new MemoryEventStore();
    const firstServer = new FakeAppServer("voice-partial-thread");
    firstServer.realtimeAppendErrorAt = 2;
    const firstHost = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(firstServer),
    });
    const text = `boundary:${"🙂🫶🏽界".repeat(8_000)}:end`;
    const delivery: RuntimeVoiceDelivery = {
      deliveryId: 'voice:["turn-partial",["response-partial"]]',
      turnId: "turn-partial",
      responses: [{ responseId: "response-partial", text }],
      ready: true,
    };

    await expect(firstHost.deliverRealtimeWorkerResponse(delivery))
      .rejects.toThrow("realtime channel replaced");
    const acceptedPrefix = firstServer.acceptedRealtimeSpeech.join("");
    expect(acceptedPrefix.length).toBeGreaterThan(0);
    expect(text.startsWith(acceptedPrefix)).toBeTrue();
    await firstHost.release();

    const replacementServer = new FakeAppServer("voice-partial-thread");
    const replacementHost = await CodexAppServerHost.adopt("voice-partial-thread", {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(replacementServer),
    });
    await replacementHost.deliverRealtimeWorkerResponse(delivery);
    expect(acceptedPrefix + replacementServer.acceptedRealtimeSpeech.join("")).toBe(text);
    await replacementHost.release();
  });

  test("the operator's override is the text that reaches the call's spoken model", async () => {
    /* The call path has to resolve the persona the way production does, not
       just inject some persona. With no override file on disk the resolver and
       the built-in default are the same string, so a call that injected the
       default would satisfy any assertion written against the resolver. An
       isolated config dir holding a known override splits the two apart: this
       expected text exists nowhere in the source, so only a call that actually
       read the override can produce it. */
    const configDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-voice-persona-config-"));
    const overridePath = path.join(configDirectory, "agent-log-viewer", ...VOICE_PERSONA_FILE.split("/"));
    const override = "Isolated override persona for this call.";
    fs.mkdirSync(path.dirname(overridePath), { recursive: true });
    /* Written with surrounding whitespace, because the resolver trims and the
       injected item must carry the trimmed text. */
    fs.writeFileSync(overridePath, `  ${override}\n`);
    expect(override).not.toBe(COORDINATOR_VOICE_PERSONA);

    const previousConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDirectory;
    try {
      const server = new FakeAppServer("voice-thread");
      const host = await CodexAppServerHost.start({
        cwd: "/repo",
        eventStore: new MemoryEventStore(),
        spawnProcess: fakeSpawn(server),
      });
      /* The override file is the coordinator variant's, so this is a coordinator
         call — see `spokenVoicePersona`, where the modality variant deliberately
         keeps the built-in text. */
      await host.startRealtimeWebRtc("v=0\r\noffer", "coordinator");

      const start = server.requests.find((request) => request.method === "thread/realtime/start");
      expect((start?.params as { prompt?: string })?.prompt).toBe(override);
      await host.release();
    } finally {
      if (previousConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = previousConfigHome;
      fs.rmSync(configDirectory, { recursive: true, force: true });
    }
  });

  test("a browser offer with its terminal CRLF is forwarded byte-for-byte", async () => {
    const server = new FakeAppServer("voice-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    await host.startRealtimeWebRtc("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n");
    const start = server.requests.find((request) => request.method === "thread/realtime/start");
    expect((start?.params as { transport?: { sdp?: string } })?.transport?.sdp)
      .toBe("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n");
    await host.release();
  });

  test("the V3 realtime session inherits the hosted thread's MCP configuration", async () => {
    const server = new FakeAppServer("voice-mcp-thread");
    server.mcpServers = {
      viewer: { command: "agent-log-viewer-mcp", enabled: true, default_tools_approval_mode: "prompt" },
      "agent-browser": { command: "browser-mcp", enabled: true, default_tools_approval_mode: "writes" },
      "telegram-readonly": { command: "telegram-mcp", enabled: true, default_tools_approval_mode: "prompt" },
    };
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      mcpServers: ["viewer", "agent-browser"],
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    /* The hosted thread is the only place the MCP table lives: thread/start
       enables the granted servers and restates realtime_conversation. The grant
       bound ships empty of connectors, so Viewer is the whole surface (#739). */
    expect(server.requests.find((request) => request.method === "thread/start")?.params).toMatchObject({
      config: {
        mcp_servers: {
          viewer: { enabled: true, default_tools_approval_mode: "approve" },
          "agent-browser": { enabled: false, default_tools_approval_mode: "writes" },
          "telegram-readonly": { enabled: false },
        },
        features: { realtime_conversation: true },
      },
    });

    await host.startRealtimeWebRtc("v=0\r\noffer");
    const realtimeStart = server.requests.find((request) => request.method === "thread/realtime/start");
    const params = realtimeStart?.params as Record<string, unknown>;
    /* App-server contract (codex-cli 0.154.0, bundled app-server 0.153.4):
       thread/realtime/start carries the session's own instructions and nothing
       about tools — no MCP table, config, or tool list rides the call, so the
       backing model can only inherit the thread's servers above, and the spoken
       model holds no tool of its own at all. */
    expect(params.threadId).toBe("voice-mcp-thread");
    expect(Object.keys(params).sort()).toEqual([
      "clientManagedHandoffs",
      "codexResponsesAsItems",
      "flushTranscriptTailOnSessionEnd",
      "includeStartupContext",
      "model",
      "outputModality",
      "prompt",
      "realtimeEndInstructions",
      "realtimeStartInstructions",
      "threadId",
      "transport",
      "version",
    ]);
    expect(server.requests.filter((request) => request.method === "thread/start")).toHaveLength(1);
    await host.release();
  });

  test("surfaces the app-server realtime admission error", async () => {
    const server = new FakeAppServer("voice-error-thread");
    server.realtimeStartError = "AVAS route unavailable";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    await expect(host.startRealtimeWebRtc("v=0\r\noffer")).rejects.toThrow("AVAS route unavailable");
    await host.release();
  });

  test("fresh structured threads enable only granted servers and disable the rest", async () => {
    const server = new FakeAppServer("custom-mcp-thread");
    server.mcpServers = {
      viewer: { command: "agent-log-viewer-mcp", enabled: true, default_tools_approval_mode: "prompt" },
      "agent-browser": { command: "browser-mcp", enabled: true, default_tools_approval_mode: "writes" },
      "telegram-readonly": { command: "telegram-mcp", enabled: true, default_tools_approval_mode: "prompt" },
    };
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      mcpServers: ["agent-browser"],
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(server.requests.find((request) => request.method === "thread/start")?.params).toMatchObject({
      config: {
        mcp_servers: {
          viewer: { enabled: true, default_tools_approval_mode: "approve" },
          "agent-browser": { enabled: false, default_tools_approval_mode: "writes" },
          "telegram-readonly": { enabled: false, default_tools_approval_mode: "prompt" },
        },
      },
    });
    await host.release();
  });

  test("round-trips image blocks through turn start and image-only steering", async () => {
    const server = new FakeAppServer("image-thread");
    server.modelList = [
      { id: "gpt-5.6-sol", isDefault: true, inputModalities: ["text", "image"] },
      { id: "gpt-5.3-codex-spark", isDefault: false, inputModalities: ["text"] },
    ];
    const resolved: StructuredImageRef[] = [];
    const first = {
      sha256: "1".repeat(64),
      mime: "image/png" as const,
      bytes: 67,
    };
    const second = {
      sha256: "2".repeat(64),
      mime: "image/webp" as const,
      bytes: 44,
    };
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      model: "gpt-5.6-sol",
      eventStore: new MemoryEventStore(),
      resolveImagePath: (ref) => {
        resolved.push(ref);
        return `/runtime-images/${ref.sha256}`;
      },
      spawnProcess: fakeSpawn(server),
    });

    expect((await host.health()).activeFlags).toContain(STRUCTURED_IMAGE_CAPABILITY);
    const firstContent = structuredContent("inspect", [first]);
    expect(await host.send({ id: "image-start", ...firstContent, selectedContext: COMPACT_SELECTED, origin: { kind: "operator" } })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    expect(server.requests.find((request) => request.method === "turn/start")?.params).toMatchObject({
      input: [
        { type: "localImage", path: `/runtime-images/${first.sha256}` },
        { type: "text", text: await encodeCodexStructuredUserText("inspect", firstContent.contentDigest, COMPACT_SELECTED, { kind: "operator" }, deliveryDedup("image-start")) },
      ],
      clientUserMessageId: "image-start",
    });

    const secondContent = structuredContent("", [second]);
    expect(await host.send({ id: "image-steer", expectedTurnId: "turn-1", ...secondContent, selectedContext: COMPACT_SELECTED, origin: { kind: "operator" } })).toEqual({
      outcome: "steered",
      turnId: "turn-1",
    });
    expect(server.requests.find((request) => request.method === "turn/steer")?.params).toMatchObject({
      expectedTurnId: "turn-1",
      input: [
        { type: "localImage", path: `/runtime-images/${second.sha256}` },
        { type: "text", text: await encodeCodexStructuredUserText("", secondContent.contentDigest, COMPACT_SELECTED, { kind: "operator" }, deliveryDedup("image-steer")) },
      ],
      clientUserMessageId: "image-steer",
    });
    expect(resolved).toEqual([first, second]);
    for (const method of ["turn/start", "turn/steer"]) {
      const params = server.requests.find((request) => request.method === method)!.params as { input: Array<{ type: string; text?: string }> };
      const wire = params.input.find((part) => part.type === "text")!.text!;
      expect(wire.split("\n")[0]!.length).toBeLessThanOrEqual(96);
      expect(decodeCodexStructuredUserText(wire).metadataRef).toBeDefined();
    }
    await host.release();
  });

  test("an image echo past the old line bound no longer kills the host, and reaches storage bounded", async () => {
    const server = new FakeAppServer("oversized-thread");
    server.modelList = [{ id: "gpt-5.6-sol", isDefault: true, inputModalities: ["text", "image"] }];
    const store = new MemoryEventStore();
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      model: "gpt-5.6-sol",
      eventStore: store,
      resolveImagePath: (ref) => `/runtime-images/${ref.sha256}`,
      spawnProcess: fakeSpawn(server),
    });

    const body = Buffer.alloc(18 * 1024 * 1024, 9).toString("base64");
    expect(body.length).toBeGreaterThan(16 * 1024 * 1024);
    server.notify("item/completed", {
      threadId: "oversized-thread",
      turnId: "turn-1",
      item: {
        type: "userMessage",
        clientId: "oversized-image",
        content: [
          { type: "input_image", image_url: `data:image/png;base64,${body}` },
          { type: "text", text: "look at this" },
        ],
      },
    });
    await Bun.sleep(50);

    expect((await host.health()).status).not.toBe("dead");
    const items = store.load("oversized-thread").filter((event) => event.kind === "item");
    expect(items).not.toHaveLength(0);
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain(body.slice(0, 256));
    expect(serialized.length).toBeLessThan(64 * 1024);
    expect(serialized).toContain("localImage");
    await host.release();
  });

  test("keeps image affordance disabled for a text-only selected model", async () => {
    const server = new FakeAppServer("spark-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      model: "gpt-5.3-codex-spark",
      eventStore: new MemoryEventStore(),
      resolveImagePath: () => { throw new Error("image path must stay unresolved"); },
      spawnProcess: fakeSpawn(server),
    });
    expect((await host.health()).activeFlags).not.toContain(STRUCTURED_IMAGE_CAPABILITY);
    await expect(host.send({
      id: "spark-image",
      content: { text: "inspect", images: [{ sha256: "3".repeat(64), mime: "image/png", bytes: 67 }] },
    })).rejects.toThrow("does not advertise image input");
    expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer")).toBeFalse();
    await host.release();
  });

  test("a transient capability probe fault stays fail-closed and recovers on the next image send", async () => {
    const server = new FakeAppServer("probe-thread");
    server.modelList = [{ id: "gpt-5.6-sol", isDefault: true, inputModalities: ["text", "image"] }];
    /* Startup probe and the first on-demand retry both fault. */
    server.modelListFailuresRemaining = 2;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      model: "gpt-5.6-sol",
      eventStore: new MemoryEventStore(),
      resolveImagePath: (ref) => `/runtime-images/${ref.sha256}`,
      spawnProcess: fakeSpawn(server),
    });
    const imageEntry = (id: string) => ({
      id,
      content: { text: "inspect", images: [{ sha256: "4".repeat(64), mime: "image/png" as const, bytes: 67 }] },
    });

    /* Probe-unavailable: fail closed with a retryable reason, never the
       model-incompatible verdict, and never actuate the turn. */
    expect((await host.health()).activeFlags).not.toContain(STRUCTURED_IMAGE_CAPABILITY);
    await expect(host.send(imageEntry("probe-image-one"))).rejects.toThrow("temporarily unavailable");
    expect(server.requests.some((request) => request.method === "turn/start")).toBeFalse();

    /* The probe recovers: the next image send re-discovers capability inside
       the same host lifetime and delivers. */
    expect(await host.send(imageEntry("probe-image-two"))).toEqual({ outcome: "turn-started", turnId: "turn-1" });
    expect((await host.health()).activeFlags).toContain(STRUCTURED_IMAGE_CAPABILITY);

    /* A genuine text-only verdict still rejects with the model reason. */
    await host.release();
    const textOnlyServer = new FakeAppServer("probe-verdict-thread");
    textOnlyServer.modelListFailuresRemaining = 1;
    const textOnlyHost = await CodexAppServerHost.start({
      cwd: "/repo",
      model: "gpt-5.3-codex-spark",
      eventStore: new MemoryEventStore(),
      resolveImagePath: () => { throw new Error("image path must stay unresolved"); },
      spawnProcess: fakeSpawn(textOnlyServer),
    });
    await expect(textOnlyHost.send(imageEntry("probe-image-three"))).rejects.toThrow("does not advertise image input");
    await textOnlyHost.release();
  });

  test.each([false, true])("Codex launches carry publication settings through the child allowlist (keyed filters: %s)", async (keyedFilters) => {
    const captured: { options?: SpawnOptionsWithoutStdio } = {};
    const email = ["no-reply", "build.example.invalid"].join("@");
    const prioritySource = JSON.stringify({ database: path.join(metadataState, "tasks.sqlite"), taskIds: ["stage-task"] });
    const root = fs.mkdtempSync(path.join(metadataState, "shell-policy-"));
    const physicalRoot = fs.realpathSync(root);
    const cacheRoot = path.join(metadataState, "shell-cache");
    const caches = {
      BUN_INSTALL_CACHE_DIR: path.join(cacheRoot, ".bun", "install", "cache"),
      UV_CACHE_DIR: process.platform === "win32" ? path.join(cacheRoot, "uv", "cache") : path.join(cacheRoot, "uv"),
      PIP_CACHE_DIR: path.join(cacheRoot, "custom-pip"),
      GOMODCACHE: path.join(cacheRoot, "go", "pkg", "mod"),
      GOCACHE: process.platform === "darwin" ? path.join(cacheRoot, "Library", "Caches", "go-build") : path.join(cacheRoot, "go-build"),
      GOTOOLCHAIN: "auto",
    };
    const { dev, ino } = fs.statSync(physicalRoot);
    const gate = { [GATE_CHECK_LAUNCH_ROOT_ENV]: root, [GATE_CHECK_ROOT_ENV]: physicalRoot, [GATE_CHECK_ROOT_IDENTITY_ENV]: `${dev}:${ino}` };
    const server = new FakeAppServer();
    server.shellPolicy = {
      inherit: "core", set: { GIT_AUTHOR_EMAIL: "unsafe", GIT_COMMITTER_EMAIL: "unsafe", OTHER: "kept" },
      ...(keyedFilters ? { filters: { PATH: "include", HOME: "include", "PRIVATE_*": "exclude" } } : { include_only: ["PATH", "HOME"] }),
    };
    const host = await CodexAppServerHost.start({
      cwd: "/repo", env: { NODE_ENV: "test", LLV_PUBLICATION_NAME: "Build Agent", LLV_PUBLICATION_EMAIL: email,
        HOME: cacheRoot, XDG_CACHE_HOME: cacheRoot, LOCALAPPDATA: cacheRoot, PIP_CACHE_DIR: caches.PIP_CACHE_DIR,
        LLV_GATE_CPU_PRIORITY_SOURCE: prioritySource, TMPDIR: root, PRIVATE_SETTING: "excluded",
        [GATE_CHECK_LAUNCH_ROOT_ENV]: "unverified", [GATE_CHECK_ROOT_ENV]: "unverified", [GATE_CHECK_ROOT_IDENTITY_ENV]: "unverified" },
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, captured),
    });
    try {
      expect(captured.options?.env).toMatchObject({
        GIT_AUTHOR_NAME: "Build Agent", GIT_COMMITTER_NAME: "Build Agent",
        GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email,
        LLV_GATE_CPU_PRIORITY_SOURCE: prioritySource,
        ...caches,
        ...gate,
      });
      const git = agentPublicationIdentityEnv({ NODE_ENV: "test", HOME: cacheRoot, LLV_PUBLICATION_NAME: "Build Agent", LLV_PUBLICATION_EMAIL: email });
      const set = { ...git, ...caches, LLV_GATE_CPU_PRIORITY_SOURCE: prioritySource, TMPDIR: root, ...gate };
      const params = server.requests.find((request) => request.method === "thread/start")?.params as { config: Record<string, unknown> };
      expect(params.config.shell_environment_policy).toEqual({ set, ...(keyedFilters
        ? { filters: Object.fromEntries(Object.keys(set).map((key) => [key, "include"])) }
        : { include_only: ["PATH", "HOME", ...Object.keys(set)] }) });
    } finally { await host.release(); }
  });

  test("the recorder validates the host's complete initial TMPDIR alias binding", async () => {
    const root = path.join(metadataState, "gate-launch"), foreign = path.join(metadataState, "foreign-launch");
    const alias = path.join(metadataState, "launch-tmp");
    fs.mkdirSync(root); fs.mkdirSync(foreign); fs.symlinkSync(root, alias, "dir");
    const captured: { options?: SpawnOptionsWithoutStdio } = {};
    const host = await CodexAppServerHost.start({
      cwd: "/repo", env: { NODE_ENV: "test", TMPDIR: alias },
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(new FakeAppServer(), captured),
    });
    try {
      const env = captured.options!.env!;
      const log = path.join(root, "check.log");
      expect(env[GATE_CHECK_LAUNCH_ROOT_ENV]).toBe(alias);
      expect(env[GATE_CHECK_ROOT_ENV]).toBe(fs.realpathSync(root));
      expect(recorderGatePaths(log, root, env).root).toBe(fs.realpathSync(root));
      fs.unlinkSync(alias); fs.symlinkSync(foreign, alias, "dir");
      expect(() => recorderGatePaths(log, root, env)).toThrow("gate launch root identity changed");
    } finally { await host.release(); }
  });

  test("fans out replay, fences steering, answers attention, and persists host columns", async () => {
    const server = new FakeAppServer();
    const captured: { options?: SpawnOptionsWithoutStdio } = {};
    const blockedCredential = ["must", "stay", "private"].join("-");
    const codexHome = path.join(metadataState, "codex-home");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      codexHome,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        [["OPENAI", "API", "KEY"].join("_")]: blockedCredential,
        [["LLV", "TOKEN"].join("_")]: blockedCredential,
        [["ANTHROPIC", "AUTH", "TOKEN"].join("_")]: blockedCredential,
        [["AWS", "SESSION", "TOKEN"].join("_")]: blockedCredential,
        [["PRIVATE", "SERVICE", "API", "KEY"].join("_")]: blockedCredential,
      },
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server, captured),
    });
    /* The allowlisted env, plus the provenance stamp the resources rail needs
       to tell this host from any other process wearing the same argv (#1199),
       plus the agent's own config and state root (#1905): the commands it runs
       resolve those, never the operator's, and `gh` is pinned to the
       operator's configuration because it used to read XDG_CONFIG_HOME. */
    const sandboxConfig = path.join(os.tmpdir(), "llv-spawn-sandbox", "codex-home", "config");
    const temporaryRootStat = fs.statSync(fs.realpathSync(os.tmpdir()));
    expect(captured.options?.env).toEqual({
      NODE_ENV: "test",
      PATH: process.env.PATH,
      CODEX_HOME: codexHome,
      ...agentPublicationIdentityEnv({}),
      GIT_AUTHOR_NAME: "Delegatus",
      GIT_AUTHOR_EMAIL: ["noreply", "delegatus.invalid"].join("@"),
      GIT_COMMITTER_NAME: "Delegatus",
      GIT_COMMITTER_EMAIL: ["noreply", "delegatus.invalid"].join("@"),
      XDG_CONFIG_HOME: sandboxConfig,
      LLV_STATE_DIR: path.join(sandboxConfig, "agent-log-viewer", "state"),
      GH_CONFIG_DIR: path.join(os.homedir(), ".config", "gh"),
      ...packageCacheDefaults({ NODE_ENV: "test" }),
      [GATE_CHECK_ROOT_ENV]: fs.realpathSync(os.tmpdir()),
      [GATE_CHECK_LAUNCH_ROOT_ENV]: os.tmpdir(),
      [GATE_CHECK_ROOT_IDENTITY_ENV]: `${temporaryRootStat.dev}:${temporaryRootStat.ino}`,
      [STRUCTURED_HOST_STAMP_ENV]: structuredHostStamp(),
    });
    expect(host.identity).toEqual({ threadId: "thread-149", path: "/sessions/thread-149.jsonl" });

    const first = host.attach(0);
    const second = host.attach(0);
    expect(await nextEvent(first)).toEqual({ kind: "session-status", status: "idle", seq: 1 });
    expect(await nextEvent(second)).toEqual({ kind: "session-status", status: "idle", seq: 1 });

    const started = await host.send({ id: "delivery-one", text: "begin" });
    expect(started).toEqual({ outcome: "turn-started", turnId: "turn-1" });
    expect(await host.send({ id: "stale", text: "wrong", expectedTurnId: "turn-old" })).toEqual({ outcome: "rejected", reason: "stale-turn" });
    expect(await host.send({ id: "delivery-two", text: "steer", expectedTurnId: "turn-1" })).toEqual({ outcome: "steered", turnId: "turn-1" });
    const steer = server.requests.find((request) => request.method === "turn/steer")!;
    expect(steer.params).toMatchObject({
      expectedTurnId: "turn-1",
      clientUserMessageId: "delivery-two",
      input: [{ type: "text", text: await encodeCodexStructuredUserText("steer", undefined, null, null, deliveryDedup("delivery-two")) }],
    });

    server.request("approval-1", "item/commandExecution/requestApproval", { command: "touch allowed" });
    await Bun.sleep(0);
    const attention = (await host.health()).pendingAttention[0]!;
    expect(attention).toStartWith("item/commandExecution/requestApproval:approval-1:");
    await host.answer(attention, { decision: "accept" });
    expect(server.requests.at(-1)).toMatchObject({ id: "approval-1", result: { decision: "accept" } });
    server.request("approval-2", "item/commandExecution/requestApproval", { command: "echo resolved" });
    await Bun.sleep(0);
    const resolvedStream = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    server.notify("serverRequest/resolved", { threadId: "thread-149", requestId: "approval-2" });
    expect((await resolvedStream.next()).value).toMatchObject({
      kind: "attention-resolved",
      id: expect.stringContaining("item/commandExecution/requestApproval:approval-2:"),
      resolution: "server-resolved",
    });
    expect((await host.health()).pendingAttention).toEqual([]);

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-registry-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const key = { engine: "codex" as const, sessionId: host.identity.threadId };
    registry.upsert({
      key,
      artifactPath: host.identity.path!,
      cwd: "/repo",
      accountId: null,
      status: "live",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:pending",
        process: null,
        eventCursor: 0,
        protocolVersion: null,
        writerClaimEpoch: 7,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 7,
      claimOwner: "viewer",
      pendingAction: null,
    });
    await persistCodexHost(registry, key, host, "viewer", 7);
    expect(registry.snapshot().entries["codex:thread-149"]?.structuredHost).toMatchObject({
      kind: "codex-app-server",
      endpoint: "stdio:4242",
      eventCursor: 9, // Includes the durable answer-dispatch receipt.
      protocolVersion: "0.162.1",
      writerClaimEpoch: 7,
      activeTurnRef: "turn-1",
      pendingAttention: [],
    });
    await host.release();
  });

  test("a per-turn effort snapshot on the queue entry outranks the host default on turn/start (issue #390)", async () => {
    const overrideServer = new FakeAppServer("per-turn-effort");
    const overrideHost = await CodexAppServerHost.start({
      cwd: "/repo", effort: "medium", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(overrideServer),
    });
    await overrideHost.send({ id: "with-override", text: "run hot", runtime: { effort: "xhigh", fast: true } });
    expect(overrideServer.requests.find((request) => request.method === "turn/start")?.params).toMatchObject({ effort: "xhigh" });
    await overrideHost.release();

    // Invalid explicit selections fail before the native write.
    const invalidServer = new FakeAppServer("per-turn-invalid");
    const invalidHost = await CodexAppServerHost.start({
      cwd: "/repo", effort: "medium", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(invalidServer),
    });
    await expect(invalidHost.send({ id: "with-blemish", text: "stay safe", runtime: { effort: "warp9" } })).rejects.toThrow("effort is invalid");
    expect(invalidServer.requests.some((request) => request.method === "turn/start")).toBeFalse();
    await invalidHost.release();
  });

  test("resumes the same engine thread after a host-process replacement", async () => {
    const eventStore = new MemoryEventStore();
    const firstServer = new FakeAppServer("durable-thread");
    const first = await CodexAppServerHost.start({ cwd: "/repo", effort: "xhigh", eventStore, spawnProcess: fakeSpawn(firstServer) });
    await first.send({ id: "before-restart", text: "remember" });
    expect(firstServer.requests.find((request) => request.method === "turn/start")?.params).toMatchObject({ effort: "xhigh" });
    await first.release();
    const replacementServer = new FakeAppServer("durable-thread");
    const replacement = await CodexAppServerHost.adopt("durable-thread", {
      cwd: "/repo",
      effort: "xhigh",
      eventStore,
      initialEventCursor: 3,
      spawnProcess: fakeSpawn(replacementServer),
    });
    expect(replacement.identity.threadId).toBe("durable-thread");
    expect(replacementServer.requests.some((request) => request.method === "thread/resume")).toBeTrue();
    const replay = replacement.attach(1)[Symbol.asyncIterator]();
    expect((await replay.next()).value).toEqual({ kind: "turn-started", turnId: "turn-1", seq: 2, accountingAt: expect.any(String) });
    expect((await replay.next()).value).toMatchObject({ kind: "item", phase: "completed", seq: 3 });
    expect((await replay.next()).value).toEqual({ kind: "session-status", status: "unhosted", seq: 4 });
    expect((await replay.next()).value).toEqual({ kind: "session-status", status: "idle", seq: 5 });
    await replacement.send({ id: "after-restart", text: "recall" });
    expect(replacementServer.requests.find((request) => request.method === "turn/start")?.params).toMatchObject({ effort: "xhigh" });
    await replacement.release();
  });

  test("accepts a legal resume response above the legacy frame guard", async () => {
    const threadId = "long-durable-thread";
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "session-status", status: "idle", seq: 1 });
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: "historical-turn",
      status: "completed",
      items: [{ type: "agentMessage", text: "x".repeat(5 * 1024 * 1024) }],
    }]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 1,
      spawnProcess: fakeSpawn(server),
    });

    expect(server.requests.find((request) => request.method === "thread/resume")?.params)
      .toMatchObject({ threadId });
    expect(await host.health()).toMatchObject({ status: "idle", eventCursor: 5 });
    await host.release();
  });

  /* An mcpToolCall replay item shaped like the production frame: one turn of
     Viewer tool calls whose result text dominates the envelope's byte count. */
  const fatReplayTurn = (turnId: string, itemPrefix: string, count: number, text: string) => ({
    id: turnId,
    status: "completed",
    items: Array.from({ length: count }, (_, index) => ({
      id: `${itemPrefix}-${index}`,
      type: "mcpToolCall",
      status: "completed",
      result: { Ok: { content: [{ type: "text", text }] } },
    })),
  });

  test("recovery survives an oversized thread/resume replay envelope with a bounded ledger", async () => {
    const threadId = "oversized-resume-thread";
    const fatText = "x".repeat(1024 * 1024);
    const server = new FakeAppServer(threadId, threadId, false, [fatReplayTurn("fat-turn", "fat-call", 26, fatText)]);
    const eventStore = new MemoryEventStore();
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });

    expect((await host.health()).status).not.toBe("dead");
    const items = eventStore.load(threadId).filter((event) => event.kind === "item");
    expect(items).toHaveLength(26);
    const serialized = JSON.stringify(items);
    expect(serialized).toContain("truncated");
    expect(serialized.length).toBeLessThan(2 * 1024 * 1024);
    expect(await host.send({ id: "post-recovery", text: "ping" })).toMatchObject({ outcome: "turn-started" });
    await host.release();
  });

  test("the oversized replay envelope survives arriving in stream chunks", async () => {
    const threadId = "chunked-resume-thread";
    const fatText = "x".repeat(1024 * 1024);
    const server = new FakeAppServer(threadId, threadId, false, [fatReplayTurn("chunk-turn", "chunk-call", 26, fatText)]);
    server.responseChunkBytes = 64 * 1024;
    const eventStore = new MemoryEventStore();
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });

    expect((await host.health()).status).not.toBe("dead");
    expect(eventStore.load(threadId).filter((event) => event.kind === "item")).toHaveLength(26);
    await host.release();
  });

  /* Production 2026-08-04: a 49 MB thread/resume envelope over a Cyrillic-heavy
     thread stayed above the frame guard even with every string capped, so the
     resume — and with it every account switch for the conversation — failed
     with "oversized JSONL frame". The finished frame now shrinks its string
     caps until it fits instead. */
  test("a replay envelope still oversized after string reduction shrinks instead of failing the resume", async () => {
    const threadId = "shrink-resume-thread";
    /* Every text part sits exactly at the string cap, so the first reduction
       pass keeps all ~25 MB and only the shrink passes can fit the frame. */
    const content = Array.from({ length: 1550 }, () => ({ type: "text", text: "z".repeat(16 * 1024) }));
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: "shrink-turn",
      status: "completed",
      items: [{
        id: "shrink-call-0",
        type: "mcpToolCall",
        status: "completed",
        result: { Ok: { content } },
      }],
    }]);
    const eventStore = new MemoryEventStore();
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });

    expect((await host.health()).status).not.toBe("dead");
    const items = eventStore.load(threadId).filter((event) => event.kind === "item");
    expect(items).toHaveLength(1);
    expect(JSON.stringify(items)).toContain("truncated");
    expect(await host.send({ id: "post-shrink", text: "ping" })).toMatchObject({ outcome: "turn-started" });
    await host.release();
  });

  test("inline image history in the replay envelope reaches the ledger only as a bounded reference", async () => {
    const threadId = "image-replay-thread";
    const body = Buffer.alloc(1024 * 1024, 5).toString("base64");
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: "image-turn",
      status: "completed",
      items: [{
        id: "image-echo",
        type: "userMessage",
        clientId: "image-echo",
        content: [
          { type: "input_image", image_url: `data:image/png;base64,${body}` },
          { type: "text", text: "replayed screenshot" },
        ],
      }],
    }]);
    const eventStore = new MemoryEventStore();
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      resolveImagePath: (ref) => `/runtime-images/${ref.sha256}`,
      spawnProcess: fakeSpawn(server),
    });

    expect((await host.health()).status).not.toBe("dead");
    const serialized = JSON.stringify(eventStore.load(threadId).filter((event) => event.kind === "item"));
    expect(serialized).toContain("localImage");
    expect(serialized).not.toContain(body.slice(0, 256));
    expect(serialized.length).toBeLessThan(64 * 1024);
    await host.release();
  });

  test("a queued send settles exactly once across an oversized thread/read confirmation replay", async () => {
    const threadId = "oversized-read-thread";
    const fatText = "y".repeat(1024 * 1024);
    const server = new FakeAppServer(threadId, threadId);
    const fatTurn = fatReplayTurn("persisted-turn", "read-call", 26, fatText);
    server.readTurns = [{
      ...fatTurn,
      items: [
        ...fatTurn.items,
        { type: "userMessage", clientId: "operation-recovered", content: [{ type: "text", text: "hello" }] },
      ],
    }];
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-recovered", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "persisted-turn",
    });
    expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer")).toBeFalse();
    expect((await host.health()).status).not.toBe("dead");
    await host.release();
  });

  test("delivery confirmation survives a paginated thread that refuses hydration (#1332)", async () => {
    const threadId = "paginated-confirmation-thread";
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-paginated-confirm-"));
    const rollout = path.join(directory, `${threadId}.jsonl`);
    fs.writeFileSync(rollout, `${JSON.stringify({
      timestamp: "t1",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "persisted-turn",
        item: { type: "UserMessage", id: "item-1", client_id: "operation-paginated-confirm", content: [{ type: "text", text: "hello" }] },
      },
    })}\n${JSON.stringify({
      timestamp: "t2",
      type: "event_msg",
      payload: { type: "turn_completed", turn_id: "persisted-turn" },
    })}\n`);
    const server = new FakeAppServer(threadId, threadId);
    server.threadPath = rollout;
    server.hydratedReadError = "list_turns is not supported yet";
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-paginated-confirm", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "persisted-turn",
    });
    expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer")).toBeFalse();
    expect(server.requests.filter((request) => request.method === "thread/turns/list")).toHaveLength(1);
    expect((await host.health()).status).not.toBe("dead");
    await host.release();
  });

  test("an oversized frame that is not the awaited replay envelope still fails closed", async () => {
    const server = new FakeAppServer("oversized-notification-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
      signalProcess: (_pid, signal) => {
        if (signal === "SIGKILL") queueMicrotask(() => server.emit("close", 0, signal));
      },
    });

    server.notify("item/completed", {
      threadId: "oversized-notification-thread",
      turnId: "turn-9",
      item: { type: "agentMessage", text: "z".repeat(26 * 1024 * 1024) },
    });
    await Bun.sleep(20);
    expect(await host.health()).toMatchObject({ status: "dead" });
  });

  test("an oversized response to a pending non-replay request still fails closed", async () => {
    const server = new FakeAppServer("oversized-turn-start-thread");
    server.oversizedTurnStartResult = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
      signalProcess: (_pid, signal) => {
        if (signal === "SIGKILL") queueMicrotask(() => server.emit("close", 0, signal));
      },
    });

    await expect(host.send({ id: "oversized-turn-start", text: "hi" })).rejects.toThrow();
    expect(await host.health()).toMatchObject({ status: "dead" });
  });

  test("an oversized response that no replay read is awaiting still fails closed", async () => {
    const server = new FakeAppServer("oversized-response-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
      signalProcess: (_pid, signal) => {
        if (signal === "SIGKILL") queueMicrotask(() => server.emit("close", 0, signal));
      },
    });

    server.stdout.write(`{"id":777,"result":{"blob":"${"w".repeat(26 * 1024 * 1024)}"}}\n`);
    await Bun.sleep(20);
    expect(await host.health()).toMatchObject({ status: "dead" });
  });

  test("managed-home adoption discovers Viewer and resumes with every unrelated MCP server disabled", async () => {
    const server = new FakeAppServer("managed-thread");
    server.mcpServers = {
      viewer: { command: "agent-log-viewer-mcp", enabled: true, default_tools_approval_mode: "prompt" },
      playwright: { command: "npx", enabled: true },
      "telegram-readonly": { command: "uv", enabled: true },
    };
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const codexHome = path.join(metadataState, "managed-codex-home");
    const host = await CodexAppServerHost.adopt("managed-thread", {
      cwd: "/repo",
      codexHome,
      env: { ...process.env, LLV_SPAWN_CAPABILITY: undefined },
      fileAuthCredentials: true,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server, captured),
    });
    expect(captured.args).toEqual([
      ...DENIED_FEATURE_ARGS,
      ...codexProcessCleanupArgs(codexHome),
      "-c",
      "cli_auth_credentials_store=file",
      ...APP_SERVER_ARGS,
    ]);
    expect(captured.options?.env?.CODEX_HOME).toBe(codexHome);
    expect(captured.options?.detached).toBeTrue();
    expect(server.requests.some((request) => request.method === "thread/resume")).toBeTrue();
    const resume = server.requests.find((request) => request.method === "thread/resume");
    expect(resume?.params).toMatchObject({
      config: {
        mcp_servers: {
          viewer: { enabled: true, default_tools_approval_mode: "approve" },
          playwright: { enabled: false },
          "telegram-readonly": { enabled: false },
        },
        features: { apps: false, plugins: false },
        include_apps_instructions: false,
      },
    });
    await host.release();
  });

  test("a Codex re-host reconstructs the full Viewer stdio MCP connector", async () => {
    const server = new FakeAppServer("viewer-rehost-thread");
    const captured: { options?: SpawnOptionsWithoutStdio } = {};
    server.mcpServers = {
      viewer: {
        command: "bun",
        args: ["bin/mcp-server.mjs"],
        env: { LLV_STATE_DIR: "fixture-state" },
        enabled: true,
        default_tools_approval_mode: "prompt",
      },
      unrelated: { command: "unrelated-mcp", enabled: true },
    };
    const host = await CodexAppServerHost.adopt("viewer-rehost-thread", {
      cwd: "/repo",
      mcpServers: ["viewer"],
      env: {
        NODE_ENV: "test",
        LLV_STATE_DIR: "fixture-state",
        LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
        LLV_VIEWER_PORT: "8898",
      },
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server, captured),
    });

    /* The re-hosted agent runs under its own state root; the Viewer MCP
       connector below is what keeps the real one, so the link still resolves
       this machine's release (#1905). */
    expect(captured.options?.env).toMatchObject({
      XDG_CONFIG_HOME: path.join(os.tmpdir(), "llv-spawn-sandbox", "default", "config"),
      LLV_STATE_DIR: path.join(os.tmpdir(), "llv-spawn-sandbox", "default", "config", "agent-log-viewer", "state"),
      LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
      LLV_VIEWER_PORT: "8898",
    });
    expect(server.requests.find((request) => request.method === "thread/resume")?.params).toMatchObject({
      config: {
        mcp_servers: {
          viewer: {
            command: "bun",
            args: ["bin/mcp-server.mjs"],
            env: { LLV_STATE_DIR: process.env.LLV_STATE_DIR },
            enabled: true,
            default_tools_approval_mode: "approve",
          },
          unrelated: { enabled: false },
        },
      },
    });
    await host.release();
  });

  test("rejects a resume response for a different durable thread", async () => {
    const server = new FakeAppServer("server-default", "different-thread");
    const eventStore = new MemoryEventStore();
    eventStore.append("requested-thread", { kind: "session-status", status: "idle", seq: 1 });
    await expect(CodexAppServerHost.adopt("requested-thread", {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 1,
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
    })).rejects.toThrow("thread/resume returned a different thread id");
    expect(server.signals).toContain("SIGTERM");
    expect(eventStore.load("requested-thread")).toEqual([
      { kind: "session-status", status: "idle", seq: 1 },
    ]);
  });

  test("cold cleaner resume binds the old thread to a fresh workspace after old scratch cleanup", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "llv-cleaner-resume-"));
    const oldScratch = path.join(parent, "old-scratch");
    const newCwd = path.join(parent, "new-scratch", "cwd");
    fs.mkdirSync(oldScratch, { recursive: true });
    fs.mkdirSync(newCwd, { recursive: true });
    fs.rmSync(oldScratch, { recursive: true });
    const server = new FakeAppServer("cleaner-cold-thread");
    const host = await CodexAppServerHost.adopt("cleaner-cold-thread", {
      cwd: newCwd, cleanerDiskWorkspace: true, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    });
    try {
      const request = server.requests.find(row => row.method === "thread/resume")!;
      expect(request.params).toMatchObject({ cwd: newCwd });
      expect(fs.existsSync(oldScratch)).toBeFalse();
      expect(fs.existsSync(newCwd)).toBeTrue();
    } finally { await host.release(); fs.rmSync(parent, { recursive: true, force: true }); }
  });

  test("rejects a cleaner resume when Codex reports the previous workspace", async () => {
    const server = new FakeAppServer("cleaner-stale-thread");
    server.threadCwdOverride = "/retired/cleaner/scratch";
    await expect(CodexAppServerHost.adopt("cleaner-stale-thread", {
      cwd: "/current/cleaner/scratch/cwd", cleanerDiskWorkspace: true,
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    })).rejects.toThrow("thread/resume did not adopt the cleaner workspace cwd");
  });

  test("rebuilds replay from resume history when a legacy host has no event ledger", async () => {
    const server = new FakeAppServer("history-thread", "history-thread", false, [{
      id: "history-turn",
      status: "completed",
      items: [{ type: "agentMessage", text: "persisted" }],
    }]);
    const host = await CodexAppServerHost.adopt("history-thread", {
      cwd: "/repo",
      initialEventCursor: 5,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    const replay = host.attach(5)[Symbol.asyncIterator]();
    expect((await replay.next()).value).toEqual({ kind: "turn-started", turnId: "history-turn", seq: 6 });
    expect((await replay.next()).value).toEqual({
      kind: "item",
      turnId: "history-turn",
      item: { type: "agentMessage", text: "persisted" },
      phase: "completed",
      seq: 7,
    });
    expect((await replay.next()).value).toEqual({ kind: "turn-ended", turnId: "history-turn", status: "completed", seq: 8 });
    expect(() => host.attach(0)).toThrow("runtime replay begins at sequence 6");
    await host.release();
  });

  test.each([false, true])("overlapping first-delivery retries start one Codex turn per launch (first dispatch: %s)", async (firstDispatch) => {
    const server = new FakeAppServer("launch-retry-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    const entry = { id: "spawn_launch_retry", text: "apply the approved change" };
    const evidence = firstDispatch ? { operationId: entry.id, writerClaim: "launch-writer", firstDispatch: true as const } : undefined;
    try {
      const receipts = await Promise.all([host.send(entry, evidence), host.send(entry, evidence), host.send(entry, evidence)]);
      expect(server.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer"))
        .toHaveLength(1);
      for (const receipt of receipts) expect(receipt).toEqual({ outcome: "turn-started", turnId: "turn-1" });
      expect(await host.send(entry)).toEqual(receipts[0]);
    } finally {
      await host.release();
    }
  });

  test("a launch retry awaiting its first user echo neither steers nor accepts another payload", async () => {
    const server = new FakeAppServer("launch-echo-thread");
    server.autoCompleteUserMessage = false;
    const host = await CodexAppServerHost.start({
      cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    });
    const entry = { id: "spawn_launch_echo", text: "apply the approved change" };
    const first = host.send(entry);
    const requests = () => server.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer");
    try {
      await waitForCondition(() => requests().length > 0, "first turn never started");
      const retry = host.send(entry);
      await expect(host.send({ ...entry, text: "another instruction" })).rejects.toThrow("different payload");
      await Bun.sleep(10);
      server.notify("item/completed", {
        threadId: "launch-echo-thread", turnId: "turn-1",
        item: { type: "userMessage", clientId: entry.id, content: (requests()[0].params as { input: unknown }).input },
      });
      expect(await first).toEqual({ outcome: "turn-started", turnId: "turn-1" });
      expect(await retry).toEqual(await first);
      expect(requests()).toHaveLength(1);
    } finally {
      await host.release();
      await first.catch(() => {});
    }
  });

  test("an uncertain first turn start refuses launch retries without a second engine write", async () => {
    const server = new FakeAppServer("launch-timeout-thread", "launch-timeout-thread", false, [], undefined, null, ["turn/start"]);
    const host = await CodexAppServerHost.start({
      cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server), requestTimeoutMs: 10,
    });
    const entry = { id: "spawn_launch_timeout", text: "apply the approved change" };
    try {
      const results = await Promise.allSettled([host.send(entry), host.send(entry)]);
      expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
      for (const result of results) {
        if (result.status === "rejected") expect(String(result.reason)).toContain("outcome is uncertain");
      }
      expect(await host.send(entry)).toEqual({ outcome: "rejected", reason: "dead-host" });
      expect(server.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer"))
        .toHaveLength(1);
    } finally {
      await host.release();
    }
  });

  test("confirms a retried queue entry from its persisted client id", async () => {
    const server = new FakeAppServer("delivery-thread", "delivery-thread");
    server.readTurns = [{
      id: "persisted-turn",
      status: "completed",
      items: [{ type: "userMessage", clientId: "operation-recovered", content: [{ type: "text", text: "hello" }] }],
    }];
    const host = await CodexAppServerHost.adopt("delivery-thread", {
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-recovered", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "persisted-turn",
    });
    expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer")).toBeFalse();
    await host.release();
  });

  test("delivery success with a lost confirmation and repeated respawns writes one recipient user record (#1366)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-recipient-dedup-"));
    const transcriptPath = path.join(directory, "delivery-thread.jsonl");
    fs.writeFileSync(transcriptPath, "");
    const entry = { id: "operation-recipient-dedup", text: "apply the approved change" };
    const servers: FakeAppServer[] = [];
    let confirmationTimeouts = 0;
    const deliver = async (start: boolean): Promise<void> => {
      const server = new FakeAppServer("delivery-thread", "delivery-thread");
      server.threadPath = transcriptPath;
      server.persistUserMessages = true;
      server.autoCompleteUserMessage = false;
      servers.push(server);
      const options = {
        cwd: "/repo",
        eventStore: new MemoryEventStore(),
        spawnProcess: fakeSpawn(server),
        deliveryConfirmationTimeoutMs: 5,
        shutdownGraceMs: 1,
      };
      const host = start
        ? await CodexAppServerHost.start(options)
        : await CodexAppServerHost.adopt("delivery-thread", options);
      try {
        await host.send(entry);
      } catch (error) {
        expect(String(error)).toContain("delivery confirmation timed out");
        confirmationTimeouts += 1;
      } finally {
        await host.release();
      }
    };

    try {
      await deliver(true);
      for (let retry = 0; retry < 3; retry += 1) await deliver(false);
      const userRecords = fs.readFileSync(transcriptPath, "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as { payload?: { type?: string } })
        .filter((record) => record.payload?.type === "user_message");
      expect(userRecords).toHaveLength(1);
      expect(confirmationTimeouts).toBe(1);
      expect(servers.flatMap((server) => server.requests)
        .filter((request) => request.method === "turn/start" || request.method === "turn/steer"))
        .toHaveLength(1);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("an unreadable recipient transcript cannot authorize a redelivery (#1366)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-recipient-dedup-unreadable-"));
    const transcriptPath = path.join(directory, "delivery-thread.jsonl");
    fs.symlinkSync(path.basename(transcriptPath), transcriptPath);
    const server = new FakeAppServer("delivery-thread");
    server.threadPath = transcriptPath;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    try {
      await expect(host.send({ id: "operation-unreadable-dedup", text: "deliver once" }))
        .rejects.toThrow("recipient transcript is unavailable for delivery deduplication");
      expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer"))
        .toBeFalse();
    } finally {
      await host.release();
      fs.unlinkSync(transcriptPath);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a malformed recipient dedup record cannot authorize a redelivery (#1366)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-recipient-dedup-malformed-"));
    const transcriptPath = path.join(directory, "delivery-thread.jsonl");
    const operationId = "operation-malformed-dedup";
    fs.writeFileSync(
      transcriptPath,
      `{"payload":{"type":"user_message","message":"<!-- llv:structured-user dedup=${deliveryDedup(operationId)} -->\\n`,
    );
    const server = new FakeAppServer("delivery-thread");
    server.threadPath = transcriptPath;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    try {
      await expect(host.send({ id: operationId, text: "deliver once" }))
        .rejects.toThrow("recipient transcript is unavailable for delivery deduplication");
      expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer"))
        .toBeFalse();
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("recipient dedup finds a delivered operation before the bounded turn tail (#1366)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-recipient-dedup-prefix-"));
    const transcriptPath = path.join(directory, "delivery-thread.jsonl");
    const operationId = "operation-before-rollout-tail";
    const text = "already delivered before a large transcript tail";
    const delivered = JSON.stringify({
      timestamp: "t1",
      type: "event_msg",
      payload: {
        type: "user_message",
        message: await encodeCodexStructuredUserText(text, undefined, null, null, deliveryDedup(operationId)),
      },
    });
    const filler = JSON.stringify({
      timestamp: "t2",
      type: "event_msg",
      payload: { type: "agent_message", message: "x".repeat(16 * 1024 * 1024 + 1024) },
    });
    fs.writeFileSync(transcriptPath, `${delivered}\n${filler}\n`);
    const server = new FakeAppServer("delivery-thread", "delivery-thread");
    server.threadPath = transcriptPath;
    server.hydratedReadError = "list_turns is not supported yet";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    try {
      expect(await host.send({ id: operationId, text })).toEqual({
        outcome: "turn-started",
        turnId: operationId,
      });
      expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer"))
        .toBeFalse();
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a compact record whose metadata is gone costs only that record, never the rollout", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-recipient-dedup-lost-metadata-"));
    const transcriptPath = path.join(directory, "delivery-thread.jsonl");
    const metadataDirectory = path.join(metadataState, "structured-user-metadata");
    const userRecord = (message: string) => JSON.stringify({ timestamp: "t1", type: "event_msg", payload: { type: "user_message", message } });
    const lost = { id: "operation-lost-metadata", text: "delivered under another state directory" };
    const kept = { id: "operation-kept-metadata", text: "delivered under this state directory" };
    const lostWire = await encodeCodexStructuredUserText(lost.text, undefined, COMPACT_SELECTED, { kind: "operator" }, deliveryDedup(lost.id));
    for (const file of fs.readdirSync(metadataDirectory)) fs.unlinkSync(path.join(metadataDirectory, file));
    const keptWire = await encodeCodexStructuredUserText(kept.text, undefined, COMPACT_SELECTED, { kind: "operator" }, deliveryDedup(kept.id));
    fs.writeFileSync(transcriptPath, `${userRecord(lostWire)}\n${userRecord(keptWire)}\n`);
    const server = new FakeAppServer("delivery-thread", "delivery-thread");
    server.threadPath = transcriptPath;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    const writes = () => server.requests.filter((request) => request.method === "turn/start" || request.method === "turn/steer");
    try {
      expect(() => rolloutTurnsFromDisk(transcriptPath)).not.toThrow();
      expect(await host.send(kept)).toEqual({ outcome: "turn-started", turnId: kept.id });
      expect(writes()).toHaveLength(0);
      /* Its payload cannot be proven, so it cannot authorize a second write. */
      await expect(host.send(lost)).rejects.toThrow("belongs to a different payload");
      expect(writes()).toHaveLength(0);
      expect(await host.send({ id: "operation-after-lost-metadata", text: "a new message" }))
        .toMatchObject({ outcome: "turn-started" });
      expect(writes()).toHaveLength(1);
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a rollout written under state directory A still reads from state directory B", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rollout-state-ab-"));
    const transcriptPath = path.join(directory, "rollout.jsonl");
    const wire = await encodeCodexStructuredUserText("hello from A", undefined, COMPACT_SELECTED, { kind: "agent", role: "orchestrator" }, deliveryDedup("operation-state-a"));
    const item = { type: "userMessage", id: "user-a", content: [{ type: "text", text: wire }] };
    fs.writeFileSync(transcriptPath, [
      { payload: { type: "user_message", message: wire } },
      { payload: { type: "item_completed", turn_id: "turn-a", item } },
      { payload: { type: "task_complete", turn_id: "turn-a" } },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const stateB = fs.mkdtempSync(path.join(os.tmpdir(), "llv-host-metadata-b-"));
    process.env.LLV_STATE_DIR = stateB;
    try {
      expect(rolloutTurnsFromDisk(transcriptPath)).toMatchObject([{ id: "turn-a", items: [{ id: "user-a" }] }]);
    } finally {
      process.env.LLV_STATE_DIR = metadataState;
      fs.rmSync(stateB, { recursive: true, force: true });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([false, true])("a bounded tail starting inside a marker-bearing record preserves send dedup (already delivered: %s)", async (alreadyDelivered) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-tail-boundary-"));
    const transcriptPath = path.join(directory, "delivery-thread.jsonl");
    const operationId = "operation-tail-boundary";
    const text = "retain exact recipient ownership";
    const delivered = JSON.stringify({ type: "event_msg", payload: {
      type: "user_message",
      message: await encodeCodexStructuredUserText(text, undefined, null, null, deliveryDedup(operationId)),
    } });
    // The 16 MiB tail starts inside this complete, valid tool record. Its
    // quoted marker is ordinary tool output, not a corrupt recipient message.
    const tool = JSON.stringify({ type: "response_item", payload: {
      type: "function_call_output", output: "x".repeat(2 * 1024 * 1024) + " llv:structured-user quoted source",
    } });
    const filler = JSON.stringify({ type: "event_msg", payload: {
      type: "agent_message", message: "x".repeat(15 * 1024 * 1024),
    } });
    fs.writeFileSync(transcriptPath, `${alreadyDelivered ? delivered + "\n" : ""}${tool}\n${filler}\n`);
    const server = new FakeAppServer("delivery-thread", "delivery-thread");
    server.threadPath = transcriptPath;
    server.hydratedReadError = "list_turns is not supported yet";
    const host = await CodexAppServerHost.start({
      cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    });
    try {
      expect(await host.send({ id: operationId, text })).toEqual({
        outcome: "turn-started", turnId: alreadyDelivered ? operationId : "turn-1",
      });
      expect(server.requests.filter((request) => request.method === "turn/start" || request.method === "turn/steer"))
        .toHaveLength(alreadyDelivered ? 0 : 1);
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a malformed marker-bearing record crossing the tail boundary still refuses delivery", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-tail-corrupt-"));
    const transcriptPath = path.join(directory, "delivery-thread.jsonl");
    const corrupt = "x".repeat(2 * 1024 * 1024) + " llv:structured-user malformed record";
    const filler = JSON.stringify({ type: "event_msg", payload: {
      type: "agent_message", message: "x".repeat(15 * 1024 * 1024),
    } });
    fs.writeFileSync(transcriptPath, `${corrupt}\n${filler}\n`);
    const server = new FakeAppServer("delivery-thread", "delivery-thread");
    server.threadPath = transcriptPath;
    const host = await CodexAppServerHost.start({
      cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    });
    try {
      await expect(host.send({ id: "operation-corrupt-tail", text: "deliver once" }))
        .rejects.toThrow("recipient transcript is unavailable for delivery deduplication");
      expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer"))
        .toBeFalse();
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("keeps a send pending until the matching user item is persisted", async () => {
    const server = new FakeAppServer("confirm-after-rpc");
    server.autoCompleteUserMessage = false;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    let settled = false;
    let started!: () => void;
    const requestStarted = new Promise<void>(resolve => { started = resolve; });
    const onRequest = (message: Record<string, unknown>) => { if (message.method === "turn/start") started(); };
    server.on("client-request", onRequest);
    const delivery = host.send({ id: "operation-confirmed", text: "hello" })
      .finally(() => { settled = true; });
    try {
      await Promise.race([requestStarted, delivery.then(() => { throw new Error("delivery settled before its native request"); })]);
      expect(server.requests.some((request) => request.method === "turn/start")).toBeTrue();
      expect(settled).toBeFalse();

      server.notify("item/completed", {
        threadId: "confirm-after-rpc",
        turnId: "turn-1",
        item: {
          type: "userMessage",
          clientId: "operation-confirmed",
          content: [{ type: "text", text: "hello" }],
        },
      });

      expect(await delivery).toEqual({ outcome: "turn-started", turnId: "turn-1" });
    } finally {
      server.off("client-request", onRequest);
      await host.release();
      await delivery.catch(() => undefined);
    }
  });

  test("rejects a persisted client id whose user-message text differs", async () => {
    const server = new FakeAppServer("delivery-collision-thread", "delivery-collision-thread");
    server.readTurns = [{
      id: "persisted-turn",
      status: "completed",
      items: [{ type: "userMessage", clientId: "operation-collision", content: [{ type: "text", text: "original" }] }],
    }];
    const host = await CodexAppServerHost.adopt("delivery-collision-thread", {
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    await expect(host.send({ id: "operation-collision", text: "changed" }))
      .rejects.toThrow("Codex queue entry id belongs to a different payload");
    expect(server.requests.some((request) => request.method === "turn/start" || request.method === "turn/steer")).toBeFalse();
    await host.release();
  });

  test.each(["0.144.1", "0.154.0"])("starts the first delivery when Codex %s reports an unmaterialized thread", async (version) => {
    const server = new FakeAppServer("fresh-delivery-thread");
    server.userAgent = `codex_desktop_app/${version} (Linux)`;
    server.readError = "thread fresh-delivery-thread is not materialized yet; includeTurns is unavailable before first user message";
    if (version === "0.154.0") {
      server.turnsError = server.readError.replace("includeTurns", "thread/turns/list");
      server.readError = null;
    }
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-first", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    await host.release();
  });

  describe("native queue proof of an entry the engine consumed", () => {
    const queueEntry = (threadId: string, overrides: Partial<NativeQueueRecord["versions"][number]> = {}): NativeQueueRecord => ({
      entryId: "consumed-entry", conversationId: "conversation_fixture",
      binding: {threadId, accountId: "fixture"}, clientUserMessageId: "consumed-entry", nativeSubmissionId: "native-submission",
      revision: 1, versions: [{revision: 1, operationId: "consumed-entry", text: "Look at this", images: [], contentDigest: "fixture-digest",
        origin: {kind: "operator"}, ...overrides}],
      profilePolicy: "thread-at-dispatch", state: "queued", mutationOperationId: null,
      dispatchedRevision: null, dispatchedTurnId: null, proof: null, reason: null,
    });

    test("a queued message the host starts itself occupies the thread before Codex announces its turn", async () => {
      const threadId = "withdrawn-start-thread";
      const server = new FakeAppServer(threadId);
      server.userAgent = "codex_desktop_app/0.154.0 (Linux)";
      server.paginatedHistory = true;
      const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
      try {
        const entry = queueEntry(threadId);
        entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
        expect(await host.nativeQueue!.sendWithdrawn(entry, null)).toEqual({ turnId: "turn-1" });
        expect(await host.health()).toMatchObject({ activeTurnRef: "turn-1" });
        await expect(host.nativeQueue!.sendWithdrawn(entry, null)).rejects.toThrow("stale-turn");
        server.notify("turn/completed", { threadId, turn: { id: "turn-1", status: "completed", items: [] } });
        await waitForCondition(async () => (await host.health()).activeTurnRef === null, "the turn to end");
      } finally { await host.release(); }
    });

    test("an emptied event window proves the last 128 events from its ledger", async () => {
      const threadId = "idle-proof-thread";
      const server = new FakeAppServer(threadId);
      server.userAgent = "codex_desktop_app/0.154.0 (Linux)";
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore: store, spawnProcess: fakeSpawn(server) });
      try {
        const entry = queueEntry(threadId);
        entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
        server.notify("item/completed", { threadId, turnId: "proof-turn", item: {
          type: "userMessage", id: "proof-user", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input,
        } });
        await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "proof item to persist");
        const window = host as unknown as { events: RuntimeEvent[]; eventWindowReleased: boolean };
        window.events.length = 0;
        window.eventWindowReleased = true;
        server.readError = server.turnsError = "canonical read unavailable";
        expect(await host.nativeQueue!.evidence(entry)).toMatchObject({ itemId: "proof-user" });
        expect(host.heapAttribution().events).toBe(0);
        expect(await host.nativeQueue!.evidence({ ...entry, clientUserMessageId: "absent-client" })).toBeNull();
        for (let index = 0; index < 128; index++) server.notify("item/agentMessage/delta", {
          threadId, turnId: "proof-turn", delta: "later",
        });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "delta").length === 128, "proof to leave the last 128 events");
        window.events.length = 0;
        window.eventWindowReleased = true;
        expect(await host.nativeQueue!.evidence(entry)).toBeNull();
      } finally { await host.release(); }
    });

    test("an adopted thread whose resume omitted its transcript path still proves a consumed entry", async () => {
      const server = new FakeAppServer("pathless-native-thread");
      server.userAgent = "codex_desktop_app/0.154.0 (Linux)";
      server.paginatedHistory = true;
      server.omitThreadPath = true;
      const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
      try {
        const entry = queueEntry("pathless-native-thread");
        entry.versions[0].input = await host.nativeQueue!.prepare(entry, entry.versions[0]);
        server.readTurns = [{id: "turn-1", status: "completed", items: [
          {type: "userMessage", id: "canonical-user", clientId: entry.clientUserMessageId, content: entry.versions[0].input}]}];
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([expect.objectContaining({itemId: "canonical-user"})]);
        expect(await host.nativeQueue!.evidence(entry)).toMatchObject({itemId: "canonical-user"});
        // The executor's pass over this real host moves the consumed entry to delivered.
        const transitions: Array<{ id: string; phase: string }> = [];
        const executor = new NativeQueueExecutor({ resolveHost: () => host, binding: () => entry.binding, client: {
          nativeQueueRead: async () => [entry],
          operationStatus: async () => ({ receipt: { status: "queued" } }),
          nativeQueueTransition: async (id: string, transition: { phase: string }) => { transitions.push({ id, phase: transition.phase }); },
        } as unknown as RuntimeHostClient });
        expect(await executor.reconcile("conversation_fixture")).toBeFalse();
        expect(transitions).toEqual([{ id: "consumed-entry", phase: "proven" }]);
        expect(server.requests.some(r => r.method === "turn/start" || r.method === "turn/steer" || r.method === "thread/queue/add")).toBeFalse();
      } finally { await host.release(); }
    }, 15000);

    test.each(["absent", "changed-input", "conflicting-items", "mixed-batch", "malformed", "foreign-path"])(
      "canonical readback with %s takes precedence over a retained completed item", async scenario => {
        const threadId = "readback-precedence-thread";
        const server = new FakeAppServer(threadId);
        server.paginatedHistory = true;
        const eventStore = new MemoryEventStore();
        const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
        try {
          const entry = queueEntry(threadId);
          entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
          const peer = { ...entry, entryId: "other-entry", clientUserMessageId: "other-entry" };
          const user = { type: "userMessage", id: "retained-user", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
          server.notify("item/completed", { threadId, turnId: "consuming-turn", item: {
            type: "commandExecution", id: "preview-before-proof", command: "printf output", exitCode: 0, aggregatedOutput: "output".repeat(10_000),
          } });
          server.notify("item/completed", { threadId, turnId: "consuming-turn", item: user });
          await waitForCondition(() => eventStore.load(threadId).some(event => event.kind === "item" && (event.item as { id?: string }).id === user.id), "completed item was not retained");
          expect(host.heapAttribution().trimmedEvents).toBe(1);
          const turn = (id: string, item: typeof user) => ({ id, status: "completed", items: [item] });
          server.readTurns = scenario === "absent" ? []
            : scenario === "changed-input" ? [turn("consuming-turn", { ...user, content: [{ type: "text", text: "different input" }] })]
            : scenario === "conflicting-items" ? [{ ...turn("consuming-turn", user), items: [user, { ...user, id: "another-user" }] }]
            : scenario === "malformed" ? [{ id: "malformed-turn", items: [] }]
            : [turn("peer-turn", { ...user, id: "peer-user", clientId: peer.clientUserMessageId })];
          if (scenario === "foreign-path") server.threadPath = "/sessions/other-thread.jsonl";
          const before = structuredClone(entry);
          expect(await host.nativeQueue!.evidence(entry)).toBeNull();
          expect(await host.nativeQueue!.evidenceBatch!([entry, peer])).toEqual([
            null, scenario === "mixed-batch" ? expect.objectContaining({ clientUserMessageId: peer.clientUserMessageId, itemId: "peer-user" }) : null,
          ]);
          expect(entry).toEqual(before);
          // A later exact read settles the original entry through both readers.
          server.threadPath = null;
          server.readTurns = [turn("consuming-turn", user)];
          expect(await host.nativeQueue!.evidence(entry)).toMatchObject({ clientUserMessageId: entry.clientUserMessageId, itemId: user.id });
          expect(await host.nativeQueue!.evidenceBatch!([entry, peer])).toEqual([
            expect.objectContaining({ clientUserMessageId: entry.clientUserMessageId, itemId: user.id }), null,
          ]);
          expect(server.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBe(false);
        } finally { await host.release(); }
      });

    test.each([false, true])("a persisted canonical item settles only its frozen queued send after an unreadable journal and restart (lost proof reply=%s)", async lostProofReply => {
      const threadId = "event-proof-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const eventStore = new FileRuntimeEventStore(path.join(metadataState, "events"));
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
      const registry = new AgentRegistry(path.join(metadataState, "registry.json"));
      const conversation = registry.ensureConversation("codex", path.join(metadataState, `${threadId}.jsonl`), "fixture");
      const filename = path.join(metadataState, "native.sqlite");
      let journal = new RuntimeJournal(filename, { structuredHosts: true });
      let readable = true;
      let refuseProof = true;
      let loseProofReply = lostProofReply;
      const client = {
        operationStatus: async (id: string) => journal.operationResult(id),
        nativeQueueRead: async (id: string) => {
          if (!readable) throw new Error("runtime journal unavailable");
          return journal.nativeQueueRead(id);
        },
        nativeQueueTransition: async (id: string, change: Parameters<RuntimeJournal["nativeQueueTransition"]>[1]) => {
          if (change.phase === "proven" && refuseProof) throw new Error("proof write unavailable");
          const result = journal.nativeQueueTransition(id, change);
          if (change.phase === "proven" && loseProofReply) {
            loseProofReply = false;
            throw new Error("proof committed but reply lost");
          }
          return result;
        },
      } as RuntimeHostClient;
      const binding = { threadId, accountId: "fixture" };
      const executor = () => new NativeQueueExecutor({ client, resolveHost: () => host, binding: () => binding,
        settled: entry => settleNativeQueueEntry(registry, entry) });
      const entry = (id: string) => journal.nativeQueueRead(conversation.id).find(row => row.entryId === id)!;
      const ids = ["consumed-send", "same-text-send", "changed-input-send"];
      try {
        journal.append({ scope: `session:${conversation.id}`, kind: "session-status", payload: {
          conversationId: conversation.id, sessionKey: { engine: "codex", sessionId: threadId }, hostKind: "codex-app-server",
          host: "hosted", turn: "running", activeTurnId: "busy-turn", accountId: binding.accountId,
          capabilities: { steer: true, structuredAttention: true, nativeQueue: true },
        } });
        for (const id of ids) {
          const held = registry.holdDelivery(conversation.id, "same words", id, "text", [], null,
            { operationId: id, kind: "send", policy: "queue" });
          registry.beginDeliveryAttempt(held.id, held.generationId!);
          journal.executeOperation({ kind: "send", operationId: id, idempotencyKey: id,
            conversationId: conversation.id, text: "same words", policy: "queue" });
          // The real host prepares the frozen input for the ordinary send the journal converted.
          const version = entry(id).versions[0]!;
          const input = await host.nativeQueue!.prepare(entry(id), version);
          journal.nativeQueueTransition(id, { phase: "prepared", input });
          journal.nativeQueueTransition(id, { phase: "acknowledged", nativeSubmissionId: `native-${id}` });
        }
        const input = entry(ids[0]!).versions[0]!.input!;
        const user = { type: "userMessage", id: "canonical-consumed", clientId: ids[0],
          content: input.map(part => part.type === "text" ? { ...part, text_elements: [] } : part) };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item: user });
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item: {
          ...user, id: "canonical-conflict", clientId: ids[2], content: [{ type: "text", text: "changed words" }],
        } });
        await waitForCondition(() => eventStore.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "canonical item was not persisted");
        server.turnsError = "canonical history temporarily unavailable";
        server.readError = server.turnsError;
        journal.executeOperation({ kind: "native-queue", action: "send-now", operationId: "uncertain-control", idempotencyKey: "uncertain-control",
          conversationId: conversation.id, binding, entryId: ids[0], expectedRevision: 1, turnId: "busy-turn" });
        journal.nativeQueueTransition("uncertain-control", { phase: "prepared", input });
        journal.nativeQueueTransition("uncertain-control", { phase: "uncertain", reason: "withdrawal not confirmed" });
        readable = false;
        await expect(executor().reconcile(conversation.id)).rejects.toThrow("runtime journal unavailable");
        expect(journal.operationResult(ids[0]!)?.receipt.status).toBe("queued");
        await host.release();
        journal.close();
        journal = new RuntimeJournal(filename, { structuredHosts: true });
        let successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.turnsError = server.turnsError;
        successor.readError = server.readError;
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore, spawnProcess: fakeSpawn(successor) });
        readable = true;
        // A predecessor could have observed a rejection without persisting it.
        // The successor leaves the durable row queued until its own readback.
        await executor().reconcile(conversation.id);
        expect(entry(ids[0]!).proof).toBeNull();
        expect(journal.operationResult(ids[0]!)?.receipt.status).toBe("queued");
        successor.turnsError = successor.readError = null;
        successor.readTurns = [{ id: "consuming-turn", status: "completed", items: [user] }];
        expect(await executor().reconcile(conversation.id)).toBe(true);
        expect(journal.operationResult(ids[0]!)?.receipt.status).toBe("queued");
        // Once validated by this owner, the exact item survives a later outage.
        successor.turnsError = successor.readError = "canonical history temporarily unavailable";
        refuseProof = false;
        if (lostProofReply) {
          const snapshot = registry.deliverySnapshotForOperation(ids[0]!);
          registry.recordDeliveryOutcome(snapshot.deliveryOperationOwners[ids[0]!]!.deliveryId!, "failed", "verify-first", "unverified");
        }
        await executor().reconcile(conversation.id);
        expect(journal.operationResult(ids[0]!)?.receipt.status).toBe("delivered");
        if (lostProofReply) {
          // The journal committed, but the sender still needs settlement. Recover
          // using that durable proof after both the host and journal restart.
          await host.release();
          journal.close();
          journal = new RuntimeJournal(filename, { structuredHosts: true });
          expect(successor.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBe(false);
          successor = new FakeAppServer(threadId);
          successor.paginatedHistory = true;
          successor.turnsError = server.turnsError;
          successor.readError = server.readError;
          host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore, spawnProcess: fakeSpawn(successor) });
          await executor().reconcile(conversation.id);
        }
        expect(entry(ids[0]!).proof).toMatchObject({ clientUserMessageId: ids[0], turnId: "consuming-turn", itemId: user.id, revision: 1, input });
        const owner = registry.deliverySnapshotForOperation(ids[0]!).deliveryOperationOwners[ids[0]!]!;
        expect(owner.terminalState).toBe("delivered");
        if (!lostProofReply) expect(registry.deliverySnapshotForOperation(ids[0]!).heldDeliveries[owner.deliveryId]?.state).toBe("delivered");
        expect(entry(ids[0]!).mutationOperationId).toBe("uncertain-control");
        expect(journal.operationResult("uncertain-control")?.receipt.status).toBe("uncertain");
        for (const id of ids.slice(1)) {
          expect(entry(id).state).toBe("queued");
          expect(journal.operationResult(id)?.receipt.status).toBe("queued");
        }
        expect(journal.replay(0).events.filter(event => event.kind === "native-queue-changed" && event.payload.entryId === ids[0])).toHaveLength(1);
        await executor().reconcile(conversation.id);
        expect(successor.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBe(false);
      } finally { await host.release(); journal.close(); registry.close(); }
    }, 15000);

    test.each(["started", "foreign-thread", "foreign-client", "missing-item", "missing-thread", "missing-turn", "changed-input", "wrong-turn", "wrong-revision", "conflicting-items"])(
      "a canonical event with %s cannot prove a frozen native send", async scenario => {
        const threadId = "unproven-event-thread";
        const server = new FakeAppServer(threadId);
        server.paginatedHistory = true;
        const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
        try {
          const entry = queueEntry(threadId);
          entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
          if (scenario === "wrong-turn") entry.dispatchedTurnId = "expected-turn";
          if (scenario === "missing-turn" || scenario === "missing-thread") {
            entry.dispatchedTurnId = "observed-turn";
            server.notify("turn/started", { threadId, turn: { id: "observed-turn" } });
          }
          if (scenario === "wrong-revision") {
            entry.versions.push({ ...entry.versions[0]!, revision: 2, input: [{ type: "text", text: "new frozen input" }] });
            entry.revision = entry.dispatchedRevision = 2;
          }
          const item = { type: "userMessage", ...(scenario !== "missing-item" ? { id: "observed-item" } : {}),
            clientId: scenario === "foreign-client" ? "different-client" : entry.clientUserMessageId,
            content: scenario === "changed-input" ? [{ type: "text", text: "different input" }] : entry.versions[0]!.input };
          server.notify(scenario === "started" ? "item/started" : "item/completed", {
            ...(scenario === "missing-thread" ? {} : { threadId: scenario === "foreign-thread" ? "different-thread" : threadId }),
            ...(scenario === "missing-turn" ? {} : { turnId: "observed-turn" }), item,
          });
          if (scenario === "conflicting-items") server.notify("item/completed", { threadId, turnId: "another-turn", item: { ...item, id: "another-item" } });
          server.turnsError = "history unavailable";
          server.readError = server.turnsError;
          expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
          expect(await host.nativeQueue!.evidence(entry)).toBeNull();
          expect(server.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBe(false);
        } finally { await host.release(); }
      });

    test.each(["missing-thread", "missing-turn", "legacy", "foreign-provenance", "wrong-turn-provenance"])(
      "persisted %s items require canonical readback after restart", async scenario => {
        const threadId = "unbound-persisted-thread";
        const server = new FakeAppServer(threadId);
        server.paginatedHistory = true;
        const disk = new FileRuntimeEventStore(path.join(metadataState, "unbound-events"));
        const eventStore: RuntimeEventStore = {
          load: id => disk.load(id),
          append: (id, event) => {
            if (event.kind === "item" && scenario === "legacy") {
              const legacy = { ...event };
              delete legacy.codexItemIdentity;
              disk.append(id, legacy);
            } else if (event.kind === "item" && scenario.endsWith("provenance")) {
              disk.append(id, { ...event, codexItemIdentity: {
                threadId: scenario === "foreign-provenance" ? "other-thread" : threadId,
                turnId: scenario === "wrong-turn-provenance" ? "other-turn" : "observed-turn",
              } });
            } else disk.append(id, event);
          },
        };
        let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
        try {
          const entry = queueEntry(threadId);
          entry.dispatchedTurnId = "observed-turn";
          entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
          const item = { type: "userMessage", id: "persisted-user", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
          server.notify("turn/started", { threadId, turn: { id: "observed-turn" } });
          server.notify("item/completed", { item,
            ...(scenario === "missing-thread" ? {} : { threadId }),
            ...(scenario === "missing-turn" ? {} : { turnId: "observed-turn" }),
          });
          await waitForCondition(() => disk.load(threadId).some(event => event.kind === "item"), "item was not persisted");
          await host.release();
          const successor = new FakeAppServer(threadId);
          successor.paginatedHistory = true;
          successor.turnsError = successor.readError = "canonical history unavailable";
          host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: disk, spawnProcess: fakeSpawn(successor) });
          expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
          expect(await host.nativeQueue!.evidence(entry)).toBeNull();
          successor.turnsError = successor.readError = null;
          successor.readTurns = [{ id: "observed-turn", status: "completed", items: [item] }];
          expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([expect.objectContaining({ itemId: item.id, turnId: "observed-turn" })]);
          expect(successor.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
        } finally { await host.release(); }
      });

    test.each(["changed-input", "duplicate-client"])("a hydrated canonical conflict survives failed reads and adoption (%s)", async scenario => {
      const threadId = "conflicting-page-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const directory = path.join(metadataState, "conflict-events");
      let store = new FileRuntimeEventStore(directory);
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const journal = new RuntimeJournal(path.join(metadataState, "conflicting-page.sqlite"), { structuredHosts: true });
      const binding = { threadId, accountId: "fixture" };
      const conversationId = "conversation_fixture";
      const target = host as unknown as { rpc: (method: string, params: Record<string, unknown>, timeout?: number, preserve?: boolean) => Promise<unknown> };
      const originalRpc = target.rpc.bind(host);
      let rpcSpy: ReturnType<typeof spyOn> | undefined;
      try {
        journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
          conversationId, sessionKey: { engine: "codex", sessionId: threadId }, hostKind: "codex-app-server", host: "hosted", turn: "running",
          activeTurnId: "busy-turn", accountId: binding.accountId, provenance: "structured", capabilities: { nativeQueue: true, steer: true, structuredAttention: true },
        } });
        const entries: NativeQueueRecord[] = [];
        for (const id of ["conflicting-entry", "peer-entry"]) {
          journal.executeOperation({ kind: "send", operationId: id, idempotencyKey: id, conversationId, text: "Look at this", policy: "queue" });
          const admitted = journal.nativeQueueRead(conversationId).find(entry => entry.entryId === id)!;
          const input = await host.nativeQueue!.prepare(admitted, admitted.versions[0]!);
          journal.nativeQueueTransition(id, { phase: "prepared", input });
          journal.nativeQueueTransition(id, { phase: "acknowledged", nativeSubmissionId: `native-${id}` });
          entries.push(journal.nativeQueueRead(conversationId).find(entry => entry.entryId === id)!);
          server.notify("item/completed", { threadId, turnId: "consuming-turn", item: {
            type: "userMessage", id: `retained-${id}`, clientId: admitted.clientUserMessageId, content: input,
          } });
        }
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 2, "completed items were not retained");
        const entry = entries[0]!;
        const user = { type: "userMessage", id: "retained-conflicting-entry", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input! };
        const changed = { ...user, id: "changed-user", content: [{ type: "text", text: "canonical conflicting input" }] };
        let failedPages = 0;
        rpcSpy = spyOn(target, "rpc").mockImplementation(async (method, params, timeout, preserve) => {
          if (method === "thread/turns/list") {
            if (params.cursor) { failedPages++; throw new Error("older canonical page transport failed"); }
            return { data: [{ id: "consuming-turn", status: "completed", itemsView: "full", items: scenario === "changed-input" ? [changed] : [user, changed] }], nextCursor: "older-page" };
          }
          return originalRpc(method, params, timeout, preserve);
        });
        expect(await host.nativeQueue!.evidence(entry)).toBeNull();
        const before = journal.nativeQueueRead(conversationId).find(row => row.entryId === entry.entryId);
        const client = {
          nativeQueueRead: async (id: string) => journal.nativeQueueRead(id),
          operationStatus: async (id: string) => journal.operationResult(id),
          nativeQueueTransition: async (id: string, transition: Parameters<RuntimeJournal["nativeQueueTransition"]>[1]) => journal.nativeQueueTransition(id, transition),
        } as unknown as RuntimeHostClient;
        await new NativeQueueExecutor({ client, resolveHost: () => host, binding: () => binding }).reconcile(conversationId);
        expect(failedPages).toBe(1);
        expect(journal.nativeQueueRead(conversationId).find(row => row.entryId === entry.entryId)).toEqual(before);
        expect(journal.operationResult(entry.entryId)!.receipt.status).toBe("queued");
        // The failed page does not erase the independent peer's exact retained proof.
        expect(journal.nativeQueueRead(conversationId).find(row => row.entryId === "peer-entry")).toMatchObject({
          state: "delivered", proof: { clientUserMessageId: "peer-entry", itemId: "retained-peer-entry" },
        });
        expect(journal.operationResult("peer-entry")!.receipt.status).toBe("delivered");
        rpcSpy.mockRestore();
        server.readError = server.turnsError = "canonical history unavailable";
        await new NativeQueueExecutor({ client, resolveHost: () => host, binding: () => binding }).reconcile(conversationId);
        expect(journal.nativeQueueRead(conversationId).find(row => row.entryId === entry.entryId)).toEqual(before);
        await host.release();
        const successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.readError = successor.turnsError = "canonical history unavailable";
        store = new FileRuntimeEventStore(directory);
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(successor) });
        await new NativeQueueExecutor({ client, resolveHost: () => host, binding: () => binding }).reconcile(conversationId);
        expect(journal.nativeQueueRead(conversationId).find(row => row.entryId === entry.entryId)).toEqual(before);
        expect(journal.operationResult(entry.entryId)!.receipt.status).toBe("queued");
        successor.readError = successor.turnsError = null;
        successor.readTurns = [{ id: "consuming-turn", status: "completed", items: [{ ...user, id: "fresh-valid-item" }] }];
        await new NativeQueueExecutor({ client, resolveHost: () => host, binding: () => binding }).reconcile(conversationId);
        expect(journal.nativeQueueRead(conversationId).find(row => row.entryId === entry.entryId)).toMatchObject({
          state: "delivered", proof: { clientUserMessageId: entry.clientUserMessageId, itemId: "fresh-valid-item" },
        });
        expect(successor.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
        expect(server.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
      } finally { rpcSpy?.mockRestore(); journal.close(); await host.release(); }
    });

    for (const batch of [false, true]) test(`canonical absence survives unavailable history and host adoption (batch=${batch})`, async () => {
      const threadId = "absent-then-unavailable";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const directory = path.join(metadataState, "absence-events");
      let store = new FileRuntimeEventStore(directory);
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      try {
        const entry = queueEntry(threadId);
        entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
        const user = { type: "userMessage", id: "retained-user", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item: user });
        await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "item not retained");
        const evidence = async () => batch ? (await host.nativeQueue!.evidenceBatch!([entry]))[0] : host.nativeQueue!.evidence(entry);
        server.readTurns = [];
        expect(await evidence()).toBeNull();
        const afterAbsence = store.load(threadId).length;
        server.readError = server.turnsError = "history unavailable";
        expect(await evidence()).toBeNull();
        expect(store.load(threadId)).toHaveLength(afterAbsence);
        await host.release();
        const successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.readError = successor.turnsError = "history unavailable";
        store = new FileRuntimeEventStore(directory);
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(successor) });
        expect(await evidence()).toBeNull();
        // A later canonical observation is fresh proof for the original identity.
        successor.readError = successor.turnsError = null;
        successor.readTurns = [{ id: "consuming-turn", status: "completed", items: [{ ...user, id: "fresh-canonical-user" }] }];
        expect(await evidence()).toMatchObject({ clientUserMessageId: entry.clientUserMessageId, itemId: "fresh-canonical-user" });
        for (const source of [server, successor]) {
          expect(source.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
        }
      } finally { await host.release(); }
    });

    for (const batch of [false, true]) for (const owns of [false, true]) for (const conflicting of [false, true]) test(`a held native queue read respects writer ownership (batch=${batch}, owns=${owns}, conflicting=${conflicting})`, async () => {
      const threadId = "revoked-proof-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const target = host as unknown as { rpc: (method: string, params: Record<string, unknown>, timeout?: number, preserve?: boolean) => Promise<unknown> };
      const originalRpc = target.rpc.bind(host);
      let entered!: () => void;
      const readEntered = new Promise<void>(resolve => { entered = resolve; });
      let resume!: () => void;
      const held = new Promise<void>(resolve => { resume = resolve; });
      let rpcSpy: ReturnType<typeof spyOn> | undefined;
      let pending: Promise<unknown> | undefined;
      try {
        const entry = queueEntry(threadId);
        entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
        const user = { type: "userMessage", id: "retained-user", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item: user });
        await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "item not retained");
        server.readTurns = [{ id: "consuming-turn", status: "completed", items: [conflicting
          ? { ...user, content: [{ type: "text", text: "different canonical input" }] } : user] }];
        rpcSpy = spyOn(target, "rpc").mockImplementation(async (method, params, timeout, preserve) => {
          const result = await originalRpc(method, params, timeout, preserve);
          if (method === "thread/turns/list") { entered(); await held; }
          return result;
        });
        pending = batch ? host.nativeQueue!.evidenceBatch!([entry]) : host.nativeQueue!.evidence(entry);
        await readEntered;
        const before = store.load(threadId);
        host.setWriterFence(() => owns);
        resume();
        const proof = expect.objectContaining({ clientUserMessageId: entry.clientUserMessageId, itemId: user.id });
        const expected = conflicting ? null : proof;
        expect(await pending).toEqual(batch ? [expected] : expected);
        if (!owns || !conflicting) expect(store.load(threadId)).toEqual(before);
        server.readError = server.turnsError = "canonical history unavailable";
        const retained = owns && !conflicting ? proof : null;
        expect(await (batch ? host.nativeQueue!.evidenceBatch!([entry]) : host.nativeQueue!.evidence(entry))).toEqual(batch ? [retained] : retained);
        expect(server.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
      } finally {
        resume();
        await pending?.catch(() => {});
        rpcSpy?.mockRestore();
        host.setWriterFence(() => true);
        await host.release();
      }
    });

    test.each([false, true])("a canonical validation deadline retains an exact completed item and rejects observed conflicts (conflicting peer=%s)", async conflictingPeer => {
      const threadId = "proof-deadline-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      const host = await CodexAppServerHost.start({ cwd: "/repo", requestTimeoutMs: 5000, eventStore: store, spawnProcess: fakeSpawn(server) });
      let restoreClock: (() => void) | undefined;
      let restoreProof: (() => void) | undefined;
      try {
        const entry = queueEntry(threadId);
        const peer = queueEntry(threadId, { operationId: "conflicting-peer" });
        peer.entryId = peer.clientUserMessageId = "conflicting-peer";
        const entries = conflictingPeer ? [entry, peer] : [entry];
        const users = [];
        for (const candidate of entries) {
          candidate.versions[0]!.input = await host.nativeQueue!.prepare(candidate, candidate.versions[0]!);
          const user = { type: "userMessage", id: `deadline-${candidate.entryId}`, clientId: candidate.clientUserMessageId, content: candidate.versions[0]!.input };
          users.push(user);
          server.notify("item/completed", { threadId, turnId: "deadline-turn", item: user });
        }
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === entries.length, "completed items were not retained");
        server.readTurns = [{ id: "deadline-turn", status: "completed", items: users.map((user, index) => index === 0 ? user
          : { ...user, content: [{ type: "text", text: "different canonical input" }] }) }];
        expect(await host.nativeQueue!.evidence(entry)).toMatchObject({ itemId: users[0]!.id });
        let now = Date.now();
        const clock = spyOn(Date, "now").mockImplementation(() => now);
        restoreClock = () => clock.mockRestore();
        type History = import("./codexHistoryReader").CodexDeliveryHistoryResult;
        const target = host as unknown as { nativeQueueProof(entry: NativeQueueRecord, history: History): unknown };
        const originalProof = target.nativeQueueProof.bind(host);
        let deadlineCrossed = false;
        const proof = spyOn(target, "nativeQueueProof").mockImplementation((candidate, history) => {
          const result = originalProof(candidate, history);
          if (!deadlineCrossed && result && history.state === "observed" && history.pages.length > 0) {
            deadlineCrossed = true;
            now += 5001;
          }
          return result;
        });
        restoreProof = () => proof.mockRestore();
        const result = await host.nativeQueue!.evidenceBatch!(entries);
        expect(deadlineCrossed).toBeTrue();
        expect(result).toEqual([expect.objectContaining({ threadId, clientUserMessageId: entry.clientUserMessageId,
          revision: 1, turnId: "deadline-turn", itemId: users[0]!.id, input: entry.versions[0]!.input }), ...(conflictingPeer ? [null] : [])]);
      } finally { restoreProof?.(); restoreClock?.(); await host.release(); }
    });

    async function durableQueueFixture(host: CodexAppServerHost, threadId: string) {
      const conversationId = "conversation_fixture";
      const binding = { threadId, accountId: "fixture" };
      const journal = new RuntimeJournal(path.join(metadataState, "rejected-evidence.sqlite"), { structuredHosts: true });
      journal.append({ scope: { type: "session", id: conversationId }, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "codex", sessionId: threadId }, hostKind: "codex-app-server", host: "hosted", turn: "running",
        activeTurnId: "busy-turn", accountId: "fixture", provenance: "structured", capabilities: { nativeQueue: true, steer: true, structuredAttention: true },
      } });
      journal.executeOperation({ kind: "send", operationId: "rejected-entry", idempotencyKey: "rejected-entry-key", conversationId, text: "Look at this", policy: "queue" });
      let entry = journal.nativeQueueRead(conversationId)[0]!;
      const input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
      journal.nativeQueueTransition(entry.entryId, { phase: "prepared", input });
      journal.nativeQueueTransition(entry.entryId, { phase: "acknowledged", nativeSubmissionId: "rejected-native-entry" });
      entry = journal.nativeQueueRead(conversationId)[0]!;
      const client = {
        nativeQueueRead: async (id: string) => journal.nativeQueueRead(id),
        operationStatus: async (id: string) => journal.operationResult(id),
        nativeQueueTransition: async (id: string, change: Parameters<RuntimeJournal["nativeQueueTransition"]>[1]) => journal.nativeQueueTransition(id, change),
      } as RuntimeHostClient;
      return { entry, journal, async reconcile(currentHost: CodexAppServerHost) {
        return new NativeQueueExecutor({ client, resolveHost: () => currentHost, binding: () => binding }).reconcile(conversationId);
      } };
    }

    test.each(["absent", "conflict"])("rejected evidence: replaying a rejected completed item cannot revive its proof (%s)", async scenario => {
      const threadId = "rejected-replay-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "already-rejected-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 1, "first item was not retained");
        server.readTurns = scenario === "absent" ? [] : [{ id: "consuming-turn", status: "completed", items: [{ ...item, content: [{ type: "text", text: "different canonical payload" }] }] }];
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
        server.readError = server.turnsError = "canonical history unavailable";
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
        const rejectionCount = store.load(threadId).filter(event => event.kind === "native-queue-changed" && event.evidenceRejectedFor).length;
        for (let replay = 0; replay < 3; replay++) {
          server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
          await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === replay + 2, "replayed item was not retained");
          await durable.reconcile(host);
          expect(await host.nativeQueue!.evidence(entry)).toBeNull();
          expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
        }
        expect(store.load(threadId).filter(event => event.kind === "native-queue-changed" && event.evidenceRejectedFor)).toHaveLength(rejectionCount);
        expect(server.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
        await host.release();
        const successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.readError = successor.turnsError = "canonical history unavailable";
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(successor) });
        successor.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 5, "adopted replay was not retained");
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
      } finally { durable.journal.close(); await host.release(); }
    });

    test.each(["item", "turn", "canonical"])("rejected evidence: fresh %s proof stays eligible after rejecting an old identity", async fresh => {
      const threadId = "fresh-proof-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "old-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "old-turn", item });
        await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "item was not retained");
        server.readTurns = [];
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
        const turnId = fresh === "turn" ? "fresh-turn" : "old-turn";
        const valid = fresh === "item" ? { ...item, id: "fresh-item" } : item;
        if (fresh === "canonical") {
          server.readTurns = [{ id: turnId, status: "completed", items: [valid] }];
          expect(await host.nativeQueue!.evidence(entry)).toMatchObject({ itemId: valid.id, turnId });
        }
        server.readError = server.turnsError = "canonical history unavailable";
        if (fresh !== "canonical") {
          server.notify("item/completed", { threadId, turnId, item: valid });
          await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 2, "fresh item was not retained");
        }
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toMatchObject({
          state: "delivered", proof: { itemId: valid.id, turnId, clientUserMessageId: entry.clientUserMessageId },
        });
        expect(server.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
      } finally { durable.journal.close(); await host.release(); }
    });

    test("rejected evidence: a canonical rejection invalidates validated items outside the notification window", async () => {
      const threadId = "window-rejection-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "validated-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "item was not retained");
        server.readTurns = [{ id: "consuming-turn", status: "completed", items: [item] }];
        expect(await host.nativeQueue!.evidence(entry)).toMatchObject({ itemId: item.id });
        for (let index = 0; index < 128; index++) server.notify("item/completed", {
          threadId, turnId: "other-turn", item: { type: "agentMessage", id: `other-item-${index}`, text: "Other activity" },
        });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 129, "activity did not advance the window");
        server.readTurns = [];
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
        server.readError = server.turnsError = "canonical history unavailable";
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 130, "replayed item was not retained");
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
      } finally { durable.journal.close(); await host.release(); }
    });

    test("rejected evidence: saturating the rejection fence requires canonical proof across adoption", async () => {
      const threadId = "bounded-rejection-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const directory = path.join(metadataState, "bounded-rejection-events");
      const store = new FileRuntimeEventStore(directory);
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "rejected-item-0", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        for (let index = 0; index < 129; index++) {
          server.notify("item/completed", { threadId, turnId: "consuming-turn", item: { ...item, id: `rejected-item-${index}` } });
          await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === index + 1, "item was not retained");
          expect(await host.nativeQueue!.evidence(entry)).toBeNull();
        }
        const rejectionCount = store.load(threadId).filter(event => event.kind === "native-queue-changed" && event.evidenceRejectedFor).length;
        for (let retry = 0; retry < 3; retry++) expect(await host.nativeQueue!.evidence(entry)).toBeNull();
        expect(store.load(threadId).filter(event => event.kind === "native-queue-changed" && event.evidenceRejectedFor)).toHaveLength(rejectionCount);
        server.readError = server.turnsError = "canonical history unavailable";
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        server.notify("item/completed", { threadId, turnId: "fresh-turn", item: { ...item, id: "new-item" } });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 131, "replayed items were not retained");
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
        await host.release();
        const successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.readError = successor.turnsError = "canonical history unavailable";
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: new FileRuntimeEventStore(directory), spawnProcess: fakeSpawn(successor) });
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
        successor.readError = successor.turnsError = null;
        successor.readTurns = [{ id: "consuming-turn", status: "completed", items: [item] }];
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toMatchObject({ state: "delivered", proof: { itemId: item.id } });
      } finally { durable.journal.close(); await host.release(); }
    });

    test.each(["absent", "conflict"])("rejected evidence: a canonical rejection during writer handoff survives adoption (%s)", async scenario => {
      const threadId = "rejected-handoff-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const directory = path.join(metadataState, "rejected-handoff-events");
      const store = new FileRuntimeEventStore(directory);
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      let entered!: () => void;
      const readEntered = new Promise<void>(resolve => { entered = resolve; });
      let resume!: () => void;
      const held = new Promise<void>(resolve => { resume = resolve; });
      let pending: Promise<unknown> | undefined;
      let rpcSpy: ReturnType<typeof spyOn> | undefined;
      const durable = await durableQueueFixture(host, threadId);
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "old-handoff-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "item was not retained");
        server.readTurns = scenario === "absent" ? [] : [{ id: "consuming-turn", status: "completed", items: [{ ...item, content: [{ type: "text", text: "different canonical payload" }] }] }];
        const target = host as unknown as { rpc: (method: string, params: Record<string, unknown>, timeout?: number, preserve?: boolean) => Promise<unknown> };
        const originalRpc = target.rpc.bind(host);
        rpcSpy = spyOn(target, "rpc").mockImplementation(async (method, params, timeout, preserve) => {
          const result = await originalRpc(method, params, timeout, preserve);
          if (method === "thread/turns/list") { entered(); await held; }
          return result;
        });
        pending = host.nativeQueue!.evidenceBatch!([entry]);
        await readEntered;
        host.setWriterFence(() => false);
        resume();
        expect(await pending).toEqual([null]);
        rpcSpy.mockRestore();
        await host.release();
        const successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.readError = successor.turnsError = "canonical history unavailable";
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: new FileRuntimeEventStore(directory), spawnProcess: fakeSpawn(successor) });
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
        expect(successor.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
        successor.readError = successor.turnsError = null;
        successor.readTurns = [{ id: "consuming-turn", status: "completed", items: [{ ...item, id: "fresh-canonical-item" }] }];
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toMatchObject({ state: "delivered", proof: { itemId: "fresh-canonical-item" } });
      } finally {
        resume(); await pending?.catch(() => {}); rpcSpy?.mockRestore();
        durable.journal.close(); host.setWriterFence(() => true); await host.release();
      }
    });

    test("rejected evidence: an in-flight canonical conflict dominates a replay before a later page fails", async () => {
      const threadId = "inflight-conflict-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      let rpcSpy: ReturnType<typeof spyOn> | undefined;
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "rejected-inflight-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 1, "old item was not retained");
        const target = host as unknown as { rpc: (method: string, params: Record<string, unknown>, timeout?: number, preserve?: boolean) => Promise<unknown> };
        const originalRpc = target.rpc.bind(host);
        let olderPages = 0;
        rpcSpy = spyOn(target, "rpc").mockImplementation(async (method, params, timeout, preserve) => {
          if (method !== "thread/turns/list") return originalRpc(method, params, timeout, preserve);
          if (params.cursor) {
            olderPages++;
            server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
            await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 2, "replayed item was not retained");
            throw new Error("older page transport failed");
          }
          return { data: [{ id: "consuming-turn", status: "completed", itemsView: "full", items: [{ ...item, content: [{ type: "text", text: "different canonical payload" }] }] }], nextCursor: "older-page" };
        });
        await durable.reconcile(host);
        expect(olderPages).toBe(1);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
      } finally { rpcSpy?.mockRestore(); durable.journal.close(); await host.release(); }
    });


    test("rejected evidence: a canonical rejection whose ledger append fails cannot revive after adoption", async () => {
      const threadId = "rejected-ledger-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const directory = path.join(metadataState, "rejected-ledger-events");
      const store = new FileRuntimeEventStore(directory);
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      let appendSpy: ReturnType<typeof spyOn> | undefined;
      let rejectionWrites = 0;
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "old-ledger-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed"), "item was not retained");
        server.readTurns = [{ id: "consuming-turn", status: "completed", items: [{ ...item, content: [{ type: "text", text: "different canonical payload" }] }] }];
        const originalAppend = store.append.bind(store);
        appendSpy = spyOn(store, "append").mockImplementation((id, event) => {
          if (event.kind === "native-queue-changed" && "evidenceRejectedFor" in event) {
            rejectionWrites++;
            throw new Error("injected invalidation write failure");
          }
          return originalAppend(id, event);
        });
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
        expect(rejectionWrites).toBe(1);
        await host.release();
        appendSpy.mockRestore();
        const successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.readError = successor.turnsError = "canonical history unavailable";
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: new FileRuntimeEventStore(directory), spawnProcess: fakeSpawn(successor) });
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
      } finally { appendSpy?.mockRestore(); durable.journal.close(); await host.release(); }
    });
    test.each(["canonical-first", "aged-conflict", "aged-absence"])("rejected identity survives delayed or aged notifications (%s)", async scenario => {
      const threadId = "notification-order-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const store = new MemoryEventStore();
      const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "known-conflicting-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        let count = 0;
        if (scenario !== "canonical-first") {
          server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
          for (let index = 0; index < 128; index++) server.notify("item/completed", {
            threadId, turnId: "activity-turn", item: { type: "agentMessage", id: `activity-${index}`, text: "Other activity" },
          });
          count = 129;
          await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === count, "items were not retained");
        }
        server.readTurns = scenario === "aged-absence" ? [] : [{ id: "consuming-turn", status: "completed", items: [{ ...item, content: [{ type: "text", text: "canonical payload differs" }] }] }];
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([null]);
        server.readError = server.turnsError = "canonical history unavailable";
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === count + 1, "replayed item was not retained");
        await durable.reconcile(host);
        expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
        expect(server.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
      } finally { durable.journal.close(); await host.release(); }
    });

    test("unvalidated notification overflow requires canonical proof through journal restart and adoption", async () => {
      const threadId = "observed-capacity-thread";
      const server = new FakeAppServer(threadId);
      server.paginatedHistory = true;
      const directory = path.join(metadataState, "observed-capacity-events");
      const store = new FileRuntimeEventStore(directory);
      let host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: store, spawnProcess: fakeSpawn(server) });
      const durable = await durableQueueFixture(host, threadId);
      let reopened: RuntimeJournal | undefined;
      try {
        const entry = durable.entry;
        const item = { type: "userMessage", id: "unvalidated-item", clientId: entry.clientUserMessageId, content: entry.versions[0]!.input };
        for (let index = 0; index < 128; index++) server.notify("item/completed", {
          threadId, turnId: "activity-turn", item: { ...item, id: `peer-${index}`, clientId: `peer-${index}` },
        });
        server.notify("item/completed", { threadId, turnId: "consuming-turn", item });
        await waitForCondition(() => store.load(threadId).filter(event => event.kind === "item" && event.phase === "completed").length === 129, "items were not retained");
        server.readError = server.turnsError = "canonical history unavailable";
        for (let retry = 0; retry < 3; retry++) {
          await durable.reconcile(host);
          expect(durable.journal.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
        }
        await host.release();
        durable.journal.close();
        reopened = new RuntimeJournal(path.join(metadataState, "rejected-evidence.sqlite"), { structuredHosts: true });
        const successor = new FakeAppServer(threadId);
        successor.paginatedHistory = true;
        successor.readError = successor.turnsError = "canonical history unavailable";
        host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: new FileRuntimeEventStore(directory), spawnProcess: fakeSpawn(successor) });
        const client = {
          nativeQueueRead: async (id: string) => reopened!.nativeQueueRead(id),
          operationStatus: async (id: string) => reopened!.operationResult(id),
          nativeQueueTransition: async (id: string, change: Parameters<RuntimeJournal["nativeQueueTransition"]>[1]) => reopened!.nativeQueueTransition(id, change),
        } as RuntimeHostClient;
        const executor = new NativeQueueExecutor({ client, resolveHost: () => host, binding: () => entry.binding });
        await executor.reconcile(entry.conversationId);
        expect(reopened.nativeQueueRead(entry.conversationId)[0]).toEqual(entry);
        successor.readError = successor.turnsError = null;
        successor.readTurns = [{ id: "consuming-turn", status: "completed", items: [item] }];
        expect(await host.nativeQueue!.evidence(entry)).toMatchObject({ itemId: item.id });
        successor.readError = successor.turnsError = "canonical history unavailable";
        await executor.reconcile(entry.conversationId);
        expect(reopened.nativeQueueRead(entry.conversationId)[0]).toMatchObject({ state: "delivered", proof: { itemId: item.id } });
        for (const transport of [server, successor]) {
          expect(transport.requests.some(request => ["turn/start", "turn/steer", "thread/queue/add"].includes(String(request.method)))).toBeFalse();
        }
      } finally { if (reopened) reopened.close(); else durable.journal.close(); await host.release(); }
    });

    test("an image entry the engine recorded as a data URL is proven", async () => {
      const server = new FakeAppServer("image-native-thread");
      server.userAgent = "codex_desktop_app/0.154.0 (Linux)";
      server.paginatedHistory = true;
      const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
      try {
        const bytes = Buffer.from("fixture-image-bytes");
        const { createHash } = await import("node:crypto");
        const image = {sha256: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length};
        const entry = queueEntry("image-native-thread", {images: [image]});
        entry.versions[0].input = [
          {type: "localImage", path: `/runtime-images/${image.sha256}.png`},
          {type: "text", text: "Look at this", text_elements: []},
        ];
        server.readTurns = [{id: "turn-1", status: "completed", items: [{type: "userMessage", id: "canonical-user", clientId: entry.clientUserMessageId,
          content: [{type: "image", url: `data:image/png;base64,${bytes.toString("base64")}`}, {type: "text", text: "Look at this", text_elements: []}]}]}];
        expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([expect.objectContaining({itemId: "canonical-user"})]);
      } finally { await host.release(); }
    }, 15000);
  });

  test("confirms native queue delivery and materialization across 316 turns within existing bounds", async () => {
    const server = new FakeAppServer("long-native-thread");
    server.userAgent = "codex_desktop_app/0.154.0 (Linux)";
    server.paginatedHistory = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    });
    try {
      expect(host.nativeQueue).toBeDefined();
      const entry: NativeQueueRecord = {
        entryId: "long-history-send", conversationId: "conversation_fixture",
        binding: {threadId: "long-native-thread", accountId: "fixture"},
        clientUserMessageId: "long-history-send", nativeSubmissionId: "native-submission",
        revision: 1, versions: [{revision: 1, operationId: "long-history-send", text: "Continue the authorized review", images: [], contentDigest: "fixture-digest", selectedContext: COMPACT_SELECTED, origin: { kind: "agent", role: "orchestrator" }}],
        profilePolicy: "thread-at-dispatch", state: "queued", mutationOperationId: null,
        dispatchedRevision: null, dispatchedTurnId: null, proof: null, reason: null,
      };
      entry.versions[0].input = await host.nativeQueue!.prepare(entry, entry.versions[0]);
      const preparedText = entry.versions[0].input.find((part) => part.type === "text");
      expect(preparedText?.type === "text" && preparedText.text.split("\n")[0]!.length).toBeLessThanOrEqual(96);
      const user = {type: "userMessage", id: "canonical-user", clientId: entry.clientUserMessageId, content: entry.versions[0].input};
      // Match the observed 316-turn, roughly 2,500-item / 12 MB projection.
      // The target is recent; reading unrelated history must fit the original
      // 128-response / 16 MiB bounds without creating any new model turn.
      server.readTurns = Array.from({length: 316}, (_, index) => ({
        id: `history-${index}`, status: "completed", items: [
          ...Array.from({length: 7}, (_, tool) => ({type: "commandExecution", id: `tool-${index}-${tool}`, aggregatedOutput: "x".repeat(5500)})),
          ...(index === 315 ? [user] : [{type: "agentMessage", id: `answer-${index}`, text: "Earlier answer"}]),
        ],
      }));
      expect(await host.nativeQueue!.evidence(entry)).toMatchObject({clientUserMessageId: entry.clientUserMessageId, turnId: "history-315", itemId: user.id});
      expect(await host.nativeQueue!.evidenceBatch!([entry])).toEqual([expect.objectContaining({itemId: user.id})]);
      expect(await host.sessionMaterializationEvidence(entry.clientUserMessageId)).toEqual({state: "materialized"});
      const mismatched = structuredClone(entry);
      mismatched.versions[0].input = [{type: "text", text: "Different payload"}];
      expect(await host.nativeQueue!.evidence(mismatched)).toBeNull();
      const foreign = {...entry, binding: {...entry.binding, threadId: "foreign-thread"}};
      expect(await host.nativeQueue!.evidence(foreign)).toBeNull();
      (server.readTurns[315] as {items: unknown[]}).items.pop();
      expect(await host.nativeQueue!.evidence(entry)).toBeNull();
      expect(server.requests.some(r => r.method === "turn/start" || r.method === "turn/steer" || r.method === "thread/queue/add")).toBeFalse();
      expect((await host.send({id: "fresh-long-history-message", text: "A fresh authorized message"})).outcome).toBe("turn-started");
    } finally { await host.release(); }
  }, 15000);

  test("native-history transport refusals never authorize a first delivery", async () => {
    const server = new FakeAppServer("refused-first-thread");
    server.paginatedHistory = true;
    server.readError = "permission denied";
    const host = await CodexAppServerHost.start({
      cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    });
    try {
      await expect(host.send({ id: "refused-first", text: "hello" }))
        .rejects.toThrow("Codex canonical history is unavailable: transport");
      expect(server.requests.some(request => request.method === "turn/start" || request.method === "turn/steer")).toBeFalse();
    } finally { await host.release(); }
  });

  test("journal first-dispatch evidence avoids a cold history scan while retaining collision checks", async () => {
    const server = new FakeAppServer("journal-first-thread");
    server.paginatedHistory = true;
    const host = await CodexAppServerHost.start({cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server)});
    server.readError = "history transport is unavailable";
    try {
      await expect(host.send({id: "wrong-binding", text: "hello"}, {operationId: "different", writerClaim: "owner:1", firstDispatch: true}))
        .rejects.toThrow("Codex canonical history is unavailable");
      expect(server.requests.some(request => request.method === "turn/start")).toBeFalse();
      const input = {id: "fresh-authorized", text: "hello"};
      const proof = {operationId: input.id, writerClaim: "owner:1", firstDispatch: true as const};
      expect((await host.send(input, proof)).outcome).toBe("turn-started");
      expect((await host.send(input, proof)).outcome).toBe("turn-started");
      await expect(host.send({...input, text: "changed"}, proof)).rejects.toThrow("different payload");
      expect(server.requests.filter(request => request.method === "turn/start")).toHaveLength(1);
    } finally { await host.release(); }
  });

  test("a successful hydrated read with no turns defers to the rollout on disk (#1332)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-empty-hydration-"));
    const rollout = path.join(directory, "empty-hydration-thread.jsonl");
    const server = new FakeAppServer("empty-hydration-thread");
    server.threadPath = rollout;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-empty-hydration", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    await expect(host.sessionMaterializationEvidence("operation-empty-hydration")).resolves.toEqual({
      state: "absent",
      reason: "Codex app-server did not read back the confirmed first message",
    });
    fs.writeFileSync(rollout, `${JSON.stringify({
      timestamp: "t1",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: { type: "UserMessage", id: "item-1", client_id: "operation-empty-hydration", content: [{ type: "text", text: "hello" }] },
      },
    })}\n`);
    await expect(host.sessionMaterializationEvidence("operation-empty-hydration")).resolves.toEqual({
      state: "materialized",
    });
    await host.release();
  });

  test("rolloutTurnsFromDisk parses once per file change and refreshes on append", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-rollout-cache-"));
    const rollout = path.join(directory, "cached-thread.jsonl");
    const record = (turn: string, clientId: string) => `${JSON.stringify({
      timestamp: "t",
      type: "event_msg",
      payload: { type: "item_completed", turn_id: turn, item: { type: "UserMessage", id: clientId, client_id: clientId, content: [] } },
    })}\n`;
    fs.writeFileSync(rollout, record("turn-1", "first"));
    const initial = rolloutTurnsFromDisk(rollout);
    expect(initial.length).toBe(1);
    /* A caller mutating its returned page must not poison later reads. */
    initial.pop();
    expect(rolloutTurnsFromDisk(rollout).length).toBe(1);
    fs.appendFileSync(rollout, record("turn-2", "second"));
    const refreshed = rolloutTurnsFromDisk(rollout);
    expect(refreshed.length).toBe(2);
    expect((refreshed[1] as { id?: string }).id).toBe("turn-2");
  });

  test("a rollout on disk outranks the engine's not-materialized answer (#1332)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-disk-outranks-"));
    const rollout = path.join(directory, "disk-outranks-thread.jsonl");
    const server = new FakeAppServer("disk-outranks-thread");
    server.threadPath = rollout;
    server.readError = "thread disk-outranks-thread is not materialized yet; includeTurns is unavailable before first user message";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-disk-outranks", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    await expect(host.sessionMaterializationEvidence("operation-disk-outranks")).resolves.toEqual({
      state: "absent",
      reason: "Codex app-server has not materialized the confirmed first message yet",
    });
    fs.writeFileSync(rollout, `${JSON.stringify({
      timestamp: "t1",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: { type: "UserMessage", id: "item-1", client_id: "operation-disk-outranks", content: [{ type: "text", text: "hello" }] },
      },
    })}\n`);
    await expect(host.sessionMaterializationEvidence("operation-disk-outranks")).resolves.toEqual({
      state: "materialized",
    });
    await host.release();
  });

  test("fails materialization only after the confirmed first turn ends without a session", async () => {
    const server = new FakeAppServer("failed-materialization-thread");
    server.readError = "thread failed-materialization-thread is not materialized yet; includeTurns is unavailable before first user message";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-materialization", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    await expect(host.sessionMaterializationEvidence("operation-materialization")).resolves.toEqual({
      state: "absent",
      reason: "Codex app-server has not materialized the confirmed first message yet",
    });

    server.notify("turn/completed", {
      threadId: "failed-materialization-thread",
      turn: { id: "turn-1", status: "completed" },
    });
    await expect(host.sessionMaterializationEvidence("operation-materialization")).resolves.toEqual({
      state: "failed",
      reason: "Codex app-server completed the confirmed first turn without materializing its session",
    });
    await host.release();
  });

  test("classifies a terminal thread/read rejection as failed materialization evidence", async () => {
    const server = new FakeAppServer("rejected-materialization-thread");
    server.readError = "thread rejected-materialization-thread not found";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    await expect(host.sessionMaterializationEvidence("operation-rejected")).resolves.toMatchObject({
      state: "failed",
      reason: expect.stringContaining("thread rejected-materialization-thread not found"),
    });
    await host.release();
  });

  test("keeps a transient thread/read rejection inconclusive", async () => {
    const server = new FakeAppServer("transient-materialization-thread");
    server.readError = "service temporarily unavailable";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    await expect(host.sessionMaterializationEvidence("operation-transient")).resolves.toMatchObject({
      state: "unavailable",
      reason: expect.stringContaining("service temporarily unavailable"),
    });
    await host.release();
  });

  test("confirms the persisted first message from thread/read materialization evidence", async () => {
    const server = new FakeAppServer("materialized-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-materialized", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    server.readTurns = [{
      id: "turn-1",
      status: "inProgress",
      items: [{ type: "userMessage", clientId: "operation-materialized", content: [{ type: "text", text: "hello" }] }],
    }];
    await expect(host.sessionMaterializationEvidence("operation-materialized")).resolves.toEqual({
      state: "materialized",
    });
    await host.release();
  });

  test("a paginated thread that refuses hydration still proves materialization from the rollout on disk (#1332)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-paginated-evidence-"));
    const rollout = path.join(directory, "paginated-evidence-thread.jsonl");
    const server = new FakeAppServer("paginated-evidence-thread");
    server.threadPath = rollout;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-paginated", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    server.hydratedReadError = "list_turns is not supported yet";
    fs.writeFileSync(rollout, `${JSON.stringify({
      timestamp: "t1",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: { type: "UserMessage", id: "item-1", client_id: "operation-paginated", content: [{ type: "text", text: "hello" }] },
      },
    })}\n`);
    await expect(host.sessionMaterializationEvidence("operation-paginated")).resolves.toEqual({
      state: "materialized",
    });
    expect(server.requests.filter((request) => request.method === "thread/turns/list")).toHaveLength(1);
    const fallbackRead = server.requests.findLast((request) => request.method === "thread/read");
    expect((fallbackRead?.params as { includeTurns?: boolean }).includeTurns).toBeUndefined();
    await host.release();
  });

  test("the disk fallback still reports an absent first message (#1332)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-paginated-absent-"));
    const rollout = path.join(directory, "paginated-absent-thread.jsonl");
    const server = new FakeAppServer("paginated-absent-thread");
    server.threadPath = rollout;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "operation-paginated-absent", text: "hello" })).toEqual({
      outcome: "turn-started",
      turnId: "turn-1",
    });
    server.hydratedReadError = "list_turns is not supported yet";
    fs.writeFileSync(rollout, `${JSON.stringify({
      timestamp: "t1",
      type: "event_msg",
      payload: { type: "item_completed", turn_id: "turn-1", item: { type: "AgentMessage", id: "item-2", text: "working" } },
    })}\n`);
    await expect(host.sessionMaterializationEvidence("operation-paginated-absent")).resolves.toEqual({
      state: "absent",
      reason: "Codex app-server did not read back the confirmed first message",
    });
    await host.release();
  });

  test("closes an unresolved ledger turn when resume reports idle", async () => {
    const eventStore = new MemoryEventStore();
    eventStore.append("crashed-turn", { kind: "turn-started", turnId: "turn-active", seq: 1 });
    eventStore.append("crashed-turn", { kind: "session-status", status: "active", seq: 2 });
    const server = new FakeAppServer("crashed-turn", "crashed-turn", false, [], { type: "idle" });
    const host = await CodexAppServerHost.adopt("crashed-turn", {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 2,
      spawnProcess: fakeSpawn(server),
    });
    const replay = host.attach(2)[Symbol.asyncIterator]();
    expect((await replay.next()).value).toEqual({ kind: "turn-ended", turnId: "turn-active", status: "error", seq: 3 });
    expect((await replay.next()).value).toEqual({ kind: "session-status", status: "idle", seq: 4 });
    expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
    await host.release();
  });

  test("completes partially recorded ledger history from the resume response", async () => {
    const eventStore = new MemoryEventStore();
    eventStore.append("completed-after-crash", { kind: "turn-started", turnId: "crashed-turn", seq: 1 });
    const persistedItem = { type: "agentMessage", id: "response-item", text: "persisted response" };
    const server = new FakeAppServer("completed-after-crash", "completed-after-crash", false, [{
      id: "crashed-turn",
      status: "completed",
      items: [persistedItem],
    }], { type: "idle" });
    const host = await CodexAppServerHost.adopt("completed-after-crash", {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 1,
      spawnProcess: fakeSpawn(server),
    });
    const replay = host.attach(1)[Symbol.asyncIterator]();
    expect((await replay.next()).value).toEqual({
      kind: "item",
      turnId: "crashed-turn",
      item: persistedItem,
      phase: "completed",
      seq: 2,
    });
    expect((await replay.next()).value).toEqual({
      kind: "turn-ended",
      turnId: "crashed-turn",
      status: "completed",
      seq: 3,
    });
    expect((await replay.next()).value).toEqual({ kind: "session-status", status: "idle", seq: 4 });
    expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
    await host.release();
  });

  test("adopts a paginated thread that refuses full-history resume (#1332)", async () => {
    const eventStore = new MemoryEventStore();
    eventStore.append("paginated-resume-thread", { kind: "turn-started", turnId: "crashed-turn", seq: 1 });
    const persistedItem = { type: "agentMessage", id: "response-item", text: "persisted response" };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-paginated-resume-"));
    const rollout = path.join(directory, "paginated-resume-thread.jsonl");
    fs.writeFileSync(rollout, `${JSON.stringify({
      timestamp: "t1",
      type: "event_msg",
      payload: { type: "item_completed", turn_id: "crashed-turn", item: persistedItem },
    })}\n${JSON.stringify({
      timestamp: "t2",
      type: "event_msg",
      payload: { type: "turn_completed", turn_id: "crashed-turn" },
    })}\n`);
    const server = new FakeAppServer("paginated-resume-thread", "paginated-resume-thread", false, [], { type: "idle" });
    server.threadPath = rollout;
    server.paginatedResume = true;
    const host = await CodexAppServerHost.adopt("paginated-resume-thread", {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 1,
      spawnProcess: fakeSpawn(server),
    });
    const replay = host.attach(1)[Symbol.asyncIterator]();
    expect((await replay.next()).value).toEqual({
      kind: "item",
      turnId: "crashed-turn",
      item: persistedItem,
      phase: "completed",
      seq: 2,
    });
    expect((await replay.next()).value).toEqual({
      kind: "turn-ended",
      turnId: "crashed-turn",
      status: "completed",
      seq: 3,
    });
    const resumes = server.requests.filter((request) => request.method === "thread/resume");
    expect(resumes.length).toBe(2);
    expect((resumes[1]!.params as { excludeTurns?: boolean }).excludeTurns).toBeTrue();
    expect(server.requests.filter((request) => request.method === "thread/turns/list")).toHaveLength(1);
    expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
    await host.release();
  });

  test.each(["pending-tool", "completed-during-resume", "buffered-stale-start", "silent-history"])("adopted silence uses native tool state and original progress: %s", async mode => {
    const threadId = `silence-adoption-${mode}`, turnId = "active-turn";
    const base = Date.parse("2026-11-01T00:00:00Z");
    let now = base, deadline: (() => Promise<void>) | undefined;
    const prior = new TurnSilence({ engine: "codex", artifactPath: () => null,
      state: () => ({ sessionKey: threadId, activeTurnRef: turnId, status: "active", pendingAttention: [] }) as unknown as HostState,
      current: () => true, expire: () => {}, hold: () => {} }, { now: () => now, schedule: () => () => {} });
    prior.observe({ kind: "turn-started", turnId }); prior.stop();
    const pending = { type: "commandExecution", id: "owned-command", command: "fixture command", status: "inProgress" };
    const item = mode === "silent-history" ? { type: "agentMessage", id: "old-output", text: "earlier answer fragment" }
      : mode === "buffered-stale-start" ? { ...pending, status: "completed" } : pending;
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    eventStore.append(threadId, { kind: "item", turnId, phase: "completed", item, seq: 2 });
    const server = new FakeAppServer(threadId, threadId, false, [{ id: turnId, status: "inProgress", items: [item] }],
      { type: "active", activeFlags: ["running"] }, mode === "completed-during-resume"
        ? { method: "item/completed", params: { threadId, turnId, completedAtMs: base + 600_000, item: { ...pending, status: "completed" } } }
        : mode === "buffered-stale-start"
          ? { method: "item/started", params: { threadId, turnId, startedAtMs: base + 540_000, item: pending } } : null);
    now += 10 * 60_000;
    const host = await CodexAppServerHost.adopt(threadId, { cwd: metadataState, eventStore, initialEventCursor: 2, spawnProcess: fakeSpawn(server),
      turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => { if (deadline === callback) deadline = undefined; }; } } });
    try {
      expect(deadline).toBeFunction();
      if (mode === "pending-tool") {
        now += 2 * TURN_SILENCE_MS; await deadline!();
        expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
        server.notify("item/completed", { threadId, turnId, item: { ...pending, status: "completed" } });
        await waitForCondition(() => eventStore.load(threadId).some(event => event.kind === "item"
          && (event.item as { status?: string }).status === "completed"), "native tool completion");
        now += TURN_SILENCE_MS;
      } else if (mode === "completed-during-resume" || mode === "buffered-stale-start") {
        await deadline!(); now += TURN_SILENCE_MS;
      } else now = base + TURN_SILENCE_MS + 31_000;
      await deadline!();
      expect(await host.health()).toMatchObject({ status: "dead" });
      expect(eventStore.load(threadId).some(event => event.kind === "item"
        && (event.item as { reason?: string }).reason === "turn-silence-timeout")).toBe(true);
    } finally { await host.release(); }
  });

  test.each(["snapshot", "ledger-start", "buffered-start", "buffered-completion"])("adopted native sleep uses the authoritative item: %s", async source => {
    const threadId = `sleep-adoption-${source}`, turnId = "active-turn";
    const base = Date.parse("2026-11-01T00:00:00Z");
    const durationMs = 3_100_000, completedAtMs = base + 600_000;
    let now = base, check: (() => Promise<void>) | undefined;
    const prior = new TurnSilence({ engine: "codex", artifactPath: () => null,
      state: () => ({ sessionKey: threadId, activeTurnRef: turnId, status: "active", pendingAttention: [] }) as unknown as HostState,
      current: () => true, expire: () => {}, hold: () => {} }, { now: () => now, schedule: () => () => {} });
    prior.observe({ kind: "turn-started", turnId }); prior.stop();
    const wireItem = { type: "sleep", id: "native-sleep", durationMs };
    const eventStore = new class extends MemoryEventStore {
      append(id: string, event: RuntimeEvent): void {
        super.append(id, event);
        if (source === "buffered-start" && event.kind === "item" && event.phase === "started" && event.codexSilence) now += 300_000;
      }
    }();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    if (source === "ledger-start") eventStore.append(threadId, {
      kind: "item", turnId, phase: "started", item: wireItem, seq: 2, accountingAt: new Date(base).toISOString(),
    });
    const items = source === "snapshot" || source === "buffered-completion" ? [wireItem] : [];
    const buffered = source === "buffered-start" ? { method: "item/started", params: { threadId, turnId, startedAtMs: base, item: wireItem } }
      : source === "buffered-completion" ? { method: "item/completed", params: { threadId, turnId, completedAtMs, item: wireItem } }
      : null;
    const server = new FakeAppServer(threadId, threadId, false, [
      { id: "completed-turn", status: "completed", items: [{ type: "sleep", id: "past-sleep", durationMs: CODEX_SLEEP_MAX_MS }] },
      { id: turnId, status: "inProgress", items },
    ],
      { type: "active", activeFlags: ["running"] }, buffered);
    now = completedAtMs;
    const host = await CodexAppServerHost.adopt(threadId, { cwd: metadataState, eventStore, spawnProcess: fakeSpawn(server),
      pidAlive: () => false, signalProcess: () => {}, readProtocolVersion: () => "0.174.0",
      turnSilence: { now: () => now, schedule: callback => { check = callback; return () => { if (check === callback) check = undefined; }; } } });
    try {
      const deadline = source === "buffered-completion" ? completedAtMs + TURN_SILENCE_MS
        : completedAtMs + durationMs + CODEX_SLEEP_GRACE_MS;
      now = deadline - 1;
      await check!();
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
      now = deadline;
      await check!();
      expect(await host.health()).toMatchObject({ status: "dead" });
      expect(eventStore.load(threadId)).toContainEqual(expect.objectContaining({
        kind: "item", item: expect.objectContaining({ reason: TURN_SILENCE_REASON, lastItemKind: "sleep" }),
      }));
    } finally { await host.release(); }
  });

  test.each([
    ["started", -3_600_000], ["started", 3_600_000], ["completed", 3_600_000], ["history", 0],
  ] as const)("adoption handles a bare base-version sleep ledger item: %s after a %d ms clock step", async (source, step) => {
    const threadId = `legacy-sleep-adoption-${source}-${step}`, turnId = "active-turn";
    const base = Date.parse("2026-11-01T00:00:00Z");
    const received = base + 60_000, completed = received + 60_000, durationMs = 1_800_000;
    let now = base, elapsed = 10_000, check: (() => Promise<void>) | undefined;
    const turnSilence = {
      now: () => now,
      elapsedClock: { bootEpoch: "fixture-boot", now: () => elapsed },
      schedule: (callback: () => Promise<void>) => { check = callback; return () => { if (check === callback) check = undefined; }; },
    };
    const prior = new TurnSilence({ engine: "codex", artifactPath: () => null,
      state: () => ({ sessionKey: threadId, activeTurnRef: turnId, status: "active", pendingAttention: [] }) as unknown as HostState,
      current: () => true, expire: () => {}, hold: () => {} }, { now: () => now, schedule: turnSilence.schedule });
    prior.observe({ kind: "turn-started", turnId }); prior.stop();
    const item = { type: "sleep", id: "legacy-sleep", durationMs };
    const eventStore = new FileRuntimeEventStore(path.join(metadataState, "legacy-sleep-ledger"));
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    eventStore.append(threadId, {
      kind: "item", turnId, phase: "started", item, seq: 2,
      ...(source !== "history" ? { accountingAt: new Date(received).toISOString() } : {}),
    });
    if (source !== "started") eventStore.append(threadId, {
      kind: "item", turnId, phase: "completed", item, seq: 3,
      ...(source === "completed" ? { accountingAt: new Date(completed).toISOString() } : {}),
    });
    const server = new FakeAppServer(threadId, threadId, false, [{ id: turnId, status: "inProgress", items: source === "history" ? [] : [item] }],
      { type: "active", activeFlags: ["running"] });
    elapsed += received - base + 300_000;
    now = received + 300_000 + step;
    const host = await CodexAppServerHost.adopt(threadId, { cwd: metadataState, eventStore, spawnProcess: fakeSpawn(server),
      pidAlive: () => false, signalProcess: () => {}, readProtocolVersion: () => "0.174.0", turnSilence });
    try {
      expect(turnSilenceProgress("codex", threadId, turnId)).toBe(source === "history" ? base : now);
      const deadline = source === "started" ? elapsed + durationMs + CODEX_SLEEP_GRACE_MS
        : source === "completed" ? elapsed + TURN_SILENCE_MS : 10_000 + TURN_SILENCE_MS + 30_000;
      now += deadline - 1 - elapsed;
      elapsed = deadline - 1;
      await check!();
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
      now++;
      elapsed++;
      await check!();
      expect(await host.health()).toMatchObject({ status: "dead" });
      expect(eventStore.load(threadId)).toContainEqual(expect.objectContaining({
        kind: "item", item: expect.objectContaining({ reason: TURN_SILENCE_REASON, lastItemKind: source === "history" ? null : "sleep" }),
      }));
    } finally { await host.release(); }
  });

  test.each(["agentMessage", "reasoning"])("fresh buffered %s output renews a recorded turn and updates its stop receipt", async kind => {
    const threadId = `silence-adoption-buffered-model-output-${kind}`, turnId = "active-turn";
    const base = Date.parse("2026-11-01T00:00:00Z");
    let now = base, check: (() => Promise<void>) | undefined;
    const turnSilence = {
      now: () => now,
      schedule: (callback: () => Promise<void>) => { check = callback; return () => { if (check === callback) check = undefined; }; },
    };
    const prior = new TurnSilence({ engine: "codex", artifactPath: () => null,
      state: () => ({ sessionKey: threadId, activeTurnRef: turnId, status: "active", pendingAttention: [] }) as unknown as HostState,
      current: () => true, expire: () => {}, hold: () => {} }, turnSilence);
    prior.observe({ kind: "turn-started", turnId });
    prior.observe({ kind: "item", turnId, phase: "completed", item: { type: "sleep", id: "settled-sleep", durationMs: 60_000 } });
    prior.stop();
    const item = { type: "agentMessage", id: "buffered-answer", text: "" };
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    const frames = kind === "agentMessage" ? [
        { method: "item/started", params: { threadId, turnId, startedAtMs: base + 600_000, item } },
        { method: "item/agentMessage/delta", params: { threadId, turnId, itemId: item.id, delta: "Working" } },
      ] : [{ method: "item/reasoning/textDelta", params: { threadId, turnId, itemId: "thought", contentIndex: 0, delta: "Working" } }];
    const server = new FakeAppServer(threadId, threadId, false, [{ id: turnId, status: "inProgress", items: [] }],
      { type: "active", activeFlags: ["running"] }, frames);
    now = base + 600_000;
    const host = await CodexAppServerHost.adopt(threadId, { cwd: metadataState, eventStore, spawnProcess: fakeSpawn(server),
      shutdownGraceMs: 1, pidAlive: () => true, processIdentity: () => "fixture-buffered-output", signalProcess: (_pid, signal) => server.kill(signal),
      readProtocolVersion: () => "0.174.0", turnSilence });
    try {
      const owner = (await host.health()).exitProcess;
      expect(eventStore.load(threadId).filter(event => (event.kind === "delta" || event.kind === "item")
        && event.codexSilence?.output)).toHaveLength(1);
      expect(turnSilenceProgress("codex", threadId, turnId)).toBe(now);
      const deadline = now + TURN_SILENCE_MS;
      now = deadline - 1;
      await check!();
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
      now = deadline;
      await check!();
      expect(await host.health()).toMatchObject({ status: "dead" });
      await host.release();
      expect(readHostExit(owner)?.stop).toMatchObject({ path: "codex-host-fault", reason: TURN_SILENCE_REASON, lastItemKind: kind });
    } finally { await host.release(); }
  });

  test("a buffered delta survives append before checkpoint and renews the watchdog once", async () => {
    const threadId = "silence-adoption-after-delta-append", turnId = "active-turn";
    const base = Date.parse("2026-11-01T00:00:00Z");
    const outputAt = 600_000;
    let tick = 0, check: (() => Promise<void>) | undefined;
    const turnSilence = {
      now: () => base + tick, elapsedClock: { bootEpoch: "fixture-boot", now: () => tick + 10_000 },
      schedule: (callback: () => Promise<void>) => { check = callback; return () => { if (check === callback) check = undefined; }; },
    };
    const prior = new TurnSilence({ engine: "codex", artifactPath: () => null,
      state: () => ({ sessionKey: threadId, activeTurnRef: turnId, status: "active", pendingAttention: [] }) as unknown as HostState,
      current: () => true, expire: () => {}, hold: () => {} }, turnSilence);
    prior.observe({ kind: "turn-started", turnId });
    prior.observe({ kind: "item", turnId, phase: "completed", item: { type: "sleep", id: "settled-sleep", durationMs: 60_000 } });
    prior.stop();
    const directory = path.join(metadataState, "native-output-ledger");
    class InterruptedStore extends FileRuntimeEventStore {
      append(id: string, event: RuntimeEvent): void {
        super.append(id, event);
        if (event.kind === "delta") throw new Error("fixture interruption after durable delta append");
      }
    }
    const interrupted = new InterruptedStore(directory);
    interrupted.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    const frame = { method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "answer", delta: "Working" } };
    const adopt = (eventStore: RuntimeEventStore, observeStop = false) => {
      const server = new FakeAppServer(threadId, threadId, false, [{ id: turnId, status: "inProgress", items: [] }],
        { type: "active", activeFlags: ["running"] }, frame);
      return CodexAppServerHost.adopt(threadId, {
        cwd: metadataState, eventStore, readProtocolVersion: () => "0.174.0", spawnProcess: fakeSpawn(server),
        shutdownGraceMs: 1, pidAlive: () => observeStop, processIdentity: () => "fixture-buffered-delta-recovery",
        signalProcess: (_pid, signal) => { if (observeStop) server.kill(signal); }, turnSilence,
      });
    };
    tick = outputAt;
    await expect(adopt(interrupted)).rejects.toThrow("Codex app-server host is unavailable");
    expect(turnSilenceProgress("codex", threadId, turnId)).toBe(base);
    const store = new FileRuntimeEventStore(directory);
    expect(store.load(threadId).at(-1)).toMatchObject({ kind: "delta", turnId, text: "Working",
      codexSilence: { wallAt: base + outputAt, elapsedAt: outputAt + 10_000, bootEpoch: "fixture-boot", output: true } });
    tick += 60_000;
    const recovered = await adopt(store);
    try {
      expect(turnSilenceProgress("codex", threadId, turnId)).toBe(base + outputAt);
      expect(store.load(threadId).filter(event => event.kind === "delta")).toHaveLength(1);
    } finally { await recovered.release(); }
    tick += 60_000;
    const host = await adopt(store, true);
    try {
      const owner = (await host.health()).exitProcess;
      expect(store.load(threadId).filter(event => event.kind === "delta")).toHaveLength(1);
      expect(turnSilenceProgress("codex", threadId, turnId)).toBe(base + outputAt);
      tick = outputAt + TURN_SILENCE_MS - 1;
      await check!();
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
      tick++;
      await check!();
      expect(await host.health()).toMatchObject({ status: "dead" });
      await host.release();
      expect(readHostExit(owner)?.stop).toMatchObject({ path: "codex-host-fault", reason: TURN_SILENCE_REASON, lastItemKind: "agentMessage" });
    } finally { await host.release(); }
  });

  test("a second adoption restores an appended native sleep after the first exits before checkpointing", async () => {
    const threadId = "sleep-adoption-after-append", turnId = "active-turn";
    const base = Date.parse("2026-11-01T00:00:00Z");
    const durationMs = 1_800_000;
    let wall = base, elapsed = 10_000, check: (() => Promise<void>) | undefined;
    const turnSilence = {
      now: () => wall, elapsedClock: { bootEpoch: "fixture-boot", now: () => elapsed },
      schedule: (callback: () => Promise<void>) => { check = callback; return () => { if (check === callback) check = undefined; }; },
    };
    const prior = new TurnSilence({ engine: "codex", artifactPath: () => null,
      state: () => ({ sessionKey: threadId, activeTurnRef: turnId, status: "active", pendingAttention: [] }) as unknown as HostState,
      current: () => true, expire: () => {}, hold: () => {} }, turnSilence);
    prior.observe({ kind: "turn-started", turnId });
    prior.stop();
    const directory = path.join(metadataState, "native-sleep-ledger");
    const item = { type: "sleep", id: "native-sleep", durationMs };
    class InterruptedStore extends FileRuntimeEventStore {
      append(id: string, event: RuntimeEvent): void {
        super.append(id, event);
        if (event.kind === "item" && event.phase === "started" && (event.item as { type?: string }).type === "sleep") {
          throw new Error("fixture interruption after durable sleep append");
        }
      }
    }
    const interruptedStore = new InterruptedStore(directory);
    interruptedStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    // A replayed terminal item lacks native observation provenance.
    interruptedStore.append(threadId, { kind: "item", turnId, phase: "completed", seq: 2, item });
    wall += 60_000;
    elapsed += 60_000;
    const startedAtMs = wall;
    const snapshot = [{ id: turnId, status: "inProgress", items: [] }];
    const status = { type: "active", activeFlags: ["running"] };
    const first = new FakeAppServer(threadId, threadId, false, snapshot, status,
      { method: "item/started", params: { threadId, turnId, startedAtMs, item } });
    const adopt = (server: FakeAppServer, eventStore: RuntimeEventStore) => CodexAppServerHost.adopt(threadId, {
      cwd: metadataState, eventStore, spawnProcess: fakeSpawn(server), readProtocolVersion: () => "0.174.0",
      pidAlive: () => false, signalProcess: () => {}, turnSilence,
    });
    await expect(adopt(first, interruptedStore)).rejects.toThrow("Codex app-server host is unavailable");
    expect(turnSilenceProgress("codex", threadId, turnId)).toBe(base);
    const store = new FileRuntimeEventStore(directory);
    const appended = store.load(threadId).at(-1);
    expect(appended).toMatchObject({ kind: "item", phase: "started", item: { ...item, startedAtMs },
      codexSilence: { wallAt: startedAtMs, elapsedAt: 70_000, bootEpoch: "fixture-boot" } });
    expect(appended?.kind === "item" ? appended.accountingAt : null).toBeUndefined();

    elapsed += 300_000;
    wall += 3_900_000;
    const host = await adopt(new FakeAppServer(threadId, threadId, false, snapshot, status), store);
    try {
      const deadline = elapsed + durationMs + CODEX_SLEEP_GRACE_MS;
      const advanceTo = (target: number) => { wall += target - elapsed; elapsed = target; };
      advanceTo(deadline - 1);
      await check!();
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
      advanceTo(deadline);
      await check!();
      expect(await host.health()).toMatchObject({ status: "dead" });
    } finally { await host.release(); }
  });

  test("restores the resumed active turn after a dead ledger", async () => {
    const eventStore = new MemoryEventStore();
    eventStore.append("active-after-crash", { kind: "turn-started", turnId: "stale-turn", seq: 1 });
    eventStore.append("active-after-crash", { kind: "session-status", status: "dead", seq: 2 });
    const server = new FakeAppServer("active-after-crash", "active-after-crash", false, [{
      id: "resumed-turn",
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["running"] });
    const host = await CodexAppServerHost.adopt("active-after-crash", {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 2,
      spawnProcess: fakeSpawn(server),
    });
    const replay = host.attach(2)[Symbol.asyncIterator]();
    expect((await replay.next()).value).toEqual({ kind: "turn-started", turnId: "resumed-turn", seq: 3 });
    expect((await replay.next()).value).toEqual({
      kind: "session-status",
      status: "active",
      activeFlags: ["running"],
      seq: 4,
    });
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "resumed-turn" });
    expect(await host.send({ id: "steer-resumed", text: "continue", expectedTurnId: "resumed-turn" }))
      .toEqual({ outcome: "steered", turnId: "resumed-turn" });
    await host.interrupt("resumed-turn");
    expect(server.requests.some((request) => request.method === "turn/start")).toBeFalse();
    expect(server.requests.find((request) => request.method === "turn/steer")?.params)
      .toMatchObject({ expectedTurnId: "resumed-turn" });
    expect(server.requests.find((request) => request.method === "turn/interrupt")?.params)
      .toMatchObject({ turnId: "resumed-turn" });
    await host.release();
  });

  test("retains unowned ledger attention during adoption and preserves resumed active flags", async () => {
    const eventStore = new MemoryEventStore();
    eventStore.append("crashed-attention", {
      kind: "attention",
      id: "item/commandExecution/requestApproval:approval-crash",
      method: "item/commandExecution/requestApproval",
      attention: { command: "date" },
      seq: 1,
    });
    const server = new FakeAppServer("crashed-attention", "crashed-attention", false, [{
      id: "approval-turn",
      status: "inProgress",
      items: [],
    }], {
      type: "active",
      activeFlags: ["waitingForApproval"],
    });
    const host = await CodexAppServerHost.adopt("crashed-attention", {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 1,
      spawnProcess: fakeSpawn(server),
    });
    const replay = host.attach(1)[Symbol.asyncIterator]();
    expect((await replay.next()).value).toEqual({ kind: "turn-started", turnId: "approval-turn", seq: 2 });
    expect((await replay.next()).value).toEqual({
      kind: "attention",
      id: "item/commandExecution/requestApproval:approval-crash",
      method: "item/commandExecution/requestApproval",
      attention: { command: "date", unowned: true },
      seq: 3,
    });
    expect((await replay.next()).value).toEqual({
      kind: "session-status",
      status: "active",
      activeFlags: ["waitingForApproval"],
      seq: 4,
    });
    expect(await host.health()).toMatchObject({
      status: "attention",
      activeTurnRef: "approval-turn",
      pendingAttention: ["item/commandExecution/requestApproval:approval-crash"],
      activeFlags: ["waitingForApproval", "native-inject", "native-turn-profile"],
    });
    await host.release();
  });

  test("preserves a live approval delivered by the resumed process", async () => {
    const server = new FakeAppServer("live-attention", "live-attention", false, [{
      id: "live-turn",
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["waitingForApproval"] }, {
      id: "live-approval",
      method: "item/commandExecution/requestApproval",
      params: { command: "date" },
    });
    const host = await CodexAppServerHost.adopt("live-attention", {
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    const attentionId = (await host.health()).pendingAttention[0]!;
    expect(await host.health()).toMatchObject({
      status: "attention",
      activeTurnRef: "live-turn",
      pendingAttention: [attentionId],
    });
    await host.answer(attentionId, { decision: "accept" });
    expect(server.requests.at(-1)).toMatchObject({ id: "live-approval", result: { decision: "accept" } });
    await host.release();
  });

  test.each([2906, 2908])("anchors pre-restore notifications after durable sequence 2907 when the registry cursor is %i", async (registryCursor) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-codex-cursor-recovery-"));
    const threadId = `cursor-recovery-${registryCursor}`;
    const ledgerPath = path.join(directory, `${encodeURIComponent(threadId)}.jsonl`);
    const durableEvents = Array.from({ length: 2_907 }, (_, index) => JSON.stringify({
      kind: "session-status",
      status: "idle",
      seq: index + 1,
    })).join("\n");
    fs.writeFileSync(ledgerPath, `${durableEvents}\n`, { mode: 0o600 });
    const eventStore = new FileRuntimeEventStore(directory);
    const diagnostics: unknown[] = [];
    const server = new FakeAppServer(threadId, threadId, false, [], { type: "idle" }, {
      id: "approval-before-restore",
      method: "item/commandExecution/requestApproval",
      params: { command: "date" },
    });

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: registryCursor,
      onEventCursorRecovery: (diagnostic) => diagnostics.push(diagnostic),
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId).slice(-3)).toEqual([
      { kind: "session-status", status: "idle", seq: 2_907 },
      {
        kind: "attention",
        id: expect.stringContaining("item/commandExecution/requestApproval:approval-before-restore:"),
        method: "item/commandExecution/requestApproval",
        attention: { command: "date", threadId, turnId: "turn-1", itemId: "item-approval-before-restore", startedAtMs: 1 },
        codexReceipt: expect.objectContaining({ identity: expect.objectContaining({ threadId, requestId: "approval-before-restore" }) }),
        seq: 2_908,
      },
      { kind: "session-status", status: "idle", seq: 2_909 },
    ]);
    expect(await host.health()).toMatchObject({
      status: "attention",
      eventCursor: 2_909,
      pendingAttention: [expect.stringContaining("item/commandExecution/requestApproval:approval-before-restore:")],
    });
    expect(diagnostics).toEqual([expect.objectContaining({
      kind: "runtime-event-cursor-recovery",
      sessionId: threadId,
      durableTailSeq: 2_907,
      registryCursor,
      chosenNextSeq: 2_908,
      action: "use-durable-tail",
    })]);
    await host.release();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("persists overlapping pre-restore lifecycle notifications exactly once after a 942-record ledger", async () => {
    const threadId = ["019f66b5", "8694", "7410", "8671", "fbec75484a86"].join("-");
    const turnId = "turn-after-942";
    const item = { type: "agentMessage", id: "item-after-942", text: "resumed response" };
    const eventStore = new MemoryEventStore();
    for (let seq = 1; seq <= 942; seq += 1) {
      eventStore.append(threadId, { kind: "session-status", status: "idle", seq });
    }
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "completed",
      items: [item],
    }], { type: "idle" }, [
      { method: "turn/started", params: { threadId, turn: { id: turnId } } },
      { method: "item/started", params: { threadId, turnId, item } },
      { method: "item/completed", params: { threadId, turnId, item } },
      { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 942,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId).slice(942)).toEqual([
      { kind: "turn-started", turnId, seq: 943 },
      { kind: "item", turnId, item, phase: "started", seq: 944, codexSilence: expect.objectContaining({ output: true }) },
      { kind: "item", turnId, item, phase: "completed", seq: 945, codexSilence: expect.objectContaining({ output: true }) },
      { kind: "turn-ended", turnId, status: "completed", seq: 946 },
      { kind: "session-status", status: "idle", seq: 947 },
    ]);
    await host.release();

    const restartCursor = eventStore.load(threadId).at(-1)!.seq;
    const replacement = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: restartCursor,
      spawnProcess: fakeSpawn(new FakeAppServer(threadId, threadId, false, [{
        id: turnId,
        status: "completed",
        items: [item],
      }], { type: "idle" })),
    });
    const lifecycle = eventStore.load(threadId).filter((event) =>
      event.kind === "turn-started" || event.kind === "item" || event.kind === "turn-ended");
    expect(lifecycle).toEqual([
      { kind: "turn-started", turnId, seq: 943 },
      { kind: "item", turnId, item, phase: "started", seq: 944, codexSilence: expect.objectContaining({ output: true }) },
      { kind: "item", turnId, item, phase: "completed", seq: 945, codexSilence: expect.objectContaining({ output: true }) },
      { kind: "turn-ended", turnId, status: "completed", seq: 946 },
    ]);
    await replacement.release();
  });

  test("a buffered completion keeps a stale active resume snapshot terminal", async () => {
    const threadId = "buffered-terminal-stale-active-snapshot";
    const turnId = "turn-completed-during-resume";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["running"] }, {
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed" } },
    });

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stale-resume-registry-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const key = { engine: "codex" as const, sessionId: threadId };
    registry.upsert({
      key,
      artifactPath: `/sessions/${threadId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:released",
        process: null,
        eventCursor: 0,
        protocolVersion: null,
        writerClaimEpoch: 7,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 7,
      claimOwner: "viewer",
      pendingAction: null,
    });
    const stopPersistence = await bindCodexHostPersistence(registry, key, host, "viewer", 7);

    expect(eventStore.load(threadId)).toEqual([
      { kind: "turn-started", turnId, seq: 1 },
      { kind: "turn-ended", turnId, status: "completed", seq: 2 },
      { kind: "session-status", status: "idle", seq: 3 },
    ]);
    expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
    expect(registry.snapshot().entries[`codex:${threadId}`]).toMatchObject({
      status: "idle",
      structuredHost: { eventCursor: 3, activeTurnRef: null },
    });

    stopPersistence();
    await host.release();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  for (const scenario of ["idle", "active", "attention", "paused", "unknown-status", "system-error", "start-during-list"]) {
    test(`native cold recovery starts only an observed idle unblocked head (${scenario})`, async () => {
      const threadId = `cold-queue-${scenario}`;
      const eventStore = new MemoryEventStore();
      if (scenario === "paused") {
        eventStore.append(threadId, { kind: "turn-started", turnId: "paused-turn", seq: 1 });
        eventStore.append(threadId, { kind: "turn-ended", turnId: "paused-turn", status: "interrupted", seq: 2 });
      }
      const server = new FakeAppServer(threadId, threadId, false,
        scenario === "active" ? [{ id: "running-turn", status: "inProgress", items: [] }] : [],
        scenario === "unknown-status" ? undefined : { type: scenario === "active" ? "active" : scenario === "system-error" ? "systemError" : "idle" },
        scenario === "attention" ? { id: "blocked-request", method: "item/commandExecution/requestApproval", params: { threadId, command: "fixture" } } : null);
      server.userAgent = "codex_desktop_app/0.159.0 (Linux)";
      server.paginatedHistory = true;
      server.nativeQueueItems = [{ id: "retained-head", clientUserMessageId: "original-client", input: [{ type: "text", text: "retained input" }] }];
      if (scenario === "start-during-list") server.nativeQueueListNotification = {
        method: "turn/started", params: { threadId, turn: { id: "auto-dispatched-turn" } },
      };
      const host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
      try {
        const starts = server.requests.filter(request => request.method === "thread/queue/start");
        expect(starts).toHaveLength(scenario === "idle" ? 1 : 0);
        expect(server.requests.filter(request => request.method === "thread/queue/add" || request.method === "turn/start")).toHaveLength(0);
        if (scenario === "idle") {
          expect(starts[0]?.params).toEqual({ threadId, queuedSubmissionId: "retained-head" });
          expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "recovered-native-turn" });
          expect(eventStore.load(threadId).filter(event => event.kind === "item")).toEqual([
            expect.objectContaining({ item: expect.objectContaining({ clientId: "original-client" }) }),
          ]);
        }
      } finally { await host.release(); }
    });
  }

  test("native cold recovery rechecks blocking attention at the queue wire boundary", async () => {
    const threadId = "cold-queue-attention-wire-fence";
    const server = new FakeAppServer(threadId, threadId, false, [], { type: "idle" });
    server.userAgent = "codex_desktop_app/0.159.0 (Linux)";
    server.paginatedHistory = true;
    server.nativeQueueItems = [{ id: "retained-head", clientUserMessageId: "original-client", input: [{ type: "text", text: "retained" }] }];
    const queueStart = NativeCodexQueue.prototype.start;
    const hasBlockingAttention = Object.getOwnPropertyDescriptor(CodexAppServerHost.prototype, "hasBlockingAttention")!;
    let attentionAppeared = false;
    Object.defineProperty(CodexAppServerHost.prototype, "hasBlockingAttention", {
      ...hasBlockingAttention,
      value: function (this: CodexAppServerHost) { return attentionAppeared || hasBlockingAttention.value!.call(this); },
    });
    NativeCodexQueue.prototype.start = function (this: NativeCodexQueue, queuedSubmissionId?: string | null, authorize?: () => void) {
      /* The initial recovery snapshot has already passed. Change the current
         control fact before NativeCodexQueue's pre-wire microtask runs. */
      attentionAppeared = true;
      return queueStart.call(this, queuedSubmissionId, authorize);
    };
    try {
      const host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
      try {
        expect(server.requests.filter(request => request.method === "thread/queue/start")).toHaveLength(0);
        expect(server.requests.filter(request => request.method === "turn/start")).toHaveLength(0);
        expect(server.nativeQueueItems.map(item => item.id)).toEqual(["retained-head"]);
      } finally { await host.release(); }
    } finally {
      NativeCodexQueue.prototype.start = queueStart;
      Object.defineProperty(CodexAppServerHost.prototype, "hasBlockingAttention", hasBlockingAttention);
    }
  });

  test("native cold recovery leaves an authoritative start refusal with the native owner", async () => {
    const threadId = "cold-queue-race-refusal";
    const server = new FakeAppServer(threadId, threadId, false, [], { type: "idle" });
    server.userAgent = "codex_desktop_app/0.154.0 (Linux)";
    server.paginatedHistory = true;
    server.nativeQueueItems = [{ id: "observed-head", clientUserMessageId: "original-client", input: [{ type: "text", text: "retained" }] }];
    server.nativeQueueStartError = "queued message no longer exists";
    server.beforeNativeQueueStart = () => { server.nativeQueueItems.shift(); };
    const host = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
    try {
      expect(server.requests.filter(request => request.method === "thread/queue/start")).toHaveLength(1);
      expect(server.requests.filter(request => request.method === "thread/queue/add" || request.method === "turn/start")).toHaveLength(0);
      expect(server.nativeQueueItems).toHaveLength(0);
      expect((await host.health()).status).toBe("idle");
    } finally { await host.release(); }
  });

  test("native cold recovery reports a refusal when the same idle head remains", async () => {
    const threadId = "cold-queue-start-refused";
    const server = new FakeAppServer(threadId, threadId, false, [], { type: "idle" });
    server.userAgent = "codex_desktop_app/0.159.0 (Linux)";
    server.paginatedHistory = true;
    server.nativeQueueItems = [{ id: "observed-head", clientUserMessageId: "original-client", input: [{ type: "text", text: "retained" }] }];
    server.nativeQueueStartError = "provider configuration refused";
    await expect(CodexAppServerHost.adopt(threadId, {
      cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    })).rejects.toThrow("provider configuration refused");
    expect(server.requests.filter(request => request.method === "thread/queue/start")).toHaveLength(1);
    expect(server.nativeQueueItems).toHaveLength(1);
  });

  for (const [failure, storage] of [["refused", "memory"], ["uncertain", "memory"], ["refused", "file"]]) test(`native cold recovery retries adoption after ${failure} start with reconciled interruption (${storage})`, async () => {
    const threadId = `cold-queue-retry-${failure}`;
    const directory = storage === "file" ? fs.mkdtempSync(path.join(os.tmpdir(), "llv-cold-retry-")) : null;
    const eventStore = directory ? new FileRuntimeEventStore(directory) : new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId: "lost-turn", seq: 1 });
    const makeServer = () => {
      const server = new FakeAppServer(threadId, threadId, false,
        [{ id: "lost-turn", status: "interrupted", items: [] }], { type: "idle" }, null,
        failure === "uncertain" ? ["thread/queue/start"] : []);
      server.userAgent = "codex_desktop_app/0.159.0 (Linux)";
      server.paginatedHistory = true;
      server.nativeQueueItems = [{ id: "retained-head", clientUserMessageId: "original-client", input: [{ type: "text", text: "retained" }] }];
      return server;
    };
    const failed = makeServer();
    if (failure === "refused") failed.nativeQueueStartError = "provider configuration refused";
    await expect(CodexAppServerHost.adopt(threadId, {
      cwd: "/repo", requestTimeoutMs: 20, eventStore, spawnProcess: fakeSpawn(failed),
    })).rejects.toThrow(failure === "refused" ? "provider configuration refused" : "Native queue mutation outcome is uncertain");
    expect(failed.requests.filter(request => request.method === "thread/queue/start")).toHaveLength(1);
    expect(eventStore.load(threadId)).toContainEqual(expect.objectContaining({ kind: "turn-ended", turnId: "lost-turn", status: "interrupted", interruptionSource: "history" }));
    const replacement = new FakeAppServer(threadId, threadId, false,
      [{ id: "lost-turn", status: "interrupted", items: [] }], { type: "idle" });
    replacement.userAgent = "codex_desktop_app/0.159.0 (Linux)";
    replacement.paginatedHistory = true;
    replacement.nativeQueueItems = structuredClone(failed.nativeQueueItems);
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo", eventStore: directory ? new FileRuntimeEventStore(directory) : eventStore, spawnProcess: fakeSpawn(replacement),
    });
    try {
      const starts = replacement.requests.filter(request => request.method === "thread/queue/start");
      expect(starts).toHaveLength(1);
      expect(starts[0]?.params).toEqual({ threadId, queuedSubmissionId: "retained-head" });
      expect(replacement.requests.filter(request => request.method === "thread/queue/add" || request.method === "turn/start")).toHaveLength(0);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "recovered-native-turn" });
    } finally {
      await host.release();
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("native cold recovery never retries an unacknowledged start", async () => {
    const threadId = "cold-queue-lost-start-reply";
    const server = new FakeAppServer(threadId, threadId, false, [], { type: "idle" }, null, ["thread/queue/start"]);
    server.userAgent = "codex_desktop_app/0.159.0 (Linux)";
    server.paginatedHistory = true;
    server.nativeQueueItems = [{ id: "observed-head", clientUserMessageId: "original-client", input: [{ type: "text", text: "retained" }] }];
    await expect(CodexAppServerHost.adopt(threadId, {
      cwd: "/repo", requestTimeoutMs: 20, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    })).rejects.toThrow("Native queue mutation outcome is uncertain");
    expect(server.requests.filter(request => request.method === "thread/queue/start")).toHaveLength(1);
    expect(server.requests.filter(request => request.method === "thread/queue/add" || request.method === "turn/start")).toHaveLength(0);
    expect(server.nativeQueueItems).toHaveLength(1);
  });

  test("a native queue turn started during resume survives its idle snapshot", async () => {
    const threadId = "queue-start-during-idle-resume";
    const turnId = "queued-turn";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId, threadId, false, [], { type: "idle" }, [
      { method: "thread/status/changed", params: { threadId, status: { type: "active", activeFlags: ["running"] } } },
      { method: "turn/started", params: { threadId, turn: { id: turnId } } },
    ]);
    server.userAgent = "codex_desktop_app/0.154.0 (Linux)";
    server.paginatedHistory = true;
    server.nativeQueueItems = [{ id: "already-dispatched-head", clientUserMessageId: "original-client", input: [{ type: "text", text: "retained" }] }];
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server),
    });
    try {
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
      expect(eventStore.load(threadId).filter(event => event.kind === "turn-ended")).toEqual([]);
      expect(server.requests.filter(request => request.method === "thread/queue/start")).toHaveLength(0);
      await host.interrupt(turnId);
      expect(server.requests.some(request => request.method === "turn/interrupt")).toBeTrue();
    } finally {
      await host.release();
    }
  });

  test("a buffered start cannot reopen a turn the resume history proves terminal", async () => {
    const threadId = "buffered-start-terminal-history";
    const turnId = "completed-before-snapshot";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId, threadId, false, [
      { id: turnId, status: "completed", items: [] },
    ], { type: "idle" }, { method: "turn/started", params: { threadId, turn: { id: turnId } } });
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server),
    });
    try {
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(eventStore.load(threadId).filter(event => event.kind === "turn-started")).toHaveLength(1);
      expect(eventStore.load(threadId).filter(event => event.kind === "turn-ended")).toEqual([
        expect.objectContaining({ turnId, status: "completed" }),
      ]);
    } finally {
      await host.release();
    }
  });

  test("a newer buffered turn survives the stale snapshot of its completed predecessor", async () => {
    const threadId = "buffered-successor-after-stale-snapshot";
    const completedTurnId = "turn-stale-snapshot";
    const activeTurnId = "turn-started-during-resume";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: completedTurnId,
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["running"] }, [
      {
        method: "turn/completed",
        params: { threadId, turn: { id: completedTurnId, status: "completed" } },
      },
      { method: "turn/started", params: { threadId, turn: { id: activeTurnId } } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId)).toEqual([
      { kind: "turn-started", turnId: completedTurnId, seq: 1 },
      { kind: "turn-ended", turnId: completedTurnId, status: "completed", seq: 2 },
      { kind: "turn-started", turnId: activeTurnId, seq: 3 },
      { kind: "session-status", status: "active", activeFlags: ["running"], seq: 4 },
    ]);
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: activeTurnId });
    await host.release();
  });

  test("deduplicates a buffered lifecycle overlap against the durable crash prefix", async () => {
    const threadId = `${["019f66b5", "8694", "7410", "8671", "fbec75484a86"].join("-")}-overlap`;
    const turnId = "turn-overlapping-942";
    const now = Date.parse("2026-11-01T00:00:00Z");
    const item = { type: "agentMessage", id: "item-overlapping-942", text: "resumed response" };
    const eventStore = new MemoryEventStore();
    for (let seq = 1; seq <= 940; seq += 1) {
      eventStore.append(threadId, { kind: "session-status", status: "idle", seq });
    }
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 941 });
    eventStore.append(threadId, { kind: "item", turnId, item, phase: "started", seq: 942 });
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "completed",
      items: [item],
    }], { type: "idle" }, [
      { method: "turn/started", params: { threadId, turn: { id: turnId } } },
      { method: "item/started", params: { threadId, turnId, item } },
      { method: "item/completed", params: { threadId, turnId, item } },
      { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 942,
      spawnProcess: fakeSpawn(server),
      turnSilence: { now: () => now },
    });

    expect(eventStore.load(threadId).slice(942)).toEqual([
      { kind: "item", turnId, item, phase: "completed", seq: 943, accountingAt: undefined,
        codexSilence: { wallAt: now, elapsedAt: now, bootEpoch: null, output: true } },
      { kind: "turn-ended", turnId, status: "completed", seq: 944 },
      { kind: "session-status", status: "idle", seq: 945 },
    ]);
    await host.release();
  });

  test("reconciles repeated buffered deltas by occurrence against the durable crash prefix", async () => {
    const threadId = "buffered-delta-overlap";
    const turnId = "buffered-delta-turn";
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    eventStore.append(threadId, { kind: "delta", turnId, text: "same fragment", seq: 2 });
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["running"] }, [
      { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "same fragment" } },
      { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "same fragment" } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 2,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId).filter((event) => event.kind === "delta")).toEqual([
      { kind: "delta", turnId, text: "same fragment", seq: 2 },
      { kind: "delta", turnId, text: "same fragment", seq: 3, codexSilence: expect.objectContaining({ output: true }) },
    ]);
    await host.release();
  });

  test("matches buffered delta overlap against the ordered durable suffix", async () => {
    const threadId = "buffered-delta-ordered-overlap";
    const turnId = "buffered-delta-ordered-turn";
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    eventStore.append(threadId, { kind: "delta", turnId, text: "first fragment", seq: 2 });
    eventStore.append(threadId, { kind: "delta", turnId, text: "second fragment", seq: 3 });
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["running"] }, [
      { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "second fragment" } },
      { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "first fragment" } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 3,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId).filter((event) => event.kind === "delta")).toEqual([
      { kind: "delta", turnId, text: "first fragment", seq: 2 },
      { kind: "delta", turnId, text: "second fragment", seq: 3 },
      { kind: "delta", turnId, text: "first fragment", seq: 4, codexSilence: expect.objectContaining({ output: true }) },
    ]);
    await host.release();
  });

  test("reactivates a dead durable turn before its buffered resumed delta", async () => {
    const threadId = "buffered-dead-turn-reactivation";
    const turnId = "buffered-resumed-turn";
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    eventStore.append(threadId, { kind: "session-status", status: "dead", seq: 2 });
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["running"] }, [
      { method: "turn/started", params: { threadId, turn: { id: turnId } } },
      { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "resumed fragment" } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 2,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId).slice(2)).toEqual([
      { kind: "turn-started", turnId, seq: 3 },
      { kind: "delta", turnId, text: "resumed fragment", seq: 4, codexSilence: expect.objectContaining({ output: true }) },
      { kind: "session-status", status: "active", activeFlags: ["running"], seq: 5 },
    ]);
    await host.release();
  });

  test("preserves buffered terminal ordering before the next resumed turn", async () => {
    const threadId = "buffered-cross-turn-order";
    const completedTurnId = "buffered-completed-turn";
    const activeTurnId = "buffered-next-turn";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId, threadId, false, [
      { id: completedTurnId, status: "completed", items: [] },
      { id: activeTurnId, status: "inProgress", items: [] },
    ], { type: "active", activeFlags: ["running"] }, [
      { method: "turn/completed", params: { threadId, turn: { id: completedTurnId, status: "completed" } } },
      { method: "turn/started", params: { threadId, turn: { id: activeTurnId } } },
      { method: "item/agentMessage/delta", params: { threadId, turnId: activeTurnId, delta: "next turn fragment" } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId)).toEqual([
      { kind: "turn-started", turnId: completedTurnId, seq: 1 },
      { kind: "turn-ended", turnId: completedTurnId, status: "completed", seq: 2 },
      { kind: "turn-started", turnId: activeTurnId, seq: 3 },
      { kind: "delta", turnId: activeTurnId, text: "next turn fragment", seq: 4, codexSilence: expect.objectContaining({ output: true }) },
      { kind: "session-status", status: "active", activeFlags: ["running"], seq: 5 },
    ]);
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: activeTurnId });
    await host.release();
  });

  /* #1284: one app-server connection carries every thread of a session tree, so
     a native sub-agent's turn streams down the same pipe as its parent's. Left
     unfiltered, the two turn ids alternate in the parent's ledger and the live
     projection opens a fresh item on every switch — the parent's answer rendered
     as a column of mid-sentence fragments. */
  test("keeps a sibling thread's interleaved turn out of the parent's stream", async () => {
    const parentThreadId = "parent-thread-stream";
    const childThreadId = "child-thread-stream";
    const parentTurnId = "turn-parent-stream";
    const childTurnId = "turn-child-stream";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(parentThreadId);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });

    server.notify("turn/started", { threadId: parentThreadId, turn: { id: parentTurnId } });
    server.notify("item/agentMessage/delta", {
      threadId: parentThreadId,
      turnId: parentTurnId,
      itemId: "parent-item",
      delta: "The parent answer ",
    });
    /* The sub-agent's whole lifecycle, interleaved delta by delta. */
    server.notify("turn/started", { threadId: childThreadId, turn: { id: childTurnId } });
    server.notify("item/agentMessage/delta", {
      threadId: childThreadId,
      turnId: childTurnId,
      itemId: "child-item",
      delta: "VERDICT",
    });
    server.notify("item/agentMessage/delta", {
      threadId: parentThreadId,
      turnId: parentTurnId,
      itemId: "parent-item",
      delta: "stays one ",
    });
    server.notify("item/agentMessage/delta", {
      threadId: childThreadId,
      turnId: childTurnId,
      itemId: "child-item",
      delta: "_HELD",
    });
    server.notify("item/completed", {
      threadId: childThreadId,
      turnId: childTurnId,
      item: { type: "agentMessage", id: "child-item", text: "VERDICT_HELD" },
    });
    server.notify("turn/completed", {
      threadId: childThreadId,
      turn: { id: childTurnId, status: "completed" },
    });
    server.notify("thread/status/changed", { threadId: childThreadId, status: { type: "idle" } });
    server.notify("item/agentMessage/delta", {
      threadId: parentThreadId,
      turnId: parentTurnId,
      itemId: "parent-item",
      delta: "continuous stream.",
    });
    await Bun.sleep(0);

    const events = eventStore.load(parentThreadId);
    expect(events.filter((event) => event.kind !== "session-status")).toEqual([
      { kind: "turn-started", turnId: parentTurnId, seq: 2, accountingAt: expect.any(String) },
      /* Each delta names the agent message it belongs to: one message is one text part. */
      { kind: "delta", turnId: parentTurnId, text: "The parent answer ", seq: 3, partKey: "parent-item", codexSilence: expect.objectContaining({ output: true }) },
      { kind: "delta", turnId: parentTurnId, text: "stays one ", seq: 4, partKey: "parent-item", codexSilence: expect.objectContaining({ output: true }) },
      { kind: "delta", turnId: parentTurnId, text: "continuous stream.", seq: 5, partKey: "parent-item", codexSilence: expect.objectContaining({ output: true }) },
    ]);
    /* The parent's own record of the delegation is untouched, and the child's
       turn neither idles the parent's session nor steals its active turn. */
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: parentTurnId });

    const live = events.reduce<RuntimeLiveTurn | null>(
      (turn, event) => event.kind === "delta"
        ? appendRuntimeLiveTurnDelta(turn, event.turnId, event.text, null, event.partKey ?? null)
        : turn,
      null,
    );
    expect(runtimeLiveTurnItems(live).map((item) => item.text))
      .toEqual(["The parent answer stays one continuous stream."]);

    server.notify("item/completed", {
      threadId: parentThreadId,
      turnId: parentTurnId,
      item: {
        type: "collabAgentToolCall",
        id: "collab-1",
        tool: "spawnAgent",
        senderThreadId: parentThreadId,
        receiverThreadIds: [childThreadId],
        status: "completed",
        agentsStates: {},
      },
    });
    await Bun.sleep(0);
    expect(eventStore.load(parentThreadId).findLast((event) => event.kind === "item"))
      .toMatchObject({ turnId: parentTurnId, item: { type: "collabAgentToolCall" } });
    await host.release();
  });

  test("skips a sibling thread's buffered frames when replaying a crash prefix", async () => {
    const threadId = "buffered-sibling-thread";
    const siblingThreadId = "buffered-sibling-child";
    const turnId = "buffered-sibling-turn";
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, { kind: "turn-started", turnId, seq: 1 });
    eventStore.append(threadId, { kind: "delta", turnId, text: "durable fragment", seq: 2 });
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "inProgress",
      items: [],
    }], { type: "active", activeFlags: ["running"] }, [
      {
        method: "item/agentMessage/delta",
        params: { threadId: siblingThreadId, turnId: "buffered-sibling-child-turn", delta: "sibling fragment" },
      },
      { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "durable fragment" } },
      { method: "item/agentMessage/delta", params: { threadId, turnId, delta: "replayed fragment" } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 2,
      spawnProcess: fakeSpawn(server),
    });

    /* The sibling frame is neither replayed nor counted: counting it would put a
       key at the head of the buffered prefix that replay never emits, breaking
       the overlap match and re-emitting the durable fragment as a duplicate. */
    expect(eventStore.load(threadId).filter((event) => event.kind === "delta")).toEqual([
      { kind: "delta", turnId, text: "durable fragment", seq: 2 },
      { kind: "delta", turnId, text: "replayed fragment", seq: 3, codexSilence: expect.objectContaining({ output: true }) },
    ]);
    await host.release();
  });

  test("keeps restored and newly issued same-RPC-id requests in distinct generations", async () => {
    const threadId = "buffered-attention-overlap";
    const attentionId = "item/commandExecution/requestApproval:buffered-approval";
    const attention = { command: "date" };
    const eventStore = new MemoryEventStore();
    eventStore.append(threadId, {
      kind: "attention",
      id: attentionId,
      method: "item/commandExecution/requestApproval",
      attention,
      seq: 1,
    });
    const server = new FakeAppServer(threadId, threadId, false, [], { type: "idle" }, {
      id: "buffered-approval",
      method: "item/commandExecution/requestApproval",
      params: attention,
    });

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 1,
      spawnProcess: fakeSpawn(server),
    });

    const newId = (await host.health()).pendingAttention.find(id => id !== attentionId)!;
    expect(newId).toStartWith(`${attentionId}:`);
    expect((await host.health()).pendingAttention).toEqual([attentionId, newId]);
    await expect(host.answer(attentionId, { decision: "accept" })).rejects.toThrow("previous host generation");
    await host.answer(newId, { decision: "accept" });
    expect((await host.health()).pendingAttention).toEqual([attentionId]);
    await host.release();
  });

  test("orders a buffered terminal-only suffix after reconstructed resume history", async () => {
    const threadId = `${["019f66b5", "8694", "7410", "8671", "fbec75484a86"].join("-")}-terminal-suffix`;
    const turnId = "turn-terminal-suffix-942";
    const item = { type: "agentMessage", id: "item-terminal-suffix-942", text: "resumed response" };
    const eventStore = new MemoryEventStore();
    for (let seq = 1; seq <= 942; seq += 1) {
      eventStore.append(threadId, { kind: "session-status", status: "idle", seq });
    }
    const server = new FakeAppServer(threadId, threadId, false, [{
      id: turnId,
      status: "completed",
      items: [item],
    }], { type: "idle" }, [
      { method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: 942,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId).slice(942)).toEqual([
      { kind: "turn-started", turnId, seq: 943 },
      { kind: "item", turnId, item, phase: "completed", seq: 944 },
      { kind: "turn-ended", turnId, status: "completed", seq: 945 },
      { kind: "session-status", status: "idle", seq: 946 },
    ]);
    await host.release();
  });

  test("a deferred completed turn cannot clear the newer resumed active turn", async () => {
    const threadId = "deferred-terminal-active-turn";
    const completedTurnId = "turn-completed-before-resume";
    const activeTurnId = "turn-active-after-resume";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId, threadId, false, [
      { id: completedTurnId, status: "completed", items: [] },
      { id: activeTurnId, status: "inProgress", items: [] },
    ], { type: "active", activeFlags: ["running"] }, [
      { method: "turn/completed", params: { threadId, turn: { id: completedTurnId, status: "completed" } } },
    ]);

    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      spawnProcess: fakeSpawn(server),
    });

    expect(eventStore.load(threadId).filter((event) =>
      event.kind === "turn-started" && event.turnId === activeTurnId)).toEqual([
      { kind: "turn-started", turnId: activeTurnId, seq: 3 },
    ]);
    expect(await host.health()).toMatchObject({
      status: "active",
      activeTurnRef: activeTurnId,
      activeFlags: ["running", "native-inject", "native-turn-profile"],
    });
    await host.release();
  });

  test("fails closed before host emission advances beyond the safe-integer cursor range", async () => {
    const threadId = "cursor-near-safe-limit";
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId);
    const host = await CodexAppServerHost.adopt(threadId, {
      cwd: "/repo",
      eventStore,
      initialEventCursor: Number.MAX_SAFE_INTEGER - 1,
      spawnProcess: fakeSpawn(server),
    });
    expect(eventStore.load(threadId)).toEqual([
      { kind: "session-status", status: "idle", seq: Number.MAX_SAFE_INTEGER },
    ]);

    server.notify("account/rateLimits/updated", { credits: "unchanged" });
    await Bun.sleep(0);

    expect(eventStore.load(threadId)).toEqual([
      { kind: "session-status", status: "idle", seq: Number.MAX_SAFE_INTEGER },
    ]);
    expect(await host.health()).toMatchObject({
      status: "dead",
      eventCursor: Number.MAX_SAFE_INTEGER,
    });
    await host.release();
  });

  test("parses generated-schema thread status notifications", async () => {
    const server = new FakeAppServer("status-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    const stream = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    const fixtures = fs.readFileSync(path.join(import.meta.dir, "fixtures/codex-thread-status-v0.144.1.jsonl"), "utf8")
      .trim().split("\n");
    for (const [index, fixture] of fixtures.entries()) {
      server.stdout.write(`${fixture}\n`);
      const event = (await stream.next()).value as RuntimeEvent;
      if (index === 0) expect(event).toMatchObject({ kind: "session-status", status: "active", activeFlags: ["waitingForApproval"] });
      if (index === 1) expect(event).toMatchObject({ kind: "session-status", status: "idle" });
      if (index === 2) expect(event).toMatchObject({ kind: "session-status", status: "unhosted" });
      if (index === 3) expect(event).toMatchObject({ kind: "session-status", status: "idle", activeFlags: ["recovering"] });
    }
    expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
    expect(server.signals).toEqual([]);
    await host.release();
    expect((await stream.next()).value).toMatchObject({ kind: "session-status", status: "unhosted" });
    expect((await stream.next()).done).toBeTrue();
  });

  test("release awaits TERM and escalates to KILL before resolving", async () => {
    const server = new FakeAppServer("reap-thread", "reap-thread", true);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 5,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
    });
    const stream = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    await host.release();
    expect(server.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect((await stream.next()).value).toMatchObject({ kind: "session-status", status: "unhosted" });
    expect((await stream.next()).done).toBeTrue();
  });

  test("release escalates the process group after its leader exits during grace", async () => {
    const server = new FakeAppServer("group-reap-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let alive = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 5,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: ownedFakeProcess.processIdentity,
      pidAlive: () => alive,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGTERM") queueMicrotask(() => {
          alive = false;
          server.emit("close", 0, signal);
        });
      },
    });

    await host.release();

    expect(signals).toEqual([
      { pid: -4242, signal: "SIGTERM" },
      { pid: -4242, signal: "SIGKILL" },
    ]);
  });

  test("release cleans the detached process group after an unexpected leader exit", async () => {
    const server = new FakeAppServer("exited-group-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let alive = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 5,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: ownedFakeProcess.processIdentity,
      pidAlive: () => alive,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGTERM") throw new Error("group exited");
      },
    });

    alive = false;
    server.emit("close", 0, null);
    await host.release();
    await Bun.sleep(10);

    expect(signals).toEqual([
      { pid: -4242, signal: "SIGTERM" },
      { pid: -4242, signal: "SIGKILL" },
    ]);
    expect(server.signals).toEqual([]);
  });

  test("a timed-out release converges after a late child reap and permits cleanup retry", async () => {
    const server = new FakeAppServer("late-reap-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      signalProcess: () => {},
      ...ownedFakeProcess,
    });
    const states: HostState[] = [];
    const reaped = Promise.withResolvers<void>();
    host.onStateChange((state) => { states.push(state); if (state.status === "unhosted") reaped.resolve(); });

    await expect(host.release()).rejects.toThrow("Codex app-server child could not be reaped");
    server.emit("close", 0, "SIGKILL");
    await reaped.promise;

    expect(await host.health()).toMatchObject({ status: "unhosted", pid: null, endpoint: "stdio:released" });
    expect(states.at(-1)).toMatchObject({ status: "unhosted", pid: null });
    await expect(host.release()).resolves.toBeUndefined();
  });

  test("release converges when the owned child exits without a close event", async () => {
    const server = new FakeAppServer("missing-close-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let processIdentity: string | null = "4242:owned";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: () => processIdentity,
      pidAlive: () => processIdentity !== null,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGKILL") processIdentity = null;
      },
    });

    await expect(host.release()).resolves.toBeUndefined();

    expect(signals).toEqual([
      { pid: -4242, signal: "SIGTERM" },
      { pid: -4242, signal: "SIGKILL" },
    ]);
    expect(await host.health()).toMatchObject({ status: "unhosted", pid: null, endpoint: "stdio:released" });
    expect(server.signals).toEqual([]);
  });

  test("release cleans the process group when TERM removes the leader without a close event", async () => {
    const server = new FakeAppServer("term-missing-close-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let alive = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: ownedFakeProcess.processIdentity,
      pidAlive: () => alive,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGTERM") alive = false;
      },
    });

    await expect(host.release()).resolves.toBeUndefined();
    await Bun.sleep(6);

    expect(signals).toEqual([
      { pid: -4242, signal: "SIGTERM" },
      { pid: -4242, signal: "SIGKILL" },
    ]);
    expect(server.signals).toEqual([]);
    expect(await host.health()).toMatchObject({ status: "unhosted", pid: null, endpoint: "stdio:released" });
  });

  test("release never signals a recycled child pid", async () => {
    const server = new FakeAppServer("recycled-pid-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let processIdentity = "4242:owned";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: () => processIdentity,
      pidAlive: () => true,
      signalProcess: (pid, signal) => { signals.push({ pid, signal }); },
    });
    processIdentity = "4242:recycled";

    await expect(host.release()).resolves.toBeUndefined();

    expect(signals).toEqual([]);
    expect(server.signals).toEqual([]);
    expect(await host.health()).toMatchObject({ status: "unhosted", pid: null, endpoint: "stdio:released" });
  });

  test("an identity-bound release refuses a different authorized process", async () => {
    const server = new FakeAppServer("identity-bound-release-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
    });

    expect(await host.releaseIfOwned({ pid: server.pid, startIdentity: "4242:other" })).toBeFalse();
    expect(server.signals).toEqual([]);

    await host.release();
  });

  test("release preserves ownership when the initial identity lookup is unknown", async () => {
    const server = new FakeAppServer("initial-identity-unknown-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let alive = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: () => null,
      pidAlive: () => alive,
      signalProcess: (pid, signal) => { signals.push({ pid, signal }); },
    });

    await expect(host.release()).rejects.toThrow("Codex app-server child ownership is unknown");
    expect(signals).toEqual([]);
    expect(await host.health()).toMatchObject({ pid: 4242, processStartIdentity: null });

    alive = false;
    server.emit("close", 0, null);
    await Bun.sleep(0);
    await expect(host.release()).resolves.toBeUndefined();
  });

  test("release preserves ownership during a transient identity lookup failure", async () => {
    const server = new FakeAppServer("later-identity-unknown-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let processIdentity: string | null = "4242:owned";
    let alive = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: () => processIdentity,
      pidAlive: () => alive,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGTERM") queueMicrotask(() => {
          alive = false;
          server.emit("close", 0, signal);
        });
      },
    });
    processIdentity = null;

    await expect(host.release()).rejects.toThrow("Codex app-server child ownership is unknown");
    expect(signals).toEqual([]);
    expect(await host.health()).toMatchObject({ pid: 4242, processStartIdentity: null });

    processIdentity = "4242:owned";
    await expect(host.release()).resolves.toBeUndefined();
    expect(signals).toEqual([
      { pid: -4242, signal: "SIGTERM" },
      { pid: -4242, signal: "SIGKILL" },
    ]);
  });

  test("release retries TERM when a transient identity lookup immediately recovers", async () => {
    const server = new FakeAppServer("immediate-identity-recovery-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let failNextIdentityRead = false;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: () => {
        if (!failNextIdentityRead) return "4242:owned";
        failNextIdentityRead = false;
        return null;
      },
      pidAlive: () => true,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGKILL") queueMicrotask(() => server.emit("close", 0, signal));
      },
    });
    failNextIdentityRead = true;

    await expect(host.release()).resolves.toBeUndefined();

    expect(signals).toEqual([
      { pid: -4242, signal: "SIGTERM" },
      { pid: -4242, signal: "SIGKILL" },
    ]);
  });

  test("release skips group cleanup after the reaped leader pid is reused", async () => {
    const server = new FakeAppServer("reaped-recycled-pid-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let processIdentity = "4242:owned";
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: () => processIdentity,
      pidAlive: () => true,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGTERM") {
          processIdentity = "4242:recycled";
          queueMicrotask(() => server.emit("close", 0, signal));
        }
      },
    });

    await host.release();
    await Bun.sleep(6);

    expect(signals).toEqual([{ pid: -4242, signal: "SIGTERM" }]);
    expect(await host.health()).toMatchObject({ status: "unhosted", pid: null });
  });

  test.each([5, 50])("protocol failure starts bounded TERM and KILL cleanup (%d ms grace)", async (shutdownGraceMs) => {
    const server = new FakeAppServer("failed-thread", "failed-thread", true);
    const cleanupFinished = Promise.withResolvers<void>();
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      releaseCleanup: cleanupFinished.resolve,
      ...ownedFakeProcess,
    });
    try {
      const stream = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
      server.stdout.write("malformed\n");
      await cleanupFinished.promise;
      expect(server.signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect((await stream.next()).value).toMatchObject({ kind: "session-status", status: "dead" });
      expect((await stream.next()).done).toBeTrue();
      const terminal = await host.health();
      server.notify("turn/started", { threadId: "failed-thread", turn: { id: "late-turn" } });
      server.request("late-approval", "item/commandExecution/requestApproval", { command: "date" });
      server.notify("thread/status/changed", { threadId: "failed-thread", status: { type: "active", activeFlags: ["running"] } });
      expect(await host.health()).toMatchObject({
        status: "dead",
        eventCursor: terminal.eventCursor,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: ["native-inject", "native-turn-profile"],
      });
    } finally { await host.release(); }
  });

  test.each([2, 50])("protocol failure eventually retries TERM after an observed identity refusal (%d ms grace)", async (shutdownGraceMs) => {
    const server = new FakeAppServer("failed-transient-identity-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const cleanupFinished = Promise.withResolvers<void>();
    const terminationEvents: string[] = [];
    let refuseNextIdentity = false;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      releaseCleanup: cleanupFinished.resolve,
      processIdentity: () => {
        if (refuseNextIdentity) {
          refuseNextIdentity = false;
          terminationEvents.push("identity-unknown");
          return null;
        }
        return "4242:owned";
      },
      pidAlive: () => true,
      signalProcess: (pid, signal) => {
        terminationEvents.push(signal);
        signals.push({ pid, signal });
        if (signal === "SIGKILL") queueMicrotask(() => server.emit("close", 0, signal));
      },
    });
    // EOF arms exactly one unknown read at the ownership gate before TERM.
    const endStdin = server.stdin.end.bind(server.stdin);
    const end = spyOn(server.stdin, "end").mockImplementationOnce(() => {
      refuseNextIdentity = true;
      return endStdin();
    });
    const target = host as unknown as { startTermination(): boolean };
    const startTermination = target.startTermination.bind(host);
    const termination = spyOn(target, "startTermination").mockImplementation(() => {
      const started = startTermination();
      if (!started) terminationEvents.push("TERM-refused");
      return started;
    });
    try {
      server.stdout.write("malformed\n");
      await cleanupFinished.promise;

      // Either the immediate or scheduled retry may recover; the first attempt
      // must have refused termination before either signal was delivered.
      expect(terminationEvents).toEqual(["identity-unknown", "TERM-refused", "SIGTERM", "SIGKILL"]);
      expect(signals).toEqual([
        { pid: -4242, signal: "SIGTERM" },
        { pid: -4242, signal: "SIGKILL" },
      ]);
      expect(await host.health()).toMatchObject({ status: "dead", pid: null });
    } finally {
      end.mockRestore();
      termination.mockRestore();
      await host.release();
    }
  });

  test("protocol failure keeps retrying fenced cleanup until identity recovers", async () => {
    const server = new FakeAppServer("failed-delayed-identity-recovery-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let processIdentity: string | null = "4242:owned";
    let alive = true;
    let unavailableIdentityRead = Promise.withResolvers<void>();
    const cleanupFinished = Promise.withResolvers<void>();
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      processIdentity: () => {
        if (processIdentity === null) unavailableIdentityRead.resolve();
        return processIdentity;
      },
      pidAlive: () => alive,
      releaseCleanup: cleanupFinished.resolve,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGKILL") {
          alive = false;
          queueMicrotask(() => server.emit("close", 0, signal));
        }
      },
    });
    try {
      processIdentity = null;
      server.stdout.write("malformed\n");
      await unavailableIdentityRead.promise;
      // Each attempt reads identity synchronously. Rearm after it returns so
      // these observations require two later retries while the fence is shut.
      for (let retry = 0; retry < 2; retry++) {
        unavailableIdentityRead = Promise.withResolvers<void>();
        await unavailableIdentityRead.promise;
      }
      expect(signals).toEqual([]);
      expect(await host.health()).toMatchObject({ status: "dead", pid: 4242 });

      processIdentity = "4242:owned";
      await cleanupFinished.promise;

      expect(signals).toEqual([
        { pid: -4242, signal: "SIGTERM" },
        { pid: -4242, signal: "SIGKILL" },
      ]);
      expect(await host.health()).toMatchObject({ status: "dead", pid: null });
    } finally {
      processIdentity = "4242:owned";
      await host.release();
    }
  });

  test("an asynchronous stdin EPIPE fails and reaps the host", async () => {
    const server = new FakeAppServer("epipe-thread", "epipe-thread", false, [], undefined, null, ["turn/start"]);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      requestTimeoutMs: 1_000,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
    });
    const pendingSend = host.send({ id: "epipe-send", text: "start" });
    const error = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    server.stdin.emit("error", error);
    await expect(pendingSend).rejects.toThrow("stdin failed: broken pipe");
    expect(await host.health()).toMatchObject({ status: "dead", activeTurnRef: null, pendingAttention: [] });
    await server.signalObserved("SIGTERM");
    expect(server.signals).toContain("SIGTERM");
    await host.release();
  });

  test("keeps an answer pending until the app-server confirms resolution", async () => {
    const server = new FakeAppServer("confirmed-answer-thread");
    server.autoResolveServerRequests = false;
    const store = new MemoryEventStore();
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: store,
      spawnProcess: fakeSpawn(server),
    });
    server.request("confirmed-answer", "item/commandExecution/requestApproval", { command: "date" });
    await Bun.sleep(0);
    const attentionId = (await host.health()).pendingAttention[0]!;
    let settled = false;
    const answer = host.answer(attentionId, { decision: "accept" }).finally(() => { settled = true; });
    await Bun.sleep(0);
    expect(settled).toBeFalse();
    expect((await host.health()).pendingAttention).toEqual([attentionId]);
    expect(store.load("confirmed-answer-thread").some((event) => event.kind === "attention-resolved")).toBeFalse();
    server.notify("serverRequest/resolved", { threadId: "confirmed-answer-thread", requestId: "confirmed-answer" });
    await answer;
    expect((await host.health()).pendingAttention).toEqual([]);
    expect(store.load("confirmed-answer-thread").at(-1)).toMatchObject({
      kind: "attention-resolved",
      id: attentionId,
      resolution: "answered",
    });
    await host.release();
  });

  test("a synchronous answer write failure preserves no false resolution", async () => {
    const server = new FakeAppServer("sync-answer-failure");
    server.autoResolveServerRequests = false;
    const store = new MemoryEventStore();
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: store,
      spawnProcess: fakeSpawn(server),
    });
    server.request("sync-answer", "item/commandExecution/requestApproval", { command: "date" });
    await Bun.sleep(0);
    server.stdin.write = (() => {
      throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    }) as typeof server.stdin.write;
    await expect(host.answer((await host.health()).pendingAttention[0]!, { decision: "accept" }))
      .rejects.toThrow("stdin failed: broken pipe");
    expect(store.load("sync-answer-failure").some((event) => event.kind === "attention-resolved")).toBeFalse();
    expect(await host.health()).toMatchObject({ status: "dead", pendingAttention: [] });
    await host.release();
  });

  test("an asynchronous answer write failure preserves no false resolution", async () => {
    const server = new FakeAppServer("async-answer-failure");
    server.autoResolveServerRequests = false;
    const store = new MemoryEventStore();
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: store,
      spawnProcess: fakeSpawn(server),
    });
    server.request("async-answer", "item/commandExecution/requestApproval", { command: "date" });
    await Bun.sleep(0);
    const answer = host.answer((await host.health()).pendingAttention[0]!, { decision: "accept" });
    server.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
    await expect(answer).rejects.toThrow("stdin failed: broken pipe");
    expect(store.load("async-answer-failure").some((event) => event.kind === "attention-resolved")).toBeFalse();
    expect(await host.health()).toMatchObject({ status: "dead", pendingAttention: [] });
    await host.release();
  });

  test("a mutating RPC timeout poisons the writer before retry", async () => {
    const server = new FakeAppServer("timeout-thread", "timeout-thread", false, [], undefined, null, ["turn/start"]);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      requestTimeoutMs: 5,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
    });
    await expect(host.send({ id: "ambiguous-send", text: "start" })).rejects.toThrow("outcome is uncertain");
    expect(await host.send({ id: "retry", text: "duplicate" })).toEqual({ outcome: "rejected", reason: "dead-host" });
    expect(server.requests.filter((request) => request.method === "turn/start")).toHaveLength(1);
    await server.signalObserved("SIGTERM");
    expect(server.signals).toContain("SIGTERM");
    const terminal = await host.health();
    server.notify("turn/started", { threadId: "timeout-thread", turn: { id: "late-timeout-turn" } });
    expect(await host.health()).toMatchObject({ status: "dead", eventCursor: terminal.eventCursor, activeTurnRef: null });
    await host.release();
  });

  test("context compaction can outlive the RPC deadline without killing delivery ownership", async () => {
    const server = new FakeAppServer("compaction-delivery-thread");
    server.autoCompleteUserMessage = false;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      requestTimeoutMs: 5,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
    });

    const clock = controlHostTimeouts();
    const delivery = host.send({ id: "compaction-delivery", text: "continue after compaction" })
      .then((value) => ({ value }), (error: Error) => ({ error }));
    try {
      // Reuse the request barrier from e5a91ae8: metadata I/O precedes dispatch.
      await waitForCondition(() => server.requests.some((candidate) => candidate.method === "turn/start"), "turn/start was never sent");
      await waitForCondition(() => clock.pendingCount() > 0, "delivery confirmation deadline was never armed");
      clock.advance(10);
      server.notify("item/started", {
        threadId: "compaction-delivery-thread",
        turnId: "turn-1",
        item: { id: "compaction-one", type: "contextCompaction" },
      });
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1" });
      expect(server.signals).toEqual([]);

      const request = server.requests.find((candidate) => candidate.method === "turn/start")!;
      const params = request.params as { input: unknown };
      server.notify("item/completed", {
        threadId: "compaction-delivery-thread",
        turnId: "turn-1",
        item: {
          type: "userMessage",
          clientId: "compaction-delivery",
          content: params.input,
        },
      });

      expect(await delivery).toEqual({ value: { outcome: "turn-started", turnId: "turn-1" } });
      expect(server.signals).toEqual([]);
    } finally {
      clock.restore();
      await host.release();
      await delivery;
    }
  });

  test.each([30, 60])("an active turn gives thread/read enough time to answer (%i ms)", async (elapsed) => {
    const ignoredMethods: string[] = [];
    const server = new FakeAppServer("slow-read-thread", "slow-read-thread", false, [], undefined, null, ignoredMethods);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      requestTimeoutMs: 20,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    let pending: Promise<{ value: unknown } | { error: Error }> | undefined;
    let clock: ReturnType<typeof controlHostTimeouts> | undefined;
    try {
      expect(await host.send({ id: "first", text: "begin" })).toEqual({ outcome: "turn-started", turnId: "turn-1" });
      ignoredMethods.push("thread/read");
      const reads = () => server.requests.filter((request) => request.method === "thread/read");
      const earlierReads = reads().length;
      clock = controlHostTimeouts();
      pending = host.send({ id: "slow-read-follow-up", text: "continue", expectedTurnId: "turn-1" })
        .then((value) => ({ value }), (error: Error) => ({ error }));
      await waitForCondition(() => reads().length > earlierReads, "thread/read was never sent");
      // Cross the ordinary 20 ms deadline; the active window is exactly 60 ms.
      clock.advance(elapsed);
      if (elapsed === 60) {
        const result = await pending;
        expect(result).toHaveProperty("error");
        if (!("error" in result)) throw new Error("thread/read did not expire");
        expect(result.error.message).toContain("thread/read timed out");
        return;
      }
      const read = reads().at(-1)!;
      server.stdout.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: read.id,
        result: { thread: { id: "slow-read-thread", path: "/sessions/slow-read-thread.jsonl", turns: [] } },
      })}\n`);
      expect(await pending).toEqual({ value: { outcome: "steered", turnId: "turn-1" } });
    } finally {
      clock?.restore();
      await host.release();
      await pending;
    }
  });

  test("accepts a legal thread/read response above the legacy frame guard", async () => {
    const server = new FakeAppServer("large-read-thread");
    server.readTurns = [{
      id: "historical-turn",
      status: "completed",
      items: [{ type: "agentMessage", text: "x".repeat(5 * 1024 * 1024) }],
    }];
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });

    expect(await host.send({ id: "new-delivery", text: "continue" }))
      .toEqual({ outcome: "turn-started", turnId: "turn-1" });
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1" });
    await host.release();
  });

  test("a late timed-out thread/read response stays harmless after retry delivery", async () => {
    const ignoredMethods = ["thread/read"];
    const server = new FakeAppServer("late-read-thread", "late-read-thread", false, [], undefined, null, ignoredMethods);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      requestTimeoutMs: 5,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    const entry = { id: "late-read-retry", text: "continue" };

    await expect(host.send(entry)).rejects.toThrow("thread/read timed out");
    const firstRead = server.requests.findLast((request) => request.method === "thread/read")!;
    ignoredMethods.splice(0);

    expect(await host.send(entry)).toEqual({ outcome: "turn-started", turnId: "turn-1" });
    server.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: firstRead.id,
      result: { thread: { id: "late-read-thread", path: "/sessions/late-read-thread.jsonl", turns: [] } },
    })}\n`);
    await Bun.sleep(0);

    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1" });
    expect(server.signals).not.toContain("SIGTERM");
    expect(server.requests.filter((request) => request.method === "turn/start" || request.method === "turn/steer")).toHaveLength(1);
    await host.release();
  });

  test("ledger failures are contained, reject pending work, and close subscribers", async () => {
    const store = new FailingEventStore();
    const server = new FakeAppServer("ledger-thread", "ledger-thread", false, [], undefined, null, ["turn/start"]);
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      requestTimeoutMs: 1_000,
      eventStore: store,
      spawnProcess: fakeSpawn(server),
      ...ownedFakeProcess,
    });
    const stream = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    const pendingSend = host.send({ id: "pending-ledger-send", text: "start" });
    server.notify("account/rateLimits/updated", { rateLimits: {} });
    await expect(pendingSend).rejects.toThrow("runtime event ledger failed");
    expect(await host.health()).toMatchObject({ status: "dead", eventCursor: 1 });
    expect(store.appendAttempts).toBe(2);
    server.notify("account/rateLimits/updated", { rateLimits: { retry: true } });
    expect(store.appendAttempts).toBe(2);
    expect((await stream.next()).done).toBeTrue();
    await server.signalObserved("SIGTERM");
    expect(server.signals).toContain("SIGTERM");
    await host.release();
  });

  test.each([2, 50])("ledger failure converges without close and releases the writer claim (%d ms grace)", async (shutdownGraceMs) => {
    const store = new FailingEventStore();
    const server = new FakeAppServer("ledger-missing-close-thread");
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const cleanupFinished = Promise.withResolvers<void>();
    let alive = true;
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      shutdownGraceMs,
      eventStore: store,
      spawnProcess: fakeSpawn(server),
      releaseCleanup: cleanupFinished.resolve,
      processIdentity: ownedFakeProcess.processIdentity,
      pidAlive: () => alive,
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGKILL") alive = false;
      },
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-failed-ledger-registry-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const key = { engine: "codex" as const, sessionId: "ledger-missing-close-thread" };
    registry.upsert({
      key,
      artifactPath: "/sessions/ledger-missing-close-thread.jsonl",
      cwd: "/repo",
      accountId: null,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:4242",
        process: { pid: 4242, startIdentity: "4242:owned" },
        eventCursor: 1,
        protocolVersion: "0.144.1",
        writerClaimEpoch: 8,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 8,
      claimOwner: "failed-owner",
      pendingAction: null,
    });
    await bindCodexHostPersistence(registry, key, host, "failed-owner", 8);

    try {
      server.notify("account/rateLimits/updated", { rateLimits: {} });
      await cleanupFinished.promise;
      // Cleanup releases the process before release() joins registry persistence.
      await host.release();

      expect(signals).toEqual([
        { pid: -4242, signal: "SIGTERM" },
        { pid: -4242, signal: "SIGKILL" },
      ]);
      expect(await host.health()).toMatchObject({ status: "dead", pid: null });
      expect(registry.snapshot().entries["codex:ledger-missing-close-thread"]).toMatchObject({
        status: "dead",
        claimOwner: null,
        structuredHost: { process: null, endpoint: "stdio:released" },
      });
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a shutdown ledger failure still releases the bound registry claim", async () => {
    const store = new FailingEventStore();
    const server = new FakeAppServer("release-ledger-thread");
    const host = await CodexAppServerHost.start({
      cwd: "/repo",
      eventStore: store,
      spawnProcess: fakeSpawn(server),
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-release-ledger-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const key = { engine: "codex" as const, sessionId: "release-ledger-thread" };
    registry.upsert({
      key,
      artifactPath: "/sessions/release-ledger-thread.jsonl",
      cwd: "/repo",
      accountId: null,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:4242",
        process: { pid: 4242, startIdentity: null },
        eventCursor: 1,
        protocolVersion: "0.144.1",
        writerClaimEpoch: 4,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 4,
      claimOwner: "release-owner",
      pendingAction: null,
    });
    await bindCodexHostPersistence(registry, key, host, "release-owner", 4);
    await host.release();
    expect(store.appendAttempts).toBe(2);
    expect(registry.snapshot().entries["codex:release-ledger-thread"]).toMatchObject({
      status: "unhosted",
      claimOwner: null,
      structuredHost: { process: null, endpoint: "stdio:released", activeTurnRef: null, pendingAttention: [], activeFlags: ["native-inject", "native-turn-profile"] },
    });
  });

  test("diagnostics redact credential labels, cookies, JWTs, and provider key prefixes", () => {
    const joined = (...parts: string[]) => parts.join("");
    const secrets = [
      joined("oauth", "-secret-value"),
      joined("auth", "-secret-value"),
      joined("session", "-secret-value"),
      joined("client", "-secret-value"),
      joined("cookie", "-secret-value"),
      joined("generic", "-secret-value"),
      joined("eyJabcdefghijk", ".abcdefghijk", ".abcdefghijk"),
      joined("sk", "-ant-", "abcdefghijklmnopqrstuvwxyz"),
      joined("gh", "p_", "x".repeat(36)),
    ];
    const redacted = redactCodexHostDiagnostic([
      `${["oauth", "token"].join("_")}=${secrets[0]}`,
      `${["auth", "token"].join("_")}=${secrets[1]}`,
      `${["session", "token"].join("_")}=${secrets[2]}`,
      `${["client", "secret"].join("_")}=${secrets[3]}`,
      `cookie=${secrets[4]}`,
      `token=${secrets[5]}`,
      secrets[6],
      secrets[7],
      secrets[8],
    ].join(" "));
    for (const secret of secrets) expect(redacted).not.toContain(secret);
  });

  test("reports a bounded redacted stderr diagnostic when the app-server exits during startup", async () => {
    const server = new FakeAppServer(
      "startup-exit-thread",
      "startup-exit-thread",
      false,
      [],
      undefined,
      null,
      ["initialize"],
    );
    // Inject the exit after the host has attached its listeners and begun
    // initialization. Repository identity lookup may yield before spawning.
    const initializing = new Promise<void>((resolve) => {
      server.stdin.once("data", () => resolve());
    });
    const started = CodexAppServerHost.start({
      cwd: "/repo",
      requestTimeoutMs: 100,
      shutdownGraceMs: 2,
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    await initializing;
    server.stderr.write(`${"x".repeat(20 * 1024)}\nYour authentication token has been invalidated oauth_token=must-stay-private\n`);
    server.emit("close", 1, null);

    const failure: unknown = await started.then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) throw new Error("expected Codex startup to fail");
    expect(failure.message).toContain("Codex app-server child exited");
    expect(failure.message).toContain("Your authentication token has been invalidated");
    expect(failure.message).not.toContain("must-stay-private");
    expect(failure.message.length).toBeLessThanOrEqual(500);
  });

  test("keeps structured hosting enabled unless the rollback switch is explicit", async () => {
    expect(structuredHostsEnabled({ NODE_ENV: "test" })).toBeTrue();
    expect(structuredHostsEnabled({ NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "true" })).toBeTrue();
    expect(structuredHostsEnabled({ NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" })).toBeTrue();
    expect(structuredHostsEnabled({ NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "0" })).toBeFalse();
    await expect(startCodexStructuredHost(
      { cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(new FakeAppServer()) },
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "0" },
    )).rejects.toThrow("structured hosts are disabled");
  });

  for (const ledgerFailure of [false, true]) test(`release waits for its registry checkpoint and concurrent releases (ledger failure=${ledgerFailure})`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-release-checkpoint-"));
    const registryPath = path.join(directory, "registry.json");
    const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "sqlite" });
    const server = new FakeAppServer("release-checkpoint");
    const eventStore = ledgerFailure ? new FailingEventStore() : new MemoryEventStore();
    const host = await CodexAppServerHost.start({
      cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server), shutdownGraceMs: 2,
      ...ownedFakeProcess,
      signalProcess: (_pid, signal) => server.kill(signal),
    });
    const key = { engine: "codex" as const, sessionId: "release-checkpoint" };
    registry.upsert({
      key, artifactPath: "/sessions/release-checkpoint.jsonl", cwd: "/repo", accountId: null,
      status: "idle", host: null, structuredHost: codexHostColumns(await host.health(), 7),
      claimEpoch: 7, claimOwner: "release-writer", pendingAction: null,
    });
    const stop = await bindCodexHostPersistence(registry, key, host, "release-writer", 7);
    const peer = new Database(path.join(directory, "registry.sqlite"));
    let held = false;
    let terminal!: () => void;
    const terminalObserved = new Promise<void>(resolve => { terminal = resolve; });
    const unsubscribe = host.onStateChange(state => { if (state.status === "unhosted") terminal(); });
    const releases: Promise<void>[] = [];
    const acknowledgements: string[] = [];
    try {
      peer.exec("BEGIN IMMEDIATE");
      held = true;
      releases.push(host.release().then(() => { acknowledgements.push("first"); }));
      await terminalObserved;
      // The transport has ended; the second call must still await persistence.
      releases.push(host.release().then(() => { acknowledgements.push("second"); }));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(acknowledgements).toEqual([]);
      expect(registry.readOnlySnapshot().entries["codex:release-checkpoint"]?.claimOwner).toBe("release-writer");
      peer.exec("ROLLBACK");
      held = false;
      await Promise.all(releases);
      const reopened = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "sqlite" });
      try {
        expect(reopened.readOnlySnapshot().entries["codex:release-checkpoint"]).toMatchObject({
          status: "unhosted", claimOwner: null,
          structuredHost: { process: null, activeTurnRef: null, pendingAttention: [] },
        });
      } finally { reopened.close(); }
    } finally {
      if (held) peer.exec("ROLLBACK");
      unsubscribe();
      await Promise.allSettled(releases);
      await host.release();
      await stop();
      peer.close();
      registry.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("boot re-host resumes Codex and reconstructs its Viewer MCP connector (#1346)", async () => {
    const stdioEnv = { ...process.env, LLV_SPAWN_CAPABILITY: undefined };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-adoption-"));
    const registryPath = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(registryPath);
    const key = { engine: "codex" as const, sessionId: "adopted-thread" };
    registry.upsert({
      key,
      artifactPath: "/sessions/adopted-thread.jsonl",
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:old",
        process: null,
        eventCursor: 12,
        protocolVersion: "0.144.1",
        writerClaimEpoch: 3,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 3,
      claimOwner: null,
      pendingAction: null,
    });
    const disabled = await adoptCodexRegistryHosts(
      registry,
      () => ({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(new FakeAppServer("adopted-thread")) }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "0" },
    );
    expect(disabled).toEqual([]);

    const server = new FakeAppServer("adopted-thread");
    const eventStore = new MemoryEventStore();
    const adopted = await adoptCodexRegistryHosts(
      registry,
      () => ({ cwd: "/repo", env: stdioEnv, eventStore, spawnProcess: fakeSpawn(server) }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );
    expect(adopted).toHaveLength(1);
    expect(server.requests.find((request) => request.method === "thread/resume")?.params).toMatchObject({
      config: {
        mcp_servers: {
          viewer: {
            command: "bun",
            args: [expect.stringContaining("bin/mcp-server.mjs")],
            enabled: true,
          },
        },
      },
    });
    expect(registry.snapshot().entries["codex:adopted-thread"]?.structuredHost).toMatchObject({
      eventCursor: 13,
      writerClaimEpoch: 4,
      endpoint: "stdio:4242",
    });
    const receipt = await adopted[0]!.host.send({ id: "persist-turn", text: "start" });
    expect(receipt.outcome).toBe("turn-started");
    const persistedTurn = registry.snapshot().entries["codex:adopted-thread"]?.structuredHost;
    expect(persistedTurn).toMatchObject({
      activeTurnRef: "turn-1",
    });
    // A following cursor event can coalesce with the turn's material write.
    expect(persistedTurn!.eventCursor).toBeGreaterThanOrEqual(14);
    expect(persistedTurn!.eventCursor).toBeLessThanOrEqual((await adopted[0]!.host.health()).eventCursor);
    expect(eventStore.load("adopted-thread").at(-1)?.seq).toBe(15);
    server.request("persist-attention", "item/commandExecution/requestApproval", { command: "date" });
    await Bun.sleep(0);
    expect(registry.snapshot().entries["codex:adopted-thread"]?.structuredHost?.pendingAttention).toEqual([
      expect.stringContaining("item/commandExecution/requestApproval:persist-attention:"),
    ]);
    await adopted[0]!.host.answer((await adopted[0]!.host.health()).pendingAttention[0]!, { decision: "decline" });
    expect(registry.snapshot().entries["codex:adopted-thread"]?.structuredHost?.pendingAttention).toEqual([]);
    await adopted[0]!.host.release();
    expect(registry.snapshot().entries["codex:adopted-thread"]).toMatchObject({
      status: "unhosted",
      claimOwner: null,
      structuredHost: { eventCursor: 19, process: null, activeTurnRef: null, pendingAttention: [] },
    });
    const restartedRegistry = new AgentRegistry(registryPath);
    const replacement = new FakeAppServer("adopted-thread");
    const releasedRows = await adoptCodexRegistryHosts(
      restartedRegistry,
      () => ({ cwd: "/repo", env: stdioEnv, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(replacement) }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );
    expect(releasedRows).toHaveLength(1);
    expect(replacement.requests.some((request) => request.method === "thread/resume")).toBeTrue();
    expect(restartedRegistry.snapshot().entries["codex:adopted-thread"]).toMatchObject({
      status: "idle",
      host: null,
      claimEpoch: 5,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:4242",
        writerClaimEpoch: 5,
      },
    });
    await releasedRows[0]!.host.release();
  });

  test.each(["launcher", "source"] as const)("a severed seat re-hosts in a distinct process with a discoverable working Viewer MCP (%s)", async entry => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-successor-process-"));
    const home = path.join(directory, "home");
    const configHome = path.join(directory, "config");
    const stateDirectory = path.join(directory, "state");
    const tempDirectory = path.join(directory, "tmp");
    const targetPath = path.join(stateDirectory, "viewer-release.json");
    const transcriptPath = path.join(directory, "seat-successor.jsonl");
    const registryPath = path.join(directory, "agent-registry.json");
    const eventsPath = path.join(directory, "events");
    const mcpProofPath = path.join(directory, "viewer-mcp-proof.json");
    const incumbentReadyPath = path.join(directory, "incumbent-ready.json");
    const successorReadyPath = path.join(directory, "successor-ready.json");
    for (const pathname of [home, configHome, stateDirectory, tempDirectory]) {
      fs.mkdirSync(pathname, { recursive: true, mode: 0o700 });
    }
    fs.writeFileSync(transcriptPath, "");
    const deployment = {
      deploymentId: "deployment_seat_successor",
      phase: "succeeded",
      revision: "e".repeat(8),
    };
    let controlRequests = 0;
    const control = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        controlRequests += 1;
        const url = new URL(request.url);
        // A retained launcher bundle can still use the deployment read API;
        // the current stdio adapter forwards the MCP request to the Viewer.
        if (url.pathname === "/api/mcp") {
          expect(request.method).toBe("POST");
          const call = await request.json() as { id: string; method: string; params: { name: string; arguments: { clientRequestId: string } } };
          expect(call.method).toBe("tools/call");
          expect(call.params.name).toBe("deployment_status");
          expect(call.params.arguments.clientRequestId).toBe("seat-successor-deployment-status");
          const result = { ok: true, toolName: "deployment_status", clientRequestId: call.params.arguments.clientRequestId,
            replayed: false, count: 1, deployments: [deployment] };
          return Response.json({ jsonrpc: "2.0", id: call.id, result: {
            content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result,
          } });
        }
        expect(entry).toBe("launcher");
        expect(request.method).toBe("GET");
        expect(url.pathname).toBe("/api/runtime/deployments");
        expect(url.searchParams.get("limit")).toBe("25");
        return Response.json({ count: 1, deployments: [deployment] });
      },
    });
    if (control.port === 8898) {
      control.stop(true);
      throw new Error("the seat-successor fixture selected the production port");
    }
    fs.writeFileSync(targetPath, JSON.stringify({
      revision: "e".repeat(40),
      image: "viewer:fixture",
      container: "viewer-fixture",
      endpoint: control.url.origin,
    }));
    const environment: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      XDG_CACHE_HOME: path.join(directory, "cache"),
      XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "xdg-state"),
      TMPDIR: tempDirectory,
      LLV_STATE_DIR: stateDirectory,
      LLV_VIEWER_DEPLOY_TARGET: targetPath,
      LLV_VIEWER_PORT: String(control.port),
      ...(entry === "source" ? { LLV_SEAT_SUCCESSOR_MCP_ENTRY: path.resolve("src/lib/mcp/entry.ts") } : {}),
    };
    const hostFixture = path.join(import.meta.dir, "fixtures", "seatSuccessorHost.ts");
    type FixtureIdentity = { pid: number; startIdentity: string };
    type FixtureReady = {
      mode: "incumbent" | "successor";
      sessionId: string;
      viewer: FixtureIdentity;
      engine: FixtureIdentity;
      eventCursor: number;
      activeTurnRef: string | null;
      proof?: {
        enginePid: number;
        entry: string;
        toolNames?: string[];
        structuredContent?: unknown;
        error?: string;
      };
    };
    type FixtureFailure = { mode?: "incumbent" | "successor"; error: string };
    type FixtureHostProcess = ChildProcessWithoutNullStreams & { pid: number };
    const launchHost = (mode: "incumbent" | "successor", readyPath: string): FixtureHostProcess => {
      const child = spawn(process.execPath,
        [hostFixture, mode, registryPath, eventsPath, transcriptPath, mcpProofPath, readyPath], {
          cwd: process.cwd(),
          env: environment,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
      if (!child.pid) {
        child.kill("SIGKILL");
        throw new Error("fixture host process has no pid");
      }
      return child as FixtureHostProcess;
    };
    const diagnostics = new Map<number, string>();
    const observeDiagnostics = (child: FixtureHostProcess) => {
      diagnostics.set(child.pid, "");
      child.stdout.resume();
      child.stderr.on("data", (chunk) => {
        diagnostics.set(child.pid, `${diagnostics.get(child.pid) ?? ""}${String(chunk)}`.slice(-4_000));
      });
    };
    const readReady = async (filename: string, child: FixtureHostProcess): Promise<FixtureReady> => {
      await waitForCondition(
        () => fs.existsSync(filename) || child.exitCode !== null || child.signalCode !== null,
        `fixture host ${child.pid} produced no ready evidence: ${diagnostics.get(child.pid) ?? ""}`,
        60_000,
      );
      if (!fs.existsSync(filename)) {
        throw new Error(`fixture host ${child.pid} exited before readiness: ${diagnostics.get(child.pid) ?? ""}`);
      }
      const result = JSON.parse(fs.readFileSync(filename, "utf8")) as FixtureReady | FixtureFailure;
      if ("error" in result) throw new Error(`fixture host ${child.pid} failed: ${result.error}`);
      return result;
    };
    const waitForChildExit = async (child: FixtureHostProcess, timeoutMs: number): Promise<boolean> => {
      if (child.exitCode !== null || child.signalCode !== null) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          new Promise<true>((resolve) => child.once("exit", () => resolve(true))),
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const killExactEngine = async (identity: FixtureIdentity): Promise<void> => {
      if (procBackend.processIdentity(identity.pid) === identity.startIdentity) {
        try { process.kill(identity.pid, "SIGKILL"); } catch { /* fixture engine already exited */ }
      }
      await waitForCondition(
        () => procBackend.processIdentity(identity.pid) !== identity.startIdentity,
        `fixture engine ${identity.pid} survived termination`,
      );
    };
    const stopHost = async (
      child: FixtureHostProcess | null,
      engine: FixtureIdentity | null,
    ): Promise<void> => {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        if (!await waitForChildExit(child, 1_000)) {
          child.kill("SIGKILL");
          await waitForChildExit(child, 1_000);
        }
      }
      if (engine) await killExactEngine(engine);
    };
    let incumbent: FixtureHostProcess | null = null;
    let successor: FixtureHostProcess | null = null;
    let incumbentEngine: FixtureIdentity | null = null;
    let successorEngine: FixtureIdentity | null = null;
    try {
      incumbent = launchHost("incumbent", incumbentReadyPath);
      observeDiagnostics(incumbent);
      const incumbentReady = await readReady(incumbentReadyPath, incumbent);
      incumbentEngine = incumbentReady.engine;
      expect(incumbentReady.mode).toBe("incumbent");
      expect(incumbentReady.viewer.pid).toBe(incumbent.pid);
      expect(incumbentReady.viewer.pid).not.toBe(process.pid);
      expect(incumbentReady.engine.pid).not.toBe(incumbentReady.viewer.pid);
      expect(incumbentReady.activeTurnRef).toBe("turn-1");

      incumbent.kill("SIGKILL");
      await waitForChildExit(incumbent, 1_000);
      await killExactEngine(incumbentReady.engine);
      const strandedRegistry = new AgentRegistry(registryPath).snapshot();
      expect(strandedRegistry.entries[`codex:${incumbentReady.sessionId}`]).toMatchObject({
        status: "live",
        claimOwner: expect.any(String),
        structuredHost: {
          process: { pid: incumbentReady.engine.pid },
          activeTurnRef: "turn-1",
        },
      });

      successor = launchHost("successor", successorReadyPath);
      observeDiagnostics(successor);
      const successorReady = await readReady(successorReadyPath, successor);
      successorEngine = successorReady.engine;
      expect(successorReady.mode).toBe("successor");
      expect(successorReady.sessionId).toBe(incumbentReady.sessionId);
      expect(successorReady.viewer.pid).toBe(successor.pid);
      expect(successorReady.viewer.pid).not.toBe(incumbentReady.viewer.pid);
      expect(successorReady.engine.pid).not.toBe(incumbentReady.engine.pid);
      expect(successorReady.engine.pid).not.toBe(successorReady.viewer.pid);
      expect(successorReady.proof).not.toHaveProperty("error");
      expect(successorReady.proof?.enginePid).toBe(successorReady.engine.pid);
      expect(successorReady.proof?.entry).toBe(entry === "source"
        ? path.resolve("src/lib/mcp/entry.ts") : path.resolve("bin/mcp-server.mjs"));
      expect(successorReady.proof?.toolNames).toContain("deployment_status");
      expect(successorReady.proof?.structuredContent).toMatchObject({
        ok: true,
        toolName: "deployment_status",
        clientRequestId: "seat-successor-deployment-status",
        count: 1,
        deployments: [deployment],
      });
      expect(controlRequests).toBe(1);
      const events = new FileRuntimeEventStore(eventsPath).load(successorReady.sessionId);
      expect(events).toContainEqual(expect.objectContaining({
        kind: "item",
        phase: "completed",
        item: expect.objectContaining({
          type: "mcpToolCall",
          server: "viewer",
          tool: "deployment_status",
          status: "completed",
        }),
      }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "turn-ended", status: "completed" }));
      expect(new AgentRegistry(registryPath).snapshot().entries[`codex:${successorReady.sessionId}`])
        .toMatchObject({
          status: "idle",
          claimOwner: expect.any(String),
          structuredHost: {
            process: { pid: successorReady.engine.pid },
            activeTurnRef: null,
          },
        });
    } finally {
      await stopHost(successor, successorEngine);
      await stopHost(incumbent, incumbentEngine);
      control.stop(true);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);

  test("boot adoption starts only Codex rows admitted by its candidate filter", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-filtered-structured-adoption-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    for (const sessionId of ["unfinished-thread", "terminal-thread"]) {
      registry.upsert({
        key: { engine: "codex", sessionId },
        artifactPath: `/sessions/${sessionId}.jsonl`,
        cwd: "/repo",
        accountId: null,
        status: "live",
        host: null,
        structuredHost: {
          kind: "codex-app-server",
          endpoint: "stdio:old",
          process: null,
          eventCursor: 2,
          protocolVersion: "0.144.1",
          writerClaimEpoch: 1,
          activeTurnRef: `turn-${sessionId}`,
          pendingAttention: [],
          activeFlags: [],
        },
        claimEpoch: 1,
        claimOwner: null,
        pendingAction: null,
      });
    }
    const starts: string[] = [];
    const adopted = await adoptCodexRegistryHosts(
      registry,
      (entry) => {
        starts.push(entry.key.sessionId);
        return {
          cwd: "/repo",
          eventStore: new MemoryEventStore(),
          spawnProcess: fakeSpawn(new FakeAppServer(entry.key.sessionId)),
        };
      },
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
      (entry) => entry.key.sessionId === "unfinished-thread",
    );

    expect(starts).toEqual(["unfinished-thread"]);
    expect(adopted).toHaveLength(1);
    expect(registry.snapshot().entries["codex:terminal-thread"]).toMatchObject({
      status: "live",
      claimEpoch: 1,
      claimOwner: null,
    });
    await adopted[0]!.host.release();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("failed restart adoption leaves a loud dead structured host", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-failed-adoption-"));
    const registryPath = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(registryPath);
    const key = { engine: "codex" as const, sessionId: "failed-adoption-thread" };
    registry.upsert({
      key,
      artifactPath: "/sessions/failed-adoption-thread.jsonl",
      cwd: "/repo",
      accountId: null,
      status: "unhosted",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:old",
        process: null,
        eventCursor: 9,
        protocolVersion: "0.144.1",
        writerClaimEpoch: 2,
        activeTurnRef: "turn-old",
        pendingAttention: ["approval-old"],
        activeFlags: ["waitingForApproval"],
      },
      claimEpoch: 2,
      claimOwner: null,
      pendingAction: null,
    });
    const restartedRegistry = new AgentRegistry(registryPath);
    let adoptionAttempted = false;
    const adopted = await adoptCodexRegistryHosts(
      restartedRegistry,
      () => {
        adoptionAttempted = true;
        return {
          cwd: "/repo",
          eventStore: new MemoryEventStore(),
          spawnProcess: fakeSpawn(new FakeAppServer("failed-adoption-thread", "different-thread")),
        };
      },
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );
    expect(adopted).toEqual([]);
    expect(adoptionAttempted).toBeTrue();
    expect(restartedRegistry.snapshot().entries["codex:failed-adoption-thread"]).toMatchObject({
      status: "dead",
      host: null,
      claimOwner: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:released",
        process: null,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
    });
  });

  test("startup adoption retains an unreaped Codex child until late cleanup converges", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-uncertain-codex-adoption-"));
    const scratchDirectory = path.join(directory, "scratch");
    fs.mkdirSync(scratchDirectory);
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = "uncertain-codex-adoption";
    registry.upsert({
      key: { engine: "codex", sessionId },
      artifactPath: `/sessions/${sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:released",
        process: null,
        eventCursor: 9,
        protocolVersion: "0.144.1",
        writerClaimEpoch: 2,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 2,
      claimOwner: null,
      pendingAction: null,
    });
    const server = new FakeAppServer(sessionId, "different-thread");

    const adopted = await adoptCodexRegistryHosts(
      registry,
      () => ({
        cwd: "/repo",
        eventStore: new MemoryEventStore(),
        shutdownGraceMs: 2,
        spawnProcess: fakeSpawn(server),
        signalProcess: () => {},
        releaseCleanup: () => fs.rmSync(scratchDirectory, { recursive: true, force: true }),
        ...ownedFakeProcess,
      }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );

    expect(adopted).toEqual([]);
    expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "idle",
      claimOwner: expect.any(String),
      structuredHost: {
        endpoint: "stdio:4242",
        process: { pid: 4242 },
        writerClaimEpoch: 3,
      },
    });
    expect(fs.existsSync(scratchDirectory)).toBeTrue();

    server.emit("close", 0, "SIGKILL");
    await waitForCondition(() => registry.snapshot().entries[`codex:${sessionId}`]?.status === "dead"
      && !fs.existsSync(scratchDirectory), "late native cleanup was not persisted");
    expect(registry.snapshot().entries[`codex:${sessionId}`]).toMatchObject({
      status: "dead",
      claimOwner: null,
      structuredHost: { endpoint: "stdio:released", process: null },
    });
    expect(fs.existsSync(scratchDirectory)).toBeFalse();
  });

  test("concurrent startup adoption creates one writer and advances its claim epoch", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-claim-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const key = { engine: "codex" as const, sessionId: "claimed-thread" };
    const eventStore = new FileRuntimeEventStore(path.join(directory, "events"));
    fs.mkdirSync(path.join(directory, "events"), { recursive: true });
    fs.writeFileSync(path.join(directory, "events", "claimed-thread.jsonl"), `${Array.from(
      { length: 2_907 },
      (_, index) => JSON.stringify({ kind: "session-status", status: "idle", seq: index + 1 }),
    ).join("\n")}\n`, { mode: 0o600 });
    registry.upsert({
      key,
      artifactPath: "/sessions/claimed-thread.jsonl",
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:old",
        process: null,
        eventCursor: 2_908,
        protocolVersion: "0.144.1",
        writerClaimEpoch: 8,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 8,
      claimOwner: null,
      pendingAction: null,
    });
    const servers: FakeAppServer[] = [];
    const adopt = () => adoptCodexRegistryHosts(
      registry,
      () => {
        const server = new FakeAppServer("claimed-thread", "claimed-thread", false, [], { type: "idle" }, {
          id: "concurrent-approval",
          method: "item/commandExecution/requestApproval",
          params: { command: "date" },
        });
        servers.push(server);
        return {
          cwd: "/repo",
          eventStore,
          onEventCursorRecovery: () => {},
          spawnProcess: fakeSpawn(server),
        };
      },
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );
    const [first, second] = await Promise.all([adopt(), adopt()]);
    expect(first.length + second.length).toBe(1);
    expect(servers).toHaveLength(1);
    expect(await adopt()).toEqual([]);
    expect(servers).toHaveLength(1);
    expect(registry.snapshot().entries["codex:claimed-thread"]).toMatchObject({
      claimEpoch: 9,
      structuredHost: {
        writerClaimEpoch: 9,
        eventCursor: 2_909,
        pendingAttention: [expect.stringContaining("item/commandExecution/requestApproval:concurrent-approval:")],
      },
    });
    await [...first, ...second][0]!.host.release();
  });

  test("late state from an old host cannot cross an advanced writer epoch", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-fence-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const key = { engine: "codex" as const, sessionId: "fenced-thread" };
    registry.upsert({
      key,
      artifactPath: "/sessions/fenced-thread.jsonl",
      cwd: "/repo",
      accountId: null,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "codex-app-server",
        endpoint: "stdio:old",
        process: null,
        eventCursor: 0,
        protocolVersion: "0.144.1",
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: "old-owner",
      pendingAction: null,
    });
    const server = new FakeAppServer("fenced-thread");
    const host = await CodexAppServerHost.adopt("fenced-thread", {
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      spawnProcess: fakeSpawn(server),
    });
    await bindCodexHostPersistence(registry, key, host, "old-owner", 1);
    const started = await host.send({ id: "before-fence", text: "start" });
    expect(started).toEqual({ outcome: "turn-started", turnId: "turn-1" });
    server.request("stale-approval", "item/commandExecution/requestApproval", { command: "date" });
    await Bun.sleep(0);
    const current = registry.snapshot().entries["codex:fenced-thread"]!;
    registry.upsert({
      ...current,
      structuredHost: {
        ...current.structuredHost!,
        endpoint: "stdio:new",
        eventCursor: 99,
        writerClaimEpoch: 2,
      },
      claimEpoch: 2,
      claimOwner: "new-owner",
    });
    const requestCount = server.requests.length;
    expect(await host.send({ id: "stale-send", text: "blocked", expectedTurnId: "turn-1" }))
      .toEqual({ outcome: "rejected", reason: "dead-host" });
    await expect(host.interrupt("turn-1")).rejects.toThrow("unavailable");
    await expect(host.answer("item/commandExecution/requestApproval:stale-approval", { decision: "accept" }))
      .rejects.toThrow("unavailable");
    expect(server.requests).toHaveLength(requestCount);
    server.notify("thread/status/changed", { threadId: "fenced-thread", status: { type: "active", activeFlags: ["running"] } });
    await Bun.sleep(0);
    expect(registry.snapshot().entries["codex:fenced-thread"]).toMatchObject({
      claimEpoch: 2,
      claimOwner: "new-owner",
      structuredHost: { endpoint: "stdio:new", eventCursor: 99, writerClaimEpoch: 2 },
    });
    await host.release();
  });

  test("structured status transitions advance migration readiness revisions", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-structured-revision-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const artifactPath = "/sessions/revision-thread.jsonl";
    registry.reconcileConversations([{
      engine: "codex",
      path: artifactPath,
      accountId: null,
      launchProfile: emptyLaunchProfile({ cwd: "/repo" }),
      turn: { state: "idle", source: "empty", terminalAt: null },
      observedAt: "2026-07-12T20:00:00.000Z",
    }]);
    const key = { engine: "codex" as const, sessionId: "revision-thread" };
    registry.upsert({
      key,
      artifactPath,
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      claimEpoch: 0,
      claimOwner: null,
      pendingAction: null,
    });
    const before = registry.snapshot();
    registry.setStructuredHost(key, {
      kind: "codex-app-server",
      endpoint: "stdio:42",
      process: { pid: 42, startIdentity: "42:start" },
      eventCursor: 1,
      protocolVersion: "0.144.1",
      writerClaimEpoch: 1,
      activeTurnRef: null,
      pendingAttention: [],
      activeFlags: [],
    }, "idle");
    const after = registry.snapshot();
    expect(after.conversationRevision.codex).toBe(before.conversationRevision.codex + 1);
    expect(after.engineRouting.codex.revision).toBe(before.engineRouting.codex.revision + 1);
  });

});

test("the realtime notification deadline poisons a writer after the start RPC succeeds", async () => {
  const server = new FakeAppServer("voice-thread");
  server.suppressRealtimeStartNotifications = true;
  const host = await CodexAppServerHost.start({
    cwd: "/repo",
    eventStore: new MemoryEventStore(),
    spawnProcess: fakeSpawn(server),
    realtimeStartTimeoutMs: 10,
  });
  try {
    await expect(host.startRealtimeWebRtc("v=0\r\no=- 913 2 IN IP4 127.0.0.1\r\n"))
      .rejects.toThrow("thread/realtime/start timed out; outcome is uncertain");
    expect((await host.health()).status).toBe("dead");
    expect(server.requests.filter((request) => request.method === "thread/realtime/start")).toHaveLength(1);
  } finally {
    await host.release();
  }
});

test("releasing the host hangs up a live call so the account's slot is freed", async () => {
  /* A realtime session the backend still believes is open holds the account's
     one concurrent slot, and every later call is refused with "You have
     reached your usage limit." — the same sentence an exhausted window
     produces. A deploy replacing the runtime host mid-call is exactly how that
     orphan gets created. */
  const server = new FakeAppServer("voice-thread");
  const host = await CodexAppServerHost.start({
    cwd: "/repo",
    eventStore: new MemoryEventStore(),
    spawnProcess: fakeSpawn(server),
  });
  await host.startRealtimeWebRtc("v=0\r\noffer");
  await host.release();
  expect(server.requests.some((request) => request.method === "thread/realtime/stop")).toBe(true);
});

test("a host with no live call releases without a stray hangup", async () => {
  const server = new FakeAppServer("voice-thread");
  const host = await CodexAppServerHost.start({
    cwd: "/repo",
    eventStore: new MemoryEventStore(),
    spawnProcess: fakeSpawn(server),
  });
  await host.release();
  expect(server.requests.some((request) => request.method === "thread/realtime/stop")).toBe(false);
});


test.each([false, true, undefined, null, "false"])("native question flag %j retains answer IDs and only false permits steer", async (flag) => {
  const server = new FakeAppServer("async-question-thread");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  await host.send({ id: "active-question-turn", text: "start" });
  server.request("question-one", "item/tool/requestUserInput", { threadId: "async-question-thread", turnId: "turn-1", isBlocking: flag, questions: [{ id: "q", question: "Continue?" }] });
  expect((await host.health()).status).toBe(flag === false ? "active" : "attention");
  expect((await host.health()).pendingAttention).toEqual([expect.stringContaining("item/tool/requestUserInput:question-one:")]);
  if (flag === false) {
    expect(await host.send({ id: "matching-steer", text: "keep going", expectedTurnId: "turn-1" })).toMatchObject({ outcome: "steered" });
    server.request("approval-one", "item/commandExecution/requestApproval", { isBlocking: false, command: "date" });
    expect((await host.health()).status).toBe("attention");
    await host.answer((await host.health()).pendingAttention[0]!, { answers: { q: { answers: ["yes"] } } });
    expect((await host.health()).pendingAttention).toEqual([expect.stringContaining("item/commandExecution/requestApproval:approval-one:")]);
  }
  await host.release();
});

test("Codex operation timing observes preparation and RPC; diagnostic refusal leaves delivery intact", async () => {
  const server = new FakeAppServer("timing-thread");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  try {
    const marks: DeliveryTimingMark[] = [];
    expect(await host.send({ id: "timing-first", text: "start" }, undefined, undefined, mark => marks.push(mark))).toMatchObject({ outcome: "turn-started" });
    expect(marks).toEqual(["codex-prepare", "codex-confirmed-read", "codex-confirmed", "codex-input-ready", "codex-rpc-start", "codex-rpc-end"]);
    marks.length = 0;
    server.steerError = { code: -32000, message: "active turn changed" };
    expect(await host.send({ id: "timing-refused", text: "steer" }, undefined, undefined, mark => marks.push(mark))).toMatchObject({ outcome: "rejected" });
    expect(marks).toEqual(["codex-prepare", "codex-confirmed-read", "codex-confirmed", "codex-input-ready", "codex-rpc-start"]);
    server.steerError = null;
    expect(await host.send({ id: "timing-second", text: "steer" }, undefined, undefined, () => { throw new Error("observer refused"); })).toMatchObject({ outcome: "steered" });
  } finally { await host.release(); }
});

test("Codex stdout preserves Unicode split inside a completed user echo", async () => {
  const server = new FakeAppServer("unicode-wire");
  const eventStore = new MemoryEventStore();
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
  await host.send({ id: "unicode-original", text: "Привіт 🌍" });
  const encoded = await encodeCodexStructuredUserText("Привіт 🌍", undefined, undefined, undefined, deliveryDedup("unicode-original"));
  const bytes = Buffer.from(JSON.stringify({ method: "item/completed", params: { threadId: "unicode-wire", turnId: "turn-1", item: { type: "userMessage", id: "unicode-item", clientId: "unicode-original", content: [{ type: "text", text: encoded }] } } }) + "\n");
  const split = bytes.indexOf(Buffer.from("П")) + 1;
  const beforeEcho = Date.now();
  server.stdout.write(bytes.subarray(0, split)); server.stdout.write(bytes.subarray(split));
  expect(await host.send({ id: "unicode-original", text: "Привіт 🌍" })).toMatchObject({ turnId: "turn-1" });
  const echo = eventStore.load("unicode-wire").findLast(event => event.kind === "item" && event.phase === "completed") as { deliveryEcho?: { operationId: string; at: string; attachedAt: string } };
  expect(echo.deliveryEcho?.operationId).toBe("unicode-original");
  expect(echo.deliveryEcho?.at).toBeString();
  expect(Date.parse(echo.deliveryEcho!.at)).toBeGreaterThanOrEqual(beforeEcho);
  expect(Date.parse(echo.deliveryEcho!.at)).toBeLessThanOrEqual(Date.now());
  expect(Date.parse(echo.deliveryEcho!.attachedAt)).toBeGreaterThanOrEqual(Date.parse(echo.deliveryEcho!.at));
  await expect(host.send({ id: "unicode-original", text: "wrong payload" })).rejects.toThrow("different payload");
  await host.release();
});

test("malformed nonblocking requests stay blocking; auth recovery remains bounded and unverified", async () => {
  const server = new FakeAppServer("diagnostic-thread");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  await host.send({ id: "diagnostic-turn", text: "start" });
  server.request("malformed-question", "item/tool/requestUserInput", { threadId: "diagnostic-thread", turnId: "turn-1", isBlocking: false, questions: [{ question: "Missing identity" }] });
  expect((await host.health()).status).toBe("attention");
  server.notify("modelProvider/authRecoveryCompleted", {});
  expect((await host.health()).diagnostics?.authRecovery).toBe("unknown");
  server.notify("modelProvider/authRecoveryStarted", { threadId: "diagnostic-thread", turnId: "turn-1", provider: "fixture", message: "retrying" });
  expect((await host.health()).diagnostics?.authRecovery).toBe("started");
  server.notify("modelProvider/authRecoveryCompleted", { threadId: "diagnostic-thread", turnId: "turn-1", provider: "fixture", message: "complete" });
  expect((await host.health()).diagnostics).toMatchObject({ executable: "codex", authRecovery: "completed-unverified" });
  expect((await host.health()).pendingAttention).toEqual([expect.stringContaining("item/tool/requestUserInput:malformed-question:")]);
  expect(server.requests.filter(request => request.method === "turn/start")).toHaveLength(1);
  await host.release();
});


test("a replayed native question retains its pending answer and rejects a duplicate answer", async () => {
  const server = new FakeAppServer("question-replay-thread");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  server.autoResolveServerRequests = false;
  const params = { threadId: "question-replay-thread", turnId: "turn-1", isBlocking: false, questions: [{ id: "q", question: "Choose" }] };
  server.request("question-replay", "item/tool/requestUserInput", params);
  const attentionId = (await host.health()).pendingAttention[0]!;
  const answer = host.answer(attentionId, { answers: { q: { answers: ["yes"] } } });
  server.request("question-replay", "item/tool/requestUserInput", params);
  await expect(host.answer(attentionId, {})).rejects.toThrow("already awaiting confirmation");
  server.notify("serverRequest/resolved", { threadId: "question-replay-thread", requestId: "question-replay" });
  await answer;
  expect(server.requests.filter(request => request.id === "question-replay")).toHaveLength(1);
  expect((await host.health()).pendingAttention).toEqual([]);
  await host.release();
});


describe("two-phase steering", () => {
  for (const scenario of ["item", "rollout", "absent", "unreadable"] as const) test(`turn ending with ${scenario} adjudicates accepted input`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "steer-host-"));
    const server = new FakeAppServer();
    server.threadPath = path.join(directory, "rollout.jsonl");
    fs.writeFileSync(server.threadPath, "");
    const host = await CodexAppServerHost.start({ cwd: directory, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
    try {
      const opening = await host.send({ id: "opening", text: "begin" });
      if (!("turnId" in opening)) throw new Error("opening refused");
      server.autoCompleteUserMessage = scenario === "item";
      server.persistUserMessages = scenario === "rollout";
      const origin = { kind: "agent" as const, conversationId: "conversation_sender", role: "builder" };
      const accepted = await host.steer({ id: "supplement", text: "agent note", origin });
      const request = server.requests.findLast(r => r.method === "turn/steer")!;
      const params = request.params as { clientUserMessageId: string; input: Array<{text: string}> };
      expect(params.clientUserMessageId).toBe("supplement");
      expect(decodeStoredUser(params.input[0]!.text)).toMatchObject({ text: "agent note", origin });
      expect(decodeStoredUser(params.input[0]!.text)).toMatchObject({ deliveryDedup: deliveryDedup("supplement") });
      if (scenario === "unreadable") { fs.rmSync(server.threadPath); fs.mkdirSync(server.threadPath); }
      server.notify("turn/completed", { threadId: host.identity.threadId, turn: { id: opening.turnId, status: "completed" } });
      expect(await accepted.observe()).toBe(scenario === "absent" ? "dropped" : scenario === "unreadable" ? "unknown" : "landed");
      expect((await host.health()).status).toBe("idle");
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  for (const end of ["release", "writer-fence"] as const) test(`a running steer outlives the start confirmation timer and ${end} makes it unknown`, async () => {
    const server = new FakeAppServer();
    const host = await CodexAppServerHost.start({ cwd: "/repo", deliveryConfirmationTimeoutMs: 10,
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
    try {
      await host.send({ id: "opening", text: "begin" });
      server.autoCompleteUserMessage = false;
      const accepted = await host.steer({ id: "pending", text: "waiting for tools" });
      await new Promise(r => setTimeout(r, 35));
      expect((await host.health()).status).toBe("active");
      expect(server.signals).toEqual([]);
      if (end === "release") await host.release();
      else {
        host.setWriterFence(() => false);
        expect((await host.health()).status).toBe("active");
        expect(server.signals).toEqual([]);
      }
      expect(await accepted.observe()).toBe("unknown");
    } finally { await host.release(); }
  });

  for (const code of [-32601, -32600]) test(`steer RPC error ${code} is a definite refusal`, async () => {
    const server = new FakeAppServer();
    const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
    try {
      await host.send({ id: "opening", text: "begin" });
      server.steerError = { code, message: "cannot steer a compact turn", data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } } };
      await expect(host.steer({ id: "refused", text: "note" })).rejects.toMatchObject({ code });
      expect((await host.health()).status).toBe("active");
    } finally { await host.release(); }
  });

  test("an unanswered mutating steer is unknown and fails the wedged host", async () => {
    const server = new FakeAppServer();
    const host = await CodexAppServerHost.start({ cwd: "/repo", requestTimeoutMs: 30,
      eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
    try {
      await host.send({ id: "opening", text: "begin" });
      server.holdSteer = true;
      await expect(host.steer({ id: "unknown", text: "note" })).rejects.toThrow();
      expect((await host.health()).status).toBe("dead");
    } finally { await host.release(); }
  });
});

describe("Codex launch service tier", () => {
  test("fresh and resumed threads set ultrafast and every send inherits", async () => {
    for (const threadId of [undefined, "tier-thread"]) {
      const server = new FakeAppServer("tier-thread");
      server.modelList = [{ id: "gpt-6-astra", isDefault: true, serviceTiers: [{ id: "priority" }, { id: "ultrafast" }] }];
      const options = { cwd: "/repo", model: "gpt-6-astra", serviceTier: "ultrafast", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, {}) };
      const host = await (threadId ? CodexAppServerHost.adopt(threadId, options) : CodexAppServerHost.start(options));
      try {
        expect(server.requests.find(request => request.method === (threadId ? "thread/resume" : "thread/start"))?.params).toMatchObject({ serviceTier: "ultrafast" });
        await host.send({ id: "tier-first", text: "begin" });
        await host.send({ id: "tier-steer", text: "continue", expectedTurnId: "turn-1" });
        server.notify("turn/completed", { threadId: host.identity.threadId, turn: { id: "turn-1", status: "completed" } });
        await new Promise(resolve => setTimeout(resolve, 0));
        await host.send({ id: "tier-later", text: "next turn" });
        const sends = server.requests.filter(request => request.method === "turn/start" || request.method === "turn/steer");
        expect(sends.map(request => request.method)).toEqual(["turn/start", "turn/steer", "turn/start"]);
        for (const send of sends) { expect(send.params).not.toHaveProperty("serviceTier"); expect(send.params).not.toHaveProperty("serviceTierForTurn"); }
      } finally { await host.release(); }
    }
  });
  test("catalog without the tier or an unavailable catalog refuses before thread start", async () => {
    for (const unavailable of [false, true]) {
      const server = new FakeAppServer("tier-refused");
      server.modelList = [{ id: "gpt-6-astra", serviceTiers: [{ id: "priority" }] }];
      if (unavailable) server.modelListFailuresRemaining = 1;
      await expect(CodexAppServerHost.start({ cwd: "/repo", model: "gpt-6-astra", serviceTier: "ultrafast", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, {}) })).rejects.toThrow(unavailable ? "catalog unavailable" : "priority");
      expect(server.requests.some(request => request.method === "thread/start")).toBeFalse();
    }
  });
});

test("Codex host records injected OOM SIGKILL on its terminal row", async () => {
  const memory = fakeAgentMemory();
  const child = new FakeAppServer("memory-thread");
  const captured: { args?: string[] } = {};
  const host = await CodexAppServerHost.start({ cwd: "/repo", mcpServers: [], eventStore: new MemoryEventStore(), ...ownedFakeProcess,
    memoryCell: memory.cell, spawnProcess: fakeSpawn(child, captured) });
  try {
    expect(captured.args).toContain("MemorySwapMax=0");
    memory.kill();
    child.emit("exit", null, "SIGKILL");
    expect((await host.health()).status).toBe("dead");
    expect((await host.health()).memory?.lastKill?.fatal).toBe(true);
    child.emit("close", null, "SIGKILL");
    expect((await host.health()).status).toBe("dead");
    expect((await host.health()).memory?.lastKill?.fatal).toBe(true);
  } finally { await host.release(); memory.dispose(); }
});

test("auto scope admission failure is explicit and forced scope keeps the runner diagnostic", async () => {
  const { AgentMemoryCell, GIB } = await import("./agentMemory");
  for (const mode of ["auto", "scope"] as const) {
    const server = new FakeAppServer("scope-failure", "scope-failure", false, [], undefined, null, ["initialize"]);
    const cell = new AgentMemoryCell({ mechanism: "scope", mode, platform: "linux", limitBytes: GIB, budgetBytes: 2 * GIB, reserveBytes: GIB, totalBytes: 3 * GIB,
      score: 500, unit: "delegatus-agent-rejected.scope", slice: "delegatus-agents-test.slice", viewerUnit: null, systemdVersion: 255 }, { cgroupForPid: () => null });
    const start = CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), memoryCell: cell, ...ownedFakeProcess,
      spawnProcess: (...args) => {
        const child = fakeSpawn(server)(...args);
        setTimeout(() => { server.stderr.write("Failed to create bus connection: Connection refused"); server.emit("exit", 1, null); server.emit("close", 1, null); }, 1);
        return child;
      } });
    try {
      await expect(start).rejects.toThrow(mode === "auto" ? "agent memory scope launch failed before exec; retry shortly" : "Connection refused");
      expect(server.requests.some(request => request.method === "turn/start")).toBeFalse();
    } finally { cell.close(); }
  }
});

for (const mechanism of ["scope", "watchdog"] as const) for (const platform of ["linux", "darwin"] as const) for (const reused of [false, true]) test(`Codex fatal ${mechanism} exit on ${platform} skips group cleanup after root ${reused ? "reuse" : "disappearance"}`, async () => {
  const child = new FakeAppServer("watchdog-thread");
  const memory = fakeHostMemory(child.pid, platform, mechanism);
  const groupSignals: number[] = [];
  const host = await CodexAppServerHost.start({ cwd: "/repo", mcpServers: [], eventStore: new MemoryEventStore(),
    memoryCell: memory.cell, spawnProcess: fakeSpawn(child), processIdentity: memory.processIdentity, pidAlive: memory.pidAlive,
    shutdownGraceMs: 2, signalProcess: (pid) => { groupSignals.push(pid); } });
  try {
    memory.kill();
    memory.rootExit(reused);
    Object.assign(child, { signalCode: "SIGKILL" });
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


test("Codex transport confirmation waits for delayed native provenance before restart", async () => {
  const { durableStageTurnEvidence } = await import("@/lib/pipelines/durableEvidence");
  const file = path.join(metadataState, "delayed-native-prompt.jsonl");
  fs.writeFileSync(file, "");
  const server = new FakeAppServer();
  server.threadPath = file;
  const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore: new FileRuntimeEventStore(), spawnProcess: fakeSpawn(server) });
  let sendSettled = false;
  let sendOutcome: Promise<{ ok: true } | { ok: false; error: unknown }> | undefined;
  try {
    sendOutcome = host.send({ id: "late-native-write", text: "Continue interrupted work", origin: { kind: "agent", role: "startup-recovery" } })
      .then(() => ({ ok: true as const }), error => ({ ok: false as const, error }))
      .then(outcome => { sendSettled = true; return outcome; });
    await waitForCondition(() => server.requests.some(row => row.method === "turn/start"), "Codex turn/start request was not observed");
    const request = server.requests.find(row => row.method === "turn/start");
    if (!request) throw new Error("Codex turn/start request disappeared after readiness");
    const wire = (request.params as { input: Array<{ text: string }> }).input[0]!.text;
    const outcome = await sendOutcome;
    if (!outcome.ok) throw outcome.error;
    fs.appendFileSync(file, JSON.stringify({ type: "event_msg", timestamp: "2026-10-05T16:01:00Z",
      payload: { type: "user_message", message: wire } }) + "\n");
  } finally {
    if (sendOutcome && !sendSettled) {
      await host.release();
      await sendOutcome;
    } else {
      await sendOutcome;
      await host.release();
    }
  }
  expect((await durableStageTurnEvidence("codex", file))?.prompts).toEqual([{ ts: Date.parse("2026-10-05T16:01:00Z"), origin: "pipeline" }]);
});


for (const transport of ["send", "steer"] as const) {
  test(`Codex automatic ${transport} into an active turn binds its own native row`, async () => {
    const { durableStageTurnEvidence } = await import("@/lib/pipelines/durableEvidence");
    const file = path.join(metadataState, `steered-${transport}.jsonl`);
    fs.writeFileSync(file, "");
    const server = new FakeAppServer();
    server.threadPath = file;
    server.persistUserMessages = true;
    const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore: new FileRuntimeEventStore(), spawnProcess: fakeSpawn(server) });
    try {
      await host.send({ id: "initial-send", text: "Initial operator input", origin: { kind: "operator" } });
      const entry = { id: "automatic-steer", text: "Continue this turn", origin: { kind: "agent" as const, role: "pipeline" } };
      if (transport === "send") expect(await host.send(entry)).toMatchObject({ outcome: "steered", turnId: "turn-1" });
      else expect(await (await host.steer(entry)).observe()).toBe("landed");
      expect((await durableStageTurnEvidence("codex", file))?.prompts?.map(row => row.origin)).toEqual(["external", "pipeline"]);
    } finally { await host.release(); }
  });
}

for (const firstDispatch of [false, true]) test(`owner dispatch cutoff survives Codex's internal confirmation await (first dispatch: ${firstDispatch})`, async () => {
  const server = new FakeAppServer(`owner-native-cutoff-${firstDispatch}`);
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  let allowed = true;
  const entry = { id: "owner-native-cutoff", text: "Owner instruction" };
  try {
    const pending = host.send(entry, firstDispatch ? { operationId: entry.id, writerClaim: "fixture", firstDispatch: true } : undefined,
      () => { if (!allowed) throw Error("owner first prompt revoked"); });
    allowed = false;
    await expect(pending).rejects.toThrow("owner first prompt revoked");
    expect(server.requests.some(request => request.method === "turn/start" || request.method === "turn/steer")).toBeFalse();
  } finally { await host.release(); }
});


test("seat launches disable native questions while workers keep them on fresh and adopted Codex", async () => {
  for (const seat of [false, true]) for (const resumed of [false, true]) {
    const server = new FakeAppServer("seat-question-policy");
    const captured: { args?: string[] } = {};
    const options = { cwd: "/repo", operatorDecisionForms: seat, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, captured) };
    const host = resumed ? await CodexAppServerHost.adopt("seat-question-policy", options) : await CodexAppServerHost.start(options);
    try {
      expect(captured.args!.includes("tools.experimental_request_user_input.enabled=false")).toBe(seat);
      const request = server.requests.find(r => r.method === (resumed ? "thread/resume" : "thread/start"))!;
      const config = (request.params as { config: Record<string, unknown> }).config;
      if (seat) {
        expect(config).toMatchObject({ tools: { experimental_request_user_input: { enabled: false } } });
        const hooks = (config.hooks as { PreToolUse: Array<{ matcher: string }> }).PreToolUse;
        expect(hooks.some(group => group.matcher.includes("request_user_input_async"))).toBe(true);
        expect(hooks.some(group => group.matcher.includes("exec_command"))).toBe(true);
      }
      else expect(config).not.toHaveProperty("tools.experimental_request_user_input.enabled");
    } finally { await host.release(); }
  }
});

test("Codex records its stop before EOF can end the native host", async () => {
  const server = new FakeAppServer("host-eof-thread");
  let nativeAlive = true;
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: () => server as never,
    processIdentity: () => nativeAlive ? "fixture-codex-eof" : null, pidAlive: () => nativeAlive, signalProcess: () => {} });
  const process = (await host.health()).exitProcess!;
  const beforeEof: { value: ReturnType<typeof readHostExit> } = { value: null };
  let deliveredEof = false;
  const end = spyOn(server.stdin, "end").mockImplementation(() => {
    if (!deliveredEof) {
      deliveredEof = true;
      beforeEof.value = readHostExit(process);
      nativeAlive = false;
      queueMicrotask(() => { server.emit("exit", 0, null); server.emit("close", 0, null); });
    }
    return server.stdin;
  });
  try {
    await withHostStopOrigin({ path: "deploy-cut", operationId: "eof-operation" }, () => host.release());
    expect(end).toHaveBeenCalled();
    expect(beforeEof.value?.stop).toMatchObject({ path: "deploy-cut", operationId: "eof-operation", signal: "EOF" });
    expect(readHostExit(process)?.exit).toMatchObject({ code: 0, signal: null });
  } finally { end.mockRestore(); await host.release(); }
});

test.each(["sleep", "completed", "streamed", "silent"])("live Codex %s expiry records the reason and last item in the signal and exit receipts", async scenario => {
  const threadId = `codex-watchdog-receipt-${scenario}`;
  const server = new FakeAppServer(threadId, threadId, true);
  const events = new MemoryEventStore();
  const base = Date.parse("2026-11-01T00:00:00Z");
  let now = base, check: (() => Promise<void>) | undefined;
  let exitProcess: HostState["exitProcess"];
  const signals: { signal: NodeJS.Signals; stop: NonNullable<ReturnType<typeof readHostExit>>["stop"] }[] = [];
  const host = await CodexAppServerHost.start({
    cwd: metadataState, eventStore: events, spawnProcess: fakeSpawn(server), shutdownGraceMs: 1,
    readProtocolVersion: () => "0.174.0",
    processIdentity: () => `fixture-watchdog-receipt-${scenario}`, pidAlive: () => true,
    signalProcess: (_pid, signal) => {
      signals.push({ signal, stop: readHostExit(exitProcess)?.stop ?? null });
      server.kill(signal);
    },
    turnSilence: { now: () => now, schedule: callback => { check = callback; return () => { if (check === callback) check = undefined; }; } },
  });
  try {
    await host.send({ id: "fixture-watchdog-delivery", text: "Wait for the result." });
    const state = await host.health();
    const turnId = state.activeTurnRef;
    exitProcess = state.exitProcess;
    expect(turnId).toBe("turn-1");
    const durationMs = 1_800_000;
    const sleepDeadline = base + durationMs + CODEX_SLEEP_GRACE_MS;
    let expiry = base + TURN_SILENCE_MS;
    let lastItemKind = "userMessage";
    if (scenario !== "silent") {
      const item = { type: "sleep", id: "fixture-sleep", durationMs };
      server.notify("item/started", { threadId, turnId, startedAtMs: base, item });
      await waitForCondition(() => events.load(threadId).some(event => event.kind === "item"
        && (event.item as { type?: string }).type === "sleep"), "native sleep start");
      now = sleepDeadline - 1;
      await check!();
      expect(signals).toEqual([]);
      expiry = sleepDeadline;
      lastItemKind = "sleep";
      if (scenario === "completed" || scenario === "streamed") {
        server.notify("item/completed", { threadId, turnId, completedAtMs: now, item });
        await waitForCondition(() => events.load(threadId).some(event => event.kind === "item" && event.phase === "completed"
          && (event.item as { type?: string }).type === "sleep"), "native sleep completion");
        expect(turnSilenceProgress("codex", threadId, turnId!)).toBe(now);
        expiry = now + TURN_SILENCE_MS;
        if (scenario === "streamed") {
          now += 31_000;
          const agentItem = { type: "agentMessage", id: "fixture-answer", text: "" };
          server.notify("item/started", { threadId, turnId, startedAtMs: now, item: agentItem });
          await waitForCondition(() => events.load(threadId).some(event => event.kind === "item"
            && (event.item as { type?: string }).type === "agentMessage"), "empty native message start");
          expect(turnSilenceProgress("codex", threadId, turnId!)).toBe(expiry - TURN_SILENCE_MS);
          server.notify("item/agentMessage/delta", { threadId, turnId, itemId: agentItem.id, delta: "Working" });
          await waitForCondition(() => events.load(threadId).some(event => event.kind === "delta"), "native message delta");
          expect(turnSilenceProgress("codex", threadId, turnId!)).toBe(now);
          expiry = now + TURN_SILENCE_MS;
          lastItemKind = "agentMessage";
        }
      }
    }
    now = expiry - 1;
    await check!();
    expect(signals).toEqual([]);
    now = expiry;
    await check!();
    await host.release();
    const diagnostic = { reason: TURN_SILENCE_REASON, lastItemKind };
    expect(signals.map(event => event.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    for (const { signal, stop } of signals) expect(stop).toMatchObject({ path: "codex-host-fault", signal, ...diagnostic });
    const evidence = readHostExit(exitProcess);
    expect(evidence?.exit).toMatchObject({ code: null, signal: "SIGKILL" });
    expect(evidence?.stop).toMatchObject({ path: "codex-host-fault", signal: "SIGKILL", ...diagnostic });
    expect(hostExitText(evidence)).toContain(`reason: ${TURN_SILENCE_REASON}; last item: ${lastItemKind}`);
  } finally { await host.release(); }
});

test.each([
  [-3_600_000, 0], [3_600_000, 0], [0, 300_000],
] as const)("sleep cap uses first receipt with a %d ms clock step and %d ms delivery delay", async (step, delay) => {
  const threadId = `sleep-clock-step-before-receipt-${step}-${delay}`, turnId = "active-turn";
  const server = new FakeAppServer(threadId, threadId, false, [{ id: turnId, status: "inProgress", items: [] }],
    { type: "active", activeFlags: ["running"] });
  const base = Date.parse("2026-11-01T00:00:00Z");
  const durationMs = CODEX_SLEEP_MAX_MS * 10;
  let wall = base, elapsed = 10_000, check: (() => Promise<void>) | undefined;
  const eventStore = new MemoryEventStore();
  const host = await CodexAppServerHost.adopt(threadId, { cwd: metadataState, eventStore, spawnProcess: fakeSpawn(server),
    pidAlive: () => false, signalProcess: () => {}, readProtocolVersion: () => "0.174.0",
    turnSilence: {
      now: () => wall, elapsedClock: { bootEpoch: "fixture-boot", now: () => elapsed },
      schedule: callback => { check = callback; return () => { if (check === callback) check = undefined; }; },
    },
  });
  try {
    const startedAtMs = wall;
    wall += step + delay;
    elapsed += delay;
    const frame = { threadId, turnId, startedAtMs, item: { type: "sleep", id: "fixture-sleep", durationMs } };
    server.notify("item/started", frame);
    const starts = () => eventStore.load(threadId).filter(event => event.kind === "item" && event.phase === "started" && event.codexSilence).length;
    await waitForCondition(() => starts() === 1, "first native sleep receipt");
    wall += 300_000;
    elapsed += 300_000;
    server.notify("item/started", frame);
    await waitForCondition(() => starts() === 2, "duplicate native sleep receipt");
    const remaining = CODEX_SLEEP_MAX_MS + CODEX_SLEEP_GRACE_MS - 300_000;
    wall += remaining - 1;
    elapsed += remaining - 1;
    await check!();
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: turnId });
    wall++;
    elapsed++;
    await check!();
    expect(await host.health()).toMatchObject({ status: "dead" });
    expect(eventStore.load(threadId)).toContainEqual(expect.objectContaining({
      kind: "item", item: expect.objectContaining({ reason: TURN_SILENCE_REASON, lastItemKind: "sleep" }),
    }));
  } finally { await host.release(); }
});

test.skipIf(process.platform === "win32")("Codex socket direct signal retains the watchdog receipt when the group signal fails", async () => {
  const threadId = "codex-watchdog-socket-fallback", turnId = "active-turn";
  const server = new FakeAppServer(threadId, threadId, false, [{ id: turnId, status: "inProgress", items: [] }],
    { type: "active", activeFlags: ["running"] });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cb-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const listener = Bun.serve({
    unix: socket,
    fetch(request, server) { return server.upgrade(request) ? undefined : new Response(null, { status: 400 }); },
    websocket: {
      open(connection) { server.stdout.on("data", chunk => { connection.send(String(chunk).trimEnd()); }); },
      message(_connection, message) { server.stdin.write(String(message) + "\n"); },
    },
  });
  fs.chmodSync(socket, 0o600);
  const child = ownFixtureTree(spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore" }));
  const owner = captureProcessIdentity(child.pid!);
  const signals: { pid: number; signal: NodeJS.Signals; stop?: NonNullable<ReturnType<typeof readHostExit>>["stop"] }[] = [];
  const send = process.kill;
  const direct = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === owner.pid && signal === "SIGTERM") signals.push({ pid, signal, stop: readHostExit(owner)?.stop ?? null });
    return send(pid, signal);
  });
  const base = Date.parse("2026-11-01T00:00:00Z");
  let now = base, check: (() => Promise<void>) | undefined;
  const events = new MemoryEventStore();
  let host: CodexAppServerHost | undefined;
  try {
    host = await CodexAppServerHost.adopt(threadId, {
      cwd: metadataState, eventStore: events, socketOwner: { endpoint: `codex-unix:${socket}`, process: owner },
      shutdownGraceMs: 250, readProtocolVersion: () => "0.174.0",
      signalProcess: (pid, signal) => { signals.push({ pid, signal }); throw new Error("fixture group signal failure"); },
      turnSilence: { now: () => now, schedule: callback => { check = callback; return () => { if (check === callback) check = undefined; }; } },
    });
    server.notify("item/started", { threadId, turnId, startedAtMs: base, item: { type: "sleep", id: "fixture-sleep", durationMs: 1_800_000 } });
    await waitForCondition(() => events.load(threadId).some(event => event.kind === "item" && event.codexSilence !== undefined),
      "socket native sleep start");
    now = base + 1_800_000 + CODEX_SLEEP_GRACE_MS;
    await check!();
    await host.release();
    const diagnostic = { path: "codex-host-fault", reason: TURN_SILENCE_REASON, lastItemKind: "sleep" };
    expect(signals.filter(({ signal }) => signal === "SIGTERM")).toEqual([
      { pid: -owner.pid, signal: "SIGTERM" },
      { pid: owner.pid, signal: "SIGTERM", stop: expect.objectContaining({ signal: "SIGTERM", ...diagnostic }) },
    ]);
    expect(readHostExit(owner)?.stop).toMatchObject(diagnostic);
  } finally {
    direct.mockRestore();
    try { await host?.release(); } finally {
      await stopFixtureProcess(child);
      listener.stop(true);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

for (const ending of ["release", "external", "code"] as const) test(`Codex host exit observer retains ${ending} status and source after release`, async () => {
  const server = new FakeAppServer("host-exit-thread");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server),
    processIdentity: () => "fixture-codex-host-exit", pidAlive: () => true, shutdownGraceMs: 10,
    signalProcess: (_pid, signal) => {
      queueMicrotask(() => server.emit("close", null, signal));
    } });
  const process = (await host.health()).exitProcess!;
  try {
    expect(process.startIdentity).toBe("fixture-codex-host-exit");
    if (ending === "release") await withHostStopOrigin({ path: "deploy-cut", operationId: "deploy-fixture-operation" }, () => host.release());
    else {
      server.emit("exit", ending === "code" ? 23 : null, ending === "external" ? "SIGKILL" : null);
      server.emit("close", ending === "code" ? 23 : null, ending === "external" ? "SIGKILL" : null);
    }
    const evidence = readHostExit(process)!;
    expect(evidence.exit).toMatchObject({ code: ending === "code" ? 23 : null, signal: ending === "external" ? "SIGKILL" : ending === "release" ? "SIGTERM" : null });
    expect(evidence.stop).toEqual(ending === "release" ? expect.objectContaining({ path: "deploy-cut", operationId: "deploy-fixture-operation" }) : null);
    expect(hostExitText(evidence)).toContain(ending === "release" ? "stopped by deploy-cut" : "no Delegatus stop recorded");
    expect((await host.health()).exitProcess).toEqual(process);
  } finally { await host.release(); }
});


test.each([false, true])("Codex child environments preserve the production evidence folder (resume=%s)", async resumed => {
  const access = materializeStructuredHostAccess(false, { ...process.env }, null);
  const server = new FakeAppServer("evidence-thread");
  const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
  const options = { cwd: metadataState, env: access.env, ...access.codex, ...access.host,
    eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, captured) };
  const host = resumed ? await CodexAppServerHost.adopt("evidence-thread", options) : await CodexAppServerHost.start(options);
  try {
    expect(captured.options?.env?.LLV_EVIDENCE_DIR).toBe(access.env.LLV_EVIDENCE_DIR);
    expect(captured.options?.env?.TMPDIR).toBe(access.env.TMPDIR);
    /* The launched Codex process gets the attempt scratch under the state
       root as TMPDIR, TMP and TEMP, fresh and adopted alike. */
    expect(access.env.TMPDIR).toBe(path.join(access.scratchDirectory!, "tmp"));
    expect(path.dirname(access.scratchDirectory!)).toBe(statePath("scratch"));
    expect(captured.options?.env?.TMP).toBe(access.env.TMPDIR);
    expect(captured.options?.env?.TEMP).toBe(access.env.TMPDIR);
  } finally { await host.release(); access.cleanup(); }
});

/* A Viewer restart finds the host's socket owner dead and re-hosts the row:
   the relaunched engine gets an attempt scratch again, from the production
   adoption pass. */
test.skipIf(process.platform === "win32")("startup re-hosting a Codex row whose socket owner died launches it with its attempt scratch as TMPDIR, TMP and TEMP", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codex-restart-"));
  fs.chmodSync(directory, 0o700);
  const socket = path.join(directory, "rpc.sock");
  const listener = net.createServer(connection => { connection.on("error", () => {}); connection.end(); });
  await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(socket, resolve); });
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId: string = randomUUID();
  /* A turn the restart cut: the row is owed a new engine. */
  addStructuredRestartConversation(registry, directory, { sessionId, status: "live", turn: "busy", activeTurnRef: "turn" });
  /* The recorded owner is a process of this test that has exited. */
  const owner = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  await new Promise<void>((resolve, reject) => { owner.once("spawn", () => resolve()); owner.once("error", reject); });
  const identity = captureProcessIdentity(owner.pid!)!;
  await new Promise<void>(resolve => { owner.once("exit", () => resolve()); owner.stdin!.end(); });
  const stored = registry.readOnlySnapshot().entries[`codex:${sessionId}`]!;
  /* No event of it is retained either, so the new host starts its ledger. */
  registry.upsert({ ...stored, structuredHost: { ...stored.structuredHost!, endpoint: `codex-unix:${socket}`, process: identity, eventCursor: 0, activeTurnRef: null } });
  const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
  const server = new FakeAppServer(sessionId);
  const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
  const hosts: CodexAppServerHost[] = [];
  const launched: Array<{ reconnected: boolean }> = [];
  /* The fake engine runs in no memory cell: the row must record none. */
  const memory = process.env.DELEGATUS_AGENT_MEMORY;
  process.env.DELEGATUS_AGENT_MEMORY = "off";
  try {
    await adoptStructuredHostsAtStartup({ registry, client: runtimeJournalClient(journal),
      orchestratorSeats: () => [],
      schedule: () => ({ unref() {} }),
      resolveCodexOwner: () => null,
      adoptCodexHost: async (nativeId, options) => {
        launched.push({ reconnected: !!options.socketOwner });
        const host = await CodexAppServerHost.adopt(nativeId, { ...options, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server, captured) });
        hosts.push(host);
        return host;
      },
      adoptClaude: async () => [],
    });
    expect(launched).toEqual([{ reconnected: false }]);
    const environment = captured.options!.env!;
    const temporary = environment.TMPDIR!;
    expect(path.basename(temporary)).toBe("tmp");
    expect(path.dirname(path.dirname(temporary))).toBe(statePath("scratch"));
    expect(path.basename(path.dirname(temporary))).toMatch(/^llv-(?:read-only-)?stage-/);
    expect(fs.statSync(temporary).isDirectory()).toBeTrue();
    expect(environment.TMP).toBe(temporary);
    expect(environment.TEMP).toBe(temporary);
    expect(temporary).not.toBe(process.env.TMPDIR);
  } finally {
    await bindStructuredDeliveryQueue([], { registry, client: null });
    for (const host of hosts) await host.release();
    await new Promise<void>(resolve => listener.close(() => resolve()));
    journal.close();
    registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
    if (memory === undefined) delete process.env.DELEGATUS_AGENT_MEMORY; else process.env.DELEGATUS_AGENT_MEMORY = memory;
  }
}, 60_000);

test("native accounting clocks reach the retained time reader through the real Codex producer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-timing-"));
  const threadId = "accounting-thread";
  const server = new FakeAppServer(threadId);
  const events = new FileRuntimeEventStore(root);
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: events, spawnProcess: fakeSpawn(server) });
  const at = (ms: number) => new Date(ms).toISOString();
  try {
    setSystemTime(new Date(1000));
    await host.send({ id: "accounting-turn", text: "Run the check" });
    setSystemTime(new Date(2000));
    server.notify("item/started", { threadId, turnId: "turn-1", item: { id: "tool", type: "commandExecution", command: "true" } });
    setSystemTime(new Date(3000));
    server.notify("item/completed", { threadId, turnId: "turn-1", item: { id: "tool", type: "commandExecution", command: "true", exitCode: 0 } });
    const open = splitAttemptTime(at(1000), at(4000), readNativeTiming(threadId, root));
    expect(open).toMatchObject({ modelMs: 1000, toolsMs: 1000, unknownMs: 1000 });
    setSystemTime(new Date(5000));
    server.notify("turn/completed", { threadId, turn: { id: "turn-1", status: "completed" } });
    expect(splitAttemptTime(at(1000), at(5000), readNativeTiming(threadId, root)))
      .toMatchObject({ modelMs: 3000, toolsMs: 1000, unknownMs: 0 });
  } finally { setSystemTime(); await host.release(); }
});

test("a Codex host keeps a bounded event window, replays older events from its ledger and keeps turn boundaries", async () => {
  const threadId = "event-window-thread";
  const eventStore = new MemoryEventStore();
  const retained = (host: CodexAppServerHost) => (host as unknown as { events: RuntimeEvent[] }).events.length;
  const replay = async (host: CodexAppServerHost, count: number) => {
    const stream = host.attach(0)[Symbol.asyncIterator]();
    const events: RuntimeEvent[] = [];
    while (events.length < count) events.push((await stream.next()).value as RuntimeEvent);
    await stream.return?.(undefined);
    return events;
  };
  const server = new FakeAppServer(threadId);
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
  server.notify("turn/started", { threadId, turn: { id: "turn-first" } });
  server.notify("turn/completed", { threadId, turn: { id: "turn-first", status: "interrupted" } });
  server.notify("turn/started", { threadId, turn: { id: "turn-long" } });
  const deltas = HOST_EVENT_WINDOW * 2;
  for (let index = 0; index < deltas; index++) {
    server.notify("item/agentMessage/delta", { threadId, turnId: "turn-long", delta: `part ${index} ` });
  }
  server.notify("turn/completed", { threadId, turn: { id: "turn-long", status: "completed" } });
  await waitForCondition(() => eventStore.load(threadId).some(event => event.kind === "turn-ended" && event.turnId === "turn-long"), "the long turn to end");
  const ledger = eventStore.load(threadId);
  expect(ledger.length).toBeGreaterThan(deltas);
  expect(retained(host)).toBeLessThanOrEqual(HOST_EVENT_WINDOW * 1.25);
  // A reader from the start gets every event, the older ones from the ledger.
  expect(await replay(host, ledger.length)).toEqual(ledger);
  // The first turn's boundaries left the window long ago and still answer.
  expect(host.tierCutEvidence("turn-first")).toBe("turn-ended");
  await host.release();

  // Adoption reconciles against the whole ledger, then keeps only the window.
  const resumed = new FakeAppServer(threadId, threadId, false, [
    { id: "turn-first", status: "interrupted", items: [] },
    { id: "turn-long", status: "completed", items: [] },
  ]);
  const adopted = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore, spawnProcess: fakeSpawn(resumed) });
  const after = eventStore.load(threadId);
  expect(after.filter(event => event.kind === "turn-started" && event.turnId === "turn-first")).toHaveLength(1);
  expect(after.filter(event => event.kind === "turn-started" && event.turnId === "turn-long")).toHaveLength(1);
  expect(retained(adopted)).toBeLessThanOrEqual(HOST_EVENT_WINDOW * 1.25);
  expect(await replay(adopted, after.length)).toEqual(after);
  expect(adopted.tierCutEvidence("turn-first")).toBe("turn-ended");
  await adopted.release();
});

test("heap counters observe events and subscriber queues without consuming them", async () => {
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(new FakeAppServer("heap-counter-thread")) });
  const before = host.heapAttribution();
  const stop = host.onStateChange(() => {});
  const stream = host.attach(0)[Symbol.asyncIterator]();
  try {
    expect(before.engine).toBe("codex");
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

test("central native completion releases an unanswered old tool and admits the next ordinary message", async () => {
  const server = new FakeAppServer("central-completion");
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server) });
  try {
    await host.send({ id: "first-central-message", text: "first" });
    server.notify("item/started", { threadId: host.identity.threadId, turnId: "turn-1",
      item: { id: "historical-tool", type: "commandExecution", status: "inProgress" } });
    expect(host.reconcileAgentStateTerminal("older-turn", "older-turn", 1000)).toBe(false);
    expect(host.reconcileAgentStateTerminal("turn-1", "turn-1", 1000)).toBe(true);
    expect(host.agentStateMemory().activeTurnRef).toBeNull();
    expect(await host.send({ id: "second-central-message", text: "second" })).toMatchObject({ outcome: "turn-started", turnId: "turn-2" });
    expect(host.reconcileAgentStateTerminal("turn-1", "turn-1", 1000)).toBe(false);
    expect(host.agentStateMemory().activeTurnRef).toBe("turn-2");
  } finally { await host.release(); }
});

test.each(["memory", "file"])("a settled host releases idle events, replays to subscribers and refills on its next turn (%s)", async kind => {
  const eventStore = kind === "file"
    ? new FileRuntimeEventStore(fs.mkdtempSync(path.join(os.tmpdir(), "host-refill-"))) : new MemoryEventStore();
  const server = new FakeAppServer("idle-window-thread");
  const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore, spawnProcess: fakeSpawn(server) });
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
    expect(await host.releaseIdleEventWindow(() => true)).toBeTrue();
    await host.send({ id: "next-idle-turn", text: "continue" });
    expect(host.heapAttribution().events).toBeGreaterThan(0);
  } finally { idle.cleanup(); await host.release(); }
});

test("large tool payloads retain previews after live writes and adoption without duplicate reconciliation", async () => {
  const threadId = "preview-window-thread";
  const eventStore = new MemoryEventStore();
  const item = { id: "large-command", type: "commandExecution", command: "printf output", exitCode: 7, aggregatedOutput: "output".repeat(10_000) };
  const server = new FakeAppServer(threadId);
  const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
  const check = async (current: CodexAppServerHost) => {
    const stored = eventStore.load(threadId);
    const stream = current.attach(0)[Symbol.asyncIterator]();
    try {
      const replay: RuntimeEvent[] = [];
      for (let index = 0; index < stored.length; index++) replay.push((await stream.next()).value as RuntimeEvent);
      const command = replay.find(event => event.kind === "item" && (event.item as { id?: string }).id === item.id);
      expect(command).toMatchObject({ item: { id: item.id, exitCode: 7, aggregatedOutput: expect.stringContaining("[truncated; original UTF-8 bytes: 60000;") } });
      expect(stored.find(event => event.kind === "item" && (event.item as { id?: string }).id === item.id)).toMatchObject({ item });
      expect(current.heapAttribution()).toMatchObject({ trimmedEvents: 1 });
      expect(current.heapAttribution().windowBytes).toBeLessThanOrEqual(current.heapAttribution().windowByteLimit);
    } finally { await stream.return?.(); }
  };
  try {
    server.notify("turn/started", { threadId, turn: { id: "preview-turn" } });
    server.notify("item/completed", { threadId, turnId: "preview-turn", item });
    server.notify("turn/completed", { threadId, turn: { id: "preview-turn", status: "completed" } });
    await waitForCondition(() => eventStore.load(threadId).some(event => event.kind === "turn-ended"), "preview turn to end");
    await check(host);
  } finally { await host.release(); }
  const resumed = new FakeAppServer(threadId, threadId, false, [{ id: "preview-turn", status: "completed", items: [item] }]);
  const adopted = await CodexAppServerHost.adopt(threadId, { cwd: "/repo", eventStore, spawnProcess: fakeSpawn(resumed) });
  try {
    await check(adopted);
    expect(eventStore.load(threadId).filter(event => event.kind === "item" && (event.item as { id?: string }).id === item.id)).toHaveLength(1);
  } finally { await adopted.release(); }
});


test.each(["item/reasoning/summaryTextDelta", "item/reasoning/textDelta"])("live reasoning refreshes Codex silence without answering: %s", async method => {
  for (const adopt of [false, true]) {
    let now = Date.parse("2026-11-01T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
    const threadId = `reasoning-${method.split("/").at(-1)}-${adopt}`, turnId = adopt ? "resumed-turn" : "turn-1";
    const store = new MemoryEventStore();
    const server = new FakeAppServer(threadId, threadId, false,
      adopt ? [{ id: turnId, status: "inProgress", items: [] }] : [], adopt ? { type: "active", activeFlags: ["running"] } : { type: "idle" },
      adopt ? { method, params: { threadId, turnId, itemId: "buffered-thought", delta: "Buffered reasoning" } } : null);
    const opts = { cwd: metadataState, eventStore: store, spawnProcess: fakeSpawn(server),
      turnSilence: { now: () => now, schedule: (callback: () => Promise<void>) => { deadline = callback; return () => {}; } } };
    const host = adopt ? await CodexAppServerHost.adopt(threadId, opts) : await CodexAppServerHost.start(opts);
    try {
      if (!adopt) await host.send({ id: "reasoning-request", text: "reason through the request" });
      const bufferedOutput = store.load(threadId).filter(event => event.kind === "item"
        && (event.item as { text?: string }).text === "Buffered reasoning");
      expect(bufferedOutput).toHaveLength(adopt ? 1 : 0);
      if (adopt) expect(bufferedOutput[0]).toMatchObject({ codexSilence: { wallAt: now, output: true } });
      now += 14 * 60_000;
      server.notify(method, { threadId, turnId, itemId: "thought", summaryIndex: 0, contentIndex: 0, delta: "Fresh reasoning" });
      await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && (event.item as { text?: string }).text === "Fresh reasoning"), "reasoning activity");
      now += 60_000; await deadline!();
      expect(await host.health()).toMatchObject({ status: "active" });
      expect(store.load(threadId).filter(event => event.kind === "delta" || event.kind === "turn-ended")).toEqual([]);
      now += 14 * 60_000; await deadline!();
      expect(await host.health()).toMatchObject({ status: "dead" });
      expect(store.load(threadId).some(event => event.kind === "item" && (event.item as { reason?: string }).reason === "turn-silence-timeout")).toBe(true);
    } finally { await host.release(); }
  }
});

test.each(["foreign-thread", "old-turn", "empty", "writer"])("Codex reasoning cannot renew silence from %s", async mode => {
  let now = Date.parse("2026-11-01T00:00:00Z"), deadline: (() => Promise<void>) | undefined;
  const threadId = `fenced-reasoning-${mode}`, store = new MemoryEventStore(), server = new FakeAppServer(threadId);
  const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore: store, spawnProcess: fakeSpawn(server),
    turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } });
  try {
    await host.send({ id: "reasoning-request", text: "reason through the request" });
    now += 14 * 60_000;
    if (mode === "writer") host.setWriterFence(() => false);
    server.notify("item/reasoning/textDelta", { threadId: mode === "foreign-thread" ? "other-thread" : threadId,
      turnId: mode === "old-turn" ? "old-turn" : "turn-1", itemId: "thought", delta: mode === "empty" ? " " : "Unowned reasoning" });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.load(threadId).some(event => event.kind === "item" && (event.item as { type?: string }).type === "reasoning")).toBe(false);
    host.setWriterFence(() => true);
    now += 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "dead" });
  } finally { await host.release(); }
});


for (const phase of ["started", "completed"]) for (const content of ["empty", "whitespace", "blocks"]) {
  test.each(["reasoning", "agentMessage"])(`empty native envelopes preserve both deadlines: ${phase}/${content}/%s`, async type => {
    const base = Date.parse("2026-11-03T00:00:00Z");
    let now = base, deadline: (() => Promise<void>) | undefined;
    const threadId = `empty-envelope-${phase}-${content}-${type}`, store = new MemoryEventStore(), server = new FakeAppServer(threadId);
    const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore: store, spawnProcess: fakeSpawn(server),
      turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } });
    try {
      setSystemTime(base);
      await host.send({ id: "empty-envelope-request", text: "perform work" });
      now += 14 * 60_000; setSystemTime(now);
      const item = { type, id: "empty-envelope", text: content === "whitespace" ? " \n " : "",
        summary: content === "blocks" ? [{ type: "summary_text", text: " " }] : [],
        content: content === "blocks" ? [{ type: "text", text: " " }] : [] };
      server.notify(`item/${phase}`, { threadId, turnId: "turn-1", item });
      await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && (event.item as { id?: string }).id === item.id), "native envelope retained");
      const response = wakeResponseEvidenceFromEvents({ clientMessageId: "empty-envelope-request", operationId: "empty-envelope-request",
        conversationId: "conversation_fixture", seatEpoch: 7, turnId: "turn-1", deliveredAt: new Date(base).toISOString(),
        progressAt: new Date(base).toISOString(), boundMs: TURN_SILENCE_MS, action: "pending" }, store.load(threadId) as unknown as Record<string, unknown>[]);
      // Check the independent tick reader too, before the host expires.
      now += 60_000; await deadline!();
      expect({ status: (await host.health()).status, progressAt: response.progressAt })
        .toEqual({ status: "dead", progressAt: undefined });
      expect(store.load(threadId).some(event => event.kind === "item" && (event.item as { reason?: string }).reason === "turn-silence-timeout")).toBe(true);
    } finally { setSystemTime(); await host.release(); }
  });
}

test.each(["reasoning", "agentMessage", "commandExecution"])("meaningful native envelopes retain progress and owned tools: %s", async type => {
  const base = Date.parse("2026-11-03T00:00:00Z");
  let now = base, deadline: (() => Promise<void>) | undefined;
  const threadId = `meaningful-envelope-${type}`, store = new MemoryEventStore(), server = new FakeAppServer(threadId);
  const host = await CodexAppServerHost.start({ cwd: metadataState, eventStore: store, spawnProcess: fakeSpawn(server),
    turnSilence: { now: () => now, schedule: callback => { deadline = callback; return () => {}; } } });
  try {
    setSystemTime(base);
    await host.send({ id: "meaningful-request", text: "perform work" });
    now += 14 * 60_000; setSystemTime(now);
    const item = { type, id: "meaningful-item", status: "inProgress",
      ...(type === "reasoning" ? { summary: [{ type: "summary_text", text: "A real thought" }] }
        : type === "agentMessage" ? { text: "A real answer" } : { command: "owned foreground work" }) };
    server.notify("item/started", { threadId, turnId: "turn-1", item });
    await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && (event.item as { id?: string }).id === item.id), "meaningful native item retained");
    const response = wakeResponseEvidenceFromEvents({ clientMessageId: "meaningful-request", operationId: "meaningful-request",
      conversationId: "conversation_fixture", seatEpoch: 7, turnId: "turn-1", deliveredAt: new Date(base).toISOString(),
      progressAt: new Date(base).toISOString(), boundMs: TURN_SILENCE_MS, action: "pending" }, store.load(threadId) as unknown as Record<string, unknown>[]);
    expect(response.progressAt).toBeDefined();
    expect(response.answered).toBe(false);
    now += 60_000; await deadline!();
    expect(await host.health()).toMatchObject({ status: "active" });
    if (type === "commandExecution") {
      now += 30 * 60_000; await deadline!();
      expect(await host.health()).toMatchObject({ status: "active" });
      server.notify("item/completed", { threadId, turnId: "turn-1", item: { ...item, status: "completed" } });
      await waitForCondition(() => store.load(threadId).some(event => event.kind === "item" && event.phase === "completed" && (event.item as { id?: string }).id === item.id), "owned command completed");
    }
    now += TURN_SILENCE_MS; await deadline!();
    expect(await host.health()).toMatchObject({ status: "dead" });
  } finally { setSystemTime(); await host.release(); }
});

/* docs/investigations/intelligent-ui.md, cases 6, 8 and 9: one turn streamed in
   Codex's own shape (agent-message deltas with their item ids and the
   completed items) through this host's parser. */
{
  let turns = 0;
  defineVisualReplayCases("codex", async (parts) => {
    const turn = ++turns;
    const threadId = `visual-replay-thread-${turn}`;
    const turnId = `visual-replay-turn-${turn}`;
    const eventStore = new MemoryEventStore();
    const server = new FakeAppServer(threadId);
    const host = await CodexAppServerHost.start({ cwd: "/repo", eventStore, spawnProcess: fakeSpawn(server) });
    const lines: string[] = [];
    try {
      server.notify("turn/started", { threadId, turn: { id: turnId } });
      parts.forEach((deltas, index) => {
        const itemId = `visual-replay-item-${turn}-${index}`;
        for (const delta of deltas) server.notify("item/agentMessage/delta", { threadId, turnId, itemId, delta });
        server.notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: itemId, text: deltas.join("") } });
        lines.push(JSON.stringify({ type: "response_item", timestamp: "2026-11-30T16:40:00.000Z",
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: deltas.join("") }] } }));
      });
      server.notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
      await Bun.sleep(0);
      return { events: eventStore.load(threadId), lines };
    } finally { await host.release(); }
  });
}

describe("persistent mode", () => {
  const ASTRA = { id: "gpt-6.3-astra", isDefault: true, inputModalities: ["text"],
    supportedReasoningEfforts: ["high", "persistent"].map(reasoningEffort => ({ reasoningEffort, description: "" })) };
  const SOL = { id: "gpt-6.1-sol", inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] };
  const HOUR = 3_600_000;
  const turnRow = (id: string, status = "inProgress") => ({ id, status, items: [] });
  function clocked() {
    const clock = { now: Date.parse("2026-11-01T00:00:00Z"), dueAt: Infinity, check: undefined as (() => Promise<void>) | undefined };
    const turnSilence = { now: () => clock.now, schedule: (callback: () => Promise<void>, delay: number) => {
      clock.check = callback; clock.dueAt = clock.now + delay;
      return () => { if (clock.check === callback) { clock.check = undefined; clock.dueAt = Infinity; } };
    } };
    /** Runs every deadline that falls due, each at its own moment. */
    const pass = async (ms: number) => {
      const end = clock.now + ms;
      while (clock.check && clock.dueAt <= end) { clock.now = Math.max(clock.now, clock.dueAt); await clock.check(); }
      clock.now = end;
    };
    return { clock, turnSilence, pass };
  }
  type Options = { server?: FakeAppServer; adopt?: boolean; model?: string | null; replacesThreadModel?: string; effort?: string | null; version?: string; time?: ReturnType<typeof clocked> };
  async function persistentHost(threadId: string, options: Options = {}) {
    const time = options.time ?? clocked();
    const server = options.server ?? (options.adopt
      ? new FakeAppServer(threadId, threadId, false, [turnRow("turn-1")], { type: "active", activeFlags: [] })
      : new FakeAppServer(threadId));
    server.modelList = [ASTRA, SOL];
    server.readStatus ??= { type: "active", activeFlags: [] };
    server.paginatedHistory = true;
    server.readTurns ??= [turnRow("turn-1")];
    const settings = { cwd: metadataState, eventStore: new MemoryEventStore(), spawnProcess: fakeSpawn(server), requestTimeoutMs: 5_000,
      readProtocolVersion: () => options.version ?? "0.180.0",
      ...(options.replacesThreadModel ? { replacesThreadModel: options.replacesThreadModel, socketOwner: { endpoint: "codex-unix:/fixture/rpc.sock", process: { pid: 4242, startIdentity: "fixture" } } } : {}),
      ...(options.model === null ? {} : { model: options.model ?? "gpt-6.3-astra" }), ...(options.effort === null ? {} : { effort: options.effort ?? "persistent" }), turnSilence: time.turnSilence };
    const reconnect = options.replacesThreadModel ? spyOn(CodexSocketTransport, "reconnect").mockResolvedValue(server as unknown as CodexSocketTransport) : null;
    try {
      const host = options.adopt ? await CodexAppServerHost.adopt(threadId, settings) : await CodexAppServerHost.start(settings);
      return { host, server, ...time };
    } finally { reconnect?.mockRestore(); }
  }
  const turnStarts = (server: FakeAppServer) => server.requests.filter(request => request.method === "turn/start").map(request => request.params as Record<string, unknown>);

  test("the turn starts with the effort, sleeps and thinks for a day, and takes steer and stop throughout", async () => {
    const threadId = "persistent-day";
    const { host, server, clock, pass } = await persistentHost(threadId);
    try {
      await host.send({ id: "go", text: "keep going" });
      expect(turnStarts(server)[0]).toMatchObject({ effort: "persistent" });
      expect(await host.health()).toMatchObject({ activeTurnEffort: "persistent" });
      server.notify("item/started", { threadId, turnId: "turn-1", startedAtMs: clock.now, item: { type: "sleep", id: "long-sleep", durationMs: 10 * HOUR } });
      await pass(24 * HOUR);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1" });
      expect(await host.send({ id: "steer", text: "look there too", expectedTurnId: "turn-1" } as never)).toMatchObject({ outcome: "steered", turnId: "turn-1" });
      await host.interrupt("turn-1");
      expect(server.requests.some(request => request.method === "turn/interrupt")).toBeTrue();
    } finally { await host.release(); }
  });

  test("a Viewer that adopts a running turn takes its effort from that turn, whatever the profile now says", async () => {
    for (const [turn, profile] of [["persistent", "high"], ["persistent", null], ["high", "persistent"]] as const) {
      const threadId = `persistent-adopted-${turn}-${profile}`;
      const time = clocked();
      const before = await persistentHost(threadId, { effort: turn, time });
      await before.host.send({ id: "go", text: "keep going" });
      // The predecessor goes without ending the turn: its checkpoint is all that is left.
      const after = await persistentHost(threadId, { adopt: true, effort: profile, time });
      try {
        expect(await after.host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1", activeTurnEffort: turn });
        await after.pass(turn === "persistent" ? 24 * HOUR : HOUR / 2);
        expect(await after.host.health()).toMatchObject(turn === "persistent" ? { status: "active", activeTurnRef: "turn-1" } : { status: "dead" });
      } finally { await after.host.release(); await before.host.release(); }
    }
  });

  test("without a checkpoint the adopted turn runs at the effort Codex reports for its thread", async () => {
    const threadId = "persistent-adopted-reported";
    const server = new FakeAppServer(threadId, threadId, false, [turnRow("turn-1")], { type: "active", activeFlags: [] });
    server.threadResponseExtra = { reasoningEffort: "persistent" };
    const { host, pass } = await persistentHost(threadId, { adopt: true, effort: "high", server });
    try {
      await pass(24 * HOUR);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1", activeTurnEffort: "persistent" });
    } finally { await host.release(); }
  });

  test("one failed read keeps the turn and the next one renews it", async () => {
    const { host, server, pass } = await persistentHost("persistent-transient");
    try {
      await host.send({ id: "go", text: "keep going" });
      server.readError = "database is locked";
      await pass(HOUR / 4);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1" });
      server.readError = null;
      await pass(6 * HOUR);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1" });
    } finally { await host.release(); }
  });

  test("a thread that is no longer active, an app-server that answers nothing and an exited process each end the turn", async () => {
    const idle = await persistentHost("persistent-idle-thread");
    const wedged = await persistentHost("persistent-wedged");
    const exited = await persistentHost("persistent-exited");
    try {
      for (const { host } of [idle, wedged, exited]) await host.send({ id: "go", text: "keep going" });
      idle.server.readStatus = { type: "idle" };
      wedged.server.readError = "request timed out";
      await idle.pass(HOUR / 4);
      // Silence has to repeat before it ends a turn, and it does not repeat for long.
      await wedged.pass(HOUR / 4);
      expect(await wedged.host.health()).toMatchObject({ status: "active" });
      await wedged.pass(HOUR / 4);
      exited.server.emit("exit", 1, null);
      exited.server.emit("close", 1, null);
      for (const { host } of [idle, wedged, exited]) expect(await host.health()).toMatchObject({ status: "dead", activeTurnRef: null });
    } finally { for (const { host } of [idle, wedged, exited]) await host.release(); }
  });

  test("a later turn on the same thread settles the one whose end never arrived instead of renewing it", async () => {
    const { host, server, pass } = await persistentHost("persistent-moved-on");
    const events: RuntimeEvent[] = [];
    const unsubscribe = (async () => { for await (const event of host.attach(0)) events.push(event); })();
    try {
      await host.send({ id: "go", text: "keep going" });
      server.readTurns = [turnRow("turn-1", "completed"), turnRow("turn-2")];
      await pass(HOUR / 4);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-2" });
      await pass(3 * HOUR);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-2" });
    } finally { await host.release(); await unsubscribe; }
    expect(events.filter(event => event.kind === "turn-ended")).toMatchObject([{ turnId: "turn-1", status: "completed" }]);
  });

  test("another effort keeps the fifteen-minute rule, and a switch out of the mode applies to the next turn", async () => {
    const { host, server, pass } = await persistentHost("persistent-switched");
    try {
      await host.send({ id: "go", text: "keep going" });
      server.notify("turn/completed", { threadId: "persistent-switched", turn: { id: "turn-1", status: "completed", items: [] } });
      await waitForCondition(async () => (await host.health()).activeTurnRef === null, "first turn end");
      await host.send({ id: "next", text: "one more", runtime: { effort: "high" } });
      expect(turnStarts(server).at(-1)).toMatchObject({ effort: "high" });
      expect(await host.health()).toMatchObject({ activeTurnEffort: "high" });
      await pass(HOUR / 4);
      expect(await host.health()).toMatchObject({ status: "dead" });
    } finally { await host.release(); }
  });

  test("an account configured for the mode does not put work in it; an ordinary default is left alone", async () => {
    const inherited = new FakeAppServer("persistent-native-default");
    inherited.nativeConfig = { model_reasoning_effort: "persistent" };
    inherited.threadResponseExtra = { reasoningEffort: "persistent" };
    const ordinary = new FakeAppServer("ordinary-native-default");
    ordinary.nativeConfig = { model_reasoning_effort: "xhigh" };
    ordinary.threadResponseExtra = { reasoningEffort: "xhigh" };
    const a = await persistentHost("persistent-native-default", { effort: null, server: inherited });
    const b = await persistentHost("ordinary-native-default", { effort: null, server: ordinary });
    const config = (server: FakeAppServer) => (server.requests.find(request => request.method === "thread/start")!.params as { config: Record<string, unknown> }).config;
    try {
      for (const { host } of [a, b]) await host.send({ id: "go", text: "work" });
      expect(config(inherited).model_reasoning_effort).toBe("high");
      expect(turnStarts(inherited)[0]!.effort).toBe("high");
      expect(config(ordinary)).not.toHaveProperty("model_reasoning_effort");
      expect(turnStarts(ordinary)[0]).not.toHaveProperty("effort");
      await a.pass(HOUR / 4);
      expect(await a.host.health()).toMatchObject({ status: "dead" });
    } finally { for (const { host } of [a, b]) await host.release(); }
  });

  test("a stopped thread resumed with another model runs its next bare turn on the chosen pair", async () => {
    const resumed = new FakeAppServer("persistent-resumed-model", "persistent-resumed-model", false, [turnRow("turn-0", "completed")], { type: "idle" });
    resumed.threadModel = "gpt-6.1-sol";
    const { host } = await persistentHost("persistent-resumed-model", { adopt: true, server: resumed });
    try {
      await host.send({ id: "bare", text: "go on" });
      expect(turnStarts(resumed)).toMatchObject([{ model: "gpt-6.3-astra", effort: "persistent" }]);
      resumed.notify("turn/completed", { threadId: "persistent-resumed-model", turn: { id: "turn-1", status: "completed", items: [] } });
      await waitForCondition(async () => (await host.health()).activeTurnRef === null, "resumed turn end");
      await host.send({ id: "second", text: "and on" });
      expect(turnStarts(resumed)[1]).not.toHaveProperty("model");
    } finally { await host.release(); }
  });

  /** The host's own start of a queued entry, which carries no settings of its own. */
  const withdrawn = async (host: CodexAppServerHost, threadId: string, expectedTurnId: string | null = null, id = "op-withdrawn") => {
    const entry: NativeQueueRecord = { entryId: id, conversationId: `conversation_${threadId}`, binding: { threadId, accountId: null }, profilePolicy: "thread-at-dispatch", state: "withdrawn", revision: 1,
      versions: [{ revision: 1, operationId: id, text: "held message", images: [], contentDigest: "sha256:abc" }], clientUserMessageId: id, nativeSubmissionId: null,
      mutationOperationId: null, dispatchedRevision: null, dispatchedTurnId: null, proof: null, reason: null };
    entry.versions[0]!.input = await host.nativeQueue!.prepare(entry, entry.versions[0]!);
    return host.nativeQueue!.sendWithdrawn(entry, expectedTurnId);
  };
  const settingsUpdates = (server: FakeAppServer) => server.requests.filter(request => request.method === "thread/settings/update").map(request => request.params);
  const stopped = (threadId: string, reasoningEffort: string, model?: string) => {
    const server = new FakeAppServer(threadId, threadId, false, [turnRow("turn-0", "completed")], { type: "idle" });
    server.threadResponseExtra = { reasoningEffort };
    if (model) server.threadModel = model;
    return server;
  };

  test("a queued message the host starts itself names the chosen effort in both directions, and a steer names none", async () => {
    for (const [native, chosen] of [["persistent", "high"], ["high", "persistent"]] as const) {
      const threadId = `persistent-withdrawn-${chosen}`;
      const server = stopped(threadId, native);
      const { host } = await persistentHost(threadId, { adopt: true, effort: chosen, server });
      try {
        // Entries Codex starts from its own queue run at the thread's settings, so those follow the choice first.
        expect(settingsUpdates(server)).toMatchObject([{ threadId, effort: chosen }]);
        expect(await withdrawn(host, threadId)).toEqual({ turnId: "turn-1" });
        expect(turnStarts(server)).toMatchObject([{ effort: chosen, clientUserMessageId: "op-withdrawn" }]);
        expect(await host.health()).toMatchObject({ activeTurnEffort: chosen });
        await withdrawn(host, threadId, "turn-1", "op-steered");
        expect(server.requests.find(request => request.method === "turn/steer")!.params).not.toHaveProperty("effort");
      } finally { await host.release(); }
    }
  });

  test("a queued message is refused by model name where the mode does not run, and no turn starts", async () => {
    const server = stopped("persistent-withdrawn-refused", "high", "gpt-6.1-sol");
    const { host } = await persistentHost("persistent-withdrawn-refused", { adopt: true, model: "gpt-6.1-sol", server });
    try {
      await expect(withdrawn(host, "persistent-withdrawn-refused")).rejects.toThrow(/persistent mode is not available for gpt-6\.1-sol/);
      expect(turnStarts(server)).toEqual([]);
      expect(settingsUpdates(server)).toEqual([]);
    } finally { await host.release(); }
  });

  test("the model a resume chose survives a Viewer restart before the first turn, and is not owed after it", async () => {
    const threadId = "persistent-owed-model";
    const first = await persistentHost(threadId, { adopt: true, server: stopped(threadId, "high", "gpt-6.1-sol") });
    const columns = codexHostColumns(await first.host.health(), 1);
    expect(columns.replacesThreadModel).toBe("gpt-6.3-astra");
    await first.host.release();
    // The process kept its thread on Sol; the Viewer that reconnects knows only what was recorded.
    const server = stopped(threadId, "high", "gpt-6.1-sol");
    const { host } = await persistentHost(threadId, { adopt: true, server, model: null, replacesThreadModel: columns.replacesThreadModel });
    try {
      await host.send({ id: "bare", text: "go on" });
      expect(turnStarts(server)).toMatchObject([{ model: "gpt-6.3-astra", effort: "persistent" }]);
      expect(codexHostColumns(await host.health(), 1)).not.toHaveProperty("replacesThreadModel");
    } finally { await host.release(); }
  });

  test("an active thread whose history says nothing about the turn is neither ended nor taken for working", async () => {
    const silent: [string, (server: FakeAppServer) => void][] = [
      ["list-fails", server => { server.turnsError = "history is unavailable"; }],
      ["empty", server => { server.readTurns = []; }],
      ["stale", server => { server.readTurns = [turnRow("turn-1", "completed")]; }],
      ["malformed", server => { server.readTurns = [{ status: "inProgress", items: [] } as never]; }],
    ];
    for (const [name, silence] of silent) {
      const threadId = `persistent-ambiguous-${name}`;
      const { host, server, pass } = await persistentHost(threadId);
      const events: RuntimeEvent[] = [];
      const reading = (async () => { for await (const event of host.attach(0)) events.push(event); })();
      try {
        await host.send({ id: "go", text: "keep going" });
        silence(server);
        await pass(3 * HOUR);
        expect({ name, ...await host.health() }).toMatchObject({ name, status: "active", activeTurnRef: "turn-1" });
        // History comes back and names another turn: that is what ends the recorded one.
        server.turnsError = null;
        server.readTurns = [turnRow("turn-1", "completed"), turnRow("turn-2")];
        await pass(HOUR / 60);
        expect({ name, ...await host.health() }).toMatchObject({ name, status: "active", activeTurnRef: "turn-2" });
      } finally { await host.release(); await reading; }
      expect(events.filter(event => event.kind === "item" && (event.item as { reason?: string }).reason === "turn-silence-held")).toHaveLength(1);
    }
  });

  test("a call whose result never arrives holds the turn only while Codex still runs it", async () => {
    for (const outcome of ["ongoing", "idle", "replaced"] as const) {
      const threadId = `persistent-lost-tool-${outcome}`;
      const { host, server, clock, pass } = await persistentHost(threadId);
      try {
        await host.send({ id: "go", text: "keep going" });
        server.notify("item/started", { threadId, turnId: "turn-1", startedAtMs: clock.now, item: { type: "commandExecution", id: "long-build", command: "make", status: "inProgress" } });
        await pass(6 * HOUR);
        expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "turn-1" });
        if (outcome === "idle") server.readStatus = { type: "idle" };
        if (outcome === "replaced") server.readTurns = [turnRow("turn-1", "completed"), turnRow("turn-2")];
        await pass(HOUR / 2);
        expect(await host.health()).toMatchObject(outcome === "idle" ? { status: "dead" } : { status: "active", activeTurnRef: outcome === "replaced" ? "turn-2" : "turn-1" });
      } finally { await host.release(); }
    }
  });

  test("a CLI older than the mode refuses the turn by model name, whatever the catalog lists", async () => {
    const { host, server } = await persistentHost("persistent-old-cli", { version: "0.175.0" });
    try {
      await expect(host.send({ id: "go", text: "keep going" })).rejects.toThrow(/gpt-6\.3-astra.*0\.175\.0/);
      expect(turnStarts(server)).toEqual([]);
    } finally { await host.release(); }
  });
});
