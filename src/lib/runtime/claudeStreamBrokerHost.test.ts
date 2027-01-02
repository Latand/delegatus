import { defineVisualReplayCases } from "@/components/feed/visual/replayCases";
import { once } from "node:events";
import { idleWindowFixture } from "./fixtures/idleEventWindow";
import { readNativeTiming } from "./attemptTiming";
import { splitAttemptTime } from "@/lib/pipelines/accounting";
import { readHostExit, withHostStopOrigin } from "./hostExit";
import { SOURCE_STATES, chooseSource, sourceTurnsEnginesOff } from "@/lib/memory/fixtures/source";
import { agentPublicationIdentityEnv } from "@/lib/git/agentPublicationIdentity";
import { packageCacheDefaults } from "@/lib/packageCacheEnv";
import { fakeAgentMemory, fakeHostMemory } from "./fixtures/agentMemory";
import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { statePath } from "@/lib/configDir";
import type { RegistryFile } from "@/lib/agent/registry";
import { readConfirmedSendEvidence } from "./confirmedSend";

import { AgentRegistry, setAgentRegistryForTests, type AgentRegistryStorageOptions } from "@/lib/agent/registry";
import { registryLockHolder, type RegistryLockHolder } from "@/lib/agent/registryLockHolderFixture";
import { defaultRegistrySqliteFilename } from "@/lib/agent/registryBackendIdentity";
import { RuntimeJournal } from "@/runtime-host/journal";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { STRUCTURED_HOST_STAMP_ENV, structuredHostStamp } from "@/lib/scanner/process";
import { viewerMcpServerEnv } from "@/lib/agent/spawnPolicy";
import { clearTelegramConnection, saveTelegramSession, writeTelegramConnection, TELEGRAM_CONNECTOR_TOKEN_ENV } from "@/lib/telegram/sessionStore";
import { TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE } from "./telegramConnectorEnv";

import {
  claudeCliAuthStatus,
  claudeHostEndText,
  terminalClaudeExitReason,
  ClaudeStreamBrokerHost,
  CLAUDE_TREE_UNCAPTURED,
  type ClaudeStreamBrokerHostOptions,
  type ClaudeDeliveryConfirmation,
  FileClaudeDeliveryLedger,
  NATIVE_MULTI_AGENT_DENY_FLAG,
  type ClaudeDeliveryLedger,
  type ClaudeDeliveryState,
} from "./claudeStreamBrokerHost";

import { FileRuntimeEventStore, type RuntimeEventStore } from "./eventStore";
import { StructuredDeliveryQueue } from "./structuredDeliveryQueue";
import { DeliveryProgressStore } from "./deliveryProgress";
import { observeDeliveryEcho, releaseStructuredDeliveryHostsForDemotion, retainUnpublishedStructuredLaunchHost } from "./structuredDeliveryController";
import { projectEngineHostEvent } from "./engineHostEvents";
import { normalizeQueueEntry, type HostState, type QueueEntry, type RuntimeEvent } from "./engineHost";
import { structuredContent, type StructuredImageRef } from "./structuredContent";
import { MAX_STRUCTURED_IMAGE_ENCODED_BYTES } from "./runtimeImageStore";
import {
  adoptClaudeRegistryHosts,
  bindClaudeHostPersistence,
  claudeHostColumns,
  demoteSkippedStructuredRegistryHosts,
  startClaudeStructuredHost,
  stopTerminalStructuredOrphan,
  structuredHostsEnabled,
  type StructuredHostPersistenceOptions,
} from "./registry";
import { orphanWriterTree } from "./fixtures/orphanWriterTree";
import { captureProcessTree } from "@/lib/processGroup";
import { claudeStartupHostOptions, type ClaudeStartupOwner } from "./startup";
import { AgentStateService } from "@/lib/agentState/service";
import { FIXTURE_CONVERSATION, FIXTURE_SESSION, fixtureRecords, fixtureRegistry } from "@/lib/agentState/testFixture";
import { cachedAgentObservation, clearAgentObservations } from "@/lib/agentState/projectionCache";
import { entryRevision, readAgentProjection, subjectId } from "@/lib/agentState/store";
import { stopFixtureIdentity } from "@/lib/testing/fixtureProcess";

test.skipIf(process.platform === "win32")("Claude starts from the detected home install outside PATH and respects explicit overrides", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-home-"));
  const installed = path.join(home, ".local", "bin", "claude");
  const original = { LLV_CLAUDE_BINARY: process.env.LLV_CLAUDE_BINARY, LLV_DOCKER_NSENTER_SHIMS: process.env.LLV_DOCKER_NSENTER_SHIMS };
  const homedir = spyOn(os, "homedir").mockReturnValue(home);
  try {
    delete process.env.LLV_CLAUDE_BINARY;
    delete process.env.LLV_DOCKER_NSENTER_SHIMS;
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    for (const binary of [undefined, "explicit-claude"]) {
      let launched = "";
      const start = fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), {});
      const host = await ClaudeStreamBrokerHost.start({
        cwd: home, binary, eventStore: new MemoryEventStore(), readTranscript: () => [],
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess(command, args, options) { launched = command; return start(command, args, options); },
      });
      try { expect(launched).toBe(binary ?? installed); }
      finally { await host.release(); }
    }
  } finally {
    homedir.mockRestore();
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/* #1905: the config and state root a spawned agent runs under, plus the `gh`
   configuration pinned for it because it no longer inherits XDG_CONFIG_HOME.
   Built from the same inputs the boundary uses, never from its code. */
test("fresh and resumed Claude carry learned rules once in the append channel", async () => {
  clearTelegramConnection();
  for (const resume of [false, true]) for (const cleanMemory of [false, true]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-rule-channel-"));
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const options = {
      cwd: directory, appendSystemPrompt: "Synthetic rules kept in the engine instruction channel.",
      cleanMemory, mcpServers: ["viewer", "telegram"], eventStore: new MemoryEventStore(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
    };
    const host = resume ? await ClaudeStreamBrokerHost.adopt(crypto.randomUUID(), options) : await ClaudeStreamBrokerHost.start(options);
    try {
      expect(captured.args!.filter(arg => arg === "--append-system-prompt")).toHaveLength(1);
      expect(captured.args![captured.args!.indexOf("--append-system-prompt") + 1]).toBe(
        cleanMemory ? TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE : `${options.appendSystemPrompt}\n\n${TELEGRAM_UNAVAILABLE_THIS_RUN_NOTICE}`,
      );
      expect(captured.args).not.toContain("--system-prompt");
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test("Claude host persists a media-free copy while its live event retains the response", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-private-media-ledger-"));
  const sessionId = "claude-private-media-session";
  const store = new FileRuntimeEventStore(path.join(directory, "events"));
  const child = new FakeClaude(new RecordingDeliveryLedger());
  const host = await ClaudeStreamBrokerHost.start({
    cwd: directory, sessionId, eventStore: store, readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    spawnProcess: fakeSpawn(child, {}),
  });
  try {
    const emit = (host as unknown as { emit(event: object): void }).emit.bind(host);
    const ref = `media_${"e".repeat(32)}`;
    const pixels = "cHJpdmF0ZS1waXhlbHM=";
    emit({ kind: "item", turnId: "turn-private", phase: "completed", item: {
      type: "mcpToolCall", tool: "relay_service_tools", result: { type: "image", data: pixels, ref },
    }, voiceResponse: { responseId: "voice-private", text: ref } });
    emit({ kind: "delta", turnId: "turn-private", text: `media_${"f".repeat(7)}` });
    emit({ kind: "delta", turnId: "turn-private", text: "f".repeat(25) });
    const stored = JSON.stringify(store.load(sessionId));
    expect(stored).not.toContain(ref);
    expect(stored).not.toContain(pixels);
    expect(stored).not.toContain(`media_${"f".repeat(32)}`);
    expect(JSON.stringify((host as unknown as { events: RuntimeEvent[] }).events)).toContain(pixels);
  } finally {
    await host.release();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("memory source table reaches fresh and adopted Claude, including settings-free homes", async () => {
  const previousState = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-source-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  try {
    for (const configured of [false, true]) for (const cleanMemory of [false, true]) for (const resumed of [false, true]) {
      let original: string | undefined;
      for (const state of SOURCE_STATES) {
        chooseSource(state);
        const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
        const options = { cwd: root, sessionId: "00000000-0000-0000-0000-000000000000", memoryQueuePath: path.join(root, "fixed-queue.jsonl"), claudeConfigDir: configured ? root : undefined,
          env: { ...process.env, LLV_SPAWN_CAPABILITY: undefined },
          cleanMemory, appendSystemPrompt: "Synthetic Delegatus rules.", eventStore: new MemoryEventStore(), readTranscript: () => [],
          readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
          spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured) };
        const host = resumed ? await ClaudeStreamBrokerHost.adopt("00000000-0000-0000-0000-000000000000", options) : await ClaudeStreamBrokerHost.start(options);
        try {
          const arg = captured.args![captured.args!.indexOf("--settings") + 1];
          const body = arg.startsWith("{") ? arg : fs.readFileSync(arg, "utf8");
          const settings = JSON.parse(body);
          const off = cleanMemory || sourceTurnsEnginesOff(state);
          expect(settings.autoMemoryEnabled).toBe(off ? false : undefined);
          expect(settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe(off ? "1" : undefined);
          if (!cleanMemory) expect(captured.args![captured.args!.indexOf("--append-system-prompt") + 1]).toContain("Synthetic Delegatus rules.");
          if (state === "unchosen") original = body;
          if (state === "importing" || state === "engines") expect(body).toBe(original!);
        } finally { await host.release(); }
      }
    }
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Claude clean inline settings preserve legacy bytes outside the clean-memory override", async () => {
  const previousState = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-clean-inline-"));
  const state = path.join(root, "state");
  process.env.LLV_STATE_DIR = state;
  const env = { ...process.env, HOME: root };
  const legacyBody = JSON.stringify({ env: agentPublicationIdentityEnv(env) });
  const cleanBody = JSON.stringify({
    autoMemoryEnabled: false,
    env: { ...agentPublicationIdentityEnv(env), CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
  });
  try {
    for (const source of ["unchosen", "importing"] as const) {
      chooseSource(source);
      for (const cleanMemory of [false, true]) for (const resumed of [false, true]) {
        const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
        const options = {
          cwd: root, sessionId: "00000000-0000-0000-0000-000000000000", env,
          cleanMemory, appendSystemPrompt: "Synthetic Delegatus rules.",
          eventStore: new MemoryEventStore(), readTranscript: () => [],
          readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
          spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
        };
        const host = resumed
          ? await ClaudeStreamBrokerHost.adopt(options.sessionId, options)
          : await ClaudeStreamBrokerHost.start(options);
        try {
          const settingsIndex = captured.args!.indexOf("--settings");
          expect(settingsIndex).toBeGreaterThanOrEqual(0);
          expect(captured.args![settingsIndex + 1]).toBe(cleanMemory ? cleanBody : legacyBody);
        } finally { await host.release(); }
      }
    }
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function agentSandboxEnv(home?: string): Record<string, string> {
  const key = home ? path.basename(home) : "default";
  const config = path.join(os.tmpdir(), "llv-spawn-sandbox", key, "config");
  return {
    ...agentPublicationIdentityEnv({}),
    GIT_AUTHOR_NAME: "Delegatus",
    GIT_AUTHOR_EMAIL: ["noreply", "delegatus.invalid"].join("@"),
    GIT_COMMITTER_NAME: "Delegatus",
    GIT_COMMITTER_EMAIL: ["noreply", "delegatus.invalid"].join("@"),
    XDG_CONFIG_HOME: config,
    LLV_STATE_DIR: path.join(config, "agent-log-viewer", "state"),
    GH_CONFIG_DIR: path.join(os.homedir(), ".config", "gh"),
    // These launches name no cache and no HOME, so the machine's defaults apply.
    ...packageCacheDefaults({ NODE_ENV: "test" }),
  };
}

class MemoryEventStore implements RuntimeEventStore {
  private readonly events = new Map<string, RuntimeEvent[]>();

  load(sessionId: string): RuntimeEvent[] {
    return structuredClone(this.events.get(sessionId) ?? []);
  }

  append(sessionId: string, event: RuntimeEvent): void {
    const events = this.events.get(sessionId) ?? [];
    events.push(structuredClone(event));
    this.events.set(sessionId, events);
  }
}

class FailingEventStore implements RuntimeEventStore {
  readonly events: RuntimeEvent[] = [];
  appendAttempts = 0;

  load(): RuntimeEvent[] { return structuredClone(this.events); }

  append(_sessionId: string, event: RuntimeEvent): void {
    this.appendAttempts += 1;
    if (this.appendAttempts >= 2) throw new Error("ENOSPC oauth_token=must-stay-private");
    this.events.push(structuredClone(event));
  }
}

class RecordingDeliveryLedger implements ClaudeDeliveryLedger {
  readonly order: string[] = [];
  readonly refusedConfirmations = new Set<string>();
  private readonly states = new Map<string, ClaudeDeliveryState[]>();

  load(sessionId: string): ClaudeDeliveryState[] {
    return structuredClone(this.states.get(sessionId) ?? []);
  }

  recordQueued(sessionId: string, entry: QueueEntry, disposition: ClaudeDeliveryState["disposition"]): void {
    this.order.push(`ledger:${entry.id}`);
    const states = this.states.get(sessionId) ?? [];
    states.push({ entry: structuredClone(normalizeQueueEntry(entry)), disposition, delivered: false });
    this.states.set(sessionId, states);
  }

  confirmDelivered(sessionId: string, entryId: string, engineMessageId: string | null, confirmation: "operation-bound" | "inferred" = "operation-bound"): ClaudeDeliveryConfirmation {
    this.order.push(`confirmed:${entryId}`);
    if (this.refusedConfirmations.has(entryId)) return "refused";
    const state = this.states.get(sessionId)?.find((candidate) => candidate.entry.id === entryId);
    if (state) {
      state.delivered = true;
      state.engineMessageId = engineMessageId;
      state.confirmation = confirmation;
      return "accepted";
    }
    return "refused";
  }
}

class FakeClaude extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  // Above Linux PID_MAX_LIMIT (4194304) and macOS's 99999, so no kernel can
  // allocate it. Tests that keep the host's default /proc probes and
  // process.kill then never read, or signal, a real process that happens to
  // hold the fixture PID; with 5150 a live runner process and its child made
  // release retain the writer claim as unreaped survivors.
  readonly pid = 4195150;
  readonly signals: NodeJS.Signals[] = [];
  readonly inputs: Array<Record<string, unknown>> = [];
  readonly userFrameWritten: Promise<Record<string, unknown>>;
  private resolveUserFrameWritten!: (frame: Record<string, unknown>) => void;
  sessionId = "";
  viewerStatus: unknown[] = [{ name: "viewer", status: "connected", tools: [{ name: "stage_report" }] }];

  constructor(
    private readonly ledger: RecordingDeliveryLedger,
    private readonly ignoreTerm = false,
    private readonly ignoreKill = false,
  ) {
    super();
    this.userFrameWritten = new Promise(resolve => { this.resolveUserFrameWritten = resolve; });
    let buffer = "";
    this.stdin.on("data", (chunk) => {
      buffer += String(chunk);
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line) {
          const input = JSON.parse(line) as Record<string, unknown>;
          this.inputs.push(input);
          const control = input.request as { subtype?: string } | undefined;
          if (input.type === "control_request" && ["initialize", "mcp_status"].includes(control?.subtype ?? "")) {
            this.emitJson({ type: "control_response", response: { subtype: "success", request_id: input.request_id,
              response: control?.subtype === "mcp_status" ? { mcpServers: this.viewerStatus } : {} } });
          }
          const message = input.message as { content?: Array<{ text?: string }> } | undefined;
          if (input.type === "user") {
            this.resolveUserFrameWritten(input);
            this.ledger.order.push(`stdin:${message?.content?.[0]?.text}`);
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
  }

  emitJson(value: unknown): void {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (signal === "SIGTERM" && this.ignoreTerm) return true;
    if (signal === "SIGKILL" && this.ignoreKill) return true;
    queueMicrotask(() => this.emit("close", 0, signal));
    return true;
  }
}

function fakeSpawn(
  child: FakeClaude,
  captured: { args?: string[]; options?: SpawnOptionsWithoutStdio },
) {
  return (_command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
    captured.args = args;
    captured.options = options;
    const sessionIndex = args.indexOf("--session-id");
    child.sessionId = args[sessionIndex + 1] ?? "";
    return child as unknown as ChildProcessWithoutNullStreams;
  };
}

for (const resume of [false, true]) {
  test(`Claude guest owner handoff admits the seat tool on ${resume ? "resume" : "start"}`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-guest-handoff-"));
    const captured: { args?: string[] } = {};
    const sessionId = ["00000000", "0000", "4000", "8000", "000000000001"].join("-");
    const options = {
      sessionId, cwd: directory, readOnly: true, restricted: true, permissionMode: "plan", ownerRelayHandoffOnly: true,
      eventStore: new MemoryEventStore(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
    };
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      host = resume ? await ClaudeStreamBrokerHost.adopt(sessionId, options) : await ClaudeStreamBrokerHost.start(options);
      const args = captured.args!;
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
      expect(args[args.indexOf("--tools") + 1]).toBe("Read");
      expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read(./**),mcp__viewer__send_message_to_orchestrator");
      expect(args).toContain("--restricted");
    } finally {
      await host?.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

for (const resume of [false, true]) for (const home of ["named", "default"] as const) {
  test(`Claude holds a read-only role to its scratch directory and reads the ${home} account home's instructions on ${resume ? "resume" : "start"}`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-read-only-role-"));
    const accountHome = path.join(directory, home === "named" ? "account" : ".claude");
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const sessionId = ["00000000", "0000", "4000", "8000", "000000000019"].join("-");
    const options = {
      sessionId, cwd: directory, readOnly: true, permissionMode: "bypassPermissions", tools: ["Bash"], mcpServers: ["viewer"],
      readOnlyRole: { writable: ["/state/scratch/role"] },
      env: { NODE_ENV: "test" as const, HOME: directory, PATH: process.env.PATH },
      ...(home === "named" ? { claudeConfigDir: accountHome } : {}),
      eventStore: new MemoryEventStore(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
    };
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      host = resume ? await ClaudeStreamBrokerHost.adopt(sessionId, options) : await ClaudeStreamBrokerHost.start(options);
      const args = captured.args!;
      for (const flag of ["--permission-mode", "--setting-sources", "--tools", "--allowedTools"]) {
        expect(args.filter(arg => arg === flag)).toHaveLength(1);
      }
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
      expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
      const added = args.slice(args.indexOf("--add-dir") + 1);
      expect(added.slice(0, added.findIndex(arg => arg.startsWith("--")))).toEqual([directory, accountHome, "/state/scratch/role"]);
      const allowed = args[args.indexOf("--allowedTools") + 1]!.split(",");
      expect(allowed).toContain("mcp__viewer");
      expect(allowed.filter(rule => rule.startsWith("Edit"))).toEqual(["Edit(//state/scratch/role/**)"]);
      expect(args[args.indexOf("--disallowedTools") + 1]!.split(",")).not.toContain("Write");
      expect(captured.options?.env?.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe("1");
    } finally {
      await host?.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test.each([
  { readOnly: false, sandbox: "full" },
  { readOnly: true, sandbox: "full" },
  { readOnly: false, sandbox: "restricted" },
  { readOnly: true, sandbox: "restricted" },
] as const)("Claude stage shells get private TMPDIR with readOnly=$readOnly sandbox=$sandbox (#3167)", async (policy) => {
  const { claudeStructuredHostOptions, materializeStructuredHostAccess } = await import("./structuredSpawn");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-stage-temp-"));
  try {
    for (const inherited of [false, true]) for (const resume of [false, true]) {
      const sourceEnv: NodeJS.ProcessEnv = {
        NODE_ENV: "test", HOME: directory,
        ...(inherited ? { TMPDIR: path.join(directory, "parent-tmp") } : {}),
      };
      const access = materializeStructuredHostAccess(policy, sourceEnv, null, directory);
      const captured: { options?: SpawnOptionsWithoutStdio } = {};
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        const options = {
          ...await claudeStructuredHostOptions({
            spec: { engine: "claude", command: "claude", windowName: "stage-temp", cwd: directory,
              launchProfile: emptyLaunchProfile({ cwd: directory, ...policy }) },
            account: { engine: "claude", accountId: "account-a", kind: "legacy", home: directory,
              transcriptRoot: directory, env: sourceEnv },
          }, access),
          sessionId: ["00000000", "0000", "4000", "8000", "000000003167"].join("-"),
          eventStore: new MemoryEventStore(), readTranscript: () => [],
          readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
          spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
        };
        host = resume
          ? await ClaudeStreamBrokerHost.adopt(options.sessionId, options)
          : await ClaudeStreamBrokerHost.start(options);
        expect(access.scratchDirectory).toBeString();
        const expected = path.join(access.scratchDirectory!, "tmp");
        expect(path.dirname(access.scratchDirectory!)).toBe(directory);
        expect(captured.options?.env?.TMPDIR).toBe(expected);
        /* Tools that read TMP or TEMP instead of TMPDIR land in the same scratch. */
        expect(captured.options?.env?.TMP).toBe(expected);
        expect(captured.options?.env?.TEMP).toBe(expected);
        expect(captured.options?.env?.LLV_EVIDENCE_DIR).toBe(access.env.LLV_EVIDENCE_DIR);
        expect(expected).not.toBe(sourceEnv.TMPDIR);
        const child = Bun.spawnSync([process.execPath, "-e",
          'require("node:fs").writeFileSync(require("node:path").join(process.env.TMPDIR, "probe"), "stage")',
        ], {
          env: captured.options!.env, cwd: directory,
        });
        expect(child.exitCode).toBe(0);
        expect(fs.readFileSync(path.join(expected, "probe"), "utf8")).toBe("stage");
        await host.release();
        host = undefined;
        expect(fs.existsSync(access.scratchDirectory!)).toBeFalse();
      } finally {
        await host?.release();
        access.cleanup();
      }
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

describe("root container Claude launches (#3205)", () => {
  const sessionId = ["00000000", "0000", "4000", "8000", "000000003205"].join("-");
  const refusal = "--dangerously-skip-permissions cannot be used with root/sudo privileges";
  const reason = "the Claude CLI refused bypass permissions under root; set IS_SANDBOX=1 in the container environment or run as a non-root user";
  const signalProcess = () => { throw new Error("ESRCH"); };

  test.each([undefined, "", "0", "1"])("forwards only the supplied IS_SANDBOX value (%s) on fresh and resumed launches", async (value) => {
    for (const resume of [false, true]) {
      const captured: { options?: SpawnOptionsWithoutStdio } = {};
      const options: ClaudeStreamBrokerHostOptions = {
        cwd: "/repo", sessionId, signalProcess, env: { NODE_ENV: "test", IS_SANDBOX: value },
        eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(), readTranscript: () => [],
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
      };
      const host = resume ? await ClaudeStreamBrokerHost.adopt(sessionId, options) : await ClaudeStreamBrokerHost.start(options);
      try {
        expect(captured.options?.env?.IS_SANDBOX).toBe(value);
        expect(Object.hasOwn(captured.options!.env!, "IS_SANDBOX")).toBe(value !== undefined);
        expect((await host.health()).status).toBe("idle");
      } finally { await host.release(); }
    }
  });

  test.each([false, true])("retains only the canonical root refusal in pending work and persisted state (split: %s)", async (split) => {
    const child = new FakeClaude(new RecordingDeliveryLedger());
    const store = new MemoryEventStore();
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo", sessionId, signalProcess, env: { NODE_ENV: "test" },
      eventStore: store, deliveryLedger: new RecordingDeliveryLedger(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
    });
    const states: HostState[] = [];
    host.onStateChange(state => states.push(state));
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-root-exit-"));
    try {
      const pending = host.send({ id: "initial-root-message", text: "begin" }).then(() => null, (error: Error) => error.message);
      const diagnostic = `private provider diagnostic\n${refusal}\nprivate trailing diagnostic`;
      if (split) {
        const boundary = diagnostic.indexOf("root/sudo") + 4;
        child.stderr.write(diagnostic.slice(0, boundary));
        child.emit("exit", 1, null);
        child.stderr.write(diagnostic.slice(boundary));
      } else {
        child.stderr.write(diagnostic);
        child.emit("exit", 1, null);
      }
      child.emit("close", 1, null);
      expect(await pending).toBe(reason);
      expect(host.terminalExitReason()).toBe(reason);
      const health = await host.health();
      expect(health.ended).toMatchObject({ kind: "child-exit", code: 1, reason });
      expect(claudeHostEndText(health.ended!)).toBe(reason);
      expect(states.at(-1)?.ended?.reason).toBe(reason);
      expect(JSON.stringify(store.load(sessionId))).not.toContain("private");
      const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
      const key = { engine: "claude" as const, sessionId };
      registry.upsert({ key, artifactPath: `/sessions/${sessionId}.jsonl`, cwd: "/repo", accountId: null,
        status: "dead", host: null, structuredHost: claudeHostColumns(health, 1), claimEpoch: 1, claimOwner: null, pendingAction: null });
      const reopened = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
      expect(reopened.readOnlySnapshot().entries[`claude:${sessionId}`]?.structuredHost?.ended?.reason).toBe(reason);
      expect(fs.readFileSync(registry.filename, "utf8")).not.toContain("private");
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("unknown diagnostics remain private and existing missing-session exits stay canonical", async () => {
    expect(terminalClaudeExitReason("private provider diagnostic")).toBeNull();
    expect(terminalClaudeExitReason("No conversation found with session ID: private-id")).toBe("the Claude CLI found no conversation with this session id");
    const child = new FakeClaude(new RecordingDeliveryLedger());
    const store = new MemoryEventStore();
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo", sessionId, signalProcess, env: { NODE_ENV: "test" },
      eventStore: store, deliveryLedger: new RecordingDeliveryLedger(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
    });
    try {
      child.stderr.write("private provider diagnostic");
      child.emit("exit", 1, null); child.emit("close", 1, null);
      expect(host.terminalExitReason()).toBeNull();
      expect(claudeHostEndText((await host.health()).ended!)).toBe("Claude child exited with code 1");
      expect(JSON.stringify(store.load(sessionId))).not.toContain("private");
    } finally { await host.release(); }
  });

  test("managed startup rejects with the canonical cause when Claude exits during MCP discovery", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-root-startup-"));
    const child = new FakeClaude(new RecordingDeliveryLedger());
    child.stdin.removeAllListeners("data");
    child.stdin.once("data", () => {
      child.stderr.write(`private diagnostic\n${refusal}`);
      child.emit("exit", 1, null); child.emit("close", 1, null);
    });
    try {
      await expect(ClaudeStreamBrokerHost.start({
        cwd: home, claudeConfigDir: home, sessionId, signalProcess, env: { NODE_ENV: "test" },
        eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(), readTranscript: () => [],
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(child, {}),
      })).rejects.toThrow(`Viewer MCP launch failed: ${reason}`);
      expect(child.inputs).toEqual([]);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

test("Claude refuses fresh and adopted launches with missing or empty Viewer tools before accepting work", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-mcp-launch-"));
  try {
    for (const resume of [false, true]) for (const status of [[], [{ name: "viewer", status: "connected", tools: [] }],
      [{ name: "viewer", status: "failed", error: "isolated MCP startup refused" }]]) {
      const child = new FakeClaude(new RecordingDeliveryLedger());
      child.viewerStatus = status;
      const store = new MemoryEventStore();
      const options: ClaudeStreamBrokerHostOptions = { cwd: home, claudeConfigDir: home, eventStore: store,
        deliveryLedger: new RecordingDeliveryLedger(), readTranscript: () => [],
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), spawnProcess: fakeSpawn(child, {}),
        viewerMcpRetryMs: 20 };
      let host: ClaudeStreamBrokerHost | null = null;
      const error = await (resume ? ClaudeStreamBrokerHost.adopt("00000000-0000-0000-0000-000000000000", options)
        : ClaudeStreamBrokerHost.start({ ...options, sessionId: "00000000-0000-0000-0000-000000000000" }))
        .then(value => { host = value; return null; }, reason => reason);
      try {
        expect(String(error)).toContain("Viewer MCP launch failed");
        expect(child.inputs.some(input => input.type === "user")).toBe(false);
        expect(store.load("00000000-0000-0000-0000-000000000000").some(event => event.kind === "session-status" && event.status === "idle")).toBe(false);
      } finally { if (host) await (host as ClaudeStreamBrokerHost).release(); }
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

/* A Viewer too busy to answer within the CLI's 5 s version probe. The fake
   behaves as Claude Code 2.1.354 does with the settings file it was handed:
   with the probe on, a probe timeout followed by a refused `initialize` is
   reported as the probe's; with it off, `initialize` waits and the CLI reports
   what the server did, `failed` included while it is still retrying. The last
   status repeats. A launch that must end before a bound has that bound at
   60 s, past the test's own limit. */
const viewerRefusal = "Error POSTing to endpoint: The Viewer MCP tool service is not available yet; retry the call.";
const viewerPending = { name: "viewer", status: "pending" };
const viewerRefused = { name: "viewer", status: "failed", error: viewerRefusal };
const viewerConnected = { name: "viewer", status: "connected", tools: [{ name: "stage_report" }] };
test.each([
  { viewer: "answers late", statuses: [viewerPending, viewerPending, viewerConnected], retryMs: 60_000, deadlineMs: 60_000, failure: null, asks: 3 },
  { viewer: "refuses once, then connects", statuses: [viewerRefused, viewerConnected], retryMs: 60_000, deadlineMs: 60_000, failure: null, asks: 2 },
  { viewer: "keeps refusing", statuses: [viewerRefused], retryMs: 300, deadlineMs: 60_000, failure: viewerRefusal, asks: null },
  { viewer: "refuses until the launch deadline", statuses: [viewerRefused], retryMs: 60_000, deadlineMs: 1_500, failure: viewerRefusal, asks: null },
  { viewer: "refuses, then stays pending", statuses: [viewerRefused, viewerPending], retryMs: 300, deadlineMs: 1_500, failure: viewerRefusal, asks: null },
  { viewer: "never answers", statuses: [viewerPending], retryMs: 60_000, deadlineMs: 1_500, failure: /tool discovery timed out/, asks: null },
  { viewer: "needs authentication", statuses: [{ name: "viewer", status: "needs-auth" }], retryMs: 60_000, deadlineMs: 60_000, failure: "viewer server is needs-auth", asks: 1 },
])("a Claude launch against a Viewer that $viewer starts one CLI and reports the Viewer's own outcome", async ({ statuses, retryMs, deadlineMs, failure, asks }) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-mcp-slow-"));
  const child = new FakeClaude(new RecordingDeliveryLedger());
  const captured: { args?: string[] } = {};
  let spawns = 0, asked = 0;
  child.stdin.prependListener("data", chunk => {
    if (JSON.parse(String(chunk)).request?.subtype !== "mcp_status") return;
    const settings = JSON.parse(fs.readFileSync(captured.args![captured.args!.indexOf("--settings") + 1]!, "utf8"));
    const probes = settings.env.MCP_PROTOCOL_NEGOTIATION !== "legacy";
    child.viewerStatus = probes ? [{ name: "viewer", status: "failed", error: "Version negotiation probe timed out after 5000ms" }]
      : [statuses[Math.min(asked++, statuses.length - 1)]];
  });
  const spawn = fakeSpawn(child, captured);
  let host: ClaudeStreamBrokerHost | null = null;
  try {
    const launch = ClaudeStreamBrokerHost.start({ cwd: home, claudeConfigDir: home, sessionId: "00000000-0000-0000-0000-000000000000",
      signalProcess: (_pid, signal) => { child.kill(signal as NodeJS.Signals); }, env: { NODE_ENV: "test" },
      eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      requestTimeoutMs: deadlineMs, viewerMcpRetryMs: retryMs,
      spawnProcess: (...args) => { spawns++; return spawn(...args); } });
    if (failure) {
      await expect(launch).rejects.toThrow(failure);
      expect(child.signals).toContain("SIGTERM");
    } else {
      host = await launch;
      expect((await host.health()).status).toBe("idle");
    }
    expect(spawns).toBe(1);
    if (asks) expect(asked).toBe(asks);
    else expect(asked).toBeGreaterThan(1);
    expect(child.inputs.some(input => input.type === "user")).toBe(false);
  } finally {
    await (host as ClaudeStreamBrokerHost | null)?.release();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("ledger replay retains the first UUID allocation and accepts its legacy upgrade and a later distinct echo", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-allocation-replay-"));
  try {
    const sessionId = "allocation-replay";
    const ledger = new FileClaudeDeliveryLedger(directory);
    ledger.recordQueued(sessionId, { id: "first", text: "same instruction" }, "turn-started");
    ledger.recordQueued(sessionId, { id: "second", text: "same instruction" }, "turn-started");
    const filename = path.join(directory, `${sessionId}.jsonl`);
    const delivered = (entryId: string, engineMessageId: string) => JSON.stringify({
      kind: "delivered", entryId, engineMessageId, deliveredAt: new Date().toISOString(),
    }) + "\n";
    // Legacy confirmation can be upgraded for the same owner and UUID.
    fs.appendFileSync(filename, delivered("first", "first-user"));
    expect(ledger.confirmDelivered(sessionId, "first", "first-user", "inferred")).toBe("accepted");
    // A conflicting append may already exist from overlapping old writers.
    fs.appendFileSync(filename, delivered("second", "first-user") + delivered("first", "other-user")
      + delivered("first", "first-user"));
    const reopened = new FileClaudeDeliveryLedger(directory);
    expect(reopened.load(sessionId).map((state) => ({
      id: state.entry.id, delivered: state.delivered, uuid: state.engineMessageId, confirmation: state.confirmation,
    }))).toEqual([
      { id: "first", delivered: true, uuid: "first-user", confirmation: "inferred" },
      { id: "second", delivered: false, uuid: undefined, confirmation: undefined },
    ]);
    expect(reopened.confirmDelivered(sessionId, "first", "first-user", "inferred")).toBe("already-confirmed");
    expect(reopened.confirmDelivered(sessionId, "second", "first-user")).toBe("refused");
    expect(reopened.confirmDelivered(sessionId, "second", "second-user")).toBe("accepted");
    expect(new FileClaudeDeliveryLedger(directory).load(sessionId).map((state) => state.engineMessageId))
      .toEqual(["first-user", "second-user"]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  { configured: null, recorded: "default", expected: "default", direct: false, readOnly: false },
  { configured: null, recorded: "acceptEdits", expected: "acceptEdits", direct: false, readOnly: false },
  { configured: null, recorded: null, expected: "default", direct: false, readOnly: false },
  { configured: "bypassPermissions", recorded: "default", expected: "bypassPermissions", direct: false, readOnly: false },
  { configured: null, recorded: "acceptEdits", expected: "acceptEdits", direct: true, readOnly: false },
  { configured: null, recorded: "bypassPermissions", expected: "bypassPermissions", direct: true, readOnly: false },
  { configured: null, recorded: null, expected: "default", direct: true, readOnly: false },
  { configured: null, recorded: "bypassPermissions", expected: "plan", direct: false, readOnly: true },
  { configured: null, recorded: "bypassPermissions", expected: "plan", direct: true, readOnly: true },
])("Claude rehosting keeps configured=$configured recorded=$recorded direct=$direct readOnly=$readOnly permissions", async ({ configured, recorded, expected, direct, readOnly }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-resume-permissions-"));
  const sessionId = ["00000000", "0000", "0000", "0000", "000000000001"].join("-");
  const { claudeTranscriptPath } = await import("@/lib/agent/transcript");
  const artifactPath = claudeTranscriptPath(directory, sessionId, directory);
  const registryPath = path.join(directory, "registry.json");
  const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
  let host: ClaudeStreamBrokerHost | undefined;
  try {
    fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
    fs.writeFileSync(artifactPath, JSON.stringify({ type: "user", permissionMode: recorded }) + "\n");
    const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
    registry.upsert({ key: { engine: "claude", sessionId }, artifactPath, cwd: directory, accountId: null,
      launchProfile: emptyLaunchProfile({ cwd: directory, permissionMode: configured, readOnly }),
      status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
    const reopened = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
    const entry = reopened.readOnlySnapshot().entries[`claude:${sessionId}`]!;
    const options = await claudeStartupHostOptions(entry, null, null, { NODE_ENV: "test" });
    const { claudeStructuredHostOptions } = await import("./structuredSpawn");
    const structured = await claudeStructuredHostOptions({
      spec: { engine: "claude", command: "", windowName: "claude-resume", transcript: artifactPath,
        cwd: directory, launchProfile: entry.launchProfile },
      account: { engine: "claude", accountId: "default", kind: "legacy", home: directory,
        transcriptRoot: directory, env: { NODE_ENV: "test" } },
    }, { env: { NODE_ENV: "test" }, host: {} });
    expect(structured.permissionMode).toBe(expected);
    host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      ...options, ...(direct ? { permissionMode: undefined, claudeProjectsDir: directory } : {}),
      eventStore: new MemoryEventStore(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
    });
    expect(captured.args![captured.args!.indexOf("--permission-mode") + 1]).toBe(expected);
    expect(captured.args).not.toContain("--dangerously-skip-permissions");
  } finally {
    await host?.release();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  { sandbox: "full", readOnly: false },
  { sandbox: "full", readOnly: true },
  { sandbox: "restricted", readOnly: false },
  { sandbox: "restricted", readOnly: true },
  { sandbox: null, readOnly: true },
] as const)("Claude startup resume keeps sandbox=$sandbox and readOnly=$readOnly", async ({ sandbox, readOnly }) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-resume-access-"));
  const previousState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(directory, "state");
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const sessionId = crypto.randomUUID();
  const key = { engine: "claude" as const, sessionId };
  registry.upsert({ key, artifactPath: path.join(directory, `${sessionId}.jsonl`), cwd: directory, accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: directory, sandbox, readOnly, permissionMode: sandbox === null ? "plan" : "bypassPermissions" }),
    status: "dead", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  try {
    const reloaded = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
    const entry = reloaded.readOnlySnapshot().entries[`claude:${sessionId}`]!;
    const prioritySource = JSON.stringify({ database: path.join(directory, "tasks.sqlite"), taskIds: ["stage-task"] });
    const options = await claudeStartupHostOptions(entry, null, null, {
      NODE_ENV: "test", HOME: directory, LLV_STATE_DIR: process.env.LLV_STATE_DIR,
      LLV_GATE_CPU_PRIORITY_SOURCE: prioritySource,
    });
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, { ...options,
      eventStore: new MemoryEventStore(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
    });
    try {
      const args = captured.args!;
      expect(args).toContain("--resume");
      expect(args.includes("--restricted")).toBe(sandbox === "restricted");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe(sandbox === null ? "plan" : "bypassPermissions");
      const denied = args[args.indexOf("--disallowedTools") + 1];
      expect(denied.includes("Edit,Write,NotebookEdit")).toBe(sandbox === null);
      expect(captured.options?.env).toMatchObject({ LLV_GATE_CPU_PRIORITY_SOURCE: prioritySource });
      /* A host re-hosted at startup gets its own on-disk attempt scratch as
         TMPDIR, TMP and TEMP, like the launch it replaces. */
      const temporary = captured.options?.env?.TMPDIR ?? "";
      expect(path.basename(temporary)).toBe("tmp");
      expect(path.dirname(path.dirname(temporary))).toBe(path.join(directory, "state", "scratch"));
      expect(path.basename(path.dirname(temporary))).toMatch(sandbox === "restricted" || sandbox === null ? /^llv-read-only-stage-/ : /^llv-stage-/);
      expect(fs.statSync(temporary).isDirectory()).toBeTrue();
      expect(captured.options?.env?.TMP).toBe(temporary);
      expect(captured.options?.env?.TEMP).toBe(temporary);
      expect(captured.options?.env?.LLV_STATE_DIR).toBe(path.join(
        captured.options?.env?.XDG_CONFIG_HOME ?? "", "agent-log-viewer", "state",
      ));
    } finally { await host.release(); }
  } finally {
    if (previousState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previousState;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("provider host gives Claude a private relay alias for fresh and adopted sessions", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-provider-host-"));
  const secret = ["local", "provider", "host", "fixture"].join("-");
  const source = { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:9876", ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_MODEL: "model-large" };
  try {
    for (const resume of [false, true]) {
      const child = new FakeClaude(new RecordingDeliveryLedger());
      const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
      const common = {
        cwd: home, claudeConfigDir: home, env: source, providerAccount: true,
        model: "model-large", readTranscript: () => [], spawnProcess: fakeSpawn(child, captured),
        readAuthStatus: () => { throw new Error("provider must not ask Claude OAuth status"); },
      };
      const host = resume
        ? await ClaudeStreamBrokerHost.adopt("12345678-1234-1234-1234-123456789abc", common)
        : await ClaudeStreamBrokerHost.start({ ...common, sessionId: "12345678-1234-1234-1234-123456789abc" });
      expect(captured.options?.env?.ANTHROPIC_AUTH_TOKEN).toMatch(/^[0-9a-f]{64}$/);
      expect(captured.options?.env?.ANTHROPIC_AUTH_TOKEN).not.toBe(secret);
      expect(captured.options?.env?.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(captured.options?.env?.ANTHROPIC_BASE_URL).not.toBe(source.ANTHROPIC_BASE_URL);
      expect(captured.args).toContain(resume ? "--resume" : "--session-id");
      expect(JSON.stringify(captured.args)).not.toContain(secret);
      expect(JSON.stringify(captured.options?.env)).not.toContain(secret);
      await host.release();
    }
    const oauthChild = new FakeClaude(new RecordingDeliveryLedger());
    const oauthCapture: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const oauth = await ClaudeStreamBrokerHost.start({
      sessionId: "87654321-1234-1234-1234-123456789abc", cwd: home, claudeConfigDir: home, env: source,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [], spawnProcess: fakeSpawn(oauthChild, oauthCapture),
    });
    expect(oauthCapture.options?.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(oauthCapture.options?.env?.ANTHROPIC_BASE_URL).toBeUndefined();
    await oauth.release();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

async function nextEvent(iterator: AsyncIterator<RuntimeEvent>): Promise<RuntimeEvent> {
  const next = await iterator.next();
  if (next.done) throw new Error("event stream ended");
  return next.value;
}

async function waitUntilIdle(host: ClaudeStreamBrokerHost): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await host.health()).status === "idle") return;
    await Bun.sleep(5);
  }
  throw new Error("fixture host stayed active");
}

const IMAGE_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415408d763f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082",
  "hex",
);
const IMAGE_REF: StructuredImageRef = {
  sha256: crypto.createHash("sha256").update(IMAGE_BYTES).digest("hex"),
  mime: "image/png",
  bytes: IMAGE_BYTES.byteLength,
};

describe("ClaudeStreamBrokerHost", () => {
  test("structured Claude loads Telegram auth only for the granted root host", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-telegram-grant-"));
    const previousState = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = path.join(directory, "state");
    try {
      const stored = saveTelegramSession("1ApWapzMBu4placeholder-not-a-real-session");
      writeTelegramConnection({ version: 1, status: "connected", credentialRef: stored.credentialRef,
        identity: null, lastHealthCheckAt: null, errorCode: null, identityIdUpgradedAt: null });
      const rootChild = new FakeClaude(new RecordingDeliveryLedger());
      const rootCapture: { options?: SpawnOptionsWithoutStdio } = {};
      const root = await ClaudeStreamBrokerHost.start({
        cwd: "/repo",
        mcpServers: ["viewer", "telegram"],
        env: { NODE_ENV: "test", [TELEGRAM_CONNECTOR_TOKEN_ENV]: "B".repeat(43) },
        eventStore: new MemoryEventStore(),
        deliveryLedger: new RecordingDeliveryLedger(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(rootChild, rootCapture),
      });
      expect(rootCapture.options?.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]).toBe(stored.connectorToken);
      await root.release();

      const delegatedChild = new FakeClaude(new RecordingDeliveryLedger());
      const delegatedCapture: { options?: SpawnOptionsWithoutStdio } = {};
      const delegated = await ClaudeStreamBrokerHost.start({
        cwd: "/repo",
        mcpServers: ["viewer"],
        env: { NODE_ENV: "test", [TELEGRAM_CONNECTOR_TOKEN_ENV]: stored.connectorToken },
        eventStore: new MemoryEventStore(),
        deliveryLedger: new RecordingDeliveryLedger(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(delegatedChild, delegatedCapture),
      });
      expect(delegatedCapture.options?.env?.[TELEGRAM_CONNECTOR_TOKEN_ENV]).toBeUndefined();
      await delegated.release();
    } finally {
      if (previousState === undefined) delete process.env.LLV_STATE_DIR;
      else process.env.LLV_STATE_DIR = previousState;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("structured Claude hosts launch with an exclusive native MCP allowlist", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-structured-mcp-"));
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      mcpServers: {
        viewer: { type: "stdio", command: "viewer-mcp" },
        "agent-browser": { type: "stdio", command: "browser-mcp" },
        unrelated: { type: "stdio", command: "unrelated-mcp" },
      },
    }));
    const child = new FakeClaude(new RecordingDeliveryLedger());
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      claudeConfigDir: home,
      mcpServers: ["viewer", "agent-browser"],
      env: {
        NODE_ENV: "test",
        LLV_STATE_DIR: "fixture-state",
        LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
        LLV_VIEWER_PORT: "8898",
      },
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, captured),
    });

    expect(captured.args).toContain("--strict-mcp-config");
    expect(captured.options?.env).toMatchObject({
      ...agentSandboxEnv(home),
      LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
      LLV_VIEWER_PORT: "8898",
    });
    expect(captured.args).not.toContain("--safe-mode");
    const mcpConfigPath = captured.args![captured.args!.indexOf("--mcp-config") + 1]!;
    const mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")) as { mcpServers: Record<string, unknown> };
    /* Only granted servers are copied into the exclusive file; the grant bound
       admits none beyond the Viewer baseline this tranche (#739). */
    expect(mcpConfig.mcpServers).toEqual({
      viewer: { type: "stdio", command: "viewer-mcp", env: viewerMcpServerEnv() },
    });
    await host.release();
    expect(child.signals).toContain("SIGTERM");
  });

  test("with the HTTP flag, only a host whose environment carries a capability is pointed at the shared endpoint", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-structured-http-"));
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { viewer: { type: "stdio", command: "viewer-mcp" } } }));
    const previous = { transport: process.env.LLV_MCP_TRANSPORT, token: process.env.LLV_TOKEN };
    delete process.env.LLV_MCP_TRANSPORT;
    delete process.env.LLV_TOKEN;
    const viewerEntry = async (env: Record<string, string>, resume: boolean) => {
      const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
      const options = {
        cwd: "/repo",
        claudeConfigDir: home,
        env: { NODE_ENV: "test", ...env } as NodeJS.ProcessEnv,
        eventStore: new MemoryEventStore(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai" as const, subscriptionType: "max" }),
        readTranscript: () => [],
        spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
      };
      const host = resume
        ? await ClaudeStreamBrokerHost.adopt(crypto.randomUUID(), options)
        : await ClaudeStreamBrokerHost.start(options);
      const mcpConfigPath = captured.args![captured.args!.indexOf("--mcp-config") + 1]!;
      const viewer = (JSON.parse(fs.readFileSync(mcpConfigPath, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers.viewer;
      await host.release();
      return viewer;
    };
    const httpEntry = {
      type: "http",
      url: "http://127.0.0.1:8898/api/mcp",
      headers: { "x-llv-spawn-capability": "${LLV_SPAWN_CAPABILITY}" },
    };
    try {
      const capability = crypto.randomBytes(32).toString("base64url");
      /* A spawn, and a resume the Viewer drives, both hand the host its capability. */
      expect(await viewerEntry({ LLV_SPAWN_CAPABILITY: capability }, false)).toEqual(httpEntry);
      expect(await viewerEntry({ LLV_SPAWN_CAPABILITY: capability }, true)).toEqual(httpEntry);
      /* A host started with none (an account-migration successor the registry
         could not match) keeps the stdio launcher, which finds it by process
         ancestry, instead of an endpoint that would refuse every call. */
      expect(await viewerEntry({}, true)).toEqual({ type: "stdio", command: "viewer-mcp", env: viewerMcpServerEnv() });
    } finally {
      for (const [name, value] of [["LLV_MCP_TRANSPORT", previous.transport], ["LLV_TOKEN", previous.token]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("defaults writable pane-less Claude processes to bypassPermissions", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const host = await ClaudeStreamBrokerHost.start({
      cwd: process.cwd(),
      eventStore: new MemoryEventStore(),
      deliveryLedger: ledger,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, captured),
    });

    const modeIndex = captured.args!.indexOf("--permission-mode");
    expect(captured.args?.slice(modeIndex, modeIndex + 2)).toEqual(["--permission-mode", "bypassPermissions"]);
    expect(captured.options?.detached).toBe(true);
    await host.release();
  });

  test.each([0, 2])("anchors resumed Claude emission after durable sequence 1 when the registry cursor is %i", async (registryCursor) => {
    const sessionId = `claude-cursor-${registryCursor}`;
    const eventStore = new MemoryEventStore();
    eventStore.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const diagnostics: unknown[] = [];

    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      eventStore,
      deliveryLedger: ledger,
      initialEventCursor: registryCursor,
      onEventCursorRecovery: (diagnostic) => diagnostics.push(diagnostic),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });

    expect(eventStore.load(sessionId).slice(-2)).toEqual([
      { kind: "session-status", status: "idle", seq: 1 },
      { kind: "session-status", status: "idle", seq: 2 },
    ]);
    expect(await host.health()).toMatchObject({ eventCursor: 2, status: "idle" });
    expect(diagnostics).toEqual([expect.objectContaining({
      kind: "runtime-event-cursor-recovery",
      sessionId,
      durableTailSeq: 1,
      registryCursor,
      chosenNextSeq: 2,
      action: "use-durable-tail",
    })]);
    await host.release();
  });

  test.each([
    { cursor: 0, gap: false },
    { cursor: 3, gap: false },
    // The 16.12 handoff: the registry cursor ran ahead of the durable tail,
    // and a background notification during discovery was sequenced from it.
    { cursor: 9, gap: false },
    { cursor: 3, gap: true },
  ])("validates the ledger before background events during Viewer discovery %j", async ({ cursor, gap }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-events-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const recovered: unknown[] = [];
    let host: ClaudeStreamBrokerHost | undefined;
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const filename = events.ledgerPath(sessionId);
      if (gap) fs.appendFileSync(filename, JSON.stringify({ kind: "session-status", status: "idle", seq: 3 }) + "\n");
      const before = fs.readFileSync(filename);
      // The CLI can report a completed background command before it answers
      // the tool discovery requests on a resumed session.
      child.stdin.prependListener("data", chunk => {
        const { request } = JSON.parse(String(chunk));
        if (request?.subtype !== "initialize") return;
        for (const subtype of ["task_started", "task_notification"]) {
          child.emitJson({ type: "system", subtype, task_id: "background", session_id: sessionId });
        }
      });
      const adopting = ClaudeStreamBrokerHost.adopt(sessionId, {
        cwd: home, claudeConfigDir: home, eventStore: events, deliveryLedger: ledger,
        initialEventCursor: cursor, onEventCursorRecovery: value => recovered.push(value),
        readTranscript: () => [], spawnProcess: fakeSpawn(child, {}),
        // Cleanup reaches the fake child only; no test signals a real group.
        signalProcess: () => { throw new Error("fixture has no process group"); },
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      });
      if (gap) {
        // Every later start reads the same file: the refusal says which
        // session cannot come back, from which ledger, and that it was kept.
        await expect(adopting).rejects.toThrow(`Claude session ${sessionId} cannot start: its runtime event ledger `
          + `(events/${encodeURIComponent(sessionId)}.jsonl) is unreadable and was left unchanged: runtime event ledger sequence gap after 1`);
        expect(fs.readFileSync(filename)).toEqual(before);
        expect(recovered).toEqual([]);
        expect(child.signals.length).toBeGreaterThan(0);
        expect(killSpy).not.toHaveBeenCalled();
        return;
      }
      host = await adopting;
      expect(recovered).toEqual([expect.objectContaining({ registryCursor: cursor, durableTailSeq: 1, chosenNextSeq: 2 })]);
      const stored = new FileRuntimeEventStore(path.join(home, "events")).load(sessionId);
      expect(stored.map(({ seq, kind }) => [seq, kind])).toEqual([
        [1, "session-status"], [2, "item"], [3, "item"], [4, "session-status"],
      ]);
      expect(await host.health()).toMatchObject({ eventCursor: 4, status: "idle" });
      expect(child.inputs.some(row => row.type === "user")).toBe(false);
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("names an ID-less background turn from the validated ledger during Viewer discovery", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-turn-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      // An earlier ID-less turn started at sequence 2 and the ledger ends at 7.
      const earlier = `claude-background:${crypto.createHash("sha256").update(JSON.stringify([sessionId, "sequence:2"])).digest("hex")}`;
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: earlier, seq: 2 });
      events.append(sessionId, { kind: "turn-ended", turnId: earlier, status: "completed", seq: 3 });
      for (const seq of [4, 5, 6, 7]) events.append(sessionId, { kind: "session-status", status: "idle", seq });
      child.stdin.prependListener("data", chunk => {
        const { request } = JSON.parse(String(chunk));
        if (request?.subtype !== "mcp_status") return;
        child.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "late" }] } });
      });
      host = await ClaudeStreamBrokerHost.adopt(sessionId, {
        cwd: home, claudeConfigDir: home, eventStore: events, deliveryLedger: ledger,
        initialEventCursor: 1, readTranscript: () => [], spawnProcess: fakeSpawn(child, {}),
        signalProcess: () => { throw new Error("fixture has no process group"); },
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      });
      const started = new FileRuntimeEventStore(path.join(home, "events")).load(sessionId)
        .filter(event => event.kind === "turn-started");
      expect(started.map(event => event.seq)).toEqual([2, 8]);
      const current = (started[1] as { turnId: string }).turnId;
      expect(current).not.toBe(earlier);
      expect(current).toBe(`claude-background:${crypto.createHash("sha256").update(JSON.stringify([sessionId, "sequence:8"])).digest("hex")}`);
      const writes = child.inputs.length;
      await expect(host.interrupt(earlier)).rejects.toThrow("active turn fence is stale");
      expect(child.inputs.length).toBe(writes);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  /* Adopts with a fake CLI that has no OS pid and a signaller that throws, so no
     test can reach a real process group. `duringDiscovery` runs when the host asks
     for the Viewer tool catalog, which is when a resumed CLI can already speak. */
  async function adoptWithEarlyFrames(
    home: string, sessionId: string, events: RuntimeEventStore, initialEventCursor: number,
    duringDiscovery: (child: FakeClaude) => void,
    extra: Partial<ClaudeStreamBrokerHostOptions> = {},
    withPid = false,
  ) {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    if (!withPid) Object.defineProperty(child, "pid", { value: undefined });
    child.stdin.prependListener("data", chunk => {
      const { request } = JSON.parse(String(chunk));
      if (request?.subtype === "mcp_status") duringDiscovery(child);
    });
    const adopting = ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: home, claudeConfigDir: home, eventStore: events, deliveryLedger: ledger,
      initialEventCursor, readTranscript: () => [], spawnProcess: fakeSpawn(child, {}),
      // A fake child that has a pid is signalled through itself, never a real process.
      signalProcess: withPid ? (_pid, signal) => { child.kill(signal as NodeJS.Signals); } : () => { throw new Error("fixture has no process group"); },
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      ...extra,
    });
    return { child, adopting };
  }
  const reread = (home: string, sessionId: string) => new FileRuntimeEventStore(path.join(home, "events")).load(sessionId);
  const until = async (done: () => boolean) => {
    for (let attempt = 0; attempt < 200 && !done(); attempt++) await Bun.sleep(5);
    expect(done()).toBe(true);
  };

  test("keeps a live permission and records one terminal for a turn the current child starts during discovery", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-live-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 0, frames => {
        frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "working" }] } });
        frames.emitJson({ type: "control_request", request_id: "live-permission", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "true" } } });
      });
      host = await adopting;
      const started = reread(home, sessionId);
      expect(started.some(event => event.kind === "attention-resolved")).toBe(false);
      expect(started.some(event => event.kind === "turn-ended")).toBe(false);
      const answered = host.answer("live-permission", { behavior: "allow" });
      await until(() => child.inputs.some(frame => frame.type === "control_response"
        && (frame.response as { request_id?: string })?.request_id === "live-permission"));
      child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "live-permission" } });
      await answered;
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, result: "done" });
      await until(() => reread(home, sessionId).some(event => event.kind === "turn-ended"));
      const stored = reread(home, sessionId);
      const turnId = (stored.find(event => event.kind === "turn-started") as { turnId: string }).turnId;
      expect(stored.filter(event => event.kind === "turn-ended")).toEqual([
        expect.objectContaining({ turnId, status: "completed" }),
      ]);
      expect(stored.filter(event => event.kind === "attention-resolved")).toEqual([
        expect.objectContaining({ id: "live-permission", resolution: "answered" }),
      ]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("abandons only the previous generation's work and keeps the current child's early turn", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-mixed-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: "previous-turn", seq: 2 });
      events.append(sessionId, { kind: "attention", id: "previous-permission", method: "can_use_tool", attention: { subtype: "can_use_tool" }, seq: 3 });
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 3, frames => {
        frames.emitJson({ type: "assistant", session_id: sessionId, message: { id: "early-message", role: "assistant", content: [{ type: "text", text: "early" }] } });
        frames.emitJson({ type: "control_request", request_id: "current-permission", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } });
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, result: "done" });
      });
      host = await adopting;
      const stored = reread(home, sessionId);
      const summary = stored.map(event => `${event.seq}:${event.kind}`);
      expect(summary.filter(row => row.includes("turn-ended"))).toHaveLength(2);
      expect(stored.filter(event => event.kind === "turn-ended")).toEqual([
        expect.objectContaining({ status: "completed" }),
        expect.objectContaining({ turnId: "previous-turn", status: "error" }),
      ]);
      // The early result closes the current child's own permission once; only the
      // previous generation's permission is resolved as a host restart.
      expect(stored.filter(event => event.kind === "attention-resolved")).toEqual([
        expect.objectContaining({ id: "current-permission", resolution: "turn-ended" }),
        expect.objectContaining({ id: "previous-permission", resolution: "host-restarted" }),
      ]);
      expect(stored.at(-1)).toMatchObject({ kind: "session-status", status: "idle" });
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => index + 1));
      expect(await host.health()).toMatchObject({ eventCursor: stored.length });
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("reads the ledger before and once after discovery and abandons previous work once when discovery brings no events", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-quiet-"));
    const sessionId = crypto.randomUUID();
    const files = new FileRuntimeEventStore(path.join(home, "events"));
    let loads = 0;
    const events: RuntimeEventStore = { append: (id, event) => files.append(id, event), load: id => { loads++; return files.load(id); } };
    let host: ClaudeStreamBrokerHost | undefined;
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      files.append(sessionId, { kind: "turn-started", turnId: "previous-turn", seq: 1 });
      files.append(sessionId, { kind: "attention", id: "previous-permission", method: "can_use_tool", attention: { subtype: "can_use_tool" }, seq: 2 });
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, () => {});
      host = await adopting;
      // The pin before discovery and the revalidating read after it; the events
      // of the first read do not cross the wait.
      expect(loads).toBe(2);
      expect(reread(home, sessionId).map(({ seq, kind }) => [seq, kind])).toEqual([
        [1, "turn-started"], [2, "attention"], [3, "turn-ended"], [4, "attention-resolved"], [5, "session-status"],
      ]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("refuses startup when the first ledger read fails and writes nothing for an early turn", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-eio-"));
    const sessionId = crypto.randomUUID();
    const files = new FileRuntimeEventStore(path.join(home, "events"));
    let loads = 0;
    // Only the first read fails; every later read succeeds.
    const events: RuntimeEventStore = {
      append: (id, event) => files.append(id, event),
      load: id => { if (loads++ === 0) throw new Error("EIO: i/o error"); return files.load(id); },
    };
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      const earlier = `claude-background:${crypto.createHash("sha256").update(JSON.stringify([sessionId, "sequence:2"])).digest("hex")}`;
      files.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      files.append(sessionId, { kind: "turn-started", turnId: earlier, seq: 2 });
      for (const seq of [3, 4, 5, 6, 7]) files.append(sessionId, { kind: "session-status", status: "idle", seq });
      const before = fs.readFileSync(files.ledgerPath(sessionId));
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "late" }] } });
      });
      await expect(adopting).rejects.toThrow("EIO");
      expect(fs.readFileSync(files.ledgerPath(sessionId))).toEqual(before);
      expect(child.inputs.some(frame => (frame.request as { subtype?: string } | undefined)?.subtype === "interrupt")).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("keeps a contiguous replay suffix when an early event exceeds the whole event window", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-evicted-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const previousLimit = process.env.LLV_HOST_EVENT_WINDOW_BYTES;
    process.env.LLV_HOST_EVENT_WINDOW_BYTES = "256";
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        // This request alone is larger than the window, which therefore empties.
        frames.emitJson({ type: "control_request", request_id: "large-permission", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "x".repeat(512) } } });
      });
      host = await adopting;
      const stored = reread(home, sessionId);
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => index + 1));
      expect(stored.some(event => event.kind === "attention" && event.id === "large-permission")).toBe(true);
      const attached = host.attach(1)[Symbol.asyncIterator]();
      const seen: number[] = [];
      for (let index = 0; index < stored.length - 1; index++) seen.push((await attached.next()).value.seq);
      await attached.return?.();
      expect(seen).toEqual(stored.slice(1).map(event => event.seq));
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      if (previousLimit === undefined) delete process.env.LLV_HOST_EVENT_WINDOW_BYTES;
      else process.env.LLV_HOST_EVENT_WINDOW_BYTES = previousLimit;
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("refuses startup when the ledger turns malformed while discovery is pending", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-corrupt-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      // readFileSync returns a non-shared Buffer; the comparison stays byte for byte.
      let corrupted: Buffer<ArrayBuffer> | undefined;
      // Discovery is quiet: the host's own final write is the one that fails.
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, () => {
        fs.appendFileSync(events.ledgerPath(sessionId), "{\"kind\":\n");
        corrupted = fs.readFileSync(events.ledgerPath(sessionId));
      });
      await expect(adopting).rejects.toThrow();
      expect(fs.readFileSync(events.ledgerPath(sessionId))).toEqual(corrupted!);
      expect(child.inputs.some(row => row.type === "user")).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "truncated to zero bytes during quiet discovery", seeded: 1, rewrite: (file: string) => fs.truncateSync(file, 0), early: false },
    { name: "truncated to zero bytes before an early event", seeded: 1, rewrite: (file: string) => fs.truncateSync(file, 0), early: true },
    { name: "truncated to zero bytes before an early event with a lagging registry cursor", seeded: 1, cursor: 0,
      rewrite: (file: string) => fs.truncateSync(file, 0), early: true },
    { name: "truncated to a shorter prefix during quiet discovery", seeded: 3,
      rewrite: (file: string) => fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n")[0] + "\n"), early: false },
    { name: "truncated to a shorter prefix before an early event", seeded: 3,
      rewrite: (file: string) => fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n")[0] + "\n"), early: true },
    { name: "rewritten with the same sequences during quiet discovery", seeded: 1,
      rewrite: (file: string) => fs.writeFileSync(file, JSON.stringify({ kind: "session-status", status: "dead", seq: 1 }) + "\n"), early: false },
    { name: "unlinked during quiet discovery", seeded: 1, rewrite: (file: string) => fs.unlinkSync(file), early: false },
    { name: "unlinked before an early event", seeded: 1, rewrite: (file: string) => fs.unlinkSync(file), early: true },
    { name: "unlinked before an early event with a lagging registry cursor", seeded: 1, cursor: 0,
      rewrite: (file: string) => fs.unlinkSync(file), early: true },
  ])("refuses startup when the pinned ledger is $name", async ({ seeded, rewrite, early, cursor }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-truncated-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      for (let seq = 1; seq <= seeded; seq++) events.append(sessionId, { kind: "session-status", status: "idle", seq });
      // Finish the fixture writer before unlinking its path. Otherwise its
      // fsync callback races the broker's own pinned-ledger check.
      await events.pendingSync(sessionId);
      const filename = events.ledgerPath(sessionId);
      let rewritten: Buffer<ArrayBuffer> | undefined;
      const registryCursor = cursor ?? seeded;
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, registryCursor, frames => {
        rewrite(filename);
        rewritten = fs.existsSync(filename) ? fs.readFileSync(filename) : undefined;
        if (early) frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "late" }] } });
      });
      await expect(adopting).rejects.toThrow(early ? /runtime event ledger lost the records pinned through sequence \d+/ : /runtime event ledger/);
      // The refused startup writes nothing more: neither an early event on top of
      // the replacement nor the release marker of its own cleanup, which would
      // otherwise start the file at a later sequence and look like a ledger.
      const after = fs.existsSync(filename) ? fs.readFileSync(filename) : undefined;
      expect(after === undefined ? undefined : after.equals(rewritten ?? Buffer.alloc(0))).toBe(rewritten === undefined ? undefined : true);
      expect(child.inputs.some(row => row.type === "user")).toBe(false);
      expect(child.signals.length).toBeGreaterThan(0);
      expect(killSpy).not.toHaveBeenCalled();
      // A second adoption does not take the emptied file as a ledger, and a
      // ledger that is gone starts empty at the registry cursor, with nothing
      // of the refused attempt's suffix.
      if (rewritten?.length === 0) {
        const again = await adoptWithEarlyFrames(home, sessionId, events, registryCursor, () => {});
        await expect(again.adopting).rejects.toThrow(/runtime event ledger/);
      } else if (rewritten === undefined) {
        const again = await adoptWithEarlyFrames(home, sessionId, events, registryCursor, () => {});
        const second = await again.adopting;
        try {
          const left = reread(home, sessionId);
          expect(left.map(event => [event.seq, event.kind])).toEqual([[Math.max(registryCursor, 0) + 1, "session-status"]]);
        } finally { await second.release(); }
      }
    } finally {
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("refuses startup when a record the current child appended is rewritten before discovery ends", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-rewrite-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const filename = events.ledgerPath(sessionId);
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        frames.emitJson({ type: "control_request", request_id: "live", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "true" } } });
        // The reply follows the rewrite, so the host has appended the record by then.
        const reply = frames.emitJson.bind(frames);
        frames.emitJson = (value: unknown) => {
          if ((value as { type?: string }).type !== "control_response") return reply(value);
          setTimeout(() => {
            const text = fs.readFileSync(filename, "utf8");
            expect(text).toContain("\"id\":\"live\"");
            fs.writeFileSync(filename, text.replace("\"id\":\"live\"", "\"id\":\"fake\""));
            reply(value);
          }, 25);
        };
      });
      await expect(adopting).rejects.toThrow("holds records this host did not append");
      // Nothing is replayed or published for the request, and cleanup adds no record.
      const left = fs.readFileSync(filename, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as RuntimeEvent);
      expect(left.map(event => event.kind)).toEqual(["session-status", "attention"]);
      expect(left[1]).toMatchObject({ id: "fake" });
      expect(child.signals.length).toBeGreaterThan(0);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("keeps the current child's early turn running in the broker and in a journal replay", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-replay-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const journal = new RuntimeJournal(path.join(home, "runtime.sqlite"), { structuredHosts: true });
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const conversationId = "conversation-early-turn";
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      // An earlier generation's turn never ended, and the registry cursor lags it.
      events.append(sessionId, { kind: "turn-started", turnId: "previous-turn", seq: 2 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 0, frames => {
        frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "early" }] } });
      });
      host = await adopting;
      const stored = reread(home, sessionId);
      // The previous generation's turn ends once, and the live turn starts again behind it.
      expect(stored.filter(event => event.kind === "turn-ended")).toEqual([expect.objectContaining({ turnId: "previous-turn", status: "error" })]);
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => index + 1));
      expect(stored.at(-1)).toMatchObject({ kind: "session-status", status: "active" });
      expect(await host.health()).toMatchObject({ eventCursor: stored.length, status: "active" });
      const current = (stored.findLast(event => event.kind === "turn-started") as { turnId: string }).turnId;
      expect(current).not.toBe("previous-turn");

      journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "claude", sessionId }, hostKind: "claude-broker",
        host: "hosted", turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
      } });
      for (const event of stored) {
        const projected = projectEngineHostEvent(conversationId, `claude:${sessionId}`, event);
        if (projected) journal.append(projected);
      }
      expect(journal.sessionState(conversationId)).toMatchObject({ turn: "running", activeTurnId: current });

      // The early turn's real result still ends it, in the broker and in the replay.
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, result: "done" });
      await until(() => reread(home, sessionId).filter(event => event.kind === "turn-ended").length === 2);
      for (const event of reread(home, sessionId).filter(event => event.seq > stored.length)) {
        const projected = projectEngineHostEvent(conversationId, `claude:${sessionId}`, event);
        if (projected) journal.append(projected);
      }
      expect(journal.sessionState(conversationId)).toMatchObject({ turn: "idle", activeTurnId: null });
      expect(await host.health()).toMatchObject({ status: "idle" });
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      journal.close?.();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([false, true])("holds no copy of the prior ledger while discovery is pending (early event: %p)", async early => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-heap-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const seeded = 40;
      for (let seq = 1; seq <= seeded; seq++) events.append(sessionId, { kind: "session-status", status: "idle", seq });
      const cached = () => (globalThis as { __llvRuntimeEventLedgers?: Map<string, { events: unknown[] }> })
        .__llvRuntimeEventLedgers?.get(events.ledgerPath(sessionId))?.events.length ?? 0;
      events.load(sessionId);
      expect(cached()).toBeGreaterThan(0);
      const held: number[] = [];
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, seeded, frames => {
        if (early) frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "early" }] } });
        // The reply follows the reading, after the host has handled the early event.
        const reply = frames.emitJson.bind(frames);
        frames.emitJson = (value: unknown) => {
          if ((value as { type?: string }).type !== "control_response") return reply(value);
          setTimeout(() => { held.push(cached()); reply(value); }, 25);
        };
      });
      host = await adopting;
      // No cached copy of the history crosses the wait, with or without an
      // early write, which reads the whole ledger to find the tail it extends.
      expect(held).toEqual([0]);
      const stored = reread(home, sessionId);
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => index + 1));
      expect(stored.length).toBeGreaterThan(early ? seeded + 1 : seeded);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(["assistant", "task_notification"])("early events separated by event-loop turns read the prior ledger once and never replay it (%s)", async kind => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-reads-"));
    const sessionId = crypto.randomUUID();
    let loads = 0;
    let pins = 0;
    class CountingStore extends FileRuntimeEventStore {
      override load(threadId: string) { loads++; return super.load(threadId); }
      override loadPinned(threadId: string) { pins++; return super.loadPinned(threadId); }
    }
    const events = new CountingStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const reads = spyOn(fs, "readSync");
    const writes = spyOn(fs, "writeSync");
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const seeded = 300;
      const file = events.ledgerPath(sessionId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Array.from({ length: seeded }, (_, index) =>
        JSON.stringify({ kind: "delta", turnId: "history", text: "x".repeat(8192), seq: index + 1 }) + "\n").join(""), { mode: 0o600 });
      loads = 0;
      pins = 0;
      const held: number[] = [];
      const cached = () => (globalThis as { __llvRuntimeEventLedgers?: Map<string, { events: unknown[] }> })
        .__llvRuntimeEventLedgers?.get(events.ledgerPath(sessionId))?.events.length ?? 0;
      let separated!: Promise<void>;
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, seeded, frames => {
        const reply = frames.emitJson.bind(frames);
        let round = 0;
        separated = new Promise(resolve => {
          const next = () => {
            if (round++ >= 16) return resolve();
            reply(kind === "assistant" ? textFrame(sessionId, `early ${round}`)
              : { type: "system", subtype: kind, task_id: String(round), session_id: sessionId });
            setImmediate(next);
          };
          next();
        });
        frames.emitJson = (value: unknown) => {
          if ((value as { type?: string }).type !== "control_response") return reply(value);
          void separated.then(() => { held.push(cached()); reply(value); });
        };
      });
      host = await adopting;
      const scans = reads.mock.calls.filter((call: unknown[]) => call[4] === 0 && Number(call[3]) >= 1024 * 1024).length;
      const appends = writes.mock.calls.filter(call => String(call[1]).includes('"seq":')).length;
      console.info("Discovery measurement", { kind, pins, loads, scans, appends });
      expect(scans).toBeLessThanOrEqual(3);
      expect(appends).toBeLessThanOrEqual(3);
      expect(pins).toBe(1);
      expect(loads).toBe(0);
      expect(held).toEqual([0]);
      const stored = reread(home, sessionId);
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => index + 1));
      expect(stored.filter(event => event.kind === "item").length).toBeGreaterThanOrEqual(16);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      writes.mockRestore();
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("projects an earlier durable completion once when a different turn starts during discovery", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-proof-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const journal = new RuntimeJournal(path.join(home, "runtime.sqlite"), { structuredHosts: true });
    const conversationId = "conversation-earlier-proof";
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const extra = {
      deliveryLedger: deliveries, processIdentity: () => "4195150:fixture",
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.325" }),
    };
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      const entry = { id: "earlier-input", text: "fixture earlier input" };
      const native = { version: 1 as const, sessionId, writerId: crypto.randomUUID(),
        process: { pid: 4195150, startIdentity: "4195150:fixture" }, inputUuid: crypto.randomUUID(), intent: "may-have-written" as const };
      const resultUuid = crypto.randomUUID();
      await deliveries.recordNativeIntent(sessionId, entry, "turn-started", native);
      await deliveries.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
        contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id });
      await deliveries.confirmNativeResult(sessionId, { ...native, resultUuid, inputUuids: [native.inputUuid], turnId: entry.id, status: "completed" });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: entry.id, seq: 2 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
        frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "other work" }] } });
      }, extra);
      const host = await adopting;
      hosts.push(host);
      const stored = reread(home, sessionId);
      const current = (stored.findLast(event => event.kind === "turn-started") as { turnId: string }).turnId;
      expect(current).not.toBe(entry.id);
      // The earlier completion reaches the ledger, and so the event stream, once.
      expect(stored.filter(event => event.kind === "turn-ended")).toEqual([
        expect.objectContaining({ turnId: entry.id, status: "completed", claudeResultUuid: resultUuid }),
      ]);
      // It comes before the live turn's start in the replay, so it cannot close it.
      expect(stored.at(-1)).toMatchObject({ kind: "session-status", status: "active" });
      const ended = stored.findIndex(event => event.kind === "turn-ended");
      expect(stored.slice(ended + 1).find(event => event.kind === "turn-started")).toMatchObject({ turnId: current });
      expect(await host.health()).toMatchObject({ status: "active" });

      journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "claude", sessionId }, hostKind: "claude-broker",
        host: "hosted", turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
      } });
      for (const event of stored) {
        const projected = projectEngineHostEvent(conversationId, `claude:${sessionId}`, event);
        if (projected) journal.append(projected);
      }
      expect(journal.sessionState(conversationId)).toMatchObject({ turn: "running", activeTurnId: current });

      // The current turn's own result ends it and is a second, distinct completion.
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, result: "done" });
      await until(() => reread(home, sessionId).filter(event => event.kind === "turn-ended").length === 2);
      for (const event of reread(home, sessionId).filter(event => event.seq > stored.length)) {
        const projected = projectEngineHostEvent(conversationId, `claude:${sessionId}`, event);
        if (projected) journal.append(projected);
      }
      const finished = reread(home, sessionId).filter(event => event.kind === "turn-ended");
      expect(finished.map(event => (event as { turnId: string }).turnId)).toEqual([entry.id, current]);
      expect(journal.sessionState(conversationId)).toMatchObject({ turn: "idle", activeTurnId: null });

      // A later adoption finds the completion in the ledger and does not repeat it.
      await host.release();
      hosts.pop();
      const again = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, extra);
      hosts.push(await again.adopting);
      expect(reread(home, sessionId).filter(event => event.kind === "turn-ended" && event.claudeResultUuid === resultUuid)).toHaveLength(1);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      journal.close?.();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  /* The reply to the host's discovery request follows after `ms`, so everything the
     early frames caused has been handled by then. */
  function delayDiscoveryReply(frames: FakeClaude, ms = 25): void {
    const reply = frames.emitJson.bind(frames);
    frames.emitJson = (value: unknown) => {
      if ((value as { type?: string }).type !== "control_response") return reply(value);
      setTimeout(() => reply(value), ms);
    };
  }
  const textFrame = (sessionId: string, text: string) =>
    ({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text }] } });
  const terminals = (home: string, sessionId: string) =>
    reread(home, sessionId).filter(event => event.kind === "turn-ended") as Array<Extract<RuntimeEvent, { kind: "turn-ended" }>>;
  /** Emits a distinct marker behind the frames already sent and waits for its record. The frames before it are then handled, whichever way they were decided. */
  async function handledThroughMarker(child: FakeClaude, home: string, sessionId: string) {
    const marker = `marker-${crypto.randomUUID()}`;
    child.emitJson({ type: "system", subtype: "task_notification", task_id: marker, session_id: sessionId });
    await until(() => reread(home, sessionId).some(event => event.kind === "item"
      && (event.item as { task_id?: string } | undefined)?.task_id === marker));
  }
  /** A fresh result, unlike the replayed one, closes the running turn. */
  async function freshResultClosesTurn(child: FakeClaude, home: string, sessionId: string, host: ClaudeStreamBrokerHost) {
    const before = terminals(home, sessionId).length;
    const fresh = crypto.randomUUID();
    child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: fresh, result: "done" });
    await until(() => terminals(home, sessionId).length === before + 1);
    expect(terminals(home, sessionId).at(-1)).toMatchObject({ status: "completed", claudeResultUuid: fresh });
    expect(await host.health()).toMatchObject({ status: "idle" });
  }

  test.each([false, true])("keeps the newest result UUID across a reopen after a late restart repair (native writer: %p)", async native => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-newest-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const extra: Partial<ClaudeStreamBrokerHostOptions> = native ? {
      deliveryLedger: new FileClaudeDeliveryLedger(path.join(home, "deliveries")), processIdentity: () => "4195150:fixture",
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.325" }),
    } : {};
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: "previous-turn", seq: 2 });
      const resultUuid = crypto.randomUUID();
      const first = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
        frames.emitJson(textFrame(sessionId, "early"));
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultUuid, result: "done" });
        delayDiscoveryReply(frames);
      }, extra, native);
      const firstHost = await first.adopting;
      expect(terminals(home, sessionId).map(event => [event.turnId === "previous-turn", event.status, event.claudeResultUuid ?? null])).toEqual([
        [false, "completed", resultUuid], [true, "error", null],
      ]);
      await firstHost.release();
      const second = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, extra, native);
      hosts.push(await second.adopting);
      second.child.emitJson(textFrame(sessionId, "next turn"));
      await until(() => reread(home, sessionId).filter(event => event.kind === "turn-started").length === 3);
      // The CLI replays the earlier result while the next turn runs.
      second.child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultUuid, result: "done" });
      await handledThroughMarker(second.child, home, sessionId);
      expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === resultUuid)).toHaveLength(1);
      expect(terminals(home, sessionId)).toHaveLength(2);
      expect(await hosts[0]!.health()).toMatchObject({ status: "active" });
      await freshResultClosesTurn(second.child, home, sessionId, hosts[0]!);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("a late older completion does not make the next adoption forget the newer result UUID", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-older-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const extra = {
      deliveryLedger: deliveries, processIdentity: () => "4195150:fixture",
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.325" }),
    };
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      const entry = { id: "older-input", text: "fixture older input" };
      const native = { version: 1 as const, sessionId, writerId: crypto.randomUUID(),
        process: { pid: 4195150, startIdentity: "4195150:fixture" }, inputUuid: crypto.randomUUID(), intent: "may-have-written" as const };
      const olderResult = crypto.randomUUID();
      const newerResult = crypto.randomUUID();
      await deliveries.recordNativeIntent(sessionId, entry, "turn-started", native);
      await deliveries.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
        contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id });
      await deliveries.confirmNativeResult(sessionId, { ...native, resultUuid: olderResult, inputUuids: [native.inputUuid], turnId: entry.id, status: "completed" });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: entry.id, seq: 2 });
      // The current child finishes its own turn during discovery; the older proof is projected after it.
      const first = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
        frames.emitJson(textFrame(sessionId, "other work"));
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: newerResult, result: "done" });
        delayDiscoveryReply(frames);
      }, extra, true);
      const firstHost = await first.adopting;
      expect(terminals(home, sessionId).map(event => event.claudeResultUuid ?? null)).toEqual([newerResult, olderResult]);
      await firstHost.release();
      const second = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, extra, true);
      hosts.push(await second.adopting);
      second.child.emitJson(textFrame(sessionId, "next turn"));
      await until(() => reread(home, sessionId).filter(event => event.kind === "turn-started").length === 3);
      second.child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: newerResult, result: "done" });
      await handledThroughMarker(second.child, home, sessionId);
      expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === newerResult)).toHaveLength(1);
      expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === olderResult)).toHaveLength(1);
      expect(terminals(home, sessionId)).toHaveLength(2);
      expect(await hosts[0]!.health()).toMatchObject({ status: "active" });
      await freshResultClosesTurn(second.child, home, sessionId, hosts[0]!);
    } finally {
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("an earlier confirmed result replayed during discovery completes its own turn and leaves the live turn running", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-owner-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const extra = {
      deliveryLedger: deliveries, processIdentity: () => "4195150:fixture",
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.325" }),
    };
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      const entry = { id: "owner-input", text: "fixture owner input" };
      const native = { version: 1 as const, sessionId, writerId: crypto.randomUUID(),
        process: { pid: 4195150, startIdentity: "4195150:fixture" }, inputUuid: crypto.randomUUID(), intent: "may-have-written" as const };
      const earlierResult = crypto.randomUUID();
      const ownResult = crypto.randomUUID();
      await deliveries.recordNativeIntent(sessionId, entry, "turn-started", native);
      await deliveries.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
        contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id });
      await deliveries.confirmNativeResult(sessionId, { ...native, resultUuid: earlierResult, inputUuids: [native.inputUuid], turnId: entry.id, status: "completed" });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: entry.id, seq: 2 });
      const first = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
        frames.emitJson(textFrame(sessionId, "other work"));
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: earlierResult,
          user_message_uuids: [native.inputUuid], result: "done" });
        delayDiscoveryReply(frames);
      }, extra, true);
      const host = await first.adopting;
      hosts.push(host);
      const current = (reread(home, sessionId).findLast(event => event.kind === "turn-started") as { turnId: string }).turnId;
      expect(current).not.toBe(entry.id);
      expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid])).toEqual([
        [entry.id, "completed", earlierResult],
      ]);
      expect(await host.health()).toMatchObject({ status: "active" });
      first.child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: ownResult, result: "done" });
      await until(() => terminals(home, sessionId).length === 2);
      expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid])).toEqual([
        [entry.id, "completed", earlierResult], [current, "completed", ownResult],
      ]);
      await host.release();
      hosts.pop();
      const second = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, extra, true);
      hosts.push(await second.adopting);
      expect(terminals(home, sessionId)).toHaveLength(2);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("repairs an interrupted turn once while a different early turn is live, in the ledger and in a replay", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-repair-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const journal = new RuntimeJournal(path.join(home, "runtime.sqlite"), { structuredHosts: true });
    const conversationId = "conversation-live-repair";
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: "interrupted-turn", seq: 2 });
      const first = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
        frames.emitJson(textFrame(sessionId, "early"));
        delayDiscoveryReply(frames);
      });
      const firstHost = await first.adopting;
      hosts.push(firstHost);
      const live = (reread(home, sessionId).findLast(event => event.kind === "turn-started") as { turnId: string }).turnId;
      expect(live).not.toBe("interrupted-turn");
      expect(terminals(home, sessionId).map(event => [event.turnId, event.status])).toEqual([["interrupted-turn", "error"]]);
      // Replayed in ledger order, the repair leaves the live turn running.
      journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "claude", sessionId }, hostKind: "claude-broker",
        host: "hosted", turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
      } });
      const replay = (from: number) => {
        for (const event of reread(home, sessionId).filter(row => row.seq > from)) {
          const projected = projectEngineHostEvent(conversationId, `claude:${sessionId}`, event);
          if (projected) journal.append(projected);
        }
      };
      replay(0);
      expect(journal.sessionState(conversationId)).toMatchObject({ turn: "running", activeTurnId: live });
      const projectedTail = reread(home, sessionId).at(-1)!.seq;
      first.child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: crypto.randomUUID(), result: "done" });
      await until(() => terminals(home, sessionId).length === 2);
      replay(projectedTail);
      expect(journal.sessionState(conversationId)).toMatchObject({ turn: "idle", activeTurnId: null });
      await firstHost.release();
      hosts.pop();
      // Reopening finds nothing left to repair.
      const second = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {});
      hosts.push(await second.adopting);
      expect(terminals(home, sessionId).map(event => [event.turnId === "interrupted-turn", event.status])).toEqual([[true, "error"], [false, "completed"]]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      journal.close?.();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("repairs an interrupted turn that an earlier release skipped while another turn was live", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-skipped-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      // The interrupted turn never ended; a different turn started and ended after it.
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: "interrupted-turn", seq: 2 });
      events.append(sessionId, { kind: "turn-started", turnId: "later-turn", seq: 3 });
      events.append(sessionId, { kind: "turn-ended", turnId: "later-turn", status: "completed", seq: 4, claudeResultUuid: crypto.randomUUID() });
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, () => {});
      host = await adopting;
      expect(terminals(home, sessionId).map(event => [event.turnId, event.status])).toEqual([["later-turn", "completed"], ["interrupted-turn", "error"]]);
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "a shortened prefix with the same tail", damage: (file: string) => {
      const [, ...rest] = fs.readFileSync(file, "utf8").split("\n"); fs.writeFileSync(file, rest.join("\n")); } },
    { name: "a rewritten tail record of the same length", damage: (file: string) => {
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\{"kind":"session-status","status":"idle","seq":7\}\n$/, '{"kind":"session-status","status":"dead","seq":7}\n')); } },
  ])("writes no early event when the pinned ledger is replaced by $name", async ({ damage }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-shorter-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let retry: ClaudeStreamBrokerHost | undefined;
    try {
      for (let seq = 1; seq <= 7; seq++) events.append(sessionId, { kind: "session-status", status: "idle", seq });
      const filename = events.ledgerPath(sessionId);
      let replaced: Buffer | undefined;
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 7, frames => {
        damage(filename);
        replaced = fs.readFileSync(filename);
        frames.emitJson({ type: "system", subtype: "task_notification", task_id: "background", session_id: sessionId });
        delayDiscoveryReply(frames);
      });
      await expect(adopting).rejects.toThrow(/runtime event ledger/);
      expect(fs.readFileSync(filename).equals(replaced!)).toBe(true);
      // A retry does not deliver the refused launch's event.
      const again = await adoptWithEarlyFrames(home, sessionId, events, 7, () => {});
      retry = await again.adopting;
      expect(reread(home, sessionId).some(event => event.kind === "item")).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await retry?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([false, true])("starts from the registry cursor when the ledger starts empty (early event: %p)", async early => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-empty-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const recovered: unknown[] = [];
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 5, frames => {
        if (!early) return;
        frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "early" }] } });
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, result: "done" });
      }, { onEventCursorRecovery: value => recovered.push(value) });
      host = await adopting;
      expect(recovered).toEqual([expect.objectContaining({ durableTailSeq: 0, registryCursor: 5, chosenNextSeq: 6, action: "use-registry-cursor" })]);
      const stored = reread(home, sessionId);
      expect(stored[0]?.seq).toBe(6);
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => index + 6));
      expect(stored.at(-1)).toMatchObject({ kind: "session-status", status: "idle" });
      if (early) expect(stored.filter(event => event.kind === "turn-ended")).toEqual([expect.objectContaining({ status: "completed" })]);
      else expect(stored).toHaveLength(1);
      expect(await host.health()).toMatchObject({ eventCursor: stored.at(-1)!.seq, status: "idle" });
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([false, true])("a turn the current child finishes during discovery releases an earlier stalled-turn hold (finishes: %p)", async finishes => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-held-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const entry = { id: "held-input", text: "fixture held input" };
      const native = { version: 1 as const, sessionId, writerId: crypto.randomUUID(),
        process: { pid: 4195150, startIdentity: "4195150:fixture" }, inputUuid: crypto.randomUUID(), intent: "may-have-written" as const };
      await deliveries.recordNativeIntent(sessionId, entry, "turn-started", native);
      await deliveries.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
        contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: entry.id, seq: 2 });
      events.append(sessionId, { kind: "item", turnId: entry.id, phase: "completed", seq: 3,
        item: { type: "system", reason: "claude-stalled-turn-held", text: "held" } });
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 3, frames => {
        frames.emitJson({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "other work" }] } });
        if (finishes) frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, result: "done" });
      }, {
        deliveryLedger: deliveries, processIdentity: () => "4195150:fixture",
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.325" }),
      });
      host = await adopting;
      const stored = reread(home, sessionId);
      const ended = stored.filter(event => event.kind === "turn-ended") as Array<{ turnId: string; status: string; seq: number }>;
      // The earlier generation's turn is abandoned by the restart either way. A
      // terminal after the live turn's start would end it in any replay, so the
      // live turn starts again behind it.
      expect(ended.filter(event => event.turnId === entry.id)).toEqual([expect.objectContaining({ status: "error" })]);
      if (!finishes) expect(stored.at(-1)).toMatchObject({ kind: "session-status", status: "active" });
      const current = ended.filter(event => event.turnId !== entry.id);
      // The current child's completion comes after the hold in ledger order and
      // releases it; work still running in the current child does not.
      expect(current).toEqual(finishes ? [expect.objectContaining({ status: "completed" })] : []);
      expect(host.resumeDeliveryUnresolved).toBe(!finishes);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("refuses startup when an early event consumes the last safe sequence", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-limit-"));
    const sessionId = crypto.randomUUID();
    const stored: RuntimeEvent[] = [{ kind: "session-status", status: "idle", seq: Number.MAX_SAFE_INTEGER - 1 }];
    const events: RuntimeEventStore = {
      load: () => structuredClone(stored),
      append: (_id, event) => { stored.push(structuredClone(event)); },
    };
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, Number.MAX_SAFE_INTEGER - 1, frames => {
        frames.emitJson({ type: "system", subtype: "task_started", task_id: "background", session_id: sessionId });
      });
      await expect(adopting).rejects.toThrow();
      expect(stored.every(event => Number.isSafeInteger(event.seq))).toBe(true);
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => Number.MAX_SAFE_INTEGER - 1 + index));
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("records one terminal for a permission the current child cancels during discovery", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-cancel-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "attention", id: "reannounced-permission", method: "can_use_tool", attention: { subtype: "can_use_tool" }, seq: 2 });
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
        frames.emitJson({ type: "control_request", request_id: "reannounced-permission", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } });
        frames.emitJson({ type: "control_cancel_request", request_id: "reannounced-permission" });
      });
      host = await adopting;
      const resolved = reread(home, sessionId).filter(event => event.kind === "attention-resolved");
      expect(resolved).toEqual([expect.objectContaining({ id: "reannounced-permission", resolution: "server-resolved" })]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  const nativeExtra = (deliveries: FileClaudeDeliveryLedger, version = "2.1.325"): Partial<ClaudeStreamBrokerHostOptions> => ({
    deliveryLedger: deliveries, processIdentity: () => "4195150:fixture",
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version }),
  });
  const fixtureUuid = (index: number) => [8, 4, 4, 4, 12].map(size => index.toString(16).padStart(size, "0")).join("-");
  /** Stores a confirmed native result of an earlier turn, as an earlier generation left it. */
  async function seedConfirmedResult(deliveries: FileClaudeDeliveryLedger, sessionId: string, entryId: string) {
    const entry = { id: entryId, text: "fixture earlier input" };
    const native = { version: 1 as const, sessionId, writerId: fixtureUuid(1),
      process: { pid: 4195150, startIdentity: "4195150:fixture" }, inputUuid: fixtureUuid(2), intent: "may-have-written" as const };
    const resultUuid = fixtureUuid(3);
    await deliveries.recordNativeIntent(sessionId, entry, "turn-started", native);
    await deliveries.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
      contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id });
    await deliveries.confirmNativeResult(sessionId, { ...native, resultUuid, inputUuids: [native.inputUuid], turnId: entry.id, status: "completed" });
    return { inputUuid: native.inputUuid, resultUuid };
  }
  const echoes = (home: string, sessionId: string) => reread(home, sessionId).filter(event => "deliveryEcho" in event && event.deliveryEcho);

  test.each([
    { name: "an old replay from before the input was queued", offsets: [-60_000], confirmed: false },
    { name: "two replays after the input was queued", offsets: [1_000, 2_000], confirmed: false },
    { name: "one replay after the input was queued", offsets: [1_000], confirmed: true },
  ])("a legacy queued input is confirmed by $name only through the transcript pass", async ({ offsets, confirmed }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-legacy-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const directory = path.join(home, "deliveries");
    const deliveries = new FileClaudeDeliveryLedger(directory);
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const entry = { id: "legacy-input", text: "fixture legacy input" };
      deliveries.recordQueued(sessionId, entry, "turn-started");
      const queuedAt = Date.parse(deliveries.load(sessionId)[0]!.queuedAt!);
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const users = offsets.map(offset => ({ uuid: crypto.randomUUID(), text: entry.text, timestamp: new Date(queuedAt + offset).toISOString() }));
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        // The resumed CLI replays history while it discovers its tools.
        frames.emitJson({ type: "user", isReplay: true, uuid: users[0]!.uuid, session_id: sessionId, message: { role: "user", content: entry.text } });
      }, { ...nativeExtra(deliveries, "2.1.197"), readTranscript: () => users });
      host = await adopting;
      expect(echoes(home, sessionId)).toEqual([]);
      expect(child.inputs.some(row => row.type === "user")).toBe(false);
      const stored = new FileClaudeDeliveryLedger(directory).load(sessionId)[0];
      expect(stored?.delivered).toBe(confirmed);
      expect(stored?.engineMessageId ?? null).toBe(confirmed ? users[0]!.uuid : null);
      // A retry of the unconfirmed input is dispatched, not answered from a false receipt.
      if (!confirmed) {
        const retry = host.send({ ...entry, expectedTurnId: undefined });
        void retry.catch(() => {});
        await until(() => child.inputs.some(row => row.type === "user"));
      }
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(["immediate", "delayed", "timeout", "write failure", "sync failure"])("discovery preserves the first notification and fences a refused suffix (%s)", async mode => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-notification-fence-"));
    const sessionId = fixtureUuid(9);
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let retry: ClaudeStreamBrokerHost | undefined;
    events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
    const file = events.ledgerPath(sessionId);
    const writer = fs.openSync(file, "r+");
    const offset = fs.readFileSync(file).indexOf("idle");
    const append = events.append.bind(events);
    const write = fs.writeSync.bind(fs);
    const refused = mode === "write failure" || mode === "sync failure";
    await events.pendingSync(sessionId);
    const sync = fs.fsync.bind(fs);
    let refuseSync: number | undefined;
    const syncs = spyOn(fs, "fsync").mockImplementation(((fd, done) => {
      if (fd === refuseSync) {
        refuseSync = undefined;
        queueMicrotask(() => done(new Error("fixture sync refused")));
        return;
      }
      sync(fd, done);
    }) as typeof fs.fsync);
    const writes = spyOn(fs, "writeSync").mockImplementation(((...args: unknown[]) => {
      if (refused && String(args[1]).includes('"task_id":"second"')) {
        if (mode === "write failure") throw new Error("fixture write refused");
        refuseSync = Number(args[0]);
      }
      return (write as (...args: unknown[]) => number)(...args);
    }) as typeof fs.writeSync);
    try {
      events.append = (id, event) => {
        append(id, event);
        if (!refused && event.seq === 2) fs.writeSync(writer, "dead", offset);
      };
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        for (const task of refused ? ["first", "second", "third"] : ["first", "second"]) {
          frames.emitJson({ type: "system", subtype: "task_notification", task_id: task, session_id: sessionId });
        }
        if (mode === "delayed") delayDiscoveryReply(frames);
        if (mode === "timeout") frames.emitJson = () => {};
      }, mode === "timeout" ? { requestTimeoutMs: 100 } : {});
      await expect(adopting).rejects.toThrow(refused ? /fixture (write|sync) refused/ : /lost the records pinned|timed out/);
      expect(child.signals.length).toBeGreaterThan(0);
      const left = reread(home, sessionId);
      // The sync failure leaves the bytes on disk with no success or cleanup.
      const tasks = mode === "sync failure" ? ["first", "second", "third"] : ["first"];
      expect(left).toEqual([
        { seq: 1, kind: "session-status", status: refused ? "idle" : "dead" },
        ...tasks.map((task, i) => expect.objectContaining({ seq: i + 2, kind: "item", item: expect.objectContaining({ task_id: task }) })),
      ]);
      retry = await (await adoptWithEarlyFrames(home, sessionId, events, left.length, () => {})).adopting;
      expect(reread(home, sessionId)).toEqual([...left, { seq: left.length + 1, kind: "session-status", status: "idle" }]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      writes.mockRestore();
      syncs.mockRestore();
      fs.closeSync(writer);
      await retry?.release();
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([0, 1, 3])("discovery timeout saves all %i early notifications before release", async count => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-notification-timeout-"));
    const sessionId = fixtureUuid(10);
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        for (let i = 0; i < count; i++) frames.emitJson({ type: "system", subtype: "task_notification", task_id: String(i), session_id: sessionId });
        frames.emitJson = () => {};
      }, { requestTimeoutMs: 100 });
      await expect(adopting).rejects.toThrow("timed out");
      expect(child.signals.length).toBeGreaterThan(0);
      expect(reread(home, sessionId)).toEqual([
        { seq: 1, kind: "session-status", status: "idle" },
        ...Array.from({ length: count }, (_, i) => expect.objectContaining({ seq: i + 2, kind: "item", item: expect.objectContaining({ task_id: String(i) }) })),
        { seq: count + 2, kind: "session-status", status: "unhosted" },
      ]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("native frames queued ahead of the discovery reply are written before the startup status", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-burst-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        for (const task of ["first", "second"]) frames.emitJson({ type: "system", subtype: "task_notification", task_id: task, session_id: sessionId });
      }, nativeExtra(deliveries), true);
      host = await adopting;
      expect(reread(home, sessionId).map(event => [event.seq, event.kind])).toEqual([
        [1, "session-status"], [2, "item"], [3, "item"], [4, "session-status"],
      ]);
      expect(await host.health()).toMatchObject({ eventCursor: 4 });
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "the second early event is refused", limit: false },
    { name: "the second early event reaches the last safe sequence", limit: true },
  ])("startup is refused without a success or cleanup record when $name", async ({ limit }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-burst-fail-"));
    const sessionId = crypto.randomUUID();
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const tail = limit ? Number.MAX_SAFE_INTEGER - 2 : 1;
    const stored: RuntimeEvent[] = [{ kind: "session-status", status: "idle", seq: tail }];
    let items = 0;
    const events: RuntimeEventStore = {
      load: () => structuredClone(stored),
      append: (_id, event) => {
        if (!limit && event.kind === "item" && ++items === 2) throw new Error("EIO: second early event");
        stored.push(structuredClone(event));
      },
    };
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, tail, frames => {
        for (const task of ["first", "second"]) frames.emitJson({ type: "system", subtype: "task_notification", task_id: task, session_id: sessionId });
      }, nativeExtra(deliveries), true);
      await expect(adopting).rejects.toThrow();
      // Both early events are in the ledger or the refusal names the one that was not
      // written; nothing follows them, so the last successful cursor stays the tail.
      expect(stored.map(event => event.kind)).toEqual(limit ? ["session-status", "item", "item"] : ["session-status", "item"]);
      expect(stored.map(event => event.seq)).toEqual(limit ? [tail, tail + 1, tail + 2] : [tail, tail + 1]);
      expect(child.signals.length).toBeGreaterThan(0);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { writer: "a resumed CLI with no native writer", version: "2.1.197", withPid: false, replay: false },
    { writer: "a bound native writer", version: "2.1.325", withPid: true, replay: false },
    { writer: "replayed assistant", version: "2.1.197", withPid: false, replay: true },
    { writer: "replayed stream", version: "2.1.325", withPid: true, replay: true },
  ])("a stored result an earlier turn owns completes that turn once and leaves the live turn and its permission alone ($writer)", async ({ version, withPid, replay }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-proof-owner-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const earlier = "earlier-owner-input";
      const proof = await seedConfirmedResult(deliveries, sessionId, earlier);
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: earlier, seq: 2 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
        frames.emitJson(textFrame(sessionId, "other work"));
        frames.emitJson({ type: "control_request", request_id: "live-permission", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "true" } } });
        if (replay && withPid) {
          frames.emitJson({ type: "stream_event", session_id: sessionId, user_message_uuid: proof.inputUuid,
            event: { type: "message_start", message: { id: fixtureUuid(11), role: "assistant" } } });
          frames.emitJson({ type: "stream_event", session_id: sessionId,
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "replayed" } } });
          frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "message_stop" } });
        } else if (replay) frames.emitJson(assistantFrame(sessionId, fixtureUuid(11), proof.inputUuid));
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: proof.resultUuid, user_message_uuids: [proof.inputUuid], result: "done" });
        delayDiscoveryReply(frames);
      }, nativeExtra(deliveries, version), withPid);
      host = await adopting;
      const started = reread(home, sessionId);
      const live = (started.findLast(event => event.kind === "turn-started") as { turnId: string }).turnId;
      expect(live).not.toBe(earlier);
      expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([[earlier, proof.resultUuid]]);
      expect(started.some(event => event.kind === "attention-resolved")).toBe(false);
      expect(await host.health()).toMatchObject({ status: "attention", activeTurnRef: live, pendingAttention: ["live-permission"] });
      // The permission is still answerable, and only the live turn's own result ends it.
      const answered = host.answer("live-permission", { behavior: "allow" });
      await until(() => child.inputs.some(frame => frame.type === "control_response"
        && (frame.response as { request_id?: string })?.request_id === "live-permission"));
      child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "live-permission" } });
      await answered;
      const own = crypto.randomUUID();
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: own, result: "done",
        ...(replay ? { user_message_uuid: fixtureUuid(12) } : {}) });
      await until(() => terminals(home, sessionId).length === 2);
      expect(reread(home, sessionId).filter(event => event.kind === "delta").map(event => event.text).join("")).toBe("other work");
      expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid])).toEqual([
        [earlier, "completed", proof.resultUuid], [live, "completed", own],
      ]);
      expect(reread(home, sessionId).filter(event => event.kind === "attention-resolved")).toEqual([
        expect.objectContaining({ id: "live-permission", resolution: "answered" }),
      ]);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { seeded: "an empty event ledger", seedIdle: false },
    { seeded: "only a status record", seedIdle: true },
  ])("a stored proof whose turn start is missing does not replace the newer result on reopen ($seeded)", async ({ seedIdle }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-startless-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      const earlier = "startless-input";
      const older = await seedConfirmedResult(deliveries, sessionId, earlier);
      if (seedIdle) events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const newer = crypto.randomUUID();
      const first = await adoptWithEarlyFrames(home, sessionId, events, seedIdle ? 1 : 0, frames => {
        frames.emitJson(textFrame(sessionId, "other work"));
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: newer, result: "done" });
        delayDiscoveryReply(frames);
      }, nativeExtra(deliveries), true);
      const firstHost = await first.adopting;
      expect(terminals(home, sessionId).map(event => event.claudeResultUuid)).toEqual([newer, older.resultUuid]);
      await firstHost.release();
      const second = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, nativeExtra(deliveries), true);
      hosts.push(await second.adopting);
      second.child.emitJson(textFrame(sessionId, "next turn"));
      await until(() => reread(home, sessionId).filter(event => event.kind === "turn-started").length === 2);
      // The CLI replays the newer result while the next turn runs.
      second.child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: newer, result: "done" });
      await handledThroughMarker(second.child, home, sessionId);
      expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === newer)).toHaveLength(1);
      expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === older.resultUuid)).toHaveLength(1);
      expect(terminals(home, sessionId)).toHaveLength(2);
      expect(await hosts[0]!.health()).toMatchObject({ status: "active" });
      await freshResultClosesTurn(second.child, home, sessionId, hosts[0]!);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  const backgroundTurnFor = (sessionId: string, messageId: string) =>
    `claude-background:${crypto.createHash("sha256").update(JSON.stringify([sessionId, `message:${messageId}`])).digest("hex")}`;
  const assistantFrame = (sessionId: string, messageId: string, userUuid: string, text = "replayed") =>
    ({ type: "assistant", session_id: sessionId, user_message_uuid: userUuid, message: { id: messageId, role: "assistant", content: [{ type: "text", text }] } });

  test.each([false, true])("a confirmed input replay before its first ledger completion stays idle (native writer: %p)", async native => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-proof-replay-"));
    const sessionId = fixtureUuid(4);
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const extra = nativeExtra(deliveries, native ? "2.1.325" : "2.1.197");
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const turnId = "confirmed-input";
      const proof = await seedConfirmedResult(deliveries, sessionId, turnId);
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId, seq: 2 });
      for (const replay of [true, false]) {
        const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, frames => {
          if (!replay) return;
          frames.emitJson(assistantFrame(sessionId, fixtureUuid(5), proof.inputUuid));
          frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: proof.resultUuid, user_message_uuids: [proof.inputUuid] });
        }, extra, native);
        host = await adopting;
        expect(await host.health()).toMatchObject({ status: "idle" });
        expect(reread(home, sessionId).at(-1)).toMatchObject({ kind: "session-status", status: "idle" });
        await host.release();
        host = undefined;
        expect(reread(home, sessionId).filter(event => event.kind === "turn-started")).toHaveLength(1);
        expect(terminals(home, sessionId)).toEqual([expect.objectContaining({ turnId, status: "completed", claudeResultUuid: proof.resultUuid })]);
      }
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      await host?.release();
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { native: false, started: true, order: "answer first" },
    { native: false, started: false, order: "answer first" },
    { native: true, started: true, order: "answer first" },
    { native: true, started: false, order: "answer first" },
    { native: false, started: true, order: "result first" },
    { native: true, started: true, order: "result first" },
  ])("a stored-proof replay after adoption ends once and leaves the host idle (native writer: $native, stored start: $started, $order)", async ({ native, started, order }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-proof-replay-after-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const turnId = "confirmed-input";
      const proof = await seedConfirmedResult(deliveries, sessionId, turnId);
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      if (started) events.append(sessionId, { kind: "turn-started", turnId, seq: 2 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, started ? 2 : 1, () => {},
        nativeExtra(deliveries, native ? "2.1.325" : "2.1.197"), native);
      host = await adopting;
      const provenBefore = terminals(home, sessionId).filter(event => event.claudeResultUuid === proof.resultUuid).length;
      const replayed = crypto.randomUUID();
      const closing = () => child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: proof.resultUuid,
        user_message_uuids: [proof.inputUuid], result: "done" });
      if (order === "result first") closing();
      child.emitJson(assistantFrame(sessionId, replayed, proof.inputUuid, "replayed"));
      if (order === "answer first") closing();
      await handledThroughMarker(child, home, sessionId);
      expect(await host.health()).toMatchObject({ status: "idle" });
      const opened = reread(home, sessionId).filter(event => event.kind === "turn-started" && event.turnId !== turnId)
        .map(event => (event as { turnId: string }).turnId);
      // Every turn the replay opened ends exactly once, and the proven result stays with the turn that earned it.
      for (const id of new Set(opened)) expect(terminals(home, sessionId).filter(event => event.turnId === id)).toHaveLength(1);
      expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === proof.resultUuid)).toHaveLength(provenBefore);
      expect(killSpy).not.toHaveBeenCalled();
      // Repeating the replay starts nothing.
      const before = reread(home, sessionId).filter(event => event.kind === "turn-started").length;
      child.emitJson(assistantFrame(sessionId, replayed, proof.inputUuid, "replayed"));
      closing();
      await handledThroughMarker(child, home, sessionId);
      expect(reread(home, sessionId).filter(event => event.kind === "turn-started")).toHaveLength(before);
      expect(await host.health()).toMatchObject({ status: "idle" });
    } finally {
      await host?.release();
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([false, true])("a replay of the last completed assistant and result opens no second turn (native writer: %p)", async native => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-pair-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const extra = native ? nativeExtra(deliveries) : {};
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const [messageA, userU, resultR] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      const turnA = backgroundTurnFor(sessionId, messageA);
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: turnA, seq: 2 });
      events.append(sessionId, { kind: "turn-ended", turnId: turnA, status: "completed", claudeResultUuid: resultR, seq: 3 });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 4 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, frames => {
        // The resumed CLI replays the pair the previous generation completed.
        frames.emitJson(assistantFrame(sessionId, messageA, userU));
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultR, user_message_uuid: userU, result: "done" });
      }, extra, native);
      host = await adopting;
      const started = reread(home, sessionId).filter(event => event.kind === "turn-started");
      expect(started.map(event => (event as { turnId: string }).turnId)).toEqual([turnA]);
      expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([[turnA, resultR]]);
      expect(await host.health()).toMatchObject({ status: "idle" });
      expect(reread(home, sessionId).at(-1)).toMatchObject({ kind: "session-status", status: "idle" });
      // A distinct later turn is its own and settles normally.
      const [messageB, userV, resultB] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      child.emitJson(assistantFrame(sessionId, messageB, userV, "next"));
      await until(() => reread(home, sessionId).filter(event => event.kind === "turn-started").length === 2);
      expect(await host.health()).toMatchObject({ status: "active" });
      // The replayed result is still ignored while the genuinely different turn runs.
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultR, user_message_uuid: userU, result: "done" });
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultB, user_message_uuid: userV, result: "done" });
      await until(() => terminals(home, sessionId).length === 2);
      expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid])).toEqual([
        [turnA, "completed", resultR], [backgroundTurnFor(sessionId, messageB), "completed", resultB],
      ]);
      expect(await host.health()).toMatchObject({ status: "idle" });
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  /* The reply to the host's discovery request follows on the next event-loop turn,
     after every frame the child sent with it has been read. */
  function replyOnImmediate(frames: FakeClaude): void {
    const reply = frames.emitJson.bind(frames);
    frames.emitJson = (value: unknown) => {
      if ((value as { type?: string }).type !== "control_response") return reply(value);
      setImmediate(() => reply(value));
    };
  }
  const streamStart = (sessionId: string, messageId: string, userUuid?: string) =>
    ({ type: "stream_event", session_id: sessionId, ...(userUuid ? { user_message_uuid: userUuid } : {}),
      event: { type: "message_start", message: { id: messageId, role: "assistant" } } });
  const streamText = (sessionId: string, text: string) =>
    ({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  const streamStop = (sessionId: string) => ({ type: "stream_event", session_id: sessionId, event: { type: "message_stop" } });
  const unattributedAssistant = (sessionId: string, messageId: string, text: string) =>
    ({ type: "assistant", session_id: sessionId, message: { id: messageId, role: "assistant", content: [{ type: "text", text }] } });
  /** The turns that started, once each in order: a restart projection starts a live turn again behind an earlier completion. */
  const startsOf = (home: string, sessionId: string) => [...new Set(
    reread(home, sessionId).filter(event => event.kind === "turn-started").map(event => (event as { turnId: string }).turnId))];
  const deltaText = (home: string, sessionId: string) =>
    reread(home, sessionId).filter(event => event.kind === "delta").map(event => event.text).join("");

  /* The completed turn of an earlier generation that stored no input proof: only its
     result UUID is known, and the resumed CLI replays its answer with the input it
     answered, so the result is the one frame that names the replay's owner. */
  describe.each([
    { writer: "a resumed CLI with no native writer", native: false },
    { writer: "a bound native writer", native: true },
  ])("the replay of a proofless completed turn ends with its own result ($writer)", ({ native }) => {
    const version = native ? "2.1.325" : "2.1.197";
    type Ids = { sessionId: string; message: string; input: string; result: string };
    const ids = (): Ids => ({ sessionId: crypto.randomUUID(), message: crypto.randomUUID(), input: crypto.randomUUID(), result: crypto.randomUUID() });
    const seedProofless = (events: RuntimeEventStore, { sessionId, result }: Ids) => {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: "legacy-input", seq: 2 });
      events.append(sessionId, { kind: "turn-ended", turnId: "legacy-input", status: "completed", claudeResultUuid: result, seq: 3 });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 4 });
    };
    /** `stream`: the stop ahead of the full message; `current`: the CLI's own order, the full message ahead of the stop; `blocks`: two full messages of one stream, then the stop. */
    type Form = "assistant" | "stream" | "current" | "blocks";
    const answer = (frames: FakeClaude, { sessionId, message, input }: Ids, form: Form) => {
      if (form !== "assistant") {
        frames.emitJson(streamStart(sessionId, message));
        frames.emitJson(streamText(sessionId, "replayed"));
      }
      if (form === "stream") frames.emitJson(streamStop(sessionId));
      frames.emitJson(assistantFrame(sessionId, message, input, "replayed"));
      if (form === "blocks") {
        frames.emitJson(streamText(sessionId, "again"));
        frames.emitJson(assistantFrame(sessionId, message, input, "again"));
      }
      if (form === "current" || form === "blocks") {
        frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "message_delta", delta: { stop_reason: "end_turn" } } });
        frames.emitJson(streamStop(sessionId));
      }
    };
    const forms: Form[] = ["assistant", "stream", "current", "blocks"];
    const closing = (frames: FakeClaude, { sessionId, result, input }: Ids) =>
      frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: result, user_message_uuid: input, result: "done" });
    const ends = (home: string, sessionId: string) => terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid ?? null]);
    /** Runs `scenario` against a ledger seeded with the proofless turn; every case ends on a fresh result that must still close a live turn. */
    async function replayCase(scenario: (context: { frames: FakeClaude; ids: Ids; during: boolean }) => void, when: "discovery" | "after",
      check: (context: { home: string; ids: Ids; child: FakeClaude; host: ClaudeStreamBrokerHost }) => Promise<void>,
      extra: Partial<ClaudeStreamBrokerHostOptions> = {}, marker = true) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-proofless-replay-"));
      const known = ids();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        seedProofless(events, known);
        const { child, adopting } = await adoptWithEarlyFrames(home, known.sessionId, events, 4, frames => {
          replyOnImmediate(frames);
          if (when === "discovery") scenario({ frames, ids: known, during: true });
        }, { ...nativeExtra(deliveries, version), heldStreamMs: 60_000, ...extra }, native);
        host = await adopting;
        if (when === "after") scenario({ frames: child, ids: known, during: false });
        // A marker is itself held behind a message that awaits its result, so a case that never settles it reads no marker.
        if (marker) await handledThroughMarker(child, home, known.sessionId);
        await check({ home, ids: known, child, host });
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        await host?.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
    /** A new turn on an input of its own still starts and ends with its own result. */
    const liveTurnCloses = async ({ home, ids: known, child, host }: { home: string; ids: Ids; child: FakeClaude; host: ClaudeStreamBrokerHost }) => {
      child.emitJson(assistantFrame(known.sessionId, crypto.randomUUID(), crypto.randomUUID(), "live work"));
      await until(() => reread(home, known.sessionId).some(event => event.kind === "delta" && event.text === "live work"));
      expect(await host.health()).toMatchObject({ status: "active" });
      await freshResultClosesTurn(child, home, known.sessionId, host);
    };
    const idleAndOnlyThePriorTurn = async ({ home, ids: known, host }: { home: string; ids: Ids; host: ClaudeStreamBrokerHost }) => {
      expect(await host.health()).toMatchObject({ status: "idle" });
      expect(startsOf(home, known.sessionId)).toEqual(["legacy-input"]);
      expect(ends(home, known.sessionId)).toEqual([["legacy-input", known.result]]);
      expect(deltaText(home, known.sessionId)).toBe("");
    };

    test.each(forms)("a %s replay answered by that result during discovery opens no turn and writes no text", async form => {
      await replayCase(({ frames, ids: known }) => { answer(frames, known, form); closing(frames, known); }, "discovery", async context => {
        await idleAndOnlyThePriorTurn(context);
        await liveTurnCloses(context);
      });
    });

    test.each(forms)("the result ahead of its %s replay during discovery names the replay's input", async form => {
      await replayCase(({ frames, ids: known }) => { closing(frames, known); answer(frames, known, form); }, "discovery", async context => {
        await idleAndOnlyThePriorTurn(context);
      });
    });

    test.each(["assistant", "stream"] as const)("a %s replay answered by that result after adoption ends the turn it opened and leaves the host idle", async form => {
      await replayCase(({ frames, ids: known }) => { answer(frames, known, form); closing(frames, known); }, "after", async ({ home, ids: known, child, host }) => {
        expect(await host.health()).toMatchObject({ status: "idle" });
        const opened = startsOf(home, known.sessionId);
        expect(opened).toHaveLength(2);
        expect(opened[0]).toBe("legacy-input");
        // The proven result stays with the turn it proved; the replay's turn is closed without claiming it.
        expect(ends(home, known.sessionId)).toEqual([["legacy-input", known.result], [opened[1]!, null]]);
        expect(terminals(home, known.sessionId).at(-1)).toMatchObject({ status: "completed" });
        // A repeat of the result and of the answer starts nothing new.
        closing(child, known);
        child.emitJson(assistantFrame(known.sessionId, known.message, known.input, "replayed"));
        await handledThroughMarker(child, home, known.sessionId);
        expect(startsOf(home, known.sessionId)).toEqual(opened);
        expect(await host.health()).toMatchObject({ status: "idle" });
        await liveTurnCloses({ home, ids: known, child, host });
      });
    });

    test.each(["stream", "current", "blocks"] as const)("a %s replay released by a fresh result writes every frame live, in order, and closes once", async form => {
      await replayCase(({ frames, ids: known }) => {
        answer(frames, known, form);
        frames.emitJson({ type: "result", subtype: "success", session_id: known.sessionId, uuid: crypto.randomUUID(), user_message_uuid: known.input, result: "done" });
      }, "discovery", async ({ home, ids: known, host }) => {
        expect(await host.health()).toMatchObject({ status: "idle" });
        expect(startsOf(home, known.sessionId)).toEqual(["legacy-input", backgroundTurnFor(known.sessionId, known.message)]);
        expect(deltaText(home, known.sessionId)).toContain(form === "blocks" ? "replayedagai" : "replayed");
        expect(terminals(home, known.sessionId)).toHaveLength(2);
        expect(terminals(home, known.sessionId).at(-1)).toMatchObject({ status: "completed" });
      });
    });

    test("the stream's own frames behind a held full message stay held until the deadline releases them live", async () => {
      const clock = deadlineClock(40);
      try {
        await replayCase(({ frames, ids: known }) => answer(frames, known, "current"), "discovery", async ({ home, ids: known, child, host }) => {
          expect(deltaText(home, known.sessionId)).toBe("");
          expect(startsOf(home, known.sessionId)).toEqual(["legacy-input"]);
          setSystemTime(new Date(clock.origin + 40));
          clock.armed[0]!.fire();
          await handledThroughMarker(child, home, known.sessionId);
          expect(deltaText(home, known.sessionId)).toContain("replaye");
          expect(startsOf(home, known.sessionId)).toEqual(["legacy-input", backgroundTurnFor(known.sessionId, known.message)]);
          await freshResultClosesTurn(child, home, known.sessionId, host);
        }, { heldStreamMs: 40 }, false);
      } finally { clock.restore(); }
    });

    test("a replayed result does not end a live turn that answers a different input", async () => {
      await replayCase(({ frames, ids: known }) => {
        const own = { ...known, message: crypto.randomUUID(), input: crypto.randomUUID() };
        frames.emitJson(assistantFrame(known.sessionId, own.message, own.input, "live work"));
        // The replay of the earlier turn's result names the earlier input, not this turn's.
        closing(frames, known);
      }, "after", async ({ home, ids: known, child, host }) => {
        expect(await host.health()).toMatchObject({ status: "active" });
        expect(ends(home, known.sessionId)).toEqual([["legacy-input", known.result]]);
        await freshResultClosesTurn(child, home, known.sessionId, host);
      });
    });

    test("a held assistant message that no result attributes is written live at its bound and a fresh result closes it", async () => {
      const clock = deadlineClock(40);
      try {
        await replayCase(({ frames, ids: known }) => frames.emitJson(assistantFrame(known.sessionId, known.message, crypto.randomUUID(), "unattributed")),
          "discovery", async ({ home, ids: known, child, host }) => {
            expect(deltaText(home, known.sessionId)).toBe("");
            expect(clock.armed.map(timer => timer.delay)).toEqual([40]);
            setSystemTime(new Date(clock.origin + 40));
            clock.armed[0]!.fire();
            await handledThroughMarker(child, home, known.sessionId);
            // The decoder keeps the last character of a chunk until more follows.
            expect(deltaText(home, known.sessionId)).toContain("unattribut");
            expect(startsOf(home, known.sessionId)).toEqual(["legacy-input", backgroundTurnFor(known.sessionId, known.message)]);
            await freshResultClosesTurn(child, home, known.sessionId, host);
          }, { heldStreamMs: 40 }, false);
      } finally { clock.restore(); }
    });

    test("a fresh result right behind a held assistant message releases it live and closes it once", async () => {
      await replayCase(({ frames, ids: known }) => {
        frames.emitJson(assistantFrame(known.sessionId, known.message, known.input, "new work"));
        frames.emitJson({ type: "result", subtype: "success", session_id: known.sessionId, uuid: crypto.randomUUID(), user_message_uuid: known.input, result: "done" });
      }, "discovery", async ({ home, ids: known, host }) => {
        expect(await host.health()).toMatchObject({ status: "idle" });
        expect(startsOf(home, known.sessionId)).toEqual(["legacy-input", backgroundTurnFor(known.sessionId, known.message)]);
        expect(deltaText(home, known.sessionId)).toBe("new work");
        expect(terminals(home, known.sessionId)).toHaveLength(2);
      });
    });

    /** The held sequence's one clock runs on a delay no other timer uses, so a test fires it itself. */
    function deadlineClock(heldStreamMs: number) {
      const origin = new Date("2026-12-17T00:00:00.000Z").getTime();
      const schedule = globalThis.setTimeout;
      const armed: Array<{ fire: () => void; delay: number }> = [];
      const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay = 0, ...rest: unknown[]) => {
        if (delay === heldStreamMs) {
          const handle = schedule(run, 600_000);
          armed.push({ fire: () => { clearTimeout(handle); run(); }, delay });
          return handle;
        }
        return (schedule as unknown as (...args: unknown[]) => ReturnType<typeof setTimeout>)(run, delay, ...rest);
      }) as typeof setTimeout);
      setSystemTime(new Date(origin));
      return { origin, armed, restore() { spy.mockRestore(); setSystemTime(); } };
    }
  });

  describe.each([
    { writer: "a resumed CLI with no native writer", native: false },
    { writer: "a bound native writer", native: true },
  ])("a streamed replay is decided by message identity ($writer)", ({ native }) => {
    const version = native ? "2.1.325" : "2.1.197";

    test.each([
      { when: "before the handshake", split: false, live: false },
      { when: "across the handshake", split: true, live: false },
      { when: "before the handshake beside a live turn", split: false, live: true },
      { when: "across the handshake beside a live turn", split: true, live: true },
    ])("a replay without an input on its stream start completes the stored turn once and adds no turn ($when)", async ({ split, live }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-replay-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      const hosts: ClaudeStreamBrokerHost[] = [];
      try {
        const turnId = "confirmed-input";
        const proof = await seedConfirmedResult(deliveries, sessionId, turnId);
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId, seq: 2 });
        const messageId = crypto.randomUUID();
        const finish = (frames: FakeClaude) => {
          frames.emitJson(assistantFrame(sessionId, messageId, proof.inputUuid, "old"));
          frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: proof.resultUuid, user_message_uuids: [proof.inputUuid], result: "done" });
        };
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
          replyOnImmediate(frames);
          if (live) frames.emitJson(textFrame(sessionId, "live work"));
          frames.emitJson(streamStart(sessionId, messageId));
          frames.emitJson(streamText(sessionId, "old"));
          frames.emitJson(streamStop(sessionId));
          if (!split) finish(frames);
        }, nativeExtra(deliveries, version), native);
        const host = await adopting;
        hosts.push(host);
        if (split) finish(child);
        await handledThroughMarker(child, home, sessionId);
        const liveTurn = startsOf(home, sessionId).at(-1)!;
        expect(startsOf(home, sessionId)).toEqual(live ? [turnId, liveTurn] : [turnId]);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid])).toEqual([[turnId, "completed", proof.resultUuid]]);
        expect(deltaText(home, sessionId)).toBe(live ? "live work" : "");
        expect(await host.health()).toMatchObject(live ? { status: "active", activeTurnRef: liveTurn } : { status: "idle" });
        if (live) {
          // The unrelated turn still ends once with its own result.
          const own = crypto.randomUUID();
          child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: own, result: "done" });
          await until(() => terminals(home, sessionId).length === 2);
          expect(terminals(home, sessionId).at(-1)).toMatchObject({ turnId: liveTurn, status: "completed", claudeResultUuid: own });
          expect(await host.health()).toMatchObject({ status: "idle" });
        }
        const settled = reread(home, sessionId).length;
        await host.release();
        hosts.pop();
        // Release writes no error end and no turn of the replay, and a reopened host is idle.
        expect(reread(home, sessionId).slice(settled).filter(event => event.kind === "turn-started" || event.kind === "turn-ended" || event.kind === "delta")).toEqual([]);
        expect(terminals(home, sessionId).filter(event => event.status === "error")).toEqual([]);
        const reopened = await (await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, nativeExtra(deliveries, version), native)).adopting;
        hosts.push(reopened);
        expect(await reopened.health()).toMatchObject({ status: "idle" });
        expect(terminals(home, sessionId)).toHaveLength(live ? 2 : 1);
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        for (const host of hosts) await host.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test.each([
      { when: "a replay inside the handshake", split: false, form: "assistant" },
      { when: "a replay streamed inside the handshake", split: false, form: "stream" },
      { when: "a stream before the handshake and its full assistant after it", split: true, form: "stream" },
    ])("a replayed completed message beside a live turn gives it no text, input or result ($when)", async ({ split, form }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-completed-replay-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      const hosts: ClaudeStreamBrokerHost[] = [];
      try {
        const [messageA, userU, resultR, liveMessage, userV] = Array.from({ length: 5 }, () => crypto.randomUUID());
        const turnA = backgroundTurnFor(sessionId, messageA!);
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId: turnA, seq: 2 });
        events.append(sessionId, { kind: "turn-ended", turnId: turnA, status: "completed", claudeResultUuid: resultR!, seq: 3 });
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 4 });
        const replayStream = (frames: FakeClaude) => {
          frames.emitJson(streamStart(sessionId, messageA!));
          frames.emitJson(streamText(sessionId, "old"));
          frames.emitJson(streamStop(sessionId));
        };
        const replayDone = (frames: FakeClaude) => {
          frames.emitJson(assistantFrame(sessionId, messageA!, userU!, "old"));
          frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultR, user_message_uuid: userU, result: "done" });
        };
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, frames => {
          replyOnImmediate(frames);
          frames.emitJson(unattributedAssistant(sessionId, liveMessage!, "live B"));
          if (form === "stream") replayStream(frames);
          if (!split) replayDone(frames);
        }, nativeExtra(new FileClaudeDeliveryLedger(path.join(home, "deliveries")), native ? "2.1.325" : "2.1.197"), native);
        const host = await adopting;
        hosts.push(host);
        if (split) replayDone(child);
        child.emitJson({ type: "result", subtype: "success", session_id: sessionId, user_message_uuid: userV, uuid: "fresh-b", result: "done" });
        await handledThroughMarker(child, home, sessionId);
        const liveTurn = backgroundTurnFor(sessionId, liveMessage!);
        expect(startsOf(home, sessionId)).toEqual([turnA, liveTurn]);
        // Only the live turn has its text, and only its own result ends it; the replayed result stays unique.
        expect(deltaText(home, sessionId)).toBe("live B");
        expect(reread(home, sessionId).filter(event => event.kind === "delta").every(event => event.turnId === liveTurn)).toBe(true);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid])).toEqual([
          [turnA, "completed", resultR], [liveTurn, "completed", "fresh-b"],
        ]);
        expect(await host.health()).toMatchObject({ status: "idle" });
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        for (const host of hosts) await host.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test.each([
      { form: "assistant frame" },
      { form: "stream and assistant frames" },
    ])("a replayed completed message alone adds no turn, text or item ($form)", async ({ form }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-completed-alone-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        const [messageA, userU, resultR] = Array.from({ length: 3 }, () => crypto.randomUUID());
        const turnA = backgroundTurnFor(sessionId, messageA!);
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId: turnA, seq: 2 });
        events.append(sessionId, { kind: "turn-ended", turnId: turnA, status: "completed", claudeResultUuid: resultR!, seq: 3 });
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 4 });
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, frames => {
          replyOnImmediate(frames);
          if (form !== "assistant frame") {
            frames.emitJson(streamStart(sessionId, messageA!));
            frames.emitJson(streamText(sessionId, "old"));
            frames.emitJson(streamStop(sessionId));
          }
          frames.emitJson(assistantFrame(sessionId, messageA!, userU!, "old"));
          frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultR, user_message_uuid: userU, result: "done" });
        }, nativeExtra(new FileClaudeDeliveryLedger(path.join(home, "deliveries")), native ? "2.1.325" : "2.1.197"), native);
        host = await adopting;
        await handledThroughMarker(child, home, sessionId);
        expect(startsOf(home, sessionId)).toEqual([turnA]);
        expect(deltaText(home, sessionId)).toBe("");
        expect(reread(home, sessionId).filter(event => event.kind === "item" && (event.item as { type?: string } | undefined)?.type === "assistant")).toEqual([]);
        expect(terminals(home, sessionId)).toHaveLength(1);
        expect(await host.health()).toMatchObject({ status: "idle" });
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        await host?.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("an ordinary stream during discovery is written whole, in order, once, and ends with its own result", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-live-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        // Stored work exists, so the stream must wait for the frame that proves it is not a replay of it.
        const proof = await seedConfirmedResult(deliveries, sessionId, "confirmed-input");
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId: "confirmed-input", seq: 2 });
        const messageId = crypto.randomUUID();
        const toolUse = { type: "tool_use", id: "toolu_live", name: "Bash", input: { command: "true" } };
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
          replyOnImmediate(frames);
          frames.emitJson(streamStart(sessionId, messageId));
          frames.emitJson(streamText(sessionId, "run "));
          frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "content_block_start", index: 1, content_block: toolUse } });
          frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } } });
          frames.emitJson(streamText(sessionId, "it"));
          frames.emitJson(streamStop(sessionId));
          frames.emitJson({ type: "assistant", session_id: sessionId, message: { id: messageId, role: "assistant", content: [{ type: "text", text: "run it" }, toolUse] } });
        }, nativeExtra(deliveries, version), native);
        host = await adopting;
        await handledThroughMarker(child, home, sessionId);
        const liveTurn = backgroundTurnFor(sessionId, messageId);
        const stored = reread(home, sessionId);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", liveTurn]);
        expect(stored.filter(event => event.kind === "delta").map(event => [event.turnId, event.text])).toEqual([[liveTurn, "run "], [liveTurn, "it"]]);
        // Held frames reach the ledger after the turn that owns them started, before the assistant item.
        const startIndex = stored.findIndex(event => event.kind === "turn-started" && event.turnId === liveTurn);
        const firstDelta = stored.findIndex(event => event.kind === "delta");
        const assistantItem = stored.findIndex(event => event.kind === "item" && (event.item as { type?: string } | undefined)?.type === "assistant");
        expect(startIndex).toBeGreaterThan(-1);
        expect(firstDelta).toBeGreaterThan(startIndex);
        expect(assistantItem).toBeGreaterThan(firstDelta);
        expect(stored.filter(event => event.kind === "delta" && event.turnId === "unknown")).toEqual([]);
        child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: proof.resultUuid, user_message_uuids: [proof.inputUuid], result: "done" });
        const own = crypto.randomUUID();
        child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: own, result: "done" });
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === own));
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", proof.resultUuid], [liveTurn, own]]);
        expect(await host.health()).toMatchObject({ status: "idle" });
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        await host?.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("a held stream past its size bound is written live in order and a later frame of it adds no turn or text", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-overflow-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        await seedConfirmedResult(deliveries, sessionId, "confirmed-input");
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId: "confirmed-input", seq: 2 });
        const messageId = crypto.randomUUID();
        const chunks = Array.from({ length: 6 }, (_, index) => `${index}`.repeat(60_000));
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
          replyOnImmediate(frames);
          frames.emitJson(streamStart(sessionId, messageId));
          for (const chunk of chunks) frames.emitJson(streamText(sessionId, chunk));
        }, nativeExtra(deliveries, version), native);
        host = await adopting;
        child.emitJson(streamStop(sessionId));
        await handledThroughMarker(child, home, sessionId);
        const liveTurn = backgroundTurnFor(sessionId, messageId);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", liveTurn]);
        expect(deltaText(home, sessionId)).toBe(chunks.join(""));
        expect(reread(home, sessionId).filter(event => event.kind === "delta" && event.turnId !== liveTurn)).toEqual([]);
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        await host?.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("a held stream no frame attributes is written live after its bound and released hosts write none of it", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-held-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      const hosts: ClaudeStreamBrokerHost[] = [];
      try {
        await seedConfirmedResult(deliveries, sessionId, "confirmed-input");
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId: "confirmed-input", seq: 2 });
        for (const [heldStreamMs, released] of [[40, false], [60_000, true]] as const) {
          const messageId = crypto.randomUUID();
          const before = reread(home, sessionId).length;
          // The deadline of the bounded case runs on a controlled clock; the released case never reaches its own.
          const clock = released ? null : holdClock(heldStreamMs);
          try {
            const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, before, frames => {
              replyOnImmediate(frames);
              frames.emitJson(streamStart(sessionId, messageId));
              frames.emitJson(streamText(sessionId, `text ${heldStreamMs}`));
            }, { ...nativeExtra(deliveries, version), heldStreamMs }, native);
            const host = await adopting;
            hosts.push(host);
            if (clock) {
              expect(deltaText(home, sessionId)).toBe("");
              expect(clock.armed.map(timer => timer.delay)).toEqual([heldStreamMs]);
              setSystemTime(new Date(clock.origin + heldStreamMs));
              clock.armed[0]!.fire();
              await drainReducers(host);
              expect(deltaText(home, sessionId)).toContain(`text ${heldStreamMs}`);
              expect(startsOf(home, sessionId)).toContain(backgroundTurnFor(sessionId, messageId));
              await host.release();
              hosts.pop();
            } else {
              expect(reread(home, sessionId).slice(before).filter(event => event.kind === "delta")).toEqual([]);
              await host.release();
              hosts.pop();
              expect(reread(home, sessionId).slice(before).filter(event => event.kind === "delta" || event.kind === "turn-started")).toEqual([]);
            }
          } finally { clock?.restore(); }
        }
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        for (const host of hosts) await host.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    /** A user frame the resumed CLI replays for an input an earlier generation already proved. */
    const echoFrame = (sessionId: string, uuid: string, text: string) =>
      ({ type: "user", isReplay: true, uuid, session_id: sessionId, message: { role: "user", content: text } });
    const userWrites = (child: FakeClaude) => child.inputs.filter(frame => frame.type === "user");
    const completedLedger = (events: RuntimeEventStore, sessionId: string, turnId: string, resultUuid: string) => {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId, seq: 2 });
      events.append(sessionId, { kind: "turn-ended", turnId, status: "completed", claudeResultUuid: resultUuid, seq: 3 });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 4 });
    };

    test.each([
      { when: "its closing frames inside the handshake", split: false },
      { when: "its closing frames after the handshake", split: true },
    ])("a stream still held after adoption fences a new idle dispatch and a replay releases the fence ($when)", async ({ split }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-fence-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        const turnId = "confirmed-input";
        const proof = await seedConfirmedResult(deliveries, sessionId, turnId);
        completedLedger(events, sessionId, turnId, proof.resultUuid);
        const messageId = crypto.randomUUID();
        const closing = (frames: FakeClaude) => {
          frames.emitJson(streamStop(sessionId));
          frames.emitJson(assistantFrame(sessionId, messageId, proof.inputUuid, "world"));
        };
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, frames => {
          replyOnImmediate(frames);
          frames.emitJson(streamStart(sessionId, messageId));
          frames.emitJson(streamText(sessionId, "world"));
          if (!split) closing(frames);
        }, nativeExtra(deliveries, version), native);
        host = await adopting;
        if (!split) {
          // The replay was proven inside the handshake: nothing holds the fence.
          await handledThroughMarker(child, home, sessionId);
        } else {
          const rejected = await host.send({ id: "fixture-b", text: "fixture B", expectedTurnId: null, attemptTurnId: null });
          expect(rejected).toMatchObject({ outcome: "rejected", reason: "stale-turn" });
          expect(userWrites(child)).toEqual([]);
          closing(child);
          await handledThroughMarker(child, home, sessionId);
        }
        expect(startsOf(home, sessionId)).toEqual([turnId]);
        expect(deltaText(home, sessionId)).toBe("");
        expect(await host.health()).toMatchObject({ status: "idle" });
        // With the replay decided the fence is gone and the next input is written once.
        void host.send({ id: "fixture-c", text: "fixture C", expectedTurnId: null, attemptTurnId: null }).catch(() => {});
        await until(() => userWrites(child).length === 1);
        expect(startsOf(home, sessionId)).toEqual([turnId, "fixture-c"]);
        expect(deltaText(home, sessionId)).toBe("");
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        await host?.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("a held stream no replay explains keeps its own turn and text and refuses a dispatch until its turn ends", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-fence-live-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        const turnId = "confirmed-input";
        const proof = await seedConfirmedResult(deliveries, sessionId, turnId);
        completedLedger(events, sessionId, turnId, proof.resultUuid);
        const messageId = crypto.randomUUID();
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, frames => {
          replyOnImmediate(frames);
          frames.emitJson(streamStart(sessionId, messageId));
          frames.emitJson(streamText(sessionId, "world"));
        }, nativeExtra(deliveries, version), native);
        host = await adopting;
        const early = await host.send({ id: "fixture-b", text: "fixture B", expectedTurnId: null, attemptTurnId: null });
        expect(early).toMatchObject({ outcome: "rejected", reason: "stale-turn" });
        child.emitJson(streamStop(sessionId));
        child.emitJson(unattributedAssistant(sessionId, messageId, "world"));
        await handledThroughMarker(child, home, sessionId);
        const liveTurn = backgroundTurnFor(sessionId, messageId);
        expect(startsOf(home, sessionId)).toEqual([turnId, liveTurn]);
        expect(reread(home, sessionId).filter(event => event.kind === "delta").every(event => event.turnId === liveTurn)).toBe(true);
        expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: liveTurn });
        const late = await host.send({ id: "fixture-d", text: "fixture D", expectedTurnId: null, attemptTurnId: null });
        expect(late).toMatchObject({ outcome: "rejected", reason: "stale-turn" });
        expect(userWrites(child)).toEqual([]);
        await freshResultClosesTurn(child, home, sessionId, host);
        // The turn's end flushes the text the ledger withholds until then.
        expect(deltaText(home, sessionId)).toBe("world");
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        await host?.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test.each([
      { when: "inside the handshake", split: false },
      { when: "after the handshake", split: true },
    ])("a replayed user frame of proven input keeps a held replay pending until its assistant names it ($when)", async ({ split }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-echo-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      const hosts: ClaudeStreamBrokerHost[] = [];
      try {
        const turnId = "confirmed-input";
        const proof = await seedConfirmedResult(deliveries, sessionId, turnId);
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId, seq: 2 });
        const messageId = crypto.randomUUID();
        const rest = (frames: FakeClaude) => {
          frames.emitJson(streamStop(sessionId));
          frames.emitJson(echoFrame(sessionId, proof.inputUuid, "fixture earlier input"));
          frames.emitJson(assistantFrame(sessionId, messageId, proof.inputUuid, "world"));
          frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: proof.resultUuid, user_message_uuids: [proof.inputUuid], result: "done" });
        };
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
          replyOnImmediate(frames);
          frames.emitJson(streamStart(sessionId, messageId));
          frames.emitJson(streamText(sessionId, "world"));
          if (!split) rest(frames);
        }, nativeExtra(deliveries, version), native);
        const host = await adopting;
        hosts.push(host);
        if (split) rest(child);
        await handledThroughMarker(child, home, sessionId);
        expect(startsOf(home, sessionId)).toEqual([turnId]);
        expect(deltaText(home, sessionId)).toBe("");
        expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid])).toEqual([[turnId, "completed", proof.resultUuid]]);
        expect(await host.health()).toMatchObject({ status: "idle" });
        const settled = reread(home, sessionId).length;
        await host.release();
        hosts.pop();
        expect(reread(home, sessionId).slice(settled).filter(event => event.kind === "turn-started" || event.kind === "turn-ended" || event.kind === "delta")).toEqual([]);
        expect(terminals(home, sessionId).filter(event => event.status === "error")).toEqual([]);
        const reopened = await (await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, nativeExtra(deliveries, version), native)).adopting;
        hosts.push(reopened);
        expect(await reopened.health()).toMatchObject({ status: "idle" });
        expect(terminals(home, sessionId)).toHaveLength(1);
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        for (const host of hosts) await host.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("a user frame that is not a proven replay still writes a held stream first, in order", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-echo-live-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        const proof = await seedConfirmedResult(deliveries, sessionId, "confirmed-input");
        events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
        events.append(sessionId, { kind: "turn-started", turnId: "confirmed-input", seq: 2 });
        const messageId = crypto.randomUUID();
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 2, frames => {
          replyOnImmediate(frames);
          frames.emitJson(streamStart(sessionId, messageId));
          frames.emitJson(streamText(sessionId, "world"));
          frames.emitJson(echoFrame(sessionId, crypto.randomUUID(), "an input no proof names"));
        }, nativeExtra(deliveries, version), native);
        host = await adopting;
        await handledThroughMarker(child, home, sessionId);
        const stored = reread(home, sessionId);
        const liveTurn = backgroundTurnFor(sessionId, messageId);
        const order = stored.map(event => event.kind === "turn-started" && event.turnId === liveTurn ? "start"
          : event.kind === "delta" ? "delta"
          : event.kind === "item" && (event.item as { type?: string } | undefined)?.type === "user" ? "echo" : null).filter(Boolean);
        expect(order.slice(0, 3)).toEqual(["start", "delta", "echo"]);
        await freshResultClosesTurn(child, home, sessionId, host);
        expect(deltaText(home, sessionId)).toBe("world");
        expect(proof.inputUuid).toBeTruthy();
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        killSpy.mockRestore();
        await host?.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    test("startup text a held stream releases after adoption stays whole for every reader when the window evicts it", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-stream-held-text-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      const previousLimit = process.env.LLV_HOST_EVENT_WINDOW_BYTES;
      process.env.LLV_HOST_EVENT_WINDOW_BYTES = "1024";
      const hosts: ClaudeStreamBrokerHost[] = [];
      const clock = holdClock();
      try {
        const turnId = "confirmed-input";
        const proof = await seedConfirmedResult(deliveries, sessionId, turnId);
        completedLedger(events, sessionId, turnId, proof.resultUuid);
        const extra = { ...nativeExtra(deliveries, version), heldStreamMs: clock.heldStreamMs };
        const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, frames => {
          replyOnImmediate(frames);
          frames.emitJson(streamStart(sessionId, crypto.randomUUID()));
          frames.emitJson(streamText(sessionId, "world"));
        }, extra, native);
        const host = await adopting;
        hosts.push(host);
        expect(deltaText(home, sessionId)).toBe("");
        // The hold timer writes the stream after startup ended; the test fires it at its deadline.
        expect(clock.armed.map(timer => timer.delay)).toEqual([clock.heldStreamMs]);
        setSystemTime(new Date(clock.origin + clock.heldStreamMs));
        clock.armed[0]!.fire();
        await drainReducers(host);
        // The projection withholds the last character of a run until the next delta; the held text is written.
        expect(deltaText(home, sessionId)).toMatch(/^worl/);
        for (let i = 0; i < 16; i++) child.emitJson({ type: "system", subtype: "task_notification", task_id: `n-${i}`, session_id: sessionId });
        await until(() => reread(home, sessionId).filter(event => event.kind === "item" && (event.item as { task_id?: string } | undefined)?.task_id?.startsWith("n-")).length === 16);
        const first = reread(home, sessionId).find(event => event.kind === "delta")!.seq;
        const early = host.attach(first - 1);
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: crypto.randomUUID(), result: "done" });
        await until(() => terminals(home, sessionId).length === 2);
        const stored = reread(home, sessionId);
        const last = stored.at(-1)!.seq;
        const expected = stored.slice(first - 1).filter(event => event.kind === "delta").map(event => (event as { text: string }).text).join("");
        expect(expected).toBe("world!");
        const read = async (stream: AsyncIterable<RuntimeEvent>, source: ClaudeStreamBrokerHost) => (await attachedText(source, first - 1, last, stream)).text;
        expect(await read(early, host)).toBe(expected);
        expect(await read(host.attach(first - 1), host)).toBe(expected);
        await host.release();
        hosts.pop();
        const reopened = await (await adoptWithEarlyFrames(home, sessionId, events, last, () => {}, nativeExtra(deliveries, version), native)).adopting;
        hosts.push(reopened);
        expect(await read(reopened.attach(first - 1), reopened)).toBe(expected);
        expect(killSpy).not.toHaveBeenCalled();
      } finally {
        clock.restore();
        if (previousLimit === undefined) delete process.env.LLV_HOST_EVENT_WINDOW_BYTES;
        else process.env.LLV_HOST_EVENT_WINDOW_BYTES = previousLimit;
        killSpy.mockRestore();
        for (const host of hosts) await host.release();
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    /* One held sequence owns every frame since an unattributed stream began, and
       each way out of it (replay, live decision, bound, timer, refused release,
       real release) has to keep wire order and ownership. */
    const idlessStart = (sessionId: string) =>
      ({ type: "stream_event", session_id: sessionId, event: { type: "message_start", message: { role: "assistant" } } });
    const noteFrame = (sessionId: string, id: string) => ({ type: "system", subtype: "task_notification", task_id: id, session_id: sessionId });
    const successFrame = (sessionId: string, uuid: string) => ({ type: "result", subtype: "success", session_id: sessionId, uuid, result: "done" });
    const notesOf = (home: string, sessionId: string) => reread(home, sessionId)
      .filter(event => event.kind === "item" && (event.item as { task_id?: string } | undefined)?.task_id?.startsWith("held-note-"))
      .map(event => event as Extract<RuntimeEvent, { kind: "item" }>);
    const assistantItems = (home: string, sessionId: string) => reread(home, sessionId)
      .filter(event => event.kind === "item" && (event.item as { type?: string } | undefined)?.type === "assistant");
    /** What a reader of the ledger sees after the seeded prefix, in order; the projection may split one run of text, so adjacent deltas read as one. */
    const shape = (home: string, sessionId: string) => reread(home, sessionId).slice(4).flatMap(event =>
      event.kind === "turn-started" ? ["start"]
        : event.kind === "delta" ? ["delta"]
        : event.kind === "item" && (event.item as { task_id?: string } | undefined)?.task_id?.startsWith("held-note-") ? ["note"]
        : event.kind === "turn-ended" ? [`end:${event.claudeResultUuid}`] : [])
      .filter((entry, index, all) => entry !== "delta" || all[index - 1] !== "delta");

    /** A ledger with one completed background turn, a resumed child that speaks during discovery, and a host adopting it. */
    async function heldFixture(during: (frames: FakeClaude, ids: ReturnType<typeof heldIds>) => void, extra: Partial<ClaudeStreamBrokerHostOptions> = {}, withPid = native) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-held-seq-"));
      const sessionId = crypto.randomUUID();
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      const ids = heldIds(sessionId);
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: ids.turnA, seq: 2 });
      events.append(sessionId, { kind: "turn-ended", turnId: ids.turnA, status: "completed", claudeResultUuid: ids.resultR, seq: 3 });
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 4 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 4, frames => {
        replyOnImmediate(frames);
        during(frames, ids);
      }, { ...nativeExtra(deliveries, version), ...extra }, withPid);
      const host = await adopting;
      return {
        home, sessionId, child, host, ids, killSpy,
        liveTurn: () => startsOf(home, sessionId)[1]!,
        async done() { killSpy.mockRestore(); await host.release(); fs.rmSync(home, { recursive: true, force: true }); },
      };
    }
    function heldIds(sessionId: string) {
      const messageA = crypto.randomUUID();
      return { sessionId, messageA, userU: crypto.randomUUID(), resultR: crypto.randomUUID(), live: crypto.randomUUID(), success: crypto.randomUUID(),
        turnA: backgroundTurnFor(sessionId, messageA) };
    }

    test.each([
      { stream: "without a message id", idless: true, split: false },
      { stream: "without a message id", idless: true, split: true },
      { stream: "with a distinct message id", idless: false, split: false },
      { stream: "with a distinct message id", idless: false, split: true },
    ])("a replay of another completed message never consumes a stream held $stream (split: $split)", async ({ idless, split }) => {
      const fixture = await heldFixture((frames, ids) => {
        const sessionId = ids.sessionId;
        frames.emitJson(idless ? idlessStart(sessionId) : streamStart(sessionId, ids.live));
        frames.emitJson(streamText(sessionId, "world"));
        if (!split) frames.emitJson(assistantFrame(sessionId, ids.messageA, ids.userU, "old"));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (split) child.emitJson(assistantFrame(sessionId, ids.messageA, ids.userU, "old"));
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(startsOf(home, sessionId)).toEqual([ids.turnA, fixture.liveTurn()]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(reread(home, sessionId).filter(event => event.kind === "delta").every(event => event.turnId === fixture.liveTurn())).toBe(true);
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([[ids.turnA, ids.resultR], [fixture.liveTurn(), ids.success]]);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    test.each([
      { refusal: "after the refusal", pending: false },
      { refusal: "while the stop is being admitted", pending: true },
    ])("a refused release keeps held text and its dispatch fence, then completes the live turn whole ($refusal)", async ({ pending }) => {
      let unresolved = !pending;
      let admit: (recorded: boolean) => void = () => {};
      const root = { pid: 4195150, startIdentity: "4195150:fixture" };
      const clock = pending ? holdClock(30) : null;
      const fixture = await heldFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.live));
        frames.emitJson(streamText(ids.sessionId, "world"));
      }, { heldStreamMs: clock?.heldStreamMs ?? 60_000, captureProcessTree: () => ({ identities: [root], unresolved: unresolved ? [4195151] : [] }) }, true);
      try {
        const { child, host, home, sessionId, ids } = fixture;
        host.setTerminationCapture(() => pending ? new Promise<boolean>(resolve => { admit = resolve; }) : Promise.resolve(true));
        const released = host.release();
        const refused = released.then(() => null, reason => reason);
        if (pending) {
          // Neither the clock nor the rest of the stream may write anything while the stop is undecided.
          child.emitJson(noteFrame(sessionId, "held-note-1"));
          child.emitJson(streamText(sessionId, "!"));
          child.emitJson(streamStop(sessionId));
          child.emitJson(successFrame(sessionId, ids.success));
          // Barrier: the result is the pinned sequence's decision, recorded and reduced; then the deadline passes and its timer fires.
          const pinned = () => (host as unknown as { heldStream: { verdict: string } | null }).heldStream?.verdict;
          await driveUntil(() => pinned() === "live");
          await drainReducers(host);
          setSystemTime(new Date(clock!.origin + clock!.heldStreamMs + 1));
          clock!.armed[0]!.fire();
          await drainReducers(host);
          expect(startsOf(home, sessionId)).toEqual([ids.turnA]);
          expect(deltaText(home, sessionId)).toBe("");
          expect(terminals(home, sessionId)).toHaveLength(1);
          admit(false);
        }
        expect(await refused).toBeInstanceOf(Error);
        unresolved = false;
        if (!pending) {
          child.emitJson(streamText(sessionId, "!"));
          child.emitJson(streamStop(sessionId));
          child.emitJson(successFrame(sessionId, ids.success));
        }
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(startsOf(home, sessionId)).toEqual([ids.turnA, fixture.liveTurn()]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(reread(home, sessionId).filter(event => event.kind === "delta").every(event => event.turnId === fixture.liveTurn())).toBe(true);
        expect(shape(home, sessionId).filter(entry => entry !== `end:${ids.success}`)).toEqual(pending ? ["start", "delta", "note", "delta"] : ["start", "delta"]);
        expect(terminals(home, sessionId).map(event => event.claudeResultUuid)).toEqual([ids.resultR, ids.success]);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { clock?.restore(); admit(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    function holdClock(heldStreamMs = 7_777) {
      const origin = new Date("2026-12-16T00:00:00.000Z").getTime();
      const schedule = globalThis.setTimeout;
      const armed: Array<{ fire: () => void; delay: number }> = [];
      const clock = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay = 0, ...rest: unknown[]) => {
        // Only the held sequence's clock runs on a delay this distinct; every other timer is the real one.
        if (delay === heldStreamMs) {
          const handle = schedule(run, 600_000);
          armed.push({ fire: () => { clearTimeout(handle); run(); }, delay });
          return handle;
        }
        return (schedule as unknown as (...args: unknown[]) => ReturnType<typeof setTimeout>)(run, delay, ...rest);
      }) as typeof setTimeout);
      setSystemTime(new Date(origin));
      return { origin, heldStreamMs, armed, restore() { clock.mockRestore(); setSystemTime(); } };
    }

    test.each([0, 45])("a release that succeeds after a refusal respects the original deadline (elapsed %i ms)", async elapsed => {
      const clock = holdClock(30);
      let unresolved = true;
      const root = { pid: 4195150, startIdentity: "4195150:fixture" };
      let fixture: Awaited<ReturnType<typeof heldFixture>> | undefined;
      try {
        fixture = await heldFixture((frames, ids) => {
          frames.emitJson(streamStart(ids.sessionId, ids.live));
          frames.emitJson(streamText(ids.sessionId, "world"));
          frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        }, { heldStreamMs: clock.heldStreamMs, captureProcessTree: () => ({ identities: [root], unresolved: unresolved ? [4195151] : [] }) }, true);
        const { host, home, sessionId } = fixture;
        host.setTerminationCapture(async () => true);
        const refusal = host.release();
        setSystemTime(new Date(clock.origin + elapsed));
        await expect(refusal).rejects.toThrow();
        await (host as unknown as { nativeWork: Promise<unknown> }).nativeWork;
        unresolved = false;
        if (elapsed >= clock.heldStreamMs) {
          expect(startsOf(home, sessionId)).toEqual([fixture.ids.turnA, backgroundTurnFor(sessionId, fixture.ids.live)]);
          expect(notesOf(home, sessionId)).toHaveLength(1);
          await host.release();
          expect(deltaText(home, sessionId)).toBe("world");
          return;
        }
        const before = reread(home, sessionId).length;
        await host.release();
        const after = reread(home, sessionId).slice(before);
        // The stream is still unattributed: its text never appears, and the notification held behind it is written once.
        expect(after.filter(event => event.kind === "delta" || event.kind === "turn-started" || event.kind === "item")
          .map(event => event.kind === "item" ? `note:${(event.item as { task_id?: string }).task_id}` : event.kind)).toEqual(["note:held-note-1"]);
        expect(after.at(-1)).toMatchObject({ kind: "session-status", status: "unhosted" });
        expect(startsOf(home, sessionId)).toEqual([fixture.ids.turnA]);
        expect(deltaText(home, sessionId)).toBe("");
      } finally { clock.restore(); unresolved = false; await fixture?.done(); }
    });

    test("compaction is fenced while a held stream may own the turn, then runs normally after it settles", async () => {
      const fixture = await heldFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.live));
        frames.emitJson(streamText(ids.sessionId, "world"));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        await expect(host.compact({ operationId: "held-compact-1", threadId: sessionId })).rejects.toThrow();
        expect(userWrites(child)).toEqual([]);
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(reread(home, sessionId).filter(event => event.kind === "delta").every(event => event.turnId === fixture.liveTurn())).toBe(true);
        expect(userWrites(child)).toEqual([]);
        const compaction = host.compact({ operationId: "held-compact-2", threadId: sessionId });
        await until(() => userWrites(child).length === 1);
        child.emitJson({ type: "system", subtype: "compact_boundary", session_id: sessionId, uuid: "held-boundary" });
        expect(await compaction).toEqual({ compactionId: "held-boundary" });
        expect(terminals(home, sessionId).map(event => event.claudeResultUuid)).toEqual([ids.resultR, ids.success]);
      } finally { await fixture.done(); }
    });

    test.each([
      { outcome: "live", split: false },
      { outcome: "live", split: true },
      { outcome: "replay", split: false },
      { outcome: "replay", split: true },
    ])("a notification keeps its place in the held sequence and its owner ($outcome, split: $split)", async ({ outcome, split }) => {
      const replay = outcome === "replay";
      const closing = (frames: FakeClaude, ids: ReturnType<typeof heldIds>) => {
        const sessionId = ids.sessionId;
        if (replay) {
          frames.emitJson(streamStop(sessionId));
          frames.emitJson(assistantFrame(sessionId, ids.messageA, ids.userU, "old"));
        } else {
          frames.emitJson(streamText(sessionId, "!"));
          frames.emitJson(streamStop(sessionId));
          frames.emitJson(unattributedAssistant(sessionId, ids.live, "world!"));
        }
      };
      const fixture = await heldFixture((frames, ids) => {
        const sessionId = ids.sessionId;
        const streamId = replay ? ids.messageA : ids.live;
        frames.emitJson(streamStart(sessionId, streamId));
        frames.emitJson(streamText(sessionId, replay ? "old" : "world"));
        frames.emitJson(noteFrame(sessionId, "held-note-1"));
        if (!split) closing(frames, ids);
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (split) closing(child, ids);
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success) || replay && notesOf(home, sessionId).length === 1);
        await handledThroughMarker(child, home, sessionId);
        const notes = notesOf(home, sessionId);
        expect(notes).toHaveLength(1);
        if (replay) {
          expect(startsOf(home, sessionId)).toEqual([ids.turnA]);
          expect(deltaText(home, sessionId)).toBe("");
          expect(assistantItems(home, sessionId)).toEqual([]);
          expect(notes[0]!.turnId ?? null).toBeNull();
          expect(terminals(home, sessionId).map(event => event.claudeResultUuid)).toEqual([ids.resultR]);
        } else {
          expect(shape(home, sessionId).slice(0, 4)).toEqual(["start", "delta", "note", "delta"]);
          expect(notes[0]!.turnId).toBe(fixture.liveTurn());
          expect(deltaText(home, sessionId)).toBe("world!");
        }
        expect(await host.health()).toMatchObject({ status: replay ? "idle" : "idle" });
      } finally { await fixture.done(); }
    });

    test("a held sequence past its frame bound writes every frame once, in order, as the live stream", async () => {
      const total = 1_100;
      const fixture = await heldFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.live));
        frames.emitJson(streamText(ids.sessionId, "world"));
        for (let index = 0; index < total; index++) frames.emitJson(noteFrame(ids.sessionId, `held-note-${String(index).padStart(5, "0")}`));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        const taskIds = notesOf(home, sessionId).map(event => (event.item as { task_id: string }).task_id);
        expect(taskIds).toEqual(Array.from({ length: total }, (_, index) => `held-note-${String(index).padStart(5, "0")}`));
        expect(notesOf(home, sessionId).every(event => event.turnId === fixture.liveTurn())).toBe(true);
        expect(shape(home, sessionId).slice(0, 3)).toEqual(["start", "delta", "note"]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect((host as unknown as { heldStream: unknown }).heldStream).toBeNull();
      } finally { await fixture.done(); }
    });

    /** The ids of the held notifications a recording store has appended, in order. */
    const recordedNotes = (recording: { appended: RuntimeEvent[] }) => recording.appended
      .filter((event): event is Extract<RuntimeEvent, { kind: "item" }> => event.kind === "item")
      .flatMap(event => { const id = (event.item as { task_id?: string } | undefined)?.task_id; return id?.startsWith("held-note-") ? [id] : []; });
    const recordedText = (recording: { appended: RuntimeEvent[] }) => recording.appended
      .flatMap(event => event.kind === "delta" ? [event.text] : []).join("");
    const recordedEnds = (recording: { appended: RuntimeEvent[] }, uuid: string) => recording.appended
      .filter(event => event.kind === "turn-ended" && event.claudeResultUuid === uuid).length;

    test("frames flooding in while a stop is admitted stay bounded and are all written once after a refusal", async () => {
      const total = 2_000;
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
      }, { captureProcessTree: captureFixtureTree }, true, { record: true });
      const { child, host, sessionId, ids, recording } = fixture;
      const stop = holdRelease(host);
      try {
        for (let index = 0; index < total; index++) child.emitJson(noteFrame(sessionId, `held-note-${String(index).padStart(5, "0")}`));
        // Barrier: the sequence's bound has paused the intake and every frame it accepted has been reduced.
        await driveUntil(() => intakePaused(host));
        await drainReducers(host);
        expect(intakePaused(host)).toBe(true);
        // The hold and the frames already queued behind it are bounded; the rest waits unread.
        expect(fixture.held()!.frames.length).toBeLessThanOrEqual(1024 + 512);
        expect(recording.appended).toEqual([]);
        stop.decide(false);
        expect(await stop.outcome).toBeInstanceOf(Error);
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await recording.when(() => recordedEnds(recording, ids.success) === 1);
        expect(recordedNotes(recording)).toEqual(Array.from({ length: total }, (_, index) => `held-note-${String(index).padStart(5, "0")}`));
        expect(recording.appended.find(event => event.kind === "turn-started")).toBeDefined();
        expect(recordedText(recording)).toBe("world!");
        expect(recordedEnds(recording, ids.success)).toBe(1);
      } finally { stop.decide(false); host.setTerminationCapture(null); await fixture.done(); }
    });

    /* A ledger whose completed turn has a stored delivery proof, so the resumed CLI's
       replay of its input can be recognised by input identity as well as by message. */
    /* `record` keeps every event the host appends after adoption in memory: a flood of thousands of
       frames then measures the bound under test, not the storage it would otherwise be written to. */
    class RecordingEventStore implements RuntimeEventStore {
      readonly appended: RuntimeEvent[] = [];
      private recording = false;
      private waiting: Array<{ ready: () => boolean; resolve: () => void }> = [];
      constructor(private readonly inner: FileRuntimeEventStore) {}
      begin() { this.recording = true; }
      load(threadId: string) { return this.recording ? [...this.inner.load(threadId), ...this.appended] : this.inner.load(threadId); }
      append(threadId: string, event: RuntimeEvent) {
        if (!this.recording) return this.inner.append(threadId, event);
        this.appended.push(event);
        this.waiting = this.waiting.filter(waiter => { if (!waiter.ready()) return true; waiter.resolve(); return false; });
      }
      /** Resolves with the append that makes `ready` true, without a clock. */
      when(ready: () => boolean): Promise<void> {
        return ready() ? Promise.resolve() : new Promise<void>(resolve => { this.waiting.push({ ready, resolve }); });
      }
      scan(threadId: string, visit: (event: RuntimeEvent) => void) { return this.inner.scan(threadId, visit); }
      ledgerPath(threadId: string) { return this.inner.ledgerPath(threadId); }
      invalidate(threadId: string) { this.inner.invalidate(threadId); }
      loadPinned(threadId: string) { return this.inner.loadPinned(threadId); }
      appendPinnedBatch(threadId: string, events: readonly RuntimeEvent[]) { this.inner.appendPinnedBatch(threadId, events); }
      verifyPinned(threadId: string) { this.inner.verifyPinned(threadId); }
      unpin(threadId: string) { this.inner.unpin(threadId); }
    }
    /** Lets every queued macrotask run, a fixed number of turns at most, until `ready`; no wall clock is read. */
    async function driveUntil(ready: () => boolean) {
      for (let turn = 0; turn < 200_000 && !ready(); turn++) await new Promise<void>(resolve => setImmediate(resolve));
      expect(ready()).toBe(true);
    }
    /** Every frame the host accepted has been reduced; the intake may have been paused again behind them. */
    async function drainReducers(host: ClaudeStreamBrokerHost) {
      const inner = host as unknown as { nativeWork: Promise<unknown>; nativeWorkCount: number };
      do { await inner.nativeWork; } while (inner.nativeWorkCount > 0);
    }
    const intakePaused = (host: ClaudeStreamBrokerHost) => (host as unknown as { heldStdoutPaused: boolean }).heldStdoutPaused;
    async function proofFixture(during: (frames: FakeClaude, ids: ProofIds) => void, extra: Partial<ClaudeStreamBrokerHostOptions> = {}, withPid = native,
      { history = "ended", record = false }: { history?: "ended" | "open" | "newer"; record?: boolean } = {}) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-proof-seq-"));
      const sessionId = fixtureUuid(21);
      const events = new FileRuntimeEventStore(path.join(home, "events"));
      const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
      const killSpy = spyOn(process, "kill").mockImplementation(() => true);
      const proof = await seedConfirmedResult(deliveries, sessionId, "confirmed-input");
      /* "open": the stored proof exists but the ledger never recorded its turn end.
         "newer": a later completed turn, with its own result, follows the proven one. */
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: "confirmed-input", seq: 2 });
      if (history !== "open") events.append(sessionId, { kind: "turn-ended", turnId: "confirmed-input", status: "completed", claudeResultUuid: proof.resultUuid, seq: 3 });
      if (history === "newer") {
        events.append(sessionId, { kind: "turn-started", turnId: "newer-turn", seq: 4 });
        events.append(sessionId, { kind: "turn-ended", turnId: "newer-turn", status: "completed", claudeResultUuid: fixtureUuid(25), seq: 5 });
      }
      const prefix = history === "open" ? 2 : history === "newer" ? 5 : 3;
      const ids: ProofIds = { sessionId, inputA: proof.inputUuid, resultA: proof.resultUuid, messageM: fixtureUuid(22), messageB: fixtureUuid(23),
        success: fixtureUuid(24), permission: "fixture-permission" };
      const recording = record ? new RecordingEventStore(events) : null;
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, recording ?? events, prefix, frames => {
        replyOnImmediate(frames);
        during(frames, ids);
      }, { ...nativeExtra(deliveries, version), heldStreamMs: 60_000, ...extra }, withPid);
      const host = await adopting;
      recording?.begin();
      return {
        home, sessionId, child, host, ids, recording: recording!,
        held: () => (host as unknown as { heldStream: { frames: unknown[]; verdict: string; bytes: number; deadline: number } | null }).heldStream,
        /** Events after the seeded prefix, as a reader of the ledger sees them, adjacent deltas read as one. */
        trail: () => reread(home, sessionId).slice(prefix).flatMap(event =>
          event.kind === "turn-started" ? [event.turnId === "confirmed-input" ? "start:A" : "start"]
            : event.kind === "delta" ? [`delta:${event.turnId === "unknown" ? "unknown" : "live"}`]
            : event.kind === "item" && (event.item as { task_id?: string } | undefined)?.task_id?.startsWith("held-note-") ? [`note:${(event.item as { task_id: string }).task_id}`]
            : event.kind === "item" && (event.item as { type?: string } | undefined)?.type === "assistant" ? ["assistant"]
            : event.kind === "attention" ? [`attention:${event.id}`]
            : event.kind === "turn-ended" ? [`end:${event.claudeResultUuid === ids.success ? "S" : event.claudeResultUuid === ids.resultA ? "A" : "?"}`]
            : event.kind === "session-status" && (event.status === "unhosted" || event.status === "dead") ? [`status:${event.status}`] : [])
          .filter((entry, index, all) => !entry.startsWith("delta:") || all[index - 1] !== entry),
        liveTurn: () => startsOf(home, sessionId)[1]!,
        async done() { killSpy.mockRestore(); await host.release(); fs.rmSync(home, { recursive: true, force: true }); },
      };
    }
    type ProofIds = { sessionId: string; inputA: string; resultA: string; messageM: string; messageB: string; success: string; permission: string };
    const resultOfA = (ids: ProofIds) => ({ type: "result", subtype: "success", session_id: ids.sessionId, uuid: ids.resultA, user_message_uuids: [ids.inputA], result: "done" });
    const permissionFrame = (ids: ProofIds) => ({ type: "control_request", request_id: ids.permission, request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "true" } } });

    type ProofFixture = Awaited<ReturnType<typeof proofFixture>>;
    const captureFixtureTree = () => ({ identities: [{ pid: 4195150, startIdentity: "4195150:fixture" }], unresolved: [] });
    /** Every durable record after the seeded prefix in ledger order, user echoes and resolved requests included; adjacent deltas of one owner read as one. */
    const chronicle = (fixture: ProofFixture) => reread(fixture.home, fixture.sessionId).slice(3).flatMap(event => {
      if (event.kind === "turn-started") return ["start"];
      if (event.kind === "delta") return [`delta:${event.turnId === "unknown" ? "unknown" : "live"}`];
      if (event.kind === "turn-ended") return [`end:${event.claudeResultUuid === fixture.ids.success ? "S" : "?"}`];
      if (event.kind === "attention") return [`attention:${event.id}`];
      if (event.kind === "attention-resolved") return [`resolved:${event.id}`];
      if (event.kind === "session-status") return event.status === "unhosted" || event.status === "dead" ? [`status:${event.status}`] : [];
      if (event.kind !== "item") return [];
      const item = event.item as { task_id?: string; type?: string };
      return item.task_id?.startsWith("held-note-") ? [`note:${item.task_id}`] : item.type === "user" ? ["echo"] : item.type === "assistant" ? ["assistant"] : [];
    }).filter((entry, index, all) => !entry.startsWith("delta:") || all[index - 1] !== entry);
    function holdRelease(host: ClaudeStreamBrokerHost) {
      const capture = Promise.withResolvers<boolean>();
      host.setTerminationCapture(() => capture.promise);
      const outcome = host.release().then(() => null, error => error);
      return { decide: capture.resolve, outcome };
    }

    async function expectLiveResult(fixture: ProofFixture, turnId: string) {
      const { home, sessionId, host, ids } = fixture;
      const events = reread(home, sessionId).slice(3);
      expect(events.filter(event => event.kind === "turn-started").map(event => event.turnId)).toEqual([turnId]);
      expect(deltaText(home, sessionId)).toBe("world!");
      expect([...new Set(events.filter(event => event.kind === "delta").map(event => event.turnId))]).toEqual([turnId]);
      expect(terminals(home, sessionId).map(event => [event.turnId, event.status, event.claudeResultUuid]))
        .toEqual([["confirmed-input", "completed", ids.resultA], [turnId, "completed", ids.success]]);
      expect(assistantItems(home, sessionId)).toEqual([]);
      expect(await host.health()).toMatchObject({ status: "idle" });
    }

    test.each([
      { early: false, known: true },
      { early: true, known: true },
      { early: false, known: false },
    ])("a replay interrupts an idless start without losing its candidate (early text: $early, known: $known)", async ({ early, known }) => {
      const fixture = await proofFixture((frames, ids) => {
        if (known) frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "OLD"));
        frames.emitJson(idlessStart(ids.sessionId));
        if (early) frames.emitJson(streamText(ids.sessionId, "world"));
      });
      try {
        const { child, home, sessionId, ids } = fixture;
        child.emitJson(streamStart(sessionId, ids.messageM, ids.inputA));
        child.emitJson(streamText(sessionId, "OLD"));
        child.emitJson(streamStop(sessionId));
        if (!known) child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "OLD"));
        child.emitJson(streamText(sessionId, early ? "!" : "world!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await handledThroughMarker(child, home, sessionId);
        expect(fixture.trail()).toEqual(["start", "delta:live", "end:S"]);
        await expectLiveResult(fixture, fixture.liveTurn());
      } finally { await fixture.done(); }
    });

    test("a repeated start that adds proof to the same message drops its prefix and tail together", async () => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageM));
        frames.emitJson(streamText(ids.sessionId, "old prefix"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
      });
      try {
        const { child, home, sessionId, ids } = fixture;
        child.emitJson(streamStart(sessionId, ids.messageM, ids.inputA));
        child.emitJson(streamText(sessionId, "old tail"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(streamStart(sessionId, ids.messageB));
        child.emitJson(streamText(sessionId, "world!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await handledThroughMarker(child, home, sessionId);
        expect(fixture.trail()).toEqual(["note:held-note-1", "start", "delta:live", "end:S"]);
        await expectLiveResult(fixture, backgroundTurnFor(sessionId, ids.messageB));
      } finally { await fixture.done(); }
    });

    test.each(["uninterrupted", "deadline", "permission", "refused", "committed"])(
      "a replay owns its tail across a held stream flush (%s)", async boundary => {
        const clock = holdClock();
        let fixture: ProofFixture | undefined;
        try {
          fixture = await proofFixture((frames, ids) => {
            frames.emitJson(streamStart(ids.sessionId, ids.messageB));
            frames.emitJson(streamText(ids.sessionId, "world"));
            frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
          }, { heldStreamMs: clock.heldStreamMs, captureProcessTree: captureFixtureTree }, true);
          const { host, child, home, sessionId, ids } = fixture;
          child.emitJson(streamStart(sessionId, ids.messageM, ids.inputA));
          await (host as unknown as { nativeWork: Promise<unknown> }).nativeWork;
          if (boundary === "permission") child.emitJson(permissionFrame(ids));
          if (boundary === "deadline") {
            setSystemTime(new Date(clock.origin + clock.heldStreamMs));
            clock.armed[0]!.fire();
          }
          if (boundary === "refused" || boundary === "committed") {
            if (boundary === "committed") {
              // Both interrupted streams finish on the pipe after stop admission.
              const close = child.kill.bind(child);
              child.kill = signal => {
                setImmediate(() => {
                  child.emitJson(streamText(sessionId, "OLD"));
                  child.emitJson(streamStop(sessionId));
                  child.emitJson(streamText(sessionId, "!"));
                  child.emitJson(streamStop(sessionId));
                  child.emitJson(successFrame(sessionId, ids.success));
                  close(signal);
                });
                return true;
              };
            }
            const stop = holdRelease(host);
            setSystemTime(new Date(clock.origin + clock.heldStreamMs + 1));
            stop.decide(boundary === "committed");
            if (boundary === "committed") {
              expect(await stop.outcome).toBeNull();
              // Nothing attributed B: its text and the rest of it are dropped, and the notification held behind it is written once.
              expect(fixture.trail()).toEqual(["note:held-note-1", "status:unhosted"]);
              expect(deltaText(home, sessionId)).toBe("");
              return;
            }
            expect(await stop.outcome).toBeInstanceOf(Error);
          }
          if (boundary !== "uninterrupted") await until(() => notesOf(home, sessionId).length === 1);
          child.emitJson(streamText(sessionId, "OLD"));
          child.emitJson(streamStop(sessionId));
          child.emitJson(streamText(sessionId, "!"));
          child.emitJson(streamStop(sessionId));
          child.emitJson(successFrame(sessionId, ids.success));
          await handledThroughMarker(child, home, sessionId);
          await expectLiveResult(fixture, backgroundTurnFor(sessionId, ids.messageB));
          expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1",
            ...(boundary === "permission" ? [`attention:${ids.permission}`] : []), "delta:live", "end:S"]);
          expect(notesOf(home, sessionId).map(event => event.turnId)).toEqual([fixture.liveTurn()]);
        } finally {
          clock.restore();
          fixture?.host.setTerminationCapture(null);
          await fixture?.done();
        }
      });

    test.each(["live", "replay", "overflow", "refused overflow", "refused live", "refused replay", "committed"])(
      "a proven user echo stays behind a task notification (%s)", async outcome => {
        const fixture = await proofFixture((frames, ids) => {
          frames.emitJson(streamStart(ids.sessionId, ids.messageB));
          frames.emitJson(streamText(ids.sessionId, "world"));
        }, { captureProcessTree: captureFixtureTree }, true);
        const { host, home, sessionId, ids, child } = fixture;
        const stop = outcome.startsWith("refused") || outcome === "committed" ? holdRelease(host) : null;
        try {
          child.emitJson(noteFrame(sessionId, "held-note-1"));
          const echo = echoFrame(sessionId, ids.inputA, "fixture earlier input");
          child.emitJson(outcome.endsWith("overflow") ? { ...echo, padding: "x".repeat(HELD_BYTES) } : echo);
          child.emitJson(streamText(sessionId, "!"));
          child.emitJson(streamStop(sessionId));
          const replay = outcome.endsWith("replay");
          child.emitJson(replay ? assistantFrame(sessionId, ids.messageB, ids.inputA, "world!") : successFrame(sessionId, ids.success));
          if (stop) {
            if (outcome.endsWith("overflow")) await until(() => child.stdout.isPaused());
            await (host as unknown as { nativeWork: Promise<unknown> }).nativeWork;
            const before = reread(home, sessionId).slice(3);
            stop.decide(outcome === "committed");
            expect(before.filter(event => event.kind === "item" || event.kind === "delta")).toEqual([]);
            if (outcome === "committed") {
              expect(await stop.outcome).toBeNull();
              // The fresh result decided the stream live before the stop was committed: the whole sequence is
              // written once, in wire order, before the unhosted record.
              expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1", "delta:live", "end:S", "status:unhosted"]);
              expect(reread(home, sessionId).slice(3).flatMap(event => event.kind === "item"
                ? [(event.item as { task_id?: string; type?: string }).task_id === "held-note-1" ? "note" : (event.item as { type?: string }).type ?? "?"] : [])).toEqual(["note", "user"]);
              expect(deltaText(home, sessionId)).toBe("world!");
              return;
            }
            expect(await stop.outcome).toBeInstanceOf(Error);
          }
          await handledThroughMarker(child, home, sessionId);
          const order = reread(home, sessionId).slice(3).flatMap(event => {
            if (event.kind === "turn-started") return ["start"];
            if (event.kind === "turn-ended") return ["end"];
            if (event.kind !== "item") return [];
            const item = event.item as { task_id?: string; type?: string };
            return item.task_id === "held-note-1" ? ["note"] : item.type === "user" ? ["echo"] : [];
          });
          expect(order).toEqual(replay ? ["note", "echo"] : ["start", "note", "echo", "end"]);
          expect(echoes(home, sessionId)).toEqual([]);
          if (replay) {
            expect(deltaText(home, sessionId)).toBe("");
            expect(terminals(home, sessionId)).toHaveLength(1);
            expect(await host.health()).toMatchObject({ status: "idle" });
          } else await expectLiveResult(fixture, backgroundTurnFor(sessionId, ids.messageB));
        } finally { stop?.decide(false); host.setTerminationCapture(null); await fixture.done(); }
      });

    test.each([
      { copy: "inside the handshake", after: false },
      { copy: "after the handshake", after: true },
    ])("a copy of a replay decided before the stream began never consumes an open stream without an id ($copy)", async ({ after }) => {
      const fixture = await proofFixture((frames, ids) => {
        // The replay is decided first, with its input, and then an unrelated stream opens.
        frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "old"));
        frames.emitJson(idlessStart(ids.sessionId));
        frames.emitJson(streamText(ids.sessionId, "world"));
        if (!after) frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "old"));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (after) child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "old"));
        child.emitJson(noteFrame(sessionId, "held-note-1"));
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1", "delta:live", "end:S"]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(reread(home, sessionId).filter(event => event.kind === "delta").every(event => event.turnId === fixture.liveTurn())).toBe(true);
        expect(notesOf(home, sessionId).map(event => event.turnId)).toEqual([fixture.liveTurn()]);
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", fixture.liveTurn()]);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", ids.resultA], [fixture.liveTurn(), ids.success]]);
        expect(fixture.held()).toBeNull();
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    test("the first replay frame that names a stored input still consumes an open stream without an id", async () => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(idlessStart(ids.sessionId));
        frames.emitJson(streamText(ids.sessionId, "old"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        frames.emitJson(streamStop(ids.sessionId));
        frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "old"));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        child.emitJson(streamStart(sessionId, ids.messageB));
        child.emitJson(streamText(sessionId, "world"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(deltaText(home, sessionId)).toBe("world");
        expect(notesOf(home, sessionId).map(event => event.turnId ?? null)).toEqual([null]);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, ids.messageB)]);
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    /** A stream and its closing frame held while a stop is admitted, followed by a replay of its message and an unrelated turn. */
    const pendingStop = async (record = false) => {
      let admit: (recorded: boolean) => void = () => {};
      const root = { pid: 4195150, startIdentity: "4195150:fixture" };
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageM));
        frames.emitJson(streamText(ids.sessionId, "old"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        frames.emitJson(streamStop(ids.sessionId));
      }, { captureProcessTree: () => ({ identities: [root], unresolved: [] }) }, true, { record });
      fixture.host.setTerminationCapture(() => new Promise<boolean>(resolve => { admit = resolve; }));
      const before = reread(fixture.home, fixture.sessionId).length;
      // Both attempts share one stop; each outcome is observed without blocking the test.
      const settled: Array<Error | null> = [];
      const attempts = [fixture.host.release(), fixture.host.release()].map(attempt => attempt.then(() => { settled.push(null); }, reason => { settled.push(reason as Error); }));
      return { fixture, before, settled, attempts, decide: (recorded: boolean) => admit(recorded) };
    };

    test.each([
      { decision: "refused" as const },
      { decision: "committed" as const },
    ])("a replay that arrives while a stop is admitted waits for it, with every later frame in wire order ($decision)", async ({ decision }) => {
      const pending = await pendingStop();
      const { fixture } = pending;
      try {
        const { child, home, sessionId, ids, host } = fixture;
        child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "old"));
        child.emitJson(resultOfA(ids));
        child.emitJson(streamStart(sessionId, ids.messageB));
        child.emitJson(streamText(sessionId, "world"));
        child.emitJson(noteFrame(sessionId, "held-note-2"));
        child.emitJson(permissionFrame(ids));
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        // start, "old", note, stop, then the result of A and everything of B's turn, but not the replay frame itself.
        await until(() => fixture.held()?.frames.length === 12);
        expect(fixture.held()!.verdict).toBe("replay");
        // Nothing was written before the decision, and no release has settled.
        expect(reread(home, sessionId).slice(pending.before)).toEqual([]);
        expect(pending.settled).toEqual([]);
        pending.decide(decision === "committed");
        await Promise.all(pending.attempts);
        expect(pending.settled).toHaveLength(2);
        if (decision === "refused") {
          expect(pending.settled.every(reason => reason instanceof Error)).toBe(true);
          await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
          const liveTurn = backgroundTurnFor(sessionId, ids.messageB);
          // The replayed stream's own frames are gone; the rest is reduced once under normal ownership.
          expect(fixture.trail()).toEqual(["note:held-note-1", "start", "delta:live", "note:held-note-2", `attention:${ids.permission}`, "delta:live", "end:S"]);
          expect(startsOf(home, sessionId)).toEqual(["confirmed-input", liveTurn]);
          expect(deltaText(home, sessionId)).toBe("world!");
          expect(notesOf(home, sessionId).map(event => [(event.item as { task_id: string }).task_id, event.turnId ?? null])).toEqual([["held-note-1", null], ["held-note-2", liveTurn]]);
          expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", ids.resultA], [liveTurn, ids.success]]);
          expect(assistantItems(home, sessionId)).toEqual([]);
          expect(fixture.held()).toBeNull();
          expect(await host.health()).toMatchObject({ status: "idle" });
        } else {
          expect(pending.settled).toEqual([null, null]);
          const liveTurn = backgroundTurnFor(sessionId, ids.messageB);
          // Every frame arrived before the stop was committed. The replayed stream's own frames are gone; the
          // rest is written once, in wire order, before the unhosted record, as a refusal would have written it.
          expect(fixture.trail()).toEqual(["note:held-note-1", "start", "delta:live", "note:held-note-2", `attention:${ids.permission}`, "delta:live", "end:S", "status:unhosted"]);
          expect(startsOf(home, sessionId)).toEqual(["confirmed-input", liveTurn]);
          expect(deltaText(home, sessionId)).toBe("world!");
          expect(notesOf(home, sessionId).map(event => [(event.item as { task_id: string }).task_id, event.turnId ?? null])).toEqual([["held-note-1", null], ["held-note-2", liveTurn]]);
          expect(assistantItems(home, sessionId)).toEqual([]);
          expect(fixture.held()).toBeNull();
        }
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    /* A resumed child starts an unattributed stream during discovery and reports background work behind it.
       The host ends before anything attributes the stream: the notification was the child's output and is
       written once before the host's last status, and the stream's own text is never written. */
    test.each([
      { ending: "a committed release", status: "unhosted" },
      { ending: "the child exiting", status: "dead" },
    ])("a notification held behind an unattributed start is written once when the host ends, without the start's text ($ending)", async ({ status }) => {
      const fixture = await heldFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.live));
        frames.emitJson(streamText(ids.sessionId, "world"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-rw"));
      }, { captureProcessTree: captureFixtureTree });
      try {
        const { child, host, home, sessionId } = fixture;
        // The notification waits in the sequence the start began; nothing of it is written yet.
        const held = () => (host as unknown as { heldStream: { frames: unknown[] } | null }).heldStream;
        expect(held()?.frames).toHaveLength(3);
        expect(notesOf(home, sessionId)).toEqual([]);
        if (status === "unhosted") await host.release();
        else {
          child.emit("exit", 1, null);
          child.emit("close", 1, null);
          await until(() => reread(home, sessionId).some(event => event.kind === "session-status" && event.status === "dead"));
        }
        const after = reread(home, sessionId).slice(4).map(event =>
          event.kind === "session-status" ? `status:${event.status}`
            : event.kind === "item" ? `note:${(event.item as { task_id?: string }).task_id ?? "?"}` : event.kind);
        expect(after).toEqual(["status:idle", "note:held-note-rw", `status:${status}`]);
        expect(deltaText(home, sessionId)).toBe("");
        expect(held()).toBeNull();
      } finally { await fixture.done(); }
    });

    test("a refusal that follows a replay verdict keeps a permission pending and survives a second attempt", async () => {
      const pending = await pendingStop();
      const { fixture } = pending;
      try {
        const { child, home, sessionId, ids, host } = fixture;
        child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "old"));
        child.emitJson(streamStart(sessionId, ids.messageB));
        child.emitJson(streamText(sessionId, "world"));
        child.emitJson(permissionFrame(ids));
        await until(() => fixture.held()?.frames.length === 7);
        expect(fixture.held()!.verdict).toBe("replay");
        expect(fixture.trail()).toEqual([]);
        pending.decide(false);
        await Promise.all(pending.attempts);
        await until(() => reread(home, sessionId).some(event => event.kind === "attention"));
        expect(fixture.trail()).toEqual(["note:held-note-1", "start", "delta:live", `attention:${ids.permission}`]);
        expect((host as unknown as { attentions: Map<string, unknown> }).attentions.has(ids.permission)).toBe(true);
        // The retry after the refusal is admitted and ends the child without writing the earlier stream again.
        const events = reread(home, sessionId).length;
        host.setTerminationCapture(async () => true);
        await host.release();
        // Only the text the live turn had withheld may follow; the replayed stream adds no turn and no text.
        const later = reread(home, sessionId).slice(events);
        expect(later.filter(event => event.kind === "turn-started")).toEqual([]);
        expect(later.filter(event => event.kind === "delta" && event.turnId !== backgroundTurnFor(sessionId, ids.messageB))).toEqual([]);
        expect(deltaText(home, sessionId)).toBe("world");
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    test("a deadline that passes while a stop is admitted is applied at the refusal without another frame", async () => {
      const clock = holdClock(40);
      let admit: (recorded: boolean) => void = () => {};
      const root = { pid: 4195150, startIdentity: "4195150:fixture" };
      let fixture: ProofFixture | undefined;
      try {
        fixture = await proofFixture((frames, ids) => {
          frames.emitJson(streamStart(ids.sessionId, ids.messageB));
          frames.emitJson(streamText(ids.sessionId, "world"));
        }, { heldStreamMs: clock.heldStreamMs, captureProcessTree: () => ({ identities: [root], unresolved: [] }) }, true);
        const { host, home, sessionId } = fixture;
        expect(clock.armed.map(timer => timer.delay)).toEqual([clock.heldStreamMs]);
        host.setTerminationCapture(() => new Promise<boolean>(resolve => { admit = resolve; }));
        const refused = host.release().then(() => null, reason => reason);
        // The deadline passes and its timer fires while the stop is undecided: nothing may be written.
        setSystemTime(new Date(clock.origin + clock.heldStreamMs + 1));
        clock.armed[0]!.fire();
        await drainReducers(host);
        expect(deltaText(home, sessionId)).toBe("");
        expect(fixture.held()).not.toBeNull();
        admit(false);
        expect(await refused).toBeInstanceOf(Error);
        await drainReducers(host);
        // The expired decision is applied by the refusal itself: no second deadline was armed and no later frame arrived.
        expect(clock.armed).toHaveLength(1);
        // The projection withholds the last character of a run until the next delta; the held text is written.
        expect(deltaText(home, sessionId)).toMatch(/^worl/);
        expect(fixture.held()).toBeNull();
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, fixture.ids.messageB)]);
      } finally { clock.restore(); admit(false); fixture?.host.setTerminationCapture(null); await fixture?.done(); }
    });

    test("frames flooding in behind a replay verdict stay bounded and are written once, in order, after a refusal", async () => {
      const total = 2_000;
      const pending = await pendingStop(true);
      const { fixture } = pending;
      try {
        const { child, host, sessionId, ids, recording } = fixture;
        child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "old"));
        for (let index = 0; index < total; index++) child.emitJson(noteFrame(sessionId, `held-note-${String(index + 2).padStart(5, "0")}`));
        await driveUntil(() => intakePaused(host));
        await drainReducers(host);
        expect(intakePaused(host)).toBe(true);
        expect(fixture.held()!.verdict).toBe("replay");
        expect(fixture.held()!.frames.length).toBeLessThanOrEqual(1024 + 512);
        expect(recording.appended).toEqual([]);
        pending.decide(false);
        await Promise.all(pending.attempts);
        await recording.when(() => recordedNotes(recording).length === total + 1);
        expect(recordedNotes(recording)).toEqual(["held-note-1", ...Array.from({ length: total }, (_, index) => `held-note-${String(index + 2).padStart(5, "0")}`)]);
        expect(recordedText(recording)).toBe("");
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    test("notifications cannot postpone the deadline of a held sequence and are each written once, in order, with the live text", async () => {
      // The deadline is absolute and the clock is the test's: no scheduler delay can move an observation.
      const { heldStreamMs, armed, origin, restore } = holdClock();
      let fixture: Awaited<ReturnType<typeof proofFixture>> | undefined;
      try {
        fixture = await proofFixture((frames, ids) => {
          frames.emitJson(idlessStart(ids.sessionId));
          frames.emitJson(streamText(ids.sessionId, "world"));
        }, { heldStreamMs });
        const { child, host, home, sessionId, ids } = fixture;
        expect(armed.map(timer => timer.delay)).toEqual([heldStreamMs]);
        for (let index = 1; index <= 5; index++) {
          setSystemTime(new Date(origin + index * 1_000));
          child.emitJson(noteFrame(sessionId, `held-note-${index}`));
          await until(() => fixture!.held()?.frames.length === 2 + index);
          // Each note arrives inside the window the previous one would have restarted; nothing is written and nothing re-arms.
          expect(deltaText(home, sessionId)).toBe("");
          expect(armed).toHaveLength(1);
        }
        setSystemTime(new Date(origin + heldStreamMs));
        armed[0]!.fire();
        await until(() => notesOf(home, sessionId).length === 5);
        expect(fixture.held()).toBeNull();
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(deltaText(home, sessionId)).toBe("world");
        // The store may write the last character it withheld from the first delta after a later event.
        expect(fixture.trail().filter((entry, index) => entry !== "delta:live" || index === 1))
          .toEqual(["start", "delta:live", ...[1, 2, 3, 4, 5].map(index => `note:held-note-${index}`), "end:S"]);
        expect(notesOf(home, sessionId).every(event => event.turnId === fixture!.liveTurn())).toBe(true);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { restore(); await fixture?.done(); }
    });

    /** A stream-event line whose UTF-8 size is exactly `bytes` long, filled with a three-byte character plus ASCII. */
    const sizedDelta = (sessionId: string, bytes: number, multibyte: boolean) => {
      const base = Buffer.byteLength(JSON.stringify(streamText(sessionId, "")));
      const room = bytes - base;
      const text = multibyte ? "€".repeat(Math.floor(room / 3)) + "a".repeat(room % 3) : "a".repeat(room);
      const frame = streamText(sessionId, text);
      expect(Buffer.byteLength(JSON.stringify(frame))).toBe(bytes);
      return frame;
    };
    const HELD_BYTES = 256 * 1024;

    test.each([
      { characters: "ASCII", multibyte: false, over: 0 },
      { characters: "three-byte", multibyte: true, over: 0 },
      { characters: "ASCII", multibyte: false, over: 1 },
      { characters: "three-byte", multibyte: true, over: 1 },
    ])("a held sequence is bounded by UTF-8 bytes: $over byte(s) past the bound ($characters)", async ({ multibyte, over }) => {
      const startBytes = Buffer.byteLength(JSON.stringify(idlessStart(crypto.randomUUID())));
      const size = HELD_BYTES - startBytes + over;
      const text = (sizedDelta(crypto.randomUUID(), size, multibyte).event.delta as { text: string }).text;
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(idlessStart(ids.sessionId));
        frames.emitJson(sizedDelta(ids.sessionId, size, multibyte));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (over === 0) {
          // Exactly the bound: still held whole, nothing written.
          expect(fixture.held()!.bytes).toBe(HELD_BYTES);
          expect(deltaText(home, sessionId)).toBe("");
        } else {
          // One byte past it: the stream is live and in order without another frame.
          expect(fixture.held()).toBeNull();
          expect(deltaText(home, sessionId)).toBe(text);
        }
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(deltaText(home, sessionId)).toBe(text);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", fixture.liveTurn()]);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    test.each([
      { characters: "ASCII", multibyte: false, over: 0 },
      { characters: "three-byte", multibyte: true, over: 0 },
      { characters: "ASCII", multibyte: false, over: 1 },
      { characters: "three-byte", multibyte: true, over: 1 },
    ])("an opening frame is held up to the bound and never past it: $over byte(s) past ($characters)", async ({ multibyte, over }) => {
      const opening = (id: string) => {
        const make = (padding: string) => ({ type: "stream_event", session_id: id, event: { type: "message_start", message: { role: "assistant", pad: padding } } });
        const room = HELD_BYTES + over - Buffer.byteLength(JSON.stringify(make("")));
        return make(multibyte ? "€".repeat(Math.floor(room / 3)) + "a".repeat(room % 3) : "a".repeat(room));
      };
      expect(Buffer.byteLength(JSON.stringify(opening(crypto.randomUUID())))).toBe(HELD_BYTES + over);
      const fixture = await proofFixture((frames, ids) => { frames.emitJson(opening(ids.sessionId)); });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (over === 0) expect(fixture.held()!.bytes).toBe(HELD_BYTES);
        else expect(fixture.held()).toBeNull();
        child.emitJson(streamText(sessionId, "world"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(deltaText(home, sessionId)).toBe("world");
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", fixture.liveTurn()]);
        expect(fixture.held()).toBeNull();
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    test.each([
      { characters: "ASCII", multibyte: false },
      { characters: "three-byte", multibyte: true },
    ])("a large frame arriving while a stop is admitted waits unread and is written live after a refusal ($characters)", async ({ multibyte }) => {
      const pending = await pendingStop();
      const { fixture } = pending;
      try {
        const { child, home, sessionId, ids } = fixture;
        const heldFrames = fixture.held()!.frames.length;
        const big = sizedDelta(sessionId, 270_000, multibyte);
        child.emitJson(big);
        // Barrier: the intake has paused with the frame unread, and every frame it accepted before is reduced.
        await driveUntil(() => intakePaused(fixture.host));
        await drainReducers(fixture.host);
        // One frame the sequence cannot take stays in the pipe; the same bytes cannot slip in as a short string.
        expect(fixture.held()!.frames).toHaveLength(heldFrames);
        expect(reread(home, sessionId).slice(pending.before)).toEqual([]);
        pending.decide(false);
        await Promise.all(pending.attempts);
        await until(() => deltaText(home, sessionId).length > 0);
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(deltaText(home, sessionId)).toBe(`old${(big.event.delta as { text: string }).text}`);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, ids.messageM)]);
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    /* A decision about an input outlives the copy that made it: a later copy that
       adds a message id to that input, or an input to that id, is the same copy. */
    const idlessAssistantOf = (ids: ProofIds, text = "old") =>
      ({ type: "assistant", session_id: ids.sessionId, user_message_uuid: ids.inputA, message: { role: "assistant", content: [{ type: "text", text }] } });
    test.each([
      { copy: "inside the handshake", after: false },
      { copy: "after the handshake", after: true },
    ])("a known replay that adds a message id to its input never consumes a stream held without one ($copy)", async ({ after }) => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(idlessAssistantOf(ids));
        frames.emitJson(idlessStart(ids.sessionId));
        frames.emitJson(streamText(ids.sessionId, "world"));
        if (!after) frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "old"));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (after) child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "old"));
        child.emitJson(noteFrame(sessionId, "held-note-1"));
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1", "delta:live", "end:S"]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", fixture.liveTurn()]);
        expect(notesOf(home, sessionId).map(event => event.turnId)).toEqual([fixture.liveTurn()]);
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", ids.resultA], [fixture.liveTurn(), ids.success]]);
        expect(fixture.held()).toBeNull();
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    test("the first replay frame that names a stored input without a message id still consumes the open stream", async () => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(idlessStart(ids.sessionId));
        frames.emitJson(streamText(ids.sessionId, "old"));
        frames.emitJson(streamStop(ids.sessionId));
        frames.emitJson(idlessAssistantOf(ids));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        child.emitJson(streamStart(sessionId, ids.messageB));
        child.emitJson(streamText(sessionId, "world"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(deltaText(home, sessionId)).toBe("world");
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, ids.messageB)]);
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    /* An interrupting replay names its input on its start. The same replay's closing
       assistant frame may omit its message id, and that close is still the replay's. */
    const interruption = (frames: FakeClaude, ids: ProofIds) => {
      frames.emitJson(streamStart(ids.sessionId, ids.messageM, ids.inputA));
      frames.emitJson(streamText(ids.sessionId, "OLD"));
      frames.emitJson(streamStop(ids.sessionId));
    };

    test.each([
      { replay: "inside the handshake", after: false },
      { replay: "after the handshake", after: true },
    ])("a historical close without a message id never ends a different named live stream ($replay)", async ({ after }) => {
      const replay = (frames: FakeClaude, ids: ProofIds) => {
        interruption(frames, ids);
        frames.emitJson(idlessAssistantOf(ids, "OLD"));
        frames.emitJson(resultOfA(ids));
      };
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        if (!after) replay(frames, ids);
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (after) replay(child, ids);
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1", "delta:live", "end:S"]);
        expect(notesOf(home, sessionId).map(event => event.turnId)).toEqual([fixture.liveTurn()]);
        await expectLiveResult(fixture, backgroundTurnFor(sessionId, ids.messageB));
        expect(fixture.held()).toBeNull();
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    test.each([
      { history: "open" as const, note: false, after: false },
      { history: "open" as const, note: true, after: false },
      { history: "open" as const, note: false, after: true },
      { history: "newer" as const, note: false, after: false },
      { history: "newer" as const, note: true, after: true },
    ])("a proven historical result never clears a live start held without an id ($history history, notification: $note, replay after adoption: $after)", async ({ history, note, after }) => {
      const replay = (frames: FakeClaude, ids: ProofIds) => {
        if (note) frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        frames.emitJson(streamStart(ids.sessionId, ids.messageM, ids.inputA));
        frames.emitJson(streamText(ids.sessionId, "OLD"));
        frames.emitJson(streamStop(ids.sessionId));
        frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "OLD"));
        frames.emitJson(resultOfA(ids));
      };
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(idlessStart(ids.sessionId));
        if (!after) replay(frames, ids);
      }, {}, native, { history });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (after) replay(child, ids);
        child.emitJson(streamText(sessionId, "world!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        const liveTurn = reread(home, sessionId).find(event => event.kind === "delta")!.turnId;
        expect(liveTurn).not.toBe("unknown");
        expect(deltaText(home, sessionId)).toBe("world!");
        expect([...new Set(reread(home, sessionId).filter(event => event.kind === "delta").map(event => event.turnId))]).toEqual([liveTurn]);
        // One live start, whose whole text and result end it; the proven turn is projected once.
        const starts = reread(home, sessionId).filter(event => event.kind === "turn-started" && event.turnId !== "confirmed-input" && event.turnId !== "newer-turn");
        expect(starts.map(event => (event as { turnId: string }).turnId)).toEqual([liveTurn]);
        const ended = terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid]);
        expect(ended.filter(([, uuid]) => uuid === ids.success)).toEqual([[liveTurn, ids.success]]);
        expect(ended.filter(([, uuid]) => uuid === ids.resultA)).toHaveLength(1);
        if (note) expect(notesOf(home, sessionId)).toHaveLength(1);
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    /* A committed stop writes the held sequence as its pinned verdict decided, and that verdict does not
       change whose stream a queued frame belongs to: the replay that interrupted B is not B. */
    test.each([
      { order: "the permission first", permissionFirst: true, decision: "committed" as const, unfinished: false },
      { order: "the replay first", permissionFirst: false, decision: "committed" as const, unfinished: false },
      { order: "the permission first, the replay unfinished", permissionFirst: true, decision: "committed" as const, unfinished: true },
      { order: "the replay first, the replay unfinished", permissionFirst: false, decision: "committed" as const, unfinished: true },
      { order: "the permission first", permissionFirst: true, decision: "refused" as const, unfinished: false },
      { order: "the replay first", permissionFirst: false, decision: "refused" as const, unfinished: false },
      { order: "the permission first, the replay unfinished", permissionFirst: true, decision: "refused" as const, unfinished: true },
    ])("a proven replay queued behind a stop leaves the held stream's own tail intact ($decision, $order)", async ({ permissionFirst, decision, unfinished }) => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
      }, { captureProcessTree: captureFixtureTree }, true);
      const { host, child, home, sessionId, ids } = fixture;
      const stop = holdRelease(host);
      try {
        if (decision === "committed") {
          // The interrupted stream finishes on the pipe after stop admission, before the child closes.
          const close = child.kill.bind(child);
          child.kill = signal => {
            setImmediate(() => {
              if (unfinished) {
                child.emitJson(streamText(sessionId, "OLD again"));
                child.emitJson(streamStop(sessionId));
              }
              child.emitJson(streamText(sessionId, "!"));
              child.emitJson(streamStop(sessionId));
              child.emitJson(successFrame(sessionId, ids.success));
              close(signal);
            });
            return true;
          };
        }
        const replay = () => {
          child.emitJson(streamStart(sessionId, ids.messageM, ids.inputA));
          child.emitJson(streamText(sessionId, "OLD"));
          if (!unfinished) child.emitJson(streamStop(sessionId));
        };
        if (permissionFirst) child.emitJson(permissionFrame(ids));
        replay();
        if (!permissionFirst) child.emitJson(permissionFrame(ids));
        await (host as unknown as { nativeWork: Promise<unknown> }).nativeWork;
        await until(() => fixture.held()!.frames.length >= 4);
        const before = reread(home, sessionId).length;
        stop.decide(decision === "committed");
        if (decision === "committed") {
          expect(await stop.outcome).toBeNull();
          // The permission decided B live before the stop was committed, so B is written whole, the replay
          // adds nothing, and the rest of B the child writes while it is stopped stays B's.
          expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1", `attention:${ids.permission}`, "delta:live", "end:S", "status:unhosted"]);
          expect(reread(home, sessionId).slice(before).filter(event => event.kind === "turn-started").map(event => event.turnId)).toEqual([backgroundTurnFor(sessionId, ids.messageB)]);
          expect(deltaText(home, sessionId)).toBe("world!");
          return;
        }
        expect(await stop.outcome).toBeInstanceOf(Error);
        if (unfinished) {
          child.emitJson(streamText(sessionId, "OLD again"));
          child.emitJson(streamStop(sessionId));
        }
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1", `attention:${ids.permission}`, "delta:live", "end:S"]);
        await expectLiveResult(fixture, backgroundTurnFor(sessionId, ids.messageB));
      } finally { stop.decide(false); host.setTerminationCapture(null); await fixture.done(); }
    });

    const wireOf = (frames: unknown[]) => `${frames.map(frame => JSON.stringify(frame)).join("\n")}\n`;

    test.each([
      { decision: "committed" as const, chunked: false },
      { decision: "committed" as const, chunked: true },
      { decision: "refused" as const, chunked: false },
      { decision: "refused" as const, chunked: true },
    ])("a stop admitted right after frames were accepted writes them in order without the replay, committed or refused ($decision, single chunk: $chunked)", async ({ decision, chunked }) => {
      const pending = await pendingStop();
      const { fixture } = pending;
      try {
        const { child, home, sessionId, ids, host } = fixture;
        const frames = [
          assistantFrame(sessionId, ids.messageM, ids.inputA, "old"), resultOfA(ids),
          streamStart(sessionId, ids.messageB), streamText(sessionId, "worl"), noteFrame(sessionId, "held-note-2"), permissionFrame(ids),
          streamText(sessionId, "d!"), streamStop(sessionId), successFrame(sessionId, ids.success),
        ];
        // The decision follows the last frame at once: the reducers of the native writer have not run yet.
        if (chunked) child.stdout.write(wireOf(frames)); else for (const frame of frames) child.emitJson(frame);
        pending.decide(decision === "committed");
        await Promise.all(pending.attempts);
        if (decision === "committed") {
          expect(pending.settled).toEqual([null, null]);
          // The reducers of the accepted frames run first, so each lands in the sequence before it is written.
          expect(fixture.trail()).toEqual(["note:held-note-1", "start", "delta:live", "note:held-note-2", `attention:${ids.permission}`, "delta:live", "end:S", "status:unhosted"]);
          expect(deltaText(home, sessionId)).toBe("world!");
          expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, ids.messageB)]);
        } else {
          expect(pending.settled.every(reason => reason instanceof Error)).toBe(true);
          await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
          const liveTurn = backgroundTurnFor(sessionId, ids.messageB);
          expect(fixture.trail()).toEqual(["note:held-note-1", "start", "delta:live", "note:held-note-2", `attention:${ids.permission}`, "delta:live", "end:S"]);
          expect(deltaText(home, sessionId)).toBe("world!");
          expect(startsOf(home, sessionId)).toEqual(["confirmed-input", liveTurn]);
          expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", ids.resultA], [liveTurn, ids.success]]);
          expect(await host.health()).toMatchObject({ status: "idle" });
        }
        expect(fixture.held()).toBeNull();
        const port = host as unknown as { unreducedFrames: number; unreducedBytes: number };
        expect([port.unreducedFrames, port.unreducedBytes]).toEqual([0, 0]);
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    test.each([
      { shape: "after the earlier frames were reduced", drained: true },
      { shape: "in one burst", drained: false },
    ])("a held sequence never passes its byte bound while a stop is admitted, frames waiting for their reducers included ($shape)", async ({ drained }) => {
      const pending = await pendingStop();
      const { fixture } = pending;
      try {
        const { child, home, sessionId, ids, host } = fixture;
        const port = host as unknown as { holdFrame: (held: { bytes: number }, line: string, owned: boolean) => void };
        const holdFrame = port.holdFrame.bind(host);
        let largest = 0;
        const observe = spyOn(port, "holdFrame").mockImplementation((held, line, owned) => { holdFrame(held, line, owned); largest = Math.max(largest, held.bytes); });
        const big = (letter: string, size: number) => streamText(sessionId, letter.repeat(size));
        const first = ["a", "b", "c", "d"].map(letter => big(letter, 61_000));
        child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "old"));
        child.emitJson(streamStart(sessionId, ids.messageB));
        if (drained) {
          for (const frame of first) child.emitJson(frame);
          await until(() => fixture.held()?.frames.length === 4 + 1 + first.length);
          expect(fixture.held()!.bytes).toBeLessThanOrEqual(HELD_BYTES);
        }
        const rest = drained ? [big("e", 12_000), big("f", 12_000)] : ["a", "b", "c", "d", "e", "f"].map(letter => big(letter, 61_000));
        // Stop and result follow in the very chunk that overflows; they wait unread with the rest.
        child.stdout.write(wireOf([...rest, streamStop(sessionId), successFrame(sessionId, ids.success)]));
        await until(() => child.stdout.isPaused());
        await until(() => (host as unknown as { unreducedFrames: number }).unreducedFrames === 0);
        expect(largest).toBeLessThanOrEqual(HELD_BYTES);
        expect(fixture.held()!.bytes).toBeLessThanOrEqual(HELD_BYTES);
        expect(reread(home, sessionId).slice(pending.before)).toEqual([]);
        pending.decide(false);
        await Promise.all(pending.attempts);
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        const sent = [...(drained ? first : []), ...rest].map(frame => (frame.event.delta as { text: string }).text).join("");
        expect(deltaText(home, sessionId)).toBe(sent);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, ids.messageB)]);
        expect(terminals(home, sessionId).map(event => event.claudeResultUuid)).toEqual([ids.resultA, ids.success]);
        expect(largest).toBeLessThanOrEqual(HELD_BYTES);
        observe.mockRestore();
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    /* A replay of a different message is one that names an input a stored proof already settled, whichever
       message it carries. It belongs to history, so it never becomes the stream held under another id. */
    test.each([
      { copy: "inside the handshake", after: false, shape: "assistant frame" },
      { copy: "after the handshake", after: true, shape: "assistant frame" },
      { copy: "inside the handshake", after: false, shape: "stream" },
      { copy: "after the handshake", after: true, shape: "stream" },
    ])("a stored input's replay under another message id never takes over a stream held with its own id ($copy, $shape)", async ({ after, shape }) => {
      const fresh = crypto.randomUUID();
      const replay = (frames: FakeClaude, ids: ProofIds) => {
        if (shape === "stream") {
          frames.emitJson(streamStart(ids.sessionId, ids.messageM, ids.inputA));
          frames.emitJson(streamText(ids.sessionId, "old"));
          frames.emitJson(streamStop(ids.sessionId));
        }
        frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "old"));
        frames.emitJson(resultOfA(ids));
      };
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        if (!after) replay(frames, ids);
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        if (after) replay(child, ids);
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson({ ...successFrame(sessionId, ids.success), user_message_uuid: fresh });
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(fixture.trail()).toEqual(["start", "delta:live", "note:held-note-1", "delta:live", "end:S"]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, ids.messageB)]);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid]))
          .toEqual([["confirmed-input", ids.resultA], [backgroundTurnFor(sessionId, ids.messageB), ids.success]]);
        expect(fixture.held()).toBeNull();
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    /* The child writes the rest of a stream while it is being stopped. A stream that began behind a replay
       verdict is written when the stop is committed, so what follows it on the pipe goes on in the same turn. */
    test("the rest of a stream that began behind a replay verdict follows it through the pipe drain and the reap after a committed stop", async () => {
      const pending = await pendingStop();
      const { fixture } = pending;
      try {
        const { child, home, sessionId, ids } = fixture;
        child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "old"));
        child.emitJson(resultOfA(ids));
        child.emitJson(streamStart(sessionId, ids.messageB));
        child.emitJson(streamText(sessionId, "world"));
        child.emitJson(noteFrame(sessionId, "held-note-2"));
        child.emitJson(permissionFrame(ids));
        await until(() => fixture.held()?.frames.length === 9);
        expect(reread(home, sessionId).slice(pending.before)).toEqual([]);
        // The child answers the signal with the end of that stream, and only then closes.
        const close = child.kill.bind(child);
        child.kill = (signal: NodeJS.Signals = "SIGTERM") => {
          setImmediate(() => {
            child.emitJson(streamText(sessionId, "!"));
            child.emitJson(streamStop(sessionId));
            child.emitJson(successFrame(sessionId, ids.success));
            setTimeout(() => close(signal), 20);
          });
          return true;
        };
        pending.decide(true);
        await Promise.all(pending.attempts);
        expect(pending.settled).toEqual([null, null]);
        expect(fixture.trail()).toEqual(["note:held-note-1", "start", "delta:live", "note:held-note-2", `attention:${ids.permission}`, "delta:live", "end:S", "status:unhosted"]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input", backgroundTurnFor(sessionId, ids.messageB)]);
        expect(fixture.held()).toBeNull();
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    /* Frames the host already took off the pipe are accounted against the hold before they are queued, so a
       stop that starts while they wait for their reducers cannot make the sequence outgrow its bound. */
    // A resumed CLI without a native writer reduces each frame as it is read, so no accepted frame waits for a reducer.
    (native ? test : test.skip).each([
      { decision: "committed" as const },
      { decision: "refused" as const },
    ])("a stop that starts after a chunk was accepted and before its reducers ran keeps the hold within its bound ($decision)", async ({ decision }) => {
      let admit: (recorded: boolean) => void = () => {};
      const attempts: Promise<void>[] = [];
      const settled: Array<Error | null> = [];
      const root = { pid: 4195150, startIdentity: "4195150:fixture" };
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
      }, { captureProcessTree: () => ({ identities: [root], unresolved: [] }) }, true);
      try {
        const { child, host, home, sessionId, ids } = fixture;
        const port = host as unknown as { holdFrame: (held: { bytes: number }, line: string, owned: boolean) => void; unreducedFrames: number; unreducedBytes: number };
        const holdFrame = port.holdFrame.bind(host);
        let largest = 0;
        const observe = spyOn(port, "holdFrame").mockImplementation((held, line, owned) => { holdFrame(held, line, owned); largest = Math.max(largest, held.bytes); });
        host.setTerminationCapture(() => new Promise<boolean>(resolve => { admit = resolve; }));
        // The listener runs right after the broker took the chunk and before any reducer.
        child.stdout.once("data", () => { attempts.push(host.release().then(() => { settled.push(null); }, reason => { settled.push(reason as Error); })); });
        const deltas = ["a", "b", "c", "d", "e", "f"].map(letter => streamText(sessionId, letter.repeat(61_000)));
        child.stdout.write(wireOf([...deltas, noteFrame(sessionId, "held-note-1"), streamStop(sessionId), { ...successFrame(sessionId, ids.success), user_message_uuid: crypto.randomUUID() }]));
        await until(() => attempts.length === 1);
        await until(() => port.unreducedFrames === 0);
        expect(largest).toBeLessThanOrEqual(HELD_BYTES);
        expect(fixture.held()!.bytes).toBeLessThanOrEqual(HELD_BYTES);
        expect(deltaText(home, sessionId)).toBe("");
        admit(decision === "committed");
        await Promise.all(attempts);
        if (decision === "committed") {
          expect(settled).toEqual([null]);
          expect(fixture.trail()).toEqual(["status:unhosted"]);
          expect(deltaText(home, sessionId)).toBe("");
        } else {
          expect(settled[0]).toBeInstanceOf(Error);
          await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
          expect(deltaText(home, sessionId)).toBe(`world${deltas.map(frame => (frame.event.delta as { text: string }).text).join("")}`);
          expect(notesOf(home, sessionId)).toHaveLength(1);
          expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === ids.success)).toHaveLength(1);
          expect(await host.health()).toMatchObject({ status: "idle" });
        }
        expect(largest).toBeLessThanOrEqual(HELD_BYTES);
        expect(fixture.held()).toBeNull();
        observe.mockRestore();
      } finally { admit(false); await Promise.all(attempts); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    /* The head frame of an unpinned sequence always passes, because one that overflows the sequence settles it
       live. When the stop starts after such a frame was accepted, it cannot be held, and it cannot be written. */
    (native ? test : test.skip).each([
      { decision: "committed" as const },
      { decision: "refused" as const },
    ])("a lone frame that overflows the hold waits unread when the stop starts before its reducer ran ($decision)", async ({ decision }) => {
      let admit: (recorded: boolean) => void = () => {};
      const attempts: Promise<void>[] = [];
      const settled: Array<Error | null> = [];
      const root = { pid: 4195150, startIdentity: "4195150:fixture" };
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
      }, { captureProcessTree: () => ({ identities: [root], unresolved: [] }) }, true);
      try {
        const { child, host, home, sessionId, ids } = fixture;
        const port = host as unknown as { unreducedFrames: number };
        const first = streamText(sessionId, "a".repeat(100_000));
        child.emitJson(first);
        await until(() => fixture.held()!.bytes > 100_000);
        host.setTerminationCapture(() => new Promise<boolean>(resolve => { admit = resolve; }));
        child.stdout.once("data", () => { attempts.push(host.release().then(() => { settled.push(null); }, reason => { settled.push(reason as Error); })); });
        const big = streamText(sessionId, "b".repeat(200_000));
        child.stdout.write(wireOf([big, streamStop(sessionId), successFrame(sessionId, ids.success)]));
        await until(() => attempts.length === 1);
        await until(() => port.unreducedFrames === 0);
        await driveUntil(() => intakePaused(host));
        await drainReducers(host);
        expect(fixture.held()!.bytes).toBeLessThanOrEqual(HELD_BYTES);
        expect(fixture.held()!.frames).toHaveLength(3);
        expect(deltaText(home, sessionId)).toBe("");
        admit(decision === "committed");
        await Promise.all(attempts);
        if (decision === "committed") {
          expect(settled).toEqual([null]);
          expect(fixture.trail()).toEqual(["status:unhosted"]);
          expect(deltaText(home, sessionId)).toBe("");
        } else {
          expect(settled[0]).toBeInstanceOf(Error);
          await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
          expect(deltaText(home, sessionId)).toBe(`world${(first.event.delta as { text: string }).text}${(big.event.delta as { text: string }).text}`);
          expect(terminals(home, sessionId).filter(event => event.claudeResultUuid === ids.success)).toHaveLength(1);
          expect(await host.health()).toMatchObject({ status: "idle" });
        }
        expect(fixture.held()).toBeNull();
      } finally { admit(false); await Promise.all(attempts); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    /* Counterexample to dropping a discarded stream's tail: a stream that had finished leaves nothing to drop,
       so work that owes nothing to the discarded stream is still written once, before the host is released. */
    test("a committed stop drops no frame of a stream that had already finished", async () => {
      const pending = await pendingStop();
      const { fixture } = pending;
      try {
        const { child, home, sessionId } = fixture;
        const close = child.kill.bind(child);
        child.kill = (signal: NodeJS.Signals = "SIGTERM") => {
          setImmediate(() => { child.emitJson(noteFrame(sessionId, "held-note-9")); setTimeout(() => close(signal), 20); });
          return true;
        };
        pending.decide(true);
        await Promise.all(pending.attempts);
        expect(pending.settled).toEqual([null, null]);
        // The notification held behind the stream is written when the stop is committed, before the one the child writes after it.
        expect(fixture.trail()).toEqual(["note:held-note-1", "note:held-note-9", "status:unhosted"]);
        expect(deltaText(home, sessionId)).toBe("");
      } finally { pending.decide(false); fixture.host.setTerminationCapture(null); await fixture.done(); }
    });

    /* Ownership of the active stream, a replay suppressed on the wire and the chronological output queued behind
       a held start are three separate states. Each case below moves them apart and checks every one. */
    test("an assistant frame that names the held message and a stored input closes it as a replay although that input's replay was decided earlier", async () => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "old"));
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        frames.emitJson(echoFrame(ids.sessionId, ids.inputA, "fixture earlier input"));
        frames.emitJson(streamStop(ids.sessionId));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        child.emitJson(assistantFrame(sessionId, ids.messageB, ids.inputA, "world"));
        child.emitJson(resultOfA(ids));
        await handledThroughMarker(child, home, sessionId);
        expect(chronicle(fixture)).toEqual(["note:held-note-1", "echo"]);
        expect(deltaText(home, sessionId)).toBe("");
        expect(startsOf(home, sessionId)).toEqual(["confirmed-input"]);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", ids.resultA]]);
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect(fixture.held()).toBeNull();
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { await fixture.done(); }
    });

    test.each([
      { copy: "a different message id", other: true },
      { copy: "no message id", other: false },
    ])("a copy of a decided replay that names another message or none does not close the held stream ($copy)", async ({ other }) => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "old"));
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
      });
      try {
        const { child, home, sessionId, ids } = fixture;
        child.emitJson(other ? assistantFrame(sessionId, fixtureUuid(31), ids.inputA, "old") : idlessAssistantOf(ids));
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(chronicle(fixture)).toEqual(["start", "delta:live", "end:S"]);
        expect(deltaText(home, sessionId)).toBe("world!");
      } finally { await fixture.done(); }
    });

    test.each(["permission", "deadline"])("a stream the permission or deadline already wrote live still treats proven history that interrupts it as history (%s)", async flush => {
      const clock = holdClock();
      let fixture: ProofFixture | undefined;
      try {
        fixture = await proofFixture((frames, ids) => {
          frames.emitJson(streamStart(ids.sessionId, ids.messageB));
          frames.emitJson(streamText(ids.sessionId, "world"));
          frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
          frames.emitJson(echoFrame(ids.sessionId, ids.inputA, "fixture earlier input"));
        }, { heldStreamMs: clock.heldStreamMs });
        const { child, host, home, sessionId, ids } = fixture;
        if (flush === "permission") child.emitJson(permissionFrame(ids));
        else {
          setSystemTime(new Date(clock.origin + clock.heldStreamMs));
          clock.armed[0]!.fire();
        }
        await drainReducers(host);
        expect(fixture.held()).toBeNull();
        child.emitJson(streamStart(sessionId, ids.messageM, ids.inputA));
        child.emitJson(streamText(sessionId, "HISTORY"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "HISTORY"));
        child.emitJson(resultOfA(ids));
        child.emitJson(streamText(sessionId, "!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson({ ...successFrame(sessionId, ids.success), user_message_uuid: fixtureUuid(32) });
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(chronicle(fixture)).toEqual(["start", "delta:live", "note:held-note-1", "echo",
          ...(flush === "permission" ? [`attention:${ids.permission}`] : []), "delta:live",
          "end:S", ...(flush === "permission" ? [`resolved:${ids.permission}`] : [])]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(assistantItems(home, sessionId)).toEqual([]);
        expect((host as unknown as { attentions: Map<string, unknown> }).attentions.size).toBe(0);
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", ids.resultA], [fixture.liveTurn(), ids.success]]);
        expect(await host.health()).toMatchObject({ status: "idle" });
      } finally { clock.restore(); await fixture?.done(); }
    });

    test("a proven result that interrupts a held start keeps its fence and its bound until the stream is attributed", async () => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(idlessStart(ids.sessionId));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        frames.emitJson(echoFrame(ids.sessionId, ids.inputA, "fixture earlier input"));
        frames.emitJson(streamStart(ids.sessionId, ids.messageM, ids.inputA));
        frames.emitJson(streamText(ids.sessionId, "OLD"));
        frames.emitJson(streamStop(ids.sessionId));
        frames.emitJson(assistantFrame(ids.sessionId, ids.messageM, ids.inputA, "OLD"));
        frames.emitJson(resultOfA(ids));
      });
      try {
        const { child, host, home, sessionId, ids } = fixture;
        const deadline = fixture.held()!.deadline;
        await expect(host.compact({ operationId: "proof-compact-1", threadId: sessionId })).rejects.toThrow();
        expect(userWrites(child)).toEqual([]);
        expect(fixture.held()).not.toBeNull();
        expect(fixture.held()!.deadline).toBe(deadline);
        child.emitJson(streamText(sessionId, "world!"));
        child.emitJson(streamStop(sessionId));
        child.emitJson(successFrame(sessionId, ids.success));
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(chronicle(fixture)).toEqual(["note:held-note-1", "echo", "start", "delta:live", "end:S"]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(userWrites(child)).toEqual([]);
        const compaction = host.compact({ operationId: "proof-compact-2", threadId: sessionId });
        await until(() => userWrites(child).length === 1);
        child.emitJson({ type: "system", subtype: "compact_boundary", session_id: sessionId, uuid: "proof-boundary" });
        expect(await compaction).toEqual({ compactionId: "proof-boundary" });
        expect(terminals(home, sessionId).map(event => event.claudeResultUuid)).toEqual([ids.resultA, ids.success]);
      } finally { await fixture.done(); }
    });

    test.each(["committed", "refused"])("a proven result that arrives while a stop is admitted leaves the discarded stream's tail with its stream (%s)", async decision => {
      const fixture = await proofFixture((frames, ids) => {
        frames.emitJson(streamStart(ids.sessionId, ids.messageB));
        frames.emitJson(streamText(ids.sessionId, "world"));
        frames.emitJson(noteFrame(ids.sessionId, "held-note-1"));
        frames.emitJson(echoFrame(ids.sessionId, ids.inputA, "fixture earlier input"));
      }, { captureProcessTree: captureFixtureTree }, true);
      const { child, host, home, sessionId, ids } = fixture;
      const stop = holdRelease(host);
      try {
        const history = () => {
          child.emitJson(streamText(sessionId, "OLD"));
          child.emitJson(streamStop(sessionId));
          child.emitJson(assistantFrame(sessionId, ids.messageM, ids.inputA, "OLD"));
          child.emitJson(resultOfA(ids));
          child.emitJson(streamText(sessionId, "!"));
          child.emitJson(streamStop(sessionId));
          child.emitJson(successFrame(sessionId, ids.success));
        };
        child.emitJson(streamStart(sessionId, ids.messageM, ids.inputA));
        await drainReducers(host);
        if (decision === "committed") {
          const close = child.kill.bind(child);
          child.kill = signal => { setImmediate(() => { history(); setImmediate(() => close(signal)); }); return true; };
          stop.decide(true);
          expect(await stop.outcome).toBeNull();
          // Nothing attributed B: its text and its tail are dropped, and the frames held behind it are written once.
          expect(chronicle(fixture)).toEqual(["note:held-note-1", "echo", "status:unhosted"]);
          expect(deltaText(home, sessionId)).toBe("");
          return;
        }
        history();
        await drainReducers(host);
        expect(chronicle(fixture)).toEqual([]);
        stop.decide(false);
        expect(await stop.outcome).toBeInstanceOf(Error);
        await until(() => terminals(home, sessionId).some(event => event.claudeResultUuid === ids.success));
        expect(chronicle(fixture)).toEqual(["start", "delta:live", "note:held-note-1", "echo", "delta:live", "end:S"]);
        expect(deltaText(home, sessionId)).toBe("world!");
        expect(terminals(home, sessionId).map(event => [event.turnId, event.claudeResultUuid])).toEqual([["confirmed-input", ids.resultA], [fixture.liveTurn(), ids.success]]);
      } finally { stop.decide(false); host.setTerminationCapture(null); await fixture.done(); }
    });
  });

  /** All delta text and sequences `host.attach(after)` yields up to the ledger's tail. */
  async function attachedText(host: ClaudeStreamBrokerHost, after: number, last: number, stream = host.attach(after)) {
    const attached = stream[Symbol.asyncIterator]();
    const sequences: number[] = [];
    let text = "";
    try {
      for (let seq = after; seq < last;) {
        const next = (await attached.next()).value as RuntimeEvent;
        sequences.push(next.seq);
        seq = next.seq;
        if (next.kind === "delta") text += next.text;
      }
    } finally { await attached.return?.(); }
    return { sequences, text };
  }

  test.each([
    { first: "world", next: "!", evict: false },
    { first: "world", next: "!", evict: true },
    { first: "hello [abc", next: "] end", evict: false },
    { first: "hello [abc", next: "] end", evict: true },
  ])("a live delta completes startup text for every reader %j", async ({ first, next, evict }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-text-continuation-"));
    const sessionId = fixtureUuid(6);
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const previousLimit = process.env.LLV_HOST_EVENT_WINDOW_BYTES;
    process.env.LLV_HOST_EVENT_WINDOW_BYTES = "1024";
    let host: ClaudeStreamBrokerHost | undefined;
    const delta = (text: string) => ({ type: "stream_event", session_id: sessionId,
      event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "message_start", message: { id: fixtureUuid(7), role: "assistant" } } });
        frames.emitJson(delta(first));
      });
      host = await adopting;
      const early = host.attach(1);
      if (evict) {
        for (let i = 0; i < 16; i++) child.emitJson({ type: "system", subtype: "task_notification", task_id: String(i), session_id: sessionId });
        await until(() => reread(home, sessionId).filter(event => event.kind === "item").length === 16);
      }
      const live = host.attach(1);
      child.emitJson(delta(next));
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: fixtureUuid(8) });
      await until(() => terminals(home, sessionId).length === 1);
      const stored = reread(home, sessionId);
      const last = stored.at(-1)!.seq;
      const expected = { text: first + next, sequences: stored.slice(1).map(event => event.seq) };
      expect(stored.filter(event => event.kind === "delta").map(event => event.text).join("")).toBe(expected.text);
      for (const stream of [early, live, host.attach(1)]) expect(await attachedText(host, 1, last, stream)).toEqual(expected);
      await host.release();
      host = await (await adoptWithEarlyFrames(home, sessionId, events, last, () => {})).adopting;
      expect(await attachedText(host, 1, last)).toEqual(expected);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      if (previousLimit === undefined) delete process.env.LLV_HOST_EVENT_WINDOW_BYTES;
      else process.env.LLV_HOST_EVENT_WINDOW_BYTES = previousLimit;
      await host?.release();
      killSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "count eviction", notifications: 2049, byteLimit: undefined },
    { name: "byte eviction", notifications: 12, byteLimit: "1024" },
  ])("startup replay keeps coherent text after the window evicts its first record ($name)", async ({ notifications, byteLimit }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-text-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const previousLimit = process.env.LLV_HOST_EVENT_WINDOW_BYTES;
    if (byteLimit) process.env.LLV_HOST_EVENT_WINDOW_BYTES = byteLimit;
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const messageId = crypto.randomUUID();
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "message_start", message: { id: messageId, role: "assistant" } } });
        frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", delta: { type: "text_delta", text: "world" } } });
        for (let index = 0; index < notifications; index++) {
          frames.emitJson({ type: "system", subtype: "task_notification", task_id: `background-${index}`, session_id: sessionId });
        }
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: crypto.randomUUID(), result: "done" });
      });
      const host = await adopting;
      hosts.push(host);
      const stored = reread(home, sessionId);
      const last = stored.at(-1)!.seq;
      expect(stored.map(event => event.seq)).toEqual(stored.map((_, index) => index + 1));
      // The text is whole in the ledger a reopened host reads.
      expect(stored.filter(event => event.kind === "delta").map(event => (event as { text: string }).text).join("")).toBe("world");
      const live = await attachedText(host, 1, last);
      expect(live.sequences).toEqual(stored.slice(1).map(event => event.seq));
      expect(live.text).toBe("world");
      await host.release();
      hosts.pop();
      const again = await adoptWithEarlyFrames(home, sessionId, events, last, () => {});
      const reopened = await again.adopting;
      hosts.push(reopened);
      const replay = await attachedText(reopened, 1, last);
      expect(replay.sequences).toEqual(live.sequences);
      expect(replay.text).toBe("world");
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      if (previousLimit === undefined) delete process.env.LLV_HOST_EVENT_WINDOW_BYTES;
      else process.env.LLV_HOST_EVENT_WINDOW_BYTES = previousLimit;
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("a bracketed fragment still pending when startup ends keeps its text for a later subscriber", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-fragment-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const previousLimit = process.env.LLV_HOST_EVENT_WINDOW_BYTES;
    process.env.LLV_HOST_EVENT_WINDOW_BYTES = "1024";
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      const prose = "x".repeat(1500);
      const { child, adopting } = await adoptWithEarlyFrames(home, sessionId, events, 1, frames => {
        frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "message_start", message: { id: crypto.randomUUID(), role: "assistant" } } });
        frames.emitJson({ type: "stream_event", session_id: sessionId, event: { type: "content_block_delta", delta: { type: "text_delta", text: `${prose} [unfinished` } } });
      });
      host = await adopting;
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: crypto.randomUUID(), result: "done" });
      await until(() => terminals(home, sessionId).length === 1);
      const stored = reread(home, sessionId);
      const last = stored.at(-1)!.seq;
      const durable = stored.filter(event => event.kind === "delta").map(event => (event as { text: string }).text).join("");
      expect(durable).toBe(`${prose} [unfinished`);
      expect((await attachedText(host, 1, last)).text).toBe(durable);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      if (previousLimit === undefined) delete process.env.LLV_HOST_EVENT_WINDOW_BYTES;
      else process.env.LLV_HOST_EVENT_WINDOW_BYTES = previousLimit;
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "with an older open turn", olderTurn: true },
    { name: "with an idle ledger before the held turn", olderTurn: false },
  ])("repairing an older turn keeps a newer stalled input's hold ($name)", async ({ olderTurn }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-hold-order-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    const hosts: ClaudeStreamBrokerHost[] = [];
    try {
      const entry = { id: "held-newer-input", text: "fixture held newer input" };
      const native = { version: 1 as const, sessionId, writerId: crypto.randomUUID(),
        process: { pid: 4195150, startIdentity: "4195150:fixture" }, inputUuid: crypto.randomUUID(), intent: "may-have-written" as const };
      await deliveries.recordNativeIntent(sessionId, entry, "turn-started", native);
      await deliveries.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
        contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id });
      const older = backgroundTurnFor(sessionId, crypto.randomUUID());
      events.append(sessionId, olderTurn ? { kind: "turn-started", turnId: older, seq: 1 } : { kind: "session-status", status: "idle", seq: 1 });
      events.append(sessionId, { kind: "turn-started", turnId: entry.id, seq: 2 });
      events.append(sessionId, { kind: "item", turnId: entry.id, phase: "completed", seq: 3,
        item: { type: "system", reason: "claude-stalled-turn-held", text: "held" } });
      const first = await adoptWithEarlyFrames(home, sessionId, events, 3, () => {}, nativeExtra(deliveries));
      const firstHost = await first.adopting;
      expect(terminals(home, sessionId).map(event => [event.turnId === entry.id ? "held" : "older", event.status]))
        .toEqual(olderTurn ? [["older", "error"], ["held", "error"]] : [["held", "error"]]);
      expect(firstHost.resumeDeliveryUnresolved).toBe(true);
      await firstHost.release();
      // A quiet reopening reads the repairs back and still holds the request.
      const second = await adoptWithEarlyFrames(home, sessionId, events, reread(home, sessionId).at(-1)!.seq, () => {}, nativeExtra(deliveries));
      const secondHost = await second.adopting;
      hosts.push(secondHost);
      expect(secondHost.resumeDeliveryUnresolved).toBe(true);
      // A turn that is still running does not release it; a genuine later completion does.
      second.child.emitJson(textFrame(sessionId, "successor"));
      await until(() => reread(home, sessionId).filter(event => event.kind === "turn-started").length === (olderTurn ? 3 : 2));
      expect(secondHost.resumeDeliveryUnresolved).toBe(true);
      second.child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: crypto.randomUUID(), result: "done" });
      await until(() => terminals(home, sessionId).length === (olderTurn ? 3 : 2));
      expect(secondHost.resumeDeliveryUnresolved).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      for (const host of hosts) await host.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { replyAfter: "the burst", ownedStart: false },
    { replyAfter: "the burst", ownedStart: true },
    { replyAfter: "an event-loop turn", ownedStart: false },
    { replyAfter: "an event-loop turn", ownedStart: true },
  ])("an older stored proof does not overwrite the input the current child finished during discovery ($replyAfter, old start: $ownedStart)", async ({ replyAfter, ownedStart }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-resume-prompt-"));
    const sessionId = crypto.randomUUID();
    const events = new FileRuntimeEventStore(path.join(home, "events"));
    const deliveries = new FileClaudeDeliveryLedger(path.join(home, "deliveries"));
    const killSpy = spyOn(process, "kill").mockImplementation(() => true);
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const earlier = "earlier-input";
      const older = await seedConfirmedResult(deliveries, sessionId, earlier);
      events.append(sessionId, { kind: "session-status", status: "idle", seq: 1 });
      if (ownedStart) events.append(sessionId, { kind: "turn-started", turnId: earlier, seq: 2 });
      const [messageV, userV, resultV] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      const { adopting } = await adoptWithEarlyFrames(home, sessionId, events, ownedStart ? 2 : 1, frames => {
        frames.emitJson(assistantFrame(sessionId, messageV, userV, "current"));
        frames.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultV, user_message_uuid: userV, result: "done" });
        if (replyAfter !== "the burst") delayDiscoveryReply(frames, 0);
      }, nativeExtra(deliveries), true);
      host = await adopting;
      expect(terminals(home, sessionId).map(event => event.claudeResultUuid).sort()).toEqual([older.resultUuid, resultV].sort());
      expect(host.agentStateMemory().deliveredNativeTurnId).toBe(userV);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await host?.release();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("fails closed before Claude emission advances beyond the safe-integer cursor range", async () => {
    const sessionId = "claude-cursor-near-safe-limit";
    const eventStore = new MemoryEventStore();
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      eventStore,
      deliveryLedger: ledger,
      initialEventCursor: Number.MAX_SAFE_INTEGER - 1,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    expect(eventStore.load(sessionId)).toEqual([
      { kind: "session-status", status: "idle", seq: Number.MAX_SAFE_INTEGER },
    ]);

    child.emitJson({
      type: "user",
      isReplay: true,
      session_id: sessionId,
      uuid: "unsafe-cursor-user",
      message: { role: "user", content: [{ type: "text", text: "remain bounded" }] },
    });
    await Bun.sleep(0);

    expect(eventStore.load(sessionId)).toEqual([
      { kind: "session-status", status: "idle", seq: Number.MAX_SAFE_INTEGER },
    ]);
    expect(await host.health()).toMatchObject({ status: "dead", eventCursor: Number.MAX_SAFE_INTEGER });
    await host.release();
  });

  test("persists sends before stdin and fans durable events to late viewers", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const eventStore = new MemoryEventStore();
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: "must-" + "not-cross",
        CLAUDE_CODE_OAUTH_TOKEN: "must-" + "not-cross",
        PRIVATE_SERVICE_TOKEN: "must-" + "not-cross",
      },
      eventStore,
      deliveryLedger: ledger,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.197" }),
      spawnProcess: fakeSpawn(child, captured),
    });

    /* The allowlisted env, plus the provenance stamp the resources rail needs
       to tell this host from any other process wearing the same argv (#1199). */
    expect(captured.options?.env).toEqual({
      NODE_ENV: "test",
      PATH: process.env.PATH,
      ...agentSandboxEnv(),
      [STRUCTURED_HOST_STAMP_ENV]: structuredHostStamp(),
    });
    expect(captured.args).toContain("--input-format");
    expect(captured.args).toContain("--output-format");
    expect(captured.args).not.toContain("--safe-mode");
    expect(captured.args).toContain("--strict-mcp-config");
    expect(captured.args).toContain("--disallowedTools");
    expect(captured.args).toContain("Task,Agent,Workflow,TeamCreate,TeamDelete,SendMessage");
    expect(captured.args).toContain("--replay-user-messages");
    expect(captured.args).toContain("--permission-prompt-tool");
    expect(captured.args?.at(captured.args.indexOf("--permission-prompt-tool") + 1)).toBe("stdio");
    expect(captured.args?.slice(-2)).toEqual(["--session-id", host.identity.sessionId]);
    const owner = host.attach(0)[Symbol.asyncIterator]();
    expect(await nextEvent(owner)).toEqual({ kind: "session-status", status: "idle", seq: 1 });

    let sendSettled = false;
    const pendingReceipt = host.send({ id: "delivery-one", text: "begin" }).finally(() => { sendSettled = true; });
    await Bun.sleep(0);
    expect(sendSettled).toBeFalse();
    expect(ledger.order.slice(0, 2)).toEqual(["ledger:delivery-one", "stdin:begin"]);
    expect(child.inputs.find((input) => input.type === "user")).toMatchObject({
      message: { role: "user" },
    });

    child.emitJson({ type: "system", subtype: "init", session_id: host.identity.sessionId, apiKeySource: "none", model: "claude-test" });
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "user-one", message: { role: "user", content: [{ type: "text", text: "begin" }] } });
    child.emitJson({ type: "assistant", session_id: host.identity.sessionId, message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
    child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId, result: "done" });

    expect(await pendingReceipt).toEqual({ outcome: "turn-started", turnId: "delivery-one" });

    expect(await nextEvent(owner)).toEqual({ kind: "turn-started", turnId: "delivery-one", seq: 2, accountingAt: expect.any(String) });
    expect(await nextEvent(owner)).toMatchObject({ kind: "item", turnId: "delivery-one", phase: "completed" });
    expect(await nextEvent(owner)).toEqual({ kind: "delta", turnId: "delivery-one", text: "done", seq: 4 });
    expect(await nextEvent(owner)).toMatchObject({ kind: "item", turnId: "delivery-one", phase: "completed" });
    expect(await nextEvent(owner)).toEqual({ kind: "turn-ended", turnId: "delivery-one", status: "completed", seq: 6, accountingAt: expect.any(String) });
    expect(await nextEvent(owner)).toEqual({ kind: "session-status", status: "idle", seq: 7 });
    expect(ledger.order).toContain("confirmed:delivery-one");

    const late = host.attach(3)[Symbol.asyncIterator]();
    expect(await nextEvent(late)).toEqual({ kind: "delta", turnId: "delivery-one", text: "done", seq: 4 });
    expect((await host.health()).account).toEqual({ type: "claude.ai", planType: "max" });
    await host.release();
  });

  test("invalid Claude publication settings release the owned stage scratch before rejecting", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "llv-identity-scratch-"));
    const captured: { options?: SpawnOptionsWithoutStdio } = {};
    let cleanups = 0;
    try {
      await expect(ClaudeStreamBrokerHost.start({
        cwd: "/repo", env: { NODE_ENV: "test", LLV_PUBLICATION_EMAIL: "invalid" },
        releaseCleanup: () => { cleanups++; fs.rmSync(scratch, { recursive: true, force: true }); },
        eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(),
        spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
      })).rejects.toThrow("Invalid agent publication identity");
      expect(captured.options).toBeUndefined();
      expect(cleanups).toBe(1);
      expect(fs.existsSync(scratch)).toBe(false);
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  });

  test.each([false, true])("Claude launches carry publication settings through the child allowlist (account settings: %s)", async (accountSettings) => {
    const captured: { options?: SpawnOptionsWithoutStdio; args?: string[] } = {};
    const email = ["no-reply", "build.example.invalid"].join("@");
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-publication-settings-"));
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo", env: { NODE_ENV: "test", LLV_PUBLICATION_NAME: "Build Agent", LLV_PUBLICATION_EMAIL: email },
      claudeConfigDir: accountSettings ? configDir : undefined,
      eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
    });
    try {
      expect(captured.options?.env).toMatchObject({
        GIT_AUTHOR_NAME: "Build Agent", GIT_COMMITTER_NAME: "Build Agent",
        GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email,
      });
      const settingsArg = captured.args![captured.args!.indexOf("--settings") + 1]!;
      const settings = JSON.parse(accountSettings ? fs.readFileSync(settingsArg, "utf8") : settingsArg);
      expect(settings.env).toEqual({ ...agentPublicationIdentityEnv({ LLV_PUBLICATION_NAME: "Build Agent", LLV_PUBLICATION_EMAIL: email }),
        // Only a launch with a settings file is given MCP servers.
        ...(accountSettings ? { MCP_PROTOCOL_NEGOTIATION: "legacy" } : {}) });
    } finally { await host.release(); fs.rmSync(configDir, { recursive: true, force: true }); }
  });

  test("forwards GitHub config only for read-only scratch hosts", async () => {
    for (const forwardGitHubConfig of [false, true]) {
      const child = new FakeClaude(new RecordingDeliveryLedger());
      const captured: { options?: SpawnOptionsWithoutStdio } = {};
      const host = await ClaudeStreamBrokerHost.start({
        cwd: "/repo",
        env: { NODE_ENV: "test", GH_CONFIG_DIR: "/shared/config/gh" },
        forwardGitHubConfig,
        eventStore: new MemoryEventStore(),
        deliveryLedger: new RecordingDeliveryLedger(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(child, captured),
      });
      /* A forwarded value still wins; without one the boundary pins the
         operator's own, which the agent used to reach through
         XDG_CONFIG_HOME (#1905). */
      expect(captured.options?.env?.GH_CONFIG_DIR).toBe(
        forwardGitHubConfig ? "/shared/config/gh" : path.join(os.homedir(), ".config", "gh"),
      );
      await host.release();
    }
  });

  test("read-only hosts deny mutation and native sub-agent tools", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const captured: { args?: string[] } = {};
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      readOnly: true,
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, captured),
    });

    const index = captured.args!.indexOf("--disallowedTools");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(captured.args![index + 1]).toBe("Task,Agent,Workflow,TeamCreate,TeamDelete,SendMessage,Edit,Write,NotebookEdit");
    await host.release();
  });

  test("writes native image blocks first and confirms text and image-only digests", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      deliveryLedger: ledger,
      readImage: () => IMAGE_BYTES,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.209" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const withText = structuredContent("read this", [IMAGE_REF]);
    const first = host.send({ id: "image-and-text", ...withText });
    expect((child.inputs.at(-1)?.message as { content: unknown[] }).content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE_BYTES.toString("base64") } },
      { type: "text", text: "read this" },
    ]);
    child.emitJson({
      type: "user",
      isReplay: true,
      session_id: host.identity.sessionId,
      uuid: "image-text-replay",
      message: {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE_BYTES.toString("base64") } },
          { type: "text", text: "read this" },
        ],
      },
    });
    expect(await first).toEqual({ outcome: "turn-started", turnId: "image-and-text" });
    child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId });

    const imageOnly = structuredContent("", [IMAGE_REF]);
    const second = host.send({ id: "image-only", ...imageOnly });
    expect((child.inputs.at(-1)?.message as { content: unknown[] }).content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE_BYTES.toString("base64") } },
    ]);
    child.emitJson({
      type: "user",
      isReplay: true,
      session_id: host.identity.sessionId,
      uuid: "image-only-replay",
      message: {
        role: "user",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: IMAGE_BYTES.toString("base64") } }],
      },
    });
    expect(await second).toEqual({ outcome: "turn-started", turnId: "image-only" });
    await host.release();
  });

  test("missing image refs fail before ledger persistence and engine input", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      deliveryLedger: ledger,
      readImage: () => { throw new Error("runtime image ref is missing"); },
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.209" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });

    await expect(host.send({ id: "missing-image", ...structuredContent("", [IMAGE_REF]) }))
      .rejects.toThrow("runtime image ref is missing");
    expect(ledger.load(host.identity.sessionId)).toEqual([]);
    expect(child.inputs).toEqual([]);
    await host.release();
  });

  test("real stream-json child verifies spawn, queued follow-up, and image-only frames", async () => {
    const fixture = path.join(import.meta.dir, "fixtures", "claude-stream-json-images.ts");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-image-events-"));
    const eventDirectory = path.join(directory, "events");
    const eventStore = new FileRuntimeEventStore(eventDirectory);
    const deliveryLedger = new FileClaudeDeliveryLedger(path.join(directory, "deliveries"));
    const host = await ClaudeStreamBrokerHost.start({
      cwd: process.cwd(),
      eventStore,
      deliveryLedger,
      readImage: () => IMAGE_BYTES,
      requestTimeoutMs: 2_000,
      shutdownGraceMs: 100,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.209" }),
      readTranscript: () => [],
      spawnProcess: (_command, args, options) => {
        const marker = args.indexOf("--session-id");
        return spawn(Bun.which("bun") ?? "bun", [fixture, "--hold-first-result"], {
          ...options,
          env: { ...options.env, LLV_FIXTURE_SESSION_ID: args[marker + 1] ?? "" } as NodeJS.ProcessEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
      },
    });

    const firstContent = structuredContent("spawn frame", [IMAGE_REF]);
    const sessionId = host.identity.sessionId;
    try {
      const first = await host.send({ id: "fixture-spawn", ...firstContent });
      expect(first).toEqual({ outcome: "turn-started", turnId: "fixture-spawn" });
      const secondContent = structuredContent("follow-up frame", [IMAGE_REF]);
      const second = await host.send({ id: "fixture-follow-up", ...secondContent });
      expect(second).toEqual({ outcome: "queued-next-turn", turnId: "fixture-follow-up" });
      await waitUntilIdle(host);
      const imageOnly = structuredContent("", [IMAGE_REF]);
      expect(await host.send({ id: "fixture-image-only", ...imageOnly })).toEqual({
        outcome: "turn-started",
        turnId: "fixture-image-only",
      });
      await waitUntilIdle(host);
      expect((await host.health()).activeFlags).toContain("structured-image-v1");
      const eventCursor = (await host.health()).eventCursor;
      const attached = host.attach(0)[Symbol.asyncIterator]();
      const attachedEvents: RuntimeEvent[] = [];
      while ((attachedEvents.at(-1)?.seq ?? 0) < eventCursor) attachedEvents.push(await nextEvent(attached));
      const encodedImage = IMAGE_BYTES.toString("base64");
      const attachedJson = JSON.stringify(attachedEvents);
      expect(attachedJson).not.toContain(encodedImage);
      expect(attachedJson).toContain(IMAGE_REF.sha256);
      expect(attachedJson).toContain(firstContent.contentDigest);
      expect(attachedJson).toContain("spawn frame");
      const eventLedger = fs.readFileSync(path.join(eventDirectory, `${encodeURIComponent(sessionId)}.jsonl`), "utf8");
      expect(eventLedger).not.toContain(encodedImage);
      expect(eventLedger).toContain(IMAGE_REF.sha256);
    } finally {
      await host.release();
    }

    const restartedChild = new FakeClaude(new RecordingDeliveryLedger());
    const restarted = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: process.cwd(),
      eventStore,
      deliveryLedger,
      readImage: () => IMAGE_BYTES,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.209" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(restartedChild, {}),
    });
    try {
      expect(await restarted.send({ id: "fixture-spawn", ...firstContent })).toEqual({
        outcome: "turn-started",
        turnId: "fixture-spawn",
      });
      expect(restartedChild.inputs).toHaveLength(0);
    } finally {
      await restarted.release();
    }
  });

  test("real stream-json child accepts the admitted encoded image aggregate", async () => {
    const fixture = path.join(import.meta.dir, "fixtures", "claude-stream-json-images.ts");
    const imageData = [Buffer.alloc(9 * 1024 * 1024, 0x61), Buffer.alloc(9 * 1024 * 1024, 0x62)];
    const imageRefs = imageData.map((data): StructuredImageRef => ({
      sha256: crypto.createHash("sha256").update(data).digest("hex"),
      mime: "image/png",
      bytes: data.byteLength,
    }));
    const dataByDigest = new Map(imageRefs.map((ref, index) => [ref.sha256, imageData[index]!]));
    const host = await ClaudeStreamBrokerHost.start({
      cwd: process.cwd(),
      eventStore: new MemoryEventStore(),
      deliveryLedger: new RecordingDeliveryLedger(),
      readImage: (ref) => dataByDigest.get(ref.sha256)!,
      requestTimeoutMs: 10_000,
      shutdownGraceMs: 100,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.209" }),
      readTranscript: () => [],
      spawnProcess: (_command, args, options) => {
        const marker = args.indexOf("--session-id");
        return spawn(Bun.which("bun") ?? "bun", [fixture], {
          ...options,
          env: { ...options.env, LLV_FIXTURE_SESSION_ID: args[marker + 1] ?? "" } as NodeJS.ProcessEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
      },
    });

    try {
      expect(await host.send({ id: "fixture-near-limit", ...structuredContent("near limit", imageRefs) })).toEqual({
        outcome: "turn-started",
        turnId: "fixture-near-limit",
      });
      await waitUntilIdle(host);
    } finally {
      await host.release();
    }
  }, 20_000);

  test("arbitrary child output above the admitted aggregate envelope remains bounded", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      deliveryLedger: ledger,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.209" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });

    child.stdout.write("x".repeat(MAX_STRUCTURED_IMAGE_ENCODED_BYTES + 256 * 1024 + 1));
    await Bun.sleep(0);
    expect((await host.health()).status).toBe("dead");
    await host.release();
  });

  test("structured Claude hosts install the deny profile and preserve the explicit escape", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-structured-policy-"));
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ theme: "dark" }));

    const deniedLedger = new RecordingDeliveryLedger();
    const deniedChild = new FakeClaude(deniedLedger);
    const deniedCapture: { args?: string[] } = {};
    const denied = await ClaudeStreamBrokerHost.start({
      cwd: home,
      claudeConfigDir: home,
      deliveryLedger: deniedLedger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(deniedChild, deniedCapture),
    });
    const deniedSettingsIndex = deniedCapture.args!.indexOf("--settings");
    const deniedSettings = JSON.parse(fs.readFileSync(deniedCapture.args![deniedSettingsIndex + 1]!, "utf8")) as {
      hooks: { PreToolUse: Array<{ matcher: string }> };
    };
    expect(deniedSettingsIndex).toBeGreaterThanOrEqual(0);
    expect(deniedCapture.args).toContain("Task,Agent,Workflow,TeamCreate,TeamDelete,SendMessage");
    expect(deniedSettings.hooks.PreToolUse.some((group) => group.matcher === "Task|Agent|Workflow|TeamCreate|TeamDelete|SendMessage")).toBe(true);
    expect(deniedSettings.hooks.PreToolUse.some((group) => group.matcher === "Bash")).toBe(true);
    expect((await denied.health()).activeFlags).toContain(NATIVE_MULTI_AGENT_DENY_FLAG);
    await denied.release();

    const allowedLedger = new RecordingDeliveryLedger();
    const allowedChild = new FakeClaude(allowedLedger);
    const allowedCapture: { args?: string[] } = {};
    const allowed = await ClaudeStreamBrokerHost.adopt("allowed-structured-session", {
      cwd: home,
      claudeConfigDir: home,
      allowSubagents: true,
      deliveryLedger: allowedLedger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(allowedChild, allowedCapture),
    });
    const allowedSettingsIndex = allowedCapture.args!.indexOf("--settings");
    const allowedSettings = JSON.parse(fs.readFileSync(allowedCapture.args![allowedSettingsIndex + 1]!, "utf8")) as {
      hooks: { PreToolUse: Array<{ matcher: string }> };
    };
    expect(allowedSettingsIndex).toBeGreaterThanOrEqual(0);
    expect(allowedCapture.args).not.toContain("--disallowedTools");
    expect(allowedSettings.hooks.PreToolUse.some((group) => group.matcher === "Task|Agent|Workflow|TeamCreate|TeamDelete|SendMessage")).toBe(false);
    expect(allowedSettings.hooks.PreToolUse.some((group) => group.matcher === "Bash")).toBe(true);
    expect((await allowed.health()).activeFlags).not.toContain(NATIVE_MULTI_AGENT_DENY_FLAG);
    await allowed.release();
  });

  test("managed fresh and adopted hosts share one settings profile while legacy settings stay local", async () => {
    const stdioEnv = { ...process.env, LLV_SPAWN_CAPABILITY: undefined };
    const managedHome = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-managed-policy-"));
    const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-shared-policy-"));
    const sharedSettingsPath = path.join(sharedHome, "settings.json");
    fs.writeFileSync(sharedSettingsPath, JSON.stringify({
      theme: "shared-dark",
      env: { SHARED_SETTING: "kept" },
      hooks: { PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "shared-read-hook" }] }] },
    }));
    fs.writeFileSync(path.join(managedHome, ".claude.json"), JSON.stringify({
      mcpServers: {
        viewer: { type: "stdio", command: "viewer-mcp" },
        "agent-browser": { type: "stdio", command: "browser-mcp" },
        unrelated: { type: "stdio", command: "unrelated-mcp" },
      },
    }));

    const freshChild = new FakeClaude(new RecordingDeliveryLedger());
    const freshCapture: { args?: string[] } = {};
    const fresh = await ClaudeStreamBrokerHost.start({
      sessionId: "managed-policy-session",
      env: stdioEnv,
      cwd: managedHome,
      claudeConfigDir: managedHome,
      spawnPolicyBaseSettingsPath: sharedSettingsPath,
      mcpServers: ["agent-browser"],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(freshChild, freshCapture),
    });
    const freshSettingsPath = freshCapture.args![freshCapture.args!.indexOf("--settings") + 1]!;
    const freshSettings = JSON.parse(fs.readFileSync(freshSettingsPath, "utf8")) as {
      theme: string;
      env: Record<string, string>;
      hooks: { PreToolUse: Array<{ matcher: string }> };
    };
    const freshMcpPath = freshCapture.args![freshCapture.args!.indexOf("--mcp-config") + 1]!;
    const freshMcp = JSON.parse(fs.readFileSync(freshMcpPath, "utf8"));
    await fresh.release();

    const adoptedChild = new FakeClaude(new RecordingDeliveryLedger());
    const adoptedCapture: { args?: string[] } = {};
    const adopted = await ClaudeStreamBrokerHost.adopt("managed-policy-session", {
      env: stdioEnv,
      cwd: managedHome,
      claudeConfigDir: managedHome,
      spawnPolicyBaseSettingsPath: sharedSettingsPath,
      mcpServers: ["agent-browser"],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(adoptedChild, adoptedCapture),
    });
    const adoptedSettingsPath = adoptedCapture.args![adoptedCapture.args!.indexOf("--settings") + 1]!;
    const adoptedSettings = JSON.parse(fs.readFileSync(adoptedSettingsPath, "utf8"));
    const adoptedMcpPath = adoptedCapture.args![adoptedCapture.args!.indexOf("--mcp-config") + 1]!;
    const adoptedMcp = JSON.parse(fs.readFileSync(adoptedMcpPath, "utf8"));
    expect(freshSettings.theme).toBe("shared-dark");
    expect(freshSettings.env).toEqual({ SHARED_SETTING: "kept", MCP_PROTOCOL_NEGOTIATION: "legacy", ...agentPublicationIdentityEnv({}) });
    expect(freshSettings.hooks.PreToolUse.map((group) => group.matcher)).toEqual(["Read", "Bash", "Task|Agent|Workflow|TeamCreate|TeamDelete|SendMessage"]);
    // Each hosted generation has its own FIFO hook receipt queue. Native
    // settings and policy remain identical across fresh/adopted launches.
    const omitMemoryHook = (settings: typeof adoptedSettings) => ({ ...settings,
      hooks: { ...settings.hooks, UserPromptSubmit: undefined } });
    expect(omitMemoryHook(adoptedSettings)).toEqual(omitMemoryHook(freshSettings));
    const freshMemory = (freshSettings.hooks as typeof adoptedSettings.hooks).UserPromptSubmit?.[0]?.hooks?.[0];
    const adoptedMemory = adoptedSettings.hooks.UserPromptSubmit?.[0]?.hooks?.[0];
    if (freshMemory) {
      expect(adoptedMemory.command).not.toBe(freshMemory.command);
      expect(adoptedMemory.additionalContextLimit).toBe(freshMemory.additionalContextLimit);
    }
    expect(freshCapture.args).toContain("--strict-mcp-config");
    expect(adoptedCapture.args).toContain("--strict-mcp-config");
    expect(adoptedMcp).toEqual(freshMcp);
    expect(freshMcp).toEqual({ mcpServers: {
      viewer: { type: "stdio", command: "viewer-mcp", env: viewerMcpServerEnv() },
    } });
    await adopted.release();

    const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-legacy-policy-"));
    const legacySettingsPath = path.join(legacyHome, "settings.json");
    const legacySettings = JSON.stringify({ theme: "legacy-light", custom: { owner: "legacy" } });
    fs.writeFileSync(legacySettingsPath, legacySettings);
    const legacyChild = new FakeClaude(new RecordingDeliveryLedger());
    const legacyCapture: { args?: string[] } = {};
    const legacy = await ClaudeStreamBrokerHost.start({
      sessionId: "legacy-policy-session",
      env: stdioEnv,
      cwd: legacyHome,
      claudeConfigDir: legacyHome,
      spawnPolicyBaseSettingsPath: null,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(legacyChild, legacyCapture),
    });
    const legacyProfilePath = legacyCapture.args![legacyCapture.args!.indexOf("--settings") + 1]!;
    const legacyProfile = JSON.parse(fs.readFileSync(legacyProfilePath, "utf8")) as {
      hooks: { PreToolUse: Array<{ matcher: string }> };
    };
    expect(legacyProfile.hooks.PreToolUse.some((group) => group.matcher === "Task|Agent|Workflow|TeamCreate|TeamDelete|SendMessage")).toBe(true);
    expect(legacyProfile.hooks.PreToolUse.some((group) => group.matcher === "Bash")).toBe(true);
    expect(fs.readFileSync(legacySettingsPath, "utf8")).toBe(legacySettings);
    await legacy.release();
  });

  test("confirms delivery from an exact direct user echo without a replay marker", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const eventStore = new MemoryEventStore();
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
    });
    let settled = false;
    const sent = host.send({ id: "replay-only", text: "match me" }).finally(() => { settled = true; });

    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "wrong-role", message: { role: "tool", content: [{ type: "text", text: "match me" }] } });
    await Bun.sleep(0);
    expect(settled).toBeFalse();
    const beforeEcho = Date.now();
    child.emitJson({ type: "user", session_id: host.identity.sessionId, uuid: "ordinary", message: { role: "user", content: [{ type: "text", text: "match me" }] } });
    expect(await sent).toEqual({ outcome: "turn-started", turnId: "replay-only" });
    const echo = eventStore.load(host.identity.sessionId).findLast(event => event.kind === "item") as { deliveryEcho?: { operationId: string; at: string } };
    expect(echo.deliveryEcho?.operationId).toBe("replay-only");
    expect(echo.deliveryEcho?.at).toBeString();
    expect(Date.parse(echo.deliveryEcho!.at)).toBeGreaterThanOrEqual(beforeEcho);
    expect(Date.parse(echo.deliveryEcho!.at)).toBeLessThanOrEqual(Date.now());
    await host.release();
  });

  test("queue timing observes the real Claude write and attached batch echo; observer refusal cannot stop delivery", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-delivery-timing-"));
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const ledger = new FileClaudeDeliveryLedger(path.join(directory, "deliveries"));
    const child = new FakeClaude(new RecordingDeliveryLedger());
    const conversationId = "conversation-delivery-timing";
    const events = new MemoryEventStore();
    const progress = new DeliveryProgressStore(null);
    const members = ["timing-a", "timing-b"];
    for (const id of members) progress.note(id, conversationId, { waitReason: "queued" });
    const host = await ClaudeStreamBrokerHost.start({
      cwd: directory, deliveryLedger: ledger, readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
      eventStore: {
        load: id => events.load(id),
        append: (id, event) => {
          events.append(id, event);
          if (event.kind === "item" && event.deliveryEcho) {
            observeDeliveryEcho(progress, conversationId, event.deliveryEcho);
          }
          const projected = projectEngineHostEvent(conversationId, `claude:${id}`, event);
          if (projected) journal.append(projected);
        },
      },
    });
    const port = {
      effects: async (kinds?: readonly string[], after?: number) => journal.effectBatch(100, kinds, after),
      status: async (id: string) => journal.operationResult(id)?.receipt ?? null,
      hostClaim: async () => "fixture-owner",
      transition: async (...args: Parameters<RuntimeJournal["transitionOperation"]>) => { journal.transitionOperation(...args); },
      progress,
      coalescesConversation: () => true,
      bindDeliveryBatch: async () => true,
    };
    const queue = new StructuredDeliveryQueue(port, () => host);
    try {
      journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "claude", sessionId: host.identity.sessionId }, hostKind: "claude-broker",
        host: "hosted", turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
      } });
      for (const id of members) journal.executeOperation({ kind: "send", operationId: id, idempotencyKey: id,
        conversationId, text: `message ${members.indexOf(id)}`, policy: "queue", origin: { kind: "operator" } });
      setSystemTime(new Date("2026-11-04T00:00:00.000Z"));
      const dispatch = queue.drain();
      const frame = await child.userFrameWritten;
      expect(frame).toBeDefined();
      child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "timing-batch-echo",
        message: { role: "user", content: (frame.message as { content: unknown[] }).content } });
      await dispatch;

      const echo = events.load(host.identity.sessionId).findLast(event => event.kind === "item" && event.deliveryEcho);
      expect(echo?.kind === "item" ? echo.deliveryEcho : undefined).toMatchObject({
        memberOperationIds: members,
      });
      expect(Date.parse(echo!.kind === "item" ? echo.deliveryEcho!.attachedAt! : "")).toBeGreaterThanOrEqual(
        Date.parse(echo!.kind === "item" ? echo.deliveryEcho!.at! : ""),
      );
      for (const id of members) {
        expect(journal.operationResult(id)?.receipt.status).toBe("delivered");
        expect(progress.get(id)?.timingMarks?.map(mark => mark.mark)).toEqual([
          "queue-kick", "host-send", "claude-prepare-start", "claude-prepare-end", "claude-write-start",
          "claude-write-end", "echo-received", "echo-attached",
        ]);
      }
      expect(child.inputs.filter(frame => frame.type === "user")).toHaveLength(1);

      const refusedId = "timing-observer-refused";
      const refusedChild = new FakeClaude(new RecordingDeliveryLedger());
      const refusedHost = await ClaudeStreamBrokerHost.start({
        cwd: directory, deliveryLedger: new RecordingDeliveryLedger(), eventStore: new MemoryEventStore(), readTranscript: () => [],
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(refusedChild, {}),
      });
      try {
        const refusedSend = refusedHost.send({ id: refusedId, text: "one observed input" }, undefined, undefined, () => {
          throw new Error("timing observer refused");
        });
        refusedChild.emitJson({ type: "user", isReplay: true, session_id: refusedHost.identity.sessionId, uuid: "refused-observer-echo",
          message: { role: "user", content: [{ type: "text", text: "one observed input" }] } });
        expect(await refusedSend).toMatchObject({ outcome: "turn-started", turnId: refusedId });
        expect(refusedChild.inputs.filter(frame => frame.type === "user")).toHaveLength(1);
      } finally { await refusedHost.release(); }
    } finally {
      try { queue.retire(); progress.close(); await host.release(); journal.close(); fs.rmSync(directory, { recursive: true, force: true }); }
      finally { setSystemTime(); }
    }
  });

  test("a replayed canonical UUID cannot settle an identical later send", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-reused-uuid-"));
    const sessionId = "reused-uuid-session";
    const ledger = new FileClaudeDeliveryLedger(directory);
    ledger.recordQueued(sessionId, { id: "send-A", text: "same text" }, "turn-started");
    ledger.recordQueued(sessionId, { id: "send-B", text: "same text" }, "queued-next-turn");
    expect(ledger.confirmDelivered(sessionId, "send-A", "canonical-A", "inferred")).toBe("accepted");

    const child = new FakeClaude(new RecordingDeliveryLedger());
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [{ text: "same text", uuid: "canonical-A", timestamp: new Date().toISOString() }],
      spawnProcess: fakeSpawn(child, {}),
    });
    try {
      const sendB = host.send({ id: "send-B", text: "same text" });
      let outcome: unknown;
      void sendB.then((value) => { outcome = value; }, (error) => { outcome = error; });
      child.emitJson({ type: "user", isReplay: true, session_id: sessionId, uuid: "canonical-A", message: { role: "user", content: [{ type: "text", text: "same text" }] } });
      await Promise.resolve();
      expect(outcome).toBeUndefined();
      expect(ledger.load(sessionId).find((state) => state.entry.id === "send-B")?.delivered).toBeFalse();

      child.emitJson({ type: "user", isReplay: true, session_id: sessionId, uuid: "canonical-B", message: { role: "user", content: [{ type: "text", text: "same text" }] } });
      expect(await sendB).toEqual({ outcome: "queued-next-turn", turnId: "send-B" });
      expect(ledger.load(sessionId).find((state) => state.entry.id === "send-B")).toMatchObject({ delivered: true, engineMessageId: "canonical-B" });
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("adoption leaves a delivery pending when its canonical confirmation is refused", async () => {
    const sessionId = "refused-adoption-session";
    const ledger = new RecordingDeliveryLedger();
    ledger.recordQueued(sessionId, { id: "refused", text: "seen in transcript" }, "turn-started");
    ledger.refusedConfirmations.add("refused");
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [{ text: "seen in transcript", uuid: "claimed-elsewhere", timestamp: new Date().toISOString() }],
      spawnProcess: fakeSpawn(child, {}),
    });
    try {
      expect(ledger.load(sessionId).find((state) => state.entry.id === "refused")?.delivered).toBeFalse();
    } finally {
      await host.release();
    }
  });

  test("confirms image delivery when the provider transcodes the direct user echo", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readImage: () => IMAGE_BYTES,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
    });
    const content = structuredContent("inspect this", [IMAGE_REF]);
    const sent = host.send({ id: "image-echo", ...content });
    let settled = false;
    void sent.finally(() => { settled = true; });

    child.emitJson({
      type: "user",
      session_id: host.identity.sessionId,
      uuid: "provider-image-caption",
      message: { role: "user", content: [{ type: "text", text: "inspect this" }] },
    });
    await Bun.sleep(0);
    expect(settled).toBeFalse();

    child.emitJson({
      type: "user",
      session_id: host.identity.sessionId,
      uuid: "image-user",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/jpeg", data: Buffer.from("provider-transcoded-image").toString("base64") },
          },
          { type: "text", text: "inspect this" },
        ],
      },
    });

    expect(await sent).toEqual({ outcome: "turn-started", turnId: "image-echo" });
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "image-echo" });
    expect(ledger.order).toContain("confirmed:image-echo");
    child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId });
    await host.release();
  });

  test("preserves split UTF-8 replay text for delivery confirmation", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
    });
    let receipt: Awaited<ReturnType<typeof host.send>> | undefined;
    const sent = host.send({ id: "utf8-replay", text: "привіт" }).then((value) => { receipt = value; });
    const frame = Buffer.from(`${JSON.stringify({
      type: "user",
      isReplay: true,
      session_id: host.identity.sessionId,
      uuid: "utf8-user",
      message: { role: "user", content: [{ type: "text", text: "привіт" }] },
    })}\n`);
    const textStart = frame.indexOf(Buffer.from("привіт"));
    expect(textStart).toBeGreaterThanOrEqual(0);
    child.stdout.write(frame.subarray(0, textStart + 1));
    child.stdout.write(frame.subarray(textStart + 1));
    await Bun.sleep(0);
    const confirmed = receipt;
    await host.release();
    await sent.catch(() => {});

    expect(confirmed).toEqual({ outcome: "turn-started", turnId: "utf8-replay" });
  });

  /* A `steer-or-queue` follow-up to a running turn joins it at the next tool
     boundary (structuredDeliveryQueue.longToolTurn.test.ts), so it stays
     deferred here only behind a permission wait. */
  test.each([
    { policy: "queue", pathway: "completed", predecessorOrigin: "agent" },
    { policy: "queue", pathway: "permission-answered", predecessorOrigin: "agent" },
    { policy: "steer-or-queue", pathway: "permission-expired", predecessorOrigin: "agent" },
    ...(["agent", "operator", "absent"] as const).flatMap(predecessorOrigin =>
      (["queue"] as const).flatMap(policy =>
        (["operator-during-turn", "operator-during-permission"] as const).map(pathway => ({ policy, pathway, predecessorOrigin })))),
  ] as const)("review: an operator send reaches past deferred follow-ups without interrupting: $policy / $pathway / $predecessorOrigin", async ({ policy, pathway, predecessorOrigin }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-contained-"));
    const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
    const ledger = new FileClaudeDeliveryLedger(path.join(directory, "deliveries"));
    const child = new FakeClaude(new RecordingDeliveryLedger());
    const conversationId = "conversation-contained";
    const events = new MemoryEventStore();
    const imageBytes = Buffer.from("fixture image");
    const image = { sha256: crypto.createHash("sha256").update(imageBytes).digest("hex"), mime: "image/png" as const, bytes: imageBytes.length };
    const host = await ClaudeStreamBrokerHost.start({
      cwd: directory, deliveryLedger: ledger, readTranscript: () => [], readImage: () => imageBytes,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
      eventStore: {
        load: id => events.load(id),
        append: (id, event) => {
          events.append(id, event);
          const projected = projectEngineHostEvent(conversationId, `claude:${id}`, event);
          if (projected) journal.append(projected);
        },
      },
    });
    const queuePort = {
      effects: async (kinds?: readonly string[], after?: number) => journal.effectBatch(100, kinds, after),
      status: async (id: string) => journal.operationResult(id)?.receipt ?? null,
      hostClaim: async () => "fixture-owner",
      transition: async (...args: Parameters<RuntimeJournal["transitionOperation"]>) => { journal.transitionOperation(...args); },
    };
    const newQueue = () => new StructuredDeliveryQueue(queuePort, () => host);
    let queue = newQueue();
    const wait = async (done: () => boolean) => {
      for (let attempt = 0; attempt < 200 && !done(); attempt++) await Bun.sleep(5);
      expect(done()).toBe(true);
    };
    const commands: Array<{ kind: "send"; operationId: string; idempotencyKey: string; conversationId: string;
      text: string; images: StructuredImageRef[]; policy: "queue" | "steer-or-queue" | "interrupt-active";
      origin?: { kind: "operator" | "agent"; role?: string } }> = [];
    const admit = (id: string, sendPolicy: typeof policy | "interrupt-active" = policy,
      origin: { kind: "operator" | "agent"; role?: string } | undefined = { kind: "operator" }) => {
      const command = { kind: "send" as const, operationId: id, idempotencyKey: id, conversationId,
        text: `input ${id}`, images: id.endsWith("image") ? [image] : [], policy: sendPolicy,
        ...(origin ? { origin } : {}) };
      commands.push(command); journal.executeOperation(command); return command;
    };
    const echo = (command: (typeof commands)[number]) => child.emitJson({ type: "user", isReplay: true,
      session_id: host.identity.sessionId, uuid: `echo-${command.operationId}`, message: { role: "user", content: [
        ...command.images.map(ref => ({ type: "image", source: { type: "base64", media_type: ref.mime, data: imageBytes.toString("base64") } })),
        { type: "text", text: command.text },
      ] } });
    const result = () => child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId });
    const users = () => child.inputs.filter(frame => frame.type === "user");
    const deliver = async (command: (typeof commands)[number]) => {
      // The lane waits for the echo. Drive that echo while the drain runs,
      // then join the lane before advancing the turn or replacing its queue.
      await Promise.all([queue.drain(), (async () => {
        await wait(() => users().some(frame => JSON.stringify(frame.message).includes(command.text)));
        echo(command);
      })()]);
      expect(journal.operationResult(command.operationId)?.receipt.status).toBe("delivered");
      expect(journal.operationResult(command.operationId)?.receipt.turnId).toBe(command.operationId);
    };
    const idle = async () => {
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null, pendingAttention: [] });
      expect(journal.snapshot().sessions.find(session => session.conversationId === conversationId))
        .toMatchObject({ turn: "idle", activeTurnId: null, attentionIds: [] });
    };
    try {
      expect(host.supportsQueuedSend).toBe(false);
      journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "claude", sessionId: host.identity.sessionId }, hostKind: "claude-broker",
        host: "hosted", turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
      } });
      for (let batch = 0; batch < 2; batch++) {
        const incumbent = admit(`incumbent-${batch}`);
        await deliver(incumbent);
        const ids = [`batch-${batch}-a`, `batch-${batch}-b-image`, `batch-${batch}-c`];
        const queued = ids.map(id => admit(id));
        const written = users().length;
        if (pathway.startsWith("permission")) child.emitJson({ type: "control_request", request_id: `permission-${batch}`,
          request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "true" } } });
        await queue.drain(); await queue.drain();
        // No native queue writes means early/coalesced echoes cannot be created.
        expect(users()).toHaveLength(written);
        expect(ids.map(id => journal.operationResult(id)?.receipt.status)).toEqual(["queued", "queued", "queued"]);
        expect(ledger.load(host.identity.sessionId).filter(row => ids.includes(row.entry.id))).toEqual([]);
        expect(child.inputs.filter(frame => frame.type === "control_request")).toHaveLength(0);
        for (const command of queued) expect(journal.executeOperation(command).replayed).toBe(true);
        // A replacement executor still keeps the same durable operations waiting.
        queue = newQueue(); await queue.drain(); expect(users()).toHaveLength(written);
        if (pathway === "permission-answered") {
          const attentionId = `permission-${batch}`;
          journal.executeOperation({ kind: "answer", operationId: `answer-${batch}`, idempotencyKey: `answer-${batch}`,
            conversationId, attentionId, resolution: { behavior: "allow" } });
          await Promise.all([queue.drain(), (async () => {
            await wait(() => child.inputs.some(frame => frame.type === "control_response"
              && (frame.response as { request_id?: string })?.request_id === attentionId));
            child.emitJson({ type: "control_response", response: { subtype: "success", request_id: attentionId } });
          })()]);
          expect(journal.operationResult(`answer-${batch}`)?.receipt.status).toBe("answered");
        }
        result(); await idle();
        if (policy === "steer-or-queue") {
          /* Released, the first follow-up starts a turn and the rest join it
             one at a time, in order, without interrupting it. */
          const echoed = new Set<string>();
          const status = (command: (typeof commands)[number]) => journal.operationResult(command.operationId)?.receipt.status;
          for (let round = 0; round < 20 && queued.some(command => status(command) !== "delivered"); round++) {
            let drained = false;
            const draining = queue.drain().finally(() => { drained = true; });
            for (let attempt = 0; attempt < 400 && !drained; attempt++) {
              for (const command of queued) {
                if (!echoed.has(command.operationId) && users().some(frame => JSON.stringify(frame.message).includes(command.text))) {
                  echoed.add(command.operationId); echo(command);
                }
              }
              await Bun.sleep(5);
            }
            await draining;
          }
          expect(queued.map(command => journal.operationResult(command.operationId)?.receipt))
            .toEqual(queued.map(() => expect.objectContaining({ status: "delivered", turnId: queued[0]!.operationId })));
          expect(users().slice(written).map(frame => queued.findIndex(command => JSON.stringify(frame.message).includes(command.text))))
            .toEqual([0, 1, 2]);
          expect(child.inputs.filter(frame => frame.type === "control_request")).toHaveLength(0);
          result(); await idle();
          continue;
        }
        for (const command of queued) {
          await deliver(command);
          const count = users().length;
          await queue.drain(); expect(users()).toHaveLength(count);
          result(); await idle();
        }
      }
      /* An operator's ordinary send goes ahead of the deferred follow-ups and
         never interrupts: an interrupt would reach Claude as the operator
         refusing the tool call that turn is running. A running turn takes it
         at its next tool boundary; a turn awaiting an answer is left to end. */
      if (pathway.startsWith("operator")) {
        const incumbent = admit("interrupt-incumbent"); await deliver(incumbent);
        const deferredOrigin = predecessorOrigin === "agent" ? { kind: "agent" as const, role: "reviewer" }
          : predecessorOrigin === "operator" ? { kind: "operator" as const } : undefined;
        const deferred = ["interrupt-deferred-text", "interrupt-deferred-image"]
          .map(id => admit(id, policy, deferredOrigin));
        const count = users().length;
        await queue.drain(); await queue.drain();
        expect(users()).toHaveLength(count);
        const deferredReceipts = deferred.map(command => journal.operationResult(command.operationId)?.receipt);
        expect(deferredReceipts.map(receipt => receipt?.status)).toEqual(["queued", "queued"]);
        const originalDeferredReceipts = structuredClone(deferredReceipts);
        if (pathway === "operator-during-permission") {
          child.emitJson({ type: "control_request", request_id: "operator-permission",
            request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "true" } } });
          await Bun.sleep(0);
          expect((await host.health()).pendingAttention).toContain("operator-permission");
        }
        const replacement = admit("operator-replacement-image", "interrupt-active");
        const written = users().length;
        queue = newQueue();
        await queue.drain(); await queue.drain();
        await queue.drain();
        const joins = pathway === "operator-during-turn";
        expect(child.inputs.filter(frame => frame.type === "control_request")).toHaveLength(0);
        expect(users()).toHaveLength(written + (joins ? 1 : 0));
        expect(journal.operationResult(replacement.operationId)?.receipt.status).toBe(joins ? "delivering" : "queued");
        for (const [index, command] of deferred.entries()) {
          expect(journal.operationResult(command.operationId)?.receipt).toEqual(originalDeferredReceipts[index]);
        }
        if (joins) {
          // The running turn reads it and its one result ends that turn.
          echo(replacement);
          await wait(() => journal.operationResult(replacement.operationId)?.receipt.status === "delivered");
          expect(journal.operationResult(replacement.operationId)?.receipt.turnId).toBe(incumbent.operationId);
          expect((await host.health()).activeTurnRef).toBe(incumbent.operationId);
        } else {
          queue = newQueue();
          result(); await idle();
          await deliver(replacement);
        }
        expect(JSON.stringify(users()[written]?.message)).toContain(replacement.text);
        for (const [index, command] of deferred.entries()) {
          expect(journal.operationResult(command.operationId)?.receipt).toEqual(originalDeferredReceipts[index]);
          expect(journal.effectBatch(100).find(effect => effect.payload.operationId === command.operationId)?.payload.images ?? [])
            .toEqual(command.images);
          expect(journal.executeOperation(command).replayed).toBe(true);
        }
        result(); await idle();
        expect(users().filter(frame => JSON.stringify(frame.message).includes(replacement.text))).toHaveLength(1);
        for (const command of deferred) {
          await deliver(command); result(); await idle();
          expect(users().filter(frame => JSON.stringify(frame.message).includes(command.text))).toHaveLength(1);
        }
        expect(events.load(host.identity.sessionId).filter(event => event.kind === "turn-ended"
          && event.turnId === incumbent.operationId)).toEqual([expect.objectContaining({ status: "completed" })]);
        expect(child.inputs.filter(frame => frame.type === "control_request")).toHaveLength(0);
      }
      const controls = child.inputs.filter(frame => frame.type === "control_request").length;
      const subsequent = admit("subsequent-image", "interrupt-active"); await deliver(subsequent); result(); await idle();
      expect(child.inputs.filter(frame => frame.type === "control_request")).toHaveLength(controls);
      const receipts = commands.map(command => structuredClone(journal.operationResult(command.operationId)?.receipt));
      for (const command of commands) expect(journal.executeOperation(command).replayed).toBe(true);
      await queue.drain(); expect(users()).toHaveLength(commands.length);
      expect(commands.map(command => journal.operationResult(command.operationId)?.receipt)).toEqual(receipts);
      const reopened = new FileClaudeDeliveryLedger(path.join(directory, "deliveries")).load(host.identity.sessionId);
      for (const command of commands) {
        const row = reopened.find(candidate => candidate.entry.id === command.operationId);
        expect(row).toMatchObject({ engineMessageId: `echo-${command.operationId}`, delivered: true });
        expect(row?.entry.content).toEqual(expect.objectContaining({ text: command.text, images: command.images }));
      }
    } finally { await host.release(); journal.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  /* 2026-10-15: extra instructions sent while a Claude turn ran a tool reached
     the model as "The user doesn't want to proceed with this tool use ... STOP
     what you are doing", because the composer's default `interrupt-active`
     send interrupted the turn first. */
  test.each(["running-tool", "awaiting-permission"] as const)(
"an ordinary operator send to a busy Claude turn arrives as a user message, never an interrupt: %s", async (busy) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-busy-send-"));
      const journal = new RuntimeJournal(path.join(directory, "runtime.sqlite"), { structuredHosts: true });
      const ledger = new FileClaudeDeliveryLedger(path.join(directory, "deliveries"));
      const child = new FakeClaude(new RecordingDeliveryLedger());
      const conversationId = "conversation-busy-send";
      const events = new MemoryEventStore();
      const host = await ClaudeStreamBrokerHost.start({
        cwd: directory, deliveryLedger: ledger, readTranscript: () => [],
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(child, {}),
        eventStore: {
          load: id => events.load(id),
          append: (id, event) => {
            events.append(id, event);
            const projected = projectEngineHostEvent(conversationId, `claude:${id}`, event);
            if (projected) journal.append(projected);
          },
        },
      });
      const queue = new StructuredDeliveryQueue({
        effects: async (kinds?: readonly string[], after?: number) => journal.effectBatch(100, kinds, after),
        status: async (id: string) => journal.operationResult(id)?.receipt ?? null,
        hostClaim: async () => "fixture-owner",
        transition: async (...args: Parameters<RuntimeJournal["transitionOperation"]>) => { journal.transitionOperation(...args); },
      }, () => host, undefined, undefined, undefined, undefined, undefined, undefined, { passBudgetMs: 20 });
      const wait = async (done: () => boolean) => {
        for (let attempt = 0; attempt < 200 && !done(); attempt++) await Bun.sleep(5);
        expect(done()).toBe(true);
      };
      const users = () => child.inputs.filter(frame => frame.type === "user");
      const controls = () => child.inputs.filter(frame => frame.type === "control_request");
      const send = (id: string) => {
        // What the composer's Send posts: no policy chosen, so the default.
        const command = { kind: "send" as const, operationId: id, idempotencyKey: id, conversationId,
          text: `input ${id}`, policy: "interrupt-active" as const, origin: { kind: "operator" as const } };
        journal.executeOperation(command);
        return command;
      };
      const echo = (command: { operationId: string; text: string }) => child.emitJson({ type: "user", isReplay: true,
        session_id: host.identity.sessionId, uuid: `echo-${command.operationId}`,
        message: { role: "user", content: [{ type: "text", text: command.text }] } });
      const result = () => child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId });
      try {
        expect(host.sendWaitsForRunningTurn).toBe(true);
        journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
          conversationId, sessionKey: { engine: "claude", sessionId: host.identity.sessionId }, hostKind: "claude-broker",
          host: "hosted", turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
        } });
        const incumbent = send("incumbent");
        await queue.drain();
        await wait(() => users().length === 1);
        echo(incumbent);
        await wait(() => journal.operationResult(incumbent.operationId)?.receipt.status === "delivered");
        child.emitJson({ type: "assistant", session_id: host.identity.sessionId, message: { id: "msg-tool", role: "assistant",
          content: [{ type: "tool_use", id: "toolu-running", name: "Bash", input: { command: "sleep 60" } }] } });
        if (busy === "awaiting-permission") {
          child.emitJson({ type: "control_request", request_id: "permission-busy",
            request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "sleep 60" }, tool_use_id: "toolu-running" } });
          await Bun.sleep(0);
          expect((await host.health()).pendingAttention).toEqual(["permission-busy"]);
        }

        const extra = send("extra-context");
        for (let pass = 0; pass < 4; pass++) { await queue.drain(); await Bun.sleep(5); }
        // The running tool call is left alone: no interrupt and no permission answer.
        expect(controls()).toEqual([]);
        expect(child.inputs.filter(frame => frame.type === "control_response")).toEqual([]);
        expect((await host.health()).activeTurnRef).toBe(incumbent.operationId);
        if (busy === "running-tool") {
          /* 2026-11-10: a stage's turn lasts as long as the stage, and the
             operator's message waited for all of it. The message is written
             while the tool runs and a second one waits for the first's echo. */
          expect(users()).toHaveLength(2);
          expect(users()[1]).toMatchObject({ type: "user", message: { role: "user", content: [{ type: "text", text: extra.text }] } });
          expect(journal.operationResult(extra.operationId)?.receipt.status).toBe("delivering");
          const second = send("second-context");
          for (let pass = 0; pass < 3; pass++) { await queue.drain(); await Bun.sleep(5); }
          expect(users()).toHaveLength(2);
          expect(journal.operationResult(second.operationId)?.receipt.status).toBe("queued");
          // The tool ends, the turn reads the message and carries on.
          child.emitJson({ type: "user", session_id: host.identity.sessionId, message: { role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu-running", content: "done", is_error: false }] } });
          echo(extra);
          await wait(() => journal.operationResult(extra.operationId)?.receipt.status === "delivered");
          expect(journal.operationResult(extra.operationId)?.receipt.turnId).toBe(incumbent.operationId);
          expect((await host.health()).activeTurnRef).toBe(incumbent.operationId);
          expect(events.load(host.identity.sessionId).filter(event => event.kind === "turn-ended")).toEqual([]);
          // The second message is written next; this turn ends before reading
          // it, so it starts the next turn.
          await wait(() => { void queue.drain(); return users().length === 3; });
          result();
          await wait(() => events.load(host.identity.sessionId).some(event => event.kind === "turn-ended"));
          expect(events.load(host.identity.sessionId).filter(event => event.kind === "turn-ended"))
            .toEqual([expect.objectContaining({ turnId: incumbent.operationId, status: "completed" })]);
          expect((await host.health()).activeTurnRef).toBe(second.operationId);
          echo(second);
          await wait(() => journal.operationResult(second.operationId)?.receipt.status === "delivered");
          expect(journal.operationResult(second.operationId)?.receipt.turnId).toBe(second.operationId);
          result();
          await wait(() => events.load(host.identity.sessionId).filter(event => event.kind === "turn-ended").length === 2);
          // No turn is left behind for an input the earlier turn already read.
          expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
          expect(controls()).toEqual([]);
          expect(users()).toHaveLength(3);
          return;
        }
        expect(users()).toHaveLength(1);
        expect(journal.operationResult(extra.operationId)?.receipt.status).toBe("queued");

        if (busy === "awaiting-permission") {
          const answer = host.answer("permission-busy", { behavior: "allow" });
          child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "permission-busy", response: { behavior: "allow" } } });
          await answer;
        }
        child.emitJson({ type: "user", session_id: host.identity.sessionId, message: { role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu-running", content: "done", is_error: false }] } });
        result();
        await wait(() => events.load(host.identity.sessionId).some(event => event.kind === "turn-ended"));
        expect(events.load(host.identity.sessionId).filter(event => event.kind === "turn-ended"))
          .toEqual([expect.objectContaining({ turnId: incumbent.operationId, status: "completed" })]);

        await queue.drain();
        await wait(() => users().length === 2);
        expect(users()[1]).toMatchObject({ type: "user", message: { role: "user", content: [{ type: "text", text: extra.text }] } });
        echo(extra);
        await wait(() => journal.operationResult(extra.operationId)?.receipt.status === "delivered");
        expect(journal.operationResult(extra.operationId)?.receipt.turnId).toBe(extra.operationId);
        expect(controls()).toEqual([]);

        // The Stop control still interrupts the turn the message started.
        journal.executeOperation({ kind: "interrupt", operationId: "stop", idempotencyKey: "stop", conversationId,
          turnId: extra.operationId });
        await queue.drain();
        await wait(() => controls().length === 1);
        expect(controls()[0]?.request).toEqual({ subtype: "interrupt" });
        child.emitJson({ type: "control_response", response: { subtype: "success", request_id: controls()[0]!.request_id } });
        child.emitJson({ type: "result", subtype: "error_during_execution", session_id: host.identity.sessionId });
        await wait(() => events.load(host.identity.sessionId).some(event => event.kind === "turn-ended"
          && event.turnId === extra.operationId));
        expect(events.load(host.identity.sessionId).filter(event => event.kind === "turn-ended" && event.turnId === extra.operationId))
          .toEqual([expect.objectContaining({ status: "interrupted" })]);
        expect(users()).toHaveLength(2);
      } finally { await host.release(); journal.close(); fs.rmSync(directory, { recursive: true, force: true }); }
    });

  test("a queued input's confirmation budget starts with its own turn", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      eventStore: new MemoryEventStore(),
      deliveryLedger: ledger,
      requestTimeoutMs: 40,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const sessionId = host.identity.sessionId;
    try {
      const running = host.send({ id: "running", text: "work" });
      child.emitJson({ type: "user", isReplay: true, session_id: sessionId, uuid: "user-work", message: { role: "user", content: [{ type: "text", text: "work" }] } });
      await running;
      let settled: string | null = null;
      const queued = host.send({ id: "queued", text: "next" });
      queued.then(() => { settled = "delivered"; }, () => { settled = "timed-out"; });
      await Bun.sleep(120);
      expect(settled).toBeNull();
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId });
      expect((await host.health()).activeTurnRef).toBe("queued");
      await expect(queued).rejects.toThrow("delivery confirmation timed out");
      expect(child.inputs.filter(input => input.type === "user")).toHaveLength(2);
      await expect(host.send({ id: "queued", text: "next" })).rejects.toThrow("delivery confirmation timed out");
      expect(child.inputs.filter(input => input.type === "user")).toHaveLength(2);
    } finally {
      await host.release();
    }
  });

  test("queues ordinary active-turn sends and resumes the same durable session", async () => {
    const ledger = new RecordingDeliveryLedger();
    const eventStore = new MemoryEventStore();
    const firstChild = new FakeClaude(ledger);
    const first = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      eventStore,
      deliveryLedger: ledger,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(firstChild, {}),
    });
    const sessionId = first.identity.sessionId;
    const firstSend = first.send({ id: "first", text: "one" });
    firstChild.emitJson({ type: "user", isReplay: true, session_id: sessionId, uuid: "user-one", message: { role: "user", content: [{ type: "text", text: "one" }] } });
    expect(await firstSend).toEqual({ outcome: "turn-started", turnId: "first" });
    const secondSend = first.send({ id: "second", text: "two" });
    const duplicateSecond = first.send({ id: "second", text: "two" });
    expect(firstChild.inputs.filter((input) => input.type === "user")).toHaveLength(2);
    firstChild.emitJson({ type: "result", subtype: "success", session_id: sessionId });
    expect((await first.health()).activeTurnRef).toBe("second");
    firstChild.emitJson({ type: "user", isReplay: true, session_id: sessionId, uuid: "user-two", message: { role: "user", content: [{ type: "text", text: "two" }] } });
    expect(await secondSend).toEqual({ outcome: "queued-next-turn", turnId: "second" });
    expect(await duplicateSecond).toEqual({ outcome: "queued-next-turn", turnId: "second" });
    firstChild.emitJson({ type: "result", subtype: "success", session_id: sessionId });
    await first.release();

    const replacementChild = new FakeClaude(ledger);
    const captured: { args?: string[] } = {};
    const replacement = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      eventStore,
      deliveryLedger: ledger,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(replacementChild, captured),
    });
    expect(captured.args).toContain("--resume");
    expect(captured.args?.at(captured.args.indexOf("--resume") + 1)).toBe(sessionId);
    expect(await replacement.send({ id: "second", text: "two" })).toEqual({ outcome: "queued-next-turn", turnId: "second" });
    expect(replacementChild.inputs).toHaveLength(0);
    await replacement.release();
  });

  test("retries a ledgered pre-actuation entry and confirms an actuated entry from transcript", async () => {
    const pendingLedger = new RecordingDeliveryLedger();
    const pendingEntry: QueueEntry = {
      id: "pending",
      text: "retry me",
      expectedTurnId: "turn-before-crash",
    };
    pendingLedger.recordQueued("pending-session", pendingEntry, "queued-next-turn");
    const pendingChild = new FakeClaude(pendingLedger);
    const pending = await ClaudeStreamBrokerHost.adopt("pending-session", {
      cwd: "/repo",
      deliveryLedger: pendingLedger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(pendingChild, {}),
    });
    expect((await pending.health()).activeTurnRef).toBeNull();
    const retried = pending.send(pendingEntry);
    pendingChild.emitJson({ type: "user", isReplay: true, session_id: "pending-session", uuid: "retried-user", message: { role: "user", content: [{ type: "text", text: "retry me" }] } });
    expect(await retried).toEqual({ outcome: "queued-next-turn", turnId: "pending" });
    expect(pendingChild.inputs.filter((input) => input.type === "user")).toHaveLength(1);
    await pending.release();

    const confirmedLedger = new RecordingDeliveryLedger();
    confirmedLedger.recordQueued("confirmed-session", { id: "confirmed", text: "already sent" }, "turn-started");
    const confirmedChild = new FakeClaude(confirmedLedger);
    const confirmed = await ClaudeStreamBrokerHost.adopt("confirmed-session", {
      cwd: "/repo",
      deliveryLedger: confirmedLedger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [{ text: "already sent", uuid: "transcript-user", timestamp: new Date().toISOString() }],
      spawnProcess: fakeSpawn(confirmedChild, {}),
    });
    expect(await confirmed.send({ id: "confirmed", text: "already sent" })).toEqual({ outcome: "turn-started", turnId: "confirmed" });
    expect(confirmedChild.inputs).toHaveLength(0);
    expect(confirmedLedger.order).toContain("confirmed:confirmed");
    await confirmed.release();
  });

  test("adoption leaves a same-text turn unassigned until one operation has bound evidence", async () => {
    const sessionId = "ambiguous-adoption-session";
    const ledger = new RecordingDeliveryLedger();
    ledger.recordQueued(sessionId, { id: "ambiguous-A", text: "same text" }, "turn-started");
    ledger.recordQueued(sessionId, { id: "ambiguous-B", text: "same text" }, "turn-started");
    ledger.confirmDelivered(sessionId, "ambiguous-B", "only-canonical-user", "operation-bound");
    const child = new FakeClaude(ledger);
    const adopted = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [{ text: "same text", uuid: "only-canonical-user", timestamp: new Date().toISOString() }],
      spawnProcess: fakeSpawn(child, {}),
    });
    expect(ledger.load(sessionId).map(({ delivered }) => delivered)).toEqual([false, true]);
    expect(await adopted.send({ id: "ambiguous-B", text: "same text" })).toEqual({ outcome: "turn-started", turnId: "ambiguous-B" });
    expect(child.inputs).toHaveLength(0);
    expect(ledger.load(sessionId).find((state) => state.entry.id === "ambiguous-A")?.delivered).toBeFalse();
    await adopted.release();
  });

  test("restart transcript reconciliation confirms a provider-transcoded image delivery", async () => {
    const sessionId = "confirmed-image-session";
    const content = structuredContent("reconcile image", [IMAGE_REF]);
    const ledger = new RecordingDeliveryLedger();
    ledger.recordQueued(sessionId, { id: "confirmed-image", ...content }, "turn-started");
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readImage: () => IMAGE_BYTES,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [{
        text: content.content.text,
        contentDigest: structuredContent(content.content.text, [{
          sha256: "b".repeat(64),
          mime: "image/jpeg",
          bytes: 25,
        }]).contentDigest,
        imageCount: 1,
        uuid: "transcript-image-user",
        timestamp: new Date().toISOString(),
      }],
      spawnProcess: fakeSpawn(child, {}),
    });

    expect(await host.send({ id: "confirmed-image", ...content })).toEqual({
      outcome: "turn-started",
      turnId: "confirmed-image",
    });
    expect(child.inputs).toHaveLength(0);
    expect(ledger.order).toContain("confirmed:confirmed-image");
    await host.release();
  });

  test("rejects a changed payload before retrying an undelivered ledger entry", async () => {
    const sessionId = "immutable-pending-session";
    const ledger = new RecordingDeliveryLedger();
    ledger.recordQueued(sessionId, { id: "immutable-entry", text: "original" }, "turn-started");
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });

    await expect(host.send({ id: "immutable-entry", text: "changed" })).rejects.toThrow("different payload");
    expect(child.inputs.filter((input) => input.type === "user")).toHaveLength(0);
    await host.release();
  });

  test("rejects changed queue fields for an entry already confirmed delivered", async () => {
    const sessionId = "immutable-delivered-session";
    const original: QueueEntry = { id: "immutable-entry", text: "original", expectedTurnId: null };
    const ledger = new RecordingDeliveryLedger();
    ledger.recordQueued(sessionId, original, "turn-started");
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [{ text: "original", uuid: "original-user", timestamp: new Date().toISOString() }],
      spawnProcess: fakeSpawn(child, {}),
    });

    await expect(host.send({ ...original, text: "changed" })).rejects.toThrow("different payload");
    await expect(host.send({ ...original, expectedTurnId: "changed-turn" })).rejects.toThrow("different payload");
    expect(await host.send(original)).toEqual({ outcome: "turn-started", turnId: "immutable-entry" });
    expect(child.inputs).toHaveLength(0);
    await host.release();
  });

  test("a confirmed delivery keeps no message body in memory and still answers its resend", async () => {
    const sessionId = "settled-body-session";
    const original: QueueEntry = { id: "settled-entry", text: `long body ${"x".repeat(20_000)}`, expectedTurnId: null };
    const ledger = new RecordingDeliveryLedger();
    ledger.recordQueued(sessionId, original, "turn-started");
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [{ text: original.text!, uuid: "settled-user", timestamp: new Date().toISOString() }],
      spawnProcess: fakeSpawn(child, {}),
    });

    const held = (host as unknown as { deliveries: ClaudeDeliveryState[] }).deliveries.find(delivery => delivery.entry.id === "settled-entry");
    expect(held).toMatchObject({ delivered: true, confirmation: "inferred", engineMessageId: "settled-user" });
    expect(JSON.stringify(held).length).toBeLessThan(1_000);
    expect(await host.send(original)).toEqual({ outcome: "turn-started", turnId: "settled-entry" });
    await expect(host.send({ ...original, text: "changed" })).rejects.toThrow("different payload");
    expect(child.inputs.filter((input) => input.type === "user")).toHaveLength(0);
    await host.release();
  });

  test("host loss rejects an unconfirmed send and leaves retry ownership for adoption", async () => {
    const ledger = new RecordingDeliveryLedger();
    const eventStore = new MemoryEventStore();
    const firstChild = new FakeClaude(ledger);
    const first = await ClaudeStreamBrokerHost.adopt("retry-session", {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(firstChild, {}),
    });
    const unconfirmed = first.send({ id: "retry-entry", text: "retry after crash" });
    firstChild.emit("close", 1, null);
    await expect(unconfirmed).rejects.toThrow("Claude child exited");
    await first.release();

    const replacementChild = new FakeClaude(ledger);
    const replacement = await ClaudeStreamBrokerHost.adopt("retry-session", {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(replacementChild, {}),
    });
    const retried = replacement.send({ id: "retry-entry", text: "retry after crash" });
    expect(replacementChild.inputs.filter((input) => input.type === "user")).toHaveLength(1);
    replacementChild.emitJson({ type: "user", isReplay: true, session_id: "retry-session", uuid: "retry-user", message: { role: "user", content: [{ type: "text", text: "retry after crash" }] } });
    expect(await retried).toEqual({ outcome: "turn-started", turnId: "retry-entry" });
    await replacement.release();
  });

  test("a missing replay confirmation keeps the incumbent alive and preserves adoption evidence", async () => {
    const ledger = new RecordingDeliveryLedger();
    const eventStore = new MemoryEventStore();
    const firstChild = new FakeClaude(ledger);
    const first = await ClaudeStreamBrokerHost.adopt("timeout-session", {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore,
      requestTimeoutMs: 5,
      shutdownGraceMs: 5,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(firstChild, {}),
    });

    await expect(first.send({ id: "timeout-entry", text: "retry after timeout" }))
      .rejects.toThrow("delivery confirmation timed out");
    expect((await first.health()).status).toBe("active");
    expect(firstChild.signals).toEqual([]);
    expect(ledger.load("timeout-session")).toContainEqual(expect.objectContaining({
      entry: expect.objectContaining({ id: "timeout-entry", content: { text: "retry after timeout", images: [] } }),
      delivered: false,
    }));
    await first.release();

    const replacementChild = new FakeClaude(ledger);
    const replacement = await ClaudeStreamBrokerHost.adopt("timeout-session", {
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore,
      requestTimeoutMs: 1_000,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(replacementChild, {}),
    });
    const retried = replacement.send({ id: "timeout-entry", text: "retry after timeout" });
    replacementChild.emitJson({
      type: "user",
      isReplay: true,
      session_id: "timeout-session",
      uuid: "retry-timeout-user",
      message: { role: "user", content: [{ type: "text", text: "retry after timeout" }] },
    });
    expect(await retried).toEqual({ outcome: "turn-started", turnId: "timeout-entry" });
    await replacement.release();
  });

  test("managed Claude adoption uses its credential home and transcript root", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-managed-claude-host-"));
    const configDir = path.join(directory, "account");
    const projectsDir = path.join(configDir, "projects");
    const sessionId = "managed-session";
    const transcript = path.join(projectsDir, "-repo", `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({
      type: "user",
      timestamp: new Date().toISOString(),
      uuid: "managed-user",
      message: { role: "user", content: [{ type: "text", text: "managed prompt" }] },
    })}\n`);
    const ledger = new RecordingDeliveryLedger();
    ledger.recordQueued(sessionId, { id: "managed-entry", text: "managed prompt" }, "turn-started");
    const child = new FakeClaude(ledger);
    const captured: { options?: SpawnOptionsWithoutStdio } = {};
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      claudeConfigDir: configDir,
      claudeProjectsDir: projectsDir,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH,
        ANTHROPIC_API_KEY: "must-" + "not-cross",
        CLAUDE_CODE_OAUTH_TOKEN: "must-" + "not-cross",
      },
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, captured),
    });
    expect(captured.options?.env).toEqual({
      NODE_ENV: "test",
      PATH: process.env.PATH,
      CLAUDE_CONFIG_DIR: configDir,
      ...agentSandboxEnv(configDir),
      [STRUCTURED_HOST_STAMP_ENV]: structuredHostStamp(),
    });
    expect(await host.send({ id: "managed-entry", text: "managed prompt" })).toEqual({ outcome: "turn-started", turnId: "managed-entry" });
    expect(child.inputs.filter(input => input.type === "user")).toHaveLength(0);
    await host.release();
  });

  test.each(["given", "real"])("resume through a symlink reconciles a transcript encoded from the %s cwd", async (form) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-symlink-resume-"));
    let host: ClaudeStreamBrokerHost | undefined;
    try {
      const real = path.join(directory, "disk", "repository-pipeline");
      const link = path.join(directory, "Projects");
      fs.mkdirSync(real, { recursive: true });
      fs.symlinkSync(path.dirname(real), link, "junction");
      const cwd = path.join(link, "repository-pipeline");
      const projects = path.join(directory, "home", ".claude", "projects");
      const sessionId = "symlink-resume-session";
      const recorded = form === "real" ? fs.realpathSync.native(cwd) : cwd;
      const transcript = path.join(projects, recorded.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, JSON.stringify({
        type: "user", cwd: recorded, uuid: "delivered-user", timestamp: "2026-09-30T18:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "already delivered" }] },
      }) + "\n");
      const ledger = new RecordingDeliveryLedger();
      ledger.recordQueued(sessionId, { id: "pending-entry", text: "already delivered" }, "turn-started");
      const child = new FakeClaude(ledger);
      host = await ClaudeStreamBrokerHost.adopt(sessionId, {
        cwd, claudeProjectsDir: projects, deliveryLedger: ledger, eventStore: new MemoryEventStore(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(child, {}),
      });
      expect(ledger.load(sessionId).filter((delivery) => delivery.delivered)).toHaveLength(1);
      expect(child.inputs).toHaveLength(0);
    } finally {
      await host?.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("adopts a resume successor whose transcript carries a tool-result user turn with a pending delivery", async () => {
    /* Production #389: the real Claude transcript for any tool-using turn ends
       with a `user` role message that carries only a `tool_result` block — no
       text, no image. Reconciling a pending delivery against that turn parsed
       an empty content digest and threw "message content is required" inside
       adopt(), failing the resume-successor spawn. Because the spawn carries a
       session id, the runtime kept the placeholder host=registering with a null
       artifactPath, so every UI/MCP send rejected no-claim forever. */
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-toolresult-adopt-"));
    try {
      const projectsDir = path.join(directory, "projects");
      const sessionId = "toolresult-resume-session";
      const transcript = path.join(projectsDir, "-repo", `${sessionId}.jsonl`);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, [
        JSON.stringify({
          type: "user",
          uuid: "toolresult-user-text",
          timestamp: "2026-07-20T20:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "run the privacy-safe tool" }] },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "toolresult-assistant",
          timestamp: "2026-07-20T20:00:01.000Z",
          message: { role: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: {} }] },
        }),
        JSON.stringify({
          type: "user",
          uuid: "toolresult-user-result",
          timestamp: "2026-07-20T20:00:02.000Z",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "done" }] },
        }),
      ].join("\n") + "\n");
      const beforeTranscript = fs.readFileSync(transcript);

      const ledger = new RecordingDeliveryLedger();
      ledger.recordQueued(sessionId, { id: "pending-entry", text: "resend after recovery" }, "turn-started");
      const child = new FakeClaude(ledger);
      const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
        cwd: "/repo",
        claudeProjectsDir: projectsDir,
        deliveryLedger: ledger,
        eventStore: new MemoryEventStore(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        spawnProcess: fakeSpawn(child, {}),
      });

      /* Adoption survives the empty tool-result turn, the pending delivery is
         not falsely confirmed, and the transcript bytes are untouched. */
      expect((await host.health()).status).toBe("idle");
      expect(ledger.load(sessionId).filter((delivery) => delivery.delivered)).toHaveLength(0);
      expect(fs.readFileSync(transcript)).toEqual(beforeTranscript);

      /* The held message still actuates exactly once against the resumed host. */
      const delivered = host.send({ id: "pending-entry", text: "resend after recovery" });
      await Bun.sleep(0);
      child.emitJson({
        type: "user",
        session_id: sessionId,
        uuid: "resend-echo",
        message: { role: "user", content: [{ type: "text", text: "resend after recovery" }] },
      });
      expect(await delivered).toEqual({ outcome: "turn-started", turnId: "pending-entry" });
      expect(child.inputs.filter((input) => input.type === "user")).toHaveLength(1);
      expect(ledger.load(sessionId).filter((delivery) => delivery.delivered)).toHaveLength(1);
      await host.release();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("uses explicit control messages for interrupt and attention answers", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const sent = host.send({ id: "active", text: "work" });
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "active-user", message: { role: "user", content: [{ type: "text", text: "work" }] } });
    await sent;
    const interrupted = host.interrupt("active");
    const request = child.inputs.find((input) => input.type === "control_request")!;
    expect(request.request).toEqual({ subtype: "interrupt" });
    child.emitJson({ type: "control_response", response: { subtype: "success", request_id: request.request_id } });
    await interrupted;
    const terminalEvents = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    child.emitJson({ type: "result", subtype: "error_during_execution", session_id: host.identity.sessionId });
    expect(await nextEvent(terminalEvents)).toMatchObject({ kind: "turn-ended", turnId: "active", status: "interrupted" });

    child.emitJson({ type: "control_request", request_id: "permission-one", request: { subtype: "can_use_tool", tool_name: "Bash" } });
    await Bun.sleep(0);
    expect((await host.health()).pendingAttention).toEqual(["permission-one"]);
    const answer = host.answer("permission-one", { behavior: "deny" });
    expect(child.inputs.at(-1)).toEqual({
      type: "control_response",
      response: { subtype: "success", request_id: "permission-one", response: { behavior: "deny" } },
    });
    expect((await host.health()).pendingAttention).toEqual(["permission-one"]);
    child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "permission-one", response: { behavior: "deny" } } });
    await answer;
    expect((await host.health()).pendingAttention).toEqual([]);

    child.emitJson({ type: "control_request", request_id: "permission-two", request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/repo/a.txt", content: "hello" } } });
    await Bun.sleep(0);
    const allowed = host.answer("permission-two", { behavior: "allow" });
    expect(child.inputs.at(-1)).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "permission-two",
        response: { behavior: "allow", updatedInput: { file_path: "/repo/a.txt", content: "hello" } },
      },
    });
    child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "permission-two", response: { behavior: "allow" } } });
    await allowed;

    child.emitJson({ type: "control_request", request_id: "question-one", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Continue?" }] } } });
    await Bun.sleep(0);
    const question = host.answer("question-one", { behavior: "allow", updatedInput: { answers: { "Continue?": "Yes" } } });
    expect(child.inputs.at(-1)).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "question-one",
        response: {
          behavior: "allow",
          updatedInput: { questions: [{ question: "Continue?" }], answers: { "Continue?": "Yes" } },
        },
      },
    });
    child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "question-one", response: { behavior: "allow" } } });
    await question;
    await host.release();
  });

  test("reports pending permission requests and the provider retry it announced (#2215)", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const sent = host.send({ id: "turn-retry", text: "begin" });
    child.emitJson({ type: "system", subtype: "init", session_id: host.identity.sessionId, apiKeySource: "none", model: "claude-test" });
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "user-retry", message: { role: "user", content: [{ type: "text", text: "begin" }] } });
    await sent;

    /* The CLI's own retry frame is the provider evidence; the next output clears it. */
    const before = Date.now();
    child.emitJson({ type: "system", subtype: "api_retry", session_id: host.identity.sessionId, attempt: 1, max_retries: 10, retry_delay_ms: 30_000, error_status: 429, error: "rate_limit" });
    await Bun.sleep(0);
    const retrying = (await host.health()).providerRetry!;
    expect(retrying).toMatchObject({ status: 429, error: "rate_limit" });
    expect(Date.parse(retrying.retryAt) - Date.parse(retrying.at)).toBe(30_000);
    expect(Date.parse(retrying.at)).toBeGreaterThanOrEqual(before - 1);

    const cursor = (await host.health()).eventCursor;
    child.emitJson({ type: "keep_alive" });
    expect(await host.health()).toMatchObject({ eventCursor: cursor, providerRetry: retrying, activeTurnRef: "turn-retry" });

    child.emitJson({ type: "control_request", request_id: "permission-safety", request: {
      subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf $R/*.json" },
      decision_reason: "Dangerous rm operation on possibly-empty variable path: $R/*.json", decision_reason_type: "safetyCheck",
    } });
    child.emitJson({ type: "control_request", request_id: "question", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Continue?" }] }, tool_use_id: "toolu_question" } });
    await Bun.sleep(0);
    const pending = await host.health();
    expect(pending.providerRetry).toBeNull();
    expect(pending.pendingAttention).toEqual(["permission-safety", "question"]);
    /* The question is bound to the transcript tool use it answers; a permission is not. */
    expect(pending.pendingToolUses).toEqual([{ id: "question", toolUseId: "toolu_question" }]);
    expect(pending.pendingQuestions).toEqual([{
      id: "question", toolUseId: "toolu_question", tool: "AskUserQuestion", questions: [{ prompt: "Continue?", options: [] }], since: expect.any(String),
    }]);
    // Exercise the production serializer and the reader used after a restart.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-question-registry-"));
    const filename = path.join(directory, "registry.json");
    const registry = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
    const key = { engine: "claude" as const, sessionId: host.identity.sessionId };
    registry.upsert({ key, artifactPath: path.join(directory, "worker.jsonl"), cwd: directory,
      accountId: null, status: "live", host: null, structuredHost: claudeHostColumns(pending, 1),
      claimEpoch: 1, claimOwner: null, pendingAction: null });
    const reopened = new AgentRegistry(filename, undefined, undefined, { sqliteMode: "off" });
    expect(reopened.readOnlySnapshot().entries[`claude:${key.sessionId}`]?.structuredHost?.pendingQuestions)
      .toEqual(pending.pendingQuestions);
    /* The question is the transcript's to surface; only the permission is listed. */
    expect(pending.pendingPermissions).toEqual([{
      id: "permission-safety",
      tool: "Bash",
      command: "rm -rf $R/*.json",
      reason: "Dangerous rm operation on possibly-empty variable path: $R/*.json",
      reasonType: "safetyCheck",
      since: expect.any(String),
    }]);

    child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId, result: "done" });
    await Bun.sleep(0);
    expect((await host.health()).pendingPermissions).toEqual([]);
    child.emitJson({ type: "control_cancel_request", request_id: "question" });
    await Bun.sleep(0);
    expect((await host.health()).pendingToolUses).toBeUndefined();
    expect((await host.health()).pendingQuestions).toEqual([]);
    await host.release();
  });

  test("retires control attention from response acknowledgements and cancellations", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      requestTimeoutMs: 1_000,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
    });

    child.emitJson({ type: "control_request", request_id: "answered-request", request: { subtype: "can_use_tool" } });
    await Bun.sleep(0);
    const answeredCursor = (await host.health()).eventCursor;
    const answeredEvents = host.attach(answeredCursor)[Symbol.asyncIterator]();
    const answered = host.answer("answered-request", { behavior: "deny" });
    await Bun.sleep(0);
    expect((await host.health()).pendingAttention).toEqual(["answered-request"]);
    expect((await host.health()).eventCursor).toBe(answeredCursor);
    child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "answered-request", response: { behavior: "deny" } } });
    await answered;
    expect(await nextEvent(answeredEvents)).toMatchObject({
      kind: "attention-resolved",
      id: "answered-request",
      resolution: "answered",
    });

    child.emitJson({ type: "control_request", request_id: "cancelled-request", request: { subtype: "can_use_tool" } });
    await Bun.sleep(0);
    const cancelledEvents = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    const cancelledAnswer = host.answer("cancelled-request", { behavior: "deny" });
    child.emitJson({ type: "control_cancel_request", request_id: "cancelled-request" });
    await expect(cancelledAnswer).rejects.toThrow("cancelled before answer confirmation");
    expect(await nextEvent(cancelledEvents)).toMatchObject({
      kind: "attention-resolved",
      id: "cancelled-request",
      resolution: "server-resolved",
    });
    expect((await host.health()).pendingAttention).toEqual([]);
    await host.release();
  });

  test("a turn ending retires the question it left unanswered (#765)", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      requestTimeoutMs: 1_000,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(child, {}),
    });

    const receipt = host.send({ id: "turn-one", text: "go" });
    await Bun.sleep(0);
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "user-one", message: { role: "user", content: [{ type: "text", text: "go" }] } });
    expect(await receipt).toEqual({ outcome: "turn-started", turnId: "turn-one" });

    child.emitJson({ type: "control_request", request_id: "question-open", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Continue?" }] } } });
    await Bun.sleep(0);
    expect((await host.health()).pendingAttention).toEqual(["question-open"]);

    const events = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    const unconfirmedAnswer = host.answer("question-open", { behavior: "deny" });
    /* The operator interrupted instead of answering: Claude cuts the turn with
       a bare `result` and never sends `control_cancel_request` for the
       question it abandoned. The request died with the turn, so the broker
       must retire it — this is the card that used to stay pinned forever. */
    child.emitJson({ type: "result", subtype: "interrupted", session_id: host.identity.sessionId });
    await expect(unconfirmedAnswer).rejects.toThrow("expired with its turn");
    expect(await nextEvent(events)).toMatchObject({ kind: "turn-ended", turnId: "turn-one", status: "interrupted" });
    expect(await nextEvent(events)).toMatchObject({
      kind: "attention-resolved",
      id: "question-open",
      resolution: "turn-ended",
    });
    expect((await host.health()).pendingAttention).toEqual([]);
    expect((await host.health()).status).toBe("idle");
    await host.release();
  });

  test("does not repeat a completed assistant message after partial deltas", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const sent = host.send({ id: "partial", text: "reply" });
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "partial-user", message: { role: "user", content: [{ type: "text", text: "reply" }] } });
    await sent;
    const events = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    for (const text of ["ACK", "-", "150"]) {
      child.emitJson({ type: "stream_event", session_id: host.identity.sessionId, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    }
    child.emitJson({ type: "assistant", session_id: host.identity.sessionId, message: { role: "assistant", content: [{ type: "text", text: "ACK-150" }] } });
    child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId });
    expect(await nextEvent(events)).toMatchObject({ kind: "delta", text: "ACK" });
    expect(await nextEvent(events)).toMatchObject({ kind: "delta", text: "-" });
    expect(await nextEvent(events)).toMatchObject({ kind: "delta", text: "150" });
    expect(await nextEvent(events)).toMatchObject({ kind: "item", phase: "completed" });
    await host.release();
  });

  test("issue 1100: a tool-result user message keeps only the call identity and outcome on the wire", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const sent = host.send({ id: "tools", text: "run it" });
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "tools-user", message: { role: "user", content: [{ type: "text", text: "run it" }] } });
    await sent;
    const events = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    child.emitJson({
      type: "assistant",
      session_id: host.identity.sessionId,
      uuid: "tools-call",
      message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_ok", name: "Read", input: { file_path: "/repo/a.ts" } },
        { type: "tool_use", id: "toolu_bad", name: "Bash", input: { command: "exit 1" } },
      ] },
    });
    child.emitJson({
      type: "user",
      session_id: host.identity.sessionId,
      uuid: "tools-results",
      message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_ok", content: [{ type: "text", text: "secret-looking file body" }] },
        { type: "tool_result", tool_use_id: "toolu_bad", is_error: true, content: "exit code 1" },
      ] },
    });
    child.emitJson({ type: "result", subtype: "success", session_id: host.identity.sessionId });
    /* The call record passes through whole (the live turn projects its tool_use blocks). */
    expect(await nextEvent(events)).toMatchObject({
      kind: "item",
      phase: "completed",
      item: { type: "assistant", uuid: "tools-call", message: { content: [{ type: "tool_use", id: "toolu_ok" }, { type: "tool_use", id: "toolu_bad" }] } },
    });
    /* The result record carries identity + outcome only: no result body crosses. */
    const results = await nextEvent(events);
    expect(results).toMatchObject({ kind: "item", phase: "completed", item: { type: "user", uuid: "tools-results" } });
    const content = ((results as { item: { message: { content: unknown[] } } }).item.message.content);
    expect(content).toEqual([
      { type: "tool_result", tool_use_id: "toolu_ok" },
      { type: "tool_result", tool_use_id: "toolu_bad", is_error: true },
    ]);
    expect(JSON.stringify(results)).not.toContain("secret-looking");
    expect(await nextEvent(events)).toMatchObject({ kind: "turn-ended", status: "completed" });
    await host.release();
  });

  test("requires subscription OAuth before spawning", async () => {
    let spawned = false;
    await expect(ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      readAuthStatus: () => ({ loggedIn: true, authMethod: "apiKey", subscriptionType: null }),
      spawnProcess: () => {
        spawned = true;
        throw new Error("unexpected spawn");
      },
    })).rejects.toThrow("requires a claude.ai subscription login");
    expect(spawned).toBeFalse();
  });

  test("keeps structured hosting enabled unless the rollback switch is explicit", async () => {
    const freshStart = () => {
      const ledger = new RecordingDeliveryLedger();
      const child = new FakeClaude(ledger);
      return {
        child,
        options: {
          cwd: "/repo",
          deliveryLedger: ledger,
          eventStore: new MemoryEventStore(),
          readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
          readTranscript: () => [],
          spawnProcess: fakeSpawn(child, {}),
        },
      };
    };

    for (const rollback of ["0", "false", "off", "no"]) {
      const env = { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: rollback } as const;
      expect(structuredHostsEnabled(env)).toBeFalse();
      const { child, options } = freshStart();
      await expect(startClaudeStructuredHost(options, env)).rejects.toThrow("structured hosts are disabled");
      expect(child.sessionId).toBe("");
    }

    for (const env of [
      { NODE_ENV: "test" },
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "true" },
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    ] as const) {
      expect(structuredHostsEnabled(env)).toBeTrue();
      const { child, options } = freshStart();
      const host = await startClaudeStructuredHost(options, env);
      expect(child.sessionId).toBe(host.identity.sessionId);
      await host.release();
    }
  });

  test("boot re-host resumes Claude with a relaunched Viewer MCP connector (#1346)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-adoption-"));
    const accountHome = path.join(directory, "claude-home");
    fs.mkdirSync(accountHome, { recursive: true });
    fs.writeFileSync(path.join(accountHome, ".claude.json"), JSON.stringify({
      mcpServers: {
        viewer: { type: "stdio", command: "bun", args: ["bin/mcp-server.mjs"] },
      },
    }));
    const registryPath = path.join(directory, "agent-registry.json");
    const registry = new AgentRegistry(registryPath);
    const sessionId = "adopted-claude-session";
    registry.upsert({
      key: { engine: "claude", sessionId },
      artifactPath: `/sessions/${sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:old",
        process: null,
        eventCursor: 4,
        protocolVersion: "2.1.196",
        writerClaimEpoch: 2,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 2,
      claimOwner: null,
      pendingAction: null,
    });
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const adopted = await adoptClaudeRegistryHosts(
      registry,
      () => ({
        cwd: "/repo",
        claudeConfigDir: accountHome,
        mcpStatePath: path.join(accountHome, ".claude.json"),
        mcpServers: ["viewer"],
        env: {
          NODE_ENV: "test",
          LLV_STATE_DIR: "fixture-state",
          LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
          LLV_VIEWER_PORT: "8898",
        },
        deliveryLedger: ledger,
        eventStore: new MemoryEventStore(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.197" }),
        readTranscript: () => [],
        spawnProcess: fakeSpawn(child, captured),
      }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );
    expect(adopted).toHaveLength(1);
    expect(captured.args).toContain("--resume");
    const mcpConfigPath = captured.args![captured.args!.indexOf("--mcp-config") + 1]!;
    expect(JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"))).toEqual({
      mcpServers: {
        viewer: { type: "stdio", command: "bun", args: ["bin/mcp-server.mjs"], env: viewerMcpServerEnv() },
      },
    });
    expect(captured.options?.env).toMatchObject({
      LLV_STATE_DIR: agentSandboxEnv(captured.options?.env?.CLAUDE_CONFIG_DIR).LLV_STATE_DIR,
      LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
      LLV_VIEWER_PORT: "8898",
    });
    expect(registry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
      status: "idle",
      claimEpoch: 3,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:4195150",
        eventCursor: 5,
        protocolVersion: "2.1.197",
        writerClaimEpoch: 3,
      },
    });
    await adopted[0]!.host.release();
    expect(registry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
      status: "unhosted",
      claimOwner: null,
      structuredHost: { endpoint: "stdio:released", process: null },
    });

    const restartedRegistry = new AgentRegistry(registryPath);
    const replacement = new FakeClaude(ledger);
    const restartCaptured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    const restarted = await adoptClaudeRegistryHosts(
      restartedRegistry,
      () => ({
        cwd: "/repo",
        claudeConfigDir: accountHome,
        mcpStatePath: path.join(accountHome, ".claude.json"),
        mcpServers: ["viewer"],
        env: {
          NODE_ENV: "test",
          LLV_STATE_DIR: "fixture-state",
          LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
          LLV_VIEWER_PORT: "8898",
        },
        deliveryLedger: ledger,
        eventStore: new MemoryEventStore(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.197" }),
        readTranscript: () => [],
        spawnProcess: fakeSpawn(replacement, restartCaptured),
      }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );
    expect(restarted).toHaveLength(1);
    expect(restartCaptured.args).toContain("--resume");
    const restartMcpConfigPath = restartCaptured.args![restartCaptured.args!.indexOf("--mcp-config") + 1]!;
    expect(JSON.parse(fs.readFileSync(restartMcpConfigPath, "utf8"))).toEqual({
      mcpServers: {
        viewer: { type: "stdio", command: "bun", args: ["bin/mcp-server.mjs"], env: viewerMcpServerEnv() },
      },
    });
    expect(restartedRegistry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
      status: "idle",
      host: null,
      claimEpoch: 4,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:4195150",
        writerClaimEpoch: 4,
      },
    });
    await restarted[0]!.host.release();
  });

  test("a legacy-owned host severed mid-turn is re-hosted with its Viewer MCP connector (#1732)", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-legacy-rehost-"));
    /* The legacy layout: the account home is `<root>/.claude` and the MCP
       state it registers servers in sits beside it, at `<root>/.claude.json`. */
    const root = path.join(directory, "operator");
    const accountHome = path.join(root, ".claude");
    fs.mkdirSync(accountHome, { recursive: true });
    fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({
      mcpServers: {
        viewer: { type: "stdio", command: "bun", args: ["bin/mcp-server.mjs"] },
      },
    }));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = "legacy-seat-session";
    registry.upsert({
      key: { engine: "claude", sessionId },
      artifactPath: `/sessions/${sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:old",
        process: null,
        eventCursor: 4,
        protocolVersion: "2.1.196",
        writerClaimEpoch: 2,
        /* Severed mid-turn: the retiring release released this host while the
           seat's own turn was still open, which is how the deploy of #1732
           took the manager seat down. */
        activeTurnRef: "severed-turn",
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 2,
      claimOwner: null,
      pendingAction: null,
    });
    const owner: ClaudeStartupOwner = {
      home: accountHome,
      kind: "legacy",
      transcriptRoot: path.join(accountHome, "projects"),
      env: {
        NODE_ENV: "test",
        LLV_STATE_DIR: "fixture-state",
        LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
        LLV_VIEWER_PORT: "8898",
      },
    };
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const captured: { args?: string[]; options?: SpawnOptionsWithoutStdio } = {};
    let builtEnv: NodeJS.ProcessEnv | undefined;
    const adopted = await adoptClaudeRegistryHosts(
      registry,
      async (entry) => {
        const options = await claudeStartupHostOptions(entry, owner, null, { NODE_ENV: "test" });
        builtEnv = options.env;
        return ({
        /* The production boot builder, not a hand-written option object. The
           #1346 fix was asserted against its own options, so nothing ever ran
           this and the managed-only config dir it answered stayed invisible. */
        ...options,
        deliveryLedger: ledger,
        eventStore: new MemoryEventStore(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.197" }),
        readTranscript: () => [],
        spawnProcess: fakeSpawn(child, captured),
      }); },
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );

    expect(adopted).toHaveLength(1);
    expect(captured.args).toContain("--resume");
    expect(captured.args).toContain("--mcp-config");
    const mcpConfigPath = captured.args![captured.args!.indexOf("--mcp-config") + 1]!;
    expect(JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"))).toEqual({
      mcpServers: {
        viewer: { type: "stdio", command: "bun", args: ["bin/mcp-server.mjs"], env: viewerMcpServerEnv() },
      },
    });
    expect(captured.options?.env).toMatchObject({
      CLAUDE_CONFIG_DIR: accountHome,
      LLV_STATE_DIR: path.join((await import("./agentConfigSandbox")).agentConfigSandboxRoot(builtEnv!, accountHome), "config/agent-log-viewer/state"),
      LLV_VIEWER_DEPLOY_TARGET: "fixture-target",
      LLV_VIEWER_PORT: "8898",
    });

    /* The seat's next turn calls a viewer tool and gets an answer: the
       connector came back with the process, so nothing retracts the toolset
       as `not_configured`. */
    const host = adopted[0]!.host;
    const sent = host.send({ id: "next-turn", text: "continue" });
    child.emitJson({
      type: "user",
      isReplay: true,
      session_id: sessionId,
      uuid: "next-turn-user",
      message: { role: "user", content: [{ type: "text", text: "continue" }] },
    });
    await sent;
    const events = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    child.emitJson({
      type: "assistant",
      session_id: sessionId,
      uuid: "next-turn-call",
      message: { role: "assistant", content: [
        { type: "tool_use", id: "toolu_viewer", name: "mcp__viewer__get_task", input: { taskId: "task_fixture" } },
      ] },
    });
    child.emitJson({
      type: "user",
      session_id: sessionId,
      uuid: "next-turn-result",
      message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_viewer", content: [{ type: "text", text: "{\"ok\":true}" }] },
      ] },
    });
    child.emitJson({ type: "result", subtype: "success", session_id: sessionId });
    expect(await nextEvent(events)).toMatchObject({
      kind: "item",
      phase: "completed",
      item: { type: "assistant", uuid: "next-turn-call", message: { content: [{ type: "tool_use", name: "mcp__viewer__get_task" }] } },
    });
    expect(await nextEvent(events)).toMatchObject({
      kind: "item",
      phase: "completed",
      item: { type: "user", uuid: "next-turn-result", message: { content: [{ type: "tool_result", tool_use_id: "toolu_viewer" }] } },
    });
    expect(await nextEvent(events)).toMatchObject({ kind: "turn-ended", status: "completed" });
    await host.release();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test("startup adoption retains an unreaped Claude child until late cleanup converges", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-uncertain-claude-adoption-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = "uncertain-claude-adoption";
    registry.upsert({
      key: { engine: "claude", sessionId },
      artifactPath: `/sessions/${sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:released",
        process: null,
        eventCursor: 4,
        protocolVersion: "2.1.197",
        writerClaimEpoch: 2,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 2,
      claimOwner: null,
      pendingAction: null,
    });
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger, true, true);

    const adopted = await adoptClaudeRegistryHosts(
      registry,
      () => ({
        cwd: "/repo",
        deliveryLedger: ledger,
        eventStore: new MemoryEventStore(),
        shutdownGraceMs: 2,
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        readTranscript: () => { throw new Error("resume transcript failed"); },
        spawnProcess: fakeSpawn(child, {}),
      }),
      { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
    );

    expect(adopted).toEqual([]);
    expect(registry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
      status: "idle",
      claimOwner: expect.any(String),
      structuredHost: {
        endpoint: "stdio:4195150",
        process: { pid: 4195150 },
        writerClaimEpoch: 3,
      },
    });

    child.emit("close", 0, "SIGKILL");
    await Bun.sleep(0);
    expect(registry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
      status: "dead",
      claimOwner: null,
      structuredHost: { endpoint: "stdio:released", process: null },
    });
  });

  test("boot adoption preserves a live orphaned Claude child without preparing a competing resume", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-orphan-adoption-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = "orphaned-claude-session";
    const orphan = spawn(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
    ], { stdio: "ignore" });
    const orphanExit = new Promise<void>((resolve) => { orphan.once("exit", () => resolve()); });
    let startIdentity: string | null = null;
    for (let attempt = 0; attempt < 100 && !startIdentity; attempt += 1) {
      startIdentity = orphan.pid ? procBackend.processIdentity(orphan.pid) : null;
      if (!startIdentity) await Bun.sleep(2);
    }
    if (!orphan.pid || !startIdentity) {
      try { orphan.kill("SIGKILL"); } catch { /* already exited */ }
      await orphanExit;
      throw new Error("orphan test process identity is unavailable");
    }
    const orphanIdentity = captureProcessIdentity(orphan.pid, undefined, startIdentity);
    registry.upsert({
      key: { engine: "claude", sessionId },
      artifactPath: `/sessions/${sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "live",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: `stdio:${orphan.pid}`,
        process: orphanIdentity,
        eventCursor: 2,
        protocolVersion: "2.1.197",
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: null,
      pendingAction: null,
    });
    const ledger = new RecordingDeliveryLedger();
    const replacement = new FakeClaude(ledger);
    let optionsCalls = 0;
    let adopted: Awaited<ReturnType<typeof adoptClaudeRegistryHosts>> = [];
    try {
      adopted = await adoptClaudeRegistryHosts(
        registry,
        () => {
          optionsCalls += 1;
          return {
            cwd: "/repo",
            deliveryLedger: ledger,
            eventStore: new MemoryEventStore(),
            readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
            readTranscript: () => [],
            spawnProcess: fakeSpawn(replacement, {}),
          };
        },
        { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
      );
      expect(adopted).toHaveLength(0);
      expect(optionsCalls).toBe(0);
      expect(procBackend.processIdentity(orphan.pid)).toBe(startIdentity);
      expect(registry.hostEntry({ engine: "claude", sessionId })!.structuredHost!.process).toEqual(orphanIdentity);
    } finally {
      if (procBackend.processIdentity(orphan.pid) === startIdentity) {
        try { orphan.kill("SIGKILL"); } catch { /* already exited */ }
      }
      await Promise.race([orphanExit, Bun.sleep(2_000)]);
    }

  }, 10_000);

  test("settled stdio orphan is reaped under central proof before accepted work resumes exactly once", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-settled-orphan-work-"));
    const registryPath = path.join(directory, "agent-registry.json");
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const orphanExit = new Promise<void>(resolve => { orphan.once("exit", () => resolve()); });
    let startIdentity: string | null = null;
    for (let attempt = 0; attempt < 100 && !startIdentity; attempt += 1) {
      startIdentity = orphan.pid ? procBackend.processIdentity(orphan.pid) : null;
      if (!startIdentity) await Bun.sleep(2);
    }
    if (!orphan.pid || !startIdentity) {
      if (orphan.pid) { try { orphan.kill("SIGKILL"); } catch { /* owned fixture child already exited */ } }
      await Promise.race([orphanExit, Bun.sleep(2_000)]);
      throw new Error("orphan process identity is unavailable");
    }
    const identity = captureProcessIdentity(orphan.pid, undefined, startIdentity);
    const records = fixtureRecords("claude");
    const nativePath = path.join(directory, "native.jsonl");
    fs.writeFileSync(nativePath, [...records.open, ...records.close].map(row => JSON.stringify(row)).join("\n") + "\n");
    const source = fixtureRegistry(directory, "claude", identity, null);
    fs.writeFileSync(registryPath, JSON.stringify(source));
    const registry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
    let clock = Date.now();
    setSystemTime(clock);
    const service = new AgentStateService({ registry, now: () => clock, owns: () => true, process: processIdentityStatus,
      memory: () => null, release: "fixture", publish: async () => false });
    const replacement = new FakeClaude(new RecordingDeliveryLedger());
    const message = "accepted work survives the owner restart";
    let deliveryId = "";
    let optionsSawOrphanGone = false;
    let adopted: Awaited<ReturnType<typeof adoptClaudeRegistryHosts>> = [];
    try {
      await service.request();
      const key = { engine: "claude" as const, sessionId: FIXTURE_SESSION };
      const current = registry.hostEntry(key)!;
      expect(current.structuredHost?.activeTurnRef).toBeNull();
      deliveryId = registry.holdDelivery(FIXTURE_CONVERSATION, message).id;
      await service.reconcile(registry.hostEntry(key)!);
      const held = registry.agentStateRead(file => file.heldDeliveries[deliveryId]);
      expect(held?.state).toBe("assigned");
      const subject = subjectId(registry.hostEntry(key)!);
      const durableBeforeNoop = readAgentProjection(registry, subject)!;
      clock += 6_000;
      setSystemTime(clock);
      await service.reconcile(registry.hostEntry(key)!);
      const durableAfterNoop = readAgentProjection(registry, subject)!;
      const volatile = cachedAgentObservation(subject)!;
      expect(durableAfterNoop.revision).toBe(durableBeforeNoop.revision);
      const durableValidities = [durableAfterNoop.facts.process, durableAfterNoop.facts.owner, durableAfterNoop.facts.turn,
        durableAfterNoop.facts.attention, durableAfterNoop.facts.transcript, durableAfterNoop.facts.obligations]
        .map(fact => fact.evidence.validUntil).filter((value): value is number => value !== undefined);
      expect(durableValidities.some(value => value < clock)).toBeTrue();
      expect(volatile.facts.revision).toBe(entryRevision(registry.hostEntry(key)!));
      expect([volatile.facts.process, volatile.facts.owner, volatile.facts.attention].every(fact =>
        fact.evidence.validUntil === undefined || fact.evidence.validUntil >= clock)).toBeTrue();
      adopted = await adoptClaudeRegistryHosts(registry, () => {
        optionsSawOrphanGone = procBackend.processIdentity(orphan.pid!) !== startIdentity;
        const ledger = new RecordingDeliveryLedger();
        return { cwd: directory, eventStore: new MemoryEventStore(), deliveryLedger: ledger,
          readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai" as const, subscriptionType: "max" }),
          readTranscript: () => [], spawnProcess: fakeSpawn(replacement, {}) };
      }, { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, () => true);
      expect(adopted, JSON.stringify({ row: registry.hostEntry(key), orphan: procBackend.processIdentity(orphan.pid!) })).toHaveLength(1);
      expect(optionsSawOrphanGone).toBe(true);
      const pendingReceipt = adopted[0]!.host.send({ id: deliveryId, text: message });
      await replacement.userFrameWritten;
      replacement.emitJson({ type: "user", session_id: adopted[0]!.host.identity.sessionId, uuid: "accepted-work-echo",
        message: { role: "user", content: [{ type: "text", text: message }] } });
      const receipt = await pendingReceipt;
      expect(receipt.outcome).toBe("turn-started");
      expect(await adopted[0]!.host.send({ id: deliveryId, text: message })).toMatchObject({ outcome: "turn-started" });
      expect(replacement.inputs.filter(input => input.type === "user")).toHaveLength(1);
      expect(registry.agentStateRead(file => file.heldDeliveries[deliveryId]?.state)).toBe("assigned");
    } finally {
      service.stop();
      for (const item of adopted) await item.host.release();
      clearAgentObservations();
      setSystemTime();
      registry.close();
      if (procBackend.processIdentity(orphan.pid) === startIdentity) {
        try { orphan.kill("SIGKILL"); } catch { /* the owned test child already exited */ }
      }
      await Promise.race([orphanExit, Bun.sleep(2_000)]);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 15_000);

  /* #2790: the host publishes `dead` when its stream fails and reaps the child
     about a second later. A Viewer generation that ends inside that window
     leaves a terminal row whose recorded engine process is still running in
     the worktree, and whose claim owner is gone. Startup preserves that
     process and identity for central reconciliation and idle retirement.
     A successor cannot start while the old writer can still run. */
  async function terminalRowOverLiveOrphan(status: "dead" | "unhosted", sessionId: string) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-terminal-orphan-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const orphanExit = new Promise<void>((resolve) => { orphan.once("exit", () => resolve()); });
    let startIdentity: string | null = null;
    for (let attempt = 0; attempt < 100 && !startIdentity; attempt += 1) {
      startIdentity = orphan.pid ? procBackend.processIdentity(orphan.pid) : null;
      if (!startIdentity) await Bun.sleep(2);
    }
    const stop = async () => {
      if (orphan.pid && procBackend.processIdentity(orphan.pid) === startIdentity) {
        try { orphan.kill("SIGKILL"); } catch { /* already exited */ }
      }
      await Promise.race([orphanExit, Bun.sleep(2_000)]);
    };
    if (!orphan.pid || !startIdentity) {
      await stop();
      throw new Error("orphan test process identity is unavailable");
    }
    const orphanIdentity = captureProcessIdentity(orphan.pid, undefined, startIdentity);
    /* A Viewer generation that no longer runs: a pid no machine hands out. */
    const goneViewer = { pid: 2_000_000_117, startIdentity: "gone-viewer" };
    registry.upsert({
      key: { engine: "claude", sessionId },
      artifactPath: `/sessions/${sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status,
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: `stdio:${orphan.pid}`,
        process: orphanIdentity,
        eventCursor: 2,
        protocolVersion: "2.1.197",
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: `structured-host:${JSON.stringify(goneViewer)}`,
      pendingAction: null,
    });
    const orphanAlive = () => procBackend.processIdentity(orphan.pid!) === startIdentity;
    return { registry, orphanIdentity, orphanAlive, stop };
  }

  for (const status of ["dead", "unhosted"] as const) {
    test(`boot adoption preserves a live engine process under a ${status} row and refuses competing resume`, async () => {
      const sessionId = `terminal-orphan-adoption-${status}`;
      const fixture = await terminalRowOverLiveOrphan(status, sessionId);
      const ledger = new RecordingDeliveryLedger();
      const replacement = new FakeClaude(ledger);
      const orphanAliveAtResume: boolean[] = [];
      let adopted: Awaited<ReturnType<typeof adoptClaudeRegistryHosts>> = [];
      try {
        adopted = await adoptClaudeRegistryHosts(
          fixture.registry,
          () => ({
            cwd: "/repo",
            deliveryLedger: ledger,
            eventStore: new MemoryEventStore(),
            readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
            readTranscript: () => [],
            spawnProcess: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
              orphanAliveAtResume.push(fixture.orphanAlive());
              return fakeSpawn(replacement, {})(command, args, options);
            },
          }),
          { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" },
        );
        expect(orphanAliveAtResume).toEqual([]);
        expect(adopted).toHaveLength(0);
        expect(fixture.orphanAlive()).toBe(true);
        expect(fixture.registry.hostEntry({ engine: "claude", sessionId })!.structuredHost!.process).toEqual(fixture.orphanIdentity);
      } finally {
        await fixture.stop();
        for (const item of adopted) await item.host.release();
      }
    }, 10_000);
  }

  test("startup demotion preserves a live engine process and its terminal-row identity", async () => {
    const sessionId = "terminal-orphan-demotion";
    const fixture = await terminalRowOverLiveOrphan("dead", sessionId);
    try {
      await demoteSkippedStructuredRegistryHosts(fixture.registry, () => false);
      /* A row that no longer names the process can never stop it again, so
         the identity may be dropped only once that process is gone. */
      expect(fixture.orphanAlive()).toBe(true);
      expect(fixture.registry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
        status: "dead",
        structuredHost: { process: fixture.orphanIdentity },
      });
    } finally {
      await fixture.stop();
    }
  }, 10_000);

  /* #2790: the orphan's own pid is not the whole writer. A detached shell or
     tool it started keeps appending in the worktree after the engine exits,
     and once the engine is gone no parent walk can name it. Every stop that
     clears the way for a successor must capture that tree before its first
     signal and confirm each member gone; a survivor stays on the row and
     refuses the claim, so neither a successor nor a lost identity follows. */
  async function terminalRowOverWriterTree(
    sessionId: string,
    options: { engineIgnoresTerm?: boolean; toolIgnoresTerm?: boolean } = {},
  ) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-orphan-tree-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const tree = await orphanWriterTree(options);
    // Terminal cleanup of a living root now needs verified background
    // absence. This fixture has detached writers, with no native jobs.
    const transcript = path.join(directory, "native.jsonl");
    fs.writeFileSync(transcript, "");
    const goneViewer = { pid: 2_000_000_119, startIdentity: "gone-viewer" };
    registry.upsert({
      key: { engine: "claude", sessionId },
      artifactPath: transcript,
      cwd: "/repo",
      accountId: null,
      status: "dead",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: `stdio:${tree.engine.pid}`,
        process: tree.engine,
        eventCursor: 2,
        protocolVersion: "2.1.197",
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: `structured-host:${JSON.stringify(goneViewer)}`,
      pendingAction: null,
    });
    const key = { engine: "claude" as const, sessionId };
    const row = () => registry.snapshot().entries[`claude:${sessionId}`]!;
    return { registry, tree, key, row, stop: async () => { await tree.stop(); fs.rmSync(directory, { recursive: true, force: true }); } };
  }
  /* The tool outlives the ladder: it ignores SIGTERM and the deadline comes
     before the escalation would. */
  const incompleteCleanup = { graceMs: 60_000, deadlineMs: 300 };
  const successor = () => captureProcessIdentity(process.pid);

  test("terminal cleanup of a living root refuses unreadable background evidence before capturing or signalling", async () => {
    const fixture = await terminalRowOverWriterTree("orphan-tree-unreadable");
    const transcript = fixture.row().artifactPath!;
    try {
      fs.writeFileSync(transcript, '{"toolUseResult":{"backgroundTaskId":BROKEN}}\n');
      expect(await stopTerminalStructuredOrphan(fixture.registry, fixture.key)).toBe(false);
      expect({ engine: fixture.tree.engineAlive(), tool: fixture.tree.toolAlive() }).toEqual({ engine: true, tool: true });
      expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
      fs.writeFileSync(transcript, "");
      expect(await stopTerminalStructuredOrphan(fixture.registry, fixture.key)).toBe(true);
      expect({ engine: fixture.tree.engineAlive(), tool: fixture.tree.toolAlive() }).toEqual({ engine: false, tool: false });
    } finally { await fixture.stop(); }
  }, 15_000);

  for (const engineIgnoresTerm of [false, true]) {
    test(`a terminal-row orphan stop ends its detached writer before a successor claims the row${engineIgnoresTerm ? " (engine forced down)" : ""}`, async () => {
      const fixture = await terminalRowOverWriterTree(`orphan-tree-stop-${engineIgnoresTerm}`, { engineIgnoresTerm });
      try {
        expect(fixture.registry.claimStructuredHost(fixture.key, successor(), { allowUnhosted: true })).toBeNull();
        expect(await stopTerminalStructuredOrphan(fixture.registry, fixture.key)).toBe(true);
        expect({ engine: fixture.tree.engineAlive(), tool: fixture.tree.toolAlive() }).toEqual({ engine: false, tool: false });
        expect(await fixture.tree.stillWriting()).toBe(false);
        /* The stopped root stays recorded; only the settled capture leaves. */
        expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
        expect(fixture.row().structuredHost).toMatchObject({ process: fixture.tree.engine, eventCursor: 2 });
        expect(fixture.registry.claimStructuredHost(fixture.key, successor(), { allowUnhosted: true })).toMatchObject({ claimEpoch: 2 });
      } finally {
        await fixture.stop();
      }
    }, 15_000);
  }

  test("a writer that outlives the orphan stop stays captured on the row and refuses every successor claim", async () => {
    const fixture = await terminalRowOverWriterTree("orphan-tree-incomplete", { toolIgnoresTerm: true });
    try {
      expect(await stopTerminalStructuredOrphan(fixture.registry, fixture.key, incompleteCleanup)).toBe(false);
      expect({ engine: fixture.tree.engineAlive(), tool: fixture.tree.toolAlive() }).toEqual({ engine: false, tool: true });
      expect(fixture.row().structuredHost?.process).toEqual(fixture.tree.engine);
      expect(fixture.row().structuredTerminationSurvivors).toContainEqual(fixture.tree.tool);
      expect(fixture.registry.claimStructuredHost(fixture.key, successor(), { allowUnhosted: true })).toBeNull();

      /* With the engine gone, only the retained capture still names the tool.
         The next stop ends it from there and then lets the claim through. */
      expect(await stopTerminalStructuredOrphan(fixture.registry, fixture.key)).toBe(true);
      expect(fixture.tree.toolAlive()).toBe(false);
      expect(await fixture.tree.stillWriting()).toBe(false);
      expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
      expect(fixture.registry.claimStructuredHost(fixture.key, successor(), { allowUnhosted: true })).toMatchObject({ claimEpoch: 2 });
    } finally {
      await fixture.stop();
    }
  }, 15_000);

  function adoptionOptions(fixture: Awaited<ReturnType<typeof terminalRowOverWriterTree>>, resumed: Array<{ engine: boolean; tool: boolean }>) {
    const ledger = new RecordingDeliveryLedger();
    const replacement = new FakeClaude(ledger);
    return () => ({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai" as const, subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => {
        resumed.push({ engine: fixture.tree.engineAlive(), tool: fixture.tree.toolAlive() });
        return fakeSpawn(replacement, {})(command, args, options);
      },
    });
  }

  for (const engineIgnoresTerm of [false, true]) {
    test(`boot adoption preserves an orphan's detached writer and starts no successor${engineIgnoresTerm ? " (engine forced down)" : ""}`, async () => {
      const fixture = await terminalRowOverWriterTree(`orphan-tree-adoption-${engineIgnoresTerm}`, { engineIgnoresTerm });
      const resumed: Array<{ engine: boolean; tool: boolean }> = [];
      let adopted: Awaited<ReturnType<typeof adoptClaudeRegistryHosts>> = [];
      try {
        adopted = await adoptClaudeRegistryHosts(fixture.registry, adoptionOptions(fixture, resumed),
          { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" });
        expect(resumed).toEqual([]);
        expect(adopted).toHaveLength(0);
        expect({ engine: fixture.tree.engineAlive(), tool: fixture.tree.toolAlive() }).toEqual({ engine: true, tool: true });
        expect(fixture.row().structuredHost?.process).toEqual(fixture.tree.engine);
      } finally {
        for (const item of adopted) await item.host.release();
        await fixture.stop();
      }
    }, 15_000);
  }

  test("boot adoption leaves an orphan's live writer for evidence-based idle retirement", async () => {
    const fixture = await terminalRowOverWriterTree("orphan-tree-adoption-incomplete", { toolIgnoresTerm: true });
    const resumed: Array<{ engine: boolean; tool: boolean }> = [];
    let adopted: Awaited<ReturnType<typeof adoptClaudeRegistryHosts>> = [];
    try {
      adopted = await adoptClaudeRegistryHosts(fixture.registry, adoptionOptions(fixture, resumed),
        { NODE_ENV: "test", LLV_STRUCTURED_HOSTS: "1" }, () => true, undefined, { orphanStop: incompleteCleanup });
      expect(adopted).toHaveLength(0);
      expect(resumed).toEqual([]);
      expect(fixture.tree.toolAlive()).toBe(true);
      expect(fixture.row()).toMatchObject({ status: "dead", claimEpoch: 1, structuredHost: { process: fixture.tree.engine } });
      expect(fixture.tree.engineAlive()).toBe(true);
      expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
    } finally {
      for (const item of adopted) await item.host.release();
      await fixture.stop();
    }
  }, 15_000);

  for (const engineIgnoresTerm of [false, true]) {
    test(`startup demotion preserves an orphan's live tree and recorded identity${engineIgnoresTerm ? " (engine forced down)" : ""}`, async () => {
      const fixture = await terminalRowOverWriterTree(`orphan-tree-demotion-${engineIgnoresTerm}`, { engineIgnoresTerm });
      try {
        await demoteSkippedStructuredRegistryHosts(fixture.registry, () => false);
        expect({ engine: fixture.tree.engineAlive(), tool: fixture.tree.toolAlive() }).toEqual({ engine: true, tool: true });
        expect(fixture.row()).toMatchObject({ status: "dead", structuredHost: { process: fixture.tree.engine } });
      } finally {
        await fixture.stop();
      }
    }, 15_000);
  }

  test("startup demotion keeps the orphan's identity while its writer outlives the stop", async () => {
    const fixture = await terminalRowOverWriterTree("orphan-tree-demotion-incomplete", { toolIgnoresTerm: true });
    try {
      await demoteSkippedStructuredRegistryHosts(fixture.registry, () => false, undefined, incompleteCleanup);
      expect(fixture.tree.toolAlive()).toBe(true);
      expect(fixture.row()).toMatchObject({ status: "dead", claimEpoch: 1, structuredHost: { process: fixture.tree.engine } });
      expect(fixture.tree.engineAlive()).toBe(true);
      expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  }, 15_000);

  /* #2790: the host's own stop after a stream fault, and a release, signal
     the engine's process group. A tool the engine started outside that group
     keeps writing after the engine exits, and nothing can name it once the
     engine is gone. The persistence binding keeps the row, its claim and the
     identities the host read before its first signal until each is proven
     gone; only then may a successor claim the session. */
  async function streamHostOverWriterTree(
    treeOptions: { engineIgnoresTerm?: boolean; toolIgnoresTerm?: boolean },
    persistence: StructuredHostPersistenceOptions = {},
    hostOptions: (tree: Awaited<ReturnType<typeof orphanWriterTree>>) => Partial<ClaudeStreamBrokerHostOptions> = () => ({}),
    prepareRegistry: (registry: AgentRegistry) => void | Promise<void> = () => {},
    fixtureOptions: { storage?: AgentRegistryStorageOptions; sessionId?: string; pending?: boolean; reclaimed?: boolean } = {},
  ) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-stream-tree-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, fixtureOptions.storage);
    const tree = await orphanWriterTree({ ...treeOptions, stream: true });
    const viewer = `structured-host:${JSON.stringify(captureProcessIdentity(process.pid))}`;
    let host: ClaudeStreamBrokerHost | null = null;
    const stop = async () => {
      await host?.release().catch(() => undefined);
      await tree.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    };
    try {
      const ledger = new RecordingDeliveryLedger();
      host = await ClaudeStreamBrokerHost.adopt(fixtureOptions.sessionId ?? crypto.randomUUID(), {
        cwd: "/repo", deliveryLedger: ledger, eventStore: new MemoryEventStore(), readTranscript: () => [],
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        shutdownGraceMs: 50,
        spawnProcess: () => tree.child,
        ...hostOptions(tree),
      });
      const key = { engine: "claude" as const, sessionId: host.identity.sessionId };
      registry.upsert({
        key, artifactPath: `/sessions/${key.sessionId}.jsonl`, cwd: "/repo", accountId: null,
        status: fixtureOptions.pending ? "unhosted" : "idle", host: null,
        structuredHost: { ...claudeHostColumns(await host.health(), 1),
          ...(fixtureOptions.pending ? { endpoint: "stdio:pending", process: null } : {}) },
        claimEpoch: 1, claimOwner: viewer, pendingAction: fixtureOptions.pending ? "spawn" : null,
      });
      expect(registry.snapshot().entries[`claude:${key.sessionId}`]?.structuredHost?.process)
        .toEqual(fixtureOptions.pending ? null : tree.engine);
      let claimEpoch = 1;
      if (fixtureOptions.reclaimed) {
        const predecessor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        const exited = new Promise<void>(resolve => { predecessor.once("exit", () => resolve()); });
        try {
          const identity = captureProcessIdentity(predecessor.pid!);
          expect(identity.startIdentity).toBeString();
          registry.setStructuredHost(key, { ...claudeHostColumns(await host.health(), 1), process: identity });
          registry.releaseStructuredHostClaim(key, viewer, 1);
        } finally { predecessor.kill("SIGKILL"); await exited; }
        const claim = registry.claimStructuredHost(key, captureProcessIdentity(process.pid), { allowUnhosted: true });
        expect(claim?.claimOwner).toBe(viewer);
        claimEpoch = claim!.claimEpoch;
        expect(claimEpoch).toBe(2);
      }
      await prepareRegistry(registry);
      const binding = await bindClaudeHostPersistence(registry, key, host, viewer, claimEpoch, "unhosted", persistence);
      const row = () => registry.snapshot().entries[`claude:${key.sessionId}`]!;
      /* Claims the session for a successor the moment the registry allows it
         and reads the detached writer at that moment. */
      const successorClaim = async (deadlineMs = 10_000) => {
        const deadline = Date.now() + deadlineMs;
        while (Date.now() < deadline) {
          if (registry.claimStructuredHost(key, successor(), { allowUnhosted: true })) {
            return { toolAlive: tree.toolAlive(), stillWriting: await tree.stillWriting() };
          }
          await Bun.sleep(10);
        }
        return null;
      };
      return { host, tree, key, row, viewer, claimEpoch, registry, binding, successorClaim, stop };
    } catch (error) {
      await stop();
      throw error;
    }
  }

  const waitForStatus = async (host: ClaudeStreamBrokerHost, status: HostState["status"]) => {
    for (let attempt = 0; attempt < 500 && (await host.health()).status !== status; attempt += 1) await Bun.sleep(10);
    expect((await host.health()).status).toBe(status);
  };

  for (const engineIgnoresTerm of [false, true]) {
    test(`a stream fault never frees the session while the engine's detached tool still writes${engineIgnoresTerm ? " (engine forced down)" : ""}`, async () => {
      const fixture = await streamHostOverWriterTree({ engineIgnoresTerm });
      try {
        const send = fixture.host.send({ id: "stream-fault-turn", text: "run the build" });
        const rejection = send.then(() => null, (error: Error) => error.message);
        await waitForStatus(fixture.host, "dead");
        expect(await rejection).toContain("Claude emitted malformed stream JSON");
        expect((await fixture.host.health()).ended).toMatchObject({ kind: "host-fault", reason: "Claude emitted malformed stream JSON" });
        expect(await fixture.successorClaim()).toEqual({ toolAlive: false, stillWriting: false });
        expect(fixture.tree.engineAlive()).toBe(false);
        expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
      } finally {
        await fixture.stop();
      }
    }, 20_000);
  }

  test("a release never frees the session while the engine's detached tool still writes", async () => {
    const fixture = await streamHostOverWriterTree({});
    try {
      await fixture.host.release();
      expect(await fixture.successorClaim()).toEqual({ toolAlive: false, stillWriting: false });
      expect(fixture.tree.engineAlive()).toBe(false);
      expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  }, 20_000);

  for (const reclaimed of [false, true]) for (const stopKind of ["release", "stream fault"] as const) {
    test(`a deferred first checkpoint retains the ${reclaimed ? "reclaimed" : "pending"} host's detached writer through ${stopKind}`, async () => {
      let holder: RegistryLockHolder | undefined;
      let fixture: Awaited<ReturnType<typeof streamHostOverWriterTree>> | undefined;
      let unsubscribe = () => {};
      try {
        fixture = await streamHostOverWriterTree({ toolIgnoresTerm: true },
          { checkpointRetryMs: 30_000, terminationStop: incompleteCleanup, terminationRetryMs: 50 },
          () => ({}), async (registry) => {
            holder = registryLockHolder(defaultRegistrySqliteFilename(registry.filename));
            await holder.hold();
          }, { pending: true, reclaimed, sessionId: stopKind === "release" ? "pending-checkpoint-release" : "pending-checkpoint-fault",
            storage: { sqliteMode: "sqlite", sqliteWriterDeadlineMs: 20 } });
        const { host, tree, registry, binding, key, viewer } = fixture;
        expect(tree.engineAlive()).toBe(true);
        expect(await tree.stillWriting()).toBe(true);
        const previousProcess = fixture.row().structuredHost?.process;
        expect(previousProcess).toEqual(reclaimed ? expect.objectContaining({ pid: expect.any(Number) }) : null);
        expect(previousProcess?.pid).not.toBe(tree.engine.pid);
        expect(fixture.row().claimOwner).toBe(viewer);
        // With the writer still held, capture must refuse before any signal.
        await expect(host.release()).rejects.toThrow(CLAUDE_TREE_UNCAPTURED);
        expect(tree.engineAlive()).toBe(true);
        expect(tree.toolAlive()).toBe(true);
        expect(fixture.row().claimOwner).toBe(viewer);
        const reaped = new Promise<void>(resolve => {
          unsubscribe = host.onStateChange(state => { if (state.pid === null) resolve(); });
        });
        if (stopKind === "stream fault") {
          const send = host.send({ id: "pending-checkpoint-fault-turn", text: "run the build" });
          const rejection = send.then(() => null, (error: Error) => error.message);
          await waitForStatus(host, "dead");
          expect(await rejection).toContain("Claude emitted malformed stream JSON");
          // Keep the fault checkpoint deferred too; it must not seed custody.
          await expect(binding.flush()).rejects.toThrow("write lock");
        }
        await holder!.release();
        if (stopKind === "release") {
          if (reclaimed) {
            const original = fixture.row().structuredHost!;
            for (const startIdentity of [captureProcessIdentity(process.pid).startIdentity, null]) {
              const competing = { ...captureProcessIdentity(process.pid), startIdentity };
              registry.setStructuredHost(key, { ...original, process: competing });
              await expect(host.release()).rejects.toThrow(CLAUDE_TREE_UNCAPTURED);
              expect(tree.engineAlive()).toBe(true);
              expect(tree.toolAlive()).toBe(true);
              expect(fixture.row().structuredHost?.process).toEqual(competing);
            }
            registry.setStructuredHost(key, original);
          }
          const refused = spyOn(registry, "setStructuredHostClaimed").mockReturnValue(null);
          try { await expect(host.release()).rejects.toThrow(CLAUDE_TREE_UNCAPTURED); }
          finally { refused.mockRestore(); }
          expect(tree.engineAlive()).toBe(true);
          expect(fixture.row().structuredHost?.process).toEqual(previousProcess);
          await host.release();
        }
        await reaped;
        await binding.flush();
        expect(tree.engineAlive()).toBe(false);
        expect(await tree.stillWriting()).toBe(true);
        // Read through a fresh store: the root, tree and writer are durable.
        const reopened = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "sqlite" });
        try {
          const retained = reopened.readOnlySnapshot().entries[`claude:${key.sessionId}`]!;
          expect(retained).toMatchObject({ claimOwner: viewer, claimEpoch: fixture.claimEpoch, structuredHost: { process: tree.engine } });
          expect(retained.structuredTerminationSurvivors).toContainEqual(tree.tool);
          expect(reopened.claimStructuredHost(key, successor(), { allowUnhosted: true })).toBeNull();
        } finally { reopened.close(); }
        await stopFixtureIdentity(tree.tool);
        expect(await fixture.successorClaim()).toEqual({ toolAlive: false, stillWriting: false });
        expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
      } finally {
        unsubscribe();
        await holder?.close();
        await fixture?.stop();
        await fixture?.binding();
        fixture?.registry.close();
      }
    }, 20_000);
  }

  test("a detached tool that outlives the host's stop keeps the row, its claim and its identity until it is gone", async () => {
    const fixture = await streamHostOverWriterTree({ toolIgnoresTerm: true },
      { terminationStop: incompleteCleanup, terminationRetryMs: 100 });
    try {
      const send = fixture.host.send({ id: "stream-fault-survivor", text: "run the build" });
      void send.catch(() => undefined);
      await waitForStatus(fixture.host, "dead");
      /* Several ladders run and every one leaves the tool standing. */
      expect(await fixture.successorClaim(1_500)).toBeNull();
      expect(fixture.tree.engineAlive()).toBe(false);
      expect(await fixture.tree.stillWriting()).toBe(true);
      expect(fixture.row()).toMatchObject({ claimOwner: fixture.viewer, claimEpoch: 1, structuredHost: { process: fixture.tree.engine } });
      expect(fixture.row().structuredTerminationSurvivors).toContainEqual(fixture.tree.tool);

      /* Once the tool is gone, the next ladder confirms it and the held
         terminal write releases the session. */
      await stopFixtureIdentity(fixture.tree.tool);
      expect(await fixture.successorClaim()).toEqual({ toolAlive: false, stillWriting: false });
      expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  }, 20_000);

  /* #2790: a stop may signal only once the tree it read is on record whole.
     A tool whose identity could not be read while it runs, a read that
     threw, and a registry that refused the capture each leave nothing that
     could name the tool after the engine's exit, so none of them may signal:
     the engine keeps running under its recorded identity, which is itself
     the fence, and its tool keeps its evidence. The next read that is
     recorded whole lets the stop finish and the session go. */
  for (const failure of ["unreadable identity", "capture throws", "registry refuses"] as const) {
    test(`a stream fault signals nothing while its tree cannot be recorded whole (${failure})`, async () => {
      let broken = true;
      const fixture = await streamHostOverWriterTree({}, { terminationRetryMs: 50 }, (tree) => ({
        terminationCaptureRetryMs: 50,
        captureProcessTree: (root: number) => {
          if (broken && failure === "capture throws") throw new Error("ppid map unavailable");
          return captureProcessTree(root, {
            ppidMap: () => procBackend.ppidMap(),
            processIdentity: (pid) => broken && failure === "unreadable identity" && pid === tree.tool.pid
              ? null : procBackend.processIdentity(pid),
          });
        },
      }), (registry) => {
        const capture = registry.captureStructuredTerminationSurvivors.bind(registry);
        registry.captureStructuredTerminationSurvivors = (...args) =>
          broken && failure === "registry refuses" ? null : capture(...args);
      });
      try {
        const send = fixture.host.send({ id: `stream-fault-${failure}`, text: "run the build" });
        void send.catch(() => undefined);
        await waitForStatus(fixture.host, "dead");
        expect(await fixture.successorClaim(600)).toBeNull();
        expect(fixture.tree.engineAlive()).toBe(true);
        expect(await fixture.tree.stillWriting()).toBe(true);
        expect(fixture.row().structuredHost?.process).toEqual(fixture.tree.engine);
        /* A release asked for meanwhile sends nothing either. */
        await expect(fixture.host.release()).rejects.toThrow(CLAUDE_TREE_UNCAPTURED);
        expect(fixture.tree.engineAlive()).toBe(true);

        broken = false;
        expect(await fixture.successorClaim()).toEqual({ toolAlive: false, stillWriting: false });
        expect(fixture.tree.engineAlive()).toBe(false);
        expect(fixture.row().structuredTerminationSurvivors).toBeUndefined();
      } finally {
        await fixture.stop();
      }
    }, 20_000);
  }

  test("startup demotion retains a skipped live Claude child and its unresolved attention", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-skipped-orphan-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const sessionId = "skipped-orphaned-claude-session";
    const orphan = spawn(process.execPath, [
      "-e",
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
    ], { stdio: "ignore" });
    const orphanExit = new Promise<void>((resolve) => { orphan.once("exit", () => resolve()); });
    let startIdentity: string | null = null;
    for (let attempt = 0; attempt < 100 && !startIdentity; attempt += 1) {
      startIdentity = orphan.pid ? procBackend.processIdentity(orphan.pid) : null;
      if (!startIdentity) await Bun.sleep(2);
    }
    if (!orphan.pid || !startIdentity) {
      try { orphan.kill("SIGKILL"); } catch { /* already exited */ }
      await orphanExit;
      throw new Error("orphan test process identity is unavailable");
    }
    const orphanIdentity = captureProcessIdentity(orphan.pid, undefined, startIdentity);
    registry.upsert({
      key: { engine: "claude", sessionId },
      artifactPath: `/sessions/${sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "live",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: `stdio:${orphan.pid}`,
        process: orphanIdentity,
        eventCursor: 2,
        protocolVersion: "2.1.197",
        writerClaimEpoch: 1,
        activeTurnRef: "stale-turn",
        pendingAttention: ["stale-attention"],
        activeFlags: ["working"],
      },
      claimEpoch: 1,
      claimOwner: null,
      pendingAction: null,
    });

    try {
      await demoteSkippedStructuredRegistryHosts(registry, () => false);
      expect(procBackend.processIdentity(orphan.pid)).toBe(startIdentity);
      expect(registry.snapshot().entries[`claude:${sessionId}`]).toMatchObject({
        status: "live",
        claimOwner: null,
        structuredHost: {
          endpoint: `stdio:${orphan.pid}`,
          process: orphanIdentity,
          activeTurnRef: "stale-turn",
          pendingAttention: ["stale-attention"],
          activeFlags: ["working"],
        },
      });
    } finally {
      if (procBackend.processIdentity(orphan.pid) === startIdentity) {
        try { orphan.kill("SIGKILL"); } catch { /* already exited */ }
      }
      await Promise.race([orphanExit, Bun.sleep(2_000)]);
    }
  }, 10_000);

  test("a timed-out Claude release converges after a late child reap and permits cleanup retry", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger, true, true);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      shutdownGraceMs: 2,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const states: HostState[] = [];
    host.onStateChange((state) => states.push(state));

    await expect(host.release()).rejects.toThrow("Claude child could not be reaped");
    child.emit("close", 0, "SIGKILL");
    await Bun.sleep(0);

    expect(await host.health()).toMatchObject({ status: "unhosted", pid: null, endpoint: "stdio:released" });
    expect(states.at(-1)).toMatchObject({ status: "unhosted", pid: null });
    await expect(host.release()).resolves.toBeUndefined();
  });

  for (const outcome of ["accepted", "refused", "replaced", "new descendant", "authority changed"] as const) {
    test(`a promise-based termination capture is awaited and revalidated (${outcome})`, async () => {
      const ledger = new RecordingDeliveryLedger();
      const child = new FakeClaude(ledger);
      let identity = "4195150:owned";
      let extraDescendant = false;
      const root = { pid: child.pid, startIdentity: identity };
      const host = await ClaudeStreamBrokerHost.start({
        cwd: "/repo", deliveryLedger: ledger, eventStore: new MemoryEventStore(),
        readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
        readTranscript: () => [], spawnProcess: fakeSpawn(child, {}),
        processIdentity: () => identity, signalProcess: (_pid, signal) => { child.kill(signal); },
        captureProcessTree: () => ({ identities: extraDescendant ? [root, { pid: 4195151, startIdentity: "4195151:new" }] : [root], unresolved: [] }),
      });
      let enter!: () => void, finish!: (ok: boolean) => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const admitted = new Promise<boolean>(resolve => { finish = resolve; });
      host.setTerminationCapture(() => { enter(); return admitted; });
      let authorityChecks = 0;
      const stopped = host.releaseIfOwned(root, async () => {
        authorityChecks++;
        return outcome === "authority changed" && authorityChecks > 0
          ? { status: 409, error: "scope retirement target changed: verdict turn-settled: conversation turn changed" }
          : null;
      });
      try {
        await entered;
        expect(child.signals).toEqual([]);
        expect(child.stdin.writableEnded).toBe(false);
        if (outcome === "replaced") identity = "4195150:replacement";
        if (outcome === "new descendant") extraDescendant = true;
        finish(outcome !== "refused");
        if (outcome === "accepted") expect(await stopped).toBe(true);
        else await expect(stopped).rejects.toThrow();
        expect(child.signals.length > 0).toBe(outcome === "accepted");
        if (outcome === "authority changed") {
          expect(authorityChecks).toBe(1);
          expect(child.stdin.writableEnded).toBe(false);
          expect(child.signals).toEqual([]);
        }
      } finally {
        identity = "4195150:owned";
        host.setTerminationCapture(null);
        await host.release();
      }
    });
  }

  test("an identity-bound release refuses a recycled child before signalling", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    let processIdentity = "4195150:owned";
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
      processIdentity: () => processIdentity,
    });
    processIdentity = "4195150:replacement";

    expect(await host.releaseIfOwned({ pid: child.pid, startIdentity: "4195150:owned" })).toBeFalse();
    expect(child.signals).toEqual([]);

    processIdentity = "4195150:owned";
    await host.release();
  });

  test("a late Claude reap after ledger failure releases the persisted writer claim", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-late-ledger-reap-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger, true, true);
    const eventStore = new FailingEventStore();
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore,
      shutdownGraceMs: 2,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const key = { engine: "claude" as const, sessionId: host.identity.sessionId };
    registry.upsert({
      key,
      artifactPath: `/sessions/${host.identity.sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:4195150",
        process: { pid: 4195150, startIdentity: null },
        eventCursor: 1,
        protocolVersion: null,
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: "late-ledger-reap-owner",
      pendingAction: null,
    });
    await bindClaudeHostPersistence(registry, key, host, "late-ledger-reap-owner", 1);

    child.emitJson({
      type: "stream_event",
      session_id: host.identity.sessionId,
      event: { type: "content_block_delta", delta: { text: "fails append" } },
    });
    await Bun.sleep(0);
    expect(await host.health()).toMatchObject({ status: "dead", pid: 4195150 });
    await expect(host.release()).rejects.toThrow("Claude child could not be reaped");

    child.emit("close", 0, "SIGKILL");
    await Bun.sleep(0);

    expect(registry.snapshot().entries[`claude:${host.identity.sessionId}`]).toMatchObject({
      status: "dead",
      claimOwner: null,
      structuredHost: { endpoint: "stdio:released", process: null },
    });
    await expect(host.release()).resolves.toBeUndefined();
  });

  test("protocol failure reaps a TERM-resistant child and releases its writer claim", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-failure-claim-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const ledger = new RecordingDeliveryLedger();
    // Hold the close notification after KILL to check that sending a signal
    // alone cannot release the writer claim.
    const child = new FakeClaude(ledger, true, true);
    const killed = Promise.withResolvers<void>();
    const signalTargets: number[] = [];
    const startIdentity = "4195150:owned";
    const host = await ClaudeStreamBrokerHost.start({
      sessionId: "00000000-0000-0000-0000-000000000000",
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      shutdownGraceMs: 5,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
      processIdentity: () => startIdentity,
      // This in-memory child has no kernel process tree. Keep both probes
      // and signals independent of whichever real process has the fake PID.
      captureProcessTree: () => ({ identities: [], unresolved: [] }),
      signalProcess: (pid, signal) => {
        if (Math.abs(pid) !== child.pid) throw new Error("unexpected fixture signal target");
        signalTargets.push(pid);
        child.kill(signal);
        if (signal === "SIGKILL") killed.resolve();
      },
    });
    const key = { engine: "claude" as const, sessionId: host.identity.sessionId };
    registry.upsert({
      key,
      artifactPath: `/sessions/${host.identity.sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:4195150",
        process: { pid: 4195150, startIdentity: null },
        eventCursor: 1,
        protocolVersion: null,
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: "failure-owner",
      pendingAction: null,
    });
    const persistence = await bindClaudeHostPersistence(registry, key, host, "failure-owner", 1);
    try {
      child.stdout.write("malformed\n");
      await killed.promise;
      await persistence.flush();
      expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
      const target = process.platform === "win32" ? child.pid : -child.pid;
      expect(signalTargets).toEqual([target, target]);
      expect(registry.snapshot().entries[`claude:${host.identity.sessionId}`]).toMatchObject({
        status: "dead",
        claimOwner: "failure-owner",
        structuredHost: { process: { pid: child.pid, startIdentity } },
      });

      child.emit("close", 0, "SIGKILL");
      // The close event queues the terminal checkpoint. Await its commit
      // before inspecting the claim, independently of timer and I/O latency.
      await persistence.flush();
      expect(await host.health()).toMatchObject({ status: "dead", pid: null, endpoint: "stdio:released" });
      expect(registry.snapshot().entries[`claude:${host.identity.sessionId}`]).toMatchObject({
        status: "dead",
        claimOwner: null,
        structuredHost: { process: null, endpoint: "stdio:released" },
      });
    } finally {
      if ((await host.health()).pid !== null) child.emit("close", 0, "SIGKILL");
      await host.release();
      await persistence();
      registry.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("shutdown ledger failure still releases its writer claim", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-release-claim-"));
    const registry = new AgentRegistry(path.join(directory, "agent-registry.json"));
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const eventStore = new FailingEventStore();
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const key = { engine: "claude" as const, sessionId: host.identity.sessionId };
    registry.upsert({
      key,
      artifactPath: `/sessions/${host.identity.sessionId}.jsonl`,
      cwd: "/repo",
      accountId: null,
      status: "idle",
      host: null,
      structuredHost: {
        kind: "claude-broker",
        endpoint: "stdio:4195150",
        process: { pid: 4195150, startIdentity: null },
        eventCursor: 1,
        protocolVersion: null,
        writerClaimEpoch: 1,
        activeTurnRef: null,
        pendingAttention: [],
        activeFlags: [],
      },
      claimEpoch: 1,
      claimOwner: "release-owner",
      pendingAction: null,
    });
    await bindClaudeHostPersistence(registry, key, host, "release-owner", 1);
    await host.release();
    expect(eventStore.appendAttempts).toBe(2);
    expect(registry.snapshot().entries[`claude:${host.identity.sessionId}`]).toMatchObject({
      status: "unhosted",
      claimOwner: null,
      structuredHost: { process: null, endpoint: "stdio:released" },
    });
  });

  test("file delivery ledger survives restart and repairs a partial tail", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-ledger-"));
    const ledger = new FileClaudeDeliveryLedger(directory);
    ledger.recordQueued("durable", { id: "entry", text: "hello" }, "turn-started");
    ledger.confirmDelivered("durable", "entry", "engine-user");
    expect(() => ledger.recordQueued("durable", { id: "entry", text: "changed" }, "turn-started"))
      .toThrow("different payload");
    expect(new FileClaudeDeliveryLedger(directory).load("durable")).toMatchObject([{
      entry: expect.objectContaining({ id: "entry", content: { text: "hello", images: [] } }),
      disposition: "turn-started",
      delivered: true,
      engineMessageId: "engine-user",
    }]);
    const filename = path.join(directory, "durable.jsonl");
    fs.appendFileSync(filename, "{partial");
    ledger.recordQueued("durable", { id: "second", text: "world" }, "queued-next-turn");
    expect(ledger.load("durable").map((state) => state.entry.id)).toEqual(["entry", "second"]);
    expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
  });

  test("file delivery ledger completes short writes before returning", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-short-ledger-"));
    const originalWriteSync = fs.writeSync as unknown as (
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ) => number;
    const shortWrite = spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      value: string | Uint8Array,
      offset = 0,
      length?: number,
      position: number | null = null,
    ) => {
      const buffer = typeof value === "string" ? Buffer.from(value) : value;
      const start = typeof value === "string" || typeof offset !== "number" ? 0 : offset;
      const requested = typeof value === "string" ? buffer.byteLength : (length ?? buffer.byteLength - start);
      const shortLength = Math.max(1, Math.floor(requested / 2));
      return originalWriteSync(fd, buffer, start, shortLength, position);
    }) as typeof fs.writeSync);
    try {
      const ledger = new FileClaudeDeliveryLedger(directory);
      ledger.recordQueued("short-write", { id: "entry", text: "fully durable" }, "turn-started");
      expect(ledger.load("short-write")).toMatchObject([{
        entry: expect.objectContaining({ id: "entry", content: { text: "fully durable", images: [] } }),
        disposition: "turn-started",
        delivered: false,
      }]);
    } finally {
      shortWrite.mockRestore();
    }
  });
});

/* Issue #367 live reproduction: a Viewer-only restart during active Fable
   stages must recover broker sessions as idle with the interrupted turn closed
   in the ledger, and a kill must settle even when the dead leader's escaped
   descendant keeps the stdio pipes open. */
describe("restart and kill fail-safe lifecycle", () => {
  test("adoption after a Viewer restart closes the interrupted turn and never retains an active ledger turn", async () => {
    const sessionId = crypto.randomUUID();
    const eventStore = new MemoryEventStore();
    /* The pre-restart Viewer persisted a started turn and then died before
       the stage could finish — the exact five-active-stages restart shape. */
    eventStore.append(sessionId, { kind: "turn-started", turnId: "stage-turn", seq: 1 } as RuntimeEvent);

    const child = new FakeClaude(new RecordingDeliveryLedger());
    const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
      cwd: "/repo",
      eventStore,
      deliveryLedger: new RecordingDeliveryLedger(),
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    try {
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null, pendingAttention: [] });
      const replay = host.attach(0)[Symbol.asyncIterator]();
      expect(await nextEvent(replay)).toMatchObject({ kind: "turn-started", turnId: "stage-turn", seq: 1 });
      /* The recovered ledger must close the orphaned turn as an error — an
         idle session with an eternally active turn misreads as "stage
         completed" and parked #287-style attempts in production. */
      expect(await nextEvent(replay)).toMatchObject({ kind: "turn-ended", turnId: "stage-turn", status: "error", seq: 2 });
      expect(await nextEvent(replay)).toMatchObject({ kind: "session-status", status: "idle", seq: 3 });
    } finally {
      await host.release();
    }
  });

  test("release force-reaps a dead leader whose escaped descendant holds the stdio pipes open", async () => {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger, true, true);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo",
      deliveryLedger: ledger,
      eventStore: new MemoryEventStore(),
      shutdownGraceMs: 2,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [],
      spawnProcess: fakeSpawn(child, {}),
    });
    const states: HostState[] = [];
    host.onStateChange((state) => states.push(state));
    const content = structuredContent("finish the stage", []);
    /* The turn starts immediately; the delivery confirmation stays pending —
       release rejects it, which is the expected shape of a mid-turn kill. */
    const pendingSend = host.send({ id: "turn-stale", ...content }).catch(() => null);
    await Bun.sleep(0);
    expect((await host.health()).activeTurnRef).toBe("turn-stale");

    /* The kernel reaped the leader (exit evidence is recorded on the child)
       while a grandchild keeps stdout open, so "close" never fires. Kill must
       settle instead of failing forever with "could not be reaped". */
    (child as unknown as { exitCode: number | null }).exitCode = 137;
    (child as unknown as { signalCode: NodeJS.Signals | null }).signalCode = "SIGKILL";

    await expect(host.release()).resolves.toBeUndefined();
    expect(await host.health()).toMatchObject({
      status: "unhosted",
      pid: null,
      endpoint: "stdio:released",
      activeTurnRef: null,
    });
    expect(states.at(-1)).toMatchObject({ status: "unhosted", pid: null });
    await expect(host.release()).resolves.toBeUndefined();
    await pendingSend;
  });
});

describe("issue 367 concurrent launch admission", () => {
  test("the default auth probe keeps the event loop free for simultaneous structured launches", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-auth-probe-"));
    const binary = path.join(dir, "claude");
    fs.writeFileSync(binary, [
      "#!/bin/sh",
      'if [ "$1" = "auth" ]; then',
      "  sleep 0.25",
      '  printf \'{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro"}\\n\'',
      'elif [ "$1" = "--version" ]; then',
      "  printf '2.1.17 (Claude Code)\\n'",
      "fi",
    ].join("\n"), { mode: 0o755 });
    try {
      /* Production #367: four simultaneous Fable launches starved each other's
         3s runtime-host socket calls into "runtime host request timed out"
         behind synchronous CLI probes. The probe must leave the loop running:
         a spawnSync probe would freeze this interval for the whole batch. */
      let ticks = 0;
      const timer = setInterval(() => { ticks += 1; }, 10);
      const statuses = await Promise.all(Array.from({ length: 4 }, () =>
        claudeCliAuthStatus(binary, { NODE_ENV: "test", PATH: process.env.PATH }, dir)));
      clearInterval(timer);
      for (const status of statuses) {
        expect(status).toEqual({
          loggedIn: true,
          authMethod: "claude.ai",
          subscriptionType: "pro",
          version: "2.1.17",
        });
      }
      expect(ticks).toBeGreaterThanOrEqual(8);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a failing auth probe binary rejects without leaking provider diagnostics", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-auth-fail-"));
    const binary = path.join(dir, "claude");
    fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    try {
      await expect(claudeCliAuthStatus(binary, { NODE_ENV: "test", PATH: process.env.PATH }, dir))
        .rejects.toThrow("Claude subscription authentication check failed");
      await expect(claudeCliAuthStatus(path.join(dir, "missing"), { NODE_ENV: "test", PATH: process.env.PATH }, dir))
        .rejects.toThrow("Claude subscription authentication probe failed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


test("delayed replay echo during provider retry preserves unrelated Claude work and settles the original payload", async () => {
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const host = await ClaudeStreamBrokerHost.adopt("delayed-echo-session", {
    cwd: "/repo", deliveryLedger: ledger, eventStore: new MemoryEventStore(), requestTimeoutMs: 10,
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    readTranscript: () => [], spawnProcess: fakeSpawn(child, {}),
  });
  const send = host.send({ id: "delayed-entry", text: "retained instruction" });
  child.emitJson({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 5, retry_delay_ms: 1000, error: "rate_limit" });
  await expect(send).rejects.toThrow("delivery confirmation timed out");
  expect((await host.health()).status).toBe("active");
  expect(child.signals).toEqual([]);
  await expect(host.send({ id: "delayed-entry", text: "retained instruction" })).rejects.toThrow("delivery confirmation timed out");
  expect(child.inputs.filter(input => input.type === "user")).toHaveLength(1);
  child.emitJson({ type: "user", isReplay: true, session_id: "delayed-echo-session", uuid: "echo-id", message: { role: "user", content: [{ type: "text", text: "retained instruction" }] } });
  expect(await host.send({ id: "delayed-entry", text: "retained instruction" })).toMatchObject({ outcome: "turn-started" });
  expect(child.inputs.filter(input => input.type === "user")).toHaveLength(1);
  expect(ledger.load("delayed-echo-session")[0]?.delivered).toBeTrue();
  await host.release();
});

 test("Claude host records injected OOM SIGKILL on its terminal row", async () => {
  const memory = fakeAgentMemory();
  const child = new FakeClaude(new RecordingDeliveryLedger());
  const captured: { args?: string[] } = {};
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", mcpServers: [], eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(),
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    memoryCell: memory.cell, spawnProcess: fakeSpawn(child, captured) });
  try {
    expect(captured.args).toContain("MemoryMax=16106127360");
    memory.kill();
    child.emit("exit", null, "SIGKILL");
    expect((await host.health()).status).toBe("dead");
    expect((await host.health()).memory?.lastKill?.fatal).toBe(true);
    child.emit("close", null, "SIGKILL");
    expect((await host.health()).status).toBe("dead");
    expect((await host.health()).memory?.lastKill?.fatal).toBe(true);
  } finally { await host.release(); memory.dispose(); }
});

/* #2790. A heavy build step started from the agent's shell inside its own
   transient user scope (`systemd-run --user --scope`) runs beside the agent's
   scope under the same slice, and its scope ends when the step does. Nothing
   in the host reads cgroups, scopes or the descendant's process after launch,
   so neither the move nor the end can make the host look lost. These cases
   pin that, and keep the agent's own memcg OOM a separate, named death. */
async function openTurnHost(memoryCell?: ReturnType<typeof fakeAgentMemory>["cell"]) {
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const sessionId = crypto.randomUUID();
  const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
    cwd: "/repo", deliveryLedger: ledger, eventStore: new MemoryEventStore(), readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    shutdownGraceMs: 5,
    ...(memoryCell ? { memoryCell } : {}),
    spawnProcess: fakeSpawn(child, {}),
  });
  const send = host.send({ id: "scope-turn", text: "run the heavy build" });
  child.emitJson({ type: "user", isReplay: true, session_id: sessionId, uuid: "scope-turn-echo",
    message: { role: "user", content: [{ type: "text", text: "run the heavy build" }] } });
  expect(await send).toMatchObject({ outcome: "turn-started" });
  expect((await host.health()).status).toBe("active");
  return { host, child };
}

test("a descendant's own transient scope ending mid-turn leaves the Claude host, its stream and its memory record alone (#2790)", async () => {
  const memory = fakeAgentMemory();
  const { host, child } = await openTurnHost(memory.cell);
  const states: HostState[] = [];
  host.onStateChange((state) => states.push(state));
  try {
    const build = memory.sibling("run-r0build.scope");
    /* The step peaks in its own scope, which may even OOM-kill inside it, and
       then the scope ends. */
    build.kill();
    build.end();
    /* The incident's host was reported lost about a second later. */
    await Bun.sleep(1_200);
    const health = await host.health();
    expect(health).toMatchObject({ status: "active", pid: child.pid });
    expect(health.memory).toMatchObject({ kills: 0, lastKill: null });
    expect(health.ended).toBeUndefined();
    expect(child.signals).toEqual([]);
    expect(states.map((state) => state.status)).not.toContain("dead");
    expect(states.map((state) => state.status)).not.toContain("unhosted");

    /* The agent's own scope reaching its cap is still a memory kill, named as one. */
    memory.kill();
    child.emit("exit", null, "SIGKILL");
    expect(await host.health()).toMatchObject({
      status: "dead",
      memory: { lastKill: { limit: "agent", fatal: true } },
      ended: { kind: "memory-kill", reason: "killed: out of memory (limit 15 GB)", signal: "SIGKILL", signalledByHost: false },
    });
    child.emit("close", null, "SIGKILL");
    expect((await host.health()).ended).toMatchObject({ kind: "memory-kill" });
  } finally { await host.release(); memory.dispose(); }
});

test("a sibling scope's OOM is never charged to an agent that then exits on its own (#2790)", async () => {
  const memory = fakeAgentMemory();
  const { host, child } = await openTurnHost(memory.cell);
  try {
    memory.sibling("run-r1test.scope").kill();
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    const health = await host.health();
    expect(health.status).toBe("dead");
    expect(health.memory?.lastKill ?? null).toBeNull();
    expect(health.ended).toMatchObject({ kind: "child-exit", code: 0, signal: null, signalledByHost: false });
    expect(claudeHostEndText(health.ended!)).toBe("Claude child exited with code 0");
  } finally { await host.release(); memory.dispose(); }
});

test("a Claude host records why it ended, persists it on its row, and names it to pending work (#2790)", async () => {
  const cases = [
    { name: "own exit", end: (child: FakeClaude) => { child.emit("exit", 1, null); child.emit("close", 1, null); },
      ended: { kind: "child-exit", code: 1, signal: null, signalledByHost: false }, text: "Claude child exited with code 1",
      rejection: "Claude child exited with code 1" },
    { name: "foreign signal", end: (child: FakeClaude) => { child.emit("exit", null, "SIGKILL"); child.emit("close", null, "SIGKILL"); },
      ended: { kind: "child-exit", code: null, signal: "SIGKILL", signalledByHost: false },
      text: "Claude child exited on SIGKILL, which Delegatus did not send",
      rejection: "Claude child exited on SIGKILL, which Delegatus did not send" },
    { name: "stream fault", end: (child: FakeClaude) => { child.stdout.write("not json\n"); },
      ended: { kind: "host-fault", reason: "Claude emitted malformed stream JSON", signalledByHost: true },
      text: "Delegatus stopped Claude: Claude emitted malformed stream JSON", rejection: "Claude emitted malformed stream JSON" },
  ] as const;
  for (const item of cases) {
    const { host, child } = await openTurnHost();
    const pending = host.send({ id: `pending-${item.name}`, text: "queued behind the turn" });
    const rejection = pending.then(() => null, (error: Error) => error.message);
    item.end(child);
    await Bun.sleep(20);
    const health = await host.health();
    expect(health.status).toBe("dead");
    expect(health.ended).toMatchObject(item.ended);
    expect(claudeHostEndText(health.ended!)).toBe(item.text);
    expect(await rejection).toContain(item.rejection);

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-ended-row-"));
    try {
      const registry = new AgentRegistry(path.join(directory, "agent-registry.json"), undefined, undefined, { sqliteMode: "off" });
      const key = { engine: "claude" as const, sessionId: host.identity.sessionId };
      registry.upsert({ key, artifactPath: `/sessions/${key.sessionId}.jsonl`, cwd: "/repo", accountId: null,
        status: "dead", host: null, structuredHost: claudeHostColumns(health, 1), claimEpoch: 1, claimOwner: null, pendingAction: null });
      const reopened = new AgentRegistry(registry.filename, undefined, undefined, { sqliteMode: "off" });
      expect(reopened.readOnlySnapshot().entries[`claude:${key.sessionId}`]?.structuredHost?.ended).toMatchObject(item.ended);
    } finally {
      await host.release();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("a release that cannot confirm the Claude process stopped never tells pending work it was released (#2790)", async () => {
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger, true, true);
  const sessionId = crypto.randomUUID();
  const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
    cwd: "/repo", deliveryLedger: ledger, eventStore: new MemoryEventStore(), readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    shutdownGraceMs: 2, spawnProcess: fakeSpawn(child, {}),
  });
  const states: HostState[] = [];
  host.onStateChange((state) => states.push(state));
  const pending = host.send({ id: "unanswered", text: "an instruction the stream never confirms" });
  const rejection = pending.then(() => null, (error: Error) => error.message);
  await expect(host.release()).rejects.toThrow("Claude child could not be reaped");
  const reason = await rejection;
  expect(reason).not.toContain("released");
  expect(reason).toContain("could not confirm that the Claude process stopped");
  expect((await host.health()).status).not.toBe("unhosted");
  expect(states.map((state) => state.status)).not.toContain("unhosted");

  /* Once the process is gone, the release completes and says so. */
  child.emit("close", 0, "SIGKILL");
  await Bun.sleep(0);
  expect(await host.health()).toMatchObject({ status: "unhosted", pid: null });
});

test("production memory wrapping preserves the provider-home revision guard before spawn", async () => {
  const memory = fakeAgentMemory();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "llv-memory-provider-guard-"));
  let wrapped = false;
  const originalWrap = memory.cell.wrapSpawn.bind(memory.cell);
  memory.cell.wrapSpawn = (...args) => { wrapped = true; return originalWrap(...args); };
  try {
    await expect(ClaudeStreamBrokerHost.start({ cwd: home, claudeConfigDir: home, providerAccount: true,
      env: { NODE_ENV: "test", ANTHROPIC_BASE_URL: "http://127.0.0.1:9876", ANTHROPIC_AUTH_TOKEN: "fixture-memory-provider", ANTHROPIC_MODEL: "model-large" },
      memoryCell: memory.cell })).rejects.toThrow();
    expect(wrapped).toBe(false);
  } finally { memory.dispose(); fs.rmSync(home, { recursive: true, force: true }); }
});


test("forced scope retains Claude admission error during initial delivery", async () => {
  const memory = fakeAgentMemory({ mode: "scope", admissionFailure: true });
  const child = new FakeClaude(new RecordingDeliveryLedger());
  const store = new MemoryEventStore();
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", eventStore: store, deliveryLedger: new RecordingDeliveryLedger(), readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), readTranscript: () => [],
    memoryCell: memory.cell, spawnProcess: fakeSpawn(child, {}), processIdentity: () => "fixture-start", signalProcess: () => { throw new Error("ESRCH"); } });
  try {
    const delivery = host.send({ id: "initial", text: "begin" });
    child.stderr.write("Failed to create bus connection: Connection refused");
    child.emit("exit", 1, null); child.emit("close", 1, null);
    await expect(delivery).rejects.toThrow("Failed to create bus connection: Connection refused");
    expect((await host.health()).status).toBe("dead");
  } finally { await host.release(); memory.dispose(); }
});

for (const mechanism of ["scope", "watchdog"] as const) for (const platform of ["linux", "darwin"] as const) for (const reused of [false, true]) test(`Claude fatal ${mechanism} exit on ${platform} skips group cleanup after root ${reused ? "reuse" : "disappearance"}`, async () => {
  const child = new FakeClaude(new RecordingDeliveryLedger());
  const memory = fakeHostMemory(child.pid, platform, mechanism);
  const groupSignals: number[] = [];
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", mcpServers: [], eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(),
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    memoryCell: memory.cell, spawnProcess: fakeSpawn(child, {}), processIdentity: memory.processIdentity,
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


test("seat launches deny native questions while workers keep them on fresh and adopted Claude", async () => {
  for (const seat of [false, true]) for (const resumed of [false, true]) {
    const captured: { args?: string[] } = {};
    const options = {
      cwd: "/repo", operatorDecisionForms: seat, allowSubagents: true,
      eventStore: new MemoryEventStore(), readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), captured),
    };
    const host = resumed ? await ClaudeStreamBrokerHost.adopt(crypto.randomUUID(), options) : await ClaudeStreamBrokerHost.start(options);
    try {
      const denied = captured.args![captured.args!.indexOf("--disallowedTools") + 1]?.split(",") ?? [];
      for (const tool of ["AskUserQuestion", "ExitPlanMode"]) expect(denied.includes(tool)).toBe(seat);
      if (!seat) expect(captured.args).not.toContain("--disallowedTools");
    } finally { await host.release(); }
  }
});


test("seat inbox broker persists layout before writing and refuses a changed layout under the same id", async () => {
  const { fixtureInboxBatch } = await import("./fixtures/inboxBatch");
  const entry = fixtureInboxBatch([{ id: "wire-one", text: "first exact body", operator: true }, { id: "wire-two", text: "second exact body" }]);
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const events = new MemoryEventStore();
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", deliveryLedger: ledger, eventStore: events,
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), readTranscript: () => [], spawnProcess: fakeSpawn(child, {}) });
  try {
    const sending = host.send(entry);
    void sending.catch(() => undefined);
    const frame = child.inputs.find(input => input.type === "user")!;
    const blocks = (frame.message as { content: Array<{ type: string; text?: string }> }).content;
    expect(blocks.filter(b => b.type === "text").map(b => b.text).join("")).toBe(entry.content!.text);
    expect(blocks).toHaveLength(4);
    expect(ledger.load(host.identity.sessionId)[0]!.entry.parts).toEqual(entry.parts);
    const changed = structuredClone(entry); changed.parts![0]!.origin = { kind: "agent" };
    await expect(host.send(changed)).rejects.toThrow("different payload");
    child.emitJson({ type: "user", isReplay: true, uuid: "wire-inbox-echo", message: { role: "user", content: blocks } });
    expect(await sending).toMatchObject({ turnId: entry.id });
    const echoed = events.load(host.identity.sessionId).find(e => e.kind === "item" && e.deliveryEcho);
    expect(echoed?.kind === "item" ? echoed.deliveryEcho : undefined)
      .toMatchObject({ operationId: entry.id, memberOperationIds: ["wire-one", "wire-two"] });
  } finally { await host.release(); }
});

for (const ending of ["release", "external"] as const) test(`Claude host exit observer retains ${ending} source during cleanup`, async () => {
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const host = await ClaudeStreamBrokerHost.adopt("00000000-0000-0000-0000-000000000000", {
    cwd: "/repo", deliveryLedger: ledger, eventStore: new MemoryEventStore(), readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    processIdentity: () => `fixture-claude-exit-${ending}`, shutdownGraceMs: 5,
    signalProcess: () => { throw Object.assign(new Error("no such group"), { code: "ESRCH" }); },
    spawnProcess: fakeSpawn(child, {}),
  });
  const process = (await host.health()).exitProcess!;
  try {
    if (ending === "release") await withHostStopOrigin({ path: "recovery", operationId: "recovery-fixture-operation" }, () => host.release());
    else { child.emit("exit", null, "SIGKILL"); child.emit("close", null, "SIGKILL"); }
    expect(readHostExit(process)?.exit?.signal).toBe(ending === "release" ? "SIGTERM" : "SIGKILL");
    expect(readHostExit(process)?.stop?.operationId ?? null).toBe(ending === "release" ? "recovery-fixture-operation" : null);
    expect((await host.health()).exitProcess).toEqual(process);
  } finally { await host.release(); }
});

describe("terminal bookkeeping after host loss", () => {
  async function fixture(eventStore: RuntimeEventStore = new MemoryEventStore(), ignoreStop = false) {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger, ignoreStop, ignoreStop);
    const options: ClaudeStreamBrokerHostOptions = {
      cwd: "/repo", sessionId: "00000000-0000-0000-0000-000000000077",
      eventStore, deliveryLedger: ledger, shutdownGraceMs: 2,
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      readTranscript: () => [], spawnProcess: fakeSpawn(child, {}),
    };
    const host = await ClaudeStreamBrokerHost.start(options);
    const send = async () => {
      const pending = host.send({ id: "original-turn", text: "original instruction" });
      child.emitJson({ type: "user", session_id: host.identity.sessionId, uuid: "original-input",
        message: { role: "user", content: [{ type: "text", text: "original instruction" }] } });
      await pending;
    };
    const terminals = () => eventStore.load(host.identity.sessionId).filter(event => event.kind === "turn-ended");
    return { host, child, options, eventStore, ledger, send, terminals };
  }

  for (const mode of ["idle", "active", "attention", "background"] as const) {
    test(`${mode} child death settles only the identified turn once across release and adoption`, async () => {
      const f = await fixture();
      try {
        if (mode !== "idle") await f.send();
        if (mode === "attention") f.child.emitJson({ type: "control_request", request_id: "permission",
          request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "true" } } });
        if (mode === "background") f.child.emitJson({ type: "system", subtype: "task_started", task_id: "background-task" });
        f.child.emit("close", 1, null);
        f.child.emit("close", 1, null);
        f.child.emitJson({ type: "result", subtype: "success", session_id: f.host.identity.sessionId });
        await f.host.release();
        expect(f.terminals()).toMatchObject(mode === "idle" ? [] : [
          { kind: "turn-ended", turnId: "original-turn", status: "error" },
        ]);
        const events = f.eventStore.load(f.host.identity.sessionId);
        if (mode !== "idle") expect(events.findIndex(e => e.kind === "turn-ended")).toBeLessThan(
          events.findIndex(e => e.kind === "session-status" && e.status === "dead"));
        const successor = await ClaudeStreamBrokerHost.adopt(f.host.identity.sessionId, {
          ...f.options, spawnProcess: fakeSpawn(new FakeClaude(f.ledger), {}),
        });
        await successor.release();
        expect(f.terminals()).toHaveLength(mode === "idle" ? 0 : 1);
      } finally { await f.host.release(); }
    });
  }

  test("release waits for proven termination and preserves a result that wins the race", async () => {
    for (const result of [null, "success", "interrupted", "error"] as const) {
      const f = await fixture(new MemoryEventStore(), true);
      try {
        await f.send();
        await expect(f.host.release()).rejects.toThrow("Claude child could not be reaped");
        expect(f.terminals()).toEqual([]);
        expect((await f.host.health()).activeTurnRef).toBe("original-turn");
        if (result) f.child.emitJson({ type: "result", subtype: result, session_id: f.host.identity.sessionId });
        f.child.emit("close", 0, "SIGTERM");
        await f.host.release();
        expect(f.terminals()).toMatchObject([{ turnId: "original-turn", status: result === "success" ? "completed" : result === "interrupted" ? "interrupted" : "error" }]);
      } finally { f.child.emit("close", 0, "SIGKILL"); await f.host.release(); }
    }
  });

  test("a written queued input without echo retains uncertainty and no invented terminal turn", async () => {
    const f = await fixture();
    try {
      await f.send();
      const queued = f.host.send({ id: "queued-input", text: "next instruction" }).catch(error => error);
      f.child.emit("close", 1, null);
      expect(await queued).toBeInstanceOf(Error);
      expect(f.terminals()).toMatchObject([{ turnId: "original-turn", status: "error" }]);
      expect(f.ledger.load(f.host.identity.sessionId).find(row => row.entry.id === "queued-input"))
        .toMatchObject({ delivered: false, disposition: "queued-next-turn" });
    } finally { await f.host.release(); }
  });

  for (const status of ["dead", "unhosted"] as const) {
    test(`adoption reconciles the unmatched start across legacy ${status} status once`, async () => {
      const events = new MemoryEventStore();
      const f = await fixture(events);
      await f.host.release();
      const sessionId = f.host.identity.sessionId;
      const cursor = events.load(sessionId).at(-1)!.seq;
      events.append(sessionId, { seq: cursor + 1, kind: "turn-started", turnId: "legacy-turn" });
      events.append(sessionId, { seq: cursor + 2, kind: "session-status", status });
      for (let restart = 0; restart < 2; restart++) {
        const host = await ClaudeStreamBrokerHost.adopt(sessionId, {
          ...f.options, spawnProcess: fakeSpawn(new FakeClaude(f.ledger), {}),
        });
        try {
          expect(f.terminals()).toMatchObject([{ turnId: "legacy-turn", status: "error" }]);
          expect((await host.health()).activeTurnRef).toBeNull();
        } finally { await host.release(); }
      }
    });
  }

  test("a terminal ledger refusal publishes no persisted completion and adoption repairs the unmatched start", async () => {
    const events = new MemoryEventStore();
    let refuse = true;
    const store: RuntimeEventStore = {
      load: id => events.load(id),
      append: (id, event) => {
        if (refuse && event.kind === "turn-ended") throw new Error("fixture terminal storage unavailable");
        events.append(id, event);
      },
    };
    const f = await fixture(store);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await f.send();
      f.child.emit("close", 1, null);
      await f.host.release();
      expect(f.terminals()).toEqual([]);
      expect((await f.host.health()).status).toBe("dead");
      expect(warning).toHaveBeenCalledWith("[structured host] terminal event persistence failed", {
        reason: "runtime event ledger failed: fixture terminal storage unavailable",
      });
      refuse = false;
      const successor = await ClaudeStreamBrokerHost.adopt(f.host.identity.sessionId, {
        ...f.options, spawnProcess: fakeSpawn(new FakeClaude(f.ledger), {}),
      });
      try { expect(f.terminals()).toMatchObject([{ turnId: "original-turn", status: "error" }]); }
      finally { await successor.release(); }
    } finally { warning.mockRestore(); await f.host.release(); }
  });
});

describe("meaningful background turns", () => {
  const sessionId = ["00000000", "0000", "4000", "8000", "000000003689"].join("-");
  async function fixture(store: RuntimeEventStore = new MemoryEventStore(), resume = false) {
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const options = {
      cwd: "/repo", sessionId, eventStore: store, deliveryLedger: ledger, readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      signalProcess: () => { throw new Error("fixture has no process group"); },
      processIdentity: () => "fixture-identity", spawnProcess: fakeSpawn(child, {}),
    };
    const host = resume ? await ClaudeStreamBrokerHost.adopt(sessionId, options) : await ClaudeStreamBrokerHost.start(options);
    return { host, child, ledger, store };
  }
  const assistant = (id?: string) => ({ type: "assistant", session_id: sessionId,
    message: { role: "assistant", ...(id ? { id } : {}), content: [{ type: "text", text: "Fixture result.\nVerdict: needs_decision" }] } });
  const result = (uuid?: string) => ({ type: "result", subtype: "success", session_id: sessionId, is_error: false,
    ...(uuid ? { uuid } : {}), num_turns: 1 });

  test.each([true, false])("retained reply starts and settles one identified turn (queued: %s)", async queued => {
    const f = await fixture();
    try {
      if (queued) {
        const receipt = f.host.send({ id: "fixture-input", text: "fixture request" });
        f.child.emitJson({ ...f.child.inputs.find(frame => frame.type === "user"), uuid: "fixture-user" });
        expect(await receipt).toMatchObject({ outcome: "turn-started" });
      }
      f.child.emitJson(assistant());
      const active = (await f.host.health()).activeTurnRef;
      if (!active) throw new Error("expected an observed active turn");
      expect(active).toBeTruthy();
      expect(active).not.toBe("unknown");
      expect((await f.host.health()).status).toBe("active");
      f.child.emitJson(result());
      f.child.emitJson(result());
      const events = f.store.load(sessionId);
      expect(events.filter(e => e.kind === "turn-started")).toEqual([{ kind: "turn-started", turnId: active, seq: expect.any(Number), accountingAt: expect.any(String) }]);
      expect(events.filter(e => e.kind === "turn-ended")).toEqual([{ kind: "turn-ended", turnId: active, status: "completed", seq: expect.any(Number), accountingAt: expect.any(String) }]);
      for (const event of events) if (event.kind === "delta" || (event.kind === "item" && !event.deliveryEcho)) expect(event.turnId).toBe(active);
      expect((await f.host.health()).status).toBe("idle");
      if (!queued) expect(f.ledger.order).toEqual([]);
    } finally { await f.host.release(); }
  });

  test.each([false, true])("streamed text and tool-first activity retain one turn (tool: %s)", async tool => {
    const f = await fixture();
    const stream = (event: unknown, parent: string | null = null) => f.child.emitJson({ type: "stream_event", session_id: sessionId, parent_tool_use_id: parent, event });
    try {
      stream({ type: "content_block_delta", delta: { type: "text_delta", text: "orphan" } });
      expect((await f.host.health()).activeTurnRef).toBeNull();
      stream({ type: "message_start", message: { role: "assistant", id: "native-first" } });
      expect((await f.host.health()).activeTurnRef).toBeNull();
      stream({ type: "content_block_start", content_block: tool
        ? { type: "tool_use", id: "tool-one", name: "Read", input: {} }
        : { type: "thinking", thinking: "private reasoning" } });
      if (!tool) expect((await f.host.health()).activeTurnRef).toBeNull();
      stream({ type: "content_block_delta", delta: { type: "text_delta", text: "first answer" } });
      const turn = (await f.host.health()).activeTurnRef;
      expect(turn).toBeTruthy();
      stream({ type: "content_block_stop" });
      stream({ type: "content_block_delta", delta: { type: "text_delta", text: " continued" } });
      stream({ type: "message_stop" });
      f.child.emitJson(assistant("native-first"));
      stream({ type: "message_start", message: { role: "assistant", id: "native-second" } });
      f.child.emitJson(assistant("native-second"));
      f.child.emitJson(result("result-stream"));
      const events = f.store.load(sessionId);
      expect(events.filter(e => e.kind === "turn-started")).toHaveLength(1);
      expect(events.filter(e => e.kind === "turn-ended")).toMatchObject([{ turnId: turn, claudeResultUuid: "result-stream" }]);
      // Privacy lookbehind can move a suffix into the next durable delta.
      // The recovered text and the single turn must remain exact.
      expect(events.filter(e => e.kind === "delta").map(e => e.text).join("")).toBe(
        "orphanfirst answer continuedFixture result.\nVerdict: needs_decision",
      );
    } finally { await f.host.release(); }
  });

  test("complete tool blocks and synthetic follow-ups share the observed turn", async () => {
    const f = await fixture();
    try {
      f.child.emitJson({ type: "user", isSynthetic: true, message: { role: "user", content: "background task finished" } });
      f.child.emitJson({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", id: "tool-message", content: [
        { type: "tool_use", id: "read-one", name: "Read", input: {} },
      ] } });
      const turn = (await f.host.health()).activeTurnRef;
      expect(turn).toBeTruthy();
      f.child.emitJson(assistant("next-message"));
      f.child.emitJson({ ...result("r".repeat(129)), origin: { kind: "task-notification" } });
      const events = f.store.load(sessionId);
      expect(events.filter(e => e.kind === "turn-started")).toHaveLength(1);
      expect(events.filter(e => e.kind === "turn-ended")).toMatchObject([{ turnId: turn }]);
      expect(events.find(e => e.kind === "turn-ended")).not.toHaveProperty("claudeResultUuid");
    } finally { await f.host.release(); }
  });

  test("bookkeeping, child, empty, error and malformed content never invent a turn", async () => {
    const f = await fixture();
    try {
      for (const subtype of ["task_started", "task_progress", "task_notification", "status", "compact_boundary"]) f.child.emitJson({ type: "system", subtype });
      for (const change of [{ parent_tool_use_id: "child-tool" }, { agent_id: "child-agent" }, { error: "server_error" }, { aborted: true }]) f.child.emitJson({ ...assistant(), ...change });
      for (const content of [[], [{ type: "text", text: " " }], [{ type: "thinking", thinking: "thinking" }], [{ type: "tool_use", id: "tool", name: "Read", input: [] }], [{ type: "other" }]]) {
        f.child.emitJson({ type: "assistant", message: { role: "assistant", content } });
      }
      f.child.emitJson({ type: "user", isSynthetic: true, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: "done" }] } });
      f.child.emitJson({ ...result(), origin: { kind: "task-notification" } });
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-started" || e.kind === "turn-ended")).toEqual([]);
      f.child.emitJson(assistant("after-bookkeeping"));
      expect((await f.host.health()).activeTurnRef).toBeTruthy();
      f.child.emitJson(result());
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-ended")).toHaveLength(1);
    } finally { await f.host.release(); }
  });

  test("a background result preserves the waiting foreground identity and its receipt", async () => {
    const f = await fixture();
    try {
      f.child.emitJson({ ...assistant("background"), user_message_uuid: "background-user" });
      const background = (await f.host.health()).activeTurnRef;
      if (!background) throw new Error("expected an observed background turn");
      const receipt = f.host.send({ id: "next-input", text: "next instruction" });
      f.child.emitJson({ ...f.child.inputs.find(frame => frame.type === "user"), uuid: "next-user" });
      expect(await receipt).toEqual({ outcome: "queued-next-turn", turnId: "next-input" });
      f.child.emitJson({ ...result("wrong-result"), user_message_uuid: "next-user" });
      expect((await f.host.health()).activeTurnRef).toBe(background);
      f.child.emitJson({ ...result("background-result"), user_message_uuid: "background-user" });
      expect((await f.host.health()).activeTurnRef).toBe("next-input");
      f.child.emitJson(result("background-result"));
      expect((await f.host.health()).activeTurnRef).toBe("next-input");
      f.child.emitJson({ ...result("next-result"), user_message_uuid: "next-user" });
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-ended").map(e => e.turnId)).toEqual([background, "next-input"]);
      expect(f.ledger.load(sessionId)).toMatchObject([{ entry: { id: "next-input" }, engineMessageId: "next-user", delivered: true }]);
    } finally { await f.host.release(); }
  });

  test("a write aimed into a running turn goes one at a time and never into a turn the CLI began itself", async () => {
    const f = await fixture();
    try {
      const users = () => f.child.inputs.filter(frame => frame.type === "user");
      const first = f.host.send({ id: "first-input", text: "first instruction" });
      f.child.emitJson({ ...users()[0], uuid: "first-user" });
      expect(await first).toEqual({ outcome: "turn-started", turnId: "first-input" });
      const joining = f.host.send({ id: "joining-input", text: "joining instruction", expectedTurnId: "first-input" });
      expect(users()).toHaveLength(2);
      expect(await f.host.send({ id: "crowding-input", text: "crowding instruction", expectedTurnId: "first-input" }))
        .toEqual({ outcome: "rejected", reason: "stale-turn" });
      expect(users()).toHaveLength(2);
      f.child.emitJson({ ...users()[1], uuid: "joining-user" });
      expect(await joining).toEqual({ outcome: "steered", turnId: "first-input" });
      // A result naming the input the turn read still ends that turn.
      f.child.emitJson({ ...result("first-result"), user_message_uuid: "joining-user" });
      expect(await f.host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-ended").map(e => e.turnId)).toEqual(["first-input"]);

      f.child.emitJson(assistant("background"));
      const background = (await f.host.health()).activeTurnRef;
      if (!background) throw new Error("expected an observed background turn");
      expect(await f.host.send({ id: "late-input", text: "late instruction", expectedTurnId: background }))
        .toEqual({ outcome: "rejected", reason: "stale-turn" });
      expect(users()).toHaveLength(2);
    } finally { await f.host.release(); }
  });

  test.each([
    { subtype: "success", is_error: false, status: "completed" },
    { subtype: "success", is_error: true, status: "error" },
    { subtype: "error_during_execution", is_error: true, status: "error" },
    { subtype: "interrupted", is_error: false, status: "interrupted" },
    { subtype: "future-result", is_error: false, status: "error" },
  ])("background result $subtype/$is_error settles as $status", async ({ subtype, is_error, status }) => {
    const f = await fixture();
    try {
      f.child.emitJson(assistant());
      f.child.emitJson({ ...result(), subtype, is_error });
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-ended")).toMatchObject([{ status }]);
    } finally { await f.host.release(); }
  });

  test.each(["malformed", "wrong-session", "death"])("background work settles on %s", async fault => {
    const f = await fixture();
    try {
      f.child.emitJson(assistant());
      const active = (await f.host.health()).activeTurnRef;
      if (fault === "malformed") f.child.stdout.write("{broken\n");
      else if (fault === "wrong-session") f.child.emitJson({ ...result(), session_id: "different-session" });
      else f.child.emit("close", 1, null);
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-ended")).toMatchObject([{ turnId: active, status: "error" }]);
    } finally { await f.host.release(); }
  });

  test("writer loss refuses new starts and results while a current writer succeeds", async () => {
    const f = await fixture();
    let current = false;
    f.host.setWriterFence(() => current);
    try {
      const before = f.store.load(sessionId);
      f.child.emitJson(assistant("refused"));
      f.child.emitJson({ type: "stream_event", event: { type: "message_start", message: { role: "assistant" } } });
      f.child.emitJson({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "stale" } } });
      expect(f.store.load(sessionId)).toEqual(before);
      current = true;
      f.child.emitJson(assistant("accepted"));
      const turn = (await f.host.health()).activeTurnRef;
      expect(turn).toBeTruthy();
      current = false;
      f.child.emitJson(result());
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-ended")).toEqual([]);
      current = true;
      f.child.emitJson(result());
      expect(f.store.load(sessionId).filter(e => e.kind === "turn-ended")).toMatchObject([{ turnId: turn }]);
    } finally { current = true; await f.host.release(); }
  });

  test.each([false, true])("file-backed adoption preserves terminal correlation and repairs only unmatched starts (%s)", async ended => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-background-reopen-"));
    const f = await fixture(new FileRuntimeEventStore(directory));
    let restored: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      f.child.emitJson(assistant("first"));
      const first = (await f.host.health()).activeTurnRef;
      if (ended) f.child.emitJson(result("durable-result"));
      // Reopen the actual writer output before old-host cleanup can add an outcome.
      const copy = path.join(directory, "crash-snapshot"); fs.mkdirSync(copy);
      for (const file of fs.readdirSync(directory)) if (file.endsWith(".jsonl")) fs.copyFileSync(path.join(directory, file), path.join(copy, file));
      await f.host.release();
      restored = await fixture(new FileRuntimeEventStore(copy), true);
      expect(restored.store.load(sessionId).filter(e => e.kind === "turn-ended")).toMatchObject([{ turnId: first, status: ended ? "completed" : "error" }]);
      restored.child.emitJson(assistant("second"));
      const second = (await restored.host.health()).activeTurnRef;
      expect(second).not.toBe(first);
      if (ended) {
        restored.child.emitJson(result("durable-result"));
        expect((await restored.host.health()).activeTurnRef).toBe(second);
      }
      restored.child.emitJson(result("second-result"));
      await restored.host.release();
      const again = await fixture(new FileRuntimeEventStore(copy), true);
      try { expect(again.store.load(sessionId).filter(e => e.kind === "turn-ended")).toHaveLength(2); }
      finally { await again.host.release(); }
    } finally { await restored?.host.release(); await f.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["turn-started", "turn-ended"])("an append refusal at %s cannot publish a successful outcome", async kind => {
    const store = new MemoryEventStore();
    const original = store.append.bind(store);
    store.append = (session, event) => { if (event.kind === kind) throw new Error("fixture append refused"); original(session, event); };
    const f = await fixture(store);
    try {
      f.child.emitJson(assistant());
      f.child.emitJson(result());
      expect(store.load(sessionId).filter(e => e.kind === "turn-ended")).toEqual([]);
      expect(store.load(sessionId).filter(e => e.kind === "turn-started")).toHaveLength(kind === "turn-started" ? 0 : 1);
      expect((await f.host.health()).status).toBe("dead");
    } finally { await f.host.release(); }
  });
});

test("planned succession preserves an active Claude broker until its background result settles once", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-background-succession-"));
  const sessionId = FIXTURE_SESSION;
  const eventStore = new FileRuntimeEventStore(path.join(root, "events"));
  const host = await ClaudeStreamBrokerHost.start({
    cwd: root, sessionId, eventStore, deliveryLedger: new FileClaudeDeliveryLedger(path.join(root, "deliveries")),
    readTranscript: () => [], readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    spawnProcess: (_command, _args, options) => spawn(process.execPath,
      [path.join(import.meta.dir, "fixtures/claudeBackgroundSuccessionChild.ts"), root, sessionId],
      { ...options, stdio: ["pipe", "pipe", "pipe"], detached: true }),
  });
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  let engineIdentity: ReturnType<typeof captureProcessIdentity> | undefined;
  let toolIdentity: ReturnType<typeof captureProcessIdentity> | undefined;
  let unbind: (() => Promise<void>) | undefined;
  let forget: (() => void) | undefined;
  try {
    await host.send({ id: "succession-prompt", text: "start background work" });
    const health = await host.health();
    engineIdentity = captureProcessIdentity(health.pid!);
    const toolPidPath = path.join(root, "tool.pid");
    const readyDeadline = Date.now() + 5_000;
    while (!fs.existsSync(toolPidPath) && Date.now() < readyDeadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(fs.existsSync(toolPidPath)).toBeTrue();
    toolIdentity = captureProcessIdentity(Number(fs.readFileSync(toolPidPath, "utf8")));
    const initial = fixtureRegistry(root, "claude", engineIdentity, captureProcessIdentity(process.pid));
    const entry = initial.entries[`claude:${sessionId}`]!;
    entry.structuredHost = claudeHostColumns(health, 1);
    await registry.deliveryWriteOrBusy({ label: "fixture.background-succession" }, () => registry.agentStateWrite(file => Object.assign(file, initial)));
    setAgentRegistryForTests(registry);
    unbind = await bindClaudeHostPersistence(registry, { engine: "claude", sessionId }, host, entry.claimOwner!, 1);
    forget = retainUnpublishedStructuredLaunchHost({ key: { engine: "claude", sessionId }, host, registry, release: () => host.release() });
    expect(health.status).toBe("active");
    expect(health.activeTurnRef).toBe("succession-prompt");
    expect(registry.hostEntry({ engine: "claude", sessionId })?.structuredHost?.process).toMatchObject({ pid: engineIdentity.pid, startIdentity: engineIdentity.startIdentity });

    let demotionSettled = false;
    const demotion = releaseStructuredDeliveryHostsForDemotion({ boundary: "fixture-planned-succession" })
      .then(() => { demotionSettled = true; });
    /* The native job cannot finish until the test opens this gate. Starting
       demotion first proves custody is retained independently of setup speed. */
    expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "succession-prompt" });
    expect(demotionSettled).toBeFalse();
    expect(processIdentityStatus(engineIdentity)).toBe("alive");
    expect(processIdentityStatus(toolIdentity)).toBe("alive");
    fs.writeFileSync(path.join(root, "allow-tool-completion"), "go");
    await demotion;
    expect(demotionSettled).toBeTrue();

    const completionDeadline = Date.now() + 7_000;
    while (eventStore.load(sessionId).filter(event => event.kind === "turn-ended").length === 0 && Date.now() < completionDeadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const terminal = eventStore.load(sessionId).filter(event => event.kind === "turn-ended");
    expect(terminal).toMatchObject([{ kind: "turn-ended", turnId: "succession-prompt", status: "completed" }]);
    expect(terminal).toHaveLength(1);
    const delivered = eventStore.load(sessionId).filter(event => event.kind === "delta" && event.text === "background result");
    expect(delivered).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, "tool-starts"), "utf8").trim().split("\n")).toEqual(["start"]);
    expect(fs.readFileSync(path.join(root, "tool-done"), "utf8")).toBe("done");
  } finally {
    forget?.();
    await host.release().catch(() => {});
    await unbind?.();
    if (engineIdentity) await stopFixtureIdentity(engineIdentity);
    if (toolIdentity) await stopFixtureIdentity(toolIdentity);
    setAgentRegistryForTests(null);
    registry.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);


test("native accounting clocks reach the retained time reader through the real Claude producer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-timing-"));
  const sessionId = ["00000000", "0000", "4000", "8000", "000000000390"].join("-");
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const host = await ClaudeStreamBrokerHost.start({ cwd: root, sessionId, claudeConfigDir: root,
    signalProcess: () => { throw new Error("ESRCH"); }, env: { NODE_ENV: "test" }, readTranscript: () => [],
    eventStore: new FileRuntimeEventStore(root), deliveryLedger: ledger,
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), spawnProcess: fakeSpawn(child, {}) });
  const at = (ms: number) => new Date(ms).toISOString();
  try {
    setSystemTime(new Date(1000));
    child.emitJson({ type: "assistant", session_id: sessionId, message: { id: "model-message", role: "assistant", content: [
      { type: "tool_use", id: "tool", name: "Bash", input: { command: "true" } },
    ] } });
    setSystemTime(new Date(3000));
    child.emitJson({ type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: "finished" }] } });
    setSystemTime(new Date(5000));
    child.emitJson({ type: "result", subtype: "success", session_id: sessionId, is_error: false });
    expect(splitAttemptTime(at(1000), at(5000), readNativeTiming(sessionId, root)))
      .toMatchObject({ modelMs: 2000, toolsMs: 2000, unknownMs: 0 });
  } finally { setSystemTime(); await host.release(); }
});


test("heap counters observe events and subscriber queues without consuming them", async () => {
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", sessionId: crypto.randomUUID(), env: { NODE_ENV: "test" },
    eventStore: new MemoryEventStore(), deliveryLedger: new RecordingDeliveryLedger(), readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    spawnProcess: fakeSpawn(new FakeClaude(new RecordingDeliveryLedger()), {}) });
  const before = host.heapAttribution();
  const stop = host.onStateChange(() => {});
  const stream = host.attach(0)[Symbol.asyncIterator]();
  try {
    expect(before.engine).toBe("claude");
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

test("central Claude session completion releases the local queue reference and admits a subsequent message", async () => {
  const ledger = new RecordingDeliveryLedger(), child = new FakeClaude(ledger);
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", eventStore: new MemoryEventStore(), deliveryLedger: ledger,
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), spawnProcess: fakeSpawn(child, {}) });
  try {
    const first = host.send({ id: "central-first", text: "first" });
    await child.userFrameWritten;
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "native-central-first",
      message: { role: "user", content: [{ type: "text", text: "first" }] } });
    await first;
    expect(host.reconcileAgentStateTerminal("older-ref", "older-uuid", 1000)).toBe(false);
    expect(host.reconcileAgentStateTerminal("central-first", "native-central-first", 1000)).toBe(true);
    expect(host.agentStateMemory().activeTurnRef).toBeNull();
    const second = host.send({ id: "central-second", text: "second" });
    while (child.inputs.filter(input => input.type === "user").length < 2) await once(child.stdin, "data");
    child.emitJson({ type: "user", isReplay: true, session_id: host.identity.sessionId, uuid: "native-central-second",
      message: { role: "user", content: [{ type: "text", text: "second" }] } });
    expect(await second).toMatchObject({ outcome: "turn-started", turnId: "central-second" });
    expect(host.reconcileAgentStateTerminal("central-first", "native-central-first", 1000)).toBe(false);
    expect(host.agentStateMemory().activeTurnRef).toBe("central-second");
  } finally { await host.release(); }
});

test.each(["memory", "file"])("a settled host releases idle events, replays to subscribers and refills on its next turn (%s)", async kind => {
  const eventStore = kind === "file"
    ? new FileRuntimeEventStore(fs.mkdtempSync(path.join(os.tmpdir(), "host-refill-"))) : new MemoryEventStore();
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", sessionId: "idle-window-session", env: { NODE_ENV: "test" },
    eventStore, deliveryLedger: ledger, readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    spawnProcess: fakeSpawn(child, {}) });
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
    const sent = host.send({ id: "next-idle-turn", text: "continue" });
    const frame = await child.userFrameWritten;
    child.emitJson({ type: "user", session_id: host.identity.sessionId, uuid: "next-idle-echo", message: frame.message });
    await sent;
    expect(host.heapAttribution().events).toBeGreaterThan(0);
  } finally { idle.cleanup(); await host.release(); }
});

/** A journal whose streaming refill misses its read deadline on demand, the
    error a long seat journal produced on a loaded machine on 16.12. */
class DeadlineScanEventStore extends MemoryEventStore {
  failScans = 0;
  scans = 0;
  async scan(threadId: string, visit: (event: RuntimeEvent) => void): Promise<number> {
    this.scans += 1;
    if (this.failScans > 0) {
      this.failScans -= 1;
      throw new Error("runtime event window refill exceeded its read deadline");
    }
    const events = this.load(threadId);
    for (const event of events) visit(event);
    return events.at(-1)?.seq ?? 0;
  }
}

test("a send is written and delivered when the released window's refill misses its read deadline", async () => {
  const eventStore = new DeadlineScanEventStore();
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", sessionId: "refill-deadline-session", env: { NODE_ENV: "test" },
    eventStore, deliveryLedger: ledger, readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
    spawnProcess: fakeSpawn(child, {}) });
  const idle = idleWindowFixture(host);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const history = host.heapAttribution().events;
    expect(history).toBeGreaterThan(0);
    expect(await host.releaseIdleEventWindow(() => true)).toBeTrue();
    eventStore.failScans = 1;
    const sent = host.send({ id: "after-refill-deadline", text: "continue" });
    const frame = await child.userFrameWritten;
    expect(eventStore.scans).toBe(1);
    expect(ledger.order).toContain("ledger:after-refill-deadline");
    child.emitJson({ type: "user", session_id: host.identity.sessionId, uuid: "after-refill-deadline-echo", message: frame.message });
    expect(await sent).toMatchObject({ outcome: "turn-started", turnId: "after-refill-deadline" });
    expect(warn).toHaveBeenCalledTimes(1);
    // The window stayed released; the next reader retries the merge and
    // replays the history ahead of the events the send produced.
    const stream = host.attach(0)[Symbol.asyncIterator]();
    try {
      const first = await stream.next();
      expect(first.done).toBeFalse();
      expect((first.value as RuntimeEvent).seq).toBe(1);
      expect(eventStore.scans).toBe(2);
    } finally { await stream.return?.(); }
    expect(host.heapAttribution().events).toBeGreaterThan(history);
  } finally { warn.mockRestore(); idle.cleanup(); await host.release(); }
});

test("large Write inputs retain previews while the durable event keeps complete file content", async () => {
  const ledger = new RecordingDeliveryLedger();
  const child = new FakeClaude(ledger);
  const eventStore = new MemoryEventStore();
  const sessionId = ["00000000", "0000", "4000", "8000", "000000000091"].join("-");
  const host = await ClaudeStreamBrokerHost.start({ cwd: "/repo", sessionId, eventStore, deliveryLedger: ledger, readTranscript: () => [],
    readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }), spawnProcess: fakeSpawn(child, {}) });
  try {
    child.emitJson({ type: "assistant", session_id: sessionId, message: { id: "large-write", role: "assistant", content: [
      { type: "tool_use", id: "write", name: "Write", input: { file_path: "file.ts", content: "body".repeat(10_000) } },
    ] } });
    const stored = eventStore.load(sessionId);
    expect(JSON.stringify(stored)).toContain("body".repeat(10_000));
    const stream = host.attach(0)[Symbol.asyncIterator]();
    try {
      const replay: RuntimeEvent[] = [];
      for (let index = 0; index < stored.length; index++) replay.push((await stream.next()).value as RuntimeEvent);
      expect(JSON.stringify(replay)).toContain("[truncated; original UTF-8 bytes: 40000;");
      expect(JSON.stringify(replay)).not.toContain("body".repeat(10_000));
      expect(host.heapAttribution()).toMatchObject({ trimmedEvents: 1 });
    } finally { await stream.return?.(); }
  } finally { await host.release(); }
});


describe("native evidence with admission contained", () => {
  const sessionId = ["00000000", "0000", "4000", "8000", "000000000020"].join("-");
  const resultUuid = (ordinal: number) => `00000000-0000-4000-9000-${String(ordinal).padStart(12, "0")}`;
  async function openNative(directory: string, change?: (options: ClaudeStreamBrokerHostOptions, ledger: FileClaudeDeliveryLedger, child: FakeClaude) => void,
    ledger = new FileClaudeDeliveryLedger(path.join(directory, "ledger"))) {
    const child = new FakeClaude(new RecordingDeliveryLedger());
    const store = new FileRuntimeEventStore(path.join(directory, "events"));
    const options: ClaudeStreamBrokerHostOptions = { cwd: directory, sessionId, nativeQueuedSend: false, deliveryLedger: ledger, eventStore: store,
      readTranscript: () => [], env: { NODE_ENV: "test" },
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "2.1.325" }),
      processIdentity: () => "4195150:fixture", signalProcess: (_pid, signal) => { child.kill(signal); },
      captureProcessTree: () => ({ identities: [{ pid: child.pid, startIdentity: "4195150:fixture" }], unresolved: [] }),
      spawnProcess: fakeSpawn(child, {}),
    };
    change?.(options, ledger, child);
    return { host: await ClaudeStreamBrokerHost.start(options), child, ledger, store };
  }
  test("a broker opened before activation refuses a competing native allocation before stdin", async () => {
    const { importClaudeDeliveries } = await import("./claudeDeliveryStore");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "activation-"));
    const database = path.join(directory, "runtime-events.sqlite");
    const open = () => new FileClaudeDeliveryLedger(path.join(directory, "claude-delivery-ledger"), false, database);
    const { host, child } = await openNative(directory, options => { options.nativeQueuedSend = true; }, open());
    try {
      await importClaudeDeliveries(directory, database);
      const entry = { id: "claimed", text: "once" };
      await open().recordNativeIntent(sessionId, entry, "turn-started", { version: 1, sessionId,
        writerId: resultUuid(31), process: { pid: 4100, startIdentity: "4100:fixture" },
        inputUuid: resultUuid(32), intent: "may-have-written" });
      const outcome = await Promise.race([host.send(entry).catch(error => String(error)),
        child.userFrameWritten.then(() => "unexpected stdin")]);
      expect(String(outcome)).toContain("persistence-uncertain");
      expect(users(child)).toHaveLength(0);
      expect((await open().loadDurable(sessionId)).map(row => row.native?.inputUuid)).toEqual([resultUuid(32)]);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["predecessor", "competitor", "restart", "rollback"])("imported legacy dispatch excludes a %s retry", async scenario => {
    const { importClaudeDeliveries } = await import("./claudeDeliveryStore");
    const { exportClaudeDeliveries } = await import("../../../scripts/export-claude-deliveries");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-retry-"));
    const database = path.join(directory, "runtime-events.sqlite");
    const source = path.join(directory, "claude-delivery-ledger");
    const rollback = path.join(directory, "rollback");
    const entry = { id: "retry", text: "send once" };
    const legacy = new FileClaudeDeliveryLedger(source, false, "");
    const current = () => new FileClaudeDeliveryLedger(source, false, database);
    const opened = new Set<ClaudeStreamBrokerHost>();
    const open = async (ledger: FileClaudeDeliveryLedger) => {
      // Each host has its own event sequence. Only delivery is shared.
      const broker = await openNative(directory, options => {
        options.eventStore = new FileRuntimeEventStore(path.join(directory, "events-" + opened.size));
      }, ledger);
      opened.add(broker.host);
      return broker;
    };
    try {
      legacy.recordQueued(sessionId, entry, "turn-started");
      let retry = scenario === "predecessor" ? await open(legacy) : null;
      await importClaudeDeliveries(directory, database);
      const first = await open(current());
      if (scenario === "competitor") retry = await open(current());
      const receipt = first.host.send(entry).catch(error => String(error));
      const frame = await Promise.race([first.child.userFrameWritten, receipt.then(reason => { throw new Error(String(reason)); })]);
      if (scenario === "predecessor") {
        first.child.emitJson({ ...frame, uuid: resultUuid(12), isReplay: true });
        expect(await receipt).toMatchObject({ turnId: entry.id });
        expect((await current().loadDurable(sessionId))[0]?.delivered).toBeTrue();
      } else if (scenario !== "competitor") {
        first.child.kill("SIGKILL");
        await receipt;
        if (scenario === "rollback") exportClaudeDeliveries(database, rollback);
        retry = await open(scenario === "rollback" ? new FileClaudeDeliveryLedger(rollback) : current());
      }
      const result = await Promise.race([retry!.host.send(entry).catch(error => String(error)),
        retry!.child.userFrameWritten.then(() => "unexpected stdin")]);
      expect([users(first.child).length, users(retry!.child).length]).toEqual([1, 0]);
      expect(String(result)).toMatch(/ledger failed|uncertain/);
      if (scenario === "competitor") {
        first.child.emitJson({ ...frame, uuid: resultUuid(12), isReplay: true });
        const confirmed = await receipt;
        expect(confirmed, String(confirmed)).toMatchObject({ turnId: entry.id });
      }
    } finally {
      for (const host of opened) await host.release();
      if (fs.statSync(source, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(source, 0o700);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  /** A legacy CLI on an activated journal, with the first input in its turn. */
  async function legacyTurn(run: (broker: Awaited<ReturnType<typeof openNative>>, frame: Record<string, unknown>,
    first: Promise<unknown>, competitor: FileClaudeDeliveryLedger) => Promise<void>) {
    const { importClaudeDeliveries } = await import("./claudeDeliveryStore");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-turn-"));
    const database = path.join(directory, "runtime-events.sqlite");
    const ledger = () => new FileClaudeDeliveryLedger(path.join(directory, "claude-delivery-ledger"), false, database);
    try {
      await importClaudeDeliveries(directory, database);
      const broker = await openNative(directory, options => {
        options.readAuthStatus = () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "legacy" });
      }, ledger());
      try {
        const first = broker.host.send({ id: "first", text: "first input" }).catch(error => String(error));
        const frame = await Promise.race([broker.child.userFrameWritten, first.then(reason => { throw new Error(String(reason)); })]);
        await run(broker, frame, first, ledger());
      } finally { await broker.host.release(); }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }

  test("an echo and another process may append while the next input is claimed", () => legacyTurn(async ({ host, child, ledger }, frame, first, competitor) => {
    const second = host.send({ id: "second", text: "second input" }).catch(error => String(error));
    child.emitJson({ ...frame, uuid: resultUuid(12), isReplay: true });
    await competitor.queueDurable(sessionId, { id: "elsewhere", text: "other input" }, "queued-next-turn");
    expect(await first).toMatchObject({ outcome: "turn-started", turnId: "first" });
    await until(() => users(child).length === 2);
    child.emitJson({ ...users(child)[1]!, uuid: resultUuid(13), isReplay: true });
    expect(await second).toMatchObject({ outcome: "steered", turnId: "first" });
    expect((await ledger.loadDurable(sessionId)).map(row => [row.entry.id, row.delivered]).sort())
      .toEqual([["elsewhere", false], ["first", true], ["second", true]]);
  }));

  test("an input claimed while the turn ended was never written and is sent by its retry", () => legacyTurn(async ({ host, child, ledger }, frame, first) => {
    child.emitJson({ ...frame, uuid: resultUuid(12), isReplay: true });
    expect(await first).toMatchObject({ turnId: "first" });
    const entry = { id: "second", text: "second input" };
    const refused = host.send(entry);
    child.emitJson({ type: "result", subtype: "success", is_error: false, session_id: sessionId, uuid: resultUuid(14), result: "done" });
    expect(await refused).toMatchObject({ outcome: "rejected", reason: "stale-turn" });
    expect(users(child)).toHaveLength(1);
    expect((await ledger.loadDurable(sessionId)).find(row => row.entry.id === entry.id)?.legacyDispatch).toBeTrue();
    while ((await host.health()).activeTurnRef !== null) await Bun.sleep(1);
    // Two retries at once: one spends the proof, the other joins its receipt.
    const retries = [host.send(entry), host.send(entry)].map(receipt => receipt.catch(error => String(error)));
    await until(() => users(child).length >= 2);
    child.emitJson({ ...users(child)[1]!, uuid: resultUuid(15), isReplay: true });
    for (const retry of retries) expect(await retry).toMatchObject({ outcome: "turn-started", turnId: entry.id });
    expect(await host.send(entry)).toMatchObject({ turnId: entry.id });
    expect(users(child)).toHaveLength(2);
  }));

  /** Claims `second` under the running turn and refuses it before stdin. */
  async function refusedClaim({ host, child }: Awaited<ReturnType<typeof openNative>>, frame: Record<string, unknown>,
    first: Promise<unknown>, by: "turn end" | "authorization") {
    child.emitJson({ ...frame, uuid: resultUuid(12), isReplay: true });
    expect(await first).toMatchObject({ turnId: "first" });
    const entry = { id: "second", text: "second input", expectedTurnId: "first" };
    const result = { type: "result", subtype: "success", is_error: false, session_id: sessionId, uuid: resultUuid(14), result: "done" };
    if (by === "turn end") {
      const refused = host.send(entry);
      child.emitJson(result);
      expect(await refused).toMatchObject({ outcome: "rejected", reason: "stale-turn" });
    } else {
      let checks = 0;
      const refuse = () => { if (++checks === 2) throw new Error("fixture withdrew authority"); };
      expect(String(await host.send(entry, undefined, refuse).catch(error => error))).toContain("withdrew authority");
      child.emitJson(result);
    }
    while ((await host.health()).activeTurnRef !== null) await Bun.sleep(1);
    expect(users(child)).toHaveLength(1);
    return { ...entry, expectedTurnId: null };
  }

  test.each(["turn end", "authorization"] as const)("a claim refused by %s before stdin moves to the retry's turn fence once", by =>
    legacyTurn(async (broker, frame, first, competitor) => {
      const { host, child } = broker;
      const retry = await refusedClaim(broker, frame, first, by);
      // Another message under this id refuses itself. It costs the host and the proof nothing.
      expect(String(await host.send({ ...retry, text: "other" }).catch(error => error))).toContain("different payload");
      // A writer without the proof cannot move the fence.
      expect(String(await competitor.queueDurable(sessionId, retry, "turn-started").catch(error => error))).toContain("different payload");
      const retries = [host.send(retry), host.send(retry)].map(receipt => receipt.catch(error => String(error)));
      await until(() => users(child).length >= 2);
      const stored = (await competitor.loadDurable(sessionId)).find(row => row.entry.id === retry.id);
      expect(stored).toMatchObject({ entry: { expectedTurnId: null }, disposition: "turn-started", legacyDispatch: true });
      child.emitJson({ ...users(child)[1]!, uuid: resultUuid(15), isReplay: true });
      for (const receipt of retries) expect(await receipt).toMatchObject({ outcome: "turn-started", turnId: retry.id });
      expect(await host.send(retry)).toMatchObject({ turnId: retry.id });
      expect(users(child)).toHaveLength(2);
      expect((await host.health()).status).not.toBe("dead");
    }));

  test("a claim another broker stored under an older turn fence refuses the send and keeps the host", () =>
    legacyTurn(async ({ host, child }, frame, first, competitor) => {
      child.emitJson({ ...frame, uuid: resultUuid(12), isReplay: true });
      await first;
      await competitor.queueDurable(sessionId, { id: "second", text: "second input", expectedTurnId: "elsewhere" }, "queued-next-turn");
      expect(String(await host.send({ id: "second", text: "second input", expectedTurnId: "first" }).catch(error => error)))
        .toContain("different payload");
      expect(users(child)).toHaveLength(1);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "first" });
      expect((await competitor.loadDurable(sessionId)).find(row => row.entry.id === "second")?.entry.expectedTurnId).toBe("elsewhere");
    }));

  test("a legacy CLI receives one input across a SQLite broker restart", async () => {
    const { importClaudeDeliveries } = await import("./claudeDeliveryStore");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-delivery-"));
    const database = path.join(directory, "runtime-events.sqlite");
    const open = () => openNative(directory, options => {
      options.readAuthStatus = () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version: "legacy" });
    }, new FileClaudeDeliveryLedger(path.join(directory, "claude-delivery-ledger"), false, database));
    const entry = { id: "original", text: "send once" };
    try {
      await importClaudeDeliveries(directory, database);
      const first = await open();
      try {
        const receipt = first.host.send(entry);
        const frame = await Promise.race([first.child.userFrameWritten, receipt.then(() => { throw new Error("Missing input"); })]);
        expect((await first.ledger.loadDurable(sessionId))[0]?.entry.id).toBe(entry.id);
        first.child.emitJson({ ...frame, uuid: resultUuid(12), isReplay: true });
        expect(await receipt).toMatchObject({ turnId: entry.id });
        expect(users(first.child)).toHaveLength(1);
      } finally { await first.host.release(); }
      const second = await open();
      try {
        expect(await second.host.send(entry)).toMatchObject({ turnId: entry.id });
        expect(users(second.child)).toHaveLength(0);
      } finally { await second.host.release(); }
      expect(fs.statSync(path.join(directory, "claude-delivery-ledger")).isFile()).toBeTrue();
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("adoption after upgrade and offline rollback fences a possible write and reuses a proven result", async () => {
    const { importClaudeDeliveries } = await import("./claudeDeliveryStore");
    const { exportClaudeDeliveries } = await import("../../../scripts/export-claude-deliveries");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-upgrade-"));
    const legacy = path.join(directory, "claude-delivery-ledger");
    const journal = path.join(directory, "runtime-events.sqlite");
    const rollback = path.join(directory, "rollback");
    const input = { version: 1 as const, sessionId, writerId: resultUuid(40), process: { pid: 4195150, startIdentity: "4195150:fixture" },
      inputUuid: resultUuid(41), intent: "may-have-written" as const };
    const entry = { id: "interrupted", text: "once" };
    const newer = { id: "newer", text: "also once" };
    try {
      await new FileClaudeDeliveryLedger(legacy).recordNativeIntent(sessionId, entry, "turn-started", input);
      await importClaudeDeliveries(directory, journal);
      const current = new FileClaudeDeliveryLedger(legacy, false, journal);
      await current.recordNativeIntent(sessionId, newer, "turn-started", { ...input, writerId: resultUuid(44), inputUuid: resultUuid(42) });
      expect(await current.confirmNativeResult(sessionId, { ...input, writerId: resultUuid(44), resultUuid: resultUuid(43), inputUuids: [resultUuid(42)],
        turnId: newer.id, status: "completed" })).toBe("accepted");
      exportClaudeDeliveries(journal, rollback);
      expect(() => exportClaudeDeliveries(journal, legacy)).toThrow();
      for (const ledger of [new FileClaudeDeliveryLedger(legacy, false, journal), new FileClaudeDeliveryLedger(rollback)]) {
        const { host, child } = await openNative(directory, undefined, ledger);
        try {
          expect(String(await host.send(entry).catch(error => error))).toContain("input remains fenced");
          expect(await host.send(newer)).toMatchObject({ turnId: newer.id });
          expect(users(child)).toHaveLength(0);
        } finally { await host.release(); }
      }
    } finally {
      if (fs.statSync(legacy, { throwIfNoEntry: false })?.isDirectory()) fs.chmodSync(legacy, 0o700);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  async function until(check: () => boolean) {
    for (let i = 0; i < 1000 && !check(); i++) await Bun.sleep(1);
    expect(check()).toBe(true);
  }
  const users = (child: FakeClaude) => child.inputs.filter(frame => frame.type === "user");
  const echo = (child: FakeClaude, input: Record<string, unknown>) => child.emitJson({ ...input, isReplay: true });
  async function processedEcho(host: ClaudeStreamBrokerHost, child: FakeClaude, input: Record<string, unknown>) {
    const events = host.attach((await host.health()).eventCursor)[Symbol.asyncIterator]();
    try {
      echo(child, input);
      // The ledger line is readable before its fsync/close and the broker's
      // continuation finish. The replay event acknowledges that continuation.
      const event = await nextEvent(events);
      expect(event).toMatchObject({ kind: "item", item: { type: "user", uuid: input.uuid } });
      return event;
    } finally { await events.return?.(); }
  }
  const result = (child: FakeClaude, inputUuids: unknown[], ordinal: number) => child.emitJson({ type: "result", session_id: sessionId,
    uuid: resultUuid(ordinal), subtype: "success", user_message_uuid: inputUuids.at(-1), user_message_uuids: inputUuids });

  function observeConfirmationTimers(host: ClaudeStreamBrokerHost, ...entryIds: string[]) {
    const port = host as unknown as { armDeliveryConfirmation(id: string, timeoutMs?: number): void };
    const arm = port.armDeliveryConfirmation.bind(host);
    const observed = new Map<string, { expire: () => void; delay: number }>();
    const observe = spyOn(port, "armDeliveryConfirmation").mockImplementation((id, ms) => {
      if (!entryIds.includes(id)) return arm(id, ms);
      const schedule = globalThis.setTimeout;
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay = 0) => {
        const handle = schedule(run, 600_000);
        observed.set(id, { expire: () => { clearTimeout(handle); run(); }, delay });
        return handle;
      }) as typeof setTimeout);
      try { arm(id, ms); } finally { timer.mockRestore(); }
    });
    return {
      forEntry(id: string) {
        const timer = observed.get(id);
        if (!timer) throw new Error(`fixture confirmation timer was not armed for ${id}`);
        return timer;
      },
      restore: () => observe.mockRestore(),
    };
  }

  const evidenceOwner = (entry: QueueEntry) => ({
    deliveryOperationOwners: { [entry.id]: { command: { kind: "send" }, conversationId: "fixture", deliveryId: "fixture",
      targetGenerationId: sessionId, contentDigest: normalizeQueueEntry(entry).contentDigest } }, heldDeliveries: {},
    conversations: { fixture: { engine: "claude", generations: [{ id: sessionId, path: "absent-transcript.jsonl" }] } },
  }) as unknown as RegistryFile;
  const nativeFile = () => statePath("claude-delivery-ledger", `${sessionId}.jsonl`);
  function barrier() {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    return { held, release };
  }
  const persistenceBudgetMs = 30_000;
  const deadlineMs = 500;
  function sendObserved(host: ClaudeStreamBrokerHost, entry: QueueEntry, onWritten?: () => void) {
    const written = barrier();
    const receipt = host.send(entry, undefined, undefined, mark => {
      if (mark === "claude-write-end") {
        onWritten?.();
        written.release();
      }
    });
    const dispatched = Promise.race([written.held, receipt.then(value => {
      throw new Error(`Claude settled ${entry.id} before writing: ${JSON.stringify(value)}`);
    })]);
    void dispatched.catch(() => {});
    return { dispatched, receipt };
  }

  async function cleanupAdmission(host: Pick<ClaudeStreamBrokerHost, "release">, directory: string, spies: { mockRestore(): void }[]) {
    try { await host.release(); }
    finally {
      for (const spy of spies) spy.mockRestore();
      fs.rmSync(nativeFile(), { force: true });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  test("admission cleanup preserves release rejection and leaves the next fixture clean", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-cleanup-"));
    const failure = new Error("release refused");
    let restored = false;
    fs.mkdirSync(path.dirname(nativeFile()), { recursive: true });
    fs.writeFileSync(nativeFile(), "", { flag: "wx" });
    try {
      await expect(cleanupAdmission({ release: async () => { throw failure; } }, directory,
        [{ mockRestore() { restored = true; } }])).rejects.toBe(failure);
      expect(restored).toBeTrue();
      expect(fs.existsSync(nativeFile())).toBeFalse();
      expect(fs.existsSync(directory)).toBeFalse();
    } finally {
      fs.rmSync(nativeFile(), { force: true });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  // Hold real persistence at each suspension point. The actual 500 ms timer
  // and stdout rejection handler acknowledge expiry; there is no sleep budget.
  for (const seam of ["lookup", "load-open", "load-read", "load-sync", "load-close", "mkdir", "open", "chmod", "stat", "read",
    "write-before", "write-visible", "sync", "close", "return", "publication-write", "publication-sync", "publication-close", "hook",
    "write-error", "close-error"] as const) {
    for (const buffered of [false, true]) test(`F1 admission survives the reducer deadline at ${seam} (buffered output: ${buffered})`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-await-"));
      expect(fs.existsSync(nativeFile())).toBe(false);
      const ledger = new FileClaudeDeliveryLedger();
      const { host, child, store } = await openNative(directory, options => {
        options.nativeQueuedSend = true; options.requestTimeoutMs = persistenceBudgetMs; options.memoryQueuePath = path.join(directory, "hook");
      }, ledger);
      const entry = { id: "incumbent", text: "fixture incumbent" };
      const reached = barrier(), hold = barrier(), expired = barrier(), bufferedExpired = barrier();
      let outputDeadlines = 0;
      const internals = host as unknown as {
        nativeWork: Promise<void>;
        requestTimeoutMs: number;
        noteNativeFailure(phase: string, error: unknown, observation?: ClaudeDeliveryState): void;
      };
      const failure = internals.noteNativeFailure.bind(host);
      const onFailure = spyOn(internals, "noteNativeFailure").mockImplementation((phase, error, observation) => {
        failure(phase, error, observation);
        if (phase === "reducer") {
          expired.release();
          if (!observation && ++outputDeadlines === 2) bufferedExpired.release();
        }
      });
      let armed = false, used = false;
      const pause = async (point: string) => {
        if (armed && !used && point === seam) { used = true; reached.release(); await hold.held; }
      };
      const publicationKind = "recordNativeAdmissionRestored" in ledger ? "native-admission-restored" : "native-consumed";
      const originalOpen = fs.promises.open.bind(fs.promises), originalMkdir = fs.promises.mkdir.bind(fs.promises);
      const originalAppend = fs.promises.appendFile.bind(fs.promises);
      const mkdir = spyOn(fs.promises, "mkdir").mockImplementation((async (...args: Parameters<typeof fs.promises.mkdir>) => {
        if (String(args[0]) === path.dirname(nativeFile())) await pause("mkdir");
        return originalMkdir(...args);
      }) as typeof fs.promises.mkdir);
      const open = spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
        const matching = armed && String(file) === nativeFile();
        if (matching) await pause(flags === "r" ? "load-open" : "open");
        const handle = await originalOpen(file, flags, mode);
        if (matching) {
          let kind = "";
          for (const method of ["chmod", "stat", "read", "readFile", "writeFile", "sync", "close"] as const) {
            const original = handle[method].bind(handle) as (...args: unknown[]) => Promise<unknown>;
            Object.assign(handle, { [method]: async (...args: unknown[]) => {
              if (method === "writeFile") kind = JSON.parse(String(args[0])).kind;
              if (flags === "r") await pause(`load-${method === "readFile" ? "read" : method}`);
              else {
                await pause(method === "writeFile" ? "write-before" : method);
                if (kind === publicationKind) await pause(`publication-${method === "writeFile" ? "write" : method}`);
                if (method === "writeFile" || method === "close") {
                  await pause(method === "writeFile" ? "write-error" : "close-error");
                  if (seam === "write-error" && method === "writeFile" && kind === "native-consumed") throw Object.assign(new Error("fixture write failure"), { code: "EIO" });
                }
              }
              const value = await original(...args);
              if (seam === "close-error" && method === "close" && flags === "a+" && kind === "native-consumed") throw Object.assign(new Error("fixture close failure"), { code: "EIO" });
              if (method === "writeFile") await pause("write-visible");
              return value;
            } });
          }
        }
        return handle;
      });
      const append = spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
        if (String(args[0]) === path.join(directory, "hook.consumed")) await pause("hook");
        return originalAppend(...args);
      });
      const consume = ledger.recordNativeConsumed.bind(ledger);
      const consuming = spyOn(ledger, "recordNativeConsumed").mockImplementation(async (...args) => {
        await pause("lookup"); const value = await consume(...args); await pause("return"); return value;
      });
      try {
        if (seam.startsWith("load-")) {
          const native = { version: 1 as const, sessionId, writerId: resultUuid(60), process: { pid: 4195150, startIdentity: "4195150:fixture" },
            inputUuid: resultUuid(61), intent: "may-have-written" as const };
          const previous = { id: "previous", text: "fixture previous input" };
          await ledger.recordNativeIntent(sessionId, previous, "turn-started", native);
          await ledger.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: previous.id,
            contentDigest: normalizeQueueEntry(previous).contentDigest, turnId: previous.id });
          await ledger.recordNativeTurnBoundary(sessionId, { ...native, resultUuid: resultUuid(62), turnId: previous.id, status: "completed" });
        }
        // The broker arms the confirmation timer after this write mark.
        // Keep the short deadline for the missing echo and the held reducer.
        const first = sendObserved(host, entry, () => { internals.requestTimeoutMs = deadlineMs; });
        await first.dispatched;
        expect(users(child)).toHaveLength(1);
        await expect(first.receipt).rejects.toThrow("Claude delivery confirmation timed out");
        if (seam.startsWith("load-")) {
          // Force the real cold lookup. The earlier closed proof requires sync.
          (ledger as unknown as { nativeSessions: Map<string, unknown> }).nativeSessions.clear();
        }
        armed = true; echo(child, users(child)[0]!);
        await reached.held;
        if (buffered) {
          child.emitJson({ type: "assistant", session_id: sessionId, uuid: resultUuid(99),
            message: { role: "assistant", content: [{ type: "text", text: "fixture continuation" }] } });
          child.emitJson({ type: "stream_event", session_id: sessionId,
            event: { type: "content_block_delta", delta: { type: "text_delta", text: "fixture delta" } } });
          await bufferedExpired.held;
        }
        await expired.held;
        const heldEvidence = await readConfirmedSendEvidence(evidenceOwner(entry), entry.id);
        if (heldEvidence) {
          expect(host.supportsQueuedSend).toBe(true); expect(host.acceptsInputDuringTurn).toBe(true);
        }
        expect(store.load(sessionId).filter(event => event.kind === "item" && event.deliveryEcho)).toHaveLength(
          seam === "hook" || seam.startsWith("publication-") && publicationKind === "native-admission-restored" ? 1 : 0);
        // The reducer and buffered output have already acknowledged their
        // real 500 ms deadlines. Give subsequent dispatch and result I/O
        // room to finish on a contended filesystem.
        internals.requestTimeoutMs = persistenceBudgetMs;
        const follow = sendObserved(host, { id: "follow", text: "fixture follow" });
        expect(users(child)).toHaveLength(1);
        hold.release(); await internals.nativeWork;
        const confirmed = await readConfirmedSendEvidence(evidenceOwner(entry), entry.id);
        if (seam === "write-error") expect(confirmed).toBeNull();
        else expect(confirmed).toMatchObject({ source: "claude-native-input", turnId: entry.id });
        expect(host.supportsQueuedSend).toBe(true); expect(host.acceptsInputDuringTurn).toBe(true);
        await follow.dispatched;
        expect(users(child)).toHaveLength(2);
        const after = sendObserved(host, { id: "after", text: "fixture after release" });
        await after.dispatched;
        expect(users(child)).toHaveLength(3);
        result(child, users(child).map(input => input.uuid), 71);
        expect(await follow.receipt).toMatchObject({ turnId: entry.id });
        expect(await after.receipt).toMatchObject({ turnId: entry.id });
        expect(users(child)).toHaveLength(3);
      } finally {
        hold.release(); armed = false;
        await cleanupAdmission(host, directory, [onFailure, consuming, append, open, mkdir]);
      }
    });
  }

  test("buffered output deadlines keep a confirmed follow-up on the running-turn queue route", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-buffered-queue-"));
    const { host, child, ledger, store } = await openNative(directory, options => {
      options.nativeQueuedSend = true; options.requestTimeoutMs = persistenceBudgetMs;
    }, new FileClaudeDeliveryLedger());
    const reached = barrier(), hold = barrier(), replayExpired = barrier(), bufferedExpired = barrier();
    const dispatched = barrier(), settled = barrier();
    const followWritten = Promise.withResolvers<void>();
    void followWritten.promise.catch(() => {});
    const internals = host as unknown as {
      nativeWork: Promise<void>;
      requestTimeoutMs: number;
      noteNativeFailure(phase: string, error: unknown, observation?: ClaudeDeliveryState): void;
    };
    const failure = internals.noteNativeFailure.bind(host);
    const onFailure = spyOn(internals, "noteNativeFailure").mockImplementation((phase, error, observation) => {
      failure(phase, error, observation);
      if (phase === "reducer") (observation ? replayExpired : bufferedExpired).release();
    });
    const consume = ledger.recordNativeConsumed.bind(ledger);
    ledger.recordNativeConsumed = async (...args) => {
      const value = await consume(...args); reached.release(); await hold.held; return value;
    };
    const journal = new RuntimeJournal(path.join(directory, "queue.sqlite"), { structuredHosts: true });
    const conversationId = "fixture-buffered-follow-up", operationId = "queue-follow";
    const progress = new DeliveryProgressStore(null);
    const entry = { id: "incumbent", text: "fixture incumbent" };
    const cleanups: Array<() => void> = [];
    try {
      const first = sendObserved(host, entry, () => { internals.requestTimeoutMs = deadlineMs; });
      await first.dispatched;
      expect(users(child)).toHaveLength(1);
      await expect(first.receipt).rejects.toThrow("Claude delivery confirmation timed out");
      echo(child, users(child)[0]!); await reached.held;
      child.emitJson({ type: "assistant", session_id: sessionId, uuid: resultUuid(99),
        message: { role: "assistant", content: [{ type: "text", text: "fixture continuation" }] } });
      await Promise.all([replayExpired.held, bufferedExpired.held]);
      // Both intentional observation deadlines have fired. Dispatch and
      // terminal evidence still need the normal persistence budget.
      internals.requestTimeoutMs = persistenceBudgetMs;
      expect(await readConfirmedSendEvidence(evidenceOwner(entry), entry.id)).toMatchObject({ source: "claude-native-input" });
      expect(host.supportsQueuedSend).toBe(true); expect(host.acceptsInputDuringTurn).toBe(true);
      journal.append({ scope: `session:${conversationId}`, kind: "session-status", payload: {
        conversationId, sessionKey: { engine: "claude", sessionId }, hostKind: "claude-broker", host: "hosted",
        turn: "idle", activeTurnId: null, capabilities: { steer: false, structuredAttention: true },
      } });
      const project = (event: RuntimeEvent) => {
        const projected = projectEngineHostEvent(conversationId, `claude:${sessionId}`, event);
        if (projected) journal.append(projected);
      };
      for (const event of store.load(sessionId)) project(event);
      const originalAppend = store.append.bind(store);
      const append = spyOn(store, "append").mockImplementation((id, event) => { originalAppend(id, event); project(event); });
      cleanups.push(() => append.mockRestore());
      journal.executeOperation({ kind: "send", operationId, idempotencyKey: operationId, conversationId,
        text: "fixture queued follow-up", policy: "queue", origin: { kind: "operator" } });
      progress.note(operationId, conversationId, { waitReason: "queued" });
      const queue = new StructuredDeliveryQueue({
        effects: async (kinds, after) => journal.effectBatch(100, kinds, after),
        status: async id => journal.operationResult(id)?.receipt ?? null,
        hostClaim: async () => "fixture-owner",
        transition: async (...args: Parameters<RuntimeJournal["transitionOperation"]>) => {
          journal.transitionOperation(...args);
          if (args[0] === operationId && !["delivering", "queued"].includes(args[1])) settled.release();
        }, progress,
      }, () => host);
      const originalSend = host.send.bind(host);
      const send = spyOn(host, "send").mockImplementation((entry, firstDispatch, authorize, observeTiming) => {
        dispatched.release();
        const receipt = originalSend(entry, firstDispatch, authorize, mark => {
          if (mark === "claude-write-end") followWritten.resolve();
          observeTiming?.(mark);
        });
        void receipt.then(value => {
          followWritten.reject(new Error(`Claude settled ${entry.id} before writing: ${JSON.stringify(value)}`));
        }, followWritten.reject);
        return receipt;
      });
      cleanups.push(() => send.mockRestore());
      const draining = queue.drain();
      await Promise.race([dispatched.held, draining.then(() => {
        throw new Error("Claude queue drained before dispatching the follow-up");
      })]);
      expect(users(child)).toHaveLength(1);
      hold.release();
      await followWritten.promise;
      expect(users(child)).toHaveLength(2);
      result(child, users(child).map(input => input.uuid), 98);
      await draining; await internals.nativeWork; await settled.held;
      expect(journal.operationResult(operationId)?.receipt).toMatchObject({ status: "delivered", turnId: entry.id });
      expect(progress.get(operationId)?.waitReason).not.toBe("awaiting-turn");
      expect(users(child)).toHaveLength(2);
      expect(store.load(sessionId).filter(event => event.kind === "item" && event.deliveryEcho?.operationId === entry.id)).toHaveLength(1);
    } finally {
      hold.release(); await host.release(); for (const cleanup of cleanups.reverse()) cleanup(); onFailure.mockRestore(); journal.close();
      fs.rmSync(nativeFile(), { force: true }); fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("consumed publication validates before admission and repeats the grant only for identical proof", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-validation-"));
    const ledger = new FileClaudeDeliveryLedger(directory);
    const entry = { id: "incumbent", text: "fixture validated echo" };
    const native = { version: 1 as const, sessionId, writerId: resultUuid(90), process: { pid: 4195150, startIdentity: "4195150:fixture" },
      inputUuid: resultUuid(91), intent: "may-have-written" as const };
    let grants = 0;
    const grant = () => { grants++; };
    try {
      await ledger.recordNativeIntent(sessionId, entry, "turn-started", native);
      const proof = { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
        contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id };
      for (const invalid of [{ ...proof, writerId: resultUuid(92) }, { ...proof, contentDigest: "0".repeat(64) },
        { ...proof, turnId: undefined }, { ...proof, canonicalUuid: resultUuid(92) },
        { ...proof, mergedInputUuids: [native.inputUuid, native.inputUuid], mergedContentDigest: proof.contentDigest }]) {
        expect(await ledger.recordNativeConsumed(sessionId, invalid as typeof proof, grant)).toBe("refused");
        expect(grants).toBe(0);
      }
      expect(await ledger.recordNativeConsumed(sessionId, proof, grant)).toBe("accepted");
      expect(grants).toBe(1);
      expect(await ledger.recordNativeConsumed(sessionId, proof, grant)).toBe("already-confirmed");
      expect(grants).toBe(2);
      expect(fs.readFileSync(path.join(directory, `${sessionId}.jsonl`), "utf8").trim().split("\n")).toHaveLength(2);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["other-input", "result-failure", "protocol"] as const)("an owned echo preserves independent %s containment", async fence => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-independent-"));
    const { host, child, ledger } = await openNative(directory, options => { options.nativeQueuedSend = true; options.requestTimeoutMs = 500; });
    const internals = host as unknown as { nativeWork: Promise<void> };
    const confirm = ledger.confirmNativeResult.bind(ledger);
    const timers = fence === "other-input" ? observeConfirmationTimers(host, "incumbent", "other") : null;
    try {
      const first = host.send({ id: "incumbent", text: "fixture incumbent" }); void first.catch(() => {});
      await until(() => users(child).length === 1);
      if (fence === "other-input") {
        const other = host.send({ id: "other", text: "fixture unresolved" }); void other.catch(() => {});
        await until(() => users(child).length === 2);
        timers!.forEntry("incumbent").expire();
        await expect(first).rejects.toThrow("timed out");
        timers!.forEntry("other").expire();
        await expect(other).rejects.toThrow("timed out");
      } else {
        echo(child, users(child)[0]!); await first;
        if (fence === "result-failure") {
          ledger.confirmNativeResult = async () => { throw Object.assign(new Error("fixture result failure"), { code: "EIO" }); };
          result(child, [users(child)[0]!.uuid], 95);
        } else child.emitJson({ type: "assistant", session_id: "different-session" });
        await internals.nativeWork;
      }
      echo(child, users(child)[0]!); await internals.nativeWork;
      expect(ledger.load(sessionId)[0]?.delivered).toBe(true);
      expect(host.supportsQueuedSend).toBe(false); expect(host.acceptsInputDuringTurn).toBe(false);
      expect(await host.send({ id: "after", text: "fixture refused follow-up" })).toEqual({
        outcome: "rejected", reason: "stale-turn",
        refusal: `claude-native-broker/admission: native-evidence-uncertain; outstanding=${fence === "other-input" ? 2 : 1}; expected=unset; observed=active; relation=same-or-unset`,
      });
      expect(users(child)).toHaveLength(fence === "other-input" ? 2 : 1);
    } finally {
      timers?.restore(); ledger.confirmNativeResult = confirm;
      await host.release(); fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const fails of [false, true]) test(`a reducer releases its own deadline containment only after a successful late result (failure: ${fails})`, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-late-result-"));
    const { host, child, ledger } = await openNative(directory, options => { options.nativeQueuedSend = true; options.requestTimeoutMs = 500; });
    const entered = barrier(), hold = barrier(), expired = barrier(), confirm = ledger.confirmNativeResult.bind(ledger);
    const internals = host as unknown as { nativeWork: Promise<void>; noteNativeFailure(phase: string, error: unknown, observation?: ClaudeDeliveryState): void };
    const failure = internals.noteNativeFailure.bind(host);
    const onFailure = spyOn(internals, "noteNativeFailure").mockImplementation((phase, error, observation) => {
      failure(phase, error, observation); if (phase === "reducer") expired.release();
    });
    ledger.confirmNativeResult = async (...args) => {
      const value = await confirm(...args);
      if (args[1].turnId === "incumbent") {
        entered.release(); await hold.held;
        if (fails) throw Object.assign(new Error("fixture result failure"), { code: "EIO" });
      }
      return value;
    };
    try {
      const first = host.send({ id: "incumbent", text: "fixture incumbent" }); void first.catch(() => {});
      await until(() => users(child).length === 1); echo(child, users(child)[0]!); await first;
      result(child, [users(child)[0]!.uuid], 96); await entered.held; await expired.held;
      expect(ledger.load(sessionId)[0]?.nativeResult).toBeDefined();
      expect(host.supportsQueuedSend).toBe(false);
      hold.release(); await internals.nativeWork;
      if (fails) {
        expect(host.supportsQueuedSend).toBe(false); expect(host.acceptsInputDuringTurn).toBe(false);
        expect(await host.send({ id: "after", text: "fixture refused follow-up" })).toEqual({
          outcome: "rejected", reason: "stale-turn",
          refusal: "claude-native-broker/admission: native-evidence-uncertain; outstanding=1; expected=unset; observed=active; relation=same-or-unset",
        });
        expect(users(child)).toHaveLength(1);
        return;
      }
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(host.supportsQueuedSend).toBe(true); expect(host.acceptsInputDuringTurn).toBe(true);
      const next = host.send({ id: "next", text: "fixture next turn" }); void next.catch(() => {});
      await until(() => users(child).length === 2); echo(child, users(child)[1]!); await next;
      const follow = host.send({ id: "follow", text: "fixture follow" }); void follow.catch(() => {});
      await until(() => users(child).length === 3); result(child, users(child).slice(1).map(input => input.uuid), 97);
      expect(await follow).toMatchObject({ turnId: "next" }); expect(users(child)).toHaveLength(3);
    } finally { hold.release(); await host.release(); onFailure.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("a writer revoked during consumed lookup cannot publish proof or grant admission", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-revoked-"));
    let owned = true;
    const { host, child, ledger, store } = await openNative(directory, options => {
      options.nativeQueuedSend = true; options.requestTimeoutMs = 500;
    });
    host.setWriterFence(() => owned);
    const reached = barrier(), hold = barrier(), consume = ledger.recordNativeConsumed.bind(ledger);
    ledger.recordNativeConsumed = async (...args) => { reached.release(); await hold.held; return consume(...args); };
    try {
      const first = host.send({ id: "incumbent", text: "fixture incumbent" }); void first.catch(() => {});
      await until(() => users(child).length === 1); await expect(first).rejects.toThrow("timed out");
      echo(child, users(child)[0]!); await reached.held;
      owned = false; hold.release(); await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
      expect(ledger.load(sessionId)[0]?.nativeConsumed).toBeUndefined();
      expect(host.supportsQueuedSend).toBe(false);
      expect(store.load(sessionId).filter(event => event.kind === "item" && event.deliveryEcho)).toHaveLength(0);
      expect(await host.send({ id: "after", text: "fixture refused follow-up" })).toEqual({
        outcome: "rejected", reason: "dead-host", refusal: "claude-native-broker/admission: writer-unavailable",
      });
      expect(users(child)).toHaveLength(1);
    } finally { hold.release(); await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  for (const terminal of ["interrupted", "error", "completed", "boundary-completed", "boundary-error", "none"] as const) {
    test(`F2 historical consumed ledger retains confirmation after ${terminal}`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-history-"));
      expect(fs.existsSync(nativeFile())).toBe(false);
      const ledger = new FileClaudeDeliveryLedger();
      const entry = { id: "incumbent", text: "fixture historical input" };
      const native = { version: 1 as const, sessionId, writerId: resultUuid(80), process: { pid: 4195150, startIdentity: "4195150:fixture" },
        inputUuid: resultUuid(81), intent: "may-have-written" as const };
      let host: ClaudeStreamBrokerHost | undefined;
      try {
        // These production methods emit the bytes released writers used; none
        // of those writers emitted an admission receipt.
        await ledger.recordNativeIntent(sessionId, entry, "turn-started", native);
        await ledger.recordNativeConsumed(sessionId, { ...native, canonicalUuid: native.inputUuid, entryId: entry.id,
          contentDigest: normalizeQueueEntry(entry).contentDigest, turnId: entry.id });
        const proof = { ...native, resultUuid: resultUuid(82), inputUuids: [native.inputUuid], turnId: entry.id };
        if (terminal === "interrupted" || terminal === "error") await ledger.recordNativeTerminal(sessionId, { ...proof, status: terminal });
        if (terminal === "completed") await ledger.confirmNativeResult(sessionId, { ...proof, status: "completed" });
        if (terminal.startsWith("boundary-")) await ledger.recordNativeTurnBoundary(sessionId, { ...proof,
          status: terminal === "boundary-completed" ? "completed" : "error" });
        const bytes = fs.readFileSync(nativeFile(), "utf8");
        const reopened = new FileClaudeDeliveryLedger();
        const active = await openNative(directory, options => { options.nativeQueuedSend = true; }, reopened);
        host = active.host;
        expect(await reopened.loadDurable(sessionId)).toMatchObject([{ delivered: true, confirmation: "operation-bound",
          engineMessageId: native.inputUuid, native: { inputUuid: native.inputUuid }, nativeConsumed: { turnId: entry.id } }]);
        expect(await readConfirmedSendEvidence(evidenceOwner(entry), entry.id)).toMatchObject({
          source: terminal === "completed" ? "claude-native-result" : "claude-native-input", turnId: entry.id, inputUuid: native.inputUuid });
        expect(host.supportsQueuedSend).toBe(true); expect(host.acceptsInputDuringTurn).toBe(true);
        expect(users(active.child)).toHaveLength(0);
        expect(fs.readFileSync(nativeFile(), "utf8")).toBe(bytes);
      } finally {
        await host?.release(); fs.rmSync(nativeFile(), { force: true }); fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  test.each([
    { option: true, setting: undefined, version: "2.1.325", enabled: true },
    { option: undefined, setting: undefined, version: "2.1.325", enabled: true },
    { option: false, setting: "1", version: "2.1.325", enabled: false },
    { option: true, setting: "0", version: "2.1.325", enabled: false },
    { option: true, setting: "invalid", version: "2.1.325", enabled: false },
    { option: undefined, setting: undefined, version: "2.1.334", enabled: true },
    { option: true, setting: "0", version: "2.1.334", enabled: false },
    { option: undefined, setting: undefined, version: "2.1.354", enabled: true },
    { option: undefined, setting: undefined, version: "2.1.358", enabled: true },
    { option: true, setting: "1", version: "2.1.357", enabled: false },
    { option: true, setting: "1", version: "2.1.332", enabled: false },
    { option: true, setting: "1", version: "2.1.335", enabled: false },
    { option: true, setting: "1", version: "2.1.337", enabled: false },
    { option: true, setting: "1", version: "2.1.353", enabled: false },
    { option: true, setting: "1", version: "2.1.355", enabled: false },
    { option: true, setting: "1", version: "2.1.324", enabled: false },
    { option: true, setting: "1", version: undefined, enabled: false },
  ])("native admission uses the verified version and fail-closed kill switch: %j", async ({ option, setting, version, enabled }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-setting-"));
    const { host } = await openNative(directory, options => {
      options.nativeQueuedSend = option;
      options.env = { NODE_ENV: "test", ...(setting === undefined ? {} : { LLV_CLAUDE_NATIVE_QUEUED_SEND: setting }) };
      options.readAuthStatus = () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", version });
    });
    try { expect(host.supportsQueuedSend).toBe(enabled); }
    finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["included", "omitted"] as const)("a native follower stays pending past the echo timeout and is %s in the result", async membership => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-confirmation-"));
    const { host, child, ledger, store } = await openNative(directory, options => { options.nativeQueuedSend = true; });
    const follower = { id: "follower", text: "fixture follower" };
    const timers = observeConfirmationTimers(host, follower.id);
    try {
      const incumbent = host.send({ id: "incumbent", text: "fixture incumbent" });
      void incumbent.catch(() => {});
      await until(() => users(child).length === 1);
      echo(child, users(child)[0]!);
      await incumbent;
      const sent = host.send(follower);
      let outcome: string | null = null;
      void sent.then(() => { outcome = "delivered"; }, () => { outcome = "uncertain"; });
      await until(() => users(child).length === 2);
      const confirmation = timers.forEntry(follower.id);
      const elapsed = 3 * 60_000;
      if (confirmation.delay <= elapsed) confirmation.expire();
      expect(confirmation.delay).toBe(10 * 60_000);
      expect(outcome).toBeNull();
      result(child, users(child).slice(0, membership === "included" ? 2 : 1).map(input => input.uuid), 1);
      if (membership === "included") {
        expect(await sent).toMatchObject({ turnId: "incumbent" });
        expect(await host.send(follower)).toMatchObject({ turnId: "incumbent" });
      } else {
        await until(() => store.load(sessionId).some(event => event.kind === "turn-ended" && event.turnId === "incumbent"));
        expect(outcome).toBeNull();
        // The turn it waited behind has ended: one last window, then uncertain.
        confirmation.expire();
        await Bun.sleep(5);
        expect(outcome).toBeNull();
        expect(timers.forEntry(follower.id).delay).toBe(10 * 60_000);
        timers.forEntry(follower.id).expire();
        await expect(sent).rejects.toThrow("Claude delivery confirmation timed out");
        expect(ledger.load(sessionId).find(row => row.entry.id === follower.id)?.delivered).toBe(false);
      }
      expect(users(child)).toHaveLength(2);
    } finally { timers.restore(); await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("native admission permits two followers, defers overflow and settles a prefix without phantom turns", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-admission-"));
    const { host, child, ledger, store } = await openNative(directory, options => { options.nativeQueuedSend = true; });
    const entries = ["decision", "first", "second", "overflow"].map(id => ({ id, text: `fixture ${id}` }));
    try {
      const pending = entries.slice(0, 3).map(entry => host.send(entry));
      pending.forEach(promise => { void promise.catch(() => {}); });
      await until(() => users(child).length === 3);
      expect(host.agentStateMemory()).toMatchObject({ activeTurnRef: "decision", nativeTurnId: users(child)[0]!.uuid });
      expect(host.agentStateMemory().startedAt).toBeNumber();
      expect(host.reconcileAgentStateTerminal("decision", users(child)[0]!.uuid as string, 1000)).toBe(false);
      expect(ledger.load(sessionId).every(row => !row.nativeResult)).toBe(true);
      expect(await host.send(entries[3]!)).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: input-window-full; outstanding=3; expected=unset; observed=active; relation=same-or-unset" });
      expect(ledger.load(sessionId)).toHaveLength(3);
      echo(child, users(child)[1]!);
      result(child, [users(child)[0]!.uuid], 1);
      await pending[0];
      await until(() => store.load(sessionId).some(event => event.kind === "turn-started" && event.turnId === "first"));
      let historyReads = 0;
      const readHistory = ledger.loadDurable.bind(ledger);
      ledger.loadDurable = async (...args) => { historyReads++; return readHistory(...args); };
      await processedEcho(host, child, { ...users(child)[2], message: { role: "user", content: [
        { type: "text", text: entries[1]!.text + "\n" }, { type: "text", text: entries[2]!.text },
      ] } });
      expect(Boolean(ledger.load(sessionId)[2]?.nativeConsumed?.mergedInputUuids)).toBe(true);
      expect(historyReads).toBe(0);
      expect(host.agentStateMemory()).toMatchObject({ activeTurnRef: "first", nativeTurnId: users(child)[1]!.uuid,
        deliveredNativeTurnId: users(child)[0]!.uuid });
      expect(host.reconcileAgentStateTerminal("first", users(child)[1]!.uuid as string, 1000)).toBe(false);
      expect(ledger.load(sessionId).slice(1).map(row => row.delivered)).toEqual([false, false]);
      const joined = host.send(entries[3]!); void joined.catch(() => {});
      await until(() => users(child).length === 4);
      result(child, users(child).slice(1).map(input => input.uuid), 2);
      expect(await Promise.all([...pending.slice(1), joined])).toEqual([
        { outcome: "queued-next-turn", turnId: "first" }, { outcome: "steered", turnId: "first" }, { outcome: "steered", turnId: "first" },
      ]);
      expect(host.agentStateMemory()).toMatchObject({ activeTurnRef: null, nativeTurnId: null, startedAt: null,
        deliveredNativeTurnId: users(child)[3]!.uuid });
      const after = { id: "after-batch", text: "fixture after batch" };
      const later = host.send(after); void later.catch(() => {});
      await until(() => users(child).length === 5);
      result(child, [users(child)[4]!.uuid], 3); await later;
      for (const entry of [...entries, after]) await host.send({ ...entry, attemptTurnId: "obsolete-attempt" });
      expect(users(child)).toHaveLength(5);
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended").map(event => event.turnId))
        .toEqual(["decision", "first", "after-batch"]);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each([undefined, null, "named-turn"])("native attempt fence preserves caller fence %j", async expectedTurnId => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-attempt-"));
    const { host, child, ledger } = await openNative(directory, options => { options.nativeQueuedSend = true; });
    try {
      const first = host.send({ id: "decision", text: "fixture decision" }); void first.catch(() => {});
      await until(() => users(child).length === 1);
      echo(child, users(child)[0]!); await first;
      const entry = { id: "follow-up", text: "fixture follow-up", expectedTurnId };
      expect(await host.send({ ...entry, attemptTurnId: "old-turn" })).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: `claude-native-broker/admission: turn-fence-mismatch; outstanding=1; expected=${expectedTurnId === undefined ? "unset" : expectedTurnId === null ? "idle" : "active"}; observed=active; relation=changed` });
      expect(ledger.load(sessionId)).toHaveLength(1);
      const pending = host.send({ ...entry, attemptTurnId: "decision" }); void pending.catch(() => {});
      if (expectedTurnId !== undefined) {
        expect(await pending).toEqual({ outcome: "rejected", reason: "stale-turn",
          refusal: `claude-native-broker/admission: turn-fence-mismatch; outstanding=1; expected=${expectedTurnId === null ? "idle" : "active"}; observed=active; relation=changed` });
        expect(users(child)).toHaveLength(1);
      } else {
        await until(() => users(child).length === 2);
        expect(JSON.stringify(ledger.load(sessionId))).not.toContain("attemptTurnId");
        result(child, users(child).map(input => input.uuid), 1);
        expect(await pending).toMatchObject({ turnId: "decision" });
        expect(await host.send({ ...entry, attemptTurnId: "new-attempt" })).toMatchObject({ turnId: "decision" });
        expect(users(child)).toHaveLength(2);
      }
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("native replay byte capacity defers an unwritten image until the prior batch ends", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-replay-capacity-"));
    const bytes = Buffer.alloc(8 * 1024 * 1024);
    const image = { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length };
    let reads = 0;
    const { host, child, ledger } = await openNative(directory, options => {
      options.nativeQueuedSend = true; options.readImage = () => { reads++; return bytes; };
    });
    const entries = ["first", "second", "overflow"].map(id => ({ id, text: `fixture ${id}`, images: [image] }));
    try {
      const pending = entries.slice(0, 2).map(entry => host.send(entry));
      pending.forEach(promise => { void promise.catch(() => {}); });
      await until(() => users(child).length === 2);
      expect(await host.send(entries[2]!)).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: replay-window-full; outstanding=2; expected=unset; observed=active; relation=same-or-unset" });
      expect(reads).toBe(2);
      expect(ledger.load(sessionId)).toHaveLength(2);
      result(child, users(child).map(input => input.uuid), 1); await Promise.all(pending);
      const later = host.send(entries[2]!); void later.catch(() => {});
      await until(() => users(child).length === 3);
      result(child, [users(child)[2]!.uuid], 2);
      expect(await later).toMatchObject({ turnId: "overflow" });
      expect(reads).toBe(3);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("a late exact incumbent echo restores native admission without inventing a result", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-late-echo-"));
    let release!: () => void, published!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const persisted = new Promise<void>(resolve => { published = resolve; });
    const { host, child, ledger, store } = await openNative(directory, (options, ledger) => {
      options.nativeQueuedSend = true; options.requestTimeoutMs = 500;
      const consume = ledger.recordNativeConsumed.bind(ledger);
      ledger.recordNativeConsumed = async (...args) => {
        const result = await consume(...args);
        published();
        await held;
        return result;
      };
    });
    try {
      const a = { id: "incumbent", text: "fixture incumbent" };
      const first = host.send(a); void first.catch(() => {});
      await until(() => users(child).length === 1);
      await expect(first).rejects.toThrow("timed out");
      expect(host.supportsQueuedSend).toBe(false);
      const unrelated = await processedEcho(host, child, { ...users(child)[0]!, message: { role: "user", content: "different input" } });
      expect(unrelated).not.toHaveProperty("deliveryEcho");
      expect(ledger.load(sessionId)[0]?.nativeConsumed).toBeUndefined();
      expect(host.supportsQueuedSend).toBe(false);
      const replay = processedEcho(host, child, users(child)[0]!);
      // Hold the broker continuation after persistence and verify main's
      // admission guarantee at that boundary, then acknowledge the replay.
      await persisted;
      expect(ledger.load(sessionId)[0]?.nativeConsumed).toMatchObject({ entryId: a.id, turnId: a.id });
      expect(host.supportsQueuedSend).toBe(true);
      expect(host.acceptsInputDuringTurn).toBe(true);
      release();
      expect(await replay).toMatchObject({ deliveryEcho: { operationId: a.id }, turnId: a.id });
      expect(host.supportsQueuedSend).toBe(true);
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: a.id });
      expect(ledger.load(sessionId)[0]?.nativeResult).toBeUndefined();
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended")).toEqual([]);
      expect(store.load(sessionId).filter(event => event.kind === "turn-started").map(event => event.turnId)).toEqual([a.id]);
      const follow = host.send({ id: "follow", text: "fixture follow" }); void follow.catch(() => {});
      await until(() => users(child).length === 2);
      expect(store.load(sessionId).filter(event => event.kind === "item" && event.deliveryEcho?.operationId === a.id)).toHaveLength(1);
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended")).toHaveLength(0);
      result(child, users(child).map(input => input.uuid), 1);
      expect(await follow).toMatchObject({ turnId: a.id });
      expect(users(child)).toHaveLength(2);
    } finally { release(); await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("native admission retains the manual compaction fence", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-compact-fence-"));
    const { host, child, ledger } = await openNative(directory, options => { options.nativeQueuedSend = true; });
    try {
      const compacting = host.compact({ operationId: "fixture-compact", threadId: sessionId });
      void compacting.catch(() => {});
      expect(await host.send({ id: "during-compact", text: "fixture input" })).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: compaction-pending; outstanding=0; expected=unset; observed=idle; relation=same-or-unset" });
      expect(users(child)).toHaveLength(1);
      expect(ledger.load(sessionId)).toEqual([]);
      child.emitJson({ type: "system", subtype: "compact_boundary", session_id: sessionId, uuid: resultUuid(1) });
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, uuid: resultUuid(2) });
      await compacting;
      const later = host.send({ id: "during-compact", text: "fixture input" }); void later.catch(() => {});
      await until(() => users(child).length === 2);
      result(child, [users(child)[1]!.uuid], 3);
      expect(await later).toMatchObject({ turnId: "during-compact" });
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("finite stdout backlog retains the terminal after slow persistence", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-backlog-"));
    const { host, child, ledger, store } = await openNative(directory);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const consume = ledger.recordNativeConsumed.bind(ledger);
    ledger.recordNativeConsumed = async (...args) => { entered(); await held; return consume(...args); };
    try {
      const sending = host.send({ id: "burst-original", text: "fixture instruction" });
      void sending.catch(() => {});
      await until(() => users(child).length === 1);
      const input = users(child)[0]!;
      const frames = [{ ...input, isReplay: true },
        ...Array.from({ length: 513 }, () => ({ type: "system", subtype: "status", session_id: sessionId })),
        { type: "result", subtype: "success", session_id: sessionId, uuid: resultUuid(1),
          user_message_uuid: input.uuid, user_message_uuids: [input.uuid] }];
      child.stdout.write(frames.map(frame => JSON.stringify(frame) + "\n").join(""));
      await writing;
      expect(child.stdout.isPaused()).toBe(true);
      release();
      await sending;
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended"));
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(ledger.load(sessionId)[0]?.nativeResult?.resultUuid).toBe(resultUuid(1));
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended")).toHaveLength(1);
      expect(await host.send({ id: "burst-original", text: "fixture instruction" })).toMatchObject({ turnId: "burst-original" });
      expect(users(child)).toHaveLength(1);
      const later = host.send({ id: "after-burst", text: "fixture later" }); void later.catch(() => {});
      await until(() => users(child).length === 2);
      result(child, [users(child)[1]!.uuid], 2);
      expect(await later).toMatchObject({ turnId: "after-burst" });
      expect(users(child)).toHaveLength(2);
    } finally { release(); await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each([{ membership: undefined }, { membership: [] }, { membership: ["invalid"] }])("incumbent terminal without usable membership closes only its turn (%j)", async ({ membership }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-anchor-"));
    let active = await openNative(directory);
    const entry = { id: "incumbent", text: "fixture instruction" };
    try {
      const pending = active.host.send(entry).catch(() => null);
      await until(() => users(active.child).length === 1);
      active.child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success",
        user_message_uuid: users(active.child)[0]!.uuid, user_message_uuids: membership });
      await until(() => active.store.load(sessionId).some(event => event.kind === "turn-ended"));
      expect(await active.host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(active.ledger.load(sessionId)[0]).toMatchObject({ delivered: false, nativeTurnBoundary: { resultUuid: resultUuid(1) } });
      const later = active.host.send({ id: "later", text: "fixture next" });
      await until(() => users(active.child).length === 2);
      // Replay of the old terminal cannot close the next turn.
      active.child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success",
        user_message_uuid: users(active.child)[0]!.uuid });
      result(active.child, [users(active.child)[1]!.uuid], 2);
      expect(await later).toMatchObject({ turnId: "later" });
      expect(active.ledger.load(sessionId)[0]?.delivered).toBe(false);
      await active.host.release(); await pending;
      for (let iteration = 0; iteration < 2; iteration++) {
        active = await openNative(directory);
        await expect(active.host.send(entry)).rejects.toThrow("uncertain");
        expect(users(active.child)).toHaveLength(0);
        expect(active.store.load(sessionId).filter(event => event.kind === "turn-ended" && event.claudeResultUuid === resultUuid(1))).toHaveLength(1);
        await active.host.release();
      }
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["session", "input", "result", "subagent", "tool", "writer"])("incomplete terminal refuses a foreign %s anchor", async kind => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-foreign-anchor-"));
    let owns = true;
    const active = await openNative(directory);
    active.host.setWriterFence(() => owns);
    try {
      const sending = active.host.send({ id: "incumbent", text: "fixture" }).catch(() => null);
      await until(() => users(active.child).length === 1);
      const frame = { type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success",
        user_message_uuid: users(active.child)[0]!.uuid };
      Object.assign(frame, kind === "session" ? { session_id: resultUuid(99) } : kind === "input" ? { user_message_uuid: resultUuid(99) }
          : kind === "result" ? { uuid: "invalid" } : kind === "subagent" ? { agent_id: "worker" }
          : kind === "tool" ? { parent_tool_use_id: "tool" } : {});
      if (kind === "writer") owns = false;
      active.child.emitJson(frame);
      await (active.host as unknown as { nativeWork: Promise<void> }).nativeWork;
      expect(await active.host.health()).toMatchObject({ activeTurnRef: "incumbent" });
      expect(active.ledger.load(sessionId)[0]?.nativeTurnBoundary).toBeUndefined();
      expect(active.store.load(sessionId).filter(event => event.kind === "turn-ended")).toHaveLength(0);
      await active.host.release(); await sending;
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("incomplete membership leaves already-written followers uncertain without a phantom running turn", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-unknown-members-"));
    const { host, child, ledger, store } = await openNative(directory);
    try {
      const first = host.send({ id: "first", text: "fixture first" }).catch(() => null);
      await until(() => users(child).length === 1);
      const follower = host.send({ id: "follower", text: "fixture follower" }).catch(() => null);
      await until(() => users(child).length === 2);
      child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success", user_message_uuid: users(child)[0]!.uuid });
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended"));
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(ledger.load(sessionId).map(row => row.delivered)).toEqual([false, false]);
      expect(await host.send({ id: "later", text: "fixture later" })).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: native-evidence-uncertain; outstanding=1; expected=unset; observed=idle; relation=same-or-unset" });
      expect(users(child)).toHaveLength(2);
      await host.release(); await first; await follower;
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["result-only", "assistant", "assistant-without-anchor", "error", "interrupted"] as const)(
    "late follower membership retains its original owner after an incomplete boundary (%s)", async mode => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-late-member-"));
      const { host, child, ledger, store } = await openNative(directory);
      const firstEntry = { id: "first", text: "fixture first" };
      const nextEntry = { id: "follower", text: "fixture follower" };
      try {
        const first = host.send(firstEntry).catch(() => null);
        await until(() => users(child).length === 1);
        const follower = host.send(nextEntry).catch(error => error as Error);
        await until(() => users(child).length === 2);
        child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success",
          user_message_uuid: users(child)[0]!.uuid });
        await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
        expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
        expect(ledger.load(sessionId).map(row => row.delivered)).toEqual([false, false]);
        // Neither hostile membership nor an echo can manufacture a receipt.
        for (const inputUuids of [[resultUuid(99)], [users(child)[1]!.uuid, users(child)[1]!.uuid],
          [users(child)[1]!.uuid, users(child)[0]!.uuid]]) {
          result(child, inputUuids, 2);
          await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
          expect(ledger.load(sessionId).map(row => row.delivered)).toEqual([false, false]);
        }
        echo(child, users(child)[1]!);
        await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
        expect(ledger.load(sessionId)[1]?.delivered).toBe(false);
        if (mode.startsWith("assistant")) {
          child.emitJson({ type: "assistant", session_id: sessionId,
            ...(mode === "assistant" ? { user_message_uuid: users(child)[1]!.uuid } : {}),
            message: { id: "fixture-assistant", role: "assistant", content: [{ type: "text", text: "fixture response" }] } });
          await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
          expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: nextEntry.id });
        }
        const terminal = mode === "error" || mode === "interrupted";
        child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(3),
          subtype: terminal ? mode === "error" ? "error_during_execution" : "interrupted" : "success",
          is_error: terminal, user_message_uuid: users(child)[1]!.uuid, user_message_uuids: [users(child)[1]!.uuid] });
        const receipt = await follower;
        if (terminal) expect(receipt).toBeInstanceOf(Error);
        else expect(receipt).toMatchObject({ turnId: nextEntry.id });
        await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
        expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
        expect(ledger.load(sessionId)[0]?.delivered).toBe(false);
        expect(ledger.load(sessionId)[1]?.delivered).toBe(!terminal);
        expect(store.load(sessionId).filter(event => event.kind === "turn-ended").map(event => event.turnId))
          .toEqual([firstEntry.id, nextEntry.id]);
        if (terminal) await expect(host.send(nextEntry)).rejects.toThrow("uncertain");
        else expect(await host.send(nextEntry)).toMatchObject({ turnId: nextEntry.id });
        expect(users(child)).toHaveLength(2);
        await host.release(); await first;
        const restored = await openNative(directory);
        try {
          await expect(restored.host.send(firstEntry)).rejects.toThrow("uncertain");
          if (terminal) await expect(restored.host.send(nextEntry)).rejects.toThrow("uncertain");
          else expect(await restored.host.send(nextEntry)).toMatchObject({ turnId: nextEntry.id });
          expect(users(restored.child)).toHaveLength(0);
          expect(restored.store.load(sessionId).filter(event => event.kind === "turn-ended").map(event => event.turnId))
            .toEqual([firstEntry.id, nextEntry.id]);
        } finally { await restored.host.release(); }
      } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
    });

  test.each([false, true])("permission frames retain wire order across a held result (cancelled: %s)", async cancelled => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-control-order-"));
    const { host, child, ledger } = await openNative(directory);
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const persisting = new Promise<void>(resolve => { entered = resolve; });
    const confirm = ledger.confirmNativeResult.bind(ledger);
    ledger.confirmNativeResult = async (...args) => {
      const accepted = await confirm(...args);
      if (args[1].turnId === "first") { entered(); await held; }
      return accepted;
    };
    try {
      const first = host.send({ id: "first", text: "fixture first" });
      await until(() => users(child).length === 1);
      const follower = host.send({ id: "follower", text: "fixture follower" });
      await until(() => users(child).length === 2);
      child.emitJson({ type: "control_request", request_id: "old-permission", request: { subtype: "can_use_tool" } });
      const answered = host.answer("old-permission", { behavior: "deny" });
      result(child, [users(child)[0]!.uuid], 1);
      await persisting;
      // This send entered the lane before the new request, but must observe
      // that request's arrival before it may persist an intent or write.
      const third = host.send({ id: "third", text: "fixture third" });
      child.emitJson({ type: "control_request", request_id: "next-permission", request: { subtype: "can_use_tool" } });
      child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "old-permission" } });
      await answered; // An existing answer remains live while result persistence waits.
      if (cancelled) child.emitJson({ type: "control_cancel_request", request_id: "next-permission" });
      release();
      await first;
      expect(await third).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: persistence-pending; outstanding=1; expected=unset; observed=active; relation=same-or-unset" });
      expect(ledger.load(sessionId).map(row => row.entry.id)).toEqual(["first", "follower"]);
      await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
      expect(await host.health()).toMatchObject({ activeTurnRef: "follower", pendingAttention: cancelled ? [] : ["next-permission"] });
      result(child, [users(child)[1]!.uuid], 2);
      expect(await follower).toMatchObject({ turnId: "follower" });
      await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
      expect(await host.health()).toMatchObject({ status: "idle", pendingAttention: [] });
      expect(users(child)).toHaveLength(2);
    } finally { release(); await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("a cut between an incomplete boundary and its event restores the boundary without a receipt", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-anchor-cut-"));
    let active = await openNative(directory, options => {
      const store = options.eventStore!;
      options.eventStore = { load: id => store.load(id), append: (id, event) => {
        if (event.kind === "turn-ended") throw new Error("fixture projection unavailable");
        store.append(id, event);
      } };
    });
    const entry = { id: "incumbent", text: "fixture instruction" };
    try {
      const sending = active.host.send(entry).catch(() => null);
      await until(() => users(active.child).length === 1);
      active.child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success", user_message_uuid: users(active.child)[0]!.uuid });
      await sending;
      expect(active.ledger.load(sessionId)[0]).toMatchObject({ delivered: false, nativeTurnBoundary: { resultUuid: resultUuid(1) } });
      await active.host.release();
      active = await openNative(directory);
      expect(active.store.load(sessionId).filter(event => event.kind === "turn-ended" && event.claudeResultUuid === resultUuid(1))).toHaveLength(1);
      await expect(active.host.send(entry)).rejects.toThrow("uncertain");
      expect(users(active.child)).toHaveLength(0);
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each([true, false])("restored legacy replay confirms its original receipt after its terminal boundary (canonical UUID: %s)", async canonical => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-legacy-late-echo-"));
    const entry = { id: "old-operation", text: "fixture legacy", expectedTurnId: null };
    new FileClaudeDeliveryLedger(path.join(directory, "ledger")).recordQueued(sessionId, entry, "turn-started");
    const { host, child, ledger, store } = await openNative(directory);
    try {
      const sent = host.send({ ...entry, expectedTurnId: undefined, attemptTurnId: null });
      await until(() => users(child).length === 1);
      expect(users(child)[0]!.uuid).toBeUndefined();
      child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success" });
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended"));
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      echo(child, { ...users(child)[0]!, uuid: canonical ? resultUuid(2) : undefined });
      expect(await sent).toMatchObject({ turnId: entry.id });
      expect(ledger.load(sessionId)[0]).toMatchObject({ delivered: true, engineMessageId: canonical ? resultUuid(2) : null });
      await host.send(entry);
      expect(users(child)).toHaveLength(1);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("an exact late incumbent replay after an incomplete boundary settles only its original receipt", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-anchor-late-echo-"));
    const { host, child, ledger, store } = await openNative(directory);
    try {
      const first = host.send({ id: "incumbent", text: "fixture incumbent" });
      await until(() => users(child).length === 1);
      child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success", user_message_uuid: users(child)[0]!.uuid });
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended"));
      expect(ledger.load(sessionId)[0]?.delivered).toBe(false);
      const later = host.send({ id: "later", text: "fixture later" });
      await until(() => users(child).length === 2);
      echo(child, users(child)[0]!);
      expect(await first).toMatchObject({ turnId: "incumbent" });
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "later" });
      expect(ledger.load(sessionId).map(row => row.delivered)).toEqual([true, false]);
      result(child, [users(child)[1]!.uuid], 2);
      expect(await later).toMatchObject({ turnId: "later" });
      expect(users(child)).toHaveLength(2);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("a historical native boundary cannot terminate a restored legacy input", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-old-legacy-"));
    const legacy = { id: "legacy", text: "fixture legacy", expectedTurnId: null };
    new FileClaudeDeliveryLedger(path.join(directory, "ledger")).recordQueued(sessionId, legacy, "turn-started");
    const { host, child, store } = await openNative(directory);
    try {
      const first = host.send({ id: "first", text: "fixture first" }).catch(() => null);
      await until(() => users(child).length === 1);
      const old = { type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success", user_message_uuid: users(child)[0]!.uuid };
      child.emitJson(old);
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended"));
      const second = host.send({ id: "second", text: "fixture second" });
      await until(() => users(child).length === 2);
      result(child, [users(child)[1]!.uuid], 2);
      await second;
      const restored = host.send(legacy);
      await until(() => users(child).length === 3);
      child.emitJson(old);
      await (host as unknown as { nativeWork: Promise<void> }).nativeWork;
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: legacy.id });
      echo(child, { ...users(child)[2]!, uuid: resultUuid(3) });
      expect(await restored).toMatchObject({ turnId: legacy.id });
      child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(4), subtype: "success", user_message_uuid: resultUuid(3) });
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended" && event.turnId === legacy.id));
      expect(users(child)).toHaveLength(3);
      await host.release(); await first;
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["append", "writer"] as const)("incomplete boundary cannot project after %s fails at persistence", async kind => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-anchor-persistence-"));
    let owns = true;
    const active = await openNative(directory, (_options, ledger) => {
      const persist = ledger.recordNativeTurnBoundary.bind(ledger);
      ledger.recordNativeTurnBoundary = async (...args) => {
        if (kind === "append") throw new Error("fixture append unavailable");
        const result = await persist(...args);
        owns = false;
        return result;
      };
    });
    active.host.setWriterFence(() => owns);
    try {
      const sending = active.host.send({ id: "incumbent", text: "fixture" }).catch(() => null);
      await until(() => users(active.child).length === 1);
      active.child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "success", user_message_uuid: users(active.child)[0]!.uuid });
      await (active.host as unknown as { nativeWork: Promise<void> }).nativeWork;
      expect(active.store.load(sessionId).filter(event => event.kind === "turn-ended")).toHaveLength(0);
      expect(active.ledger.load(sessionId)[0]?.delivered).toBe(false);
      expect(Boolean(active.ledger.load(sessionId)[0]?.nativeTurnBoundary)).toBe(kind === "writer");
      expect(users(active.child)).toHaveLength(1);
      await active.host.release(); await sending;
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each([false, true])("early queued echo retains its own next result (missing initial echo: %s)", async (missingEcho) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-early-"));
    const { host, child, ledger, store } = await openNative(directory);
    const entries = ["decision", "follow-up-one", "follow-up-two"].map(id => ({ id, text: `fixture ${id}` }));
    try {
      const a = host.send(entries[0]!); void a.catch(() => {});
      await until(() => users(child).length === 1);
      if (!missingEcho) { echo(child, users(child)[0]!); expect(await a).toMatchObject({ turnId: entries[0]!.id }); }
      const b = host.send(entries[1]!); void b.catch(() => {});
      await until(() => users(child).length === 2);
      await processedEcho(host, child, users(child)[1]!);
      expect(ledger.load(sessionId)[1]?.nativeConsumed).toBeDefined();
      expect(ledger.load(sessionId)[1]?.delivered).toBe(false);
      expect(await host.send(entries[2]!)).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: input-window-full; outstanding=2; expected=unset; observed=active; relation=same-or-unset" });
      result(child, [users(child)[0]!.uuid], 1);
      expect(await a).toMatchObject({ turnId: entries[0]!.id });
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended"));
      expect(await host.health()).toMatchObject({ activeTurnRef: entries[1]!.id, status: "active" });
      // A repeated old result must never close B.
      result(child, [users(child)[0]!.uuid], 1);
      result(child, [users(child)[1]!.uuid], 2);
      expect(await b).toMatchObject({ turnId: entries[1]!.id });
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      const c = host.send(entries[2]!); void c.catch(() => {});
      await until(() => users(child).length === 3);
      result(child, [users(child)[2]!.uuid], 3);
      expect(await c).toMatchObject({ turnId: entries[2]!.id });
      for (const entry of entries) await host.send(entry);
      expect(users(child)).toHaveLength(3);
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended").map(event => event.turnId)).toEqual(entries.map(entry => entry.id));
      expect(ledger.load(sessionId).every(row => row.nativeResult)).toBe(true);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each(["natural", "released", "releasing", "exited"] as const)("native results received at process close survive pending persistence (%s)", async (mode) => {
    const ownedRelease = mode === "released" || mode === "releasing";
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-close-proof-"));
    let openProof!: () => void;
    const proofGate = new Promise<void>(resolve => { openProof = resolve; });
    let entered = false, alive = true;
    const { host, child, ledger, store } = await openNative(directory, (options, file, process) => {
      options.shutdownGraceMs = 5_000;
      options.processIdentity = () => alive ? "4195150:fixture" : null;
      const confirm = file.confirmNativeResult.bind(file);
      file.confirmNativeResult = async (...args) => { entered = true; await proofGate; return confirm(...args); };
      options.signalProcess = () => { result(process, users(process).map(frame => frame.uuid), 1);
        if (mode !== "releasing") { alive = false; process.emit("close", 0, "SIGTERM"); } };
    });
    let closing: Promise<void> | undefined;
    try {
      const deliveries = ["decision", "follow-up"].map(id => host.send({ id, text: `fixture ${id}` }));
      for (const delivery of deliveries) void delivery.catch(() => {});
      await until(() => users(child).length === 2);
      if (ownedRelease) closing = host.release();
      else { result(child, users(child).map(frame => frame.uuid), 1); alive = false; child.emit(mode === "exited" ? "exit" : "close", 0, null); }
      await until(() => entered);
      await expect(host.interrupt("decision")).rejects.toThrow("unavailable");
      expect(child.inputs.filter(frame => frame.type === "control_request")).toEqual([]);
      if (mode === "natural" || mode === "released") echo(child, users(child)[0]!); // Bytes after close have no stream custody.
      expect(ledger.load(sessionId).some(row => row.nativeResult)).toBe(false);
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended")).toEqual([]);
      openProof();
      expect(await Promise.all(deliveries)).toEqual([
        { outcome: "turn-started", turnId: "decision" }, { outcome: "steered", turnId: "decision" },
      ]);
      if (mode === "releasing" || mode === "exited") { alive = false; child.emit("close", 0, ownedRelease ? "SIGTERM" : null); }
      if (closing) await closing;
      else await until(() => store.load(sessionId).some(event => event.kind === "session-status" && event.status === "dead"));
      const restored = new FileClaudeDeliveryLedger(path.join(directory, "ledger")).load(sessionId);
      expect(restored.every(row => row.nativeResult)).toBe(true);
      expect(restored.map(row => row.engineMessageId ?? null)).toEqual([null, null]);
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended")).toMatchObject([
        { turnId: "decision", status: "completed", claudeResultUuid: resultUuid(1) },
      ]);
      await host.release();
      const successor = await openNative(directory);
      try {
        for (const id of ["decision", "follow-up"]) await successor.host.send({ id, text: `fixture ${id}` });
        expect(users(successor.child)).toEqual([]);
        expect(successor.store.load(sessionId).filter(event => event.kind === "turn-ended")).toHaveLength(1);
      } finally { await successor.host.release(); }
    } finally { openProof(); alive = false; child.emit("close", 0, null); await closing?.catch(() => {});
      await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("native results received at process close require the original writer claim", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-close-claim-"));
    let current = true, alive = true;
    const { host, child, ledger, store } = await openNative(directory, options => {
      options.processIdentity = () => alive ? "4195150:fixture" : null;
    });
    host.setWriterFence(() => current);
    try {
      const pending = host.send({ id: "original", text: "fixture original" }).catch(error => error);
      await until(() => users(child).length === 1);
      current = false;
      result(child, [users(child)[0]!.uuid], 1);
      alive = false; child.emit("close", 0, null);
      expect(await pending).toBeInstanceOf(Error);
      await until(() => store.load(sessionId).some(event => event.kind === "session-status" && event.status === "dead"));
      expect(ledger.load(sessionId)[0]).toMatchObject({ delivered: false });
      expect(ledger.load(sessionId)[0]?.nativeResult).toBeUndefined();
      await host.release();
      const successor = await openNative(directory);
      try {
        await expect(successor.host.send({ id: "original", text: "fixture original" })).rejects.toThrow("uncertain");
        expect(users(successor.child)).toEqual([]);
      } finally { await successor.host.release(); }
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("one result consumes both written inputs without individual echoes", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-batch-"));
    const { host, child, ledger, store } = await openNative(directory);
    try {
      const a = host.send({ id: "decision", text: "fixture decision" }); void a.catch(() => {});
      await until(() => users(child).length === 1);
      const b = host.send({ id: "follow-up", text: "fixture follow-up" }); void b.catch(() => {});
      await until(() => users(child).length === 2);
      (host as unknown as { acceptResult(frame: Record<string, unknown>): void }).acceptResult({
        type: "result", subtype: "success", user_message_uuid: users(child)[0]!.uuid,
      });
      expect(await host.health()).toMatchObject({ status: "active", activeTurnRef: "decision" });
      expect(ledger.load(sessionId).some(row => row.delivered)).toBe(false);
      result(child, users(child).map(frame => frame.uuid), 1);
      expect(await Promise.all([a, b])).toEqual([
        { outcome: "turn-started", turnId: "decision" }, { outcome: "steered", turnId: "decision" },
      ]);
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(ledger.load(sessionId).map(row => row.nativeResult?.turnId)).toEqual(["decision", "decision"]);
      expect(store.load(sessionId).filter(event => event.kind === "turn-ended")).toHaveLength(1);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test.each([undefined, null])("authorization and writer claims preserve zero-byte retry identity (initial fence %j)", async fence => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-fence-"));
    let current = true, calls = 0;
    const { host, child, ledger } = await openNative(directory, (options, ledger) => {
      const original = ledger.recordNativeIntent.bind(ledger);
      ledger.recordNativeIntent = async (...args) => { await original(...args); if (++calls === 1) current = false; };
    });
    host.setWriterFence(() => current);
    try {
      const entry = { id: "original-operation", text: "fixture instruction", expectedTurnId: fence };
      expect(await host.send(entry)).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: `claude-native-broker/admission: dispatch-fence-changed; outstanding=0; expected=${fence === null ? "idle" : "unset"}; observed=idle; relation=same-or-unset` });
      expect(users(child)).toHaveLength(0);
      expect(ledger.load(sessionId)[0]?.nativeNoWrite).toBe(true);
      current = true;
      const sent = host.send({ ...entry, expectedTurnId: undefined, attemptTurnId: null }); void sent.catch(() => {});
      await until(() => users(child).length === 1);
      result(child, [users(child)[0]!.uuid], 1);
      expect(await sent).toMatchObject({ turnId: entry.id });
      expect(ledger.load(sessionId)[0]?.nativeNoWrite).toBe(false);
      expect(users(child)).toHaveLength(1);
      expect(ledger.load(sessionId)[0]!.entry.expectedTurnId).toBe(fence);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("adoption keeps possibly written inputs fenced and replays a durable missing boundary", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-adopt-"));
    let active = await openNative(directory);
    const entry = { id: "original-operation", text: "fixture instruction" };
    try {
      const first = active.host.send(entry).catch(() => null);
      await until(() => users(active.child).length === 1);
      const originalFrame = users(active.child)[0]!;
      const uuid = originalFrame.uuid as string;
      await active.host.release(); await first;
      active = await openNative(directory);
      await expect(active.host.send(entry)).rejects.toThrow("uncertain");
      expect(users(active.child)).toHaveLength(0);
      echo(active.child, originalFrame);
      await until(() => active.store.load(sessionId).some(event => event.kind === "item" && (event.item as { uuid?: unknown }).uuid === uuid));
      expect(active.ledger.load(sessionId)[0]?.nativeConsumed).toBeUndefined();
      expect(active.ledger.load(sessionId)[0]?.delivered).toBe(false);
      // The prior process's persisted proof is the only authority for recovery.
      const input = active.ledger.load(sessionId)[0]!.native!;
      await active.ledger.confirmNativeResult(sessionId, { ...input, version: 1, resultUuid: resultUuid(1),
        inputUuids: [uuid], turnId: entry.id, status: "completed" });
      await active.host.release();
      active = await openNative(directory);
      expect(await active.host.send(entry)).toMatchObject({ turnId: entry.id });
      expect(users(active.child)).toHaveLength(0);
      expect(active.store.load(sessionId).filter(event => event.kind === "turn-ended" && event.claudeResultUuid === resultUuid(1))).toHaveLength(1);
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });
  test.each(["attention", "boundary", "authorization"] as const)("an arriving %s during fsync prevents stdin", async kind => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-arrival-"));
    let allowed = true;
    const active = await openNative(directory, (_options, ledger, child) => {
      const append = ledger.recordNativeIntent.bind(ledger);
      ledger.recordNativeIntent = async (...args) => {
        await append(...args);
        if (kind === "attention") child.emitJson({ type: "control_request", request_id: "fixture-permission",
          request: { subtype: "can_use_tool", tool_name: "Write", input: {} } });
        if (kind === "boundary") result(child, [args[3].inputUuid], 1);
        if (kind === "authorization") allowed = false;
      };
    });
    try {
      const sending = active.host.send({ id: "original-operation", text: "fixture instruction" }, undefined, () => {
        if (!allowed) throw new Error("fixture authorization revoked");
      });
      if (kind === "authorization") await expect(sending).rejects.toThrow("authorization revoked");
      else expect(await sending).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: dispatch-fence-changed; outstanding=0; expected=unset; observed=idle; relation=same-or-unset" });
      expect(users(active.child)).toHaveLength(0);
      expect(active.ledger.load(sessionId)[0]?.nativeNoWrite).toBe(true);
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("a cut after proof before its event restores the same boundary once", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-proof-cut-"));
    let active = await openNative(directory, options => {
      const store = options.eventStore!;
      options.eventStore = { load: id => store.load(id), append: (id, event) => {
        if (event.kind === "turn-ended") throw new Error("fixture event write unavailable");
        store.append(id, event);
      } };
    });
    const entry = { id: "original-operation", text: "fixture instruction" };
    try {
      const sent = active.host.send(entry).catch(() => null);
      await until(() => users(active.child).length === 1);
      result(active.child, [users(active.child)[0]!.uuid], 1);
      await sent;
      expect(active.ledger.load(sessionId)[0]?.nativeResult?.resultUuid).toBe(resultUuid(1));
      await active.host.release();
      for (let iteration = 0; iteration < 2; iteration++) {
        active = await openNative(directory);
        expect(await active.host.send(entry)).toMatchObject({ turnId: entry.id });
        expect(users(active.child)).toHaveLength(0);
        expect(active.store.load(sessionId).filter(event => event.kind === "turn-ended" && event.claudeResultUuid === resultUuid(1))).toHaveLength(1);
        await active.host.release();
      }
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("a partial stdin failure stays fenced after reopening", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-write-cut-"));
    let active = await openNative(directory);
    const entry = { id: "original-operation", text: "fixture instruction" };
    try {
      const write = active.child.stdin.write.bind(active.child.stdin);
      active.child.stdin.write = ((...args: Parameters<typeof write>) => {
        Reflect.apply(write, active.child.stdin, args);
        throw new Error("fixture partial write");
      }) as unknown as typeof write;
      await expect(active.host.send(entry)).rejects.toThrow("stdin failed");
      expect(users(active.child)).toHaveLength(1);
      expect(active.ledger.load(sessionId)[0]?.nativeNoWrite).not.toBe(true);
      await active.host.release();
      active = await openNative(directory);
      await expect(active.host.send(entry)).rejects.toThrow("uncertain");
      expect(users(active.child)).toHaveLength(0);
    } finally { await active.host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("an observation timeout retains the write fence until exact late proof permits a later input", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-late-"));
    const attempts: unknown[] = [];
    const { host, child, ledger } = await openNative(directory, (options, ledger) => {
      options.requestTimeoutMs = 500;
      const confirm = ledger.confirmNativeResult.bind(ledger);
      ledger.confirmNativeResult = async (...args) => {
        const result = await confirm(...args);
        attempts.push({ proof: args[1], result });
        return result;
      };
    });
    const entry = { id: "original", text: "fixture original" };
    try {
      const sent = host.send(entry); void sent.catch(() => {});
      await until(() => users(child).length === 1);
      await expect(sent).rejects.toThrow("timed out");
      expect(await host.send({ id: "later", text: "fixture later" })).toEqual({ outcome: "rejected", reason: "stale-turn",
        refusal: "claude-native-broker/admission: native-evidence-uncertain; outstanding=1; expected=unset; observed=active; relation=same-or-unset" });
      result(child, [users(child)[0]!.uuid], 1);
      await until(() => Boolean(ledger.load(sessionId)[0]?.nativeResult));
      const later = host.send({ id: "later", text: "fixture later" }); void later.catch(() => {});
      await until(() => users(child).length === 2);
      result(child, [users(child)[1]!.uuid], 2);
      expect(await later).toMatchObject({ turnId: "later" });
      expect(await host.send(entry)).toMatchObject({ turnId: "original" });
      expect(users(child)).toHaveLength(2);
    } finally {
      if (process.env.LLV_EVIDENCE_DIR) {
        const state = host as unknown as { nativeUncertain: boolean; nativeProtocolUncertain: boolean; activeTurnId: string | null; nativeWorkCount: number };
        const evidence = path.join(process.env.LLV_EVIDENCE_DIR, "build");
        fs.mkdirSync(evidence, { recursive: true });
        fs.writeFileSync(path.join(evidence, `${process.env.LLV_NATIVE_EVIDENCE_RUN ?? "run"}-late-proof-debug.json`), JSON.stringify({
          rows: ledger.load(sessionId), health: await host.health(), inputs: users(child), attempts,
          uncertain: state.nativeUncertain, protocolUncertain: state.nativeProtocolUncertain, active: state.activeTurnId, work: state.nativeWorkCount,
        }, null, 2));
      }
      await host.release(); fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a timed-out append retains its lane while permission controls remain live", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-io-lane-"));
    const { host, child, ledger } = await openNative(directory, options => { options.requestTimeoutMs = 500; });
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const writing = new Promise<void>(resolve => { entered = resolve; });
    const append = ledger.recordNativeIntent.bind(ledger);
    const confirm = ledger.confirmNativeResult.bind(ledger);
    let proofStarted = false;
    ledger.recordNativeIntent = async (...args) => { if (args[1].id === "follow-up") { entered(); await held; } await append(...args); };
    ledger.confirmNativeResult = async (...args) => { proofStarted = true; return confirm(...args); };
    const followUp = { id: "follow-up", text: "fixture follow-up" };
    try {
      const initial = host.send({ id: "incumbent", text: "fixture incumbent" }); void initial.catch(() => {});
      await until(() => users(child).length === 1);
      echo(child, users(child)[0]!); await initial;
      const pending = host.send(followUp); void pending.catch(() => {});
      await writing;
      child.emitJson({ type: "control_request", request_id: "fixture-permission",
        request: { subtype: "can_use_tool", tool_name: "Write", input: {} } });
      await until(() => child.inputs.length > 0);
      const answer = host.answer("fixture-permission", { behavior: "deny" });
      await until(() => child.inputs.some(frame => frame.type === "control_response"));
      child.emitJson({ type: "control_response", response: { subtype: "success", request_id: "fixture-permission" } });
      await answer;
      await expect(pending).rejects.toThrow("timed out");
      result(child, [users(child)[0]!.uuid], 1);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(proofStarted).toBe(false);
      expect(users(child)).toHaveLength(1);
      release();
      await until(() => Boolean(ledger.load(sessionId).find(row => row.entry.id === "incumbent")?.nativeResult));
      expect(ledger.load(sessionId).find(row => row.entry.id === followUp.id)?.nativeNoWrite).toBe(true);
      const retry = host.send(followUp); void retry.catch(() => {});
      await until(() => users(child).length === 2);
      result(child, [users(child)[1]!.uuid], 2);
      expect(await retry).toMatchObject({ turnId: followUp.id });
      expect(users(child)).toHaveLength(2);
    } finally { release(); await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

  test("an attempted interrupted batch stays unconfirmed while a later idle input is written once", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-attempted-"));
    const { host, child, ledger, store } = await openNative(directory);
    const entries = ["decision", "follow-up"].map(id => ({ id, text: `fixture ${id}` }));
    try {
      const pending = entries.map(entry => host.send(entry).catch(error => error as Error));
      await until(() => users(child).length === 2);
      child.emitJson({ type: "result", session_id: sessionId, uuid: resultUuid(1), subtype: "interrupted", is_error: true,
        user_message_uuid: users(child)[0]!.uuid, user_message_uuids: users(child).map(frame => frame.uuid) });
      for (const outcome of await Promise.all(pending)) expect(outcome).toBeInstanceOf(Error);
      await until(() => store.load(sessionId).some(event => event.kind === "turn-ended"));
      expect(ledger.load(sessionId).map(row => row.delivered)).toEqual([false, false]);
      expect(await host.health()).toMatchObject({ status: "idle", activeTurnRef: null });
      expect(host.acceptsInputDuringTurn).toBe(false);
      const later = host.send({ id: "later", text: "fixture later" }); void later.catch(() => {});
      await until(() => users(child).length === 3);
      result(child, [users(child)[2]!.uuid], 2);
      expect(await later).toMatchObject({ turnId: "later" });
      await expect(host.send(entries[1]!)).rejects.toThrow("uncertain");
      expect(users(child)).toHaveLength(3);
      expect(ledger.load(sessionId).map(row => row.delivered)).toEqual([false, false, true]);
    } finally { await host.release(); fs.rmSync(directory, { recursive: true, force: true }); }
  });

});

/* docs/investigations/intelligent-ui.md, cases 6, 8 and 9: one turn streamed in
   Claude's own shape (content-block events with their indices, one assistant
   record per block) through this host's parser. */
{
  let turns = 0;
  defineVisualReplayCases("claude", async (parts) => {
    const turn = ++turns;
    const sessionId = ["00000000", "0000", "4000", "8000", String(410000000000 + turn)].join("-");
    const store = new MemoryEventStore();
    const ledger = new RecordingDeliveryLedger();
    const child = new FakeClaude(ledger);
    const host = await ClaudeStreamBrokerHost.start({
      cwd: "/repo", sessionId, eventStore: store, deliveryLedger: ledger, readTranscript: () => [],
      readAuthStatus: () => ({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" }),
      signalProcess: () => { throw new Error("fixture has no process group"); },
      processIdentity: () => "fixture-identity", spawnProcess: fakeSpawn(child, {}),
    });
    const stream = (event: unknown) => child.emitJson({ type: "stream_event", session_id: sessionId, parent_tool_use_id: null, event });
    const lines: string[] = [];
    try {
      const messageId = `msg_visual_replay_${turn}`;
      stream({ type: "message_start", message: { role: "assistant", id: messageId } });
      parts.forEach((deltas, index) => {
        stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        for (const text of deltas) stream({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
        stream({ type: "content_block_stop", index });
        const record = { type: "assistant", session_id: sessionId, uuid: `visual-replay-${turn}-${index}`,
          message: { role: "assistant", id: messageId, content: [{ type: "text", text: deltas.join("") }] } };
        child.emitJson(record);
        lines.push(JSON.stringify({ ...record, timestamp: "2026-11-30T16:40:00.000Z" }));
      });
      stream({ type: "message_stop" });
      child.emitJson({ type: "result", subtype: "success", session_id: sessionId, is_error: false, uuid: `visual-replay-result-${turn}`, num_turns: 1 });
      return { events: store.load(sessionId), lines };
    } finally { await host.release(); }
  });
}
